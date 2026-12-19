import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getTodayRenderUsage,
} from "../core/auth";
import { getBakeQueue } from "./bake-queue";
import {
  getDataDir,
  isMultiUserInitialized,
  loadConfig,
  resolveUserProfileRefRelPath,
} from "../core/config";
import {
  commitLookbooksAndDequeueBatch,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getDbRevision,
  getPairwiseAffinityMap,
  hasCommittedReservation,
  type LookbookEntry,
} from "../db";
import {
  buildSemanticKey,
  computeOutfitHash,
  generateRankedOutfits,
} from "../styling/engine";
import {
  checkEnrichmentWorkerHealth,
  composeTriptychRecipeWithWorker,
  sliceTriptychWithWorker,
} from "../enrichment/client";
import {
  assertSpoolBudget,
  confirmJobRenderCredit,
  enqueueJob,
  FatalJobError,
  getJob,
  getJobReservationKey,
  getJobSpoolDir,
  JobConflictError,
  type JobHandlerContext,
  type JobStageOutcome,
  listJobs,
  PauseJobError,
  releaseJobRenderCredit,
  reserveJobRenderCredit,
  resolveSpoolRelPath,
  resumeJob,
  RetryableJobError,
  toSpoolRelPath,
  waitForJob,
} from "../jobs/queue";
import { logError, logInfo, logWarn } from "../observability/logger";
import {
  cleanupSupersededLookbookMedia,
  dispatchMultimodalImageRender,
  type EffectiveRenderSettings,
  evaluateRenderDegradation,
  resolveEffectiveRenderSettings,
} from "./generator";
import {
  buildTriptychLookbookPrompt,
  type TriptychPromptPanelInput,
} from "./prompts";
import {
  detectImageMagic,
  getMediaStore,
  inferContentType,
  normalizeMediaRelPath,
  parseImageDimensions,
} from "../core/media-store";
import {
  formatOutfitPlusTitle,
  isBlazerGarment,
  isBottomGarment,
} from "../styling/style-packs";
import {
  extractOutfitStyleFeatures,
  isPiecesEligibleForStyleLane,
} from "../styling/taste-calibrator";
import { resolveStyleLane, STYLE_LANE_IDS } from "../../shared/taste-lanes";
import { getCurrentTenant, runWithTenant } from "../core/tenant-context";
import type {
  AppConfig,
  AuthUser,
  BakeQueueItem,
  DailyForecastSummary,
  DayMode,
  Garment,
  ImageGenProvider,
  JobRecord,
  LookbookRenderMeta,
  OutfitSlots,
  OutfitStyleFeatures,
  ScoredOutfit,
  StyleLaneId,
  StylePackId,
  TriptychJobRecord,
  TriptychJobStatus,
  TriptychPanelOutfitSummary,
  TriptychPreviewSummary,
  TriptychTripletRecord,
} from "../../types";
import { peekCachedTodayForecast } from "../styling/weather";

import {
  MAX_STORED_TRIPTYCH_JOBS,
  buildBakeQueueTripletRecord,
  buildStarterTriptychPreview,
  computeLaneLookbookCounts,
  evaluateBakeQueuePackEligibility,
  hasTenantProfileRef,
  isSettingsTriptychPackCapable,
  loadGarmentReferenceImage,
  planBakeQueuePacking,
  readProfileRefImage,
  reconstructSlotsFromGarmentIds,
} from "./triptych-planning";
export {
  MAX_STORED_TRIPTYCH_JOBS,
  hasTenantProfileRef,
  readProfileRefImage,
  computeLaneLookbookCounts,
  buildStarterTriptychPreview,
  reconstructSlotsFromGarmentIds,
  isSettingsTriptychPackCapable,
  evaluateBakeQueuePackEligibility,
  planBakeQueuePacking,
  buildBakeQueueTripletRecord,
  loadGarmentReferenceImage,
} from "./triptych-planning";

function resolveMaxDirectTriptychRefs(model: string): number {
  return /gemini-2\.5/i.test(model) ? 4 : 14;
}

function getOrderedPanelGarments(
  slots: OutfitSlots
): Array<{ role: string; garment: Garment }> {
  const raw: Array<{ role: string; garment: Garment | null | undefined }> = [
    { role: "OUTER", garment: slots.outerwear },
    { role: "BLAZER", garment: slots.blazer },
    { role: "KNIT", garment: slots.midLayer },
    {
      role: slots.baseTop.category === "dress_jumpsuit" ? "ONE-PIECE" : "TOP",
      garment: slots.baseTop,
    },
    {
      role: slots.trousers?.category === "skirt" ? "SKIRT" : "BOTTOM",
      garment: slots.trousers,
    },
    { role: "SHOES", garment: slots.footwear },
  ];
  return raw.filter(
    (entry): entry is { role: string; garment: Garment } => Boolean(entry.garment)
  );
}

interface TriptychJobPayload {
  stylePack: StylePackId;
  source: "starter_mmu" | "bake_queue";
  useProfileRef: boolean;
  totalTriplets: number;
}

interface TriptychJobCheckpoint {
  triplets: TriptychTripletRecord[];
  completedTriplets: number;
  generatedLookbooksCount: number;
  creditsCharged: number;
  unlockedCalibrationLanes: StyleLaneId[];
  activeTripletIndex: number | null;
  refMode?: "direct_cards" | "panel_boards";
  panelBoardSpoolPaths?: string[];
  usedBackdropIds?: string[];
  panelBackdropIds?: string[];
  renderProvider?: ImageGenProvider;
  renderProtocol?: string;
  renderModel?: string;
  fellBackFromImageSize?: boolean;
  fellBackFromAspectRatio?: boolean;
  rawWidth?: number;
  rawHeight?: number;
  recipeSpoolPath?: string;
  rawSpoolPath?: string;
  rawMimeType?: string;
  lastError?: string;
}

function clearActiveTripletTransientFields(cp: TriptychJobCheckpoint): void {
  delete cp.refMode;
  delete cp.panelBoardSpoolPaths;
  delete cp.recipeSpoolPath;
  delete cp.rawSpoolPath;
  delete cp.rawMimeType;
  delete cp.panelBackdropIds;
  delete cp.renderProvider;
  delete cp.renderProtocol;
  delete cp.renderModel;
  delete cp.fellBackFromImageSize;
  delete cp.fellBackFromAspectRatio;
  delete cp.rawWidth;
  delete cp.rawHeight;
}

function writeSpoolFileAtomic(absPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function unlinkSafe(absPath: string | null | undefined): void {
  if (!absPath) return;
  try {
    fs.unlinkSync(absPath);
  } catch {
    // ignore missing file
  }
}

export function jobRecordToTriptychJob(job: JobRecord): TriptychJobRecord {
  const payload = (job.payload || {}) as Partial<TriptychJobPayload>;
  const cp = (job.checkpoint || {}) as Partial<TriptychJobCheckpoint>;
  const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
  const completedTriplets =
    typeof cp.completedTriplets === "number"
      ? cp.completedTriplets
      : triplets.filter((t) => t.status === "done").length;
  const generatedLookbooksCount =
    typeof cp.generatedLookbooksCount === "number"
      ? cp.generatedLookbooksCount
      : completedTriplets * 3;
  const creditsCharged =
    typeof cp.creditsCharged === "number" ? cp.creditsCharged : completedTriplets;
  const unlockedCalibrationLanes = Array.isArray(cp.unlockedCalibrationLanes)
    ? cp.unlockedCalibrationLanes
    : [];

  const mappedStatus: TriptychJobStatus =
    job.status === "paused"
      ? "quota_paused"
      : job.status === "failed" || job.status === "cancelled"
        ? "failed"
        : job.status === "completed"
          ? "completed"
          : job.status === "running"
            ? "running"
            : "queued";

  const error =
    mappedStatus === "failed" || mappedStatus === "quota_paused"
      ? job.errorMessage || cp.lastError || undefined
      : undefined;

  return {
    jobId: job.id,
    userSlug: job.userSlug,
    stylePack: payload.stylePack || "menswear",
    source: payload.source === "bake_queue" ? "bake_queue" : "starter_mmu",
    useProfileRef: payload.useProfileRef !== false,
    status: mappedStatus,
    totalTriplets:
      typeof payload.totalTriplets === "number" ? payload.totalTriplets : triplets.length,
    completedTriplets,
    generatedLookbooksCount,
    creditsCharged,
    unlockedCalibrationLanes,
    triplets,
    ...(error ? { error } : {}),
    createdAt: new Date(job.createdAtMs).toISOString(),
    updatedAt: new Date(job.updatedAtMs).toISOString(),
  };
}

export function listTriptychJobs(): TriptychJobRecord[] {
  const tenant = getCurrentTenant();
  if (!tenant) {
    throw new Error("Tenant context required");
  }
  return listJobs({
    userSlug: tenant.slug,
    type: "triptych.run",
    limit: MAX_STORED_TRIPTYCH_JOBS,
  }).map(jobRecordToTriptychJob);
}

export function createTriptychJob(opts: {
  user: AuthUser;
  source: "starter_mmu" | "bake_queue";
  triplets: TriptychTripletRecord[];
  useProfileRef: boolean;
  traceId?: string;
}): TriptychJobRecord {
  const cfg = loadConfig(opts.user.slug);
  const triplets = structuredClone(opts.triplets);
  const payload: TriptychJobPayload = {
    stylePack: cfg.userProfile.stylePack,
    source: opts.source,
    useProfileRef: opts.useProfileRef,
    totalTriplets: triplets.length,
  };
  const checkpoint: TriptychJobCheckpoint = {
    triplets,
    completedTriplets: 0,
    generatedLookbooksCount: 0,
    creditsCharged: 0,
    unlockedCalibrationLanes: [],
    activeTripletIndex: null,
  };
  const { job } = enqueueJob({
    user: opts.user,
    type: "triptych.run",
    pool: "cv_sidecar",
    stage: "compose",
    priority: 80,
    maxAttempts: 1,
    idempotencyKey: null,
    payload: payload as unknown as Record<string, unknown>,
    checkpoint: checkpoint as unknown as Record<string, unknown>,
    progressTotal: triplets.length,
    progressLabel: `Queued ${triplets.length} triptych(s)`,
    traceId: opts.traceId,
  });
  return jobRecordToTriptychJob(job);
}

export function prepareTriptychJobForResume(
  user: AuthUser,
  jobId: string
): TriptychJobRecord | null {
  return runWithTenant(user, () => {
    const existing = getJob(jobId);
    if (!existing || existing.userSlug !== user.slug || existing.type !== "triptych.run") {
      return null;
    }
    if (
      existing.status === "queued" ||
      existing.status === "running" ||
      existing.status === "completed" ||
      existing.status === "waiting_external"
    ) {
      return jobRecordToTriptychJob(existing);
    }
    if (existing.status === "cancelled") {
      throw new JobConflictError("Cancelled triptych jobs cannot be resumed.");
    }

    const cp = structuredClone(existing.checkpoint) as unknown as TriptychJobCheckpoint;
    const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
    for (const triplet of triplets) {
      if (triplet.status !== "done") {
        triplet.status = "planned";
        delete triplet.error;
      }
    }
    cp.triplets = triplets;
    cp.activeTripletIndex = null;
    clearActiveTripletTransientFields(cp);
    delete cp.lastError;

    const res = resumeJob(jobId, {
      userSlug: user.slug,
      stage: "compose",
      pool: "cv_sidecar",
      priority: 80,
      maxAttempts: 1,
      checkpoint: cp as unknown as Record<string, unknown>,
      progressLabel: `Resuming (${cp.completedTriplets || 0}/${triplets.length})`,
    });
    if (!res) return null;
    // resumeJob() settles a pending refund first and throws 409 if it cannot;
    // only after that is it safe to discard the old spool files.
    try {
      fs.rmSync(getJobSpoolDir(jobId), { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
    return jobRecordToTriptychJob(res.job);
  });
}

export async function waitForTriptychJob(
  user: AuthUser,
  jobId: string,
  timeoutMs = 240_000
): Promise<TriptychJobRecord> {
  const existing = getJob(jobId);
  if (!existing || existing.userSlug !== user.slug || existing.type !== "triptych.run") {
    throw new Error(`Triptych job '${jobId}' not found`);
  }
  const done = await waitForJob(jobId, { timeoutMs });
  return jobRecordToTriptychJob(done);
}

export async function handleTriptychJob(ctx: JobHandlerContext): Promise<JobStageOutcome> {
  const { job, user } = ctx;
  const payload = (job.payload || {}) as unknown as TriptychJobPayload;
  const cp = structuredClone(job.checkpoint || {}) as unknown as TriptychJobCheckpoint;
  const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
  cp.triplets = triplets;
  if (typeof cp.completedTriplets !== "number") {
    cp.completedTriplets = triplets.filter((t) => t.status === "done").length;
  }
  if (typeof cp.generatedLookbooksCount !== "number") {
    cp.generatedLookbooksCount = cp.completedTriplets * 3;
  }
  if (typeof cp.creditsCharged !== "number") {
    cp.creditsCharged = cp.completedTriplets;
  }
  if (!Array.isArray(cp.unlockedCalibrationLanes)) {
    cp.unlockedCalibrationLanes = [];
  }

  const cfg = loadConfig(user.slug);
  const traceId = job.traceId;
  const useProfileRef = payload.useProfileRef !== false;

  if (job.stage === "compose") {
    const triplet = triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        result: {
          completedTriplets: cp.completedTriplets,
          generatedLookbooksCount: cp.generatedLookbooksCount,
          creditsCharged: cp.creditsCharged,
          unlockedCalibrationLanes: cp.unlockedCalibrationLanes,
        },
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Baked ${cp.generatedLookbooksCount} lookbooks`,
      };
    }

    const failPreflight = (msg: string, code: string): never => {
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      cp.activeTripletIndex = null;
      throw new FatalJobError(msg, {
        code,
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    };

    if (!cfg.features.liveLookbookGeneration) {
      failPreflight("Live lookbook generation is disabled in your Settings.", "LIVE_GEN_DISABLED");
    }

    const workerHealth = await checkEnrichmentWorkerHealth();
    if (!workerHealth.ok) {
      failPreflight(
        `Enrichment CV worker is offline (${workerHealth.error || "unreachable"}). Zero credits charged.`,
        "CV_WORKER_OFFLINE"
      );
    }

    const settings = resolveEffectiveRenderSettings(cfg, user);
    if (settings.blockedReason) {
      failPreflight(settings.blockedReason, "POLICY_BLOCKED");
    }
    if (settings.provider === "gemini_direct" && !settings.apiKey) {
      failPreflight(
        "No Gemini API key configured (add a shared key in Admin or personal BYOK key in Settings).",
        "MISSING_API_KEY"
      );
    }

    if (useProfileRef) {
      const hasRef = await hasTenantProfileRef(user.slug);
      if (!hasRef) {
        failPreflight(
          "No likeness reference photo uploaded yet. Upload your reference photo or enable anonymous editorial mannequin mode.",
          "MISSING_PROFILE_REF"
        );
      }
    }

    const creditSource: "shared" | "byok" = settings.keySource === "byok" ? "byok" : "shared";
    const effectiveCap = isMultiUserInitialized()
      ? user.dailyRenderQuota
      : cfg.integrations.dailyAutoRenderCap;

    if (isMultiUserInitialized() && !getJobReservationKey(job.id)) {
      const resv = reserveJobRenderCredit({
        jobId: job.id,
        userId: user.id,
        userSlug: user.slug,
        source: creditSource,
        effectiveCap,
        tripletIndex: triplet.tripletIndex,
      });
      if (!resv.reserved) {
        const msg = `Daily shared render quota reached (${resv.usedAfter}/${effectiveCap}). Resume tomorrow or add a personal Gemini BYOK key.`;
        triplet.status = "quota_paused";
        triplet.error = msg;
        cp.lastError = msg;
        cp.activeTripletIndex = null;
        throw new PauseJobError(msg, {
          code: "QUOTA_PAUSED",
          checkpoint: cp as unknown as Record<string, unknown>,
        });
      }
    }

    cp.activeTripletIndex = triplet.tripletIndex;
    triplet.status = "compositing";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Preparing references`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    const boardAbsPaths: string[] = [];
    try {
      const garments = getAllGarments();
      const byId = new Map(garments.map((g) => [g.id, g]));
      const uniqueRefs = new Map<string, { mimeType: string; data: string }>();
      const recipePanels: Array<{
        label: string;
        subtitle?: string;
        items: Array<{ role: string; name: string; imageBase64: string }>;
      }> = [];

      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panel = triplet.panels[pIdx];
        const slots = reconstructSlotsFromGarmentIds(panel.garmentIds, byId);
        if (!slots) {
          throw new Error(`Missing garments in closet for panel ${pIdx + 1} (${panel.title})`);
        }

        const orderedPieces = getOrderedPanelGarments(slots);
        const recipeItems: Array<{ role: string; name: string; imageBase64: string }> = [];
        for (const entry of orderedPieces) {
          let loaded = uniqueRefs.get(entry.garment.id);
          if (!loaded) {
            const fetched = await loadGarmentReferenceImage(user.slug, entry.garment);
            if (fetched) {
              loaded = fetched;
              uniqueRefs.set(entry.garment.id, fetched);
            }
          }
          if (loaded) {
            recipeItems.push({
              role: entry.role,
              name: entry.garment.name,
              imageBase64: loaded.data,
            });
          }
        }
        if (recipeItems.length === 0) {
          throw new Error(`Could not load garment cutouts for panel ${pIdx + 1}`);
        }
        recipePanels.push({
          label: `PANEL ${pIdx + 1}`,
          subtitle: panel.dayMode.replace(/_/g, " ").toUpperCase(),
          items: recipeItems,
        });
      }

      const maxDirectRefs = resolveMaxDirectTriptychRefs(settings.model);
      const totalDirectRefs = (useProfileRef ? 1 : 0) + uniqueRefs.size;

      if (totalDirectRefs <= maxDirectRefs) {
        cp.refMode = "direct_cards";
        delete cp.panelBoardSpoolPaths;
        delete cp.recipeSpoolPath;
        delete cp.lastError;
      } else {
        const spoolRelPaths: string[] = [];
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const board = await composeTriptychRecipeWithWorker({
            panels: [recipePanels[pIdx]],
            canvasWidth: 1080,
            canvasHeight: 1280,
          });
          const boardBuf = Buffer.from(board.webpBase64, "base64");
          assertSpoolBudget(boardBuf.byteLength);
          const boardAbs = path.join(ctx.spoolDir, `t${triplet.tripletIndex}_panel${pIdx}.webp`);
          writeSpoolFileAtomic(boardAbs, boardBuf);
          boardAbsPaths.push(boardAbs);
          spoolRelPaths.push(toSpoolRelPath(boardAbs));
        }
        cp.refMode = "panel_boards";
        cp.panelBoardSpoolPaths = spoolRelPaths;
        delete cp.recipeSpoolPath;
        delete cp.lastError;
      }

      return {
        outcome: "requeue",
        stage: "generate",
        pool: "imgen_gateway",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Rendering 16:9`,
      };
    } catch (err) {
      for (const p of boardAbsPaths) unlinkSafe(p);
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = err instanceof Error ? err.message : "Triptych recipe composition failed";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      logWarn({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_failed",
        ok: false,
        error: msg,
        meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "compose" },
      });
      throw new FatalJobError(msg, {
        code: "COMPOSE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  if (job.stage === "generate") {
    const triplet =
      (cp.activeTripletIndex !== null
        ? triplets.find((t) => t.tripletIndex === cp.activeTripletIndex)
        : undefined) || triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    if (isMultiUserInitialized() && !getJobReservationKey(job.id)) {
      triplet.status = "planned";
      delete triplet.error;
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      return {
        outcome: "requeue",
        stage: "compose",
        pool: "cv_sidecar",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    const refMode = cp.refMode;
    const boardAbsPaths: string[] = [];
    let spoolInvalid = false;

    if (refMode === "panel_boards") {
      const relPaths = Array.isArray(cp.panelBoardSpoolPaths) ? cp.panelBoardSpoolPaths : [];
      if (relPaths.length !== 3) {
        spoolInvalid = true;
      } else {
        for (const rel of relPaths) {
          try {
            const abs = resolveSpoolRelPath(rel);
            if (!fs.existsSync(abs)) {
              spoolInvalid = true;
              break;
            }
            boardAbsPaths.push(abs);
          } catch {
            spoolInvalid = true;
            break;
          }
        }
      }
    } else if (refMode !== "direct_cards") {
      spoolInvalid = true;
    }

    if (spoolInvalid) {
      for (const p of boardAbsPaths) unlinkSafe(p);
      if (cp.recipeSpoolPath) {
        try {
          unlinkSafe(resolveSpoolRelPath(cp.recipeSpoolPath));
        } catch {
          // ignore
        }
      }
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = "Recipe sheet spool file missing; credit refunded.";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      throw new FatalJobError(msg, {
        code: "SPOOL_MISSING",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }

    triplet.status = "generating";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Rendering 16:9`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    const rawAbsPath = path.join(ctx.spoolDir, `t${triplet.tripletIndex}_raw.bin`);
    try {
      const settings = resolveEffectiveRenderSettings(cfg, user);
      if (settings.blockedReason) {
        throw new Error(settings.blockedReason);
      }
      if (settings.provider === "gemini_direct" && !settings.apiKey) {
        throw new Error(
          "No Gemini API key configured (add a shared key in Admin or personal BYOK key in Settings)."
        );
      }

      let profileRefImg: { mimeType: string; data: string } | null = null;
      if (useProfileRef) {
        profileRefImg = await readProfileRefImage(user.slug);
        if (!profileRefImg) {
          throw new Error(
            "No likeness reference photo uploaded yet. Upload your reference photo or enable anonymous editorial mannequin mode."
          );
        }
      }

      const garments = getAllGarments();
      const byId = new Map(garments.map((g) => [g.id, g]));
      const panelSlotsList: OutfitSlots[] = [];
      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panel = triplet.panels[pIdx];
        const slots = reconstructSlotsFromGarmentIds(panel.garmentIds, byId);
        if (!slots) {
          throw new Error(`Missing garments in closet for panel ${pIdx + 1} (${panel.title})`);
        }
        panelSlotsList.push(slots);
      }

      const refImages: Array<{ mimeType: string; data: string }> = [];
      if (profileRefImg) {
        refImages.push(profileRefImg);
      }
      let nextRefNum = profileRefImg ? 2 : 1;

      const promptPanels: TriptychPromptPanelInput[] = [];
      if (refMode === "direct_cards") {
        const garmentRefLabels = new Map<string, string>();
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const orderedPieces = getOrderedPanelGarments(panelSlotsList[pIdx]);
          let panelLoadedCount = 0;
          for (const entry of orderedPieces) {
            if (!garmentRefLabels.has(entry.garment.id)) {
              const loaded = await loadGarmentReferenceImage(user.slug, entry.garment);
              if (loaded) {
                garmentRefLabels.set(entry.garment.id, `Image ${nextRefNum++}`);
                refImages.push(loaded);
                panelLoadedCount += 1;
              }
            } else {
              panelLoadedCount += 1;
            }
          }
          if (panelLoadedCount === 0) {
            throw new Error(`Could not load garment cutouts for panel ${pIdx + 1}`);
          }
          const panel = triplet.panels[pIdx];
          promptPanels.push({
            position: panel.position,
            dayMode: panel.dayMode,
            signatureHash: panel.signatureHash,
            slots: panelSlotsList[pIdx],
            garmentRefLabels,
          });
        }
      } else {
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const boardWebpBase64 = fs.readFileSync(boardAbsPaths[pIdx]).toString("base64");
          refImages.push({
            mimeType: "image/webp",
            data: boardWebpBase64,
          });
          const panel = triplet.panels[pIdx];
          promptPanels.push({
            position: panel.position,
            dayMode: panel.dayMode,
            signatureHash: panel.signatureHash,
            slots: panelSlotsList[pIdx],
            boardRefLabel: `Image ${nextRefNum++}`,
          });
        }
      }

      const { prompt: promptText, backdrops } = buildTriptychLookbookPrompt({
        panels: promptPanels as [
          TriptychPromptPanelInput,
          TriptychPromptPanelInput,
          TriptychPromptPanelInput,
        ],
        profile: cfg.userProfile,
        lightingTheme: triplet.lightingTheme,
        hasProfileRef: Boolean(profileRefImg),
        excludeBackdropIds: cp.usedBackdropIds,
        cachedToday: peekCachedTodayForecast(cfg),
      });

      const signatureHash = triplet.panels.map((p) => p.signatureHash).join("+");
      const refPayloadKb = Math.round(
        refImages.reduce((acc, im) => acc + Math.round(im.data.length * 0.75), 0) / 1024
      );
      logInfo({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.render_start",
        signatureHash,
        meta: {
          jobId: job.id,
          tripletIndex: triplet.tripletIndex,
          provider: settings.provider,
          model: settings.model,
          protocol: settings.protocol,
          aspectRatio: "16:9",
          imageSize: "2K",
          refMode,
          backdropIds: backdrops.map((b) => b.id),
          timeoutMs: settings.timeoutMs,
          refCount: refImages.length,
          refPayloadKb,
        },
      });

      const renderRes = await dispatchMultimodalImageRender({
        settings,
        aspectRatio: "16:9",
        imageSize: "2K",
        refImages,
        promptText,
        traceId,
        signatureHash,
      });

      if (!renderRes.ok || !renderRes.data) {
        throw new Error(renderRes.reason || "Upstream image gateway failed");
      }

      const rawTriptychBuf = Buffer.from(renderRes.data, "base64");
      const magic = detectImageMagic(rawTriptychBuf);
      if (!magic) {
        throw new Error("Upstream image gateway returned an invalid image payload.");
      }

      assertSpoolBudget(rawTriptychBuf.byteLength);
      writeSpoolFileAtomic(rawAbsPath, rawTriptychBuf);
      for (const p of boardAbsPaths) unlinkSafe(p);
      const rawDims = parseImageDimensions(rawTriptychBuf);
      delete cp.panelBoardSpoolPaths;
      delete cp.recipeSpoolPath;
      cp.panelBackdropIds = backdrops.map((b) => b.id);
      cp.usedBackdropIds = [...(cp.usedBackdropIds || []), ...cp.panelBackdropIds];
      cp.renderProvider = renderRes.provider;
      cp.renderProtocol = renderRes.protocol || settings.protocol;
      cp.renderModel = renderRes.model;
      cp.fellBackFromImageSize = Boolean(renderRes.fellBackFromImageSize);
      cp.fellBackFromAspectRatio = Boolean(renderRes.fellBackFromAspectRatio);
      if (rawDims) {
        cp.rawWidth = rawDims.width;
        cp.rawHeight = rawDims.height;
      } else {
        delete cp.rawWidth;
        delete cp.rawHeight;
      }
      cp.rawSpoolPath = toSpoolRelPath(rawAbsPath);
      cp.rawMimeType = magic.mime;
      delete cp.lastError;

      return {
        outcome: "requeue",
        stage: "slice",
        pool: "cv_sidecar",
        priority: 100,
        maxAttempts: 2,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Slicing & saving`,
      };
    } catch (err) {
      for (const p of boardAbsPaths) unlinkSafe(p);
      unlinkSafe(rawAbsPath);
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = err instanceof Error ? err.message : "Upstream image gateway failed";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      logWarn({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_failed",
        ok: false,
        error: msg,
        meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "generate" },
      });
      throw new FatalJobError(msg, {
        code: "GENERATE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  if (job.stage === "slice") {
    const sliceReservationKey = getJobReservationKey(job.id);
    const triplet =
      (cp.activeTripletIndex !== null
        ? triplets.find((t) => t.tripletIndex === cp.activeTripletIndex)
        : undefined) || triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    if (isMultiUserInitialized() && !sliceReservationKey) {
      triplet.status = "planned";
      delete triplet.error;
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      return {
        outcome: "requeue",
        stage: "compose",
        pool: "cv_sidecar",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    if (sliceReservationKey && hasCommittedReservation(sliceReservationKey)) {
      // Crash after the DB commit proof was written but before the job stage
      // was persisted. The lookbooks already exist; confirm instead of
      // re-slicing, re-uploading, or refunding an already-saved render.
      confirmJobRenderCredit(job.id);
      const committedLookbooks = getAllLookbooks();
      for (const panel of triplet.panels) {
        const lb =
          committedLookbooks.find((entry) => entry.signatureHash === panel.signatureHash) ||
          committedLookbooks.find((entry) => entry.id === `trip_${panel.signatureHash}`);
        if (lb) panel.lookbookUrl = lb.filePath;
      }
      const recoveredSettings = resolveEffectiveRenderSettings(cfg, user);
      const usedCreditSource: "shared" | "byok" =
        recoveredSettings.keySource === "byok" ? "byok" : "shared";
      const rawSpoolRel = cp.rawSpoolPath;
      triplet.status = "done";
      triplet.creditSource = usedCreditSource;
      triplet.completedAt = new Date().toISOString();
      clearActiveTripletTransientFields(cp);
      delete cp.lastError;
      cp.activeTripletIndex = null;
      cp.completedTriplets = triplets.filter((t) => t.status === "done").length;
      cp.generatedLookbooksCount = cp.completedTriplets * 3;
      cp.creditsCharged += 1;
      const recoveredLaneCounts = computeLaneLookbookCounts(
        getAllGarments(),
        getAllLookbooks()
      );
      cp.unlockedCalibrationLanes = STYLE_LANE_IDS.filter(
        (l) => (recoveredLaneCounts.get(l) || 0) >= 2
      );
      logInfo({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_recovered",
        ok: true,
        meta: {
          jobId: job.id,
          tripletIndex: triplet.tripletIndex,
          creditSource: usedCreditSource,
          lookbooksSaved: 3,
        },
      });
      const hasMore = triplets.some((t) => t.status !== "done");
      const cleanupSpoolFiles = rawSpoolRel ? [rawSpoolRel] : undefined;
      if (hasMore) {
        return {
          outcome: "requeue",
          stage: "compose",
          pool: "cv_sidecar",
          priority: 80,
          maxAttempts: 1,
          checkpoint: cp as unknown as Record<string, unknown>,
          progressDone: cp.completedTriplets,
          progressTotal: triplets.length,
          progressLabel: `Triplet ${cp.completedTriplets}/${triplets.length} saved`,
          ...(cleanupSpoolFiles ? { cleanupSpoolFiles } : {}),
        };
      }
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        result: {
          completedTriplets: cp.completedTriplets,
          generatedLookbooksCount: cp.generatedLookbooksCount,
          creditsCharged: cp.creditsCharged,
          unlockedCalibrationLanes: cp.unlockedCalibrationLanes,
        },
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Baked ${cp.generatedLookbooksCount} lookbooks`,
        ...(cleanupSpoolFiles ? { cleanupSpoolFiles } : {}),
      };
    }

    let rawAbsPath: string | null = null;
    if (cp.rawSpoolPath) {
      try {
        rawAbsPath = resolveSpoolRelPath(cp.rawSpoolPath);
      } catch {
        rawAbsPath = null;
      }
    }
    if (!rawAbsPath || !fs.existsSync(rawAbsPath)) {
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = "Generated triptych spool file missing; credit refunded.";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      throw new FatalJobError(msg, {
        code: "SPOOL_MISSING",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }

    triplet.status = "slicing";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Slicing & saving`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    let dbCommitted = false;
    try {
      const rawTriptychBuf = fs.readFileSync(rawAbsPath);
      const sliced = await sliceTriptychWithWorker({
        imageBuffer: rawTriptychBuf,
        targetWidth: 720,
        targetHeight: 1280,
      });

      if (sliced.panels.length !== 3 || sliced.allPanelsGeometryValid === false) {
        throw new FatalJobError(
          "Sliced triptych failed panel geometry validation; credit refunded.",
          { code: "SLICE_GEOMETRY_INVALID" }
        );
      }

      const validatedPanels: Array<{
        outName: string;
        apiUrl: string;
        panelBuf: Buffer;
        panelMeta: TriptychPanelOutfitSummary;
        slicedPanel: (typeof sliced.panels)[number];
      }> = [];

      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panelMeta = triplet.panels[pIdx];
        const slicedPanel = sliced.panels[pIdx];
        const panelBuf = Buffer.from(slicedPanel.webpBase64, "base64");
        const magic = detectImageMagic(panelBuf);
        if (!magic || magic.ext !== "webp") {
          throw new FatalJobError(
            `Sliced panel ${pIdx + 1} failed WebP validation; credit refunded.`,
            { code: "SLICE_INVALID_IMAGE" }
          );
        }
        const outName = `trip_${panelMeta.signatureHash}.webp`;
        validatedPanels.push({
          outName,
          apiUrl: `/api/media/lookbooks/${outName}`,
          panelBuf,
          panelMeta,
          slicedPanel,
        });
      }

      const store = getMediaStore();
      for (const vp of validatedPanels) {
        await store.putObject(user.slug, `lookbooks/${vp.outName}`, vp.panelBuf, "image/webp");
      }

      const parsedRawDims =
        typeof cp.rawWidth === "number" && typeof cp.rawHeight === "number"
          ? { width: cp.rawWidth, height: cp.rawHeight }
          : parseImageDimensions(rawTriptychBuf);
      const createdAtIso = new Date().toISOString();

      const lbEntries: LookbookEntry[] = validatedPanels.map((vp, pIdx) => {
        const box = vp.slicedPanel.sourceBox;
        const panelRawWidth =
          Array.isArray(box) && box.length === 4 ? Math.max(0, box[2] - box[0]) : undefined;
        const panelRawHeight =
          Array.isArray(box) && box.length === 4 ? Math.max(0, box[3] - box[1]) : undefined;
        const baseMeta: LookbookRenderMeta = {
          source: "triptych",
          provider: cp.renderProvider,
          protocol: cp.renderProtocol,
          model: cp.renderModel,
          refMode: cp.refMode,
          requestedImageSize: "2K",
          fellBackFromImageSize: Boolean(cp.fellBackFromImageSize),
          fellBackFromAspectRatio: Boolean(cp.fellBackFromAspectRatio),
          ...(parsedRawDims ? { rawWidth: parsedRawDims.width, rawHeight: parsedRawDims.height } : {}),
          ...(panelRawWidth ? { panelRawWidth } : {}),
          ...(panelRawHeight ? { panelRawHeight } : {}),
          ...(cp.panelBackdropIds?.[pIdx] ? { backdropId: cp.panelBackdropIds[pIdx] } : {}),
        };
        const renderMeta: LookbookRenderMeta = {
          ...baseMeta,
          ...evaluateRenderDegradation(baseMeta),
        };
        return {
          id: `trip_${vp.panelMeta.signatureHash}`,
          signatureHash: vp.panelMeta.signatureHash,
          semanticKey: vp.panelMeta.semanticKey,
          filePath: vp.apiUrl,
          title: vp.panelMeta.title,
          garmentIds: vp.panelMeta.garmentIds,
          createdAt: createdAtIso,
          renderMeta,
        };
      });
      const dequeueHashes = validatedPanels.map((vp) => vp.panelMeta.signatureHash);
      const rawSpoolRel = cp.rawSpoolPath;
      const { supersededFilePaths } = commitLookbooksAndDequeueBatch(lbEntries, dequeueHashes, {
        replaceMatching: true,
        ...(sliceReservationKey ? { reservationKey: sliceReservationKey } : {}),
      });
      dbCommitted = true;
      confirmJobRenderCredit(job.id);
      const usedCreditSource: "shared" | "byok" =
        resolveEffectiveRenderSettings(cfg, user).keySource === "byok" ? "byok" : "shared";
      if (supersededFilePaths.length > 0) {
        await cleanupSupersededLookbookMedia(user.slug, supersededFilePaths, traceId);
      }

      for (const vp of validatedPanels) {
        vp.panelMeta.lookbookUrl = vp.apiUrl;
        vp.panelMeta.framingMode = vp.slicedPanel.framingMode;
        vp.panelMeta.qaPassed = vp.slicedPanel.qaPassed;
      }

      triplet.status = "done";
      triplet.creditSource = usedCreditSource;
      triplet.seamConfidence = sliced.seamConfidence;
      triplet.completedAt = new Date().toISOString();

      clearActiveTripletTransientFields(cp);
      delete cp.lastError;
      cp.activeTripletIndex = null;

      cp.completedTriplets = triplets.filter((t) => t.status === "done").length;
      cp.generatedLookbooksCount = cp.completedTriplets * 3;
      cp.creditsCharged += 1;

      const updatedLaneCounts = computeLaneLookbookCounts(getAllGarments(), getAllLookbooks());
      cp.unlockedCalibrationLanes = STYLE_LANE_IDS.filter(
        (l) => (updatedLaneCounts.get(l) || 0) >= 2
      );

      logInfo({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_complete",
        ok: true,
        meta: {
          jobId: job.id,
          tripletIndex: triplet.tripletIndex,
          creditSource: usedCreditSource,
          seamConfidence: sliced.seamConfidence,
          dividers: sliced.dividers,
          lookbooksSaved: 3,
        },
      });

      const hasMore = triplets.some((t) => t.status !== "done");
      const cleanupSpoolFiles = rawSpoolRel ? [rawSpoolRel] : undefined;
      if (hasMore) {
        return {
          outcome: "requeue",
          stage: "compose",
          pool: "cv_sidecar",
          priority: 80,
          maxAttempts: 1,
          checkpoint: cp as unknown as Record<string, unknown>,
          progressDone: cp.completedTriplets,
          progressTotal: triplets.length,
          progressLabel: `Triplet ${cp.completedTriplets}/${triplets.length} saved`,
          ...(cleanupSpoolFiles ? { cleanupSpoolFiles } : {}),
        };
      }

      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        result: {
          completedTriplets: cp.completedTriplets,
          generatedLookbooksCount: cp.generatedLookbooksCount,
          creditsCharged: cp.creditsCharged,
          unlockedCalibrationLanes: cp.unlockedCalibrationLanes,
        },
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Baked ${cp.generatedLookbooksCount} lookbooks`,
        ...(cleanupSpoolFiles ? { cleanupSpoolFiles } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Triptych slice failed";
      if (!dbCommitted && !(err instanceof FatalJobError) && ctx.job.attempts < ctx.job.maxAttempts) {
        cp.lastError = msg;
        logWarn({
          traceId,
          jobId: job.id,
          category: "imgen.gateway",
          event: "triptych.slice_retry",
          ok: false,
          error: msg,
          meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, attempts: ctx.job.attempts },
        });
        throw new RetryableJobError(msg, {
          code: "SLICE_RETRY",
          checkpoint: cp as unknown as Record<string, unknown>,
        });
      }

      if (!dbCommitted) {
        unlinkSafe(rawAbsPath);
        clearActiveTripletTransientFields(cp);
        cp.activeTripletIndex = null;
        triplet.status = "failed";
        triplet.error = msg;
        cp.lastError = msg;
        logWarn({
          traceId,
          jobId: job.id,
          category: "imgen.gateway",
          event: "triptych.triplet_failed",
          ok: false,
          error: msg,
          meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "slice" },
        });
      }

      throw new FatalJobError(msg, {
        code: err instanceof FatalJobError ? err.code : "SLICE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  throw new FatalJobError(`Unknown triptych stage '${job.stage}'`, {
    code: "UNKNOWN_STAGE",
  });
}

const FATAL_TRIPTYCH_PREFLIGHT_CODES = new Set([
  "LIVE_GEN_DISABLED",
  "POLICY_BLOCKED",
  "MISSING_API_KEY",
  "MISSING_PROFILE_REF",
  "CANCELLED",
]);

export async function runSingleTriptychTriplet(opts: {
  ctx: JobHandlerContext;
  triplet: TriptychTripletRecord;
  useProfileRef: boolean;
  usedBackdropIds?: string[];
  progressDone: number;
  progressTotal: number;
  tripletLabel: string;
  onProgress?: (patch: { label: string }) => void;
}): Promise<
  | {
      ok: true;
      rendered: Array<{
        signatureHash: string;
        filePath?: string;
        provider?: string;
        model?: string;
      }>;
      usedBackdropIds: string[];
    }
  | {
      ok: false;
      quotaPaused?: boolean;
      code?: string;
      reason: string;
      fatal?: boolean;
    }
> {
  const cfg = loadConfig(opts.ctx.user.slug);
  const tripletCopy = structuredClone(opts.triplet);
  tripletCopy.status = "planned";
  delete tripletCopy.error;

  const initialCp: TriptychJobCheckpoint = {
    triplets: [tripletCopy],
    completedTriplets: 0,
    generatedLookbooksCount: 0,
    creditsCharged: 0,
    unlockedCalibrationLanes: [],
    activeTripletIndex: null,
    usedBackdropIds: [...(opts.usedBackdropIds || [])],
  };

  const syntheticJob: JobRecord = {
    ...opts.ctx.job,
    type: "triptych.run",
    pool: "cv_sidecar",
    stage: "compose",
    attempts: 1,
    maxAttempts: 1,
    payload: {
      stylePack: cfg.userProfile.stylePack,
      source: "bake_queue",
      useProfileRef: opts.useProfileRef,
      totalTriplets: 1,
    },
    checkpoint: initialCp as unknown as Record<string, unknown>,
  };

  let latestCp: TriptychJobCheckpoint = initialCp;
  let lastRenderProvider: ImageGenProvider | undefined;
  let lastRenderModel: string | undefined;

  const captureFromCp = (cpObj: Record<string, unknown> | undefined) => {
    if (!cpObj) return;
    latestCp = cpObj as unknown as TriptychJobCheckpoint;
    if (latestCp.renderProvider) lastRenderProvider = latestCp.renderProvider;
    if (latestCp.renderModel) lastRenderModel = latestCp.renderModel;
  };

  const emitProgress = (rawLabel?: string) => {
    const cleanLabel = rawLabel ? `${opts.tripletLabel}: ${rawLabel}` : opts.tripletLabel;
    if (opts.onProgress) {
      opts.onProgress({ label: cleanLabel });
    } else {
      opts.ctx.updateProgress({
        done: opts.progressDone,
        total: opts.progressTotal,
        label: cleanLabel,
      });
    }
  };

  const syntheticCtx: JobHandlerContext = {
    job: syntheticJob,
    user: opts.ctx.user,
    spoolDir: opts.ctx.spoolDir,
    updateProgress: (patch) => {
      if (patch.checkpoint) {
        syntheticJob.checkpoint = patch.checkpoint;
        captureFromCp(patch.checkpoint);
      }
      emitProgress(patch.label);
    },
    updateCheckpoint: (cp) => {
      syntheticJob.checkpoint = cp;
      captureFromCp(cp);
      emitProgress();
    },
    isCancelRequested: opts.ctx.isCancelRequested,
  };

  try {
    while (true) {
      if (opts.ctx.isCancelRequested()) {
        releaseJobRenderCredit(opts.ctx.job.id, "CANCELLED");
        emitProgress("Cancelled");
        return {
          ok: false,
          code: "CANCELLED",
          reason: "Cancelled by user",
          fatal: true,
        };
      }

      try {
        const outcome = await handleTriptychJob(syntheticCtx);
        if (outcome.checkpoint) {
          syntheticJob.checkpoint = outcome.checkpoint;
          captureFromCp(outcome.checkpoint);
        }
        const outcomeCleanupSpoolFiles =
          "cleanupSpoolFiles" in outcome ? outcome.cleanupSpoolFiles : undefined;
        const cleanupOutcomeSpoolFiles = (files: string[] | undefined) => {
          for (const rel of files || []) {
            try {
              unlinkSafe(resolveSpoolRelPath(rel));
            } catch {
              // ignore
            }
          }
        };
        if (outcome.outcome === "requeue") {
          syntheticJob.stage = outcome.stage;
          syntheticJob.attempts = 1;
          syntheticJob.maxAttempts = outcome.maxAttempts ?? 1;
          cleanupOutcomeSpoolFiles(outcomeCleanupSpoolFiles);
          emitProgress(outcome.progressLabel);
          continue;
        }
        cleanupOutcomeSpoolFiles(outcomeCleanupSpoolFiles);
        emitProgress(outcome.progressLabel);
        const doneTriplet = latestCp.triplets?.[0];
        return {
          ok: true,
          rendered: (doneTriplet?.panels || []).map((p) => ({
            signatureHash: p.signatureHash,
            ...(p.lookbookUrl ? { filePath: p.lookbookUrl } : {}),
            ...(lastRenderProvider ? { provider: lastRenderProvider } : {}),
            ...(lastRenderModel ? { model: lastRenderModel } : {}),
          })),
          usedBackdropIds: Array.isArray(latestCp.usedBackdropIds)
            ? latestCp.usedBackdropIds
            : [],
        };
      } catch (err) {
        if (err instanceof RetryableJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          if (syntheticJob.attempts < syntheticJob.maxAttempts) {
            syntheticJob.attempts += 1;
            continue;
          }
          releaseJobRenderCredit(opts.ctx.job.id, err.code);
          emitProgress(err.message);
          return {
            ok: false,
            code: err.code,
            reason: err.message,
            fatal: false,
          };
        }
        if (err instanceof PauseJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          return {
            ok: false,
            quotaPaused: true,
            code: err.code,
            reason: err.message,
          };
        }
        if (err instanceof FatalJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          releaseJobRenderCredit(opts.ctx.job.id, err.code);
          emitProgress(err.message);
          return {
            ok: false,
            code: err.code,
            reason: err.message,
            fatal: FATAL_TRIPTYCH_PREFLIGHT_CODES.has(err.code),
          };
        }
        releaseJobRenderCredit(opts.ctx.job.id, "TRIPTYCH_ERROR");
        const msg = err instanceof Error ? err.message : "Triptych packing execution failed";
        emitProgress(msg);
        return {
          ok: false,
          code: "TRIPTYCH_ERROR",
          reason: msg,
          fatal: false,
        };
      }
    }
  } finally {
    // Best-effort cleanup of any leftover spool files from a failed triplet
    if (Array.isArray(latestCp.panelBoardSpoolPaths)) {
      for (const rel of latestCp.panelBoardSpoolPaths) {
        try {
          unlinkSafe(resolveSpoolRelPath(rel));
        } catch {
          // ignore
        }
      }
    }
    if (latestCp.rawSpoolPath) {
      try {
        unlinkSafe(resolveSpoolRelPath(latestCp.rawSpoolPath));
      } catch {
        // ignore
      }
    }
  }
}

export function getTriptychQuotaSummary(user: AuthUser): {
  usedShared: number;
  usedByok: number;
  effectiveCap: number;
  remainingShared: number;
  keySource: "byok" | "shared" | "none";
  canRender: boolean;
  blockedReason?: string;
} {
  const cfg = loadConfig();
  const settings = resolveEffectiveRenderSettings(cfg, user);
  const usage = getTodayRenderUsage(user.id);
  const effectiveCap = isMultiUserInitialized()
    ? user.dailyRenderQuota
    : cfg.integrations.dailyAutoRenderCap;
  const remainingShared = Math.max(0, effectiveCap - usage.sharedCount);

  if (!cfg.features.liveLookbookGeneration) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: "Live lookbook generation is disabled in your Settings.",
    };
  }
  if (settings.blockedReason) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: settings.blockedReason,
    };
  }
  if (settings.provider === "gemini_direct" && !settings.apiKey) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: "No Gemini API key configured.",
    };
  }
  if (isMultiUserInitialized() && settings.keySource !== "byok" && remainingShared <= 0) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared: 0,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: `Daily shared render quota reached (${usage.sharedCount}/${effectiveCap}).`,
    };
  }
  return {
    usedShared: usage.sharedCount,
    usedByok: usage.byokCount,
    effectiveCap,
    remainingShared,
    keySource: settings.keySource,
    canRender: true,
  };
}

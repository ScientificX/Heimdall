import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { loadAntigravityJobs, markHashCompletedInJobs, syncAntigravityJobs } from "@/lib/antigravity-bridge";
import { getClientIp, requireAuthUser } from "@/lib/auth";
import {
  buildBakeQueueItem,
  clearBakeQueue,
  getBakeQueue,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "@/lib/bake-queue";
import {
  getDataDir,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  readUserSecretField,
  saveCliProxyApiKey,
  saveConfig,
  saveGeminiApiKey,
  saveGlobalConfig,
} from "@/lib/config";
import {
  adjustPairwiseAffinity,
  archiveCombination,
  clearAllCalibrationData,
  clearArchivedCombinations,
  clearCalibrationDataForLane,
  commitLookbooksAndDequeueBatch,
  deleteLookbook,
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getDbRevision,
  getPairwiseAffinityMap,
  getRecentCalibratedPairKeys,
  logOutfitWorn,
  recordCalibrationAffinityDelta,
  recordTasteCalibrationSession,
  recordThermalFeedback,
  restoreArchivedCombination,
  transitionLaundryBatch,
  updateArchivedCombinationReason,
  updateGarmentFields,
} from "@/lib/db";
import {
  analyzeClosetUtilizationAndOrphans,
  buildSemanticKey,
  computeOutfitHash,
  computeTwinKeyFromIds,
  packTripCapsule,
  simulatePurchaseUnlock,
} from "@/lib/engine";
import { buildTwinCanonicalMap } from "@/lib/garment-rules";
import {
  buildCalibrationDuels,
  buildCalibrationOverview,
  buildFormalityCombinationAudit,
  computeArchiveTasteSignals,
  computeLanePoolCounts,
  extractOutfitStyleFeatures,
  solveTasteWeightsFromSession,
} from "@/lib/taste-calibrator";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  STYLE_LANE_IDS,
} from "@/lib/taste-lanes";
import type {
  AntigravityBakeJob,
  AuthUser,
  BakeQueueItem,
  CalibrationLaneId,
  ClosetAnalyticsReport,
  DayMode,
  FormalityBucketId,
  Garment,
  OutfitSlots,
  OutfitStyleFeatures,
  StyleLaneId,
  TasteDuelChoice,
  TriptychTripletRecord,
} from "@/lib/types";
import {
  canUseLiveGateway,
  cleanupSupersededLookbookMedia,
  probeImageGateway,
  resolveEffectiveRenderSettings,
} from "@/lib/lookbook-gen";
import { evaluateBakeQueuePackEligibility, planBakeQueuePacking } from "@/lib/triptych-baker";
import { createTraceId, logDebug, logError, logInfo, logWarn, sanitizeTraceId } from "@/lib/logger";
import {
  detectImageMagic,
  getMediaStore,
  inferContentType,
  parseImageDimensions,
} from "@/lib/media-store";
import { isValidSignatureHash, MAX_BAKE_IMAGE_BYTES } from "@/lib/antigravity-security";
import { formatOutfitPlusTitle } from "@/lib/style-packs";
import { registerDefaultJobHandlers } from "@/lib/job-handlers";
import {
  enqueueJob,
  ensureJobSchedulerStarted,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  resumeJob,
  toPublicJobSummary,
  waitForJob,
} from "@/lib/job-queue";
import { runWithTenant } from "@/lib/tenant-context";
import { getFiveDayCommuteForecast } from "@/lib/weather";

const analyticsCache = new Map<string, ClosetAnalyticsReport>();

async function dispatchAntigravityViaQueue(opts: {
  user: AuthUser;
  items: BakeQueueItem[];
  mode: "flush_queue" | "direct_single";
  traceId: string;
  priority: number;
  asyncMode?: boolean;
  replaceExisting?: boolean;
  rotationSalt?: string;
}) {
  registerDefaultJobHandlers();
  ensureJobSchedulerStarted();

  const { job: queueJob } = enqueueJob({
    user: opts.user,
    type: "antigravity.bake",
    pool: "antigravity_rpc",
    stage: "dispatch",
    priority: opts.priority,
    maxAttempts: 1,
    payload: {
      items: opts.items,
      mode: opts.mode,
      ...(opts.replaceExisting ? { replaceExisting: true } : {}),
      ...(opts.rotationSalt ? { rotationSalt: opts.rotationSalt } : {}),
    },
    progressTotal: Math.max(1, opts.items.length),
    progressLabel:
      opts.mode === "direct_single"
        ? "Dispatching single render to Antigravity"
        : "Dispatching bake queue to Antigravity",
    traceId: opts.traceId,
  });

  if (opts.asyncMode) {
    return { async: true as const, queueJob };
  }

  const done = await waitForJob(queueJob.id, {
    timeoutMs: 60_000,
    stopOnWaitingExternal: true,
  });
  if (done.status === "failed") {
    return {
      async: false as const,
      queueJob: done,
      dispatch: {
        ok: false as const,
        reason: done.errorMessage || "Failed to dispatch bake job to Antigravity.",
        ...(Array.isArray(done.checkpoint?.skippedHashes)
          ? { skippedHashes: done.checkpoint.skippedHashes as string[] }
          : {}),
      },
    };
  }

  const resObj = (done.result || {}) as {
    ok?: boolean;
    job?: AntigravityBakeJob;
    skippedHashes?: string[];
    reason?: string;
  };
  return {
    async: false as const,
    queueJob: done,
    dispatch: {
      ok: Boolean(resObj.ok ?? true),
      ...(resObj.job ? { job: resObj.job } : {}),
      ...(resObj.skippedHashes ? { skippedHashes: resObj.skippedHashes } : {}),
      ...(resObj.reason ? { reason: resObj.reason } : {}),
    },
  };
}

type ResolvedImgenEngine =
  | { ok: false; status: number; reason: string }
  | {
      ok: true;
      targetEngine: "live_gateway" | "antigravity_direct";
      requestedMode: string;
      gatewayCheck: { ready: boolean; reason?: string };
    };

function resolveImgenEngine(
  role: string,
  engineOverride?: unknown
): ResolvedImgenEngine {
  const isAdmin = role === "admin";
  const globalCfg = loadGlobalConfig();
  const requestedMode = String(
    engineOverride || (isAdmin ? globalCfg.integrations.directImgenMode : "live_gateway") || "auto"
  );
  if (requestedMode === "antigravity_direct" && !isAdmin) {
    return {
      ok: false,
      status: 403,
      reason: "Antigravity Bridge is restricted to admin users.",
    };
  }
  const gatewayCheck = canUseLiveGateway();
  const targetEngine: "live_gateway" | "antigravity_direct" =
    requestedMode === "live_gateway" || requestedMode === "antigravity_direct"
      ? requestedMode
      : !isAdmin
        ? "live_gateway"
        : gatewayCheck.ready
          ? "live_gateway"
          : "antigravity_direct";
  return {
    ok: true,
    targetEngine,
    requestedMode,
    gatewayCheck,
  };
}

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "X-Heimdall-Trace-Id": traceId },
  });
}

function collectPriorBackdropIds(signatureHash: string, garmentIds: string[]): string[] {
  const sortedSet = Array.from(new Set(garmentIds.map((id) => id.trim()).filter(Boolean)))
    .sort()
    .join(",");
  const ids = new Set<string>();
  for (const lb of getAllLookbooks()) {
    const hashMatches = Boolean(lb.signatureHash && lb.signatureHash === signatureHash);
    const legacySetMatches =
      !lb.signatureHash &&
      sortedSet.length > 0 &&
      Array.from(new Set((lb.garmentIds || []).map((id) => id.trim()).filter(Boolean)))
        .sort()
        .join(",") === sortedSet;
    if ((hashMatches || legacySetMatches) && lb.renderMeta?.backdropId) {
      ids.add(lb.renderMeta.backdropId);
    }
  }
  return Array.from(ids);
}

async function enqueueLiveLookbookRender(opts: {
  user: Parameters<typeof runWithTenant>[0];
  slots: OutfitSlots;
  dayMode: DayMode;
  traceId: string;
  asyncMode: boolean;
  regenerate?: boolean;
  rotationSalt?: string;
  excludeBackdropIds?: string[];
}) {
  registerDefaultJobHandlers();
  ensureJobSchedulerStarted();

  const signatureHash = computeOutfitHash(opts.slots);
  const slotIds = {
    baseTop: opts.slots.baseTop.id,
    midLayer: opts.slots.midLayer?.id || null,
    blazer: opts.slots.blazer?.id || null,
    outerwear: opts.slots.outerwear?.id || null,
    trousers: opts.slots.trousers?.id || null,
    footwear: opts.slots.footwear.id,
  };

  try {
    const { job, deduplicated } = enqueueJob({
      user: opts.user,
      type: "lookbook.render",
      pool: "imgen_gateway",
      stage: "render",
      priority: 90,
      maxAttempts: 1,
      idempotencyKey: `render:${signatureHash}`,
      payload: {
        signatureHash,
        dayMode: opts.dayMode,
        slotIds,
        ...(opts.regenerate ? { regenerate: true } : {}),
        ...(opts.rotationSalt ? { rotationSalt: opts.rotationSalt } : {}),
        ...(opts.excludeBackdropIds && opts.excludeBackdropIds.length > 0
          ? { excludeBackdropIds: opts.excludeBackdropIds }
          : {}),
      },
      progressTotal: 1,
      progressLabel: `Rendering ${formatOutfitPlusTitle(opts.slots)}`,
      traceId: opts.traceId,
    });

    if (opts.asyncMode) {
      return jsonTraced(
        {
          ok: true,
          async: true,
          deduplicated,
          engine: "live_gateway",
          job: toPublicJobSummary(job),
          bakeQueue: getBakeQueue(),
          traceId: opts.traceId,
        },
        opts.traceId,
        202
      );
    }

    const settings = resolveEffectiveRenderSettings(loadConfig(), opts.user);
    const waitTimeoutMs = Math.max(120_000, (settings.timeoutMs || 90_000) + 60_000);
    const done = await waitForJob(job.id, { timeoutMs: waitTimeoutMs });
    const resObj = (done.result || {}) as {
      filePath?: string;
      provider?: string;
      model?: string;
    };

    if (done.status === "completed") {
      return jsonTraced(
        {
          ok: true,
          filePath: resObj.filePath,
          provider: resObj.provider,
          model: resObj.model,
          engine: "live_gateway",
          jobId: done.id,
          bakeQueue: getBakeQueue(),
          traceId: opts.traceId,
        },
        opts.traceId
      );
    }

    return jsonTraced(
      {
        ok: false,
        provider: resObj.provider,
        model: resObj.model,
        reason: done.errorMessage || "Lookbook render failed.",
        engine: "live_gateway",
        jobId: done.id,
        bakeQueue: getBakeQueue(),
        traceId: opts.traceId,
      },
      opts.traceId
    );
  } catch (err) {
    if (err instanceof JobQueueBackpressureError) {
      return jsonTraced(
        { ok: false, error: err.message, reason: err.message, traceId: opts.traceId },
        opts.traceId,
        429
      );
    }
    if (err instanceof JobWaitTimeoutError) {
      return jsonTraced(
        { ok: false, error: err.message, reason: err.message, traceId: opts.traceId },
        opts.traceId,
        504
      );
    }
    throw err;
  }
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
    const clientSource = getClientIp(req);
    let action = "unknown";

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let body: Record<string, any>;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        body = (await req.json()) as Record<string, any>;
      } catch {
        return jsonTraced({ ok: false, error: "Invalid JSON body", traceId }, traceId, 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonTraced({ ok: false, error: "JSON object body is required", traceId }, traceId, 400);
      }
      action = String(body.action || "");

    if (action === "wear_outfit") {
      const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
      const dayMode = body.dayMode || "office_smart";
      const signatureHash = String(body.signatureHash || "manual");
      const briefWearOnly = Boolean(body.briefWearOnly);
      logOutfitWorn(garmentIds, dayMode, signatureHash, briefWearOnly);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "outfit.worn",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash,
        meta: { dayMode, briefWearOnly, pieceCount: garmentIds.length, clientSource },
      });
      return jsonTraced({ ok: true, traceId }, traceId);
    }

    if (action === "skip_outfit") {
      const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
      adjustPairwiseAffinity(garmentIds, -0.25);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "taste.skip",
        ok: true,
        durationMs: Date.now() - started,
        meta: { pieceCount: garmentIds.length },
      });
      return jsonTraced({ ok: true, traceId }, traceId);
    }

    if (action === "boost_outfit") {
      const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
      adjustPairwiseAffinity(garmentIds, +0.35);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "taste.boost",
        ok: true,
        durationMs: Date.now() - started,
        meta: { pieceCount: garmentIds.length },
      });
      return jsonTraced({ ok: true, traceId }, traceId);
    }

    if (action === "thermal_feedback") {
      const nextOffset = recordThermalFeedback(body.feedback);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "thermal.feedback",
        ok: true,
        durationMs: Date.now() - started,
        meta: { feedback: body.feedback, nextOffset },
      });
      return jsonTraced({ ok: true, thermalOffsetC: nextOffset, traceId }, traceId);
    }

    if (action === "laundry_batch") {
      const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
      transitionLaundryBatch(garmentIds, body.laundryAction);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "laundry.batch",
        ok: true,
        durationMs: Date.now() - started,
        meta: { laundryAction: body.laundryAction, count: garmentIds.length },
      });
      return jsonTraced({ ok: true, traceId }, traceId);
    }

    if (action === "update_garment") {
      updateGarmentFields(body.id, body.patch || {});
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "garment.updated",
        ok: true,
        durationMs: Date.now() - started,
        meta: { id: body.id, fields: Object.keys(body.patch || {}) },
      });
      return jsonTraced({ ok: true, traceId }, traceId);
    }

    if (action === "mark_incoming_delivered" || action === "mark_ct_delivered") {
      const all = getAllGarments().filter((g) => g.status === "incoming");
      for (const g of all) {
        updateGarmentFields(g.id, { status: "owned" });
      }
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "garment.incoming_delivered",
        ok: true,
        durationMs: Date.now() - started,
        meta: { count: all.length, action },
      });
      return jsonTraced({ ok: true, count: all.length, traceId }, traceId);
    }

    if (action === "update_config") {
      const rawPatch = (body.configPatch || {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = { ...rawPatch };

      // referencePhotoPath is exclusively managed by /api/profile/photo
      if (patch.userProfile && typeof patch.userProfile === "object") {
        const cleanProfile = { ...(patch.userProfile as Record<string, unknown>) };
        delete cleanProfile.referencePhotoPath;
        patch.userProfile = cleanProfile;
      }

      if (auth.user.role !== "admin") {
        delete patch.logging;
        if (patch.integrations && typeof patch.integrations === "object") {
          const curCfg = loadConfig();
          const globalCfg = isMultiUserInitialized() ? loadGlobalConfig() : null;
          const cleanInteg = { ...(patch.integrations as Record<string, unknown>) };
          if (cleanInteg.directImgenMode === "antigravity_direct") {
            cleanInteg.directImgenMode = "live_gateway";
          }
          if (cleanInteg.imageGen && typeof cleanInteg.imageGen === "object") {
            const reqImg = cleanInteg.imageGen as Record<string, unknown>;
            const nextImg: Record<string, unknown> = {
              ...curCfg.integrations.imageGen,
              provider: "gemini_direct",
              baseUrl: "",
              protocol: "gemini_v1beta",
            };
            if (typeof reqImg.model === "string" && reqImg.model.trim()) {
              const requestedModel = reqImg.model.trim();
              const byokAllowed = !globalCfg || globalCfg.policies.allowUserByok;
              const hasByok =
                byokAllowed && Boolean(readUserSecretField("geminiApiKey", auth.user.slug));
              const allowedByPolicy =
                !globalCfg ||
                (globalCfg.policies.allowUserModelSelection &&
                  globalCfg.policies.allowedSharedModels.includes(requestedModel));
              if (hasByok || allowedByPolicy) {
                nextImg.model = requestedModel;
              }
            }
            cleanInteg.imageGen = nextImg;
          }
          patch.integrations = cleanInteg;
        }
      }

      const updated = saveConfig(patch);
      if (
        auth.user.role === "admin" &&
        isMultiUserInitialized() &&
        patch.logging &&
        typeof patch.logging === "object"
      ) {
        saveGlobalConfig({ logging: updated.logging });
      }
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "config.updated",
        ok: true,
        durationMs: Date.now() - started,
        meta: { sections: Object.keys(patch) },
      });
      return jsonTraced({ ok: true, config: updated, traceId }, traceId);
    }

    if (action === "save_api_key") {
      const keyType = body.keyType === "cli_proxy" ? "cli_proxy" : "gemini";
      const multi = isMultiUserInitialized();
      if (auth.user.role !== "admin" && multi) {
        if (!loadGlobalConfig().policies.allowUserByok) {
          return jsonTraced(
            { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
            traceId,
            403
          );
        }
        if (keyType === "cli_proxy") {
          return jsonTraced(
            { ok: false, error: "Personal BYOK supports Official Gemini API keys only.", traceId },
            traceId,
            403
          );
        }
      }
      if (typeof body.apiKey !== "string") {
        return jsonTraced({ ok: false, error: "apiKey string is required", traceId }, traceId, 400);
      }
      const scope: "user" | "system" =
        body.scope === "system" && auth.user.role === "admin" ? "system" : "user";
      const hasValue = Boolean(body.apiKey.trim());
      if (keyType === "cli_proxy") {
        saveCliProxyApiKey(body.apiKey, scope);
      } else {
        saveGeminiApiKey(body.apiKey, scope);
      }
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "secrets.api_key_updated",
        ok: true,
        durationMs: Date.now() - started,
        meta: { keyType, scope, operation: hasValue ? "set" : "cleared" },
      });
      return jsonTraced({ ok: true, scope, traceId }, traceId);
    }

    if (action === "probe_image_gateway") {
      if (auth.user.role !== "admin") {
        if (isMultiUserInitialized() && !loadGlobalConfig().policies.allowUserByok) {
          return jsonTraced(
            { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
            traceId,
            403
          );
        }
        if (
          body.override?.provider === "cli_proxy_api" ||
          (typeof body.override?.baseUrl === "string" && body.override.baseUrl.trim() !== "")
        ) {
          return jsonTraced(
            { ok: false, error: "Custom gateway endpoints are restricted to administrators.", traceId },
            traceId,
            403
          );
        }
        const probe = await probeImageGateway(undefined, traceId, { onlyByokGemini: true });
        return jsonTraced({ ...probe, traceId }, traceId, probe.ok ? 200 : 400);
      }
      if (body.scope === "user") {
        if (isMultiUserInitialized() && !loadGlobalConfig().policies.allowUserByok) {
          return jsonTraced(
            { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
            traceId,
            403
          );
        }
        const probe = await probeImageGateway(undefined, traceId, { onlyByokGemini: true });
        return jsonTraced({ ...probe, traceId }, traceId, probe.ok ? 200 : 400);
      }
      const probe = await probeImageGateway(body.override, traceId, {
        useGlobalConfig: isMultiUserInitialized(),
      });
      return jsonTraced({ ...probe, traceId }, traceId);
    }

    if (action === "queue_bake_lookbook") {
      const all = getAllGarments();
      const byId = new Map(all.map((g) => [g.id, g]));
      const ids = body.slotIds || {};
      const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
      const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
      const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
      const isOnePiece = baseTop?.category === "dress_jumpsuit";
      if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
        logWarn({
          traceId,
          category: "http.api",
          event: "bake_queue.invalid_slots",
          ok: false,
          error: "Missing required garment slots.",
        });
        return jsonTraced({ ok: false, reason: "Missing required garment slots.", traceId }, traceId, 400);
      }
      const queued = await queueOutfitForBake(
        {
          baseTop,
          midLayer: ids.midLayer ? byId.get(ids.midLayer) : null,
          blazer: ids.blazer ? byId.get(ids.blazer) : null,
          outerwear: ids.outerwear ? byId.get(ids.outerwear) : null,
          trousers: isOnePiece ? null : trousers,
          footwear,
        },
        body.dayMode || "office_smart"
      );
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "bake_queue.added",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash: queued.item.signatureHash,
        meta: { alreadyQueued: queued.alreadyQueued, dayMode: body.dayMode || "office_smart" },
      });
      return jsonTraced({ ...queued, bakeQueue: getBakeQueue(), traceId }, traceId);
    }

    if (action === "remove_bake_queue_item") {
      if (body.clearAll) {
        clearBakeQueue();
      } else if (body.signatureHash) {
        removeBakeQueueItem(String(body.signatureHash));
      }
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: body.clearAll ? "bake_queue.cleared" : "bake_queue.removed",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash: body.signatureHash ? String(body.signatureHash) : undefined,
      });
      return jsonTraced({ ok: true, bakeQueue: getBakeQueue(), traceId }, traceId);
    }

    if (action === "archive_combination") {
      const all = getAllGarments();
      const byId = new Map(all.map((g) => [g.id, g]));
      const twinMap = buildTwinCanonicalMap(all);
      const ids = body.slotIds || {};

      let signatureHash = "";
      let semanticKey = "";
      let title = "";
      let garmentIds: string[] = [];
      let twinSignature = "";

      const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
      const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
      const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
      const isOnePiece = baseTop?.category === "dress_jumpsuit";

      if (baseTop && (trousers || isOnePiece) && footwear) {
        const slots: OutfitSlots = {
          baseTop,
          midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
          blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
          outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
          trousers: isOnePiece ? null : trousers,
          footwear,
        };
        signatureHash = computeOutfitHash(slots);
        semanticKey = buildSemanticKey(slots);
        garmentIds = [
          slots.outerwear,
          slots.blazer,
          slots.midLayer,
          slots.baseTop,
          slots.trousers,
          slots.footwear,
        ]
          .filter(Boolean)
          .map((g) => g!.id);
        twinSignature = computeTwinKeyFromIds(garmentIds, twinMap);
        title = [
          slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name,
          slots.baseTop.name,
          slots.trousers?.name || slots.footwear.name,
        ]
          .filter(Boolean)
          .join(" + ");
      } else {
        signatureHash = String(body.signatureHash || "").trim();
        garmentIds = Array.isArray(body.garmentIds)
          ? body.garmentIds.map((x: unknown) => String(x)).filter(Boolean)
          : [];
        if (!signatureHash || garmentIds.length === 0) {
          return NextResponse.json(
            { ok: false, reason: "Missing outfit slots or signature/garmentIds to archive." },
            { status: 400 }
          );
        }
        semanticKey = String(body.semanticKey || "");
        twinSignature = computeTwinKeyFromIds(garmentIds, twinMap);
        title =
          String(body.title || "").trim() ||
          garmentIds
            .slice(0, 3)
            .map((gid) => byId.get(gid)?.name || gid)
            .join(" + ");
      }

      const archived = archiveCombination({
        signatureHash,
        twinSignature,
        semanticKey,
        title,
        dayMode: body.dayMode || "office_smart",
        garmentIds,
        lookbookImage: body.lookbookImage ? String(body.lookbookImage) : null,
        reason: String(body.reason || "").trim().slice(0, 140),
      });
      removeBakeQueueItem(signatureHash);

      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "combination.archived",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash,
        meta: { title, reason: archived.reason || undefined },
      });

      return jsonTraced(
        {
          ok: true,
          archived,
          archivedCombinations: getAllArchivedCombinations(),
          bakeQueue: getBakeQueue(),
          traceId,
        },
        traceId
      );
    }

    if (action === "restore_archived_combination") {
      if (body.clearAll) {
        clearArchivedCombinations();
      } else if (body.signatureHash) {
        restoreArchivedCombination(String(body.signatureHash));
      } else {
        return jsonTraced({ ok: false, reason: "Missing signatureHash", traceId }, traceId, 400);
      }
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: body.clearAll ? "combination.archived_cleared" : "combination.restored",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash: body.signatureHash ? String(body.signatureHash) : undefined,
      });
      return jsonTraced(
        {
          ok: true,
          archivedCombinations: getAllArchivedCombinations(),
          traceId,
        },
        traceId
      );
    }

    if (action === "update_archived_reason") {
      const signatureHash = String(body.signatureHash || "").trim();
      if (!signatureHash) {
        return jsonTraced({ ok: false, reason: "Missing signatureHash", traceId }, traceId, 400);
      }
      const reason = String(body.reason || "").trim().slice(0, 140);
      updateArchivedCombinationReason(signatureHash, reason);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "combination.reason_updated",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash,
        meta: { reason },
      });
      return jsonTraced(
        {
          ok: true,
          archivedCombinations: getAllArchivedCombinations(),
          traceId,
        },
        traceId
      );
    }

    if (action === "pack_trip") {
      const garments = getAllGarments();
      const affinity = getPairwiseAffinityMap();
      const lookbooks = getAllLookbooks();
      const archivedFilter = getArchivedCombinationFilter();
      const plan = packTripCapsule(garments, body.days || [], affinity, lookbooks, archivedFilter);
      return NextResponse.json({ ok: true, plan });
    }

    if (action === "closet_analytics") {
      const cfg = loadConfig();
      const rev = getDbRevision();
      const key = `${auth.user.id}|${rev}|${cfg.userProfile.stylePack}|${cfg.features.includeIncomingOrders ? 1 : 0}`;
      let report = analyticsCache.get(key);
      if (!report) {
        const garments = getAllGarments();
        const forecasts = await getFiveDayCommuteForecast();
        const affinity = getPairwiseAffinityMap();
        const lookbooks = getAllLookbooks();
        const archivedFilter = getArchivedCombinationFilter();
        report = analyzeClosetUtilizationAndOrphans(
          garments,
          forecasts[0],
          affinity,
          lookbooks,
          archivedFilter
        );
        if (analyticsCache.size >= 16) {
          const oldest = analyticsCache.keys().next().value;
          if (oldest) analyticsCache.delete(oldest);
        }
        analyticsCache.set(key, report);
      }
      return jsonTraced({ ok: true, analytics: report, traceId }, traceId);
    }

    if (action === "simulate_purchase") {
      if (!body.candidate || typeof body.candidate !== "object" || Array.isArray(body.candidate)) {
        return jsonTraced({ ok: false, error: "candidate object is required", traceId }, traceId, 400);
      }
      const garments = getAllGarments();
      const forecasts = await getFiveDayCommuteForecast();
      const affinity = getPairwiseAffinityMap();
      const lookbooks = getAllLookbooks();
      const sim = simulatePurchaseUnlock(garments, body.candidate, forecasts[0], affinity, lookbooks);
      return jsonTraced({ ok: true, simulation: sim, traceId }, traceId);
    }

    if (action === "generate_live_lookbook") {
      const all = getAllGarments();
      const byId = new Map(all.map((g) => [g.id, g]));
      const ids = body.slotIds || {};
      const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
      const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
      const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
      const isOnePiece = baseTop?.category === "dress_jumpsuit";
      if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
        return jsonTraced({ ok: false, reason: "Missing required garment slots.", traceId }, traceId, 400);
      }
      return enqueueLiveLookbookRender({
        user: auth.user,
        slots: {
          baseTop,
          midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
          blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
          outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
          trousers: isOnePiece ? null : trousers,
          footwear,
        },
        dayMode: (body.dayMode || "office_smart") as DayMode,
        traceId,
        asyncMode: body.async === true,
      });
    }

    if (action === "flush_bake_queue_to_antigravity") {
      if (auth.user.role !== "admin") {
        return jsonTraced(
          { ok: false, reason: "Antigravity Bridge is restricted to admin users.", traceId },
          traceId,
          403
        );
      }
      const queue = getBakeQueue();
      const targetHashes = Array.isArray(body.signatureHashes)
        ? body.signatureHashes.map((h: unknown) => String(h).trim()).filter(Boolean)
        : [];
      const targetItems =
        targetHashes.length > 0
          ? queue.filter((q) => targetHashes.includes(q.signatureHash))
          : queue;
      if (targetItems.length === 0) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "flush.empty",
          ok: false,
          error: "Bake queue is empty.",
        });
        return jsonTraced({ ok: false, reason: "Bake queue is empty.", traceId }, traceId, 400);
      }
      const dispatched = await dispatchAntigravityViaQueue({
        user: auth.user,
        items: targetItems,
        mode: "flush_queue",
        traceId,
        priority: 50,
        asyncMode: body.async === true,
      });
      if (dispatched.async) {
        return jsonTraced(
          {
            ok: true,
            async: true,
            queueJob: toPublicJobSummary(dispatched.queueJob),
            bakeQueue: getBakeQueue(),
            antigravityJobs: loadAntigravityJobs(),
            traceId,
          },
          traceId,
          202
        );
      }
      return jsonTraced(
        {
          ...dispatched.dispatch,
          bakeQueue: getBakeQueue(),
          antigravityJobs: loadAntigravityJobs(),
          traceId,
        },
        traceId
      );
    }

    if (action === "flush_bake_queue") {
      const resolved = resolveImgenEngine(auth.user.role, body.engineOverride);
      if (!resolved.ok) {
        return jsonTraced(
          { ok: false, reason: resolved.reason, traceId },
          traceId,
          resolved.status
        );
      }
      const queue = getBakeQueue();
      const targetHashes = Array.isArray(body.signatureHashes)
        ? body.signatureHashes.map((h: unknown) => String(h).trim()).filter(Boolean)
        : [];
      const targetItems =
        targetHashes.length > 0
          ? queue.filter((q) => targetHashes.includes(q.signatureHash))
          : queue;
      if (targetItems.length === 0) {
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "flush.empty",
          ok: false,
          error: "Bake queue is empty.",
        });
        return jsonTraced({ ok: false, reason: "Bake queue is empty.", traceId }, traceId, 400);
      }

      logInfo({
        traceId,
        category: "imgen.gateway",
        event: "flush.routed",
        meta: {
          requestedMode: resolved.requestedMode,
          resolvedEngine: resolved.targetEngine,
          count: targetItems.length,
          gatewayReady: resolved.gatewayCheck.ready,
          clientSource,
        },
      });

      if (resolved.targetEngine === "antigravity_direct") {
        const dispatched = await dispatchAntigravityViaQueue({
          user: auth.user,
          items: targetItems,
          mode: "flush_queue",
          traceId,
          priority: 50,
          asyncMode: body.async === true,
        });
        if (dispatched.async) {
          return jsonTraced(
            {
              ok: true,
              async: true,
              engine: "antigravity_direct",
              queueJob: toPublicJobSummary(dispatched.queueJob),
              bakeQueue: getBakeQueue(),
              antigravityJobs: loadAntigravityJobs(),
              traceId,
            },
            traceId,
            202
          );
        }
        return jsonTraced(
          {
            ...dispatched.dispatch,
            engine: "antigravity_direct",
            bakeQueue: getBakeQueue(),
            antigravityJobs: loadAntigravityJobs(),
            traceId,
          },
          traceId
        );
      }

      if (!resolved.gatewayCheck.ready) {
        return jsonTraced(
          {
            ok: false,
            engine: "live_gateway",
            fatal: true,
            reason: resolved.gatewayCheck.reason || "Live image gateway is not ready.",
            renderedCount: 0,
            requestedCount: targetItems.length,
            failedCount: targetItems.length,
            bakeQueue: getBakeQueue(),
            traceId,
          },
          traceId
        );
      }

      registerDefaultJobHandlers();
      ensureJobSchedulerStarted();

      const signatureHashes = targetItems.map((item) => item.signatureHash);
      const packMode: "auto" | "singles" = body.packMode === "singles" ? "singles" : "auto";
      const useProfileRef = body.useProfileRef !== false;
      const cfg = loadConfig();
      const eligibility = await evaluateBakeQueuePackEligibility({
        user: auth.user,
        cfg,
        targetItems,
        packMode,
        useProfileRef,
      });

      let plannedTriplets: TriptychTripletRecord[] = [];
      let remainingSingleHashes = [...signatureHashes];
      if (eligibility.eligible) {
        const byId = new Map(getAllGarments().map((g) => [g.id, g]));
        const packed = planBakeQueuePacking(targetItems, byId);
        plannedTriplets = packed.triplets;
        remainingSingleHashes = packed.singles.map((s) => s.signatureHash);
      }

      const packSummary = {
        mode: plannedTriplets.length > 0 ? ("packed" as const) : ("singles" as const),
        tripletCount: plannedTriplets.length,
        singleCount: remainingSingleHashes.length,
        estimatedCredits: plannedTriplets.length + remainingSingleHashes.length,
        totalLooks: signatureHashes.length,
        ...(eligibility.eligible ? {} : { fallbackReason: eligibility.reason }),
      };

      const firstActiveHash =
        plannedTriplets[0]?.panels[0]?.signatureHash || remainingSingleHashes[0] || null;
      const flushCheckpoint = {
        remainingTriplets: plannedTriplets,
        remainingHashes: remainingSingleHashes,
        rendered: [],
        failed: [],
        activeHash: firstActiveHash,
        requestedTotal: signatureHashes.length,
        useProfileRef,
        packSummary,
      };
      const progressLabel =
        plannedTriplets.length > 0
          ? `Queued ${signatureHashes.length} look(s) -> ${plannedTriplets.length} triptych(s)${
              remainingSingleHashes.length > 0 ? ` + ${remainingSingleHashes.length} single(s)` : ""
            }`
          : `Queued ${signatureHashes.length} look(s) for gateway flush`;

      try {
        let { job, deduplicated } = enqueueJob({
          user: auth.user,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          stage: "flush",
          priority: 50,
          maxAttempts: 1,
          idempotencyKey: "bake:flush",
          payload: { signatureHashes, packMode, useProfileRef, packSummary },
          checkpoint: flushCheckpoint,
          progressTotal: signatureHashes.length,
          progressLabel,
          traceId,
        });

        if (deduplicated && job.status === "paused") {
          const resumed = resumeJob(job.id, {
            userSlug: auth.user.slug,
            stage: "flush",
            pool: "imgen_gateway",
            priority: 50,
            maxAttempts: 1,
            checkpoint: {
              ...flushCheckpoint,
              fatal: false,
            },
            result: null,
            progressDone: 0,
            progressTotal: signatureHashes.length,
            progressLabel: `Resuming flush (${signatureHashes.length} look(s))`,
          });
          if (resumed) {
            job = resumed.job;
            deduplicated = false;
          }
        }

        return jsonTraced(
          {
            ok: true,
            engine: "live_gateway",
            deduplicated,
            packSummary,
            job: toPublicJobSummary(job),
            bakeQueue: getBakeQueue(),
            traceId,
          },
          traceId,
          202
        );
      } catch (err) {
        if (err instanceof JobQueueBackpressureError) {
          return jsonTraced(
            { ok: false, error: err.message, reason: err.message, traceId },
            traceId,
            429
          );
        }
        if (err instanceof JobConflictError) {
          return jsonTraced(
            { ok: false, error: err.message, reason: err.message, traceId },
            traceId,
            409
          );
        }
        throw err;
      }
    }

    if (action === "direct_render_outfit") {
      const all = getAllGarments();
      const byId = new Map(all.map((g) => [g.id, g]));
      const ids = body.slotIds || {};
      const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
      const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
      const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
      const isOnePiece = baseTop?.category === "dress_jumpsuit";
      if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
        return jsonTraced({ ok: false, reason: "Missing required garment slots.", traceId }, traceId, 400);
      }
      const slots: OutfitSlots = {
        baseTop,
        midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
        blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
        outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
        trousers: isOnePiece ? null : trousers,
        footwear,
      };
      const resolved = resolveImgenEngine(auth.user.role, body.engineOverride);
      if (!resolved.ok) {
        return jsonTraced(
          { ok: false, reason: resolved.reason, traceId },
          traceId,
          resolved.status
        );
      }
      const { targetEngine, requestedMode, gatewayCheck } = resolved;
      const regenerate = body.regenerate === true;
      const signatureHash = computeOutfitHash(slots);
      const slotGarmentIds = [
        slots.outerwear?.id,
        slots.blazer?.id,
        slots.midLayer?.id,
        slots.baseTop.id,
        slots.trousers?.id,
        slots.footwear.id,
      ].filter((id): id is string => Boolean(id));
      const rawSalt =
        typeof body.rotationSalt === "string"
          ? body.rotationSalt.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)
          : "";
      const rotationSalt = regenerate
        ? rawSalt || crypto.randomBytes(4).toString("hex")
        : undefined;
      const excludeBackdropIds = regenerate
        ? collectPriorBackdropIds(signatureHash, slotGarmentIds)
        : undefined;

      logInfo({
        traceId,
        category: "imgen.gateway",
        event: "direct_render.routed",
        signatureHash,
        meta: {
          requestedMode,
          resolvedEngine: targetEngine,
          gatewayReady: gatewayCheck.ready,
          gatewayNote: gatewayCheck.reason,
          regenerate,
          clientSource,
        },
      });

      if (targetEngine === "live_gateway") {
        return enqueueLiveLookbookRender({
          user: auth.user,
          slots,
          dayMode: (body.dayMode || "office_smart") as DayMode,
          traceId,
          asyncMode: body.async === true,
          regenerate,
          rotationSalt,
          excludeBackdropIds,
        });
      }

      const dayMode = (body.dayMode || "office_smart") as DayMode;
      const transientItem = await buildBakeQueueItem(slots, dayMode, {
        rotationSalt,
        excludeBackdropIds,
      });
      const dispatched = await dispatchAntigravityViaQueue({
        user: auth.user,
        items: [transientItem],
        mode: "direct_single",
        traceId,
        priority: 90,
        asyncMode: body.async === true,
        replaceExisting: regenerate,
        rotationSalt,
      });
      if (dispatched.async) {
        return jsonTraced(
          {
            ok: true,
            async: true,
            engine: "antigravity_direct",
            queueJob: toPublicJobSummary(dispatched.queueJob),
            antigravityJobs: loadAntigravityJobs(),
            traceId,
          },
          traceId,
          202
        );
      }
      return jsonTraced(
        {
          ...dispatched.dispatch,
          engine: "antigravity_direct",
          antigravityJobs: loadAntigravityJobs(),
          traceId,
        },
        traceId
      );
    }

    if (action === "delete_lookbook") {
      const lookbookId =
        body.lookbookId !== undefined && body.lookbookId !== null
          ? String(body.lookbookId).trim()
          : "";
      const signatureHash =
        body.signatureHash !== undefined && body.signatureHash !== null
          ? String(body.signatureHash).trim()
          : "";

      if (lookbookId && !/^[a-zA-Z0-9_-]{2,96}$/.test(lookbookId)) {
        return jsonTraced({ ok: false, reason: "Invalid lookbookId.", traceId }, traceId, 400);
      }
      if (signatureHash && !isValidSignatureHash(signatureHash)) {
        return jsonTraced({ ok: false, reason: "Invalid signatureHash.", traceId }, traceId, 400);
      }
      if (!lookbookId && !signatureHash) {
        return jsonTraced(
          { ok: false, reason: "lookbookId or signatureHash is required.", traceId },
          traceId,
          400
        );
      }

      const { deletedIds, deletedFilePaths } = deleteLookbook({
        id: lookbookId || undefined,
        signatureHash: signatureHash || undefined,
      });
      if (deletedIds.length === 0) {
        return jsonTraced({ ok: false, reason: "Lookbook not found.", traceId }, traceId, 404);
      }

      await cleanupSupersededLookbookMedia(auth.user.slug, deletedFilePaths, traceId);

      logInfo({
        traceId,
        category: "imgen.gateway",
        event: "lookbook.deleted",
        ok: true,
        signatureHash: signatureHash || undefined,
        meta: {
          deletedIds,
          deletedFilesCount: deletedFilePaths.length,
        },
      });

      return jsonTraced(
        {
          ok: true,
          deletedIds,
          lookbooksCount: getAllLookbooks().length,
          traceId,
        },
        traceId
      );
    }

    if (action === "ingest_baked_lookbook") {
      if (auth.user.role !== "admin") {
        return jsonTraced(
          { ok: false, reason: "Antigravity Bridge is restricted to admin users.", traceId },
          traceId,
          403
        );
      }
      const signatureHash = String(body.signatureHash || "").trim();
      const semanticKey = String(body.semanticKey || "").trim();
      const title = String(body.title || "").trim() || `Look #${signatureHash}`;
      const fileName = String(body.fileName || "").trim();
      const garmentIds = Array.isArray(body.garmentIds)
        ? body.garmentIds.map((g: unknown) => String(g).trim()).filter(Boolean)
        : [];

      if (!isValidSignatureHash(signatureHash)) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          error: "Invalid or missing signatureHash.",
        });
        return jsonTraced(
          { ok: false, reason: "Invalid or missing signatureHash.", traceId },
          traceId,
          400
        );
      }
      if (!/^[a-zA-Z0-9_-]+\.(webp|png|jpg|jpeg)$/i.test(fileName)) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          signatureHash,
          error: "Invalid lookbook fileName.",
          meta: { fileName },
        });
        return jsonTraced(
          { ok: false, reason: "Invalid lookbook fileName.", traceId },
          traceId,
          400
        );
      }
      const lookbooksDir = path.resolve(getDataDir(), "lookbooks");
      const absFile = path.resolve(lookbooksDir, fileName);
      if (!absFile.startsWith(lookbooksDir + path.sep) || !fs.existsSync(absFile)) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          signatureHash,
          error: "Lookbook image file not found on disk.",
          meta: { fileName },
        });
        return jsonTraced(
          { ok: false, reason: "Lookbook image file not found on disk.", traceId },
          traceId,
          400
        );
      }
      const fileStat = fs.lstatSync(absFile);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          signatureHash,
          error: "Symlinks and non-regular files are forbidden.",
          meta: { fileName },
        });
        return jsonTraced(
          { ok: false, reason: "Lookbook path must be a non-symlink regular file.", traceId },
          traceId,
          400
        );
      }
      const fileBytes = fileStat.size;
      if (fileBytes < 4096 || fileBytes > MAX_BAKE_IMAGE_BYTES) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          signatureHash,
          error: "Lookbook image file size out of allowed bounds.",
          meta: { fileName, fileBytes },
        });
        return jsonTraced(
          { ok: false, reason: "Lookbook image file size out of allowed bounds.", traceId },
          traceId,
          400
        );
      }
      const fileBuf = fs.readFileSync(absFile);
      if (!detectImageMagic(fileBuf)) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "ingest.rejected",
          ok: false,
          signatureHash,
          error: "Lookbook file failed image magic-byte validation.",
          meta: { fileName, fileBytes },
        });
        return jsonTraced(
          { ok: false, reason: "Lookbook file failed image magic-byte validation.", traceId },
          traceId,
          400
        );
      }
      const store = getMediaStore();
      if (store.driver === "r2") {
        await store.putObject(
          auth.user.slug,
          `lookbooks/${fileName}`,
          fileBuf,
          inferContentType(fileName)
        );
      }

      const dims = parseImageDimensions(fileBuf);
      const entry = {
        id: `bake_${signatureHash}`,
        signatureHash,
        semanticKey,
        filePath: `/api/media/lookbooks/${fileName}`,
        title,
        garmentIds,
        createdAt: new Date().toISOString(),
        renderMeta: {
          source: "antigravity" as const,
          ...(dims ? { rawWidth: dims.width, rawHeight: dims.height } : {}),
          degraded: false,
        },
      };

      const { supersededFilePaths } = commitLookbooksAndDequeueBatch([entry], [signatureHash], {
        replaceMatching: true,
      });
      if (supersededFilePaths.length > 0) {
        await cleanupSupersededLookbookMedia(auth.user.slug, supersededFilePaths, traceId);
      }
      markHashCompletedInJobs(signatureHash, traceId);

      logInfo({
        traceId,
        category: "antigravity.bridge",
        event: "ingest.complete",
        ok: true,
        durationMs: Date.now() - started,
        signatureHash,
        meta: {
          filePath: entry.filePath,
          fileName,
          fileBytes,
          semanticKey,
          garmentCount: garmentIds.length,
          ingestSource: "http_api",
        },
      });

      return jsonTraced(
        {
          ok: true,
          filePath: entry.filePath,
          lookbooksCount: getAllLookbooks().length,
          traceId,
        },
        traceId
      );
    }

    if (action === "poll_antigravity_jobs") {
      if (auth.user.role !== "admin") {
        return jsonTraced(
          { ok: false, reason: "Antigravity Bridge is restricted to admin users.", traceId },
          traceId,
          403
        );
      }
      const { jobs, activeHashes } = await syncAntigravityJobs(traceId);
      logDebug({
        traceId,
        category: "antigravity.bridge",
        event: "jobs.polled",
        ok: true,
        durationMs: Date.now() - started,
        meta: {
          activeCount: activeHashes.length,
          jobsCount: jobs.length,
          runningJobs: jobs
            .filter((j) => j.status === "running")
            .map((j) => ({ jobId: j.jobId, runState: j.runState })),
        },
      });
      return jsonTraced(
        {
          ok: true,
          jobs,
          activeHashes,
          bakeQueue: getBakeQueue(),
          lookbooksCount: getAllLookbooks().length,
          traceId,
        },
        traceId
      );
    }

    if (action === "start_taste_calibration") {
      const garments = getAllGarments();
      const lookbooks = getAllLookbooks();
      const archived = getAllArchivedCombinations();
      const rawLane = typeof body.lane === "string" ? body.lane : "";
      const bucketFilter = body.bucketFilter ? (String(body.bucketFilter) as FormalityBucketId) : undefined;
      const lane: CalibrationLaneId = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
        ? (rawLane as CalibrationLaneId)
        : bucketFilter
          ? bucketToCalibrationLane(bucketFilter)
          : "office_smart";
      const recentPairs = getRecentCalibratedPairKeys(80, lane);
      const rounds = typeof body.rounds === "number" ? body.rounds : 10;

      const duels = buildCalibrationDuels(garments, lookbooks, archived, recentPairs, {
        lane,
        rounds,
      });
      const laneCounts = computeLanePoolCounts(garments, lookbooks, archived);
      const audit = buildFormalityCombinationAudit(garments, lookbooks, archived);
      const sessionId = `cal_${Date.now().toString(36)}_${traceId.slice(-4)}`;

      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "taste.calibration_started",
        ok: true,
        durationMs: Date.now() - started,
        meta: { sessionId, rounds: duels.length, lane, bucketFilter: bucketFilter || "none" },
      });

      return jsonTraced(
        {
          ok: true,
          sessionId,
          lane,
          laneCounts,
          duels,
          audit,
          traceId,
        },
        traceId
      );
    }

    if (action === "submit_taste_calibration") {
      const sessionId = String(body.sessionId || `cal_${Date.now().toString(36)}`);
      const rawLane = typeof body.lane === "string" ? body.lane : "";
      const lane: CalibrationLaneId = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
        ? (rawLane as CalibrationLaneId)
        : "office_smart";
      const decisions = Array.isArray(body.decisions)
        ? (body.decisions as Array<{
            roundIndex: number;
            axisFocus: string;
            leftHash: string;
            rightHash: string;
            choice: TasteDuelChoice;
          }>)
        : [];
      const candidateMeta = (body.candidates || {}) as Record<
        string,
        {
          garmentIds?: string[];
          title?: string;
          semanticKey?: string;
          filePath?: string;
          features?: OutfitStyleFeatures;
        }
      >;

      const garments = getAllGarments();
      const calTwinMap = buildTwinCanonicalMap(garments);
      const byId = new Map(garments.map((g) => [g.id, g]));
      const lookbooks = getAllLookbooks();
      const cfg = loadConfig();

      // Build feature map and process any archive_left / archive_right decisions first
      const featuresByHash = new Map<string, OutfitStyleFeatures>();
      let newlyArchivedCount = 0;

      const resolveCandidatePieces = (hash: string): { garmentIds: string[]; pieces: typeof garments } => {
        const metaIds = candidateMeta[hash]?.garmentIds;
        const lbMatch = lookbooks.find((l) => l.signatureHash === hash);
        const ids = Array.isArray(metaIds) && metaIds.length ? metaIds : lbMatch?.garmentIds || [];
        const pieces = ids.map((id) => byId.get(id)).filter(Boolean) as typeof garments;
        return { garmentIds: ids, pieces };
      };

      for (const d of decisions) {
        for (const h of [d.leftHash, d.rightHash]) {
          if (!h || featuresByHash.has(h)) continue;
          if (candidateMeta[h]?.features) {
            featuresByHash.set(h, candidateMeta[h].features!);
          } else {
            const { pieces } = resolveCandidatePieces(h);
            if (pieces.length > 0) {
              featuresByHash.set(h, extractOutfitStyleFeatures(pieces));
            }
          }
        }

        const rejectedHash =
          d.choice === "archive_left"
            ? d.leftHash
            : d.choice === "archive_right"
              ? d.rightHash
              : "";
        if (rejectedHash) {
          const { garmentIds } = resolveCandidatePieces(rejectedHash);
          if (garmentIds.length > 0) {
            const meta = candidateMeta[rejectedHash];
            archiveCombination({
              signatureHash: rejectedHash,
              twinSignature: computeTwinKeyFromIds(garmentIds, calTwinMap),
              semanticKey: meta?.semanticKey || "",
              title: meta?.title || `Calibrator Look #${rejectedHash}`,
              dayMode: "office_smart",
              garmentIds,
              lookbookImage: meta?.filePath || null,
              reason: "Archived in Taste Calibrator",
            });
            removeBakeQueueItem(rejectedHash);
            newlyArchivedCount += 1;
          }
        }

        if (cfg.features.tasteLearning) {
          if (d.choice === "left" || d.choice === "right") {
            const winHash = d.choice === "left" ? d.leftHash : d.rightHash;
            const loseHash = d.choice === "left" ? d.rightHash : d.leftHash;
            const winIds = resolveCandidatePieces(winHash).garmentIds;
            const loseIds = resolveCandidatePieces(loseHash).garmentIds;
            if (winIds.length >= 2) {
              recordCalibrationAffinityDelta(sessionId, lane, winIds, +0.16);
            }
            if (lane !== "high_low_audit" && loseIds.length >= 2) {
              recordCalibrationAffinityDelta(sessionId, lane, loseIds, -0.06);
            }
          } else if (d.choice === "archive_left" || d.choice === "archive_right") {
            const rejIds = resolveCandidatePieces(rejectedHash).garmentIds;
            if (rejIds.length >= 2) {
              recordCalibrationAffinityDelta(sessionId, lane, rejIds, -0.35);
            }
          }
        }
      }

      const allArchived = getAllArchivedCombinations();
      const archiveSignals = computeArchiveTasteSignals(garments, allArchived);
      const { profile, archetype, summary } = solveTasteWeightsFromSession(
        decisions,
        featuresByHash,
        cfg.tasteProfile,
        archiveSignals,
        lane
      );

      const updatedConfig = saveConfig({ tasteProfile: profile });
      if (decisions.length > 0) {
        recordTasteCalibrationSession(sessionId, decisions, lane);
      }
      const audit = buildFormalityCombinationAudit(garments, lookbooks, allArchived);
      const calibrationOverview = buildCalibrationOverview(garments, lookbooks, allArchived);

      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "taste.calibration_completed",
        ok: true,
        durationMs: Date.now() - started,
        meta: {
          sessionId,
          lane,
          rounds: decisions.length,
          newlyArchivedCount,
          totalArchived: allArchived.length,
          archetype,
          formalityBias: profile.formalityBias,
          formalityCohesion: profile.formalityCohesion,
          colorBoldness: profile.colorBoldness,
          contrastPreference: profile.contrastPreference,
          patternAppetite: profile.patternAppetite,
          laneWeights: lane !== "high_low_audit" ? profile.lanes?.[lane] : undefined,
        },
      });

      return jsonTraced(
        {
          ok: true,
          lane,
          tasteProfile: updatedConfig.tasteProfile,
          archetype,
          summary,
          newlyArchivedCount,
          archivedCombinations: allArchived,
          audit,
          calibrationOverview,
          traceId,
        },
        traceId
      );
    }

    if (action === "reset_taste_calibration") {
      const current = loadConfig();
      const rawLane = typeof body.lane === "string" ? body.lane : "";
      const laneToReset = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
        ? (rawLane as CalibrationLaneId)
        : undefined;

      const garments = getAllGarments();
      const lookbooks = getAllLookbooks();
      const archived = getAllArchivedCombinations();

      let dbCleared: Record<string, number> = {};
      let resetProfile;

      if (laneToReset === "high_low_audit") {
        dbCleared = clearCalibrationDataForLane("high_low_audit");
        const nextLanes = { ...(current.tasteProfile.lanes || {}) };
        const anyLaneCalibrated = STYLE_LANE_IDS.some((id) => Boolean(nextLanes[id]?.calibrated));
        const remainingRounds = STYLE_LANE_IDS.reduce(
          (sum, id) => sum + (nextLanes[id]?.roundsCompleted || 0),
          0
        );
        resetProfile = {
          ...current.tasteProfile,
          formalityCohesion: 0,
          cohesionCalibrated: false,
          calibrated: anyLaneCalibrated,
          roundsCompleted: remainingRounds,
        };
      } else if (laneToReset) {
        const styleLane = laneToReset as StyleLaneId;
        dbCleared = clearCalibrationDataForLane(styleLane);
        const nextLanes = {
          ...(current.tasteProfile.lanes || {}),
          [styleLane]: { ...DEFAULT_LANE_WEIGHTS },
        };
        const anyOtherCalibrated =
          STYLE_LANE_IDS.some((id) => id !== styleLane && Boolean(nextLanes[id]?.calibrated)) ||
          Boolean(current.tasteProfile.cohesionCalibrated) ||
          current.tasteProfile.formalityCohesion !== 0;
        const postOverview = buildCalibrationOverview(garments, lookbooks, archived);
        const remainingRounds =
          STYLE_LANE_IDS.reduce((sum, id) => sum + (nextLanes[id]?.roundsCompleted || 0), 0) +
          postOverview.lanes.high_low_audit.meaningfulSwipes;
        resetProfile = {
          ...current.tasteProfile,
          lanes: nextLanes,
          calibrated: anyOtherCalibrated,
          roundsCompleted: remainingRounds,
        };
      } else {
        dbCleared = clearAllCalibrationData();
        resetProfile = {
          calibrated: false,
          cohesionCalibrated: false,
          calibratedAt: null,
          roundsCompleted: 0,
          dismissedPrompt: false,
          includeArchiveSignals: current.tasteProfile.includeArchiveSignals,
          formalityBias: 0,
          formalityCohesion: 0,
          colorBoldness: 0,
          contrastPreference: 0,
          patternAppetite: 0,
          lanes: {},
        };
      }

      const updatedConfig = saveConfig({ tasteProfile: resetProfile });
      const audit = buildFormalityCombinationAudit(garments, lookbooks, archived);
      const calibrationOverview = buildCalibrationOverview(garments, lookbooks, archived);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "taste.calibration_reset",
        ok: true,
        durationMs: Date.now() - started,
        meta: { lane: laneToReset || "all", ...dbCleared },
      });
      return jsonTraced(
        {
          ok: true,
          lane: laneToReset || "all",
          tasteProfile: updatedConfig.tasteProfile,
          audit,
          calibrationOverview,
          cleared: dbCleared,
          traceId,
        },
        traceId
      );
    }

    if (action === "dismiss_taste_calibrator_prompt") {
      const current = loadConfig();
      const updatedConfig = saveConfig({
        tasteProfile: { ...current.tasteProfile, dismissedPrompt: true },
      });
      return jsonTraced({ ok: true, tasteProfile: updatedConfig.tasteProfile, traceId }, traceId);
    }

    logWarn({
      traceId,
      category: "http.api",
      event: "action.unknown",
      ok: false,
      meta: { action },
    });
    return jsonTraced({ ok: false, error: "Unknown action", traceId }, traceId, 400);
  } catch (err) {
    if (err instanceof JobQueueBackpressureError) {
      return jsonTraced({ ok: false, error: err.message, code: err.code, traceId }, traceId, 429);
    }
    if (err instanceof JobConflictError) {
      return jsonTraced({ ok: false, error: err.message, code: "JOB_CONFLICT", traceId }, traceId, 409);
    }
    if (err instanceof JobWaitTimeoutError) {
      return jsonTraced({ ok: false, error: err.message, code: "JOB_TIMEOUT", traceId }, traceId, 504);
    }
    const errMsg = err instanceof Error ? err.message : "Server error";
    const isClientErr = err instanceof Error && err.name === "ZodError";
    logError({
      traceId,
      category: "http.api",
      event: "action.exception",
      ok: false,
      durationMs: Date.now() - started,
      error: errMsg,
      meta: { action },
    });
    return jsonTraced({ ok: false, error: errMsg, traceId }, traceId, isClientErr ? 400 : 500);
  }
  });
}

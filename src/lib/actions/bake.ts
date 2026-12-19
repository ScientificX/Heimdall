import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { loadAntigravityJobs, markHashCompletedInJobs, syncAntigravityJobs } from "../antigravity/bridge";
import { getClientIp, requireAuthUser } from "../core/auth";
import {
  buildBakeQueueItem,
  clearBakeQueue,
  getBakeQueue,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "../lookbook/bake-queue";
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
} from "../core/config";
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
} from "../db";
import {
  buildSemanticKey,
  computeOutfitHash,
  computeTwinKeyFromIds,
} from "../styling/engine";
import { buildTwinCanonicalMap } from "../styling/garment-rules";
import {
  buildCalibrationDuels,
  buildCalibrationOverview,
  buildFormalityCombinationAudit,
  computeArchiveTasteSignals,
  computeLanePoolCounts,
  extractOutfitStyleFeatures,
  solveTasteWeightsFromSession,
} from "../styling/taste-calibrator";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  STYLE_LANE_IDS,
} from "../../shared/taste-lanes";
import type {
  AntigravityBakeJob,
  AppConfig,
  AuthUser,
  BakeQueuePackSummary,
  BakeQueueItem,
  CalibrationLaneId,
  ClosetAnalyticsReport,
  DayMode,
  FormalityBucketId,
  Garment,
  JobRecord,
  OutfitSlots,
  OutfitStyleFeatures,
  StyleLaneId,
  TasteDuelChoice,
  TriptychTripletRecord,
} from "../../types";
import {
  canUseLiveGateway,
  cleanupSupersededLookbookMedia,
  probeImageGateway,
  resolveEffectiveRenderSettings,
} from "../lookbook/generator";
import { evaluateBakeQueuePackEligibility, planBakeQueuePacking } from "../lookbook/triptych-baker";
import { createTraceId, logDebug, logError, logInfo, logWarn, sanitizeTraceId } from "../observability/logger";
import {
  detectImageMagic,
  getMediaStore,
  inferContentType,
  parseImageDimensions,
} from "../core/media-store";
import { isValidSignatureHash, MAX_BAKE_IMAGE_BYTES } from "../antigravity/security";
import { formatOutfitPlusTitle } from "../styling/style-packs";
import { ensureJobSystemReady } from "../jobs/bootstrap";
import {
  enqueueJob,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  resumeJob,
  toPublicJobSummary,
  waitForJob,
} from "../jobs/queue";
import { runWithTenant } from "../core/tenant-context";
import { getFiveDayCommuteForecast } from "../styling/weather";

import { jsonTraced } from "./http";
import type { ActionContext } from "./context";
import {
  collectPriorBackdropIds,
  dispatchAntigravityViaQueue,
  enqueueLiveLookbookRender,
  resolveImgenEngine,
} from "./runtime";

export interface EnqueueBakeQueueFlushInput {
  user: AuthUser;
  targetItems: BakeQueueItem[];
  traceId: string;
  packMode?: "auto" | "singles";
  useProfileRef?: boolean;
  idempotencyKey?: string;
  cfg?: AppConfig;
  eligibility?: Awaited<ReturnType<typeof evaluateBakeQueuePackEligibility>>;
}

export interface EnqueueBakeQueueFlushResult {
  job: JobRecord;
  deduplicated: boolean;
  packSummary: BakeQueuePackSummary;
  eligibility: Awaited<ReturnType<typeof evaluateBakeQueuePackEligibility>>;
  flushCheckpoint: Record<string, unknown>;
  progressLabel: string;
  signatureHashes: string[];
}

/**
 * Shared gateway flush planning/enqueue path for the public `flush_bake_queue` action and the
 * nightly scheduler. Callers own staging/cleanup; this helper never mutates `bake_queue`.
 */
export async function enqueueBakeQueueFlush(
  input: EnqueueBakeQueueFlushInput
): Promise<EnqueueBakeQueueFlushResult> {
  ensureJobSystemReady();

  const signatureHashes = input.targetItems.map((item) => item.signatureHash);
  const packMode: "auto" | "singles" = input.packMode === "singles" ? "singles" : "auto";
  const useProfileRef = input.useProfileRef !== false;
  const cfg = input.cfg ?? loadConfig();
  const eligibility =
    input.eligibility ??
    (await evaluateBakeQueuePackEligibility({
      user: input.user,
      cfg,
      targetItems: input.targetItems,
      packMode,
      useProfileRef,
    }));

  let plannedTriplets: TriptychTripletRecord[] = [];
  let remainingSingleHashes = [...signatureHashes];
  if (eligibility.eligible) {
    const byId = new Map(getAllGarments().map((g) => [g.id, g]));
    const packed = planBakeQueuePacking(input.targetItems, byId);
    plannedTriplets = packed.triplets;
    remainingSingleHashes = packed.singles.map((s) => s.signatureHash);
  }

  const packSummary: BakeQueuePackSummary = {
    mode: plannedTriplets.length > 0 ? "packed" : "singles",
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

  let { job, deduplicated } = enqueueJob({
    user: input.user,
    type: "bake_queue.flush",
    pool: "imgen_gateway",
    stage: "flush",
    priority: 50,
    maxAttempts: 1,
    idempotencyKey: input.idempotencyKey ?? "bake:flush",
    payload: { signatureHashes, packMode, useProfileRef, packSummary },
    checkpoint: flushCheckpoint,
    progressTotal: signatureHashes.length,
    progressLabel,
    traceId: input.traceId,
  });

  if (deduplicated && job.status === "paused") {
    const resumed = resumeJob(job.id, {
      userSlug: input.user.slug,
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

  return {
    job,
    deduplicated,
    packSummary,
    eligibility,
    flushCheckpoint,
    progressLabel,
    signatureHashes,
  };
}


export async function handleBakeActions(ctx: ActionContext): Promise<Response | null> {
  const { auth, body, traceId, started, clientSource, action } = ctx;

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
          try {
            const result = await enqueueBakeQueueFlush({
              user: auth.user,
              targetItems,
              traceId,
              packMode: body.packMode === "singles" ? "singles" : "auto",
              useProfileRef: body.useProfileRef !== false,
              idempotencyKey: "bake:flush",
            });
            return jsonTraced(
              {
                ok: true,
                engine: "live_gateway",
                deduplicated: result.deduplicated,
                packSummary: result.packSummary,
                job: toPublicJobSummary(result.job),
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

  return null;
}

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
  analyzeClosetUtilizationAndOrphans,
  buildSemanticKey,
  computeOutfitHash,
  computeTwinKeyFromIds,
  packTripCapsule,
  simulatePurchaseUnlock,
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

export async function dispatchAntigravityViaQueue(opts: {
  user: AuthUser;
  items: BakeQueueItem[];
  mode: "flush_queue" | "direct_single";
  traceId: string;
  priority: number;
  asyncMode?: boolean;
  replaceExisting?: boolean;
  rotationSalt?: string;
}) {
  ensureJobSystemReady();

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

export type ResolvedImgenEngine =
  | { ok: false; status: number; reason: string }
  | {
      ok: true;
      targetEngine: "live_gateway" | "antigravity_direct";
      requestedMode: string;
      gatewayCheck: { ready: boolean; reason?: string };
    };

export function resolveImgenEngine(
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

export function collectPriorBackdropIds(signatureHash: string, garmentIds: string[]): string[] {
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

export async function enqueueLiveLookbookRender(opts: {
  user: Parameters<typeof runWithTenant>[0];
  slots: OutfitSlots;
  dayMode: DayMode;
  traceId: string;
  asyncMode: boolean;
  regenerate?: boolean;
  rotationSalt?: string;
  excludeBackdropIds?: string[];
}) {
  ensureJobSystemReady();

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

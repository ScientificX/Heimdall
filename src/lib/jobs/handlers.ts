import crypto from "node:crypto";
import fs from "node:fs";
import {
  handleAntigravityBakeJob,
  reconcileAntigravityBakeJob,
} from "../antigravity/bridge";
import { getBakeQueue } from "../lookbook/bake-queue";
import { loadConfig } from "../core/config";
import { getAllGarments, insertGarmentsBatch } from "../db";
import { segmentAndOklchWithWorker } from "../enrichment/client";
import {
  commitEnrichmentJob,
  handleEnrichmentImportJob,
  retagEnrichmentJobItems,
  rotateEnrichmentItem,
} from "../enrichment/jobs";
import { tagSingleGarment } from "../enrichment/tagger";
import {
  cleanupSpoolDir,
  FatalJobError,
  hasExternalJobReconciler,
  hasJobHandler,
  JobConflictError,
  type JobHandlerContext,
  type JobStageOutcome,
  PauseJobError,
  registerExternalJobReconciler,
  registerJobHandler,
  resolveSpoolRelPath,
} from "./queue";
import { listLogDates, logInfo, logWarn, pruneOldLogs, readLocalLogsForDate } from "../observability/logger";
import { generateLiveLookbookIfEnabled } from "../lookbook/generator";
import { detectImageMagic, getMediaStore } from "../core/media-store";
import { backfillEntriesToOpenSearch, ensureOpenSearchTemplate } from "../observability/opensearch-sink";
import { enqueueRetagItems, handleRetagBatchJob } from "../enrichment/retag-queue";
import {
  handleTriptychJob,
  reconstructSlotsFromGarmentIds,
  runSingleTriptychTriplet,
} from "../lookbook/triptych-baker";
import type {
  ColorFamily,
  DayMode,
  EnrichmentSegmentationMethod,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OklchSwatch,
  OpenSearchAuthType,
  OutfitSlots,
  PatternType,
  TriptychTripletRecord,
} from "../../types";

const VALID_DAY_MODES = new Set<DayMode>([
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
]);

function normalizeDayMode(raw: unknown): DayMode {
  return typeof raw === "string" && VALID_DAY_MODES.has(raw as DayMode)
    ? (raw as DayMode)
    : "office_smart";
}

interface LookbookRenderPayload {
  signatureHash?: string;
  dayMode?: string;
  regenerate?: boolean;
  rotationSalt?: string;
  excludeBackdropIds?: string[];
  slotIds?: {
    baseTop?: string;
    midLayer?: string | null;
    blazer?: string | null;
    outerwear?: string | null;
    trousers?: string | null;
    footwear?: string;
  };
}

interface BakeFlushCheckpoint {
  remainingTriplets?: TriptychTripletRecord[];
  remainingHashes: string[];
  rendered: Array<{
    signatureHash: string;
    filePath?: string;
    provider?: string;
    model?: string;
  }>;
  failed: Array<{
    signatureHash: string;
    title: string;
    reason: string;
  }>;
  fatal?: boolean;
  stoppedReason?: string;
  activeHash?: string | null;
  usedBackdropIds?: string[];
  requestedTotal?: number;
  useProfileRef?: boolean;
  packSummary?: Record<string, unknown>;
  reservedCreditDate?: string;
  creditSource?: "shared" | "byok";
}

export async function handleLookbookRenderJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as unknown as LookbookRenderPayload;
  const ids = payload.slotIds || {};
  const byId = new Map(getAllGarments().map((g) => [g.id, g]));
  const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
  const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
  const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
  const isOnePiece = baseTop?.category === "dress_jumpsuit";

  if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
    throw new FatalJobError("Missing required garment slots.", { code: "INVALID_SLOTS" });
  }

  const slots: OutfitSlots = {
    baseTop,
    midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
    blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
    outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
    trousers: isOnePiece ? null : trousers,
    footwear,
  };

  const res = await generateLiveLookbookIfEnabled(slots, ctx.job.traceId, {
    dayMode: normalizeDayMode(payload.dayMode),
    replaceExisting: Boolean(payload.regenerate),
    rotationSalt: typeof payload.rotationSalt === "string" ? payload.rotationSalt : undefined,
    excludeBackdropIds: Array.isArray(payload.excludeBackdropIds)
      ? payload.excludeBackdropIds.map((id) => String(id)).filter(Boolean)
      : undefined,
  });
  if (!res.ok) {
    ctx.updateProgress({
      result: {
        provider: res.provider,
        model: res.model,
      },
    });
    throw new FatalJobError(res.reason || "Lookbook render failed.", {
      code: "RENDER_FAILED",
    });
  }

  return {
    outcome: "completed",
    result: {
      filePath: res.filePath,
      provider: res.provider,
      model: res.model,
    },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: "Lookbook cached",
  };
}

export async function handleBakeQueueFlushJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const cp = (ctx.job.checkpoint || {}) as Partial<BakeFlushCheckpoint>;
  const remainingTriplets = Array.isArray(cp.remainingTriplets)
    ? structuredClone(cp.remainingTriplets)
    : [];
  const remainingHashes = Array.isArray(cp.remainingHashes) ? [...cp.remainingHashes] : [];
  const rendered = Array.isArray(cp.rendered) ? [...cp.rendered] : [];
  const failed = Array.isArray(cp.failed) ? [...cp.failed] : [];
  let usedBackdropIds = Array.isArray(cp.usedBackdropIds)
    ? cp.usedBackdropIds.map((id) => String(id)).filter(Boolean)
    : [];
  const useProfileRef = cp.useProfileRef !== false;
  const packSummary = cp.packSummary;
  const tripletLookCount = remainingTriplets.reduce((acc, t) => acc + t.panels.length, 0);
  const requestedTotal =
    typeof cp.requestedTotal === "number" && Number.isFinite(cp.requestedTotal)
      ? Math.max(1, cp.requestedTotal)
      : tripletLookCount + remainingHashes.length + rendered.length + failed.length;

  const queue = getBakeQueue();
  const queueByHash = new Map(queue.map((q) => [q.signatureHash, q]));

  const buildCheckpoint = (extra?: Partial<BakeFlushCheckpoint>): Record<string, unknown> => ({
    ...(remainingTriplets.length > 0 ? { remainingTriplets } : {}),
    remainingHashes,
    rendered,
    failed,
    activeHash: null,
    usedBackdropIds,
    requestedTotal,
    ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
    ...(packSummary ? { packSummary } : {}),
    ...extra,
  });

  const buildResult = (extra?: Record<string, unknown>) => ({
    requestedCount: requestedTotal,
    renderedCount: rendered.length,
    failedCount: failed.length,
    activeHash: null as string | null,
    fatal: false,
    rendered,
    failed,
    ...(packSummary ? { packSummary } : {}),
    ...extra,
  });

  // Process packed 3-up triptych groups first before falling through to remaining singles
  let activeTriplet: TriptychTripletRecord | null = null;
  while (remainingTriplets.length > 0) {
    const candidate = remainingTriplets.shift()!;
    const presentHashes = candidate.panels
      .map((p) => p.signatureHash)
      .filter((h) => queueByHash.has(h));
    if (presentHashes.length === 0) {
      continue;
    }
    if (presentHashes.length < 3) {
      // User deleted 1-2 items from a planned triplet before it ran: dissolve survivors to singles
      for (const h of [...presentHashes].reverse()) {
        if (!remainingHashes.includes(h)) {
          remainingHashes.unshift(h);
        }
      }
      continue;
    }
    activeTriplet = candidate;
    break;
  }

  if (activeTriplet) {
    const doneBefore = rendered.length + failed.length;
    const firstHash = activeTriplet.panels[0]?.signatureHash || null;
    const tripletLabel = `Triptych (${Math.min(doneBefore + 1, requestedTotal)}-${Math.min(doneBefore + 3, requestedTotal)}/${requestedTotal})`;
    const activeSnapshot = buildCheckpoint({
      remainingTriplets: [activeTriplet, ...remainingTriplets],
      activeHash: firstHash,
    });
    const activeResult = buildResult({ activeHash: firstHash });
    ctx.updateProgress({
      done: doneBefore,
      total: requestedTotal,
      label: `Packing ${tripletLabel}`,
      checkpoint: activeSnapshot,
      result: activeResult,
    });

    const tripletRes = await runSingleTriptychTriplet({
      ctx,
      triplet: activeTriplet,
      useProfileRef,
      usedBackdropIds,
      progressDone: doneBefore,
      progressTotal: requestedTotal,
      tripletLabel,
      onProgress: ({ label, reservedCreditDate, creditSource }) => {
        if (reservedCreditDate) {
          activeSnapshot.reservedCreditDate = reservedCreditDate;
          activeSnapshot.creditSource = creditSource || "shared";
        } else {
          delete activeSnapshot.reservedCreditDate;
          delete activeSnapshot.creditSource;
        }
        ctx.updateProgress({
          done: doneBefore,
          total: requestedTotal,
          label,
          checkpoint: activeSnapshot,
          result: activeResult,
        });
      },
    });

    delete activeSnapshot.reservedCreditDate;
    delete activeSnapshot.creditSource;

    if (tripletRes.ok) {
      for (const entry of tripletRes.rendered) {
        rendered.push(entry);
      }
      usedBackdropIds = tripletRes.usedBackdropIds;
    } else if (tripletRes.quotaPaused) {
      const nextTriplets = [activeTriplet, ...remainingTriplets];
      const pausedResult = buildResult({
        fatal: true,
        stoppedReason: tripletRes.reason,
        activeHash: null,
      });
      ctx.updateProgress({
        done: rendered.length + failed.length,
        total: requestedTotal,
        label: tripletRes.reason,
        result: pausedResult,
      });
      logInfo({
        traceId: ctx.job.traceId,
        jobId: ctx.job.id,
        category: "imgen.gateway",
        event: "flush.complete",
        ok: rendered.length > 0,
        meta: {
          requestedCount: requestedTotal,
          renderedCount: rendered.length,
          failedCount: failed.length,
          fatal: true,
          stoppedReason: tripletRes.reason,
          ...(packSummary ? { packSummary } : {}),
        },
      });
      throw new PauseJobError(tripletRes.reason, {
        code: "QUOTA_PAUSED",
        checkpoint: buildCheckpoint({
          remainingTriplets: nextTriplets,
          fatal: true,
          stoppedReason: tripletRes.reason,
          activeHash: null,
        }),
      });
    } else {
      const reason = tripletRes.reason || "Triptych render failed";
      for (const panel of activeTriplet.panels) {
        failed.push({
          signatureHash: panel.signatureHash,
          title: panel.title,
          reason,
        });
      }
      const isFatalBlock =
        Boolean(tripletRes.fatal) ||
        /disabled|No Gemini API key|No CLIProxyAPI|Tenant context required|likeness reference photo/i.test(
          reason
        );
      if (isFatalBlock) {
        const fatalResult = buildResult({
          fatal: true,
          stoppedReason: reason,
          activeHash: null,
        });
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: fatalResult,
        });
        logInfo({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "imgen.gateway",
          event: "flush.complete",
          ok: rendered.length > 0,
          meta: {
            requestedCount: requestedTotal,
            renderedCount: rendered.length,
            failedCount: failed.length,
            fatal: true,
            stoppedReason: reason,
            ...(packSummary ? { packSummary } : {}),
          },
        });
        throw new FatalJobError(reason, {
          code: "GATEWAY_BLOCKED",
          checkpoint: buildCheckpoint({
            fatal: true,
            stoppedReason: reason,
            activeHash: null,
          }),
        });
      }
    }

    const doneAfter = rendered.length + failed.length;
    const freshQueueHashes = new Set(getBakeQueue().map((q) => q.signatureHash));
    const pendingTriplets = remainingTriplets.filter((t) =>
      t.panels.some((p) => freshQueueHashes.has(p.signatureHash))
    );
    const pendingHashes = remainingHashes.filter((h) => freshQueueHashes.has(h));
    if (pendingTriplets.length > 0 || pendingHashes.length > 0) {
      const nextActiveHash =
        pendingTriplets[0]?.panels[0]?.signatureHash || pendingHashes[0] || null;
      return {
        outcome: "requeue",
        stage: "flush",
        pool: "imgen_gateway",
        priority: 50,
        maxAttempts: 1,
        checkpoint: {
          remainingTriplets: pendingTriplets,
          remainingHashes: pendingHashes,
          rendered,
          failed,
          fatal: false,
          activeHash: nextActiveHash,
          usedBackdropIds,
          requestedTotal,
          ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
          ...(packSummary ? { packSummary } : {}),
        },
        result: buildResult({ activeHash: nextActiveHash }),
        progressDone: doneAfter,
        progressTotal: requestedTotal,
        progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
      };
    }

    const finalResult = buildResult();
    logInfo({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "imgen.gateway",
      event: "flush.complete",
      ok: rendered.length > 0,
      meta: {
        requestedCount: requestedTotal,
        renderedCount: rendered.length,
        failedCount: failed.length,
        fatal: false,
        ...(packSummary ? { packSummary } : {}),
      },
    });
    return {
      outcome: "completed",
      checkpoint: {
        remainingTriplets: [],
        remainingHashes: [],
        rendered,
        failed,
        fatal: false,
        activeHash: null,
        usedBackdropIds,
        requestedTotal,
        ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
        ...(packSummary ? { packSummary } : {}),
      },
      result: finalResult,
      progressDone: doneAfter,
      progressTotal: requestedTotal,
      progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
    };
  }

  let nextHash: string | undefined;
  let item = undefined;
  while (remainingHashes.length > 0) {
    const candidate = remainingHashes.shift()!;
    const found = queueByHash.get(candidate);
    if (found) {
      nextHash = candidate;
      item = found;
      break;
    }
  }

  if (!item || !nextHash) {
    const finalTotal = Math.max(requestedTotal, rendered.length + failed.length);
    const finalResult = buildResult({ requestedCount: finalTotal });
    logInfo({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "imgen.gateway",
      event: "flush.complete",
      ok: rendered.length > 0,
      meta: {
        requestedCount: finalTotal,
        renderedCount: rendered.length,
        failedCount: failed.length,
        fatal: false,
        ...(packSummary ? { packSummary } : {}),
      },
    });
    return {
      outcome: "completed",
      checkpoint: {
        remainingTriplets: [],
        remainingHashes: [],
        rendered,
        failed,
        fatal: false,
        activeHash: null,
        usedBackdropIds,
        requestedTotal: finalTotal,
        ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
        ...(packSummary ? { packSummary } : {}),
      },
      result: finalResult,
      progressDone: rendered.length + failed.length,
      progressTotal: finalTotal,
      progressLabel: `Rendered ${rendered.length}/${finalTotal}`,
    };
  }

  const doneBefore = rendered.length + failed.length;
  ctx.updateProgress({
    done: doneBefore,
    total: requestedTotal,
    label: `Rendering ${Math.min(doneBefore + 1, requestedTotal)}/${requestedTotal}: ${item.title}`,
    checkpoint: {
      ...(remainingTriplets.length > 0 ? { remainingTriplets } : {}),
      remainingHashes: [nextHash, ...remainingHashes],
      rendered,
      failed,
      activeHash: nextHash,
      usedBackdropIds,
      requestedTotal,
      ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
      ...(packSummary ? { packSummary } : {}),
    },
    result: buildResult({ activeHash: nextHash }),
  });

  const byId = new Map(getAllGarments().map((g) => [g.id, g]));
  const slots = reconstructSlotsFromGarmentIds(item.garmentIds, byId);
  if (!slots) {
    failed.push({
      signatureHash: item.signatureHash,
      title: item.title,
      reason: "Missing required garment slots.",
    });
  } else {
    const res = await generateLiveLookbookIfEnabled(slots, ctx.job.traceId, {
      dayMode: normalizeDayMode(item.dayMode),
      excludeBackdropIds: usedBackdropIds,
    });
    if (res.ok) {
      if (res.backdropId && !usedBackdropIds.includes(res.backdropId)) {
        usedBackdropIds.push(res.backdropId);
      }
      rendered.push({
        signatureHash: item.signatureHash,
        filePath: res.filePath,
        provider: res.provider,
        model: res.model,
      });
    } else {
      const reason = res.reason || "Render failed";
      if (/limit reached/i.test(reason)) {
        const nextRemaining = [nextHash, ...remainingHashes];
        const pausedResult = buildResult({
          fatal: true,
          stoppedReason: reason,
          activeHash: null,
        });
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: pausedResult,
        });
        logInfo({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "imgen.gateway",
          event: "flush.complete",
          ok: rendered.length > 0,
          meta: {
            requestedCount: requestedTotal,
            renderedCount: rendered.length,
            failedCount: failed.length,
            fatal: true,
            stoppedReason: reason,
            ...(packSummary ? { packSummary } : {}),
          },
        });
        throw new PauseJobError(reason, {
          code: "QUOTA_PAUSED",
          checkpoint: {
            ...(remainingTriplets.length > 0 ? { remainingTriplets } : {}),
            remainingHashes: nextRemaining,
            rendered,
            failed,
            fatal: true,
            stoppedReason: reason,
            activeHash: null,
            usedBackdropIds,
            requestedTotal,
            ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
            ...(packSummary ? { packSummary } : {}),
          },
        });
      }

      failed.push({
        signatureHash: item.signatureHash,
        title: item.title,
        reason,
      });

      if (/disabled|No Gemini API key|No CLIProxyAPI|Tenant context required/i.test(reason)) {
        const fatalResult = buildResult({
          fatal: true,
          stoppedReason: reason,
          activeHash: null,
        });
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: fatalResult,
        });
        logInfo({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "imgen.gateway",
          event: "flush.complete",
          ok: rendered.length > 0,
          meta: {
            requestedCount: requestedTotal,
            renderedCount: rendered.length,
            failedCount: failed.length,
            fatal: true,
            stoppedReason: reason,
            ...(packSummary ? { packSummary } : {}),
          },
        });
        throw new FatalJobError(reason, {
          code: "GATEWAY_BLOCKED",
          checkpoint: {
            ...(remainingTriplets.length > 0 ? { remainingTriplets } : {}),
            remainingHashes,
            rendered,
            failed,
            fatal: true,
            stoppedReason: reason,
            activeHash: null,
            usedBackdropIds,
            requestedTotal,
            ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
            ...(packSummary ? { packSummary } : {}),
          },
        });
      }
    }
  }

  const doneAfter = rendered.length + failed.length;
  const freshQueueHashes = new Set(getBakeQueue().map((q) => q.signatureHash));
  const pendingRemaining = remainingHashes.filter((h) => freshQueueHashes.has(h));

  if (pendingRemaining.length > 0) {
    return {
      outcome: "requeue",
      stage: "flush",
      pool: "imgen_gateway",
      priority: 50,
      maxAttempts: 1,
      checkpoint: {
        ...(remainingTriplets.length > 0 ? { remainingTriplets } : {}),
        remainingHashes: pendingRemaining,
        rendered,
        failed,
        fatal: false,
        activeHash: pendingRemaining[0] || null,
        usedBackdropIds,
        requestedTotal,
        ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
        ...(packSummary ? { packSummary } : {}),
      },
      result: buildResult({ activeHash: pendingRemaining[0] || null }),
      progressDone: doneAfter,
      progressTotal: requestedTotal,
      progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
    };
  }

  const finalResult = buildResult();
  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "imgen.gateway",
    event: "flush.complete",
    ok: rendered.length > 0,
    meta: {
      requestedCount: requestedTotal,
      renderedCount: rendered.length,
      failedCount: failed.length,
      fatal: false,
      ...(packSummary ? { packSummary } : {}),
    },
  });
  return {
    outcome: "completed",
    checkpoint: {
      remainingTriplets: [],
      remainingHashes: [],
      rendered,
      failed,
      fatal: false,
      activeHash: null,
      usedBackdropIds,
      requestedTotal,
      ...(cp.useProfileRef !== undefined ? { useProfileRef } : {}),
      ...(packSummary ? { packSummary } : {}),
    },
    result: finalResult,
    progressDone: doneAfter,
    progressTotal: requestedTotal,
    progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
  };
}

/**
 * Registers all built-in Heimdall job handlers onto the global scheduler registry.
 */
const DEFAULT_SUBCATEGORY_BY_CATEGORY: Record<GarmentCategory, string> = {
  outerwear: "wool_overcoat",
  blazer_suit: "structured_blazer",
  knitwear: "merino_crewneck",
  shirt: "dress_shirt",
  polo_tee: "pique_polo",
  dress_jumpsuit: "midi_dress",
  skirt: "midi_skirt",
  trousers: "wool_flannel",
  footwear: "leather_derby",
  accessory: "leather_belt",
};

const HEX_FALLBACK: Record<string, string> = {
  white: "#f3f4f6",
  cream_stone: "#d6cfc2",
  grey: "#7d828a",
  charcoal: "#373a40",
  black: "#18191c",
  navy: "#1e293b",
  light_blue: "#93c5fd",
  mid_blue: "#3b82f6",
  green: "#14532d",
  olive: "#556b2f",
  brown: "#5c4033",
  tan_camel: "#c19a6b",
  burgundy_plum: "#582c3a",
  pink: "#f4cbd6",
  rust_terracotta: "#9a4632",
  multi: "#64748b",
};

export interface UploadSinglePayload {
  originalFilename: string;
  detectedExt: "jpg" | "png" | "webp";
  detectedMime: string;
  name?: string;
  category?: string;
  subcategory?: string;
  colorFamily?: string;
  primaryColor?: string;
  pattern?: string;
  formality?: number | null;
  warmth?: number | null;
  careLevel?: string;
  fitSilhouette?: string;
  costEur?: number | null;
  autoTag?: boolean;
  runCutout?: boolean;
  brand?: string | null;
  fabric?: string | null;
  sleeveType?: string | null;
  collarType?: string | null;
  careTrack?: string | null;
  rainSafe?: boolean | null;
  suede?: boolean | null;
  officeFriendly?: boolean | null;
  notes?: string | null;
  clientOklch?: {
    dominantHex: string;
    oklch: { L: number; C: number; H: number };
    colorFamily?: string;
    primaryColor?: string;
    undertone: "warm" | "cool" | "neutral";
    value: "light" | "mid" | "dark";
    swatches: OklchSwatch[];
  } | null;
}

export async function handleEnrichmentRetagJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as { batchId?: string; itemIds?: string[] };
  const batchId = String(payload.batchId || "");
  if (!batchId) {
    throw new FatalJobError("batchId is required for enrichment.retag", {
      code: "INVALID_PAYLOAD",
    });
  }
  const outcome = await retagEnrichmentJobItems({
    user: ctx.user,
    jobId: batchId,
    itemIds: Array.isArray(payload.itemIds) ? payload.itemIds : undefined,
    traceId: ctx.job.traceId,
  });
  return {
    outcome: "completed",
    result: {
      batchId,
      retagCount: outcome.succeededItemIds.size,
      modelUsed: outcome.modelUsed,
      retagError: outcome.error,
    },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: `Re-tagged ${outcome.succeededItemIds.size} draft item(s)`,
  };
}

export async function handleEnrichmentTransformItemJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as {
    batchId?: string;
    itemId?: string;
    deltaCw?: number;
    methodOverride?: EnrichmentSegmentationMethod;
  };
  const batchId = String(payload.batchId || "");
  const itemId = String(payload.itemId || "");
  if (!batchId || !itemId) {
    throw new FatalJobError("batchId and itemId are required", { code: "INVALID_PAYLOAD" });
  }
  await rotateEnrichmentItem(
    ctx.user,
    batchId,
    itemId,
    typeof payload.deltaCw === "number" ? payload.deltaCw : 0,
    payload.methodOverride
  );
  return {
    outcome: "completed",
    result: { batchId, itemId },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: "Updated studio cutout",
  };
}

export async function handleEnrichmentCommitJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as { batchId?: string };
  const batchId = String(payload.batchId || "");
  if (!batchId) {
    throw new FatalJobError("batchId is required", { code: "INVALID_PAYLOAD" });
  }
  try {
    const res = await commitEnrichmentJob(ctx.user, batchId, ctx.job.traceId);
    return {
      outcome: "completed",
      result: {
        batchId,
        committedIds: res.garments.map((g) => g.id),
        committedCount: res.garments.length,
      },
      progressDone: Math.max(1, res.garments.length),
      progressTotal: Math.max(1, res.garments.length),
      progressLabel: `Committed ${res.garments.length} piece(s)`,
    };
  } catch (err) {
    if (err instanceof JobConflictError) {
      throw new FatalJobError(err.message, { code: "CONFLICT" });
    }
    throw new FatalJobError(err instanceof Error ? err.message : "Commit failed", {
      code: "COMMIT_FAILED",
    });
  }
}

export async function handleUploadSingleJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as unknown as UploadSinglePayload;
  const cp = (ctx.job.checkpoint || {}) as {
    uploadSpool?: { relPath?: string };
    vlmTag?: Awaited<ReturnType<typeof tagSingleGarment>> | null;
  };
  const relPath = cp.uploadSpool?.relPath;
  if (!relPath) {
    throw new FatalJobError("Upload spool path missing.", { code: "SPOOL_MISSING" });
  }

  const started = Date.now();
  const cfg = loadConfig(ctx.user.slug);
  const absPath = resolveSpoolRelPath(relPath);
  const buf = fs.readFileSync(absPath);

  if (ctx.job.stage === "tag") {
    const vlmTag = await tagSingleGarment({
      imageBase64: buf.toString("base64"),
      mimeType: payload.detectedMime,
      filename: payload.originalFilename || "garment.jpg",
      hintCategory: (payload.category || undefined) as GarmentCategory | undefined,
      stylePack: cfg.userProfile.stylePack || "menswear",
      cfg,
      tenant: ctx.user,
      traceId: ctx.job.traceId,
    });
    return {
      outcome: "requeue",
      stage: "segment",
      pool: "cv_sidecar",
      priority: 100,
      maxAttempts: 1,
      checkpoint: {
        uploadSpool: cp.uploadSpool,
        vlmTag,
      },
      progressDone: 1,
      progressTotal: 2,
      progressLabel: "Segmenting cutout...",
    };
  }

  try {
    const vlmTag = cp.vlmTag ?? null;
    let workerSeg: Awaited<ReturnType<typeof segmentAndOklchWithWorker>> | null = null;
    if (payload.runCutout !== false) {
      try {
        const candidate = await segmentAndOklchWithWorker({
          imageBuffer: buf,
          rotationCw: vlmTag?.tag.rotationNeededCw || 0,
          method: "auto",
        });
        const cardTest = Buffer.from(candidate.cardWebpBase64, "base64");
        const cutoutTest = Buffer.from(candidate.cutoutWebpBase64, "base64");
        if (detectImageMagic(cardTest) && detectImageMagic(cutoutTest)) {
          workerSeg = candidate;
        }
      } catch (err) {
        logWarn({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "wardrobe.mutations",
          event: "upload.worker_unavailable",
          ok: false,
          error: err instanceof Error ? err.message : "Worker cutout skipped",
        });
      }
    }

    const id = `custom_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const ext = workerSeg ? "webp" : payload.detectedExt;
    const mime = workerSeg ? "image/webp" : payload.detectedMime;
    const fname = `${id}.${ext}`;

    const cardBuf = workerSeg ? Buffer.from(workerSeg.cardWebpBase64, "base64") : buf;
    const cutoutBuf = workerSeg ? Buffer.from(workerSeg.cutoutWebpBase64, "base64") : buf;

    const store = getMediaStore();
    await Promise.all([
      store.putObject(ctx.user.slug, `garments/cards/${fname}`, cardBuf, mime),
      store.putObject(ctx.user.slug, `garments/cutouts/${fname}`, cutoutBuf, mime),
    ]);

    const t = vlmTag?.tag;
    const colorFamily = (
      payload.colorFamily ||
      (vlmTag?.source === "vlm" ? t?.colorFamily : undefined) ||
      workerSeg?.suggestedColorFamily ||
      payload.clientOklch?.colorFamily ||
      "white"
    ) as ColorFamily;
    const primaryColor =
      payload.primaryColor ||
      (vlmTag?.source === "vlm" ? t?.primaryColor : undefined) ||
      workerSeg?.suggestedPrimaryColor ||
      payload.clientOklch?.primaryColor ||
      colorFamily.replace("_", " ");
    const category = (payload.category || t?.category || "shirt") as GarmentCategory;
    const subcategory =
      payload.subcategory || t?.subcategory || DEFAULT_SUBCATEGORY_BY_CATEGORY[category] || "dress_shirt";
    const name = payload.name || t?.name || "New Wardrobe Piece";
    const pattern = (payload.pattern || t?.pattern || "solid") as PatternType;
    const fitSilhouette = (payload.fitSilhouette || t?.fitSilhouette || "regular_tailored") as FitSilhouette;
    const careLevel = (payload.careLevel || t?.careLevel || "low_crease") as Garment["careLevel"];
    const formality =
      typeof payload.formality === "number" && Number.isFinite(payload.formality)
        ? Math.max(1, Math.min(5, Math.round(payload.formality)))
        : (t?.formality ?? 3);
    const warmth =
      typeof payload.warmth === "number" && Number.isFinite(payload.warmth)
        ? Math.max(1, Math.min(5, Math.round(payload.warmth)))
        : (t?.warmth ?? 3);

    const dominantHex =
      workerSeg?.dominantHex ||
      payload.clientOklch?.dominantHex ||
      HEX_FALLBACK[colorFamily] ||
      "#64748b";
    const isLight = ["white", "cream_stone", "light_blue", "pink"].includes(colorFamily);
    const isDark = ["black", "charcoal", "navy", "burgundy_plum", "green", "brown"].includes(
      colorFamily
    );
    const oklch = workerSeg?.oklch ||
      payload.clientOklch?.oklch || { L: isLight ? 0.82 : isDark ? 0.28 : 0.54, C: 0.04, H: 220 };
    const undertone = workerSeg?.undertone || payload.clientOklch?.undertone || "neutral";
    const value = workerSeg?.value || payload.clientOklch?.value || (isLight ? "light" : isDark ? "dark" : "mid");
    const swatches: OklchSwatch[] = workerSeg?.swatches || payload.clientOklch?.swatches || [];

    const garment: Garment = {
      id,
      name,
      brand: (payload.brand ? String(payload.brand) : t?.brand) || null,
      category,
      subcategory,
      primaryColor,
      colorFamily,
      dominantHex,
      oklch,
      undertone,
      value,
      swatches,
      pattern,
      fabric: (payload.fabric ? String(payload.fabric) : t?.fabric) || "cotton_twill",
      fitSilhouette,
      sleeveType: ((payload.sleeveType ? String(payload.sleeveType) : t?.sleeveType) ||
        "long") as Garment["sleeveType"],
      collarType: (payload.collarType ? String(payload.collarType) : t?.collarType) || "classic_spread",
      careLevel,
      careTrack: (payload.careTrack ? String(payload.careTrack) : t?.careTrack) || category,
      formality,
      warmth,
      rainSafe:
        payload.rainSafe !== null && payload.rainSafe !== undefined
          ? Boolean(payload.rainSafe)
          : (t?.rainSafe ?? true),
      suede:
        payload.suede !== null && payload.suede !== undefined
          ? Boolean(payload.suede)
          : (t?.suede ?? false),
      officeFriendly:
        payload.officeFriendly !== null && payload.officeFriendly !== undefined
          ? Boolean(payload.officeFriendly)
          : (t?.officeFriendly ?? true),
      status: "owned",
      laundryState: "clean_ready",
      wearsSinceWash: 0,
      maxWearsOverride: null,
      totalWears: 0,
      costEur: payload.costEur ?? null,
      lastWornAt: null,
      stateChangedAt: null,
      readyAt: null,
      cardImage: `/api/media/garments/cards/${fname}`,
      cutoutImage: `/api/media/garments/cutouts/${fname}`,
      segmented: Boolean(workerSeg?.segmented),
      notes: (payload.notes ? String(payload.notes) : t?.notes) || "Added via Heimdall uploader",
    };

    insertGarmentsBatch([garment]);
    if (payload.autoTag && vlmTag?.source === "fallback") {
      await enqueueRetagItems(ctx.user.slug, [
        {
          targetType: "committed_garment",
          garmentId: garment.id,
          name: garment.name,
          originalFilename: payload.originalFilename || fname,
          currentCategory: garment.category,
          currentSubcategory: garment.subcategory,
          cardImage: garment.cardImage,
          reason: vlmTag.error || "Fallback tag during single upload",
        },
      ]);
    }

    logInfo({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "wardrobe.mutations",
      event: "garment.uploaded",
      ok: true,
      durationMs: Date.now() - started,
      meta: {
        id,
        category: garment.category,
        name: garment.name,
        bytes: cardBuf.length,
        ext,
        segmented: garment.segmented,
        segmentationMethod: workerSeg?.segmentationMethod || "none",
        autoTagged: vlmTag?.source === "vlm",
      },
    });

    return {
      outcome: "completed",
      checkpoint: {},
      result: {
        id,
        garment,
        segmented: garment.segmented,
        segmentationMethod: workerSeg?.segmentationMethod || "none",
        autoTagged: vlmTag?.source === "vlm",
      },
      progressDone: 2,
      progressTotal: 2,
      progressLabel: "Garment uploaded",
    };
  } finally {
    cleanupSpoolDir(ctx.job.id, "uploads");
  }
}

export async function handleLogsBackfillJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as {
    date?: string;
    override?: {
      url?: string;
      indexPrefix?: string;
      authType?: OpenSearchAuthType;
      username?: string;
      allowInsecureTls?: boolean;
    };
  };
  const date = typeof payload.date === "string" && payload.date ? payload.date : undefined;
  const override = payload.override;
  const entries = readLocalLogsForDate(date);
  const tpl = await ensureOpenSearchTemplate(override);
  if (!tpl.ok) {
    logWarn({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "observability.opensearch",
      event: "opensearch.backfill_failed",
      ok: false,
      error: tpl.error || "Template setup failed",
    });
    throw new FatalJobError(
      tpl.error || "Failed to initialize OpenSearch template before backfill.",
      {
        code: "OPENSEARCH_TEMPLATE_FAILED",
        checkpoint: { failed: entries.length },
      }
    );
  }

  const res = await backfillEntriesToOpenSearch(entries, override);
  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "observability.opensearch",
    event: "opensearch.backfill_complete",
    ok: res.ok,
    error: res.error,
    meta: { total: entries.length, indexed: res.indexed, failed: res.failed },
  });

  const total = Math.max(1, entries.length);
  return {
    outcome: "completed",
    result: {
      ...res,
      total: entries.length,
    },
    progressDone: total,
    progressTotal: total,
    progressLabel: res.ok
      ? `Backfilled ${res.indexed} log event(s)`
      : `Backfill incomplete (${res.indexed}/${entries.length})`,
  };
}

export async function handleLogsPruneJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as { retentionDays?: number };
  const retentionDays =
    typeof payload.retentionDays === "number" && Number.isFinite(payload.retentionDays)
      ? payload.retentionDays
      : undefined;
  const removed = pruneOldLogs(retentionDays);
  const dates = listLogDates();
  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "observability.logs",
    event: "logs.pruned",
    ok: true,
    meta: { removedFiles: removed },
  });
  return {
    outcome: "completed",
    result: { ok: true, removed, dates },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: `Pruned ${removed} log file(s)`,
  };
}

export function registerDefaultJobHandlers(): void {
  if (!hasJobHandler("triptych.run")) {
    registerJobHandler("triptych.run", handleTriptychJob);
  }
  if (!hasJobHandler("lookbook.render")) {
    registerJobHandler("lookbook.render", handleLookbookRenderJob);
  }
  if (!hasJobHandler("bake_queue.flush")) {
    registerJobHandler("bake_queue.flush", handleBakeQueueFlushJob);
  }
  if (!hasJobHandler("enrichment.import")) {
    registerJobHandler("enrichment.import", handleEnrichmentImportJob);
  }
  if (!hasJobHandler("enrichment.retag")) {
    registerJobHandler("enrichment.retag", handleEnrichmentRetagJob);
  }
  if (!hasJobHandler("enrichment.transform_item")) {
    registerJobHandler("enrichment.transform_item", handleEnrichmentTransformItemJob);
  }
  if (!hasJobHandler("enrichment.commit")) {
    registerJobHandler("enrichment.commit", handleEnrichmentCommitJob);
  }
  if (!hasJobHandler("retag.batch")) {
    registerJobHandler("retag.batch", handleRetagBatchJob);
  }
  if (!hasJobHandler("upload.single")) {
    registerJobHandler("upload.single", handleUploadSingleJob);
  }
  if (!hasJobHandler("antigravity.bake")) {
    registerJobHandler("antigravity.bake", handleAntigravityBakeJob);
  }
  if (!hasExternalJobReconciler("antigravity.bake")) {
    registerExternalJobReconciler("antigravity.bake", reconcileAntigravityBakeJob);
  }
  if (!hasJobHandler("logs.backfill")) {
    registerJobHandler("logs.backfill", handleLogsBackfillJob);
  }
  if (!hasJobHandler("logs.prune")) {
    registerJobHandler("logs.prune", handleLogsPruneJob);
  }
}

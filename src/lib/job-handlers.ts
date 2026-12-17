import { getBakeQueue } from "./bake-queue";
import { getAllGarments } from "./db";
import {
  FatalJobError,
  hasJobHandler,
  type JobHandlerContext,
  type JobStageOutcome,
  PauseJobError,
  registerJobHandler,
} from "./job-queue";
import { logInfo } from "./logger";
import { generateLiveLookbookIfEnabled } from "./lookbook-gen";
import {
  handleTriptychJob,
  reconstructSlotsFromGarmentIds,
  runSingleTriptychTriplet,
} from "./triptych-baker";
import type { DayMode, OutfitSlots, TriptychTripletRecord } from "./types";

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
}

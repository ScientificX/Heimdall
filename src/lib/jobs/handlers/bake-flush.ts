import { getAllGarments } from "../../db";
import { getBakeQueue } from "../../lookbook/bake-queue";
import { generateLiveLookbookIfEnabled } from "../../lookbook/generator";
import {
  reconstructSlotsFromGarmentIds,
  runSingleTriptychTriplet,
} from "../../lookbook/triptych-baker";
import { logInfo } from "../../observability/logger";
import {
  confirmJobRenderCredit,
  releaseJobRenderCredit,
  reserveJobRenderCredit,
} from "../queue/credit-settlement";
import { FatalJobError, PauseJobError } from "../queue/errors";
import { normalizeDayMode } from "./render";
import type { JobHandlerContext, JobStageOutcome } from "../queue/state";
import type { RenderGroupRef, TriptychTripletRecord } from "../../../types";

/**
 * @module lib/jobs/handlers/bake-flush
 *
 * OWNS:
 *   `bake_queue.flush` checkpointed stage handler: drains packed 3-up triptych
 *   groups first (1 credit = 3 lookbooks), dissolving partial groups whose
 *   items were deleted, then renders remaining queued singles one per tick.
 *
 * COLLABORATORS:
 *   - Upstream: `../lookbook/bake-queue`, `../lookbook/triptych-baker`, `../lookbook/generator`, `./credit-settlement`, `./handlers-render`
 *   - Siblings: registered by `./handlers.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `group: { id, kind: "triptych", expectedCount }` provenance on rendered triptych entries for `/api/jobs/[id]/rendered`.
 *   - Quota errors throw `PauseJobError("QUOTA_PAUSED")` so the job resumes in-place without losing checkpoint progress.
 *   - Never falls back from a failed 3-up triptych to 3 individual renders (prevents 3x credit drain).
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Deleted item from planned triplet stalls flush -> dissolve branch (`presentHashes.length < 3`)
 *   - Flush stops mid-queue with `GATEWAY_BLOCKED` -> `isFatalBlock` regex check
 */

interface BakeFlushCheckpoint {
  remainingTriplets?: TriptychTripletRecord[];
  remainingHashes: string[];
  rendered: Array<{
    signatureHash: string;
    filePath?: string;
    provider?: string;
    model?: string;
    group?: RenderGroupRef;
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

  // Process packed 3-up triptych groups first before falling through to remaining singles.
  let activeTriplet: TriptychTripletRecord | null = null;
  while (remainingTriplets.length > 0) {
    const candidate = remainingTriplets.shift()!;
    const presentHashes = candidate.panels
      .map((p) => p.signatureHash)
      .filter((h) => queueByHash.has(h));
    if (presentHashes.length === 0) continue;
    if (presentHashes.length < 3) {
      // Deleted 1-2 items from a planned triplet before run: dissolve survivors to singles.
      for (const h of [...presentHashes].reverse()) {
        if (!remainingHashes.includes(h)) remainingHashes.unshift(h);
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
      onProgress: ({ label }) => {
        ctx.updateProgress({
          done: doneBefore,
          total: requestedTotal,
          label,
          checkpoint: activeSnapshot,
          result: activeResult,
        });
      },
    });

    if (tripletRes.ok) {
      const group: RenderGroupRef = {
        id: `triptych:${activeTriplet.tripletIndex}`,
        kind: "triptych",
        expectedCount: activeTriplet.panels.length,
      };
      for (const entry of tripletRes.rendered) {
        rendered.push({ ...entry, group });
      }
      usedBackdropIds = tripletRes.usedBackdropIds;
    } else if (tripletRes.quotaPaused) {
      const nextTriplets = [activeTriplet, ...remainingTriplets];
      ctx.updateProgress({
        done: rendered.length + failed.length,
        total: requestedTotal,
        label: tripletRes.reason,
        result: buildResult({ fatal: true, stoppedReason: tripletRes.reason, activeHash: null }),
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
        failed.push({ signatureHash: panel.signatureHash, title: panel.title, reason });
      }
      const isFatalBlock =
        Boolean(tripletRes.fatal) ||
        /disabled|No Gemini API key|No CLIProxyAPI|Tenant context required|likeness reference photo/i.test(
          reason
        );
      if (isFatalBlock) {
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: buildResult({ fatal: true, stoppedReason: reason, activeHash: null }),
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
          checkpoint: buildCheckpoint({ fatal: true, stoppedReason: reason, activeHash: null }),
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
        checkpoint: buildCheckpoint({
          remainingTriplets: pendingTriplets,
          remainingHashes: pendingHashes,
          fatal: false,
          activeHash: nextActiveHash,
        }),
        result: buildResult({ activeHash: nextActiveHash }),
        progressDone: doneAfter,
        progressTotal: requestedTotal,
        progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
      };
    }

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
      checkpoint: buildCheckpoint({ remainingTriplets: [], remainingHashes: [], fatal: false, activeHash: null }),
      result: buildResult(),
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
      checkpoint: buildCheckpoint({
        remainingTriplets: [],
        remainingHashes: [],
        fatal: false,
        activeHash: null,
        requestedTotal: finalTotal,
      }),
      result: buildResult({ requestedCount: finalTotal }),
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
    checkpoint: buildCheckpoint({ remainingHashes: [nextHash, ...remainingHashes], activeHash: nextHash }),
    result: buildResult({ activeHash: nextHash }),
  });

  const byId = new Map(getAllGarments().map((g) => [g.id, g]));
  const slots = reconstructSlotsFromGarmentIds(item.garmentIds, byId);
  if (!slots) {
    failed.push({ signatureHash: item.signatureHash, title: item.title, reason: "Missing required garment slots." });
  } else {
    const res = await generateLiveLookbookIfEnabled(slots, ctx.job.traceId, {
      dayMode: normalizeDayMode(item.dayMode),
      excludeBackdropIds: usedBackdropIds,
      credit: {
        reserve: (source) =>
          reserveJobRenderCredit({
            jobId: ctx.job.id,
            userId: ctx.user.id,
            userSlug: ctx.user.slug,
            source,
            effectiveCap: ctx.user.dailyRenderQuota,
          }),
        confirm: () => {
          confirmJobRenderCredit(ctx.job.id);
        },
        release: () => {
          releaseJobRenderCredit(ctx.job.id, "bake_flush_single_failed");
        },
        releaseOnError: true,
      },
    });
    if (res.ok) {
      if (res.backdropId && !usedBackdropIds.includes(res.backdropId)) usedBackdropIds.push(res.backdropId);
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
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: buildResult({ fatal: true, stoppedReason: reason, activeHash: null }),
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
          checkpoint: buildCheckpoint({
            remainingHashes: nextRemaining,
            fatal: true,
            stoppedReason: reason,
            activeHash: null,
          }),
        });
      }

      failed.push({ signatureHash: item.signatureHash, title: item.title, reason });
      if (/disabled|No Gemini API key|No CLIProxyAPI|Tenant context required/i.test(reason)) {
        ctx.updateProgress({
          done: rendered.length + failed.length,
          total: requestedTotal,
          label: reason,
          result: buildResult({ fatal: true, stoppedReason: reason, activeHash: null }),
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
          checkpoint: buildCheckpoint({ remainingHashes, fatal: true, stoppedReason: reason, activeHash: null }),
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
      checkpoint: buildCheckpoint({ remainingHashes: pendingRemaining, fatal: false, activeHash: pendingRemaining[0] || null }),
      result: buildResult({ activeHash: pendingRemaining[0] || null }),
      progressDone: doneAfter,
      progressTotal: requestedTotal,
      progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
    };
  }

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
    checkpoint: buildCheckpoint({ remainingTriplets: [], remainingHashes: [], fatal: false, activeHash: null }),
    result: buildResult(),
    progressDone: doneAfter,
    progressTotal: requestedTotal,
    progressLabel: `Rendered ${rendered.length}/${requestedTotal}`,
  };
}

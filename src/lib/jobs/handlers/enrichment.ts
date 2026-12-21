import {
  commitEnrichmentJob,
  retagEnrichmentJobItems,
  rotateEnrichmentItem,
} from "../../enrichment/jobs";

/**
 * @module lib/jobs/handlers/enrichment
 * OWNS: Durable job handlers for `enrichment.retag`, `enrichment.transform_item`, and `enrichment.commit`.
 * COLLABORATORS: `../enrichment/jobs`, registered by `./handlers.ts`
 * INVARIANTS & TRAPS: Staging writes inside enrichment never bump `getDbRevision()`; only final commit does.
 * DEBUG TRIAGE: Stuck draft re-tag or rotate -> handler wrapper in this file + `../enrichment/jobs.ts`.
 */
import {
  FatalJobError,
  JobConflictError,
  type JobHandlerContext,
  type JobStageOutcome,
} from "../queue";
import type { EnrichmentSegmentationMethod } from "../../../types";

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

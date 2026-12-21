import type { PublicJobSummary, RenderJobType } from "../types";

/**
 * @module shared/render-completion
 * OWNS: Render job type allowlist, outcome summary counts, and `View all N rendered` action labels.
 * COLLABORATORS: `../types`, consumed by `useWorkspaceOrchestrator`, `useTodayActions`, `JustRenderedView`
 * INVARIANTS & TRAPS: Pure isomorphic TS; recognizes the 4 render job types exclusively.
 * DEBUG TRIAGE: Ticket omits `View rendered` button -> `getRenderCompletionSummary()`.
 */

export const RENDER_JOB_TYPES = [
  "lookbook.render",
  "bake_queue.flush",
  "triptych.run",
  "antigravity.bake",
] as const satisfies readonly RenderJobType[];

const RENDER_JOB_TYPE_SET = new Set<string>(RENDER_JOB_TYPES);

export function isRenderJobType(value: unknown): value is RenderJobType {
  return typeof value === "string" && RENDER_JOB_TYPE_SET.has(value);
}

export interface RenderCompletionSummary {
  renderedCount: number;
  requestedCount: number;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function countOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

/**
 * Public-summary-only outcome counts for the four render job types. Used for
 * completion ticket copy and action labels; the actual item manifest is
 * derived server-side because payload/checkpoint are not public.
 */
export function getRenderCompletionSummary(
  job: Pick<PublicJobSummary, "type" | "status" | "result" | "progressDone" | "progressTotal">
): RenderCompletionSummary | null {
  if (!isRenderJobType(job.type)) return null;
  const result = recordOf(job.result);
  const progressDone = countOf(job.progressDone) ?? 0;
  const progressTotal = countOf(job.progressTotal) ?? 0;

  if (job.type === "lookbook.render") {
    return { renderedCount: job.status === "completed" ? 1 : 0, requestedCount: 1 };
  }

  if (job.type === "bake_queue.flush") {
    const renderedLength = Array.isArray(result?.rendered) ? result.rendered.length : 0;
    const renderedCount = Math.max(countOf(result?.renderedCount) ?? 0, renderedLength);
    return {
      renderedCount,
      requestedCount: Math.max(renderedCount, countOf(result?.requestedCount) ?? 0, progressTotal),
    };
  }

  if (job.type === "triptych.run") {
    const resultCount = countOf(result?.generatedLookbooksCount) ?? 0;
    const renderedCount = Math.max(resultCount, progressDone * 3);
    return {
      renderedCount,
      requestedCount: Math.max(renderedCount, progressTotal * 3),
    };
  }

  const bakeJob = recordOf(result?.job);
  const completedLength = Array.isArray(bakeJob?.completedHashes)
    ? bakeJob.completedHashes.length
    : 0;
  const renderedCount = Math.max(completedLength, progressDone);
  const signatureLength = Array.isArray(bakeJob?.signatureHashes)
    ? bakeJob.signatureHashes.length
    : 0;
  return {
    renderedCount,
    requestedCount: Math.max(renderedCount, progressTotal, signatureLength),
  };
}

export function formatRenderCompletionAction(renderedCount: number): string | null {
  if (!Number.isFinite(renderedCount) || renderedCount <= 0) return null;
  const count = Math.floor(renderedCount);
  return count === 1 ? "View rendered" : `View all ${count} rendered`;
}

/**
 * The waited direct-render response exposes the job id either at the top
 * level (`lookbook.render`) or nested under `job` for async responses.
 */
export function extractRenderJobId(response: unknown): string | null {
  const record = recordOf(response);
  if (!record) return null;
  if (typeof record.jobId === "string" && record.jobId.trim()) return record.jobId.trim();
  const job = recordOf(record.job);
  if (job && typeof job.id === "string" && job.id.trim()) return job.id.trim();
  return null;
}

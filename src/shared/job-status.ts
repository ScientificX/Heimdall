import type { JobStatus, PublicJobSummary } from "../types";

/**
 * @module shared/job-status
 * OWNS: Canonical `isJobSettled` / `isJobInFlight` predicates and `describeJobTransitionNotice()` formatter.
 * COLLABORATORS: `../types`, consumed by `useJobsPoller`, `useWorkspaceOrchestrator`, `queue.ts`
 * INVARIANTS & TRAPS: `refund_pending` extends in-flight status even after terminal job status is persisted.
 * DEBUG TRIAGE: Poller stops before refund completes -> `isJobInFlight()` / `isJobSettled()`.
 */

/** Active outcomes: the job still owns a worker/timer and may progress without user action. */
export const ACTIVE_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  "queued",
  "running",
  "waiting_external",
]);

export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  "completed",
  "failed",
  "cancelled",
]);

export const REFUNDED_CREDIT_NOTICE = "1 render credit refunded";

export function isRefundPending(job: { refundState?: string | null }): boolean {
  return job.refundState === "pending";
}

/** Outcome decided AND credit settlement finished. */
export function isJobSettled(job: { status: string; refundState?: string | null }): boolean {
  return (
    TERMINAL_JOB_STATUSES.has(job.status as JobStatus) && !isRefundPending(job)
  );
}

/**
 * Still needs polling: an active status, or a terminal outcome whose credit
 * settlement is still pending. Paused jobs are deliberately not in flight.
 */
export function isJobInFlight(job: { status: string; refundState?: string | null }): boolean {
  return (
    ACTIVE_JOB_STATUSES.has(job.status as JobStatus) || isRefundPending(job)
  );
}

/** Stable phase key for transition detection. */
export function jobPhase(job: { status: string; refundState?: string | null }): string {
  if (isRefundPending(job)) return "refund_pending";
  if (ACTIVE_JOB_STATUSES.has(job.status as JobStatus)) return "active";
  return job.status;
}

export interface JobTransitionNotice {
  message: string;
  tone: "done" | "fault";
  category: string;
}

/**
 * Toast copy for a credit-refund transition.
 *
 * - When the refund settled in the same poll as the terminal outcome, the copy
 *   is merged into the failure text: `<error message> (1 credit refunded)`.
 * - When a terminal `refund_pending` row later settles, emit the standalone
 *   `1 render credit refunded` notice.
 * - Confirmed / stale-date / noop settlements never claim a credit was refunded.
 */
export function describeJobTransitionNotice(
  job: Pick<PublicJobSummary, "status" | "refundState" | "refundOutcome" | "errorMessage">,
  prevPhase: string
): JobTransitionNotice | null {
  if (job.refundState !== "done" || job.refundOutcome !== "refunded") return null;
  if (prevPhase === "refund_pending") {
    return { message: REFUNDED_CREDIT_NOTICE, tone: "done", category: "CREDIT" };
  }
  if (prevPhase === "active") {
    const base =
      String(job.errorMessage || "").trim() ||
      (job.status === "cancelled" ? "Job cancelled." : "Job failed.");
    return {
      message: `${base} (1 credit refunded)`,
      tone: "fault",
      category: "CREDIT",
    };
  }
  return null;
}

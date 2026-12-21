import type { PublicJobSummary } from "../types";
import { ACTIVE_JOB_STATUSES } from "./job-status";

/**
 * @module shared/log-backfill-format
 * OWNS: Deterministic ticket/banner formatters and status predicates for `logs.backfill` admin jobs.
 * COLLABORATORS: `./job-status`, `src/app/admin/page.tsx`, `LogViewerPanel`
 * INVARIANTS & TRAPS: Pure isomorphic TS; relative imports only.
 * DEBUG TRIAGE: Misleading backfill outcome tone -> `formatLogBackfillJobOutcome()`.
 */

export type BackfillTicketTone = "done" | "queued" | "warn" | "fault";
export type BackfillDiagTone = "ok" | "queued" | "warn" | "error";

export interface LogBackfillNotice {
  ticketTone: BackfillTicketTone;
  diagTone: BackfillDiagTone;
  title: string;
  message: string;
  detail: string;
  durationMs?: number;
}

const TERMINAL_OR_PAUSED_STATUS_SET = new Set(["completed", "failed", "cancelled", "paused"]);

/** Returns true when a job status represents active/in-progress work. */
export function isActiveJobStatus(status: string): boolean {
  return ACTIVE_JOB_STATUSES.has(status as PublicJobSummary["status"]);
}

/** Returns true when a job has reached a terminal or paused state. */
export function isTerminalOrPausedJobStatus(status: string): boolean {
  return TERMINAL_OR_PAUSED_STATUS_SET.has(status);
}

/** Formats user-facing banner and ticket copy when an OpenSearch backfill job is enqueued. */
export function formatLogBackfillQueuedNotice(opts: {
  jobId?: string;
  deduplicated?: boolean;
  date?: string;
}): LogBackfillNotice {
  const target = opts.date ? `for ${opts.date}` : "for latest local logs";
  return {
    ticketTone: "queued",
    diagTone: "queued",
    title: opts.deduplicated
      ? "OPENSEARCH BACKFILL ALREADY QUEUED"
      : "OPENSEARCH BACKFILL QUEUED",
    message: opts.deduplicated
      ? `OpenSearch backfill ${target} is already queued.`
      : `OpenSearch backfill queued ${target}.`,
    detail: `${
      opts.jobId ? `Job ${opts.jobId} is running ` : "Running "
    }in the background io_local queue. You will be alerted on completion.`,
  };
}

/** Formats user-facing diagnostic and alert copy for a completed, failed, cancelled, or paused backfill job. */
export function formatLogBackfillJobOutcome(
  job: PublicJobSummary,
  nowMs = Date.now()
): LogBackfillNotice {
  const startMs = job.startedAtMs ?? job.createdAtMs;
  const endMs = job.finishedAtMs ?? nowMs;
  const durationMs = startMs > 0 ? Math.max(0, endMs - startMs) : undefined;

  const res = (job.result || null) as {
    ok?: boolean;
    indexed?: number;
    failed?: number;
    total?: number;
    error?: string;
  } | null;

  if (job.status === "completed") {
    const indexed = Number(res?.indexed ?? 0);
    const failed = Number(res?.failed ?? 0);
    if (res?.ok === false || failed > 0) {
      return {
        ticketTone: "warn",
        diagTone: "warn",
        title: `BACKFILL INCOMPLETE (${indexed} INDEXED, ${failed} FAILED)`,
        message: `OpenSearch backfill incomplete: ${indexed} indexed, ${failed} failed.`,
        detail: res?.error || "Check OpenSearch diagnostics or retry from the Job Queue.",
        durationMs,
      };
    }
    const plural = indexed === 1 ? "" : "S";
    return {
      ticketTone: "done",
      diagTone: "ok",
      title: `BACKFILLED ${indexed} LOG EVENT${plural} TO OPENSEARCH`,
      message:
        indexed === 0
          ? "OpenSearch backfill finished (0 local log events to index)."
          : `Backfilled ${indexed} log event${indexed === 1 ? "" : "s"} to OpenSearch.`,
      detail: "Idempotent _id sync guarantees zero duplicate documents.",
      durationMs,
    };
  }

  if (job.status === "cancelled") {
    return {
      ticketTone: "warn",
      diagTone: "warn",
      title: "OPENSEARCH BACKFILL CANCELLED",
      message: "OpenSearch backfill job was cancelled.",
      detail: job.errorMessage || "Cancelled before completion.",
      durationMs,
    };
  }

  if (job.status === "paused") {
    return {
      ticketTone: "warn",
      diagTone: "warn",
      title: "OPENSEARCH BACKFILL PAUSED",
      message: job.errorMessage || "OpenSearch backfill job is paused.",
      detail: "Resume the job from the Job Queue tab.",
      durationMs,
    };
  }

  return {
    ticketTone: "fault",
    diagTone: "error",
    title:
      job.errorCode === "OPENSEARCH_TEMPLATE_FAILED"
        ? "OPENSEARCH TEMPLATE INIT FAILED"
        : "OPENSEARCH BACKFILL FAILED",
    message: job.errorMessage || "OpenSearch backfill job failed.",
    detail: job.errorMessage || "Inspect the Job Queue or trace log for details.",
    durationMs,
  };
}

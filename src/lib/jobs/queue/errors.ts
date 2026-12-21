/**
 * @module lib/jobs/queue/errors
 * OWNS: Typed job error hierarchy (`RetryableJobError`, `PauseJobError`, `FatalJobError`, backpressure/timeout/conflict).
 * COLLABORATORS: Lowest-layer error module imported by `./queue.ts`, `./worker-loop.ts`, `./handlers*.ts`, and API routes
 * INVARIANTS & TRAPS: `PauseJobError` suspends in-place (`paused`); `FatalJobError` triggers terminal failure + credit settlement.
 * DEBUG TRIAGE: Unexpected 409/429/504 from job API -> match error class mapped in route handler.
 */

export class RetryableJobError extends Error {
  readonly code: string;
  readonly delayMs?: number;
  readonly checkpoint?: Record<string, unknown>;

  constructor(
    message: string,
    opts?: { code?: string; delayMs?: number; checkpoint?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "RetryableJobError";
    this.code = opts?.code || "RETRYABLE_ERROR";
    this.delayMs = opts?.delayMs;
    this.checkpoint = opts?.checkpoint;
  }
}

export class PauseJobError extends Error {
  readonly code: string;
  readonly checkpoint?: Record<string, unknown>;

  constructor(
    message: string,
    opts?: { code?: string; checkpoint?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "PauseJobError";
    this.code = opts?.code || "JOB_PAUSED";
    this.checkpoint = opts?.checkpoint;
  }
}

export class FatalJobError extends Error {
  readonly code: string;
  readonly checkpoint?: Record<string, unknown>;

  constructor(
    message: string,
    opts?: { code?: string; checkpoint?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "FatalJobError";
    this.code = opts?.code || "FATAL_ERROR";
    this.checkpoint = opts?.checkpoint;
  }
}

export class JobQueueBackpressureError extends Error {
  readonly status = 429;
  readonly code: string;

  constructor(message: string, code = "QUEUE_BACKPRESSURE") {
    super(message);
    this.name = "JobQueueBackpressureError";
    this.code = code;
  }
}

export class JobWaitTimeoutError extends Error {
  readonly status = 504;
  readonly jobId: string;
  readonly timeoutMs: number;

  constructor(jobId: string, timeoutMs: number) {
    super(`Timed out waiting for job '${jobId}' after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "JobWaitTimeoutError";
    this.jobId = jobId;
    this.timeoutMs = timeoutMs;
  }
}

export class JobConflictError extends Error {
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = "JobConflictError";
  }
}

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isJobSettled } from "../../../shared/job-status";
import type {
  AuthUser,
  JobPoolName,
  JobRecord,
  JobRefundOutcome,
  JobRefundState,
  JobStatus,
  PublicJobSummary,
} from "../../../types";

/**
 * @module lib/jobs/queue/state
 *
 * OWNS:
 *   Shared queue constants, TypeScript contracts, `globalThis.__heimdallJobQueue`
 *   singleton accessor, row mapping, waiter notification, handler/reconciler
 *   registries, and cycle-free scheduler wake hook indirection.
 *
 * COLLABORATORS:
 *   - Upstream: `../../../shared/job-status`, `../../../types`
 *   - Siblings: lowest internal layer of `src/lib/jobs/*` (never imports `./db`, `./worker-loop`, etc.)
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `globalThis.__heimdallJobQueue` and `globalThis.__heimdallDefaultJobHandlerRegistrar` keys expected by `tests/helpers/env.ts`.
 *   - Scheduler wake hooks live outside resettable DB/timer fields so `closeJobQueue()` never clears them.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Job finishes in DB but `waitForJob()` hangs -> `notifyWaiters()`
 *   - Enqueue/resume does not wake worker loop -> `registerSchedulerHooks()` / `requestSchedulerWake()`
 *   - Unknown pool coerced to `io_local` -> `isValidPool()` / `rowToJob()`
 */

export const JOB_QUEUE_GLOBAL = "__heimdallJobQueue";
export const DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL = "__heimdallDefaultJobHandlerRegistrar";
const JOB_SCHEDULER_HOOKS_GLOBAL = "__heimdallJobSchedulerHooks";

type DefaultJobHandlerRegistrar = () => void;
interface SchedulerHooks {
  ensureStarted: () => void;
  wake: () => void;
}

/**
 * Registered by `jobs/bootstrap.ts` (which owns the queue -> handlers direction)
 * so `ensureJobSchedulerStarted()` initializes default handlers cycle-free.
 */
export function setDefaultJobHandlerRegistrar(registrar: DefaultJobHandlerRegistrar): void {
  (globalThis as Record<string, unknown>)[DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL] = registrar;
}

export function invokeDefaultJobHandlerRegistrar(): void {
  const registrar = (globalThis as Record<string, unknown>)[DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL];
  if (typeof registrar === "function") {
    (registrar as DefaultJobHandlerRegistrar)();
  }
}

/**
 * Registered by `./ticker.ts` so lower DAG layers (`recovery-and-prune`,
 * `external-reconciler`, `worker-loop`) can trigger wakeups without cyclic imports.
 */
export function registerSchedulerHooks(hooks: SchedulerHooks): void {
  (globalThis as Record<string, unknown>)[JOB_SCHEDULER_HOOKS_GLOBAL] = hooks;
}

export function requestSchedulerWake(): void {
  const hooks = (globalThis as Record<string, unknown>)[JOB_SCHEDULER_HOOKS_GLOBAL] as
    | SchedulerHooks
    | undefined;
  hooks?.wake();
}

export function requestSchedulerEnsureAndWake(): void {
  const hooks = (globalThis as Record<string, unknown>)[JOB_SCHEDULER_HOOKS_GLOBAL] as
    | SchedulerHooks
    | undefined;
  if (!hooks) return;
  hooks.ensureStarted();
  hooks.wake();
}

export const JOB_POOLS: readonly JobPoolName[] = [
  "cv_sidecar",
  "imgen_gateway",
  "vlm_tagger",
  "io_local",
  "antigravity_rpc",
] as const;

export const ACTIVE_STATUSES: readonly JobStatus[] = [
  "queued",
  "running",
  "waiting_external",
  "paused",
];

export const WAIT_DONE_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "paused",
]);

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export const LEASE_DURATION_MS = 60_000;
export const LEASE_RENEW_INTERVAL_MS = 20_000;
export const FALLBACK_TICK_MS = 1000;
export const LEASE_SWEEP_INTERVAL_MS = 10_000;
export const EXTERNAL_SWEEP_INTERVAL_MS = 5_000;
export const RETENTION_SWEEP_INTERVAL_MS = 10 * 60_000;
export const ORPHAN_SPOOL_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_TIMEOUT_MS = 180_000;

export type JobStageOutcome =
  | {
      outcome: "requeue";
      stage: string;
      pool?: JobPoolName;
      priority?: number;
      maxAttempts?: number;
      runAfterMs?: number;
      checkpoint?: Record<string, unknown>;
      result?: Record<string, unknown> | null;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
      resetAttempts?: boolean;
      cleanupSpoolFiles?: string[];
    }
  | {
      outcome: "waiting_external";
      externalRef: string;
      nextPollAtMs: number;
      stage?: string;
      checkpoint?: Record<string, unknown>;
      result?: Record<string, unknown> | null;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
    }
  | {
      outcome: "completed";
      result?: Record<string, unknown> | null;
      checkpoint?: Record<string, unknown>;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
      cleanupSpoolFiles?: string[];
    };

export interface JobHandlerContext {
  job: JobRecord;
  user: AuthUser;
  spoolDir: string;
  updateProgress: (patch: {
    done?: number;
    total?: number;
    label?: string;
    checkpoint?: Record<string, unknown>;
    result?: Record<string, unknown> | null;
  }) => void;
  updateCheckpoint: (checkpoint: Record<string, unknown>) => void;
  isCancelRequested: () => boolean;
}

export type JobHandler = (ctx: JobHandlerContext) => Promise<JobStageOutcome>;

export interface EnqueueJobSpec {
  id?: string;
  user: Pick<AuthUser, "id" | "slug">;
  type: string;
  pool: JobPoolName;
  stage?: string;
  priority?: number;
  maxAttempts?: number;
  idempotencyKey?: string | null;
  payload?: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
  progressTotal?: number;
  progressLabel?: string;
  runAfterMs?: number;
  traceId?: string | null;
}

export function generateJobId(): string {
  return `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
}

export interface InFlightSlot {
  pool: JobPoolName;
  userSlug: string;
  promise: Promise<void>;
  leaseTimer: ReturnType<typeof setInterval> | null;
}

export type ExternalJobReconcilerOutcome =
  | {
      outcome: "waiting_external";
      externalRef?: string | null;
      nextPollAtMs: number;
      stage?: string;
      checkpoint?: Record<string, unknown>;
      result?: Record<string, unknown> | null;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
    }
  | {
      outcome: "requeue";
      stage: string;
      pool?: JobPoolName;
      priority?: number;
      maxAttempts?: number;
      runAfterMs?: number;
      externalRef?: string | null;
      checkpoint?: Record<string, unknown>;
      result?: Record<string, unknown> | null;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
      resetAttempts?: boolean;
    }
  | {
      outcome: "completed";
      result?: Record<string, unknown> | null;
      checkpoint?: Record<string, unknown>;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
    }
  | {
      outcome: "cancelled";
      errorCode?: string;
      errorMessage?: string;
      checkpoint?: Record<string, unknown>;
      result?: Record<string, unknown> | null;
      progressDone?: number;
      progressTotal?: number;
      progressLabel?: string;
      cleanupSpoolFiles?: string[];
    };

export interface ExternalJobReconcilerContext {
  job: JobRecord;
  user: AuthUser;
  spoolDir: string;
  isCancelRequested: () => boolean;
}

export type ExternalJobReconciler = (
  ctx: ExternalJobReconcilerContext
) => Promise<ExternalJobReconcilerOutcome>;

export interface WaiterEntry {
  cb: (job: JobRecord) => void;
  stopOnWaitingExternal?: boolean;
}

export interface JobQueueSingletonState {
  dbPath: string | null;
  db: DatabaseSync | null;
  bootId: string;
  started: boolean;
  shuttingDown: boolean;
  shutdownPromise: Promise<void> | null;
  signalsRegistered: boolean;
  recoveredBootDbPath: string | null;
  tickTimer: ReturnType<typeof setInterval> | null;
  wakeScheduled: boolean;
  lastLeaseSweepMs: number;
  lastExternalSweepMs: number;
  lastRefundSweepMs: number;
  lastRetentionSweepMs: number;
  inFlight: Map<string, InFlightSlot>;
  lastStartedByPoolTenant: Map<string, number>;
  handlers: Map<string, JobHandler>;
  reconcilers: Map<string, ExternalJobReconciler>;
  reconciling: Map<string, Promise<void>>;
  waiters: Map<string, Set<WaiterEntry>>;
}

export function makeBootId(): string {
  return `worker_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
}

export function getQueueState(): JobQueueSingletonState {
  const g = globalThis as unknown as Record<string, JobQueueSingletonState | undefined>;
  if (!g[JOB_QUEUE_GLOBAL]) {
    g[JOB_QUEUE_GLOBAL] = {
      dbPath: null,
      db: null,
      bootId: makeBootId(),
      started: false,
      shuttingDown: false,
      shutdownPromise: null,
      signalsRegistered: false,
      recoveredBootDbPath: null,
      tickTimer: null,
      wakeScheduled: false,
      lastLeaseSweepMs: 0,
      lastExternalSweepMs: 0,
      lastRefundSweepMs: 0,
      lastRetentionSweepMs: 0,
      inFlight: new Map(),
      lastStartedByPoolTenant: new Map(),
      handlers: new Map(),
      reconcilers: new Map(),
      reconciling: new Map(),
      waiters: new Map(),
    };
  }
  if (!g[JOB_QUEUE_GLOBAL]!.reconcilers) {
    g[JOB_QUEUE_GLOBAL]!.reconcilers = new Map();
  }
  if (!g[JOB_QUEUE_GLOBAL]!.reconciling) {
    g[JOB_QUEUE_GLOBAL]!.reconciling = new Map();
  }
  if (typeof g[JOB_QUEUE_GLOBAL]!.lastExternalSweepMs !== "number") {
    g[JOB_QUEUE_GLOBAL]!.lastExternalSweepMs = 0;
  }
  if (typeof g[JOB_QUEUE_GLOBAL]!.lastRefundSweepMs !== "number") {
    g[JOB_QUEUE_GLOBAL]!.lastRefundSweepMs = 0;
  }
  return g[JOB_QUEUE_GLOBAL]!;
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function sanitizeErrorMessage(msg: string): string {
  const cleaned = String(msg || "")
    .replace(/[\r\n\x00-\x1f]+/g, " ")
    .trim()
    .slice(0, 1000);
  return cleaned || "Job failed";
}

export function isValidPool(pool: string): pool is JobPoolName {
  return (JOB_POOLS as readonly string[]).includes(pool);
}

export function rowToJob(r: Record<string, unknown>): JobRecord {
  const rawPool = String(r.pool || "io_local");
  const pool: JobPoolName = isValidPool(rawPool) ? rawPool : "io_local";
  return {
    id: String(r.id),
    userId: String(r.user_id),
    userSlug: String(r.user_slug),
    type: String(r.type),
    pool,
    stage: String(r.stage || "init"),
    priority: Number(r.priority ?? 50),
    status: String(r.status || "queued") as JobStatus,
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    payload: safeJsonParse<Record<string, unknown>>(r.payload_json, {}),
    checkpoint: safeJsonParse<Record<string, unknown>>(r.checkpoint_json, {}),
    result:
      typeof r.result_json === "string" && r.result_json.trim()
        ? safeJsonParse<Record<string, unknown> | null>(r.result_json, null)
        : null,
    progressDone: Number(r.progress_done ?? 0),
    progressTotal: Number(r.progress_total ?? 0),
    progressLabel: String(r.progress_label ?? ""),
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts ?? 1),
    runAfterMs: Number(r.run_after_ms ?? 0),
    leaseOwner: r.lease_owner ? String(r.lease_owner) : null,
    leaseExpiresAtMs:
      r.lease_expires_at_ms !== null && r.lease_expires_at_ms !== undefined
        ? Number(r.lease_expires_at_ms)
        : null,
    externalRef: r.external_ref ? String(r.external_ref) : null,
    nextPollAtMs:
      r.next_poll_at_ms !== null && r.next_poll_at_ms !== undefined
        ? Number(r.next_poll_at_ms)
        : null,
    cancelRequested: Boolean(r.cancel_requested),
    errorCode: r.error_code ? String(r.error_code) : null,
    errorMessage: r.error_message ? String(r.error_message) : null,
    traceId: String(r.trace_id || ""),
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
    startedAtMs:
      r.started_at_ms !== null && r.started_at_ms !== undefined ? Number(r.started_at_ms) : null,
    finishedAtMs:
      r.finished_at_ms !== null && r.finished_at_ms !== undefined ? Number(r.finished_at_ms) : null,
    reservationKey: r.reservation_key ? String(r.reservation_key) : null,
    reservationSource:
      r.reservation_source === "byok"
        ? "byok"
        : r.reservation_source === "shared"
          ? "shared"
          : null,
    refundState:
      r.refund_state === "pending" || r.refund_state === "done"
        ? (r.refund_state as JobRefundState)
        : "none",
    refundOutcome:
      r.refund_outcome === "refunded" ||
      r.refund_outcome === "refunded_stale" ||
      r.refund_outcome === "confirmed" ||
      r.refund_outcome === "noop"
        ? (r.refund_outcome as JobRefundOutcome)
        : null,
    refundAttempts: Number(r.refund_attempts ?? 0),
    refundError: r.refund_error ? String(r.refund_error) : null,
  };
}

export function toPublicJobSummary(
  job: JobRecord,
  opts?: { includeRefundError?: boolean }
): PublicJobSummary {
  return {
    id: job.id,
    userId: job.userId,
    userSlug: job.userSlug,
    type: job.type,
    pool: job.pool,
    stage: job.stage,
    priority: job.priority,
    status: job.status,
    idempotencyKey: job.idempotencyKey,
    result: job.result,
    progressDone: job.progressDone,
    progressTotal: job.progressTotal,
    progressLabel: job.progressLabel,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    runAfterMs: job.runAfterMs,
    leaseExpiresAtMs: job.leaseExpiresAtMs,
    nextPollAtMs: job.nextPollAtMs,
    cancelRequested: job.cancelRequested,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    traceId: job.traceId,
    createdAtMs: job.createdAtMs,
    updatedAtMs: job.updatedAtMs,
    startedAtMs: job.startedAtMs,
    finishedAtMs: job.finishedAtMs,
    refundState: job.refundState,
    refundOutcome: job.refundOutcome,
    refundAttempts: job.refundAttempts,
    ...(opts?.includeRefundError ? { refundError: job.refundError } : {}),
  };
}

export function registerJobHandler(type: string, handler: JobHandler): void {
  getQueueState().handlers.set(type, handler);
}

export function unregisterJobHandler(type: string): void {
  getQueueState().handlers.delete(type);
}

export function hasJobHandler(type: string): boolean {
  return getQueueState().handlers.has(type);
}

export function registerExternalJobReconciler(
  type: string,
  reconciler: ExternalJobReconciler
): void {
  const clean = String(type || "").trim();
  if (!clean) throw new Error("Job type is required for external reconciler registration");
  getQueueState().reconcilers.set(clean, reconciler);
}

export function unregisterExternalJobReconciler(type: string): void {
  getQueueState().reconcilers.delete(type);
}

export function hasExternalJobReconciler(type: string): boolean {
  return getQueueState().reconcilers.has(type);
}

export function notifyWaiters(job: JobRecord): void {
  const isSettledOrPaused = isJobSettled(job) || job.status === "paused";
  if (!isSettledOrPaused && job.status !== "waiting_external") return;
  const waiters = getQueueState().waiters;
  const set = waiters.get(job.id);
  if (!set || set.size === 0) return;
  const toFire: WaiterEntry[] = [];
  for (const entry of set) {
    if (isSettledOrPaused || entry.stopOnWaitingExternal) {
      toFire.push(entry);
      set.delete(entry);
    }
  }
  if (set.size === 0) {
    waiters.delete(job.id);
  }
  for (const entry of toFire) {
    try {
      entry.cb(structuredClone(job));
    } catch {
      // ignore waiter callback failure
    }
  }
}

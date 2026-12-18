import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getUserById, releaseReservedRenderCredit } from "../core/auth";
import {
  getJobSpoolRootDir,
  getRootDataDir,
  getSystemDir,
  getUploadSpoolRootDir,
  isMultiUserInitialized,
  loadGlobalConfig,
  validateUserSlug,
} from "../core/config";
import { logDebug, logError, logInfo, logWarn, sanitizeTraceId } from "../observability/logger";
import { getCurrentTenant, runWithTenant } from "../core/tenant-context";
import type {
  AuthUser,
  JobPoolName,
  JobPoolStats,
  JobRecord,
  JobStatus,
  PublicJobSummary,
  TenantJobPoolSummary,
} from "../../types";

const JOB_QUEUE_GLOBAL = "__heimdallJobQueue";
const DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL = "__heimdallDefaultJobHandlerRegistrar";

type DefaultJobHandlerRegistrar = () => void;

/**
 * Registered by `jobs/bootstrap.ts` (which owns the queue → handlers direction).
 * This keeps `ensureJobSchedulerStarted()` able to initialise default handlers
 * without importing the handlers module back into the queue (cycle-free).
 */
export function setDefaultJobHandlerRegistrar(registrar: DefaultJobHandlerRegistrar): void {
  (globalThis as Record<string, unknown>)[DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL] = registrar;
}

function invokeDefaultJobHandlerRegistrar(): void {
  const registrar = (globalThis as Record<string, unknown>)[DEFAULT_JOB_HANDLER_REGISTRAR_GLOBAL];
  if (typeof registrar === "function") {
    (registrar as DefaultJobHandlerRegistrar)();
  }
}

export const JOB_POOLS: readonly JobPoolName[] = [
  "cv_sidecar",
  "imgen_gateway",
  "vlm_tagger",
  "io_local",
  "antigravity_rpc",
] as const;

export const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

const ACTIVE_STATUSES: readonly JobStatus[] = [
  "queued",
  "running",
  "waiting_external",
  "paused",
];

const WAIT_DONE_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "paused",
]);

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

const SPOOL_REL_PATH_RE =
  /^(?:data\/)?cache\/(?:jobs|uploads)\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

const LEASE_DURATION_MS = 60_000;
const LEASE_RENEW_INTERVAL_MS = 20_000;
const FALLBACK_TICK_MS = 1000;
const LEASE_SWEEP_INTERVAL_MS = 10_000;
const EXTERNAL_SWEEP_INTERVAL_MS = 5_000;
const RETENTION_SWEEP_INTERVAL_MS = 10 * 60_000;
const ORPHAN_SPOOL_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_TIMEOUT_MS = 180_000;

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

interface InFlightSlot {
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

interface WaiterEntry {
  cb: (job: JobRecord) => void;
  stopOnWaitingExternal?: boolean;
}

interface JobQueueSingletonState {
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
  lastRetentionSweepMs: number;
  inFlight: Map<string, InFlightSlot>;
  lastStartedByPoolTenant: Map<string, number>;
  handlers: Map<string, JobHandler>;
  reconcilers: Map<string, ExternalJobReconciler>;
  reconciling: Map<string, Promise<void>>;
  waiters: Map<string, Set<WaiterEntry>>;
}

function makeBootId(): string {
  return `worker_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
}

function getQueueState(): JobQueueSingletonState {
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
  return g[JOB_QUEUE_GLOBAL]!;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeErrorMessage(msg: string): string {
  const cleaned = String(msg || "")
    .replace(/[\r\n\x00-\x1f]+/g, " ")
    .trim()
    .slice(0, 1000);
  return cleaned || "Job failed";
}

function isValidPool(pool: string): pool is JobPoolName {
  return (JOB_POOLS as readonly string[]).includes(pool);
}

function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

function rowToJob(r: Record<string, unknown>): JobRecord {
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
    leaseExpiresAtMs: r.lease_expires_at_ms !== null && r.lease_expires_at_ms !== undefined
      ? Number(r.lease_expires_at_ms)
      : null,
    externalRef: r.external_ref ? String(r.external_ref) : null,
    nextPollAtMs: r.next_poll_at_ms !== null && r.next_poll_at_ms !== undefined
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
  };
}

export function toPublicJobSummary(job: JobRecord): PublicJobSummary {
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
  };
}

export function getJobsDbPath(): string {
  return path.join(getSystemDir(), "jobs.db");
}

export function getJobsDb(): DatabaseSync {
  const dbPath = getJobsDbPath();
  const state = getQueueState();
  if (state.db && state.dbPath === dbPath) {
    return state.db;
  }
  if (state.db) {
    try {
      state.db.close();
    } catch {
      // ignore close error
    }
    state.db = null;
    state.dbPath = null;
    state.recoveredBootDbPath = null;
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS jobs (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL,
      user_slug           TEXT NOT NULL,
      type                TEXT NOT NULL,
      pool                TEXT NOT NULL,
      stage               TEXT NOT NULL DEFAULT 'init',
      priority            INTEGER NOT NULL DEFAULT 50,
      status              TEXT NOT NULL,
      idempotency_key     TEXT,
      payload_json        TEXT NOT NULL,
      checkpoint_json     TEXT NOT NULL DEFAULT '{}',
      result_json         TEXT,
      progress_done       INTEGER NOT NULL DEFAULT 0,
      progress_total      INTEGER NOT NULL DEFAULT 0,
      progress_label      TEXT NOT NULL DEFAULT '',
      attempts            INTEGER NOT NULL DEFAULT 0,
      max_attempts        INTEGER NOT NULL DEFAULT 1,
      run_after_ms        INTEGER NOT NULL,
      lease_owner         TEXT,
      lease_expires_at_ms INTEGER,
      external_ref        TEXT,
      next_poll_at_ms     INTEGER,
      cancel_requested    INTEGER NOT NULL DEFAULT 0,
      error_code          TEXT,
      error_message       TEXT,
      trace_id            TEXT NOT NULL,
      created_at_ms       INTEGER NOT NULL,
      updated_at_ms       INTEGER NOT NULL,
      started_at_ms       INTEGER,
      finished_at_ms      INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_claim
      ON jobs(status, pool, priority DESC, run_after_ms ASC, created_at_ms ASC);
    CREATE INDEX IF NOT EXISTS idx_jobs_tenant_recent
      ON jobs(user_slug, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_lease
      ON jobs(status, lease_expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_jobs_external_poll
      ON jobs(status, next_poll_at_ms);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_idem
      ON jobs(user_slug, idempotency_key)
      WHERE idempotency_key IS NOT NULL
        AND status IN ('queued', 'running', 'waiting_external', 'paused');
  `);

  state.db = db;
  state.dbPath = dbPath;
  return db;
}

export function closeJobQueue(): void {
  const state = getQueueState();
  if (state.tickTimer !== null) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
  for (const slot of state.inFlight.values()) {
    if (slot.leaseTimer !== null) {
      clearInterval(slot.leaseTimer);
    }
  }
  state.inFlight.clear();
  state.lastStartedByPoolTenant.clear();
  state.reconciling.clear();
  state.waiters.clear();
  if (state.db) {
    try {
      state.db.close();
    } catch {
      // ignore close error
    }
  }
  state.db = null;
  state.dbPath = null;
  state.started = false;
  state.shuttingDown = false;
  state.shutdownPromise = null;
  state.recoveredBootDbPath = null;
  state.wakeScheduled = false;
  state.lastLeaseSweepMs = 0;
  state.lastExternalSweepMs = 0;
  state.lastRetentionSweepMs = 0;
  state.bootId = makeBootId();
}

export function getJobSpoolDir(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid job ID '${jobId}'`);
  }
  return path.join(getJobSpoolRootDir(), jobId);
}

export function getUploadSpoolDir(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid job ID '${jobId}'`);
  }
  return path.join(getUploadSpoolRootDir(), jobId);
}

export function toSpoolRelPath(absPath: string): string {
  const root = path.resolve(getRootDataDir());
  const cacheRoot = path.resolve(root, "cache");
  const resolved = path.resolve(absPath);
  if (!resolved.startsWith(cacheRoot + path.sep)) {
    throw new Error(`Spool path outside cache root: ${absPath}`);
  }
  return path.relative(root, resolved).replace(/\\/g, "/");
}

export function resolveSpoolRelPath(relPath: string): string {
  let clean = String(relPath || "").trim().replace(/^data\//, "");
  if (!clean || clean.includes("\0") || clean.includes("\\") || clean.startsWith("/")) {
    throw new Error(`Invalid spool path '${relPath}'`);
  }
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.includes(".."))) {
    throw new Error(`Forbidden spool traversal '${relPath}'`);
  }
  clean = parts.join("/");
  const cacheRoot = path.resolve(getRootDataDir(), "cache");
  const abs = path.resolve(getRootDataDir(), ...parts);
  if (!abs.startsWith(cacheRoot + path.sep)) {
    throw new Error(`Spool path escapes cache root: ${relPath}`);
  }
  return abs;
}

function walkDirBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += walkDirBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // ignore stat race
      }
    }
  }
  return total;
}

export function getSpoolUsageBytes(): number {
  return walkDirBytes(getJobSpoolRootDir()) + walkDirBytes(getUploadSpoolRootDir());
}

export function assertSpoolBudget(additionalBytes = 0): void {
  const maxMb = loadGlobalConfig().queue.maxSpoolMb || 1024;
  const capBytes = maxMb * 1024 * 1024;
  const usedBytes = getSpoolUsageBytes();
  if (usedBytes + Math.max(0, additionalBytes) > capBytes) {
    throw new JobQueueBackpressureError(
      `Job spool budget exceeded (${Math.round(usedBytes / (1024 * 1024))} MB / ${maxMb} MB). Wait for active jobs to complete.`,
      "SPOOL_BUDGET_EXCEEDED"
    );
  }
}

export function cleanupSpoolDir(jobId: string, kind: "jobs" | "uploads" = "jobs"): void {
  if (!JOB_ID_RE.test(jobId)) return;
  const target =
    kind === "uploads"
      ? path.join(getUploadSpoolRootDir(), jobId)
      : path.join(getJobSpoolRootDir(), jobId);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

function collectSpoolStrings(value: unknown, depth: number, visited: Set<unknown>, out: string[]): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (SPOOL_REL_PATH_RE.test(value)) {
      out.push(value);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSpoolStrings(item, depth + 1, visited, out);
    }
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectSpoolStrings(v, depth + 1, visited, out);
  }
}

export function findMissingSpoolPaths(
  payload: Record<string, unknown>,
  checkpoint: Record<string, unknown>
): string[] {
  const candidates: string[] = [];
  const visited = new Set<unknown>();
  collectSpoolStrings(payload, 0, visited, candidates);
  collectSpoolStrings(checkpoint, 0, visited, candidates);
  const missing: string[] = [];
  for (const rel of candidates) {
    try {
      const abs = resolveSpoolRelPath(rel);
      if (!fs.existsSync(abs)) {
        missing.push(rel);
      }
    } catch {
      missing.push(rel);
    }
  }
  return missing;
}

interface ExtractedCredit {
  reservedCreditDate: string;
  creditSource: "shared" | "byok";
  cleanedCheckpoint: Record<string, unknown>;
}

function extractAndStripReservedCredit(
  checkpoint: Record<string, unknown>
): ExtractedCredit | null {
  const rawDate = checkpoint.reservedCreditDate;
  if (typeof rawDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    return null;
  }
  const creditSource: "shared" | "byok" =
    checkpoint.creditSource === "byok" ? "byok" : "shared";
  const cleanedCheckpoint = { ...checkpoint };
  delete cleanedCheckpoint.reservedCreditDate;
  delete cleanedCheckpoint.creditSource;
  return {
    reservedCreditDate: rawDate,
    creditSource,
    cleanedCheckpoint,
  };
}

function maybeRefundReservedCreditAfterCommit(opts: {
  userId: string;
  userSlug: string;
  jobId: string;
  traceId: string;
  reservedCreditDate: string;
  creditSource: "shared" | "byok";
  reason: string;
}): void {
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (opts.reservedCreditDate === todayUtc) {
    try {
      releaseReservedRenderCredit(opts.userId, opts.creditSource, opts.reservedCreditDate);
      logInfo({
        traceId: opts.traceId,
        jobId: opts.jobId,
        category: "jobs",
        event: "job.credit_refunded",
        ok: true,
        meta: {
          userId: opts.userId,
          userSlug: opts.userSlug,
          creditSource: opts.creditSource,
          usageDate: opts.reservedCreditDate,
          reason: opts.reason,
        },
      });
    } catch (err) {
      logError({
        traceId: opts.traceId,
        jobId: opts.jobId,
        category: "jobs",
        event: "job.credit_refund_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        meta: {
          userId: opts.userId,
          userSlug: opts.userSlug,
          usageDate: opts.reservedCreditDate,
        },
      });
    }
  } else {
    logWarn({
      traceId: opts.traceId,
      jobId: opts.jobId,
      category: "jobs",
      event: "job.credit_refund_skipped_stale",
      ok: false,
      meta: {
        userId: opts.userId,
        userSlug: opts.userSlug,
        creditSource: opts.creditSource,
        reservedCreditDate: opts.reservedCreditDate,
        todayUtc,
        reason: opts.reason,
      },
    });
  }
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

function notifyWaiters(job: JobRecord): void {
  const isTerminalOrPaused = WAIT_DONE_STATUSES.has(job.status);
  if (!isTerminalOrPaused && job.status !== "waiting_external") return;
  const waiters = getQueueState().waiters;
  const set = waiters.get(job.id);
  if (!set || set.size === 0) return;
  const toFire: WaiterEntry[] = [];
  for (const entry of set) {
    if (isTerminalOrPaused || entry.stopOnWaitingExternal) {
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

function registerSignalHandlersOnce(): void {
  const state = getQueueState();
  if (state.signalsRegistered) return;
  state.signalsRegistered = true;

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    const onSignal = () => {
      const onlyUs = process.listenerCount(sig) <= 1;
      void shutdownJobScheduler(10_000).finally(() => {
        if (onlyUs) {
          process.removeListener(sig, onSignal);
          try {
            process.kill(process.pid, sig);
          } catch {
            process.exit(0);
          }
        }
      });
    };
    process.on(sig, onSignal);
  }
}

export function ensureJobSchedulerStarted(): void {
  const state = getQueueState();
  if (state.shuttingDown) return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.HEIMDALL_DISABLE_JOB_WORKER === "1") return;

  getJobsDb();
  invokeDefaultJobHandlerRegistrar();

  if (state.recoveredBootDbPath !== state.dbPath) {
    recoverStaleRunningJobs({ isBoot: true });
    pruneTerminalJobsAndSpools();
    state.recoveredBootDbPath = state.dbPath;
  }

  registerSignalHandlersOnce();

  if (!state.started) {
    state.started = true;
    state.tickTimer = setInterval(onFallbackTick, FALLBACK_TICK_MS);
    state.tickTimer.unref?.();
    wakeScheduler();
  }
}

export function wakeScheduler(): void {
  const state = getQueueState();
  if (!state.started || state.shuttingDown || state.wakeScheduled) return;
  if (process.env.HEIMDALL_DISABLE_JOB_WORKER === "1") return;
  state.wakeScheduled = true;
  setImmediate(() => {
    state.wakeScheduled = false;
    if (!state.started || state.shuttingDown) return;
    drainAllPools();
  });
}

function onFallbackTick(): void {
  const state = getQueueState();
  if (!state.started || state.shuttingDown) return;
  const now = Date.now();
  if (now - state.lastLeaseSweepMs >= LEASE_SWEEP_INTERVAL_MS) {
    state.lastLeaseSweepMs = now;
    try {
      recoverStaleRunningJobs({ isBoot: false });
    } catch (err) {
      logError({
        category: "jobs",
        event: "job.lease_sweep_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (now - state.lastExternalSweepMs >= EXTERNAL_SWEEP_INTERVAL_MS) {
    state.lastExternalSweepMs = now;
    void reconcileDueExternalJobsOnce(now).catch((err) => {
      logError({
        category: "jobs",
        event: "job.external_sweep_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  if (now - state.lastRetentionSweepMs >= RETENTION_SWEEP_INTERVAL_MS) {
    state.lastRetentionSweepMs = now;
    try {
      pruneTerminalJobsAndSpools();
    } catch (err) {
      logError({
        category: "jobs",
        event: "job.retention_prune_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  drainAllPools();
}

export async function shutdownJobScheduler(timeoutMs = 10_000): Promise<void> {
  const state = getQueueState();
  if (state.shutdownPromise) {
    return state.shutdownPromise;
  }
  state.shuttingDown = true;
  if (state.tickTimer !== null) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }

  state.shutdownPromise = (async () => {
    const activePromises: Promise<unknown>[] = [
      ...[...state.inFlight.values()].map((s) => s.promise),
      ...state.reconciling.values(),
    ];
    if (activePromises.length > 0) {
      await Promise.race([
        Promise.allSettled(activePromises),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.max(0, timeoutMs));
          t.unref?.();
        }),
      ]);
    }
    closeJobQueue();
  })();

  return state.shutdownPromise;
}

export function enqueueJob(spec: EnqueueJobSpec): { job: JobRecord; deduplicated: boolean } {
  if (getQueueState().shuttingDown) {
    throw new Error("Job queue is shutting down");
  }
  const cleanSlug = validateUserSlug(spec.user.slug);
  if (!isValidPool(spec.pool)) {
    throw new Error(`Invalid job pool '${spec.pool}'`);
  }
  const traceId = sanitizeTraceId(spec.traceId);
  const cleanIdem =
    typeof spec.idempotencyKey === "string" && spec.idempotencyKey.trim()
      ? spec.idempotencyKey.trim().slice(0, 160)
      : null;

  if (
    process.env.HEIMDALL_DISABLE_JOB_WORKER !== "1" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    ensureJobSchedulerStarted();
  }

  const db = getJobsDb();
  const now = Date.now();
  let jobId: string;
  if (spec.id !== undefined) {
    if (!JOB_ID_RE.test(spec.id)) {
      throw new Error(`Invalid job ID '${spec.id}'`);
    }
    jobId = spec.id;
  } else {
    jobId = generateJobId();
  }
  const priority = Number.isFinite(spec.priority) ? Math.round(spec.priority!) : 50;
  const maxAttempts = Number.isFinite(spec.maxAttempts)
    ? Math.max(1, Math.min(20, Math.round(spec.maxAttempts!)))
    : 1;
  const stage = String(spec.stage || "init").trim() || "init";
  const runAfterMs =
    spec.runAfterMs !== undefined && Number.isFinite(spec.runAfterMs)
      ? Math.round(spec.runAfterMs)
      : now;
  const progressTotal =
    spec.progressTotal !== undefined && Number.isFinite(spec.progressTotal)
      ? Math.max(0, Math.round(spec.progressTotal))
      : 0;
  const progressLabel = String(spec.progressLabel || "").slice(0, 200);
  const payloadJson = JSON.stringify(spec.payload ?? {});
  const checkpointJson = JSON.stringify(spec.checkpoint ?? {});

  const result = withImmediateTx(db, () => {
    if (cleanIdem) {
      const existing = db
        .prepare(
          `SELECT * FROM jobs
           WHERE user_slug = ? AND idempotency_key = ?
             AND status IN ('queued', 'running', 'waiting_external', 'paused')
           LIMIT 1`
        )
        .get(cleanSlug, cleanIdem) as Record<string, unknown> | undefined;
      if (existing) {
        return { job: rowToJob(existing), deduplicated: true };
      }
    }

    const qCfg = loadGlobalConfig().queue;
    const tenantActive = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs
         WHERE user_slug = ? AND status IN ('queued', 'running', 'waiting_external', 'paused')`
      )
      .get(cleanSlug) as { cnt: number };
    if (Number(tenantActive?.cnt || 0) >= qCfg.maxActivePerTenant) {
      throw new JobQueueBackpressureError(
        `Active job limit reached (${tenantActive.cnt}/${qCfg.maxActivePerTenant}). Wait for running jobs to finish.`,
        "TENANT_QUEUE_LIMIT"
      );
    }

    if (spec.type === "enrichment.import") {
      const activeImports = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE user_slug = ? AND type = 'enrichment.import'
             AND status IN ('queued', 'running', 'waiting_external', 'paused')`
        )
        .get(cleanSlug) as { cnt: number };
      if (Number(activeImports?.cnt || 0) >= qCfg.maxActiveImportsPerTenant) {
        throw new JobQueueBackpressureError(
          `Active import batch limit reached (${activeImports.cnt}/${qCfg.maxActiveImportsPerTenant}).`,
          "TENANT_IMPORT_LIMIT"
        );
      }
    }

    const globalDepth = db
      .prepare(`SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running')`)
      .get() as { cnt: number };
    if (Number(globalDepth?.cnt || 0) >= qCfg.maxGlobalDepth) {
      throw new JobQueueBackpressureError(
        "Global job queue is full. Please retry shortly.",
        "GLOBAL_QUEUE_LIMIT"
      );
    }

    try {
      const inserted = db
        .prepare(
          `INSERT INTO jobs (
            id, user_id, user_slug, type, pool, stage, priority, status,
            idempotency_key, payload_json, checkpoint_json, result_json,
            progress_done, progress_total, progress_label,
            attempts, max_attempts, run_after_ms,
            lease_owner, lease_expires_at_ms, external_ref, next_poll_at_ms,
            cancel_requested, error_code, error_message, trace_id,
            created_at_ms, updated_at_ms, started_at_ms, finished_at_ms
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, 'queued',
            ?, ?, ?, NULL,
            0, ?, ?,
            0, ?, ?,
            NULL, NULL, NULL, NULL,
            0, NULL, NULL, ?,
            ?, ?, NULL, NULL
          )
          RETURNING *`
        )
        .get(
          jobId,
          spec.user.id,
          cleanSlug,
          spec.type,
          spec.pool,
          stage,
          priority,
          cleanIdem,
          payloadJson,
          checkpointJson,
          progressTotal,
          progressLabel,
          maxAttempts,
          runAfterMs,
          traceId,
          now,
          now
        ) as Record<string, unknown>;
      return { job: rowToJob(inserted), deduplicated: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cleanIdem && /UNIQUE constraint failed/i.test(msg)) {
        const existing = db
          .prepare(
            `SELECT * FROM jobs
             WHERE user_slug = ? AND idempotency_key = ?
               AND status IN ('queued', 'running', 'waiting_external', 'paused')
             LIMIT 1`
          )
          .get(cleanSlug, cleanIdem) as Record<string, unknown> | undefined;
        if (existing) {
          return { job: rowToJob(existing), deduplicated: true };
        }
      }
      throw err;
    }
  });

  if (!result.deduplicated) {
    logInfo({
      traceId: result.job.traceId,
      jobId: result.job.id,
      category: "jobs",
      event: "job.enqueued",
      ok: true,
      meta: {
        userSlug: result.job.userSlug,
        type: result.job.type,
        pool: result.job.pool,
        stage: result.job.stage,
        priority: result.job.priority,
      },
    });
    wakeScheduler();
  }

  return result;
}

export function waitForJob(
  jobId: string,
  opts?: { timeoutMs?: number; stopOnWaitingExternal?: boolean }
): Promise<JobRecord> {
  const timeoutMs =
    opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(100, Math.round(opts.timeoutMs))
      : DEFAULT_WAIT_TIMEOUT_MS;
  const isReady = (s: JobStatus) =>
    WAIT_DONE_STATUSES.has(s) || (Boolean(opts?.stopOnWaitingExternal) && s === "waiting_external");

  const current = getJob(jobId);
  if (!current) {
    return Promise.reject(new Error(`Job '${jobId}' not found`));
  }
  if (isReady(current.status)) {
    return Promise.resolve(current);
  }

  return new Promise<JobRecord>((resolve, reject) => {
    const waiters = getQueueState().waiters;
    let set = waiters.get(jobId);
    if (!set) {
      set = new Set();
      waiters.set(jobId, set);
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const curSet = waiters.get(jobId);
      if (curSet) {
        curSet.delete(entry);
        if (curSet.size === 0) waiters.delete(jobId);
      }
      reject(new JobWaitTimeoutError(jobId, timeoutMs));
    }, timeoutMs);

    const onDone = (finishedJob: JobRecord) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(finishedJob);
    };
    const entry: WaiterEntry = {
      cb: onDone,
      stopOnWaitingExternal: Boolean(opts?.stopOnWaitingExternal),
    };

    set.add(entry);

    const recheck = getJob(jobId);
    if (recheck && isReady(recheck.status)) {
      settled = true;
      clearTimeout(timer);
      set.delete(entry);
      if (set.size === 0) waiters.delete(jobId);
      resolve(recheck);
    }
  });
}

export async function enqueueAndWait(
  spec: EnqueueJobSpec,
  opts?: { timeoutMs?: number; stopOnWaitingExternal?: boolean }
): Promise<JobRecord> {
  const { job } = enqueueJob(spec);
  return waitForJob(job.id, opts);
}

export function getJob(jobId: string): JobRecord | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const db = getJobsDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToJob(row) : null;
}

export function findLatestJobByIdempotencyKey(
  userSlug: string,
  idempotencyKey: string
): JobRecord | null {
  const cleanSlug = validateUserSlug(userSlug);
  const cleanKey = String(idempotencyKey || "").trim();
  if (!cleanKey) return null;
  const db = getJobsDb();
  const row = db
    .prepare(
      `SELECT * FROM jobs
       WHERE user_slug = ? AND idempotency_key = ?
       ORDER BY created_at_ms DESC, id DESC
       LIMIT 1`
    )
    .get(cleanSlug, cleanKey) as Record<string, unknown> | undefined;
  return row ? rowToJob(row) : null;
}

export function listJobs(opts?: {
  userSlug?: string;
  type?: string;
  statuses?: JobStatus[];
  limit?: number;
}): JobRecord[] {
  const db = getJobsDb();
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (opts?.userSlug) {
    where.push("user_slug = ?");
    params.push(validateUserSlug(opts.userSlug));
  }
  if (opts?.type) {
    where.push("type = ?");
    params.push(opts.type);
  }
  if (opts?.statuses && opts.statuses.length > 0) {
    const placeholders = opts.statuses.map(() => "?").join(", ");
    where.push(`status IN (${placeholders})`);
    params.push(...opts.statuses);
  }

  const limit = Math.max(1, Math.min(200, Math.round(opts?.limit ?? 50)));
  params.push(limit);

  const sql = `
    SELECT * FROM jobs
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY created_at_ms DESC, id DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map(rowToJob);
}

export function getPoolStats(): JobPoolStats[];
export function getPoolStats(opts: { userSlug: string }): TenantJobPoolSummary[];
export function getPoolStats(opts?: {
  userSlug?: string;
}): JobPoolStats[] | TenantJobPoolSummary[] {
  const db = getJobsDb();
  const qCfg = loadGlobalConfig().queue;
  const cleanSlug = opts?.userSlug ? validateUserSlug(opts.userSlug) : null;

  const rows = (
    cleanSlug
      ? db
          .prepare(
            `SELECT pool, status, COUNT(*) AS cnt
             FROM jobs
             WHERE user_slug = ? AND status IN ('queued', 'running', 'waiting_external', 'paused')
             GROUP BY pool, status`
          )
          .all(cleanSlug)
      : db
          .prepare(
            `SELECT pool, status, COUNT(*) AS cnt
             FROM jobs
             WHERE status IN ('queued', 'running', 'waiting_external', 'paused')
             GROUP BY pool, status`
          )
          .all()
  ) as Array<{ pool: string; status: string; cnt: number }>;

  const counts = new Map<string, Record<string, number>>();
  for (const p of JOB_POOLS) {
    counts.set(p, { running: 0, queued: 0, waiting_external: 0, paused: 0 });
  }
  for (const r of rows) {
    const bucket = counts.get(r.pool);
    if (bucket) {
      bucket[r.status] = Number(r.cnt || 0);
    }
  }

  if (cleanSlug) {
    return JOB_POOLS.map((pool): TenantJobPoolSummary => {
      const cfg = qCfg.pools[pool];
      const maxGlobal = Math.max(1, cfg.maxGlobal);
      const maxPerTenant = Math.max(1, Math.min(cfg.maxPerTenant, maxGlobal));
      const b = counts.get(pool)!;
      return {
        pool,
        maxPerTenant,
        running: b.running,
        queued: b.queued,
        waitingExternal: b.waiting_external,
        paused: b.paused,
      };
    });
  }

  return JOB_POOLS.map((pool): JobPoolStats => {
    const cfg = qCfg.pools[pool];
    const maxGlobal = Math.max(1, cfg.maxGlobal);
    const maxPerTenant = Math.max(1, Math.min(cfg.maxPerTenant, maxGlobal));
    const b = counts.get(pool)!;
    return {
      pool,
      maxGlobal,
      maxPerTenant,
      running: b.running,
      queued: b.queued,
      waitingExternal: b.waiting_external,
      paused: b.paused,
    };
  });
}

function requeuePausedOrFailedJob(
  jobId: string,
  opts?: {
    userSlug?: string;
    stage?: string;
    pool?: JobPoolName;
    priority?: number;
    maxAttempts?: number;
    checkpoint?: Record<string, unknown>;
    result?: Record<string, unknown> | null;
    progressDone?: number;
    progressTotal?: number;
    progressLabel?: string;
  }
): { job: JobRecord; transitioned: boolean } | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const db = getJobsDb();
  const now = Date.now();
  const cleanSlug = opts?.userSlug ? validateUserSlug(opts.userSlug) : null;

  const res = withImmediateTx(db, () => {
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (cleanSlug && String(row.user_slug) !== cleanSlug) return null;

    const status = String(row.status) as JobStatus;
    if (status !== "paused" && status !== "failed") {
      return { job: rowToJob(row), transitioned: false };
    }

    const nextStage = opts?.stage ? String(opts.stage) : String(row.stage);
    const nextPool = opts?.pool && isValidPool(opts.pool) ? opts.pool : String(row.pool);
    const nextPriority =
      opts?.priority !== undefined && Number.isFinite(opts.priority)
        ? Math.round(opts.priority)
        : Number(row.priority);
    const nextMaxAttempts =
      opts?.maxAttempts !== undefined && Number.isFinite(opts.maxAttempts)
        ? Math.max(1, Math.min(20, Math.round(opts.maxAttempts)))
        : Number(row.max_attempts);
    const nextCheckpointJson =
      opts?.checkpoint !== undefined ? JSON.stringify(opts.checkpoint) : String(row.checkpoint_json);
    const nextResultJson =
      opts?.result !== undefined
        ? opts.result === null
          ? null
          : JSON.stringify(opts.result)
        : typeof row.result_json === "string"
          ? row.result_json
          : null;
    const nextProgressDone =
      opts?.progressDone !== undefined && Number.isFinite(opts.progressDone)
        ? Math.max(0, Math.round(opts.progressDone))
        : Number(row.progress_done ?? 0);
    const nextProgressTotal =
      opts?.progressTotal !== undefined && Number.isFinite(opts.progressTotal)
        ? Math.max(0, Math.round(opts.progressTotal))
        : Number(row.progress_total ?? 0);
    const nextProgressLabel =
      opts?.progressLabel !== undefined
        ? String(opts.progressLabel).slice(0, 200)
        : String(row.progress_label || "");

    try {
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'queued',
               stage = ?,
               pool = ?,
               priority = ?,
               max_attempts = ?,
               checkpoint_json = ?,
               result_json = ?,
               progress_done = ?,
               progress_total = ?,
               progress_label = ?,
               attempts = 0,
               error_code = NULL,
               error_message = NULL,
               cancel_requested = 0,
               run_after_ms = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = NULL,
               updated_at_ms = ?
           WHERE id = ? AND status IN ('paused', 'failed')
           RETURNING *`
        )
        .get(
          nextStage,
          nextPool,
          nextPriority,
          nextMaxAttempts,
          nextCheckpointJson,
          nextResultJson,
          nextProgressDone,
          nextProgressTotal,
          nextProgressLabel,
          now,
          now,
          jobId
        ) as Record<string, unknown>;
      return { job: rowToJob(updated), transitioned: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg)) {
        throw new JobConflictError(
          "Another active job with the same idempotency key is already queued or running."
        );
      }
      throw err;
    }
  });

  if (res?.transitioned) {
    logInfo({
      traceId: res.job.traceId,
      jobId: res.job.id,
      category: "jobs",
      event: "job.resumed",
      ok: true,
      meta: {
        userSlug: res.job.userSlug,
        type: res.job.type,
        pool: res.job.pool,
        stage: res.job.stage,
      },
    });
    if (
      process.env.HEIMDALL_DISABLE_JOB_WORKER !== "1" &&
      process.env.NEXT_PHASE !== "phase-production-build"
    ) {
      ensureJobSchedulerStarted();
      wakeScheduler();
    }
  }

  return res;
}

export function resumeJob(
  jobId: string,
  opts?: Parameters<typeof requeuePausedOrFailedJob>[1]
): { job: JobRecord; transitioned: boolean } | null {
  return requeuePausedOrFailedJob(jobId, opts);
}

export function retryJob(
  jobId: string,
  opts?: Parameters<typeof requeuePausedOrFailedJob>[1]
): { job: JobRecord; transitioned: boolean } | null {
  return requeuePausedOrFailedJob(jobId, opts);
}

export function cancelJob(
  jobId: string,
  opts?: { userSlug?: string }
): { job: JobRecord; cancelled: boolean; cancelRequested: boolean } | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const db = getJobsDb();
  const now = Date.now();
  const cleanSlug = opts?.userSlug ? validateUserSlug(opts.userSlug) : null;

  const outcome = withImmediateTx(db, () => {
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    if (cleanSlug && String(row.user_slug) !== cleanSlug) return null;

    const status = String(row.status) as JobStatus;
    if (TERMINAL_STATUSES.has(status)) {
      return {
        job: rowToJob(row),
        cancelled: false,
        cancelRequested: Boolean(row.cancel_requested),
        refund: null as ExtractedCredit | null,
      };
    }

    if (status === "running") {
      const updated = db
        .prepare(
          `UPDATE jobs SET cancel_requested = 1, updated_at_ms = ?
           WHERE id = ? RETURNING *`
        )
        .get(now, jobId) as Record<string, unknown>;
      return {
        job: rowToJob(updated),
        cancelled: false,
        cancelRequested: true,
        refund: null as ExtractedCredit | null,
      };
    }

    const cp = safeJsonParse<Record<string, unknown>>(row.checkpoint_json, {});
    const credit = extractAndStripReservedCredit(cp);
    const nextCpJson = JSON.stringify(credit ? credit.cleanedCheckpoint : cp);

    const updated = db
      .prepare(
        `UPDATE jobs
         SET status = 'cancelled',
             cancel_requested = 1,
             error_code = 'CANCELLED',
             error_message = COALESCE(error_message, 'Cancelled by user'),
             checkpoint_json = ?,
             lease_owner = NULL,
             lease_expires_at_ms = NULL,
             next_poll_at_ms = NULL,
             finished_at_ms = ?,
             updated_at_ms = ?
         WHERE id = ? AND status IN ('queued', 'paused', 'waiting_external')
         RETURNING *`
      )
      .get(nextCpJson, now, now, jobId) as Record<string, unknown> | undefined;

    if (!updated) {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<
        string,
        unknown
      >;
      return {
        job: rowToJob(fresh),
        cancelled: false,
        cancelRequested: Boolean(fresh.cancel_requested),
        refund: null as ExtractedCredit | null,
      };
    }

    return {
      job: rowToJob(updated),
      cancelled: true,
      cancelRequested: true,
      refund: credit,
    };
  });

  if (!outcome) return null;

  if (outcome.cancelled) {
    if (outcome.refund) {
      maybeRefundReservedCreditAfterCommit({
        userId: outcome.job.userId,
        userSlug: outcome.job.userSlug,
        jobId: outcome.job.id,
        traceId: outcome.job.traceId,
        reservedCreditDate: outcome.refund.reservedCreditDate,
        creditSource: outcome.refund.creditSource,
        reason: "job_cancelled",
      });
    }
    cleanupSpoolDir(outcome.job.id, "jobs");
    cleanupSpoolDir(outcome.job.id, "uploads");
    logInfo({
      traceId: outcome.job.traceId,
      jobId: outcome.job.id,
      category: "jobs",
      event: "job.cancelled",
      ok: true,
      meta: { userSlug: outcome.job.userSlug, type: outcome.job.type },
    });
    notifyWaiters(outcome.job);
  } else if (outcome.cancelRequested) {
    logInfo({
      traceId: outcome.job.traceId,
      jobId: outcome.job.id,
      category: "jobs",
      event: "job.cancel_requested",
      ok: true,
      meta: { userSlug: outcome.job.userSlug, type: outcome.job.type },
    });
  }

  return {
    job: outcome.job,
    cancelled: outcome.cancelled,
    cancelRequested: outcome.cancelRequested,
  };
}

export function claimNextJobForPool(pool: JobPoolName): JobRecord | null {
  const state = getQueueState();
  if (state.shuttingDown) return null;
  const db = getJobsDb();
  const qCfg = loadGlobalConfig().queue;
  const poolCfg = qCfg.pools[pool];
  const maxGlobal = Math.max(1, poolCfg.maxGlobal);
  const maxPerTenant = Math.max(1, Math.min(poolCfg.maxPerTenant, maxGlobal));
  const now = Date.now();

  return withImmediateTx(db, () => {
    const runningRows = db
      .prepare(
        `SELECT user_slug, COUNT(*) AS cnt
         FROM jobs
         WHERE status = 'running' AND pool = ?
         GROUP BY user_slug`
      )
      .all(pool) as Array<{ user_slug: string; cnt: number }>;

    let totalRunning = 0;
    const runningByTenant = new Map<string, number>();
    for (const r of runningRows) {
      const cnt = Number(r.cnt || 0);
      totalRunning += cnt;
      runningByTenant.set(String(r.user_slug), cnt);
    }
    if (totalRunning >= maxGlobal) {
      return null;
    }

    const candidates = db
      .prepare(
        `SELECT * FROM jobs
         WHERE status = 'queued' AND pool = ? AND run_after_ms <= ?
         ORDER BY priority DESC, created_at_ms ASC, id ASC
         LIMIT 200`
      )
      .all(pool, now) as Record<string, unknown>[];

    const eligible = candidates.filter(
      (c) => (runningByTenant.get(String(c.user_slug)) ?? 0) < maxPerTenant
    );
    if (eligible.length === 0) return null;

    const topPriority = Number(eligible[0].priority);
    const topTier = eligible.filter((c) => Number(c.priority) === topPriority);
    topTier.sort((a, b) => {
      const aLast = state.lastStartedByPoolTenant.get(`${pool}:${String(a.user_slug)}`) ?? 0;
      const bLast = state.lastStartedByPoolTenant.get(`${pool}:${String(b.user_slug)}`) ?? 0;
      if (aLast !== bLast) return aLast - bLast;
      const aCreated = Number(a.created_at_ms);
      const bCreated = Number(b.created_at_ms);
      if (aCreated !== bCreated) return aCreated - bCreated;
      return String(a.id).localeCompare(String(b.id));
    });

    const chosen = topTier[0];
    const updated = db
      .prepare(
        `UPDATE jobs
         SET status = 'running',
             lease_owner = ?,
             lease_expires_at_ms = ?,
             attempts = attempts + 1,
             started_at_ms = COALESCE(started_at_ms, ?),
             updated_at_ms = ?
         WHERE id = ? AND status = 'queued'
         RETURNING *`
      )
      .get(state.bootId, now + LEASE_DURATION_MS, now, now, String(chosen.id)) as
      | Record<string, unknown>
      | undefined;

    if (!updated) return null;

    const claimed = rowToJob(updated);
    state.lastStartedByPoolTenant.set(`${pool}:${claimed.userSlug}`, now);
    return claimed;
  });
}

function drainAllPools(): void {
  const state = getQueueState();
  if (!state.started || state.shuttingDown) return;

  for (const pool of JOB_POOLS) {
    while (!state.shuttingDown) {
      const claimed = claimNextJobForPool(pool);
      if (!claimed) break;
      const slot: InFlightSlot = {
        pool,
        userSlug: claimed.userSlug,
        promise: Promise.resolve(),
        leaseTimer: null,
      };
      const promise = executeClaimedJob(claimed, slot)
        .catch((err) => {
          logError({
            category: "jobs",
            event: "job.runner_unhandled",
            ok: false,
            jobId: claimed.id,
            traceId: claimed.traceId,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (slot.leaseTimer !== null) {
            clearInterval(slot.leaseTimer);
            slot.leaseTimer = null;
          }
          state.inFlight.delete(claimed.id);
          if (!state.shuttingDown) {
            wakeScheduler();
          }
        });
      slot.promise = promise;
      state.inFlight.set(claimed.id, slot);
    }
  }
}

async function executeClaimedJob(initialJob: JobRecord, slot: InFlightSlot): Promise<void> {
  const state = getQueueState();
  const db = getJobsDb();
  const job = structuredClone(initialJob);
  const handler = state.handlers.get(job.type);

  if (!handler) {
    const now = Date.now();
    let refund: ExtractedCredit | null = null;
    let failedJob: JobRecord | null = null;
    withImmediateTx(db, () => {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id) as
        | Record<string, unknown>
        | undefined;
      if (!fresh || fresh.status !== "running" || fresh.lease_owner !== state.bootId) return;
      const cp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
      refund = extractAndStripReservedCredit(cp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'failed',
               error_code = 'NO_HANDLER',
               error_message = ?,
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          `No handler registered for job type '${job.type}'`,
          JSON.stringify(refund ? refund.cleanedCheckpoint : cp),
          now,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown> | undefined;
      if (updated) failedJob = rowToJob(updated);
    });
    if (failedJob) {
      const fj = failedJob as JobRecord;
      if (refund) {
        const rf = refund as ExtractedCredit;
        maybeRefundReservedCreditAfterCommit({
          userId: fj.userId,
          userSlug: fj.userSlug,
          jobId: fj.id,
          traceId: fj.traceId,
          reservedCreditDate: rf.reservedCreditDate,
          creditSource: rf.creditSource,
          reason: "no_handler",
        });
      }
      cleanupSpoolDir(fj.id, "jobs");
      cleanupSpoolDir(fj.id, "uploads");
      logError({
        traceId: fj.traceId,
        jobId: fj.id,
        category: "jobs",
        event: "job.failed",
        ok: false,
        error: fj.errorMessage || "NO_HANDLER",
        meta: { type: fj.type, stage: fj.stage },
      });
      notifyWaiters(fj);
    }
    return;
  }

  const user = getUserById(job.userId);
  if (!user || user.status !== "active" || user.slug !== job.userSlug) {
    const now = Date.now();
    let refund: ExtractedCredit | null = null;
    let cancelledJob: JobRecord | null = null;
    withImmediateTx(db, () => {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id) as
        | Record<string, unknown>
        | undefined;
      if (!fresh || fresh.status !== "running" || fresh.lease_owner !== state.bootId) return;
      const cp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
      refund = extractAndStripReservedCredit(cp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested = 1,
               error_code = 'USER_INACTIVE',
               error_message = 'Tenant account is disabled or deleted.',
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          JSON.stringify(refund ? refund.cleanedCheckpoint : cp),
          now,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown> | undefined;
      if (updated) cancelledJob = rowToJob(updated);
    });
    if (cancelledJob) {
      const cj = cancelledJob as JobRecord;
      if (refund) {
        const rf = refund as ExtractedCredit;
        maybeRefundReservedCreditAfterCommit({
          userId: cj.userId,
          userSlug: cj.userSlug,
          jobId: cj.id,
          traceId: cj.traceId,
          reservedCreditDate: rf.reservedCreditDate,
          creditSource: rf.creditSource,
          reason: "user_inactive",
        });
      }
      cleanupSpoolDir(cj.id, "jobs");
      cleanupSpoolDir(cj.id, "uploads");
      logWarn({
        traceId: cj.traceId,
        jobId: cj.id,
        category: "jobs",
        event: "job.cancelled",
        ok: false,
        error: "USER_INACTIVE",
        meta: { userId: cj.userId, userSlug: cj.userSlug },
      });
      notifyWaiters(cj);
    }
    return;
  }

  if (job.cancelRequested) {
    const now = Date.now();
    let refund: ExtractedCredit | null = null;
    let cancelledJob: JobRecord | null = null;
    withImmediateTx(db, () => {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id) as
        | Record<string, unknown>
        | undefined;
      if (!fresh || fresh.status !== "running" || fresh.lease_owner !== state.bootId) return;
      const cp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
      refund = extractAndStripReservedCredit(cp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               error_code = 'CANCELLED',
               error_message = 'Cancelled by user',
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          JSON.stringify(refund ? refund.cleanedCheckpoint : cp),
          now,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown> | undefined;
      if (updated) cancelledJob = rowToJob(updated);
    });
    if (cancelledJob) {
      const cj = cancelledJob as JobRecord;
      if (refund) {
        const rf = refund as ExtractedCredit;
        maybeRefundReservedCreditAfterCommit({
          userId: cj.userId,
          userSlug: cj.userSlug,
          jobId: cj.id,
          traceId: cj.traceId,
          reservedCreditDate: rf.reservedCreditDate,
          creditSource: rf.creditSource,
          reason: "job_cancelled_before_start",
        });
      }
      cleanupSpoolDir(cj.id, "jobs");
      cleanupSpoolDir(cj.id, "uploads");
      notifyWaiters(cj);
    }
    return;
  }

  slot.leaseTimer = setInterval(() => {
    if (state.shuttingDown || !state.db) return;
    try {
      const tNow = Date.now();
      state.db
        .prepare(
          `UPDATE jobs
           SET lease_expires_at_ms = ?, updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?`
        )
        .run(tNow + LEASE_DURATION_MS, tNow, job.id, state.bootId);
    } catch {
      // ignore lease renew failure
    }
  }, LEASE_RENEW_INTERVAL_MS);
  slot.leaseTimer.unref?.();

  const ctx: JobHandlerContext = {
    job,
    user,
    spoolDir: getJobSpoolDir(job.id),
    updateProgress: (patch) => {
      const sets: string[] = ["updated_at_ms = ?"];
      const vals: Array<string | number | null> = [Date.now()];
      if (patch.done !== undefined && Number.isFinite(patch.done)) {
        const d = Math.max(0, Math.round(patch.done));
        sets.push("progress_done = ?");
        vals.push(d);
        job.progressDone = d;
      }
      if (patch.total !== undefined && Number.isFinite(patch.total)) {
        const t = Math.max(0, Math.round(patch.total));
        sets.push("progress_total = ?");
        vals.push(t);
        job.progressTotal = t;
      }
      if (patch.label !== undefined) {
        const lbl = String(patch.label).slice(0, 200);
        sets.push("progress_label = ?");
        vals.push(lbl);
        job.progressLabel = lbl;
      }
      if (patch.checkpoint !== undefined) {
        sets.push("checkpoint_json = ?");
        vals.push(JSON.stringify(patch.checkpoint));
        job.checkpoint = patch.checkpoint;
      }
      if (patch.result !== undefined) {
        sets.push("result_json = ?");
        vals.push(patch.result === null ? null : JSON.stringify(patch.result));
        job.result = patch.result;
      }
      vals.push(job.id, state.bootId);
      db.prepare(
        `UPDATE jobs SET ${sets.join(", ")}
         WHERE id = ? AND status = 'running' AND lease_owner = ?`
      ).run(...vals);
    },
    updateCheckpoint: (checkpoint) => {
      ctx.updateProgress({ checkpoint });
    },
    isCancelRequested: () => {
      const row = db
        .prepare("SELECT cancel_requested FROM jobs WHERE id = ?")
        .get(job.id) as { cancel_requested: number } | undefined;
      return Boolean(row?.cancel_requested);
    },
  };

  logDebug({
    traceId: job.traceId,
    jobId: job.id,
    category: "jobs",
    event: "job.stage_start",
    meta: { type: job.type, pool: job.pool, stage: job.stage, attempt: job.attempts },
  });

  const stageStartedAt = Date.now();
  let stageOutcome: JobStageOutcome | null = null;
  let stageError: unknown = null;

  try {
    stageOutcome = await runWithTenant(user, () => handler(ctx));
  } catch (err) {
    stageError = err;
  }

  const now = Date.now();
  const stageDurationMs = now - stageStartedAt;

  type PostCommitEffect =
    | { kind: "none" }
    | { kind: "completed"; job: JobRecord }
    | { kind: "requeued"; job: JobRecord }
    | { kind: "waiting_external"; job: JobRecord }
    | { kind: "paused"; job: JobRecord }
    | { kind: "retry_scheduled"; job: JobRecord; delayMs: number }
    | { kind: "failed"; job: JobRecord; refund: ExtractedCredit | null; reason: string }
    | { kind: "cancelled"; job: JobRecord; refund: ExtractedCredit | null; reason: string };

  const effect: PostCommitEffect = withImmediateTx(db, () => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id) as
      | Record<string, unknown>
      | undefined;
    if (!fresh || fresh.status !== "running" || fresh.lease_owner !== state.bootId) {
      return { kind: "none" };
    }

    const freshCheckpoint = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
    const freshResult =
      typeof fresh.result_json === "string" && fresh.result_json.trim()
        ? safeJsonParse<Record<string, unknown> | null>(fresh.result_json, null)
        : null;
    const cancelRequested = Boolean(fresh.cancel_requested);

    const finalizeCancelled = (cpToClean: Record<string, unknown>, reason: string): PostCommitEffect => {
      const credit = extractAndStripReservedCredit(cpToClean);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested = 1,
               error_code = 'CANCELLED',
               error_message = 'Cancelled by user',
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               next_poll_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          JSON.stringify(credit ? credit.cleanedCheckpoint : cpToClean),
          now,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown>;
      return { kind: "cancelled", job: rowToJob(updated), refund: credit, reason };
    };

    if (stageOutcome) {
      if (stageOutcome.outcome === "completed") {
        const nextCp = stageOutcome.checkpoint ?? freshCheckpoint;
        const nextRes =
          stageOutcome.result !== undefined ? stageOutcome.result : freshResult;
        const nextDone =
          stageOutcome.progressDone !== undefined
            ? Math.max(0, Math.round(stageOutcome.progressDone))
            : Number(fresh.progress_done ?? 0);
        const nextTotal =
          stageOutcome.progressTotal !== undefined
            ? Math.max(0, Math.round(stageOutcome.progressTotal))
            : Number(fresh.progress_total ?? 0);
        const nextLabel =
          stageOutcome.progressLabel !== undefined
            ? String(stageOutcome.progressLabel).slice(0, 200)
            : String(fresh.progress_label ?? "");
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'completed',
                 checkpoint_json = ?,
                 result_json = ?,
                 progress_done = ?,
                 progress_total = ?,
                 progress_label = ?,
                 error_code = NULL,
                 error_message = NULL,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 next_poll_at_ms = NULL,
                 finished_at_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
             RETURNING *`
          )
          .get(
            JSON.stringify(nextCp),
            nextRes === null ? null : JSON.stringify(nextRes),
            nextDone,
            nextTotal,
            nextLabel,
            now,
            now,
            job.id,
            state.bootId
          ) as Record<string, unknown>;
        return { kind: "completed", job: rowToJob(updated) };
      }

      if (stageOutcome.outcome === "requeue") {
        const nextCp = stageOutcome.checkpoint ?? freshCheckpoint;
        if (cancelRequested) {
          return finalizeCancelled(nextCp, "cancelled_before_requeue");
        }
        const nextPool =
          stageOutcome.pool && isValidPool(stageOutcome.pool)
            ? stageOutcome.pool
            : (String(fresh.pool) as JobPoolName);
        const nextPriority =
          stageOutcome.priority !== undefined && Number.isFinite(stageOutcome.priority)
            ? Math.round(stageOutcome.priority)
            : Number(fresh.priority);
        const nextAttempts = stageOutcome.resetAttempts === false ? Number(fresh.attempts) : 0;
        const nextMaxAttempts =
          stageOutcome.maxAttempts !== undefined && Number.isFinite(stageOutcome.maxAttempts)
            ? Math.max(1, Math.min(20, Math.round(stageOutcome.maxAttempts)))
            : Number(fresh.max_attempts);
        const nextRunAfter =
          stageOutcome.runAfterMs !== undefined && Number.isFinite(stageOutcome.runAfterMs)
            ? Math.round(stageOutcome.runAfterMs)
            : now;
        const nextRes =
          stageOutcome.result !== undefined ? stageOutcome.result : freshResult;
        const nextDone =
          stageOutcome.progressDone !== undefined
            ? Math.max(0, Math.round(stageOutcome.progressDone))
            : Number(fresh.progress_done ?? 0);
        const nextTotal =
          stageOutcome.progressTotal !== undefined
            ? Math.max(0, Math.round(stageOutcome.progressTotal))
            : Number(fresh.progress_total ?? 0);
        const nextLabel =
          stageOutcome.progressLabel !== undefined
            ? String(stageOutcome.progressLabel).slice(0, 200)
            : String(fresh.progress_label ?? "");

        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued',
                 stage = ?,
                 pool = ?,
                 priority = ?,
                 attempts = ?,
                 max_attempts = ?,
                 run_after_ms = ?,
                 checkpoint_json = ?,
                 result_json = ?,
                 progress_done = ?,
                 progress_total = ?,
                 progress_label = ?,
                 error_code = NULL,
                 error_message = NULL,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
             RETURNING *`
          )
          .get(
            stageOutcome.stage,
            nextPool,
            nextPriority,
            nextAttempts,
            nextMaxAttempts,
            nextRunAfter,
            JSON.stringify(nextCp),
            nextRes === null ? null : JSON.stringify(nextRes),
            nextDone,
            nextTotal,
            nextLabel,
            now,
            job.id,
            state.bootId
          ) as Record<string, unknown>;
        return { kind: "requeued", job: rowToJob(updated) };
      }

      // waiting_external
      const nextCp = stageOutcome.checkpoint ?? freshCheckpoint;
      if (cancelRequested) {
        return finalizeCancelled(nextCp, "cancelled_before_waiting_external");
      }
      const nextRes =
        stageOutcome.result !== undefined ? stageOutcome.result : freshResult;
      const nextDone =
        stageOutcome.progressDone !== undefined
          ? Math.max(0, Math.round(stageOutcome.progressDone))
          : Number(fresh.progress_done ?? 0);
      const nextTotal =
        stageOutcome.progressTotal !== undefined
          ? Math.max(0, Math.round(stageOutcome.progressTotal))
          : Number(fresh.progress_total ?? 0);
      const nextLabel =
        stageOutcome.progressLabel !== undefined
          ? String(stageOutcome.progressLabel).slice(0, 200)
          : String(fresh.progress_label ?? "");
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'waiting_external',
               stage = ?,
               external_ref = ?,
               next_poll_at_ms = ?,
               attempts = 0,
               checkpoint_json = ?,
               result_json = ?,
               progress_done = ?,
               progress_total = ?,
               progress_label = ?,
               error_code = NULL,
               error_message = NULL,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          stageOutcome.stage ?? String(fresh.stage),
          stageOutcome.externalRef,
          Math.round(stageOutcome.nextPollAtMs),
          JSON.stringify(nextCp),
          nextRes === null ? null : JSON.stringify(nextRes),
          nextDone,
          nextTotal,
          nextLabel,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown>;
      return { kind: "waiting_external", job: rowToJob(updated) };
    }

    // stageError path
    if (stageError instanceof PauseJobError) {
      const nextCp = stageError.checkpoint ?? freshCheckpoint;
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'paused',
               error_code = ?,
               error_message = ?,
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          stageError.code,
          sanitizeErrorMessage(stageError.message),
          JSON.stringify(nextCp),
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown>;
      return { kind: "paused", job: rowToJob(updated) };
    }

    if (stageError instanceof RetryableJobError) {
      const nextCp = stageError.checkpoint ?? freshCheckpoint;
      if (cancelRequested) {
        return finalizeCancelled(nextCp, "cancelled_on_retry");
      }
      const attempts = Number(fresh.attempts ?? 1);
      const maxAttempts = Number(fresh.max_attempts ?? 1);
      if (attempts < maxAttempts) {
        const delayMs =
          stageError.delayMs !== undefined && Number.isFinite(stageError.delayMs)
            ? Math.max(0, Math.round(stageError.delayMs))
            : 5000 * Math.pow(2, Math.max(0, attempts - 1)) +
              Math.floor(Math.random() * 1000);
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued',
                 run_after_ms = ?,
                 error_code = ?,
                 error_message = ?,
                 checkpoint_json = ?,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
             RETURNING *`
          )
          .get(
            now + delayMs,
            stageError.code,
            sanitizeErrorMessage(stageError.message),
            JSON.stringify(nextCp),
            now,
            job.id,
            state.bootId
          ) as Record<string, unknown>;
        return { kind: "retry_scheduled", job: rowToJob(updated), delayMs };
      }
      const credit = extractAndStripReservedCredit(nextCp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'failed',
               error_code = ?,
               error_message = ?,
               checkpoint_json = ?,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          stageError.code,
          sanitizeErrorMessage(stageError.message),
          JSON.stringify(credit ? credit.cleanedCheckpoint : nextCp),
          now,
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown>;
      return {
        kind: "failed",
        job: rowToJob(updated),
        refund: credit,
        reason: "retry_exhausted",
      };
    }

    const fatalCp =
      stageError instanceof FatalJobError && stageError.checkpoint
        ? stageError.checkpoint
        : freshCheckpoint;
    const errCode =
      stageError instanceof FatalJobError ? stageError.code : "UNHANDLED_ERROR";
    const errMsg = sanitizeErrorMessage(
      stageError instanceof Error ? stageError.message : String(stageError)
    );
    const credit = extractAndStripReservedCredit(fatalCp);
    const updated = db
      .prepare(
        `UPDATE jobs
         SET status = 'failed',
             error_code = ?,
             error_message = ?,
             checkpoint_json = ?,
             lease_owner = NULL,
             lease_expires_at_ms = NULL,
             finished_at_ms = ?,
             updated_at_ms = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?
         RETURNING *`
      )
      .get(
        errCode,
        errMsg,
        JSON.stringify(credit ? credit.cleanedCheckpoint : fatalCp),
        now,
        now,
        job.id,
        state.bootId
      ) as Record<string, unknown>;
    return {
      kind: "failed",
      job: rowToJob(updated),
      refund: credit,
      reason: errCode.toLowerCase(),
    };
  });

  switch (effect.kind) {
    case "completed":
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.completed",
        ok: true,
        durationMs: stageDurationMs,
        meta: { type: effect.job.type, userSlug: effect.job.userSlug },
      });
      notifyWaiters(effect.job);
      break;
    case "requeued":
      logDebug({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.stage_requeued",
        ok: true,
        durationMs: stageDurationMs,
        meta: {
          type: effect.job.type,
          nextStage: effect.job.stage,
          nextPool: effect.job.pool,
          priority: effect.job.priority,
        },
      });
      wakeScheduler();
      break;
    case "waiting_external":
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.waiting_external",
        ok: true,
        durationMs: stageDurationMs,
        meta: { type: effect.job.type, stage: effect.job.stage },
      });
      notifyWaiters(effect.job);
      break;
    case "paused":
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.paused",
        ok: false,
        durationMs: stageDurationMs,
        error: effect.job.errorMessage || undefined,
        meta: { type: effect.job.type, errorCode: effect.job.errorCode },
      });
      notifyWaiters(effect.job);
      break;
    case "retry_scheduled":
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.retry_scheduled",
        ok: false,
        durationMs: stageDurationMs,
        error: effect.job.errorMessage || undefined,
        meta: {
          type: effect.job.type,
          stage: effect.job.stage,
          attempts: effect.job.attempts,
          delayMs: effect.delayMs,
        },
      });
      if (effect.delayMs <= FALLBACK_TICK_MS) {
        const t = setTimeout(() => wakeScheduler(), Math.max(1, effect.delayMs) + 5);
        t.unref?.();
      } else {
        wakeScheduler();
      }
      break;
    case "failed":
      if (effect.refund) {
        maybeRefundReservedCreditAfterCommit({
          userId: effect.job.userId,
          userSlug: effect.job.userSlug,
          jobId: effect.job.id,
          traceId: effect.job.traceId,
          reservedCreditDate: effect.refund.reservedCreditDate,
          creditSource: effect.refund.creditSource,
          reason: effect.reason,
        });
      }
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.failed",
        ok: false,
        durationMs: stageDurationMs,
        error: effect.job.errorMessage || undefined,
        meta: { type: effect.job.type, stage: effect.job.stage, errorCode: effect.job.errorCode },
      });
      notifyWaiters(effect.job);
      break;
    case "cancelled":
      if (effect.refund) {
        maybeRefundReservedCreditAfterCommit({
          userId: effect.job.userId,
          userSlug: effect.job.userSlug,
          jobId: effect.job.id,
          traceId: effect.job.traceId,
          reservedCreditDate: effect.refund.reservedCreditDate,
          creditSource: effect.refund.creditSource,
          reason: effect.reason,
        });
      }
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.cancelled",
        ok: true,
        durationMs: stageDurationMs,
        meta: { type: effect.job.type, reason: effect.reason },
      });
      notifyWaiters(effect.job);
      break;
    case "none":
      break;
  }
}

export function recoverStaleRunningJobs(opts?: { isBoot?: boolean }): {
  requeuedCount: number;
  failedCount: number;
} {
  const isBoot = Boolean(opts?.isBoot);
  const state = getQueueState();
  const db = getJobsDb();
  const now = Date.now();

  const refunds: Array<{ job: JobRecord; refund: ExtractedCredit; reason: string }> = [];
  const failedJobs: JobRecord[] = [];
  const requeuedJobs: JobRecord[] = [];

  withImmediateTx(db, () => {
    const staleRows = (
      isBoot
        ? db
            .prepare(
              `SELECT * FROM jobs
               WHERE status = 'running'
                 AND (lease_owner IS NULL OR lease_owner != ? OR lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)`
            )
            .all(state.bootId, now)
        : db
            .prepare(
              `SELECT * FROM jobs
               WHERE status = 'running'
                 AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?)`
            )
            .all(now)
    ) as Record<string, unknown>[];

    for (const r of staleRows) {
      const id = String(r.id);
      const payload = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
      const cp = safeJsonParse<Record<string, unknown>>(r.checkpoint_json, {});
      const missingSpools = findMissingSpoolPaths(payload, cp);

      if (missingSpools.length > 0) {
        const credit = extractAndStripReservedCredit(cp);
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'failed',
                 error_code = 'SPOOL_MISSING',
                 error_message = ?,
                 checkpoint_json = ?,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 finished_at_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running'
             RETURNING *`
          )
          .get(
            `Spool file missing after restart (${missingSpools[0]})`,
            JSON.stringify(credit ? credit.cleanedCheckpoint : cp),
            now,
            now,
            id
          ) as Record<string, unknown> | undefined;
        if (updated) {
          const job = rowToJob(updated);
          failedJobs.push(job);
          if (credit) refunds.push({ job, refund: credit, reason: "recovery_spool_missing" });
        }
        continue;
      }

      if (Number(r.attempts ?? 0) < Number(r.max_attempts ?? 1)) {
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued',
                 run_after_ms = ?,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running'
             RETURNING *`
          )
          .get(now, now, id) as Record<string, unknown> | undefined;
        if (updated) {
          requeuedJobs.push(rowToJob(updated));
        }
      } else {
        const credit = extractAndStripReservedCredit(cp);
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'failed',
                 error_code = 'LEASE_EXPIRED',
                 error_message = 'Job lease expired after worker interruption.',
                 checkpoint_json = ?,
                 lease_owner = NULL,
                 lease_expires_at_ms = NULL,
                 finished_at_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'running'
             RETURNING *`
          )
          .get(
            JSON.stringify(credit ? credit.cleanedCheckpoint : cp),
            now,
            now,
            id
          ) as Record<string, unknown> | undefined;
        if (updated) {
          const job = rowToJob(updated);
          failedJobs.push(job);
          if (credit) refunds.push({ job, refund: credit, reason: "recovery_lease_expired" });
        }
      }
    }
  });

  for (const item of refunds) {
    maybeRefundReservedCreditAfterCommit({
      userId: item.job.userId,
      userSlug: item.job.userSlug,
      jobId: item.job.id,
      traceId: item.job.traceId,
      reservedCreditDate: item.refund.reservedCreditDate,
      creditSource: item.refund.creditSource,
      reason: item.reason,
    });
  }
  for (const job of failedJobs) {
    cleanupSpoolDir(job.id, "jobs");
    cleanupSpoolDir(job.id, "uploads");
    logWarn({
      traceId: job.traceId,
      jobId: job.id,
      category: "jobs",
      event: "job.recovered_failed",
      ok: false,
      error: job.errorMessage || undefined,
      meta: { errorCode: job.errorCode, isBoot },
    });
    notifyWaiters(job);
  }
  for (const job of requeuedJobs) {
    logInfo({
      traceId: job.traceId,
      jobId: job.id,
      category: "jobs",
      event: "job.recovered_requeued",
      ok: true,
      meta: { stage: job.stage, pool: job.pool, attempts: job.attempts, isBoot },
    });
  }
  if (requeuedJobs.length > 0) {
    wakeScheduler();
  }

  return {
    requeuedCount: requeuedJobs.length,
    failedCount: failedJobs.length,
  };
}

export function pruneTerminalJobsAndSpools(): {
  prunedRows: number;
  prunedSpoolDirs: number;
} {
  const db = getJobsDb();
  const retentionDays = Math.max(1, loadGlobalConfig().queue.retentionDays || 7);
  const now = Date.now();
  const cutoffMs = now - retentionDays * 24 * 60 * 60 * 1000;

  let prunedRows = 0;
  const activeIds = new Set<string>();

  withImmediateTx(db, () => {
    const delRes = db
      .prepare(
        `WITH ranked AS (
           SELECT
             id,
             COALESCE(finished_at_ms, updated_at_ms) AS term_ms,
             ROW_NUMBER() OVER (
               PARTITION BY user_slug, type
               ORDER BY created_at_ms DESC, id DESC
             ) AS rn
           FROM jobs
           WHERE status IN ('completed', 'failed', 'cancelled')
         )
         DELETE FROM jobs
         WHERE id IN (
           SELECT id FROM ranked
           WHERE rn > 20 AND term_ms < ?
         )`
      )
      .run(cutoffMs);
    prunedRows = Number(delRes.changes || 0);

    const activeRows = db
      .prepare(
        `SELECT id FROM jobs WHERE status IN ('queued', 'running', 'waiting_external', 'paused')`
      )
      .all() as Array<{ id: string }>;
    for (const r of activeRows) {
      activeIds.add(String(r.id));
    }
  });

  let prunedSpoolDirs = 0;
  for (const root of [getJobSpoolRootDir(), getUploadSpoolRootDir()]) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (activeIds.has(entry.name)) continue;
      const full = path.join(root, entry.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs >= ORPHAN_SPOOL_AGE_MS) {
          fs.rmSync(full, { recursive: true, force: true });
          prunedSpoolDirs += 1;
        }
      } catch {
        // ignore stat/rm failure
      }
    }
  }

  if (prunedRows > 0 || prunedSpoolDirs > 0) {
    logInfo({
      category: "jobs",
      event: "job.retention_pruned",
      ok: true,
      meta: { prunedRows, prunedSpoolDirs, retentionDays },
    });
  }

  return { prunedRows, prunedSpoolDirs };
}

function resolveExternalJobUser(job: JobRecord): AuthUser | null {
  if (isMultiUserInitialized()) {
    const dbUser = getUserById(job.userId);
    if (!dbUser || dbUser.status !== "active" || dbUser.slug !== job.userSlug) {
      return null;
    }
    return dbUser;
  }
  const activeTenant = getCurrentTenant();
  if (
    activeTenant &&
    activeTenant.id === job.userId &&
    activeTenant.slug === job.userSlug &&
    activeTenant.status === "active"
  ) {
    return activeTenant;
  }
  return null;
}

async function reconcileSingleExternalJobRecord(
  initialJob: JobRecord,
  reconciler: ExternalJobReconciler,
  nowMs = Date.now()
): Promise<JobRecord | null> {
  const db = getJobsDb();
  const state = getQueueState();

  const user = resolveExternalJobUser(initialJob);
  if (!user) {
    let cancelledJob: JobRecord | null = null;
    let refund: ExtractedCredit | null = null;
    withImmediateTx(db, () => {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(initialJob.id) as
        | Record<string, unknown>
        | undefined;
      if (!fresh || fresh.status !== "waiting_external") return;
      const cp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
      refund = extractAndStripReservedCredit(cp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested = 1,
               error_code = 'USER_INACTIVE',
               error_message = 'Tenant account is disabled or deleted.',
               checkpoint_json = ?,
               next_poll_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          JSON.stringify(refund ? refund.cleanedCheckpoint : cp),
          nowMs,
          nowMs,
          initialJob.id
        ) as Record<string, unknown> | undefined;
      if (updated) cancelledJob = rowToJob(updated);
    });

    if (cancelledJob) {
      const cj = cancelledJob as JobRecord;
      if (refund) {
        const rf = refund as ExtractedCredit;
        maybeRefundReservedCreditAfterCommit({
          userId: cj.userId,
          userSlug: cj.userSlug,
          jobId: cj.id,
          traceId: cj.traceId,
          reservedCreditDate: rf.reservedCreditDate,
          creditSource: rf.creditSource,
          reason: "user_inactive",
        });
      }
      cleanupSpoolDir(cj.id, "jobs");
      cleanupSpoolDir(cj.id, "uploads");
      logWarn({
        traceId: cj.traceId,
        jobId: cj.id,
        category: "jobs",
        event: "job.external_cancelled_inactive_user",
        ok: false,
        meta: { userSlug: cj.userSlug },
      });
      notifyWaiters(cj);
    }
    return cancelledJob;
  }

  if (initialJob.cancelRequested) {
    let cancelledJob: JobRecord | null = null;
    let refund: ExtractedCredit | null = null;
    withImmediateTx(db, () => {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(initialJob.id) as
        | Record<string, unknown>
        | undefined;
      if (!fresh || fresh.status !== "waiting_external") return;
      const cp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
      refund = extractAndStripReservedCredit(cp);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested = 1,
               error_code = 'CANCELLED',
               error_message = COALESCE(error_message, 'Cancelled by user'),
               checkpoint_json = ?,
               next_poll_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          JSON.stringify(refund ? refund.cleanedCheckpoint : cp),
          nowMs,
          nowMs,
          initialJob.id
        ) as Record<string, unknown> | undefined;
      if (updated) cancelledJob = rowToJob(updated);
    });
    if (cancelledJob) {
      const cj = cancelledJob as JobRecord;
      if (refund) {
        const rf = refund as ExtractedCredit;
        maybeRefundReservedCreditAfterCommit({
          userId: cj.userId,
          userSlug: cj.userSlug,
          jobId: cj.id,
          traceId: cj.traceId,
          reservedCreditDate: rf.reservedCreditDate,
          creditSource: rf.creditSource,
          reason: "cancelled_before_external_reconcile",
        });
      }
      cleanupSpoolDir(cj.id, "jobs");
      cleanupSpoolDir(cj.id, "uploads");
      notifyWaiters(cj);
    }
    return cancelledJob;
  }

  const ctx: ExternalJobReconcilerContext = {
    job: structuredClone(initialJob),
    user,
    spoolDir: getJobSpoolDir(initialJob.id),
    isCancelRequested: () => {
      try {
        const r = db.prepare("SELECT cancel_requested FROM jobs WHERE id = ?").get(initialJob.id) as
          | { cancel_requested?: number }
          | undefined;
        return Boolean(r?.cancel_requested) || state.shuttingDown;
      } catch {
        return state.shuttingDown;
      }
    },
  };

  let reconcilerOutcome: ExternalJobReconcilerOutcome | null = null;
  let reconcilerError: unknown = null;
  try {
    reconcilerOutcome = await runWithTenant(user, () => reconciler(ctx));
  } catch (err) {
    reconcilerError = err;
  }

  const commitNow = Math.max(nowMs, Date.now());
  type ExternalCommitEffect =
    | { kind: "noop" }
    | { kind: "waiting_external"; job: JobRecord }
    | { kind: "requeued"; job: JobRecord }
    | { kind: "completed"; job: JobRecord }
    | { kind: "paused"; job: JobRecord }
    | { kind: "failed"; job: JobRecord; refund: ExtractedCredit | null; reason: string }
    | { kind: "cancelled"; job: JobRecord; refund: ExtractedCredit | null; reason: string }
    | { kind: "transient_error"; job: JobRecord; errorMessage: string };

  const effect: ExternalCommitEffect = withImmediateTx(db, () => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(initialJob.id) as
      | Record<string, unknown>
      | undefined;
    if (!fresh || fresh.status !== "waiting_external") {
      return { kind: "noop" };
    }
    const freshCp = safeJsonParse<Record<string, unknown>>(fresh.checkpoint_json, {});
    const freshResult =
      fresh.result_json === null || fresh.result_json === undefined
        ? null
        : safeJsonParse<Record<string, unknown> | null>(fresh.result_json, null);
    const cancelRequested = Boolean(fresh.cancel_requested);

    const finalizeCancelled = (
      baseCp: Record<string, unknown>,
      reason: string,
      opts?: { errorCode?: string; errorMessage?: string; result?: Record<string, unknown> | null }
    ): ExternalCommitEffect => {
      const credit = extractAndStripReservedCredit(baseCp);
      const nextCp = credit ? credit.cleanedCheckpoint : baseCp;
      const nextRes = opts?.result !== undefined ? opts.result : freshResult;
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'cancelled',
               cancel_requested = 1,
               error_code = ?,
               error_message = ?,
               checkpoint_json = ?,
               result_json = ?,
               next_poll_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          opts?.errorCode || "CANCELLED",
          sanitizeErrorMessage(opts?.errorMessage || "Cancelled by user"),
          JSON.stringify(nextCp),
          nextRes === null ? null : JSON.stringify(nextRes),
          commitNow,
          commitNow,
          initialJob.id
        ) as Record<string, unknown>;
      return { kind: "cancelled", job: rowToJob(updated), refund: credit, reason };
    };

    if (reconcilerOutcome) {
      if (reconcilerOutcome.outcome === "cancelled") {
        return finalizeCancelled(
          reconcilerOutcome.checkpoint ?? freshCp,
          "reconciler_cancelled",
          {
            errorCode: reconcilerOutcome.errorCode,
            errorMessage: reconcilerOutcome.errorMessage,
            result: reconcilerOutcome.result,
          }
        );
      }

      if (cancelRequested && reconcilerOutcome.outcome !== "completed") {
        return finalizeCancelled(
          reconcilerOutcome.checkpoint ?? freshCp,
          "cancelled_during_external_reconcile"
        );
      }

      const nextCp = reconcilerOutcome.checkpoint ?? freshCp;
      const nextRes =
        reconcilerOutcome.result !== undefined ? reconcilerOutcome.result : freshResult;
      const nextDone =
        reconcilerOutcome.progressDone !== undefined
          ? Math.max(0, Math.round(reconcilerOutcome.progressDone))
          : Number(fresh.progress_done ?? 0);
      const nextTotal =
        reconcilerOutcome.progressTotal !== undefined
          ? Math.max(0, Math.round(reconcilerOutcome.progressTotal))
          : Number(fresh.progress_total ?? 0);
      const nextLabel =
        reconcilerOutcome.progressLabel !== undefined
          ? String(reconcilerOutcome.progressLabel).slice(0, 200)
          : String(fresh.progress_label ?? "");

      if (reconcilerOutcome.outcome === "completed") {
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'completed',
                 checkpoint_json = ?,
                 result_json = ?,
                 progress_done = ?,
                 progress_total = ?,
                 progress_label = ?,
                 error_code = NULL,
                 error_message = NULL,
                 next_poll_at_ms = NULL,
                 finished_at_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'waiting_external'
             RETURNING *`
          )
          .get(
            JSON.stringify(nextCp),
            nextRes === null ? null : JSON.stringify(nextRes),
            nextDone,
            nextTotal,
            nextLabel,
            commitNow,
            commitNow,
            initialJob.id
          ) as Record<string, unknown>;
        return { kind: "completed", job: rowToJob(updated) };
      }

      if (reconcilerOutcome.outcome === "requeue") {
        const nextPool = reconcilerOutcome.pool ?? (String(fresh.pool) as JobPoolName);
        if (!isValidPool(nextPool)) {
          throw new Error(`Invalid target pool '${nextPool}' from external reconciler`);
        }
        const stageChanged = reconcilerOutcome.stage !== String(fresh.stage);
        const nextAttempts =
          reconcilerOutcome.resetAttempts === false
            ? Number(fresh.attempts)
            : stageChanged || reconcilerOutcome.resetAttempts === true
              ? 0
              : Number(fresh.attempts);
        const nextPriority =
          reconcilerOutcome.priority !== undefined && Number.isFinite(reconcilerOutcome.priority)
            ? Math.round(reconcilerOutcome.priority)
            : Number(fresh.priority);
        const nextMaxAttempts =
          reconcilerOutcome.maxAttempts !== undefined &&
          Number.isFinite(reconcilerOutcome.maxAttempts)
            ? Math.max(1, Math.min(20, Math.round(reconcilerOutcome.maxAttempts)))
            : Number(fresh.max_attempts);
        const nextRunAfter =
          reconcilerOutcome.runAfterMs !== undefined && Number.isFinite(reconcilerOutcome.runAfterMs)
            ? Math.round(reconcilerOutcome.runAfterMs)
            : commitNow;
        const nextExternalRef =
          reconcilerOutcome.externalRef !== undefined
            ? reconcilerOutcome.externalRef
            : fresh.external_ref === null
              ? null
              : String(fresh.external_ref);

        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued',
                 stage = ?,
                 pool = ?,
                 priority = ?,
                 attempts = ?,
                 max_attempts = ?,
                 run_after_ms = ?,
                 external_ref = ?,
                 next_poll_at_ms = NULL,
                 checkpoint_json = ?,
                 result_json = ?,
                 progress_done = ?,
                 progress_total = ?,
                 progress_label = ?,
                 error_code = NULL,
                 error_message = NULL,
                 updated_at_ms = ?
             WHERE id = ? AND status = 'waiting_external'
             RETURNING *`
          )
          .get(
            reconcilerOutcome.stage,
            nextPool,
            nextPriority,
            nextAttempts,
            nextMaxAttempts,
            nextRunAfter,
            nextExternalRef,
            JSON.stringify(nextCp),
            nextRes === null ? null : JSON.stringify(nextRes),
            nextDone,
            nextTotal,
            nextLabel,
            commitNow,
            initialJob.id
          ) as Record<string, unknown>;
        return { kind: "requeued", job: rowToJob(updated) };
      }

      // staying waiting_external
      const nextExternalRef =
        reconcilerOutcome.externalRef !== undefined
          ? reconcilerOutcome.externalRef
          : fresh.external_ref === null
            ? null
            : String(fresh.external_ref);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET stage = ?,
               external_ref = ?,
               next_poll_at_ms = ?,
               checkpoint_json = ?,
               result_json = ?,
               progress_done = ?,
               progress_total = ?,
               progress_label = ?,
               error_code = NULL,
               error_message = NULL,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          reconcilerOutcome.stage ?? String(fresh.stage),
          nextExternalRef,
          Math.max(commitNow, Math.round(reconcilerOutcome.nextPollAtMs)),
          JSON.stringify(nextCp),
          nextRes === null ? null : JSON.stringify(nextRes),
          nextDone,
          nextTotal,
          nextLabel,
          commitNow,
          initialJob.id
        ) as Record<string, unknown>;
      return { kind: "waiting_external", job: rowToJob(updated) };
    }

    // Reconciler threw an error
    if (reconcilerError instanceof PauseJobError) {
      const nextCp = reconcilerError.checkpoint ?? freshCp;
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'paused',
               error_code = ?,
               error_message = ?,
               checkpoint_json = ?,
               next_poll_at_ms = NULL,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          reconcilerError.code,
          sanitizeErrorMessage(reconcilerError.message),
          JSON.stringify(nextCp),
          commitNow,
          initialJob.id
        ) as Record<string, unknown>;
      return { kind: "paused", job: rowToJob(updated) };
    }

    if (reconcilerError instanceof FatalJobError) {
      const rawCp = reconcilerError.checkpoint ?? freshCp;
      const credit = extractAndStripReservedCredit(rawCp);
      const nextCp = credit ? credit.cleanedCheckpoint : rawCp;
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'failed',
               error_code = ?,
               error_message = ?,
               checkpoint_json = ?,
               next_poll_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          reconcilerError.code,
          sanitizeErrorMessage(reconcilerError.message),
          JSON.stringify(nextCp),
          commitNow,
          commitNow,
          initialJob.id
        ) as Record<string, unknown>;
      return {
        kind: "failed",
        job: rowToJob(updated),
        refund: credit,
        reason: reconcilerError.code,
      };
    }

    const errMsg = sanitizeErrorMessage(
      reconcilerError instanceof Error ? reconcilerError.message : String(reconcilerError || "External poll error")
    );
    const updated = db
      .prepare(
        `UPDATE jobs
         SET next_poll_at_ms = ?,
             error_message = ?,
             updated_at_ms = ?
         WHERE id = ? AND status = 'waiting_external'
         RETURNING *`
      )
      .get(commitNow + EXTERNAL_SWEEP_INTERVAL_MS, errMsg, commitNow, initialJob.id) as Record<
      string,
      unknown
    >;
    return { kind: "transient_error", job: rowToJob(updated), errorMessage: errMsg };
  });

  switch (effect.kind) {
    case "noop":
      return null;
    case "waiting_external":
      return effect.job;
    case "requeued":
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_requeued",
        ok: true,
        meta: { type: effect.job.type, nextStage: effect.job.stage, nextPool: effect.job.pool },
      });
      wakeScheduler();
      return effect.job;
    case "completed":
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_completed",
        ok: true,
        meta: { type: effect.job.type },
      });
      notifyWaiters(effect.job);
      return effect.job;
    case "paused":
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_paused",
        ok: false,
        error: effect.job.errorMessage || undefined,
      });
      notifyWaiters(effect.job);
      return effect.job;
    case "failed":
      if (effect.refund) {
        maybeRefundReservedCreditAfterCommit({
          userId: effect.job.userId,
          userSlug: effect.job.userSlug,
          jobId: effect.job.id,
          traceId: effect.job.traceId,
          reservedCreditDate: effect.refund.reservedCreditDate,
          creditSource: effect.refund.creditSource,
          reason: effect.reason,
        });
      }
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_failed",
        ok: false,
        error: effect.job.errorMessage || undefined,
      });
      notifyWaiters(effect.job);
      return effect.job;
    case "cancelled":
      if (effect.refund) {
        maybeRefundReservedCreditAfterCommit({
          userId: effect.job.userId,
          userSlug: effect.job.userSlug,
          jobId: effect.job.id,
          traceId: effect.job.traceId,
          reservedCreditDate: effect.refund.reservedCreditDate,
          creditSource: effect.refund.creditSource,
          reason: effect.reason,
        });
      }
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      logInfo({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_cancelled",
        ok: true,
        meta: { reason: effect.reason },
      });
      notifyWaiters(effect.job);
      return effect.job;
    case "transient_error":
      logWarn({
        traceId: effect.job.traceId,
        jobId: effect.job.id,
        category: "jobs",
        event: "job.external_poll_error",
        ok: false,
        error: effect.errorMessage,
        meta: { type: effect.job.type },
      });
      return effect.job;
  }
}

export async function reconcileExternalJobById(
  jobId: string,
  nowMs = Date.now()
): Promise<JobRecord | null> {
  if (!JOB_ID_RE.test(jobId)) return null;
  const state = getQueueState();
  const inFlightExisting = state.reconciling.get(jobId);
  if (inFlightExisting) {
    await inFlightExisting;
    return getJob(jobId);
  }
  const job = getJob(jobId);
  if (!job || job.status !== "waiting_external") {
    return job;
  }
  const reconciler = state.reconcilers.get(job.type);
  if (!reconciler) {
    return job;
  }

  let updatedJob: JobRecord | null = null;
  const promise = (async () => {
    updatedJob = await reconcileSingleExternalJobRecord(job, reconciler, nowMs);
  })().finally(() => {
    state.reconciling.delete(jobId);
  });
  state.reconciling.set(jobId, promise);
  await promise;
  return updatedJob ?? getJob(jobId);
}

export async function reconcileDueExternalJobsOnce(nowMs = Date.now()): Promise<number> {
  const state = getQueueState();
  if (state.shuttingDown) return 0;
  const db = getJobsDb();
  const rows = db
    .prepare(
      `SELECT * FROM jobs
       WHERE status = 'waiting_external'
         AND next_poll_at_ms IS NOT NULL
         AND next_poll_at_ms <= ?
       ORDER BY next_poll_at_ms ASC, created_at_ms ASC
       LIMIT 20`
    )
    .all(nowMs) as Record<string, unknown>[];

  let processed = 0;
  for (const r of rows) {
    if (state.shuttingDown) break;
    const job = rowToJob(r);
    if (state.reconciling.has(job.id)) continue;
    const reconciler = state.reconcilers.get(job.type);
    if (!reconciler) continue;
    processed += 1;
    const p = reconcileSingleExternalJobRecord(job, reconciler, nowMs).finally(() => {
      state.reconciling.delete(job.id);
    });
    state.reconciling.set(job.id, p.then(() => undefined));
    await p;
  }
  return processed;
}

export function mutateExternalJobRecord(
  jobId: string,
  allowedStatuses: readonly JobStatus[],
  mutator: (job: JobRecord) => {
    status?: "stay" | "completed" | "failed";
    errorCode?: string | null;
    errorMessage?: string | null;
    checkpoint?: Record<string, unknown>;
    result?: Record<string, unknown> | null;
    progressDone?: number;
    progressTotal?: number;
    progressLabel?: string;
  } | null
): JobRecord | null {
  if (!JOB_ID_RE.test(jobId) || allowedStatuses.length === 0) return null;
  const db = getJobsDb();
  const allowedSet = new Set(allowedStatuses);
  let terminalJob: JobRecord | null = null;
  let updatedJob: JobRecord | null = null;

  withImmediateTx(db, () => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!fresh) return;
    const current = rowToJob(fresh);
    if (!allowedSet.has(current.status)) return;
    const delta = mutator(current);
    if (!delta) {
      updatedJob = current;
      return;
    }

    const now = Date.now();
    const nextCp = delta.checkpoint ?? current.checkpoint;
    const nextRes = delta.result !== undefined ? delta.result : current.result;
    const nextDone =
      delta.progressDone !== undefined
        ? Math.max(0, Math.round(delta.progressDone))
        : current.progressDone;
    const nextTotal =
      delta.progressTotal !== undefined
        ? Math.max(0, Math.round(delta.progressTotal))
        : current.progressTotal;
    const nextLabel =
      delta.progressLabel !== undefined
        ? String(delta.progressLabel).slice(0, 200)
        : current.progressLabel;

    if (delta.status === "completed") {
      const row = db
        .prepare(
          `UPDATE jobs
           SET status = 'completed',
               checkpoint_json = ?,
               result_json = ?,
               progress_done = ?,
               progress_total = ?,
               progress_label = ?,
               error_code = NULL,
               error_message = NULL,
               next_poll_at_ms = NULL,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ?
           RETURNING *`
        )
        .get(
          JSON.stringify(nextCp),
          nextRes === null ? null : JSON.stringify(nextRes),
          nextDone,
          nextTotal,
          nextLabel,
          now,
          now,
          jobId
        ) as Record<string, unknown>;
      updatedJob = rowToJob(row);
      terminalJob = updatedJob;
      return;
    }

    if (delta.status === "failed") {
      const row = db
        .prepare(
          `UPDATE jobs
           SET status = 'failed',
               checkpoint_json = ?,
               result_json = ?,
               progress_done = ?,
               progress_total = ?,
               progress_label = ?,
               error_code = ?,
               error_message = ?,
               next_poll_at_ms = NULL,
               lease_owner = NULL,
               lease_expires_at_ms = NULL,
               finished_at_ms = ?,
               updated_at_ms = ?
           WHERE id = ?
           RETURNING *`
        )
        .get(
          JSON.stringify(nextCp),
          nextRes === null ? null : JSON.stringify(nextRes),
          nextDone,
          nextTotal,
          nextLabel,
          delta.errorCode ?? "FAILED",
          delta.errorMessage ? sanitizeErrorMessage(delta.errorMessage) : null,
          now,
          now,
          jobId
        ) as Record<string, unknown>;
      updatedJob = rowToJob(row);
      terminalJob = updatedJob;
      return;
    }

    const row = db
      .prepare(
        `UPDATE jobs
         SET checkpoint_json = ?,
             result_json = ?,
             progress_done = ?,
             progress_total = ?,
             progress_label = ?,
             updated_at_ms = ?
         WHERE id = ?
         RETURNING *`
      )
      .get(
        JSON.stringify(nextCp),
        nextRes === null ? null : JSON.stringify(nextRes),
        nextDone,
        nextTotal,
        nextLabel,
        now,
        jobId
      ) as Record<string, unknown>;
    updatedJob = rowToJob(row);
  });

  if (terminalJob) {
    const tj = terminalJob as JobRecord;
    cleanupSpoolDir(tj.id, "jobs");
    cleanupSpoolDir(tj.id, "uploads");
    notifyWaiters(tj);
  }
  return updatedJob;
}

export function importLegacyJobRecord(spec: {
  id: string;
  user: Pick<AuthUser, "id" | "slug">;
  type: string;
  pool: JobPoolName;
  stage: string;
  status: JobStatus;
  priority?: number;
  idempotencyKey?: string | null;
  externalRef?: string | null;
  nextPollAtMs?: number | null;
  payload?: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  progressDone?: number;
  progressTotal?: number;
  progressLabel?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  traceId?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  finishedAtMs?: number | null;
}): JobRecord {
  const cleanId = JOB_ID_RE.test(spec.id) ? spec.id : generateJobId();
  const cleanSlug = validateUserSlug(spec.user.slug);
  const db = getJobsDb();
  const isActive = ACTIVE_STATUSES.includes(spec.status);
  const cleanIdem = isActive && spec.idempotencyKey ? spec.idempotencyKey : null;

  const inserted = withImmediateTx(db, () => {
    const existing = db.prepare("SELECT * FROM jobs WHERE id = ?").get(cleanId) as
      | Record<string, unknown>
      | undefined;
    if (existing) return rowToJob(existing);

    const row = db
      .prepare(
        `INSERT OR IGNORE INTO jobs (
          id, user_id, user_slug, type, pool, stage, priority, status,
          idempotency_key, payload_json, checkpoint_json, result_json,
          progress_done, progress_total, progress_label,
          attempts, max_attempts, run_after_ms,
          lease_owner, lease_expires_at_ms, external_ref, next_poll_at_ms,
          cancel_requested, error_code, error_message, trace_id,
          created_at_ms, updated_at_ms, started_at_ms, finished_at_ms
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          0, 1, ?,
          NULL, NULL, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        RETURNING *`
      )
      .get(
        cleanId,
        spec.user.id,
        cleanSlug,
        spec.type,
        spec.pool,
        spec.stage,
        Math.round(spec.priority ?? 50),
        spec.status,
        cleanIdem,
        JSON.stringify(spec.payload || {}),
        JSON.stringify(spec.checkpoint || {}),
        spec.result ? JSON.stringify(spec.result) : null,
        Math.max(0, Math.round(spec.progressDone ?? 0)),
        Math.max(0, Math.round(spec.progressTotal ?? 0)),
        String(spec.progressLabel ?? "").slice(0, 200),
        Math.round(spec.createdAtMs),
        spec.externalRef ?? null,
        spec.nextPollAtMs ?? null,
        spec.status === "cancelled" ? 1 : 0,
        spec.errorCode ?? null,
        spec.errorMessage ? sanitizeErrorMessage(spec.errorMessage) : null,
        sanitizeTraceId(spec.traceId) || null,
        Math.round(spec.createdAtMs),
        Math.round(spec.updatedAtMs),
        Math.round(spec.createdAtMs),
        spec.finishedAtMs ?? null
      ) as Record<string, unknown> | undefined;

    if (row) return rowToJob(row);
    const reread = db.prepare("SELECT * FROM jobs WHERE id = ?").get(cleanId) as Record<
      string,
      unknown
    >;
    return rowToJob(reread);
  });

  return inserted;
}

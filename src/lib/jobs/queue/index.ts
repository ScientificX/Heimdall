import { loadGlobalConfig, validateUserSlug } from "../../core/config";
import { logInfo, sanitizeTraceId } from "../../observability/logger";
import { isJobSettled } from "../../../shared/job-status";
import { getJob, getJobsDb, withImmediateTx } from "./db";
import { JobQueueBackpressureError, JobWaitTimeoutError } from "./errors";
import { ensureJobSchedulerStarted, wakeScheduler } from "./ticker";
import { JOB_ID_RE } from "./spool";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  type EnqueueJobSpec,
  generateJobId,
  getQueueState,
  isValidPool,
  JOB_POOLS,
  rowToJob,
  type WaiterEntry,
} from "./state";
import type {
  JobPoolStats,
  JobRecord,
  JobStatus,
  TenantJobPoolSummary,
} from "../../../types";

/**
 * @module lib/jobs/queue
 *
 * OWNS:
 *   Public durable job queue facade: `enqueueJob`, `waitForJob`,
 *   `enqueueAndWait`, query helpers (`findLatestJobByIdempotencyKey`,
 *   `listJobs`, `getPoolStats`), and re-exports of the split queue engine.
 *
 * COLLABORATORS:
 *   - Upstream: `./state`, `./db`, `./credit-settlement`, `./recovery-and-prune`, `./external-reconciler`, `./worker-loop`, `./ticker`, `./errors`, `./spool`
 *   - Siblings: consumed across `src/app/api/**`, `src/lib/**`, `tests/**`, and `scripts/verify/job-queue.mjs`
 *
 * INVARIANTS & TRAPS:
 *   - Relative imports only — standalone Node verify scripts compile without `@/` aliases.
 *   - `enqueueJob()` checks tenant cap, import cap, and global depth inside synchronous `BEGIN IMMEDIATE` alongside active-only idempotency dedupe.
 *
 * TRIAGE SWITCHBOARD (When X breaks in jobs.db -> open Y):
 *   - Missing credit refund / stuck `refund_state` -> `./credit-settlement.ts`
 *   - Stuck `waiting_external` Antigravity bake -> `./external-reconciler.ts`
 *   - Crash lease recovery / resume / cancel / TTL prune -> `./recovery-and-prune.ts`
 *   - Pool claim / fairness / stage execution loop -> `./worker-loop.ts`
 *   - Background 1s/5s/10m timer & SIGTERM shutdown -> `./ticker.ts`
 *   - Singleton state / waiter registry / handler maps -> `./state.ts`
 *   - `jobs.db` WAL schema / indexes / `closeJobQueue()` -> `./db.ts`
 *   - Spool path safety / byte budgets -> `./spool.ts`
 */

export {
  RetryableJobError,
  PauseJobError,
  FatalJobError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  JobConflictError,
} from "./errors";
export {
  JOB_ID_RE,
  getJobSpoolDir,
  getUploadSpoolDir,
  toSpoolRelPath,
  resolveSpoolRelPath,
  getSpoolUsageBytes,
  assertSpoolBudget,
  cleanupSpoolDir,
  findMissingSpoolPaths,
} from "./spool";
export {
  JOB_POOLS,
  setDefaultJobHandlerRegistrar,
  generateJobId,
  toPublicJobSummary,
  registerJobHandler,
  unregisterJobHandler,
  hasJobHandler,
  registerExternalJobReconciler,
  unregisterExternalJobReconciler,
  hasExternalJobReconciler,
  type JobStageOutcome,
  type JobHandlerContext,
  type JobHandler,
  type EnqueueJobSpec,
  type ExternalJobReconcilerOutcome,
  type ExternalJobReconcilerContext,
  type ExternalJobReconciler,
} from "./state";
export { getJobsDbPath, getJobsDb, getJob, closeJobQueue } from "./db";
export {
  settleJobCredit,
  settlePendingRefundsOnce,
  reconcileOrphanedReservedCreditsOnce,
  getJobReservationKey,
  reserveJobRenderCredit,
  confirmJobRenderCredit,
  releaseJobRenderCredit,
} from "./credit-settlement";
export {
  resumeJob,
  retryJob,
  cancelJob,
  recoverStaleRunningJobs,
  pruneTerminalJobsAndSpools,
} from "./recovery-and-prune";
export {
  reconcileExternalJobById,
  reconcileDueExternalJobsOnce,
  mutateExternalJobRecord,
  importLegacyJobRecord,
} from "./external-reconciler";
export { claimNextJobForPool } from "./worker-loop";
export {
  ensureJobSchedulerStarted,
  wakeScheduler,
  shutdownJobScheduler,
} from "./ticker";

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
  const isReady = (job: JobRecord) =>
    isJobSettled(job) ||
    job.status === "paused" ||
    (Boolean(opts?.stopOnWaitingExternal) && job.status === "waiting_external");

  const current = getJob(jobId);
  if (!current) return Promise.reject(new Error(`Job '${jobId}' not found`));
  if (isReady(current)) return Promise.resolve(current);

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

    const entry: WaiterEntry = {
      cb: (finishedJob) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(finishedJob);
      },
      stopOnWaitingExternal: Boolean(opts?.stopOnWaitingExternal),
    };

    set.add(entry);

    const recheck = getJob(jobId);
    if (recheck && isReady(recheck)) {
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
  includeRefundPending?: boolean;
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
    where.push(
      opts.includeRefundPending
        ? `(status IN (${placeholders}) OR refund_state = 'pending')`
        : `status IN (${placeholders})`
    );
    params.push(...opts.statuses);
  } else if (opts?.includeRefundPending) {
    where.push("refund_state = 'pending'");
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
    if (bucket) bucket[r.status] = Number(r.cnt || 0);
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

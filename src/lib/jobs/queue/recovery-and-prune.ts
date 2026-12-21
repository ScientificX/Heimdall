import fs from "node:fs";
import path from "node:path";
import { pruneResolvedRenderCredits } from "../../core/auth";
import {
  getJobSpoolRootDir,
  getUploadSpoolRootDir,
  loadGlobalConfig,
  validateUserSlug,
} from "../../core/config";
import { logInfo, logWarn } from "../../observability/logger";
import { jobRowNeedsSettlement, settleJobCredit, writeTerminalJob } from "./credit-settlement";
import { getJob, getJobsDb, withImmediateTx } from "./db";
import { JobConflictError } from "./errors";
import { cleanupSpoolDir, findMissingSpoolPaths, JOB_ID_RE } from "./spool";
import {
  getQueueState,
  isValidPool,
  notifyWaiters,
  ORPHAN_SPOOL_AGE_MS,
  requestSchedulerEnsureAndWake,
  requestSchedulerWake,
  rowToJob,
  safeJsonParse,
  TERMINAL_STATUSES,
} from "./state";
import type { JobPoolName, JobRecord, JobStatus } from "../../../types";

/**
 * @module lib/jobs/queue/recovery-and-prune
 *
 * OWNS:
 *   Manual/cooperative control transitions (`resumeJob`, `retryJob`, `cancelJob`),
 *   crash/boot lease recovery (`recoverStaleRunningJobs`), and TTL row/spool
 *   pruning (`pruneTerminalJobsAndSpools`).
 *
 * COLLABORATORS:
 *   - Upstream: `./db`, `./state`, `./credit-settlement`, `./spool`, `./errors`, `../core/auth`
 *   - Siblings: triggers wakeups through `requestSchedulerWake()` / `requestSchedulerEnsureAndWake()` (zero cycle into `./worker-loop`)
 *
 * INVARIANTS & TRAPS:
 *   - `requeuePausedOrFailedJob()` refuses to resume/retry while `refund_state === 'pending'`.
 *   - `pruneTerminalJobsAndSpools()` retains the newest 20 rows per `(user_slug, type)` and skips `refund_state = 'pending'`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Stuck `running` job after process crash -> `recoverStaleRunningJobs({ isBoot: true })`
 *   - Resume/retry returns 409 conflict -> pending credit refund or duplicate active `idempotency_key`
 *   - Running job ignores cancel until stage ends -> cooperative `cancel_requested = 1` branch in `cancelJob()`
 */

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

  const pre = getJob(jobId);
  if (pre && (!cleanSlug || pre.userSlug === cleanSlug) && pre.refundState === "pending") {
    settleJobCredit(jobId);
    const after = getJob(jobId);
    if (after && after.refundState === "pending") {
      throw new JobConflictError("Job is still settling its render credit; retry shortly.");
    }
  }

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
    if (String(row.refund_state || "none") === "pending") {
      throw new JobConflictError("Job is still settling its render credit; retry shortly.");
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
               refund_state = 'none',
               refund_attempts = 0,
               refund_error = NULL,
               refund_outcome = NULL,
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
      requestSchedulerEnsureAndWake();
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

  const outcome = withImmediateTx(db, (): {
    job: JobRecord;
    cancelled: boolean;
    cancelRequested: boolean;
    alreadyTerminal: boolean;
    needsSettlement: boolean;
  } | null => {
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
        alreadyTerminal: true,
        needsSettlement: jobRowNeedsSettlement(row),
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
        alreadyTerminal: false,
        needsSettlement: false,
      };
    }

    const written = writeTerminalJob(db, row, "cancelled", {
      errorCode: "CANCELLED",
      errorMessage: row.error_message ? String(row.error_message) : "Cancelled by user",
      cancelRequested: true,
      guardSql: "status IN ('queued', 'paused', 'waiting_external')",
    });

    if (!written) {
      const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<
        string,
        unknown
      >;
      return {
        job: rowToJob(fresh),
        cancelled: false,
        cancelRequested: Boolean(fresh.cancel_requested),
        alreadyTerminal: false,
        needsSettlement: false,
      };
    }

    return {
      job: written.job,
      cancelled: true,
      cancelRequested: true,
      alreadyTerminal: false,
      needsSettlement: written.needsSettlement,
    };
  });

  if (!outcome) return null;
  let job = outcome.job;

  if (outcome.alreadyTerminal) {
    if (job.refundState === "pending") {
      job = settleJobCredit(job.id) ?? getJob(job.id) ?? job;
    }
    return { job, cancelled: false, cancelRequested: job.cancelRequested };
  }

  if (outcome.cancelled) {
    cleanupSpoolDir(job.id, "jobs");
    cleanupSpoolDir(job.id, "uploads");
    logInfo({
      traceId: job.traceId,
      jobId: job.id,
      category: "jobs",
      event: "job.cancelled",
      ok: true,
      meta: { userSlug: job.userSlug, type: job.type },
    });
    if (outcome.needsSettlement) {
      job = settleJobCredit(job.id) ?? getJob(job.id) ?? job;
    }
    notifyWaiters(job);
  } else if (outcome.cancelRequested) {
    logInfo({
      traceId: job.traceId,
      jobId: job.id,
      category: "jobs",
      event: "job.cancel_requested",
      ok: true,
      meta: { userSlug: job.userSlug, type: job.type },
    });
  }

  return {
    job,
    cancelled: outcome.cancelled,
    cancelRequested: outcome.cancelRequested,
  };
}

export function recoverStaleRunningJobs(opts?: { isBoot?: boolean }): {
  requeuedCount: number;
  failedCount: number;
} {
  const isBoot = Boolean(opts?.isBoot);
  const state = getQueueState();
  const db = getJobsDb();
  const now = Date.now();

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
        const written = writeTerminalJob(db, r, "failed", {
          errorCode: "SPOOL_MISSING",
          errorMessage: `Spool file missing after restart (${missingSpools[0]})`,
          checkpointJson: JSON.stringify(cp),
          guardSql: "status = 'running'",
        });
        if (written) failedJobs.push(written.job);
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
        const written = writeTerminalJob(db, r, "failed", {
          errorCode: "LEASE_EXPIRED",
          errorMessage: "Job lease expired after worker interruption.",
          checkpointJson: JSON.stringify(cp),
          guardSql: "status = 'running'",
        });
        if (written) failedJobs.push(written.job);
      }
    }
  });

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
    notifyWaiters(settleJobCredit(job.id) ?? getJob(job.id) ?? job);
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
    requestSchedulerWake();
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
             AND refund_state != 'pending'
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
        `SELECT id FROM jobs
         WHERE status IN ('queued', 'running', 'waiting_external', 'paused')
            OR refund_state = 'pending'`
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

  pruneResolvedRenderCredits(cutoffMs);

  return { prunedRows, prunedSpoolDirs };
}

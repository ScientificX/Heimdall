import { getUserById } from "../../core/auth";
import { loadGlobalConfig } from "../../core/config";
import { runWithTenant } from "../../core/tenant-context";
import { logDebug, logError, logInfo, logWarn } from "../../observability/logger";
import { cleanupStageSpoolFiles, settleJobCredit, writeTerminalJob } from "./credit-settlement";
import { getJob, getJobsDb, withImmediateTx } from "./db";
import { FatalJobError, PauseJobError, RetryableJobError } from "./errors";
import { cleanupSpoolDir, getJobSpoolDir } from "./spool";
import {
  FALLBACK_TICK_MS,
  getQueueState,
  type InFlightSlot,
  isValidPool,
  JOB_POOLS,
  type JobHandlerContext,
  type JobStageOutcome,
  LEASE_DURATION_MS,
  LEASE_RENEW_INTERVAL_MS,
  notifyWaiters,
  requestSchedulerWake,
  rowToJob,
  safeJsonParse,
  sanitizeErrorMessage,
} from "./state";
import type { JobPoolName, JobRecord } from "../../../types";

/**
 * @module lib/jobs/queue/worker-loop
 *
 * OWNS:
 *   Fairness-aware pool claim (`claimNextJobForPool`), pool drain loop
 *   (`drainAllPools`), lease heartbeat renewal, and stage execution / outcome
 *   commit (`executeClaimedJob`).
 *
 * COLLABORATORS:
 *   - Upstream: `../core/auth`, `../core/config`, `../core/tenant-context`, `./db`, `./state`, `./credit-settlement`
 *   - Siblings: driven by `./scheduler-loop.ts`; wakes follow-up work via `requestSchedulerWake()`
 *
 * INVARIANTS & TRAPS:
 *   - Pool claims enforce both `maxGlobal` and `maxPerTenant`, breaking priority ties by least-recently-started tenant.
 *   - Handler execution runs inside `runWithTenant(user, ...)` OUTSIDE any SQLite tx; commits guard on `status = 'running' AND lease_owner = bootId`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - One tenant starves another in same pool -> `claimNextJobForPool()` sort comparator
 *   - Stage throws `RetryableJobError` but fails immediately -> `attempts < maxAttempts` check
 *   - Missing handler/disabled tenant skips execution -> `terminateClaimedJob()`
 *
 * JOB STAGE EXECUTION STATE MACHINE:
 *   queued ──claimNextJobForPool()──► running (lease_owner=bootId, 20s heartbeat)
 *                                         │
 *        ┌────────────────┬───────────────┼────────────────┬────────────────┐
 *        ▼                ▼               ▼                ▼                ▼
 *   NO_HANDLER /      requeue      waiting_external   PauseJobError   Retryable / Fatal
 *   USER_INACTIVE   (reset attempts)  (externalRef)      (paused)      ├── attempts < max ─► queued (backoff)
 *   CANCELLED                                                          └── exhausted/fatal ─► failed (settle)
 */

function terminateClaimedJob(
  jobId: string,
  target: "failed" | "cancelled",
  opts: {
    errorCode: string;
    errorMessage: string;
    cancelRequested?: boolean;
    logLevel?: "error" | "warn";
    logEvent?: string;
    logMeta?: Record<string, unknown>;
  }
): void {
  const state = getQueueState();
  const db = getJobsDb();
  let terminal: JobRecord | null = null;
  withImmediateTx(db, () => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!fresh || fresh.status !== "running" || fresh.lease_owner !== state.bootId) return;
    const written = writeTerminalJob(db, fresh, target, {
      errorCode: opts.errorCode,
      errorMessage: opts.errorMessage,
      ...(opts.cancelRequested !== undefined ? { cancelRequested: opts.cancelRequested } : {}),
      guardSql: "status = 'running' AND lease_owner = ?",
      guardParams: [state.bootId],
    });
    if (written) terminal = written.job;
  });
  if (!terminal) return;
  const tj = terminal as JobRecord;
  cleanupSpoolDir(tj.id, "jobs");
  cleanupSpoolDir(tj.id, "uploads");
  if (opts.logLevel === "error" && opts.logEvent) {
    logError({
      traceId: tj.traceId,
      jobId: tj.id,
      category: "jobs",
      event: opts.logEvent,
      ok: false,
      error: tj.errorMessage || opts.errorCode,
      meta: opts.logMeta,
    });
  } else if (opts.logLevel === "warn" && opts.logEvent) {
    logWarn({
      traceId: tj.traceId,
      jobId: tj.id,
      category: "jobs",
      event: opts.logEvent,
      ok: false,
      error: opts.errorCode,
      meta: opts.logMeta,
    });
  }
  notifyWaiters(settleJobCredit(tj.id) ?? getJob(tj.id) ?? tj);
}

function resolveNextProgress(
  outcome: JobStageOutcome,
  fresh: Record<string, unknown>,
  freshResult: Record<string, unknown> | null
) {
  return {
    nextRes: outcome.result !== undefined ? outcome.result : freshResult,
    nextDone:
      outcome.progressDone !== undefined
        ? Math.max(0, Math.round(outcome.progressDone))
        : Number(fresh.progress_done ?? 0),
    nextTotal:
      outcome.progressTotal !== undefined
        ? Math.max(0, Math.round(outcome.progressTotal))
        : Number(fresh.progress_total ?? 0),
    nextLabel:
      outcome.progressLabel !== undefined
        ? String(outcome.progressLabel).slice(0, 200)
        : String(fresh.progress_label ?? ""),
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
    if (totalRunning >= maxGlobal) return null;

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

export function drainAllPools(): void {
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
          if (!state.shuttingDown) requestSchedulerWake();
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
    return terminateClaimedJob(job.id, "failed", {
      errorCode: "NO_HANDLER",
      errorMessage: `No handler registered for job type '${job.type}'`,
      logLevel: "error",
      logEvent: "job.failed",
      logMeta: { type: job.type, stage: job.stage },
    });
  }

  const user = getUserById(job.userId);
  if (!user || user.status !== "active" || user.slug !== job.userSlug) {
    return terminateClaimedJob(job.id, "cancelled", {
      errorCode: "USER_INACTIVE",
      errorMessage: "Tenant account is disabled or deleted.",
      cancelRequested: true,
      logLevel: "warn",
      logEvent: "job.cancelled",
      logMeta: { userId: job.userId, userSlug: job.userSlug },
    });
  }

  if (job.cancelRequested) {
    return terminateClaimedJob(job.id, "cancelled", {
      errorCode: "CANCELLED",
      errorMessage: "Cancelled by user",
      cancelRequested: true,
    });
  }

  slot.leaseTimer = setInterval(() => {
    if (state.shuttingDown || !state.db) return;
    try {
      const tNow = Date.now();
      state.db
        .prepare(
          `UPDATE jobs SET lease_expires_at_ms = ?, updated_at_ms = ?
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
      db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ? AND status = 'running' AND lease_owner = ?`).run(...vals);
    },
    updateCheckpoint: (checkpoint) => ctx.updateProgress({ checkpoint }),
    isCancelRequested: () => {
      const row = db.prepare("SELECT cancel_requested FROM jobs WHERE id = ?").get(job.id) as
        | { cancel_requested: number }
        | undefined;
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
    | { kind: "completed"; job: JobRecord; cleanupSpoolFiles?: string[] }
    | { kind: "requeued"; job: JobRecord; cleanupSpoolFiles?: string[] }
    | { kind: "waiting_external"; job: JobRecord }
    | { kind: "paused"; job: JobRecord }
    | { kind: "retry_scheduled"; job: JobRecord; delayMs: number }
    | { kind: "failed"; job: JobRecord; reason: string }
    | { kind: "cancelled"; job: JobRecord; reason: string };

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
      const written = writeTerminalJob(db, fresh, "cancelled", {
        errorCode: "CANCELLED",
        errorMessage: "Cancelled by user",
        cancelRequested: true,
        checkpointJson: JSON.stringify(cpToClean),
        guardSql: "status = 'running' AND lease_owner = ?",
        guardParams: [state.bootId],
      });
      return written ? { kind: "cancelled", job: written.job, reason } : { kind: "none" };
    };

    if (stageOutcome) {
      const nextCp = stageOutcome.checkpoint ?? freshCheckpoint;
      const { nextRes, nextDone, nextTotal, nextLabel } = resolveNextProgress(
        stageOutcome,
        fresh,
        freshResult
      );
      if (stageOutcome.outcome === "completed") {
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'completed', checkpoint_json = ?, result_json = ?,
                 progress_done = ?, progress_total = ?, progress_label = ?,
                 error_code = NULL, error_message = NULL,
                 lease_owner = NULL, lease_expires_at_ms = NULL, next_poll_at_ms = NULL,
                 finished_at_ms = ?, updated_at_ms = ?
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
        return {
          kind: "completed",
          job: rowToJob(updated),
          ...(stageOutcome.cleanupSpoolFiles ? { cleanupSpoolFiles: stageOutcome.cleanupSpoolFiles } : {}),
        };
      }

      if (stageOutcome.outcome === "requeue") {
        if (cancelRequested) return finalizeCancelled(nextCp, "cancelled_before_requeue");
        const nextPool =
          stageOutcome.pool && isValidPool(stageOutcome.pool)
            ? stageOutcome.pool
            : (String(fresh.pool) as JobPoolName);
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued', stage = ?, pool = ?, priority = ?,
                 attempts = ?, max_attempts = ?, run_after_ms = ?,
                 checkpoint_json = ?, result_json = ?,
                 progress_done = ?, progress_total = ?, progress_label = ?,
                 error_code = NULL, error_message = NULL,
                 lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
             WHERE id = ? AND status = 'running' AND lease_owner = ?
             RETURNING *`
          )
          .get(
            stageOutcome.stage,
            nextPool,
            stageOutcome.priority !== undefined && Number.isFinite(stageOutcome.priority)
              ? Math.round(stageOutcome.priority)
              : Number(fresh.priority),
            stageOutcome.resetAttempts === false ? Number(fresh.attempts) : 0,
            stageOutcome.maxAttempts !== undefined && Number.isFinite(stageOutcome.maxAttempts)
              ? Math.max(1, Math.min(20, Math.round(stageOutcome.maxAttempts)))
              : Number(fresh.max_attempts),
            stageOutcome.runAfterMs !== undefined && Number.isFinite(stageOutcome.runAfterMs)
              ? Math.round(stageOutcome.runAfterMs)
              : now,
            JSON.stringify(nextCp),
            nextRes === null ? null : JSON.stringify(nextRes),
            nextDone,
            nextTotal,
            nextLabel,
            now,
            job.id,
            state.bootId
          ) as Record<string, unknown>;
        return {
          kind: "requeued",
          job: rowToJob(updated),
          ...(stageOutcome.cleanupSpoolFiles ? { cleanupSpoolFiles: stageOutcome.cleanupSpoolFiles } : {}),
        };
      }

      if (cancelRequested) return finalizeCancelled(nextCp, "cancelled_before_waiting_external");
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'waiting_external', stage = ?, external_ref = ?, next_poll_at_ms = ?,
               attempts = 0, checkpoint_json = ?, result_json = ?,
               progress_done = ?, progress_total = ?, progress_label = ?,
               error_code = NULL, error_message = NULL,
               lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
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

    if (stageError instanceof PauseJobError) {
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'paused', error_code = ?, error_message = ?, checkpoint_json = ?,
               lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?
           RETURNING *`
        )
        .get(
          stageError.code,
          sanitizeErrorMessage(stageError.message),
          JSON.stringify(stageError.checkpoint ?? freshCheckpoint),
          now,
          job.id,
          state.bootId
        ) as Record<string, unknown>;
      return { kind: "paused", job: rowToJob(updated) };
    }

    if (stageError instanceof RetryableJobError) {
      const nextCp = stageError.checkpoint ?? freshCheckpoint;
      if (cancelRequested) return finalizeCancelled(nextCp, "cancelled_on_retry");
      const attempts = Number(fresh.attempts ?? 1);
      const maxAttempts = Number(fresh.max_attempts ?? 1);
      if (attempts < maxAttempts) {
        const delayMs =
          stageError.delayMs !== undefined && Number.isFinite(stageError.delayMs)
            ? Math.max(0, Math.round(stageError.delayMs))
            : 5000 * Math.pow(2, Math.max(0, attempts - 1)) + Math.floor(Math.random() * 1000);
        const updated = db
          .prepare(
            `UPDATE jobs
             SET status = 'queued', run_after_ms = ?, error_code = ?, error_message = ?,
                 checkpoint_json = ?, lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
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
      const written = writeTerminalJob(db, fresh, "failed", {
        errorCode: stageError.code,
        errorMessage: sanitizeErrorMessage(stageError.message),
        checkpointJson: JSON.stringify(nextCp),
        guardSql: "status = 'running' AND lease_owner = ?",
        guardParams: [state.bootId],
      });
      return written ? { kind: "failed", job: written.job, reason: "retry_exhausted" } : { kind: "none" };
    }

    const fatalCp = stageError instanceof FatalJobError && stageError.checkpoint ? stageError.checkpoint : freshCheckpoint;
    const errCode = stageError instanceof FatalJobError ? stageError.code : "UNHANDLED_ERROR";
    const written = writeTerminalJob(db, fresh, "failed", {
      errorCode: errCode,
      errorMessage: sanitizeErrorMessage(stageError instanceof Error ? stageError.message : String(stageError)),
      checkpointJson: JSON.stringify(fatalCp),
      guardSql: "status = 'running' AND lease_owner = ?",
      guardParams: [state.bootId],
    });
    return written ? { kind: "failed", job: written.job, reason: errCode.toLowerCase() } : { kind: "none" };
  });

  switch (effect.kind) {
    case "completed":
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      cleanupStageSpoolFiles(effect.cleanupSpoolFiles);
      logInfo({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.completed", ok: true, durationMs: stageDurationMs, meta: { type: effect.job.type, userSlug: effect.job.userSlug } });
      notifyWaiters(effect.job);
      break;
    case "requeued":
      cleanupStageSpoolFiles(effect.cleanupSpoolFiles);
      logDebug({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.stage_requeued", ok: true, durationMs: stageDurationMs, meta: { type: effect.job.type, nextStage: effect.job.stage, nextPool: effect.job.pool, priority: effect.job.priority } });
      requestSchedulerWake();
      break;
    case "waiting_external":
      logInfo({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.waiting_external", ok: true, durationMs: stageDurationMs, meta: { type: effect.job.type, stage: effect.job.stage } });
      notifyWaiters(effect.job);
      break;
    case "paused":
      logWarn({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.paused", ok: false, durationMs: stageDurationMs, error: effect.job.errorMessage || undefined, meta: { type: effect.job.type, errorCode: effect.job.errorCode } });
      notifyWaiters(effect.job);
      break;
    case "retry_scheduled":
      logWarn({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.retry_scheduled", ok: false, durationMs: stageDurationMs, error: effect.job.errorMessage || undefined, meta: { type: effect.job.type, stage: effect.job.stage, attempts: effect.job.attempts, delayMs: effect.delayMs } });
      if (effect.delayMs <= FALLBACK_TICK_MS) {
        const t = setTimeout(() => requestSchedulerWake(), Math.max(1, effect.delayMs) + 5);
        t.unref?.();
      } else {
        requestSchedulerWake();
      }
      break;
    case "failed":
    case "cancelled":
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      if (effect.kind === "failed") {
        logWarn({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.failed", ok: false, durationMs: stageDurationMs, error: effect.job.errorMessage || undefined, meta: { type: effect.job.type, stage: effect.job.stage, errorCode: effect.job.errorCode } });
      } else {
        logInfo({ traceId: effect.job.traceId, jobId: effect.job.id, category: "jobs", event: "job.cancelled", ok: true, durationMs: stageDurationMs, meta: { type: effect.job.type, reason: effect.reason } });
      }
      notifyWaiters(settleJobCredit(effect.job.id) ?? getJob(effect.job.id) ?? effect.job);
      break;
    case "none":
      break;
  }
}

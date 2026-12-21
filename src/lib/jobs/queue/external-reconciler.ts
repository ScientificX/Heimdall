import { getUserById } from "../../core/auth";
import { isMultiUserInitialized, validateUserSlug } from "../../core/config";
import { getCurrentTenant, runWithTenant } from "../../core/tenant-context";
import { logInfo, logWarn } from "../../observability/logger";
import { settleJobCredit, writeTerminalJob } from "./credit-settlement";
import { getJob, getJobsDb, withImmediateTx } from "./db";
import { FatalJobError, PauseJobError } from "./errors";
import { cleanupSpoolDir, getJobSpoolDir, JOB_ID_RE } from "./spool";
import {
  ACTIVE_STATUSES,
  EXTERNAL_SWEEP_INTERVAL_MS,
  type ExternalJobReconciler,
  type ExternalJobReconcilerContext,
  type ExternalJobReconcilerOutcome,
  generateJobId,
  getQueueState,
  isValidPool,
  notifyWaiters,
  requestSchedulerWake,
  rowToJob,
  safeJsonParse,
  sanitizeErrorMessage,
} from "./state";
import type { AuthUser, JobPoolName, JobRecord, JobStatus } from "../../../types";

/**
 * @module lib/jobs/queue/external-reconciler
 *
 * OWNS:
 *   5 s polling reconciliation for `waiting_external` jobs (Antigravity `.webp`
 *   drops), direct status mutations (`mutateExternalJobRecord`), and one-shot
 *   legacy JSON migration (`importLegacyJobRecord`).
 *
 * COLLABORATORS:
 *   - Upstream: `../core/auth`, `../core/tenant-context`, `./db`, `./state`, `./credit-settlement`
 *   - Siblings: triggered every 5 s by `./scheduler-loop.ts`; wakes worker via `requestSchedulerWake()`
 *
 * INVARIANTS & TRAPS:
 *   - `state.reconciling` deduplicates concurrent polls for the same job ID.
 *   - Reconciler execution runs inside `runWithTenant(user, ...)` OUTSIDE any SQLite transaction; commit guards re-verify `status = 'waiting_external'`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Stuck `waiting_external` Antigravity bake -> `reconcileDueExternalJobsOnce()` / `reconcileSingleExternalJobRecord()`
 *   - Inactive user job never cancels -> `resolveExternalJobUser()` / `cancelExternalJobImmediately()`
 *
 * EXTERNAL POLL STATE MACHINE:
 *   queued ──► running (worker-loop) ──► waiting_external (external_ref + next_poll_at_ms)
 *                                           │
 *        ┌──────────────────────────────────┼──────────────────────────────────┐
 *        ▼                                  ▼                                  ▼
 *   reconcileDueExternalJobsOnce (5s)  cancel_requested / inactive user   Fatal/Pause error
 *     ├── waiting_external (bump poll)   └── cancelExternalJobImmediately() └── paused | failed
 *     ├── requeue ──► requestSchedulerWake()                                    (settle credit)
 *     └── completed ──► cleanup spools ──► notifyWaiters()
 */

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

function cancelExternalJobImmediately(
  jobId: string,
  errorCode: string,
  fallbackMessage: string,
  eventName?: string
): JobRecord | null {
  const db = getJobsDb();
  let cancelledJob: JobRecord | null = null;
  withImmediateTx(db, () => {
    const fresh = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
      | Record<string, unknown>
      | undefined;
    if (!fresh || fresh.status !== "waiting_external") return;
    const written = writeTerminalJob(db, fresh, "cancelled", {
      errorCode,
      errorMessage: fresh.error_message ? String(fresh.error_message) : fallbackMessage,
      cancelRequested: true,
      guardSql: "status = 'waiting_external'",
    });
    if (written) cancelledJob = written.job;
  });

  if (cancelledJob) {
    const cj = cancelledJob as JobRecord;
    cleanupSpoolDir(cj.id, "jobs");
    cleanupSpoolDir(cj.id, "uploads");
    if (eventName) {
      logWarn({
        traceId: cj.traceId,
        jobId: cj.id,
        category: "jobs",
        event: eventName,
        ok: false,
        meta: { userSlug: cj.userSlug },
      });
    }
    cancelledJob = settleJobCredit(cj.id) ?? getJob(cj.id) ?? cj;
    notifyWaiters(cancelledJob);
  }
  return cancelledJob;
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
    return cancelExternalJobImmediately(
      initialJob.id,
      "USER_INACTIVE",
      "Tenant account is disabled or deleted.",
      "job.external_cancelled_inactive_user"
    );
  }

  if (initialJob.cancelRequested) {
    return cancelExternalJobImmediately(initialJob.id, "CANCELLED", "Cancelled by user");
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
    | { kind: "failed"; job: JobRecord; reason: string }
    | { kind: "cancelled"; job: JobRecord; reason: string }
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
      const nextRes = opts?.result !== undefined ? opts.result : freshResult;
      const written = writeTerminalJob(db, fresh, "cancelled", {
        errorCode: opts?.errorCode || "CANCELLED",
        errorMessage: sanitizeErrorMessage(opts?.errorMessage || "Cancelled by user"),
        checkpointJson: JSON.stringify(baseCp),
        resultJson: nextRes === null ? null : JSON.stringify(nextRes),
        cancelRequested: true,
        guardSql: "status = 'waiting_external'",
      });
      if (!written) return { kind: "noop" };
      return { kind: "cancelled", job: written.job, reason };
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
                 checkpoint_json = ?, result_json = ?,
                 progress_done = ?, progress_total = ?, progress_label = ?,
                 error_code = NULL, error_message = NULL,
                 next_poll_at_ms = NULL, finished_at_ms = ?, updated_at_ms = ?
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
          reconcilerOutcome.maxAttempts !== undefined && Number.isFinite(reconcilerOutcome.maxAttempts)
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
                 stage = ?, pool = ?, priority = ?, attempts = ?, max_attempts = ?,
                 run_after_ms = ?, external_ref = ?, next_poll_at_ms = NULL,
                 checkpoint_json = ?, result_json = ?,
                 progress_done = ?, progress_total = ?, progress_label = ?,
                 error_code = NULL, error_message = NULL, updated_at_ms = ?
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

      const nextExternalRef =
        reconcilerOutcome.externalRef !== undefined
          ? reconcilerOutcome.externalRef
          : fresh.external_ref === null
            ? null
            : String(fresh.external_ref);
      const updated = db
        .prepare(
          `UPDATE jobs
           SET stage = ?, external_ref = ?, next_poll_at_ms = ?,
               checkpoint_json = ?, result_json = ?,
               progress_done = ?, progress_total = ?, progress_label = ?,
               error_code = NULL, error_message = NULL, updated_at_ms = ?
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

    if (reconcilerError instanceof PauseJobError) {
      const updated = db
        .prepare(
          `UPDATE jobs
           SET status = 'paused', error_code = ?, error_message = ?,
               checkpoint_json = ?, next_poll_at_ms = NULL, updated_at_ms = ?
           WHERE id = ? AND status = 'waiting_external'
           RETURNING *`
        )
        .get(
          reconcilerError.code,
          sanitizeErrorMessage(reconcilerError.message),
          JSON.stringify(reconcilerError.checkpoint ?? freshCp),
          commitNow,
          initialJob.id
        ) as Record<string, unknown>;
      return { kind: "paused", job: rowToJob(updated) };
    }

    if (reconcilerError instanceof FatalJobError) {
      const written = writeTerminalJob(db, fresh, "failed", {
        errorCode: reconcilerError.code,
        errorMessage: sanitizeErrorMessage(reconcilerError.message),
        checkpointJson: JSON.stringify(reconcilerError.checkpoint ?? freshCp),
        guardSql: "status = 'waiting_external'",
      });
      if (!written) return { kind: "noop" };
      return { kind: "failed", job: written.job, reason: reconcilerError.code };
    }

    const errMsg = sanitizeErrorMessage(
      reconcilerError instanceof Error
        ? reconcilerError.message
        : String(reconcilerError || "External poll error")
    );
    const updated = db
      .prepare(
        `UPDATE jobs
         SET next_poll_at_ms = ?, error_message = ?, updated_at_ms = ?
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
      requestSchedulerWake();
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
    case "cancelled": {
      cleanupSpoolDir(effect.job.id, "jobs");
      cleanupSpoolDir(effect.job.id, "uploads");
      if (effect.kind === "failed") {
        logWarn({
          traceId: effect.job.traceId,
          jobId: effect.job.id,
          category: "jobs",
          event: "job.external_failed",
          ok: false,
          error: effect.job.errorMessage || undefined,
        });
      } else {
        logInfo({
          traceId: effect.job.traceId,
          jobId: effect.job.id,
          category: "jobs",
          event: "job.external_cancelled",
          ok: true,
          meta: { reason: effect.reason },
        });
      }
      const after = settleJobCredit(effect.job.id) ?? getJob(effect.job.id) ?? effect.job;
      notifyWaiters(after);
      return after;
    }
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
  if (!job || job.status !== "waiting_external") return job;
  const reconciler = state.reconcilers.get(job.type);
  if (!reconciler) return job;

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
           SET status = 'completed', checkpoint_json = ?, result_json = ?,
               progress_done = ?, progress_total = ?, progress_label = ?,
               error_code = NULL, error_message = NULL, next_poll_at_ms = NULL,
               lease_owner = NULL, lease_expires_at_ms = NULL,
               finished_at_ms = ?, updated_at_ms = ?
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
      const written = writeTerminalJob(db, fresh, "failed", {
        errorCode: delta.errorCode ?? "FAILED",
        errorMessage: delta.errorMessage ? sanitizeErrorMessage(delta.errorMessage) : null,
        checkpointJson: JSON.stringify(nextCp),
        resultJson: nextRes === null ? null : JSON.stringify(nextRes),
        progressDone: nextDone,
        progressTotal: nextTotal,
        progressLabel: nextLabel,
      });
      if (written) {
        updatedJob = written.job;
        terminalJob = written.job;
      }
      return;
    }

    const row = db
      .prepare(
        `UPDATE jobs
         SET checkpoint_json = ?, result_json = ?,
             progress_done = ?, progress_total = ?, progress_label = ?, updated_at_ms = ?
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
    if (tj.refundState === "pending") {
      terminalJob = settleJobCredit(tj.id) ?? getJob(tj.id) ?? tj;
      updatedJob = terminalJob;
    }
    notifyWaiters(terminalJob as JobRecord);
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

  return withImmediateTx(db, () => {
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
        spec.traceId || "",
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
}

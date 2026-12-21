import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  confirmRenderCreditByKey,
  listReservedRenderCredits,
  refundRenderCreditByKey,
  releaseReservedRenderCredit,
  reserveRenderCreditByKey,
} from "../../core/auth/render-credits";
import { hasCommittedReservationForSlug } from "../../db";
import { logError, logInfo } from "../../observability/logger";
import { getJob, getJobsDb, withImmediateTx } from "./db";
import { JOB_ID_RE, resolveSpoolRelPath } from "./spool";
import {
  notifyWaiters,
  rowToJob,
  safeJsonParse,
  sanitizeErrorMessage,
  TERMINAL_STATUSES,
} from "./state";
import type { JobRecord, JobRefundOutcome } from "../../../types";

/**
 * @module lib/jobs/queue/credit-settlement
 *
 * OWNS:
 *   Single terminal failed/cancelled DB writer (`writeTerminalJob`) and
 *   durable cross-DB TCC credit settlement (`users.db:render_credit_reservations`
 *   x `jobs.db:refund_state` x `wardrobe.db:committed_reservations`).
 *
 * COLLABORATORS:
 *   - Upstream: `../../core/auth` (`render-credits`), `../../db` (`hasCommittedReservationForSlug`), `./db`, `./state`
 *   - Siblings: called by `./recovery-and-prune`, `./external-reconciler`, `./worker-loop`, `./ticker`, and render handlers
 *
 * INVARIANTS & TRAPS:
 *   - `writeTerminalJob()` MUST persist `refund_state = 'pending'` in the same UPDATE as `failed`/`cancelled`; keys stay on the row until `settleJobCredit()` finishes.
 *   - Never call `await` inside `withImmediateTx()`; `users.db` and `wardrobe.db` lookups happen outside the `jobs.db` transaction.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Missing credit refund after failed/cancelled job -> `settleJobCredit()` / `jobs.refund_state = 'pending'`
 *   - Orphaned `reserved` credit after crash between DBs -> `reconcileOrphanedReservedCreditsOnce()`
 *
 * CROSS-DB TCC SETTLEMENT MATRIX (HD-035):
 *   terminal write (failed | cancelled)
 *     ├── has reservation_key or legacy reservedCreditDate?
 *     │     ├── YES ──► jobs.refund_state = 'pending' ──► settleJobCredit()
 *     │     │             ├── committed proof in wardrobe.db? ─► confirmRenderCreditByKey() (outcome='confirmed')
 *     │     │             ├── no proof ────────────────────────► refundRenderCreditByKey()  (outcome='refunded'|'refunded_stale')
 *     │     │             ├── users.db throws ─────────────────► stay 'pending', refund_attempts++ (5s sweep retries)
 *     │     │             └── success ─────────────────────────► refund_state='done', clear key, notifyWaiters()
 *     │     └── NO  ──► jobs.refund_state = 'none'
 */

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

export type TerminalSqlValue = string | number | null;

export interface TerminalWriteFields {
  errorCode?: string | null;
  errorMessage?: string | null;
  checkpointJson?: string;
  resultJson?: string | null;
  progressDone?: number;
  progressTotal?: number;
  progressLabel?: string;
  cancelRequested?: boolean;
  guardSql?: string;
  guardParams?: TerminalSqlValue[];
}

export function jobRowNeedsSettlement(row: Record<string, unknown>): boolean {
  if (row.reservation_key) return true;
  const cp = safeJsonParse<Record<string, unknown>>(row.checkpoint_json, {});
  return Boolean(extractAndStripReservedCredit(cp));
}

/**
 * The single terminal writer for failed/cancelled outcomes.
 * Persists outcome and durable refund intent in one UPDATE so reservation keys
 * remain attached until `settleJobCredit()` resolves them.
 */
export function writeTerminalJob(
  db: DatabaseSync,
  row: Record<string, unknown>,
  target: "failed" | "cancelled",
  fields: TerminalWriteFields
): { job: JobRecord; needsSettlement: boolean } | null {
  const checkpointJson =
    fields.checkpointJson !== undefined
      ? fields.checkpointJson
      : String(row.checkpoint_json ?? "{}");
  const needsSettlement = jobRowNeedsSettlement({
    ...row,
    checkpoint_json: checkpointJson,
  });
  const now = Date.now();
  const sets = [
    "status = ?",
    "error_code = ?",
    "error_message = ?",
    "checkpoint_json = ?",
    "lease_owner = NULL",
    "lease_expires_at_ms = NULL",
    "next_poll_at_ms = NULL",
    "finished_at_ms = ?",
    "updated_at_ms = ?",
    "refund_state = ?",
  ];
  const params: TerminalSqlValue[] = [
    target,
    fields.errorCode ?? null,
    fields.errorMessage ?? null,
    checkpointJson,
    now,
    now,
    needsSettlement ? "pending" : "none",
  ];
  if (fields.resultJson !== undefined) {
    sets.push("result_json = ?");
    params.push(fields.resultJson);
  }
  if (fields.progressDone !== undefined) {
    sets.push("progress_done = ?");
    params.push(Math.max(0, Math.round(fields.progressDone)));
  }
  if (fields.progressTotal !== undefined) {
    sets.push("progress_total = ?");
    params.push(Math.max(0, Math.round(fields.progressTotal)));
  }
  if (fields.progressLabel !== undefined) {
    sets.push("progress_label = ?");
    params.push(String(fields.progressLabel).slice(0, 200));
  }
  if (fields.cancelRequested !== undefined) {
    sets.push("cancel_requested = ?");
    params.push(fields.cancelRequested ? 1 : 0);
  }
  params.push(String(row.id));
  if (fields.guardSql) {
    params.push(...(fields.guardParams ?? []));
  }
  const guard = fields.guardSql ? ` AND (${fields.guardSql})` : "";
  const updated = db
    .prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?${guard} RETURNING *`)
    .get(...params) as Record<string, unknown> | undefined;
  if (!updated) return null;
  return { job: rowToJob(updated), needsSettlement };
}

export function cleanupStageSpoolFiles(files: string[] | undefined): void {
  if (!files || files.length === 0) return;
  for (const rel of files) {
    try {
      fs.unlinkSync(resolveSpoolRelPath(rel));
    } catch {
      // ignore missing/invalid stage cleanup paths
    }
  }
}

function refundOutcomeFromLedgerOutcome(outcome: string): JobRefundOutcome {
  switch (outcome) {
    case "committed":
    case "already_committed":
      return "confirmed";
    case "refunded":
      return "refunded";
    case "refunded_stale":
      return "refunded_stale";
    case "already_refunded":
      return "refunded";
    default:
      return "noop";
  }
}

/**
 * Idempotently settle a terminal job's credit reservation.
 * Safe to call from any terminal path or from the boot / 5 s sweeps.
 */
export function settleJobCredit(jobId: string): JobRecord | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const db = getJobsDb();
  const before = getJob(jobId);
  if (!before || before.refundState !== "pending") return null;

  let outcome: JobRefundOutcome = "noop";
  let cleanedCheckpoint: Record<string, unknown> | null = null;

  try {
    const legacy = extractAndStripReservedCredit(before.checkpoint);
    if (legacy) cleanedCheckpoint = legacy.cleanedCheckpoint;
    if (before.reservationKey) {
      if (hasCommittedReservationForSlug(before.userSlug, before.reservationKey)) {
        outcome = refundOutcomeFromLedgerOutcome(confirmRenderCreditByKey(before.reservationKey));
      } else {
        outcome = refundOutcomeFromLedgerOutcome(refundRenderCreditByKey(before.reservationKey));
      }
    } else if (legacy) {
      if (legacy.reservedCreditDate === new Date().toISOString().slice(0, 10)) {
        releaseReservedRenderCredit(before.userId, legacy.creditSource, legacy.reservedCreditDate);
        outcome = "refunded";
      } else {
        outcome = "refunded_stale";
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      db.prepare(
        `UPDATE jobs
         SET refund_attempts = refund_attempts + 1, refund_error = ?, updated_at_ms = ?
         WHERE id = ? AND refund_state = 'pending'`
      ).run(sanitizeErrorMessage(msg), Date.now(), jobId);
    } catch {
      // ignore secondary DB failure
    }
    logError({
      traceId: before.traceId,
      jobId: before.id,
      category: "jobs",
      event: "job.credit_settle_failed",
      ok: false,
      error: msg,
      meta: {
        userSlug: before.userSlug,
        reservationKey: before.reservationKey,
        refundAttempts: before.refundAttempts + 1,
      },
    });
    return null;
  }

  const now = Date.now();
  const checkpointJson = cleanedCheckpoint
    ? JSON.stringify(cleanedCheckpoint)
    : JSON.stringify(before.checkpoint ?? {});
  let updated: Record<string, unknown> | undefined;
  try {
    updated = withImmediateTx(db, () =>
      db
        .prepare(
          `UPDATE jobs
           SET refund_state = 'done',
               refund_outcome = ?,
               reservation_key = NULL,
               reservation_source = NULL,
               refund_error = NULL,
               checkpoint_json = ?,
               updated_at_ms = ?
           WHERE id = ? AND refund_state = 'pending'
           RETURNING *`
        )
        .get(outcome, checkpointJson, now, jobId) as Record<string, unknown> | undefined
    );
  } catch (err) {
    logError({
      traceId: before.traceId,
      jobId: before.id,
      category: "jobs",
      event: "job.credit_settle_failed",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      meta: { userSlug: before.userSlug, outcome },
    });
    return null;
  }
  if (!updated) return getJob(jobId);

  const job = rowToJob(updated);
  logInfo({
    traceId: job.traceId,
    jobId: job.id,
    category: "jobs",
    event: "job.credit_settled",
    ok: true,
    meta: {
      userSlug: job.userSlug,
      outcome,
      usageDate: before.reservationKey ? undefined : before.checkpoint?.reservedCreditDate,
      reservationKey: before.reservationKey,
    },
  });
  notifyWaiters(job);
  return job;
}

export function settlePendingRefundsOnce(limit = 50): number {
  const db = getJobsDb();
  const capped = Math.max(1, Math.min(500, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT id FROM jobs
       WHERE refund_state = 'pending'
       ORDER BY updated_at_ms ASC
       LIMIT ?`
    )
    .all(capped) as Array<{ id: string }>;
  let settled = 0;
  for (const r of rows) {
    try {
      const job = settleJobCredit(String(r.id));
      if (job && job.refundState === "done") settled += 1;
    } catch (err) {
      logError({
        jobId: String(r.id),
        category: "jobs",
        event: "job.credit_settle_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return settled;
}

/**
 * Boot-only reconciliation for ledger rows that no longer belong to an active
 * or pending job (crash between the two stores, deleted jobs, key mismatch).
 */
export function reconcileOrphanedReservedCreditsOnce(limit = 100): number {
  const rows = listReservedRenderCredits(limit);
  let reconciled = 0;
  for (const row of rows) {
    const job = getJob(row.jobId);
    const orphaned =
      !job ||
      (TERMINAL_STATUSES.has(job.status) && job.refundState !== "pending") ||
      job.reservationKey !== row.reservationKey;
    if (!orphaned) continue;
    try {
      const committed = hasCommittedReservationForSlug(row.userSlug, row.reservationKey);
      if (committed) {
        confirmRenderCreditByKey(row.reservationKey);
      } else {
        refundRenderCreditByKey(row.reservationKey);
      }
      reconciled += 1;
      logInfo({
        traceId: job?.traceId,
        jobId: row.jobId,
        category: "jobs",
        event: "job.credit_orphan_reconciled",
        ok: true,
        meta: {
          userSlug: row.userSlug,
          reservationKey: row.reservationKey,
          committed,
          jobMissing: !job,
        },
      });
    } catch (err) {
      logError({
        traceId: job?.traceId,
        jobId: row.jobId,
        category: "jobs",
        event: "job.credit_orphan_reconcile_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        meta: { userSlug: row.userSlug, reservationKey: row.reservationKey },
      });
    }
  }
  return reconciled;
}

export function getJobReservationKey(jobId: string): string | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const row = getJobsDb()
    .prepare("SELECT reservation_key FROM jobs WHERE id = ?")
    .get(jobId) as { reservation_key?: string | null } | undefined;
  return row?.reservation_key ? String(row.reservation_key) : null;
}

export function reserveJobRenderCredit(opts: {
  jobId: string;
  userId: string;
  userSlug: string;
  source: "shared" | "byok";
  effectiveCap: number;
  tripletIndex?: number | null;
}): {
  reserved: boolean;
  alreadyExists: boolean;
  usedAfter: number;
  usageDate: string;
  reservationKey: string | null;
} {
  if (!JOB_ID_RE.test(opts.jobId)) {
    throw new Error(`Invalid job ID '${opts.jobId}'`);
  }
  const db = getJobsDb();
  let key = "";
  let source = opts.source;
  withImmediateTx(db, () => {
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(opts.jobId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new Error(`Job '${opts.jobId}' not found`);
    if (String(row.status) !== "running") {
      throw new Error(`Cannot reserve credit for job '${opts.jobId}' while status is '${row.status}'`);
    }
    if (String(row.user_id) !== opts.userId || String(row.user_slug) !== opts.userSlug) {
      throw new Error(`Job '${opts.jobId}' does not belong to the requesting tenant`);
    }
    if (row.reservation_key) {
      key = String(row.reservation_key);
      source =
        row.reservation_source === "byok"
          ? "byok"
          : row.reservation_source === "shared"
            ? "shared"
            : opts.source;
    } else {
      const seq = Number(row.reservation_seq ?? 0) + 1;
      key = `resv:${opts.jobId}:${seq}`;
      db.prepare(
        `UPDATE jobs
         SET reservation_seq = ?, reservation_key = ?, reservation_source = ?, updated_at_ms = ?
         WHERE id = ?`
      ).run(seq, key, opts.source, Date.now(), opts.jobId);
      source = opts.source;
    }
  });

  const res = reserveRenderCreditByKey({
    reservationKey: key,
    userId: opts.userId,
    userSlug: opts.userSlug,
    jobId: opts.jobId,
    tripletIndex: opts.tripletIndex ?? null,
    source,
    effectiveCap: opts.effectiveCap,
  });
  if (!res.reserved && !res.alreadyExists) {
    db.prepare(
      `UPDATE jobs
       SET reservation_key = NULL, reservation_source = NULL, updated_at_ms = ?
       WHERE id = ? AND reservation_key = ?`
    ).run(Date.now(), opts.jobId, key);
  }
  return { ...res, reservationKey: res.reserved ? key : null };
}

export function confirmJobRenderCredit(jobId: string): string | null {
  const key = getJobReservationKey(jobId);
  if (!key) return null;
  const outcome = confirmRenderCreditByKey(key);
  getJobsDb()
    .prepare(
      `UPDATE jobs
       SET reservation_key = NULL, reservation_source = NULL, updated_at_ms = ?
       WHERE id = ? AND reservation_key = ?`
    )
    .run(Date.now(), jobId, key);
  return outcome;
}

export function releaseJobRenderCredit(jobId: string, reason: string): string | null {
  const job = getJob(jobId);
  if (!job || !job.reservationKey) return null;
  const key = job.reservationKey;
  const committed = hasCommittedReservationForSlug(job.userSlug, key);
  const outcome = committed ? confirmRenderCreditByKey(key) : refundRenderCreditByKey(key);
  getJobsDb()
    .prepare(
      `UPDATE jobs
       SET reservation_key = NULL, reservation_source = NULL, updated_at_ms = ?
       WHERE id = ? AND reservation_key = ?`
    )
    .run(Date.now(), jobId, key);
  logInfo({
    traceId: job.traceId,
    jobId: job.id,
    category: "jobs",
    event: "job.credit_released",
    ok: true,
    meta: {
      userSlug: job.userSlug,
      reservationKey: key,
      outcome,
      committed,
      reason,
    },
  });
  return outcome;
}

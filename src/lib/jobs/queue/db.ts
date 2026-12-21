import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getSystemDir } from "../../core/config";
import { JOB_ID_RE } from "./spool";
import { getQueueState, makeBootId, rowToJob } from "./state";
import type { JobRecord } from "../../../types";

/**
 * @module lib/jobs/queue/db
 *
 * OWNS:
 *   `system/jobs.db` SQLite WAL lifecycle, DDL schema + additive column
 *   migrations + all 6 indexes, synchronous `withImmediateTx()`, `getJob()`,
 *   and handle teardown via `closeJobQueue()`.
 *
 * COLLABORATORS:
 *   - Upstream: `../core/config`, `./spool`, `./state`
 *   - Siblings: consumed by all higher `src/lib/jobs/*` layers and re-exported from `./queue.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Keep `withImmediateTx()` callbacks strictly synchronous — never `await` inside `BEGIN IMMEDIATE ... COMMIT`.
 *   - Active-only unique index `idx_jobs_active_idem` deduplicates only `queued`/`running`/`waiting_external`/`paused`.
 *   - `closeJobQueue()` clears timers/in-flight maps/DB handle without wiping registered scheduler wake hooks.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Duplicate active jobs sneak past idempotency key -> `idx_jobs_active_idem` in `getJobsDb()`
 *   - Temp dir unlink fails with EBUSY in tests -> `closeJobQueue()` teardown
 */

export function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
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
      finished_at_ms      INTEGER,
      reservation_key     TEXT,
      reservation_source  TEXT,
      reservation_seq     INTEGER NOT NULL DEFAULT 0,
      refund_state        TEXT NOT NULL DEFAULT 'none',
      refund_attempts     INTEGER NOT NULL DEFAULT 0,
      refund_error        TEXT,
      refund_outcome      TEXT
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

  const jobCols = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
  const jobColSet = new Set(jobCols.map((c) => c.name));
  const migrations: Array<[string, string]> = [
    ["reservation_key", "TEXT"],
    ["reservation_source", "TEXT"],
    ["reservation_seq", "INTEGER NOT NULL DEFAULT 0"],
    ["refund_state", "TEXT NOT NULL DEFAULT 'none'"],
    ["refund_attempts", "INTEGER NOT NULL DEFAULT 0"],
    ["refund_error", "TEXT"],
    ["refund_outcome", "TEXT"],
  ];
  for (const [col, ddl] of migrations) {
    if (!jobColSet.has(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_refund_pending
      ON jobs(updated_at_ms) WHERE refund_state = 'pending';
  `);

  state.db = db;
  state.dbPath = dbPath;
  return db;
}

export function getJob(jobId: string): JobRecord | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const db = getJobsDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToJob(row) : null;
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
  state.lastRefundSweepMs = 0;
  state.lastRetentionSweepMs = 0;
  state.bootId = makeBootId();
}

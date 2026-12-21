import { isMultiUserInitialized } from "../config";
import { getUsersDb } from "./users-db";

/**
 * @module lib/core/auth/render-credits
 *
 * OWNS:
 *   Daily render quota counters (`users.db:render_usage`) and the idempotent
 *   TCC reservation ledger (`users.db:render_credit_reservations`).
 *
 * COLLABORATORS:
 *   - Upstream: `./users-db`, `./config`
 *   - Siblings: driven by `../../jobs/queue/credit-settlement.ts` and re-exported from `./index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Keep `BEGIN IMMEDIATE ... COMMIT` strictly synchronous (no `await`).
 *   - `render_usage` decrements ONLY when `row.usageDate === today` (UTC); stale-day refunds flip ledger status to `refunded` (`refunded_stale`) without crediting today's cap.
 *   - A `refunded` reservation key is permanently dead and must never be re-reserved.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Quota stuck inflated after crash -> `listReservedRenderCredits()` + `../../jobs/queue/credit-settlement.ts`
 *   - Double refund or negative usage -> `refundRenderCreditByKey()` CAS (`status = 'reserved'`)
 *
 * TCC RENDER-CREDIT LIFECYCLE (HD-035):
 *   users.db:render_credit_reservations      jobs.db:jobs.refund_state    wardrobe.db:committed_reservations
 *   ───────────────────────────────────      ─────────────────────────    ──────────────────────────────────
 *   reserveRenderCreditByKey()
 *     ├── insert status='reserved'           none (running/queued)        (absent)
 *     └── render_usage +1 (same tx)
 *            │
 *            ├── commit succeeds ─────────────────────────────────────► INSERT reservation_key
 *            │     └── confirmRenderCreditByKey() ─► status='committed'  none / done
 *            │
 *            └── fail / cancel / crash (no commit proof)
 *                  └── refundRenderCreditByKey() ─► status='refunded'   none (pending while users.db fails)
 *                        └── render_usage -1 iff usage_date === todayUTC   ──► done (5s sweep retries)
 */

export function getTodayRenderUsage(userId: string): {
  sharedCount: number;
  byokCount: number;
} {
  if (!isMultiUserInitialized()) {
    return { sharedCount: 0, byokCount: 0 };
  }
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  const row = db
    .prepare(
      "SELECT shared_count, byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?"
    )
    .get(userId, today) as { shared_count: number; byok_count: number } | undefined;
  return {
    sharedCount: Number(row?.shared_count || 0),
    byokCount: Number(row?.byok_count || 0),
  };
}

export function incrementRenderUsage(userId: string, source: "shared" | "byok"): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  if (source === "byok") {
    db.prepare(
      `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 0, 1)
       ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
    ).run(userId, today);
  } else {
    db.prepare(
      `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 1, 0)
       ON CONFLICT(user_id, usage_date) DO UPDATE SET shared_count = shared_count + 1`
    ).run(userId, today);
  }
}

/**
 * Atomically reserves 1 render credit in SQLite using BEGIN IMMEDIATE + conditional compare-and-swap
 * so concurrent tabs/requests can never overrun `effectiveCap`.
 */
export function tryReserveRenderCredit(
  userId: string,
  source: "shared" | "byok",
  effectiveCap: number
): {
  reserved: boolean;
  usedAfter: number;
  usageDate: string;
} {
  const today = new Date().toISOString().slice(0, 10);
  if (!isMultiUserInitialized()) {
    return { reserved: true, usedAfter: 0, usageDate: today };
  }
  const db = getUsersDb();
  if (source === "byok") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 1)
         ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
      ).run(userId, today);
      const row = db
        .prepare("SELECT byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(userId, today) as { byok_count: number } | undefined;
      db.exec("COMMIT");
      return { reserved: true, usedAfter: Number(row?.byok_count || 1), usageDate: today };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  if (effectiveCap <= 0) {
    const cur = getTodayRenderUsage(userId);
    return { reserved: false, usedAfter: cur.sharedCount, usageDate: today };
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 0, 0)`
    ).run(userId, today);
    const upd = db
      .prepare(
        `UPDATE render_usage
         SET shared_count = shared_count + 1
         WHERE user_id = ? AND usage_date = ? AND shared_count < ?`
      )
      .run(userId, today, effectiveCap);
    const row = db
      .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
      .get(userId, today) as { shared_count: number } | undefined;
    db.exec("COMMIT");
    return {
      reserved: Number(upd.changes) === 1,
      usedAfter: Number(row?.shared_count || 0),
      usageDate: today,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

/** Refunds a previously reserved credit when an upstream gateway fails or returns no valid image. */
export function releaseReservedRenderCredit(
  userId: string,
  source: "shared" | "byok",
  usageDate?: string
): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  const dateKey = usageDate || new Date().toISOString().slice(0, 10);
  if (source === "byok") {
    db.prepare(
      `UPDATE render_usage
       SET byok_count = CASE WHEN byok_count > 0 THEN byok_count - 1 ELSE 0 END
       WHERE user_id = ? AND usage_date = ?`
    ).run(userId, dateKey);
  } else {
    db.prepare(
      `UPDATE render_usage
       SET shared_count = CASE WHEN shared_count > 0 THEN shared_count - 1 ELSE 0 END
       WHERE user_id = ? AND usage_date = ?`
    ).run(userId, dateKey);
  }
}

export interface ReserveRenderCreditByKeyInput {
  reservationKey: string;
  userId: string;
  userSlug: string;
  jobId: string;
  tripletIndex?: number | null;
  source: "shared" | "byok";
  effectiveCap: number;
}

export interface ReserveRenderCreditByKeyResult {
  reserved: boolean;
  alreadyExists: boolean;
  usedAfter: number;
  usageDate: string;
}

export type ConfirmRenderCreditByKeyResult =
  | "committed"
  | "already_committed"
  | "already_refunded"
  | "not_found"
  | "noop_single_user";

export type RefundRenderCreditByKeyResult =
  | "refunded"
  | "refunded_stale"
  | "already_refunded"
  | "already_committed"
  | "not_found"
  | "noop_single_user";

export interface RenderCreditReservationRow {
  reservationKey: string;
  userId: string;
  userSlug: string;
  jobId: string;
  tripletIndex: number | null;
  source: "shared" | "byok";
  usageDate: string;
  status: "reserved" | "committed" | "refunded";
  createdAtMs: number;
  updatedAtMs: number;
  resolvedAtMs: number | null;
}

function rowToRenderCreditReservation(r: Record<string, unknown>): RenderCreditReservationRow {
  return {
    reservationKey: String(r.reservation_key),
    userId: String(r.user_id),
    userSlug: String(r.user_slug),
    jobId: String(r.job_id),
    tripletIndex:
      r.triplet_index === null || r.triplet_index === undefined ? null : Number(r.triplet_index),
    source: r.source === "byok" ? "byok" : "shared",
    usageDate: String(r.usage_date),
    status:
      r.status === "committed" || r.status === "refunded" ? r.status : "reserved",
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
    resolvedAtMs:
      r.resolved_at_ms === null || r.resolved_at_ms === undefined
        ? null
        : Number(r.resolved_at_ms),
  };
}

function getRenderUsageForDate(
  userId: string,
  usageDate: string
): { sharedCount: number; byokCount: number } {
  const db = getUsersDb();
  const row = db
    .prepare("SELECT shared_count, byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
    .get(userId, usageDate) as { shared_count: number; byok_count: number } | undefined;
  return {
    sharedCount: Number(row?.shared_count || 0),
    byokCount: Number(row?.byok_count || 0),
  };
}

/**
 * Reserve one render credit under an idempotent ledger key (TCC "try").
 * `render_usage` is incremented in the same transaction so existing quota
 * readers stay untouched. A reused `reserved`/`committed` key never
 * double-charges; a `refunded` key is dead and must not be reused.
 */
export function reserveRenderCreditByKey(
  input: ReserveRenderCreditByKeyInput
): ReserveRenderCreditByKeyResult {
  const today = new Date().toISOString().slice(0, 10);
  if (!isMultiUserInitialized()) {
    return { reserved: true, alreadyExists: false, usedAfter: 0, usageDate: today };
  }
  const db = getUsersDb();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db
      .prepare("SELECT * FROM render_credit_reservations WHERE reservation_key = ?")
      .get(input.reservationKey) as Record<string, unknown> | undefined;
    if (existing) {
      const row = rowToRenderCreditReservation(existing);
      db.exec("COMMIT");
      if (row.status === "refunded") {
        return {
          reserved: false,
          alreadyExists: false,
          usedAfter: getRenderUsageForDate(input.userId, row.usageDate).sharedCount,
          usageDate: row.usageDate,
        };
      }
      return {
        reserved: true,
        alreadyExists: true,
        usedAfter: getRenderUsageForDate(input.userId, row.usageDate).sharedCount,
        usageDate: row.usageDate,
      };
    }

    let usedAfter = 0;
    if (input.source === "byok") {
      db.prepare(
        `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 1)
         ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
      ).run(input.userId, today);
      const row = db
        .prepare("SELECT byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(input.userId, today) as { byok_count: number } | undefined;
      usedAfter = Number(row?.byok_count || 1);
    } else {
      if (input.effectiveCap <= 0) {
        const row = db
          .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
          .get(input.userId, today) as { shared_count: number } | undefined;
        db.exec("COMMIT");
        return {
          reserved: false,
          alreadyExists: false,
          usedAfter: Number(row?.shared_count || 0),
          usageDate: today,
        };
      }
      db.prepare(
        `INSERT OR IGNORE INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 0)`
      ).run(input.userId, today);
      const upd = db
        .prepare(
          `UPDATE render_usage
           SET shared_count = shared_count + 1
           WHERE user_id = ? AND usage_date = ? AND shared_count < ?`
        )
        .run(input.userId, today, input.effectiveCap);
      const row = db
        .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(input.userId, today) as { shared_count: number } | undefined;
      usedAfter = Number(row?.shared_count || 0);
      if (Number(upd.changes) !== 1) {
        db.exec("COMMIT");
        return { reserved: false, alreadyExists: false, usedAfter, usageDate: today };
      }
    }

    db.prepare(
      `INSERT INTO render_credit_reservations (
         reservation_key, user_id, user_slug, job_id, triplet_index,
         source, usage_date, status, created_at_ms, updated_at_ms, resolved_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, NULL)`
    ).run(
      input.reservationKey,
      input.userId,
      input.userSlug,
      input.jobId,
      input.tripletIndex ?? null,
      input.source,
      today,
      now,
      now
    );
    db.exec("COMMIT");
    return { reserved: true, alreadyExists: false, usedAfter, usageDate: today };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

export function confirmRenderCreditByKey(
  reservationKey: string
): ConfirmRenderCreditByKeyResult {
  if (!isMultiUserInitialized()) return "noop_single_user";
  const db = getUsersDb();
  const now = Date.now();
  const upd = db
    .prepare(
      `UPDATE render_credit_reservations
       SET status = 'committed', resolved_at_ms = ?, updated_at_ms = ?
       WHERE reservation_key = ? AND status = 'reserved'`
    )
    .run(now, now, reservationKey);
  if (Number(upd.changes) === 1) return "committed";
  const row = db
    .prepare("SELECT status FROM render_credit_reservations WHERE reservation_key = ?")
    .get(reservationKey) as { status?: string } | undefined;
  if (!row) return "not_found";
  if (row.status === "committed") return "already_committed";
  if (row.status === "refunded") return "already_refunded";
  return "not_found";
}

/**
 * Refund a ledger reservation idempotently. The ledger always flips to
 * `refunded` so settlement can finish; `render_usage` is decremented only
 * when the reservation belongs to today's UTC usage bucket.
 */
export function refundRenderCreditByKey(
  reservationKey: string
): RefundRenderCreditByKeyResult {
  if (!isMultiUserInitialized()) return "noop_single_user";
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const raw = db
      .prepare("SELECT * FROM render_credit_reservations WHERE reservation_key = ?")
      .get(reservationKey) as Record<string, unknown> | undefined;
    if (!raw) {
      db.exec("COMMIT");
      return "not_found";
    }
    const row = rowToRenderCreditReservation(raw);
    if (row.status === "committed") {
      db.exec("COMMIT");
      return "already_committed";
    }
    if (row.status === "refunded") {
      db.exec("COMMIT");
      return "already_refunded";
    }
    const upd = db
      .prepare(
        `UPDATE render_credit_reservations
         SET status = 'refunded', resolved_at_ms = ?, updated_at_ms = ?
         WHERE reservation_key = ? AND status = 'reserved'`
      )
      .run(now, now, reservationKey);
    if (Number(upd.changes) !== 1) {
      db.exec("COMMIT");
      return "already_refunded";
    }
    if (row.usageDate === today) {
      if (row.source === "byok") {
        db.prepare(
          `UPDATE render_usage
           SET byok_count = CASE WHEN byok_count > 0 THEN byok_count - 1 ELSE 0 END
           WHERE user_id = ? AND usage_date = ?`
        ).run(row.userId, row.usageDate);
      } else {
        db.prepare(
          `UPDATE render_usage
           SET shared_count = CASE WHEN shared_count > 0 THEN shared_count - 1 ELSE 0 END
           WHERE user_id = ? AND usage_date = ?`
        ).run(row.userId, row.usageDate);
      }
    }
    db.exec("COMMIT");
    return row.usageDate === today ? "refunded" : "refunded_stale";
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

export function listReservedRenderCredits(limit = 100): RenderCreditReservationRow[] {
  if (!isMultiUserInitialized()) return [];
  const db = getUsersDb();
  const capped = Math.max(1, Math.min(500, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM render_credit_reservations
       WHERE status = 'reserved'
       ORDER BY created_at_ms ASC, reservation_key ASC
       LIMIT ?`
    )
    .all(capped) as Record<string, unknown>[];
  return rows.map(rowToRenderCreditReservation);
}

export function pruneResolvedRenderCredits(olderThanMs: number): number {
  if (!isMultiUserInitialized()) return 0;
  const db = getUsersDb();
  const cutoff = Math.max(0, Math.round(olderThanMs));
  const result = db
    .prepare(
      `DELETE FROM render_credit_reservations
       WHERE status IN ('committed', 'refunded')
         AND COALESCE(resolved_at_ms, updated_at_ms) < ?`
    )
    .run(cutoff);
  return Number(result.changes || 0);
}

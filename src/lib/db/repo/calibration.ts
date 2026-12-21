import { CALIBRATION_LANE_ORDER } from "../../../shared/taste-lanes";
import type { CalibrationLaneId, TasteDuelChoice } from "../../../types";
import { getDb, getTenantContext, invalidateDbCache } from "../pool";

/**
 * @module lib/db/repo/calibration
 *
 * OWNS:
 *   Per-tenant pairwise affinity scores, Bradley-Terry taste calibration duel
 *   logs (`taste_calibrations`), and reversible per-lane delta ledger
 *   (`taste_calibration_affinity_deltas`).
 *
 * COLLABORATORS:
 *   - Upstream: `../pool` (`getDb`, `getTenantContext`, `invalidateDbCache`)
 *   - Siblings: re-exported from `../index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Keep `BEGIN ... COMMIT` blocks strictly synchronous — never `await` inside SQLite transactions.
 *   - Pair keys are canonically sorted (`item_a < item_b`) and scores clamp to `[-3.0, +3.0]`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Lane reset fails to revert outfit rankings -> `clearCalibrationDataForLane()`
 *   - Duplicate duel pairs appear back-to-back -> `getRecentCalibratedPairKeys()`
 */

export function adjustPairwiseAffinity(garmentIds: string[], delta: number): void {
  const db = getDb();
  const sorted = [...new Set(garmentIds)].sort();
  const nowIso = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO pairwise_affinity (pair_key, item_a, item_b, score, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(pair_key) DO UPDATE SET
      score = MAX(-3.0, MIN(3.0, pairwise_affinity.score + excluded.score)),
      updated_at = excluded.updated_at
  `);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const key = `${sorted[i]}::${sorted[j]}`;
      stmt.run(key, sorted[i], sorted[j], delta, nowIso);
    }
  }
  invalidateDbCache();
}

export function getPairwiseAffinityMap(): Map<string, number> {
  const ctx = getTenantContext();
  if (ctx.affinityCache) return ctx.affinityCache;
  const rows = ctx.db.prepare("SELECT pair_key, score FROM pairwise_affinity").all() as {
    pair_key: string;
    score: number;
  }[];
  ctx.affinityCache = new Map(rows.map((r) => [r.pair_key, Number(r.score)]));
  return ctx.affinityCache;
}

export function recordTasteCalibrationSession(
  sessionId: string,
  decisions: Array<{
    roundIndex: number;
    axisFocus: string;
    leftHash: string;
    rightHash: string;
    choice: string;
  }>,
  lane = "all"
): void {
  const ctx = getTenantContext();
  const db = ctx.db;
  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO taste_calibrations (
      session_id, round_index, axis_focus, left_hash, right_hash, choice, lane, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec("BEGIN");
  try {
    for (const d of decisions) {
      ins.run(sessionId, d.roundIndex, d.axisFocus, d.leftHash, d.rightHash, d.choice, lane, now);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
  ctx.calibrationRevision += 1;
}

export function recordCalibrationAffinityDelta(
  sessionId: string,
  lane: string,
  garmentIds: string[],
  delta: number
): void {
  const sorted = [...new Set(garmentIds)].sort();
  if (sorted.length < 2 || delta === 0) return;
  const db = getDb();
  const nowIso = new Date().toISOString();
  const upsertAff = db.prepare(`
    INSERT INTO pairwise_affinity (pair_key, item_a, item_b, score, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(pair_key) DO UPDATE SET
      score = MAX(-3.0, MIN(3.0, pairwise_affinity.score + excluded.score)),
      updated_at = excluded.updated_at
  `);
  const insLedger = db.prepare(`
    INSERT INTO taste_calibration_affinity_deltas (session_id, lane, pair_key, delta, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  db.exec("BEGIN");
  try {
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const key = `${sorted[i]}::${sorted[j]}`;
        upsertAff.run(key, sorted[i], sorted[j], delta, nowIso);
        insLedger.run(sessionId, lane, key, delta, nowIso);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
  invalidateDbCache();
}

export interface RawCalibrationLaneStats {
  loggedSwipes: number;
  meaningfulSwipes: number;
  archivedViaLane: number;
  trackedAffinityDeltas: number;
  lastActivityAt: string | null;
}

export interface RawCalibrationDecisionRow {
  id: number;
  sessionId: string;
  roundIndex: number;
  axisFocus: string;
  leftHash: string;
  rightHash: string;
  choice: TasteDuelChoice;
  lane: string;
  createdAt: string;
}

export function getRawTasteCalibrationStats(): {
  perLane: Record<CalibrationLaneId, RawCalibrationLaneStats>;
  legacySwipeCount: number;
  totalLoggedSwipes: number;
  totalPairwiseAffinities: number;
  trackedCalibrationAffinityRows: number;
  recentRows: RawCalibrationDecisionRow[];
} {
  const db = getDb();
  const validLanes = new Set<string>(CALIBRATION_LANE_ORDER);
  const perLane = {} as Record<CalibrationLaneId, RawCalibrationLaneStats>;
  for (const l of CALIBRATION_LANE_ORDER) {
    perLane[l] = {
      loggedSwipes: 0,
      meaningfulSwipes: 0,
      archivedViaLane: 0,
      trackedAffinityDeltas: 0,
      lastActivityAt: null,
    };
  }

  const swipeRows = db
    .prepare(`
      SELECT
        lane,
        COUNT(*) AS logged_swipes,
        SUM(CASE WHEN choice != 'skip' THEN 1 ELSE 0 END) AS meaningful_swipes,
        SUM(CASE WHEN choice IN ('archive_left', 'archive_right') THEN 1 ELSE 0 END) AS archived_via_lane,
        MAX(created_at) AS last_activity_at
      FROM taste_calibrations
      GROUP BY lane
    `)
    .all() as {
      lane: string;
      logged_swipes: number;
      meaningful_swipes: number;
      archived_via_lane: number;
      last_activity_at: string | null;
    }[];

  let legacySwipeCount = 0;
  let totalLoggedSwipes = 0;
  for (const r of swipeRows) {
    const logged = Number(r.logged_swipes || 0);
    totalLoggedSwipes += logged;
    if (validLanes.has(r.lane)) {
      const k = r.lane as CalibrationLaneId;
      perLane[k].loggedSwipes = logged;
      perLane[k].meaningfulSwipes = Number(r.meaningful_swipes || 0);
      perLane[k].archivedViaLane = Number(r.archived_via_lane || 0);
      perLane[k].lastActivityAt = r.last_activity_at ? String(r.last_activity_at) : null;
    } else {
      legacySwipeCount += logged;
    }
  }

  const deltaRows = db
    .prepare(`
      SELECT lane, COUNT(DISTINCT pair_key) AS tracked_pairs, COUNT(*) AS row_count
      FROM taste_calibration_affinity_deltas
      GROUP BY lane
    `)
    .all() as { lane: string; tracked_pairs: number; row_count: number }[];

  let trackedCalibrationAffinityRows = 0;
  for (const r of deltaRows) {
    trackedCalibrationAffinityRows += Number(r.row_count || 0);
    if (validLanes.has(r.lane)) {
      perLane[r.lane as CalibrationLaneId].trackedAffinityDeltas = Number(r.tracked_pairs || 0);
    }
  }

  const affCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM pairwise_affinity WHERE ABS(score) > 0.0001")
    .get() as { cnt: number } | undefined;

  const recentRaw = db
    .prepare(`
      SELECT id, session_id, round_index, axis_focus, left_hash, right_hash, choice, lane, created_at
      FROM taste_calibrations
      ORDER BY id DESC
      LIMIT 200
    `)
    .all() as Record<string, unknown>[];

  const recentRows: RawCalibrationDecisionRow[] = recentRaw.map((r) => ({
    id: Number(r.id),
    sessionId: String(r.session_id || ""),
    roundIndex: Number(r.round_index || 0),
    axisFocus: String(r.axis_focus || ""),
    leftHash: String(r.left_hash || ""),
    rightHash: String(r.right_hash || ""),
    choice: String(r.choice || "skip") as TasteDuelChoice,
    lane: String(r.lane || "all"),
    createdAt: String(r.created_at || ""),
  }));

  return {
    perLane,
    legacySwipeCount,
    totalLoggedSwipes,
    totalPairwiseAffinities: Number(affCountRow?.cnt || 0),
    trackedCalibrationAffinityRows,
    recentRows,
  };
}

export function clearCalibrationDataForLane(lane: string): {
  deletedSwipes: number;
  reversedPairs: number;
} {
  const ctx = getTenantContext();
  const db = ctx.db;
  const nowIso = new Date().toISOString();
  let deletedSwipes = 0;
  let reversedPairs = 0;

  db.exec("BEGIN");
  try {
    const deltas = db
      .prepare(
        "SELECT pair_key, SUM(delta) AS total_delta FROM taste_calibration_affinity_deltas WHERE lane = ? GROUP BY pair_key"
      )
      .all(lane) as { pair_key: string; total_delta: number }[];

    const reverseStmt = db.prepare(
      "UPDATE pairwise_affinity SET score = MAX(-3.0, MIN(3.0, score - ?)), updated_at = ? WHERE pair_key = ?"
    );
    const pruneZeroStmt = db.prepare(
      "DELETE FROM pairwise_affinity WHERE pair_key = ? AND ABS(score) < 0.005"
    );

    for (const row of deltas) {
      const totalDelta = Number(row.total_delta || 0);
      if (Math.abs(totalDelta) > 0.0001) {
        reverseStmt.run(totalDelta, nowIso, row.pair_key);
        pruneZeroStmt.run(row.pair_key);
        reversedPairs += 1;
      }
    }

    db.prepare("DELETE FROM taste_calibration_affinity_deltas WHERE lane = ?").run(lane);
    const delSwipes = db.prepare("DELETE FROM taste_calibrations WHERE lane = ?").run(lane);
    deletedSwipes = Number(delSwipes.changes || 0);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  ctx.calibrationRevision += 1;
  invalidateDbCache();
  return { deletedSwipes, reversedPairs };
}

export function clearAllCalibrationData(): {
  deletedSwipes: number;
  deletedPairwiseAffinities: number;
  deletedDeltaRows: number;
} {
  const ctx = getTenantContext();
  const db = ctx.db;
  let deletedSwipes = 0;
  let deletedPairwiseAffinities = 0;
  let deletedDeltaRows = 0;

  db.exec("BEGIN");
  try {
    const sRes = db.prepare("DELETE FROM taste_calibrations").run();
    const dRes = db.prepare("DELETE FROM taste_calibration_affinity_deltas").run();
    const aRes = db.prepare("DELETE FROM pairwise_affinity").run();
    deletedSwipes = Number(sRes.changes || 0);
    deletedDeltaRows = Number(dRes.changes || 0);
    deletedPairwiseAffinities = Number(aRes.changes || 0);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  ctx.calibrationRevision += 1;
  invalidateDbCache();
  return { deletedSwipes, deletedPairwiseAffinities, deletedDeltaRows };
}

export function getRecentCalibratedPairKeys(limit = 80, lane?: string): Set<string> {
  const db = getDb();
  const rows = lane
    ? (db
        .prepare("SELECT left_hash, right_hash FROM taste_calibrations WHERE lane = ? ORDER BY id DESC LIMIT ?")
        .all(lane, limit) as { left_hash: string; right_hash: string }[])
    : (db
        .prepare("SELECT left_hash, right_hash FROM taste_calibrations ORDER BY id DESC LIMIT ?")
        .all(limit) as { left_hash: string; right_hash: string }[]);
  const set = new Set<string>();
  for (const r of rows) {
    if (!r.left_hash || !r.right_hash) continue;
    const [a, b] = [r.left_hash, r.right_hash].sort();
    set.add(`${a}::${b}`);
  }
  return set;
}

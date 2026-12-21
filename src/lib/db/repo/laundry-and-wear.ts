import { loadConfig, saveConfig } from "../../core/config";
import type { Garment, LaundryState } from "../../../types";
import type { TenantDbContext } from "../context";
import { getDb, getTenantContext, invalidateDbCache } from "../pool";
import { rowToGarment } from "../rows";
import { adjustPairwiseAffinity } from "./calibration";

/**
 * @module lib/db/repo/laundry-and-wear
 *
 * OWNS:
 *   Garment care timers (`airing_rest` / `hang_drying` expiration), wear
 *   budget resolution, `wear_logs` commits, batch laundry state transitions,
 *   and thermal offset feedback.
 *
 * COLLABORATORS:
 *   - Upstream: `../pool`, `../rows`, `../../core/config`, `./calibration`
 *   - Siblings: called by `./garments` (`advanceLaundryTimers`) and re-exported from `../index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Uses private `loadGarmentsById(ctx)` querying `garments` directly so `./garments` can call `advanceLaundryTimers()` with zero circular import.
 *   - `advanceLaundryTimers()` throttles checks to 30 s unless `force = true`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Resting garment never returns to `clean_ready` -> `advanceLaundryTimers()`
 *   - Wrong wear limit on trousers/denim/skirts -> `getBudgetForGarment()`
 */

function loadGarmentsById(ctx: TenantDbContext): Map<string, Garment> {
  if (ctx.garmentsCache) {
    return new Map(ctx.garmentsCache.map((g) => [g.id, g]));
  }
  const rows = ctx.db.prepare("SELECT * FROM garments").all() as Record<string, unknown>[];
  return new Map(rows.map((r) => {
    const g = rowToGarment(r);
    return [g.id, g];
  }));
}

export function advanceLaundryTimers(force = false): void {
  const ctx = getTenantContext();
  const nowMs = Date.now();
  if (!force && nowMs - ctx.lastTimerCheckMs < 30_000) return;
  ctx.lastTimerCheckMs = nowMs;

  const db = ctx.db;
  const nowIso = new Date(nowMs).toISOString();
  const dryingRows = db
    .prepare(
      `SELECT id, laundry_state, care_level, ready_at FROM garments
       WHERE laundry_state IN ('airing_rest', 'hang_drying') AND ready_at IS NOT NULL AND ready_at <= ?`
    )
    .all(nowIso) as { id: string; laundry_state: string; care_level: string; ready_at: string }[];

  if (!dryingRows.length) return;
  const upd = db.prepare(
    `UPDATE garments SET laundry_state = ?, wears_since_wash = CASE WHEN ? = 'hang_drying' THEN 0 ELSE wears_since_wash END,
     state_changed_at = ?, ready_at = NULL WHERE id = ?`
  );
  for (const row of dryingRows) {
    if (row.laundry_state === "airing_rest") {
      upd.run("clean_ready", "airing_rest", nowIso, row.id);
    } else if (row.laundry_state === "hang_drying") {
      const nextState: LaundryState = row.care_level === "needs_iron" ? "needs_ironing" : "clean_ready";
      upd.run(nextState, "hang_drying", nowIso, row.id);
    }
  }
  invalidateDbCache();
}

export function getBudgetForGarment(g: Garment) {
  const cfg = loadConfig();
  let trackKey = g.category as string;
  if (
    g.careTrack === "wool_trousers" ||
    g.careTrack === "denim" ||
    g.careTrack === "chinos"
  ) {
    trackKey = g.careTrack;
  } else if (g.category === "trousers" || g.category === "skirt") {
    const subAndFabric = `${g.subcategory} ${g.fabric}`.toLowerCase();
    if (subAndFabric.includes("jean") || subAndFabric.includes("denim")) {
      trackKey = "denim";
    } else if (
      subAndFabric.includes("wool") ||
      subAndFabric.includes("flannel") ||
      subAndFabric.includes("tweed") ||
      subAndFabric.includes("crepe") ||
      subAndFabric.includes("tailored") ||
      subAndFabric.includes("pleated")
    ) {
      trackKey = "wool_trousers";
    } else {
      trackKey = "chinos";
    }
  } else if (g.category === "dress_jumpsuit") {
    trackKey = "chinos";
  }
  const b = cfg.careBudgets[trackKey] || cfg.careBudgets[g.category] || {
    maxWears: 1,
    restHours: 0,
    hangDryHours: 10,
  };
  return {
    maxWears: g.maxWearsOverride ?? b.maxWears,
    restHours: b.restHours,
    hangDryHours: b.hangDryHours,
  };
}

export function logOutfitWorn(
  garmentIds: string[],
  dayMode: string,
  signatureHash: string,
  briefWearOnly = false
): void {
  const ctx = getTenantContext();
  advanceLaundryTimers();
  const db = ctx.db;
  const now = new Date();
  const nowIso = now.toISOString();
  const byId = loadGarmentsById(ctx);

  db.prepare(
    `INSERT INTO wear_logs (worn_date, day_mode, signature_hash, garment_ids_json, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(nowIso.slice(0, 10), dayMode, signatureHash, JSON.stringify(garmentIds), nowIso);

  const upd = db.prepare(`
    UPDATE garments
    SET wears_since_wash = ?, total_wears = total_wears + 1, last_worn_at = ?,
        laundry_state = ?, state_changed_at = ?, ready_at = ?
    WHERE id = ?
  `);

  for (const id of garmentIds) {
    const g = byId.get(id);
    if (!g) continue;
    const budget = getBudgetForGarment(g);
    const nextWears = briefWearOnly ? g.wearsSinceWash : g.wearsSinceWash + 1;

    let nextState: LaundryState = "clean_ready";
    let readyAt: string | null = null;

    if (!briefWearOnly && nextWears >= budget.maxWears && g.category !== "footwear" && g.category !== "outerwear") {
      if (g.careLevel === "dry_clean_only" || g.careTrack === "wool_trousers" || g.category === "blazer_suit") {
        nextState = "dry_clean_queue";
      } else {
        nextState = "in_hamper";
      }
    } else if (budget.restHours > 0) {
      nextState = "airing_rest";
      readyAt = new Date(now.getTime() + budget.restHours * 3600 * 1000).toISOString();
    }

    upd.run(nextWears, nowIso, nextState, nowIso, readyAt, id);
  }

  if (loadConfig().features.tasteLearning) {
    adjustPairwiseAffinity(garmentIds, +0.25);
  }
  invalidateDbCache();
}

export function recordThermalFeedback(feedback: "too_cold" | "just_right" | "too_warm"): number {
  const cfg = loadConfig();
  const delta = feedback === "too_cold" ? +0.8 : feedback === "too_warm" ? -0.8 : 0;
  const nextOffset = Math.round(Math.max(-4, Math.min(4, cfg.location.thermalOffsetC + delta)) * 10) / 10;
  saveConfig({ location: { ...cfg.location, thermalOffsetC: nextOffset } });
  invalidateDbCache();
  return nextOffset;
}

export function transitionLaundryBatch(
  garmentIds: string[],
  action: "start_wash" | "mark_dry_ready" | "mark_ironed" | "toss_in_hamper" | "send_dry_clean" | "wash_day_reset"
): void {
  const ctx = getTenantContext();
  const db = ctx.db;
  const now = new Date();
  const nowIso = now.toISOString();

  if (action === "wash_day_reset") {
    db.prepare(`
      UPDATE garments
      SET laundry_state = 'clean_ready', wears_since_wash = 0, state_changed_at = ?, ready_at = NULL
      WHERE laundry_state IN ('in_hamper', 'hang_drying', 'needs_ironing', 'airing_rest')
    `).run(nowIso);
    invalidateDbCache();
    return;
  }

  advanceLaundryTimers();
  const byId = loadGarmentsById(ctx);
  const upd = db.prepare(`
    UPDATE garments
    SET laundry_state = ?, wears_since_wash = ?, state_changed_at = ?, ready_at = ?
    WHERE id = ?
  `);

  for (const id of garmentIds) {
    const g = byId.get(id);
    if (!g) continue;
    const budget = getBudgetForGarment(g);

    if (action === "start_wash") {
      const readyAt = new Date(now.getTime() + Math.max(1, budget.hangDryHours) * 3600 * 1000).toISOString();
      upd.run("hang_drying", 0, nowIso, readyAt, id);
    } else if (action === "mark_dry_ready") {
      const nextState: LaundryState = g.careLevel === "needs_iron" ? "needs_ironing" : "clean_ready";
      upd.run(nextState, 0, nowIso, null, id);
    } else if (action === "mark_ironed") {
      upd.run("clean_ready", 0, nowIso, null, id);
    } else if (action === "toss_in_hamper") {
      const dest: LaundryState =
        g.careLevel === "dry_clean_only" || g.careTrack === "wool_trousers" ? "dry_clean_queue" : "in_hamper";
      upd.run(dest, g.wearsSinceWash, nowIso, null, id);
    } else if (action === "send_dry_clean") {
      upd.run("dry_clean_queue", g.wearsSinceWash, nowIso, null, id);
    }
  }
  invalidateDbCache();
}

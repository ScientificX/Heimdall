import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nowMonotonicMs, statMtimeOrNull } from "../../core/stat-cache";
import { logError } from "../../observability/logger";
import type { EnrichmentItemDraft, Garment, VisionRetagQueueItem } from "../../../types";
import { invalidateContextCaches, safeJsonParse, type TenantDbContext } from "../context";
import { getDb, getTenantContext, invalidateDbCache } from "../pool";
import { rowToGarment } from "../rows";
import { advanceLaundryTimers } from "./laundry-and-wear";

/**
 * @module lib/db/repo/garments
 *
 * OWNS:
 *   Per-tenant `garments` CRUD, batch VLM metadata patching, atomic enrichment
 *   batch commit (+ draft-to-garment re-tag promotion), and `seed_catalog.json`
 *   garment mirror synchronization.
 *
 * COLLABORATORS:
 *   - Upstream: `../pool`, `../context`, `../rows`, `./laundry-and-wear`
 *   - Siblings: re-exported from `../index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - `BEGIN IMMEDIATE ... COMMIT` blocks must remain strictly synchronous (no `await`).
 *   - Every insert/VLM-patch helper updates `seed_catalog.json` + `ctx.lastSeedMtimeMs` in lockstep so `syncCatalogFromSeedIfChanged()` never wipes or resurrects garments.
 *   - Staging tables (`enrichment_batches`, `enrichment_draft_items`, `retag_queue`) never bump `getDbRevision()` on their own; `commitEnrichmentGarmentsAtomically()` bumps once when promoting to `garments`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Newly added garment vanishes after reload -> `appendGarmentsToSeedCatalog()` / `ctx.lastSeedMtimeMs`
 *   - Re-tag metadata reverts on restart -> `applyVlmPatchToSeedCatalog()`
 *   - Enrichment commit throws CONFLICT -> `enrichment_batches.status !== 'committing'`
 *
 * WARDROBE.DB <-> SEED_CATALOG.JSON <-> REVISION LOCKSTEP:
 *   insertGarmentsBatch / updateGarmentVlmFieldsBatch / commitEnrichmentGarmentsAtomically
 *     │
 *     ├── 1. BEGIN IMMEDIATE ──► mutate `garments` (+ promote staging rows) ──► COMMIT
 *     ├── 2. appendGarments / applyVlmPatch ──► atomic .tmp rename ──► update `ctx.lastSeedMtimeMs`
 *     └── 3. invalidateContextCaches(ctx) ──► clears garmentsCache + bumps `getDbRevision()`
 *   (NOTE: Staging-only writes in `enrichment/staging.ts` intentionally skip step 3!)
 */

const INSERT_GARMENT_SQL = `
  INSERT OR REPLACE INTO garments (
    id, name, brand, category, subcategory, primary_color, color_family,
    dominant_hex, oklch_json, undertone, value, swatches_json, pattern, fabric,
    fit_silhouette, sleeve_type, collar_type, care_level, care_track,
    formality, warmth, rain_safe, suede, office_friendly, status,
    laundry_state, wears_since_wash, max_wears_override, total_wears, cost_eur,
    last_worn_at, state_changed_at, ready_at, card_image, cutout_image, segmented, notes,
    twin_group, suit_group
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  )
`;

function bindGarmentInsertParams(g: Garment): Array<string | number | null> {
  return [
    g.id,
    g.name,
    g.brand,
    g.category,
    g.subcategory,
    g.primaryColor,
    g.colorFamily,
    g.dominantHex,
    JSON.stringify(g.oklch),
    g.undertone,
    g.value,
    JSON.stringify(g.swatches || []),
    g.pattern,
    g.fabric,
    g.fitSilhouette,
    g.sleeveType,
    g.collarType,
    g.careLevel,
    g.careTrack,
    g.formality,
    g.warmth,
    g.rainSafe ? 1 : 0,
    g.suede ? 1 : 0,
    g.officeFriendly ? 1 : 0,
    g.status || "owned",
    g.laundryState || "clean_ready",
    g.wearsSinceWash || 0,
    g.maxWearsOverride ?? null,
    g.totalWears || 0,
    g.costEur ?? null,
    g.lastWornAt ?? null,
    g.stateChangedAt ?? null,
    g.readyAt ?? null,
    g.cardImage,
    g.cutoutImage,
    g.segmented ? 1 : 0,
    g.notes || "",
    g.twinGroup ?? null,
    g.suitGroup ?? null,
  ];
}

export function getGarmentCount(): number {
  const ctx = getTenantContext();
  if (ctx.garmentsCache) return ctx.garmentsCache.length;
  const row = ctx.db.prepare("SELECT COUNT(*) AS cnt FROM garments").get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt || 0);
}

export function getAllGarments(): Garment[] {
  const ctx = getTenantContext();
  advanceLaundryTimers();
  if (ctx.garmentsCache) return ctx.garmentsCache;
  const rows = ctx.db
    .prepare("SELECT * FROM garments ORDER BY category, formality DESC, name ASC")
    .all() as Record<string, unknown>[];
  ctx.garmentsCache = rows.map(rowToGarment);
  return ctx.garmentsCache;
}

export function getGarmentById(id: string): Garment | null {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const row = getDb().prepare("SELECT * FROM garments WHERE id = ?").get(cleanId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToGarment(row) : null;
}

export function updateGarmentFields(
  id: string,
  patch: Partial<
    Pick<
      Garment,
      "name" | "status" | "laundryState" | "officeFriendly" | "formality" | "careLevel" | "costEur" | "twinGroup" | "suitGroup"
    >
  >
): void {
  const db = getDb();
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if (patch.name !== undefined) { sets.push("name = ?"); vals.push(patch.name); }
  if (patch.status !== undefined) { sets.push("status = ?"); vals.push(patch.status); }
  if (patch.laundryState !== undefined) {
    sets.push("laundry_state = ?");
    vals.push(patch.laundryState);
    if (patch.laundryState === "clean_ready") {
      sets.push("wears_since_wash = 0", "ready_at = NULL");
    }
  }
  if (patch.officeFriendly !== undefined) { sets.push("office_friendly = ?"); vals.push(patch.officeFriendly ? 1 : 0); }
  if (patch.formality !== undefined) { sets.push("formality = ?"); vals.push(patch.formality); }
  if (patch.careLevel !== undefined) { sets.push("care_level = ?"); vals.push(patch.careLevel); }
  if (patch.costEur !== undefined) { sets.push("cost_eur = ?"); vals.push(patch.costEur); }
  if (patch.twinGroup !== undefined) { sets.push("twin_group = ?"); vals.push(patch.twinGroup); }
  if (patch.suitGroup !== undefined) { sets.push("suit_group = ?"); vals.push(patch.suitGroup); }
  if (!sets.length) return;
  vals.push(id);
  db.prepare(`UPDATE garments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  invalidateDbCache();
}

export type GarmentVlmPatch = Partial<
  Pick<
    Garment,
    | "name"
    | "brand"
    | "category"
    | "subcategory"
    | "primaryColor"
    | "colorFamily"
    | "pattern"
    | "fabric"
    | "fitSilhouette"
    | "sleeveType"
    | "collarType"
    | "careLevel"
    | "careTrack"
    | "formality"
    | "warmth"
    | "rainSafe"
    | "suede"
    | "officeFriendly"
    | "notes"
  >
>;

function appendGarmentsToSeedCatalog(ctx: TenantDbContext, garments: Garment[]): void {
  if (!garments.length) return;
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (statMtimeOrNull(seedPath) === null) return;
  let tmp: string | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    const existingList: Garment[] = Array.isArray(raw.garments) ? raw.garments : [];
    const byId = new Map(existingList.map((item) => [item.id, item]));
    for (const g of garments) {
      byId.set(g.id, g);
    }
    raw.garments = Array.from(byId.values());
    tmp = `${seedPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf8");
    fs.renameSync(tmp, seedPath);
    tmp = null;
    const mtimeMs = statMtimeOrNull(seedPath);
    if (mtimeMs !== null) {
      ctx.lastSeedMtimeMs = mtimeMs;
      ctx.lastSeedStatCheckMs = nowMonotonicMs();
    }
  } catch (err) {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    logError({
      category: "db.lifecycle",
      event: "seed.garment_append_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed updating seed_catalog.json",
    });
  }
}

function applyVlmPatchToSeedCatalog(
  ctx: TenantDbContext,
  patchesById: Map<string, GarmentVlmPatch>
): void {
  if (patchesById.size === 0) return;
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (statMtimeOrNull(seedPath) === null) return;
  let tmp: string | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    const existingList: Garment[] = Array.isArray(raw.garments) ? raw.garments : [];
    let modified = false;
    raw.garments = existingList.map((item) => {
      const p = patchesById.get(item.id);
      if (!p) return item;
      modified = true;
      return {
        ...item,
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.brand !== undefined ? { brand: p.brand } : {}),
        ...(p.category !== undefined ? { category: p.category } : {}),
        ...(p.subcategory !== undefined ? { subcategory: p.subcategory } : {}),
        ...(p.primaryColor !== undefined ? { primaryColor: p.primaryColor } : {}),
        ...(p.colorFamily !== undefined ? { colorFamily: p.colorFamily } : {}),
        ...(p.pattern !== undefined ? { pattern: p.pattern } : {}),
        ...(p.fabric !== undefined ? { fabric: p.fabric } : {}),
        ...(p.fitSilhouette !== undefined ? { fitSilhouette: p.fitSilhouette } : {}),
        ...(p.sleeveType !== undefined ? { sleeveType: p.sleeveType } : {}),
        ...(p.collarType !== undefined ? { collarType: p.collarType } : {}),
        ...(p.careLevel !== undefined ? { careLevel: p.careLevel } : {}),
        ...(p.careTrack !== undefined ? { careTrack: p.careTrack } : {}),
        ...(p.formality !== undefined ? { formality: p.formality } : {}),
        ...(p.warmth !== undefined ? { warmth: p.warmth } : {}),
        ...(p.rainSafe !== undefined ? { rainSafe: p.rainSafe } : {}),
        ...(p.suede !== undefined ? { suede: p.suede } : {}),
        ...(p.officeFriendly !== undefined ? { officeFriendly: p.officeFriendly } : {}),
        ...(p.notes !== undefined ? { notes: p.notes } : {}),
      };
    });
    if (!modified) return;
    tmp = `${seedPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf8");
    fs.renameSync(tmp, seedPath);
    tmp = null;
    const mtimeMs = statMtimeOrNull(seedPath);
    if (mtimeMs !== null) {
      ctx.lastSeedMtimeMs = mtimeMs;
      ctx.lastSeedStatCheckMs = nowMonotonicMs();
    }
  } catch (err) {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    logError({
      category: "db.lifecycle",
      event: "seed.garment_vlm_patch_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed patching seed_catalog.json",
    });
  }
}

export function updateGarmentVlmFieldsBatch(
  updates: Array<{ id: string; patch: GarmentVlmPatch }>
): number {
  if (!updates.length) return 0;
  const ctx = getTenantContext();
  const db = ctx.db;
  const updatedPatches = new Map<string, GarmentVlmPatch>();

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { id, patch } of updates) {
      const sets: string[] = [];
      const vals: (string | number | null)[] = [];
      if (patch.name !== undefined) { sets.push("name = ?"); vals.push(patch.name); }
      if (patch.brand !== undefined) { sets.push("brand = ?"); vals.push(patch.brand); }
      if (patch.category !== undefined) { sets.push("category = ?"); vals.push(patch.category); }
      if (patch.subcategory !== undefined) { sets.push("subcategory = ?"); vals.push(patch.subcategory); }
      if (patch.primaryColor !== undefined) { sets.push("primary_color = ?"); vals.push(patch.primaryColor); }
      if (patch.colorFamily !== undefined) { sets.push("color_family = ?"); vals.push(patch.colorFamily); }
      if (patch.pattern !== undefined) { sets.push("pattern = ?"); vals.push(patch.pattern); }
      if (patch.fabric !== undefined) { sets.push("fabric = ?"); vals.push(patch.fabric); }
      if (patch.fitSilhouette !== undefined) { sets.push("fit_silhouette = ?"); vals.push(patch.fitSilhouette); }
      if (patch.sleeveType !== undefined) { sets.push("sleeve_type = ?"); vals.push(patch.sleeveType); }
      if (patch.collarType !== undefined) { sets.push("collar_type = ?"); vals.push(patch.collarType); }
      if (patch.careLevel !== undefined) { sets.push("care_level = ?"); vals.push(patch.careLevel); }
      if (patch.careTrack !== undefined) { sets.push("care_track = ?"); vals.push(patch.careTrack); }
      if (patch.formality !== undefined) { sets.push("formality = ?"); vals.push(patch.formality); }
      if (patch.warmth !== undefined) { sets.push("warmth = ?"); vals.push(patch.warmth); }
      if (patch.rainSafe !== undefined) { sets.push("rain_safe = ?"); vals.push(patch.rainSafe ? 1 : 0); }
      if (patch.suede !== undefined) { sets.push("suede = ?"); vals.push(patch.suede ? 1 : 0); }
      if (patch.officeFriendly !== undefined) { sets.push("office_friendly = ?"); vals.push(patch.officeFriendly ? 1 : 0); }
      if (patch.notes !== undefined) { sets.push("notes = ?"); vals.push(patch.notes); }
      if (!sets.length) continue;
      vals.push(id);
      const res = db.prepare(`UPDATE garments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
      if (Number(res.changes || 0) > 0) {
        updatedPatches.set(id, patch);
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

  if (updatedPatches.size > 0) {
    applyVlmPatchToSeedCatalog(ctx, updatedPatches);
    invalidateContextCaches(ctx);
  }
  return updatedPatches.size;
}

export function updateGarmentVlmFields(id: string, patch: GarmentVlmPatch): boolean {
  return updateGarmentVlmFieldsBatch([{ id, patch }]) > 0;
}

export function insertGarmentsBatch(garments: Garment[]): void {
  if (!garments.length) return;
  const ctx = getTenantContext();
  const db = ctx.db;
  const stmt = db.prepare(INSERT_GARMENT_SQL);

  db.exec("BEGIN");
  try {
    for (const g of garments) {
      stmt.run(...bindGarmentInsertParams(g));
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

  appendGarmentsToSeedCatalog(ctx, garments);
  invalidateContextCaches(ctx);
}

export function commitEnrichmentGarmentsAtomically(opts: {
  batchId: string;
  garments: Garment[];
  itemToGarmentId: Array<{ itemId: string; garmentId: string }>;
  stageLabel: string;
  updatedAt: string;
}): void {
  const ctx = getTenantContext();
  const db = ctx.db;
  const garmentById = new Map(opts.garments.map((g) => [g.id, g]));

  const insGarment = db.prepare(INSERT_GARMENT_SQL);
  const getDraft = db.prepare(
    "SELECT item_json FROM enrichment_draft_items WHERE batch_id = ? AND item_id = ?"
  );
  const updDraft = db.prepare(
    "UPDATE enrichment_draft_items SET status = 'committed', item_json = ?, updated_at = ? WHERE batch_id = ? AND item_id = ?"
  );
  const findDraftRetag = db.prepare(
    "SELECT id, payload_json, attempts, last_error, reason, queued_at FROM retag_queue WHERE target_type = 'draft_item' AND batch_id = ? AND item_id = ?"
  );
  const upsertPromotedRetag = db.prepare(`
    INSERT OR IGNORE INTO retag_queue (
      id, target_type, garment_id, batch_id, item_id, reason,
      attempts, last_error, payload_json, queued_at, updated_at
    ) VALUES (?, 'committed_garment', ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
  `);
  const delDraftRetag = db.prepare("DELETE FROM retag_queue WHERE id = ?");

  db.exec("BEGIN IMMEDIATE");
  try {
    const batchRow = db
      .prepare("SELECT status FROM enrichment_batches WHERE id = ?")
      .get(opts.batchId) as { status: string } | undefined;
    if (!batchRow) {
      throw new Error(`Enrichment job not found: ${opts.batchId}`);
    }
    if (batchRow.status !== "committing") {
      throw new Error(`CONFLICT: Enrichment job '${opts.batchId}' is in status '${batchRow.status}'.`);
    }

    for (const g of opts.garments) {
      insGarment.run(...bindGarmentInsertParams(g));
    }

    for (const { itemId, garmentId } of opts.itemToGarmentId) {
      const row = getDraft.get(opts.batchId, itemId) as { item_json: string } | undefined;
      if (row) {
        const parsed = safeJsonParse<EnrichmentItemDraft | null>(row.item_json, null);
        if (parsed) {
          parsed.committedGarmentId = garmentId;
          updDraft.run(JSON.stringify(parsed), opts.updatedAt, opts.batchId, itemId);
        }
      }

      const committed = garmentById.get(garmentId);
      if (committed) {
        const retagRows = findDraftRetag.all(opts.batchId, itemId) as Array<{
          id: string;
          payload_json: string;
          attempts: number;
          last_error: string | null;
          reason: string;
          queued_at: string;
        }>;
        for (const r of retagRows) {
          const prevPayload = safeJsonParse<Partial<VisionRetagQueueItem>>(r.payload_json, {});
          const promotedId = `garment:${committed.id}`;
          const promotedPayload: VisionRetagQueueItem = {
            id: promotedId,
            targetType: "committed_garment",
            garmentId: committed.id,
            name: committed.name,
            originalFilename: prevPayload.originalFilename,
            currentCategory: committed.category,
            currentSubcategory: committed.subcategory,
            cardImage: committed.cardImage,
            reason: r.reason || prevPayload.reason || "Fallback metadata",
            attempts: Number(r.attempts || 0),
            lastError: r.last_error ?? prevPayload.lastError,
            queuedAt: r.queued_at,
            updatedAt: opts.updatedAt,
          };
          upsertPromotedRetag.run(
            promotedId,
            committed.id,
            promotedPayload.reason,
            promotedPayload.attempts,
            promotedPayload.lastError ?? null,
            JSON.stringify(promotedPayload),
            promotedPayload.queuedAt,
            opts.updatedAt
          );
          delDraftRetag.run(r.id);
        }
      }
    }

    const committedIds = opts.garments.map((g) => g.id);
    db.prepare(`
      UPDATE enrichment_batches
      SET status = 'committed',
          stage_label = ?,
          committed_ids_json = ?,
          error = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'committing'
    `).run(opts.stageLabel, JSON.stringify(committedIds), opts.updatedAt, opts.batchId);

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  appendGarmentsToSeedCatalog(ctx, opts.garments);
  invalidateContextCaches(ctx);
}

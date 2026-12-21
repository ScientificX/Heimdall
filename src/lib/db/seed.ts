import fs from "node:fs";
import path from "node:path";
import { isWithinStatTtl, nowMonotonicMs, statMtimeOrNull } from "../core/stat-cache";
import { logError, logInfo } from "../observability/logger";
import type { Garment } from "../../types";
import { invalidateContextCaches, type TenantDbContext } from "./context";

export function syncCatalogFromSeedIfChanged(ctx: TenantDbContext): void {
  if (isWithinStatTtl(ctx.lastSeedStatCheckMs)) return;
  const { db, dataDir } = ctx;
  const seedPath = path.join(dataDir, "seed_catalog.json");
  const mtimeMs = statMtimeOrNull(seedPath);
  ctx.lastSeedStatCheckMs = nowMonotonicMs();
  if (mtimeMs === null) return;
  try {
    if (ctx.lastSeedMtimeMs > 0 && mtimeMs === ctx.lastSeedMtimeMs) return;

    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    const items: Garment[] = Array.isArray(raw.garments) ? raw.garments : [];
    const lookbooks = Array.isArray(raw.lookbooks) ? raw.lookbooks : [];

    // Upsert any newly added seed garments (INSERT OR IGNORE keeps live wear/laundry state untouched)
    const insertGarment = db.prepare(`
      INSERT OR IGNORE INTO garments (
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
    `);
    const insLb = db.prepare(`
      INSERT OR REPLACE INTO lookbooks (
        id, signature_hash, semantic_key, file_path, title, garment_ids_json, created_at, render_meta_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const now = new Date().toISOString();
    const existingRows = db
      .prepare("SELECT id, created_at, render_meta_json FROM lookbooks")
      .all() as Array<{ id: string; created_at: string | null; render_meta_json: string | null }>;
    const existingLb = new Map(
      existingRows.map((r) => [
        String(r.id),
        {
          createdAt: r.created_at ? String(r.created_at) : null,
          renderMetaJson: r.render_meta_json ? String(r.render_meta_json) : null,
        },
      ])
    );
    db.exec("BEGIN");
    for (const g of items) {
      insertGarment.run(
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
        g.status,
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
        g.suitGroup ?? null
      );
    }
    for (const lb of lookbooks) {
      const prev = existingLb.get(String(lb.id));
      const createdAt =
        typeof lb.createdAt === "string" && lb.createdAt.trim()
          ? lb.createdAt
          : prev?.createdAt || now;
      const renderMetaJson =
        lb.renderMeta !== undefined
          ? lb.renderMeta
            ? JSON.stringify(lb.renderMeta)
            : null
          : (prev?.renderMetaJson ?? null);
      insLb.run(
        lb.id,
        lb.signatureHash || null,
        lb.semanticKey,
        lb.filePath,
        lb.title || lb.id,
        JSON.stringify(lb.garmentIds || []),
        createdAt,
        renderMetaJson
      );
    }
    db.exec("COMMIT");
    if (ctx.lastSeedMtimeMs === 0) {
      logInfo({
        category: "db.lifecycle",
        event: "seed.hydrated",
        ok: true,
        meta: { garments: items.length, lookbooks: lookbooks.length },
      });
    }
    ctx.lastSeedMtimeMs = mtimeMs;
    ctx.lastSeedStatCheckMs = nowMonotonicMs();
    invalidateContextCaches(ctx);
  } catch (err) {
    logError({
      category: "db.lifecycle",
      event: "seed.sync_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed to sync seed_catalog.json",
    });
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
  }
}


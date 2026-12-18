import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isValidSignatureHash } from "../antigravity/security";
import { getDataDir, loadConfig, saveConfig } from "../core/config";
import { logError, logInfo } from "../observability/logger";
import { CALIBRATION_LANE_ORDER } from "../../shared/taste-lanes";
import type {
  ArchivedCombination,
  ArchivedFilter,
  BakeQueueItem,
  CalibrationLaneId,
  DayMode,
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  Garment,
  LaundryState,
  LookbookRenderMeta,
  TasteDuelChoice,
  VisionRetagQueueItem,
  VisionRetagQueueState,
} from "../../types";

interface TenantDbContext {
  dataDir: string;
  db: DatabaseSync;
  revision: number;
  lastSeedMtimeMs: number;
  lastTimerCheckMs: number;
  garmentsCache: Garment[] | null;
  lookbooksCache: LookbookEntry[] | null;
  affinityCache: Map<string, number> | null;
  archivedCache: ArchivedCombination[] | null;
}

const TENANT_POOL_GLOBAL = "__heimdallTenantDbPool";
const TENANT_REV_GLOBAL = "__heimdallNextTenantRev";
const MAX_OPEN_TENANT_DBS = 16;

function nextTenantRevision(): number {
  const g = globalThis as unknown as Record<string, number | undefined>;
  const next = (g[TENANT_REV_GLOBAL] ?? 0) + 1;
  g[TENANT_REV_GLOBAL] = next;
  return next;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getTenantDbPool(): Map<string, TenantDbContext> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, TenantDbContext> | undefined
  >;
  if (!g[TENANT_POOL_GLOBAL]) {
    g[TENANT_POOL_GLOBAL] = new Map();
  }
  return g[TENANT_POOL_GLOBAL]!;
}

function invalidateContextCaches(ctx: TenantDbContext): void {
  ctx.revision = nextTenantRevision();
  ctx.garmentsCache = null;
  ctx.lookbooksCache = null;
  ctx.affinityCache = null;
  ctx.archivedCache = null;
}

export function closeTenantDb(dataDir: string): void {
  const key = path.resolve(dataDir);
  const pool = getTenantDbPool();
  const ctx = pool.get(key);
  if (ctx) {
    pool.delete(key);
    try {
      ctx.db.close();
    } catch {
      // ignore close error
    }
  }
}

export function closeAllTenantDbs(): void {
  const pool = getTenantDbPool();
  for (const ctx of pool.values()) {
    try {
      ctx.db.close();
    } catch {
      // ignore close error
    }
  }
  pool.clear();
}

function getTenantContext(): TenantDbContext {
  const dataDir = path.resolve(getDataDir());
  const pool = getTenantDbPool();
  const existing = pool.get(dataDir);
  if (existing) {
    pool.delete(dataDir);
    pool.set(dataDir, existing);
    syncCatalogFromSeedIfChanged(existing);
    return existing;
  }

  if (pool.size >= MAX_OPEN_TENANT_DBS) {
    const oldestKey = pool.keys().next().value;
    if (oldestKey) {
      const oldest = pool.get(oldestKey);
      pool.delete(oldestKey);
      if (oldest) {
        try {
          oldest.db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "wardrobe.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS garments (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      brand TEXT,
      category TEXT NOT NULL,
      subcategory TEXT NOT NULL,
      primary_color TEXT NOT NULL,
      color_family TEXT NOT NULL,
      dominant_hex TEXT NOT NULL,
      oklch_json TEXT NOT NULL,
      undertone TEXT NOT NULL,
      value TEXT NOT NULL,
      swatches_json TEXT NOT NULL,
      pattern TEXT NOT NULL,
      fabric TEXT NOT NULL,
      fit_silhouette TEXT NOT NULL,
      sleeve_type TEXT NOT NULL,
      collar_type TEXT NOT NULL,
      care_level TEXT NOT NULL,
      care_track TEXT NOT NULL,
      formality INTEGER NOT NULL,
      warmth INTEGER NOT NULL,
      rain_safe INTEGER NOT NULL,
      suede INTEGER NOT NULL,
      office_friendly INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'owned',
      laundry_state TEXT NOT NULL DEFAULT 'clean_ready',
      wears_since_wash INTEGER NOT NULL DEFAULT 0,
      max_wears_override INTEGER,
      total_wears INTEGER NOT NULL DEFAULT 0,
      cost_eur REAL,
      last_worn_at TEXT,
      state_changed_at TEXT,
      ready_at TEXT,
      card_image TEXT NOT NULL,
      cutout_image TEXT NOT NULL,
      segmented INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      twin_group TEXT,
      suit_group TEXT
    );

    CREATE TABLE IF NOT EXISTS lookbooks (
      id TEXT PRIMARY KEY,
      signature_hash TEXT,
      semantic_key TEXT NOT NULL,
      file_path TEXT NOT NULL,
      title TEXT NOT NULL,
      garment_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wear_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worn_date TEXT NOT NULL,
      day_mode TEXT NOT NULL,
      signature_hash TEXT NOT NULL,
      garment_ids_json TEXT NOT NULL,
      thermal_feedback TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairwise_affinity (
      pair_key TEXT PRIMARY KEY,
      item_a TEXT NOT NULL,
      item_b TEXT NOT NULL,
      score REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS archived_combinations (
      signature_hash TEXT PRIMARY KEY,
      twin_signature TEXT NOT NULL,
      semantic_key TEXT NOT NULL,
      title TEXT NOT NULL,
      day_mode TEXT NOT NULL,
      garment_ids_json TEXT NOT NULL,
      lookbook_image TEXT,
      reason TEXT NOT NULL DEFAULT '',
      archived_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS taste_calibrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      round_index INTEGER NOT NULL,
      axis_focus TEXT NOT NULL,
      left_hash TEXT NOT NULL,
      right_hash TEXT NOT NULL,
      choice TEXT NOT NULL,
      lane TEXT NOT NULL DEFAULT 'all',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS taste_calibration_affinity_deltas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      lane TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      delta REAL NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bake_queue (
      signature_hash TEXT PRIMARY KEY,
      semantic_key TEXT NOT NULL,
      title TEXT NOT NULL,
      day_mode TEXT NOT NULL,
      garment_ids_json TEXT NOT NULL,
      reference_paths_json TEXT NOT NULL,
      prompt TEXT NOT NULL,
      queued_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS enrichment_batches (
      id TEXT PRIMARY KEY,
      user_slug TEXT NOT NULL,
      style_pack TEXT NOT NULL,
      status TEXT NOT NULL,
      stage_label TEXT NOT NULL DEFAULT '',
      enable_vlm_tagging INTEGER NOT NULL DEFAULT 1,
      seg_method TEXT NOT NULL DEFAULT 'auto',
      tagging_done INTEGER NOT NULL DEFAULT 0,
      total_items INTEGER NOT NULL DEFAULT 0,
      processed_items INTEGER NOT NULL DEFAULT 0,
      sheet_image_paths_json TEXT NOT NULL DEFAULT '[]',
      committed_ids_json TEXT NOT NULL DEFAULT '[]',
      vlm_model_used TEXT,
      vlm_warning TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS enrichment_draft_items (
      batch_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      rotation_cw INTEGER NOT NULL DEFAULT 0,
      card_rotated INTEGER NOT NULL DEFAULT 0,
      item_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, item_id),
      FOREIGN KEY (batch_id) REFERENCES enrichment_batches(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_enrichment_drafts_batch_order
      ON enrichment_draft_items(batch_id, sort_order ASC);

    CREATE TABLE IF NOT EXISTS retag_queue (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      garment_id TEXT,
      batch_id TEXT,
      item_id TEXT,
      reason TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      payload_json TEXT NOT NULL,
      queued_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS retag_queue_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      running INTEGER NOT NULL DEFAULT 0,
      processed INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      model_used TEXT,
      last_run_at TEXT,
      last_error TEXT
    );
  `);
  const calCols = db.prepare("PRAGMA table_info(taste_calibrations)").all() as { name: string }[];
  if (!calCols.some((c) => c.name === "lane")) {
    db.exec("ALTER TABLE taste_calibrations ADD COLUMN lane TEXT NOT NULL DEFAULT 'all'");
  }
  const garmentCols = db.prepare("PRAGMA table_info(garments)").all() as { name: string }[];
  if (!garmentCols.some((c) => c.name === "twin_group")) {
    db.exec("ALTER TABLE garments ADD COLUMN twin_group TEXT");
  }
  if (!garmentCols.some((c) => c.name === "suit_group")) {
    db.exec("ALTER TABLE garments ADD COLUMN suit_group TEXT");
  }
  const lbCols = db.prepare("PRAGMA table_info(lookbooks)").all() as { name: string }[];
  if (!lbCols.some((c) => c.name === "render_meta_json")) {
    db.exec("ALTER TABLE lookbooks ADD COLUMN render_meta_json TEXT");
  }
  // Idempotent baseline twin & suit group backfill for Magio's v1.5 catalog (no-op on new tenants)
  db.exec(`
    UPDATE garments SET twin_group = 'ct_white_twill_classic'
      WHERE twin_group IS NULL AND id IN ('ct_white_twill_classic', 'ct_white_twill_point', 'ct_white_royal_oxford', 'chat_marco_capelli_white');
    UPDATE garments SET twin_group = 'zip_094'
      WHERE twin_group IS NULL AND id IN ('zip_094', 'zip_097', 'zip_098', 'zip_099');
    UPDATE garments SET twin_group = 'ct_black_pique_polo'
      WHERE twin_group IS NULL AND id IN ('ct_black_pique_polo', 'zip_109');
    UPDATE garments SET suit_group = 'navy_tailored_suit'
      WHERE suit_group IS NULL AND id IN ('zip_037', 'zip_023', 'zip_063');
  `);

  const ctx: TenantDbContext = {
    dataDir,
    db,
    revision: nextTenantRevision(),
    lastSeedMtimeMs: 0,
    lastTimerCheckMs: 0,
    garmentsCache: null,
    lookbooksCache: null,
    affinityCache: null,
    archivedCache: null,
  };
  pool.set(dataDir, ctx);
  migrateLegacyBakeQueueIfNeeded(db, dataDir);
  migrateLegacyEnrichmentJobsIfNeeded(db, dataDir);
  migrateLegacyRetagQueueIfNeeded(db, dataDir);
  syncCatalogFromSeedIfChanged(ctx);
  return ctx;
}

function migrateLegacyBakeQueueIfNeeded(db: DatabaseSync, dataDir: string): void {
  const legacyPath = path.join(dataDir, "bake_queue.json");
  if (!fs.existsSync(legacyPath)) return;
  try {
    const cntRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM bake_queue")
      .get() as { cnt: number };
    if (Number(cntRow?.cnt || 0) > 0) return;

    const raw = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    if (!Array.isArray(raw)) return;

    const valid = raw.filter(
      (item): item is BakeQueueItem =>
        Boolean(item) &&
        typeof item === "object" &&
        isValidSignatureHash((item as BakeQueueItem).signatureHash) &&
        typeof (item as BakeQueueItem).title === "string" &&
        typeof (item as BakeQueueItem).prompt === "string" &&
        typeof (item as BakeQueueItem).semanticKey === "string" &&
        typeof (item as BakeQueueItem).dayMode === "string" &&
        typeof (item as BakeQueueItem).queuedAt === "string" &&
        Array.isArray((item as BakeQueueItem).garmentIds) &&
        Array.isArray((item as BakeQueueItem).referencePaths)
    );

    if (valid.length > 0) {
      const ins = db.prepare(`
        INSERT OR IGNORE INTO bake_queue (
          signature_hash, semantic_key, title, day_mode,
          garment_ids_json, reference_paths_json, prompt, queued_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (let i = valid.length - 1; i >= 0; i -= 1) {
          const item = valid[i];
          ins.run(
            item.signatureHash,
            item.semanticKey,
            item.title,
            item.dayMode,
            JSON.stringify(item.garmentIds),
            JSON.stringify(item.referencePaths),
            item.prompt,
            item.queuedAt
          );
        }
        db.exec("COMMIT");
      } catch (txErr) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw txErr;
      }
    }

    let migratedPath = `${legacyPath}.migrated`;
    if (fs.existsSync(migratedPath)) {
      migratedPath = `${legacyPath}.migrated.${Date.now()}`;
    }
    fs.renameSync(legacyPath, migratedPath);
  } catch (err) {
    logError({
      category: "db.lifecycle",
      event: "bake_queue.migration_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed migrating legacy bake_queue.json",
    });
  }
}

function renameLegacyFileMigrated(legacyPath: string): void {
  let migratedPath = `${legacyPath}.migrated`;
  if (fs.existsSync(migratedPath)) {
    migratedPath = `${legacyPath}.migrated.${Date.now()}`;
  }
  fs.renameSync(legacyPath, migratedPath);
}

function migrateLegacyEnrichmentJobsIfNeeded(db: DatabaseSync, dataDir: string): void {
  const legacyPath = path.join(dataDir, "enrichment_jobs.json");
  if (!fs.existsSync(legacyPath)) return;
  try {
    const cntRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM enrichment_batches")
      .get() as { cnt: number };
    if (Number(cntRow?.cnt || 0) > 0) return;

    const raw = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    if (!Array.isArray(raw)) return;

    const valid = raw.filter(
      (job): job is EnrichmentJobRecord =>
        Boolean(job) &&
        typeof job === "object" &&
        typeof (job as EnrichmentJobRecord).jobId === "string" &&
        (job as EnrichmentJobRecord).jobId.trim().length > 0 &&
        Array.isArray((job as EnrichmentJobRecord).items)
    );

    if (valid.length > 0) {
      const insBatch = db.prepare(`
        INSERT OR IGNORE INTO enrichment_batches (
          id, user_slug, style_pack, status, stage_label, enable_vlm_tagging,
          seg_method, tagging_done, total_items, processed_items,
          sheet_image_paths_json, committed_ids_json, vlm_model_used,
          vlm_warning, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insItem = db.prepare(`
        INSERT OR IGNORE INTO enrichment_draft_items (
          batch_id, item_id, sort_order, status, rotation_cw, card_rotated, item_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const nowIso = new Date().toISOString();

      db.exec("BEGIN IMMEDIATE");
      try {
        for (const job of valid) {
          const createdAt = typeof job.createdAt === "string" && job.createdAt ? job.createdAt : nowIso;
          const updatedAt = typeof job.updatedAt === "string" && job.updatedAt ? job.updatedAt : createdAt;
          const enableVlm = job.enableVlmTagging !== false;
          const taggingDone =
            !enableVlm ||
            job.status === "segmenting" ||
            job.status === "awaiting_review" ||
            job.status === "committing" ||
            job.status === "committed" ||
            (job.items.length > 0 && job.items.every((it) => it.tagSource === "vlm"))
              ? 1
              : 0;

          insBatch.run(
            job.jobId,
            String(job.userSlug || ""),
            String(job.stylePack || "menswear"),
            String(job.status || "failed"),
            String(job.stageLabel || ""),
            enableVlm ? 1 : 0,
            String(job.segMethod || "auto"),
            taggingDone,
            Number(job.totalItems ?? job.items.length ?? 0),
            Number(job.processedItems ?? 0),
            JSON.stringify(Array.isArray(job.sheetImagePaths) ? job.sheetImagePaths : []),
            JSON.stringify(Array.isArray(job.committedIds) ? job.committedIds : []),
            job.vlmModelUsed ? String(job.vlmModelUsed) : null,
            job.vlmWarning ? String(job.vlmWarning) : null,
            job.error ? String(job.error) : null,
            createdAt,
            updatedAt
          );

          for (let idx = 0; idx < job.items.length; idx++) {
            const it = job.items[idx] as EnrichmentItemDraft;
            if (!it || typeof it.itemId !== "string" || !it.itemId) continue;
            const cardRotated = Boolean(
              it.cardRotated || it.segmented || Number(it.imageVersion || 1) > 1
            );
            const normalizedItem: EnrichmentItemDraft = {
              ...it,
              cardRotated,
            };
            const itemStatus = it.committedGarmentId
              ? "committed"
              : it.segmented
                ? "segmented"
                : "pending";
            insItem.run(
              job.jobId,
              it.itemId,
              idx,
              itemStatus,
              Number(it.rotationCw || 0),
              cardRotated ? 1 : 0,
              JSON.stringify(normalizedItem),
              updatedAt
            );
          }
        }
        db.exec("COMMIT");
      } catch (txErr) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw txErr;
      }
    }

    renameLegacyFileMigrated(legacyPath);
  } catch (err) {
    logError({
      category: "db.lifecycle",
      event: "enrichment_jobs.migration_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed migrating legacy enrichment_jobs.json",
    });
  }
}

function migrateLegacyRetagQueueIfNeeded(db: DatabaseSync, dataDir: string): void {
  const legacyPath = path.join(dataDir, "retag_queue.json");
  if (!fs.existsSync(legacyPath)) return;
  try {
    const cntRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM retag_queue")
      .get() as { cnt: number };
    const metaRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM retag_queue_meta")
      .get() as { cnt: number };
    if (Number(cntRow?.cnt || 0) > 0 || Number(metaRow?.cnt || 0) > 0) return;

    const parsed = JSON.parse(fs.readFileSync(legacyPath, "utf8")) as Partial<VisionRetagQueueState>;
    if (!parsed || typeof parsed !== "object") return;

    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const validItems = rawItems.filter(
      (it): it is VisionRetagQueueItem =>
        Boolean(it) && typeof it === "object" && typeof (it as VisionRetagQueueItem).id === "string"
    );
    const nowIso = new Date().toISOString();

    const insItem = db.prepare(`
      INSERT OR IGNORE INTO retag_queue (
        id, target_type, garment_id, batch_id, item_id, reason,
        attempts, last_error, payload_json, queued_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insMeta = db.prepare(`
      INSERT OR REPLACE INTO retag_queue_meta (
        id, running, processed, total, updated_count, failed_count,
        model_used, last_run_at, last_error
      ) VALUES (1, 0, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const it of validItems) {
        insItem.run(
          it.id,
          it.targetType === "draft_item" ? "draft_item" : "committed_garment",
          it.garmentId ?? null,
          it.jobId ?? null,
          it.itemId ?? null,
          String(it.reason || ""),
          Number(it.attempts || 0),
          it.lastError ? String(it.lastError) : null,
          JSON.stringify(it),
          typeof it.queuedAt === "string" && it.queuedAt ? it.queuedAt : nowIso,
          typeof it.updatedAt === "string" && it.updatedAt ? it.updatedAt : nowIso
        );
      }
      insMeta.run(
        Number(parsed.processed || 0),
        Number(parsed.total || 0),
        Number(parsed.updatedCount || 0),
        Number(parsed.failedCount || 0),
        parsed.modelUsed ? String(parsed.modelUsed) : null,
        parsed.lastRunAt ? String(parsed.lastRunAt) : null,
        parsed.lastError ? String(parsed.lastError) : null
      );
      db.exec("COMMIT");
    } catch (txErr) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw txErr;
    }

    renameLegacyFileMigrated(legacyPath);
  } catch (err) {
    logError({
      category: "db.lifecycle",
      event: "retag_queue.migration_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed migrating legacy retag_queue.json",
    });
  }
}

export function getDbRevision(): number {
  return getTenantContext().revision;
}

export function invalidateDbCache(): void {
  invalidateContextCaches(getTenantContext());
}

export function getDb(): DatabaseSync {
  return getTenantContext().db;
}

function syncCatalogFromSeedIfChanged(ctx: TenantDbContext): void {
  const { db, dataDir } = ctx;
  const seedPath = path.join(dataDir, "seed_catalog.json");
  if (!fs.existsSync(seedPath)) return;
  try {
    const stat = fs.statSync(seedPath);
    if (ctx.lastSeedMtimeMs > 0 && stat.mtimeMs === ctx.lastSeedMtimeMs) return;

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
    ctx.lastSeedMtimeMs = stat.mtimeMs;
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

function rowToGarment(r: Record<string, unknown>): Garment {
  return {
    id: String(r.id),
    name: String(r.name),
    brand: r.brand ? String(r.brand) : null,
    category: r.category as Garment["category"],
    subcategory: String(r.subcategory),
    primaryColor: String(r.primary_color),
    colorFamily: r.color_family as Garment["colorFamily"],
    dominantHex: String(r.dominant_hex),
    oklch: safeJsonParse(r.oklch_json, { L: 0.5, C: 0.02, H: 0 }),
    undertone: r.undertone as Garment["undertone"],
    value: r.value as Garment["value"],
    swatches: safeJsonParse(r.swatches_json, []),
    pattern: r.pattern as Garment["pattern"],
    fabric: String(r.fabric),
    fitSilhouette: r.fit_silhouette as Garment["fitSilhouette"],
    sleeveType: r.sleeve_type as Garment["sleeveType"],
    collarType: String(r.collar_type),
    careLevel: r.care_level as Garment["careLevel"],
    careTrack: String(r.care_track),
    formality: Number(r.formality),
    warmth: Number(r.warmth),
    rainSafe: Boolean(r.rain_safe),
    suede: Boolean(r.suede),
    officeFriendly: Boolean(r.office_friendly),
    status: r.status as Garment["status"],
    laundryState: r.laundry_state as LaundryState,
    wearsSinceWash: Number(r.wears_since_wash || 0),
    maxWearsOverride: r.max_wears_override !== null ? Number(r.max_wears_override) : null,
    totalWears: Number(r.total_wears || 0),
    costEur: r.cost_eur !== null ? Number(r.cost_eur) : null,
    lastWornAt: r.last_worn_at ? String(r.last_worn_at) : null,
    stateChangedAt: r.state_changed_at ? String(r.state_changed_at) : null,
    readyAt: r.ready_at ? String(r.ready_at) : null,
    cardImage: String(r.card_image),
    cutoutImage: String(r.cutout_image),
    segmented: Boolean(r.segmented),
    notes: String(r.notes || ""),
    twinGroup: r.twin_group ? String(r.twin_group) : null,
    suitGroup: r.suit_group ? String(r.suit_group) : null,
  };
}

/** Auto-advance time-elapsed airing_rest and hang_drying timers (throttled to once every 30s) */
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

export function getAllGarments(): Garment[] {
  const ctx = getTenantContext();
  advanceLaundryTimers();
  if (ctx.garmentsCache) return ctx.garmentsCache;
  const rows = ctx.db.prepare("SELECT * FROM garments ORDER BY category, formality DESC, name ASC").all() as Record<
    string,
    unknown
  >[];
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
  const db = getDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const all = getAllGarments();
  const byId = new Map(all.map((g) => [g.id, g]));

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

export function recordThermalFeedback(feedback: "too_cold" | "just_right" | "too_warm"): number {
  const cfg = loadConfig();
  const delta = feedback === "too_cold" ? +0.8 : feedback === "too_warm" ? -0.8 : 0;
  const nextOffset = Math.round(Math.max(-4, Math.min(4, cfg.location.thermalOffsetC + delta)) * 10) / 10;
  saveConfig({ location: { ...cfg.location, thermalOffsetC: nextOffset } });
  invalidateDbCache();
  return nextOffset;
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

export interface LookbookEntry {
  id: string;
  signatureHash: string | null;
  semanticKey: string;
  filePath: string;
  title: string;
  garmentIds: string[];
  createdAt?: string | null;
  renderMeta?: LookbookRenderMeta | null;
}

function exactGarmentSetKey(garmentIds: string[]): string {
  return Array.from(new Set(garmentIds.map((id) => String(id || "").trim()).filter(Boolean)))
    .sort()
    .join(",");
}

function syncLookbooksToSeedCatalog(
  ctx: TenantDbContext,
  opts: { upsert?: LookbookEntry[]; removeIds?: Set<string> }
): void {
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (!fs.existsSync(seedPath)) return;
  let tmp: string | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    let list: LookbookEntry[] = Array.isArray(raw.lookbooks) ? raw.lookbooks : [];
    if (opts.removeIds && opts.removeIds.size > 0) {
      list = list.filter((lb) => !opts.removeIds!.has(String(lb.id)));
    }
    if (opts.upsert && opts.upsert.length > 0) {
      for (const entry of opts.upsert) {
        const sanitized: LookbookEntry = {
          id: entry.id,
          signatureHash: entry.signatureHash,
          semanticKey: entry.semanticKey,
          filePath: entry.filePath,
          title: entry.title,
          garmentIds: entry.garmentIds,
          ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
          ...(entry.renderMeta !== undefined ? { renderMeta: entry.renderMeta } : {}),
        };
        const idx = list.findIndex((lb) => lb.id === sanitized.id);
        if (idx >= 0) {
          list[idx] = sanitized;
        } else {
          list.push(sanitized);
        }
      }
    }
    raw.lookbooks = list;
    tmp = `${seedPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf8");
    fs.renameSync(tmp, seedPath);
    tmp = null;
    ctx.lastSeedMtimeMs = fs.statSync(seedPath).mtimeMs;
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
      event: "seed.sync_lookbooks_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed syncing lookbooks to seed_catalog.json",
    });
  }
}

function upsertLookbooksInTx(
  db: DatabaseSync,
  entries: LookbookEntry[],
  replaceMatching: boolean
): { supersededIds: string[]; supersededFilePaths: string[] } {
  const supersededIdSet = new Set<string>();
  const candidateOldPaths = new Set<string>();

  if (replaceMatching && entries.length > 0) {
    const existingRows = db
      .prepare("SELECT id, signature_hash, file_path, garment_ids_json FROM lookbooks")
      .all() as Array<{
      id: string;
      signature_hash: string | null;
      file_path: string;
      garment_ids_json: string;
    }>;
    const incomingIds = new Set(entries.map((e) => e.id));

    for (const entry of entries) {
      const entryExactKey = exactGarmentSetKey(entry.garmentIds);
      for (const row of existingRows) {
        const rowId = String(row.id);
        const rowPath = row.file_path ? String(row.file_path) : "";
        if (rowId === entry.id) {
          if (rowPath && rowPath !== entry.filePath) {
            candidateOldPaths.add(rowPath);
          }
          continue;
        }
        if (incomingIds.has(rowId)) continue;
        const rowHash = row.signature_hash ? String(row.signature_hash) : null;
        const hashMatches = Boolean(entry.signatureHash && rowHash === entry.signatureHash);
        const legacySetMatches =
          !rowHash &&
          entry.garmentIds.length > 0 &&
          exactGarmentSetKey(safeJsonParse<string[]>(row.garment_ids_json, [])) === entryExactKey;
        if (hashMatches || legacySetMatches) {
          supersededIdSet.add(rowId);
          if (rowPath) {
            candidateOldPaths.add(rowPath);
          }
        }
      }
    }

    if (supersededIdSet.size > 0) {
      const delLb = db.prepare("DELETE FROM lookbooks WHERE id = ?");
      for (const id of supersededIdSet) {
        delLb.run(id);
      }
    }
  }

  const insLb = db.prepare(`
    INSERT OR REPLACE INTO lookbooks (
      id, signature_hash, semantic_key, file_path, title, garment_ids_json, created_at, render_meta_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const fallbackNow = new Date().toISOString();
  for (const entry of entries) {
    insLb.run(
      entry.id,
      entry.signatureHash,
      entry.semanticKey,
      entry.filePath,
      entry.title,
      JSON.stringify(entry.garmentIds),
      entry.createdAt || fallbackNow,
      entry.renderMeta ? JSON.stringify(entry.renderMeta) : null
    );
  }

  let supersededFilePaths: string[] = [];
  if (candidateOldPaths.size > 0) {
    const remainingRows = db
      .prepare("SELECT DISTINCT file_path FROM lookbooks")
      .all() as Array<{ file_path: string }>;
    const remainingPaths = new Set(remainingRows.map((r) => String(r.file_path)));
    supersededFilePaths = Array.from(candidateOldPaths).filter((p) => !remainingPaths.has(p));
  }

  return {
    supersededIds: Array.from(supersededIdSet),
    supersededFilePaths,
  };
}

export function getAllLookbooks(): LookbookEntry[] {
  const ctx = getTenantContext();
  if (ctx.lookbooksCache) return ctx.lookbooksCache;
  // Sort newest created_at first; preserve rowid ASC tie-break for equal-timestamp batch-seeded duplicates.
  const rows = ctx.db
    .prepare("SELECT * FROM lookbooks ORDER BY created_at DESC, rowid ASC")
    .all() as Record<string, unknown>[];
  ctx.lookbooksCache = rows.map((r) => ({
    id: String(r.id),
    signatureHash: r.signature_hash ? String(r.signature_hash) : null,
    semanticKey: String(r.semantic_key),
    filePath: String(r.file_path),
    title: String(r.title),
    garmentIds: safeJsonParse<string[]>(r.garment_ids_json, []),
    createdAt: r.created_at ? String(r.created_at) : null,
    renderMeta: safeJsonParse<LookbookRenderMeta | null>(r.render_meta_json, null),
  }));
  return ctx.lookbooksCache;
}

export function saveLookbookEntry(
  entry: LookbookEntry,
  options?: { replaceMatching?: boolean }
): { supersededIds: string[]; supersededFilePaths: string[] } {
  const db = getDb();
  const normalized: LookbookEntry = {
    ...entry,
    createdAt: entry.createdAt || new Date().toISOString(),
    renderMeta: entry.renderMeta ?? null,
  };
  let result: { supersededIds: string[]; supersededFilePaths: string[] } = {
    supersededIds: [],
    supersededFilePaths: [],
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    result = upsertLookbooksInTx(db, [normalized], Boolean(options?.replaceMatching));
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
  return result;
}

export function getTodayLiveRendersCount(): number {
  const db = getDb();
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM lookbooks WHERE id LIKE 'live_%' AND created_at >= ?")
    .get(todayPrefix) as { cnt: number };
  return Number(row?.cnt || 0);
}

export function appendLookbookToSeedCatalog(entry: LookbookEntry): void {
  const ctx = getTenantContext();
  syncLookbooksToSeedCatalog(ctx, { upsert: [entry] });
  invalidateContextCaches(ctx);
}

export function commitLookbooksAndDequeueBatch(
  entries: LookbookEntry[],
  signatureHashesToDequeue: string[],
  options?: { replaceMatching?: boolean }
): { supersededIds: string[]; supersededFilePaths: string[] } {
  if (entries.length === 0 && signatureHashesToDequeue.length === 0) {
    return { supersededIds: [], supersededFilePaths: [] };
  }
  const ctx = getTenantContext();
  const db = ctx.db;
  const nowIso = new Date().toISOString();
  const normalized = entries.map((entry) => ({
    ...entry,
    createdAt: entry.createdAt || nowIso,
    renderMeta: entry.renderMeta ?? null,
  }));

  const delQueue = db.prepare("DELETE FROM bake_queue WHERE signature_hash = ?");
  let result: { supersededIds: string[]; supersededFilePaths: string[] } = {
    supersededIds: [],
    supersededFilePaths: [],
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    if (normalized.length > 0) {
      result = upsertLookbooksInTx(db, normalized, Boolean(options?.replaceMatching));
    }
    for (const hash of signatureHashesToDequeue) {
      if (hash) delQueue.run(hash);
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

  if (normalized.length > 0 || result.supersededIds.length > 0) {
    syncLookbooksToSeedCatalog(ctx, {
      upsert: normalized,
      removeIds: new Set(result.supersededIds),
    });
  }
  invalidateContextCaches(ctx);
  return result;
}

export function deleteLookbook(target: {
  id?: string;
  signatureHash?: string;
}): { deletedIds: string[]; deletedFilePaths: string[] } {
  const cleanId = target.id ? String(target.id).trim() : "";
  const cleanHash = target.signatureHash ? String(target.signatureHash).trim() : "";
  if (!cleanId && !cleanHash) {
    return { deletedIds: [], deletedFilePaths: [] };
  }

  const ctx = getTenantContext();
  const db = ctx.db;
  let deletedIds: string[] = [];
  let deletedFilePaths: string[] = [];

  db.exec("BEGIN IMMEDIATE");
  try {
    const matched = (
      cleanId
        ? db.prepare("SELECT id, file_path FROM lookbooks WHERE id = ?").all(cleanId)
        : db.prepare("SELECT id, file_path FROM lookbooks WHERE signature_hash = ?").all(cleanHash)
    ) as Array<{ id: string; file_path: string }>;

    if (matched.length === 0) {
      db.exec("COMMIT");
      return { deletedIds: [], deletedFilePaths: [] };
    }

    deletedIds = matched.map((r) => String(r.id));
    const candidatePaths = Array.from(
      new Set(matched.map((r) => (r.file_path ? String(r.file_path) : "")).filter(Boolean))
    );
    const delStmt = db.prepare("DELETE FROM lookbooks WHERE id = ?");
    for (const id of deletedIds) {
      delStmt.run(id);
    }

    if (candidatePaths.length > 0) {
      const remainingRows = db
        .prepare("SELECT DISTINCT file_path FROM lookbooks")
        .all() as Array<{ file_path: string }>;
      const remainingPaths = new Set(remainingRows.map((r) => String(r.file_path)));
      deletedFilePaths = candidatePaths.filter((p) => !remainingPaths.has(p));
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

  syncLookbooksToSeedCatalog(ctx, { removeIds: new Set(deletedIds) });
  invalidateContextCaches(ctx);
  return { deletedIds, deletedFilePaths };
}

export function transitionLaundryBatch(
  garmentIds: string[],
  action: "start_wash" | "mark_dry_ready" | "mark_ironed" | "toss_in_hamper" | "send_dry_clean" | "wash_day_reset"
): void {
  const db = getDb();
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

  const all = getAllGarments();
  const byId = new Map(all.map((g) => [g.id, g]));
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
  if (patch.name !== undefined) {
    sets.push("name = ?");
    vals.push(patch.name);
  }
  if (patch.status !== undefined) {
    sets.push("status = ?");
    vals.push(patch.status);
  }
  if (patch.laundryState !== undefined) {
    sets.push("laundry_state = ?");
    vals.push(patch.laundryState);
    if (patch.laundryState === "clean_ready") {
      sets.push("wears_since_wash = 0", "ready_at = NULL");
    }
  }
  if (patch.officeFriendly !== undefined) {
    sets.push("office_friendly = ?");
    vals.push(patch.officeFriendly ? 1 : 0);
  }
  if (patch.formality !== undefined) {
    sets.push("formality = ?");
    vals.push(patch.formality);
  }
  if (patch.careLevel !== undefined) {
    sets.push("care_level = ?");
    vals.push(patch.careLevel);
  }
  if (patch.costEur !== undefined) {
    sets.push("cost_eur = ?");
    vals.push(patch.costEur);
  }
  if (patch.twinGroup !== undefined) {
    sets.push("twin_group = ?");
    vals.push(patch.twinGroup);
  }
  if (patch.suitGroup !== undefined) {
    sets.push("suit_group = ?");
    vals.push(patch.suitGroup);
  }
  if (!sets.length) return;
  vals.push(id);
  db.prepare(`UPDATE garments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  invalidateDbCache();
}

export function getAllArchivedCombinations(): ArchivedCombination[] {
  const ctx = getTenantContext();
  if (ctx.archivedCache) return ctx.archivedCache;
  const rows = ctx.db
    .prepare("SELECT * FROM archived_combinations ORDER BY archived_at DESC")
    .all() as Record<string, unknown>[];
  ctx.archivedCache = rows.map((r) => ({
    signatureHash: String(r.signature_hash),
    twinSignature: String(r.twin_signature || ""),
    semanticKey: String(r.semantic_key || ""),
    title: String(r.title || ""),
    dayMode: (r.day_mode ? String(r.day_mode) : "office_smart") as DayMode,
    garmentIds: safeJsonParse<string[]>(r.garment_ids_json, []),
    lookbookImage: r.lookbook_image ? String(r.lookbook_image) : null,
    reason: String(r.reason || ""),
    archivedAt: String(r.archived_at || ""),
  }));
  return ctx.archivedCache;
}

export function getArchivedCombinationFilter(): ArchivedFilter {
  const list = getAllArchivedCombinations();
  return {
    hashes: new Set(list.map((x) => x.signatureHash)),
    twinKeys: new Set(list.map((x) => x.twinSignature).filter(Boolean)),
  };
}

export function archiveCombination(
  entry: Omit<ArchivedCombination, "archivedAt"> & { archivedAt?: string }
): ArchivedCombination {
  const db = getDb();
  const archivedAt = entry.archivedAt || new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO archived_combinations (
      signature_hash, twin_signature, semantic_key, title, day_mode,
      garment_ids_json, lookbook_image, reason, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.signatureHash,
    entry.twinSignature,
    entry.semanticKey,
    entry.title,
    entry.dayMode,
    JSON.stringify(entry.garmentIds || []),
    entry.lookbookImage || null,
    entry.reason || "",
    archivedAt
  );
  invalidateDbCache();
  return {
    ...entry,
    archivedAt,
  };
}

export function updateArchivedCombinationReason(signatureHash: string, reason: string): boolean {
  const db = getDb();
  const res = db
    .prepare("UPDATE archived_combinations SET reason = ? WHERE signature_hash = ?")
    .run(reason, signatureHash);
  invalidateDbCache();
  return Number(res.changes || 0) > 0;
}

export function restoreArchivedCombination(signatureHash: string): boolean {
  const db = getDb();
  const res = db
    .prepare("DELETE FROM archived_combinations WHERE signature_hash = ?")
    .run(signatureHash);
  invalidateDbCache();
  return Number(res.changes || 0) > 0;
}

export function clearArchivedCombinations(): number {
  const db = getDb();
  const res = db.prepare("DELETE FROM archived_combinations").run();
  invalidateDbCache();
  return Number(res.changes || 0);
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
  const db = getDb();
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
  const db = getDb();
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

  invalidateDbCache();
  return { deletedSwipes, reversedPairs };
}

export function clearAllCalibrationData(): {
  deletedSwipes: number;
  deletedPairwiseAffinities: number;
  deletedDeltaRows: number;
} {
  const db = getDb();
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

function appendGarmentsToSeedCatalog(ctx: TenantDbContext, garments: Garment[]): void {
  if (!garments.length) return;
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (!fs.existsSync(seedPath)) return;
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
    ctx.lastSeedMtimeMs = fs.statSync(seedPath).mtimeMs;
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

function applyVlmPatchToSeedCatalog(
  ctx: TenantDbContext,
  patchesById: Map<string, GarmentVlmPatch>
): void {
  if (patchesById.size === 0) return;
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (!fs.existsSync(seedPath)) return;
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
    ctx.lastSeedMtimeMs = fs.statSync(seedPath).mtimeMs;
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
      if (patch.name !== undefined) {
        sets.push("name = ?");
        vals.push(patch.name);
      }
      if (patch.brand !== undefined) {
        sets.push("brand = ?");
        vals.push(patch.brand);
      }
      if (patch.category !== undefined) {
        sets.push("category = ?");
        vals.push(patch.category);
      }
      if (patch.subcategory !== undefined) {
        sets.push("subcategory = ?");
        vals.push(patch.subcategory);
      }
      if (patch.primaryColor !== undefined) {
        sets.push("primary_color = ?");
        vals.push(patch.primaryColor);
      }
      if (patch.colorFamily !== undefined) {
        sets.push("color_family = ?");
        vals.push(patch.colorFamily);
      }
      if (patch.pattern !== undefined) {
        sets.push("pattern = ?");
        vals.push(patch.pattern);
      }
      if (patch.fabric !== undefined) {
        sets.push("fabric = ?");
        vals.push(patch.fabric);
      }
      if (patch.fitSilhouette !== undefined) {
        sets.push("fit_silhouette = ?");
        vals.push(patch.fitSilhouette);
      }
      if (patch.sleeveType !== undefined) {
        sets.push("sleeve_type = ?");
        vals.push(patch.sleeveType);
      }
      if (patch.collarType !== undefined) {
        sets.push("collar_type = ?");
        vals.push(patch.collarType);
      }
      if (patch.careLevel !== undefined) {
        sets.push("care_level = ?");
        vals.push(patch.careLevel);
      }
      if (patch.careTrack !== undefined) {
        sets.push("care_track = ?");
        vals.push(patch.careTrack);
      }
      if (patch.formality !== undefined) {
        sets.push("formality = ?");
        vals.push(patch.formality);
      }
      if (patch.warmth !== undefined) {
        sets.push("warmth = ?");
        vals.push(patch.warmth);
      }
      if (patch.rainSafe !== undefined) {
        sets.push("rain_safe = ?");
        vals.push(patch.rainSafe ? 1 : 0);
      }
      if (patch.suede !== undefined) {
        sets.push("suede = ?");
        vals.push(patch.suede ? 1 : 0);
      }
      if (patch.officeFriendly !== undefined) {
        sets.push("office_friendly = ?");
        vals.push(patch.officeFriendly ? 1 : 0);
      }
      if (patch.notes !== undefined) {
        sets.push("notes = ?");
        vals.push(patch.notes);
      }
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

  const stmt = db.prepare(`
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
  `);

  db.exec("BEGIN");
  try {
    for (const g of garments) {
      stmt.run(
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
        g.suitGroup ?? null
      );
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

  const insGarment = db.prepare(`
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
  `);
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
      insGarment.run(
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
        g.suitGroup ?? null
      );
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

import type { DatabaseSync } from "node:sqlite";

export function initializeSchema(db: DatabaseSync): void {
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

    CREATE TABLE IF NOT EXISTS committed_reservations (
      reservation_key TEXT PRIMARY KEY,
      committed_at_ms INTEGER NOT NULL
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
}

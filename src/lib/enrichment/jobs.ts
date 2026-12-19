import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "../core/config";
import {
  commitEnrichmentGarmentsAtomically,
  getDb,
} from "../db";
import {
  normalizeBatchWithWorker,
  segmentAndOklchWithWorker,
  type WorkerContactSheet,
} from "./client";
import {
  buildFallbackTag,
  getCategoryDefaults,
  tagContactSheetDetailed,
} from "./tagger";
import {
  cleanupSpoolDir,
  FatalJobError,
  findLatestJobByIdempotencyKey,
  getJobsDbPath,
  JobConflictError,
  type JobHandlerContext,
  type JobStageOutcome,
  resolveSpoolRelPath,
  RetryableJobError,
} from "../jobs/queue";
import { logError, logInfo, logWarn } from "../observability/logger";
import { detectImageMagic, getMediaStore } from "../core/media-store";
import { enqueueRetagItems, removeRetagQueueItems } from "./retag-queue";
import { registerEnrichmentRetagSeam } from "./retag-seam";
import { runWithTenant } from "../core/tenant-context";
import type {
  AuthUser,
  ColorFamily,
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  EnrichmentJobStatus,
  EnrichmentSegmentationMethod,
  FitSilhouette,
  Garment,
  GarmentCategory,
  PatternType,
  StylePackId,
} from "../../types";

const MAX_STORED_BATCHES = 20;
const ENRICHMENT_JOB_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface UploadSpoolManifest {
  kind: "zip" | "files";
  zip?: { name: string; relPath: string };
  files?: Array<{ name: string; relPath: string; mimeType?: string }>;
}

function rowToBatch(
  batchRow: Record<string, unknown>,
  itemRows: Record<string, unknown>[]
): EnrichmentJobRecord {
  const items: EnrichmentItemDraft[] = [];
  for (const r of itemRows) {
    const parsed = safeJsonParse<EnrichmentItemDraft | null>(r.item_json, null);
    if (!parsed) continue;
    items.push({
      ...parsed,
      rotationCw: Number(r.rotation_cw ?? parsed.rotationCw ?? 0),
      cardRotated: Boolean(r.card_rotated ?? parsed.cardRotated ?? false),
    });
  }

  return {
    jobId: String(batchRow.id),
    userSlug: String(batchRow.user_slug || ""),
    stylePack: String(batchRow.style_pack || "menswear") as StylePackId,
    status: String(batchRow.status || "failed") as EnrichmentJobStatus,
    stageLabel: String(batchRow.stage_label || ""),
    enableVlmTagging: Boolean(batchRow.enable_vlm_tagging),
    segMethod: String(batchRow.seg_method || "auto") as EnrichmentSegmentationMethod,
    totalItems: Number(batchRow.total_items ?? items.length),
    processedItems: Number(batchRow.processed_items ?? 0),
    sheetImagePaths: safeJsonParse<string[]>(batchRow.sheet_image_paths_json, []),
    items,
    committedIds: safeJsonParse<string[]>(batchRow.committed_ids_json, []),
    vlmModelUsed: batchRow.vlm_model_used ? String(batchRow.vlm_model_used) : undefined,
    vlmWarning: batchRow.vlm_warning ? String(batchRow.vlm_warning) : undefined,
    error: batchRow.error ? String(batchRow.error) : undefined,
    createdAt: String(batchRow.created_at || new Date().toISOString()),
    updatedAt: String(batchRow.updated_at || new Date().toISOString()),
  };
}

export function reconcileStaleCommittingBatch(
  userSlug: string,
  batchId: string
): boolean {
  const db = getDb();
  const row = db
    .prepare("SELECT status FROM enrichment_batches WHERE id = ?")
    .get(batchId) as { status?: string } | undefined;
  if (!row || String(row.status) !== "committing") return false;

  try {
    if (fs.existsSync(getJobsDbPath())) {
      const job = findLatestJobByIdempotencyKey(userSlug, `enr-commit:${batchId}`);
      if (job && (job.status === "queued" || job.status === "running")) return false;
    }
  } catch (err) {
    logWarn({
      category: "wardrobe.mutations",
      event: "enrichment.commit_recovery_guard_failed",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      meta: { batchId, userSlug },
    });
    return false;
  }

  const updated = db
    .prepare(
      `UPDATE enrichment_batches
       SET status = 'awaiting_review',
           stage_label = 'Ready for review (recovered after interrupted commit)',
           updated_at = ?
       WHERE id = ? AND status = 'committing'`
    )
    .run(new Date().toISOString(), batchId);
  if (Number(updated.changes || 0) !== 1) return false;
  logInfo({
    category: "wardrobe.mutations",
    event: "enrichment.commit_recovered",
    ok: true,
    meta: { batchId, userSlug },
  });
  return true;
}

export function listEnrichmentJobs(): EnrichmentJobRecord[] {
  const db = getDb();
  let batches = db
    .prepare("SELECT * FROM enrichment_batches ORDER BY created_at DESC, rowid DESC")
    .all() as Record<string, unknown>[];
  if (batches.length === 0) return [];

  let reconciled = false;
  for (const b of batches) {
    if (String(b.status) === "committing") {
      reconciled =
        reconcileStaleCommittingBatch(String(b.user_slug || ""), String(b.id)) || reconciled;
    }
  }
  if (reconciled) {
    batches = db
      .prepare("SELECT * FROM enrichment_batches ORDER BY created_at DESC, rowid DESC")
      .all() as Record<string, unknown>[];
  }

  const allItems = db
    .prepare("SELECT * FROM enrichment_draft_items ORDER BY batch_id ASC, sort_order ASC")
    .all() as Record<string, unknown>[];
  const byBatch = new Map<string, Record<string, unknown>[]>();
  for (const it of allItems) {
    const bid = String(it.batch_id);
    const list = byBatch.get(bid) || [];
    list.push(it);
    byBatch.set(bid, list);
  }
  return batches.map((b) => rowToBatch(b, byBatch.get(String(b.id)) || []));
}

export function getEnrichmentJob(jobId: string): EnrichmentJobRecord | null {
  if (!ENRICHMENT_JOB_ID_RE.test(String(jobId || ""))) return null;
  const db = getDb();
  let batch = db
    .prepare("SELECT * FROM enrichment_batches WHERE id = ?")
    .get(jobId) as Record<string, unknown> | undefined;
  if (!batch) return null;
  if (String(batch.status) === "committing") {
    if (reconcileStaleCommittingBatch(String(batch.user_slug || ""), jobId)) {
      batch = db
        .prepare("SELECT * FROM enrichment_batches WHERE id = ?")
        .get(jobId) as Record<string, unknown> | undefined;
      if (!batch) return null;
    }
  }
  const items = db
    .prepare("SELECT * FROM enrichment_draft_items WHERE batch_id = ? ORDER BY sort_order ASC")
    .all(jobId) as Record<string, unknown>[];
  return rowToBatch(batch, items);
}

export function getEnrichmentBatchTaggingDone(jobId: string): boolean {
  if (!ENRICHMENT_JOB_ID_RE.test(String(jobId || ""))) return false;
  const row = getDb()
    .prepare("SELECT tagging_done FROM enrichment_batches WHERE id = ?")
    .get(jobId) as { tagging_done: number } | undefined;
  return Boolean(row?.tagging_done);
}

export function pruneTerminalEnrichmentBatches(): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare(
        `WITH ranked AS (
           SELECT id, status, ROW_NUMBER() OVER (ORDER BY created_at DESC, rowid DESC) AS rn
           FROM enrichment_batches
         )
         SELECT id FROM ranked
         WHERE rn > ? AND status IN ('committed', 'failed')`
      )
      .all(MAX_STORED_BATCHES) as Array<{ id: string }>;
    if (rows.length > 0) {
      const delItems = db.prepare("DELETE FROM enrichment_draft_items WHERE batch_id = ?");
      const delBatch = db.prepare("DELETE FROM enrichment_batches WHERE id = ?");
      for (const r of rows) {
        delItems.run(r.id);
        delBatch.run(r.id);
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
}

export function createEnrichmentBatchRecord(opts: {
  jobId?: string;
  userSlug: string;
  stylePack: StylePackId;
  status?: EnrichmentJobStatus;
  stageLabel?: string;
  enableVlmTagging?: boolean;
  segMethod?: EnrichmentSegmentationMethod;
  totalItems?: number;
}): EnrichmentJobRecord {
  const db = getDb();
  const jobId =
    opts.jobId && ENRICHMENT_JOB_ID_RE.test(opts.jobId)
      ? opts.jobId
      : `enrjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const nowIso = new Date().toISOString();
  const enableVlm = opts.enableVlmTagging !== false;
  const segMethod = opts.segMethod || "auto";
  const status = opts.status || "queued";
  const stageLabel = opts.stageLabel || "Queued for photo normalization...";
  const totalItems = Math.max(0, Math.round(opts.totalItems || 0));

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      INSERT INTO enrichment_batches (
        id, user_slug, style_pack, status, stage_label, enable_vlm_tagging,
        seg_method, tagging_done, total_items, processed_items,
        sheet_image_paths_json, committed_ids_json, vlm_model_used,
        vlm_warning, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '[]', '[]', NULL, NULL, NULL, ?, ?)
    `).run(
      jobId,
      opts.userSlug,
      opts.stylePack,
      status,
      stageLabel,
      enableVlm ? 1 : 0,
      segMethod,
      enableVlm ? 0 : 1,
      totalItems,
      nowIso,
      nowIso
    );
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  pruneTerminalEnrichmentBatches();
  return getEnrichmentJob(jobId)!;
}

export function updateEnrichmentBatchMeta(
  jobId: string,
  patch: {
    status?: EnrichmentJobStatus;
    stageLabel?: string;
    taggingDone?: boolean;
    totalItems?: number;
    processedItems?: number;
    sheetImagePaths?: string[];
    vlmModelUsed?: string | null;
    vlmWarning?: string | null;
    error?: string | null;
  }
): EnrichmentJobRecord {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const sets: string[] = ["updated_at = ?"];
  const vals: Array<string | number | null> = [nowIso];

  if (patch.status !== undefined) {
    sets.push("status = ?");
    vals.push(patch.status);
  }
  if (patch.stageLabel !== undefined) {
    sets.push("stage_label = ?");
    vals.push(patch.stageLabel);
  }
  if (patch.taggingDone !== undefined) {
    sets.push("tagging_done = ?");
    vals.push(patch.taggingDone ? 1 : 0);
  }
  if (patch.totalItems !== undefined) {
    sets.push("total_items = ?");
    vals.push(patch.totalItems);
  }
  if (patch.processedItems !== undefined) {
    sets.push("processed_items = ?");
    vals.push(patch.processedItems);
  }
  if (patch.sheetImagePaths !== undefined) {
    sets.push("sheet_image_paths_json = ?");
    vals.push(JSON.stringify(patch.sheetImagePaths));
  }
  if (patch.vlmModelUsed !== undefined) {
    sets.push("vlm_model_used = ?");
    vals.push(patch.vlmModelUsed);
  }
  if (patch.vlmWarning !== undefined) {
    sets.push("vlm_warning = ?");
    vals.push(patch.vlmWarning);
  }
  if (patch.error !== undefined) {
    sets.push("error = ?");
    vals.push(patch.error);
  }

  vals.push(jobId);
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db
      .prepare(`UPDATE enrichment_batches SET ${sets.join(", ")} WHERE id = ?`)
      .run(...vals);
    if (Number(res.changes || 0) === 0) {
      throw new Error(`Enrichment job not found: ${jobId}`);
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

  return getEnrichmentJob(jobId)!;
}

function insertNormalizedDraftsAndMeta(opts: {
  jobId: string;
  drafts: EnrichmentItemDraft[];
  sheetImagePaths: string[];
  stageLabel: string;
  nextStatus: EnrichmentJobStatus;
}): void {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const insDraft = db.prepare(`
    INSERT OR REPLACE INTO enrichment_draft_items (
      batch_id, item_id, sort_order, status, rotation_cw, card_rotated, item_json, updated_at
    ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM enrichment_draft_items WHERE batch_id = ?").run(opts.jobId);
    for (let idx = 0; idx < opts.drafts.length; idx++) {
      const d = opts.drafts[idx];
      insDraft.run(
        opts.jobId,
        d.itemId,
        idx,
        Number(d.rotationCw || 0),
        d.cardRotated ? 1 : 0,
        JSON.stringify(d),
        nowIso
      );
    }
    db.prepare(`
      UPDATE enrichment_batches
      SET status = ?,
          total_items = ?,
          processed_items = 0,
          sheet_image_paths_json = ?,
          stage_label = ?,
          error = NULL,
          updated_at = ?
      WHERE id = ?
    `).run(
      opts.nextStatus,
      opts.drafts.length,
      JSON.stringify(opts.sheetImagePaths),
      opts.stageLabel,
      nowIso,
      opts.jobId
    );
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

function updateDraftItemsAtomic(
  jobId: string,
  mutator: (items: EnrichmentItemDraft[]) => {
    items: EnrichmentItemDraft[];
    batchPatch?: {
      status?: EnrichmentJobStatus;
      stageLabel?: string;
      taggingDone?: boolean;
      processedItems?: number;
      vlmModelUsed?: string | null;
      vlmWarning?: string | null;
      error?: string | null;
    };
  }
): EnrichmentJobRecord {
  const db = getDb();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const batch = db
      .prepare("SELECT id FROM enrichment_batches WHERE id = ?")
      .get(jobId) as { id: string } | undefined;
    if (!batch) {
      throw new Error(`Enrichment job not found: ${jobId}`);
    }

    const rows = db
      .prepare("SELECT * FROM enrichment_draft_items WHERE batch_id = ? ORDER BY sort_order ASC")
      .all(jobId) as Record<string, unknown>[];
    const currentItems = rows
      .map((r): EnrichmentItemDraft | null => {
        const parsed = safeJsonParse<EnrichmentItemDraft | null>(r.item_json, null);
        if (!parsed) return null;
        return {
          ...parsed,
          rotationCw: Number(r.rotation_cw ?? parsed.rotationCw ?? 0),
          cardRotated: Boolean(r.card_rotated ?? parsed.cardRotated ?? false),
        };
      })
      .filter((x): x is EnrichmentItemDraft => Boolean(x));

    const { items: nextItems, batchPatch } = mutator(currentItems);
    const byId = new Map(nextItems.map((it) => [it.itemId, it]));

    const updItem = db.prepare(`
      UPDATE enrichment_draft_items
      SET status = ?, rotation_cw = ?, card_rotated = ?, item_json = ?, updated_at = ?
      WHERE batch_id = ? AND item_id = ?
    `);

    for (const r of rows) {
      const iid = String(r.item_id);
      const updated = byId.get(iid);
      if (!updated) continue;
      const itemStatus = updated.committedGarmentId
        ? "committed"
        : updated.segmented
          ? "segmented"
          : "pending";
      updItem.run(
        itemStatus,
        Number(updated.rotationCw || 0),
        updated.cardRotated ? 1 : 0,
        JSON.stringify(updated),
        nowIso,
        jobId,
        iid
      );
    }

    const bSets: string[] = ["updated_at = ?"];
    const bVals: Array<string | number | null> = [nowIso];
    if (batchPatch?.status !== undefined) {
      bSets.push("status = ?");
      bVals.push(batchPatch.status);
    }
    if (batchPatch?.stageLabel !== undefined) {
      bSets.push("stage_label = ?");
      bVals.push(batchPatch.stageLabel);
    }
    if (batchPatch?.taggingDone !== undefined) {
      bSets.push("tagging_done = ?");
      bVals.push(batchPatch.taggingDone ? 1 : 0);
    }
    if (batchPatch?.processedItems !== undefined) {
      bSets.push("processed_items = ?");
      bVals.push(batchPatch.processedItems);
    }
    if (batchPatch?.vlmModelUsed !== undefined) {
      bSets.push("vlm_model_used = ?");
      bVals.push(batchPatch.vlmModelUsed);
    }
    if (batchPatch?.vlmWarning !== undefined) {
      bSets.push("vlm_warning = ?");
      bVals.push(batchPatch.vlmWarning);
    }
    if (batchPatch?.error !== undefined) {
      bSets.push("error = ?");
      bVals.push(batchPatch.error);
    }
    bVals.push(jobId);
    db.prepare(`UPDATE enrichment_batches SET ${bSets.join(", ")} WHERE id = ?`).run(...bVals);

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  return getEnrichmentJob(jobId)!;
}

function buildInitialDraft(opts: {
  itemId: string;
  originalFilename: string;
  stylePack?: StylePackId;
  sheetIndex: number;
  cellLabel: string;
  deltaFromPrevSec: number | null;
  stagingCardPath: string;
  stagingCutoutPath: string;
}): EnrichmentItemDraft {
  const fb = buildFallbackTag({ filename: opts.originalFilename, stylePack: opts.stylePack });
  return {
    itemId: opts.itemId,
    originalFilename: opts.originalFilename,
    sheetIndex: opts.sheetIndex,
    cellLabel: opts.cellLabel,
    deltaFromPrevSec: opts.deltaFromPrevSec,
    stagingCardPath: opts.stagingCardPath,
    stagingCutoutPath: opts.stagingCutoutPath,
    imageVersion: 1,
    rotationCw: 0,
    cardRotated: false,
    segmented: false,
    segmentationMethod: "none",
    fgRatio: 1,
    tagSource: "fallback",
    included: true,
    isDuplicateOf: null,
    isMultiItemPhoto: false,
    name: fb.name,
    brand: fb.brand,
    category: fb.category,
    subcategory: fb.subcategory,
    primaryColor: fb.primaryColor,
    colorFamily: fb.colorFamily,
    dominantHex: "#7d828a",
    oklch: { L: 0.54, C: 0.02, H: 240 },
    undertone: "neutral",
    value: "mid",
    swatches: [],
    pattern: fb.pattern,
    fabric: fb.fabric,
    fitSilhouette: fb.fitSilhouette,
    sleeveType: fb.sleeveType,
    collarType: fb.collarType,
    careLevel: fb.careLevel,
    careTrack: fb.careTrack,
    formality: fb.formality,
    warmth: fb.warmth,
    rainSafe: fb.rainSafe,
    suede: fb.suede,
    officeFriendly: fb.officeFriendly,
    costEur: null,
    notes: fb.notes,
  };
}

async function normalizeAndStageBatch(opts: {
  user: AuthUser;
  jobId: string;
  stylePack: StylePackId;
  enableVlmTagging: boolean;
  zipFile?: { name: string; buffer: Buffer };
  imageFiles?: Array<{ name: string; buffer: Buffer; mimeType?: string }>;
}): Promise<{ sheets: WorkerContactSheet[]; drafts: EnrichmentItemDraft[]; sheetImagePaths: string[] }> {
  const normalized = await normalizeBatchWithWorker({
    zipFile: opts.zipFile,
    files: opts.imageFiles,
  });

  const store = getMediaStore();
  const sheetImagePaths: string[] = [];
  for (const sheet of normalized.sheets) {
    const sheetBuf = Buffer.from(sheet.jpegBase64, "base64");
    if (!detectImageMagic(sheetBuf)) {
      throw new Error("Worker returned invalid contact sheet image data");
    }
    const sheetRel = `garments/staging/${opts.jobId}/sheet_${sheet.sheetIndex}.jpg`;
    await store.putObject(opts.user.slug, sheetRel, sheetBuf, "image/jpeg");
    sheetImagePaths.push(sheetRel);
  }

  const drafts: EnrichmentItemDraft[] = [];
  for (const item of normalized.items) {
    const cardBuf = Buffer.from(item.cardWebpBase64, "base64");
    if (!detectImageMagic(cardBuf)) {
      throw new Error(`Worker returned invalid card image for ${item.originalFilename}`);
    }
    const cardRel = `garments/staging/${opts.jobId}/${item.itemId}_card.webp`;
    const cutoutRel = `garments/staging/${opts.jobId}/${item.itemId}_cutout.webp`;
    await Promise.all([
      store.putObject(opts.user.slug, cardRel, cardBuf, "image/webp"),
      store.putObject(opts.user.slug, cutoutRel, cardBuf, "image/webp"),
    ]);
    drafts.push(
      buildInitialDraft({
        itemId: item.itemId,
        originalFilename: item.originalFilename,
        stylePack: opts.stylePack,
        sheetIndex: item.sheetIndex,
        cellLabel: item.cellLabel,
        deltaFromPrevSec: item.deltaFromPrevSec,
        stagingCardPath: cardRel,
        stagingCutoutPath: cutoutRel,
      })
    );
  }

  insertNormalizedDraftsAndMeta({
    jobId: opts.jobId,
    drafts,
    sheetImagePaths,
    nextStatus: opts.enableVlmTagging ? "tagging" : "segmenting",
    stageLabel: `Normalized ${drafts.length} photos across ${sheetImagePaths.length} contact sheet(s)...`,
  });

  return { sheets: normalized.sheets, drafts, sheetImagePaths };
}

async function tagSingleSheetInBatch(opts: {
  user: AuthUser;
  job: EnrichmentJobRecord;
  sheetIdx: number;
  cachedSheet?: WorkerContactSheet;
  traceId?: string;
}): Promise<EnrichmentJobRecord> {
  const { user, job, sheetIdx, traceId } = opts;
  const cfg = loadConfig(user.slug);
  const store = getMediaStore();
  const sheetItems = job.items.filter((it) => it.sheetIndex === sheetIdx);
  if (sheetItems.length === 0) return job;

  let sheetB64 = opts.cachedSheet?.jpegBase64;
  if (!sheetB64 && job.sheetImagePaths[sheetIdx]) {
    const storedSheet = await store.getObject(user.slug, job.sheetImagePaths[sheetIdx]);
    if (storedSheet) {
      sheetB64 = storedSheet.buffer.toString("base64");
    }
  }
  if (!sheetB64) return job;

  const outcome = await tagContactSheetDetailed({
    sheetJpegBase64: sheetB64,
    cells: sheetItems.map((it) => ({
      cellLabel: it.cellLabel,
      originalFilename: it.originalFilename,
      deltaFromPrevSec: it.deltaFromPrevSec,
    })),
    stylePack: job.stylePack,
    cfg,
    tenant: user,
    traceId,
  });

  const tagByItemId = new Map<
    string,
    { tag: ReturnType<typeof buildFallbackTag>; source: "vlm" | "fallback" }
  >();
  for (const it of sheetItems) {
    const res = outcome.tags.get(it.cellLabel);
    if (res) {
      tagByItemId.set(it.itemId, res);
    }
  }

  return updateDraftItemsAtomic(job.jobId, (items) => ({
    items: items.map((it) => {
      const found = tagByItemId.get(it.itemId);
      if (!found) return it;
      const { tag, source } = found;
      return {
        ...it,
        tagSource: source,
        // [M-08] Never overwrite rotationCw once the card image has already been rotated
        rotationCw: it.cardRotated ? it.rotationCw : tag.rotationNeededCw,
        isDuplicateOf: tag.isDuplicateOf,
        isMultiItemPhoto: tag.isMultiItemPhoto,
        included: !tag.isDuplicateOf,
        name: tag.name,
        brand: tag.brand,
        category: tag.category,
        subcategory: tag.subcategory,
        primaryColor: tag.primaryColor,
        colorFamily: tag.colorFamily,
        pattern: tag.pattern,
        fabric: tag.fabric,
        fitSilhouette: tag.fitSilhouette,
        sleeveType: tag.sleeveType,
        collarType: tag.collarType,
        careLevel: tag.careLevel,
        careTrack: tag.careTrack,
        formality: tag.formality,
        warmth: tag.warmth,
        rainSafe: tag.rainSafe,
        suede: tag.suede,
        officeFriendly: tag.officeFriendly,
        notes: tag.notes,
      };
    }),
    batchPatch: {
      vlmModelUsed: outcome.modelUsed || job.vlmModelUsed || null,
      vlmWarning: outcome.error || job.vlmWarning || null,
    },
  }));
}

async function segmentBatchSlice(opts: {
  user: AuthUser;
  job: EnrichmentJobRecord;
  itemsToSegment: EnrichmentItemDraft[];
  isCancelRequested?: () => boolean;
}): Promise<{ job: EnrichmentJobRecord; missingIds: string[] }> {
  const { user, job, itemsToSegment } = opts;
  const store = getMediaStore();
  const missingIds: string[] = [];
  let latestJob = job;

  for (const item of itemsToSegment) {
    if (opts.isCancelRequested?.()) break;
    const cardObj = await store.getObject(user.slug, item.stagingCardPath);
    if (!cardObj) {
      missingIds.push(item.itemId);
      continue;
    }

    const seg = await segmentAndOklchWithWorker({
      imageBuffer: cardObj.buffer,
      rotationCw: item.cardRotated ? 0 : item.rotationCw || 0,
      method: latestJob.segMethod,
    });
    const cardBuf = Buffer.from(seg.cardWebpBase64, "base64");
    const cutoutBuf = Buffer.from(seg.cutoutWebpBase64, "base64");
    if (!detectImageMagic(cardBuf) || !detectImageMagic(cutoutBuf)) {
      throw new Error(`Worker returned invalid segmented image for ${item.originalFilename}`);
    }

    await Promise.all([
      store.putObject(user.slug, item.stagingCardPath, cardBuf, "image/webp"),
      store.putObject(user.slug, item.stagingCutoutPath, cutoutBuf, "image/webp"),
    ]);

    latestJob = updateDraftItemsAtomic(job.jobId, (curItems) => {
      const nextItems = curItems.map((it) => {
        if (it.itemId !== item.itemId) return it;
        return {
          ...it,
          cardRotated: true,
          imageVersion: it.imageVersion + 1,
          segmented: seg.segmented,
          segmentationMethod: seg.segmentationMethod,
          fgRatio: seg.fgRatio,
          dominantHex: seg.dominantHex,
          oklch: seg.oklch,
          undertone: seg.undertone,
          value: seg.value,
          swatches: seg.swatches,
          colorFamily:
            it.tagSource === "fallback" ? seg.suggestedColorFamily : it.colorFamily,
          primaryColor:
            it.tagSource === "fallback" ? seg.suggestedPrimaryColor : it.primaryColor,
        };
      });
      const doneCount = nextItems.filter((x) => x.cardRotated).length + missingIds.length;
      return {
        items: nextItems,
        batchPatch: {
          status: "segmenting",
          processedItems: Math.min(latestJob.totalItems, doneCount),
          stageLabel: `Segmented ${Math.min(latestJob.totalItems, doneCount)}/${latestJob.totalItems} studio cutouts...`,
        },
      };
    });
  }

  return { job: latestJob, missingIds };
}

async function finalizeBatchAwaitingReview(
  user: AuthUser,
  jobId: string,
  traceId?: string
): Promise<EnrichmentJobRecord> {
  const cur = getEnrichmentJob(jobId);
  if (!cur) throw new Error(`Enrichment job not found: ${jobId}`);

  const selectedCount = cur.items.filter((x) => x.included).length;
  const finalJob = updateEnrichmentBatchMeta(jobId, {
    status: "awaiting_review",
    processedItems: cur.totalItems,
    stageLabel: `Ready for review (${selectedCount}/${cur.totalItems} selected)`,
    error: null,
  });

  const fallbackItems = finalJob.items.filter((x) => x.tagSource === "fallback");
  if (fallbackItems.length > 0) {
    await enqueueRetagItems(
      user.slug,
      fallbackItems.map((it) => ({
        targetType: "draft_item" as const,
        jobId: finalJob.jobId,
        itemId: it.itemId,
        name: it.name,
        originalFilename: it.originalFilename,
        currentCategory: it.category,
        currentSubcategory: it.subcategory,
        cardImage: `/api/media/${it.stagingCardPath}`,
        reason: finalJob.vlmWarning || "Fallback metadata during batch import",
      }))
    );
  }

  logInfo({
    traceId,
    category: "wardrobe.mutations",
    event: "enrichment.awaiting_review",
    ok: true,
    meta: {
      jobId,
      totalItems: finalJob.totalItems,
      segmentedCount: finalJob.items.filter((x) => x.segmented).length,
      fallbackCount: fallbackItems.length,
    },
  });
  return finalJob;
}

interface ImportCheckpoint {
  batchId?: string;
  uploadSpool?: {
    manifestRelPath?: string;
    fileRelPaths?: string[];
  };
  taggedSheets?: number[];
  skippedItemIds?: string[];
  totalItems?: number;
}

export async function handleEnrichmentImportJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const cp = (ctx.job.checkpoint || {}) as ImportCheckpoint;
  const batchId = String(cp.batchId || ctx.job.payload?.batchId || "");
  if (!batchId) {
    throw new FatalJobError("Missing enrichment batchId in job payload.", {
      code: "MISSING_BATCH_ID",
    });
  }

  let batch = getEnrichmentJob(batchId);
  if (!batch) {
    throw new FatalJobError(`Enrichment batch '${batchId}' no longer exists.`, {
      code: "BATCH_NOT_FOUND",
    });
  }

  if (ctx.job.stage === "normalize") {
    const manifestRel = cp.uploadSpool?.manifestRelPath;
    if (!manifestRel) {
      throw new FatalJobError("Upload spool manifest missing before normalization.", {
        code: "SPOOL_MISSING",
      });
    }
    updateEnrichmentBatchMeta(batchId, {
      status: "normalizing",
      stageLabel: "Normalizing photos & building 3x3 contact sheets...",
      error: null,
    });

    try {
      const manifestAbs = resolveSpoolRelPath(manifestRel);
      const manifest = JSON.parse(fs.readFileSync(manifestAbs, "utf8")) as UploadSpoolManifest;
      let zipFile: { name: string; buffer: Buffer } | undefined;
      let imageFiles: Array<{ name: string; buffer: Buffer; mimeType?: string }> | undefined;

      if (manifest.kind === "zip" && manifest.zip) {
        const zAbs = resolveSpoolRelPath(manifest.zip.relPath);
        zipFile = { name: manifest.zip.name, buffer: fs.readFileSync(zAbs) };
      } else if (manifest.kind === "files" && Array.isArray(manifest.files)) {
        imageFiles = manifest.files.map((f) => ({
          name: f.name,
          buffer: fs.readFileSync(resolveSpoolRelPath(f.relPath)),
          mimeType: f.mimeType,
        }));
      } else {
        throw new FatalJobError("Invalid upload spool manifest.", { code: "INVALID_SPOOL" });
      }

      const { drafts } = await normalizeAndStageBatch({
        user: ctx.user,
        jobId: batchId,
        stylePack: batch.stylePack,
        enableVlmTagging: batch.enableVlmTagging,
        zipFile,
        imageFiles,
      });

      // Immediately free raw upload spool after normalization succeeds
      cleanupSpoolDir(ctx.job.id, "uploads");

      const nextStage = batch.enableVlmTagging ? "tag" : "segment";
      const nextPool = batch.enableVlmTagging ? "vlm_tagger" : "cv_sidecar";
      return {
        outcome: "requeue",
        stage: nextStage,
        pool: nextPool,
        priority: 50,
        maxAttempts: 3,
        checkpoint: {
          batchId,
          taggedSheets: [],
          skippedItemIds: [],
          totalItems: drafts.length,
        },
        progressDone: 0,
        progressTotal: Math.max(1, drafts.length),
        progressLabel: batch.enableVlmTagging
          ? `Tagging 3x3 contact sheets (0/${drafts.length})`
          : `Segmenting cutouts (0/${drafts.length})`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Normalization failed";
      const isBadInput =
        err instanceof FatalJobError ||
        /exceeds|invalid|no valid|traversal|unsafe|missing|zip|provide/i.test(msg);
      if (isBadInput || ctx.job.attempts >= ctx.job.maxAttempts) {
        updateEnrichmentBatchMeta(batchId, {
          status: "failed",
          stageLabel: "Pipeline interrupted — retry resume when worker is online.",
          error: msg,
        });
      }
      if (err instanceof FatalJobError) throw err;
      if (isBadInput) {
        throw new FatalJobError(msg, { code: "NORMALIZE_INVALID_INPUT" });
      }
      throw new RetryableJobError(msg, { code: "WORKER_NORMALIZE_FAILED" });
    }
  }

  if (ctx.job.stage === "tag") {
    if (!batch.enableVlmTagging || getEnrichmentBatchTaggingDone(batchId)) {
      updateEnrichmentBatchMeta(batchId, {
        status: "segmenting",
        taggingDone: true,
        stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
      });
      return {
        outcome: "requeue",
        stage: "segment",
        pool: "cv_sidecar",
        priority: 50,
        maxAttempts: 3,
        checkpoint: {
          batchId,
          taggedSheets: cp.taggedSheets || [],
          skippedItemIds: cp.skippedItemIds || [],
          totalItems: batch.totalItems,
        },
        progressDone: 0,
        progressTotal: Math.max(1, batch.totalItems),
        progressLabel: "Segmenting studio cutouts...",
      };
    }

    const taggedSet = new Set<number>(Array.isArray(cp.taggedSheets) ? cp.taggedSheets : []);
    const allSheetIndices = Array.from(new Set(batch.items.map((x) => x.sheetIndex))).sort(
      (a, b) => a - b
    );
    const remainingSheets = allSheetIndices.filter((idx) => !taggedSet.has(idx));

    if (remainingSheets.length === 0) {
      updateEnrichmentBatchMeta(batchId, {
        status: "segmenting",
        taggingDone: true,
        stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
      });
      return {
        outcome: "requeue",
        stage: "segment",
        pool: "cv_sidecar",
        priority: 50,
        maxAttempts: 3,
        checkpoint: {
          batchId,
          taggedSheets: allSheetIndices,
          skippedItemIds: cp.skippedItemIds || [],
          totalItems: batch.totalItems,
        },
        progressDone: 0,
        progressTotal: Math.max(1, batch.totalItems),
        progressLabel: "Segmenting studio cutouts...",
      };
    }

    const targetSheetIdx = remainingSheets[0];
    updateEnrichmentBatchMeta(batchId, {
      status: "tagging",
      stageLabel: `Tagging contact sheet ${taggedSet.size + 1}/${allSheetIndices.length} with Vision AI...`,
      error: null,
    });

    try {
      batch = await tagSingleSheetInBatch({
        user: ctx.user,
        job: batch,
        sheetIdx: targetSheetIdx,
        traceId: ctx.job.traceId,
      });
      taggedSet.add(targetSheetIdx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Vision AI contact-sheet tagging failed";
      if (ctx.job.attempts >= ctx.job.maxAttempts) {
        updateEnrichmentBatchMeta(batchId, {
          status: "failed",
          stageLabel: "Vision AI tagging interrupted — retry resume.",
          error: msg,
        });
      }
      throw new RetryableJobError(msg, { code: "VLM_TAG_FAILED" });
    }

    const leftAfter = allSheetIndices.filter((idx) => !taggedSet.has(idx));
    if (leftAfter.length > 0) {
      return {
        outcome: "requeue",
        stage: "tag",
        pool: "vlm_tagger",
        priority: 50,
        maxAttempts: 3,
        checkpoint: {
          batchId,
          taggedSheets: Array.from(taggedSet),
          skippedItemIds: cp.skippedItemIds || [],
          totalItems: batch.totalItems,
        },
        progressDone: 0,
        progressTotal: Math.max(1, batch.totalItems),
        progressLabel: `Tagged sheet ${taggedSet.size}/${allSheetIndices.length}...`,
      };
    }

    updateEnrichmentBatchMeta(batchId, {
      status: "segmenting",
      taggingDone: true,
      stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
    });
    return {
      outcome: "requeue",
      stage: "segment",
      pool: "cv_sidecar",
      priority: 50,
      maxAttempts: 3,
      checkpoint: {
        batchId,
        taggedSheets: Array.from(taggedSet),
        skippedItemIds: cp.skippedItemIds || [],
        totalItems: batch.totalItems,
      },
      progressDone: 0,
      progressTotal: Math.max(1, batch.totalItems),
      progressLabel: "Running studio cutout segmentation...",
    };
  }

  // stage === "segment" (process 1-2 items per claim so priority-100 jobs preempt cleanly)
  const skippedSet = new Set<string>(Array.isArray(cp.skippedItemIds) ? cp.skippedItemIds : []);
  const pendingItems = batch.items.filter(
    (it) => !it.cardRotated && !skippedSet.has(it.itemId)
  );

  if (pendingItems.length > 0) {
    const slice = pendingItems.slice(0, 2);
    try {
      const { job: updated, missingIds } = await segmentBatchSlice({
        user: ctx.user,
        job: batch,
        itemsToSegment: slice,
        isCancelRequested: ctx.isCancelRequested,
      });
      batch = updated;
      for (const mid of missingIds) skippedSet.add(mid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Cutout segmentation failed";
      if (ctx.job.attempts >= ctx.job.maxAttempts) {
        updateEnrichmentBatchMeta(batchId, {
          status: "failed",
          stageLabel: "Pipeline interrupted — retry resume when worker is online.",
          error: msg,
        });
      }
      throw new RetryableJobError(msg, {
        code: "SEGMENT_FAILED",
        checkpoint: {
          ...cp,
          batchId,
          skippedItemIds: Array.from(skippedSet),
        },
      });
    }
  }

  const remainingAfter = batch.items.filter(
    (it) => !it.cardRotated && !skippedSet.has(it.itemId)
  );
  if (remainingAfter.length > 0) {
    const doneCount = batch.items.length - remainingAfter.length;
    return {
      outcome: "requeue",
      stage: "segment",
      pool: "cv_sidecar",
      priority: 50,
      maxAttempts: 3,
      checkpoint: {
        batchId,
        taggedSheets: cp.taggedSheets || [],
        skippedItemIds: Array.from(skippedSet),
        totalItems: batch.totalItems,
      },
      progressDone: doneCount,
      progressTotal: Math.max(1, batch.totalItems),
      progressLabel: `Segmented ${doneCount}/${batch.totalItems} studio cutouts...`,
    };
  }

  const finalBatch = await finalizeBatchAwaitingReview(ctx.user, batchId, ctx.job.traceId);
  return {
    outcome: "completed",
    checkpoint: {
      batchId,
      taggedSheets: cp.taggedSheets || [],
      skippedItemIds: Array.from(skippedSet),
      totalItems: finalBatch.totalItems,
    },
    result: {
      batchId,
      totalItems: finalBatch.totalItems,
      segmentedCount: finalBatch.items.filter((x) => x.segmented).length,
    },
    progressDone: finalBatch.totalItems,
    progressTotal: Math.max(1, finalBatch.totalItems),
    progressLabel: finalBatch.stageLabel,
  };
}

async function runTaggingAndSegmentationStages(opts: {
  user: AuthUser;
  jobId: string;
  sheets?: WorkerContactSheet[];
  traceId?: string;
}): Promise<EnrichmentJobRecord> {
  const { user, jobId, traceId } = opts;
  let job = getEnrichmentJob(jobId);
  if (!job) throw new Error(`Enrichment job not found: ${jobId}`);

  const sheetsByIdx = new Map<number, WorkerContactSheet>();
  for (const s of opts.sheets || []) {
    sheetsByIdx.set(s.sheetIndex, s);
  }

  if (job.enableVlmTagging && !getEnrichmentBatchTaggingDone(jobId)) {
    job = updateEnrichmentBatchMeta(jobId, {
      status: "tagging",
      stageLabel: "Tagging 3x3 contact sheets with Vision AI...",
      error: null,
    });
    const sheetIndices = Array.from(new Set(job.items.map((it) => it.sheetIndex))).sort(
      (a, b) => a - b
    );
    for (const sheetIdx of sheetIndices) {
      job = await tagSingleSheetInBatch({
        user,
        job,
        sheetIdx,
        cachedSheet: sheetsByIdx.get(sheetIdx),
        traceId,
      });
    }
    job = updateEnrichmentBatchMeta(jobId, {
      status: "segmenting",
      taggingDone: true,
      stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
    });
  } else {
    job = updateEnrichmentBatchMeta(jobId, {
      status: "segmenting",
      taggingDone: true,
      stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
      error: null,
    });
  }

  const unrotated = job.items.filter((it) => !it.cardRotated);
  if (unrotated.length > 0) {
    for (let i = 0; i < unrotated.length; i += 2) {
      const slice = unrotated.slice(i, i + 2);
      const res = await segmentBatchSlice({
        user,
        job,
        itemsToSegment: slice,
      });
      job = res.job;
    }
  }

  return finalizeBatchAwaitingReview(user, jobId, traceId);
}

export async function createAndRunEnrichmentJob(opts: {
  user: AuthUser;
  zipFile?: { name: string; buffer: Buffer };
  imageFiles?: Array<{ name: string; buffer: Buffer; mimeType?: string }>;
  enableVlmTagging?: boolean;
  segMethod?: EnrichmentSegmentationMethod;
  sync?: boolean;
  traceId?: string;
}): Promise<EnrichmentJobRecord> {
  const { user, traceId } = opts;
  const cfg = loadConfig(user.slug);
  const stylePack: StylePackId = cfg.userProfile.stylePack || "menswear";
  const initialJob = createEnrichmentBatchRecord({
    userSlug: user.slug,
    stylePack,
    status: "normalizing",
    stageLabel: "Normalizing photos & building 3x3 contact sheets...",
    enableVlmTagging: opts.enableVlmTagging !== false,
    segMethod: opts.segMethod || "auto",
    totalItems: opts.imageFiles?.length || 0,
  });

  const runPipeline = async (): Promise<EnrichmentJobRecord> => {
    try {
      const { sheets } = await normalizeAndStageBatch({
        user,
        jobId: initialJob.jobId,
        stylePack,
        enableVlmTagging: initialJob.enableVlmTagging,
        zipFile: opts.zipFile,
        imageFiles: opts.imageFiles,
      });

      return await runTaggingAndSegmentationStages({
        user,
        jobId: initialJob.jobId,
        sheets,
        traceId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Enrichment pipeline failed";
      logError({
        traceId,
        category: "wardrobe.mutations",
        event: "enrichment.failed",
        ok: false,
        error: msg,
        meta: { jobId: initialJob.jobId },
      });
      return updateEnrichmentBatchMeta(initialJob.jobId, {
        status: "failed",
        stageLabel: "Pipeline interrupted — retry resume when worker is online.",
        error: msg,
      });
    }
  };

  if (opts.sync) {
    return runPipeline();
  }

  void runWithTenant(user, runPipeline).catch((err) => {
    logWarn({
      traceId,
      category: "wardrobe.mutations",
      event: "enrichment.background_error",
      ok: false,
      error: err instanceof Error ? err.message : "Background job error",
      meta: { jobId: initialJob.jobId },
    });
  });

  return initialJob;
}

export async function resumeEnrichmentJob(
  user: AuthUser,
  jobId: string,
  traceId?: string
): Promise<EnrichmentJobRecord> {
  const existing = getEnrichmentJob(jobId);
  if (!existing) throw new Error(`Enrichment job not found: ${jobId}`);
  if (existing.status === "committed" || existing.status === "committing") {
    throw new JobConflictError(
      `Enrichment job '${jobId}' is already '${existing.status}' and cannot be resumed.`
    );
  }
  if (existing.items.length === 0) {
    throw new Error("Job interrupted before photo normalization completed. Please re-upload batch.");
  }
  try {
    return await runTaggingAndSegmentationStages({ user, jobId, traceId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Resume pipeline failed";
    updateEnrichmentBatchMeta(jobId, {
      status: "failed",
      stageLabel: "Pipeline interrupted — retry resume when worker is online.",
      error: msg,
    });
    throw err;
  }
}

export async function updateEnrichmentItem(
  _user: AuthUser,
  jobId: string,
  itemId: string,
  patch: Partial<EnrichmentItemDraft>
): Promise<EnrichmentJobRecord> {
  const existing = getEnrichmentJob(jobId);
  if (!existing) throw new Error(`Enrichment job not found: ${jobId}`);

  return updateDraftItemsAtomic(jobId, (items) => ({
    items: items.map((it) => {
      if (it.itemId !== itemId) return it;
      const nextCategory = (patch.category as GarmentCategory) || it.category;
      const categoryChanged = nextCategory !== it.category;
      const catDefs = categoryChanged ? getCategoryDefaults(nextCategory, existing.stylePack) : null;
      return {
        ...it,
        included: patch.included !== undefined ? Boolean(patch.included) : it.included,
        name: patch.name !== undefined ? String(patch.name).trim() || it.name : it.name,
        brand:
          patch.brand !== undefined
            ? patch.brand
              ? String(patch.brand).trim()
              : null
            : it.brand,
        category: nextCategory,
        subcategory:
          patch.subcategory !== undefined
            ? String(patch.subcategory).trim() || it.subcategory
            : catDefs
              ? catDefs.subcategory
              : it.subcategory,
        primaryColor:
          patch.primaryColor !== undefined
            ? String(patch.primaryColor).trim() || it.primaryColor
            : it.primaryColor,
        colorFamily: (patch.colorFamily as ColorFamily) || it.colorFamily,
        pattern: (patch.pattern as PatternType) || it.pattern,
        fabric:
          patch.fabric !== undefined
            ? String(patch.fabric).trim() || it.fabric
            : catDefs
              ? catDefs.fabric
              : it.fabric,
        fitSilhouette:
          (patch.fitSilhouette as FitSilhouette) ||
          (catDefs ? catDefs.fitSilhouette : it.fitSilhouette),
        sleeveType: patch.sleeveType || (catDefs ? catDefs.sleeveType : it.sleeveType),
        collarType:
          patch.collarType !== undefined
            ? String(patch.collarType).trim() || it.collarType
            : catDefs
              ? catDefs.collarType
              : it.collarType,
        careLevel: patch.careLevel || (catDefs ? catDefs.careLevel : it.careLevel),
        careTrack:
          patch.careTrack !== undefined
            ? String(patch.careTrack).trim() || it.careTrack
            : catDefs
              ? catDefs.careTrack
              : it.careTrack,
        formality:
          patch.formality !== undefined && Number.isFinite(Number(patch.formality))
            ? Math.max(1, Math.min(5, Math.round(Number(patch.formality))))
            : it.formality,
        warmth:
          patch.warmth !== undefined && Number.isFinite(Number(patch.warmth))
            ? Math.max(1, Math.min(5, Math.round(Number(patch.warmth))))
            : it.warmth,
        rainSafe: patch.rainSafe !== undefined ? Boolean(patch.rainSafe) : it.rainSafe,
        suede: patch.suede !== undefined ? Boolean(patch.suede) : it.suede,
        officeFriendly:
          patch.officeFriendly !== undefined ? Boolean(patch.officeFriendly) : it.officeFriendly,
        costEur:
          patch.costEur !== undefined
            ? patch.costEur === null || Number.isNaN(Number(patch.costEur))
              ? null
              : Math.max(0, Number(patch.costEur))
            : it.costEur,
        notes: patch.notes !== undefined ? String(patch.notes) : it.notes,
      };
    }),
  }));
}

export async function retagEnrichmentJobItems(opts: {
  user: AuthUser;
  jobId: string;
  itemIds?: string[];
  traceId?: string;
}): Promise<{
  job: EnrichmentJobRecord;
  succeededItemIds: Set<string>;
  modelUsed?: string;
  error?: string;
}> {
  const { user, jobId, traceId } = opts;
  const cfg = loadConfig(user.slug);
  const store = getMediaStore();
  const job = getEnrichmentJob(jobId);
  if (!job) throw new Error(`Enrichment job not found: ${jobId}`);

  const wantedIds = opts.itemIds?.length
    ? new Set(opts.itemIds)
    : new Set(job.items.filter((x) => x.tagSource === "fallback").map((x) => x.itemId));
  if (wantedIds.size === 0) {
    for (const it of job.items) {
      if (!it.committedGarmentId) wantedIds.add(it.itemId);
    }
  }

  const grouped = new Map<number, EnrichmentItemDraft[]>();
  for (const item of job.items) {
    if (!wantedIds.has(item.itemId)) continue;
    const arr = grouped.get(item.sheetIndex) || [];
    arr.push(item);
    grouped.set(item.sheetIndex, arr);
  }

  const succeededItemIds = new Set<string>();
  const tagMap = new Map<string, ReturnType<typeof buildFallbackTag>>();
  let modelUsed: string | undefined;
  let lastError: string | undefined;

  for (const [sheetIdx, sheetItems] of grouped.entries()) {
    const sheetPath = job.sheetImagePaths[sheetIdx];
    if (!sheetPath) continue;
    const storedSheet = await store.getObject(user.slug, sheetPath);
    if (!storedSheet) continue;

    const allSheetCells = job.items
      .filter((x) => x.sheetIndex === sheetIdx)
      .map((it) => ({
        cellLabel: it.cellLabel,
        originalFilename: it.originalFilename,
        deltaFromPrevSec: it.deltaFromPrevSec,
      }));

    const outcome = await tagContactSheetDetailed({
      sheetJpegBase64: storedSheet.buffer.toString("base64"),
      cells: allSheetCells,
      stylePack: job.stylePack,
      cfg,
      tenant: user,
      traceId,
    });
    modelUsed = outcome.modelUsed;
    if (outcome.error) lastError = outcome.error;

    for (const it of sheetItems) {
      const res = outcome.tags.get(it.cellLabel);
      if (res && res.source === "vlm") {
        succeededItemIds.add(it.itemId);
        tagMap.set(it.itemId, res.tag);
      }
    }
  }

  const updatedJob = updateDraftItemsAtomic(jobId, (curItems) => {
    const nextItems = curItems.map((it) => {
      const tag = tagMap.get(it.itemId);
      if (!tag) return it;
      return {
        ...it,
        tagSource: "vlm" as const,
        isDuplicateOf: tag.isDuplicateOf,
        isMultiItemPhoto: tag.isMultiItemPhoto,
        included: tag.isDuplicateOf ? false : it.included,
        name: tag.name,
        brand: tag.brand,
        category: tag.category,
        subcategory: tag.subcategory,
        primaryColor: tag.primaryColor,
        colorFamily: tag.colorFamily,
        pattern: tag.pattern,
        fabric: tag.fabric,
        fitSilhouette: tag.fitSilhouette,
        sleeveType: tag.sleeveType,
        collarType: tag.collarType,
        careLevel: tag.careLevel,
        careTrack: tag.careTrack || tag.category,
        formality: tag.formality,
        warmth: tag.warmth,
        rainSafe: tag.rainSafe,
        suede: tag.suede,
        officeFriendly: tag.officeFriendly,
        notes: tag.notes,
      };
    });
    const remainingFallbacks = nextItems.filter((x) => x.tagSource === "fallback").length;
    return {
      items: nextItems,
      batchPatch: {
        vlmModelUsed: modelUsed || job.vlmModelUsed || null,
        vlmWarning:
          remainingFallbacks > 0
            ? lastError || `${remainingFallbacks} item(s) still awaiting Vision AI tags`
            : null,
      },
    };
  });

  if (succeededItemIds.size > 0) {
    await removeRetagQueueItems(user.slug, {
      ids: Array.from(succeededItemIds).map((itemId) => `draft:${jobId}:${itemId}`),
    });
  }

  return { job: updatedJob, succeededItemIds, modelUsed, error: lastError };
}

export async function rotateEnrichmentItem(
  user: AuthUser,
  jobId: string,
  itemId: string,
  deltaCw = 90,
  methodOverride?: EnrichmentSegmentationMethod
): Promise<EnrichmentJobRecord> {
  const job = getEnrichmentJob(jobId);
  if (!job) throw new Error(`Enrichment job not found: ${jobId}`);
  const item = job.items.find((i) => i.itemId === itemId);
  if (!item) throw new Error(`Item not found in job: ${itemId}`);

  const store = getMediaStore();
  const cardObj = await store.getObject(user.slug, item.stagingCardPath);
  if (!cardObj) throw new Error("Staging card photo not found");

  const method = methodOverride || job.segMethod;
  const seg = await segmentAndOklchWithWorker({
    imageBuffer: cardObj.buffer,
    rotationCw: deltaCw,
    method,
  });

  const cardBuf = Buffer.from(seg.cardWebpBase64, "base64");
  const cutoutBuf = Buffer.from(seg.cutoutWebpBase64, "base64");
  if (!detectImageMagic(cardBuf) || !detectImageMagic(cutoutBuf)) {
    throw new Error("Worker returned invalid image payload during rotation");
  }

  await Promise.all([
    store.putObject(user.slug, item.stagingCardPath, cardBuf, "image/webp"),
    store.putObject(user.slug, item.stagingCutoutPath, cutoutBuf, "image/webp"),
  ]);

  return updateDraftItemsAtomic(jobId, (items) => ({
    items: items.map((it) => {
      if (it.itemId !== itemId) return it;
      return {
        ...it,
        rotationCw: (((it.rotationCw + deltaCw) % 360) + 360) % 360,
        cardRotated: true,
        imageVersion: it.imageVersion + 1,
        segmented: seg.segmented,
        segmentationMethod: seg.segmentationMethod,
        fgRatio: seg.fgRatio,
        dominantHex: seg.dominantHex,
        oklch: seg.oklch,
        undertone: seg.undertone,
        value: seg.value,
        swatches: seg.swatches,
        colorFamily: it.tagSource === "fallback" ? seg.suggestedColorFamily : it.colorFamily,
        primaryColor: it.tagSource === "fallback" ? seg.suggestedPrimaryColor : it.primaryColor,
      };
    }),
  }));
}

export async function commitEnrichmentJob(
  user: AuthUser,
  jobId: string,
  traceId?: string
): Promise<{ job: EnrichmentJobRecord; garments: Garment[] }> {
  const db = getDb();
  const nowIso = new Date().toISOString();

  {
    const pre = db
      .prepare("SELECT status, user_slug FROM enrichment_batches WHERE id = ?")
      .get(jobId) as { status?: string; user_slug?: string } | undefined;
    if (pre && String(pre.status) === "committing") {
      reconcileStaleCommittingBatch(String(pre.user_slug || ""), jobId);
    }
  }

  let included: EnrichmentItemDraft[] = [];

  db.exec("BEGIN IMMEDIATE");
  try {
    const batchRow = db
      .prepare("SELECT * FROM enrichment_batches WHERE id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    if (!batchRow) {
      throw new Error(`Enrichment job not found: ${jobId}`);
    }
    const status = String(batchRow.status) as EnrichmentJobStatus;
    if (status === "committed") {
      const itemRows = db
        .prepare("SELECT * FROM enrichment_draft_items WHERE batch_id = ? ORDER BY sort_order ASC")
        .all(jobId) as Record<string, unknown>[];
      db.exec("COMMIT");
      return { job: rowToBatch(batchRow, itemRows), garments: [] };
    }
    if (status !== "awaiting_review") {
      throw new JobConflictError(
        `Enrichment job '${jobId}' cannot be committed while in '${status}' status.`
      );
    }

    const itemRows = db
      .prepare("SELECT * FROM enrichment_draft_items WHERE batch_id = ? ORDER BY sort_order ASC")
      .all(jobId) as Record<string, unknown>[];
    const items = itemRows
      .map((r) => safeJsonParse<EnrichmentItemDraft | null>(r.item_json, null))
      .filter((x): x is EnrichmentItemDraft => Boolean(x));
    included = items.filter((i) => i.included);
    if (included.length === 0) {
      throw new Error("Select at least one item to commit into your closet");
    }

    const upd = db
      .prepare(
        `UPDATE enrichment_batches
         SET status = 'committing',
             stage_label = 'Committing selected pieces to closet...',
             error = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'awaiting_review'`
      )
      .run(nowIso, jobId);
    if (Number(upd.changes || 0) !== 1) {
      throw new JobConflictError(`Enrichment job '${jobId}' is already committing.`);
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

  const store = getMediaStore();
  const garmentsToInsert: Garment[] = [];
  const itemToGarmentId: Array<{ itemId: string; garmentId: string }> = [];

  try {
    for (let i = 0; i < included.length; i++) {
      const it = included[i];
      const garmentId = `enr_${jobId}_${it.itemId}`;
      const cardRel = `garments/cards/${garmentId}.webp`;
      const cutoutRel = `garments/cutouts/${garmentId}.webp`;

      const cardObj = await store.getObject(user.slug, it.stagingCardPath);
      if (!cardObj) {
        throw new Error(`Missing staged card for ${it.originalFilename}`);
      }
      const cutoutObj = await store.getObject(user.slug, it.stagingCutoutPath);
      await Promise.all([
        store.putObject(user.slug, cardRel, cardObj.buffer, "image/webp"),
        store.putObject(user.slug, cutoutRel, (cutoutObj || cardObj).buffer, "image/webp"),
      ]);

      itemToGarmentId.push({ itemId: it.itemId, garmentId });
      garmentsToInsert.push({
        id: garmentId,
        name: it.name,
        brand: it.brand,
        category: it.category,
        subcategory: it.subcategory,
        primaryColor: it.primaryColor,
        colorFamily: it.colorFamily,
        dominantHex: it.dominantHex,
        oklch: it.oklch,
        undertone: it.undertone,
        value: it.value,
        swatches: it.swatches,
        pattern: it.pattern,
        fabric: it.fabric,
        fitSilhouette: it.fitSilhouette,
        sleeveType: it.sleeveType,
        collarType: it.collarType,
        careLevel: it.careLevel,
        careTrack: it.careTrack || it.category,
        formality: it.formality,
        warmth: it.warmth,
        rainSafe: it.rainSafe,
        suede: it.suede,
        officeFriendly: it.officeFriendly,
        status: "owned",
        laundryState: "clean_ready",
        wearsSinceWash: 0,
        maxWearsOverride: null,
        totalWears: 0,
        costEur: it.costEur,
        lastWornAt: null,
        stateChangedAt: null,
        readyAt: null,
        cardImage: `/api/media/${cardRel}`,
        cutoutImage: `/api/media/${cutoutRel}`,
        segmented: it.segmented,
        notes: it.notes,
      });
    }

    const committedAt = new Date().toISOString();
    commitEnrichmentGarmentsAtomically({
      batchId: jobId,
      garments: garmentsToInsert,
      itemToGarmentId,
      stageLabel: `Committed ${garmentsToInsert.length} pieces to closet`,
      updatedAt: committedAt,
    });
  } catch (err) {
    // Revert committing -> awaiting_review so user can retry without losing review edits
    const msg = err instanceof Error ? err.message : "Commit failed";
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare(
        `UPDATE enrichment_batches
         SET status = 'awaiting_review',
             stage_label = 'Ready for review (commit retry available)',
             error = ?,
             updated_at = ?
         WHERE id = ? AND status = 'committing'`
      ).run(msg, new Date().toISOString(), jobId);
      db.exec("COMMIT");
    } catch {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
    throw err;
  }

  // Best-effort cleanup of staging objects once DB + MediaStore commit succeeded
  try {
    const stagedKeys = await store.listPrefix(user.slug, `garments/staging/${jobId}/`);
    for (const k of stagedKeys) {
      await store.deleteObject(user.slug, k).catch(() => {});
    }
  } catch {
    // ignore cleanup failure
  }

  logInfo({
    traceId,
    category: "wardrobe.mutations",
    event: "enrichment.committed",
    ok: true,
    meta: { jobId, count: garmentsToInsert.length },
  });

  return { job: getEnrichmentJob(jobId)!, garments: garmentsToInsert };
}

export async function deleteEnrichmentJob(user: AuthUser, jobId: string): Promise<boolean> {
  if (!ENRICHMENT_JOB_ID_RE.test(String(jobId || ""))) {
    return false;
  }
  const db = getDb();
  const exists = db
    .prepare("SELECT id FROM enrichment_batches WHERE id = ?")
    .get(jobId) as { id: string } | undefined;
  if (!exists) {
    return false;
  }

  await removeRetagQueueItems(user.slug, { jobId });
  const store = getMediaStore();
  try {
    const stagedKeys = await store.listPrefix(user.slug, `garments/staging/${jobId}/`);
    for (const k of stagedKeys) {
      await store.deleteObject(user.slug, k).catch(() => {});
    }
  } catch {
    // ignore cleanup error
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM enrichment_draft_items WHERE batch_id = ?").run(jobId);
    const del = db.prepare("DELETE FROM enrichment_batches WHERE id = ?").run(jobId);
    db.exec("COMMIT");
    return Number(del.changes || 0) > 0;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

registerEnrichmentRetagSeam({
  listEnrichmentJobs,
  getEnrichmentJob,
  retagEnrichmentJobItems,
});

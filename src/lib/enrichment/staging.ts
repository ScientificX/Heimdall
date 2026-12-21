import fs from "node:fs";
import { getDb } from "../db";
import { findLatestJobByIdempotencyKey, getJobsDbPath } from "../jobs/queue";
import { logInfo, logWarn } from "../observability/logger";
import type {
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  EnrichmentJobStatus,
  EnrichmentSegmentationMethod,
  StylePackId,
} from "../../types";

export const ENRICHMENT_JOB_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function rowToBatch(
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

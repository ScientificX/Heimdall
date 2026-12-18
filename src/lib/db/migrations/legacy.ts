import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isValidSignatureHash } from "../../antigravity/security";
import { logError } from "../../observability/logger";
import type {
  BakeQueueItem,
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  VisionRetagQueueItem,
  VisionRetagQueueState,
} from "../../../types";

export function migrateLegacyBakeQueueIfNeeded(db: DatabaseSync, dataDir: string): void {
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

export function migrateLegacyEnrichmentJobsIfNeeded(db: DatabaseSync, dataDir: string): void {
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

export function migrateLegacyRetagQueueIfNeeded(db: DatabaseSync, dataDir: string): void {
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

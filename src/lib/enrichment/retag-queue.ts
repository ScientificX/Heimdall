import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "../core/config";
import {
  type GarmentVlmPatch,
  getAllGarments,
  getDb,
  getGarmentById,
  updateGarmentVlmFields,
  updateGarmentVlmFieldsBatch,
} from "../db";
import { normalizeBatchWithWorker, type WorkerNormalizedItem } from "./client";
import { getEnrichmentRetagSeam } from "./retag-seam";
import { tagContactSheetDetailed, tagSingleGarment, type VlmGarmentTag } from "./tagger";
import {
  getJobsDb,
  getJobsDbPath,
  type JobHandlerContext,
  type JobStageOutcome,
  listJobs,
  resolveSpoolRelPath,
  toSpoolRelPath,
} from "../jobs/queue";
import { logInfo, logWarn } from "../observability/logger";
import { getMediaStore, normalizeMediaRelPath } from "../core/media-store";
import type {
  AuthUser,
  Garment,
  StylePackId,
  VisionRetagQueueItem,
  VisionRetagQueueState,
  VisionRetagScope,
} from "../../types";

const DIRECT_RETAG_ACTIVE_GLOBAL = "__heimdallDirectRetagActive";

function getDirectRetagActiveSet(): Set<string> {
  const g = globalThis as unknown as Record<string, Set<string> | undefined>;
  if (!g[DIRECT_RETAG_ACTIVE_GLOBAL]) {
    g[DIRECT_RETAG_ACTIVE_GLOBAL] = new Set();
  }
  return g[DIRECT_RETAG_ACTIVE_GLOBAL]!;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hasActiveRetagBatchJob(userSlug?: string): boolean {
  if (!userSlug) return false;
  try {
    if (!fs.existsSync(getJobsDbPath())) return false;
    getJobsDb();
    return (
      listJobs({
        userSlug,
        type: "retag.batch",
        statuses: ["queued", "running"],
        limit: 1,
      }).length > 0
    );
  } catch {
    return false;
  }
}

function rowToRetagItem(row: Record<string, unknown>): VisionRetagQueueItem | null {
  const parsed = safeJsonParse<Partial<VisionRetagQueueItem> | null>(row.payload_json, null);
  const id = String(row.id || parsed?.id || "");
  if (!id) return null;
  const targetType =
    row.target_type === "draft_item" || parsed?.targetType === "draft_item"
      ? "draft_item"
      : "committed_garment";
  return {
    id,
    targetType,
    garmentId: row.garment_id ? String(row.garment_id) : parsed?.garmentId,
    jobId: row.batch_id ? String(row.batch_id) : parsed?.jobId,
    itemId: row.item_id ? String(row.item_id) : parsed?.itemId,
    name: String(parsed?.name || "Garment"),
    originalFilename: parsed?.originalFilename,
    currentCategory: (parsed?.currentCategory || "shirt") as VisionRetagQueueItem["currentCategory"],
    currentSubcategory: String(parsed?.currentSubcategory || "dress_shirt"),
    cardImage: String(parsed?.cardImage || ""),
    reason: String(row.reason ?? parsed?.reason ?? ""),
    attempts: Number(row.attempts ?? parsed?.attempts ?? 0),
    lastError: row.last_error ? String(row.last_error) : parsed?.lastError,
    queuedAt: String(row.queued_at || parsed?.queuedAt || new Date().toISOString()),
    updatedAt: String(row.updated_at || parsed?.updatedAt || new Date().toISOString()),
  };
}

function readRetagQueueFromDb(userSlug?: string): VisionRetagQueueState {
  const dataDir = path.resolve(getDataDir(userSlug));
  const db = getDb();
  const itemRows = db
    .prepare("SELECT * FROM retag_queue ORDER BY queued_at ASC, id ASC")
    .all() as Record<string, unknown>[];
  const items = itemRows
    .map(rowToRetagItem)
    .filter((x): x is VisionRetagQueueItem => Boolean(x));

  const meta = db
    .prepare("SELECT * FROM retag_queue_meta WHERE id = 1")
    .get() as Record<string, unknown> | undefined;

  const isRunningInMemory = getDirectRetagActiveSet().has(dataDir);
  const isRunningInQueue = hasActiveRetagBatchJob(userSlug);
  const effectiveRunning = Boolean(isRunningInMemory || isRunningInQueue);

  return {
    items,
    running: effectiveRunning,
    processed: Number(meta?.processed || 0),
    total: Number(meta?.total || 0),
    updatedCount: Number(meta?.updated_count || 0),
    failedCount: Number(meta?.failed_count || 0),
    modelUsed: meta?.model_used ? String(meta.model_used) : undefined,
    lastRunAt: meta?.last_run_at ? String(meta.last_run_at) : undefined,
    lastError: meta?.last_error ? String(meta.last_error) : undefined,
  };
}

function updateRetagQueueMeta(patch: {
  running?: boolean;
  processed?: number;
  total?: number;
  updatedCount?: number;
  failedCount?: number;
  modelUsed?: string | null;
  lastRunAt?: string | null;
  lastError?: string | null;
}): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const cur = db
      .prepare("SELECT * FROM retag_queue_meta WHERE id = 1")
      .get() as Record<string, unknown> | undefined;
    const nextRunning =
      patch.running !== undefined ? (patch.running ? 1 : 0) : Number(cur?.running || 0);
    const nextProcessed =
      patch.processed !== undefined ? patch.processed : Number(cur?.processed || 0);
    const nextTotal = patch.total !== undefined ? patch.total : Number(cur?.total || 0);
    const nextUpdated =
      patch.updatedCount !== undefined ? patch.updatedCount : Number(cur?.updated_count || 0);
    const nextFailed =
      patch.failedCount !== undefined ? patch.failedCount : Number(cur?.failed_count || 0);
    const nextModel =
      patch.modelUsed !== undefined
        ? patch.modelUsed
        : cur?.model_used
          ? String(cur.model_used)
          : null;
    const nextLastRun =
      patch.lastRunAt !== undefined
        ? patch.lastRunAt
        : cur?.last_run_at
          ? String(cur.last_run_at)
          : null;
    const nextLastErr =
      patch.lastError !== undefined
        ? patch.lastError
        : cur?.last_error
          ? String(cur.last_error)
          : null;

    db.prepare(`
      INSERT OR REPLACE INTO retag_queue_meta (
        id, running, processed, total, updated_count, failed_count,
        model_used, last_run_at, last_error
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nextRunning,
      nextProcessed,
      nextTotal,
      nextUpdated,
      nextFailed,
      nextModel,
      nextLastRun,
      nextLastErr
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

export function isFallbackTaggedGarment(g: Garment): boolean {
  const notes = (g.notes || "").trim();
  return (
    notes === "Cataloged via Heimdall enrichment pipeline" ||
    notes.startsWith("Fallback metadata")
  );
}

export function getVisionRetagQueue(userSlug?: string): VisionRetagQueueState {
  return readRetagQueueFromDb(userSlug);
}

export async function enqueueRetagItems(
  userSlug: string,
  newItems: Array<
    Omit<VisionRetagQueueItem, "id" | "attempts" | "queuedAt" | "updatedAt"> & {
      id?: string;
    }
  >
): Promise<VisionRetagQueueState> {
  if (newItems.length === 0) return getVisionRetagQueue(userSlug);
  const db = getDb();
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const getExisting = db.prepare(
      "SELECT attempts, last_error, queued_at FROM retag_queue WHERE id = ?"
    );
    const upsert = db.prepare(`
      INSERT OR REPLACE INTO retag_queue (
        id, target_type, garment_id, batch_id, item_id, reason,
        attempts, last_error, payload_json, queued_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const raw of newItems) {
      const id =
        raw.id ||
        (raw.targetType === "committed_garment"
          ? `garment:${raw.garmentId}`
          : `draft:${raw.jobId}:${raw.itemId}`);
      const existing = getExisting.get(id) as
        | { attempts: number; last_error: string | null; queued_at: string }
        | undefined;
      const item: VisionRetagQueueItem = {
        id,
        targetType: raw.targetType,
        garmentId: raw.garmentId,
        jobId: raw.jobId,
        itemId: raw.itemId,
        name: raw.name,
        originalFilename: raw.originalFilename,
        currentCategory: raw.currentCategory,
        currentSubcategory: raw.currentSubcategory,
        cardImage: raw.cardImage,
        reason: raw.reason,
        attempts: Number(existing?.attempts || 0),
        lastError: raw.lastError ?? existing?.last_error ?? undefined,
        queuedAt: existing?.queued_at || now,
        updatedAt: now,
      };
      upsert.run(
        id,
        item.targetType,
        item.garmentId ?? null,
        item.jobId ?? null,
        item.itemId ?? null,
        item.reason,
        item.attempts,
        item.lastError ?? null,
        JSON.stringify(item),
        item.queuedAt,
        now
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

  return getVisionRetagQueue(userSlug);
}

export async function promoteCommittedRetagItems(
  _userSlug: string,
  jobId: string,
  itemToGarment: Map<string, Garment>
): Promise<void> {
  if (itemToGarment.size === 0) return;
  const db = getDb();
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db
      .prepare("SELECT * FROM retag_queue WHERE target_type = 'draft_item' AND batch_id = ?")
      .all(jobId) as Record<string, unknown>[];
    if (rows.length > 0) {
      const insertIgnore = db.prepare(`
        INSERT OR IGNORE INTO retag_queue (
          id, target_type, garment_id, batch_id, item_id, reason,
          attempts, last_error, payload_json, queued_at, updated_at
        ) VALUES (?, 'committed_garment', ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
      `);
      const delRow = db.prepare("DELETE FROM retag_queue WHERE id = ?");

      for (const r of rows) {
        const itemId = r.item_id ? String(r.item_id) : "";
        const committed = itemId ? itemToGarment.get(itemId) : undefined;
        if (!committed) continue;
        const parsed = rowToRetagItem(r);
        const promotedId = `garment:${committed.id}`;
        const payload: VisionRetagQueueItem = {
          id: promotedId,
          targetType: "committed_garment",
          garmentId: committed.id,
          name: committed.name,
          originalFilename: parsed?.originalFilename,
          currentCategory: committed.category,
          currentSubcategory: committed.subcategory,
          cardImage: committed.cardImage,
          reason: String(r.reason || parsed?.reason || "Fallback metadata"),
          attempts: Number(r.attempts || 0),
          lastError: r.last_error ? String(r.last_error) : undefined,
          queuedAt: String(r.queued_at || now),
          updatedAt: now,
        };
        insertIgnore.run(
          promotedId,
          committed.id,
          payload.reason,
          payload.attempts,
          payload.lastError ?? null,
          JSON.stringify(payload),
          payload.queuedAt,
          now
        );
        delRow.run(String(r.id));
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

export async function removeRetagQueueItems(
  userSlug: string,
  opts: { ids?: string[]; jobId?: string; clearAll?: boolean }
): Promise<VisionRetagQueueState> {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (opts.clearAll) {
      db.prepare("DELETE FROM retag_queue").run();
      db.prepare(
        `INSERT INTO retag_queue_meta (id, running, processed, total, updated_count, failed_count, last_error)
         VALUES (1, 0, 0, 0, 0, 0, NULL)
         ON CONFLICT(id) DO UPDATE SET last_error = NULL`
      ).run();
    } else {
      if (opts.ids && opts.ids.length > 0) {
        const delId = db.prepare("DELETE FROM retag_queue WHERE id = ?");
        for (const id of opts.ids) {
          if (id) delId.run(id);
        }
      }
      if (opts.jobId) {
        db.prepare("DELETE FROM retag_queue WHERE batch_id = ?").run(opts.jobId);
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

  return getVisionRetagQueue(userSlug);
}

function recordRetagChunkOutcome(opts: {
  succeededIds: Iterable<string>;
  pruneIds?: Iterable<string>;
  failedErrorsById: Map<string, string>;
}): void {
  const db = getDb();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const delStmt = db.prepare("DELETE FROM retag_queue WHERE id = ?");
    for (const id of opts.succeededIds) {
      delStmt.run(id);
    }
    if (opts.pruneIds) {
      for (const id of opts.pruneIds) {
        delStmt.run(id);
      }
    }
    if (opts.failedErrorsById.size > 0) {
      const selStmt = db.prepare("SELECT * FROM retag_queue WHERE id = ?");
      const updStmt = db.prepare(
        "UPDATE retag_queue SET attempts = ?, last_error = ?, payload_json = ?, updated_at = ? WHERE id = ?"
      );
      for (const [id, errMsg] of opts.failedErrorsById.entries()) {
        const row = selStmt.get(id) as Record<string, unknown> | undefined;
        if (!row) continue;
        const nextAttempts = Number(row.attempts || 0) + 1;
        const item = rowToRetagItem(row);
        if (item) {
          item.attempts = nextAttempts;
          item.lastError = errMsg;
          item.updatedAt = nowIso;
          updStmt.run(nextAttempts, errMsg, JSON.stringify(item), nowIso, id);
        } else {
          updStmt.run(nextAttempts, errMsg, String(row.payload_json || "{}"), nowIso, id);
        }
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

async function readGarmentCardBuffer(
  userSlug: string,
  garment: Garment
): Promise<{ buffer: Buffer; mimeType: string; filename: string } | null> {
  const store = getMediaStore();
  const candidates = [garment.cardImage, garment.cutoutImage].filter(Boolean);
  for (const url of candidates) {
    if (url.startsWith("/api/media/")) {
      try {
        const rel = normalizeMediaRelPath(url.slice("/api/media/".length));
        const obj = await store.getObject(userSlug, rel);
        if (obj && obj.buffer.length > 0) {
          return {
            buffer: obj.buffer,
            mimeType: obj.contentType || "image/webp",
            filename: path.basename(rel) || `${garment.id}.webp`,
          };
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Deterministic `[C-02]` contact-sheet item matcher:
 * Matches each normalized item back to `loaded` by parsing its `01_`..`09_` prefix
 * from `originalFilename` (never trusting array position alone).
 */
export function mapNormalizedItemsByPrefix<T>(
  normalizedItems: WorkerNormalizedItem[],
  loaded: T[]
): Array<{ entry: T; normItem: WorkerNormalizedItem }> | null {
  if (normalizedItems.length !== loaded.length || loaded.length === 0) {
    return null;
  }
  const matched: Array<{ entry: T; normItem: WorkerNormalizedItem }> = [];
  const usedIndices = new Set<number>();

  for (const normItem of normalizedItems) {
    const base = path.posix.basename(String(normItem.originalFilename || "").replace(/\\/g, "/"));
    const m = /^(\d+)_/.exec(base);
    if (!m) return null;
    const idx = Number(m[1]) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= loaded.length) {
      return null;
    }
    if (usedIndices.has(idx)) {
      return null;
    }
    usedIndices.add(idx);
    matched.push({ entry: loaded[idx], normItem });
  }

  return matched.length === loaded.length ? matched : null;
}

function buildVlmGarmentPatch(t: VlmGarmentTag, modelUsed?: string): GarmentVlmPatch {
  return {
    name: t.name,
    brand: t.brand,
    category: t.category,
    subcategory: t.subcategory,
    primaryColor: t.primaryColor,
    colorFamily: t.colorFamily,
    pattern: t.pattern,
    fabric: t.fabric,
    fitSilhouette: t.fitSilhouette,
    sleeveType: t.sleeveType,
    collarType: t.collarType,
    careLevel: t.careLevel,
    careTrack: t.careTrack || t.category,
    formality: t.formality,
    warmth: t.warmth,
    rainSafe: t.rainSafe,
    suede: t.suede,
    officeFriendly: t.officeFriendly,
    notes: t.notes || `Vision AI cataloged (${modelUsed || "vlm"})`,
  };
}

export async function enqueueScopedRetagItems(opts: {
  user: AuthUser;
  scope: VisionRetagScope;
  garmentIds?: string[];
  jobId?: string;
  itemIds?: string[];
}): Promise<{ queue: VisionRetagQueueState; targetIds: string[] }> {
  const { user, scope } = opts;
  const allGarments = getAllGarments();
  const garmentsById = new Map(allGarments.map((g) => [g.id, g]));

  const toEnqueue: Array<
    Omit<VisionRetagQueueItem, "id" | "attempts" | "queuedAt" | "updatedAt">
  > = [];

  if (scope === "fallback_queue") {
    for (const g of allGarments) {
      if (g.status === "wishlist") continue;
      if (isFallbackTaggedGarment(g)) {
        toEnqueue.push({
          targetType: "committed_garment",
          garmentId: g.id,
          name: g.name,
          currentCategory: g.category,
          currentSubcategory: g.subcategory,
          cardImage: g.cardImage,
          reason: "Fallback tag detected in closet",
        });
      }
    }
    const { listEnrichmentJobs } = getEnrichmentRetagSeam();
    for (const job of listEnrichmentJobs()) {
      if (job.status === "committed") continue;
      for (const it of job.items) {
        if (it.tagSource === "fallback" && !it.committedGarmentId) {
          toEnqueue.push({
            targetType: "draft_item",
            jobId: job.jobId,
            itemId: it.itemId,
            name: it.name,
            originalFilename: it.originalFilename,
            currentCategory: it.category,
            currentSubcategory: it.subcategory,
            cardImage: `/api/media/${it.stagingCardPath}`,
            reason: job.vlmWarning || "Fallback tag during batch import",
          });
        }
      }
    }
  } else if (scope === "selected" || scope === "filtered") {
    const labelReason =
      scope === "selected" ? "Selected for Vision AI re-tag" : "Queued from active Closet filter";
    for (const gid of opts.garmentIds || []) {
      const g = garmentsById.get(gid);
      if (!g) continue;
      toEnqueue.push({
        targetType: "committed_garment",
        garmentId: g.id,
        name: g.name,
        currentCategory: g.category,
        currentSubcategory: g.subcategory,
        cardImage: g.cardImage,
        reason: labelReason,
      });
    }
    if (opts.jobId) {
      const { getEnrichmentJob } = getEnrichmentRetagSeam();
      const job = getEnrichmentJob(opts.jobId);
      if (job && job.status !== "committed") {
        const wanted = opts.itemIds?.length ? new Set(opts.itemIds) : null;
        for (const it of job.items) {
          if (wanted && !wanted.has(it.itemId)) continue;
          if (!wanted && it.tagSource !== "fallback") continue;
          toEnqueue.push({
            targetType: "draft_item",
            jobId: job.jobId,
            itemId: it.itemId,
            name: it.name,
            originalFilename: it.originalFilename,
            currentCategory: it.category,
            currentSubcategory: it.subcategory,
            cardImage: `/api/media/${it.stagingCardPath}`,
            reason: labelReason,
          });
        }
      }
    }
  } else if (scope === "all") {
    for (const g of allGarments) {
      if (g.status === "wishlist") continue;
      toEnqueue.push({
        targetType: "committed_garment",
        garmentId: g.id,
        name: g.name,
        currentCategory: g.category,
        currentSubcategory: g.subcategory,
        cardImage: g.cardImage,
        reason: "Full closet Vision AI re-tag",
      });
    }
  }

  const queue = await enqueueRetagItems(user.slug, toEnqueue);
  const scopedIds =
    scope === "fallback_queue"
      ? new Set(queue.items.map((x) => x.id))
      : new Set(
          toEnqueue.map((raw) =>
            raw.targetType === "committed_garment"
              ? `garment:${raw.garmentId}`
              : `draft:${raw.jobId}:${raw.itemId}`
          )
        );
  const targetIds = queue.items.filter((x) => scopedIds.has(x.id)).map((x) => x.id);
  return { queue, targetIds };
}

interface RetagBatchCheckpoint {
  scope?: VisionRetagScope;
  pendingIds?: string[] | null;
  attemptedIds?: string[];
  total?: number;
  processed?: number;
  updatedGarmentsCount?: number;
  updatedDraftsCount?: number;
  failedCount?: number;
  modelUsed?: string;
  lastError?: string;
  tick?: number;
  currentChunk?:
    | {
        kind: "draft_batch";
        batchId: string;
        queueIds: string[];
        itemIds: string[];
      }
    | {
        kind: "sheet";
        sheetRelPath: string;
        entries: Array<{
          queueId: string;
          garmentId: string;
          cellLabel: string;
          garmentName: string;
        }>;
      }
    | {
        kind: "single";
        entries: Array<{
          queueId: string;
          garmentId: string;
        }>;
      };
}

function unlinkQuietly(absPath: string): void {
  try {
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
  } catch {
    // ignore
  }
}

export async function handleRetagBatchJob(ctx: JobHandlerContext): Promise<JobStageOutcome> {
  const cp = (ctx.job.checkpoint || {}) as RetagBatchCheckpoint;
  const scope = (cp.scope || (ctx.job.payload?.scope as VisionRetagScope) || "fallback_queue") as VisionRetagScope;
  const pendingIds = Array.isArray(cp.pendingIds) ? cp.pendingIds : null;
  const attemptedSet = new Set<string>(Array.isArray(cp.attemptedIds) ? cp.attemptedIds : []);
  let total = typeof cp.total === "number" && cp.total > 0 ? cp.total : 0;
  let processed = typeof cp.processed === "number" ? cp.processed : 0;
  let updatedGarmentsCount =
    typeof cp.updatedGarmentsCount === "number" ? cp.updatedGarmentsCount : 0;
  let updatedDraftsCount =
    typeof cp.updatedDraftsCount === "number" ? cp.updatedDraftsCount : 0;
  let failedCount = typeof cp.failedCount === "number" ? cp.failedCount : 0;
  let modelUsed = typeof cp.modelUsed === "string" ? cp.modelUsed : undefined;
  let lastError = typeof cp.lastError === "string" ? cp.lastError : undefined;
  const tick = typeof cp.tick === "number" ? cp.tick : 0;

  const cfg = loadConfig(ctx.user.slug);
  const stylePack: StylePackId = cfg.userProfile.stylePack || "menswear";

  if (ctx.job.stage === "prep") {
    const queue = getVisionRetagQueue(ctx.user.slug);
    const pendingSet = pendingIds ? new Set(pendingIds) : null;
    const rawRemaining = queue.items.filter(
      (it) => !attemptedSet.has(it.id) && (!pendingSet || pendingSet.has(it.id))
    );

    if (total === 0) {
      total = Math.max(1, rawRemaining.length);
    }

    // Prune stale committed garments or missing/committed enrichment batches ([H-08])
    const { getEnrichmentJob } = getEnrichmentRetagSeam();
    const staleIds: string[] = [];
    const batchCache = new Map<string, ReturnType<typeof getEnrichmentJob>>();
    const liveRemaining: VisionRetagQueueItem[] = [];

    for (const qt of rawRemaining) {
      if (qt.targetType === "draft_item") {
        if (!qt.jobId || !qt.itemId) {
          staleIds.push(qt.id);
          continue;
        }
        let batch = batchCache.get(qt.jobId);
        if (batch === undefined) {
          batch = getEnrichmentJob(qt.jobId);
          batchCache.set(qt.jobId, batch);
        }
        const draftItem = batch?.items.find((x) => x.itemId === qt.itemId);
        if (!batch || batch.status === "committed" || !draftItem || draftItem.committedGarmentId) {
          staleIds.push(qt.id);
          continue;
        }
        liveRemaining.push(qt);
      } else {
        if (!qt.garmentId || !getGarmentById(qt.garmentId)) {
          staleIds.push(qt.id);
          continue;
        }
        liveRemaining.push(qt);
      }
    }

    if (staleIds.length > 0) {
      recordRetagChunkOutcome({
        succeededIds: [],
        pruneIds: staleIds,
        failedErrorsById: new Map(),
      });
      for (const id of staleIds) {
        attemptedSet.add(id);
        processed += 1;
      }
    }

    if (liveRemaining.length === 0) {
      const nowIso = new Date().toISOString();
      updateRetagQueueMeta({
        running: false,
        processed,
        total,
        updatedCount: updatedGarmentsCount + updatedDraftsCount,
        failedCount,
        modelUsed: modelUsed ?? null,
        lastRunAt: nowIso,
        lastError: lastError ?? null,
      });
      logInfo({
        traceId: ctx.job.traceId,
        jobId: ctx.job.id,
        category: "wardrobe.mutations",
        event: "retag.batch_completed",
        ok: failedCount === 0,
        meta: {
          scope,
          updatedGarmentsCount,
          updatedDraftsCount,
          failedCount,
          remainingInQueue: getVisionRetagQueue(ctx.user.slug).items.length,
          modelUsed,
        },
      });
      return {
        outcome: "completed",
        checkpoint: {
          scope,
          pendingIds,
          attemptedIds: Array.from(attemptedSet),
          total,
          processed,
          updatedGarmentsCount,
          updatedDraftsCount,
          failedCount,
          modelUsed,
          lastError,
          tick,
        },
        result: {
          updatedGarmentsCount,
          updatedDraftsCount,
          failedCount,
          modelUsed,
          lastError,
        },
        progressDone: total,
        progressTotal: total,
        progressLabel: `Re-tagged ${updatedGarmentsCount + updatedDraftsCount} item(s)`,
      };
    }

    updateRetagQueueMeta({
      running: true,
      processed,
      total,
      updatedCount: updatedGarmentsCount + updatedDraftsCount,
      failedCount,
      modelUsed: modelUsed ?? null,
      lastError: lastError ?? null,
    });

    // Draft batch first if first remaining item is a draft_item
    if (liveRemaining[0].targetType === "draft_item") {
      const targetBatchId = liveRemaining[0].jobId!;
      const draftChunk = liveRemaining
        .filter((it) => it.targetType === "draft_item" && it.jobId === targetBatchId)
        .slice(0, 9);
      return {
        outcome: "requeue",
        stage: "tag",
        pool: "vlm_tagger",
        priority: 40,
        maxAttempts: 3,
        checkpoint: {
          scope,
          pendingIds,
          attemptedIds: Array.from(attemptedSet),
          total,
          processed,
          updatedGarmentsCount,
          updatedDraftsCount,
          failedCount,
          modelUsed,
          lastError,
          tick: tick + 1,
          currentChunk: {
            kind: "draft_batch",
            batchId: targetBatchId,
            queueIds: draftChunk.map((d) => d.id),
            itemIds: draftChunk.map((d) => d.itemId!),
          },
        },
        progressDone: Math.min(total, processed),
        progressTotal: total,
        progressLabel: `Tagging draft batch (${Math.min(total, processed + 1)}/${total})`,
      };
    }

    const garmentChunk = liveRemaining
      .filter((it) => it.targetType === "committed_garment" && it.garmentId)
      .slice(0, 9);

    const loaded: Array<{
      queueItem: VisionRetagQueueItem;
      garment: Garment;
      buffer: Buffer;
      mimeType: string;
      filename: string;
    }> = [];
    const missingCards = new Map<string, string>();

    for (const qt of garmentChunk) {
      const g = getGarmentById(qt.garmentId!);
      if (!g) {
        recordRetagChunkOutcome({
          succeededIds: [],
          pruneIds: [qt.id],
          failedErrorsById: new Map(),
        });
        attemptedSet.add(qt.id);
        processed += 1;
        continue;
      }
      const media = await readGarmentCardBuffer(ctx.user.slug, g);
      if (!media) {
        processed += 1;
        failedCount += 1;
        lastError = "Card image missing in MediaStore";
        missingCards.set(qt.id, lastError);
        attemptedSet.add(qt.id);
        continue;
      }
      loaded.push({ queueItem: qt, garment: g, ...media });
    }

    if (missingCards.size > 0) {
      recordRetagChunkOutcome({
        succeededIds: [],
        failedErrorsById: missingCards,
      });
    }

    if (loaded.length === 0) {
      return {
        outcome: "requeue",
        stage: "prep",
        pool: "cv_sidecar",
        priority: 40,
        maxAttempts: 2,
        checkpoint: {
          scope,
          pendingIds,
          attemptedIds: Array.from(attemptedSet),
          total,
          processed,
          updatedGarmentsCount,
          updatedDraftsCount,
          failedCount,
          modelUsed,
          lastError,
          tick: tick + 1,
        },
        progressDone: Math.min(total, processed),
        progressTotal: total,
        progressLabel: `Preparing Vision AI batch (${Math.min(total, processed)}/${total})`,
      };
    }

    if (loaded.length >= 2) {
      try {
        const normalized = await normalizeBatchWithWorker({
          files: loaded.map((x, idx) => ({
            name: `${String(idx + 1).padStart(2, "0")}_${x.filename}`,
            buffer: x.buffer,
            mimeType: x.mimeType,
          })),
          maxItems: 9,
          preserveOrder: true,
        });
        const sheet = normalized.sheets[0];
        const matched = sheet ? mapNormalizedItemsByPrefix(normalized.items, loaded) : null;
        if (sheet && matched) {
          fs.mkdirSync(ctx.spoolDir, { recursive: true });
          const sheetAbs = path.join(ctx.spoolDir, `retag_sheet_${tick}.jpg`);
          fs.writeFileSync(sheetAbs, Buffer.from(sheet.jpegBase64, "base64"));
          const sheetRelPath = toSpoolRelPath(sheetAbs);
          return {
            outcome: "requeue",
            stage: "tag",
            pool: "vlm_tagger",
            priority: 40,
            maxAttempts: 3,
            checkpoint: {
              scope,
              pendingIds,
              attemptedIds: Array.from(attemptedSet),
              total,
              processed,
              updatedGarmentsCount,
              updatedDraftsCount,
              failedCount,
              modelUsed,
              lastError,
              tick: tick + 1,
              currentChunk: {
                kind: "sheet",
                sheetRelPath,
                entries: matched.map(({ entry, normItem }) => ({
                  queueId: entry.queueItem.id,
                  garmentId: entry.garment.id,
                  cellLabel: normItem.cellLabel,
                  garmentName: entry.garment.name || normItem.originalFilename,
                })),
              },
            },
            progressDone: Math.min(total, processed),
            progressTotal: total,
            progressLabel: `Tagging 3x3 sheet (${Math.min(total, processed + loaded.length)}/${total})`,
          };
        }
      } catch (workerErr) {
        logWarn({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "wardrobe.mutations",
          event: "retag.sheet_worker_fallback",
          ok: false,
          error:
            workerErr instanceof Error ? workerErr.message : "Contact sheet composition skipped",
        });
      }
    }

    return {
      outcome: "requeue",
      stage: "tag",
      pool: "vlm_tagger",
      priority: 40,
      maxAttempts: 3,
      checkpoint: {
        scope,
        pendingIds,
        attemptedIds: Array.from(attemptedSet),
        total,
        processed,
        updatedGarmentsCount,
        updatedDraftsCount,
        failedCount,
        modelUsed,
        lastError,
        tick: tick + 1,
        currentChunk: {
          kind: "single",
          entries: loaded.map((x) => ({
            queueId: x.queueItem.id,
            garmentId: x.garment.id,
          })),
        },
      },
      progressDone: Math.min(total, processed),
      progressTotal: total,
      progressLabel: `Tagging ${loaded.length} garment(s)`,
    };
  }

  // stage === "tag"
  const chunk = cp.currentChunk;
  const succeededQueueIds: string[] = [];
  const pruneQueueIds: string[] = [];
  const failedErrorsById = new Map<string, string>();

  if (chunk?.kind === "draft_batch") {
    const { retagEnrichmentJobItems } = getEnrichmentRetagSeam();
    try {
      const outcome = await retagEnrichmentJobItems({
        user: ctx.user,
        jobId: chunk.batchId,
        itemIds: chunk.itemIds,
        traceId: ctx.job.traceId,
      });
      if (outcome.modelUsed) modelUsed = outcome.modelUsed;
      for (let i = 0; i < chunk.queueIds.length; i++) {
        const qid = chunk.queueIds[i];
        const iid = chunk.itemIds[i];
        attemptedSet.add(qid);
        processed += 1;
        if (outcome.succeededItemIds.has(iid)) {
          updatedDraftsCount += 1;
          succeededQueueIds.push(qid);
        } else if (!outcome.job.items.some((x) => x.itemId === iid)) {
          pruneQueueIds.push(qid);
        } else {
          failedCount += 1;
          const err = outcome.error || "Vision AI returned fallback metadata";
          lastError = err;
          failedErrorsById.set(qid, err);
        }
      }
    } catch {
      // Missing / evicted batch -> prune poison pill rows ([H-08])
      for (const qid of chunk.queueIds) {
        attemptedSet.add(qid);
        processed += 1;
        pruneQueueIds.push(qid);
      }
    }
  } else if (chunk?.kind === "sheet") {
    const sheetAbs = resolveSpoolRelPath(chunk.sheetRelPath);
    try {
      const sheetBuf = fs.readFileSync(sheetAbs);
      const outcome = await tagContactSheetDetailed({
        sheetJpegBase64: sheetBuf.toString("base64"),
        cells: chunk.entries.map((e) => ({
          cellLabel: e.cellLabel,
          originalFilename: e.garmentName,
          deltaFromPrevSec: null,
        })),
        stylePack,
        cfg,
        tenant: ctx.user,
        traceId: ctx.job.traceId,
      });
      if (outcome.modelUsed) modelUsed = outcome.modelUsed;

      const vlmUpdates: Array<{ id: string; patch: GarmentVlmPatch }> = [];
      const appliedQueueIds: string[] = [];

      for (const entry of chunk.entries) {
        attemptedSet.add(entry.queueId);
        processed += 1;
        const fresh = getGarmentById(entry.garmentId);
        if (!fresh) {
          pruneQueueIds.push(entry.queueId);
          continue;
        }
        const tagged = outcome.tags.get(entry.cellLabel);
        if (tagged && tagged.source === "vlm") {
          vlmUpdates.push({
            id: entry.garmentId,
            patch: buildVlmGarmentPatch(tagged.tag, outcome.modelUsed),
          });
          appliedQueueIds.push(entry.queueId);
          succeededQueueIds.push(entry.queueId);
        } else {
          failedCount += 1;
          const err = outcome.error || "Vision AI returned fallback metadata";
          lastError = err;
          failedErrorsById.set(entry.queueId, err);
        }
      }

      if (vlmUpdates.length > 0) {
        updatedGarmentsCount += updateGarmentVlmFieldsBatch(vlmUpdates);
      }
    } finally {
      unlinkQuietly(sheetAbs);
    }
  } else if (chunk?.kind === "single") {
    for (const entry of chunk.entries) {
      if (ctx.isCancelRequested()) break;
      attemptedSet.add(entry.queueId);
      const fresh = getGarmentById(entry.garmentId);
      if (!fresh) {
        processed += 1;
        pruneQueueIds.push(entry.queueId);
        continue;
      }
      const media = await readGarmentCardBuffer(ctx.user.slug, fresh);
      if (!media) {
        processed += 1;
        failedCount += 1;
        lastError = "Card image missing in MediaStore";
        failedErrorsById.set(entry.queueId, lastError);
        continue;
      }
      const single = await tagSingleGarment({
        imageBase64: media.buffer.toString("base64"),
        mimeType: media.mimeType,
        filename: media.filename,
        stylePack,
        cfg,
        tenant: ctx.user,
        traceId: ctx.job.traceId,
      });
      processed += 1;
      if (single.modelUsed) modelUsed = single.modelUsed;

      if (single.source === "vlm") {
        const applied = updateGarmentVlmFields(
          fresh.id,
          buildVlmGarmentPatch(single.tag, single.modelUsed)
        );
        if (applied) updatedGarmentsCount += 1;
        succeededQueueIds.push(entry.queueId);
      } else {
        failedCount += 1;
        const err = single.error || "Vision AI single-item tag failed";
        lastError = err;
        failedErrorsById.set(entry.queueId, err);
      }
    }
  }

  if (succeededQueueIds.length > 0 || pruneQueueIds.length > 0 || failedErrorsById.size > 0) {
    recordRetagChunkOutcome({
      succeededIds: succeededQueueIds,
      pruneIds: pruneQueueIds,
      failedErrorsById,
    });
  }

  const pendingSet = pendingIds ? new Set(pendingIds) : null;
  const remainingCount = getVisionRetagQueue(ctx.user.slug).items.filter(
    (it) => !attemptedSet.has(it.id) && (!pendingSet || pendingSet.has(it.id))
  ).length;

  if (remainingCount > 0) {
    updateRetagQueueMeta({
      running: true,
      processed,
      total,
      updatedCount: updatedGarmentsCount + updatedDraftsCount,
      failedCount,
      modelUsed: modelUsed ?? null,
      lastError: lastError ?? null,
    });
    return {
      outcome: "requeue",
      stage: "prep",
      pool: "cv_sidecar",
      priority: 40,
      maxAttempts: 2,
      checkpoint: {
        scope,
        pendingIds,
        attemptedIds: Array.from(attemptedSet),
        total,
        processed,
        updatedGarmentsCount,
        updatedDraftsCount,
        failedCount,
        modelUsed,
        lastError,
        tick,
      },
      progressDone: Math.min(total, processed),
      progressTotal: total,
      progressLabel: `Re-tagged ${updatedGarmentsCount + updatedDraftsCount}/${total}`,
    };
  }

  const nowIso = new Date().toISOString();
  updateRetagQueueMeta({
    running: false,
    processed,
    total,
    updatedCount: updatedGarmentsCount + updatedDraftsCount,
    failedCount,
    modelUsed: modelUsed ?? null,
    lastRunAt: nowIso,
    lastError: lastError ?? null,
  });

  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "wardrobe.mutations",
    event: "retag.batch_completed",
    ok: failedCount === 0,
    meta: {
      scope,
      updatedGarmentsCount,
      updatedDraftsCount,
      failedCount,
      remainingInQueue: getVisionRetagQueue(ctx.user.slug).items.length,
      modelUsed,
    },
  });

  return {
    outcome: "completed",
    checkpoint: {
      scope,
      pendingIds,
      attemptedIds: Array.from(attemptedSet),
      total,
      processed,
      updatedGarmentsCount,
      updatedDraftsCount,
      failedCount,
      modelUsed,
      lastError,
      tick,
    },
    result: {
      updatedGarmentsCount,
      updatedDraftsCount,
      failedCount,
      modelUsed,
      lastError,
    },
    progressDone: total,
    progressTotal: total,
    progressLabel: `Re-tagged ${updatedGarmentsCount + updatedDraftsCount}/${total}`,
  };
}

export async function enqueueAndRunScopedVisionRetag(opts: {
  user: AuthUser;
  scope: VisionRetagScope;
  garmentIds?: string[];
  jobId?: string;
  itemIds?: string[];
  runNow?: boolean;
  traceId?: string;
}): Promise<{
  queue: VisionRetagQueueState;
  updatedGarmentsCount: number;
  updatedDraftsCount: number;
  failedCount: number;
  modelUsed?: string;
}> {
  const { user, scope, traceId } = opts;
  const runNow = opts.runNow !== false;
  const dataDir = path.resolve(getDataDir(user.slug));
  const cfg = loadConfig(user.slug);
  const stylePack: StylePackId = cfg.userProfile.stylePack || "menswear";

  const { queue: initialQueue, targetIds } = await enqueueScopedRetagItems({
    user,
    scope,
    garmentIds: opts.garmentIds,
    jobId: opts.jobId,
    itemIds: opts.itemIds,
  });

  if (!runNow || targetIds.length === 0) {
    return {
      queue: initialQueue,
      updatedGarmentsCount: 0,
      updatedDraftsCount: 0,
      failedCount: 0,
    };
  }

  const targetIdSet = new Set(targetIds);
  const targets = initialQueue.items.filter((x) => targetIdSet.has(x.id));
  if (targets.length === 0) {
    return {
      queue: initialQueue,
      updatedGarmentsCount: 0,
      updatedDraftsCount: 0,
      failedCount: 0,
    };
  }

  getDirectRetagActiveSet().add(dataDir);
  updateRetagQueueMeta({
    running: true,
    processed: 0,
    total: targets.length,
    updatedCount: 0,
    failedCount: 0,
    lastError: null,
  });

  let updatedGarmentsCount = 0;
  let updatedDraftsCount = 0;
  let failedCount = 0;
  let processed = 0;
  let modelUsed: string | undefined;
  let lastError: string | undefined;

  try {
    // Part A: Draft items grouped by enrichment jobId
    const draftsByJob = new Map<string, VisionRetagQueueItem[]>();
    for (const t of targets) {
      if (t.targetType === "draft_item" && t.jobId && t.itemId) {
        const arr = draftsByJob.get(t.jobId) || [];
        arr.push(t);
        draftsByJob.set(t.jobId, arr);
      }
    }

    if (draftsByJob.size > 0) {
      const { retagEnrichmentJobItems } = getEnrichmentRetagSeam();
      for (const [jobId, draftTargets] of draftsByJob.entries()) {
        const succeededIds: string[] = [];
        const pruneIds: string[] = [];
        const failedById = new Map<string, string>();
        try {
          const outcome = await retagEnrichmentJobItems({
            user,
            jobId,
            itemIds: draftTargets.map((d) => d.itemId!),
            traceId,
          });
          if (outcome.modelUsed) modelUsed = outcome.modelUsed;
          for (const d of draftTargets) {
            processed += 1;
            if (outcome.succeededItemIds.has(d.itemId!)) {
              updatedDraftsCount += 1;
              succeededIds.push(d.id);
            } else if (!outcome.job.items.some((x) => x.itemId === d.itemId)) {
              pruneIds.push(d.id);
            } else {
              failedCount += 1;
              const err = outcome.error || "Vision AI returned fallback metadata";
              lastError = err;
              failedById.set(d.id, err);
            }
          }
        } catch {
          for (const d of draftTargets) {
            processed += 1;
            pruneIds.push(d.id);
          }
        }
        recordRetagChunkOutcome({ succeededIds, pruneIds, failedErrorsById: failedById });
      }
    }

    // Part B: Committed closet garments in 3x3 contact-sheet batches of up to 9
    const garmentTargets = targets.filter(
      (t) => t.targetType === "committed_garment" && t.garmentId
    );

    for (let i = 0; i < garmentTargets.length; i += 9) {
      const chunk = garmentTargets.slice(i, i + 9);
      const loaded: Array<{
        queueItem: VisionRetagQueueItem;
        garment: Garment;
        buffer: Buffer;
        mimeType: string;
        filename: string;
      }> = [];
      const pruneIds: string[] = [];
      const failedById = new Map<string, string>();

      for (const qt of chunk) {
        const g = getGarmentById(qt.garmentId!);
        if (!g) {
          processed += 1;
          pruneIds.push(qt.id);
          continue;
        }
        const media = await readGarmentCardBuffer(user.slug, g);
        if (!media) {
          processed += 1;
          failedCount += 1;
          const err = "Card image missing in MediaStore";
          lastError = err;
          failedById.set(qt.id, err);
          continue;
        }
        loaded.push({ queueItem: qt, garment: g, ...media });
      }

      if (loaded.length === 0) {
        recordRetagChunkOutcome({ succeededIds: [], pruneIds, failedErrorsById: failedById });
        continue;
      }

      const vlmUpdates: Array<{ id: string; patch: GarmentVlmPatch }> = [];
      const succeededIds: string[] = [];
      let usedContactSheet = false;

      if (loaded.length >= 2) {
        try {
          const normalized = await normalizeBatchWithWorker({
            files: loaded.map((x, idx) => ({
              name: `${String(idx + 1).padStart(2, "0")}_${x.filename}`,
              buffer: x.buffer,
              mimeType: x.mimeType,
            })),
            maxItems: 9,
            preserveOrder: true,
          });
          const sheet = normalized.sheets[0];
          const matched = sheet ? mapNormalizedItemsByPrefix(normalized.items, loaded) : null;
          if (sheet && matched) {
            usedContactSheet = true;
            const outcome = await tagContactSheetDetailed({
              sheetJpegBase64: sheet.jpegBase64,
              cells: matched.map(({ entry, normItem }) => ({
                cellLabel: normItem.cellLabel,
                originalFilename: entry.garment.name || normItem.originalFilename,
                deltaFromPrevSec: null,
              })),
              stylePack,
              cfg,
              tenant: user,
              traceId,
            });
            modelUsed = outcome.modelUsed;

            for (const { entry, normItem } of matched) {
              const tagged = outcome.tags.get(normItem.cellLabel);
              processed += 1;

              if (tagged && tagged.source === "vlm") {
                vlmUpdates.push({
                  id: entry.garment.id,
                  patch: buildVlmGarmentPatch(tagged.tag, outcome.modelUsed),
                });
                succeededIds.push(entry.queueItem.id);
              } else {
                failedCount += 1;
                const err = outcome.error || "Vision AI returned fallback metadata";
                lastError = err;
                failedById.set(entry.queueItem.id, err);
              }
            }
          }
        } catch (workerErr) {
          logWarn({
            traceId,
            category: "wardrobe.mutations",
            event: "retag.sheet_worker_fallback",
            ok: false,
            error:
              workerErr instanceof Error ? workerErr.message : "Contact sheet composition skipped",
          });
        }
      }

      if (!usedContactSheet) {
        for (const entry of loaded) {
          const single = await tagSingleGarment({
            imageBase64: entry.buffer.toString("base64"),
            mimeType: entry.mimeType,
            filename: entry.filename,
            stylePack,
            cfg,
            tenant: user,
            traceId,
          });
          processed += 1;
          if (single.modelUsed) modelUsed = single.modelUsed;

          if (single.source === "vlm") {
            vlmUpdates.push({
              id: entry.garment.id,
              patch: buildVlmGarmentPatch(single.tag, single.modelUsed),
            });
            succeededIds.push(entry.queueItem.id);
          } else {
            failedCount += 1;
            const err = single.error || "Vision AI single-item tag failed";
            lastError = err;
            failedById.set(entry.queueItem.id, err);
          }
        }
      }

      if (vlmUpdates.length > 0) {
        updatedGarmentsCount += updateGarmentVlmFieldsBatch(vlmUpdates);
      }

      recordRetagChunkOutcome({ succeededIds, pruneIds, failedErrorsById: failedById });
      updateRetagQueueMeta({
        running: true,
        processed,
        total: targets.length,
        updatedCount: updatedGarmentsCount + updatedDraftsCount,
        failedCount,
        modelUsed: modelUsed ?? null,
        lastError: lastError ?? null,
      });
    }
  } finally {
    getDirectRetagActiveSet().delete(dataDir);
    updateRetagQueueMeta({
      running: false,
      processed,
      total: targets.length,
      updatedCount: updatedGarmentsCount + updatedDraftsCount,
      failedCount,
      modelUsed: modelUsed ?? null,
      lastRunAt: new Date().toISOString(),
      lastError: lastError ?? null,
    });
  }

  const finalQueue = getVisionRetagQueue(user.slug);
  logInfo({
    traceId,
    category: "wardrobe.mutations",
    event: "retag.batch_completed",
    ok: failedCount === 0,
    meta: {
      scope,
      updatedGarmentsCount,
      updatedDraftsCount,
      failedCount,
      remainingInQueue: finalQueue.items.length,
      modelUsed,
    },
  });

  return {
    queue: finalQueue,
    updatedGarmentsCount,
    updatedDraftsCount,
    failedCount,
    modelUsed,
  };
}

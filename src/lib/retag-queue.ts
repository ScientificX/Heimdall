import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "./config";
import { getAllGarments, insertGarmentsBatch } from "./db";
import { normalizeBatchWithWorker } from "./enrichment-client";
import { tagContactSheetDetailed, tagSingleGarment } from "./garment-tagger";
import { logInfo, logWarn } from "./logger";
import { getMediaStore, normalizeMediaRelPath } from "./media-store";
import type {
  AuthUser,
  Garment,
  StylePackId,
  VisionRetagQueueItem,
  VisionRetagQueueState,
  VisionRetagScope,
} from "./types";

const RETAG_QUEUE_FILE = "retag_queue.json";
const retagLocks = new Map<string, Promise<unknown>>();

function withRetagLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = retagLocks.get(dataDir) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  retagLocks.set(dataDir, next);
  return next;
}

function getRetagQueuePath(dataDir?: string): string {
  return path.join(dataDir || getDataDir(), RETAG_QUEUE_FILE);
}

function createEmptyQueueState(): VisionRetagQueueState {
  return {
    items: [],
    running: false,
    processed: 0,
    total: 0,
    updatedCount: 0,
    failedCount: 0,
  };
}

function readRetagQueueSync(dataDir?: string): VisionRetagQueueState {
  const p = getRetagQueuePath(dataDir);
  if (!fs.existsSync(p)) return createEmptyQueueState();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<VisionRetagQueueState>;
    return {
      items: Array.isArray(parsed?.items) ? parsed.items : [],
      running: Boolean(parsed?.running),
      processed: Number(parsed?.processed || 0),
      total: Number(parsed?.total || 0),
      updatedCount: Number(parsed?.updatedCount || 0),
      failedCount: Number(parsed?.failedCount || 0),
      modelUsed: parsed?.modelUsed,
      lastRunAt: parsed?.lastRunAt,
      lastError: parsed?.lastError,
    };
  } catch {
    return createEmptyQueueState();
  }
}

function writeRetagQueueSync(state: VisionRetagQueueState, dataDir?: string): void {
  const dir = dataDir || getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, RETAG_QUEUE_FILE);
  const tmp = `${p}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, p);
}

export function isFallbackTaggedGarment(g: Garment): boolean {
  const notes = (g.notes || "").trim();
  return (
    notes === "Cataloged via Heimdall enrichment pipeline" ||
    notes.startsWith("Fallback metadata")
  );
}

export function getVisionRetagQueue(userSlug?: string): VisionRetagQueueState {
  const dataDir = getDataDir(userSlug);
  return readRetagQueueSync(dataDir);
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
  const dataDir = getDataDir(userSlug);
  return withRetagLock(dataDir, async () => {
    const cur = readRetagQueueSync(dataDir);
    const now = new Date().toISOString();
    const byId = new Map(cur.items.map((it) => [it.id, it]));

    for (const raw of newItems) {
      const id =
        raw.id ||
        (raw.targetType === "committed_garment"
          ? `garment:${raw.garmentId}`
          : `draft:${raw.jobId}:${raw.itemId}`);
      const existing = byId.get(id);
      byId.set(id, {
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
        attempts: existing?.attempts || 0,
        lastError: raw.lastError ?? existing?.lastError,
        queuedAt: existing?.queuedAt || now,
        updatedAt: now,
      });
    }

    const next: VisionRetagQueueState = {
      ...cur,
      items: Array.from(byId.values()),
    };
    writeRetagQueueSync(next, dataDir);
    return next;
  });
}

export async function promoteCommittedRetagItems(
  userSlug: string,
  jobId: string,
  itemToGarment: Map<string, Garment>
): Promise<void> {
  const dataDir = getDataDir(userSlug);
  await withRetagLock(dataDir, async () => {
    const cur = readRetagQueueSync(dataDir);
    if (cur.items.length === 0) return;
    const now = new Date().toISOString();
    let changed = false;
    const nextItems: VisionRetagQueueItem[] = [];
    const seenIds = new Set<string>();

    for (const it of cur.items) {
      if (it.targetType === "draft_item" && it.jobId === jobId && it.itemId) {
        const committed = itemToGarment.get(it.itemId);
        if (committed) {
          changed = true;
          const promotedId = `garment:${committed.id}`;
          if (!seenIds.has(promotedId)) {
            seenIds.add(promotedId);
            nextItems.push({
              id: promotedId,
              targetType: "committed_garment",
              garmentId: committed.id,
              name: committed.name,
              originalFilename: it.originalFilename,
              currentCategory: committed.category,
              currentSubcategory: committed.subcategory,
              cardImage: committed.cardImage,
              reason: it.reason,
              attempts: it.attempts,
              lastError: it.lastError,
              queuedAt: it.queuedAt,
              updatedAt: now,
            });
          }
          continue;
        }
      }
      if (!seenIds.has(it.id)) {
        seenIds.add(it.id);
        nextItems.push(it);
      }
    }

    if (changed) {
      writeRetagQueueSync({ ...cur, items: nextItems }, dataDir);
    }
  });
}

export async function removeRetagQueueItems(
  userSlug: string,
  opts: { ids?: string[]; jobId?: string; clearAll?: boolean }
): Promise<VisionRetagQueueState> {
  const dataDir = getDataDir(userSlug);
  return withRetagLock(dataDir, async () => {
    const cur = readRetagQueueSync(dataDir);
    const idSet = new Set(opts.ids || []);
    const nextItems = opts.clearAll
      ? []
      : cur.items.filter((it) => {
          if (idSet.has(it.id)) return false;
          if (opts.jobId && it.jobId === opts.jobId) return false;
          return true;
        });
    const next: VisionRetagQueueState = {
      ...cur,
      items: nextItems,
      ...(opts.clearAll ? { lastError: undefined } : {}),
    };
    writeRetagQueueSync(next, dataDir);
    return next;
  });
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
  const dataDir = getDataDir(user.slug);
  const cfg = loadConfig(user.slug);
  const stylePack: StylePackId = cfg.userProfile.stylePack || "menswear";
  const allGarments = getAllGarments();
  const garmentsById = new Map(allGarments.map((g) => [g.id, g]));

  // 1. Collect items matching the requested scope and enqueue them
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
    const { listEnrichmentJobs } = await import("./enrichment-jobs");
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
      const { getEnrichmentJob } = await import("./enrichment-jobs");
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

  let queueState = await enqueueRetagItems(user.slug, toEnqueue);
  if (!runNow || queueState.items.length === 0) {
    return {
      queue: queueState,
      updatedGarmentsCount: 0,
      updatedDraftsCount: 0,
      failedCount: 0,
    };
  }

  // Decide which items in the queue to execute in this batch run:
  // - If scope === "fallback_queue", run ALL items currently in the queue.
  // - Otherwise, run the scoped items (plus any already-queued items matching them).
  const scopedIds =
    scope === "fallback_queue"
      ? new Set(queueState.items.map((x) => x.id))
      : new Set(
          toEnqueue.map((raw) =>
            raw.targetType === "committed_garment"
              ? `garment:${raw.garmentId}`
              : `draft:${raw.jobId}:${raw.itemId}`
          )
        );
  const targets = queueState.items.filter((x) => scopedIds.has(x.id));
  if (targets.length === 0) {
    return {
      queue: queueState,
      updatedGarmentsCount: 0,
      updatedDraftsCount: 0,
      failedCount: 0,
    };
  }

  queueState = await withRetagLock(dataDir, async () => {
    const cur = readRetagQueueSync(dataDir);
    const started: VisionRetagQueueState = {
      ...cur,
      running: true,
      processed: 0,
      total: targets.length,
      updatedCount: 0,
      failedCount: 0,
      lastError: undefined,
    };
    writeRetagQueueSync(started, dataDir);
    return started;
  });

  let updatedGarmentsCount = 0;
  let updatedDraftsCount = 0;
  let failedCount = 0;
  let processed = 0;
  let modelUsed: string | undefined;
  let lastError: string | undefined;
  const succeededQueueIds = new Set<string>();
  const failedErrorsById = new Map<string, string>();

  try {
    // Part A: Draft items grouped by enrichment jobId (reuses cached 3x3 contact sheets!)
    const draftsByJob = new Map<string, VisionRetagQueueItem[]>();
    for (const t of targets) {
      if (t.targetType === "draft_item" && t.jobId && t.itemId) {
        const arr = draftsByJob.get(t.jobId) || [];
        arr.push(t);
        draftsByJob.set(t.jobId, arr);
      }
    }

    if (draftsByJob.size > 0) {
      const { retagEnrichmentJobItems } = await import("./enrichment-jobs");
      for (const [jobId, draftTargets] of draftsByJob.entries()) {
        const itemIds = draftTargets.map((d) => d.itemId!);
        const outcome = await retagEnrichmentJobItems({
          user,
          jobId,
          itemIds,
          traceId,
        });
        if (outcome.modelUsed) modelUsed = outcome.modelUsed;
        for (const d of draftTargets) {
          processed += 1;
          if (outcome.succeededItemIds.has(d.itemId!)) {
            updatedDraftsCount += 1;
            succeededQueueIds.add(d.id);
          } else {
            failedCount += 1;
            const err = outcome.error || "Vision AI returned fallback metadata";
            lastError = err;
            failedErrorsById.set(d.id, err);
          }
        }
      }
    }

    // Part B: Committed closet garments in 3x3 contact-sheet batches of up to 9
    const garmentTargets = targets.filter(
      (t) => t.targetType === "committed_garment" && t.garmentId
    );
    const freshGarments = getAllGarments();
    const freshById = new Map(freshGarments.map((g) => [g.id, g]));

    for (let i = 0; i < garmentTargets.length; i += 9) {
      const chunk = garmentTargets.slice(i, i + 9);
      const loaded: Array<{
        queueItem: VisionRetagQueueItem;
        garment: Garment;
        buffer: Buffer;
        mimeType: string;
        filename: string;
      }> = [];

      for (const qt of chunk) {
        const g = freshById.get(qt.garmentId!);
        if (!g) {
          // Stale deleted garment -> remove from queue cleanly
          processed += 1;
          succeededQueueIds.add(qt.id);
          continue;
        }
        const media = await readGarmentCardBuffer(user.slug, g);
        if (!media) {
          processed += 1;
          failedCount += 1;
          const err = "Card image missing in MediaStore";
          lastError = err;
          failedErrorsById.set(qt.id, err);
          continue;
        }
        loaded.push({ queueItem: qt, garment: g, ...media });
      }

      if (loaded.length === 0) continue;

      const updatedBatch: Garment[] = [];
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
          });
          const sheet = normalized.sheets[0];
          if (sheet && normalized.items.length === loaded.length) {
            usedContactSheet = true;
            const outcome = await tagContactSheetDetailed({
              sheetJpegBase64: sheet.jpegBase64,
              cells: normalized.items.map((it, idx) => ({
                cellLabel: it.cellLabel,
                originalFilename: loaded[idx].garment.name || it.originalFilename,
                deltaFromPrevSec: null,
              })),
              stylePack,
              cfg,
              tenant: user,
              traceId,
            });
            modelUsed = outcome.modelUsed;

            for (let idx = 0; idx < loaded.length; idx++) {
              const entry = loaded[idx];
              const cellLabel = normalized.items[idx].cellLabel;
              const tagged = outcome.tags.get(cellLabel);
              processed += 1;

              if (tagged && tagged.source === "vlm") {
                const t = tagged.tag;
                updatedBatch.push({
                  ...entry.garment,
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
                  notes: t.notes || `Vision AI cataloged (${outcome.modelUsed})`,
                });
                updatedGarmentsCount += 1;
                succeededQueueIds.add(entry.queueItem.id);
              } else {
                failedCount += 1;
                const err = outcome.error || "Vision AI returned fallback metadata";
                lastError = err;
                failedErrorsById.set(entry.queueItem.id, err);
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

      // Direct single-card VLM tagging when chunk size === 1 or worker is offline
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
            const t = single.tag;
            updatedBatch.push({
              ...entry.garment,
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
              notes: t.notes || `Vision AI cataloged (${single.modelUsed || "vlm"})`,
            });
            updatedGarmentsCount += 1;
            succeededQueueIds.add(entry.queueItem.id);
          } else {
            failedCount += 1;
            const err = single.error || "Vision AI single-item tag failed";
            lastError = err;
            failedErrorsById.set(entry.queueItem.id, err);
          }
        }
      }

      if (updatedBatch.length > 0) {
        insertGarmentsBatch(updatedBatch);
      }

      await withRetagLock(dataDir, async () => {
        const cur = readRetagQueueSync(dataDir);
        writeRetagQueueSync(
          {
            ...cur,
            running: true,
            processed,
            total: targets.length,
            updatedCount: updatedGarmentsCount + updatedDraftsCount,
            failedCount,
            modelUsed,
            lastError,
          },
          dataDir
        );
      });
    }
  } finally {
    const nowIso = new Date().toISOString();
    queueState = await withRetagLock(dataDir, async () => {
      const cur = readRetagQueueSync(dataDir);
      const remainingItems = cur.items
        .filter((it) => !succeededQueueIds.has(it.id))
        .map((it) => {
          const failErr = failedErrorsById.get(it.id);
          if (!failErr) return it;
          return {
            ...it,
            attempts: (it.attempts || 0) + 1,
            lastError: failErr,
            updatedAt: nowIso,
          };
        });
      const finalState: VisionRetagQueueState = {
        items: remainingItems,
        running: false,
        processed,
        total: targets.length,
        updatedCount: updatedGarmentsCount + updatedDraftsCount,
        failedCount,
        modelUsed,
        lastRunAt: nowIso,
        lastError,
      };
      writeRetagQueueSync(finalState, dataDir);
      return finalState;
    });
  }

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
      remainingInQueue: queueState.items.length,
      modelUsed,
    },
  });

  return {
    queue: queueState,
    updatedGarmentsCount,
    updatedDraftsCount,
    failedCount,
    modelUsed,
  };
}

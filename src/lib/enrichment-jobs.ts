import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "./config";
import { insertGarmentsBatch } from "./db";
import {
  normalizeBatchWithWorker,
  segmentAndOklchWithWorker,
  type WorkerContactSheet,
} from "./enrichment-client";
import {
  buildFallbackTag,
  getCategoryDefaults,
  tagContactSheetDetailed,
} from "./garment-tagger";
import { logError, logInfo, logWarn } from "./logger";
import { getMediaStore } from "./media-store";
import {
  enqueueRetagItems,
  promoteCommittedRetagItems,
  removeRetagQueueItems,
} from "./retag-queue";
import { runWithTenant } from "./tenant-context";
import type {
  AuthUser,
  ColorFamily,
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  EnrichmentSegmentationMethod,
  FitSilhouette,
  Garment,
  GarmentCategory,
  PatternType,
  StylePackId,
} from "./types";

const JOB_LOCKS_GLOBAL = "__heimdallEnrichmentJobLocks";
const MAX_STORED_JOBS = 20;

function getLockMap(): Map<string, Promise<unknown>> {
  const g = globalThis as unknown as Record<string, Map<string, Promise<unknown>> | undefined>;
  if (!g[JOB_LOCKS_GLOBAL]) {
    g[JOB_LOCKS_GLOBAL] = new Map();
  }
  return g[JOB_LOCKS_GLOBAL]!;
}

async function withJobFileLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(dataDir);
  const locks = getLockMap();
  const prev = locks.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current, () => current);
  locks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

function getJobsFilePath(dataDir = getDataDir()): string {
  return path.join(dataDir, "enrichment_jobs.json");
}

function readJobsSync(dataDir = getDataDir()): EnrichmentJobRecord[] {
  const filePath = getJobsFilePath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? (parsed as EnrichmentJobRecord[]) : [];
  } catch {
    return [];
  }
}

function writeJobsSync(jobs: EnrichmentJobRecord[], dataDir = getDataDir()): void {
  const filePath = getJobsFilePath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const trimmed = jobs.slice(0, MAX_STORED_JOBS);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function listEnrichmentJobs(): EnrichmentJobRecord[] {
  return readJobsSync();
}

export function getEnrichmentJob(jobId: string): EnrichmentJobRecord | null {
  return readJobsSync().find((j) => j.jobId === jobId) || null;
}

async function saveJobSnapshot(job: EnrichmentJobRecord, dataDir: string): Promise<void> {
  await withJobFileLock(dataDir, async () => {
    const jobs = readJobsSync(dataDir);
    const idx = jobs.findIndex((j) => j.jobId === job.jobId);
    const next = { ...job, updatedAt: new Date().toISOString() };
    if (idx >= 0) {
      jobs[idx] = next;
    } else {
      jobs.unshift(next);
    }
    writeJobsSync(jobs, dataDir);
  });
}

async function mutateJob(
  jobId: string,
  dataDir: string,
  mutator: (job: EnrichmentJobRecord) => EnrichmentJobRecord
): Promise<EnrichmentJobRecord> {
  return withJobFileLock(dataDir, async () => {
    const jobs = readJobsSync(dataDir);
    const idx = jobs.findIndex((j) => j.jobId === jobId);
    if (idx < 0) {
      throw new Error(`Enrichment job not found: ${jobId}`);
    }
    const updated = mutator(jobs[idx]);
    updated.updatedAt = new Date().toISOString();
    jobs[idx] = updated;
    writeJobsSync(jobs, dataDir);
    return updated;
  });
}

function buildInitialDraft(opts: {
  jobId: string;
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

async function runTaggingAndSegmentationStages(opts: {
  user: AuthUser;
  jobId: string;
  sheets?: WorkerContactSheet[];
  traceId?: string;
}): Promise<EnrichmentJobRecord> {
  const { user, jobId, traceId } = opts;
  const dataDir = getDataDir(user.slug);
  const cfg = loadConfig(user.slug);
  const store = getMediaStore();

  let job = await mutateJob(jobId, dataDir, (j) => ({
    ...j,
    status: j.enableVlmTagging ? "tagging" : "segmenting",
    stageLabel: j.enableVlmTagging
      ? "Tagging 3x3 contact sheets with Vision AI..."
      : "Segmenting studio cutouts & OKLCH swatches...",
    error: undefined,
  }));

  // Stage 2: VLM Contact-Sheet Tagging (when enabled)
  if (job.enableVlmTagging) {
    const sheetsByIdx = new Map<number, WorkerContactSheet>();
    for (const s of opts.sheets || []) {
      sheetsByIdx.set(s.sheetIndex, s);
    }

    const grouped = new Map<number, EnrichmentItemDraft[]>();
    for (const item of job.items) {
      const arr = grouped.get(item.sheetIndex) || [];
      arr.push(item);
      grouped.set(item.sheetIndex, arr);
    }

    const tagResultsByItemId = new Map<
      string,
      { tag: ReturnType<typeof buildFallbackTag>; source: "vlm" | "fallback" }
    >();

    let lastVlmModel: string | undefined;
    const vlmErrors: string[] = [];

    for (const [sheetIdx, sheetItems] of grouped.entries()) {
      let sheetB64 = sheetsByIdx.get(sheetIdx)?.jpegBase64;
      if (!sheetB64 && job.sheetImagePaths[sheetIdx]) {
        const storedSheet = await store.getObject(user.slug, job.sheetImagePaths[sheetIdx]);
        if (storedSheet) {
          sheetB64 = storedSheet.buffer.toString("base64");
        }
      }
      if (!sheetB64) continue;

      const sheetOutcome = await tagContactSheetDetailed({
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
      lastVlmModel = sheetOutcome.modelUsed;
      if (sheetOutcome.error) {
        vlmErrors.push(sheetOutcome.error);
      }

      for (const it of sheetItems) {
        const res = sheetOutcome.tags.get(it.cellLabel);
        if (res) {
          tagResultsByItemId.set(it.itemId, res);
        }
      }
    }

    job = await mutateJob(jobId, dataDir, (cur) => ({
      ...cur,
      status: "segmenting",
      vlmModelUsed: lastVlmModel || cur.vlmModelUsed,
      vlmWarning: vlmErrors.length > 0 ? vlmErrors[0] : undefined,
      stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
      items: cur.items.map((it) => {
        const found = tagResultsByItemId.get(it.itemId);
        if (!found) return it;
        const { tag, source } = found;
        return {
          ...it,
          tagSource: source,
          rotationCw: tag.rotationNeededCw,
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
    }));
  } else {
    job = await mutateJob(jobId, dataDir, (cur) => ({
      ...cur,
      status: "segmenting",
      stageLabel: "Running studio cutout segmentation & 3-cluster OKLCH extraction...",
    }));
  }

  // Stage 3: Per-item Studio Cutout & OKLCH Extraction (bounded concurrency = 2 for CPU host)
  const itemsSnapshot = [...job.items];
  for (let i = 0; i < itemsSnapshot.length; i += 2) {
    const batch = itemsSnapshot.slice(i, i + 2);
    const updates = await Promise.all(
      batch.map(async (item) => {
        const cardObj = await store.getObject(user.slug, item.stagingCardPath);
        if (!cardObj) {
          return { itemId: item.itemId, failed: true as const };
        }
        const seg = await segmentAndOklchWithWorker({
          imageBuffer: cardObj.buffer,
          rotationCw: item.rotationCw || 0,
          method: job.segMethod,
        });
        const cardBuf = Buffer.from(seg.cardWebpBase64, "base64");
        const cutoutBuf = Buffer.from(seg.cutoutWebpBase64, "base64");
        await Promise.all([
          store.putObject(user.slug, item.stagingCardPath, cardBuf, "image/webp"),
          store.putObject(user.slug, item.stagingCutoutPath, cutoutBuf, "image/webp"),
        ]);
        return { itemId: item.itemId, failed: false as const, seg };
      })
    );

    await mutateJob(jobId, dataDir, (cur) => {
      const byId = new Map(updates.map((u) => [u.itemId, u]));
      const nextItems = cur.items.map((it) => {
        const u = byId.get(it.itemId);
        if (!u || u.failed) return it;
        const { seg } = u;
        return {
          ...it,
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
      const processedCount = Math.min(cur.totalItems, i + batch.length);
      return {
        ...cur,
        processedItems: processedCount,
        stageLabel: `Segmented ${processedCount}/${cur.totalItems} studio cutouts...`,
        items: nextItems,
      };
    });
  }

  const finalJob = await mutateJob(jobId, dataDir, (cur) => ({
    ...cur,
    status: "awaiting_review",
    processedItems: cur.totalItems,
    stageLabel: `Ready for review (${cur.items.filter((x) => x.included).length}/${cur.totalItems} selected)`,
  }));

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
  const dataDir = getDataDir(user.slug);
  const cfg = loadConfig(user.slug);
  const stylePack: StylePackId = cfg.userProfile.stylePack || "menswear";
  const jobId = `enrjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const nowIso = new Date().toISOString();

  const initialJob: EnrichmentJobRecord = {
    jobId,
    userSlug: user.slug,
    stylePack,
    status: "normalizing",
    stageLabel: "Normalizing photos & building 3x3 contact sheets...",
    enableVlmTagging: opts.enableVlmTagging !== false,
    segMethod: opts.segMethod || "auto",
    totalItems: opts.imageFiles?.length || 0,
    processedItems: 0,
    sheetImagePaths: [],
    items: [],
    committedIds: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await saveJobSnapshot(initialJob, dataDir);

  const runPipeline = async (): Promise<EnrichmentJobRecord> => {
    try {
      const normalized = await normalizeBatchWithWorker({
        zipFile: opts.zipFile,
        files: opts.imageFiles,
      });

      const store = getMediaStore();
      const sheetImagePaths: string[] = [];
      for (const sheet of normalized.sheets) {
        const sheetRel = `garments/staging/${jobId}/sheet_${sheet.sheetIndex}.jpg`;
        await store.putObject(
          user.slug,
          sheetRel,
          Buffer.from(sheet.jpegBase64, "base64"),
          "image/jpeg"
        );
        sheetImagePaths.push(sheetRel);
      }

      const drafts: EnrichmentItemDraft[] = [];
      for (const item of normalized.items) {
        const cardRel = `garments/staging/${jobId}/${item.itemId}_card.webp`;
        const cutoutRel = `garments/staging/${jobId}/${item.itemId}_cutout.webp`;
        const cardBuf = Buffer.from(item.cardWebpBase64, "base64");
        await Promise.all([
          store.putObject(user.slug, cardRel, cardBuf, "image/webp"),
          store.putObject(user.slug, cutoutRel, cardBuf, "image/webp"),
        ]);
        drafts.push(
          buildInitialDraft({
            jobId,
            itemId: item.itemId,
            originalFilename: item.originalFilename,
            stylePack,
            sheetIndex: item.sheetIndex,
            cellLabel: item.cellLabel,
            deltaFromPrevSec: item.deltaFromPrevSec,
            stagingCardPath: cardRel,
            stagingCutoutPath: cutoutRel,
          })
        );
      }

      await mutateJob(jobId, dataDir, (cur) => ({
        ...cur,
        totalItems: drafts.length,
        sheetImagePaths,
        items: drafts,
        stageLabel: `Normalized ${drafts.length} photos across ${sheetImagePaths.length} contact sheet(s)...`,
      }));

      return await runTaggingAndSegmentationStages({
        user,
        jobId,
        sheets: normalized.sheets,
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
        meta: { jobId },
      });
      return await mutateJob(jobId, dataDir, (cur) => ({
        ...cur,
        status: "failed",
        stageLabel: "Pipeline interrupted — retry resume when worker is online.",
        error: msg,
      }));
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
      meta: { jobId },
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
  if (existing.items.length === 0) {
    throw new Error("Job interrupted before photo normalization completed. Please re-upload batch.");
  }
  return runTaggingAndSegmentationStages({ user, jobId, traceId });
}

export async function updateEnrichmentItem(
  user: AuthUser,
  jobId: string,
  itemId: string,
  patch: Partial<EnrichmentItemDraft>
): Promise<EnrichmentJobRecord> {
  const dataDir = getDataDir(user.slug);
  return mutateJob(jobId, dataDir, (cur) => ({
    ...cur,
    items: cur.items.map((it) => {
      if (it.itemId !== itemId) return it;
      const nextCategory = (patch.category as GarmentCategory) || it.category;
      const categoryChanged = nextCategory !== it.category;
      const catDefs = categoryChanged ? getCategoryDefaults(nextCategory, cur.stylePack) : null;
      return {
        ...it,
        included: patch.included !== undefined ? Boolean(patch.included) : it.included,
        name: patch.name !== undefined ? String(patch.name).trim() || it.name : it.name,
        brand: patch.brand !== undefined ? (patch.brand ? String(patch.brand).trim() : null) : it.brand,
        category: nextCategory,
        subcategory:
          patch.subcategory !== undefined
            ? String(patch.subcategory).trim() || it.subcategory
            : catDefs
              ? catDefs.subcategory
              : it.subcategory,
        primaryColor:
          patch.primaryColor !== undefined ? String(patch.primaryColor).trim() || it.primaryColor : it.primaryColor,
        colorFamily: (patch.colorFamily as ColorFamily) || it.colorFamily,
        pattern: (patch.pattern as PatternType) || it.pattern,
        fabric:
          patch.fabric !== undefined
            ? String(patch.fabric).trim() || it.fabric
            : catDefs
              ? catDefs.fabric
              : it.fabric,
        fitSilhouette:
          (patch.fitSilhouette as FitSilhouette) || (catDefs ? catDefs.fitSilhouette : it.fitSilhouette),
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
  const dataDir = getDataDir(user.slug);
  const cfg = loadConfig(user.slug);
  const store = getMediaStore();
  const job = getEnrichmentJob(jobId);
  if (!job) throw new Error(`Enrichment job not found: ${jobId}`);

  const wantedIds = opts.itemIds?.length
    ? new Set(opts.itemIds)
    : new Set(job.items.filter((x) => x.tagSource === "fallback").map((x) => x.itemId));
  if (wantedIds.size === 0) {
    // If user clicked retag when all items were already vlm, retag all non-committed items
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

    // Pass all cells of this sheet so cellLabel alignment matches the visual contact sheet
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

  const updatedJob = await mutateJob(jobId, dataDir, (cur) => {
    const nextItems = cur.items.map((it) => {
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
      ...cur,
      vlmModelUsed: modelUsed || cur.vlmModelUsed,
      vlmWarning:
        remainingFallbacks > 0
          ? lastError || `${remainingFallbacks} item(s) still awaiting Vision AI tags`
          : undefined,
      items: nextItems,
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
  const dataDir = getDataDir(user.slug);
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

  await Promise.all([
    store.putObject(user.slug, item.stagingCardPath, Buffer.from(seg.cardWebpBase64, "base64"), "image/webp"),
    store.putObject(user.slug, item.stagingCutoutPath, Buffer.from(seg.cutoutWebpBase64, "base64"), "image/webp"),
  ]);

  return mutateJob(jobId, dataDir, (cur) => ({
    ...cur,
    items: cur.items.map((it) => {
      if (it.itemId !== itemId) return it;
      return {
        ...it,
        rotationCw: (((it.rotationCw + deltaCw) % 360) + 360) % 360,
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
  const dataDir = getDataDir(user.slug);
  const job = getEnrichmentJob(jobId);
  if (!job) throw new Error(`Enrichment job not found: ${jobId}`);
  if (job.status === "committed") {
    return { job, garments: [] };
  }

  const included = job.items.filter((i) => i.included);
  if (included.length === 0) {
    throw new Error("Select at least one item to commit into your closet");
  }

  const store = getMediaStore();
  const garmentsToInsert: Garment[] = [];
  const committedMap = new Map<string, string>();
  const batchStamp = Date.now().toString(36);

  for (let i = 0; i < included.length; i++) {
    const it = included[i];
    const garmentId = `enr_${batchStamp}_${i}_${crypto.randomBytes(2).toString("hex")}`;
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

    committedMap.set(it.itemId, garmentId);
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

  insertGarmentsBatch(garmentsToInsert);

  const itemToCommittedGarment = new Map<string, Garment>();
  for (const [itemId, garmentId] of committedMap.entries()) {
    const g = garmentsToInsert.find((x) => x.id === garmentId);
    if (g) itemToCommittedGarment.set(itemId, g);
  }
  await promoteCommittedRetagItems(user.slug, jobId, itemToCommittedGarment);

  // Best-effort cleanup of staging objects once DB + MediaStore commit succeeded
  try {
    const stagedKeys = await store.listPrefix(user.slug, `garments/staging/${jobId}`);
    for (const k of stagedKeys) {
      await store.deleteObject(user.slug, k).catch(() => {});
    }
  } catch {
    // ignore cleanup failure
  }

  const updatedJob = await mutateJob(jobId, dataDir, (cur) => ({
    ...cur,
    status: "committed",
    stageLabel: `Committed ${garmentsToInsert.length} pieces to closet`,
    committedIds: garmentsToInsert.map((g) => g.id),
    items: cur.items.map((it) => ({
      ...it,
      committedGarmentId: committedMap.get(it.itemId) || it.committedGarmentId,
    })),
  }));

  logInfo({
    traceId,
    category: "wardrobe.mutations",
    event: "enrichment.committed",
    ok: true,
    meta: { jobId, count: garmentsToInsert.length },
  });

  return { job: updatedJob, garments: garmentsToInsert };
}

export async function deleteEnrichmentJob(user: AuthUser, jobId: string): Promise<boolean> {
  const dataDir = getDataDir(user.slug);
  const store = getMediaStore();
  await removeRetagQueueItems(user.slug, { jobId });
  try {
    const stagedKeys = await store.listPrefix(user.slug, `garments/staging/${jobId}`);
    for (const k of stagedKeys) {
      await store.deleteObject(user.slug, k).catch(() => {});
    }
  } catch {
    // ignore cleanup error
  }

  return withJobFileLock(dataDir, async () => {
    const jobs = readJobsSync(dataDir);
    const next = jobs.filter((j) => j.jobId !== jobId);
    if (next.length === jobs.length) return false;
    writeJobsSync(next, dataDir);
    return true;
  });
}

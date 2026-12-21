import crypto from "node:crypto";
import fs from "node:fs";
import { loadConfig } from "../../core/config";
import { detectImageMagic, getMediaStore } from "../../core/media-store";
import { insertGarmentsBatch } from "../../db";
import { segmentAndOklchWithWorker } from "../../enrichment/client";
import { enqueueRetagItems } from "../../enrichment/retag-queue";
import { tagSingleGarment } from "../../enrichment/tagger";
import { logInfo, logWarn } from "../../observability/logger";
import { FatalJobError } from "../queue/errors";
import { cleanupSpoolDir, resolveSpoolRelPath } from "../queue/spool";
import type { JobHandlerContext, JobStageOutcome } from "../queue/state";
import type {
  ColorFamily,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OklchSwatch,
  PatternType,
} from "../../../types";

/**
 * @module lib/jobs/handlers/upload
 *
 * OWNS:
 *   `upload.single` 2-stage garment ingestion handler (`tag` via VLM ->
 *   `segment` via CPU CV sidecar -> MediaStore put -> `insertGarmentsBatch` +
 *   optional fallback re-tag enqueue).
 *
 * COLLABORATORS:
 *   - Upstream: `../enrichment/tagger`, `../enrichment/client`, `../enrichment/retag-queue`, `../core/media-store`, `../db`
 *   - Siblings: registered by `./handlers.ts`; `UploadSinglePayload` imported by `src/app/api/upload/route.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Raw upload bytes are never stored in `jobs.db`; always read via `resolveSpoolRelPath()` and removed in `finally`.
 *   - Gracefully degrades to raw uploaded bytes if the CV worker is down or returns invalid magic bytes.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - `SPOOL_MISSING` on upload -> `cp.uploadSpool.relPath`
 *   - Cutout missing even though upload succeeded -> `upload.worker_unavailable` warning log
 */

const DEFAULT_SUBCATEGORY_BY_CATEGORY: Record<GarmentCategory, string> = {
  outerwear: "wool_overcoat",
  blazer_suit: "structured_blazer",
  knitwear: "merino_crewneck",
  shirt: "dress_shirt",
  polo_tee: "pique_polo",
  dress_jumpsuit: "midi_dress",
  skirt: "midi_skirt",
  trousers: "wool_flannel",
  footwear: "leather_derby",
  accessory: "leather_belt",
};

const HEX_FALLBACK: Record<string, string> = {
  white: "#f3f4f6",
  cream_stone: "#d6cfc2",
  grey: "#7d828a",
  charcoal: "#373a40",
  black: "#18191c",
  navy: "#1e293b",
  light_blue: "#93c5fd",
  mid_blue: "#3b82f6",
  green: "#14532d",
  olive: "#556b2f",
  brown: "#5c4033",
  tan_camel: "#c19a6b",
  burgundy_plum: "#582c3a",
  pink: "#f4cbd6",
  rust_terracotta: "#9a4632",
  multi: "#64748b",
};

export interface UploadSinglePayload {
  originalFilename: string;
  detectedExt: "jpg" | "png" | "webp";
  detectedMime: string;
  name?: string;
  category?: string;
  subcategory?: string;
  colorFamily?: string;
  primaryColor?: string;
  pattern?: string;
  formality?: number | null;
  warmth?: number | null;
  careLevel?: string;
  fitSilhouette?: string;
  costEur?: number | null;
  autoTag?: boolean;
  runCutout?: boolean;
  brand?: string | null;
  fabric?: string | null;
  sleeveType?: string | null;
  collarType?: string | null;
  careTrack?: string | null;
  rainSafe?: boolean | null;
  suede?: boolean | null;
  officeFriendly?: boolean | null;
  notes?: string | null;
  clientOklch?: {
    dominantHex: string;
    oklch: { L: number; C: number; H: number };
    colorFamily?: string;
    primaryColor?: string;
    undertone: "warm" | "cool" | "neutral";
    value: "light" | "mid" | "dark";
    swatches: OklchSwatch[];
  } | null;
}

export async function handleUploadSingleJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as unknown as UploadSinglePayload;
  const cp = (ctx.job.checkpoint || {}) as {
    uploadSpool?: { relPath?: string };
    vlmTag?: Awaited<ReturnType<typeof tagSingleGarment>> | null;
  };
  const relPath = cp.uploadSpool?.relPath;
  if (!relPath) {
    throw new FatalJobError("Upload spool path missing.", { code: "SPOOL_MISSING" });
  }

  const started = Date.now();
  const cfg = loadConfig(ctx.user.slug);
  const absPath = resolveSpoolRelPath(relPath);
  const buf = fs.readFileSync(absPath);

  if (ctx.job.stage === "tag") {
    const vlmTag = await tagSingleGarment({
      imageBase64: buf.toString("base64"),
      mimeType: payload.detectedMime,
      filename: payload.originalFilename || "garment.jpg",
      hintCategory: (payload.category || undefined) as GarmentCategory | undefined,
      stylePack: cfg.userProfile.stylePack || "menswear",
      cfg,
      tenant: ctx.user,
      traceId: ctx.job.traceId,
    });
    return {
      outcome: "requeue",
      stage: "segment",
      pool: "cv_sidecar",
      priority: 100,
      maxAttempts: 1,
      checkpoint: {
        uploadSpool: cp.uploadSpool,
        vlmTag,
      },
      progressDone: 1,
      progressTotal: 2,
      progressLabel: "Segmenting cutout...",
    };
  }

  try {
    const vlmTag = cp.vlmTag ?? null;
    let workerSeg: Awaited<ReturnType<typeof segmentAndOklchWithWorker>> | null = null;
    if (payload.runCutout !== false) {
      try {
        const candidate = await segmentAndOklchWithWorker({
          imageBuffer: buf,
          rotationCw: vlmTag?.tag.rotationNeededCw || 0,
          method: "auto",
        });
        const cardTest = Buffer.from(candidate.cardWebpBase64, "base64");
        const cutoutTest = Buffer.from(candidate.cutoutWebpBase64, "base64");
        if (detectImageMagic(cardTest) && detectImageMagic(cutoutTest)) {
          workerSeg = candidate;
        }
      } catch (err) {
        logWarn({
          traceId: ctx.job.traceId,
          jobId: ctx.job.id,
          category: "wardrobe.mutations",
          event: "upload.worker_unavailable",
          ok: false,
          error: err instanceof Error ? err.message : "Worker cutout skipped",
        });
      }
    }

    const id = `custom_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const ext = workerSeg ? "webp" : payload.detectedExt;
    const mime = workerSeg ? "image/webp" : payload.detectedMime;
    const fname = `${id}.${ext}`;
    const cardBuf = workerSeg ? Buffer.from(workerSeg.cardWebpBase64, "base64") : buf;
    const cutoutBuf = workerSeg ? Buffer.from(workerSeg.cutoutWebpBase64, "base64") : buf;

    const store = getMediaStore();
    await Promise.all([
      store.putObject(ctx.user.slug, `garments/cards/${fname}`, cardBuf, mime),
      store.putObject(ctx.user.slug, `garments/cutouts/${fname}`, cutoutBuf, mime),
    ]);

    const t = vlmTag?.tag;
    const colorFamily = (
      payload.colorFamily ||
      (vlmTag?.source === "vlm" ? t?.colorFamily : undefined) ||
      workerSeg?.suggestedColorFamily ||
      payload.clientOklch?.colorFamily ||
      "white"
    ) as ColorFamily;
    const primaryColor =
      payload.primaryColor ||
      (vlmTag?.source === "vlm" ? t?.primaryColor : undefined) ||
      workerSeg?.suggestedPrimaryColor ||
      payload.clientOklch?.primaryColor ||
      colorFamily.replace("_", " ");
    const category = (payload.category || t?.category || "shirt") as GarmentCategory;
    const subcategory =
      payload.subcategory || t?.subcategory || DEFAULT_SUBCATEGORY_BY_CATEGORY[category] || "dress_shirt";
    const name = payload.name || t?.name || "New Wardrobe Piece";
    const pattern = (payload.pattern || t?.pattern || "solid") as PatternType;
    const fitSilhouette = (payload.fitSilhouette || t?.fitSilhouette || "regular_tailored") as FitSilhouette;
    const careLevel = (payload.careLevel || t?.careLevel || "low_crease") as Garment["careLevel"];
    const formality =
      typeof payload.formality === "number" && Number.isFinite(payload.formality)
        ? Math.max(1, Math.min(5, Math.round(payload.formality)))
        : (t?.formality ?? 3);
    const warmth =
      typeof payload.warmth === "number" && Number.isFinite(payload.warmth)
        ? Math.max(1, Math.min(5, Math.round(payload.warmth)))
        : (t?.warmth ?? 3);

    const dominantHex =
      workerSeg?.dominantHex ||
      payload.clientOklch?.dominantHex ||
      HEX_FALLBACK[colorFamily] ||
      "#64748b";
    const isLight = ["white", "cream_stone", "light_blue", "pink"].includes(colorFamily);
    const isDark = ["black", "charcoal", "navy", "burgundy_plum", "green", "brown"].includes(
      colorFamily
    );
    const oklch = workerSeg?.oklch ||
      payload.clientOklch?.oklch || { L: isLight ? 0.82 : isDark ? 0.28 : 0.54, C: 0.04, H: 220 };
    const undertone = workerSeg?.undertone || payload.clientOklch?.undertone || "neutral";
    const value = workerSeg?.value || payload.clientOklch?.value || (isLight ? "light" : isDark ? "dark" : "mid");
    const swatches: OklchSwatch[] = workerSeg?.swatches || payload.clientOklch?.swatches || [];

    const garment: Garment = {
      id,
      name,
      brand: (payload.brand ? String(payload.brand) : t?.brand) || null,
      category,
      subcategory,
      primaryColor,
      colorFamily,
      dominantHex,
      oklch,
      undertone,
      value,
      swatches,
      pattern,
      fabric: (payload.fabric ? String(payload.fabric) : t?.fabric) || "cotton_twill",
      fitSilhouette,
      sleeveType: ((payload.sleeveType ? String(payload.sleeveType) : t?.sleeveType) ||
        "long") as Garment["sleeveType"],
      collarType: (payload.collarType ? String(payload.collarType) : t?.collarType) || "classic_spread",
      careLevel,
      careTrack: (payload.careTrack ? String(payload.careTrack) : t?.careTrack) || category,
      formality,
      warmth,
      rainSafe:
        payload.rainSafe !== null && payload.rainSafe !== undefined
          ? Boolean(payload.rainSafe)
          : (t?.rainSafe ?? true),
      suede:
        payload.suede !== null && payload.suede !== undefined
          ? Boolean(payload.suede)
          : (t?.suede ?? false),
      officeFriendly:
        payload.officeFriendly !== null && payload.officeFriendly !== undefined
          ? Boolean(payload.officeFriendly)
          : (t?.officeFriendly ?? true),
      status: "owned",
      laundryState: "clean_ready",
      wearsSinceWash: 0,
      maxWearsOverride: null,
      totalWears: 0,
      costEur: payload.costEur ?? null,
      lastWornAt: null,
      stateChangedAt: null,
      readyAt: null,
      cardImage: `/api/media/garments/cards/${fname}`,
      cutoutImage: `/api/media/garments/cutouts/${fname}`,
      segmented: Boolean(workerSeg?.segmented),
      notes: (payload.notes ? String(payload.notes) : t?.notes) || "Added via Heimdall uploader",
    };

    insertGarmentsBatch([garment]);
    if (payload.autoTag && vlmTag?.source === "fallback") {
      await enqueueRetagItems(ctx.user.slug, [
        {
          targetType: "committed_garment",
          garmentId: garment.id,
          name: garment.name,
          originalFilename: payload.originalFilename || fname,
          currentCategory: garment.category,
          currentSubcategory: garment.subcategory,
          cardImage: garment.cardImage,
          reason: vlmTag.error || "Fallback tag during single upload",
        },
      ]);
    }

    logInfo({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "wardrobe.mutations",
      event: "garment.uploaded",
      ok: true,
      durationMs: Date.now() - started,
      meta: {
        id,
        category: garment.category,
        name: garment.name,
        bytes: cardBuf.length,
        ext,
        segmented: garment.segmented,
        segmentationMethod: workerSeg?.segmentationMethod || "none",
        autoTagged: vlmTag?.source === "vlm",
      },
    });

    return {
      outcome: "completed",
      checkpoint: {},
      result: {
        id,
        garment,
        segmented: garment.segmented,
        segmentationMethod: workerSeg?.segmentationMethod || "none",
        autoTagged: vlmTag?.source === "vlm",
      },
      progressDone: 2,
      progressTotal: 2,
      progressLabel: "Garment uploaded",
    };
  } finally {
    cleanupSpoolDir(ctx.job.id, "uploads");
  }
}

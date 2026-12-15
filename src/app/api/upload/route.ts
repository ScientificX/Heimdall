import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuthUser } from "@/lib/auth";
import { loadConfig } from "@/lib/config";
import { insertGarmentsBatch } from "@/lib/db";
import { segmentAndOklchWithWorker } from "@/lib/enrichment-client";
import { tagSingleGarment } from "@/lib/garment-tagger";
import { createTraceId, logError, logInfo, logWarn } from "@/lib/logger";
import { detectImageMagic, getMediaStore, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/media-store";
import { enqueueRetagItems } from "@/lib/retag-queue";
import { runWithTenant } from "@/lib/tenant-context";
import type {
  ColorFamily,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OklchSwatch,
  PatternType,
} from "@/lib/types";

const ClientOklchProfileSchema = z.object({
  dominantHex: z.string().regex(/^#[0-9a-f]{6}$/i),
  oklch: z.object({
    L: z.number().min(0).max(1),
    C: z.number().min(0).max(0.5),
    H: z.number().min(0).max(360),
  }),
  colorFamily: z.string().optional(),
  primaryColor: z.string().optional(),
  undertone: z.enum(["warm", "cool", "neutral"]),
  value: z.enum(["light", "mid", "dark"]),
  swatches: z
    .array(
      z.object({
        hex: z.string(),
        L: z.number(),
        C: z.number(),
        H: z.number(),
        weight: z.number().optional(),
        undertone: z.enum(["warm", "cool", "neutral"]),
        value: z.enum(["light", "mid", "dark"]),
      })
    )
    .max(6),
});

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

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();

    try {
      const form = await req.formData();
      const file = form.get("file") as File | null;
      const rawName = String(form.get("name") || "").trim();
      const rawCategory = String(form.get("category") || "").trim();
      const rawSubcategory = String(form.get("subcategory") || "").trim();
      const rawColorFamily = String(form.get("colorFamily") || "").trim();
      const normalizedCategory = rawCategory === "auto" ? "" : rawCategory;
      const normalizedColorFamily = rawColorFamily === "auto" ? "" : rawColorFamily;
      const rawPrimaryColor = String(form.get("primaryColor") || "").trim();
      const rawPattern = String(form.get("pattern") || "").trim();
      const rawFormality = form.get("formality");
      const rawWarmth = form.get("warmth");
      const rawCareLevel = String(form.get("careLevel") || "").trim();
      const rawFitSilhouette = String(form.get("fitSilhouette") || "").trim();
      const rawCostEur = form.get("costEur");
      const costEur =
        rawCostEur && String(rawCostEur).trim() !== "" && Number.isFinite(Number(rawCostEur))
          ? Math.max(0, Number(rawCostEur))
          : null;

      const autoTag = form.get("autoTag") === "1" || form.get("autoTag") === "true";
      const runCutout = form.get("runCutout") !== "0" && form.get("runCutout") !== "false";

      let clientOklch: z.infer<typeof ClientOklchProfileSchema> | null = null;
      const rawClientOklch = form.get("clientOklchProfile");
      if (typeof rawClientOklch === "string" && rawClientOklch.trim()) {
        try {
          const parsed = ClientOklchProfileSchema.safeParse(JSON.parse(rawClientOklch));
          if (parsed.success) {
            clientOklch = parsed.data;
          }
        } catch {
          // ignore malformed client OKLCH payload
        }
      }

      if (!file) {
        return NextResponse.json({ ok: false, error: "Photo file is required" }, { status: 400 });
      }
      if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: "Image exceeds 15 MB upload limit" },
          { status: 413 }
        );
      }

      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.length > MAX_IMAGE_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: "Image exceeds 15 MB upload limit" },
          { status: 413 }
        );
      }
      const detected = detectImageMagic(buf);
      if (!detected) {
        return NextResponse.json(
          { ok: false, error: "Unsupported image format (must be valid JPEG, PNG, or WebP)" },
          { status: 400 }
        );
      }

      const cfg = loadConfig();
      let vlmTag: Awaited<ReturnType<typeof tagSingleGarment>> | null = null;
      if (autoTag) {
        vlmTag = await tagSingleGarment({
          imageBase64: buf.toString("base64"),
          mimeType: detected.mime,
          filename: file.name || "garment.jpg",
          hintCategory: (normalizedCategory || undefined) as GarmentCategory | undefined,
          stylePack: cfg.userProfile.stylePack || "menswear",
          cfg,
          tenant: auth.user,
          traceId,
        });
      }

      let workerSeg: Awaited<ReturnType<typeof segmentAndOklchWithWorker>> | null = null;
      if (runCutout) {
        try {
          workerSeg = await segmentAndOklchWithWorker({
            imageBuffer: buf,
            rotationCw: vlmTag?.tag.rotationNeededCw || 0,
            method: "auto",
          });
        } catch (err) {
          logWarn({
            traceId,
            category: "wardrobe.mutations",
            event: "upload.worker_unavailable",
            ok: false,
            error: err instanceof Error ? err.message : "Worker cutout skipped",
          });
        }
      }

      const id = `custom_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
      const ext = workerSeg ? "webp" : detected.ext;
      const mime = workerSeg ? "image/webp" : detected.mime;
      const fname = `${id}.${ext}`;

      const cardBuf = workerSeg ? Buffer.from(workerSeg.cardWebpBase64, "base64") : buf;
      const cutoutBuf = workerSeg ? Buffer.from(workerSeg.cutoutWebpBase64, "base64") : buf;

      const store = getMediaStore();
      await Promise.all([
        store.putObject(auth.user.slug, `garments/cards/${fname}`, cardBuf, mime),
        store.putObject(auth.user.slug, `garments/cutouts/${fname}`, cutoutBuf, mime),
      ]);

      const t = vlmTag?.tag;
      const colorFamily = (
        normalizedColorFamily ||
        (vlmTag?.source === "vlm" ? t?.colorFamily : undefined) ||
        workerSeg?.suggestedColorFamily ||
        clientOklch?.colorFamily ||
        "white"
      ) as ColorFamily;
      const primaryColor =
        rawPrimaryColor ||
        (vlmTag?.source === "vlm" ? t?.primaryColor : undefined) ||
        workerSeg?.suggestedPrimaryColor ||
        clientOklch?.primaryColor ||
        colorFamily.replace("_", " ");
      const category = (normalizedCategory || t?.category || "shirt") as GarmentCategory;
      const subcategory =
        rawSubcategory || t?.subcategory || DEFAULT_SUBCATEGORY_BY_CATEGORY[category] || "dress_shirt";
      const name = rawName || t?.name || "New Wardrobe Piece";
      const pattern = (rawPattern || t?.pattern || "solid") as PatternType;
      const fitSilhouette = (rawFitSilhouette || t?.fitSilhouette || "regular_tailored") as FitSilhouette;
      const careLevel = (rawCareLevel || t?.careLevel || "low_crease") as Garment["careLevel"];
      const parsedFormality =
        rawFormality !== null && String(rawFormality).trim() !== "" ? Number(rawFormality) : Number.NaN;
      const formality = Number.isFinite(parsedFormality)
        ? Math.max(1, Math.min(5, Math.round(parsedFormality)))
        : (t?.formality ?? 3);
      const parsedWarmth =
        rawWarmth !== null && String(rawWarmth).trim() !== "" ? Number(rawWarmth) : Number.NaN;
      const warmth = Number.isFinite(parsedWarmth)
        ? Math.max(1, Math.min(5, Math.round(parsedWarmth)))
        : (t?.warmth ?? 3);

      const dominantHex =
        workerSeg?.dominantHex || clientOklch?.dominantHex || HEX_FALLBACK[colorFamily] || "#64748b";
      const isLight = ["white", "cream_stone", "light_blue", "pink"].includes(colorFamily);
      const isDark = ["black", "charcoal", "navy", "burgundy_plum", "green", "brown"].includes(
        colorFamily
      );
      const oklch = workerSeg?.oklch ||
        clientOklch?.oklch || { L: isLight ? 0.82 : isDark ? 0.28 : 0.54, C: 0.04, H: 220 };
      const undertone = workerSeg?.undertone || clientOklch?.undertone || "neutral";
      const value = workerSeg?.value || clientOklch?.value || (isLight ? "light" : isDark ? "dark" : "mid");
      const swatches: OklchSwatch[] = workerSeg?.swatches || clientOklch?.swatches || [];

      const garment: Garment = {
        id,
        name,
        brand: (form.get("brand") ? String(form.get("brand")) : t?.brand) || null,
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
        fabric: (form.get("fabric") ? String(form.get("fabric")) : t?.fabric) || "cotton_twill",
        fitSilhouette,
        sleeveType: ((form.get("sleeveType")
          ? String(form.get("sleeveType"))
          : t?.sleeveType) || "long") as Garment["sleeveType"],
        collarType:
          (form.get("collarType") ? String(form.get("collarType")) : t?.collarType) || "classic_spread",
        careLevel,
        careTrack: (form.get("careTrack") ? String(form.get("careTrack")) : t?.careTrack) || category,
        formality,
        warmth,
        rainSafe:
          form.get("rainSafe") !== null
            ? form.get("rainSafe") === "1" || form.get("rainSafe") === "true"
            : t?.rainSafe ?? true,
        suede:
          form.get("suede") !== null
            ? form.get("suede") === "1" || form.get("suede") === "true"
            : t?.suede ?? false,
        officeFriendly:
          form.get("officeFriendly") !== null
            ? form.get("officeFriendly") === "1" || form.get("officeFriendly") === "true"
            : t?.officeFriendly ?? true,
        status: "owned",
        laundryState: "clean_ready",
        wearsSinceWash: 0,
        maxWearsOverride: null,
        totalWears: 0,
        costEur,
        lastWornAt: null,
        stateChangedAt: null,
        readyAt: null,
        cardImage: `/api/media/garments/cards/${fname}`,
        cutoutImage: `/api/media/garments/cutouts/${fname}`,
        segmented: Boolean(workerSeg?.segmented),
        notes:
          (form.get("notes") ? String(form.get("notes")) : t?.notes) ||
          "Added via Heimdall uploader",
      };

      insertGarmentsBatch([garment]);
      if (autoTag && vlmTag?.source === "fallback") {
        await enqueueRetagItems(auth.user.slug, [
          {
            targetType: "committed_garment",
            garmentId: garment.id,
            name: garment.name,
            originalFilename: file.name || fname,
            currentCategory: garment.category,
            currentSubcategory: garment.subcategory,
            cardImage: garment.cardImage,
            reason: vlmTag.error || "Fallback tag during single upload",
          },
        ]);
      }

      logInfo({
        traceId,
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

      return NextResponse.json(
        {
          ok: true,
          id,
          garment,
          segmented: garment.segmented,
          segmentationMethod: workerSeg?.segmentationMethod || "none",
          autoTagged: vlmTag?.source === "vlm",
          traceId,
        },
        { headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Upload failed";
      logError({
        traceId,
        category: "http.api",
        event: "upload.failed",
        ok: false,
        durationMs: Date.now() - started,
        error: errMsg,
      });
      return NextResponse.json(
        { ok: false, error: errMsg, traceId },
        { status: 500, headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    }
  });
}

import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth";
import { getDb, invalidateDbCache } from "@/lib/db";
import { createTraceId, logError, logInfo } from "@/lib/logger";
import { getMediaStore } from "@/lib/media-store";
import { runWithTenant } from "@/lib/tenant-context";

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

function detectImageMagic(buf: Buffer): { ext: "jpg" | "png" | "webp"; mime: string } | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
    try {
      const form = await req.formData();
      const file = form.get("file") as File | null;
      const name = String(form.get("name") || "New Wardrobe Piece").trim();
      const category = String(form.get("category") || "shirt");
      const subcategory = String(form.get("subcategory") || "dress_shirt");
      const colorFamily = String(form.get("colorFamily") || "white");
      const primaryColor = String(form.get("primaryColor") || colorFamily);
      const pattern = String(form.get("pattern") || "solid");
      const formality = Number(form.get("formality") || 3);
      const warmth = Number(form.get("warmth") || 3);
      const careLevel = String(form.get("careLevel") || "low_crease");
      const fitSilhouette = String(form.get("fitSilhouette") || "regular_tailored");
      const costEur = form.get("costEur") ? Number(form.get("costEur")) : null;

      if (!file) {
        return NextResponse.json({ ok: false, error: "Photo file is required" }, { status: 400 });
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: "Image exceeds 15 MB upload limit" },
          { status: 413 }
        );
      }

      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.length > MAX_UPLOAD_BYTES) {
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

      const id = `custom_${Date.now()}`;
      const fname = `${id}.${detected.ext}`;
      const store = getMediaStore();
      await Promise.all([
        store.putObject(auth.user.slug, `garments/cards/${fname}`, buf, detected.mime),
        store.putObject(auth.user.slug, `garments/cutouts/${fname}`, buf, detected.mime),
      ]);

      const hexFallback: Record<string, string> = {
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
      const hex = hexFallback[colorFamily] || "#64748b";
      const isLight = ["white", "cream_stone", "light_blue", "pink"].includes(colorFamily);
      const isDark = ["black", "charcoal", "navy", "burgundy_plum", "green", "brown"].includes(
        colorFamily
      );
      const L = isLight ? 0.82 : isDark ? 0.28 : 0.54;

      const db = getDb();
      db.prepare(`
        INSERT INTO garments (
          id, name, brand, category, subcategory, primary_color, color_family,
          dominant_hex, oklch_json, undertone, value, swatches_json, pattern, fabric,
          fit_silhouette, sleeve_type, collar_type, care_level, care_track,
          formality, warmth, rain_safe, suede, office_friendly, status,
          laundry_state, wears_since_wash, max_wears_override, total_wears, cost_eur,
          card_image, cutout_image, segmented, notes
        ) VALUES (
          ?, ?, NULL, ?, ?, ?, ?,
          ?, ?, 'neutral', ?, '[]', ?, 'cotton_twill',
          ?, 'long', 'classic_spread', ?, ?,
          ?, ?, 1, 0, 1, 'owned',
          'clean_ready', 0, NULL, 0, ?,
          ?, ?, 0, 'Added via Heimdall uploader'
        )
      `).run(
        id,
        name,
        category,
        subcategory,
        primaryColor,
        colorFamily,
        hex,
        JSON.stringify({ L, C: 0.04, H: 220 }),
        isLight ? "light" : isDark ? "dark" : "mid",
        pattern,
        fitSilhouette,
        careLevel,
        category,
        formality,
        warmth,
        costEur,
        `/api/media/garments/cards/${fname}`,
        `/api/media/garments/cutouts/${fname}`
      );

      invalidateDbCache();
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "garment.uploaded",
        ok: true,
        durationMs: Date.now() - started,
        meta: { id, category, name, bytes: buf.length, ext: detected.ext },
      });
      return NextResponse.json(
        { ok: true, id, traceId },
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

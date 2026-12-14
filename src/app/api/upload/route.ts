import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getDataDir } from "@/lib/config";
import { getDb, invalidateDbCache } from "@/lib/db";
import { createTraceId, logError, logInfo } from "@/lib/logger";

export async function POST(req: NextRequest) {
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

    const id = `custom_${Date.now()}`;
    const ext = file.name.toLowerCase().endsWith(".png") ? "png" : file.name.toLowerCase().endsWith(".webp") ? "webp" : "jpg";
    const cardsDir = path.join(getDataDir(), "garments", "cards");
    const cutoutsDir = path.join(getDataDir(), "garments", "cutouts");
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.mkdirSync(cutoutsDir, { recursive: true });

    const buf = Buffer.from(await file.arrayBuffer());
    const fname = `${id}.${ext}`;
    fs.writeFileSync(path.join(cardsDir, fname), buf);
    fs.writeFileSync(path.join(cutoutsDir, fname), buf);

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
    const isDark = ["black", "charcoal", "navy", "burgundy_plum", "green", "brown"].includes(colorFamily);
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
      meta: { id, category, name, bytes: buf.length, ext },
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
}

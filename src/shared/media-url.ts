import type { LookbookRenderMeta } from "../types";

/**
 * @module shared/media-url
 * OWNS: Client-safe media URL cache-busting (`?v=<epochMs>`) from render timestamps.
 * COLLABORATORS: `../types`, consumed across lookbook and garment image components
 * INVARIANTS & TRAPS: Pure isomorphic TS; never embeds filesystem paths.
 * DEBUG TRIAGE: Browser shows stale regenerated lookbook -> `toMediaVersion()` / query appending.
 */

export function toMediaVersion(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? String(ms) : null;
}

export function appendMediaVersion(url: string, version: string | null | undefined): string;
export function appendMediaVersion(
  url: string | null | undefined,
  version: string | null | undefined
): string | null;
export function appendMediaVersion(
  url: string | null | undefined,
  version: string | null | undefined
): string | null {
  if (!url) return null;
  if (!version || /[?&]v=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}`;
}

export function etagToMediaVersion(etag: string | null | undefined): string | null {
  if (!etag) return null;
  const cleaned = etag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "")
    .trim();
  return cleaned || null;
}

export function buildTenantMediaUrl(
  relPath: string,
  userSlug: string,
  etag?: string | null
): string {
  const normalizedRel = String(relPath || "").replace(/^\/+/, "");
  const params = new URLSearchParams();
  const cleanSlug = String(userSlug || "").trim().toLowerCase();
  if (cleanSlug) {
    params.set("u", cleanSlug);
  }
  const version = etagToMediaVersion(etag);
  if (version) {
    params.set("v", version);
  }
  const qs = params.toString();
  return `/api/media/${normalizedRel}${qs ? `?${qs}` : ""}`;
}

export function getDegradedBadgeInfo(meta: LookbookRenderMeta | null | undefined): {
  label: string;
  title: string;
  toneClass: string;
} | null {
  if (!meta?.degraded) return null;
  const reasons = Array.isArray(meta.degradedReasons) ? meta.degradedReasons : [];
  let label = "FALLBACK";
  let toneClass = "vinyl-sticker--orange";
  if (reasons.includes("triptych_low_res")) {
    label = "LOW RES";
    toneClass = "vinyl-sticker--crimson";
  } else if (reasons.includes("image_size_fallback")) {
    label = "1K FALLBACK";
  } else if (reasons.includes("panel_boards_fallback")) {
    label = "PANEL BOARD";
  }
  const dimsText =
    typeof meta.rawWidth === "number" && typeof meta.rawHeight === "number"
      ? `Raw: ${meta.rawWidth}×${meta.rawHeight}px`
      : null;
  const title = [
    meta.model ? `Model: ${meta.model}` : null,
    dimsText,
    reasons.length > 0 ? `Reasons: ${reasons.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    label,
    title: title || "Degraded render provenance",
    toneClass,
  };
}

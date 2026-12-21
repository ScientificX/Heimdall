"use client";

import React from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { UPLOAD_CATEGORY_OPTIONS, UPLOAD_COLOR_OPTIONS } from "@/shared/closet-catalog";
import type { ExtractedScreenshotProfile } from "@/components/closet/extract-garment-profile";
import type { ColorFamily, GarmentCategory, StylePackId } from "@/types";

/**
 * @module components/mobile/closet/MobileQuickUploadForm
 *
 * OWNS:
 *   Single-photo camera/file upload form on mobile Closet (`+ ADD` -> `SINGLE PHOTO`)
 *   including `STUDIO 800×960 CUTOUT`, `AI AUTO-TAG`, and `CLIENT OKLCH` swatch preview.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileClosetView.tsx`
 *   - Siblings: `@/shared/closet-catalog`, `useClosetController`
 *
 * INVARIANTS & TRAPS:
 *   - Renders all 15 non-`multi` colors from `UPLOAD_COLOR_OPTIONS` (including `pink` & `rust_terracotta`).
 *   - Keeps exact `CLIENT OKLCH:`, `uploadRunCutout`, and `uploadAutoTag` labels checked by parity tests.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Submit does nothing or loses swatches -> `handleUploadSubmit()` in `useClosetController`
 */
export function MobileQuickUploadForm({
  stylePack,
  uploadName,
  setUploadName,
  uploadCat,
  setUploadCat,
  uploadColor,
  setUploadColor,
  uploadCost,
  setUploadCost,
  uploadAutoTag,
  setUploadAutoTag,
  uploadRunCutout,
  setUploadRunCutout,
  uploadFile,
  uploadProfile,
  uploading,
  onPickFile,
  onSubmit,
}: {
  stylePack: StylePackId;
  uploadName: string;
  setUploadName: (v: string) => void;
  uploadCat: GarmentCategory | "auto";
  setUploadCat: (v: GarmentCategory | "auto") => void;
  uploadColor: ColorFamily | "auto";
  setUploadColor: (v: ColorFamily | "auto") => void;
  uploadCost: string;
  setUploadCost: (v: string) => void;
  uploadAutoTag: boolean;
  setUploadAutoTag: (v: boolean) => void;
  uploadRunCutout: boolean;
  setUploadRunCutout: (v: boolean) => void;
  uploadFile: File | null;
  uploadProfile: ExtractedScreenshotProfile | null;
  uploading: boolean;
  onPickFile: (file: File | null) => Promise<void>;
  onSubmit: (e: React.FormEvent) => Promise<void>;
}) {
  return (
    <form
      onSubmit={(e) => void onSubmit(e)}
      className="border border-[var(--border-strong)] bg-[var(--bg-panel)] p-3 space-y-3"
    >
      {/* === [1] File & Title Inputs === */}
      <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
        CAMERA OR PHOTO UPLOAD (AUTO CUTOUT + OKLCH)
      </div>

      <input
        type="file"
        accept="image/jpeg,image/png,image/webp"
        aria-label="Choose garment photo"
        onChange={(e) => void onPickFile(e.target.files?.[0] ?? null)}
        className="telemetry-input w-full p-2"
      />

      <input
        type="text"
        value={uploadName}
        onChange={(e) => setUploadName(e.target.value)}
        required={!uploadAutoTag}
        placeholder={
          uploadAutoTag
            ? "Optional garment title (or AI auto-tag)"
            : "Required garment title"
        }
        aria-label="Garment title"
        className="telemetry-input w-full px-2.5 py-2"
      />

      {/* === [2] Category, Color (15 families) & Cost === */}
      <div className="grid grid-cols-3 gap-1.5">
        <select
          value={uploadCat}
          aria-label="Garment category"
          onChange={(e) => setUploadCat(e.target.value as GarmentCategory | "auto")}
          className="telemetry-input px-2 py-2 min-w-0"
        >
          {UPLOAD_CATEGORY_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.shortLabel}
            </option>
          ))}
        </select>

        <select
          value={uploadColor}
          aria-label="Garment color family"
          onChange={(e) => setUploadColor(e.target.value as ColorFamily | "auto")}
          className="telemetry-input px-2 py-2 min-w-0"
        >
          {UPLOAD_COLOR_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <input
          type="number"
          min={0}
          value={uploadCost}
          onChange={(e) => setUploadCost(e.target.value)}
          placeholder="EUR"
          aria-label="Optional price in EUR"
          className="telemetry-input px-2 py-2 min-w-0 tabular-nums"
        />
      </div>

      {/* === [3] Processing Toggles & CLIENT OKLCH Swatches === */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[var(--border-grid)] text-[0.6875rem]">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={uploadRunCutout}
            onChange={(e) => setUploadRunCutout(e.target.checked)}
            className="accent-[var(--signal-primary)]"
          />
          <span>STUDIO 800×960 CUTOUT</span>
        </label>

        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={uploadAutoTag}
            onChange={(e) => setUploadAutoTag(e.target.checked)}
            className="accent-[var(--signal-primary)]"
          />
          <span>AI AUTO-TAG ({stylePack.toUpperCase()})</span>
        </label>
      </div>

      {uploadProfile && (
        <div className="px-2.5 py-1.5 bg-[var(--bg-recessed)] border border-[var(--border-grid)] flex items-center justify-between gap-2 text-[0.6875rem]">
          <span className="font-semibold uppercase truncate">
            CLIENT OKLCH: {uploadProfile.primaryColor}
          </span>
          <span className="inline-flex items-center gap-1 shrink-0">
            {uploadProfile.swatches.slice(0, 3).map((sw, idx) => (
              <span
                key={idx}
                className="w-3 h-3 border border-[var(--border-strong)]"
                style={{ backgroundColor: sw.hex }}
                title={sw.hex}
              />
            ))}
          </span>
        </div>
      )}

      <button
        type="submit"
        disabled={!uploadFile || uploading}
        className="w-full tap action-cell action-cell--volt justify-center font-bold"
      >
        {uploading ? (
          <HeimdallActionBusy label="CATALOGING" tone="volt" />
        ) : (
          "UPLOAD & SEGMENT GARMENT ->"
        )}
      </button>
    </form>
  );
}

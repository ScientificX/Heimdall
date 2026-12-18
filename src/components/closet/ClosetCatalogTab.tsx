"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OnboardingEnrichmentView } from "@/components/closet/OnboardingEnrichmentView";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import { extractGarmentProfileFromFile, type ExtractedScreenshotProfile } from "@/components/closet/extract-garment-profile";
import {
  BATCH_STEP,
  CATEGORY_SUB_OPTIONS,
  COLOR_HEX_DEFAULTS,
  INITIAL_BATCH,
  MODE_SHORT,
  SIM_PRESETS,
  type SimFormState,
} from "@/components/closet/simulator-presets";
import type {
  CalibrationLaneId,
  ClosetAnalyticsReport,
  ColorFamily,
  DayMode,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OrphanDiagnosisItem,
  PatternType,
  ScoredOutfit,
  StylePackId,
  VisionRetagQueueState,
  VisionRetagScope,
} from "@/types";

import type { LightboxImage } from "@/components/ui/ImageLightbox";

export function ClosetCatalogTab(props: { catFilter: string; effectiveFallbackScopeCount: number; filtered: Garment[]; garments: Garment[]; handleScopedRetag: (runNow: boolean) => Promise<void>; handleSingleUploadFilePick: (file: File | null) => Promise<void>; handleUploadSubmit: (e: React.FormEvent) => Promise<void>; incomingCount: number; isRetagBarOpen: boolean; loadMoreRef: React.RefObject<HTMLDivElement | null>; nonWishlistAllCount: number; onMarkIncomingDelivered: () => Promise<void>; onPinToToday: (id: string) => void; onQuickLaundry: (id: string, nextState: "clean_ready" | "in_hamper") => Promise<void>; openLightbox: (img: LightboxImage) => void; query: string; queuedRetagCount: number; retagBusy: boolean; retagErr: string | null; retagMsg: string | null; retagScope: VisionRetagScope; selectedGarmentIds: Set<string>; setCatFilter: (cat: string) => void; setClosetSection: React.Dispatch<React.SetStateAction<"wardrobe" | "analytics" | "simulator" | "enrich">>; setQuery: (q: string) => void; setRetagBarPref: React.Dispatch<React.SetStateAction<boolean | null>>; setRetagScope: React.Dispatch<React.SetStateAction<VisionRetagScope>>; setSelectedGarmentIds: React.Dispatch<React.SetStateAction<Set<string>>>; setShowRawPhotos: React.Dispatch<React.SetStateAction<boolean>>; setShowUpload: React.Dispatch<React.SetStateAction<boolean>>; setStatusFilter: (st: string) => void; setUploadAutoTag: React.Dispatch<React.SetStateAction<boolean>>; setUploadCat: React.Dispatch<React.SetStateAction<GarmentCategory | "auto">>; setUploadColor: React.Dispatch<React.SetStateAction<"auto" | ColorFamily>>; setUploadCost: React.Dispatch<React.SetStateAction<string>>; setUploadName: React.Dispatch<React.SetStateAction<string>>; setUploadRunCutout: React.Dispatch<React.SetStateAction<boolean>>; setVisibleCount: React.Dispatch<React.SetStateAction<number>>; showRawPhotos: boolean; showUpload: boolean; statusFilter: string; stylePack: StylePackId; toggleSelectGarment: (id: string) => void; uploadAutoTag: boolean; uploadCat: GarmentCategory | "auto"; uploadColor: "auto" | ColorFamily; uploadCost: string; uploadName: string; uploadOklchProfile: ExtractedScreenshotProfile | null; uploadRunCutout: boolean; uploading: boolean; visibleCount: number; visibleItems: Garment[]; }) {
  const { catFilter, effectiveFallbackScopeCount, filtered, garments, handleScopedRetag, handleSingleUploadFilePick, handleUploadSubmit, incomingCount, isRetagBarOpen, loadMoreRef, nonWishlistAllCount, onMarkIncomingDelivered, onPinToToday, onQuickLaundry, openLightbox, query, queuedRetagCount, retagBusy, retagErr, retagMsg, retagScope, selectedGarmentIds, setCatFilter, setClosetSection, setQuery, setRetagBarPref, setRetagScope, setSelectedGarmentIds, setShowRawPhotos, setShowUpload, setStatusFilter, setUploadAutoTag, setUploadCat, setUploadColor, setUploadCost, setUploadName, setUploadRunCutout, setVisibleCount, showRawPhotos, showUpload, statusFilter, stylePack, toggleSelectGarment, uploadAutoTag, uploadCat, uploadColor, uploadCost, uploadName, uploadOklchProfile, uploadRunCutout, uploading, visibleCount, visibleItems } = props;
  return (
        <div className="space-y-4">
          {garments.length === 0 && (
            <section className="swiss-grid">
              <div className="swiss-cell chamber-halftone p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-bold uppercase text-[var(--ink-primary)]">
                    EMPTY CLOSET // IMPORT YOUR WARDROBE IN ONE BATCH
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)] mt-1">
                    Upload a ZIP or multi-photo batch to auto-tag garments ({stylePack.toUpperCase()})
                    and extract transparent 800×960 studio cutouts + OKLCH swatches.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setClosetSection("enrich")}
                  className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs font-bold"
                >
                  OPEN BULK IMPORT &amp; REVIEW -&gt;
                </button>
              </div>
            </section>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {incomingCount > 0 && (
                <button
                  type="button"
                  onClick={onMarkIncomingDelivered}
                  className="action-cell action-cell--cyan py-2 px-3 text-xs"
                >
                  INCOMING DELIVERED ({incomingCount}) -&gt; OWNED
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowRawPhotos(!showRawPhotos)}
                className="action-cell py-2 px-3 text-xs"
              >
                {showRawPhotos ? "VIEW: STUDIO CUTOUTS" : "VIEW: RAW PHOTOS"}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setRetagBarPref(!isRetagBarOpen)}
                className={`action-cell py-2 px-3 text-xs ${
                  effectiveFallbackScopeCount > 0 ? "action-cell--orange" : ""
                }`}
              >
                {isRetagBarOpen
                  ? "CLOSE VISION RE-TAG [X]"
                  : `VISION RE-TAG${effectiveFallbackScopeCount > 0 ? ` (${effectiveFallbackScopeCount} FALLBACK)` : ""}`}
              </button>
              <button
                type="button"
                onClick={() => setClosetSection("enrich")}
                className="action-cell action-cell--cyan py-2 px-3 text-xs"
              >
                IMPORT ZIP / BATCH [+]
              </button>
              <button
                type="button"
                onClick={() => setShowUpload(!showUpload)}
                className="action-cell action-cell--volt chrome-frame py-2 px-3.5 text-xs"
              >
                {showUpload ? "CLOSE UPLOAD [X]" : "ADD GARMENT [+]"}
              </button>
            </div>
          </div>

          {isRetagBarOpen && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    VISION AI RE-TAG QUEUE // SCOPED 3×3 CONTACT-SHEET RE-CLASSIFICATION
                  </span>
                  <span className="dymo-punch tabular-nums">[{queuedRetagCount} IN QUEUE]</span>
                </div>
                <div className="p-3.5 sm:p-4 space-y-3">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mr-1">
                        SCOPE:
                      </span>
                      {(
                        [
                          {
                            id: "fallback_queue" as const,
                            label: `FALLBACK / QUEUED (${effectiveFallbackScopeCount})`,
                          },
                          {
                            id: "filtered" as const,
                            label: `CURRENT FILTER (${filtered.filter((g) => g.status !== "wishlist").length})`,
                          },
                          {
                            id: "selected" as const,
                            label: `SELECTED CARDS (${selectedGarmentIds.size})`,
                          },
                          {
                            id: "all" as const,
                            label: `ENTIRE CLOSET (${nonWishlistAllCount})`,
                          },
                        ]
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-selected={retagScope === opt.id}
                          disabled={retagBusy}
                          onClick={() => setRetagScope(opt.id)}
                          className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase border border-[var(--border-strong)]"
                        >
                          {opt.label}
                        </button>
                      ))}

                      {retagScope === "selected" && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedGarmentIds(
                                new Set(
                                  filtered
                                    .filter((g) => g.status !== "wishlist")
                                    .map((g) => g.id)
                                )
                              )
                            }
                            className="action-cell px-2 py-1 text-[0.625rem]"
                          >
                            SELECT FILTERED
                          </button>
                          {selectedGarmentIds.size > 0 && (
                            <button
                              type="button"
                              onClick={() => setSelectedGarmentIds(new Set())}
                              className="action-cell px-2 py-1 text-[0.625rem]"
                            >
                              CLEAR
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={retagBusy}
                        onClick={() => void handleScopedRetag(false)}
                        className="action-cell px-3 py-1.5 text-xs disabled:opacity-50"
                      >
                        QUEUE SCOPE
                      </button>
                      <button
                        type="button"
                        disabled={retagBusy}
                        onClick={() => void handleScopedRetag(true)}
                        className="action-cell action-cell--volt chrome-frame px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
                      >
                        {retagBusy ? "[RE-TAGGING VIA VISION AI...]" : "BATCH RE-TAG NOW ->"}
                      </button>
                    </div>
                  </div>

                  {retagErr && (
                    <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]">
                      ERR // {retagErr}
                    </div>
                  )}
                  {retagMsg && (
                    <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 text-xs text-[var(--ink-primary)]">
                      OK // {retagMsg}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {showUpload && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">INGEST NEW OWNED GARMENT</span>
                  <span className="dymo-punch">[CUTOUT + OKLCH + VLM]</span>
                </div>
                <form
                  onSubmit={handleUploadSubmit}
                  className="p-4 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        PHOTO FILE
                      </label>
                      <input
                        type="file"
                        accept="image/*"
                        required
                        onChange={(e) => void handleSingleUploadFilePick(e.target.files?.[0] || null)}
                        className="mt-1 block w-full text-xs text-[var(--ink-secondary)]"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        ITEM NAME {uploadAutoTag ? "(OPTIONAL W/ AI)" : ""}
                      </label>
                      <input
                        value={uploadName}
                        onChange={(e) => setUploadName(e.target.value)}
                        placeholder={uploadAutoTag ? "Auto-detect or enter name" : "e.g. Mid-Grey Flannels"}
                        required={!uploadAutoTag}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        CATEGORY
                      </label>
                      <select
                        value={uploadCat}
                        onChange={(e) => setUploadCat(e.target.value as GarmentCategory | "auto")}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      >
                        <option value="auto">Auto (AI Detect)</option>
                        <option value="trousers">Trousers</option>
                        <option value="skirt">Skirt</option>
                        <option value="dress_jumpsuit">Dress / Jumpsuit</option>
                        <option value="shirt">Shirt / Blouse</option>
                        <option value="polo_tee">Polo / Tee</option>
                        <option value="knitwear">Knitwear</option>
                        <option value="blazer_suit">Blazer / Suit</option>
                        <option value="outerwear">Outerwear</option>
                        <option value="footwear">Footwear</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        COLOUR FAMILY
                      </label>
                      <select
                        value={uploadColor}
                        onChange={(e) => setUploadColor(e.target.value as ColorFamily | "auto")}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      >
                        <option value="auto">Auto (OKLCH Extract)</option>
                        {[
                          "grey",
                          "charcoal",
                          "navy",
                          "white",
                          "black",
                          "cream_stone",
                          "brown",
                          "tan_camel",
                          "light_blue",
                          "mid_blue",
                          "green",
                          "olive",
                          "burgundy_plum",
                          "pink",
                          "rust_terracotta",
                        ].map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        PRICE (€)
                      </label>
                      <input
                        type="number"
                        value={uploadCost}
                        onChange={(e) => setUploadCost(e.target.value)}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                    <button type="submit" disabled={uploading} className="action-cell action-cell--volt py-2 px-3 text-xs justify-center">
                      {uploading ? "[ENRICHING & SAVING...]" : "SAVE TO CLOSET ->"}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-grid)] text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-[0.6875rem]">
                        <input
                          type="checkbox"
                          checked={uploadRunCutout}
                          onChange={(e) => setUploadRunCutout(e.target.checked)}
                          className="accent-[var(--signal-primary)]"
                        />
                        STUDIO 800×960 CUTOUT SEGMENTATION
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-[0.6875rem]">
                        <input
                          type="checkbox"
                          checked={uploadAutoTag}
                          onChange={(e) => setUploadAutoTag(e.target.checked)}
                          className="accent-[var(--signal-primary)]"
                        />
                        AI VISION AUTO-TAG ({stylePack.toUpperCase()})
                      </label>
                    </div>

                    {uploadOklchProfile && (
                      <div className="flex items-center gap-2 text-[0.625rem] text-[var(--ink-secondary)]">
                        <span>CLIENT OKLCH: {uploadOklchProfile.primaryColor.toUpperCase()}</span>
                        <div className="flex items-center gap-1">
                          {uploadOklchProfile.swatches.slice(0, 3).map((sw, idx) => (
                            <span
                              key={idx}
                              className="w-3 h-3 border border-[var(--border-strong)]"
                              style={{ backgroundColor: sw.hex }}
                              title={sw.hex}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </form>
              </div>
            </section>
          )}

          {/* Filter Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`SEARCH ${garments.length} PIECES BY NAME, BRAND, COLOUR...`}
              className="telemetry-input sm:col-span-2 px-3 py-2 text-xs uppercase"
            />

            <select
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value)}
              className="telemetry-input px-3 py-2 text-xs uppercase"
            >
              <option value="all">ALL CATEGORIES</option>
              <option value="blazer_suit">BLAZERS &amp; WAISTCOAT</option>
              <option value="outerwear">COATS &amp; JACKETS</option>
              <option value="dress_jumpsuit">DRESSES &amp; JUMPSUITS</option>
              <option value="skirt">SKIRTS</option>
              <option value="shirt">SHIRTS &amp; BLOUSES</option>
              <option value="knitwear">SWEATERS &amp; CARDIGANS</option>
              <option value="polo_tee">POLOS &amp; TEES</option>
              <option value="trousers">TROUSERS &amp; DENIM</option>
              <option value="footwear">FOOTWEAR</option>
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="telemetry-input px-3 py-2 text-xs uppercase"
            >
              <option value="all">ALL STATUSES</option>
              <option value="owned">OWNED</option>
              <option value="incoming">INCOMING</option>
              <option value="wishlist">WISHLIST</option>
            </select>
          </div>

          {/* Contiguous Shared 1px Border Garment Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
            {visibleItems.map((g) => (
              <div
                key={g.id}
                className="closet-card-cv bg-[var(--bg-panel)] flex flex-col justify-between min-w-0"
              >
                <div>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      openLightbox({
                        src: showRawPhotos ? g.cardImage : g.cutoutImage,
                        alt: g.name,
                        title: g.name,
                        subtitle: `${(g.brand || g.category.replace("_", " ")).toUpperCase()} · ${g.primaryColor.toUpperCase()}${g.costEur ? ` · €${g.costEur}` : ""} · ${g.totalWears}W`,
                        badge: `SYS.CLOSET // ${g.category.replace("_", " ").toUpperCase()}`,
                        surface: showRawPhotos ? "dark" : "light",
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openLightbox({
                          src: showRawPhotos ? g.cardImage : g.cutoutImage,
                          alt: g.name,
                          title: g.name,
                          subtitle: `${(g.brand || g.category.replace("_", " ")).toUpperCase()} · ${g.primaryColor.toUpperCase()}${g.costEur ? ` · €${g.costEur}` : ""} · ${g.totalWears}W`,
                          badge: `SYS.CLOSET // ${g.category.replace("_", " ").toUpperCase()}`,
                          surface: showRawPhotos ? "dark" : "light",
                        });
                      }
                    }}
                    className={`relative aspect-[4/5] border-b border-[var(--border-grid)] flex items-center justify-center overflow-hidden cursor-zoom-in group ${
                      showRawPhotos ? "bg-[#090A0D]" : "specimen-well border-0 border-b border-[var(--border-grid)] p-2.5"
                    }`}
                  >
                    <img
                      src={showRawPhotos ? g.cardImage : g.cutoutImage}
                      alt={g.name}
                      loading="lazy"
                      decoding="async"
                      className={`max-h-full max-w-full ${
                        showRawPhotos ? "object-cover w-full h-full" : "object-contain cutout-multiply"
                      }`}
                    />
                    <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 bg-[#090A0D]/85 border border-[#3B414F] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] text-[0.5625rem] font-bold uppercase text-[#F2F4F0]">
                      [+]
                    </span>

                    <div className="absolute top-1.5 left-1.5 flex flex-col gap-1">
                      {(isRetagBarOpen || retagScope === "selected" || selectedGarmentIds.size > 0) &&
                        g.status !== "wishlist" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRetagScope("selected");
                              toggleSelectGarment(g.id);
                            }}
                            className={`px-1.5 py-0.5 text-[0.5625rem] font-bold uppercase border ${
                              selectedGarmentIds.has(g.id)
                                ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                                : "bg-[#090A0D]/85 text-[#F2F4F0] border-[#3B414F]"
                            }`}
                          >
                            {selectedGarmentIds.has(g.id) ? "[✓ SELECTED]" : "[SELECT]"}
                          </button>
                        )}
                      {g.status === "incoming" && (
                        <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[#090A0D] text-[#00E5FF] border border-[#090A0D]">
                          INCOMING
                        </span>
                      )}
                      {g.status === "wishlist" && (
                        <span className="vinyl-sticker text-[0.5625rem] px-1.5 py-0.5">
                          WISHLIST
                        </span>
                      )}
                      {g.laundryState !== "clean_ready" && (
                        <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D]">
                          {g.laundryState.replace("_", " ")}
                        </span>
                      )}
                    </div>

                    {/* Square Swatch Strip (Opaque, Zero Blur) */}
                    <div className="absolute bottom-1.5 right-1.5 flex items-center gap-1 bg-[#090A0D]/90 border border-[var(--border-strong)] p-1">
                      {(g.swatches.length ? g.swatches.slice(0, 3) : [{ hex: g.dominantHex }]).map(
                        (sw, i) => (
                          <span
                            key={i}
                            className="w-2.5 h-2.5 border border-[#ECEEE9]/40"
                            style={{ backgroundColor: sw.hex }}
                          />
                        )
                      )}
                    </div>
                  </div>

                  <div className="p-2.5">
                    <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] flex items-center justify-between gap-1 tabular-nums">
                      <span className="truncate">{g.brand || g.category.replace("_", " ")}</span>
                      {g.totalWears > 0 && <span className="shrink-0">{g.totalWears}W</span>}
                    </div>
                    <h3 className="text-xs font-semibold text-[var(--ink-primary)] line-clamp-2 mt-0.5">
                      {g.name}
                    </h3>
                    <p className="text-[0.625rem] uppercase text-[var(--ink-secondary)] truncate mt-0.5 tabular-nums">
                      {g.primaryColor}
                      {g.costEur ? ` · €${g.costEur}` : ""}
                    </p>
                  </div>
                </div>

                <div className="px-2.5 pb-2.5 pt-1 flex items-center justify-between gap-1.5">
                  {g.category === "accessory" ? (
                    <span className="flex-1 py-1.5 border border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-muted)] text-[0.625rem] uppercase text-center">
                      ACCESSORY
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onPinToToday(g.id)}
                      className="action-cell flex-1 py-1.5 px-2 text-[0.625rem] justify-between"
                    >
                      <span>STYLE</span>
                      <span>-&gt;</span>
                    </button>
                  )}

                  {g.status !== "wishlist" && g.category !== "accessory" && (
                    <button
                      type="button"
                      onClick={() =>
                        onQuickLaundry(
                          g.id,
                          g.laundryState === "clean_ready" ? "in_hamper" : "clean_ready"
                        )
                      }
                      title={g.laundryState === "clean_ready" ? "Toss in hamper" : "Mark clean"}
                      className={`border px-2 py-1.5 text-[0.625rem] font-semibold ${
                        g.laundryState === "clean_ready"
                          ? "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-secondary)] hover:border-[var(--signal-orange)] hover:text-[var(--signal-orange)]"
                          : "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                      }`}
                    >
                      {g.laundryState === "clean_ready" ? "[H]" : "[✓]"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {visibleCount < filtered.length && (
            <div ref={loadMoreRef} className="pt-2 flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount(filtered.length)}
                className="action-cell py-2 px-5 text-xs"
              >
                SHOW ALL {filtered.length} PIECES ({filtered.length - visibleCount} MORE) -&gt;
              </button>
            </div>
          )}
        </div>
      );
}

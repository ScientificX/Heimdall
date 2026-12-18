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

export function ClosetSimulatorTab(props: { dragActive: boolean; extractingPhoto: boolean; garments: Garment[]; handleScreenshotFile: (file: File) => Promise<void>; openLightbox: (img: LightboxImage) => void; runSimulation: (target: SimFormState) => Promise<void>; screenshotProfile: ExtractedScreenshotProfile | null; setDragActive: React.Dispatch<React.SetStateAction<boolean>>; setScreenshotProfile: React.Dispatch<React.SetStateAction<ExtractedScreenshotProfile | null>>; setShowCustomBuilder: React.Dispatch<React.SetStateAction<boolean>>; setSimForm: React.Dispatch<React.SetStateAction<SimFormState>>; showCustomBuilder: boolean; simForm: SimFormState; simLoading: boolean; simResult: { candidateName: string; costEur: number; verdict?: "strong_buy" | "selective_buy" | "skip_overlap"; unlocked85Plus: number; unlocked90Plus: number; projectedAnnualWears: number; projectedCostPerWear: number; similarOwned: { id: string; name: string; }[]; topElevatedPartners?: { id: string; name: string; count: number; }[]; topSampleOutfits: ScoredOutfit[]; } | null; simulatorRef: React.RefObject<HTMLDivElement | null>; }) {
  const { dragActive, extractingPhoto, garments, handleScreenshotFile, openLightbox, runSimulation, screenshotProfile, setDragActive, setScreenshotProfile, setShowCustomBuilder, setSimForm, showCustomBuilder, simForm, simLoading, simResult, simulatorRef } = props;
  return (
        <div
          ref={simulatorRef}
          onPaste={(e) => {
            const item = Array.from(e.clipboardData?.items || []).find((i) =>
              i.type.startsWith("image/")
            );
            const f = item?.getAsFile();
            if (f) handleScreenshotFile(f);
          }}
          className="scroll-mt-16 space-y-4"
        >
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">MARGINAL OUTFIT-UNLOCK SIMULATOR</span>
                <span className="dymo-punch tabular-nums">[{garments.length}-PIECE GRAPH]</span>
              </div>

              <div className="p-4 sm:p-5 space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <p className="text-xs text-[var(--ink-secondary)] max-w-2xl">
                    DROP OR PASTE (⌘V) A PRODUCT SCREENSHOT TO EXTRACT OKLCH L/C/H CHROMA AND TEST
                    EXACT 90+ OUTFIT UNLOCKS, PROJECTED CPW &amp; DUPLICATE OVERLAP.
                  </p>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      aria-selected={showCustomBuilder}
                      onClick={() => setShowCustomBuilder((v) => !v)}
                      className="tab-secondary border border-[var(--border-strong)] py-2 px-3 text-xs font-semibold uppercase tracking-[0.08em]"
                    >
                      {showCustomBuilder ? "HIDE SCREENSHOT LAB [-]" : "SCREENSHOT / CUSTOM [+]"}
                    </button>

                    <button
                      type="button"
                      disabled={simLoading}
                      onClick={() => runSimulation(simForm)}
                      className="action-cell action-cell--volt chrome-frame py-2 px-4 text-xs"
                    >
                      {simLoading ? <HeimdallActionBusy label="SIMULATING" tone="volt" /> : "SIMULATE IMPACT ->"}
                    </button>
                  </div>
                </div>

                {/* Benchmark Presets (Layer 3 Ink Inversion) */}
                <div className="flex flex-wrap gap-1.5 min-w-0">
                  {SIM_PRESETS.map((p) => {
                    const active = Boolean(simForm.presetKey && simForm.presetKey === p.presetKey);
                    return (
                      <button
                        key={p.label}
                        type="button"
                        aria-selected={active}
                        onClick={() => {
                          setScreenshotProfile(null);
                          setSimForm(p);
                          runSimulation(p);
                        }}
                        className="tab-secondary px-3 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] uppercase tracking-[0.04em] text-left max-w-full"
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>

                {/* Custom / Screenshot Dropzone */}
                {showCustomBuilder && (
                  <div className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] p-3.5 grid grid-cols-1 lg:grid-cols-12 gap-4">
                    <div className="lg:col-span-4">
                      <label
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDragActive(true);
                        }}
                        onDragLeave={() => setDragActive(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDragActive(false);
                          const f = e.dataTransfer.files?.[0];
                          if (f && f.type.startsWith("image/")) handleScreenshotFile(f);
                        }}
                        className={`chamber-halftone h-full min-h-[175px] p-3.5 flex flex-col items-center justify-center text-center cursor-pointer ${
                          dragActive
                            ? "border-2 border-[var(--ink-primary)] bg-[var(--signal-primary-tint)]"
                            : "hover:border-[var(--ink-primary)]"
                        }`}
                      >
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.currentTarget.value = "";
                            if (f) handleScreenshotFile(f);
                          }}
                        />

                        {screenshotProfile ? (
                          <div className="w-full flex items-center gap-3 text-left">
                            <img
                              src={screenshotProfile.previewDataUrl}
                              alt="Product screenshot preview"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openLightbox({
                                  src: screenshotProfile.previewDataUrl,
                                  alt: "Product screenshot preview",
                                  title: simForm.name || screenshotProfile.primaryColor,
                                  subtitle: `L:${screenshotProfile.oklch.L.toFixed(2)} C:${screenshotProfile.oklch.C.toFixed(3)} H:${Math.round(screenshotProfile.oklch.H)}°`,
                                  badge: "SYS.SIM // OKLCH SPECIMEN",
                                  surface: "dark",
                                });
                              }}
                              className="w-20 h-24 object-contain specimen-well border border-[var(--border-grid)] p-1 shrink-0 cursor-zoom-in"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[0.625rem] uppercase tracking-[0.08em] font-semibold text-[var(--signal-primary-ink)]">
                                  OKLCH EXTRACTED
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    setScreenshotProfile(null);
                                  }}
                                  className="text-xs text-[var(--ink-muted)] hover:text-[var(--signal-crimson)]"
                                >
                                  [X]
                                </button>
                              </div>
                              <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                {screenshotProfile.primaryColor}
                              </div>
                              <div className="text-[0.625rem] text-[var(--ink-secondary)] tabular-nums">
                                L:{screenshotProfile.oklch.L.toFixed(2)} · C:
                                {screenshotProfile.oklch.C.toFixed(3)} · H:
                                {Math.round(screenshotProfile.oklch.H)}°
                              </div>
                              <div className="flex items-center gap-1 pt-1">
                                {screenshotProfile.swatches.map((sw, idx) => (
                                  <span
                                    key={idx}
                                    className="w-4 h-4 border border-[var(--border-strong)]"
                                    style={{ backgroundColor: sw.hex }}
                                    title={sw.hex}
                                  />
                                ))}
                                <span className="text-[0.625rem] text-[var(--signal-primary-ink)] ml-1 uppercase">
                                  TAP TO REPLACE
                                </span>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--signal-primary-ink)] mb-1">
                              {extractingPhoto
                                ? "[EXTRACTING OKLCH SWATCHES...]"
                                : "[+] DROP PRODUCT SCREENSHOT"}
                            </div>
                            <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
                              CLICK TO BROWSE, DRAG IMAGE, OR PRESS{" "}
                              <kbd className="px-1.5 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[0.625rem]">
                                ⌘V
                              </kbd>
                            </p>
                          </>
                        )}
                      </label>
                    </div>

                    <div className="lg:col-span-8 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 items-end">
                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          CANDIDATE NAME
                        </label>
                        <input
                          value={simForm.name}
                          onChange={(e) =>
                            setSimForm({ ...simForm, presetKey: undefined, name: e.target.value })
                          }
                          placeholder="e.g. Spier & Mackay Mid-Grey Flannels"
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        />
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          CATEGORY &amp; WEAVE
                        </label>
                        <select
                          value={`${simForm.category}::${simForm.subcategory}`}
                          onChange={(e) => {
                            const opt =
                              CATEGORY_SUB_OPTIONS.find(
                                (o) => `${o.category}::${o.subcategory}` === e.target.value
                              ) || CATEGORY_SUB_OPTIONS[0];
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              category: opt.category,
                              subcategory: opt.subcategory,
                              formality: opt.formality,
                              warmth: opt.warmth,
                            });
                          }}
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          {CATEGORY_SUB_OPTIONS.map((o) => (
                            <option
                              key={`${o.category}::${o.subcategory}`}
                              value={`${o.category}::${o.subcategory}`}
                            >
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)] flex items-center justify-between">
                          <span>COLOUR FAMILY</span>
                          <span
                            className="inline-block w-3 h-3 border border-[var(--border-strong)]"
                            style={{ backgroundColor: simForm.dominantHex }}
                          />
                        </label>
                        <select
                          value={simForm.colorFamily}
                          onChange={(e) => {
                            const cf = e.target.value as ColorFamily;
                            const def = COLOR_HEX_DEFAULTS[cf];
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              colorFamily: cf,
                              primaryColor: def.label,
                              dominantHex: def.hex,
                              oklch: { L: def.L, C: def.C, H: def.H },
                            });
                          }}
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          {(Object.keys(COLOR_HEX_DEFAULTS) as ColorFamily[]).map((cf) => (
                            <option key={cf} value={cf}>
                              {cf.replace("_", " ")} ({COLOR_HEX_DEFAULTS[cf].label})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          PATTERN SCALE
                        </label>
                        <select
                          value={simForm.pattern}
                          onChange={(e) =>
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              pattern: e.target.value as PatternType,
                            })
                          }
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          <option value="solid">Solid</option>
                          <option value="textured_weave">Textured Weave / Flannel / Twill</option>
                          <option value="micro_houndstooth">Micro-Houndstooth</option>
                          <option value="medium_houndstooth">Medium Houndstooth</option>
                          <option value="fine_stripe">Fine Stripe</option>
                          <option value="pinstripe_chalk">Chalk Pinstripe</option>
                          <option value="check_plaid">Check / Windowpane / Plaid</option>
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          SILHOUETTE / HEM FIT
                        </label>
                        <select
                          value={simForm.fitSilhouette}
                          onChange={(e) =>
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              fitSilhouette: e.target.value as FitSilhouette,
                            })
                          }
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          <option value="boot_friendly_straight_wide">
                            Straight / Wide (20–22cm Boot-Friendly)
                          </option>
                          <option value="regular_tailored">Regular Tailored</option>
                          <option value="slim_tapered">Slim Tapered (Narrow Ankle)</option>
                        </select>
                      </div>

                      <div className="flex items-end gap-2">
                        <div className="flex-1">
                          <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                            PRICE (€)
                          </label>
                          <input
                            type="number"
                            min={10}
                            max={2000}
                            value={simForm.costEur}
                            onChange={(e) =>
                              setSimForm({
                                ...simForm,
                                presetKey: undefined,
                                costEur: Math.max(1, Number(e.target.value) || 0),
                              })
                            }
                            className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={simLoading}
                          onClick={() => runSimulation(simForm)}
                          className="action-cell action-cell--volt py-2 px-3 text-xs shrink-0"
                        >
                          RUN -&gt;
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* High-Contrast Tyvek Verdict & Sample Outfits */}
                {simResult && (
                  <div className="space-y-4 pt-3 border-t border-[var(--border-grid)]">
                    <div className="swiss-grid">
                      <div className="swiss-cell stock-tyvek p-0">
                        <div className="chrome-cap-strip">
                          <span className="dymo-punch">
                            SIMULATION VERDICT // {simResult.candidateName.toUpperCase()}
                          </span>
                          <span
                            className={
                              simResult.verdict === "strong_buy"
                                ? "vinyl-sticker text-[0.625rem]"
                                : "dymo-punch"
                            }
                          >
                            {simResult.verdict === "strong_buy"
                              ? "[STRONG BUY]"
                              : simResult.verdict === "selective_buy"
                                ? "[SELECTIVE PICK]"
                                : "[LOW UNLOCK / OVERLAP]"}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-4 gap-[1px] bg-[#B5B8B0]">
                          <div className="bg-[var(--bg-tyvek)] p-3.5">
                            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[#4A505C]">
                              NEW 90+ SCORE UNLOCKS
                            </div>
                            <div className="font-display text-4xl font-bold text-[#090A0D] tabular-nums mt-1">
                              +{simResult.unlocked90Plus}
                            </div>
                            <div className="text-[0.6875rem] text-[#4A505C] tabular-nums">
                              {simResult.unlocked85Plus} TOTAL 85+ OUTFITS
                            </div>
                          </div>

                          <div className="bg-[var(--bg-tyvek)] p-3.5">
                            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[#4A505C]">
                              PROJECTED COST / WEAR
                            </div>
                            <div className="font-display text-4xl font-bold text-[#090A0D] tabular-nums mt-1">
                              €{simResult.projectedCostPerWear.toFixed(2)}
                            </div>
                            <div className="text-[0.6875rem] text-[#4A505C] tabular-nums">
                              ~{simResult.projectedAnnualWears} WEARS/YR @ €{simResult.costEur}
                            </div>
                          </div>

                          <div className="md:col-span-2 bg-[var(--bg-tyvek)] p-3.5 flex flex-col justify-center">
                            <div className="text-xs font-bold uppercase tracking-[0.06em] text-[#090A0D]">
                              {simResult.similarOwned.length === 0
                                ? "ZERO DUPLICATE OVERLAP // FILLS CLOSET GAP"
                                : `OVERLAP WARNING // ${simResult.similarOwned.length} SIMILAR OWNED`}
                            </div>
                            <p className="text-xs text-[#232730] mt-1">
                              {simResult.similarOwned.length === 0
                                ? `${simResult.candidateName} bridges blazers, coats & shirts without duplicating owned stock.`
                                : `MATCHES: ${simResult.similarOwned.map((s) => s.name).join(", ")}`}
                            </p>
                            {simResult.topElevatedPartners && simResult.topElevatedPartners.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-2">
                                {simResult.topElevatedPartners.slice(0, 3).map((pt) => (
                                  <span
                                    key={pt.id}
                                    className="border border-[#090A0D] px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase text-[#090A0D]"
                                  >
                                    {pt.name} (+{pt.count})
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {simResult.topSampleOutfits.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[0.6875rem] uppercase tracking-[0.08em] font-semibold text-[var(--ink-secondary)]">
                          TOP NEWLY UNLOCKED 90+ OUTFITS WITH {simResult.candidateName.toUpperCase()}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {simResult.topSampleOutfits.map((so) => {
                            const stack = [
                              so.slots.outerwear,
                              so.slots.blazer,
                              so.slots.midLayer,
                              so.slots.baseTop,
                              so.slots.trousers,
                              so.slots.footwear,
                            ].filter(Boolean) as Garment[];
                            return (
                              <div
                                key={so.signatureHash}
                                className="bg-[var(--bg-recessed)] p-3 flex flex-col justify-between gap-2.5"
                              >
                                <div>
                                  <div className="flex items-center justify-between gap-1 mb-2 border-b border-[var(--border-grid)] pb-1.5">
                                    <span className="vinyl-sticker text-[0.625rem] tabular-nums">
                                      {so.totalScore}/99
                                    </span>
                                    <span className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                                      {MODE_SHORT[so.dayMode]}
                                    </span>
                                  </div>

                                  <div className="stock-tyvek grid grid-cols-2 grid-rows-2 aspect-square gap-1.5 specimen-well border border-[var(--border-perf)] p-2 items-center">
                                    {stack.slice(0, 4).map((piece) => {
                                      const pieceSrc = piece.cutoutImage || piece.cardImage;
                                      return (
                                        <img
                                          key={piece.id}
                                          src={pieceSrc}
                                          alt={piece.name}
                                          onClick={() =>
                                            openLightbox({
                                              src: pieceSrc,
                                              alt: piece.name,
                                              title: piece.name,
                                              subtitle: `SIMULATED SCORE ${so.totalScore}/99 · ${MODE_SHORT[so.dayMode]}`,
                                              badge: "SYS.SIM // UNLOCK PREVIEW",
                                              surface: "light",
                                            })
                                          }
                                          className="h-14 w-auto mx-auto object-contain cursor-zoom-in cutout-multiply"
                                        />
                                      );
                                    })}
                                  </div>

                                  <div className="mt-2 space-y-0.5 text-[0.6875rem] text-[var(--ink-secondary)]">
                                    {stack.map((piece) => (
                                      <div
                                        key={piece.id}
                                        className={`truncate ${
                                          piece.id === "sim_candidate"
                                            ? "text-[var(--ink-primary)] font-semibold"
                                            : ""
                                        }`}
                                      >
                                        {piece.id === "sim_candidate" ? "[*] " : "// "}
                                        {piece.name}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
      );
}

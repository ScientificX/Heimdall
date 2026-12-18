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

export function ClosetAnalyticsTab(props: { analytics: ClosetAnalyticsReport | null; analyticsLoading: boolean; analyticsTab: "orphans" | "cpw" | "workhorses"; fetchAnalytics: () => Promise<void>; filteredOrphans: OrphanDiagnosisItem[]; garments: Garment[]; onPinToToday: (id: string) => void; onUpdateGarmentPrice: (id: string, costEur: number) => Promise<void>; openLightbox: (img: LightboxImage) => void; orphanFilter: "gap_bottleneck" | "fit_friction" | "seasonal_casual" | "all"; priceEditId: string; priceEditVal: string; savingPrice: boolean; setAnalyticsTab: (tab: "orphans" | "cpw" | "workhorses") => void; setOrphanFilter: React.Dispatch<React.SetStateAction<"gap_bottleneck" | "fit_friction" | "seasonal_casual" | "all">>; setPriceEditId: React.Dispatch<React.SetStateAction<string>>; setPriceEditVal: React.Dispatch<React.SetStateAction<string>>; setSavingPrice: React.Dispatch<React.SetStateAction<boolean>>; triggerPresetSimulation: (presetKey: string) => void; }) {
  const { analytics, analyticsLoading, analyticsTab, fetchAnalytics, filteredOrphans, garments, onPinToToday, onUpdateGarmentPrice, openLightbox, orphanFilter, priceEditId, priceEditVal, savingPrice, setAnalyticsTab, setOrphanFilter, setPriceEditId, setPriceEditVal, setSavingPrice, triggerPresetSimulation } = props;
  return (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">UTILIZATION, CPW &amp; ORPHAN TELEMETRY</span>
              <span className="dymo-punch">[ANALYTICS]</span>
            </div>
            <div
              role="tablist"
              aria-label="Analytics sub-tabs"
              className="px-4 py-2.5 border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] flex flex-wrap items-center gap-1.5"
            >
              {[
                {
                  id: "orphans" as const,
                  label: `ORPHANS (${analytics?.summary.orphanOrConstrainedCount ?? "..."})`,
                },
                {
                  id: "cpw" as const,
                  label: `CPW (${analytics?.summary.pricedItemsCount ?? "..."})`,
                },
                { id: "workhorses" as const, label: "90+ MVPS" },
              ].map((tb) => (
                <button
                  key={tb.id}
                  type="button"
                  role="tab"
                  aria-selected={analyticsTab === tb.id}
                  onClick={() => setAnalyticsTab(tb.id)}
                  className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em] border border-[var(--border-strong)]"
                >
                  {tb.label}
                </button>
              ))}
            </div>

            <div className="p-4 sm:p-5 space-y-4">
              {analyticsLoading && !analytics ? (
                <HeimdallModuleLoader
                  compact
                  label="COMPUTING UTILIZATION GRAPH"
                  detail="ANALYZING ORPHANS, CPW & 90+ WORKHORSES"
                />
              ) : (
                analytics && (
                  <>
                    {/* High-Contrast Tyvek Summary KPIs */}
                    <div className="swiss-grid border border-[var(--border-strong)]">
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[#B5B8B0]">
                        <div className="stock-tyvek p-3.5">
                          <div className="flex items-baseline justify-between gap-1">
                            <span className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                              {analytics.summary.utilizationPct}%
                            </span>
                            <span className="text-[0.6875rem] font-semibold uppercase tabular-nums">
                              {analytics.summary.wornAtLeastOnce}/
                              {analytics.summary.totalActiveWearable} WORN
                            </span>
                          </div>
                          <div className="mt-2 h-1.5 bg-[#D0D4CC] border border-[#090A0D]">
                            <div
                              className="h-full bg-[#090A0D]"
                              style={{ width: `${Math.max(4, analytics.summary.utilizationPct)}%` }}
                            />
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1.5 tabular-nums">
                            UTILIZATION ({analytics.summary.totalLoggedWears} LOGGED WEARS)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                            {analytics.summary.workhorse90Count}
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            90+ SCORE WORKHORSES (6+ TOP LOOKS EACH)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="flex items-baseline justify-between gap-1">
                            <span className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                              €{analytics.summary.avgProjectedCpwEur.toFixed(2)}
                            </span>
                            <span className="text-[0.6875rem] font-semibold text-[#4A505C] tabular-nums">
                              €{Math.round(analytics.summary.trackedInvestmentEur)}
                            </span>
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            AVG CPW ({analytics.summary.pricedItemsCount} PRICED ITEMS)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                            {analytics.summary.orphanOrConstrainedCount}
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            CONSTRAINED / LOW-ROTATION PIECES
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* SUB-TAB A: Orphans */}
                    {analyticsTab === "orphans" && (
                      <div className="space-y-3.5">
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {analytics.gapOpportunities.map((gap) => (
                            <div
                              key={gap.presetKey}
                              className="p-3 bg-[var(--bg-recessed)] flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="text-[0.625rem] uppercase tracking-[0.08em] font-semibold text-[var(--ink-secondary)]">
                                  TOP GAP MULTIPLIER
                                </div>
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate mt-0.5">
                                  {gap.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5 tabular-nums">
                                  UNLOCKS <strong>+{gap.totalNew90Outfits}</strong> 90+ ·{" "}
                                  <strong>{gap.rescuedGarmentsCount}</strong> PIECES
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => triggerPresetSimulation(gap.presetKey)}
                                className="action-cell action-cell--volt chrome-frame py-1.5 px-2.5 text-[0.625rem] shrink-0"
                              >
                                SIM -&gt;
                              </button>
                            </div>
                          ))}
                        </div>

                        <div className="flex flex-wrap gap-1.5 min-w-0">
                          {(
                            [
                              ["all", `ALL (${analytics.orphanDiagnostics.length})`],
                              [
                                "gap_bottleneck",
                                `TROUSER GAPS (${analytics.orphanDiagnostics.filter((x) => x.severity === "gap_bottleneck").length})`,
                              ],
                              [
                                "fit_friction",
                                `FIT & IRON (${analytics.orphanDiagnostics.filter((x) => x.severity === "fit_friction").length})`,
                              ],
                              [
                                "seasonal_casual",
                                `WEEKEND / SUMMER (${analytics.orphanDiagnostics.filter((x) => x.severity === "seasonal_casual").length})`,
                              ],
                            ] as const
                          ).map(([key, lbl]) => (
                            <button
                              key={key}
                              type="button"
                              aria-selected={orphanFilter === key}
                              onClick={() => setOrphanFilter(key)}
                              className="tab-secondary px-3 py-1 border border-[var(--border-strong)] text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap"
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] max-h-[540px] overflow-y-auto">
                          {filteredOrphans.map((item: OrphanDiagnosisItem) => (
                            <div
                              key={item.id}
                              className="bg-[var(--bg-recessed)] p-3 flex flex-col justify-between gap-2.5"
                            >
                              <div className="flex items-start gap-2.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    openLightbox({
                                      src: item.cutoutImage,
                                      alt: item.name,
                                      title: item.name,
                                      subtitle: `${item.reasonBadge} · ${item.totalWears}W · ${item.unlocked90Count} AT 90+`,
                                      badge: "SYS.ORPHAN // SPECIMEN",
                                      surface: "light",
                                    })
                                  }
                                  className="w-12 h-14 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                                >
                                  <img
                                    src={item.cutoutImage}
                                    alt={item.name}
                                    loading="lazy"
                                    decoding="async"
                                    className="max-h-full max-w-full object-contain cutout-multiply"
                                  />
                                </button>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span
                                      className={`px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase border ${
                                        item.severity === "gap_bottleneck"
                                          ? "border-[var(--signal-orange)] text-[var(--signal-orange)] bg-[var(--signal-orange-tint)]"
                                          : item.severity === "fit_friction"
                                            ? "border-[var(--signal-cyan)] text-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)]"
                                            : "border-[var(--border-strong)] text-[var(--ink-secondary)]"
                                      }`}
                                    >
                                      {item.reasonBadge}
                                    </span>
                                    <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                                      {item.totalWears}W · {item.unlocked90Count} 90+
                                    </span>
                                  </div>
                                  <div className="text-xs font-semibold text-[var(--ink-primary)] truncate mt-1">
                                    {item.name}
                                  </div>
                                  <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1 leading-snug">
                                    {item.explanation}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border-grid)]">
                                <button
                                  type="button"
                                  onClick={() => onPinToToday(item.id)}
                                  className="action-cell py-1 px-2.5 text-[0.625rem]"
                                >
                                  STYLE TODAY -&gt;
                                </button>

                                {item.rescueSuggestion && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      triggerPresetSimulation(item.rescueSuggestion!.presetKey)
                                    }
                                    className="action-cell action-cell--volt chrome-frame py-1 px-2.5 text-[0.625rem]"
                                  >
                                    FIX (+{item.rescueSuggestion.extra90Outfits}) -&gt;
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* SUB-TAB B: CPW Tracker */}
                    {analyticsTab === "cpw" && (
                      <div className="space-y-3.5">
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (!priceEditId) return;
                            setSavingPrice(true);
                            try {
                              await onUpdateGarmentPrice(
                                priceEditId,
                                Math.max(1, Number(priceEditVal) || 0)
                              );
                              await fetchAnalytics();
                            } finally {
                              setSavingPrice(false);
                            }
                          }}
                          className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 flex flex-col sm:flex-row sm:items-center gap-2"
                        >
                          <span className="text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-primary)] font-semibold shrink-0">
                            TAG PRICE (€):
                          </span>
                          <select
                            value={priceEditId}
                            onChange={(e) => {
                              const gid = e.target.value;
                              setPriceEditId(gid);
                              const existing = garments.find((x) => x.id === gid);
                              if (existing?.costEur) setPriceEditVal(String(existing.costEur));
                            }}
                            className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                          >
                            <option value="">SELECT GARMENT...</option>
                            {garments
                              .filter((g) => g.status !== "wishlist" && g.category !== "accessory")
                              .map((g) => (
                                <option key={g.id} value={g.id}>
                                  {g.name} {g.costEur ? `(€${g.costEur})` : "(UNPRICED)"}
                                </option>
                              ))}
                          </select>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={1}
                              max={5000}
                              value={priceEditVal}
                              onChange={(e) => setPriceEditVal(e.target.value)}
                              className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums"
                              placeholder="€"
                            />
                            <button
                              type="submit"
                              disabled={!priceEditId || savingPrice}
                              className="action-cell action-cell--volt py-1.5 px-3 text-xs disabled:opacity-40"
                            >
                              {savingPrice ? <HeimdallActionBusy label="SAVING" tone="volt" /> : "SAVE €"}
                            </button>
                          </div>
                        </form>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {analytics.cpwMetrics.map((m) => (
                            <div
                              key={m.id}
                              className="bg-[var(--bg-recessed)] p-3 flex items-center gap-3"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  openLightbox({
                                    src: m.cutoutImage,
                                    alt: m.name,
                                    title: m.name,
                                    subtitle: `€${m.costEur} · ${m.totalWears}X WEARS`,
                                    badge: "SYS.CPW // SPECIMEN",
                                    surface: "light",
                                  })
                                }
                                className="w-11 h-13 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                              >
                                <img
                                  src={m.cutoutImage}
                                  alt={m.name}
                                  loading="lazy"
                                  decoding="async"
                                  className="max-h-full max-w-full object-contain cutout-multiply"
                                />
                              </button>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                  {m.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5 tabular-nums">
                                  €{m.costEur} · {m.totalWears}X
                                </div>
                                <div className="mt-1 text-xs font-semibold tabular-nums">
                                  {m.realizedCpwEur !== null ? (
                                    <span className="text-[var(--ink-primary)]">
                                      REALIZED €{m.realizedCpwEur.toFixed(2)}/W
                                    </span>
                                  ) : (
                                    <span className="text-[var(--signal-cyan)]">
                                      PROJ €{m.projectedCpwEur.toFixed(2)}/W
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* SUB-TAB C: 90+ MVPs */}
                    {analyticsTab === "workhorses" && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                        {analytics.topWorkhorses.map((w, idx) => (
                          <div
                            key={w.id}
                            className="bg-[var(--bg-recessed)] p-3 flex items-center justify-between gap-2.5"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <button
                                type="button"
                                onClick={() =>
                                  openLightbox({
                                    src: w.cutoutImage,
                                    alt: w.name,
                                    title: w.name,
                                    subtitle: `#${idx + 1} MVP · PEAK ${w.peakScore}/99 · ${w.totalWears}X WEARS`,
                                    badge: "SYS.MVP // SPECIMEN",
                                    surface: "light",
                                  })
                                }
                                className="w-12 h-14 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                              >
                                <img
                                  src={w.cutoutImage}
                                  alt={w.name}
                                  className="max-h-full max-w-full object-contain cutout-multiply"
                                />
                              </button>
                              <div className="min-w-0">
                                <span className="text-[0.625rem] uppercase font-semibold text-[var(--ink-secondary)] tabular-nums">
                                  #{idx + 1} MVP · PEAK {w.peakScore}/99
                                </span>
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                  {w.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5 tabular-nums">
                                  {w.unlocked90Count} AT 90+ · {w.unlocked85Count} AT 85+ ·{" "}
                                  {w.totalWears}X
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => onPinToToday(w.id)}
                              className="action-cell py-1.5 px-2.5 text-[0.6875rem] shrink-0"
                            >
                              STYLE
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )
              )}
            </div>
          </div>
        </section>
      );
}

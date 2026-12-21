"use client";

import React, { useState } from "react";
import { MobileOutfitDossierSheet } from "@/components/mobile/MobileOutfitDossierSheet";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import {
  MOBILE_PLAN_PACKING_UNIT,
  resolveFoldDisposition,
} from "@/shared/foldability";
import { appendMediaVersion } from "@/shared/media-url";
import { buildOutfitEditorialHeadline, extractOutfitPieces } from "@/shared/sub-vibes";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import type {
  DailyForecastSummary,
  DayMode,
  ScoredOutfit,
  TripCapsulePlan,
  TripDayRequest,
} from "@/types";

const MODE_LABELS: Record<DayMode, string> = {
  office_smart: "OFFICE SMART",
  zero_iron_rush: "ZERO-IRON",
  sharp_tailoring: "TAILORING",
  casual_weekend: "WEEKEND",
  evening_drinks: "EVENING",
};

const DEFAULT_TRIP_DAYS: TripDayRequest[] = [
  { dayLabel: "DAY 01 // ARRIVAL", mode: "office_smart", tempC: 11, rainRisk: false },
  { dayLabel: "DAY 02 // MEETINGS", mode: "sharp_tailoring", tempC: 9, rainRisk: true },
  { dayLabel: "DAY 03 // RETURN", mode: "evening_drinks", tempC: 10, rainRisk: false },
];

const PACKING_FOLD = resolveFoldDisposition("mobile.plan.trip", MOBILE_PLAN_PACKING_UNIT);

/**
 * HD-047 — Mobile `PLAN` View (`<768px`, `tab === "week"`).
 *
 * Replaces `82vw` horizontal full-height cards with a scannable 5-Day Vertical
 * Dispatch Agenda (all 5 days visible on one screen; tap any row to open its
 * `MobileOutfitDossierSheet`) plus a compact Trip Capsule solver.
 */
export function MobilePlanView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { openLightbox } = useImageLightbox();
  const { state, actions } = ctx;
  const config = state.config;
  const isAdmin = state.currentUser?.role === "admin";
  const antigravityBridge = state.antigravityBridge || { connected: false };
  const canDirectRender =
    config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected);
  const bakeQueueHashes = (state.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state.activeBakingHashes || [];
  const studioCutoutDefault = config.features.studioCutoutView;

  const [subTab, setSubTab] = useState<"week" | "trip">("week");
  const [selectedLook, setSelectedLook] = useState<{
    outfit: ScoredOutfit;
    prefix: string;
    rank: number;
  } | null>(null);

  const [tripDays, setTripDays] = useState<TripDayRequest[]>(DEFAULT_TRIP_DAYS);
  const [tripPlan, setTripPlan] = useState<TripCapsulePlan | null>(null);
  const [loadingTrip, setLoadingTrip] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);

  async function solveTrip() {
    setLoadingTrip(true);
    setTripError(null);
    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pack_trip", days: tripDays }),
      });
      const data = await res.json();
      if (!res.ok || !data?.plan) {
        setTripError(data?.error || "FAILED TO SOLVE TRIP CAPSULE");
      } else {
        setTripPlan(data.plan);
      }
    } catch {
      setTripError("NETWORK ERROR SOLVING TRIP CAPSULE");
    } finally {
      setLoadingTrip(false);
    }
  }

  function addTripDay() {
    const nextIdx = tripDays.length + 1;
    setTripDays((prev) => [
      ...prev,
      {
        dayLabel: `DAY ${String(nextIdx).padStart(2, "0")} // WORKDAY`,
        mode: "office_smart",
        tempC: 10,
        rainRisk: false,
      },
    ]);
  }

  function removeTripDay(idx: number) {
    if (tripDays.length <= 2) return;
    setTripDays((prev) => prev.filter((_, i) => i !== idx));
  }

  function updateTripDay(idx: number, patch: Partial<TripDayRequest>) {
    setTripDays((prev) => prev.map((d, i) => (i === idx ? { ...d, ...patch } : d)));
  }

  function resolveLiveOutfit(raw: ScoredOutfit | null): ScoredOutfit | null {
    if (!raw) return null;
    return (
      state.todayOutfits?.find((o) => o.signatureHash === raw.signatureHash) ??
      state.weekPlan.find((d) => d.outfit?.signatureHash === raw.signatureHash)?.outfit ??
      raw
    );
  }

  function renderAgendaRow(params: {
    key: string;
    code: string;
    subDate: string;
    tempC: number;
    rainRisk: boolean;
    mode: DayMode;
    outfit: ScoredOutfit | null;
    highlightFirst: boolean;
    rank: number;
  }) {
    const { key, code, subDate, tempC, rainRisk, mode, outfit, highlightFirst, rank } = params;
    const lbSrc = outfit ? appendMediaVersion(outfit.lookbookImage, outfit.lookbookVersion) : null;
    const pieces = outfit ? extractOutfitPieces(outfit) : [];
    const heroPiece = pieces[0]?.item;
    const heroSrc = heroPiece
      ? studioCutoutDefault
        ? heroPiece.cutoutImage
        : heroPiece.cardImage
      : null;
    const headline = outfit ? buildOutfitEditorialHeadline(outfit) : "No clean match";

    const content = (
      <>
        <div
          className={`w-[72px] shrink-0 p-2 border-r border-[var(--border-grid)] flex flex-col justify-between text-left ${
            highlightFirst
              ? "bg-[#090A0D] text-[#F2F4F0]"
              : "bg-[var(--bg-recessed)] text-[var(--ink-primary)]"
          }`}
        >
          <div>
            <div
              className={`text-[0.6875rem] font-bold uppercase leading-tight ${
                highlightFirst ? "text-[#C8FF00]" : ""
              }`}
            >
              {code}
            </div>
            <div className="text-[0.6875rem] opacity-75 tabular-nums mt-0.5">{subDate}</div>
          </div>
          <div
            className={`text-[0.6875rem] font-bold tabular-nums mt-2 ${
              rainRisk
                ? highlightFirst
                  ? "text-[#00E5FF]"
                  : "text-[var(--signal-cyan)]"
                : ""
            }`}
          >
            {Math.round(tempC)}° {rainRisk ? "RAIN" : "DRY"}
          </div>
        </div>

        <div
          className={`w-[54px] shrink-0 border-r border-[var(--border-grid)] grid place-items-center overflow-hidden ${
            lbSrc ? "bg-[#090A0D]" : "bg-[var(--bg-tyvek)] p-1"
          }`}
        >
          {lbSrc ? (
            <img
              src={lbSrc}
              alt={headline}
              loading="lazy"
              decoding="async"
              className="w-full h-full object-cover object-top"
            />
          ) : heroSrc ? (
            <img
              src={heroSrc}
              alt={headline}
              loading="lazy"
              decoding="async"
              className={`max-h-14 w-auto object-contain ${
                studioCutoutDefault ? "cutout-multiply" : ""
              }`}
            />
          ) : (
            <span className="text-[0.6875rem] text-[#4A505C] font-bold">--</span>
          )}
        </div>

        <div className="flex-1 min-w-0 p-2 flex flex-col justify-between text-left bg-[var(--bg-panel)]">
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--ink-secondary)] truncate">
              {MODE_LABELS[mode] ?? mode}
            </span>
            {outfit ? (
              <span
                className={
                  highlightFirst
                    ? "vinyl-sticker text-[0.625rem] tabular-nums"
                    : "px-1.5 py-0.5 border border-[var(--border-strong)] text-[0.6875rem] font-bold tabular-nums"
                }
              >
                {outfit.totalScore}%
              </span>
            ) : (
              <span className="text-[0.6875rem] text-[var(--ink-muted)] uppercase">NO FIT</span>
            )}
          </div>

          <div className="font-editorial text-base leading-tight text-[var(--ink-primary)] truncate my-0.5">
            {headline}
          </div>

          <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]">
            <span className="inline-flex items-center gap-1">
              {pieces.map(({ item }) => (
                <span
                  key={item.id}
                  aria-hidden="true"
                  className="inline-block w-2 h-2 border border-[#090A0D]"
                  style={{ backgroundColor: item.dominantHex }}
                />
              ))}
            </span>
            {outfit && (
              <span className="font-bold text-[var(--ink-primary)] shrink-0">
                {lbSrc ? "1:1 · DOSSIER ->" : "SPEC · DOSSIER ->"}
              </span>
            )}
          </div>
        </div>
      </>
    );

    if (!outfit) {
      return (
        <div key={key} className="flex items-stretch min-h-[88px] bg-[var(--bg-panel)]">
          {content}
        </div>
      );
    }

    return (
      <button
        key={key}
        type="button"
        onClick={() => setSelectedLook({ outfit, prefix: code, rank })}
        className="w-full flex items-stretch min-h-[90px] bg-[var(--bg-panel)] hover:bg-[var(--bg-recessed)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)]"
      >
        {content}
      </button>
    );
  }

  return (
    <div className="space-y-2.5">
      <div
        role="tablist"
        aria-label="Planner mode"
        className="grid grid-cols-2 gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "week"}
          onClick={() => setSubTab("week")}
          className="tab-secondary tap min-h-[44px] px-3 text-[0.6875rem] font-bold uppercase tracking-[0.06em]"
        >
          [01] 5-DAY HORIZON
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "trip"}
          onClick={() => setSubTab("trip")}
          className="tab-secondary tap min-h-[44px] px-3 text-[0.6875rem] font-bold uppercase tracking-[0.06em]"
        >
          [02] TRIP CAPSULE
        </button>
      </div>

      {subTab === "week" ? (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] px-0.5">
            <span>ANTI-REPEAT ROTATION</span>
            <span>TAP DAY -&gt; DOSSIER</span>
          </div>

          <div className="swiss-grid border border-[var(--border-strong)]">
            {state.weekPlan.map(
              (
                entry: {
                  day: DailyForecastSummary;
                  mode: DayMode;
                  outfit: ScoredOutfit | null;
                },
                idx: number
              ) =>
                renderAgendaRow({
                  key: entry.day.date,
                  code: `D${String(idx + 1).padStart(2, "0")} · ${entry.day.dayName
                    .slice(0, 3)
                    .toUpperCase()}`,
                  subDate: entry.day.date.slice(5),
                  tempC: entry.day.effectiveTempC,
                  rainRisk: entry.day.commuteRainRisk,
                  mode: entry.mode,
                  outfit: entry.outfit,
                  highlightFirst: idx === 0,
                  rank: idx + 1,
                })
            )}
          </div>
        </section>
      ) : (
        <section className="space-y-2.5">
          <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">SYS.TRIP // ITINERARY ({tripDays.length} DAYS)</span>
              <button
                type="button"
                onClick={addTripDay}
                className="dymo-punch tap-dense border border-[#090A0D]"
              >
                + ADD DAY
              </button>
            </div>

            <div className="divide-y divide-[var(--border-grid)]">
              {tripDays.map((td, idx) => (
                <div key={idx} className="p-2.5 space-y-2 bg-[var(--bg-panel)]">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={td.dayLabel}
                      aria-label={`Trip day ${idx + 1} label`}
                      onChange={(e) => updateTripDay(idx, { dayLabel: e.target.value })}
                      className="telemetry-input flex-1 min-w-0 px-2.5 py-1.5"
                    />
                    {tripDays.length > 2 && (
                      <button
                        type="button"
                        aria-label={`Remove trip day ${idx + 1}`}
                        onClick={() => removeTripDay(idx)}
                        className="action-cell action-cell--crimson tap-dense px-2.5"
                      >
                        [X]
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-[minmax(0,1fr)_76px_auto] gap-1.5">
                    <select
                      value={td.mode}
                      aria-label={`Trip day ${idx + 1} occasion`}
                      onChange={(e) => updateTripDay(idx, { mode: e.target.value as DayMode })}
                      className="telemetry-input px-2 py-1.5 min-w-0"
                    >
                      <option value="office_smart">Office Smart</option>
                      <option value="zero_iron_rush">Zero-Iron Rush</option>
                      <option value="sharp_tailoring">Sharp Tailoring</option>
                      <option value="casual_weekend">Casual Weekend</option>
                      <option value="evening_drinks">Evening &amp; Drinks</option>
                    </select>

                    <input
                      type="number"
                      min={-10}
                      max={38}
                      aria-label={`Trip day ${idx + 1} temperature in Celsius`}
                      value={td.tempC}
                      onChange={(e) =>
                        updateTripDay(idx, { tempC: Number(e.target.value) || 0 })
                      }
                      className="telemetry-input px-2 py-1.5 text-center tabular-nums"
                    />

                    <button
                      type="button"
                      aria-pressed={td.rainRisk}
                      onClick={() => updateTripDay(idx, { rainRisk: !td.rainRisk })}
                      className={`tap-dense px-2.5 border text-[0.6875rem] font-bold uppercase whitespace-nowrap ${
                        td.rainRisk
                          ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[#090A0D]"
                          : "bg-[var(--bg-recessed)] border-[var(--border-strong)] text-[var(--ink-primary)]"
                      }`}
                    >
                      {td.rainRisk ? "RAIN" : "DRY"}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="p-2.5 border-t border-[var(--border-grid)] bg-[var(--bg-recessed)]">
              <button
                type="button"
                disabled={loadingTrip}
                onClick={() => void solveTrip()}
                className="w-full tap action-cell action-cell--volt justify-center font-bold"
              >
                {loadingTrip ? (
                  <HeimdallActionBusy label="PACKING CAPSULE" tone="volt" />
                ) : (
                  `SOLVE ${tripDays.length}-DAY CAPSULE ->`
                )}
              </button>
            </div>
          </div>

          {tripError && (
            <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-2.5 text-[0.6875rem] font-semibold uppercase text-[var(--signal-crimson)]">
              ERR // {tripError}
            </div>
          )}

          {tripPlan && (
            <div className="space-y-2.5">
              {PACKING_FOLD.presence === "present" && (
                <FoldRegion
                  unitId={MOBILE_PLAN_PACKING_UNIT}
                  label="Trip capsule packing manifest"
                  defaultOpen={PACKING_FOLD.defaultOpen}
                  className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
                  title={
                    <span className="tabular-nums">
                      PACKING MANIFEST // {tripPlan.totalItemsCount} PCS -&gt;{" "}
                      {tripPlan.dailyOutfits.length} DAYS ({tripPlan.reuseEfficiency.toFixed(1)}X)
                    </span>
                  }
                  bodyClassName="stock-tyvek px-2.5 py-1.5 border-t border-[var(--border-grid)]"
                >
                  {tripPlan.capsuleItems.map((g) => {
                    const src = studioCutoutDefault ? g.cutoutImage : g.cardImage;
                    return (
                      <div key={g.id} className="garment-row">
                        <div className="flex items-center gap-2 min-w-0">
                          <button
                            type="button"
                            onClick={() =>
                              openLightbox({
                                src,
                                alt: g.name,
                                title: g.name,
                                subtitle: `${g.category.toUpperCase()} · ${g.primaryColor}`,
                                badge: "SYS.TRIP // PACKING LIST",
                                surface: studioCutoutDefault ? "light" : "dark",
                              })
                            }
                            className="cutout-thumb"
                          >
                            <img
                              src={src}
                              alt={g.name}
                              loading="lazy"
                              decoding="async"
                              className={studioCutoutDefault ? "cutout-multiply" : ""}
                            />
                          </button>
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-[#090A0D] truncate">
                              {g.name}
                            </div>
                            <div className="text-[0.6875rem] text-[#4A505C] uppercase">
                              {g.category.replace(/_/g, " ")} · {g.primaryColor}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </FoldRegion>
              )}

              <div className="swiss-grid border border-[var(--border-strong)]">
                {tripPlan.dailyOutfits.map((d, idx) =>
                  renderAgendaRow({
                    key: `${d.day.dayLabel}-${idx}`,
                    code: `T${String(idx + 1).padStart(2, "0")}`,
                    subDate: d.day.dayLabel.slice(0, 8),
                    tempC: d.day.tempC,
                    rainRisk: d.day.rainRisk,
                    mode: d.day.mode,
                    outfit: resolveLiveOutfit(d.outfit),
                    highlightFirst: idx === 0,
                    rank: idx + 1,
                  })
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {(() => {
        if (!selectedLook) return null;
        const resolvedOutfit = resolveLiveOutfit(selectedLook.outfit) ?? selectedLook.outfit;
        return (
          <MobileOutfitDossierSheet
            open={Boolean(selectedLook)}
            onClose={() => setSelectedLook(null)}
            outfit={resolvedOutfit}
            rank={selectedLook.rank}
            headerPrefix={selectedLook.prefix}
            showStagePeekHint={false}
            studioCutoutDefault={studioCutoutDefault}
            liveGenEnabled={config.features.liveLookbookGeneration}
            canDirectRender={canDirectRender}
            isQueuedForBake={bakeQueueHashes.includes(resolvedOutfit.signatureHash)}
            isBakingInAntigravity={activeBakingHashes.includes(resolvedOutfit.signatureHash)}
            onWearOutfit={actions.handleWearOutfit}
            onFeedback={actions.handleFeedback}
            onArchiveOutfit={actions.handleArchiveOutfit}
            onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
            onDirectRender={actions.handleGenerateLiveLookbook}
            onRegenerateOutfit={actions.handleRegenerateOutfit}
            onDeleteLookbook={actions.handleDeleteLookbook}
            onQueueForBake={actions.handleQueueForBake}
          />
        );
      })()}
    </div>
  );
}

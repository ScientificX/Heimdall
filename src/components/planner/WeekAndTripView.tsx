"use client";

import { useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { appendMediaVersion, getDegradedBadgeInfo } from "@/shared/media-url";
import type {
  DailyForecastSummary,
  DayMode,
  Garment,
  ScoredOutfit,
  TripCapsulePlan,
  TripDayRequest,
} from "@/types";

interface WeekAndTripViewProps {
  weekPlan: {
    day: DailyForecastSummary;
    mode: DayMode;
    outfit: ScoredOutfit | null;
  }[];
  studioCutoutDefault: boolean;
  liveGenEnabled?: boolean;
  canDirectRender?: boolean;
  bakeQueueHashes?: string[];
  activeBakingHashes?: string[];
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

const MODE_LABELS: Record<DayMode, string> = {
  office_smart: "SMART OFFICE",
  zero_iron_rush: "ZERO-IRON RUSH",
  sharp_tailoring: "SHARP TAILORING",
  casual_weekend: "CASUAL WEEKEND",
  evening_drinks: "EVENING DRINKS",
};

const DEFAULT_TRIP_DAYS: TripDayRequest[] = [
  { dayLabel: "DAY 01 // ARRIVAL & CLIENT", mode: "office_smart", tempC: 11, rainRisk: false },
  { dayLabel: "DAY 02 // BOARDROOM", mode: "sharp_tailoring", tempC: 9, rainRisk: true },
  { dayLabel: "DAY 03 // EVENING & TRAVEL", mode: "evening_drinks", tempC: 10, rainRisk: false },
];

export function WeekAndTripView({
  weekPlan,
  studioCutoutDefault,
  liveGenEnabled = false,
  canDirectRender = false,
  bakeQueueHashes = [],
  activeBakingHashes = [],
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
}: WeekAndTripViewProps) {
  const { openLightbox } = useImageLightbox();
  const [subTab, setSubTab] = useState<"week" | "trip">("week");
  const [tripDays, setTripDays] = useState<TripDayRequest[]>(DEFAULT_TRIP_DAYS);
  const [tripPlan, setTripPlan] = useState<TripCapsulePlan | null>(null);
  const [loadingTrip, setLoadingTrip] = useState(false);
  const [tripError, setTripError] = useState<string | null>(null);
  const [archivingHash, setArchivingHash] = useState<string | null>(null);
  const [regenHash, setRegenHash] = useState<string | null>(null);
  const [deletingHash, setDeletingHash] = useState<string | null>(null);
  const [confirmDeleteHash, setConfirmDeleteHash] = useState<string | null>(null);

  async function handleRegenLook(outfit: ScoredOutfit) {
    if (!onRegenerateOutfit) return;
    setConfirmDeleteHash(null);
    setRegenHash(outfit.signatureHash);
    try {
      await onRegenerateOutfit(outfit);
    } finally {
      setRegenHash(null);
    }
  }

  async function handleDeleteLook(outfit: ScoredOutfit) {
    if (!onDeleteLookbook) return;
    setDeletingHash(outfit.signatureHash);
    try {
      await onDeleteLookbook(outfit);
      setConfirmDeleteHash(null);
    } finally {
      setDeletingHash(null);
    }
  }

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

  async function handleArchive(outfit: ScoredOutfit) {
    if (!onArchiveOutfit || archivingHash) return;
    setArchivingHash(outfit.signatureHash);
    try {
      await onArchiveOutfit(outfit);
    } finally {
      setArchivingHash(null);
    }
  }

  function getOutfitHeadline(outfit: ScoredOutfit): string {
    const hero = outfit.slots.outerwear || outfit.slots.blazer || outfit.slots.midLayer;
    if (hero) return `${hero.name} & ${outfit.slots.baseTop.name}`;
    if (outfit.slots.trousers) return `${outfit.slots.baseTop.name} & ${outfit.slots.trousers.name}`;
    return `${outfit.slots.baseTop.name} & ${outfit.slots.footwear.name}`;
  }

  function resolveEffectiveOutfitLookbook(outfit: ScoredOutfit): ScoredOutfit {
    if (outfit.lookbookImage) return outfit;
    // Match against weekPlan or leave null so Trip cards always reflect freshest lookbook if baked in session
    return outfit;
  }

  return (
    <div className="space-y-4">
      {/* Section Header + Sub-Tab Matrix */}
      <section className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        <aside className="ticket-spine hidden md:flex">
          <span>HEIMDALL // 02</span>
          <span>5-DAY</span>
        </aside>

        <div className="bg-[var(--bg-panel)] min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch truncate">
              <span className="sm:hidden">SYS.PLAN // 5-DAY</span>
              <span className="hidden sm:inline">
                SYS.PLAN // 5-DAY ANTI-REPEAT &amp; TRIP CAPSULE SOLVER
              </span>
            </span>
            <span className="hidden sm:inline-flex dymo-punch">
              [{subTab === "week" ? "5-DAY HORIZON" : `${tripDays.length}-DAY CAPSULE`}]
            </span>
          </div>

          <div className="swiss-cell reg-mark overflow-hidden p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <span className="poster-numeral" aria-hidden="true">02</span>

            <div className="relative z-[1] min-w-0">
              <div className="text-[0.6875rem] uppercase tracking-[0.12em] text-[var(--ink-secondary)] mb-1">
                MULTI-DAY ROTATION &amp; MINIMAL PACKING OPTIMIZER
              </div>
              <h2 className="font-editorial font-normal text-[clamp(1.75rem,3vw,2.5rem)] text-[var(--ink-primary)] leading-[1.02]">
                {subTab === "week" ? "5-Day Weather Matrix" : "Minimal Trip Capsule"}
              </h2>
            </div>

            <div
              role="tablist"
              aria-label="Planner mode"
              className="relative z-[1] grid grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-strong)] shrink-0"
            >
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "week"}
                onClick={() => setSubTab("week")}
                className="tab-secondary px-3.5 py-2 text-xs font-semibold uppercase tracking-[0.08em]"
              >
                [01] 5-DAY PLAN
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "trip"}
                onClick={() => setSubTab("trip")}
                className="tab-secondary px-3.5 py-2 text-xs font-semibold uppercase tracking-[0.08em]"
              >
                [02] TRIP CAPSULE
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 5-DAY WEATHER PLAN */}
      {subTab === "week" && (
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] px-0.5">
            <span>NO BACK-TO-BACK SUITS/BLAZERS OR KNITS · TAP ANY PHOTO TO INSPECT</span>
            <span className="md:hidden">SWIPE HORIZONTALLY -&gt;</span>
          </div>

          <div className="flex overflow-x-auto snap-x snap-mandatory gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] no-scrollbar md:grid md:grid-cols-2 lg:grid-cols-5">
            {weekPlan.map(({ day, mode, outfit }, idx) => {
              const slots = outfit
                ? ([
                    outfit.slots.outerwear ? { k: "OUT", g: outfit.slots.outerwear } : null,
                    outfit.slots.blazer ? { k: "BLZ", g: outfit.slots.blazer } : null,
                    outfit.slots.midLayer ? { k: "MID", g: outfit.slots.midLayer } : null,
                    {
                      k: outfit.slots.baseTop.category === "dress_jumpsuit" ? "1PC" : "TOP",
                      g: outfit.slots.baseTop,
                    },
                    outfit.slots.trousers
                      ? {
                          k: outfit.slots.trousers.category === "skirt" ? "SKT" : "TRS",
                          g: outfit.slots.trousers,
                        }
                      : null,
                    { k: "SHOE", g: outfit.slots.footwear },
                  ].filter(Boolean) as { k: string; g: Garment }[])
                : [];

              return (
                <article
                  key={day.date}
                  className="snap-start shrink-0 w-[82vw] max-w-[310px] md:w-auto md:max-w-none bg-[var(--bg-panel)] flex flex-col justify-between min-w-0"
                >
                  <div>
                    {idx === 0 ? (
                      <div className="chrome-cap-strip">
                        <span className="dymo-punch truncate min-w-0">
                          D01 // {day.dayName.slice(0, 3).toUpperCase()}
                        </span>
                        <span className="vinyl-sticker text-[0.625rem] tabular-nums">
                          {outfit ? `PTS ${outfit.totalScore}` : "NO FIT"}
                        </span>
                      </div>
                    ) : (
                      <div className="bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.6875rem] font-semibold uppercase tracking-[0.08em]">
                        <span className="text-[var(--ink-primary)]">
                          D{String(idx + 1).padStart(2, "0")} // {day.dayName.slice(0, 3).toUpperCase()}
                        </span>
                        <span className="text-[var(--ink-secondary)] tabular-nums">
                          {outfit ? `PTS ${outfit.totalScore}` : "NO FIT"}
                        </span>
                      </div>
                    )}

                    {/* Weather & Mode Metadata */}
                    <div className="p-3 border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-[var(--ink-primary)] tabular-nums">
                          {day.date}
                        </span>
                        <span
                          className={`text-[0.6875rem] font-semibold tabular-nums ${
                            day.commuteRainRisk
                              ? "text-[var(--signal-cyan)]"
                              : "text-[var(--ink-secondary)]"
                          }`}
                        >
                          {Math.round(day.effectiveTempC)}°C{" "}
                          {day.commuteRainRisk ? "RAIN" : "DRY"}
                        </span>
                      </div>
                      <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-primary)] font-semibold">
                        {MODE_LABELS[mode] ?? mode}
                      </div>
                    </div>

                    {/* Visual Stage */}
                    {outfit ? (
                      <>
                        {outfit.lookbookImage ? (
                          (() => {
                            const weekLookbookSrc = appendMediaVersion(
                              outfit.lookbookImage,
                              outfit.lookbookVersion
                            )!;
                            const weekDegraded =
                              outfit.lookbookMatchType === "exact"
                                ? getDegradedBadgeInfo(outfit.lookbookRenderMeta)
                                : null;
                            return (
                              <div className="contact-frame border-0 border-b border-[var(--border-grid)]">
                                <div className="contact-frame__rebate">
                                  <span>FRM 0{idx + 1}A // {outfit.lookbookMatchType === "semantic_twin" ? "TWIN FIT" : "1:1 FIT"}</span>
                                  <span>ISO 400</span>
                                </div>
                                <div
                                  role="button"
                                  tabIndex={0}
                                  onClick={() =>
                                    openLightbox({
                                      src: weekLookbookSrc,
                                      alt: `${day.dayName} outfit`,
                                      title: getOutfitHeadline(outfit),
                                      subtitle: `${day.dayName.toUpperCase()} (${day.date}) · ${MODE_LABELS[mode] ?? mode} · PTS ${outfit.totalScore}`,
                                      badge: `D${String(idx + 1).padStart(2, "0")} // 1:1 LOOKBOOK INSPECT`,
                                      surface: "dark",
                                    })
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      openLightbox({
                                        src: weekLookbookSrc,
                                        alt: `${day.dayName} outfit`,
                                        title: getOutfitHeadline(outfit),
                                        subtitle: `${day.dayName.toUpperCase()} (${day.date}) · ${MODE_LABELS[mode] ?? mode} · PTS ${outfit.totalScore}`,
                                        badge: `D${String(idx + 1).padStart(2, "0")} // 1:1 LOOKBOOK INSPECT`,
                                        surface: "dark",
                                      });
                                    }
                                  }}
                                  className="aspect-[3/4] bg-[#090A0D] overflow-hidden relative cursor-zoom-in group reg-mark"
                                >
                                  <img
                                    src={weekLookbookSrc}
                                    alt={`${day.dayName} outfit`}
                                    className="w-full h-full object-cover object-top"
                                  />
                                  {weekDegraded && (
                                    <span
                                      className={`vinyl-sticker ${weekDegraded.toneClass} absolute top-2 left-2 text-[0.5625rem]`}
                                      title={weekDegraded.title}
                                    >
                                      {weekDegraded.label}
                                    </span>
                                  )}
                                  <span className="absolute bottom-1.5 right-1.5 bg-[#090A0D]/90 border border-[#3B414F] text-[#F2F4F0] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] px-1.5 py-0.5 text-[0.5625rem] font-bold uppercase tracking-[0.06em]">
                                    [+] ZOOM
                                  </span>
                                </div>
                              </div>
                            );
                          })()
                        ) : (
                          <div className="aspect-[3/4] stock-tyvek specimen-well border-0 border-b border-[var(--border-grid)] p-2 grid grid-cols-2 gap-1.5">
                            {slots.slice(0, 4).map(({ k, g }) => {
                              const pieceSrc = studioCutoutDefault
                                ? g.cutoutImage || g.cardImage
                                : g.cardImage || g.cutoutImage;
                              return (
                                <button
                                  key={`${k}-${g.id}`}
                                  type="button"
                                  onClick={() =>
                                    openLightbox({
                                      src: pieceSrc,
                                      alt: g.name,
                                      title: g.name,
                                      subtitle: `${day.dayName.toUpperCase()} // [${k}] ${g.primaryColor}`,
                                      badge: `D${String(idx + 1).padStart(2, "0")} // SPECIMEN`,
                                      surface: studioCutoutDefault ? "light" : "dark",
                                    })
                                  }
                                  className="border border-[#B5B8B0] bg-[var(--bg-tyvek)] flex items-center justify-center overflow-hidden p-1 cursor-zoom-in hover:border-[#090A0D]"
                                >
                                  <img
                                    src={pieceSrc}
                                    alt={g.name}
                                    className={`w-full h-full object-contain ${
                                      studioCutoutDefault ? "cutout-multiply" : ""
                                    }`}
                                  />
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {/* Garment Slot List */}
                        <div className="divide-y divide-[var(--border-grid)]">
                          {slots.map(({ k, g }) => (
                            <div
                              key={`${k}-${g.id}`}
                              className="px-3 py-1.5 flex items-center justify-between gap-2 text-[0.6875rem] min-w-0"
                            >
                              <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] shrink-0 w-9">
                                [{k}]
                              </span>
                              <span className="text-[var(--ink-primary)] truncate flex-1">
                                {g.name}
                              </span>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="chamber-halftone m-3 p-4 text-xs uppercase tracking-[0.08em] text-[var(--signal-orange)]">
                        NO CLEAN COMBINATION SATISFIES CONSTRAINTS FOR {day.dayName.toUpperCase()}.
                      </div>
                    )}
                  </div>

                  {outfit &&
                    (!outfit.lookbookImage ||
                      onArchiveOutfit ||
                      (outfit.lookbookMatchType === "exact" &&
                        !outfit.garmentIds.includes("sim_candidate") &&
                        ((onRegenerateOutfit && (canDirectRender || liveGenEnabled)) ||
                          onDeleteLookbook))) && (
                    <div className="p-2.5 border-t border-[var(--border-grid)] bg-[var(--bg-recessed)] space-y-1.5">
                      <OutfitRenderActions
                        outfit={outfit}
                        liveGenEnabled={liveGenEnabled}
                        canDirectRender={canDirectRender}
                        isQueuedForBake={bakeQueueHashes.includes(outfit.signatureHash)}
                        isBakingInAntigravity={activeBakingHashes.includes(outfit.signatureHash)}
                        onGenerateLiveLookbook={onGenerateLiveLookbook}
                        onDirectRender={onDirectRender}
                        onQueueForBake={onQueueForBake}
                        surface="dark"
                        compact
                      />
                      {outfit.lookbookImage &&
                        outfit.lookbookMatchType === "exact" &&
                        !outfit.garmentIds.includes("sim_candidate") &&
                        ((onRegenerateOutfit && (canDirectRender || liveGenEnabled)) ||
                          onDeleteLookbook) && (
                          <div
                            className="flex flex-wrap items-center gap-1.5"
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setConfirmDeleteHash(null);
                            }}
                            onBlur={(e) => {
                              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                setConfirmDeleteHash(null);
                              }
                            }}
                          >
                            {onRegenerateOutfit && (canDirectRender || liveGenEnabled) && (
                              <button
                                type="button"
                                disabled={
                                  regenHash === outfit.signatureHash ||
                                  deletingHash === outfit.signatureHash ||
                                  activeBakingHashes.includes(outfit.signatureHash)
                                }
                                onClick={() => handleRegenLook(outfit)}
                                title="Re-render single 1:1 lookbook with a fresh backdrop (1 credit)"
                                className="action-cell flex-1 justify-center text-[0.625rem] whitespace-nowrap"
                              >
                                {activeBakingHashes.includes(outfit.signatureHash) ? (
                                  <HeimdallActionBusy label="BAKING" tone="orange" />
                                ) : regenHash === outfit.signatureHash ? (
                                  <HeimdallActionBusy label="REGEN" tone="volt" />
                                ) : (
                                  "[REGEN]"
                                )}
                              </button>
                            )}
                            {onDeleteLookbook && (
                              confirmDeleteHash === outfit.signatureHash ? (
                                <button
                                  type="button"
                                  disabled={deletingHash === outfit.signatureHash}
                                  onClick={() => handleDeleteLook(outfit)}
                                  className="action-cell action-cell--crimson flex-1 justify-center text-[0.625rem] whitespace-nowrap"
                                >
                                  {deletingHash === outfit.signatureHash
                                    ? "[DELETING...]"
                                    : "CONFIRM DEL [X]"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={
                                    regenHash === outfit.signatureHash ||
                                    deletingHash === outfit.signatureHash ||
                                    activeBakingHashes.includes(outfit.signatureHash)
                                  }
                                  onClick={() => setConfirmDeleteHash(outfit.signatureHash)}
                                  title="Delete this lookbook image and record"
                                  className="action-cell action-cell--crimson justify-center text-[0.625rem] whitespace-nowrap"
                                >
                                  DEL
                                </button>
                              )
                            )}
                          </div>
                        )}
                      {onArchiveOutfit && (
                        <button
                          type="button"
                          disabled={archivingHash === outfit.signatureHash}
                          onClick={() => handleArchive(outfit)}
                          className="action-cell action-cell--crimson w-full justify-between py-1.5 px-2.5 text-[0.625rem]"
                        >
                          <span>
                            {archivingHash === outfit.signatureHash
                              ? "[ARCHIVING...]"
                              : "ARCHIVE COMBO"}
                          </span>
                          <span>[X]</span>
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* TRIP CAPSULE PACKER */}
      {subTab === "trip" && (
        <div className="space-y-4">
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">TRIP ITINERARY INPUTS</span>
                <span className="dymo-punch tabular-nums">[{tripDays.length} DAYS CONFIGURED]</span>
              </div>

              <div className="divide-y divide-[var(--border-grid)]">
                {tripDays.map((td, idx) => (
                  <div
                    key={idx}
                    className="p-3 grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-center bg-[var(--bg-recessed)]"
                  >
                    <div className="sm:col-span-4">
                      <label className="block text-[0.5625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mb-1">
                        DAY LABEL
                      </label>
                      <input
                        type="text"
                        value={td.dayLabel}
                        onChange={(e) => updateTripDay(idx, { dayLabel: e.target.value })}
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs uppercase"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-[0.5625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mb-1">
                        DRESS MODE
                      </label>
                      <select
                        value={td.mode}
                        onChange={(e) =>
                          updateTripDay(idx, { mode: e.target.value as DayMode })
                        }
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs uppercase"
                      >
                        {(Object.keys(MODE_LABELS) as DayMode[]).map((m) => (
                          <option key={m} value={m}>
                            {MODE_LABELS[m]}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-[0.5625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mb-1">
                        TEMP (°C)
                      </label>
                      <input
                        type="number"
                        value={td.tempC}
                        onChange={(e) =>
                          updateTripDay(idx, { tempC: Number(e.target.value) || 0 })
                        }
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>

                    <div className="sm:col-span-3 flex items-end justify-between gap-2 pt-3 sm:pt-4">
                      <button
                        type="button"
                        onClick={() => updateTripDay(idx, { rainRisk: !td.rainRisk })}
                        className={`flex-1 border px-2.5 py-1.5 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] ${
                          td.rainRisk
                            ? "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]"
                            : "border-[var(--border-grid)] bg-[var(--bg-panel)] text-[var(--ink-secondary)]"
                        }`}
                      >
                        {td.rainRisk ? "[RAIN: YES]" : "[RAIN: NO]"}
                      </button>

                      {tripDays.length > 2 && (
                        <button
                          type="button"
                          onClick={() => removeTripDay(idx)}
                          className="action-cell action-cell--crimson py-1.5 px-2.5 text-[0.6875rem]"
                        >
                          [-]
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="p-3 bg-[var(--bg-panel)] border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={addTripDay}
                  className="action-cell py-2 px-3 text-xs"
                >
                  ADD TRIP DAY [+]
                </button>
                <button
                  type="button"
                  disabled={loadingTrip}
                  onClick={solveTrip}
                  className="action-cell action-cell--volt py-2 px-4 text-xs"
                >
                  {loadingTrip ? (
                    <HeimdallActionBusy label="SOLVING CAPSULE" tone="volt" />
                  ) : (
                    "SOLVE MINIMAL CAPSULE ->"
                  )}
                </button>
              </div>
            </div>
          </section>

          {tripError && (
            <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 text-xs uppercase text-[var(--signal-crimson)]">
              ERR // {tripError}
            </div>
          )}

          {tripPlan && (
            <div className="space-y-4">
              {/* High-Contrast Tyvek Capsule Manifest */}
              <section className="swiss-grid">
                <div className="swiss-cell stock-tyvek p-0">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">MINIMAL PACKING MANIFEST // CAPSULE OUTPUT</span>
                    <span className="dymo-punch tabular-nums">
                      [{tripPlan.totalItemsCount} PCS · {tripPlan.reuseEfficiency.toFixed(2)}X REUSE]
                    </span>
                  </div>

                  <div className="p-4 sm:p-5 space-y-4">
                    <div className="flex flex-wrap items-end justify-between gap-3 border-b border-dashed border-[#B5B8B0] pb-3">
                      <div>
                        <div className="text-[0.625rem] uppercase tracking-[0.12em] text-[#4A505C]">
                          CARRY-ON TELEMETRY SUMMARY
                        </div>
                        <h3 className="font-editorial font-normal text-2xl sm:text-3xl text-[#090A0D] leading-none mt-1">
                          Pack {tripPlan.totalItemsCount} Pieces for {tripPlan.dailyOutfits.length} Days
                        </h3>
                      </div>
                      <div className="font-display text-3xl font-bold text-[#090A0D] tabular-nums">
                        {tripPlan.reuseEfficiency.toFixed(1)}X REUSE RATIO
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
                      {tripPlan.capsuleItems.map((g) => {
                        const pieceSrc = studioCutoutDefault
                          ? g.cutoutImage || g.cardImage
                          : g.cardImage || g.cutoutImage;
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() =>
                              openLightbox({
                                src: pieceSrc,
                                alt: g.name,
                                title: g.name,
                                subtitle: `TRIP CAPSULE // ${g.category.replace("_", " ").toUpperCase()} · ${g.primaryColor}`,
                                badge: "SYS.CAPSULE // GARMENT SPECIMEN",
                                surface: studioCutoutDefault ? "light" : "dark",
                              })
                            }
                            className="border border-[#B5B8B0] bg-[#EAE8E1] p-2 flex flex-col justify-between text-left cursor-zoom-in hover:border-[#090A0D]"
                          >
                            <div className="aspect-square w-full specimen-well border border-[#C8CBC2] overflow-hidden flex items-center justify-center p-1 mb-1.5">
                              <img
                                src={pieceSrc}
                                alt={g.name}
                                className={`w-full h-full object-contain ${
                                  studioCutoutDefault ? "cutout-multiply" : ""
                                }`}
                              />
                            </div>
                            <div className="w-full">
                              <div className="text-[0.5625rem] uppercase tracking-[0.08em] text-[#4A505C]">
                                {g.category.replace("_", " ")} [+]
                              </div>
                              <div className="text-[0.6875rem] font-semibold text-[#090A0D] leading-tight truncate">
                                {g.name}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </section>

              {/* Daily Outfit Breakdown */}
              <section className="swiss-grid">
                <div className="swiss-cell swiss-cell--panel p-0">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">DAY-BY-DAY CAPSULE SCHEDULE</span>
                    <span className="dymo-punch tabular-nums">
                      [{tripPlan.dailyOutfits.length} LOOKS]
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)]">
                    {tripPlan.dailyOutfits.map(({ day, outfit: rawOutfit }, idx) => {
                      const outfit = resolveEffectiveOutfitLookbook(rawOutfit);
                      const stack = [
                        outfit.slots.outerwear,
                        outfit.slots.blazer,
                        outfit.slots.midLayer,
                        outfit.slots.baseTop,
                        outfit.slots.trousers,
                        outfit.slots.footwear,
                      ].filter(Boolean) as Garment[];

                      return (
                        <div
                          key={idx}
                          className="bg-[var(--bg-panel)] p-3 flex flex-col justify-between gap-2.5"
                        >
                          <div className="space-y-2.5">
                            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-grid)] pb-2">
                              <div>
                                <div className="text-xs font-semibold text-[var(--ink-primary)] uppercase">
                                  {day.dayLabel}
                                </div>
                                <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                                  {MODE_LABELS[day.mode]} · {day.tempC}°C{" "}
                                  {day.rainRisk ? "· RAIN" : ""}
                                </div>
                              </div>
                              <span className="font-display text-xl font-bold text-[var(--ink-primary)] tabular-nums">
                                {outfit.totalScore}
                              </span>
                            </div>

                            {outfit.lookbookImage ? (
                              (() => {
                                const tripLookbookSrc = appendMediaVersion(
                                  outfit.lookbookImage,
                                  outfit.lookbookVersion
                                )!;
                                const tripDegraded =
                                  outfit.lookbookMatchType === "exact"
                                    ? getDegradedBadgeInfo(outfit.lookbookRenderMeta)
                                    : null;
                                return (
                                  <div className="contact-frame">
                                    <div className="contact-frame__rebate">
                                      <span>FRM 0{idx + 1}T // CAPSULE</span>
                                      <span>ISO 400</span>
                                    </div>
                                    <div
                                      role="button"
                                      tabIndex={0}
                                      onClick={() =>
                                        openLightbox({
                                          src: tripLookbookSrc,
                                          alt: day.dayLabel,
                                          title: getOutfitHeadline(outfit),
                                          subtitle: `${day.dayLabel} · ${MODE_LABELS[day.mode]} · PTS ${outfit.totalScore}`,
                                          badge: "SYS.CAPSULE // 1:1 LOOKBOOK INSPECT",
                                          surface: "dark",
                                        })
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter" || e.key === " ") {
                                          e.preventDefault();
                                          openLightbox({
                                            src: tripLookbookSrc,
                                            alt: day.dayLabel,
                                            title: getOutfitHeadline(outfit),
                                            subtitle: `${day.dayLabel} · ${MODE_LABELS[day.mode]} · PTS ${outfit.totalScore}`,
                                            badge: "SYS.CAPSULE // 1:1 LOOKBOOK INSPECT",
                                            surface: "dark",
                                          });
                                        }
                                      }}
                                      className="aspect-[3/4] overflow-hidden relative cursor-zoom-in group reg-mark"
                                    >
                                      <img
                                        src={tripLookbookSrc}
                                        alt={day.dayLabel}
                                        className="w-full h-full object-cover object-top"
                                      />
                                      {tripDegraded && (
                                        <span
                                          className={`vinyl-sticker ${tripDegraded.toneClass} absolute top-2 left-2 text-[0.5625rem]`}
                                          title={tripDegraded.title}
                                        >
                                          {tripDegraded.label}
                                        </span>
                                      )}
                                      <span className="absolute bottom-1.5 right-1.5 bg-[#090A0D]/90 border border-[#3B414F] text-[#F2F4F0] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] px-1.5 py-0.5 text-[0.5625rem] font-bold uppercase">
                                        [+] ZOOM
                                      </span>
                                    </div>
                                  </div>
                                );
                              })()
                            ) : (
                              <div className="aspect-[3/4] stock-tyvek specimen-well border border-[var(--border-grid)] p-2 grid grid-cols-2 gap-1.5">
                                {stack.slice(0, 4).map((g) => {
                                  const pieceSrc = studioCutoutDefault
                                    ? g.cutoutImage || g.cardImage
                                    : g.cardImage || g.cutoutImage;
                                  return (
                                    <button
                                      key={g.id}
                                      type="button"
                                      onClick={() =>
                                        openLightbox({
                                          src: pieceSrc,
                                          alt: g.name,
                                          title: g.name,
                                          subtitle: `${day.dayLabel} · ${g.primaryColor}`,
                                          badge: "SYS.CAPSULE // SPECIMEN",
                                          surface: studioCutoutDefault ? "light" : "dark",
                                        })
                                      }
                                      className="border border-[#B5B8B0] bg-[var(--bg-tyvek)] flex items-center justify-center overflow-hidden p-1 cursor-zoom-in hover:border-[#090A0D]"
                                    >
                                      <img
                                        src={pieceSrc}
                                        alt={g.name}
                                        className={`w-full h-full object-contain ${
                                          studioCutoutDefault ? "cutout-multiply" : ""
                                        }`}
                                      />
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            <div className="space-y-1 text-[0.6875rem] text-[var(--ink-secondary)]">
                              {outfit.slots.outerwear && <div>[OUT] {outfit.slots.outerwear.name}</div>}
                              {outfit.slots.blazer && <div>[BLZ] {outfit.slots.blazer.name}</div>}
                              {outfit.slots.midLayer && <div>[MID] {outfit.slots.midLayer.name}</div>}
                              <div className="text-[var(--ink-primary)]">
                                [{outfit.slots.baseTop.category === "dress_jumpsuit" ? "1PC" : "TOP"}]{" "}
                                {outfit.slots.baseTop.name}
                              </div>
                              {outfit.slots.trousers && (
                                <div className="text-[var(--ink-primary)]">
                                  [{outfit.slots.trousers.category === "skirt" ? "SKT" : "TRS"}]{" "}
                                  {outfit.slots.trousers.name}
                                </div>
                              )}
                              <div>[SHOE] {outfit.slots.footwear.name}</div>
                            </div>
                          </div>

                          <OutfitRenderActions
                            outfit={outfit}
                            liveGenEnabled={liveGenEnabled}
                            canDirectRender={canDirectRender}
                            isQueuedForBake={bakeQueueHashes.includes(outfit.signatureHash)}
                            isBakingInAntigravity={activeBakingHashes.includes(outfit.signatureHash)}
                            onGenerateLiveLookbook={onGenerateLiveLookbook}
                            onDirectRender={onDirectRender}
                            onQueueForBake={onQueueForBake}
                            surface="dark"
                            compact
                          />
                          {outfit.lookbookImage &&
                            outfit.lookbookMatchType === "exact" &&
                            !outfit.garmentIds.includes("sim_candidate") &&
                            ((onRegenerateOutfit && (canDirectRender || liveGenEnabled)) ||
                              onDeleteLookbook) && (
                              <div
                                className="flex flex-wrap items-center gap-1.5"
                                onKeyDown={(e) => {
                                  if (e.key === "Escape") setConfirmDeleteHash(null);
                                }}
                                onBlur={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    setConfirmDeleteHash(null);
                                  }
                                }}
                              >
                                {onRegenerateOutfit && (canDirectRender || liveGenEnabled) && (
                                  <button
                                    type="button"
                                    disabled={
                                      regenHash === outfit.signatureHash ||
                                      deletingHash === outfit.signatureHash ||
                                      activeBakingHashes.includes(outfit.signatureHash)
                                    }
                                    onClick={() => handleRegenLook(outfit)}
                                    title="Re-render single 1:1 lookbook with a fresh backdrop (1 credit)"
                                    className="action-cell flex-1 justify-center text-[0.625rem] whitespace-nowrap"
                                  >
                                    {activeBakingHashes.includes(outfit.signatureHash) ? (
                                      <HeimdallActionBusy label="BAKING" tone="orange" />
                                    ) : regenHash === outfit.signatureHash ? (
                                      <HeimdallActionBusy label="REGEN" tone="volt" />
                                    ) : (
                                      "[REGEN]"
                                    )}
                                  </button>
                                )}
                                {onDeleteLookbook && (
                                  confirmDeleteHash === outfit.signatureHash ? (
                                    <button
                                      type="button"
                                      disabled={deletingHash === outfit.signatureHash}
                                      onClick={() => handleDeleteLook(outfit)}
                                      className="action-cell action-cell--crimson flex-1 justify-center text-[0.625rem] whitespace-nowrap"
                                    >
                                      {deletingHash === outfit.signatureHash
                                        ? "[DELETING...]"
                                        : "CONFIRM DEL [X]"}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={
                                        regenHash === outfit.signatureHash ||
                                        deletingHash === outfit.signatureHash ||
                                        activeBakingHashes.includes(outfit.signatureHash)
                                      }
                                      onClick={() => setConfirmDeleteHash(outfit.signatureHash)}
                                      title="Delete this lookbook image and record"
                                      className="action-cell action-cell--crimson justify-center text-[0.625rem] whitespace-nowrap"
                                    >
                                      DEL
                                    </button>
                                  )
                                )}
                              </div>
                            )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

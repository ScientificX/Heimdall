"use client";

import React from "react";
import { MobileAgendaRow } from "@/components/mobile/plan/MobileAgendaRow";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { DEFAULT_TRIP_DAYS_MOBILE, useTripPlanner } from "@/hooks/useTripPlanner";
import { DAY_MODE_CATALOG } from "@/shared/day-modes";
import { MOBILE_PLAN_PACKING_UNIT, resolveFoldDisposition } from "@/shared/foldability";
import type { DayMode, ScoredOutfit } from "@/types";

/**
 * @module components/mobile/plan/MobileTripCapsulePanel
 *
 * OWNS:
 *   `<768px` Trip Capsule itinerary editor, solver trigger, folded packing
 *   manifest (`MOBILE_PLAN_PACKING_UNIT`), and solved daily agenda rows.
 *
 * COLLABORATORS:
 *   - Upstream: `MobilePlanView.tsx`, `useTripPlanner` (`@/hooks/useTripPlanner`)
 *   - Siblings: `./MobileAgendaRow.tsx`, `FoldRegion`, `useImageLightbox`
 *
 * INVARIANTS & TRAPS:
 *   - Shares `pack_trip` API logic with desktop `WeekAndTripView` via `useTripPlanner`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Packing solve fails or returns wrong days -> `useTripPlanner()` (`@/hooks/useTripPlanner`)
 *   - Packing manifest stays open/closed unexpectedly -> `MOBILE_PLAN_PACKING_UNIT`
 */

const PACKING_FOLD = resolveFoldDisposition("mobile.plan.trip", MOBILE_PLAN_PACKING_UNIT);

export function MobileTripCapsulePanel({
  studioCutoutDefault,
  resolveLiveOutfit,
  onSelectLook,
}: {
  studioCutoutDefault: boolean;
  resolveLiveOutfit: (raw: ScoredOutfit | null) => ScoredOutfit | null;
  onSelectLook: (look: { outfit: ScoredOutfit; prefix: string; rank: number }) => void;
}) {
  const { openLightbox } = useImageLightbox();
  const {
    tripDays,
    tripPlan,
    loadingTrip,
    tripError,
    solveTrip,
    addTripDay,
    removeTripDay,
    updateTripDay,
  } = useTripPlanner(DEFAULT_TRIP_DAYS_MOBILE);

  return (
    <section className="space-y-2.5">
      {/* === [1] Itinerary Day Editor & Solve Trigger === */}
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
                  {DAY_MODE_CATALOG.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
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

      {/* === [2] Folded Packing Manifest & Solved Daily Agenda === */}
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
            {tripPlan.dailyOutfits.map((d, idx) => {
              const live = resolveLiveOutfit(d.outfit);
              const prefix = `T${String(idx + 1).padStart(2, "0")}`;
              return (
                <MobileAgendaRow
                  key={`${d.day.dayLabel}-${idx}`}
                  code={prefix}
                  subDate={d.day.dayLabel.slice(0, 8)}
                  tempC={d.day.tempC}
                  rainRisk={d.day.rainRisk}
                  mode={d.day.mode}
                  outfit={live}
                  highlightFirst={idx === 0}
                  studioCutoutDefault={studioCutoutDefault}
                  onSelect={
                    live ? () => onSelectLook({ outfit: live, prefix, rank: idx + 1 }) : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

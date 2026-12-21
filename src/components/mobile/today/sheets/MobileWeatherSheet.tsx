"use client";

import React, { useRef } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { DailyForecastSummary } from "@/types";

/**
 * @module components/mobile/today/sheets/MobileWeatherSheet
 *
 * OWNS:
 *   Pull-up 3-slice commute weather readout, temperature/rain simulator slider,
 *   suede-shield notice, and thermal feedback buttons on `<768px`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `DialogSurface`, `useDialogSurface` (`history: true`)
 *
 * INVARIANTS & TRAPS:
 *   - Retains `history: true` on `useDialogSurface` and renders `null` when `todayWeather` is absent.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Override slider stuck after reset -> `onResetOverrides` / `tempOverride` in `useWorkspaceOrchestrator`
 */

export interface MobileWeatherSheetProps {
  open: boolean;
  onClose: () => void;
  city: string;
  thermalOffsetC: number;
  todayWeather: DailyForecastSummary | null;
  tempOverride: string;
  rainOverride: "" | "true" | "false";
  onTempOverrideChange: (val: string) => void;
  onCycleRainOverride: () => void;
  onResetOverrides: () => void;
  onThermalFeedback: (val: "too_cold" | "just_right" | "too_warm", label: string) => void;
}

export function MobileWeatherSheet({
  open,
  onClose,
  city,
  thermalOffsetC,
  todayWeather,
  tempOverride,
  rainOverride,
  onTempOverrideChange,
  onCycleRainOverride,
  onResetOverrides,
  onThermalFeedback,
}: MobileWeatherSheetProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: open && Boolean(todayWeather),
    onClose,
    initialFocusRef: closeRef,
    history: true,
  });

  if (!open || !todayWeather) return null;

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/78"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-weather-title"
          className="w-full max-h-[86dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Weather Sheet Header === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-weather-title" className="dymo-punch truncate">
              WX.TELEMETRY // {city} · 3-SLICE
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close weather sheet"
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain divide-y divide-[var(--border-grid)]">
            {/* === [2] 3-Slice Commute Breakdown === */}
            {[
              todayWeather.morningCommute,
              todayWeather.officeIndoor,
              todayWeather.eveningReturn,
            ].map((sl, idx) => (
              <div
                key={sl.label}
                className="px-3 py-2.5 flex items-center justify-between gap-2 bg-[var(--bg-panel)]"
              >
                <div className="min-w-0">
                  <div className="text-[0.6875rem] text-[var(--ink-muted)] uppercase">
                    [0{idx + 1}] {sl.label}
                  </div>
                  <div className="text-xs font-semibold text-[var(--ink-primary)] mt-0.5 truncate">
                    {sl.summary}
                  </div>
                </div>
                <div className="font-display text-xl font-bold text-[var(--ink-primary)] whitespace-nowrap shrink-0 tabular-nums">
                  {sl.feelsLikeC}°C
                </div>
              </div>
            ))}

            {/* === [3] Weather Simulator Controls === */}
            <div className="p-3 bg-[var(--bg-panel)] space-y-2">
              <div className="flex items-center justify-between gap-2 text-[0.6875rem] uppercase text-[var(--ink-secondary)]">
                <span>
                  [04] WEATHER SIMULATOR ({thermalOffsetC >= 0 ? "+" : ""}
                  {thermalOffsetC}°C OFFSET)
                </span>
                {(tempOverride !== "" || rainOverride !== "") && (
                  <button
                    type="button"
                    onClick={onResetOverrides}
                    className="tap-dense px-2 border border-[var(--border-strong)] font-bold text-[var(--ink-primary)]"
                  >
                    RESET
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2.5">
                <input
                  type="range"
                  min={-1}
                  max={25}
                  aria-label="Simulated temperature in Celsius"
                  value={
                    tempOverride !== ""
                      ? Number(tempOverride)
                      : Math.round(todayWeather.effectiveTempC)
                  }
                  onChange={(e) => onTempOverrideChange(e.target.value)}
                  className="flex-1 min-w-0"
                />
                <button
                  type="button"
                  onClick={onCycleRainOverride}
                  className={`tap-dense px-2.5 py-1 text-[0.6875rem] font-bold uppercase border whitespace-nowrap ${
                    todayWeather.commuteRainRisk
                      ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[#090A0D]"
                      : "bg-[var(--bg-recessed)] border-[var(--border-strong)] text-[var(--ink-primary)]"
                  }`}
                >
                  {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
                </button>
              </div>
            </div>

            {/* === [4] Suede Shield Notice & Thermal Feedback === */}
            <div className="p-3 bg-[var(--bg-recessed)] space-y-2.5 text-[0.6875rem]">
              {todayWeather.commuteRainRisk ? (
                <div className="text-[var(--signal-cyan)] font-semibold">
                  [!] SUEDE SHIELD ACTIVE — Suede footwear protected today.
                </div>
              ) : (
                <div className="text-[var(--ink-secondary)]">
                  // DRY COMMUTE WINDOWS — Suede footwear and fine wool unlocked.
                </div>
              )}

              <div className="space-y-1.5">
                <div className="text-[0.6875rem] uppercase font-semibold text-[var(--ink-secondary)]">
                  YESTERDAY FELT:
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      ["too_cold", "CHILLY"],
                      ["just_right", "SPOT ON"],
                      ["too_warm", "TOO WARM"],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => onThermalFeedback(val, lbl)}
                      className="action-cell tap-dense justify-center text-[0.6875rem]"
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

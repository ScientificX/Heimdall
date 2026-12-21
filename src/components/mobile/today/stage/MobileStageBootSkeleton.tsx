"use client";

import React, { useEffect, useState } from "react";
import type { DayMode } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStageBootSkeleton
 *
 * OWNS:
 *   Compact in-frame `[data-today-boot-skeleton]` rendered inside the locked
 *   `100dvh` mobile stage while `head` or `board` `/api/state` slices resolve.
 *
 * COLLABORATORS:
 *   - Upstream: `WorkspaceBootFrame.tsx`, `MobileTodayStage.tsx`
 *   - Siblings: `useMobileStageController.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `data-today-boot-skeleton` for `scripts/verify/first-paint.mjs` Gate 1.
 *   - Keeps zero scroll inside the mobile `100dvh` frame.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Stuck on `HEAD LIVE` or `BOARD SYNC` -> inspect `phase`/`error`/`onRetry` props from caller
 */

const DETENT_FRAMES = ["|", "/", "-", "\\"] as const;

export interface MobileStageBootSkeletonProps {
  mode: DayMode;
  modeLabel?: string;
  phase?: "boot" | "head" | "board";
  error?: string | null;
  onRetry?: () => void;
}

export function MobileStageBootSkeleton({
  mode,
  modeLabel,
  phase = "head",
  error = null,
  onRetry,
}: MobileStageBootSkeletonProps) {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (error) return;
    const timer = window.setInterval(() => {
      setTick((prev) => (prev + 1) % DETENT_FRAMES.length);
    }, 140);
    return () => window.clearInterval(timer);
  }, [error]);

  const glyph = error ? "!" : DETENT_FRAMES[tick % DETENT_FRAMES.length];
  const label = modeLabel || mode.replace(/_/g, " ");

  const stages = [
    { code: "01", label: "FRAME & CHROME", status: "[LIVE]", active: false, done: true },
    {
      code: "02",
      label: "TODAY HEAD // 5 OF 75",
      status: error ? "[HALT]" : phase === "board" ? "[READY]" : `[RANKING ${glyph}]`,
      active: !error && phase !== "board",
      done: phase === "board",
    },
    {
      code: "03",
      label: "DECK BOARD",
      status: phase === "board" && !error ? `[RANKING ${glyph}]` : "[ON DEMAND]",
      active: !error && phase === "board",
      done: false,
    },
    { code: "04", label: "5-DAY PLAN", status: "[ON DEMAND]", active: false, done: false },
  ];

  return (
    <section
      data-today-boot-skeleton=""
      aria-busy={!error}
      aria-live="polite"
      aria-label={error ? "Today stage failed to load" : "Loading today's looks"}
      className="flex-1 min-h-0 flex flex-col gap-1.5"
    >
      {/* === [1] Darkroom Stage Frame & 4-Stage Boot Readout === */}
      <div className="flex-1 min-h-0 border border-[var(--border-strong)] bg-[#090A0D] flex flex-col overflow-hidden">
        <div className="contact-frame__rebate shrink-0">
          <span>SYS.TODAY // {label.toUpperCase()}</span>
          <span className="vinyl-sticker text-[0.625rem]">
            {error ? "FAULT" : phase === "board" ? "BOARD SYNC" : "HEAD LIVE"}
          </span>
        </div>

        <div className="relative flex-1 min-h-0 p-4 flex flex-col justify-between overflow-hidden reg-mark">
          <div
            className="chamber-halftone--dark absolute inset-2.5 pointer-events-none"
            aria-hidden="true"
          />
          {!error && <div className="scan-aperture-bar" aria-hidden="true" />}

          <div className="relative z-10 space-y-1">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8E96A4]">
              // CONTACT-SHEET STAGE IN FRAME
            </div>
            <h2 className="font-editorial text-2xl text-[#F2F4F0] leading-tight">
              {error
                ? "Today Stage Sync Interrupted"
                : phase === "board"
                  ? "Extending 75-Look Board."
                  : "Printing Today's Top Looks."}
            </h2>
          </div>

          <div className="relative z-10 space-y-2">
            <div
              className="border border-[#2A303C] divide-y divide-[#232730] bg-[#101217]"
              role="list"
              aria-label="Today boot stages"
            >
              {stages.map((s) => (
                <div
                  key={s.code}
                  role="listitem"
                  className={`px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.05em] tabular-nums ${
                    s.active
                      ? "bg-[#161A22] border-l-2 border-l-[#C8FF00] text-[#F2F4F0] font-bold"
                      : s.done
                        ? "text-[#C8FF00]"
                        : "text-[#8E96A4]"
                  }`}
                >
                  <span className="truncate">
                    [{s.code}] {s.label}
                  </span>
                  <span className="shrink-0 font-semibold">{s.status}</span>
                </div>
              ))}
            </div>

            {error && (
              <div className="border border-[#FF1F4B] bg-[#1D090E] p-2.5 flex items-center justify-between gap-2">
                <span className="text-[0.6875rem] font-semibold uppercase text-[#FF1F4B] truncate">
                  ERR // {error}
                </span>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="tap action-cell action-cell--volt px-3 py-1.5 text-[0.6875rem] font-bold shrink-0"
                  >
                    RETRY -&gt;
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* === [2] Placeholder 3-Cell Hardware Trigger Dock === */}
      <div
        aria-hidden="true"
        className="shrink-0 grid grid-cols-[auto_minmax(0,1fr)_auto] gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] opacity-60"
      >
        <span className="min-h-[44px] px-3 bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-semibold uppercase inline-flex items-center">
          DOSSIER
        </span>
        <span className="min-h-[44px] px-3 bg-[var(--bg-recessed)] text-[var(--ink-muted)] text-[0.6875rem] font-bold uppercase inline-flex items-center justify-center">
          WEAR TODAY -&gt;
        </span>
        <span className="min-h-[44px] px-3 bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-semibold uppercase inline-flex items-center">
          BRIEF
        </span>
      </div>
    </section>
  );
}

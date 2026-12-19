"use client";

import React, { useEffect, useState } from "react";
import type { DayMode } from "@/types";

const DETENT_FRAMES = ["|", "/", "-", "\\"] as const;

export interface TodayBootSkeletonProps {
  mode: DayMode;
  modeLabel?: string;
  /** Which slice the Today frame is waiting for. */
  phase?: "boot" | "head" | "board";
  error?: string | null;
  onRetry?: () => void;
}

/**
 * HD-041 — the in-frame Today boot skeleton.
 *
 * The real workspace chrome is already live around this card. This component
 * only owns Today's loading/error state: the four-stage rail labels what is
 * happening (`frame & chrome` live, `today head` ranking, `deck board` /
 * `5-day plan` on demand) and the darkroom scanner runs inside the card. It
 * hosts no timers that gate the hand-off — once the slice is ready the parent
 * swaps straight to the real card with no minimum dwell time.
 */
export function TodayBootSkeleton({
  mode,
  modeLabel,
  phase = "head",
  error = null,
  onRetry,
}: TodayBootSkeletonProps) {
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
    {
      code: "01",
      label: "FRAME & CHROME",
      status: "[LIVE]",
      active: false,
      done: true,
    },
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
      status: error ? "[ON DEMAND]" : phase === "board" ? `[RANKING ${glyph}]` : "[ON DEMAND]",
      active: !error && phase === "board",
      done: false,
    },
    {
      code: "04",
      label: "5-DAY PLAN",
      status: "[ON DEMAND]",
      active: false,
      done: false,
    },
  ];

  return (
    <section
      className="relative mt-3 min-w-0"
      data-today-boot-skeleton=""
      aria-busy={!error}
      aria-live="polite"
      aria-label={error ? "Today head failed to load" : "Loading today's looks"}
    >
      <span className="vinyl-sticker vinyl-sticker--seam">
        {error ? "[FAULT] // TODAY HEAD" : "TODAY HEAD // IN FRAME"}
      </span>

      <div className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        <aside className="ticket-spine hidden md:flex" aria-hidden="true">
          <span>HEIMDALL // TODAY HEAD</span>
          <span>{label} · {error ? "FAULT" : phase === "board" ? "BOARD" : "RANKING"}</span>
        </aside>

        <div className="min-w-0 bg-[var(--bg-panel)] flex flex-col">
          <header className="chrome-cap-strip">
            <span className="dymo-punch truncate">SYS.TODAY // {label}</span>
            <span className="dymo-punch shrink-0">
              {error
                ? "[HEAD FAULT]"
                : phase === "board"
                  ? "[BOARD // SYNC]"
                  : "[FRAME LIVE]"}
            </span>
          </header>

          <div className="flex flex-col md:flex-row min-w-0 flex-1">
            {/* Left darkroom contact sheet and live 4-stage ledger */}
            <div className="relative md:w-[20rem] lg:w-[22.5rem] xl:w-[24.375rem] shrink-0 bg-[#090A0D] border-b md:border-b-0 md:border-r border-[var(--border-grid)] flex flex-col">
              <div className="relative flex-1 min-h-[260px] md:min-h-[400px] w-full overflow-hidden bg-[#090A0D] p-4 sm:p-5 flex flex-col justify-between reg-mark">
                <div
                  className="chamber-halftone--dark absolute inset-3 pointer-events-none"
                  aria-hidden="true"
                />
                {!error && <div className="scan-aperture-bar" aria-hidden="true" />}
                <span
                  className="poster-numeral"
                  style={{ color: "rgba(242, 244, 240, 0.09)" }}
                  aria-hidden="true"
                >
                  05
                </span>

                <div className="relative z-10 space-y-1 pr-6">
                  <div className="text-[0.625rem] font-semibold uppercase tracking-[0.12em] text-[#8E96A4]">
                    // TODAY HEAD IN FRAME
                  </div>
                  <h2 className="font-editorial text-2xl sm:text-3xl text-[#F2F4F0] leading-tight">
                    {error
                      ? "Today Head Sync Interrupted"
                      : phase === "board"
                        ? "Loading the Deck Board"
                        : "Printing the Today head."}
                  </h2>
                </div>

                <div className="relative z-10 space-y-2 mt-4">
                  <div
                    className="border border-[#2A303C] divide-y divide-[#232730] bg-[#101217]/95"
                    role="list"
                    aria-label="Today boot stages"
                  >
                    {stages.map((s) => (
                      <div
                        key={s.code}
                        role="listitem"
                        className={`px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.625rem] sm:text-[0.6875rem] uppercase tracking-[0.06em] tabular-nums ${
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
                    <div className="border border-[#FF1F4B] bg-[#1D090E] p-3 space-y-2.5">
                      <div className="text-[0.6875rem] font-semibold uppercase text-[#FF1F4B] break-words">
                        ERR // {error}
                      </div>
                      {onRetry && (
                        <button
                          type="button"
                          onClick={onRetry}
                          className="action-cell action-cell--volt px-3.5 py-1.5 text-[0.6875rem] font-bold"
                        >
                          RETRY TODAY -&gt;
                        </button>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[0.5625rem] uppercase tracking-[0.1em] text-[#8E96A4]">
                    <span>{error ? "ERR // HEAD REQUEST FAILED" : "NO WEEK REQUESTED"}</span>
                    <span>
                      {phase === "board" ? "BOARD IN FLIGHT" : "BOARD CACHED IN FULL"}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Right unbleached Tyvek skeleton — geometry aligned with OutfitCard */}
            <div className="flex-1 p-4 sm:p-5 lg:p-6 flex flex-col justify-between gap-4 min-w-0 relative overflow-hidden reg-mark bg-[var(--bg-panel)]">
              <div className="space-y-3 min-w-0">
                <div className="flex items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  <span>// PRIMARY SILHOUETTE SPECIMEN INDEX</span>
                  <span className="tabular-nums">TODAY HEAD // 5 OF 75</span>
                </div>

                <div className="stock-tyvek border border-[#090A0D] p-3 sm:p-4 space-y-1">
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-dashed border-[#AFB4AC] text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[#090A0D]">
                    <span>GARMENT CUTOUT DOSSIER</span>
                    <span className="tabular-nums">5 LOOKS INDEXING</span>
                  </div>
                  {[
                    { role: "OUTERWEAR", code: "01 // SHELL" },
                    { role: "MID LAYER", code: "02 // KNIT" },
                    { role: "BASE TOP", code: "03 // CORE" },
                    { role: "FOOTWEAR", code: "04 // SOLE" },
                  ].map((slot) => (
                    <div key={slot.role} className="garment-row tyvek-boot-row">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="cutout-thumb text-[0.6875rem] font-mono text-[#7B8290]">
                          +
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[#090A0D]">
                            {slot.role}
                          </div>
                          <div className="h-2.5 w-3/4 bg-[#D8D5CC] border border-[#C6C9C2]" />
                          <div className="h-2 w-1/2 bg-[#E0DDD4]" />
                        </div>
                      </div>
                      <span className="text-[0.625rem] font-semibold uppercase tracking-[0.06em] text-[#4A505C] tabular-nums shrink-0">
                        {slot.code}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t border-[var(--border-grid)] pt-3 flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                <span>
                  // {error ? "RETRY STAYS INSIDE TODAY" : "SAME LOADER, SCOPED TO TODAY"}
                </span>
                <span className="tabular-nums">CARD ONLY</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

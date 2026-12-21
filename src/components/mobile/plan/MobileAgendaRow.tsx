"use client";

import React from "react";
import { getDayModeMeta } from "@/shared/day-modes";
import { appendMediaVersion } from "@/shared/media-url";
import { buildOutfitEditorialHeadline, extractOutfitPieces } from "@/shared/sub-vibes";
import type { DayMode, ScoredOutfit } from "@/types";

/**
 * @module components/mobile/plan/MobileAgendaRow
 *
 * OWNS:
 *   Reusable 90px Swiss agenda row shared by the 5-Day Horizon and solved Trip
 *   Capsule day schedules inside `MobilePlanView`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobilePlanView.tsx`, `MobileTripCapsulePanel.tsx`
 *   - Siblings: `@/shared/day-modes`, `@/shared/sub-vibes`, `@/shared/media-url`
 *
 * INVARIANTS & TRAPS:
 *   - Renders as a non-interactive `<div>` when `outfit === null` so empty days never open a blank dossier sheet.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Wrong day mode label on row -> `getDayModeMeta(mode).mobilePlanLabel`
 *   - Missing thumbnail -> `appendMediaVersion()` vs `heroPiece` cutout/card
 */
export function MobileAgendaRow({
  code,
  subDate,
  tempC,
  rainRisk,
  mode,
  outfit,
  highlightFirst,
  studioCutoutDefault,
  onSelect,
}: {
  code: string;
  subDate: string;
  tempC: number;
  rainRisk: boolean;
  mode: DayMode;
  outfit: ScoredOutfit | null;
  highlightFirst: boolean;
  studioCutoutDefault: boolean;
  onSelect?: () => void;
}) {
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
            {getDayModeMeta(mode).mobilePlanLabel}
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

  if (!outfit || !onSelect) {
    return <div className="flex items-stretch min-h-[88px] bg-[var(--bg-panel)]">{content}</div>;
  }

  return (
    <button
      type="button"
      onClick={onSelect}
      className="w-full flex items-stretch min-h-[90px] bg-[var(--bg-panel)] hover:bg-[var(--bg-recessed)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)]"
    >
      {content}
    </button>
  );
}

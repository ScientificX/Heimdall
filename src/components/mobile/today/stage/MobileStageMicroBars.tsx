"use client";

import React from "react";
import type { DeckSelectionResult } from "@/shared/deck-selection";
import type { ActiveStageFilterChip } from "@/shared/mobile-stage";
import type { SubVibeDef } from "@/shared/sub-vibes";
import type { AtelierRouteState } from "@/shared/url-router";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStageMicroBars
 *
 * OWNS:
 *   Zero-height-when-idle micro-bars above the mobile stage plate: Day-1 taste
 *   calibrator prompt, deep-link `filtered_out`/`focused_off_board` banners,
 *   and Tyvek active-filter / `COMPARE` strip.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx`
 *   - Siblings: `useMobileStageController.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Renders zero pixels when no prompt, deep-link mismatch, filter, or shortlist >= 2 is active so Today preserves maximum portrait area.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - `SHOW` button fails to reveal hidden deep link -> `filtered_out` handler below
 */
export function MobileStageMicroBars({
  showCalibratorPrompt,
  activeLaneShortLabel,
  selection,
  route,
  activeSubVibeDef,
  filterChips,
  shortlistedCount,
  onOpenCalibrator,
  onDismissCalibratorPrompt,
  onToggleLock,
  onClearShuffle,
  navigate,
}: {
  showCalibratorPrompt: boolean;
  activeLaneShortLabel: string;
  selection: DeckSelectionResult;
  route: AtelierRouteState;
  activeSubVibeDef: SubVibeDef;
  filterChips: ActiveStageFilterChip[];
  shortlistedCount: number;
  onOpenCalibrator: () => void;
  onDismissCalibratorPrompt: () => void;
  onToggleLock: (id: string) => void;
  onClearShuffle: () => void;
  navigate: (
    patch: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState),
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
}) {
  return (
    <>
      {/* === [1] Conditional Day-1 Taste Calibrator Strip === */}
      {showCalibratorPrompt && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-panel)] flex items-stretch justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-1.5 self-stretch pattern-hazard shrink-0 border-r border-[#090A0D]" />
            <span className="py-1 text-[0.6875rem] font-bold uppercase tracking-[0.05em] truncate">
              CAL.INIT // 30S TASTE ({activeLaneShortLabel})
            </span>
          </div>
          <div className="flex items-center gap-1 pr-1 py-0.5 shrink-0">
            <button
              type="button"
              onClick={onOpenCalibrator}
              className="action-cell action-cell--volt tap-dense px-2.5 py-1 text-[0.6875rem] font-bold"
            >
              START -&gt;
            </button>
            <button
              type="button"
              aria-label="Dismiss calibrator prompt"
              onClick={onDismissCalibratorPrompt}
              className="action-cell tap-dense px-2 py-1 text-[0.6875rem]"
            >
              [X]
            </button>
          </div>
        </div>
      )}

      {/* === [2] Deep-Link Filtered-Out / Off-Board Banners === */}
      {selection.kind === "filtered_out" && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-2 py-1 flex items-center justify-between gap-1.5 text-[0.6875rem] uppercase">
          <span className="truncate font-semibold">
            LINK #{selection.signatureHash.slice(0, 6)} // HIDDEN BY FILTER
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() =>
                navigate({
                  ...(route.photosOnly && !selection.outfit.lookbookImage
                    ? { photosOnly: false }
                    : {}),
                  ...(route.vibe !== "all" && !activeSubVibeDef.match(selection.outfit as ScoredOutfit)
                    ? { vibe: "all" }
                    : {}),
                  outfit: selection.signatureHash,
                  look: 1,
                })
              }
              className="action-cell action-cell--volt tap-dense px-2 py-0.5 text-[0.6875rem]"
            >
              SHOW
            </button>
            <button
              type="button"
              onClick={() => navigate({ outfit: null, look: 1 })}
              className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem]"
            >
              BACK
            </button>
          </div>
        </div>
      )}

      {selection.kind === "focused_off_board" && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-2 py-1 flex items-center justify-between gap-1.5 text-[0.6875rem] uppercase">
          <span className="truncate font-semibold">
            LINK #{selection.focused.signatureHash.slice(0, 6)} //{" "}
            {selection.focused.reason || "OUTSIDE TOP 75"}
          </span>
          <button
            type="button"
            onClick={() => navigate({ outfit: null, look: 1 })}
            className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem] shrink-0"
          >
            RETURN
          </button>
        </div>
      )}

      {/* === [3] Active Filters & Shortlist Compare Micro-Bar === */}
      {(filterChips.length > 0 || shortlistedCount >= 2) && (
        <div className="shrink-0 stock-tyvek border border-[#090A0D] px-2 py-1 flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0">
            {filterChips.map((chip) => (
              <button
                key={`${chip.key}-${chip.targetId ?? chip.label}`}
                type="button"
                onClick={() => {
                  if (chip.key === "pin" && chip.targetId) onToggleLock(chip.targetId);
                  else if (chip.key === "vibe") navigate({ vibe: "all", outfit: null, look: 1 });
                  else if (chip.key === "photos")
                    navigate({ photosOnly: false, outfit: null, look: 1 });
                  else if (chip.key === "shuffle") onClearShuffle();
                }}
                className="tap-dense px-1.5 py-0.5 bg-[#F3F4F0] border border-[#090A0D] text-[#090A0D] text-[0.6875rem] font-bold uppercase whitespace-nowrap inline-flex items-center gap-1 shrink-0"
              >
                <span className="truncate max-w-[130px]">{chip.label}</span>
                <span>[X]</span>
              </button>
            ))}
            {shortlistedCount >= 2 && (
              <button
                type="button"
                onClick={() => navigate({ view: "deck", compare: true })}
                className="tap-dense px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] text-[0.6875rem] font-bold uppercase whitespace-nowrap shrink-0"
              >
                COMPARE ★ [{shortlistedCount}]
              </button>
            )}
          </div>

          {filterChips.length > 1 && (
            <button
              type="button"
              onClick={() => {
                onClearShuffle();
                navigate({ locked: [], vibe: "all", photosOnly: false, outfit: null, look: 1 });
              }}
              className="tap-dense px-1.5 text-[0.6875rem] font-bold uppercase text-[#090A0D] shrink-0"
            >
              RESET
            </button>
          )}
        </div>
      )}
    </>
  );
}

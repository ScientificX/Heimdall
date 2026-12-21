"use client";

import React, { useMemo, useRef } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { DAY_MODE_CATALOG } from "@/shared/day-modes";
import { getSubVibesForMode } from "@/shared/sub-vibes";
import type { DayMode, ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/sheets/MobileOccasionSheet
 *
 * OWNS:
 *   Occasion switcher (`[data-mode-tab]`) and 75-look board refinement bottom
 *   sheet (sub-vibes, `1:1 PHOTOS`, shuffle, compare, archived).
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `@/shared/day-modes`, `@/shared/sub-vibes`, `DialogSurface` (`history: true`)
 *
 * INVARIANTS & TRAPS:
 *   - Never re-export mode constants from this file; callers read `DAY_MODE_CATALOG` from `@/shared/day-modes` so dynamic chunk splitting holds.
 *   - Retains `id="mobile-occasion-title"`, `data-mode-tab`, and `history: true`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Sub-vibe counts disagree with stage deck -> `scopeFiltered` + `getSubVibesForMode()`
 *   - Compare/Archived transition flashes closed -> `transitionMobileDialog()` in `MobileWorkspace`
 */

export interface MobileOccasionSheetProps {
  open: boolean;
  onClose: () => void;
  mode: DayMode;
  outfits: ScoredOutfit[];
  totalBoardCount: number;
  subVibe: string;
  lookbookOnly: boolean;
  isShuffled: boolean;
  shortlistCount: number;
  archivedCount: number;
  onSelectMode: (mode: DayMode) => void;
  onSelectSubVibe: (vibe: string) => void;
  onToggleLookbookOnly: () => void;
  onToggleShuffle: () => void;
  onOpenCompare: () => void;
  onOpenArchived: () => void;
}

export function MobileOccasionSheet({
  open,
  onClose,
  mode,
  outfits,
  totalBoardCount,
  subVibe,
  lookbookOnly,
  isShuffled,
  shortlistCount,
  archivedCount,
  onSelectMode,
  onSelectSubVibe,
  onToggleLookbookOnly,
  onToggleShuffle,
  onOpenCompare,
  onOpenArchived,
}: MobileOccasionSheetProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open,
    onClose,
    initialFocusRef: closeRef,
    history: true,
  });

  const subVibes = useMemo(() => getSubVibesForMode(mode), [mode]);
  const scopeFiltered = useMemo(
    () => (lookbookOnly ? outfits.filter((o) => Boolean(o.lookbookImage)) : outfits),
    [outfits, lookbookOnly]
  );
  const lookbookReadyCount = useMemo(
    () => outfits.filter((o) => Boolean(o.lookbookImage)).length,
    [outfits]
  );

  if (!open) return null;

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
          aria-labelledby="mobile-occasion-title"
          className="w-full max-h-[88dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Sheet Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-occasion-title" className="dymo-punch">
              SYS.MODE // OCCASION &amp; BOARD FILTER
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close occasion and filter sheet"
              className="dymo-punch tap border border-[#090A0D]"
            >
              DONE [X]
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {/* === [2] 5 Occasion Mode Rows === */}
            <div role="tablist" aria-label="Day occasion modes" className="flex flex-col">
              {DAY_MODE_CATALOG.map((m) => {
                const active = mode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    data-mode-tab={m.id}
                    aria-selected={active}
                    onClick={() => {
                      onSelectMode(m.id);
                      onClose();
                    }}
                    className={`w-full min-h-[50px] px-3 py-2 border-b border-[var(--border-grid)] flex items-center justify-between gap-2 text-left ${
                      active
                        ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                        : "bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--bg-recessed)]"
                    }`}
                  >
                    <span className="min-w-0">
                      <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                        [{m.code}] {m.label}
                      </span>
                      <span
                        className={`block text-[0.6875rem] mt-0.5 ${
                          active ? "opacity-80" : "text-[var(--ink-secondary)]"
                        }`}
                      >
                        {m.mobileSub}
                      </span>
                    </span>
                    {active ? (
                      <span className="vinyl-sticker text-[0.625rem]">ACTIVE</span>
                    ) : (
                      <span className="text-xs opacity-60">-&gt;</span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* === [3] Board Refinements: Sub-Vibes, 1:1 Only, Shuffle, Compare & Archived === */}
            <div className="p-3 bg-[var(--bg-recessed)] space-y-2.5">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                BOARD REFINEMENTS ({totalBoardCount || outfits.length} RANKED LOOKS)
              </div>

              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Sub-vibe filter">
                {subVibes.map((sv) => {
                  const count = scopeFiltered.filter(sv.match).length;
                  if (sv.id !== "all" && count === 0) return null;
                  const active = subVibe === sv.id;
                  return (
                    <button
                      key={sv.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => onSelectSubVibe(sv.id)}
                      className="tab-secondary tap-dense px-2.5 py-1 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase"
                    >
                      {sv.label} [{count}]
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  aria-pressed={lookbookOnly}
                  onClick={onToggleLookbookOnly}
                  className={`tab-secondary tap-dense px-2.5 py-2 border border-[var(--border-strong)] flex items-center justify-between gap-2 text-[0.6875rem] font-bold uppercase ${
                    lookbookOnly ? "is-active" : ""
                  }`}
                >
                  <span>1:1 PHOTOS</span>
                  <span>{lookbookOnly ? `ON [${lookbookReadyCount}]` : "ALL"}</span>
                </button>

                <button
                  type="button"
                  aria-pressed={isShuffled}
                  onClick={onToggleShuffle}
                  className={`tab-secondary tap-dense px-2.5 py-2 border border-[var(--border-strong)] flex items-center justify-between gap-2 text-[0.6875rem] font-bold uppercase ${
                    isShuffled ? "is-active" : ""
                  }`}
                >
                  <span>SHUFFLE</span>
                  <span>{isShuffled ? "ON" : "OFF"}</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={shortlistCount === 0}
                  onClick={onOpenCompare}
                  className="action-cell tap-dense justify-center text-[0.6875rem]"
                >
                  COMPARE ★ [{shortlistCount}] -&gt;
                </button>

                <button
                  type="button"
                  onClick={onOpenArchived}
                  className="action-cell action-cell--crimson tap-dense justify-center text-[0.6875rem]"
                >
                  ARCHIVED [{archivedCount}] -&gt;
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

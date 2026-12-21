"use client";

import React from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStageActionDock
 *
 * OWNS:
 *   The single 3-cell hardware trigger row beneath the mobile Contact-Sheet
 *   Plate: `[DOSSIER · N] | WEAR TODAY -> | BRIEF`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx`
 *   - Siblings: `HeimdallActionBusy`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `data-mobile-dossier-trigger`, `data-mobile-wear-trigger`, and `data-mobile-brief-trigger` for `scripts/verify/mobile-layout.mjs`.
 *   - Exactly one `WEAR TODAY` CTA appears on the mobile Today screen.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Dock buttons stay disabled after error -> `setDockBusy(null)` in `finally`
 */
export function MobileStageActionDock({
  outfit,
  piecesCount,
  lockedCount,
  dossierOpen,
  dockBusy,
  setDockBusy,
  onOpenDossier,
  onWearOutfit,
}: {
  outfit: ScoredOutfit;
  piecesCount: number;
  lockedCount: number;
  dossierOpen: boolean;
  dockBusy: "wear" | "brief" | null;
  setDockBusy: (b: "wear" | "brief" | null) => void;
  onOpenDossier: () => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
}) {
  return (
    <div
      role="region"
      aria-label="Active look actions"
      className="shrink-0 grid grid-cols-[auto_minmax(0,1fr)_auto] gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]"
    >
      <button
        type="button"
        data-mobile-dossier-trigger=""
        aria-haspopup="dialog"
        aria-expanded={dossierOpen}
        onClick={onOpenDossier}
        className="tap min-h-[46px] px-2.5 bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center gap-1 whitespace-nowrap"
      >
        <span>DOSSIER · {piecesCount}</span>
        {lockedCount > 0 && (
          <span className="px-1 bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] text-[0.625rem]">
            {lockedCount}P
          </span>
        )}
      </button>

      <button
        type="button"
        data-mobile-wear-trigger=""
        disabled={dockBusy !== null}
        onClick={async () => {
          setDockBusy("wear");
          try {
            await onWearOutfit(outfit, false);
          } finally {
            setDockBusy(null);
          }
        }}
        className="tap min-h-[46px] px-3 action-cell action-cell--volt border-0 justify-center text-xs font-bold whitespace-nowrap"
      >
        {dockBusy === "wear" ? (
          <HeimdallActionBusy label="LOGGING" tone="volt" />
        ) : (
          "WEAR TODAY ->"
        )}
      </button>

      <button
        type="button"
        data-mobile-brief-trigger=""
        disabled={dockBusy !== null}
        onClick={async () => {
          setDockBusy("brief");
          try {
            await onWearOutfit(outfit, true);
          } finally {
            setDockBusy(null);
          }
        }}
        title="Log outfit without consuming shirt laundry wear budget"
        className="tap min-h-[46px] px-3 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap disabled:opacity-45"
      >
        {dockBusy === "brief" ? "..." : "BRIEF"}
      </button>
    </div>
  );
}

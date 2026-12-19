"use client";

import React, { useState } from "react";
import type { ScoredOutfit } from "@/types";

interface MobileOutfitActionDockProps {
  outfit: ScoredOutfit | null;
  rank: number;
  total: number;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
}

/**
 * HD-040 — sticky primary-action dock for the mobile Top-5 carousel.
 * Rendered as a sibling of the horizontal scroller (not inside it) so
 * `position: sticky; bottom: 0` pins to the main scrollport, not the rail.
 */
export function MobileOutfitActionDock({
  outfit,
  rank,
  total,
  onWearOutfit,
}: MobileOutfitActionDockProps) {
  const [busy, setBusy] = useState<"wear" | "brief" | null>(null);

  if (!outfit) return null;

  return (
    <div
      role="region"
      aria-label="Active look quick actions"
      className="sticky bottom-0 z-30 border-t border-b border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-1.5 flex items-center justify-between gap-1.5"
      style={{ bottom: "-1.5rem" }}
    >
      <div className="min-w-0 whitespace-nowrap" aria-live="polite" aria-atomic="true">
        <div className="text-[0.625rem] leading-tight uppercase tracking-[0.05em] text-[var(--ink-secondary)]">
          LOOK {String(rank).padStart(2, "0")} // {String(total).padStart(2, "0")}
        </div>
        <div className="text-xs font-bold uppercase tracking-[0.02em] text-[var(--ink-primary)]">
          {outfit.totalScore}% MATCH
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          disabled={busy !== null}
          onClick={async () => {
            setBusy("brief");
            try {
              await onWearOutfit(outfit, true);
            } finally {
              setBusy(null);
            }
          }}
          title="Log outfit without consuming shirt laundry wear budget"
          className="tap px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] disabled:opacity-40"
        >
          {busy === "brief" ? "..." : "BRIEF"}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={async () => {
            setBusy("wear");
            try {
              await onWearOutfit(outfit, false);
            } finally {
              setBusy(null);
            }
          }}
          className="tap px-2.5 border border-[#090A0D] bg-[var(--signal-volt)] text-[#090A0D] text-[0.6875rem] font-bold uppercase tracking-[0.04em] whitespace-nowrap disabled:opacity-40"
        >
          {busy === "wear" ? "LOGGING..." : "WEAR TODAY ->"}
        </button>
      </div>
    </div>
  );
}

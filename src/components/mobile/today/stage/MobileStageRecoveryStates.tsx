"use client";

import React from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { appendMediaVersion } from "@/shared/media-url";
import type { AtelierRouteState } from "@/shared/url-router";
import type { FocusedOutfitResolution } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStageRecoveryStates
 *
 * OWNS:
 *   Full-stage recovery screens for `focused_unavailable` deep links (HD-034
 *   parity: `RESTORE OUTFIT ->`, `CLEAR PINS ->`, laundry/mode redirects) and
 *   empty/missing-slot/casual-fallback wardrobe states.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx`
 *   - Siblings: `HeimdallActionBusy`, `@/shared/media-url`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves exact `RESTORE OUTFIT ->` and `CLEAR PINS ->` action labels asserted by `mobile-feature-parity.test.ts`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Archived deep link lacks restore button -> `canRestoreFocusedArchive` in `MobileWorkspace.tsx`
 */

const STATUS_TITLE_MAP: Record<FocusedOutfitResolution["status"], string> = {
  in_board: "IN BOARD",
  outside_top_limit: "OUTSIDE TOP 75",
  diversity_skipped: "DIVERSITY FILTERED",
  archived: "ARCHIVED COMBINATION",
  in_laundry: "GARMENT IN CARE",
  inactive_scope: "HIDDEN BY SCOPE",
  mode_or_weather_veto: "MODE / WEATHER FILTERED",
  pin_mismatch: "EXCLUDED BY PINS",
  not_found: "OUTFIT NOT FOUND",
};

export function MobileFocusedUnavailableState({
  focused,
  modeLabel,
  canRestoreFocusedArchive,
  restoringFocused,
  setRestoringFocused,
  onRestoreArchived,
  navigate,
}: {
  focused: FocusedOutfitResolution;
  modeLabel: string;
  canRestoreFocusedArchive: boolean;
  restoringFocused: boolean;
  setRestoringFocused: (v: boolean) => void;
  onRestoreArchived: (signatureHash: string) => Promise<void>;
  navigate: (
    patch: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState),
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
}) {
  const thumbSrc = appendMediaVersion(focused.lookbookImage, focused.lookbookVersion);

  return (
    <section className="flex-1 min-h-0 flex flex-col justify-center overflow-y-auto">
      <div className="swiss-cell chamber-halftone reg-mark text-center space-y-2.5 p-4">
        {thumbSrc && (
          <img
            src={thumbSrc}
            alt={focused.title || `Outfit #${focused.signatureHash.slice(0, 6)}`}
            className="w-20 h-28 mx-auto object-cover object-top border border-[var(--border-strong)] bg-[#090A0D]"
          />
        )}
        <div className="space-y-1">
          <div className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--signal-orange)]">
            DEEP LINK // #{focused.signatureHash.slice(0, 6)} // {STATUS_TITLE_MAP[focused.status]}
          </div>
          {focused.title && (
            <div className="font-display text-base font-bold text-[var(--ink-primary)]">
              {focused.title}
            </div>
          )}
          <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.05em]">
            {focused.reason || "This outfit is unavailable in the active board."}
          </p>
        </div>

        {focused.blockingGarments && focused.blockingGarments.length > 0 && (
          <div className="flex flex-wrap justify-center gap-1">
            {focused.blockingGarments.map((g) => (
              <span
                key={g.id}
                className="px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[0.6875rem] uppercase text-[var(--ink-primary)]"
              >
                {g.name} · {g.laundryState.replace(/_/g, " ")} · {g.status}
              </span>
            ))}
          </div>
        )}

        <div className="flex flex-wrap justify-center gap-1.5 pt-1">
          {focused.status === "archived" && canRestoreFocusedArchive && (
            <button
              type="button"
              disabled={restoringFocused}
              onClick={async () => {
                setRestoringFocused(true);
                try {
                  await onRestoreArchived(focused.signatureHash);
                } finally {
                  setRestoringFocused(false);
                }
              }}
              className="action-cell action-cell--volt tap-dense"
            >
              {restoringFocused ? (
                <HeimdallActionBusy label="RESTORING" tone="volt" />
              ) : (
                "RESTORE OUTFIT ->"
              )}
            </button>
          )}
          {focused.status === "archived" && (
            <button
              type="button"
              onClick={() => navigate({ archivedOpen: true })}
              className="action-cell tap-dense"
            >
              VIEW ARCHIVES
            </button>
          )}
          {focused.status === "in_laundry" && (
            <button
              type="button"
              onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })}
              className="action-cell action-cell--volt tap-dense"
            >
              CHECK CARE -&gt;
            </button>
          )}
          {focused.status === "mode_or_weather_veto" && focused.suggestedMode && (
            <button
              type="button"
              onClick={() =>
                navigate({
                  mode: focused.suggestedMode!,
                  vibe: "all",
                  outfit: focused.signatureHash,
                  look: 1,
                })
              }
              className="action-cell action-cell--volt tap-dense"
            >
              SWITCH TO {focused.suggestedMode.replace(/_/g, " ").toUpperCase()} -&gt;
            </button>
          )}
          {focused.status === "pin_mismatch" && (
            <button
              type="button"
              onClick={() => navigate({ locked: [], outfit: focused.signatureHash, look: 1 })}
              className="action-cell action-cell--volt tap-dense"
            >
              CLEAR PINS -&gt;
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate({ outfit: null, look: 1 })}
            className="action-cell tap-dense"
          >
            RETURN TO {modeLabel.toUpperCase()}
          </button>
        </div>
      </div>
    </section>
  );
}

export function MobileEmptyStageState({
  hasFilterScope,
  outfitsLength,
  garmentsCount,
  missingCoreSlots,
  hasCasualFallbackOutfits,
  hasFallbackTaggedInCloset,
  retagQueueCount,
  archivedCount,
  modeLabel,
  onClearShuffle,
  navigate,
}: {
  hasFilterScope: boolean;
  outfitsLength: number;
  garmentsCount: number;
  missingCoreSlots: string[];
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  retagQueueCount: number;
  archivedCount: number;
  modeLabel: string;
  onClearShuffle: () => void;
  navigate: (
    patch: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState),
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
}) {
  return (
    <section className="flex-1 min-h-0 flex flex-col justify-center">
      <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-5">
        <p className="text-xs font-semibold text-[var(--ink-primary)] uppercase tracking-[0.06em]">
          {hasFilterScope && outfitsLength > 0
            ? "NO LOOKS MATCH YOUR ACTIVE STAGE FILTERS."
            : garmentsCount === 0
              ? "YOUR CLOSET IS EMPTY — IMPORT PHOTOS OR A ZIP TO START."
              : missingCoreSlots.length > 0
                ? `MISSING CORE SLOTS: ${missingCoreSlots.join(" + ").toUpperCase()}.`
                : hasCasualFallbackOutfits
                  ? `ZERO FORMAL LOOKS FOR ${modeLabel.toUpperCase()} — WEEKEND LOOKS READY.`
                  : "NO CLEAN OUTFITS MATCH YOUR ACTIVE CONSTRAINTS."}
        </p>

        <div className="flex flex-wrap justify-center gap-2">
          {hasFilterScope && (
            <button
              type="button"
              onClick={() => {
                onClearShuffle();
                navigate({ locked: [], vibe: "all", photosOnly: false, outfit: null, look: 1 });
              }}
              className="action-cell action-cell--volt tap"
            >
              RESET STAGE FILTERS
            </button>
          )}
          {garmentsCount === 0 && (
            <button
              type="button"
              onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
              className="action-cell action-cell--volt tap"
            >
              IMPORT WARDROBE -&gt;
            </button>
          )}
          {(hasFallbackTaggedInCloset || retagQueueCount > 0) && (
            <button
              type="button"
              onClick={() => navigate({ tab: "queues", queueView: "retag" }, { scrollTop: true })}
              className="action-cell action-cell--volt tap"
            >
              VISION RE-TAG -&gt;
            </button>
          )}
          {missingCoreSlots.length > 0 && garmentsCount > 0 && (
            <button
              type="button"
              onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
              className="action-cell action-cell--cyan tap"
            >
              OPEN CLOSET -&gt;
            </button>
          )}
          {hasCasualFallbackOutfits && (
            <button
              type="button"
              onClick={() =>
                navigate({ mode: "casual_weekend", locked: [], outfit: null, look: 1 })
              }
              className="action-cell action-cell--volt tap"
            >
              SWITCH TO WEEKEND -&gt;
            </button>
          )}
          {archivedCount > 0 && (
            <button
              type="button"
              onClick={() => navigate({ archivedOpen: true })}
              className="action-cell action-cell--crimson tap"
            >
              ARCHIVES ({archivedCount})
            </button>
          )}
          <button
            type="button"
            onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })}
            className="action-cell tap"
          >
            CHECK CARE -&gt;
          </button>
        </div>
      </div>
    </section>
  );
}

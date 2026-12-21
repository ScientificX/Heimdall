"use client";

import React from "react";
import { DossierMetricsFold } from "@/components/mobile/today/dossier/DossierMetricsFold";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/dossier/DossierStudioAndMetrics
 *
 * OWNS:
 *   Secondary outfit actions (`BRIEF WEAR`, `SAVE`, `[+]/[-]`, `ARCH [X]`),
 *   1:1 Lookbook studio controls (`[REGEN 1:1]`, 2-step `DEL`, `semantic_twin`
 *   `RENDER 1:1 ->`), and folded OKLCH scoring meters inside `MobileOutfitDossierSheet`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileOutfitDossierSheet.tsx`
 *   - Siblings: `OutfitRenderActions`, `./DossierMetricsFold.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `semantic_twin` `RENDER 1:1 ->` upgrade path.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - `DEL` does not ask confirmation -> `confirmDelete` state passed from `MobileOutfitDossierSheet`
 *   - Twin upgrade button hidden -> `outfit.lookbookMatchType === "semantic_twin"` branch
 */

export type DossierBusyAction =
  | "wear"
  | "brief"
  | "regen"
  | "twin_render"
  | "twin_queue"
  | "delete"
  | "archive"
  | null;

export function DossierStudioAndMetrics({
  outfit,
  hasLookbook,
  isExactLookbook,
  showRegenBtn,
  liveGenEnabled,
  canDirectRender,
  isShortlisted,
  isQueuedForBake,
  isBakingInAntigravity,
  busyAction,
  setBusyAction,
  confirmDelete,
  setConfirmDelete,
  onClose,
  onToggleShortlist,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
}: {
  outfit: ScoredOutfit;
  hasLookbook: boolean;
  isExactLookbook: boolean;
  showRegenBtn: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  isShortlisted: boolean;
  isQueuedForBake: boolean;
  isBakingInAntigravity: boolean;
  busyAction: DossierBusyAction;
  setBusyAction: (a: DossierBusyAction) => void;
  confirmDelete: boolean;
  setConfirmDelete: (v: boolean) => void;
  onClose: () => void;
  onToggleShortlist?: (outfit: ScoredOutfit) => void;
  onWearOutfit?: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback?: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}) {
  const busy = busyAction !== null;

  return (
    <div className="p-2.5 space-y-2 bg-[var(--bg-panel)]">
      {/* === [1] Brief / Save / Feedback / Archive Row === */}
      <div className="flex flex-wrap items-center gap-1.5">
        {onWearOutfit && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusyAction("brief");
              try {
                await onWearOutfit(outfit, true);
                onClose();
              } finally {
                setBusyAction(null);
              }
            }}
            className="action-cell tap-dense flex-1 justify-center text-[0.6875rem]"
          >
            {busyAction === "brief" ? "LOGGING..." : "BRIEF WEAR"}
          </button>
        )}

        {onToggleShortlist && (
          <button
            type="button"
            aria-pressed={isShortlisted}
            onClick={() => onToggleShortlist(outfit)}
            className={`tab-secondary tap-dense px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
              isShortlisted ? "is-active" : ""
            }`}
          >
            {isShortlisted ? "★ SAVED" : "☆ SAVE"}
          </button>
        )}

        {onFeedback && (
          <>
            <button
              type="button"
              aria-label="Boost outfit affinity"
              onClick={() => void onFeedback(outfit, "boost")}
              className="action-cell tap-dense px-2.5 justify-center font-bold"
            >
              [+]
            </button>
            <button
              type="button"
              aria-label="Downrank outfit affinity"
              onClick={() => void onFeedback(outfit, "skip")}
              className="action-cell action-cell--crimson tap-dense px-2.5 justify-center font-bold"
            >
              [-]
            </button>
          </>
        )}

        {onArchiveOutfit && (
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusyAction("archive");
              try {
                await onArchiveOutfit(outfit);
                onClose();
              } finally {
                setBusyAction(null);
              }
            }}
            className="action-cell action-cell--crimson tap-dense px-2.5 text-[0.6875rem]"
          >
            {busyAction === "archive" ? "..." : "ARCH [X]"}
          </button>
        )}
      </div>

      {/* === [2] 1:1 Lookbook Studio / Twin Upgrade / Render Actions === */}
      {isExactLookbook ? (
        (showRegenBtn || onDeleteLookbook) && (
          <div className="pt-2 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-secondary)]">
              1:1 LOOKBOOK STUDIO
            </span>
            <div className="flex items-center gap-1.5">
              {showRegenBtn && onRegenerateOutfit && (
                <button
                  type="button"
                  disabled={busy || isBakingInAntigravity}
                  onClick={async () => {
                    setConfirmDelete(false);
                    setBusyAction("regen");
                    try {
                      await onRegenerateOutfit(outfit);
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="action-cell tap-dense text-[0.6875rem]"
                >
                  {isBakingInAntigravity ? (
                    <HeimdallActionBusy label="BAKING" tone="orange" />
                  ) : busyAction === "regen" ? (
                    <HeimdallActionBusy label="REGEN" tone="volt" />
                  ) : (
                    "[REGEN 1:1]"
                  )}
                </button>
              )}

              {onDeleteLookbook &&
                (confirmDelete ? (
                  <>
                    <button
                      type="button"
                      disabled={busy || isBakingInAntigravity}
                      onClick={async () => {
                        setBusyAction("delete");
                        try {
                          await onDeleteLookbook(outfit);
                          setConfirmDelete(false);
                        } finally {
                          setBusyAction(null);
                        }
                      }}
                      className="action-cell action-cell--crimson tap-dense text-[0.6875rem]"
                    >
                      {busyAction === "delete" ? "DELETING..." : "CONFIRM DEL [X]"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                      className="action-cell tap-dense text-[0.6875rem]"
                    >
                      CANCEL
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={busy || isBakingInAntigravity}
                    onClick={() => setConfirmDelete(true)}
                    className="action-cell action-cell--crimson tap-dense text-[0.6875rem]"
                  >
                    DEL
                  </button>
                ))}
            </div>
          </div>
        )
      ) : outfit.lookbookMatchType === "semantic_twin" && hasLookbook ? (
        ((canDirectRender || liveGenEnabled) || onQueueForBake) && (
          <div className="pt-2 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-secondary)]">
              TWIN PHOTO // UPGRADE TO 1:1
            </span>
            <div className="flex items-center gap-1.5">
              {(canDirectRender || liveGenEnabled) && (
                <button
                  type="button"
                  disabled={busy || isBakingInAntigravity}
                  onClick={async () => {
                    setBusyAction("twin_render");
                    try {
                      await (onDirectRender || onGenerateLiveLookbook)(outfit);
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="action-cell action-cell--volt tap-dense text-[0.6875rem]"
                >
                  {isBakingInAntigravity ? (
                    <HeimdallActionBusy label="BAKING" tone="orange" />
                  ) : busyAction === "twin_render" ? (
                    <HeimdallActionBusy label="RENDERING" tone="volt" />
                  ) : (
                    "RENDER 1:1 ->"
                  )}
                </button>
              )}
              {onQueueForBake && (
                <button
                  type="button"
                  disabled={busy || isQueuedForBake || isBakingInAntigravity}
                  onClick={async () => {
                    setBusyAction("twin_queue");
                    try {
                      await onQueueForBake(outfit);
                    } finally {
                      setBusyAction(null);
                    }
                  }}
                  className="action-cell tap-dense text-[0.6875rem]"
                >
                  {isQueuedForBake ? "[QUEUED]" : "+ QUEUE"}
                </button>
              )}
            </div>
          </div>
        )
      ) : (
        <div className="pt-2 border-t border-[var(--border-grid)]">
          <OutfitRenderActions
            outfit={outfit}
            liveGenEnabled={liveGenEnabled}
            canDirectRender={canDirectRender}
            isQueuedForBake={isQueuedForBake}
            isBakingInAntigravity={isBakingInAntigravity}
            onGenerateLiveLookbook={onGenerateLiveLookbook}
            onDirectRender={onDirectRender}
            onQueueForBake={onQueueForBake}
            surface="light"
            compact
          />
        </div>
      )}

      {/* === [3] Folded OKLCH Scoring Breakdown Meters === */}
      <DossierMetricsFold outfit={outfit} />
    </div>
  );
}

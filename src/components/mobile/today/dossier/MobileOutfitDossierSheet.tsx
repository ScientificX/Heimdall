"use client";

import React, { useEffect, useRef, useState } from "react";
import { DossierSpecimenList } from "@/components/mobile/today/dossier/DossierSpecimenList";
import {
  DossierStudioAndMetrics,
  type DossierBusyAction,
} from "@/components/mobile/today/dossier/DossierStudioAndMetrics";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { appendMediaVersion } from "@/shared/media-url";
import {
  buildOutfitEditorialHeadline,
  extractOutfitPieces,
  type LiveSlotSwapFeedback,
  type SwappableSlotRole,
} from "@/shared/sub-vibes";
import type { ScoredOutfit } from "@/types";

export type { LiveSlotSwapFeedback };

/**
 * @module components/mobile/today/dossier/MobileOutfitDossierSheet
 *
 * OWNS:
 *   Pull-up `~68dvh` Tyvek Specimen Dossier sheet shell (`DialogSurface`,
 *   `history: true`) with live `40×48` header preview and `WEAR ->` trigger.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx` & `MobilePlanView.tsx` (dynamically imported)
 *   - Siblings: `./DossierSpecimenList.tsx`, `./DossierStudioAndMetrics.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Uses a flat unblurred `bg-[#090A0D]/42` scrim so the upper portrait remains visible during live `[SWAP]` taps.
 *   - Retains `id="mobile-dossier-title"` and `history: true`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Live swap feedback banner missing -> `swapFeedback` prop from `useMobileStageController`
 *   - Garment row swap/pin issue -> `./DossierSpecimenList.tsx`
 *   - Regen / delete / metrics issue -> `./DossierStudioAndMetrics.tsx`
 */

export interface MobileOutfitDossierSheetProps {
  open: boolean;
  onClose: () => void;
  outfit: ScoredOutfit | null;
  rank: number;
  headerPrefix?: string;
  showStagePeekHint?: boolean;
  lockedIds?: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  isShortlisted?: boolean;
  isQueuedForBake: boolean;
  isBakingInAntigravity: boolean;
  swapFeedback?: LiveSlotSwapFeedback | null;
  onToggleLock?: (id: string) => void;
  onSwapSlot?: (slotKey: SwappableSlotRole, currentItemId: string) => void;
  onToggleShortlist?: (outfit: ScoredOutfit) => void;
  onWearOutfit?: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback?: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

export function MobileOutfitDossierSheet({
  open,
  onClose,
  outfit,
  rank,
  headerPrefix,
  showStagePeekHint = true,
  lockedIds = [],
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  isShortlisted = false,
  isQueuedForBake,
  isBakingInAntigravity,
  swapFeedback = null,
  onToggleLock,
  onSwapSlot,
  onToggleShortlist,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
}: MobileOutfitDossierSheetProps) {
  const { openLightbox } = useImageLightbox();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: open && Boolean(outfit),
    onClose,
    initialFocusRef: closeButtonRef,
    history: true,
  });

  const [busyAction, setBusyAction] = useState<DossierBusyAction>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [outfit?.signatureHash, outfit?.lookbookId, open]);

  if (!open || !outfit) return null;

  const pieces = extractOutfitPieces(outfit);
  const headline = buildOutfitEditorialHeadline(outfit);
  const lookbookSrc = appendMediaVersion(outfit.lookbookImage, outfit.lookbookVersion);
  const hasLookbook = Boolean(lookbookSrc);
  const isExactLookbook =
    outfit.lookbookMatchType === "exact" &&
    hasLookbook &&
    !outfit.garmentIds.includes("sim_candidate");
  const showRegenBtn = Boolean(
    isExactLookbook && onRegenerateOutfit && (canDirectRender || liveGenEnabled)
  );
  const busy = busyAction !== null;

  const heroPiece =
    outfit.slots.outerwear ||
    outfit.slots.blazer ||
    outfit.slots.midLayer ||
    outfit.slots.baseTop;
  const miniPreviewSrc =
    lookbookSrc || (studioCutoutDefault ? heroPiece.cutoutImage : heroPiece.cardImage);

  const frameLabel = headerPrefix || `FRM ${String(rank).padStart(2, "0")}`;

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex flex-col justify-between bg-[#090A0D]/42"
        onClick={onClose}
      >
        <div className="pt-safe px-3 pt-12 flex items-start justify-between pointer-events-none">
          {showStagePeekHint && (
            <span className="border border-[var(--signal-volt)] bg-[#090A0D] text-[#F2F4F0] px-2 py-0.5 text-[0.625rem] font-bold uppercase tracking-[0.06em]">
              STAGE UPDATES LIVE · TAP PORTRAIT TO CLOSE
            </span>
          )}
        </div>

        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-dossier-title"
          className="w-full max-h-[68dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Sheet Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-dossier-title" className="dymo-punch truncate">
              {frameLabel} // SPECIMEN DOSSIER · #{outfit.signatureHash.slice(0, 6)}
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close outfit specimen dossier"
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>

          {/* === [2] Live 40x48 Preview Strip + Direct WEAR -> === */}
          <div className="shrink-0 px-2.5 py-2 bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] flex items-center gap-2.5">
            <button
              type="button"
              onClick={() =>
                openLightbox({
                  src: miniPreviewSrc,
                  alt: headline,
                  title: headline,
                  subtitle: `${outfit.totalScore}% MATCH · PEEL ${outfit.peeledScore}`,
                  badge: `${frameLabel} // INSPECT`,
                  surface: hasLookbook || !studioCutoutDefault ? "dark" : "light",
                })
              }
              className={`w-10 h-12 border border-[#090A0D] shrink-0 overflow-hidden grid place-items-center ${
                hasLookbook ? "bg-[#090A0D]" : "bg-[var(--bg-tyvek)] p-0.5"
              }`}
              title="Zoom look preview"
            >
              <img
                src={miniPreviewSrc}
                alt={headline}
                className={
                  hasLookbook
                    ? "w-full h-full object-cover object-top"
                    : `w-full h-full object-contain ${studioCutoutDefault ? "cutout-multiply" : ""}`
                }
              />
            </button>

            <div className="min-w-0 flex-1">
              <div className="font-editorial text-base leading-tight text-[var(--ink-primary)] truncate">
                {headline}
              </div>
              <div className="text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5 tabular-nums truncate">
                <strong className="text-[var(--ink-primary)]">{outfit.totalScore}% MATCH</strong> ·
                PEEL {outfit.peeledScore} · ΔL {outfit.breakdown.oklchDeltaL.toFixed(2)} ·{" "}
                {isExactLookbook ? "1:1 EXACT" : hasLookbook ? "TWIN" : `${pieces.length} PCS`}
              </div>
            </div>

            {onWearOutfit && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusyAction("wear");
                  try {
                    await onWearOutfit(outfit, false);
                    onClose();
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="tap-dense px-2.5 py-1.5 border border-[#090A0D] bg-[var(--signal-volt)] text-[#090A0D] text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap shrink-0 disabled:opacity-45"
              >
                {busyAction === "wear" ? "..." : "WEAR ->"}
              </button>
            )}
          </div>

          {swapFeedback && (
            <div
              role="status"
              aria-live="polite"
              className={`shrink-0 px-3 py-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] border-b border-[#090A0D] ${
                swapFeedback.tone === "orange"
                  ? "bg-[var(--signal-orange)] text-[#090A0D]"
                  : "bg-[#090A0D] text-[#C8FF00]"
              }`}
            >
              // {swapFeedback.note}
            </div>
          )}

          {/* === [3] Scrollable Tyvek Garment Dossier & Studio/Metrics === */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {outfit.whyItWorks[0] && (
              <div className="px-3 py-1.5 bg-[var(--bg-panel)] border-b border-[var(--border-grid)] text-[0.6875rem] text-[var(--ink-secondary)]">
                {outfit.whyItWorks[0]}
              </div>
            )}

            <DossierSpecimenList
              pieces={pieces}
              lockedIds={lockedIds}
              studioCutoutDefault={studioCutoutDefault}
              swapFeedback={swapFeedback}
              onSwapSlot={onSwapSlot}
              onToggleLock={onToggleLock}
            />

            <DossierStudioAndMetrics
              outfit={outfit}
              hasLookbook={hasLookbook}
              isExactLookbook={isExactLookbook}
              showRegenBtn={showRegenBtn}
              liveGenEnabled={liveGenEnabled}
              canDirectRender={canDirectRender}
              isShortlisted={isShortlisted}
              isQueuedForBake={isQueuedForBake}
              isBakingInAntigravity={isBakingInAntigravity}
              busyAction={busyAction}
              setBusyAction={setBusyAction}
              confirmDelete={confirmDelete}
              setConfirmDelete={setConfirmDelete}
              onClose={onClose}
              onToggleShortlist={onToggleShortlist}
              onWearOutfit={onWearOutfit}
              onFeedback={onFeedback}
              onArchiveOutfit={onArchiveOutfit}
              onGenerateLiveLookbook={onGenerateLiveLookbook}
              onDirectRender={onDirectRender}
              onRegenerateOutfit={onRegenerateOutfit}
              onDeleteLookbook={onDeleteLookbook}
              onQueueForBake={onQueueForBake}
            />
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

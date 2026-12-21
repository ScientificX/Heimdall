"use client";

import React, { type RefObject } from "react";
import { MobileStageSlide } from "@/components/mobile/today/stage/MobileStageSlide";
import { resolveMobileCarouselIndex } from "@/shared/deck-selection";
import { getDegradedBadgeInfo } from "@/shared/media-url";
import { isSlideInVirtualWindow, type VirtualStageWindow } from "@/shared/mobile-stage";
import { buildOutfitEditorialHeadline, extractOutfitPieces } from "@/shared/sub-vibes";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStagePlate
 *
 * OWNS:
 *   The darkroom Contact-Sheet Plate framing the film-rebate header, virtualized
 *   horizontal snap track, and bottom editorial swatch caption.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx`
 *   - Siblings: `./MobileStageSlide.tsx`, `@/shared/deck-selection`, `@/shared/mobile-stage`
 *
 * INVARIANTS & TRAPS:
 *   - Only slides inside `virtualWin` mount images so 75-look swiping avoids 300-image decode bursts.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Swipe desyncs frame counter -> `onScroll` -> `resolveMobileCarouselIndex()`
 *   - Slide rendering / zoom issue -> `./MobileStageSlide.tsx`
 */
export function MobileStagePlate({
  scrollerRef,
  stageSlides,
  activeDeckLength,
  resolvedIndex,
  activeHash,
  displayTotal,
  boardReady,
  isOffDeckFocus,
  currentOutfit,
  virtualWin,
  lockedIds,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  bakeQueueHashes,
  activeBakingHashes,
  preferCutoutsHash,
  setPreferCutoutsHash,
  stageRenderBusyHash,
  setStageRenderBusyHash,
  onSetActiveSlide,
  onStepToIndex,
  onEnsureBoard,
  onOpenDossier,
  onGenerateLiveLookbook,
  onQueueForBake,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>;
  stageSlides: ScoredOutfit[];
  activeDeckLength: number;
  resolvedIndex: number;
  activeHash: string | null;
  displayTotal: number;
  boardReady: boolean;
  isOffDeckFocus: boolean;
  currentOutfit: ScoredOutfit | null;
  virtualWin: VirtualStageWindow;
  lockedIds: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  preferCutoutsHash: string | null;
  setPreferCutoutsHash: React.Dispatch<React.SetStateAction<string | null>>;
  stageRenderBusyHash: string | null;
  setStageRenderBusyHash: React.Dispatch<React.SetStateAction<string | null>>;
  onSetActiveSlide: (idx: number, hash: string | null) => void;
  onStepToIndex: (nextIndex: number) => void;
  onEnsureBoard: () => void;
  onOpenDossier: () => void;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake: (outfit: ScoredOutfit) => Promise<void>;
}) {
  const activePieces = currentOutfit ? extractOutfitPieces(currentOutfit) : [];
  const activeHeadline = currentOutfit ? buildOutfitEditorialHeadline(currentOutfit) : "";
  const activeHasLookbook = Boolean(currentOutfit?.lookbookImage);
  const activeCutoutMode =
    !activeHasLookbook ||
    (currentOutfit !== null && preferCutoutsHash === currentOutfit.signatureHash);
  const activeDegraded =
    currentOutfit?.lookbookMatchType === "exact" && activeHasLookbook
      ? getDegradedBadgeInfo(currentOutfit.lookbookRenderMeta)
      : null;

  return (
    <div className="flex-1 min-h-0 border border-[var(--border-strong)] bg-[#090A0D] flex flex-col overflow-hidden">
      {/* === [1] Film-Rebate Header: FRM counter, < > steppers, 1:1/TWIN/CUTOUTS === */}
      <div className="contact-frame__rebate shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="text-[#F2F4F0] font-bold tabular-nums whitespace-nowrap"
            aria-live="polite"
            aria-atomic="true"
          >
            {isOffDeckFocus
              ? `LINK / ${String(displayTotal).padStart(2, "0")}`
              : `FRM ${String(resolvedIndex + 1).padStart(2, "0")} / ${String(displayTotal).padStart(2, "0")}`}
          </span>

          {activeDeckLength > 1 && (
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                data-mobile-prev-look=""
                aria-label="Previous look"
                disabled={resolvedIndex <= 0}
                onClick={() => onStepToIndex(resolvedIndex - 1)}
                className="tap-dense px-2 border border-[#3B414F] bg-[#101217] text-[#F2F4F0] font-bold disabled:opacity-35"
              >
                &lt;
              </button>
              <button
                type="button"
                data-mobile-next-look=""
                aria-label="Next look"
                disabled={
                  resolvedIndex >= activeDeckLength - 1 &&
                  (boardReady || activeDeckLength >= displayTotal)
                }
                onClick={() => {
                  if (
                    resolvedIndex >= activeDeckLength - 1 &&
                    !boardReady &&
                    displayTotal > activeDeckLength
                  ) {
                    onEnsureBoard();
                    return;
                  }
                  onStepToIndex(resolvedIndex + 1);
                }}
                className="tap-dense px-2 border border-[#3B414F] bg-[#101217] text-[#F2F4F0] font-bold disabled:opacity-35"
              >
                &gt;
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {activeDegraded && (
            <span
              className={`vinyl-sticker ${activeDegraded.toneClass} text-[0.625rem]`}
              title={activeDegraded.title}
            >
              {activeDegraded.label}
            </span>
          )}
          {activeHasLookbook ? (
            currentOutfit?.lookbookMatchType === "exact" ? (
              <span className="vinyl-sticker text-[0.625rem]">1:1 EXACT</span>
            ) : (
              <>
                <span className="dymo-punch border border-[#3B414F] text-[0.625rem]">TWIN</span>
                {(canDirectRender || liveGenEnabled) && currentOutfit && (
                  <button
                    type="button"
                    disabled={
                      stageRenderBusyHash === currentOutfit.signatureHash ||
                      activeBakingHashes.includes(currentOutfit.signatureHash)
                    }
                    onClick={async () => {
                      setStageRenderBusyHash(currentOutfit.signatureHash);
                      try {
                        await onGenerateLiveLookbook(currentOutfit);
                      } finally {
                        setStageRenderBusyHash(null);
                      }
                    }}
                    title="Render an exact 1:1 portrait directly"
                    className="tap-dense px-2 border border-[#C8FF00] bg-[#090A0D] text-[#C8FF00] hover:bg-[#C8FF00] hover:text-[#090A0D] text-[0.6875rem] font-bold uppercase whitespace-nowrap disabled:opacity-45"
                  >
                    {stageRenderBusyHash === currentOutfit.signatureHash ||
                    activeBakingHashes.includes(currentOutfit.signatureHash)
                      ? "1:1..."
                      : "1:1 ->"}
                  </button>
                )}
              </>
            )
          ) : currentOutfit ? (
            <span className="vinyl-sticker text-[0.625rem]">{currentOutfit.totalScore}%</span>
          ) : null}

          {activeHasLookbook && currentOutfit && (
            <button
              type="button"
              onClick={() =>
                setPreferCutoutsHash((prev) =>
                  prev === currentOutfit.signatureHash ? null : currentOutfit.signatureHash
                )
              }
              className={`tap-dense px-2 border text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                activeCutoutMode
                  ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                  : "border-[#3B414F] bg-[#101217] text-[#F2F4F0]"
              }`}
            >
              {activeCutoutMode ? "[PHOTO]" : "[CUTOUTS]"}
            </button>
          )}
        </div>
      </div>

      {/* === [2] Virtualized Horizontal Snap Track === */}
      <div
        ref={scrollerRef}
        role="region"
        aria-roledescription="carousel"
        aria-label="Today ranked looks"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            onStepToIndex(resolvedIndex - 1);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            onStepToIndex(resolvedIndex + 1);
          } else if (e.key === "Home") {
            e.preventDefault();
            onStepToIndex(0);
          } else if (e.key === "End") {
            e.preventDefault();
            onStepToIndex(activeDeckLength - 1);
          }
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientWidth <= 0 || activeDeckLength === 0) return;
          const idx = resolveMobileCarouselIndex(
            el.scrollLeft,
            el.clientWidth,
            0,
            activeDeckLength
          );
          const nextHash = stageSlides[idx]?.signatureHash ?? null;
          if (idx !== resolvedIndex || nextHash !== activeHash) {
            onSetActiveSlide(idx, nextHash);
          }
        }}
        className="flex-1 min-h-0 flex overflow-x-auto snap-x snap-mandatory no-scrollbar focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)]"
      >
        {stageSlides.map((slideOutfit, sIdx) => {
          const isBaking = activeBakingHashes.includes(slideOutfit.signatureHash);
          return (
            <MobileStageSlide
              key={slideOutfit.signatureHash}
              slideOutfit={slideOutfit}
              sIdx={sIdx}
              displayTotal={displayTotal}
              hydrated={isOffDeckFocus || isSlideInVirtualWindow(sIdx, virtualWin)}
              preferCutouts={preferCutoutsHash === slideOutfit.signatureHash}
              studioCutoutDefault={studioCutoutDefault}
              liveGenEnabled={liveGenEnabled}
              canDirectRender={canDirectRender}
              isQueuedForBake={bakeQueueHashes.includes(slideOutfit.signatureHash)}
              isBaking={isBaking}
              isRendering={stageRenderBusyHash === slideOutfit.signatureHash || isBaking}
              setStageRenderBusyHash={setStageRenderBusyHash}
              onGenerateLiveLookbook={onGenerateLiveLookbook}
              onQueueForBake={onQueueForBake}
            />
          );
        })}
      </div>

      {/* === [3] Bottom Editorial & Swatch Caption (Opens Dossier) === */}
      {currentOutfit && (
        <button
          type="button"
          onClick={onOpenDossier}
          className="shrink-0 w-full text-left bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t border-[var(--border-grid)] px-2.5 py-2 hover:bg-[var(--bg-recessed)]"
        >
          <div className="font-editorial text-lg leading-tight text-[var(--ink-primary)] truncate">
            {activeHeadline}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]">
            <span className="inline-flex items-center gap-1.5 min-w-0 tabular-nums">
              <strong className="text-[var(--ink-primary)]">
                {currentOutfit.totalScore}% MATCH
              </strong>
              <span>· PEEL {currentOutfit.peeledScore}</span>
              <span className="inline-flex items-center gap-1 ml-0.5">
                {activePieces.map(({ item }) => {
                  const pinned = lockedIds.includes(item.id);
                  return (
                    <span
                      key={item.id}
                      aria-hidden="true"
                      className={`inline-block w-2.5 h-2.5 border border-[#090A0D] ${
                        pinned ? "outline outline-2 outline-[var(--signal-volt)]" : ""
                      }`}
                      style={{ backgroundColor: item.dominantHex }}
                    />
                  );
                })}
              </span>
              {currentOutfit.cautions.length > 0 && (
                <span className="px-1 bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D] font-bold">
                  [!{currentOutfit.cautions.length}]
                </span>
              )}
            </span>
            <span className="font-bold text-[var(--ink-primary)] shrink-0">SPEC [▲]</span>
          </div>
        </button>
      )}
    </div>
  );
}

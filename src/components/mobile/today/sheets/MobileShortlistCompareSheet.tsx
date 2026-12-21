"use client";

import React, { useRef, useState } from "react";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { appendMediaVersion } from "@/shared/media-url";
import { buildOutfitEditorialHeadline, extractOutfitPieces } from "@/shared/sub-vibes";
import type { DayMode, ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/sheets/MobileShortlistCompareSheet
 *
 * OWNS:
 *   2-column shortlisted outfit comparison sheet (`DialogSurface`, `history: true`)
 *   opened dynamically from `MobileTodayStage` when `?compare=1`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileTodayStage.tsx` (dynamically imported)
 *   - Siblings: `OutfitRenderActions`, `useImageLightbox`, `@/shared/sub-vibes`
 *
 * INVARIANTS & TRAPS:
 *   - Keeps `history: true` so Back closes the comparison sheet cleanly.
 *   - Uses `grid-cols-3` for cutout plates with more than 4 garments so 5–6 piece outfits fit cleanly.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Cutout plate overflows column -> `pieces.length > 4 ? "grid-cols-3" : "grid-cols-2"`
 */

export interface MobileShortlistCompareSheetProps {
  open: boolean;
  onClose: () => void;
  mode: DayMode;
  shortlistedOutfits: ScoredOutfit[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  onClearShortlist: () => void;
  onRemoveShortlist: (outfit: ScoredOutfit) => void;
  onFocusOutfit: (signatureHash: string) => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

export function MobileShortlistCompareSheet({
  open,
  onClose,
  mode,
  shortlistedOutfits,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  bakeQueueHashes,
  activeBakingHashes,
  onClearShortlist,
  onRemoveShortlist,
  onFocusOutfit,
  onWearOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onQueueForBake,
}: MobileShortlistCompareSheetProps) {
  const { openLightbox } = useImageLightbox();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: open && shortlistedOutfits.length > 0,
    onClose,
    initialFocusRef: closeRef,
    history: true,
  });
  const [wearingHash, setWearingHash] = useState<string | null>(null);

  if (!open || shortlistedOutfits.length === 0) return null;

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/80"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-compare-title"
          className="w-full max-h-[90dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Compare Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-compare-title" className="dymo-punch">
              SYS.COMPARE // SHORTLIST ({shortlistedOutfits.length})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={onClearShortlist}
                className="dymo-punch tap-dense border border-[#090A0D]"
              >
                CLEAR
              </button>
              <button
                ref={closeRef}
                type="button"
                onClick={onClose}
                aria-label="Close shortlist comparison"
                className="dymo-punch tap border border-[#090A0D]"
              >
                CLOSE [X]
              </button>
            </div>
          </div>

          {/* === [2] 2-Column Shortlisted Outfit Matrix === */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain grid grid-cols-2 gap-[1px] bg-[var(--border-grid)]">
            {shortlistedOutfits.map((so) => {
              const lbSrc = appendMediaVersion(so.lookbookImage, so.lookbookVersion);
              const pieces = extractOutfitPieces(so);
              const title = buildOutfitEditorialHeadline(so);
              return (
                <div
                  key={so.signatureHash}
                  className="bg-[var(--bg-panel)] flex flex-col justify-between min-w-0"
                >
                  <div>
                    <div className="relative aspect-[3/4] bg-[#090A0D] border-b border-[var(--border-grid)] overflow-hidden">
                      {lbSrc ? (
                        <img
                          src={lbSrc}
                          alt={title}
                          onClick={() =>
                            openLightbox({
                              src: lbSrc,
                              alt: title,
                              title,
                              subtitle: `SHORTLIST // ${so.totalScore}% MATCH`,
                              badge: "SYS.COMPARE // 1:1 LOOKBOOK",
                              surface: "dark",
                            })
                          }
                          className="w-full h-full object-cover object-top"
                        />
                      ) : (
                        <div
                          className={`stock-tyvek grid ${
                            pieces.length > 4 ? "grid-cols-3" : "grid-cols-2"
                          } gap-1 p-2 specimen-well border-0 w-full h-full items-center`}
                        >
                          {pieces.map(({ item }) => {
                            const src = studioCutoutDefault ? item.cutoutImage : item.cardImage;
                            return (
                              <img
                                key={item.id}
                                src={src}
                                alt={item.name}
                                className={`h-16 w-auto mx-auto object-contain ${
                                  studioCutoutDefault ? "cutout-multiply" : ""
                                }`}
                              />
                            );
                          })}
                        </div>
                      )}
                      <span className="vinyl-sticker absolute top-1.5 left-1.5 text-[0.625rem]">
                        {so.totalScore}%
                      </span>
                      <button
                        type="button"
                        aria-label="Remove from shortlist"
                        onClick={() => onRemoveShortlist(so)}
                        className="tap-dense absolute top-0 right-0 px-2 bg-[#090A0D] text-[#F2F4F0] border-l border-b border-[var(--border-grid)] text-[0.6875rem] font-bold"
                      >
                        [X]
                      </button>
                    </div>

                    <div className="p-2 space-y-1">
                      <div className="font-editorial text-sm leading-tight truncate">{title}</div>
                      {pieces.slice(0, 3).map(({ item }) => (
                        <div
                          key={item.id}
                          className="text-[0.6875rem] text-[var(--ink-secondary)] truncate"
                        >
                          // {item.name}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="p-2 pt-0 space-y-1.5">
                    <OutfitRenderActions
                      outfit={so}
                      liveGenEnabled={liveGenEnabled}
                      canDirectRender={canDirectRender}
                      isQueuedForBake={bakeQueueHashes.includes(so.signatureHash)}
                      isBakingInAntigravity={activeBakingHashes.includes(so.signatureHash)}
                      onGenerateLiveLookbook={onGenerateLiveLookbook}
                      onDirectRender={onDirectRender}
                      onQueueForBake={onQueueForBake}
                      surface="dark"
                      compact
                    />
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={wearingHash !== null}
                        onClick={async () => {
                          setWearingHash(so.signatureHash);
                          try {
                            await onWearOutfit(so, mode === "evening_drinks");
                            onClose();
                          } finally {
                            setWearingHash(null);
                          }
                        }}
                        className="action-cell action-cell--volt tap-dense flex-1 justify-center text-[0.6875rem]"
                      >
                        {wearingHash === so.signatureHash ? "..." : "WEAR ->"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onFocusOutfit(so.signatureHash);
                          onClose();
                        }}
                        className="action-cell tap-dense justify-center text-[0.6875rem]"
                      >
                        VIEW
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

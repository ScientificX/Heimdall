"use client";

import React from "react";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { HeimdallFrameScanner } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { appendMediaVersion } from "@/shared/media-url";
import { buildOutfitEditorialHeadline, extractOutfitPieces } from "@/shared/sub-vibes";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/stage/MobileStageSlide
 *
 * OWNS:
 *   Individual virtualized horizontal carousel slide rendered inside
 *   `MobileStagePlate`: either full-bleed `1:1` lookbook portrait or `2×2`/`3×N`
 *   `.stock-tyvek` cutout grid with inline `OutfitRenderActions`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileStagePlate.tsx`
 *   - Siblings: `OutfitRenderActions`, `HeimdallFrameScanner`, `useImageLightbox`
 *
 * INVARIANTS & TRAPS:
 *   - Slides outside the virtual window render an empty darkroom shell (`hydrated=false`) to avoid decoding 75 lookbooks simultaneously.
 *   - Cutout plates switch to `grid-cols-3` when `slidePieces.length > 4` so footwear is never clipped.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Portrait fails to zoom on tap -> `openLightbox` click/key handlers
 *   - Blank slide stuck while visible -> `hydrated` flag from `resolveVirtualStageWindow()`
 */
export function MobileStageSlide({
  slideOutfit,
  sIdx,
  displayTotal,
  hydrated,
  preferCutouts,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  isQueuedForBake,
  isBaking,
  isRendering,
  setStageRenderBusyHash,
  onGenerateLiveLookbook,
  onQueueForBake,
}: {
  slideOutfit: ScoredOutfit;
  sIdx: number;
  displayTotal: number;
  hydrated: boolean;
  preferCutouts: boolean;
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  isQueuedForBake: boolean;
  isBaking: boolean;
  isRendering: boolean;
  setStageRenderBusyHash: (hash: string | null) => void;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake: (outfit: ScoredOutfit) => Promise<void>;
}) {
  const { openLightbox } = useImageLightbox();
  const lbSrc = appendMediaVersion(slideOutfit.lookbookImage, slideOutfit.lookbookVersion);
  const slideShowCutouts = !lbSrc || preferCutouts;
  const slidePieces = hydrated ? extractOutfitPieces(slideOutfit) : [];
  const slideTitle = hydrated ? buildOutfitEditorialHeadline(slideOutfit) : "";

  return (
    <div
      role="group"
      aria-roledescription="slide"
      aria-label={`Look ${sIdx + 1} of ${displayTotal}`}
      className="w-full h-full shrink-0 snap-center flex flex-col min-h-0 overflow-hidden"
    >
      {!hydrated ? (
        <div className="flex-1 min-h-0 bg-[#090A0D]" />
      ) : !slideShowCutouts && lbSrc ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() =>
            openLightbox({
              src: lbSrc,
              alt: `Full-body lookbook #${sIdx + 1}`,
              title: slideTitle,
              subtitle: `${slideOutfit.totalScore}% MATCH · PEEL ${slideOutfit.peeledScore} · #${slideOutfit.signatureHash.slice(0, 6)}`,
              badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // 1:1 LOOKBOOK`,
              surface: "dark",
            })
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openLightbox({
                src: lbSrc,
                alt: `Full-body lookbook #${sIdx + 1}`,
                title: slideTitle,
                subtitle: `${slideOutfit.totalScore}% MATCH · PEEL ${slideOutfit.peeledScore} · #${slideOutfit.signatureHash.slice(0, 6)}`,
                badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // 1:1 LOOKBOOK`,
                surface: "dark",
              });
            }
          }}
          className="relative flex-1 min-h-0 w-full bg-[#090A0D] overflow-hidden cursor-zoom-in"
        >
          <img
            src={lbSrc}
            alt={`Full-body lookbook #${sIdx + 1}`}
            loading={sIdx <= 1 ? "eager" : "lazy"}
            fetchPriority={sIdx === 0 ? "high" : undefined}
            decoding="async"
            className="w-full h-full object-cover object-top"
          />
          <HeimdallFrameScanner active={isRendering} mode={isBaking ? "bake" : "render"} />
          <span className="absolute bottom-2 right-2 px-2 py-0.5 bg-[#090A0D]/90 border border-[#3B414F] text-[#F2F4F0] text-[0.6875rem] font-bold uppercase tracking-[0.06em]">
            [+] ZOOM
          </span>
        </div>
      ) : (
        <div className="stock-tyvek flex-1 min-h-0 w-full p-2 flex flex-col justify-between gap-2 overflow-hidden">
          <div
            className={`relative flex-1 min-h-0 grid ${
              slidePieces.length > 4 ? "grid-cols-3" : "grid-cols-2"
            } gap-[1px] bg-[#B5B8B0] border border-[#B5B8B0]`}
          >
            <HeimdallFrameScanner active={isRendering} mode={isBaking ? "bake" : "render"} />
            {slidePieces.map(({ role, item }) => {
              const pieceSrc = studioCutoutDefault ? item.cutoutImage : item.cardImage;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() =>
                    openLightbox({
                      src: pieceSrc,
                      alt: item.name,
                      title: item.name,
                      subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                      badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // SPECIMEN`,
                      surface: studioCutoutDefault ? "light" : "dark",
                    })
                  }
                  className="specimen-well border-0 p-1.5 flex flex-col items-center justify-center min-h-0 overflow-hidden"
                >
                  <img
                    src={pieceSrc}
                    alt={item.name}
                    loading="lazy"
                    decoding="async"
                    className={`max-h-[82%] w-auto object-contain ${
                      studioCutoutDefault ? "cutout-multiply" : ""
                    }`}
                  />
                  <span className="mt-1 text-[0.6875rem] uppercase tracking-[0.06em] text-[#4A505C] font-semibold truncate max-w-full">
                    {role} [+]
                  </span>
                </button>
              );
            })}
          </div>

          {!lbSrc && (
            <OutfitRenderActions
              outfit={slideOutfit}
              liveGenEnabled={liveGenEnabled}
              canDirectRender={canDirectRender}
              isQueuedForBake={isQueuedForBake}
              isBakingInAntigravity={isBaking}
              onGenerateLiveLookbook={onGenerateLiveLookbook}
              onDirectRender={onGenerateLiveLookbook}
              onQueueForBake={onQueueForBake}
              onBusyChange={(b) => setStageRenderBusyHash(b ? slideOutfit.signatureHash : null)}
              surface="light"
              compact
            />
          )}
        </div>
      )}
    </div>
  );
}

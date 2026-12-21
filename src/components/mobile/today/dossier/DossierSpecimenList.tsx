"use client";

import React from "react";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import type { LiveSlotSwapFeedback, OutfitPieceEntry, SwappableSlotRole } from "@/shared/sub-vibes";

/**
 * @module components/mobile/today/dossier/DossierSpecimenList
 *
 * OWNS:
 *   `.stock-tyvek` garment rows inside `MobileOutfitDossierSheet`, including
 *   `[SWAP]`, `[PIN]`, and `SWAPPED` / `AUTO-PAIRED` live swap delta badges.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileOutfitDossierSheet.tsx`
 *   - Siblings: `useImageLightbox`, `@/shared/sub-vibes`
 *
 * INVARIANTS & TRAPS:
 *   - Pinned rows hide `[SWAP]` and receive high-contrast locked border styling so users cannot accidentally swap a pinned anchor.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Companion piece lacks `AUTO-PAIRED` highlight -> `swapFeedback.companionRolesChanged`
 */
export function DossierSpecimenList({
  pieces,
  lockedIds,
  studioCutoutDefault,
  swapFeedback,
  onSwapSlot,
  onToggleLock,
}: {
  pieces: OutfitPieceEntry[];
  lockedIds: string[];
  studioCutoutDefault: boolean;
  swapFeedback: LiveSlotSwapFeedback | null;
  onSwapSlot?: (slotKey: SwappableSlotRole, currentItemId: string) => void;
  onToggleLock?: (id: string) => void;
}) {
  const { openLightbox } = useImageLightbox();

  return (
    <div className="stock-tyvek px-2.5 py-1 border-b border-[var(--border-grid)]">
      <div className="flex items-center justify-between gap-2 border-b border-dashed border-[#B5B8B0] py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#4A505C]">
        <span>GARMENT SPECIMEN DOSSIER // {pieces.length} PCS</span>
        <span>TYVEK STOCK</span>
      </div>

      {pieces.map(({ role, slotKey, item }, pieceIdx) => {
        const isLocked = lockedIds.includes(item.id);
        const isPrimarySwapped = swapFeedback?.primarySlot === slotKey;
        const isCompanionPaired =
          !isPrimarySwapped &&
          Boolean(swapFeedback?.companionRolesChanged?.includes(slotKey));
        const thumbSrc = studioCutoutDefault ? item.cutoutImage : item.cardImage;

        return (
          <div
            key={item.id}
            className={`garment-row ${
              isLocked
                ? "border-l-4 border-l-[#090A0D] bg-[#DEDBD2] pl-2 pr-1"
                : isPrimarySwapped
                  ? "border-l-4 border-l-[#090A0D] bg-[#F4F6DC] pl-2 pr-1"
                  : isCompanionPaired
                    ? "border-l-4 border-l-[#0088A3] bg-[#E5EFF2] pl-2 pr-1"
                    : ""
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() =>
                  openLightbox({
                    src: thumbSrc,
                    alt: item.name,
                    title: item.name,
                    subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                    badge: "SYS.INSPECT // SPECIMEN",
                    surface: studioCutoutDefault ? "light" : "dark",
                  })
                }
                className="cutout-thumb"
                title={`Inspect ${item.name}`}
              >
                <img
                  src={thumbSrc}
                  alt={item.name}
                  loading="lazy"
                  decoding="async"
                  className={studioCutoutDefault ? "cutout-multiply" : ""}
                />
              </button>

              <div className="min-w-0">
                <div className="flex items-center gap-1 flex-wrap">
                  <span className="text-[0.6875rem] uppercase tracking-[0.06em] font-semibold text-[#4A505C]">
                    [0{pieceIdx + 1}] {role}
                  </span>
                  {isPrimarySwapped && (
                    <span className="px-1.5 py-0.5 text-[0.625rem] font-bold uppercase bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D]">
                      SWAPPED
                    </span>
                  )}
                  {isCompanionPaired && (
                    <span className="px-1.5 py-0.5 text-[0.625rem] font-bold uppercase bg-[#090A0D] text-[#00E5FF]">
                      AUTO-PAIRED
                    </span>
                  )}
                  {item.status === "incoming" && (
                    <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase bg-[#090A0D] text-[#00E5FF]">
                      INCOMING
                    </span>
                  )}
                  {item.status === "wishlist" && (
                    <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase bg-[#090A0D] text-[#FF4D00]">
                      WISHLIST
                    </span>
                  )}
                  {item.careLevel === "non_iron" && (
                    <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase border border-[#090A0D] text-[#090A0D]">
                      NON-IRON
                    </span>
                  )}
                </div>
                <p className="text-xs font-bold text-[#090A0D] line-clamp-2 mt-0.5">
                  {item.name}
                </p>
                <div className="flex items-center gap-1.5 mt-0.5 text-[0.6875rem] text-[#4A505C]">
                  <span
                    className="inline-block w-2.5 h-2.5 border border-[#090A0D] shrink-0"
                    style={{ backgroundColor: item.dominantHex }}
                  />
                  <span className="truncate uppercase">{item.primaryColor}</span>
                  <span>· F{item.formality}/5</span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {onSwapSlot && !isLocked && (
                <button
                  type="button"
                  data-dossier-swap={slotKey}
                  onClick={() => onSwapSlot(slotKey, item.id)}
                  title={`Swap to next outfit with a different ${role.toLowerCase()}`}
                  className={`action-cell tap-dense px-2 py-1 text-[0.6875rem] ${
                    isPrimarySwapped
                      ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                      : ""
                  }`}
                >
                  [SWAP]
                </button>
              )}
              {onToggleLock && (
                <button
                  type="button"
                  data-dossier-pin={item.id}
                  onClick={() => onToggleLock(item.id)}
                  title={isLocked ? "Unpin garment" : "Pin garment"}
                  className={
                    isLocked
                      ? "vinyl-sticker tap-dense px-2 py-1 text-[0.6875rem]"
                      : "action-cell tap-dense px-2 py-1 text-[0.6875rem]"
                  }
                >
                  {isLocked ? "[■ PINNED]" : "[PIN]"}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

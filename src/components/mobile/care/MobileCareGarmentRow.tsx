"use client";

import React from "react";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import type { Garment } from "@/types";

/**
 * @module components/mobile/care/MobileCareGarmentRow
 *
 * OWNS:
 *   Single Tyvek garment care row with lightbox specimen thumbnail and
 *   primary/optional secondary care transition buttons.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileCareView.tsx`
 *   - Siblings: `useImageLightbox` (`image-lightbox-context`)
 *
 * INVARIANTS & TRAPS:
 *   - Uses `image-lightbox-context` (never `ImageLightbox`) so the lightbox portal is not duplicated in the Care chunk.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Thumbnail shows raw photo instead of cutout -> `studioCutoutDefault` prop
 */
export function MobileCareGarmentRow({
  garment: g,
  studioCutoutDefault,
  busy,
  primaryLabel,
  onPrimary,
  secondaryLabel,
  onSecondary,
}: {
  garment: Garment;
  studioCutoutDefault: boolean;
  busy: boolean;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  const { openLightbox } = useImageLightbox();
  const src = studioCutoutDefault ? g.cutoutImage : g.cardImage;

  return (
    <div className="garment-row">
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() =>
            openLightbox({
              src,
              alt: g.name,
              title: g.name,
              subtitle: `${g.fabric.toUpperCase()} · ${g.laundryState.replace(/_/g, " ").toUpperCase()}`,
              badge: "SYS.CARE // SPECIMEN",
              surface: studioCutoutDefault ? "light" : "dark",
            })
          }
          className="cutout-thumb"
        >
          <img
            src={src}
            alt={g.name}
            loading="lazy"
            decoding="async"
            className={studioCutoutDefault ? "cutout-multiply" : ""}
          />
        </button>

        <div className="min-w-0">
          <div className="text-xs font-bold text-[#090A0D] truncate">{g.name}</div>
          <div className="text-[0.6875rem] text-[#4A505C] uppercase truncate">
            {g.fabric.replace(/_/g, " ")} ·{" "}
            {g.maxWearsOverride
              ? `${g.wearsSinceWash}/${g.maxWearsOverride} WEARS`
              : `${g.wearsSinceWash}W SINCE WASH`}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1 shrink-0">
        {secondaryLabel && onSecondary && (
          <button
            type="button"
            disabled={busy}
            onClick={onSecondary}
            className="action-cell tap-dense px-2 py-1 text-[0.6875rem]"
          >
            {secondaryLabel}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={onPrimary}
          className="action-cell action-cell--volt tap-dense px-2.5 py-1 text-[0.6875rem]"
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  );
}

"use client";

import React, { useEffect, useRef, useState } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { Garment } from "@/types";

/**
 * @module components/mobile/closet/MobileGarmentSheet
 *
 * OWNS:
 *   Pull-up Garment Specimen Inspector drawer (`DialogSurface`, `history: true`)
 *   showing OKLCH swatches, care/weather tags, inline EUR CPW editor, `STYLE ->`,
 *   and quick laundry toggle.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileClosetView.tsx` (dynamically imported)
 *   - Siblings: `useImageLightbox`, `DialogSurface` (`history: true`)
 *
 * INVARIANTS & TRAPS:
 *   - Keeps `history: true` so Back closes the inspector without leaving Closet.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Price edit does not reset across garments -> `useEffect` syncing `priceInput`
 */

export interface MobileGarmentSheetProps {
  open: boolean;
  onClose: () => void;
  garment: Garment | null;
  showRawPhotos: boolean;
  onPinToToday: (id: string) => void;
  onQuickLaundry: (id: string, nextState: "clean_ready" | "in_hamper") => Promise<void>;
  onUpdateGarmentPrice: (id: string, costEur: number) => Promise<void>;
}

export function MobileGarmentSheet({
  open,
  onClose,
  garment,
  showRawPhotos,
  onPinToToday,
  onQuickLaundry,
  onUpdateGarmentPrice,
}: MobileGarmentSheetProps) {
  const { openLightbox } = useImageLightbox();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: open && Boolean(garment),
    onClose,
    initialFocusRef: closeRef,
    history: true,
  });

  const [editingPrice, setEditingPrice] = useState(false);
  const [priceInput, setPriceInput] = useState("0");
  const [busy, setBusy] = useState<"laundry" | "price" | null>(null);

  useEffect(() => {
    setEditingPrice(false);
    setPriceInput(String(garment?.costEur ?? 0));
  }, [garment?.id, garment?.costEur, open]);

  if (!open || !garment) return null;

  const imgSrc = showRawPhotos ? garment.cardImage : garment.cutoutImage;
  const isClean = garment.laundryState === "clean_ready";
  const cpw =
    garment.costEur && garment.costEur > 0 && garment.totalWears > 0
      ? `€${(garment.costEur / garment.totalWears).toFixed(2)} / W`
      : garment.costEur
        ? `€${garment.costEur} (0W)`
        : "UNPRICED";

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/78"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-garment-title"
          className="w-full max-h-[86dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Sheet Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-garment-title" className="dymo-punch truncate">
              SPECIMEN // {garment.name}
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close garment specimen sheet"
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {/* === [2] Cutout Thumbnail & OKLCH / Care Spec Card === */}
            <div className="grid grid-cols-[124px_minmax(0,1fr)] border-b border-[var(--border-grid)]">
              <button
                type="button"
                onClick={() =>
                  openLightbox({
                    src: imgSrc,
                    alt: garment.name,
                    title: garment.name,
                    subtitle: `${garment.category.toUpperCase()} · ${garment.primaryColor} · F${garment.formality}/5`,
                    badge: "SYS.CLOSET // SPECIMEN",
                    surface: showRawPhotos ? "dark" : "light",
                  })
                }
                className="specimen-well border-0 border-r border-[var(--border-grid)] p-3 grid place-items-center relative"
              >
                <img
                  src={imgSrc}
                  alt={garment.name}
                  className={`max-h-36 w-auto object-contain ${
                    !showRawPhotos ? "cutout-multiply" : ""
                  }`}
                />
                <span className="absolute bottom-1 right-1 px-1.5 py-0.5 bg-[#090A0D] text-[#F2F4F0] text-[0.625rem] font-bold">
                  [+]
                </span>
              </button>

              <div className="p-3 flex flex-col justify-between gap-2 min-w-0">
                <div>
                  <div className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                    {garment.brand ? `${garment.brand} // ` : ""}
                    {garment.subcategory.replace(/_/g, " ")} · F{garment.formality}/5
                  </div>
                  <h3 className="font-editorial text-xl leading-tight text-[var(--ink-primary)] mt-0.5">
                    {garment.name}
                  </h3>
                  <div className="mt-1.5 flex items-center gap-1.5 text-[0.6875rem] text-[var(--ink-secondary)] uppercase">
                    <span className="inline-flex items-center gap-1 shrink-0">
                      {(garment.swatches.length
                        ? garment.swatches.slice(0, 3)
                        : [{ hex: garment.dominantHex }]
                      ).map((sw, idx) => (
                        <span
                          key={idx}
                          className="inline-block w-3 h-3 border border-[#090A0D]"
                          style={{ backgroundColor: sw.hex }}
                          title={sw.hex}
                        />
                      ))}
                    </span>
                    <span className="truncate">
                      {garment.primaryColor} · {garment.fabric.replace(/_/g, " ")}
                    </span>
                  </div>
                  <div className="mt-1 text-[0.6875rem] text-[var(--ink-muted)] tabular-nums">
                    OKLCH {garment.oklch.L.toFixed(2)} {garment.oklch.C.toFixed(2)}{" "}
                    {Math.round(garment.oklch.H)}° · W{garment.warmth}/5
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    <span className="px-1.5 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[0.625rem] font-semibold uppercase">
                      {garment.laundryState.replace(/_/g, " ")}
                    </span>
                    <span className="px-1.5 py-0.5 border border-[var(--border-grid)] text-[0.625rem] uppercase">
                      {garment.careLevel.replace(/_/g, " ")}
                    </span>
                    {garment.suede ? (
                      <span className="px-1.5 py-0.5 border border-[var(--signal-orange)] text-[var(--signal-orange)] text-[0.625rem] font-semibold uppercase">
                        SUEDE
                      </span>
                    ) : garment.rainSafe ? (
                      <span className="px-1.5 py-0.5 border border-[var(--signal-cyan)] text-[var(--signal-cyan)] text-[0.625rem] font-semibold uppercase">
                        RAIN SAFE
                      </span>
                    ) : null}
                    {garment.status !== "owned" && (
                      <span className="px-1.5 py-0.5 bg-[#090A0D] text-[#00E5FF] text-[0.625rem] font-bold uppercase">
                        {garment.status}
                      </span>
                    )}
                  </div>
                  {garment.notes && (
                    <p className="mt-1.5 text-[0.6875rem] text-[var(--ink-secondary)] line-clamp-2">
                      {garment.notes}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[var(--border-grid)] text-[0.6875rem]">
                  <div>
                    <span className="block text-[var(--ink-muted)] uppercase">WEARS</span>
                    <strong className="tabular-nums">{garment.totalWears} LOGGED</strong>
                  </div>
                  <div>
                    <span className="block text-[var(--ink-muted)] uppercase">COST / WEAR</span>
                    <button
                      type="button"
                      onClick={() => setEditingPrice((v) => !v)}
                      className="font-bold underline tabular-nums text-left"
                    >
                      {cpw} [EDIT]
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* === [3] Inline EUR CPW Editor === */}
            {editingPrice && (
              <div className="p-2.5 bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={priceInput}
                  aria-label="Garment purchase price in EUR"
                  onChange={(e) => setPriceInput(e.target.value)}
                  className="telemetry-input flex-1 min-w-0 px-2.5 py-1.5 tabular-nums"
                />
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={async () => {
                    const parsed = Number(priceInput);
                    if (!Number.isFinite(parsed) || parsed < 0) return;
                    setBusy("price");
                    try {
                      await onUpdateGarmentPrice(garment.id, parsed);
                      setEditingPrice(false);
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="action-cell action-cell--volt tap-dense px-3 font-bold"
                >
                  {busy === "price" ? "..." : "SAVE EUR"}
                </button>
              </div>
            )}

            {/* === [4] Primary STYLE -> & Laundry Toggle Row === */}
            <div className="p-3 grid grid-cols-2 gap-2 bg-[var(--bg-panel)]">
              <button
                type="button"
                disabled={garment.category === "accessory"}
                onClick={() => {
                  onClose();
                  onPinToToday(garment.id);
                }}
                className="tap action-cell action-cell--volt justify-center font-bold text-[0.6875rem]"
              >
                STYLE -&gt;
              </button>

              <button
                type="button"
                disabled={busy !== null || garment.status === "wishlist"}
                onClick={async () => {
                  setBusy("laundry");
                  try {
                    await onQuickLaundry(garment.id, isClean ? "in_hamper" : "clean_ready");
                  } finally {
                    setBusy(null);
                  }
                }}
                className="tap action-cell justify-center font-bold text-[0.6875rem]"
              >
                {busy === "laundry"
                  ? "..."
                  : isClean
                    ? "TOSS IN HAMPER"
                    : "MARK CLEAN"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

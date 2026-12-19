"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";

export interface LightboxImage {
  src: string;
  alt: string;
  title?: string;
  subtitle?: string;
  badge?: string;
  surface?: "dark" | "light";
}

interface ImageLightboxContextValue {
  openLightbox: (img: LightboxImage) => void;
  closeLightbox: () => void;
  isOpen: boolean;
}

const ImageLightboxContext = createContext<ImageLightboxContextValue>({
  openLightbox: () => {},
  closeLightbox: () => {},
  isOpen: false,
});

export function useImageLightbox(): ImageLightboxContextValue {
  return useContext(ImageLightboxContext);
}

export function ImageLightboxProvider({ children }: { children: React.ReactNode }) {
  const [active, setActive] = useState<LightboxImage | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const openLightbox = useCallback((img: LightboxImage) => {
    setZoomed(false);
    setActive(img);
  }, []);

  const closeLightbox = useCallback(() => {
    setActive(null);
    setZoomed(false);
  }, []);

  const { surfaceRef, isTop } = useDialogSurface<HTMLDivElement>({
    open: Boolean(active),
    onClose: closeLightbox,
    initialFocusRef: closeButtonRef,
    history: true,
  });

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "z" || e.key === "Z" || e.key === " ") {
        e.preventDefault();
        setZoomed((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, isTop]);

  return (
    <ImageLightboxContext.Provider value={{ openLightbox, closeLightbox, isOpen: Boolean(active) }}>
      {children}

      {active && (
        <DialogSurface>
          <div
            ref={surfaceRef}
            role="dialog"
            aria-modal="true"
            aria-label={active.title || active.alt || "Image inspector"}
            className="fixed inset-0 z-[100] bg-[#090A0D]/95 flex flex-col text-[#F2F4F0] pt-safe px-safe pb-safe"
          >
          {/* Top Opaque Telemetry Header */}
          <div className="chrome-cap-strip shrink-0">
            <span className="dymo-punch truncate">
              {active.badge || "SYS.INSPECT // HIGH-RES VIEWPORT"}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setZoomed((v) => !v)}
                className="dymo-punch tap hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] font-bold uppercase tracking-[0.08em]"
              >
                {zoomed ? "[FIT]" : "[ZOOM 2X]"}
              </button>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={closeLightbox}
                aria-label="Close image inspector"
                className="tap px-2 py-0.5 border border-[#090A0D] bg-[var(--signal-crimson)] text-[#F2F4F0] hover:bg-[#090A0D] hover:text-[var(--signal-crimson)] text-[0.625rem] font-bold uppercase tracking-[0.08em]"
              >
                CLOSE [X]
              </button>
            </div>
          </div>

          {/* Center Viewport */}
          <div
            onClick={closeLightbox}
            className="flex-1 min-h-0 overflow-auto p-3 sm:p-6 flex items-center justify-center"
          >
            <div
              onClick={(e) => {
                e.stopPropagation();
                setZoomed((v) => !v);
              }}
              className={`max-w-full ${
                active.surface === "light"
                  ? "stock-tyvek specimen-well p-4 border border-[#C8CBC2]"
                  : "contact-frame p-1"
              } ${zoomed ? "cursor-zoom-out" : "cursor-zoom-in"}`}
            >
              {active.surface !== "light" && (
                <div className="contact-frame__rebate mb-1">
                  <span>{active.badge || "1:1 LOOKBOOK"}</span>
                  <span>{zoomed ? "200% MAG" : "FIT VIEWPORT"}</span>
                </div>
              )}
              <img
                src={active.src}
                alt={active.alt}
                className={
                  zoomed
                    ? `min-w-[160%] sm:min-w-[125%] max-w-none h-auto block mx-auto ${
                        active.surface === "light" ? "cutout-multiply" : ""
                      }`
                    : `max-h-[78dvh] max-w-full w-auto h-auto object-contain block mx-auto ${
                        active.surface === "light" ? "cutout-multiply" : ""
                      }`
                }
              />
            </div>
          </div>

          {/* Bottom Spec Bar */}
          <div className="shrink-0 border-t border-[#232730] bg-[#101217] px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              {active.title && (
                <div className="font-editorial font-normal text-lg sm:text-xl text-[#F2F4F0] leading-tight truncate">
                  {active.title}
                </div>
              )}
              {active.subtitle && (
                <div className="text-[0.6875rem] uppercase tracking-[0.06em] text-[#8E96A4] truncate mt-0.5">
                  {active.subtitle}
                </div>
              )}
            </div>

            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[#8E96A4] shrink-0">
              [ESC] CLOSE · TAP IMAGE TO {zoomed ? "FIT" : "ZOOM"}
            </div>
          </div>
          </div>
        </DialogSurface>
      )}
    </ImageLightboxContext.Provider>
  );
}

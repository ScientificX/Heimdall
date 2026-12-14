"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";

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
}

const ImageLightboxContext = createContext<ImageLightboxContextValue>({
  openLightbox: () => {},
  closeLightbox: () => {},
});

export function useImageLightbox(): ImageLightboxContextValue {
  return useContext(ImageLightboxContext);
}

export function ImageLightboxProvider({ children }: { children: React.ReactNode }) {
  const [active, setActive] = useState<LightboxImage | null>(null);
  const [zoomed, setZoomed] = useState(false);

  const openLightbox = useCallback((img: LightboxImage) => {
    setZoomed(false);
    setActive(img);
  }, []);

  const closeLightbox = useCallback(() => {
    setActive(null);
    setZoomed(false);
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeLightbox();
      } else if (e.key === "z" || e.key === "Z" || e.key === " ") {
        e.preventDefault();
        setZoomed((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, closeLightbox]);

  return (
    <ImageLightboxContext.Provider value={{ openLightbox, closeLightbox }}>
      {children}

      {active && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={active.title || active.alt || "Image inspector"}
          className="fixed inset-0 z-[100] bg-[#090A0D]/95 flex flex-col text-[#F2F4F0]"
        >
          {/* Top Opaque Telemetry Header */}
          <div className="cap-strip shrink-0">
            <span className="truncate">
              {active.badge || "SYS.INSPECT // HIGH-RES VIEWPORT"}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setZoomed((v) => !v)}
                className="px-2 py-0.5 border border-[#090A0D] bg-[#090A0D] text-[#C8FF00] hover:bg-[#ECEEE9] hover:text-[#090A0D] text-[10px] font-bold uppercase tracking-[0.08em]"
              >
                {zoomed ? "[FIT]" : "[ZOOM 2X]"}
              </button>
              <button
                type="button"
                onClick={closeLightbox}
                aria-label="Close image inspector"
                className="px-2 py-0.5 border border-[#090A0D] bg-[#FF1F4B] text-[#F2F4F0] hover:bg-[#090A0D] hover:text-[#FF1F4B] text-[10px] font-bold uppercase tracking-[0.08em]"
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
                  ? "specimen-well p-4 border border-[var(--border-light)]"
                  : "bg-[#090A0D] p-1 border border-[#3B414F]"
              } ${zoomed ? "cursor-zoom-out" : "cursor-zoom-in"}`}
            >
              <img
                src={active.src}
                alt={active.alt}
                className={
                  zoomed
                    ? "min-w-[160%] sm:min-w-[125%] max-w-none h-auto block mx-auto"
                    : "max-h-[78dvh] max-w-full w-auto h-auto object-contain block mx-auto"
                }
              />
            </div>
          </div>

          {/* Bottom Spec Bar */}
          <div className="shrink-0 border-t border-[#232730] bg-[#101217] px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              {active.title && (
                <div className="font-editorial text-lg sm:text-xl text-[#F2F4F0] leading-tight truncate">
                  {active.title}
                </div>
              )}
              {active.subtitle && (
                <div className="text-[11px] uppercase tracking-[0.06em] text-[#8A919E] truncate mt-0.5">
                  {active.subtitle}
                </div>
              )}
            </div>

            <div className="text-[10px] uppercase tracking-[0.08em] text-[#8A919E] shrink-0">
              [ESC] CLOSE · TAP IMAGE TO {zoomed ? "FIT" : "ZOOM"}
            </div>
          </div>
        </div>
      )}
    </ImageLightboxContext.Provider>
  );
}

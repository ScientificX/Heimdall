"use client";

import { createContext, useContext } from "react";

export interface LightboxImage {
  src: string;
  alt: string;
  title?: string;
  subtitle?: string;
  badge?: string;
  surface?: "dark" | "light";
}

export interface ImageLightboxContextValue {
  openLightbox: (img: LightboxImage) => void;
  closeLightbox: () => void;
  isOpen: boolean;
}

export const ImageLightboxContext = createContext<ImageLightboxContextValue>({
  openLightbox: () => {},
  closeLightbox: () => {},
  isOpen: false,
});

export function useImageLightbox(): ImageLightboxContextValue {
  return useContext(ImageLightboxContext);
}

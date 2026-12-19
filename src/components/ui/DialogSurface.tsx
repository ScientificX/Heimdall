"use client";

import React from "react";
import { createPortal } from "react-dom";

/**
 * Portals a full-screen overlay out of #heimdall-app-shell so the shared
 * useDialogSurface hook can mark the app shell `inert` without disabling the
 * dialog itself.
 *
 * All current callers only render a DialogSurface after a client interaction
 * (or after hydration), so a direct portal is safe and avoids the one-render
 * gap where useDialogSurface's effect would see a null surface ref.
 */
export function DialogSurface({ children }: { children: React.ReactNode }) {
  if (typeof document === "undefined") return null;
  return createPortal(children, document.body);
}

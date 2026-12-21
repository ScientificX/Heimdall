"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * @module hooks/useDialogSurface
 * OWNS: Accessible modal/sheet lifecycle (inert `#heimdall-app-shell`, `<main>` scroll lock, Tab trap, Escape/Back unwind).
 * COLLABORATORS: `@/components/ui/DialogSurface`, all mobile pull-up sheets and full-screen overlays
 * INVARIANTS & TRAPS: Uses module-level `dialogStack`; URL-routed fallbacks like `MobileArchivedLoadingSheet` omit `history: true`. Route `<Link>` exits from `history: true` sheets must call `dismissForNavigation()` before `onClose()` or unmount `window.history.back()` aborts the async App Router transition.
 * DEBUG TRIAGE: Background scrolls or Back fails to close sheet -> `dialogStack` / `history` flag. Link inside sheet snaps back to previous route -> `dismissForNavigation()`.
 */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

const dialogStack: HTMLElement[] = [];

function markTopDialog() {
  const top = dialogStack[dialogStack.length - 1] || null;
  for (const el of dialogStack) {
    if (el === top) el.setAttribute("data-dialog-top", "true");
    else el.removeAttribute("data-dialog-top");
  }
}

export function isTopDialog(el: HTMLElement | null): boolean {
  return Boolean(el) && dialogStack[dialogStack.length - 1] === el;
}

function getFocusable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true") return false;
    const rects = el.getClientRects();
    return rects.length > 0 && !el.hasAttribute("disabled");
  });
}

export interface UseDialogSurfaceOptions {
  open: boolean;
  onClose: () => void;
  /** Element to focus when the surface opens (falls back to the first visible focusable). */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /**
   * Push a history marker while open so the browser/Android Back button closes the
   * surface instead of leaving the page. Mirrors the existing atelier history state.
   */
  history?: boolean;
}

/**
 * Shared modal/dialog behaviour for the HD-040 mobile surfacing work.
 *
 * Owns viewport-safe focus management (trap + restore), Escape dismissal, the app
 * shell's `inert` state and the internal `main` scroll lock. All full-screen
 * overlays in Heimdall call this hook so the mobile contract is one implementation,
 * not per-component variants.
 */
export function useDialogSurface<T extends HTMLElement>({
  open,
  onClose,
  initialFocusRef,
  history = false,
}: UseDialogSurfaceOptions) {
  const surfaceRef = useRef<T | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;
  const skipNextHistoryBackRef = useRef(false);

  const dismissForNavigation = useCallback(() => {
    skipNextHistoryBackRef.current = true;
    if (typeof window === "undefined") return;
    const state =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : null;
    if (state && "heimdallOverlay" in state) {
      try {
        const { heimdallOverlay: _discard, ...withoutMarker } = state;
        window.history.replaceState(withoutMarker, "", window.location.href);
      } catch {
        // ignore malformed history environments
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    skipNextHistoryBackRef.current = false;

    const token = Symbol("heimdall-dialog");
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    dialogStack.push(surface);
    markTopDialog();

    const shell = document.getElementById("heimdall-app-shell");
    const shellWasInert = shell?.inert ?? false;
    if (shell) shell.inert = true;

    const mains = Array.from(document.querySelectorAll<HTMLElement>("main"));
    const previousOverflows = mains.map((m) => m.style.overflow);
    for (const main of mains) main.style.overflow = "hidden";

    const focusTimer = window.setTimeout(() => {
      const preferred = initialFocusRefRef.current?.current;
      if (preferred && document.contains(preferred)) {
        preferred.focus();
        return;
      }
      const first = getFocusable(surface)[0];
      if (first) first.focus();
      else {
        if (!surface.hasAttribute("tabindex")) surface.setAttribute("tabindex", "-1");
        surface.focus();
      }
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopDialog(surface)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = getFocusable(surface);
      if (focusables.length === 0) {
        event.preventDefault();
        surface.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !surface.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !surface.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);

    let historyMarker: string | null = null;
    const openedHref = typeof window !== "undefined" ? window.location.href : "";
    if (history && typeof window !== "undefined") {
      historyMarker = `hd-overlay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const current =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      try {
        window.history.pushState(
          { ...current, heimdallOverlay: historyMarker },
          "",
          window.location.href
        );
      } catch {
        historyMarker = null;
      }
    }

    const onPopState = () => {
      if (!historyMarker) return;
      const state =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : null;
      if (state?.heimdallOverlay !== historyMarker) {
        historyMarker = null;
        onCloseRef.current();
      }
    };
    if (historyMarker) window.addEventListener("popstate", onPopState);

    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown, true);
      const skipHistoryBack = skipNextHistoryBackRef.current;
      skipNextHistoryBackRef.current = false;
      if (historyMarker) {
        window.removeEventListener("popstate", onPopState);
        const state =
          window.history.state && typeof window.history.state === "object"
            ? (window.history.state as Record<string, unknown>)
            : null;
        if (state?.heimdallOverlay === historyMarker) {
          try {
            if (!skipHistoryBack && window.location.href === openedHref) {
              window.history.back();
            } else {
              // A menu action navigated while closing: keep the new route, just
              // strip our marker from the newly-pushed entry.
              const { heimdallOverlay: _discard, ...withoutMarker } = state;
              window.history.replaceState(withoutMarker, "", window.location.href);
            }
          } catch {
            // ignore malformed history environments
          }
        }
      }
      const index = dialogStack.indexOf(surface);
      if (index >= 0) dialogStack.splice(index, 1);
      markTopDialog();
      if (shell) shell.inert = shellWasInert;
      mains.forEach((m, i) => {
        m.style.overflow = previousOverflows[i];
      });
      if (previousFocus && document.contains(previousFocus)) {
        window.setTimeout(() => previousFocus.focus(), 0);
      }
    };
  }, [open, history]);

  const isTop = useCallback(() => isTopDialog(surfaceRef.current), []);
  return { surfaceRef, isTop, dismissForNavigation };
}

"use client";

import { useSyncExternalStore } from "react";

/**
 * @module hooks/useMobileViewport
 * OWNS: SSR-safe `matchMedia("(max-width: 767px)")` hook switching between `MobileWorkspace` and `DesktopWorkspace`.
 * COLLABORATORS: `src/app/page.tsx`, `WorkspaceBootFrame`, `ControlPlaneView`
 * INVARIANTS & TRAPS: Returns `false` on the server snapshot to avoid hydration mismatch.
 * DEBUG TRIAGE: Wrong workspace mounts on phone/tablet -> `MOBILE_QUERY` threshold (`767px`).
 */

const MOBILE_QUERY = "(max-width: 767px)";

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(MOBILE_QUERY);
  mql.addEventListener("change", onStoreChange);
  return () => mql.removeEventListener("change", onStoreChange);
}

function getSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(MOBILE_QUERY).matches;
}

function getServerSnapshot(): boolean {
  return false;
}

/**
 * HD-047 — SSR-safe `<768px` viewport subscription (`md` boundary).
 *
 * Returns `false` on the server and during the initial SSR snapshot, then
 * resolves immediately on client mount and tracks live viewport resizes so only
 * one active workspace presentation tree mounts post-hydration.
 */
export function useMobileViewport(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

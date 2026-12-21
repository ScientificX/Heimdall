"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * @module hooks/useAtelierRouter
 * OWNS: Browser History API URL router wrapping `@/shared/url-router` parse/serialize and config defaults.
 * COLLABORATORS: `@/shared/url-router`, `@/hooks/useWorkspaceOrchestrator`
 * INVARIANTS & TRAPS: Tracks `explicitFlagsRef` so boot config defaults never override explicit URL params.
 * DEBUG TRIAGE: Back button or deep-link param resets -> `navigate()` / `applyConfigDefaults()`.
 */
import {
  DEFAULT_ROUTE_STATE,
  formatRouteDocumentTitle,
  parseRouteFromSearch,
  serializeRouteToSearch,
  type AtelierRouteState,
  type TodayViewMode,
} from "@/shared/url-router";

export function useAtelierRouter() {
  const [route, setRoute] = useState<AtelierRouteState>(DEFAULT_ROUTE_STATE);
  const [routeReady, setRouteReady] = useState(false);
  const routeRef = useRef<AtelierRouteState>(DEFAULT_ROUTE_STATE);
  const explicitFlagsRef = useRef<{ hasExplicitView: boolean; hasExplicitPhotos: boolean }>({
    hasExplicitView: false,
    hasExplicitPhotos: false,
  });
  const configDefaultsAppliedRef = useRef(false);

  const navigate = useCallback(
    (
      patchOrUpdater:
        | Partial<AtelierRouteState>
        | ((prev: AtelierRouteState) => AtelierRouteState),
      opts?: { replace?: boolean; scrollTop?: boolean }
    ) => {
      const prev = routeRef.current;
      const nextRoute: AtelierRouteState =
        typeof patchOrUpdater === "function"
          ? patchOrUpdater(prev)
          : { ...prev, ...patchOrUpdater };

      routeRef.current = nextRoute;
      setRoute(nextRoute);

      if (typeof window !== "undefined") {
        const nextUrl = `${window.location.pathname}${serializeRouteToSearch(nextRoute)}`;
        const currentUrl = `${window.location.pathname}${window.location.search}`;
        const prevHistoryState =
          window.history.state && typeof window.history.state === "object"
            ? (window.history.state as Record<string, unknown>)
            : {};
        const mergedState = { ...prevHistoryState, atelierRoute: nextRoute };
        try {
          if (opts?.replace || nextUrl === currentUrl) {
            window.history.replaceState(mergedState, "", nextUrl);
          } else {
            window.history.pushState(mergedState, "", nextUrl);
          }
        } catch {
          // Ignore browser History API rate-limit SecurityErrors
        }
        document.title = formatRouteDocumentTitle(nextRoute);
        if (opts?.scrollTop) {
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      }
    },
    []
  );

  useEffect(() => {
    if (typeof window === "undefined") return;

    const historyBase = (window.history.state as { atelierRoute?: Partial<AtelierRouteState> } | null)
      ?.atelierRoute;
    const parsed = parseRouteFromSearch(window.location.search, historyBase);
    explicitFlagsRef.current = {
      hasExplicitView: parsed.hasExplicitView,
      hasExplicitPhotos: parsed.hasExplicitPhotos,
    };

    routeRef.current = parsed.route;
    setRoute(parsed.route);
    document.title = formatRouteDocumentTitle(parsed.route);
    const existingState =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    try {
      window.history.replaceState(
        { ...existingState, atelierRoute: parsed.route },
        "",
        `${window.location.pathname}${window.location.search}`
      );
    } catch {
      // ignore
    }

    const onPopState = (e: PopStateEvent) => {
      const stateBase = (e.state as { atelierRoute?: Partial<AtelierRouteState> } | null)
        ?.atelierRoute;
      const nextParsed = parseRouteFromSearch(window.location.search, stateBase);
      routeRef.current = nextParsed.route;
      setRoute(nextParsed.route);
      document.title = formatRouteDocumentTitle(nextParsed.route);
    };

    window.addEventListener("popstate", onPopState);
    setRouteReady(true);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const applyConfigDefaults = useCallback(
    (cfg: { defaultView: TodayViewMode; defaultPhotosOnly: boolean }) => {
      if (configDefaultsAppliedRef.current) return;
      configDefaultsAppliedRef.current = true;
      const patch: Partial<AtelierRouteState> = {};
      if (!explicitFlagsRef.current.hasExplicitView && routeRef.current.view !== cfg.defaultView) {
        patch.view = cfg.defaultView;
      }
      if (
        !explicitFlagsRef.current.hasExplicitPhotos &&
        routeRef.current.photosOnly !== cfg.defaultPhotosOnly
      ) {
        patch.photosOnly = cfg.defaultPhotosOnly;
      }
      if (Object.keys(patch).length > 0) {
        navigate(patch, { replace: true });
      }
    },
    [navigate]
  );

  return { route, routeRef, navigate, applyConfigDefaults, routeReady, explicitFlagsRef };
}

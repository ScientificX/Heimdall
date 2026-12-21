import type { DayMode } from "../types";

/**
 * @module shared/url-router
 * OWNS: Pure URL query parsing, validation, canonical serialization, and document-title formatting for `AtelierRouteState`.
 * COLLABORATORS: `../types`, consumed by `useAtelierRouter` and invariant parity tests
 * INVARIANTS & TRAPS: Pure isomorphic TS; every route key added here must stay consumed on both desktop and mobile.
 * DEBUG TRIAGE: Invalid query param not stripped or wrong tab title -> `parseRouteSearch()` / `formatRouteDocumentTitle()`.
 */

export type ActiveTab = "today" | "week" | "laundry" | "closet" | "queues" | "config";
export type TodayViewMode = "top5" | "deck";
export type ClosetAnalyticsTab = "orphans" | "cpw" | "workhorses";
export type QueueTab = "all" | "archived" | "bake" | "calibration" | "retag";

export interface AtelierRouteState {
  tab: ActiveTab;
  mode: DayMode;
  view: TodayViewMode;
  archivedOpen: boolean;
  locked: string[];
  vibe: string;
  photosOnly: boolean;
  outfit: string | null;
  look: number;
  compare: boolean;
  closetCat: string;
  closetStatus: string;
  closetAnalytics: ClosetAnalyticsTab;
  closetQuery: string;
  queueView: QueueTab;
  renderedJob: string | null;
}

export const DEFAULT_ROUTE_STATE: AtelierRouteState = {
  tab: "today",
  mode: "office_smart",
  view: "top5",
  archivedOpen: false,
  locked: [],
  vibe: "all",
  photosOnly: false,
  outfit: null,
  look: 1,
  compare: false,
  closetCat: "all",
  closetStatus: "all",
  closetAnalytics: "orphans",
  closetQuery: "",
  queueView: "all",
  renderedJob: null,
};

const OUTFIT_HASH_RE = /^[a-zA-Z0-9_-]{6,64}$/;
const RENDER_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export function normalizeOutfitHashParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return OUTFIT_HASH_RE.test(trimmed) ? trimmed : null;
}

export function normalizeRenderJobIdParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return RENDER_JOB_ID_RE.test(trimmed) ? trimmed : null;
}

const VALID_TABS = new Set<ActiveTab>(["today", "week", "laundry", "closet", "queues", "config"]);
const VALID_MODES = new Set<DayMode>([
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
]);
const VALID_VIEWS = new Set<TodayViewMode>(["top5", "deck"]);
const VALID_CLOSET_PANELS = new Set<ClosetAnalyticsTab>(["orphans", "cpw", "workhorses"]);
const VALID_QUEUE_VIEWS = new Set<QueueTab>(["all", "archived", "bake", "calibration", "retag"]);

const MODE_TITLES: Record<DayMode, string> = {
  office_smart: "Office Smart-Casual",
  zero_iron_rush: "Zero-Iron Rush",
  sharp_tailoring: "Sharp Tailoring",
  casual_weekend: "Casual / Weekend",
  evening_drinks: "Evening & Drinks",
};

export function parseRouteFromSearch(
  search: string,
  base?: Partial<AtelierRouteState>
): {
  route: AtelierRouteState;
  hasExplicitView: boolean;
  hasExplicitPhotos: boolean;
} {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const safeBase: AtelierRouteState = {
    ...DEFAULT_ROUTE_STATE,
    ...(base || {}),
    tab: base?.tab && VALID_TABS.has(base.tab) ? base.tab : DEFAULT_ROUTE_STATE.tab,
    mode: base?.mode && VALID_MODES.has(base.mode) ? base.mode : DEFAULT_ROUTE_STATE.mode,
    view: base?.view && VALID_VIEWS.has(base.view) ? base.view : DEFAULT_ROUTE_STATE.view,
    closetAnalytics:
      base?.closetAnalytics && VALID_CLOSET_PANELS.has(base.closetAnalytics)
        ? base.closetAnalytics
        : DEFAULT_ROUTE_STATE.closetAnalytics,
    queueView:
      base?.queueView && VALID_QUEUE_VIEWS.has(base.queueView)
        ? base.queueView
        : DEFAULT_ROUTE_STATE.queueView,
    look:
      typeof base?.look === "number" && Number.isSafeInteger(base.look) && base.look >= 1
        ? base.look
        : DEFAULT_ROUTE_STATE.look,
    outfit: normalizeOutfitHashParam(base?.outfit),
    locked: Array.isArray(base?.locked)
      ? Array.from(new Set(base.locked.map((s) => String(s).trim()).filter(Boolean)))
      : [],
    renderedJob: normalizeRenderJobIdParam(base?.renderedJob),
  };

  const rawTab = params.get("tab") as ActiveTab | null;
  const tab: ActiveTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : "today";

  const rawMode = params.get("mode") as DayMode | null;
  const mode: DayMode =
    rawMode && VALID_MODES.has(rawMode)
      ? rawMode
      : tab === "today"
        ? "office_smart"
        : safeBase.mode;

  const parsedOutfit = normalizeOutfitHashParam(params.get("outfit"));
  const outfit = parsedOutfit !== null ? parsedOutfit : tab === "today" ? null : safeBase.outfit;

  const rawView = params.get("view") as TodayViewMode | null;
  const hasExplicitViewParam = Boolean(rawView && VALID_VIEWS.has(rawView));
  const hasExplicitView = hasExplicitViewParam || (tab === "today" && parsedOutfit !== null);
  const view: TodayViewMode =
    hasExplicitViewParam && rawView
      ? rawView
      : tab === "today"
        ? parsedOutfit !== null
          ? "deck"
          : "top5"
        : safeBase.view;

  const rawPin = params.get("pin");
  const locked =
    rawPin !== null
      ? Array.from(
          new Set(
            rawPin
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )
      : tab === "today"
        ? []
        : safeBase.locked;

  const rawVibe = params.get("vibe");
  const vibe =
    rawVibe && rawVibe.trim()
      ? rawVibe.trim()
      : tab === "today"
        ? "all"
        : safeBase.vibe;

  const rawPhotos = params.get("photos");
  const hasExplicitPhotos = rawPhotos === "1" || rawPhotos === "0" || rawPhotos === "true" || rawPhotos === "false";
  const photosOnly = hasExplicitPhotos
    ? rawPhotos === "1" || rawPhotos === "true"
    : tab === "today"
      ? false
      : safeBase.photosOnly;

  const rawLook = params.get("look")?.trim() ?? null;
  const parsedLook = rawLook !== null && /^\d+$/.test(rawLook) ? Number(rawLook) : Number.NaN;
  const look =
    Number.isSafeInteger(parsedLook) && parsedLook >= 1
      ? parsedLook
      : tab === "today"
        ? 1
        : safeBase.look;

  const rawCompare = params.get("compare");
  const compare =
    rawCompare !== null
      ? rawCompare === "1" || rawCompare === "true"
      : tab === "today"
        ? false
        : safeBase.compare;

  const rawArchived = params.get("archived");
  const archivedOpen =
    rawArchived !== null
      ? rawArchived === "1" || rawArchived === "true"
      : tab === "today"
        ? false
        : safeBase.archivedOpen;

  const rawPanel = params.get("panel") as ClosetAnalyticsTab | null;
  const closetAnalytics: ClosetAnalyticsTab =
    rawPanel && VALID_CLOSET_PANELS.has(rawPanel)
      ? rawPanel
      : tab === "closet"
        ? "orphans"
        : safeBase.closetAnalytics;

  const rawCat = params.get("cat");
  const closetCat =
    rawCat && rawCat.trim()
      ? rawCat.trim()
      : tab === "closet"
        ? "all"
        : safeBase.closetCat;

  const rawStatus = params.get("status");
  const closetStatus =
    rawStatus && rawStatus.trim()
      ? rawStatus.trim()
      : tab === "closet"
        ? "all"
        : safeBase.closetStatus;

  const rawQuery = params.get("q");
  const closetQuery =
    rawQuery !== null ? rawQuery : tab === "closet" ? "" : safeBase.closetQuery;

  const rawQueue = params.get("queue") as QueueTab | null;
  const queueView: QueueTab =
    rawQueue && VALID_QUEUE_VIEWS.has(rawQueue)
      ? rawQueue
      : tab === "queues"
        ? "all"
        : safeBase.queueView;

  const rawRendered = params.get("rendered");
  const renderedJob =
    rawRendered !== null
      ? normalizeRenderJobIdParam(rawRendered)
      : safeBase.renderedJob;

  return {
    route: {
      tab,
      mode,
      view,
      archivedOpen,
      locked,
      vibe,
      photosOnly,
      outfit,
      look,
      compare,
      closetCat,
      closetStatus,
      closetAnalytics,
      closetQuery,
      queueView,
      renderedJob,
    },
    hasExplicitView,
    hasExplicitPhotos,
  };
}

export function serializeRouteToSearch(route: AtelierRouteState): string {
  const params = new URLSearchParams();

  if (route.tab !== "today") {
    params.set("tab", route.tab);
  }

  if (route.tab === "today") {
    if (route.mode !== "office_smart") {
      params.set("mode", route.mode);
    }
    if (route.view !== "top5") {
      params.set("view", route.view);
    }
    if (route.archivedOpen) {
      params.set("archived", "1");
    }
    if (route.locked.length > 0) {
      params.set("pin", route.locked.join(","));
    }
    if (route.view === "deck") {
      if (route.vibe && route.vibe !== "all") {
        params.set("vibe", route.vibe);
      }
      if (route.photosOnly) {
        params.set("photos", "1");
      }
      if (route.outfit) {
        params.set("outfit", route.outfit);
      } else if (route.look > 1) {
        params.set("look", String(Math.max(1, Math.floor(route.look))));
      }
      if (route.compare) {
        params.set("compare", "1");
      }
    }
  } else if (route.tab === "closet") {
    if (route.closetAnalytics !== "orphans") {
      params.set("panel", route.closetAnalytics);
    }
    if (route.closetCat && route.closetCat !== "all") {
      params.set("cat", route.closetCat);
    }
    if (route.closetStatus && route.closetStatus !== "all") {
      params.set("status", route.closetStatus);
    }
    if (route.closetQuery) {
      params.set("q", route.closetQuery);
    }
  } else if (route.tab === "queues") {
    if (route.queueView && route.queueView !== "all") {
      params.set("queue", route.queueView);
    }
  }

  if (route.renderedJob) {
    params.set("rendered", route.renderedJob);
  }

  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function formatRouteDocumentTitle(route: AtelierRouteState): string {
  if (route.renderedJob) return "Heimdall · Just Rendered";
  if (route.tab === "week") return "Heimdall · 5-Day & Trip";
  if (route.tab === "laundry") return "Heimdall · Laundry Hub";
  if (route.tab === "closet") {
    if (route.closetQuery.trim()) return `Heimdall · Closet ("${route.closetQuery.trim()}")`;
    return "Heimdall · Digital Closet";
  }
  if (route.tab === "queues") {
    if (route.queueView === "archived") return "Heimdall · Archived Queue";
    if (route.queueView === "bake") return "Heimdall · Bake Queue";
    if (route.queueView === "calibration") return "Heimdall · Calibration Lanes";
    if (route.queueView === "retag") return "Heimdall · Vision Re-Tag Queue";
    return "Heimdall · Queues";
  }
  if (route.tab === "config") return "Heimdall · config.json";

  const modeTitle = MODE_TITLES[route.mode] || "Today";
  if (route.archivedOpen) {
    return "Heimdall · Archived Queue";
  }
  if (route.view === "deck") {
    if (route.outfit) {
      return `Heimdall · ${modeTitle} (#${route.outfit.slice(0, 6)})`;
    }
    return route.look > 1
      ? `Heimdall · ${modeTitle} (Look ${route.look})`
      : `Heimdall · ${modeTitle} Deck`;
  }
  if (route.locked.length > 0) {
    return `Heimdall · ${modeTitle} (Pinned)`;
  }
  return route.mode === "office_smart" ? "Heimdall · Today" : `Heimdall · ${modeTitle}`;
}

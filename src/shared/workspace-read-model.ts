/**
 * @module shared/workspace-read-model
 * OWNS: Pure HD-041/HD-046 staged `/api/state` request planner, stale-slice & post-mutation refresh planner, compact board codec, generation-guarded slice reducer, and empty-Today fallback rules.
 * COLLABORATORS: `./closet-summary`, `./url-router`, consumed by `useWorkspaceData` and `useWorkspaceOrchestrator`
 * INVARIANTS & TRAPS: Pure isomorphic TS; late head responses must never shorten an already-loaded 75-look board unless `replaceStaleBoard` is explicitly set.
 * DEBUG TRIAGE: Unnecessary `board`/`week`/`full` fetch on boot or mutation -> `planWorkspaceRequests()` / `planPostMutationRefresh()` / `shouldResolveEmptyTodayFallback()`.
 */

import type {
  AppConfig,
  CompactOutfitSlots,
  CompactScoredOutfit,
  CurrentUserPayload,
  DailyForecastSummary,
  DayMode,
  DirectImgenMode,
  FocusedOutfitResolution,
  Garment,
  InstancePolicySummary,
  NightlySchedulerStatus,
  OutfitSlots,
  ScoredOutfit,
} from "../types";
import type { ActiveTab, TodayViewMode } from "./url-router";

/**
 * HD-041 — staged workspace read model.
 *
 * Pure, dependency-free contracts shared by the `/api/state` view projections,
 * the client request coordinator and the unit tests. Nothing in this module
 * talks to the network, React or the database.
 */

/** Presentation constant for the initial Today projection. */
export const TODAY_HEAD_LIMIT = 5;
/** Authoritative server-side board size. Never changed per projection. */
export const TODAY_SOLVE_LIMIT = 75;

export type StateView = "boot" | "today" | "board" | "week" | "full";

export type WeekPlanDay = {
  day: DailyForecastSummary;
  mode: DayMode;
  outfit: ScoredOutfit | null;
};

import type { ClosetSummary } from "./closet-summary";
export type { ClosetSummary } from "./closet-summary";

/**
 * The subset of Today's read model needed by the Today frame. `today` carries
 * the first five outfits; `board` carries the full cached solve. Everything
 * that can be derived cheaply on the server (closet summary) ships as scalars
 * so the Today screen never needs the garment catalogue to explain an empty
 * result.
 */
export interface TodayViewPayload {
  snapshotKey: string;
  todayWeather: DailyForecastSummary;
  todayOutfits: ScoredOutfit[];
  todayOutfitsTotal: number;
  lookbooksCount: number;
  closetSummary: ClosetSummary;
  focusedOutfit?: FocusedOutfitResolution | null;
}

export interface CompactBoardViewPayload {
  snapshotKey: string;
  todayWeather: DailyForecastSummary;
  garmentsById: Record<string, Garment>;
  todayOutfitsCompact: CompactScoredOutfit[];
  todayOutfitsTotal: number;
  lookbooksCount: number;
  closetSummary: ClosetSummary;
  focusedOutfit?: FocusedOutfitResolution | null;
}

const OPTIONAL_SLOT_KEYS = ["midLayer", "blazer", "outerwear"] as const;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function registerGarment(garment: Garment, garmentsById: Record<string, Garment>): string {
  if (!hasOwn(garmentsById, garment.id)) {
    garmentsById[garment.id] = garment;
  }
  return garment.id;
}

function lookupGarment(
  garmentsById: Record<string, Garment>,
  id: string | null | undefined,
  slotName: string,
  signatureHash: string
): Garment {
  if (typeof id !== "string" || !hasOwn(garmentsById, id) || !garmentsById[id]) {
    throw new Error(
      `Compact board payload is missing required ${slotName} garment "${String(id)}" for outfit "${signatureHash}"`
    );
  }
  return garmentsById[id];
}

/**
 * Deduplicates `Garment` objects across a `TodayViewPayload` into `garmentsById`
 * and replaces slot objects with IDs while preserving `undefined` vs `null` on
 * optional layers.
 */
export function compactBoardPayload(payload: TodayViewPayload): CompactBoardViewPayload {
  const garmentsById: Record<string, Garment> = {};
  const todayOutfitsCompact: CompactScoredOutfit[] = payload.todayOutfits.map((outfit) => {
    const slots: CompactOutfitSlots = {
      baseTop: registerGarment(outfit.slots.baseTop, garmentsById),
      trousers:
        outfit.slots.trousers === null ? null : registerGarment(outfit.slots.trousers, garmentsById),
      footwear: registerGarment(outfit.slots.footwear, garmentsById),
    };
    for (const key of OPTIONAL_SLOT_KEYS) {
      if (key in outfit.slots) {
        const value = outfit.slots[key];
        slots[key] =
          value === undefined ? undefined : value === null ? null : registerGarment(value, garmentsById);
      }
    }
    return { ...outfit, slots };
  });

  const compact: CompactBoardViewPayload = {
    snapshotKey: payload.snapshotKey,
    todayWeather: payload.todayWeather,
    garmentsById,
    todayOutfitsCompact,
    todayOutfitsTotal: payload.todayOutfitsTotal,
    lookbooksCount: payload.lookbooksCount,
    closetSummary: payload.closetSummary,
  };
  if ("focusedOutfit" in payload) {
    compact.focusedOutfit = payload.focusedOutfit;
  }
  return compact;
}

/**
 * Rehydrates a `CompactBoardViewPayload` into a `TodayViewPayload`, sharing
 * identical `Garment` object references across outfits. Non-compact payloads
 * are returned unchanged.
 */
export function hydrateTodayViewPayload(
  raw: TodayViewPayload | CompactBoardViewPayload
): TodayViewPayload {
  if (!("todayOutfitsCompact" in raw)) {
    return raw;
  }
  const { garmentsById } = raw;
  const todayOutfits: ScoredOutfit[] = raw.todayOutfitsCompact.map((outfit) => {
    const slots: OutfitSlots = {
      baseTop: lookupGarment(garmentsById, outfit.slots.baseTop, "baseTop", outfit.signatureHash),
      trousers:
        outfit.slots.trousers === null
          ? null
          : lookupGarment(garmentsById, outfit.slots.trousers, "trousers", outfit.signatureHash),
      footwear: lookupGarment(garmentsById, outfit.slots.footwear, "footwear", outfit.signatureHash),
    };
    for (const key of OPTIONAL_SLOT_KEYS) {
      if (key in outfit.slots) {
        const value = outfit.slots[key];
        slots[key] =
          value === undefined
            ? undefined
            : value === null
              ? null
              : lookupGarment(garmentsById, value, key, outfit.signatureHash);
      }
    }
    return { ...outfit, slots };
  });

  const hydrated: TodayViewPayload = {
    snapshotKey: raw.snapshotKey,
    todayWeather: raw.todayWeather,
    todayOutfits,
    todayOutfitsTotal: raw.todayOutfitsTotal,
    lookbooksCount: raw.lookbooksCount,
    closetSummary: raw.closetSummary,
  };
  if ("focusedOutfit" in raw) {
    hydrated.focusedOutfit = raw.focusedOutfit;
  }
  return hydrated;
}

export interface WeekViewPayload {
  snapshotKey: string;
  weekPlan: WeekPlanDay[];
  forecasts: DailyForecastSummary[];
}

export interface BootViewPayload {
  snapshotKey: string;
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  profileRefUrl?: string | null;
  config: AppConfig;
  hasGeminiKey: boolean;
  hasCliProxyKey: boolean;
  liveGatewayReady?: boolean;
  adminDirectImgenMode?: DirectImgenMode;
  todayLiveRendersCount: number;
  nightlyScheduler?: NightlySchedulerStatus;
}

export interface HeadSlice {
  snapshotKey: string;
  todayWeather: DailyForecastSummary;
  todayOutfits: ScoredOutfit[];
  todayOutfitsTotal: number;
  lookbooksCount: number;
  closetSummary: ClosetSummary;
  focusedOutfit: FocusedOutfitResolution | null;
}

export interface BoardSlice extends HeadSlice {}

export interface WeekSlice {
  snapshotKey: string;
  weekPlan: WeekPlanDay[];
  forecasts: DailyForecastSummary[];
}

export interface WorkspaceSliceState {
  head: HeadSlice | null;
  board: BoardSlice | null;
  week: WeekSlice | null;
}

export const EMPTY_WORKSPACE_SLICES: WorkspaceSliceState = {
  head: null,
  board: null,
  week: null,
};

/** `in_board` is the normal state for a resolved deep link — the UI treats it as null. */
export function normalizeFocusedOutfit(
  focused: FocusedOutfitResolution | null | undefined
): FocusedOutfitResolution | null {
  if (!focused) return null;
  return focused.status === "in_board" ? null : focused;
}

export function toHeadSlice(payload: TodayViewPayload): HeadSlice {
  return {
    snapshotKey: payload.snapshotKey,
    todayWeather: payload.todayWeather,
    todayOutfits: payload.todayOutfits.slice(0, TODAY_HEAD_LIMIT),
    todayOutfitsTotal: payload.todayOutfitsTotal ?? payload.todayOutfits.length,
    lookbooksCount: payload.lookbooksCount,
    closetSummary: payload.closetSummary,
    focusedOutfit: normalizeFocusedOutfit(payload.focusedOutfit),
  };
}

export function toBoardSlice(payload: TodayViewPayload): BoardSlice {
  return {
    snapshotKey: payload.snapshotKey,
    todayWeather: payload.todayWeather,
    todayOutfits: payload.todayOutfits,
    todayOutfitsTotal: payload.todayOutfitsTotal ?? payload.todayOutfits.length,
    lookbooksCount: payload.lookbooksCount,
    closetSummary: payload.closetSummary,
    focusedOutfit: normalizeFocusedOutfit(payload.focusedOutfit),
  };
}

export interface FullSnapshotSlices {
  snapshotKey?: string | null;
  weekSnapshotKey?: string | null;
  todayWeather: DailyForecastSummary;
  todayOutfits: ScoredOutfit[];
  todayOutfitsTotal?: number;
  lookbooksCount: number;
  closetSummary: ClosetSummary;
  focusedOutfit?: FocusedOutfitResolution | null;
  weekPlan?: WeekPlanDay[];
  forecasts?: DailyForecastSummary[];
}

export type WorkspaceSliceEvent =
  | { type: "reset-today" }
  | { type: "reset-all" }
  | {
      type: "head";
      payload: TodayViewPayload;
      generation: number;
      currentGeneration: number;
      replaceStaleBoard?: boolean;
    }
  | {
      type: "board";
      payload: TodayViewPayload;
      generation: number;
      currentGeneration: number;
    }
  | {
      type: "week";
      payload: WeekViewPayload;
      generation: number;
      currentGeneration: number;
    }
  | {
      type: "full";
      payload: FullSnapshotSlices;
      includeWeek: boolean;
      generation: number;
      currentGeneration: number;
    };

/**
 * Pure slice reducer. Generation checks reject late responses from an older
 * query; snapshot-key checks stop an old head from overlaying a newer board.
 */
export function reduceWorkspaceSlices(
  state: WorkspaceSliceState,
  event: WorkspaceSliceEvent
): WorkspaceSliceState {
  switch (event.type) {
    case "reset-today":
      if (!state.head && !state.board) return state;
      return { ...state, head: null, board: null };
    case "reset-all":
      if (!state.head && !state.board && !state.week) return state;
      return EMPTY_WORKSPACE_SLICES;
    case "head": {
      if (event.generation !== event.currentGeneration) return state;
      if (state.board && !event.replaceStaleBoard) {
        // A board (or full snapshot) is already authoritative; never let a
        // five-item head shorten it. A different snapshot key means the head
        // belongs to an older solve — discard it.
        return state;
      }
      if (event.replaceStaleBoard) {
        return { ...state, head: toHeadSlice(event.payload), board: null };
      }
      return { ...state, head: toHeadSlice(event.payload) };
    }
    case "board": {
      if (event.generation !== event.currentGeneration) return state;
      const board = toBoardSlice(event.payload);
      // The board is the definitive 75-look solve. Derive the head from it so
      // both projections always share one order.
      return { ...state, board, head: toHeadSlice(event.payload) };
    }
    case "week": {
      if (event.generation !== event.currentGeneration) return state;
      return {
        ...state,
        week: {
          snapshotKey: event.payload.snapshotKey,
          weekPlan: event.payload.weekPlan,
          forecasts: event.payload.forecasts,
        },
      };
    }
    case "full": {
      if (event.generation !== event.currentGeneration) return state;
      const full = event.payload;
      const incomingSnapshot = full.snapshotKey || state.board?.snapshotKey || "";
      if (
        state.board &&
        incomingSnapshot &&
        state.board.snapshotKey === incomingSnapshot &&
        state.board.todayOutfits.length > full.todayOutfits.length
      ) {
        // A same-snapshot full response must never shorten an already loaded
        // board (for example a compatibility refresh that raced a board read).
        return state;
      }
      const board: BoardSlice = {
        snapshotKey: incomingSnapshot,
        todayWeather: full.todayWeather,
        todayOutfits: full.todayOutfits,
        todayOutfitsTotal: full.todayOutfitsTotal ?? full.todayOutfits.length,
        lookbooksCount: full.lookbooksCount,
        closetSummary: full.closetSummary,
        focusedOutfit: normalizeFocusedOutfit(full.focusedOutfit),
      };
      const head: HeadSlice = {
        ...board,
        todayOutfits: board.todayOutfits.slice(0, TODAY_HEAD_LIMIT),
      };
      const week = event.includeWeek
        ? {
            snapshotKey: full.weekSnapshotKey || state.week?.snapshotKey || "",
            weekPlan: full.weekPlan ?? [],
            forecasts: full.forecasts ?? [],
          }
        : state.week;
      return { head, board, week };
    }
    default:
      return state;
  }
}

export function selectTodayOutfits(state: WorkspaceSliceState): ScoredOutfit[] {
  return state.board?.todayOutfits ?? state.head?.todayOutfits ?? [];
}

export function selectTodayWeather(
  state: WorkspaceSliceState
): DailyForecastSummary | null {
  return state.board?.todayWeather ?? state.head?.todayWeather ?? null;
}

export function selectTodayLookbooksCount(state: WorkspaceSliceState): number {
  return state.board?.lookbooksCount ?? state.head?.lookbooksCount ?? 0;
}

export function selectClosetSummary(state: WorkspaceSliceState): ClosetSummary | null {
  return state.board?.closetSummary ?? state.head?.closetSummary ?? null;
}

export function selectTodayOutfitsTotal(state: WorkspaceSliceState): number {
  return state.board?.todayOutfitsTotal ?? state.head?.todayOutfitsTotal ?? selectTodayOutfits(state).length;
}

export function selectFocusedOutfit(
  state: WorkspaceSliceState
): FocusedOutfitResolution | null {
  return state.board?.focusedOutfit ?? state.head?.focusedOutfit ?? null;
}

export function isHeadReady(state: WorkspaceSliceState): boolean {
  return state.head !== null || state.board !== null;
}

export function isBoardReady(state: WorkspaceSliceState): boolean {
  return state.board !== null;
}

/* ---------------------------------------------------------------------------
 * Request planning
 * ------------------------------------------------------------------------- */

export interface StaleSlices {
  today: boolean;
  board: boolean;
  week: boolean;
  full: boolean;
}

export const EMPTY_STALE_SLICES: StaleSlices = {
  today: false,
  board: false,
  week: false,
  full: false,
};

export interface WorkspaceRequestInput {
  routeReady: boolean;
  tab: ActiveTab;
  todayView: TodayViewMode;
  hasBoot: boolean;
  hasHead: boolean;
  hasBoard: boolean;
  hasWeek: boolean;
  hasFull: boolean;
  /**
   * Set when the unified mobile Today stage needs the full 75-look board (for
   * example after swiping past Look 03 or activating a board filter/slot swap)
   * without forcing `view=deck` on initial boot.
   */
  wantBoard?: boolean;
  /**
   * Set when the empty-Today auto-relax rule needs the five-day plan to
   * decide whether to switch to casual weekend. Only ever true for an empty
   * office_smart Today with no pin/deep link.
   */
  wantWeek: boolean;
  /**
   * HD-046 lazy invalidation flags for already-loaded off-screen slices.
   */
  staleSlices?: Partial<StaleSlices>;
}

export interface WorkspaceRequestPlan {
  boot: boolean;
  today: boolean;
  board: boolean;
  week: boolean;
  full: boolean;
}

export const EMPTY_REQUEST_PLAN: WorkspaceRequestPlan = {
  boot: false,
  today: false,
  board: false,
  week: false,
  full: false,
};

export function planWorkspaceRequests(input: WorkspaceRequestInput): WorkspaceRequestPlan {
  if (!input.routeReady) return { ...EMPTY_REQUEST_PLAN };
  const plan: WorkspaceRequestPlan = { boot: !input.hasBoot, today: false, board: false, week: false, full: false };
  const stale = input.staleSlices;
  // Only hydrated slices count for Today. A full snapshot from an earlier
  // mode/query still lives in the model (for non-Today tabs) after `reset-today`
  // and must not suppress the new mode's head/board request.
  const hasTodayData = input.hasHead || input.hasBoard;

  if (input.tab === "today") {
    if (input.todayView === "deck") {
      // Deck and deep links always need the full board — never settle for the
      // five-item head. A full response hydrates the board slice too.
      plan.board = !input.hasBoard || Boolean(stale?.board);
    } else {
      plan.today = !hasTodayData || Boolean(stale?.today);
      if (input.wantBoard && (!input.hasBoard || Boolean(stale?.board))) {
        plan.board = true;
      }
    }
  } else if (input.tab === "week") {
    plan.week = !input.hasWeek || Boolean(stale?.week);
  } else {
    plan.full = !input.hasFull || Boolean(stale?.full);
  }

  if (input.wantWeek && (!input.hasWeek || Boolean(stale?.week))) plan.week = true;
  return plan;
}

/* ---------------------------------------------------------------------------
 * Post-mutation staged refresh planning (HD-046)
 * ------------------------------------------------------------------------- */

export type MutationPatchTarget = "bakeQueue" | "archivedCombinations" | "tasteProfile";

const PATCH_ONLY_TARGETS: Record<string, MutationPatchTarget> = {
  queue_bake_lookbook: "bakeQueue",
  remove_bake_queue_item: "bakeQueue",
  clear_bake_queue: "bakeQueue",
  update_archived_reason: "archivedCombinations",
  dismiss_taste_calibrator_prompt: "tasteProfile",
};

export interface PostMutationRefreshInput {
  action: string;
  activeTab: ActiveTab;
  todayView: TodayViewMode;
  isMobile: boolean;
  wantBoard: boolean;
  hasBoardLoaded: boolean;
  loadedSlices: {
    head: boolean;
    board: boolean;
    week: boolean;
    full: boolean;
  };
}

export interface PostMutationRefreshPlan {
  mode: "patch_only" | "refetch_active";
  patchTarget?: MutationPatchTarget;
  fetch: {
    today: boolean;
    board: boolean;
    week: boolean;
    full: boolean;
    includeWeek: boolean;
  };
  markStale: StaleSlices;
}

export function planPostMutationRefresh(input: PostMutationRefreshInput): PostMutationRefreshPlan {
  const patchTarget = hasOwn(PATCH_ONLY_TARGETS, input.action)
    ? PATCH_ONLY_TARGETS[input.action]
    : undefined;
  if (patchTarget) {
    return {
      mode: "patch_only",
      patchTarget,
      fetch: { today: false, board: false, week: false, full: false, includeWeek: false },
      markStale: { ...EMPTY_STALE_SLICES },
    };
  }

  const { activeTab, todayView, isMobile, wantBoard, hasBoardLoaded, loadedSlices } = input;
  if (activeTab === "today") {
    const needsBoard = todayView === "deck" || (isMobile && (wantBoard || hasBoardLoaded));
    if (needsBoard) {
      return {
        mode: "refetch_active",
        fetch: { today: false, board: true, week: false, full: false, includeWeek: false },
        markStale: {
          today: false,
          board: false,
          week: loadedSlices.week,
          full: loadedSlices.full,
        },
      };
    }
    return {
      mode: "refetch_active",
      fetch: { today: true, board: false, week: false, full: false, includeWeek: false },
      markStale: {
        today: false,
        board: loadedSlices.board,
        week: loadedSlices.week,
        full: loadedSlices.full,
      },
    };
  }

  if (activeTab === "week") {
    return {
      mode: "refetch_active",
      fetch: { today: false, board: false, week: true, full: false, includeWeek: false },
      markStale: {
        today: loadedSlices.head,
        board: loadedSlices.board,
        week: false,
        full: loadedSlices.full,
      },
    };
  }

  return {
    mode: "refetch_active",
    fetch: { today: false, board: false, week: false, full: true, includeWeek: false },
    markStale: {
      today: false,
      board: false,
      week: loadedSlices.week,
      full: false,
    },
  };
}

/* ---------------------------------------------------------------------------
 * Empty-Today auto-relax (lazy Week consumer)
 * ------------------------------------------------------------------------- */

export interface EmptyTodayFallbackInput {
  headReady: boolean;
  todayOutfitsCount: number;
  mode: DayMode;
  lockedCount: number;
  outfit: string | null;
  hasExplicitMode: boolean;
  garmentsCount: number;
  weekLoaded: boolean;
  alreadyRelaxed: boolean;
}

export function shouldResolveEmptyTodayFallback(input: EmptyTodayFallbackInput): boolean {
  if (!input.headReady || input.weekLoaded || input.alreadyRelaxed) return false;
  if (input.todayOutfitsCount > 0) return false;
  if (input.mode !== "office_smart") return false;
  if (input.lockedCount > 0 || input.outfit) return false;
  if (input.hasExplicitMode) return false;
  if (input.garmentsCount <= 0) return false;
  return true;
}

export interface AutoRelaxInput {
  weekReady: boolean;
  weekPlan: WeekPlanDay[];
  mode: DayMode;
  lockedCount: number;
  outfit: string | null;
  hasExplicitMode: boolean;
  alreadyRelaxed: boolean;
}

export function shouldAutoRelaxToCasualWeekend(input: AutoRelaxInput): boolean {
  if (!input.weekReady || input.alreadyRelaxed) return false;
  if (input.mode !== "office_smart") return false;
  if (input.lockedCount > 0 || input.outfit) return false;
  if (input.hasExplicitMode) return false;
  return input.weekPlan.some((d) => d.outfit !== null);
}

/* ---------------------------------------------------------------------------
 * Closet summary (shared by server projections and the Today empty state)
 * ------------------------------------------------------------------------- */

/* ---------------------------------------------------------------------------
 * Query building
 * ------------------------------------------------------------------------- */

export interface StateQueryInput {
  view?: StateView;
  mode?: DayMode;
  locked?: string[];
  tempOverride?: string;
  rainOverride?: string;
  outfit?: string | null;
  includeWeek?: boolean;
  slim?: boolean;
  compact?: boolean;
}

export function buildStateQuery(input: StateQueryInput): string {
  const params = new URLSearchParams();
  if (input.view) params.set("view", input.view);
  if (input.mode) params.set("mode", input.mode);
  if (input.locked && input.locked.length > 0) params.set("locked", input.locked.join(","));
  if (input.tempOverride) params.set("tempOverride", input.tempOverride);
  if (input.rainOverride) params.set("rainOverride", input.rainOverride);
  if (input.outfit) params.set("outfit", input.outfit);
  if (input.includeWeek !== undefined) params.set("includeWeek", input.includeWeek ? "1" : "0");
  if (input.slim) params.set("slim", "1");
  if (input.compact) params.set("compact", "1");
  return params.toString();
}

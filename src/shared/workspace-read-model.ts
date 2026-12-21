/**
 * @module shared/workspace-read-model
 * OWNS: Pure HD-041 staged `/api/state` request planner, generation-guarded slice reducer, and empty-Today fallback rules.
 * COLLABORATORS: `./closet-summary`, `./url-router`, consumed by `useWorkspaceData` and `useWorkspaceOrchestrator`
 * INVARIANTS & TRAPS: Pure isomorphic TS; late head responses must never shorten an already-loaded 75-look board.
 * DEBUG TRIAGE: Unnecessary `board`/`week` fetch on boot -> `planWorkspaceRequests()` / `shouldResolveEmptyTodayFallback()`.
 */

import type {
  AppConfig,
  CurrentUserPayload,
  DailyForecastSummary,
  DayMode,
  DirectImgenMode,
  FocusedOutfitResolution,
  InstancePolicySummary,
  NightlySchedulerStatus,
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
      if (state.board) {
        // A board (or full snapshot) is already authoritative; never let a
        // five-item head shorten it. A different snapshot key means the head
        // belongs to an older solve — discard it.
        return state;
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
  // Only hydrated slices count for Today. A full snapshot from an earlier
  // mode/query still lives in the model (for non-Today tabs) after `reset-today`
  // and must not suppress the new mode's head/board request.
  const hasTodayData = input.hasHead || input.hasBoard;

  if (input.tab === "today") {
    if (input.todayView === "deck") {
      // Deck and deep links always need the full board — never settle for the
      // five-item head. A full response hydrates the board slice too.
      plan.board = !input.hasBoard;
    } else {
      plan.today = !hasTodayData;
      if (input.wantBoard && !input.hasBoard) {
        plan.board = true;
      }
    }
  } else if (input.tab === "week") {
    plan.week = !input.hasWeek;
  } else {
    plan.full = !input.hasFull;
  }

  if (input.wantWeek && !input.hasWeek) plan.week = true;
  return plan;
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
  return params.toString();
}

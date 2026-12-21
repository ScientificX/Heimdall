import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeClosetSummary } from "@/shared/closet-summary";
import {
  EMPTY_WORKSPACE_SLICES,
  TODAY_HEAD_LIMIT,
  buildStateQuery,
  compactBoardPayload,
  hydrateTodayViewPayload,
  isBoardReady,
  isHeadReady,
  normalizeFocusedOutfit,
  planPostMutationRefresh,
  planWorkspaceRequests,
  reduceWorkspaceSlices,
  selectFocusedOutfit,
  selectTodayOutfits,
  selectTodayWeather,
  shouldAutoRelaxToCasualWeekend,
  shouldResolveEmptyTodayFallback,
  toBoardSlice,
  toHeadSlice,
  type TodayViewPayload,
  type WeekViewPayload,
  type WorkspaceSliceState,
} from "@/shared/workspace-read-model";
import { makeGarment, makeMenswearWardrobe } from "@/../tests/helpers/fixtures";
import type {
  DailyForecastSummary,
  DayMode,
  FocusedOutfitResolution,
  ScoredOutfit,
} from "@/types";

function outfit(n: number, dayMode: DayMode = "office_smart"): ScoredOutfit {
  const garment = makeGarment({ id: `g_${n}`, category: "shirt" });
  return {
    signatureHash: `hash${String(n).padStart(8, "0")}`,
    semanticKey: `sem${n}`,
    dayMode,
    slots: { baseTop: garment, trousers: null, footwear: garment },
    garmentIds: [garment.id],
    totalScore: 100 - n,
    peeledScore: 90 - n,
    breakdown: {
      colorHarmony: 20,
      patternBalance: 10,
      weatherAndThermal: 15,
      officePeelability: 10,
      silhouetteAndCollar: 8,
      rotationAndTaste: 8,
      oklchDeltaL: 0.2,
    },
    whyItWorks: [],
    cautions: [],
    lookbookImage: n % 2 === 0 ? `/api/media/lookbooks/${n}.webp` : null,
    lookbookMatchType: null,
  };
}

function weather(temp = 12): DailyForecastSummary {
  const slice = {
    label: "Morning",
    tempC: temp,
    feelsLikeC: temp,
    rainProbPct: 10,
    rainMm: 0,
    windKmh: 5,
    summary: "Dry",
  };
  return {
    date: "2026-12-19",
    dayName: "Sat",
    morningCommute: slice,
    officeIndoor: { ...slice, label: "Indoor" },
    eveningReturn: { ...slice, label: "Evening" },
    commuteRainRisk: false,
    effectiveTempC: temp,
  };
}

function todayPayload(count: number, options?: { snapshotKey?: string }): TodayViewPayload {
  const outfits = Array.from({ length: count }, (_, i) => outfit(i + 1));
  return {
    snapshotKey: options?.snapshotKey ?? "snap_a",
    todayWeather: weather(),
    todayOutfits: outfits,
    todayOutfitsTotal: count,
    lookbooksCount: 3,
    closetSummary: { garmentsCount: 10, missingCoreSlots: [], hasFallbackTaggedInCloset: false },
    focusedOutfit: null,
  };
}

function offsetPayload(count: number, offset: number): TodayViewPayload {
  const p = todayPayload(count);
  p.todayOutfits = p.todayOutfits.map((_, i) => outfit(offset + i + 1));
  return p;
}

function weekPayload(): WeekViewPayload {
  return {
    snapshotKey: "week_a",
    weekPlan: Array.from({ length: 5 }, (_, i) => ({
      day: { ...weather(), dayName: `D${i}` },
      mode: "office_smart" as DayMode,
      outfit: i === 0 ? null : outfit(i + 20),
    })),
    forecasts: [weather()],
  };
}

const HEAD_REQ = {
  routeReady: true,
  tab: "today" as const,
  todayView: "top5" as const,
  hasBoot: false,
  hasHead: false,
  hasBoard: false,
  hasWeek: false,
  hasFull: false,
  wantWeek: false,
};

describe("HD-041 workspace read model — request planning", () => {
  it("top-5 boot requests boot + today only; never Board or Week", () => {
    const plan = planWorkspaceRequests(HEAD_REQ);
    assert.deepEqual(plan, { boot: true, today: true, board: false, week: false, full: false });
  });

  it("never requests anything before the route is parsed", () => {
    assert.deepEqual(planWorkspaceRequests({ ...HEAD_REQ, routeReady: false }), {
      boot: false,
      today: false,
      board: false,
      week: false,
      full: false,
    });
  });

  it("default-Deck and deep links request the Board, not a top-5 head", () => {
    const plan = planWorkspaceRequests({ ...HEAD_REQ, todayView: "deck", hasBoot: true });
    assert.equal(plan.today, false);
    assert.equal(plan.board, true);
    assert.equal(plan.week, false);
    assert.equal(plan.full, false);

    // Once the board is loaded, nothing further is requested.
    const done = planWorkspaceRequests({
      ...HEAD_REQ,
      todayView: "deck",
      hasBoot: true,
      hasBoard: true,
      hasHead: true,
    });
    assert.deepEqual(done, { boot: false, today: false, board: false, week: false, full: false });
  });

  it("still requests a fresh head after a query reset while an old full snapshot is present", () => {
    const plan = planWorkspaceRequests({
      ...HEAD_REQ,
      hasBoot: true,
      hasFull: true,
      hasHead: false,
      hasBoard: false,
    });
    assert.equal(plan.today, true);
    assert.equal(plan.full, false);

    const deckPlan = planWorkspaceRequests({
      ...HEAD_REQ,
      todayView: "deck",
      hasBoot: true,
      hasFull: true,
      hasHead: false,
      hasBoard: false,
    });
    assert.equal(deckPlan.board, true);
  });

  it("requests Week only for the Week tab or the empty-Today fallback", () => {
    assert.equal(
      planWorkspaceRequests({ ...HEAD_REQ, tab: "week", hasBoot: true }).week,
      true
    );
    assert.equal(planWorkspaceRequests({ ...HEAD_REQ, hasBoot: true, wantWeek: true }).week, true);
    assert.equal(
      planWorkspaceRequests({ ...HEAD_REQ, hasBoot: true, hasWeek: true, wantWeek: true }).week,
      false
    );
  });

  it("non-Today tabs use the full snapshot", () => {
    for (const tab of ["laundry", "closet", "queues", "config"] as const) {
      const plan = planWorkspaceRequests({ ...HEAD_REQ, tab, hasBoot: true });
      assert.equal(plan.full, true);
      assert.equal(plan.today, false);
      assert.equal(plan.board, false);
      assert.equal(plan.week, false);
    }
  });
});

describe("HD-041 workspace read model — slice reducer and snapshots", () => {
  it("projects a head to five and keeps the full board separate", () => {
    const full = todayPayload(12);
    const head = toHeadSlice(full);
    assert.equal(head.todayOutfits.length, TODAY_HEAD_LIMIT);
    assert.equal(head.todayOutfitsTotal, 12);
    const board = toBoardSlice(full);
    assert.equal(board.todayOutfits.length, 12);
    assert.equal(board.todayOutfits[0].signatureHash, full.todayOutfits[0].signatureHash);
  });

  it("accepts a head and later a board for the same snapshot; head derives from board", () => {
    const head = todayPayload(5);
    let state: WorkspaceSliceState = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "head",
      payload: head,
      generation: 1,
      currentGeneration: 1,
    });
    assert.equal(isHeadReady(state), true);
    assert.equal(isBoardReady(state), false);
    assert.equal(selectTodayOutfits(state).length, 5);

    const board = todayPayload(75);
    state = reduceWorkspaceSlices(state, {
      type: "board",
      payload: board,
      generation: 1,
      currentGeneration: 1,
    });
    assert.equal(isBoardReady(state), true);
    assert.equal(state.board?.todayOutfits.length, 75);
    assert.equal(state.head?.todayOutfits.length, TODAY_HEAD_LIMIT);
    assert.equal(selectTodayOutfits(state).length, 75);
  });

  it("a late head response never shortens an already-loaded board", () => {
    let state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "board",
      payload: todayPayload(75),
      generation: 1,
      currentGeneration: 1,
    });
    const boardRef = state.board;
    state = reduceWorkspaceSlices(state, {
      type: "head",
      payload: todayPayload(5),
      generation: 1,
      currentGeneration: 1,
    });
    assert.equal(state.board, boardRef);
    assert.equal(selectTodayOutfits(state).length, 75);
  });

  it("discards any response from an older generation", () => {
    const base = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "head",
      payload: todayPayload(5),
      generation: 2,
      currentGeneration: 2,
    });
    const stale = reduceWorkspaceSlices(base, {
      type: "head",
      payload: todayPayload(5, { snapshotKey: "snap_old" }),
      generation: 1,
      currentGeneration: 2,
    });
    assert.equal(stale, base);

    const staleBoard = reduceWorkspaceSlices(base, {
      type: "board",
      payload: todayPayload(75, { snapshotKey: "snap_old" }),
      generation: 1,
      currentGeneration: 2,
    });
    assert.equal(staleBoard, base);

    const staleWeek = reduceWorkspaceSlices(base, {
      type: "week",
      payload: weekPayload(),
      generation: 1,
      currentGeneration: 2,
    });
    assert.equal(staleWeek, base);
  });

  it("a board from a newer snapshot replaces the old head and derives a matching head", () => {
    let state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "head",
      payload: todayPayload(5, { snapshotKey: "snap_old" }),
      generation: 1,
      currentGeneration: 1,
    });
    const next = offsetPayload(75, 100);
    next.snapshotKey = "snap_new";
    state = reduceWorkspaceSlices(state, {
      type: "board",
      payload: next,
      generation: 1,
      currentGeneration: 1,
    });
    assert.equal(state.board?.snapshotKey, "snap_new");
    assert.equal(state.head?.snapshotKey, "snap_new");
    assert.equal(state.head?.todayOutfits[0].signatureHash, next.todayOutfits[0].signatureHash);
  });

  it("a head from another snapshot is discarded once a board exists", () => {
    let state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "board",
      payload: todayPayload(75, { snapshotKey: "snap_new" }),
      generation: 1,
      currentGeneration: 1,
    });
    const ref = state;
    state = reduceWorkspaceSlices(state, {
      type: "head",
      payload: todayPayload(5, { snapshotKey: "snap_old" }),
      generation: 1,
      currentGeneration: 1,
    });
    assert.equal(state, ref);
  });

  it("a full snapshot hydrates head, board and (only when asked) week without shortening a board", () => {
    let state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "board",
      payload: todayPayload(75),
      generation: 1,
      currentGeneration: 1,
    });
    const boardRef = state.board;
    const week = weekPayload();

    // Same snapshot, full carries a shorter list: keep the existing board.
    const shortFull = {
      snapshotKey: "snap_a",
      todayWeather: weather(),
      todayOutfits: [outfit(1), outfit(2)],
      todayOutfitsTotal: 75,
      lookbooksCount: 3,
      closetSummary: { garmentsCount: 10, missingCoreSlots: [], hasFallbackTaggedInCloset: false },
      weekPlan: week.weekPlan,
      forecasts: week.forecasts,
      weekSnapshotKey: week.snapshotKey,
    };
    const afterShort = reduceWorkspaceSlices(state, {
      type: "full",
      payload: shortFull,
      includeWeek: true,
      generation: 2,
      currentGeneration: 2,
    });
    assert.equal(afterShort.board, boardRef);

    // A full refresh hydrates everything and attaches the week slice.
    const full = {
      ...todayPayload(75),
      weekPlan: week.weekPlan,
      forecasts: week.forecasts,
      weekSnapshotKey: week.snapshotKey,
    };
    state = reduceWorkspaceSlices(state, {
      type: "full",
      payload: full,
      includeWeek: true,
      generation: 2,
      currentGeneration: 2,
    });
    assert.equal(state.board?.todayOutfits.length, 75);
    assert.equal(state.week?.weekPlan.length, 5);
    assert.equal(state.week?.snapshotKey, week.snapshotKey);

    // includeWeek=false leaves an already-loaded week slice intact.
    const noWeek = reduceWorkspaceSlices(state, {
      type: "full",
      payload: { ...todayPayload(75), weekPlan: [], forecasts: [] },
      includeWeek: false,
      generation: 3,
      currentGeneration: 3,
    });
    assert.equal(noWeek.week?.weekPlan.length, 5);
  });

  it("reset-today removes today slices but keeps the deferred week slice", () => {
    let state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "board",
      payload: todayPayload(75),
      generation: 1,
      currentGeneration: 1,
    });
    state = reduceWorkspaceSlices(state, {
      type: "week",
      payload: weekPayload(),
      generation: 1,
      currentGeneration: 1,
    });
    state = reduceWorkspaceSlices(state, { type: "reset-today" });
    assert.equal(state.head, null);
    assert.equal(state.board, null);
    assert.equal(state.week?.weekPlan.length, 5);
    assert.equal(isHeadReady(state), false);
  });

  it("normalizes in_board focus and selects the right weather/outfit source", () => {
    const focused: FocusedOutfitResolution = {
      signatureHash: "hash00000001",
      status: "in_board",
      outfit: null,
    };
    assert.equal(normalizeFocusedOutfit(focused), null);
    assert.equal(normalizeFocusedOutfit({ ...focused, status: "not_found" })?.status, "not_found");
    assert.equal(selectFocusedOutfit(EMPTY_WORKSPACE_SLICES), null);
    assert.equal(selectTodayWeather(EMPTY_WORKSPACE_SLICES), null);
    const payload = todayPayload(5);
    payload.focusedOutfit = focused;
    const state = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "head",
      payload,
      generation: 1,
      currentGeneration: 1,
    });
    // An in_board resolution means "in the board"; the UI must not show a
    // false "not found" just because the hash is outside the five-item head.
    assert.equal(selectFocusedOutfit(state), null);
    assert.equal(selectTodayWeather(state)?.effectiveTempC, 12);
  });
});

describe("HD-041 workspace read model — empty-Today fallback", () => {
  const fallbackBase = {
    headReady: true,
    todayOutfitsCount: 0,
    mode: "office_smart" as DayMode,
    lockedCount: 0,
    outfit: null,
    hasExplicitMode: false,
    garmentsCount: 10,
    weekLoaded: false,
    alreadyRelaxed: false,
  };

  it("asks for the Week slice only for an empty office_smart Today", () => {
    assert.equal(shouldResolveEmptyTodayFallback(fallbackBase), true);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, headReady: false }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, todayOutfitsCount: 1 }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, mode: "casual_weekend" }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, lockedCount: 1 }), false);
    assert.equal(
      shouldResolveEmptyTodayFallback({ ...fallbackBase, outfit: "hash00000001" }),
      false
    );
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, hasExplicitMode: true }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, garmentsCount: 0 }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, weekLoaded: true }), false);
    assert.equal(shouldResolveEmptyTodayFallback({ ...fallbackBase, alreadyRelaxed: true }), false);
  });

  it("auto-relaxes only after Week resolves and only when a fallback outfit exists", () => {
    const weekPlan = weekPayload().weekPlan;
    const base = {
      weekReady: true,
      weekPlan,
      mode: "office_smart" as DayMode,
      lockedCount: 0,
      outfit: null,
      hasExplicitMode: false,
      alreadyRelaxed: false,
    };
    assert.equal(shouldAutoRelaxToCasualWeekend(base), true);
    assert.equal(shouldAutoRelaxToCasualWeekend({ ...base, weekReady: false }), false);
    assert.equal(
      shouldAutoRelaxToCasualWeekend({
        ...base,
        weekPlan: weekPlan.map((d) => ({ ...d, outfit: null })),
      }),
      false
    );
    assert.equal(shouldAutoRelaxToCasualWeekend({ ...base, hasExplicitMode: true }), false);
    assert.equal(shouldAutoRelaxToCasualWeekend({ ...base, alreadyRelaxed: true }), false);
    assert.equal(shouldAutoRelaxToCasualWeekend({ ...base, outfit: "hash00000001" }), false);
    assert.equal(shouldAutoRelaxToCasualWeekend({ ...base, lockedCount: 2 }), false);
  });
});

describe("HD-041 workspace read model — small helpers", () => {
  it("builds state queries with the right view parameters", () => {
    const today = new URLSearchParams(
      buildStateQuery({
        view: "today",
        mode: "sharp_tailoring",
        locked: ["a", "b"],
        tempOverride: "4",
        rainOverride: "true",
      })
    );
    assert.equal(today.get("view"), "today");
    assert.equal(today.get("mode"), "sharp_tailoring");
    assert.equal(today.get("locked"), "a,b");
    assert.equal(today.get("tempOverride"), "4");
    assert.equal(today.get("rainOverride"), "true");

    // HD-047 wantBoard extends a top5 Today head to the cached 75-look board on demand
    assert.deepEqual(planWorkspaceRequests({ ...HEAD_REQ, hasBoot: true, hasHead: true }), {
      boot: false,
      today: false,
      board: false,
      week: false,
      full: false,
    });
    assert.deepEqual(
      planWorkspaceRequests({ ...HEAD_REQ, hasBoot: true, hasHead: true, wantBoard: true }),
      {
        boot: false,
        today: false,
        board: true,
        week: false,
        full: false,
      }
    );
    assert.deepEqual(
      planWorkspaceRequests({
        ...HEAD_REQ,
        hasBoot: true,
        hasHead: true,
        hasBoard: true,
        wantBoard: true,
      }),
      {
        boot: false,
        today: false,
        board: false,
        week: false,
        full: false,
      }
    );
    assert.equal(today.get("includeWeek"), null);

    const full = new URLSearchParams(buildStateQuery({ view: "full", includeWeek: true }));
    assert.equal(full.get("includeWeek"), "1");
    const week = new URLSearchParams(buildStateQuery({ view: "week", outfit: "abc" }));
    assert.equal(week.get("outfit"), "abc");

    const compactBoard = new URLSearchParams(buildStateQuery({ view: "board", compact: true }));
    assert.equal(compactBoard.get("view"), "board");
    assert.equal(compactBoard.get("compact"), "1");
    assert.equal(new URLSearchParams(buildStateQuery({ view: "board" })).get("compact"), null);
  });

  it("computes the closet summary used by the Today empty state", () => {
    const empty = computeClosetSummary([], true);
    assert.deepEqual(empty.missingCoreSlots, [
      "Footwear",
      "Trousers / Skirt / One-Piece",
      "Top / Knitwear",
    ]);
    assert.equal(empty.garmentsCount, 0);

    const wardrobe = makeMenswearWardrobe();
    const summary = computeClosetSummary(wardrobe, true);
    assert.equal(summary.garmentsCount, wardrobe.length);
    assert.deepEqual(summary.missingCoreSlots, []);

    const incomingOnly = [
      makeGarment({ id: "inc_shoe", category: "footwear", status: "incoming" }),
      makeGarment({ id: "inc_top", category: "shirt", status: "incoming" }),
      makeGarment({ id: "inc_bottom", category: "trousers", status: "incoming" }),
    ];
    assert.equal(computeClosetSummary(incomingOnly, false).missingCoreSlots.length, 3);
    assert.deepEqual(computeClosetSummary(incomingOnly, true).missingCoreSlots, []);

    const fallback = [
      makeGarment({
        id: "fallback_shirt",
        category: "shirt",
        notes: "Cataloged via Heimdall enrichment pipeline",
      }),
    ];
    assert.equal(computeClosetSummary(fallback, true).hasFallbackTaggedInCloset, true);
  });
});

describe("HD-046 workspace read model — staged mutation refreshes & compact board hydration", () => {
  it("plans zero-fetch patch-only updates for queue, archive reason, and prompt dismiss actions", () => {
    const cases: Array<[string, "bakeQueue" | "archivedCombinations" | "tasteProfile"]> = [
      ["queue_bake_lookbook", "bakeQueue"],
      ["remove_bake_queue_item", "bakeQueue"],
      ["clear_bake_queue", "bakeQueue"],
      ["update_archived_reason", "archivedCombinations"],
      ["dismiss_taste_calibrator_prompt", "tasteProfile"],
    ];
    for (const [action, expectedTarget] of cases) {
      const plan = planPostMutationRefresh({
        action,
        activeTab: "today",
        todayView: "deck",
        isMobile: false,
        wantBoard: true,
        hasBoardLoaded: true,
        loadedSlices: { head: true, board: true, week: true, full: true },
      });
      assert.deepEqual(plan, {
        mode: "patch_only",
        patchTarget: expectedTarget,
        fetch: { today: false, board: false, week: false, full: false, includeWeek: false },
        markStale: { today: false, board: false, week: false, full: false },
      });
    }
  });

  it("refetches only the active slice and marks off-screen loaded slices stale on mutations", () => {
    const loadedAll = { head: true, board: true, week: true, full: true };

    for (const action of ["wear_outfit", "update_config", "job_progress", "job_completed"]) {
      // Desktop Top-5
      assert.deepEqual(
        planPostMutationRefresh({
          action,
          activeTab: "today",
          todayView: "top5",
          isMobile: false,
          wantBoard: false,
          hasBoardLoaded: true,
          loadedSlices: loadedAll,
        }),
        {
          mode: "refetch_active",
          fetch: { today: true, board: false, week: false, full: false, includeWeek: false },
          markStale: { today: false, board: true, week: true, full: true },
        }
      );

      // Desktop Deck
      assert.deepEqual(
        planPostMutationRefresh({
          action,
          activeTab: "today",
          todayView: "deck",
          isMobile: false,
          wantBoard: false,
          hasBoardLoaded: true,
          loadedSlices: loadedAll,
        }),
        {
          mode: "refetch_active",
          fetch: { today: false, board: true, week: false, full: false, includeWeek: false },
          markStale: { today: false, board: false, week: true, full: true },
        }
      );

      // Mobile unexpanded
      assert.deepEqual(
        planPostMutationRefresh({
          action,
          activeTab: "today",
          todayView: "top5",
          isMobile: true,
          wantBoard: false,
          hasBoardLoaded: false,
          loadedSlices: { head: true, board: false, week: true, full: false },
        }),
        {
          mode: "refetch_active",
          fetch: { today: true, board: false, week: false, full: false, includeWeek: false },
          markStale: { today: false, board: false, week: true, full: false },
        }
      );

      // Mobile expanded via wantBoard or already-loaded board
      for (const flags of [
        { wantBoard: true, hasBoardLoaded: false },
        { wantBoard: false, hasBoardLoaded: true },
      ]) {
        assert.deepEqual(
          planPostMutationRefresh({
            action,
            activeTab: "today",
            todayView: "top5",
            isMobile: true,
            ...flags,
            loadedSlices: loadedAll,
          }),
          {
            mode: "refetch_active",
            fetch: { today: false, board: true, week: false, full: false, includeWeek: false },
            markStale: { today: false, board: false, week: true, full: true },
          }
        );
      }

      // Week tab
      assert.deepEqual(
        planPostMutationRefresh({
          action,
          activeTab: "week",
          todayView: "top5",
          isMobile: false,
          wantBoard: false,
          hasBoardLoaded: true,
          loadedSlices: loadedAll,
        }),
        {
          mode: "refetch_active",
          fetch: { today: false, board: false, week: true, full: false, includeWeek: false },
          markStale: { today: true, board: true, week: false, full: true },
        }
      );

      // Non-Today/non-Week tabs refetch full without week and mark week stale
      for (const activeTab of ["laundry", "closet", "queues", "config"] as const) {
        assert.deepEqual(
          planPostMutationRefresh({
            action,
            activeTab,
            todayView: "top5",
            isMobile: false,
            wantBoard: false,
            hasBoardLoaded: true,
            loadedSlices: loadedAll,
          }),
          {
            mode: "refetch_active",
            fetch: { today: false, board: false, week: false, full: true, includeWeek: false },
            markStale: { today: false, board: false, week: true, full: false },
          }
        );
      }
    }
  });

  it("triggers lazy re-fetches in planWorkspaceRequests when staleSlices flags are set", () => {
    const loaded = {
      ...HEAD_REQ,
      hasBoot: true,
      hasHead: true,
      hasBoard: true,
      hasWeek: true,
      hasFull: true,
    };
    assert.deepEqual(
      planWorkspaceRequests({ ...loaded, tab: "today", todayView: "top5", staleSlices: { today: true } }),
      { boot: false, today: true, board: false, week: false, full: false }
    );
    assert.deepEqual(
      planWorkspaceRequests({
        ...loaded,
        tab: "today",
        todayView: "top5",
        wantBoard: true,
        staleSlices: { board: true },
      }),
      { boot: false, today: false, board: true, week: false, full: false }
    );
    assert.deepEqual(
      planWorkspaceRequests({ ...loaded, tab: "today", todayView: "deck", staleSlices: { board: true } }),
      { boot: false, today: false, board: true, week: false, full: false }
    );
    assert.deepEqual(
      planWorkspaceRequests({ ...loaded, tab: "week", staleSlices: { week: true } }),
      { boot: false, today: false, board: false, week: true, full: false }
    );
    assert.deepEqual(
      planWorkspaceRequests({ ...loaded, tab: "closet", staleSlices: { full: true } }),
      { boot: false, today: false, board: false, week: false, full: true }
    );
    assert.deepEqual(
      planWorkspaceRequests({ ...loaded, tab: "today", wantWeek: true, staleSlices: { week: true } }),
      { boot: false, today: false, board: false, week: true, full: false }
    );
  });

  it("replaces an existing board with a fresh head only when replaceStaleBoard is true", () => {
    const initial = reduceWorkspaceSlices(EMPTY_WORKSPACE_SLICES, {
      type: "board",
      payload: todayPayload(75, { snapshotKey: "snap_old" }),
      generation: 1,
      currentGeneration: 1,
    });
    const freshHead = offsetPayload(5, 200);
    freshHead.snapshotKey = "snap_fresh";

    // Default omitted & explicit false keep the HD-041 guard.
    assert.equal(
      reduceWorkspaceSlices(initial, {
        type: "head",
        payload: freshHead,
        generation: 1,
        currentGeneration: 1,
      }),
      initial
    );
    assert.equal(
      reduceWorkspaceSlices(initial, {
        type: "head",
        payload: freshHead,
        generation: 1,
        currentGeneration: 1,
        replaceStaleBoard: false,
      }),
      initial
    );

    // Explicit replaceStaleBoard updates head and clears the stale board.
    const replaced = reduceWorkspaceSlices(initial, {
      type: "head",
      payload: freshHead,
      generation: 1,
      currentGeneration: 1,
      replaceStaleBoard: true,
    });
    assert.equal(replaced.board, null);
    assert.equal(replaced.head?.snapshotKey, "snap_fresh");
    assert.equal(replaced.head?.todayOutfits.length, 5);
    assert.equal(replaced.head?.todayOutfits[0].signatureHash, freshHead.todayOutfits[0].signatureHash);
  });

  it("round-trips compact board payloads with deep equality, shared garment refs, and missing-ID errors", () => {
    const shirt = makeGarment({ id: "g_shirt", category: "shirt" });
    const knit = makeGarment({ id: "g_knit", category: "knitwear" });
    const blazer = makeGarment({ id: "g_blazer", category: "blazer_suit" });
    const trousers = makeGarment({ id: "g_trousers", category: "trousers" });
    const shoe = makeGarment({ id: "g_shoe", category: "footwear" });

    const baseOutfit = outfit(1);
    const fullPayload: TodayViewPayload = {
      snapshotKey: "snap_compact",
      todayWeather: weather(10),
      todayOutfits: [
        {
          ...baseOutfit,
          signatureHash: "hash_a",
          slots: {
            baseTop: shirt,
            midLayer: knit,
            blazer: null,
            outerwear: undefined,
            trousers,
            footwear: shoe,
          },
          garmentIds: [shirt.id, knit.id, trousers.id, shoe.id],
        },
        {
          ...baseOutfit,
          signatureHash: "hash_b",
          slots: {
            baseTop: shirt,
            blazer,
            trousers: null,
            footwear: shoe,
          },
          garmentIds: [shirt.id, blazer.id, shoe.id],
        },
      ],
      todayOutfitsTotal: 2,
      lookbooksCount: 1,
      closetSummary: { garmentsCount: 5, missingCoreSlots: [], hasFallbackTaggedInCloset: false },
      focusedOutfit: null,
    };

    // Non-compact payload passes through untouched.
    assert.equal(hydrateTodayViewPayload(fullPayload), fullPayload);

    const compact = compactBoardPayload(fullPayload);
    assert.deepEqual(Object.keys(compact.garmentsById).sort(), [
      "g_blazer",
      "g_knit",
      "g_shirt",
      "g_shoe",
      "g_trousers",
    ]);
    assert.equal(compact.todayOutfitsCompact[0].slots.blazer, null);
    assert.equal("outerwear" in compact.todayOutfitsCompact[0].slots, true);
    assert.equal(compact.todayOutfitsCompact[0].slots.outerwear, undefined);
    assert.equal("midLayer" in compact.todayOutfitsCompact[1].slots, false);

    const hydrated = hydrateTodayViewPayload(compact);
    assert.deepEqual(hydrated, fullPayload);
    assert.equal(hydrated.todayOutfits[0].slots.baseTop, hydrated.todayOutfits[1].slots.baseTop);
    assert.equal(hydrated.todayOutfits[0].slots.footwear, hydrated.todayOutfits[1].slots.footwear);

    // Missing required garment IDs throw descriptive errors.
    const missingBaseTop = {
      ...compact,
      garmentsById: { ...compact.garmentsById },
    };
    delete missingBaseTop.garmentsById.g_shirt;
    assert.throws(
      () => hydrateTodayViewPayload(missingBaseTop),
      /missing required baseTop garment "g_shirt" for outfit "hash_a"/
    );

    const missingFootwear = {
      ...compact,
      garmentsById: { ...compact.garmentsById },
    };
    delete missingFootwear.garmentsById.g_shoe;
    assert.throws(
      () => hydrateTodayViewPayload(missingFootwear),
      /missing required footwear garment "g_shoe" for outfit "hash_a"/
    );
  });
});

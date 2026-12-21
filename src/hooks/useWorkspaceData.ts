"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppConfig,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationOverviewPayload,
  DayMode,
  FormalityCombinationAudit,
  ScoredOutfit,
  TasteProfileConfig,
} from "@/types";

/**
 * @module hooks/useWorkspaceData
 * OWNS: Staged `/api/state` slice fetcher (`boot`, `today`, `board`, `week`, `full`) with compact board hydration, stale-slice invalidation, response-patched mutations, and generation-guarded cancellation.
 * COLLABORATORS: `@/shared/workspace-read-model`, `useWorkspaceOrchestrator`
 * INVARIANTS & TRAPS: Late responses from older request generations are dropped via reducer; `ensureBoard()` is idempotent; patch-only mutations must trigger 0 `/api/state` fetches.
 * DEBUG TRIAGE: Stale outfit list or slice stuck in error -> generation guard / `staleSlices` / `refreshForMutation` / `retryBoard` / `retryFull`.
 */
import type { ActiveTab, TodayViewMode } from "@/shared/url-router";
import {
  EMPTY_STALE_SLICES,
  EMPTY_WORKSPACE_SLICES,
  buildStateQuery,
  hydrateTodayViewPayload,
  planPostMutationRefresh,
  planWorkspaceRequests,
  reduceWorkspaceSlices,
  type BootViewPayload,
  type CompactBoardViewPayload,
  type StaleSlices,
  type TodayViewPayload,
  type WeekViewPayload,
  type WorkspaceSliceState,
} from "@/shared/workspace-read-model";
import type { AppStatePayload, NotifyOptions } from "@/hooks/today-types";

type SliceStatus = "idle" | "loading" | "ready" | "error";

interface WorkspaceModel {
  queryKey: string;
  boot: BootViewPayload | null;
  bootPending: boolean;
  bootError: string | null;
  slices: WorkspaceSliceState;
  staleSlices: StaleSlices;
  headPending: boolean;
  headError: string | null;
  boardPending: boolean;
  boardError: string | null;
  weekPending: boolean;
  weekError: string | null;
  full: AppStatePayload | null;
  bakeQueueOverride: BakeQueueItem[] | null;
  archivedOverride: ArchivedCombination[] | null;
  fullPending: boolean;
  fullError: string | null;
  optimistic: AppStatePayload | null;
  wantBoard: boolean;
  wantWeek: boolean;
}

export interface UseWorkspaceDataOptions {
  routeReady: boolean;
  tab: ActiveTab;
  mode: DayMode;
  lockedIds: string[];
  tempOverride: string;
  rainOverride: string;
  todayView: TodayViewMode;
  outfit: string | null;
  isMobile?: boolean;
  notify?: (msg: string, opts?: NotifyOptions) => void;
  onUnauthorized?: () => void;
}

export interface UseWorkspaceDataResult {
  boot: BootViewPayload | null;
  bootError: string | null;
  bootPending: boolean;
  state: AppStatePayload | null;
  todayOutfits: ScoredOutfit[];
  todayWeather: AppStatePayload["todayWeather"];
  todayOutfitsTotal: number;
  lookbooksCount: number;
  focusedOutfit: AppStatePayload["focusedOutfit"] | null;
  closetSummary: AppStatePayload["closetSummary"] | null;
  week: WorkspaceSliceState["week"];
  headReady: boolean;
  boardReady: boolean;
  weekReady: boolean;
  fullReady: boolean;
  headStatus: SliceStatus;
  headError: string | null;
  boardStatus: SliceStatus;
  boardError: string | null;
  weekStatus: SliceStatus;
  weekError: string | null;
  fullStatus: SliceStatus;
  fullError: string | null;
  busy: boolean;
  retryBoot: () => void;
  retryHead: () => void;
  retryBoard: () => void;
  retryWeek: () => void;
  retryFull: () => void;
  ensureBoard: () => void;
  ensureWeek: () => void;
  fetchFullState: (opts?: {
    m?: DayMode;
    locks?: string[];
    temp?: string;
    rain?: string;
    outfit?: string | null;
  }) => Promise<void>;
  refreshFull: () => Promise<void>;
  refreshForMutation: (action: string, responseData?: Record<string, unknown>) => Promise<void>;
  refreshActive: () => Promise<void>;
  invalidate: () => void;
  applyOptimistic: (updater: (prev: AppStatePayload) => AppStatePayload) => void;
  setState: React.Dispatch<React.SetStateAction<AppStatePayload | null>>;
}

function makeQueryKey(
  mode: DayMode,
  lockedIds: string[],
  tempOverride: string,
  rainOverride: string
): string {
  return `${mode}|${lockedIds.slice().sort().join(",")}|${tempOverride}|${rainOverride}`;
}

function deriveAppState(
  model: WorkspaceModel,
  queryKey: string
): AppStatePayload | null {
  if (!model.boot) return null;
  const sameQuery = model.queryKey === queryKey;
  const slices = sameQuery ? model.slices : EMPTY_WORKSPACE_SLICES;
  const boot = model.boot;
  const { head, board, week } = slices;
  const full = model.full;
  return {
    currentUser: full?.currentUser ?? boot.currentUser,
    instancePolicy: full?.instancePolicy ?? boot.instancePolicy,
    profileRefUrl: full?.profileRefUrl ?? boot.profileRefUrl ?? null,
    config: full?.config ?? boot.config,
    hasGeminiKey: full?.hasGeminiKey ?? boot.hasGeminiKey,
    hasCliProxyKey: full?.hasCliProxyKey ?? boot.hasCliProxyKey,
    liveGatewayReady: full?.liveGatewayReady ?? boot.liveGatewayReady,
    adminDirectImgenMode: full?.adminDirectImgenMode ?? boot.adminDirectImgenMode,
    antigravityBridge: full?.antigravityBridge ?? { connected: false },
    antigravityJobs: full?.antigravityJobs ?? [],
    activeBakingHashes: full?.activeBakingHashes ?? [],
    todayLiveRendersCount: full?.todayLiveRendersCount ?? boot.todayLiveRendersCount,
    bakeQueue: model.bakeQueueOverride ?? full?.bakeQueue ?? [],
    retagQueue: full?.retagQueue,
    archivedCombinations: model.archivedOverride ?? full?.archivedCombinations ?? [],
    formalityAudit: full?.formalityAudit,
    calibrationOverview: full?.calibrationOverview,
    todayWeather: board?.todayWeather ?? head?.todayWeather ?? null,
    forecasts: week?.forecasts ?? full?.forecasts ?? [],
    nightlyScheduler: full?.nightlyScheduler ?? boot.nightlyScheduler,
    garments: full?.garments ?? [],
    lookbooksCount:
      board?.lookbooksCount ?? head?.lookbooksCount ?? full?.lookbooksCount ?? 0,
    todayOutfits: board?.todayOutfits ?? head?.todayOutfits ?? [],
    todayOutfitsTotal: board?.todayOutfitsTotal ?? head?.todayOutfitsTotal,
    closetSummary: board?.closetSummary ?? head?.closetSummary ?? full?.closetSummary,
    focusedOutfit: board?.focusedOutfit ?? head?.focusedOutfit ?? null,
    snapshotKey: board?.snapshotKey ?? head?.snapshotKey ?? full?.snapshotKey,
    weekSnapshotKey: full?.weekSnapshotKey,
    weekPlan: week?.weekPlan ?? full?.weekPlan ?? [],
  };
}

function composeAppState(model: WorkspaceModel, queryKey: string): AppStatePayload | null {
  if (!model.boot) return null;
  return model.optimistic ?? deriveAppState(model, queryKey);
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const json = await res.json();
    if (json?.error) return String(json.error);
  } catch {
    // ignore non-JSON body
  }
  return `HTTP ${res.status}`;
}

const INITIAL_MODEL: WorkspaceModel = {
  queryKey: "",
  boot: null,
  bootPending: false,
  bootError: null,
  slices: EMPTY_WORKSPACE_SLICES,
  staleSlices: { ...EMPTY_STALE_SLICES },
  headPending: false,
  headError: null,
  boardPending: false,
  boardError: null,
  weekPending: false,
  weekError: null,
  full: null,
  bakeQueueOverride: null,
  archivedOverride: null,
  fullPending: false,
  fullError: null,
  optimistic: null,
  wantBoard: false,
  wantWeek: false,
};

function mergeUpdatedConfig(
  prevCfg: AppConfig | undefined,
  rawNext: AppConfig,
  isAdmin: boolean
): AppConfig {
  if (isAdmin || !prevCfg) return rawNext;
  return {
    ...rawNext,
    integrations: rawNext.integrations?.imageGen
      ? {
          ...rawNext.integrations,
          imageGen: {
            ...rawNext.integrations.imageGen,
            baseUrl: prevCfg.integrations.imageGen.baseUrl,
          },
        }
      : rawNext.integrations,
    logging: rawNext.logging?.opensearch
      ? {
          ...rawNext.logging,
          opensearch: {
            ...rawNext.logging.opensearch,
            url: prevCfg.logging.opensearch.url,
          },
        }
      : rawNext.logging,
  };
}

function applyMutationResponsePatch(
  prev: WorkspaceModel,
  action: string,
  responseData?: Record<string, unknown>
): WorkspaceModel {
  if (!responseData || responseData.ok === false) return prev;
  let boot = prev.boot;
  let full = prev.full;
  let bakeQueueOverride = prev.bakeQueueOverride;
  let archivedOverride = prev.archivedOverride;

  if (Array.isArray(responseData.bakeQueue)) {
    const nextBakeQueue = responseData.bakeQueue as BakeQueueItem[];
    bakeQueueOverride = nextBakeQueue;
    if (full) full = { ...full, bakeQueue: nextBakeQueue };
  }

  if (Array.isArray(responseData.archivedCombinations)) {
    const nextArchived = responseData.archivedCombinations as ArchivedCombination[];
    archivedOverride = nextArchived;
    if (full) full = { ...full, archivedCombinations: nextArchived };
  }

  if (responseData.tasteProfile && typeof responseData.tasteProfile === "object") {
    const nextTaste = responseData.tasteProfile as TasteProfileConfig;
    if (boot) {
      boot = { ...boot, config: { ...boot.config, tasteProfile: nextTaste } };
    }
    if (full) {
      full = {
        ...full,
        config: { ...full.config, tasteProfile: nextTaste },
        formalityAudit:
          responseData.audit && typeof responseData.audit === "object"
            ? (responseData.audit as FormalityCombinationAudit)
            : full.formalityAudit,
        calibrationOverview:
          responseData.calibrationOverview && typeof responseData.calibrationOverview === "object"
            ? (responseData.calibrationOverview as CalibrationOverviewPayload)
            : full.calibrationOverview,
      };
    }
  }

  if (action === "update_config" && responseData.config && typeof responseData.config === "object") {
    const rawConfig = responseData.config as AppConfig;
    const isAdmin = (full?.currentUser?.role ?? boot?.currentUser?.role) === "admin";
    if (boot) {
      boot = { ...boot, config: mergeUpdatedConfig(boot.config, rawConfig, isAdmin) };
    }
    if (full) {
      full = { ...full, config: mergeUpdatedConfig(full.config, rawConfig, isAdmin) };
    }
  }

  if (action === "thermal_feedback" && typeof responseData.thermalOffsetC === "number") {
    const thermalOffsetC = responseData.thermalOffsetC;
    if (boot) {
      boot = {
        ...boot,
        config: { ...boot.config, location: { ...boot.config.location, thermalOffsetC } },
      };
    }
    if (full) {
      full = {
        ...full,
        config: { ...full.config, location: { ...full.config.location, thermalOffsetC } },
      };
    }
  }

  if (
    boot === prev.boot &&
    full === prev.full &&
    bakeQueueOverride === prev.bakeQueueOverride &&
    archivedOverride === prev.archivedOverride
  ) {
    return prev;
  }
  return { ...prev, boot, full, bakeQueueOverride, archivedOverride };
}

export function useWorkspaceData(options: UseWorkspaceDataOptions): UseWorkspaceDataResult {
  const {
    routeReady,
    tab,
    mode,
    lockedIds,
    tempOverride,
    rainOverride,
    todayView,
    outfit: routeOutfit,
    isMobile = false,
  } = options;

  const queryKey = makeQueryKey(mode, lockedIds, tempOverride, rainOverride);
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;

  const paramsRef = useRef({ mode, lockedIds, tempOverride, rainOverride, outfit: routeOutfit, tab, todayView, isMobile });
  paramsRef.current = { mode, lockedIds, tempOverride, rainOverride, outfit: routeOutfit, tab, todayView, isMobile };
  const notifyRef = useRef(options.notify);
  notifyRef.current = options.notify;
  const onUnauthorizedRef = useRef(options.onUnauthorized);
  onUnauthorizedRef.current = options.onUnauthorized;

  const [model, setModel] = useState<WorkspaceModel>({ ...INITIAL_MODEL, queryKey });
  const modelRef = useRef(model);
  modelRef.current = model;

  const generationRef = useRef(0);
  const bootSeqRef = useRef(0);
  const abortRefs = useRef<{
    boot?: AbortController;
    head?: AbortController;
    board?: AbortController;
    week?: AbortController;
    full?: AbortController;
  }>({});
  const telemetryReportedRef = useRef(false);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (routeReady && startedAtRef.current === null) {
      startedAtRef.current = Date.now();
    }
  }, [routeReady]);

  useEffect(() => {
    return () => {
      for (const ctrl of Object.values(abortRefs.current)) ctrl?.abort();
      abortRefs.current = {};
      bootSeqRef.current += 1;
      generationRef.current += 1;
    };
  }, []);

  const loadBoot = useCallback(async () => {
    const seq = ++bootSeqRef.current;
    abortRefs.current.boot?.abort();
    const ctrl = new AbortController();
    abortRefs.current.boot = ctrl;
    setModel((prev) => ({ ...prev, bootPending: true, bootError: null }));
    try {
      const res = await fetch(`/api/state?view=boot`, { cache: "no-store", signal: ctrl.signal });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      const payload: BootViewPayload = await res.json();
      if (seq !== bootSeqRef.current || ctrl.signal.aborted) return;
      setModel((prev) => ({ ...prev, boot: payload, bootPending: false, bootError: null }));
    } catch (err) {
      if (ctrl.signal.aborted || seq !== bootSeqRef.current) return;
      setModel((prev) => ({
        ...prev,
        bootPending: false,
        bootError: err instanceof Error ? err.message : "Failed to load workspace configuration",
      }));
    }
  }, []);

  const reportTelemetry = useCallback((garmentsCount: number) => {
    if (telemetryReportedRef.current) return;
    telemetryReportedRef.current = true;
    const started = startedAtRef.current ?? Date.now();
    const elapsed = Date.now() - started;
    if (elapsed >= 2500) {
      notifyRef.current?.(`Workspace telemetry synchronized (${garmentsCount} pcs)`, {
        tone: "done",
        category: "BOOT",
        durationMs: elapsed,
      });
    }
  }, []);

  const loadHead = useCallback(async (opts?: { replaceStaleBoard?: boolean }) => {
    const gen = generationRef.current;
    const qKey = queryKeyRef.current;
    abortRefs.current.head?.abort();
    const ctrl = new AbortController();
    abortRefs.current.head = ctrl;
    setModel((prev) => ({ ...prev, headPending: true, headError: null }));
    try {
      const p = paramsRef.current;
      const search = buildStateQuery({
        view: "today",
        mode: p.mode,
        locked: p.lockedIds,
        tempOverride: p.tempOverride,
        rainOverride: p.rainOverride,
      });
      const res = await fetch(`/api/state?${search}`, { cache: "no-store", signal: ctrl.signal });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      const payload: TodayViewPayload = await res.json();
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) => {
        if (prev.queryKey !== qKey) return prev;
        const replaceStaleBoard = Boolean(opts?.replaceStaleBoard || prev.staleSlices.board);
        const slices = reduceWorkspaceSlices(prev.slices, {
          type: "head",
          payload,
          generation: gen,
          currentGeneration: generationRef.current,
          replaceStaleBoard,
        });
        return {
          ...prev,
          slices,
          staleSlices: {
            ...prev.staleSlices,
            today: false,
            board: replaceStaleBoard ? false : prev.staleSlices.board,
          },
          headPending: false,
          headError: null,
          optimistic: null,
        };
      });
      reportTelemetry(payload.closetSummary?.garmentsCount ?? 0);
    } catch (err) {
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) =>
        prev.queryKey !== qKey
          ? prev
          : {
              ...prev,
              headPending: false,
              headError: err instanceof Error ? err.message : "Failed to load today's head",
            }
      );
    }
  }, [reportTelemetry]);

  const loadBoard = useCallback(async () => {
    const gen = generationRef.current;
    const qKey = queryKeyRef.current;
    abortRefs.current.board?.abort();
    const ctrl = new AbortController();
    abortRefs.current.board = ctrl;
    setModel((prev) => ({ ...prev, boardPending: true, boardError: null }));
    try {
      const p = paramsRef.current;
      const search = buildStateQuery({
        view: "board",
        mode: p.mode,
        locked: p.lockedIds,
        tempOverride: p.tempOverride,
        rainOverride: p.rainOverride,
        outfit: p.tab === "today" && p.todayView === "deck" ? p.outfit : null,
        compact: true,
      });
      const res = await fetch(`/api/state?${search}`, { cache: "no-store", signal: ctrl.signal });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      const rawPayload: TodayViewPayload | CompactBoardViewPayload = await res.json();
      const payload = hydrateTodayViewPayload(rawPayload);
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) => {
        if (prev.queryKey !== qKey) return prev;
        const slices = reduceWorkspaceSlices(prev.slices, {
          type: "board",
          payload,
          generation: gen,
          currentGeneration: generationRef.current,
        });
        return {
          ...prev,
          slices,
          staleSlices: { ...prev.staleSlices, board: false, today: false },
          boardPending: false,
          boardError: null,
          optimistic: null,
        };
      });
      reportTelemetry(payload.closetSummary?.garmentsCount ?? 0);
    } catch (err) {
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) =>
        prev.queryKey !== qKey
          ? prev
          : {
              ...prev,
              boardPending: false,
              boardError: err instanceof Error ? err.message : "Failed to load the look board",
            }
      );
    }
  }, [reportTelemetry]);

  const loadWeek = useCallback(async () => {
    const gen = generationRef.current;
    const qKey = queryKeyRef.current;
    abortRefs.current.week?.abort();
    const ctrl = new AbortController();
    abortRefs.current.week = ctrl;
    setModel((prev) => ({ ...prev, weekPending: true, weekError: null }));
    try {
      const search = buildStateQuery({ view: "week", mode: paramsRef.current.mode });
      const res = await fetch(`/api/state?${search}`, { cache: "no-store", signal: ctrl.signal });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      const payload: WeekViewPayload = await res.json();
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) => {
        if (prev.queryKey !== qKey) return prev;
        const slices = reduceWorkspaceSlices(prev.slices, {
          type: "week",
          payload,
          generation: gen,
          currentGeneration: generationRef.current,
        });
        return {
          ...prev,
          slices,
          staleSlices: { ...prev.staleSlices, week: false },
          weekPending: false,
          weekError: null,
        };
      });
    } catch (err) {
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) =>
        prev.queryKey !== qKey
          ? prev
          : {
              ...prev,
              weekPending: false,
              weekError: err instanceof Error ? err.message : "Failed to load the five-day plan",
            }
      );
    }
  }, []);

  const loadFull = useCallback(async (includeWeek: boolean) => {
    const gen = generationRef.current;
    const qKey = queryKeyRef.current;
    abortRefs.current.full?.abort();
    const ctrl = new AbortController();
    abortRefs.current.full = ctrl;
    setModel((prev) => ({ ...prev, fullPending: true, fullError: null }));
    try {
      const p = paramsRef.current;
      const search = buildStateQuery({
        view: "full",
        mode: p.mode,
        locked: p.lockedIds,
        tempOverride: p.tempOverride,
        rainOverride: p.rainOverride,
        includeWeek,
        outfit: p.tab === "today" && p.todayView === "deck" ? p.outfit : null,
      });
      const res = await fetch(`/api/state?${search}`, { cache: "no-store", signal: ctrl.signal });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) throw new Error(await readErrorMessage(res));
      const payload: AppStatePayload = await res.json();
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      if (!payload.todayWeather) throw new Error("Workspace snapshot is missing today's weather");
      setModel((prev) => {
        if (prev.queryKey !== qKey) return prev;
        const slices = reduceWorkspaceSlices(prev.slices, {
          type: "full",
          payload: {
            snapshotKey: payload.snapshotKey ?? "",
            weekSnapshotKey: payload.weekSnapshotKey ?? null,
            todayWeather: payload.todayWeather!,
            todayOutfits: payload.todayOutfits,
            todayOutfitsTotal: payload.todayOutfitsTotal,
            lookbooksCount: payload.lookbooksCount,
            closetSummary: payload.closetSummary ?? {
              garmentsCount: (payload.garments ?? []).length,
              missingCoreSlots: [],
              hasFallbackTaggedInCloset: false,
            },
            focusedOutfit: payload.focusedOutfit ?? null,
            weekPlan: payload.weekPlan,
            forecasts: payload.forecasts,
          },
          includeWeek,
          generation: gen,
          currentGeneration: generationRef.current,
        });
        return {
          ...prev,
          boot: prev.boot
            ? {
                ...prev.boot,
                config: payload.config,
                hasGeminiKey: payload.hasGeminiKey,
                hasCliProxyKey: payload.hasCliProxyKey,
                liveGatewayReady: payload.liveGatewayReady ?? prev.boot.liveGatewayReady,
                todayLiveRendersCount: payload.todayLiveRendersCount,
                nightlyScheduler: payload.nightlyScheduler ?? prev.boot.nightlyScheduler,
                currentUser: payload.currentUser ?? prev.boot.currentUser,
                instancePolicy: payload.instancePolicy ?? prev.boot.instancePolicy,
                adminDirectImgenMode:
                  payload.adminDirectImgenMode ?? prev.boot.adminDirectImgenMode,
                profileRefUrl:
                  payload.profileRefUrl !== undefined
                    ? payload.profileRefUrl
                    : prev.boot.profileRefUrl,
              }
            : prev.boot,
          slices,
          staleSlices: {
            ...prev.staleSlices,
            full: false,
            board: false,
            today: false,
            week: includeWeek ? false : prev.staleSlices.week,
          },
          full: payload,
          bakeQueueOverride: null,
          archivedOverride: null,
          fullPending: false,
          fullError: null,
          optimistic: null,
          headPending: false,
          boardPending: false,
        };
      });
    } catch (err) {
      if (ctrl.signal.aborted || gen !== generationRef.current || qKey !== queryKeyRef.current) return;
      setModel((prev) =>
        prev.queryKey !== qKey
          ? prev
          : {
              ...prev,
              fullPending: false,
              fullError: err instanceof Error ? err.message : "Failed to load workspace data",
            }
      );
    }
  }, []);

  // Query changes invalidate head/board immediately: never paint one mode's
  // outfits under another mode's frame while the new head is in flight.
  useEffect(() => {
    if (model.queryKey === queryKey) return;
    generationRef.current += 1;
    abortRefs.current.head?.abort();
    abortRefs.current.board?.abort();
    abortRefs.current.head = undefined;
    abortRefs.current.board = undefined;
    setModel((prev) => {
      if (prev.queryKey === queryKey) return prev;
      return {
        ...prev,
        queryKey,
        slices: reduceWorkspaceSlices(prev.slices, { type: "reset-today" }),
        staleSlices: { ...prev.staleSlices, today: false, board: false },
        headPending: false,
        boardPending: false,
        headError: null,
        boardError: null,
        optimistic: null,
        wantBoard: false,
      };
    });
  }, [queryKey, model.queryKey]);

  useEffect(() => {
    if (!routeReady) return;
    if (model.queryKey !== queryKey) return;
    const plan = planWorkspaceRequests({
      routeReady,
      tab,
      todayView,
      hasBoot: Boolean(model.boot),
      hasHead: Boolean(model.slices.head),
      hasBoard: Boolean(model.slices.board),
      hasWeek: Boolean(model.slices.week),
      hasFull: Boolean(model.full),
      wantBoard: model.wantBoard,
      wantWeek: model.wantWeek,
      staleSlices: model.staleSlices,
    });
    if (plan.boot && !model.bootPending) void loadBoot();
    if (plan.today && !model.headPending) void loadHead();
    if (plan.board && !model.boardPending) void loadBoard();
    if (plan.week && !model.weekPending) void loadWeek();
    if (plan.full && !model.fullPending) void loadFull(false);
  }, [
    routeReady,
    tab,
    todayView,
    queryKey,
    model.queryKey,
    model.boot,
    model.slices,
    model.staleSlices,
    model.full,
    model.wantBoard,
    model.wantWeek,
    loadBoot,
    loadHead,
    loadBoard,
    loadWeek,
    loadFull,
  ]);

  const invalidate = useCallback(() => {
    generationRef.current += 1;
    for (const ctrl of Object.values(abortRefs.current)) ctrl?.abort();
    abortRefs.current = {};
    setModel((prev) => ({
      ...prev,
      headPending: false,
      boardPending: false,
      weekPending: false,
      fullPending: false,
      headError: null,
      boardError: null,
      weekError: null,
      fullError: null,
      optimistic: null,
    }));
  }, []);

  const applyOptimistic = useCallback(
    (updater: (prev: AppStatePayload) => AppStatePayload) => {
      setModel((prev) => {
        const current = composeAppState(prev, queryKeyRef.current);
        if (!current) return prev;
        const next = updater(current);
        if (next === current) return prev;
        return { ...prev, optimistic: next };
      });
    },
    []
  );

  const setState = useCallback<React.Dispatch<React.SetStateAction<AppStatePayload | null>>>(
    (action) => {
      setModel((prev) => {
        const current = composeAppState(prev, queryKeyRef.current);
        if (!current) return prev;
        const next =
          typeof action === "function"
            ? (action as (previous: AppStatePayload | null) => AppStatePayload | null)(current)
            : action;
        if (!next) return prev;
        return { ...prev, optimistic: next };
      });
    },
    []
  );

  const fetchFullState = useCallback(
    async (_opts?: {
      m?: DayMode;
      locks?: string[];
      temp?: string;
      rain?: string;
      outfit?: string | null;
    }) => {
      await loadFull(true);
    },
    [loadFull]
  );

  const refreshFull = useCallback(async () => {
    invalidate();
    await loadFull(true);
  }, [invalidate, loadFull]);

  const refreshForMutation = useCallback(
    async (action: string, responseData?: Record<string, unknown>) => {
      const cur = modelRef.current;
      const p = paramsRef.current;
      const sameQuery = cur.queryKey === queryKeyRef.current;
      const plan = planPostMutationRefresh({
        action,
        activeTab: p.tab,
        todayView: p.todayView,
        isMobile: p.isMobile,
        wantBoard: cur.wantBoard,
        hasBoardLoaded: sameQuery && Boolean(cur.slices.board),
        loadedSlices: {
          head: sameQuery && Boolean(cur.slices.head),
          board: sameQuery && Boolean(cur.slices.board),
          week: sameQuery && Boolean(cur.slices.week),
          full: Boolean(cur.full),
        },
      });

      setModel((prev) => {
        const patched = applyMutationResponsePatch(prev, action, responseData);
        if (plan.mode === "patch_only") {
          return { ...patched, optimistic: null };
        }
        return {
          ...patched,
          optimistic: null,
          staleSlices: {
            today: patched.staleSlices.today || plan.markStale.today,
            board: patched.staleSlices.board || plan.markStale.board,
            week: patched.staleSlices.week || plan.markStale.week,
            full: patched.staleSlices.full || plan.markStale.full,
          },
        };
      });

      if (plan.mode === "patch_only") return;
      if (plan.fetch.board) {
        await loadBoard();
      } else if (plan.fetch.today) {
        await loadHead({ replaceStaleBoard: plan.markStale.board });
      } else if (plan.fetch.week) {
        await loadWeek();
      } else if (plan.fetch.full) {
        await loadFull(plan.fetch.includeWeek);
      }
    },
    [loadBoard, loadHead, loadWeek, loadFull]
  );

  const refreshActive = useCallback(async () => {
    await refreshForMutation("job_progress");
  }, [refreshForMutation]);

  const ensureBoard = useCallback(() => {
    setModel((prev) => (prev.wantBoard ? prev : { ...prev, wantBoard: true }));
  }, []);

  const ensureWeek = useCallback(() => {
    setModel((prev) => (prev.wantWeek ? prev : { ...prev, wantWeek: true }));
  }, []);

  const retryBoot = useCallback(() => {
    void loadBoot();
  }, [loadBoot]);
  const retryHead = useCallback(() => {
    void loadHead();
  }, [loadHead]);
  const retryBoard = useCallback(() => {
    void loadBoard();
  }, [loadBoard]);
  const retryWeek = useCallback(() => {
    void loadWeek();
  }, [loadWeek]);
  const retryFull = useCallback(() => {
    void loadFull(false);
  }, [loadFull]);

  const state = useMemo(() => composeAppState(model, queryKey), [model, queryKey]);
  const sameQuery = model.queryKey === queryKey;
  const slices = sameQuery ? model.slices : EMPTY_WORKSPACE_SLICES;

  const headReady = Boolean(slices.head || slices.board);
  const boardReady = Boolean(slices.board);
  const weekReady = Boolean(slices.week);
  const fullReady = Boolean(model.full);

  const statusOf = (ready: boolean, pending: boolean, error: string | null): SliceStatus =>
    error ? "error" : pending ? "loading" : ready ? "ready" : "idle";

  return {
    boot: model.boot,
    bootError: model.bootError,
    bootPending: model.bootPending,
    state,
    todayOutfits: slices.board?.todayOutfits ?? slices.head?.todayOutfits ?? [],
    todayWeather: slices.board?.todayWeather ?? slices.head?.todayWeather ?? null,
    todayOutfitsTotal:
      slices.board?.todayOutfitsTotal ?? slices.head?.todayOutfitsTotal ?? 0,
    lookbooksCount:
      slices.board?.lookbooksCount ?? slices.head?.lookbooksCount ?? model.full?.lookbooksCount ?? 0,
    focusedOutfit:
      slices.board?.focusedOutfit ?? slices.head?.focusedOutfit ?? state?.focusedOutfit ?? null,
    closetSummary:
      slices.board?.closetSummary ?? slices.head?.closetSummary ?? state?.closetSummary ?? null,
    week: slices.week,
    headReady,
    boardReady,
    weekReady,
    fullReady,
    headStatus: statusOf(headReady, model.headPending, model.headError),
    headError: model.headError,
    boardStatus: statusOf(boardReady, model.boardPending, model.boardError),
    boardError: model.boardError,
    weekStatus: statusOf(weekReady, model.weekPending, model.weekError),
    weekError: model.weekError,
    fullStatus: statusOf(fullReady, model.fullPending, model.fullError),
    fullError: model.fullError,
    busy:
      model.bootPending ||
      model.headPending ||
      model.boardPending ||
      model.weekPending ||
      model.fullPending,
    retryBoot,
    retryHead,
    retryBoard,
    retryWeek,
    retryFull,
    ensureBoard,
    ensureWeek,
    fetchFullState,
    refreshFull,
    refreshForMutation,
    refreshActive,
    invalidate,
    applyOptimistic,
    setState,
  };
}

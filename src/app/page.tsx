"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArchivedQueuePanel } from "@/components/queues/ArchivedQueuePanel";
import { ClosetAndSimulator } from "@/components/closet/ClosetAndSimulator";
import { ControlPlaneView } from "@/components/settings/ControlPlaneView";
import {
  HeimdallBootChassis,
  HeimdallCompletionDock,
  HeimdallSyncBadge,
  HeimdallSyncRail,
  type CompletionTicket,
  type CompletionTone,
} from "@/components/ui/HeimdallLoader";
import { LaundryHub } from "@/components/laundry/LaundryHub";
import { LookDeckCycler } from "@/components/today/LookDeckCycler";
import { OutfitCard } from "@/components/today/OutfitCard";
import { QueuesHubView } from "@/components/queues/QueuesHubView";
import { TasteCalibratorModal } from "@/components/taste/TasteCalibratorModal";
import { WeekAndTripView } from "@/components/planner/WeekAndTripView";
import { JobsPollerProvider, useJobsPoller } from "@/hooks/useJobsPoller";
import { useAtelierRouter } from "@/hooks/useAtelierRouter";
import { resolveMobileSlideIndex } from "@/shared/deck-selection";
import {
  type ActiveTab,
  parseRouteFromSearch,
} from "@/shared/url-router";
import {
  CALIBRATION_LANE_META,
  isAnyTasteCalibrated,
  resolveStyleLane,
} from "@/shared/taste-lanes";
import type {
  AntigravityBakeJob,
  AntigravityBridgeStatus,
  AppConfig,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  CurrentUserPayload,
  DailyForecastSummary,
  DayMode,
  DirectImgenMode,
  FocusedOutfitResolution,
  FormalityCombinationAudit,
  Garment,
  InstancePolicySummary,
  LaundryState,
  PublicJobSummary,
  ScoredOutfit,
  VisionRetagQueueState,
} from "@/types";

const DAY_MODES: { id: DayMode; code: string; label: string; shortLabel: string; sub: string }[] = [
  { id: "office_smart", code: "01", label: "Office Smart", shortLabel: "Office", sub: "Everyday workwear" },
  { id: "zero_iron_rush", code: "02", label: "Zero-Iron", shortLabel: "No-Iron", sub: "Strictly non-iron & knits" },
  { id: "sharp_tailoring", code: "03", label: "Tailoring", shortLabel: "Tailored", sub: "Blazers & suiting" },
  { id: "casual_weekend", code: "04", label: "Weekend", shortLabel: "Weekend", sub: "Denim, hoodies & tees" },
  { id: "evening_drinks", code: "05", label: "Evening & Drinks", shortLabel: "Evening", sub: "Rich dark palettes" },
];

interface AppStatePayload {
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  profileRefUrl?: string | null;
  config: AppConfig;
  hasGeminiKey: boolean;
  hasCliProxyKey: boolean;
  liveGatewayReady?: boolean;
  adminDirectImgenMode?: DirectImgenMode;
  antigravityBridge?: AntigravityBridgeStatus;
  antigravityJobs?: AntigravityBakeJob[];
  activeBakingHashes?: string[];
  todayLiveRendersCount: number;
  bakeQueue: BakeQueueItem[];
  retagQueue?: VisionRetagQueueState;
  archivedCombinations: ArchivedCombination[];
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  todayWeather: DailyForecastSummary;
  forecasts: DailyForecastSummary[];
  garments: Garment[];
  lookbooksCount: number;
  todayOutfits: ScoredOutfit[];
  focusedOutfit?: FocusedOutfitResolution | null;
  weekPlan: { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[];
}

interface NotifyOptions {
  tone?: CompletionTone;
  category?: string;
  detail?: string;
  durationMs?: number;
  ttlMs?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export default function HomePage() {
  const { route, routeRef, navigate, applyConfigDefaults } = useAtelierRouter();
  const { tab, mode, view: todayView, locked: lockedIds } = route;
  const requestedOutfitHash = tab === "today" && todayView === "deck" ? route.outfit : null;
  const [tempOverride, setTempOverride] = useState<string>("");
  const [rainOverride, setRainOverride] = useState<"" | "true" | "false">("");

  const [revalidating, setRevalidating] = useState(false);
  const [flushingProgress, setFlushingProgress] = useState<{
    done: number;
    total: number;
    activeHash?: string;
  } | null>(null);
  const [activeFlushJobId, setActiveFlushJobId] = useState<string | null>(null);
  const flushLastRenderedRef = useRef<number>(0);
  const flushStartedAtRef = useRef<number>(0);
  const [tickets, setTickets] = useState<CompletionTicket[]>([]);
  const ticketSeqRef = useRef(0);
  const [state, setState] = useState<AppStatePayload | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const bootErrorRef = useRef<string | null>(null);
  const bootStartRef = useRef<number | null>(null);
  const [calibratorState, setCalibratorState] = useState<{
    open: boolean;
    initialLane?: CalibrationLaneId;
  }>({ open: false });

  const [theme, setTheme] = useState<"dark" | "light">("light");

  useEffect(() => {
    try {
      const stored =
        document.documentElement.dataset.theme === "dark" ||
        localStorage.getItem("heimdall_theme") === "dark"
          ? "dark"
          : "light";
      setTheme(stored);
      document.documentElement.dataset.theme = stored;
      document.documentElement.classList.toggle("dark", stored === "dark");
    } catch {
      // ignore storage failure
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "light" ? "dark" : "light";
      try {
        document.documentElement.dataset.theme = next;
        document.documentElement.classList.toggle("dark", next === "dark");
        localStorage.setItem("heimdall_theme", next);
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", next === "dark" ? "#090A0D" : "#EAEBE6");
      } catch {
        // ignore storage failure
      }
      return next;
    });
  }, []);

  const [weatherOpen, setWeatherOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [mobileSlideIdx, setMobileSlideIdx] = useState(0);
  const [mobileSlideHash, setMobileSlideHash] = useState<string | null>(null);
  const [resolvingOutfitHash, setResolvingOutfitHash] = useState<string | null>(null);
  const carouselRef = useRef<HTMLDivElement | null>(null);
  const filtersRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [tab]);

  const lockSignature = lockedIds.join(",");
  useEffect(() => {
    setMobileSlideIdx(0);
    setMobileSlideHash(null);
    if (carouselRef.current) {
      carouselRef.current.scrollTo({ left: 0, behavior: "auto" });
    }
  }, [mode, lockSignature]);

  useEffect(() => {
    if (!filtersOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (filtersRef.current && !filtersRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFiltersOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [filtersOpen]);

  const clientCacheRef = useRef<
    Map<string, { todayWeather: DailyForecastSummary; todayOutfits: ScoredOutfit[]; lookbooksCount: number }>
  >(new Map());
  const focusedOutfitCacheRef = useRef<Map<string, FocusedOutfitResolution | null>>(new Map());
  const pendingDesktopScrollRef = useRef<{
    hash: string;
    prevIdx: number;
    baselineOutfits: ScoredOutfit[] | null;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hydratedRef = useRef(false);
  const mutationEpochRef = useRef(0);

  const clearTodayCaches = useCallback(() => {
    clientCacheRef.current.clear();
    focusedOutfitCacheRef.current.clear();
  }, []);

  const dismissTicket = useCallback((id: string) => {
    setTickets((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notify = useCallback((msg: string, opts?: NotifyOptions) => {
    ticketSeqRef.current += 1;
    const id = `tkt_${ticketSeqRef.current}_${Date.now().toString(36)}`;
    const nextTicket: CompletionTicket = {
      id,
      tone: opts?.tone ?? "done",
      category: opts?.category ?? "SYS",
      message: msg,
      detail: opts?.detail,
      durationMs: opts?.durationMs,
      ttlMs: opts?.ttlMs,
      actionLabel: opts?.actionLabel,
      onAction: opts?.onAction,
      secondaryLabel: opts?.secondaryLabel,
      onSecondary: opts?.onSecondary,
    };
    setTickets((prev) => [...prev.slice(-2), nextTicket]);
  }, []);

  const buildTodayKey = useCallback(
    (m: DayMode, locks: string[], temp: string, rain: string, epoch: number) =>
      `${epoch}|${m}|${locks.slice().sort().join(",")}|${temp}|${rain}`,
    []
  );

  const fetchFullState = useCallback(
    async (opts?: {
      m?: DayMode;
      locks?: string[];
      temp?: string;
      rain?: string;
      outfit?: string | null;
    }) => {
      const m = opts?.m ?? mode;
      const locks = opts?.locks ?? lockedIds;
      const temp = opts?.temp ?? tempOverride;
      const rain = opts?.rain ?? rainOverride;
      const curRoute = routeRef.current;
      const outfit =
        opts?.outfit !== undefined
          ? opts.outfit
          : curRoute.tab === "today" && curRoute.view === "deck"
            ? curRoute.outfit
            : null;

      const wasHydrated = hydratedRef.current;
      const hadBootError = Boolean(bootErrorRef.current);
      const startedAt = Date.now();
      if (!wasHydrated && (bootStartRef.current === null || hadBootError)) {
        bootStartRef.current = startedAt;
      }

      abortRef.current?.abort();
      bootErrorRef.current = null;
      setBootError(null);
      setRevalidating(true);
      try {
        const params = new URLSearchParams({ mode: m, includeWeek: "1" });
        if (locks.length) params.set("locked", locks.join(","));
        if (temp !== "") params.set("tempOverride", temp);
        if (rain !== "") params.set("rainOverride", rain);
        if (outfit) params.set("outfit", outfit);
        const res = await fetch(`/api/state?${params.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          if (typeof window !== "undefined") window.location.assign("/login");
          return;
        }
        if (!res.ok) {
          let errText = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.error) errText = String(errJson.error);
          } catch {
            // ignore non-JSON body
          }
          throw new Error(errText);
        }
        const data: AppStatePayload = await res.json();
        if (!wasHydrated && data?.config?.features) {
          const linkedOutfit = outfit
            ? data.todayOutfits.find((o) => o.signatureHash === outfit) ||
              (data.focusedOutfit?.signatureHash === outfit ? data.focusedOutfit.outfit : null)
            : null;
          applyConfigDefaults({
            defaultView: data.config.features.deckCyclerDefault ? "deck" : "top5",
            defaultPhotosOnly:
              Boolean(data.config.features.lookbookOnlyInDeck) &&
              (!linkedOutfit || Boolean(linkedOutfit.lookbookImage)),
          });
        }
        const normalizedFocused =
          data.focusedOutfit?.status === "in_board" ? null : (data.focusedOutfit ?? null);
        setState({ ...data, focusedOutfit: normalizedFocused });
        hydratedRef.current = true;

        const key = buildTodayKey(m, locks, temp, rain, mutationEpochRef.current);
        clientCacheRef.current.set(key, {
          todayWeather: data.todayWeather,
          todayOutfits: data.todayOutfits,
          lookbooksCount: data.lookbooksCount,
        });
        if (outfit && normalizedFocused) {
          focusedOutfitCacheRef.current.set(`${key}|${outfit}`, normalizedFocused);
        }

        if (!wasHydrated) {
          const elapsed = Date.now() - (bootStartRef.current ?? startedAt);
          if (elapsed >= 2500 || hadBootError) {
            notify(`Workspace telemetry synchronized (${data.garments.length} pcs)`, {
              tone: "done",
              category: "BOOT",
              durationMs: elapsed,
            });
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Failed to load telemetry";
        if (!hydratedRef.current) {
          bootErrorRef.current = errMsg;
          setBootError(errMsg);
        } else {
          notify(errMsg, { tone: "fault", category: "SYNC" });
        }
      } finally {
        setRevalidating(false);
        setResolvingOutfitHash((cur) => (cur === outfit ? null : cur));
      }
    },
    [mode, lockedIds, tempOverride, rainOverride, routeRef, buildTodayKey, applyConfigDefaults, notify]
  );

  useEffect(() => {
    const historyBase =
      typeof window !== "undefined"
        ? (window.history.state as { atelierRoute?: { mode?: DayMode; locked?: string[] } } | null)
            ?.atelierRoute
        : undefined;
    const init = parseRouteFromSearch(
      typeof window !== "undefined" ? window.location.search : "",
      historyBase
    );
    fetchFullState({
      m: init.route.mode,
      locks: init.route.locked,
      outfit: init.route.tab === "today" && init.route.view === "deck" ? init.route.outfit : null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!hydratedRef.current) return;

    const key = buildTodayKey(mode, lockedIds, tempOverride, rainOverride, mutationEpochRef.current);
    const cached = clientCacheRef.current.get(key);
    const inCachedBoard =
      Boolean(cached && requestedOutfitHash) &&
      cached!.todayOutfits.some((o) => o.signatureHash === requestedOutfitHash);
    const focusedCacheKey = requestedOutfitHash ? `${key}|${requestedOutfitHash}` : null;
    const hasFocusedCache = Boolean(
      focusedCacheKey && focusedOutfitCacheRef.current.has(focusedCacheKey)
    );

    if (cached && (!requestedOutfitHash || inCachedBoard || hasFocusedCache)) {
      const nextFocused =
        !requestedOutfitHash || inCachedBoard
          ? null
          : (focusedOutfitCacheRef.current.get(focusedCacheKey!) ?? null);
      setState((prev) => {
        if (!prev) return prev;
        if (
          prev.todayWeather === cached.todayWeather &&
          prev.todayOutfits === cached.todayOutfits &&
          prev.lookbooksCount === cached.lookbooksCount &&
          (prev.focusedOutfit ?? null) === nextFocused
        ) {
          return prev;
        }
        return {
          ...prev,
          todayWeather: cached.todayWeather,
          todayOutfits: cached.todayOutfits,
          lookbooksCount: cached.lookbooksCount,
          focusedOutfit: nextFocused,
        };
      });
      setResolvingOutfitHash(null);
      setRevalidating(false);
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setRevalidating(true);
    setResolvingOutfitHash(requestedOutfitHash);
    const params = new URLSearchParams({ mode, slim: "1", includeWeek: "0" });
    if (lockedIds.length) params.set("locked", lockedIds.join(","));
    if (tempOverride !== "") params.set("tempOverride", tempOverride);
    if (rainOverride !== "") params.set("rainOverride", rainOverride);
    if (requestedOutfitHash) params.set("outfit", requestedOutfitHash);

    fetch(`/api/state?${params.toString()}`, { cache: "no-store", signal: ctrl.signal })
      .then((r) => {
        if (r.status === 401) {
          if (typeof window !== "undefined") window.location.assign("/login");
          return null;
        }
        if (!r.ok) return null;
        return r.json();
      })
      .then((slim) => {
        if (ctrl.signal.aborted || !slim) return;
        clientCacheRef.current.set(key, {
          todayWeather: slim.todayWeather,
          todayOutfits: slim.todayOutfits,
          lookbooksCount: slim.lookbooksCount,
        });
        const nextFocused =
          slim.focusedOutfit?.status === "in_board" ? null : (slim.focusedOutfit ?? null);
        if (focusedCacheKey && slim.focusedOutfit !== undefined) {
          focusedOutfitCacheRef.current.set(focusedCacheKey, nextFocused);
        }
        setState((prev) =>
          prev
            ? {
                ...prev,
                todayWeather: slim.todayWeather,
                todayOutfits: slim.todayOutfits,
                lookbooksCount: slim.lookbooksCount ?? prev.lookbooksCount,
                focusedOutfit: nextFocused,
              }
            : prev
        );
      })
      .catch(() => {
        // Ignore aborted requests
      })
      .finally(() => {
        if (!ctrl.signal.aborted) {
          setRevalidating(false);
          setResolvingOutfitHash((cur) => (cur === requestedOutfitHash ? null : cur));
        }
      });

    return () => ctrl.abort();
  }, [mode, lockedIds, tempOverride, rainOverride, requestedOutfitHash, buildTodayKey]);

  const toggleLock = useCallback(
    (id: string) => {
      navigate((prev) => ({
        ...prev,
        locked: prev.locked.includes(id)
          ? prev.locked.filter((x) => x !== id)
          : [...prev.locked, id],
        outfit: null,
        look: 1,
      }));
    },
    [navigate]
  );

  async function postAction(
    payload: Record<string, unknown>,
    successMsg?: string,
    optimisticUpdater?: (prev: AppStatePayload) => AppStatePayload,
    meta?: { category?: string; tone?: CompletionTone; handleErrorLocally?: boolean }
  ) {
    mutationEpochRef.current += 1;
    clearTodayCaches();

    if (optimisticUpdater) {
      setState((prev) => (prev ? optimisticUpdater(prev) : prev));
    }
    if (successMsg) {
      notify(successMsg, {
        tone: meta?.tone ?? "done",
        category: meta?.category ?? "WARDROBE",
      });
    }

    const clientTraceId = `tr_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 6).padEnd(4, "0")}`;

    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Heimdall-Trace-Id": clientTraceId,
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        if (typeof window !== "undefined") window.location.assign("/login");
        return { ok: false, error: "Session expired", traceId: clientTraceId };
      }
      const data = await res.json();
      const effectiveTraceId = String(data?.traceId || res.headers.get("X-Heimdall-Trace-Id") || clientTraceId);

      if ((!res.ok || data?.ok === false) && state?.config?.logging?.captureClientErrors !== false) {
        void fetch("/api/logs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_error",
            traceId: effectiveTraceId,
            event: "ui.action_failed",
            actionName: String(payload.action || ""),
            error: String(data?.reason || data?.error || `HTTP ${res.status}`),
            route: typeof window !== "undefined" ? window.location.search : "",
            viewportWidth: typeof window !== "undefined" ? window.innerWidth : undefined,
          }),
        }).catch(() => {});
      }

      if ((!res.ok || data?.ok === false) && !meta?.handleErrorLocally) {
        notify(String(data?.reason || data?.error || `HTTP ${res.status}`), {
          tone: "fault",
          category: meta?.category ?? "ACTION",
        });
      }

      await fetchFullState();
      return { ...data, traceId: effectiveTraceId };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Network error";
      if (state?.config?.logging?.captureClientErrors !== false) {
        void fetch("/api/logs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "client_error",
            traceId: clientTraceId,
            event: "ui.network_exception",
            actionName: String(payload.action || ""),
            error: errMsg,
            route: typeof window !== "undefined" ? window.location.search : "",
            viewportWidth: typeof window !== "undefined" ? window.innerWidth : undefined,
          }),
        }).catch(() => {});
      }
      if (!meta?.handleErrorLocally) {
        notify(errMsg, {
          tone: "fault",
          category: meta?.category ?? "NETWORK",
        });
      }
      return { ok: false, error: errMsg, traceId: clientTraceId };
    }
  }

  const bakeQueueHashes = (state?.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state?.activeBakingHashes || [];
  const antigravityJobs = state?.antigravityJobs || [];
  const antigravityBridge = state?.antigravityBridge || { connected: false };
  const isAdminUser = state?.currentUser?.role === "admin";
  const lastAgDoneRef = useRef<Map<string, number>>(new Map());

  const handlePolledJobTransition = useCallback(
    (job: PublicJobSummary, prevStatus: string) => {
      if (job.type === "bake_queue.flush") {
        setActiveFlushJobId((cur) => (cur === job.id ? null : cur));
        setFlushingProgress(null);
        mutationEpochRef.current += 1;
        clearTodayCaches();
        void fetchFullState();

        const resObj = (job.result || {}) as {
          requestedCount?: number;
          renderedCount?: number;
          failedCount?: number;
          stoppedReason?: string;
          failed?: Array<{ reason?: string }>;
        };
        const renderedCount = Number(resObj.renderedCount || 0);
        const failedCount = Number(resObj.failedCount || 0);
        const requestedTotal = Math.max(
          1,
          Number(resObj.requestedCount || job.progressTotal || 1)
        );
        const startedAt =
          flushStartedAtRef.current > 0
            ? flushStartedAtRef.current
            : job.startedAtMs || job.createdAtMs;
        const flushElapsed = Math.max(0, Date.now() - startedAt);
        const lastError =
          job.errorMessage ||
          resObj.stoppedReason ||
          resObj.failed?.[0]?.reason ||
          "Could not flush bake queue via Gateway.";

        if (job.status === "completed" && renderedCount > 0 && failedCount === 0) {
          notify(`Rendered ${renderedCount}/${requestedTotal} queued looks via Gateway!`, {
            tone: "done",
            category: "BAKE",
            durationMs: flushElapsed,
          });
        } else if (renderedCount > 0) {
          notify(
            `Rendered ${renderedCount}/${requestedTotal} looks (${lastError || "remaining stayed queued"})`,
            {
              tone: "queued",
              category: "BAKE",
              durationMs: flushElapsed,
            }
          );
        } else if (job.status === "cancelled") {
          notify("Bake queue flush cancelled.", {
            tone: "queued",
            category: "BAKE",
            durationMs: flushElapsed,
          });
        } else {
          const canInspect = isAdminUser && Boolean(job.traceId);
          notify(lastError, {
            tone: "fault",
            category: "BAKE",
            durationMs: flushElapsed,
            actionLabel: canInspect ? "Inspect Trace" : undefined,
            onAction: canInspect
              ? () =>
                  window.location.assign(
                    `/admin?tab=observability&trace=${encodeURIComponent(job.traceId)}`
                  )
              : undefined,
          });
        }
        return;
      }

      if (job.type === "antigravity.bake") {
        lastAgDoneRef.current.delete(job.id);
        mutationEpochRef.current += 1;
        clearTodayCaches();
        void fetchFullState();
        if (job.status === "completed") {
          notify("New 1:1 full-body lookbook baked & ready!", {
            tone: "done",
            category: "LOOKBOOK",
            actionLabel: "View Today",
            onAction: () => navigate({ tab: "today" }, { scrollTop: true }),
          });
        } else if (job.status === "failed" || (job.status === "cancelled" && prevStatus !== "cancelled")) {
          const canInspect = isAdminUser && Boolean(job.traceId);
          notify(job.errorMessage || "Antigravity bake job failed.", {
            tone: "fault",
            category: "BAKE",
            actionLabel: canInspect ? "Inspect Trace" : undefined,
            onAction: canInspect
              ? () =>
                  window.location.assign(
                    `/admin?tab=observability&trace=${encodeURIComponent(job.traceId)}`
                  )
              : undefined,
          });
        }
        return;
      }

      if (
        job.type === "triptych.run" ||
        job.type === "enrichment.commit" ||
        job.type === "retag.batch" ||
        job.type === "upload.single" ||
        job.type === "lookbook.render"
      ) {
        mutationEpochRef.current += 1;
        clearTodayCaches();
        void fetchFullState();
      }
    },
    [clearTodayCaches, fetchFullState, isAdminUser, navigate, notify]
  );

  const jobsPoller = useJobsPoller({
    enabled: Boolean(state?.currentUser?.id),
    limit: 50,
    onJobTransition: handlePolledJobTransition,
  });

  useEffect(() => {
    const activeFlush = jobsPoller.jobs.find(
      (j) =>
        j.type === "bake_queue.flush" &&
        (j.id === activeFlushJobId || j.status === "queued" || j.status === "running") &&
        (j.status === "queued" || j.status === "running")
    );
    if (activeFlush) {
      const resObj = (activeFlush.result || {}) as {
        requestedCount?: number;
        renderedCount?: number;
        activeHash?: string | null;
      };
      if (activeFlushJobId !== activeFlush.id) {
        flushLastRenderedRef.current = Number(resObj.renderedCount || 0);
        flushStartedAtRef.current =
          activeFlush.startedAtMs || activeFlush.createdAtMs || Date.now();
        setActiveFlushJobId(activeFlush.id);
      }
      const nextDone = activeFlush.progressDone;
      const nextTotal = Math.max(1, Number(resObj.requestedCount || activeFlush.progressTotal || 1));
      const nextHash = typeof resObj.activeHash === "string" ? resObj.activeHash : undefined;
      setFlushingProgress((prev) =>
        prev && prev.done === nextDone && prev.total === nextTotal && prev.activeHash === nextHash
          ? prev
          : { done: nextDone, total: nextTotal, activeHash: nextHash }
      );
      const renderedCount = Number(resObj.renderedCount || 0);
      if (renderedCount > flushLastRenderedRef.current) {
        flushLastRenderedRef.current = renderedCount;
        mutationEpochRef.current += 1;
        clearTodayCaches();
        void fetchFullState();
      }
    } else {
      setActiveFlushJobId((prev) => (prev === null ? prev : null));
      setFlushingProgress((prev) => (prev === null ? prev : null));
    }

    for (const j of jobsPoller.jobs) {
      if (j.type !== "antigravity.bake") continue;
      if (j.status === "waiting_external" || j.status === "running") {
        const prevDone = lastAgDoneRef.current.get(j.id);
        if (prevDone !== undefined && j.progressDone > prevDone) {
          mutationEpochRef.current += 1;
          clearTodayCaches();
          void fetchFullState();
        }
        lastAgDoneRef.current.set(j.id, j.progressDone);
      } else {
        lastAgDoneRef.current.delete(j.id);
      }
    }
  }, [activeFlushJobId, clearTodayCaches, fetchFullState, jobsPoller.jobs]);

  const autoRelaxedCasualRef = useRef(false);
  useEffect(() => {
    if (!state || autoRelaxedCasualRef.current) return;
    if (
      !route.outfit &&
      state.garments.length > 0 &&
      state.todayOutfits.length === 0 &&
      mode === "office_smart" &&
      lockedIds.length === 0 &&
      state.weekPlan.some((d) => d.outfit !== null)
    ) {
      const hasExplicitMode =
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).has("mode");
      if (!hasExplicitMode) {
        autoRelaxedCasualRef.current = true;
        navigate({ mode: "casual_weekend" }, { replace: true });
      }
    }
  }, [state, mode, route.outfit, lockedIds.length, navigate]);

  useEffect(() => {
    pendingDesktopScrollRef.current = null;
  }, [mode, lockSignature, tab, todayView]);

  const topFiveHashes = useMemo(
    () => (state?.todayOutfits || []).slice(0, 5).map((o) => o.signatureHash),
    [state?.todayOutfits]
  );

  useEffect(() => {
    if (!state) return;
    const resolvedIdx = resolveMobileSlideIndex(topFiveHashes, mobileSlideHash, mobileSlideIdx);
    if (resolvedIdx !== mobileSlideIdx) {
      setMobileSlideIdx(resolvedIdx);
      const child = carouselRef.current?.children[resolvedIdx] as HTMLElement | undefined;
      if (carouselRef.current && child) {
        carouselRef.current.scrollTo({ left: child.offsetLeft, behavior: "auto" });
      }
    }

    const pending = pendingDesktopScrollRef.current;
    if (pending && state.todayOutfits !== pending.baselineOutfits) {
      pendingDesktopScrollRef.current = null;
      if (
        todayView === "top5" &&
        typeof window !== "undefined" &&
        window.innerWidth >= 768
      ) {
        const newIdx = topFiveHashes.indexOf(pending.hash);
        if (newIdx >= 0 && newIdx !== pending.prevIdx) {
          document
            .getElementById(`pick-${newIdx + 1}`)
            ?.scrollIntoView({ behavior: "auto", block: "nearest" });
        }
      }
    }
  }, [state, topFiveHashes, todayView, mobileSlideHash, mobileSlideIdx]);

  const byId = useMemo(
    () => new Map((state?.garments || []).map((g) => [g.id, g])),
    [state?.garments]
  );

  const hamperCount = useMemo(
    () => (state?.garments || []).filter((g) => g.laundryState === "in_hamper").length,
    [state?.garments]
  );

  const laundryPendingCount = useMemo(
    () => (state?.garments || []).filter((g) => g.laundryState !== "clean_ready").length,
    [state?.garments]
  );

  if (!state) {
    return (
      <HeimdallBootChassis
        variant="workspace"
        activeTab={tab}
        activeMode={mode}
        theme={theme}
        onToggleTheme={toggleTheme}
        error={bootError}
        onRetry={() => void fetchFullState()}
      />
    );
  }

  const { config, todayWeather, garments, todayOutfits, weekPlan } = state;
  const activeModeMeta = DAY_MODES.find((m) => m.id === mode) || DAY_MODES[0];
  const archivedCombinations = state.archivedCombinations || [];
  const retagQueueCount = state.retagQueue?.items?.length || 0;
  const totalQueueCount =
    archivedCombinations.length + (state.bakeQueue?.length || 0) + retagQueueCount;
  const isAdmin = state.currentUser?.role === "admin";
  const adminDirectImgenMode: DirectImgenMode =
    isAdmin ? state.adminDirectImgenMode || "auto" : "live_gateway";
  const liveGatewayReady = Boolean(state.liveGatewayReady);
  const resolvedImgenEngine: "live_gateway" | "antigravity_direct" = !isAdmin
    ? "live_gateway"
    : adminDirectImgenMode === "live_gateway"
      ? "live_gateway"
      : adminDirectImgenMode === "antigravity_direct"
        ? "antigravity_direct"
        : liveGatewayReady
          ? "live_gateway"
          : "antigravity_direct";
  const canDirectRender =
    config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected);

  const activeWearableGarments = garments.filter(
    (g) =>
      g.category !== "accessory" &&
      (g.status === "owned" || (g.status === "incoming" && config.features.includeIncomingOrders))
  );
  const ownedTopsCount = activeWearableGarments.filter(
    (g) => g.category === "shirt" || g.category === "polo_tee" || g.category === "knitwear"
  ).length;
  const ownedOnePieceCount = activeWearableGarments.filter(
    (g) => g.category === "dress_jumpsuit"
  ).length;
  const ownedBottomsCount = activeWearableGarments.filter(
    (g) => g.category === "trousers" || g.category === "skirt"
  ).length;
  const ownedFootwearCount = activeWearableGarments.filter(
    (g) => g.category === "footwear"
  ).length;
  const missingCoreSlots: string[] = [];
  if (ownedFootwearCount === 0) missingCoreSlots.push("Footwear");
  if (ownedOnePieceCount === 0 && ownedBottomsCount === 0) {
    missingCoreSlots.push("Trousers / Skirt / One-Piece");
  }
  if (ownedOnePieceCount === 0 && ownedTopsCount === 0) {
    missingCoreSlots.push("Top / Knitwear");
  }
  const hasCasualFallbackOutfits =
    mode !== "casual_weekend" && weekPlan.some((d) => d.outfit !== null);
  const hasFallbackTaggedInCloset = garments.some(
    (g) =>
      g.notes === "Cataloged via Heimdall enrichment pipeline" ||
      g.notes.startsWith("Fallback metadata")
  );

  const anchorActiveOutfit = (o: ScoredOutfit) => {
    if (tab === "today" && todayView === "deck") {
      if (routeRef.current.outfit !== o.signatureHash) {
        navigate({ outfit: o.signatureHash, look: 1 }, { replace: true });
      }
    } else if (tab === "today") {
      const idx = todayOutfits.slice(0, 5).findIndex((x) => x.signatureHash === o.signatureHash);
      if (idx >= 0) {
        setMobileSlideHash(o.signatureHash);
        setMobileSlideIdx(idx);
        pendingDesktopScrollRef.current = {
          hash: o.signatureHash,
          prevIdx: idx,
          baselineOutfits: todayOutfits,
        };
      }
    }
  };

  const handleWearOutfit = async (o: ScoredOutfit, briefOnly?: boolean) => {
    await postAction(
      {
        action: "wear_outfit",
        garmentIds: o.garmentIds,
        dayMode: o.dayMode,
        signatureHash: o.signatureHash,
        briefWearOnly: briefOnly,
      },
      briefOnly
        ? "Logged brief wear — garments kept fresh & clean!"
        : "Outfit logged! Base shirt moved to hamper & wool set to airing rest."
    );
  };

  const handleFeedback = async (o: ScoredOutfit, kind: "boost" | "skip") => {
    anchorActiveOutfit(o);
    await postAction(
      {
        action: kind === "boost" ? "boost_outfit" : "skip_outfit",
        garmentIds: o.garmentIds,
      },
      kind === "boost"
        ? "Pairwise taste affinity boosted!"
        : "Pairing down-ranked in taste graph."
    );
  };

  const handleRestoreArchived = async (signatureHash: string) => {
    await postAction(
      { action: "restore_archived_combination", signatureHash },
      "Restored combination to recommendations",
      (prev) => ({
        ...prev,
        archivedCombinations: (prev.archivedCombinations || []).filter(
          (a) => a.signatureHash !== signatureHash
        ),
      }),
      { category: "ARCHIVE" }
    );
  };

  const handleRestoreAllArchived = async () => {
    await postAction(
      { action: "restore_archived_combination", clearAll: true },
      "Restored all archived combinations",
      (prev) => ({
        ...prev,
        archivedCombinations: [],
      }),
      { category: "ARCHIVE" }
    );
  };

  const handleResetTasteCalibration = async (lane?: CalibrationLaneId) => {
    const res = await postAction(
      { action: "reset_taste_calibration", lane },
      lane
        ? `Reset ${CALIBRATION_LANE_META[lane].label} lane (weights, swipes & tracked pairs)`
        : "Complete reset finished — cleared all calibration weights, swipes & pairwise affinities",
      undefined,
      { category: "TASTE" }
    );
    if (res?.tasteProfile) {
      setState((prev) =>
        prev
          ? {
              ...prev,
              config: { ...prev.config, tasteProfile: res.tasteProfile },
              formalityAudit: res.audit || prev.formalityAudit,
              calibrationOverview: res.calibrationOverview || prev.calibrationOverview,
            }
          : prev
      );
    }
  };

  const handleUpdateArchivedReason = async (signatureHash: string, reason: string) => {
    await postAction(
      { action: "update_archived_reason", signatureHash, reason },
      "Updated archive note",
      (prev) => ({
        ...prev,
        archivedCombinations: (prev.archivedCombinations || []).map((a) =>
          a.signatureHash === signatureHash ? { ...a, reason } : a
        ),
      })
    );
  };

  const handleArchiveOutfit = async (o: ScoredOutfit) => {
    const heroTitle = [
      o.slots.outerwear?.name || o.slots.blazer?.name || o.slots.midLayer?.name,
      o.slots.baseTop.name,
      o.slots.trousers?.name || o.slots.footwear.name,
    ]
      .filter(Boolean)
      .join(" + ");

    const placeholder: ArchivedCombination = {
      signatureHash: o.signatureHash,
      twinSignature: "",
      semanticKey: o.semanticKey,
      title: heroTitle,
      dayMode: o.dayMode,
      garmentIds: o.garmentIds,
      lookbookImage: o.lookbookImage || null,
      reason: "",
      archivedAt: new Date().toISOString(),
    };

    await postAction(
      {
        action: "archive_combination",
        dayMode: o.dayMode,
        lookbookImage: o.lookbookImage || null,
        slotIds: {
          baseTop: o.slots.baseTop.id,
          midLayer: o.slots.midLayer?.id,
          blazer: o.slots.blazer?.id,
          outerwear: o.slots.outerwear?.id,
          trousers: o.slots.trousers?.id,
          footwear: o.slots.footwear.id,
        },
      },
      undefined,
      (prev) => ({
        ...prev,
        todayOutfits: prev.todayOutfits.filter((x) => x.signatureHash !== o.signatureHash),
        bakeQueue: (prev.bakeQueue || []).filter((q) => q.signatureHash !== o.signatureHash),
        archivedCombinations: (prev.archivedCombinations || []).some(
          (a) => a.signatureHash === o.signatureHash
        )
          ? prev.archivedCombinations
          : [placeholder, ...(prev.archivedCombinations || [])],
      })
    );

    notify("Archived — never shown again", {
      tone: "done",
      category: "ARCHIVE",
      actionLabel: "Undo",
      onAction: () => handleRestoreArchived(o.signatureHash),
      secondaryLabel: "View Queue",
      onSecondary: () => navigate({ tab: "queues", queueView: "archived" }, { scrollTop: true }),
    });
  };

  const handleArchiveBakeQueueItem = async (item: BakeQueueItem) => {
    await postAction(
      {
        action: "archive_combination",
        signatureHash: item.signatureHash,
        semanticKey: item.semanticKey,
        title: item.title,
        dayMode: item.dayMode,
        garmentIds: item.garmentIds,
      },
      undefined,
      (prev) => ({
        ...prev,
        todayOutfits: prev.todayOutfits.filter((x) => x.signatureHash !== item.signatureHash),
        bakeQueue: (prev.bakeQueue || []).filter((q) => q.signatureHash !== item.signatureHash),
        archivedCombinations: (prev.archivedCombinations || []).some(
          (a) => a.signatureHash === item.signatureHash
        )
          ? prev.archivedCombinations
          : [
              {
                signatureHash: item.signatureHash,
                twinSignature: "",
                semanticKey: item.semanticKey,
                title: item.title,
                dayMode: item.dayMode,
                garmentIds: item.garmentIds,
                lookbookImage: null,
                reason: "",
                archivedAt: new Date().toISOString(),
              },
              ...(prev.archivedCombinations || []),
            ],
      })
    );
    notify("Moved to Archived Queue", {
      tone: "done",
      category: "ARCHIVE",
      actionLabel: "Undo",
      onAction: () => handleRestoreArchived(item.signatureHash),
    });
  };

  const handleRenderBakeQueueItemLive = async (item: BakeQueueItem) => {
    const pieces = item.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
    const trousers = pieces.find((g) => g.category === "trousers" || g.category === "skirt") || null;
    const footwear = pieces.find((g) => g.category === "footwear");
    const blazer = pieces.find((g) => g.category === "blazer_suit" && g.subcategory !== "waistcoat");
    const outerwear = pieces.find(
      (g) => g.category === "outerwear" || g.subcategory === "overshirt"
    );
    const uppers = pieces.filter(
      (g) =>
        g.id !== trousers?.id &&
        g.id !== footwear?.id &&
        g.id !== blazer?.id &&
        g.id !== outerwear?.id
    );
    const baseTop =
      uppers.find(
        (u) =>
          u.category === "dress_jumpsuit" ||
          u.category === "shirt" ||
          u.category === "polo_tee"
      ) || uppers[0];
    const midLayer = uppers.find((u) => u.id !== baseTop?.id);
    const isOnePiece = baseTop?.category === "dress_jumpsuit";

    if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
      notify("Missing required garment slots for live render.", {
        tone: "fault",
        category: "LOOKBOOK",
      });
      return;
    }

    const renderStarted = Date.now();
    const res = await postAction(
      {
        action: "direct_render_outfit",
        dayMode: item.dayMode,
        slotIds: {
          baseTop: baseTop.id,
          midLayer: midLayer?.id,
          blazer: blazer?.id,
          outerwear: outerwear?.id,
          trousers: trousers?.id,
          footwear: footwear.id,
        },
      },
      undefined,
      undefined,
      { category: "LOOKBOOK", handleErrorLocally: true }
    );
    const renderElapsed = Date.now() - renderStarted;
    if (res.ok && res.engine === "antigravity_direct") {
      void jobsPoller.refreshNow();
      notify("Dispatched directly to Antigravity Nano Banana ($0)!", {
        tone: "queued",
        category: "BAKE",
        durationMs: renderElapsed,
      });
    } else if (res.ok) {
      notify("New full-body lookbook cached!", {
        tone: "done",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
      });
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Render failed", {
        tone: "fault",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleRegenerateOutfit = async (o: ScoredOutfit) => {
    anchorActiveOutfit(o);
    const renderStarted = Date.now();
    const res = await postAction(
      {
        action: "direct_render_outfit",
        regenerate: true,
        dayMode: o.dayMode,
        slotIds: {
          baseTop: o.slots.baseTop.id,
          midLayer: o.slots.midLayer?.id,
          blazer: o.slots.blazer?.id,
          outerwear: o.slots.outerwear?.id,
          trousers: o.slots.trousers?.id,
          footwear: o.slots.footwear.id,
        },
      },
      undefined,
      undefined,
      { category: "LOOKBOOK", handleErrorLocally: true }
    );
    const renderElapsed = Date.now() - renderStarted;
    if (res.ok && res.engine === "antigravity_direct") {
      void jobsPoller.refreshNow();
      notify("Regen dispatched to Antigravity Nano Banana — polling for result...", {
        tone: "queued",
        category: "BAKE",
        durationMs: renderElapsed,
        actionLabel: "View Queues",
        onAction: () => navigate({ tab: "queues", queueView: "bake" }, { scrollTop: true }),
      });
    } else if (res.ok) {
      notify("Regenerated 1:1 full-body lookbook cached!", {
        tone: "done",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
      });
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Regeneration failed", {
        tone: "fault",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleDeleteLookbook = async (o: ScoredOutfit) => {
    anchorActiveOutfit(o);
    const deleteStarted = Date.now();
    const res = await postAction(
      {
        action: "delete_lookbook",
        ...(o.lookbookId ? { lookbookId: o.lookbookId } : {}),
        signatureHash: o.signatureHash,
      },
      undefined,
      undefined,
      { category: "LOOKBOOK", handleErrorLocally: true }
    );
    const elapsed = Date.now() - deleteStarted;
    if (res.ok) {
      notify("Lookbook deleted.", {
        tone: "done",
        category: "LOOKBOOK",
        durationMs: elapsed,
      });
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Could not delete lookbook", {
        tone: "fault",
        category: "LOOKBOOK",
        durationMs: elapsed,
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleGenerateLiveLookbook = async (o: ScoredOutfit) => {
    anchorActiveOutfit(o);
    const renderStarted = Date.now();
    const res = await postAction(
      {
        action: "direct_render_outfit",
        dayMode: o.dayMode,
        slotIds: {
          baseTop: o.slots.baseTop.id,
          midLayer: o.slots.midLayer?.id,
          blazer: o.slots.blazer?.id,
          outerwear: o.slots.outerwear?.id,
          trousers: o.slots.trousers?.id,
          footwear: o.slots.footwear.id,
        },
      },
      undefined,
      undefined,
      { category: "LOOKBOOK", handleErrorLocally: true }
    );
    const renderElapsed = Date.now() - renderStarted;
    if (res.ok && res.engine === "antigravity_direct") {
      void jobsPoller.refreshNow();
      notify("Sent directly to Antigravity Nano Banana — polling for result...", {
        tone: "queued",
        category: "BAKE",
        durationMs: renderElapsed,
        actionLabel: "View Queues",
        onAction: () => navigate({ tab: "queues", queueView: "bake" }, { scrollTop: true }),
      });
    } else if (res.ok) {
      notify("New 1:1 full-body lookbook cached!", {
        tone: "done",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
      });
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Render failed", {
        tone: "fault",
        category: "LOOKBOOK",
        durationMs: renderElapsed,
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleFlushBakeQueue = async (
    hashes?: string[],
    opts?: { packMode?: "auto" | "singles" }
  ) => {
    const flushStarted = Date.now();
    if (resolvedImgenEngine === "antigravity_direct") {
      const res = await postAction(
        {
          action: "flush_bake_queue",
          ...(hashes && hashes.length > 0 ? { signatureHashes: hashes } : {}),
        },
        undefined,
        undefined,
        { category: "BAKE", handleErrorLocally: true }
      );
      const flushElapsed = Date.now() - flushStarted;
      if (res.ok && res.job) {
        const count = Array.isArray(res.job.signatureHashes) ? res.job.signatureHashes.length : 1;
        void jobsPoller.refreshNow();
        notify(`Flushed ${count} look${count === 1 ? "" : "s"} to Antigravity Nano Banana!`, {
          tone: "queued",
          category: "BAKE",
          durationMs: flushElapsed,
        });
      } else {
        const canInspect = isAdmin && Boolean(res.traceId);
        notify(res.reason || res.error || "Could not flush bake queue to Antigravity.", {
          tone: "fault",
          category: "BAKE",
          durationMs: flushElapsed,
          actionLabel: canInspect ? "Inspect Trace" : undefined,
          onAction: canInspect
            ? () =>
                window.location.assign(
                  `/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`
                )
            : undefined,
        });
      }
      return;
    }

    const targets =
      hashes && hashes.length > 0
        ? (state.bakeQueue || []).filter((q) => hashes.includes(q.signatureHash))
        : state.bakeQueue || [];
    if (targets.length === 0) return;

    const clientTraceId = `tr_${Date.now().toString(36)}_${Math.random()
      .toString(16)
      .slice(2, 6)
      .padEnd(4, "0")}`;

    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Heimdall-Trace-Id": clientTraceId,
        },
        body: JSON.stringify({
          action: "flush_bake_queue",
          ...(hashes && hashes.length > 0 ? { signatureHashes: hashes } : {}),
          ...(opts?.packMode ? { packMode: opts.packMode } : {}),
        }),
      });
      if (res.status === 401) {
        if (typeof window !== "undefined") window.location.assign("/login");
        return;
      }
      const data = await res.json().catch(() => ({}));
      const effectiveTraceId = String(data?.traceId || clientTraceId);

      if (data?.ok && data?.engine === "antigravity_direct") {
        const count = Array.isArray(data?.job?.signatureHashes)
          ? data.job.signatureHashes.length
          : 1;
        void jobsPoller.refreshNow();
        notify(`Flushed ${count} look${count === 1 ? "" : "s"} to Antigravity Nano Banana!`, {
          tone: "queued",
          category: "BAKE",
          durationMs: Date.now() - flushStarted,
        });
        await fetchFullState();
        return;
      }

      if (!res.ok || !data?.ok || !data?.job) {
        const errMsg = String(data?.reason || data?.error || `HTTP ${res.status}`);
        const canInspect = isAdmin && Boolean(effectiveTraceId);
        notify(errMsg, {
          tone: "fault",
          category: "BAKE",
          durationMs: Date.now() - flushStarted,
          actionLabel: canInspect ? "Inspect Trace" : undefined,
          onAction: canInspect
            ? () =>
                window.location.assign(
                  `/admin?tab=observability&trace=${encodeURIComponent(effectiveTraceId)}`
                )
            : undefined,
        });
        return;
      }

      const job = data.job as PublicJobSummary;
      const resObj = (job.result || {}) as {
        renderedCount?: number;
        activeHash?: string | null;
      };
      flushLastRenderedRef.current = Number(resObj.renderedCount || 0);
      flushStartedAtRef.current = flushStarted;
      setActiveFlushJobId(job.id);
      setFlushingProgress({
        done: job.progressDone,
        total: Math.max(1, job.progressTotal || targets.length),
        activeHash:
          typeof resObj.activeHash === "string"
            ? resObj.activeHash
            : targets[0]?.signatureHash,
      });
      void jobsPoller.refreshNow();
      const packSum = data.packSummary as
        | { mode?: string; tripletCount?: number; singleCount?: number; estimatedCredits?: number }
        | undefined;
      const queuedMsg = data.deduplicated
        ? "Gateway bake-queue flush already in progress..."
        : packSum?.mode === "packed" && (packSum.tripletCount || 0) > 0
          ? `Packed ${targets.length} looks -> ${packSum.tripletCount} triptych(s)${
              (packSum.singleCount || 0) > 0 ? ` + ${packSum.singleCount} single(s)` : ""
            } (${packSum.estimatedCredits} credit${packSum.estimatedCredits === 1 ? "" : "s"})!`
          : `Queued ${targets.length} look${targets.length === 1 ? "" : "s"} for Gateway flush!`;
      notify(queuedMsg, {
        tone: "queued",
        category: "BAKE",
        durationMs: Date.now() - flushStarted,
      });
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not enqueue bake queue flush.", {
        tone: "fault",
        category: "BAKE",
        durationMs: Date.now() - flushStarted,
      });
    }
  };

  const handleQueueForBake = async (o: ScoredOutfit) => {
    anchorActiveOutfit(o);
    const placeholder: BakeQueueItem = {
      signatureHash: o.signatureHash,
      semanticKey: o.semanticKey,
      title: `${o.slots.baseTop.name} + ${(o.slots.trousers || o.slots.footwear).name}`,
      dayMode: o.dayMode,
      garmentIds: o.garmentIds,
      referencePaths: [],
      prompt: "",
      queuedAt: new Date().toISOString(),
    };
    await postAction(
      {
        action: "queue_bake_lookbook",
        dayMode: o.dayMode,
        slotIds: {
          baseTop: o.slots.baseTop.id,
          midLayer: o.slots.midLayer?.id,
          blazer: o.slots.blazer?.id,
          outerwear: o.slots.outerwear?.id,
          trousers: o.slots.trousers?.id,
          footwear: o.slots.footwear.id,
        },
      },
      undefined,
      (prev) => ({
        ...prev,
        bakeQueue: prev.bakeQueue.some((q) => q.signatureHash === o.signatureHash)
          ? prev.bakeQueue
          : [placeholder, ...prev.bakeQueue],
      }),
      { category: "BAKE" }
    );
    notify("Added to Bake Queue!", {
      tone: "queued",
      category: "BAKE",
      actionLabel: "View Queue",
      onAction: () => navigate({ tab: "queues", queueView: "bake" }, { scrollTop: true }),
    });
  };

  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const weatherSpineLabel = `${Math.round(todayWeather.effectiveTempC)}°C // ${
    todayWeather.commuteRainRisk ? "RAIN" : "DRY"
  } · INDOOR ${config.location.officeTempC}°C`;
  const navTabs: { id: ActiveTab; code: string; label: string; badge: number }[] = [
    { id: "today", code: "01", label: "TODAY", badge: 0 },
    { id: "week", code: "02", label: "5-DAY", badge: 0 },
    { id: "laundry", code: "03", label: "LAUNDRY", badge: hamperCount },
    { id: "closet", code: "04", label: "CLOSET", badge: 0 },
    { id: "queues", code: "05", label: "QUEUES", badge: totalQueueCount },
  ];

  return (
    <JobsPollerProvider value={jobsPoller}>
      <div className="h-[100dvh] flex flex-col overflow-hidden md:h-auto md:min-h-screen md:block md:overflow-visible md:pb-12 bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* Bottom-Right Thermal Dispatch Completion Dock */}
      <HeimdallCompletionDock tickets={tickets} onDismiss={dismissTicket} />

      {/* Full-Bleed Orthogonal 1px Structural Command Header */}
      <header className="relative shrink-0 md:sticky md:top-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)]">
        <div className="max-w-6xl mx-auto px-2.5 sm:px-5 h-12 flex items-stretch gap-0 min-w-0">
          {/* Brand Serial Cell */}
          <button
            type="button"
            onClick={() =>
              navigate(
                {
                  tab: "today",
                  mode: "office_smart",
                  view: config.features.deckCyclerDefault ? "deck" : "top5",
                  archivedOpen: false,
                  locked: [],
                  vibe: "all",
                  outfit: null,
                  look: 1,
                  compare: false,
                },
                { scrollTop: true }
              )
            }
            className="flex items-center gap-1.5 sm:gap-2 pr-2.5 sm:pr-3 border-r border-[var(--border-grid)] shrink-0 text-left hover:bg-[var(--bg-panel)]"
          >
            <span className="w-2 h-2 sm:w-2.5 sm:h-2.5 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
            <span className="font-display text-base sm:text-xl font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
              HEIMDALL
            </span>
            <span className="hidden 2xl:inline text-[0.625rem] text-[var(--ink-muted)] tracking-[0.08em]">
              // OS
            </span>
          </button>

          {/* Desktop 5-Cell Spec Navigation */}
          <nav className="hidden md:flex items-stretch gap-[1px] bg-[var(--border-grid)] border-r border-[var(--border-grid)] min-w-0 overflow-x-auto no-scrollbar">
            {navTabs.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
                  className={`px-2 lg:px-2.5 xl:px-3 text-[0.6875rem] uppercase tracking-[0.04em] flex items-center gap-1 whitespace-nowrap focus:outline-none ${
                    active
                      ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                      : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold hover:bg-[var(--bg-recessed)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  <span className="hidden xl:inline opacity-65">[{item.code}]</span>
                  <span>{item.label}</span>
                  {item.badge > 0 && (
                    <span
                      className={`px-1 text-[0.625rem] font-bold tabular-nums ${
                        active
                          ? "bg-[#090A0D] text-[#C8FF00]"
                          : "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right Utility Cells: Weather · Scope · Theme · Admin · Config · Sign Out */}
          <div className="ml-auto pl-2 flex items-center gap-1 sm:gap-1.5 shrink-0">
            {tab === "today" && (
              <button
                type="button"
                onClick={() => setWeatherOpen((v) => !v)}
                aria-expanded={weatherOpen}
                title={`Toggle ${cityShort} 3-slice commute weather & calibration`}
                className={`h-8 px-1.5 sm:px-2 border text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] flex items-center gap-0.5 sm:gap-1 whitespace-nowrap ${
                  weatherOpen
                    ? "tab-secondary is-active"
                    : todayWeather.commuteRainRisk
                      ? "bg-[var(--signal-cyan-tint)] border-[var(--signal-cyan)] text-[var(--signal-cyan)]"
                      : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D]"
                }`}
              >
                <span>{Math.round(todayWeather.effectiveTempC)}°</span>
                <span className="hidden lg:inline">
                  // {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
                </span>
                <span>{weatherOpen ? "▲" : "▼"}</span>
              </button>
            )}

            {/* Wardrobe Scope Filter Matrix */}
            <div className="relative" ref={filtersRef}>
              <button
                type="button"
                onClick={() => setFiltersOpen((v) => !v)}
                aria-expanded={filtersOpen}
                aria-label="Wardrobe scope filters"
                title="Incoming Orders & Wishlist filters"
                className={`h-8 px-1.5 sm:px-2 border text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] flex items-center gap-1 whitespace-nowrap ${
                  filtersOpen
                    ? "tab-secondary is-active"
                    : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D]"
                }`}
              >
                <span>SCOPE</span>
                {(config.features.wishlistPreview || !config.features.includeIncomingOrders) && (
                  <span className="w-1.5 h-1.5 bg-[var(--signal-orange)] inline-block" />
                )}
              </button>

              {filtersOpen && (
                <div className="fixed inset-x-2 top-12 w-auto sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-80 border border-[var(--border-strong)] bg-[var(--bg-panel)] z-50">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">SYS.SCOPE // INVENTORY</span>
                    <span className="dymo-punch tabular-nums">
                      {garments.length} PCS · {state.lookbooksCount} LB
                    </span>
                  </div>
                  <div className="swiss-grid grid-cols-1 border-0">
                    <button
                      type="button"
                      onClick={() => {
                        const nextVal = !config.features.includeIncomingOrders;
                        postAction(
                          {
                            action: "update_config",
                            configPatch: {
                              features: { ...config.features, includeIncomingOrders: nextVal },
                            },
                          },
                          `Incoming Orders ${nextVal ? "enabled" : "hidden"}`,
                          (prev) => ({
                            ...prev,
                            config: {
                              ...prev.config,
                              features: { ...prev.config.features, includeIncomingOrders: nextVal },
                            },
                          })
                        );
                      }}
                      className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-recessed)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-primary)]">
                          [01] INCOMING ORDERS
                        </div>
                        <div className="text-[0.625rem] text-[var(--ink-secondary)]">
                          Include incoming wardrobe orders in recommendations
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[0.625rem] font-bold shrink-0 border ${
                          config.features.includeIncomingOrders
                            ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]"
                            : "bg-[var(--bg-recessed)] text-[var(--ink-muted)] border-[var(--border-grid)]"
                        }`}
                      >
                        {config.features.includeIncomingOrders ? "ON" : "OFF"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        const nextVal = !config.features.wishlistPreview;
                        postAction(
                          {
                            action: "update_config",
                            configPatch: {
                              features: { ...config.features, wishlistPreview: nextVal },
                            },
                          },
                          `Wishlist Trousers Preview ${nextVal ? "ON" : "OFF"}`,
                          (prev) => ({
                            ...prev,
                            config: {
                              ...prev.config,
                              features: { ...prev.config.features, wishlistPreview: nextVal },
                            },
                          })
                        );
                      }}
                      className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-recessed)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-primary)]">
                          [02] WISHLIST TROUSERS
                        </div>
                        <div className="text-[0.625rem] text-[var(--ink-secondary)]">
                          Preview straight mid-grey flannels &amp; stone chinos
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[0.625rem] font-bold shrink-0 border ${
                          config.features.wishlistPreview
                            ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]"
                            : "bg-[var(--bg-recessed)] text-[var(--ink-muted)] border-[var(--border-grid)]"
                        }`}
                      >
                        {config.features.wishlistPreview ? "ON" : "OFF"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setFiltersOpen(false);
                        setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) });
                      }}
                      className="swiss-cell stock-tyvek p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--signal-volt)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[0.6875rem] font-bold uppercase text-[#090A0D]">
                          [03] 30S TASTE CALIBRATOR ({CALIBRATION_LANE_META[resolveStyleLane(mode)].shortLabel})
                        </div>
                        <div className="text-[0.625rem] text-[#4A505C]">
                          Swipe {CALIBRATION_LANE_META[resolveStyleLane(mode)].label} looks
                        </div>
                      </div>
                      <span className="px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] border border-[#090A0D] text-[0.625rem] font-bold shrink-0">
                        RUN -&gt;
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Shared-Border System Controls */}
            <div className="inline-flex items-stretch h-8 border border-[var(--border-strong)] divide-x divide-[var(--border-grid)] bg-[var(--bg-panel)]">
              <button
                type="button"
                onClick={toggleTheme}
                aria-label="Toggle dark and light theme"
                title={
                  theme === "light"
                    ? "Switch to Anodized Obsidian Dark Mode"
                    : "Switch to Archival Xerox Light Mode"
                }
                className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
              >
                <span className="lg:hidden">{theme === "light" ? "[DRK]" : "[LGT]"}</span>
                <span className="hidden lg:inline">{theme === "light" ? "[DARK]" : "[LIGHT]"}</span>
              </button>

              {state?.currentUser?.role === "admin" && (
                <Link
                  href="/admin"
                  aria-label="Admin Console"
                  title="Admin Governance, Users & Invites"
                  className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
                >
                  [ADM]
                </Link>
              )}

              <button
                type="button"
                onClick={() => navigate({ tab: "config" }, { scrollTop: true })}
                aria-label="Settings & config.json"
                title="Settings, Image Gateway & config.json"
                className={`h-full px-1.5 sm:px-2 text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center ${
                  tab === "config"
                    ? "bg-[var(--signal-volt)] text-[#090A0D] font-bold"
                    : "bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
                }`}
              >
                [CFG]
              </button>

              {state?.currentUser && (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await fetch("/api/auth/logout", { method: "POST" });
                    } finally {
                      window.location.assign("/login");
                    }
                  }}
                  aria-label="Sign out"
                  title={`Sign out (${state.currentUser.displayName})`}
                  className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
                >
                  [OUT]
                </button>
              )}
            </div>
          </div>
        </div>
        <HeimdallSyncRail
          active={revalidating || flushingProgress !== null}
          tone={flushingProgress !== null ? "volt" : "cyan"}
          className="absolute bottom-0 inset-x-0"
        />
      </header>

      {/* Main Telemetry Workspace */}
      <main
        ref={mainRef}
        className="flex-1 overflow-y-auto overscroll-y-contain md:flex-none md:overflow-visible w-full min-w-0 max-w-6xl mx-auto px-2.5 sm:px-5 pt-3 sm:pt-5 pb-6 space-y-3 sm:space-y-4"
      >
        {tab === "today" && (
          <>
            {/* Today Occasion & View Control Matrix */}
            <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] min-w-0 max-w-full">
              <div className="flex flex-col xl:flex-row xl:items-stretch justify-between divide-y xl:divide-y-0 xl:divide-x divide-[var(--border-grid)] min-w-0">
                {/* 5-Mode Selector Strip (Layer 3 High-Contrast Ink Inversion) */}
                <section
                  role="tablist"
                  aria-label="Day occasion modes"
                  className="min-w-0 flex-1 flex items-stretch overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)]"
                >
                  {DAY_MODES.map((m) => {
                    const active = mode === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => navigate({ mode: m.id, vibe: "all", outfit: null, look: 1 })}
                        title={m.sub}
                        className="tab-secondary px-2.5 xl:px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.04em] shrink-0 whitespace-nowrap"
                      >
                        <span className="lg:hidden">[{m.code}] {m.shortLabel}</span>
                        <span className="hidden lg:inline">[{m.code}] {m.label}</span>
                      </button>
                    );
                  })}
                </section>

                {/* View Mode + Archive Trigger */}
                <div className="flex flex-wrap items-center justify-between sm:justify-end gap-1.5 p-1.5 bg-[var(--bg-recessed)] min-w-0 shrink-0">
                  <div className="flex items-center gap-1.5">
                    <HeimdallSyncBadge active={revalidating} label="SCORING" tone="cyan" />

                    <div className="inline-flex border border-[var(--border-strong)] bg-[var(--bg-panel)]" role="tablist" aria-label="Today layout view">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={todayView === "top5"}
                        onClick={() => navigate({ view: "top5" })}
                        className="tab-secondary px-2.5 py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap"
                      >
                        TOP 5
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={todayView === "deck"}
                        onClick={() =>
                          navigate({ view: "deck", outfit: null, look: 1 }, { scrollTop: true })
                        }
                        className="tab-secondary px-2.5 py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] border-l border-[var(--border-strong)] whitespace-nowrap"
                      >
                        CYCLE [{todayOutfits.length}]
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => navigate({ archivedOpen: !route.archivedOpen })}
                    title="Track and restore archived combinations"
                    className={`px-2.5 py-1 border text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                      route.archivedOpen
                        ? "bg-[var(--signal-crimson)] text-[#F2F4F0] border-[#090A0D]"
                        : archivedCombinations.length > 0
                          ? "bg-[var(--bg-panel)] border-[var(--signal-crimson)] text-[var(--signal-crimson)] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] hover:border-[#090A0D]"
                          : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <span className="sm:hidden">ARCH [{archivedCombinations.length}]</span>
                    <span className="hidden sm:inline">ARCHIVED [{archivedCombinations.length}]</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Day-1 30s Taste Calibrator Strip with Hazard Rule */}
            {!isAnyTasteCalibrated(config.tasteProfile) && !config.tasteProfile.dismissedPrompt && (
              <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)] flex items-stretch justify-between gap-2 min-w-0">
                <div className="flex items-stretch gap-2.5 min-w-0">
                  <div className="w-2 pattern-hazard shrink-0 border-r border-[#090A0D]" />
                  <div className="py-2 pr-2 min-w-0">
                    <div className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--ink-primary)] truncate">
                      CAL.INIT // 30S TASTE CALIBRATOR · {CALIBRATION_LANE_META[resolveStyleLane(mode)].label}
                    </div>
                    <div className="text-[0.625rem] text-[var(--ink-secondary)] truncate">
                      Swipe apples-to-apples looks in this lane · {archivedCombinations.length} archives factored
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1 pr-2 py-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) })
                    }
                    className="action-cell action-cell--volt chrome-frame whitespace-nowrap"
                  >
                    START -&gt;
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss calibrator prompt"
                    onClick={() => {
                      void postAction(
                        { action: "dismiss_taste_calibrator_prompt" },
                        undefined,
                        (prev) => ({
                          ...prev,
                          config: {
                            ...prev.config,
                            tasteProfile: { ...prev.config.tasteProfile, dismissedPrompt: true },
                          },
                        })
                      );
                    }}
                    className="action-cell px-2 py-1.5 text-[0.625rem] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0]"
                  >
                    [X]
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible 3-Slice Commute Weather & Thermal Telemetry Matrix */}
            {weatherOpen && (
              <section className="swiss-grid">
                <div className="swiss-cell swiss-cell--panel p-0 overflow-hidden">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">
                      WX.TELEMETRY // {config.location.city} · 3-SLICE COMMUTE
                    </span>
                    <button
                      type="button"
                      onClick={() => setWeatherOpen(false)}
                      className="dymo-punch hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
                    >
                      HIDE [X]
                    </button>
                  </div>

                  <div className="swiss-grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border-0">
                    {[
                      todayWeather.morningCommute,
                      todayWeather.officeIndoor,
                      todayWeather.eveningReturn,
                    ].map((sl, sIdx) => (
                      <div
                        key={sl.label}
                        className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 reg-mark"
                      >
                        <div className="min-w-0">
                          <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">
                            [0{sIdx + 1}] {sl.label}
                          </div>
                          <div className="text-xs font-semibold text-[var(--ink-primary)] mt-1 truncate">
                            {sl.summary}
                          </div>
                        </div>
                        <div className="text-right font-display text-lg font-bold text-[var(--ink-primary)] whitespace-nowrap shrink-0">
                          {sl.feelsLikeC}°C
                        </div>
                      </div>
                    ))}

                    <div className="swiss-cell swiss-cell--panel p-3 flex flex-col justify-between gap-2 min-w-0 overflow-hidden">
                      <div className="flex items-center justify-between gap-1 text-[0.625rem] text-[var(--ink-secondary)] uppercase">
                        <span className="truncate">
                          [04] SIM ({config.location.thermalOffsetC >= 0 ? "+" : ""}
                          {config.location.thermalOffsetC}°C)
                        </span>
                        {(tempOverride !== "" || rainOverride !== "") && (
                          <button
                            type="button"
                            onClick={() => {
                              setTempOverride("");
                              setRainOverride("");
                            }}
                            className="text-[var(--ink-primary)] hover:underline whitespace-nowrap font-bold"
                          >
                            [RESET]
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2 min-w-0">
                        <input
                          type="range"
                          min={-1}
                          max={25}
                          value={
                            tempOverride !== ""
                              ? Number(tempOverride)
                              : Math.round(todayWeather.effectiveTempC)
                          }
                          onChange={(e) => setTempOverride(e.target.value)}
                          className="flex-1 min-w-0 w-full"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setRainOverride(
                              rainOverride === "true"
                                ? "false"
                                : rainOverride === "false"
                                  ? ""
                                  : "true"
                            )
                          }
                          className={`shrink-0 px-2 py-1 text-[0.625rem] font-bold uppercase border whitespace-nowrap ${
                            todayWeather.commuteRainRisk
                              ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[#090A0D]"
                              : "bg-[var(--bg-recessed)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--ink-primary)]"
                          }`}
                        >
                          {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="p-3 border-t border-[var(--border-grid)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[0.6875rem] bg-[var(--bg-recessed)]">
                    {todayWeather.commuteRainRisk ? (
                      <div className="text-[var(--signal-cyan)]">
                        <strong>[!] SUEDE SHIELD ACTIVE:</strong> Brown suede Chelsea boots automatically protected today.
                      </div>
                    ) : (
                      <div className="text-[var(--ink-secondary)]">
                        // DRY COMMUTE WINDOWS — Suede Chelsea boots and tailored wool/linen unlocked.
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[0.625rem] text-[var(--ink-muted)] uppercase mr-1">
                        YESTERDAY FELT:
                      </span>
                      {(
                        [
                          ["too_cold", "CHILLY"],
                          ["just_right", "SPOT ON"],
                          ["too_warm", "TOO WARM"],
                        ] as const
                      ).map(([val, lbl]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() =>
                            postAction(
                              { action: "thermal_feedback", feedback: val },
                              `Thermal calibration updated (${lbl})`
                            )
                          }
                          className="action-cell px-2 py-1 text-[0.625rem]"
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            )}

            {/* Inline Archived Queue Drawer on Today */}
            {route.archivedOpen && (
              <ArchivedQueuePanel
                items={archivedCombinations}
                garmentsById={byId}
                studioCutoutDefault={config.features.studioCutoutView}
                variant="drawer"
                onClose={() => navigate({ archivedOpen: false })}
                onOpenFullHub={() => navigate({ tab: "queues", queueView: "archived" }, { scrollTop: true })}
                onRestore={handleRestoreArchived}
                onRestoreAll={handleRestoreAllArchived}
                onUpdateReason={handleUpdateArchivedReason}
              />
            )}

            {/* Active Locked Pieces Strip */}
            {lockedIds.length > 0 && (
              <div className="stock-tyvek border border-[#090A0D] p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-[#090A0D]">
                  <span className="vinyl-sticker text-[0.625rem]">PINNED</span>
                  {lockedIds.map((id) => (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-[#F3F4F0] border border-[#090A0D] text-[#090A0D]"
                    >
                      <span className="truncate max-w-[200px] sm:max-w-none font-medium">
                        {byId.get(id)?.name || id}
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleLock(id)}
                        className="text-[#090A0D] hover:text-[var(--signal-crimson)] font-bold"
                      >
                        [X]
                      </button>
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => navigate({ locked: [], outfit: null, look: 1 })}
                  className="action-cell text-[0.625rem] py-1 px-2"
                >
                  CLEAR PIN
                </button>
              </div>
            )}

            {todayView === "deck" ? (
              <section>
                <LookDeckCycler
                  mode={mode}
                  modeLabel={activeModeMeta.label}
                  weatherSpineLabel={weatherSpineLabel}
                  outfits={todayOutfits}
                  lockedIds={lockedIds}
                  studioCutoutDefault={config.features.studioCutoutView}
                  liveGenEnabled={config.features.liveLookbookGeneration}
                  canDirectRender={canDirectRender}
                  lookIndex={Math.max(0, route.look - 1)}
                  outfitHash={route.outfit}
                  focusedOutfit={state.focusedOutfit ?? null}
                  isResolvingFocused={Boolean(route.outfit && resolvingOutfitHash === route.outfit)}
                  canRestoreFocusedArchive={Boolean(
                    route.outfit &&
                      archivedCombinations.some((a) => a.signatureHash === route.outfit)
                  )}
                  subVibe={route.vibe}
                  lookbookOnly={route.photosOnly}
                  showCompare={route.compare}
                  bakeQueueHashes={bakeQueueHashes}
                  activeBakingHashes={activeBakingHashes}
                  onDeckRouteChange={(patch, opts) => navigate(patch, opts)}
                  onExitToTopFive={() => navigate({ view: "top5" })}
                  onSwitchModeForOutfit={(nextMode, hash) =>
                    navigate({
                      mode: nextMode,
                      view: "deck",
                      vibe: "all",
                      outfit: hash,
                      look: 1,
                    })
                  }
                  onClearPinsForOutfit={(hash) =>
                    navigate({ locked: [], view: "deck", outfit: hash, look: 1 })
                  }
                  onRestoreArchived={handleRestoreArchived}
                  onOpenArchivedQueue={() =>
                    navigate({ tab: "queues", queueView: "archived" }, { scrollTop: true })
                  }
                  onOpenLaundryHub={() => navigate({ tab: "laundry" }, { scrollTop: true })}
                  onToggleLock={toggleLock}
                  onWearOutfit={handleWearOutfit}
                  onFeedback={handleFeedback}
                  onArchiveOutfit={handleArchiveOutfit}
                  onGenerateLiveLookbook={handleGenerateLiveLookbook}
                  onDirectRender={handleGenerateLiveLookbook}
                  onRegenerateOutfit={handleRegenerateOutfit}
                  onDeleteLookbook={handleDeleteLookbook}
                  onQueueForBake={handleQueueForBake}
                />
              </section>
            ) : (
              <section className="space-y-4 sm:space-y-5">
                {todayOutfits.length === 0 ? (
                  <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-6">
                    <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.06em]">
                      {garments.length === 0
                        ? "YOUR CLOSET IS EMPTY — IMPORT A GARMENT ZIP OR PHOTOS TO GENERATE DAILY OUTFITS."
                        : missingCoreSlots.length > 0
                          ? `MISSING REQUIRED OUTFIT SLOTS IN CLOSET: ${missingCoreSlots.join(" + ").toUpperCase()}.`
                          : hasCasualFallbackOutfits
                            ? `ZERO OFFICE-FORMAL LOOKS MATCH ${activeModeMeta.label.toUpperCase()} — CASUAL WEEKEND OUTFITS ARE READY.`
                            : "NO CLEAN OUTFITS MATCH YOUR ACTIVE CONSTRAINTS."}
                    </p>
                    {(hasFallbackTaggedInCloset || retagQueueCount > 0) && missingCoreSlots.length > 0 && (
                      <p className="text-[0.6875rem] text-[var(--signal-orange)]">
                        Detected fallback-tagged garments in your closet — run Vision Re-Tag to restore Footwear &amp; Bottom categories automatically.
                      </p>
                    )}
                    <div className="flex flex-wrap justify-center gap-2">
                      {garments.length === 0 && (
                        <button
                          type="button"
                          onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
                          className="action-cell action-cell--volt"
                        >
                          IMPORT WARDROBE -&gt;
                        </button>
                      )}
                      {(hasFallbackTaggedInCloset || retagQueueCount > 0) && (
                        <button
                          type="button"
                          onClick={() =>
                            navigate({ tab: "queues", queueView: "retag" }, { scrollTop: true })
                          }
                          className="action-cell action-cell--volt"
                        >
                          OPEN VISION RE-TAG QUEUE -&gt;
                        </button>
                      )}
                      {missingCoreSlots.length > 0 && garments.length > 0 && (
                        <button
                          type="button"
                          onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
                          className="action-cell action-cell--cyan"
                        >
                          OPEN CLOSET -&gt;
                        </button>
                      )}
                      {hasCasualFallbackOutfits && (
                        <button
                          type="button"
                          onClick={() =>
                            navigate({ mode: "casual_weekend", locked: [], outfit: null, look: 1 })
                          }
                          className="action-cell action-cell--volt"
                        >
                          SWITCH TO CASUAL WEEKEND -&gt;
                        </button>
                      )}
                      {lockedIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => navigate({ locked: [], outfit: null, look: 1 })}
                          className="action-cell action-cell--volt"
                        >
                          CLEAR PINS
                        </button>
                      )}
                      {archivedCombinations.length > 0 && (
                        <button
                          type="button"
                          onClick={() => navigate({ archivedOpen: true })}
                          className="action-cell action-cell--crimson"
                        >
                          REVIEW ARCHIVES ({archivedCombinations.length})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })}
                        className="action-cell"
                      >
                        CHECK LAUNDRY HUB -&gt;
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* Mobile Swipeable Top-5 Carousel */}
                    {(() => {
                      const topFive = todayOutfits.slice(0, 5);
                      const slideCount = topFive.length;
                      const maxSlide = Math.max(0, slideCount - 1);
                      const activeSlide = resolveMobileSlideIndex(
                        topFive.map((o) => o.signatureHash),
                        mobileSlideHash,
                        mobileSlideIdx
                      );
                      const scrollToSlide = (i: number) => {
                        const clamped = Math.max(0, Math.min(maxSlide, i));
                        setMobileSlideIdx(clamped);
                        setMobileSlideHash(topFive[clamped]?.signatureHash ?? null);
                        const child = carouselRef.current?.children[clamped] as HTMLElement | undefined;
                        if (carouselRef.current && child) {
                          carouselRef.current.scrollTo({ left: child.offsetLeft, behavior: "auto" });
                        }
                      };
                      return (
                        <div className="md:hidden space-y-2">
                          {slideCount > 1 && (
                            <div className="flex items-center justify-between px-2 py-1.5 border border-[var(--border-grid)] bg-[var(--bg-panel)]">
                              <span className="font-display text-base font-bold text-[var(--ink-primary)]">
                                LOOK {String(activeSlide + 1).padStart(2, "0")} // {String(slideCount).padStart(2, "0")}
                              </span>

                              <div className="flex items-center gap-2">
                                <div className="flex items-center gap-1">
                                  {topFive.map((o, i) => (
                                    <button
                                      key={o.signatureHash}
                                      type="button"
                                      aria-label={`Show look ${i + 1}`}
                                      onClick={() => scrollToSlide(i)}
                                      className={`h-2 ${
                                        i === activeSlide
                                          ? "w-5 bg-[var(--ink-primary)]"
                                          : "w-2 bg-[var(--border-grid)]"
                                      }`}
                                    />
                                  ))}
                                </div>
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    aria-label="Previous look"
                                    disabled={activeSlide === 0}
                                    onClick={() => scrollToSlide(activeSlide - 1)}
                                    className="w-7 h-7 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] disabled:opacity-35 text-xs font-bold"
                                  >
                                    &lt;
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="Next look"
                                    disabled={activeSlide >= maxSlide}
                                    onClick={() => scrollToSlide(activeSlide + 1)}
                                    className="w-7 h-7 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] disabled:opacity-35 text-xs font-bold"
                                  >
                                    &gt;
                                  </button>
                                </div>
                              </div>
                            </div>
                          )}

                          <div
                            ref={carouselRef}
                            onScroll={(e) => {
                              const el = e.currentTarget;
                              if (el.clientWidth <= 0) return;
                              const idx = Math.max(
                                0,
                                Math.min(maxSlide, Math.round(el.scrollLeft / (el.clientWidth + 16)))
                              );
                              const nextHash = topFive[idx]?.signatureHash ?? null;
                              if (idx !== activeSlide || nextHash !== mobileSlideHash) {
                                setMobileSlideIdx(idx);
                                setMobileSlideHash(nextHash);
                              }
                            }}
                            className="flex overflow-x-auto snap-x snap-mandatory gap-4 no-scrollbar"
                          >
                            {topFive.map((outfit, idx) => (
                              <div key={outfit.signatureHash} className="w-full shrink-0 snap-center pt-3.5">
                                <OutfitCard
                                  rank={idx + 1}
                                  outfit={outfit}
                                  weatherSpineLabel={weatherSpineLabel}
                                  lockedIds={lockedIds}
                                  studioCutoutDefault={config.features.studioCutoutView}
                                  liveGenEnabled={config.features.liveLookbookGeneration}
                                  canDirectRender={canDirectRender}
                                  isQueuedForBake={bakeQueueHashes.includes(outfit.signatureHash)}
                                  isBakingInAntigravity={activeBakingHashes.includes(outfit.signatureHash)}
                                  onToggleLock={toggleLock}
                                  onWearOutfit={handleWearOutfit}
                                  onFeedback={handleFeedback}
                                  onArchiveOutfit={handleArchiveOutfit}
                                  onGenerateLiveLookbook={handleGenerateLiveLookbook}
                                  onDirectRender={handleGenerateLiveLookbook}
                                  onRegenerateOutfit={handleRegenerateOutfit}
                                  onDeleteLookbook={handleDeleteLookbook}
                                  onQueueForBake={handleQueueForBake}
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Desktop & Tablet Top-5 Stack */}
                    <div className="hidden md:block space-y-5">
                      {todayOutfits.slice(0, 5).map((outfit, idx) => (
                        <OutfitCard
                          key={outfit.signatureHash}
                          anchorId={`pick-${idx + 1}`}
                          rank={idx + 1}
                          outfit={outfit}
                          weatherSpineLabel={weatherSpineLabel}
                          lockedIds={lockedIds}
                          studioCutoutDefault={config.features.studioCutoutView}
                          liveGenEnabled={config.features.liveLookbookGeneration}
                          canDirectRender={canDirectRender}
                          isQueuedForBake={bakeQueueHashes.includes(outfit.signatureHash)}
                          isBakingInAntigravity={activeBakingHashes.includes(outfit.signatureHash)}
                          onToggleLock={toggleLock}
                          onWearOutfit={handleWearOutfit}
                          onFeedback={handleFeedback}
                          onArchiveOutfit={handleArchiveOutfit}
                          onGenerateLiveLookbook={handleGenerateLiveLookbook}
                          onDirectRender={handleGenerateLiveLookbook}
                          onRegenerateOutfit={handleRegenerateOutfit}
                          onDeleteLookbook={handleDeleteLookbook}
                          onQueueForBake={handleQueueForBake}
                        />
                      ))}
                    </div>

                    {todayOutfits.length > 5 && (
                      <div className="swiss-grid grid-cols-1 md:grid-cols-[1fr_auto]">
                        <div className="swiss-cell swiss-cell--panel p-4 reg-mark">
                          <div className="font-display text-lg font-bold text-[var(--ink-primary)]">
                            FULL {activeModeMeta.label} ARCHIVE // {todayOutfits.length} COMBINATIONS
                          </div>
                          <p className="text-xs text-[var(--ink-secondary)] mt-1">
                            Cycle sequentially, filter sub-vibes, swap single pieces, or compare shortlisted looks side by side.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            navigate({ view: "deck", outfit: null, look: 1 }, { scrollTop: true })
                          }
                          className="swiss-cell action-cell action-cell--volt chrome-frame justify-center px-6 py-4 text-xs"
                        >
                          CYCLE ALL {todayOutfits.length} LOOKS -&gt;
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}
          </>
        )}

        {tab === "week" && (
          <WeekAndTripView
            weekPlan={weekPlan}
            studioCutoutDefault={config.features.studioCutoutView}
            liveGenEnabled={config.features.liveLookbookGeneration}
            canDirectRender={canDirectRender}
            bakeQueueHashes={bakeQueueHashes}
            activeBakingHashes={activeBakingHashes}
            onArchiveOutfit={handleArchiveOutfit}
            onGenerateLiveLookbook={handleGenerateLiveLookbook}
            onDirectRender={handleGenerateLiveLookbook}
            onRegenerateOutfit={handleRegenerateOutfit}
            onDeleteLookbook={handleDeleteLookbook}
            onQueueForBake={handleQueueForBake}
          />
        )}

        {tab === "laundry" && (
          <LaundryHub
            garments={garments}
            onBatchAction={async (ids, laundryAction) => {
              await postAction(
                { action: "laundry_batch", garmentIds: ids, laundryAction },
                "Laundry state updated!",
                (prev) => {
                  if (laundryAction !== "wash_day_reset") return prev;
                  return {
                    ...prev,
                    garments: prev.garments.map((g) =>
                      ["in_hamper", "hang_drying", "needs_ironing", "airing_rest"].includes(
                        g.laundryState
                      )
                        ? { ...g, laundryState: "clean_ready" as LaundryState, wearsSinceWash: 0 }
                        : g
                    ),
                  };
                }
              );
            }}
          />
        )}

        {tab === "closet" && (
          <ClosetAndSimulator
            garments={garments}
            retagQueue={state.retagQueue}
            studioCutoutDefault={config.features.studioCutoutView}
            stylePack={config.userProfile.stylePack}
            query={route.closetQuery}
            onQueryChange={(q) => navigate({ closetQuery: q }, { replace: true })}
            catFilter={route.closetCat}
            onCatFilterChange={(c) => navigate({ closetCat: c })}
            statusFilter={route.closetStatus}
            onStatusFilterChange={(s) => navigate({ closetStatus: s })}
            analyticsTab={route.closetAnalytics}
            onAnalyticsTabChange={(t) => navigate({ closetAnalytics: t })}
            onPinToToday={(id) => {
              const target = byId.get(id);
              let nextMode = mode;
              if (target) {
                if (
                  !target.officeFriendly ||
                  target.subcategory === "joggers_shorts" ||
                  target.subcategory === "cargo_trousers"
                ) {
                  nextMode = "casual_weekend";
                } else if (target.subcategory === "waistcoat" && mode === "casual_weekend") {
                  nextMode = "sharp_tailoring";
                }
              }
              navigate(
                {
                  tab: "today",
                  mode: nextMode,
                  view: "top5",
                  locked: [id],
                  vibe: "all",
                  outfit: null,
                  look: 1,
                },
                { scrollTop: true }
              );
              notify(
                `Pinned ${target?.name || "piece"} — showing best full-body lookbooks around it!`,
                { tone: "done", category: "CLOSET" }
              );
            }}
            onQuickLaundry={async (id, nextState) => {
              await postAction(
                { action: "update_garment", id, patch: { laundryState: nextState } },
                nextState === "in_hamper" ? "Moved to hamper" : "Marked clean & ready",
                (prev) => ({
                  ...prev,
                  garments: prev.garments.map((g) =>
                    g.id === id ? { ...g, laundryState: nextState } : g
                  ),
                })
              );
            }}
            onUpdateGarmentPrice={async (id, costEur) => {
              await postAction(
                { action: "update_garment", id, patch: { costEur } },
                `Updated price to €${costEur}`,
                (prev) => ({
                  ...prev,
                  garments: prev.garments.map((g) =>
                    g.id === id ? { ...g, costEur } : g
                  ),
                })
              );
            }}
            onMarkIncomingDelivered={async () => {
              await postAction(
                { action: "mark_incoming_delivered" },
                "Incoming orders moved to Owned Closet!",
                (prev) => ({
                  ...prev,
                  garments: prev.garments.map((g) =>
                    g.status === "incoming" ? { ...g, status: "owned" } : g
                  ),
                })
              );
            }}
            onUploaded={async () => {
              mutationEpochRef.current += 1;
              clearTodayCaches();
              notify("Wardrobe updated!", { tone: "done", category: "CLOSET" });
              await fetchFullState();
            }}
            onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
          />
        )}

        {tab === "queues" && (
          <QueuesHubView
            queueView={route.queueView}
            onQueueViewChange={(qv) => navigate({ queueView: qv })}
            archivedCombinations={archivedCombinations}
            bakeQueue={state.bakeQueue || []}
            retagQueue={state.retagQueue}
            garmentsById={byId}
            tasteProfile={config.tasteProfile}
            calibrationOverview={state.calibrationOverview}
            studioCutoutDefault={config.features.studioCutoutView}
            liveGenEnabled={config.features.liveLookbookGeneration}
            liveGatewayReady={liveGatewayReady}
            isAdmin={isAdmin}
            adminDirectImgenMode={adminDirectImgenMode}
            flushingProgress={flushingProgress}
            canDirectRender={canDirectRender}
            laundryPendingCount={laundryPendingCount}
            antigravityBridge={antigravityBridge}
            antigravityJobs={antigravityJobs}
            activeBakingHashes={activeBakingHashes}
            onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
            onLookbooksGenerated={async () => {
              mutationEpochRef.current += 1;
              clearTodayCaches();
              notify("New 9:16 triptych lookbooks saved to MediaStore!", {
                tone: "done",
                category: "LOOKBOOK",
              });
              await fetchFullState();
            }}
            onRetagCompleted={async () => {
              mutationEpochRef.current += 1;
              clearTodayCaches();
              await fetchFullState();
            }}
            onResetTasteCalibration={handleResetTasteCalibration}
            onRestoreArchived={handleRestoreArchived}
            onRestoreAllArchived={handleRestoreAllArchived}
            onUpdateArchivedReason={handleUpdateArchivedReason}
            onRemoveBakeQueueItem={async (signatureHash, clearAll) => {
              await postAction(
                { action: "remove_bake_queue_item", signatureHash, clearAll },
                clearAll ? "Cleared Bake Queue" : "Removed item from Bake Queue",
                (prev) => ({
                  ...prev,
                  bakeQueue: clearAll
                    ? []
                    : prev.bakeQueue.filter((q) => q.signatureHash !== signatureHash),
                })
              );
            }}
            onArchiveBakeQueueItem={handleArchiveBakeQueueItem}
            onRenderBakeQueueItemLive={handleRenderBakeQueueItemLive}
            onFlushBakeQueue={handleFlushBakeQueue}
            onBrowseDeckCutouts={() =>
              navigate(
                { tab: "today", view: "deck", photosOnly: false, outfit: null, look: 1 },
                { scrollTop: true }
              )
            }
            onOpenLaundryHub={() => navigate({ tab: "laundry" }, { scrollTop: true })}
            onOpenGatewayConfig={() => navigate({ tab: "config" }, { scrollTop: true })}
          />
        )}

        {tab === "config" && (
          <ControlPlaneView
            key={state.currentUser?.id ?? "anon"}
            currentUser={state.currentUser}
            instancePolicy={state.instancePolicy}
            profileRefUrl={state.profileRefUrl}
            onProfilePhotoChanged={fetchFullState}
            config={config}
            theme={theme}
            onToggleTheme={toggleTheme}
            hasGeminiKey={state.hasGeminiKey}
            todayLiveRendersCount={state.todayLiveRendersCount || 0}
            archivedCombinations={archivedCombinations}
            garmentsById={byId}
            studioCutoutDefault={config.features.studioCutoutView}
            lookbooksCount={state.lookbooksCount}
            garmentsCount={garments.length}
            formalityAudit={state.formalityAudit}
            calibrationOverview={state.calibrationOverview}
            onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
            onResetTasteCalibration={handleResetTasteCalibration}
            onOpenQueuesHub={(qv) => navigate({ tab: "queues", queueView: qv }, { scrollTop: true })}
            onUpdateConfig={async (configPatch) => {
              await postAction(
                { action: "update_config", configPatch },
                "Saved to ./data/config.json!",
                (prev) => ({
                  ...prev,
                  config: {
                    ...prev.config,
                    ...configPatch,
                    userProfile: {
                      ...prev.config.userProfile,
                      ...(configPatch.userProfile || {}),
                    },
                    features: { ...prev.config.features, ...(configPatch.features || {}) },
                    location: { ...prev.config.location, ...(configPatch.location || {}) },
                    integrations: {
                      ...prev.config.integrations,
                      ...(configPatch.integrations || {}),
                      imageGen: {
                        ...prev.config.integrations.imageGen,
                        ...(configPatch.integrations?.imageGen || {}),
                      },
                    },
                    logging: {
                      ...prev.config.logging,
                      ...(configPatch.logging || {}),
                      opensearch: {
                        ...prev.config.logging.opensearch,
                        ...(configPatch.logging?.opensearch || {}),
                      },
                    },
                    tasteProfile: {
                      ...prev.config.tasteProfile,
                      ...(configPatch.tasteProfile || {}),
                      lanes: {
                        ...(prev.config.tasteProfile.lanes || {}),
                        ...(configPatch.tasteProfile?.lanes || {}),
                      },
                    },
                  },
                })
              );
            }}
            onSaveApiKey={async (apiKey) => {
              await postAction(
                { action: "save_api_key", apiKey, keyType: "gemini", scope: "user" },
                apiKey.trim()
                  ? "Saved personal Gemini API key (BYOK)"
                  : "Cleared personal Gemini API key"
              );
            }}
            onProbeGateway={async () => {
              const res = await fetch("/api/actions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "probe_image_gateway", scope: "user" }),
              });
              return res.json();
            }}
            onRestoreArchived={handleRestoreArchived}
            onRestoreAllArchived={handleRestoreAllArchived}
            onUpdateArchivedReason={handleUpdateArchivedReason}
          />
        )}
      </main>

      {/* Mobile PWA 5-Cell Shared-Border Bottom Matrix */}
      <nav className="md:hidden shrink-0 z-40 border-t border-[var(--border-grid)] bg-[var(--border-grid)] pb-safe-nav grid grid-cols-5 gap-[1px]">
        {navTabs.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
              className={`relative min-h-[44px] py-1 flex flex-col items-center justify-center gap-0.5 text-[0.5625rem] uppercase tracking-[0.06em] ${
                active
                  ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                  : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
              }`}
            >
              <span className="opacity-70">[{item.code}]</span>
              <span className="whitespace-nowrap">{item.label}</span>
              {item.badge > 0 && (
                <span
                  className={`absolute top-0.5 right-0.5 px-1 text-[0.5rem] font-bold leading-tight ${
                    active
                      ? "bg-[#090A0D] text-[#C8FF00]"
                      : "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* 30-Second Taste Calibrator Overlay */}
      <TasteCalibratorModal
        open={calibratorState.open}
        initialLane={calibratorState.initialLane}
        tasteProfile={config.tasteProfile}
        archivedCount={archivedCombinations.length}
        onClose={() => setCalibratorState({ open: false })}
        onCompleted={async (res) => {
          mutationEpochRef.current += 1;
          clearTodayCaches();
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  config: { ...prev.config, tasteProfile: res.tasteProfile },
                  formalityAudit: res.audit || prev.formalityAudit,
                  calibrationOverview: res.calibrationOverview || prev.calibrationOverview,
                }
              : prev
          );
          await fetchFullState();
          notify(`Taste calibrated: ${res.archetype}`, { tone: "done", category: "TASTE" });
        }}
      />
      </div>
    </JobsPollerProvider>
  );
}

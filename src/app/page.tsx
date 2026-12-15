"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArchivedQueuePanel } from "@/components/ArchivedQueuePanel";
import { ClosetAndSimulator } from "@/components/ClosetAndSimulator";
import { ControlPlaneView } from "@/components/ControlPlaneView";
import { LaundryHub } from "@/components/LaundryHub";
import { LookDeckCycler } from "@/components/LookDeckCycler";
import { OutfitCard } from "@/components/OutfitCard";
import { QueuesHubView } from "@/components/QueuesHubView";
import { TasteCalibratorModal } from "@/components/TasteCalibratorModal";
import { WeekAndTripView } from "@/components/WeekAndTripView";
import {
  type ActiveTab,
  parseRouteFromSearch,
  useAtelierRouter,
} from "@/lib/url-router";
import {
  CALIBRATION_LANE_META,
  isAnyTasteCalibrated,
  resolveStyleLane,
} from "@/lib/taste-lanes";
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
  FormalityCombinationAudit,
  Garment,
  InstancePolicySummary,
  LaundryState,
  ScoredOutfit,
  VisionRetagQueueState,
} from "@/lib/types";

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
  weekPlan: { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[];
}

interface ToastPayload {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export default function HomePage() {
  const { route, navigate, applyConfigDefaults } = useAtelierRouter();
  const { tab, mode, view: todayView, locked: lockedIds } = route;
  const [tempOverride, setTempOverride] = useState<string>("");
  const [rainOverride, setRainOverride] = useState<"" | "true" | "false">("");

  const [revalidating, setRevalidating] = useState(false);
  const [toast, setToast] = useState<ToastPayload | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<AppStatePayload | null>(null);
  const [calibratorState, setCalibratorState] = useState<{
    open: boolean;
    initialLane?: CalibrationLaneId;
  }>({ open: false });

  const [theme, setTheme] = useState<"dark" | "light">("dark");

  useEffect(() => {
    try {
      const stored =
        document.documentElement.dataset.theme === "light" ||
        localStorage.getItem("heimdall_theme") === "light"
          ? "light"
          : "dark";
      setTheme(stored);
      document.documentElement.dataset.theme = stored;
    } catch {
      // ignore storage failure
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "light" ? "dark" : "light";
      try {
        document.documentElement.dataset.theme = next;
        localStorage.setItem("heimdall_theme", next);
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", next === "light" ? "#ECEEE9" : "#090A0D");
      } catch {
        // ignore storage failure
      }
      return next;
    });
  }, []);

  const [weatherOpen, setWeatherOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [mobileSlideIdx, setMobileSlideIdx] = useState(0);
  const carouselRef = useRef<HTMLDivElement | null>(null);
  const filtersRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [tab]);

  const lockSignature = lockedIds.join(",");
  useEffect(() => {
    setMobileSlideIdx(0);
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

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const clientCacheRef = useRef<
    Map<string, { todayWeather: DailyForecastSummary; todayOutfits: ScoredOutfit[]; lookbooksCount: number }>
  >(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const hydratedRef = useRef(false);
  const mutationEpochRef = useRef(0);

  const notify = useCallback(
    (
      msg: string,
      actions?: {
        actionLabel?: string;
        onAction?: () => void;
        secondaryLabel?: string;
        onSecondary?: () => void;
      }
    ) => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
      const nextToast: ToastPayload = { message: msg, ...(actions || {}) };
      setToast(nextToast);
      const ttl = actions?.actionLabel ? 5500 : 3000;
      toastTimerRef.current = setTimeout(() => {
        setToast((cur) => (cur === nextToast ? null : cur));
      }, ttl);
    },
    []
  );

  const buildTodayKey = useCallback(
    (m: DayMode, locks: string[], temp: string, rain: string, epoch: number) =>
      `${epoch}|${m}|${locks.slice().sort().join(",")}|${temp}|${rain}`,
    []
  );

  const fetchFullState = useCallback(
    async (opts?: { m?: DayMode; locks?: string[]; temp?: string; rain?: string }) => {
      const m = opts?.m ?? mode;
      const locks = opts?.locks ?? lockedIds;
      const temp = opts?.temp ?? tempOverride;
      const rain = opts?.rain ?? rainOverride;

      setRevalidating(true);
      try {
        const params = new URLSearchParams({ mode: m, includeWeek: "1" });
        if (locks.length) params.set("locked", locks.join(","));
        if (temp !== "") params.set("tempOverride", temp);
        if (rain !== "") params.set("rainOverride", rain);
        const res = await fetch(`/api/state?${params.toString()}`, { cache: "no-store" });
        if (res.status === 401) {
          if (typeof window !== "undefined") window.location.assign("/login");
          return;
        }
        const data: AppStatePayload = await res.json();
        if (!hydratedRef.current && data?.config?.features) {
          applyConfigDefaults({
            defaultView: data.config.features.deckCyclerDefault ? "deck" : "top5",
            defaultPhotosOnly: data.config.features.lookbookOnlyInDeck,
          });
        }
        setState(data);
        hydratedRef.current = true;

        const key = buildTodayKey(m, locks, temp, rain, mutationEpochRef.current);
        clientCacheRef.current.set(key, {
          todayWeather: data.todayWeather,
          todayOutfits: data.todayOutfits,
          lookbooksCount: data.lookbooksCount,
        });
      } finally {
        setRevalidating(false);
      }
    },
    [mode, lockedIds, tempOverride, rainOverride, buildTodayKey, applyConfigDefaults]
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
    fetchFullState({ m: init.route.mode, locks: init.route.locked });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!hydratedRef.current) return;

    const key = buildTodayKey(mode, lockedIds, tempOverride, rainOverride, mutationEpochRef.current);
    const cached = clientCacheRef.current.get(key);
    if (cached) {
      setState((prev) =>
        prev
          ? {
              ...prev,
              todayWeather: cached.todayWeather,
              todayOutfits: cached.todayOutfits,
              lookbooksCount: cached.lookbooksCount,
            }
          : prev
      );
      setRevalidating(false);
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setRevalidating(true);
    const params = new URLSearchParams({ mode, slim: "1", includeWeek: "0" });
    if (lockedIds.length) params.set("locked", lockedIds.join(","));
    if (tempOverride !== "") params.set("tempOverride", tempOverride);
    if (rainOverride !== "") params.set("rainOverride", rainOverride);

    fetch(`/api/state?${params.toString()}`, { cache: "no-store", signal: ctrl.signal })
      .then((r) => {
        if (r.status === 401) {
          if (typeof window !== "undefined") window.location.assign("/login");
          return null;
        }
        return r.json();
      })
      .then((slim) => {
        if (ctrl.signal.aborted || !slim) return;
        clientCacheRef.current.set(key, slim);
        setState((prev) =>
          prev
            ? {
                ...prev,
                todayWeather: slim.todayWeather,
                todayOutfits: slim.todayOutfits,
                lookbooksCount: slim.lookbooksCount ?? prev.lookbooksCount,
              }
            : prev
        );
      })
      .catch(() => {
        // Ignore aborted requests
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setRevalidating(false);
      });

    return () => ctrl.abort();
  }, [mode, lockedIds, tempOverride, rainOverride, buildTodayKey]);

  const toggleLock = useCallback(
    (id: string) => {
      navigate((prev) => ({
        ...prev,
        locked: prev.locked.includes(id)
          ? prev.locked.filter((x) => x !== id)
          : [...prev.locked, id],
        look: 1,
      }));
    },
    [navigate]
  );

  async function postAction(
    payload: Record<string, unknown>,
    successMsg?: string,
    optimisticUpdater?: (prev: AppStatePayload) => AppStatePayload
  ) {
    mutationEpochRef.current += 1;
    clientCacheRef.current.clear();

    if (optimisticUpdater) {
      setState((prev) => (prev ? optimisticUpdater(prev) : prev));
    }
    if (successMsg) notify(successMsg);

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
      return { ok: false, error: errMsg, traceId: clientTraceId };
    }
  }

  const bakeQueueHashes = (state?.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state?.activeBakingHashes || [];
  const antigravityJobs = state?.antigravityJobs || [];
  const antigravityBridge = state?.antigravityBridge || { connected: false };
  const hasRunningJobs =
    activeBakingHashes.length > 0 || antigravityJobs.some((j) => j.status === "running");
  const prevLookbooksCountRef = useRef<number | null>(null);

  useEffect(() => {
    if (state?.lookbooksCount !== undefined) {
      prevLookbooksCountRef.current = state.lookbooksCount;
    }
  }, [state?.lookbooksCount]);

  useEffect(() => {
    if (!hasRunningJobs) return;
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/api/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "poll_antigravity_jobs" }),
        });
        if (!res.ok) return;
        const data = await res.json();
        const prevCount = prevLookbooksCountRef.current;
        const newCount =
          typeof data.lookbooksCount === "number" ? data.lookbooksCount : prevCount;
        const stillRunning = Array.isArray(data.jobs)
          ? data.jobs.some((j: AntigravityBakeJob) => j.status === "running")
          : false;

        setState((prev) =>
          prev
            ? {
                ...prev,
                antigravityJobs: data.jobs || prev.antigravityJobs,
                activeBakingHashes: data.activeHashes || [],
                bakeQueue: data.bakeQueue || prev.bakeQueue,
                lookbooksCount: newCount ?? prev.lookbooksCount,
              }
            : prev
        );

        if ((prevCount !== null && newCount !== null && newCount > prevCount) || !stillRunning) {
          mutationEpochRef.current += 1;
          clientCacheRef.current.clear();
          await fetchFullState();
          if (prevCount !== null && newCount !== null && newCount > prevCount) {
            notify("New 1:1 full-body lookbook baked & ready!");
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [hasRunningJobs, fetchFullState, notify]);

  const autoRelaxedCasualRef = useRef(false);
  useEffect(() => {
    if (!state || autoRelaxedCasualRef.current) return;
    if (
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
  }, [state, mode, lockedIds.length, navigate]);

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
      <div className="min-h-screen flex flex-col items-center justify-center bg-[var(--bg-void)] text-[var(--ink-primary)] p-4">
        <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] w-full max-w-sm">
          <div className="cap-strip">
            <span>SYS.BOOT // HEIMDALL</span>
            <span>[SYNC]</span>
          </div>
          <div className="p-5 flex items-center justify-between gap-3">
            <span className="font-display text-xl font-bold tracking-tight">
              INITIALIZING TELEMETRY
            </span>
            <span className="w-3 h-3 bg-[var(--signal-primary)] inline-block shrink-0" />
          </div>
        </div>
      </div>
    );
  }

  const { config, todayWeather, garments, todayOutfits, weekPlan } = state;
  const activeModeMeta = DAY_MODES.find((m) => m.id === mode) || DAY_MODES[0];
  const archivedCombinations = state.archivedCombinations || [];
  const retagQueueCount = state.retagQueue?.items?.length || 0;
  const totalQueueCount =
    archivedCombinations.length + (state.bakeQueue?.length || 0) + retagQueueCount;
  const canDirectRender = config.features.liveLookbookGeneration || antigravityBridge.connected;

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
      })
    );
  };

  const handleRestoreAllArchived = async () => {
    await postAction(
      { action: "restore_archived_combination", clearAll: true },
      "Restored all archived combinations",
      (prev) => ({
        ...prev,
        archivedCombinations: [],
      })
    );
  };

  const handleResetTasteCalibration = async (lane?: CalibrationLaneId) => {
    const res = await postAction(
      { action: "reset_taste_calibration", lane },
      lane
        ? `Reset ${CALIBRATION_LANE_META[lane].label} lane (weights, swipes & tracked pairs)`
        : "Complete reset finished — cleared all calibration weights, swipes & pairwise affinities"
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
      notify("Missing required garment slots for live render.");
      return;
    }

    const res = await postAction({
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
    });
    if (res.ok && res.engine === "antigravity_direct") {
      notify("Dispatched directly to Antigravity Nano Banana ($0)!");
    } else if (res.ok) {
      notify("New full-body lookbook cached!");
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Render failed", {
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleGenerateLiveLookbook = async (o: ScoredOutfit) => {
    const res = await postAction({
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
    });
    if (res.ok && res.engine === "antigravity_direct") {
      notify("Sent directly to Antigravity Nano Banana — polling for result...", {
        actionLabel: "View Queues",
        onAction: () => navigate({ tab: "queues", queueView: "bake" }, { scrollTop: true }),
      });
    } else if (res.ok) {
      notify("New 1:1 full-body lookbook cached!");
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Render failed", {
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleFlushBakeQueueToAntigravity = async () => {
    const res = await postAction({ action: "flush_bake_queue_to_antigravity" });
    if (res.ok && res.job) {
      const count = Array.isArray(res.job.signatureHashes) ? res.job.signatureHashes.length : 1;
      notify(`Flushed ${count} look${count === 1 ? "" : "s"} to Antigravity Nano Banana!`);
    } else {
      const canInspect = state?.currentUser?.role === "admin" && Boolean(res.traceId);
      notify(res.reason || res.error || "Could not flush bake queue to Antigravity.", {
        actionLabel: canInspect ? "Inspect Trace" : undefined,
        onAction: canInspect
          ? () => window.location.assign(`/admin?tab=observability&trace=${encodeURIComponent(res.traceId)}`)
          : undefined,
      });
    }
  };

  const handleQueueForBake = async (o: ScoredOutfit) => {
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
      })
    );
    notify("Added to Antigravity Bake Queue!", {
      actionLabel: "View Queue",
      onAction: () => navigate({ tab: "queues", queueView: "bake" }, { scrollTop: true }),
    });
  };

  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const navTabs: { id: ActiveTab; code: string; label: string; badge: number }[] = [
    { id: "today", code: "01", label: "TODAY", badge: 0 },
    { id: "week", code: "02", label: "5-DAY", badge: 0 },
    { id: "laundry", code: "03", label: "LAUNDRY", badge: hamperCount },
    { id: "closet", code: "04", label: "CLOSET", badge: 0 },
    { id: "queues", code: "05", label: "QUEUES", badge: totalQueueCount },
  ];

  return (
    <div className="h-[100dvh] flex flex-col overflow-hidden md:h-auto md:min-h-screen md:block md:overflow-visible md:pb-12 bg-[var(--bg-void)] text-[var(--ink-primary)]">
      {/* Opaque Inverted Toast Readout */}
      {toast && (
        <div className="fixed bottom-[64px] md:bottom-5 right-2 sm:right-5 z-50 border border-[var(--signal-primary)] bg-[var(--bg-void)] text-[var(--ink-primary)] px-3 py-2 text-[11px] font-semibold max-w-[94vw] flex flex-wrap items-center gap-2">
          <span className="w-2 h-2 bg-[var(--signal-primary)] shrink-0" />
          <span className="truncate uppercase tracking-[0.04em]">{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              onClick={() => {
                const fn = toast.onAction;
                setToast(null);
                fn?.();
              }}
              className="px-2 py-0.5 bg-[var(--signal-primary)] text-[var(--ink-on-accent)] text-[10px] font-bold uppercase shrink-0"
            >
              {toast.actionLabel}
            </button>
          )}
          {toast.secondaryLabel && toast.onSecondary && (
            <button
              type="button"
              onClick={() => {
                const fn = toast.onSecondary;
                setToast(null);
                fn?.();
              }}
              className="px-2 py-0.5 border border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] text-[10px] uppercase shrink-0"
            >
              {toast.secondaryLabel}
            </button>
          )}
        </div>
      )}

      {/* Full-Bleed Orthogonal 1px Structural Command Header */}
      <header className="shrink-0 md:sticky md:top-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-void)]">
        <div className="max-w-7xl mx-auto px-1.5 sm:px-5 h-12 sm:h-14 flex items-stretch justify-between gap-1 sm:gap-2 min-w-0">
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
                  look: 1,
                  compare: false,
                },
                { scrollTop: true }
              )
            }
            className="flex items-center gap-1.5 sm:gap-2 pr-1.5 sm:pr-4 border-r border-[var(--border-grid)] shrink-0 text-left hover:bg-[var(--bg-panel)]"
          >
            <span className="w-2 h-2 sm:w-2.5 sm:h-2.5 bg-[var(--signal-primary)] border border-[#090A0D] shrink-0" />
            <span className="font-display text-base sm:text-2xl font-bold tracking-[0.05em] sm:tracking-[0.06em] text-[var(--ink-primary)] leading-none">
              HEIMDALL
            </span>
            <span className="hidden lg:inline text-[10px] text-[var(--ink-muted)] tracking-[0.08em]">
              // OS
            </span>
          </button>

          {/* Desktop 5-Cell Spec Navigation */}
          <nav className="hidden md:flex items-stretch gap-[1px] bg-[var(--border-grid)] border-x border-[var(--border-grid)] shrink-0 my-1.5">
            {navTabs.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
                  className={`px-3 lg:px-4 text-[11px] font-semibold uppercase tracking-[0.08em] flex items-center gap-1.5 whitespace-nowrap focus:outline-none ${
                    active
                      ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                      : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
                  }`}
                >
                  <span className="opacity-65">[{item.code}]</span>
                  <span>{item.label}</span>
                  {item.badge > 0 && (
                    <span
                      className={`px-1 text-[10px] font-bold ${
                        active
                          ? "bg-[#090A0D] text-[#C8FF00]"
                          : "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border border-[#090A0D]"
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right Utility Cells: Weather · Scope · Theme · Config */}
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {tab === "today" && (
              <button
                type="button"
                onClick={() => setWeatherOpen((v) => !v)}
                aria-expanded={weatherOpen}
                title={`Toggle ${cityShort} 3-slice commute weather & calibration`}
                className={`min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] flex items-center gap-0.5 sm:gap-1 whitespace-nowrap ${
                  weatherOpen
                    ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[#090A0D]"
                    : todayWeather.commuteRainRisk
                      ? "bg-[var(--signal-cyan-tint)] border-[var(--signal-cyan)] text-[var(--signal-cyan)]"
                      : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[#090A0D]"
                }`}
              >
                <span>{Math.round(todayWeather.effectiveTempC)}°</span>
                <span className="hidden sm:inline">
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
                className={`min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] flex items-center gap-1 ${
                  filtersOpen
                    ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[#090A0D]"
                    : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[#090A0D]"
                }`}
              >
                <span>SCOPE</span>
                {(config.features.wishlistPreview || !config.features.includeIncomingOrders) && (
                  <span className="w-1.5 h-1.5 bg-[var(--signal-orange)] inline-block" />
                )}
              </button>

              {filtersOpen && (
                <div className="fixed inset-x-2 top-[52px] w-auto sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-80 border border-[var(--border-strong)] bg-[var(--bg-panel)] z-50">
                  <div className="cap-strip">
                    <span>SYS.SCOPE // INVENTORY</span>
                    <span>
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
                      className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold uppercase text-[var(--ink-primary)]">
                          [01] INCOMING ORDERS
                        </div>
                        <div className="text-[10px] text-[var(--ink-secondary)]">
                          Include incoming wardrobe orders in recommendations
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[10px] font-bold shrink-0 ${
                          config.features.includeIncomingOrders
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                            : "bg-[var(--bg-void)] text-[var(--ink-muted)] border border-[var(--border-grid)]"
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
                      className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold uppercase text-[var(--ink-primary)]">
                          [02] WISHLIST TROUSERS
                        </div>
                        <div className="text-[10px] text-[var(--ink-secondary)]">
                          Preview straight mid-grey flannels &amp; stone chinos
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 text-[10px] font-bold shrink-0 ${
                          config.features.wishlistPreview
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                            : "bg-[var(--bg-void)] text-[var(--ink-muted)] border border-[var(--border-grid)]"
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
                      className="swiss-cell swiss-cell--light p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--signal-primary)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-bold uppercase text-[var(--ink-on-light)]">
                          [03] 30S TASTE CALIBRATOR ({CALIBRATION_LANE_META[resolveStyleLane(mode)].shortLabel})
                        </div>
                        <div className="text-[10px] text-[var(--ink-muted-light)]">
                          Swipe {CALIBRATION_LANE_META[resolveStyleLane(mode)].label} looks
                        </div>
                      </div>
                      <span className="px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] text-[10px] font-bold shrink-0">
                        RUN -&gt;
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Theme Surface Switch (Obsidian Dark <-> Clinical Polymer Light) */}
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle dark and light theme"
              title={
                theme === "light"
                  ? "Switch to Obsidian Dark Mode"
                  : "Switch to Clinical Polymer Light Mode"
              }
              className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[#090A0D] text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] whitespace-nowrap"
            >
              <span className="sm:hidden">{theme === "light" ? "[DRK]" : "[LGT]"}</span>
              <span className="hidden sm:inline">{theme === "light" ? "[DARK]" : "[LIGHT]"}</span>
            </button>

            {/* Tenant Badge & Admin Governance Link */}
            {state?.currentUser && (
              <span
                title={`Signed in as ${state.currentUser.displayName} (@${state.currentUser.slug})`}
                className="hidden lg:inline-flex items-center min-h-[30px] sm:min-h-[32px] px-2 py-1 border border-[var(--border-grid)] bg-[var(--bg-void)] text-[10px] font-semibold uppercase tracking-[0.04em] text-[var(--ink-secondary)] whitespace-nowrap"
              >
                {state.currentUser.displayName}
              </span>
            )}
            {state?.currentUser?.role === "admin" && state.currentUser.slug !== "__legacy__" && (
              <Link
                href="/admin"
                aria-label="Admin Console"
                title="Admin Governance, Users & Invites"
                className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--signal-primary-ink)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[#090A0D] text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] whitespace-nowrap inline-flex items-center"
              >
                [ADM]
              </Link>
            )}

            {/* Settings Trigger Cell */}
            <button
              type="button"
              onClick={() => navigate({ tab: "config" }, { scrollTop: true })}
              aria-label="Settings & config.json"
              title="Settings, Image Gateway & config.json"
              className={`min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] whitespace-nowrap ${
                tab === "config"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[#090A0D]"
                  : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[#090A0D]"
              }`}
            >
              [CFG]
            </button>

            {state?.currentUser && state.currentUser.slug !== "__legacy__" && (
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
                className="min-h-[30px] sm:min-h-[32px] px-1.5 sm:px-2.5 py-1 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-crimson)] hover:text-white hover:border-[#090A0D] text-[10px] sm:text-[11px] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] whitespace-nowrap"
              >
                [OUT]
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Telemetry Workspace */}
      <main
        ref={mainRef}
        className="flex-1 overflow-y-auto overscroll-y-contain md:flex-none md:overflow-visible w-full min-w-0 max-w-7xl mx-auto px-2 sm:px-5 pt-3 sm:pt-5 pb-6 space-y-3 sm:space-y-4"
      >
        {tab === "today" && (
          <>
            {/* Today Occasion & View Control Matrix */}
            <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] min-w-0 max-w-full">
              <div className="flex flex-col xl:flex-row xl:items-stretch justify-between divide-y xl:divide-y-0 xl:divide-x divide-[var(--border-grid)] min-w-0">
                {/* 5-Mode Selector Strip */}
                <section className="min-w-0 flex-1 flex items-stretch overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)]">
                  {DAY_MODES.map((m) => {
                    const active = mode === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => navigate({ mode: m.id, vibe: "all", look: 1 })}
                        title={m.sub}
                        className={`px-2.5 xl:px-2.5 py-2 text-[11px] font-semibold uppercase tracking-[0.04em] shrink-0 whitespace-nowrap ${
                          active
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                            : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
                        }`}
                      >
                        <span className="lg:hidden">[{m.code}] {m.shortLabel}</span>
                        <span className="hidden lg:inline">[{m.code}] {m.label}</span>
                      </button>
                    );
                  })}
                </section>

                {/* View Mode + Archive Trigger */}
                <div className="flex flex-wrap items-center justify-between sm:justify-end gap-1.5 p-1.5 bg-[var(--bg-void)] min-w-0 shrink-0">
                  <div className="flex items-center gap-1.5">
                    {revalidating && (
                      <span className="px-2 py-1 text-[10px] font-bold uppercase bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)]">
                        [SCORING...]
                      </span>
                    )}

                    <div className="inline-flex border border-[var(--border-strong)] bg-[var(--bg-panel)]">
                      <button
                        type="button"
                        onClick={() => navigate({ view: "top5" })}
                        className={`px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                          todayView === "top5"
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                            : "text-[var(--ink-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        TOP 5
                      </button>
                      <button
                        type="button"
                        onClick={() => navigate({ view: "deck", look: 1 }, { scrollTop: true })}
                        className={`px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] border-l border-[var(--border-strong)] whitespace-nowrap ${
                          todayView === "deck"
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                            : "text-[var(--ink-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        CYCLE [{todayOutfits.length}]
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => navigate({ archivedOpen: !route.archivedOpen })}
                    title="Track and restore archived combinations"
                    className={`px-2.5 py-1 border text-[11px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                      route.archivedOpen
                        ? "bg-[var(--signal-crimson)] text-[var(--ink-on-crimson)] border-[var(--signal-crimson)]"
                        : archivedCombinations.length > 0
                          ? "bg-[var(--bg-panel)] border-[var(--signal-crimson)] text-[var(--signal-crimson)] hover:bg-[var(--signal-crimson)] hover:text-[var(--ink-on-crimson)]"
                          : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--signal-primary-ink)]"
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
                  <div className="w-2 pattern-hazard shrink-0" />
                  <div className="py-2 pr-2 min-w-0">
                    <div className="text-[11px] font-bold uppercase tracking-[0.06em] text-[var(--signal-primary-ink)] truncate">
                      CAL.INIT // 30S TASTE CALIBRATOR · {CALIBRATION_LANE_META[resolveStyleLane(mode)].label}
                    </div>
                    <div className="text-[10px] text-[var(--ink-secondary)] truncate">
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
                    className="action-cell action-cell--volt whitespace-nowrap"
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
                    className="px-2 py-1.5 border border-[var(--border-strong)] text-[10px] text-[var(--ink-secondary)] hover:bg-[var(--signal-crimson)] hover:text-[var(--ink-on-crimson)]"
                  >
                    [X]
                  </button>
                </div>
              </div>
            )}

            {/* Collapsible 3-Slice Commute Weather & Thermal Telemetry Matrix */}
            {weatherOpen && (
              <section className="border border-[var(--border-grid)] bg-[var(--bg-panel)] overflow-hidden">
                <div className="cap-strip cap-strip--cyan">
                  <span>
                    WX.TELEMETRY // {config.location.city} · 3-SLICE COMMUTE
                  </span>
                  <button
                    type="button"
                    onClick={() => setWeatherOpen(false)}
                    className="font-bold hover:underline"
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
                        <div className="text-[10px] text-[var(--ink-muted)] uppercase">
                          [0{sIdx + 1}] {sl.label}
                        </div>
                        <div className="text-xs font-semibold text-[var(--ink-primary)] mt-1 truncate">
                          {sl.summary}
                        </div>
                      </div>
                      <div className="text-right font-display text-lg font-bold text-[var(--signal-primary-ink)] whitespace-nowrap shrink-0">
                        {sl.feelsLikeC}°C
                      </div>
                    </div>
                  ))}

                  <div className="swiss-cell swiss-cell--panel p-3 flex flex-col justify-between gap-2 min-w-0 overflow-hidden">
                    <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--ink-secondary)] uppercase">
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
                          className="text-[var(--signal-primary-ink)] hover:underline whitespace-nowrap font-bold"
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
                        className={`shrink-0 px-2 py-1 text-[10px] font-bold uppercase border whitespace-nowrap ${
                          todayWeather.commuteRainRisk
                            ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[var(--signal-cyan)]"
                            : "bg-[var(--bg-void)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--signal-primary-ink)]"
                        }`}
                      >
                        {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="p-3 border-t border-[var(--border-grid)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] bg-[var(--bg-void)]">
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
                    <span className="text-[10px] text-[var(--ink-muted)] uppercase mr-1">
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
                        className="action-cell px-2 py-1 text-[10px]"
                      >
                        {lbl}
                      </button>
                    ))}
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
              <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] p-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ink-primary)]">
                  <span className="font-bold uppercase text-[var(--signal-primary-ink)]">PINNED:</span>
                  {lockedIds.map((id) => (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-[var(--bg-void)] border border-[var(--signal-primary-ink)] text-[var(--ink-primary)]"
                    >
                      <span className="truncate max-w-[200px] sm:max-w-none">
                        {byId.get(id)?.name || id}
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleLock(id)}
                        className="text-[var(--signal-primary-ink)] hover:text-[var(--signal-crimson)] font-bold"
                      >
                        [X]
                      </button>
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => navigate({ locked: [], look: 1 })}
                  className="text-[11px] text-[var(--signal-primary-ink)] hover:underline font-bold uppercase"
                >
                  CLEAR PIN
                </button>
              </div>
            )}

            {todayView === "deck" ? (
              <section className={revalidating ? "opacity-80" : "opacity-100"}>
                <LookDeckCycler
                  mode={mode}
                  modeLabel={activeModeMeta.label}
                  outfits={todayOutfits}
                  lockedIds={lockedIds}
                  studioCutoutDefault={config.features.studioCutoutView}
                  liveGenEnabled={config.features.liveLookbookGeneration}
                  canDirectRender={canDirectRender}
                  lookIndex={Math.max(0, route.look - 1)}
                  subVibe={route.vibe}
                  lookbookOnly={route.photosOnly}
                  showCompare={route.compare}
                  bakeQueueHashes={bakeQueueHashes}
                  activeBakingHashes={activeBakingHashes}
                  onDeckRouteChange={(patch, opts) => navigate(patch, opts)}
                  onExitToTopFive={() => navigate({ view: "top5" })}
                  onToggleLock={toggleLock}
                  onWearOutfit={handleWearOutfit}
                  onFeedback={handleFeedback}
                  onArchiveOutfit={handleArchiveOutfit}
                  onGenerateLiveLookbook={handleGenerateLiveLookbook}
                  onDirectRender={handleGenerateLiveLookbook}
                  onQueueForBake={handleQueueForBake}
                />
              </section>
            ) : (
              <section className={`space-y-4 sm:space-y-5 ${revalidating ? "opacity-80" : "opacity-100"}`}>
                {todayOutfits.length === 0 ? (
                  <div className="swiss-cell reg-mark text-center space-y-3 border border-[var(--border-grid)]">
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
                      <p className="text-[11px] text-[var(--signal-orange)]">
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
                          onClick={() => navigate({ mode: "casual_weekend", locked: [], look: 1 })}
                          className="action-cell action-cell--volt"
                        >
                          SWITCH TO CASUAL WEEKEND -&gt;
                        </button>
                      )}
                      {lockedIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => navigate({ locked: [], look: 1 })}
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
                      const slideCount = Math.min(5, todayOutfits.length);
                      const maxSlide = Math.max(0, slideCount - 1);
                      const activeSlide = Math.min(mobileSlideIdx, maxSlide);
                      const scrollToSlide = (i: number) => {
                        const clamped = Math.max(0, Math.min(maxSlide, i));
                        setMobileSlideIdx(clamped);
                        const child = carouselRef.current?.children[clamped] as HTMLElement | undefined;
                        if (carouselRef.current && child) {
                          carouselRef.current.scrollTo({ left: child.offsetLeft, behavior: "smooth" });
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
                                  {todayOutfits.slice(0, 5).map((o, i) => (
                                    <button
                                      key={o.signatureHash}
                                      type="button"
                                      aria-label={`Show look ${i + 1}`}
                                      onClick={() => scrollToSlide(i)}
                                      className={`h-2 ${
                                        i === activeSlide
                                          ? "w-5 bg-[var(--signal-primary)]"
                                          : "w-2 bg-[var(--border-strong)]"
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
                                    className="w-7 h-7 border border-[var(--border-strong)] bg-[var(--bg-void)] text-[var(--ink-primary)] disabled:opacity-35 text-xs font-bold"
                                  >
                                    &lt;
                                  </button>
                                  <button
                                    type="button"
                                    aria-label="Next look"
                                    disabled={activeSlide >= maxSlide}
                                    onClick={() => scrollToSlide(activeSlide + 1)}
                                    className="w-7 h-7 border border-[var(--border-strong)] bg-[var(--bg-void)] text-[var(--ink-primary)] disabled:opacity-35 text-xs font-bold"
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
                              if (idx !== activeSlide) {
                                setMobileSlideIdx(idx);
                              }
                            }}
                            className="flex overflow-x-auto snap-x snap-mandatory gap-4 no-scrollbar"
                          >
                            {todayOutfits.slice(0, 5).map((outfit, idx) => (
                              <div key={outfit.signatureHash} className="w-full shrink-0 snap-center">
                                <OutfitCard
                                  rank={idx + 1}
                                  outfit={outfit}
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
                          onClick={() => navigate({ view: "deck", look: 1 }, { scrollTop: true })}
                          className="swiss-cell action-cell action-cell--volt justify-center px-6 py-4 text-xs"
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
                  look: 1,
                },
                { scrollTop: true }
              );
              notify(
                `Pinned ${target?.name || "piece"} — showing best full-body lookbooks around it!`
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
              clientCacheRef.current.clear();
              notify("Wardrobe updated!");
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
            canDirectRender={canDirectRender}
            laundryPendingCount={laundryPendingCount}
            antigravityBridge={antigravityBridge}
            antigravityJobs={antigravityJobs}
            activeBakingHashes={activeBakingHashes}
            onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
            onLookbooksGenerated={async () => {
              mutationEpochRef.current += 1;
              clientCacheRef.current.clear();
              notify("New 9:16 triptych lookbooks saved to MediaStore!");
              await fetchFullState();
            }}
            onRetagCompleted={async () => {
              mutationEpochRef.current += 1;
              clientCacheRef.current.clear();
              await fetchFullState();
            }}
            onResetTasteCalibration={handleResetTasteCalibration}
            onRestoreArchived={handleRestoreArchived}
            onRestoreAllArchived={handleRestoreAllArchived}
            onUpdateArchivedReason={handleUpdateArchivedReason}
            onRemoveBakeQueueItem={async (signatureHash, clearAll) => {
              await postAction(
                { action: "remove_bake_queue_item", signatureHash, clearAll },
                clearAll ? "Cleared Antigravity Bake Queue" : "Removed item from Bake Queue",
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
            onFlushBakeQueueToAntigravity={handleFlushBakeQueueToAntigravity}
            onBrowseDeckCutouts={() =>
              navigate({ tab: "today", view: "deck", photosOnly: false, look: 1 }, { scrollTop: true })
            }
            onOpenLaundryHub={() => navigate({ tab: "laundry" }, { scrollTop: true })}
            onOpenGatewayConfig={() => navigate({ tab: "config" }, { scrollTop: true })}
          />
        )}

        {tab === "config" && (
          <ControlPlaneView
            currentUser={state.currentUser}
            instancePolicy={state.instancePolicy}
            profileRefUrl={state.profileRefUrl}
            onProfilePhotoChanged={fetchFullState}
            config={config}
            theme={theme}
            onToggleTheme={toggleTheme}
            hasGeminiKey={state.hasGeminiKey}
            todayLiveRendersCount={state.todayLiveRendersCount || 0}
            bakeQueue={state.bakeQueue || []}
            archivedCombinations={archivedCombinations}
            garmentsById={byId}
            studioCutoutDefault={config.features.studioCutoutView}
            lookbooksCount={state.lookbooksCount}
            garmentsCount={garments.length}
            antigravityBridge={antigravityBridge}
            activeBakingHashes={activeBakingHashes}
            formalityAudit={state.formalityAudit}
            calibrationOverview={state.calibrationOverview}
            onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
            onResetTasteCalibration={handleResetTasteCalibration}
            onOpenQueuesHub={(qv) => navigate({ tab: "queues", queueView: qv }, { scrollTop: true })}
            onFlushBakeQueueToAntigravity={handleFlushBakeQueueToAntigravity}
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
            onSaveApiKey={async (apiKey, keyType, scope) => {
              const targetLabel =
                scope === "system" ? "./data/system/secrets.local.json" : "personal BYOK secrets";
              await postAction(
                { action: "save_api_key", apiKey, keyType, scope },
                keyType === "cli_proxy"
                  ? `Saved CLIProxyAPI key to ${targetLabel}`
                  : `Saved Gemini API key to ${targetLabel}`
              );
            }}
            onProbeGateway={async (override) => {
              const res = await fetch("/api/actions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "probe_image_gateway", override }),
              });
              return res.json();
            }}
            onRemoveBakeQueueItem={async (signatureHash, clearAll) => {
              await postAction(
                { action: "remove_bake_queue_item", signatureHash, clearAll },
                clearAll ? "Cleared Antigravity Bake Queue" : "Removed item from Bake Queue",
                (prev) => ({
                  ...prev,
                  bakeQueue: clearAll
                    ? []
                    : prev.bakeQueue.filter((q) => q.signatureHash !== signatureHash),
                })
              );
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
              className={`relative min-h-[44px] py-1 flex flex-col items-center justify-center gap-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] ${
                active
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] font-bold"
                  : "bg-[var(--bg-void)] text-[var(--ink-secondary)]"
              }`}
            >
              <span className="opacity-70">[{item.code}]</span>
              <span className="whitespace-nowrap">{item.label}</span>
              {item.badge > 0 && (
                <span
                  className={`absolute top-0.5 right-0.5 px-1 text-[8px] font-bold leading-tight ${
                    active
                      ? "bg-[#090A0D] text-[#C8FF00]"
                      : "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border border-[#090A0D]"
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
          clientCacheRef.current.clear();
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
          notify(`Taste calibrated: ${res.archetype}`);
        }}
      />
    </div>
  );
}

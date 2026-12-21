"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CompletionTone } from "@/components/ui/HeimdallLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useAtelierRouter } from "@/hooks/useAtelierRouter";
import { useCompletionTickets } from "@/hooks/useCompletionTickets";
import { useHeimdallTheme } from "@/hooks/useHeimdallTheme";
import { useJobsPoller } from "@/hooks/useJobsPoller";
import { useTodayActions } from "@/hooks/useTodayActions";
import { useWorkspaceData } from "@/hooks/useWorkspaceData";
import type { AppStatePayload, NotifyOptions } from "@/hooks/today-types";
import { describeJobTransitionNotice } from "@/shared/job-status";
import {
  formatRenderCompletionAction,
  getRenderCompletionSummary,
} from "@/shared/render-completion";
import {
  shouldAutoRelaxToCasualWeekend,
  shouldResolveEmptyTodayFallback,
  type ClosetSummary,
} from "@/shared/workspace-read-model";
import type {
  CalibrationLaneId,
  DirectImgenMode,
  PublicJobSummary,
  ScoredOutfit,
} from "@/types";

/**
 * @module hooks/useWorkspaceOrchestrator
 *
 * OWNS:
 *   Shared client workspace controller coordinating URL routing, staged
 *   `/api/state` boot/head/board/week/full loading, completion tickets,
 *   background job polling, optimistic `postAction`, and `WorkspacePanelContext`
 *   assembly for both `DesktopWorkspace` and `MobileWorkspace`.
 *
 * COLLABORATORS:
 *   - Upstream: `useAtelierRouter`, `useWorkspaceData`, `useJobsPoller`, `useTodayActions`, `useHeimdallTheme`, `useCompletionTickets`
 *   - Siblings: consumed by `src/app/page.tsx` and passed down into `DesktopWorkspace` / `MobileWorkspace`
 *
 * INVARIANTS & TRAPS:
 *   - `awaitingConfigDefault` prevents a 1-frame Top-5 flash when `deckCyclerDefault` switches the initial route to Deck.
 *   - `handlePolledJobTransition` must route `refund_pending` transitions solely to the refund notice without duplicating terminal messages.
 *   - `perfMarksRef` emits HD-041 `performance.mark("heimdall:*")` hooks consumed by `scripts/verify/first-paint.mjs`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Flash of Top-5 before Deck opens -> `awaitingConfigDefault` / config defaults effect
 *   - Empty `office_smart` fails to fall back to `casual_weekend` -> `shouldResolveEmptyTodayFallback` / `shouldAutoRelaxToCasualWeekend` effects
 *   - Missing `?rendered=<jobId>` ticket or stale flush progress bar -> `handlePolledJobTransition()` / flush polling effect
 *
 * STAGED BOOT & FALLBACK WATERFALL (HD-041):
 *   mount ─► routeReady (URL parsed)
 *              │
 *              ▼
 *        /api/state?slice=boot + ?slice=today (head=5)
 *              ├── !state ──► <WorkspaceBootFrame /> (Gate 1 SSR shell)
 *              ├── boot && !explicitView && deckCyclerDefault
 *              │     └── awaitingConfigDefault=true (hold Top-5 skeleton)
 *              │           └── configDefaultsAppliedRef ──► navigate(deck)
 *              ├── headReady && office_smart empty && !explicitMode
 *              │     └── ensureWeek() ──► weekReady && casual outfits?
 *              │           └── autoRelaxedCasualRef ──► navigate(casual_weekend)
 *              ├── tab="today" && (archivedOpen || filtersOpen)
 *              │     └── retryFull() (loads garments + archive queue)
 *              └── jobsPoller transition ──► pushTicket({ action: ?rendered=<jobId> })
 */

export function useWorkspaceOrchestrator(opts?: { isMobile?: boolean }) {
  const { route, routeRef, navigate, applyConfigDefaults, routeReady, explicitFlagsRef } =
    useAtelierRouter();
  const { tab, mode, view: todayView, locked: lockedIds } = route;
  const [tempOverride, setTempOverride] = useState<string>("");
  const [rainOverride, setRainOverride] = useState<"" | "true" | "false">("");

  const [flushingProgress, setFlushingProgress] = useState<{
    done: number;
    total: number;
    activeHash?: string;
  } | null>(null);
  const [activeFlushJobId, setActiveFlushJobId] = useState<string | null>(null);
  const flushLastRenderedRef = useRef<number>(0);
  const flushStartedAtRef = useRef<number>(0);
  const [calibratorState, setCalibratorState] = useState<{
    open: boolean;
    initialLane?: CalibrationLaneId;
  }>({ open: false });

  const { theme, toggleTheme } = useHeimdallTheme();
  const { tickets, dismissTicket, pushTicket } = useCompletionTickets({
    idPrefix: "tkt",
    defaultCategory: "SYS",
  });

  const notify = useCallback(
    (msg: string, opts?: NotifyOptions) => {
      pushTicket({ ...(opts || {}), message: msg });
    },
    [pushTicket]
  );

  const workspace = useWorkspaceData({
    routeReady,
    tab,
    mode,
    lockedIds,
    tempOverride,
    rainOverride,
    todayView,
    outfit: route.outfit,
    isMobile: Boolean(opts?.isMobile),
    notify,
    onUnauthorized: () => {
      if (typeof window !== "undefined") window.location.assign("/login");
    },
  });
  const state = workspace.state;
  const todayOutfits = state?.todayOutfits ?? workspace.todayOutfits;
  const todayWeather = state?.todayWeather ?? workspace.todayWeather;
  const todayOutfitsTotal = state?.todayOutfitsTotal ?? workspace.todayOutfitsTotal;
  const revalidating = workspace.busy;

  const [weatherOpen, setWeatherOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const lockSignature = lockedIds.join(",");

  const pendingDesktopScrollRef = useRef<{
    hash: string;
    prevIdx: number;
    baselineOutfits: ScoredOutfit[] | null;
  } | null>(null);

  // HD-041 config defaults: apply once boot config arrives. Deep links wait
  // for the linked outfit resolution so lookbook-only defaults preserve their
  // old "only when the linked look has a lookbook" rule.
  const configDefaultsAppliedRef = useRef(false);
  useEffect(() => {
    if (!workspace.boot || configDefaultsAppliedRef.current) return;
    if (route.outfit && !workspace.boardReady && !workspace.boardError) return;
    const linkedOutfit = route.outfit
      ? todayOutfits.find((o) => o.signatureHash === route.outfit) ||
        (workspace.focusedOutfit?.signatureHash === route.outfit
          ? workspace.focusedOutfit.outfit
          : null)
      : null;
    configDefaultsAppliedRef.current = true;
    applyConfigDefaults({
      defaultView: workspace.boot.config.features.deckCyclerDefault ? "deck" : "top5",
      defaultPhotosOnly:
        Boolean(workspace.boot.config.features.lookbookOnlyInDeck) &&
        (!linkedOutfit || Boolean(linkedOutfit.lookbookImage)),
    });
  }, [
    workspace.boot,
    workspace.boardReady,
    workspace.boardError,
    workspace.focusedOutfit,
    route.outfit,
    todayOutfits,
    applyConfigDefaults,
  ]);

  const hasExplicitMode = useCallback(() => {
    if (typeof window === "undefined") return false;
    return new URLSearchParams(window.location.search).has("mode");
  }, []);
  const closetSummary: ClosetSummary | null = state?.closetSummary ?? workspace.closetSummary ?? null;
  const garmentsCountForFallback = closetSummary?.garmentsCount ?? (state?.garments.length ?? 0);
  const autoRelaxedCasualRef = useRef(false);
  useEffect(() => {
    if (!workspace.headReady) return;
    if (
      !shouldResolveEmptyTodayFallback({
        headReady: workspace.headReady,
        todayOutfitsCount: todayOutfits.length,
        mode,
        lockedCount: lockedIds.length,
        outfit: route.outfit,
        hasExplicitMode: hasExplicitMode(),
        garmentsCount: garmentsCountForFallback,
        weekLoaded: workspace.weekReady,
        alreadyRelaxed: autoRelaxedCasualRef.current,
      })
    )
      return;
    workspace.ensureWeek();
  }, [
    workspace.headReady,
    workspace.weekReady,
    workspace.ensureWeek,
    todayOutfits.length,
    mode,
    lockedIds.length,
    route.outfit,
    garmentsCountForFallback,
    hasExplicitMode,
  ]);

  useEffect(() => {
    if (
      !shouldAutoRelaxToCasualWeekend({
        weekReady: workspace.weekReady,
        weekPlan: workspace.week?.weekPlan ?? [],
        mode,
        lockedCount: lockedIds.length,
        outfit: route.outfit,
        hasExplicitMode: hasExplicitMode(),
        alreadyRelaxed: autoRelaxedCasualRef.current,
      })
    )
      return;
    autoRelaxedCasualRef.current = true;
    navigate({ mode: "casual_weekend" }, { replace: true });
  }, [
    workspace.weekReady,
    workspace.week,
    mode,
    lockedIds.length,
    route.outfit,
    navigate,
    hasExplicitMode,
  ]);

  useEffect(() => {
    if (!state) return;
    if (tab !== "today") return;
    if (!route.archivedOpen && !filtersOpen) return;
    if (workspace.fullReady || workspace.fullStatus !== "idle") return;
    workspace.retryFull();
  }, [
    state,
    tab,
    route.archivedOpen,
    filtersOpen,
    workspace.fullReady,
    workspace.fullStatus,
    workspace.retryFull,
  ]);

  // HD-041 first-paint marks (opt-in harness reads these via Performance API).
  const perfMarksRef = useRef({ head: false, board: false, week: false, full: false, shell: false });
  useEffect(() => {
    if (typeof performance === "undefined") return;
    const mark = (name: string) => {
      try {
        performance.mark(name);
      } catch {
        // ignore unsupported Performance.mark
      }
    };
    if (!perfMarksRef.current.shell) {
      perfMarksRef.current.shell = true;
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => mark("heimdall:shell-painted"));
      }
    }
    if (workspace.headReady && !perfMarksRef.current.head) {
      perfMarksRef.current.head = true;
      mark("heimdall:today-head-ready");
    }
    if (workspace.boardReady && !perfMarksRef.current.board) {
      perfMarksRef.current.board = true;
      mark("heimdall:today-board-ready");
    }
    if (workspace.weekReady && !perfMarksRef.current.week) {
      perfMarksRef.current.week = true;
      mark("heimdall:week-ready");
    }
    if (workspace.fullReady && !perfMarksRef.current.full) {
      perfMarksRef.current.full = true;
      mark("heimdall:full-ready");
    }
  }, [workspace.headReady, workspace.boardReady, workspace.weekReady, workspace.fullReady]);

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
    workspace.invalidate();
    if (optimisticUpdater) {
      workspace.applyOptimistic(optimisticUpdater);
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
      const effectiveTraceId = String(
        data?.traceId || res.headers.get("X-Heimdall-Trace-Id") || clientTraceId
      );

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

      if (!res.ok || data?.ok === false) {
        workspace.invalidate();
      } else {
        await workspace.refreshForMutation(
          String(payload.action || ""),
          data && typeof data === "object" ? (data as Record<string, unknown>) : undefined
        );
      }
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

  const isAdminUser = state?.currentUser?.role === "admin";
  const lastAgDoneRef = useRef<Map<string, number>>(new Map());

  const handlePolledJobTransition = useCallback(
    (job: PublicJobSummary, prevPhase: string) => {
      // Delayed credit settlement: terminal outcome was already reported; surface refund only.
      if (prevPhase === "refund_pending") {
        const notice = describeJobTransitionNotice(job, prevPhase);
        if (notice) {
          notify(notice.message, { tone: notice.tone, category: notice.category });
          void workspace.refreshActive();
        }
        return;
      }

      const refundSuffix =
        job.refundState === "done" && job.refundOutcome === "refunded"
          ? " (1 credit refunded)"
          : "";

      if (job.type === "bake_queue.flush") {
        setActiveFlushJobId((cur) => (cur === job.id ? null : cur));
        setFlushingProgress(null);
        void workspace.refreshActive();

        const resObj = (job.result || {}) as {
          requestedCount?: number;
          renderedCount?: number;
          failedCount?: number;
          stoppedReason?: string;
          failed?: Array<{ reason?: string }>;
        };
        const renderedCount = Number(resObj.renderedCount || 0);
        const failedCount = Number(resObj.failedCount || 0);
        const requestedTotal = Math.max(1, Number(resObj.requestedCount || job.progressTotal || 1));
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
        const actionLabel = formatRenderCompletionAction(renderedCount);

        if (job.status === "completed" && renderedCount > 0 && failedCount === 0) {
          notify(`Rendered ${renderedCount}/${requestedTotal} queued looks via Gateway!`, {
            tone: "done",
            category: "BAKE",
            durationMs: flushElapsed,
            ...(actionLabel ? { actionLabel, onAction: () => navigate({ renderedJob: job.id }) } : {}),
          });
        } else if (renderedCount > 0) {
          notify(
            `Rendered ${renderedCount}/${requestedTotal} looks (${lastError || "remaining stayed queued"})${refundSuffix}`,
            {
              tone: "queued",
              category: "BAKE",
              durationMs: flushElapsed,
              ...(actionLabel ? { actionLabel, onAction: () => navigate({ renderedJob: job.id }) } : {}),
            }
          );
        } else if (job.status === "cancelled") {
          notify(`Bake queue flush cancelled.${refundSuffix}`, {
            tone: "queued",
            category: "BAKE",
            durationMs: flushElapsed,
          });
        } else {
          const canInspect = isAdminUser && Boolean(job.traceId);
          notify(`${lastError}${refundSuffix}`, {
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
        void workspace.refreshActive();
        const summary = getRenderCompletionSummary(job);
        const renderedCount = summary?.renderedCount ?? 0;
        const actionLabel = formatRenderCompletionAction(renderedCount);
        if (job.status === "completed") {
          notify(
            renderedCount > 1
              ? `${renderedCount} full-body lookbooks baked & ready!`
              : "New 1:1 full-body lookbook baked & ready!",
            {
              tone: "done",
              category: "LOOKBOOK",
              ...(actionLabel ? { actionLabel, onAction: () => navigate({ renderedJob: job.id }) } : {}),
            }
          );
        } else if (job.status === "failed" || job.status === "cancelled") {
          const canInspect = isAdminUser && Boolean(job.traceId);
          const inspectTrace = () =>
            window.location.assign(
              `/admin?tab=observability&trace=${encodeURIComponent(job.traceId)}`
            );
          notify(
            `${job.errorMessage || "Antigravity bake job failed."}${
              renderedCount > 0 ? ` (${renderedCount} rendered)` : ""
            }${refundSuffix}`,
            {
              tone: "fault",
              category: "BAKE",
              ...(actionLabel
                ? {
                    actionLabel,
                    onAction: () => navigate({ renderedJob: job.id }),
                    ...(canInspect
                      ? { secondaryLabel: "Inspect Trace", onSecondary: inspectTrace }
                      : {}),
                  }
                : {
                    actionLabel: canInspect ? "Inspect Trace" : undefined,
                    onAction: canInspect ? inspectTrace : undefined,
                  }),
            }
          );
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
        void workspace.refreshActive();
      }

      if (job.type === "triptych.run") {
        const summary = getRenderCompletionSummary(job);
        const renderedCount = summary?.renderedCount ?? 0;
        const actionLabel = formatRenderCompletionAction(renderedCount);
        const action = actionLabel
          ? { actionLabel, onAction: () => navigate({ renderedJob: job.id }) }
          : {};
        if (job.status === "completed") {
          notify(
            renderedCount > 0
              ? `Baked ${renderedCount} full-body 9:16 lookbook${
                  renderedCount === 1 ? "" : "s"
                } via triptych!`
              : "Triptych job completed.",
            { tone: "done", category: "LOOKBOOK", ...action }
          );
        } else if (job.status === "paused") {
          notify(
            `Triptych paused after ${renderedCount} lookbook${
              renderedCount === 1 ? "" : "s"
            } — ${job.errorMessage || "render quota reached"}`,
            { tone: "queued", category: "LOOKBOOK", ...action }
          );
        }
      }

      const notice = describeJobTransitionNotice(job, prevPhase);
      if (notice) {
        const summary = getRenderCompletionSummary(job);
        const actionLabel = summary ? formatRenderCompletionAction(summary.renderedCount) : null;
        notify(notice.message, {
          tone: notice.tone,
          category: notice.category,
          ...(actionLabel ? { actionLabel, onAction: () => navigate({ renderedJob: job.id }) } : {}),
        });
      }
    },
    [workspace.refreshActive, isAdminUser, navigate, notify]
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
        void workspace.refreshActive();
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
          void workspace.refreshActive();
        }
        lastAgDoneRef.current.set(j.id, j.progressDone);
      } else {
        lastAgDoneRef.current.delete(j.id);
      }
    }
  }, [activeFlushJobId, workspace.refreshActive, jobsPoller.jobs]);

  useEffect(() => {
    pendingDesktopScrollRef.current = null;
  }, [mode, lockSignature, tab, todayView]);

  const topFiveHashes = useMemo(
    () => todayOutfits.slice(0, 5).map((o) => o.signatureHash),
    [todayOutfits]
  );

  useEffect(() => {
    if (!workspace.headReady) return;
    const pending = pendingDesktopScrollRef.current;
    if (pending && todayOutfits !== pending.baselineOutfits) {
      pendingDesktopScrollRef.current = null;
      if (todayView === "top5" && typeof window !== "undefined" && window.innerWidth >= 768) {
        const newIdx = topFiveHashes.indexOf(pending.hash);
        if (newIdx >= 0 && newIdx !== pending.prevIdx) {
          document
            .getElementById(`pick-${newIdx + 1}`)
            ?.scrollIntoView({ behavior: "auto", block: "nearest" });
        }
      }
    }
  }, [workspace.headReady, todayOutfits, topFiveHashes, todayView]);

  const byId = useMemo(
    () => new Map((state?.garments || []).map((g) => [g.id, g])),
    [state?.garments]
  );

  const hamperCount = useMemo(
    () => (state?.garments || []).filter((g) => g.laundryState === "in_hamper").length,
    [state?.garments]
  );

  const isAdmin = state?.currentUser?.role === "admin";
  const adminDirectImgenMode: DirectImgenMode = isAdmin
    ? state?.adminDirectImgenMode || "auto"
    : "live_gateway";
  const liveGatewayReady = Boolean(state?.liveGatewayReady);
  const resolvedImgenEngine: "live_gateway" | "antigravity_direct" = !isAdmin
    ? "live_gateway"
    : adminDirectImgenMode === "live_gateway"
      ? "live_gateway"
      : adminDirectImgenMode === "antigravity_direct"
        ? "antigravity_direct"
        : liveGatewayReady
          ? "live_gateway"
          : "antigravity_direct";

  const todayActions = useTodayActions({
    byId,
    fetchFullState: workspace.fetchFullState,
    flushLastRenderedRef,
    flushStartedAtRef,
    isAdmin: Boolean(isAdmin),
    jobsPoller,
    navigate,
    notify,
    pendingDesktopScrollRef,
    postAction,
    resolvedImgenEngine,
    routeRef,
    setActiveFlushJobId,
    setFlushingProgress,
    setState: workspace.setState,
    state: (state ?? undefined) as AppStatePayload,
    tab,
    todayOutfits,
    todayView,
  });

  const config = state?.config;
  const garments = state?.garments ?? [];
  const weekPlan = state?.weekPlan ?? [];
  const antigravityBridge = state?.antigravityBridge ?? { connected: false };
  const bakeQueueHashes = (state?.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state?.activeBakingHashes || [];
  const archivedCombinations = state?.archivedCombinations || [];
  const retagQueueCount = state?.retagQueue?.items?.length || 0;
  const totalQueueCount =
    archivedCombinations.length + (state?.bakeQueue?.length || 0) + retagQueueCount;
  const canDirectRender = Boolean(
    config && (config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected))
  );

  const derivedMissingCoreSlots: string[] = [];
  if (config) {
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
    if (ownedFootwearCount === 0) derivedMissingCoreSlots.push("Footwear");
    if (ownedOnePieceCount === 0 && ownedBottomsCount === 0) {
      derivedMissingCoreSlots.push("Trousers / Skirt / One-Piece");
    }
    if (ownedOnePieceCount === 0 && ownedTopsCount === 0) {
      derivedMissingCoreSlots.push("Top / Knitwear");
    }
  }
  // Prefer the server-computed Today-head summary so empty states avoid awaiting full garments.
  const missingCoreSlots = workspace.closetSummary?.missingCoreSlots ?? derivedMissingCoreSlots;
  const garmentsCount = workspace.closetSummary?.garmentsCount ?? garments.length;
  const hasCasualFallbackOutfits =
    mode !== "casual_weekend" && weekPlan.some((d) => d.outfit !== null);
  const hasFallbackTaggedInCloset =
    workspace.closetSummary?.hasFallbackTaggedInCloset ??
    garments.some(
      (g) =>
        g.notes === "Cataloged via Heimdall enrichment pipeline" ||
        g.notes.startsWith("Fallback metadata")
    );

  // Hold the Top-5 skeleton while the config-default effect switches a deck-default workspace.
  const awaitingConfigDefault = Boolean(
    workspace.boot &&
      !configDefaultsAppliedRef.current &&
      !route.outfit &&
      !explicitFlagsRef.current.hasExplicitView &&
      workspace.boot.config.features.deckCyclerDefault &&
      todayView === "top5"
  );

  const toggleScopeFeature = (key: "includeIncomingOrders" | "wishlistPreview") => {
    if (!config) return;
    const nextVal = !config.features[key];
    const label = key === "includeIncomingOrders" ? "Incoming Orders" : "Wishlist Trousers Preview";
    void postAction(
      {
        action: "update_config",
        configPatch: { features: { ...config.features, [key]: nextVal } },
      },
      `${label} ${key === "includeIncomingOrders" ? (nextVal ? "enabled" : "hidden") : nextVal ? "ON" : "OFF"}`,
      (prev) => ({
        ...prev,
        config: {
          ...prev.config,
          features: { ...prev.config.features, [key]: nextVal },
        },
      })
    );
  };

  const handleSignOut = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      window.location.assign("/login");
    }
  };

  const panelContext: WorkspacePanelContext | null = state
    ? {
        state,
        route,
        mode,
        theme,
        toggleTheme,
        navigate,
        notify,
        postAction,
        workspace,
        actions: todayActions,
        setCalibratorState,
        flushingProgress,
      }
    : null;

  return {
    route,
    routeReady,
    navigate,
    theme,
    toggleTheme,
    tickets,
    dismissTicket,
    workspace,
    state,
    panelContext,
    todayOutfits,
    todayWeather,
    todayOutfitsTotal,
    revalidating,
    byId,
    hamperCount,
    totalQueueCount,
    retagQueueCount,
    archivedCombinations,
    bakeQueueHashes,
    activeBakingHashes,
    canDirectRender,
    missingCoreSlots,
    garmentsCount,
    hasCasualFallbackOutfits,
    hasFallbackTaggedInCloset,
    awaitingConfigDefault,
    tempOverride,
    setTempOverride,
    rainOverride,
    setRainOverride,
    weatherOpen,
    setWeatherOpen,
    filtersOpen,
    setFiltersOpen,
    calibratorState,
    setCalibratorState,
    flushingProgress,
    jobsPoller,
    toggleLock,
    toggleScopeFeature,
    handleSignOut,
  };
}

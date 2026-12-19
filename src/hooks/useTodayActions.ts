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
import { useCompletionTickets } from "@/hooks/useCompletionTickets";
import { useHeimdallTheme } from "@/hooks/useHeimdallTheme";
import { resolveMobileSlideIndex } from "@/shared/deck-selection";
import { extractRenderJobId, formatRenderCompletionAction } from "@/shared/render-completion";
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

import type { UseJobsPollerResult } from "@/hooks/useJobsPoller";
import type { AtelierRouteState, TodayViewMode } from "@/shared/url-router";
import type { AppStatePayload, NotifyOptions } from "@/hooks/today-types";

export function useTodayActions(props: { byId: Map<string, Garment>; fetchFullState: (opts?: { m?: DayMode; locks?: string[]; temp?: string; rain?: string; outfit?: string | null; }) => Promise<void>; flushLastRenderedRef: React.RefObject<number>; flushStartedAtRef: React.RefObject<number>; isAdmin: boolean; jobsPoller: UseJobsPollerResult; navigate: (patchOrUpdater: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState), opts?: { replace?: boolean; scrollTop?: boolean; }) => void; notify: (msg: string, opts?: NotifyOptions) => void; pendingDesktopScrollRef: React.RefObject<{ hash: string; prevIdx: number; baselineOutfits: ScoredOutfit[] | null; } | null>; postAction: (payload: Record<string, unknown>, successMsg?: string, optimisticUpdater?: (prev: AppStatePayload) => AppStatePayload, meta?: { category?: string; tone?: CompletionTone; handleErrorLocally?: boolean; }) => Promise<any>; resolvedImgenEngine: "live_gateway" | "antigravity_direct"; routeRef: React.RefObject<AtelierRouteState>; setActiveFlushJobId: React.Dispatch<React.SetStateAction<string | null>>; setFlushingProgress: React.Dispatch<React.SetStateAction<{ done: number; total: number; activeHash?: string; } | null>>; setMobileSlideHash: React.Dispatch<React.SetStateAction<string | null>>; setMobileSlideIdx: React.Dispatch<React.SetStateAction<number>>; setState: React.Dispatch<React.SetStateAction<AppStatePayload | null>>; state: AppStatePayload; tab: ActiveTab; todayOutfits: ScoredOutfit[]; todayView: TodayViewMode; }) {
  const { byId, fetchFullState, flushLastRenderedRef, flushStartedAtRef, isAdmin, jobsPoller, navigate, notify, pendingDesktopScrollRef, postAction, resolvedImgenEngine, routeRef, setActiveFlushJobId, setFlushingProgress, setMobileSlideHash, setMobileSlideIdx, setState, state, tab, todayOutfits, todayView } = props;

  const justRenderedAction = (
    response: unknown
  ): Pick<NotifyOptions, "actionLabel" | "onAction"> => {
    const jobId = extractRenderJobId(response);
    const actionLabel = jobId ? formatRenderCompletionAction(1) : null;
    return jobId && actionLabel
      ? { actionLabel, onAction: () => navigate({ renderedJob: jobId }) }
      : {};
  };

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
        ...justRenderedAction(res),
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
        ...justRenderedAction(res),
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
        ...justRenderedAction(res),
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


  return { anchorActiveOutfit, handleWearOutfit, handleFeedback, handleRestoreArchived, handleRestoreAllArchived, handleResetTasteCalibration, handleUpdateArchivedReason, handleArchiveOutfit, handleArchiveBakeQueueItem, handleRenderBakeQueueItemLive, handleRegenerateOutfit, handleDeleteLookbook, handleGenerateLiveLookbook, handleFlushBakeQueue, handleQueueForBake };
}

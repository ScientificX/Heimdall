"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { HeimdallActionBusy, HeimdallSyncBadge } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import type {
  AntigravityBakeJob,
  AntigravityBridgeStatus,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  DayMode,
  DirectImgenMode,
  Garment,
  TasteProfileConfig,
  VisionRetagQueueState,
} from "@/types";
import { ArchivedQueuePanel } from "@/components/queues/ArchivedQueuePanel";
import { CalibrationQueuePanel } from "@/components/queues/CalibrationQueuePanel";
import { StarterTriptychPanel } from "@/components/queues/StarterTriptychPanel";
import { resolveFoldViewKey } from "@/shared/foldability";

export type QueueHubSection = "all" | "archived" | "bake" | "calibration" | "retag";

interface QueuesHubViewProps {
  queueView: QueueHubSection;
  onQueueViewChange: (view: QueueHubSection) => void;
  archivedCombinations: ArchivedCombination[];
  bakeQueue: BakeQueueItem[];
  retagQueue?: VisionRetagQueueState;
  garmentsById: Map<string, Garment>;
  tasteProfile: TasteProfileConfig;
  calibrationOverview?: CalibrationOverviewPayload;
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  liveGatewayReady?: boolean;
  isAdmin?: boolean;
  adminDirectImgenMode?: DirectImgenMode;
  flushingProgress?: { done: number; total: number; activeHash?: string } | null;
  canDirectRender?: boolean;
  laundryPendingCount: number;
  antigravityBridge?: AntigravityBridgeStatus;
  antigravityJobs?: AntigravityBakeJob[];
  activeBakingHashes?: string[];
  onOpenCalibrator: (lane?: CalibrationLaneId) => void;
  onResetTasteCalibration: (lane?: CalibrationLaneId) => Promise<void>;
  onRestoreArchived: (signatureHash: string) => Promise<void>;
  onRestoreAllArchived: () => Promise<void>;
  onUpdateArchivedReason: (signatureHash: string, reason: string) => Promise<void>;
  onRemoveBakeQueueItem: (signatureHash?: string, clearAll?: boolean) => Promise<void>;
  onArchiveBakeQueueItem: (item: BakeQueueItem) => Promise<void>;
  onRenderBakeQueueItemLive?: (item: BakeQueueItem) => Promise<void>;
  onFlushBakeQueue?: (hashes?: string[], opts?: { packMode?: "auto" | "singles" }) => Promise<void>;
  onBrowseDeckCutouts?: () => void;
  onOpenLaundryHub?: () => void;
  onOpenGatewayConfig?: () => void;
  onLookbooksGenerated?: () => Promise<void>;
  onRetagCompleted?: () => Promise<void>;
}

const MODE_LABELS: Record<DayMode, string> = {
  office_smart: "SMART OFFICE",
  zero_iron_rush: "ZERO-IRON RUSH",
  sharp_tailoring: "SHARP TAILORING",
  casual_weekend: "CASUAL WEEKEND",
  evening_drinks: "EVENING DRINKS",
};

function renderSubagentRunState(runState: string): string {
  switch (runState) {
    case "SUBAGENT_RUNNING":
      return "RUNNING SUBAGENT TURN";
    case "IDLE_GRACE_WAIT":
      return "AWAITING IMAGE REGISTRATION";
    case "CHILDREN_CHECK_RETRY":
      return "VERIFYING OUTPUT ASSETS";
    default:
      return runState.replace(/_/g, " ");
  }
}

export function QueuesHubView({
  queueView,
  onQueueViewChange,
  archivedCombinations,
  bakeQueue,
  retagQueue,
  garmentsById,
  tasteProfile,
  calibrationOverview,
  studioCutoutDefault,
  liveGenEnabled,
  liveGatewayReady = false,
  isAdmin = false,
  adminDirectImgenMode = "auto",
  flushingProgress = null,
  canDirectRender = false,
  laundryPendingCount,
  antigravityBridge,
  antigravityJobs = [],
  activeBakingHashes = [],
  onOpenCalibrator,
  onResetTasteCalibration,
  onRestoreArchived,
  onRestoreAllArchived,
  onUpdateArchivedReason,
  onRemoveBakeQueueItem,
  onArchiveBakeQueueItem,
  onRenderBakeQueueItemLive,
  onFlushBakeQueue,
  onBrowseDeckCutouts,
  onOpenLaundryHub,
  onOpenGatewayConfig,
  onLookbooksGenerated,
  onRetagCompleted,
}: QueuesHubViewProps) {
  const { openLightbox } = useImageLightbox();
  const jobsPoller = useSharedJobsPoller();
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [canPackBakeQueue, setCanPackBakeQueue] = useState(false);
  const [retagging, setRetagging] = useState(false);
  const [retagNotice, setRetagNotice] = useState<string | null>(null);
  const [retagError, setRetagError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retagItems = retagQueue?.items || [];
  const isFlushing = flushing || flushingProgress !== null;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  async function handleBatchRunRetagQueue() {
    setRetagging(true);
    setRetagError(null);
    setRetagNotice(null);
    try {
      const res = await fetch("/api/enrichment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run_retag_queue", scope: "fallback_queue" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setRetagError(data?.error || `Batch re-tag failed (HTTP ${res.status})`);
        return;
      }
      if (res.status === 202 || data.async) {
        setRetagNotice("Vision AI re-tag batch queued...");
        void jobsPoller?.refreshNow();
      } else {
        const totalUpdated = Number(data.updatedGarmentsCount || 0) + Number(data.updatedDraftsCount || 0);
        const errDetail = data.lastError || data.queue?.lastError;
        if (totalUpdated === 0 && Number(data.failedCount || 0) > 0) {
          setRetagError(
            errDetail || `All ${data.failedCount} item(s) failed Vision AI re-tag and remain queued.`
          );
        } else {
          setRetagNotice(
            `Batch re-tagged ${totalUpdated} item(s) via ${data.modelUsed || "Vision AI"}${
              data.failedCount
                ? ` (${data.failedCount} still in queue${errDetail ? `: ${errDetail}` : ""})`
                : ""
            }.`
          );
        }
      }
      await (onRetagCompleted ? onRetagCompleted() : onLookbooksGenerated?.());
    } catch {
      setRetagError("Network error running Vision Re-Tag Queue.");
    } finally {
      setRetagging(false);
    }
  }

  async function handleRemoveRetagItem(id?: string, clearAll?: boolean) {
    if (retagging) return;
    setRetagging(true);
    setRetagError(null);
    try {
      const res = await fetch("/api/enrichment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "remove_retag_queue_item",
          id,
          clearAll: Boolean(clearAll),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setRetagError(data?.error || "Could not update Vision Re-Tag Queue.");
        return;
      }
      await (onRetagCompleted ? onRetagCompleted() : onLookbooksGenerated?.());
    } catch {
      setRetagError("Network error updating Vision Re-Tag Queue.");
    } finally {
      setRetagging(false);
    }
  }

  const activeSet = new Set(activeBakingHashes);
  const bridgeOnline = Boolean(antigravityBridge?.connected);
  const routingMode: DirectImgenMode = isAdmin ? adminDirectImgenMode || "auto" : "live_gateway";
  const resolvedEngine: "live_gateway" | "antigravity_direct" = !isAdmin
    ? "live_gateway"
    : routingMode === "live_gateway"
      ? "live_gateway"
      : routingMode === "antigravity_direct"
        ? "antigravity_direct"
        : liveGatewayReady
          ? "live_gateway"
          : "antigravity_direct";
  const canFlush =
    bakeQueue.length > 0 && (resolvedEngine === "live_gateway" ? liveGenEnabled : bridgeOnline);
  const eveningCount = bakeQueue.filter((q) => q.dayMode === "evening_drinks").length;
  const daylightCount = bakeQueue.length - eveningCount;
  const packedTriplets = Math.floor(eveningCount / 3) + Math.floor(daylightCount / 3);
  const packedSingles = (eveningCount % 3) + (daylightCount % 3);
  const packedCredits = packedTriplets + packedSingles;
  const packingEligible = resolvedEngine === "live_gateway" && liveGatewayReady && canPackBakeQueue;
  const willPack = packingEligible && packedTriplets > 0;
  const hasExpiringJobs = antigravityJobs.some((j) => j.status !== "running");
  const triptychViewKey = resolveFoldViewKey({ tab: "queues", queueView });

  useEffect(() => {
    if (!hasExpiringJobs) return;
    const id = setInterval(() => setNowMs(Date.now()), 10_000);
    return () => clearInterval(id);
  }, [hasExpiringJobs]);

  const visibleJobs = antigravityJobs.filter((job) => {
    if (job.status === "running") return true;
    const updatedMs = new Date(job.updatedAt).getTime();
    return Number.isFinite(updatedMs) && nowMs - updatedMs <= 5 * 60 * 1000;
  });

  async function handleCopyAgentPrompt() {
    const promptText = `Inspect the pending entries in the Heimdall Bake Queue (stored in wardrobe.db's bake_queue table) and generate full-body 9:16 studio lookbooks for each queued outfit using image-generator, saving to MediaStore lookbooks/ and registering them in wardrobe.db + seed_catalog.json.`;
    try {
      await navigator.clipboard.writeText(promptText);
      setCopiedPrompt(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      // Clipboard blocked in non-HTTPS context
    }
  }

  async function handleFlushAll(packMode?: "auto" | "singles") {
    if (!onFlushBakeQueue || bakeQueue.length === 0 || isFlushing) return;
    setFlushing(true);
    try {
      await onFlushBakeQueue(undefined, packMode ? { packMode } : undefined);
    } finally {
      setFlushing(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Queues Sub-Navigation & Status Matrix (Section 7 Module Blueprint) */}
      <section className="relative mt-3">
        <span className="vinyl-sticker vinyl-sticker--seam">[05] HUB</span>

        <div className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
          <aside className="ticket-spine hidden md:flex">
            <span>HEIMDALL // 05</span>
            <span>QUEUES</span>
          </aside>

          <div className="bg-[var(--bg-panel)] min-w-0">
            <header className="chrome-cap-strip chrome-cap-strip--seam">
              <span className="dymo-punch truncate">
                <span className="sm:hidden">SYS.QUEUES // HUB</span>
                <span className="hidden sm:inline">
                  SYS.QUEUES // ARCHIVE · IMGEN BAKE · CALIBRATION
                </span>
              </span>
            </header>

            <div className="swiss-cell reg-mark overflow-hidden p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <span className="poster-numeral" aria-hidden="true">05</span>

              <div className="relative z-[1] min-w-0">
                <div className="text-[0.6875rem] uppercase tracking-[0.12em] text-[var(--ink-secondary)] mb-1">
                  PIPELINE TELEMETRY &amp; EXCLUSION REGISTRIES
                </div>
                <h2 className="font-editorial font-normal text-[clamp(1.75rem,3vw,2.5rem)] text-[var(--ink-primary)] leading-[1.02]">
                  Queues &amp; Calibration Hub
                </h2>
              </div>

              <div className="relative z-[1] flex flex-wrap items-center gap-2">
                {laundryPendingCount > 0 && onOpenLaundryHub && (
                  <button
                    type="button"
                    onClick={onOpenLaundryHub}
                    className="action-cell chrome-frame py-1.5 px-3 text-[0.6875rem]"
                  >
                    <span>LAUNDRY ({laundryPendingCount}) -&gt;</span>
                  </button>
                )}
                {onBrowseDeckCutouts && (
                  <button
                    type="button"
                    onClick={onBrowseDeckCutouts}
                    className="action-cell chrome-frame py-1.5 px-3 text-[0.6875rem]"
                  >
                    <span>BROWSE DECK -&gt;</span>
                  </button>
                )}
              </div>
            </div>

            {/* 5-Cell Queue Mode Switcher (Layer 3 High-Contrast Ink Inversion) */}
            <div
              role="tablist"
              aria-label="Queue hub views"
              className="grid grid-cols-2 sm:grid-cols-5 gap-[1px] bg-[var(--border-grid)] border-t border-[var(--border-grid)]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={queueView === "all"}
                onClick={() => onQueueViewChange("all")}
                className="tab-secondary p-3 text-left flex items-center justify-between gap-2"
              >
                <div>
                  <div className="text-[0.625rem] uppercase tracking-[0.1em] opacity-75">
                    [00] OVERVIEW
                  </div>
                  <div className="font-display text-xl font-bold uppercase leading-tight tabular-nums">
                    ALL ({archivedCombinations.length + bakeQueue.length + retagItems.length})
                  </div>
                </div>
                <span className="text-xs font-semibold">-&gt;</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={queueView === "archived"}
                onClick={() => onQueueViewChange("archived")}
                className="tab-secondary p-3 text-left flex items-center justify-between gap-2"
              >
                <div>
                  <div className="text-[0.625rem] uppercase tracking-[0.1em] opacity-75">
                    [01] ARCHIVE
                  </div>
                  <div className="font-display text-xl font-bold uppercase leading-tight tabular-nums">
                    NEVER SHOW ({archivedCombinations.length})
                  </div>
                </div>
                <span className="text-xs font-semibold">-&gt;</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={queueView === "bake"}
                onClick={() => onQueueViewChange("bake")}
                className="tab-secondary p-3 text-left flex items-center justify-between gap-2"
              >
                <div>
                  <div className="text-[0.625rem] uppercase tracking-[0.1em] opacity-75">
                    [02] IMGEN BAKE
                  </div>
                  <div className="font-display text-xl font-bold uppercase leading-tight tabular-nums">
                    RENDER ({bakeQueue.length})
                  </div>
                </div>
                <span className="text-xs font-semibold">-&gt;</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={queueView === "calibration"}
                onClick={() => onQueueViewChange("calibration")}
                className="tab-secondary p-3 text-left flex items-center justify-between gap-2"
              >
                <div>
                  <div className="text-[0.625rem] uppercase tracking-[0.1em] opacity-75">
                    [03] WEIGHTS
                  </div>
                  <div className="font-display text-xl font-bold uppercase leading-tight">
                    CALIBRATION
                  </div>
                </div>
                <span className="text-xs font-semibold">-&gt;</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={queueView === "retag"}
                onClick={() => onQueueViewChange("retag")}
                className="tab-secondary p-3 text-left flex items-center justify-between gap-2"
              >
                <div>
                  <div className="text-[0.625rem] uppercase tracking-[0.1em] opacity-75">
                    [04] VISION AI
                  </div>
                  <div className="font-display text-xl font-bold uppercase leading-tight tabular-nums">
                    RE-TAG ({retagItems.length})
                  </div>
                </div>
                <span className="text-xs font-semibold">-&gt;</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Vision Re-Tag Queue Panel */}
      {(queueView === "retag" || (queueView === "all" && retagItems.length > 0)) && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">
                SYS.RETAG // VISION AI FALLBACK &amp; SCOPED RE-TAG QUEUE
              </span>
              <span className="dymo-punch tabular-nums">[{retagItems.length} QUEUED]</span>
            </div>
            <div className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-[var(--ink-secondary)]">
                  Items that hit Vision AI fallback during ZIP/photo import (or were queued via
                  scoped Closet re-tag) batch-execute in 3×3 contact sheets.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={retagging}
                    onClick={() => void handleBatchRunRetagQueue()}
                    className="action-cell action-cell--volt chrome-frame px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
                  >
                    {retagging ? (
                      <HeimdallActionBusy label="RE-TAGGING" tone="volt" />
                    ) : retagItems.length > 0 ? (
                      `BATCH RE-RUN ALL (${retagItems.length}) ->`
                    ) : (
                      "SCAN & RE-TAG FALLBACK ITEMS ->"
                    )}
                  </button>
                  {retagItems.length > 0 && (
                    <button
                      type="button"
                      disabled={retagging}
                      onClick={() => void handleRemoveRetagItem(undefined, true)}
                      className="action-cell px-2.5 py-1.5 text-xs"
                    >
                      CLEAR QUEUE
                    </button>
                  )}
                </div>
              </div>

              {retagError && (
                <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]">
                  ERR // {retagError}
                </div>
              )}
              {retagNotice && (
                <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 text-xs text-[var(--ink-primary)]">
                  OK // {retagNotice}
                </div>
              )}

              {retagItems.length === 0 ? (
                <div className="chamber-halftone p-5 text-center text-xs text-[var(--ink-secondary)] uppercase tracking-[0.08em]">
                  ZERO ITEMS AWAITING VISION AI RE-TAG // ENQUEUE ANY SUBSET FROM CLOSET
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                  {retagItems.map((q) => (
                    <div
                      key={q.id}
                      className="bg-[var(--bg-recessed)] p-3 flex items-center justify-between gap-2.5 min-w-0"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-11 h-14 specimen-well flex items-center justify-center shrink-0 p-0.5 overflow-hidden">
                          <img
                            src={q.cardImage}
                            alt={q.name}
                            className="w-full h-full object-contain"
                          />
                        </div>
                        <div className="min-w-0">
                          <div className="text-[0.625rem] uppercase text-[var(--signal-orange)] font-semibold truncate">
                            {q.targetType === "draft_item" ? "DRAFT" : "CLOSET"} · CURRENT:{" "}
                            {q.currentCategory}
                          </div>
                          <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                            {q.name}
                          </div>
                          <div className="text-[0.625rem] text-[var(--ink-muted)] truncate">
                            {q.lastError || q.reason}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={retagging}
                        onClick={() => void handleRemoveRetagItem(q.id)}
                        className="action-cell px-2 py-1 text-[0.625rem] shrink-0"
                      >
                        [-]
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Active Sub-View */}
      {(queueView === "archived" || queueView === "all") && (
        <ArchivedQueuePanel
          items={archivedCombinations}
          garmentsById={garmentsById}
          studioCutoutDefault={studioCutoutDefault}
          variant="panel"
          fullHeight={queueView === "archived"}
          onRestore={onRestoreArchived}
          onRestoreAll={onRestoreAllArchived}
          onUpdateReason={onUpdateArchivedReason}
        />
      )}

      {(queueView === "calibration" || queueView === "all") && (
        <CalibrationQueuePanel
          tasteProfile={tasteProfile}
          calibrationOverview={calibrationOverview}
          archivedCount={archivedCombinations.length}
          onOpenCalibrator={onOpenCalibrator}
          onResetLane={onResetTasteCalibration}
        />
      )}

      {(queueView === "bake" || queueView === "all") && (
        <div className="space-y-4">
          {/* 3-Up Visual-Recipe Triptych Baker & Queue Batch Accelerator */}
          <StarterTriptychPanel
            mode="queue_hub"
            viewKey={triptychViewKey}
            bakeQueueCount={bakeQueue.length}
            onLookbooksGenerated={onLookbooksGenerated}
            onOpenCalibrator={onOpenCalibrator}
            onPackEligibilityChange={setCanPackBakeQueue}
          />

          {/* Bridge & Dispatch Control Panel */}
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">
                  {isAdmin
                    ? "SYS.DISPATCH // BAKE QUEUE & ENGINE ROUTING"
                    : "SYS.DISPATCH // LOOKBOOK BAKE QUEUE"}
                </span>
                <span className="dymo-punch font-semibold">
                  {isAdmin
                    ? `[${routingMode.toUpperCase()} -> ${resolvedEngine === "live_gateway" ? "GATEWAY" : "ANTIGRAVITY"}]`
                    : `[GATEWAY: ${liveGatewayReady ? "ARMED" : liveGenEnabled ? "STANDBY" : "OFF"}]`}
                </span>
              </div>

              <div className="p-4 space-y-3">
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {isAdmin && (
                      <span
                        className={`border px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] ${
                          bridgeOnline
                            ? "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]"
                            : "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]"
                        }`}
                      >
                        {bridgeOnline ? "■ BRIDGE ONLINE" : "□ BRIDGE OFFLINE"}
                      </span>
                    )}
                    <span
                      className={`border px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] ${
                        liveGatewayReady
                          ? "border-[var(--border-strong)] bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                          : "border-[var(--border-grid)] text-[var(--ink-secondary)]"
                      }`}
                    >
                      LIVE GATEWAY: {liveGatewayReady ? "ARMED" : liveGenEnabled ? "STANDBY" : "OFF"}
                    </span>
                    {isAdmin && antigravityBridge?.reason && !bridgeOnline && (
                      <span className="text-[0.6875rem] text-[var(--ink-secondary)]">
                        // {antigravityBridge.reason}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)]">
                    {isAdmin
                      ? `RENDER NOW & FLUSH FOLLOW ADMIN ROUTING (${routingMode.toUpperCase()}) -> ${
                          resolvedEngine === "live_gateway"
                            ? "SHARED / BYOK IMAGE GATEWAY"
                            : "ANTIGRAVITY NANO BANANA ($0)"
                        }.`
                      : "QUEUED SIGNATURES RENDER SEQUENTIALLY VIA YOUR ACTIVE IMAGE GATEWAY OR PERSONAL BYOK KEY."}
                  </p>
                </div>

                <div className="pt-3 border-t border-[var(--border-grid)] flex flex-wrap items-center gap-2">
                  {onFlushBakeQueue && bakeQueue.length > 0 && (
                    <>
                      <button
                        type="button"
                        disabled={isFlushing || !canFlush}
                        onClick={() => handleFlushAll(willPack ? "auto" : undefined)}
                        className="action-cell action-cell--volt chrome-frame py-1.5 px-3 text-[0.6875rem] disabled:opacity-40"
                      >
                        <span>
                          {isFlushing ? (
                            <HeimdallActionBusy
                              label={
                                flushingProgress
                                  ? `FLUSHING ${Math.min(flushingProgress.done + 1, flushingProgress.total)}/${flushingProgress.total}`
                                  : "FLUSHING"
                              }
                              tone="volt"
                            />
                          ) : willPack ? (
                            `FLUSH ALL (${bakeQueue.length}) -> ${packedTriplets} ${
                              packedTriplets === 1 ? "TRIPTYCH" : "TRIPTYCHS"
                            }${
                              packedSingles > 0
                                ? ` + ${packedSingles} ${packedSingles === 1 ? "SINGLE" : "SINGLES"}`
                                : ""
                            } (${packedCredits} CR)`
                          ) : isAdmin ? (
                            `FLUSH ALL -> ${
                              resolvedEngine === "live_gateway" ? "GATEWAY" : "ANTIGRAVITY"
                            } (${bakeQueue.length}) ->`
                          ) : (
                            `FLUSH ALL (${bakeQueue.length}) ->`
                          )}
                        </span>
                      </button>
                      {willPack && (
                        <button
                          type="button"
                          disabled={isFlushing || !canFlush}
                          onClick={() => handleFlushAll("singles")}
                          title="Render every queued outfit as separate 1:1 1K singles instead of 3-up 2K triptychs"
                          className="action-cell py-1.5 px-3 text-[0.6875rem] disabled:opacity-40"
                        >
                          <span>FLUSH AS SINGLES</span>
                        </button>
                      )}
                    </>
                  )}
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={handleCopyAgentPrompt}
                      className="action-cell py-1.5 px-3 text-[0.6875rem]"
                    >
                      <span>
                        {copiedPrompt ? "[COPIED PROMPT]" : "COPY AGENT PROMPT"}
                      </span>
                    </button>
                  )}
                  {isAdmin ? (
                    <Link
                      href="/admin?tab=gateway"
                      className="action-cell py-1.5 px-3 text-[0.6875rem]"
                    >
                      <span>ADMIN ROUTING -&gt;</span>
                    </Link>
                  ) : (
                    onOpenGatewayConfig && (
                      <button
                        type="button"
                        onClick={onOpenGatewayConfig}
                        className="action-cell py-1.5 px-3 text-[0.6875rem]"
                      >
                        <span>RENDER SETTINGS -&gt;</span>
                      </button>
                    )
                  )}
                  {bakeQueue.length > 0 && (
                    <button
                      type="button"
                      disabled={busyHash !== null || isFlushing}
                      onClick={async () => {
                        setBusyHash("__clear_all__");
                        try {
                          await onRemoveBakeQueueItem(undefined, true);
                        } finally {
                          setBusyHash(null);
                        }
                      }}
                      className="action-cell action-cell--crimson py-1.5 px-3 text-[0.6875rem]"
                    >
                      <span>CLEAR QUEUE [X]</span>
                    </button>
                  )}
                </div>
                {packingEligible && bakeQueue.length > 0 && bakeQueue.length % 3 === 2 && (
                  <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--signal-cyan)] font-semibold">
                    // ADD 1 MORE LOOK TO PACK 3-UP FOR 1 CREDIT
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Active Antigravity Jobs */}
          {isAdmin && visibleJobs.length > 0 && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">ACTIVE DISPATCH JOBS</span>
                  <span className="dymo-punch tabular-nums">[{visibleJobs.length}]</span>
                </div>
                <div
                  className={`grid grid-cols-1 ${
                    visibleJobs.length > 1 ? "lg:grid-cols-2" : ""
                  } gap-[1px] bg-[var(--border-grid)]`}
                >
                  {visibleJobs.map((job) => (
                    <div
                      key={job.jobId}
                      className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-[var(--bg-recessed)]"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] border ${
                              job.status === "running"
                                ? "border-[var(--signal-cyan)] text-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)]"
                                : job.status === "completed"
                                ? "border-[#090A0D] bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                                : "border-[var(--signal-orange)] text-[var(--signal-orange)] bg-[var(--signal-orange-tint)]"
                            }`}
                          >
                            {job.status}
                          </span>
                          <span className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                            {job.title}
                          </span>
                        </div>
                        <div className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1 tabular-nums">
                          {renderSubagentRunState(job.runState)} · {job.completedHashes.length}/
                          {job.signatureHashes.length} COMPLETE
                          {job.dispatchTraceId ? ` · ${job.dispatchTraceId}` : ""}
                        </div>
                        {job.error && (
                          <div className="text-[0.6875rem] text-[var(--signal-crimson)] mt-1">
                            ERR: {job.error}
                          </div>
                        )}
                      </div>
                      <span className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums shrink-0">
                        {new Date(job.updatedAt).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* Bake Queue Items */}
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">QUEUED OUTFIT SIGNATURES</span>
                <span className="dymo-punch tabular-nums">[{bakeQueue.length} ITEMS]</span>
              </div>

              {bakeQueue.length === 0 ? (
                <div className="chamber-halftone m-4 p-6 text-center text-xs uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  BAKE QUEUE EMPTY // QUEUE COMBINATIONS FROM TODAY OR LOOK DECK
                </div>
              ) : (
                <div className="p-3 sm:p-4 grid grid-cols-1 lg:grid-cols-2 gap-3">
                  {bakeQueue.map((item) => {
                    const isBaking = activeSet.has(item.signatureHash);
                    const isBusy = busyHash === "__clear_all__" || busyHash === item.signatureHash;
                    const resolvedGarments = item.garmentIds
                      .map((id) => garmentsById.get(id))
                      .filter((g): g is Garment => Boolean(g));

                    return (
                      <article
                        key={item.signatureHash}
                        className="swiss-grid"
                      >
                        <div className="swiss-cell swiss-cell--panel p-3 sm:p-4 flex flex-col sm:flex-row gap-3">
                          {/* Square-Locked 2x2 Specimen Thumbnails */}
                          <div className="w-24 sm:w-28 aspect-square shrink-0 self-start grid grid-cols-2 grid-rows-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                            {resolvedGarments.slice(0, 4).map((g) => {
                              const pieceSrc = studioCutoutDefault
                                ? g.cutoutImage || g.cardImage
                                : g.cardImage || g.cutoutImage;
                              return (
                                <button
                                  key={g.id}
                                  type="button"
                                  onClick={() =>
                                    openLightbox({
                                      src: pieceSrc,
                                      alt: g.name,
                                      title: g.name,
                                      subtitle: `BAKE QUEUE // ${item.title}`,
                                      badge: "SYS.BAKE // SPECIMEN",
                                      surface: studioCutoutDefault ? "light" : "dark",
                                    })
                                  }
                                  className="w-full h-full specimen-well border-0 flex items-center justify-center overflow-hidden p-0.5 text-[0.5rem] leading-tight text-center cursor-zoom-in hover:bg-[#DFDDD5]"
                                >
                                  <img
                                    src={pieceSrc}
                                    alt={g.name}
                                    className={`w-full h-full object-contain ${
                                      studioCutoutDefault ? "cutout-multiply" : ""
                                    }`}
                                  />
                                </button>
                              );
                            })}
                          </div>

                          {/* Metadata & Actions */}
                          <div className="flex-1 min-w-0 space-y-2">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-1.5 py-0.5 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-primary)] font-semibold">
                                  {MODE_LABELS[item.dayMode] ?? item.dayMode}
                                </span>
                                <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                                  #{item.signatureHash.slice(0, 10)} · {new Date(item.queuedAt).toLocaleString()}
                                </span>
                                <HeimdallSyncBadge active={isBaking} label="BAKING" tone="cyan" />
                              </div>
                              <h3 className="font-editorial font-normal text-lg text-[var(--ink-primary)] leading-snug">
                                {item.title}
                              </h3>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              {canDirectRender && onRenderBakeQueueItemLive && (
                                <button
                                  type="button"
                                  disabled={isBaking || isBusy || isFlushing}
                                  onClick={async () => {
                                    setBusyHash(item.signatureHash);
                                    try {
                                      await onRenderBakeQueueItemLive(item);
                                    } finally {
                                      setBusyHash(null);
                                    }
                                  }}
                                  className="action-cell action-cell--volt chrome-frame py-1 px-2.5 text-[0.625rem] disabled:opacity-40"
                                >
                                  {isBaking ||
                                  isBusy ||
                                  flushingProgress?.activeHash === item.signatureHash ? (
                                    <HeimdallActionBusy
                                      label={isBaking ? "BAKING" : "RENDERING"}
                                      tone="volt"
                                    />
                                  ) : (
                                    "RENDER NOW ->"
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isBusy || isFlushing}
                                onClick={async () => {
                                  setBusyHash(item.signatureHash);
                                  try {
                                    await onArchiveBakeQueueItem(item);
                                  } finally {
                                    setBusyHash(null);
                                  }
                                }}
                                className="action-cell action-cell--crimson py-1 px-2.5 text-[0.625rem] disabled:opacity-40"
                              >
                                ARCHIVE [X]
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyHash(item.signatureHash);
                                  try {
                                    await onRemoveBakeQueueItem(item.signatureHash);
                                  } finally {
                                    setBusyHash(null);
                                  }
                                }}
                                className="action-cell py-1 px-2.5 text-[0.625rem] disabled:opacity-40"
                              >
                                DEQUEUE [-]
                              </button>
                            </div>

                            <div className="flex flex-wrap gap-1">
                              {resolvedGarments.map((g) => (
                                <span
                                  key={g.id}
                                  className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] px-2 py-0.5 text-[0.625rem] uppercase tracking-[0.04em] text-[var(--ink-secondary)]"
                                >
                                  {g.name}
                                </span>
                              ))}
                            </div>

                            <p className="text-[0.6875rem] text-[var(--ink-muted)] border-t border-[var(--border-grid)] pt-2 line-clamp-2">
                              {item.prompt}
                            </p>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

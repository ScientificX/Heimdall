"use client";

import { useEffect, useRef, useState } from "react";
import { useImageLightbox } from "@/components/ImageLightbox";
import type {
  AntigravityBakeJob,
  AntigravityBridgeStatus,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  DayMode,
  Garment,
  TasteProfileConfig,
  VisionRetagQueueState,
} from "@/lib/types";
import { ArchivedQueuePanel } from "./ArchivedQueuePanel";
import { CalibrationQueuePanel } from "./CalibrationQueuePanel";
import { StarterTriptychPanel } from "./StarterTriptychPanel";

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
  onFlushBakeQueueToAntigravity?: (hashes?: string[]) => Promise<void>;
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
  onFlushBakeQueueToAntigravity,
  onBrowseDeckCutouts,
  onOpenLaundryHub,
  onOpenGatewayConfig,
  onLookbooksGenerated,
  onRetagCompleted,
}: QueuesHubViewProps) {
  const { openLightbox } = useImageLightbox();
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [retagging, setRetagging] = useState(false);
  const [retagNotice, setRetagNotice] = useState<string | null>(null);
  const [retagError, setRetagError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retagItems = retagQueue?.items || [];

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
  const hasExpiringJobs = antigravityJobs.some((j) => j.status !== "running");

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
    const promptText = `Read ./data/bake_queue.json and generate full-body 9:16 studio lookbooks for each queued outfit using image-generator, saving to ./data/lookbooks/ and registering them in wardrobe.db + seed_catalog.json.`;
    try {
      await navigator.clipboard.writeText(promptText);
      setCopiedPrompt(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      // Clipboard blocked in non-HTTPS context
    }
  }

  async function handleFlushAll() {
    if (!onFlushBakeQueueToAntigravity || bakeQueue.length === 0 || flushing) return;
    setFlushing(true);
    try {
      await onFlushBakeQueueToAntigravity();
    } finally {
      setFlushing(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Queues Sub-Navigation & Status Matrix */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0">
          <div className="cap-strip">
            <span>SYS.QUEUES // ARCHIVE · IMGEN BAKE · CALIBRATION</span>
            <span>[05] HUB</span>
          </div>

          <div className="p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-[0.12em] text-[var(--ink-secondary)] mb-1">
                PIPELINE TELEMETRY &amp; EXCLUSION REGISTRIES
              </div>
              <h2 className="font-editorial text-2xl sm:text-3xl text-[var(--ink-primary)] leading-none">
                Queues &amp; Calibration Hub
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {laundryPendingCount > 0 && onOpenLaundryHub && (
                <button
                  type="button"
                  onClick={onOpenLaundryHub}
                  className="action-cell py-1.5 px-3 text-[11px]"
                >
                  <span>LAUNDRY ({laundryPendingCount}) -&gt;</span>
                </button>
              )}
              {onBrowseDeckCutouts && (
                <button
                  type="button"
                  onClick={onBrowseDeckCutouts}
                  className="action-cell py-1.5 px-3 text-[11px]"
                >
                  <span>BROWSE DECK -&gt;</span>
                </button>
              )}
            </div>
          </div>

          {/* 5-Cell Queue Mode Switcher */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-[1px] bg-[var(--border-grid)] border-t border-[var(--border-grid)]">
            <button
              type="button"
              onClick={() => onQueueViewChange("all")}
              className={`p-3 text-left flex items-center justify-between gap-2 ${
                queueView === "all"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
              }`}
            >
              <div>
                <div className="text-[10px] uppercase tracking-[0.1em] opacity-75">
                  [00] OVERVIEW
                </div>
                <div className="font-display text-xl font-bold uppercase leading-tight">
                  ALL ({archivedCombinations.length + bakeQueue.length + retagItems.length})
                </div>
              </div>
              <span className="text-xs font-semibold">-&gt;</span>
            </button>

            <button
              type="button"
              onClick={() => onQueueViewChange("archived")}
              className={`p-3 text-left flex items-center justify-between gap-2 ${
                queueView === "archived"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
              }`}
            >
              <div>
                <div className="text-[10px] uppercase tracking-[0.1em] opacity-75">
                  [01] ARCHIVE
                </div>
                <div className="font-display text-xl font-bold uppercase leading-tight">
                  NEVER SHOW ({archivedCombinations.length})
                </div>
              </div>
              <span className="text-xs font-semibold">-&gt;</span>
            </button>

            <button
              type="button"
              onClick={() => onQueueViewChange("bake")}
              className={`p-3 text-left flex items-center justify-between gap-2 ${
                queueView === "bake"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
              }`}
            >
              <div>
                <div className="text-[10px] uppercase tracking-[0.1em] opacity-75">
                  [02] IMGEN BAKE
                </div>
                <div className="font-display text-xl font-bold uppercase leading-tight">
                  RENDER ({bakeQueue.length})
                </div>
              </div>
              <span className="text-xs font-semibold">-&gt;</span>
            </button>

            <button
              type="button"
              onClick={() => onQueueViewChange("calibration")}
              className={`p-3 text-left flex items-center justify-between gap-2 ${
                queueView === "calibration"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
              }`}
            >
              <div>
                <div className="text-[10px] uppercase tracking-[0.1em] opacity-75">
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
              onClick={() => onQueueViewChange("retag")}
              className={`p-3 text-left flex items-center justify-between gap-2 ${
                queueView === "retag"
                  ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)]"
              }`}
            >
              <div>
                <div className="text-[10px] uppercase tracking-[0.1em] opacity-75">
                  [04] VISION AI
                </div>
                <div className="font-display text-xl font-bold uppercase leading-tight">
                  RE-TAG ({retagItems.length})
                </div>
              </div>
              <span className="text-xs font-semibold">-&gt;</span>
            </button>
          </div>
        </div>
      </section>

      {/* Vision Re-Tag Queue Panel */}
      {(queueView === "retag" || (queueView === "all" && retagItems.length > 0)) && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0">
            <div className="cap-strip cap-strip--cyan">
              <span>SYS.RETAG // VISION AI FALLBACK &amp; SCOPED RE-TAG QUEUE</span>
              <span>[{retagItems.length} QUEUED]</span>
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
                    className="action-cell action-cell--volt px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
                  >
                    {retagging
                      ? "[BATCH RE-TAGGING...]"
                      : retagItems.length > 0
                        ? `BATCH RE-RUN ALL (${retagItems.length}) ->`
                        : "SCAN & RE-TAG FALLBACK ITEMS ->"}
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
                <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-3 py-2 text-xs text-[var(--signal-primary-ink)]">
                  OK // {retagNotice}
                </div>
              )}

              {retagItems.length === 0 ? (
                <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 text-xs text-[var(--ink-muted)] uppercase">
                  ZERO ITEMS AWAITING VISION AI RE-TAG. YOU CAN ALSO ENQUEUE ANY FILTERED OR
                  SELECTED SUBSET FROM CLOSET.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                  {retagItems.map((q) => (
                    <div
                      key={q.id}
                      className="bg-[var(--bg-void)] p-3 flex items-center justify-between gap-2.5 min-w-0"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <img
                          src={q.cardImage}
                          alt={q.name}
                          className="w-11 h-14 object-contain border border-[var(--border-grid)] bg-[var(--bg-panel)] shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase text-[var(--signal-orange)] font-semibold truncate">
                            {q.targetType === "draft_item" ? "DRAFT" : "CLOSET"} · CURRENT:{" "}
                            {q.currentCategory}
                          </div>
                          <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                            {q.name}
                          </div>
                          <div className="text-[10px] text-[var(--ink-muted)] truncate">
                            {q.lastError || q.reason}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={retagging}
                        onClick={() => void handleRemoveRetagItem(q.id)}
                        className="action-cell px-2 py-1 text-[10px] shrink-0"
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
            bakeQueueCount={bakeQueue.length}
            onLookbooksGenerated={onLookbooksGenerated}
            onOpenCalibrator={onOpenCalibrator}
          />

          {/* Bridge & Dispatch Control Panel */}
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="cap-strip cap-strip--cyan">
                <span>SYS.BRIDGE // ANTIGRAVITY &amp; LIVE IMGEN DISPATCH</span>
                <span className="font-semibold">
                  {bridgeOnline ? "■ ONLINE" : "□ OFFLINE"}
                </span>
              </div>

              <div className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className={`border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${
                        bridgeOnline
                          ? "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]"
                          : "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]"
                      }`}
                    >
                      {bridgeOnline ? "■ BRIDGE ONLINE" : "□ BRIDGE OFFLINE"}
                    </span>
                    <span
                      className={`border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${
                        liveGenEnabled
                          ? "border-[var(--signal-primary-ink)] text-[var(--signal-primary-ink)]"
                          : "border-[var(--border-grid)] text-[var(--ink-secondary)]"
                      }`}
                    >
                      LIVE GATEWAY: {liveGenEnabled ? "ARMED" : "STANDBY"}
                    </span>
                    {antigravityBridge?.reason && !bridgeOnline && (
                      <span className="text-[11px] text-[var(--ink-secondary)]">
                        // {antigravityBridge.reason}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)]">
                    QUEUED SIGNATURES WRITE TO{" "}
                    <code className="text-[var(--ink-primary)] bg-[var(--bg-void)] px-1 border border-[var(--border-grid)]">
                      ./data/bake_queue.json
                    </code>{" "}
                    FOR BATCH OR DIRECT RENDER DISPATCH.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {onFlushBakeQueueToAntigravity && bakeQueue.length > 0 && (
                    <button
                      type="button"
                      disabled={flushing || !bridgeOnline}
                      onClick={handleFlushAll}
                      className="action-cell action-cell--volt py-2 px-3 text-xs disabled:opacity-40"
                    >
                      <span>
                        {flushing
                          ? "[FLUSHING...]"
                          : `FLUSH ALL TO ANTIGRAVITY (${bakeQueue.length}) ->`}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCopyAgentPrompt}
                    className="action-cell py-2 px-3 text-xs"
                  >
                    <span>
                      {copiedPrompt ? "[COPIED PROMPT]" : "COPY AGENT PROMPT"}
                    </span>
                  </button>
                  {onOpenGatewayConfig && (
                    <button
                      type="button"
                      onClick={onOpenGatewayConfig}
                      className="action-cell py-2 px-3 text-xs"
                    >
                      <span>GATEWAY CONFIG -&gt;</span>
                    </button>
                  )}
                  {bakeQueue.length > 0 && (
                    <button
                      type="button"
                      disabled={busyHash !== null || flushing}
                      onClick={async () => {
                        setBusyHash("__clear_all__");
                        try {
                          await onRemoveBakeQueueItem(undefined, true);
                        } finally {
                          setBusyHash(null);
                        }
                      }}
                      className="action-cell action-cell--crimson py-2 px-3 text-xs"
                    >
                      <span>CLEAR QUEUE [X]</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* Active Antigravity Jobs */}
          {visibleJobs.length > 0 && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="cap-strip cap-strip--panel">
                  <span>ACTIVE DISPATCH JOBS</span>
                  <span>[{visibleJobs.length}]</span>
                </div>
                <div className="divide-y divide-[var(--border-grid)]">
                  {visibleJobs.map((job) => (
                    <div
                      key={job.jobId}
                      className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-[var(--bg-void)]"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] border ${
                              job.status === "running"
                                ? "border-[var(--signal-cyan)] text-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)]"
                                : job.status === "completed"
                                ? "border-[var(--signal-primary-ink)] text-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)]"
                                : "border-[var(--signal-orange)] text-[var(--signal-orange)] bg-[var(--signal-orange-tint)]"
                            }`}
                          >
                            {job.status}
                          </span>
                          <span className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                            {job.title}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--ink-secondary)] mt-1 tabular-nums">
                          {renderSubagentRunState(job.runState)} · {job.completedHashes.length}/
                          {job.signatureHashes.length} COMPLETE
                          {job.dispatchTraceId ? ` · ${job.dispatchTraceId}` : ""}
                        </div>
                        {job.error && (
                          <div className="text-[11px] text-[var(--signal-crimson)] mt-1">
                            ERR: {job.error}
                          </div>
                        )}
                      </div>
                      <span className="text-[10px] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums shrink-0">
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
              <div className="cap-strip cap-strip--panel">
                <span>QUEUED OUTFIT SIGNATURES</span>
                <span>[{bakeQueue.length} ITEMS]</span>
              </div>

              {bakeQueue.length === 0 ? (
                <div className="p-6 text-center text-xs uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  BAKE QUEUE EMPTY // QUEUE COMBINATIONS FROM TODAY OR LOOK DECK.
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-grid)]">
                  {bakeQueue.map((item) => {
                    const isBaking = activeSet.has(item.signatureHash);
                    const isBusy = busyHash === "__clear_all__" || busyHash === item.signatureHash;
                    const resolvedGarments = item.garmentIds
                      .map((id) => garmentsById.get(id))
                      .filter((g): g is Garment => Boolean(g));

                    return (
                      <article
                        key={item.signatureHash}
                        className="p-3 sm:p-4 bg-[var(--bg-void)] flex flex-col lg:flex-row gap-3.5"
                      >
                        {/* Specimen Thumbnails */}
                        <div className="w-full lg:w-32 shrink-0 grid grid-cols-4 lg:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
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
                                className="aspect-square specimen-well flex items-center justify-center overflow-hidden p-0.5 cursor-zoom-in hover:border-[var(--ink-on-light)]"
                              >
                                <img
                                  src={pieceSrc}
                                  alt={g.name}
                                  className="w-full h-full object-contain"
                                />
                              </button>
                            );
                          })}
                        </div>

                        {/* Metadata & Prompt */}
                        <div className="flex-1 min-w-0 space-y-2">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5 mb-1">
                                <span className="border border-[var(--border-grid)] px-1.5 py-0.5 text-[10px] uppercase tracking-[0.08em] text-[var(--signal-primary-ink)]">
                                  {MODE_LABELS[item.dayMode] ?? item.dayMode}
                                </span>
                                <span className="text-[10px] text-[var(--ink-muted)] tabular-nums">
                                  #{item.signatureHash.slice(0, 10)} · {new Date(item.queuedAt).toLocaleString()}
                                </span>
                                {isBaking && (
                                  <span className="border border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--signal-cyan)]">
                                    [RENDERING...]
                                  </span>
                                )}
                              </div>
                              <h3 className="font-editorial text-xl text-[var(--ink-primary)] truncate">
                                {item.title}
                              </h3>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              {canDirectRender && onRenderBakeQueueItemLive && (
                                <button
                                  type="button"
                                  disabled={isBaking || isBusy}
                                  onClick={async () => {
                                    setBusyHash(item.signatureHash);
                                    try {
                                      await onRenderBakeQueueItemLive(item);
                                    } finally {
                                      setBusyHash(null);
                                    }
                                  }}
                                  className="action-cell action-cell--volt py-1.5 px-2.5 text-[11px] disabled:opacity-40"
                                >
                                  {isBaking || isBusy ? "[RENDERING...]" : "RENDER NOW ->"}
                                </button>
                              )}
                              {onFlushBakeQueueToAntigravity && bridgeOnline && (
                                <button
                                  type="button"
                                  disabled={isBaking || isBusy || flushing}
                                  onClick={async () => {
                                    setBusyHash(item.signatureHash);
                                    try {
                                      await onFlushBakeQueueToAntigravity([item.signatureHash]);
                                    } finally {
                                      setBusyHash(null);
                                    }
                                  }}
                                  className="action-cell action-cell--cyan py-1.5 px-2.5 text-[11px] disabled:opacity-40"
                                >
                                  ANTIGRAVITY -&gt;
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={async () => {
                                  setBusyHash(item.signatureHash);
                                  try {
                                    await onArchiveBakeQueueItem(item);
                                  } finally {
                                    setBusyHash(null);
                                  }
                                }}
                                className="action-cell action-cell--crimson py-1.5 px-2.5 text-[11px] disabled:opacity-40"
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
                                className="action-cell py-1.5 px-2.5 text-[11px] disabled:opacity-40"
                              >
                                DEQUEUE [-]
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-wrap gap-1">
                            {resolvedGarments.map((g) => (
                              <span
                                key={g.id}
                                className="border border-[var(--border-grid)] bg-[var(--bg-panel)] px-2 py-0.5 text-[10px] uppercase tracking-[0.04em] text-[var(--ink-secondary)]"
                              >
                                {g.name}
                              </span>
                            ))}
                          </div>

                          <p className="text-[11px] text-[var(--ink-muted)] border-t border-[var(--border-grid)] pt-2 line-clamp-2">
                            {item.prompt}
                          </p>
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

"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { StarterTriptychPanel } from "@/components/queues/StarterTriptychPanel";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import type {
  CalibrationLaneId,
  ColorFamily,
  EnrichmentItemDraft,
  EnrichmentJobRecord,
  EnrichmentSegmentationMethod,
  EnrichmentWorkerHealth,
  FitSilhouette,
  Garment,
  GarmentCategory,
  PatternType,
  StylePackId,
  VisionRetagQueueState,
} from "@/types";

interface OnboardingEnrichmentViewProps {
  stylePack: StylePackId;
  onCommitted: () => Promise<void>;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onViewWardrobe?: () => void;
}

const CATEGORIES: Array<{ id: GarmentCategory; label: string }> = [
  { id: "shirt", label: "Shirt / Blouse" },
  { id: "polo_tee", label: "Polo / Tee" },
  { id: "dress_jumpsuit", label: "Dress / Jumpsuit" },
  { id: "skirt", label: "Skirt" },
  { id: "knitwear", label: "Knitwear" },
  { id: "blazer_suit", label: "Blazer / Suit" },
  { id: "outerwear", label: "Outerwear" },
  { id: "trousers", label: "Trousers" },
  { id: "footwear", label: "Footwear" },
  { id: "accessory", label: "Accessory" },
];

const COLOR_FAMILIES: ColorFamily[] = [
  "white",
  "cream_stone",
  "grey",
  "charcoal",
  "black",
  "navy",
  "light_blue",
  "mid_blue",
  "green",
  "olive",
  "brown",
  "tan_camel",
  "burgundy_plum",
  "pink",
  "rust_terracotta",
  "multi",
];

const PATTERNS: PatternType[] = [
  "solid",
  "micro_houndstooth",
  "medium_houndstooth",
  "fine_stripe",
  "bold_stripe",
  "pinstripe_chalk",
  "check_plaid",
  "textured_weave",
  "graphic_print",
  "patchwork",
];

const SILHOUETTES: FitSilhouette[] = [
  "regular_tailored",
  "boot_friendly_straight_wide",
  "slim_tapered",
  "relaxed_casual",
  "na",
];

const CARE_LEVELS: Garment["careLevel"][] = [
  "non_iron",
  "low_crease",
  "needs_iron",
  "dry_clean_only",
  "wipe_brush",
];

function isJobActive(job: EnrichmentJobRecord | null): boolean {
  if (!job) return false;
  return (
    job.status === "queued" ||
    job.status === "normalizing" ||
    job.status === "tagging" ||
    job.status === "segmenting" ||
    job.status === "committing"
  );
}

export function OnboardingEnrichmentView({
  stylePack,
  onCommitted,
  onOpenCalibrator,
  onViewWardrobe,
}: OnboardingEnrichmentViewProps) {
  const { openLightbox } = useImageLightbox();
  const jobsPoller = useSharedJobsPoller();

  const [workerHealth, setWorkerHealth] = useState<EnrichmentWorkerHealth | null>(null);
  const [jobs, setJobs] = useState<EnrichmentJobRecord[]>([]);
  const [retagQueue, setRetagQueue] = useState<VisionRetagQueueState | null>(null);
  const [triptychRefreshVersion, setTriptychRefreshVersion] = useState(0);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [dragOver, setDragOver] = useState(false);
  const [selectedZip, setSelectedZip] = useState<File | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [enableVlm, setEnableVlm] = useState(true);
  const [segMethod, setSegMethod] = useState<EnrichmentSegmentationMethod>("auto");
  const [maxZipMb, setMaxZipMb] = useState(95);
  const [submitting, setSubmitting] = useState(false);

  const [busyItemKey, setBusyItemKey] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeJob =
    jobs.find((j) => j.jobId === selectedJobId) || jobs[0] || null;

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/enrichment", { cache: "no-store" });
      if (res.status === 401) {
        window.location.assign("/login");
        return;
      }
      const data = await res.json();
      if (data?.ok) {
        setWorkerHealth(data.workerHealth || null);
        if (typeof data.maxZipMb === "number" && data.maxZipMb > 0) {
          setMaxZipMb(data.maxZipMb);
        }
        if (data.retagQueue) setRetagQueue(data.retagQueue);
        const list: EnrichmentJobRecord[] = Array.isArray(data.jobs) ? data.jobs : [];
        setJobs(list);
        setSelectedJobId((cur) =>
          cur && list.some((j) => j.jobId === cur) ? cur : list[0]?.jobId || null
        );
      }
    } catch {
      // ignore transient poll error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  const enrichmentQueueSig = (jobsPoller?.jobs || [])
    .filter((j) => j.type.startsWith("enrichment.") || j.type === "retag.batch")
    .map((j) => `${j.id}:${j.status}:${j.stage}:${j.progressDone}:${j.updatedAtMs}`)
    .join("|");
  const prevEnrichmentSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevEnrichmentSigRef.current === null) {
      prevEnrichmentSigRef.current = enrichmentQueueSig;
      return;
    }
    if (prevEnrichmentSigRef.current === enrichmentQueueSig) return;
    prevEnrichmentSigRef.current = enrichmentQueueSig;
    void fetchState();
  }, [enrichmentQueueSig, fetchState]);

  function handlePickedFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const arr = Array.from(fileList);
    const zip = arr.find((f) => f.name.toLowerCase().endsWith(".zip"));
    if (zip) {
      if (zip.size > maxZipMb * 1024 * 1024) {
        setSelectedZip(null);
        setSelectedFiles([]);
        setError(`ZIP archive exceeds the ${maxZipMb} MB upload limit. Split large photo batches into 2 ZIPs.`);
        return;
      }
      setSelectedZip(zip);
      setSelectedFiles([]);
      setError(null);
    } else {
      const imgs = arr.filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp)$/i.test(f.name));
      if (imgs.length === 0) {
        setSelectedZip(null);
        setSelectedFiles([]);
        setError("No supported JPEG, PNG, WebP, or ZIP files selected.");
        return;
      }
      const oversized = imgs.find((f) => f.size > 15 * 1024 * 1024);
      if (oversized) {
        setSelectedZip(null);
        setSelectedFiles([]);
        setError(`"${oversized.name}" exceeds the 15 MB per-photo upload limit.`);
        return;
      }
      setSelectedZip(null);
      setSelectedFiles(imgs.slice(0, 60));
      setError(
        imgs.length > 60
          ? `Selected ${imgs.length} images; staged the first 60 (maximum per batch).`
          : null
      );
    }
  }

  async function handleStartBatch(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedZip && selectedFiles.length === 0) {
      setError("Select a ZIP archive or one or more garment photos first.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const fd = new FormData();
      if (selectedZip) {
        fd.append("zip", selectedZip);
      } else {
        for (const f of selectedFiles) {
          fd.append("files", f);
        }
      }
      fd.append("enableVlm", enableVlm ? "1" : "0");
      fd.append("segMethod", segMethod);

      const res = await fetch("/api/enrichment", {
        method: "POST",
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data?.job) {
        setError(data?.error || `Upload failed (HTTP ${res.status})`);
        return;
      }
      setSelectedZip(null);
      setSelectedFiles([]);
      setSelectedJobId(data.job.jobId);
      await fetchState();
      void jobsPoller?.refreshNow();
      setNotice("Enrichment job started.");
    } catch {
      setError("Network error launching enrichment batch.");
    } finally {
      setSubmitting(false);
    }
  }

  async function runJobAction(payload: Record<string, unknown>, busyKey?: string) {
    if (busyKey) setBusyItemKey(busyKey);
    setError(null);
    try {
      const res = await fetch("/api/enrichment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || `Action failed (HTTP ${res.status})`);
        return null;
      }
      if (data.retagQueue) {
        setRetagQueue(data.retagQueue);
      }
      if (Array.isArray(data.jobs)) {
        setJobs(data.jobs);
      } else if (data.job) {
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.jobId === data.job.jobId);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = data.job;
            return copy;
          }
          return [data.job, ...prev];
        });
      } else {
        await fetchState();
      }
      if (payload.action && payload.action !== "update_item") {
        void jobsPoller?.refreshNow();
      }
      return data;
    } catch {
      setError("Network error talking to enrichment API.");
      return null;
    } finally {
      if (busyKey) setBusyItemKey(null);
    }
  }

  async function patchDraftItem(
    jobId: string,
    itemId: string,
    patch: Partial<EnrichmentItemDraft>
  ) {
    // Optimistic local state update for responsive form editing
    setJobs((prev) =>
      prev.map((j) =>
        j.jobId !== jobId
          ? j
          : {
              ...j,
              items: j.items.map((it) => (it.itemId === itemId ? { ...it, ...patch } : it)),
            }
      )
    );
    await runJobAction({ action: "update_item", jobId, itemId, patch });
  }

  async function handleCommitJob() {
    if (!activeJob) return;
    setCommitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await runJobAction({ action: "commit_job", jobId: activeJob.jobId });
      if (res?.ok) {
        const count = Array.isArray(res.garments) ? res.garments.length : 0;
        setNotice(`Committed ${count} garments directly into your wardrobe & MediaStore.`);
        setTriptychRefreshVersion((v) => v + 1);
        await onCommitted();
      }
    } finally {
      setCommitting(false);
    }
  }

  async function handleBatchRetagDrafts() {
    if (!activeJob) return;
    setNotice(null);
    const res = await runJobAction(
      { action: "retag_job", jobId: activeJob.jobId },
      `retag:${activeJob.jobId}`
    );
    if (res?.ok) {
      if (res.async) {
        setNotice("Vision AI re-tag queued for this batch...");
      } else {
        setNotice(
          `Re-tagged ${res.retagCount || 0} item(s) via ${res.modelUsed || "Vision AI"}${
            res.retagError ? ` (${res.retagError})` : ""
          }.`
        );
      }
    }
  }

  const includedCount = activeJob
    ? activeJob.items.filter((i) => i.included && !i.committedGarmentId).length
    : 0;
  const fallbackDraftCount = activeJob
    ? activeJob.items.filter((i) => i.tagSource === "fallback").length
    : 0;

  return (
    <div className="space-y-4">
      {/* 1. Uploader & Pipeline Controls */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">
              BULK CLOSET ENRICHMENT // ZIP + CONTACT SHEETS + STUDIO CUTOUTS
            </span>
            <span className="dymo-punch">
              [PACK: {stylePack.toUpperCase()} · WORKER:{" "}
              {workerHealth?.ok
                ? workerHealth.onnxEnabled
                  ? "ONLINE (ONNX + OKLAB)"
                  : "ONLINE (OKLAB CPU)"
                : "OFFLINE"}
              ]
            </span>
          </div>

          <form onSubmit={handleStartBatch} className="p-4 sm:p-5 space-y-4">
            {workerHealth && !workerHealth.ok && (
              <div className="border border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] px-3 py-2 text-xs text-[var(--signal-orange)]">
                WORKER OFFLINE // {workerHealth.error || workerHealth.workerUrl || "Worker unavailable"} — start{" "}
                <code>docker compose up enrichment-worker</code> or local uvicorn worker on port 8090
                to normalize &amp; segment batches.
              </div>
            )}
            {error && (
              <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]">
                ERROR // {error}
              </div>
            )}
            {notice && (
              <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 text-xs text-[var(--ink-primary)]">
                OK // {notice}
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                handlePickedFiles(e.dataTransfer.files);
              }}
              className={`chamber-halftone p-5 text-center space-y-2 ${
                dragOver
                  ? "border-2 border-[var(--ink-primary)] bg-[var(--signal-primary-tint)]"
                  : ""
              }`}
            >
              <div className="text-xs font-bold uppercase tracking-[0.06em]">
                DROP GARMENT ZIP ARCHIVE OR MULTIPLE PHOTOS HERE
              </div>
              <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
                EXIF ORIENTATION + 3×3 CONTACT SHEETS + AI VISION TAGGING + 800×960 TRANSPARENT
                CUTOUTS + 3-CLUSTER OKLCH SWATCHES (MAX 60 ITEMS)
              </p>
              <div className="pt-1 flex flex-wrap items-center justify-center gap-3">
                <label className="action-cell action-cell--volt px-4 py-2 text-xs cursor-pointer">
                  CHOOSE ZIP OR PHOTOS
                  <input
                    type="file"
                    multiple
                    accept=".zip,image/jpeg,image/png,image/webp"
                    onChange={(e) => {
                      handlePickedFiles(e.target.files);
                      e.currentTarget.value = "";
                    }}
                    className="hidden"
                  />
                </label>
                {selectedZip && (
                  <span className="text-xs font-semibold text-[var(--signal-primary-ink)]">
                    ZIP: {selectedZip.name} ({(selectedZip.size / (1024 * 1024)).toFixed(1)} MB)
                  </span>
                )}
                {selectedFiles.length > 0 && (
                  <span className="text-xs font-semibold text-[var(--signal-primary-ink)]">
                    {selectedFiles.length} IMAGE(S) STAGED
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableVlm}
                    onChange={(e) => setEnableVlm(e.target.checked)}
                    className="accent-[var(--signal-primary)]"
                  />
                  <span className="text-[0.6875rem] uppercase font-semibold">
                    AI VISION AUTO-TAG (3×3 SHEETS · ROTATE &amp; DEDUP)
                  </span>
                </label>

                <div className="inline-flex items-center gap-1.5">
                  <span className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">CUTOUT:</span>
                  <select
                    value={segMethod}
                    onChange={(e) => setSegMethod(e.target.value as EnrichmentSegmentationMethod)}
                    className="telemetry-input px-2 py-1 text-[0.6875rem] uppercase"
                  >
                    <option value="auto">AUTO (ONNX -&gt; OKLAB)</option>
                    <option value="oklab">FAST OKLAB MATTE</option>
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting || (!selectedZip && selectedFiles.length === 0)}
                className="action-cell action-cell--volt px-5 py-2 text-xs font-bold disabled:opacity-40"
              >
                {submitting ? (
                  <HeimdallActionBusy label="STARTING PIPELINE" tone="volt" />
                ) : (
                  "START ENRICHMENT PIPELINE ->"
                )}
              </button>
            </div>
          </form>
        </div>
      </section>

      {loading && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-3 sm:p-4">
            <HeimdallModuleLoader
              compact
              label="LOADING ENRICHMENT QUEUE"
              detail="READING CV SIDECAR JOBS"
            />
          </div>
        </section>
      )}

      {/* 2. Job Selector & Progress Bar */}
      {!loading && jobs.length > 0 && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-3 sm:p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {jobs.slice(0, 6).map((j) => (
                  <button
                    key={j.jobId}
                    type="button"
                    aria-selected={activeJob?.jobId === j.jobId}
                    onClick={() => setSelectedJobId(j.jobId)}
                    className="tab-secondary px-2.5 py-1 border border-[var(--border-strong)] text-[0.625rem] font-semibold uppercase"
                  >
                    {j.jobId.slice(-6).toUpperCase()} · {j.status.toUpperCase()} ({j.totalItems})
                  </button>
                ))}
              </div>

              {activeJob && (
                <div className="flex items-center gap-1.5">
                  {activeJob.status === "failed" && activeJob.items.length > 0 && (
                    <button
                      type="button"
                      disabled={busyItemKey !== null || submitting || committing}
                      onClick={() =>
                        runJobAction(
                          { action: "resume_job", jobId: activeJob.jobId },
                          `resume:${activeJob.jobId}`
                        )
                      }
                      className="action-cell action-cell--volt px-2.5 py-1 text-[0.625rem] disabled:opacity-40"
                    >
                      {busyItemKey === `resume:${activeJob.jobId}` ? (
                        <HeimdallActionBusy label="RESUMING" tone="volt" />
                      ) : (
                        "RESUME JOB"
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyItemKey !== null || submitting || committing}
                    onClick={() =>
                      runJobAction(
                        { action: "delete_job", jobId: activeJob.jobId },
                        `del:${activeJob.jobId}`
                      )
                    }
                    className="action-cell action-cell--crimson px-2.5 py-1 text-[0.625rem] disabled:opacity-40"
                  >
                    {busyItemKey === `del:${activeJob.jobId}` ? (
                      <HeimdallActionBusy label="DELETING" tone="volt" />
                    ) : (
                      "DELETE JOB"
                    )}
                  </button>
                </div>
              )}
            </div>

            {activeJob && (
              <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold uppercase text-[var(--signal-primary-ink)]">
                    [{activeJob.status.toUpperCase()}] {activeJob.stageLabel}
                  </span>
                  <span className="text-[0.6875rem] text-[var(--ink-secondary)] tabular-nums">
                    {activeJob.processedItems}/{activeJob.totalItems} PROCESSED
                  </span>
                </div>
                {isJobActive(activeJob) && (
                  <div className="w-full h-1.5 bg-[var(--border-grid)] overflow-hidden">
                    <div
                      className="h-full bg-[var(--ink-primary)]"
                      style={{
                        width: `${Math.max(
                          8,
                          Math.round(
                            (activeJob.processedItems / Math.max(1, activeJob.totalItems)) * 100
                          )
                        )}%`,
                      }}
                    />
                  </div>
                )}
                {activeJob.error && (
                  <div className="text-[0.6875rem] text-[var(--signal-crimson)]">{activeJob.error}</div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 3. Interactive Review & Confirm Grid */}
      {activeJob && activeJob.status === "awaiting_review" && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">
                REVIEW &amp; CONFIRM GRID ({includedCount}/{activeJob.items.length} INCLUDED)
              </span>
              <span className="dymo-punch">[ROTATE · DEDUP · EDIT BEFORE COMMIT]</span>
            </div>

            {(activeJob.vlmWarning || fallbackDraftCount > 0) && (
              <div className="px-3.5 py-2.5 border-b border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--signal-orange)]">
                <div>
                  <strong>VISION FALLBACK QUEUED ({fallbackDraftCount} ITEM{fallbackDraftCount === 1 ? "" : "S"}) //</strong>{" "}
                  {activeJob.vlmWarning || "Items used fallback defaults and were added to your Vision Re-Tag Queue."}
                  {retagQueue && retagQueue.items.length > 0
                    ? ` (${retagQueue.items.length} total in queue)`
                    : ""}
                </div>
                <button
                  type="button"
                  disabled={busyItemKey === `retag:${activeJob.jobId}`}
                  onClick={() => void handleBatchRetagDrafts()}
                  className="action-cell action-cell--volt px-3 py-1.5 text-[0.6875rem] font-bold"
                >
                  {busyItemKey === `retag:${activeJob.jobId}` ? (
                    <HeimdallActionBusy label="RE-TAGGING SHEETS" tone="volt" />
                  ) : (
                    `BATCH RE-RUN VISION AI (${fallbackDraftCount}) ->`
                  )}
                </button>
              </div>
            )}

            <div className="p-3 sm:p-4 border-b border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2 bg-[var(--bg-void)]">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    for (const it of activeJob.items) {
                      if (!it.included && !it.isDuplicateOf) {
                        void patchDraftItem(activeJob.jobId, it.itemId, { included: true });
                      }
                    }
                  }}
                  className="action-cell px-2.5 py-1 text-[0.625rem]"
                >
                  SELECT NON-DUPES
                </button>
                <span className="text-[0.6875rem] text-[var(--ink-secondary)]">
                  ALL CUTOUTS SAVED AS 800×960 TRANSPARENT WEBP ON COMMIT.
                </span>
              </div>

              <button
                type="button"
                disabled={committing || includedCount === 0}
                onClick={handleCommitJob}
                className="action-cell action-cell--volt px-4 py-2 text-xs font-bold disabled:opacity-40"
              >
                {committing ? (
                  <HeimdallActionBusy label="COMMITTING" tone="volt" />
                ) : (
                  `COMMIT ${includedCount} ITEM${includedCount === 1 ? "" : "S"} TO CLOSET ->`
                )}
              </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-[1px] bg-[var(--border-grid)]">
              {activeJob.items.map((item) => {
                const cardUrl = `/api/media/${item.stagingCardPath}?v=${item.imageVersion}`;
                const cutoutUrl = `/api/media/${item.stagingCutoutPath}?v=${item.imageVersion}`;
                const rotating = busyItemKey === `rot:${item.itemId}`;
                const resegmenting = busyItemKey === `seg:${item.itemId}`;

                return (
                  <div
                    key={`${activeJob.jobId}:${item.itemId}`}
                    className={`bg-[var(--bg-panel)] p-3.5 sm:p-4 space-y-3 ${
                      !item.included ? "opacity-60" : ""
                    }`}
                  >
                    {/* Header strip */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-[0.625rem] font-semibold uppercase">
                        <span className="border border-[var(--border-strong)] px-1.5 py-0.5 text-[var(--signal-primary-ink)]">
                          {item.cellLabel}
                        </span>
                        <span className="text-[var(--ink-secondary)] truncate max-w-[160px]">
                          {item.originalFilename}
                        </span>
                        {item.deltaFromPrevSec !== null && item.deltaFromPrevSec <= 15 && (
                          <span className="border border-[var(--signal-cyan)] px-1.5 py-0.5 text-[var(--signal-cyan)]">
                            BURST +{item.deltaFromPrevSec}S
                          </span>
                        )}
                        {item.isDuplicateOf && (
                          <span className="border border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] px-1.5 py-0.5 text-[var(--signal-orange)]">
                            DUPE OF {item.isDuplicateOf}
                          </span>
                        )}
                        {item.isMultiItemPhoto && (
                          <span className="border border-[var(--signal-orange)] px-1.5 py-0.5 text-[var(--signal-orange)]">
                            MULTI-ITEM
                          </span>
                        )}
                        {item.tagSource === "fallback" ? (
                          <span className="border border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] px-1.5 py-0.5 text-[var(--signal-orange)]">
                            FALLBACK QUEUED
                          </span>
                        ) : (
                          <span className="border border-[var(--signal-primary-ink)] px-1.5 py-0.5 text-[var(--signal-primary-ink)]">
                            VISION AI
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={rotating || resegmenting}
                          onClick={() =>
                            runJobAction(
                              { action: "rotate_item", jobId: activeJob.jobId, itemId: item.itemId, deltaCw: 90 },
                              `rot:${item.itemId}`
                            )
                          }
                          className="action-cell px-2 py-1 text-[0.625rem]"
                        >
                          {rotating ? "[...]" : "↻ 90°"}
                        </button>
                        <button
                          type="button"
                          disabled={rotating || resegmenting}
                          onClick={() =>
                            runJobAction(
                              {
                                action: "resegment_item",
                                jobId: activeJob.jobId,
                                itemId: item.itemId,
                                method: item.segmentationMethod === "onnx" ? "oklab" : "auto",
                              },
                              `seg:${item.itemId}`
                            )
                          }
                          title="Re-run studio cutout segmentation"
                          className="action-cell px-2 py-1 text-[0.625rem]"
                        >
                          {resegmenting ? "[...]" : "RE-SEG"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              included: !item.included,
                            })
                          }
                          className={`action-cell px-2 py-1 text-[0.625rem] ${
                            item.included ? "action-cell--volt" : "action-cell--crimson"
                          }`}
                        >
                          {item.included ? "[INCLUDED]" : "[SKIPPED]"}
                        </button>
                      </div>
                    </div>

                    {/* Side-by-side Original vs 800x960 Transparent Cutout */}
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          openLightbox({
                            src: cardUrl,
                            alt: `${item.name} (Original)`,
                            title: item.name,
                            subtitle: `ORIGINAL NORMALIZED CARD · ${item.originalFilename}`,
                            badge: "ENRICH // CARD",
                            surface: "dark",
                          })
                        }
                        className="aspect-[4/5] border border-[var(--border-grid)] bg-[var(--bg-void)] p-1.5 flex items-center justify-center overflow-hidden cursor-zoom-in"
                      >
                        <img
                          src={cardUrl}
                          alt={`${item.name} card`}
                          className="max-h-full max-w-full object-contain"
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          openLightbox({
                            src: cutoutUrl,
                            alt: `${item.name} (Cutout)`,
                            title: item.name,
                            subtitle: `800×960 CUTOUT (${item.segmentationMethod.toUpperCase()}) · FG ${(
                              item.fgRatio * 100
                            ).toFixed(0)}%`,
                            badge: "ENRICH // CUTOUT",
                            surface: "light",
                          })
                        }
                        className="relative aspect-[4/5] specimen-well border border-[var(--border-grid)] p-1.5 flex items-center justify-center overflow-hidden cursor-zoom-in"
                      >
                        <img
                          src={cutoutUrl}
                          alt={`${item.name} cutout`}
                          className="max-h-full max-w-full object-contain cutout-multiply"
                        />
                        <div className="absolute bottom-1 right-1 flex items-center gap-1 bg-[#090A0D]/90 border border-[var(--border-strong)] px-1.5 py-0.5 text-[0.5625rem] text-[#ECEEE9]">
                          <span>{item.segmentationMethod.toUpperCase()}</span>
                          {(item.swatches.length ? item.swatches.slice(0, 3) : [{ hex: item.dominantHex }]).map(
                            (sw, i) => (
                              <span
                                key={i}
                                className="w-2.5 h-2.5 border border-[#ECEEE9]/40"
                                style={{ backgroundColor: sw.hex }}
                              />
                            )
                          )}
                        </div>
                      </button>
                    </div>

                    {/* Editable Garment Metadata */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[0.6875rem]">
                      <div className="col-span-2">
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">NAME</label>
                        <input
                          key={`${item.itemId}:name:${item.name}`}
                          defaultValue={item.name}
                          onBlur={(e) => {
                            if (e.target.value.trim() !== item.name) {
                              void patchDraftItem(activeJob.jobId, item.itemId, {
                                name: e.target.value.trim(),
                              });
                            }
                          }}
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        />
                      </div>
                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">PRICE (€)</label>
                        <input
                          key={`${activeJob.jobId}:${item.itemId}:price:${item.costEur ?? ""}`}
                          type="number"
                          min={0}
                          defaultValue={item.costEur ?? ""}
                          onBlur={(e) => {
                            const val = e.target.value.trim();
                            const parsed = val ? Number(val) : null;
                            if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) {
                              e.currentTarget.value = item.costEur !== null ? String(item.costEur) : "";
                              return;
                            }
                            if (parsed !== item.costEur) {
                              void patchDraftItem(activeJob.jobId, item.itemId, { costEur: parsed });
                            }
                          }}
                          className="telemetry-input w-full px-2 py-1 text-xs tabular-nums"
                        />
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">CATEGORY</label>
                        <select
                          value={item.category}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              category: e.target.value as GarmentCategory,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        >
                          {CATEGORIES.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">SUBCATEGORY</label>
                        <input
                          key={`${item.itemId}:sub:${item.category}:${item.subcategory}`}
                          defaultValue={item.subcategory}
                          onBlur={(e) => {
                            if (e.target.value.trim() !== item.subcategory) {
                              void patchDraftItem(activeJob.jobId, item.itemId, {
                                subcategory: e.target.value.trim(),
                              });
                            }
                          }}
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        />
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">COLOR FAMILY</label>
                        <select
                          value={item.colorFamily}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              colorFamily: e.target.value as ColorFamily,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        >
                          {COLOR_FAMILIES.map((cf) => (
                            <option key={cf} value={cf}>
                              {cf}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">PATTERN</label>
                        <select
                          value={item.pattern}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              pattern: e.target.value as PatternType,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        >
                          {PATTERNS.map((p) => (
                            <option key={p} value={p}>
                              {p}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">SILHOUETTE</label>
                        <select
                          value={item.fitSilhouette}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              fitSilhouette: e.target.value as FitSilhouette,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        >
                          {SILHOUETTES.map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">CARE LEVEL</label>
                        <select
                          value={item.careLevel}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              careLevel: e.target.value as Garment["careLevel"],
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs"
                        >
                          {CARE_LEVELS.map((cl) => (
                            <option key={cl} value={cl}>
                              {cl}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">
                          FORMALITY (1–5)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={5}
                          value={item.formality}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              formality: Number(e.target.value) || 3,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs tabular-nums"
                        />
                      </div>

                      <div>
                        <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">
                          WARMTH (1–5)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={5}
                          value={item.warmth}
                          onChange={(e) =>
                            void patchDraftItem(activeJob.jobId, item.itemId, {
                              warmth: Number(e.target.value) || 3,
                            })
                          }
                          className="telemetry-input w-full px-2 py-1 text-xs tabular-nums"
                        />
                      </div>

                      <div className="flex items-end gap-3 pb-1">
                        <label className="inline-flex items-center gap-1 cursor-pointer text-[0.625rem]">
                          <input
                            type="checkbox"
                            checked={item.officeFriendly}
                            onChange={(e) =>
                              void patchDraftItem(activeJob.jobId, item.itemId, {
                                officeFriendly: e.target.checked,
                              })
                            }
                            className="accent-[var(--signal-primary)]"
                          />
                          OFFICE
                        </label>
                        <label className="inline-flex items-center gap-1 cursor-pointer text-[0.625rem]">
                          <input
                            type="checkbox"
                            checked={item.suede}
                            onChange={(e) =>
                              void patchDraftItem(activeJob.jobId, item.itemId, {
                                suede: e.target.checked,
                              })
                            }
                            className="accent-[var(--signal-primary)]"
                          />
                          SUEDE
                        </label>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Step 2: Automated 3-Up Starter Triptych Baker & Taste Calibration Seeder */}
      <StarterTriptychPanel
        mode="onboarding"
        viewKey="closet.onboarding"
        refreshVersion={triptychRefreshVersion}
        onLookbooksGenerated={onCommitted}
        onOpenCalibrator={onOpenCalibrator}
        onViewWardrobe={onViewWardrobe}
      />
    </div>
  );
}

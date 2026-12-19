"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import {
  TRIPTYCH_BAKER_UNIT,
  resolveFoldDisposition,
  type FoldViewKey,
} from "@/shared/foldability";
import type {
  CalibrationLaneId,
  EnrichmentWorkerHealth,
  StyleLaneId,
  TriptychJobRecord,
  TriptychPreviewSummary,
} from "@/types";

interface TriptychQuotaPayload {
  usedShared: number;
  usedByok: number;
  effectiveCap: number;
  remainingShared: number;
  keySource: "byok" | "shared" | "none";
  canRender: boolean;
  blockedReason?: string;
}

interface StarterTriptychPanelProps {
  mode?: "onboarding" | "queue_hub";
  /** Placement view key; the host decides presence and the initial disclosure state. */
  viewKey: FoldViewKey;
  bakeQueueCount?: number;
  refreshVersion?: number;
  onLookbooksGenerated?: () => Promise<void>;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onViewWardrobe?: () => void;
  onPackEligibilityChange?: (eligible: boolean) => void;
}

const LANE_SHORT_LABELS: Record<StyleLaneId, string> = {
  sharp_tailoring: "SHARP TAILORING",
  office_smart: "SMART OFFICE",
  evening_drinks: "EVENING DRINKS",
  casual_weekend: "CASUAL WEEKEND",
};

export function StarterTriptychPanel({
  mode = "onboarding",
  viewKey,
  bakeQueueCount = 0,
  refreshVersion = 0,
  onLookbooksGenerated,
  onOpenCalibrator,
  onViewWardrobe,
  onPackEligibilityChange,
}: StarterTriptychPanelProps) {
  const { openLightbox } = useImageLightbox();

  const [tripletCount, setTripletCount] = useState<number>(3);
  const [useProfileRef, setUseProfileRef] = useState<boolean>(true);
  const [hasProfileRef, setHasProfileRef] = useState<boolean>(false);
  const [workerHealth, setWorkerHealth] = useState<EnrichmentWorkerHealth | null>(null);
  const [quota, setQuota] = useState<TriptychQuotaPayload | null>(null);
  const [preview, setPreview] = useState<TriptychPreviewSummary | null>(null);
  const [jobs, setJobs] = useState<TriptychJobRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [uploadingRef, setUploadingRef] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const activeJob = jobs[0] || null;
  const isRunning =
    activeJob?.status === "queued" || activeJob?.status === "running";
  const foldDisposition = resolveFoldDisposition(viewKey, TRIPTYCH_BAKER_UNIT);
  const foldJobBadge = activeJob
    ? activeJob.status === "running"
      ? `JOB RUNNING ${Math.min(activeJob.completedTriplets + 1, activeJob.totalTriplets)}/${activeJob.totalTriplets}`
      : activeJob.status === "queued"
        ? "JOB QUEUED"
        : activeJob.status === "completed"
          ? "JOB COMPLETE"
          : activeJob.status === "quota_paused"
            ? "JOB PAUSED"
            : "JOB FAILED"
    : "JOB IDLE";
  const stateReqSeqRef = useRef(0);
  const packEligibilityCbRef = useRef(onPackEligibilityChange);
  packEligibilityCbRef.current = onPackEligibilityChange;
  const jobsPoller = useSharedJobsPoller();

  const fetchTriptychState = useCallback(
    async (
      count = tripletCount,
      opts?: { includePreview?: boolean; signal?: AbortSignal }
    ) => {
      const seq = ++stateReqSeqRef.current;
      const includePreview = opts?.includePreview !== false;
      let aborted = false;
      try {
        const res = await fetch(
          `/api/triptych?triplets=${count}${includePreview ? "" : "&preview=0"}`,
          {
            cache: "no-store",
            signal: opts?.signal,
          }
        );
        if (res.status === 401) {
          window.location.assign("/login");
          return;
        }
        if (!res.ok) {
          packEligibilityCbRef.current?.(false);
          return;
        }
        const data = await res.json().catch(() => null);
        if (seq !== stateReqSeqRef.current) return;
        if (data?.ok) {
          setWorkerHealth(data.workerHealth || null);
          setHasProfileRef(Boolean(data.hasProfileRef));
          packEligibilityCbRef.current?.(Boolean(data.canPackBakeQueue));
          setQuota(data.quota || null);
          if (includePreview) {
            setPreview(data.preview || null);
          }
          const nextJobs: TriptychJobRecord[] = Array.isArray(data.jobs) ? data.jobs : [];
          setJobs(nextJobs);
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          aborted = true;
        }
        // ignore transient poll error
      } finally {
        if (!aborted && seq === stateReqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [tripletCount]
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetchTriptychState(tripletCount, {
      includePreview: true,
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [fetchTriptychState, tripletCount, refreshVersion]);

  const triptychQueueSig = (jobsPoller?.jobs || [])
    .filter((j) => j.type === "triptych.run")
    .map((j) => `${j.id}:${j.status}:${j.stage}:${j.progressDone}:${j.updatedAtMs}`)
    .join("|");
  const prevTriptychSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevTriptychSigRef.current === null) {
      prevTriptychSigRef.current = triptychQueueSig;
      return;
    }
    if (prevTriptychSigRef.current === triptychQueueSig) return;
    prevTriptychSigRef.current = triptychQueueSig;
    void fetchTriptychState(tripletCount, { includePreview: false });
  }, [fetchTriptychState, triptychQueueSig, tripletCount]);

  // Trigger parent refresh and reload preview when active job transitions to completed or quota_paused
  const prevStatusRef = React.useRef<string | undefined>(activeJob?.status);
  useEffect(() => {
    const prev = prevStatusRef.current;
    const cur = activeJob?.status;
    prevStatusRef.current = cur;
    if (
      (prev === "queued" || prev === "running") &&
      (cur === "completed" || cur === "quota_paused")
    ) {
      void fetchTriptychState(tripletCount, { includePreview: true });
      void onLookbooksGenerated?.();
    }
  }, [activeJob?.status, fetchTriptychState, tripletCount, onLookbooksGenerated]);

  async function handleProfilePhotoUpload(file: File | null) {
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      setError("Likeness photo exceeds the 15 MB upload limit.");
      return;
    }
    setUploadingRef(true);
    setError(null);
    setNotice(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/profile/photo", {
        method: "POST",
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || "Could not upload likeness reference photo.");
        return;
      }
      setHasProfileRef(true);
      setUseProfileRef(true);
      setNotice("Likeness reference photo saved to encrypted tenant MediaStore.");
    } catch {
      setError("Network error uploading likeness photo.");
    } finally {
      setUploadingRef(false);
    }
  }

  async function handleStartStarterBake() {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/triptych", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start",
          tripletCount,
          useProfileRef,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || `Could not start triptych baker (HTTP ${res.status})`);
        return;
      }
      if (data.job) {
        setJobs((prev) => [data.job, ...prev.filter((j) => j.jobId !== data.job.jobId)]);
      }
      void jobsPoller?.refreshNow();
      const actualCount = Number(data.job?.totalTriplets || tripletCount);
      setNotice(
        `Dispatched ${actualCount} triptych${actualCount === 1 ? "" : "s"} (${actualCount * 3} full-body 9:16 lookbooks for ${actualCount} credit${actualCount === 1 ? "" : "s"}).`
      );
    } catch {
      setError("Network error starting triptych baker.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleBakeTopQueueTriplet() {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/triptych", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bake_queue_triplet",
          useProfileRef,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || `Could not batch-bake queue triplet (HTTP ${res.status})`);
        return;
      }
      if (data.job) {
        setJobs((prev) => [data.job, ...prev.filter((j) => j.jobId !== data.job.jobId)]);
      }
      void jobsPoller?.refreshNow();
      setNotice("Baking top 3 queued outfits as a single 16:9 triptych (1 credit -> 3 lookbooks)...");
    } catch {
      setError("Network error starting queue triptych.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResumeJob(jobId: string) {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/triptych", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume", jobId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || "Could not resume triptych job.");
        return;
      }
      if (data.job) {
        setJobs((prev) => [data.job, ...prev.filter((j) => j.jobId !== data.job.jobId)]);
        setNotice(
          `Resuming triptych job (${data.job.completedTriplets}/${data.job.totalTriplets} completed)...`
        );
      } else {
        await fetchTriptychState(tripletCount, { includePreview: false });
      }
      void jobsPoller?.refreshNow();
    } catch {
      setError("Network error resuming triptych job.");
    } finally {
      setSubmitting(false);
    }
  }

  const displayTriplets =
    activeJob &&
    (activeJob.status === "running" ||
      activeJob.status === "queued" ||
      activeJob.status === "completed" ||
      activeJob.status === "quota_paused" ||
      activeJob.status === "failed")
      ? activeJob.triplets
      : preview?.triplets || [];

  if (foldDisposition.presence === "absent") return null;

  const foldTitle =
    mode === "onboarding"
      ? "STEP 02 // 3-UP VISUAL-RECIPE TRIPTYCH BAKER & CALIBRATION SEEDER"
      : "SYS.TRIPTYCH // 3-UP BATCH LOOKBOOK BAKER (1 CREDIT = 3 PORTRAITS)";
  const foldLabel =
    mode === "onboarding"
      ? "Starter triptych baker and calibration seeder"
      : "3-Up Triptych Lookbook Accelerator";
  const foldQuotaLabel =
    quota?.keySource === "byok"
      ? "BYOK unlimited"
      : quota
        ? `${quota.remainingShared} of ${quota.effectiveCap} shared credits left`
        : "credits loading";
  const foldAccessibleLabel = `${foldLabel}. ${
    workerHealth?.ok ? "CV slicer online" : "CV slicer offline"
  }. ${foldJobBadge.toLowerCase()}. ${foldQuotaLabel}.`;

  return (
    <section className="swiss-grid">
      <FoldRegion
        key={viewKey}
        unitId={TRIPTYCH_BAKER_UNIT}
        label={foldAccessibleLabel}
        title={foldTitle}
        defaultOpen={foldDisposition.defaultOpen}
        className="swiss-cell swiss-cell--panel p-0 min-w-0"
        bodyClassName="p-4 sm:p-5 space-y-4"
        meta={
          <>
            <span
              className={`whitespace-nowrap border px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase tracking-[0.08em] ${
                workerHealth?.ok
                  ? "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                  : "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]"
              }`}
            >
              {workerHealth?.ok ? "CV SLICER ONLINE" : "CV SLICER OFFLINE"}
            </span>
            <span className="dymo-punch tabular-nums">
              {quota?.keySource === "byok"
                ? "[BYOK UNLIMITED]"
                : quota
                  ? `[${quota.remainingShared}/${quota.effectiveCap} CREDITS LEFT]`
                  : <HeimdallActionBusy label="SYNC" tone="cyan" />}
            </span>
            <span className="whitespace-nowrap border border-[var(--border-chassis)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              {foldJobBadge}
            </span>
          </>
        }
      >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[0.6875rem] uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
                2-IMAGE MULTIMODAL RECIPE SHEET -&gt; 16:9 RENDER -&gt; 3-TIER CV SEAM SLICER -&gt; R2
              </div>
              <h3 className="font-editorial font-normal text-xl sm:text-2xl text-[var(--ink-primary)] mt-0.5">
                {mode === "onboarding"
                  ? "Bake Starter Full-Body Lookbooks & Unlock Taste Duels"
                  : "3-Up Triptych Lookbook Accelerator"}
              </h3>
              <p className="text-xs text-[var(--ink-secondary)] mt-1">
                Composes 3 outfits into an annotated 1920×1080 Visual Recipe Sheet, generates one
                16:9 triptych (charging <strong>1 credit for 3 lookbooks</strong>), and slices
                head-to-shoe 720×1280 portraits directly into your private R2 MediaStore.
              </p>
            </div>

            {onViewWardrobe && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={onViewWardrobe}
                  className="action-cell px-3 py-1.5 text-[0.6875rem]"
                >
                  VIEW WARDROBE -&gt;
                </button>
              </div>
            )}
          </div>

          {/* Likeness Reference Gate & Controls */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
            <div className="lg:col-span-5 bg-[var(--bg-recessed)] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  SUBJECT LIKENESS REFERENCE
                </span>
                <span
                  className={`px-1.5 py-0.5 text-[0.5625rem] font-bold uppercase border ${
                    hasProfileRef
                      ? "border-[var(--signal-primary-ink)] text-[var(--signal-primary-ink)]"
                      : "border-[var(--signal-orange)] text-[var(--signal-orange)]"
                  }`}
                >
                  {hasProfileRef ? "PROFILE_REF READY" : "NO SELFIE YET"}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="action-cell px-2.5 py-1.5 text-[0.625rem] cursor-pointer">
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    disabled={uploadingRef}
                    onChange={(e) => {
                      const f = e.target.files?.[0] || null;
                      e.currentTarget.value = "";
                      void handleProfilePhotoUpload(f);
                    }}
                  />
                  <span>
                    {uploadingRef ? (
                      <HeimdallActionBusy label="UPLOADING" tone="volt" />
                    ) : hasProfileRef ? (
                      "REPLACE LIKENESS PHOTO"
                    ) : (
                      "UPLOAD LIKENESS PHOTO [+]"
                    )}
                  </span>
                </label>

                <label className="inline-flex items-center gap-1.5 text-[0.625rem] uppercase text-[var(--ink-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={!useProfileRef}
                    onChange={(e) => setUseProfileRef(!e.target.checked)}
                    className="accent-[var(--signal-primary)]"
                  />
                  ANONYMOUS EDITORIAL MANNEQUIN
                </label>
              </div>
            </div>

            {/* Batch Size & Calibration Seeding Readout */}
            <div className="lg:col-span-7 bg-[var(--bg-recessed)] p-3.5 flex flex-col justify-between gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {[2, 3, 4].map((n) => (
                    <button
                      key={n}
                      type="button"
                      aria-selected={tripletCount === n}
                      disabled={isRunning}
                      onClick={() => setTripletCount(n)}
                      className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em] border border-[var(--border-strong)]"
                    >
                      {n} TRIPLETS ({n * 3} LOOKS · {n} CR)
                    </button>
                  ))}
                </div>

                {preview && (
                  <span className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] tabular-nums">
                    COVERS <strong>{preview.uniqueGarmentsCovered}</strong>/
                    {preview.totalActiveGarments} PIECES ({preview.coveragePct}%)
                  </span>
                )}
              </div>

              {loading && !preview ? (
                <HeimdallModuleLoader
                  compact
                  label="CHECKING TRIPTYCH QUOTA"
                  detail="SYNCING CV SLICER & RECIPE PREVIEW"
                />
              ) : preview ? (
                <div className="flex flex-wrap items-center gap-1.5 text-[0.625rem]">
                  <span className="text-[var(--ink-muted)] uppercase">CALIBRATION LANES:</span>
                  {(Object.keys(LANE_SHORT_LABELS) as StyleLaneId[]).map((lane) => {
                    const unlocked = preview.lanesReadyAfter.includes(lane);
                    const newlyUnlocked =
                      unlocked && !preview.lanesReadyBefore.includes(lane);
                    return (
                      <span
                        key={lane}
                        className={`px-1.5 py-0.5 border uppercase font-semibold ${
                          newlyUnlocked
                            ? "border-[var(--signal-primary)] text-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)]"
                            : unlocked
                              ? "border-[var(--signal-cyan)] text-[var(--signal-cyan)]"
                              : "border-[var(--border-grid)] text-[var(--ink-muted)]"
                        }`}
                      >
                        {LANE_SHORT_LABELS[lane]} {newlyUnlocked ? "[+UNLOCKED]" : unlocked ? "[READY]" : ""}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>

          {error && (
            <div className="border border-[var(--signal-crimson)] bg-[var(--bg-void)] px-3 py-2 text-xs text-[var(--signal-crimson)]">
              ERR // {error}
            </div>
          )}
          {notice && (
            <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-3 py-2 text-xs text-[var(--signal-primary-ink)]">
              OK // {notice}
            </div>
          )}
          {activeJob &&
            (activeJob.status === "failed" || activeJob.status === "quota_paused") &&
            activeJob.error && (
              <div
                className={
                  activeJob.status === "failed"
                    ? "border border-[var(--signal-crimson)] bg-[var(--bg-void)] px-3 py-2 text-xs text-[var(--signal-crimson)]"
                    : "border border-[var(--signal-orange)] bg-[var(--bg-void)] px-3 py-2 text-xs text-[var(--signal-orange)]"
                }
              >
                {activeJob.status === "failed" ? "JOB FAILED // " : "JOB PAUSED // "}
                {activeJob.error}
              </div>
            )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={
                  loading ||
                  submitting ||
                  isRunning ||
                  !workerHealth?.ok ||
                  (quota ? !quota.canRender : false) ||
                  !preview ||
                  preview.tripletCount === 0
                }
                onClick={() => void handleStartStarterBake()}
                className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs font-bold disabled:opacity-50"
              >
                <span>
                  {isRunning
                    ? `[BAKING TRIPTYCHS ${activeJob?.completedTriplets || 0}/${activeJob?.totalTriplets || tripletCount}...]`
                    : `BAKE ${preview?.tripletCount || tripletCount} STARTER TRIPTYCHS (${(preview?.tripletCount || tripletCount) * 3} LOOKBOOKS) ->`}
                </span>
              </button>

              {bakeQueueCount >= 3 && (
                <button
                  type="button"
                  disabled={
                    submitting ||
                    isRunning ||
                    !workerHealth?.ok ||
                    (quota ? !quota.canRender : false)
                  }
                  onClick={() => void handleBakeTopQueueTriplet()}
                  className="action-cell action-cell--cyan px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  <span>BAKE TOP 3 QUEUED AS TRIPTYCH (1 CREDIT) -&gt;</span>
                </button>
              )}

              {activeJob &&
                (activeJob.status === "quota_paused" || activeJob.status === "failed") && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleResumeJob(activeJob.jobId)}
                    className="action-cell px-3 py-2 text-xs"
                  >
                    <span>RESUME JOB ({activeJob.completedTriplets}/{activeJob.totalTriplets}) -&gt;</span>
                  </button>
                )}
            </div>

            {!loading &&
              !isRunning &&
              (!workerHealth?.ok ||
                (quota ? !quota.canRender : false) ||
                !preview ||
                preview.tripletCount === 0) && (
                <div className="text-[0.6875rem] text-[var(--signal-orange)]">
                  {!workerHealth?.ok
                    ? `CV Slicer sidecar (:8090) is offline — start enrichment-worker to bake triptychs.${workerHealth?.error ? ` (${workerHealth.error})` : ""}`
                    : quota && !quota.canRender
                      ? quota.blockedReason || "0 shared credits remaining today (or configure BYOK in Settings)."
                      : "Requires at least 3 combinable outfits (Top/One-Piece + Bottom + Footwear) in your closet — commit a batch or run Vision Re-Tag first."}
                </div>
              )}

            {onOpenCalibrator &&
              ((activeJob && activeJob.unlockedCalibrationLanes.length > 0) ||
                (preview && preview.lanesReadyBefore.length > 0)) && (
                <button
                  type="button"
                  onClick={() =>
                    onOpenCalibrator(
                      activeJob?.unlockedCalibrationLanes[0] ?? preview?.lanesReadyBefore[0]
                    )
                  }
                  className="action-cell px-3.5 py-2 text-xs font-semibold"
                >
                  <span>LAUNCH 30S TASTE CALIBRATION -&gt;</span>
                </button>
              )}
          </div>

          {quota && !quota.canRender && quota.blockedReason && (
            <div className="text-[0.6875rem] text-[var(--signal-orange)] uppercase tracking-[0.04em]">
              GATEWAY NOTE: {quota.blockedReason}
            </div>
          )}

          {/* Planned / Active Triplet Matrix */}
          {displayTriplets.length > 0 && (
            <div className="space-y-3">
              {displayTriplets.map((triplet) => (
                <div
                  key={triplet.tripletIndex}
                  className="border border-[var(--border-grid)] bg-[var(--bg-void)]"
                >
                  <div className="px-3 py-1.5 border-b border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em]">
                    <span className="font-bold text-[var(--ink-primary)]">
                      TRIPLET 0{triplet.tripletIndex + 1} //{" "}
                      {triplet.lightingTheme === "evening_city"
                        ? "EVENING CITY LIGHTING"
                        : "DAYLIGHT STREET TAILORING"}
                    </span>
                    <span className="text-[var(--ink-secondary)] tabular-nums">
                      STATUS: <strong>{triplet.status.toUpperCase()}</strong>
                      {triplet.seamConfidence !== undefined
                        ? ` · SEAM CONF ${(triplet.seamConfidence * 100).toFixed(0)}%`
                        : ""}
                    </span>
                  </div>

                  {triplet.error && (
                    <div className="px-3 py-1.5 border-b border-[var(--border-grid)] bg-[var(--bg-void)] text-[0.6875rem] text-[var(--signal-crimson)]">
                      ERR // {triplet.error}
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)]">
                    {triplet.panels.map((panel) => (
                      <div
                        key={`${triplet.tripletIndex}-${panel.position}-${panel.signatureHash}`}
                        className="bg-[var(--bg-panel)] p-2.5 flex flex-col justify-between gap-2"
                      >
                        <div className="flex items-center justify-between gap-1 text-[0.625rem] uppercase">
                          <span className="font-semibold text-[var(--signal-primary-ink)]">
                            [{panel.position.toUpperCase()}] {panel.dayMode.replace(/_/g, " ")}
                          </span>
                          <span className="font-mono text-[var(--ink-secondary)]">
                            {panel.totalScore} PTS
                          </span>
                        </div>

                        {panel.lookbookUrl ? (
                          <button
                            type="button"
                            onClick={() =>
                              openLightbox({
                                src: panel.lookbookUrl!,
                                alt: panel.title,
                                title: panel.title,
                                subtitle: `${panel.dayMode.replace(/_/g, " ").toUpperCase()} · ${panel.totalScore} PTS`,
                                badge: `TRIPTYCH // ${panel.position.toUpperCase()} PANEL`,
                                surface: "dark",
                              })
                            }
                            className="aspect-[9/16] max-h-64 w-full bg-[var(--bg-void)] border border-[var(--border-grid)] overflow-hidden cursor-zoom-in"
                          >
                            <img
                              src={panel.lookbookUrl}
                              alt={panel.title}
                              className="w-full h-full object-cover object-top"
                            />
                          </button>
                        ) : (
                          <div className="grid grid-cols-2 gap-1 p-2 specimen-well border border-[var(--border-perf)] min-h-[120px] items-center">
                            {panel.cutoutImages.slice(0, 4).map((imgUrl, idx) => (
                              <img
                                key={idx}
                                src={imgUrl}
                                alt=""
                                className="h-14 w-auto mx-auto object-contain cutout-multiply"
                              />
                            ))}
                          </div>
                        )}

                        <div className="text-[0.6875rem] font-medium text-[var(--ink-primary)] truncate">
                          {panel.title}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
      </FoldRegion>
    </section>
  );
}

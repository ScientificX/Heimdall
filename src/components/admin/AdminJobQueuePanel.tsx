"use client";

import React, { useEffect, useMemo, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useJobsPoller, useSharedJobsPoller } from "@/hooks/useJobsPoller";
import type { JobPoolStats, JobStatus, PublicJobSummary } from "@/types";

/**
 * @module components/admin/AdminJobQueuePanel
 * OWNS: Admin Tab `04` unified SQLite job queue monitor (pool utilization, tenant filters, retry/resume/cancel).
 * COLLABORATORS: `src/app/admin/page.tsx`, `@/hooks/useJobsPoller`, `/api/jobs`
 * INVARIANTS & TRAPS: Reuses parent `JobsPollerProvider` when mounted inside `/admin`; calls `onInspectTrace` to jump to logs.
 * DEBUG TRIAGE: Stale pool counts or dead retry button -> `useSharedJobsPoller` / action handler.
 */

type StatusFilter = "all" | "active" | "failed" | "paused" | "completed";

interface AdminJobQueuePanelProps {
  active: boolean;
  onInspectTrace?: (traceId: string) => void;
}

const ACTIVE_SET = new Set<JobStatus>(["queued", "running", "waiting_external"]);

function statusBadgeCls(status: JobStatus): string {
  if (status === "running" || status === "waiting_external") {
    return "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]";
  }
  if (status === "queued") {
    return "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-primary)]";
  }
  if (status === "paused") {
    return "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]";
  }
  if (status === "failed" || status === "cancelled") {
    return "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]";
  }
  return "border-[var(--signal-volt)] bg-[var(--signal-volt-tint)] text-[var(--ink-primary)]";
}

function formatAge(createdAtMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - createdAtMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function AdminJobQueuePanel({ active, onInspectTrace }: AdminJobQueuePanelProps) {
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sharedPoller = useSharedJobsPoller();
  const localPoller = useJobsPoller({
    enabled: active && !sharedPoller,
    scope: "all",
    limit: 100,
  });
  const { jobs, pools, hasActive, loading, error, refreshNow } = sharedPoller ?? localPoller;
  const sharedRefreshNow = sharedPoller?.refreshNow;

  useEffect(() => {
    if (active && sharedRefreshNow) {
      void sharedRefreshNow();
    }
  }, [active, sharedRefreshNow]);

  const typedPools = pools as JobPoolStats[];

  const filteredJobs = useMemo(() => {
    return jobs.filter((job) => {
      if (filter === "active") return ACTIVE_SET.has(job.status) || job.status === "paused";
      if (filter === "failed") return job.status === "failed" || job.status === "cancelled";
      if (filter === "paused") return job.status === "paused";
      if (filter === "completed") return job.status === "completed";
      return true;
    });
  }, [filter, jobs]);

  async function runJobMutation(job: PublicJobSummary, action: "cancel" | "retry" | "resume") {
    setBusyJobId(`${job.id}:${action}`);
    setActionError(null);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !json?.ok) {
        setActionError(json?.error || `Job action '${action}' failed (HTTP ${res.status})`);
      }
      await refreshNow();
    } catch {
      setActionError(`Network error running '${action}' on ${job.id}`);
    } finally {
      setBusyJobId(null);
    }
  }

  return (
    <div className="space-y-4">
      {(error || actionError) && (
        <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-4 py-2 text-xs text-[var(--signal-crimson)]">
          ERROR // {actionError || error}
        </div>
      )}

      {/* Pool Capacity Strip */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">SYS.QUEUE // WORKER POOLS &amp; GLOBAL CAPS</span>
            <span className="dymo-punch">
              {hasActive ? "[LIVE 2S POLL]" : "[IDLE]"} · {jobs.length} JOBS
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-grid)]">
            {typedPools.map((p) => (
              <div key={p.pool} className="p-3 space-y-1.5 bg-[var(--bg-panel)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[0.6875rem] font-bold uppercase text-[var(--ink-primary)]">
                    {p.pool}
                  </span>
                  <span className="font-mono text-[0.6875rem] text-[var(--ink-secondary)]">
                    {p.running}/{p.maxGlobal} RUN
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1 text-[0.625rem] font-mono text-[var(--ink-secondary)]">
                  <span>Q:{p.queued}</span>
                  <span>EXT:{p.waitingExternal}</span>
                  <span>PAU:{p.paused}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Filter Toolbar & Job Matrix */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="p-3 border-b border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center border border-[var(--border-grid)] divide-x divide-[var(--border-grid)]">
              {(
                [
                  { id: "all", label: "ALL" },
                  { id: "active", label: "ACTIVE" },
                  { id: "paused", label: "PAUSED" },
                  { id: "failed", label: "FAILED" },
                  { id: "completed", label: "DONE" },
                ] as const
              ).map((item) => {
                const isSelected = filter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFilter(item.id)}
                    className={`px-3 py-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.06em] ${
                      isSelected
                        ? "bg-[var(--signal-volt)] text-[#090A0D]"
                        : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--bg-recessed)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => void refreshNow()}
              className="action-cell px-3 py-1.5 text-[0.6875rem] font-bold uppercase"
            >
              {loading ? <HeimdallActionBusy label="SYNCING" tone="cyan" /> : "REFRESH NOW"}
            </button>
          </div>

          {loading && jobs.length === 0 ? (
            <div className="p-4">
              <HeimdallModuleLoader compact label="LOADING JOB QUEUE" detail="READING JOBS.DB" />
            </div>
          ) : filteredJobs.length === 0 ? (
            <div className="p-5 text-xs font-mono text-[var(--ink-muted)] chamber-halftone">
              NO JOBS MATCHING FILTER [{filter.toUpperCase()}]
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                    <th className="py-2 px-3">Tenant</th>
                    <th className="py-2 px-3">Job / Stage</th>
                    <th className="py-2 px-3">Status</th>
                    <th className="py-2 px-3">Pri</th>
                    <th className="py-2 px-3">Progress</th>
                    <th className="py-2 px-3">Try</th>
                    <th className="py-2 px-3">Trace / Age</th>
                    <th className="py-2 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-grid)]">
                  {filteredJobs.map((job) => {
                    const total = Math.max(1, job.progressTotal || 1);
                    const pct = Math.min(100, Math.round((job.progressDone / total) * 100));
                    const canCancel =
                      job.status === "queued" ||
                      job.status === "running" ||
                      job.status === "waiting_external" ||
                      job.status === "paused";
                    const canResume = job.status === "paused";
                    const canRetry = job.status === "failed" || job.status === "cancelled";

                    return (
                      <tr key={job.id} className="align-top hover:bg-[var(--bg-recessed)]">
                        <td className="py-2 px-3 font-mono text-[0.6875rem] font-semibold">
                          {job.userSlug}
                        </td>
                        <td className="py-2 px-3 min-w-[170px]">
                          <div className="font-mono font-bold text-[0.6875rem]">
                            {job.type} <span className="text-[var(--ink-muted)]">/{job.stage}</span>
                          </div>
                          <div className="font-mono text-[0.625rem] text-[var(--ink-muted)]">
                            {job.pool} · {job.id}
                          </div>
                          {job.errorMessage && (
                            <div className="mt-1 font-mono text-[0.625rem] text-[var(--signal-crimson)] break-words max-w-[260px]">
                              {job.errorCode ? `[${job.errorCode}] ` : ""}
                              {job.errorMessage}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`inline-block border px-1.5 py-0.5 font-mono text-[0.625rem] font-bold uppercase ${statusBadgeCls(
                              job.status
                            )}`}
                          >
                            {job.status}
                          </span>
                          {job.refundState === "pending" && (
                            <>
                              <span className="ml-1 inline-block border border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] px-1.5 py-0.5 font-mono text-[0.625rem] font-bold uppercase text-[var(--signal-orange)]">
                                REFUND PENDING
                              </span>
                              {job.refundError && (
                                <div className="mt-1 max-w-[180px] break-words font-mono text-[0.625rem] text-[var(--signal-crimson)]">
                                  {job.refundError}
                                </div>
                              )}
                            </>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-[0.6875rem]">{job.priority}</td>
                        <td className="py-2 px-3 min-w-[150px]">
                          <div className="flex items-center justify-between gap-2 font-mono text-[0.625rem]">
                            <span>
                              {job.progressDone}/{job.progressTotal}
                            </span>
                            <span>{pct}%</span>
                          </div>
                          <div className="mt-1 h-1.5 w-full border border-[var(--border-grid)] bg-[var(--bg-void)]">
                            <div
                              className="h-full bg-[var(--signal-volt)]"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          {job.progressLabel && (
                            <div className="mt-0.5 text-[0.625rem] text-[var(--ink-secondary)] truncate max-w-[180px]">
                              {job.progressLabel}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-[0.6875rem]">
                          {job.attempts}/{job.maxAttempts}
                        </td>
                        <td className="py-2 px-3 font-mono text-[0.625rem] whitespace-nowrap">
                          {job.traceId ? (
                            <button
                              type="button"
                              onClick={() => onInspectTrace?.(job.traceId)}
                              className="underline text-[var(--signal-cyan)] hover:text-[var(--ink-primary)]"
                            >
                              {job.traceId}
                            </button>
                          ) : (
                            <span className="text-[var(--ink-muted)]">—</span>
                          )}
                          <div className="text-[var(--ink-muted)]">{formatAge(job.createdAtMs)} ago</div>
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap space-x-1">
                          {canResume && (
                            <button
                              type="button"
                              disabled={busyJobId !== null}
                              onClick={() => void runJobMutation(job, "resume")}
                              className="action-cell action-cell--volt px-2 py-1 text-[0.625rem] font-bold uppercase disabled:opacity-40"
                            >
                              RESUME
                            </button>
                          )}
                          {canRetry && (
                            <button
                              type="button"
                              disabled={busyJobId !== null}
                              onClick={() => void runJobMutation(job, "retry")}
                              className="action-cell px-2 py-1 text-[0.625rem] font-bold uppercase disabled:opacity-40"
                            >
                              RETRY
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              disabled={busyJobId !== null || job.cancelRequested}
                              onClick={() => void runJobMutation(job, "cancel")}
                              className="border border-[var(--signal-crimson)] px-2 py-1 text-[0.625rem] font-bold uppercase text-[var(--signal-crimson)] hover:bg-[var(--signal-crimson-tint)] disabled:opacity-40"
                            >
                              {job.cancelRequested ? "CANCELLING" : "CANCEL"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

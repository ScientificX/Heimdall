"use client";

/**
 * @module hooks/useJobsPoller
 * OWNS: Shared adaptive `/api/jobs` poller context + transition emitter (`refund_pending`, terminal states).
 * COLLABORATORS: `@/shared/job-status`, `useWorkspaceOrchestrator`, `src/app/admin/page.tsx`, `AdminJobQueuePanel`
 * INVARIANTS & TRAPS: Treats `refund_pending` as in-flight so delayed credit refunds trigger a follow-up transition notice.
 * DEBUG TRIAGE: Duplicate completion ticket or stopped polling -> `onJobTransition` phase tracking.
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { JobPoolStats, PublicJobSummary, TenantJobPoolSummary } from "@/types";
import { ACTIVE_JOB_STATUSES, isJobInFlight, jobPhase } from "@/shared/job-status";

const DEFAULT_POLL_INTERVAL_MS = 2000;

export interface UseJobsPollerOptions {
  enabled?: boolean;
  scope?: "all" | "mine";
  limit?: number;
  intervalMs?: number;
  onJobTransition?: (job: PublicJobSummary, prevPhase: string) => void;
}

export interface UseJobsPollerResult {
  jobs: PublicJobSummary[];
  activeJobs: PublicJobSummary[];
  pools: Array<JobPoolStats | TenantJobPoolSummary>;
  hasActive: boolean;
  loading: boolean;
  error: string | null;
  refreshNow: () => Promise<void>;
}

const JobsPollerContext = createContext<UseJobsPollerResult | null>(null);

export function JobsPollerProvider({
  value,
  children,
}: {
  value: UseJobsPollerResult;
  children: React.ReactNode;
}) {
  return React.createElement(JobsPollerContext.Provider, { value }, children);
}

export function useSharedJobsPoller(): UseJobsPollerResult | null {
  return useContext(JobsPollerContext);
}

export function useJobsPoller(options: UseJobsPollerOptions = {}): UseJobsPollerResult {
  const {
    enabled = true,
    scope = "mine",
    limit = 50,
    intervalMs = DEFAULT_POLL_INTERVAL_MS,
    onJobTransition,
  } = options;

  const [jobs, setJobs] = useState<PublicJobSummary[]>([]);
  const [pools, setPools] = useState<Array<JobPoolStats | TenantJobPoolSummary>>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const onTransitionRef = useRef(onJobTransition);
  onTransitionRef.current = onJobTransition;

  const prevPhasesRef = useRef<Map<string, string>>(new Map());
  const timerIdRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortCtrlRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(false);
  const hasActiveRef = useRef(false);
  const pendingWhenHiddenRef = useRef(false);
  const reqSeqRef = useRef(0);

  const clearScheduledTimer = useCallback(() => {
    if (timerIdRef.current !== null) {
      clearTimeout(timerIdRef.current);
      timerIdRef.current = null;
    }
  }, []);

  const fetchOnce = useCallback(async () => {
    if (!enabled) return;
    if (typeof document !== "undefined" && document.hidden) {
      pendingWhenHiddenRef.current = true;
      return;
    }

    pendingWhenHiddenRef.current = false;
    clearScheduledTimer();
    abortCtrlRef.current?.abort();
    const ctrl = new AbortController();
    abortCtrlRef.current = ctrl;
    const seq = ++reqSeqRef.current;

    if (prevPhasesRef.current.size === 0) {
      setLoading(true);
    }

    const qs = new URLSearchParams({ limit: String(limit) });
    if (scope === "all") qs.set("scope", "all");

    let scheduleNextPoll = false;
    try {
      const res = await fetch(`/api/jobs?${qs.toString()}`, {
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (res.status === 401) {
        if (typeof window !== "undefined") window.location.assign("/login");
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        jobs?: PublicJobSummary[];
        pools?: Array<JobPoolStats | TenantJobPoolSummary>;
        error?: string;
      } | null;

      if (!mountedRef.current || reqSeqRef.current !== seq) return;

      if (!res.ok || !data?.ok || !Array.isArray(data.jobs)) {
        setError(data?.error || `Failed to load jobs (HTTP ${res.status})`);
        scheduleNextPoll = hasActiveRef.current;
        return;
      }

      setError(null);
      const nextJobs = data.jobs;
      const prevMap = prevPhasesRef.current;
      const nextMap = new Map<string, string>();

      for (const job of nextJobs) {
        const nextPhase = jobPhase(job);
        nextMap.set(job.id, nextPhase);
        const prevPhase = prevMap.get(job.id);
        if (
          prevPhase &&
          prevPhase !== nextPhase &&
          (prevPhase === "active" || prevPhase === "refund_pending")
        ) {
          try {
            onTransitionRef.current?.(job, prevPhase);
          } catch {
            // keep poller resilient to subscriber errors
          }
        }
      }
      prevPhasesRef.current = nextMap;

      const nextHasActive = nextJobs.some((j) => isJobInFlight(j));
      hasActiveRef.current = nextHasActive;
      scheduleNextPoll = nextHasActive;
      setJobs(nextJobs);
      if (Array.isArray(data.pools)) {
        setPools(data.pools);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (mountedRef.current && reqSeqRef.current === seq) {
        setError("Transient error polling background jobs.");
        scheduleNextPoll = hasActiveRef.current;
      }
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setLoading(false);
        if (
          scheduleNextPoll &&
          enabled &&
          !(typeof document !== "undefined" && document.hidden)
        ) {
          clearScheduledTimer();
          timerIdRef.current = setTimeout(() => {
            void fetchOnce();
          }, intervalMs);
        }
      }
    }
  }, [clearScheduledTimer, enabled, intervalMs, limit, scope]);

  const refreshNow = useCallback(async () => {
    await fetchOnce();
  }, [fetchOnce]);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      clearScheduledTimer();
      abortCtrlRef.current?.abort();
      return () => {
        mountedRef.current = false;
        clearScheduledTimer();
        abortCtrlRef.current?.abort();
      };
    }

    void fetchOnce();

    const onVisibilityChange = () => {
      if (!mountedRef.current) return;
      if (document.hidden) {
        clearScheduledTimer();
        abortCtrlRef.current?.abort();
      } else if (hasActiveRef.current || pendingWhenHiddenRef.current) {
        void fetchOnce();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      mountedRef.current = false;
      clearScheduledTimer();
      abortCtrlRef.current?.abort();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [clearScheduledTimer, enabled, fetchOnce]);

  const activeJobs = useMemo(
    () => jobs.filter((j) => ACTIVE_JOB_STATUSES.has(j.status)),
    [jobs]
  );

  return {
    jobs,
    activeJobs,
    pools,
    hasActive: activeJobs.length > 0,
    loading,
    error,
    refreshNow,
  };
}

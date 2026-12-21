"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";

/**
 * @module components/admin/LogViewerPanel
 * OWNS: Structured JSONL/OpenSearch log explorer, trace drilldown, sink config probe, and backfill trigger.
 * COLLABORATORS: `AdminObservabilityPanel`, `/api/logs`, `useSharedJobsPoller`
 * INVARIANTS & TRAPS: Uses `onBackfillQueued` so parent `/admin` tracks tickets across tab switches.
 * DEBUG TRIAGE: Trace filter ignored or backfill missing -> `initialTraceId` effect / backfill handler.
 */
import {
  type BackfillDiagTone,
  formatLogBackfillJobOutcome,
  formatLogBackfillQueuedNotice,
  isActiveJobStatus,
} from "@/shared/log-backfill-format";
import type {
  AppConfig,
  LogLevel,
  OpenSearchAuthType,
  OpenSearchSinkStats,
  PublicJobSummary,
  StructuredLogEntry,
} from "@/types";

interface LogsApiResponse {
  ok: boolean;
  source: "opensearch" | "local";
  openSearchError?: string;
  entries: StructuredLogEntry[];
  total: number;
  stats: {
    errors24h: number;
    rendersToday: number;
    bridgeJobs24h: number;
    p95RenderMs: number | null;
  };
  dates: string[];
  sinkStats: OpenSearchSinkStats;
  hasOpenSearchSecret: boolean;
}

interface LogViewerPanelProps {
  config: AppConfig;
  hasOpenSearchSecret: boolean;
  initialSinkStats?: OpenSearchSinkStats;
  initialTraceId?: string | null;
  onClearInitialTraceId?: () => void;
  onBackfillQueued?: (job: PublicJobSummary, deduplicated: boolean, date?: string) => void;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
}

const DIAG_TONE_CLS: Record<BackfillDiagTone, string> = {
  ok: "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]",
  queued: "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]",
  warn: "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]",
  error: "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]",
};

const CATEGORY_CHIPS = [
  { id: "", label: "ALL", level: "" },
  { id: "imgen.gateway", label: "IMGEN", level: "" },
  { id: "antigravity.bridge", label: "ANTIGRAVITY", level: "" },
  { id: "wardrobe.mutations", label: "MUTATIONS", level: "" },
  { id: "weather.sync", label: "WEATHER", level: "" },
  { id: "client.errors", label: "CLIENT", level: "" },
  { id: "__errors__", label: "ERRORS ONLY", level: "error" },
] as const;

function levelTag(lvl: LogLevel): { code: string; cls: string } {
  if (lvl === "error") {
    return {
      code: "ERR",
      cls: "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]",
    };
  }
  if (lvl === "warn") {
    return {
      code: "WRN",
      cls: "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]",
    };
  }
  if (lvl === "debug") {
    return {
      code: "DBG",
      cls: "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-muted)]",
    };
  }
  return {
    code: "INF",
    cls: "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]",
  };
}

export function LogViewerPanel({
  config,
  hasOpenSearchSecret,
  initialSinkStats,
  initialTraceId,
  onClearInitialTraceId,
  onBackfillQueued,
  onUpdateConfig,
}: LogViewerPanelProps) {
  const osCfg = config.logging.opensearch;

  const [osUrlInput, setOsUrlInput] = useState(osCfg.url);
  const [osPrefixInput, setOsPrefixInput] = useState(osCfg.indexPrefix);
  const [osUserInput, setOsUserInput] = useState(osCfg.username);
  const [osSecretInput, setOsSecretInput] = useState("");
  const [secretStored, setSecretStored] = useState(hasOpenSearchSecret);
  const [savedSecretMsg, setSavedSecretMsg] = useState(false);
  const savedSecretTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedSecretTimerRef.current) clearTimeout(savedSecretTimerRef.current);
    };
  }, []);

  const [osBusy, setOsBusy] = useState(false);
  const [submittingBackfill, setSubmittingBackfill] = useState(false);
  const [pendingBackfillId, setPendingBackfillId] = useState<string | null>(null);
  const [osDiag, setOsDiag] = useState<{
    tone: BackfillDiagTone;
    title: string;
    detail?: string;
  } | null>(null);

  const jobsPoller = useSharedJobsPoller();
  const polledJobs = jobsPoller?.jobs;
  const polledRefreshNow = jobsPoller?.refreshNow;
  const watchedBackfillIdsRef = useRef<Set<string>>(new Set());
  const activeBackfillJob =
    jobsPoller?.activeJobs.find((j) => j.type === "logs.backfill") ?? null;
  const backfillActive = Boolean(activeBackfillJob) || Boolean(pendingBackfillId);

  const [sourcePref, setSourcePref] = useState<"auto" | "opensearch" | "local">("auto");
  const [catFilter, setCatFilter] = useState<string>("");
  const [levelFilter, setLevelFilter] = useState<string>("");
  const [searchInput, setSearchInput] = useState<string>("");
  const [traceFilter, setTraceFilter] = useState<string>(initialTraceId || "");
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<LogsApiResponse | null>(null);

  useEffect(() => {
    setOsUrlInput(osCfg.url);
  }, [osCfg.url]);

  useEffect(() => {
    setOsPrefixInput(osCfg.indexPrefix);
  }, [osCfg.indexPrefix]);

  useEffect(() => {
    setOsUserInput(osCfg.username);
  }, [osCfg.username]);

  useEffect(() => {
    setSecretStored(hasOpenSearchSecret);
  }, [hasOpenSearchSecret]);

  useEffect(() => {
    if (initialTraceId) {
      setTraceFilter(initialTraceId);
    }
  }, [initialTraceId]);

  const patchLogging = useCallback(
    async (patch: Partial<AppConfig["logging"]>) => {
      await onUpdateConfig({
        logging: {
          ...config.logging,
          ...patch,
          opensearch: {
            ...config.logging.opensearch,
            ...(patch.opensearch || {}),
          },
        },
      });
    },
    [config.logging, onUpdateConfig]
  );

  const fetchLogs = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        source: sourcePref,
        limit: "80",
      });
      if (catFilter && catFilter !== "__errors__") params.set("category", catFilter);
      if (levelFilter) params.set("level", levelFilter);
      if (traceFilter.trim()) params.set("traceId", traceFilter.trim());
      if (searchInput.trim()) params.set("q", searchInput.trim());
      if (selectedDate) params.set("date", selectedDate);

      const res = await fetch(`/api/logs?${params.toString()}`, { cache: "no-store" });
      const json = (await res.json()) as LogsApiResponse;
      setData(json);
    } finally {
      setLoading(false);
    }
  }, [sourcePref, catFilter, levelFilter, traceFilter, searchInput, selectedDate]);

  useEffect(() => {
    void fetchLogs();
  }, [fetchLogs]);

  useEffect(() => {
    if (!polledJobs) return;
    for (const job of polledJobs) {
      if (job.type !== "logs.backfill") continue;
      if (isActiveJobStatus(job.status)) {
        watchedBackfillIdsRef.current.add(job.id);
      } else if (watchedBackfillIdsRef.current.has(job.id)) {
        watchedBackfillIdsRef.current.delete(job.id);
        setPendingBackfillId((cur) => (cur === job.id ? null : cur));
        const outcome = formatLogBackfillJobOutcome(job);
        setOsDiag({
          tone: outcome.diagTone,
          title: outcome.title,
          detail: outcome.detail,
        });
        void fetchLogs();
      }
    }
  }, [polledJobs, fetchLogs]);

  async function handleProbeAndInit() {
    setOsBusy(true);
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "probe_opensearch",
          initTemplate: true,
          override: {
            url: osUrlInput.trim(),
            indexPrefix: osPrefixInput.trim(),
            authType: osCfg.authType,
            username: osUserInput.trim(),
            allowInsecureTls: osCfg.allowInsecureTls,
          },
        }),
      });
      const json = await res.json();
      if (json.ok) {
        const tplNote = json.template?.ok
          ? `Template "${json.template.templateName}" ready (0 replicas · green single-node).`
          : `Cluster reachable, template warning: ${json.template?.error || "failed"}`;
        setOsDiag({
          tone: "ok",
          title: `CONNECTED · ${json.clusterName} (OpenSearch ${json.version}) · ${json.latencyMs}ms`,
          detail: tplNote,
        });
      } else {
        setOsDiag({
          tone: "error",
          title: "OPENSEARCH UNREACHABLE",
          detail: json.error || `Failed to reach ${json.endpoint}`,
        });
      }
      await fetchLogs();
    } finally {
      setOsBusy(false);
    }
  }

  async function handleBackfill() {
    setSubmittingBackfill(true);
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "backfill_opensearch",
          date: selectedDate || undefined,
          override: {
            url: osUrlInput.trim(),
            indexPrefix: osPrefixInput.trim(),
            authType: osCfg.authType,
            username: osUserInput.trim(),
            allowInsecureTls: osCfg.allowInsecureTls,
          },
        }),
      });
      if (res.status === 401) {
        if (typeof window !== "undefined") window.location.assign("/login?next=/admin");
        return;
      }
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        setOsDiag({
          tone: "error",
          title: "OPENSEARCH BACKFILL FAILED",
          detail: json?.error || `HTTP ${res.status}`,
        });
        return;
      }

      if (res.status === 202 || json.async) {
        const queuedJob = json.queueJob as PublicJobSummary | undefined;
        if (queuedJob?.id && jobsPoller) {
          watchedBackfillIdsRef.current.add(queuedJob.id);
          setPendingBackfillId(queuedJob.id);
        }
        const queued = formatLogBackfillQueuedNotice({
          jobId: queuedJob?.id,
          deduplicated: Boolean(json.deduplicated),
          date: selectedDate || undefined,
        });
        setOsDiag({
          tone: "queued",
          title: queued.title,
          detail: queued.detail,
        });
        if (queuedJob && onBackfillQueued) {
          onBackfillQueued(queuedJob, Boolean(json.deduplicated), selectedDate || undefined);
        } else {
          void polledRefreshNow?.();
        }
        return;
      }

      const indexed = Number(json.indexed ?? 0);
      const failed = Number(json.failed ?? 0);
      setOsDiag({
        tone: json.ok && failed === 0 ? "ok" : json.ok ? "warn" : "error",
        title:
          json.ok && failed === 0
            ? `BACKFILLED ${indexed} LOG EVENT${indexed === 1 ? "" : "S"} TO OPENSEARCH`
            : `BACKFILL INCOMPLETE (${indexed} INDEXED, ${failed} FAILED)`,
        detail: json.error || "Idempotent _id sync guarantees zero duplicate documents.",
      });
      await fetchLogs();
    } catch {
      setOsDiag({
        tone: "error",
        title: "OPENSEARCH BACKFILL FAILED",
        detail: "Network error queueing OpenSearch backfill.",
      });
    } finally {
      setSubmittingBackfill(false);
    }
  }

  async function handleFlushNow() {
    setOsBusy(true);
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "flush_opensearch" }),
      });
      const json = await res.json();
      setOsDiag({
        tone: json.ok ? "ok" : "error",
        title: json.ok ? `FLUSHED ${json.shipped} BUFFERED EVENTS` : "FLUSH FAILED",
        detail: json.error,
      });
      await fetchLogs();
    } finally {
      setOsBusy(false);
    }
  }

  async function handleSaveSecret() {
    setOsBusy(true);
    try {
      const res = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_opensearch_secret",
          secretType: osCfg.authType === "api_key" ? "api_key" : "basic",
          secretValue: osSecretInput,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        setOsDiag({
          tone: "error",
          title: "OPENSEARCH SECRET UPDATE FAILED",
          detail: json?.error || `HTTP ${res.status}`,
        });
        return;
      }
      setSecretStored(Boolean(json.hasOpenSearchSecret));
      setOsSecretInput("");
      setSavedSecretMsg(true);
      if (savedSecretTimerRef.current) clearTimeout(savedSecretTimerRef.current);
      savedSecretTimerRef.current = setTimeout(() => setSavedSecretMsg(false), 2200);
    } catch {
      setOsDiag({
        tone: "error",
        title: "OPENSEARCH SECRET UPDATE FAILED",
        detail: "Network error saving OpenSearch credentials.",
      });
    } finally {
      setOsBusy(false);
    }
  }

  const displayedDiag =
    activeBackfillJob && (!osDiag || osDiag.tone === "queued")
      ? {
          tone: "queued" as const,
          title:
            activeBackfillJob.status === "running"
              ? "OPENSEARCH BACKFILL IN PROGRESS"
              : "OPENSEARCH BACKFILL QUEUED",
          detail: `${
            activeBackfillJob.progressLabel || "Running in background io_local queue."
          } (${activeBackfillJob.id})`,
        }
      : osDiag;

  const sinkStats = data?.sinkStats || initialSinkStats;
  const stats = data?.stats;
  const dates = data?.dates || [];
  const entries = data?.entries || [];

  return (
    <div className="space-y-4">
      {/* 1. OpenSearch Standalone Cluster Connector */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">SYS.OBSERVE // CENTRAL OPENSEARCH SINK</span>
            <span className="dymo-punch">
              {osCfg.enabled ? "[SHIPPING: ON]" : "[SHIPPING: OFF]"}
            </span>
          </div>

          <div className="p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-editorial font-normal text-2xl text-[var(--ink-primary)] leading-none">
                  Central OpenSearch Log Sink
                </h3>
                <p className="text-xs text-[var(--ink-secondary)] mt-1.5">
                  DURABLE LOCAL JSONL ALWAYS ACTIVE; ENABLE OPENSEARCH FOR ASYNC BATCH STREAMING.
                </p>
              </div>

              <button
                type="button"
                aria-pressed={osCfg.enabled}
                disabled={osBusy}
                onClick={() =>
                  patchLogging({
                    opensearch: { ...osCfg, enabled: !osCfg.enabled },
                  })
                }
                className={`tab-secondary border border-[var(--border-strong)] py-1.5 px-3 text-xs font-semibold uppercase tracking-[0.08em] shrink-0 ${
                  osCfg.enabled ? "is-active" : ""
                }`}
              >
                {osCfg.enabled ? "SHIPPING: [ON]" : "SHIPPING: [OFF]"}
              </button>
            </div>

            {/* Cluster Settings Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="min-w-0">
                <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  OPENSEARCH URL
                </label>
                <input
                  value={osUrlInput}
                  onChange={(e) => setOsUrlInput(e.target.value)}
                  onBlur={() => {
                    if (osUrlInput.trim() && osUrlInput.trim() !== osCfg.url) {
                      patchLogging({ opensearch: { ...osCfg, url: osUrlInput.trim() } });
                    }
                  }}
                  placeholder="http://127.0.0.1:9200"
                  className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                />
              </div>

              <div className="min-w-0">
                <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  INDEX PREFIX
                </label>
                <input
                  value={osPrefixInput}
                  onChange={(e) => setOsPrefixInput(e.target.value)}
                  onBlur={() => {
                    if (osPrefixInput.trim() && osPrefixInput.trim() !== osCfg.indexPrefix) {
                      patchLogging({ opensearch: { ...osCfg, indexPrefix: osPrefixInput.trim() } });
                    }
                  }}
                  placeholder="heimdall-logs"
                  className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                />
              </div>

              <div className="min-w-0">
                <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  AUTHENTICATION
                </label>
                <select
                  value={osCfg.authType}
                  onChange={(e) =>
                    patchLogging({
                      opensearch: { ...osCfg, authType: e.target.value as OpenSearchAuthType },
                    })
                  }
                  className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                >
                  <option value="none">NONE (LOCALHOST / TAILSCALE)</option>
                  <option value="basic">BASIC AUTH (USER + PASS)</option>
                  <option value="api_key">API KEY / BEARER</option>
                </select>
              </div>

              <div className="min-w-0">
                <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  TLS VERIFICATION
                </label>
                <button
                  type="button"
                  onClick={() =>
                    patchLogging({
                      opensearch: { ...osCfg, allowInsecureTls: !osCfg.allowInsecureTls },
                    })
                  }
                  className="action-cell mt-1 w-full justify-between py-1.5 px-2.5 text-[0.6875rem]"
                >
                  <span className="truncate">
                    {osCfg.allowInsecureTls ? "ALLOW SELF-SIGNED" : "STRICT CA"}
                  </span>
                  <span>[{osCfg.allowInsecureTls ? "INSECURE" : "TLS"}]</span>
                </button>
              </div>
            </div>

            {osCfg.authType !== "none" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-3 border-t border-[var(--border-grid)]">
                {osCfg.authType === "basic" && (
                  <div className="min-w-0">
                    <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      USERNAME
                    </label>
                    <input
                      value={osUserInput}
                      onChange={(e) => setOsUserInput(e.target.value)}
                      onBlur={() => {
                        if (osUserInput.trim() !== osCfg.username) {
                          patchLogging({ opensearch: { ...osCfg, username: osUserInput.trim() } });
                        }
                      }}
                      placeholder="admin"
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    {osCfg.authType === "api_key" ? "OPENSEARCH API KEY" : "OPENSEARCH PASSWORD"}:{" "}
                    <strong
                      className={
                        secretStored ? "text-[var(--signal-primary-ink)]" : "text-[var(--ink-muted)]"
                      }
                    >
                      {secretStored ? "[STORED]" : "[UNSET]"}
                    </strong>
                  </div>
                  <div className="flex gap-1.5 mt-1">
                    <input
                      type="password"
                      value={osSecretInput}
                      onChange={(e) => setOsSecretInput(e.target.value)}
                      placeholder="Stored in ./data/secrets.local.json"
                      className="telemetry-input flex-1 min-w-0 px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={osBusy}
                      onClick={handleSaveSecret}
                      className="action-cell action-cell--volt px-3 py-1.5 text-xs shrink-0"
                    >
                      {savedSecretMsg ? "[SAVED]" : "SAVE"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Action Strip + Shipper Counters */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-grid)]">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={osBusy}
                  onClick={handleProbeAndInit}
                  className="action-cell action-cell--volt py-1.5 px-3 text-xs disabled:opacity-50"
                >
                  TEST &amp; INIT TEMPLATE -&gt;
                </button>

                <button
                  type="button"
                  disabled={osBusy || submittingBackfill || backfillActive}
                  onClick={handleBackfill}
                  className="action-cell py-1.5 px-3 text-xs disabled:opacity-50"
                >
                  {submittingBackfill ? (
                    <HeimdallActionBusy label="QUEUEING" tone="cyan" />
                  ) : backfillActive ? (
                    <HeimdallActionBusy
                      label={activeBackfillJob?.status === "running" ? "BACKFILLING" : "QUEUED"}
                      tone="cyan"
                    />
                  ) : (
                    "BACKFILL LOCAL -> OS"
                  )}
                </button>

                {sinkStats && sinkStats.bufferedCount > 0 && (
                  <button
                    type="button"
                    disabled={osBusy}
                    onClick={handleFlushNow}
                    className="action-cell action-cell--cyan py-1.5 px-3 text-xs"
                  >
                    FLUSH BUFFERED ({sinkStats.bufferedCount})
                  </button>
                )}
              </div>

              {sinkStats && (
                <div className="flex flex-wrap items-center gap-3 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums">
                  <span>
                    SHIPPED: <strong className="text-[var(--ink-primary)]">{sinkStats.shippedCount}</strong>
                  </span>
                  <span>
                    BUFFERED: <strong className="text-[var(--ink-primary)]">{sinkStats.bufferedCount}</strong>
                  </span>
                  <span>
                    FAILED:{" "}
                    <strong
                      className={
                        sinkStats.failedCount > 0
                          ? "text-[var(--signal-crimson)]"
                          : "text-[var(--ink-primary)]"
                      }
                    >
                      {sinkStats.failedCount}
                    </strong>
                  </span>
                </div>
              )}
            </div>

            {displayedDiag && (
              <div
                role={displayedDiag.tone === "error" ? "alert" : "status"}
                aria-live="polite"
                className={`border p-3 text-xs space-y-1 ${DIAG_TONE_CLS[displayedDiag.tone]}`}
              >
                <div className="font-semibold uppercase break-words">{displayedDiag.title}</div>
                {displayedDiag.detail && (
                  <p className="text-[0.6875rem] opacity-90 break-words">{displayedDiag.detail}</p>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 2. Unified Traceability & Activity Log Stream */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">TRACEABILITY &amp; ACTIVITY STREAM</span>
            <span className="dymo-punch">
              [{data?.source === "opensearch" ? "OPENSEARCH LIVE" : "LOCAL JSONL"}]
            </span>
          </div>

          <div className="p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-editorial font-normal text-2xl text-[var(--ink-primary)] leading-none">
                  Structured Event Stream
                </h3>
                {data?.openSearchError && (
                  <p className="text-[0.6875rem] text-[var(--signal-orange)] mt-1 break-words">
                    OPENSEARCH UNAVAILABLE ({data.openSearchError}) // FALLBACK TO LOCAL JSONL.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  aria-label="Log source"
                  value={sourcePref}
                  onChange={(e) => setSourcePref(e.target.value as "auto" | "opensearch" | "local")}
                  className="telemetry-input px-2.5 py-1.5 text-[0.6875rem] uppercase"
                >
                  <option value="auto">SOURCE: AUTO</option>
                  <option value="local">LOCAL JSONL</option>
                  <option value="opensearch">OPENSEARCH</option>
                </select>

                <select
                  aria-label="Minimum log level"
                  value={config.logging.level}
                  onChange={(e) => patchLogging({ level: e.target.value as LogLevel })}
                  className="telemetry-input px-2.5 py-1.5 text-[0.6875rem] uppercase"
                >
                  <option value="debug">LEVEL: DEBUG</option>
                  <option value="info">LEVEL: INFO</option>
                  <option value="warn">LEVEL: WARN</option>
                  <option value="error">LEVEL: ERROR</option>
                </select>

                <button
                  type="button"
                  onClick={fetchLogs}
                  disabled={loading}
                  className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
                  title="Refresh logs"
                >
                  {loading ? <HeimdallActionBusy label="SYNCING" tone="cyan" /> : "REFRESH"}
                </button>

                <a
                  href={`/api/logs?download=1${selectedDate ? `&date=${encodeURIComponent(selectedDate)}` : ""}`}
                  className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
                  title="Download raw .jsonl log file"
                >
                  EXPORT .JSONL -&gt;
                </a>
              </div>
            </div>

            {/* Summary KPI Strip */}
            {stats && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                <div className="bg-[var(--bg-void)] p-3">
                  <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.08em]">
                    ERRORS (24H)
                  </div>
                  <div
                    className={`font-display text-2xl font-bold tabular-nums mt-0.5 ${
                      stats.errors24h > 0
                        ? "text-[var(--signal-crimson)]"
                        : "text-[var(--ink-primary)]"
                    }`}
                  >
                    {String(stats.errors24h).padStart(2, "0")}
                  </div>
                </div>
                <div className="bg-[var(--bg-void)] p-3">
                  <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.08em]">
                    RENDERS TODAY
                  </div>
                  <div className="font-display text-2xl font-bold text-[var(--ink-primary)] tabular-nums mt-0.5">
                    {String(stats.rendersToday).padStart(2, "0")}
                  </div>
                </div>
                <div className="bg-[var(--bg-void)] p-3">
                  <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.08em]">
                    BRIDGE JOBS (24H)
                  </div>
                  <div className="font-display text-2xl font-bold text-[var(--ink-primary)] tabular-nums mt-0.5">
                    {String(stats.bridgeJobs24h).padStart(2, "0")}
                  </div>
                </div>
                <div className="bg-[var(--bg-void)] p-3">
                  <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.08em]">
                    P95 RENDER
                  </div>
                  <div className="font-display text-2xl font-bold text-[var(--signal-primary-ink)] tabular-nums mt-0.5">
                    {stats.p95RenderMs !== null ? `${(stats.p95RenderMs / 1000).toFixed(1)}S` : "—"}
                  </div>
                </div>
              </div>
            )}

            {/* Filter Chips & Search */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap gap-1.5">
                {CATEGORY_CHIPS.map((chip) => {
                  const active =
                    chip.id === "__errors__"
                      ? levelFilter === "error" && !catFilter
                      : catFilter === chip.id && levelFilter === chip.level;
                  return (
                    <button
                      key={chip.label}
                      type="button"
                      aria-selected={active}
                      onClick={() => {
                        if (chip.id === "__errors__") {
                          setCatFilter("");
                          setLevelFilter("error");
                        } else {
                          setCatFilter(chip.id);
                          setLevelFilter(chip.level);
                        }
                      }}
                      className="tab-secondary px-2.5 py-1 border border-[var(--border-strong)] text-[0.625rem] font-semibold uppercase tracking-[0.06em]"
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="SEARCH EVENT, #HASH, TRACEID, OR ERROR..."
                  className="telemetry-input flex-1 min-w-[180px] px-3 py-1.5 text-xs"
                />

                {dates.length > 0 && (
                  <select
                    aria-label="Filter log date"
                    value={selectedDate}
                    onChange={(e) => setSelectedDate(e.target.value)}
                    className="telemetry-input px-3 py-1.5 text-xs"
                  >
                    <option value="">ALL DATES</option>
                    {dates.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                )}

                {traceFilter && (
                  <button
                    type="button"
                    onClick={() => {
                      setTraceFilter("");
                      onClearInitialTraceId?.();
                    }}
                    className="action-cell action-cell--volt px-2.5 py-1 text-[0.6875rem]"
                  >
                    TRACE: {traceFilter} [X]
                  </button>
                )}
              </div>
            </div>

            {/* Chronological Event Stream */}
            {loading && entries.length === 0 ? (
              <HeimdallModuleLoader
                compact
                label="QUERYING LOG STREAM"
                detail="READING STRUCTURED TELEMETRY & TRACE EVENTS"
              />
            ) : entries.length === 0 ? (
              <div className="chamber-halftone p-6 text-center text-xs uppercase tracking-[0.08em] text-[var(--ink-muted)]">
                ZERO LOG EVENTS MATCH CURRENT FILTERS
              </div>
            ) : (
              <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] max-h-[440px] overflow-y-auto bg-[var(--bg-recessed)]">
                {entries.map((entry) => {
                  const isOpen = expandedEventId === entry.eventId;
                  const tag = levelTag(entry.level);
                  const timeStr = entry["@timestamp"]
                    ? new Date(entry["@timestamp"]).toLocaleTimeString("en-IE", {
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                      })
                    : "";
                  return (
                    <div key={entry.eventId} className="p-3 text-xs space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span
                            className={`px-1.5 py-0.5 border text-[0.625rem] font-semibold uppercase ${tag.cls}`}
                          >
                            [{tag.code}]
                          </span>
                          <span className="text-[0.6875rem] font-semibold text-[var(--ink-primary)] break-all">
                            {entry.category}.{entry.event}
                          </span>
                          {entry.signatureHash && (
                            <span className="text-[0.625rem] text-[var(--signal-primary-ink)] tabular-nums">
                              #{entry.signatureHash}
                            </span>
                          )}
                          {typeof entry.durationMs === "number" && (
                            <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                              {entry.durationMs}ms
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => setTraceFilter(entry.traceId)}
                            title="Isolate all events for this traceId"
                            className="px-2 py-0.5 bg-[var(--bg-panel)] border border-[var(--border-grid)] hover:border-[var(--signal-primary-ink)] hover:text-[var(--signal-primary-ink)] text-[0.625rem] text-[var(--ink-secondary)] tabular-nums"
                          >
                            {entry.traceId}
                          </button>
                          <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                            {timeStr}
                          </span>
                        </div>
                      </div>

                      {(entry.error || entry.message) && (
                        <div
                          className={`text-[0.6875rem] break-words ${
                            entry.error
                              ? "text-[var(--signal-crimson)]"
                              : "text-[var(--ink-secondary)]"
                          }`}
                        >
                          {entry.error || entry.message}
                        </div>
                      )}

                      {entry.meta && Object.keys(entry.meta).length > 0 && (
                        <div>
                          <button
                            type="button"
                            onClick={() => setExpandedEventId(isOpen ? null : entry.eventId)}
                            className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] hover:text-[var(--signal-primary-ink)]"
                          >
                            {isOpen ? "[-] HIDE CONTEXT" : "[+] CONTEXT"}
                          </button>
                          {isOpen && (
                            <pre className="telemetry-input mt-1.5 p-2.5 text-[0.625rem] overflow-x-auto break-all whitespace-pre-wrap">
                              {JSON.stringify(entry.meta, null, 2)}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  HeimdallActionBusy,
  HeimdallBootChassis,
  HeimdallCompletionDock,
  HeimdallSyncRail,
  type CompletionTicket,
  type CompletionTone,
} from "@/components/ui/HeimdallLoader";
import { AdminJobQueuePanel } from "@/components/admin/AdminJobQueuePanel";
import { LogViewerPanel } from "@/components/admin/LogViewerPanel";
import { JobsPollerProvider, useJobsPoller } from "@/hooks/useJobsPoller";
import {
  formatLogBackfillJobOutcome,
  formatLogBackfillQueuedNotice,
  isActiveJobStatus,
  isTerminalOrPausedJobStatus,
} from "@/shared/log-backfill-format";
import type {
  AntigravityBridgeStatus,
  AntigravityInjectionAction,
  AppConfig,
  AuthUser,
  DirectImgenMode,
  GlobalConfig,
  GlobalFeaturePolicyConfig,
  ImageGenProtocol,
  ImageGenProvider,
  MediaStoreDriver,
  OpenSearchSinkStats,
  PublicJobSummary,
  StylePackId,
} from "@/types";

interface AdminUserRow extends AuthUser {
  createdAt: string;
  stylePack: StylePackId;
  city: string;
  todaySharedRenders: number;
  todayByokRenders: number;
  hasByokGeminiKey: boolean;
  hasByokCliProxyKey: boolean;
  garmentsCount: number;
  lookbooksCount: number;
  dirBytes: number;
}

interface AdminInviteRow {
  id: string;
  label: string;
  createdBy: string;
  dailyRenderQuota: number;
  expiresAt: string;
  redeemedBy: string | null;
  redeemedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface AdminPayload {
  ok: boolean;
  users: AdminUserRow[];
  invites: AdminInviteRow[];
  mediaStore: {
    driver: MediaStoreDriver;
    r2Bucket: string;
    ramCache: {
      entries: number;
      bytes: number;
      maxBytes: number;
    };
  };
  globalConfig: GlobalConfig;
  hasSharedGeminiKey: boolean;
  hasSharedCliProxyKey: boolean;
  hasOpenSearchSecret: boolean;
  openSearchSinkStats?: OpenSearchSinkStats;
  antigravityBridge: AntigravityBridgeStatus;
  bakeQueueCount: number;
}

interface GatewayProbeResult {
  ok: boolean;
  provider: ImageGenProvider;
  endpoint: string;
  latencyMs: number;
  models: string[];
  imageModels: string[];
  warning?: string;
  error?: string;
}

type AdminTab = "users" | "gateway" | "observability" | "jobs";

const MODEL_PRESETS = [
  "gemini-3.1-flash-image",
  "gemini-3-pro-image-preview",
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview",
];

const VLM_MODEL_PRESETS = [
  "gemini-3-flash",
  "gemini-3.8-flash-tiered",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
];

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function AdminPage() {
  const [activeTab, setActiveTab] = useState<AdminTab>("users");
  const [traceIdFilter, setTraceIdFilter] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [data, setData] = useState<AdminPayload | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tickets, setTickets] = useState<CompletionTicket[]>([]);
  const ticketSeqRef = useRef(0);

  // Invites & User Governance state
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteQuota, setInviteQuota] = useState("5");
  const [inviteExpiryHours, setInviteExpiryHours] = useState("72");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({});
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordInput, setResetPasswordInput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Policies & Shared Gateway draft state
  const [allowedModelsInput, setAllowedModelsInput] = useState("");
  const [gwBaseUrlInput, setGwBaseUrlInput] = useState("http://127.0.0.1:8317");
  const [gwModelInput, setGwModelInput] = useState("gemini-3-pro-image-preview");
  const [vlmModelInput, setVlmModelInput] = useState("gemini-3-flash");
  const [gwDefaultCapInput, setGwDefaultCapInput] = useState("5");
  const [sharedGeminiInput, setSharedGeminiInput] = useState("");
  const [sharedCliProxyInput, setSharedCliProxyInput] = useState("");
  const [probingShared, setProbingShared] = useState(false);
  const [sharedProbeResult, setSharedProbeResult] = useState<GatewayProbeResult | null>(null);

  // Antigravity Bridge prompt sanitization draft state
  const [agSecEnabled, setAgSecEnabled] = useState(true);
  const [agSecStripCtrl, setAgSecStripCtrl] = useState(true);
  const [agSecStripPunct, setAgSecStripPunct] = useState("`$\\<>{}|");
  const [agSecMaxTitle, setAgSecMaxTitle] = useState("160");
  const [agSecMaxPrompt, setAgSecMaxPrompt] = useState("3000");
  const [agSecGuardEnabled, setAgSecGuardEnabled] = useState(true);
  const [agSecGuardAction, setAgSecGuardAction] =
    useState<AntigravityInjectionAction>("strip_matches");
  const [agSecPatternsText, setAgSecPatternsText] = useState("");

  useEffect(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      const t = sp.get("tab");
      if (t === "gateway" || t === "observability" || t === "users" || t === "jobs") {
        setActiveTab(t);
      }
      const tr = sp.get("trace");
      if (tr) {
        setTraceIdFilter(tr);
        setActiveTab("observability");
      }
    }
  }, []);

  const loadAdminState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [adminRes, meRes] = await Promise.all([
        fetch("/api/admin", { cache: "no-store" }),
        fetch("/api/auth/me", { cache: "no-store" }),
      ]);
      if (adminRes.status === 401) {
        window.location.assign("/login?next=/admin");
        return;
      }
      if (adminRes.status === 403) {
        setForbidden(true);
        return;
      }
      const adminJson = (await adminRes.json()) as AdminPayload & { error?: string };
      if (!adminRes.ok || !adminJson.ok) {
        setError(adminJson.error || `Failed to load admin state (HTTP ${adminRes.status})`);
        return;
      }
      if (meRes.ok) {
        const meJson = await meRes.json().catch(() => null);
        if (meJson?.user?.id) {
          setSelfId(String(meJson.user.id));
        }
      }
      setData(adminJson);
      const nextDrafts: Record<string, string> = {};
      for (const u of adminJson.users) {
        nextDrafts[u.id] = String(u.dailyRenderQuota);
      }
      setQuotaDrafts(nextDrafts);

      const gc = adminJson.globalConfig;
      setAllowedModelsInput((gc.policies?.allowedSharedModels || []).join(", "));
      setGwBaseUrlInput(gc.integrations.imageGen.baseUrl || "http://127.0.0.1:8317");
      setGwModelInput(gc.integrations.imageGen.model || "gemini-3-pro-image-preview");
      setVlmModelInput(gc.enrichment?.vlmModel || "gemini-3-flash");
      setGwDefaultCapInput(String(gc.integrations.dailyAutoRenderCapDefault ?? 5));

      const agSec = gc.integrations.antigravitySecurity;
      if (agSec) {
        setAgSecEnabled(Boolean(agSec.enabled));
        setAgSecStripCtrl(Boolean(agSec.stripControlChars));
        setAgSecStripPunct(agSec.stripPunctuationChars ?? "`$\\<>{}|");
        setAgSecMaxTitle(String(agSec.maxTitleLength ?? 160));
        setAgSecMaxPrompt(String(agSec.maxPromptLength ?? 3000));
        setAgSecGuardEnabled(Boolean(agSec.enableInjectionGuard));
        setAgSecGuardAction(agSec.injectionAction || "strip_matches");
        setAgSecPatternsText((agSec.injectionPatterns || []).join("\n"));
      }
    } catch {
      setError("Network error loading admin telemetry.");
    } finally {
      setLoading(false);
    }
  }, []);

  const dismissTicket = useCallback((id: string) => {
    setTickets((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushTicket = useCallback(
    (opts: {
      tone?: CompletionTone;
      category?: string;
      message: string;
      detail?: string;
      durationMs?: number;
      actionLabel?: string;
      onAction?: () => void;
    }) => {
      ticketSeqRef.current += 1;
      const id = `adm_${ticketSeqRef.current}_${Date.now().toString(36)}`;
      setTickets((prev) => [
        ...prev.slice(-2),
        {
          id,
          tone: opts.tone ?? "done",
          category: opts.category ?? "ADMIN",
          message: opts.message,
          detail: opts.detail,
          durationMs: opts.durationMs,
          actionLabel: opts.actionLabel,
          onAction: opts.onAction,
        },
      ]);
    },
    []
  );

  const emitNotice = useCallback(
    (msg: string, category = "ADMIN") => {
      setNotice(msg);
      pushTicket({ tone: "done", category, message: msg });
    },
    [pushTicket]
  );

  const activeTabRef = useRef<AdminTab>(activeTab);
  activeTabRef.current = activeTab;
  const trackedBackfillIdsRef = useRef<Set<string>>(new Set());
  const notifiedBackfillIdsRef = useRef<Set<string>>(new Set());

  const notifyBackfillOutcome = useCallback(
    (job: PublicJobSummary) => {
      if (job.type !== "logs.backfill" || notifiedBackfillIdsRef.current.has(job.id)) {
        return;
      }
      notifiedBackfillIdsRef.current.add(job.id);
      trackedBackfillIdsRef.current.delete(job.id);

      const outcome = formatLogBackfillJobOutcome(job);
      if (outcome.ticketTone === "done") {
        setError(null);
        setNotice(outcome.message);
      } else {
        setNotice(null);
        setError(outcome.message);
      }

      let actionProps: { actionLabel?: string; onAction?: () => void } = {};
      if ((outcome.ticketTone === "fault" || outcome.ticketTone === "warn") && job.traceId) {
        const trace = job.traceId;
        actionProps = {
          actionLabel: "Inspect Trace",
          onAction: () => {
            setTraceIdFilter(trace);
            setActiveTab("observability");
          },
        };
      } else if (activeTabRef.current !== "observability") {
        actionProps = {
          actionLabel: "Open Logs",
          onAction: () => setActiveTab("observability"),
        };
      }

      pushTicket({
        tone: outcome.ticketTone,
        category: "OBSERVABILITY",
        message: outcome.message,
        detail: outcome.detail,
        durationMs: outcome.durationMs,
        ...actionProps,
      });
    },
    [pushTicket]
  );

  const adminJobsPoller = useJobsPoller({
    enabled: Boolean(data) && !forbidden,
    scope: "all",
    limit: 100,
    onJobTransition: (job) => {
      if (job.type === "logs.backfill") {
        notifyBackfillOutcome(job);
      }
    },
  });
  const adminJobsRefreshNow = adminJobsPoller.refreshNow;

  useEffect(() => {
    for (const job of adminJobsPoller.jobs) {
      if (job.type !== "logs.backfill") continue;
      if (isActiveJobStatus(job.status)) {
        notifiedBackfillIdsRef.current.delete(job.id);
      } else if (
        trackedBackfillIdsRef.current.has(job.id) &&
        isTerminalOrPausedJobStatus(job.status)
      ) {
        notifyBackfillOutcome(job);
      }
    }
  }, [adminJobsPoller.jobs, notifyBackfillOutcome]);

  const handleBackfillQueued = useCallback(
    (job: PublicJobSummary, deduplicated: boolean, date?: string) => {
      notifiedBackfillIdsRef.current.delete(job.id);
      trackedBackfillIdsRef.current.add(job.id);
      const queued = formatLogBackfillQueuedNotice({
        jobId: job.id,
        deduplicated,
        date,
      });
      setError(null);
      setNotice(queued.message);
      pushTicket({
        tone: "queued",
        category: "OBSERVABILITY",
        message: queued.message,
        detail: queued.detail,
        ...(activeTabRef.current !== "jobs"
          ? {
              actionLabel: "View Queue",
              onAction: () => setActiveTab("jobs"),
            }
          : {}),
      });
      void adminJobsRefreshNow();
    },
    [adminJobsRefreshNow, pushTicket]
  );

  useEffect(() => {
    loadAdminState();
  }, [loadAdminState]);

  async function runAdminAction(payload: Record<string, unknown>, busyKey: string) {
    setBusyAction(busyKey);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        window.location.assign("/login?next=/admin");
        return null;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        const msg = json?.error || `Action failed (HTTP ${res.status})`;
        setError(msg);
        pushTicket({ tone: "fault", category: "ADMIN", message: msg });
        return null;
      }
      await loadAdminState();
      return json;
    } catch {
      const msg = "Network error executing admin action.";
      setError(msg);
      pushTicket({ tone: "fault", category: "ADMIN", message: msg });
      return null;
    } finally {
      setBusyAction(null);
    }
  }

  async function patchPolicy(patch: Partial<GlobalFeaturePolicyConfig>, noticeMsg?: string) {
    const res = await runAdminAction(
      { action: "update_global_policies", policies: patch },
      "policies"
    );
    if (res && noticeMsg) emitNotice(noticeMsg, "POLICY");
  }

  async function patchGlobalImageGen(
    patch: Partial<GlobalConfig["integrations"]["imageGen"]>,
    defaultCap?: number,
    noticeMsg?: string,
    directImgenMode?: DirectImgenMode
  ) {
    const res = await runAdminAction(
      {
        action: "update_global_image_gen",
        imageGen: patch,
        ...(typeof defaultCap === "number" ? { dailyAutoRenderCapDefault: defaultCap } : {}),
        ...(directImgenMode ? { directImgenMode } : {}),
      },
      "image_gen"
    );
    if (res && noticeMsg) emitNotice(noticeMsg, "GATEWAY");
  }

  async function handleProbeSharedGateway() {
    if (!data) return;
    setProbingShared(true);
    setSharedProbeResult(null);
    try {
      const imgCfg = data.globalConfig.integrations.imageGen;
      const res = await fetch("/api/admin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "probe_shared_gateway",
          override: {
            provider: imgCfg.provider,
            baseUrl: gwBaseUrlInput,
            protocol: imgCfg.protocol,
          },
        }),
      });
      const json = (await res.json().catch(() => null)) as GatewayProbeResult | null;
      if (json) {
        setSharedProbeResult(json);
        pushTicket({
          tone: json.ok ? "done" : "fault",
          category: "GATEWAY",
          durationMs: json.latencyMs,
          message: json.ok
            ? `Shared gateway online (${json.imageModels.length} image models)`
            : json.error || "Shared gateway unreachable",
        });
      } else {
        const msg = `Gateway probe failed (HTTP ${res.status})`;
        setError(msg);
        pushTicket({ tone: "fault", category: "GATEWAY", message: msg });
      }
    } catch {
      const msg = "Network error while probing shared gateway.";
      setError(msg);
      pushTicket({ tone: "fault", category: "GATEWAY", message: msg });
    } finally {
      setProbingShared(false);
    }
  }

  async function handleMintInvite(e: React.FormEvent) {
    e.preventDefault();
    if (busyAction === "create_invite") return;
    const parsedQuota = Number.parseInt(inviteQuota, 10);
    const parsedHours = Number.parseInt(inviteExpiryHours, 10);
    const defaultQuota = data?.globalConfig.integrations.dailyAutoRenderCapDefault ?? 5;
    const res = await runAdminAction(
      {
        action: "create_invite",
        label: inviteLabel.trim(),
        dailyRenderQuota: Number.isNaN(parsedQuota) ? defaultQuota : parsedQuota,
        expiresHours: Number.isNaN(parsedHours) ? 72 : parsedHours,
      },
      "create_invite"
    );
    if (res?.invitePath && typeof window !== "undefined") {
      setLatestInviteUrl(`${window.location.origin}${res.invitePath}`);
      setCopiedInvite(false);
      setInviteLabel("");
      emitNotice("New single-use invite link minted.", "INVITE");
    }
  }

  if (!data && !forbidden) {
    return (
      <HeimdallBootChassis
        variant="admin"
        error={error}
        onRetry={() => void loadAdminState()}
      />
    );
  }

  if (forbidden) {
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex items-center justify-center p-6">
        <div className="max-w-md w-full swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">HEIMDALL // ADMIN GOVERNANCE</span>
              <span className="vinyl-sticker vinyl-sticker--crimson">[403 FORBIDDEN]</span>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 text-[var(--signal-crimson)]">
                ADMINISTRATOR ROLE REQUIRED FOR THIS ROUTE.
              </div>
              <Link href="/" className="action-cell action-cell--volt chrome-frame inline-block px-4 py-2 text-xs">
                &lt;- RETURN TO WORKSPACE
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const usersById = new Map((data?.users || []).map((u) => [u.id, u]));
  const globalCfg = data?.globalConfig;
  const imgCfg = globalCfg?.integrations.imageGen;
  const policies = globalCfg?.policies;

  return (
    <JobsPollerProvider value={adminJobsPoller}>
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      <HeimdallCompletionDock
        tickets={tickets}
        onDismiss={dismissTicket}
        bottomOffsetClass="bottom-5"
      />
      <header className="sticky top-0 z-40 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)]">
        <div className="max-w-6xl mx-auto px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-xs sm:text-sm font-bold uppercase tracking-[0.08em]">
              HEIMDALL // ADMIN PORTAL
            </span>
            <span className="border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-0.5 text-[0.625rem] uppercase text-[var(--ink-primary)]">
              INSTANCE CONTROL
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <Link href="/" className="action-cell px-3 py-1.5 text-[0.6875rem]">
              &lt;- WORKSPACE
            </Link>
            <button
              type="button"
              onClick={async () => {
                try {
                  await fetch("/api/auth/logout", { method: "POST" });
                } finally {
                  window.location.assign("/login");
                }
              }}
              className="action-cell action-cell--crimson px-3 py-1.5 text-[0.6875rem]"
            >
              SIGN OUT
            </button>
          </div>
        </div>

        {/* 4-Tab Admin Navigation Strip */}
        <div className="border-t border-[var(--border-grid)] bg-[var(--bg-panel)]">
          <div className="max-w-6xl mx-auto px-3 sm:px-5">
            <div className="flex overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)] border-x border-[var(--border-grid)]">
              {(
                [
                  { id: "users", code: "01", label: "USERS & INVITES" },
                  { id: "gateway", code: "02", label: "GATEWAY & POLICIES" },
                  { id: "observability", code: "03", label: "OBSERVABILITY & HOST" },
                  { id: "jobs", code: "04", label: "JOB QUEUE" },
                ] as const
              ).map((t) => {
                const active = activeTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveTab(t.id)}
                    className={`px-4 py-2 text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap ${
                      active
                        ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                        : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold hover:bg-[var(--bg-recessed)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    [{t.code}] {t.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <HeimdallSyncRail
          active={loading && Boolean(data)}
          tone="cyan"
          className="absolute bottom-0 inset-x-0"
        />
      </header>

      <main className="max-w-6xl mx-auto px-3 sm:px-5 py-5 space-y-5">
        {error && (
          <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-4 py-2.5 text-xs text-[var(--signal-crimson)]">
            ERROR // {error}
          </div>
        )}
        {notice && (
          <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
            OK // {notice}
          </div>
        )}

        {/* TAB 01: USERS & INVITES + MEDIASTORE */}
        {data && activeTab === "users" && (
          <>
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">MEDIASTORE &amp; CLOUDFLARE R2 ENGINE</span>
                  <span className="dymo-punch">
                    [DRIVER: {data.mediaStore.driver.toUpperCase()}]
                  </span>
                </div>
                <div className="p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 flex-1 min-w-[260px]">
                    <div>
                      <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">DRIVER</div>
                      <div className="font-bold text-[var(--ink-primary)]">
                        {data.mediaStore.driver === "r2" ? "R2 + TIER-2 DISK + RAM" : "LOCAL DISK"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">R2 BUCKET</div>
                      <div className="font-bold">{data.mediaStore.r2Bucket || "heimdall"}</div>
                    </div>
                    <div>
                      <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">RAM LRU ENTRIES</div>
                      <div className="font-bold tabular-nums">{data.mediaStore.ramCache.entries}</div>
                    </div>
                    <div>
                      <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">RAM CACHE USAGE</div>
                      <div className="font-bold tabular-nums">
                        {formatMb(data.mediaStore.ramCache.bytes)} /{" "}
                        {formatMb(data.mediaStore.ramCache.maxBytes)}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction === "toggle_driver"}
                    onClick={async () => {
                      const nextDriver: MediaStoreDriver =
                        data.mediaStore.driver === "r2" ? "local" : "r2";
                      const res = await runAdminAction(
                        { action: "update_global_media_store", driver: nextDriver },
                        "toggle_driver"
                      );
                      if (res) {
                        emitNotice(
                          `Switched global MediaStore driver to ${nextDriver.toUpperCase()}.`,
                          "STORAGE"
                        );
                      }
                    }}
                    className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs shrink-0"
                  >
                    SWITCH TO {data.mediaStore.driver === "r2" ? "LOCAL DISK" : "CLOUDFLARE R2"}
                  </button>
                </div>
              </div>
            </section>

            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    SINGLE-USE INVITE LINKS ({data.invites.length})
                  </span>
                  <span className="dymo-punch">[ONBOARDING]</span>
                </div>
                <div className="p-4 sm:p-5 space-y-4">
                  <form
                    onSubmit={handleMintInvite}
                    className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end text-xs"
                  >
                    <div>
                      <label className="block text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                        LABEL / RECIPIENT
                      </label>
                      <input
                        type="text"
                        value={inviteLabel}
                        onChange={(e) => setInviteLabel(e.target.value)}
                        placeholder="Friend or Housemate"
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                        DAILY RENDER QUOTA
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={200}
                        value={inviteQuota}
                        onChange={(e) => setInviteQuota(e.target.value)}
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                        EXPIRES (HOURS)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={720}
                        value={inviteExpiryHours}
                        onChange={(e) => setInviteExpiryHours(e.target.value)}
                        className="telemetry-input w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busyAction === "create_invite"}
                      className="action-cell action-cell--volt chrome-frame py-2 px-3 text-xs font-bold"
                    >
                      {busyAction === "create_invite" ? (
                        <HeimdallActionBusy label="MINTING" tone="volt" />
                      ) : (
                        "+ MINT INVITE"
                      )}
                    </button>
                  </form>

                  {latestInviteUrl && (
                    <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="text-[0.625rem] font-bold uppercase text-[var(--ink-primary)]">
                          ONE-TIME INVITE URL (SHARE ONCE — HASHED AT REST)
                        </div>
                        <code className="block text-[0.6875rem] break-all text-[var(--ink-primary)] mt-1">
                          {latestInviteUrl}
                        </code>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            if (!navigator.clipboard?.writeText) {
                              throw new Error("Clipboard unavailable");
                            }
                            await navigator.clipboard.writeText(latestInviteUrl);
                            setCopiedInvite(true);
                            setTimeout(() => setCopiedInvite(false), 2000);
                          } catch {
                            setError("Clipboard unavailable — copy the invite URL manually above.");
                          }
                        }}
                        className="action-cell action-cell--volt chrome-frame px-3 py-1.5 text-[0.6875rem] shrink-0"
                      >
                        {copiedInvite ? "[COPIED]" : "COPY URL"}
                      </button>
                    </div>
                  )}

                  <div
                    className={`border border-[var(--border-grid)] max-h-64 overflow-y-auto ${
                      data.invites.length === 0
                        ? "bg-[var(--bg-recessed)]"
                        : `grid grid-cols-1 ${
                            data.invites.length > 1 ? "lg:grid-cols-2" : ""
                          } gap-[1px] bg-[var(--border-grid)]`
                    }`}
                  >
                    {data.invites.length === 0 ? (
                      <div className="chamber-halftone p-4 text-center text-xs text-[var(--ink-muted)]">
                        NO INVITES MINTED YET.
                      </div>
                    ) : (
                      data.invites.map((inv) => {
                        const expired = Date.parse(inv.expiresAt) <= Date.now();
                        const statusLabel = inv.revokedAt
                          ? "REVOKED"
                          : inv.redeemedBy
                            ? `REDEEMED (${usersById.get(inv.redeemedBy)?.slug || inv.redeemedBy})`
                            : expired
                              ? "EXPIRED"
                              : "ACTIVE";
                        const canRevoke = !inv.revokedAt && !inv.redeemedBy && !expired;
                        return (
                          <div
                            key={inv.id}
                            className="bg-[var(--bg-recessed)] p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold">
                                {inv.label || "(Unlabeled Invite)"}{" "}
                                <span className="text-[0.625rem] text-[var(--ink-muted)]">#{inv.id}</span>
                              </div>
                              <div className="text-[0.625rem] text-[var(--ink-secondary)] tabular-nums">
                                STATUS: {statusLabel} · QUOTA: {inv.dailyRenderQuota}/DAY · EXP:{" "}
                                {inv.expiresAt.slice(0, 16).replace("T", " ")} UTC
                              </div>
                            </div>
                            {canRevoke && (
                              <button
                                type="button"
                                disabled={busyAction === `revoke:${inv.id}`}
                                onClick={() =>
                                  runAdminAction(
                                    { action: "revoke_invite", inviteId: inv.id },
                                    `revoke:${inv.id}`
                                  )
                                }
                                className="action-cell action-cell--crimson px-2.5 py-1 text-[0.625rem]"
                              >
                                REVOKE
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </section>

            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    TENANT USER GOVERNANCE ({data.users.length})
                  </span>
                  <span className="dymo-punch">[ISOLATED DATABASES &amp; QUOTAS]</span>
                </div>
                <div
                  className={`grid grid-cols-1 ${
                    data.users.length > 1 ? "lg:grid-cols-2" : ""
                  } gap-[1px] bg-[var(--border-grid)]`}
                >
                  {data.users.map((u) => {
                    const isSelf = Boolean(selfId && u.id === selfId);
                    return (
                      <div key={u.id} className="bg-[var(--bg-panel)] p-4 space-y-3 text-xs">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-sm">{u.displayName}</span>
                              <span className="text-[var(--signal-primary-ink)]">@{u.slug}</span>
                              <span className="border border-[var(--border-strong)] px-1.5 py-0.5 text-[0.625rem] uppercase">
                                {u.role}
                              </span>
                              <span className="border border-[var(--border-grid)] px-1.5 py-0.5 text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                                {u.stylePack}
                              </span>
                              {u.status === "disabled" && (
                                <span className="border border-[var(--signal-crimson)] text-[var(--signal-crimson)] px-1.5 py-0.5 text-[0.625rem] uppercase">
                                  DISABLED
                                </span>
                              )}
                            </div>
                            <div className="text-[0.6875rem] text-[var(--ink-secondary)] tabular-nums flex flex-wrap gap-3">
                              <span>CITY: {u.city}</span>
                              <span>GARMENTS: {u.garmentsCount}</span>
                              <span>LOOKBOOKS: {u.lookbooksCount}</span>
                              <span>LOCAL DIR: {formatMb(u.dirBytes)}</span>
                              <span>
                                TODAY RENDERS: {u.todaySharedRenders}/{u.dailyRenderQuota} SHARED ·{" "}
                                {u.todayByokRenders} BYOK
                              </span>
                              <span>
                                BYOK:{" "}
                                {u.hasByokGeminiKey || u.hasByokCliProxyKey
                                  ? [
                                      u.hasByokGeminiKey ? "GEMINI" : "",
                                      u.hasByokCliProxyKey ? "CLIPROXY" : "",
                                    ]
                                      .filter(Boolean)
                                      .join("+")
                                  : "NONE"}
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="number"
                              min={0}
                              max={500}
                              aria-label={`Daily quota for ${u.slug}`}
                              value={quotaDrafts[u.id] ?? String(u.dailyRenderQuota)}
                              onChange={(e) =>
                                setQuotaDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))
                              }
                              className="telemetry-input w-20 px-2 py-1 text-xs tabular-nums"
                            />
                            <button
                              type="button"
                              disabled={busyAction === `quota:${u.id}`}
                              onClick={async () => {
                                const q = Number.parseInt(quotaDrafts[u.id] || "0", 10);
                                const res = await runAdminAction(
                                  {
                                    action: "update_user",
                                    userId: u.id,
                                    dailyRenderQuota: Number.isNaN(q) ? 5 : q,
                                  },
                                  `quota:${u.id}`
                                );
                                if (res) emitNotice(`Updated ${u.displayName}'s daily render quota.`, "USER");
                              }}
                              className="action-cell px-2.5 py-1 text-[0.625rem]"
                            >
                              SET QUOTA
                            </button>

                            <button
                              type="button"
                              disabled={isSelf || busyAction === `status:${u.id}`}
                              title={isSelf ? "Cannot disable your own active admin session" : undefined}
                              onClick={async () => {
                                const nextStatus = u.status === "active" ? "disabled" : "active";
                                const res = await runAdminAction(
                                  { action: "update_user", userId: u.id, status: nextStatus },
                                  `status:${u.id}`
                                );
                                if (res) emitNotice(`Set ${u.displayName} status to ${nextStatus.toUpperCase()}.`, "USER");
                              }}
                              className={`action-cell px-2.5 py-1 text-[0.625rem] disabled:opacity-40 ${
                                u.status === "active" ? "action-cell--crimson" : "action-cell--volt"
                              }`}
                            >
                              {u.status === "active" ? "DISABLE" : "ENABLE"}
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setResetTargetId((cur) => (cur === u.id ? null : u.id));
                                setResetPasswordInput("");
                              }}
                              className="action-cell px-2.5 py-1 text-[0.625rem]"
                            >
                              RESET PW
                            </button>
                          </div>
                        </div>

                        {resetTargetId === u.id && (
                          <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 flex flex-wrap items-center gap-2">
                            <input
                              type="password"
                              value={resetPasswordInput}
                              onChange={(e) => setResetPasswordInput(e.target.value)}
                              placeholder="New temporary password (>= 8 chars)"
                              className="telemetry-input flex-1 min-w-[220px] px-2.5 py-1.5 text-xs"
                            />
                            <button
                              type="button"
                              disabled={busyAction === `pw:${u.id}`}
                              onClick={async () => {
                                const res = await runAdminAction(
                                  {
                                    action: "reset_user_password",
                                    userId: u.id,
                                    newPassword: resetPasswordInput,
                                  },
                                  `pw:${u.id}`
                                );
                                if (res) {
                                  setResetTargetId(null);
                                  setResetPasswordInput("");
                                  emitNotice(`Password reset & sessions revoked for ${u.displayName}.`, "USER");
                                }
                              }}
                              className="action-cell action-cell--volt px-3 py-1.5 text-[0.625rem]"
                            >
                              CONFIRM RESET
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          </>
        )}

        {/* TAB 02: CASCADING POLICIES & SHARED IMAGE GATEWAY */}
        {data && policies && imgCfg && activeTab === "gateway" && (
          <div className="space-y-5">
            {/* Instance Feature Policies */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    INSTANCE FEATURE POLICIES (CASCADING TO ALL USERS)
                  </span>
                  <span className="dymo-punch">[GLOBAL_CONFIG.JSON]</span>
                </div>
                <div className="p-4 sm:p-5 space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                    {(
                      [
                        {
                          key: "allowLiveLookbookGeneration",
                          title: "Master Switch: Shared Live Generation",
                          desc: "Allow tenants without personal BYOK keys to use the server's shared gateway (bounded by dailyRenderQuota).",
                        },
                        {
                          key: "allowUserByok",
                          title: "Allow Personal Gemini BYOK Keys",
                          desc: "Let invited users supply their own Official Gemini API key in Settings to bypass shared quota.",
                        },
                        {
                          key: "allowUserModelSelection",
                          title: "Allow Shared Model Selection",
                          desc: "Let non-BYOK users choose among the allowed shared models below (off = locked to Admin default model).",
                        },
                        {
                          key: "allowNightlyPreRender",
                          title: "Allow Scheduled Nightly Pre-Render (HD-001)",
                          desc: "Master allowance for 06:00 AM automated pre-rendering across tenants.",
                        },
                        {
                          key: "allowCalendarAutoOccasion",
                          title: "Allow Calendar .ics Auto-Occasion (HD-003)",
                          desc: "Let tenants connect personal .ics calendar feeds for morning mode hints.",
                        },
                        {
                          key: "allowMorningPushBriefing",
                          title: "Allow Morning Push Briefings via ntfy (HD-002)",
                          desc: "Let tenants configure personal ntfy topic URLs for morning briefings.",
                        },
                      ] as const
                    ).map((item) => {
                      const on = Boolean(policies[item.key]);
                      return (
                        <div
                          key={item.key}
                          className="bg-[var(--bg-recessed)] p-3.5 flex items-start justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-[var(--ink-primary)]">
                              {item.title}
                            </div>
                            <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1">{item.desc}</p>
                          </div>
                          <button
                            type="button"
                            aria-pressed={on}
                            disabled={busyAction === "policies"}
                            onClick={() =>
                              patchPolicy({ [item.key]: !on }, `Updated ${item.key} = ${!on}.`)
                            }
                            className={`tab-secondary px-3 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-bold uppercase shrink-0 ${
                              on ? "is-active" : ""
                            }`}
                          >
                            {on ? "[ON]" : "[OFF]"}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="text-xs space-y-1.5">
                    <label className="block text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      ALLOWED SHARED MODEL POOL (COMMA-SEPARATED)
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <input
                        value={allowedModelsInput}
                        onChange={(e) => setAllowedModelsInput(e.target.value)}
                        className="telemetry-input flex-1 min-w-[240px] px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={busyAction === "policies"}
                        onClick={() => {
                          const list = allowedModelsInput
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean);
                          patchPolicy({ allowedSharedModels: list }, "Updated allowed shared model pool.");
                        }}
                        className="action-cell action-cell--volt chrome-frame px-3 py-1.5 text-xs"
                      >
                        SAVE MODEL POOL
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Shared Server Image Gateway */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">SHARED SERVER IMAGE GATEWAY &amp; SECRETS</span>
                  <span className="dymo-punch">
                    [{imgCfg.provider.toUpperCase()} · {imgCfg.model}]
                  </span>
                </div>

                <div className="p-4 sm:p-5 space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
                        AUTHORITATIVE HOST GATEWAY USED BY ALL SHARED-QUOTA RENDERS · SECRETS SAVED IN{" "}
                        <code className="text-[var(--ink-primary)]">./data/system/secrets.local.json</code>
                      </div>
                      <div className="text-[0.625rem] text-[var(--ink-muted)] mt-1">
                        HOST ANTIGRAVITY BRIDGE:{" "}
                        <strong
                          className={
                            data.antigravityBridge.connected
                              ? "text-[var(--ink-primary)]"
                              : "text-[var(--ink-muted)]"
                          }
                        >
                          {data.antigravityBridge.connected ? "■ ONLINE" : "□ OFFLINE"}
                        </strong>{" "}
                        · ADMIN BAKE QUEUE: {data.bakeQueueCount} ITEMS
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={probingShared}
                      onClick={handleProbeSharedGateway}
                      className="action-cell action-cell--volt chrome-frame py-1.5 px-3 text-[0.6875rem]"
                    >
                      {probingShared ? (
                        <HeimdallActionBusy label="PROBING" tone="cyan" />
                      ) : (
                        "TEST SHARED GATEWAY ->"
                      )}
                    </button>
                  </div>

                  {/* Provider Switcher */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                    {(
                      [
                        { id: "gemini_direct", label: "OFFICIAL GEMINI API", sub: "AI.GOOGLE.DEV (SAFE)" },
                        { id: "cli_proxy_api", label: "CLIPROXYAPI GATEWAY", sub: "HOST PROXY POOL" },
                      ] as const
                    ).map((opt) => {
                      const active = imgCfg.provider === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-selected={active}
                          disabled={busyAction !== null}
                          onClick={() =>
                            patchGlobalImageGen({ provider: opt.id }, undefined, `Shared provider set to ${opt.label}.`)
                          }
                          className="tab-secondary p-2.5 text-left"
                        >
                          <div className="text-xs font-bold">{opt.label}</div>
                          <div className="text-[0.625rem] opacity-75">{opt.sub}</div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Admin Routing Mode (Render Now & Queue Flush) */}
                  <div className="pt-3 border-t border-[var(--border-grid)] space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        ADMIN ROUTING (RENDER NOW &amp; QUEUE FLUSH)
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`border px-2 py-0.5 text-[0.625rem] font-semibold uppercase ${
                            data.antigravityBridge.connected
                              ? "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                              : "border-[var(--border-grid)] text-[var(--ink-muted)]"
                          }`}
                        >
                          {data.antigravityBridge.connected ? "■ BRIDGE ONLINE" : "□ BRIDGE OFFLINE"}
                        </span>
                        <Link
                          href="/?tab=queues&queue=bake"
                          className="action-cell px-2.5 py-0.5 text-[0.625rem]"
                        >
                          OPEN BAKE QUEUE ({data.bakeQueueCount}) -&gt;
                        </Link>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                      {(
                        [
                          { id: "auto", label: "AUTO", sub: "GATEWAY -> AGY" },
                          { id: "live_gateway", label: "GATEWAY", sub: "SHARED / BYOK" },
                          { id: "antigravity_direct", label: "ANTIGRAVITY", sub: "$0 DIRECT SPAWN" },
                        ] as const
                      ).map((opt) => {
                        const active = (globalCfg.integrations.directImgenMode || "auto") === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-selected={active}
                            disabled={busyAction !== null}
                            onClick={() =>
                              patchGlobalImageGen(
                                {},
                                undefined,
                                `Admin routing set to ${opt.label}.`,
                                opt.id
                              )
                            }
                            className="tab-secondary p-2 text-left min-w-0"
                          >
                            <div className="text-[0.6875rem] font-bold truncate">{opt.label}</div>
                            <div className="text-[0.5625rem] opacity-75 truncate">{opt.sub}</div>
                          </button>
                        );
                      })}
                    </div>

                    <p className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.06em]">
                      CONTROLS ADMIN RENDER NOW &amp; BAKE QUEUE FLUSH. NON-ADMIN TENANTS ALWAYS ROUTE THROUGH GATEWAY (BYOK OR SHARED QUOTA).
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {imgCfg.provider === "cli_proxy_api" && (
                      <>
                        <div>
                          <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                            SHARED GATEWAY BASE URL (HOST-ONLY)
                          </label>
                          <div className="flex gap-1.5 mt-1">
                            <input
                              value={gwBaseUrlInput}
                              onChange={(e) => setGwBaseUrlInput(e.target.value)}
                              className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                            />
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() =>
                                patchGlobalImageGen(
                                  { baseUrl: gwBaseUrlInput.trim() },
                                  undefined,
                                  "Saved shared gateway URL."
                                )
                              }
                              className="action-cell px-2.5 py-1.5 text-[0.6875rem]"
                            >
                              SAVE
                            </button>
                          </div>
                        </div>

                        <div>
                          <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                            GATEWAY PROTOCOL
                          </label>
                          <select
                            value={imgCfg.protocol}
                            disabled={busyAction !== null}
                            onChange={(e) =>
                              patchGlobalImageGen({ protocol: e.target.value as ImageGenProtocol })
                            }
                            className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                          >
                            <option value="gemini_v1beta">GEMINI NATIVE (/V1BETA GENERATECONTENT)</option>
                            <option value="openai_chat">OPENAI CHAT FALLBACK (/V1/CHAT/COMPLETIONS)</option>
                          </select>
                        </div>
                      </>
                    )}

                    <div>
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        DEFAULT SHARED IMAGE MODEL
                      </label>
                      <div className="flex gap-1.5 mt-1">
                        <input
                          value={gwModelInput}
                          onChange={(e) => setGwModelInput(e.target.value)}
                          className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() =>
                            gwModelInput.trim() &&
                            patchGlobalImageGen(
                              { model: gwModelInput.trim() },
                              undefined,
                              `Set shared model to ${gwModelInput.trim()}.`
                            )
                          }
                          className="action-cell px-2.5 py-1.5 text-[0.6875rem]"
                        >
                          APPLY
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {MODEL_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            aria-selected={imgCfg.model === preset}
                            disabled={busyAction !== null}
                            onClick={() => {
                              setGwModelInput(preset);
                              patchGlobalImageGen({ model: preset }, undefined, `Set shared model to ${preset}.`);
                            }}
                            className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem]"
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        VISION AI TAGGER MODEL (ZIP ENRICHMENT &amp; RE-TAG QUEUE)
                      </label>
                      <div className="flex gap-1.5 mt-1">
                        <input
                          value={vlmModelInput}
                          onChange={(e) => setVlmModelInput(e.target.value)}
                          className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={async () => {
                            const nextM = vlmModelInput.trim();
                            if (!nextM) return;
                            const res = await runAdminAction(
                              { action: "update_global_image_gen", vlmModel: nextM },
                              "update_vlm_model"
                            );
                            if (res) emitNotice(`Set Vision AI tagger model to ${nextM}.`, "GATEWAY");
                          }}
                          className="action-cell px-2.5 py-1.5 text-[0.6875rem]"
                        >
                          APPLY
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {VLM_MODEL_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            aria-selected={(globalCfg.enrichment?.vlmModel || "gemini-3-flash") === preset}
                            disabled={busyAction !== null}
                            onClick={async () => {
                              setVlmModelInput(preset);
                              const res = await runAdminAction(
                                { action: "update_global_image_gen", vlmModel: preset },
                                "update_vlm_model"
                              );
                              if (res) emitNotice(`Set Vision AI tagger model to ${preset}.`, "GATEWAY");
                            }}
                            className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem]"
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        DEFAULT INVITE DAILY QUOTA
                      </label>
                      <div className="flex items-center gap-2 mt-1">
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={gwDefaultCapInput}
                          onChange={(e) => setGwDefaultCapInput(e.target.value)}
                          className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums"
                        />
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => {
                            const n = Number.parseInt(gwDefaultCapInput, 10);
                            if (!Number.isNaN(n) && n >= 0 && n <= 100) {
                              patchGlobalImageGen({}, n, `Updated default invite daily quota to ${n}.`);
                            }
                          }}
                          className="action-cell px-2.5 py-1.5 text-[0.6875rem]"
                        >
                          SAVE DEFAULT
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Server Shared Secrets */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-[var(--border-grid)]">
                    <div>
                      <div className="text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                        SERVER SHARED GEMINI API KEY:{" "}
                        <strong
                          className={
                            data.hasSharedGeminiKey
                              ? "text-[var(--signal-primary-ink)]"
                              : "text-[var(--ink-muted)]"
                          }
                        >
                          {data.hasSharedGeminiKey ? "[STORED]" : "[UNSET]"}
                        </strong>
                      </div>
                      <div className="flex gap-1.5">
                        <input
                          type="password"
                          value={sharedGeminiInput}
                          onChange={(e) => setSharedGeminiInput(e.target.value)}
                          placeholder="Paste shared AIza... key (blank clears)"
                          className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={async () => {
                            const res = await runAdminAction(
                              { action: "save_shared_api_key", keyType: "gemini", apiKey: sharedGeminiInput },
                              "save_shared_gemini"
                            );
                            if (res) {
                              setSharedGeminiInput("");
                              emitNotice(
                                "Updated shared Gemini API key in ./data/system/secrets.local.json.",
                                "GATEWAY"
                              );
                            }
                          }}
                          className="action-cell action-cell--volt px-3 py-1.5 text-xs"
                        >
                          SAVE
                        </button>
                      </div>
                    </div>

                    <div>
                      <div className="text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                        SERVER SHARED CLIPROXYAPI KEY:{" "}
                        <strong
                          className={
                            data.hasSharedCliProxyKey
                              ? "text-[var(--signal-primary-ink)]"
                              : "text-[var(--ink-muted)]"
                          }
                        >
                          {data.hasSharedCliProxyKey ? "[STORED]" : "[NONE / OPEN]"}
                        </strong>
                      </div>
                      <div className="flex gap-1.5">
                        <input
                          type="password"
                          value={sharedCliProxyInput}
                          onChange={(e) => setSharedCliProxyInput(e.target.value)}
                          placeholder="Shared CLIProxyAPI key (blank clears)"
                          className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                        />
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={async () => {
                            const res = await runAdminAction(
                              {
                                action: "save_shared_api_key",
                                keyType: "cli_proxy",
                                apiKey: sharedCliProxyInput,
                              },
                              "save_shared_proxy"
                            );
                            if (res) {
                              setSharedCliProxyInput("");
                              emitNotice(
                                "Updated shared CLIProxyAPI key in ./data/system/secrets.local.json.",
                                "GATEWAY"
                              );
                            }
                          }}
                          className="action-cell action-cell--volt px-3 py-1.5 text-xs"
                        >
                          SAVE
                        </button>
                      </div>
                    </div>
                  </div>

                  {sharedProbeResult && (
                    <div
                      className={`border p-3 space-y-2 text-xs ${
                        sharedProbeResult.ok
                          ? sharedProbeResult.warning
                            ? "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]"
                            : "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                          : "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-semibold uppercase">
                        <span>
                          {sharedProbeResult.ok
                            ? `CONNECTED (${sharedProbeResult.latencyMs}MS) · ${(sharedProbeResult.models || []).length} MODELS`
                            : "SHARED GATEWAY FAILED"}
                        </span>
                        <span className="text-[0.625rem] opacity-80 truncate">{sharedProbeResult.endpoint}</span>
                      </div>
                      {sharedProbeResult.error && <p className="text-[0.6875rem]">{sharedProbeResult.error}</p>}
                      {sharedProbeResult.warning && <p className="text-[0.6875rem]">{sharedProbeResult.warning}</p>}
                      {(sharedProbeResult.imageModels || []).length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {(sharedProbeResult.imageModels || []).map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => {
                                setGwModelInput(m);
                                patchGlobalImageGen({ model: m }, undefined, `Set shared model to ${m}.`);
                              }}
                              className="px-2 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[0.625rem] text-[var(--ink-primary)]"
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Antigravity Bridge Prompt Sanitization & Guardrails */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    ANTIGRAVITY BRIDGE // PROMPT SANITIZATION &amp; GUARDRAILS
                  </span>
                  <span className="dymo-punch">
                    [
                    {(globalCfg.integrations.antigravitySecurity?.enabled ?? true)
                      ? "ACTIVE"
                      : "BYPASSED"}{" "}
                    ·{" "}
                    {(
                      globalCfg.integrations.antigravitySecurity?.injectionAction ??
                      "strip_matches"
                    ).toUpperCase()}
                    ]
                  </span>
                </div>

                <div className="p-4 sm:p-5 space-y-4 text-xs">
                  <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
                    CONFIGURES FREE-FORM TEXT SANITIZATION BEFORE DISPATCHING BAKE ITEMS TO THE
                    ANTIGRAVITY WORKER. RANDOMIZED CONTROL-TOKEN WRAPPING AND SINGLE-QUOTED{" "}
                    <code className="text-[var(--ink-primary)]">save-baked-lookbook.mjs</code>{" "}
                    EXECUTION ALWAYS REMAIN ENFORCED.
                  </p>

                  {/* Boolean Guard Toggles */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                    {(
                      [
                        {
                          key: "enabled",
                          value: agSecEnabled,
                          setter: setAgSecEnabled,
                          title: "ENABLE PROMPT SANITIZATION",
                          desc: "Master toggle for regex stripping & length bounds (control-token framing always stays active).",
                        },
                        {
                          key: "stripControlChars",
                          value: agSecStripCtrl,
                          setter: setAgSecStripCtrl,
                          title: "STRIP CONTROL & INVISIBLE CHARS",
                          desc: "Collapse CR/LF, tabs, control bytes, and invisible Unicode bidi overrides to spaces.",
                        },
                        {
                          key: "enableInjectionGuard",
                          value: agSecGuardEnabled,
                          setter: setAgSecGuardEnabled,
                          title: "ENABLE INJECTION REGEX GUARD",
                          desc: "Evaluate editable case-insensitive regex rules below against titles & prompts.",
                        },
                      ] as const
                    ).map((item) => (
                      <div
                        key={item.key}
                        className="bg-[var(--bg-recessed)] p-3.5 flex items-start justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-[var(--ink-primary)]">
                            {item.title}
                          </div>
                          <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1">
                            {item.desc}
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-pressed={item.value}
                          disabled={busyAction !== null}
                          onClick={() => item.setter(!item.value)}
                          className={`tab-secondary px-3 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-bold uppercase shrink-0 ${
                            item.value ? "is-active" : ""
                          }`}
                        >
                          {item.value ? "[ON]" : "[OFF]"}
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Guard Action Mode Selector */}
                  <div className="space-y-1.5">
                    <label className="block text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      GUARD ACTION ON REGEX MATCH
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                      {(
                        [
                          {
                            id: "strip_matches",
                            label: "STRIP MATCHES",
                            sub: "NEUTRALIZE MATCHED PHRASE ONLY",
                          },
                          {
                            id: "fallback_slots",
                            label: "FALLBACK SLOTS",
                            sub: "USE COLOR + CATEGORY SUMMARY",
                          },
                          {
                            id: "reject",
                            label: "REJECT ITEM",
                            sub: "BLOCK FLAGGED DISPATCH",
                          },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-selected={agSecGuardAction === opt.id}
                          disabled={busyAction !== null}
                          onClick={() => setAgSecGuardAction(opt.id)}
                          className="tab-secondary p-2 text-left min-w-0"
                        >
                          <div className="text-[0.6875rem] font-bold truncate">{opt.label}</div>
                          <div className="text-[0.5625rem] opacity-75 truncate">{opt.sub}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Stripped Punctuation + Length Bounds */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-1">
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        STRIPPED PUNCTUATION CHARACTERS
                      </label>
                      <input
                        value={agSecStripPunct}
                        onChange={(e) => setAgSecStripPunct(e.target.value)}
                        placeholder="Leave blank to disable"
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs font-mono"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        MAX TITLE LENGTH (32–500)
                      </label>
                      <input
                        type="number"
                        min={32}
                        max={500}
                        value={agSecMaxTitle}
                        onChange={(e) => setAgSecMaxTitle(e.target.value)}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                        MAX PROMPT LENGTH (120–4000)
                      </label>
                      <input
                        type="number"
                        min={120}
                        max={4000}
                        value={agSecMaxPrompt}
                        onChange={(e) => setAgSecMaxPrompt(e.target.value)}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                  </div>
                  <p className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.06em]">
                    NORMAL PROSE PUNCTUATION ( ) [ ] &apos; &quot; , . ; : - / + &amp; ~ # IS
                    PRESERVED BY DEFAULT · LEAVE STRIPPED PUNCTUATION BLANK TO DISABLE
                  </p>

                  {/* Regex Patterns Textarea */}
                  <div className="space-y-1.5">
                    <label className="block text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      INJECTION / SHELL REGEX PATTERNS (ONE CASE-INSENSITIVE REGEX PER LINE, MAX 25)
                    </label>
                    <textarea
                      rows={5}
                      value={agSecPatternsText}
                      onChange={(e) => setAgSecPatternsText(e.target.value)}
                      className="telemetry-input w-full p-2.5 text-[0.6875rem] font-mono leading-relaxed"
                    />
                    <p className="text-[0.625rem] text-[var(--ink-muted)] uppercase tracking-[0.06em]">
                      PATTERNS ARE SYNTAX AND REDOS-VALIDATED BY THE SERVER ON SAVE.
                    </p>
                  </div>

                  {/* Save / Reset Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={async () => {
                        const parsedTitle = Number(agSecMaxTitle);
                        const parsedPrompt = Number(agSecMaxPrompt);
                        if (!Number.isInteger(parsedTitle) || !Number.isInteger(parsedPrompt)) {
                          setError("Max title and prompt lengths must be valid whole numbers.");
                          return;
                        }
                        const patterns = agSecPatternsText
                          .split(/\r?\n/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        const res = await runAdminAction(
                          {
                            action: "update_antigravity_security",
                            antigravitySecurity: {
                              enabled: agSecEnabled,
                              stripControlChars: agSecStripCtrl,
                              stripPunctuationChars: agSecStripPunct,
                              maxTitleLength: parsedTitle,
                              maxPromptLength: parsedPrompt,
                              enableInjectionGuard: agSecGuardEnabled,
                              injectionAction: agSecGuardAction,
                              injectionPatterns: patterns,
                            },
                          },
                          "update_ag_security"
                        );
                        if (res) {
                          emitNotice("Saved Antigravity Bridge prompt security policy.", "GATEWAY");
                        }
                      }}
                      className="action-cell action-cell--volt chrome-frame px-3 py-1.5 text-xs"
                    >
                      {busyAction === "update_ag_security" ? (
                        <HeimdallActionBusy label="SAVING" tone="volt" />
                      ) : (
                        "SAVE BRIDGE SECURITY ->"
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={async () => {
                        const res = await runAdminAction(
                          { action: "update_antigravity_security", resetDefaults: true },
                          "reset_ag_security"
                        );
                        if (res) {
                          emitNotice("Reset Antigravity Bridge security policy to defaults.", "GATEWAY");
                        }
                      }}
                      className="action-cell px-3 py-1.5 text-xs"
                    >
                      RESET DEFAULTS
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}

        {/* TAB 03: OBSERVABILITY, OPENSEARCH & HOST DIAGNOSTICS */}
        {data && globalCfg && activeTab === "observability" && (
          <div className="space-y-5">
            <LogViewerPanel
              config={{ logging: globalCfg.logging } as AppConfig}
              hasOpenSearchSecret={data.hasOpenSearchSecret}
              initialSinkStats={data.openSearchSinkStats}
              initialTraceId={traceIdFilter}
              onClearInitialTraceId={() => setTraceIdFilter(null)}
              onBackfillQueued={handleBackfillQueued}
              onUpdateConfig={async (patch) => {
                if (patch.logging) {
                  await runAdminAction(
                    { action: "update_global_logging", logging: patch.logging },
                    "update_logging"
                  );
                }
              }}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <section className="swiss-grid">
                <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">SYS.HOST // ALWAYS-ON SERVER PORTABILITY</span>
                    <span className="dymo-punch">[{data.users.length} TENANTS]</span>
                  </div>
                  <div className="p-4 sm:p-5 space-y-2.5 text-xs">
                    <p className="text-[var(--ink-secondary)]">
                      SYSTEM DB, SECRETS &amp; MEDIA CACHE LIVE UNDER <code className="text-[var(--ink-primary)]">./data/system</code> &amp;{" "}
                      <code className="text-[var(--ink-primary)]">./data/users</code>; PRIVATE ASSETS LIVE IN R2 BUCKET{" "}
                      <code className="text-[var(--ink-primary)]">{data.mediaStore.r2Bucket}</code>.
                    </p>
                    <pre className="telemetry-input p-3 text-xs overflow-x-auto max-w-full">
{`# Docker Compose / Production
docker compose up -d --build

# Native Node 22+ behind Cloudflare Tunnel
npm install && npm run build
npm run start`}
                    </pre>
                  </div>
                </div>
              </section>

              <section className="swiss-grid">
                <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
                  <div className="chrome-cap-strip">
                    <span className="dymo-punch">LIVE ./DATA/SYSTEM/GLOBAL_CONFIG.JSON SNAPSHOT</span>
                    <span className="dymo-punch">[READONLY]</span>
                  </div>
                  <div className="p-4 sm:p-5">
                    <pre className="telemetry-input p-3 text-[0.6875rem] max-h-52 overflow-auto max-w-full">
                      {JSON.stringify(globalCfg, null, 2)}
                    </pre>
                  </div>
                </div>
              </section>
            </div>
          </div>
        )}

        {/* TAB 04: UNIFIED SQLITE JOB QUEUE MONITOR */}
        {data && activeTab === "jobs" && (
          <AdminJobQueuePanel
            active={activeTab === "jobs"}
            onInspectTrace={(traceId) => {
              setTraceIdFilter(traceId);
              setActiveTab("observability");
            }}
          />
        )}
      </main>
      </div>
    </JobsPollerProvider>
  );
}

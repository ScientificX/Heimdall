"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AdminAntigravityGuardrailsPanel } from "@/components/admin/AdminAntigravityGuardrailsPanel";
import { AdminGatewayPoliciesPanel } from "@/components/admin/AdminGatewayPoliciesPanel";
import { AdminJobQueuePanel } from "@/components/admin/AdminJobQueuePanel";
import { AdminObservabilityPanel } from "@/components/admin/AdminObservabilityPanel";
import { AdminUsersAndInvitesPanel } from "@/components/admin/AdminUsersAndInvitesPanel";
import type { AdminPayload, AdminTab } from "@/components/admin/admin-types";
import { HeimdallBootChassis } from "@/components/ui/HeimdallBootChassis";
import { HeimdallCompletionDock, HeimdallSyncRail } from "@/components/ui/HeimdallLoader";
import { useCompletionTickets } from "@/hooks/useCompletionTickets";
import { JobsPollerProvider, useJobsPoller } from "@/hooks/useJobsPoller";
import {
  formatLogBackfillJobOutcome,
  formatLogBackfillQueuedNotice,
  isActiveJobStatus,
  isTerminalOrPausedJobStatus,
} from "@/shared/log-backfill-format";
import type { DirectImgenMode, GlobalConfig, GlobalFeaturePolicyConfig, PublicJobSummary } from "@/types";

/**
 * @module app/admin/page
 *
 * OWNS:
 *   `/admin` instance governance console shell: admin auth/403 gate, 4-tab nav,
 *   `/api/admin` state loader, mutation dispatcher, and `logs.backfill` tickets.
 *
 * COLLABORATORS:
 *   - Upstream: `/api/admin`, `/api/auth/me`, `useJobsPoller`, `useCompletionTickets`
 *   - Siblings: `@/components/admin/*Panel.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - `401` redirects to `/login?next=/admin`; `403` renders the hard-locked Forbidden chassis.
 *   - `trackedBackfillIdsRef` stays on this page so switching tabs mid-backfill still fires completion tickets.
 *
 * TRIAGE SWITCHBOARD (When X breaks in /admin -> open Y):
 *   - MediaStore driver / invites / user quotas & resets -> `@/components/admin/AdminUsersAndInvitesPanel.tsx`
 *   - Cascading feature policies / shared gateway / secrets -> `@/components/admin/AdminGatewayPoliciesPanel.tsx`
 *   - Prompt sanitization toggles / regex guardrails -> `@/components/admin/AdminAntigravityGuardrailsPanel.tsx`
 *   - OpenSearch sink / logs / global_config snapshot -> `@/components/admin/AdminObservabilityPanel.tsx`
 *   - Unified SQLite job queue monitor -> `@/components/admin/AdminJobQueuePanel.tsx`
 */

const ADMIN_TABS: ReadonlyArray<{ id: AdminTab; code: string; label: string }> = [
  { id: "users", code: "01", label: "USERS & INVITES" },
  { id: "gateway", code: "02", label: "GATEWAY & POLICIES" },
  { id: "observability", code: "03", label: "OBSERVABILITY & HOST" },
  { id: "jobs", code: "04", label: "JOB QUEUE" },
];

export default function AdminPage() {
  const [activeTab, setActiveTab] = useState<AdminTab>("users");
  const [traceIdFilter, setTraceIdFilter] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [data, setData] = useState<AdminPayload | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [allowedModelsInput, setAllowedModelsInput] = useState("");
  const [gwBaseUrlInput, setGwBaseUrlInput] = useState("http://127.0.0.1:8317");
  const [gwModelInput, setGwModelInput] = useState("gemini-3-pro-image-preview");
  const [vlmModelInput, setVlmModelInput] = useState("gemini-3-flash");
  const [gwDefaultCapInput, setGwDefaultCapInput] = useState("5");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const t = sp.get("tab");
    if (t === "gateway" || t === "observability" || t === "users" || t === "jobs") setActiveTab(t);
    const tr = sp.get("trace");
    if (tr) { setTraceIdFilter(tr); setActiveTab("observability"); }
  }, []);

  const loadAdminState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [adminRes, meRes] = await Promise.all([
        fetch("/api/admin", { cache: "no-store" }),
        fetch("/api/auth/me", { cache: "no-store" }),
      ]);
      if (adminRes.status === 401) return window.location.assign("/login?next=/admin");
      if (adminRes.status === 403) return setForbidden(true);
      const adminJson = (await adminRes.json()) as AdminPayload & { error?: string };
      if (!adminRes.ok || !adminJson.ok) {
        return setError(adminJson.error || `Failed to load admin state (HTTP ${adminRes.status})`);
      }
      if (meRes.ok) {
        const meJson = await meRes.json().catch(() => null);
        if (meJson?.user?.id) setSelfId(String(meJson.user.id));
      }
      setData(adminJson);
      const gc = adminJson.globalConfig;
      setAllowedModelsInput((gc.policies?.allowedSharedModels || []).join(", "));
      setGwBaseUrlInput(gc.integrations.imageGen.baseUrl || "http://127.0.0.1:8317");
      setGwModelInput(gc.integrations.imageGen.model || "gemini-3-pro-image-preview");
      setVlmModelInput(gc.enrichment?.vlmModel || "gemini-3-flash");
      setGwDefaultCapInput(String(gc.integrations.dailyAutoRenderCapDefault ?? 5));
    } catch {
      setError("Network error loading admin telemetry.");
    } finally {
      setLoading(false);
    }
  }, []);

  const { tickets, dismissTicket, pushTicket } = useCompletionTickets({ idPrefix: "adm", defaultCategory: "ADMIN" });
  const emitNotice = useCallback(
    (msg: string, category = "ADMIN") => { setNotice(msg); pushTicket({ tone: "done", category, message: msg }); },
    [pushTicket]
  );
  const reportError = useCallback(
    (msg: string, category: string) => { setError(msg); pushTicket({ tone: "fault", category, message: msg }); },
    [pushTicket]
  );

  const activeTabRef = useRef<AdminTab>(activeTab);
  activeTabRef.current = activeTab;
  const trackedBackfillIdsRef = useRef<Set<string>>(new Set());
  const notifiedBackfillIdsRef = useRef<Set<string>>(new Set());

  const notifyBackfillOutcome = useCallback(
    (job: PublicJobSummary) => {
      if (job.type !== "logs.backfill" || notifiedBackfillIdsRef.current.has(job.id)) return;
      notifiedBackfillIdsRef.current.add(job.id);
      trackedBackfillIdsRef.current.delete(job.id);
      const outcome = formatLogBackfillJobOutcome(job);
      if (outcome.ticketTone === "done") { setError(null); setNotice(outcome.message); }
      else { setNotice(null); setError(outcome.message); }
      const actionProps =
        (outcome.ticketTone === "fault" || outcome.ticketTone === "warn") && job.traceId
          ? { actionLabel: "Inspect Trace", onAction: () => { setTraceIdFilter(job.traceId); setActiveTab("observability"); } }
          : activeTabRef.current !== "observability"
            ? { actionLabel: "Open Logs", onAction: () => setActiveTab("observability") }
            : {};
      pushTicket({ tone: outcome.ticketTone, category: "OBSERVABILITY", message: outcome.message, detail: outcome.detail, durationMs: outcome.durationMs, ...actionProps });
    },
    [pushTicket]
  );

  const adminJobsPoller = useJobsPoller({
    enabled: Boolean(data) && !forbidden,
    scope: "all",
    limit: 100,
    onJobTransition: (job) => { if (job.type === "logs.backfill") notifyBackfillOutcome(job); },
  });

  useEffect(() => {
    for (const job of adminJobsPoller.jobs) {
      if (job.type !== "logs.backfill") continue;
      if (isActiveJobStatus(job.status)) notifiedBackfillIdsRef.current.delete(job.id);
      else if (trackedBackfillIdsRef.current.has(job.id) && isTerminalOrPausedJobStatus(job.status)) notifyBackfillOutcome(job);
    }
  }, [adminJobsPoller.jobs, notifyBackfillOutcome]);

  const handleBackfillQueued = useCallback(
    (job: PublicJobSummary, deduplicated: boolean, date?: string) => {
      notifiedBackfillIdsRef.current.delete(job.id);
      trackedBackfillIdsRef.current.add(job.id);
      const queued = formatLogBackfillQueuedNotice({ jobId: job.id, deduplicated, date });
      setError(null);
      setNotice(queued.message);
      pushTicket({
        tone: "queued", category: "OBSERVABILITY", message: queued.message, detail: queued.detail,
        ...(activeTabRef.current !== "jobs" ? { actionLabel: "View Queue", onAction: () => setActiveTab("jobs") } : {}),
      });
      void adminJobsPoller.refreshNow();
    },
    [adminJobsPoller, pushTicket]
  );

  useEffect(() => { void loadAdminState(); }, [loadAdminState]);

  async function runAdminAction(payload: Record<string, unknown>, busyKey: string) {
    setBusyAction(busyKey); setError(null); setNotice(null);
    try {
      const res = await fetch("/api/admin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (res.status === 401) { window.location.assign("/login?next=/admin"); return null; }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) { reportError(json?.error || `Action failed (HTTP ${res.status})`, "ADMIN"); return null; }
      await loadAdminState();
      return json;
    } catch {
      reportError("Network error executing admin action.", "ADMIN");
      return null;
    } finally {
      setBusyAction(null);
    }
  }

  const patchPolicy = async (patch: Partial<GlobalFeaturePolicyConfig>, noticeMsg?: string) => {
    const res = await runAdminAction({ action: "update_global_policies", policies: patch }, "policies");
    if (res && noticeMsg) emitNotice(noticeMsg, "POLICY");
  };

  const patchGlobalImageGen = async (
    patch: Partial<GlobalConfig["integrations"]["imageGen"]>,
    defaultCap?: number,
    noticeMsg?: string,
    directImgenMode?: DirectImgenMode
  ) => {
    const res = await runAdminAction(
      { action: "update_global_image_gen", imageGen: patch, ...(typeof defaultCap === "number" ? { dailyAutoRenderCapDefault: defaultCap } : {}), ...(directImgenMode ? { directImgenMode } : {}) },
      "image_gen"
    );
    if (res && noticeMsg) emitNotice(noticeMsg, "GATEWAY");
  };

  if (!data && !forbidden) return <HeimdallBootChassis variant="admin" error={error} onRetry={() => void loadAdminState()} />;
  if (forbidden) {
    return (
      <div className="min-h-[100dvh] safe-page-6 bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex items-center justify-center">
        <div className="max-w-md w-full swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">HEIMDALL // ADMIN GOVERNANCE</span>
              <span className="vinyl-sticker vinyl-sticker--crimson">[403 FORBIDDEN]</span>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 text-[var(--signal-crimson)]">ADMINISTRATOR ROLE REQUIRED FOR THIS ROUTE.</div>
              <Link href="/" className="action-cell action-cell--volt chrome-frame inline-block px-4 py-2 text-xs">&lt;- RETURN TO WORKSPACE</Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <JobsPollerProvider value={adminJobsPoller}>
      <div className="min-h-[100dvh] pt-safe px-safe pb-safe bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <HeimdallCompletionDock tickets={tickets} onDismiss={dismissTicket} bottomOffsetClass="bottom-5" />
        {/* === [1] Sticky Admin Header & 4-Tab Navigation Strip === */}
        <header className="sticky top-0 z-40 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)]">
          <div className="max-w-6xl mx-auto px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <span className="text-xs sm:text-sm font-bold uppercase tracking-[0.08em]">HEIMDALL // ADMIN PORTAL</span>
              <span className="border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-0.5 text-[0.625rem] uppercase text-[var(--ink-primary)]">INSTANCE CONTROL</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Link href="/" className="action-cell px-3 py-1.5 text-[0.6875rem]">&lt;- WORKSPACE</Link>
              <button type="button" onClick={async () => { try { await fetch("/api/auth/logout", { method: "POST" }); } finally { window.location.assign("/login"); } }} className="action-cell action-cell--crimson px-3 py-1.5 text-[0.6875rem]">SIGN OUT</button>
            </div>
          </div>
          <div className="border-t border-[var(--border-grid)] bg-[var(--bg-panel)]">
            <div className="max-w-6xl mx-auto px-3 sm:px-5">
              <div className="flex overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)] border-x border-[var(--border-grid)]">
                {ADMIN_TABS.map((t) => (
                  <button
                    key={t.id} type="button" onClick={() => setActiveTab(t.id)}
                    className={`px-4 py-2 text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap ${activeTab === t.id ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold" : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold hover:bg-[var(--bg-recessed)] hover:text-[var(--ink-primary)]"}`}
                  >
                    [{t.code}] {t.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <HeimdallSyncRail active={loading && Boolean(data)} tone="cyan" className="absolute bottom-0 inset-x-0" />
        </header>

        {/* === [2] Status Banners & Active Admin Tab Panel === */}
        <main className="max-w-6xl mx-auto px-3 sm:px-5 py-5 space-y-5">
          {error && <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-4 py-2.5 text-xs text-[var(--signal-crimson)]">ERROR // {error}</div>}
          {notice && <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">OK // {notice}</div>}
          {data && activeTab === "users" && (
            <AdminUsersAndInvitesPanel data={data} selfId={selfId} busyAction={busyAction} runAdminAction={runAdminAction} emitNotice={emitNotice} onError={(msg) => reportError(msg, "ADMIN")} />
          )}
          {data && activeTab === "gateway" && (
            <div className="space-y-5">
              <AdminGatewayPoliciesPanel
                data={data} busyAction={busyAction}
                allowedModelsInput={allowedModelsInput} setAllowedModelsInput={setAllowedModelsInput}
                gwBaseUrlInput={gwBaseUrlInput} setGwBaseUrlInput={setGwBaseUrlInput}
                gwModelInput={gwModelInput} setGwModelInput={setGwModelInput}
                vlmModelInput={vlmModelInput} setVlmModelInput={setVlmModelInput}
                gwDefaultCapInput={gwDefaultCapInput} setGwDefaultCapInput={setGwDefaultCapInput}
                runAdminAction={runAdminAction} patchPolicy={patchPolicy} patchGlobalImageGen={patchGlobalImageGen}
                emitNotice={emitNotice} onError={(msg) => reportError(msg, "GATEWAY")}
                onGatewayTicket={(json) => pushTicket({ tone: json.ok ? "done" : "fault", category: "GATEWAY", durationMs: json.latencyMs, message: json.ok ? `Shared gateway online (${json.imageModels.length} image models)` : json.error || "Shared gateway unreachable" })}
              />
              <AdminAntigravityGuardrailsPanel data={data} busyAction={busyAction} runAdminAction={runAdminAction} emitNotice={emitNotice} onError={(msg) => reportError(msg, "GATEWAY")} />
            </div>
          )}
          {data && activeTab === "observability" && (
            <AdminObservabilityPanel data={data} traceIdFilter={traceIdFilter} onClearTraceId={() => setTraceIdFilter(null)} onBackfillQueued={handleBackfillQueued} runAdminAction={runAdminAction} />
          )}
          {data && activeTab === "jobs" && (
            <AdminJobQueuePanel active={activeTab === "jobs"} onInspectTrace={(traceId) => { setTraceIdFilter(traceId); setActiveTab("observability"); }} />
          )}
        </main>
      </div>
    </JobsPollerProvider>
  );
}

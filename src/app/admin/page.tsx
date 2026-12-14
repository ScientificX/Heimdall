"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { AuthUser, GlobalConfig, MediaStoreDriver, StylePackId } from "@/lib/types";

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
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function AdminPage() {
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [selfId, setSelfId] = useState<string | null>(null);
  const [data, setData] = useState<AdminPayload | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteQuota, setInviteQuota] = useState("5");
  const [inviteExpiryHours, setInviteExpiryHours] = useState("72");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({});
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordInput, setResetPasswordInput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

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
    } catch {
      setError("Network error loading admin telemetry.");
    } finally {
      setLoading(false);
    }
  }, []);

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
        setError(json?.error || `Action failed (HTTP ${res.status})`);
        return null;
      }
      await loadAdminState();
      return json;
    } catch {
      setError("Network error executing admin action.");
      return null;
    } finally {
      setBusyAction(null);
    }
  }

  async function handleMintInvite(e: React.FormEvent) {
    e.preventDefault();
    const res = await runAdminAction(
      {
        action: "create_invite",
        label: inviteLabel.trim(),
        dailyRenderQuota: Number.parseInt(inviteQuota, 10) || 5,
        expiresHours: Number.parseInt(inviteExpiryHours, 10) || 72,
      },
      "create_invite"
    );
    if (res?.invitePath && typeof window !== "undefined") {
      setLatestInviteUrl(`${window.location.origin}${res.invitePath}`);
      setCopiedInvite(false);
      setInviteLabel("");
      setNotice("New single-use invite link minted.");
    }
  }

  if (loading && !data && !forbidden) {
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-void)] text-[var(--ink-primary)] flex items-center justify-center p-6">
        <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] px-6 py-4 text-xs uppercase tracking-[0.08em]">
          LOADING ADMIN CONSOLE...
        </div>
      </div>
    );
  }

  if (forbidden) {
    return (
      <div className="min-h-[100dvh] bg-[var(--bg-void)] text-[var(--ink-primary)] flex items-center justify-center p-6">
        <div className="max-w-md w-full border border-[var(--border-grid)] bg-[var(--bg-panel)]">
          <div className="cap-strip">
            <span>HEIMDALL // ADMIN GOVERNANCE</span>
            <span>[403 FORBIDDEN]</span>
          </div>
          <div className="p-5 space-y-4 text-xs">
            <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 text-[var(--signal-crimson)]">
              ADMINISTRATOR ROLE REQUIRED FOR THIS ROUTE.
            </div>
            <Link href="/" className="action-cell action-cell--volt inline-block px-4 py-2 text-xs">
              &lt;- RETURN TO WORKSPACE
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const usersById = new Map((data?.users || []).map((u) => [u.id, u]));

  return (
    <div className="min-h-[100dvh] bg-[var(--bg-void)] text-[var(--ink-primary)]">
      <header className="sticky top-0 z-40 border-b border-[var(--border-grid)] bg-[var(--bg-void)]">
        <div className="max-w-7xl mx-auto px-3 sm:px-5 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-xs sm:text-sm font-bold uppercase tracking-[0.08em]">
              HEIMDALL // ADMIN GOVERNANCE
            </span>
            <span className="border border-[var(--border-strong)] px-2 py-0.5 text-[10px] uppercase text-[var(--signal-primary-ink)]">
              MULTI-TENANT CONTROL
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Link href="/" className="action-cell px-3 py-1.5 text-[11px]">
              &lt;- APP
            </Link>
            <button
              type="button"
              onClick={async () => {
                await fetch("/api/auth/logout", { method: "POST" });
                window.location.assign("/login");
              }}
              className="action-cell action-cell--crimson px-3 py-1.5 text-[11px]"
            >
              SIGN OUT
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-3 sm:px-5 py-5 space-y-5">
        {error && (
          <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-4 py-2.5 text-xs text-[var(--signal-crimson)]">
            ERROR // {error}
          </div>
        )}
        {notice && (
          <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-4 py-2.5 text-xs text-[var(--signal-primary-ink)]">
            OK // {notice}
          </div>
        )}

        {data && (
          <>
            {/* 1. MediaStore & R2 Storage */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 border border-[var(--border-grid)] bg-[var(--bg-panel)]">
                <div className="cap-strip">
                  <span>MEDIASTORE &amp; CLOUDFLARE R2 ENGINE</span>
                  <span>[DRIVER: {data.mediaStore.driver.toUpperCase()}]</span>
                </div>
                <div className="p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 flex-1 min-w-[260px]">
                    <div>
                      <div className="text-[10px] text-[var(--ink-muted)] uppercase">DRIVER</div>
                      <div className="font-bold text-[var(--signal-primary-ink)]">
                        {data.mediaStore.driver === "r2" ? "R2 + TIER-2 DISK + RAM" : "LOCAL DISK"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--ink-muted)] uppercase">R2 BUCKET</div>
                      <div className="font-bold">{data.mediaStore.r2Bucket || "heimdall"}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--ink-muted)] uppercase">RAM LRU ENTRIES</div>
                      <div className="font-bold tabular-nums">{data.mediaStore.ramCache.entries}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-[var(--ink-muted)] uppercase">RAM CACHE USAGE</div>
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
                        setNotice(`Switched global MediaStore driver to ${nextDriver.toUpperCase()}.`);
                      }
                    }}
                    className="action-cell action-cell--volt px-4 py-2 text-xs shrink-0"
                  >
                    SWITCH TO {data.mediaStore.driver === "r2" ? "LOCAL DISK" : "CLOUDFLARE R2"}
                  </button>
                </div>
              </div>
            </section>

            {/* 2. Invite Links */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 border border-[var(--border-grid)] bg-[var(--bg-panel)]">
                <div className="cap-strip">
                  <span>SINGLE-USE INVITE LINKS ({data.invites.length})</span>
                  <span>[ONBOARDING]</span>
                </div>
                <div className="p-4 sm:p-5 space-y-4">
                  <form onSubmit={handleMintInvite} className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end text-xs">
                    <div>
                      <label className="block text-[10px] uppercase text-[var(--ink-secondary)] mb-1">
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
                      <label className="block text-[10px] uppercase text-[var(--ink-secondary)] mb-1">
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
                      <label className="block text-[10px] uppercase text-[var(--ink-secondary)] mb-1">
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
                      className="action-cell action-cell--volt py-2 px-3 text-xs font-bold"
                    >
                      {busyAction === "create_invite" ? "[MINTING...]" : "+ MINT INVITE"}
                    </button>
                  </form>

                  {latestInviteUrl && (
                    <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="text-[10px] font-bold uppercase text-[var(--signal-primary-ink)]">
                          ONE-TIME INVITE URL (SHARE ONCE — HASHED AT REST)
                        </div>
                        <code className="block text-[11px] break-all text-[var(--ink-primary)] mt-1">
                          {latestInviteUrl}
                        </code>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(latestInviteUrl);
                          setCopiedInvite(true);
                          setTimeout(() => setCopiedInvite(false), 2000);
                        }}
                        className="action-cell action-cell--volt px-3 py-1.5 text-[11px] shrink-0"
                      >
                        {copiedInvite ? "[COPIED]" : "COPY URL"}
                      </button>
                    </div>
                  )}

                  <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] bg-[var(--bg-void)] max-h-64 overflow-y-auto">
                    {data.invites.length === 0 ? (
                      <div className="p-3 text-xs text-[var(--ink-muted)]">NO INVITES MINTED YET.</div>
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
                            className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold">
                                {inv.label || "(Unlabeled Invite)"}{" "}
                                <span className="text-[10px] text-[var(--ink-muted)]">#{inv.id}</span>
                              </div>
                              <div className="text-[10px] text-[var(--ink-secondary)] tabular-nums">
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
                                className="action-cell action-cell--crimson px-2.5 py-1 text-[10px]"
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

            {/* 3. User Governance */}
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 border border-[var(--border-grid)] bg-[var(--bg-panel)]">
                <div className="cap-strip">
                  <span>TENANT USER GOVERNANCE ({data.users.length})</span>
                  <span>[ISOLATED DATABASES &amp; QUOTAS]</span>
                </div>
                <div className="divide-y divide-[var(--border-grid)]">
                  {data.users.map((u) => {
                    const isSelf = Boolean(selfId && u.id === selfId);
                    return (
                      <div key={u.id} className="p-4 space-y-3 text-xs">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-sm">{u.displayName}</span>
                              <span className="text-[var(--signal-primary-ink)]">@{u.slug}</span>
                              <span className="border border-[var(--border-strong)] px-1.5 py-0.5 text-[10px] uppercase">
                                {u.role}
                              </span>
                              <span className="border border-[var(--border-grid)] px-1.5 py-0.5 text-[10px] uppercase text-[var(--ink-secondary)]">
                                {u.stylePack}
                              </span>
                              {u.status === "disabled" && (
                                <span className="border border-[var(--signal-crimson)] text-[var(--signal-crimson)] px-1.5 py-0.5 text-[10px] uppercase">
                                  DISABLED
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-[var(--ink-secondary)] tabular-nums flex flex-wrap gap-3">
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
                                if (res) setNotice(`Updated ${u.displayName}'s daily render quota.`);
                              }}
                              className="action-cell px-2.5 py-1 text-[10px]"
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
                                if (res) setNotice(`Set ${u.displayName} status to ${nextStatus.toUpperCase()}.`);
                              }}
                              className={`action-cell px-2.5 py-1 text-[10px] disabled:opacity-40 ${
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
                              className="action-cell px-2.5 py-1 text-[10px]"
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
                                  setNotice(`Password reset & sessions revoked for ${u.displayName}.`);
                                }
                              }}
                              className="action-cell action-cell--volt px-3 py-1.5 text-[10px]"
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
      </main>
    </div>
  );
}

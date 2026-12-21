"use client";

import React, { useEffect, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import {
  formatMb,
  type AdminPayload,
  type EmitAdminNoticeFn,
  type RunAdminActionFn,
} from "@/components/admin/admin-types";
import type { MediaStoreDriver } from "@/types";

/**
 * @module components/admin/AdminUsersAndInvitesPanel
 *
 * OWNS:
 *   Admin Tab `01`: MediaStore/R2 driver toggle and cache stats, single-use
 *   invite mint/copy/revoke workflow, and tenant user governance cards
 *   (daily quotas, enable/disable, password reset).
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/admin/page.tsx`
 *   - Siblings: `./admin-types.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Self-disable button is disabled when `u.id === selfId` to prevent admins from locking out their own session.
 *   - One-time invite URLs are hashed at rest; the plaintext URL is held only in ephemeral `latestInviteUrl` state.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Invite URL fails to copy -> clipboard catch branch sets `onError`
 *   - Quota draft out of sync after reload -> `quotaDrafts` state + `[data.users]` sync effect
 */

export interface AdminUsersAndInvitesPanelProps {
  data: AdminPayload;
  selfId: string | null;
  busyAction: string | null;
  runAdminAction: RunAdminActionFn;
  emitNotice: EmitAdminNoticeFn;
  onError: (msg: string) => void;
}

export function AdminUsersAndInvitesPanel({
  data,
  selfId,
  busyAction,
  runAdminAction,
  emitNotice,
  onError,
}: AdminUsersAndInvitesPanelProps) {
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteQuota, setInviteQuota] = useState("5");
  const [inviteExpiryHours, setInviteExpiryHours] = useState("72");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordInput, setResetPasswordInput] = useState("");
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(data.users.map((u) => [u.id, String(u.dailyRenderQuota)]))
  );

  useEffect(() => {
    setQuotaDrafts(Object.fromEntries(data.users.map((u) => [u.id, String(u.dailyRenderQuota)])));
  }, [data.users]);

  const usersById = new Map(data.users.map((u) => [u.id, u]));

  async function handleMintInvite(e: React.FormEvent) {
    e.preventDefault();
    if (busyAction === "create_invite") return;
    const parsedQuota = Number.parseInt(inviteQuota, 10);
    const parsedHours = Number.parseInt(inviteExpiryHours, 10);
    const defaultQuota = data.globalConfig.integrations.dailyAutoRenderCapDefault ?? 5;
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

  return (
    <>
      {/* === [1] MediaStore & Cloudflare R2 Driver Panel === */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">MEDIASTORE &amp; CLOUDFLARE R2 ENGINE</span>
            <span className="dymo-punch">[DRIVER: {data.mediaStore.driver.toUpperCase()}]</span>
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
                  {formatMb(data.mediaStore.ramCache.bytes)} / {formatMb(data.mediaStore.ramCache.maxBytes)}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={busyAction === "toggle_driver"}
              onClick={async () => {
                const nextDriver: MediaStoreDriver = data.mediaStore.driver === "r2" ? "local" : "r2";
                const res = await runAdminAction(
                  { action: "update_global_media_store", driver: nextDriver },
                  "toggle_driver"
                );
                if (res) {
                  emitNotice(`Switched global MediaStore driver to ${nextDriver.toUpperCase()}.`, "STORAGE");
                }
              }}
              className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs shrink-0"
            >
              SWITCH TO {data.mediaStore.driver === "r2" ? "LOCAL DISK" : "CLOUDFLARE R2"}
            </button>
          </div>
        </div>
      </section>

      {/* === [2] Single-Use Invite Links Mint & Registry === */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">SINGLE-USE INVITE LINKS ({data.invites.length})</span>
            <span className="dymo-punch">[ONBOARDING]</span>
          </div>
          <div className="p-4 sm:p-5 space-y-4">
            <form onSubmit={handleMintInvite} className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end text-xs">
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
                      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
                      await navigator.clipboard.writeText(latestInviteUrl);
                      setCopiedInvite(true);
                      setTimeout(() => setCopiedInvite(false), 2000);
                    } catch {
                      onError("Clipboard unavailable — copy the invite URL manually above.");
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
                  : `grid grid-cols-1 ${data.invites.length > 1 ? "lg:grid-cols-2" : ""} gap-[1px] bg-[var(--border-grid)]`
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
                            runAdminAction({ action: "revoke_invite", inviteId: inv.id }, `revoke:${inv.id}`)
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

      {/* === [3] Tenant User Governance Cards === */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">TENANT USER GOVERNANCE ({data.users.length})</span>
            <span className="dymo-punch">[ISOLATED DATABASES &amp; QUOTAS]</span>
          </div>
          <div className={`grid grid-cols-1 ${data.users.length > 1 ? "lg:grid-cols-2" : ""} gap-[1px] bg-[var(--border-grid)]`}>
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
                          TODAY RENDERS: {u.todaySharedRenders}/{u.dailyRenderQuota} SHARED · {u.todayByokRenders} BYOK
                        </span>
                        <span>
                          BYOK:{" "}
                          {u.hasByokGeminiKey || u.hasByokCliProxyKey
                            ? [u.hasByokGeminiKey ? "GEMINI" : "", u.hasByokCliProxyKey ? "CLIPROXY" : ""]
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
                        onChange={(e) => setQuotaDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))}
                        className="telemetry-input w-20 px-2 py-1 text-xs tabular-nums"
                      />
                      <button
                        type="button"
                        disabled={busyAction === `quota:${u.id}`}
                        onClick={async () => {
                          const q = Number.parseInt(quotaDrafts[u.id] || "0", 10);
                          const res = await runAdminAction(
                            { action: "update_user", userId: u.id, dailyRenderQuota: Number.isNaN(q) ? 5 : q },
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
                            { action: "reset_user_password", userId: u.id, newPassword: resetPasswordInput },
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
  );
}

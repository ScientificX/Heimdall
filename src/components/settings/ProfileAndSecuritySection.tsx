"use client";

import React, { useEffect, useRef, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type { AppConfig, CurrentUserPayload, StylePackId } from "@/types";

/**
 * @module components/settings/ProfileAndSecuritySection
 *
 * OWNS:
 *   Account quota readout, persona/style-pack prompt form, likeness photo
 *   uploader (`/api/profile/photo`), and password change form (`/api/auth/change-password`).
 *
 * COLLABORATORS:
 *   - Upstream: `ControlPlaneView.tsx`
 *   - Siblings: `FeatureFlagsSection.tsx`, `GatewayAndLocationSection.tsx`, `TasteAndAuditSection.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - `embedded={true}` omits the outer chrome cap strip when wrapped inside a mobile `FoldRegion`.
 *   - Photo upload accepts JPEG/PNG/WebP up to 15 MB and resets the `<input type="file">` value after upload.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Password mismatch or short-length error -> `handleChangePassword()`
 *   - Likeness photo stuck on stale image -> `photoOverrideUrl` sync effect
 */
export function ProfileAndSecuritySection({
  currentUser,
  profileRefUrl = null,
  onProfilePhotoChanged,
  config,
  onUpdateConfig,
  embedded = false,
}: {
  currentUser: CurrentUserPayload;
  profileRefUrl?: string | null;
  onProfilePhotoChanged?: () => Promise<void>;
  config: AppConfig;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  embedded?: boolean;
}) {
  const [profileDisplayName, setProfileDisplayName] = useState(config.userProfile.displayName);
  const [profileStylePack, setProfileStylePack] = useState<StylePackId>(config.userProfile.stylePack);
  const [subjectDescription, setSubjectDescription] = useState(config.userProfile.subjectDescription);
  const [appearanceNotes, setAppearanceNotes] = useState(config.userProfile.appearanceNotes);
  const [buildSummary, setBuildSummary] = useState(config.userProfile.buildSummary);
  const [backdropSetting, setBackdropSetting] = useState(config.userProfile.backdropSetting);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savedProfileMsg, setSavedProfileMsg] = useState(false);

  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [photoUploading, setPhotoUploading] = useState(false);
  const [photoOverrideUrl, setPhotoOverrideUrl] = useState<string | null | undefined>(undefined);
  const [photoMsg, setPhotoMsg] = useState<string | null>(null);
  const [photoErr, setPhotoErr] = useState<string | null>(null);

  const [curPassword, setCurPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [pwErr, setPwErr] = useState<string | null>(null);

  useEffect(() => {
    setProfileDisplayName(config.userProfile.displayName);
    setProfileStylePack(config.userProfile.stylePack);
    setSubjectDescription(config.userProfile.subjectDescription);
    setAppearanceNotes(config.userProfile.appearanceNotes);
    setBuildSummary(config.userProfile.buildSummary);
    setBackdropSetting(config.userProfile.backdropSetting);
  }, [
    config.userProfile.displayName,
    config.userProfile.stylePack,
    config.userProfile.subjectDescription,
    config.userProfile.appearanceNotes,
    config.userProfile.buildSummary,
    config.userProfile.backdropSetting,
  ]);

  useEffect(() => {
    setPhotoOverrideUrl(undefined);
  }, [profileRefUrl, currentUser.id]);

  const effectiveProfileRefUrl = photoOverrideUrl === undefined ? profileRefUrl : photoOverrideUrl;

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    if (savingProfile) return;
    setSavingProfile(true);
    try {
      await onUpdateConfig({
        userProfile: {
          displayName: profileDisplayName.trim() || config.userProfile.displayName,
          stylePack: profileStylePack,
          subjectDescription: subjectDescription.trim() || config.userProfile.subjectDescription,
          appearanceNotes: appearanceNotes.trim() || config.userProfile.appearanceNotes,
          buildSummary: buildSummary.trim() || config.userProfile.buildSummary,
          backdropSetting: backdropSetting.trim() || config.userProfile.backdropSetting,
        },
      });
      setSavedProfileMsg(true);
      setTimeout(() => setSavedProfileMsg(false), 2200);
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (pwBusy) return;
    setPwMsg(null);
    setPwErr(null);
    if (!curPassword || newPassword.length < 8) {
      setPwErr("Enter current password and a new password of at least 8 characters.");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPwErr("New passwords do not match.");
      return;
    }
    setPwBusy(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: curPassword, newPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setPwErr(data?.error || `Password update failed (HTTP ${res.status})`);
        return;
      }
      setCurPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      setPwMsg("Password updated.");
    } catch {
      setPwErr("Network error updating password.");
    } finally {
      setPwBusy(false);
    }
  }

  async function handleUploadProfilePhoto(file: File | null) {
    if (!file) return;
    setPhotoErr(null);
    setPhotoMsg(null);
    setPhotoUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/profile/photo", { method: "POST", body: fd });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        setPhotoErr(json?.error || `Upload failed (HTTP ${res.status})`);
        return;
      }
      if (typeof json?.profileRefUrl === "string" && json.profileRefUrl) {
        setPhotoOverrideUrl(json.profileRefUrl);
      }
      setPhotoMsg("Likeness photo updated.");
      await onProfilePhotoChanged?.();
    } catch {
      setPhotoErr("Network error uploading likeness photo.");
    } finally {
      setPhotoUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  }

  async function handleRemoveProfilePhoto() {
    setPhotoErr(null);
    setPhotoMsg(null);
    setPhotoUploading(true);
    try {
      const res = await fetch("/api/profile/photo", { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        setPhotoErr(json?.error || "Failed to remove likeness photo.");
        return;
      }
      setPhotoOverrideUrl(null);
      setPhotoMsg("Likeness photo removed.");
      await onProfilePhotoChanged?.();
    } catch {
      setPhotoErr("Network error removing likeness photo.");
    } finally {
      setPhotoUploading(false);
    }
  }

  const body = (
    <div className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-3 gap-5">
      {/* === [1] Quota Summary & Persona Prompt Form === */}
      <form onSubmit={handleSaveProfile} className="lg:col-span-2 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border-grid)]">
          <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
            SHARED TODAY QUOTA:{" "}
            <strong className="text-[var(--ink-primary)] tabular-nums">
              {currentUser.todaySharedRenders}/{currentUser.dailyRenderQuota}
            </strong>{" "}
            · BYOK TODAY:{" "}
            <strong className="text-[var(--ink-primary)] tabular-nums">
              {currentUser.todayByokRenders}
            </strong>
          </div>
          <button
            type="submit"
            disabled={savingProfile}
            className="action-cell action-cell--volt chrome-frame px-3 py-1.5 text-[0.6875rem]"
          >
            {savingProfile ? (
              <HeimdallActionBusy label="SAVING" tone="volt" />
            ) : savedProfileMsg ? (
              "[PROFILE SAVED]"
            ) : (
              "SAVE PERSONA"
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              DISPLAY NAME
            </label>
            <input
              value={profileDisplayName}
              onChange={(e) => setProfileDisplayName(e.target.value)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              STYLE PACK (HD-028)
            </label>
            <select
              value={profileStylePack}
              onChange={(e) => setProfileStylePack(e.target.value as StylePackId)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            >
              <option value="menswear">MENSWEAR</option>
              <option value="womenswear">WOMENSWEAR</option>
              <option value="unisex">UNISEX</option>
            </select>
          </div>
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              LOOKBOOK SUBJECT PROMPT
            </label>
            <input
              value={subjectDescription}
              onChange={(e) => setSubjectDescription(e.target.value)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              BUILD / PROPORTIONS
            </label>
            <input
              value={buildSummary}
              onChange={(e) => setBuildSummary(e.target.value)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              LIKENESS NOTES
            </label>
            <input
              value={appearanceNotes}
              onChange={(e) => setAppearanceNotes(e.target.value)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              BACKDROP SETTING
            </label>
            <input
              value={backdropSetting}
              onChange={(e) => setBackdropSetting(e.target.value)}
              className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
            />
          </div>
        </div>

        {/* === [2] Likeness Reference Photo Uploader === */}
        <div className="pt-3 border-t border-[var(--border-grid)] flex flex-wrap items-center gap-4">
          <div className="w-20 h-24 border border-[var(--border-strong)] bg-[var(--bg-void)] shrink-0 overflow-hidden flex items-center justify-center">
            {effectiveProfileRefUrl ? (
              <img
                src={effectiveProfileRefUrl}
                alt="Likeness reference"
                className="w-full h-full object-cover"
              />
            ) : (
              <span className="text-[0.5625rem] text-[var(--ink-muted)] text-center px-1 uppercase">
                NO PHOTO
              </span>
            )}
          </div>
          <div className="flex-1 min-w-[200px] space-y-2">
            <div className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              LIKENESS REFERENCE PHOTO (FOR LOOKBOOK GENERATION)
            </div>
            <p className="text-[0.6875rem] text-[var(--ink-muted)]">
              STORED PRIVATELY PER USER (JPEG/PNG/WEBP, MAX 15 MB).
            </p>
            <input
              ref={photoInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              onChange={(e) => void handleUploadProfilePhoto(e.target.files?.[0] || null)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={photoUploading}
                onClick={() => photoInputRef.current?.click()}
                className="action-cell action-cell--volt px-3 py-1.5 text-[0.6875rem]"
              >
                {photoUploading ? (
                  <HeimdallActionBusy label="UPLOADING" tone="volt" />
                ) : effectiveProfileRefUrl ? (
                  "REPLACE PHOTO"
                ) : (
                  "UPLOAD PHOTO"
                )}
              </button>
              {effectiveProfileRefUrl && (
                <button
                  type="button"
                  disabled={photoUploading}
                  onClick={() => void handleRemoveProfilePhoto()}
                  className="action-cell action-cell--crimson px-3 py-1.5 text-[0.6875rem]"
                >
                  REMOVE
                </button>
              )}
              {photoMsg && (
                <span className="text-[0.6875rem] text-[var(--signal-primary-ink)]">
                  {photoMsg}
                </span>
              )}
              {photoErr && (
                <span className="text-[0.6875rem] text-[var(--signal-crimson)]">{photoErr}</span>
              )}
            </div>
          </div>
        </div>
      </form>

      {/* === [3] Account Password Form === */}
      <form
        onSubmit={handleChangePassword}
        className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3.5 space-y-2.5 text-xs"
      >
        <div className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
          CHANGE ACCOUNT PASSWORD
        </div>
        {pwErr && (
          <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-2.5 py-1.5 text-[0.6875rem] text-[var(--signal-crimson)]">
            {pwErr}
          </div>
        )}
        {pwMsg && (
          <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-2.5 py-1.5 text-[0.6875rem] text-[var(--signal-primary-ink)]">
            {pwMsg}
          </div>
        )}
        <input
          type="password"
          autoComplete="current-password"
          value={curPassword}
          onChange={(e) => setCurPassword(e.target.value)}
          placeholder="Current password"
          className="telemetry-input w-full px-2.5 py-1.5 text-xs"
        />
        <input
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          placeholder="New password (>= 8 chars)"
          className="telemetry-input w-full px-2.5 py-1.5 text-xs"
        />
        <input
          type="password"
          autoComplete="new-password"
          value={confirmNewPassword}
          onChange={(e) => setConfirmNewPassword(e.target.value)}
          placeholder="Confirm new password"
          className="telemetry-input w-full px-2.5 py-1.5 text-xs"
        />
        <button type="submit" disabled={pwBusy} className="action-cell w-full py-1.5 text-[0.6875rem]">
          {pwBusy ? <HeimdallActionBusy label="UPDATING" tone="volt" /> : "UPDATE PASSWORD"}
        </button>
      </form>
    </div>
  );

  if (embedded) return body;

  return (
    <section className="swiss-grid">
      <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">USER.TENANT // ACCOUNT, PERSONA &amp; STYLE PACK</span>
          <span className="dymo-punch">
            [@{currentUser.slug.toUpperCase()} · {currentUser.role.toUpperCase()}]
          </span>
        </div>
        {body}
      </div>
    </section>
  );
}

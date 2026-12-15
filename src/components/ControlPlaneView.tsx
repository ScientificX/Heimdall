"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArchivedQueuePanel } from "@/components/ArchivedQueuePanel";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  isLaneCalibrated,
  STYLE_LANE_IDS,
} from "@/lib/taste-lanes";
import type {
  AntigravityBridgeStatus,
  AppConfig,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  CurrentUserPayload,
  DirectImgenMode,
  FormalityCombinationAudit,
  Garment,
  ImageGenProtocol,
  ImageGenProvider,
  InstancePolicySummary,
  StyleLaneId,
  StylePackId,
  TasteProfileConfig,
} from "@/lib/types";

export interface GatewayProbeResult {
  ok: boolean;
  provider: ImageGenProvider;
  endpoint: string;
  latencyMs: number;
  models: string[];
  imageModels: string[];
  warning?: string;
  error?: string;
}

interface ControlPlaneViewProps {
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  profileRefUrl?: string | null;
  onProfilePhotoChanged?: () => Promise<void>;
  config: AppConfig;
  theme?: "dark" | "light";
  onToggleTheme?: () => void;
  hasGeminiKey: boolean;
  todayLiveRendersCount: number;
  bakeQueue: BakeQueueItem[];
  archivedCombinations: ArchivedCombination[];
  garmentsById: Map<string, Garment>;
  studioCutoutDefault: boolean;
  lookbooksCount: number;
  garmentsCount: number;
  antigravityBridge?: AntigravityBridgeStatus;
  activeBakingHashes?: string[];
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onResetTasteCalibration?: (lane?: CalibrationLaneId) => Promise<void>;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSaveApiKey: (
    key: string,
    keyType: "gemini" | "cli_proxy",
    scope?: "user" | "system"
  ) => Promise<void>;
  onProbeGateway: (override?: {
    provider?: ImageGenProvider;
    baseUrl?: string;
    protocol?: ImageGenProtocol;
  }) => Promise<GatewayProbeResult>;
  onFlushBakeQueueToAntigravity?: () => Promise<void>;
  onRemoveBakeQueueItem: (signatureHash?: string, clearAll?: boolean) => Promise<void>;
  onRestoreArchived: (signatureHash: string) => Promise<void>;
  onRestoreAllArchived: () => Promise<void>;
  onUpdateArchivedReason: (signatureHash: string, reason: string) => Promise<void>;
  onOpenQueuesHub?: (view: "all" | "archived" | "bake" | "calibration") => void;
}

function buildFlagDescriptions(cityShort: string): {
  key: keyof AppConfig["features"];
  title: string;
  desc: string;
}[] {
  return [
    {
      key: "deckCyclerDefault",
      title: "Open Today in Spotlight Deck Cycler by Default",
      desc: "Off by default (opens classic Top-5 List first, with 1-tap switch into the 75-look Spotlight Deck Cycler).",
    },
    {
      key: "lookbookOnlyInDeck",
      title: "Deck Cycler: 1:1 Full-Body Photos Only by Default",
      desc: "Off by default (includes all 75 ranked looks with 1:1 full-body photos ranked first + extra studio-cutout permutations).",
    },
    {
      key: "studioCutoutView",
      title: "Transparent Studio Cutouts",
      desc: "Render garments using segmented transparent studio cutouts instead of raw photos.",
    },
    {
      key: "includeIncomingOrders",
      title: "Include Incoming Wardrobe Orders",
      desc: "Include incoming garments currently on order in daily outfit recommendations.",
    },
    {
      key: "wishlistPreview",
      title: "Preview With Wishlist Pieces",
      desc: "Unlock wishlist garments in daily outfit recommendations.",
    },
    {
      key: "commuteSliceWeather",
      title: `3-Slice ${cityShort} Commute + 21°C Office Peel Engine`,
      desc: "Score outfits across Morning Commute (08–10), 21°C Office Peelability, and Evening Return + Suede Rain Shield.",
    },
    {
      key: "tasteLearning",
      title: "Pairwise Taste Learning (Compatibility Graph)",
      desc: "Adapt rankings automatically from Wear Today, Thumbs Up, and Skip feedback.",
    },
    {
      key: "liveLookbookGeneration",
      title: "Live On-Demand Full-Body Image Generation (Feature Flag)",
      desc: "Disabled by default ($0 runtime cost). Enable to render uncached outfits live via Official Gemini API or CLIProxyAPI.",
    },
    {
      key: "nightlyPreRender",
      title: "06:00 AM Nightly Pre-Render on Always-On PC",
      desc: "Pre-bake uncached top morning outfits automatically before your alarm (requires Live Generation ON).",
    },
    {
      key: "calendarAutoOccasion",
      title: "Calendar .ics Occasion Auto-Switch",
      desc: "Auto-select Sharp Tailoring on client meeting days and Smart-Casual on standard office days.",
    },
    {
      key: "morningPushBriefing",
      title: "07:15 AM Lock-Screen Push Briefing (ntfy.sh)",
      desc: `Send ${cityShort} commute weather + #1 full-body lookbook card to your phone via ntfy topic.`,
    },
  ];
}

const MODEL_PRESETS = [
  "gemini-3.1-flash-image",
  "gemini-3-pro-image-preview",
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview",
];

const LOCATION_PRESETS = [
  { id: "dublin", city: "Dublin, Ireland", lat: 53.3498, lon: -6.2603, timezone: "Europe/Dublin" },
  { id: "london", city: "London, UK", lat: 51.5072, lon: -0.1276, timezone: "Europe/London" },
  { id: "new_york", city: "New York, USA", lat: 40.7128, lon: -74.006, timezone: "America/New_York" },
  { id: "paris", city: "Paris, France", lat: 48.8566, lon: 2.3522, timezone: "Europe/Paris" },
  { id: "tokyo", city: "Tokyo, Japan", lat: 35.6762, lon: 139.6503, timezone: "Asia/Tokyo" },
] as const;

export function ControlPlaneView({
  currentUser,
  instancePolicy,
  profileRefUrl = null,
  onProfilePhotoChanged,
  config,
  theme = "dark",
  onToggleTheme,
  hasGeminiKey,
  todayLiveRendersCount,
  bakeQueue,
  archivedCombinations,
  garmentsById,
  studioCutoutDefault,
  lookbooksCount,
  garmentsCount,
  antigravityBridge = { connected: false },
  activeBakingHashes = [],
  formalityAudit,
  calibrationOverview,
  onOpenCalibrator,
  onResetTasteCalibration,
  onUpdateConfig,
  onSaveApiKey,
  onProbeGateway,
  onFlushBakeQueueToAntigravity,
  onRemoveBakeQueueItem,
  onRestoreArchived,
  onRestoreAllArchived,
  onUpdateArchivedReason,
  onOpenQueuesHub,
}: ControlPlaneViewProps) {
  const imgCfg = config.integrations.imageGen;
  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const flagDescriptions = buildFlagDescriptions(cityShort);
  const isAdmin = !currentUser || currentUser.role === "admin";
  const isMultiUser = Boolean(currentUser && currentUser.slug !== "__legacy__");
  const hasPersonalGemini = Boolean(
    currentUser?.hasByokGeminiKey && instancePolicy?.allowUserByok !== false
  );
  const canEditModel = !isMultiUser || hasPersonalGemini || Boolean(instancePolicy?.allowUserModelSelection);

  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [savedGeminiMsg, setSavedGeminiMsg] = useState(false);
  const [savingGeminiKey, setSavingGeminiKey] = useState(false);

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
  const [photoVersion, setPhotoVersion] = useState(1);
  const [photoMsg, setPhotoMsg] = useState<string | null>(null);
  const [photoErr, setPhotoErr] = useState<string | null>(null);

  const [cityInput, setCityInput] = useState(config.location.city);
  const [latInput, setLatInput] = useState(String(config.location.lat));
  const [lonInput, setLonInput] = useState(String(config.location.lon));
  const [timezoneInput, setTimezoneInput] = useState(config.location.timezone);
  const [savedLocationMsg, setSavedLocationMsg] = useState(false);

  const [curPassword, setCurPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<string | null>(null);
  const [pwErr, setPwErr] = useState<string | null>(null);

  const [modelInput, setModelInput] = useState(imgCfg.model);
  const [capInput, setCapInput] = useState(String(config.integrations.dailyAutoRenderCap));

  const [probing, setProbing] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [probeResult, setProbeResult] = useState<GatewayProbeResult | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [selectedLane, setSelectedLane] = useState<CalibrationLaneId>("office_smart");
  const [confirmResetTarget, setConfirmResetTarget] = useState<"lane" | "all" | null>(null);
  const [resettingCal, setResettingCal] = useState(false);

  useEffect(() => {
    setModelInput(imgCfg.model);
  }, [imgCfg.model]);

  useEffect(() => {
    setCapInput(String(config.integrations.dailyAutoRenderCap));
  }, [config.integrations.dailyAutoRenderCap]);

  useEffect(() => {
    setCityInput(config.location.city);
    setLatInput(String(config.location.lat));
    setLonInput(String(config.location.lon));
    setTimezoneInput(config.location.timezone);
  }, [config.location.city, config.location.lat, config.location.lon, config.location.timezone]);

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

  async function patchImageGen(patch: Partial<AppConfig["integrations"]["imageGen"]>) {
    await onUpdateConfig({
      integrations: {
        ...config.integrations,
        imageGen: {
          ...imgCfg,
          ...patch,
        },
      },
    });
  }

  async function handleUploadProfilePhoto(file: File | null) {
    if (!file) return;
    setPhotoErr(null);
    setPhotoMsg(null);
    setPhotoUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/profile/photo", {
        method: "POST",
        body: fd,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        setPhotoErr(json?.error || `Upload failed (HTTP ${res.status})`);
        return;
      }
      setPhotoVersion((v) => v + 1);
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
      setPhotoVersion((v) => v + 1);
      setPhotoMsg("Likeness photo removed.");
      await onProfilePhotoChanged?.();
    } catch {
      setPhotoErr("Network error removing likeness photo.");
    } finally {
      setPhotoUploading(false);
    }
  }

  async function runProbe() {
    setProbing(true);
    try {
      const res = await onProbeGateway(isMultiUser ? undefined : { provider: "gemini_direct" });
      setProbeResult(res);
    } finally {
      setProbing(false);
    }
  }

  async function handleCopyBakePrompt() {
    const text =
      "Bake all queued lookbooks in ./data/bake_queue.json and sync them into seed_catalog.json and wardrobe.db.";
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2500);
    } catch {
      // ignore clipboard errors
    }
  }

  return (
    <div className="space-y-4">
      {/* 0. Tenant Profile, Style Pack & Security */}
      {isMultiUser && currentUser && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="cap-strip cap-strip--panel">
              <span>USER.TENANT // ACCOUNT, PERSONA &amp; STYLE PACK</span>
              <span>
                [@{currentUser.slug.toUpperCase()} · {currentUser.role.toUpperCase()} · STORE:{" "}
                {currentUser.mediaStoreDriver.toUpperCase()}]
              </span>
            </div>

            <div className="p-4 sm:p-5 grid grid-cols-1 xl:grid-cols-3 gap-5">
              {/* Quota + Persona Prompt Form */}
              <form onSubmit={handleSaveProfile} className="xl:col-span-2 space-y-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border-grid)]">
                  <div className="text-[11px] text-[var(--ink-secondary)]">
                    SHARED TODAY QUOTA:{" "}
                    <strong className="text-[var(--ink-primary)] tabular-nums">
                      {currentUser.todaySharedRenders}/{currentUser.dailyRenderQuota}
                    </strong>{" "}
                    · BYOK TODAY:{" "}
                    <strong className="text-[var(--signal-primary-ink)] tabular-nums">
                      {currentUser.todayByokRenders}
                    </strong>
                  </div>
                  <button
                    type="submit"
                    disabled={savingProfile}
                    className="action-cell action-cell--volt px-3 py-1.5 text-[11px]"
                  >
                    {savingProfile
                      ? "[SAVING...]"
                      : savedProfileMsg
                        ? "[PROFILE SAVED]"
                        : "SAVE PERSONA"}
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      DISPLAY NAME
                    </label>
                    <input
                      value={profileDisplayName}
                      onChange={(e) => setProfileDisplayName(e.target.value)}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      LOOKBOOK SUBJECT PROMPT
                    </label>
                    <input
                      value={subjectDescription}
                      onChange={(e) => setSubjectDescription(e.target.value)}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      BUILD / PROPORTIONS
                    </label>
                    <input
                      value={buildSummary}
                      onChange={(e) => setBuildSummary(e.target.value)}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      LIKENESS NOTES
                    </label>
                    <input
                      value={appearanceNotes}
                      onChange={(e) => setAppearanceNotes(e.target.value)}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      BACKDROP SETTING
                    </label>
                    <input
                      value={backdropSetting}
                      onChange={(e) => setBackdropSetting(e.target.value)}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>

                {/* Likeness Reference Photo Uploader */}
                <div className="pt-3 border-t border-[var(--border-grid)] flex flex-wrap items-center gap-4">
                  <div className="w-20 h-24 border border-[var(--border-strong)] bg-[var(--bg-void)] shrink-0 overflow-hidden flex items-center justify-center">
                    {profileRefUrl ? (
                      <img
                        src={`${profileRefUrl}?v=${photoVersion}`}
                        alt="Likeness reference"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="text-[9px] text-[var(--ink-muted)] text-center px-1 uppercase">
                        NO PHOTO
                      </span>
                    )}
                  </div>
                  <div className="flex-1 min-w-[200px] space-y-2">
                    <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      LIKENESS REFERENCE PHOTO (FOR LOOKBOOK GENERATION)
                    </div>
                    <p className="text-[11px] text-[var(--ink-muted)]">
                      STORED PRIVATELY PER USER (JPEG/PNG/WEBP, MAX 15 MB).
                    </p>
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="hidden"
                      onChange={(e) => handleUploadProfilePhoto(e.target.files?.[0] || null)}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={photoUploading}
                        onClick={() => photoInputRef.current?.click()}
                        className="action-cell action-cell--volt px-3 py-1.5 text-[11px]"
                      >
                        {photoUploading
                          ? "[UPLOADING...]"
                          : profileRefUrl
                            ? "REPLACE PHOTO"
                            : "UPLOAD PHOTO"}
                      </button>
                      {profileRefUrl && (
                        <button
                          type="button"
                          disabled={photoUploading}
                          onClick={handleRemoveProfilePhoto}
                          className="action-cell action-cell--crimson px-3 py-1.5 text-[11px]"
                        >
                          REMOVE
                        </button>
                      )}
                      {photoMsg && (
                        <span className="text-[11px] text-[var(--signal-primary-ink)]">
                          {photoMsg}
                        </span>
                      )}
                      {photoErr && (
                        <span className="text-[11px] text-[var(--signal-crimson)]">
                          {photoErr}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </form>

              {/* Change Password */}
              <form
                onSubmit={handleChangePassword}
                className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3.5 space-y-2.5 text-xs"
              >
                <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  CHANGE ACCOUNT PASSWORD
                </div>
                {pwErr && (
                  <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-2.5 py-1.5 text-[11px] text-[var(--signal-crimson)]">
                    {pwErr}
                  </div>
                )}
                {pwMsg && (
                  <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-2.5 py-1.5 text-[11px] text-[var(--signal-primary-ink)]">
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
                <button
                  type="submit"
                  disabled={pwBusy}
                  className="action-cell w-full py-1.5 text-[11px]"
                >
                  {pwBusy ? "[UPDATING...]" : "UPDATE PASSWORD"}
                </button>
              </form>
            </div>
          </div>
        </section>
      )}

      {/* 1. Feature Flag Hardware Matrix */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="cap-strip">
            <span>USER.FLAGS // PERSONAL PREFERENCES</span>
            {isAdmin && isMultiUser ? (
              <Link href="/admin?tab=gateway" className="hover:underline text-[var(--ink-on-accent)]">
                [ADMIN POLICIES PORTAL -&gt;]
              </Link>
            ) : (
              <span>[WORKSPACE CONFIG]</span>
            )}
          </div>

          <div className="p-4 sm:p-5 border-b border-[var(--border-grid)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-editorial text-2xl sm:text-3xl text-[var(--ink-primary)] leading-none">
                Personal Wardrobe Preferences &amp; Opt-Ins
              </h2>
              <p className="text-xs text-[var(--ink-secondary)] mt-1.5">
                EVERY SWITCH HOT-RELOADS INTO YOUR ISOLATED WORKSPACE PROFILE.
                {isMultiUser && " INSTANCE-WIDE LIMITS & SHARED KEYS ARE MANAGED BY ADMIN."}
              </p>
            </div>
            {onToggleTheme && (
              <button
                type="button"
                onClick={onToggleTheme}
                className="action-cell py-2 px-3 text-xs shrink-0"
              >
                <span>
                  SURFACE:{" "}
                  {theme === "light" ? "CLINICAL POLYMER LIGHT" : "OBSIDIAN DARK"}
                </span>
                <span>[{theme === "light" ? "SWITCH DARK" : "SWITCH LIGHT"}]</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-[1px] bg-[var(--border-grid)]">
            {flagDescriptions.map((f, idx) => {
              const active = config.features[f.key];
              let adminLockedReason: string | null = null;
              if (isMultiUser && instancePolicy) {
                if (
                  f.key === "liveLookbookGeneration" &&
                  !instancePolicy.allowLiveLookbookGeneration &&
                  !hasPersonalGemini
                ) {
                  adminLockedReason = "ADMIN DISABLED SHARED RENDERING (ADD GEMINI BYOK OR CONTACT ADMIN)";
                } else if (
                  f.key === "nightlyPreRender" &&
                  !instancePolicy.allowNightlyPreRender &&
                  !hasPersonalGemini
                ) {
                  adminLockedReason = "DISABLED BY INSTANCE ADMIN POLICY";
                } else if (
                  f.key === "calendarAutoOccasion" &&
                  !instancePolicy.allowCalendarAutoOccasion
                ) {
                  adminLockedReason = "DISABLED BY INSTANCE ADMIN POLICY";
                } else if (
                  f.key === "morningPushBriefing" &&
                  !instancePolicy.allowMorningPushBriefing
                ) {
                  adminLockedReason = "DISABLED BY INSTANCE ADMIN POLICY";
                }
              }
              return (
                <div
                  key={f.key}
                  className="bg-[var(--bg-void)] p-3.5 sm:p-4 flex items-start justify-between gap-3 min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[10px] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums mb-0.5 break-all">
                      [{String(idx + 1).padStart(2, "0")}] features.{f.key}
                    </div>
                    <div className="text-xs sm:text-sm font-semibold text-[var(--ink-primary)] leading-snug break-words">
                      {f.title}
                    </div>
                    <p className="text-[11px] text-[var(--ink-secondary)] mt-1 leading-relaxed">
                      {f.desc}
                    </p>
                    {adminLockedReason && (
                      <p className="text-[10px] text-[var(--signal-orange)] font-semibold mt-1 uppercase">
                        [POLICY] {adminLockedReason}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={Boolean(adminLockedReason)}
                    onClick={() =>
                      onUpdateConfig({
                        features: { ...config.features, [f.key]: !active },
                      })
                    }
                    className={`px-3 py-1.5 border text-[11px] font-bold uppercase tracking-[0.08em] shrink-0 disabled:opacity-45 ${
                      active && !adminLockedReason
                        ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                        : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:border-[var(--signal-primary-ink)] hover:text-[var(--signal-primary-ink)]"
                    }`}
                  >
                    {adminLockedReason ? "[ADMIN OFF]" : active ? "[ON]" : "[OFF]"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 2. Personal Lookbook Rendering (BYOK / Shared Quota) + Location/Thermal & Admin Bake Queue */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="cap-strip cap-strip--cyan">
              <span>USER.IMGEN // LOOKBOOK RENDERING &amp; PERSONAL BYOK</span>
              <span className="tabular-nums">
                {isMultiUser && currentUser
                  ? hasPersonalGemini
                    ? `[BYOK · ${currentUser.todayByokRenders} TODAY]`
                    : `[SHARED ${currentUser.todaySharedRenders}/${currentUser.dailyRenderQuota}]`
                  : `[${todayLiveRendersCount}/${config.integrations.dailyAutoRenderCap} TODAY]`}
              </span>
            </div>

            <div className="p-4 sm:p-5 space-y-4">
              {/* Billing & Gateway Status Banner */}
              <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 text-xs space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold uppercase text-[var(--signal-primary-ink)]">
                    {hasPersonalGemini
                      ? "■ USING YOUR PERSONAL GEMINI BYOK KEY (QUOTA-EXEMPT)"
                      : instancePolicy?.allowLiveLookbookGeneration === false
                        ? "□ SHARED GENERATION DISABLED BY ADMIN"
                        : `■ USING SHARED SERVER GATEWAY (${
                            instancePolicy?.sharedProvider === "cli_proxy_api"
                              ? "SHARED PROXY"
                              : "OFFICIAL GEMINI"
                          })`}
                  </span>
                  {isAdmin && isMultiUser && (
                    <Link
                      href="/admin?tab=gateway"
                      className="action-cell px-2.5 py-1 text-[10px]"
                    >
                      CONFIGURE SHARED GATEWAY -&gt;
                    </Link>
                  )}
                </div>
                {isMultiUser && instancePolicy && !hasPersonalGemini && (
                  <div className="text-[11px] text-[var(--ink-secondary)]">
                    SHARED DEFAULT MODEL:{" "}
                    <strong className="text-[var(--ink-primary)]">{instancePolicy.sharedModel}</strong> ·{" "}
                    SHARED CREDENTIAL:{" "}
                    <strong className="text-[var(--ink-primary)]">
                      {instancePolicy.hasSharedGatewayKey ? "[CONFIGURED]" : "[NONE / ADMIN PENDING]"}
                    </strong>
                  </div>
                )}
              </div>

              {/* Model & Personal Cap */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    {hasPersonalGemini ? "YOUR BYOK GEMINI MODEL ID" : "ACTIVE IMAGE MODEL"}
                  </label>
                  {canEditModel ? (
                    <>
                      <div className="flex gap-1.5 mt-1">
                        <input
                          value={modelInput}
                          disabled={!hasPersonalGemini && isMultiUser}
                          onChange={(e) => setModelInput(e.target.value)}
                          onBlur={() => {
                            if (modelInput.trim() && modelInput.trim() !== imgCfg.model) {
                              patchImageGen({ model: modelInput.trim() });
                            }
                          }}
                          placeholder="gemini-3-pro-image-preview"
                          className="telemetry-input flex-1 px-2.5 py-1.5 text-xs disabled:opacity-60"
                        />
                        {hasPersonalGemini && (
                          <button
                            type="button"
                            onClick={() => modelInput.trim() && patchImageGen({ model: modelInput.trim() })}
                            className="action-cell py-1.5 px-2.5 text-[11px]"
                          >
                            APPLY
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {(hasPersonalGemini || !isMultiUser
                          ? MODEL_PRESETS
                          : instancePolicy?.allowedSharedModels || []
                        ).map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => {
                              setModelInput(preset);
                              patchImageGen({ model: preset });
                            }}
                            className={`px-2 py-0.5 border text-[10px] ${
                              imgCfg.model === preset
                                ? "border-[var(--signal-primary)] bg-[var(--signal-primary)] text-[var(--ink-on-accent)] font-semibold"
                                : "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                            }`}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="mt-1 border border-[var(--border-grid)] bg-[var(--bg-void)] px-2.5 py-2 text-xs text-[var(--ink-primary)]">
                      {instancePolicy?.sharedModel || imgCfg.model}{" "}
                      <span className="text-[10px] text-[var(--ink-muted)]">(ADMIN-LOCKED)</span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    {isMultiUser && currentUser
                      ? `PERSONAL SHARED SELF-CAP (0 = ADMIN QUOTA ${currentUser.dailyRenderQuota}/DAY)`
                      : "DAILY AUTO-RENDER CAP (0 = UNLIMITED)"}
                  </label>
                  <div className="flex items-center gap-2 mt-1">
                    <input
                      type="number"
                      min={0}
                      max={25}
                      value={capInput}
                      onChange={(e) => {
                        setCapInput(e.target.value);
                        const n = Number.parseInt(e.target.value, 10);
                        if (!Number.isNaN(n) && n >= 0 && n <= 25) {
                          onUpdateConfig({
                            integrations: { ...config.integrations, dailyAutoRenderCap: n },
                          });
                        }
                      }}
                      className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums"
                    />
                    <span className="text-[11px] uppercase text-[var(--ink-secondary)] tabular-nums">
                      USED:{" "}
                      <strong className="text-[var(--ink-primary)]">
                        {isMultiUser && currentUser
                          ? currentUser.todaySharedRenders
                          : todayLiveRendersCount}
                      </strong>{" "}
                      /{" "}
                      {isMultiUser && currentUser
                        ? config.integrations.dailyAutoRenderCap > 0
                          ? Math.min(config.integrations.dailyAutoRenderCap, currentUser.dailyRenderQuota)
                          : currentUser.dailyRenderQuota
                        : config.integrations.dailyAutoRenderCap}
                    </span>
                  </div>
                </div>
              </div>

              {/* Admin-only Direct-to-Imgen Routing Mode */}
              {isAdmin && (
                <div className="pt-3 border-t border-[var(--border-grid)] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      ADMIN ROUTING (RENDER NOW BUTTON)
                    </span>
                    <span
                      className={`border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        antigravityBridge.connected
                          ? "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                          : "border-[var(--border-grid)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {antigravityBridge.connected ? "■ BRIDGE ONLINE" : "□ BRIDGE OFFLINE"}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                    {(
                      [
                        { id: "auto", label: "AUTO", sub: "GATEWAY -> AGY" },
                        { id: "live_gateway", label: "GATEWAY", sub: "SHARED / BYOK" },
                        { id: "antigravity_direct", label: "ANTIGRAVITY", sub: "$0 DIRECT SPAWN" },
                      ] as const
                    ).map((opt) => {
                      const active = (config.integrations.directImgenMode || "auto") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            onUpdateConfig({
                              integrations: {
                                ...config.integrations,
                                directImgenMode: opt.id as DirectImgenMode,
                              },
                            })
                          }
                          className={`p-2 text-left min-w-0 ${
                            active
                              ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)]"
                              : "bg-[var(--bg-void)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                          }`}
                        >
                          <div className="text-[11px] font-bold truncate">{opt.label}</div>
                          <div className="text-[9px] opacity-75 truncate">{opt.sub}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Personal BYOK Official Gemini Key */}
              {(instancePolicy?.allowUserByok !== false || isAdmin) && (
                <div className="space-y-2.5 pt-3 border-t border-[var(--border-grid)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      PERSONAL OFFICIAL GEMINI API KEY (BYOK):{" "}
                      <strong
                        className={
                          hasPersonalGemini || (!isMultiUser && hasGeminiKey)
                            ? "text-[var(--signal-primary-ink)]"
                            : "text-[var(--ink-muted)]"
                        }
                      >
                        {isMultiUser && currentUser
                          ? currentUser.hasByokGeminiKey
                            ? "[BYOK STORED]"
                            : currentUser.hasSharedGeminiKey
                              ? "[USING SHARED SERVER]"
                              : "[UNSET]"
                          : hasGeminiKey
                            ? "[STORED]"
                            : "[UNSET]"}
                      </strong>
                    </div>

                    <button
                      type="button"
                      disabled={probing}
                      onClick={runProbe}
                      className="action-cell py-1 px-2.5 text-[10px]"
                    >
                      {probing ? "[TESTING...]" : "TEST MY GEMINI KEY ->"}
                    </button>
                  </div>

                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={geminiKeyInput}
                      onChange={(e) => setGeminiKeyInput(e.target.value)}
                      placeholder="Paste personal AIza... key (optional; bypasses shared daily quota)"
                      className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={!geminiKeyInput.trim() || savingGeminiKey}
                      onClick={async () => {
                        const trimmed = geminiKeyInput.trim();
                        if (!trimmed || savingGeminiKey) return;
                        setSavingGeminiKey(true);
                        try {
                          await onSaveApiKey(trimmed, "gemini", "user");
                          setGeminiKeyInput("");
                          setSavedGeminiMsg(true);
                          setTimeout(() => setSavedGeminiMsg(false), 2200);
                        } finally {
                          setSavingGeminiKey(false);
                        }
                      }}
                      className="action-cell action-cell--volt px-3 py-1.5 text-xs disabled:opacity-40"
                    >
                      {savingGeminiKey ? "[SAVING...]" : savedGeminiMsg ? "[SAVED]" : "SAVE"}
                    </button>
                    {currentUser?.hasByokGeminiKey && (
                      <button
                        type="button"
                        disabled={savingGeminiKey}
                        onClick={async () => {
                          if (savingGeminiKey) return;
                          setSavingGeminiKey(true);
                          try {
                            await onSaveApiKey("", "gemini", "user");
                            setProbeResult(null);
                          } finally {
                            setSavingGeminiKey(false);
                          }
                        }}
                        className="action-cell action-cell--crimson px-2.5 py-1.5 text-xs disabled:opacity-40"
                      >
                        CLEAR
                      </button>
                    )}
                  </div>
                </div>
              )}

              {probeResult && (
                <div
                  className={`border p-3 space-y-2 text-xs ${
                    probeResult.ok
                      ? probeResult.warning
                        ? "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--signal-orange)]"
                        : "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                      : "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 font-semibold uppercase">
                    <span>
                      {probeResult.ok
                        ? `CONNECTED (${probeResult.latencyMs}MS) · ${(probeResult.models || []).length} MODELS`
                        : "BYOK GEMINI CHECK FAILED"}
                    </span>
                    <span className="text-[10px] opacity-80 truncate">{probeResult.endpoint}</span>
                  </div>
                  {probeResult.error && <p className="text-[11px]">{probeResult.error}</p>}
                  {probeResult.warning && <p className="text-[11px]">{probeResult.warning}</p>}
                  {(probeResult.imageModels || []).length > 0 && canEditModel && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {(probeResult.imageModels || []).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => {
                            setModelInput(m);
                            patchImageGen({ model: m });
                          }}
                          className="px-2 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[10px] text-[var(--ink-primary)] hover:border-[var(--signal-primary)]"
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

        {/* Right Column: Location/Thermal + (Admin Only) Offline Antigravity Bake Queue */}
        <div className="space-y-4 min-w-0">
          {isAdmin && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
                <div className="cap-strip">
                  <span>ANTIGRAVITY OFFLINE BAKE QUEUE ({bakeQueue.length})</span>
                  <span>{antigravityBridge.connected ? "■ ONLINE" : "□ OFFLINE"}</span>
                </div>

                <div className="p-4 sm:p-5 space-y-3">
                  <p className="text-[11px] text-[var(--ink-secondary)]">
                    STAGED IN LOCAL QUEUE FOR ANTIGRAVITY HOST BRIDGE — ZERO API COST.
                  </p>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {onOpenQueuesHub && (
                      <button
                        type="button"
                        onClick={() => onOpenQueuesHub("bake")}
                        className="action-cell py-1.5 px-2.5 text-[11px]"
                      >
                        OPEN QUEUES HUB -&gt;
                      </button>
                    )}
                    {bakeQueue.length > 0 && (
                      <>
                        {onFlushBakeQueueToAntigravity && (
                          <button
                            type="button"
                            disabled={!antigravityBridge.connected || flushing}
                            onClick={async () => {
                              setFlushing(true);
                              try {
                                await onFlushBakeQueueToAntigravity();
                              } finally {
                                setFlushing(false);
                              }
                            }}
                            className="action-cell action-cell--volt py-1.5 px-2.5 text-[11px] disabled:opacity-40"
                          >
                            {flushing
                              ? "[FLUSHING...]"
                              : `FLUSH (${
                                  bakeQueue.filter((q) => !activeBakingHashes.includes(q.signatureHash))
                                    .length
                                }) ->`}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleCopyBakePrompt}
                          className="action-cell py-1.5 px-2.5 text-[11px]"
                        >
                          {copiedPrompt ? "[COPIED]" : "COPY PROMPT"}
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveBakeQueueItem(undefined, true)}
                          className="action-cell action-cell--crimson py-1.5 px-2.5 text-[11px]"
                        >
                          CLEAR [X]
                        </button>
                      </>
                    )}
                  </div>

                  {bakeQueue.length === 0 ? (
                    <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-4 text-xs text-[var(--ink-secondary)]">
                      QUEUE EMPTY // TAP + QUEUE FOR ANTIGRAVITY BAKE ($0) IN DECK CYCLER OR TODAY VIEW TO STAGE COMBINATIONS HERE.
                    </div>
                  ) : (
                    <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] max-h-60 overflow-y-auto bg-[var(--bg-void)]">
                      {bakeQueue.map((item) => (
                        <div
                          key={item.signatureHash}
                          className="p-2.5 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-[var(--ink-primary)] truncate">
                              {item.title}
                            </div>
                            <div className="text-[10px] text-[var(--ink-muted)] flex items-center gap-2 mt-0.5 tabular-nums">
                              <span className="text-[var(--signal-primary-ink)]">#{item.signatureHash}</span>
                              <span>· {item.dayMode}</span>
                              <span>· {item.garmentIds.length} PCS</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => onRemoveBakeQueueItem(item.signatureHash)}
                            className="action-cell action-cell--crimson py-1 px-2 text-[10px] shrink-0"
                          >
                            [X]
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Location & Thermal Calibration */}
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
              <div className="cap-strip cap-strip--panel">
                <span>{cityShort.toUpperCase()} LOCATION &amp; THERMAL CALIBRATION</span>
                <span>[{config.location.city.toUpperCase()}]</span>
              </div>
              <div className="p-4 sm:p-5 space-y-4 text-xs">
                {/* City Presets */}
                <div className="space-y-2 pb-3 border-b border-[var(--border-grid)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      WEATHER &amp; COMMUTE CITY
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const pLat = latInput.trim() === "" ? Number.NaN : Number(latInput);
                        const pLon = lonInput.trim() === "" ? Number.NaN : Number(lonInput);
                        if (
                          !cityInput.trim() ||
                          !Number.isFinite(pLat) ||
                          pLat < -90 ||
                          pLat > 90 ||
                          !Number.isFinite(pLon) ||
                          pLon < -180 ||
                          pLon > 180
                        ) {
                          return;
                        }
                        await onUpdateConfig({
                          location: {
                            ...config.location,
                            city: cityInput.trim(),
                            lat: pLat,
                            lon: pLon,
                            timezone: timezoneInput.trim() || config.location.timezone,
                          },
                        });
                        setSavedLocationMsg(true);
                        setTimeout(() => setSavedLocationMsg(false), 2000);
                      }}
                      className="action-cell action-cell--volt px-3 py-1 text-[10px]"
                    >
                      {savedLocationMsg ? "[SAVED]" : "SAVE LOCATION"}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {LOCATION_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={async () => {
                          setCityInput(p.city);
                          setLatInput(String(p.lat));
                          setLonInput(String(p.lon));
                          setTimezoneInput(p.timezone);
                          await onUpdateConfig({
                            location: {
                              ...config.location,
                              city: p.city,
                              lat: p.lat,
                              lon: p.lon,
                              timezone: p.timezone,
                            },
                          });
                        }}
                        className={`px-2 py-0.5 border text-[10px] uppercase ${
                          cityInput === p.city
                            ? "border-[var(--signal-primary)] bg-[var(--signal-primary)] text-[var(--ink-on-accent)] font-bold"
                            : "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {p.city.split(",")[0]}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <input
                      value={cityInput}
                      onChange={(e) => setCityInput(e.target.value)}
                      placeholder="City"
                      aria-label="City"
                      className="telemetry-input col-span-2 px-2.5 py-1.5 text-xs"
                    />
                    <input
                      value={latInput}
                      onChange={(e) => setLatInput(e.target.value)}
                      placeholder="Lat"
                      aria-label="Latitude"
                      className="telemetry-input px-2.5 py-1.5 text-xs tabular-nums"
                    />
                    <input
                      value={lonInput}
                      onChange={(e) => setLonInput(e.target.value)}
                      placeholder="Lon"
                      aria-label="Longitude"
                      className="telemetry-input px-2.5 py-1.5 text-xs tabular-nums"
                    />
                  </div>
                  <input
                    value={timezoneInput}
                    onChange={(e) => setTimezoneInput(e.target.value)}
                    placeholder="Timezone (e.g. Europe/Dublin)"
                    aria-label="Timezone"
                    className="telemetry-input w-full px-2.5 py-1.5 text-xs"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      HEATED OFFICE TEMP (°C)
                    </label>
                    <input
                      type="number"
                      step="0.5"
                      value={config.location.officeTempC}
                      onChange={(e) =>
                        onUpdateConfig({
                          location: { ...config.location, officeTempC: Number(e.target.value) },
                        })
                      }
                      className="telemetry-input mt-1 w-full px-3 py-2 text-xs tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                      PERSONAL THERMAL OFFSET (°C)
                    </label>
                    <input
                      type="number"
                      step="0.5"
                      value={config.location.thermalOffsetC}
                      onChange={(e) =>
                        onUpdateConfig({
                          location: { ...config.location, thermalOffsetC: Number(e.target.value) },
                        })
                      }
                      className="telemetry-input mt-1 w-full px-3 py-2 text-xs tabular-nums"
                    />
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>

      {/* 3. Per-Lane Taste Weights & Formality Combination Audit */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          {(() => {
            const calibratedLanesCount = STYLE_LANE_IDS.filter((id) =>
              Boolean(config.tasteProfile.lanes?.[id]?.calibrated)
            ).length;
            const activeMeta = CALIBRATION_LANE_META[selectedLane];
            const isAuditTab = selectedLane === "high_low_audit";
            const currentStyleLane = isAuditTab ? null : (selectedLane as StyleLaneId);
            const currentLaneWeights = currentStyleLane
              ? config.tasteProfile.lanes?.[currentStyleLane] || DEFAULT_LANE_WEIGHTS
              : null;
            const selectedCalibrated = isLaneCalibrated(config.tasteProfile, selectedLane);

            return (
              <>
                <div className="cap-strip">
                  <span>SYS.TASTE // PER-LANE WEIGHTS &amp; FORMALITY AUDIT</span>
                  <span className="tabular-nums">
                    [{calibratedLanesCount}/{STYLE_LANE_IDS.length} LANES CALIBRATED]
                  </span>
                </div>

                <div className="p-4 sm:p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-editorial text-2xl text-[var(--ink-primary)] leading-none">
                        Taste Calibrator &amp; Formality Matrix
                      </h3>
                      <p className="text-xs text-[var(--ink-secondary)] mt-1.5">
                        {calibratedLanesCount > 0
                          ? `CALIBRATED ${calibratedLanesCount}/${STYLE_LANE_IDS.length} STYLE LANES (${config.tasteProfile.roundsCompleted} SWIPES) — COLOUR & PATTERN WEIGHTS NEVER BLEED ACROSS MODES.`
                          : "SWIPE APPLES-TO-APPLES WITHIN ANY DRESS-STYLE LANE BELOW."}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto min-w-0">
                      {onOpenQueuesHub && (
                        <button
                          type="button"
                          onClick={() => onOpenQueuesHub("calibration")}
                          className="action-cell py-1.5 px-2.5 text-[11px] max-w-full"
                        >
                          MANAGE IN QUEUES -&gt;
                        </button>
                      )}
                      {onOpenCalibrator && (
                        <button
                          type="button"
                          onClick={() => onOpenCalibrator(selectedLane)}
                          className="action-cell action-cell--volt py-1.5 px-2.5 sm:px-3 text-[11px] max-w-full whitespace-normal text-left"
                        >
                          {isAuditTab
                            ? "RUN HIGH-LOW AUDIT (30S) ->"
                            : `CALIBRATE ${activeMeta.shortLabel.toUpperCase()} (30S) ->`}
                        </button>
                      )}
                      {onResetTasteCalibration && (
                        <>
                          <button
                            type="button"
                            disabled={resettingCal}
                            onClick={() =>
                              setConfirmResetTarget(confirmResetTarget === "lane" ? null : "lane")
                            }
                            className="action-cell py-1.5 px-2.5 text-[11px]"
                          >
                            {isAuditTab ? "RESET COHESION" : "RESET LANE"}
                          </button>
                          <button
                            type="button"
                            disabled={resettingCal}
                            onClick={() =>
                              setConfirmResetTarget(confirmResetTarget === "all" ? null : "all")
                            }
                            className="action-cell action-cell--crimson py-1.5 px-2.5 text-[11px]"
                          >
                            RESET ALL
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {onResetTasteCalibration && confirmResetTarget && (
                    <div className="p-3 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs text-[var(--ink-primary)] min-w-0 flex-1">
                        {confirmResetTarget === "all" ? (
                          <>
                            CONFIRM COMPLETE RESET ALL? RESETS ALL 5 LANES &amp; COHESION, WIPES{" "}
                            <strong>{calibrationOverview?.totalLoggedSwipes ?? 0}</strong> SWIPES &amp;{" "}
                            <strong>{calibrationOverview?.totalPairwiseAffinities ?? 0}</strong> AFFINITIES.{" "}
                            <strong>{archivedCombinations.length}</strong> ARCHIVED COMBOS STAY UNTOUCHED.
                          </>
                        ) : (
                          <>
                            CONFIRM COMPLETE RESET FOR{" "}
                            <strong className="text-[var(--signal-crimson)]">
                              {activeMeta.label.toUpperCase()}
                            </strong>
                            ? CLEARS THIS LANE&apos;S WEIGHTS, SWIPES &amp; AFFINITY DELTAS.
                          </>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={resettingCal}
                          onClick={async () => {
                            setResettingCal(true);
                            try {
                              await onResetTasteCalibration(
                                confirmResetTarget === "all" ? undefined : selectedLane
                              );
                              setConfirmResetTarget(null);
                            } finally {
                              setResettingCal(false);
                            }
                          }}
                          className="action-cell action-cell--crimson py-1 px-2.5 text-[11px]"
                        >
                          {resettingCal
                            ? "[RESETTING...]"
                            : confirmResetTarget === "all"
                              ? "CONFIRM WIPE ALL [!]"
                              : `CONFIRM RESET ${activeMeta.shortLabel.toUpperCase()}`}
                        </button>
                        <button
                          type="button"
                          disabled={resettingCal}
                          onClick={() => setConfirmResetTarget(null)}
                          className="action-cell py-1 px-2.5 text-[11px]"
                        >
                          CANCEL
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Include Archive Signals Toggle */}
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateConfig({
                        tasteProfile: {
                          ...config.tasteProfile,
                          includeArchiveSignals: !config.tasteProfile.includeArchiveSignals,
                        },
                      })
                    }
                    className="w-full p-3 border border-[var(--border-grid)] bg-[var(--bg-void)] flex items-center justify-between gap-2 text-left hover:border-[var(--signal-primary)]"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold uppercase tracking-[0.04em] text-[var(--ink-primary)]">
                        FACTOR ARCHIVED COMBINATIONS INTO WEIGHT SOLVER
                      </div>
                      <div className="text-[11px] text-[var(--ink-secondary)]">
                        USES {formalityAudit?.totalArchived ?? archivedCombinations.length} ARCHIVED OUTFITS (SCOPED PER-LANE PRIORS + GLOBAL CLASH PENALTIES)
                      </div>
                    </div>
                    <span
                      className={`px-2.5 py-1 border text-[10px] font-bold uppercase shrink-0 ${
                        config.tasteProfile.includeArchiveSignals
                          ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                          : "bg-[var(--bg-panel)] text-[var(--ink-muted)] border-[var(--border-strong)]"
                      }`}
                    >
                      {config.tasteProfile.includeArchiveSignals ? "[ON]" : "[OFF]"}
                    </span>
                  </button>

                  {/* Lane Selector Matrix */}
                  <div className="flex flex-wrap gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] min-w-0">
                    {CALIBRATION_LANE_ORDER.map((laneId) => {
                      const meta = CALIBRATION_LANE_META[laneId];
                      const active = selectedLane === laneId;
                      const laneDone = isLaneCalibrated(config.tasteProfile, laneId);
                      return (
                        <button
                          key={laneId}
                          type="button"
                          onClick={() => setSelectedLane(laneId)}
                          className={`flex-1 sm:flex-initial justify-center px-2.5 py-2 text-[11px] uppercase tracking-[0.06em] whitespace-nowrap flex items-center gap-1.5 ${
                            active
                              ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] font-bold"
                              : "bg-[var(--bg-void)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                          }`}
                        >
                          {laneDone && <span>[✓]</span>}
                          <span>{meta.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--ink-secondary)]">
                    <span>{activeMeta.description}</span>
                    <span
                      className={`px-2 py-0.5 border text-[10px] font-semibold uppercase ${
                        selectedCalibrated
                          ? "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                          : "border-[var(--border-grid)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {selectedCalibrated
                        ? isAuditTab
                          ? "COHESION CALIBRATED"
                          : `CALIBRATED · ${currentLaneWeights?.roundsCompleted || 0} SWIPES`
                        : "BASELINE DEFAULT"}
                    </span>
                  </div>

                  {/* Continuous Weight Sliders */}
                  {isAuditTab ? (
                    <div className="grid grid-cols-1 gap-3 text-xs">
                      {(() => {
                        const val = config.tasteProfile.formalityCohesion || 0;
                        const archivePrior = formalityAudit?.archiveDerivedPriors.formalityCohesion;
                        return (
                          <div className="p-3 border border-[var(--border-grid)] bg-[var(--bg-void)] space-y-2 min-w-0">
                            <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                              <span className="text-[var(--ink-secondary)]">HIGH-LOW MIX</span>
                              <span className="font-semibold text-[var(--signal-primary-ink)]">
                                {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                              </span>
                              <span className="text-[var(--ink-secondary)]">STRICT COHESION</span>
                            </div>
                            <input
                              type="range"
                              min={-1}
                              max={1}
                              step={0.05}
                              value={val}
                              onChange={(e) =>
                                onUpdateConfig({
                                  tasteProfile: {
                                    ...config.tasteProfile,
                                    calibrated: true,
                                    cohesionCalibrated: true,
                                    formalityCohesion: Number(e.target.value),
                                  } as TasteProfileConfig,
                                })
                              }
                              className="w-full min-w-0"
                            />
                            {!config.tasteProfile.cohesionCalibrated &&
                              config.tasteProfile.formalityCohesion === 0 &&
                              config.tasteProfile.includeArchiveSignals &&
                              typeof archivePrior === "number" &&
                              archivePrior !== 0 && (
                                <div className="text-[10px] text-[var(--ink-muted)] tabular-nums">
                                  GLOBAL ARCHIVE COHESION PRIOR ACTIVE:{" "}
                                  {archivePrior >= 0 ? `+${archivePrior.toFixed(2)}` : archivePrior.toFixed(2)}
                                </div>
                              )}
                          </div>
                        );
                      })()}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] text-xs">
                      {(
                        [
                          { key: "formalityBias", left: "MORE RELAXED", right: "MORE POLISHED" },
                          { key: "colorBoldness", left: "QUIET NEUTRALS", right: "RICH CHROMA" },
                          { key: "contrastPreference", left: "TONAL BLEND", right: "HIGH CONTRAST" },
                          { key: "patternAppetite", left: "CLEAN SOLIDS", right: "FOCAL PATTERNS" },
                        ] as const
                      ).map((ax) => {
                        const val = currentLaneWeights ? currentLaneWeights[ax.key] || 0 : 0;
                        return (
                          <div
                            key={`${selectedLane}-${ax.key}`}
                            className="p-3 bg-[var(--bg-void)] space-y-2 min-w-0"
                          >
                            <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                              <span className="text-[var(--ink-secondary)]">{ax.left}</span>
                              <span className="font-semibold text-[var(--signal-primary-ink)]">
                                {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                              </span>
                              <span className="text-[var(--ink-secondary)]">{ax.right}</span>
                            </div>
                            <input
                              type="range"
                              min={-1}
                              max={1}
                              step={0.05}
                              value={val}
                              onChange={(e) => {
                                if (!currentStyleLane) return;
                                const nextLane = {
                                  ...DEFAULT_LANE_WEIGHTS,
                                  ...(config.tasteProfile.lanes?.[currentStyleLane] || {}),
                                  calibrated: true,
                                  calibratedAt: new Date().toISOString(),
                                  [ax.key]: Number(e.target.value),
                                };
                                onUpdateConfig({
                                  tasteProfile: {
                                    ...config.tasteProfile,
                                    calibrated: true,
                                    lanes: {
                                      ...(config.tasteProfile.lanes || {}),
                                      [currentStyleLane]: nextLane,
                                    },
                                  } as TasteProfileConfig,
                                });
                              }}
                              className="w-full min-w-0"
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Closet Formality Combination Audit Table */}
                  {formalityAudit && (
                    <div className="space-y-2.5 pt-3 border-t border-[var(--border-grid)]">
                      <div className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--ink-primary)] tabular-nums">
                        CLOSET FORMALITY BUCKETS ({formalityAudit.totalLookbooks} LOOKBOOKS ·{" "}
                        {formalityAudit.totalArchived} ARCHIVED)
                      </div>

                      {formalityAudit.archiveDominantTraits.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {formalityAudit.archiveDominantTraits.map((trait) => (
                            <span
                              key={trait}
                              className="px-2 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[var(--signal-crimson)] text-[10px] font-semibold uppercase"
                            >
                              {trait}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] bg-[var(--bg-void)]">
                        {formalityAudit.buckets.map((b) => {
                          const targetLane = bucketToCalibrationLane(b.id);
                          return (
                            <div
                              key={b.id}
                              className="p-2.5 flex items-center justify-between gap-2 min-w-0"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-semibold text-[var(--ink-primary)]">
                                    {b.label}
                                  </span>
                                  <span className="px-1.5 py-0.5 border border-[var(--border-grid)] text-[10px] text-[var(--ink-secondary)] tabular-nums">
                                    {b.lookbookCount} LOOKS
                                  </span>
                                  {b.archivedCount > 0 && (
                                    <span className="px-1.5 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[10px] text-[var(--signal-crimson)] tabular-nums">
                                      {b.archivedCount} ARCHIVED
                                    </span>
                                  )}
                                </div>
                                <p className="text-[11px] text-[var(--ink-muted)] mt-0.5">
                                  {b.description}
                                </p>
                              </div>

                              {onOpenCalibrator && b.lookbookCount >= 2 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedLane(targetLane);
                                    onOpenCalibrator(targetLane);
                                  }}
                                  className="action-cell py-1 px-2.5 text-[10px] shrink-0"
                                >
                                  AUDIT -&gt;
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {formalityAudit.archiveDerivedPriors.penalizedRolePairs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[10px] text-[var(--ink-muted)]">
                          <span className="font-semibold uppercase text-[var(--ink-secondary)]">
                            DOWN-RANKED ARCHIVE PATTERNS:
                          </span>
                          {formalityAudit.archiveDerivedPriors.penalizedRolePairs.map((rp) => (
                            <span
                              key={rp.key}
                              className="px-2 py-0.5 border border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-secondary)] tabular-nums"
                            >
                              {rp.label} (-{rp.penalty})
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </div>
      </section>

      {/* 4. Persistent Archived Queue Panel */}
      <ArchivedQueuePanel
        items={archivedCombinations}
        garmentsById={garmentsById}
        studioCutoutDefault={studioCutoutDefault}
        variant="panel"
        onOpenFullHub={onOpenQueuesHub ? () => onOpenQueuesHub("archived") : undefined}
        onRestore={onRestoreArchived}
        onRestoreAll={onRestoreAllArchived}
        onUpdateReason={onUpdateArchivedReason}
      />
    </div>
  );
}

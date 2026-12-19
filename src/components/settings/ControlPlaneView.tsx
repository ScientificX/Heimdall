"use client";

import React, { useEffect, useRef, useState } from "react";
import { ArchivedQueuePanel } from "@/components/queues/ArchivedQueuePanel";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  isLaneCalibrated,
  STYLE_LANE_IDS,
} from "@/shared/taste-lanes";
import type {
  AppConfig,
  ArchivedCombination,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  CurrentUserPayload,
  FormalityCombinationAudit,
  Garment,
  ImageGenProvider,
  InstancePolicySummary,
  NightlySchedulerStatus,
  StyleLaneId,
  StylePackId,
  TasteProfileConfig,
} from "@/types";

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
  nightlyScheduler?: NightlySchedulerStatus;
  archivedCombinations: ArchivedCombination[];
  garmentsById: Map<string, Garment>;
  studioCutoutDefault: boolean;
  lookbooksCount: number;
  garmentsCount: number;
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onResetTasteCalibration?: (lane?: CalibrationLaneId) => Promise<void>;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSaveApiKey: (key: string) => Promise<void>;
  onProbeGateway: () => Promise<GatewayProbeResult>;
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
      desc: "Disabled by default ($0 runtime cost). Enable to render uncached outfits live via the active image gateway or your personal Gemini key.",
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
  nightlyScheduler,
  archivedCombinations,
  garmentsById,
  studioCutoutDefault,
  lookbooksCount,
  garmentsCount,
  formalityAudit,
  calibrationOverview,
  onOpenCalibrator,
  onResetTasteCalibration,
  onUpdateConfig,
  onSaveApiKey,
  onProbeGateway,
  onRestoreArchived,
  onRestoreAllArchived,
  onUpdateArchivedReason,
  onOpenQueuesHub,
}: ControlPlaneViewProps) {
  const imgCfg = config.integrations.imageGen;
  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const flagDescriptions = buildFlagDescriptions(cityShort);
  const isMultiUser = Boolean(currentUser);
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
  const [photoOverrideUrl, setPhotoOverrideUrl] = useState<string | null | undefined>(undefined);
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
  const [probeResult, setProbeResult] = useState<GatewayProbeResult | null>(null);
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

  useEffect(() => {
    setPhotoOverrideUrl(undefined);
  }, [profileRefUrl, currentUser?.id]);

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

  async function runProbe() {
    setProbing(true);
    try {
      const res = await onProbeGateway();
      setProbeResult(res);
    } finally {
      setProbing(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* 0. Tenant Profile, Style Pack & Security */}
      {isMultiUser && currentUser && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">USER.TENANT // ACCOUNT, PERSONA &amp; STYLE PACK</span>
              <span className="dymo-punch">
                [@{currentUser.slug.toUpperCase()} · {currentUser.role.toUpperCase()}]
              </span>
            </div>

            <div className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-3 gap-5">
              {/* Quota + Persona Prompt Form */}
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

                {/* Likeness Reference Photo Uploader */}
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
                      onChange={(e) => handleUploadProfilePhoto(e.target.files?.[0] || null)}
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
                          onClick={handleRemoveProfilePhoto}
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
                        <span className="text-[0.6875rem] text-[var(--signal-crimson)]">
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
                <button
                  type="submit"
                  disabled={pwBusy}
                  className="action-cell w-full py-1.5 text-[0.6875rem]"
                >
                  {pwBusy ? <HeimdallActionBusy label="UPDATING" tone="volt" /> : "UPDATE PASSWORD"}
                </button>
              </form>
            </div>
          </div>
        </section>
      )}

      {/* 1. Feature Flag Hardware Matrix */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">USER.FLAGS // PERSONAL PREFERENCES</span>
            <span className="dymo-punch">[WORKSPACE CONFIG]</span>
          </div>

          <div className="p-4 sm:p-5 border-b border-[var(--border-grid)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-editorial font-normal text-2xl sm:text-3xl text-[var(--ink-primary)] leading-none">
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
                className="action-cell py-1.5 px-3 text-[0.6875rem] shrink-0"
              >
                <span>SURFACE: {theme === "light" ? "LIGHT" : "DARK"}</span>
                <span>[TOGGLE]</span>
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
                  className="bg-[var(--bg-recessed)] p-3.5 sm:p-4 flex items-start justify-between gap-3 min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums mb-0.5 break-all">
                      [{String(idx + 1).padStart(2, "0")}] features.{f.key}
                    </div>
                    <div className="text-xs sm:text-sm font-semibold text-[var(--ink-primary)] leading-snug break-words">
                      {f.title}
                    </div>
                    <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1 leading-relaxed">
                      {f.desc}
                    </p>
                    {f.key === "nightlyPreRender" && (
                      <div className="mt-2 border-t border-[var(--border-grid)] pt-2">
                        <label className="flex flex-wrap items-center gap-2 text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                          <span>RUN AT</span>
                          <input
                            type="time"
                            aria-label="Nightly pre-render time"
                            value={config.integrations.nightlyPreRenderTime}
                            step={300}
                            disabled={Boolean(adminLockedReason)}
                            onChange={(e) => {
                              const next = e.target.value;
                              if (/^([01]\d|2[0-3]):[0-5]\d$/.test(next)) {
                                void onUpdateConfig({
                                  integrations: {
                                    ...config.integrations,
                                    nightlyPreRenderTime: next,
                                  },
                                });
                              }
                            }}
                            className="telemetry-input w-24 px-2 py-1 text-xs tabular-nums"
                          />
                          <span>{config.location.timezone}</span>
                        </label>
                        {nightlyScheduler && (
                          <p className="text-[0.625rem] text-[var(--ink-muted)] mt-1 leading-relaxed">
                            {nightlyScheduler.running
                              ? "[RUNNING] NIGHTLY PRE-RENDER IN FLIGHT"
                              : nightlyScheduler.lastRunAt
                                ? `[LAST ${String(nightlyScheduler.lastOutcome ?? "unknown").toUpperCase()}] ${nightlyScheduler.lastRunDate ?? nightlyScheduler.lastRunAt} · ${nightlyScheduler.lastTraceId ?? "no trace"}${nightlyScheduler.lastDispatched !== null ? ` · ${nightlyScheduler.lastDispatched} dispatched` : ""}`
                                : "[NO RUN YET]"}
                          </p>
                        )}
                      </div>
                    )}
                    {adminLockedReason && (
                      <p className="text-[0.625rem] text-[var(--signal-orange)] font-semibold mt-1 uppercase">
                        [POLICY] {adminLockedReason}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    aria-pressed={active && !adminLockedReason}
                    disabled={Boolean(adminLockedReason)}
                    onClick={() =>
                      onUpdateConfig({
                        features: { ...config.features, [f.key]: !active },
                      })
                    }
                    className={`tab-secondary px-3 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-bold uppercase tracking-[0.08em] shrink-0 disabled:opacity-45 ${
                      active && !adminLockedReason ? "is-active" : ""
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

      {/* 2. Personal Lookbook Rendering (BYOK / Shared Quota) + Location & Thermal Calibration */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">
                USER.IMGEN // LOOKBOOK RENDERING &amp; PERSONAL BYOK
              </span>
              <span className="dymo-punch tabular-nums">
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
                </div>
                {isMultiUser && instancePolicy && !hasPersonalGemini && (
                  <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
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
                  <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                            className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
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
                            aria-selected={imgCfg.model === preset}
                            onClick={() => {
                              setModelInput(preset);
                              patchImageGen({ model: preset });
                            }}
                            className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem]"
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <div className="mt-1 border border-[var(--border-grid)] bg-[var(--bg-void)] px-2.5 py-2 text-xs text-[var(--ink-primary)]">
                      {instancePolicy?.sharedModel || imgCfg.model}{" "}
                      <span className="text-[0.625rem] text-[var(--ink-muted)]">(ADMIN-LOCKED)</span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                    <span className="text-[0.6875rem] uppercase text-[var(--ink-secondary)] tabular-nums">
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

              {/* Personal BYOK Official Gemini Key */}
              {instancePolicy?.allowUserByok !== false && (
                <div className="space-y-2.5 pt-3 border-t border-[var(--border-grid)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                      className="action-cell py-1 px-2.5 text-[0.625rem]"
                    >
                      {probing ? (
                        <HeimdallActionBusy label="TESTING" tone="cyan" />
                      ) : (
                        "TEST MY GEMINI KEY ->"
                      )}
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
                          await onSaveApiKey(trimmed);
                          setGeminiKeyInput("");
                          setSavedGeminiMsg(true);
                          setTimeout(() => setSavedGeminiMsg(false), 2200);
                        } finally {
                          setSavingGeminiKey(false);
                        }
                      }}
                      className="action-cell action-cell--volt px-3 py-1.5 text-xs disabled:opacity-40"
                    >
                      {savingGeminiKey ? (
                        <HeimdallActionBusy label="SAVING" tone="volt" />
                      ) : savedGeminiMsg ? (
                        "[SAVED]"
                      ) : (
                        "SAVE"
                      )}
                    </button>
                    {currentUser?.hasByokGeminiKey && (
                      <button
                        type="button"
                        disabled={savingGeminiKey}
                        onClick={async () => {
                          if (savingGeminiKey) return;
                          setSavingGeminiKey(true);
                          try {
                            await onSaveApiKey("");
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
                    <span className="text-[0.625rem] opacity-80 truncate">{probeResult.endpoint}</span>
                  </div>
                  {probeResult.error && <p className="text-[0.6875rem]">{probeResult.error}</p>}
                  {probeResult.warning && <p className="text-[0.6875rem]">{probeResult.warning}</p>}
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
                          className="px-2 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[0.625rem] text-[var(--ink-primary)] hover:border-[var(--signal-primary)]"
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

        {/* Right Column: Location & Thermal Calibration */}
        <div className="space-y-4 min-w-0">
          {/* Location & Thermal Calibration */}
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">
                  {cityShort.toUpperCase()} LOCATION &amp; THERMAL CALIBRATION
                </span>
                <span className="dymo-punch">[{config.location.city.toUpperCase()}]</span>
              </div>
              <div className="p-4 sm:p-5 space-y-4 text-xs">
                {/* City Presets */}
                <div className="space-y-2 pb-3 border-b border-[var(--border-grid)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                      className="action-cell action-cell--volt chrome-frame px-3 py-1 text-[0.625rem]"
                    >
                      {savedLocationMsg ? "[SAVED]" : "SAVE LOCATION"}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {LOCATION_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        aria-selected={cityInput === p.city}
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
                        className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem] uppercase"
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
                    <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                    <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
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
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    SYS.TASTE // PER-LANE WEIGHTS &amp; FORMALITY AUDIT
                  </span>
                  <span className="dymo-punch tabular-nums">
                    [{calibratedLanesCount}/{STYLE_LANE_IDS.length} LANES CALIBRATED]
                  </span>
                </div>

                <div className="p-4 sm:p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-editorial font-normal text-2xl text-[var(--ink-primary)] leading-none">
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
                          className="action-cell py-1.5 px-2.5 text-[0.6875rem] max-w-full"
                        >
                          MANAGE IN QUEUES -&gt;
                        </button>
                      )}
                      {onOpenCalibrator && (
                        <button
                          type="button"
                          onClick={() => onOpenCalibrator(selectedLane)}
                          className="action-cell action-cell--volt chrome-frame py-1.5 px-2.5 sm:px-3 text-[0.6875rem] max-w-full whitespace-normal text-left"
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
                            className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
                          >
                            {isAuditTab ? "RESET COHESION" : "RESET LANE"}
                          </button>
                          <button
                            type="button"
                            disabled={resettingCal}
                            onClick={() =>
                              setConfirmResetTarget(confirmResetTarget === "all" ? null : "all")
                            }
                            className="action-cell action-cell--crimson py-1.5 px-2.5 text-[0.6875rem]"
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
                          className="action-cell action-cell--crimson py-1 px-2.5 text-[0.6875rem]"
                        >
                          {resettingCal ? (
                            <HeimdallActionBusy label="RESETTING" tone="orange" />
                          ) : confirmResetTarget === "all" ? (
                            "CONFIRM WIPE ALL [!]"
                          ) : (
                            `CONFIRM RESET ${activeMeta.shortLabel.toUpperCase()}`
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={resettingCal}
                          onClick={() => setConfirmResetTarget(null)}
                          className="action-cell py-1 px-2.5 text-[0.6875rem]"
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
                    className="w-full p-3 border border-[var(--border-grid)] bg-[var(--bg-recessed)] flex items-center justify-between gap-2 text-left hover:border-[var(--ink-primary)]"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold uppercase tracking-[0.04em] text-[var(--ink-primary)]">
                        FACTOR ARCHIVED COMBINATIONS INTO WEIGHT SOLVER
                      </div>
                      <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
                        USES {formalityAudit?.totalArchived ?? archivedCombinations.length} ARCHIVED OUTFITS (SCOPED PER-LANE PRIORS + GLOBAL CLASH PENALTIES)
                      </div>
                    </div>
                    <span
                      className={`px-2.5 py-1 border text-[0.625rem] font-bold uppercase shrink-0 ${
                        config.tasteProfile.includeArchiveSignals
                          ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]"
                          : "bg-[var(--bg-panel)] text-[var(--ink-muted)] border-[var(--border-strong)]"
                      }`}
                    >
                      {config.tasteProfile.includeArchiveSignals ? "[ON]" : "[OFF]"}
                    </span>
                  </button>

                  {/* Lane Selector Matrix (Layer 3 Ink Inversion) */}
                  <div className="flex flex-wrap gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] min-w-0">
                    {CALIBRATION_LANE_ORDER.map((laneId) => {
                      const meta = CALIBRATION_LANE_META[laneId];
                      const active = selectedLane === laneId;
                      const laneDone = isLaneCalibrated(config.tasteProfile, laneId);
                      return (
                        <button
                          key={laneId}
                          type="button"
                          aria-selected={active}
                          onClick={() => setSelectedLane(laneId)}
                          className="tab-secondary flex-1 sm:flex-initial justify-center px-2.5 py-2 text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap flex items-center gap-1.5"
                        >
                          {laneDone && <span>[✓]</span>}
                          <span>{meta.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]">
                    <span>{activeMeta.description}</span>
                    <span
                      className={`px-2 py-0.5 border text-[0.625rem] font-semibold uppercase ${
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
                            <div className="flex items-center justify-between gap-2 text-[0.6875rem] tabular-nums">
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
                                <div className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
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
                            <div className="flex items-center justify-between gap-2 text-[0.6875rem] tabular-nums">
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
                              className="px-2 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[var(--signal-crimson)] text-[0.625rem] font-semibold uppercase"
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
                                  <span className="px-1.5 py-0.5 border border-[var(--border-grid)] text-[0.625rem] text-[var(--ink-secondary)] tabular-nums">
                                    {b.lookbookCount} LOOKS
                                  </span>
                                  {b.archivedCount > 0 && (
                                    <span className="px-1.5 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[0.625rem] text-[var(--signal-crimson)] tabular-nums">
                                      {b.archivedCount} ARCHIVED
                                    </span>
                                  )}
                                </div>
                                <p className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5">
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
                                  className="action-cell py-1 px-2.5 text-[0.625rem] shrink-0"
                                >
                                  AUDIT -&gt;
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {formalityAudit.archiveDerivedPriors.penalizedRolePairs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[0.625rem] text-[var(--ink-muted)]">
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

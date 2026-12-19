"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type { StylePackId } from "@/types";

interface InviteInfoResponse {
  ok: boolean;
  valid?: boolean;
  reason?: string;
  error?: string;
  label?: string;
  dailyRenderQuota?: number;
  expiresAt?: string;
}

const CITY_PRESETS = [
  { id: "dublin", city: "Dublin, Ireland", lat: 53.3498, lon: -6.2603, timezone: "Europe/Dublin" },
  { id: "london", city: "London, UK", lat: 51.5072, lon: -0.1276, timezone: "Europe/London" },
  { id: "new_york", city: "New York, USA", lat: 40.7128, lon: -74.006, timezone: "America/New_York" },
  { id: "paris", city: "Paris, France", lat: 48.8566, lon: 2.3522, timezone: "Europe/Paris" },
  { id: "tokyo", city: "Tokyo, Japan", lat: 35.6762, lon: 139.6503, timezone: "Asia/Tokyo" },
] as const;

const STYLE_PACKS: Array<{ id: StylePackId; label: string; sub: string }> = [
  { id: "menswear", label: "MENSWEAR", sub: "TAILORED · SMART CASUAL" },
  { id: "womenswear", label: "WOMENSWEAR", sub: "BLOUSES · DRESSES · TAILORING" },
  { id: "unisex", label: "UNISEX", sub: "GENDER-NEUTRAL WARDROBE" },
];

function deriveSlugFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
}

export default function InviteRedeemPage() {
  const params = useParams<{ code: string }>();
  const rawCode = typeof params?.code === "string" ? params.code : "";

  const [checking, setChecking] = useState(true);
  const [inviteInfo, setInviteInfo] = useState<InviteInfoResponse | null>(null);

  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [stylePack, setStylePack] = useState<StylePackId>("menswear");

  const [presetId, setPresetId] = useState<string>("dublin");
  const [city, setCity] = useState("Dublin, Ireland");
  const [lat, setLat] = useState("53.3498");
  const [lon, setLon] = useState("-6.2603");
  const [timezone, setTimezone] = useState("Europe/Dublin");

  const [showByok, setShowByok] = useState(false);
  const [byokGeminiKey, setByokGeminiKey] = useState("");
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
    };
  }, [photoPreviewUrl]);

  useEffect(() => {
    let active = true;
    async function loadInfo() {
      if (!rawCode) {
        if (active) {
          setInviteInfo({ ok: false, valid: false, reason: "Missing invite code" });
          setChecking(false);
        }
        return;
      }
      setChecking(true);
      try {
        const res = await fetch(
          `/api/auth/invite-info?code=${encodeURIComponent(rawCode)}`,
          { cache: "no-store" }
        );
        const data: InviteInfoResponse = await res.json();
        if (active) {
          setInviteInfo(data);
        }
      } catch {
        if (active) {
          setInviteInfo({ ok: false, valid: false, reason: "Failed to validate invite link." });
        }
      } finally {
        if (active) setChecking(false);
      }
    }
    loadInfo();
    return () => {
      active = false;
    };
  }, [rawCode]);

  function handlePresetSelect(id: string) {
    setPresetId(id);
    const match = CITY_PRESETS.find((p) => p.id === id);
    if (match) {
      setCity(match.city);
      setLat(String(match.lat));
      setLon(String(match.lon));
      setTimezone(match.timezone);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setError(null);

    const cleanName = displayName.trim();
    const cleanSlug = slug.trim().toLowerCase();
    if (!cleanName) {
      setError("Display name is required.");
      return;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanSlug)) {
      setError("Username slug must start with a-z/0-9 and use only a-z, 0-9, _ or - (max 32 chars).");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    const parsedLat = lat.trim() === "" ? Number.NaN : Number(lat);
    const parsedLon = lon.trim() === "" ? Number.NaN : Number(lon);
    if (
      !city.trim() ||
      !Number.isFinite(parsedLat) ||
      parsedLat < -90 ||
      parsedLat > 90 ||
      !Number.isFinite(parsedLon) ||
      parsedLon < -180 ||
      parsedLon > 180 ||
      !timezone.trim()
    ) {
      setError("Enter a valid city, latitude (-90..90), longitude (-180..180), and timezone.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/redeem-invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: rawCode,
          displayName: cleanName,
          slug: cleanSlug,
          password,
          stylePack,
          location: {
            city: city.trim(),
            lat: parsedLat,
            lon: parsedLon,
            timezone: timezone.trim(),
          },
          byokGeminiKey: byokGeminiKey.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status !== 201 || !data?.ok) {
        setError(data?.error || `Failed to create account (HTTP ${res.status})`);
        return;
      }
      if (photoFile) {
        const fd = new FormData();
        fd.append("file", photoFile);
        const upRes = await fetch("/api/profile/photo", {
          method: "POST",
          body: fd,
        });
        if (!upRes.ok) {
          const upJson = await upRes.json().catch(() => ({}));
          setError(
            `Account created, but reference photo upload failed: ${
              upJson?.error || `HTTP ${upRes.status}`
            }. You can retry in Settings.`
          );
          return;
        }
      }
      window.location.assign("/");
    } catch {
      setError("Network error while activating workspace.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-[100dvh] safe-page-4 bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex items-center justify-center">
      <div className="w-full max-w-2xl swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        <aside className="ticket-spine hidden md:flex">
          <span>HEIMDALL // BUILD 05.4</span>
          <span>TENANT ONBOARDING INVITE</span>
        </aside>

        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">HEIMDALL // INVITE ONBOARDING</span>
            <span className="dymo-punch">[NEW TENANT]</span>
          </div>

          {checking ? (
            <div className="p-6 text-xs text-[var(--ink-secondary)] uppercase tracking-[0.08em]">
              VALIDATING INVITE TOKEN...
            </div>
          ) : !inviteInfo?.valid ? (
            <div className="p-6 space-y-4">
              <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 text-xs text-[var(--signal-crimson)]">
                INVITE UNAVAILABLE // {inviteInfo?.reason || inviteInfo?.error || "Invalid or expired invite code."}
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--ink-secondary)]">ALREADY HAVE AN ACCOUNT?</span>
                <Link href="/login" className="action-cell action-cell--volt chrome-frame px-3 py-1.5 text-xs">
                  GO TO SIGN IN -&gt;
                </Link>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-5">
              <div className="border-b border-[var(--border-grid)] pb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[0.625rem] font-semibold uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
                    // SINGLE-USE INVITE PROVISIONING
                  </div>
                  <h1 className="font-editorial font-normal text-2xl sm:text-3xl text-[var(--ink-primary)] leading-none mt-1">
                    Create Your Wardrobe Workspace
                  </h1>
                  <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1">
                    {inviteInfo.label ? `INVITE: ${inviteInfo.label.toUpperCase()} · ` : ""}
                    SHARED DAILY RENDER QUOTA: {inviteInfo.dailyRenderQuota ?? 5}/DAY
                  </p>
                </div>
                {inviteInfo.expiresAt && (
                  <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                    EXPIRES {inviteInfo.expiresAt.slice(0, 10)}
                  </span>
                )}
              </div>

              {error && (
                <div
                  role="alert"
                  className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]"
                >
                  ERROR // {error}
                </div>
              )}

              {/* Identity */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    DISPLAY NAME
                  </label>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDisplayName(val);
                      if (!slugTouched) {
                        setSlug(deriveSlugFromName(val));
                      }
                    }}
                    placeholder="Alice"
                    className="telemetry-input w-full px-3 py-2 text-xs"
                    disabled={submitting}
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    USERNAME SLUG (LOGIN &amp; STORAGE KEY)
                  </label>
                  <input
                    type="text"
                    value={slug}
                    autoCapitalize="none"
                    autoCorrect="off"
                    onChange={(e) => {
                      setSlugTouched(true);
                      setSlug(e.target.value.toLowerCase());
                    }}
                    placeholder="alice"
                    className="telemetry-input w-full px-3 py-2 text-xs"
                    disabled={submitting}
                  />
                </div>
              </div>

              {/* Password */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    PASSWORD (MIN 8 CHARS)
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className="telemetry-input w-full px-3 py-2 text-xs"
                    disabled={submitting}
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    CONFIRM PASSWORD
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className="telemetry-input w-full px-3 py-2 text-xs"
                    disabled={submitting}
                  />
                </div>
              </div>

              {/* Selectable Style Pack (HD-028, Layer 3 Ink Inversion) */}
              <div className="space-y-1.5">
                <div className="text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  STYLE PACK PROFILE (HD-028)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                  {STYLE_PACKS.map((pack) => {
                    const active = stylePack === pack.id;
                    return (
                      <button
                        key={pack.id}
                        type="button"
                        aria-selected={active}
                        onClick={() => setStylePack(pack.id)}
                        className="tab-secondary p-2.5 text-left"
                      >
                        <div className="text-xs font-bold">{pack.label}</div>
                        <div className="text-[0.5625rem] opacity-80">{pack.sub}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Weather & Location */}
              <div className="space-y-2 pt-2 border-t border-[var(--border-grid)]">
                <div className="text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  COMMUTE WEATHER LOCATION
                </div>
                <div className="flex flex-wrap gap-1">
                  {CITY_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      aria-selected={presetId === p.id}
                      onClick={() => handlePresetSelect(p.id)}
                      className="tab-secondary px-2 py-1 border border-[var(--border-grid)] text-[0.625rem] font-semibold uppercase"
                    >
                      {p.city.split(",")[0]}
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-selected={presetId === "custom"}
                    onClick={() => setPresetId("custom")}
                    className="tab-secondary px-2 py-1 border border-[var(--border-grid)] text-[0.625rem] font-semibold uppercase"
                  >
                    CUSTOM
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                  <div className="sm:col-span-2">
                    <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">CITY</label>
                    <input
                      type="text"
                      value={city}
                      onChange={(e) => {
                        setPresetId("custom");
                        setCity(e.target.value);
                      }}
                      className="telemetry-input w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">LAT</label>
                    <input
                      type="text"
                      value={lat}
                      onChange={(e) => {
                        setPresetId("custom");
                        setLat(e.target.value);
                      }}
                      className="telemetry-input w-full px-2.5 py-1.5 text-xs tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">LON</label>
                    <input
                      type="text"
                      value={lon}
                      onChange={(e) => {
                        setPresetId("custom");
                        setLon(e.target.value);
                      }}
                      className="telemetry-input w-full px-2.5 py-1.5 text-xs tabular-nums"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-[0.5625rem] uppercase text-[var(--ink-muted)]">TIMEZONE</label>
                  <input
                    type="text"
                    value={timezone}
                    onChange={(e) => {
                      setPresetId("custom");
                      setTimezone(e.target.value);
                    }}
                    className="telemetry-input w-full px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              {/* Optional Likeness Reference Photo */}
              <div className="pt-2 border-t border-[var(--border-grid)] space-y-2">
                <div className="text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  OPTIONAL: LIKENESS REFERENCE PHOTO (FOR FULL-BODY LOOKBOOK GENERATION)
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="w-16 h-20 border border-[var(--border-strong)] bg-[var(--bg-void)] shrink-0 overflow-hidden flex items-center justify-center">
                    {photoPreviewUrl ? (
                      <img
                        src={photoPreviewUrl}
                        alt="Reference preview"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="text-[0.5625rem] text-[var(--ink-muted)] text-center px-1">
                        NO PHOTO
                      </span>
                    )}
                  </div>
                  <div className="flex-1 min-w-[200px] space-y-1.5">
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(e) => {
                        const f = e.target.files?.[0] || null;
                        if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
                        setPhotoFile(f);
                        setPhotoPreviewUrl(f ? URL.createObjectURL(f) : null);
                      }}
                      className="block w-full text-[0.6875rem] text-[var(--ink-secondary)] file:mr-2 file:border file:border-[var(--border-strong)] file:bg-[var(--bg-void)] file:px-2.5 file:py-1 file:text-[0.625rem] file:font-semibold file:uppercase file:text-[var(--ink-primary)]"
                    />
                    <p className="text-[0.625rem] text-[var(--ink-muted)]">
                      JPEG, PNG, or WebP up to 15 MB. Private to your tenant.
                    </p>
                  </div>
                </div>
              </div>

              {/* Optional Collapsible BYOK */}
              <div className="pt-2 border-t border-[var(--border-grid)] space-y-2">
                <button
                  type="button"
                  onClick={() => setShowByok((prev) => !prev)}
                  className="text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)] hover:text-[var(--signal-primary-ink)]"
                >
                  {showByok ? "▼" : "▶"} OPTIONAL: BRING YOUR OWN GEMINI API KEY (BYPASSES DAILY QUOTA)
                </button>
                {showByok && (
                  <div className="pt-1">
                    <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">
                      PERSONAL OFFICIAL GEMINI API KEY
                    </label>
                    <input
                      type="password"
                      value={byokGeminiKey}
                      onChange={(e) => setByokGeminiKey(e.target.value)}
                      placeholder="Optional AIza... key"
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-grid)]">
                <Link href="/login" className="text-[0.6875rem] uppercase text-[var(--ink-secondary)] hover:underline">
                  &lt;- BACK TO SIGN IN
                </Link>
                <button
                  type="submit"
                  disabled={submitting}
                  className="action-cell action-cell--volt chrome-frame px-5 py-2.5 text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50"
                >
                  {submitting ? (
                    <HeimdallActionBusy label="PROVISIONING TENANT" tone="volt" />
                  ) : (
                    "ACTIVATE WORKSPACE ->"
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

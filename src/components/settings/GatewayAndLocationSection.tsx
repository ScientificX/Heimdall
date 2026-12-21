"use client";

import React, { useEffect, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { MODEL_PRESETS } from "@/shared/presets";
import type {
  AppConfig,
  CurrentUserPayload,
  ImageGenProvider,
  InstancePolicySummary,
} from "@/types";

/**
 * @module components/settings/GatewayAndLocationSection
 *
 * OWNS:
 *   Personal BYOK Gemini key, model preset selector, daily render cap, live
 *   gateway probe, city presets, and heated-office / thermal offset settings.
 *
 * COLLABORATORS:
 *   - Upstream: `ControlPlaneView.tsx`
 *   - Siblings: `@/shared/presets`, `FeatureFlagsSection.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - `embedded={true}` drops outer chrome strips when nested inside a mobile `FoldRegion`.
 *   - Location saves validate finite lat `[-90, 90]` and lon `[-180, 180]` before calling `onUpdateConfig`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Model input disabled for user -> `canEditModel` guard (needs personal BYOK or admin policy opt-in)
 *   - Probe returns warning/error -> `runProbe()` / `probeResult`
 */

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

const LOCATION_PRESETS = [
  { id: "dublin", city: "Dublin, Ireland", lat: 53.3498, lon: -6.2603, timezone: "Europe/Dublin" },
  { id: "london", city: "London, UK", lat: 51.5072, lon: -0.1276, timezone: "Europe/London" },
  { id: "new_york", city: "New York, USA", lat: 40.7128, lon: -74.006, timezone: "America/New_York" },
  { id: "paris", city: "Paris, France", lat: 48.8566, lon: 2.3522, timezone: "Europe/Paris" },
  { id: "tokyo", city: "Tokyo, Japan", lat: 35.6762, lon: 139.6503, timezone: "Asia/Tokyo" },
] as const;

export function GatewayAndLocationSection({
  currentUser,
  instancePolicy,
  config,
  cityShort,
  isMultiUser,
  hasPersonalGemini,
  hasGeminiKey,
  todayLiveRendersCount,
  onUpdateConfig,
  onSaveApiKey,
  onProbeGateway,
  embedded = false,
}: {
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  config: AppConfig;
  cityShort: string;
  isMultiUser: boolean;
  hasPersonalGemini: boolean;
  hasGeminiKey: boolean;
  todayLiveRendersCount: number;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  onSaveApiKey: (key: string) => Promise<void>;
  onProbeGateway: () => Promise<GatewayProbeResult>;
  embedded?: boolean;
}) {
  const imgCfg = config.integrations.imageGen;
  const canEditModel = !isMultiUser || hasPersonalGemini || Boolean(instancePolicy?.allowUserModelSelection);

  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [savedGeminiMsg, setSavedGeminiMsg] = useState(false);
  const [savingGeminiKey, setSavingGeminiKey] = useState(false);
  const [modelInput, setModelInput] = useState(imgCfg.model);
  const [capInput, setCapInput] = useState(String(config.integrations.dailyAutoRenderCap));
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<GatewayProbeResult | null>(null);

  const [cityInput, setCityInput] = useState(config.location.city);
  const [latInput, setLatInput] = useState(String(config.location.lat));
  const [lonInput, setLonInput] = useState(String(config.location.lon));
  const [timezoneInput, setTimezoneInput] = useState(config.location.timezone);
  const [savedLocationMsg, setSavedLocationMsg] = useState(false);

  useEffect(() => { setModelInput(imgCfg.model); }, [imgCfg.model]);
  useEffect(() => { setCapInput(String(config.integrations.dailyAutoRenderCap)); }, [config.integrations.dailyAutoRenderCap]);
  useEffect(() => {
    setCityInput(config.location.city);
    setLatInput(String(config.location.lat));
    setLonInput(String(config.location.lon));
    setTimezoneInput(config.location.timezone);
  }, [config.location.city, config.location.lat, config.location.lon, config.location.timezone]);

  async function patchImageGen(patch: Partial<AppConfig["integrations"]["imageGen"]>) {
    await onUpdateConfig({
      integrations: { ...config.integrations, imageGen: { ...imgCfg, ...patch } },
    });
  }

  async function runProbe() {
    setProbing(true);
    try {
      setProbeResult(await onProbeGateway());
    } finally {
      setProbing(false);
    }
  }

  const gatewayBody = (
    <div className="p-4 sm:p-5 space-y-4">
      {/* === [1] Billing & Gateway Status Banner === */}
      <div className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 text-xs space-y-1.5">
        <span className="font-bold uppercase text-[var(--signal-primary-ink)]">
          {hasPersonalGemini
            ? "■ USING YOUR PERSONAL GEMINI BYOK KEY (QUOTA-EXEMPT)"
            : instancePolicy?.allowLiveLookbookGeneration === false
              ? "□ SHARED GENERATION DISABLED BY ADMIN"
              : `■ USING SHARED SERVER GATEWAY (${instancePolicy?.sharedProvider === "cli_proxy_api" ? "SHARED PROXY" : "OFFICIAL GEMINI"})`}
        </span>
        {isMultiUser && instancePolicy && !hasPersonalGemini && (
          <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
            SHARED DEFAULT MODEL: <strong className="text-[var(--ink-primary)]">{instancePolicy.sharedModel}</strong> · SHARED CREDENTIAL:{" "}
            <strong className="text-[var(--ink-primary)]">{instancePolicy.hasSharedGatewayKey ? "[CONFIGURED]" : "[NONE / ADMIN PENDING]"}</strong>
          </div>
        )}
      </div>

      {/* === [2] Model Preset & Daily Cap Controls === */}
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
                    if (modelInput.trim() && modelInput.trim() !== imgCfg.model) void patchImageGen({ model: modelInput.trim() });
                  }}
                  placeholder="gemini-3-pro-image-preview"
                  className="telemetry-input flex-1 px-2.5 py-1.5 text-xs disabled:opacity-60"
                />
                {hasPersonalGemini && (
                  <button type="button" onClick={() => modelInput.trim() && void patchImageGen({ model: modelInput.trim() })} className="action-cell py-1.5 px-2.5 text-[0.6875rem]">
                    APPLY
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1 mt-1.5">
                {(hasPersonalGemini || !isMultiUser ? MODEL_PRESETS : instancePolicy?.allowedSharedModels || []).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    aria-selected={imgCfg.model === preset}
                    onClick={() => { setModelInput(preset); void patchImageGen({ model: preset }); }}
                    className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem]"
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="mt-1 border border-[var(--border-grid)] bg-[var(--bg-void)] px-2.5 py-2 text-xs text-[var(--ink-primary)]">
              {instancePolicy?.sharedModel || imgCfg.model} <span className="text-[0.625rem] text-[var(--ink-muted)]">(ADMIN-LOCKED)</span>
            </div>
          )}
        </div>

        <div>
          <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
            {isMultiUser && currentUser ? `PERSONAL SHARED SELF-CAP (0 = ADMIN QUOTA ${currentUser.dailyRenderQuota}/DAY)` : "DAILY AUTO-RENDER CAP (0 = UNLIMITED)"}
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
                  void onUpdateConfig({ integrations: { ...config.integrations, dailyAutoRenderCap: n } });
                }
              }}
              className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums"
            />
            <span className="text-[0.6875rem] uppercase text-[var(--ink-secondary)] tabular-nums">
              USED: <strong className="text-[var(--ink-primary)]">{isMultiUser && currentUser ? currentUser.todaySharedRenders : todayLiveRendersCount}</strong> /{" "}
              {isMultiUser && currentUser
                ? config.integrations.dailyAutoRenderCap > 0
                  ? Math.min(config.integrations.dailyAutoRenderCap, currentUser.dailyRenderQuota)
                  : currentUser.dailyRenderQuota
                : config.integrations.dailyAutoRenderCap}
            </span>
          </div>
        </div>
      </div>

      {/* === [3] Personal BYOK Key & Live Probe === */}
      {instancePolicy?.allowUserByok !== false && (
        <div className="space-y-2.5 pt-3 border-t border-[var(--border-grid)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              PERSONAL OFFICIAL GEMINI API KEY (BYOK):{" "}
              <strong className={hasPersonalGemini || (!isMultiUser && hasGeminiKey) ? "text-[var(--signal-primary-ink)]" : "text-[var(--ink-muted)]"}>
                {isMultiUser && currentUser
                  ? currentUser.hasByokGeminiKey ? "[BYOK STORED]" : currentUser.hasSharedGeminiKey ? "[USING SHARED SERVER]" : "[UNSET]"
                  : hasGeminiKey ? "[STORED]" : "[UNSET]"}
              </strong>
            </div>
            <button type="button" disabled={probing} onClick={() => void runProbe()} className="action-cell py-1 px-2.5 text-[0.625rem]">
              {probing ? <HeimdallActionBusy label="TESTING" tone="cyan" /> : "TEST MY GEMINI KEY ->"}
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
              {savingGeminiKey ? <HeimdallActionBusy label="SAVING" tone="volt" /> : savedGeminiMsg ? "[SAVED]" : "SAVE"}
            </button>
            {currentUser?.hasByokGeminiKey && (
              <button
                type="button"
                disabled={savingGeminiKey}
                onClick={async () => {
                  if (savingGeminiKey) return;
                  setSavingGeminiKey(true);
                  try { await onSaveApiKey(""); setProbeResult(null); } finally { setSavingGeminiKey(false); }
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
            <span>{probeResult.ok ? `CONNECTED (${probeResult.latencyMs}MS) · ${(probeResult.models || []).length} MODELS` : "BYOK GEMINI CHECK FAILED"}</span>
            <span className="text-[0.625rem] opacity-80 truncate">{probeResult.endpoint}</span>
          </div>
          {probeResult.error && <p className="text-[0.6875rem]">{probeResult.error}</p>}
          {probeResult.warning && <p className="text-[0.6875rem]">{probeResult.warning}</p>}
          {(probeResult.imageModels || []).length > 0 && canEditModel && (
            <div className="flex flex-wrap gap-1 pt-1">
              {(probeResult.imageModels || []).map((m) => (
                <button key={m} type="button" onClick={() => { setModelInput(m); void patchImageGen({ model: m }); }} className="px-2 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[0.625rem] text-[var(--ink-primary)] hover:border-[var(--signal-primary)]">
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const locationBody = (
    <div className="p-4 sm:p-5 space-y-4 text-xs">
      {/* === [4] City Presets & Coordinates === */}
      <div className="space-y-2 pb-3 border-b border-[var(--border-grid)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">WEATHER &amp; COMMUTE CITY</span>
          <button
            type="button"
            onClick={async () => {
              const pLat = latInput.trim() === "" ? Number.NaN : Number(latInput);
              const pLon = lonInput.trim() === "" ? Number.NaN : Number(lonInput);
              if (!cityInput.trim() || !Number.isFinite(pLat) || pLat < -90 || pLat > 90 || !Number.isFinite(pLon) || pLon < -180 || pLon > 180) return;
              await onUpdateConfig({
                location: { ...config.location, city: cityInput.trim(), lat: pLat, lon: pLon, timezone: timezoneInput.trim() || config.location.timezone },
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
              onClick={() => {
                setCityInput(p.city); setLatInput(String(p.lat)); setLonInput(String(p.lon)); setTimezoneInput(p.timezone);
                void onUpdateConfig({ location: { ...config.location, city: p.city, lat: p.lat, lon: p.lon, timezone: p.timezone } });
              }}
              className="tab-secondary px-2 py-0.5 border border-[var(--border-grid)] text-[0.625rem] uppercase"
            >
              {p.city.split(",")[0]}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <input value={cityInput} onChange={(e) => setCityInput(e.target.value)} placeholder="City" aria-label="City" className="telemetry-input col-span-2 px-2.5 py-1.5 text-xs" />
          <input value={latInput} onChange={(e) => setLatInput(e.target.value)} placeholder="Lat" aria-label="Latitude" className="telemetry-input px-2.5 py-1.5 text-xs tabular-nums" />
          <input value={lonInput} onChange={(e) => setLonInput(e.target.value)} placeholder="Lon" aria-label="Longitude" className="telemetry-input px-2.5 py-1.5 text-xs tabular-nums" />
        </div>
        <input value={timezoneInput} onChange={(e) => setTimezoneInput(e.target.value)} placeholder="Timezone (e.g. Europe/Dublin)" aria-label="Timezone" className="telemetry-input w-full px-2.5 py-1.5 text-xs" />
      </div>

      {/* === [5] Office Temp & Personal Thermal Offset === */}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">HEATED OFFICE TEMP (°C)</label>
          <input type="number" step="0.5" value={config.location.officeTempC} onChange={(e) => void onUpdateConfig({ location: { ...config.location, officeTempC: Number(e.target.value) } })} className="telemetry-input mt-1 w-full px-3 py-2 text-xs tabular-nums" />
        </div>
        <div>
          <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">PERSONAL THERMAL OFFSET (°C)</label>
          <input type="number" step="0.5" value={config.location.thermalOffsetC} onChange={(e) => void onUpdateConfig({ location: { ...config.location, thermalOffsetC: Number(e.target.value) } })} className="telemetry-input mt-1 w-full px-3 py-2 text-xs tabular-nums" />
        </div>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div className="divide-y divide-[var(--border-grid)]">
        {gatewayBody}
        {locationBody}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">USER.IMGEN // LOOKBOOK RENDERING &amp; PERSONAL BYOK</span>
            <span className="dymo-punch tabular-nums">
              {isMultiUser && currentUser
                ? hasPersonalGemini ? `[BYOK · ${currentUser.todayByokRenders} TODAY]` : `[SHARED ${currentUser.todaySharedRenders}/${currentUser.dailyRenderQuota}]`
                : `[${todayLiveRendersCount}/${config.integrations.dailyAutoRenderCap} TODAY]`}
            </span>
          </div>
          {gatewayBody}
        </div>
      </section>
      <div className="space-y-4 min-w-0">
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">{cityShort.toUpperCase()} LOCATION &amp; THERMAL CALIBRATION</span>
              <span className="dymo-punch">[{config.location.city.toUpperCase()}]</span>
            </div>
            {locationBody}
          </div>
        </section>
      </div>
    </div>
  );
}

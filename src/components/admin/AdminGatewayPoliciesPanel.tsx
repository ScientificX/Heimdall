"use client";

import React, { useState } from "react";
import Link from "next/link";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type {
  AdminPayload,
  EmitAdminNoticeFn,
  GatewayProbeResult,
  PatchGlobalImageGenFn,
  PatchPolicyFn,
  RunAdminActionFn,
} from "@/components/admin/admin-types";
import { MODEL_PRESETS, VLM_MODEL_PRESETS } from "@/shared/presets";
import type { ImageGenProtocol } from "@/types";

/**
 * @module components/admin/AdminGatewayPoliciesPanel
 *
 * OWNS:
 *   Admin Tab `02` (part 1): Cascading instance feature policies, shared model
 *   pool allowlist, shared image gateway provider/protocol/URL/model controls,
 *   Vision AI tagger model, default invite quota, shared secrets, and probe.
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/admin/page.tsx`
 *   - Siblings: `./AdminAntigravityGuardrailsPanel.tsx`, `./admin-types.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Shared API keys write strictly to `./data/system/secrets.local.json` via `/api/admin` and never round-trip back to the client.
 *   - Non-admin tenants always route through the gateway (BYOK or shared quota) regardless of `directImgenMode`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Gateway probe reports unreachable -> `handleProbeSharedGateway()`
 *   - Model change reverts on reload -> `patchGlobalImageGen()` / `allowedSharedModels`
 */

export interface AdminGatewayPoliciesPanelProps {
  data: AdminPayload;
  busyAction: string | null;
  allowedModelsInput: string;
  setAllowedModelsInput: (v: string) => void;
  gwBaseUrlInput: string;
  setGwBaseUrlInput: (v: string) => void;
  gwModelInput: string;
  setGwModelInput: (v: string) => void;
  vlmModelInput: string;
  setVlmModelInput: (v: string) => void;
  gwDefaultCapInput: string;
  setGwDefaultCapInput: (v: string) => void;
  runAdminAction: RunAdminActionFn;
  patchPolicy: PatchPolicyFn;
  patchGlobalImageGen: PatchGlobalImageGenFn;
  emitNotice: EmitAdminNoticeFn;
  onError: (msg: string) => void;
  onGatewayTicket: (res: GatewayProbeResult) => void;
}

const POLICY_ITEMS = [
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
] as const;

export function AdminGatewayPoliciesPanel({
  data,
  busyAction,
  allowedModelsInput,
  setAllowedModelsInput,
  gwBaseUrlInput,
  setGwBaseUrlInput,
  gwModelInput,
  setGwModelInput,
  vlmModelInput,
  setVlmModelInput,
  gwDefaultCapInput,
  setGwDefaultCapInput,
  runAdminAction,
  patchPolicy,
  patchGlobalImageGen,
  emitNotice,
  onError,
  onGatewayTicket,
}: AdminGatewayPoliciesPanelProps) {
  const [sharedGeminiInput, setSharedGeminiInput] = useState("");
  const [sharedCliProxyInput, setSharedCliProxyInput] = useState("");
  const [probingShared, setProbingShared] = useState(false);
  const [sharedProbeResult, setSharedProbeResult] = useState<GatewayProbeResult | null>(null);

  const globalCfg = data.globalConfig;
  const imgCfg = globalCfg.integrations.imageGen;
  const policies = globalCfg.policies;

  async function handleProbeSharedGateway() {
    setProbingShared(true);
    setSharedProbeResult(null);
    try {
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
        onGatewayTicket(json);
      } else {
        onError(`Gateway probe failed (HTTP ${res.status})`);
      }
    } catch {
      onError("Network error while probing shared gateway.");
    } finally {
      setProbingShared(false);
    }
  }

  return (
    <>
      {/* === [1] Cascading Instance Feature Policies === */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">INSTANCE FEATURE POLICIES (CASCADING TO ALL USERS)</span>
            <span className="dymo-punch">[GLOBAL_CONFIG.JSON]</span>
          </div>
          <div className="p-4 sm:p-5 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
              {POLICY_ITEMS.map((item) => {
                const on = Boolean(policies[item.key]);
                return (
                  <div key={item.key} className="bg-[var(--bg-recessed)] p-3.5 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--ink-primary)]">{item.title}</div>
                      <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1">{item.desc}</p>
                    </div>
                    <button
                      type="button"
                      aria-pressed={on}
                      disabled={busyAction === "policies"}
                      onClick={() => patchPolicy({ [item.key]: !on }, `Updated ${item.key} = ${!on}.`)}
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

      {/* === [2] Shared Server Image Gateway & Secrets === */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">SHARED SERVER IMAGE GATEWAY &amp; SECRETS</span>
            <span className="dymo-punch">[{imgCfg.provider.toUpperCase()} · {imgCfg.model}]</span>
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
                  <strong className={data.antigravityBridge.connected ? "text-[var(--ink-primary)]" : "text-[var(--ink-muted)]"}>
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
                {probingShared ? <HeimdallActionBusy label="PROBING" tone="cyan" /> : "TEST SHARED GATEWAY ->"}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
              {(
                [
                  { id: "gemini_direct", label: "OFFICIAL GEMINI API", sub: "AI.GOOGLE.DEV (SAFE)" },
                  { id: "cli_proxy_api", label: "CLIPROXYAPI GATEWAY", sub: "HOST PROXY POOL" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-selected={imgCfg.provider === opt.id}
                  disabled={busyAction !== null}
                  onClick={() => patchGlobalImageGen({ provider: opt.id }, undefined, `Shared provider set to ${opt.label}.`)}
                  className="tab-secondary p-2.5 text-left"
                >
                  <div className="text-xs font-bold">{opt.label}</div>
                  <div className="text-[0.625rem] opacity-75">{opt.sub}</div>
                </button>
              ))}
            </div>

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
                  <Link href="/?tab=queues&queue=bake" className="action-cell px-2.5 py-0.5 text-[0.625rem]">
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
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-selected={(globalCfg.integrations.directImgenMode || "auto") === opt.id}
                    disabled={busyAction !== null}
                    onClick={() => patchGlobalImageGen({}, undefined, `Admin routing set to ${opt.label}.`, opt.id)}
                    className="tab-secondary p-2 text-left min-w-0"
                  >
                    <div className="text-[0.6875rem] font-bold truncate">{opt.label}</div>
                    <div className="text-[0.5625rem] opacity-75 truncate">{opt.sub}</div>
                  </button>
                ))}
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
                      <input value={gwBaseUrlInput} onChange={(e) => setGwBaseUrlInput(e.target.value)} className="telemetry-input flex-1 px-2.5 py-1.5 text-xs" />
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => patchGlobalImageGen({ baseUrl: gwBaseUrlInput.trim() }, undefined, "Saved shared gateway URL.")}
                        className="action-cell px-2.5 py-1.5 text-[0.6875rem]"
                      >
                        SAVE
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">GATEWAY PROTOCOL</label>
                    <select
                      value={imgCfg.protocol}
                      disabled={busyAction !== null}
                      onChange={(e) => patchGlobalImageGen({ protocol: e.target.value as ImageGenProtocol })}
                      className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                    >
                      <option value="gemini_v1beta">GEMINI NATIVE (/V1BETA GENERATECONTENT)</option>
                      <option value="openai_chat">OPENAI CHAT FALLBACK (/V1/CHAT/COMPLETIONS)</option>
                    </select>
                  </div>
                </>
              )}

              <div>
                <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">DEFAULT SHARED IMAGE MODEL</label>
                <div className="flex gap-1.5 mt-1">
                  <input value={gwModelInput} onChange={(e) => setGwModelInput(e.target.value)} className="telemetry-input flex-1 px-2.5 py-1.5 text-xs" />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => gwModelInput.trim() && patchGlobalImageGen({ model: gwModelInput.trim() }, undefined, `Set shared model to ${gwModelInput.trim()}.`)}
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
                  <input value={vlmModelInput} onChange={(e) => setVlmModelInput(e.target.value)} className="telemetry-input flex-1 px-2.5 py-1.5 text-xs" />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={async () => {
                      const nextM = vlmModelInput.trim();
                      if (!nextM) return;
                      const res = await runAdminAction({ action: "update_global_image_gen", vlmModel: nextM }, "update_vlm_model");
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
                        const res = await runAdminAction({ action: "update_global_image_gen", vlmModel: preset }, "update_vlm_model");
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
                <label className="text-[0.625rem] uppercase text-[var(--ink-secondary)]">DEFAULT INVITE DAILY QUOTA</label>
                <div className="flex items-center gap-2 mt-1">
                  <input type="number" min={0} max={100} value={gwDefaultCapInput} onChange={(e) => setGwDefaultCapInput(e.target.value)} className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums" />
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

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-[var(--border-grid)]">
              <div>
                <div className="text-[0.625rem] uppercase text-[var(--ink-secondary)] mb-1">
                  SERVER SHARED GEMINI API KEY:{" "}
                  <strong className={data.hasSharedGeminiKey ? "text-[var(--signal-primary-ink)]" : "text-[var(--ink-muted)]"}>
                    {data.hasSharedGeminiKey ? "[STORED]" : "[UNSET]"}
                  </strong>
                </div>
                <div className="flex gap-1.5">
                  <input type="password" value={sharedGeminiInput} onChange={(e) => setSharedGeminiInput(e.target.value)} placeholder="Paste shared AIza... key (blank clears)" className="telemetry-input flex-1 px-2.5 py-1.5 text-xs" />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={async () => {
                      const res = await runAdminAction({ action: "save_shared_api_key", keyType: "gemini", apiKey: sharedGeminiInput }, "save_shared_gemini");
                      if (res) {
                        setSharedGeminiInput("");
                        emitNotice("Updated shared Gemini API key in ./data/system/secrets.local.json.", "GATEWAY");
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
                  <strong className={data.hasSharedCliProxyKey ? "text-[var(--signal-primary-ink)]" : "text-[var(--ink-muted)]"}>
                    {data.hasSharedCliProxyKey ? "[STORED]" : "[NONE / OPEN]"}
                  </strong>
                </div>
                <div className="flex gap-1.5">
                  <input type="password" value={sharedCliProxyInput} onChange={(e) => setSharedCliProxyInput(e.target.value)} placeholder="Shared CLIProxyAPI key (blank clears)" className="telemetry-input flex-1 px-2.5 py-1.5 text-xs" />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={async () => {
                      const res = await runAdminAction({ action: "save_shared_api_key", keyType: "cli_proxy", apiKey: sharedCliProxyInput }, "save_shared_proxy");
                      if (res) {
                        setSharedCliProxyInput("");
                        emitNotice("Updated shared CLIProxyAPI key in ./data/system/secrets.local.json.", "GATEWAY");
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
                    {sharedProbeResult.imageModels.map((m) => (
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
    </>
  );
}

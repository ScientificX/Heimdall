"use client";

import React, { useEffect, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type {
  AdminPayload,
  EmitAdminNoticeFn,
  RunAdminActionFn,
} from "@/components/admin/admin-types";
import type { AntigravityInjectionAction } from "@/types";

/**
 * @module components/admin/AdminAntigravityGuardrailsPanel
 *
 * OWNS:
 *   Admin Tab `02` (part 2): Antigravity Bridge prompt sanitization toggles,
 *   injection guard action mode, stripped punctuation/length bounds, and
 *   custom regex rule editor.
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/admin/page.tsx`
 *   - Siblings: `./AdminGatewayPoliciesPanel.tsx`, `./admin-types.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Randomized control-token framing and single-quoted `save-baked-lookbook.mjs` execution always stay enforced server-side regardless of toggles here.
 *   - Server validates regex syntax and ReDoS safety on save.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Length save rejected client-side -> integer check on `agSecMaxTitle` / `agSecMaxPrompt`
 *   - Regex rejected by server -> check error banner emitted by `runAdminAction()`
 */

export interface AdminAntigravityGuardrailsPanelProps {
  data: AdminPayload;
  busyAction: string | null;
  runAdminAction: RunAdminActionFn;
  emitNotice: EmitAdminNoticeFn;
  onError: (msg: string) => void;
}

export function AdminAntigravityGuardrailsPanel({
  data,
  busyAction,
  runAdminAction,
  emitNotice,
  onError,
}: AdminAntigravityGuardrailsPanelProps) {
  const agCfg = data.globalConfig.integrations.antigravitySecurity;
  const [agSecEnabled, setAgSecEnabled] = useState(() => Boolean(agCfg?.enabled ?? true));
  const [agSecStripCtrl, setAgSecStripCtrl] = useState(() => Boolean(agCfg?.stripControlChars ?? true));
  const [agSecStripPunct, setAgSecStripPunct] = useState(() => agCfg?.stripPunctuationChars ?? "`$\\<>{}|");
  const [agSecMaxTitle, setAgSecMaxTitle] = useState(() => String(agCfg?.maxTitleLength ?? 160));
  const [agSecMaxPrompt, setAgSecMaxPrompt] = useState(() => String(agCfg?.maxPromptLength ?? 3000));
  const [agSecGuardEnabled, setAgSecGuardEnabled] = useState(() => Boolean(agCfg?.enableInjectionGuard ?? true));
  const [agSecGuardAction, setAgSecGuardAction] = useState<AntigravityInjectionAction>(
    () => agCfg?.injectionAction || "strip_matches"
  );
  const [agSecPatternsText, setAgSecPatternsText] = useState(() => (agCfg?.injectionPatterns || []).join("\n"));

  useEffect(() => {
    if (!agCfg) return;
    setAgSecEnabled(Boolean(agCfg.enabled));
    setAgSecStripCtrl(Boolean(agCfg.stripControlChars));
    setAgSecStripPunct(agCfg.stripPunctuationChars ?? "`$\\<>{}|");
    setAgSecMaxTitle(String(agCfg.maxTitleLength ?? 160));
    setAgSecMaxPrompt(String(agCfg.maxPromptLength ?? 3000));
    setAgSecGuardEnabled(Boolean(agCfg.enableInjectionGuard));
    setAgSecGuardAction(agCfg.injectionAction || "strip_matches");
    setAgSecPatternsText((agCfg.injectionPatterns || []).join("\n"));
  }, [agCfg]);

  return (
    <section className="swiss-grid">
      <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">
            ANTIGRAVITY BRIDGE // PROMPT SANITIZATION &amp; GUARDRAILS
          </span>
          <span className="dymo-punch">
            [{(agCfg?.enabled ?? true) ? "ACTIVE" : "BYPASSED"} ·{" "}
            {(agCfg?.injectionAction ?? "strip_matches").toUpperCase()}]
          </span>
        </div>

        <div className="p-4 sm:p-5 space-y-4 text-xs">
          <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
            CONFIGURES FREE-FORM TEXT SANITIZATION BEFORE DISPATCHING BAKE ITEMS TO THE ANTIGRAVITY
            WORKER. RANDOMIZED CONTROL-TOKEN WRAPPING AND SINGLE-QUOTED{" "}
            <code className="text-[var(--ink-primary)]">save-baked-lookbook.mjs</code> EXECUTION
            ALWAYS REMAIN ENFORCED.
          </p>

          {/* === [1] Boolean Guard Toggles === */}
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
              <div key={item.key} className="bg-[var(--bg-recessed)] p-3.5 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--ink-primary)]">{item.title}</div>
                  <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1">{item.desc}</p>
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

          {/* === [2] Guard Action Mode Selector === */}
          <div className="space-y-1.5">
            <label className="block text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              GUARD ACTION ON REGEX MATCH
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
              {(
                [
                  { id: "strip_matches", label: "STRIP MATCHES", sub: "NEUTRALIZE MATCHED PHRASE ONLY" },
                  { id: "fallback_slots", label: "FALLBACK SLOTS", sub: "USE COLOR + CATEGORY SUMMARY" },
                  { id: "reject", label: "REJECT ITEM", sub: "BLOCK FLAGGED DISPATCH" },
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

          {/* === [3] Stripped Punctuation & Length Bounds === */}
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
            NORMAL PROSE PUNCTUATION ( ) [ ] &apos; &quot; , . ; : - / + &amp; ~ # IS PRESERVED BY
            DEFAULT · LEAVE STRIPPED PUNCTUATION BLANK TO DISABLE
          </p>

          {/* === [4] Regex Patterns Editor & Save/Reset === */}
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

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={async () => {
                const parsedTitle = Number(agSecMaxTitle);
                const parsedPrompt = Number(agSecMaxPrompt);
                if (!Number.isInteger(parsedTitle) || !Number.isInteger(parsedPrompt)) {
                  onError("Max title and prompt lengths must be valid whole numbers.");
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
  );
}

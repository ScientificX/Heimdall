"use client";

import React from "react";
import type { AppConfig, InstancePolicySummary, NightlySchedulerStatus } from "@/types";

/**
 * @module components/settings/FeatureFlagsSection
 *
 * OWNS:
 *   Personal workspace `config.features.*` hardware toggle matrix, theme
 *   switch, and `nightlyPreRenderTime` scheduler status readout.
 *
 * COLLABORATORS:
 *   - Upstream: `ControlPlaneView.tsx`
 *   - Siblings: `ProfileAndSecuritySection.tsx`, `GatewayAndLocationSection.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - `embedded={true}` omits the outer chrome cap strip when wrapped inside a mobile `FoldRegion`.
 *   - Admin-disabled instance policies lock affected feature toggles unless BYOK Gemini exempts render/nightly flags.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Toggle stuck at `[ADMIN OFF]` -> `adminLockedReason` policy checks
 *   - Nightly time fails to save -> `HH:MM` regex guard in `onChange`
 */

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

export function FeatureFlagsSection({
  config,
  cityShort,
  isMultiUser,
  hasPersonalGemini,
  instancePolicy,
  nightlyScheduler,
  theme = "dark",
  onToggleTheme,
  onUpdateConfig,
  embedded = false,
}: {
  config: AppConfig;
  cityShort: string;
  isMultiUser: boolean;
  hasPersonalGemini: boolean;
  instancePolicy?: InstancePolicySummary;
  nightlyScheduler?: NightlySchedulerStatus;
  theme?: "dark" | "light";
  onToggleTheme?: () => void;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  embedded?: boolean;
}) {
  const flagDescriptions = buildFlagDescriptions(cityShort);

  const body = (
    <>
      {/* === [1] Section Intro & Surface Theme Toggle === */}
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

      {/* === [2] 2-Column Feature Flag Hardware Grid === */}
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
              adminLockedReason =
                "ADMIN DISABLED SHARED RENDERING (ADD GEMINI BYOK OR CONTACT ADMIN)";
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
                  void onUpdateConfig({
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
    </>
  );

  if (embedded) return body;

  return (
    <section className="swiss-grid">
      <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">USER.FLAGS // PERSONAL PREFERENCES</span>
          <span className="dymo-punch">[WORKSPACE CONFIG]</span>
        </div>
        {body}
      </div>
    </section>
  );
}

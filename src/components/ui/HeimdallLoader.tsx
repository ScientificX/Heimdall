"use client";

import React, { useEffect, useRef, useState } from "react";
import type { DayMode } from "@/types";
import type { ActiveTab } from "@/shared/url-router";

const DETENT_FRAMES = ["|", "/", "-", "\\"] as const;

function useDetentGlyph(active: boolean, intervalMs = 140): string {
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (!active) {
      setIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setIdx((prev) => (prev + 1) % DETENT_FRAMES.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);

  return active ? DETENT_FRAMES[idx] : "|";
}

/* ==========================================================================
   TIER 2 — NON-BLOCKING WORKSPACE SPROCKET RAIL & TOOLBAR DETENT
   ========================================================================== */

export interface HeimdallSyncRailProps {
  active: boolean;
  tone?: "cyan" | "volt" | "orange";
  className?: string;
}

export function HeimdallSyncRail({
  active,
  tone = "cyan",
  className = "",
}: HeimdallSyncRailProps) {
  if (!active) return null;
  const toneClass =
    tone === "volt"
      ? "sync-rail--volt"
      : tone === "orange"
        ? "sync-rail--orange"
        : "";
  return (
    <div
      role="progressbar"
      aria-label="Syncing telemetry"
      aria-busy="true"
      className={`sync-rail ${toneClass} ${className}`.trim()}
    />
  );
}

export interface HeimdallSyncBadgeProps {
  active: boolean;
  label?: string;
  tone?: "cyan" | "volt" | "orange";
  className?: string;
}

export function HeimdallSyncBadge({
  active,
  label = "SCORING",
  tone = "cyan",
  className = "",
}: HeimdallSyncBadgeProps) {
  const glyph = useDetentGlyph(active, 120);
  if (!active) return null;

  const toneStyle =
    tone === "volt"
      ? "bg-[var(--signal-volt)] text-[#090A0D]"
      : tone === "orange"
        ? "bg-[var(--signal-orange)] text-[#090A0D]"
        : "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)]";

  return (
    <span
      role="status"
      aria-live="polite"
      className={`px-2 py-1 text-[0.625rem] font-bold uppercase border border-[#090A0D] tabular-nums whitespace-nowrap inline-flex items-center gap-1 ${toneStyle} ${className}`.trim()}
    >
      <span>[{label} //</span>
      <span className="inline-block w-[1ch] text-center">{glyph}]</span>
    </span>
  );
}

/* ==========================================================================
   TIER 3 — LOCAL MODULE CHAMBER LOADER (SCOPED TO ONE PANEL / MODAL)
   ========================================================================== */

export interface HeimdallModuleLoaderProps {
  label: string;
  detail?: string;
  compact?: boolean;
  className?: string;
}

export function HeimdallModuleLoader({
  label,
  detail,
  compact = false,
  className = "",
}: HeimdallModuleLoaderProps) {
  const glyph = useDetentGlyph(true, 140);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`chamber-halftone border border-[var(--border-grid)] reg-mark ${
        compact ? "p-3.5 sm:p-4" : "p-5 sm:p-6"
      } text-left space-y-2 ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pr-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1 shrink-0" aria-hidden="true">
            <span className="detent-cell" />
            <span className="detent-cell" />
            <span className="detent-cell" />
            <span className="detent-cell" />
          </div>
          <span className="text-[0.6875rem] sm:text-xs font-bold uppercase tracking-[0.08em] text-[var(--ink-primary)] truncate">
            {label}
          </span>
        </div>
        <span className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)] tabular-nums shrink-0">
          [CHAMBER // {glyph}]
        </span>
      </div>
      {detail && (
        <p className="text-[0.625rem] sm:text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
          // {detail}
        </p>
      )}
    </div>
  );
}

/* ==========================================================================
   TIER 4 — INLINE BUTTON DETENT & SINGLE-FRAME DARKROOM SCANNER
   ========================================================================== */

export interface HeimdallActionBusyProps {
  label: string;
  tone?: "volt" | "orange" | "cyan";
  className?: string;
}

export function HeimdallActionBusy({
  label,
  tone: _tone = "volt",
  className = "",
}: HeimdallActionBusyProps) {
  const glyph = useDetentGlyph(true, 130);
  return (
    <span
      className={`inline-flex items-center gap-1 tabular-nums whitespace-nowrap uppercase ${className}`.trim()}
    >
      <span>[{label}</span>
      <span className="inline-block w-[1ch] text-center">{glyph}]</span>
    </span>
  );
}

export interface HeimdallFrameScannerProps {
  active: boolean;
  mode?: "render" | "bake";
  label?: string;
}

export function HeimdallFrameScanner({
  active,
  mode = "render",
  label,
}: HeimdallFrameScannerProps) {
  const glyph = useDetentGlyph(active, 130);
  if (!active) return null;

  const isBake = mode === "bake";
  const textLabel = label || (isBake ? "BAKING IN AG" : "EXPOSING 1:1");

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="absolute inset-0 z-20 pointer-events-none bg-[#090A0D]/55 border border-[#090A0D] flex flex-col justify-between overflow-hidden"
    >
      <div
        className={`scan-aperture-bar ${isBake ? "scan-aperture-bar--orange" : ""}`.trim()}
      />
      <div className="px-2 py-1.5 flex items-center justify-between gap-2 text-[0.5625rem] font-bold uppercase tracking-[0.1em] text-[#F2F4F0]">
        <span className="bg-[#090A0D] px-1.5 py-0.5 border border-[#3B414F]">
          + DARKROOM // {isBake ? "QUEUE" : "DIRECT"}
        </span>
        <span className="bg-[#090A0D] px-1.5 py-0.5 border border-[#3B414F] tabular-nums">
          SCAN [{glyph}]
        </span>
      </div>
      <div className="p-2 flex items-center justify-between gap-2">
        <span
          className={`vinyl-sticker text-[0.625rem] ${isBake ? "vinyl-sticker--orange" : ""}`.trim()}
        >
          [{textLabel} // {glyph}]
        </span>
      </div>
    </div>
  );
}

/* ==========================================================================
   TIER 1 — PERSISTENT COLD-BOOT HARDWARE CHASSIS
   ========================================================================== */

const BOOT_NAV_TABS: { id: ActiveTab; code: string; label: string }[] = [
  { id: "today", code: "01", label: "TODAY" },
  { id: "week", code: "02", label: "5-DAY" },
  { id: "laundry", code: "03", label: "LAUNDRY" },
  { id: "closet", code: "04", label: "CLOSET" },
  { id: "queues", code: "05", label: "QUEUES" },
];

const BOOT_DAY_MODES: { id: DayMode; code: string; label: string; shortLabel: string }[] = [
  { id: "office_smart", code: "01", label: "Office Smart", shortLabel: "Office" },
  { id: "zero_iron_rush", code: "02", label: "Zero-Iron", shortLabel: "No-Iron" },
  { id: "sharp_tailoring", code: "03", label: "Tailoring", shortLabel: "Tailored" },
  { id: "casual_weekend", code: "04", label: "Weekend", shortLabel: "Weekend" },
  { id: "evening_drinks", code: "05", label: "Evening & Drinks", shortLabel: "Evening" },
];

const BOOT_TYVEK_SLOTS = [
  { role: "OUTERWEAR", code: "01 // SHELL" },
  { role: "MID LAYER", code: "02 // KNIT" },
  { role: "BASE TOP", code: "03 // CORE" },
  { role: "FOOTWEAR", code: "04 // SOLE" },
];

export interface HeimdallBootChassisProps {
  variant?: "workspace" | "admin";
  activeTab?: ActiveTab;
  activeMode?: DayMode;
  theme?: "light" | "dark";
  onToggleTheme?: () => void;
  error?: string | null;
  onRetry?: () => void;
}

export function HeimdallBootChassis({
  variant = "workspace",
  activeTab = "today",
  activeMode = "office_smart",
  theme = "light",
  onToggleTheme,
  error = null,
  onRetry,
}: HeimdallBootChassisProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const startedAtRef = useRef<number | null>(null);
  const glyph = useDetentGlyph(!error, 140);

  useEffect(() => {
    if (error) return;
    startedAtRef.current = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      if (startedAtRef.current !== null) {
        setElapsedMs(Date.now() - startedAtRef.current);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [error]);

  const elapsedSec = (elapsedMs / 1000).toFixed(1).padStart(4, "0");
  const isExtended = !error && elapsedMs >= 4000;

  // Deterministic progression through visible boot phases while awaiting server telemetry
  const activeStage = error
    ? 0
    : elapsedMs < 350
      ? 2
      : elapsedMs < 850
        ? 3
        : 4;

  if (variant === "admin") {
    const adminStages = [
      { code: "01", label: "ADMIN SESSION & ROLE GATE", done: true, active: false, tag: "[OK]" },
      {
        code: "02",
        label: "TENANT LEDGER & INVITE POOL",
        done: !error && elapsedMs >= 500,
        active: !error && elapsedMs < 500,
        tag: !error && elapsedMs < 500 ? `[SYNC ${glyph}]` : "[READ]",
      },
      {
        code: "03",
        label: "IMAGE GATEWAY & HOST POLICY",
        done: false,
        active: !error && elapsedMs >= 500,
        tag: !error ? `[SYNC ${glyph}]` : "[HALT]",
      },
    ];

    return (
      <div className="min-h-[100dvh] pt-safe px-safe pb-safe bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <header className="sticky top-0 z-40 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)]">
          <div className="max-w-6xl mx-auto px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <span className="text-xs sm:text-sm font-bold uppercase tracking-[0.08em]">
                HEIMDALL // ADMIN PORTAL
              </span>
              <span className="border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2 py-0.5 text-[0.625rem] uppercase text-[var(--ink-primary)]">
                INSTANCE CONTROL
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <span className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] px-2.5 py-1 text-[0.625rem] font-semibold uppercase tabular-nums text-[var(--ink-secondary)]">
                T+{elapsedSec}S
              </span>
            </div>
          </div>

          <div className="border-t border-[var(--border-grid)] bg-[var(--bg-panel)]">
            <div className="max-w-6xl mx-auto px-3 sm:px-5">
              <div className="flex overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)] border-x border-[var(--border-grid)]">
                {[
                  { id: "users", code: "01", label: "USERS & INVITES" },
                  { id: "gateway", code: "02", label: "GATEWAY & POLICIES" },
                  { id: "observability", code: "03", label: "OBSERVABILITY & HOST" },
                ].map((t, i) => (
                  <div
                    key={t.id}
                    className={`px-4 py-2 text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap ${
                      i === 0
                        ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                        : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
                    }`}
                  >
                    [{t.code}] {t.label}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <HeimdallSyncRail
            active={!error}
            tone="cyan"
            className="absolute bottom-0 inset-x-0"
          />
        </header>

        <main className="max-w-6xl mx-auto px-3 sm:px-5 py-5">
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">SYS.BOOT // ADMIN GOVERNANCE CONSOLE</span>
                {error ? (
                  <span className="vinyl-sticker vinyl-sticker--crimson">[FAULT]</span>
                ) : (
                  <span className="dymo-punch tabular-nums">[SYNC // {glyph}]</span>
                )}
              </div>

              <div className="p-4 sm:p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-grid)] pb-3">
                  <div>
                    <p className="text-[0.625rem] uppercase tracking-[0.1em] text-[var(--ink-secondary)]">
                      // HYDRATING INSTANCE CONTROL PLANE
                    </p>
                    <h1 className="font-editorial text-2xl sm:text-3xl text-[var(--ink-primary)] mt-0.5">
                      {error ? "Admin Console Sync Interrupted" : "Loading Instance Ledger & Host Telemetry"}
                    </h1>
                  </div>
                  {!error && (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="detent-cell" />
                      <span className="detent-cell" />
                      <span className="detent-cell" />
                      <span className="detent-cell" />
                    </div>
                  )}
                </div>

                <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] bg-[var(--bg-recessed)]">
                  {adminStages.map((s) => (
                    <div
                      key={s.code}
                      className={`px-3 py-2 flex items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.06em] tabular-nums ${
                        s.active
                          ? "bg-[var(--bg-panel)] border-l-4 border-l-[var(--signal-cyan)] text-[var(--ink-primary)] font-bold"
                          : s.done
                            ? "text-[var(--ink-primary)]"
                            : "text-[var(--ink-secondary)]"
                      }`}
                    >
                      <span>
                        [{s.code}] {s.label}
                      </span>
                      <span className="font-semibold">{s.tag}</span>
                    </div>
                  ))}
                </div>

                {isExtended && (
                  <div className="border border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[var(--signal-orange)]">
                    // EXTENDED SYNC — AWAITING ADMIN STATE &amp; R2 DRIVER CHECK ({elapsedSec}S)
                  </div>
                )}

                {error && (
                  <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3.5 space-y-3">
                    <div className="text-xs font-semibold uppercase text-[var(--signal-crimson)]">
                      ERR // {error}
                    </div>
                    {onRetry && (
                      <button
                        type="button"
                        onClick={onRetry}
                        className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs font-bold"
                      >
                        RETRY SYNC -&gt;
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        </main>
      </div>
    );
  }

  const workspaceStages = [
    {
      code: "01",
      label: "SESSION & TENANT VAULT",
      done: true,
      active: false,
      status: "[OK]",
    },
    {
      code: "02",
      label: "COMMUTE WEATHER FEED",
      done: !error && activeStage > 2,
      active: !error && activeStage === 2,
      status: !error ? (activeStage === 2 ? `[SYNC ${glyph}]` : "[SYNC]") : "[WAIT]",
    },
    {
      code: "03",
      label: "WARDROBE & CUTOUT INDEX",
      done: !error && activeStage > 3,
      active: !error && activeStage === 3,
      status: !error ? (activeStage === 3 ? `[READ ${glyph}]` : activeStage > 3 ? "[READ]" : "[WAIT]") : "[WAIT]",
    },
    {
      code: "04",
      label: "OKLCH 75-LOOK ENGINE",
      done: false,
      active: !error && activeStage === 4,
      status: !error ? (activeStage === 4 ? `[RANK ${glyph}]` : "[WAIT]") : "[HALT]",
    },
  ];

  const posterNum = `0${Math.max(1, activeStage)}`;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy={!error}
      className="h-[100dvh] flex flex-col overflow-hidden md:h-auto md:min-h-screen md:block md:overflow-visible md:pb-12 bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
    >
      {/* Persistent Top Command Header (Identical Dimensions to Loaded HomePage) */}
      <header className="relative shrink-0 md:sticky md:top-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)]">
        <div className="max-w-6xl mx-auto px-2.5 sm:px-5 h-12 flex items-stretch gap-0 min-w-0">
          <div className="flex items-center gap-1.5 sm:gap-2 pr-2.5 sm:pr-3 border-r border-[var(--border-grid)] shrink-0 text-left">
            <span className="w-2 h-2 sm:w-2.5 sm:h-2.5 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
            <span className="font-display text-base sm:text-xl font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
              HEIMDALL
            </span>
            <span className="hidden 2xl:inline text-[0.625rem] text-[var(--ink-muted)] tracking-[0.08em]">
              // OS
            </span>
          </div>

          <nav className="hidden md:flex items-stretch gap-[1px] bg-[var(--border-grid)] border-r border-[var(--border-grid)] min-w-0 overflow-x-auto no-scrollbar">
            {BOOT_NAV_TABS.map((item) => {
              const active = activeTab === item.id;
              return (
                <div
                  key={item.id}
                  className={`px-2 lg:px-2.5 xl:px-3 text-[0.6875rem] uppercase tracking-[0.04em] flex items-center gap-1 whitespace-nowrap ${
                    active
                      ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                      : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
                  }`}
                >
                  <span className="hidden xl:inline opacity-65">[{item.code}]</span>
                  <span>{item.label}</span>
                </div>
              );
            })}
          </nav>

          <div className="ml-auto pl-2 flex items-center gap-1 sm:gap-1.5 shrink-0">
            <span className="h-8 px-1.5 sm:px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-muted)] inline-flex items-center tabular-nums whitespace-nowrap">
              <span>--°</span>
              <span className="hidden lg:inline">&nbsp;// ---</span>
            </span>

            <div className="inline-flex items-stretch h-8 border border-[var(--border-strong)] divide-x divide-[var(--border-grid)] bg-[var(--bg-panel)]">
              {onToggleTheme && (
                <button
                  type="button"
                  onClick={onToggleTheme}
                  aria-label="Toggle dark and light theme"
                  className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
                >
                  <span className="lg:hidden">{theme === "light" ? "[DRK]" : "[LGT]"}</span>
                  <span className="hidden lg:inline">{theme === "light" ? "[DARK]" : "[LIGHT]"}</span>
                </button>
              )}

              <span className="h-full px-1.5 sm:px-2 bg-[var(--bg-recessed)] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-muted)] inline-flex items-center whitespace-nowrap">
                [BOOT]
              </span>
            </div>
          </div>
        </div>

        <HeimdallSyncRail
          active={!error}
          tone="cyan"
          className="absolute bottom-0 inset-x-0"
        />
      </header>

      {/* Main Workspace Chassis matching HomePage */}
      <main className="flex-1 overflow-y-auto overscroll-y-contain md:flex-none md:overflow-visible w-full min-w-0 max-w-6xl mx-auto px-2.5 sm:px-5 pt-3 sm:pt-5 pb-6 space-y-3 sm:space-y-4">
        {/* Occasion Control Matrix Placeholder */}
        <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] min-w-0 max-w-full">
          <div className="flex flex-col xl:flex-row xl:items-stretch justify-between divide-y xl:divide-y-0 xl:divide-x divide-[var(--border-grid)] min-w-0">
            <div className="min-w-0 flex-1 flex items-stretch overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)]">
              {BOOT_DAY_MODES.map((m) => {
                const active = activeMode === m.id;
                return (
                  <div
                    key={m.id}
                    aria-selected={active}
                    className="tab-secondary px-2.5 xl:px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.04em] shrink-0 whitespace-nowrap"
                  >
                    <span className="lg:hidden">[{m.code}] {m.shortLabel}</span>
                    <span className="hidden lg:inline">[{m.code}] {m.label}</span>
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between sm:justify-end gap-1.5 p-1.5 bg-[var(--bg-recessed)] shrink-0">
              <span
                className={`px-2 py-1 text-[0.625rem] font-bold uppercase border border-[#090A0D] tabular-nums whitespace-nowrap ${
                  error
                    ? "bg-[var(--signal-crimson)] text-[#F2F4F0]"
                    : "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)]"
                }`}
              >
                {error ? "[SYNC FAULT]" : `[STAGE 0${Math.max(1, activeStage)}/04 ${glyph}]`}
              </span>
              <span className="px-2.5 py-1 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[0.625rem] font-semibold uppercase tabular-nums text-[var(--ink-secondary)]">
                T+{elapsedSec}S
              </span>
            </div>
          </div>
        </div>

        {/* Hero Structural Lookbook Chassis */}
        <section className="relative mt-3 min-w-0">
          {error ? (
            <span className="vinyl-sticker vinyl-sticker--seam vinyl-sticker--crimson">
              [FAULT] // TELEMETRY HALTED
            </span>
          ) : (
            <span className="vinyl-sticker vinyl-sticker--seam">
              BOOT SEQ // STAGE 0{Math.max(1, activeStage)}/04
            </span>
          )}

          <div className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
            {/* Left Ticket-Stub Spine */}
            <aside className="ticket-spine hidden md:flex" aria-hidden="true">
              <span>HEIMDALL // BOOT SEQ</span>
              <span>T+{elapsedSec}S · {error ? "FAULT" : "SYNCING"}</span>
            </aside>

            <div className="min-w-0 bg-[var(--bg-panel)] flex flex-col">
              {/* Layer 2 Chrome Rail + Dymo Knockouts */}
              <div className="chrome-cap-strip pr-40 sm:pr-52">
                <span className="dymo-punch truncate">SYS.BOOT // HEIMDALL // WARDROBE ENGINE</span>
              </div>

            {/* 2-Column Structural Split matching OutfitCard */}
            <div className="flex flex-col md:flex-row min-w-0 flex-1">
              {/* Left Contact-Sheet Darkroom Well & Live Boot Ledger */}
              <div className="relative md:w-[20rem] lg:w-[22.5rem] xl:w-[24.375rem] shrink-0 bg-[#090A0D] border-b md:border-b-0 md:border-r border-[var(--border-grid)] flex flex-col">
                <div className="contact-frame border-0 flex-1 flex flex-col justify-between">
                  <div className="contact-frame__rebate">
                    <span>FRM 00A // {error ? "SIGNAL INTERRUPTED" : "SYNCING DECK"}</span>
                    <span className="tabular-nums">T+{elapsedSec}S</span>
                  </div>

                  <div className="relative flex-1 min-h-[260px] md:min-h-[420px] w-full overflow-hidden bg-[#090A0D] p-4 sm:p-5 flex flex-col justify-between reg-mark">
                    <div
                      className="chamber-halftone--dark absolute inset-3 pointer-events-none"
                      aria-hidden="true"
                    />
                    {!error && <div className="scan-aperture-bar" aria-hidden="true" />}

                    <span
                      className="poster-numeral"
                      style={{ color: "rgba(242, 244, 240, 0.09)" }}
                      aria-hidden="true"
                    >
                      {posterNum}
                    </span>

                    <div className="relative z-10 space-y-1 pr-6">
                      <div className="text-[0.625rem] font-semibold uppercase tracking-[0.12em] text-[#8E96A4]">
                        // MOUNTING PRINTED WORKSPACE CHASSIS
                      </div>
                      <h1 className="font-editorial text-2xl sm:text-3xl text-[#F2F4F0] leading-tight">
                        {error
                          ? "Wardrobe Telemetry Sync Interrupted"
                          : "Synchronizing Wardrobe & Commute Scoring"}
                      </h1>
                    </div>

                    {/* Live 4-Stage Boot Ledger */}
                    <div className="relative z-10 space-y-2 mt-4">
                      <div className="border border-[#2A303C] divide-y divide-[#232730] bg-[#101217]/95">
                        {workspaceStages.map((s) => (
                          <div
                            key={s.code}
                            className={`px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.625rem] sm:text-[0.6875rem] uppercase tracking-[0.06em] tabular-nums ${
                              s.active
                                ? "bg-[#161A22] border-l-2 border-l-[#C8FF00] text-[#F2F4F0] font-bold"
                                : s.done
                                  ? "text-[#C8FF00]"
                                  : "text-[#8E96A4]"
                            }`}
                          >
                            <span className="truncate">
                              [{s.code}] {s.label}
                            </span>
                            <span className="shrink-0 font-semibold">{s.status}</span>
                          </div>
                        ))}
                      </div>

                      {isExtended && (
                        <div className="border border-[#FF4D00] bg-[#1A0E09] px-2.5 py-1.5 text-[0.625rem] font-semibold uppercase tracking-[0.06em] text-[#FF4D00] tabular-nums">
                          // EXTENDED SYNC — AWAITING UPSTREAM WEATHER OR BRIDGE ({elapsedSec}S)
                        </div>
                      )}

                      {error && (
                        <div className="border border-[#FF1F4B] bg-[#1D090E] p-3 space-y-2.5">
                          <div className="text-[0.6875rem] font-semibold uppercase text-[#FF1F4B] break-words">
                            ERR // {error}
                          </div>
                          {onRetry && (
                            <button
                              type="button"
                              onClick={onRetry}
                              className="action-cell action-cell--volt px-3.5 py-1.5 text-[0.6875rem] font-bold"
                            >
                              RETRY SYNC -&gt;
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Right Unbleached Tyvek 4-Slot Garment Dossier Skeleton */}
              <div className="flex-1 p-4 sm:p-5 lg:p-6 flex flex-col justify-between gap-4 min-w-0 relative overflow-hidden reg-mark bg-[var(--bg-panel)]">
                <div className="space-y-3 min-w-0">
                  <div className="flex items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    <span>// PRIMARY SILHOUETTE SPECIMEN INDEX</span>
                    <span className="tabular-nums">LOCK TARGET: 75 LOOKS</span>
                  </div>

                  <div className="stock-tyvek border border-[#090A0D] p-3 sm:p-4 space-y-1">
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-dashed border-[#AFB4AC] text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[#090A0D]">
                      <span>GARMENT CUTOUT DOSSIER</span>
                      <span className="tabular-nums">4 SLOTS INDEXING</span>
                    </div>

                    <div>
                      {BOOT_TYVEK_SLOTS.map((slot) => (
                        <div
                          key={slot.role}
                          className="garment-row tyvek-boot-row"
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <div className="cutout-thumb text-[0.6875rem] font-mono text-[#7B8290]">
                              +
                            </div>
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[#090A0D]">
                                {slot.role}
                              </div>
                              <div className="h-2.5 w-3/4 bg-[#D8D5CC] border border-[#C6C9C2]" />
                              <div className="h-2 w-1/2 bg-[#E0DDD4]" />
                            </div>
                          </div>
                          <span className="text-[0.625rem] font-semibold uppercase tracking-[0.06em] text-[#4A505C] tabular-nums shrink-0">
                            {slot.code}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="border-t border-[var(--border-grid)] pt-3 flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  <span>// LAYOUT GEOMETRY LOCKED BEFORE DATA HANDOFF</span>
                  <span className="tabular-nums">TRANSITION: 0MS SNAP</span>
                </div>
              </div>
            </div>
          </div>
          </div>
        </section>
      </main>

      {/* Mobile PWA 5-Cell Bottom Matrix */}
      <nav
        aria-hidden="true"
        className="md:hidden shrink-0 z-40 border-t border-[var(--border-grid)] bg-[var(--border-grid)] pb-safe-nav grid grid-cols-5 gap-[1px]"
      >
        {BOOT_NAV_TABS.map((item) => {
          const active = activeTab === item.id;
          return (
            <div
              key={item.id}
              className={`min-h-[44px] py-1 flex flex-col items-center justify-center gap-0.5 text-[0.5625rem] uppercase tracking-[0.06em] ${
                active
                  ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                  : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
              }`}
            >
              <span className="opacity-70">[{item.code}]</span>
              <span className="whitespace-nowrap">{item.label}</span>
            </div>
          );
        })}
      </nav>
    </div>
  );
}

/* ==========================================================================
   BOTTOM-RIGHT THERMAL DISPATCH COMPLETION DOCK
   ========================================================================== */

export type CompletionTone = "done" | "queued" | "warn" | "fault";

export interface CompletionTicket {
  id: string;
  tone: CompletionTone;
  category?: string;
  message: string;
  detail?: string;
  durationMs?: number;
  ttlMs?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

const TONE_META: Record<
  CompletionTone,
  {
    stamp: string;
    stickerClass: string;
    railClass: string;
    barClass: string;
    defaultTtlMs: number;
  }
> = {
  done: {
    stamp: "[DONE]",
    stickerClass: "",
    railClass: "bg-[var(--signal-volt)]",
    barClass: "bg-[var(--signal-volt)]",
    defaultTtlMs: 3800,
  },
  queued: {
    stamp: "[QUEUED]",
    stickerClass: "vinyl-sticker--cyan",
    railClass: "bg-[var(--signal-cyan)]",
    barClass: "bg-[var(--signal-cyan)]",
    defaultTtlMs: 4500,
  },
  warn: {
    stamp: "[WARN]",
    stickerClass: "vinyl-sticker--orange",
    railClass: "bg-[var(--signal-orange)]",
    barClass: "bg-[var(--signal-orange)]",
    defaultTtlMs: 5500,
  },
  fault: {
    stamp: "[FAULT]",
    stickerClass: "vinyl-sticker--crimson",
    railClass: "bg-[var(--signal-crimson)]",
    barClass: "bg-[var(--signal-crimson)]",
    defaultTtlMs: 7000,
  },
};

function CompletionTicketCard({
  ticket,
  onDismiss,
}: {
  ticket: CompletionTicket;
  onDismiss: (id: string) => void;
}) {
  const meta = TONE_META[ticket.tone];
  const hasActions = Boolean(ticket.actionLabel && ticket.onAction);
  const ttlMs =
    ticket.ttlMs ?? (hasActions ? Math.max(meta.defaultTtlMs, 6000) : meta.defaultTtlMs);
  const [hovered, setHovered] = useState(false);

  // Fallback dismissal timer when OS reduced-motion disables the stepped TTL bar animation
  useEffect(() => {
    if (hovered || typeof window === "undefined") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) return;
    const timer = window.setTimeout(() => onDismiss(ticket.id), ttlMs);
    return () => window.clearTimeout(timer);
  }, [hovered, onDismiss, ticket.id, ttlMs]);

  const elapsedLabel =
    typeof ticket.durationMs === "number" && Number.isFinite(ticket.durationMs)
      ? `T+${(ticket.durationMs / 1000).toFixed(1)}S`
      : null;

  return (
    <div
      role={ticket.tone === "fault" ? "alert" : "status"}
      aria-live={ticket.tone === "fault" ? "assertive" : "polite"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="pointer-events-auto completion-ticket flex items-stretch"
    >
      {/* Left 4px Material Tone Rail */}
      <div
        aria-hidden="true"
        className={`w-1.5 shrink-0 border-r border-[#090A0D] ${meta.railClass}`}
      />

      {/* Seam-Breaking Die-Cut Stamp */}
      <span className={`vinyl-sticker vinyl-sticker--seam text-[0.625rem] ${meta.stickerClass}`.trim()}>
        {meta.stamp}
      </span>

      <div className="min-w-0 flex-1 flex flex-col">
        {/* Top Metadata Strip */}
        <div className="bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] px-2.5 py-1 pr-20 flex items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
          <span className="font-bold text-[var(--ink-primary)] truncate">
            [{ticket.category || "SYS"}]
          </span>
          {elapsedLabel && (
            <span className="tabular-nums shrink-0">{elapsedLabel}</span>
          )}
        </div>

        {/* Flush-Left Body + Non-Overlapping Dismiss Cell */}
        <div className="px-3 py-2.5 flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-primary)] leading-snug break-words">
              {ticket.message}
            </div>
            {ticket.detail && (
              <div className="text-[0.625rem] uppercase tracking-[0.04em] text-[var(--ink-secondary)] break-words">
                // {ticket.detail}
              </div>
            )}

            {(ticket.actionLabel || ticket.secondaryLabel) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {ticket.actionLabel && ticket.onAction && (
                  <button
                    type="button"
                    onClick={() => {
                      const fn = ticket.onAction;
                      onDismiss(ticket.id);
                      fn?.();
                    }}
                    className="vinyl-sticker px-2 py-0.5 text-[0.625rem] font-bold uppercase shrink-0"
                  >
                    {ticket.actionLabel}
                  </button>
                )}
                {ticket.secondaryLabel && ticket.onSecondary && (
                  <button
                    type="button"
                    onClick={() => {
                      const fn = ticket.onSecondary;
                      onDismiss(ticket.id);
                      fn?.();
                    }}
                    className="action-cell px-2 py-0.5 text-[0.625rem] uppercase shrink-0"
                  >
                    {ticket.secondaryLabel}
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => onDismiss(ticket.id)}
            aria-label="Dismiss notification"
            title="Dismiss"
            className="shrink-0 px-1.5 py-0.5 border border-[var(--border-grid)] text-[0.625rem] font-bold uppercase text-[var(--ink-secondary)] hover:bg-[#090A0D] hover:text-[#F2F4F0] hover:border-[#090A0D]"
          >
            [X]
          </button>
        </div>

        {/* Bottom Stepped Mechanical TTL Countdown Strip */}
        <div className="border-t border-[#090A0D] bg-[var(--bg-recessed)] overflow-hidden">
          <div
            onAnimationEnd={() => onDismiss(ticket.id)}
            style={{ animationDuration: `${ttlMs}ms` }}
            className={`completion-ticket__ttl ${meta.barClass}`}
          />
        </div>
      </div>
    </div>
  );
}

export interface HeimdallCompletionDockProps {
  tickets: CompletionTicket[];
  onDismiss: (id: string) => void;
  bottomOffsetClass?: string;
}

export function HeimdallCompletionDock({
  tickets,
  onDismiss,
  bottomOffsetClass = "mobile-dock-offset",
}: HeimdallCompletionDockProps) {
  if (tickets.length === 0) return null;
  const visible = tickets.slice(-3);

  return (
    <div
      aria-label="Task completions and status dispatches"
      className={`fixed ${bottomOffsetClass} right-2 sm:right-5 z-50 flex flex-col gap-3.5 w-[min(360px,calc(100vw-1rem))] pointer-events-none`}
    >
      {visible.map((ticket) => (
        <CompletionTicketCard
          key={ticket.id}
          ticket={ticket}
          onDismiss={onDismiss}
        />
      ))}
    </div>
  );
}

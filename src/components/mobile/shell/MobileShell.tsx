"use client";

import React, { useEffect, useRef, type ReactNode } from "react";
import { HeimdallSyncRail } from "@/components/ui/HeimdallLoader";
import { MOBILE_DAILY_TABS, isMobilePrimaryNavTab } from "@/shared/mobile-stage";
import type { ActiveTab } from "@/shared/url-router";
import type { DailyForecastSummary } from "@/types";

/**
 * @module components/mobile/shell/MobileShell
 *
 * OWNS:
 *   The `<768px` Field Edition outer chrome: 44px top command bar, scrollable or
 *   viewport-locked `<main>`, and 4-cell daily bottom nav (`TODAY`, `PLAN`, `CARE`, `CLOSET`).
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx`
 *   - Siblings: `MobileSystemSheet.tsx`, `HeimdallSyncRail`, `@/shared/mobile-stage`
 *
 * INVARIANTS & TRAPS:
 *   - `lockTodayViewport=true` locks `<main>` to `overflow-hidden` so mobile Today fits inside `100dvh` (`scrollHeight <= clientHeight + 1`).
 *   - Preserves `data-mobile-occasion-trigger`, `data-mobile-weather-trigger`, `data-mobile-sys-trigger`, `data-mobile-sys-breadcrumb`, `nav[aria-label="Primary"]`, and `aria-current="page"` for `scripts/verify/mobile-layout.mjs`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Header controls clip at 320px -> top `<header>` row in `MobileShell()`
 *   - Today scrolls vertically instead of locking -> `lockTodayViewport` `<main>` classes
 *   - Active nav tab or Care badge mismatch -> `MOBILE_DAILY_TABS` map
 */

export interface MobileShellProps {
  tab: ActiveTab;
  modeShortLabel: string;
  todayWeather: DailyForecastSummary | null;
  hasActiveStageFilters: boolean;
  hasWeatherOverride: boolean;
  careActiveCount: number;
  garmentsCount: number;
  sysAttention: boolean;
  sysMenuOpen: boolean;
  syncActive: boolean;
  syncTone: "volt" | "cyan";
  lockTodayViewport?: boolean;
  onResetBrand: () => void;
  onSelectTab: (tab: ActiveTab) => void;
  onOpenOccasionSheet: () => void;
  onOpenWeatherSheet: () => void;
  onOpenSysSheet: () => void;
  children: ReactNode;
}

export function MobileShell({
  tab,
  modeShortLabel,
  todayWeather,
  hasActiveStageFilters,
  hasWeatherOverride,
  careActiveCount,
  garmentsCount,
  sysAttention,
  sysMenuOpen,
  syncActive,
  syncTone,
  lockTodayViewport = tab === "today",
  onResetBrand,
  onSelectTab,
  onOpenOccasionSheet,
  onOpenWeatherSheet,
  onOpenSysSheet,
  children,
}: MobileShellProps) {
  const mainRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [tab]);

  const isSysDestination = !isMobilePrimaryNavTab(tab);

  return (
    <div
      id="heimdall-app-shell"
      className="h-[100dvh] flex flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
    >
      {/* === [1] 44px Top Command Bar: Brand | Context Trigger | SYS === */}
      <header className="relative shrink-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)] pt-safe">
        <div className="mobile-gutter h-11 flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={onResetBrand}
            className="tap h-full flex items-center gap-1 min-[360px]:gap-1.5 pr-1.5 min-[360px]:pr-2 border-r border-[var(--border-grid)] shrink-0 text-left"
          >
            <span className="w-2 h-2 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
            <span className="font-display text-sm min-[360px]:text-base font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
              HEIMDALL
            </span>
          </button>

          <div className="flex-1 min-w-0 flex items-center justify-end gap-1">
            {tab === "today" ? (
              <>
                <button
                  type="button"
                  data-mobile-occasion-trigger=""
                  aria-haspopup="dialog"
                  onClick={onOpenOccasionSheet}
                  className="tap-dense h-9 px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.04em] inline-flex items-center gap-1 whitespace-nowrap min-w-0"
                >
                  <span className="truncate">{modeShortLabel}</span>
                  {hasActiveStageFilters && (
                    <span
                      aria-hidden="true"
                      className="w-1.5 h-1.5 bg-[var(--signal-orange)] shrink-0"
                    />
                  )}
                  <span aria-hidden="true">▾</span>
                </button>

                {todayWeather && (
                  <button
                    type="button"
                    data-mobile-weather-trigger=""
                    aria-haspopup="dialog"
                    aria-label="Open commute weather and thermal controls"
                    onClick={onOpenWeatherSheet}
                    className={`tap-dense h-9 px-1.5 min-[360px]:px-2 border text-[0.6875rem] font-bold uppercase tracking-[0.04em] inline-flex items-center gap-1 whitespace-nowrap shrink-0 tabular-nums ${
                      todayWeather.commuteRainRisk
                        ? "bg-[var(--signal-cyan-tint)] border-[var(--signal-cyan)] text-[var(--signal-cyan)]"
                        : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)]"
                    }`}
                  >
                    <span>
                      {Math.round(todayWeather.effectiveTempC)}°
                      <span className="min-[360px]:hidden">
                        {todayWeather.commuteRainRisk ? " R" : " D"}
                      </span>
                      <span className="hidden min-[360px]:inline">
                        {todayWeather.commuteRainRisk ? " RAIN" : " DRY"}
                      </span>
                    </span>
                    {hasWeatherOverride && (
                      <span
                        aria-hidden="true"
                        className="w-1.5 h-1.5 bg-[var(--signal-orange)] shrink-0"
                      />
                    )}
                  </button>
                )}
              </>
            ) : isSysDestination ? (
              <>
                <button
                  type="button"
                  data-mobile-sys-back=""
                  onClick={() => onSelectTab("today")}
                  className="tap-dense h-9 px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.04em] whitespace-nowrap"
                >
                  &lt;- TODAY
                </button>
                <span
                  data-mobile-sys-breadcrumb=""
                  className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center whitespace-nowrap truncate min-w-0"
                >
                  <span className="hidden min-[360px]:inline">SYS //&nbsp;</span>
                  <span>{tab === "queues" ? "QUEUES" : "CFG"}</span>
                </span>
              </>
            ) : (
              <span className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[var(--ink-secondary)] text-[0.6875rem] font-semibold uppercase tracking-[0.05em] inline-flex items-center whitespace-nowrap tabular-nums">
                {tab === "week"
                  ? "5-DAY"
                  : tab === "laundry"
                    ? `${careActiveCount} CARE`
                    : `${garmentsCount} PCS`}
              </span>
            )}
          </div>

          <button
            type="button"
            data-mobile-sys-trigger=""
            aria-haspopup="dialog"
            aria-expanded={sysMenuOpen}
            aria-label="Open mobile system menu"
            onClick={onOpenSysSheet}
            className={`tap h-9 px-2 min-[360px]:px-2.5 border border-[var(--border-strong)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center gap-1 min-[360px]:gap-1.5 whitespace-nowrap shrink-0 ${
              isSysDestination || sysMenuOpen
                ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                : "bg-[var(--bg-panel)] text-[var(--ink-primary)]"
            }`}
          >
            <span>SYS</span>
            <span aria-hidden="true" className="text-sm leading-none">
              ≡
            </span>
            {sysAttention && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 bg-[var(--signal-orange)] shrink-0"
              />
            )}
          </button>
        </div>

        <HeimdallSyncRail
          active={syncActive}
          tone={syncTone}
          className="absolute bottom-0 inset-x-0"
        />
      </header>

      {/* === [2] Main Workspace Viewport (Locked on Today, Scrollable Elsewhere) === */}
      <main
        ref={mainRef}
        className={
          lockTodayViewport
            ? "flex-1 min-h-0 overflow-hidden flex flex-col w-full min-w-0 mobile-gutter py-1.5"
            : "flex-1 min-h-0 overflow-y-auto overscroll-y-contain w-full min-w-0 mobile-gutter py-2.5 space-y-2.5"
        }
      >
        {children}
      </main>

      {/* === [3] 4-Cell Daily Bottom Navigation Bar === */}
      <nav
        aria-label="Primary"
        className="shrink-0 z-40 border-t border-[var(--border-grid)] bg-[var(--border-grid)] pb-safe-nav grid grid-cols-4 gap-[1px]"
      >
        {MOBILE_DAILY_TABS.map((item) => {
          const active = tab === item.id;
          const badge = item.id === "laundry" ? careActiveCount : 0;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectTab(item.id)}
              className={`relative min-h-[48px] py-1 flex flex-col items-center justify-center gap-0.5 text-[0.6875rem] leading-none uppercase tracking-[0.06em] ${
                active
                  ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                  : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
              }`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute top-0 inset-x-0 h-[2px] bg-[#090A0D]"
                />
              )}
              <span className="opacity-70">[{item.code}]</span>
              <span className="whitespace-nowrap">{item.label}</span>
              {badge > 0 && (
                <span
                  className={`absolute top-1 right-1 px-1 text-[0.625rem] font-bold leading-tight tabular-nums ${
                    active
                      ? "bg-[#090A0D] text-[#C8FF00]"
                      : "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                  }`}
                >
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </div>
  );
}

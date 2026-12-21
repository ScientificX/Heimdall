"use client";

import React from "react";
import { MobileStageBootSkeleton } from "@/components/mobile/MobileStageBootSkeleton";
import { TodayBootSkeleton } from "@/components/today/TodayBootSkeleton";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useMobileViewport } from "@/hooks/useMobileViewport";
import { MOBILE_DAILY_TABS, isMobilePrimaryNavTab } from "@/shared/mobile-stage";
import type { ActiveTab, AtelierRouteState, TodayViewMode } from "@/shared/url-router";
import type { DayMode } from "@/types";

const DAY_MODES: { id: DayMode; code: string; label: string; shortLabel: string }[] = [
  { id: "office_smart", code: "01", label: "Office Smart", shortLabel: "Office" },
  { id: "zero_iron_rush", code: "02", label: "Zero-Iron", shortLabel: "No-Iron" },
  { id: "sharp_tailoring", code: "03", label: "Tailoring", shortLabel: "Tailored" },
  { id: "casual_weekend", code: "04", label: "Weekend", shortLabel: "Weekend" },
  { id: "evening_drinks", code: "05", label: "Evening & Drinks", shortLabel: "Evening" },
];

const DESKTOP_NAV_TABS: { id: ActiveTab; code: string; label: string }[] = [
  { id: "today", code: "01", label: "TODAY" },
  { id: "week", code: "02", label: "5-DAY" },
  { id: "laundry", code: "03", label: "LAUNDRY" },
  { id: "closet", code: "04", label: "CLOSET" },
  { id: "queues", code: "05", label: "QUEUES" },
];

const TAB_LOADER_LABEL: Record<ActiveTab, string> = {
  today: "TODAY",
  week: "5-DAY PLAN",
  laundry: "LAUNDRY HUB",
  closet: "DIGITAL CLOSET",
  queues: "QUEUES",
  config: "SETTINGS",
};

export interface WorkspaceBootFrameProps {
  route: AtelierRouteState;
  navigate: (
    patch: Partial<AtelierRouteState>,
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  error?: string | null;
  onRetry?: () => void;
  /** True once the route was parsed from the URL (after hydration). */
  routeReady?: boolean;
}

/**
 * HD-041 / HD-047 — SSR & initial-paint workspace frame.
 *
 * Paints live chrome and an in-frame `[data-today-boot-skeleton]` before any
 * `/api/state` response resolves. On `<768px` (via CSS on initial SSR paint and
 * `useMobileViewport()` post-hydration), renders the HD-047 Field Edition
 * 44px single-row command bar, zero-scroll Today stage skeleton, and 4-cell
 * daily bottom matrix (`TODAY`, `PLAN`, `CARE`, `CLOSET`). Desktop (`>=768px`)
 * renders the full 5-tab Atelier chrome unchanged.
 */
export function WorkspaceBootFrame({
  route,
  navigate,
  theme,
  onToggleTheme,
  error = null,
  onRetry,
  routeReady = false,
}: WorkspaceBootFrameProps) {
  const isMobile = useMobileViewport();
  const { tab, mode, view: todayView } = route;
  const modeMeta = DAY_MODES.find((m) => m.id === mode) || DAY_MODES[0];
  const isSysTab = !isMobilePrimaryNavTab(tab);

  const logoTabDefault = (): TodayViewMode => "top5";

  const resetToToday = () =>
    navigate(
      {
        tab: "today",
        mode: "office_smart",
        view: logoTabDefault(),
        archivedOpen: false,
        locked: [],
        vibe: "all",
        outfit: null,
        look: 1,
        compare: false,
      },
      { scrollTop: true }
    );

  if (isMobile) {
    return (
      <div
        id="heimdall-app-shell"
        className="h-[100dvh] flex flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
      >
        <header className="relative shrink-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)] pt-safe">
          <div className="mobile-gutter h-11 flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={resetToToday}
              className="tap h-full flex items-center gap-1.5 pr-2 border-r border-[var(--border-grid)] shrink-0 text-left"
            >
              <span className="w-2 h-2 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
              <span className="font-display text-base font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
                HEIMDALL
              </span>
            </button>

            <div className="flex-1 min-w-0 flex items-center justify-end gap-1">
              {tab === "today" ? (
                <>
                  <span
                    data-mobile-occasion-trigger=""
                    className="h-9 px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.04em] inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <span>{modeMeta.shortLabel}</span>
                    <span aria-hidden="true">▾</span>
                  </span>
                  <span
                    data-mobile-weather-trigger=""
                    className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] inline-flex items-center whitespace-nowrap"
                  >
                    --°
                  </span>
                </>
              ) : isSysTab ? (
                <span
                  data-mobile-sys-breadcrumb=""
                  className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-recessed)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center whitespace-nowrap"
                >
                  SYS // {tab === "queues" ? "QUEUES" : "CFG"}
                </span>
              ) : (
                <span className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-semibold uppercase tracking-[0.05em] inline-flex items-center whitespace-nowrap">
                  {TAB_LOADER_LABEL[tab]}
                </span>
              )}
            </div>

            <span
              aria-hidden="true"
              data-mobile-sys-trigger=""
              className="h-9 px-2.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <span>SYS</span>
              <span className="text-sm leading-none">≡</span>
            </span>
          </div>
        </header>

        <main
          className={
            tab === "today"
              ? "flex-1 min-h-0 overflow-hidden flex flex-col w-full min-w-0 mobile-gutter py-1.5"
              : "flex-1 min-h-0 overflow-y-auto overscroll-y-contain w-full min-w-0 mobile-gutter py-2.5 space-y-2.5"
          }
        >
          {tab === "today" ? (
            <MobileStageBootSkeleton
              mode={mode}
              modeLabel={modeMeta.label}
              phase="head"
              error={routeReady ? error : null}
              onRetry={onRetry}
            />
          ) : (
            <HeimdallModuleLoader
              label={`LOADING ${TAB_LOADER_LABEL[tab]}`}
              detail="WORKSPACE CHROME READY // DATA SLICE IN FLIGHT"
              compact
            />
          )}
        </main>

        <nav
          aria-label="Primary"
          className="shrink-0 z-40 border-t border-[var(--border-grid)] bg-[var(--border-grid)] pb-safe-nav grid grid-cols-4 gap-[1px]"
        >
          {MOBILE_DAILY_TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
                className={`relative min-h-[48px] py-1 flex flex-col items-center justify-center gap-0.5 text-[0.6875rem] leading-none uppercase tracking-[0.06em] ${
                  active
                    ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                    : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
                }`}
              >
                <span className="opacity-70">[{item.code}]</span>
                <span className="whitespace-nowrap">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    );
  }

  return (
    <div
      id="heimdall-app-shell"
      className="h-[100dvh] flex flex-col overflow-hidden md:h-auto md:min-h-screen md:block md:overflow-visible md:pb-12 bg-[var(--bg-canvas)] text-[var(--ink-primary)]"
    >
      <header className="relative shrink-0 md:sticky md:top-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)] pt-safe">
        <div className="max-w-6xl mx-auto mobile-gutter px-2.5 sm:px-5 h-11 md:h-12 flex items-center md:items-stretch gap-1.5 md:gap-0 min-w-0">
          <button
            type="button"
            onClick={resetToToday}
            className="flex items-center gap-1.5 sm:gap-2 pr-2 sm:pr-3 border-r border-[var(--border-grid)] shrink-0 text-left hover:bg-[var(--bg-panel)]"
          >
            <span className="w-2 h-2 sm:w-2.5 sm:h-2.5 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
            <span className="font-display text-base sm:text-xl font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
              HEIMDALL
            </span>
            <span className="hidden 2xl:inline text-[0.625rem] text-[var(--ink-muted)] tracking-[0.08em]">
              // OS
            </span>
          </button>

          <nav className="hidden md:flex items-stretch gap-[1px] bg-[var(--border-grid)] border-r border-[var(--border-grid)] min-w-0 overflow-x-auto no-scrollbar">
            {DESKTOP_NAV_TABS.map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
                  className={`px-2 lg:px-2.5 xl:px-3 text-[0.6875rem] uppercase tracking-[0.04em] flex items-center gap-1 whitespace-nowrap focus:outline-none ${
                    active
                      ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                      : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold hover:bg-[var(--bg-recessed)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  <span className="hidden xl:inline opacity-65">[{item.code}]</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="ml-auto pl-2 hidden md:flex items-center gap-1.5 shrink-0">
            {tab === "today" && (
              <span
                title="Commute weather will load with the Today preview"
                className="h-8 px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-muted)] inline-flex items-center tabular-nums whitespace-nowrap"
              >
                <span>--°</span>
                <span className="hidden lg:inline">&nbsp;// ---</span>
              </span>
            )}

            <div className="inline-flex items-stretch h-8 border border-[var(--border-strong)] divide-x divide-[var(--border-grid)] bg-[var(--bg-panel)]">
              <button
                type="button"
                onClick={onToggleTheme}
                aria-label="Toggle dark and light theme"
                title={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
                className="h-full px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
              >
                <span className="lg:hidden">{theme === "light" ? "[DRK]" : "[LGT]"}</span>
                <span className="hidden lg:inline">{theme === "light" ? "[DARK]" : "[LIGHT]"}</span>
              </button>
              <span className="h-full px-2 bg-[var(--bg-recessed)] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-muted)] inline-flex items-center whitespace-nowrap">
                [BOOT]
              </span>
            </div>
          </div>

          {/* Pre-hydration CSS fallback below md matches HD-047 compact command bar */}
          <div className="ml-auto flex md:hidden items-center gap-1">
            {tab === "today" && (
              <>
                <span
                  data-mobile-occasion-trigger=""
                  className="h-9 px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-bold uppercase tracking-[0.04em] inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <span>{modeMeta.shortLabel}</span>
                  <span>▾</span>
                </span>
                <span className="h-9 px-2 border border-[var(--border-grid)] bg-[var(--bg-panel)] text-[0.6875rem] font-semibold uppercase tracking-[0.04em] inline-flex items-center whitespace-nowrap text-[var(--ink-muted)]">
                  --°
                </span>
              </>
            )}
            <span
              aria-hidden="true"
              data-mobile-sys-trigger=""
              className="h-9 px-2.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--ink-muted)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <span>SYS</span>
              <span className="text-sm leading-none">≡</span>
            </span>
          </div>
        </div>
      </header>

      <main className="flex-1 min-h-0 flex flex-col overflow-hidden md:flex-none md:block md:overflow-visible w-full min-w-0 max-w-6xl mx-auto mobile-gutter px-2.5 sm:px-5 pt-1.5 md:pt-5 pb-1.5 md:pb-6 md:space-y-4">
        {tab === "today" ? (
          <>
            <div className="hidden md:block border border-[var(--border-grid)] bg-[var(--bg-panel)] min-w-0 max-w-full">
              <div className="flex flex-col xl:flex-row xl:items-stretch justify-between divide-y xl:divide-y-0 xl:divide-x divide-[var(--border-grid)] min-w-0">
                <section
                  role="tablist"
                  aria-label="Day occasion modes"
                  className="min-w-0 flex-1 flex overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)]"
                >
                  {DAY_MODES.map((m) => {
                    const active = mode === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="tab"
                        data-mode-tab={m.id}
                        aria-selected={active}
                        onClick={() =>
                          navigate({ mode: m.id, vibe: "all", outfit: null, look: 1 })
                        }
                        className="tab-secondary px-2.5 xl:px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap flex items-center justify-center text-center shrink-0"
                      >
                        <span className="lg:hidden">[{m.code}] {m.shortLabel}</span>
                        <span className="hidden lg:inline">[{m.code}] {m.label}</span>
                      </button>
                    );
                  })}
                </section>

                <div className="flex flex-wrap items-center justify-end gap-1.5 p-1.5 bg-[var(--bg-recessed)] min-w-0 shrink-0">
                  <div
                    className="inline-flex border border-[var(--border-strong)] bg-[var(--bg-panel)]"
                    role="tablist"
                    aria-label="Today layout view"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={todayView === "top5"}
                      onClick={() => navigate({ view: "top5" })}
                      className="tab-secondary px-2.5 py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap"
                    >
                      TOP 5
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={todayView === "deck"}
                      onClick={() =>
                        navigate({ view: "deck", outfit: null, look: 1 }, { scrollTop: true })
                      }
                      className="tab-secondary px-2.5 py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] border-l border-[var(--border-strong)] whitespace-nowrap"
                    >
                      CYCLE
                    </button>
                  </div>
                  <span className="tap-dense px-2.5 py-1 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap text-[var(--ink-muted)]">
                    ARCHIVED [--]
                  </span>
                </div>
              </div>
            </div>

            <div className="md:hidden flex-1 min-h-0 flex flex-col">
              <MobileStageBootSkeleton
                mode={mode}
                modeLabel={modeMeta.label}
                phase="head"
                error={routeReady ? error : null}
                onRetry={onRetry}
              />
            </div>

            <div className="hidden md:block">
              <TodayBootSkeleton
                mode={mode}
                modeLabel={modeMeta.label}
                phase="head"
                error={routeReady ? error : null}
                onRetry={onRetry}
              />
            </div>
          </>
        ) : (
          <HeimdallModuleLoader
            label={`LOADING ${TAB_LOADER_LABEL[tab]}`}
            detail="WORKSPACE CHROME READY // DATA SLICE IN FLIGHT"
            compact
          />
        )}
      </main>

      <nav
        aria-label="Primary"
        className="md:hidden shrink-0 z-40 border-t border-[var(--border-grid)] bg-[var(--border-grid)] pb-safe-nav grid grid-cols-4 gap-[1px]"
      >
        {MOBILE_DAILY_TABS.map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => navigate({ tab: item.id }, { scrollTop: true })}
              className={`relative min-h-[48px] py-1 flex flex-col items-center justify-center gap-0.5 text-[0.6875rem] leading-none uppercase tracking-[0.06em] ${
                active
                  ? "bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold"
                  : "bg-[var(--bg-panel)] text-[var(--ink-secondary)] font-semibold"
              }`}
            >
              <span className="opacity-70">[{item.code}]</span>
              <span className="whitespace-nowrap">{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

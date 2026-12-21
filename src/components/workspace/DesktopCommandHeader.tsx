"use client";

import React, { useEffect, useRef } from "react";
import Link from "next/link";
import { HeimdallSyncRail } from "@/components/ui/HeimdallLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { CALIBRATION_LANE_META, resolveStyleLane } from "@/shared/taste-lanes";
import type { ActiveTab } from "@/shared/url-router";
import type { DailyForecastSummary } from "@/types";

/**
 * @module components/workspace/DesktopCommandHeader
 *
 * OWNS:
 *   Sticky 48px desktop command bar hosting the HEIMDALL brand serial cell,
 *   5-cell primary navigation, weather toggle, scope filter matrix, and
 *   system controls (`[DARK]`, `[ADM]`, `[CFG]`, `[OUT]`).
 *
 * COLLABORATORS:
 *   - Upstream: `DesktopWorkspace.tsx` (`ctx: WorkspacePanelContext`)
 *   - Siblings: `DesktopTodayView.tsx`, `HeimdallSyncRail`
 *
 * INVARIANTS & TRAPS:
 *   - Outside-click / `Escape` dismissal manages `filtersRef` locally while `filtersOpen` lives in `useWorkspaceOrchestrator` so opening Scope triggers `retryFull()` in `today` tab.
 *   - Keep `whitespace-nowrap` and responsive labels (`[DRK]`/`[DARK]`, `hidden xl:inline`) so 768px–1440px viewports never wrap header cells.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Scope popover won't close on Escape or outside click -> pointer/key effect on `filtersRef`
 *   - Wrong badge count on LAUNDRY or QUEUES tab -> `hamperCount` / `totalQueueCount` props
 *   - Weather pill missing -> only renders when `tab === "today" && todayWeather`
 */

export interface DesktopCommandHeaderProps {
  ctx: WorkspacePanelContext;
  hamperCount: number;
  totalQueueCount: number;
  garmentsCount: number;
  todayWeather: DailyForecastSummary | null;
  cityShort: string;
  revalidating: boolean;
  weatherOpen: boolean;
  setWeatherOpen: React.Dispatch<React.SetStateAction<boolean>>;
  filtersOpen: boolean;
  setFiltersOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onToggleScopeFeature: (key: "includeIncomingOrders" | "wishlistPreview") => void;
  onSignOut: () => Promise<void>;
}

export function DesktopCommandHeader({
  ctx,
  hamperCount,
  totalQueueCount,
  garmentsCount,
  todayWeather,
  cityShort,
  revalidating,
  weatherOpen,
  setWeatherOpen,
  filtersOpen,
  setFiltersOpen,
  onToggleScopeFeature,
  onSignOut,
}: DesktopCommandHeaderProps) {
  const { state, route, mode, theme, toggleTheme, navigate, setCalibratorState, flushingProgress } =
    ctx;
  const { tab } = route;
  const { config } = state;
  const filtersRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!filtersOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (filtersRef.current && !filtersRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFiltersOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [filtersOpen, setFiltersOpen]);

  const navTabs: { id: ActiveTab; code: string; label: string; badge: number }[] = [
    { id: "today", code: "01", label: "TODAY", badge: 0 },
    { id: "week", code: "02", label: "5-DAY", badge: 0 },
    { id: "laundry", code: "03", label: "LAUNDRY", badge: hamperCount },
    { id: "closet", code: "04", label: "CLOSET", badge: 0 },
    { id: "queues", code: "05", label: "QUEUES", badge: totalQueueCount },
  ];

  return (
    <header className="relative shrink-0 md:sticky md:top-0 z-30 border-b border-[var(--border-grid)] bg-[var(--bg-canvas)] pt-safe">
      <div className="max-w-6xl mx-auto mobile-gutter px-2.5 sm:px-5 h-12 flex items-stretch gap-0 min-w-0">
        {/* === [1] Brand Serial Cell === */}
        <button
          type="button"
          onClick={() =>
            navigate(
              {
                tab: "today",
                mode: "office_smart",
                view: config.features.deckCyclerDefault ? "deck" : "top5",
                archivedOpen: false,
                locked: [],
                vibe: "all",
                outfit: null,
                look: 1,
                compare: false,
              },
              { scrollTop: true }
            )
          }
          className="flex items-center gap-1.5 sm:gap-2 pr-2.5 sm:pr-3 border-r border-[var(--border-grid)] shrink-0 text-left hover:bg-[var(--bg-panel)]"
        >
          <span className="w-2 h-2 sm:w-2.5 sm:h-2.5 bg-[var(--signal-volt)] border border-[#090A0D] shrink-0" />
          <span className="font-display text-base sm:text-xl font-bold tracking-[0.05em] text-[var(--ink-primary)] leading-none">
            HEIMDALL
          </span>
          <span className="hidden 2xl:inline text-[0.625rem] text-[var(--ink-muted)] tracking-[0.08em]">
            // OS
          </span>
        </button>

        {/* === [2] Desktop 5-Cell Spec Navigation === */}
        <nav className="hidden md:flex items-stretch gap-[1px] bg-[var(--border-grid)] border-r border-[var(--border-grid)] min-w-0 overflow-x-auto no-scrollbar">
          {navTabs.map((item) => {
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
                {item.badge > 0 && (
                  <span
                    className={`px-1 text-[0.625rem] font-bold tabular-nums ${
                      active
                        ? "bg-[#090A0D] text-[#C8FF00]"
                        : "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* === [3] Right Utility Cells: Weather, Scope, Theme, Admin, Config, Sign Out === */}
        <div className="ml-auto pl-2 hidden sm:flex items-center gap-1 sm:gap-1.5 shrink-0">
          {tab === "today" && todayWeather && (
            <button
              type="button"
              onClick={() => setWeatherOpen((v) => !v)}
              aria-expanded={weatherOpen}
              title={`Toggle ${cityShort} 3-slice commute weather & calibration`}
              className={`h-8 px-1.5 sm:px-2 border text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] flex items-center gap-0.5 sm:gap-1 whitespace-nowrap ${
                weatherOpen
                  ? "tab-secondary is-active"
                  : todayWeather.commuteRainRisk
                    ? "bg-[var(--signal-cyan-tint)] border-[var(--signal-cyan)] text-[var(--signal-cyan)]"
                    : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D]"
              }`}
            >
              <span>{Math.round(todayWeather.effectiveTempC)}°</span>
              <span className="hidden lg:inline">
                // {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
              </span>
              <span>{weatherOpen ? "▲" : "▼"}</span>
            </button>
          )}

          <div className="relative" ref={filtersRef}>
            <button
              type="button"
              onClick={() => setFiltersOpen((v) => !v)}
              aria-expanded={filtersOpen}
              aria-label="Wardrobe scope filters"
              title="Incoming Orders & Wishlist filters"
              className={`h-8 px-1.5 sm:px-2 border text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] flex items-center gap-1 whitespace-nowrap ${
                filtersOpen
                  ? "tab-secondary is-active"
                  : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D]"
              }`}
            >
              <span>SCOPE</span>
              {(config.features.wishlistPreview || !config.features.includeIncomingOrders) && (
                <span className="w-1.5 h-1.5 bg-[var(--signal-orange)] inline-block" />
              )}
            </button>

            {filtersOpen && (
              <div className="fixed inset-x-2 top-12 w-auto sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-80 border border-[var(--border-strong)] bg-[var(--bg-panel)] z-50">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">SYS.SCOPE // INVENTORY</span>
                  <span className="dymo-punch tabular-nums">
                    {garmentsCount} PCS · {state.lookbooksCount} LB
                  </span>
                </div>
                <div className="swiss-grid grid-cols-1 border-0">
                  <button
                    type="button"
                    onClick={() => onToggleScopeFeature("includeIncomingOrders")}
                    className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-recessed)]"
                  >
                    <div className="min-w-0">
                      <div className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-primary)]">
                        [01] INCOMING ORDERS
                      </div>
                      <div className="text-[0.625rem] text-[var(--ink-secondary)]">
                        Include incoming wardrobe orders in recommendations
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 text-[0.625rem] font-bold shrink-0 border ${
                        config.features.includeIncomingOrders
                          ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]"
                          : "bg-[var(--bg-recessed)] text-[var(--ink-muted)] border-[var(--border-grid)]"
                      }`}
                    >
                      {config.features.includeIncomingOrders ? "ON" : "OFF"}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onToggleScopeFeature("wishlistPreview")}
                    className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--bg-recessed)]"
                  >
                    <div className="min-w-0">
                      <div className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-primary)]">
                        [02] WISHLIST TROUSERS
                      </div>
                      <div className="text-[0.625rem] text-[var(--ink-secondary)]">
                        Preview straight mid-grey flannels &amp; stone chinos
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 text-[0.625rem] font-bold shrink-0 border ${
                        config.features.wishlistPreview
                          ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]"
                          : "bg-[var(--bg-recessed)] text-[var(--ink-muted)] border-[var(--border-grid)]"
                      }`}
                    >
                      {config.features.wishlistPreview ? "ON" : "OFF"}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFiltersOpen(false);
                      setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) });
                    }}
                    className="swiss-cell stock-tyvek p-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--signal-volt)]"
                  >
                    <div className="min-w-0">
                      <div className="text-[0.6875rem] font-bold uppercase text-[#090A0D]">
                        [03] 30S TASTE CALIBRATOR ({CALIBRATION_LANE_META[resolveStyleLane(mode)].shortLabel})
                      </div>
                      <div className="text-[0.625rem] text-[#4A505C]">
                        Swipe {CALIBRATION_LANE_META[resolveStyleLane(mode)].label} looks
                      </div>
                    </div>
                    <span className="px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] border border-[#090A0D] text-[0.625rem] font-bold shrink-0">
                      RUN -&gt;
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="inline-flex items-stretch h-8 border border-[var(--border-strong)] divide-x divide-[var(--border-grid)] bg-[var(--bg-panel)]">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle dark and light theme"
              title={
                theme === "light"
                  ? "Switch to Anodized Obsidian Dark Mode"
                  : "Switch to Archival Xerox Light Mode"
              }
              className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
            >
              <span className="lg:hidden">{theme === "light" ? "[DRK]" : "[LGT]"}</span>
              <span className="hidden lg:inline">{theme === "light" ? "[DARK]" : "[LIGHT]"}</span>
            </button>

            {state.currentUser?.role === "admin" && (
              <Link
                href="/admin"
                aria-label="Admin Console"
                title="Admin Governance, Users & Invites"
                className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
              >
                [ADM]
              </Link>
            )}

            <button
              type="button"
              onClick={() => navigate({ tab: "config" }, { scrollTop: true })}
              aria-label="Settings & config.json"
              title="Settings, Image Gateway & config.json"
              className={`h-full px-1.5 sm:px-2 text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center ${
                tab === "config"
                  ? "bg-[var(--signal-volt)] text-[#090A0D] font-bold"
                  : "bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
              }`}
            >
              [CFG]
            </button>

            {state.currentUser && (
              <button
                type="button"
                onClick={() => void onSignOut()}
                aria-label="Sign out"
                title={`Sign out (${state.currentUser.displayName})`}
                className="h-full px-1.5 sm:px-2 bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] whitespace-nowrap inline-flex items-center"
              >
                [OUT]
              </button>
            )}
          </div>
        </div>
      </div>
      <HeimdallSyncRail
        active={revalidating || flushingProgress !== null}
        tone={flushingProgress !== null ? "volt" : "cyan"}
        className="absolute bottom-0 inset-x-0"
      />
    </header>
  );
}

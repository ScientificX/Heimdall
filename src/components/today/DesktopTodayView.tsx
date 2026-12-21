"use client";

import React, { useEffect } from "react";
import dynamic from "next/dynamic";
import { OutfitCard } from "@/components/today/OutfitCard";
import { TodayBootSkeleton } from "@/components/today/TodayBootSkeleton";
import { HeimdallModuleLoader, HeimdallSyncBadge } from "@/components/ui/HeimdallLoader";
import { SliceFrameLoader } from "@/components/ui/SliceFrameLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { DAY_MODE_CATALOG, getDayModeMeta } from "@/shared/day-modes";
import { canRestoreFocusedArchiveOutfit } from "@/shared/mobile-stage";
import {
  CALIBRATION_LANE_META,
  isAnyTasteCalibrated,
  resolveStyleLane,
} from "@/shared/taste-lanes";
import type { DailyForecastSummary, Garment, ScoredOutfit } from "@/types";

/**
 * @module components/today/DesktopTodayView
 *
 * OWNS:
 *   Desktop `TODAY` tab surface (`>=768px`): 5-mode occasion matrix, Day-1
 *   calibrator strip, collapsible 3-slice commute weather drawer, inline
 *   archived queue drawer, pinned garment strip, Top-5 stack, and Deck mount.
 *
 * COLLABORATORS:
 *   - Upstream: `DesktopWorkspace.tsx` (`ctx: WorkspacePanelContext`)
 *   - Siblings: `OutfitCard`, `TodayBootSkeleton`, dynamic `LookDeckCycler` and `ArchivedQueuePanel`
 *
 * INVARIANTS & TRAPS:
 *   - `LookDeckCycler` and `ArchivedQueuePanel` must stay `next/dynamic`-loaded so Top-5 initial paint avoids deck/archive chunk weight.
 *   - `canRestoreFocusedArchiveOutfit()` ensures archived deep links expose restore only when confirmed by the archive list or direct server status.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Top-5 flashes before Deck default activates -> `awaitingConfigDefault` prop
 *   - Empty-state recovery buttons inaccurate -> `missingCoreSlots` / `hasCasualFallbackOutfits` / `hasFallbackTaggedInCloset`
 *   - Archive drawer stuck loading -> `workspace.fullReady` / `workspace.retryFull`
 */

const LookDeckCycler = dynamic(
  () => import("@/components/today/LookDeckCycler").then((m) => m.LookDeckCycler),
  { loading: () => <HeimdallModuleLoader compact label="LOADING LOOK BOARD" detail="DEFERRED DECK CHUNK" /> }
);
const ArchivedQueuePanel = dynamic(() =>
  import("@/components/queues/ArchivedQueuePanel").then((m) => m.ArchivedQueuePanel)
);

export interface DesktopTodayViewProps {
  ctx: WorkspacePanelContext;
  todayOutfits: ScoredOutfit[];
  todayWeather: DailyForecastSummary | null;
  todayOutfitsTotal: number;
  weatherSpineLabel: string;
  revalidating: boolean;
  weatherOpen: boolean;
  setWeatherOpen: React.Dispatch<React.SetStateAction<boolean>>;
  tempOverride: string;
  setTempOverride: (v: string) => void;
  rainOverride: "" | "true" | "false";
  setRainOverride: (v: "" | "true" | "false") => void;
  awaitingConfigDefault: boolean;
  byId: Map<string, Garment>;
  garmentsCount: number;
  missingCoreSlots: string[];
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  retagQueueCount: number;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  onToggleLock: (id: string) => void;
}

export function DesktopTodayView({
  ctx,
  todayOutfits,
  todayWeather,
  todayOutfitsTotal,
  weatherSpineLabel,
  revalidating,
  weatherOpen,
  setWeatherOpen,
  tempOverride,
  setTempOverride,
  rainOverride,
  setRainOverride,
  awaitingConfigDefault,
  byId,
  garmentsCount,
  missingCoreSlots,
  hasCasualFallbackOutfits,
  hasFallbackTaggedInCloset,
  retagQueueCount,
  canDirectRender,
  bakeQueueHashes,
  activeBakingHashes,
  onToggleLock,
}: DesktopTodayViewProps) {
  const { state, route, mode, navigate, postAction, workspace, actions, setCalibratorState } = ctx;
  const { view: todayView, locked: lockedIds } = route;
  const { config } = state;
  const archivedCombinations = state.archivedCombinations || [];
  const activeModeMeta = getDayModeMeta(mode);

  useEffect(() => {
    if (typeof window === "undefined" || window.innerWidth < 768) return;
    document
      .querySelector<HTMLElement>('[data-mode-tab="' + mode + '"]')
      ?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [mode]);

  return (
    <>
      {/* === [1] Today Occasion & View Control Matrix === */}
      <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] min-w-0 max-w-full">
        <div className="flex flex-col xl:flex-row xl:items-stretch justify-between divide-y xl:divide-y-0 xl:divide-x divide-[var(--border-grid)] min-w-0">
          <section
            role="tablist"
            aria-label="Day occasion modes"
            className="min-w-0 flex-1 grid grid-cols-5 items-stretch sm:flex sm:overflow-x-auto no-scrollbar divide-x divide-[var(--border-grid)]"
          >
            {DAY_MODE_CATALOG.map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                data-mode-tab={m.id}
                aria-selected={mode === m.id}
                onClick={() => navigate({ mode: m.id, vibe: "all", outfit: null, look: 1 })}
                title={m.desktopSub}
                className="tab-secondary w-full sm:w-auto min-h-11 sm:min-h-0 px-0.5 sm:px-2.5 xl:px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.02em] sm:tracking-[0.04em] whitespace-nowrap flex items-center justify-center text-center sm:shrink-0"
              >
                <span className="sm:hidden">{m.shortLabel}</span>
                <span className="hidden sm:inline lg:hidden">[{m.code}] {m.shortLabel}</span>
                <span className="hidden lg:inline">[{m.code}] {m.label}</span>
              </button>
            ))}
          </section>

          <div className="flex flex-wrap items-center justify-between sm:justify-end gap-1.5 p-1.5 bg-[var(--bg-recessed)] min-w-0 shrink-0">
            <div className="flex items-center gap-1.5">
              <HeimdallSyncBadge active={revalidating} label="SCORING" tone="cyan" />
              <div className="inline-flex border border-[var(--border-strong)] bg-[var(--bg-panel)]" role="tablist" aria-label="Today layout view">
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
                  onClick={() => navigate({ view: "deck", outfit: null, look: 1 }, { scrollTop: true })}
                  className="tab-secondary px-2.5 py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] border-l border-[var(--border-strong)] whitespace-nowrap"
                >
                  CYCLE [{todayOutfitsTotal || todayOutfits.length}]
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={() => navigate({ archivedOpen: !route.archivedOpen })}
              title="Track and restore archived combinations"
              className={`tap-dense px-2.5 py-1 border text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                route.archivedOpen
                  ? "bg-[var(--signal-crimson)] text-[#F2F4F0] border-[#090A0D]"
                  : archivedCombinations.length > 0
                    ? "bg-[var(--bg-panel)] border-[var(--signal-crimson)] text-[var(--signal-crimson)] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] hover:border-[#090A0D]"
                    : "bg-[var(--bg-panel)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)]"
              }`}
            >
              <span className="sm:hidden">ARCH [{archivedCombinations.length}]</span>
              <span className="hidden sm:inline">ARCHIVED [{archivedCombinations.length}]</span>
            </button>
          </div>
        </div>
      </div>

      {/* === [2] Day-1 30s Taste Calibrator Strip === */}
      {!isAnyTasteCalibrated(config.tasteProfile) && !config.tasteProfile.dismissedPrompt && (
        <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)] flex items-stretch justify-between gap-2 min-w-0">
          <div className="flex items-stretch gap-2.5 min-w-0">
            <div className="w-2 pattern-hazard shrink-0 border-r border-[#090A0D]" />
            <div className="py-2 pr-2 min-w-0">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--ink-primary)] truncate">
                CAL.INIT // 30S TASTE CALIBRATOR · {CALIBRATION_LANE_META[resolveStyleLane(mode)].label}
              </div>
              <div className="text-[0.625rem] text-[var(--ink-secondary)] truncate">
                Swipe apples-to-apples looks in this lane · {archivedCombinations.length} archives factored
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1 pr-2 py-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) })}
              className="action-cell action-cell--volt chrome-frame whitespace-nowrap"
            >
              START -&gt;
            </button>
            <button
              type="button"
              aria-label="Dismiss calibrator prompt"
              onClick={() =>
                void postAction(
                  { action: "dismiss_taste_calibrator_prompt" },
                  undefined,
                  (prev) => ({
                    ...prev,
                    config: {
                      ...prev.config,
                      tasteProfile: { ...prev.config.tasteProfile, dismissedPrompt: true },
                    },
                  })
                )
              }
              className="action-cell px-2 py-1.5 text-[0.625rem] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0]"
            >
              [X]
            </button>
          </div>
        </div>
      )}

      {/* === [3] Collapsible 3-Slice Commute Weather & Thermal Telemetry Matrix === */}
      {weatherOpen && todayWeather && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0 overflow-hidden">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">WX.TELEMETRY // {config.location.city} · 3-SLICE COMMUTE</span>
              <button
                type="button"
                onClick={() => setWeatherOpen(false)}
                className="dymo-punch hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
              >
                HIDE [X]
              </button>
            </div>
            <div className="swiss-grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border-0">
              {[todayWeather.morningCommute, todayWeather.officeIndoor, todayWeather.eveningReturn].map(
                (sl, sIdx) => (
                  <div
                    key={sl.label}
                    className="swiss-cell swiss-cell--panel p-3 flex items-center justify-between gap-2 reg-mark"
                  >
                    <div className="min-w-0">
                      <div className="text-[0.625rem] text-[var(--ink-muted)] uppercase">[0{sIdx + 1}] {sl.label}</div>
                      <div className="text-xs font-semibold text-[var(--ink-primary)] mt-1 truncate">{sl.summary}</div>
                    </div>
                    <div className="text-right font-display text-lg font-bold text-[var(--ink-primary)] whitespace-nowrap shrink-0">
                      {sl.feelsLikeC}°C
                    </div>
                  </div>
                )
              )}
              <div className="swiss-cell swiss-cell--panel p-3 flex flex-col justify-between gap-2 min-w-0 overflow-hidden">
                <div className="flex items-center justify-between gap-1 text-[0.625rem] text-[var(--ink-secondary)] uppercase">
                  <span className="truncate">
                    [04] SIM ({config.location.thermalOffsetC >= 0 ? "+" : ""}
                    {config.location.thermalOffsetC}°C)
                  </span>
                  {(tempOverride !== "" || rainOverride !== "") && (
                    <button
                      type="button"
                      onClick={() => {
                        setTempOverride("");
                        setRainOverride("");
                      }}
                      className="text-[var(--ink-primary)] hover:underline whitespace-nowrap font-bold"
                    >
                      [RESET]
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <input
                    type="range"
                    min={-1}
                    max={25}
                    value={tempOverride !== "" ? Number(tempOverride) : Math.round(todayWeather.effectiveTempC)}
                    onChange={(e) => setTempOverride(e.target.value)}
                    className="flex-1 min-w-0 w-full"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setRainOverride(rainOverride === "true" ? "false" : rainOverride === "false" ? "" : "true")
                    }
                    className={`shrink-0 px-2 py-1 text-[0.625rem] font-bold uppercase border whitespace-nowrap ${
                      todayWeather.commuteRainRisk
                        ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[#090A0D]"
                        : "bg-[var(--bg-recessed)] border-[var(--border-strong)] text-[var(--ink-secondary)] hover:border-[var(--ink-primary)]"
                    }`}
                  >
                    {todayWeather.commuteRainRisk ? "RAIN" : "DRY"}
                  </button>
                </div>
              </div>
            </div>
            <div className="p-3 border-t border-[var(--border-grid)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[0.6875rem] bg-[var(--bg-recessed)]">
              {todayWeather.commuteRainRisk ? (
                <div className="text-[var(--signal-cyan)]">
                  <strong>[!] SUEDE SHIELD ACTIVE:</strong> Brown suede Chelsea boots automatically protected today.
                </div>
              ) : (
                <div className="text-[var(--ink-secondary)]">
                  // DRY COMMUTE WINDOWS — Suede Chelsea boots and tailored wool/linen unlocked.
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[0.625rem] text-[var(--ink-muted)] uppercase mr-1">YESTERDAY FELT:</span>
                {([["too_cold", "CHILLY"], ["just_right", "SPOT ON"], ["too_warm", "TOO WARM"]] as const).map(
                  ([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() =>
                        postAction(
                          { action: "thermal_feedback", feedback: val },
                          `Thermal calibration updated (${lbl})`
                        )
                      }
                      className="action-cell px-2 py-1 text-[0.625rem]"
                    >
                      {lbl}
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* === [4] Inline Archived Queue Drawer === */}
      {route.archivedOpen && (
        workspace.fullReady ? (
          <ArchivedQueuePanel
            items={archivedCombinations}
            garmentsById={byId}
            studioCutoutDefault={config.features.studioCutoutView}
            variant="drawer"
            onClose={() => navigate({ archivedOpen: false })}
            onOpenFullHub={() => navigate({ tab: "queues", queueView: "archived" }, { scrollTop: true })}
            onRestore={actions.handleRestoreArchived}
            onRestoreAll={actions.handleRestoreAllArchived}
            onUpdateReason={actions.handleUpdateArchivedReason}
          />
        ) : (
          <SliceFrameLoader label="LOADING ARCHIVED QUEUE" error={workspace.fullError} onRetry={workspace.retryFull} />
        )
      )}

      {/* === [5] Active Locked Pieces Strip === */}
      {lockedIds.length > 0 && (
        <div className="stock-tyvek border border-[#090A0D] p-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-[#090A0D]">
            <span className="vinyl-sticker text-[0.625rem]">PINNED</span>
            {lockedIds.map((id) => (
              <span
                key={id}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-[#F3F4F0] border border-[#090A0D] text-[#090A0D]"
              >
                <span className="truncate max-w-[200px] sm:max-w-none font-medium">{byId.get(id)?.name || id}</span>
                <button
                  type="button"
                  onClick={() => onToggleLock(id)}
                  className="text-[#090A0D] hover:text-[var(--signal-crimson)] font-bold"
                >
                  [X]
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => navigate({ locked: [], outfit: null, look: 1 })}
            className="action-cell text-[0.625rem] py-1 px-2"
          >
            CLEAR PIN
          </button>
        </div>
      )}

      {/* === [6] Deck Cycler vs Top-5 Stack & Empty Recovery === */}
      {todayView === "deck" ? (
        workspace.boardReady ? (
          <section>
            <LookDeckCycler
              mode={mode}
              modeLabel={activeModeMeta.label}
              weatherSpineLabel={weatherSpineLabel}
              outfits={todayOutfits}
              lockedIds={lockedIds}
              studioCutoutDefault={config.features.studioCutoutView}
              liveGenEnabled={config.features.liveLookbookGeneration}
              canDirectRender={canDirectRender}
              lookIndex={Math.max(0, route.look - 1)}
              outfitHash={route.outfit}
              focusedOutfit={state.focusedOutfit ?? null}
              isResolvingFocused={Boolean(route.outfit && !workspace.boardReady && !workspace.boardError)}
              canRestoreFocusedArchive={canRestoreFocusedArchiveOutfit({
                routeOutfit: route.outfit,
                fullReady: workspace.fullReady,
                archivedCombinations,
                focusedOutfit: state.focusedOutfit ?? workspace.focusedOutfit,
              })}
              subVibe={route.vibe}
              lookbookOnly={route.photosOnly}
              showCompare={route.compare}
              bakeQueueHashes={bakeQueueHashes}
              activeBakingHashes={activeBakingHashes}
              onDeckRouteChange={(patch, opts) => navigate(patch, opts)}
              onExitToTopFive={() => navigate({ view: "top5" })}
              onSwitchModeForOutfit={(nextMode, hash) =>
                navigate({ mode: nextMode, view: "deck", vibe: "all", outfit: hash, look: 1 })
              }
              onClearPinsForOutfit={(hash) => navigate({ locked: [], view: "deck", outfit: hash, look: 1 })}
              onRestoreArchived={actions.handleRestoreArchived}
              onOpenArchivedQueue={() => navigate({ tab: "queues", queueView: "archived" }, { scrollTop: true })}
              onOpenLaundryHub={() => navigate({ tab: "laundry" }, { scrollTop: true })}
              onToggleLock={onToggleLock}
              onWearOutfit={actions.handleWearOutfit}
              onFeedback={actions.handleFeedback}
              onArchiveOutfit={actions.handleArchiveOutfit}
              onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
              onDirectRender={actions.handleGenerateLiveLookbook}
              onRegenerateOutfit={actions.handleRegenerateOutfit}
              onDeleteLookbook={actions.handleDeleteLookbook}
              onQueueForBake={actions.handleQueueForBake}
            />
          </section>
        ) : (
          <TodayBootSkeleton
            mode={mode}
            modeLabel={activeModeMeta.label}
            phase="board"
            error={workspace.boardError}
            onRetry={workspace.retryBoard}
          />
        )
      ) : workspace.headReady && !awaitingConfigDefault ? (
        <section className="space-y-4 sm:space-y-5">
          {todayOutfits.length === 0 ? (
            <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-6">
              <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.06em]">
                {garmentsCount === 0
                  ? "YOUR CLOSET IS EMPTY — IMPORT A GARMENT ZIP OR PHOTOS TO GENERATE DAILY OUTFITS."
                  : missingCoreSlots.length > 0
                    ? `MISSING REQUIRED OUTFIT SLOTS IN CLOSET: ${missingCoreSlots.join(" + ").toUpperCase()}.`
                    : hasCasualFallbackOutfits
                      ? `ZERO OFFICE-FORMAL LOOKS MATCH ${activeModeMeta.label.toUpperCase()} — CASUAL WEEKEND OUTFITS ARE READY.`
                      : "NO CLEAN OUTFITS MATCH YOUR ACTIVE CONSTRAINTS."}
              </p>
              {(hasFallbackTaggedInCloset || retagQueueCount > 0) && missingCoreSlots.length > 0 && (
                <p className="text-[0.6875rem] text-[var(--signal-orange)]">
                  Detected fallback-tagged garments in your closet — run Vision Re-Tag to restore Footwear &amp; Bottom categories automatically.
                </p>
              )}
              <div className="flex flex-wrap justify-center gap-2">
                {garmentsCount === 0 && (
                  <button type="button" onClick={() => navigate({ tab: "closet" }, { scrollTop: true })} className="action-cell action-cell--volt">
                    IMPORT WARDROBE -&gt;
                  </button>
                )}
                {(hasFallbackTaggedInCloset || retagQueueCount > 0) && (
                  <button type="button" onClick={() => navigate({ tab: "queues", queueView: "retag" }, { scrollTop: true })} className="action-cell action-cell--volt">
                    OPEN VISION RE-TAG QUEUE -&gt;
                  </button>
                )}
                {missingCoreSlots.length > 0 && garmentsCount > 0 && (
                  <button type="button" onClick={() => navigate({ tab: "closet" }, { scrollTop: true })} className="action-cell action-cell--cyan">
                    OPEN CLOSET -&gt;
                  </button>
                )}
                {hasCasualFallbackOutfits && (
                  <button type="button" onClick={() => navigate({ mode: "casual_weekend", locked: [], outfit: null, look: 1 })} className="action-cell action-cell--volt">
                    SWITCH TO CASUAL WEEKEND -&gt;
                  </button>
                )}
                {lockedIds.length > 0 && (
                  <button type="button" onClick={() => navigate({ locked: [], outfit: null, look: 1 })} className="action-cell action-cell--volt">
                    CLEAR PINS
                  </button>
                )}
                {archivedCombinations.length > 0 && (
                  <button type="button" onClick={() => navigate({ archivedOpen: true })} className="action-cell action-cell--crimson">
                    REVIEW ARCHIVES ({archivedCombinations.length})
                  </button>
                )}
                <button type="button" onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })} className="action-cell">
                  CHECK LAUNDRY HUB -&gt;
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="space-y-5">
                {todayOutfits.slice(0, 5).map((outfit, idx) => (
                  <OutfitCard
                    key={outfit.signatureHash}
                    anchorId={`pick-${idx + 1}`}
                    rank={idx + 1}
                    outfit={outfit}
                    weatherSpineLabel={weatherSpineLabel}
                    lockedIds={lockedIds}
                    studioCutoutDefault={config.features.studioCutoutView}
                    liveGenEnabled={config.features.liveLookbookGeneration}
                    canDirectRender={canDirectRender}
                    isQueuedForBake={bakeQueueHashes.includes(outfit.signatureHash)}
                    isBakingInAntigravity={activeBakingHashes.includes(outfit.signatureHash)}
                    onToggleLock={onToggleLock}
                    onWearOutfit={actions.handleWearOutfit}
                    onFeedback={actions.handleFeedback}
                    onArchiveOutfit={actions.handleArchiveOutfit}
                    onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
                    onDirectRender={actions.handleGenerateLiveLookbook}
                    onRegenerateOutfit={actions.handleRegenerateOutfit}
                    onDeleteLookbook={actions.handleDeleteLookbook}
                    onQueueForBake={actions.handleQueueForBake}
                  />
                ))}
              </div>
              {todayOutfitsTotal > 5 && (
                <div className="swiss-grid grid-cols-1 md:grid-cols-[1fr_auto]">
                  <div className="swiss-cell swiss-cell--panel p-4 reg-mark">
                    <div className="font-display text-lg font-bold text-[var(--ink-primary)]">
                      FULL {activeModeMeta.label} ARCHIVE // {todayOutfitsTotal} COMBINATIONS
                    </div>
                    <p className="text-xs text-[var(--ink-secondary)] mt-1">
                      Cycle sequentially, filter sub-vibes, swap single pieces, or compare shortlisted looks side by side.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate({ view: "deck", outfit: null, look: 1 }, { scrollTop: true })}
                    className="swiss-cell action-cell action-cell--volt chrome-frame justify-center px-6 py-4 text-xs"
                  >
                    CYCLE ALL {todayOutfitsTotal} LOOKS -&gt;
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      ) : (
        <TodayBootSkeleton
          mode={mode}
          modeLabel={activeModeMeta.label}
          phase="head"
          error={workspace.headError}
          onRetry={workspace.retryHead}
        />
      )}
    </>
  );
}

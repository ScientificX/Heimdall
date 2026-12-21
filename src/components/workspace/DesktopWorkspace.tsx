"use client";

import React, { useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import { DesktopTodayView } from "@/components/today/DesktopTodayView";
import {
  HeimdallCompletionDock,
  HeimdallModuleLoader,
  type CompletionTicket,
} from "@/components/ui/HeimdallLoader";
import { SliceFrameLoader } from "@/components/ui/SliceFrameLoader";
import { DesktopCommandHeader } from "@/components/workspace/DesktopCommandHeader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import type { DailyForecastSummary, Garment, ScoredOutfit } from "@/types";

/**
 * @module components/workspace/DesktopWorkspace
 *
 * OWNS:
 *   Desktop (`>=768px`) shell switchboard coordinating the command header,
 *   `DesktopTodayView`, deferred non-Today tab panels, completion tickets,
 *   `JustRenderedView`, and `TasteCalibratorModal`.
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/page.tsx` (dynamically imported when `isMobile === false`)
 *   - Siblings: `./DesktopCommandHeader.tsx`, `@/components/today/DesktopTodayView.tsx`, dynamic `*TabPanel.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Non-Today panels and full-screen overlays must remain `next/dynamic`-loaded (HD-041 chunk budget).
 *
 * TRIAGE SWITCHBOARD (When X breaks on desktop -> open Y):
 *   - Top nav bar / weather toggle / scope popover -> `./DesktopCommandHeader.tsx`
 *   - Today modes / weather drawer / Top-5 / Deck -> `@/components/today/DesktopTodayView.tsx`
 *   - 5-Day / Laundry / Closet / Queues / Settings tabs -> `./<Tab>TabPanel.tsx`
 *   - Boot waterfall / polling / `postAction` -> `@/hooks/useWorkspaceOrchestrator.ts`
 */

const WeekTabPanel = dynamic(
  () => import("@/components/workspace/tabs/WeekTabPanel").then((m) => m.WeekTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING 5-DAY PLAN" detail="DEFERRED VIEW CHUNK" /> }
);
const ClosetTabPanel = dynamic(
  () => import("@/components/workspace/tabs/ClosetTabPanel").then((m) => m.ClosetTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING DIGITAL CLOSET" detail="DEFERRED VIEW CHUNK" /> }
);
const QueuesTabPanel = dynamic(
  () => import("@/components/workspace/tabs/QueuesTabPanel").then((m) => m.QueuesTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING QUEUES" detail="DEFERRED VIEW CHUNK" /> }
);
const ConfigTabPanel = dynamic(
  () => import("@/components/workspace/tabs/ConfigTabPanel").then((m) => m.ConfigTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING SETTINGS" detail="DEFERRED VIEW CHUNK" /> }
);
const LaundryTabPanel = dynamic(
  () => import("@/components/workspace/tabs/LaundryTabPanel").then((m) => m.LaundryTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING LAUNDRY HUB" detail="DEFERRED VIEW CHUNK" /> }
);
const TasteCalibratorModal = dynamic(() =>
  import("@/components/taste/TasteCalibratorModal").then((m) => m.TasteCalibratorModal)
);
const JustRenderedView = dynamic(() =>
  import("@/components/ui/JustRenderedView").then((m) => m.JustRenderedView)
);

export interface DesktopWorkspaceProps {
  ctx: WorkspacePanelContext;
  tickets: CompletionTicket[];
  onDismissTicket: (id: string) => void;
  todayOutfits: ScoredOutfit[];
  todayWeather: DailyForecastSummary | null;
  todayOutfitsTotal: number;
  revalidating: boolean;
  byId: Map<string, Garment>;
  hamperCount: number;
  totalQueueCount: number;
  retagQueueCount: number;
  garmentsCount: number;
  missingCoreSlots: string[];
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  awaitingConfigDefault: boolean;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  weatherOpen: boolean;
  setWeatherOpen: React.Dispatch<React.SetStateAction<boolean>>;
  filtersOpen: boolean;
  setFiltersOpen: React.Dispatch<React.SetStateAction<boolean>>;
  tempOverride: string;
  setTempOverride: (v: string) => void;
  rainOverride: "" | "true" | "false";
  setRainOverride: (v: "" | "true" | "false") => void;
  calibratorState: { open: boolean; initialLane?: import("@/types").CalibrationLaneId };
  onToggleLock: (id: string) => void;
  onToggleScopeFeature: (key: "includeIncomingOrders" | "wishlistPreview") => void;
  onSignOut: () => Promise<void>;
}

export function DesktopWorkspace(props: DesktopWorkspaceProps) {
  const { ctx, tickets, onDismissTicket, todayWeather, revalidating } = props;
  const { state, route, navigate, notify, workspace, setCalibratorState } = ctx;
  const { tab, renderedJob } = route;
  const { config } = state;
  const archivedCombinations = state.archivedCombinations || [];
  const mainRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [tab]);

  const cityShort = (config.location.city || "Local").split(",")[0].trim() || "Local";
  const weatherSpineLabel = todayWeather
    ? `${Math.round(todayWeather.effectiveTempC)}°C // ${
        todayWeather.commuteRainRisk ? "RAIN" : "DRY"
      } · INDOOR ${config.location.officeTempC}°C`
    : "";

  return (
    <div id="heimdall-app-shell" className="min-h-screen pb-12 bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
      {/* === [1] Completion Dock & Just-Rendered Overlay === */}
      <HeimdallCompletionDock
        tickets={tickets}
        onDismiss={onDismissTicket}
        bottomOffsetClass="mobile-dock-offset"
      />
      {renderedJob && (
        <JustRenderedView
          key={renderedJob}
          jobId={renderedJob}
          onClose={() => navigate({ renderedJob: null }, { replace: true })}
        />
      )}

      {/* === [2] Sticky Desktop Command Header === */}
      <DesktopCommandHeader
        ctx={ctx}
        hamperCount={props.hamperCount}
        totalQueueCount={props.totalQueueCount}
        garmentsCount={props.garmentsCount}
        todayWeather={todayWeather}
        cityShort={cityShort}
        revalidating={revalidating}
        weatherOpen={props.weatherOpen}
        setWeatherOpen={props.setWeatherOpen}
        filtersOpen={props.filtersOpen}
        setFiltersOpen={props.setFiltersOpen}
        onToggleScopeFeature={props.onToggleScopeFeature}
        onSignOut={props.onSignOut}
      />

      {/* === [3] Active Tab Workspace Body === */}
      <main
        ref={mainRef}
        className="flex-1 overflow-y-auto overscroll-y-contain md:flex-none md:overflow-visible w-full min-w-0 max-w-6xl mx-auto mobile-gutter px-2.5 sm:px-5 pt-3 sm:pt-5 pb-6 space-y-3 sm:space-y-4"
      >
        {tab === "today" && (
          <DesktopTodayView
            ctx={ctx}
            todayOutfits={props.todayOutfits}
            todayWeather={todayWeather}
            todayOutfitsTotal={props.todayOutfitsTotal}
            weatherSpineLabel={weatherSpineLabel}
            revalidating={revalidating}
            weatherOpen={props.weatherOpen}
            setWeatherOpen={props.setWeatherOpen}
            tempOverride={props.tempOverride}
            setTempOverride={props.setTempOverride}
            rainOverride={props.rainOverride}
            setRainOverride={props.setRainOverride}
            awaitingConfigDefault={props.awaitingConfigDefault}
            byId={props.byId}
            garmentsCount={props.garmentsCount}
            missingCoreSlots={props.missingCoreSlots}
            hasCasualFallbackOutfits={props.hasCasualFallbackOutfits}
            hasFallbackTaggedInCloset={props.hasFallbackTaggedInCloset}
            retagQueueCount={props.retagQueueCount}
            canDirectRender={props.canDirectRender}
            bakeQueueHashes={props.bakeQueueHashes}
            activeBakingHashes={props.activeBakingHashes}
            onToggleLock={props.onToggleLock}
          />
        )}

        {tab === "week" && (
          workspace.weekReady ? (
            <WeekTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader label="LOADING 5-DAY PLAN" error={workspace.weekError} onRetry={workspace.retryWeek} />
          )
        )}
        {tab === "laundry" && (
          workspace.fullReady ? (
            <LaundryTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader label="LOADING LAUNDRY HUB" error={workspace.fullError} onRetry={workspace.retryFull} />
          )
        )}
        {tab === "closet" && (
          workspace.fullReady ? (
            <ClosetTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader label="LOADING DIGITAL CLOSET" error={workspace.fullError} onRetry={workspace.retryFull} />
          )
        )}
        {tab === "queues" && (
          workspace.fullReady ? (
            <QueuesTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader label="LOADING QUEUES" error={workspace.fullError} onRetry={workspace.retryFull} />
          )
        )}
        {tab === "config" && (
          workspace.fullReady ? (
            <ConfigTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader label="LOADING SETTINGS" error={workspace.fullError} onRetry={workspace.retryFull} />
          )
        )}
      </main>

      {/* === [4] 30-Second Taste Calibrator Overlay === */}
      {props.calibratorState.open && (
        <TasteCalibratorModal
          open={props.calibratorState.open}
          initialLane={props.calibratorState.initialLane}
          tasteProfile={config.tasteProfile}
          archivedCount={archivedCombinations.length}
          onClose={() => setCalibratorState({ open: false })}
          onCompleted={async (res) => {
            workspace.invalidate();
            workspace.applyOptimistic((prev) => ({
              ...prev,
              config: { ...prev.config, tasteProfile: res.tasteProfile },
              formalityAudit: res.audit || prev.formalityAudit,
              calibrationOverview: res.calibrationOverview || prev.calibrationOverview,
            }));
            await workspace.refreshForMutation(
              "submit_taste_calibration",
              res as unknown as Record<string, unknown>
            );
            notify(`Taste calibrated: ${res.archetype}`, { tone: "done", category: "TASTE" });
          }}
        />
      )}
    </div>
  );
}

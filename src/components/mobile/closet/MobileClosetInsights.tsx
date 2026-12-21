"use client";

import React from "react";
import dynamic from "next/dynamic";
import { SIM_PRESETS } from "@/components/closet/simulator-presets";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import type { useClosetController, useClosetWorkspaceActions } from "@/hooks/useClosetController";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";

/**
 * @module components/mobile/closet/MobileClosetInsights
 *
 * OWNS:
 *   `<768px` Closet `GAPS & SIM` sub-panel lazily mounting `ClosetAnalyticsTab`
 *   and `ClosetSimulatorTab` over the shared `useClosetController` state.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileClosetView.tsx`
 *   - Siblings: `ClosetAnalyticsTab.tsx`, `ClosetSimulatorTab.tsx`, `useClosetController`
 *
 * INVARIANTS & TRAPS:
 *   - Keeps both desktop analytics/simulator sub-tabs behind `next/dynamic` so initial mobile Closet load only pulls the 2-up grid.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Preset simulation fails to switch tab -> `triggerPresetSimulation()` callback below
 */

const ClosetAnalyticsTab = dynamic(
  () => import("@/components/closet/ClosetAnalyticsTab").then((m) => m.ClosetAnalyticsTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING ANALYTICS" /> }
);
const ClosetSimulatorTab = dynamic(
  () => import("@/components/closet/ClosetSimulatorTab").then((m) => m.ClosetSimulatorTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING SIMULATOR" /> }
);

export function MobileClosetInsights({
  ctx,
  ctrl,
  actions,
  insightsMode,
  setInsightsMode,
}: {
  ctx: WorkspacePanelContext;
  ctrl: ReturnType<typeof useClosetController>;
  actions: ReturnType<typeof useClosetWorkspaceActions>;
  insightsMode: "analytics" | "simulator";
  setInsightsMode: (m: "analytics" | "simulator") => void;
}) {
  const { openLightbox } = useImageLightbox();
  const { state, route, navigate } = ctx;
  const garments = state.garments;

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]">
        <button
          type="button"
          aria-pressed={insightsMode === "analytics"}
          onClick={() => setInsightsMode("analytics")}
          className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
            insightsMode === "analytics" ? "is-active" : ""
          }`}
        >
          ORPHANS &amp; CPW
        </button>
        <button
          type="button"
          aria-pressed={insightsMode === "simulator"}
          onClick={() => setInsightsMode("simulator")}
          className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
            insightsMode === "simulator" ? "is-active" : ""
          }`}
        >
          PURCHASE SIM
        </button>
      </div>

      {insightsMode === "analytics" ? (
        <ClosetAnalyticsTab
          analytics={ctrl.analytics}
          analyticsLoading={ctrl.analyticsLoading}
          analyticsTab={route.closetAnalytics}
          fetchAnalytics={ctrl.fetchAnalytics}
          filteredOrphans={ctrl.filteredOrphans}
          garments={garments}
          onPinToToday={actions.handlePinToToday}
          onUpdateGarmentPrice={actions.handleUpdateGarmentPrice}
          openLightbox={openLightbox}
          orphanFilter={ctrl.orphanFilter}
          priceEditId={ctrl.priceEditId}
          priceEditVal={ctrl.priceEditVal}
          savingPrice={ctrl.savingPrice}
          setAnalyticsTab={(t) => navigate({ closetAnalytics: t })}
          setOrphanFilter={ctrl.setOrphanFilter}
          setPriceEditId={ctrl.setPriceEditId}
          setPriceEditVal={ctrl.setPriceEditVal}
          setSavingPrice={ctrl.setSavingPrice}
          triggerPresetSimulation={(presetKey) => {
            const found = SIM_PRESETS.find((p) => p.presetKey === presetKey) || SIM_PRESETS[0];
            ctrl.setScreenshotProfile(null);
            ctrl.setSimForm(found);
            setInsightsMode("simulator");
            void ctrl.runSimulation(found);
          }}
        />
      ) : (
        <ClosetSimulatorTab
          dragActive={ctrl.dragActive}
          extractingPhoto={ctrl.extractingPhoto}
          garments={garments}
          handleScreenshotFile={ctrl.handleScreenshotFile}
          openLightbox={openLightbox}
          runSimulation={ctrl.runSimulation}
          screenshotProfile={ctrl.screenshotProfile}
          setDragActive={ctrl.setDragActive}
          setScreenshotProfile={ctrl.setScreenshotProfile}
          setShowCustomBuilder={ctrl.setShowCustomBuilder}
          setSimForm={ctrl.setSimForm}
          showCustomBuilder={ctrl.showCustomBuilder}
          simForm={ctrl.simForm}
          simLoading={ctrl.simLoading}
          simResult={ctrl.simResult}
          simulatorRef={ctrl.simulatorRef}
        />
      )}
    </div>
  );
}

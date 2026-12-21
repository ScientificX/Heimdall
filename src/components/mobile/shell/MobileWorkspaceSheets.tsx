"use client";

import React from "react";
import dynamic from "next/dynamic";
import { MobileArchivedLoadingSheet } from "@/components/mobile/shell/MobileArchivedLoadingSheet";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { transitionMobileDialog } from "@/hooks/dialog-transition";
import { CALIBRATION_LANE_META, resolveStyleLane } from "@/shared/taste-lanes";
import type { CalibrationLaneId, DailyForecastSummary, Garment } from "@/types";

/**
 * @module components/mobile/shell/MobileWorkspaceSheets
 *
 * OWNS:
 *   Dynamic bottom sheets and full-screen overlays mounted by `MobileWorkspace`
 *   (Occasion, Weather, SYS menu, Archived drawer/loader, and Taste Calibrator).
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx`
 *   - Siblings: `./MobileArchivedLoadingSheet.tsx`, `transitionMobileDialog` (`@/hooks/dialog-transition`)
 *
 * INVARIANTS & TRAPS:
 *   - Never value-import `*Sheet.tsx` files here; keep every sheet behind `next/dynamic` so mobile tab chunks stay isolated.
 *   - All sheet-to-sheet handoffs (`SYS -> Calibrator`, `Occasion -> Compare/Archived`) must route through `transitionMobileDialog()`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Opening Calibrator from SYS immediately closes -> `transitionMobileDialog()` call below
 *   - Archived drawer shows loader forever -> `workspace.fullReady` / `workspace.retryFull`
 */

const MobileOccasionSheet = dynamic(() =>
  import("@/components/mobile/today/sheets/MobileOccasionSheet").then((m) => m.MobileOccasionSheet)
);
const MobileWeatherSheet = dynamic(() =>
  import("@/components/mobile/today/sheets/MobileWeatherSheet").then((m) => m.MobileWeatherSheet)
);
const MobileSystemSheet = dynamic(() =>
  import("@/components/mobile/shell/MobileSystemSheet").then((m) => m.MobileSystemSheet)
);
const ArchivedQueuePanel = dynamic(() =>
  import("@/components/queues/ArchivedQueuePanel").then((m) => m.ArchivedQueuePanel)
);
const TasteCalibratorModal = dynamic(() =>
  import("@/components/taste/TasteCalibratorModal").then((m) => m.TasteCalibratorModal)
);

export function MobileWorkspaceSheets({
  ctx,
  byId,
  todayWeather,
  todayOutfitsTotal,
  occasionOpen,
  setOccasionOpen,
  weatherOpen,
  setWeatherOpen,
  sysOpen,
  setSysOpen,
  shuffledOrder,
  setShuffledOrder,
  shortlistCount,
  toggleShuffle,
  tempOverride,
  setTempOverride,
  rainOverride,
  setRainOverride,
  garmentsCount,
  retagQueueCount,
  isTasteCalibrated,
  calibratorState,
  onToggleScopeFeature,
  onSignOut,
}: {
  ctx: WorkspacePanelContext;
  byId: Map<string, Garment>;
  todayWeather: DailyForecastSummary | null;
  todayOutfitsTotal: number;
  occasionOpen: boolean;
  setOccasionOpen: (open: boolean) => void;
  weatherOpen: boolean;
  setWeatherOpen: (open: boolean) => void;
  sysOpen: boolean;
  setSysOpen: (open: boolean) => void;
  shuffledOrder: string[] | null;
  setShuffledOrder: (next: string[] | null) => void;
  shortlistCount: number;
  toggleShuffle: () => void;
  tempOverride: string;
  setTempOverride: (v: string) => void;
  rainOverride: "" | "true" | "false";
  setRainOverride: (v: "" | "true" | "false") => void;
  garmentsCount: number;
  retagQueueCount: number;
  isTasteCalibrated: boolean;
  calibratorState: { open: boolean; initialLane?: CalibrationLaneId };
  onToggleScopeFeature: (key: "includeIncomingOrders" | "wishlistPreview") => void;
  onSignOut: () => Promise<void>;
}) {
  const {
    state,
    route,
    mode,
    theme,
    toggleTheme,
    navigate,
    notify,
    postAction,
    workspace,
    actions,
    setCalibratorState,
  } = ctx;
  const { config } = state;
  const todayOutfits = state.todayOutfits ?? workspace.todayOutfits;
  const archivedCombinations = state.archivedCombinations || [];
  const isAdmin = state.currentUser?.role === "admin";
  const bakeQueueCount = state.bakeQueue?.length || 0;

  return (
    <>
      {/* === [1] Occasion & Board Filter Sheet === */}
      {occasionOpen && (
        <MobileOccasionSheet
          open={occasionOpen}
          onClose={() => setOccasionOpen(false)}
          mode={mode}
          outfits={todayOutfits}
          totalBoardCount={todayOutfitsTotal}
          subVibe={route.vibe}
          lookbookOnly={route.photosOnly}
          isShuffled={shuffledOrder !== null}
          shortlistCount={shortlistCount}
          archivedCount={archivedCombinations.length}
          onSelectMode={(nextMode) => {
            setShuffledOrder(null);
            navigate({ mode: nextMode, vibe: "all", outfit: null, look: 1 });
          }}
          onSelectSubVibe={(nextVibe) => {
            workspace.ensureBoard();
            navigate({ vibe: nextVibe, outfit: null, look: 1 });
          }}
          onToggleLookbookOnly={() => {
            workspace.ensureBoard();
            navigate({ photosOnly: !route.photosOnly, outfit: null, look: 1 });
          }}
          onToggleShuffle={toggleShuffle}
          onOpenCompare={() =>
            transitionMobileDialog(
              () => setOccasionOpen(false),
              () => navigate({ view: "deck", compare: true })
            )
          }
          onOpenArchived={() =>
            transitionMobileDialog(
              () => setOccasionOpen(false),
              () => navigate({ archivedOpen: true })
            )
          }
        />
      )}

      {/* === [2] Commute Weather & Thermal Feedback Sheet === */}
      {weatherOpen && (
        <MobileWeatherSheet
          open={weatherOpen}
          onClose={() => setWeatherOpen(false)}
          city={config.location.city}
          thermalOffsetC={config.location.thermalOffsetC}
          todayWeather={todayWeather}
          tempOverride={tempOverride}
          rainOverride={rainOverride}
          onTempOverrideChange={setTempOverride}
          onCycleRainOverride={() =>
            setRainOverride(
              rainOverride === "true" ? "false" : rainOverride === "false" ? "" : "true"
            )
          }
          onResetOverrides={() => {
            setTempOverride("");
            setRainOverride("");
          }}
          onThermalFeedback={(val, lbl) => {
            void postAction(
              { action: "thermal_feedback", feedback: val },
              `Thermal calibration updated (${lbl})`
            );
          }}
        />
      )}

      {/* === [3] SYS Pipelines, Scope & Settings Sheet === */}
      {sysOpen && (
        <MobileSystemSheet
          open={sysOpen}
          onClose={() => setSysOpen(false)}
          theme={theme}
          onToggleTheme={toggleTheme}
          isAdmin={isAdmin}
          onOpenQueues={() => {
            setSysOpen(false);
            navigate({ tab: "queues" }, { scrollTop: true });
          }}
          onOpenConfig={() => {
            setSysOpen(false);
            navigate({ tab: "config" }, { scrollTop: true });
          }}
          onOpenCalibrator={() =>
            transitionMobileDialog(
              () => setSysOpen(false),
              () => setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) })
            )
          }
          onSignOut={() => void onSignOut()}
          includeIncomingOrders={config.features.includeIncomingOrders}
          wishlistPreview={config.features.wishlistPreview}
          onToggleIncomingOrders={() => onToggleScopeFeature("includeIncomingOrders")}
          onToggleWishlistPreview={() => onToggleScopeFeature("wishlistPreview")}
          displayName={state.currentUser?.displayName || "HEIMDALL"}
          role={state.currentUser?.role || "member"}
          garmentCount={garmentsCount}
          lookbookCount={state.lookbooksCount}
          bakeQueueCount={bakeQueueCount}
          archivedCount={archivedCombinations.length}
          retagCount={retagQueueCount}
          activeLaneLabel={CALIBRATION_LANE_META[resolveStyleLane(mode)].label}
          isTasteCalibrated={isTasteCalibrated}
        />
      )}

      {/* === [4] Archived Drawer & Taste Calibrator === */}
      {route.tab === "today" &&
        route.archivedOpen &&
        (workspace.fullReady ? (
          <ArchivedQueuePanel
            items={archivedCombinations}
            garmentsById={byId}
            studioCutoutDefault={config.features.studioCutoutView}
            variant="drawer"
            onClose={() => navigate({ archivedOpen: false })}
            onOpenFullHub={() =>
              navigate(
                { tab: "queues", queueView: "archived", archivedOpen: false },
                { scrollTop: true }
              )
            }
            onRestore={actions.handleRestoreArchived}
            onRestoreAll={actions.handleRestoreAllArchived}
            onUpdateReason={actions.handleUpdateArchivedReason}
          />
        ) : (
          <MobileArchivedLoadingSheet
            error={workspace.fullError}
            onRetry={workspace.retryFull}
            onClose={() => navigate({ archivedOpen: false })}
          />
        ))}

      {calibratorState.open && (
        <TasteCalibratorModal
          open={calibratorState.open}
          initialLane={calibratorState.initialLane}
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
    </>
  );
}

"use client";

import React, { useMemo } from "react";
import { QueuesHubView } from "@/components/queues/QueuesHubView";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import type { DirectImgenMode } from "@/types";

/**
 * @module components/workspace/tabs/QueuesTabPanel
 * OWNS: Tab wrapper binding `WorkspacePanelContext` to `QueuesHubView` (archived, bake, calibration, re-tag).
 * COLLABORATORS: `@/components/queues/QueuesHubView`, `./workspace-panel-context`
 * INVARIANTS & TRAPS: Shared between desktop `[05] QUEUES` and mobile `SYS // QUEUES`.
 * DEBUG TRIAGE: Sub-tab ignores `?queue=` param -> `ctx.route.queueView` mapping.
 */

export function QueuesTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const {
    state,
    route,
    navigate,
    notify,
    postAction,
    workspace,
    actions,
    setCalibratorState,
    flushingProgress,
  } = ctx;
  const config = state.config;
  const isAdmin = state.currentUser?.role === "admin";
  const liveGatewayReady = Boolean(state.liveGatewayReady);
  const adminDirectImgenMode: DirectImgenMode = isAdmin
    ? state.adminDirectImgenMode || "auto"
    : "live_gateway";
  const antigravityBridge = state.antigravityBridge || { connected: false };
  const antigravityJobs = state.antigravityJobs || [];
  const activeBakingHashes = state.activeBakingHashes || [];
  const archivedCombinations = state.archivedCombinations || [];
  const byId = useMemo(
    () => new Map((state.garments || []).map((g) => [g.id, g])),
    [state.garments]
  );
  const laundryPendingCount = useMemo(
    () => (state.garments || []).filter((g) => g.laundryState !== "clean_ready").length,
    [state.garments]
  );
  const canDirectRender =
    config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected);

  return (
    <QueuesHubView
      queueView={route.queueView}
      onQueueViewChange={(qv) => navigate({ queueView: qv })}
      archivedCombinations={archivedCombinations}
      bakeQueue={state.bakeQueue || []}
      retagQueue={state.retagQueue}
      garmentsById={byId}
      tasteProfile={config.tasteProfile}
      calibrationOverview={state.calibrationOverview}
      studioCutoutDefault={config.features.studioCutoutView}
      liveGenEnabled={config.features.liveLookbookGeneration}
      liveGatewayReady={liveGatewayReady}
      isAdmin={isAdmin}
      adminDirectImgenMode={adminDirectImgenMode}
      flushingProgress={flushingProgress}
      canDirectRender={canDirectRender}
      laundryPendingCount={laundryPendingCount}
      antigravityBridge={antigravityBridge}
      antigravityJobs={antigravityJobs}
      activeBakingHashes={activeBakingHashes}
      onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
      onLookbooksGenerated={async () => {
        workspace.invalidate();
        notify("New 9:16 triptych lookbooks saved to MediaStore!", {
          tone: "done",
          category: "LOOKBOOK",
        });
        await workspace.fetchFullState();
      }}
      onRetagCompleted={async () => {
        workspace.invalidate();
        await workspace.fetchFullState();
      }}
      onResetTasteCalibration={actions.handleResetTasteCalibration}
      onRestoreArchived={actions.handleRestoreArchived}
      onRestoreAllArchived={actions.handleRestoreAllArchived}
      onUpdateArchivedReason={actions.handleUpdateArchivedReason}
      onRemoveBakeQueueItem={async (signatureHash, clearAll) => {
        await postAction(
          { action: "remove_bake_queue_item", signatureHash, clearAll },
          clearAll ? "Cleared Bake Queue" : "Removed item from Bake Queue",
          (prev) => ({
            ...prev,
            bakeQueue: clearAll
              ? []
              : prev.bakeQueue.filter((q) => q.signatureHash !== signatureHash),
          })
        );
      }}
      onArchiveBakeQueueItem={actions.handleArchiveBakeQueueItem}
      onRenderBakeQueueItemLive={actions.handleRenderBakeQueueItemLive}
      onFlushBakeQueue={actions.handleFlushBakeQueue}
      onBrowseDeckCutouts={() =>
        navigate(
          { tab: "today", view: "deck", photosOnly: false, outfit: null, look: 1 },
          { scrollTop: true }
        )
      }
      onOpenLaundryHub={() => navigate({ tab: "laundry" }, { scrollTop: true })}
      onOpenGatewayConfig={() => navigate({ tab: "config" }, { scrollTop: true })}
    />
  );
}

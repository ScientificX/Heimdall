"use client";

import React from "react";
import { WeekAndTripView } from "@/components/planner/WeekAndTripView";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";

/**
 * @module components/workspace/tabs/WeekTabPanel
 * OWNS: Tab wrapper binding `WorkspacePanelContext` to desktop `WeekAndTripView`.
 * COLLABORATORS: `@/components/planner/WeekAndTripView`, `./workspace-panel-context`
 * INVARIANTS & TRAPS: Mounted only after `workspace.weekReady` resolves.
 * DEBUG TRIAGE: 5-day planner stuck loading -> check `workspace.weekError` in `DesktopWorkspace`.
 */

export function WeekTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, actions } = ctx;
  const config = state.config;
  const isAdmin = state.currentUser?.role === "admin";
  const antigravityBridge = state.antigravityBridge || { connected: false };
  const canDirectRender =
    config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected);
  const bakeQueueHashes = (state.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state.activeBakingHashes || [];

  return (
    <WeekAndTripView
      weekPlan={state.weekPlan}
      studioCutoutDefault={config.features.studioCutoutView}
      liveGenEnabled={config.features.liveLookbookGeneration}
      canDirectRender={canDirectRender}
      bakeQueueHashes={bakeQueueHashes}
      activeBakingHashes={activeBakingHashes}
      onArchiveOutfit={actions.handleArchiveOutfit}
      onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
      onDirectRender={actions.handleGenerateLiveLookbook}
      onRegenerateOutfit={actions.handleRegenerateOutfit}
      onDeleteLookbook={actions.handleDeleteLookbook}
      onQueueForBake={actions.handleQueueForBake}
    />
  );
}

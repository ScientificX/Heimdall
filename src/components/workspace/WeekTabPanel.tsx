"use client";

import React from "react";
import { WeekAndTripView } from "@/components/planner/WeekAndTripView";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";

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

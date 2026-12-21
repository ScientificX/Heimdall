"use client";

import React from "react";
import { ClosetAndSimulator } from "@/components/closet/ClosetAndSimulator";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useClosetWorkspaceActions } from "@/hooks/useClosetController";

/**
 * @module components/workspace/tabs/ClosetTabPanel
 *
 * OWNS:
 *   Desktop `CLOSET` tab adapter binding `WorkspacePanelContext` URL filters and
 *   mutations into `ClosetAndSimulator` via `useClosetWorkspaceActions`.
 *
 * COLLABORATORS:
 *   - Upstream: `WorkspacePanelContext`, `useClosetWorkspaceActions`
 *   - Siblings: `ClosetAndSimulator.tsx`, `DesktopWorkspace.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Keeps search updates `replace: true` so typing does not spam browser history.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Pinning piece to Today lands in wrong DayMode -> `useClosetWorkspaceActions()` (`@/hooks/useClosetController`)
 */
export function ClosetTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, route, navigate, setCalibratorState } = ctx;
  const {
    handlePinToToday,
    handleQuickLaundry,
    handleUpdateGarmentPrice,
    handleMarkIncomingDelivered,
    handleUploaded,
  } = useClosetWorkspaceActions(ctx, "desktop");

  return (
    <ClosetAndSimulator
      garments={state.garments}
      retagQueue={state.retagQueue}
      studioCutoutDefault={state.config.features.studioCutoutView}
      stylePack={state.config.userProfile.stylePack}
      query={route.closetQuery}
      onQueryChange={(q) => navigate({ closetQuery: q }, { replace: true })}
      catFilter={route.closetCat}
      onCatFilterChange={(c) => navigate({ closetCat: c })}
      statusFilter={route.closetStatus}
      onStatusFilterChange={(s) => navigate({ closetStatus: s })}
      analyticsTab={route.closetAnalytics}
      onAnalyticsTabChange={(t) => navigate({ closetAnalytics: t })}
      onPinToToday={handlePinToToday}
      onQuickLaundry={handleQuickLaundry}
      onUpdateGarmentPrice={handleUpdateGarmentPrice}
      onMarkIncomingDelivered={handleMarkIncomingDelivered}
      onUploaded={handleUploaded}
      onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
    />
  );
}

"use client";

import React from "react";
import dynamic from "next/dynamic";
import { WorkspaceBootFrame } from "@/components/today/WorkspaceBootFrame";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { JobsPollerProvider } from "@/hooks/useJobsPoller";
import { useMobileViewport } from "@/hooks/useMobileViewport";
import { useWorkspaceOrchestrator } from "@/hooks/useWorkspaceOrchestrator";

/**
 * @module app/page
 *
 * OWNS:
 *   Root workspace viewport switchboard. Renders the synchronous SSR-safe
 *   `WorkspaceBootFrame` while `/api/state` boot resolves, then dynamically
 *   loads either `<MobileWorkspace />` (`<768px`) or `<DesktopWorkspace />`.
 *
 * COLLABORATORS:
 *   - Upstream: `useWorkspaceOrchestrator` (`@/hooks/useWorkspaceOrchestrator`), `useMobileViewport`
 *   - Siblings: dynamic `MobileWorkspace`, dynamic `DesktopWorkspace`, `JobsPollerProvider`
 *
 * INVARIANTS & TRAPS:
 *   - Keep `useMobileViewport()` and `<MobileWorkspace` directly in this file (`tests/invariants/mobile-experience.test.ts`).
 *   - Keep synchronous `<WorkspaceBootFrame />` return when `!state` (`scripts/verify/first-paint.mjs` Gate 1).
 *   - Both workspace trees stay `next/dynamic`-loaded so desktop never fetches mobile stage chunks and vice versa.
 *
 * TRIAGE SWITCHBOARD (When X breaks -> open Y):
 *   - Staged boot waterfall, polling, tickets, `postAction` -> `@/hooks/useWorkspaceOrchestrator.ts`
 *   - `<768px` Field Edition views & sheets -> `@/components/mobile/shell/MobileWorkspace.tsx`
 *   - `>=768px` command bar, Today, & tabs -> `@/components/workspace/DesktopWorkspace.tsx`
 *   - Initial skeleton shell -> `@/components/today/WorkspaceBootFrame.tsx`
 */

const MobileWorkspace = dynamic(
  () => import("@/components/mobile/shell/MobileWorkspace").then((m) => m.MobileWorkspace),
  {
    loading: () => (
      <div className="min-h-[100dvh] bg-[var(--bg-canvas)] flex items-center justify-center p-4">
        <HeimdallModuleLoader compact label="MOUNTING MOBILE WORKSPACE" detail="DEFERRED SHELL CHUNK" />
      </div>
    ),
  }
);

const DesktopWorkspace = dynamic(
  () => import("@/components/workspace/DesktopWorkspace").then((m) => m.DesktopWorkspace),
  {
    loading: () => (
      <div className="min-h-screen bg-[var(--bg-canvas)] flex items-center justify-center p-6">
        <HeimdallModuleLoader compact label="MOUNTING WORKSPACE" detail="DEFERRED SHELL CHUNK" />
      </div>
    ),
  }
);

export default function HomePage() {
  const isMobile = useMobileViewport();
  const ws = useWorkspaceOrchestrator({ isMobile });

  if (!ws.state || !ws.panelContext) {
    return (
      <WorkspaceBootFrame
        route={ws.route}
        navigate={ws.navigate}
        theme={ws.theme}
        onToggleTheme={ws.toggleTheme}
        error={ws.workspace.bootError}
        onRetry={ws.workspace.retryBoot}
        routeReady={ws.routeReady}
      />
    );
  }

  return (
    <JobsPollerProvider value={ws.jobsPoller}>
      {isMobile ? (
        <MobileWorkspace
          ctx={ws.panelContext}
          tickets={ws.tickets}
          onDismissTicket={ws.dismissTicket}
          tempOverride={ws.tempOverride}
          setTempOverride={ws.setTempOverride}
          rainOverride={ws.rainOverride}
          setRainOverride={ws.setRainOverride}
          awaitingConfigDefault={ws.awaitingConfigDefault}
          missingCoreSlots={ws.missingCoreSlots}
          garmentsCount={ws.garmentsCount}
          hasCasualFallbackOutfits={ws.hasCasualFallbackOutfits}
          hasFallbackTaggedInCloset={ws.hasFallbackTaggedInCloset}
          retagQueueCount={ws.retagQueueCount}
          canDirectRender={ws.canDirectRender}
          bakeQueueHashes={ws.bakeQueueHashes}
          activeBakingHashes={ws.activeBakingHashes}
          calibratorState={ws.calibratorState}
          onToggleLock={ws.toggleLock}
          onToggleScopeFeature={ws.toggleScopeFeature}
          onSignOut={ws.handleSignOut}
        />
      ) : (
        <DesktopWorkspace
          ctx={ws.panelContext}
          tickets={ws.tickets}
          onDismissTicket={ws.dismissTicket}
          todayOutfits={ws.todayOutfits}
          todayWeather={ws.todayWeather}
          todayOutfitsTotal={ws.todayOutfitsTotal}
          revalidating={ws.revalidating}
          byId={ws.byId}
          hamperCount={ws.hamperCount}
          totalQueueCount={ws.totalQueueCount}
          retagQueueCount={ws.retagQueueCount}
          garmentsCount={ws.garmentsCount}
          missingCoreSlots={ws.missingCoreSlots}
          hasCasualFallbackOutfits={ws.hasCasualFallbackOutfits}
          hasFallbackTaggedInCloset={ws.hasFallbackTaggedInCloset}
          awaitingConfigDefault={ws.awaitingConfigDefault}
          canDirectRender={ws.canDirectRender}
          bakeQueueHashes={ws.bakeQueueHashes}
          activeBakingHashes={ws.activeBakingHashes}
          weatherOpen={ws.weatherOpen}
          setWeatherOpen={ws.setWeatherOpen}
          filtersOpen={ws.filtersOpen}
          setFiltersOpen={ws.setFiltersOpen}
          tempOverride={ws.tempOverride}
          setTempOverride={ws.setTempOverride}
          rainOverride={ws.rainOverride}
          setRainOverride={ws.setRainOverride}
          calibratorState={ws.calibratorState}
          onToggleLock={ws.toggleLock}
          onToggleScopeFeature={ws.toggleScopeFeature}
          onSignOut={ws.handleSignOut}
        />
      )}
    </JobsPollerProvider>
  );
}

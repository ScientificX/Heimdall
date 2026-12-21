"use client";

import React, { useMemo } from "react";
import { ControlPlaneView } from "@/components/settings/ControlPlaneView";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";

/**
 * @module components/workspace/tabs/ConfigTabPanel
 * OWNS: Tab wrapper binding `WorkspacePanelContext` to `ControlPlaneView` (`[CFG]` / mobile `SYS // CFG`).
 * COLLABORATORS: `@/components/settings/ControlPlaneView`, `./workspace-panel-context`
 * INVARIANTS & TRAPS: Avoids passing stale config snapshots; reads directly from `ctx.state`.
 * DEBUG TRIAGE: Settings save fails to refresh workspace -> `onUpdateConfig` / `ctx.postAction`.
 */

export function ConfigTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const {
    state,
    navigate,
    theme,
    toggleTheme,
    postAction,
    workspace,
    actions,
    setCalibratorState,
  } = ctx;
  const config = state.config;
  const garments = state.garments;
  const archivedCombinations = state.archivedCombinations || [];
  const byId = useMemo(
    () => new Map((state.garments || []).map((g) => [g.id, g])),
    [state.garments]
  );

  return (
    <ControlPlaneView
      key={state.currentUser?.id ?? "anon"}
      currentUser={state.currentUser}
      instancePolicy={state.instancePolicy}
      profileRefUrl={state.profileRefUrl}
      onProfilePhotoChanged={async () => {
        await workspace.refreshFull();
      }}
      config={config}
      theme={theme}
      onToggleTheme={toggleTheme}
      hasGeminiKey={state.hasGeminiKey}
      todayLiveRendersCount={state.todayLiveRendersCount || 0}
      nightlyScheduler={state.nightlyScheduler}
      archivedCombinations={archivedCombinations}
      garmentsById={byId}
      studioCutoutDefault={config.features.studioCutoutView}
      lookbooksCount={state.lookbooksCount}
      garmentsCount={garments.length}
      formalityAudit={state.formalityAudit}
      calibrationOverview={state.calibrationOverview}
      onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
      onResetTasteCalibration={actions.handleResetTasteCalibration}
      onOpenQueuesHub={(qv) => navigate({ tab: "queues", queueView: qv }, { scrollTop: true })}
      onUpdateConfig={async (configPatch) => {
        await postAction(
          { action: "update_config", configPatch },
          "Saved to ./data/config.json!",
          (prev) => ({
            ...prev,
            config: {
              ...prev.config,
              ...configPatch,
              userProfile: {
                ...prev.config.userProfile,
                ...(configPatch.userProfile || {}),
              },
              features: { ...prev.config.features, ...(configPatch.features || {}) },
              location: { ...prev.config.location, ...(configPatch.location || {}) },
              integrations: {
                ...prev.config.integrations,
                ...(configPatch.integrations || {}),
                imageGen: {
                  ...prev.config.integrations.imageGen,
                  ...(configPatch.integrations?.imageGen || {}),
                },
              },
              logging: {
                ...prev.config.logging,
                ...(configPatch.logging || {}),
                opensearch: {
                  ...prev.config.logging.opensearch,
                  ...(configPatch.logging?.opensearch || {}),
                },
              },
              tasteProfile: {
                ...prev.config.tasteProfile,
                ...(configPatch.tasteProfile || {}),
                lanes: {
                  ...(prev.config.tasteProfile.lanes || {}),
                  ...(configPatch.tasteProfile?.lanes || {}),
                },
              },
            },
          })
        );
      }}
      onSaveApiKey={async (apiKey) => {
        await postAction(
          { action: "save_api_key", apiKey, keyType: "gemini", scope: "user" },
          apiKey.trim()
            ? "Saved personal Gemini API key (BYOK)"
            : "Cleared personal Gemini API key"
        );
      }}
      onProbeGateway={async () => {
        const res = await fetch("/api/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "probe_image_gateway", scope: "user" }),
        });
        return res.json();
      }}
      onRestoreArchived={actions.handleRestoreArchived}
      onRestoreAllArchived={actions.handleRestoreAllArchived}
      onUpdateArchivedReason={actions.handleUpdateArchivedReason}
    />
  );
}

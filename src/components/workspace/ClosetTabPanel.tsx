"use client";

import React, { useMemo } from "react";
import { ClosetAndSimulator } from "@/components/closet/ClosetAndSimulator";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";

export function ClosetTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, route, mode, navigate, notify, postAction, workspace, setCalibratorState } = ctx;
  const config = state.config;
  const garments = state.garments;
  const byId = useMemo(() => new Map(garments.map((g) => [g.id, g])), [garments]);

  return (
    <ClosetAndSimulator
      garments={garments}
      retagQueue={state.retagQueue}
      studioCutoutDefault={config.features.studioCutoutView}
      stylePack={config.userProfile.stylePack}
      query={route.closetQuery}
      onQueryChange={(q) => navigate({ closetQuery: q }, { replace: true })}
      catFilter={route.closetCat}
      onCatFilterChange={(c) => navigate({ closetCat: c })}
      statusFilter={route.closetStatus}
      onStatusFilterChange={(s) => navigate({ closetStatus: s })}
      analyticsTab={route.closetAnalytics}
      onAnalyticsTabChange={(t) => navigate({ closetAnalytics: t })}
      onPinToToday={(id) => {
        const target = byId.get(id);
        let nextMode = mode;
        if (target) {
          if (
            !target.officeFriendly ||
            target.subcategory === "joggers_shorts" ||
            target.subcategory === "cargo_trousers"
          ) {
            nextMode = "casual_weekend";
          } else if (target.subcategory === "waistcoat" && mode === "casual_weekend") {
            nextMode = "sharp_tailoring";
          }
        }
        navigate(
          {
            tab: "today",
            mode: nextMode,
            view: "top5",
            locked: [id],
            vibe: "all",
            outfit: null,
            look: 1,
          },
          { scrollTop: true }
        );
        notify(
          `Pinned ${target?.name || "piece"} — showing best full-body lookbooks around it!`,
          { tone: "done", category: "CLOSET" }
        );
      }}
      onQuickLaundry={async (id, nextState) => {
        await postAction(
          { action: "update_garment", id, patch: { laundryState: nextState } },
          nextState === "in_hamper" ? "Moved to hamper" : "Marked clean & ready",
          (prev) => ({
            ...prev,
            garments: prev.garments.map((g) =>
              g.id === id ? { ...g, laundryState: nextState } : g
            ),
          })
        );
      }}
      onUpdateGarmentPrice={async (id, costEur) => {
        await postAction(
          { action: "update_garment", id, patch: { costEur } },
          `Updated price to €${costEur}`,
          (prev) => ({
            ...prev,
            garments: prev.garments.map((g) => (g.id === id ? { ...g, costEur } : g)),
          })
        );
      }}
      onMarkIncomingDelivered={async () => {
        await postAction(
          { action: "mark_incoming_delivered" },
          "Incoming orders moved to Owned Closet!",
          (prev) => ({
            ...prev,
            garments: prev.garments.map((g) =>
              g.status === "incoming" ? { ...g, status: "owned" } : g
            ),
          })
        );
      }}
      onUploaded={async () => {
        workspace.invalidate();
        notify("Wardrobe updated!", { tone: "done", category: "CLOSET" });
        await workspace.fetchFullState();
      }}
      onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
    />
  );
}

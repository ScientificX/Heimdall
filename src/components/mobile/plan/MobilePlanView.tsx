"use client";

import React, { useState } from "react";
import dynamic from "next/dynamic";
import { MobileAgendaRow } from "@/components/mobile/plan/MobileAgendaRow";
import { MobileTripCapsulePanel } from "@/components/mobile/plan/MobileTripCapsulePanel";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import type { DailyForecastSummary, DayMode, ScoredOutfit } from "@/types";

/**
 * @module components/mobile/plan/MobilePlanView
 *
 * OWNS:
 *   `<768px` `PLAN` tab (`tab === "week"`) switching between the 5-Day Vertical
 *   Dispatch Agenda and the Trip Capsule solver, plus lazy Dossier inspection.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `./MobileAgendaRow.tsx`, `./MobileTripCapsulePanel.tsx`, dynamic `../today/MobileOutfitDossierSheet.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - `MobileOutfitDossierSheet` is loaded via `next/dynamic` so PLAN does not statically pull Dossier sheet code into its chunk.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Clicking a day row shows stale lookbook image -> `resolveLiveOutfit()`
 *   - Trip capsule solver errors -> `./MobileTripCapsulePanel.tsx`
 */

const MobileOutfitDossierSheet = dynamic(() =>
  import("@/components/mobile/today/dossier/MobileOutfitDossierSheet").then(
    (m) => m.MobileOutfitDossierSheet
  )
);

export function MobilePlanView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, actions } = ctx;
  const config = state.config;
  const isAdmin = state.currentUser?.role === "admin";
  const antigravityBridge = state.antigravityBridge || { connected: false };
  const canDirectRender =
    config.features.liveLookbookGeneration || (isAdmin && antigravityBridge.connected);
  const bakeQueueHashes = (state.bakeQueue || []).map((q) => q.signatureHash);
  const activeBakingHashes = state.activeBakingHashes || [];
  const studioCutoutDefault = config.features.studioCutoutView;

  const [subTab, setSubTab] = useState<"week" | "trip">("week");
  const [selectedLook, setSelectedLook] = useState<{
    outfit: ScoredOutfit;
    prefix: string;
    rank: number;
  } | null>(null);

  function resolveLiveOutfit(raw: ScoredOutfit | null): ScoredOutfit | null {
    if (!raw) return null;
    return (
      state.todayOutfits?.find((o) => o.signatureHash === raw.signatureHash) ??
      state.weekPlan.find((d) => d.outfit?.signatureHash === raw.signatureHash)?.outfit ??
      raw
    );
  }

  return (
    <div className="space-y-2.5">
      {/* === [1] 2-Way Planner Mode Switch === */}
      <div
        role="tablist"
        aria-label="Planner mode"
        className="grid grid-cols-2 gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "week"}
          onClick={() => setSubTab("week")}
          className="tab-secondary tap min-h-[44px] px-3 text-[0.6875rem] font-bold uppercase tracking-[0.06em]"
        >
          [01] 5-DAY HORIZON
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "trip"}
          onClick={() => setSubTab("trip")}
          className="tab-secondary tap min-h-[44px] px-3 text-[0.6875rem] font-bold uppercase tracking-[0.06em]"
        >
          [02] TRIP CAPSULE
        </button>
      </div>

      {/* === [2] 5-Day Vertical Dispatch Agenda or Trip Capsule Panel === */}
      {subTab === "week" ? (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] px-0.5">
            <span>ANTI-REPEAT ROTATION</span>
            <span>TAP DAY -&gt; DOSSIER</span>
          </div>

          <div className="swiss-grid border border-[var(--border-strong)]">
            {state.weekPlan.map(
              (
                entry: {
                  day: DailyForecastSummary;
                  mode: DayMode;
                  outfit: ScoredOutfit | null;
                },
                idx: number
              ) => {
                const code = `D${String(idx + 1).padStart(2, "0")} · ${entry.day.dayName
                  .slice(0, 3)
                  .toUpperCase()}`;
                return (
                  <MobileAgendaRow
                    key={entry.day.date}
                    code={code}
                    subDate={entry.day.date.slice(5)}
                    tempC={entry.day.effectiveTempC}
                    rainRisk={entry.day.commuteRainRisk}
                    mode={entry.mode}
                    outfit={entry.outfit}
                    highlightFirst={idx === 0}
                    studioCutoutDefault={studioCutoutDefault}
                    onSelect={
                      entry.outfit
                        ? () =>
                            setSelectedLook({
                              outfit: entry.outfit!,
                              prefix: code,
                              rank: idx + 1,
                            })
                        : undefined
                    }
                  />
                );
              }
            )}
          </div>
        </section>
      ) : (
        <MobileTripCapsulePanel
          studioCutoutDefault={studioCutoutDefault}
          resolveLiveOutfit={resolveLiveOutfit}
          onSelectLook={setSelectedLook}
        />
      )}

      {/* === [3] Lazy Specimen Dossier Sheet === */}
      {selectedLook &&
        (() => {
          const resolvedOutfit = resolveLiveOutfit(selectedLook.outfit) ?? selectedLook.outfit;
          return (
            <MobileOutfitDossierSheet
              open={Boolean(selectedLook)}
              onClose={() => setSelectedLook(null)}
              outfit={resolvedOutfit}
              rank={selectedLook.rank}
              headerPrefix={selectedLook.prefix}
              showStagePeekHint={false}
              studioCutoutDefault={studioCutoutDefault}
              liveGenEnabled={config.features.liveLookbookGeneration}
              canDirectRender={canDirectRender}
              isQueuedForBake={bakeQueueHashes.includes(resolvedOutfit.signatureHash)}
              isBakingInAntigravity={activeBakingHashes.includes(resolvedOutfit.signatureHash)}
              onWearOutfit={actions.handleWearOutfit}
              onFeedback={actions.handleFeedback}
              onArchiveOutfit={actions.handleArchiveOutfit}
              onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
              onDirectRender={actions.handleGenerateLiveLookbook}
              onRegenerateOutfit={actions.handleRegenerateOutfit}
              onDeleteLookbook={actions.handleDeleteLookbook}
              onQueueForBake={actions.handleQueueForBake}
            />
          );
        })()}
    </div>
  );
}

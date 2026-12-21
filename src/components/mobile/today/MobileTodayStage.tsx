"use client";

import React from "react";
import dynamic from "next/dynamic";
import { MobileStageActionDock } from "@/components/mobile/today/stage/MobileStageActionDock";
import { MobileStageBootSkeleton } from "@/components/mobile/today/stage/MobileStageBootSkeleton";
import { MobileStageMicroBars } from "@/components/mobile/today/stage/MobileStageMicroBars";
import { MobileStagePlate } from "@/components/mobile/today/stage/MobileStagePlate";
import {
  MobileEmptyStageState,
  MobileFocusedUnavailableState,
} from "@/components/mobile/today/stage/MobileStageRecoveryStates";
import { useMobileStageController } from "@/components/mobile/today/useMobileStageController";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { resolveVirtualStageWindow } from "@/shared/mobile-stage";
import { extractOutfitPieces, getSubVibesForMode } from "@/shared/sub-vibes";

/**
 * @module components/mobile/today/MobileTodayStage
 *
 * OWNS:
 *   Zero-scroll `100dvh` Contact-Sheet Stage shell (`<768px` Today) composing
 *   micro-bars, virtualized film-rebate plate, 3-cell action dock, and dynamic
 *   Dossier/Compare sheets.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx`
 *   - Siblings: `./useMobileStageController.ts`, `./MobileStagePlate.tsx`, `./MobileStageActionDock.tsx`, `./MobileStageMicroBars.tsx`, `./MobileStageRecoveryStates.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Never statically import `MobileOutfitDossierSheet` or `MobileShortlistCompareSheet` here; both are `next/dynamic` so initial Today paint stays light.
 *   - Uses grouped `stageMeta`, `stageDeckState`, `stageCallbacks` instead of a 52-prop pass-through wall.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Slide index, prefetch, or queued `[SWAP]` bugs -> `./useMobileStageController.ts`
 *   - Deep-link unavailable card -> `./MobileStageRecoveryStates.tsx`
 *   - Portrait/cutout plate or caption -> `./MobileStagePlate.tsx`
 */

const MobileOutfitDossierSheet = dynamic(() =>
  import("@/components/mobile/today/dossier/MobileOutfitDossierSheet").then(
    (m) => m.MobileOutfitDossierSheet
  )
);
const MobileShortlistCompareSheet = dynamic(() =>
  import("@/components/mobile/today/sheets/MobileShortlistCompareSheet").then(
    (m) => m.MobileShortlistCompareSheet
  )
);

export interface MobileTodayStageMeta {
  modeLabel: string;
  awaitingConfigDefault: boolean;
  canRestoreFocusedArchive: boolean;
  showCalibratorPrompt: boolean;
  activeLaneShortLabel: string;
  garmentsCount: number;
  missingCoreSlots: string[];
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  retagQueueCount: number;
  archivedCount: number;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
}

export interface MobileTodayStageDeckState {
  shuffledOrder: string[] | null;
  shortlistHashes: string[];
}

export interface MobileTodayStageCallbacks {
  onToggleShortlistHash: (signatureHash: string) => void;
  onClearShortlist: () => void;
  onClearShuffle: () => void;
  onToggleLock: (id: string) => void;
  onOpenCalibrator: () => void;
  onDismissCalibratorPrompt: () => void;
}

export function MobileTodayStage({
  ctx,
  stageMeta,
  stageDeckState,
  stageCallbacks,
}: {
  ctx: WorkspacePanelContext;
  stageMeta: MobileTodayStageMeta;
  stageDeckState: MobileTodayStageDeckState;
  stageCallbacks: MobileTodayStageCallbacks;
}) {
  const { state, route, mode, workspace, actions, navigate } = ctx;
  const studioCutoutDefault = state.config.features.studioCutoutView;
  const liveGenEnabled = state.config.features.liveLookbookGeneration;

  const ctrl = useMobileStageController({
    ctx,
    shuffledOrder: stageDeckState.shuffledOrder,
    shortlistHashes: stageDeckState.shortlistHashes,
  });

  // === [1] Boot / Deck Waiting Skeleton ===
  if (route.view === "deck" && !ctrl.boardReady) {
    return (
      <MobileStageBootSkeleton
        mode={mode}
        modeLabel={stageMeta.modeLabel}
        phase="board"
        error={workspace.boardError}
        onRetry={workspace.retryBoard}
      />
    );
  }

  if (!ctrl.headReady || stageMeta.awaitingConfigDefault || ctrl.selection.kind === "focused_loading") {
    return (
      <MobileStageBootSkeleton
        mode={mode}
        modeLabel={stageMeta.modeLabel}
        phase={ctrl.selection.kind === "focused_loading" ? "board" : "head"}
        error={workspace.headError}
        onRetry={workspace.retryHead}
      />
    );
  }

  // === [2] Deep-Link Unavailable & Empty Recovery States ===
  if (ctrl.selection.kind === "focused_unavailable") {
    return (
      <MobileFocusedUnavailableState
        focused={ctrl.selection.focused}
        modeLabel={stageMeta.modeLabel}
        canRestoreFocusedArchive={stageMeta.canRestoreFocusedArchive}
        restoringFocused={ctrl.restoringFocused}
        setRestoringFocused={ctrl.setRestoringFocused}
        onRestoreArchived={actions.handleRestoreArchived}
        navigate={navigate}
      />
    );
  }

  if (ctrl.activeDeck.length === 0 && !ctrl.currentOutfit) {
    return (
      <MobileEmptyStageState
        hasFilterScope={route.vibe !== "all" || route.photosOnly || route.locked.length > 0}
        outfitsLength={ctrl.outfits.length}
        garmentsCount={stageMeta.garmentsCount}
        missingCoreSlots={stageMeta.missingCoreSlots}
        hasCasualFallbackOutfits={stageMeta.hasCasualFallbackOutfits}
        hasFallbackTaggedInCloset={stageMeta.hasFallbackTaggedInCloset}
        retagQueueCount={stageMeta.retagQueueCount}
        archivedCount={stageMeta.archivedCount}
        modeLabel={stageMeta.modeLabel}
        onClearShuffle={stageCallbacks.onClearShuffle}
        navigate={navigate}
      />
    );
  }

  const isFilteredScope = route.vibe !== "all" || route.photosOnly;
  const displayTotal = isFilteredScope
    ? ctrl.activeDeck.length
    : Math.max(ctrl.activeDeck.length, ctrl.totalOutfitsCount || ctrl.activeDeck.length);
  const activePieces = ctrl.currentOutfit ? extractOutfitPieces(ctrl.currentOutfit) : [];
  const virtualWin = resolveVirtualStageWindow(ctrl.resolvedIndex, ctrl.activeDeck.length, 2);
  const stageSlides =
    ctrl.isOffDeckFocus && ctrl.currentOutfit
      ? [ctrl.currentOutfit]
      : ctrl.activeDeck.length > 0
        ? ctrl.activeDeck
        : ctrl.currentOutfit
          ? [ctrl.currentOutfit]
          : [];
  const activeSubVibeDef =
    getSubVibesForMode(mode).find((s) => s.id === route.vibe) ?? getSubVibesForMode(mode)[0];

  return (
    <section className="flex-1 min-h-0 flex flex-col gap-1.5">
      {/* === [3] Conditional Micro-Bars (Calibrator, Deep-Link, Filters) === */}
      <MobileStageMicroBars
        showCalibratorPrompt={stageMeta.showCalibratorPrompt}
        activeLaneShortLabel={stageMeta.activeLaneShortLabel}
        selection={ctrl.selection}
        route={route}
        activeSubVibeDef={activeSubVibeDef}
        filterChips={ctrl.filterChips}
        shortlistedCount={ctrl.shortlistedOutfits.length}
        onOpenCalibrator={stageCallbacks.onOpenCalibrator}
        onDismissCalibratorPrompt={stageCallbacks.onDismissCalibratorPrompt}
        onToggleLock={stageCallbacks.onToggleLock}
        onClearShuffle={stageCallbacks.onClearShuffle}
        navigate={navigate}
      />

      {/* === [4] Full-Stage Darkroom Contact-Sheet Plate === */}
      <MobileStagePlate
        scrollerRef={ctrl.scrollerRef}
        stageSlides={stageSlides}
        activeDeckLength={ctrl.activeDeck.length}
        resolvedIndex={ctrl.resolvedIndex}
        activeHash={ctrl.activeHash}
        displayTotal={displayTotal}
        boardReady={ctrl.boardReady}
        isOffDeckFocus={ctrl.isOffDeckFocus}
        currentOutfit={ctrl.currentOutfit}
        virtualWin={virtualWin}
        lockedIds={route.locked}
        studioCutoutDefault={studioCutoutDefault}
        liveGenEnabled={liveGenEnabled}
        canDirectRender={stageMeta.canDirectRender}
        bakeQueueHashes={stageMeta.bakeQueueHashes}
        activeBakingHashes={stageMeta.activeBakingHashes}
        preferCutoutsHash={ctrl.preferCutoutsHash}
        setPreferCutoutsHash={ctrl.setPreferCutoutsHash}
        stageRenderBusyHash={ctrl.stageRenderBusyHash}
        setStageRenderBusyHash={ctrl.setStageRenderBusyHash}
        onSetActiveSlide={(idx, hash) => {
          ctrl.setActiveIdx(idx);
          ctrl.setActiveHash(hash);
        }}
        onStepToIndex={ctrl.stepToIndex}
        onEnsureBoard={workspace.ensureBoard}
        onOpenDossier={() => ctrl.setDossierOpen(true)}
        onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
        onQueueForBake={actions.handleQueueForBake}
      />

      {/* === [5] 3-Cell Hardware Trigger Row === */}
      {ctrl.currentOutfit && (
        <MobileStageActionDock
          outfit={ctrl.currentOutfit}
          piecesCount={activePieces.length}
          lockedCount={route.locked.length}
          dossierOpen={ctrl.dossierOpen}
          dockBusy={ctrl.dockBusy}
          setDockBusy={ctrl.setDockBusy}
          onOpenDossier={() => ctrl.setDossierOpen(true)}
          onWearOutfit={ctrl.handleStageWearOutfit}
        />
      )}

      {/* === [6] Dynamic Dossier & Shortlist Compare Sheets === */}
      {ctrl.dossierOpen && (
        <MobileOutfitDossierSheet
          open={ctrl.dossierOpen}
          onClose={() => ctrl.setDossierOpen(false)}
          outfit={ctrl.currentOutfit}
          rank={ctrl.resolvedIndex + 1}
          lockedIds={route.locked}
          studioCutoutDefault={studioCutoutDefault}
          liveGenEnabled={liveGenEnabled}
          canDirectRender={stageMeta.canDirectRender}
          isShortlisted={
            ctrl.currentOutfit
              ? stageDeckState.shortlistHashes.includes(ctrl.currentOutfit.signatureHash)
              : false
          }
          isQueuedForBake={
            ctrl.currentOutfit
              ? stageMeta.bakeQueueHashes.includes(ctrl.currentOutfit.signatureHash)
              : false
          }
          isBakingInAntigravity={
            ctrl.currentOutfit
              ? stageMeta.activeBakingHashes.includes(ctrl.currentOutfit.signatureHash)
              : false
          }
          swapFeedback={ctrl.swapFeedback}
          onToggleLock={stageCallbacks.onToggleLock}
          onSwapSlot={ctrl.handleDossierSwap}
          onToggleShortlist={(o) => stageCallbacks.onToggleShortlistHash(o.signatureHash)}
          onWearOutfit={ctrl.handleStageWearOutfit}
          onFeedback={actions.handleFeedback}
          onArchiveOutfit={ctrl.handleStageArchiveOutfit}
          onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
          onDirectRender={actions.handleGenerateLiveLookbook}
          onRegenerateOutfit={actions.handleRegenerateOutfit}
          onDeleteLookbook={actions.handleDeleteLookbook}
          onQueueForBake={actions.handleQueueForBake}
        />
      )}

      {route.compare && ctrl.shortlistedOutfits.length > 0 && (
        <MobileShortlistCompareSheet
          open={route.compare}
          onClose={() => navigate({ compare: false })}
          mode={mode}
          shortlistedOutfits={ctrl.shortlistedOutfits}
          studioCutoutDefault={studioCutoutDefault}
          liveGenEnabled={liveGenEnabled}
          canDirectRender={stageMeta.canDirectRender}
          bakeQueueHashes={stageMeta.bakeQueueHashes}
          activeBakingHashes={stageMeta.activeBakingHashes}
          onClearShortlist={() => {
            stageCallbacks.onClearShortlist();
            navigate({ compare: false });
          }}
          onRemoveShortlist={(o) => {
            const removingLast =
              stageDeckState.shortlistHashes.length <= 1 &&
              stageDeckState.shortlistHashes.includes(o.signatureHash);
            stageCallbacks.onToggleShortlistHash(o.signatureHash);
            if (removingLast) navigate({ compare: false });
          }}
          onFocusOutfit={(hash) => {
            ctrl.setActiveHash(hash);
            navigate({ outfit: hash, look: 1, compare: false });
          }}
          onWearOutfit={ctrl.handleStageWearOutfit}
          onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
          onDirectRender={actions.handleGenerateLiveLookbook}
          onQueueForBake={actions.handleQueueForBake}
        />
      )}
    </section>
  );
}

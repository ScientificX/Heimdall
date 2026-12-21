"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { MobileShell } from "@/components/mobile/shell/MobileShell";
import { MobileWorkspaceSheets } from "@/components/mobile/shell/MobileWorkspaceSheets";
import { MobileTodayStage } from "@/components/mobile/today/MobileTodayStage";
import {
  HeimdallCompletionDock,
  HeimdallModuleLoader,
  type CompletionTicket,
} from "@/components/ui/HeimdallLoader";
import { SliceFrameLoader } from "@/components/ui/SliceFrameLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { getDayModeMeta } from "@/shared/day-modes";
import {
  buildMobileCareLedger,
  canRestoreFocusedArchiveOutfit,
  shouldFlagMobileSysAttention,
} from "@/shared/mobile-stage";
import {
  CALIBRATION_LANE_META,
  isAnyTasteCalibrated,
  resolveStyleLane,
} from "@/shared/taste-lanes";
import type { CalibrationLaneId } from "@/types";

/**
 * @module components/mobile/shell/MobileWorkspace
 *
 * OWNS:
 *   Dedicated `<768px` Field Edition workspace switchboard routing between
 *   `TODAY`, `PLAN`, `CARE`, `CLOSET`, `SYS` destinations, and dynamic sheets.
 *
 * COLLABORATORS:
 *   - Upstream: `src/app/page.tsx` (dynamically imported when `isMobile === true`)
 *   - Siblings: `./MobileShell.tsx`, `./MobileWorkspaceSheets.tsx`, `../today/MobileTodayStage.tsx`, dynamic `plan/`, `care/`, `closet/`
 *
 * INVARIANTS & TRAPS:
 *   - Never value-import `*Sheet.tsx` files here; use `@/shared/day-modes` so `next/dynamic` chunk splitting stays intact.
 *
 * TRIAGE SWITCHBOARD (When X breaks on mobile -> open Y):
 *   - Top bar / 4-cell bottom nav / viewport scroll lock -> `./MobileShell.tsx`
 *   - Today carousel, `[SWAP]`, deep links, dock CTAs -> `../today/MobileTodayStage.tsx`
 *   - 5-day vertical agenda / Trip capsule -> `../plan/MobilePlanView.tsx`
 *   - Hamper loads / laundry reset / folded clean list -> `../care/MobileCareView.tsx`
 *   - 2-up closet grid / filters / garment sheet / upload -> `../closet/MobileClosetView.tsx`
 *   - Dynamic Occasion/Weather/SYS/Archived/Calibrator overlays -> `./MobileWorkspaceSheets.tsx`
 */

const MobilePlanView = dynamic(
  () => import("@/components/mobile/plan/MobilePlanView").then((m) => m.MobilePlanView),
  { loading: () => <HeimdallModuleLoader compact label="LOADING 5-DAY PLAN" detail="DEFERRED MOBILE CHUNK" /> }
);
const MobileCareView = dynamic(
  () => import("@/components/mobile/care/MobileCareView").then((m) => m.MobileCareView),
  { loading: () => <HeimdallModuleLoader compact label="LOADING CARE LEDGER" detail="DEFERRED MOBILE CHUNK" /> }
);
const MobileClosetView = dynamic(
  () => import("@/components/mobile/closet/MobileClosetView").then((m) => m.MobileClosetView),
  { loading: () => <HeimdallModuleLoader compact label="LOADING CLOSET" detail="DEFERRED MOBILE CHUNK" /> }
);
const QueuesTabPanel = dynamic(
  () => import("@/components/workspace/tabs/QueuesTabPanel").then((m) => m.QueuesTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING QUEUES" detail="DEFERRED VIEW CHUNK" /> }
);
const ConfigTabPanel = dynamic(
  () => import("@/components/workspace/tabs/ConfigTabPanel").then((m) => m.ConfigTabPanel),
  { loading: () => <HeimdallModuleLoader compact label="LOADING SETTINGS" detail="DEFERRED VIEW CHUNK" /> }
);
const JustRenderedView = dynamic(() =>
  import("@/components/ui/JustRenderedView").then((m) => m.JustRenderedView)
);

export interface MobileWorkspaceProps {
  ctx: WorkspacePanelContext;
  tickets: CompletionTicket[];
  onDismissTicket: (id: string) => void;
  tempOverride: string;
  setTempOverride: (v: string) => void;
  rainOverride: "" | "true" | "false";
  setRainOverride: (v: "" | "true" | "false") => void;
  awaitingConfigDefault: boolean;
  missingCoreSlots: string[];
  garmentsCount: number;
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  retagQueueCount: number;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  calibratorState: { open: boolean; initialLane?: CalibrationLaneId };
  onToggleLock: (id: string) => void;
  onToggleScopeFeature: (key: "includeIncomingOrders" | "wishlistPreview") => void;
  onSignOut: () => Promise<void>;
}

export function MobileWorkspace(props: MobileWorkspaceProps) {
  const { ctx, tickets, onDismissTicket, tempOverride, rainOverride, garmentsCount, retagQueueCount } = props;
  const { state, route, mode, navigate, postAction, workspace, setCalibratorState, flushingProgress } = ctx;
  const { tab, renderedJob } = route;
  const { config } = state;

  const [occasionOpen, setOccasionOpen] = useState(false);
  const [weatherOpen, setWeatherOpen] = useState(false);
  const [sysOpen, setSysOpen] = useState(false);
  const [shuffledOrder, setShuffledOrder] = useState<string[] | null>(null);
  const [shortlistHashes, setShortlistHashes] = useState<string[]>([]);

  const todayOutfits = state.todayOutfits ?? workspace.todayOutfits;
  const todayWeather = state.todayWeather ?? workspace.todayWeather;
  const todayOutfitsTotal = state.todayOutfitsTotal ?? workspace.todayOutfitsTotal;
  const archivedCombinations = state.archivedCombinations || [];
  const activeModeMeta = getDayModeMeta(mode);

  const careActiveCount = useMemo(
    () => buildMobileCareLedger(state.garments || []).pendingIds.length,
    [state.garments]
  );
  const byId = useMemo(
    () => new Map((state.garments || []).map((g) => [g.id, g])),
    [state.garments]
  );

  const lockSignature = route.locked.join(",");
  useEffect(() => {
    setShuffledOrder(null);
  }, [mode, lockSignature]);

  const toggleShortlistHash = useCallback((signatureHash: string) => {
    setShortlistHashes((prev) =>
      prev.includes(signatureHash) ? prev.filter((h) => h !== signatureHash) : [...prev, signatureHash]
    );
  }, []);

  const toggleShuffle = useCallback(() => {
    workspace.ensureBoard();
    setShuffledOrder((prev) => {
      if (prev) return null;
      const hashes = todayOutfits.map((o) => o.signatureHash);
      for (let i = hashes.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [hashes[i], hashes[j]] = [hashes[j], hashes[i]];
      }
      return hashes;
    });
  }, [workspace, todayOutfits]);

  const hasActiveStageFilters =
    route.locked.length > 0 || route.vibe !== "all" || route.photosOnly || shuffledOrder !== null;
  const isTasteCalibrated = isAnyTasteCalibrated(config.tasteProfile);
  const sysAttention = shouldFlagMobileSysAttention({
    isTasteCalibrated,
    bakeQueueCount: state.bakeQueue?.length || 0,
    retagQueueCount,
    wishlistPreview: config.features.wishlistPreview,
    includeIncomingOrders: config.features.includeIncomingOrders,
  });
  const canRestoreFocusedArchive = canRestoreFocusedArchiveOutfit({
    routeOutfit: route.outfit,
    fullReady: workspace.fullReady,
    archivedCombinations,
    focusedOutfit: state.focusedOutfit ?? workspace.focusedOutfit,
  });

  const hasTodayActionDock = tab === "today" && todayOutfits.length > 0;

  return (
    <>
      {/* === [1] Completion Ticket Dock & Full-Screen Just-Rendered Overlay === */}
      <HeimdallCompletionDock
        tickets={tickets}
        onDismiss={onDismissTicket}
        bottomOffsetClass={
          hasTodayActionDock ? "mobile-dock-offset mobile-dock-offset--action" : "mobile-dock-offset"
        }
      />

      {renderedJob && (
        <JustRenderedView
          key={renderedJob}
          jobId={renderedJob}
          onClose={() => navigate({ renderedJob: null }, { replace: true })}
        />
      )}

      {/* === [2] Outer Chrome Shell & Active Tab View === */}
      <MobileShell
        tab={tab}
        modeShortLabel={activeModeMeta.shortLabel}
        todayWeather={todayWeather}
        hasActiveStageFilters={hasActiveStageFilters}
        hasWeatherOverride={tempOverride !== "" || rainOverride !== ""}
        careActiveCount={careActiveCount}
        garmentsCount={garmentsCount}
        sysAttention={sysAttention}
        sysMenuOpen={sysOpen}
        syncActive={workspace.busy || flushingProgress !== null}
        syncTone={flushingProgress !== null ? "volt" : "cyan"}
        lockTodayViewport={tab === "today"}
        onResetBrand={() => {
          setShuffledOrder(null);
          navigate(
            {
              tab: "today",
              mode: "office_smart",
              view: config.features.deckCyclerDefault ? "deck" : "top5",
              archivedOpen: false,
              locked: [],
              vibe: "all",
              outfit: null,
              look: 1,
              compare: false,
            },
            { scrollTop: true }
          );
        }}
        onSelectTab={(nextTab) => navigate({ tab: nextTab }, { scrollTop: true })}
        onOpenOccasionSheet={() => {
          workspace.ensureBoard();
          setOccasionOpen(true);
        }}
        onOpenWeatherSheet={() => setWeatherOpen(true)}
        onOpenSysSheet={() => setSysOpen(true)}
      >
        {tab === "today" && (
          <MobileTodayStage
            ctx={ctx}
            stageMeta={{
              modeLabel: activeModeMeta.label,
              awaitingConfigDefault: props.awaitingConfigDefault,
              canRestoreFocusedArchive,
              showCalibratorPrompt: !isTasteCalibrated && !config.tasteProfile.dismissedPrompt,
              activeLaneShortLabel: CALIBRATION_LANE_META[resolveStyleLane(mode)].shortLabel,
              garmentsCount,
              missingCoreSlots: props.missingCoreSlots,
              hasCasualFallbackOutfits: props.hasCasualFallbackOutfits,
              hasFallbackTaggedInCloset: props.hasFallbackTaggedInCloset,
              retagQueueCount,
              archivedCount: archivedCombinations.length,
              canDirectRender: props.canDirectRender,
              bakeQueueHashes: props.bakeQueueHashes,
              activeBakingHashes: props.activeBakingHashes,
            }}
            stageDeckState={{ shuffledOrder, shortlistHashes }}
            stageCallbacks={{
              onToggleShortlistHash: toggleShortlistHash,
              onClearShortlist: () => setShortlistHashes([]),
              onClearShuffle: () => setShuffledOrder(null),
              onToggleLock: props.onToggleLock,
              onOpenCalibrator: () => setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) }),
              onDismissCalibratorPrompt: () => {
                void postAction({ action: "dismiss_taste_calibrator_prompt" }, undefined, (prev) => ({
                  ...prev,
                  config: {
                    ...prev.config,
                    tasteProfile: { ...prev.config.tasteProfile, dismissedPrompt: true },
                  },
                }));
              },
            }}
          />
        )}

        {tab === "week" &&
          (workspace.weekReady ? (
            <MobilePlanView ctx={ctx} />
          ) : (
            <SliceFrameLoader compactError label="LOADING 5-DAY PLAN" error={workspace.weekError} onRetry={workspace.retryWeek} />
          ))}

        {tab === "laundry" &&
          (workspace.fullReady ? (
            <MobileCareView ctx={ctx} />
          ) : (
            <SliceFrameLoader compactError label="LOADING CARE LEDGER" error={workspace.fullError} onRetry={workspace.retryFull} />
          ))}

        {tab === "closet" &&
          (workspace.fullReady ? (
            <MobileClosetView ctx={ctx} />
          ) : (
            <SliceFrameLoader compactError label="LOADING DIGITAL CLOSET" error={workspace.fullError} onRetry={workspace.retryFull} />
          ))}

        {tab === "queues" &&
          (workspace.fullReady ? (
            <QueuesTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader compactError label="LOADING QUEUES" error={workspace.fullError} onRetry={workspace.retryFull} />
          ))}

        {tab === "config" &&
          (workspace.fullReady ? (
            <ConfigTabPanel ctx={ctx} />
          ) : (
            <SliceFrameLoader compactError label="LOADING SETTINGS" error={workspace.fullError} onRetry={workspace.retryFull} />
          ))}
      </MobileShell>

      {/* === [3] Dynamic Overlays & Sheets === */}
      <MobileWorkspaceSheets
        ctx={ctx}
        byId={byId}
        todayWeather={todayWeather}
        todayOutfitsTotal={todayOutfitsTotal}
        occasionOpen={occasionOpen}
        setOccasionOpen={setOccasionOpen}
        weatherOpen={weatherOpen}
        setWeatherOpen={setWeatherOpen}
        sysOpen={sysOpen}
        setSysOpen={setSysOpen}
        shuffledOrder={shuffledOrder}
        setShuffledOrder={setShuffledOrder}
        shortlistCount={shortlistHashes.length}
        toggleShuffle={toggleShuffle}
        tempOverride={tempOverride}
        setTempOverride={props.setTempOverride}
        rainOverride={rainOverride}
        setRainOverride={props.setRainOverride}
        garmentsCount={garmentsCount}
        retagQueueCount={retagQueueCount}
        isTasteCalibrated={isTasteCalibrated}
        calibratorState={props.calibratorState}
        onToggleScopeFeature={props.onToggleScopeFeature}
        onSignOut={props.onSignOut}
      />
    </>
  );
}

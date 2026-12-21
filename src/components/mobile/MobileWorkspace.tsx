"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { transitionMobileDialog } from "@/components/mobile/dialog-transition";
import { MOBILE_DAY_MODES } from "@/components/mobile/MobileOccasionSheet";
import { MobileShell } from "@/components/mobile/MobileShell";
import { MobileTodayStage } from "@/components/mobile/MobileTodayStage";
import { DialogSurface } from "@/components/ui/DialogSurface";
import {
  HeimdallCompletionDock,
  HeimdallModuleLoader,
  type CompletionTicket,
} from "@/components/ui/HeimdallLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { buildMobileCareLedger } from "@/shared/mobile-stage";
import {
  CALIBRATION_LANE_META,
  isAnyTasteCalibrated,
  resolveStyleLane,
} from "@/shared/taste-lanes";
import type { CalibrationLaneId } from "@/types";

const MobilePlanView = dynamic(
  () => import("@/components/mobile/MobilePlanView").then((m) => m.MobilePlanView),
  {
    loading: () => (
      <HeimdallModuleLoader compact label="LOADING 5-DAY PLAN" detail="DEFERRED MOBILE CHUNK" />
    ),
  }
);
const MobileCareView = dynamic(
  () => import("@/components/mobile/MobileCareView").then((m) => m.MobileCareView),
  {
    loading: () => (
      <HeimdallModuleLoader compact label="LOADING CARE LEDGER" detail="DEFERRED MOBILE CHUNK" />
    ),
  }
);
const MobileClosetView = dynamic(
  () => import("@/components/mobile/MobileClosetView").then((m) => m.MobileClosetView),
  {
    loading: () => (
      <HeimdallModuleLoader compact label="LOADING CLOSET" detail="DEFERRED MOBILE CHUNK" />
    ),
  }
);
const QueuesTabPanel = dynamic(
  () => import("@/components/workspace/QueuesTabPanel").then((m) => m.QueuesTabPanel),
  {
    loading: () => (
      <HeimdallModuleLoader compact label="LOADING QUEUES" detail="DEFERRED VIEW CHUNK" />
    ),
  }
);
const ConfigTabPanel = dynamic(
  () => import("@/components/workspace/ConfigTabPanel").then((m) => m.ConfigTabPanel),
  {
    loading: () => (
      <HeimdallModuleLoader compact label="LOADING SETTINGS" detail="DEFERRED VIEW CHUNK" />
    ),
  }
);
const MobileOccasionSheet = dynamic(() =>
  import("@/components/mobile/MobileOccasionSheet").then((m) => m.MobileOccasionSheet)
);
const MobileWeatherSheet = dynamic(() =>
  import("@/components/mobile/MobileWeatherSheet").then((m) => m.MobileWeatherSheet)
);
const MobileSystemSheet = dynamic(() =>
  import("@/components/mobile/MobileSystemSheet").then((m) => m.MobileSystemSheet)
);
const ArchivedQueuePanel = dynamic(() =>
  import("@/components/queues/ArchivedQueuePanel").then((m) => m.ArchivedQueuePanel)
);
const TasteCalibratorModal = dynamic(() =>
  import("@/components/taste/TasteCalibratorModal").then((m) => m.TasteCalibratorModal)
);
const JustRenderedView = dynamic(() =>
  import("@/components/ui/JustRenderedView").then((m) => m.JustRenderedView)
);

function MobileSliceLoader({
  label,
  error,
  onRetry,
}: {
  label: string;
  error?: string | null;
  onRetry?: () => void;
}) {
  return (
    <div className="space-y-2.5">
      <HeimdallModuleLoader
        compact
        label={label}
        detail={error ? "// SLICE FAILED — CHROME REMAINS LIVE" : "// LOADING IN-FRAME SLICE"}
      />
      {error && (
        <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[0.6875rem] font-semibold uppercase text-[var(--signal-crimson)] break-words">
            ERR // {error}
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="action-cell action-cell--volt tap-dense px-3 py-1.5 text-[0.6875rem] font-bold"
            >
              RETRY SLICE -&gt;
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function MobileArchivedLoadingSheet({
  error,
  onRetry,
  onClose,
}: {
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: true,
    onClose,
    initialFocusRef: closeRef,
  });

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/78"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-label="Loading archived combinations"
          className="w-full bg-[var(--bg-panel)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="chrome-cap-strip">
            <span className="dymo-punch">SYS.ARCHIVE // LOADING</span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>
          <div className="p-3">
            <MobileSliceLoader label="LOADING ARCHIVED QUEUE" error={error} onRetry={onRetry} />
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

export interface MobileWorkspaceProps {
  ctx: WorkspacePanelContext;
  tickets: CompletionTicket[];
  onDismissTicket: (id: string) => void;
  tempOverride: string;
  setTempOverride: (val: string) => void;
  rainOverride: "" | "true" | "false";
  setRainOverride: (val: "" | "true" | "false") => void;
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

/**
 * HD-047 — Dedicated `<768px` Field Edition Workspace Coordinator.
 *
 * Mounts exclusively below `768px` via `useMobileViewport()`, reusing 100% of
 * `useWorkspaceData`, `useAtelierRouter`, `useTodayActions`, `useJobsPoller`,
 * and `DialogSurface` while keeping desktop (`>=768px`) completely untouched.
 */
export function MobileWorkspace({
  ctx,
  tickets,
  onDismissTicket,
  tempOverride,
  setTempOverride,
  rainOverride,
  setRainOverride,
  awaitingConfigDefault,
  missingCoreSlots,
  garmentsCount,
  hasCasualFallbackOutfits,
  hasFallbackTaggedInCloset,
  retagQueueCount,
  canDirectRender,
  bakeQueueHashes,
  activeBakingHashes,
  calibratorState,
  onToggleLock,
  onToggleScopeFeature,
  onSignOut,
}: MobileWorkspaceProps) {
  const {
    state,
    route,
    mode,
    theme,
    toggleTheme,
    navigate,
    notify,
    postAction,
    workspace,
    actions,
    setCalibratorState,
    flushingProgress,
  } = ctx;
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
  const isAdmin = state.currentUser?.role === "admin";
  const activeModeMeta =
    MOBILE_DAY_MODES.find((m) => m.id === mode) ?? MOBILE_DAY_MODES[0];

  const byId = useMemo(
    () => new Map((state.garments || []).map((g) => [g.id, g])),
    [state.garments]
  );
  const careActiveCount = useMemo(
    () => buildMobileCareLedger(state.garments || []).pendingIds.length,
    [state.garments]
  );

  const lockSignature = route.locked.join(",");
  useEffect(() => {
    setShuffledOrder(null);
  }, [mode, lockSignature]);

  const toggleShortlistHash = useCallback((signatureHash: string) => {
    setShortlistHashes((prev) =>
      prev.includes(signatureHash)
        ? prev.filter((h) => h !== signatureHash)
        : [...prev, signatureHash]
    );
  }, []);

  const toggleShuffle = useCallback(() => {
    workspace.ensureBoard();
    setShuffledOrder((prev) => {
      if (prev) return null;
      const hashes = todayOutfits.map((o) => o.signatureHash);
      for (let i = hashes.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = hashes[i];
        hashes[i] = hashes[j];
        hashes[j] = tmp;
      }
      return hashes;
    });
  }, [workspace, todayOutfits]);

  const hasActiveStageFilters =
    route.locked.length > 0 ||
    route.vibe !== "all" ||
    route.photosOnly ||
    shuffledOrder !== null;
  const hasWeatherOverride = tempOverride !== "" || rainOverride !== "";
  const isTasteCalibrated = isAnyTasteCalibrated(config.tasteProfile);
  const bakeQueueCount = state.bakeQueue?.length || 0;
  const sysAttention =
    !isTasteCalibrated ||
    bakeQueueCount > 0 ||
    retagQueueCount > 0 ||
    config.features.wishlistPreview ||
    !config.features.includeIncomingOrders;

  const hasTodayActionDock = tab === "today" && todayOutfits.length > 0;

  return (
    <>
      <HeimdallCompletionDock
        tickets={tickets}
        onDismiss={onDismissTicket}
        bottomOffsetClass={
          hasTodayActionDock
            ? "mobile-dock-offset mobile-dock-offset--action"
            : "mobile-dock-offset"
        }
      />

      {renderedJob && (
        <JustRenderedView
          key={renderedJob}
          jobId={renderedJob}
          onClose={() => navigate({ renderedJob: null }, { replace: true })}
        />
      )}

      <MobileShell
        tab={tab}
        modeShortLabel={activeModeMeta.shortLabel}
        todayWeather={todayWeather}
        hasActiveStageFilters={hasActiveStageFilters}
        hasWeatherOverride={hasWeatherOverride}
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
            mode={mode}
            modeLabel={activeModeMeta.label}
            route={route}
            outfits={todayOutfits}
            totalOutfitsCount={todayOutfitsTotal}
            headReady={workspace.headReady}
            headError={workspace.headError}
            boardReady={workspace.boardReady}
            boardPending={workspace.boardStatus === "loading"}
            boardError={workspace.boardError}
            awaitingConfigDefault={awaitingConfigDefault}
            focusedOutfit={state.focusedOutfit ?? workspace.focusedOutfit ?? null}
            isResolvingFocused={Boolean(
              route.outfit && !workspace.boardReady && !workspace.boardError
            )}
            canRestoreFocusedArchive={Boolean(
              route.outfit &&
                (workspace.fullReady
                  ? archivedCombinations.some((a) => a.signatureHash === route.outfit)
                  : (state.focusedOutfit ?? workspace.focusedOutfit)?.signatureHash ===
                      route.outfit &&
                    (state.focusedOutfit ?? workspace.focusedOutfit)?.status === "archived" &&
                    !(state.focusedOutfit ?? workspace.focusedOutfit)?.reason?.startsWith(
                      "Matches a twin"
                    ))
            )}
            showCalibratorPrompt={!isTasteCalibrated && !config.tasteProfile.dismissedPrompt}
            activeLaneShortLabel={CALIBRATION_LANE_META[resolveStyleLane(mode)].shortLabel}
            garmentsById={byId}
            garmentsCount={garmentsCount}
            missingCoreSlots={missingCoreSlots}
            hasCasualFallbackOutfits={hasCasualFallbackOutfits}
            hasFallbackTaggedInCloset={hasFallbackTaggedInCloset}
            retagQueueCount={retagQueueCount}
            archivedCount={archivedCombinations.length}
            studioCutoutDefault={config.features.studioCutoutView}
            liveGenEnabled={config.features.liveLookbookGeneration}
            canDirectRender={canDirectRender}
            bakeQueueHashes={bakeQueueHashes}
            activeBakingHashes={activeBakingHashes}
            shuffledOrder={shuffledOrder}
            shortlistHashes={shortlistHashes}
            onToggleShortlistHash={toggleShortlistHash}
            onClearShortlist={() => setShortlistHashes([])}
            onClearShuffle={() => setShuffledOrder(null)}
            onEnsureBoard={workspace.ensureBoard}
            onRetryHead={workspace.retryHead}
            onRetryBoard={workspace.retryBoard}
            navigate={navigate}
            onToggleLock={onToggleLock}
            onWearOutfit={actions.handleWearOutfit}
            onFeedback={actions.handleFeedback}
            onArchiveOutfit={actions.handleArchiveOutfit}
            onGenerateLiveLookbook={actions.handleGenerateLiveLookbook}
            onRegenerateOutfit={actions.handleRegenerateOutfit}
            onDeleteLookbook={actions.handleDeleteLookbook}
            onQueueForBake={actions.handleQueueForBake}
            onRestoreArchived={actions.handleRestoreArchived}
            onOpenCalibrator={() =>
              setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) })
            }
            onDismissCalibratorPrompt={() => {
              void postAction(
                { action: "dismiss_taste_calibrator_prompt" },
                undefined,
                (prev) => ({
                  ...prev,
                  config: {
                    ...prev.config,
                    tasteProfile: { ...prev.config.tasteProfile, dismissedPrompt: true },
                  },
                })
              );
            }}
          />
        )}

        {tab === "week" &&
          (workspace.weekReady ? (
            <MobilePlanView ctx={ctx} />
          ) : (
            <MobileSliceLoader
              label="LOADING 5-DAY PLAN"
              error={workspace.weekError}
              onRetry={workspace.retryWeek}
            />
          ))}

        {tab === "laundry" &&
          (workspace.fullReady ? (
            <MobileCareView ctx={ctx} />
          ) : (
            <MobileSliceLoader
              label="LOADING CARE LEDGER"
              error={workspace.fullError}
              onRetry={workspace.retryFull}
            />
          ))}

        {tab === "closet" &&
          (workspace.fullReady ? (
            <MobileClosetView ctx={ctx} />
          ) : (
            <MobileSliceLoader
              label="LOADING DIGITAL CLOSET"
              error={workspace.fullError}
              onRetry={workspace.retryFull}
            />
          ))}

        {tab === "queues" &&
          (workspace.fullReady ? (
            <QueuesTabPanel ctx={ctx} />
          ) : (
            <MobileSliceLoader
              label="LOADING QUEUES"
              error={workspace.fullError}
              onRetry={workspace.retryFull}
            />
          ))}

        {tab === "config" &&
          (workspace.fullReady ? (
            <ConfigTabPanel ctx={ctx} />
          ) : (
            <MobileSliceLoader
              label="LOADING SETTINGS"
              error={workspace.fullError}
              onRetry={workspace.retryFull}
            />
          ))}
      </MobileShell>

      {occasionOpen && (
        <MobileOccasionSheet
          open={occasionOpen}
          onClose={() => setOccasionOpen(false)}
          mode={mode}
          outfits={todayOutfits}
          totalBoardCount={todayOutfitsTotal}
          subVibe={route.vibe}
          lookbookOnly={route.photosOnly}
          isShuffled={shuffledOrder !== null}
          shortlistCount={shortlistHashes.length}
          archivedCount={archivedCombinations.length}
          onSelectMode={(nextMode) => {
            setShuffledOrder(null);
            navigate({ mode: nextMode, vibe: "all", outfit: null, look: 1 });
          }}
          onSelectSubVibe={(nextVibe) => {
            workspace.ensureBoard();
            navigate({ vibe: nextVibe, outfit: null, look: 1 });
          }}
          onToggleLookbookOnly={() => {
            workspace.ensureBoard();
            navigate({ photosOnly: !route.photosOnly, outfit: null, look: 1 });
          }}
          onToggleShuffle={toggleShuffle}
          onOpenCompare={() =>
            transitionMobileDialog(
              () => setOccasionOpen(false),
              () => navigate({ view: "deck", compare: true })
            )
          }
          onOpenArchived={() =>
            transitionMobileDialog(
              () => setOccasionOpen(false),
              () => navigate({ archivedOpen: true })
            )
          }
        />
      )}

      {weatherOpen && (
        <MobileWeatherSheet
          open={weatherOpen}
          onClose={() => setWeatherOpen(false)}
          city={config.location.city}
          thermalOffsetC={config.location.thermalOffsetC}
          todayWeather={todayWeather}
          tempOverride={tempOverride}
          rainOverride={rainOverride}
          onTempOverrideChange={setTempOverride}
          onCycleRainOverride={() =>
            setRainOverride(
              rainOverride === "true" ? "false" : rainOverride === "false" ? "" : "true"
            )
          }
          onResetOverrides={() => {
            setTempOverride("");
            setRainOverride("");
          }}
          onThermalFeedback={(val, lbl) => {
            void postAction(
              { action: "thermal_feedback", feedback: val },
              `Thermal calibration updated (${lbl})`
            );
          }}
        />
      )}

      {sysOpen && (
        <MobileSystemSheet
          open={sysOpen}
          onClose={() => setSysOpen(false)}
          theme={theme}
          onToggleTheme={toggleTheme}
          isAdmin={isAdmin}
          onOpenQueues={() => {
            setSysOpen(false);
            navigate({ tab: "queues" }, { scrollTop: true });
          }}
          onOpenConfig={() => {
            setSysOpen(false);
            navigate({ tab: "config" }, { scrollTop: true });
          }}
          onOpenCalibrator={() =>
            transitionMobileDialog(
              () => setSysOpen(false),
              () => setCalibratorState({ open: true, initialLane: resolveStyleLane(mode) })
            )
          }
          onSignOut={() => void onSignOut()}
          includeIncomingOrders={config.features.includeIncomingOrders}
          wishlistPreview={config.features.wishlistPreview}
          onToggleIncomingOrders={() => onToggleScopeFeature("includeIncomingOrders")}
          onToggleWishlistPreview={() => onToggleScopeFeature("wishlistPreview")}
          displayName={state.currentUser?.displayName || "HEIMDALL"}
          role={state.currentUser?.role || "member"}
          garmentCount={garmentsCount}
          lookbookCount={state.lookbooksCount}
          bakeQueueCount={bakeQueueCount}
          archivedCount={archivedCombinations.length}
          retagCount={retagQueueCount}
          activeLaneLabel={CALIBRATION_LANE_META[resolveStyleLane(mode)].label}
          isTasteCalibrated={isTasteCalibrated}
        />
      )}

      {tab === "today" &&
        route.archivedOpen &&
        (workspace.fullReady ? (
          <ArchivedQueuePanel
            items={archivedCombinations}
            garmentsById={byId}
            studioCutoutDefault={config.features.studioCutoutView}
            variant="drawer"
            onClose={() => navigate({ archivedOpen: false })}
            onOpenFullHub={() =>
              navigate({ tab: "queues", queueView: "archived", archivedOpen: false }, { scrollTop: true })
            }
            onRestore={actions.handleRestoreArchived}
            onRestoreAll={actions.handleRestoreAllArchived}
            onUpdateReason={actions.handleUpdateArchivedReason}
          />
        ) : (
          <MobileArchivedLoadingSheet
            error={workspace.fullError}
            onRetry={workspace.retryFull}
            onClose={() => navigate({ archivedOpen: false })}
          />
        ))}

      {calibratorState.open && (
        <TasteCalibratorModal
          open={calibratorState.open}
          initialLane={calibratorState.initialLane}
          tasteProfile={config.tasteProfile}
          archivedCount={archivedCombinations.length}
          onClose={() => setCalibratorState({ open: false })}
          onCompleted={async (res) => {
            workspace.invalidate();
            workspace.applyOptimistic((prev) => ({
              ...prev,
              config: { ...prev.config, tasteProfile: res.tasteProfile },
              formalityAudit: res.audit || prev.formalityAudit,
              calibrationOverview: res.calibrationOverview || prev.calibrationOverview,
            }));
            await workspace.fetchFullState();
            notify(`Taste calibrated: ${res.archetype}`, { tone: "done", category: "TASTE" });
          }}
        />
      )}
    </>
  );
}

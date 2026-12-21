"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MobileOutfitDossierSheet,
  type LiveSlotSwapFeedback,
} from "@/components/mobile/MobileOutfitDossierSheet";
import { MobileShortlistCompareSheet } from "@/components/mobile/MobileShortlistCompareSheet";
import { MobileStageBootSkeleton } from "@/components/mobile/MobileStageBootSkeleton";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { HeimdallActionBusy, HeimdallFrameScanner } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import {
  resolveDeckSelection,
  resolveMobileCarouselIndex,
} from "@/shared/deck-selection";
import { appendMediaVersion, getDegradedBadgeInfo } from "@/shared/media-url";
import {
  filterMobileStageDeck,
  isSlideInVirtualWindow,
  resolveVirtualStageWindow,
  shouldPrefetchMobileBoard,
  summarizeActiveStageFilters,
} from "@/shared/mobile-stage";
import {
  buildOutfitEditorialHeadline,
  extractOutfitPieces,
  findBestSlotSwap,
  getSubVibesForMode,
  type SwappableSlotRole,
} from "@/shared/sub-vibes";
import type { AtelierRouteState } from "@/shared/url-router";
import type { DayMode, FocusedOutfitResolution, Garment, ScoredOutfit } from "@/types";

export interface MobileTodayStageProps {
  mode: DayMode;
  modeLabel: string;
  route: AtelierRouteState;
  outfits: ScoredOutfit[];
  totalOutfitsCount: number;
  headReady: boolean;
  headError: string | null;
  boardReady: boolean;
  boardPending: boolean;
  boardError: string | null;
  awaitingConfigDefault: boolean;
  focusedOutfit: FocusedOutfitResolution | null;
  isResolvingFocused: boolean;
  canRestoreFocusedArchive: boolean;
  showCalibratorPrompt: boolean;
  activeLaneShortLabel: string;
  garmentsById: Map<string, Garment>;
  garmentsCount: number;
  missingCoreSlots: string[];
  hasCasualFallbackOutfits: boolean;
  hasFallbackTaggedInCloset: boolean;
  retagQueueCount: number;
  archivedCount: number;
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  bakeQueueHashes: string[];
  activeBakingHashes: string[];
  shuffledOrder: string[] | null;
  shortlistHashes: string[];
  onToggleShortlistHash: (signatureHash: string) => void;
  onClearShortlist: () => void;
  onClearShuffle: () => void;
  onEnsureBoard: () => void;
  onRetryHead: () => void;
  onRetryBoard: () => void;
  navigate: (
    patch: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState),
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
  onToggleLock: (id: string) => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake: (outfit: ScoredOutfit) => Promise<void>;
  onRestoreArchived: (signatureHash: string) => Promise<void>;
  onOpenCalibrator: () => void;
  onDismissCalibratorPrompt: () => void;
}

/**
 * HD-047 — Zero-Scroll `100dvh` Contact-Sheet Stage (`<768px` Today).
 *
 * Unifies Top-5 and the 75-look Deck into one swipeable darkroom contact-sheet
 * frame (`FRM 01 / 75`), preserving HD-041's 2-request initial Today boot and
 * extending lazily via `onEnsureBoard()` at Look 04 or on filter/swap demand.
 */
export function MobileTodayStage({
  mode,
  modeLabel,
  route,
  outfits,
  totalOutfitsCount,
  headReady,
  headError,
  boardReady,
  boardPending,
  boardError,
  awaitingConfigDefault,
  focusedOutfit,
  isResolvingFocused,
  canRestoreFocusedArchive,
  showCalibratorPrompt,
  activeLaneShortLabel,
  garmentsById,
  garmentsCount,
  missingCoreSlots,
  hasCasualFallbackOutfits,
  hasFallbackTaggedInCloset,
  retagQueueCount,
  archivedCount,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  bakeQueueHashes,
  activeBakingHashes,
  shuffledOrder,
  shortlistHashes,
  onToggleShortlistHash,
  onClearShortlist,
  onClearShuffle,
  onEnsureBoard,
  onRetryHead,
  onRetryBoard,
  navigate,
  onToggleLock,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
  onRestoreArchived,
  onOpenCalibrator,
  onDismissCalibratorPrompt,
}: MobileTodayStageProps) {
  const { openLightbox } = useImageLightbox();
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSwapRef = useRef<{
    slotKey: SwappableSlotRole;
    currentItemId: string;
  } | null>(null);

  const [activeIdx, setActiveIdx] = useState(0);
  const [activeHash, setActiveHash] = useState<string | null>(route.outfit);
  const [preferCutoutsHash, setPreferCutoutsHash] = useState<string | null>(null);
  const [dossierOpen, setDossierOpen] = useState(false);
  const [swapFeedback, setSwapFeedback] = useState<LiveSlotSwapFeedback | null>(null);
  const [dockBusy, setDockBusy] = useState<"wear" | "brief" | null>(null);
  const [stageRenderBusyHash, setStageRenderBusyHash] = useState<string | null>(null);
  const [restoringFocused, setRestoringFocused] = useState(false);

  useEffect(() => {
    return () => {
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
    };
  }, []);

  const garmentNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, g] of garmentsById.entries()) map.set(id, g.name);
    for (const o of outfits) {
      for (const p of extractOutfitPieces(o)) {
        if (!map.has(p.item.id)) map.set(p.item.id, p.item.name);
      }
    }
    return map;
  }, [garmentsById, outfits]);

  const activeDeck = useMemo(
    () =>
      filterMobileStageDeck({
        outfits,
        mode,
        subVibe: route.vibe,
        lookbookOnly: route.photosOnly,
        shuffledOrder,
      }),
    [outfits, mode, route.vibe, route.photosOnly, shuffledOrder]
  );

  const selection = useMemo(
    () =>
      resolveDeckSelection({
        allOutfits: outfits,
        activeDeck,
        outfitHash: route.outfit,
        lookIndex: Math.max(0, route.look - 1),
        focusedOutfit,
        isResolvingFocused,
        pinnedHash: route.outfit === null ? activeHash : null,
      }),
    [
      outfits,
      activeDeck,
      route.outfit,
      route.look,
      focusedOutfit,
      isResolvingFocused,
      activeHash,
    ]
  );

  // Resolve active index from explicit `?outfit=`, `?look=`, or local hash anchor
  const resolvedIndex = useMemo(() => {
    if (selection.kind === "deck_match") return selection.index;
    if (activeDeck.length === 0) return 0;
    return Math.min(activeDeck.length - 1, Math.max(0, activeIdx));
  }, [selection, activeDeck.length, activeIdx]);

  const scrollToSlide = useCallback((index: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const child = scroller.children[index] as HTMLElement | undefined;
    if (!child) return;
    const delta = child.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
    scroller.scrollTo({ left: scroller.scrollLeft + delta, behavior: "auto" });
  }, []);

  const lockSig = route.locked.join(",");
  useEffect(() => {
    setActiveIdx(0);
    setActiveHash(route.outfit);
    setSwapFeedback(null);
    if (scrollerRef.current && !route.outfit) {
      scrollerRef.current.scrollTo({ left: 0, behavior: "auto" });
    }
  }, [mode, lockSig, route.vibe, route.photosOnly, route.outfit]);

  useEffect(() => {
    if (resolvedIndex !== activeIdx) {
      setActiveIdx(resolvedIndex);
      scrollToSlide(resolvedIndex);
    }
  }, [resolvedIndex, activeIdx, scrollToSlide]);

  // Lazy head (5) -> board (75) extension per HD-041 / HD-047
  useEffect(() => {
    if (!headReady) return;
    if (
      shouldPrefetchMobileBoard({
        activeIndex: resolvedIndex,
        boardReady,
        boardPending,
        subVibe: route.vibe,
        lookbookOnly: route.photosOnly,
        isShuffled: Boolean(shuffledOrder),
        shortlistCount: shortlistHashes.length,
      })
    ) {
      onEnsureBoard();
    }
  }, [
    headReady,
    resolvedIndex,
    boardReady,
    boardPending,
    route.vibe,
    route.photosOnly,
    shuffledOrder,
    shortlistHashes.length,
    onEnsureBoard,
  ]);

  const isOffDeckFocus =
    selection.kind === "filtered_out" || selection.kind === "focused_off_board";

  const currentOutfit =
    selection.kind === "deck_match" ||
    selection.kind === "filtered_out" ||
    selection.kind === "focused_off_board"
      ? selection.outfit
      : activeDeck[resolvedIndex] ?? null;

  const getNextNeighborHash = useCallback(
    (targetHash: string): string | null => {
      const remaining = activeDeck.filter((o) => o.signatureHash !== targetHash);
      if (remaining.length === 0) return null;
      return remaining[Math.min(resolvedIndex, remaining.length - 1)].signatureHash;
    },
    [activeDeck, resolvedIndex]
  );

  const handleStageWearOutfit = useCallback(
    async (o: ScoredOutfit, briefOnly?: boolean) => {
      if (!briefOnly && route.outfit === o.signatureHash) {
        const nextHash = getNextNeighborHash(o.signatureHash);
        setActiveHash(nextHash);
        navigate({ outfit: nextHash, look: 1 }, { replace: true });
      }
      await onWearOutfit(o, briefOnly);
    },
    [route.outfit, getNextNeighborHash, navigate, onWearOutfit]
  );

  const handleStageArchiveOutfit = useCallback(
    async (o: ScoredOutfit) => {
      if (route.outfit === o.signatureHash) {
        const nextHash = getNextNeighborHash(o.signatureHash);
        setActiveHash(nextHash);
        navigate({ outfit: nextHash, look: 1 }, { replace: true });
      }
      await onArchiveOutfit(o);
    },
    [route.outfit, getNextNeighborHash, navigate, onArchiveOutfit]
  );

  const stepToIndex = useCallback(
    (nextIndex: number) => {
      if (activeDeck.length === 0) return;
      const clamped = Math.max(0, Math.min(activeDeck.length - 1, nextIndex));
      const target = activeDeck[clamped];
      setActiveIdx(clamped);
      setActiveHash(target?.signatureHash ?? null);
      scrollToSlide(clamped);
      if (route.outfit) {
        navigate({ outfit: target?.signatureHash ?? null, look: 1 }, { replace: true });
      }
    },
    [activeDeck, scrollToSlide, route.outfit, navigate]
  );

  const executeSlotSwap = useCallback(
    (slotKey: SwappableSlotRole, currentItemId: string) => {
      const res = findBestSlotSwap({
        activeDeck,
        currentOutfit,
        activeIndex: resolvedIndex,
        slotKey,
        currentItemId,
      });
      if (!res.found) {
        setSwapFeedback({ note: res.note, tone: "orange" });
      } else {
        setActiveIdx(res.index);
        setActiveHash(res.outfit.signatureHash);
        scrollToSlide(res.index);
        if (route.view === "deck" || route.outfit) {
          navigate({ outfit: res.outfit.signatureHash, look: 1 }, { replace: true });
        }
        setSwapFeedback({
          note: res.note,
          tone: "volt",
          primarySlot: res.primarySlot,
          companionRolesChanged: res.companionRolesChanged,
        });
      }
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      swapTimerRef.current = setTimeout(() => setSwapFeedback(null), 4000);
    },
    [activeDeck, currentOutfit, resolvedIndex, scrollToSlide, route.view, route.outfit, navigate]
  );

  // If user tapped [SWAP] before the 75-look board arrived, run it as soon as board resolves
  useEffect(() => {
    if (!boardReady || !pendingSwapRef.current) return;
    const pending = pendingSwapRef.current;
    pendingSwapRef.current = null;
    executeSlotSwap(pending.slotKey, pending.currentItemId);
  }, [boardReady, executeSlotSwap]);

  const handleDossierSwap = useCallback(
    (slotKey: SwappableSlotRole, currentItemId: string) => {
      if (!boardReady && totalOutfitsCount > outfits.length) {
        pendingSwapRef.current = { slotKey, currentItemId };
        onEnsureBoard();
        setSwapFeedback({
          note: "LOADING FULL 75-LOOK BOARD FOR SLOT SWAP...",
          tone: "volt",
        });
        return;
      }
      executeSlotSwap(slotKey, currentItemId);
    },
    [boardReady, totalOutfitsCount, outfits.length, onEnsureBoard, executeSlotSwap]
  );

  const shortlistedOutfits = useMemo(
    () =>
      shortlistHashes
        .map((h) => outfits.find((o) => o.signatureHash === h))
        .filter((o): o is ScoredOutfit => Boolean(o)),
    [shortlistHashes, outfits]
  );

  const filterChips = useMemo(
    () =>
      summarizeActiveStageFilters({
        mode,
        lockedIds: route.locked,
        garmentNamesById,
        subVibe: route.vibe,
        lookbookOnly: route.photosOnly,
        isShuffled: Boolean(shuffledOrder),
      }),
    [mode, route.locked, garmentNamesById, route.vibe, route.photosOnly, shuffledOrder]
  );

  // Boot / Deck waiting state
  if (route.view === "deck" && !boardReady) {
    return (
      <MobileStageBootSkeleton
        mode={mode}
        modeLabel={modeLabel}
        phase="board"
        error={boardError}
        onRetry={onRetryBoard}
      />
    );
  }

  if (!headReady || awaitingConfigDefault || selection.kind === "focused_loading") {
    return (
      <MobileStageBootSkeleton
        mode={mode}
        modeLabel={modeLabel}
        phase={selection.kind === "focused_loading" ? "board" : "head"}
        error={headError}
        onRetry={onRetryHead}
      />
    );
  }

  // Deep-link unavailability diagnostic (HD-034 parity: archived, laundry, mode/weather veto, pin mismatch, not_found)
  if (selection.kind === "focused_unavailable") {
    const focused = selection.focused;
    const statusTitleMap: Record<FocusedOutfitResolution["status"], string> = {
      in_board: "IN BOARD",
      outside_top_limit: "OUTSIDE TOP 75",
      diversity_skipped: "DIVERSITY FILTERED",
      archived: "ARCHIVED COMBINATION",
      in_laundry: "GARMENT IN CARE",
      inactive_scope: "HIDDEN BY SCOPE",
      mode_or_weather_veto: "MODE / WEATHER FILTERED",
      pin_mismatch: "EXCLUDED BY PINS",
      not_found: "OUTFIT NOT FOUND",
    };
    const thumbSrc = appendMediaVersion(focused.lookbookImage, focused.lookbookVersion);
    return (
      <section className="flex-1 min-h-0 flex flex-col justify-center overflow-y-auto">
        <div className="swiss-cell chamber-halftone reg-mark text-center space-y-2.5 p-4">
          {thumbSrc && (
            <img
              src={thumbSrc}
              alt={focused.title || `Outfit #${focused.signatureHash.slice(0, 6)}`}
              className="w-20 h-28 mx-auto object-cover object-top border border-[var(--border-strong)] bg-[#090A0D]"
            />
          )}
          <div className="space-y-1">
            <div className="text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[var(--signal-orange)]">
              DEEP LINK // #{focused.signatureHash.slice(0, 6)} // {statusTitleMap[focused.status]}
            </div>
            {focused.title && (
              <div className="font-display text-base font-bold text-[var(--ink-primary)]">
                {focused.title}
              </div>
            )}
            <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.05em]">
              {focused.reason || "This outfit is unavailable in the active board."}
            </p>
          </div>

          {focused.blockingGarments && focused.blockingGarments.length > 0 && (
            <div className="flex flex-wrap justify-center gap-1">
              {focused.blockingGarments.map((g) => (
                <span
                  key={g.id}
                  className="px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[0.6875rem] uppercase text-[var(--ink-primary)]"
                >
                  {g.name} · {g.laundryState.replace(/_/g, " ")} · {g.status}
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-wrap justify-center gap-1.5 pt-1">
            {focused.status === "archived" && canRestoreFocusedArchive && (
              <button
                type="button"
                disabled={restoringFocused}
                onClick={async () => {
                  setRestoringFocused(true);
                  try {
                    await onRestoreArchived(focused.signatureHash);
                  } finally {
                    setRestoringFocused(false);
                  }
                }}
                className="action-cell action-cell--volt tap-dense"
              >
                {restoringFocused ? (
                  <HeimdallActionBusy label="RESTORING" tone="volt" />
                ) : (
                  "RESTORE OUTFIT ->"
                )}
              </button>
            )}
            {focused.status === "archived" && (
              <button
                type="button"
                onClick={() => navigate({ archivedOpen: true })}
                className="action-cell tap-dense"
              >
                VIEW ARCHIVES
              </button>
            )}
            {focused.status === "in_laundry" && (
              <button
                type="button"
                onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })}
                className="action-cell action-cell--volt tap-dense"
              >
                CHECK CARE -&gt;
              </button>
            )}
            {focused.status === "mode_or_weather_veto" && focused.suggestedMode && (
              <button
                type="button"
                onClick={() =>
                  navigate({
                    mode: focused.suggestedMode!,
                    vibe: "all",
                    outfit: focused.signatureHash,
                    look: 1,
                  })
                }
                className="action-cell action-cell--volt tap-dense"
              >
                SWITCH TO {focused.suggestedMode.replace(/_/g, " ").toUpperCase()} -&gt;
              </button>
            )}
            {focused.status === "pin_mismatch" && (
              <button
                type="button"
                onClick={() => navigate({ locked: [], outfit: focused.signatureHash, look: 1 })}
                className="action-cell action-cell--volt tap-dense"
              >
                CLEAR PINS -&gt;
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate({ outfit: null, look: 1 })}
              className="action-cell tap-dense"
            >
              RETURN TO {modeLabel.toUpperCase()}
            </button>
          </div>
        </div>
      </section>
    );
  }

  // Empty state (fits cleanly inside locked 100dvh frame)
  if (activeDeck.length === 0 && !currentOutfit) {
    const hasFilterScope =
      route.vibe !== "all" || route.photosOnly || route.locked.length > 0;
    return (
      <section className="flex-1 min-h-0 flex flex-col justify-center">
        <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-5">
          <p className="text-xs font-semibold text-[var(--ink-primary)] uppercase tracking-[0.06em]">
            {hasFilterScope && outfits.length > 0
              ? "NO LOOKS MATCH YOUR ACTIVE STAGE FILTERS."
              : garmentsCount === 0
                ? "YOUR CLOSET IS EMPTY — IMPORT PHOTOS OR A ZIP TO START."
                : missingCoreSlots.length > 0
                  ? `MISSING CORE SLOTS: ${missingCoreSlots.join(" + ").toUpperCase()}.`
                  : hasCasualFallbackOutfits
                    ? `ZERO FORMAL LOOKS FOR ${modeLabel.toUpperCase()} — WEEKEND LOOKS READY.`
                    : "NO CLEAN OUTFITS MATCH YOUR ACTIVE CONSTRAINTS."}
          </p>

          <div className="flex flex-wrap justify-center gap-2">
            {hasFilterScope && (
              <button
                type="button"
                onClick={() => {
                  onClearShuffle();
                  navigate({ locked: [], vibe: "all", photosOnly: false, outfit: null, look: 1 });
                }}
                className="action-cell action-cell--volt tap"
              >
                RESET STAGE FILTERS
              </button>
            )}
            {garmentsCount === 0 && (
              <button
                type="button"
                onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
                className="action-cell action-cell--volt tap"
              >
                IMPORT WARDROBE -&gt;
              </button>
            )}
            {(hasFallbackTaggedInCloset || retagQueueCount > 0) && (
              <button
                type="button"
                onClick={() => navigate({ tab: "queues", queueView: "retag" }, { scrollTop: true })}
                className="action-cell action-cell--volt tap"
              >
                VISION RE-TAG -&gt;
              </button>
            )}
            {missingCoreSlots.length > 0 && garmentsCount > 0 && (
              <button
                type="button"
                onClick={() => navigate({ tab: "closet" }, { scrollTop: true })}
                className="action-cell action-cell--cyan tap"
              >
                OPEN CLOSET -&gt;
              </button>
            )}
            {hasCasualFallbackOutfits && (
              <button
                type="button"
                onClick={() =>
                  navigate({ mode: "casual_weekend", locked: [], outfit: null, look: 1 })
                }
                className="action-cell action-cell--volt tap"
              >
                SWITCH TO WEEKEND -&gt;
              </button>
            )}
            {archivedCount > 0 && (
              <button
                type="button"
                onClick={() => navigate({ archivedOpen: true })}
                className="action-cell action-cell--crimson tap"
              >
                ARCHIVES ({archivedCount})
              </button>
            )}
            <button
              type="button"
              onClick={() => navigate({ tab: "laundry" }, { scrollTop: true })}
              className="action-cell tap"
            >
              CHECK CARE -&gt;
            </button>
          </div>
        </div>
      </section>
    );
  }

  const isFilteredScope = route.vibe !== "all" || route.photosOnly;
  const displayTotal = isFilteredScope
    ? activeDeck.length
    : Math.max(activeDeck.length, totalOutfitsCount || activeDeck.length);
  const activePieces = currentOutfit ? extractOutfitPieces(currentOutfit) : [];
  const activeHeadline = currentOutfit ? buildOutfitEditorialHeadline(currentOutfit) : "";
  const activeHasLookbook = Boolean(currentOutfit?.lookbookImage);
  const activeCutoutMode =
    !activeHasLookbook ||
    (currentOutfit !== null && preferCutoutsHash === currentOutfit.signatureHash);
  const activeDegraded =
    currentOutfit?.lookbookMatchType === "exact" && activeHasLookbook
      ? getDegradedBadgeInfo(currentOutfit.lookbookRenderMeta)
      : null;

  const virtualWin = resolveVirtualStageWindow(resolvedIndex, activeDeck.length, 2);
  const stageSlides =
    isOffDeckFocus && currentOutfit
      ? [currentOutfit]
      : activeDeck.length > 0
        ? activeDeck
        : currentOutfit
          ? [currentOutfit]
          : [];
  const activeSubVibeDef =
    getSubVibesForMode(mode).find((s) => s.id === route.vibe) ?? getSubVibesForMode(mode)[0];

  return (
    <section className="flex-1 min-h-0 flex flex-col gap-1.5">
      {/* Conditional Day-1 Calibrator Prompt (0px height once calibrated or dismissed) */}
      {showCalibratorPrompt && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-panel)] flex items-stretch justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-1.5 self-stretch pattern-hazard shrink-0 border-r border-[#090A0D]" />
            <span className="py-1 text-[0.6875rem] font-bold uppercase tracking-[0.05em] truncate">
              CAL.INIT // 30S TASTE ({activeLaneShortLabel})
            </span>
          </div>
          <div className="flex items-center gap-1 pr-1 py-0.5 shrink-0">
            <button
              type="button"
              onClick={onOpenCalibrator}
              className="action-cell action-cell--volt tap-dense px-2.5 py-1 text-[0.6875rem] font-bold"
            >
              START -&gt;
            </button>
            <button
              type="button"
              aria-label="Dismiss calibrator prompt"
              onClick={onDismissCalibratorPrompt}
              className="action-cell tap-dense px-2 py-1 text-[0.6875rem]"
            >
              [X]
            </button>
          </div>
        </div>
      )}

      {/* Deep-Link Off-Board / Filtered-Out Micro-Banner */}
      {selection.kind === "filtered_out" && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-2 py-1 flex items-center justify-between gap-1.5 text-[0.6875rem] uppercase">
          <span className="truncate font-semibold">
            LINK #{selection.signatureHash.slice(0, 6)} // HIDDEN BY FILTER
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() =>
                navigate({
                  ...(route.photosOnly && !selection.outfit.lookbookImage
                    ? { photosOnly: false }
                    : {}),
                  ...(route.vibe !== "all" && !activeSubVibeDef.match(selection.outfit)
                    ? { vibe: "all" }
                    : {}),
                  outfit: selection.signatureHash,
                  look: 1,
                })
              }
              className="action-cell action-cell--volt tap-dense px-2 py-0.5 text-[0.6875rem]"
            >
              SHOW
            </button>
            <button
              type="button"
              onClick={() => navigate({ outfit: null, look: 1 })}
              className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem]"
            >
              BACK
            </button>
          </div>
        </div>
      )}
      {selection.kind === "focused_off_board" && (
        <div className="shrink-0 border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-2 py-1 flex items-center justify-between gap-1.5 text-[0.6875rem] uppercase">
          <span className="truncate font-semibold">
            LINK #{selection.focused.signatureHash.slice(0, 6)} //{" "}
            {selection.focused.reason || "OUTSIDE TOP 75"}
          </span>
          <button
            type="button"
            onClick={() => navigate({ outfit: null, look: 1 })}
            className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem] shrink-0"
          >
            RETURN
          </button>
        </div>
      )}
      {/* Conditional Active-Constraint & Shortlist Micro-Bar (0px height at rest!) */}
      {(filterChips.length > 0 || shortlistedOutfits.length >= 2) && (
        <div className="shrink-0 stock-tyvek border border-[#090A0D] px-2 py-1 flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0">
            {filterChips.map((chip) => (
              <button
                key={`${chip.key}-${chip.targetId ?? chip.label}`}
                type="button"
                onClick={() => {
                  if (chip.key === "pin" && chip.targetId) onToggleLock(chip.targetId);
                  else if (chip.key === "vibe") navigate({ vibe: "all", outfit: null, look: 1 });
                  else if (chip.key === "photos")
                    navigate({ photosOnly: false, outfit: null, look: 1 });
                  else if (chip.key === "shuffle") onClearShuffle();
                }}
                className="tap-dense px-1.5 py-0.5 bg-[#F3F4F0] border border-[#090A0D] text-[#090A0D] text-[0.6875rem] font-bold uppercase whitespace-nowrap inline-flex items-center gap-1 shrink-0"
              >
                <span className="truncate max-w-[130px]">{chip.label}</span>
                <span>[X]</span>
              </button>
            ))}
            {shortlistedOutfits.length >= 2 && (
              <button
                type="button"
                onClick={() => navigate({ view: "deck", compare: true })}
                className="tap-dense px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] text-[0.6875rem] font-bold uppercase whitespace-nowrap shrink-0"
              >
                COMPARE ★ [{shortlistedOutfits.length}]
              </button>
            )}
          </div>

          {filterChips.length > 1 && (
            <button
              type="button"
              onClick={() => {
                onClearShuffle();
                navigate({ locked: [], vibe: "all", photosOnly: false, outfit: null, look: 1 });
              }}
              className="tap-dense px-1.5 text-[0.6875rem] font-bold uppercase text-[#090A0D] shrink-0"
            >
              RESET
            </button>
          )}
        </div>
      )}

      {/* Full-Stage Darkroom Contact-Sheet Plate */}
      <div className="flex-1 min-h-0 border border-[var(--border-strong)] bg-[#090A0D] flex flex-col overflow-hidden">
        {/* Top Film-Rebate Bar */}
        <div className="contact-frame__rebate shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="text-[#F2F4F0] font-bold tabular-nums whitespace-nowrap"
              aria-live="polite"
              aria-atomic="true"
            >
              {isOffDeckFocus
                ? `LINK / ${String(displayTotal).padStart(2, "0")}`
                : `FRM ${String(resolvedIndex + 1).padStart(2, "0")} / ${String(displayTotal).padStart(2, "0")}`}
            </span>

            {activeDeck.length > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  data-mobile-prev-look=""
                  aria-label="Previous look"
                  disabled={resolvedIndex <= 0}
                  onClick={() => stepToIndex(resolvedIndex - 1)}
                  className="tap-dense px-2 border border-[#3B414F] bg-[#101217] text-[#F2F4F0] font-bold disabled:opacity-35"
                >
                  &lt;
                </button>
                <button
                  type="button"
                  data-mobile-next-look=""
                  aria-label="Next look"
                  disabled={
                    resolvedIndex >= activeDeck.length - 1 &&
                    (boardReady || activeDeck.length >= displayTotal)
                  }
                  onClick={() => {
                    if (
                      resolvedIndex >= activeDeck.length - 1 &&
                      !boardReady &&
                      displayTotal > activeDeck.length
                    ) {
                      onEnsureBoard();
                      return;
                    }
                    stepToIndex(resolvedIndex + 1);
                  }}
                  className="tap-dense px-2 border border-[#3B414F] bg-[#101217] text-[#F2F4F0] font-bold disabled:opacity-35"
                >
                  &gt;
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {activeDegraded && (
              <span
                className={`vinyl-sticker ${activeDegraded.toneClass} text-[0.625rem]`}
                title={activeDegraded.title}
              >
                {activeDegraded.label}
              </span>
            )}
            {activeHasLookbook ? (
              currentOutfit?.lookbookMatchType === "exact" ? (
                <span className="vinyl-sticker text-[0.625rem]">1:1 EXACT</span>
              ) : (
                <>
                  <span className="dymo-punch border border-[#3B414F] text-[0.625rem]">TWIN</span>
                  {(canDirectRender || liveGenEnabled) && currentOutfit && (
                    <button
                      type="button"
                      disabled={
                        stageRenderBusyHash === currentOutfit.signatureHash ||
                        activeBakingHashes.includes(currentOutfit.signatureHash)
                      }
                      onClick={async () => {
                        setStageRenderBusyHash(currentOutfit.signatureHash);
                        try {
                          await onGenerateLiveLookbook(currentOutfit);
                        } finally {
                          setStageRenderBusyHash(null);
                        }
                      }}
                      title="Render an exact 1:1 portrait directly"
                      className="tap-dense px-2 border border-[#C8FF00] bg-[#090A0D] text-[#C8FF00] hover:bg-[#C8FF00] hover:text-[#090A0D] text-[0.6875rem] font-bold uppercase whitespace-nowrap disabled:opacity-45"
                    >
                      {stageRenderBusyHash === currentOutfit.signatureHash ||
                      activeBakingHashes.includes(currentOutfit.signatureHash)
                        ? "1:1..."
                        : "1:1 ->"}
                    </button>
                  )}
                </>
              )
            ) : currentOutfit ? (
              <span className="vinyl-sticker text-[0.625rem]">
                {currentOutfit.totalScore}%
              </span>
            ) : null}

            {activeHasLookbook && currentOutfit && (
              <button
                type="button"
                onClick={() =>
                  setPreferCutoutsHash((prev) =>
                    prev === currentOutfit.signatureHash ? null : currentOutfit.signatureHash
                  )
                }
                className={`tap-dense px-2 border text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                  activeCutoutMode
                    ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                    : "border-[#3B414F] bg-[#101217] text-[#F2F4F0]"
                }`}
              >
                {activeCutoutMode ? "[PHOTO]" : "[CUTOUTS]"}
              </button>
            )}
          </div>
        </div>

        {/* Horizontal Snap Visual Plate */}
        <div
          ref={scrollerRef}
          role="region"
          aria-roledescription="carousel"
          aria-label="Today ranked looks"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              stepToIndex(resolvedIndex - 1);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              stepToIndex(resolvedIndex + 1);
            } else if (e.key === "Home") {
              e.preventDefault();
              stepToIndex(0);
            } else if (e.key === "End") {
              e.preventDefault();
              stepToIndex(activeDeck.length - 1);
            }
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.clientWidth <= 0 || activeDeck.length === 0) return;
            const idx = resolveMobileCarouselIndex(
              el.scrollLeft,
              el.clientWidth,
              0,
              activeDeck.length
            );
            const nextHash = activeDeck[idx]?.signatureHash ?? null;
            if (idx !== resolvedIndex || nextHash !== activeHash) {
              setActiveIdx(idx);
              setActiveHash(nextHash);
            }
          }}
          className="flex-1 min-h-0 flex overflow-x-auto snap-x snap-mandatory no-scrollbar focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)]"
        >
          {stageSlides.map(
            (slideOutfit, sIdx) => {
              const hydrated = isOffDeckFocus || isSlideInVirtualWindow(sIdx, virtualWin);
              const lbSrc = appendMediaVersion(
                slideOutfit.lookbookImage,
                slideOutfit.lookbookVersion
              );
              const slideShowCutouts =
                !lbSrc || preferCutoutsHash === slideOutfit.signatureHash;
              const slidePieces = hydrated ? extractOutfitPieces(slideOutfit) : [];
              const slideTitle = hydrated ? buildOutfitEditorialHeadline(slideOutfit) : "";
              const isBaking = activeBakingHashes.includes(slideOutfit.signatureHash);
              const isRendering =
                stageRenderBusyHash === slideOutfit.signatureHash || isBaking;

              return (
                <div
                  key={slideOutfit.signatureHash}
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`Look ${sIdx + 1} of ${displayTotal}`}
                  className="w-full h-full shrink-0 snap-center flex flex-col min-h-0 overflow-hidden"
                >
                  {!hydrated ? (
                    <div className="flex-1 min-h-0 bg-[#090A0D]" />
                  ) : !slideShowCutouts && lbSrc ? (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() =>
                        openLightbox({
                          src: lbSrc,
                          alt: `Full-body lookbook #${sIdx + 1}`,
                          title: slideTitle,
                          subtitle: `${slideOutfit.totalScore}% MATCH · PEEL ${slideOutfit.peeledScore} · #${slideOutfit.signatureHash.slice(0, 6)}`,
                          badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // 1:1 LOOKBOOK`,
                          surface: "dark",
                        })
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openLightbox({
                            src: lbSrc,
                            alt: `Full-body lookbook #${sIdx + 1}`,
                            title: slideTitle,
                            subtitle: `${slideOutfit.totalScore}% MATCH · PEEL ${slideOutfit.peeledScore} · #${slideOutfit.signatureHash.slice(0, 6)}`,
                            badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // 1:1 LOOKBOOK`,
                            surface: "dark",
                          });
                        }
                      }}
                      className="relative flex-1 min-h-0 w-full bg-[#090A0D] overflow-hidden cursor-zoom-in"
                    >
                      <img
                        src={lbSrc}
                        alt={`Full-body lookbook #${sIdx + 1}`}
                        loading={sIdx <= 1 ? "eager" : "lazy"}
                        fetchPriority={sIdx === 0 ? "high" : undefined}
                        decoding="async"
                        className="w-full h-full object-cover object-top"
                      />
                      <HeimdallFrameScanner
                        active={isRendering}
                        mode={isBaking ? "bake" : "render"}
                      />
                      <span className="absolute bottom-2 right-2 px-2 py-0.5 bg-[#090A0D]/90 border border-[#3B414F] text-[#F2F4F0] text-[0.6875rem] font-bold uppercase tracking-[0.06em]">
                        [+] ZOOM
                      </span>
                    </div>
                  ) : (
                    <div className="stock-tyvek flex-1 min-h-0 w-full p-2 flex flex-col justify-between gap-2 overflow-hidden">
                      <div
                        className={`relative flex-1 min-h-0 grid ${
                          slidePieces.length > 4 ? "grid-cols-3" : "grid-cols-2"
                        } gap-[1px] bg-[#B5B8B0] border border-[#B5B8B0]`}
                      >
                        <HeimdallFrameScanner
                          active={isRendering}
                          mode={isBaking ? "bake" : "render"}
                        />
                        {slidePieces.map(({ role, item }) => {
                          const pieceSrc = studioCutoutDefault
                            ? item.cutoutImage
                            : item.cardImage;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() =>
                                openLightbox({
                                  src: pieceSrc,
                                  alt: item.name,
                                  title: item.name,
                                  subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                                  badge: `FRM ${String(sIdx + 1).padStart(2, "0")} // SPECIMEN`,
                                  surface: studioCutoutDefault ? "light" : "dark",
                                })
                              }
                              className="specimen-well border-0 p-1.5 flex flex-col items-center justify-center min-h-0 overflow-hidden"
                            >
                              <img
                                src={pieceSrc}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                className={`max-h-[82%] w-auto object-contain ${
                                  studioCutoutDefault ? "cutout-multiply" : ""
                                }`}
                              />
                              <span className="mt-1 text-[0.6875rem] uppercase tracking-[0.06em] text-[#4A505C] font-semibold truncate max-w-full">
                                {role} [+]
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {!lbSrc && (
                        <OutfitRenderActions
                          outfit={slideOutfit}
                          liveGenEnabled={liveGenEnabled}
                          canDirectRender={canDirectRender}
                          isQueuedForBake={bakeQueueHashes.includes(slideOutfit.signatureHash)}
                          isBakingInAntigravity={isBaking}
                          onGenerateLiveLookbook={onGenerateLiveLookbook}
                          onDirectRender={onGenerateLiveLookbook}
                          onQueueForBake={onQueueForBake}
                          onBusyChange={(b) =>
                            setStageRenderBusyHash(b ? slideOutfit.signatureHash : null)
                          }
                          surface="light"
                          compact
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            }
          )}
        </div>

        {/* Bottom Editorial & Swatch Caption (Taps open Dossier Sheet) */}
        {currentOutfit && (
          <button
            type="button"
            onClick={() => setDossierOpen(true)}
            className="shrink-0 w-full text-left bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t border-[var(--border-grid)] px-2.5 py-2 hover:bg-[var(--bg-recessed)]"
          >
            <div className="font-editorial text-lg leading-tight text-[var(--ink-primary)] truncate">
              {activeHeadline}
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]">
              <span className="inline-flex items-center gap-1.5 min-w-0 tabular-nums">
                <strong className="text-[var(--ink-primary)]">
                  {currentOutfit.totalScore}% MATCH
                </strong>
                <span>· PEEL {currentOutfit.peeledScore}</span>
                <span className="inline-flex items-center gap-1 ml-0.5">
                  {activePieces.map(({ item }) => {
                    const pinned = route.locked.includes(item.id);
                    return (
                      <span
                        key={item.id}
                        aria-hidden="true"
                        className={`inline-block w-2.5 h-2.5 border border-[#090A0D] ${
                          pinned ? "outline outline-2 outline-[var(--signal-volt)]" : ""
                        }`}
                        style={{ backgroundColor: item.dominantHex }}
                      />
                    );
                  })}
                </span>
                {currentOutfit.cautions.length > 0 && (
                  <span className="px-1 bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D] font-bold">
                    [!{currentOutfit.cautions.length}]
                  </span>
                )}
              </span>
              <span className="font-bold text-[var(--ink-primary)] shrink-0">SPEC [▲]</span>
            </div>
          </button>
        )}
      </div>

      {/* Single 3-Cell Hardware Trigger Row: [DOSSIER · N] | [WEAR TODAY ->] | [BRIEF] */}
      {currentOutfit && (
        <div
          role="region"
          aria-label="Active look actions"
          className="shrink-0 grid grid-cols-[auto_minmax(0,1fr)_auto] gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]"
        >
          <button
            type="button"
            data-mobile-dossier-trigger=""
            aria-haspopup="dialog"
            aria-expanded={dossierOpen}
            onClick={() => setDossierOpen(true)}
            className="tap min-h-[46px] px-2.5 bg-[var(--bg-panel)] text-[var(--ink-primary)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] inline-flex items-center gap-1 whitespace-nowrap"
          >
            <span>DOSSIER · {activePieces.length}</span>
            {route.locked.length > 0 && (
              <span className="px-1 bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] text-[0.625rem]">
                {route.locked.length}P
              </span>
            )}
          </button>

          <button
            type="button"
            data-mobile-wear-trigger=""
            disabled={dockBusy !== null}
            onClick={async () => {
              setDockBusy("wear");
              try {
                await handleStageWearOutfit(currentOutfit, false);
              } finally {
                setDockBusy(null);
              }
            }}
            className="tap min-h-[46px] px-3 action-cell action-cell--volt border-0 justify-center text-xs font-bold whitespace-nowrap"
          >
            {dockBusy === "wear" ? (
              <HeimdallActionBusy label="LOGGING" tone="volt" />
            ) : (
              "WEAR TODAY ->"
            )}
          </button>

          <button
            type="button"
            data-mobile-brief-trigger=""
            disabled={dockBusy !== null}
            onClick={async () => {
              setDockBusy("brief");
              try {
                await handleStageWearOutfit(currentOutfit, true);
              } finally {
                setDockBusy(null);
              }
            }}
            title="Log outfit without consuming shirt laundry wear budget"
            className="tap min-h-[46px] px-3 bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap disabled:opacity-45"
          >
            {dockBusy === "brief" ? "..." : "BRIEF"}
          </button>
        </div>
      )}

      {dossierOpen && (
        <MobileOutfitDossierSheet
          open={dossierOpen}
          onClose={() => setDossierOpen(false)}
          outfit={currentOutfit}
          rank={resolvedIndex + 1}
          lockedIds={route.locked}
          studioCutoutDefault={studioCutoutDefault}
          liveGenEnabled={liveGenEnabled}
          canDirectRender={canDirectRender}
          isShortlisted={
            currentOutfit ? shortlistHashes.includes(currentOutfit.signatureHash) : false
          }
          isQueuedForBake={
            currentOutfit ? bakeQueueHashes.includes(currentOutfit.signatureHash) : false
          }
          isBakingInAntigravity={
            currentOutfit ? activeBakingHashes.includes(currentOutfit.signatureHash) : false
          }
          swapFeedback={swapFeedback}
          onToggleLock={onToggleLock}
          onSwapSlot={handleDossierSwap}
          onToggleShortlist={(o) => onToggleShortlistHash(o.signatureHash)}
          onWearOutfit={handleStageWearOutfit}
          onFeedback={onFeedback}
          onArchiveOutfit={handleStageArchiveOutfit}
          onGenerateLiveLookbook={onGenerateLiveLookbook}
          onDirectRender={onGenerateLiveLookbook}
          onRegenerateOutfit={onRegenerateOutfit}
          onDeleteLookbook={onDeleteLookbook}
          onQueueForBake={onQueueForBake}
        />
      )}

      {route.compare && shortlistedOutfits.length > 0 && (
        <MobileShortlistCompareSheet
          open={route.compare}
          onClose={() => navigate({ compare: false })}
          mode={mode}
          shortlistedOutfits={shortlistedOutfits}
          studioCutoutDefault={studioCutoutDefault}
          liveGenEnabled={liveGenEnabled}
          canDirectRender={canDirectRender}
          bakeQueueHashes={bakeQueueHashes}
          activeBakingHashes={activeBakingHashes}
          onClearShortlist={() => {
            onClearShortlist();
            navigate({ compare: false });
          }}
          onRemoveShortlist={(o) => {
            const removingLast =
              shortlistHashes.length <= 1 && shortlistHashes.includes(o.signatureHash);
            onToggleShortlistHash(o.signatureHash);
            if (removingLast) navigate({ compare: false });
          }}
          onFocusOutfit={(hash) => {
            setActiveHash(hash);
            navigate({ outfit: hash, look: 1, compare: false });
          }}
          onWearOutfit={handleStageWearOutfit}
          onGenerateLiveLookbook={onGenerateLiveLookbook}
          onDirectRender={onGenerateLiveLookbook}
          onQueueForBake={onQueueForBake}
        />
      )}
    </section>
  );
}

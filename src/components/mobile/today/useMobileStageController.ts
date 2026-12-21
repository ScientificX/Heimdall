"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { resolveDeckSelection } from "@/shared/deck-selection";
import {
  filterMobileStageDeck,
  shouldPrefetchMobileBoard,
  summarizeActiveStageFilters,
} from "@/shared/mobile-stage";
import {
  extractOutfitPieces,
  findBestSlotSwap,
  type LiveSlotSwapFeedback,
  type SwappableSlotRole,
} from "@/shared/sub-vibes";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/useMobileStageController
 *
 * OWNS:
 *   Slide/hash synchronization, lazy `head (5) -> board (75)` prefetching,
 *   queued in-place `[SWAP]` execution, and stage action wrappers for
 *   `MobileTodayStage`.
 *
 * COLLABORATORS:
 *   - Upstream: `WorkspacePanelContext` (`state`, `route`, `workspace`, `actions`, `navigate`)
 *   - Siblings: `MobileTodayStage.tsx`, `@/shared/mobile-stage`, `@/shared/deck-selection`, `@/shared/sub-vibes`
 *
 * INVARIANTS & TRAPS:
 *   - Never triggers `ensureBoard()` on initial load at slide 0 with default filters (preserves HD-041 2-request paint).
 *   - Clears `swapTimerRef` on unmount and advances `activeHash` before mutating URL on Wear/Archive of deep-linked looks.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Wrong slide active after filter/mode switch -> `resolvedIndex` & `lockSig` reset effect
 *   - `[SWAP]` ignored on first tap of Top-5 head -> `pendingSwapRef` + `boardReady` effect
 *   - Stage stays on 5 looks past slide 4 -> `shouldPrefetchMobileBoard()` effect
 */

/*
 * ============================================================================
 * MOBILE STAGE LIFECYCLE & PRECEDENCE STATE MACHINE
 * ============================================================================
 *
 *  [1] ACTIVE LOOK PRECEDENCE (resolved via `resolveDeckSelection`)
 *      ?outfit=<hash> deep link
 *         └─(absent)──> ?look=<1..75> URL index
 *                          └─(absent)──> local `activeHash` swipe anchor
 *                                           └─(absent)──> index 0 (clamped)
 *
 *  [2] LAZY HEAD (5) ──> BOARD (75) UPGRADE (`ensureBoard()`)
 *      headReady === true && !boardReady && !boardPending
 *         ├─ slide >= 3 (Look 04+) ───────────────────┐
 *         ├─ subVibe !== "all" ───────────────────────┤
 *         ├─ photosOnly (1:1 filter) === true ────────┼──> onEnsureBoard()
 *         ├─ shuffledOrder !== null ──────────────────┤
 *         ├─ shortlistHashes.length > 0 ──────────────┤
 *         └─ user taps [SWAP] when total > loaded ────┘
 *
 *  [3] QUEUED [SWAP] BEFORE BOARD READY (`pendingSwapRef`)
 *      handleDossierSwap(slot, itemId)
 *         ├─ boardReady || total <= loaded ──> executeSlotSwap() immediately
 *         └─ head-only (5 of 75) ──────────> store pendingSwapRef
 *                                            call onEnsureBoard()
 *                                            show "LOADING FULL 75-LOOK BOARD..."
 *                                            when boardReady flips true:
 *                                              drain pendingSwapRef -> executeSlotSwap()
 * ============================================================================
 */

export function useMobileStageController({
  ctx,
  shuffledOrder,
  shortlistHashes,
}: {
  ctx: WorkspacePanelContext;
  shuffledOrder: string[] | null;
  shortlistHashes: string[];
}) {
  const { state, route, mode, workspace, actions, navigate } = ctx;
  const outfits = state.todayOutfits ?? workspace.todayOutfits;
  const totalOutfitsCount = state.todayOutfitsTotal ?? workspace.todayOutfitsTotal;
  const headReady = workspace.headReady;
  const boardReady = workspace.boardReady;
  const boardPending = workspace.boardStatus === "loading";
  const focusedOutfit = state.focusedOutfit ?? workspace.focusedOutfit ?? null;
  const isResolvingFocused = Boolean(route.outfit && !workspace.boardReady && !workspace.boardError);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSwapRef = useRef<{ slotKey: SwappableSlotRole; currentItemId: string } | null>(null);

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
    for (const g of state.garments || []) map.set(g.id, g.name);
    for (const o of outfits) {
      for (const p of extractOutfitPieces(o)) {
        if (!map.has(p.item.id)) map.set(p.item.id, p.item.name);
      }
    }
    return map;
  }, [state.garments, outfits]);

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
    () => resolveDeckSelection({
      allOutfits: outfits, activeDeck, outfitHash: route.outfit,
      lookIndex: Math.max(0, route.look - 1), focusedOutfit, isResolvingFocused,
      pinnedHash: route.outfit === null ? activeHash : null,
    }),
    [outfits, activeDeck, route.outfit, route.look, focusedOutfit, isResolvingFocused, activeHash]
  );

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

  useEffect(() => {
    if (!headReady) return;
    if (shouldPrefetchMobileBoard({
      activeIndex: resolvedIndex, boardReady, boardPending, subVibe: route.vibe,
      lookbookOnly: route.photosOnly, isShuffled: Boolean(shuffledOrder), shortlistCount: shortlistHashes.length,
    })) workspace.ensureBoard();
  }, [headReady, resolvedIndex, boardReady, boardPending, route.vibe, route.photosOnly, shuffledOrder, shortlistHashes.length, workspace]);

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
      await actions.handleWearOutfit(o, briefOnly);
    },
    [route.outfit, getNextNeighborHash, navigate, actions]
  );

  const handleStageArchiveOutfit = useCallback(
    async (o: ScoredOutfit) => {
      if (route.outfit === o.signatureHash) {
        const nextHash = getNextNeighborHash(o.signatureHash);
        setActiveHash(nextHash);
        navigate({ outfit: nextHash, look: 1 }, { replace: true });
      }
      await actions.handleArchiveOutfit(o);
    },
    [route.outfit, getNextNeighborHash, navigate, actions]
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
        workspace.ensureBoard();
        setSwapFeedback({
          note: "LOADING FULL 75-LOOK BOARD FOR SLOT SWAP...",
          tone: "volt",
        });
        return;
      }
      executeSlotSwap(slotKey, currentItemId);
    },
    [boardReady, totalOutfitsCount, outfits.length, workspace, executeSlotSwap]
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

  return {
    outfits, totalOutfitsCount, headReady, boardReady, scrollerRef,
    activeHash, setActiveHash, setActiveIdx, preferCutoutsHash, setPreferCutoutsHash,
    dossierOpen, setDossierOpen, swapFeedback, dockBusy, setDockBusy,
    stageRenderBusyHash, setStageRenderBusyHash, restoringFocused, setRestoringFocused,
    activeDeck, selection, resolvedIndex, isOffDeckFocus, currentOutfit,
    shortlistedOutfits, filterChips, stepToIndex, handleDossierSwap,
    handleStageWearOutfit, handleStageArchiveOutfit,
  };
}

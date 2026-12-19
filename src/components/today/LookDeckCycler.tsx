"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OutfitCard, type SwappableSlotRole } from "@/components/today/OutfitCard";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { resolveAdjacentDeckIndex, resolveDeckSelection } from "@/shared/deck-selection";
import { appendMediaVersion } from "@/shared/media-url";
import type { DayMode, FocusedOutfitResolution, ScoredOutfit } from "@/types";

interface LookDeckCyclerProps {
  mode: DayMode;
  modeLabel: string;
  weatherSpineLabel?: string;
  outfits: ScoredOutfit[];
  lockedIds: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender?: boolean;
  lookIndex: number;
  outfitHash: string | null;
  focusedOutfit?: FocusedOutfitResolution | null;
  isResolvingFocused?: boolean;
  canRestoreFocusedArchive?: boolean;
  subVibe: string;
  lookbookOnly: boolean;
  showCompare: boolean;
  bakeQueueHashes?: string[];
  activeBakingHashes?: string[];
  onDeckRouteChange: (
    patch: { look?: number; outfit?: string | null; vibe?: string; photosOnly?: boolean; compare?: boolean },
    opts?: { replace?: boolean }
  ) => void;
  onExitToTopFive: () => void;
  onSwitchModeForOutfit?: (mode: DayMode, signatureHash: string) => void;
  onClearPinsForOutfit?: (signatureHash: string) => void;
  onRestoreArchived?: (signatureHash: string) => Promise<void>;
  onOpenArchivedQueue?: () => void;
  onOpenLaundryHub?: () => void;
  onToggleLock: (id: string) => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

interface SubVibeDef {
  id: string;
  label: string;
  match: (o: ScoredOutfit) => boolean;
}

function getSubVibesForMode(mode: DayMode): SubVibeDef[] {
  if (mode === "evening_drinks") {
    return [
      { id: "all", label: "All Evening", match: () => true },
      {
        id: "blazer_suiting",
        label: "Blazer & Suiting",
        match: (o) => Boolean(o.slots.blazer) || o.slots.midLayer?.subcategory === "waistcoat",
      },
      {
        id: "dark_knit",
        label: "Dark Knit & Layer",
        match: (o) => Boolean(o.slots.midLayer) && !o.slots.blazer,
      },
      {
        id: "coat_night",
        label: "Coat & Jacket Night",
        match: (o) => Boolean(o.slots.outerwear),
      },
      {
        id: "smart_solo",
        label: "Smart Polo & Shirt",
        match: (o) => !o.slots.blazer && !o.slots.midLayer && !o.slots.outerwear,
      },
      {
        id: "dark_denim",
        label: "Dark Denim & Boots",
        match: (o) =>
          o.slots.trousers?.subcategory === "jeans" ||
          o.slots.trousers?.subcategory === "denim_skirt",
      },
      {
        id: "dresses_skirts",
        label: "Dresses & Skirts",
        match: (o) =>
          o.slots.baseTop.category === "dress_jumpsuit" ||
          o.slots.trousers?.category === "skirt",
      },
    ];
  }

  if (mode === "casual_weekend") {
    return [
      { id: "all", label: "All Weekend", match: () => true },
      {
        id: "jackets_gilets",
        label: "Jackets & Gilets",
        match: (o) => Boolean(o.slots.outerwear) || Boolean(o.slots.blazer),
      },
      {
        id: "knits_hoodies",
        label: "Knits & Hoodies",
        match: (o) => Boolean(o.slots.midLayer),
      },
      {
        id: "shirts_polos",
        label: "Shirts & Polos",
        match: (o) =>
          !o.slots.midLayer &&
          !o.slots.outerwear &&
          (o.slots.baseTop.category === "shirt" ||
            o.slots.baseTop.subcategory === "pique_polo" ||
            o.slots.baseTop.subcategory === "knit_polo"),
      },
      {
        id: "tees_shorts",
        label: "Tees & Warm Weather",
        match: (o) =>
          o.slots.trousers?.subcategory === "joggers_shorts" ||
          o.slots.baseTop.category === "dress_jumpsuit" ||
          o.slots.trousers?.category === "skirt" ||
          o.slots.baseTop.subcategory === "t_shirt" ||
          o.slots.baseTop.subcategory === "graphic_tee",
      },
    ];
  }

  return [
    { id: "all", label: "All Looks", match: () => true },
    {
      id: "blazers",
      label: "Blazers & Tailoring",
      match: (o) => Boolean(o.slots.blazer) || o.slots.midLayer?.subcategory === "waistcoat",
    },
    {
      id: "knits",
      label: "Quarter-Zips & Knits",
      match: (o) => Boolean(o.slots.midLayer) && o.slots.midLayer?.subcategory !== "waistcoat",
    },
    {
      id: "coats",
      label: "Coats & Gilets",
      match: (o) => Boolean(o.slots.outerwear),
    },
    {
      id: "solo",
      label: "Shirts & Dresses Solo",
      match: (o) => !o.slots.blazer && !o.slots.midLayer && !o.slots.outerwear,
    },
    {
      id: "one_piece_skirts",
      label: "Dresses & Skirts",
      match: (o) =>
        o.slots.baseTop.category === "dress_jumpsuit" ||
        o.slots.trousers?.category === "skirt",
    },
  ];
}

function getSlotId(o: ScoredOutfit, slotKey: SwappableSlotRole): string {
  if (slotKey === "outer") return o.slots.blazer?.id || o.slots.outerwear?.id || "none";
  if (slotKey === "midLayer") return o.slots.midLayer?.id || "none";
  if (slotKey === "baseTop") return o.slots.baseTop.id;
  if (slotKey === "trousers") return o.slots.trousers?.id || "none";
  return o.slots.footwear.id;
}

export function LookDeckCycler({
  mode,
  modeLabel,
  weatherSpineLabel,
  outfits,
  lockedIds,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender = false,
  lookIndex,
  outfitHash,
  focusedOutfit = null,
  isResolvingFocused = false,
  canRestoreFocusedArchive = false,
  subVibe,
  lookbookOnly,
  showCompare,
  bakeQueueHashes = [],
  activeBakingHashes = [],
  onDeckRouteChange,
  onExitToTopFive,
  onSwitchModeForOutfit,
  onClearPinsForOutfit,
  onRestoreArchived,
  onOpenArchivedQueue,
  onOpenLaundryHub,
  onToggleLock,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
}: LookDeckCyclerProps) {
  const { openLightbox } = useImageLightbox();
  const [shuffledOrder, setShuffledOrder] = useState<string[] | null>(null);
  const [shortlistHashes, setShortlistHashes] = useState<string[]>([]);
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const [wearingHash, setWearingHash] = useState<string | null>(null);
  const [restoringFocused, setRestoringFocused] = useState(false);

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const pillRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setShuffledOrder(null);
  }, [mode]);

  const subVibes = useMemo(() => getSubVibesForMode(mode), [mode]);

  const scopeFiltered = useMemo(
    () => (lookbookOnly ? outfits.filter((o) => Boolean(o.lookbookImage)) : outfits),
    [outfits, lookbookOnly]
  );

  const subVibeCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const sv of subVibes) {
      counts.set(sv.id, scopeFiltered.filter(sv.match).length);
    }
    return counts;
  }, [subVibes, scopeFiltered]);

  const activeDeck = useMemo(() => {
    const sv = subVibes.find((s) => s.id === subVibe) || subVibes[0];
    const base = scopeFiltered.filter(sv.match);
    if (!shuffledOrder) return base;
    const orderMap = new Map(shuffledOrder.map((h, i) => [h, i]));
    return [...base].sort((a, b) => (orderMap.get(a.signatureHash) ?? 999) - (orderMap.get(b.signatureHash) ?? 999));
  }, [scopeFiltered, subVibes, subVibe, shuffledOrder]);

  const scopeKey = `${mode}|${subVibe}|${lookbookOnly ? 1 : 0}|${lookIndex}|${outfitHash ?? ""}|${lockedIds.join(",")}|${shuffledOrder ? shuffledOrder.join(",") : "r"}`;
  const [deckAnchor, setDeckAnchor] = useState<{
    outfits: ScoredOutfit[];
    key: string;
    hash: string | null;
  }>(() => {
    const clamped =
      activeDeck.length > 0 ? Math.min(Math.max(0, lookIndex), activeDeck.length - 1) : 0;
    return {
      outfits,
      key: scopeKey,
      hash: outfitHash === null ? (activeDeck[clamped]?.signatureHash ?? null) : null,
    };
  });

  if (deckAnchor.key !== scopeKey || deckAnchor.outfits !== outfits) {
    const clamped =
      activeDeck.length > 0 ? Math.min(Math.max(0, lookIndex), activeDeck.length - 1) : 0;
    let nextHash: string | null = null;
    if (outfitHash === null) {
      if (
        deckAnchor.key === scopeKey &&
        deckAnchor.hash &&
        activeDeck.some((o) => o.signatureHash === deckAnchor.hash)
      ) {
        nextHash = deckAnchor.hash;
      } else {
        nextHash = activeDeck[clamped]?.signatureHash ?? null;
      }
    }
    setDeckAnchor({ outfits, key: scopeKey, hash: nextHash });
  }

  const pinnedHash = deckAnchor.key === scopeKey && outfitHash === null ? deckAnchor.hash : null;

  const selection = useMemo(
    () =>
      resolveDeckSelection({
        allOutfits: outfits,
        activeDeck,
        outfitHash,
        lookIndex,
        focusedOutfit,
        isResolvingFocused,
        pinnedHash,
      }),
    [outfits, activeDeck, outfitHash, lookIndex, focusedOutfit, isResolvingFocused, pinnedHash]
  );

  const activeIndex = selection.kind === "deck_match" ? selection.index : null;
  const currentOutfit =
    selection.kind === "deck_match" ||
    selection.kind === "filtered_out" ||
    selection.kind === "focused_off_board"
      ? selection.outfit
      : null;

  const upgradeLookMatchHash =
    outfitHash === null && lookIndex > 0 && selection.kind === "deck_match"
      ? selection.outfit.signatureHash
      : null;

  useEffect(() => {
    if (upgradeLookMatchHash) {
      onDeckRouteChange({ outfit: upgradeLookMatchHash, look: 1 }, { replace: true });
    }
  }, [upgradeLookMatchHash, onDeckRouteChange]);

  const fullBodyCountInOccasion = useMemo(
    () => outfits.filter((o) => Boolean(o.lookbookImage)).length,
    [outfits]
  );

  const goNext = useCallback(
    (replace = false) => {
      const nextIdx = resolveAdjacentDeckIndex(activeDeck.length, activeIndex, "next");
      if (nextIdx === null) return;
      onDeckRouteChange({ outfit: activeDeck[nextIdx].signatureHash, look: 1 }, { replace });
    },
    [activeDeck, activeIndex, onDeckRouteChange]
  );

  const goPrev = useCallback(
    (replace = false) => {
      const prevIdx = resolveAdjacentDeckIndex(activeDeck.length, activeIndex, "prev");
      if (prevIdx === null) return;
      onDeckRouteChange({ outfit: activeDeck[prevIdx].signatureHash, look: 1 }, { replace });
    },
    [activeDeck, activeIndex, onDeckRouteChange]
  );

  const triggerShuffle = useCallback(() => {
    if (shuffledOrder) {
      setShuffledOrder(null);
      onDeckRouteChange({ outfit: null, look: 1 }, { replace: true });
      return;
    }
    const weighted = outfits
      .map((o) => ({
        hash: o.signatureHash,
        key: o.totalScore + (Math.random() * 14 - 7),
      }))
      .sort((a, b) => b.key - a.key)
      .map((x) => x.hash);
    setShuffledOrder(weighted);
    onDeckRouteChange({ outfit: null, look: 1 }, { replace: true });
  }, [outfits, shuffledOrder, onDeckRouteChange]);

  const toggleShortlist = useCallback(
    (outfit: ScoredOutfit) => {
      const removing = shortlistHashes.includes(outfit.signatureHash);
      setShortlistHashes((prev) =>
        prev.includes(outfit.signatureHash)
          ? prev.filter((h) => h !== outfit.signatureHash)
          : [...prev, outfit.signatureHash]
      );
      if (removing && shortlistHashes.length <= 1 && showCompare) {
        onDeckRouteChange({ compare: false });
      }
    },
    [shortlistHashes, showCompare, onDeckRouteChange]
  );

  const getNextNeighborHash = useCallback(
    (targetHash: string): string | null => {
      const remaining = activeDeck.filter((o) => o.signatureHash !== targetHash);
      if (remaining.length === 0) return null;
      if (activeIndex !== null) {
        return remaining[Math.min(activeIndex, remaining.length - 1)].signatureHash;
      }
      return remaining[0].signatureHash;
    },
    [activeDeck, activeIndex]
  );

  const handleWearOutfitFromDeck = useCallback(
    async (o: ScoredOutfit, briefOnly?: boolean) => {
      if (!briefOnly && outfitHash === o.signatureHash) {
        onDeckRouteChange(
          { outfit: getNextNeighborHash(o.signatureHash), look: 1 },
          { replace: true }
        );
      }
      await onWearOutfit(o, briefOnly);
    },
    [outfitHash, getNextNeighborHash, onDeckRouteChange, onWearOutfit]
  );

  const handleArchiveOutfitFromDeck = useMemo(
    () =>
      onArchiveOutfit
        ? async (o: ScoredOutfit) => {
            if (outfitHash === o.signatureHash) {
              onDeckRouteChange(
                { outfit: getNextNeighborHash(o.signatureHash), look: 1 },
                { replace: true }
              );
            }
            await onArchiveOutfit(o);
          }
        : undefined,
    [onArchiveOutfit, outfitHash, getNextNeighborHash, onDeckRouteChange]
  );

  const handleSwapSlot = useCallback(
    (slotKey: SwappableSlotRole, currentItemId: string) => {
      if (!currentOutfit || activeDeck.length === 0 || (activeIndex !== null && activeDeck.length <= 1)) {
        return;
      }
      const otherRoles: SwappableSlotRole[] = (
        ["outer", "midLayer", "baseTop", "trousers", "footwear"] as SwappableSlotRole[]
      ).filter((r) => r !== slotKey);

      let bestIdx = -1;
      let bestOverlap = -1;
      const startIdx = activeIndex ?? 0;
      const startStep = activeIndex === null ? 0 : 1;

      for (let step = startStep; step < activeDeck.length; step++) {
        const candIdx = (startIdx + step) % activeDeck.length;
        const cand = activeDeck[candIdx];
        if (getSlotId(cand, slotKey) === currentItemId) continue;

        let overlap = 0;
        for (const r of otherRoles) {
          if (getSlotId(cand, r) === getSlotId(currentOutfit, r)) {
            overlap += r === "outer" || r === "trousers" ? 2 : 1;
          }
        }
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestIdx = candIdx;
          if (overlap >= 5) break;
        }
      }

      if (bestIdx >= 0) {
        const nextLook = activeDeck[bestIdx];
        const nextName =
          slotKey === "outer"
            ? nextLook.slots.blazer?.name || nextLook.slots.outerwear?.name || "No outer layer"
            : slotKey === "midLayer"
              ? nextLook.slots.midLayer?.name || "No mid-layer"
              : slotKey === "baseTop"
                ? nextLook.slots.baseTop.name
                : slotKey === "trousers"
                  ? nextLook.slots.trousers?.name || "One-piece silhouette"
                  : nextLook.slots.footwear.name;
        onDeckRouteChange({ outfit: nextLook.signatureHash, look: 1 });
        setSwapNote(`SWAPPED ${slotKey === "baseTop" ? "TOP" : slotKey.toUpperCase()} -> ${nextName}`);
        if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
        swapTimerRef.current = setTimeout(() => setSwapNote(null), 2600);
      } else {
        setSwapNote("NO ALTERNATE PIECE IN FILTER // CLEAR SUB-VIBE OR PIN");
        if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
        swapTimerRef.current = setTimeout(() => setSwapNote(null), 2600);
      }
    },
    [currentOutfit, activeDeck, activeIndex, onDeckRouteChange]
  );

  useEffect(() => {
    if (activeDeck.length <= 1 || typeof window === "undefined") return;
    const baseIdx = activeIndex ?? 0;
    const indices = [
      (baseIdx + 1) % activeDeck.length,
      (baseIdx + 2) % activeDeck.length,
      (baseIdx - 1 + activeDeck.length) % activeDeck.length,
    ];
    for (const idx of indices) {
      const o = activeDeck[idx];
      if (o?.lookbookImage) {
        const im = new window.Image();
        im.src = appendMediaVersion(o.lookbookImage, o.lookbookVersion);
      }
    }
  }, [activeDeck, activeIndex]);

  useEffect(() => {
    if (activeIndex === null) return;
    const btn = pillRefs.current.get(activeIndex);
    if (btn) {
      btn.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
    }
  }, [activeIndex]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (e.key === "ArrowRight" || e.key === "j") {
        e.preventDefault();
        goNext(e.repeat);
      } else if (e.key === "ArrowLeft" || e.key === "k") {
        e.preventDefault();
        goPrev(e.repeat);
      } else if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        triggerShuffle();
      } else if ((e.key === "b" || e.key === "B") && currentOutfit) {
        e.preventDefault();
        toggleShortlist(currentOutfit);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        onDeckRouteChange({ photosOnly: !lookbookOnly, outfit: null, look: 1 });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goNext, goPrev, triggerShuffle, toggleShortlist, currentOutfit, onDeckRouteChange, lookbookOnly]);

  const shortlistedOutfits = useMemo(
    () => outfits.filter((o) => shortlistHashes.includes(o.signatureHash)),
    [outfits, shortlistHashes]
  );

  const counterLabel =
    activeIndex !== null
      ? `${String(activeIndex + 1).padStart(2, "0")}/${activeDeck.length}`
      : selection.kind === "filtered_out" ||
          selection.kind === "focused_off_board" ||
          selection.kind === "focused_unavailable" ||
          selection.kind === "focused_loading"
        ? `LINK/${activeDeck.length}`
        : "00/00";

  const activeSubVibeDef = subVibes.find((s) => s.id === subVibe) || subVibes[0];

  return (
    <div className="space-y-4">
      {/* 1. Spotlight Deck Telemetry Control Matrix */}
      <div className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch truncate min-w-0">
              SYS.DECK // {modeLabel} // [{counterLabel}]
            </span>
            <span className="hidden sm:inline-flex dymo-punch">
              {fullBodyCountInOccasion} 1:1 READY
            </span>
          </div>

          <div className="p-3 sm:p-4 space-y-3 reg-mark">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={onExitToTopFive}
                  className="action-cell shrink-0"
                >
                  [&lt;-] TOP 5
                </button>
                <div className="min-w-0">
                  <div className="font-display text-lg font-bold text-[var(--ink-primary)] leading-none truncate">
                    {modeLabel} CYCLER
                  </div>
                  <p className="text-[0.625rem] text-[var(--ink-muted)] hidden sm:block mt-1">
                    KEYS: [←/→] STEP · [S] SHUFFLE · [B] SHORTLIST · [F] 1:1 FILTER · TAP [SWAP] PER SLOT
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 w-full sm:w-auto justify-between sm:justify-end">
                <div className="flex items-center gap-1 flex-1 sm:flex-initial">
                  <button
                    type="button"
                    onClick={() => goPrev(false)}
                    disabled={activeIndex === null ? activeDeck.length === 0 : activeDeck.length <= 1}
                    className="action-cell min-h-[2.375rem]"
                  >
                    &lt; PREV
                  </button>

                  <button
                    type="button"
                    onClick={() => goNext(false)}
                    disabled={activeIndex === null ? activeDeck.length === 0 : activeDeck.length <= 1}
                    className="flex-1 sm:flex-initial action-cell action-cell--volt chrome-frame justify-center min-h-[2.375rem] whitespace-nowrap"
                  >
                    NEXT LOOK &gt;
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-selected={Boolean(shuffledOrder)}
                    onClick={triggerShuffle}
                    title={shuffledOrder ? "Restore ranked score order" : "Shuffle deck order (S)"}
                    className="tab-secondary min-h-[2.375rem] px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase tracking-[0.06em]"
                  >
                    <span className="sm:hidden">{shuffledOrder ? "[SHUF*]" : "[SHUF]"}</span>
                    <span className="hidden sm:inline">{shuffledOrder ? "[SHUFFLED]" : "[SHUFFLE]"}</span>
                  </button>

                  <button
                    type="button"
                    aria-selected={shortlistedOutfits.length > 0}
                    onClick={() => {
                      if (shortlistedOutfits.length > 0) {
                        onDeckRouteChange({ compare: !showCompare });
                      } else if (currentOutfit) {
                        toggleShortlist(currentOutfit);
                      }
                    }}
                    className="tab-secondary min-h-[2.375rem] px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase tracking-[0.06em] whitespace-nowrap"
                  >
                    {shortlistedOutfits.length > 0
                      ? `COMPARE [${shortlistedOutfits.length}]`
                      : "[SHORTLIST]"}
                  </button>
                </div>
              </div>
            </div>

            {/* Sub-Vibe Filter Strip + 1:1 Source Toggle (Layer 3 Ink Inversion) */}
            <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-[var(--border-grid)] overflow-x-auto no-scrollbar">
              <div className="flex items-center gap-1 shrink-0" role="tablist" aria-label="Sub-vibe filter">
                {subVibes.map((sv) => {
                  const count = subVibeCounts.get(sv.id) || 0;
                  if (sv.id !== "all" && count === 0) return null;
                  const active = subVibe === sv.id;
                  return (
                    <button
                      key={sv.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => onDeckRouteChange({ vibe: sv.id, outfit: null, look: 1 })}
                      className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em] border border-[var(--border-strong)] whitespace-nowrap"
                    >
                      {sv.label} [{count}]
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                aria-selected={lookbookOnly}
                onClick={() => onDeckRouteChange({ photosOnly: !lookbookOnly, outfit: null, look: 1 })}
                className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em] border border-[var(--border-strong)] whitespace-nowrap shrink-0"
              >
                {lookbookOnly
                  ? `[1:1 ONLY: ${fullBodyCountInOccasion}]`
                  : `[ALL COMBOS: ${outfits.length}]`}
              </button>
            </div>

            {/* Interactive Square Index Filmstrip */}
            {activeDeck.length > 1 && (
              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pt-1">
                {activeDeck.map((o, idx) => {
                  const isCurrent = idx === activeIndex;
                  const isStarred = shortlistHashes.includes(o.signatureHash);
                  const thumb =
                    appendMediaVersion(o.lookbookImage, o.lookbookVersion) ||
                    (studioCutoutDefault
                      ? (o.slots.blazer || o.slots.outerwear || o.slots.midLayer || o.slots.baseTop)
                          .cutoutImage
                      : (o.slots.blazer || o.slots.outerwear || o.slots.midLayer || o.slots.baseTop)
                          .cardImage);
                  return (
                    <button
                      key={o.signatureHash}
                      ref={(el) => {
                        if (el) pillRefs.current.set(idx, el);
                        else pillRefs.current.delete(idx);
                      }}
                      type="button"
                      aria-selected={isCurrent}
                      onClick={() => onDeckRouteChange({ outfit: o.signatureHash, look: 1 })}
                      className={`tab-secondary p-1 border text-[0.625rem] flex items-center gap-1.5 shrink-0 tabular-nums ${
                        isCurrent
                          ? "is-active border-[var(--tab-active-bg)]"
                          : "bg-[var(--bg-recessed)] border-[var(--border-grid)]"
                      }`}
                    >
                      <img
                        src={thumb}
                        alt={`Look ${idx + 1}`}
                        loading="lazy"
                        decoding="async"
                        className="w-5 h-6 object-cover object-top bg-[var(--bg-tyvek)] shrink-0"
                      />
                      <span>#{String(idx + 1).padStart(2, "0")}</span>
                      <span className="opacity-80">{o.totalScore}</span>
                      {o.lookbookImage && (
                        <span
                          className={`w-1.5 h-1.5 shrink-0 ${
                            isCurrent
                              ? "bg-[var(--signal-volt)] border border-[#090A0D]"
                              : "bg-[var(--signal-cyan)]"
                          }`}
                          title="1:1 Full-Body Lookbook"
                        />
                      )}
                      {isStarred && <span title="Shortlisted">★</span>}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Live Single-Slot Swap Telemetry Strip */}
      {swapNote && (
        <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[var(--ink-primary)]">
          // {swapNote}
        </div>
      )}

      {/* 2. Optional Side-by-Side Shortlist Compare Matrix */}
      {showCompare && shortlistedOutfits.length > 0 && (
        <div className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">
                // SHORTLIST COMPARISON ({shortlistedOutfits.length})
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setShortlistHashes([]);
                    onDeckRouteChange({ compare: false });
                  }}
                  className="dymo-punch hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
                >
                  [CLEAR ALL]
                </button>
                <button
                  type="button"
                  onClick={() => onDeckRouteChange({ compare: false })}
                  className="dymo-punch hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0]"
                >
                  [X]
                </button>
              </div>
            </div>

            <div className="swiss-grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border-0">
              {shortlistedOutfits.map((so) => {
                const deckIdx = activeDeck.findIndex((d) => d.signatureHash === so.signatureHash);
                return (
                  <div
                    key={so.signatureHash}
                    className="swiss-cell p-0 flex flex-col justify-between"
                  >
                    <div>
                      <div className="relative h-56 bg-[#090A0D] border-b border-[var(--border-grid)] flex items-center justify-center overflow-hidden">
                        {so.lookbookImage ? (
                          <img
                            src={appendMediaVersion(so.lookbookImage, so.lookbookVersion)!}
                            alt="Shortlisted look"
                            onClick={() =>
                              openLightbox({
                                src: appendMediaVersion(so.lookbookImage, so.lookbookVersion)!,
                                alt: "Shortlisted look",
                                title: `${(so.slots.outerwear || so.slots.blazer || so.slots.midLayer || so.slots.baseTop).name} & ${(so.slots.trousers || so.slots.footwear).name}`,
                                subtitle: `SHORTLIST // SCORE ${so.totalScore}/99`,
                                badge: "SYS.COMPARE // 1:1 LOOKBOOK",
                                surface: "dark",
                              })
                            }
                            className="w-full h-full object-cover object-top cursor-zoom-in"
                          />
                        ) : (
                          <div className="stock-tyvek grid grid-cols-2 gap-1.5 p-3 specimen-well border-0 w-full h-full items-center">
                            {[
                              so.slots.blazer || so.slots.outerwear || so.slots.midLayer,
                              so.slots.baseTop,
                              so.slots.trousers,
                              so.slots.footwear,
                            ]
                              .filter(Boolean)
                              .map((g) => {
                                const pieceSrc = studioCutoutDefault
                                  ? g!.cutoutImage
                                  : g!.cardImage;
                                return (
                                  <img
                                    key={g!.id}
                                    src={pieceSrc}
                                    alt={g!.name}
                                    onClick={() =>
                                      openLightbox({
                                        src: pieceSrc,
                                        alt: g!.name,
                                        title: g!.name,
                                        subtitle: `SHORTLIST // ${g!.primaryColor}`,
                                        badge: "SYS.COMPARE // SPECIMEN",
                                        surface: studioCutoutDefault ? "light" : "dark",
                                      })
                                    }
                                    className={`h-20 w-auto mx-auto object-contain cursor-zoom-in ${
                                      studioCutoutDefault ? "cutout-multiply" : ""
                                    }`}
                                  />
                                );
                              })}
                          </div>
                        )}
                        <span className="vinyl-sticker absolute top-1.5 left-1.5 text-[0.625rem]">
                          {so.totalScore}/99
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleShortlist(so)}
                          className="absolute top-0 right-0 px-2 py-0.5 bg-[#090A0D] text-[#F2F4F0] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] border-l border-b border-[var(--border-grid)] text-[0.625rem] font-bold"
                        >
                          [X]
                        </button>
                      </div>

                      <div className="p-3 space-y-1 text-[0.6875rem] text-[var(--ink-secondary)]">
                        {[
                          so.slots.outerwear,
                          so.slots.blazer,
                          so.slots.midLayer,
                          so.slots.baseTop,
                          so.slots.trousers,
                        ]
                          .filter(Boolean)
                          .map((g) => (
                            <div key={g!.id} className="truncate">
                              // {g!.name}
                            </div>
                          ))}
                      </div>
                    </div>

                    <div className="p-3 pt-0 space-y-1.5">
                      <OutfitRenderActions
                        outfit={so}
                        liveGenEnabled={liveGenEnabled}
                        canDirectRender={canDirectRender}
                        isQueuedForBake={bakeQueueHashes.includes(so.signatureHash)}
                        isBakingInAntigravity={activeBakingHashes.includes(so.signatureHash)}
                        onGenerateLiveLookbook={onGenerateLiveLookbook}
                        onDirectRender={onDirectRender}
                        onQueueForBake={onQueueForBake}
                        surface="dark"
                        compact
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={wearingHash !== null}
                          onClick={async () => {
                            setWearingHash(so.signatureHash);
                            try {
                              await handleWearOutfitFromDeck(so, mode === "evening_drinks");
                            } finally {
                              setWearingHash(null);
                            }
                          }}
                          className="flex-1 action-cell action-cell--volt justify-center disabled:opacity-40"
                        >
                          {wearingHash === so.signatureHash
                            ? "[LOGGING...]"
                            : mode === "evening_drinks"
                              ? "BRIEF WEAR"
                              : "WEAR ->"}
                        </button>
                        {(deckIdx >= 0 || outfits.some((o) => o.signatureHash === so.signatureHash)) && (
                          <button
                            type="button"
                            onClick={() => {
                              onDeckRouteChange({ outfit: so.signatureHash, look: 1, compare: false });
                            }}
                            className="action-cell justify-center"
                          >
                            VIEW
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 3. Active Spotlight Card Stage (Touch-Swipe Enabled) */}
      {selection.kind === "focused_loading" ? (
        <HeimdallModuleLoader
          label={`RESOLVING OUTFIT #${selection.signatureHash.slice(0, 6)}`}
          detail="Checking ranked board, lookbooks, laundry & archive..."
        />
      ) : selection.kind === "focused_unavailable" ? (
        (() => {
          const focused = selection.focused;
          const statusTitleMap: Record<FocusedOutfitResolution["status"], string> = {
            in_board: "IN BOARD",
            outside_top_limit: "OUTSIDE TOP 75",
            diversity_skipped: "DIVERSITY FILTERED",
            archived: "ARCHIVED COMBINATION",
            in_laundry: "GARMENT IN LAUNDRY",
            inactive_scope: "HIDDEN BY SCOPE",
            mode_or_weather_veto: "MODE / WEATHER FILTERED",
            pin_mismatch: "EXCLUDED BY PINS",
            not_found: "OUTFIT NOT FOUND",
          };
          const thumbSrc = appendMediaVersion(focused.lookbookImage, focused.lookbookVersion);
          return (
            <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-6">
              {thumbSrc && (
                <img
                  src={thumbSrc}
                  alt={focused.title || `Outfit #${focused.signatureHash.slice(0, 6)}`}
                  className="w-24 h-32 mx-auto object-cover object-top border border-[var(--border-strong)] bg-[#090A0D]"
                />
              )}
              <div className="space-y-1">
                <div className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--signal-orange)]">
                  DEEP LINK // #{focused.signatureHash.slice(0, 6)} // {statusTitleMap[focused.status]}
                </div>
                {focused.title && (
                  <div className="font-display text-lg font-bold text-[var(--ink-primary)]">
                    {focused.title}
                  </div>
                )}
                <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.06em]">
                  {focused.reason || "This outfit is unavailable in the active board."}
                </p>
              </div>
              {focused.blockingGarments && focused.blockingGarments.length > 0 && (
                <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                  {focused.blockingGarments.map((g) => (
                    <span
                      key={g.id}
                      className="px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-recessed)] text-[0.625rem] uppercase text-[var(--ink-primary)]"
                    >
                      {g.name} · {g.laundryState.replace(/_/g, " ")} · {g.status}
                    </span>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                {focused.status === "archived" && canRestoreFocusedArchive && onRestoreArchived && (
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
                    className="action-cell action-cell--volt disabled:opacity-60"
                  >
                    {restoringFocused ? (
                      <HeimdallActionBusy label="RESTORING" tone="volt" />
                    ) : (
                      "RESTORE OUTFIT ->"
                    )}
                  </button>
                )}
                {focused.status === "archived" && onOpenArchivedQueue && (
                  <button
                    type="button"
                    onClick={onOpenArchivedQueue}
                    className="action-cell"
                  >
                    VIEW ARCHIVES
                  </button>
                )}
                {focused.status === "in_laundry" && onOpenLaundryHub && (
                  <button
                    type="button"
                    onClick={onOpenLaundryHub}
                    className="action-cell action-cell--volt"
                  >
                    CHECK LAUNDRY HUB -&gt;
                  </button>
                )}
                {focused.status === "mode_or_weather_veto" &&
                  focused.suggestedMode &&
                  onSwitchModeForOutfit && (
                    <button
                      type="button"
                      onClick={() =>
                        onSwitchModeForOutfit(focused.suggestedMode!, focused.signatureHash)
                      }
                      className="action-cell action-cell--volt"
                    >
                      SWITCH TO {focused.suggestedMode.replace(/_/g, " ").toUpperCase()} -&gt;
                    </button>
                  )}
                {focused.status === "pin_mismatch" && onClearPinsForOutfit && (
                  <button
                    type="button"
                    onClick={() => onClearPinsForOutfit(focused.signatureHash)}
                    className="action-cell action-cell--volt"
                  >
                    CLEAR PINS -&gt;
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDeckRouteChange({ outfit: null, look: 1 })}
                  className="action-cell"
                >
                  RETURN TO {modeLabel.toUpperCase()} DECK
                </button>
              </div>
            </div>
          );
        })()
      ) : !currentOutfit ? (
        <div className="swiss-cell chamber-halftone reg-mark text-center space-y-3 p-6">
          <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.06em]">
            NO OUTFITS MATCH ACTIVE SUB-VIBE FILTER.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {subVibe !== "all" && (
              <button
                type="button"
                onClick={() => onDeckRouteChange({ vibe: "all", outfit: null, look: 1 })}
                className="action-cell action-cell--volt"
              >
                SHOW ALL {modeLabel} -&gt;
              </button>
            )}
            {lookbookOnly && (
              <button
                type="button"
                onClick={() => onDeckRouteChange({ photosOnly: false, outfit: null, look: 1 })}
                className="action-cell"
              >
                INCLUDE CUTOUT COMBOS
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {selection.kind === "filtered_out" &&
            (() => {
              const missingLookbookFilter = lookbookOnly && !selection.outfit.lookbookImage;
              const wrongSubVibe =
                subVibe !== "all" && !activeSubVibeDef.match(selection.outfit);
              const filterReasons = [
                missingLookbookFilter ? "1:1 ONLY" : null,
                wrongSubVibe ? activeSubVibeDef.label.toUpperCase() : null,
              ].filter(Boolean);
              return (
                <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-primary)]">
                  <span>
                    // DEEP LINK #{selection.signatureHash.slice(0, 6)} // HIDDEN BY{" "}
                    {filterReasons.length > 0 ? filterReasons.join(" + ") : "ACTIVE DECK FILTER"}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(missingLookbookFilter || wrongSubVibe) && (
                      <button
                        type="button"
                        onClick={() =>
                          onDeckRouteChange({
                            ...(missingLookbookFilter ? { photosOnly: false } : {}),
                            ...(wrongSubVibe ? { vibe: "all" } : {}),
                            outfit: selection.signatureHash,
                            look: 1,
                          })
                        }
                        className="action-cell action-cell--volt"
                      >
                        [SHOW IN DECK]
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDeckRouteChange({ outfit: null, look: 1 })}
                      className="action-cell"
                    >
                      [BACK TO LIST]
                    </button>
                  </div>
                </div>
              );
            })()}
          {selection.kind === "focused_off_board" && (
            <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-primary)]">
              <span>
                // DEEP LINK #{selection.focused.signatureHash.slice(0, 6)} //{" "}
                {selection.focused.reason || "OUTSIDE TOP 75 BOARD"}
              </span>
              <button
                type="button"
                onClick={() => onDeckRouteChange({ outfit: null, look: 1 })}
                className="action-cell"
              >
                [RETURN TO DECK]
              </button>
            </div>
          )}
          <div
            onTouchStart={(e) => {
              const t = e.touches[0];
              if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
            }}
            onTouchEnd={(e) => {
              const start = touchStartRef.current;
              const end = e.changedTouches[0];
              touchStartRef.current = null;
              if (!start || !end) return;
              const dx = end.clientX - start.x;
              const dy = end.clientY - start.y;
              if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.35) {
                if (dx < 0) goNext();
                else goPrev();
              }
            }}
          >
            <OutfitCard
              key={currentOutfit.signatureHash}
              rank={
                selection.kind === "deck_match"
                  ? selection.index + 1
                  : selection.kind === "filtered_out"
                    ? Math.max(
                        1,
                        outfits.findIndex((o) => o.signatureHash === selection.signatureHash) + 1
                      )
                    : selection.kind === "focused_off_board"
                      ? (selection.focused.totalScoredRank ?? outfits.length + 1)
                      : 1
              }
              totalInDeck={
                selection.kind === "deck_match"
                  ? activeDeck.length
                  : selection.kind === "filtered_out"
                    ? outfits.length
                    : undefined
              }
              weatherSpineLabel={weatherSpineLabel}
              outfit={currentOutfit}
              lockedIds={lockedIds}
              studioCutoutDefault={studioCutoutDefault}
              liveGenEnabled={liveGenEnabled}
              canDirectRender={canDirectRender}
              isShortlisted={shortlistHashes.includes(currentOutfit.signatureHash)}
              isQueuedForBake={bakeQueueHashes.includes(currentOutfit.signatureHash)}
              isBakingInAntigravity={activeBakingHashes.includes(currentOutfit.signatureHash)}
              onToggleLock={onToggleLock}
              onSwapSlot={handleSwapSlot}
              onToggleShortlist={toggleShortlist}
              onWearOutfit={handleWearOutfitFromDeck}
              onFeedback={onFeedback}
              onArchiveOutfit={handleArchiveOutfitFromDeck}
              onGenerateLiveLookbook={onGenerateLiveLookbook}
              onDirectRender={onDirectRender}
              onRegenerateOutfit={onRegenerateOutfit}
              onDeleteLookbook={onDeleteLookbook}
              onQueueForBake={onQueueForBake}
            />
          </div>
        </div>
      )}
    </div>
  );
}

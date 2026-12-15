"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useImageLightbox } from "@/components/ImageLightbox";
import { OutfitCard, type SwappableSlotRole } from "@/components/OutfitCard";
import { OutfitRenderActions } from "@/components/OutfitRenderActions";
import type { DayMode, ScoredOutfit } from "@/lib/types";

interface LookDeckCyclerProps {
  mode: DayMode;
  modeLabel: string;
  outfits: ScoredOutfit[];
  lockedIds: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender?: boolean;
  lookIndex: number;
  subVibe: string;
  lookbookOnly: boolean;
  showCompare: boolean;
  bakeQueueHashes?: string[];
  activeBakingHashes?: string[];
  onDeckRouteChange: (
    patch: { look?: number; vibe?: string; photosOnly?: boolean; compare?: boolean },
    opts?: { replace?: boolean }
  ) => void;
  onExitToTopFive: () => void;
  onToggleLock: (id: string) => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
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
  outfits,
  lockedIds,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender = false,
  lookIndex,
  subVibe,
  lookbookOnly,
  showCompare,
  bakeQueueHashes = [],
  activeBakingHashes = [],
  onDeckRouteChange,
  onExitToTopFive,
  onToggleLock,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onQueueForBake,
}: LookDeckCyclerProps) {
  const { openLightbox } = useImageLightbox();
  const [shuffledOrder, setShuffledOrder] = useState<string[] | null>(null);
  const [shortlistHashes, setShortlistHashes] = useState<string[]>([]);
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const [wearingHash, setWearingHash] = useState<string | null>(null);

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

  const safeIndex =
    activeDeck.length > 0 ? Math.min(Math.max(0, lookIndex), activeDeck.length - 1) : 0;
  const currentOutfit = activeDeck[safeIndex] || null;

  const fullBodyCountInOccasion = useMemo(
    () => outfits.filter((o) => Boolean(o.lookbookImage)).length,
    [outfits]
  );

  const goNext = useCallback(
    (replace = false) => {
      if (activeDeck.length <= 1) return;
      const nextIdx = (safeIndex + 1) % activeDeck.length;
      onDeckRouteChange({ look: nextIdx + 1 }, { replace });
    },
    [activeDeck.length, safeIndex, onDeckRouteChange]
  );

  const goPrev = useCallback(
    (replace = false) => {
      if (activeDeck.length <= 1) return;
      const prevIdx = (safeIndex - 1 + activeDeck.length) % activeDeck.length;
      onDeckRouteChange({ look: prevIdx + 1 }, { replace });
    },
    [activeDeck.length, safeIndex, onDeckRouteChange]
  );

  const triggerShuffle = useCallback(() => {
    if (shuffledOrder) {
      setShuffledOrder(null);
      onDeckRouteChange({ look: 1 }, { replace: true });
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
    onDeckRouteChange({ look: 1 }, { replace: true });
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

  const handleSwapSlot = useCallback(
    (slotKey: SwappableSlotRole, currentItemId: string) => {
      if (!currentOutfit || activeDeck.length <= 1) return;
      const otherRoles: SwappableSlotRole[] = (
        ["outer", "midLayer", "baseTop", "trousers", "footwear"] as SwappableSlotRole[]
      ).filter((r) => r !== slotKey);

      let bestIdx = -1;
      let bestOverlap = -1;

      for (let step = 1; step < activeDeck.length; step++) {
        const candIdx = (safeIndex + step) % activeDeck.length;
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
        onDeckRouteChange({ look: bestIdx + 1 });
        setSwapNote(`SWAPPED ${slotKey === "baseTop" ? "TOP" : slotKey.toUpperCase()} -> ${nextName}`);
        if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
        swapTimerRef.current = setTimeout(() => setSwapNote(null), 2600);
      } else {
        setSwapNote("NO ALTERNATE PIECE IN FILTER // CLEAR SUB-VIBE OR PIN");
        if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
        swapTimerRef.current = setTimeout(() => setSwapNote(null), 2600);
      }
    },
    [currentOutfit, activeDeck, safeIndex, onDeckRouteChange]
  );

  useEffect(() => {
    if (activeDeck.length <= 1 || typeof window === "undefined") return;
    const indices = [
      (safeIndex + 1) % activeDeck.length,
      (safeIndex + 2) % activeDeck.length,
      (safeIndex - 1 + activeDeck.length) % activeDeck.length,
    ];
    for (const idx of indices) {
      const o = activeDeck[idx];
      if (o?.lookbookImage) {
        const im = new window.Image();
        im.src = o.lookbookImage;
      }
    }
  }, [activeDeck, safeIndex]);

  useEffect(() => {
    const btn = pillRefs.current.get(safeIndex);
    if (btn) {
      btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    }
  }, [safeIndex]);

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
        onDeckRouteChange({ photosOnly: !lookbookOnly, look: 1 });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goNext, goPrev, triggerShuffle, toggleShortlist, currentOutfit, onDeckRouteChange, lookbookOnly]);

  const shortlistedOutfits = useMemo(
    () => outfits.filter((o) => shortlistHashes.includes(o.signatureHash)),
    [outfits, shortlistHashes]
  );

  return (
    <div className="space-y-4">
      {/* 1. Spotlight Deck Telemetry Control Matrix */}
      <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)]">
        <div className="cap-strip cap-strip--panel">
          <span>
            SYS.DECK // {modeLabel} // [{activeDeck.length > 0 ? `${String(safeIndex + 1).padStart(2, "0")}/${activeDeck.length}` : "00/00"}]
          </span>
          <span className="hidden sm:inline text-[var(--signal-cyan)]">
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
                <p className="text-[10px] text-[var(--ink-muted)] hidden sm:block mt-1">
                  KEYS: [←/→] STEP · [S] SHUFFLE · [B] SHORTLIST · [F] 1:1 FILTER · TAP [SWAP] PER SLOT
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 w-full sm:w-auto justify-between sm:justify-end">
              <div className="flex items-center gap-1 flex-1 sm:flex-initial">
                <button
                  type="button"
                  onClick={() => goPrev(false)}
                  disabled={activeDeck.length <= 1}
                  className="action-cell min-h-[38px]"
                >
                  &lt; PREV
                </button>

                <button
                  type="button"
                  onClick={() => goNext(false)}
                  disabled={activeDeck.length <= 1}
                  className="flex-1 sm:flex-initial action-cell action-cell--volt justify-center min-h-[38px] whitespace-nowrap"
                >
                  NEXT LOOK &gt;
                </button>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={triggerShuffle}
                  title={shuffledOrder ? "Restore ranked score order" : "Shuffle deck order (S)"}
                  className={`min-h-[38px] px-2.5 py-1.5 border text-[11px] font-semibold uppercase tracking-[0.06em] ${
                    shuffledOrder
                      ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                      : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[var(--signal-primary)]"
                  }`}
                >
                  <span className="sm:hidden">{shuffledOrder ? "[SHUF*]" : "[SHUF]"}</span>
                  <span className="hidden sm:inline">{shuffledOrder ? "[SHUFFLED]" : "[SHUFFLE]"}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (shortlistedOutfits.length > 0) {
                      onDeckRouteChange({ compare: !showCompare });
                    } else if (currentOutfit) {
                      toggleShortlist(currentOutfit);
                    }
                  }}
                  className={`min-h-[38px] px-2.5 py-1.5 border text-[11px] font-semibold uppercase tracking-[0.06em] whitespace-nowrap ${
                    shortlistedOutfits.length > 0
                      ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                      : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[var(--signal-primary)]"
                  }`}
                >
                  {shortlistedOutfits.length > 0
                    ? `COMPARE [${shortlistedOutfits.length}]`
                    : "[SHORTLIST]"}
                </button>
              </div>
            </div>
          </div>

          {/* Sub-Vibe Filter Strip + 1:1 Source Toggle */}
          <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-[var(--border-grid)] overflow-x-auto no-scrollbar">
            <div className="flex items-center gap-1 shrink-0">
              {subVibes.map((sv) => {
                const count = subVibeCounts.get(sv.id) || 0;
                if (sv.id !== "all" && count === 0) return null;
                const active = subVibe === sv.id;
                return (
                  <button
                    key={sv.id}
                    type="button"
                    onClick={() => onDeckRouteChange({ vibe: sv.id, look: 1 })}
                    className={`px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] border whitespace-nowrap ${
                      active
                        ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                        : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:border-[var(--signal-primary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {sv.label} [{count}]
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => onDeckRouteChange({ photosOnly: !lookbookOnly, look: 1 })}
              className={`px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] border whitespace-nowrap shrink-0 ${
                lookbookOnly
                  ? "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)] border-[var(--signal-cyan)]"
                  : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:border-[var(--signal-primary-ink)]"
              }`}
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
                const isCurrent = idx === safeIndex;
                const isStarred = shortlistHashes.includes(o.signatureHash);
                const thumb =
                  o.lookbookImage ||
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
                    onClick={() => onDeckRouteChange({ look: idx + 1 })}
                    className={`p-1 border text-[10px] flex items-center gap-1.5 shrink-0 ${
                      isCurrent
                        ? "bg-[var(--signal-primary)] border-[var(--signal-primary)] text-[var(--ink-on-accent)] font-bold"
                        : "bg-[var(--bg-void)] border-[var(--border-grid)] text-[var(--ink-secondary)] hover:border-[var(--signal-primary)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <img
                      src={thumb}
                      alt={`Look ${idx + 1}`}
                      loading="lazy"
                      decoding="async"
                      className="w-5 h-6 object-cover object-top bg-[var(--bg-elevated)] shrink-0"
                    />
                    <span>#{String(idx + 1).padStart(2, "0")}</span>
                    <span className="opacity-80">{o.totalScore}</span>
                    {o.lookbookImage && (
                      <span
                        className={`w-1.5 h-1.5 shrink-0 ${
                          isCurrent ? "bg-[var(--ink-on-accent)]" : "bg-[var(--signal-cyan)]"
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

      {/* Live Single-Slot Swap Telemetry Strip */}
      {swapNote && (
        <div className="border border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--signal-primary-ink)]">
          // {swapNote}
        </div>
      )}

      {/* 2. Optional Side-by-Side Shortlist Compare Matrix */}
      {showCompare && shortlistedOutfits.length > 0 && (
        <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)]">
          <div className="cap-strip cap-strip--light">
            <span>// SHORTLIST COMPARISON ({shortlistedOutfits.length})</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setShortlistHashes([]);
                  onDeckRouteChange({ compare: false });
                }}
                className="hover:underline uppercase"
              >
                [CLEAR ALL]
              </button>
              <button
                type="button"
                onClick={() => onDeckRouteChange({ compare: false })}
                className="px-1.5 py-0.5 bg-[#090A0D] text-[#C8FF00]"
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
                    <div className="relative h-56 bg-[var(--bg-panel)] border-b border-[var(--border-grid)] flex items-center justify-center overflow-hidden">
                      {so.lookbookImage ? (
                        <img
                          src={so.lookbookImage}
                          alt="Shortlisted look"
                          onClick={() =>
                            openLightbox({
                              src: so.lookbookImage!,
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
                        <div className="grid grid-cols-2 gap-1.5 p-3 specimen-well w-full h-full items-center">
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
                                  className="h-20 w-auto mx-auto object-contain cursor-zoom-in"
                                />
                              );
                            })}
                        </div>
                      )}
                      <span className="absolute top-0 left-0 px-2 py-0.5 text-[10px] font-bold bg-[#090A0D] text-[#C8FF00] border-r border-b border-[var(--border-grid)]">
                        {so.totalScore}/99
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleShortlist(so)}
                        className="absolute top-0 right-0 px-2 py-0.5 bg-[#090A0D] text-[#F2F4F0] hover:bg-[var(--signal-crimson)] hover:text-[#F2F4F0] border-l border-b border-[var(--border-grid)] text-[10px] font-bold"
                      >
                        [X]
                      </button>
                    </div>

                    <div className="p-3 space-y-1 text-[11px] text-[var(--ink-secondary)]">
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
                            await onWearOutfit(so, mode === "evening_drinks");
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
                      {deckIdx >= 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            onDeckRouteChange({ look: deckIdx + 1, compare: false });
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
      )}

      {/* 3. Active Spotlight Card Stage (Touch-Swipe Enabled) */}
      {!currentOutfit ? (
        <div className="swiss-cell reg-mark text-center space-y-3 border border-[var(--border-grid)]">
          <p className="text-xs text-[var(--ink-secondary)] uppercase tracking-[0.06em]">
            NO OUTFITS MATCH ACTIVE SUB-VIBE FILTER.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {subVibe !== "all" && (
              <button
                type="button"
                onClick={() => onDeckRouteChange({ vibe: "all", look: 1 })}
                className="action-cell action-cell--volt"
              >
                SHOW ALL {modeLabel} -&gt;
              </button>
            )}
            {lookbookOnly && (
              <button
                type="button"
                onClick={() => onDeckRouteChange({ photosOnly: false, look: 1 })}
                className="action-cell"
              >
                INCLUDE CUTOUT COMBOS
              </button>
            )}
          </div>
        </div>
      ) : (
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
            rank={safeIndex + 1}
            totalInDeck={activeDeck.length}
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
            onWearOutfit={onWearOutfit}
            onFeedback={onFeedback}
            onArchiveOutfit={onArchiveOutfit}
            onGenerateLiveLookbook={onGenerateLiveLookbook}
            onDirectRender={onDirectRender}
            onQueueForBake={onQueueForBake}
          />
        </div>
      )}
    </div>
  );
}

import type { DayMode, Garment, ScoredOutfit } from "../types";

/**
 * @module shared/sub-vibes
 *
 * OWNS:
 *   Mode-scoped sub-vibe filter predicates, canonical outfit slot extraction,
 *   editorial headline construction, and in-place slot-swap scoring across
 *   both desktop `OutfitCard`/`LookDeckCycler` and mobile Stage/Dossier views.
 *
 * COLLABORATORS:
 *   - Upstream: `DayMode`, `Garment`, `ScoredOutfit` from `../types`
 *   - Siblings: consumed by `mobile/today/*`, `OutfitCard.tsx`, `LookDeckCycler.tsx`, `WeekAndTripView.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - `LiveSlotSwapFeedback` lives here (not inside `MobileOutfitDossierSheet`) so `MobileTodayStage` can `next/dynamic`-load the dossier without creating a static chunk edge.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - In-place `[SWAP]` picks poor replacement or loops -> `findBestSlotSwap()`
 *   - Missing piece row for dress/skirt/waistcoat -> `extractOutfitPieces()`
 *   - Wrong sub-vibe chip bucket count -> `getSubVibesForMode()`
 */

export type SwappableSlotRole = "outer" | "midLayer" | "baseTop" | "trousers" | "footwear";

export interface LiveSlotSwapFeedback {
  note: string;
  tone: "volt" | "orange";
  primarySlot?: SwappableSlotRole;
  companionRolesChanged?: SwappableSlotRole[];
}

export interface SubVibeDef {
  id: string;
  label: string;
  match: (o: ScoredOutfit) => boolean;
}

export function getSubVibesForMode(mode: DayMode): SubVibeDef[] {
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

export function getOutfitSlotId(o: ScoredOutfit, slotKey: SwappableSlotRole): string {
  if (slotKey === "outer") return o.slots.blazer?.id || o.slots.outerwear?.id || "none";
  if (slotKey === "midLayer") return o.slots.midLayer?.id || "none";
  if (slotKey === "baseTop") return o.slots.baseTop.id;
  if (slotKey === "trousers") return o.slots.trousers?.id || "none";
  return o.slots.footwear.id;
}

export function getOutfitSlotDisplayName(o: ScoredOutfit, slotKey: SwappableSlotRole): string {
  if (slotKey === "outer") {
    return o.slots.blazer?.name || o.slots.outerwear?.name || "No outer layer";
  }
  if (slotKey === "midLayer") {
    return o.slots.midLayer?.name || "No mid-layer";
  }
  if (slotKey === "baseTop") return o.slots.baseTop.name;
  if (slotKey === "trousers") {
    return o.slots.trousers?.name || "One-piece silhouette";
  }
  return o.slots.footwear.name;
}

export interface OutfitPieceEntry {
  role: string;
  slotKey: SwappableSlotRole;
  item: Garment;
}

export function extractOutfitPieces(outfit: ScoredOutfit): OutfitPieceEntry[] {
  const entries: (OutfitPieceEntry | null)[] = [
    outfit.slots.outerwear
      ? { role: "Outerwear", slotKey: "outer", item: outfit.slots.outerwear }
      : null,
    outfit.slots.blazer
      ? { role: "Blazer", slotKey: "outer", item: outfit.slots.blazer }
      : null,
    outfit.slots.midLayer
      ? {
          role: outfit.slots.midLayer.subcategory === "waistcoat" ? "Waistcoat" : "Mid-Layer",
          slotKey: "midLayer",
          item: outfit.slots.midLayer,
        }
      : null,
    {
      role: outfit.slots.baseTop.category === "dress_jumpsuit" ? "One-Piece" : "Base Top",
      slotKey: "baseTop",
      item: outfit.slots.baseTop,
    },
    outfit.slots.trousers
      ? {
          role: outfit.slots.trousers.category === "skirt" ? "Skirt" : "Trousers",
          slotKey: "trousers",
          item: outfit.slots.trousers,
        }
      : null,
    { role: "Footwear", slotKey: "footwear", item: outfit.slots.footwear },
  ];
  return entries.filter((e): e is OutfitPieceEntry => e !== null);
}

export function buildOutfitEditorialHeadline(outfit: ScoredOutfit): string {
  const hero = outfit.slots.outerwear || outfit.slots.blazer || outfit.slots.midLayer;
  if (hero) return `${hero.name} & ${outfit.slots.baseTop.name}`;
  if (outfit.slots.trousers) return `${outfit.slots.baseTop.name} & ${outfit.slots.trousers.name}`;
  return `${outfit.slots.baseTop.name} & ${outfit.slots.footwear.name}`;
}

const ALL_SLOT_ROLES: SwappableSlotRole[] = [
  "outer",
  "midLayer",
  "baseTop",
  "trousers",
  "footwear",
];

export type SlotSwapResult =
  | {
      found: true;
      index: number;
      outfit: ScoredOutfit;
      primarySlot: SwappableSlotRole;
      companionRolesChanged: SwappableSlotRole[];
      note: string;
    }
  | {
      found: false;
      note: string;
    };

/**
 * Finds the next ranked outfit in `activeDeck` that swaps `slotKey` away from
 * `currentItemId` while maximizing garment overlap across the remaining slots.
 * Also reports any companion slot roles that shifted so in-place mobile Dossier
 * swaps can badge `SWAPPED` vs `AUTO-PAIRED` transparently.
 */
export function findBestSlotSwap(params: {
  activeDeck: ScoredOutfit[];
  currentOutfit: ScoredOutfit | null;
  activeIndex: number | null;
  slotKey: SwappableSlotRole;
  currentItemId: string;
}): SlotSwapResult {
  const { activeDeck, currentOutfit, activeIndex, slotKey, currentItemId } = params;
  if (!currentOutfit || activeDeck.length === 0 || (activeIndex !== null && activeDeck.length <= 1)) {
    return {
      found: false,
      note: "NO ALTERNATE PIECE IN FILTER // CLEAR SUB-VIBE OR PIN",
    };
  }

  const otherRoles = ALL_SLOT_ROLES.filter((r) => r !== slotKey);
  let bestIdx = -1;
  let bestOverlap = -1;
  const startIdx = activeIndex ?? 0;
  const startStep = activeIndex === null ? 0 : 1;

  for (let step = startStep; step < activeDeck.length; step++) {
    const candIdx = (startIdx + step) % activeDeck.length;
    const cand = activeDeck[candIdx];
    if (getOutfitSlotId(cand, slotKey) === currentItemId) continue;

    let overlap = 0;
    for (const r of otherRoles) {
      if (getOutfitSlotId(cand, r) === getOutfitSlotId(currentOutfit, r)) {
        overlap += r === "outer" || r === "trousers" ? 2 : 1;
      }
    }
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestIdx = candIdx;
      if (overlap >= 6) break;
    }
  }

  if (bestIdx < 0) {
    return {
      found: false,
      note: "NO ALTERNATE PIECE IN FILTER // CLEAR SUB-VIBE OR PIN",
    };
  }

  const nextLook = activeDeck[bestIdx];
  const companionRolesChanged = otherRoles.filter(
    (r) => getOutfitSlotId(nextLook, r) !== getOutfitSlotId(currentOutfit, r)
  );
  const nextName = getOutfitSlotDisplayName(nextLook, slotKey);
  const slotLabel =
    slotKey === "baseTop"
      ? "TOP"
      : slotKey === "midLayer"
        ? "MID-LAYER"
        : slotKey.toUpperCase();
  const companionSuffix =
    companionRolesChanged.length > 0
      ? ` (+ ${companionRolesChanged.length} AUTO-PAIRED)`
      : "";

  return {
    found: true,
    index: bestIdx,
    outfit: nextLook,
    primarySlot: slotKey,
    companionRolesChanged,
    note: `SWAPPED ${slotLabel} -> ${nextName}${companionSuffix}`,
  };
}

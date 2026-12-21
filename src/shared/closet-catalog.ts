import type { ColorFamily, DayMode, Garment, GarmentCategory } from "../types";

/**
 * @module shared/closet-catalog
 *
 * OWNS:
 *   Canonical Closet filter lists, upload category/color options (including all
 *   15 selectable color families), garment filtering, fallback-tag detection,
 *   and pin-to-Today DayMode resolution.
 *
 * COLLABORATORS:
 *   - Upstream: `ColorFamily`, `DayMode`, `Garment`, `GarmentCategory` from `../types`
 *   - Siblings: consumed by `useClosetController`, `ClosetCatalogTab`, `MobileClosetFilterSheet`, `MobileQuickUploadForm`
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - `UPLOAD_COLOR_OPTIONS` must retain all 15 non-`multi` color families including `pink` and `rust_terracotta` (checked by `mobile-feature-parity.test.ts`).
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Search/filter hides expected piece -> `filterClosetGarments()`
 *   - Fallback Vision re-tag badge count mismatch -> `countFallbackTaggedGarments()`
 *   - Pinning joggers or waistcoat switches to wrong mode -> `resolvePinToTodayMode()`
 */

export const CLOSET_CATEGORY_FILTERS: ReadonlyArray<{
  value: string;
  label: string;
  shortLabel: string;
}> = [
  { value: "all", label: "ALL CATEGORIES", shortLabel: "ALL" },
  { value: "blazer_suit", label: "BLAZERS & WAISTCOAT", shortLabel: "BLAZERS" },
  { value: "outerwear", label: "COATS & JACKETS", shortLabel: "OUTER" },
  { value: "dress_jumpsuit", label: "DRESSES & JUMPSUITS", shortLabel: "1-PC" },
  { value: "skirt", label: "SKIRTS", shortLabel: "SKIRTS" },
  { value: "shirt", label: "SHIRTS & BLOUSES", shortLabel: "SHIRTS" },
  { value: "knitwear", label: "SWEATERS & CARDIGANS", shortLabel: "KNITS" },
  { value: "polo_tee", label: "POLOS & TEES", shortLabel: "POLOS" },
  { value: "trousers", label: "TROUSERS & DENIM", shortLabel: "TROUSERS" },
  { value: "footwear", label: "FOOTWEAR", shortLabel: "SHOES" },
];

export const CLOSET_STATUS_FILTERS: ReadonlyArray<{
  value: string;
  label: string;
}> = [
  { value: "all", label: "ALL STATUSES" },
  { value: "owned", label: "OWNED" },
  { value: "incoming", label: "INCOMING" },
  { value: "wishlist", label: "WISHLIST" },
];

export const UPLOAD_CATEGORY_OPTIONS: ReadonlyArray<{
  value: GarmentCategory | "auto";
  label: string;
  shortLabel: string;
}> = [
  { value: "auto", label: "Auto (AI Detect)", shortLabel: "Auto Cat" },
  { value: "outerwear", label: "Outerwear", shortLabel: "Outerwear" },
  { value: "blazer_suit", label: "Blazer / Suit", shortLabel: "Blazer/Suit" },
  { value: "knitwear", label: "Knitwear", shortLabel: "Knitwear" },
  { value: "shirt", label: "Shirt / Blouse", shortLabel: "Shirt" },
  { value: "polo_tee", label: "Polo / Tee", shortLabel: "Polo/Tee" },
  { value: "dress_jumpsuit", label: "Dress / Jumpsuit", shortLabel: "One-Piece" },
  { value: "trousers", label: "Trousers", shortLabel: "Trousers" },
  { value: "skirt", label: "Skirt", shortLabel: "Skirt" },
  { value: "footwear", label: "Footwear", shortLabel: "Footwear" },
];

export const UPLOAD_COLOR_OPTIONS: ReadonlyArray<{
  value: ColorFamily | "auto";
  label: string;
}> = [
  { value: "auto", label: "Auto Color" },
  { value: "navy", label: "Navy" },
  { value: "black", label: "Black" },
  { value: "charcoal", label: "Charcoal" },
  { value: "grey", label: "Grey" },
  { value: "white", label: "White" },
  { value: "cream_stone", label: "Stone/Cream" },
  { value: "light_blue", label: "Light Blue" },
  { value: "mid_blue", label: "Mid Blue" },
  { value: "brown", label: "Brown" },
  { value: "tan_camel", label: "Camel/Tan" },
  { value: "olive", label: "Olive" },
  { value: "green", label: "Green" },
  { value: "burgundy_plum", label: "Burgundy" },
  { value: "pink", label: "Pink" },
  { value: "rust_terracotta", label: "Rust/Terracotta" },
];

export function filterClosetGarments(
  garments: Garment[],
  filters: {
    query: string;
    catFilter: string;
    statusFilter: string;
  }
): Garment[] {
  const q = filters.query.trim().toLowerCase();
  return garments.filter((g) => {
    if (filters.catFilter !== "all" && g.category !== filters.catFilter) return false;
    if (filters.statusFilter !== "all" && g.status !== filters.statusFilter) return false;
    if (q) {
      return (
        g.name.toLowerCase().includes(q) ||
        g.primaryColor.toLowerCase().includes(q) ||
        Boolean(g.brand && g.brand.toLowerCase().includes(q)) ||
        g.subcategory.toLowerCase().includes(q) ||
        g.notes.toLowerCase().includes(q) ||
        g.id.toLowerCase().includes(q)
      );
    }
    return true;
  });
}

export function isFallbackTaggedGarment(g: Garment): boolean {
  return (
    g.status !== "wishlist" &&
    (g.notes === "Cataloged via Heimdall enrichment pipeline" ||
      g.notes.startsWith("Fallback metadata"))
  );
}

export function countFallbackTaggedGarments(garments: Garment[]): number {
  let count = 0;
  for (const g of garments) {
    if (isFallbackTaggedGarment(g)) count++;
  }
  return count;
}

export function resolvePinToTodayMode(
  target: Garment | undefined,
  currentMode: DayMode
): DayMode {
  if (!target) return currentMode;
  if (
    !target.officeFriendly ||
    target.subcategory === "joggers_shorts" ||
    target.subcategory === "cargo_trousers"
  ) {
    return "casual_weekend";
  }
  if (target.subcategory === "waistcoat" && currentMode === "casual_weekend") {
    return "sharp_tailoring";
  }
  return currentMode;
}

import type { Garment, LaundryState, ScoredOutfit } from "../types";
import { TODAY_HEAD_LIMIT } from "./workspace-read-model";
import { getSubVibesForMode } from "./sub-vibes";
import type { DayMode } from "../types";
import type { ActiveTab } from "./url-router";

/**
 * Pure presentation & demand-loading rules for HD-047 Mobile Field Edition UX.
 * Kept React- and Node-free so unit tests compile under `tsconfig.test.json`.
 */

export const MOBILE_DAILY_TABS: ReadonlyArray<{
  id: ActiveTab;
  code: string;
  label: string;
}> = [
  { id: "today", code: "01", label: "TODAY" },
  { id: "week", code: "02", label: "PLAN" },
  { id: "laundry", code: "03", label: "CARE" },
  { id: "closet", code: "04", label: "CLOSET" },
];

export function isMobilePrimaryNavTab(tab: ActiveTab): boolean {
  return tab === "today" || tab === "week" || tab === "laundry" || tab === "closet";
}

export interface MobileBoardPrefetchInput {
  activeIndex: number;
  headLimit?: number;
  boardReady: boolean;
  boardPending: boolean;
  subVibe: string;
  lookbookOnly: boolean;
  isShuffled: boolean;
  shortlistCount: number;
}

/**
 * Preserves HD-041's 2-request initial Today paint (`boot` + 5-look `today` head)
 * at rest, and triggers `ensureBoard()` once the user swipes near the end of
 * the 5-look head (`index >= 3`, i.e. Look 04 of 05) or activates a board-wide
 * refinement (sub-vibe, 1:1 photos only, shuffle, shortlist).
 */
export function shouldPrefetchMobileBoard(input: MobileBoardPrefetchInput): boolean {
  if (input.boardReady || input.boardPending) return false;
  const limit = input.headLimit ?? TODAY_HEAD_LIMIT;
  const threshold = Math.max(1, limit - 2);
  if (input.activeIndex >= threshold) return true;
  if (input.subVibe !== "all") return true;
  if (input.lookbookOnly) return true;
  if (input.isShuffled) return true;
  if (input.shortlistCount > 0) return true;
  return false;
}

export interface VirtualStageWindow {
  start: number;
  end: number;
}

/**
 * Returns the inclusive `[start, end]` slide index window whose full `<img>` or
 * 2×2 `.stock-tyvek` cutout DOM should mount simultaneously inside the 75-slide
 * horizontal snap stage. Slides outside the window render lightweight spacer
 * shells so scroll-snap geometry stays exact without 300-image decode bursts.
 */
export function resolveVirtualStageWindow(
  activeIndex: number,
  total: number,
  radius = 2
): VirtualStageWindow {
  if (total <= 0) return { start: 0, end: -1 };
  const clamped = Math.max(0, Math.min(total - 1, Math.floor(activeIndex)));
  const r = Math.max(1, Math.floor(radius));
  return {
    start: Math.max(0, clamped - r),
    end: Math.min(total - 1, clamped + r),
  };
}

export function isSlideInVirtualWindow(index: number, win: VirtualStageWindow): boolean {
  return index >= win.start && index <= win.end;
}

export interface ActiveStageFilterChip {
  key: "pin" | "vibe" | "photos" | "shuffle";
  label: string;
  targetId?: string;
}

export function summarizeActiveStageFilters(params: {
  mode: DayMode;
  lockedIds: string[];
  garmentNamesById?: ReadonlyMap<string, string>;
  subVibe: string;
  lookbookOnly: boolean;
  isShuffled: boolean;
}): ActiveStageFilterChip[] {
  const chips: ActiveStageFilterChip[] = [];
  for (const id of params.lockedIds) {
    const name = params.garmentNamesById?.get(id) || id;
    chips.push({ key: "pin", label: name, targetId: id });
  }
  if (params.subVibe && params.subVibe !== "all") {
    const defs = getSubVibesForMode(params.mode);
    const found = defs.find((d) => d.id === params.subVibe);
    if (found && found.id !== "all") {
      chips.push({ key: "vibe", label: found.label });
    }
  }
  if (params.lookbookOnly) {
    chips.push({ key: "photos", label: "1:1 PHOTOS ONLY" });
  }
  if (params.isShuffled) {
    chips.push({ key: "shuffle", label: "SHUFFLED" });
  }
  return chips;
}

export function filterMobileStageDeck(params: {
  outfits: ScoredOutfit[];
  mode: DayMode;
  subVibe: string;
  lookbookOnly: boolean;
  shuffledOrder: string[] | null;
}): ScoredOutfit[] {
  const scopeFiltered = params.lookbookOnly
    ? params.outfits.filter((o) => Boolean(o.lookbookImage))
    : params.outfits;
  const subVibes = getSubVibesForMode(params.mode);
  const sv = subVibes.find((s) => s.id === params.subVibe) || subVibes[0];
  const matched = scopeFiltered.filter(sv.match);
  if (!params.shuffledOrder) return matched;
  const orderMap = new Map(params.shuffledOrder.map((h, i) => [h, i]));
  return [...matched].sort(
    (a, b) => (orderMap.get(a.signatureHash) ?? 999) - (orderMap.get(b.signatureHash) ?? 999)
  );
}

/* ---------------------------------------------------------------------------
 * Mobile Care (Laundry) pruning — hides empty `00` KPI walls and empty loads
 * ------------------------------------------------------------------------- */

const WHITES_COLOR_SET = new Set(["white", "cream_stone"]);

export function isWhiteWashLoad(g: Garment): boolean {
  const c = `${g.primaryColor} ${g.colorFamily}`.toLowerCase();
  return (
    WHITES_COLOR_SET.has(g.colorFamily) ||
    c.includes("white") ||
    c.includes("cream") ||
    c.includes("ecru")
  );
}

export function isWoolWashLoad(g: Garment): boolean {
  if (isWhiteWashLoad(g)) return false;
  const f = `${g.fabric} ${g.subcategory} ${g.careTrack}`.toLowerCase();
  return (
    f.includes("wool") ||
    f.includes("merino") ||
    f.includes("cashmere") ||
    f.includes("flannel") ||
    f.includes("tweed")
  );
}

export interface MobileHamperLoad {
  key: "whites" | "wool" | "colours";
  label: string;
  items: Garment[];
}

export interface MobileCareQueueSection {
  state: Exclude<LaundryState, "clean_ready" | "in_hamper">;
  code: string;
  title: string;
  batchLabel: string;
  batchAction: "mark_dry_ready" | "mark_ironed";
  itemLabel: string;
  items: Garment[];
}

export interface MobileCareLedgerModel {
  activeGarmentsCount: number;
  pendingIds: string[];
  cleanItems: Garment[];
  summaryPills: Array<{ key: LaundryState; label: string; count: number; tone: "orange" | "cyan" | "crimson" }>;
  hamperLoads: MobileHamperLoad[];
  otherSections: MobileCareQueueSection[];
}

export function buildMobileCareLedger(garments: Garment[]): MobileCareLedgerModel {
  const active = garments.filter((g) => g.status !== "wishlist");
  const buckets: Record<LaundryState, Garment[]> = {
    clean_ready: [],
    airing_rest: [],
    in_hamper: [],
    hang_drying: [],
    needs_ironing: [],
    dry_clean_queue: [],
  };
  for (const g of active) {
    buckets[g.laundryState]?.push(g);
  }

  const whites: Garment[] = [];
  const wool: Garment[] = [];
  const colours: Garment[] = [];
  for (const g of buckets.in_hamper) {
    if (isWhiteWashLoad(g)) whites.push(g);
    else if (isWoolWashLoad(g)) wool.push(g);
    else colours.push(g);
  }

  const hamperLoads: MobileHamperLoad[] = (
    [
      { key: "whites" as const, label: "LOAD A // WHITES & ECRU (40°C)", items: whites },
      { key: "wool" as const, label: "LOAD B // WOOL & DELICATES", items: wool },
      { key: "colours" as const, label: "LOAD C // COLOURS & DENIM (30°C)", items: colours },
    ]
  ).filter((load) => load.items.length > 0);

  const otherCandidates: MobileCareQueueSection[] = [
    {
      state: "hang_drying",
      code: "04",
      title: "HANG DRYING",
      batchLabel: "ALL DRY ->",
      batchAction: "mark_dry_ready",
      itemLabel: "DRY ->",
      items: buckets.hang_drying,
    },
    {
      state: "needs_ironing",
      code: "05",
      title: "NEEDS PRESS / STEAM",
      batchLabel: "ALL PRESSED ->",
      batchAction: "mark_ironed",
      itemLabel: "PRESSED ->",
      items: buckets.needs_ironing,
    },
    {
      state: "dry_clean_queue",
      code: "06",
      title: "AT DRY CLEANER",
      batchLabel: "RETURNED ->",
      batchAction: "mark_dry_ready",
      itemLabel: "READY ->",
      items: buckets.dry_clean_queue,
    },
    {
      state: "airing_rest",
      code: "02",
      title: "WOOL & SHOE AIRING REST",
      batchLabel: "READY NOW ->",
      batchAction: "mark_dry_ready",
      itemLabel: "READY ->",
      items: buckets.airing_rest,
    },
  ];
  const otherSections = otherCandidates.filter((sec) => sec.items.length > 0);

  const summaryDefs: Array<{
    key: Exclude<LaundryState, "clean_ready">;
    label: string;
    tone: "orange" | "cyan" | "crimson";
  }> = [
    { key: "in_hamper", label: "IN HAMPER", tone: "orange" },
    { key: "hang_drying", label: "DRYING", tone: "cyan" },
    { key: "needs_ironing", label: "NEEDS PRESS", tone: "orange" },
    { key: "dry_clean_queue", label: "DRY CLEAN", tone: "crimson" },
    { key: "airing_rest", label: "AIRING", tone: "cyan" },
  ];
  const summaryPills = summaryDefs
    .filter((d) => buckets[d.key].length > 0)
    .map((d) => ({ key: d.key, label: d.label, count: buckets[d.key].length, tone: d.tone }));

  const pendingIds = [
    ...buckets.in_hamper,
    ...buckets.hang_drying,
    ...buckets.needs_ironing,
    ...buckets.dry_clean_queue,
    ...buckets.airing_rest,
  ].map((g) => g.id);

  return {
    activeGarmentsCount: active.length,
    pendingIds,
    cleanItems: buckets.clean_ready,
    summaryPills,
    hamperLoads,
    otherSections,
  };
}

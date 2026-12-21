import type { DayMode, FocusedOutfitResolution, ScoredOutfit } from "../types";
import { TODAY_HEAD_LIMIT } from "./workspace-read-model";
import { getSubVibesForMode } from "./sub-vibes";
import type { ActiveTab } from "./url-router";
export {
  isWhiteWashLoad,
  isWoolWashLoad,
  buildMobileCareLedger,
  LAUNDRY_STATE_META,
  partitionLaundryBuckets,
  type LaundryBucketsResult,
  type MobileHamperLoad,
  type MobileCareQueueSection,
  type MobileCareLedgerModel,
} from "./care-ledger";

/**
 * @module shared/mobile-stage
 *
 * OWNS:
 *   Pure presentation, demand-prefetch, virtualization, deck-filtering, and UI
 *   attention predicates for the HD-047 Mobile Field Edition workspace.
 *
 * COLLABORATORS:
 *   - Upstream: `TODAY_HEAD_LIMIT` (`./workspace-read-model`), `getSubVibesForMode` (`./sub-vibes`), `ActiveTab` (`./url-router`)
 *   - Siblings: re-exports wash-load helpers from `./care-ledger` for legacy callers/tests
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - `shouldPrefetchMobileBoard()` preserves HD-041's 2-request initial paint (`boot` + 5-look `today` head) until slide >= 3 or a board-wide filter is enabled.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Mobile eagerly fetches `board` on first load -> `shouldPrefetchMobileBoard()`
 *   - Blank slide during fast swipe -> `resolveVirtualStageWindow()`
 *   - Unexpected SYS attention dot or missing Archive restore CTA -> `shouldFlagMobileSysAttention()` / `canRestoreFocusedArchiveOutfit()`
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

/**
 * Why: deep links to archived outfits should offer an inline restore button
 * only when the full archive list confirms ownership of the hash, or (while the
 * full slice is still loading) the server marked it `archived` directly rather
 * than suppressed by a visual twin (`Matches a twin...`).
 */
export function canRestoreFocusedArchiveOutfit(input: {
  routeOutfit: string | null;
  fullReady: boolean;
  archivedCombinations: ReadonlyArray<{ signatureHash: string }>;
  focusedOutfit: FocusedOutfitResolution | null | undefined;
}): boolean {
  const { routeOutfit, fullReady, archivedCombinations, focusedOutfit } = input;
  if (!routeOutfit) return false;
  if (fullReady) {
    return archivedCombinations.some((a) => a.signatureHash === routeOutfit);
  }
  return Boolean(
    focusedOutfit &&
      focusedOutfit.signatureHash === routeOutfit &&
      focusedOutfit.status === "archived" &&
      !focusedOutfit.reason?.startsWith("Matches a twin")
  );
}

/**
 * Why: lights the top-right `SYS` indicator whenever an operator-facing system
 * queue, uncalibrated taste profile, or non-default catalog scope needs review.
 */
export function shouldFlagMobileSysAttention(input: {
  isTasteCalibrated: boolean;
  bakeQueueCount: number;
  retagQueueCount: number;
  wishlistPreview: boolean;
  includeIncomingOrders: boolean;
}): boolean {
  return (
    !input.isTasteCalibrated ||
    input.bakeQueueCount > 0 ||
    input.retagQueueCount > 0 ||
    input.wishlistPreview ||
    !input.includeIncomingOrders
  );
}

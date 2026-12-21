import type { ScoredOutfit } from "../types";

/**
 * @module shared/outfit-order
 * OWNS: Stable rendered-first ordering helper placing outfits with lookbook photos ahead of unrendered looks.
 * COLLABORATORS: `../types`, consumed by `/api/state` and Deck/Stage views (HD-045)
 * INVARIANTS & TRAPS: Pure isomorphic TS; idempotent and preserves relative ranking inside each bucket.
 * DEBUG TRIAGE: Unrendered look precedes rendered look -> `isRenderedOutfit()` / sort helper.
 */

export type RenderOrderableOutfit = Pick<ScoredOutfit, "lookbookImage">;

export function isRenderedOutfit(outfit: RenderOrderableOutfit): boolean {
  return Boolean(outfit.lookbookImage);
}

/**
 * Stable-partition a selected board so outfits with a verified lookbook image
 * come first. The relative order within each bucket is preserved.
 */
export function orderRenderedFirst<T extends RenderOrderableOutfit>(
  outfits: readonly T[]
): T[] {
  const rendered: T[] = [];
  const unrendered: T[] = [];

  for (const outfit of outfits) {
    (isRenderedOutfit(outfit) ? rendered : unrendered).push(outfit);
  }

  return [...rendered, ...unrendered];
}

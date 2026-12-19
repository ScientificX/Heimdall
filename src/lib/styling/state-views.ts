import { createHash } from "node:crypto";
import type { ScoredOutfit } from "../../types";
import type { StateView } from "../../shared/workspace-read-model";

/**
 * HD-041 — `/api/state` projection helpers.
 *
 * A snapshot key is an opaque hash of the exact solve-cache identity inputs.
 * It never includes the requested view/projection/limit, and never leaks the
 * tenant id or any secret. `today` and `board` return the same snapshot key
 * because they project the same cached `TodaySolve`.
 */
export function buildSnapshotKey(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 24);
}

export const STATE_VIEWS: readonly StateView[] = ["boot", "today", "board", "week", "full"];

export function isStateView(raw: unknown): raw is StateView {
  return typeof raw === "string" && (STATE_VIEWS as readonly string[]).includes(raw);
}

/** The single presentation trim: the Today head is always the first five. */
export function projectTodayHead(outfits: ScoredOutfit[], limit: number): ScoredOutfit[] {
  return outfits.slice(0, Math.max(0, limit));
}

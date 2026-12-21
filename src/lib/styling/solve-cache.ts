import type { ScoredOutfit } from "../../types";
import type { ClosetSummary } from "../../shared/closet-summary";
import type { WeekPlanDay } from "../../shared/workspace-read-model";

/**
 * HD-041 / HD-046 — shared server-side solve caches.
 *
 * The Today cache holds the authoritative 75-outfit solve (`TodaySolve`) plus
 * its derived `lookbooksCount` and `closetSummary` scalars so warm `today`,
 * `board`, and `slim` hits avoid loading `garments`, `lookbooks`, or pairwise
 * affinity. `today` and `board` read the same map entry under the same key;
 * the only difference is the `.slice(0, 5)` (and optional `?compact=1`) at
 * serialization time. These names are also cleared by `clearHeimdallGlobals()`
 * in tests/helpers/env.ts.
 */
export interface TodaySolve {
  outfits: ScoredOutfit[];
  lookbooksCount: number;
  closetSummary: ClosetSummary;
}

export type WeekSolve = WeekPlanDay[];

export const TODAY_SOLVE_CACHE_KEY = "__heimdallTodaySolveCache";
export const TODAY_SOLVE_INFLIGHT_KEY = "__heimdallTodaySolveInflight";
export const WEEK_PLAN_CACHE_KEY = "__heimdallWeekPlanCache";
export const WEEK_PLAN_INFLIGHT_KEY = "__heimdallWeekPlanInflight";

export const TODAY_SOLVE_CACHE_MAX = 96;
export const WEEK_PLAN_CACHE_MAX = 32;

export type CacheOutcome = "hit" | "miss" | "coalesced";

export interface CacheReadStats {
  outcome?: CacheOutcome;
}

export function getGlobalMap<T>(key: string): Map<string, T> {
  const g = globalThis as unknown as Record<string, Map<string, T> | undefined>;
  if (!g[key]) g[key] = new Map<string, T>();
  return g[key]!;
}

/**
 * Read-through cache with in-flight promise coalescing. The key is the sole
 * identity of the solved inputs (tenant, DB revision, config/taste, mode,
 * locks, weather); projection/view/limit must never be part of it.
 */
export async function getOrComputeCached<T>(
  cache: Map<string, T>,
  inflight: Map<string, Promise<T>>,
  key: string,
  maxEntries: number,
  compute: () => T,
  stats?: CacheReadStats
): Promise<T> {
  const cached = cache.get(key);
  if (cached !== undefined) {
    if (stats) stats.outcome = "hit";
    return cached;
  }
  const pending = inflight.get(key);
  if (pending) {
    if (stats) stats.outcome = "coalesced";
    return pending;
  }
  if (stats) stats.outcome = "miss";
  const promise = Promise.resolve().then(compute);
  inflight.set(key, promise);
  try {
    const value = await promise;
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
    return value;
  } finally {
    inflight.delete(key);
  }
}

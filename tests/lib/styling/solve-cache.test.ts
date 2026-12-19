import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getGlobalMap,
  getOrComputeCached,
  TODAY_SOLVE_CACHE_MAX,
  type CacheReadStats,
} from "@/lib/styling/solve-cache";
import { buildSnapshotKey, projectTodayHead } from "@/lib/styling/state-views";
import type { ScoredOutfit } from "@/types";

describe("HD-041 solve cache and snapshot helpers", () => {
  it("coalesces concurrent misses and reuses a sequential cache hit", async () => {
    const cache = new Map<string, number>();
    const inflight = new Map<string, Promise<number>>();
    let calls = 0;
    const compute = () => {
      calls += 1;
      return 75;
    };

    const statsA: CacheReadStats = {};
    const statsB: CacheReadStats = {};
    const [a, b] = await Promise.all([
      getOrComputeCached(cache, inflight, "same-key", 4, compute, statsA),
      getOrComputeCached(cache, inflight, "same-key", 4, compute, statsB),
    ]);
    assert.equal(a, 75);
    assert.equal(b, 75);
    assert.equal(calls, 1);
    assert.deepEqual(
      [statsA.outcome, statsB.outcome].sort(),
      ["coalesced", "miss"].sort()
    );
    assert.equal(inflight.size, 0);

    const statsC: CacheReadStats = {};
    const c = await getOrComputeCached(cache, inflight, "same-key", 4, compute, statsC);
    assert.equal(c, 75);
    assert.equal(calls, 1);
    assert.equal(statsC.outcome, "hit");
  });

  it("does not cache a throwing compute and frees the in-flight slot", async () => {
    const cache = new Map<string, number>();
    const inflight = new Map<string, Promise<number>>();
    let calls = 0;
    await assert.rejects(
      getOrComputeCached(cache, inflight, "boom", 4, () => {
        calls += 1;
        throw new Error("nope");
      })
    );
    assert.equal(calls, 1);
    assert.equal(cache.size, 0);
    assert.equal(inflight.size, 0);
  });

  it("evicts the oldest key when the cache reaches its cap", async () => {
    const cache = new Map<string, number>();
    const inflight = new Map<string, Promise<number>>();
    for (let i = 0; i < TODAY_SOLVE_CACHE_MAX; i++) {
      await getOrComputeCached(cache, inflight, `k${i}`, TODAY_SOLVE_CACHE_MAX, () => i);
    }
    assert.equal(cache.size, TODAY_SOLVE_CACHE_MAX);
    await getOrComputeCached(cache, inflight, "k_new", TODAY_SOLVE_CACHE_MAX, () => 999);
    assert.equal(cache.size, TODAY_SOLVE_CACHE_MAX);
    assert.equal(cache.has("k0"), false);
    assert.equal(cache.has("k_new"), true);
  });

  it("keeps the cached TodaySolve full and trims only the head projection", () => {
    const outfits = Array.from({ length: 75 }, (_, i) => ({ signatureHash: `h${i}` })) as unknown as ScoredOutfit[];
    const solve = { outfits };
    const head = projectTodayHead(solve.outfits, 5);
    assert.equal(head.length, 5);
    assert.equal(solve.outfits.length, 75);
    assert.deepEqual(
      head.map((o) => o.signatureHash),
      ["h0", "h1", "h2", "h3", "h4"]
    );
  });

  it("builds a stable opaque snapshot key that does not leak its seed", () => {
    const seed = "user_42|rev7|office_smart|12|0";
    const key = buildSnapshotKey(seed);
    assert.match(key, /^[a-f0-9]{24}$/);
    assert.equal(key, buildSnapshotKey(seed));
    assert.notEqual(key, buildSnapshotKey(`${seed}|sharp_tailoring`));
    assert.equal(key.includes("user_42"), false);
    assert.equal(key.includes("office_smart"), false);
    // The view/projection is never part of the snapshot identity.
    assert.equal(buildSnapshotKey(seed), buildSnapshotKey(seed));
  });

  it("getGlobalMap returns the same map instance per key", () => {
    const a = getGlobalMap<number>("__heimdallHd041TestMap");
    a.set("x", 1);
    const b = getGlobalMap<number>("__heimdallHd041TestMap");
    assert.equal(a, b);
    assert.equal(b.get("x"), 1);
    delete (globalThis as Record<string, unknown>).__heimdallHd041TestMap;
  });
});

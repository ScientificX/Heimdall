import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "@/lib/core/config";
import {
  resolveAdjacentDeckIndex,
  resolveDeckSelection,
  resolveMobileCarouselIndex,
  resolveMobileSlideIndex,
} from "@/shared/deck-selection";
import { buildSemanticKey, computeOutfitHash, scoreOutfitCandidate } from "@/lib/styling/engine";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { FocusedOutfitResolution, ScoredOutfit } from "@/types";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser, makeGarment, makeWeather } from "@/../tests/helpers/fixtures";

function makeScoredFixture(idSuffix: string): ScoredOutfit {
  const user = makeAuthUser({ slug: `deck_${idSuffix}` });
  return runWithTenant(user, () => {
    saveConfig({ features: { ...DEFAULT_CONFIG.features } });
    const shirt = makeGarment({ id: `s_${idSuffix}`, category: "shirt" });
    const trousers = makeGarment({ id: `t_${idSuffix}`, category: "trousers" });
    const footwear = makeGarment({ id: `f_${idSuffix}`, category: "footwear" });
    const scored = scoreOutfitCandidate(
      { baseTop: shirt, trousers, footwear },
      "office_smart",
      makeWeather({ tempC: 12, rain: false }),
      new Map(),
      []
    );
    if (!scored) {
      throw new Error(`Failed to score fixture ${idSuffix}`);
    }
    return scored;
  });
}

describe("deck-selection", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("resolves deck selection by outfitHash, filtered_out, focused_off_board, focused_unavailable, loading, pinnedHash, and index fallback", () => {
    const outfitA = makeScoredFixture("a");
    const outfitB = makeScoredFixture("b");
    const outfitC = makeScoredFixture("c");
    const outfitOff = makeScoredFixture("off");

    // 1. outfitHash tracks exact outfit across activeDeck reordering
    const deckOrder1 = [outfitA, outfitB];
    const deckOrder2 = [outfitB, outfitA];
    const match1 = resolveDeckSelection({
      allOutfits: [outfitA, outfitB, outfitC],
      activeDeck: deckOrder1,
      outfitHash: outfitB.signatureHash,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.deepEqual(
      match1.kind === "deck_match" ? [match1.index, match1.outfit.signatureHash, match1.resolvedBy] : null,
      [1, outfitB.signatureHash, "outfit_hash"]
    );

    const match2 = resolveDeckSelection({
      allOutfits: [outfitB, outfitA, outfitC],
      activeDeck: deckOrder2,
      outfitHash: outfitB.signatureHash,
      lookIndex: 1,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.deepEqual(
      match2.kind === "deck_match" ? [match2.index, match2.outfit.signatureHash, match2.resolvedBy] : null,
      [0, outfitB.signatureHash, "outfit_hash"]
    );

    // 2. filtered_out when present in allOutfits but hidden from activeDeck
    const filtered = resolveDeckSelection({
      allOutfits: [outfitA, outfitB, outfitC],
      activeDeck: [outfitA, outfitB],
      outfitHash: outfitC.signatureHash,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(filtered.kind, "filtered_out");
    if (filtered.kind === "filtered_out") {
      assert.equal(filtered.outfit.signatureHash, outfitC.signatureHash);
    }

    // 3. focused_off_board when resolved from /api/state
    const offBoardRes: FocusedOutfitResolution = {
      signatureHash: outfitOff.signatureHash,
      status: "outside_top_limit",
      outfit: outfitOff,
      totalScoredRank: 80,
    };
    const offBoard = resolveDeckSelection({
      allOutfits: [outfitA, outfitB],
      activeDeck: [outfitA, outfitB],
      outfitHash: outfitOff.signatureHash,
      lookIndex: 0,
      focusedOutfit: offBoardRes,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(offBoard.kind, "focused_off_board");
    if (offBoard.kind === "focused_off_board") {
      assert.equal(offBoard.outfit.signatureHash, outfitOff.signatureHash);
    }

    // 4. focused_unavailable when status is archived / in_laundry / etc.
    const archivedRes: FocusedOutfitResolution = {
      signatureHash: outfitOff.signatureHash,
      status: "archived",
      outfit: null,
      reason: "In Archived Queue",
    };
    const unavailable = resolveDeckSelection({
      allOutfits: [outfitA, outfitB],
      activeDeck: [outfitA, outfitB],
      outfitHash: outfitOff.signatureHash,
      lookIndex: 0,
      focusedOutfit: archivedRes,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(unavailable.kind, "focused_unavailable");

    // 5. focused_loading while /api/state is in flight
    const loading = resolveDeckSelection({
      allOutfits: [outfitA, outfitB],
      activeDeck: [outfitA, outfitB],
      outfitHash: outfitOff.signatureHash,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: true,
      pinnedHash: null,
    });
    assert.equal(loading.kind, "focused_loading");

    // 6. Fallback to deck index if unresolved and not loading, or empty if activeDeck is empty
    const unresolvedFallback = resolveDeckSelection({
      allOutfits: [outfitA, outfitB],
      activeDeck: [outfitA, outfitB],
      outfitHash: outfitOff.signatureHash,
      lookIndex: 5,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(unresolvedFallback.kind, "deck_match");
    if (unresolvedFallback.kind === "deck_match") {
      assert.equal(unresolvedFallback.index, 1);
      assert.equal(unresolvedFallback.resolvedBy, "index");
    }

    const unresolvedEmpty = resolveDeckSelection({
      allOutfits: [],
      activeDeck: [],
      outfitHash: outfitOff.signatureHash,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(unresolvedEmpty.kind, "empty");

    // 7. Passive pinnedHash anchoring when outfitHash is null
    const pinned = resolveDeckSelection({
      allOutfits: [outfitB, outfitA],
      activeDeck: [outfitB, outfitA],
      outfitHash: null,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: outfitA.signatureHash,
    });
    assert.deepEqual(
      pinned.kind === "deck_match" ? [pinned.index, pinned.outfit.signatureHash, pinned.resolvedBy] : null,
      [1, outfitA.signatureHash, "pinned_hash"]
    );

    // Falls back to lookIndex if pinnedHash disappeared from activeDeck
    const pinnedGone = resolveDeckSelection({
      allOutfits: [outfitB],
      activeDeck: [outfitB],
      outfitHash: null,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: outfitA.signatureHash,
    });
    assert.deepEqual(
      pinnedGone.kind === "deck_match" ? [pinnedGone.index, pinnedGone.resolvedBy] : null,
      [0, "index"]
    );

    // Empty when outfitHash === null and activeDeck is empty
    const emptyNoHash = resolveDeckSelection({
      allOutfits: [],
      activeDeck: [],
      outfitHash: null,
      lookIndex: 0,
      focusedOutfit: null,
      isResolvingFocused: false,
      pinnedHash: null,
    });
    assert.equal(emptyNoHash.kind, "empty");

    assert.ok(computeOutfitHash(outfitA.slots) === outfitA.signatureHash);
    assert.ok(buildSemanticKey(outfitA.slots).length > 0);
  });

  it("tracks mobile slide index by hash and computes adjacent deck indices cleanly", () => {
    assert.equal(resolveMobileSlideIndex([], "h1", 2), 0);
    assert.equal(resolveMobileSlideIndex(["h1", "h2", "h3"], "h2", 0), 1);
    assert.equal(resolveMobileSlideIndex(["h2", "h3", "h1"], "h2", 1), 0);
    assert.equal(resolveMobileSlideIndex(["h1", "h2"], "missing", 5), 1);
    assert.equal(resolveMobileSlideIndex(["h1", "h2"], null, -1), 0);

    assert.equal(resolveAdjacentDeckIndex(0, null, "next"), null);
    assert.equal(resolveAdjacentDeckIndex(0, 0, "prev"), null);
    assert.equal(resolveAdjacentDeckIndex(1, 0, "next"), null);
    assert.equal(resolveAdjacentDeckIndex(1, null, "next"), 0);
    assert.equal(resolveAdjacentDeckIndex(1, null, "prev"), 0);
    assert.equal(resolveAdjacentDeckIndex(3, null, "next"), 0);
    assert.equal(resolveAdjacentDeckIndex(3, null, "prev"), 2);
    assert.equal(resolveAdjacentDeckIndex(3, 2, "next"), 0);
    assert.equal(resolveAdjacentDeckIndex(3, 0, "prev"), 2);

    // Mobile carousel scroll math: full slide + 16px gap, clamped to the slide
    // count and safe for zero/invalid measurements (hidden mobile container).
    assert.equal(resolveMobileCarouselIndex(0, 370, 16, 5), 0);
    assert.equal(resolveMobileCarouselIndex(386, 370, 16, 5), 1);
    assert.equal(resolveMobileCarouselIndex(386 * 4, 370, 16, 5), 4);
    assert.equal(resolveMobileCarouselIndex(386 * 99, 370, 16, 5), 4);
    assert.equal(resolveMobileCarouselIndex(9000, 370, 16, 0), 0);
    assert.equal(resolveMobileCarouselIndex(Number.NaN, 370, 16, 5), 0);
    assert.equal(resolveMobileCarouselIndex(100, 0, 16, 5), 0);
    assert.equal(resolveMobileCarouselIndex(100, 370, -20, 5), 0);
  });
});

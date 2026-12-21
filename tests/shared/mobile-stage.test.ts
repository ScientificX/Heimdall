import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MOBILE_DAILY_TABS,
  buildMobileCareLedger,
  canRestoreFocusedArchiveOutfit,
  filterMobileStageDeck,
  isMobilePrimaryNavTab,
  isSlideInVirtualWindow,
  resolveVirtualStageWindow,
  shouldFlagMobileSysAttention,
  shouldPrefetchMobileBoard,
  summarizeActiveStageFilters,
} from "@/shared/mobile-stage";
import {
  buildOutfitEditorialHeadline,
  extractOutfitPieces,
  findBestSlotSwap,
} from "@/shared/sub-vibes";
import { makeGarment } from "@/../tests/helpers/fixtures";
import type { ScoredOutfit } from "@/types";

function makeScoredOutfit(params: {
  hash: string;
  baseTopId: string;
  baseTopName: string;
  trouserId?: string;
  trouserName?: string;
  shoeId?: string;
  shoeName?: string;
  outerId?: string;
  outerName?: string;
  lookbookImage?: string | null;
}): ScoredOutfit {
  const baseTop = makeGarment({
    id: params.baseTopId,
    name: params.baseTopName,
    category: "shirt",
  });
  const trousers = params.trouserId
    ? makeGarment({
        id: params.trouserId,
        name: params.trouserName || "Grey Flannels",
        category: "trousers",
      })
    : null;
  const footwear = makeGarment({
    id: params.shoeId || "shoe_1",
    name: params.shoeName || "Chelsea Boots",
    category: "footwear",
  });
  const outerwear = params.outerId
    ? makeGarment({
        id: params.outerId,
        name: params.outerName || "Camel Trench",
        category: "outerwear",
      })
    : undefined;

  return {
    signatureHash: params.hash,
    semanticKey: `sem_${params.hash}`,
    dayMode: "office_smart",
    slots: {
      baseTop,
      trousers,
      footwear,
      ...(outerwear ? { outerwear } : {}),
    },
    garmentIds: [
      ...(outerwear ? [outerwear.id] : []),
      baseTop.id,
      ...(trousers ? [trousers.id] : []),
      footwear.id,
    ],
    totalScore: 94,
    peeledScore: 90,
    breakdown: {
      colorHarmony: 28,
      patternBalance: 14,
      weatherAndThermal: 18,
      officePeelability: 14,
      silhouetteAndCollar: 10,
      rotationAndTaste: 10,
      oklchDeltaL: 0.35,
    },
    whyItWorks: ["Strong contrast"],
    cautions: [],
    lookbookImage: params.lookbookImage ?? null,
    lookbookMatchType: params.lookbookImage ? "exact" : null,
  };
}

describe("HD-047 mobile stage, slot-swap and care-pruning helpers", () => {
  it("exposes 4 primary daily mobile tabs and excludes occasional sys tabs", () => {
    assert.deepEqual(
      MOBILE_DAILY_TABS.map((t) => t.id),
      ["today", "week", "laundry", "closet"]
    );
    assert.equal(isMobilePrimaryNavTab("today"), true);
    assert.equal(isMobilePrimaryNavTab("week"), true);
    assert.equal(isMobilePrimaryNavTab("laundry"), true);
    assert.equal(isMobilePrimaryNavTab("closet"), true);
    assert.equal(isMobilePrimaryNavTab("queues"), false);
    assert.equal(isMobilePrimaryNavTab("config"), false);
  });

  it("keeps initial Today boot at 2 requests and prefetches board at Look 04 or filter activation", () => {
    const base = {
      activeIndex: 0,
      boardReady: false,
      boardPending: false,
      subVibe: "all",
      lookbookOnly: false,
      isShuffled: false,
      shortlistCount: 0,
    };
    assert.equal(shouldPrefetchMobileBoard({ ...base, activeIndex: 0 }), false);
    assert.equal(shouldPrefetchMobileBoard({ ...base, activeIndex: 2 }), false);
    assert.equal(shouldPrefetchMobileBoard({ ...base, activeIndex: 3 }), true);
    assert.equal(shouldPrefetchMobileBoard({ ...base, subVibe: "coats" }), true);
    assert.equal(shouldPrefetchMobileBoard({ ...base, lookbookOnly: true }), true);
    assert.equal(shouldPrefetchMobileBoard({ ...base, isShuffled: true }), true);
    assert.equal(shouldPrefetchMobileBoard({ ...base, shortlistCount: 1 }), true);
    assert.equal(
      shouldPrefetchMobileBoard({ ...base, activeIndex: 4, boardReady: true }),
      false
    );
    assert.equal(
      shouldPrefetchMobileBoard({ ...base, activeIndex: 4, boardPending: true }),
      false
    );
  });

  it("clamps virtual stage windows safely across 0, 1, 5, and 75 looks", () => {
    assert.deepEqual(resolveVirtualStageWindow(0, 0), { start: 0, end: -1 });
    assert.equal(isSlideInVirtualWindow(0, resolveVirtualStageWindow(0, 0)), false);

    assert.deepEqual(resolveVirtualStageWindow(0, 1), { start: 0, end: 0 });
    assert.deepEqual(resolveVirtualStageWindow(0, 5, 2), { start: 0, end: 2 });
    assert.deepEqual(resolveVirtualStageWindow(12, 75, 2), { start: 10, end: 14 });
    assert.deepEqual(resolveVirtualStageWindow(74, 75, 2), { start: 72, end: 74 });
  });

  it("summarizes active stage filters and filters deck scope cleanly", () => {
    const names = new Map([["g_coat", "Camel Trench"]]);
    assert.deepEqual(
      summarizeActiveStageFilters({
        mode: "office_smart",
        lockedIds: [],
        garmentNamesById: names,
        subVibe: "all",
        lookbookOnly: false,
        isShuffled: false,
      }),
      []
    );

    const chips = summarizeActiveStageFilters({
      mode: "office_smart",
      lockedIds: ["g_coat"],
      garmentNamesById: names,
      subVibe: "coats",
      lookbookOnly: true,
      isShuffled: true,
    });
    assert.deepEqual(
      chips.map((c) => `${c.key}:${c.label}`),
      [
        "pin:Camel Trench",
        "vibe:Coats & Gilets",
        "photos:1:1 PHOTOS ONLY",
        "shuffle:SHUFFLED",
      ]
    );

    const o1 = makeScoredOutfit({
      hash: "h_coat_rendered",
      baseTopId: "top1",
      baseTopName: "Sky Shirt",
      outerId: "out1",
      outerName: "Camel Trench",
      lookbookImage: "/api/media/lookbooks/1.webp",
    });
    const o2 = makeScoredOutfit({
      hash: "h_solo_unrendered",
      baseTopId: "top2",
      baseTopName: "White Shirt",
      lookbookImage: null,
    });
    const filtered = filterMobileStageDeck({
      outfits: [o1, o2],
      mode: "office_smart",
      subVibe: "coats",
      lookbookOnly: true,
      shuffledOrder: null,
    });
    assert.deepEqual(filtered.map((o) => o.signatureHash), ["h_coat_rendered"]);
  });

  it("finds in-place slot swaps and detects companion-slot adjustments", () => {
    const a = makeScoredOutfit({
      hash: "look_a",
      outerId: "trench",
      outerName: "Camel Trench",
      baseTopId: "shirt_a",
      baseTopName: "Sky Twill Shirt",
      trouserId: "tr_grey",
      shoeId: "shoe_boots",
      shoeName: "Taupe Boots",
    });
    const b = makeScoredOutfit({
      hash: "look_b",
      outerId: "trench",
      outerName: "Camel Trench",
      baseTopId: "shirt_b",
      baseTopName: "Terracotta Blouse",
      trouserId: "tr_grey",
      shoeId: "shoe_heels",
      shoeName: "Black Heels",
    });

    assert.equal(buildOutfitEditorialHeadline(a), "Camel Trench & Sky Twill Shirt");
    assert.equal(extractOutfitPieces(a).length, 4);

    const swap = findBestSlotSwap({
      activeDeck: [a, b],
      currentOutfit: a,
      activeIndex: 0,
      slotKey: "baseTop",
      currentItemId: "shirt_a",
    });
    assert.equal(swap.found, true);
    if (swap.found) {
      assert.equal(swap.outfit.signatureHash, "look_b");
      assert.deepEqual(swap.companionRolesChanged, ["footwear"]);
      assert.match(swap.note, /SWAPPED TOP -> Terracotta Blouse \(\+ 1 AUTO-PAIRED\)/);
    }

    const blocked = findBestSlotSwap({
      activeDeck: [a, b],
      currentOutfit: a,
      activeIndex: 0,
      slotKey: "outer",
      currentItemId: "trench",
    });
    assert.equal(blocked.found, false);
  });

  it("prunes empty laundry buckets and empty hamper sub-loads from mobile Care", () => {
    const cleanOnly = [
      makeGarment({ id: "c1", laundryState: "clean_ready" }),
      makeGarment({ id: "w1", status: "wishlist", laundryState: "in_hamper" }),
    ];
    const idleLedger = buildMobileCareLedger(cleanOnly);
    assert.equal(idleLedger.activeGarmentsCount, 1);
    assert.equal(idleLedger.pendingIds.length, 0);
    assert.equal(idleLedger.summaryPills.length, 0);
    assert.equal(idleLedger.hamperLoads.length, 0);
    assert.equal(idleLedger.otherSections.length, 0);
    assert.equal(idleLedger.cleanItems.length, 1);

    const activeLedger = buildMobileCareLedger([
      makeGarment({
        id: "m1",
        name: "Merino Knit",
        fabric: "merino_wool",
        colorFamily: "black",
        primaryColor: "black",
        laundryState: "in_hamper",
      }),
      makeGarment({
        id: "p1",
        name: "Poplin Shirt",
        laundryState: "needs_ironing",
      }),
      makeGarment({ id: "c2", laundryState: "clean_ready" }),
    ]);
    assert.deepEqual(activeLedger.pendingIds, ["m1", "p1"]);
    assert.deepEqual(
      activeLedger.hamperLoads.map((l) => l.key),
      ["wool"]
    );
    assert.deepEqual(
      activeLedger.otherSections.map((s) => s.state),
      ["needs_ironing"]
    );
  });

  it("evaluates canRestoreFocusedArchiveOutfit and shouldFlagMobileSysAttention cleanly", () => {
    assert.equal(
      canRestoreFocusedArchiveOutfit({
        routeOutfit: null,
        fullReady: false,
        archivedCombinations: [],
        focusedOutfit: null,
      }),
      false
    );
    assert.equal(
      canRestoreFocusedArchiveOutfit({
        routeOutfit: "h1",
        fullReady: false,
        archivedCombinations: [],
        focusedOutfit: { signatureHash: "h1", status: "archived", outfit: null },
      }),
      true
    );
    assert.equal(
      canRestoreFocusedArchiveOutfit({
        routeOutfit: "h1",
        fullReady: false,
        archivedCombinations: [],
        focusedOutfit: {
          signatureHash: "h1",
          status: "archived",
          outfit: null,
          reason: "Matches a twin archived earlier",
        },
      }),
      false
    );
    assert.equal(
      canRestoreFocusedArchiveOutfit({
        routeOutfit: "h1",
        fullReady: true,
        archivedCombinations: [{ signatureHash: "h1" }],
        focusedOutfit: null,
      }),
      true
    );
    assert.equal(
      canRestoreFocusedArchiveOutfit({
        routeOutfit: "h1",
        fullReady: true,
        archivedCombinations: [],
        focusedOutfit: { signatureHash: "h1", status: "archived", outfit: null },
      }),
      false
    );

    assert.equal(
      shouldFlagMobileSysAttention({
        isTasteCalibrated: true,
        bakeQueueCount: 0,
        retagQueueCount: 0,
        wishlistPreview: false,
        includeIncomingOrders: true,
      }),
      false
    );
    assert.equal(
      shouldFlagMobileSysAttention({
        isTasteCalibrated: false,
        bakeQueueCount: 0,
        retagQueueCount: 0,
        wishlistPreview: false,
        includeIncomingOrders: true,
      }),
      true
    );
    assert.equal(
      shouldFlagMobileSysAttention({
        isTasteCalibrated: true,
        bakeQueueCount: 1,
        retagQueueCount: 0,
        wishlistPreview: false,
        includeIncomingOrders: true,
      }),
      true
    );
    assert.equal(
      shouldFlagMobileSysAttention({
        isTasteCalibrated: true,
        bakeQueueCount: 0,
        retagQueueCount: 0,
        wishlistPreview: false,
        includeIncomingOrders: false,
      }),
      true
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOutfitEditorialHeadline,
  extractOutfitPieces,
  findBestSlotSwap,
  getSubVibesForMode,
} from "@/shared/sub-vibes";
import type { Garment, ScoredOutfit } from "@/types";

function makeGarment(overrides: Partial<Garment> & Pick<Garment, "id" | "name" | "category">): Garment {
  return {
    id: overrides.id,
    name: overrides.name,
    brand: null,
    category: overrides.category,
    subcategory: overrides.subcategory ?? "dress_shirt",
    primaryColor: overrides.primaryColor ?? "Navy",
    colorFamily: overrides.colorFamily ?? "navy",
    dominantHex: overrides.dominantHex ?? "#1A2234",
    oklch: { L: 0.3, C: 0.05, H: 250 },
    undertone: "cool",
    value: "dark",
    swatches: [],
    pattern: "solid",
    fabric: "cotton",
    fitSilhouette: "regular_tailored",
    sleeveType: "long",
    collarType: "classic_spread",
    careLevel: "non_iron",
    careTrack: "shirt",
    formality: 3,
    warmth: 2,
    rainSafe: true,
    suede: false,
    officeFriendly: true,
    status: "owned",
    laundryState: "clean_ready",
    wearsSinceWash: 0,
    maxWearsOverride: null,
    totalWears: 0,
    costEur: null,
    lastWornAt: null,
    stateChangedAt: null,
    readyAt: null,
    cardImage: "/api/media/garments/cards/g.webp",
    cutoutImage: "/api/media/garments/cutouts/g.webp",
    segmented: true,
    notes: "",
  };
}

function makeOutfit(params: {
  hash: string;
  baseTop: Garment;
  midLayer?: Garment | null;
  blazer?: Garment | null;
  outerwear?: Garment | null;
  trousers: Garment | null;
  footwear: Garment;
}): ScoredOutfit {
  return {
    signatureHash: params.hash,
    semanticKey: params.hash,
    dayMode: "office_smart",
    slots: {
      baseTop: params.baseTop,
      midLayer: params.midLayer ?? null,
      blazer: params.blazer ?? null,
      outerwear: params.outerwear ?? null,
      trousers: params.trousers,
      footwear: params.footwear,
    },
    garmentIds: [
      params.outerwear?.id,
      params.blazer?.id,
      params.midLayer?.id,
      params.baseTop.id,
      params.trousers?.id,
      params.footwear.id,
    ].filter((x): x is string => Boolean(x)),
    totalScore: 93,
    peeledScore: 90,
    breakdown: {
      colorHarmony: 28,
      patternBalance: 14,
      weatherAndThermal: 19,
      officePeelability: 14,
      silhouetteAndCollar: 9,
      rotationAndTaste: 9,
      oklchDeltaL: 0.34,
    },
    whyItWorks: ["Balanced contrast"],
    cautions: [],
    lookbookImage: null,
    lookbookMatchType: null,
  };
}

describe("HD-047 shared sub-vibes and slot-swap helpers", () => {
  it("returns mode-specific sub-vibe predicates covering all 5 day modes", () => {
    for (const mode of [
      "office_smart",
      "zero_iron_rush",
      "sharp_tailoring",
      "casual_weekend",
      "evening_drinks",
    ] as const) {
      const vibes = getSubVibesForMode(mode);
      assert.ok(vibes.length >= 4);
      assert.equal(vibes[0]?.id, "all");
    }
  });

  it("extracts ordered pieces and builds editorial headlines for separates and one-pieces", () => {
    const shirt = makeGarment({ id: "sh1", name: "Sky Poplin Shirt", category: "shirt" });
    const trousers = makeGarment({
      id: "tr1",
      name: "Charcoal Flannel Trousers",
      category: "trousers",
    });
    const boots = makeGarment({ id: "fw1", name: "Espresso Chelsea Boots", category: "footwear" });
    const separates = makeOutfit({
      hash: "sep1",
      baseTop: shirt,
      trousers,
      footwear: boots,
    });
    assert.deepEqual(
      extractOutfitPieces(separates).map((p) => p.role),
      ["Base Top", "Trousers", "Footwear"]
    );
    assert.equal(
      buildOutfitEditorialHeadline(separates),
      "Sky Poplin Shirt & Charcoal Flannel Trousers"
    );

    const dress = makeGarment({
      id: "dr1",
      name: "Midnight Column Midi Dress",
      category: "dress_jumpsuit",
    });
    const onePiece = makeOutfit({
      hash: "one1",
      baseTop: dress,
      trousers: null,
      footwear: boots,
    });
    assert.deepEqual(
      extractOutfitPieces(onePiece).map((p) => p.role),
      ["One-Piece", "Footwear"]
    );
    assert.equal(
      buildOutfitEditorialHeadline(onePiece),
      "Midnight Column Midi Dress & Espresso Chelsea Boots"
    );
  });

  it("prefers exact single-piece swaps before falling back to multi-slot adjustments", () => {
    const shirt1 = makeGarment({ id: "sh1", name: "White Oxford", category: "shirt" });
    const shirt2 = makeGarment({ id: "sh2", name: "Ice Blue Twill", category: "shirt" });
    const tr1 = makeGarment({ id: "tr1", name: "Navy Pleated Wool", category: "trousers" });
    const tr2 = makeGarment({ id: "tr2", name: "Stone Chino", category: "trousers" });
    const fw1 = makeGarment({ id: "fw1", name: "Black Derby", category: "footwear" });

    const lookA = makeOutfit({ hash: "a", baseTop: shirt1, trousers: tr1, footwear: fw1 });
    const lookMulti = makeOutfit({ hash: "b", baseTop: shirt2, trousers: tr2, footwear: fw1 });
    const lookExact = makeOutfit({ hash: "c", baseTop: shirt2, trousers: tr1, footwear: fw1 });

    const exact = findBestSlotSwap({
      activeDeck: [lookA, lookMulti, lookExact],
      currentOutfit: lookA,
      activeIndex: 0,
      slotKey: "baseTop",
      currentItemId: "sh1",
    });
    assert.equal(exact.found, true);
    if (exact.found) {
      assert.equal(exact.index, 2);
      assert.deepEqual(exact.companionRolesChanged, []);
    }

    const none = findBestSlotSwap({
      activeDeck: [lookA],
      currentOutfit: lookA,
      activeIndex: 0,
      slotKey: "footwear",
      currentItemId: "fw1",
    });
    assert.equal(none.found, false);
  });
});

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, saveConfig } from "@/lib/config";
import type { LookbookEntry } from "@/lib/db";
import {
  analyzeClosetUtilizationAndOrphans,
  buildSemanticKey,
  computeOutfitHash,
  filterEligibleGarments,
  generateRankedOutfits,
  isOutfitArchived,
  packTripCapsule,
  scoreOutfitCandidate,
  simulatePurchaseUnlock,
  solveFiveDayWeek,
} from "@/lib/engine";
import {
  formatOutfitEditorialTitle,
  formatOutfitPlusTitle,
  getStylePackStrategy,
  isBlazerGarment,
  isBottomGarment,
  isOnePieceGarment,
} from "@/lib/style-packs";
import { runWithTenant } from "@/lib/tenant-context";
import type { OutfitSlots } from "@/lib/types";
import { createTestWorkspace, type TestWorkspace } from "../helpers/env";
import {
  makeAuthUser,
  makeFiveDayForecast,
  makeGarment,
  makeMenswearWardrobe,
  makeWeather,
  makeWomenswearWardrobe,
} from "../helpers/fixtures";

describe("engine and style-packs", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("computes hashes, semantic keys, archive checks, and style-pack helpers", () => {
    const wardrobe = makeMenswearWardrobe();
    const whiteShirt = wardrobe.find((g) => g.id === "m_shirt_white")!;
    const blazer = wardrobe.find((g) => g.id === "m_blazer_navy")!;
    const coat = wardrobe.find((g) => g.id === "m_overcoat_charcoal")!;
    const greyTr = wardrobe.find((g) => g.id === "m_trousers_grey")!;
    const derby = wardrobe.find((g) => g.id === "m_shoe_derby")!;
    const dress = makeGarment({ id: "w_dress", category: "dress_jumpsuit", subcategory: "midi_dress", name: "Black Midi Dress" });
    const skirt = makeGarment({ id: "w_skirt", category: "skirt", subcategory: "midi_skirt", name: "Satin Skirt" });
    const waistcoat = makeGarment({ id: "m_waistcoat", category: "blazer_suit", subcategory: "waistcoat" });

    assert.equal(isOnePieceGarment(dress), true);
    assert.equal(isBottomGarment(greyTr), true);
    assert.equal(isBottomGarment(skirt), true);
    assert.equal(isBlazerGarment(blazer), true);
    assert.equal(isBlazerGarment(waistcoat), false);

    const slots: OutfitSlots = {
      baseTop: whiteShirt,
      midLayer: null,
      blazer,
      outerwear: coat,
      trousers: greyTr,
      footwear: derby,
    };
    const hash = computeOutfitHash(slots);
    assert.match(hash, /^[a-f0-9]{14}$/);
    // outer omitted when blazer is present
    assert.equal(
      buildSemanticKey(slots),
      "top:white:dress_shirt|layer:m_blazer_navy|tr:grey:solid"
    );
    assert.equal(
      buildSemanticKey({ baseTop: dress, trousers: null, footwear: derby }),
      "top:white:midi_dress|solo|onepiece:midi_dress"
    );

    assert.equal(formatOutfitEditorialTitle({ baseTop: dress, trousers: null, footwear: derby }), `Black Midi Dress & ${derby.name}`);
    assert.equal(formatOutfitPlusTitle(slots), `${coat.name} + ${whiteShirt.name} + ${greyTr.name}`);

    assert.equal(
      isOutfitArchived(hash, ["m_shirt_white", "m_blazer_navy"], { hashes: new Set([hash]), twinKeys: new Set() }),
      true
    );
    assert.equal(
      isOutfitArchived("other", ["a", "b"], { hashes: new Set(), twinKeys: new Set(["a+b"]) }),
      true
    );

    assert.equal(getStylePackStrategy(undefined).id, "menswear");
    assert.equal(getStylePackStrategy("womenswear").id, "womenswear");
    assert.equal(getStylePackStrategy("unisex").id, "unisex");
    assert.equal(getStylePackStrategy("womenswear").getBridgeArchetypes().length, 3);
    assert.equal(getStylePackStrategy("unisex").getBridgeArchetypes().length, 3);
  });

  it("filters eligible garments, scores candidates, ranks outfits, and records known scoring bugs", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const wardrobe = makeMenswearWardrobe();
    const extraAccessory = makeGarment({ id: "m_belt", category: "accessory", subcategory: "leather_belt" });
    const incomingShirt = makeGarment({ id: "m_incoming", category: "shirt", status: "incoming" });
    const wishlistShirt = makeGarment({ id: "m_wish", category: "shirt", status: "wishlist" });
    const hamperShirt = makeGarment({ id: "m_hamper", category: "shirt", laundryState: "in_hamper" });
    const fullPool = [...wardrobe, extraAccessory, incomingShirt, wishlistShirt, hamperShirt];

    runWithTenant(alice, () => {
      saveConfig({
        features: { ...DEFAULT_CONFIG.features, includeIncomingOrders: true, wishlistPreview: false },
      });
      const officeEligible = filterEligibleGarments(fullPool, "office_smart");
      assert.equal(officeEligible.some((g) => g.id === "m_belt"), false);
      assert.equal(officeEligible.some((g) => g.id === "m_hamper"), false);
      assert.equal(officeEligible.some((g) => g.id === "m_incoming"), true);
      assert.equal(officeEligible.some((g) => g.id === "m_wish"), false);
      assert.equal(officeEligible.some((g) => g.id === "m_shirt_needs_iron"), true);

      const zeroIronEligible = filterEligibleGarments(fullPool, "zero_iron_rush");
      assert.equal(zeroIronEligible.some((g) => g.id === "m_shirt_needs_iron"), false);

      const withWishlist = filterEligibleGarments(fullPool, "office_smart", true);
      assert.equal(withWishlist.some((g) => g.id === "m_wish"), true);

      const byId = new Map(wardrobe.map((g) => [g.id, g]));
      const whiteShirt = byId.get("m_shirt_white")!;
      const knitCamel = byId.get("m_knit_camel")!;
      const navyBlazer = byId.get("m_blazer_navy")!;
      const greyTr = byId.get("m_trousers_grey")!;
      const denim = byId.get("m_trousers_denim")!;
      const derby = byId.get("m_shoe_derby")!;
      const suedeLoafer = byId.get("m_shoe_suede")!;

      const dryCool = makeWeather({ tempC: 11, rain: false });
      const rainy = makeWeather({ tempC: 11, rain: true });

      const cleanSlots: OutfitSlots = {
        baseTop: whiteShirt,
        midLayer: null,
        blazer: navyBlazer,
        outerwear: null,
        trousers: greyTr,
        footwear: derby,
      };
      const cleanHash = computeOutfitHash(cleanSlots);
      const lbEntry: LookbookEntry = {
        id: "lb_clean",
        signatureHash: cleanHash,
        semanticKey: buildSemanticKey(cleanSlots),
        filePath: "/api/media/lookbooks/lb_clean.webp",
        title: "Blazer Look",
        garmentIds: [whiteShirt.id, navyBlazer.id, greyTr.id, derby.id],
      };

      const scored = scoreOutfitCandidate(cleanSlots, "sharp_tailoring", dryCool, new Map(), [lbEntry]);
      assert.ok(scored);
      assert.equal(scored!.lookbookMatchType, "exact");
      assert.ok(scored!.totalScore <= 99 && scored!.peeledScore <= 99);
      assert.ok(scored!.whyItWorks.length <= 3);

      // Rainy suede veto vs allowPinFallback
      assert.equal(
        scoreOutfitCandidate({ ...cleanSlots, footwear: suedeLoafer }, "office_smart", rainy, new Map(), []),
        null
      );
      assert.notEqual(
        scoreOutfitCandidate({ ...cleanSlots, footwear: suedeLoafer }, "office_smart", rainy, new Map(), [], new Set(), undefined, undefined, true),
        null
      );

      // TODO(bug): standalone midLayer sets focalLayer = midLayer and shownTop = midLayer, forcing oklchDeltaL === 0.
      const midOnly = scoreOutfitCandidate(
        { baseTop: whiteShirt, midLayer: knitCamel, blazer: null, outerwear: null, trousers: greyTr, footwear: derby },
        "office_smart",
        dryCool,
        new Map(),
        []
      );
      assert.equal(midOnly?.breakdown.oklchDeltaL, 0);

      // TODO(bug): lockedIds.size > 0 bypasses sharp_tailoring jeans veto even when the shirt (not the jeans) is pinned.
      const pinnedJeans = scoreOutfitCandidate(
        { baseTop: whiteShirt, blazer: navyBlazer, trousers: denim, footwear: derby },
        "sharp_tailoring",
        dryCool,
        new Map(),
        [],
        new Set([whiteShirt.id])
      );
      assert.notEqual(pinnedJeans, null);

      // Ranked generation + excludeHashes + lookbook priority
      const ranked = generateRankedOutfits(wardrobe, "office_smart", dryCool, new Map(), [lbEntry], { limit: 6 });
      assert.ok(ranked.length >= 2);
      assert.equal(ranked[0].lookbookImage, "/api/media/lookbooks/lb_clean.webp");

      const excluded = generateRankedOutfits(wardrobe, "office_smart", dryCool, new Map(), [lbEntry], {
        limit: 6,
        excludeHashes: new Set([cleanHash]),
      });
      assert.equal(excluded.some((o) => o.signatureHash === cleanHash), false);
    });
  });

  it("solves 5-day plans, trip capsules, purchase simulations, and closet analytics across style packs", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const mens = makeMenswearWardrobe();
    const womens = makeWomenswearWardrobe();

    runWithTenant(alice, () => {
      const forecasts = makeFiveDayForecast();
      const snapshotJson = JSON.stringify(mens);
      const week = solveFiveDayWeek(mens, forecasts, new Map(), []);
      assert.equal(week.length, 5);
      assert.equal(JSON.stringify(mens), snapshotJson); // caller array unmutated

      const emptyTrip = packTripCapsule(mens, [], new Map(), []);
      assert.equal(emptyTrip.dailyOutfits.length, 0);
      assert.equal(emptyTrip.reuseEfficiency, 0);

      const trip = packTripCapsule(
        mens,
        [
          { dayLabel: "Mon", mode: "office_smart", tempC: 10, rainRisk: true },
          { dayLabel: "Tue", mode: "sharp_tailoring", tempC: 11, rainRisk: false },
          { dayLabel: "Wed", mode: "casual_weekend", tempC: 12, rainRisk: true },
        ],
        new Map(),
        []
      );
      assert.equal(trip.dailyOutfits.length, 3);
      assert.ok(trip.reuseEfficiency > 0);

      // Simulator clamping & verdict
      const newBlazer = makeGarment({
        id: "sim_camel_blz",
        name: "Camel Blazer",
        category: "blazer_suit",
        colorFamily: "tan_camel",
        oklch: { L: 0.64, C: 0.08, H: 72 },
        costEur: 240,
      });
      const sim = simulatePurchaseUnlock(mens, newBlazer, makeWeather({ tempC: 25, rain: true }), new Map(), []);
      assert.equal(sim.candidateName, "Camel Blazer");
      assert.ok(["strong_buy", "selective_buy", "skip_overlap"].includes(sim.verdict));

      // Empty closet analytics does not NaN / throw
      const emptyAnalytics = analyzeClosetUtilizationAndOrphans([], forecasts[0], new Map(), []);
      assert.equal(emptyAnalytics.summary.totalActiveWearable, 0);
      assert.equal(emptyAnalytics.summary.utilizationPct, 0);

      // Womenswear analytics with 1-piece dresses & skirts
      saveConfig({
        userProfile: { ...DEFAULT_CONFIG.userProfile, stylePack: "womenswear" },
      });
      const wRanked = generateRankedOutfits(womens, "office_smart", makeWeather({ tempC: 11, rain: false }), new Map(), [], { limit: 6 });
      assert.ok(wRanked.some((o) => o.slots.baseTop.category === "dress_jumpsuit" && o.slots.trousers === null));

      const wAnalytics = analyzeClosetUtilizationAndOrphans(womens, forecasts[0], new Map(), []);
      assert.equal(wAnalytics.gapOpportunities.length, 3);
      assert.equal(wAnalytics.orphanDiagnostics.some((d) => d.category === "footwear"), false);
    });
  });

  it("keeps lookbookImage bare while propagating lookbookId, lookbookVersion, lookbookRenderMeta, and newest-first priority", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const wardrobe = makeMenswearWardrobe();
    const byId = new Map(wardrobe.map((g) => [g.id, g]));
    const shirt = byId.get("m_shirt_white")!;
    const blazer = byId.get("m_blazer_navy")!;
    const trousers = byId.get("m_trousers_grey")!;
    const footwear = byId.get("m_shoe_derby")!;
    const slots: OutfitSlots = { baseTop: shirt, blazer, trousers, footwear };
    const hash = computeOutfitHash(slots);
    const createdOld = "2026-12-10T10:00:00.000Z";
    const createdNew = "2026-12-17T12:34:56.000Z";
    const metaNew = {
      source: "live" as const,
      provider: "cli_proxy_api" as const,
      model: "gemini-3.1-flash-image",
      backdropId: "arch_stone",
      degraded: false,
    };

    const older: LookbookEntry = {
      id: `trip_${hash}`,
      signatureHash: hash,
      semanticKey: buildSemanticKey(slots),
      filePath: `/api/media/lookbooks/trip_${hash}.webp`,
      title: "Older Triptych",
      garmentIds: [shirt.id, blazer.id, trousers.id, footwear.id],
      createdAt: createdOld,
      renderMeta: { source: "triptych", degraded: true, degradedReasons: ["triptych_low_res"] },
    };
    const newer: LookbookEntry = {
      id: `live_${hash}`,
      signatureHash: hash,
      semanticKey: buildSemanticKey(slots),
      filePath: `/api/media/lookbooks/live_${hash}.jpg`,
      title: "Newer Live",
      garmentIds: [shirt.id, blazer.id, trousers.id, footwear.id],
      createdAt: createdNew,
      renderMeta: metaNew,
    };

    runWithTenant(alice, () => {
      // Pass newer before older (matching getAllLookbooks ORDER BY created_at DESC)
      const scored = scoreOutfitCandidate(
        slots,
        "office_smart",
        makeWeather({ tempC: 12, rain: false }),
        new Map(),
        [newer, older]
      );
      assert.ok(scored);
      assert.equal(scored!.lookbookImage, `/api/media/lookbooks/live_${hash}.jpg`);
      assert.equal(scored!.lookbookImage?.includes("?v="), false);
      assert.equal(scored!.lookbookMatchType, "exact");
      assert.equal(scored!.lookbookId, `live_${hash}`);
      assert.equal(scored!.lookbookVersion, String(Date.parse(createdNew)));
      assert.deepEqual(scored!.lookbookRenderMeta, metaNew);
    });
  });
});

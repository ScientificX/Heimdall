import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as configModule from "@/lib/core/config";
import { DEFAULT_CONFIG, saveConfig } from "@/lib/core/config";
import type { LookbookEntry } from "@/lib/db";
import {
  buildSemanticKey,
  computeOutfitHash,
  filterEligibleGarments,
  generateRankedOutfits,
  isOutfitArchived,
  resolveFocusedOutfit,
  scoreOutfitCandidate,
} from "@/lib/styling/engine";
import { analyzeClosetUtilizationAndOrphans } from "@/lib/styling/analytics";
import { packTripCapsule, simulatePurchaseUnlock, solveFiveDayWeek } from "@/lib/styling/planners";
import { saveLookbookEntry } from "@/lib/db";
import {
  formatOutfitEditorialTitle,
  formatOutfitPlusTitle,
  getStylePackStrategy,
  isBlazerGarment,
  isBottomGarment,
  isOnePieceGarment,
} from "@/lib/styling/style-packs";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { OutfitSlots } from "@/types";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import {
  makeAuthUser,
  makeFiveDayForecast,
  makeGarment,
  makeMenswearWardrobe,
  makeWeather,
  makeWomenswearWardrobe,
} from "@/../tests/helpers/fixtures";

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

  it("tie-breaks ranked outfits and trip capsules deterministically by signatureHash regardless of lookbook order", () => {
    const alice = makeAuthUser({ slug: "alice_tie" });
    const shoe = makeGarment({
      id: "tie_shoe",
      category: "footwear",
      subcategory: "leather_derby",
      colorFamily: "black",
      dominantHex: "#161719",
      oklch: { L: 0.16, C: 0.005, H: 240 },
      formality: 4,
      warmth: 2,
    });
    const shirtA = makeGarment({
      id: "tie_shirt_a",
      name: "White Shirt A",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      oklch: { L: 0.94, C: 0.01, H: 220 },
      formality: 4,
      warmth: 1,
    });
    const shirtB = makeGarment({
      id: "tie_shirt_b",
      name: "White Shirt B",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      oklch: { L: 0.94, C: 0.01, H: 220 },
      formality: 4,
      warmth: 1,
    });
    const trA = makeGarment({
      id: "tie_tr_a",
      name: "Grey Wool A",
      category: "trousers",
      subcategory: "wool_flannel",
      colorFamily: "grey",
      oklch: { L: 0.52, C: 0.01, H: 250 },
      formality: 4,
      warmth: 3,
    });
    const trB = makeGarment({
      id: "tie_tr_b",
      name: "Grey Wool B",
      category: "trousers",
      subcategory: "wool_flannel",
      colorFamily: "grey",
      oklch: { L: 0.52, C: 0.01, H: 250 },
      formality: 4,
      warmth: 3,
    });
    const pool = [shirtA, shirtB, trA, trB, shoe];
    const slotsA: OutfitSlots = { baseTop: shirtA, trousers: trA, footwear: shoe };
    const slotsB: OutfitSlots = { baseTop: shirtB, trousers: trB, footwear: shoe };
    const hashA = computeOutfitHash(slotsA);
    const hashB = computeOutfitHash(slotsB);
    const lbA: LookbookEntry = {
      id: `live_${hashA}`,
      signatureHash: hashA,
      semanticKey: buildSemanticKey(slotsA),
      filePath: `/api/media/lookbooks/live_${hashA}.jpg`,
      title: "Tie A",
      garmentIds: [shirtA.id, trA.id, shoe.id],
      createdAt: "2026-12-10T10:00:00.000Z",
    };
    const lbB: LookbookEntry = {
      id: `live_${hashB}`,
      signatureHash: hashB,
      semanticKey: buildSemanticKey(slotsB),
      filePath: `/api/media/lookbooks/live_${hashB}.jpg`,
      title: "Tie B",
      garmentIds: [shirtB.id, trB.id, shoe.id],
      createdAt: "2026-12-11T10:00:00.000Z",
    };

    runWithTenant(alice, () => {
      const weather = makeWeather({ tempC: 12, rain: false });
      const r1 = generateRankedOutfits(pool, "office_smart", weather, new Map(), [lbA, lbB], { limit: 10 });
      const r2 = generateRankedOutfits(pool, "office_smart", weather, new Map(), [lbB, lbA], { limit: 10 });
      assert.deepEqual(
        r1.map((o) => o.signatureHash),
        r2.map((o) => o.signatureHash)
      );
      const pairHashes = [hashA, hashB].sort();
      const pos0 = r1.findIndex((o) => o.signatureHash === pairHashes[0]);
      const pos1 = r1.findIndex((o) => o.signatureHash === pairHashes[1]);
      assert.ok(pos0 >= 0 && pos1 > pos0);
      assert.equal(r1[pos0].lookbookMatchType, "exact");
      assert.equal(r1[pos1].lookbookMatchType, "exact");

      // Regenerating the second-sorted tied outfit with a newer timestamp preserves rank order
      // while updating its image + version
      const secondLb = pairHashes[1] === hashA ? lbA : lbB;
      const regenTs = "2026-12-18T08:00:00.000Z";
      const secondRegen: LookbookEntry = {
        ...secondLb,
        filePath: `/api/media/lookbooks/live_${secondLb.signatureHash}.png`,
        createdAt: regenTs,
      };
      const firstLb = pairHashes[1] === hashA ? lbB : lbA;
      const rRegen = generateRankedOutfits(pool, "office_smart", weather, new Map(), [secondRegen, firstLb], {
        limit: 10,
      });
      assert.deepEqual(
        rRegen.map((o) => o.signatureHash),
        r1.map((o) => o.signatureHash)
      );
      const updated = rRegen.find((o) => o.signatureHash === secondLb.signatureHash)!;
      assert.equal(updated.lookbookImage, `/api/media/lookbooks/live_${secondLb.signatureHash}.png`);
      assert.equal(updated.lookbookVersion, String(Date.parse(regenTs)));

      // packTripCapsule also tie-breaks deterministically across reversed lookbooks order
      const trip1 = packTripCapsule(
        pool,
        [{ dayLabel: "Day 1", mode: "office_smart", tempC: 12, rainRisk: false }],
        new Map(),
        [lbA, lbB]
      );
      const trip2 = packTripCapsule(
        pool,
        [{ dayLabel: "Day 1", mode: "office_smart", tempC: 12, rainRisk: false }],
        new Map(),
        [lbB, lbA]
      );
      assert.equal(trip1.dailyOutfits[0].outfit.signatureHash, trip2.dailyOutfits[0].outfit.signatureHash);
    });
  });

  it("resolves deep-linked focused outfits across board, overflow, diversity skip, archive, laundry, scope, pins, vetoes, and missing", () => {
    const alice = makeAuthUser({ slug: "alice_focus" });
    const wardrobe = makeMenswearWardrobe();
    const byId = new Map(wardrobe.map((g) => [g.id, g]));
    const whiteShirt = byId.get("m_shirt_white")!;
    const blueShirt = byId.get("m_shirt_blue")!;
    const needsIronShirt = byId.get("m_shirt_needs_iron")!;
    const blazer = byId.get("m_blazer_navy")!;
    const greyTr = byId.get("m_trousers_grey")!;
    const chino = byId.get("m_trousers_chino")!;
    const derby = byId.get("m_shoe_derby")!;
    const suede = byId.get("m_shoe_suede")!;

    const wishlistShirt = makeGarment({
      id: "m_wish_shirt",
      name: "Wishlist Striped Shirt",
      category: "shirt",
      status: "wishlist",
    });
    const twinShirt = makeGarment({
      id: "m_shirt_white_twin",
      name: "White Poplin Twin",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      oklch: { L: 0.94, C: 0.01, H: 220 },
      twinGroup: "twin_white_poplin",
    });
    const whiteShirtTwinGrp = { ...whiteShirt, twinGroup: "twin_white_poplin" };
    const pool = [
      ...wardrobe.map((g) => (g.id === whiteShirt.id ? whiteShirtTwinGrp : g)),
      wishlistShirt,
      twinShirt,
    ];

    const dryCool = makeWeather({ tempC: 11, rain: false });
    const rainy = makeWeather({ tempC: 11, rain: true });

    const lookSlots: OutfitSlots = { baseTop: whiteShirtTwinGrp, blazer, trousers: greyTr, footwear: derby };
    const lookHash = computeOutfitHash(lookSlots);
    const look2Slots: OutfitSlots = { baseTop: blueShirt, blazer, trousers: chino, footwear: derby };
    const look2Hash = computeOutfitHash(look2Slots);
    const lookIronSlots: OutfitSlots = { baseTop: needsIronShirt, trousers: chino, footwear: derby };
    const lookIronHash = computeOutfitHash(lookIronSlots);
    const suedeSlots: OutfitSlots = { baseTop: blueShirt, trousers: chino, footwear: suede };
    const suedeHash = computeOutfitHash(suedeSlots);
    const wishSlots: OutfitSlots = { baseTop: wishlistShirt, trousers: greyTr, footwear: derby };
    const wishHash = computeOutfitHash(wishSlots);
    const twinSlots: OutfitSlots = { baseTop: twinShirt, blazer, trousers: greyTr, footwear: derby };
    const twinHash = computeOutfitHash(twinSlots);

    runWithTenant(alice, () => {
      saveConfig({
        features: { ...DEFAULT_CONFIG.features, liveLookbookGeneration: false, wishlistPreview: false },
      });

      const lbPrimary: LookbookEntry = {
        id: `live_${lookHash}`,
        signatureHash: lookHash,
        semanticKey: buildSemanticKey(lookSlots),
        filePath: `/api/media/lookbooks/live_${lookHash}.jpg`,
        title: "Blazer Look",
        garmentIds: [whiteShirt.id, blazer.id, greyTr.id, derby.id],
        createdAt: "2026-12-12T10:00:00.000Z",
      };
      const lbDupPhoto: LookbookEntry = {
        id: `live_${look2Hash}`,
        signatureHash: look2Hash,
        semanticKey: buildSemanticKey(look2Slots),
        filePath: `/api/media/lookbooks/live_${lookHash}.jpg`, // deliberate duplicate image path
        title: "Duplicate Photo Look",
        garmentIds: [blueShirt.id, blazer.id, chino.id, derby.id],
        createdAt: "2026-12-11T10:00:00.000Z",
      };
      const lbIron: LookbookEntry = {
        id: `live_${lookIronHash}`,
        signatureHash: lookIronHash,
        semanticKey: buildSemanticKey(lookIronSlots),
        filePath: `/api/media/lookbooks/live_${lookIronHash}.jpg`,
        title: "Linen Office Look",
        garmentIds: [needsIronShirt.id, chino.id, derby.id],
        createdAt: "2026-12-11T09:00:00.000Z",
      };
      const lbSuede: LookbookEntry = {
        id: `live_${suedeHash}`,
        signatureHash: suedeHash,
        semanticKey: buildSemanticKey(suedeSlots),
        filePath: `/api/media/lookbooks/live_${suedeHash}.jpg`,
        title: "Suede Loafer Look",
        garmentIds: [blueShirt.id, chino.id, suede.id],
        createdAt: "2026-12-11T08:00:00.000Z",
      };
      const lbWish: LookbookEntry = {
        id: `live_${wishHash}`,
        signatureHash: wishHash,
        semanticKey: buildSemanticKey(wishSlots),
        filePath: `/api/media/lookbooks/live_${wishHash}.jpg`,
        title: "Wishlist Look",
        garmentIds: [wishlistShirt.id, greyTr.id, derby.id],
        createdAt: "2026-12-11T07:00:00.000Z",
      };
      const lbDeleted: LookbookEntry = {
        id: "live_deleted_piece",
        signatureHash: "deadc0de123456",
        semanticKey: "sem_deleted",
        filePath: "/api/media/lookbooks/live_deleted.jpg",
        title: "Deleted Piece Look",
        garmentIds: ["nonexistent_shirt", greyTr.id, derby.id],
        createdAt: "2026-12-11T06:00:00.000Z",
      };
      saveLookbookEntry(lbPrimary);

      const lbs = [lbPrimary, lbDupPhoto, lbIron, lbSuede, lbWish, lbDeleted];
      const emptyFilter = { hashes: new Set<string>(), twinKeys: new Set<string>() };
      const top1 = generateRankedOutfits(pool, "office_smart", dryCool, new Map(), lbs, {
        limit: 1,
        archivedFilter: emptyFilter,
      });
      assert.equal(top1.length, 1);

      // 1. in_board
      const inBoard = resolveFocusedOutfit(
        top1[0].signatureHash,
        top1,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter,
        { limit: 1 }
      );
      assert.equal(inBoard.status, "in_board");

      // 2. outside_top_limit (lookbook-backed beyond limit=1)
      const overflowLb = resolveFocusedOutfit(
        lookIronHash,
        top1,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter,
        { limit: 1 }
      );
      assert.equal(overflowLb.status, "outside_top_limit");
      assert.equal(overflowLb.outfit?.signatureHash, lookIronHash);
      assert.ok((overflowLb.totalScoredRank ?? 0) >= 2);

      // 3. outside_top_limit (un-baked combinatorial)
      const combAll = generateRankedOutfits(pool, "office_smart", dryCool, new Map(), [], {
        limit: 10,
      });
      const unbakedTarget = combAll.find((c) => c.signatureHash !== top1[0].signatureHash && !lbs.some((l) => l.signatureHash === c.signatureHash))!;
      const overflowComb = resolveFocusedOutfit(
        unbakedTarget.signatureHash,
        top1,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter,
        { limit: 1 }
      );
      assert.equal(overflowComb.status, "outside_top_limit");
      assert.equal(overflowComb.outfit?.signatureHash, unbakedTarget.signatureHash);

      // 4. diversity_skipped (shared lookbook filePath)
      const top10 = generateRankedOutfits(pool, "office_smart", dryCool, new Map(), lbs, {
        limit: 10,
        archivedFilter: emptyFilter,
      });
      assert.equal(top10.some((o) => o.signatureHash === look2Hash), false);
      const divSkipped = resolveFocusedOutfit(
        look2Hash,
        top10,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter,
        { limit: 10 }
      );
      assert.equal(divSkipped.status, "diversity_skipped");
      assert.equal(divSkipped.outfit?.signatureHash, look2Hash);

      // 5. archived (exact and twin match)
      const archivedExact = resolveFocusedOutfit(
        lookHash,
        [],
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [
          {
            signatureHash: lookHash,
            twinSignature: "",
            semanticKey: "sem",
            title: "Archived Blazer",
            dayMode: "office_smart",
            garmentIds: lbPrimary.garmentIds,
            lookbookImage: lbPrimary.filePath,
            reason: "Too warm",
            archivedAt: "2026-12-15T00:00:00.000Z",
          },
        ],
        { hashes: new Set([lookHash]), twinKeys: new Set() }
      );
      assert.equal(archivedExact.status, "archived");
      assert.match(archivedExact.reason || "", /Too warm/);

      const archivedTwin = resolveFocusedOutfit(
        twinHash,
        [],
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        {
          hashes: new Set([lookHash]),
          twinKeys: new Set(["m_blazer_navy+m_shoe_derby+m_trousers_grey+twin_white_poplin"]),
        }
      );
      assert.equal(archivedTwin.status, "archived");

      // 6. in_laundry (in_hamper + needs_ironing in zero_iron_rush)
      const hamperPool = pool.map((g) =>
        g.id === whiteShirt.id ? { ...g, laundryState: "in_hamper" as const } : g
      );
      const laundryRes = resolveFocusedOutfit(
        lookHash,
        [],
        hamperPool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(laundryRes.status, "in_laundry");
      assert.equal(laundryRes.blockingGarments?.[0]?.id, whiteShirt.id);

      const ironLaundryPool = pool.map((g) =>
        g.id === needsIronShirt.id ? { ...g, laundryState: "needs_ironing" as const } : g
      );
      const zeroIronLaundry = resolveFocusedOutfit(
        lookIronHash,
        [],
        ironLaundryPool,
        "zero_iron_rush",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(zeroIronLaundry.status, "in_laundry");

      // 7. inactive_scope (wishlist)
      const scopeRes = resolveFocusedOutfit(
        wishHash,
        [],
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(scopeRes.status, "inactive_scope");
      assert.equal(scopeRes.blockingGarments?.[0]?.id, wishlistShirt.id);

      // 8. pin_mismatch (lookbook-backed and un-baked)
      const pinRes = resolveFocusedOutfit(
        lookIronHash,
        [],
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter,
        { lockedIds: [blazer.id] }
      );
      assert.equal(pinRes.status, "pin_mismatch");

      const unbakedPinRes = resolveFocusedOutfit(
        unbakedTarget.signatureHash,
        [],
        pool,
        "office_smart",
        dryCool,
        new Map(),
        [],
        [],
        emptyFilter,
        { lockedIds: ["m_overcoat_charcoal"] }
      );
      assert.equal(unbakedPinRes.status, "pin_mismatch");

      // 9. mode_or_weather_veto (needs_iron in zero_iron_rush -> suggests office_smart; suede in rain -> no suggestedMode)
      const ironModeVeto = resolveFocusedOutfit(
        lookIronHash,
        [],
        pool,
        "zero_iron_rush",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(ironModeVeto.status, "mode_or_weather_veto");
      assert.equal(ironModeVeto.suggestedMode, "office_smart");

      const suedeRainVeto = resolveFocusedOutfit(
        suedeHash,
        [],
        pool,
        "office_smart",
        rainy,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(suedeRainVeto.status, "mode_or_weather_veto");
      assert.equal(suedeRainVeto.suggestedMode, undefined);

      // 10. not_found (unknown hash and deleted garment ID)
      const unknown = resolveFocusedOutfit(
        "000000deadbeef",
        top1,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(unknown.status, "not_found");

      const deletedPiece = resolveFocusedOutfit(
        "deadc0de123456",
        top1,
        pool,
        "office_smart",
        dryCool,
        new Map(),
        lbs,
        [],
        emptyFilter
      );
      assert.equal(deletedPiece.status, "not_found");
    });
  });

  it("loads config once per ranked solve instead of re-statting config for every candidate", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const wardrobe = makeMenswearWardrobe();
    const weather = makeWeather({ tempC: 11, rain: false });

    runWithTenant(alice, () => {
      const mutableConfig = configModule as unknown as {
        loadConfig: (...args: Parameters<typeof configModule.loadConfig>) => ReturnType<typeof configModule.loadConfig>;
      };
      const original = mutableConfig.loadConfig;
      let calls = 0;
      mutableConfig.loadConfig = (...args) => {
        calls += 1;
        return original(...args);
      };
      try {
        const ranked = generateRankedOutfits(wardrobe, "office_smart", weather, new Map(), [], {
          limit: 6,
        });
        assert.ok(ranked.length > 0);
        // The solve loads config once, plus one filter call; the old per-candidate call path
        // would be thousands of filesystem stats.
        assert.ok(calls < 20, `expected a constant number of config loads, got ${calls}`);
      } finally {
        mutableConfig.loadConfig = original;
      }
    });
  });
});

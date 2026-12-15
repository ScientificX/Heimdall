#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");

function makeWeather(tempC = 11, rain = false) {
  return {
    date: "2026-12-14",
    dayName: "Mon",
    morningCommute: {
      label: "Morning",
      tempC,
      feelsLikeC: tempC - 1,
      rainProbPct: rain ? 75 : 10,
      rainMm: rain ? 1.6 : 0,
      windKmh: 16,
      summary: `${tempC}°C`,
    },
    officeIndoor: {
      label: "Indoor",
      tempC: 21,
      feelsLikeC: 21,
      rainProbPct: 0,
      rainMm: 0,
      windKmh: 0,
      summary: "21°C",
    },
    eveningReturn: {
      label: "Evening",
      tempC: tempC - 1,
      feelsLikeC: tempC - 2,
      rainProbPct: rain ? 70 : 10,
      rainMm: rain ? 1.2 : 0,
      windKmh: 16,
      summary: `${tempC - 1}°C`,
    },
    commuteRainRisk: rain,
    effectiveTempC: tempC,
  };
}

function g(partial) {
  return {
    brand: "Atelier",
    dominantHex: "#333842",
    oklch: { L: 0.35, C: 0.03, H: 250 },
    undertone: "neutral",
    value: "mid",
    swatches: [],
    pattern: "solid",
    fabric: "wool_crepe",
    fitSilhouette: "regular_tailored",
    sleeveType: "long",
    collarType: "na",
    careLevel: "low_crease",
    careTrack: partial.category || "shirt",
    formality: 3,
    warmth: 3,
    rainSafe: true,
    suede: false,
    officeFriendly: true,
    status: "owned",
    laundryState: "clean_ready",
    wearsSinceWash: 0,
    maxWearsOverride: null,
    totalWears: 0,
    costEur: 140,
    lastWornAt: null,
    stateChangedAt: null,
    readyAt: null,
    cardImage: "/placeholders/white_dress_shirt.webp",
    cutoutImage: "/placeholders/white_dress_shirt.webp",
    segmented: true,
    notes: "",
    ...partial,
  };
}

function buildWomenswearCloset() {
  return [
    g({
      id: "w_dress_navy_midi",
      name: "Navy Tailored Wool Midi Sheath Dress",
      category: "dress_jumpsuit",
      subcategory: "midi_dress",
      primaryColor: "deep navy",
      colorFamily: "navy",
      oklch: { L: 0.25, C: 0.04, H: 258 },
      formality: 4,
      warmth: 3,
    }),
    g({
      id: "w_dress_emerald_slip",
      name: "Emerald Silk Bias Midi Slip Dress",
      category: "dress_jumpsuit",
      subcategory: "slip_dress",
      primaryColor: "emerald silk",
      colorFamily: "green",
      fabric: "silk_satin",
      sleeveType: "sleeveless",
      oklch: { L: 0.36, C: 0.07, H: 158 },
      formality: 4,
      warmth: 2,
    }),
    g({
      id: "w_dress_summer_linen",
      name: "White Sleeveless Linen Sundress",
      category: "dress_jumpsuit",
      subcategory: "mini_dress",
      primaryColor: "crisp white linen",
      colorFamily: "white",
      fabric: "linen",
      sleeveType: "sleeveless",
      oklch: { L: 0.94, C: 0.008, H: 90 },
      formality: 2,
      warmth: 1,
      officeFriendly: false,
    }),
    g({
      id: "w_skirt_ecru_pleated",
      name: "Ecru Pleated Wool Midi Skirt",
      category: "skirt",
      subcategory: "pleated_skirt",
      primaryColor: "warm ecru",
      colorFamily: "cream_stone",
      fabric: "wool_flannel",
      oklch: { L: 0.82, C: 0.025, H: 80 },
      formality: 4,
      warmth: 3,
    }),
    g({
      id: "w_skirt_black_satin",
      name: "Black Silk-Satin Midi Skirt",
      category: "skirt",
      subcategory: "midi_skirt",
      primaryColor: "jet black satin",
      colorFamily: "black",
      fabric: "silk_satin",
      oklch: { L: 0.16, C: 0.01, H: 260 },
      formality: 4,
      warmth: 2,
    }),
    g({
      id: "w_top_ecru_silk_blouse",
      name: "Ecru Silk Crepe Blouse",
      category: "shirt",
      subcategory: "silk_blouse",
      primaryColor: "warm ecru silk",
      colorFamily: "cream_stone",
      fabric: "silk_crepe",
      oklch: { L: 0.83, C: 0.024, H: 81 },
      formality: 4,
      warmth: 2,
    }),
    g({
      id: "w_top_ivory_cami",
      name: "Ivory Silk Sleeveless Camisole Shell",
      category: "shirt",
      subcategory: "camisole_shell",
      primaryColor: "ivory white",
      colorFamily: "white",
      fabric: "silk_satin",
      sleeveType: "sleeveless",
      oklch: { L: 0.93, C: 0.01, H: 85 },
      formality: 4,
      warmth: 1,
    }),
    g({
      id: "w_top_weekend_tee",
      name: "Soft Grey Organic Cotton Tee",
      category: "polo_tee",
      subcategory: "t_shirt",
      primaryColor: "heather grey",
      colorFamily: "grey",
      fabric: "cotton_jersey",
      sleeveType: "short",
      oklch: { L: 0.62, C: 0.012, H: 250 },
      formality: 2,
      warmth: 2,
      officeFriendly: false,
    }),
    g({
      id: "w_knit_camel_cardigan",
      name: "Camel Fine-Merino Cardigan",
      category: "knitwear",
      subcategory: "cardigan",
      primaryColor: "warm camel",
      colorFamily: "tan_camel",
      fabric: "merino_wool",
      oklch: { L: 0.62, C: 0.068, H: 68 },
      formality: 3,
      warmth: 3,
    }),
    g({
      id: "w_blazer_black",
      name: "Black Single-Breasted Tailored Blazer",
      category: "blazer_suit",
      subcategory: "single_breasted_blazer",
      primaryColor: "jet black",
      colorFamily: "black",
      fabric: "wool_gabardine",
      oklch: { L: 0.17, C: 0.01, H: 260 },
      formality: 4,
      warmth: 3,
    }),
    g({
      id: "w_coat_camel_trench",
      name: "Camel Double-Breasted Rain Trench",
      category: "outerwear",
      subcategory: "overcoat",
      primaryColor: "camel tan",
      colorFamily: "tan_camel",
      fabric: "cotton_gabardine",
      oklch: { L: 0.60, C: 0.065, H: 70 },
      formality: 4,
      warmth: 4,
      rainSafe: true,
    }),
    g({
      id: "w_tr_black_wide",
      name: "Black High-Waist Wide-Leg Wool Trousers",
      category: "trousers",
      subcategory: "tailored_trousers",
      primaryColor: "jet black wool",
      colorFamily: "black",
      fabric: "wool_flannel",
      fitSilhouette: "boot_friendly_straight_wide",
      oklch: { L: 0.17, C: 0.01, H: 260 },
      formality: 4,
      warmth: 3,
    }),
    g({
      id: "w_tr_indigo_jeans",
      name: "Mid-Blue Straight Vintage Denim Jeans",
      category: "trousers",
      subcategory: "jeans",
      primaryColor: "mid indigo blue",
      colorFamily: "mid_blue",
      fabric: "denim",
      fitSilhouette: "boot_friendly_straight_wide",
      oklch: { L: 0.45, C: 0.075, H: 252 },
      formality: 2,
      warmth: 3,
      officeFriendly: false,
    }),
    g({
      id: "w_shoe_black_ankle_boot",
      name: "Black Calfskin Pointed Ankle Boots",
      category: "footwear",
      subcategory: "ankle_boots",
      primaryColor: "black leather",
      colorFamily: "black",
      fabric: "calfskin_leather",
      fitSilhouette: "na",
      oklch: { L: 0.15, C: 0.01, H: 260 },
      formality: 4,
      warmth: 3,
      rainSafe: true,
    }),
    g({
      id: "w_shoe_tan_suede_slingback",
      name: "Tan Suede Pointed Slingbacks",
      category: "footwear",
      subcategory: "slingbacks",
      primaryColor: "warm tan suede",
      colorFamily: "tan_camel",
      fabric: "suede",
      fitSilhouette: "na",
      oklch: { L: 0.58, C: 0.07, H: 66 },
      formality: 4,
      warmth: 2,
      rainSafe: false,
      suede: true,
    }),
    g({
      id: "w_shoe_white_sneaker",
      name: "Clean White Leather Court Sneakers",
      category: "footwear",
      subcategory: "sneakers",
      primaryColor: "white leather",
      colorFamily: "white",
      fabric: "calfskin_leather",
      fitSilhouette: "na",
      oklch: { L: 0.94, C: 0.005, H: 250 },
      formality: 2,
      warmth: 2,
      rainSafe: true,
    }),
  ];
}

function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-stylepacks-"));
  const compileOut = path.join(tmpRoot, "dist");
  const fakeDataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(compileOut, { recursive: true });
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRoot, "node_modules"), "dir");

  let dbMod = null;
  try {
    execFileSync(
      TSC_BIN,
      [
        "--module",
        "commonjs",
        "--moduleResolution",
        "node",
        "--target",
        "ES2022",
        "--lib",
        "dom,dom.iterable,esnext",
        "--esModuleInterop",
        "--skipLibCheck",
        "--resolveJsonModule",
        "--strict",
        "--outDir",
        compileOut,
        path.join(REPO_ROOT, "src/lib/engine.ts"),
        path.join(REPO_ROOT, "src/lib/style-packs.ts"),
        path.join(REPO_ROOT, "src/lib/triptych-baker.ts"),
        path.join(REPO_ROOT, "src/lib/db.ts"),
        path.join(REPO_ROOT, "src/lib/config.ts"),
        path.join(REPO_ROOT, "src/lib/tenant-context.ts"),
      ],
      { cwd: REPO_ROOT, stdio: "pipe" }
    );

    process.env.HEIMDALL_DATA_DIR = fakeDataDir;
    const req = createRequire(import.meta.url);
    const libDir = fs.existsSync(path.join(compileOut, "src/lib/engine.js"))
      ? path.join(compileOut, "src/lib")
      : compileOut;
    const configMod = req(path.join(libDir, "config.js"));
    dbMod = req(path.join(libDir, "db.js"));
    const engineMod = req(path.join(libDir, "engine.js"));
    const triptychMod = req(path.join(libDir, "triptych-baker.js"));
    const tenantCtxMod = req(path.join(libDir, "tenant-context.js"));

    tenantCtxMod.runWithTenant(
      {
        id: "test_clara",
        slug: "clara",
        displayName: "Clara",
        role: "member",
        dailyRenderQuota: 5,
        status: "active",
      },
      () => {
        // 1. Test WOMENSWEAR Style Pack
        configMod.saveConfig({
      userProfile: {
        displayName: "Clara",
        stylePack: "womenswear",
        subjectDescription: "the reference woman",
        appearanceNotes: "tailored proportions",
        buildSummary: "~168 cm build",
        backdropSetting: "Parisian Haussmann street-style",
        referencePhotoPath: "",
      },
    });

    const closet = buildWomenswearCloset();
    dbMod.insertGarmentsBatch(closet);

    const sharpLooks = engineMod.generateRankedOutfits(
      dbMod.getAllGarments(),
      "sharp_tailoring",
      makeWeather(11, false),
      new Map(),
      [],
      { limit: 30 }
    );
    assert.ok(sharpLooks.length >= 6, "Womenswear sharp_tailoring should generate >= 6 ranked looks");
    assert.ok(
      sharpLooks.some((o) => o.slots.baseTop.category === "dress_jumpsuit" && o.slots.trousers === null),
      "Womenswear sharp_tailoring must include 1-piece dress_jumpsuit looks with trousers === null"
    );
    assert.ok(
      sharpLooks.some(
        (o) =>
          o.slots.baseTop.category === "dress_jumpsuit" &&
          !o.slots.blazer &&
          o.slots.baseTop.formality >= 4
      ),
      "Formal standalone/coat-layered tailored dress must pass sharp_tailoring without mandatory menswear blazer"
    );
    assert.ok(
      sharpLooks.some((o) => o.slots.trousers?.category === "skirt"),
      "Skirts must slot into bottoms and score in sharp_tailoring"
    );
    console.log("[PASS] Womenswear 1-piece dress_jumpsuit (nullable bottom) & 2-piece skirt combinatorics");

    // 2. Editorial Monochrome Column Bonus + Texture Contrast (Ecru silk blouse + Ecru wool pleated skirt)
    const byId = new Map(dbMod.getAllGarments().map((x) => [x.id, x]));
    const monoCandidate = engineMod.scoreOutfitCandidate(
      {
        baseTop: byId.get("w_top_ecru_silk_blouse"),
        midLayer: null,
        blazer: null,
        outerwear: null,
        trousers: byId.get("w_skirt_ecru_pleated"),
        footwear: byId.get("w_shoe_tan_suede_slingback"),
      },
      "office_smart",
      makeWeather(14, false),
      new Map(),
      []
    );
    assert.ok(monoCandidate, "Womenswear monochrome column must NOT be vetoed");
    assert.ok(
      monoCandidate.whyItWorks.some((w) => /monochrome/i.test(w)),
      "Monochrome column texture-contrast bonus must record editorial rationale"
    );

    // Sleeveless silk shell under single_breasted_blazer
    const sleevelessLayered = engineMod.scoreOutfitCandidate(
      {
        baseTop: byId.get("w_top_ivory_cami"),
        midLayer: null,
        blazer: byId.get("w_blazer_black"),
        outerwear: null,
        trousers: byId.get("w_tr_black_wide"),
        footwear: byId.get("w_shoe_black_ankle_boot"),
      },
      "sharp_tailoring",
      makeWeather(12, false),
      new Map(),
      []
    );
    assert.ok(sleevelessLayered && sleevelessLayered.totalScore >= 85, "Sleeveless silk shell under blazer must score >= 85");
    console.log("[PASS] Editorial monochrome column bonus & sleeveless under-blazer physics");

    // 3. Warm-weather unlayered summer dress gate & rain-suede veto
    const summerCold = engineMod.scoreOutfitCandidate(
      {
        baseTop: byId.get("w_dress_summer_linen"),
        midLayer: null,
        blazer: null,
        outerwear: null,
        trousers: null,
        footwear: byId.get("w_shoe_white_sneaker"),
      },
      "casual_weekend",
      makeWeather(9, false),
      new Map(),
      []
    );
    assert.equal(summerCold, null, "Unlayered warmth=1 summer sundress must be gated out at 9°C");

    const summerWarm = engineMod.scoreOutfitCandidate(
      {
        baseTop: byId.get("w_dress_summer_linen"),
        midLayer: null,
        blazer: null,
        outerwear: null,
        trousers: null,
        footwear: byId.get("w_shoe_white_sneaker"),
      },
      "casual_weekend",
      makeWeather(21, false),
      new Map(),
      []
    );
    assert.ok(summerWarm && summerWarm.totalScore >= 75, "Unlayered summer sundress must unlock at 21°C");

    const rainyOffice = engineMod.generateRankedOutfits(
      dbMod.getAllGarments(),
      "office_smart",
      makeWeather(10, true),
      new Map(),
      [],
      { limit: 30 }
    );
    assert.ok(
      rainyOffice.every((o) => !o.slots.footwear.suede),
      "Rainy commute must veto suede slingbacks across all womenswear picks"
    );
    console.log("[PASS] Warm-weather 1-piece thermal floor & rainy suede footwear shield");

    // 4. Trip Capsule anti-repeat on dresses + Womenswear Bridge Archetypes + MMU 4-lane Calibration Seeding
    const trip = engineMod.packTripCapsule(
      dbMod.getAllGarments(),
      [
        { dayLabel: "Day 1", mode: "sharp_tailoring", tempC: 12, rainRisk: false },
        { dayLabel: "Day 2", mode: "office_smart", tempC: 12, rainRisk: true },
        { dayLabel: "Day 3", mode: "evening_drinks", tempC: 10, rainRisk: false },
        { dayLabel: "Day 4", mode: "casual_weekend", tempC: 15, rainRisk: false },
      ],
      new Map(),
      []
    );
    assert.equal(trip.dailyOutfits.length, 4);
    const wornDressIds = trip.dailyOutfits
      .filter((d) => d.outfit.slots.baseTop.category === "dress_jumpsuit")
      .map((d) => d.outfit.slots.baseTop.id);
    assert.equal(
      wornDressIds.length,
      new Set(wornDressIds).size,
      "Trip capsule must never re-wear the same unwashed dress across days"
    );

    const analytics = engineMod.analyzeClosetUtilizationAndOrphans(
      dbMod.getAllGarments(),
      makeWeather(11, false),
      new Map(),
      []
    );
    const presetKeys = analytics.gapOpportunities.map((g) => g.presetKey).sort();
    assert.deepEqual(presetKeys, [
      "black_satin_midi_skirt",
      "camel_structured_blazer",
      "ecru_wide_wool_trousers",
    ]);

    const preview = triptychMod.buildStarterTriptychPreview(3);
    assert.equal(preview.tripletCount, 3);
    assert.equal(preview.outfitCount, 9);
    assert.equal(
      preview.lanesReadyAfter.length,
      4,
      `MMU selector should seed all 4 Taste Calibration lanes in 3 triplets (got ${preview.lanesReadyAfter.join(",")})`
    );
    console.log("[PASS] Trip capsule dress anti-repeat, womenswear bridge presets & 4/4 calibration lane seeding");

    // 5. Switch to UNISEX Style Pack -> verify unisex bridge presets & tonal column scoring
    configMod.saveConfig({
      userProfile: {
        ...configMod.loadConfig().userProfile,
        stylePack: "unisex",
      },
    });
    const unisexAnalytics = engineMod.analyzeClosetUtilizationAndOrphans(
      dbMod.getAllGarments(),
      makeWeather(11, false),
      new Map(),
      []
    );
    assert.deepEqual(
      unisexAnalytics.gapOpportunities.map((g) => g.presetKey).sort(),
      [
        "black_lug_chelsea_boots",
        "charcoal_pleated_trousers",
        "ecru_heavy_overshirt",
      ]
    );
        console.log("[PASS] Unisex style-pack bridge archetypes & architectural scoring");
        console.log("ALL STYLE-PACK VERIFICATION CHECKS PASSED.");
      }
    );
  } finally {
    try {
      dbMod?.closeAllTenantDbs?.();
    } catch {
      // ignore
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();

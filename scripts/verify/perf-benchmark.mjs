#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { compileTs, REPO_ROOT } from "./lib/compile-ts.mjs";

const args = process.argv.slice(2);
let capturePath = null;
let comparePath = null;
let checkTargets = false;
let useWarmup = true;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--capture" && args[i + 1]) {
    capturePath = path.resolve(args[++i]);
  } else if (args[i] === "--compare" && args[i + 1]) {
    comparePath = path.resolve(args[++i]);
  } else if (args[i] === "--check-targets") {
    checkTargets = true;
  } else if (args[i] === "--no-warmup") {
    useWarmup = false;
  } else if (args[i] === "-h" || args[i] === "--help") {
    console.log(
      "Usage: node scripts/verify/perf-benchmark.mjs [--capture <out.json> | --compare <baseline.json>] [--check-targets] [--no-warmup]"
    );
    process.exit(0);
  }
}

const TARGET_MS = {
  "mode:office_smart": 45,
  "mode:zero_iron_rush": 45,
  "mode:sharp_tailoring": 45,
  "mode:casual_weekend": 45,
  "mode:evening_drinks": 45,
  solveFiveDayWeek: 150,
  analyzeClosetUtilizationAndOrphans: 450,
};

if (capturePath && comparePath) {
  console.error("Error: Specify at most one of --capture <out.json> or --compare <baseline.json>");
  process.exit(2);
}

const FIXED_NOW_MS = Date.parse("2026-12-20T09:00:00.000Z");
const DAY_MODES = [
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function makeWeather({ date, dayName, tempC, rain, eveningTempC, eveningRain }) {
  const eveTemp = eveningTempC ?? tempC - 1;
  const eveRain = eveningRain ?? rain;
  return {
    date,
    dayName,
    morningCommute: {
      label: "Morning",
      tempC,
      feelsLikeC: tempC - 1,
      rainProbPct: rain ? 70 : 10,
      rainMm: rain ? 1.5 : 0,
      windKmh: rain ? 22 : 12,
      summary: `${tempC}°C${rain ? " Rain" : ""}`,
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
      tempC: eveTemp,
      feelsLikeC: eveTemp - 1,
      rainProbPct: eveRain ? 65 : 10,
      rainMm: eveRain ? 1.0 : 0,
      windKmh: eveRain ? 20 : 10,
      summary: `${eveTemp}°C${eveRain ? " Rain" : ""}`,
    },
    commuteRainRisk: rain || eveRain,
    effectiveTempC: tempC,
  };
}

const OKLCH_BY_FAMILY = {
  white: { L: 0.94, C: 0.01, H: 220, hex: "#f1f3f5" },
  cream_stone: { L: 0.80, C: 0.03, H: 82, hex: "#d8ceb8" },
  grey: { L: 0.54, C: 0.01, H: 250, hex: "#767a82" },
  charcoal: { L: 0.30, C: 0.01, H: 245, hex: "#383b42" },
  black: { L: 0.16, C: 0.005, H: 240, hex: "#17181b" },
  navy: { L: 0.25, C: 0.045, H: 255, hex: "#1c2841" },
  mid_blue: { L: 0.48, C: 0.08, H: 250, hex: "#366199" },
  light_blue: { L: 0.78, C: 0.05, H: 235, hex: "#9fc4e8" },
  burgundy_plum: { L: 0.34, C: 0.085, H: 12, hex: "#5a2433" },
  green: { L: 0.36, C: 0.075, H: 150, hex: "#214d36" },
  olive: { L: 0.46, C: 0.055, H: 118, hex: "#565d37" },
  brown: { L: 0.32, C: 0.055, H: 55, hex: "#4a3222" },
  tan_camel: { L: 0.64, C: 0.075, H: 72, hex: "#b08a5b" },
  pink: { L: 0.72, C: 0.095, H: 350, hex: "#e09cb2" },
  rust_terracotta: { L: 0.52, C: 0.11, H: 38, hex: "#a85234" },
  multi: { L: 0.52, C: 0.015, H: 240, hex: "#707276" },
};

function makeGarment(base) {
  const fam = base.colorFamily || "white";
  const c = OKLCH_BY_FAMILY[fam] || OKLCH_BY_FAMILY.white;
  const category = base.category;
  return {
    id: base.id,
    name: base.name || `Bench ${base.id}`,
    brand: "Atelier",
    category,
    subcategory: base.subcategory,
    primaryColor: base.primaryColor || fam.replace(/_/g, " "),
    colorFamily: fam,
    dominantHex: c.hex,
    oklch: base.oklch || { L: c.L, C: c.C, H: c.H },
    undertone: base.undertone || "neutral",
    value: (base.oklch?.L ?? c.L) >= 0.7 ? "light" : (base.oklch?.L ?? c.L) <= 0.38 ? "dark" : "mid",
    swatches: [],
    pattern: base.pattern || "solid",
    fabric: base.fabric || "cotton_twill",
    fitSilhouette: base.fitSilhouette || "regular_tailored",
    sleeveType:
      base.sleeveType !== undefined
        ? base.sleeveType
        : category === "trousers" || category === "footwear" || category === "skirt"
          ? "na"
          : "long",
    collarType:
      base.collarType !== undefined ? base.collarType : category === "shirt" ? "point" : "na",
    careLevel: base.careLevel || "low_crease",
    careTrack: base.careTrack || category,
    formality: base.formality ?? 3,
    warmth: base.warmth ?? 2,
    rainSafe: base.rainSafe ?? true,
    suede: base.suede ?? false,
    officeFriendly: base.officeFriendly ?? true,
    status: base.status || "owned",
    laundryState: base.laundryState || "clean_ready",
    wearsSinceWash: base.wearsSinceWash ?? 0,
    maxWearsOverride: null,
    totalWears: base.totalWears ?? 0,
    costEur: base.costEur ?? 120,
    lastWornAt: base.lastWornAt ?? null,
    stateChangedAt: null,
    readyAt: null,
    cardImage: `/api/media/garments/cards/${base.id}.webp`,
    cutoutImage: `/api/media/garments/cutouts/${base.id}.webp`,
    segmented: true,
    notes: "",
    ...(base.twinGroup ? { twinGroup: base.twinGroup } : {}),
    ...(base.suitGroup ? { suitGroup: base.suitGroup } : {}),
  };
}

function daysAgoIso(days) {
  return new Date(FIXED_NOW_MS - days * 86_400_000).toISOString();
}

function seedWardrobe(rng) {
  const garments = [];
  const push = (spec) => garments.push(makeGarment(spec));

  // 22 Shirts (incl. short-sleeve, stripes, textured_weave, needs_iron, twinGroup, recent wears)
  const shirtColors = [
    "white", "white", "white", "light_blue", "light_blue", "mid_blue",
    "pink", "navy", "cream_stone", "olive", "green", "burgundy_plum",
    "charcoal", "black", "grey", "tan_camel", "rust_terracotta", "white",
    "light_blue", "pink", "mid_blue", "cream_stone",
  ];
  for (let i = 0; i < 22; i++) {
    const colorFamily = shirtColors[i];
    const isShort = i === 14 || i === 18;
    const isTwin = i === 0 || i === 1 || i === 17;
    const pattern =
      i === 4 || i === 19 ? "fine_stripe" : i === 6 ? "bold_stripe" : i === 8 || i === 12 ? "textured_weave" : "solid";
    const sub = i % 5 === 2 ? "oxford_shirt" : i % 7 === 3 ? "linen_shirt" : "dress_shirt";
    const lastWornAt = i === 0 ? daysAgoIso(1) : i === 2 ? daysAgoIso(3) : i === 5 ? daysAgoIso(7) : null;
    push({
      id: `g_sh_${String(i).padStart(2, "0")}`,
      name: `Shirt ${i} ${colorFamily}`,
      category: "shirt",
      subcategory: sub,
      colorFamily,
      oklch:
        i === 6
          ? { L: 0.72, C: 0.11, H: 350 }
          : i === 19
            ? { L: 0.78, C: 0.055, H: 350 }
            : undefined,
      pattern,
      fabric: sub === "oxford_shirt" ? "oxford_cotton" : sub === "linen_shirt" ? "linen" : "cotton_poplin",
      sleeveType: isShort ? "short" : "long",
      collarType: i % 3 === 0 ? "button_down" : "point",
      careLevel: i === 3 || i === 10 || i === 15 ? "needs_iron" : i % 2 === 0 ? "non_iron" : "low_crease",
      formality: sub === "linen_shirt" ? 3 : isShort ? 2 : 4,
      warmth: 1,
      officeFriendly: i !== 18,
      totalWears: i % 4 === 0 ? 4 + i : 0,
      costEur: 75 + (i % 5) * 15,
      lastWornAt,
      ...(isTwin ? { twinGroup: "twin_white_dress" } : {}),
    });
  }

  // 18 Polo / Tees (incl. pique_polo, knit_polo, t_shirt, graphic_tee)
  const teeColors = [
    "white", "black", "navy", "grey", "cream_stone", "olive",
    "burgundy_plum", "green", "mid_blue", "light_blue", "tan_camel", "brown",
    "pink", "charcoal", "rust_terracotta", "white", "black", "navy",
  ];
  for (let i = 0; i < 18; i++) {
    const sub = i < 6 ? "pique_polo" : i < 10 ? "knit_polo" : i < 15 ? "t_shirt" : "graphic_tee";
    const cat = sub === "knit_polo" ? "knitwear" : "polo_tee";
    push({
      id: `g_pt_${String(i).padStart(2, "0")}`,
      name: `Top ${i} ${sub}`,
      category: cat,
      subcategory: sub,
      colorFamily: teeColors[i],
      pattern: sub === "graphic_tee" ? "graphic_print" : i === 7 ? "textured_weave" : "solid",
      fabric: sub === "knit_polo" ? "merino_wool" : "cotton_pique",
      sleeveType: sub === "knit_polo" && i % 2 === 0 ? "long" : "short",
      formality: sub === "knit_polo" ? 3 : sub === "pique_polo" ? 2 : 1,
      warmth: sub === "knit_polo" ? 2 : 1,
      officeFriendly: sub === "knit_polo" || (sub === "pique_polo" && i < 4),
      totalWears: i % 3 === 0 ? 3 + i : 0,
      costEur: 45 + (i % 4) * 20,
      lastWornAt: i === 1 ? daysAgoIso(1.5) : i === 4 ? daysAgoIso(2.5) : null,
    });
  }

  // 20 Knitwear & Waistcoats (incl. hoodie_sweatshirt, patchwork, warmth 2..5)
  const knitColors = [
    "navy", "charcoal", "grey", "cream_stone", "tan_camel", "brown",
    "olive", "green", "burgundy_plum", "black", "mid_blue", "rust_terracotta",
    "navy", "grey", "charcoal", "brown", "tan_camel", "cream_stone", "navy", "charcoal",
  ];
  for (let i = 0; i < 20; i++) {
    const isWaistcoat = i >= 18;
    const isHoodie = i === 15 || i === 16;
    const isPatchwork = i === 17;
    push({
      id: `g_kn_${String(i).padStart(2, "0")}`,
      name: `Knit ${i} ${isWaistcoat ? "waistcoat" : isHoodie ? "hoodie" : "sweater"}`,
      category: isWaistcoat ? "blazer_suit" : "knitwear",
      subcategory: isWaistcoat
        ? "waistcoat"
        : isHoodie
          ? "hoodie_sweatshirt"
          : i % 3 === 0
            ? "quarter_zip"
            : i % 3 === 1
              ? "merino_crewneck"
              : "cardigan",
      colorFamily: knitColors[i],
      pattern: isPatchwork ? "patchwork" : i % 4 === 2 ? "textured_weave" : "solid",
      fabric: isHoodie ? "fleece" : "merino_wool",
      formality: isWaistcoat ? 4 : isHoodie ? 1 : i % 3 === 0 ? 3 : 2,
      warmth: isWaistcoat ? 2 : 2 + (i % 4),
      officeFriendly: !isHoodie && !isPatchwork,
      totalWears: i % 5 === 0 ? 6 : 0,
      costEur: 110 + (i % 4) * 25,
      lastWornAt: i === 0 ? daysAgoIso(1.2) : i === 6 ? daysAgoIso(3.4) : null,
    });
  }

  // 14 Blazers (incl. burgundy micro_houndstooth, green, olive, multi medium_houndstooth, suitGroup)
  const blazerSpecs = [
    { colorFamily: "navy", pattern: "solid", suitGroup: "suit_navy" },
    { colorFamily: "charcoal", pattern: "solid", suitGroup: "suit_charcoal" },
    { colorFamily: "burgundy_plum", pattern: "micro_houndstooth" },
    { colorFamily: "green", pattern: "solid" },
    { colorFamily: "olive", pattern: "textured_weave" },
    { colorFamily: "multi", pattern: "medium_houndstooth" },
    { colorFamily: "brown", pattern: "textured_weave" },
    { colorFamily: "tan_camel", pattern: "solid" },
    { colorFamily: "grey", pattern: "micro_houndstooth" },
    { colorFamily: "navy", pattern: "textured_weave" },
    { colorFamily: "black", pattern: "solid" },
    { colorFamily: "mid_blue", pattern: "solid" },
    { colorFamily: "burgundy_plum", pattern: "solid" },
    { colorFamily: "cream_stone", pattern: "solid" },
  ];
  blazerSpecs.forEach((sp, i) => {
    push({
      id: `g_bl_${String(i).padStart(2, "0")}`,
      name: `Blazer ${i} ${sp.colorFamily}`,
      category: "blazer_suit",
      subcategory: "structured_blazer",
      colorFamily: sp.colorFamily,
      pattern: sp.pattern,
      fabric: i % 2 === 0 ? "wool_flannel" : "wool_twill",
      formality: 4,
      warmth: 3 + (i % 2),
      rainSafe: false,
      officeFriendly: true,
      totalWears: i % 3 === 0 ? 5 : 0,
      costEur: 280 + (i % 4) * 45,
      lastWornAt: i === 2 ? daysAgoIso(1.8) : null,
      ...(sp.suitGroup ? { suitGroup: sp.suitGroup } : {}),
    });
  });

  // 14 Outerwear & Overshirts (incl. overcoat, casual_jacket, overshirt, gilet, rainSafe/formality spread)
  const outerSpecs = [
    { sub: "overcoat", col: "charcoal", f: 5, w: 5, rain: true, fit: "regular_tailored", fab: "wool_flannel" },
    { sub: "overcoat", col: "navy", f: 5, w: 5, rain: true, fit: "regular_tailored", fab: "wool_flannel" },
    { sub: "overcoat", col: "tan_camel", f: 4, w: 4, rain: true, fit: "regular_tailored", fab: "wool_flannel" },
    { sub: "overcoat", col: "multi", pat: "medium_houndstooth", f: 4, w: 4, rain: true, fit: "regular_tailored", fab: "wool_flannel" },
    { sub: "casual_jacket", col: "black", f: 3, w: 3, rain: true, fit: "regular_tailored", fab: "cotton_twill" },
    { sub: "casual_jacket", col: "olive", f: 2, w: 3, rain: true, fit: "relaxed_casual", fab: "nylon_poly" },
    { sub: "casual_jacket", col: "navy", f: 2, w: 2, rain: true, fit: "regular_tailored", fab: "nylon_poly" },
    { sub: "casual_jacket", col: "grey", pat: "patchwork", f: 1, w: 3, rain: false, fit: "relaxed_casual", fab: "fleece" },
    { sub: "casual_jacket", col: "brown", f: 3, w: 4, rain: true, fit: "regular_tailored", fab: "suede" },
    { sub: "overshirt", col: "cream_stone", f: 3, w: 2, rain: false, fit: "regular_tailored", fab: "cotton_twill" },
    { sub: "overshirt", col: "green", f: 3, w: 2, rain: false, fit: "regular_tailored", fab: "cotton_twill" },
    { sub: "overshirt", col: "mid_blue", pat: "fine_stripe", f: 2, w: 2, rain: false, fit: "relaxed_casual", fab: "cotton_twill" },
    { sub: "gilet", col: "navy", f: 2, w: 3, rain: true, fit: "regular_tailored", fab: "nylon_poly" },
    { sub: "gilet", col: "charcoal", f: 3, w: 3, rain: true, fit: "regular_tailored", fab: "wool_flannel" },
  ];
  outerSpecs.forEach((sp, i) => {
    push({
      id: `g_ou_${String(i).padStart(2, "0")}`,
      name: `Outer ${i} ${sp.sub} ${sp.col}`,
      category: sp.sub === "overshirt" ? "shirt" : "outerwear",
      subcategory: sp.sub,
      colorFamily: sp.col,
      pattern: sp.pat || "solid",
      fabric: sp.fab,
      fitSilhouette: sp.fit,
      formality: sp.f,
      warmth: sp.w,
      rainSafe: sp.rain,
      suede: sp.fab === "suede",
      officeFriendly: sp.f >= 2,
      totalWears: i < 4 ? 7 : 0,
      costEur: 220 + (i % 5) * 40,
      lastWornAt: i === 0 ? daysAgoIso(2.8) : null,
    });
  });

  // 28 Trousers (incl. wool_flannel, chinos, tailored_trousers, jeans, cargo slim_tapered, joggers_shorts, pinstripe_chalk, suitGroup)
  const trSpecs = [
    { sub: "wool_flannel", col: "navy", f: 4, w: 4, fit: "boot_friendly_straight_wide", suit: "suit_navy" },
    { sub: "wool_flannel", col: "charcoal", f: 4, w: 4, fit: "boot_friendly_straight_wide", suit: "suit_charcoal" },
    { sub: "wool_flannel", col: "navy", f: 4, w: 4, fit: "regular_tailored" }, // mismatched suit test
    { sub: "wool_flannel", col: "grey", f: 4, w: 4, fit: "boot_friendly_straight_wide" },
    { sub: "wool_flannel", col: "brown", f: 4, w: 4, fit: "regular_tailored" },
    { sub: "wool_flannel", col: "charcoal", pat: "pinstripe_chalk", f: 4, w: 4, fit: "boot_friendly_straight_wide" },
    { sub: "wool_flannel", col: "olive", f: 4, w: 3, fit: "regular_tailored" },
    { sub: "wool_flannel", col: "cream_stone", f: 4, w: 3, fit: "boot_friendly_straight_wide" },
    { sub: "tailored_trousers", col: "black", f: 4, w: 3, fit: "regular_tailored" },
    { sub: "tailored_trousers", col: "tan_camel", f: 4, w: 3, fit: "boot_friendly_straight_wide" },
    { sub: "tailored_trousers", col: "burgundy_plum", f: 4, w: 3, fit: "regular_tailored" },
    { sub: "tailored_trousers", col: "green", f: 4, w: 3, fit: "regular_tailored" },
    { sub: "tailored_trousers", col: "mid_blue", pat: "fine_stripe", f: 4, w: 3, fit: "slim_tapered" },
    { sub: "chinos", col: "cream_stone", f: 3, w: 2, fit: "regular_tailored" },
    { sub: "chinos", col: "navy", f: 3, w: 2, fit: "slim_tapered" },
    { sub: "chinos", col: "olive", f: 3, w: 2, fit: "regular_tailored" },
    { sub: "chinos", col: "tan_camel", f: 3, w: 2, fit: "boot_friendly_straight_wide" },
    { sub: "chinos", col: "grey", f: 3, w: 2, fit: "regular_tailored" },
    { sub: "chinos", col: "brown", f: 3, w: 2, fit: "regular_tailored" },
    { sub: "chinos", col: "black", f: 3, w: 2, fit: "slim_tapered" },
    { sub: "jeans", col: "navy", f: 2, w: 3, fit: "regular_tailored", off: false },
    { sub: "jeans", col: "black", f: 2, w: 3, fit: "slim_tapered", off: false },
    { sub: "jeans", col: "charcoal", f: 2, w: 3, fit: "regular_tailored", off: false },
    { sub: "jeans", col: "mid_blue", pat: "graphic_print", f: 1, w: 3, fit: "relaxed_casual", off: false },
    { sub: "cargo_trousers", col: "olive", f: 2, w: 3, fit: "slim_tapered", off: false },
    { sub: "cargo_trousers", col: "charcoal", f: 2, w: 3, fit: "regular_tailored", off: false },
    { sub: "joggers_shorts", col: "cream_stone", f: 1, w: 1, fit: "relaxed_casual", off: false },
    { sub: "joggers_shorts", col: "navy", f: 1, w: 1, fit: "relaxed_casual", off: false },
  ];
  trSpecs.forEach((sp, i) => {
    push({
      id: `g_tr_${String(i).padStart(2, "0")}`,
      name: `Trousers ${i} ${sp.sub} ${sp.col}`,
      category: "trousers",
      subcategory: sp.sub,
      colorFamily: sp.col,
      pattern: sp.pat || (i % 5 === 0 ? "textured_weave" : "solid"),
      fabric: sp.sub === "wool_flannel" ? "wool_flannel" : sp.sub === "jeans" ? "denim" : "cotton_twill",
      fitSilhouette: sp.fit,
      formality: sp.f,
      warmth: sp.w,
      officeFriendly: sp.off !== false,
      totalWears: i % 3 === 0 ? 4 + (i % 6) : 0,
      costEur: 95 + (i % 6) * 20,
      lastWornAt: i === 1 ? daysAgoIso(1.1) : i === 5 ? daysAgoIso(3.5) : null,
      ...(sp.suit ? { suitGroup: sp.suit } : {}),
    });
  });

  // 7 Footwear (incl. chelsea_boots, leather_derby, loafers, sneakers, suede)
  const shoeSpecs = [
    { sub: "chelsea_boots", col: "black", f: 4, w: 3, rain: true, suede: false, fab: "leather" },
    { sub: "leather_derby", col: "black", f: 4, w: 2, rain: true, suede: false, fab: "leather" },
    { sub: "chelsea_boots", col: "brown", f: 4, w: 3, rain: false, suede: true, fab: "suede" },
    { sub: "loafers", col: "brown", f: 3, w: 1, rain: true, suede: false, fab: "leather" },
    { sub: "loafers", col: "tan_camel", f: 3, w: 1, rain: false, suede: true, fab: "suede" },
    { sub: "sneakers", col: "white", f: 1, w: 2, rain: true, suede: false, fab: "leather" },
    { sub: "sneakers", col: "grey", f: 1, w: 2, rain: false, suede: true, fab: "suede" },
  ];
  shoeSpecs.forEach((sp, i) => {
    push({
      id: `g_fw_${String(i).padStart(2, "0")}`,
      name: `Shoe ${i} ${sp.sub} ${sp.col}`,
      category: "footwear",
      subcategory: sp.sub,
      colorFamily: sp.col,
      fabric: sp.fab,
      formality: sp.f,
      warmth: sp.w,
      rainSafe: sp.rain,
      suede: sp.suede,
      officeFriendly: sp.f >= 2,
      totalWears: 10 + i * 2,
      costEur: 180 + i * 25,
      lastWornAt: i === 0 ? daysAgoIso(1.0) : null,
    });
  });

  // 10 extra items (incoming, wishlist, hamper, airing_rest, accessories) -> exact 133 garments
  push({ id: "g_ex_00", name: "Incoming Shirt", category: "shirt", subcategory: "dress_shirt", colorFamily: "white", status: "incoming", formality: 4, warmth: 1 });
  push({ id: "g_ex_01", name: "Incoming Knit", category: "knitwear", subcategory: "merino_crewneck", colorFamily: "olive", status: "incoming", formality: 3, warmth: 3 });
  push({ id: "g_ex_02", name: "Wishlist Blazer", category: "blazer_suit", subcategory: "structured_blazer", colorFamily: "brown", status: "wishlist", formality: 4, warmth: 3 });
  push({ id: "g_ex_03", name: "Wishlist Trousers", category: "trousers", subcategory: "wool_flannel", colorFamily: "grey", status: "wishlist", formality: 4, warmth: 4 });
  push({ id: "g_ex_04", name: "Hamper Shirt", category: "shirt", subcategory: "dress_shirt", colorFamily: "light_blue", laundryState: "in_hamper", formality: 4, warmth: 1 });
  push({ id: "g_ex_05", name: "Drying Knit", category: "knitwear", subcategory: "merino_crewneck", colorFamily: "navy", laundryState: "hang_drying", formality: 3, warmth: 3 });
  push({ id: "g_ex_06", name: "Dry Clean Blazer", category: "blazer_suit", subcategory: "structured_blazer", colorFamily: "charcoal", laundryState: "dry_clean_queue", formality: 4, warmth: 3 });
  push({ id: "g_ex_07", name: "Resting Shirt", category: "shirt", subcategory: "oxford_shirt", colorFamily: "white", laundryState: "airing_rest", formality: 3, warmth: 1 });
  push({ id: "g_ex_08", name: "Leather Belt", category: "accessory", subcategory: "belt", colorFamily: "black", formality: 4, warmth: 0 });
  push({ id: "g_ex_09", name: "Wool Scarf", category: "accessory", subcategory: "scarf", colorFamily: "grey", formality: 3, warmth: 2 });

  if (garments.length !== 133) {
    throw new Error(`Expected 133 seeded garments, got ${garments.length}`);
  }
  return garments;
}

function slimOutfit(o) {
  return {
    signatureHash: o.signatureHash,
    semanticKey: o.semanticKey,
    garmentIds: o.garmentIds,
    totalScore: o.totalScore,
    peeledScore: o.peeledScore,
    breakdown: o.breakdown,
    whyItWorks: o.whyItWorks,
    cautions: o.cautions,
    lookbookImage: o.lookbookImage,
    lookbookMatchType: o.lookbookMatchType,
    lookbookId: o.lookbookId,
    lookbookVersion: o.lookbookVersion,
  };
}

function collectDiffs(expected, actual, pathStr, out, maxDiffs = 20) {
  if (out.length >= maxDiffs) return;
  if (Object.is(expected, actual)) return;

  if (
    typeof expected !== typeof actual ||
    expected === null ||
    actual === null ||
    typeof expected !== "object"
  ) {
    out.push(`${pathStr}: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
    return;
  }

  if (Array.isArray(expected) !== Array.isArray(actual)) {
    out.push(`${pathStr}: array mismatch`);
    return;
  }

  if (Array.isArray(expected)) {
    if (expected.length !== actual.length) {
      out.push(`${pathStr}.length: expected=${expected.length} actual=${actual.length}`);
    }
    const len = Math.min(expected.length, actual.length);
    for (let i = 0; i < len && out.length < maxDiffs; i++) {
      collectDiffs(expected[i], actual[i], `${pathStr}[${i}]`, out, maxDiffs);
    }
    return;
  }

  const keys = Array.from(new Set([...Object.keys(expected), ...Object.keys(actual)])).sort();
  for (const k of keys) {
    if (out.length >= maxDiffs) break;
    if (!(k in expected)) {
      out.push(`${pathStr}.${k}: unexpected key in actual`);
    } else if (!(k in actual)) {
      out.push(`${pathStr}.${k}: missing key in actual`);
    } else {
      collectDiffs(expected[k], actual[k], `${pathStr}.${k}`, out, maxDiffs);
    }
  }
}

function runBenchmark() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-perf-bench-"));
  const compileOut = path.join(tmpRoot, "dist");
  const fakeDataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(compileOut, { recursive: true });
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRoot, "node_modules"), "dir");

  const origDataDir = process.env.HEIMDALL_DATA_DIR;
  const origDisableWorker = process.env.HEIMDALL_DISABLE_JOB_WORKER;
  const origDateNow = Date.now;
  let dbMod = null;

  try {
    process.env.HEIMDALL_DATA_DIR = fakeDataDir;
    process.env.HEIMDALL_DISABLE_JOB_WORKER = "1";
    Date.now = () => FIXED_NOW_MS;

    const compileFiles = [
      path.join(REPO_ROOT, "src/lib/styling/engine.ts"),
      path.join(REPO_ROOT, "src/lib/styling/planners.ts"),
      path.join(REPO_ROOT, "src/lib/styling/analytics.ts"),
      path.join(REPO_ROOT, "src/lib/styling/taste-calibrator.ts"),
      path.join(REPO_ROOT, "src/lib/lookbook/triptych-planning.ts"),
      path.join(REPO_ROOT, "src/lib/db/index.ts"),
      path.join(REPO_ROOT, "src/lib/core/config.ts"),
      path.join(REPO_ROOT, "src/lib/core/tenant-context.ts"),
    ];
    const compileRoot = compileTs(compileOut, compileFiles);
    const require = createRequire(import.meta.url);
    const libDir = path.join(compileRoot, "lib");

    dbMod = require(path.join(libDir, "db/index.js"));
    const configMod = require(path.join(libDir, "core/config.js"));
    const tenantMod = require(path.join(libDir, "core/tenant-context.js"));
    const engineMod = require(path.join(libDir, "styling/engine.js"));
    const plannersMod = require(path.join(libDir, "styling/planners.js"));
    const analyticsMod = require(path.join(libDir, "styling/analytics.js"));
    const triptychMod = require(path.join(libDir, "lookbook/triptych-planning.js"));

    const benchUser = {
      id: "usr_bench",
      slug: "bench",
      displayName: "Bench",
      role: "admin",
      dailyRenderQuota: 50,
      status: "active",
    };

    return tenantMod.runWithTenant(benchUser, () => {
      const rng = mulberry32(0x4845494d);

      // Realistic tenant config matching Magio-scale calibration + Dublin climate
      const baseCfg = configMod.DEFAULT_CONFIG;
      configMod.saveConfig({
        ...baseCfg,
        userProfile: { ...baseCfg.userProfile, stylePack: "menswear" },
        location: {
          ...baseCfg.location,
          city: "Dublin, Ireland",
          officeTempC: 21,
          thermalOffsetC: 0.5,
        },
        features: {
          ...baseCfg.features,
          includeIncomingOrders: false,
          wishlistPreview: false,
          liveLookbookGeneration: false,
          tasteLearning: true,
        },
        tasteProfile: {
          ...baseCfg.tasteProfile,
          calibrated: true,
          cohesionCalibrated: true,
          includeArchiveSignals: true,
          formalityBias: 0.15,
          formalityCohesion: 0.25,
          colorBoldness: 0.1,
          contrastPreference: 0.2,
          patternAppetite: 0.05,
          lanes: {
            office_smart: {
              calibrated: true,
              calibratedAt: new Date(FIXED_NOW_MS).toISOString(),
              roundsCompleted: 10,
              formalityBias: 0.2,
              colorBoldness: 0.12,
              contrastPreference: 0.25,
              patternAppetite: 0.08,
            },
          },
        },
      });

      const seededGarments = seedWardrobe(rng);
      dbMod.insertGarmentsBatch(seededGarments);

      const wearableTops = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && (g.category === "shirt" && g.subcategory !== "overshirt" || g.category === "polo_tee")
      );
      const wearableMids = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && g.category === "knitwear" && g.subcategory !== "knit_polo"
      );
      const wearableBlazers = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && g.category === "blazer_suit" && g.subcategory !== "waistcoat"
      );
      const wearableOuters = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && (g.category === "outerwear" || g.subcategory === "overshirt")
      );
      const wearableTrousers = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && g.category === "trousers"
      );
      const wearableShoes = seededGarments.filter(
        (g) => g.status === "owned" && g.laundryState === "clean_ready" && g.category === "footwear"
      );

      // 167 unique lookbooks
      const usedLbHashes = new Set();
      let lbAttempts = 0;
      while (usedLbHashes.size < 167 && lbAttempts < 5000) {
        lbAttempts += 1;
        const baseTop = pick(rng, wearableTops);
        const trousers = pick(rng, wearableTrousers);
        const footwear = pick(rng, wearableShoes);
        const modeRoll = rng();
        const midLayer = modeRoll < 0.35 ? pick(rng, wearableMids) : null;
        const blazer = modeRoll >= 0.25 && modeRoll < 0.7 ? pick(rng, wearableBlazers) : null;
        const outerwear = modeRoll >= 0.65 && modeRoll < 0.9 ? pick(rng, wearableOuters) : null;
        if (midLayer && midLayer.id === baseTop.id) continue;
        const slots = { baseTop, midLayer, blazer, outerwear, trousers, footwear };
        const hash = engineMod.computeOutfitHash(slots);
        if (usedLbHashes.has(hash)) continue;
        usedLbHashes.add(hash);
        const idx = usedLbHashes.size;
        const garmentIds = [baseTop, midLayer, blazer, outerwear, trousers, footwear]
          .filter(Boolean)
          .map((g) => g.id);
        dbMod.saveLookbookEntry({
          id: `lb_bench_${String(idx).padStart(3, "0")}`,
          signatureHash: hash,
          semanticKey: engineMod.buildSemanticKey(slots),
          filePath: `/api/media/lookbooks/lb_bench_${String(idx).padStart(3, "0")}.webp`,
          title: `Lookbook ${idx}`,
          garmentIds,
          createdAt: new Date(FIXED_NOW_MS - idx * 3600_000).toISOString(),
        });
      }
      if (usedLbHashes.size !== 167) {
        throw new Error(`Expected 167 lookbooks, got ${usedLbHashes.size}`);
      }

      // 24 archived combinations (incl. high-low clashes so rolePairPenalties & lanePriors populate)
      const casualOuters = wearableOuters.filter((g) => g.formality <= 2);
      const dressBoots = wearableShoes.filter((g) => g.formality >= 4);
      const casualTees = wearableTops.filter((g) => g.formality <= 2);
      const tailoredTr = wearableTrousers.filter((g) => g.formality >= 4);
      const usedArchHashes = new Set();

      const seedArchive = (slots, dayMode, reason) => {
        const hash = engineMod.computeOutfitHash(slots);
        if (usedArchHashes.has(hash)) return false;
        usedArchHashes.add(hash);
        const ids = [slots.outerwear, slots.blazer, slots.midLayer, slots.baseTop, slots.trousers, slots.footwear]
          .filter(Boolean)
          .map((g) => g.id);
        dbMod.archiveCombination({
          signatureHash: hash,
          twinSignature: engineMod.computeTwinKeyFromIds(ids),
          semanticKey: engineMod.buildSemanticKey(slots),
          title: `Archived ${usedArchHashes.size}`,
          dayMode,
          garmentIds: ids,
          lookbookImage: null,
          reason,
          archivedAt: new Date(FIXED_NOW_MS - usedArchHashes.size * 7200_000).toISOString(),
        });
        return true;
      };

      // Guarantee high-low role pairs
      for (let i = 0; i < 6 && usedArchHashes.size < 6; i++) {
        seedArchive(
          {
            baseTop: casualTees[i % casualTees.length],
            outerwear: casualOuters[i % casualOuters.length],
            trousers: tailoredTr[i % tailoredTr.length],
            footwear: dressBoots[i % dressBoots.length],
          },
          "office_smart",
          "high-low clash"
        );
      }
      while (usedArchHashes.size < 24) {
        const baseTop = pick(rng, wearableTops);
        const trousers = pick(rng, wearableTrousers);
        const footwear = pick(rng, wearableShoes);
        const blazer = rng() < 0.4 ? pick(rng, wearableBlazers) : null;
        const midLayer = !blazer && rng() < 0.4 ? pick(rng, wearableMids) : null;
        seedArchive(
          { baseTop, midLayer, blazer, trousers, footwear },
          pick(rng, DAY_MODES),
          "bench archive"
        );
      }

      // 104 distinct pairwise affinities with 0.05-step deltas in [-0.75, +1.05]
      const poolIds = seededGarments
        .filter((g) => g.status === "owned" && g.category !== "accessory")
        .map((g) => g.id);
      const usedPairs = new Set();
      while (usedPairs.size < 104) {
        const a = pick(rng, poolIds);
        const b = pick(rng, poolIds);
        if (a === b) continue;
        const pair = [a, b].sort();
        const key = `${pair[0]}::${pair[1]}`;
        if (usedPairs.has(key)) continue;
        usedPairs.add(key);
        const step = Math.floor(rng() * 37) - 15; // -15..+21 -> -0.75..+1.05
        const delta = step === 0 ? 0.05 : Number((step * 0.05).toFixed(2));
        dbMod.adjustPairwiseAffinity(pair, delta);
      }

      const garments = dbMod.getAllGarments();
      const lookbooks = dbMod.getAllLookbooks();
      const affinity = dbMod.getPairwiseAffinityMap();
      const archivedFilter = dbMod.getArchivedCombinationFilter();

      const mildDry = makeWeather({ date: "2026-12-20", dayName: "Today", tempC: 11, rain: false });
      const coolRainy = makeWeather({ date: "2026-12-21", dayName: "Mon", tempC: 8, rain: true });
      const warmDry = makeWeather({ date: "2026-12-22", dayName: "Tue", tempC: 20, rain: false });
      const forecasts = [
        mildDry,
        coolRainy,
        makeWeather({ date: "2026-12-22", dayName: "Tue", tempC: 10, rain: false }),
        makeWeather({ date: "2026-12-23", dayName: "Wed", tempC: 13, rain: true }),
        makeWeather({ date: "2026-12-24", dayName: "Thu", tempC: 9, rain: false }),
      ];

      const coldTimingsMs = {};
      if (useWarmup) {
        for (const mode of DAY_MODES) {
          const t0 = performance.now();
          engineMod.generateRankedOutfits(garments, mode, mildDry, affinity, lookbooks, {
            limit: 75,
            archivedFilter,
          });
          coldTimingsMs[`mode:${mode}`] = Number((performance.now() - t0).toFixed(2));
        }
        delete globalThis.__heimdallArchiveSignalsCache;
      }

      const timingsMs = {};
      const snapshot = { modes: {}, extra: {} };

      const time = (name, fn) => {
        const t0 = performance.now();
        const res = fn();
        timingsMs[name] = Number((performance.now() - t0).toFixed(2));
        return res;
      };

      for (const mode of DAY_MODES) {
        const out = time(`mode:${mode}`, () =>
          engineMod.generateRankedOutfits(garments, mode, mildDry, affinity, lookbooks, {
            limit: 75,
            archivedFilter,
          })
        );
        snapshot.modes[mode] = out.map(slimOutfit);
      }

      snapshot.extra.office_smart_rainy = time("sweep:office_smart_rainy", () =>
        engineMod.generateRankedOutfits(garments, "office_smart", coolRainy, affinity, lookbooks, {
          limit: 75,
          archivedFilter,
        })
      ).map(slimOutfit);

      snapshot.extra.casual_weekend_warm = time("sweep:casual_weekend_warm", () =>
        engineMod.generateRankedOutfits(garments, "casual_weekend", warmDry, affinity, lookbooks, {
          limit: 75,
          archivedFilter,
        })
      ).map(slimOutfit);

      snapshot.extra.office_smart_pinned = time("sweep:office_smart_pinned", () =>
        engineMod.generateRankedOutfits(garments, "office_smart", mildDry, affinity, lookbooks, {
          limit: 75,
          lockedIds: ["g_tr_03", "g_bl_02"],
          archivedFilter,
        })
      ).map(slimOutfit);

      const week = time("solveFiveDayWeek", () =>
        plannersMod.solveFiveDayWeek(garments, forecasts, affinity, lookbooks, undefined, archivedFilter)
      );
      snapshot.week = week.map((d) => ({
        date: d.day.date,
        mode: d.mode,
        outfit: d.outfit ? slimOutfit(d.outfit) : null,
      }));

      delete globalThis.__heimdallTriptychPreviewCache;
      const triptych = time("buildStarterTriptychPreview", () =>
        triptychMod.buildStarterTriptychPreview(3)
      );
      snapshot.triptych = triptych;

      const analytics = time("analyzeClosetUtilizationAndOrphans", () =>
        analyticsMod.analyzeClosetUtilizationAndOrphans(
          garments,
          forecasts[0],
          affinity,
          lookbooks,
          archivedFilter
        )
      );
      snapshot.analytics = analytics;

      return {
        schemaVersion: 1,
        counts: {
          garments: garments.length,
          lookbooks: lookbooks.length,
          archived: dbMod.getAllArchivedCombinations().length,
          affinities: affinity.size,
        },
        timingsMs,
        coldTimingsMs,
        snapshot,
      };
    });
  } finally {
    try {
      dbMod?.closeAllTenantDbs?.();
    } catch {
      // ignore
    }
    delete globalThis.__heimdallTriptychPreviewCache;
    delete globalThis.__heimdallArchiveSignalsCache;
    Date.now = origDateNow;
    if (origDataDir === undefined) delete process.env.HEIMDALL_DATA_DIR;
    else process.env.HEIMDALL_DATA_DIR = origDataDir;
    if (origDisableWorker === undefined) delete process.env.HEIMDALL_DISABLE_JOB_WORKER;
    else process.env.HEIMDALL_DISABLE_JOB_WORKER = origDisableWorker;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function printTimings(current, baseline = null) {
  console.log(
    `Dataset: ${current.counts.garments} garments, ${current.counts.lookbooks} lookbooks, ${current.counts.archived} archived, ${current.counts.affinities} affinities`
  );
  if (!baseline) {
    console.log("\nBenchmark Timings (ms):");
    for (const [k, v] of Object.entries(current.timingsMs)) {
      const target = TARGET_MS[k];
      const tag = target !== undefined ? `  [target < ${target} ms: ${v < target ? "PASS" : "FAIL"}]` : "";
      console.log(`  ${k.padEnd(36)} ${v.toFixed(2).padStart(9)} ms${tag}`);
    }
    if (current.coldTimingsMs && Object.keys(current.coldTimingsMs).length > 0) {
      const coldStr = Object.entries(current.coldTimingsMs)
        .map(([k, v]) => `${k.replace("mode:", "")}=${v.toFixed(1)}`)
        .join(", ");
      console.log(`\nCold Pass 1 (pre-warmup JIT): ${coldStr} ms`);
    }
    return;
  }
  console.log("\nBenchmark Comparison (baseline -> current):");
  for (const [k, cur] of Object.entries(current.timingsMs)) {
    const base = baseline.timingsMs?.[k];
    const target = TARGET_MS[k];
    const tag = target !== undefined ? `  [target < ${target} ms: ${cur < target ? "PASS" : "FAIL"}]` : "";
    if (typeof base === "number" && cur > 0) {
      const speedup = (base / cur).toFixed(2);
      console.log(
        `  ${k.padEnd(36)} ${base.toFixed(2).padStart(9)} ms -> ${cur.toFixed(2).padStart(9)} ms  (${speedup}x)${tag}`
      );
    } else {
      console.log(`  ${k.padEnd(36)} ${cur.toFixed(2).padStart(9)} ms${tag}`);
    }
  }
  if (current.coldTimingsMs && Object.keys(current.coldTimingsMs).length > 0) {
    const coldStr = Object.entries(current.coldTimingsMs)
      .map(([k, v]) => `${k.replace("mode:", "")}=${v.toFixed(1)}`)
      .join(", ");
    console.log(`\nCold Pass 1 (pre-warmup JIT): ${coldStr} ms`);
  }
}

function evaluateTargets(current) {
  const misses = [];
  for (const [k, maxMs] of Object.entries(TARGET_MS)) {
    const val = current.timingsMs[k];
    if (typeof val !== "number" || val >= maxMs) {
      misses.push(`${k}: ${val} ms >= ${maxMs} ms`);
    }
  }
  return misses;
}

const result = runBenchmark();

if (capturePath) {
  fs.mkdirSync(path.dirname(capturePath), { recursive: true });
  fs.writeFileSync(capturePath, JSON.stringify(result, null, 2), "utf8");
  printTimings(result);
  console.log(`\nCaptured benchmark baseline to ${capturePath}`);
  process.exit(0);
}

if (comparePath) {
  const baseline = JSON.parse(fs.readFileSync(comparePath, "utf8"));
  const diffs = [];
  collectDiffs(baseline.snapshot, result.snapshot, "$", diffs, 20);
  printTimings(result, baseline);
  if (diffs.length > 0) {
    console.error(`\nBENCHMARK PARITY FAILED (${diffs.length}${diffs.length === 20 ? "+" : ""} differences):`);
    for (const d of diffs) console.error("  - " + d);
    process.exit(1);
  }
  console.log("\nBENCHMARK PARITY OK: 0 differences across all 5 modes, extra sweeps, week plan, triptych preview, and closet analytics.");
  if (checkTargets) {
    const misses = evaluateTargets(result);
    if (misses.length > 0) {
      console.error(`\nPERF TARGETS MISSED (${misses.length}):`);
      for (const m of misses) console.error("  - " + m);
      process.exit(1);
    }
    console.log("PERF TARGETS OK: all P02 latency targets satisfied.");
  }
  process.exit(0);
}

printTimings(result);
if (checkTargets) {
  const misses = evaluateTargets(result);
  if (misses.length > 0) {
    console.error(`\nPERF TARGETS MISSED (${misses.length}):`);
    for (const m of misses) console.error("  - " + m);
    process.exit(1);
  }
  console.log("\nPERF TARGETS OK: all P02 latency targets satisfied.");
}

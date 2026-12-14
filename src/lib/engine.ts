import crypto from "node:crypto";
import { loadConfig } from "./config";
import { getAllArchivedCombinations, getBudgetForGarment, LookbookEntry } from "./db";
import {
  type ArchiveTasteSignals,
  computeArchiveTasteSignals,
  extractOutfitStyleFeatures,
} from "./taste-calibrator";
import { resolveStyleLane } from "./taste-lanes";
import type {
  ArchivedFilter,
  ClosetAnalyticsReport,
  CpwGarmentMetric,
  DailyForecastSummary,
  DayMode,
  Garment,
  OrphanDiagnosisItem,
  OrphanRescueSuggestion,
  OutfitSlots,
  ScoredOutfit,
  TripCapsulePlan,
  TripDayRequest,
} from "./types";

function oklabFromOklch(L: number, C: number, Hdeg: number) {
  const rad = (Hdeg * Math.PI) / 180;
  return { L, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}

export function oklchDeltaE(g1: Garment, g2: Garment): number {
  const c1 = oklabFromOklch(g1.oklch.L, g1.oklch.C, g1.oklch.H);
  const c2 = oklabFromOklch(g2.oklch.L, g2.oklch.C, g2.oklch.H);
  return Math.sqrt((c1.L - c2.L) ** 2 + (c1.a - c2.a) ** 2 + (c1.b - c2.b) ** 2);
}

export function computeOutfitHash(slots: OutfitSlots): string {
  const key = [
    slots.baseTop.id,
    slots.midLayer?.id || "-",
    slots.blazer?.id || "-",
    slots.outerwear?.id || "-",
    slots.trousers.id,
    slots.footwear.id,
  ].join("|");
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 14);
}

export function buildSemanticKey(slots: OutfitSlots): string {
  const topKind =
    slots.baseTop.pattern === "fine_stripe" || slots.baseTop.pattern === "bold_stripe"
      ? slots.baseTop.pattern
      : slots.baseTop.subcategory === "pique_polo"
        ? "pique_polo"
        : slots.baseTop.category === "shirt"
          ? "dress_shirt"
          : slots.baseTop.subcategory;
  const parts = [`top:${slots.baseTop.colorFamily}:${topKind}`];
  if (slots.midLayer) {
    parts.push(`mid:${slots.midLayer.colorFamily}:${slots.midLayer.subcategory}`);
  }
  if (slots.blazer) {
    parts.push(`layer:${slots.blazer.id}`);
  }
  if (slots.outerwear && !slots.blazer) {
    parts.push(`outer:${slots.outerwear.id}`);
  } else if (!slots.midLayer && !slots.blazer && !slots.outerwear) {
    parts.push("solo");
  }
  const trPat = slots.trousers.pattern === "pinstripe_chalk" ? "pinstripe_chalk" : "solid";
  parts.push(`tr:${slots.trousers.colorFamily}:${trPat}`);
  return parts.join("|");
}

/** Visually indistinguishable white base-layer twin groups (e.g. when one white shirt/tee is in laundry) */
const VISUAL_TWIN_GROUPS: string[][] = [
  ["ct_white_twill_classic", "ct_white_twill_point", "ct_white_royal_oxford", "chat_marco_capelli_white"],
  ["zip_094", "zip_097", "zip_098", "zip_099"],
  ["ct_black_pique_polo", "zip_109"],
];

const TWIN_CANONICAL_MAP = new Map<string, string>();
for (const grp of VISUAL_TWIN_GROUPS) {
  for (const id of grp) {
    TWIN_CANONICAL_MAP.set(id, grp[0]);
  }
}

function canonicalTwinId(id: string): string {
  return TWIN_CANONICAL_MAP.get(id) || id;
}

function areVisualTwins(idA: string, idB: string): boolean {
  if (idA === idB) return true;
  return canonicalTwinId(idA) === canonicalTwinId(idB);
}

export function computeTwinKeyFromIds(garmentIds: string[]): string {
  return garmentIds.map(canonicalTwinId).sort().join("+");
}

export function isOutfitArchived(
  signatureHash: string,
  garmentIds: string[],
  archived?: ArchivedFilter
): boolean {
  if (!archived || (archived.hashes.size === 0 && archived.twinKeys.size === 0)) {
    return false;
  }
  if (archived.hashes.has(signatureHash)) return true;
  return archived.twinKeys.has(computeTwinKeyFromIds(garmentIds));
}

interface LookbookIndex {
  byHash: Map<string, string>;
  byExactSetKey: Map<string, string>;
  byTwinSetKey: Map<string, string>;
}

let cachedLbRef: LookbookEntry[] | null = null;
let cachedLbIndex: LookbookIndex | null = null;

function getLookbookIndex(lookbooks: LookbookEntry[]): LookbookIndex {
  if (cachedLbRef === lookbooks && cachedLbIndex) {
    return cachedLbIndex;
  }
  const byHash = new Map<string, string>();
  const byExactSetKey = new Map<string, string>();
  const byTwinSetKey = new Map<string, string>();

  for (const lb of lookbooks) {
    if (lb.signatureHash && !byHash.has(lb.signatureHash)) {
      byHash.set(lb.signatureHash, lb.filePath);
    }
    const exactKey = lb.garmentIds.slice().sort().join("+");
    if (!byExactSetKey.has(exactKey)) {
      byExactSetKey.set(exactKey, lb.filePath);
    }
    const twinKey = lb.garmentIds.map(canonicalTwinId).sort().join("+");
    if (!byTwinSetKey.has(twinKey)) {
      byTwinSetKey.set(twinKey, lb.filePath);
    }
  }

  cachedLbRef = lookbooks;
  cachedLbIndex = { byHash, byExactSetKey, byTwinSetKey };
  return cachedLbIndex;
}

/**
 * Strict 1-to-1 Visual Fidelity O(1) Lookbook Matcher:
 * Every visible piece in the outfit MUST match the rendered lookbook's garments
 * (exact ID, or an interchangeable identical white shirt / hidden white undershirt twin).
 * NEVER attaches a lookbook with a different jacket, sweater, shirt color, or trousers!
 */
function findVerifiedLookbook(
  garmentIds: string[],
  signatureHash: string,
  lookbooks: LookbookEntry[]
): { filePath: string; matchType: "exact" | "semantic_twin" } | null {
  const idx = getLookbookIndex(lookbooks);
  const byHashMatch = idx.byHash.get(signatureHash);
  if (byHashMatch) {
    return { filePath: byHashMatch, matchType: "exact" };
  }
  const exactKey = garmentIds.slice().sort().join("+");
  const exactMatch = idx.byExactSetKey.get(exactKey);
  if (exactMatch) {
    return { filePath: exactMatch, matchType: "exact" };
  }
  const twinKey = garmentIds.map(canonicalTwinId).sort().join("+");
  const twinMatch = idx.byTwinSetKey.get(twinKey);
  if (twinMatch) {
    return { filePath: twinMatch, matchType: "semantic_twin" };
  }
  return null;
}

export function filterEligibleGarments(
  all: Garment[],
  mode: DayMode,
  overrideWishlist?: boolean
): Garment[] {
  const cfg = loadConfig();
  const allowIncoming = cfg.features.includeIncomingOrders;
  const allowWishlist = overrideWishlist ?? cfg.features.wishlistPreview;

  return all.filter((g) => {
    if (g.category === "accessory") return false;
    if (g.status === "incoming" && !allowIncoming) return false;
    if (g.status === "wishlist" && !allowWishlist) return false;

    if (
      g.laundryState === "in_hamper" ||
      g.laundryState === "hang_drying" ||
      g.laundryState === "dry_clean_queue" ||
      g.laundryState === "airing_rest"
    ) {
      return false;
    }
    if (g.laundryState === "needs_ironing" && mode === "zero_iron_rush") {
      return false;
    }
    if (mode === "zero_iron_rush" && g.careLevel === "needs_iron") {
      return false;
    }
    return true;
  });
}

function isPatterned(g?: Garment | null): boolean {
  if (!g) return false;
  return !["solid", "textured_weave"].includes(g.pattern);
}

export function scoreOutfitCandidate(
  slots: OutfitSlots,
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  lockedIds: Set<string> = new Set(),
  archiveSignals?: ArchiveTasteSignals
): ScoredOutfit | null {
  const cfg = loadConfig();
  const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
  const allPieces = [baseTop, midLayer, blazer, outerwear, trousers, footwear].filter(Boolean) as Garment[];
  const styleFeatures = extractOutfitStyleFeatures(allPieces);
  const tp = cfg.tasteProfile;
  const lane = resolveStyleLane(mode);
  const laneTp = tp?.lanes?.[lane];
  const useArchive = tp?.includeArchiveSignals !== false && Boolean(archiveSignals);
  const priors = useArchive ? archiveSignals!.archiveDerivedPriors : null;
  const lanePrior = useArchive ? archiveSignals!.lanePriors[lane] : null;
  const effectiveFormalityBias = laneTp?.calibrated
    ? laneTp.formalityBias
    : mode === "casual_weekend" || mode === "sharp_tailoring"
      ? 0
      : lanePrior?.formalityBias || 0;
  const effectiveCohesion = tp?.cohesionCalibrated
    ? tp.formalityCohesion
    : tp?.calibrated && tp.formalityCohesion !== 0
      ? tp.formalityCohesion
      : priors?.formalityCohesion || 0;
  const effectiveBoldness = laneTp?.calibrated
    ? laneTp.colorBoldness
    : tp?.colorBoldness
      ? tp.colorBoldness
      : lanePrior?.colorBoldness || 0;
  const effectiveContrast = laneTp?.calibrated
    ? laneTp.contrastPreference
    : tp?.contrastPreference
      ? tp.contrastPreference
      : lanePrior?.contrastPreference || 0;
  const effectivePattern = laneTp?.calibrated
    ? laneTp.patternAppetite
    : tp?.patternAppetite
      ? tp.patternAppetite
      : lanePrior?.patternAppetite || 0;

  for (const reqId of lockedIds) {
    if (!allPieces.some((p) => p.id === reqId)) return null;
  }

  // --- HARD MENSWEAR VETOES ---
  const shortsPinned = lockedIds.has(trousers.id);
  if (trousers.subcategory === "joggers_shorts") {
    if (blazer || outerwear) return null;
    if (!shortsPinned && (mode !== "casual_weekend" || weather.effectiveTempC < 17)) return null;
  }

  const isEveningSmartDenim =
    mode === "evening_drinks" &&
    trousers.subcategory === "jeans" &&
    trousers.pattern === "solid" &&
    ["black", "charcoal", "navy", "grey", "mid_blue"].includes(trousers.colorFamily);

  if (
    mode !== "casual_weekend" &&
    !trousers.officeFriendly &&
    !isEveningSmartDenim &&
    !lockedIds.has(trousers.id)
  ) {
    return null;
  }

  if (mode === "evening_drinks" && lockedIds.size === 0) {
    if (
      baseTop.subcategory === "graphic_tee" ||
      midLayer?.subcategory === "hoodie_sweatshirt" ||
      outerwear?.id === "zip_068" ||
      outerwear?.id === "zip_034" ||
      outerwear?.id === "zip_065" ||
      outerwear?.id === "zip_066"
    ) {
      return null;
    }
  }

  if (
    mode !== "casual_weekend" &&
    !baseTop.officeFriendly &&
    !midLayer &&
    !outerwear &&
    !lockedIds.has(baseTop.id)
  ) {
    return null;
  }
  if (
    mode === "sharp_tailoring" &&
    lockedIds.size === 0 &&
    (!blazer ||
      trousers.subcategory === "jeans" ||
      baseTop.subcategory === "t_shirt" ||
      baseTop.subcategory === "graphic_tee")
  ) {
    return null;
  }
  // Never wear short-sleeve button-up shirts under blazers or knitwear
  if (baseTop.category === "shirt" && baseTop.sleeveType === "short" && (blazer || midLayer)) {
    return null;
  }
  if (midLayer) {
    if (midLayer.id === baseTop.id) return null;
    if (midLayer.subcategory === "hoodie_sweatshirt" && blazer) return null;
    if (baseTop.subcategory === "pique_polo" || baseTop.subcategory === "overshirt" || baseTop.subcategory === "knit_polo") {
      return null;
    }
    if (midLayer.subcategory === "knit_polo" && baseTop.category === "shirt") return null;
  }
  if (midLayer && blazer && midLayer.warmth >= 4) return null;

  // Don't pair sporty nylon bombers/windbreakers directly over formal dress shirts in office modes (gilets like zip_062 ARE allowed!)
  if (
    outerwear &&
    !midLayer &&
    !blazer &&
    baseTop.subcategory === "dress_shirt" &&
    outerwear.formality <= 2 &&
    outerwear.subcategory !== "gilet" &&
    mode !== "casual_weekend"
  ) {
    return null;
  }
  if (trousers.id === "zip_012" && footwear.subcategory === "chelsea_boots") return null;

  // Hard Colour Clash Blocks
  const hasPlum = allPieces.some((p) => p.colorFamily === "burgundy_plum");
  const hasGreen = allPieces.some((p) => p.colorFamily === "green" || p.colorFamily === "olive");
  if (hasPlum && hasGreen) return null;

  if (blazer?.colorFamily === "burgundy_plum") {
    const visibleInner = midLayer || baseTop;
    if (visibleInner.colorFamily === "navy") return null;
    if (visibleInner.colorFamily === "pink" && visibleInner.oklch.C > 0.085) return null;
  }
  if (blazer?.id === "zip_070" && baseTop.colorFamily === "pink" && baseTop.oklch.C > 0.08) {
    return null;
  }

  const visibleTop = midLayer || baseTop;
  if (
    visibleTop.subcategory !== "waistcoat" &&
    visibleTop.colorFamily === trousers.colorFamily &&
    ["charcoal", "navy", "brown", "olive", "green", "tan_camel", "burgundy_plum"].includes(visibleTop.colorFamily)
  ) {
    const dE = oklchDeltaE(visibleTop, trousers);
    if (dE < 0.12 && !blazer && !outerwear) return null;
  }
  if (blazer?.id === "zip_037" && trousers.colorFamily === "navy" && trousers.id !== "zip_023") {
    return null;
  }

  // Pattern Clash Blocks
  const topPat = isPatterned(baseTop);
  const midPat = isPatterned(midLayer);
  const blzPat = isPatterned(blazer);
  const outPat = isPatterned(outerwear);
  const trPat = isPatterned(trousers);

  if (topPat && midPat) return null;
  if ((topPat || midPat) && blzPat) return null;
  if ((topPat || midPat) && trPat) return null;
  if (blzPat && trPat) return null;
  if (blzPat && outPat && blazer?.pattern !== "micro_houndstooth") return null;
  if (baseTop.pattern === "bold_stripe" && outPat) return null;

  // Rain & Suede Commute Shield (Evening mode checks evening return rain window specifically)
  const eveningRainRisk =
    (weather.eveningReturn?.rainProbPct ?? 0) >= 45 || (weather.eveningReturn?.rainMm ?? 0) >= 0.5;
  const activeRainRisk =
    mode === "evening_drinks" ? weather.commuteRainRisk && eveningRainRisk : weather.commuteRainRisk;

  if (activeRainRisk && cfg.careBudgets.footwear?.blockSuedeInRain !== false && footwear.suede) {
    return null;
  }

  const whyItWorks: string[] = [];
  const cautions: string[] = [];

  // A. OKLCH Perceptual Color Harmony & Contrast (0..30)
  let colorScore = 21;
  const focalLayer = blazer || outerwear || midLayer || trousers;
  const shownTop = midLayer || baseTop;
  const deltaL = Math.round(Math.abs(shownTop.oklch.L - focalLayer.oklch.L) * 100) / 100;

  if (deltaL >= 0.35) {
    colorScore += 5;
    whyItWorks.push(
      `High perceptual contrast (ΔL ${deltaL.toFixed(2)}) between ${shownTop.primaryColor} and ${focalLayer.primaryColor} frames your look cleanly.`
    );
  } else if (deltaL >= 0.18) {
    colorScore += 3;
  }

  if (blazer?.id === "zip_039" && baseTop.colorFamily === "white" && trousers.colorFamily === "navy") {
    colorScore += 4;
    whyItWorks.push("Crisp white creates clean separation between your muted plum micro-houndstooth and deep navy trousers.");
  } else if (
    (outerwear?.id === "chat_camel_houndstooth_coat" || blazer?.id === "zip_064") &&
    baseTop.colorFamily === "green"
  ) {
    colorScore += 4;
    whyItWorks.push("Deep forest green acts as a rich British tailoring neutral against houndstooth.");
  } else if (blazer?.id === "zip_064" && ["black", "white", "pink", "mid_blue", "light_blue", "charcoal"].includes(shownTop.colorFamily)) {
    colorScore += 4;
    whyItWorks.push(`${shownTop.primaryColor[0].toUpperCase() + shownTop.primaryColor.slice(1)} balances the crisp black-and-white houndstooth cleanly.`);
  } else if (
    footwear.colorFamily === "black" &&
    ["charcoal", "black", "navy", "grey"].includes(trousers.colorFamily)
  ) {
    colorScore += 2;
  } else if (
    footwear.colorFamily === "brown" &&
    ["grey", "navy", "cream_stone", "olive", "brown", "tan_camel"].includes(trousers.colorFamily)
  ) {
    colorScore += 3;
  }
  if (footwear.colorFamily === "brown" && trousers.colorFamily === "black") {
    colorScore -= 5;
  }
  if (mode === "evening_drinks") {
    const richEveningFamilies = ["black", "charcoal", "burgundy_plum", "navy", "green", "brown"];
    const hasDarkAnchor =
      richEveningFamilies.includes(shownTop.colorFamily) ||
      Boolean(blazer) ||
      outerwear?.subcategory === "overcoat" ||
      outerwear?.id === "zip_058";
    if (hasDarkAnchor && (shownTop.oklch.L <= 0.5 || Boolean(blazer) || Boolean(outerwear))) {
      colorScore += 3.5;
      whyItWorks.push(
        "Rich evening palette and low-glare tonal depth suit dinner, cocktail bar, and night-out lighting."
      );
    } else if (shownTop.colorFamily === "light_blue" && !blazer && !outerwear && !midLayer) {
      colorScore -= 3.5;
    }
  }
  if (effectiveBoldness !== 0) {
    colorScore += Math.max(
      -3.5,
      Math.min(3.5, effectiveBoldness * (styleFeatures.colorBoldness - 0.42) * 6.5)
    );
  }
  if (effectiveContrast !== 0) {
    colorScore += Math.max(
      -2.5,
      Math.min(2.5, effectiveContrast * (deltaL - 0.28) * 6.0)
    );
  }
  colorScore = Math.max(8, Math.min(30, colorScore));

  // B. Pattern & Texture Balance (0..15)
  let patternScore = 12;
  const patternCount = [topPat, midPat, blzPat, outPat, trPat].filter(Boolean).length;
  const hasRichTexture = allPieces.some(
    (p) => p.pattern === "textured_weave" || p.fabric === "wool_flannel" || p.fabric === "oxford_cotton"
  );
  if (patternCount === 1) {
    patternScore = 15;
    whyItWorks.push("Single focal pattern anchored by calm solid textures.");
  } else if (patternCount === 0 && hasRichTexture) {
    patternScore = 14;
    whyItWorks.push("Tonal solids elevated by tactile weave depth.");
  }
  if (effectivePattern !== 0) {
    patternScore += Math.max(
      -2.5,
      Math.min(2.5, effectivePattern * (styleFeatures.patternIntensity - 0.35) * 4.5)
    );
  }
  patternScore = Math.max(4, Math.min(15, patternScore));

  // C. 3-Slice Dublin Commute Thermal & Rain Fit (0..20)
  const sliceTemp =
    mode === "evening_drinks"
      ? (weather.eveningReturn?.feelsLikeC ?? weather.effectiveTempC)
      : weather.effectiveTempC;
  const targetTemp = sliceTemp - cfg.location.thermalOffsetC;
  let outfitWarmthPoints = baseTop.warmth * 1.0 + trousers.warmth * 0.7;
  if (midLayer) outfitWarmthPoints += midLayer.warmth * 1.15;
  if (blazer) outfitWarmthPoints += blazer.warmth * 1.1;
  if (outerwear) outfitWarmthPoints += outerwear.warmth * 1.35;

  const idealWarmth =
    targetTemp <= 4 ? 10.5 : targetTemp <= 8 ? 8.2 : targetTemp <= 12 ? 6.6 : targetTemp <= 16 ? 5.2 : 3.8;
  const warmthDiff = Math.abs(outfitWarmthPoints - idealWarmth);
  let weatherScore = Math.max(6, Math.round(20 - warmthDiff * 2.4));

  if (activeRainRisk) {
    const outerShell = outerwear || blazer;
    if (outerShell?.rainSafe) {
      weatherScore = Math.min(20, weatherScore + 2);
      whyItWorks.push("Rain-ready outer layer and leather boots handle Dublin shower risk.");
    } else if (!outerShell || !outerShell.rainSafe) {
      weatherScore = Math.max(5, weatherScore - 3);
      cautions.push("Shower risk — carry an umbrella when wearing tailored wool/linen blazers without an overcoat.");
    }
  }

  // D. 21°C Heated Office Peelability Dual-Pass Score (0..15)
  let peelScore = 13;
  if (baseTop.subcategory === "t_shirt" && !midLayer && !blazer && mode !== "casual_weekend") {
    peelScore -= 6;
  }
  if (midLayer && midLayer.warmth >= 4 && cfg.location.officeTempC >= 21) {
    peelScore -= 2;
    cautions.push(`Chunky knit may run warm in a ${cfg.location.officeTempC}°C heated office.`);
  }
  if (baseTop.careLevel === "non_iron" || shownTop.careLevel === "low_crease") {
    peelScore = Math.min(15, peelScore + 2);
  }
  if (baseTop.laundryState === "needs_ironing" || baseTop.careLevel === "needs_iron") {
    cautions.push(`${baseTop.name} requires a quick press/steam.`);
  }
  if (trousers.subcategory === "joggers_shorts" && weather.effectiveTempC < 16) {
    cautions.push("Warm-weather shorts styling — ideal for summer, travel, or warm sunny afternoons.");
  }

  // E. Chelsea Boot Hem Silhouette & Collar Layering Mechanics (0..10)
  let mechScore = 7;
  if (footwear.subcategory === "chelsea_boots") {
    if (trousers.fitSilhouette === "boot_friendly_straight_wide") {
      mechScore += 3;
      whyItWorks.push("Straight/wide leg opening glides cleanly over Chelsea boot shafts without snagging.");
    } else if (trousers.fitSilhouette === "regular_tailored") {
      mechScore += 1.5;
    } else if (trousers.fitSilhouette === "slim_tapered") {
      mechScore -= 3.5;
      cautions.push("Slim-tapered ankle hem may catch slightly on Chelsea boot pull-tabs.");
    }
  }
  if (midLayer && baseTop.category === "shirt") {
    if (baseTop.collarType === "point" || baseTop.collarType === "button_down") {
      mechScore = Math.min(10, mechScore + 1.5);
      whyItWorks.push(`${baseTop.collarType === "point" ? "Point" : "Button-down"} collar stays neatly tucked inside your ${midLayer.subcategory.replace("_", " ")}.`);
    }
  }
  if (mode === "evening_drinks" && footwear.subcategory === "chelsea_boots") {
    mechScore = Math.min(10, mechScore + 1.2);
  }
  mechScore = Math.max(1, Math.min(10, Math.round(mechScore * 10) / 10));

  // F. Mode Alignment, Rotation Freshness & Learned Pairwise Taste (0..10)
  let tasteScore = 6.8;
  const avgFormality = styleFeatures.avgFormality;
  const baseTargetFormality =
    mode === "sharp_tailoring"
      ? 4.1
      : mode === "office_smart"
        ? 3.4
        : mode === "zero_iron_rush"
          ? 3.3
          : mode === "evening_drinks"
            ? 3.6
            : 2.2;
  const targetFormality = Math.max(
    1.5,
    Math.min(4.6, baseTargetFormality + effectiveFormalityBias * 0.40)
  );
  tasteScore -= Math.abs(avgFormality - targetFormality) * 1.8;

  const hasHighLowClash =
    styleFeatures.minFormality <= 2 && styleFeatures.maxFormality >= 4;
  if (effectiveCohesion > 0) {
    if (hasHighLowClash) {
      tasteScore -= Math.min(3.5, effectiveCohesion * styleFeatures.formalitySpread * 1.4);
    } else {
      tasteScore += Math.min(0.9, effectiveCohesion * 0.8);
    }
  } else if (effectiveCohesion < 0 && hasHighLowClash) {
    tasteScore += Math.min(1.5, Math.abs(effectiveCohesion) * 1.4);
  }

  if (
    useArchive &&
    archiveSignals!.rolePairPenalties.size > 0 &&
    styleFeatures.rolePairKeys.length > 0
  ) {
    let maxPairPenalty = 0;
    for (const key of styleFeatures.rolePairKeys) {
      const p = archiveSignals!.rolePairPenalties.get(key) || 0;
      if (p > maxPairPenalty) maxPairPenalty = p;
    }
    tasteScore -= maxPairPenalty;
  }

  if (laneTp?.calibrated && Math.abs(avgFormality - targetFormality) <= 0.35 && styleFeatures.formalitySpread <= 1) {
    whyItWorks.push("Aligned with your calibrated formality & colour taste weights.");
  }

  const recentPenalty = allPieces.reduce((acc, p) => {
    if (!p.lastWornAt) return acc;
    const daysAgo = (Date.now() - new Date(p.lastWornAt).getTime()) / (86400 * 1000);
    return daysAgo < 2 ? acc + 1.2 : daysAgo < 4 ? acc + 0.4 : acc;
  }, 0);
  tasteScore -= recentPenalty;

  if (cfg.features.tasteLearning && affinityMap.size > 0) {
    const ids = allPieces.map((p) => p.id).sort();
    let pairSum = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        pairSum += affinityMap.get(`${ids[i]}::${ids[j]}`) || 0;
      }
    }
    tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
  }

  const signatureHash = computeOutfitHash(slots);
  const semanticKey = buildSemanticKey(slots);
  const garmentIds = allPieces.map((p) => p.id);

  const verifiedLb = findVerifiedLookbook(garmentIds, signatureHash, lookbooks);
  const lookbookImage = verifiedLb?.filePath || null;
  const lookbookMatchType = verifiedLb?.matchType || null;

  if (lookbookImage) {
    tasteScore += 2.2;
  }
  tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

  const totalScore = Math.min(
    99,
    Math.round(colorScore + patternScore + weatherScore + peelScore + mechScore + tasteScore)
  );
  const peeledScore = Math.min(99, Math.round((colorScore + patternScore + peelScore * 1.8 + mechScore) * 1.18));

  return {
    signatureHash,
    semanticKey,
    dayMode: mode,
    slots,
    garmentIds,
    totalScore,
    peeledScore,
    breakdown: {
      colorHarmony: Math.round(colorScore),
      patternBalance: Math.round(patternScore),
      weatherAndThermal: Math.round(weatherScore),
      officePeelability: Math.round(peelScore),
      silhouetteAndCollar: Math.round(mechScore),
      rotationAndTaste: Math.round(tasteScore),
      oklchDeltaL: deltaL,
    },
    whyItWorks: whyItWorks.slice(0, 3),
    cautions,
    lookbookImage,
    lookbookMatchType,
  };
}

/**
 * Reconstruct exact OutfitSlots from a pre-baked LookbookEntry (substituting a clean visual twin
 * if a white shirt/tee in the lookbook is currently in the hamper!).
 */
function reconstructSlotsFromLookbook(
  lb: LookbookEntry,
  eligibleById: Map<string, Garment>,
  eligiblePool: Garment[]
): OutfitSlots | null {
  const resolved: Garment[] = [];
  for (const rawId of lb.garmentIds) {
    let g = eligibleById.get(rawId);
    if (!g) {
      // Check if an identical clean visual twin is available in the pool
      g = eligiblePool.find((cand) => areVisualTwins(rawId, cand.id));
    }
    if (!g) return null;
    resolved.push(g);
  }

  const trousers = resolved.find((g) => g.category === "trousers");
  const footwear = resolved.find((g) => g.category === "footwear");
  if (!trousers || !footwear) return null;

  const blazer = resolved.find((g) => g.category === "blazer_suit" && g.subcategory === "blazer") || null;
  const outerwear =
    resolved.find(
      (g) => g.category === "outerwear" || g.subcategory === "overshirt"
    ) || null;

  // Determine baseTop and optional midLayer (including waistcoat zip_063!) among remaining upper-body garments
  const uppers = resolved.filter(
    (g) =>
      g.id !== trousers.id &&
      g.id !== footwear.id &&
      g.id !== blazer?.id &&
      g.id !== outerwear?.id
  );

  if (uppers.length === 0) return null;

  let baseTop: Garment;
  let midLayer: Garment | null = null;

  if (uppers.length === 1) {
    baseTop = uppers[0];
  } else {
    const shirtOrTee = uppers.find((u) => u.category === "shirt" || u.category === "polo_tee") || uppers[0];
    const knit = uppers.find((u) => u.id !== shirtOrTee.id) || null;
    baseTop = shirtOrTee;
    midLayer = knit;
  }

  return { baseTop, midLayer, blazer, outerwear, trousers, footwear };
}

export function generateRankedOutfits(
  allGarments: Garment[],
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  options: {
    limit?: number;
    lockedIds?: string[];
    excludeHashes?: Set<string>;
    archivedFilter?: ArchivedFilter;
    overrideWishlist?: boolean;
  } = {}
): ScoredOutfit[] {
  const cfg = loadConfig();
  const limit = options.limit ?? 12;
  const lockedSet = new Set(options.lockedIds || []);
  const excludeHashes = options.excludeHashes || new Set<string>();
  const archivedFilter = options.archivedFilter;
  const archiveSignals =
    cfg.tasteProfile?.includeArchiveSignals !== false
      ? computeArchiveTasteSignals(allGarments, getAllArchivedCombinations())
      : undefined;

  const pool = filterEligibleGarments(allGarments, mode, options.overrideWishlist);
  for (const lid of lockedSet) {
    if (!pool.some((p) => p.id === lid)) {
      const found = allGarments.find((g) => g.id === lid);
      if (found) pool.push(found);
    }
  }
  const poolById = new Map(pool.map((g) => [g.id, g]));

  const scoredByHash = new Map<string, ScoredOutfit>();

  // 1. Always evaluate EVERY eligible pre-baked lookbook directly first so zero pre-baked outfits get pruned!
  for (const lb of lookbooks) {
    const slots = reconstructSlotsFromLookbook(lb, poolById, pool);
    if (!slots) continue;
    const candidate = scoreOutfitCandidate(
      slots,
      mode,
      weather,
      affinityMap,
      lookbooks,
      lockedSet,
      archiveSignals
    );
    if (
      candidate &&
      !excludeHashes.has(candidate.signatureHash) &&
      !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter)
    ) {
      scoredByHash.set(candidate.signatureHash, candidate);
    }
  }

  // 2. Combinatorial search across balanced shirts, polos/tees, knitwear, blazers, coats & trousers
  const shirts = pool.filter((g) => g.category === "shirt" && g.subcategory !== "overshirt");
  const polosAndTees = pool.filter((g) => g.category === "polo_tee" || g.subcategory === "knit_polo");
  const midLayers = pool.filter(
    (g) => (g.category === "knitwear" && g.subcategory !== "knit_polo") || g.subcategory === "waistcoat"
  );
  const blazers = pool.filter((g) => g.category === "blazer_suit" && g.subcategory === "blazer");
  const outerwears = pool.filter((g) => g.category === "outerwear" || g.subcategory === "overshirt");
  const trousersList = pool.filter((g) => g.category === "trousers");
  const footwearList = pool.filter((g) => g.category === "footwear");

  const prioritizeLocked = (arr: Garment[], cap: number) => {
    const pinned = arr.filter((g) => lockedSet.has(g.id));
    const rest = arr.filter((g) => !lockedSet.has(g.id));
    return [...pinned, ...rest].slice(0, Math.max(cap, pinned.length));
  };

  // Balanced baseTop pool: never let polo_tee starve dress shirts!
  const topCandidates = [
    ...prioritizeLocked(shirts, 16),
    ...prioritizeLocked(polosAndTees, 14),
  ];
  const trCandidates = prioritizeLocked(trousersList, 24);
  const shoeCandidates = prioritizeLocked(footwearList, 5);

  if (topCandidates.length && trCandidates.length && shoeCandidates.length) {
    const layerCombos: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
      { mid: null, blz: null, out: null },
    ];
    for (const b of blazers) {
      layerCombos.push({ mid: null, blz: b, out: null });
    }
    for (const o of outerwears) {
      layerCombos.push({ mid: null, blz: null, out: o });
    }
    for (const m of prioritizeLocked(midLayers, 18)) {
      layerCombos.push({ mid: m, blz: null, out: null });
      if (m.subcategory === "waistcoat") {
        for (const b of blazers.filter((x) => x.colorFamily === m.colorFamily)) {
          layerCombos.push({ mid: m, blz: b, out: null });
        }
      }
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter((x) => x.subcategory === "overcoat" || x.id === "zip_075" || x.id === "zip_069")) {
          layerCombos.push({ mid: m, blz: null, out: o });
        }
      }
    }

    for (const top of topCandidates) {
      for (const tr of trCandidates) {
        for (const lc of layerCombos) {
          if (lockedSet.size > 0) {
            const branchIds = [top.id, tr.id, lc.mid?.id, lc.blz?.id, lc.out?.id];
            const ok = [...lockedSet].every(
              (lid) => branchIds.includes(lid) || shoeCandidates.some((s) => s.id === lid)
            );
            if (!ok) continue;
          }
          for (const shoe of shoeCandidates) {
            const candidate = scoreOutfitCandidate(
              {
                baseTop: top,
                midLayer: lc.mid,
                blazer: lc.blz,
                outerwear: lc.out,
                trousers: tr,
                footwear: shoe,
              },
              mode,
              weather,
              affinityMap,
              lookbooks,
              lockedSet,
              archiveSignals
            );
            if (
              candidate &&
              !excludeHashes.has(candidate.signatureHash) &&
              !scoredByHash.has(candidate.signatureHash) &&
              !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter)
            ) {
              scoredByHash.set(candidate.signatureHash, candidate);
            }
          }
        }
      }
    }
  }

  const scored = [...scoredByHash.values()];

  // When live on-demand generation is OFF, prioritize outfits that have a verified 1:1 full-body lookbook
  // of the user wearing that exact outfit so every daily recommendation shows him wearing the exact clothes!
  scored.sort((a, b) => {
    if (!cfg.features.liveLookbookGeneration) {
      const aHas = a.lookbookImage ? 1 : 0;
      const bHas = b.lookbookImage ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
    }
    return b.totalScore - a.totalScore;
  });

  const diverse: ScoredOutfit[] = [];
  const usedTopTr = new Map<string, number>();
  const usedLookbooks = new Set<string>();

  for (const item of scored) {
    if (diverse.length >= limit) break;
    // Never show the exact same lookbook photo twice in the same list!
    if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) continue;

    const focalKey = item.slots.blazer?.id || item.slots.midLayer?.id || item.slots.outerwear?.id || "solo";
    const topTrKey = `${item.slots.baseTop.colorFamily}::${item.slots.trousers.id}::${focalKey}`;
    if ((usedTopTr.get(topTrKey) || 0) >= 1 && lockedSet.size === 0) continue;

    diverse.push(item);
    if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
    usedTopTr.set(topTrKey, (usedTopTr.get(topTrKey) || 0) + 1);
  }

  if (diverse.length < limit) {
    for (const item of scored) {
      if (diverse.length >= limit) break;
      if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) continue;
      if (!diverse.some((d) => d.signatureHash === item.signatureHash)) {
        diverse.push(item);
        if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
      }
    }
  }

  return diverse;
}

export function solveFiveDayWeek(
  allGarments: Garment[],
  forecasts: DailyForecastSummary[],
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  modes?: DayMode[],
  archivedFilter?: ArchivedFilter
): { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[] {
  const defaultModes: DayMode[] = [
    "office_smart",
    "sharp_tailoring",
    "zero_iron_rush",
    "office_smart",
    "casual_weekend",
  ];

  const simPool = allGarments.map((g) => ({ ...g }));
  const usedHashes = new Set<string>();
  const usedLookbooks = new Set<string>();
  const plan: { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[] = [];

  for (let d = 0; d < Math.min(5, forecasts.length); d++) {
    const dayWeather = forecasts[d];
    const mode = modes?.[d] || defaultModes[d] || "office_smart";

    const simNowMs = Date.now() + d * 24 * 3600 * 1000;
    for (const g of simPool) {
      if (g.laundryState === "airing_rest" && g.readyAt && new Date(g.readyAt).getTime() <= simNowMs) {
        g.laundryState = "clean_ready";
        g.readyAt = null;
      }
    }

    const picks = generateRankedOutfits(simPool, mode, dayWeather, affinityMap, lookbooks, {
      limit: 8,
      excludeHashes: usedHashes,
      archivedFilter,
    });
    const chosen =
      picks.find((p) => !p.lookbookImage || !usedLookbooks.has(p.lookbookImage)) || picks[0] || null;
    plan.push({ day: dayWeather, mode, outfit: chosen });

    if (chosen) {
      usedHashes.add(chosen.signatureHash);
      if (chosen.lookbookImage) usedLookbooks.add(chosen.lookbookImage);
      for (const gid of chosen.garmentIds) {
        const g = simPool.find((x) => x.id === gid);
        if (!g) continue;
        const budget = getBudgetForGarment(g);
        g.wearsSinceWash += 1;
        g.lastWornAt = new Date(simNowMs).toISOString();
        if (g.wearsSinceWash >= budget.maxWears && g.category !== "footwear" && g.category !== "outerwear") {
          g.laundryState = "in_hamper";
        } else if (budget.restHours > 0) {
          g.laundryState = "airing_rest";
          g.readyAt = new Date(simNowMs + budget.restHours * 3600 * 1000).toISOString();
        }
      }
    }
  }

  return plan;
}

export function packTripCapsule(
  allGarments: Garment[],
  days: TripDayRequest[],
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  archivedFilter?: ArchivedFilter
): TripCapsulePlan {
  const cfg = loadConfig();
  const eligible = allGarments.filter(
    (g) =>
      g.status === "owned" ||
      (g.status === "incoming" && cfg.features.includeIncomingOrders) ||
      (g.status === "wishlist" && cfg.features.wishlistPreview)
  );
  const cleanCopy = eligible.map((g) => ({ ...g, laundryState: "clean_ready" as const, wearsSinceWash: 0 }));

  const anyRain = days.some((d) => d.rainRisk);
  const avgTemp = days.reduce((a, d) => a + d.tempC, 0) / Math.max(1, days.length);

  const anchorShoe =
    cleanCopy.find((g) => g.id === "shoe_black_chelsea") ||
    cleanCopy.find((g) => g.category === "footwear" && (!anyRain || g.rainSafe))!;
  const secondShoe = cleanCopy.find(
    (g) => g.category === "footwear" && g.id !== anchorShoe?.id && (!anyRain || g.rainSafe)
  );
  const anchorCoat =
    avgTemp <= 12
      ? cleanCopy.find((g) => g.id === "chat_charcoal_coat") ||
        cleanCopy.find((g) => g.category === "outerwear" && g.rainSafe)
      : null;

  const usedIds = new Set<string>();
  const dailyOutfits: { day: TripDayRequest; outfit: ScoredOutfit }[] = [];
  const usedTops = new Set<string>();

  for (let i = 0; i < days.length; i++) {
    const req = days[i];
    const synthWeather: DailyForecastSummary = {
      date: `Day ${i + 1}`,
      dayName: req.dayLabel,
      morningCommute: {
        label: "Morning",
        tempC: req.tempC,
        feelsLikeC: req.tempC - 1.5,
        rainProbPct: req.rainRisk ? 65 : 15,
        rainMm: req.rainRisk ? 1.2 : 0,
        windKmh: 18,
        summary: `${req.tempC}°C`,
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
        tempC: req.tempC - 1,
        feelsLikeC: req.tempC - 2,
        rainProbPct: req.rainRisk ? 55 : 15,
        rainMm: req.rainRisk ? 0.8 : 0,
        windKmh: 18,
        summary: `${req.tempC - 1}°C`,
      },
      commuteRainRisk: req.rainRisk,
      effectiveTempC: req.tempC - 1,
    };

    const dayPool = cleanCopy.filter((g) => {
      if ((g.category === "shirt" || g.category === "polo_tee") && usedTops.has(g.id)) return false;
      if (g.category === "footwear" && anchorShoe && g.id !== anchorShoe.id && g.id !== secondShoe?.id) return false;
      if (anchorCoat && g.category === "outerwear" && g.id !== anchorCoat.id) return false;
      return true;
    });

    const ranked = generateRankedOutfits(dayPool, req.mode, synthWeather, affinityMap, lookbooks, {
      limit: 15,
      archivedFilter,
    });
    ranked.sort((a, b) => {
      const lbA = a.lookbookImage ? 8 : 0;
      const lbB = b.lookbookImage ? 8 : 0;
      const reuseA = a.garmentIds.filter((id) => usedIds.has(id)).length * 4.5;
      const reuseB = b.garmentIds.filter((id) => usedIds.has(id)).length * 4.5;
      const nonIronA = a.slots.baseTop.careLevel === "non_iron" ? 3 : 0;
      const nonIronB = b.slots.baseTop.careLevel === "non_iron" ? 3 : 0;
      return b.totalScore + lbB + reuseB + nonIronB - (a.totalScore + lbA + reuseA + nonIronA);
    });

    const pick = ranked[0];
    if (pick) {
      dailyOutfits.push({ day: req, outfit: pick });
      usedTops.add(pick.slots.baseTop.id);
      pick.garmentIds.forEach((id) => usedIds.add(id));
    }
  }

  const capsuleItems = cleanCopy.filter((g) => usedIds.has(g.id));
  return {
    capsuleItems,
    dailyOutfits,
    totalItemsCount: capsuleItems.length,
    reuseEfficiency:
      capsuleItems.length > 0 ? Math.round((dailyOutfits.length / capsuleItems.length) * 100) / 100 : 0,
  };
}

export function simulatePurchaseUnlock(
  allGarments: Garment[],
  hypothetical: Garment,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[]
) {
  const cfg = loadConfig();
  const cleanOwned = allGarments
    .filter(
      (g) =>
        g.status === "owned" ||
        (g.status === "incoming" && cfg.features.includeIncomingOrders)
    )
    .map((g) => ({ ...g, status: "owned" as const, laundryState: "clean_ready" as const }));

  const fallbackImg =
    hypothetical.category === "trousers"
      ? "/api/media/garments/cutouts/wish_mid_grey_flannel.webp"
      : "/api/media/garments/cutouts/ct_white_twill_classic.webp";

  const simItem: Garment = {
    ...hypothetical,
    id: "sim_candidate",
    status: "owned",
    laundryState: "clean_ready",
    cardImage: hypothetical.cardImage || fallbackImg,
    cutoutImage: hypothetical.cutoutImage || hypothetical.cardImage || fallbackImg,
  };
  const poolWithCandidate = [simItem, ...cleanOwned];

  const modes: DayMode[] = [
    "office_smart",
    "sharp_tailoring",
    "zero_iron_rush",
    "casual_weekend",
    "evening_drinks",
  ];
  const unlockedMap = new Map<string, ScoredOutfit>();

  // Dry calm benchmark weather so prospective seasonal/tailored purchases aren't skewed by a single rainy hour
  const simWeather: DailyForecastSummary = {
    ...weather,
    commuteRainRisk: false,
    effectiveTempC: Math.min(14, Math.max(8, weather.effectiveTempC)),
  };

  for (const m of modes) {
    const outfits = generateRankedOutfits(poolWithCandidate, m, simWeather, affinityMap, lookbooks, {
      limit: 36,
      lockedIds: ["sim_candidate"],
    });
    for (const o of outfits) {
      if (o.totalScore >= 85 && !unlockedMap.has(o.signatureHash)) {
        unlockedMap.set(o.signatureHash, o);
      }
    }
  }

  const unlocked = [...unlockedMap.values()].sort((a, b) => b.totalScore - a.totalScore);
  const ninetyPlus = unlocked.filter((o) => o.totalScore >= 90);
  const ninetyPlusCount = ninetyPlus.length;

  const similarOwned = cleanOwned.filter(
    (g) =>
      g.category === hypothetical.category &&
      g.colorFamily === hypothetical.colorFamily &&
      g.pattern === hypothetical.pattern &&
      g.fitSilhouette === hypothetical.fitSilhouette &&
      g.id !== hypothetical.id
  );

  // Pick 4 diverse sample outfits across different focal garments / modes
  const diverseSamples: ScoredOutfit[] = [];
  const seenFocal = new Set<string>();
  for (const o of unlocked) {
    if (diverseSamples.length >= 4) break;
    const focal =
      o.slots.blazer?.id ||
      o.slots.outerwear?.id ||
      o.slots.midLayer?.id ||
      o.slots.baseTop.id;
    const key = `${o.dayMode}:${focal}`;
    if (seenFocal.has(key)) continue;
    seenFocal.add(key);
    diverseSamples.push(o);
  }
  for (const o of unlocked) {
    if (diverseSamples.length >= 4) break;
    if (!diverseSamples.some((d) => d.signatureHash === o.signatureHash)) {
      diverseSamples.push(o);
    }
  }

  // Partner garments in your existing closet most elevated by this candidate (90+ pairings)
  const partnerCounts = new Map<string, { id: string; name: string; count: number }>();
  for (const o of ninetyPlus) {
    for (const p of [o.slots.blazer, o.slots.outerwear, o.slots.midLayer, o.slots.baseTop, o.slots.trousers]) {
      if (!p || p.id === "sim_candidate") continue;
      const cur = partnerCounts.get(p.id) || { id: p.id, name: p.name, count: 0 };
      cur.count += 1;
      partnerCounts.set(p.id, cur);
    }
  }
  const topElevatedPartners = [...partnerCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const projectedAnnualWears = Math.min(80, Math.max(4, Math.round(unlocked.length * 1.15 + ninetyPlusCount * 0.7)));
  const costEur = hypothetical.costEur || 150;
  const projectedCostPerWear = Math.round((costEur / projectedAnnualWears) * 100) / 100;

  const verdict: "strong_buy" | "selective_buy" | "skip_overlap" =
    similarOwned.length >= 2 || (ninetyPlusCount < 5 && projectedCostPerWear > 9)
      ? "skip_overlap"
      : ninetyPlusCount >= 14 && similarOwned.length === 0
        ? "strong_buy"
        : "selective_buy";

  return {
    candidateName: hypothetical.name,
    costEur,
    verdict,
    unlocked85Plus: unlocked.length,
    unlocked90Plus: ninetyPlusCount,
    projectedAnnualWears,
    projectedCostPerWear,
    similarOwned: similarOwned.map((g) => ({ id: g.id, name: g.name })),
    topElevatedPartners,
    topSampleOutfits: diverseSamples,
  };
}

export function analyzeClosetUtilizationAndOrphans(
  allGarments: Garment[],
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  archivedFilter?: ArchivedFilter
): ClosetAnalyticsReport {
  const cfg = loadConfig();
  const activeWearable = allGarments.filter(
    (g) =>
      g.category !== "accessory" &&
      (g.status === "owned" || (g.status === "incoming" && cfg.features.includeIncomingOrders))
  );

  // Clean synthetic pool so temporary laundry state doesn't falsely label a favorite shirt an "orphan"
  const cleanPool = activeWearable.map((g) => ({
    ...g,
    status: "owned" as const,
    laundryState: "clean_ready" as const,
  }));

  const dryMildWeather: DailyForecastSummary = {
    ...weather,
    commuteRainRisk: false,
    effectiveTempC: 11,
  };
  const warmSummerWeather: DailyForecastSummary = {
    ...weather,
    commuteRainRisk: false,
    effectiveTempC: 20,
  };

  interface AccStat {
    hashes85: Set<string>;
    hashes90: Set<string>;
    smart85: Set<string>;
    peakScore: number;
  }
  const stats = new Map<string, AccStat>();
  for (const g of activeWearable) {
    stats.set(g.id, {
      hashes85: new Set(),
      hashes90: new Set(),
      smart85: new Set(),
      peakScore: 0,
    });
  }

  const recordOutfit = (o: ScoredOutfit, isSmartMode: boolean) => {
    for (const gid of o.garmentIds) {
      const st = stats.get(gid);
      if (!st) continue;
      if (o.totalScore > st.peakScore) st.peakScore = o.totalScore;
      if (o.totalScore >= 85) {
        st.hashes85.add(o.signatureHash);
        if (isSmartMode) st.smart85.add(o.signatureHash);
      }
      if (o.totalScore >= 90) {
        st.hashes90.add(o.signatureHash);
      }
    }
  };

  // 1. Evaluate all pre-baked lookbooks + broad mode sweeps across the active closet
  const modeSweeps: { mode: DayMode; w: DailyForecastSummary; smart: boolean }[] = [
    { mode: "office_smart", w: dryMildWeather, smart: true },
    { mode: "zero_iron_rush", w: dryMildWeather, smart: true },
    { mode: "sharp_tailoring", w: dryMildWeather, smart: true },
    { mode: "evening_drinks", w: dryMildWeather, smart: true },
    { mode: "casual_weekend", w: dryMildWeather, smart: false },
    { mode: "casual_weekend", w: warmSummerWeather, smart: false },
  ];

  for (const sw of modeSweeps) {
    const ranked = generateRankedOutfits(cleanPool, sw.mode, sw.w, affinityMap, lookbooks, {
      limit: 120,
      archivedFilter,
      overrideWishlist: false,
    });
    for (const o of ranked) {
      recordOutfit(o, sw.smart);
    }
  }

  // Ensure every single garment gets at least a targeted check if broad cap pruned it
  for (const g of activeWearable) {
    const st = stats.get(g.id)!;
    if (st.hashes85.size === 0) {
      const probeMode: DayMode =
        !g.officeFriendly || g.subcategory === "joggers_shorts" || g.subcategory === "cargo_trousers"
          ? "casual_weekend"
          : "office_smart";
      const probeW = g.subcategory === "joggers_shorts" ? warmSummerWeather : dryMildWeather;
      const probed = generateRankedOutfits(cleanPool, probeMode, probeW, affinityMap, lookbooks, {
        limit: 16,
        lockedIds: [g.id],
        archivedFilter,
        overrideWishlist: false,
      });
      for (const o of probed) {
        recordOutfit(o, probeMode !== "casual_weekend");
      }
    }
  }

  // 2. Evaluate the 3 gap-filling bridge trousers (Mid-Grey Flannel, Stone Chino, Dark Brown Cavalry Twill)
  const bridgeSpecs: {
    presetKey: "mid_grey_flannel" | "stone_chino" | "brown_cavalry_twill";
    wishId: string;
    fallbackName: string;
    costEur: number;
    colorFamily: Garment["colorFamily"];
    primaryColor: string;
    L: number;
    subcategory: string;
    pattern: Garment["pattern"];
    warmth: number;
  }[] = [
    {
      presetKey: "mid_grey_flannel",
      wishId: "wish_mid_grey_flannel",
      fallbackName: "Mid-Grey S120s Straight Wool Flannels (€169)",
      costEur: 169,
      colorFamily: "grey",
      primaryColor: "mid grey flannel",
      L: 0.54,
      subcategory: "wool_flannel",
      pattern: "solid",
      warmth: 4,
    },
    {
      presetKey: "stone_chino",
      wishId: "wish_stone_chino",
      fallbackName: "Light Stone Straight Tailored Chinos (€120)",
      costEur: 120,
      colorFamily: "cream_stone",
      primaryColor: "warm stone taupe",
      L: 0.72,
      subcategory: "chinos",
      pattern: "solid",
      warmth: 2,
    },
    {
      presetKey: "brown_cavalry_twill",
      wishId: "wish_brown_cavalry_twill",
      fallbackName: "Dark Brown Wool Cavalry Twill Trousers (€225)",
      costEur: 225,
      colorFamily: "brown",
      primaryColor: "dark brown cavalry twill",
      L: 0.28,
      subcategory: "wool_flannel",
      pattern: "textured_weave",
      warmth: 4,
    },
  ];

  const rescueByGarment = new Map<string, OrphanRescueSuggestion>();
  const gapOpportunities: ClosetAnalyticsReport["gapOpportunities"] = [];

  for (const br of bridgeSpecs) {
    const existingWish = allGarments.find((x) => x.id === br.wishId);
    const cand: Garment = existingWish
      ? { ...existingWish, id: "sim_bridge", status: "owned", laundryState: "clean_ready" }
      : {
          id: "sim_bridge",
          name: br.fallbackName,
          brand: null,
          category: "trousers",
          subcategory: br.subcategory,
          primaryColor: br.primaryColor,
          colorFamily: br.colorFamily,
          dominantHex: "#808080",
          oklch: { L: br.L, C: 0.02, H: 230 },
          undertone: "neutral",
          value: "mid",
          swatches: [],
          pattern: br.pattern,
          fabric: "wool_flannel",
          fitSilhouette: "boot_friendly_straight_wide",
          sleeveType: "na",
          collarType: "na",
          careLevel: "low_crease",
          careTrack: "wool_trousers",
          formality: 4,
          warmth: br.warmth,
          rainSafe: true,
          suede: false,
          officeFriendly: true,
          status: "owned",
          laundryState: "clean_ready",
          wearsSinceWash: 0,
          maxWearsOverride: null,
          totalWears: 0,
          costEur: br.costEur,
          lastWornAt: null,
          stateChangedAt: null,
          readyAt: null,
          cardImage: "/api/media/garments/cards/wish_mid_grey_flannel.webp",
          cutoutImage: "/api/media/garments/cutouts/wish_mid_grey_flannel.webp",
          segmented: true,
          notes: "",
        };

    const poolWithBridge = [cand, ...cleanPool];
    const bridge90Hashes = new Set<string>();
    const perItem90Gain = new Map<string, number>();

    for (const m of ["office_smart", "sharp_tailoring", "evening_drinks", "zero_iron_rush"] as DayMode[]) {
      const outs = generateRankedOutfits(poolWithBridge, m, dryMildWeather, affinityMap, lookbooks, {
        limit: 36,
        lockedIds: ["sim_bridge"],
        archivedFilter,
        overrideWishlist: false,
      });
      for (const o of outs) {
        if (o.totalScore >= 90 && !bridge90Hashes.has(o.signatureHash)) {
          bridge90Hashes.add(o.signatureHash);
          for (const gid of o.garmentIds) {
            if (gid === "sim_bridge") continue;
            perItem90Gain.set(gid, (perItem90Gain.get(gid) || 0) + 1);
          }
        }
      }
    }

    let rescuedCount = 0;
    for (const [gid, extra] of perItem90Gain.entries()) {
      if (extra >= 2) rescuedCount += 1;
      const prevBest = rescueByGarment.get(gid);
      if (!prevBest || extra > prevBest.extra90Outfits) {
        rescueByGarment.set(gid, {
          presetKey: br.presetKey,
          label: br.fallbackName,
          extra90Outfits: extra,
        });
      }
    }

    gapOpportunities.push({
      presetKey: br.presetKey,
      name: br.fallbackName,
      costEur: br.costEur,
      totalNew90Outfits: bridge90Hashes.size,
      rescuedGarmentsCount: rescuedCount,
    });
  }

  // 3. Build Top Workhorses, CPW Metrics & Root-Cause Orphan Diagnostics
  const topWorkhorses = activeWearable
    .map((g) => {
      const st = stats.get(g.id)!;
      return {
        id: g.id,
        name: g.name,
        category: g.category,
        cutoutImage: g.cutoutImage,
        totalWears: g.totalWears,
        unlocked90Count: st.hashes90.size,
        unlocked85Count: st.hashes85.size,
        peakScore: st.peakScore,
      };
    })
    .sort((a, b) => b.unlocked90Count - a.unlocked90Count || b.unlocked85Count - a.unlocked85Count)
    .slice(0, 6);

  const cpwMetrics: CpwGarmentMetric[] = activeWearable
    .filter((g) => g.costEur !== null && g.costEur > 0)
    .map((g) => {
      const st = stats.get(g.id)!;
      const cost = g.costEur!;
      const realized = g.totalWears > 0 ? Math.round((cost / g.totalWears) * 100) / 100 : null;
      const projWears = Math.min(75, Math.max(4, Math.round(st.hashes85.size * 1.2 + st.hashes90.size * 0.8 + g.totalWears)));
      const projCpw = Math.round((cost / projWears) * 100) / 100;
      return {
        id: g.id,
        name: g.name,
        category: g.category,
        status: g.status,
        cutoutImage: g.cutoutImage,
        costEur: cost,
        totalWears: g.totalWears,
        realizedCpwEur: realized,
        projectedAnnualWears: projWears,
        projectedCpwEur: projCpw,
        unlocked90Count: st.hashes90.size,
      };
    })
    .sort((a, b) => (a.realizedCpwEur ?? a.projectedCpwEur) - (b.realizedCpwEur ?? b.projectedCpwEur));

  const orphanDiagnostics: OrphanDiagnosisItem[] = [];

  for (const g of activeWearable) {
    if (g.category === "footwear") continue;
    const st = stats.get(g.id)!;
    const u85 = st.hashes85.size;
    const u90 = st.hashes90.size;
    const smart85 = st.smart85.size;
    const rescue = rescueByGarment.get(g.id) || null;

    let reasonBadge = "";
    let severity: OrphanDiagnosisItem["severity"] | null = null;
    let explanation = "";

    // Priority 1: Smart/Tailored piece bottlenecked by missing mid-grey / stone / brown straight trousers
    if (
      g.officeFriendly &&
      g.category !== "trousers" &&
      u90 <= 2 &&
      rescue &&
      rescue.extra90Outfits >= 2
    ) {
      reasonBadge = "Trouser Palette Gap";
      severity = "gap_bottleneck";
      explanation = `Currently reaches 90+ in only ${u90} owned outfit${u90 === 1 ? "" : "s"} because your owned smart trousers skew dark navy/black/charcoal — adding ${rescue.label} unlocks +${rescue.extra90Outfits} new 90+ combinations.`;
    } else if (
      g.category === "trousers" &&
      g.fitSilhouette === "slim_tapered" &&
      u90 <= 2
    ) {
      reasonBadge = "Slim Hem vs. Chelsea Boot";
      severity = "fit_friction";
      explanation = `Slim-tapered ankle opening incurs a -3.5 pt silhouette penalty over Chelsea boot shafts; scores best with low-profile leather sneakers.`;
    } else if (
      g.category === "shirt" &&
      g.sleeveType === "short" &&
      u90 <= 2
    ) {
      reasonBadge = "Short-Sleeve Layering Ceiling";
      severity = "fit_friction";
      explanation = `Blocked under blazers, quarter-zips, and crewnecks by tailoring sleeve rules — reserved for solo warm-weather (>16°C) wear${rescue ? ` (+${rescue.extra90Outfits} combos with ${rescue.label})` : ""}.`;
    } else if (
      g.careLevel === "needs_iron" &&
      u90 <= 2 &&
      g.officeFriendly
    ) {
      reasonBadge = "Ironing Friction Gate";
      severity = "fit_friction";
      explanation = `Requires pressing after wash so it is automatically skipped on Zero-Iron Rush mornings${rescue && rescue.extra90Outfits >= 2 ? `; pairs into +${rescue.extra90Outfits} new 90+ looks with ${rescue.label}` : ""}.`;
    } else if (
      g.subcategory === "joggers_shorts"
    ) {
      reasonBadge = "Warm-Weather >=17°C Gate";
      severity = "seasonal_casual";
      explanation = `Gated out of cool Dublin commute days (<17°C) unless explicitly pinned via Style Today for summer or travel.`;
    } else if (
      !g.officeFriendly &&
      smart85 === 0 &&
      u90 <= 1
    ) {
      reasonBadge = !["solid", "textured_weave"].includes(g.pattern)
        ? "Weekend Graphic / Pattern"
        : "Casual Weekend Only";
      severity = "seasonal_casual";
      explanation = !["solid", "textured_weave"].includes(g.pattern)
        ? `Statement ${g.pattern.replace("_", " ")} piece excluded from weekday office/tailoring modes and requires solid neutral anchors.`
        : `Relaxed casual formality (F=${g.formality}/5) keeps it out of weekday office & evening tailoring rotation.`;
    } else if (u85 <= 2 && g.totalWears === 0) {
      reasonBadge = "Low Rotation Versatility";
      severity = "gap_bottleneck";
      explanation = `Matches only ${u85} high-scoring (85+) combinations across your current trouser and outerwear palette.`;
    }

    if (severity) {
      orphanDiagnostics.push({
        id: g.id,
        name: g.name,
        category: g.category,
        subcategory: g.subcategory,
        primaryColor: g.primaryColor,
        cutoutImage: g.cutoutImage,
        totalWears: g.totalWears,
        costEur: g.costEur,
        unlocked85Count: u85,
        unlocked90Count: u90,
        smartModes85Count: smart85,
        peakScore: st.peakScore,
        reasonBadge,
        severity,
        explanation,
        rescueSuggestion: rescue && rescue.extra90Outfits >= 2 ? rescue : null,
      });
    }
  }

  const sevRank = { gap_bottleneck: 0, fit_friction: 1, seasonal_casual: 2 };
  orphanDiagnostics.sort((a, b) => {
    if (sevRank[a.severity] !== sevRank[b.severity]) {
      return sevRank[a.severity] - sevRank[b.severity];
    }
    const rA = a.rescueSuggestion?.extra90Outfits || 0;
    const rB = b.rescueSuggestion?.extra90Outfits || 0;
    if (rA !== rB) return rB - rA;
    return a.unlocked90Count - b.unlocked90Count;
  });

  const wornAtLeastOnce = activeWearable.filter((g) => g.totalWears > 0).length;
  const totalLoggedWears = activeWearable.reduce((s, g) => s + g.totalWears, 0);
  const workhorse90Count = activeWearable.filter((g) => (stats.get(g.id)?.hashes90.size || 0) >= 6).length;
  const trackedInvestmentEur = Math.round(
    cpwMetrics.reduce((s, m) => s + m.costEur, 0) * 100
  ) / 100;
  const avgProjectedCpwEur =
    cpwMetrics.length > 0
      ? Math.round(
          (cpwMetrics.reduce((s, m) => s + (m.realizedCpwEur ?? m.projectedCpwEur), 0) /
            cpwMetrics.length) *
            100
        ) / 100
      : 0;

  return {
    summary: {
      totalActiveWearable: activeWearable.length,
      wornAtLeastOnce,
      unwornCount: activeWearable.length - wornAtLeastOnce,
      utilizationPct:
        activeWearable.length > 0
          ? Math.round((wornAtLeastOnce / activeWearable.length) * 1000) / 10
          : 0,
      totalLoggedWears,
      workhorse90Count,
      orphanOrConstrainedCount: orphanDiagnostics.length,
      pricedItemsCount: cpwMetrics.length,
      trackedInvestmentEur,
      avgProjectedCpwEur,
    },
    topWorkhorses,
    cpwMetrics,
    gapOpportunities: gapOpportunities.sort((a, b) => b.totalNew90Outfits - a.totalNew90Outfits),
    orphanDiagnostics,
  };
}

import crypto from "node:crypto";
import { loadConfig } from "../core/config";
import { getAllArchivedCombinations, getBudgetForGarment, LookbookEntry } from "../db";
import {
  areVisualTwins,
  buildTwinCanonicalMap,
  canonicalTwinId,
  computeTwinKeyFromIds,
  getShortCityName,
  isColdLayeringOuterwear,
  isCuffedCargoVsBootsVeto,
  isEveningAnchorOuterwear,
  isEveningBlockedOuterwear,
  isGreenBlazerVividPinkVeto,
  isMismatchedSuitTrousersVeto,
  oklchDeltaE,
  pickTripAnchorFootwear,
  pickTripAnchorOvercoat,
} from "./garment-rules";
import {
  formatOutfitPlusTitle,
  getStylePackStrategy,
  isBlazerGarment,
  isBottomGarment,
} from "./style-packs";
import {
  type ArchiveTasteSignals,
  computeArchiveTasteSignals,
  extractOutfitStyleFeatures,
} from "./taste-calibrator";
import { resolveStyleLane } from "../../shared/taste-lanes";
import { toMediaVersion } from "../../shared/media-url";
import type {
  ArchivedCombination,
  ArchivedFilter,
  ClosetAnalyticsReport,
  CpwGarmentMetric,
  DailyForecastSummary,
  DayMode,
  FocusedOutfitResolution,
  Garment,
  InventoryStatus,
  LaundryState,
  LookbookRenderMeta,
  OrphanDiagnosisItem,
  OrphanRescueSuggestion,
  OutfitSlots,
  ScoredOutfit,
  TripCapsulePlan,
  TripDayRequest,
} from "../../types";

export { computeTwinKeyFromIds, oklchDeltaE };

function compareSignatureHashAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function computeOutfitHash(slots: OutfitSlots): string {
  const key = [
    slots.baseTop.id,
    slots.midLayer?.id || "-",
    slots.blazer?.id || "-",
    slots.outerwear?.id || "-",
    slots.trousers?.id || "-",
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
  if (slots.trousers) {
    const trPat = slots.trousers.pattern === "pinstripe_chalk" ? "pinstripe_chalk" : "solid";
    parts.push(`tr:${slots.trousers.colorFamily}:${trPat}`);
  } else {
    parts.push(`onepiece:${slots.baseTop.subcategory}`);
  }
  return parts.join("|");
}

export function isOutfitArchived(
  signatureHash: string,
  garmentIds: string[],
  archived?: ArchivedFilter,
  twinMap?: Map<string, string>
): boolean {
  if (!archived || (archived.hashes.size === 0 && archived.twinKeys.size === 0)) {
    return false;
  }
  if (archived.hashes.has(signatureHash)) return true;
  return archived.twinKeys.has(computeTwinKeyFromIds(garmentIds, twinMap));
}

interface IndexedLookbook {
  id: string;
  filePath: string;
  version: string | null;
  renderMeta: LookbookRenderMeta | null;
}

interface LookbookIndex {
  byHash: Map<string, IndexedLookbook>;
  byExactSetKey: Map<string, IndexedLookbook>;
  byTwinSetKey: Map<string, IndexedLookbook>;
}

const lookbookIndexCache = new WeakMap<
  LookbookEntry[],
  { twinMap?: Map<string, string>; index: LookbookIndex }
>();

function getLookbookIndex(
  lookbooks: LookbookEntry[],
  twinMap?: Map<string, string>
): LookbookIndex {
  const cached = lookbookIndexCache.get(lookbooks);
  if (cached && cached.twinMap === twinMap) {
    return cached.index;
  }
  const byHash = new Map<string, IndexedLookbook>();
  const byExactSetKey = new Map<string, IndexedLookbook>();
  const byTwinSetKey = new Map<string, IndexedLookbook>();

  for (const lb of lookbooks) {
    const indexed: IndexedLookbook = {
      id: lb.id,
      filePath: lb.filePath,
      version: toMediaVersion(lb.createdAt),
      renderMeta: lb.renderMeta || null,
    };
    if (lb.signatureHash && !byHash.has(lb.signatureHash)) {
      byHash.set(lb.signatureHash, indexed);
    }
    const exactKey = lb.garmentIds.slice().sort().join("+");
    if (!byExactSetKey.has(exactKey)) {
      byExactSetKey.set(exactKey, indexed);
    }
    const twinKey = lb.garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
    if (!byTwinSetKey.has(twinKey)) {
      byTwinSetKey.set(twinKey, indexed);
    }
  }

  const index = { byHash, byExactSetKey, byTwinSetKey };
  lookbookIndexCache.set(lookbooks, { twinMap, index });
  return index;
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
  lookbooks: LookbookEntry[],
  twinMap?: Map<string, string>
): { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null {
  const idx = getLookbookIndex(lookbooks, twinMap);
  const byHashMatch = idx.byHash.get(signatureHash);
  if (byHashMatch) {
    return { entry: byHashMatch, matchType: "exact" };
  }
  const exactKey = garmentIds.slice().sort().join("+");
  const exactMatch = idx.byExactSetKey.get(exactKey);
  if (exactMatch) {
    return { entry: exactMatch, matchType: "exact" };
  }
  const twinKey = garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
  const twinMatch = idx.byTwinSetKey.get(twinKey);
  if (twinMatch) {
    return { entry: twinMatch, matchType: "semantic_twin" };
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
  archiveSignals?: ArchiveTasteSignals,
  twinMap?: Map<string, string>,
  allowPinFallback = false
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

  // --- STYLE-PACK & HARD VETOES ---
  const pack = getStylePackStrategy(cfg.userProfile?.stylePack);
  const shortsPinned = trousers ? lockedIds.has(trousers.id) : false;
  if (trousers?.subcategory === "joggers_shorts") {
    if (blazer || outerwear) return null;
    if (!shortsPinned && (mode !== "casual_weekend" || weather.effectiveTempC < 17)) return null;
  }
  if (!pack.passesWarmWeatherOnePieceGate(slots, weather.effectiveTempC, lockedIds)) {
    return null;
  }

  if (trousers) {
    const isEveningSmartDenim =
      mode === "evening_drinks" &&
      (trousers.subcategory === "jeans" || trousers.subcategory === "denim_skirt") &&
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
  }

  if (mode === "evening_drinks" && lockedIds.size === 0) {
    if (
      baseTop.subcategory === "graphic_tee" ||
      midLayer?.subcategory === "hoodie_sweatshirt" ||
      isEveningBlockedOuterwear(outerwear)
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
  if (mode === "sharp_tailoring" && !pack.passesSharpTailoringGate(slots, styleFeatures, lockedIds)) {
    return null;
  }
  if (!pack.passesSleeveLayeringGate(slots)) {
    return null;
  }
  if (midLayer) {
    if (midLayer.id === baseTop.id) return null;
    if (midLayer.subcategory === "hoodie_sweatshirt" && blazer) return null;
    if (
      baseTop.category === "dress_jumpsuit" &&
      midLayer.subcategory === "hoodie_sweatshirt" &&
      mode !== "casual_weekend"
    ) {
      return null;
    }
    if (
      baseTop.subcategory === "pique_polo" ||
      baseTop.subcategory === "overshirt" ||
      baseTop.subcategory === "knit_polo"
    ) {
      return null;
    }
    if (midLayer.subcategory === "knit_polo" && baseTop.category === "shirt") return null;
  }
  if (midLayer && blazer && midLayer.warmth >= 4) return null;

  // Don't pair sporty nylon bombers/windbreakers directly over formal dress shirts in office modes (tailored gilets ARE allowed!)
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
  if (isCuffedCargoVsBootsVeto(trousers, footwear)) return null;

  // Hard Colour Clash Blocks
  const hasPlum = allPieces.some((p) => p.colorFamily === "burgundy_plum");
  const hasGreen = allPieces.some((p) => p.colorFamily === "green" || p.colorFamily === "olive");
  if (hasPlum && hasGreen) return null;

  if (blazer?.colorFamily === "burgundy_plum") {
    const visibleInner = midLayer || baseTop;
    if (visibleInner.colorFamily === "navy") return null;
    if (visibleInner.colorFamily === "pink" && visibleInner.oklch.C > 0.085) return null;
  }
  if (
    isGreenBlazerVividPinkVeto(blazer, baseTop) ||
    (midLayer && isGreenBlazerVividPinkVeto(blazer, midLayer))
  ) {
    return null;
  }

  const tonalEval = pack.evaluateTonalColumnRule(slots);
  if (tonalEval.veto) return null;
  if (isMismatchedSuitTrousersVeto(blazer, trousers)) {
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

  if (
    activeRainRisk &&
    cfg.careBudgets.footwear?.blockSuedeInRain !== false &&
    footwear.suede &&
    !allowPinFallback
  ) {
    return null;
  }
  if (!pack.passesDelicateHemRainGate(slots, activeRainRisk, lockedIds)) {
    return null;
  }

  const whyItWorks: string[] = [];
  const cautions: string[] = [];

  // A. OKLCH Perceptual Color Harmony & Contrast (0..30)
  let colorScore = 21;
  const focalLayer = blazer || outerwear || midLayer || trousers || footwear;
  const lowerAnchor = trousers || baseTop;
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

  if (tonalEval.bonus > 0) {
    colorScore += tonalEval.bonus;
    if (tonalEval.why) whyItWorks.push(tonalEval.why);
  }

  if (
    blazer?.colorFamily === "burgundy_plum" &&
    blazer.pattern === "micro_houndstooth" &&
    baseTop.colorFamily === "white" &&
    lowerAnchor.colorFamily === "navy"
  ) {
    colorScore += 4;
    whyItWorks.push("Crisp white creates clean separation between your muted plum micro-houndstooth and deep navy trousers.");
  } else if (
    (outerwear?.pattern === "medium_houndstooth" ||
      (blazer?.pattern === "medium_houndstooth" && blazer.colorFamily === "multi")) &&
    baseTop.colorFamily === "green"
  ) {
    colorScore += 4;
    whyItWorks.push("Deep forest green acts as a rich British tailoring neutral against houndstooth.");
  } else if (
    blazer?.pattern === "medium_houndstooth" &&
    blazer.colorFamily === "multi" &&
    ["black", "white", "pink", "mid_blue", "light_blue", "charcoal"].includes(shownTop.colorFamily)
  ) {
    colorScore += 4;
    const topLabel = shownTop.primaryColor
      ? shownTop.primaryColor[0].toUpperCase() + shownTop.primaryColor.slice(1)
      : shownTop.colorFamily.replace(/_/g, " ");
    whyItWorks.push(`${topLabel} balances the crisp black-and-white houndstooth cleanly.`);
  } else if (
    footwear.colorFamily === "black" &&
    ["charcoal", "black", "navy", "grey"].includes(lowerAnchor.colorFamily)
  ) {
    colorScore += 2;
  } else if (
    footwear.colorFamily === "brown" &&
    ["grey", "navy", "cream_stone", "olive", "brown", "tan_camel"].includes(lowerAnchor.colorFamily)
  ) {
    colorScore += 3;
  }
  if (footwear.colorFamily === "brown" && lowerAnchor.colorFamily === "black") {
    colorScore -= 5;
  }
  if (mode === "evening_drinks") {
    const richEveningFamilies = ["black", "charcoal", "burgundy_plum", "navy", "green", "brown"];
    const hasDarkAnchor =
      richEveningFamilies.includes(shownTop.colorFamily) ||
      Boolean(blazer) ||
      isEveningAnchorOuterwear(outerwear);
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

  // C. 3-Slice Commute Thermal & Rain Fit (0..20)
  const shortCity = getShortCityName(cfg.location.city);
  const sliceTemp =
    mode === "evening_drinks"
      ? (weather.eveningReturn?.feelsLikeC ?? weather.effectiveTempC)
      : weather.effectiveTempC;
  const targetTemp = sliceTemp - cfg.location.thermalOffsetC;
  const outfitWarmthPoints = pack.computeOutfitWarmthPoints(slots, targetTemp);

  const idealWarmth =
    targetTemp <= 4 ? 10.5 : targetTemp <= 8 ? 8.2 : targetTemp <= 12 ? 6.6 : targetTemp <= 16 ? 5.2 : 3.8;
  const warmthDiff = Math.abs(outfitWarmthPoints - idealWarmth);
  let weatherScore = Math.max(6, Math.round(20 - warmthDiff * 2.4));

  if (activeRainRisk) {
    const outerShell = outerwear || blazer;
    if (outerShell?.rainSafe) {
      weatherScore = Math.min(20, weatherScore + 2);
      whyItWorks.push(`Rain-ready outer layer and leather boots handle ${shortCity} shower risk.`);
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
  if (trousers?.subcategory === "joggers_shorts" && weather.effectiveTempC < 16) {
    cautions.push("Warm-weather shorts styling — ideal for summer, travel, or warm sunny afternoons.");
  }

  // E. Silhouette, Hemline-to-Footwear & Layering Mechanics (0..10)
  const silEval = pack.scoreSilhouetteAndProportions(slots, mode);
  const mechScore = silEval.score;
  whyItWorks.push(...silEval.whys);
  cautions.push(...silEval.cautions);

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

  const verifiedLb = findVerifiedLookbook(garmentIds, signatureHash, lookbooks, twinMap);
  const lookbookImage = verifiedLb?.entry.filePath || null;
  const lookbookMatchType = verifiedLb?.matchType || null;
  const lookbookId = verifiedLb?.entry.id || null;
  const lookbookVersion = verifiedLb?.entry.version || null;
  const lookbookRenderMeta = verifiedLb?.entry.renderMeta || null;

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
    lookbookId,
    lookbookVersion,
    lookbookRenderMeta,
  };
}

function assignSlotsFromResolvedGarments(resolved: Garment[]): OutfitSlots | null {
  const trousers = resolved.find((g) => isBottomGarment(g)) || null;
  const onePiece = resolved.find((g) => g.category === "dress_jumpsuit") || null;
  const footwear = resolved.find((g) => g.category === "footwear");
  if ((!trousers && !onePiece) || !footwear) return null;

  const blazer = resolved.find((g) => isBlazerGarment(g)) || null;
  const outerwear =
    resolved.find(
      (g) => g.category === "outerwear" || g.subcategory === "overshirt"
    ) || null;

  if (onePiece && !trousers) {
    const extraMid =
      resolved.find(
        (g) =>
          g.id !== onePiece.id &&
          g.id !== footwear.id &&
          g.id !== blazer?.id &&
          g.id !== outerwear?.id
      ) || null;
    return { baseTop: onePiece, midLayer: extraMid, blazer, outerwear, trousers: null, footwear };
  }
  if (!trousers) return null;

  // Determine baseTop and optional midLayer (including waistcoat layers) among remaining upper-body garments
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

/**
 * Reconstruct exact OutfitSlots from a pre-baked LookbookEntry (substituting a clean visual twin
 * if a white shirt/tee in the lookbook is currently in the hamper!).
 */
function reconstructSlotsFromLookbook(
  lb: LookbookEntry,
  eligibleById: Map<string, Garment>,
  eligiblePool: Garment[],
  twinMap?: Map<string, string>
): OutfitSlots | null {
  const resolved: Garment[] = [];
  for (const rawId of lb.garmentIds) {
    let g = eligibleById.get(rawId);
    if (!g) {
      // Check if an identical clean visual twin is available in the pool
      g = eligiblePool.find((cand) => areVisualTwins(rawId, cand.id, twinMap));
    }
    if (!g) return null;
    resolved.push(g);
  }

  return assignSlotsFromResolvedGarments(resolved);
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
    allowPinFallback?: boolean;
    inspectHash?: string;
    onInspectHash?: (hit: {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null) => void;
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

  const twinMap = buildTwinCanonicalMap(allGarments);
  const pool = filterEligibleGarments(allGarments, mode, options.overrideWishlist);
  for (const lid of lockedSet) {
    if (!pool.some((p) => p.id === lid)) {
      const found = allGarments.find((g) => g.id === lid);
      if (found) pool.push(found);
    }
  }
  const poolById = new Map(pool.map((g) => [g.id, g]));
  const allowPinFallback = Boolean(options.allowPinFallback && lockedSet.size > 0);

  const scoredByHash = new Map<string, ScoredOutfit>();

  // 1. Always evaluate EVERY eligible pre-baked lookbook directly first so zero pre-baked outfits get pruned!
  for (const lb of lookbooks) {
    const slots = reconstructSlotsFromLookbook(lb, poolById, pool, twinMap);
    if (!slots) continue;
    const candidate = scoreOutfitCandidate(
      slots,
      mode,
      weather,
      affinityMap,
      lookbooks,
      lockedSet,
      archiveSignals,
      twinMap,
      allowPinFallback && lockedSet.has(slots.footwear.id)
    );
    if (
      candidate &&
      !excludeHashes.has(candidate.signatureHash) &&
      !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
    ) {
      scoredByHash.set(candidate.signatureHash, candidate);
    }
  }

  // 2. Combinatorial search across balanced shirts, polos/tees, dresses, knitwear, blazers, coats & bottoms
  const shirts = pool.filter((g) => g.category === "shirt" && g.subcategory !== "overshirt");
  const polosAndTees = pool.filter((g) => g.category === "polo_tee" || g.subcategory === "knit_polo");
  const midLayers = pool.filter(
    (g) => (g.category === "knitwear" && g.subcategory !== "knit_polo") || g.subcategory === "waistcoat"
  );
  const blazers = pool.filter((g) => isBlazerGarment(g));
  const outerwears = pool.filter((g) => g.category === "outerwear" || g.subcategory === "overshirt");
  const trousersList = pool.filter((g) => isBottomGarment(g));
  const dressesList = pool.filter((g) => g.category === "dress_jumpsuit");
  const footwearList = pool.filter((g) => g.category === "footwear");

  const prioritizeLocked = (arr: Garment[], cap: number) => {
    const pinned = arr.filter((g) => lockedSet.has(g.id));
    const rest = arr.filter((g) => !lockedSet.has(g.id));
    return [...pinned, ...rest].slice(0, Math.max(cap, pinned.length));
  };

  // Balanced baseTop pool: never let polo_tee starve dress shirts!
  // Allow standalone knitwear tops when a closet has 0 shirts/polos, or on an explicit UI Style pin fallback.
  const soloKnitTops =
    shirts.length === 0 && polosAndTees.length === 0
      ? midLayers.filter((m) => m.subcategory !== "waistcoat")
      : allowPinFallback
        ? midLayers.filter((m) => m.subcategory !== "waistcoat" && lockedSet.has(m.id))
        : [];
  const topCandidates = [
    ...prioritizeLocked(shirts, 16),
    ...prioritizeLocked(polosAndTees, 14),
    ...prioritizeLocked(soloKnitTops, 10),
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
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          layerCombos.push({ mid: m, blz: null, out: o });
        }
      }
    }

    for (const top of topCandidates) {
      for (const tr of trCandidates) {
        for (const lc of layerCombos) {
          if (top.category === "knitwear" && lc.mid) continue;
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
              archiveSignals,
              twinMap,
              allowPinFallback && lockedSet.has(shoe.id)
            );
            if (
              candidate &&
              !excludeHashes.has(candidate.signatureHash) &&
              !scoredByHash.has(candidate.signatureHash) &&
              !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
            ) {
              scoredByHash.set(candidate.signatureHash, candidate);
            }
          }
        }
      }
    }
  }

  // 3. One-piece combinatorial search (dresses & jumpsuits + footwear + optional cardigan/blazer/coat)
  if (dressesList.length && shoeCandidates.length) {
    const dressCandidates = prioritizeLocked(dressesList, 18);
    const onePieceLayers: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
      { mid: null, blz: null, out: null },
    ];
    for (const b of blazers) {
      onePieceLayers.push({ mid: null, blz: b, out: null });
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          onePieceLayers.push({ mid: null, blz: b, out: o });
        }
      }
    }
    for (const o of outerwears) {
      onePieceLayers.push({ mid: null, blz: null, out: o });
    }
    for (const m of prioritizeLocked(
      midLayers.filter((x) => x.subcategory !== "waistcoat" && x.warmth <= 4),
      10
    )) {
      onePieceLayers.push({ mid: m, blz: null, out: null });
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          onePieceLayers.push({ mid: m, blz: null, out: o });
        }
      }
    }

    for (const dress of dressCandidates) {
      for (const lc of onePieceLayers) {
        if (lockedSet.size > 0) {
          const branchIds = [dress.id, lc.mid?.id, lc.blz?.id, lc.out?.id];
          const ok = [...lockedSet].every(
            (lid) => branchIds.includes(lid) || shoeCandidates.some((s) => s.id === lid)
          );
          if (!ok) continue;
        }
        for (const shoe of shoeCandidates) {
          const candidate = scoreOutfitCandidate(
            {
              baseTop: dress,
              midLayer: lc.mid,
              blazer: lc.blz,
              outerwear: lc.out,
              trousers: null,
              footwear: shoe,
            },
            mode,
            weather,
            affinityMap,
            lookbooks,
            lockedSet,
            archiveSignals,
            twinMap,
            allowPinFallback && lockedSet.has(shoe.id)
          );
          if (
            candidate &&
            !excludeHashes.has(candidate.signatureHash) &&
            !scoredByHash.has(candidate.signatureHash) &&
            !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
          ) {
            scoredByHash.set(candidate.signatureHash, candidate);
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
    const scoreDiff = b.totalScore - a.totalScore;
    if (scoreDiff !== 0) return scoreDiff;
    const aExact = a.lookbookMatchType === "exact" ? 1 : 0;
    const bExact = b.lookbookMatchType === "exact" ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return compareSignatureHashAsc(a.signatureHash, b.signatureHash);
  });

  const diverse: ScoredOutfit[] = [];
  const usedTopTr = new Map<string, number>();
  const usedLookbooks = new Set<string>();
  let skippedInspectByDiversity = false;

  for (const item of scored) {
    if (diverse.length >= limit) break;
    // Never show the exact same lookbook photo twice in the same list!
    if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) {
      if (options.inspectHash && item.signatureHash === options.inspectHash) {
        skippedInspectByDiversity = true;
      }
      continue;
    }

    const focalKey = item.slots.blazer?.id || item.slots.midLayer?.id || item.slots.outerwear?.id || "solo";
    const bottomKey = item.slots.trousers ? item.slots.trousers.id : `1p:${item.slots.baseTop.id}`;
    const topTrKey = `${item.slots.baseTop.colorFamily}::${bottomKey}::${focalKey}`;
    if ((usedTopTr.get(topTrKey) || 0) >= 1 && lockedSet.size === 0) {
      if (options.inspectHash && item.signatureHash === options.inspectHash) {
        skippedInspectByDiversity = true;
      }
      continue;
    }

    diverse.push(item);
    if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
    usedTopTr.set(topTrKey, (usedTopTr.get(topTrKey) || 0) + 1);
  }

  if (diverse.length < limit) {
    for (const item of scored) {
      if (diverse.length >= limit) break;
      if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) {
        if (options.inspectHash && item.signatureHash === options.inspectHash) {
          skippedInspectByDiversity = true;
        }
        continue;
      }
      if (!diverse.some((d) => d.signatureHash === item.signatureHash)) {
        diverse.push(item);
        if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
      }
    }
  }

  if (diverse.length === 0 && allowPinFallback && mode !== "casual_weekend") {
    return generateRankedOutfits(allGarments, "casual_weekend", weather, affinityMap, lookbooks, options);
  }

  if (options.inspectHash && options.onInspectHash) {
    const totalIdx = scored.findIndex((s) => s.signatureHash === options.inspectHash);
    if (totalIdx < 0) {
      options.onInspectHash(null);
    } else if (diverse.some((d) => d.signatureHash === options.inspectHash)) {
      options.onInspectHash({
        outfit: scored[totalIdx],
        inResult: true,
        reason: "in_board",
        totalScoredRank: totalIdx + 1,
      });
    } else {
      options.onInspectHash({
        outfit: scored[totalIdx],
        inResult: false,
        reason: skippedInspectByDiversity ? "diversity_skipped" : "outside_top_limit",
        totalScoredRank: totalIdx + 1,
      });
    }
  }

  return diverse;
}

export interface KnownOutfitComboRef {
  signatureHash: string | null;
  garmentIds: string[];
  title?: string;
  dayMode?: DayMode;
  filePath?: string | null;
  createdAt?: string | null;
}

const MODE_PROBE_ORDER: DayMode[] = [
  "office_smart",
  "casual_weekend",
  "sharp_tailoring",
  "evening_drinks",
  "zero_iron_rush",
];

function isBlockingLaundryForMode(garment: Garment, mode: DayMode): boolean {
  if (
    garment.laundryState === "in_hamper" ||
    garment.laundryState === "hang_drying" ||
    garment.laundryState === "dry_clean_queue" ||
    garment.laundryState === "airing_rest"
  ) {
    return true;
  }
  return mode === "zero_iron_rush" && garment.laundryState === "needs_ironing";
}

/**
 * Resolves an explicit `?outfit=<signatureHash>` link that did not appear in the
 * current Top-N `todayOutfits` board (ranking overflow, diversity skip, archive,
 * laundry state, scope toggle, pin mismatch, or mode/weather veto).
 */
export function resolveFocusedOutfit(
  focusHash: string,
  todayOutfits: ScoredOutfit[],
  allGarments: Garment[],
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[],
  archivedFilter: ArchivedFilter,
  options: {
    limit?: number;
    lockedIds?: string[];
    knownCombos?: KnownOutfitComboRef[];
    overrideWishlist?: boolean;
  } = {}
): FocusedOutfitResolution {
  if (todayOutfits.some((o) => o.signatureHash === focusHash)) {
    return { signatureHash: focusHash, status: "in_board", outfit: null };
  }

  const arch = archivedCombinations.find((a) => a.signatureHash === focusHash);
  if (arch) {
    return {
      signatureHash: focusHash,
      status: "archived",
      outfit: null,
      title: arch.title || undefined,
      lookbookImage: arch.lookbookImage || null,
      reason: arch.reason
        ? `This outfit is in your Archived Queue (${arch.reason}).`
        : "This outfit is in your Archived Queue.",
    };
  }
  if (archivedFilter.hashes.has(focusHash)) {
    return {
      signatureHash: focusHash,
      status: "archived",
      outfit: null,
      reason: "This outfit is in your Archived Queue.",
    };
  }

  const allById = new Map(allGarments.map((g) => [g.id, g]));
  const twinMap = buildTwinCanonicalMap(allGarments);
  const cfg = loadConfig();
  const lockedIds = options.lockedIds || [];
  const lockedSet = new Set(lockedIds);
  const limit = options.limit ?? 75;
  const allowWishlist = options.overrideWishlist ?? cfg.features.wishlistPreview;

  const combinedRefs: KnownOutfitComboRef[] = [
    ...lookbooks.map((lb) => ({
      signatureHash: lb.signatureHash,
      garmentIds: lb.garmentIds,
      title: lb.title,
      filePath: lb.filePath,
      createdAt: lb.createdAt ?? null,
    })),
    ...(options.knownCombos || []),
  ];

  let known: KnownOutfitComboRef | null = null;
  for (const entry of combinedRefs) {
    if (entry.signatureHash === focusHash) {
      known = entry;
      break;
    }
    if (!entry.signatureHash && entry.garmentIds.length > 0) {
      const resolvedForHash = entry.garmentIds
        .map((id) => allById.get(id))
        .filter((g): g is Garment => Boolean(g));
      if (resolvedForHash.length === entry.garmentIds.length) {
        const candidateSlots = assignSlotsFromResolvedGarments(resolvedForHash);
        if (candidateSlots && computeOutfitHash(candidateSlots) === focusHash) {
          known = entry;
          break;
        }
      }
    }
  }

  if (known) {
    const verifiedLb = known.filePath
      ? null
      : findVerifiedLookbook(known.garmentIds, focusHash, lookbooks, twinMap);
    const knownLookbookImage = known.filePath || verifiedLb?.entry.filePath || null;
    const knownLookbookVersion = known.filePath
      ? toMediaVersion(known.createdAt)
      : verifiedLb?.entry.version || null;

    if (isOutfitArchived(focusHash, known.garmentIds, archivedFilter, twinMap)) {
      return {
        signatureHash: focusHash,
        status: "archived",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "Matches a twin combination in your Archived Queue.",
      };
    }

    const resolved: Garment[] = [];
    let missingAny = known.garmentIds.length === 0;
    for (const gid of known.garmentIds) {
      const found = allById.get(gid);
      if (!found) {
        missingAny = true;
        break;
      }
      resolved.push(found);
    }
    if (missingAny) {
      return {
        signatureHash: focusHash,
        status: "not_found",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "One or more garments in this outfit are no longer in your closet.",
      };
    }

    const blockingLaundry = resolved.filter((g) => isBlockingLaundryForMode(g, mode));
    if (blockingLaundry.length > 0) {
      const blockingGarments: Array<{
        id: string;
        name: string;
        laundryState: LaundryState;
        status: InventoryStatus;
      }> = blockingLaundry.map((g) => ({
        id: g.id,
        name: g.name,
        laundryState: g.laundryState,
        status: g.status,
      }));
      return {
        signatureHash: focusHash,
        status: "in_laundry",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        blockingGarments,
        reason: `Currently unavailable: ${blockingLaundry
          .map((g) => `${g.name} (${g.laundryState.replace(/_/g, " ")})`)
          .join(", ")}.`,
      };
    }

    const blockingScope = resolved.filter(
      (g) =>
        g.category === "accessory" ||
        (g.status === "incoming" && !cfg.features.includeIncomingOrders) ||
        (g.status === "wishlist" && !allowWishlist)
    );
    if (blockingScope.length > 0) {
      const blockingGarments = blockingScope.map((g) => ({
        id: g.id,
        name: g.name,
        laundryState: g.laundryState,
        status: g.status,
      }));
      return {
        signatureHash: focusHash,
        status: "inactive_scope",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        blockingGarments,
        reason: `Hidden by active SCOPE filters (${blockingScope
          .map((g) => `${g.name}: ${g.status}`)
          .join(", ")}).`,
      };
    }

    if (lockedIds.length > 0 && lockedIds.some((id) => !known!.garmentIds.includes(id))) {
      return {
        signatureHash: focusHash,
        status: "pin_mismatch",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "Excluded by your currently pinned garment filter.",
      };
    }

    const slots = assignSlotsFromResolvedGarments(resolved);
    if (!slots) {
      return {
        signatureHash: focusHash,
        status: "not_found",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "This outfit could not be reconstructed from current garment categories.",
      };
    }

    const archiveSignals =
      cfg.tasteProfile?.includeArchiveSignals !== false
        ? computeArchiveTasteSignals(allGarments, archivedCombinations)
        : undefined;
    const allowPinFallback = lockedSet.size > 0;
    const failsZeroIronCare =
      mode === "zero_iron_rush" && resolved.some((g) => g.careLevel === "needs_iron");
    const scored = failsZeroIronCare
      ? null
      : scoreOutfitCandidate(
          slots,
          mode,
          weather,
          affinityMap,
          lookbooks,
          lockedSet,
          archiveSignals,
          twinMap,
          allowPinFallback && lockedSet.has(slots.footwear.id)
        );

    if (!scored) {
      const candidateModes = Array.from(
        new Set([known.dayMode, ...MODE_PROBE_ORDER].filter((m): m is DayMode => Boolean(m && m !== mode)))
      );
      let suggestedMode: DayMode | undefined;
      for (const probeMode of candidateModes) {
        const probeIronBlocked =
          probeMode === "zero_iron_rush" &&
          resolved.some((g) => g.laundryState === "needs_ironing" || g.careLevel === "needs_iron");
        if (probeIronBlocked) continue;
        if (
          scoreOutfitCandidate(
            slots,
            probeMode,
            weather,
            affinityMap,
            lookbooks,
            new Set(),
            archiveSignals,
            twinMap,
            false
          ) !== null
        ) {
          suggestedMode = probeMode;
          break;
        }
      }

      return {
        signatureHash: focusHash,
        status: "mode_or_weather_veto",
        outfit: null,
        title: known.title || formatOutfitPlusTitle(slots),
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        ...(suggestedMode ? { suggestedMode } : {}),
        reason: suggestedMode
          ? `Filtered by current mode or weather rules — available under ${suggestedMode.replace(/_/g, " ").toUpperCase()}.`
          : "Filtered out by current mode or weather rules (rain suede shield, formality, or warmth).",
      };
    }

    let inspected: {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds,
      archivedFilter,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        inspected = hit;
      },
    });
    const hit = inspected as {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null;

    if (hit) {
      if (hit.reason === "in_board") {
        return { signatureHash: focusHash, status: "in_board", outfit: null };
      }
      return {
        signatureHash: focusHash,
        status: hit.reason,
        outfit: hit.outfit,
        totalScoredRank: hit.totalScoredRank,
        reason:
          hit.reason === "diversity_skipped"
            ? "Skipped by the board's diversity/duplicate-photo filter."
            : `Ranked #${hit.totalScoredRank} (outside Top ${limit} board).`,
      };
    }

    return {
      signatureHash: focusHash,
      status: "outside_top_limit",
      outfit: scored,
      reason: `Ranked outside the Top ${limit} board for this mode.`,
    };
  }

  let combHit: {
    outfit: ScoredOutfit;
    inResult: boolean;
    reason: "in_board" | "diversity_skipped" | "outside_top_limit";
    totalScoredRank: number;
  } | null = null;
  generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
    limit,
    lockedIds,
    archivedFilter,
    overrideWishlist: options.overrideWishlist,
    allowPinFallback: lockedIds.length > 0,
    inspectHash: focusHash,
    onInspectHash: (hit) => {
      combHit = hit;
    },
  });
  const directCombHit = combHit as {
    outfit: ScoredOutfit;
    inResult: boolean;
    reason: "in_board" | "diversity_skipped" | "outside_top_limit";
    totalScoredRank: number;
  } | null;
  if (directCombHit) {
    if (directCombHit.inResult) {
      return { signatureHash: focusHash, status: "in_board", outfit: null };
    }
    return {
      signatureHash: focusHash,
      status: directCombHit.reason,
      outfit: directCombHit.outfit,
      totalScoredRank: directCombHit.totalScoredRank,
      reason:
        directCombHit.reason === "diversity_skipped"
          ? "Skipped by the board's diversity/duplicate-photo filter."
          : `Ranked #${directCombHit.totalScoredRank} (outside Top ${limit} board).`,
    };
  }

  if (lockedIds.length > 0) {
    let unpinnedHit: { outfit: ScoredOutfit } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds: [],
      archivedFilter,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback: false,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        unpinnedHit = hit;
      },
    });
    const matchedUnpinned = unpinnedHit as { outfit: ScoredOutfit } | null;
    if (matchedUnpinned) {
      return {
        signatureHash: focusHash,
        status: "pin_mismatch",
        outfit: null,
        title: formatOutfitPlusTitle(matchedUnpinned.outfit.slots),
        reason: "Excluded by your currently pinned garment filter.",
      };
    }
  }

  if (archivedFilter.twinKeys.size > 0) {
    let unarchivedHit: { outfit: ScoredOutfit } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds: [],
      archivedFilter: undefined,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback: false,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        unarchivedHit = hit;
      },
    });
    const matchedUnarchived = unarchivedHit as { outfit: ScoredOutfit } | null;
    if (matchedUnarchived) {
      return {
        signatureHash: focusHash,
        status: "archived",
        outfit: null,
        title: formatOutfitPlusTitle(matchedUnarchived.outfit.slots),
        reason: "Matches a twin combination in your Archived Queue.",
      };
    }
  }

  return {
    signatureHash: focusHash,
    status: "not_found",
    outfit: null,
    reason: "This outfit link could not be found in your current wardrobe.",
  };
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

    let effectiveMode: DayMode = mode;
    let picks = generateRankedOutfits(simPool, mode, dayWeather, affinityMap, lookbooks, {
      limit: 8,
      excludeHashes: usedHashes,
      archivedFilter,
    });
    if (picks.length === 0 && mode !== "casual_weekend") {
      const casualFallback = generateRankedOutfits(
        simPool,
        "casual_weekend",
        dayWeather,
        affinityMap,
        lookbooks,
        {
          limit: 8,
          excludeHashes: usedHashes,
          archivedFilter,
        }
      );
      if (casualFallback.length > 0) {
        picks = casualFallback;
        effectiveMode = "casual_weekend";
      }
    }
    const chosen =
      picks.find((p) => !p.lookbookImage || !usedLookbooks.has(p.lookbookImage)) || picks[0] || null;
    plan.push({ day: dayWeather, mode: effectiveMode, outfit: chosen });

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

  const anchorShoe = pickTripAnchorFootwear(cleanCopy, anyRain)!;
  const secondShoe = cleanCopy.find(
    (g) => g.category === "footwear" && g.id !== anchorShoe?.id && (!anyRain || g.rainSafe)
  );
  const anchorCoat = avgTemp <= 12 ? pickTripAnchorOvercoat(cleanCopy) || null : null;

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
      if (
        (g.category === "shirt" || g.category === "polo_tee" || g.category === "dress_jumpsuit") &&
        usedTops.has(g.id)
      ) {
        return false;
      }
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
      const scoreDiff =
        b.totalScore + lbB + reuseB + nonIronB - (a.totalScore + lbA + reuseA + nonIronA);
      if (scoreDiff !== 0) return scoreDiff;
      const aExact = a.lookbookMatchType === "exact" ? 1 : 0;
      const bExact = b.lookbookMatchType === "exact" ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return compareSignatureHashAsc(a.signatureHash, b.signatureHash);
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
    hypothetical.category === "trousers" || hypothetical.category === "skirt"
      ? "/placeholders/mid_grey_flannel.webp"
      : "/placeholders/white_dress_shirt.webp";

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
  const simTempC = Math.min(14, Math.max(8, weather.effectiveTempC));
  const simWeather: DailyForecastSummary = {
    ...weather,
    commuteRainRisk: false,
    effectiveTempC: simTempC,
    eveningReturn: {
      ...weather.eveningReturn,
      tempC: simTempC,
      feelsLikeC: simTempC,
      rainProbPct: 0,
      rainMm: 0,
    },
  };

  for (const m of modes) {
    const outfits = generateRankedOutfits(poolWithCandidate, m, simWeather, affinityMap, lookbooks, {
      limit: 36,
      lockedIds: ["sim_candidate"],
    });
    for (const o of outfits) {
      if (o.totalScore >= 85) {
        const prev = unlockedMap.get(o.signatureHash);
        if (!prev || o.totalScore > prev.totalScore) {
          unlockedMap.set(o.signatureHash, o);
        }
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
    eveningReturn: {
      ...weather.eveningReturn,
      tempC: 11,
      feelsLikeC: 11,
      rainProbPct: 0,
      rainMm: 0,
    },
  };
  const warmSummerWeather: DailyForecastSummary = {
    ...weather,
    commuteRainRisk: false,
    effectiveTempC: 20,
    eveningReturn: {
      ...weather.eveningReturn,
      tempC: 20,
      feelsLikeC: 20,
      rainProbPct: 0,
      rainMm: 0,
    },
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

  // 2. Evaluate the 3 style-pack gap-filling Capsule Bridge archetypes
  const pack = getStylePackStrategy(cfg.userProfile?.stylePack);
  const bridgeSpecs = pack.getBridgeArchetypes();

  const rescueByGarment = new Map<string, OrphanRescueSuggestion>();
  const gapOpportunities: ClosetAnalyticsReport["gapOpportunities"] = [];

  for (const br of bridgeSpecs) {
    const existingWish = allGarments.find(
      (x) =>
        x.status === "wishlist" &&
        x.category === br.category &&
        x.colorFamily === br.colorFamily &&
        x.subcategory === br.subcategory
    );
    const placeholderImg = br.placeholderImg;
    const cand: Garment = existingWish
      ? { ...existingWish, id: "sim_bridge", status: "owned", laundryState: "clean_ready" }
      : {
          id: "sim_bridge",
          name: br.fallbackName,
          brand: null,
          category: br.category,
          subcategory: br.subcategory,
          primaryColor: br.primaryColor,
          colorFamily: br.colorFamily,
          dominantHex: "#808080",
          oklch: { L: br.L, C: 0.02, H: 230 },
          undertone: "neutral",
          value: "mid",
          swatches: [],
          pattern: br.pattern,
          fabric: br.fabric,
          fitSilhouette: br.fitSilhouette,
          sleeveType: br.category === "blazer_suit" || br.category === "outerwear" ? "long" : "na",
          collarType: "na",
          careLevel: "low_crease",
          careTrack: br.careTrack,
          formality: br.formality,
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
          cardImage: placeholderImg,
          cutoutImage: placeholderImg,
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

    const diag = pack.diagnoseOrphanGarment({
      garment: g,
      u85,
      u90,
      smart85,
      rescue,
      city: cfg.location.city,
    });

    if (diag) {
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
        reasonBadge: diag.reasonBadge,
        severity: diag.severity,
        explanation: diag.explanation,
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

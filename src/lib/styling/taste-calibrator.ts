import crypto from "node:crypto";
import path from "node:path";
import {
  getDataDir,
  getMediaCacheRootDir,
  isMultiUserInitialized,
  loadGlobalConfig,
} from "../core/config";
import { statIsFile } from "../core/stat-cache";
import {
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getCalibrationRevision,
  getDbRevision,
  getRawTasteCalibrationStats,
  type LookbookEntry,
} from "../db";
import { normalizeMediaRelPath } from "../core/media-store";
import { toMediaVersion } from "../../shared/media-url";
import { getCurrentTenant } from "../core/tenant-context";
import {
  buildTwinCanonicalMap,
  computeTwinKeyFromIds,
  isEveningAnchorOuterwear,
  isEveningBlockedOuterwear,
} from "./garment-rules";
import type {
  ArchivedCombination,
  CalibrationDecisionSummary,
  CalibrationLaneId,
  CalibrationLaneOverview,
  CalibrationOverviewPayload,
  FormalityBucketId,
  FormalityBucketSummary,
  FormalityCombinationAudit,
  Garment,
  LaneTasteWeights,
  OutfitStyleFeatures,
  StyleLaneId,
  TasteCalibrationCandidate,
  TasteCalibrationDuel,
  TasteDuelChoice,
  TasteProfileConfig,
} from "../../types";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  STYLE_LANE_IDS,
} from "../../shared/taste-lanes";

const BUCKET_META: Record<
  FormalityBucketId,
  { label: string; description: string }
> = {
  sharp_tailoring: {
    label: "Sharp Tailoring",
    description: "Structured blazers/overcoats with dress shirts, trousers & leather boots (low spread)",
  },
  smart_casual_tailoring: {
    label: "Smart-Casual Tailoring",
    description: "Blazer or tailored coat paired with knit polos, quarter-zips, or chinos",
  },
  elevated_smart_casual: {
    label: "Elevated Smart-Casual",
    description: "Cohesive shirts, knits, or overshirts with chinos or wool trousers (no blazer)",
  },
  high_low_mix: {
    label: "High-Low Mix",
    description: "Wide formality contrast (spread ≥ 2) e.g. casual outer/vest/tee + dress boots or dress shirt",
  },
  relaxed_street: {
    label: "Relaxed / Street Casual",
    description: "Tees, sweatshirts, denim, and sneakers built for easy weekend wear",
  },
};

const BUCKET_ORDER: FormalityBucketId[] = [
  "sharp_tailoring",
  "smart_casual_tailoring",
  "elevated_smart_casual",
  "high_low_mix",
  "relaxed_street",
];

export const ROLE_PAIR_LABELS: Record<string, string> = {
  "outer_casual+footwear_dress": "Casual Outer + Dress Boots",
  "mid_patchwork+shirt_dress": "Patchwork Vest + Dress Shirt",
  "shirt_short_pattern+footwear_dress": "Short-Sleeve Pattern Shirt + Dress Boots",
  "top_casual+trousers_tailored": "Casual Top + Suit Trousers",
  "knit_casual+sneakers": "Casual Knit + Jeans/Sneakers",
  "trousers_graphic_statement": "Statement / Graphic Jeans",
};

const ACCENT_COLOR_FAMILIES = new Set([
  "burgundy_plum",
  "green",
  "olive",
  "pink",
  "rust_terracotta",
  "tan_camel",
  "mid_blue",
  "light_blue",
]);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function computeCanonicalOutfitHash(pieces: Garment[]): string {
  const trousers = pieces.find((g) => g.category === "trousers" || g.category === "skirt");
  const footwear = pieces.find((g) => g.category === "footwear");
  const blazer = pieces.find((g) => g.category === "blazer_suit" && g.subcategory !== "waistcoat");
  const outerwear = pieces.find((g) => g.category === "outerwear" || g.subcategory === "overshirt");
  const uppers = pieces.filter(
    (g) =>
      g.id !== trousers?.id &&
      g.id !== footwear?.id &&
      g.id !== blazer?.id &&
      g.id !== outerwear?.id
  );
  const baseTop =
    uppers.find(
      (u) => u.category === "dress_jumpsuit" || u.category === "shirt" || u.category === "polo_tee"
    ) || uppers[0];
  const midLayer = uppers.find((u) => u.id !== baseTop?.id);
  const key = [
    baseTop?.id || "-",
    midLayer?.id || "-",
    blazer?.id || "-",
    outerwear?.id || "-",
    trousers?.id || "-",
    footwear?.id || "-",
  ].join("|");
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 14);
}

interface MediaCheckContext {
  isR2: boolean;
  dataDir: string;
  tenantSlug: string | null;
  mediaCacheRoot: string;
}

function resolveMediaCheckContext(): MediaCheckContext {
  const isR2 = isMultiUserInitialized() && loadGlobalConfig().mediaStore.driver === "r2";
  if (isR2) {
    return { isR2: true, dataDir: "", tenantSlug: null, mediaCacheRoot: "" };
  }
  const tenant = getCurrentTenant();
  return {
    isR2: false,
    dataDir: getDataDir(),
    tenantSlug: tenant?.slug ?? null,
    mediaCacheRoot: tenant ? getMediaCacheRootDir() : "",
  };
}

function mediaUrlExistsOnDisk(apiUrl: string, ctx?: MediaCheckContext): boolean {
  if (!apiUrl || !apiUrl.startsWith("/api/media/")) return false;
  const check = ctx ?? resolveMediaCheckContext();
  if (check.isR2) {
    return true;
  }
  const rawRel = apiUrl.slice("/api/media/".length).split("?")[0];
  let rel: string;
  try {
    rel = normalizeMediaRelPath(rawRel);
  } catch {
    return false;
  }
  if (statIsFile(path.join(check.dataDir, rel))) return true;
  if (check.tenantSlug) {
    return statIsFile(path.join(check.mediaCacheRoot, check.tenantSlug, rel));
  }
  return false;
}

export function classifyFormalityBucket(
  pieces: Garment[],
  avgFormality: number,
  minFormality: number,
  maxFormality: number
): FormalityBucketId {
  const hasBlazerOrCoat = pieces.some(
    (p) =>
      p.category === "blazer_suit" ||
      (p.category === "outerwear" && p.subcategory === "overcoat")
  );
  const hasTrueHighLowClash = minFormality <= 2 && maxFormality >= 4;
  if (hasTrueHighLowClash && avgFormality < 3.65) {
    return "high_low_mix";
  }
  if (avgFormality >= 3.8 && minFormality >= 3) {
    return "sharp_tailoring";
  }
  if (hasBlazerOrCoat || avgFormality >= 3.25) {
    return "smart_casual_tailoring";
  }
  if (avgFormality >= 2.55) {
    return "elevated_smart_casual";
  }
  return "relaxed_street";
}

export function extractOutfitStyleFeatures(pieces: Garment[]): OutfitStyleFeatures {
  if (!pieces.length) {
    return {
      avgFormality: 3,
      minFormality: 3,
      maxFormality: 3,
      formalitySpread: 0,
      colorBoldness: 0.35,
      contrastDeltaL: 0.25,
      patternIntensity: 0,
      bucket: "elevated_smart_casual",
      rolePairKeys: [],
    };
  }

  let sumF = 0;
  let minF = 5;
  let maxF = 1;
  let sumC = 0;
  let maxC = 0;
  let accentCount = 0;
  let maxL = 0;
  let minL = 1;
  let maxPat = 0;
  let patSum = 0;

  for (const g of pieces) {
    sumF += g.formality;
    if (g.formality < minF) minF = g.formality;
    if (g.formality > maxF) maxF = g.formality;

    const c = g.oklch?.C ?? 0.02;
    sumC += c;
    if (c > maxC) maxC = c;
    if (ACCENT_COLOR_FAMILIES.has(g.colorFamily)) accentCount += 1;

    const l = g.oklch?.L ?? 0.5;
    if (l > maxL) maxL = l;
    if (l < minL) minL = l;

    const patScore =
      g.pattern === "solid"
        ? 0
        : g.pattern === "textured_weave"
          ? 0.25
          : g.pattern === "fine_stripe" || g.pattern === "micro_houndstooth"
            ? 0.68
            : 1.0;
    if (patScore > maxPat) maxPat = patScore;
    patSum += patScore;
  }

  const n = pieces.length;
  const avgFormality = round2(sumF / n);
  const formalitySpread = Math.max(0, maxF - minF);

  const meanC = sumC / n;
  const chromaNorm = clamp((meanC * 0.55 + maxC * 0.45) / 0.14, 0, 1);
  const accentShare = accentCount / n;
  const colorBoldness = round2(clamp(chromaNorm * 0.65 + accentShare * 0.45, 0, 1));
  const contrastDeltaL = round2(clamp(maxL - minL, 0, 1));
  const patternIntensity = round2(clamp(maxPat * 0.72 + (patSum / n) * 0.4, 0, 1));

  const bucket = classifyFormalityBucket(pieces, avgFormality, minF, maxF);

  // Structural role + formality pair keys for archive learning
  const rolePairKeys: string[] = [];
  const outer = pieces.find(
    (p) => p.category === "outerwear" || p.subcategory === "overshirt"
  );
  const mid = pieces.find(
    (p) => p.category === "knitwear" && p.subcategory !== "knit_polo"
  );
  const base = pieces.find(
    (p) =>
      p.category === "dress_jumpsuit" ||
      (p.category === "shirt" && p.subcategory !== "overshirt") ||
      p.category === "polo_tee" ||
      p.subcategory === "knit_polo"
  );
  const trousers = pieces.find((p) => p.category === "trousers" || p.category === "skirt");
  const shoe = pieces.find((p) => p.category === "footwear");

  if (outer && outer.formality <= 2 && shoe && shoe.formality >= 4) {
    rolePairKeys.push("outer_casual+footwear_dress");
  }
  if (mid && mid.pattern === "patchwork" && base && base.formality >= 4) {
    rolePairKeys.push("mid_patchwork+shirt_dress");
  }
  if (
    base &&
    base.category === "shirt" &&
    base.sleeveType === "short" &&
    base.pattern !== "solid" &&
    shoe &&
    shoe.formality >= 4
  ) {
    rolePairKeys.push("shirt_short_pattern+footwear_dress");
  }
  if (
    base &&
    base.formality <= 2 &&
    !pieces.some((p) => p.category === "blazer_suit") &&
    trousers &&
    trousers.formality >= 4
  ) {
    rolePairKeys.push("top_casual+trousers_tailored");
  }
  if (mid && mid.formality <= 2 && shoe && shoe.formality <= 2) {
    rolePairKeys.push("knit_casual+sneakers");
  }
  if (trousers && trousers.pattern === "graphic_print") {
    rolePairKeys.push("trousers_graphic_statement");
  }

  return {
    avgFormality,
    minFormality: minF,
    maxFormality: maxF,
    formalitySpread,
    colorBoldness,
    contrastDeltaL,
    patternIntensity,
    bucket,
    rolePairKeys,
  };
}

export interface LaneArchivePrior {
  formalityBias: number;
  colorBoldness: number;
  contrastPreference: number;
  patternAppetite: number;
  archivedCount: number;
}

export interface ArchiveTasteSignals {
  totalArchived: number;
  archiveDerivedPriors: {
    formalityBias: number;
    formalityCohesion: number;
    colorBoldness: number;
    contrastPreference: number;
    patternAppetite: number;
    penalizedRolePairs: { key: string; label: string; count: number; penalty: number }[];
  };
  lanePriors: Record<StyleLaneId, LaneArchivePrior>;
  rolePairPenalties: Map<string, number>;
  archivedPieceCounts: Map<string, number>;
  archiveDominantTraits: string[];
  bucketCounts: Map<FormalityBucketId, number>;
}

const EVENING_RICH_FAMILIES = new Set([
  "black",
  "charcoal",
  "burgundy_plum",
  "navy",
  "green",
  "brown",
]);

function hasCasualWeekendBlocker(pieces: Garment[]): boolean {
  return pieces.some(
    (p) =>
      p.category === "blazer_suit" ||
      (p.category === "outerwear" && p.subcategory === "overcoat")
  );
}

function hasEveningCasualBlocker(pieces: Garment[]): boolean {
  return pieces.some(
    (p) =>
      p.subcategory === "graphic_tee" ||
      p.subcategory === "hoodie_sweatshirt" ||
      p.subcategory === "joggers_shorts" ||
      isEveningBlockedOuterwear(p)
  );
}

export function isPiecesEligibleForStyleLane(
  garmentIds: string[],
  features: OutfitStyleFeatures,
  byId: Map<string, Garment>,
  lane: StyleLaneId
): boolean {
  const pieces = garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
  if (lane === "sharp_tailoring") {
    return features.bucket === "sharp_tailoring";
  }
  if (lane === "office_smart") {
    return (
      features.bucket === "smart_casual_tailoring" ||
      features.bucket === "elevated_smart_casual"
    );
  }
  if (lane === "casual_weekend") {
    if (features.bucket === "relaxed_street") return true;
    return (
      features.bucket === "elevated_smart_casual" &&
      features.avgFormality <= 2.9 &&
      !hasCasualWeekendBlocker(pieces)
    );
  }
  // evening_drinks (strict evening aesthetic + anchors)
  const isHighLow = features.minFormality <= 2 && features.maxFormality >= 4;
  if (isHighLow || hasEveningCasualBlocker(pieces) || features.avgFormality < 2.8) {
    return false;
  }
  return pieces.some(
    (p) =>
      p.category === "blazer_suit" ||
      isEveningAnchorOuterwear(p) ||
      (p.category === "dress_jumpsuit" &&
        p.formality >= 3 &&
        (EVENING_RICH_FAMILIES.has(p.colorFamily) || /silk|satin|velvet|crepe/i.test(p.fabric))) ||
      (p.category === "skirt" &&
        p.formality >= 3 &&
        (/silk|satin|velvet|leather/i.test(p.fabric) ||
          (EVENING_RICH_FAMILIES.has(p.colorFamily) && (p.oklch?.L ?? 1) <= 0.45))) ||
      ((p.category === "shirt" || p.category === "polo_tee" || p.category === "knitwear") &&
        EVENING_RICH_FAMILIES.has(p.colorFamily) &&
        (p.oklch?.L ?? 1) <= 0.5)
  );
}

function isCandidateEligibleEveningRelaxed(
  c: TasteCalibrationCandidate,
  byId: Map<string, Garment>
): boolean {
  const pieces = c.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
  if (hasEveningCasualBlocker(pieces)) return false;
  return (
    c.bucket === "sharp_tailoring" ||
    c.bucket === "smart_casual_tailoring" ||
    c.bucket === "elevated_smart_casual"
  );
}

export function isCandidateEligibleForStyleLane(
  c: TasteCalibrationCandidate,
  byId: Map<string, Garment>,
  lane: StyleLaneId
): boolean {
  return isPiecesEligibleForStyleLane(c.garmentIds, c.features, byId, lane);
}

function emptyLanePrior(): LaneArchivePrior {
  return {
    formalityBias: 0,
    colorBoldness: 0,
    contrastPreference: 0,
    patternAppetite: 0,
    archivedCount: 0,
  };
}

function computeNegativePriorsFromFeatures(features: OutfitStyleFeatures[]): LaneArchivePrior {
  const total = features.length;
  if (total === 0) return emptyLanePrior();
  const meanFormality = features.reduce((a, f) => a + f.avgFormality, 0) / total;
  const meanBoldness = features.reduce((a, f) => a + f.colorBoldness, 0) / total;
  const meanContrast = features.reduce((a, f) => a + f.contrastDeltaL, 0) / total;
  const meanPattern = features.reduce((a, f) => a + f.patternIntensity, 0) / total;
  const strength = Math.min(1, total / 5);
  return {
    formalityBias: round2(clamp((3.1 - meanFormality) * 0.38 * strength, -0.45, 0.45)),
    colorBoldness: round2(clamp((0.38 - meanBoldness) * 0.55 * strength, -0.35, 0.35)),
    contrastPreference: round2(clamp((0.30 - meanContrast) * 0.5 * strength, -0.35, 0.35)),
    patternAppetite: round2(clamp((0.32 - meanPattern) * 0.55 * strength, -0.35, 0.35)),
    archivedCount: total,
  };
}

export function computeArchiveTasteSignals(
  garments: Garment[],
  archivedCombinations: ArchivedCombination[]
): ArchiveTasteSignals {
  const byId = new Map(garments.map((g) => [g.id, g]));
  const bucketCounts = new Map<FormalityBucketId, number>();
  const rolePairCounts = new Map<string, number>();
  const pieceCounts = new Map<string, number>();

  const archivedEntries: { garmentIds: string[]; feat: OutfitStyleFeatures }[] = [];
  for (const ac of archivedCombinations) {
    const ids = ac.garmentIds || [];
    const pieces = ids.map((id) => byId.get(id)).filter(Boolean) as Garment[];
    if (pieces.length < 2) continue;
    const feat = extractOutfitStyleFeatures(pieces);
    archivedEntries.push({ garmentIds: ids, feat });
    bucketCounts.set(feat.bucket, (bucketCounts.get(feat.bucket) || 0) + 1);
    for (const key of feat.rolePairKeys) {
      rolePairCounts.set(key, (rolePairCounts.get(key) || 0) + 1);
    }
    for (const p of pieces) {
      pieceCounts.set(p.id, (pieceCounts.get(p.id) || 0) + 1);
    }
  }

  const archivedFeatures = archivedEntries.map((e) => e.feat);
  const total = archivedFeatures.length;
  const rolePairPenalties = new Map<string, number>();
  const penalizedRolePairs: { key: string; label: string; count: number; penalty: number }[] = [];

  for (const [key, count] of rolePairCounts.entries()) {
    const penalty = round2(Math.min(3.5, count * 1.25));
    rolePairPenalties.set(key, penalty);
    penalizedRolePairs.push({
      key,
      label: ROLE_PAIR_LABELS[key] || key,
      count,
      penalty,
    });
  }
  penalizedRolePairs.sort((a, b) => b.count - a.count || b.penalty - a.penalty);

  const lanePriors: Record<StyleLaneId, LaneArchivePrior> = {
    sharp_tailoring: emptyLanePrior(),
    office_smart: emptyLanePrior(),
    evening_drinks: emptyLanePrior(),
    casual_weekend: emptyLanePrior(),
  };
  for (const laneId of STYLE_LANE_IDS) {
    const laneFeat = archivedEntries
      .filter((e) => isPiecesEligibleForStyleLane(e.garmentIds, e.feat, byId, laneId))
      .map((e) => e.feat);
    lanePriors[laneId] = computeNegativePriorsFromFeatures(laneFeat);
  }

  if (total === 0) {
    return {
      totalArchived: 0,
      archiveDerivedPriors: {
        formalityBias: 0,
        formalityCohesion: 0,
        colorBoldness: 0,
        contrastPreference: 0,
        patternAppetite: 0,
        penalizedRolePairs: [],
      },
      lanePriors,
      rolePairPenalties,
      archivedPieceCounts: pieceCounts,
      archiveDominantTraits: [],
      bucketCounts,
    };
  }

  const globalNeg = computeNegativePriorsFromFeatures(archivedFeatures);
  const highLowCount = archivedFeatures.filter(
    (f) => f.minFormality <= 2 && f.maxFormality >= 4
  ).length;
  const highLowShare = highLowCount / total;
  const strength = Math.min(1, total / 5);
  const formalityCohesion = round2(clamp(highLowShare * 0.72 * strength, 0, 0.45));

  const archiveDominantTraits: string[] = [];
  const topBucketEntry = Array.from(bucketCounts.entries()).sort((a, b) => b[1] - a[1])[0];
  if (topBucketEntry) {
    archiveDominantTraits.push(
      `${topBucketEntry[1]}/${total} archived looks are ${BUCKET_META[topBucketEntry[0]].label}`
    );
  }
  if (highLowCount > 0) {
    archiveDominantTraits.push(
      `${highLowCount}/${total} archived looks have high-low formality clashes (spread ≥ 2)`
    );
  }
  const casualArchivedCount = archivedFeatures.filter((f) => f.avgFormality < 2.6).length;
  if (casualArchivedCount >= 2 && (!topBucketEntry || topBucketEntry[0] !== "relaxed_street")) {
    archiveDominantTraits.push(
      `${casualArchivedCount}/${total} archived looks lean below smart-casual formality (F < 2.6)`
    );
  }

  return {
    totalArchived: total,
    archiveDerivedPriors: {
      formalityBias: globalNeg.formalityBias,
      formalityCohesion,
      colorBoldness: globalNeg.colorBoldness,
      contrastPreference: globalNeg.contrastPreference,
      patternAppetite: globalNeg.patternAppetite,
      penalizedRolePairs: penalizedRolePairs.slice(0, 6),
    },
    lanePriors,
    rolePairPenalties,
    archivedPieceCounts: pieceCounts,
    archiveDominantTraits: archiveDominantTraits.slice(0, 3),
    bucketCounts,
  };
}

const ARCHIVE_SIGNALS_CACHE_GLOBAL = "__heimdallArchiveSignalsCache";
const ARCHIVE_SIGNALS_CACHE_MAX = 16;
const archivedRefIdsCache = new WeakMap<ArchivedCombination[], Set<string>>();

function getArchiveSignalsCache(): Map<string, ArchiveTasteSignals> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, ArchiveTasteSignals> | undefined
  >;
  if (!g[ARCHIVE_SIGNALS_CACHE_GLOBAL]) {
    g[ARCHIVE_SIGNALS_CACHE_GLOBAL] = new Map();
  }
  return g[ARCHIVE_SIGNALS_CACHE_GLOBAL]!;
}

function getArchivedRefIds(archived: ArchivedCombination[]): Set<string> {
  let set = archivedRefIdsCache.get(archived);
  if (!set) {
    set = new Set<string>();
    for (const ac of archived) {
      for (const id of ac.garmentIds || []) {
        set.add(id);
      }
    }
    archivedRefIdsCache.set(archived, set);
  }
  return set;
}

function hashMixStr(h1: number, h2: number, s: string): [number, number] {
  let a = h1;
  let b = h2;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    a = Math.imul(a ^ ch, 0x01000193) >>> 0;
    b = Math.imul(b ^ ch, 0x85ebca6b) >>> 0;
  }
  a = Math.imul(a ^ 0xff, 0x01000193) >>> 0;
  b = Math.imul(b ^ 0x55, 0xc2b2ae35) >>> 0;
  return [a, b];
}

function hashMixNum(h1: number, h2: number, n: number): [number, number] {
  const v = Number.isFinite(n) ? Math.round(n * 1_000_000) | 0 : 0x7f7f7f7f;
  const a = Math.imul(h1 ^ v, 0x01000193) >>> 0;
  const b = Math.imul(h2 ^ (v + 0x9e3779b9), 0x85ebca6b) >>> 0;
  return [a, b];
}

function computeArchivedPoolSignature(
  garments: Garment[],
  refIds: Set<string>
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let matched = 0;
  for (let i = 0; i < garments.length; i++) {
    const g = garments[i];
    if (!refIds.has(g.id)) continue;
    matched += 1;
    [h1, h2] = hashMixStr(h1, h2, g.id);
    [h1, h2] = hashMixNum(h1, h2, g.formality);
    [h1, h2] = hashMixStr(h1, h2, g.category);
    [h1, h2] = hashMixStr(h1, h2, g.subcategory);
    [h1, h2] = hashMixStr(h1, h2, g.colorFamily);
    [h1, h2] = hashMixStr(h1, h2, g.pattern);
    [h1, h2] = hashMixStr(h1, h2, g.sleeveType);
    [h1, h2] = hashMixStr(h1, h2, g.fabric);
    [h1, h2] = hashMixStr(h1, h2, g.fitSilhouette);
    [h1, h2] = hashMixNum(h1, h2, g.oklch?.L ?? 0.5);
    [h1, h2] = hashMixNum(h1, h2, g.oklch?.C ?? 0.02);
  }
  return `${matched}:${h1.toString(36)}_${h2.toString(36)}`;
}

/**
 * Tenant- and revision-cached wrapper around `computeArchiveTasteSignals()`.
 * Folds only garments referenced by archived combinations into the cache key so
 * subsets/augmented pools (trip `dayPool`, `casualLaneSeedPool`, `poolWithBridge`)
 * remain 100% parity-exact while reusing the same entry when priors match.
 */
export function buildArchiveTasteSignals(
  garments: Garment[],
  archivedCombinations?: ArchivedCombination[]
): ArchiveTasteSignals {
  let dataDir: string;
  let rev: number;
  let dbArchived: ArchivedCombination[];
  try {
    dataDir = getDataDir();
    rev = getDbRevision();
    dbArchived = getAllArchivedCombinations();
  } catch {
    return computeArchiveTasteSignals(garments, archivedCombinations ?? []);
  }

  if (archivedCombinations !== undefined && archivedCombinations !== dbArchived) {
    return computeArchiveTasteSignals(garments, archivedCombinations);
  }

  const archived = dbArchived;
  const cache = getArchiveSignalsCache();
  const key =
    archived.length === 0
      ? `${dataDir}|${rev}|empty`
      : `${dataDir}|${rev}|${computeArchivedPoolSignature(garments, getArchivedRefIds(archived))}`;

  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const signals = computeArchiveTasteSignals(garments, archived);
  if (cache.size >= ARCHIVE_SIGNALS_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, signals);
  return signals;
}

export function buildLookbookStyleCandidates(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[]
): TasteCalibrationCandidate[] {
  const twinMap = buildTwinCanonicalMap(garments);
  const byId = new Map(garments.map((g) => [g.id, g]));
  const archivedHashes = new Set(archivedCombinations.map((a) => a.signatureHash));
  const archivedTwinKeys = new Set(
    archivedCombinations.map((a) => a.twinSignature).filter(Boolean)
  );

  const seenHashes = new Set<string>();
  const out: TasteCalibrationCandidate[] = [];
  let mediaCtx: MediaCheckContext | null = null;

  for (const lb of lookbooks) {
    if (!lb.garmentIds || lb.garmentIds.length < 3) continue;
    if (!lb.filePath || !lb.filePath.startsWith("/api/media/")) continue;
    if (!mediaCtx) mediaCtx = resolveMediaCheckContext();
    if (!mediaUrlExistsOnDisk(lb.filePath, mediaCtx)) continue;

    const pieces = lb.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
    if (pieces.length < 3) continue;

    const hash = lb.signatureHash || computeCanonicalOutfitHash(pieces);
    if (!hash || seenHashes.has(hash)) continue;
    if (archivedHashes.has(hash)) continue;

    const twinKey = computeTwinKeyFromIds(lb.garmentIds, twinMap);
    if (archivedTwinKeys.has(twinKey)) continue;

    seenHashes.add(hash);
    const features = extractOutfitStyleFeatures(pieces);
    out.push({
      lookbookId: lb.id,
      signatureHash: hash,
      semanticKey: lb.semanticKey,
      title: lb.title,
      filePath: lb.filePath,
      garmentIds: lb.garmentIds,
      bucket: features.bucket,
      bucketLabel: BUCKET_META[features.bucket].label,
      features,
      createdAt: lb.createdAt ?? null,
      version: toMediaVersion(lb.createdAt),
    });
  }

  return out;
}

function filterActiveCandidates(
  garments: Garment[],
  allCandidates: TasteCalibrationCandidate[],
  archivedCombinations: ArchivedCombination[]
): TasteCalibrationCandidate[] {
  if (archivedCombinations.length === 0) return allCandidates;
  const twinMap = buildTwinCanonicalMap(garments);
  const archivedHashes = new Set(archivedCombinations.map((a) => a.signatureHash));
  const archivedTwinKeys = new Set(
    archivedCombinations.map((a) => a.twinSignature).filter(Boolean)
  );
  return allCandidates.filter(
    (c) =>
      !archivedHashes.has(c.signatureHash) &&
      !archivedTwinKeys.has(computeTwinKeyFromIds(c.garmentIds, twinMap))
  );
}

function buildFormalityAuditFromCandidates(
  garments: Garment[],
  activeCandidates: TasteCalibrationCandidate[],
  archivedCombinations: ArchivedCombination[]
): FormalityCombinationAudit {
  const signals = buildArchiveTasteSignals(garments, archivedCombinations);
  const byId = new Map(garments.map((g) => [g.id, g]));

  const byBucket = new Map<FormalityBucketId, TasteCalibrationCandidate[]>();
  for (const bId of BUCKET_ORDER) byBucket.set(bId, []);
  for (const c of activeCandidates) {
    byBucket.get(c.bucket)?.push(c);
  }

  const buckets: FormalityBucketSummary[] = BUCKET_ORDER.map((bId) => {
    const list = byBucket.get(bId) || [];
    const avgFormality = list.length
      ? round2(list.reduce((s, x) => s + x.features.avgFormality, 0) / list.length)
      : 0;
    const avgSpread = list.length
      ? round2(list.reduce((s, x) => s + x.features.formalitySpread, 0) / list.length)
      : 0;
    return {
      id: bId,
      label: BUCKET_META[bId].label,
      description: BUCKET_META[bId].description,
      lookbookCount: list.length,
      archivedCount: signals.bucketCounts.get(bId) || 0,
      sampleImage: list[0]?.filePath || null,
      avgFormality,
      avgSpread,
    };
  });

  const recurringArchivedGarments = Array.from(signals.archivedPieceCounts.entries())
    .map(([id, count]) => {
      const g = byId.get(id);
      return g
        ? { id, name: g.name, count, cutoutImage: g.cutoutImage || g.cardImage }
        : null;
    })
    .filter((x): x is { id: string; name: string; count: number; cutoutImage: string } => Boolean(x))
    .filter((x) => x.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    buckets,
    totalLookbooks: activeCandidates.length,
    totalArchived: signals.totalArchived,
    archiveDominantTraits: signals.archiveDominantTraits,
    recurringArchivedGarments,
    archiveDerivedPriors: signals.archiveDerivedPriors,
  };
}

export function buildFormalityCombinationAudit(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[]
): FormalityCombinationAudit {
  const candidates = buildLookbookStyleCandidates(garments, lookbooks, archivedCombinations);
  return buildFormalityAuditFromCandidates(garments, candidates, archivedCombinations);
}

function pairKey(a: string, b: string): string {
  return [a, b].sort().join("::");
}

function getEligibleStyleLanePool(
  candidates: TasteCalibrationCandidate[],
  byId: Map<string, Garment>,
  lane: StyleLaneId
): TasteCalibrationCandidate[] {
  let pool = candidates.filter((c) => isCandidateEligibleForStyleLane(c, byId, lane));
  if (lane === "evening_drinks" && pool.length < 6) {
    pool = candidates.filter((c) => isCandidateEligibleEveningRelaxed(c, byId));
  }
  return pool;
}

export function computeLanePoolCounts(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[]
): Record<CalibrationLaneId, number> {
  const byId = new Map(garments.map((g) => [g.id, g]));
  const candidates = buildLookbookStyleCandidates(garments, lookbooks, archivedCombinations);
  const clashCount = candidates.filter(
    (c) => c.bucket === "high_low_mix" || (c.features.minFormality <= 2 && c.features.maxFormality >= 4)
  ).length;
  return {
    office_smart: getEligibleStyleLanePool(candidates, byId, "office_smart").length,
    sharp_tailoring: getEligibleStyleLanePool(candidates, byId, "sharp_tailoring").length,
    evening_drinks: getEligibleStyleLanePool(candidates, byId, "evening_drinks").length,
    casual_weekend: getEligibleStyleLanePool(candidates, byId, "casual_weekend").length,
    high_low_audit: clashCount,
  };
}

function buildCalibrationOverviewFromCandidates(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  allCandidates: TasteCalibrationCandidate[],
  activeCandidates: TasteCalibrationCandidate[]
): CalibrationOverviewPayload {
  const rawStats = getRawTasteCalibrationStats();
  const byId = new Map(garments.map((g) => [g.id, g]));
  const counts: Record<CalibrationLaneId, number> = {
    office_smart: getEligibleStyleLanePool(activeCandidates, byId, "office_smart").length,
    sharp_tailoring: getEligibleStyleLanePool(activeCandidates, byId, "sharp_tailoring").length,
    evening_drinks: getEligibleStyleLanePool(activeCandidates, byId, "evening_drinks").length,
    casual_weekend: getEligibleStyleLanePool(activeCandidates, byId, "casual_weekend").length,
    high_low_audit: activeCandidates.filter(
      (c) => c.bucket === "high_low_mix" || (c.features.minFormality <= 2 && c.features.maxFormality >= 4)
    ).length,
  };
  const byHash = new Map<string, { title: string; filePath: string; version: string | null }>();
  for (const c of allCandidates) {
    byHash.set(c.signatureHash, {
      title: c.title,
      filePath: c.filePath,
      version: c.version ?? null,
    });
  }
  for (const lb of lookbooks) {
    if (lb.signatureHash && !byHash.has(lb.signatureHash)) {
      byHash.set(lb.signatureHash, {
        title: lb.title,
        filePath: lb.filePath,
        version: toMediaVersion(lb.createdAt),
      });
    }
  }

  const recentByLane = new Map<CalibrationLaneId, CalibrationDecisionSummary[]>();
  for (const laneId of CALIBRATION_LANE_ORDER) {
    recentByLane.set(laneId, []);
  }

  for (const row of rawStats.recentRows) {
    if (!CALIBRATION_LANE_ORDER.includes(row.lane as CalibrationLaneId)) continue;
    const laneId = row.lane as CalibrationLaneId;
    const list = recentByLane.get(laneId)!;
    if (list.length >= 15) continue;
    const leftInfo = byHash.get(row.leftHash);
    const rightInfo = byHash.get(row.rightHash);
    list.push({
      id: row.id,
      sessionId: row.sessionId,
      roundIndex: row.roundIndex,
      axisFocus: row.axisFocus,
      leftHash: row.leftHash,
      rightHash: row.rightHash,
      leftTitle: leftInfo?.title || `Look #${row.leftHash.slice(0, 6)}`,
      rightTitle: rightInfo?.title || `Look #${row.rightHash.slice(0, 6)}`,
      leftImage: leftInfo?.filePath || null,
      rightImage: rightInfo?.filePath || null,
      leftImageVersion: leftInfo?.version || null,
      rightImageVersion: rightInfo?.version || null,
      choice: row.choice,
      createdAt: row.createdAt,
    });
  }

  const lanes = {} as Record<CalibrationLaneId, CalibrationLaneOverview>;
  for (const laneId of CALIBRATION_LANE_ORDER) {
    const st = rawStats.perLane[laneId];
    lanes[laneId] = {
      lane: laneId,
      eligibleLookbooks: counts[laneId] || 0,
      loggedSwipes: st.loggedSwipes,
      meaningfulSwipes: st.meaningfulSwipes,
      archivedViaLane: st.archivedViaLane,
      trackedAffinityDeltas: st.trackedAffinityDeltas,
      lastActivityAt: st.lastActivityAt,
      recentDecisions: recentByLane.get(laneId) || [],
    };
  }

  return {
    lanes,
    totalLoggedSwipes: rawStats.totalLoggedSwipes,
    legacySwipeCount: rawStats.legacySwipeCount,
    totalPairwiseAffinities: rawStats.totalPairwiseAffinities,
    trackedCalibrationAffinityRows: rawStats.trackedCalibrationAffinityRows,
  };
}

export function buildCalibrationOverview(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[]
): CalibrationOverviewPayload {
  // Pass [] for archivedCombinations so looks archived mid-swipe still resolve thumbnail + title in history without re-statting disk
  const allCandidates = buildLookbookStyleCandidates(garments, lookbooks, []);
  const activeCandidates = filterActiveCandidates(garments, allCandidates, archivedCombinations);
  return buildCalibrationOverviewFromCandidates(garments, lookbooks, allCandidates, activeCandidates);
}

export interface CalibrationViewsPayload {
  formalityAudit: FormalityCombinationAudit;
  calibrationOverview: CalibrationOverviewPayload;
}

const CALIBRATION_VIEW_CACHE_GLOBAL = "__heimdallCalibrationViewCache";
const CALIBRATION_VIEW_CACHE_MAX = 16;

function getCalibrationViewCache(): Map<string, CalibrationViewsPayload> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, CalibrationViewsPayload> | undefined
  >;
  if (!g[CALIBRATION_VIEW_CACHE_GLOBAL]) {
    g[CALIBRATION_VIEW_CACHE_GLOBAL] = new Map();
  }
  return g[CALIBRATION_VIEW_CACHE_GLOBAL]!;
}

/**
 * Shared builder + tenant/revision/calibrationRevision LRU cache for `/api/state`.
 * Only caches when inputs match the live tenant DB cached arrays by reference so
 * synthetic unit-test arrays never collide with the DB-backed cache.
 */
export function buildCalibrationViews(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[]
): CalibrationViewsPayload {
  let cacheKey: string | null = null;
  try {
    const dataDir = getDataDir();
    const dbGarments = getAllGarments();
    const dbLookbooks = getAllLookbooks();
    const dbArchived = getAllArchivedCombinations();
    if (
      garments === dbGarments &&
      lookbooks === dbLookbooks &&
      archivedCombinations === dbArchived
    ) {
      const rev = getDbRevision();
      const calRev = getCalibrationRevision();
      const mediaDriver = isMultiUserInitialized()
        ? loadGlobalConfig().mediaStore.driver
        : "local";
      cacheKey = `${dataDir}|${rev}|${calRev}|${mediaDriver}`;
      const cache = getCalibrationViewCache();
      const hit = cache.get(cacheKey);
      if (hit) {
        cache.delete(cacheKey);
        cache.set(cacheKey, hit);
        return hit;
      }
    }
  } catch {
    // No active tenant context — compute uncached
  }

  const allCandidates = buildLookbookStyleCandidates(garments, lookbooks, []);
  const activeCandidates = filterActiveCandidates(garments, allCandidates, archivedCombinations);
  const result: CalibrationViewsPayload = {
    formalityAudit: buildFormalityAuditFromCandidates(
      garments,
      activeCandidates,
      archivedCombinations
    ),
    calibrationOverview: buildCalibrationOverviewFromCandidates(
      garments,
      lookbooks,
      allCandidates,
      activeCandidates
    ),
  };

  if (cacheKey) {
    const cache = getCalibrationViewCache();
    if (cache.size >= CALIBRATION_VIEW_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, result);
  }
  return result;
}

export function buildCalibrationDuels(
  garments: Garment[],
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[],
  recentPairs: Set<string>,
  options: { lane?: CalibrationLaneId; bucketFilter?: FormalityBucketId; rounds?: number } = {}
): TasteCalibrationDuel[] {
  const candidates = buildLookbookStyleCandidates(garments, lookbooks, archivedCombinations);
  if (candidates.length < 2) return [];

  const byId = new Map(garments.map((g) => [g.id, g]));
  const lane: CalibrationLaneId =
    options.lane ||
    (options.bucketFilter ? bucketToCalibrationLane(options.bucketFilter) : "office_smart");

  const maxRounds = clamp(options.rounds ?? 10, 1, 15);
  const usedHashes = new Set<string>();
  const usedPairs = new Set<string>(recentPairs);
  const duels: TasteCalibrationDuel[] = [];

  const pickBestPair = (
    poolA: TasteCalibrationCandidate[],
    poolB: TasteCalibrationCandidate[],
    scorer: (a: TasteCalibrationCandidate, b: TasteCalibrationCandidate) => number
  ): [TasteCalibrationCandidate, TasteCalibrationCandidate] | null => {
    let best: [TasteCalibrationCandidate, TasteCalibrationCandidate] | null = null;
    let bestScore = -Infinity;

    for (let i = 0; i < poolA.length; i++) {
      const a = poolA[i];
      for (let j = 0; j < poolB.length; j++) {
        const b = poolB[j];
        if (a.signatureHash === b.signatureHash) continue;
        const pKey = pairKey(a.signatureHash, b.signatureHash);
        let score = scorer(a, b);
        if (usedHashes.has(a.signatureHash)) score -= 3.5;
        if (usedHashes.has(b.signatureHash)) score -= 3.5;
        if (usedPairs.has(pKey)) score -= 6.0;
        if (score > bestScore) {
          bestScore = score;
          best = [a, b];
        }
      }
    }
    return best;
  };

  if (lane === "high_low_audit") {
    const clashPool = candidates.filter(
      (c) =>
        c.bucket === "high_low_mix" ||
        (c.features.minFormality <= 2 && c.features.maxFormality >= 4)
    );
    const cohesivePool = candidates.filter(
      (c) => !(c.features.minFormality <= 2 && c.features.maxFormality >= 4)
    );
    if (clashPool.length === 0 || cohesivePool.length === 0) return [];

    for (let r = 0; r < maxRounds; r++) {
      const pair = pickBestPair(
        clashPool,
        cohesivePool,
        (a, b) =>
          Math.abs(a.features.formalitySpread - b.features.formalitySpread) * 1.7 -
          Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 0.25 -
          Math.abs(a.features.avgFormality - b.features.avgFormality) * 0.15
      );
      if (!pair) break;
      const swap = r % 2 === 1;
      const left = swap ? pair[1] : pair[0];
      const right = swap ? pair[0] : pair[1];
      usedHashes.add(left.signatureHash);
      usedHashes.add(right.signatureHash);
      usedPairs.add(pairKey(left.signatureHash, right.signatureHash));
      duels.push({
        roundIndex: duels.length + 1,
        axisFocus: "cohesion",
        axisLabel: "High-Low Boundary Audit",
        lane,
        left,
        right,
      });
    }
    return duels;
  }

  const lanePool = getEligibleStyleLanePool(candidates, byId, lane);
  if (lanePool.length < 2) return [];

  const sameFormalityBonus = (a: TasteCalibrationCandidate, b: TasteCalibrationCandidate) => {
    const d = Math.abs(a.features.avgFormality - b.features.avgFormality);
    return d <= 0.65 ? 0.5 : -d * 0.9;
  };

  const schedule: Array<{
    axisFocus: TasteCalibrationDuel["axisFocus"];
    axisLabel: string;
    score: (a: TasteCalibrationCandidate, b: TasteCalibrationCandidate) => number;
  }> = [
    {
      axisFocus: "boldness",
      axisLabel: "Colour Boldness",
      score: (a, b) =>
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 2.8 -
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 0.25 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "contrast",
      axisLabel: "Tonal vs High Contrast",
      score: (a, b) =>
        Math.abs(a.features.contrastDeltaL - b.features.contrastDeltaL) * 2.6 -
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 0.25 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "pattern",
      axisLabel: "Solids vs Focal Pattern",
      score: (a, b) =>
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 2.5 -
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 0.25 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "within_lane_formality",
      axisLabel: "Within-Lane Polish",
      score: (a, b) =>
        Math.abs(a.features.avgFormality - b.features.avgFormality) * 2.0 -
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 0.3,
    },
    {
      axisFocus: "boldness",
      axisLabel: "Colour Boldness",
      score: (a, b) =>
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 2.7 -
        Math.abs(a.features.contrastDeltaL - b.features.contrastDeltaL) * 0.25 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "contrast",
      axisLabel: "Tonal vs High Contrast",
      score: (a, b) =>
        Math.abs(a.features.contrastDeltaL - b.features.contrastDeltaL) * 2.5 -
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 0.25 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "pattern",
      axisLabel: "Solids vs Focal Pattern",
      score: (a, b) =>
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 2.4 +
        Math.abs(a.features.contrastDeltaL - b.features.contrastDeltaL) * 0.35 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "boldness",
      axisLabel: "Colour Boldness",
      score: (a, b) =>
        Math.abs(a.features.colorBoldness - b.features.colorBoldness) * 2.5 +
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 0.3 +
        sameFormalityBonus(a, b),
    },
    {
      axisFocus: "within_lane_formality",
      axisLabel: "Within-Lane Polish",
      score: (a, b) =>
        Math.abs(a.features.avgFormality - b.features.avgFormality) * 1.9 -
        Math.abs(a.features.patternIntensity - b.features.patternIntensity) * 0.25,
    },
    {
      axisFocus: "silhouette",
      axisLabel: "Overall Vibe Tiebreaker",
      score: (a, b) =>
        (Math.abs(a.features.colorBoldness - b.features.colorBoldness) +
          Math.abs(a.features.contrastDeltaL - b.features.contrastDeltaL) +
          Math.abs(a.features.patternIntensity - b.features.patternIntensity)) *
          0.9 +
        sameFormalityBonus(a, b),
    },
  ];

  for (let i = 0; i < Math.min(maxRounds, schedule.length); i++) {
    const spec = schedule[i];
    const pair = pickBestPair(lanePool, lanePool, spec.score);
    if (!pair) continue;

    // Alternate sides unpredictably so left/right bias never accumulates
    const swap = i % 2 === 1;
    const left = swap ? pair[1] : pair[0];
    const right = swap ? pair[0] : pair[1];
    usedHashes.add(left.signatureHash);
    usedHashes.add(right.signatureHash);
    usedPairs.add(pairKey(left.signatureHash, right.signatureHash));

    duels.push({
      roundIndex: duels.length + 1,
      axisFocus: spec.axisFocus,
      axisLabel: spec.axisLabel,
      lane,
      left,
      right,
    });
  }

  return duels;
}

function featureVectorNormalized(f: OutfitStyleFeatures) {
  const isClash = f.minFormality <= 2 && f.maxFormality >= 4;
  return {
    formality: clamp((f.avgFormality - 3.0) / 1.4, -1, 1),
    cohesion: isClash ? -clamp((f.formalitySpread - 1) * 0.45, 0.3, 1) : 0.7,
    boldness: clamp((f.colorBoldness - 0.4) / 0.45, -1, 1),
    contrast: clamp((f.contrastDeltaL - 0.3) / 0.38, -1, 1),
    pattern: clamp((f.patternIntensity - 0.35) / 0.5, -1, 1),
  };
}

export function describeTasteArchetype(p: TasteProfileConfig): {
  archetype: string;
  summary: string;
} {
  const formalityLabel =
    p.formalityBias >= 0.28
      ? "Sharp Tailored"
      : p.formalityBias <= -0.25
        ? "Relaxed Everyday"
        : "Modular Smart-Casual";

  const secondTrait =
    p.formalityCohesion >= 0.28
      ? "Strict Formality Cohesion"
      : p.colorBoldness >= 0.25
        ? "Rich Colour Accents"
        : p.colorBoldness <= -0.25
          ? "Quiet Monochrome Palettes"
          : p.contrastPreference >= 0.25
            ? "Crisp High Contrast"
            : p.patternAppetite >= 0.25
              ? "Statement Patterns"
              : "Balanced Proportions";

  const archetype = `${formalityLabel} · ${secondTrait}`;

  const notes: string[] = [];
  if (p.formalityBias >= 0.2) notes.push("leans tailored & structured");
  else if (p.formalityBias <= -0.2) notes.push("prefers relaxed everyday ease");

  if (p.formalityCohesion >= 0.2) notes.push("avoids high-low formality clashes");
  else if (p.formalityCohesion <= -0.2) notes.push("enjoys casual/tailored high-low mixes");

  if (p.colorBoldness >= 0.2) notes.push("favours rich accent colour");
  else if (p.colorBoldness <= -0.2) notes.push("favours grounded neutrals");

  if (p.contrastPreference >= 0.2) notes.push("loves crisp light/dark separation");
  else if (p.contrastPreference <= -0.2) notes.push("prefers smooth tonal layering");

  if (p.patternAppetite >= 0.2) notes.push("embraces houndstooth/stripes/checks");
  else if (p.patternAppetite <= -0.2) notes.push("prefers clean solid weaves");

  const summary = notes.length
    ? `Heimdall now ${notes.join(", ")}.`
    : "Balanced baseline across formality, contrast, and colour.";

  return { archetype, summary };
}

function describeLaneTasteArchetype(
  lane: StyleLaneId,
  lw: LaneTasteWeights
): {
  archetype: string;
  summary: string;
} {
  const laneLabel = CALIBRATION_LANE_META[lane].label;
  const polishLabel =
    lw.formalityBias >= 0.25
      ? "Sharper Polish"
      : lw.formalityBias <= -0.25
        ? "Relaxed Ease"
        : "Balanced Cut";
  const secondTrait =
    lw.colorBoldness >= 0.22
      ? "Rich Colour Accents"
      : lw.colorBoldness <= -0.22
        ? "Quiet Neutrals"
        : lw.contrastPreference >= 0.22
          ? "Crisp High Contrast"
          : lw.contrastPreference <= -0.22
            ? "Smooth Tonal Layering"
            : lw.patternAppetite >= 0.22
              ? "Focal Patterns"
              : lw.patternAppetite <= -0.22
                ? "Clean Solids"
                : polishLabel;

  const archetype = `${laneLabel} · ${secondTrait}`;
  const notes: string[] = [];
  if (lw.formalityBias >= 0.2) notes.push("leans toward the sharper end of this lane");
  else if (lw.formalityBias <= -0.2) notes.push("leans toward relaxed pieces in this lane");

  if (lw.colorBoldness >= 0.2) notes.push("favours rich accent colour");
  else if (lw.colorBoldness <= -0.2) notes.push("prefers grounded neutrals");

  if (lw.contrastPreference >= 0.2) notes.push("loves crisp light/dark separation");
  else if (lw.contrastPreference <= -0.2) notes.push("prefers smooth tonal blends");

  if (lw.patternAppetite >= 0.2) notes.push("embraces stripes, checks & houndstooth");
  else if (lw.patternAppetite <= -0.2) notes.push("favours clean solid weaves");

  const summary = notes.length
    ? `Inside ${laneLabel}, Heimdall now ${notes.join(", ")} — without shifting your other dress codes.`
    : `Balanced baseline locked for ${laneLabel} without affecting your other dress codes.`;

  return { archetype, summary };
}

function describeCohesionArchetype(formalityCohesion: number): {
  archetype: string;
  summary: string;
} {
  if (formalityCohesion >= 0.28) {
    return {
      archetype: "High-Low Boundaries · Strict Cohesion",
      summary:
        "Heimdall strongly protects formality alignment across modes and penalizes casual/dress clashes.",
    };
  }
  if (formalityCohesion <= -0.22) {
    return {
      archetype: "High-Low Boundaries · Intentional Mixer",
      summary:
        "Heimdall welcomes deliberate high-low pairings while honoring any individual combos you Archived.",
    };
  }
  return {
    archetype: "High-Low Boundaries · Balanced Cohesion",
    summary:
      "Heimdall keeps light formality guardrails globally while keeping each style lane's colour and pattern weights independent.",
  };
}

export function solveTasteWeightsFromSession(
  decisions: Array<{
    roundIndex: number;
    axisFocus: string;
    leftHash: string;
    rightHash: string;
    choice: TasteDuelChoice;
  }>,
  featuresByHash: Map<string, OutfitStyleFeatures>,
  baseProfile: TasteProfileConfig,
  archiveSignals: ArchiveTasteSignals,
  lane: CalibrationLaneId = "office_smart"
): {
  profile: TasteProfileConfig;
  archetype: string;
  summary: string;
} {
  const includeArchive = baseProfile.includeArchiveSignals;
  const nowIso = new Date().toISOString();

  if (lane === "high_low_audit") {
    let cohesion = includeArchive ? archiveSignals.archiveDerivedPriors.formalityCohesion : 0;
    if (baseProfile.cohesionCalibrated || (baseProfile.calibrated && baseProfile.formalityCohesion !== 0)) {
      cohesion = cohesion * 0.6 + baseProfile.formalityCohesion * 0.3;
    }

    let meaningfulRounds = 0;
    decisions.forEach((d, idx) => {
      const fLeft = featuresByHash.get(d.leftHash);
      const fRight = featuresByHash.get(d.rightHash);
      if (!fLeft || !fRight || d.choice === "skip") return;

      const vL = featureVectorNormalized(fLeft);
      const vR = featureVectorNormalized(fRight);
      const lr = Math.max(0.2, 0.36 - idx * 0.015);
      meaningfulRounds += 1;

      if (d.choice === "left" || d.choice === "right") {
        const win = d.choice === "left" ? vL : vR;
        const lose = d.choice === "left" ? vR : vL;
        cohesion += lr * (win.cohesion - lose.cohesion);
      } else if (d.choice === "both") {
        cohesion += lr * 0.35 * ((vL.cohesion + vR.cohesion) * 0.5);
      } else if (d.choice === "archive_left" || d.choice === "archive_right") {
        const rejFeat = d.choice === "archive_left" ? fLeft : fRight;
        const rejVec = d.choice === "archive_left" ? vL : vR;
        const negStep = lr * 0.9;
        const rejIsClash = rejFeat.minFormality <= 2 && rejFeat.maxFormality >= 4;
        cohesion += (rejIsClash ? negStep * 1.15 : negStep * 0.4) * (-rejVec.cohesion);
      }
    });

    const nextCohesion = round2(clamp(cohesion, -1, 1));
    const profile: TasteProfileConfig = {
      ...baseProfile,
      calibrated: true,
      cohesionCalibrated: true,
      calibratedAt: nowIso,
      roundsCompleted: baseProfile.roundsCompleted + meaningfulRounds,
      dismissedPrompt: true,
      includeArchiveSignals: includeArchive,
      formalityCohesion: nextCohesion,
      lanes: { ...(baseProfile.lanes || {}) },
    };
    const { archetype, summary } = describeCohesionArchetype(nextCohesion);
    return { profile, archetype, summary };
  }

  const lanePrior = includeArchive ? archiveSignals.lanePriors[lane] : null;
  let formalityBias = lanePrior?.formalityBias || 0;
  let colorBoldness = lanePrior?.colorBoldness || 0;
  let contrastPreference = lanePrior?.contrastPreference || 0;
  let patternAppetite = lanePrior?.patternAppetite || 0;

  const prevLane = baseProfile.lanes?.[lane];
  if (prevLane?.calibrated) {
    formalityBias = formalityBias * 0.6 + prevLane.formalityBias * 0.3;
    colorBoldness = colorBoldness * 0.6 + prevLane.colorBoldness * 0.3;
    contrastPreference = contrastPreference * 0.6 + prevLane.contrastPreference * 0.3;
    patternAppetite = patternAppetite * 0.6 + prevLane.patternAppetite * 0.3;
  }

  let meaningfulRounds = 0;

  decisions.forEach((d, idx) => {
    const fLeft = featuresByHash.get(d.leftHash);
    const fRight = featuresByHash.get(d.rightHash);
    if (!fLeft || !fRight || d.choice === "skip") return;

    const vL = featureVectorNormalized(fLeft);
    const vR = featureVectorNormalized(fRight);
    const lr = Math.max(0.2, 0.36 - idx * 0.015);
    meaningfulRounds += 1;

    if (d.choice === "left" || d.choice === "right") {
      const win = d.choice === "left" ? vL : vR;
      const lose = d.choice === "left" ? vR : vL;
      formalityBias += lr * (win.formality - lose.formality);
      colorBoldness += lr * (win.boldness - lose.boldness);
      contrastPreference += lr * (win.contrast - lose.contrast);
      patternAppetite += lr * (win.pattern - lose.pattern);
    } else if (d.choice === "both") {
      const meanStep = lr * 0.35;
      formalityBias += meanStep * ((vL.formality + vR.formality) * 0.5);
      colorBoldness += meanStep * ((vL.boldness + vR.boldness) * 0.5);
      contrastPreference += meanStep * ((vL.contrast + vR.contrast) * 0.5);
      patternAppetite += meanStep * ((vL.pattern + vR.pattern) * 0.5);
    } else if (d.choice === "archive_left" || d.choice === "archive_right") {
      const rejVec = d.choice === "archive_left" ? vL : vR;
      const keepVec = d.choice === "archive_left" ? vR : vL;
      const negStep = lr * 0.9;
      formalityBias += negStep * (-rejVec.formality) + lr * 0.25 * keepVec.formality;
      colorBoldness += negStep * 0.65 * (-rejVec.boldness);
      contrastPreference += negStep * 0.5 * (-rejVec.contrast);
      patternAppetite += negStep * 0.6 * (-rejVec.pattern);
    }
  });

  const solvedLane: LaneTasteWeights = {
    calibrated: true,
    calibratedAt: nowIso,
    roundsCompleted: (prevLane?.roundsCompleted || DEFAULT_LANE_WEIGHTS.roundsCompleted) + meaningfulRounds,
    formalityBias: round2(clamp(formalityBias, -1, 1)),
    colorBoldness: round2(clamp(colorBoldness, -1, 1)),
    contrastPreference: round2(clamp(contrastPreference, -1, 1)),
    patternAppetite: round2(clamp(patternAppetite, -1, 1)),
  };

  const profile: TasteProfileConfig = {
    ...baseProfile,
    calibrated: true,
    calibratedAt: nowIso,
    roundsCompleted: baseProfile.roundsCompleted + meaningfulRounds,
    dismissedPrompt: true,
    includeArchiveSignals: includeArchive,
    lanes: {
      ...(baseProfile.lanes || {}),
      [lane]: solvedLane,
    },
  };

  const { archetype, summary } = describeLaneTasteArchetype(lane, solvedLane);
  return { profile, archetype, summary };
}

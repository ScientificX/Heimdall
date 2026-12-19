import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getTodayRenderUsage,
  releaseReservedRenderCredit,
  tryReserveRenderCredit,
} from "../core/auth";
import { getBakeQueue } from "./bake-queue";
import {
  getDataDir,
  isMultiUserInitialized,
  loadConfig,
  resolveUserProfileRefRelPath,
} from "../core/config";
import {
  commitLookbooksAndDequeueBatch,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getDbRevision,
  getPairwiseAffinityMap,
  type LookbookEntry,
} from "../db";
import {
  buildSemanticKey,
  computeOutfitHash,
  generateRankedOutfits,
} from "../styling/engine";
import {
  checkEnrichmentWorkerHealth,
  composeTriptychRecipeWithWorker,
  sliceTriptychWithWorker,
} from "../enrichment/client";
import {
  assertSpoolBudget,
  enqueueJob,
  FatalJobError,
  getJob,
  getJobSpoolDir,
  JobConflictError,
  type JobHandlerContext,
  type JobStageOutcome,
  listJobs,
  PauseJobError,
  resolveSpoolRelPath,
  resumeJob,
  RetryableJobError,
  toSpoolRelPath,
  waitForJob,
} from "../jobs/queue";
import { logError, logInfo, logWarn } from "../observability/logger";
import {
  cleanupSupersededLookbookMedia,
  dispatchMultimodalImageRender,
  type EffectiveRenderSettings,
  evaluateRenderDegradation,
  resolveEffectiveRenderSettings,
} from "./generator";
import {
  buildTriptychLookbookPrompt,
  type TriptychPromptPanelInput,
} from "./prompts";
import {
  detectImageMagic,
  getMediaStore,
  inferContentType,
  normalizeMediaRelPath,
  parseImageDimensions,
} from "../core/media-store";
import {
  formatOutfitPlusTitle,
  isBlazerGarment,
  isBottomGarment,
} from "../styling/style-packs";
import {
  extractOutfitStyleFeatures,
  isPiecesEligibleForStyleLane,
} from "../styling/taste-calibrator";
import { resolveStyleLane, STYLE_LANE_IDS } from "../../shared/taste-lanes";
import { getCurrentTenant, runWithTenant } from "../core/tenant-context";
import type {
  AppConfig,
  AuthUser,
  BakeQueueItem,
  DailyForecastSummary,
  DayMode,
  Garment,
  ImageGenProvider,
  JobRecord,
  LookbookRenderMeta,
  OutfitSlots,
  OutfitStyleFeatures,
  ScoredOutfit,
  StyleLaneId,
  StylePackId,
  TriptychJobRecord,
  TriptychJobStatus,
  TriptychPanelOutfitSummary,
  TriptychPreviewSummary,
  TriptychTripletRecord,
} from "../../types";
import { peekCachedTodayForecast } from "../styling/weather";


export const MAX_STORED_TRIPTYCH_JOBS = 12;
const TRIPTYCH_PREVIEW_CACHE_GLOBAL = "__heimdallTriptychPreviewCache";
const MAX_TRIPTYCH_PREVIEW_CACHE = 32;

function getTriptychPreviewCache(): Map<string, TriptychPreviewSummary> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, TriptychPreviewSummary> | undefined
  >;
  if (!g[TRIPTYCH_PREVIEW_CACHE_GLOBAL]) {
    g[TRIPTYCH_PREVIEW_CACHE_GLOBAL] = new Map();
  }
  return g[TRIPTYCH_PREVIEW_CACHE_GLOBAL]!;
}

function buildStarterTriptychPreviewCacheKey(
  tenantKey: string,
  rev: number,
  tripletTarget: number,
  cfg: ReturnType<typeof loadConfig>,
  archivedCount: number
): string {
  const tp = cfg.tasteProfile;
  const lanesKey = STYLE_LANE_IDS.map((k) => {
    const l = tp.lanes?.[k];
    return l
      ? `${k}:${l.calibrated ? 1 : 0}:${l.formalityBias}:${l.colorBoldness}:${l.contrastPreference}:${l.patternAppetite}`
      : `${k}:0`;
  }).join("|");
  const tasteKey = `${tp.calibrated ? 1 : 0}:${tp.cohesionCalibrated ? 1 : 0}:${tp.includeArchiveSignals ? 1 : 0}:${tp.formalityBias}:${tp.formalityCohesion}:${tp.colorBoldness}:${tp.contrastPreference}:${tp.patternAppetite}:${lanesKey}`;
  return `${tenantKey}|${rev}|${tripletTarget}|${cfg.userProfile.stylePack}|${cfg.features.includeIncomingOrders ? 1 : 0}|${cfg.features.liveLookbookGeneration ? 1 : 0}|${cfg.location.thermalOffsetC}|${cfg.location.officeTempC}|${tasteKey}|${archivedCount}`;
}

interface CandidateWithMeta {
  outfit: ScoredOutfit;
  features: OutfitStyleFeatures;
  eligibleLanes: StyleLaneId[];
  heroIds: string[];
}

export async function hasTenantProfileRef(userSlug: string): Promise<boolean> {
  const cfg = loadConfig(userSlug);
  const store = getMediaStore();
  const primaryRel = resolveUserProfileRefRelPath(cfg);
  if (await store.exists(userSlug, primaryRel)) return true;
  if (primaryRel !== "reference/profile_ref.jpg") {
    return store.exists(userSlug, "reference/profile_ref.jpg");
  }
  return false;
}

export async function readProfileRefImage(
  userSlug: string
): Promise<{ mimeType: string; data: string } | null> {
  const cfg = loadConfig(userSlug);
  const store = getMediaStore();
  const candidates = [resolveUserProfileRefRelPath(cfg), "reference/profile_ref.jpg"];
  for (const rel of candidates) {
    const obj = await store.getObject(userSlug, rel);
    if (obj && obj.buffer.length > 0) {
      return {
        mimeType: obj.contentType || "image/jpeg",
        data: obj.buffer.toString("base64"),
      };
    }
  }
  return null;
}

function buildBenchmarkWeather(tempC = 12, rainRisk = false): DailyForecastSummary {
  return {
    date: new Date().toISOString().slice(0, 10),
    dayName: "Today",
    morningCommute: {
      label: "Morning",
      tempC,
      feelsLikeC: tempC - 1,
      rainProbPct: rainRisk ? 65 : 15,
      rainMm: rainRisk ? 1.2 : 0,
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
      rainProbPct: rainRisk ? 60 : 15,
      rainMm: rainRisk ? 0.9 : 0,
      windKmh: 16,
      summary: `${tempC - 1}°C`,
    },
    commuteRainRisk: rainRisk,
    effectiveTempC: tempC,
  };
}

export function computeLaneLookbookCounts(
  allGarments: Garment[],
  lookbooks: LookbookEntry[]
): Map<StyleLaneId, number> {
  const byId = new Map(allGarments.map((g) => [g.id, g]));
  const counts = new Map<StyleLaneId, number>(STYLE_LANE_IDS.map((l) => [l, 0]));

  for (const lb of lookbooks) {
    const pieces = lb.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
    if (pieces.length < 2) continue;
    const features = extractOutfitStyleFeatures(pieces);
    for (const lane of STYLE_LANE_IDS) {
      if (isPiecesEligibleForStyleLane(lb.garmentIds, features, byId, lane)) {
        counts.set(lane, (counts.get(lane) || 0) + 1);
      }
    }
  }
  return counts;
}

function extractHeroAnchorIds(slots: OutfitSlots): string[] {
  return [
    slots.baseTop.id,
    slots.trousers?.id,
    slots.blazer?.id,
    slots.outerwear?.id,
    slots.midLayer?.id,
  ].filter(Boolean) as string[];
}

function collectCutoutUrls(slots: OutfitSlots): string[] {
  return [
    slots.outerwear,
    slots.blazer,
    slots.midLayer,
    slots.baseTop,
    slots.trousers,
    slots.footwear,
  ]
    .filter(Boolean)
    .map((g) => g!.cutoutImage || g!.cardImage);
}

function toPanelSummary(
  position: "left" | "center" | "right",
  cand: CandidateWithMeta
): TriptychPanelOutfitSummary {
  return {
    position,
    signatureHash: cand.outfit.signatureHash,
    semanticKey: cand.outfit.semanticKey,
    dayMode: cand.outfit.dayMode,
    styleLane: resolveStyleLane(cand.outfit.dayMode),
    formalityBucket: cand.features.bucket,
    title: formatOutfitPlusTitle(cand.outfit.slots),
    totalScore: cand.outfit.totalScore,
    garmentIds: cand.outfit.garmentIds,
    cutoutImages: collectCutoutUrls(cand.outfit.slots),
    lookbookUrl: null,
  };
}

/**
 * Submodular Maximal Marginal Utility (MMU) + Calibration-Seeding starter selector.
 * Selects 3*K unphotographed outfits maximizing score, anchor coverage, feature variance,
 * and StyleLane deficit seeding (>= 2 lookbooks per feasible lane).
 */
export function buildStarterTriptychPreview(
  requestedTriplets = 3
): TriptychPreviewSummary {
  const cfg = loadConfig();
  const tripletTarget = Math.max(1, Math.min(6, Math.round(requestedTriplets)));
  const rev = getDbRevision();
  const archivedFilter = getArchivedCombinationFilter();
  const tenantKey = path.resolve(getDataDir());
  const previewCache = getTriptychPreviewCache();
  const cacheKey = buildStarterTriptychPreviewCacheKey(
    tenantKey,
    rev,
    tripletTarget,
    cfg,
    archivedFilter.hashes.size
  );
  const cached = previewCache.get(cacheKey);
  if (cached) {
    previewCache.delete(cacheKey);
    previewCache.set(cacheKey, cached);
    return structuredClone(cached);
  }

  const rawGarments = getAllGarments();
  const lookbooks = getAllLookbooks();
  const affinity = getPairwiseAffinityMap();

  const activeWearable = rawGarments.filter(
    (g) =>
      g.category !== "accessory" &&
      (g.status === "owned" || (g.status === "incoming" && cfg.features.includeIncomingOrders))
  );
  // Use clean synthetic pool so newly onboarded or freshly worn items don't starve starter lookbook selection
  const cleanPool: Garment[] = activeWearable.map((g) => ({
    ...g,
    status: "owned",
    laundryState: "clean_ready",
  }));
  const byId = new Map(cleanPool.map((g) => [g.id, g]));

  const baselineLaneCounts = computeLaneLookbookCounts(cleanPool, lookbooks);
  const lanesReadyBefore = STYLE_LANE_IDS.filter((l) => (baselineLaneCounts.get(l) || 0) >= 2);

  const casualLaneSeedPool = cleanPool.filter(
    (g) =>
      g.formality <= 3 &&
      g.category !== "blazer_suit" &&
      !(g.category === "outerwear" && g.subcategory === "overcoat")
  );

  const sweeps: Array<{ mode: DayMode; tempC: number; pool: Garment[] }> = [
    { mode: "sharp_tailoring", tempC: 11, pool: cleanPool },
    { mode: "office_smart", tempC: 12, pool: cleanPool },
    { mode: "evening_drinks", tempC: 10, pool: cleanPool },
    { mode: "zero_iron_rush", tempC: 12, pool: cleanPool },
    { mode: "casual_weekend", tempC: 14, pool: cleanPool },
    { mode: "casual_weekend", tempC: 15, pool: casualLaneSeedPool },
    { mode: "casual_weekend", tempC: 21, pool: casualLaneSeedPool },
  ];

  const universeMap = new Map<string, CandidateWithMeta>();
  for (const sw of sweeps) {
    const ranked = generateRankedOutfits(
      sw.pool,
      sw.mode,
      buildBenchmarkWeather(sw.tempC, false),
      affinity,
      lookbooks,
      {
        limit: 42,
        archivedFilter,
        overrideWishlist: false,
      }
    );
    for (const o of ranked) {
      if (o.lookbookMatchType === "exact") continue;
      if (universeMap.has(o.signatureHash)) continue;
      const pieces = o.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
      const features = extractOutfitStyleFeatures(pieces);
      const eligibleLanes = STYLE_LANE_IDS.filter((lane) =>
        isPiecesEligibleForStyleLane(o.garmentIds, features, byId, lane)
      );
      universeMap.set(o.signatureHash, {
        outfit: o,
        features,
        eligibleLanes,
        heroIds: extractHeroAnchorIds(o.slots),
      });
    }
  }

  const universe = [...universeMap.values()];
  const desiredOutfits = Math.min(
    tripletTarget * 3,
    Math.floor(universe.length / 3) * 3
  );

  const selected: CandidateWithMeta[] = [];
  const selectedHashes = new Set<string>();
  const coveredHeroIds = new Set<string>();
  const heroUsageCounts = new Map<string, number>();
  const simLaneCounts = new Map<StyleLaneId, number>(baselineLaneCounts);
  let simHighLowCount = 0;

  while (selected.length < desiredOutfits) {
    let bestCand: CandidateWithMeta | null = null;
    let bestUtility = -Infinity;

    for (const cand of universe) {
      if (selectedHashes.has(cand.outfit.signatureHash)) continue;

      const normScore = (cand.outfit.totalScore - 65) / 35;
      let newAnchors = 0;
      let repeatPenalty = 0;
      for (const hid of cand.heroIds) {
        if (!coveredHeroIds.has(hid)) newAnchors += 1;
        repeatPenalty += heroUsageCounts.get(hid) || 0;
      }

      // Calibration-seeding deficit bonus: guarantee reaching >= 2 lookbooks in every feasible lane
      // before adding 3rd/4th redundant outfits to already-unlocked formal lanes
      let laneDeficitBonus = 0;
      for (const lane of cand.eligibleLanes) {
        const cur = simLaneCounts.get(lane) || 0;
        if (cur === 0) laneDeficitBonus += 0.85;
        else if (cur === 1) laneDeficitBonus += 0.75;
        else if (cur === 2) laneDeficitBonus += 0.08;
      }
      if (cand.features.bucket === "high_low_mix" && simHighLowCount < 2) {
        laneDeficitBonus += 0.18;
      }

      // Feature-space dispersion within same lane for informative A/B taste duels
      let minFeatDist = 1.0;
      for (const prev of selected) {
        const dB = cand.features.colorBoldness - prev.features.colorBoldness;
        const dC = cand.features.contrastDeltaL - prev.features.contrastDeltaL;
        const dP = cand.features.patternIntensity - prev.features.patternIntensity;
        const dist = Math.sqrt(dB * dB + dC * dC + dP * dP);
        if (dist < minFeatDist) minFeatDist = dist;
      }

      const utility =
        normScore +
        0.15 * newAnchors +
        laneDeficitBonus +
        0.14 * minFeatDist -
        0.26 * repeatPenalty;

      if (utility > bestUtility) {
        bestUtility = utility;
        bestCand = cand;
      }
    }

    if (!bestCand) break;
    selected.push(bestCand);
    selectedHashes.add(bestCand.outfit.signatureHash);
    for (const hid of bestCand.heroIds) {
      coveredHeroIds.add(hid);
      heroUsageCounts.set(hid, (heroUsageCounts.get(hid) || 0) + 1);
    }
    for (const lane of bestCand.eligibleLanes) {
      simLaneCounts.set(lane, (simLaneCounts.get(lane) || 0) + 1);
    }
    if (bestCand.features.bucket === "high_low_mix") {
      simHighLowCount += 1;
    }
  }

  // Partition into lighting-coherent triplets with disjoint primary anchors inside each 3-panel frame
  const orderedPool = [...selected].sort((a, b) => {
    const aEve = a.outfit.dayMode === "evening_drinks" ? 1 : 0;
    const bEve = b.outfit.dayMode === "evening_drinks" ? 1 : 0;
    if (aEve !== bEve) return aEve - bEve;
    return b.outfit.totalScore - a.outfit.totalScore;
  });

  const triplets: TriptychTripletRecord[] = [];
  const remaining = [...orderedPool];
  let tIdx = 0;

  while (remaining.length >= 3) {
    const first = remaining.shift()!;
    const pickDisjointPartner = (already: CandidateWithMeta[]): CandidateWithMeta => {
      const usedPrimary = new Set<string>();
      for (const item of already) {
        usedPrimary.add(item.outfit.slots.baseTop.id);
        if (item.outfit.slots.blazer) usedPrimary.add(item.outfit.slots.blazer.id);
        if (item.outfit.slots.outerwear) usedPrimary.add(item.outfit.slots.outerwear.id);
      }
      let bestIdx = 0;
      let bestOverlap = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        const sameLighting =
          (cand.outfit.dayMode === "evening_drinks") ===
          (first.outfit.dayMode === "evening_drinks");
        let overlap = sameLighting ? 0 : 1.5;
        if (usedPrimary.has(cand.outfit.slots.baseTop.id)) overlap += 3;
        if (cand.outfit.slots.blazer && usedPrimary.has(cand.outfit.slots.blazer.id)) overlap += 2;
        if (cand.outfit.slots.outerwear && usedPrimary.has(cand.outfit.slots.outerwear.id)) overlap += 2;
        if (overlap < bestOverlap) {
          bestOverlap = overlap;
          bestIdx = i;
        }
      }
      return remaining.splice(bestIdx, 1)[0];
    };

    const second = pickDisjointPartner([first]);
    const third = pickDisjointPartner([first, second]);
    const eveCount = [first, second, third].filter(
      (c) => c.outfit.dayMode === "evening_drinks"
    ).length;

    triplets.push({
      tripletIndex: tIdx++,
      lightingTheme: eveCount >= 2 ? "evening_city" : "daylight_tailoring",
      status: "planned",
      panels: [
        toPanelSummary("left", first),
        toPanelSummary("center", second),
        toPanelSummary("right", third),
      ],
    });
  }

  const allCoveredIds = new Set<string>();
  for (const t of triplets) {
    for (const p of t.panels) {
      for (const gid of p.garmentIds) allCoveredIds.add(gid);
    }
  }

  const lanesReadyAfter = STYLE_LANE_IDS.filter((l) => (simLaneCounts.get(l) || 0) >= 2);
  const totalActive = activeWearable.length;

  const result: TriptychPreviewSummary = {
    tripletCount: triplets.length,
    outfitCount: triplets.length * 3,
    uniqueGarmentsCovered: allCoveredIds.size,
    totalActiveGarments: totalActive,
    coveragePct:
      totalActive > 0 ? Math.round((allCoveredIds.size / totalActive) * 1000) / 10 : 0,
    lanesReadyBefore,
    lanesReadyAfter,
    triplets,
  };
  if (previewCache.size >= MAX_TRIPTYCH_PREVIEW_CACHE) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey !== undefined) {
      previewCache.delete(oldestKey);
    }
  }
  previewCache.set(cacheKey, structuredClone(result));
  return result;
}

export function reconstructSlotsFromGarmentIds(
  garmentIds: string[],
  byId: Map<string, Garment>
): OutfitSlots | null {
  const pieces = garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
  const footwear = pieces.find((g) => g.category === "footwear");
  const trousers = pieces.find((g) => isBottomGarment(g)) || null;
  const onePiece = pieces.find((g) => g.category === "dress_jumpsuit") || null;
  if (!footwear || (!trousers && !onePiece)) return null;

  const blazer = pieces.find((g) => isBlazerGarment(g)) || null;
  const outerwear =
    pieces.find((g) => g.category === "outerwear" || g.subcategory === "overshirt") || null;

  if (onePiece && !trousers) {
    const midLayer =
      pieces.find(
        (g) =>
          g.id !== onePiece.id &&
          g.id !== footwear.id &&
          g.id !== blazer?.id &&
          g.id !== outerwear?.id
      ) || null;
    return { baseTop: onePiece, midLayer, blazer, outerwear, trousers: null, footwear };
  }
  if (!trousers) return null;

  const uppers = pieces.filter(
    (g) =>
      g.id !== trousers.id &&
      g.id !== footwear.id &&
      g.id !== blazer?.id &&
      g.id !== outerwear?.id
  );
  if (uppers.length === 0) return null;
  const baseTop =
    uppers.find((u) => u.category === "shirt" || u.category === "polo_tee") || uppers[0];
  const midLayer = uppers.find((u) => u.id !== baseTop.id) || null;
  return { baseTop, midLayer, blazer, outerwear, trousers, footwear };
}

function buildTripletRecordFromResolved(
  entries: Array<{ slots: OutfitSlots; dayMode: DayMode; features: OutfitStyleFeatures }>,
  tripletIndex = 0,
  explicitTheme?: "evening_city" | "daylight_tailoring"
): TriptychTripletRecord {
  const positions: Array<"left" | "center" | "right"> = ["left", "center", "right"];
  const panels = entries.slice(0, 3).map((v, idx) => {
    const hash = computeOutfitHash(v.slots);
    const garmentIds = [
      v.slots.outerwear?.id,
      v.slots.blazer?.id,
      v.slots.midLayer?.id,
      v.slots.baseTop.id,
      v.slots.trousers?.id,
      v.slots.footwear.id,
    ].filter(Boolean) as string[];
    return {
      position: positions[idx],
      signatureHash: hash,
      semanticKey: buildSemanticKey(v.slots),
      dayMode: v.dayMode,
      styleLane: resolveStyleLane(v.dayMode),
      formalityBucket: v.features.bucket,
      title: formatOutfitPlusTitle(v.slots),
      totalScore: 90,
      garmentIds,
      cutoutImages: collectCutoutUrls(v.slots),
      lookbookUrl: null,
    } satisfies TriptychPanelOutfitSummary;
  }) as [
    TriptychPanelOutfitSummary,
    TriptychPanelOutfitSummary,
    TriptychPanelOutfitSummary,
  ];

  const eveCount = entries.slice(0, 3).filter((v) => v.dayMode === "evening_drinks").length;
  return {
    tripletIndex,
    lightingTheme: explicitTheme ?? (eveCount >= 2 ? "evening_city" : "daylight_tailoring"),
    status: "planned",
    panels,
  };
}

export function isSettingsTriptychPackCapable(settings: EffectiveRenderSettings): boolean {
  if (settings.blockedReason) return false;
  if (settings.provider === "gemini_direct" && !settings.apiKey) return false;
  if (!/gemini-3/i.test(settings.model || "")) return false;
  // BYOK gemini_direct ignores globalImg.protocol
  if (settings.provider !== "gemini_direct" && settings.protocol === "openai_chat") return false;
  return true;
}

export async function evaluateBakeQueuePackEligibility(opts: {
  user: AuthUser;
  cfg: AppConfig;
  targetItems: BakeQueueItem[];
  packMode?: "auto" | "singles";
  useProfileRef?: boolean;
  workerHealthy?: boolean;
  hasProfileRef?: boolean;
}): Promise<{ eligible: boolean; reason?: string; settings: EffectiveRenderSettings }> {
  const settings = resolveEffectiveRenderSettings(opts.cfg, opts.user);
  if (opts.packMode === "singles") {
    return { eligible: false, reason: "pack_mode_singles", settings };
  }
  if (opts.targetItems.length < 3) {
    return { eligible: false, reason: "fewer_than_3_items", settings };
  }
  if (!opts.cfg.features.liveLookbookGeneration) {
    return { eligible: false, reason: "live_gen_disabled", settings };
  }
  if (settings.blockedReason) {
    return { eligible: false, reason: "gateway_blocked", settings };
  }
  if (settings.provider === "gemini_direct" && !settings.apiKey) {
    return { eligible: false, reason: "missing_api_key", settings };
  }
  if (!/gemini-3/i.test(settings.model || "")) {
    return { eligible: false, reason: "model_no_2k", settings };
  }
  if (settings.provider !== "gemini_direct" && settings.protocol === "openai_chat") {
    return { eligible: false, reason: "openai_chat_protocol", settings };
  }
  if (opts.useProfileRef !== false) {
    const hasRef = opts.hasProfileRef ?? (await hasTenantProfileRef(opts.user.slug));
    if (!hasRef) {
      return { eligible: false, reason: "missing_profile_ref", settings };
    }
  }
  const workerOk = opts.workerHealthy ?? (await checkEnrichmentWorkerHealth()).ok;
  if (!workerOk) {
    return { eligible: false, reason: "worker_unhealthy", settings };
  }
  return { eligible: true, settings };
}

interface ResolvedBakePackItem {
  origIdx: number;
  item: BakeQueueItem;
  slots: OutfitSlots;
  dayMode: DayMode;
  features: OutfitStyleFeatures;
  garmentIdSet: Set<string>;
}

function countUnionSize(a: Set<string>, b: Set<string>, c?: Set<string>): number {
  const union = new Set<string>(a);
  for (const id of b) union.add(id);
  if (c) {
    for (const id of c) union.add(id);
  }
  return union.size;
}

function unionTier(unionSize: number): number {
  if (unionSize <= 9) return 0; // <= 10 refs including profile photo
  if (unionSize <= 13) return 1; // <= 14 direct_cards cap
  return 2;
}

function packResolvedPartition(
  items: ResolvedBakePackItem[]
): { groups: ResolvedBakePackItem[][]; leftover: ResolvedBakePackItem[] } {
  const pool = [...items];
  const groups: ResolvedBakePackItem[][] = [];

  while (pool.length >= 3) {
    let pickIndices: [number, number, number] = [0, 1, 2];

    if (pool.length <= 24) {
      let bestTier = Infinity;
      let bestUnion = Infinity;
      for (let i = 0; i < pool.length - 2; i++) {
        for (let j = i + 1; j < pool.length - 1; j++) {
          for (let k = j + 1; k < pool.length; k++) {
            const uSize = countUnionSize(
              pool[i].garmentIdSet,
              pool[j].garmentIdSet,
              pool[k].garmentIdSet
            );
            const tier = unionTier(uSize);
            if (tier < bestTier || (tier === bestTier && uSize < bestUnion)) {
              bestTier = tier;
              bestUnion = uSize;
              pickIndices = [i, j, k];
            }
          }
        }
      }
    } else {
      let bestJ = 1;
      let bestPairUnion = Infinity;
      for (let j = 1; j < pool.length; j++) {
        const uSize = countUnionSize(pool[0].garmentIdSet, pool[j].garmentIdSet);
        if (uSize < bestPairUnion) {
          bestPairUnion = uSize;
          bestJ = j;
        }
      }
      let bestK = bestJ === 1 ? 2 : 1;
      let bestTier = Infinity;
      let bestTripleUnion = Infinity;
      for (let k = 1; k < pool.length; k++) {
        if (k === bestJ) continue;
        const uSize = countUnionSize(
          pool[0].garmentIdSet,
          pool[bestJ].garmentIdSet,
          pool[k].garmentIdSet
        );
        const tier = unionTier(uSize);
        if (tier < bestTier || (tier === bestTier && uSize < bestTripleUnion)) {
          bestTier = tier;
          bestTripleUnion = uSize;
          bestK = k;
        }
      }
      const sorted = [0, bestJ, bestK].sort((a, b) => a - b);
      pickIndices = [sorted[0], sorted[1], sorted[2]];
    }

    const [i, j, k] = pickIndices;
    const chosen = [pool[i], pool[j], pool[k]];
    pool.splice(k, 1);
    pool.splice(j, 1);
    pool.splice(i, 1);
    groups.push(chosen);
  }

  return { groups, leftover: pool };
}

// Keep the primary workday modes in this order so homogeneous triptychs are prioritized
// consistently; casual/evening groups follow and the evening/daylight split still applies.
const DAY_MODE_GROUP_ORDER: readonly DayMode[] = [
  "office_smart",
  "sharp_tailoring",
  "zero_iron_rush",
  "casual_weekend",
  "evening_drinks",
];

function packResolvedByDayMode(
  items: ResolvedBakePackItem[]
): { groups: ResolvedBakePackItem[][]; leftover: ResolvedBakePackItem[] } {
  const buckets = new Map<DayMode, ResolvedBakePackItem[]>();
  for (const item of items) {
    const bucket = buckets.get(item.dayMode);
    if (bucket) bucket.push(item);
    else buckets.set(item.dayMode, [item]);
  }

  const groups: ResolvedBakePackItem[][] = [];
  const leftovers: ResolvedBakePackItem[] = [];
  const orderedModes = [
    ...DAY_MODE_GROUP_ORDER,
    ...Array.from(buckets.keys()).filter((mode) => !DAY_MODE_GROUP_ORDER.includes(mode)),
  ];

  // A triptych should stay inside one day mode while that mode has enough looks for a
  // complete trio. Only the residues are allowed to cross mode boundaries.
  for (const mode of orderedModes) {
    const bucket = buckets.get(mode);
    if (!bucket || bucket.length === 0) continue;
    const packed = packResolvedPartition(bucket);
    groups.push(...packed.groups);
    leftovers.push(...packed.leftover);
  }

  if (leftovers.length < 3) return { groups, leftover: leftovers };

  // Restore queue order before the cross-mode fallback so the union-minimization tie-breaks
  // and panel order stay deterministic and independent of mode bucketing.
  leftovers.sort((a, b) => a.origIdx - b.origIdx);
  const crossed = packResolvedPartition(leftovers);
  groups.push(...crossed.groups);
  return { groups, leftover: crossed.leftover };
}

export function planBakeQueuePacking(
  items: BakeQueueItem[],
  garmentsById: Map<string, Garment>
): { triplets: TriptychTripletRecord[]; singles: BakeQueueItem[] } {
  const daylightPool: ResolvedBakePackItem[] = [];
  const eveningPool: ResolvedBakePackItem[] = [];
  const invalidSingles: Array<{ origIdx: number; item: BakeQueueItem }> = [];

  for (let origIdx = 0; origIdx < items.length; origIdx++) {
    const item = items[origIdx];
    const slots = reconstructSlotsFromGarmentIds(item.garmentIds, garmentsById);
    if (!slots) {
      invalidSingles.push({ origIdx, item });
      continue;
    }
    const pieces = item.garmentIds.map((id) => garmentsById.get(id)).filter(Boolean) as Garment[];
    const dayMode: DayMode = item.dayMode || "office_smart";
    const resolved: ResolvedBakePackItem = {
      origIdx,
      item,
      slots,
      dayMode,
      features: extractOutfitStyleFeatures(pieces),
      garmentIdSet: new Set(item.garmentIds),
    };
    if (dayMode === "evening_drinks") {
      eveningPool.push(resolved);
    } else {
      daylightPool.push(resolved);
    }
  }

  const daylightPacked = packResolvedByDayMode(daylightPool);
  const eveningPacked = packResolvedByDayMode(eveningPool);

  const triplets: TriptychTripletRecord[] = [];
  let tIdx = 0;
  for (const grp of daylightPacked.groups) {
    triplets.push(buildTripletRecordFromResolved(grp, tIdx++, "daylight_tailoring"));
  }
  for (const grp of eveningPacked.groups) {
    triplets.push(buildTripletRecordFromResolved(grp, tIdx++, "evening_city"));
  }

  const singlesWithOrder: Array<{ origIdx: number; item: BakeQueueItem }> = [
    ...invalidSingles,
    ...daylightPacked.leftover.map((r) => ({ origIdx: r.origIdx, item: r.item })),
    ...eveningPacked.leftover.map((r) => ({ origIdx: r.origIdx, item: r.item })),
  ].sort((a, b) => a.origIdx - b.origIdx);

  return {
    triplets,
    singles: singlesWithOrder.map((s) => s.item),
  };
}

export function buildBakeQueueTripletRecord(): TriptychTripletRecord | null {
  const queue = getBakeQueue();
  const garments = getAllGarments();
  const byId = new Map(garments.map((g) => [g.id, g]));

  const valid: Array<{ slots: OutfitSlots; dayMode: DayMode; features: OutfitStyleFeatures }> = [];
  for (const q of queue) {
    if (valid.length >= 3) break;
    const slots = reconstructSlotsFromGarmentIds(q.garmentIds, byId);
    if (!slots) continue;
    const pieces = q.garmentIds.map((id) => byId.get(id)).filter(Boolean) as Garment[];
    valid.push({
      slots,
      dayMode: q.dayMode || "office_smart",
      features: extractOutfitStyleFeatures(pieces),
    });
  }
  if (valid.length < 3) return null;

  return buildTripletRecordFromResolved(valid, 0);
}

export async function loadGarmentReferenceImage(
  userSlug: string,
  garment: Garment
): Promise<{ mimeType: string; data: string } | null> {
  const store = getMediaStore();
  const urls = [garment.cardImage, garment.cutoutImage].filter(Boolean);
  for (const apiUrl of urls) {
    if (apiUrl.startsWith("/api/media/")) {
      const rel = normalizeMediaRelPath(apiUrl.slice("/api/media/".length));
      const obj = await store.getObject(userSlug, rel);
      if (obj && obj.buffer.length > 0) {
        const magic = detectImageMagic(obj.buffer);
        return {
          mimeType: magic?.mime || obj.contentType || inferContentType(rel),
          data: obj.buffer.toString("base64"),
        };
      }
    } else if (apiUrl.startsWith("/placeholders/")) {
      const placeholdersRoot = path.resolve(process.cwd(), "public", "placeholders");
      const pubPath = path.resolve(process.cwd(), "public", apiUrl.slice(1));
      if (pubPath.startsWith(placeholdersRoot + path.sep) && fs.existsSync(pubPath)) {
        const buf = fs.readFileSync(pubPath);
        if (buf.length > 0) {
          const magic = detectImageMagic(buf);
          return {
            mimeType: magic?.mime || inferContentType(pubPath),
            data: buf.toString("base64"),
          };
        }
      }
    }
  }
  return null;
}

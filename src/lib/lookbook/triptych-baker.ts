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

const MAX_STORED_TRIPTYCH_JOBS = 12;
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

async function readProfileRefImage(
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

  const daylightPacked = packResolvedPartition(daylightPool);
  const eveningPacked = packResolvedPartition(eveningPool);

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

async function loadGarmentReferenceImage(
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

function resolveMaxDirectTriptychRefs(model: string): number {
  return /gemini-2\.5/i.test(model) ? 4 : 14;
}

function getOrderedPanelGarments(
  slots: OutfitSlots
): Array<{ role: string; garment: Garment }> {
  const raw: Array<{ role: string; garment: Garment | null | undefined }> = [
    { role: "OUTER", garment: slots.outerwear },
    { role: "BLAZER", garment: slots.blazer },
    { role: "KNIT", garment: slots.midLayer },
    {
      role: slots.baseTop.category === "dress_jumpsuit" ? "ONE-PIECE" : "TOP",
      garment: slots.baseTop,
    },
    {
      role: slots.trousers?.category === "skirt" ? "SKIRT" : "BOTTOM",
      garment: slots.trousers,
    },
    { role: "SHOES", garment: slots.footwear },
  ];
  return raw.filter(
    (entry): entry is { role: string; garment: Garment } => Boolean(entry.garment)
  );
}

interface TriptychJobPayload {
  stylePack: StylePackId;
  source: "starter_mmu" | "bake_queue";
  useProfileRef: boolean;
  totalTriplets: number;
}

interface TriptychJobCheckpoint {
  triplets: TriptychTripletRecord[];
  completedTriplets: number;
  generatedLookbooksCount: number;
  creditsCharged: number;
  unlockedCalibrationLanes: StyleLaneId[];
  activeTripletIndex: number | null;
  reservedCreditDate?: string;
  creditSource?: "shared" | "byok";
  refMode?: "direct_cards" | "panel_boards";
  panelBoardSpoolPaths?: string[];
  usedBackdropIds?: string[];
  panelBackdropIds?: string[];
  renderProvider?: ImageGenProvider;
  renderProtocol?: string;
  renderModel?: string;
  fellBackFromImageSize?: boolean;
  fellBackFromAspectRatio?: boolean;
  rawWidth?: number;
  rawHeight?: number;
  recipeSpoolPath?: string;
  rawSpoolPath?: string;
  rawMimeType?: string;
  lastError?: string;
}

function clearActiveTripletTransientFields(cp: TriptychJobCheckpoint): void {
  delete cp.refMode;
  delete cp.panelBoardSpoolPaths;
  delete cp.recipeSpoolPath;
  delete cp.rawSpoolPath;
  delete cp.rawMimeType;
  delete cp.panelBackdropIds;
  delete cp.renderProvider;
  delete cp.renderProtocol;
  delete cp.renderModel;
  delete cp.fellBackFromImageSize;
  delete cp.fellBackFromAspectRatio;
  delete cp.rawWidth;
  delete cp.rawHeight;
}

function writeSpoolFileAtomic(absPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function unlinkSafe(absPath: string | null | undefined): void {
  if (!absPath) return;
  try {
    fs.unlinkSync(absPath);
  } catch {
    // ignore missing file
  }
}

function refundCheckpointCreditIfToday(userId: string, cp: TriptychJobCheckpoint): void {
  if (!cp.reservedCreditDate) return;
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (cp.reservedCreditDate === todayUtc && isMultiUserInitialized()) {
    const source: "shared" | "byok" = cp.creditSource === "byok" ? "byok" : "shared";
    releaseReservedRenderCredit(userId, source, cp.reservedCreditDate);
  }
  delete cp.reservedCreditDate;
  delete cp.creditSource;
}

export function jobRecordToTriptychJob(job: JobRecord): TriptychJobRecord {
  const payload = (job.payload || {}) as Partial<TriptychJobPayload>;
  const cp = (job.checkpoint || {}) as Partial<TriptychJobCheckpoint>;
  const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
  const completedTriplets =
    typeof cp.completedTriplets === "number"
      ? cp.completedTriplets
      : triplets.filter((t) => t.status === "done").length;
  const generatedLookbooksCount =
    typeof cp.generatedLookbooksCount === "number"
      ? cp.generatedLookbooksCount
      : completedTriplets * 3;
  const creditsCharged =
    typeof cp.creditsCharged === "number" ? cp.creditsCharged : completedTriplets;
  const unlockedCalibrationLanes = Array.isArray(cp.unlockedCalibrationLanes)
    ? cp.unlockedCalibrationLanes
    : [];

  const mappedStatus: TriptychJobStatus =
    job.status === "paused"
      ? "quota_paused"
      : job.status === "failed" || job.status === "cancelled"
        ? "failed"
        : job.status === "completed"
          ? "completed"
          : job.status === "running"
            ? "running"
            : "queued";

  const error =
    mappedStatus === "failed" || mappedStatus === "quota_paused"
      ? job.errorMessage || cp.lastError || undefined
      : undefined;

  return {
    jobId: job.id,
    userSlug: job.userSlug,
    stylePack: payload.stylePack || "menswear",
    source: payload.source === "bake_queue" ? "bake_queue" : "starter_mmu",
    useProfileRef: payload.useProfileRef !== false,
    status: mappedStatus,
    totalTriplets:
      typeof payload.totalTriplets === "number" ? payload.totalTriplets : triplets.length,
    completedTriplets,
    generatedLookbooksCount,
    creditsCharged,
    unlockedCalibrationLanes,
    triplets,
    ...(error ? { error } : {}),
    createdAt: new Date(job.createdAtMs).toISOString(),
    updatedAt: new Date(job.updatedAtMs).toISOString(),
  };
}

export function listTriptychJobs(): TriptychJobRecord[] {
  const tenant = getCurrentTenant();
  if (!tenant) {
    throw new Error("Tenant context required");
  }
  return listJobs({
    userSlug: tenant.slug,
    type: "triptych.run",
    limit: MAX_STORED_TRIPTYCH_JOBS,
  }).map(jobRecordToTriptychJob);
}

export function createTriptychJob(opts: {
  user: AuthUser;
  source: "starter_mmu" | "bake_queue";
  triplets: TriptychTripletRecord[];
  useProfileRef: boolean;
  traceId?: string;
}): TriptychJobRecord {
  const cfg = loadConfig(opts.user.slug);
  const triplets = structuredClone(opts.triplets);
  const payload: TriptychJobPayload = {
    stylePack: cfg.userProfile.stylePack,
    source: opts.source,
    useProfileRef: opts.useProfileRef,
    totalTriplets: triplets.length,
  };
  const checkpoint: TriptychJobCheckpoint = {
    triplets,
    completedTriplets: 0,
    generatedLookbooksCount: 0,
    creditsCharged: 0,
    unlockedCalibrationLanes: [],
    activeTripletIndex: null,
  };
  const { job } = enqueueJob({
    user: opts.user,
    type: "triptych.run",
    pool: "cv_sidecar",
    stage: "compose",
    priority: 80,
    maxAttempts: 1,
    idempotencyKey: null,
    payload: payload as unknown as Record<string, unknown>,
    checkpoint: checkpoint as unknown as Record<string, unknown>,
    progressTotal: triplets.length,
    progressLabel: `Queued ${triplets.length} triptych(s)`,
    traceId: opts.traceId,
  });
  return jobRecordToTriptychJob(job);
}

export function prepareTriptychJobForResume(
  user: AuthUser,
  jobId: string
): TriptychJobRecord | null {
  return runWithTenant(user, () => {
    const existing = getJob(jobId);
    if (!existing || existing.userSlug !== user.slug || existing.type !== "triptych.run") {
      return null;
    }
    if (
      existing.status === "queued" ||
      existing.status === "running" ||
      existing.status === "completed" ||
      existing.status === "waiting_external"
    ) {
      return jobRecordToTriptychJob(existing);
    }
    if (existing.status === "cancelled") {
      throw new JobConflictError("Cancelled triptych jobs cannot be resumed.");
    }

    const cp = structuredClone(existing.checkpoint) as unknown as TriptychJobCheckpoint;
    const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
    for (const triplet of triplets) {
      if (triplet.status !== "done") {
        triplet.status = "planned";
        delete triplet.error;
      }
    }
    cp.triplets = triplets;
    cp.activeTripletIndex = null;
    clearActiveTripletTransientFields(cp);
    delete cp.lastError;
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (cp.reservedCreditDate && cp.reservedCreditDate !== todayUtc) {
      delete cp.reservedCreditDate;
      delete cp.creditSource;
    }
    try {
      fs.rmSync(getJobSpoolDir(jobId), { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }

    const res = resumeJob(jobId, {
      userSlug: user.slug,
      stage: "compose",
      pool: "cv_sidecar",
      priority: 80,
      maxAttempts: 1,
      checkpoint: cp as unknown as Record<string, unknown>,
      progressLabel: `Resuming (${cp.completedTriplets || 0}/${triplets.length})`,
    });
    return res ? jobRecordToTriptychJob(res.job) : null;
  });
}

export async function waitForTriptychJob(
  user: AuthUser,
  jobId: string,
  timeoutMs = 240_000
): Promise<TriptychJobRecord> {
  const existing = getJob(jobId);
  if (!existing || existing.userSlug !== user.slug || existing.type !== "triptych.run") {
    throw new Error(`Triptych job '${jobId}' not found`);
  }
  const done = await waitForJob(jobId, { timeoutMs });
  return jobRecordToTriptychJob(done);
}

export async function handleTriptychJob(ctx: JobHandlerContext): Promise<JobStageOutcome> {
  const { job, user } = ctx;
  const payload = (job.payload || {}) as unknown as TriptychJobPayload;
  const cp = structuredClone(job.checkpoint || {}) as unknown as TriptychJobCheckpoint;
  const triplets = Array.isArray(cp.triplets) ? cp.triplets : [];
  cp.triplets = triplets;
  if (typeof cp.completedTriplets !== "number") {
    cp.completedTriplets = triplets.filter((t) => t.status === "done").length;
  }
  if (typeof cp.generatedLookbooksCount !== "number") {
    cp.generatedLookbooksCount = cp.completedTriplets * 3;
  }
  if (typeof cp.creditsCharged !== "number") {
    cp.creditsCharged = cp.completedTriplets;
  }
  if (!Array.isArray(cp.unlockedCalibrationLanes)) {
    cp.unlockedCalibrationLanes = [];
  }

  const cfg = loadConfig(user.slug);
  const traceId = job.traceId;
  const useProfileRef = payload.useProfileRef !== false;

  if (job.stage === "compose") {
    const triplet = triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        result: {
          completedTriplets: cp.completedTriplets,
          generatedLookbooksCount: cp.generatedLookbooksCount,
          creditsCharged: cp.creditsCharged,
          unlockedCalibrationLanes: cp.unlockedCalibrationLanes,
        },
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Baked ${cp.generatedLookbooksCount} lookbooks`,
      };
    }

    const failPreflight = (msg: string, code: string): never => {
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      cp.activeTripletIndex = null;
      throw new FatalJobError(msg, {
        code,
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    };

    if (!cfg.features.liveLookbookGeneration) {
      failPreflight("Live lookbook generation is disabled in your Settings.", "LIVE_GEN_DISABLED");
    }

    const workerHealth = await checkEnrichmentWorkerHealth();
    if (!workerHealth.ok) {
      failPreflight(
        `Enrichment CV worker is offline (${workerHealth.error || "unreachable"}). Zero credits charged.`,
        "CV_WORKER_OFFLINE"
      );
    }

    const settings = resolveEffectiveRenderSettings(cfg, user);
    if (settings.blockedReason) {
      failPreflight(settings.blockedReason, "POLICY_BLOCKED");
    }
    if (settings.provider === "gemini_direct" && !settings.apiKey) {
      failPreflight(
        "No Gemini API key configured (add a shared key in Admin or personal BYOK key in Settings).",
        "MISSING_API_KEY"
      );
    }

    if (useProfileRef) {
      const hasRef = await hasTenantProfileRef(user.slug);
      if (!hasRef) {
        failPreflight(
          "No likeness reference photo uploaded yet. Upload your reference photo or enable anonymous editorial mannequin mode.",
          "MISSING_PROFILE_REF"
        );
      }
    }

    const creditSource: "shared" | "byok" = settings.keySource === "byok" ? "byok" : "shared";
    const effectiveCap = isMultiUserInitialized()
      ? user.dailyRenderQuota
      : cfg.integrations.dailyAutoRenderCap;

    if (!cp.reservedCreditDate && isMultiUserInitialized()) {
      const resv = tryReserveRenderCredit(user.id, creditSource, effectiveCap);
      if (!resv.reserved) {
        const msg = `Daily shared render quota reached (${resv.usedAfter}/${effectiveCap}). Resume tomorrow or add a personal Gemini BYOK key.`;
        triplet.status = "quota_paused";
        triplet.error = msg;
        cp.lastError = msg;
        cp.activeTripletIndex = null;
        throw new PauseJobError(msg, {
          code: "QUOTA_PAUSED",
          checkpoint: cp as unknown as Record<string, unknown>,
        });
      }
      cp.reservedCreditDate = resv.usageDate;
      cp.creditSource = creditSource;
    }

    cp.activeTripletIndex = triplet.tripletIndex;
    triplet.status = "compositing";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Preparing references`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    const boardAbsPaths: string[] = [];
    try {
      const garments = getAllGarments();
      const byId = new Map(garments.map((g) => [g.id, g]));
      const uniqueRefs = new Map<string, { mimeType: string; data: string }>();
      const recipePanels: Array<{
        label: string;
        subtitle?: string;
        items: Array<{ role: string; name: string; imageBase64: string }>;
      }> = [];

      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panel = triplet.panels[pIdx];
        const slots = reconstructSlotsFromGarmentIds(panel.garmentIds, byId);
        if (!slots) {
          throw new Error(`Missing garments in closet for panel ${pIdx + 1} (${panel.title})`);
        }

        const orderedPieces = getOrderedPanelGarments(slots);
        const recipeItems: Array<{ role: string; name: string; imageBase64: string }> = [];
        for (const entry of orderedPieces) {
          let loaded = uniqueRefs.get(entry.garment.id);
          if (!loaded) {
            const fetched = await loadGarmentReferenceImage(user.slug, entry.garment);
            if (fetched) {
              loaded = fetched;
              uniqueRefs.set(entry.garment.id, fetched);
            }
          }
          if (loaded) {
            recipeItems.push({
              role: entry.role,
              name: entry.garment.name,
              imageBase64: loaded.data,
            });
          }
        }
        if (recipeItems.length === 0) {
          throw new Error(`Could not load garment cutouts for panel ${pIdx + 1}`);
        }
        recipePanels.push({
          label: `PANEL ${pIdx + 1}`,
          subtitle: panel.dayMode.replace(/_/g, " ").toUpperCase(),
          items: recipeItems,
        });
      }

      const maxDirectRefs = resolveMaxDirectTriptychRefs(settings.model);
      const totalDirectRefs = (useProfileRef ? 1 : 0) + uniqueRefs.size;

      if (totalDirectRefs <= maxDirectRefs) {
        cp.refMode = "direct_cards";
        delete cp.panelBoardSpoolPaths;
        delete cp.recipeSpoolPath;
        delete cp.lastError;
      } else {
        const spoolRelPaths: string[] = [];
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const board = await composeTriptychRecipeWithWorker({
            panels: [recipePanels[pIdx]],
            canvasWidth: 1080,
            canvasHeight: 1280,
          });
          const boardBuf = Buffer.from(board.webpBase64, "base64");
          assertSpoolBudget(boardBuf.byteLength);
          const boardAbs = path.join(ctx.spoolDir, `t${triplet.tripletIndex}_panel${pIdx}.webp`);
          writeSpoolFileAtomic(boardAbs, boardBuf);
          boardAbsPaths.push(boardAbs);
          spoolRelPaths.push(toSpoolRelPath(boardAbs));
        }
        cp.refMode = "panel_boards";
        cp.panelBoardSpoolPaths = spoolRelPaths;
        delete cp.recipeSpoolPath;
        delete cp.lastError;
      }

      return {
        outcome: "requeue",
        stage: "generate",
        pool: "imgen_gateway",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Rendering 16:9`,
      };
    } catch (err) {
      refundCheckpointCreditIfToday(user.id, cp);
      for (const p of boardAbsPaths) unlinkSafe(p);
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = err instanceof Error ? err.message : "Triptych recipe composition failed";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      logWarn({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_failed",
        ok: false,
        error: msg,
        meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "compose" },
      });
      throw new FatalJobError(msg, {
        code: "COMPOSE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  if (job.stage === "generate") {
    const triplet =
      (cp.activeTripletIndex !== null
        ? triplets.find((t) => t.tripletIndex === cp.activeTripletIndex)
        : undefined) || triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    if (isMultiUserInitialized() && !cp.reservedCreditDate) {
      triplet.status = "planned";
      delete triplet.error;
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      return {
        outcome: "requeue",
        stage: "compose",
        pool: "cv_sidecar",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    const refMode = cp.refMode;
    const boardAbsPaths: string[] = [];
    let spoolInvalid = false;

    if (refMode === "panel_boards") {
      const relPaths = Array.isArray(cp.panelBoardSpoolPaths) ? cp.panelBoardSpoolPaths : [];
      if (relPaths.length !== 3) {
        spoolInvalid = true;
      } else {
        for (const rel of relPaths) {
          try {
            const abs = resolveSpoolRelPath(rel);
            if (!fs.existsSync(abs)) {
              spoolInvalid = true;
              break;
            }
            boardAbsPaths.push(abs);
          } catch {
            spoolInvalid = true;
            break;
          }
        }
      }
    } else if (refMode !== "direct_cards") {
      spoolInvalid = true;
    }

    if (spoolInvalid) {
      refundCheckpointCreditIfToday(user.id, cp);
      for (const p of boardAbsPaths) unlinkSafe(p);
      if (cp.recipeSpoolPath) {
        try {
          unlinkSafe(resolveSpoolRelPath(cp.recipeSpoolPath));
        } catch {
          // ignore
        }
      }
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = "Recipe sheet spool file missing; credit refunded.";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      throw new FatalJobError(msg, {
        code: "SPOOL_MISSING",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }

    triplet.status = "generating";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Rendering 16:9`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    const rawAbsPath = path.join(ctx.spoolDir, `t${triplet.tripletIndex}_raw.bin`);
    try {
      const settings = resolveEffectiveRenderSettings(cfg, user);
      if (settings.blockedReason) {
        throw new Error(settings.blockedReason);
      }
      if (settings.provider === "gemini_direct" && !settings.apiKey) {
        throw new Error(
          "No Gemini API key configured (add a shared key in Admin or personal BYOK key in Settings)."
        );
      }

      let profileRefImg: { mimeType: string; data: string } | null = null;
      if (useProfileRef) {
        profileRefImg = await readProfileRefImage(user.slug);
        if (!profileRefImg) {
          throw new Error(
            "No likeness reference photo uploaded yet. Upload your reference photo or enable anonymous editorial mannequin mode."
          );
        }
      }

      const garments = getAllGarments();
      const byId = new Map(garments.map((g) => [g.id, g]));
      const panelSlotsList: OutfitSlots[] = [];
      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panel = triplet.panels[pIdx];
        const slots = reconstructSlotsFromGarmentIds(panel.garmentIds, byId);
        if (!slots) {
          throw new Error(`Missing garments in closet for panel ${pIdx + 1} (${panel.title})`);
        }
        panelSlotsList.push(slots);
      }

      const refImages: Array<{ mimeType: string; data: string }> = [];
      if (profileRefImg) {
        refImages.push(profileRefImg);
      }
      let nextRefNum = profileRefImg ? 2 : 1;

      const promptPanels: TriptychPromptPanelInput[] = [];
      if (refMode === "direct_cards") {
        const garmentRefLabels = new Map<string, string>();
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const orderedPieces = getOrderedPanelGarments(panelSlotsList[pIdx]);
          let panelLoadedCount = 0;
          for (const entry of orderedPieces) {
            if (!garmentRefLabels.has(entry.garment.id)) {
              const loaded = await loadGarmentReferenceImage(user.slug, entry.garment);
              if (loaded) {
                garmentRefLabels.set(entry.garment.id, `Image ${nextRefNum++}`);
                refImages.push(loaded);
                panelLoadedCount += 1;
              }
            } else {
              panelLoadedCount += 1;
            }
          }
          if (panelLoadedCount === 0) {
            throw new Error(`Could not load garment cutouts for panel ${pIdx + 1}`);
          }
          const panel = triplet.panels[pIdx];
          promptPanels.push({
            position: panel.position,
            dayMode: panel.dayMode,
            signatureHash: panel.signatureHash,
            slots: panelSlotsList[pIdx],
            garmentRefLabels,
          });
        }
      } else {
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const boardWebpBase64 = fs.readFileSync(boardAbsPaths[pIdx]).toString("base64");
          refImages.push({
            mimeType: "image/webp",
            data: boardWebpBase64,
          });
          const panel = triplet.panels[pIdx];
          promptPanels.push({
            position: panel.position,
            dayMode: panel.dayMode,
            signatureHash: panel.signatureHash,
            slots: panelSlotsList[pIdx],
            boardRefLabel: `Image ${nextRefNum++}`,
          });
        }
      }

      const { prompt: promptText, backdrops } = buildTriptychLookbookPrompt({
        panels: promptPanels as [
          TriptychPromptPanelInput,
          TriptychPromptPanelInput,
          TriptychPromptPanelInput,
        ],
        profile: cfg.userProfile,
        lightingTheme: triplet.lightingTheme,
        hasProfileRef: Boolean(profileRefImg),
        excludeBackdropIds: cp.usedBackdropIds,
        cachedToday: peekCachedTodayForecast(cfg),
      });

      const signatureHash = triplet.panels.map((p) => p.signatureHash).join("+");
      const refPayloadKb = Math.round(
        refImages.reduce((acc, im) => acc + Math.round(im.data.length * 0.75), 0) / 1024
      );
      logInfo({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.render_start",
        signatureHash,
        meta: {
          jobId: job.id,
          tripletIndex: triplet.tripletIndex,
          provider: settings.provider,
          model: settings.model,
          protocol: settings.protocol,
          aspectRatio: "16:9",
          imageSize: "2K",
          refMode,
          backdropIds: backdrops.map((b) => b.id),
          timeoutMs: settings.timeoutMs,
          refCount: refImages.length,
          refPayloadKb,
        },
      });

      const renderRes = await dispatchMultimodalImageRender({
        settings,
        aspectRatio: "16:9",
        imageSize: "2K",
        refImages,
        promptText,
        traceId,
        signatureHash,
      });

      if (!renderRes.ok || !renderRes.data) {
        throw new Error(renderRes.reason || "Upstream image gateway failed");
      }

      const rawTriptychBuf = Buffer.from(renderRes.data, "base64");
      const magic = detectImageMagic(rawTriptychBuf);
      if (!magic) {
        throw new Error("Upstream image gateway returned an invalid image payload.");
      }

      assertSpoolBudget(rawTriptychBuf.byteLength);
      writeSpoolFileAtomic(rawAbsPath, rawTriptychBuf);
      for (const p of boardAbsPaths) unlinkSafe(p);
      const rawDims = parseImageDimensions(rawTriptychBuf);
      delete cp.panelBoardSpoolPaths;
      delete cp.recipeSpoolPath;
      cp.panelBackdropIds = backdrops.map((b) => b.id);
      cp.usedBackdropIds = [...(cp.usedBackdropIds || []), ...cp.panelBackdropIds];
      cp.renderProvider = renderRes.provider;
      cp.renderProtocol = renderRes.protocol || settings.protocol;
      cp.renderModel = renderRes.model;
      cp.fellBackFromImageSize = Boolean(renderRes.fellBackFromImageSize);
      cp.fellBackFromAspectRatio = Boolean(renderRes.fellBackFromAspectRatio);
      if (rawDims) {
        cp.rawWidth = rawDims.width;
        cp.rawHeight = rawDims.height;
      } else {
        delete cp.rawWidth;
        delete cp.rawHeight;
      }
      cp.rawSpoolPath = toSpoolRelPath(rawAbsPath);
      cp.rawMimeType = magic.mime;
      delete cp.lastError;

      return {
        outcome: "requeue",
        stage: "slice",
        pool: "cv_sidecar",
        priority: 100,
        maxAttempts: 2,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Slicing & saving`,
      };
    } catch (err) {
      refundCheckpointCreditIfToday(user.id, cp);
      for (const p of boardAbsPaths) unlinkSafe(p);
      unlinkSafe(rawAbsPath);
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = err instanceof Error ? err.message : "Upstream image gateway failed";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      logWarn({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_failed",
        ok: false,
        error: msg,
        meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "generate" },
      });
      throw new FatalJobError(msg, {
        code: "GENERATE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  if (job.stage === "slice") {
    const triplet =
      (cp.activeTripletIndex !== null
        ? triplets.find((t) => t.tripletIndex === cp.activeTripletIndex)
        : undefined) || triplets.find((t) => t.status !== "done");
    if (!triplet) {
      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    if (isMultiUserInitialized() && !cp.reservedCreditDate) {
      triplet.status = "planned";
      delete triplet.error;
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      return {
        outcome: "requeue",
        stage: "compose",
        pool: "cv_sidecar",
        priority: 80,
        maxAttempts: 1,
        checkpoint: cp as unknown as Record<string, unknown>,
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
      };
    }

    let rawAbsPath: string | null = null;
    if (cp.rawSpoolPath) {
      try {
        rawAbsPath = resolveSpoolRelPath(cp.rawSpoolPath);
      } catch {
        rawAbsPath = null;
      }
    }
    if (!rawAbsPath || !fs.existsSync(rawAbsPath)) {
      refundCheckpointCreditIfToday(user.id, cp);
      clearActiveTripletTransientFields(cp);
      cp.activeTripletIndex = null;
      const msg = "Generated triptych spool file missing; credit refunded.";
      triplet.status = "failed";
      triplet.error = msg;
      cp.lastError = msg;
      throw new FatalJobError(msg, {
        code: "SPOOL_MISSING",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }

    triplet.status = "slicing";
    delete triplet.error;
    ctx.updateProgress({
      done: cp.completedTriplets,
      total: triplets.length,
      label: `Triplet ${triplet.tripletIndex + 1}/${triplets.length}: Slicing & saving`,
      checkpoint: cp as unknown as Record<string, unknown>,
    });

    let dbCommitted = false;
    try {
      const rawTriptychBuf = fs.readFileSync(rawAbsPath);
      const sliced = await sliceTriptychWithWorker({
        imageBuffer: rawTriptychBuf,
        targetWidth: 720,
        targetHeight: 1280,
      });

      if (sliced.panels.length !== 3 || sliced.allPanelsGeometryValid === false) {
        throw new FatalJobError(
          "Sliced triptych failed panel geometry validation; credit refunded.",
          { code: "SLICE_GEOMETRY_INVALID" }
        );
      }

      const validatedPanels: Array<{
        outName: string;
        apiUrl: string;
        panelBuf: Buffer;
        panelMeta: TriptychPanelOutfitSummary;
        slicedPanel: (typeof sliced.panels)[number];
      }> = [];

      for (let pIdx = 0; pIdx < 3; pIdx++) {
        const panelMeta = triplet.panels[pIdx];
        const slicedPanel = sliced.panels[pIdx];
        const panelBuf = Buffer.from(slicedPanel.webpBase64, "base64");
        const magic = detectImageMagic(panelBuf);
        if (!magic || magic.ext !== "webp") {
          throw new FatalJobError(
            `Sliced panel ${pIdx + 1} failed WebP validation; credit refunded.`,
            { code: "SLICE_INVALID_IMAGE" }
          );
        }
        const outName = `trip_${panelMeta.signatureHash}.webp`;
        validatedPanels.push({
          outName,
          apiUrl: `/api/media/lookbooks/${outName}`,
          panelBuf,
          panelMeta,
          slicedPanel,
        });
      }

      const store = getMediaStore();
      for (const vp of validatedPanels) {
        await store.putObject(user.slug, `lookbooks/${vp.outName}`, vp.panelBuf, "image/webp");
      }

      const parsedRawDims =
        typeof cp.rawWidth === "number" && typeof cp.rawHeight === "number"
          ? { width: cp.rawWidth, height: cp.rawHeight }
          : parseImageDimensions(rawTriptychBuf);
      const createdAtIso = new Date().toISOString();

      const lbEntries: LookbookEntry[] = validatedPanels.map((vp, pIdx) => {
        const box = vp.slicedPanel.sourceBox;
        const panelRawWidth =
          Array.isArray(box) && box.length === 4 ? Math.max(0, box[2] - box[0]) : undefined;
        const panelRawHeight =
          Array.isArray(box) && box.length === 4 ? Math.max(0, box[3] - box[1]) : undefined;
        const baseMeta: LookbookRenderMeta = {
          source: "triptych",
          provider: cp.renderProvider,
          protocol: cp.renderProtocol,
          model: cp.renderModel,
          refMode: cp.refMode,
          requestedImageSize: "2K",
          fellBackFromImageSize: Boolean(cp.fellBackFromImageSize),
          fellBackFromAspectRatio: Boolean(cp.fellBackFromAspectRatio),
          ...(parsedRawDims ? { rawWidth: parsedRawDims.width, rawHeight: parsedRawDims.height } : {}),
          ...(panelRawWidth ? { panelRawWidth } : {}),
          ...(panelRawHeight ? { panelRawHeight } : {}),
          ...(cp.panelBackdropIds?.[pIdx] ? { backdropId: cp.panelBackdropIds[pIdx] } : {}),
        };
        const renderMeta: LookbookRenderMeta = {
          ...baseMeta,
          ...evaluateRenderDegradation(baseMeta),
        };
        return {
          id: `trip_${vp.panelMeta.signatureHash}`,
          signatureHash: vp.panelMeta.signatureHash,
          semanticKey: vp.panelMeta.semanticKey,
          filePath: vp.apiUrl,
          title: vp.panelMeta.title,
          garmentIds: vp.panelMeta.garmentIds,
          createdAt: createdAtIso,
          renderMeta,
        };
      });
      const dequeueHashes = validatedPanels.map((vp) => vp.panelMeta.signatureHash);
      const { supersededFilePaths } = commitLookbooksAndDequeueBatch(lbEntries, dequeueHashes, {
        replaceMatching: true,
      });
      dbCommitted = true;
      const usedCreditSource: "shared" | "byok" = cp.creditSource === "byok" ? "byok" : "shared";
      delete cp.reservedCreditDate;
      delete cp.creditSource;
      if (supersededFilePaths.length > 0) {
        await cleanupSupersededLookbookMedia(user.slug, supersededFilePaths, traceId);
      }

      for (const vp of validatedPanels) {
        vp.panelMeta.lookbookUrl = vp.apiUrl;
        vp.panelMeta.framingMode = vp.slicedPanel.framingMode;
        vp.panelMeta.qaPassed = vp.slicedPanel.qaPassed;
      }

      triplet.status = "done";
      triplet.creditSource = usedCreditSource;
      triplet.seamConfidence = sliced.seamConfidence;
      triplet.completedAt = new Date().toISOString();

      clearActiveTripletTransientFields(cp);
      delete cp.lastError;
      cp.activeTripletIndex = null;
      unlinkSafe(rawAbsPath);

      cp.completedTriplets = triplets.filter((t) => t.status === "done").length;
      cp.generatedLookbooksCount = cp.completedTriplets * 3;
      cp.creditsCharged += 1;

      const updatedLaneCounts = computeLaneLookbookCounts(getAllGarments(), getAllLookbooks());
      cp.unlockedCalibrationLanes = STYLE_LANE_IDS.filter(
        (l) => (updatedLaneCounts.get(l) || 0) >= 2
      );

      logInfo({
        traceId,
        jobId: job.id,
        category: "imgen.gateway",
        event: "triptych.triplet_complete",
        ok: true,
        meta: {
          jobId: job.id,
          tripletIndex: triplet.tripletIndex,
          creditSource: usedCreditSource,
          seamConfidence: sliced.seamConfidence,
          dividers: sliced.dividers,
          lookbooksSaved: 3,
        },
      });

      const hasMore = triplets.some((t) => t.status !== "done");
      if (hasMore) {
        return {
          outcome: "requeue",
          stage: "compose",
          pool: "cv_sidecar",
          priority: 80,
          maxAttempts: 1,
          checkpoint: cp as unknown as Record<string, unknown>,
          progressDone: cp.completedTriplets,
          progressTotal: triplets.length,
          progressLabel: `Triplet ${cp.completedTriplets}/${triplets.length} saved`,
        };
      }

      return {
        outcome: "completed",
        checkpoint: cp as unknown as Record<string, unknown>,
        result: {
          completedTriplets: cp.completedTriplets,
          generatedLookbooksCount: cp.generatedLookbooksCount,
          creditsCharged: cp.creditsCharged,
          unlockedCalibrationLanes: cp.unlockedCalibrationLanes,
        },
        progressDone: cp.completedTriplets,
        progressTotal: triplets.length,
        progressLabel: `Baked ${cp.generatedLookbooksCount} lookbooks`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Triptych slice failed";
      if (!dbCommitted && !(err instanceof FatalJobError) && ctx.job.attempts < ctx.job.maxAttempts) {
        cp.lastError = msg;
        logWarn({
          traceId,
          jobId: job.id,
          category: "imgen.gateway",
          event: "triptych.slice_retry",
          ok: false,
          error: msg,
          meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, attempts: ctx.job.attempts },
        });
        throw new RetryableJobError(msg, {
          code: "SLICE_RETRY",
          checkpoint: cp as unknown as Record<string, unknown>,
        });
      }

      if (!dbCommitted) {
        refundCheckpointCreditIfToday(user.id, cp);
        unlinkSafe(rawAbsPath);
        clearActiveTripletTransientFields(cp);
        cp.activeTripletIndex = null;
        triplet.status = "failed";
        triplet.error = msg;
        cp.lastError = msg;
        logWarn({
          traceId,
          jobId: job.id,
          category: "imgen.gateway",
          event: "triptych.triplet_failed",
          ok: false,
          error: msg,
          meta: { jobId: job.id, tripletIndex: triplet.tripletIndex, stage: "slice" },
        });
      }

      throw new FatalJobError(msg, {
        code: err instanceof FatalJobError ? err.code : "SLICE_FAILED",
        checkpoint: cp as unknown as Record<string, unknown>,
      });
    }
  }

  throw new FatalJobError(`Unknown triptych stage '${job.stage}'`, {
    code: "UNKNOWN_STAGE",
  });
}

const FATAL_TRIPTYCH_PREFLIGHT_CODES = new Set([
  "LIVE_GEN_DISABLED",
  "POLICY_BLOCKED",
  "MISSING_API_KEY",
  "MISSING_PROFILE_REF",
  "CANCELLED",
]);

export async function runSingleTriptychTriplet(opts: {
  ctx: JobHandlerContext;
  triplet: TriptychTripletRecord;
  useProfileRef: boolean;
  usedBackdropIds?: string[];
  progressDone: number;
  progressTotal: number;
  tripletLabel: string;
  onProgress?: (patch: {
    label: string;
    reservedCreditDate?: string;
    creditSource?: "shared" | "byok";
  }) => void;
}): Promise<
  | {
      ok: true;
      rendered: Array<{
        signatureHash: string;
        filePath?: string;
        provider?: string;
        model?: string;
      }>;
      usedBackdropIds: string[];
    }
  | {
      ok: false;
      quotaPaused?: boolean;
      code?: string;
      reason: string;
      fatal?: boolean;
    }
> {
  const cfg = loadConfig(opts.ctx.user.slug);
  const tripletCopy = structuredClone(opts.triplet);
  tripletCopy.status = "planned";
  delete tripletCopy.error;

  const initialCp: TriptychJobCheckpoint = {
    triplets: [tripletCopy],
    completedTriplets: 0,
    generatedLookbooksCount: 0,
    creditsCharged: 0,
    unlockedCalibrationLanes: [],
    activeTripletIndex: null,
    usedBackdropIds: [...(opts.usedBackdropIds || [])],
  };

  const syntheticJob: JobRecord = {
    ...opts.ctx.job,
    type: "triptych.run",
    pool: "cv_sidecar",
    stage: "compose",
    attempts: 1,
    maxAttempts: 1,
    payload: {
      stylePack: cfg.userProfile.stylePack,
      source: "bake_queue",
      useProfileRef: opts.useProfileRef,
      totalTriplets: 1,
    },
    checkpoint: initialCp as unknown as Record<string, unknown>,
  };

  let latestCp: TriptychJobCheckpoint = initialCp;
  let lastRenderProvider: ImageGenProvider | undefined;
  let lastRenderModel: string | undefined;

  const captureFromCp = (cpObj: Record<string, unknown> | undefined) => {
    if (!cpObj) return;
    latestCp = cpObj as unknown as TriptychJobCheckpoint;
    if (latestCp.renderProvider) lastRenderProvider = latestCp.renderProvider;
    if (latestCp.renderModel) lastRenderModel = latestCp.renderModel;
  };

  const emitProgress = (rawLabel?: string) => {
    const cleanLabel = rawLabel ? `${opts.tripletLabel}: ${rawLabel}` : opts.tripletLabel;
    if (opts.onProgress) {
      opts.onProgress({
        label: cleanLabel,
        reservedCreditDate: latestCp.reservedCreditDate,
        creditSource: latestCp.creditSource,
      });
    } else {
      opts.ctx.updateProgress({
        done: opts.progressDone,
        total: opts.progressTotal,
        label: cleanLabel,
      });
    }
  };

  const syntheticCtx: JobHandlerContext = {
    job: syntheticJob,
    user: opts.ctx.user,
    spoolDir: opts.ctx.spoolDir,
    updateProgress: (patch) => {
      if (patch.checkpoint) {
        syntheticJob.checkpoint = patch.checkpoint;
        captureFromCp(patch.checkpoint);
      }
      emitProgress(patch.label);
    },
    updateCheckpoint: (cp) => {
      syntheticJob.checkpoint = cp;
      captureFromCp(cp);
      emitProgress();
    },
    isCancelRequested: opts.ctx.isCancelRequested,
  };

  try {
    while (true) {
      if (opts.ctx.isCancelRequested()) {
        refundCheckpointCreditIfToday(opts.ctx.user.id, latestCp);
        emitProgress("Cancelled");
        return {
          ok: false,
          code: "CANCELLED",
          reason: "Cancelled by user",
          fatal: true,
        };
      }

      try {
        const outcome = await handleTriptychJob(syntheticCtx);
        if (outcome.checkpoint) {
          syntheticJob.checkpoint = outcome.checkpoint;
          captureFromCp(outcome.checkpoint);
        }
        if (outcome.outcome === "requeue") {
          syntheticJob.stage = outcome.stage;
          syntheticJob.attempts = 1;
          syntheticJob.maxAttempts = outcome.maxAttempts ?? 1;
          emitProgress(outcome.progressLabel);
          continue;
        }
        emitProgress(outcome.progressLabel);
        const doneTriplet = latestCp.triplets?.[0];
        return {
          ok: true,
          rendered: (doneTriplet?.panels || []).map((p) => ({
            signatureHash: p.signatureHash,
            ...(p.lookbookUrl ? { filePath: p.lookbookUrl } : {}),
            ...(lastRenderProvider ? { provider: lastRenderProvider } : {}),
            ...(lastRenderModel ? { model: lastRenderModel } : {}),
          })),
          usedBackdropIds: Array.isArray(latestCp.usedBackdropIds)
            ? latestCp.usedBackdropIds
            : [],
        };
      } catch (err) {
        if (err instanceof RetryableJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          if (syntheticJob.attempts < syntheticJob.maxAttempts) {
            syntheticJob.attempts += 1;
            continue;
          }
          refundCheckpointCreditIfToday(opts.ctx.user.id, latestCp);
          emitProgress(err.message);
          return {
            ok: false,
            code: err.code,
            reason: err.message,
            fatal: false,
          };
        }
        if (err instanceof PauseJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          return {
            ok: false,
            quotaPaused: true,
            code: err.code,
            reason: err.message,
          };
        }
        if (err instanceof FatalJobError) {
          if (err.checkpoint) {
            syntheticJob.checkpoint = err.checkpoint;
            captureFromCp(err.checkpoint);
          }
          refundCheckpointCreditIfToday(opts.ctx.user.id, latestCp);
          emitProgress(err.message);
          return {
            ok: false,
            code: err.code,
            reason: err.message,
            fatal: FATAL_TRIPTYCH_PREFLIGHT_CODES.has(err.code),
          };
        }
        refundCheckpointCreditIfToday(opts.ctx.user.id, latestCp);
        const msg = err instanceof Error ? err.message : "Triptych packing execution failed";
        emitProgress(msg);
        return {
          ok: false,
          code: "TRIPTYCH_ERROR",
          reason: msg,
          fatal: false,
        };
      }
    }
  } finally {
    // Best-effort cleanup of any leftover spool files from a failed triplet
    if (Array.isArray(latestCp.panelBoardSpoolPaths)) {
      for (const rel of latestCp.panelBoardSpoolPaths) {
        try {
          unlinkSafe(resolveSpoolRelPath(rel));
        } catch {
          // ignore
        }
      }
    }
    if (latestCp.rawSpoolPath) {
      try {
        unlinkSafe(resolveSpoolRelPath(latestCp.rawSpoolPath));
      } catch {
        // ignore
      }
    }
  }
}

export function getTriptychQuotaSummary(user: AuthUser): {
  usedShared: number;
  usedByok: number;
  effectiveCap: number;
  remainingShared: number;
  keySource: "byok" | "shared" | "none";
  canRender: boolean;
  blockedReason?: string;
} {
  const cfg = loadConfig();
  const settings = resolveEffectiveRenderSettings(cfg, user);
  const usage = getTodayRenderUsage(user.id);
  const effectiveCap = isMultiUserInitialized()
    ? user.dailyRenderQuota
    : cfg.integrations.dailyAutoRenderCap;
  const remainingShared = Math.max(0, effectiveCap - usage.sharedCount);

  if (!cfg.features.liveLookbookGeneration) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: "Live lookbook generation is disabled in your Settings.",
    };
  }
  if (settings.blockedReason) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: settings.blockedReason,
    };
  }
  if (settings.provider === "gemini_direct" && !settings.apiKey) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: "No Gemini API key configured.",
    };
  }
  if (isMultiUserInitialized() && settings.keySource !== "byok" && remainingShared <= 0) {
    return {
      usedShared: usage.sharedCount,
      usedByok: usage.byokCount,
      effectiveCap,
      remainingShared: 0,
      keySource: settings.keySource,
      canRender: false,
      blockedReason: `Daily shared render quota reached (${usage.sharedCount}/${effectiveCap}).`,
    };
  }
  return {
    usedShared: usage.sharedCount,
    usedByok: usage.byokCount,
    effectiveCap,
    remainingShared,
    keySource: settings.keySource,
    canRender: true,
  };
}

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getTodayRenderUsage,
  releaseReservedRenderCredit,
  tryReserveRenderCredit,
} from "./auth";
import { getBakeQueue, removeBakeQueueItem } from "./bake-queue";
import {
  getDataDir,
  isMultiUserInitialized,
  loadConfig,
  resolveUserProfileRefRelPath,
} from "./config";
import {
  appendLookbookToSeedCatalog,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getPairwiseAffinityMap,
  type LookbookEntry,
  saveLookbookEntry,
} from "./db";
import {
  buildSemanticKey,
  computeOutfitHash,
  generateRankedOutfits,
} from "./engine";
import {
  checkEnrichmentWorkerHealth,
  composeTriptychRecipeWithWorker,
  sliceTriptychWithWorker,
} from "./enrichment-client";
import { logInfo, logWarn } from "./logger";
import {
  dispatchMultimodalImageRender,
  resolveEffectiveRenderSettings,
} from "./lookbook-gen";
import { getMediaStore, normalizeMediaRelPath } from "./media-store";
import {
  formatOutfitPlusTitle,
  isBlazerGarment,
  isBottomGarment,
} from "./style-packs";
import {
  extractOutfitStyleFeatures,
  isPiecesEligibleForStyleLane,
} from "./taste-calibrator";
import { resolveStyleLane, STYLE_LANE_IDS } from "./taste-lanes";
import { getCurrentTenant, runWithTenant } from "./tenant-context";
import type {
  AuthUser,
  DailyForecastSummary,
  DayMode,
  Garment,
  OutfitSlots,
  OutfitStyleFeatures,
  ScoredOutfit,
  StyleLaneId,
  TriptychJobRecord,
  TriptychPanelOutfitSummary,
  TriptychPreviewSummary,
  TriptychTripletRecord,
} from "./types";

const TRIPTYCH_JOBS_FILE = "triptych_jobs.json";
const MAX_STORED_TRIPTYCH_JOBS = 12;

interface CandidateWithMeta {
  outfit: ScoredOutfit;
  features: OutfitStyleFeatures;
  eligibleLanes: StyleLaneId[];
  heroIds: string[];
}

function getTriptychJobsPath(): string {
  return path.join(getDataDir(), TRIPTYCH_JOBS_FILE);
}

export function listTriptychJobs(): TriptychJobRecord[] {
  const p = getTriptychJobsPath();
  try {
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed) ? (parsed as TriptychJobRecord[]) : [];
  } catch {
    return [];
  }
}

function saveTriptychJobs(jobs: TriptychJobRecord[]): void {
  const p = getTriptychJobsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const trimmed = jobs.slice(0, MAX_STORED_TRIPTYCH_JOBS);
  const tmp = `${p}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf8");
    fs.renameSync(tmp, p);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function upsertTriptychJob(job: TriptychJobRecord): TriptychJobRecord {
  job.updatedAt = new Date().toISOString();
  const list = listTriptychJobs();
  const idx = list.findIndex((j) => j.jobId === job.jobId);
  if (idx >= 0) list[idx] = job;
  else list.unshift(job);
  saveTriptychJobs(list);
  return job;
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
  const rawGarments = getAllGarments();
  const lookbooks = getAllLookbooks();
  const affinity = getPairwiseAffinityMap();
  const archivedFilter = getArchivedCombinationFilter();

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

  return {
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
}

function reconstructSlotsFromGarmentIds(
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

  const positions: Array<"left" | "center" | "right"> = ["left", "center", "right"];
  const panels = valid.map((v, idx) => {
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

  const eveCount = valid.filter((v) => v.dayMode === "evening_drinks").length;
  return {
    tripletIndex: 0,
    lightingTheme: eveCount >= 2 ? "evening_city" : "daylight_tailoring",
    status: "planned",
    panels,
  };
}

async function loadGarmentCutoutBase64(
  userSlug: string,
  garment: Garment
): Promise<string | null> {
  const store = getMediaStore();
  const urls = [garment.cutoutImage, garment.cardImage].filter(Boolean);
  for (const apiUrl of urls) {
    if (apiUrl.startsWith("/api/media/")) {
      const rel = normalizeMediaRelPath(apiUrl.slice("/api/media/".length));
      const obj = await store.getObject(userSlug, rel);
      if (obj && obj.buffer.length > 0) {
        return obj.buffer.toString("base64");
      }
    } else if (apiUrl.startsWith("/placeholders/")) {
      const placeholdersRoot = path.resolve(process.cwd(), "public", "placeholders");
      const pubPath = path.resolve(process.cwd(), "public", apiUrl.slice(1));
      if (pubPath.startsWith(placeholdersRoot + path.sep) && fs.existsSync(pubPath)) {
        return fs.readFileSync(pubPath).toString("base64");
      }
    }
  }
  return null;
}

function describeSlotsForPrompt(slots: OutfitSlots): string {
  const isOnePiece = slots.baseTop.category === "dress_jumpsuit";
  return [
    slots.outerwear ? `Outerwear: ${slots.outerwear.name} (${slots.outerwear.primaryColor})` : null,
    slots.blazer ? `Blazer: ${slots.blazer.name} (${slots.blazer.primaryColor})` : null,
    slots.midLayer ? `Mid-layer: ${slots.midLayer.name} (${slots.midLayer.primaryColor})` : null,
    `${isOnePiece ? "One-piece" : "Top"}: ${slots.baseTop.name} (${slots.baseTop.primaryColor})`,
    slots.trousers
      ? `${slots.trousers.category === "skirt" ? "Skirt" : "Trousers"}: ${slots.trousers.name} (${slots.trousers.primaryColor})`
      : null,
    `Footwear: ${slots.footwear.name} (${slots.footwear.primaryColor})`,
  ]
    .filter(Boolean)
    .join("; ");
}

export function createTriptychJob(opts: {
  user: AuthUser;
  source: "starter_mmu" | "bake_queue";
  triplets: TriptychTripletRecord[];
  useProfileRef: boolean;
}): TriptychJobRecord {
  const cfg = loadConfig();
  const nowIso = new Date().toISOString();
  const job: TriptychJobRecord = {
    jobId: `tripjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    userSlug: opts.user.slug,
    stylePack: cfg.userProfile.stylePack,
    source: opts.source,
    useProfileRef: opts.useProfileRef,
    status: "queued",
    totalTriplets: opts.triplets.length,
    completedTriplets: 0,
    generatedLookbooksCount: 0,
    creditsCharged: 0,
    unlockedCalibrationLanes: [],
    triplets: opts.triplets,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return upsertTriptychJob(job);
}

export async function executeTriptychJob(
  user: AuthUser,
  jobId: string,
  traceId?: string
): Promise<TriptychJobRecord> {
  return runWithTenant(user, async () => {
    const jobs = listTriptychJobs();
    const job = jobs.find((j) => j.jobId === jobId);
    if (!job) {
      throw new Error(`Triptych job '${jobId}' not found`);
    }

    const cfg = loadConfig();
    if (!cfg.features.liveLookbookGeneration) {
      job.status = "failed";
      job.error = "Live lookbook generation is disabled in your Settings.";
      return upsertTriptychJob(job);
    }

    const workerHealth = await checkEnrichmentWorkerHealth();
    if (!workerHealth.ok) {
      job.status = "failed";
      job.error = `Enrichment CV worker is offline (${workerHealth.error || "unreachable"}). Zero credits charged.`;
      return upsertTriptychJob(job);
    }

    const settings = resolveEffectiveRenderSettings(cfg, user);
    if (settings.blockedReason) {
      job.status = "failed";
      job.error = settings.blockedReason;
      return upsertTriptychJob(job);
    }
    if (settings.provider === "gemini_direct" && !settings.apiKey) {
      job.status = "failed";
      job.error = "No Gemini API key configured (add a shared key in Admin or personal BYOK key in Settings).";
      return upsertTriptychJob(job);
    }

    let profileRefImg: { mimeType: string; data: string } | null = null;
    if (job.useProfileRef) {
      profileRefImg = await readProfileRefImage(user.slug);
      if (!profileRefImg) {
        job.status = "failed";
        job.error =
          "No likeness reference photo uploaded yet. Upload your reference photo or enable anonymous editorial mannequin mode.";
        return upsertTriptychJob(job);
      }
    }

    job.status = "running";
    job.error = undefined;
    upsertTriptychJob(job);

    const garments = getAllGarments();
    const byId = new Map(garments.map((g) => [g.id, g]));
    const store = getMediaStore();
    const creditSource: "shared" | "byok" = settings.keySource === "byok" ? "byok" : "shared";
    const effectiveCap = isMultiUserInitialized()
      ? user.dailyRenderQuota
      : cfg.integrations.dailyAutoRenderCap;

    for (const triplet of job.triplets) {
      if (triplet.status === "done") continue;

      // 1. Atomic SQLite CAS credit reservation (1 credit per 3-up 16:9 triptych call)
      let reservedDate: string | null = null;
      if (isMultiUserInitialized()) {
        const resv = tryReserveRenderCredit(user.id, creditSource, effectiveCap);
        if (!resv.reserved) {
          triplet.status = "quota_paused";
          triplet.error = `Daily shared render quota reached (${resv.usedAfter}/${effectiveCap}). Resume tomorrow or add a personal Gemini BYOK key.`;
          job.status = "quota_paused";
          job.error = triplet.error;
          upsertTriptychJob(job);
          return job;
        }
        reservedDate = resv.usageDate;
      }

      try {
        // 2. Compose 1920x1080 3-Column Visual Recipe Sheet via Python CV worker
        triplet.status = "compositing";
        triplet.error = undefined;
        upsertTriptychJob(job);

        const panelSlotsList: OutfitSlots[] = [];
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
          panelSlotsList.push(slots);

          const orderedPieces: Array<{ role: string; garment: Garment | null | undefined }> = [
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

          const recipeItems: Array<{ role: string; name: string; imageBase64: string }> = [];
          for (const entry of orderedPieces) {
            if (!entry.garment) continue;
            const b64 = await loadGarmentCutoutBase64(user.slug, entry.garment);
            if (b64) {
              recipeItems.push({
                role: entry.role,
                name: entry.garment.name,
                imageBase64: b64,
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

        const recipeSheet = await composeTriptychRecipeWithWorker({
          panels: recipePanels,
          canvasWidth: 1920,
          canvasHeight: 1080,
        });

        // 3. Dispatch 2-image multimodal 16:9 generation
        triplet.status = "generating";
        upsertTriptychJob(job);

        const refImages: Array<{ mimeType: string; data: string }> = [];
        if (profileRefImg) {
          refImages.push(profileRefImg);
        }
        refImages.push({
          mimeType: "image/webp",
          data: recipeSheet.webpBase64,
        });

        const profile = cfg.userProfile;
        const stylePackPhrase =
          profile.stylePack === "unisex" ? "tailored contemporary fashion" : profile.stylePack;
        const lightingDesc =
          triplet.lightingTheme === "evening_city"
            ? "warm architectural evening street lighting"
            : "soft natural daylight";
        const subjectClause = profileRefImg
          ? `${profile.subjectDescription} (${profile.appearanceNotes}, matching Reference Image 1)`
          : `an editorial ${stylePackPhrase} fashion model (${profile.buildSummary || "balanced tailored proportions"})`;
        const recipeRefLabel = profileRefImg ? "Reference Image 2" : "Reference Image 1";

        const promptText = [
          `Generate a photorealistic 16:9 horizontal three-panel full-body ${profile.backdropSetting} ${stylePackPhrase} lookbook triptych in ${lightingDesc}.`,
          `CRITICAL LAYOUT GEOMETRY: Divide the 16:9 frame into THREE equal-width side-by-side vertical 9:16 portrait panels separated by two crisp solid pure-white (#FFFFFF, 12px wide) vertical divider bars at exact 1/3 and 2/3 width, matching the 3-column structure of ${recipeRefLabel}.`,
          `In all three panels, show ${subjectClause} standing full-body head-to-shoe with complete head and complete footwear visible inside each panel (never crop forehead or shoes) and zero text/labels/watermarks:`,
          `- LEFT PANEL (PANEL 1): wearing ONLY the PANEL 1 garments from ${recipeRefLabel} — ${describeSlotsForPrompt(panelSlotsList[0])}.`,
          `- CENTER PANEL (PANEL 2): wearing ONLY the PANEL 2 garments from ${recipeRefLabel} — ${describeSlotsForPrompt(panelSlotsList[1])}.`,
          `- RIGHT PANEL (PANEL 3): wearing ONLY the PANEL 3 garments from ${recipeRefLabel} — ${describeSlotsForPrompt(panelSlotsList[2])}.`,
        ].join("\n");

        const renderRes = await dispatchMultimodalImageRender({
          settings,
          aspectRatio: "16:9",
          refImages,
          promptText,
          traceId,
          signatureHash: triplet.panels.map((p) => p.signatureHash).join("+"),
        });

        if (!renderRes.ok || !renderRes.data) {
          if (reservedDate) {
            releaseReservedRenderCredit(user.id, creditSource, reservedDate);
            reservedDate = null;
          }
          triplet.status = "failed";
          triplet.error = renderRes.reason || "Upstream image gateway failed";
          job.status = "failed";
          job.error = triplet.error;
          upsertTriptychJob(job);
          return job;
        }

        // 4. Slice 16:9 triptych via 3-Tier CV Seam Detector + Head-to-Shoe Saliency Framing
        triplet.status = "slicing";
        upsertTriptychJob(job);

        const rawTriptychBuf = Buffer.from(renderRes.data, "base64");
        const sliced = await sliceTriptychWithWorker({
          imageBuffer: rawTriptychBuf,
          targetWidth: 720,
          targetHeight: 1280,
        });

        if (sliced.panels.length !== 3 || sliced.allPanelsGeometryValid === false) {
          if (reservedDate) {
            releaseReservedRenderCredit(user.id, creditSource, reservedDate);
            reservedDate = null;
          }
          triplet.status = "failed";
          triplet.error = "Sliced triptych failed panel geometry validation; credit refunded.";
          job.status = "failed";
          job.error = triplet.error;
          upsertTriptychJob(job);
          return job;
        }

        // 5. Persist all 3 9:16 portrait WebPs directly to R2MediaStore + wardrobe.db
        for (let pIdx = 0; pIdx < 3; pIdx++) {
          const panelMeta = triplet.panels[pIdx];
          const slicedPanel = sliced.panels[pIdx];
          const panelBuf = Buffer.from(slicedPanel.webpBase64, "base64");
          const outName = `trip_${panelMeta.signatureHash}.webp`;
          await store.putObject(user.slug, `lookbooks/${outName}`, panelBuf, "image/webp");

          const apiUrl = `/api/media/lookbooks/${outName}`;
          const lbEntry: LookbookEntry = {
            id: `trip_${panelMeta.signatureHash}`,
            signatureHash: panelMeta.signatureHash,
            semanticKey: panelMeta.semanticKey,
            filePath: apiUrl,
            title: panelMeta.title,
            garmentIds: panelMeta.garmentIds,
          };
          saveLookbookEntry(lbEntry);
          appendLookbookToSeedCatalog(lbEntry);
          removeBakeQueueItem(panelMeta.signatureHash);

          panelMeta.lookbookUrl = apiUrl;
          panelMeta.framingMode = slicedPanel.framingMode;
          panelMeta.qaPassed = slicedPanel.qaPassed;
        }

        triplet.status = "done";
        triplet.creditSource = creditSource;
        triplet.seamConfidence = sliced.seamConfidence;
        triplet.completedAt = new Date().toISOString();

        job.completedTriplets = job.triplets.filter((t) => t.status === "done").length;
        job.generatedLookbooksCount = job.completedTriplets * 3;
        job.creditsCharged += 1;

        const updatedLaneCounts = computeLaneLookbookCounts(getAllGarments(), getAllLookbooks());
        job.unlockedCalibrationLanes = STYLE_LANE_IDS.filter(
          (l) => (updatedLaneCounts.get(l) || 0) >= 2
        );
        upsertTriptychJob(job);

        logInfo({
          traceId,
          category: "imgen.gateway",
          event: "triptych.triplet_complete",
          ok: true,
          meta: {
            jobId: job.jobId,
            tripletIndex: triplet.tripletIndex,
            creditSource,
            seamConfidence: sliced.seamConfidence,
            dividers: sliced.dividers,
            lookbooksSaved: 3,
          },
        });
      } catch (err) {
        if (reservedDate) {
          releaseReservedRenderCredit(user.id, creditSource, reservedDate);
          reservedDate = null;
        }
        const msg = err instanceof Error ? err.message : "Triptych triplet execution failed";
        triplet.status = "failed";
        triplet.error = msg;
        job.status = "failed";
        job.error = msg;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "triptych.triplet_failed",
          ok: false,
          error: msg,
          meta: { jobId: job.jobId, tripletIndex: triplet.tripletIndex },
        });
        upsertTriptychJob(job);
        return job;
      }
    }

    job.status = "completed";
    return upsertTriptychJob(job);
  });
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

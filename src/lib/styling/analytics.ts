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

import { generateRankedOutfits } from "./engine";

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


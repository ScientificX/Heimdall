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

import { compareSignatureHashAsc, generateRankedOutfits } from "./engine";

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


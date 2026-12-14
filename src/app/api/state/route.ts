import { NextRequest, NextResponse } from "next/server";
import { getAntigravityBridgeStatus, syncAntigravityJobs } from "@/lib/antigravity-bridge";
import { getBakeQueue } from "@/lib/bake-queue";
import { getCliProxyApiKey, getGeminiApiKey, hasOpenSearchSecret, loadConfig } from "@/lib/config";
import {
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getDb,
  getDbRevision,
  getPairwiseAffinityMap,
  getTodayLiveRendersCount,
} from "@/lib/db";
import { generateRankedOutfits, solveFiveDayWeek } from "@/lib/engine";
import { createTraceId, logEvent } from "@/lib/logger";
import { getOpenSearchSinkStats } from "@/lib/opensearch-sink";
import {
  buildCalibrationOverview,
  buildFormalityCombinationAudit,
} from "@/lib/taste-calibrator";
import { STYLE_LANE_IDS } from "@/lib/taste-lanes";
import type { DailyForecastSummary, DayMode, ScoredOutfit } from "@/lib/types";
import { getFiveDayCommuteForecast } from "@/lib/weather";

let cachedWeekKey = "";
let cachedWeekPlan: { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[] = [];

const todaySolveCache = new Map<string, ScoredOutfit[]>();

export async function GET(req: NextRequest) {
  const started = Date.now();
  const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
  const url = new URL(req.url);
  const mode = (url.searchParams.get("mode") || "office_smart") as DayMode;
  const lockedParam = url.searchParams.get("locked") || "";
  const lockedIds = lockedParam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tempOverrideStr = url.searchParams.get("tempOverride");
  const rainOverrideStr = url.searchParams.get("rainOverride");
  const includeWeek = url.searchParams.get("includeWeek") !== "0";
  const slimPayload = url.searchParams.get("slim") === "1";

  const config = loadConfig();
  const [forecasts, antigravityBridge, syncedJobs] = await Promise.all([
    getFiveDayCommuteForecast(),
    slimPayload ? Promise.resolve(null) : getAntigravityBridgeStatus(traceId),
    slimPayload ? Promise.resolve(null) : syncAntigravityJobs(traceId),
  ]);
  const garments = getAllGarments();
  const lookbooks = getAllLookbooks();
  const affinityMap = getPairwiseAffinityMap();
  const archivedFilter = getArchivedCombinationFilter();
  const rev = getDbRevision();

  const todayWeather = { ...forecasts[0] };
  if (tempOverrideStr !== null && tempOverrideStr !== "") {
    const t = Number(tempOverrideStr);
    if (!Number.isNaN(t)) {
      todayWeather.effectiveTempC = t;
      todayWeather.morningCommute = { ...todayWeather.morningCommute, tempC: t, feelsLikeC: t };
      todayWeather.eveningReturn = { ...todayWeather.eveningReturn, tempC: t, feelsLikeC: t };
    }
  }
  if (rainOverrideStr === "true" || rainOverrideStr === "false") {
    const isRain = rainOverrideStr === "true";
    todayWeather.commuteRainRisk = isRain;
    todayWeather.eveningReturn = {
      ...todayWeather.eveningReturn,
      rainProbPct: isRain ? 70 : 10,
      rainMm: isRain ? 1.2 : 0,
    };
  }

  const tp = config.tasteProfile;
  const lanesKey = STYLE_LANE_IDS.map((k) => {
    const l = tp.lanes?.[k];
    return l
      ? `${k}:${l.calibrated ? 1 : 0}:${l.formalityBias}:${l.colorBoldness}:${l.contrastPreference}:${l.patternAppetite}`
      : `${k}:0`;
  }).join("|");
  const tasteKey = `${tp.calibrated ? 1 : 0}:${tp.cohesionCalibrated ? 1 : 0}:${tp.includeArchiveSignals ? 1 : 0}:${tp.formalityBias}:${tp.formalityCohesion}:${tp.colorBoldness}:${tp.contrastPreference}:${tp.patternAppetite}:${lanesKey}`;
  const cfgKey = `${config.features.includeIncomingOrders ? 1 : 0}:${config.features.wishlistPreview ? 1 : 0}:${config.features.liveLookbookGeneration ? 1 : 0}:${config.location.thermalOffsetC}:${config.location.officeTempC}:${tasteKey}:${archivedFilter.hashes.size}`;
  const todayCacheKey = `${rev}|${cfgKey}|${mode}|${lockedIds.slice().sort().join(",")}|${todayWeather.effectiveTempC}|${todayWeather.commuteRainRisk ? 1 : 0}`;

  let todayOutfits = todaySolveCache.get(todayCacheKey);
  if (!todayOutfits) {
    todayOutfits = generateRankedOutfits(garments, mode, todayWeather, affinityMap, lookbooks, {
      limit: 75,
      lockedIds,
      archivedFilter,
    });
    if (todaySolveCache.size > 64) {
      todaySolveCache.clear();
    }
    todaySolveCache.set(todayCacheKey, todayOutfits);
  }

  // Fast slim response when user switches modes / pins / weather sliders on Today tab
  if (slimPayload) {
    const durationMs = Date.now() - started;
    logEvent({
      level: durationMs > 250 ? "warn" : "debug",
      traceId,
      category: "http.api",
      event: "state.served",
      ok: true,
      durationMs,
      meta: { slim: true, mode, outfits: todayOutfits.length },
    });
    return NextResponse.json(
      {
        todayWeather,
        todayOutfits,
        lookbooksCount: lookbooks.length,
      },
      { headers: { "X-Heimdall-Trace-Id": traceId } }
    );
  }

  let weekPlan = cachedWeekPlan;
  if (includeWeek) {
    const weekKey = `${rev}|${cfgKey}|${forecasts[0]?.date || ""}|${forecasts[0]?.effectiveTempC || 0}`;
    if (cachedWeekKey !== weekKey) {
      cachedWeekPlan = solveFiveDayWeek(
        garments,
        forecasts,
        affinityMap,
        lookbooks,
        undefined,
        archivedFilter
      );
      cachedWeekKey = weekKey;
    }
    weekPlan = cachedWeekPlan;
  }

  const db = getDb();
  const wearLogs = db.prepare("SELECT * FROM wear_logs ORDER BY id DESC LIMIT 15").all();
  const topPairs = db
    .prepare("SELECT item_a, item_b, score FROM pairwise_affinity WHERE score != 0 ORDER BY ABS(score) DESC LIMIT 24")
    .all();

  const archivedCombinations = getAllArchivedCombinations();
  const formalityAudit = buildFormalityCombinationAudit(
    garments,
    lookbooks,
    archivedCombinations
  );
  const calibrationOverview = buildCalibrationOverview(
    garments,
    lookbooks,
    archivedCombinations
  );

  const durationMs = Date.now() - started;
  logEvent({
    level: durationMs > 250 ? "warn" : "debug",
    traceId,
    category: "http.api",
    event: "state.served",
    ok: true,
    durationMs,
    meta: { slim: false, mode, includeWeek, garments: garments.length, lookbooks: lookbooks.length },
  });

  return NextResponse.json(
    {
      config,
      hasGeminiKey: Boolean(getGeminiApiKey()),
      hasCliProxyKey: Boolean(getCliProxyApiKey()),
      hasOpenSearchSecret: hasOpenSearchSecret(),
      openSearchSinkStats: getOpenSearchSinkStats(),
      antigravityBridge: antigravityBridge ?? { connected: false },
      antigravityJobs: syncedJobs?.jobs ?? [],
      activeBakingHashes: syncedJobs?.activeHashes ?? [],
      todayLiveRendersCount: getTodayLiveRendersCount(),
      bakeQueue: getBakeQueue(),
      archivedCombinations,
      formalityAudit,
      calibrationOverview,
      todayWeather,
      forecasts,
      garments,
      lookbooksCount: lookbooks.length,
      todayOutfits,
      weekPlan,
      wearLogs,
      topPairs,
    },
    { headers: { "X-Heimdall-Trace-Id": traceId } }
  );
}

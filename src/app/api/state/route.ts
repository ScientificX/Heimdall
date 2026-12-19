import { NextRequest, NextResponse } from "next/server";
import { getAntigravityBridgeStatus, loadAntigravityJobs } from "@/lib/antigravity/bridge";
import { isValidSignatureHash } from "@/lib/antigravity/security";
import { buildCurrentUserPayload, requireAuthUser } from "@/lib/core/auth";
import { getBakeQueue } from "@/lib/lookbook/bake-queue";
import {
  buildInstancePolicySummary,
  getEffectiveCliProxyApiKey,
  getEffectiveGeminiApiKey,
  hasOpenSearchSecret,
  loadConfig,
  loadGlobalConfig,
  resolveUserProfileRefRelPath,
} from "@/lib/core/config";
import { canUseLiveGateway } from "@/lib/lookbook/generator";
import { getMediaStore } from "@/lib/core/media-store";
import { buildTenantMediaUrl } from "@/shared/media-url";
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
import { generateRankedOutfits, resolveFocusedOutfit } from "@/lib/styling/engine";
import { solveFiveDayWeek } from "@/lib/styling/planners";
import { createTraceId, logEvent, sanitizeTraceId } from "@/lib/observability/logger";
import { getOpenSearchSinkStats } from "@/lib/observability/opensearch-sink";
import { getVisionRetagQueue } from "@/lib/enrichment/retag-queue";
import {
  buildCalibrationOverview,
  buildFormalityCombinationAudit,
} from "@/lib/styling/taste-calibrator";
import { STYLE_LANE_IDS } from "@/shared/taste-lanes";
import { runWithTenant } from "@/lib/core/tenant-context";
import type {
  DailyForecastSummary,
  DayMode,
  FocusedOutfitResolution,
  ScoredOutfit,
} from "@/types";
import { getFiveDayCommuteForecast } from "@/lib/styling/weather";
import {
  ensureNightlySchedulerStarted,
  getNightlySchedulerStatus,
} from "@/lib/scheduler";

type WeekPlanDay = { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null };

// Keep cross-request caches on globalThis (cleared by tests/helpers/env.ts) and share an
// in-flight promise per cache key so concurrent first requests do not each run the expensive
// combinatorial solve. Keys include tenant id, DB revision, config/taste and weather inputs.
const TODAY_SOLVE_CACHE_KEY = "__heimdallTodaySolveCache";
const TODAY_SOLVE_INFLIGHT_KEY = "__heimdallTodaySolveInflight";
const WEEK_PLAN_CACHE_KEY = "__heimdallWeekPlanCache";
const WEEK_PLAN_INFLIGHT_KEY = "__heimdallWeekPlanInflight";

function getGlobalMap<T>(key: string): Map<string, T> {
  const g = globalThis as unknown as Record<string, Map<string, T> | undefined>;
  if (!g[key]) g[key] = new Map<string, T>();
  return g[key]!;
}

async function getOrComputeCached<T>(
  cache: Map<string, T>,
  inflight: Map<string, Promise<T>>,
  key: string,
  maxEntries: number,
  compute: () => T
): Promise<T> {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const pending = inflight.get(key);
  if (pending) return pending;
  const promise = Promise.resolve().then(compute);
  inflight.set(key, promise);
  try {
    const value = await promise;
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
    return value;
  } finally {
    inflight.delete(key);
  }
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id")) || createTraceId();
    ensureNightlySchedulerStarted();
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
    const rawOutfitParam = url.searchParams.get("outfit");
    const focusHash = rawOutfitParam !== null ? rawOutfitParam.trim() : "";
    if (focusHash && !isValidSignatureHash(focusHash)) {
      return NextResponse.json(
        { ok: false, error: "Invalid outfit signature hash.", traceId },
        { status: 400, headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    }

    const isAdmin = auth.user.role === "admin";
    const config = loadConfig();
    const [forecasts, antigravityBridge] = await Promise.all([
      getFiveDayCommuteForecast(),
      slimPayload || !isAdmin ? Promise.resolve(null) : getAntigravityBridgeStatus(traceId),
    ]);
    const syncedJobs =
      slimPayload || !isAdmin
        ? null
        : (() => {
            const jobs = loadAntigravityJobs();
            const activeHashes = Array.from(
              new Set(
                jobs
                  .filter((j) => j.status === "running")
                  .flatMap((j) => j.signatureHashes.filter((h) => !j.completedHashes.includes(h)))
              )
            );
            return { jobs, activeHashes };
          })();
    const garments = getAllGarments();
    const lookbooks = getAllLookbooks();
    const affinityMap = getPairwiseAffinityMap();
    const archivedFilter = getArchivedCombinationFilter();
    const rev = getDbRevision();

    const todayWeather = { ...forecasts[0] };
    if (tempOverrideStr !== null && tempOverrideStr !== "") {
      const t = Number(tempOverrideStr);
      if (Number.isFinite(t)) {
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
    const cfgKey = `${config.userProfile.stylePack}:${config.features.includeIncomingOrders ? 1 : 0}:${config.features.wishlistPreview ? 1 : 0}:${config.features.liveLookbookGeneration ? 1 : 0}:${config.location.thermalOffsetC}:${config.location.officeTempC}:${tasteKey}:${archivedFilter.hashes.size}`;
    const todayCacheKey = `${auth.user.id}|${rev}|${cfgKey}|${mode}|${lockedIds.slice().sort().join(",")}|${todayWeather.effectiveTempC}|${todayWeather.commuteRainRisk ? 1 : 0}`;

    const todayOutfits = await getOrComputeCached(
      getGlobalMap<ScoredOutfit[]>(TODAY_SOLVE_CACHE_KEY),
      getGlobalMap<Promise<ScoredOutfit[]>>(TODAY_SOLVE_INFLIGHT_KEY),
      todayCacheKey,
      96,
      () =>
        generateRankedOutfits(garments, mode, todayWeather, affinityMap, lookbooks, {
          limit: 75,
          lockedIds,
          archivedFilter,
          allowPinFallback: lockedIds.length > 0,
        })
    );

    let cachedBakeQueue: ReturnType<typeof getBakeQueue> | null = null;
    let cachedArchived: ReturnType<typeof getAllArchivedCombinations> | null = null;
    let focusedOutfit: FocusedOutfitResolution | null | undefined = undefined;

    if (focusHash) {
      if (todayOutfits.some((o) => o.signatureHash === focusHash)) {
        focusedOutfit = { signatureHash: focusHash, status: "in_board", outfit: null };
      } else {
        cachedBakeQueue = getBakeQueue();
        cachedArchived = getAllArchivedCombinations();
        focusedOutfit = resolveFocusedOutfit(
          focusHash,
          todayOutfits,
          garments,
          mode,
          todayWeather,
          affinityMap,
          lookbooks,
          cachedArchived,
          archivedFilter,
          {
            limit: 75,
            lockedIds,
            knownCombos: cachedBakeQueue.map((q) => ({
              signatureHash: q.signatureHash,
              garmentIds: q.garmentIds,
              title: q.title,
              dayMode: q.dayMode,
            })),
          }
        );
      }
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
          ...(focusedOutfit !== undefined ? { focusedOutfit } : {}),
        },
        { headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    }

    let weekPlan: WeekPlanDay[] = [];
    if (includeWeek) {
      const weekForecastSig = forecasts
        .map((f) => `${f.date}:${f.effectiveTempC}:${f.commuteRainRisk ? 1 : 0}`)
        .join(",");
      const weekKey = `${auth.user.id}|${rev}|${cfgKey}|${weekForecastSig}`;
      weekPlan = await getOrComputeCached(
        getGlobalMap<WeekPlanDay[]>(WEEK_PLAN_CACHE_KEY),
        getGlobalMap<Promise<WeekPlanDay[]>>(WEEK_PLAN_INFLIGHT_KEY),
        weekKey,
        32,
        () => solveFiveDayWeek(garments, forecasts, affinityMap, lookbooks, undefined, archivedFilter)
      );
    }

    const db = getDb();
    const wearLogs = db.prepare("SELECT * FROM wear_logs ORDER BY id DESC LIMIT 15").all();
    const topPairs = db
      .prepare("SELECT item_a, item_b, score FROM pairwise_affinity WHERE score != 0 ORDER BY ABS(score) DESC LIMIT 24")
      .all();

    const archivedCombinations = cachedArchived ?? getAllArchivedCombinations();
    const bakeQueue = cachedBakeQueue ?? getBakeQueue();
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

    const instancePolicy = buildInstancePolicySummary();
    const refRel = resolveUserProfileRefRelPath(config);
    let profileRefUrl: string | null = null;
    try {
      const store = getMediaStore();
      const primaryStat = await store.statObject(auth.user.slug, refRel);
      if (primaryStat) {
        profileRefUrl = buildTenantMediaUrl(refRel, auth.user.slug, primaryStat.etag);
      } else if (refRel !== "reference/profile_ref.jpg") {
        const fallbackStat = await store.statObject(auth.user.slug, "reference/profile_ref.jpg");
        if (fallbackStat) {
          profileRefUrl = buildTenantMediaUrl(
            "reference/profile_ref.jpg",
            auth.user.slug,
            fallbackStat.etag
          );
        }
      }
    } catch {
      profileRefUrl = null;
    }

    const clientConfig = isAdmin
      ? config
      : {
          ...config,
          integrations: {
            ...config.integrations,
            imageGen: {
              ...config.integrations.imageGen,
              baseUrl: "",
            },
          },
          logging: {
            ...config.logging,
            opensearch: {
              ...config.logging.opensearch,
              url: "",
            },
          },
        };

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
        currentUser: buildCurrentUserPayload(auth.user),
        instancePolicy,
        profileRefUrl,
        config: clientConfig,
        hasGeminiKey: Boolean(getEffectiveGeminiApiKey(auth.user.slug).key),
        hasCliProxyKey: Boolean(getEffectiveCliProxyApiKey(auth.user.slug).key),
        liveGatewayReady: canUseLiveGateway().ready,
        adminDirectImgenMode: isAdmin
          ? loadGlobalConfig().integrations.directImgenMode
          : undefined,
        hasOpenSearchSecret: isAdmin ? hasOpenSearchSecret() : false,
        openSearchSinkStats: isAdmin ? getOpenSearchSinkStats() : undefined,
        antigravityBridge: antigravityBridge ?? { connected: false },
        antigravityJobs: isAdmin ? (syncedJobs?.jobs ?? []) : [],
        activeBakingHashes: isAdmin ? (syncedJobs?.activeHashes ?? []) : [],
        todayLiveRendersCount: getTodayLiveRendersCount(),
        bakeQueue,
        retagQueue: getVisionRetagQueue(auth.user.slug),
        archivedCombinations,
        formalityAudit,
        calibrationOverview,
        todayWeather,
        forecasts,
        nightlyScheduler: getNightlySchedulerStatus(config),
        garments,
        lookbooksCount: lookbooks.length,
        todayOutfits,
        ...(focusedOutfit !== undefined ? { focusedOutfit } : {}),
        weekPlan,
        wearLogs,
        topPairs,
      },
      { headers: { "X-Heimdall-Trace-Id": traceId } }
    );
  });
}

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
import { orderRenderedFirst } from "@/shared/outfit-order";
import {
  advanceLaundryTimers,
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
import { buildCalibrationViews } from "@/lib/styling/taste-calibrator";
import { STYLE_LANE_IDS } from "@/shared/taste-lanes";
import { runWithTenant } from "@/lib/core/tenant-context";
import type {
  DailyForecastSummary,
  DayMode,
  FocusedOutfitResolution,
  ScoredOutfit,
} from "@/types";
import {
  compactBoardPayload,
  TODAY_HEAD_LIMIT,
  type BootViewPayload,
  type StateView,
  type TodayViewPayload,
  type WeekPlanDay,
  type WeekViewPayload,
} from "@/shared/workspace-read-model";
import { getFiveDayCommuteForecast } from "@/lib/styling/weather";
import {
  ensureNightlySchedulerStarted,
  getNightlySchedulerStatus,
} from "@/lib/jobs/scheduler";
import {
  getGlobalMap,
  getOrComputeCached,
  TODAY_SOLVE_CACHE_KEY,
  TODAY_SOLVE_CACHE_MAX,
  TODAY_SOLVE_INFLIGHT_KEY,
  WEEK_PLAN_CACHE_KEY,
  WEEK_PLAN_CACHE_MAX,
  WEEK_PLAN_INFLIGHT_KEY,
  type CacheReadStats,
  type TodaySolve,
  type WeekSolve,
} from "@/lib/styling/solve-cache";
import { buildSnapshotKey, isStateView } from "@/lib/styling/state-views";
import { computeClosetSummary } from "@/shared/closet-summary";

function buildTasteKey(config: ReturnType<typeof loadConfig>): string {
  const tp = config.tasteProfile;
  const lanesKey = STYLE_LANE_IDS.map((k) => {
    const l = tp.lanes?.[k];
    return l
      ? `${k}:${l.calibrated ? 1 : 0}:${l.formalityBias}:${l.colorBoldness}:${l.contrastPreference}:${l.patternAppetite}`
      : `${k}:0`;
  }).join("|");
  const tasteKey = `${tp.calibrated ? 1 : 0}:${tp.cohesionCalibrated ? 1 : 0}:${tp.includeArchiveSignals ? 1 : 0}:${tp.formalityBias}:${tp.formalityCohesion}:${tp.colorBoldness}:${tp.contrastPreference}:${tp.patternAppetite}:${lanesKey}`;
  return `${config.userProfile.stylePack}:${config.features.includeIncomingOrders ? 1 : 0}:${config.features.wishlistPreview ? 1 : 0}:${config.features.liveLookbookGeneration ? 1 : 0}:${config.location.thermalOffsetC}:${config.location.officeTempC}:${tasteKey}`;
}

function buildClientConfig(
  config: ReturnType<typeof loadConfig>,
  isAdmin: boolean
): ReturnType<typeof loadConfig> {
  return isAdmin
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
}

function invalidViewResponse(traceId: string) {
  return NextResponse.json(
    { ok: false, error: "Invalid view. Expected boot, today, board, week or full.", traceId },
    { status: 400, headers: { "X-Heimdall-Trace-Id": traceId } }
  );
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id")) || createTraceId();
    ensureNightlySchedulerStarted();
    const url = new URL(req.url);
    const rawView = url.searchParams.get("view");
    const viewParam = rawView === null ? null : rawView.trim();
    if (viewParam !== null && !isStateView(viewParam)) {
      return invalidViewResponse(traceId);
    }
    const view: StateView = viewParam ?? "full";
    const slimPayload = viewParam === null && url.searchParams.get("slim") === "1";
    const mode = (url.searchParams.get("mode") || "office_smart") as DayMode;
    const lockedParam = url.searchParams.get("locked") || "";
    const lockedIds = lockedParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const tempOverrideStr = url.searchParams.get("tempOverride");
    const rainOverrideStr = url.searchParams.get("rainOverride");
    const includeWeek = url.searchParams.get("includeWeek") !== "0";
    const rawOutfitParam = url.searchParams.get("outfit");
    const focusHash = rawOutfitParam !== null ? rawOutfitParam.trim() : "";
    if (focusHash && !isValidSignatureHash(focusHash)) {
      return NextResponse.json(
        { ok: false, error: "Invalid outfit signature hash.", traceId },
        { status: 400, headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    }

    const timings: Record<string, number> = {};
    const todayStats: CacheReadStats = {};
    const weekStats: CacheReadStats = {};
    const isAdmin = auth.user.role === "admin";
    const config = loadConfig();
    const cfgBase = buildTasteKey(config);
    if (view !== "boot") {
      // Throttled (30 s, 0 SQL inside window) so expired laundry timers bump
      // dbRevision even when warm today/board/week cache hits skip getAllGarments().
      advanceLaundryTimers();
    }
    const rev = getDbRevision();
    const clientConfig = buildClientConfig(config, isAdmin);
    timings.authConfig = Date.now() - started;

    if (view === "boot") {
      const bootPayload: BootViewPayload = {
        snapshotKey: buildSnapshotKey(`${auth.user.id}|${rev}|${cfgBase}`),
        currentUser: buildCurrentUserPayload(auth.user),
        instancePolicy: buildInstancePolicySummary(),
        config: clientConfig,
        hasGeminiKey: Boolean(getEffectiveGeminiApiKey(auth.user.slug).key),
        hasCliProxyKey: Boolean(getEffectiveCliProxyApiKey(auth.user.slug).key),
        liveGatewayReady: canUseLiveGateway().ready,
        adminDirectImgenMode: isAdmin
          ? loadGlobalConfig().integrations.directImgenMode
          : undefined,
        todayLiveRendersCount: getTodayLiveRendersCount(),
        nightlyScheduler: getNightlySchedulerStatus(config),
      };
      const response = NextResponse.json(bootPayload, {
        headers: { "X-Heimdall-Trace-Id": traceId },
      });
      timings.serialize = Date.now() - started - timings.authConfig;
      const durationMs = Date.now() - started;
      logEvent({
        level: durationMs > 250 ? "warn" : "debug",
        traceId,
        category: "http.api",
        event: "state.served",
        ok: true,
        durationMs,
        meta: { view: "boot", mode, timingsMs: timings },
      });
      return response;
    }

    const weatherStart = Date.now();
    const [forecasts, antigravityBridge] = await Promise.all([
      getFiveDayCommuteForecast(),
      slimPayload || view !== "full" || !isAdmin
        ? Promise.resolve(null)
        : getAntigravityBridgeStatus(traceId),
    ]);
    timings.weather = Date.now() - weatherStart;
    const syncedJobs =
      slimPayload || view !== "full" || !isAdmin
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

    const garmentsStart = Date.now();
    const archivedFilter = getArchivedCombinationFilter();
    timings.garments = Date.now() - garmentsStart;

    let garments: ReturnType<typeof getAllGarments> | null = null;
    let lookbooks: ReturnType<typeof getAllLookbooks> | null = null;
    let affinityMap: ReturnType<typeof getPairwiseAffinityMap> | null = null;
    const ensureInputs = () => {
      if (garments === null || lookbooks === null || affinityMap === null) {
        const loadStart = Date.now();
        if (garments === null) garments = getAllGarments();
        if (lookbooks === null) lookbooks = getAllLookbooks();
        if (affinityMap === null) affinityMap = getPairwiseAffinityMap();
        timings.garments = (timings.garments ?? 0) + (Date.now() - loadStart);
      }
      return { garments, lookbooks, affinityMap };
    };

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

    const cfgKey = `${cfgBase}:${archivedFilter.hashes.size}`;
    const todayCacheKey = `${auth.user.id}|${rev}|${cfgKey}|${mode}|${lockedIds.slice().sort().join(",")}|${todayWeather.effectiveTempC}|${todayWeather.commuteRainRisk ? 1 : 0}`;
    const snapshotKey = buildSnapshotKey(todayCacheKey);

    const weekForecastSig = forecasts
      .map((f) => `${f.date}:${f.effectiveTempC}:${f.commuteRainRisk ? 1 : 0}`)
      .join(",");
    const weekKey = `${auth.user.id}|${rev}|${cfgKey}|${weekForecastSig}`;

    if (view === "week") {
      const weekStart = Date.now();
      const weekPlan = await getOrComputeCached<WeekSolve>(
        getGlobalMap<WeekSolve>(WEEK_PLAN_CACHE_KEY),
        getGlobalMap<Promise<WeekSolve>>(WEEK_PLAN_INFLIGHT_KEY),
        weekKey,
        WEEK_PLAN_CACHE_MAX,
        () => {
          const inputs = ensureInputs();
          return solveFiveDayWeek(
            inputs.garments,
            forecasts,
            inputs.affinityMap,
            inputs.lookbooks,
            undefined,
            archivedFilter
          );
        },
        weekStats
      );
      timings.week = Date.now() - weekStart;
      const payload: WeekViewPayload = {
        snapshotKey: buildSnapshotKey(weekKey),
        weekPlan,
        forecasts,
      };
      const serializeStart = Date.now();
      const response = NextResponse.json(payload, {
        headers: { "X-Heimdall-Trace-Id": traceId },
      });
      timings.serialize = Date.now() - serializeStart;
      const durationMs = Date.now() - started;
      logEvent({
        level: durationMs > 250 ? "warn" : "debug",
        traceId,
        category: "http.api",
        event: "state.served",
        ok: true,
        durationMs,
        meta: {
          view: "week",
          mode,
          weekDays: weekPlan.length,
          cache: { week: weekStats.outcome },
          timingsMs: timings,
        },
      });
      return response;
    }

    const todayStart = Date.now();
    const todaySolve = await getOrComputeCached<TodaySolve>(
      getGlobalMap<TodaySolve>(TODAY_SOLVE_CACHE_KEY),
      getGlobalMap<Promise<TodaySolve>>(TODAY_SOLVE_INFLIGHT_KEY),
      todayCacheKey,
      TODAY_SOLVE_CACHE_MAX,
      () => {
        const inputs = ensureInputs();
        return {
          outfits: orderRenderedFirst(
            generateRankedOutfits(
              inputs.garments,
              mode,
              todayWeather,
              inputs.affinityMap,
              inputs.lookbooks,
              {
                limit: 75,
                lockedIds,
                archivedFilter,
                allowPinFallback: lockedIds.length > 0,
              }
            )
          ),
          lookbooksCount: inputs.lookbooks.length,
          closetSummary: computeClosetSummary(
            inputs.garments,
            config.features.includeIncomingOrders
          ),
        };
      },
      todayStats
    );
    timings.today = Date.now() - todayStart;
    const todayOutfits = todaySolve.outfits;

    let cachedBakeQueue: ReturnType<typeof getBakeQueue> | null = null;
    let cachedArchived: ReturnType<typeof getAllArchivedCombinations> | null = null;
    let focusedOutfit: FocusedOutfitResolution | null | undefined = undefined;

    if (focusHash) {
      if (todayOutfits.some((o) => o.signatureHash === focusHash)) {
        focusedOutfit = { signatureHash: focusHash, status: "in_board", outfit: null };
      } else {
        const inputs = ensureInputs();
        cachedBakeQueue = getBakeQueue();
        cachedArchived = getAllArchivedCombinations();
        focusedOutfit = resolveFocusedOutfit(
          focusHash,
          todayOutfits,
          inputs.garments,
          mode,
          todayWeather,
          inputs.affinityMap,
          inputs.lookbooks,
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

    // Fast slim response kept for older callers during migration
    if (slimPayload) {
      const payload = {
        snapshotKey,
        todayWeather,
        todayOutfits,
        todayOutfitsTotal: todayOutfits.length,
        lookbooksCount: todaySolve.lookbooksCount,
        closetSummary: todaySolve.closetSummary,
        ...(focusedOutfit !== undefined ? { focusedOutfit } : {}),
      };
      const serializeStart = Date.now();
      const response = NextResponse.json(payload, {
        headers: { "X-Heimdall-Trace-Id": traceId },
      });
      timings.serialize = Date.now() - serializeStart;
      const durationMs = Date.now() - started;
      logEvent({
        level: durationMs > 250 ? "warn" : "debug",
        traceId,
        category: "http.api",
        event: "state.served",
        ok: true,
        durationMs,
        meta: {
          slim: true,
          mode,
          outfits: todayOutfits.length,
          cache: { today: todayStats.outcome },
          timingsMs: timings,
        },
      });
      return response;
    }

    if (view === "today" || view === "board") {
      const payload: TodayViewPayload = {
        snapshotKey,
        todayWeather,
        todayOutfits:
          view === "today"
            ? todayOutfits.slice(0, TODAY_HEAD_LIMIT)
            : todayOutfits,
        todayOutfitsTotal: todayOutfits.length,
        lookbooksCount: todaySolve.lookbooksCount,
        closetSummary: todaySolve.closetSummary,
        ...(focusedOutfit !== undefined ? { focusedOutfit } : {}),
      };
      const compactBoard = view === "board" && url.searchParams.get("compact") === "1";
      const serializeStart = Date.now();
      const response = NextResponse.json(
        compactBoard ? compactBoardPayload(payload) : payload,
        {
          headers: { "X-Heimdall-Trace-Id": traceId },
        }
      );
      timings.serialize = Date.now() - serializeStart;
      const durationMs = Date.now() - started;
      logEvent({
        level: durationMs > 250 ? "warn" : "debug",
        traceId,
        category: "http.api",
        event: "state.served",
        ok: true,
        durationMs,
        meta: {
          view,
          mode,
          outfits: payload.todayOutfits.length,
          todayTotal: todayOutfits.length,
          ...(compactBoard ? { compact: true } : {}),
          cache: { today: todayStats.outcome },
          timingsMs: timings,
        },
      });
      return response;
    }

    // view === "full"
    const inputs = ensureInputs();
    const weekStart = Date.now();
    let weekPlan: WeekPlanDay[] = [];
    if (includeWeek) {
      weekPlan = await getOrComputeCached<WeekSolve>(
        getGlobalMap<WeekSolve>(WEEK_PLAN_CACHE_KEY),
        getGlobalMap<Promise<WeekSolve>>(WEEK_PLAN_INFLIGHT_KEY),
        weekKey,
        WEEK_PLAN_CACHE_MAX,
        () =>
          solveFiveDayWeek(
            inputs.garments,
            forecasts,
            inputs.affinityMap,
            inputs.lookbooks,
            undefined,
            archivedFilter
          ),
        weekStats
      );
    }
    timings.week = Date.now() - weekStart;

    const extrasStart = Date.now();
    const db = getDb();
    const wearLogs = db.prepare("SELECT * FROM wear_logs ORDER BY id DESC LIMIT 15").all();
    const topPairs = db
      .prepare("SELECT item_a, item_b, score FROM pairwise_affinity WHERE score != 0 ORDER BY ABS(score) DESC LIMIT 24")
      .all();

    const archivedCombinations = cachedArchived ?? getAllArchivedCombinations();
    const bakeQueue = cachedBakeQueue ?? getBakeQueue();
    const { formalityAudit, calibrationOverview } = buildCalibrationViews(
      inputs.garments,
      inputs.lookbooks,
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
    timings.extras = Date.now() - extrasStart;

    const payload = {
      snapshotKey,
      weekSnapshotKey: includeWeek ? buildSnapshotKey(weekKey) : undefined,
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
      garments: inputs.garments,
      lookbooksCount: todaySolve.lookbooksCount,
      todayOutfits,
      todayOutfitsTotal: todayOutfits.length,
      closetSummary: todaySolve.closetSummary,
      ...(focusedOutfit !== undefined ? { focusedOutfit } : {}),
      weekPlan,
      wearLogs,
      topPairs,
    };

    const serializeStart = Date.now();
    const response = NextResponse.json(payload, {
      headers: { "X-Heimdall-Trace-Id": traceId },
    });
    timings.serialize = Date.now() - serializeStart;
    const durationMs = Date.now() - started;
    logEvent({
      level: durationMs > 250 ? "warn" : "debug",
      traceId,
      category: "http.api",
      event: "state.served",
      ok: true,
      durationMs,
      meta: {
        view: "full",
        slim: false,
        mode,
        includeWeek,
        garments: inputs.garments.length,
        lookbooks: inputs.lookbooks.length,
        cache: { today: todayStats.outcome, week: includeWeek ? weekStats.outcome : undefined },
        timingsMs: timings,
      },
    });
    return response;
  });
}

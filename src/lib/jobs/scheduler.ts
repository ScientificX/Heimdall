import { enqueueBakeQueueFlush, handleBakeActions } from "../actions/bake";

/**
 * @module lib/jobs/scheduler
 * OWNS: HD-001/HD-038 60 s nightly pre-render cron (local clock check, atomic claim, 3-up packed flush + single fallback). Distinct from the 1 s job-queue ticker in `./queue/ticker.ts`.
 * COLLABORATORS: `../core/nightly-scheduler-state`, `../actions/bake`, `../core/auth`, `src/instrumentation.ts`
 * INVARIANTS & TRAPS: Guarded on `globalThis`; skips entirely when `HEIMDALL_DISABLE_JOB_WORKER=1`.
 * DEBUG TRIAGE: Nightly render skipped or fell back to singles -> `scheduler.nightly_render` event + eligibility gates.
 */
import { resolveImgenEngine } from "../actions/runtime";
import {
  buildInstancePolicySummary,
  getEffectiveGeminiApiKey,
  isMultiUserInitialized,
  loadConfig,
} from "../core/config";
import { getTodayRenderUsage, listAllUsers } from "../core/auth";
import {
  claimNightlySchedulerDate,
  finishNightlySchedulerRun,
  readNightlySchedulerState,
} from "../core/nightly-scheduler-state";
import { getCurrentTenant, runWithTenant } from "../core/tenant-context";
import {
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getPairwiseAffinityMap,
  getTodayLiveRendersCount,
} from "../db";
import { createTraceId, logError, logInfo, logWarn } from "../observability/logger";
import {
  buildBakeQueueItem,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "../lookbook/bake-queue";
import { evaluateBakeQueuePackEligibility } from "../lookbook/triptych-planning";
import { listJobs } from "./queue";
import { generateRankedOutfits } from "../styling/engine";
import { getFiveDayCommuteForecast } from "../styling/weather";
import type {
  AppConfig,
  AuthUser,
  BakeQueueItem,
  DailyForecastSummary,
  DayMode,
  NightlySchedulerModeOutcome,
  NightlySchedulerStatus,
  OutfitSlots,
  ScoredOutfit,
} from "../../types";

export const NIGHTLY_SCHEDULER_LOG_CATEGORY = "scheduler.nightly_render";
export const PRIMARY_WORKDAY_MODES: readonly DayMode[] = [
  "office_smart",
  "sharp_tailoring",
  "zero_iron_rush",
];

const SCHEDULER_TICK_MS = 60_000;
const SCHEDULER_STARTUP_DELAY_MS = 1_000;
const SCHEDULER_GLOBAL_KEY = "__heimdallNightlySchedulerState";

export interface ParsedNightlyTime {
  hour: number;
  minute: number;
  normalized: string;
}

export interface NightlyLocalClock {
  localDate: string;
  minutesOfDay: number;
}

export interface NightlyPreRenderSummary {
  ran: boolean;
  reason:
    | "not_due"
    | "already_ran"
    | "disabled"
    | "live_generation_disabled"
    | "policy_blocked"
    | "in_flight"
    | "cap_reached"
    | "completed"
    | "failed"
    | null;
  localDate: string;
  traceId: string | null;
  dispatched: number;
  usedBefore: number;
  effectiveCap: number | null;
  outcomes: NightlySchedulerModeOutcome[];
  error?: string;
}

interface NightlySchedulerGlobalState {
  started: boolean;
  timer: ReturnType<typeof setInterval> | null;
  startupTimer: ReturnType<typeof setTimeout> | null;
  tickRunning: boolean;
  inFlightUserIds: Set<string>;
}

interface NightlyPreRenderCandidate {
  mode: DayMode;
  award: ScoredOutfit;
  signatureHash: string;
  slots: OutfitSlots;
}

function getSchedulerGlobal(): NightlySchedulerGlobalState {
  const g = globalThis as unknown as Record<string, NightlySchedulerGlobalState | undefined>;
  if (!g[SCHEDULER_GLOBAL_KEY]) {
    g[SCHEDULER_GLOBAL_KEY] = {
      started: false,
      timer: null,
      startupTimer: null,
      tickRunning: false,
      inFlightUserIds: new Set(),
    };
  }
  return g[SCHEDULER_GLOBAL_KEY]!;
}

/** Clear the timer and process-local guards (tests / graceful test teardown). */
export function shutdownNightlyScheduler(): void {
  const g = globalThis as unknown as Record<string, NightlySchedulerGlobalState | undefined>;
  const state = g[SCHEDULER_GLOBAL_KEY];
  if (state?.timer) clearInterval(state.timer);
  if (state?.startupTimer) clearTimeout(state.startupTimer);
  if (state) {
    state.started = false;
    state.timer = null;
    state.startupTimer = null;
    state.tickRunning = false;
    state.inFlightUserIds.clear();
  }
  delete g[SCHEDULER_GLOBAL_KEY];
}

export function parseNightlyPreRenderTime(raw: string | null | undefined): ParsedNightlyTime | null {
  const value = String(raw ?? "").trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

/** Local calendar date + minute-of-day for a tenant timezone (falls back to UTC on bad tzdata). */
export function getNightlyLocalClock(now: Date, timeZone: string): NightlyLocalClock {
  const compute = (zone: string): NightlyLocalClock => {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "0";
    const hourRaw = Number(get("hour"));
    const hour = hourRaw === 24 ? 0 : hourRaw;
    return {
      localDate: `${get("year")}-${get("month")}-${get("day")}`,
      minutesOfDay: hour * 60 + Number(get("minute")),
    };
  };
  try {
    return compute(timeZone || "UTC");
  } catch {
    return compute("UTC");
  }
}

export function isNightlyPreRenderDue(
  config: AppConfig,
  now: Date,
  lastRunDate?: string | null
): boolean {
  if (!config.features.nightlyPreRender) return false;
  const parsed = parseNightlyPreRenderTime(config.integrations.nightlyPreRenderTime) ??
    parseNightlyPreRenderTime("06:00")!;
  const clock = getNightlyLocalClock(now, config.location.timezone);
  if (lastRunDate === clock.localDate) return false;
  return clock.minutesOfDay >= parsed.hour * 60 + parsed.minute;
}

export function getNightlySchedulerStatus(config?: AppConfig): NightlySchedulerStatus {
  const cfg = config ?? loadConfig();
  const tenant = getCurrentTenant();
  const persisted = tenant ? readNightlySchedulerState(tenant.id) : null;
  const globalState = getSchedulerGlobal();
  const clock = getNightlyLocalClock(new Date(), cfg.location.timezone);
  let policyAllowed = false;
  let todayLiveRendersCount = 0;
  try {
    policyAllowed = buildInstancePolicySummary().allowNightlyPreRender;
    if (tenant && !policyAllowed) {
      policyAllowed = getEffectiveGeminiApiKey(tenant.slug).source === "byok";
    }
    todayLiveRendersCount = getTodayLiveRendersCount();
  } catch {
    // status must stay readable even if a tenant DB is temporarily unavailable
  }
  return {
    enabled: cfg.features.nightlyPreRender,
    liveGenerationEnabled: cfg.features.liveLookbookGeneration,
    policyAllowed,
    time: parseNightlyPreRenderTime(cfg.integrations.nightlyPreRenderTime)?.normalized ?? "06:00",
    timezone: cfg.location.timezone,
    due:
      cfg.features.nightlyPreRender &&
      persisted?.lastRunDate !== clock.localDate &&
      clock.minutesOfDay >=
        (parseNightlyPreRenderTime(cfg.integrations.nightlyPreRenderTime)?.hour ?? 6) * 60 +
          (parseNightlyPreRenderTime(cfg.integrations.nightlyPreRenderTime)?.minute ?? 0),
    running: Boolean(tenant && globalState.inFlightUserIds.has(tenant.id)),
    dailyAutoRenderCap: cfg.integrations.dailyAutoRenderCap,
    todayLiveRendersCount,
    lastRunDate: persisted?.lastRunDate ?? null,
    lastRunAt: persisted?.lastRunAt ?? null,
    lastTraceId: persisted?.lastTraceId ?? null,
    lastOutcome: persisted?.lastOutcome ?? null,
    lastDispatched: persisted?.lastDispatched ?? null,
    lastOutcomes: persisted?.lastOutcomes ?? [],
  };
}

function hasNightlyPolicyAccess(user: AuthUser): boolean {
  if (buildInstancePolicySummary().allowNightlyPreRender) return true;
  try {
    return getEffectiveGeminiApiKey(user.slug).source === "byok";
  } catch {
    return false;
  }
}

/**
 * Effective nightly auto credit cap shown in Settings: 0 means the admin quota (multi-user)
 * / unlimited (single-user legacy). In multi-user mode the cap can never exceed the user's
 * render quota. Each single or packed triptych costs one credit.
 */
function getEffectiveNightlyCreditCap(config: AppConfig, user: AuthUser): number {
  const configured = config.integrations.dailyAutoRenderCap;
  if (isMultiUserInitialized()) {
    return configured > 0 ? Math.min(configured, user.dailyRenderQuota) : user.dailyRenderQuota;
  }
  return configured > 0 ? configured : Number.POSITIVE_INFINITY;
}

function slotIdsForOutfit(outfit: ScoredOutfit): Record<string, string | null> {
  return {
    baseTop: outfit.slots.baseTop.id,
    midLayer: outfit.slots.midLayer?.id ?? null,
    blazer: outfit.slots.blazer?.id ?? null,
    outerwear: outfit.slots.outerwear?.id ?? null,
    trousers: outfit.slots.trousers?.id ?? null,
    footwear: outfit.slots.footwear.id,
  };
}

function findActiveBakeQueueFlushJob(userSlug: string): { id: string } | null {
  const [job] = listJobs({
    userSlug,
    type: "bake_queue.flush",
    statuses: ["queued", "running", "waiting_external", "paused"],
    limit: 200,
  });
  return job ? { id: job.id } : null;
}

function cleanupNewlyStagedBakeQueueRows(signatureHashes: string[]): void {
  for (const signatureHash of signatureHashes) {
    try {
      removeBakeQueueItem(signatureHash);
    } catch {
      // best-effort cleanup must not mask the original staging/enqueue failure
    }
  }
}

async function dispatchNightlyRender(params: {
  user: AuthUser;
  award: ScoredOutfit;
  mode: DayMode;
  traceId: string;
  startedAt: number;
}): Promise<{
  ok: boolean;
  deduplicated: boolean;
  engine?: string;
  jobId?: string;
  reason?: string;
}> {
  const response = await handleBakeActions({
    auth: { user: params.user },
    action: "direct_render_outfit",
    body: {
      action: "direct_render_outfit",
      slotIds: slotIdsForOutfit(params.award),
      dayMode: params.mode,
      async: true,
    },
    traceId: params.traceId,
    started: params.startedAt,
    clientSource: "scheduler",
  });
  if (!response) {
    return { ok: false, deduplicated: false, reason: "direct_render_outfit handler returned no response" };
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const engine = typeof body.engine === "string" ? body.engine : undefined;
  const jobId =
    typeof (body.job as { id?: unknown } | undefined)?.id === "string"
      ? String((body.job as { id: string }).id)
      : typeof (body.queueJob as { id?: unknown } | undefined)?.id === "string"
        ? String((body.queueJob as { id: string }).id)
        : undefined;
  const reason =
    typeof body.reason === "string"
      ? body.reason
      : typeof body.error === "string"
        ? body.error
        : undefined;
  return {
    ok: response.ok && body.ok !== false,
    deduplicated: body.deduplicated === true,
    engine,
    jobId,
    reason,
  };
}

/**
 * Runs the nightly pre-render for the currently bound tenant. Exported for the scheduler tick
 * and direct tests; callers are responsible for `runWithTenant(...)`.
 */
export async function runNightlyPreRenderForCurrentTenant(opts?: {
  now?: Date;
  force?: boolean;
}): Promise<NightlyPreRenderSummary> {
  const user = getCurrentTenant();
  if (!user) throw new Error("Tenant context required for nightly pre-render");
  const now = opts?.now ?? new Date();
  const config = loadConfig();
  const localDate = getNightlyLocalClock(now, config.location.timezone).localDate;
  const empty: NightlyPreRenderSummary = {
    ran: false,
    reason: null,
    localDate,
    traceId: null,
    dispatched: 0,
    usedBefore: 0,
    effectiveCap: null,
    outcomes: [],
  };

  if (!config.features.nightlyPreRender) return { ...empty, reason: "disabled" };
  if (!config.features.liveLookbookGeneration) {
    return { ...empty, reason: "live_generation_disabled" };
  }

  const globalState = getSchedulerGlobal();
  if (globalState.inFlightUserIds.has(user.id)) return { ...empty, reason: "in_flight" };

  const persisted = readNightlySchedulerState(user.id);
  if (!opts?.force && !isNightlyPreRenderDue(config, now, persisted?.lastRunDate)) {
    return {
      ...empty,
      reason: persisted?.lastRunDate === localDate ? "already_ran" : "not_due",
    };
  }
  if (!hasNightlyPolicyAccess(user)) return { ...empty, reason: "policy_blocked" };

  const effectiveCap = getEffectiveNightlyCreditCap(config, user);
  const capDisplay = Number.isFinite(effectiveCap) ? effectiveCap : null;
  const usedBefore = getTodayRenderUsage(user.id).sharedCount;
  if (capDisplay !== null && usedBefore >= capDisplay) {
    return { ...empty, reason: "cap_reached", usedBefore, effectiveCap: capDisplay };
  }

  const traceId = createTraceId();
  const startedAt = Date.now();
  globalState.inFlightUserIds.add(user.id);
  const outcomes: NightlySchedulerModeOutcome[] = [];
  let dispatched = 0;

  try {
    const claimed = claimNightlySchedulerDate({
      userId: user.id,
      localDate,
      runAt: now.toISOString(),
      traceId,
      force: opts?.force === true,
    });
    if (!claimed) {
      return {
        ...empty,
        reason: readNightlySchedulerState(user.id)?.lastRunDate === localDate ? "already_ran" : "not_due",
      };
    }

    logInfo({
      traceId,
      category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
      event: "nightly.run.started",
      ok: true,
      meta: {
        localDate,
        scheduledTime:
          parseNightlyPreRenderTime(config.integrations.nightlyPreRenderTime)?.normalized ?? "06:00",
        timezone: config.location.timezone,
        effectiveCap: capDisplay,
        usedBefore,
        modes: [...PRIMARY_WORKDAY_MODES],
      },
    });

    const forecasts: DailyForecastSummary[] = await getFiveDayCommuteForecast();
    const todayWeather = forecasts[0];
    if (!todayWeather) {
      logWarn({
        traceId,
        category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
        event: "nightly.run.no_forecast",
        ok: false,
      });
      finishNightlySchedulerRun({
        userId: user.id,
        localDate,
        outcome: "completed",
        dispatched: 0,
        outcomes,
      });
      return {
        ...empty,
        ran: true,
        reason: "completed",
        traceId,
        usedBefore,
        effectiveCap: capDisplay,
      };
    }

    const garments = getAllGarments();
    const lookbooks = getAllLookbooks();
    const affinityMap = getPairwiseAffinityMap();
    const archivedFilter = getArchivedCombinationFilter();
    const seenHashes = new Set<string>();
    let remainingCredits =
      capDisplay === null
        ? PRIMARY_WORKDAY_MODES.length
        : Math.max(0, capDisplay - usedBefore);
    const outcomeByMode = new Map<DayMode, NightlySchedulerModeOutcome>();
    const candidates: NightlyPreRenderCandidate[] = [];
    const syncOutcomes = (): void => {
      outcomes.splice(
        0,
        outcomes.length,
        ...PRIMARY_WORKDAY_MODES.flatMap((mode) => {
          const outcome = outcomeByMode.get(mode);
          return outcome ? [outcome] : [];
        })
      );
    };

    for (const mode of PRIMARY_WORKDAY_MODES) {
      const ranked = generateRankedOutfits(garments, mode, todayWeather, affinityMap, lookbooks, {
        limit: 75,
        archivedFilter,
      });
      // Prefer a fresh look for each mode: the same outfit can top several modes' boards,
      // but one render already covers that signature and the morning should offer variety.
      const award =
        ranked.find(
          (outfit) => !outfit.lookbookImage && !seenHashes.has(outfit.signatureHash)
        ) ?? null;
      if (!award) {
        outcomeByMode.set(mode, { mode, status: "no_candidate" });
        continue;
      }
      seenHashes.add(award.signatureHash);
      logInfo({
        traceId,
        category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
        event: "nightly.mode.selected",
        ok: true,
        signatureHash: award.signatureHash,
        meta: { mode, totalScore: award.totalScore },
      });
      candidates.push({
        mode,
        award,
        signatureHash: award.signatureHash,
        slots: award.slots,
      });
    }

    let allowSingleFallback = true;
    let fallbackReason: string | undefined;
    const resolvedEngine = resolveImgenEngine(user.role);

    if (resolvedEngine.ok && resolvedEngine.targetEngine === "live_gateway") {
      const activeFlush = findActiveBakeQueueFlushJob(user.slug);
      if (activeFlush) {
        allowSingleFallback = false;
        for (const candidate of candidates) {
          outcomeByMode.set(candidate.mode, {
            mode: candidate.mode,
            status: "skipped",
            signatureHash: candidate.signatureHash,
            reason: "flush_in_progress",
          });
        }
        logInfo({
          traceId,
          jobId: activeFlush.id,
          category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
          event: "nightly.pack.skipped",
          ok: true,
          meta: { reason: "flush_in_progress", activeFlushJobId: activeFlush.id },
        });
      } else if (candidates.length < 3) {
        fallbackReason = "fewer_than_3_candidates";
      } else if (remainingCredits < 1) {
        fallbackReason = "cap_reached";
      } else {
        let transientItems: BakeQueueItem[] = [];
        let eligibility: Awaited<ReturnType<typeof evaluateBakeQueuePackEligibility>> | null =
          null;
        try {
          transientItems = await Promise.all(
            candidates.map((candidate) => buildBakeQueueItem(candidate.slots, candidate.mode))
          );
          eligibility = await evaluateBakeQueuePackEligibility({
            user,
            cfg: config,
            targetItems: transientItems,
            packMode: "auto",
            useProfileRef: true,
          });
        } catch (err) {
          fallbackReason = err instanceof Error ? err.message : String(err);
        }

        if (eligibility) {
          if (!eligibility.eligible) {
            fallbackReason = eligibility.reason ?? "pack_ineligible";
          } else {
            logInfo({
              traceId,
              category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
              event: "nightly.pack.planned",
              ok: true,
              meta: {
                candidateCount: candidates.length,
                tripletCount: 1,
                useProfileRef: true,
              },
            });
            const stagedItems: BakeQueueItem[] = [];
            const newlyStagedHashes: string[] = [];
            try {
              for (const candidate of candidates) {
                const staged = await queueOutfitForBake(candidate.slots, candidate.mode);
                stagedItems.push(staged.item);
                if (!staged.alreadyQueued) {
                  newlyStagedHashes.push(staged.item.signatureHash);
                }
              }

              // Re-check after the async staging writes; a user flush may have started while we
              // were building queue rows. Only remove rows this scheduler inserted.
              const racedFlush = findActiveBakeQueueFlushJob(user.slug);
              if (racedFlush) {
                cleanupNewlyStagedBakeQueueRows(newlyStagedHashes);
                allowSingleFallback = false;
                for (const candidate of candidates) {
                  outcomeByMode.set(candidate.mode, {
                    mode: candidate.mode,
                    status: "skipped",
                    signatureHash: candidate.signatureHash,
                    reason: "flush_in_progress",
                  });
                }
                logInfo({
                  traceId,
                  jobId: racedFlush.id,
                  category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
                  event: "nightly.pack.skipped",
                  ok: true,
                  meta: { reason: "flush_in_progress", activeFlushJobId: racedFlush.id },
                });
              } else {
                const packed = await enqueueBakeQueueFlush({
                  user,
                  targetItems: stagedItems,
                  traceId,
                  packMode: "auto",
                  useProfileRef: true,
                  idempotencyKey: `bake:flush:nightly:${localDate}`,
                  cfg: config,
                  eligibility,
                });
                remainingCredits -= 1;
                if (!packed.deduplicated) dispatched += 1;
                for (const candidate of candidates) {
                  outcomeByMode.set(candidate.mode, {
                    mode: candidate.mode,
                    status: packed.deduplicated ? "deduplicated" : "dispatched",
                    signatureHash: candidate.signatureHash,
                    engine: "live_gateway",
                    jobId: packed.job.id,
                    packed: true,
                    packSummary: packed.packSummary,
                  });
                }
                allowSingleFallback = false;
                logInfo({
                  traceId,
                  jobId: packed.job.id,
                  category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
                  event: "nightly.pack.queued",
                  ok: true,
                  meta: {
                    packSummary: packed.packSummary,
                    deduplicated: packed.deduplicated,
                    requestedTotal: packed.signatureHashes.length,
                    remainingAfter: remainingCredits,
                  },
                });
              }
            } catch (err) {
              cleanupNewlyStagedBakeQueueRows(newlyStagedHashes);
              allowSingleFallback = false;
              const message = err instanceof Error ? err.message : String(err);
              for (const candidate of candidates) {
                outcomeByMode.set(candidate.mode, {
                  mode: candidate.mode,
                  status: "failed",
                  signatureHash: candidate.signatureHash,
                  reason: message,
                });
              }
              logWarn({
                traceId,
                category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
                event: "nightly.pack.failed",
                ok: false,
                error: message,
                meta: { reason: message, candidateCount: candidates.length },
              });
            }
          }
        }
      }
    } else if (resolvedEngine.ok) {
      fallbackReason = "antigravity_direct";
    } else {
      fallbackReason = resolvedEngine.reason;
    }

    if (allowSingleFallback) {
      if (fallbackReason) {
        logInfo({
          traceId,
          category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
          event: "nightly.pack.fallback",
          ok: true,
          meta: {
            reason: fallbackReason,
            candidateCount: candidates.length,
            remainingCredits,
          },
        });
      }
      for (const candidate of candidates) {
        if (remainingCredits <= 0) {
          outcomeByMode.set(candidate.mode, { mode: candidate.mode, status: "cap_reached" });
          continue;
        }

        try {
          const result = await dispatchNightlyRender({
            user,
            award: candidate.award,
            mode: candidate.mode,
            traceId,
            startedAt,
          });
          if (!result.ok) {
            outcomeByMode.set(candidate.mode, {
              mode: candidate.mode,
              status: "failed",
              signatureHash: candidate.signatureHash,
              ...(result.engine ? { engine: result.engine } : {}),
              ...(result.reason ? { reason: result.reason } : {}),
            });
            logWarn({
              traceId,
              category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
              event: "nightly.render.failed",
              ok: false,
              signatureHash: candidate.signatureHash,
              error: result.reason,
              meta: { mode: candidate.mode, engine: result.engine },
            });
            continue;
          }

          remainingCredits -= 1;
          if (!result.deduplicated) dispatched += 1;
          outcomeByMode.set(candidate.mode, {
            mode: candidate.mode,
            status: result.deduplicated ? "deduplicated" : "dispatched",
            signatureHash: candidate.signatureHash,
            ...(result.engine ? { engine: result.engine } : {}),
            ...(result.jobId ? { jobId: result.jobId } : {}),
            ...(fallbackReason ? { reason: fallbackReason } : {}),
          });
          logInfo({
            traceId,
            jobId: result.jobId,
            category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
            event: "nightly.render.dispatched",
            ok: true,
            signatureHash: candidate.signatureHash,
            meta: {
              mode: candidate.mode,
              engine: result.engine,
              deduplicated: result.deduplicated,
              remainingAfter: remainingCredits,
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          outcomeByMode.set(candidate.mode, {
            mode: candidate.mode,
            status: "failed",
            signatureHash: candidate.signatureHash,
            reason: message,
          });
          logWarn({
            traceId,
            category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
            event: "nightly.render.failed",
            ok: false,
            signatureHash: candidate.signatureHash,
            error: message,
            meta: { mode: candidate.mode },
          });
        }
      }
    }
    syncOutcomes();

    finishNightlySchedulerRun({
      userId: user.id,
      localDate,
      outcome: "completed",
      dispatched,
      outcomes,
    });
    logInfo({
      traceId,
      category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
      event: "nightly.run.completed",
      ok: true,
      durationMs: Date.now() - startedAt,
      meta: {
        localDate,
        dispatched,
        outcomes: outcomes.map((outcome) => ({
          mode: outcome.mode,
          status: outcome.status,
          signatureHash: outcome.signatureHash,
          engine: outcome.engine,
          jobId: outcome.jobId,
        })),
      },
    });
    return {
      ran: true,
      reason: "completed",
      localDate,
      traceId,
      dispatched,
      usedBefore,
      effectiveCap: capDisplay,
      outcomes,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logError({
      traceId,
      category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
      event: "nightly.run.failed",
      ok: false,
      durationMs: Date.now() - startedAt,
      error: message,
    });
    try {
      finishNightlySchedulerRun({
        userId: user.id,
        localDate,
        outcome: "failed",
        dispatched,
        outcomes,
      });
    } catch {
      // best-effort persistence in a failure path
    }
    return {
      ran: true,
      reason: "failed",
      localDate,
      traceId,
      dispatched,
      usedBefore,
      effectiveCap: capDisplay,
      outcomes,
      error: message,
    };
  } finally {
    globalState.inFlightUserIds.delete(user.id);
  }
}

/** Run every active tenant whose local schedule is due (no-op outside multi-user mode). */
export async function runDueNightlyPreRenders(now: Date = new Date()): Promise<NightlyPreRenderSummary[]> {
  if (!isMultiUserInitialized()) return [];
  const users = listAllUsers().filter((candidate) => candidate.status === "active");
  const summaries: NightlyPreRenderSummary[] = [];
  for (const user of users) {
    try {
      const summary = await runWithTenant(user, () =>
        runNightlyPreRenderForCurrentTenant({ now })
      );
      if (summary.ran || summary.reason === "cap_reached") summaries.push(summary);
    } catch (err) {
      try {
        await runWithTenant(user, async () => {
          logError({
            category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
            event: "nightly.tick.user_failed",
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      } catch {
        // keep the tick alive
      }
    }
  }
  return summaries;
}

async function tickNightlyScheduler(): Promise<void> {
  const state = getSchedulerGlobal();
  if (state.tickRunning) return;
  state.tickRunning = true;
  try {
    await runDueNightlyPreRenders();
  } catch (err) {
    logError({
      category: NIGHTLY_SCHEDULER_LOG_CATEGORY,
      event: "nightly.tick.failed",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    state.tickRunning = false;
  }
}

/**
 * Start the single in-process 60 s scheduler tick. Called from instrumentation at server boot
 * and lazily from GET /api/state. Disabled alongside the job worker in tests/builds.
 */
export function ensureNightlySchedulerStarted(): void {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.HEIMDALL_DISABLE_JOB_WORKER === "1") return;
  const state = getSchedulerGlobal();
  if (state.started) return;
  state.started = true;
  state.timer = setInterval(() => {
    void tickNightlyScheduler();
  }, SCHEDULER_TICK_MS);
  state.timer.unref?.();
  // Defer the boot catch-up briefly so registering instrumentation cannot synchronously start
  // the scheduler (and a test teardown that clears the timer cannot leave an async tick still
  // running after its final assertions).
  state.startupTimer = setTimeout(() => {
    state.startupTimer = null;
    void tickNightlyScheduler();
  }, SCHEDULER_STARTUP_DELAY_MS);
  state.startupTimer.unref?.();
}

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createTestWorkspace,
  jsonResponse,
  stubFetch,
  type TestWorkspace,
} from "@/../tests/helpers/env";
import { makeMenswearWardrobe, makeValidPng } from "@/../tests/helpers/fixtures";
import { createUser, getTodayRenderUsage, tryReserveRenderCredit } from "@/lib/core/auth";
import { readNightlySchedulerState } from "@/lib/core/nightly-scheduler-state";
import { getMediaStore } from "@/lib/core/media-store";
import {
  DEFAULT_CONFIG,
  loadConfig,
  loadGlobalConfig,
  saveConfig,
  saveGlobalConfig,
  saveSystemSecretField,
} from "@/lib/core/config";
import { insertGarmentsBatch } from "@/lib/db";
import { runWithTenant } from "@/lib/core/tenant-context";
import { getBakeQueue, queueOutfitForBake } from "@/lib/lookbook/bake-queue";
import { enqueueJob, getJobsDb } from "@/lib/jobs/queue";
import {
  ensureNightlySchedulerStarted,
  getNightlyLocalClock,
  getNightlySchedulerStatus,
  isNightlyPreRenderDue,
  parseNightlyPreRenderTime,
  PRIMARY_WORKDAY_MODES,
  runDueNightlyPreRenders,
  runNightlyPreRenderForCurrentTenant,
  shutdownNightlyScheduler,
} from "@/lib/jobs/scheduler";
import type { AppConfig, AuthUser, GlobalConfig } from "@/types";

function dailyWeatherPayload(): {
  hourly: {
    time: string[];
    temperature_2m: number[];
    apparent_temperature: number[];
    precipitation_probability: number[];
    precipitation: number[];
    wind_speed_10m: number[];
  };
} {
  const time: string[] = [];
  const temperature_2m: number[] = [];
  const apparent_temperature: number[] = [];
  const precipitation_probability: number[] = [];
  const precipitation: number[] = [];
  const wind_speed_10m: number[] = [];
  const start = new Date();
  for (let day = 0; day < 5; day++) {
    const date = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + day));
    const dateStr = date.toISOString().slice(0, 10);
    for (let hour = 0; hour < 24; hour++) {
      time.push(`${dateStr}T${String(hour).padStart(2, "0")}:00`);
      temperature_2m.push(10);
      apparent_temperature.push(8);
      precipitation_probability.push(10);
      precipitation.push(0);
      wind_speed_10m.push(12);
    }
  }
  return {
    hourly: {
      time,
      temperature_2m,
      apparent_temperature,
      precipitation_probability,
      precipitation,
      wind_speed_10m,
    },
  };
}

function nightlyConfig(
  overrides?: Partial<AppConfig["features"]>,
  dailyAutoRenderCap = 2
): Partial<AppConfig> {
  const current = loadConfig();
  return {
    features: {
      ...current.features,
      nightlyPreRender: true,
      liveLookbookGeneration: true,
      ...(overrides || {}),
    },
    integrations: {
      ...current.integrations,
      nightlyPreRenderTime: "00:00",
      dailyAutoRenderCap,
    },
  };
}

function listSchedulerLogs(ws: TestWorkspace): Array<Record<string, unknown>> {
  const logsDir = path.join(ws.dataDir, "logs");
  if (!fs.existsSync(logsDir)) return [];
  const entries: Array<Record<string, unknown>> = [];
  for (const name of fs.readdirSync(logsDir)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of fs.readFileSync(path.join(logsDir, name), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore partial lines
      }
    }
  }
  return entries;
}

type Setup = {
  ws: TestWorkspace;
  user: AuthUser;
  fetchStub: ReturnType<typeof stubFetch>;
};

const cleanups: Setup[] = [];

async function setup(opts?: {
  globalPatch?: {
    policies?: Partial<GlobalConfig["policies"]>;
    integrations?: Partial<GlobalConfig["integrations"]>;
  };
  quota?: number;
  admin?: boolean;
  profileRef?: boolean;
  workerHealthy?: boolean;
  dailyAutoRenderCap?: number;
}): Promise<Setup> {
  const ws = createTestWorkspace({
    globalConfigPatch: {
      policies: {
        allowNightlyPreRender: true,
        allowLiveLookbookGeneration: true,
        ...(opts?.globalPatch?.policies || {}),
      },
      integrations: opts?.globalPatch?.integrations,
    },
  });
  const user = createUser({
    slug: "alice",
    displayName: "Alice",
    password: "AlicePassword!2026",
    role: opts?.admin === false ? "member" : "admin",
    dailyRenderQuota: opts?.quota ?? 10,
  });
  runWithTenant(user, () => {
    insertGarmentsBatch(makeMenswearWardrobe());
    saveConfig(nightlyConfig(undefined, opts?.dailyAutoRenderCap ?? 2));
  });
  if (opts?.profileRef) {
    await getMediaStore().putObject(user.slug, "reference/profile_ref.jpg", makeValidPng(24, 24), "image/png");
  }
  // A configured shared gateway key makes the admin's mode=auto resolve to live_gateway.
  saveSystemSecretField("geminiApiKey", "test-shared-key");
  const fetchStub = stubFetch((url) => {
    if (url.includes("api.open-meteo.com")) return jsonResponse(dailyWeatherPayload());
    if (url.endsWith("/health")) {
      if (opts?.workerHealthy === false) {
        return jsonResponse({ ok: false, status: "down" }, 503);
      }
      return jsonResponse({ ok: true, status: "ok", onnxLoaded: true });
    }
    throw new Error(`Unexpected network call in scheduler test: ${url}`);
  });
  cleanups.push({ ws, user, fetchStub });
  return { ws, user, fetchStub };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const item = cleanups.pop()!;
    item.fetchStub.restore();
    shutdownNightlyScheduler();
    await item.ws.cleanup();
  }
});

describe("nightly scheduler time and config", () => {
  it("parses HH:MM, computes local clocks in the tenant timezone and gates due days", () => {
    assert.deepEqual(parseNightlyPreRenderTime("6:05"), {
      hour: 6,
      minute: 5,
      normalized: "06:05",
    });
    assert.equal(parseNightlyPreRenderTime("24:00"), null);
    assert.equal(parseNightlyPreRenderTime("06:60"), null);
    assert.equal(parseNightlyPreRenderTime("not-a-time"), null);

    const cfg: AppConfig = {
      ...DEFAULT_CONFIG,
      features: { ...DEFAULT_CONFIG.features, nightlyPreRender: true },
      integrations: { ...DEFAULT_CONFIG.integrations, nightlyPreRenderTime: "06:00" },
      location: { ...DEFAULT_CONFIG.location, timezone: "Europe/Dublin" },
    };
    // Dublin is UTC+0 in December: 06:00 local == 06:00Z.
    assert.equal(isNightlyPreRenderDue(cfg, new Date("2026-12-18T05:59:00Z"), null), false);
    assert.equal(isNightlyPreRenderDue(cfg, new Date("2026-12-18T06:00:00Z"), null), true);
    assert.equal(
      isNightlyPreRenderDue(cfg, new Date("2026-12-18T08:00:00Z"), "2026-12-18"),
      false,
      "already-ran local date blocks a second run"
    );
    // Dublin is UTC+1 in July: 06:00 local == 05:00Z.
    assert.equal(isNightlyPreRenderDue(cfg, new Date("2026-07-18T04:59:00Z"), null), false);
    assert.equal(isNightlyPreRenderDue(cfg, new Date("2026-07-18T05:00:00Z"), null), true);
    // New York is UTC-5 in December: 06:00 local == 11:00Z.
    const ny = {
      ...cfg,
      location: { ...cfg.location, timezone: "America/New_York" },
    };
    assert.equal(getNightlyLocalClock(new Date("2026-12-18T11:00:00Z"), ny.location.timezone).localDate, "2026-12-18");
    assert.equal(isNightlyPreRenderDue(ny, new Date("2026-12-18T10:59:00Z"), null), false);
    assert.equal(isNightlyPreRenderDue(ny, new Date("2026-12-18T11:00:00Z"), null), true);
    assert.equal(isNightlyPreRenderDue({ ...cfg, features: { ...cfg.features, nightlyPreRender: false } }, new Date("2026-12-18T09:00:00Z"), null), false);
  });

  it("dispatches one look per primary workday mode, respects the daily auto cap, and correlates trace ids", async () => {
    const { ws, user } = await setup();
    const now = new Date();

    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });

    assert.equal(summary!.ran, true);
    assert.equal(summary!.reason, "completed");
    assert.equal(summary!.dispatched, 2);
    assert.equal(summary!.outcomes.length, PRIMARY_WORKDAY_MODES.length);
    assert.deepEqual(
      summary!.outcomes.map((outcome) => outcome.status),
      ["dispatched", "dispatched", "cap_reached"]
    );
    assert.deepEqual(
      summary!.outcomes.slice(0, 2).map((outcome) => outcome.mode),
      [...PRIMARY_WORKDAY_MODES].slice(0, 2)
    );
    assert.ok(summary!.traceId);

    const jobs = getJobsDb()
      .prepare("SELECT id, type, status, trace_id, payload_json, idempotency_key FROM jobs ORDER BY created_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.map((job) => job.type), ["lookbook.render", "lookbook.render"]);
    assert.equal(jobs.every((job) => job.trace_id === summary!.traceId), true);
    const payloads = jobs.map((job) => JSON.parse(String(job.payload_json)) as Record<string, unknown>);
    assert.deepEqual(
      payloads.map((payload) => payload.dayMode),
      summary!.outcomes.slice(0, 2).map((outcome) => outcome.mode)
    );
    assert.deepEqual(
      payloads.map((payload) => payload.signatureHash).sort(),
      summary!.outcomes.slice(0, 2).map((outcome) => outcome.signatureHash).sort()
    );
    assert.equal(new Set(payloads.map((payload) => payload.signatureHash)).size, 2);

    const schedulerLogs = listSchedulerLogs(ws).filter(
      (entry) => entry.category === "scheduler.nightly_render"
    );
    assert.ok(schedulerLogs.some((entry) => entry.event === "nightly.run.started"));
    assert.ok(schedulerLogs.some((entry) => entry.event === "nightly.render.dispatched"));
    assert.ok(schedulerLogs.some((entry) => entry.event === "nightly.run.completed"));
    assert.equal(schedulerLogs.every((entry) => entry.traceId === summary!.traceId), true);

    const persisted = readNightlySchedulerState(user.id);
    assert.equal(persisted?.lastTraceId, summary!.traceId);
    assert.equal(persisted?.lastDispatched, 2);
    assert.equal(persisted?.lastOutcome, "completed");

    await runWithTenant(user, async () => {
      const second = await runNightlyPreRenderForCurrentTenant({ now });
      assert.equal(second.ran, false);
      assert.equal(second.reason, "already_ran");
      const status = getNightlySchedulerStatus();
      assert.equal(status.enabled, true);
      assert.equal(status.lastTraceId, summary!.traceId);
      assert.equal(status.todayLiveRendersCount, 0);
      assert.equal(status.policyAllowed, true);
    });
    assert.equal(
      (getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number }).cnt,
      2
    );
  });

  it("returns disabled/policy_blocked/live_generation_disabled without dispatching", async () => {
    const { ws, user } = await setup({
      globalPatch: { policies: { allowNightlyPreRender: false, allowUserByok: false } },
    });
    const now = new Date();
    await runWithTenant(user, async () => {
      let result = await runNightlyPreRenderForCurrentTenant({ now });
      assert.equal(result.ran, false);
      assert.equal(result.reason, "policy_blocked");

      saveConfig({ features: { ...loadConfig().features, liveLookbookGeneration: false } });
      result = await runNightlyPreRenderForCurrentTenant({ now });
      assert.equal(result.reason, "live_generation_disabled");

      saveConfig({ features: { ...loadConfig().features, liveLookbookGeneration: true, nightlyPreRender: false } });
      result = await runNightlyPreRenderForCurrentTenant({ now });
      assert.equal(result.reason, "disabled");
    });
    assert.equal(
      (getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number }).cnt,
      0
    );
    assert.equal(readNightlySchedulerState(user.id), null);
    assert.equal(fs.existsSync(path.join(ws.dataDir, "users", user.slug, "scheduler_state.json")), false);
  });

  it("measures the nightly preflight budget in shared credits, not completed lookbook rows", async () => {
    const { user } = await setup();
    const reserved = tryReserveRenderCredit(user.id, "shared", 10);
    assert.equal(reserved.reserved, true);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 1);
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
      assert.equal(getNightlySchedulerStatus().todayLiveRendersCount, 0);
    });

    assert.equal(summary!.usedBefore, 1);
    assert.equal(summary!.effectiveCap, 2);
    assert.equal(summary!.dispatched, 1);
    assert.deepEqual(
      summary!.outcomes.map((outcome) => outcome.status),
      ["dispatched", "cap_reached", "cap_reached"]
    );
    assert.equal(
      (getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number }).cnt,
      1
    );
  });

  it("packs three primary-mode picks into one cross-mode nightly flush for one credit", async () => {
    const { ws, user } = await setup({
      profileRef: true,
      workerHealthy: true,
      dailyAutoRenderCap: 1,
    });
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });

    assert.equal(summary!.ran, true);
    assert.equal(summary!.reason, "completed");
    assert.equal(summary!.dispatched, 1);
    assert.equal(summary!.usedBefore, 0);
    assert.equal(summary!.effectiveCap, 1);
    assert.deepEqual(
      summary!.outcomes.map((outcome) => outcome.mode),
      [...PRIMARY_WORKDAY_MODES]
    );
    assert.equal(summary!.outcomes.every((outcome) => outcome.status === "dispatched"), true);
    assert.equal(summary!.outcomes.every((outcome) => outcome.packed === true), true);
    assert.equal(
      new Set(summary!.outcomes.map((outcome) => outcome.jobId)).size,
      1,
      "all three mode outcomes share one flush job"
    );
    assert.equal(new Set(summary!.outcomes.map((outcome) => outcome.signatureHash)).size, 3);
    assert.deepEqual(summary!.outcomes[0]!.packSummary, {
      mode: "packed",
      tripletCount: 1,
      singleCount: 0,
      estimatedCredits: 1,
      totalLooks: 3,
    });
    assert.equal(
      summary!.outcomes.every((outcome) => outcome.packSummary?.estimatedCredits === 1),
      true
    );

    const jobRows = getJobsDb()
      .prepare("SELECT * FROM jobs ORDER BY created_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    assert.equal(jobRows.length, 1);
    const job = jobRows[0];
    assert.equal(job.type, "bake_queue.flush");
    assert.equal(job.pool, "imgen_gateway");
    assert.equal(job.priority, 50);
    assert.equal(job.max_attempts, 1);
    assert.equal(job.status, "queued");
    assert.equal(job.idempotency_key, `bake:flush:nightly:${summary!.localDate}`);
    assert.equal(job.trace_id, summary!.traceId);
    assert.equal(job.id, summary!.outcomes[0]!.jobId);
    assert.equal(
      (getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE type = 'lookbook.render'").get() as {
        cnt: number;
      }).cnt,
      0
    );

    const payload = JSON.parse(String(job.payload_json)) as {
      signatureHashes: string[];
      packMode: string;
      useProfileRef: boolean;
    };
    assert.deepEqual(
      [...payload.signatureHashes].sort(),
      summary!.outcomes.map((outcome) => outcome.signatureHash!).sort()
    );
    assert.equal(payload.packMode, "auto");
    assert.equal(payload.useProfileRef, true);

    const checkpoint = JSON.parse(String(job.checkpoint_json)) as {
      remainingTriplets: Array<{ panels: Array<{ dayMode: string; signatureHash: string }> }>;
      remainingHashes: string[];
      rendered: unknown[];
      failed: unknown[];
      requestedTotal: number;
      useProfileRef: boolean;
      packSummary: { mode: string; tripletCount: number; singleCount: number; estimatedCredits: number };
    };
    assert.equal(checkpoint.remainingTriplets.length, 1);
    assert.equal(checkpoint.remainingTriplets[0]!.panels.length, 3);
    assert.deepEqual(
      checkpoint.remainingTriplets[0]!.panels.map((panel) => panel.dayMode).sort(),
      [...PRIMARY_WORKDAY_MODES].sort(),
      "the day-mode buckets each have one pick and the leftovers still form a cross-mode trio"
    );
    assert.deepEqual(checkpoint.remainingHashes, []);
    assert.deepEqual(checkpoint.rendered, []);
    assert.deepEqual(checkpoint.failed, []);
    assert.equal(checkpoint.requestedTotal, 3);
    assert.equal(checkpoint.useProfileRef, true);
    assert.equal(checkpoint.packSummary.mode, "packed");
    assert.equal(checkpoint.packSummary.tripletCount, 1);
    assert.equal(checkpoint.packSummary.singleCount, 0);
    assert.equal(checkpoint.packSummary.estimatedCredits, 1);

    await runWithTenant(user, () => {
      const queue = getBakeQueue();
      assert.equal(queue.length, 3);
      assert.deepEqual(
        queue.map((item) => item.signatureHash).sort(),
        summary!.outcomes.map((outcome) => outcome.signatureHash!).sort()
      );
      assert.equal(getTodayRenderUsage(user.id).sharedCount, 0, "preflight does not pre-charge TCC");
    });

    const schedulerLogs = listSchedulerLogs(ws).filter(
      (entry) => entry.category === "scheduler.nightly_render"
    );
    assert.ok(schedulerLogs.some((entry) => entry.event === "nightly.pack.planned"));
    assert.ok(schedulerLogs.some((entry) => entry.event === "nightly.pack.queued"));
    assert.equal(schedulerLogs.every((entry) => entry.traceId === summary!.traceId), true);

    const persisted = readNightlySchedulerState(user.id);
    assert.equal(persisted?.lastDispatched, 1);
    assert.equal(persisted?.lastOutcome, "completed");
    assert.equal(
      persisted?.lastOutcomes.every(
        (outcome) => outcome.packed === true && outcome.jobId === summary!.outcomes[0]!.jobId
      ),
      true
    );
  });

  it("does not claim or stage when shared credits already reach the nightly cap", async () => {
    const { user } = await setup();
    assert.equal(tryReserveRenderCredit(user.id, "shared", 10).reserved, true);
    assert.equal(tryReserveRenderCredit(user.id, "shared", 10).reserved, true);
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });

    assert.equal(summary!.ran, false);
    assert.equal(summary!.reason, "cap_reached");
    assert.equal(summary!.usedBefore, 2);
    assert.equal(summary!.effectiveCap, 2);
    assert.deepEqual(summary!.outcomes, []);
    assert.equal((getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number }).cnt, 0);
    assert.equal(readNightlySchedulerState(user.id), null);
    await runWithTenant(user, () => assert.equal(getBakeQueue().length, 0));
  });

  it("skips the nightly run when the user already has an active bake_queue.flush", async () => {
    const { ws, user } = await setup({
      profileRef: true,
      workerHealthy: true,
      dailyAutoRenderCap: 3,
    });
    const activeFlush = enqueueJob({
      user,
      type: "bake_queue.flush",
      pool: "imgen_gateway",
      stage: "flush",
      priority: 50,
      maxAttempts: 1,
      idempotencyKey: "bake:flush",
      payload: { signatureHashes: [] },
      checkpoint: {
        remainingTriplets: [],
        remainingHashes: [],
        rendered: [],
        failed: [],
        requestedTotal: 0,
        useProfileRef: true,
      },
      traceId: "tr_user_flush",
    }).job;
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });

    assert.equal(summary!.ran, true);
    assert.equal(summary!.reason, "completed");
    assert.equal(summary!.dispatched, 0);
    assert.equal(
      summary!.outcomes.every(
        (outcome) => outcome.status === "skipped" && outcome.reason === "flush_in_progress"
      ),
      true
    );
    const jobRows = getJobsDb().prepare("SELECT id, type, trace_id, status FROM jobs").all() as Array<
      Record<string, unknown>
    >;
    assert.equal(jobRows.length, 1);
    assert.equal(jobRows[0]!.id, activeFlush.id);
    assert.equal(jobRows[0]!.type, "bake_queue.flush");
    assert.equal(jobRows[0]!.trace_id, "tr_user_flush");
    await runWithTenant(user, () => assert.equal(getBakeQueue().length, 0));
    const schedulerLogs = listSchedulerLogs(ws).filter(
      (entry) => entry.category === "scheduler.nightly_render"
    );
    assert.ok(
      schedulerLogs.some(
        (entry) =>
          entry.event === "nightly.pack.skipped" &&
          (entry.meta as Record<string, unknown>)?.reason === "flush_in_progress" &&
          entry.traceId === summary!.traceId
      )
    );
  });

  it("falls back to singles when packing eligibility rejects an unhealthy worker", async () => {
    const { ws, user } = await setup({
      profileRef: true,
      workerHealthy: false,
      dailyAutoRenderCap: 3,
    });
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });

    assert.equal(summary!.dispatched, 3);
    assert.equal(
      summary!.outcomes.every(
        (outcome) => outcome.status === "dispatched" && outcome.reason === "worker_unhealthy"
      ),
      true
    );
    assert.equal(summary!.outcomes.every((outcome) => outcome.packed === undefined), true);
    const jobs = getJobsDb()
      .prepare("SELECT type, idempotency_key FROM jobs ORDER BY created_at_ms ASC")
      .all() as Array<Record<string, unknown>>;
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map((job) => job.type), ["lookbook.render", "lookbook.render", "lookbook.render"]);
    await runWithTenant(user, () => assert.equal(getBakeQueue().length, 0));
    const logs = listSchedulerLogs(ws).filter(
      (entry) => entry.category === "scheduler.nightly_render"
    );
    assert.ok(
      logs.some(
        (entry) =>
          entry.event === "nightly.pack.fallback" &&
          (entry.meta as Record<string, unknown>)?.reason === "worker_unhealthy"
      )
    );
  });

  it("falls back to singles when the configured model cannot pack triptychs", async () => {
    const { user } = await setup({
      profileRef: true,
      workerHealthy: true,
      dailyAutoRenderCap: 3,
    });
    const globalCfg = loadGlobalConfig();
    saveGlobalConfig({
      ...globalCfg,
      integrations: {
        ...globalCfg.integrations,
        imageGen: { ...globalCfg.integrations.imageGen, model: "gemini-2.5-flash-image" },
      },
    });
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });
    assert.equal(summary!.dispatched, 3);
    assert.equal(
      summary!.outcomes.every((outcome) => outcome.reason === "model_no_2k"),
      true
    );
    const jobs = getJobsDb().prepare("SELECT type FROM jobs").all() as Array<{ type: string }>;
    assert.equal(jobs.length, 3);
    assert.equal(jobs.every((job) => job.type === "lookbook.render"), true);
    await runWithTenant(user, () => assert.equal(getBakeQueue().length, 0));
  });

  it("uses single fallback when fewer than three distinct primary-mode candidates exist", async () => {
    await setup();
    const minimal = createUser({
      slug: "minimal",
      displayName: "Minimal",
      password: "MinimalPassword!2026",
      role: "member",
      dailyRenderQuota: 10,
    });
    runWithTenant(minimal, () => {
      const ids = new Set(["m_shirt_white", "m_trousers_grey", "m_shoe_derby"]);
      insertGarmentsBatch(makeMenswearWardrobe().filter((garment) => ids.has(garment.id)));
      saveConfig(nightlyConfig(undefined, 3));
    });
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(minimal, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });
    assert.equal(summary!.dispatched, 1);
    assert.deepEqual(
      summary!.outcomes.map((outcome) => outcome.status),
      ["dispatched", "no_candidate", "no_candidate"]
    );
    assert.equal(summary!.outcomes[0]!.reason, "fewer_than_3_candidates");
    const jobs = getJobsDb().prepare("SELECT type FROM jobs").all() as Array<{ type: string }>;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.type, "lookbook.render");
    await runWithTenant(minimal, () => assert.equal(getBakeQueue().length, 0));
  });

  it("cleans only newly staged queue rows on enqueue failure and never dispatches fallback singles", async () => {
    const { ws, user } = await setup({
      profileRef: true,
      workerHealthy: true,
      dailyAutoRenderCap: 3,
    });
    const wardrobe = makeMenswearWardrobe();
    const baseTop = wardrobe.find((garment) => garment.id === "m_shirt_white")!;
    const trousers = wardrobe.find((garment) => garment.id === "m_trousers_grey")!;
    const footwear = wardrobe.find((garment) => garment.id === "m_shoe_derby")!;
    let existingHash: string;
    await runWithTenant(user, async () => {
      existingHash = (await queueOutfitForBake({ baseTop, trousers, footwear }, "casual_weekend")).item
        .signatureHash;
    });
    const globalCfg = loadGlobalConfig();
    saveGlobalConfig({
      ...globalCfg,
      queue: { ...globalCfg.queue, maxActivePerTenant: 1 },
    });
    const dummy = enqueueJob({
      user,
      type: "lookbook.render",
      pool: "imgen_gateway",
      idempotencyKey: "test:active-dummy",
      payload: {},
    }).job;

    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
      assert.deepEqual(
        getBakeQueue().map((item) => item.signatureHash),
        [existingHash!],
        "the pre-existing row must survive cleanup"
      );
    });

    assert.equal(summary!.dispatched, 0);
    assert.equal(summary!.outcomes.every((outcome) => outcome.status === "failed"), true);
    assert.equal(
      summary!.outcomes.some((outcome) => outcome.reason?.includes("Active job limit reached")),
      true
    );
    const jobs = getJobsDb().prepare("SELECT id, type FROM jobs").all() as Array<Record<string, unknown>>;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.id, dummy.id);
    assert.equal(jobs[0]!.type, "lookbook.render");
    const logs = listSchedulerLogs(ws).filter(
      (entry) => entry.category === "scheduler.nightly_render"
    );
    assert.ok(logs.some((entry) => entry.event === "nightly.pack.failed"));
  });

  it("routes nightly dispatch through the Antigravity bridge when directImgenMode selects it", async () => {
    const { user } = await setup({
      globalPatch: { integrations: { directImgenMode: "antigravity_direct" } },
    });
    await runWithTenant(user, () => {
      const cur = loadConfig();
      saveConfig({ integrations: { ...cur.integrations, dailyAutoRenderCap: 1 } });
    });
    const now = new Date();
    let summary: Awaited<ReturnType<typeof runNightlyPreRenderForCurrentTenant>>;
    await runWithTenant(user, async () => {
      summary = await runNightlyPreRenderForCurrentTenant({ now });
    });
    assert.equal(summary!.dispatched, 1);
    assert.equal(summary!.outcomes[0]?.engine, "antigravity_direct");
    assert.ok(summary!.outcomes[0]?.jobId);
    const jobs = getJobsDb()
      .prepare("SELECT id, type, trace_id FROM jobs")
      .all() as Array<Record<string, unknown>>;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].type, "antigravity.bake");
    assert.equal(jobs[0].id, summary!.outcomes[0]!.jobId);
    assert.equal(jobs[0].trace_id, summary!.traceId);
    await runWithTenant(user, () => assert.equal(getBakeQueue().length, 0));
  });

  it("guards concurrent runs and is a no-op for inactive/automatically disabled tenants", async () => {
    const { user } = await setup();
    const now = new Date();
    const results = await Promise.all([
      runWithTenant(user, () => runNightlyPreRenderForCurrentTenant({ now })),
      runWithTenant(user, () => runNightlyPreRenderForCurrentTenant({ now })),
    ]);
    assert.equal(results.filter((result) => result.ran).length, 1);
    assert.ok(results.some((result) => result.reason === "in_flight"));
    assert.equal(
      (getJobsDb().prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number }).cnt,
      2
    );

    const due = await runDueNightlyPreRenders(now);
    assert.ok(Array.isArray(due));
    assert.equal(due.some((entry) => entry.ran), false, "same-day persisted claim blocks the tick");
  });

  it("does not arm a timer while the job worker is disabled", () => {
    const prev = process.env.HEIMDALL_DISABLE_JOB_WORKER;
    process.env.HEIMDALL_DISABLE_JOB_WORKER = "1";
    try {
      shutdownNightlyScheduler();
      ensureNightlySchedulerStarted();
      assert.equal((globalThis as Record<string, unknown>).__heimdallNightlySchedulerState, undefined);
    } finally {
      if (prev === undefined) delete process.env.HEIMDALL_DISABLE_JOB_WORKER;
      else process.env.HEIMDALL_DISABLE_JOB_WORKER = prev;
    }
  });
});

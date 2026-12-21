#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { compileTs } from "./lib/compile-ts.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeoutMs = 6000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function makeFakeGarment(id, category, subcategory, color = "navy") {
  return {
    id,
    name: `Test ${id}`,
    brand: "Test",
    category,
    subcategory,
    primaryColor: color,
    colorFamily: color === "white" ? "white" : color === "black" ? "black" : "navy",
    dominantHex: "#1d2a44",
    oklch: { L: 0.25, C: 0.04, H: 255 },
    undertone: "cool",
    value: "dark",
    swatches: [],
    pattern: "solid",
    fabric: "cotton",
    fitSilhouette: "regular_tailored",
    sleeveType: "long",
    collarType: "classic",
    careLevel: "machine_wash",
    careTrack: "machine_colours",
    formality: 3,
    warmth: 2,
    rainSafe: true,
    suede: false,
    officeFriendly: true,
    status: "owned",
    laundryState: "clean_ready",
    wearsSinceWash: 0,
    maxWearsOverride: null,
    totalWears: 0,
    costEur: 100,
    lastWornAt: null,
    stateChangedAt: null,
    readyAt: null,
    cardImage: `/api/media/garments/cards/${id}.webp`,
    cutoutImage: `/api/media/garments/cutouts/${id}.webp`,
    segmented: true,
    notes: "",
    twinGroup: null,
    suitGroup: null,
  };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-jobq-"));
  const compileOut = path.join(tmpRoot, "dist");
  const fakeDataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(compileOut, { recursive: true });
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRoot, "node_modules"), "dir");

  const origDataDir = process.env.HEIMDALL_DATA_DIR;
  const origDisableWorker = process.env.HEIMDALL_DISABLE_JOB_WORKER;

  let qMod = null;
  let handlersMod = null;
  let authMod = null;
  let dbMod = null;

  try {
    const compileRoot = compileTs(compileOut, [
      path.join(REPO_ROOT, "src/lib/jobs/queue/index.ts"),
      path.join(REPO_ROOT, "src/lib/jobs/handlers/index.ts"),
      path.join(REPO_ROOT, "src/lib/jobs/bootstrap.ts"),
      path.join(REPO_ROOT, "src/lib/core/auth/index.ts"),
      path.join(REPO_ROOT, "src/lib/core/config.ts"),
      path.join(REPO_ROOT, "src/lib/db/index.ts"),
      path.join(REPO_ROOT, "src/lib/lookbook/bake-queue.ts"),
      path.join(REPO_ROOT, "src/lib/observability/logger.ts"),
      path.join(REPO_ROOT, "src/lib/core/tenant-context.ts"),
      path.join(REPO_ROOT, "src/lib/core/media-store.ts"),
    ]);

    process.env.HEIMDALL_DATA_DIR = fakeDataDir;
    const req = createRequire(import.meta.url);
    const libDir = path.join(compileRoot, "lib");

    const cfgMod = req(path.join(libDir, "core/config.js"));
    const loggerMod = req(path.join(libDir, "observability/logger.js"));
    const tenantMod = req(path.join(libDir, "core/tenant-context.js"));
    authMod = req(path.join(libDir, "core/auth/index.js"));
    dbMod = req(path.join(libDir, "db/index.js"));
    const bakeMod = req(path.join(libDir, "lookbook/bake-queue.js"));
    qMod = req(path.join(libDir, "jobs/queue/index.js"));
    handlersMod = req(path.join(libDir, "jobs/handlers/index.js"));
    const bootstrapMod = req(path.join(libDir, "jobs/bootstrap.js"));

    cfgMod.saveGlobalConfig({
      mediaStore: { ...cfgMod.DEFAULT_GLOBAL_CONFIG.mediaStore, driver: "local" },
      logging: { ...cfgMod.DEFAULT_GLOBAL_CONFIG.logging, logStdout: false },
    });

    const alice = authMod.createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AliceTestPassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    const bob = authMod.createUser({
      slug: "bob",
      displayName: "Bob",
      password: "BobTestPassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    const suspendedRaw = authMod.createUser({
      slug: "suspended",
      displayName: "Suspended",
      password: "SuspendedPassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    const suspended = authMod.updateUserAdminFields(suspendedRaw.id, { status: "disabled" });
    assert.equal(suspended.status, "disabled");

    const todayUtc = new Date().toISOString().slice(0, 10);

    // -----------------------------------------------------------------------
    // 1. Schema, WAL, synchronous=NORMAL, and 5 indexes
    // -----------------------------------------------------------------------
    process.env.HEIMDALL_DISABLE_JOB_WORKER = "1";
    const jobsDb = qMod.getJobsDb();
    assert.equal(
      jobsDb.prepare("PRAGMA journal_mode;").get().journal_mode.toLowerCase(),
      "wal",
      "jobs.db must use WAL journal_mode"
    );
    assert.equal(
      Number(jobsDb.prepare("PRAGMA synchronous;").get().synchronous),
      1,
      "jobs.db must use synchronous=NORMAL (1)"
    );
    const indexes = jobsDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'")
      .all()
      .map((r) => r.name);
    for (const idxName of [
      "idx_jobs_claim",
      "idx_jobs_tenant_recent",
      "idx_jobs_lease",
      "idx_jobs_external_poll",
      "idx_jobs_active_idem",
      "idx_jobs_refund_pending",
    ]) {
      assert.ok(indexes.includes(idxName), `Missing index ${idxName}`);
    }
    console.log("[PASS] 1. jobs.db schema, WAL, synchronous=NORMAL, and 5 indexes");

    // -----------------------------------------------------------------------
    // 2. traceId sanitization ([H-03])
    // -----------------------------------------------------------------------
    const validTid = "tr_abc123_valid-Trace_9";
    assert.equal(loggerMod.sanitizeTraceId(validTid), validTid);
    const hugeBad = "bad header with spaces\n" + "x".repeat(500);
    const sanitized = loggerMod.sanitizeTraceId(hugeBad);
    assert.match(sanitized, loggerMod.TRACE_ID_RE);
    assert.notEqual(sanitized, hugeBad);
    const { job: traceJob } = qMod.enqueueJob({
      user: alice,
      type: "test.trace",
      pool: "io_local",
      traceId: hugeBad,
    });
    assert.match(traceJob.traceId, loggerMod.TRACE_ID_RE);
    qMod.cancelJob(traceJob.id);
    console.log("[PASS] 2. traceId validation/clamping ([H-03])");

    // -----------------------------------------------------------------------
    // 3. Atomic claim (no double-claim on cv_sidecar)
    // -----------------------------------------------------------------------
    const { job: atomicJob } = qMod.enqueueJob({
      user: alice,
      type: "test.atomic",
      pool: "cv_sidecar",
      priority: 80,
    });
    const claim1 = qMod.claimNextJobForPool("cv_sidecar");
    const claim2 = qMod.claimNextJobForPool("cv_sidecar");
    assert.equal(claim1?.id, atomicJob.id);
    assert.equal(claim1?.status, "running");
    assert.equal(claim1?.attempts, 1);
    assert.equal(claim2, null, "Second claim must return null when cv_sidecar maxGlobal=1");
    jobsDb.prepare("DELETE FROM jobs WHERE id = ?").run(atomicJob.id);
    console.log("[PASS] 3. Atomic claim without double-claim");

    // -----------------------------------------------------------------------
    // 4. Priority ordering (100 preempts 50) & 5. Cross-tenant fairness
    // -----------------------------------------------------------------------
    const { job: lowPrio } = qMod.enqueueJob({
      user: alice,
      type: "test.prio",
      pool: "io_local",
      priority: 50,
    });
    const { job: highPrio } = qMod.enqueueJob({
      user: bob,
      type: "test.prio",
      pool: "io_local",
      priority: 100,
    });
    const claimedFirst = qMod.claimNextJobForPool("io_local");
    assert.equal(claimedFirst?.id, highPrio.id, "Priority 100 must preempt priority 50");
    const claimedSecond = qMod.claimNextJobForPool("io_local");
    assert.equal(claimedSecond?.id, lowPrio.id);
    jobsDb.prepare("DELETE FROM jobs WHERE id IN (?, ?)").run(lowPrio.id, highPrio.id);

    // Cross-tenant fairness: Alice ran most recently in imgen_gateway; Bob has newer created_at_ms
    const { job: aSeed } = qMod.enqueueJob({
      user: alice,
      type: "test.fair",
      pool: "imgen_gateway",
      priority: 50,
    });
    const cSeed = qMod.claimNextJobForPool("imgen_gateway");
    assert.equal(cSeed?.id, aSeed.id);
    jobsDb.prepare("UPDATE jobs SET status = 'completed', finished_at_ms = ? WHERE id = ?").run(
      Date.now(),
      aSeed.id
    );

    const { job: aliceWait } = qMod.enqueueJob({
      user: alice,
      type: "test.fair",
      pool: "imgen_gateway",
      priority: 50,
    });
    await sleep(5);
    const { job: bobNewer } = qMod.enqueueJob({
      user: bob,
      type: "test.fair",
      pool: "imgen_gateway",
      priority: 50,
    });
    assert.ok(bobNewer.createdAtMs > aliceWait.createdAtMs);
    const fairFirst = qMod.claimNextJobForPool("imgen_gateway");
    assert.equal(
      fairFirst?.id,
      bobNewer.id,
      "Least-recently-started tenant (Bob) must win equal-priority tie despite newer created_at_ms"
    );
    const fairSecond = qMod.claimNextJobForPool("imgen_gateway");
    assert.equal(fairSecond?.id, aliceWait.id);
    jobsDb
      .prepare("DELETE FROM jobs WHERE id IN (?, ?, ?)")
      .run(aSeed.id, aliceWait.id, bobNewer.id);
    console.log("[PASS] 4 & 5. Priority preemption & least-recently-started tenant fairness");

    // -----------------------------------------------------------------------
    // Boot scheduler for live async tests
    // -----------------------------------------------------------------------
    delete process.env.HEIMDALL_DISABLE_JOB_WORKER;
    bootstrapMod.ensureJobSystemReady();

    // -----------------------------------------------------------------------
    // 6. Idempotency deduplication while active + reuse after completion
    // -----------------------------------------------------------------------
    qMod.registerJobHandler("test.idem", async () => {
      await sleep(40);
      return { outcome: "completed", result: { done: true } };
    });
    const firstIdem = qMod.enqueueJob({
      user: alice,
      type: "test.idem",
      pool: "io_local",
      idempotencyKey: "render:abc123",
    });
    assert.equal(firstIdem.deduplicated, false);
    const secondIdem = qMod.enqueueJob({
      user: alice,
      type: "test.idem",
      pool: "io_local",
      idempotencyKey: "render:abc123",
    });
    assert.equal(secondIdem.deduplicated, true);
    assert.equal(secondIdem.job.id, firstIdem.job.id);
    const doneIdem = await qMod.waitForJob(firstIdem.job.id);
    assert.equal(doneIdem.status, "completed");

    const thirdIdem = qMod.enqueueJob({
      user: alice,
      type: "test.idem",
      pool: "io_local",
      idempotencyKey: "render:abc123",
    });
    assert.equal(thirdIdem.deduplicated, false);
    assert.notEqual(thirdIdem.job.id, firstIdem.job.id);
    await qMod.waitForJob(thirdIdem.job.id);
    console.log("[PASS] 6. Idempotency key deduplication while active & reuse after completion");

    // -----------------------------------------------------------------------
    // 7. Pool global (2) & per-tenant (1) concurrency caps on imgen_gateway
    // -----------------------------------------------------------------------
    let activeGlobalImgen = 0;
    let maxObservedGlobalImgen = 0;
    const activeByTenantImgen = new Map();
    const maxObservedTenantImgen = new Map();
    let releaseBarrier = null;
    const barrierPromise = new Promise((resolve) => {
      releaseBarrier = resolve;
    });
    let twoStartedResolve = null;
    const twoStarted = new Promise((resolve) => {
      twoStartedResolve = resolve;
    });

    qMod.registerJobHandler("test.caps", async (ctx) => {
      activeGlobalImgen += 1;
      maxObservedGlobalImgen = Math.max(maxObservedGlobalImgen, activeGlobalImgen);
      const tCur = (activeByTenantImgen.get(ctx.user.slug) || 0) + 1;
      activeByTenantImgen.set(ctx.user.slug, tCur);
      maxObservedTenantImgen.set(
        ctx.user.slug,
        Math.max(maxObservedTenantImgen.get(ctx.user.slug) || 0, tCur)
      );
      if (activeGlobalImgen === 2) {
        twoStartedResolve?.();
      }
      await barrierPromise;
      activeGlobalImgen -= 1;
      activeByTenantImgen.set(ctx.user.slug, (activeByTenantImgen.get(ctx.user.slug) || 1) - 1);
      return { outcome: "completed" };
    });

    const capJobs = [
      qMod.enqueueJob({ user: alice, type: "test.caps", pool: "imgen_gateway" }).job,
      qMod.enqueueJob({ user: alice, type: "test.caps", pool: "imgen_gateway" }).job,
      qMod.enqueueJob({ user: bob, type: "test.caps", pool: "imgen_gateway" }).job,
      qMod.enqueueJob({ user: bob, type: "test.caps", pool: "imgen_gateway" }).job,
    ];
    await Promise.race([twoStarted, sleep(2000)]);
    await sleep(60);
    assert.equal(maxObservedGlobalImgen, 2, "imgen_gateway maxGlobal=2 must run 2 concurrently");
    assert.equal(maxObservedTenantImgen.get("alice"), 1, "Alice maxPerTenant=1 must be enforced");
    assert.equal(maxObservedTenantImgen.get("bob"), 1, "Bob maxPerTenant=1 must be enforced");
    releaseBarrier();
    await Promise.all(capJobs.map((j) => qMod.waitForJob(j.id)));
    console.log("[PASS] 7. Pool global & per-tenant concurrency caps");

    // -----------------------------------------------------------------------
    // 8. Multi-stage requeue across pools with attempts reset to 0
    // -----------------------------------------------------------------------
    const stageHistory = [];
    qMod.registerJobHandler("test.multistage", async (ctx) => {
      stageHistory.push({
        stage: ctx.job.stage,
        pool: ctx.job.pool,
        attempts: ctx.job.attempts,
        tenant: ctx.user.slug,
      });
      if (ctx.job.stage === "compose") {
        if (ctx.job.attempts === 1) {
          // Force a retry in compose so attempts rises to 2 before advancing
          throw new qMod.RetryableJobError("retry compose once", { delayMs: 15 });
        }
        return {
          outcome: "requeue",
          stage: "generate",
          pool: "imgen_gateway",
          priority: 90,
          maxAttempts: 2,
          checkpoint: { composed: true },
        };
      }
      return {
        outcome: "completed",
        result: { finalStage: ctx.job.stage, composed: Boolean(ctx.job.checkpoint.composed) },
      };
    });

    const multiDone = await qMod.enqueueAndWait({
      user: alice,
      type: "test.multistage",
      pool: "cv_sidecar",
      stage: "compose",
      maxAttempts: 2,
    });
    assert.equal(multiDone.status, "completed");
    assert.deepEqual(stageHistory, [
      { stage: "compose", pool: "cv_sidecar", attempts: 1, tenant: "alice" },
      { stage: "compose", pool: "cv_sidecar", attempts: 2, tenant: "alice" },
      { stage: "generate", pool: "imgen_gateway", attempts: 1, tenant: "alice" },
    ]);
    assert.deepEqual(multiDone.result, { finalStage: "generate", composed: true });
    console.log("[PASS] 8. Multi-stage requeue across pools with attempts reset");

    // -----------------------------------------------------------------------
    // 9. RetryableJobError exponential backoff + success + exhaustion refund
    // -----------------------------------------------------------------------
    qMod.registerJobHandler("test.retry_backoff", async () => {
      throw new qMod.RetryableJobError("default backoff");
    });
    const { job: backoffJob } = qMod.enqueueJob({
      user: alice,
      type: "test.retry_backoff",
      pool: "vlm_tagger",
      maxAttempts: 3,
    });
    const scheduled = await waitUntil(() => {
      const j = qMod.getJob(backoffJob.id);
      return j && j.status === "queued" && j.attempts === 1 ? j : null;
    });
    const delayDelta = scheduled.runAfterMs - scheduled.updatedAtMs;
    assert.ok(
      delayDelta >= 5000 && delayDelta <= 6100,
      `Expected ~5000ms + jitter backoff, got ${delayDelta}ms`
    );
    qMod.cancelJob(backoffJob.id);

    qMod.registerJobHandler("test.retry_fast", async (ctx) => {
      if (ctx.job.attempts < 3) {
        throw new qMod.RetryableJobError(`retry ${ctx.job.attempts}`, { delayMs: 15 });
      }
      return { outcome: "completed", result: { okOnAttempt: ctx.job.attempts } };
    });
    const fastDone = await qMod.enqueueAndWait({
      user: alice,
      type: "test.retry_fast",
      pool: "vlm_tagger",
      maxAttempts: 3,
    });
    assert.equal(fastDone.status, "completed");
    assert.equal(fastDone.attempts, 3);

    // Exhausted retry refunds today's reserved credit
    const resvExhaust = authMod.tryReserveRenderCredit(alice.id, "shared", alice.dailyRenderQuota);
    assert.equal(resvExhaust.reserved, true);
    assert.equal(authMod.getTodayRenderUsage(alice.id).sharedCount, 1);

    qMod.registerJobHandler("test.retry_exhaust", async () => {
      throw new qMod.RetryableJobError("always fails", { delayMs: 15 });
    });
    const exhaustDone = await qMod.enqueueAndWait({
      user: alice,
      type: "test.retry_exhaust",
      pool: "vlm_tagger",
      maxAttempts: 2,
      checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
    });
    assert.equal(exhaustDone.status, "failed");
    assert.equal(exhaustDone.attempts, 2);
    assert.equal(
      authMod.getTodayRenderUsage(alice.id).sharedCount,
      0,
      "Exhausted retry failure must refund today's credit"
    );
    console.log("[PASS] 9. RetryableJobError backoff, retry success, & exhaustion refund");

    // -----------------------------------------------------------------------
    // 10. PauseJobError + in-place resumeJob (no duplicate row)
    // -----------------------------------------------------------------------
    let pauseOnFirstRun = true;
    qMod.registerJobHandler("test.pause_resume", async (ctx) => {
      if (pauseOnFirstRun) {
        pauseOnFirstRun = false;
        throw new qMod.PauseJobError("Quota paused", {
          code: "QUOTA_PAUSED",
          checkpoint: { step: 1 },
        });
      }
      return { outcome: "completed", result: { resumedFromStep: ctx.job.checkpoint.step } };
    });

    const pausedJob = await qMod.enqueueAndWait({
      user: alice,
      type: "test.pause_resume",
      pool: "io_local",
      idempotencyKey: "pause:test",
    });
    assert.equal(pausedJob.status, "paused");
    assert.equal(pausedJob.errorCode, "QUOTA_PAUSED");

    const countBeforeResume = jobsDb
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE type = 'test.pause_resume'")
      .get().cnt;
    const resumed = qMod.resumeJob(pausedJob.id, { userSlug: alice.slug });
    assert.ok(resumed?.transitioned);
    assert.equal(resumed.job.id, pausedJob.id, "resumeJob must mutate existing row in place");
    assert.equal(resumed.job.attempts, 0);
    assert.equal(resumed.job.errorCode, null);
    assert.equal(resumed.job.errorMessage, null);
    const resumedDone = await qMod.waitForJob(pausedJob.id);
    assert.equal(resumedDone.status, "completed");
    assert.deepEqual(resumedDone.result, { resumedFromStep: 1 });
    const countAfterResume = jobsDb
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE type = 'test.pause_resume'")
      .get().cnt;
    assert.equal(countAfterResume, countBeforeResume, "In-place resume must not insert duplicate row");
    const idempResume = qMod.resumeJob(pausedJob.id, { userSlug: alice.slug });
    assert.equal(idempResume?.transitioned, false);
    console.log("[PASS] 10. PauseJobError + in-place resumeJob");

    // -----------------------------------------------------------------------
    // 11. cancelJob (queued & running cooperative cancel) + 12. wait timeout
    // -----------------------------------------------------------------------
    const resvQCancel = authMod.tryReserveRenderCredit(alice.id, "shared", alice.dailyRenderQuota);
    assert.equal(resvQCancel.reserved, true);
    const { job: queuedToCancel } = qMod.enqueueJob({
      user: alice,
      type: "test.never_runs",
      pool: "io_local",
      runAfterMs: Date.now() + 60_000,
      checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
    });
    const qCancelRes = qMod.cancelJob(queuedToCancel.id, { userSlug: alice.slug });
    assert.equal(qCancelRes?.cancelled, true);
    assert.equal(qCancelRes?.job.status, "cancelled");
    assert.equal(authMod.getTodayRenderUsage(alice.id).sharedCount, 0);

    // Running cooperative cancel before stage 2 requeue
    const resvRCancel = authMod.tryReserveRenderCredit(alice.id, "shared", alice.dailyRenderQuota);
    assert.equal(resvRCancel.reserved, true);
    let cancelMeInsideStage1 = null;
    let stage2Ran = false;
    qMod.registerJobHandler("test.cancel_running", async (ctx) => {
      if (ctx.job.stage === "stage1") {
        cancelMeInsideStage1 = ctx.job.id;
        await sleep(80);
        return { outcome: "requeue", stage: "stage2", pool: "imgen_gateway" };
      }
      stage2Ran = true;
      return { outcome: "completed" };
    });
    const { job: runningToCancel } = qMod.enqueueJob({
      user: alice,
      type: "test.cancel_running",
      pool: "io_local",
      stage: "stage1",
      checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
    });
    await waitUntil(() => cancelMeInsideStage1 === runningToCancel.id);
    const midCancel = qMod.cancelJob(runningToCancel.id, { userSlug: alice.slug });
    assert.equal(midCancel?.cancelRequested, true);
    const cancelledRunning = await qMod.waitForJob(runningToCancel.id);
    assert.equal(cancelledRunning.status, "cancelled");
    assert.equal(stage2Ran, false, "Cooperative cancel must abort before stage 2 requeue");
    assert.equal(authMod.getTodayRenderUsage(alice.id).sharedCount, 0);

    // JobWaitTimeoutError
    qMod.registerJobHandler("test.slow_timeout", async () => {
      await sleep(250);
      return { outcome: "completed" };
    });
    const { job: slowJob } = qMod.enqueueJob({
      user: alice,
      type: "test.slow_timeout",
      pool: "io_local",
    });
    await assert.rejects(
      () => qMod.waitForJob(slowJob.id, { timeoutMs: 100 }),
      qMod.JobWaitTimeoutError
    );
    await qMod.waitForJob(slowJob.id);
    console.log("[PASS] 11 & 12. Queued/running cancellation + credit refund + wait timeout");

    // -----------------------------------------------------------------------
    // 13. Disabled user fail-closed (USER_INACTIVE, handler never invoked)
    // -----------------------------------------------------------------------
    let disabledHandlerCalled = false;
    qMod.registerJobHandler("test.disabled_user", async () => {
      disabledHandlerCalled = true;
      return { outcome: "completed" };
    });
    const disabledDone = await qMod.enqueueAndWait({
      user: suspended,
      type: "test.disabled_user",
      pool: "io_local",
    });
    assert.equal(disabledDone.status, "cancelled");
    assert.equal(disabledDone.errorCode, "USER_INACTIVE");
    assert.equal(disabledHandlerCalled, false);
    console.log("[PASS] 13. Disabled tenant fails closed without running handler");

    // -----------------------------------------------------------------------
    // 14. Boot & lease crash recovery (SPOOL_MISSING, requeue, today vs stale credit, waiting_external)
    // -----------------------------------------------------------------------
    await qMod.shutdownJobScheduler(5000);
    const rawDb = qMod.getJobsDb();
    const nowMs = Date.now();

    // Seed an existing spool dir for crash-requeue case
    const validSpoolId = "job_boot_requeue_1";
    const validSpoolDir = qMod.getJobSpoolDir(validSpoolId);
    fs.mkdirSync(validSpoolDir, { recursive: true });
    const validSpoolFile = path.join(validSpoolDir, "t0_raw.bin");
    fs.writeFileSync(validSpoolFile, Buffer.from("ok"));
    const validSpoolRel = qMod.toSpoolRelPath(validSpoolFile);

    // Reserve 1 credit today for Alice (simulating SPOOL_MISSING + LEASE_EXPIRED today refunds)
    authMod.tryReserveRenderCredit(alice.id, "shared", alice.dailyRenderQuota);
    authMod.tryReserveRenderCredit(alice.id, "shared", alice.dailyRenderQuota);
    assert.equal(authMod.getTodayRenderUsage(alice.id).sharedCount, 2);

    const insCrash = rawDb.prepare(`
      INSERT INTO jobs (
        id, user_id, user_slug, type, pool, stage, priority, status,
        idempotency_key, payload_json, checkpoint_json, result_json,
        progress_done, progress_total, progress_label,
        attempts, max_attempts, run_after_ms,
        lease_owner, lease_expires_at_ms, external_ref, next_poll_at_ms,
        cancel_requested, error_code, error_message, trace_id,
        created_at_ms, updated_at_ms, started_at_ms, finished_at_ms
      ) VALUES (
        ?, ?, ?, ?, ?, ?, 80, ?,
        NULL, ?, ?, NULL,
        0, 1, '',
        ?, ?, ?,
        ?, ?, ?, ?,
        0, NULL, NULL, 'tr_boot_test',
        ?, ?, ?, NULL
      )
    `);

    // A) Missing spool -> SPOOL_MISSING + refund today credit (2 -> 1)
    insCrash.run(
      "job_boot_spool_missing",
      alice.id,
      alice.slug,
      "test.boot_noop",
      "cv_sidecar",
      "slice",
      "running",
      "{}",
      JSON.stringify({
        rawSpoolPath: "cache/jobs/job_boot_spool_missing/missing.bin",
        reservedCreditDate: todayUtc,
        creditSource: "shared",
      }),
      1,
      3,
      nowMs,
      "old_worker_dead",
      nowMs + 50_000,
      null,
      null,
      nowMs - 5000,
      nowMs - 5000,
      nowMs - 5000
    );

    // B) Existing spool with attempts < max_attempts -> requeued at saved stage
    insCrash.run(
      validSpoolId,
      alice.id,
      alice.slug,
      "test.boot_requeue",
      "cv_sidecar",
      "slice",
      "running",
      "{}",
      JSON.stringify({ rawSpoolPath: validSpoolRel }),
      1,
      2,
      nowMs,
      "old_worker_dead",
      nowMs + 50_000,
      null,
      null,
      nowMs - 5000,
      nowMs - 5000,
      nowMs - 5000
    );

    // C) Exhausted attempts + today credit -> LEASE_EXPIRED + refund (1 -> 0)
    insCrash.run(
      "job_boot_exhaust_today",
      alice.id,
      alice.slug,
      "test.boot_noop",
      "imgen_gateway",
      "generate",
      "running",
      "{}",
      JSON.stringify({ reservedCreditDate: todayUtc, creditSource: "shared" }),
      1,
      1,
      nowMs,
      "old_worker_dead",
      nowMs + 50_000,
      null,
      null,
      nowMs - 5000,
      nowMs - 5000,
      nowMs - 5000
    );

    // D) Exhausted attempts + STALE prior-day credit -> LEASE_EXPIRED + NO refund of today's counter!
    insCrash.run(
      "job_boot_exhaust_stale",
      bob.id,
      bob.slug,
      "test.boot_noop",
      "imgen_gateway",
      "generate",
      "running",
      "{}",
      JSON.stringify({ reservedCreditDate: "2020-01-01", creditSource: "shared" }),
      1,
      1,
      nowMs,
      "old_worker_dead",
      nowMs + 50_000,
      null,
      null,
      nowMs - 5000,
      nowMs - 5000,
      nowMs - 5000
    );

    // Seed Bob 1 credit today to ensure stale refund does NOT decrement Bob's today usage!
    authMod.tryReserveRenderCredit(bob.id, "shared", bob.dailyRenderQuota);
    assert.equal(authMod.getTodayRenderUsage(bob.id).sharedCount, 1);

    // E) waiting_external remains waiting_external on boot
    insCrash.run(
      "job_boot_waiting_ext",
      alice.id,
      alice.slug,
      "antigravity.bake",
      "antigravity_rpc",
      "poll",
      "waiting_external",
      "{}",
      "{}",
      0,
      1,
      nowMs,
      null,
      null,
      "conv_1234",
      nowMs + 5000,
      nowMs - 5000,
      nowMs - 5000,
      nowMs - 5000
    );

    let bootRequeueSeen = null;
    qMod.registerJobHandler("test.boot_requeue", async (ctx) => {
      bootRequeueSeen = { stage: ctx.job.stage, attempts: ctx.job.attempts };
      return { outcome: "completed" };
    });

    bootstrapMod.ensureJobSystemReady();
    const bootRequeueDone = await qMod.waitForJob(validSpoolId);
    assert.equal(bootRequeueDone.status, "completed");
    assert.deepEqual(bootRequeueSeen, { stage: "slice", attempts: 2 });

    const spoolMissingJob = qMod.getJob("job_boot_spool_missing");
    assert.equal(spoolMissingJob.status, "failed");
    assert.equal(spoolMissingJob.errorCode, "SPOOL_MISSING");

    const leaseTodayJob = qMod.getJob("job_boot_exhaust_today");
    assert.equal(leaseTodayJob.status, "failed");
    assert.equal(leaseTodayJob.errorCode, "LEASE_EXPIRED");

    const leaseStaleJob = qMod.getJob("job_boot_exhaust_stale");
    assert.equal(leaseStaleJob.status, "failed");
    assert.equal(leaseStaleJob.errorCode, "LEASE_EXPIRED");

    assert.equal(
      authMod.getTodayRenderUsage(alice.id).sharedCount,
      0,
      "Today credits for SPOOL_MISSING + LEASE_EXPIRED must refund back to 0"
    );
    assert.equal(
      authMod.getTodayRenderUsage(bob.id).sharedCount,
      1,
      "Stale reservedCreditDate (2020-01-01) must NEVER decrement today's Bob counter"
    );
    assert.equal(qMod.getJob("job_boot_waiting_ext").status, "waiting_external");
    rawDb.prepare("DELETE FROM jobs WHERE id = 'job_boot_waiting_ext'").run();
    console.log("[PASS] 14. Boot crash recovery (SPOOL_MISSING, requeue, today vs stale credit, waiting_external)");

    // -----------------------------------------------------------------------
    // 15. Backpressure 429, retention pruning, & cross-tenant isolation
    // -----------------------------------------------------------------------
    const importHoldIds = [];
    for (let i = 0; i < 3; i++) {
      const { job } = qMod.enqueueJob({
        user: alice,
        type: "enrichment.import",
        pool: "io_local",
        runAfterMs: Date.now() + 60_000,
      });
      importHoldIds.push(job.id);
    }
    assert.throws(
      () =>
        qMod.enqueueJob({
          user: alice,
          type: "enrichment.import",
          pool: "io_local",
          runAfterMs: Date.now() + 60_000,
        }),
      (err) => err instanceof qMod.JobQueueBackpressureError && err.status === 429
    );

    const holdIds = [...importHoldIds];
    for (let i = 3; i < 10; i++) {
      const { job } = qMod.enqueueJob({
        user: alice,
        type: "test.hold",
        pool: "io_local",
        runAfterMs: Date.now() + 60_000,
      });
      holdIds.push(job.id);
    }
    assert.throws(
      () =>
        qMod.enqueueJob({
          user: alice,
          type: "test.hold",
          pool: "io_local",
          runAfterMs: Date.now() + 60_000,
        }),
      (err) => err instanceof qMod.JobQueueBackpressureError && err.status === 429
    );

    // Cross-tenant isolation on listJobs / cancelJob / resumeJob
    const bobVisible = qMod.listJobs({ userSlug: bob.slug, limit: 50 });
    assert.ok(
      bobVisible.every((j) => j.userSlug === "bob"),
      "Tenant-scoped listJobs must never return Alice's jobs"
    );
    assert.equal(qMod.cancelJob(holdIds[0], { userSlug: bob.slug }), null);
    assert.equal(qMod.resumeJob(holdIds[0], { userSlug: bob.slug }), null);
    for (const hid of holdIds) {
      qMod.cancelJob(hid, { userSlug: alice.slug });
    }

    // Retention pruning: insert 25 terminal rows 10 days old -> keeps latest 20
    const oldMs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const insOld = qMod.getJobsDb().prepare(`
      INSERT INTO jobs (
        id, user_id, user_slug, type, pool, stage, priority, status,
        idempotency_key, payload_json, checkpoint_json, result_json,
        progress_done, progress_total, progress_label,
        attempts, max_attempts, run_after_ms,
        lease_owner, lease_expires_at_ms, external_ref, next_poll_at_ms,
        cancel_requested, error_code, error_message, trace_id,
        created_at_ms, updated_at_ms, started_at_ms, finished_at_ms
      ) VALUES (
        ?, ?, ?, 'test.retention', 'io_local', 'done', 50, 'completed',
        NULL, '{}', '{}', NULL,
        1, 1, 'done',
        1, 1, ?,
        NULL, NULL, NULL, NULL,
        0, NULL, NULL, 'tr_ret_test',
        ?, ?, ?, ?
      )
    `);
    for (let i = 0; i < 25; i++) {
      insOld.run(
        `job_ret_${String(i).padStart(2, "0")}`,
        alice.id,
        alice.slug,
        oldMs + i,
        oldMs + i,
        oldMs + i,
        oldMs + i,
        oldMs + i
      );
    }
    const pruneRes = qMod.pruneTerminalJobsAndSpools();
    assert.equal(pruneRes.prunedRows, 5, "Should prune 5 oldest beyond 20 per (user_slug, type)");
    const remainingRet = qMod
      .getJobsDb()
      .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE type = 'test.retention'")
      .get().cnt;
    assert.equal(remainingRet, 20);
    console.log("[PASS] 15. Backpressure 429, cross-tenant isolation, & retention pruning");

    // -----------------------------------------------------------------------
    // 16. Phase 2 bake_queue SQLite migration, revision invariance, & default handlers
    // -----------------------------------------------------------------------
    const aliceDir = cfgMod.getUserDataDir("alice");
    fs.mkdirSync(aliceDir, { recursive: true });
    fs.writeFileSync(
      path.join(aliceDir, "bake_queue.json"),
      JSON.stringify([
        {
          signatureHash: "goodhash1234",
          semanticKey: "top:navy:shirt",
          title: "Good Outfit",
          dayMode: "office_smart",
          garmentIds: ["g_shirt", "g_trouser", "g_shoe"],
          referencePaths: [],
          prompt: "Good prompt",
          queuedAt: new Date().toISOString(),
        },
        {
          signatureHash: "../evil",
          semanticKey: "bad",
          title: "Evil",
          dayMode: "office_smart",
          garmentIds: [],
          referencePaths: [],
          prompt: "Bad",
          queuedAt: new Date().toISOString(),
        },
      ])
    );

    tenantMod.runWithTenant(alice, () => {
      const migratedQueue = bakeMod.getBakeQueue();
      assert.deepEqual(
        migratedQueue.map((x) => x.signatureHash),
        ["goodhash1234"]
      );
      assert.equal(fs.existsSync(path.join(aliceDir, "bake_queue.json")), false);
      assert.equal(fs.existsSync(path.join(aliceDir, "bake_queue.json.migrated")), true);
    });

    await tenantMod.runWithTenant(alice, async () => {
      const revBefore = dbMod.getDbRevision();
      const gShirt = makeFakeGarment("g_shirt", "shirt", "dress_shirt", "white");
      const gTrouser = makeFakeGarment("g_trouser", "trousers", "wool_trousers", "navy");
      const gShoe = makeFakeGarment("g_shoe", "footwear", "loafers", "black");
      dbMod.insertGarmentsBatch([gShirt, gTrouser, gShoe]);

      const revAfterInsert = dbMod.getDbRevision();
      assert.ok(revAfterInsert > revBefore);

      const queuedRes = await bakeMod.queueOutfitForBake(
        {
          baseTop: gShirt,
          midLayer: null,
          blazer: null,
          outerwear: null,
          trousers: gTrouser,
          footwear: gShoe,
        },
        "office_smart"
      );
      assert.equal(queuedRes.alreadyQueued, false);
      assert.equal(
        dbMod.getDbRevision(),
        revAfterInsert,
        "queueOutfitForBake must NOT bump getDbRevision()"
      );

      bakeMod.removeBakeQueueItem(queuedRes.item.signatureHash);
      assert.equal(
        dbMod.getDbRevision(),
        revAfterInsert,
        "removeBakeQueueItem must NOT bump getDbRevision()"
      );

      bakeMod.clearBakeQueue();
      assert.equal(
        dbMod.getDbRevision(),
        revAfterInsert,
        "clearBakeQueue must NOT bump getDbRevision()"
      );
    });

    bootstrapMod.ensureJobSystemReady();
    assert.equal(qMod.hasJobHandler("triptych.run"), true);
    assert.equal(qMod.hasJobHandler("lookbook.render"), true);
    assert.equal(qMod.hasJobHandler("bake_queue.flush"), true);
    console.log("[PASS] 16. Phase 2 bake_queue migration, zero-rev-bump invariance, & default handlers");

    // -----------------------------------------------------------------------
    // 17. HD-035 keyed credit ledger + refund_state settlement
    // -----------------------------------------------------------------------
    const ledgerJobsDb = qMod.getJobsDb();
    const ledgerColumns = ledgerJobsDb
      .prepare("PRAGMA table_info(jobs)")
      .all()
      .map((c) => c.name);
    for (const col of [
      "reservation_key",
      "reservation_source",
      "reservation_seq",
      "refund_state",
      "refund_attempts",
      "refund_error",
      "refund_outcome",
    ]) {
      assert.ok(ledgerColumns.includes(col), `Missing jobs column ${col}`);
    }
    const ledgerUsersDb = authMod.getUsersDb();
    const ledgerTables = ledgerUsersDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'render_credit_reservations'")
      .all();
    assert.equal(ledgerTables.length, 1, "users.db must have render_credit_reservations");

    const ledgerJob = qMod.enqueueJob({
      user: alice,
      type: "test.ledger",
      pool: "io_local",
      maxAttempts: 1,
    }).job;
    ledgerJobsDb
      .prepare(
        "UPDATE jobs SET status = 'running', attempts = 1, lease_owner = 'verify', lease_expires_at_ms = ? WHERE id = ?"
      )
      .run(Date.now() + 60_000, ledgerJob.id);
    const usageBeforeLedger = authMod.getTodayRenderUsage(alice.id).sharedCount;
    const ledgerRes = qMod.reserveJobRenderCredit({
      jobId: ledgerJob.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: alice.dailyRenderQuota,
    });
    assert.equal(ledgerRes.reserved, true);
    assert.equal(
      authMod.getTodayRenderUsage(alice.id).sharedCount,
      usageBeforeLedger + 1,
      "Keyed reservation must increment render_usage in lockstep"
    );
    assert.equal(qMod.getJob(ledgerJob.id).reservationKey, ledgerRes.reservationKey);
    assert.equal(qMod.getJob(ledgerJob.id).refundState, "none");

    ledgerJobsDb
      .prepare(
        "UPDATE jobs SET status = 'failed', refund_state = 'pending', error_code = 'VERIFY', finished_at_ms = ?, updated_at_ms = ? WHERE id = ?"
      )
      .run(Date.now(), Date.now(), ledgerJob.id);
    const listedPending = qMod.listJobs({
      userSlug: alice.slug,
      statuses: ["queued", "running", "waiting_external", "paused"],
      includeRefundPending: true,
    });
    assert.ok(
      listedPending.some((j) => j.id === ledgerJob.id),
      "status=active union must include refund_state=pending rows"
    );
    assert.equal(qMod.settlePendingRefundsOnce(), 1);
    const settledLedger = qMod.getJob(ledgerJob.id);
    assert.equal(settledLedger.refundState, "done");
    assert.equal(settledLedger.refundOutcome, "refunded");
    assert.equal(settledLedger.reservationKey, null);
    assert.equal(authMod.getTodayRenderUsage(alice.id).sharedCount, usageBeforeLedger);
    assert.equal(
      qMod.settleJobCredit(ledgerJob.id),
      null,
      "Settlement must be one-shot; a duplicate call is a no-op"
    );
    console.log("[PASS] 17. HD-035 TCC ledger, refund_state settlement, and active-status union");

    console.log("ALL JOB QUEUE VERIFICATION CHECKS PASSED.");
  } finally {
    try {
      await qMod?.shutdownJobScheduler?.(2000);
    } catch {
      // ignore
    }
    try {
      qMod?.closeJobQueue?.();
    } catch {
      // ignore
    }
    try {
      authMod?.closeUsersDb?.();
    } catch {
      // ignore
    }
    try {
      dbMod?.closeAllTenantDbs?.();
    } catch {
      // ignore
    }
    if (origDataDir === undefined) delete process.env.HEIMDALL_DATA_DIR;
    else process.env.HEIMDALL_DATA_DIR = origDataDir;
    if (origDisableWorker === undefined) delete process.env.HEIMDALL_DISABLE_JOB_WORKER;
    else process.env.HEIMDALL_DISABLE_JOB_WORKER = origDisableWorker;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("JOB QUEUE VERIFICATION FAILED:", err);
  process.exit(1);
});

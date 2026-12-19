import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "@/../tests/helpers/env";
import { makeGarment, makeMinimalPng, makeMinimalWebp, makeValidPng } from "@/../tests/helpers/fixtures";
import {
  createUser,
  getTodayRenderUsage,
  tryReserveRenderCredit,
  updateUserAdminFields,
} from "@/lib/core/auth";
import {
  buildBakeQueueItem,
  clearBakeQueue,
  getBakeQueue,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "@/lib/lookbook/bake-queue";
import { loadConfig, loadGlobalConfig, saveConfig, saveGlobalConfig, saveSystemSecretField } from "@/lib/core/config";
import {
  getAllGarments,
  getAllLookbooks,
  getDb,
  insertGarmentsBatch,
  saveLookbookEntry,
} from "@/lib/db";
import {
  createEnrichmentBatchRecord,
  getEnrichmentJob,
  handleEnrichmentImportJob,
} from "@/lib/enrichment/jobs";
import {
  handleBakeQueueFlushJob,
  handleLogsBackfillJob,
  handleLogsPruneJob,
  handleLookbookRenderJob,
  handleUploadSingleJob,
} from "@/lib/jobs/handlers";
import { ensureJobSystemReady } from "@/lib/jobs/bootstrap";
import {
  assertSpoolBudget,
  cancelJob,
  claimNextJobForPool,
  cleanupSpoolDir,
  enqueueAndWait,
  enqueueJob,
  FatalJobError,
  findMissingSpoolPaths,
  generateJobId,
  getJob,
  getJobsDb,
  getJobSpoolDir,
  getPoolStats,
  getSpoolUsageBytes,
  getUploadSpoolDir,
  hasExternalJobReconciler,
  hasJobHandler,
  JOB_ID_RE,
  JOB_POOLS,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  listJobs,
  PauseJobError,
  pruneTerminalJobsAndSpools,
  reconcileDueExternalJobsOnce,
  recoverStaleRunningJobs,
  registerExternalJobReconciler,
  registerJobHandler,
  resolveSpoolRelPath,
  resumeJob,
  retryJob,
  shutdownJobScheduler,
  toPublicJobSummary,
  toSpoolRelPath,
  unregisterExternalJobReconciler,
  unregisterJobHandler,
  waitForJob,
  type ExternalJobReconcilerContext,
  type JobHandlerContext,
} from "@/lib/jobs/queue";
import { getMediaStore } from "@/lib/core/media-store";
import {
  enqueueRetagItems,
  getVisionRetagQueue,
  handleRetagBatchJob,
} from "@/lib/enrichment/retag-queue";
import {
  formatLogBackfillJobOutcome,
  formatLogBackfillQueuedNotice,
  isActiveJobStatus,
  isTerminalOrPausedJobStatus,
} from "@/shared/log-backfill-format";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { AuthUser, PublicJobSummary } from "@/types";

describe("job-queue, job-handlers, and bake-queue", () => {
  let ws: TestWorkspace;
  let alice: AuthUser;
  let bob: AuthUser;
  const customHandlers: string[] = [];
  const customReconcilers: string[] = [];

  function registerTempHandler(
    type: string,
    fn: (ctx: JobHandlerContext) => ReturnType<Parameters<typeof registerJobHandler>[1]>
  ) {
    customHandlers.push(type);
    registerJobHandler(type, fn);
  }

  function registerTempReconciler(
    type: string,
    fn: (
      ctx: ExternalJobReconcilerContext
    ) => ReturnType<Parameters<typeof registerExternalJobReconciler>[1]>
  ) {
    customReconcilers.push(type);
    registerExternalJobReconciler(type, fn);
  }

  beforeEach(() => {
    ws = createTestWorkspace();
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "Password!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    bob = createUser({
      slug: "bob",
      displayName: "Bob",
      password: "Password!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
  });

  afterEach(async () => {
    for (const t of customHandlers.splice(0)) {
      unregisterJobHandler(t);
    }
    for (const t of customReconcilers.splice(0)) {
      unregisterExternalJobReconciler(t);
    }
    unregisterJobHandler("lookbook.render");
    unregisterJobHandler("bake_queue.flush");
    unregisterJobHandler("triptych.run");
    unregisterJobHandler("enrichment.import");
    unregisterJobHandler("enrichment.retag");
    unregisterJobHandler("enrichment.transform_item");
    unregisterJobHandler("enrichment.commit");
    unregisterJobHandler("retag.batch");
    unregisterJobHandler("upload.single");
    unregisterJobHandler("antigravity.bake");
    unregisterExternalJobReconciler("antigravity.bake");
    unregisterJobHandler("logs.backfill");
    unregisterJobHandler("logs.prune");
    await ws.cleanup();
  });

  it("exposes pool constants, JOB_ID_RE, and manages spool paths & budgets", () => {
    assert.deepEqual([...JOB_POOLS], [
      "cv_sidecar",
      "imgen_gateway",
      "vlm_tagger",
      "io_local",
      "antigravity_rpc",
    ]);
    assert.equal(JOB_ID_RE.test("job_abc-1234"), true);
    assert.equal(JOB_ID_RE.test("ab"), false);
    assert.throws(() => getJobSpoolDir("bad/id"));
    assert.throws(() => getUploadSpoolDir("../escape"));

    const spoolDir = getJobSpoolDir("job_spool_1");
    fs.mkdirSync(spoolDir, { recursive: true });
    const filePath = path.join(spoolDir, "recipe.webp");
    fs.writeFileSync(filePath, Buffer.alloc(512, 7));

    const uploadDir = getUploadSpoolDir("job_upload_1");
    fs.mkdirSync(uploadDir, { recursive: true });
    const uploadPath = path.join(uploadDir, "batch.zip");
    fs.writeFileSync(uploadPath, Buffer.alloc(256, 3));

    const rel = toSpoolRelPath(filePath);
    assert.equal(rel, "cache/jobs/job_spool_1/recipe.webp");
    assert.equal(resolveSpoolRelPath(`data/${rel}`), path.resolve(filePath));
    assert.equal(getSpoolUsageBytes(), 768);

    assert.throws(() => resolveSpoolRelPath("cache/jobs/../../etc/passwd"), /Forbidden/);
    assert.throws(() => resolveSpoolRelPath("users/alice/wardrobe.db"), /escapes cache root/);
    assert.throws(() => toSpoolRelPath(path.join(ws.dataDir, "users", "alice")), /outside cache root/);

    // Exceeds default 1024 MB cap when requesting 2 GiB additional bytes
    assert.throws(
      () => assertSpoolBudget(2 * 1024 * 1024 * 1024),
      (err: unknown) => err instanceof JobQueueBackpressureError && err.code === "SPOOL_BUDGET_EXCEEDED"
    );

    const circularPayload: Record<string, unknown> = {
      existing: rel,
      missingUpload: "data/cache/uploads/job_upload_1/missing.bin",
    };
    circularPayload.self = circularPayload;
    const missing = findMissingSpoolPaths(circularPayload, { nested: ["cache/jobs/job_spool_1/nope.png"] });
    assert.deepEqual(missing, [
      "data/cache/uploads/job_upload_1/missing.bin",
      "cache/jobs/job_spool_1/nope.png",
    ]);

    cleanupSpoolDir("job_spool_1", "jobs");
    cleanupSpoolDir("job_upload_1", "uploads");
    assert.equal(fs.existsSync(spoolDir), false);
    assert.equal(fs.existsSync(uploadDir), false);
  });

  it("enqueues, deduplicates, lists, reports pool stats, and enforces retry/resume/cancel boundaries", () => {
    const first = enqueueJob({
      user: alice,
      type: "test.sample",
      pool: "io_local",
      idempotencyKey: "k-1",
      priority: 9999,
      maxAttempts: 999,
      payload: { step: 1 },
      progressTotal: 3,
      progressLabel: "Queued test",
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.job.priority, 9999);
    assert.equal(first.job.maxAttempts, 20);

    const dup = enqueueJob({
      user: alice,
      type: "test.sample",
      pool: "io_local",
      idempotencyKey: "k-1",
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.job.id, first.job.id);

    const pub = toPublicJobSummary(first.job);
    assert.equal(pub.id, first.job.id);
    assert.equal("payload" in pub, false);
    assert.equal("checkpoint" in pub, false);
    assert.equal(getJob(first.job.id)?.id, first.job.id);
    assert.equal(getJob("bad/id"), null);

    // Other tenant same idempotencyKey creates independent job
    const bobJob = enqueueJob({
      user: bob,
      type: "test.sample",
      pool: "cv_sidecar",
      idempotencyKey: "k-1",
    });
    assert.notEqual(bobJob.job.id, first.job.id);

    assert.equal(listJobs({ userSlug: "alice" }).length, 1);
    assert.equal(listJobs({ statuses: ["queued"] }).length, 2);

    const allStats = getPoolStats();
    assert.equal(allStats.find((s) => s.pool === "io_local")?.queued, 1);
    const aliceStats = getPoolStats({ userSlug: "alice" });
    assert.equal(aliceStats.find((s) => s.pool === "io_local")?.queued, 1);
    assert.equal(aliceStats.find((s) => s.pool === "cv_sidecar")?.queued, 0);

    // Non-paused/non-failed job cannot transition
    assert.equal(resumeJob(first.job.id, { userSlug: "alice" })?.transitioned, false);
    assert.equal(resumeJob(first.job.id, { userSlug: "bob" }), null);

    // Move first job to failed (paused stays in idx_jobs_active_idem and deduplicates),
    // create another active job with same idempotency key, then hit JobConflictError
    const db = getJobsDb();
    db.prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(first.job.id);
    const competing = enqueueJob({
      user: alice,
      type: "test.sample",
      pool: "io_local",
      idempotencyKey: "k-1",
    });
    assert.notEqual(competing.job.id, first.job.id);
    assert.throws(
      () => resumeJob(first.job.id, { userSlug: "alice" }),
      (err: unknown) => err instanceof JobConflictError
    );

    // Cancel competing queued job -> allows paused job to retry/resume
    const resCredit = tryReserveRenderCredit(alice.id, "shared", 5);
    assert.equal(resCredit.reserved, true);
    const todayUtc = resCredit.usageDate;
    db.prepare("UPDATE jobs SET checkpoint_json = ? WHERE id = ?").run(
      JSON.stringify({ reservedCreditDate: todayUtc, creditSource: "shared" }),
      competing.job.id
    );

    const cancelledComp = cancelJob(competing.job.id, { userSlug: "alice" });
    assert.equal(cancelledComp?.cancelled, true);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);

    const resumed = retryJob(first.job.id, { userSlug: "alice", progressLabel: "Retried" });
    assert.equal(resumed?.transitioned, true);
    assert.equal(resumed?.job.status, "queued");
    assert.equal(resumed?.job.progressLabel, "Retried");

    // Cancel running job marks cancelRequested rather than immediate cancel; waiting_external cancels immediately
    db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(first.job.id);
    const cancelRunning = cancelJob(first.job.id, { userSlug: "alice" });
    assert.equal(cancelRunning?.cancelled, false);
    assert.equal(cancelRunning?.cancelRequested, true);

    db.prepare("UPDATE jobs SET status = 'waiting_external' WHERE id = ?").run(bobJob.job.id);
    const cancelWaiting = cancelJob(bobJob.job.id, { userSlug: "bob" });
    assert.equal(cancelWaiting?.cancelled, true);
    assert.equal(cancelWaiting?.job.status, "cancelled");
  });

  it("recovers stale leases and prunes excess terminal jobs and old orphan spools", () => {
    const db = getJobsDb();
    const past = Date.now() - 120_000;
    const todayUtc = new Date().toISOString().slice(0, 10);

    // 1) Requeueable stale job (attempts < maxAttempts)
    const jRequeue = enqueueJob({ user: alice, type: "t.rec", pool: "io_local", maxAttempts: 3 }).job;
    db.prepare(
      "UPDATE jobs SET status = 'running', attempts = 1, lease_owner = 'dead', lease_expires_at_ms = ? WHERE id = ?"
    ).run(past, jRequeue.id);

    // 2) Exhausted stale job with reserved credit -> LEASE_EXPIRED + refund
    assert.equal(tryReserveRenderCredit(alice.id, "shared", 5).reserved, true);
    const jExhaust = enqueueJob({
      user: alice,
      type: "t.rec",
      pool: "io_local",
      maxAttempts: 1,
      checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
    }).job;
    db.prepare(
      "UPDATE jobs SET status = 'running', attempts = 1, lease_owner = 'dead', lease_expires_at_ms = ? WHERE id = ?"
    ).run(past, jExhaust.id);

    // 3) Stale job with missing spool path -> SPOOL_MISSING + refund
    assert.equal(tryReserveRenderCredit(bob.id, "shared", 5).reserved, true);
    const jMissingSpool = enqueueJob({
      user: bob,
      type: "t.rec",
      pool: "io_local",
      maxAttempts: 5,
      payload: { spool: "cache/jobs/nonexistent_spool/recipe.webp" },
      checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
    }).job;
    db.prepare(
      "UPDATE jobs SET status = 'running', attempts = 1, lease_owner = 'dead', lease_expires_at_ms = ? WHERE id = ?"
    ).run(past, jMissingSpool.id);

    const rec = recoverStaleRunningJobs({ isBoot: false });
    assert.equal(rec.requeuedCount, 1);
    assert.equal(rec.failedCount, 2);
    assert.equal(getJob(jRequeue.id)?.status, "queued");
    assert.equal(getJob(jExhaust.id)?.errorCode, "LEASE_EXPIRED");
    assert.equal(getJob(jMissingSpool.id)?.errorCode, "SPOOL_MISSING");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);
    assert.equal(getTodayRenderUsage(bob.id).sharedCount, 0);

    // Seed 24 old terminal rows -> keeps 20 latest, prunes 4
    const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const insertOld = db.prepare(
      `INSERT INTO jobs (
        id, user_id, user_slug, type, pool, stage, priority, status,
        payload_json, checkpoint_json, run_after_ms, trace_id, created_at_ms, updated_at_ms, finished_at_ms
      ) VALUES (?, ?, 'alice', 't.prune', 'io_local', 'done', 50, 'completed', '{}', '{}', ?, 'tr_prune', ?, ?, ?)`
    );
    for (let i = 0; i < 24; i++) {
      insertOld.run(`job_prune_${i}`, alice.id, oldTs + i, oldTs + i, oldTs + i, oldTs + i);
    }

    const oldOrphanDir = getJobSpoolDir("job_orphan_old");
    fs.mkdirSync(oldOrphanDir, { recursive: true });
    const oldDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldOrphanDir, oldDate, oldDate);

    const activeSpoolDir = getJobSpoolDir(jRequeue.id);
    fs.mkdirSync(activeSpoolDir, { recursive: true });
    fs.utimesSync(activeSpoolDir, oldDate, oldDate);

    const pruned = pruneTerminalJobsAndSpools();
    assert.equal(pruned.prunedRows, 4);
    assert.equal(pruned.prunedSpoolDirs >= 1, true);
    assert.equal(fs.existsSync(oldOrphanDir), false);
    assert.equal(fs.existsSync(activeSpoolDir), true);
  });

  it("handles NO_HANDLER, USER_INACTIVE, PauseJobError vs cancelRequested bug, wait timeout, and enqueueAndWait", async () => {
    await ws.cleanup();
    ws = createTestWorkspace({ enableJobWorker: true });
    alice = createUser({ slug: "alice", displayName: "Alice", password: "Password!2026", dailyRenderQuota: 5 });
    bob = createUser({ slug: "bob", displayName: "Bob", password: "Password!2026", dailyRenderQuota: 5 });
    const todayUtc = new Date().toISOString().slice(0, 10);

    // 1) Unregistered handler -> NO_HANDLER + refund
    assert.equal(tryReserveRenderCredit(alice.id, "shared", 5).reserved, true);
    const noHandlerJob = await enqueueAndWait(
      {
        user: alice,
        type: "unregistered.type",
        pool: "io_local",
        checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
      },
      { timeoutMs: 2000 }
    );
    assert.equal(noHandlerJob.status, "failed");
    assert.equal(noHandlerJob.errorCode, "NO_HANDLER");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);

    // 2) Disabled user -> USER_INACTIVE + refund
    updateUserAdminFields(bob.id, { status: "disabled" });
    registerTempHandler("active.check", async () => ({ outcome: "completed" }));
    assert.equal(hasJobHandler("active.check"), true);
    assert.equal(tryReserveRenderCredit(bob.id, "shared", 5).reserved, true);
    const inactiveJob = await enqueueAndWait(
      {
        user: bob,
        type: "active.check",
        pool: "io_local",
        checkpoint: { reservedCreditDate: todayUtc, creditSource: "shared" },
      },
      { timeoutMs: 2000 }
    );
    assert.equal(inactiveJob.status, "cancelled");
    assert.equal(inactiveJob.errorCode, "USER_INACTIVE");
    assert.equal(getTodayRenderUsage(bob.id).sharedCount, 0);

    // 3) waitForJob timeout on slow handler
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    registerTempHandler("slow.job", async () => {
      await slowGate;
      return { outcome: "completed", result: { ok: true } };
    });
    const { job: slow } = enqueueJob({ user: alice, type: "slow.job", pool: "io_local" });
    await assert.rejects(
      () => waitForJob(slow.id, { timeoutMs: 60 }),
      (err: unknown) => err instanceof JobWaitTimeoutError
    );
    releaseSlow();
    const slowDone = await waitForJob(slow.id, { timeoutMs: 2000 });
    assert.equal(slowDone.status, "completed");

    // 4) TODO(bug): PauseJobError ignores cancelRequested while running and marks job paused instead of cancelled.
    registerTempHandler("pause.cancel", async (ctx) => {
      cancelJob(ctx.job.id, { userSlug: "alice" });
      assert.equal(ctx.isCancelRequested(), true);
      throw new PauseJobError("Daily cap reached", { code: "QUOTA_PAUSED" });
    });
    const pausedWhileCancelling = await enqueueAndWait(
      { user: alice, type: "pause.cancel", pool: "io_local" },
      { timeoutMs: 2000 }
    );
    assert.equal(pausedWhileCancelling.status, "paused");
    assert.equal(pausedWhileCancelling.cancelRequested, true);
  });

  it("registers default handlers and executes lookbook.render and bake_queue.flush stage handlers", async () => {
    ensureJobSystemReady();
    assert.equal(hasJobHandler("triptych.run"), true);
    assert.equal(hasJobHandler("lookbook.render"), true);
    assert.equal(hasJobHandler("bake_queue.flush"), true);

    await runWithTenant(alice, async () => {
      const top = makeGarment({ id: "g_top", name: "White Poplin", category: "shirt" });
      const trousers = makeGarment({ id: "g_tr", name: "Navy Flannel", category: "trousers" });
      const shoes = makeGarment({ id: "g_sh", name: "Derby", category: "footwear" });
      const dress = makeGarment({ id: "g_dr", name: "Silk Dress", category: "dress_jumpsuit" });
      insertGarmentsBatch([top, trousers, shoes, dress]);

      const dummyJob = enqueueJob({
        user: alice,
        type: "lookbook.render",
        pool: "imgen_gateway",
        payload: { slotIds: { baseTop: "missing", trousers: "g_tr", footwear: "g_sh" } },
      }).job;

      const makeCtx = (job: typeof dummyJob): JobHandlerContext => {
        getJobsDb()
          .prepare("UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'")
          .run(job.id);
        return {
          job,
          user: alice,
          spoolDir: getJobSpoolDir(job.id),
          updateProgress: (patch) => {
            if (patch.checkpoint !== undefined) job.checkpoint = patch.checkpoint;
            if (patch.result !== undefined) job.result = patch.result;
          },
          updateCheckpoint: (cp) => {
            job.checkpoint = cp;
          },
          isCancelRequested: () => false,
        };
      };

      await assert.rejects(
        () => handleLookbookRenderJob(makeCtx(dummyJob)),
        (err: unknown) => err instanceof FatalJobError && err.code === "INVALID_SLOTS"
      );

      // Gateway disabled -> RENDER_FAILED
      const baseCfg = loadConfig();
      saveConfig({ features: { ...baseCfg.features, liveLookbookGeneration: false } });
      const jDisabled = enqueueJob({
        user: alice,
        type: "lookbook.render",
        pool: "imgen_gateway",
        payload: { slotIds: { baseTop: "g_dr", trousers: null, footwear: "g_sh" } },
      }).job;
      await assert.rejects(
        () => handleLookbookRenderJob(makeCtx(jDisabled)),
        (err: unknown) => err instanceof FatalJobError && err.code === "RENDER_FAILED"
      );

      // Enable live gateway + stub Gemini response returning valid PNG
      saveSystemSecretField("geminiApiKey", "AIza_test_live_render");
      saveConfig({
        features: { ...baseCfg.features, liveLookbookGeneration: true },
        integrations: {
          ...baseCfg.integrations,
          imageGen: {
            provider: "gemini_direct",
            protocol: "gemini_v1beta",
            model: "gemini-2.5-flash-image",
            aspectRatio: "9:16",
            timeoutMs: 10_000,
            baseUrl: "",
          },
        },
      });

      const store = getMediaStore();
      await store.putObject("alice", "garments/cards/g_dr.webp", makeMinimalPng(), "image/png");
      await store.putObject("alice", "garments/cards/g_sh.webp", makeMinimalPng(), "image/png");
      await store.putObject("alice", "garments/cards/g_top.webp", makeMinimalPng(), "image/png");
      await store.putObject("alice", "garments/cards/g_tr.webp", makeMinimalPng(), "image/png");

      const validPngB64 = makeValidPng(48, 48).toString("base64");
      const capturedPrompts: string[] = [];
      const fetchStub = stubFetch((_url, init) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        const parts = parsed?.contents?.[0]?.parts || [];
        const textPart = parts.find((p: { text?: string }) => typeof p.text === "string");
        if (textPart?.text) capturedPrompts.push(textPart.text);
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: validPngB64 } }],
              },
            },
          ],
        });
      });
      try {
        const jDress = enqueueJob({
          user: alice,
          type: "lookbook.render",
          pool: "imgen_gateway",
          payload: {
            dayMode: "evening_drinks",
            slotIds: { baseTop: "g_dr", trousers: null, footwear: "g_sh" },
          },
        }).job;
        const okRes = await handleLookbookRenderJob(makeCtx(jDress));
        assert.equal(okRes.outcome, "completed");
        assert.equal(Boolean((okRes as { result?: { filePath?: string } }).result?.filePath), true);
        assert.match(capturedPrompts[0] || "", /dusk ambient light/);

        // Bake queue operations + flush handler (verifying dayMode + usedBackdropIds rotation)
        const top2 = makeGarment({ id: "g_top2", name: "Sky Poplin", category: "shirt" });
        insertGarmentsBatch([top2]);
        await store.putObject("alice", "garments/cards/g_top2.webp", makeMinimalPng(), "image/png");

        const q1 = await queueOutfitForBake({ baseTop: top, trousers, footwear: shoes }, "office_smart");
        const q1Dup = await queueOutfitForBake({ baseTop: top, trousers, footwear: shoes }, "office_smart");
        const q2 = await queueOutfitForBake({ baseTop: top2, trousers, footwear: shoes }, "office_smart");
        assert.equal(q1.alreadyQueued, false);
        assert.equal(q1Dup.alreadyQueued, true);
        assert.equal(getBakeQueue().length, 2);

        const item1Built = await buildBakeQueueItem({ baseTop: dress, trousers: null, footwear: shoes }, "evening_drinks");
        assert.ok(item1Built.prompt.includes("One-piece:"));

        const jFlush1 = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: {
            remainingHashes: [q1.item.signatureHash, q2.item.signatureHash],
            rendered: [],
            failed: [],
          },
        }).job;
        const flushStep1 = await handleBakeQueueFlushJob(makeCtx(jFlush1));
        assert.equal(flushStep1.outcome, "requeue");
        if (flushStep1.outcome === "requeue") {
          const cp1 = flushStep1.checkpoint as { usedBackdropIds?: string[] };
          assert.equal(cp1.usedBackdropIds?.length, 1);
          jFlush1.checkpoint = flushStep1.checkpoint || jFlush1.checkpoint;
        }
        const flushStep2 = await handleBakeQueueFlushJob(makeCtx(jFlush1));
        assert.equal(flushStep2.outcome, "completed");
        const cp2 = flushStep2.checkpoint as { usedBackdropIds?: string[] };
        assert.equal(cp2.usedBackdropIds?.length, 2);
        assert.notEqual(cp2.usedBackdropIds?.[0], cp2.usedBackdropIds?.[1]);

        // Stale/empty flush completes immediately
        const jFlushEmpty = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: { remainingHashes: ["nonexistent_hash_1234"], rendered: [], failed: [] },
        }).job;
        const flushEmpty = await handleBakeQueueFlushJob(makeCtx(jFlushEmpty));
        assert.equal(flushEmpty.outcome, "completed");
      } finally {
        fetchStub.restore();
      }

      // TODO(bug): upstream 429 "Rate limit reached" matches /limit reached/i and throws PauseJobError(QUOTA_PAUSED)
      const qRate = await queueOutfitForBake({ baseTop: top, trousers, footwear: shoes }, "office_smart");
      const rateStub = stubFetch(() =>
        jsonResponse({ error: { message: "Rate limit reached from upstream provider" } }, 429)
      );
      try {
        const jRate = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: { remainingHashes: [qRate.item.signatureHash], rendered: [], failed: [] },
        }).job;
        await assert.rejects(
          () => handleBakeQueueFlushJob(makeCtx(jRate)),
          (err: unknown) => {
            if (!(err instanceof PauseJobError) || err.code !== "QUOTA_PAUSED") return false;
            const rem = err.checkpoint?.remainingHashes as string[] | undefined;
            return Array.isArray(rem) && rem.includes(qRate.item.signatureHash);
          }
        );
      } finally {
        rateStub.restore();
      }

      // TODO(bug): GATEWAY_BLOCKED drops nextHash from checkpoint.remainingHashes while marking it failed
      saveConfig({ features: { ...loadConfig().features, liveLookbookGeneration: false } });
      const jBlocked = enqueueJob({
        user: alice,
        type: "bake_queue.flush",
        pool: "imgen_gateway",
        checkpoint: { remainingHashes: [qRate.item.signatureHash], rendered: [], failed: [] },
      }).job;
      await assert.rejects(
        () => handleBakeQueueFlushJob(makeCtx(jBlocked)),
        (err: unknown) => {
          if (!(err instanceof FatalJobError) || err.code !== "GATEWAY_BLOCKED") return false;
          const rem = err.checkpoint?.remainingHashes as string[] | undefined;
          const failed = err.checkpoint?.failed as Array<{ signatureHash: string }> | undefined;
          return (
            Array.isArray(rem) &&
            rem.length === 0 &&
            Array.isArray(failed) &&
            failed[0]?.signatureHash === qRate.item.signatureHash
          );
        }
      );

      const afterRemove = removeBakeQueueItem(qRate.item.signatureHash);
      assert.equal(afterRemove.some((x) => x.signatureHash === qRate.item.signatureHash), false);
      clearBakeQueue();
      assert.equal(getBakeQueue().length, 0);

      // lookbook.render forwards regenerate/rotationSalt/excludeBackdropIds and completed jobs never block subsequent regens
      saveConfig({ features: { ...loadConfig().features, liveLookbookGeneration: true } });
      const top3 = makeGarment({ id: "g_top3", name: "Ecru Oxford", category: "shirt" });
      insertGarmentsBatch([top3]);
      await store.putObject("alice", "garments/cards/g_top3.webp", makeMinimalPng(), "image/png");
      const { computeOutfitHash, buildSemanticKey } = await import("@/lib/styling/engine");
      const regenSlots = { baseTop: top3, trousers, footwear: shoes };
      const regenHash = computeOutfitHash(regenSlots);
      await store.putObject("alice", `lookbooks/trip_${regenHash}.webp`, makeValidPng(24, 24), "image/png");
      saveLookbookEntry({
        id: `trip_${regenHash}`,
        signatureHash: regenHash,
        semanticKey: buildSemanticKey(regenSlots),
        filePath: `/api/media/lookbooks/trip_${regenHash}.webp`,
        title: "Prior Triptych",
        garmentIds: [top3.id, trousers.id, shoes.id],
        createdAt: "2026-12-16T09:00:00.000Z",
      });

      const { selectBackdrop } = await import("@/lib/lookbook/prompts");
      const priorBackdrop = selectBackdrop({
        dayMode: "office_smart",
        slots: regenSlots,
        profile: loadConfig().userProfile,
        seed: regenHash,
      });

      const regenStub = stubFetch(() =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: validPngB64 } }],
              },
            },
          ],
        })
      );
      try {
        const activeA = enqueueJob({
          user: alice,
          type: "lookbook.render",
          pool: "imgen_gateway",
          idempotencyKey: `render:${regenHash}`,
          payload: {
            signatureHash: regenHash,
            dayMode: "office_smart",
            regenerate: true,
            rotationSalt: "salt_jq_1",
            excludeBackdropIds: [priorBackdrop.id],
            slotIds: { baseTop: top3.id, trousers: trousers.id, footwear: shoes.id },
          },
        });
        const activeDup = enqueueJob({
          user: alice,
          type: "lookbook.render",
          pool: "imgen_gateway",
          idempotencyKey: `render:${regenHash}`,
          payload: {
            signatureHash: regenHash,
            dayMode: "office_smart",
            regenerate: true,
            slotIds: { baseTop: top3.id, trousers: trousers.id, footwear: shoes.id },
          },
        });
        assert.equal(activeA.deduplicated, false);
        assert.equal(activeDup.deduplicated, true);

        const regenDone = await handleLookbookRenderJob(makeCtx(activeA.job));
        assert.equal(regenDone.outcome, "completed");
        const lbs = getAllLookbooks();
        assert.equal(lbs.some((l) => l.id === `trip_${regenHash}`), false);
        const liveRow = lbs.find((l) => l.id === `live_${regenHash}`);
        assert.ok(liveRow);
        assert.notEqual(liveRow!.renderMeta?.backdropId, priorBackdrop.id);
        assert.equal(await store.exists("alice", `lookbooks/trip_${regenHash}.webp`), false);

        // Mark completed in jobs DB -> subsequent regen with same idempotencyKey must NOT deduplicate
        getJobsDb()
          .prepare("UPDATE jobs SET status = 'completed' WHERE id = ?")
          .run(activeA.job.id);
        const regenSecond = enqueueJob({
          user: alice,
          type: "lookbook.render",
          pool: "imgen_gateway",
          idempotencyKey: `render:${regenHash}`,
          payload: {
            signatureHash: regenHash,
            dayMode: "office_smart",
            regenerate: true,
            rotationSalt: "salt_jq_2",
            slotIds: { baseTop: top3.id, trousers: trousers.id, footwear: shoes.id },
          },
        });
        assert.equal(regenSecond.deduplicated, false);
        assert.notEqual(regenSecond.job.id, activeA.job.id);
      } finally {
        regenStub.restore();
      }
    });
  });

  it("flushes packed triplets + singles at 1 credit per triplet and refunds without 3x fallback on failure", async () => {
    await runWithTenant(alice, async () => {
      const store = getMediaStore();
      await store.putObject("alice", "reference/profile_ref.jpg", makeValidPng(24, 24), "image/png");
      saveSystemSecretField("geminiApiKey", "AIza_packed_flush");
      saveGlobalConfig({
        ...loadGlobalConfig(),
        integrations: {
          ...loadGlobalConfig().integrations,
          imageGen: {
            provider: "gemini_direct",
            protocol: "gemini_v1beta",
            model: "gemini-3.1-flash-image",
            aspectRatio: "9:16",
            timeoutMs: 10_000,
            baseUrl: "",
          },
        },
      });
      saveConfig({
        features: { ...loadConfig().features, liveLookbookGeneration: true },
      });

      const sh1 = makeGarment({ id: "pf_sh1", category: "shirt", name: "Poplin White" });
      const sh2 = makeGarment({ id: "pf_sh2", category: "shirt", name: "Oxford Blue" });
      const sh3 = makeGarment({ id: "pf_sh3", category: "shirt", name: "Linen Ecru" });
      const sh4 = makeGarment({ id: "pf_sh4", category: "shirt", name: "Chambray" });
      const sh5 = makeGarment({ id: "pf_sh5", category: "shirt", name: "Twill Sand" });
      const tr = makeGarment({ id: "pf_tr", category: "trousers", name: "Grey Flannel" });
      const fw = makeGarment({ id: "pf_fw", category: "footwear", name: "Black Boots" });
      const garments = [sh1, sh2, sh3, sh4, sh5, tr, fw];
      insertGarmentsBatch(garments);
      for (const g of garments) {
        await store.putObject("alice", `garments/cards/${g.id}.webp`, makeValidPng(24, 24), "image/png");
      }

      const queued5 = [];
      for (const sh of [sh1, sh2, sh3, sh4, sh5]) {
        queued5.push((await queueOutfitForBake({ baseTop: sh, trousers: tr, footwear: fw }, "office_smart")).item);
      }
      assert.equal(getBakeQueue().length, 5);

      const { planBakeQueuePacking } = await import("@/lib/lookbook/triptych-baker");
      const packed5 = planBakeQueuePacking(queued5, new Map(garments.map((g) => [g.id, g])));
      assert.equal(packed5.triplets.length, 1);
      assert.equal(packed5.singles.length, 2);

      const webpB64 = makeMinimalWebp().toString("base64");
      const pngB64 = makeValidPng(64, 64).toString("base64");
      let geminiCalls = 0;
      let sliceShouldFail = false;

      const fetchStub = stubFetch((url) => {
        if (url.endsWith("/health")) {
          return jsonResponse({ ok: true, status: "ok", onnxLoaded: true });
        }
        if (url.endsWith("/slice-triptych")) {
          if (sliceShouldFail) {
            return jsonResponse({ ok: false, error: "Slicer exploded" }, 500);
          }
          return jsonResponse({
            ok: true,
            detectedByLumThreshold: true,
            seamConfidence: 0.95,
            allPanelsGeometryValid: true,
            allPanelsQaPassed: true,
            dividers: [],
            panels: [
              { position: "left", width: 720, height: 1280, sourceBox: [0, 0, 900, 1536], qaPassed: true, webpBase64: webpB64 },
              { position: "center", width: 720, height: 1280, sourceBox: [915, 0, 1815, 1536], qaPassed: true, webpBase64: webpB64 },
              { position: "right", width: 720, height: 1280, sourceBox: [1830, 0, 2752, 1536], qaPassed: true, webpBase64: webpB64 },
            ],
          });
        }
        if (url.includes("generativelanguage.googleapis.com")) {
          geminiCalls += 1;
          return jsonResponse({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }],
          });
        }
        return jsonResponse({ error: "unexpected " + url }, 500);
      });

      const makeRunner = (job: ReturnType<typeof enqueueJob>["job"]): JobHandlerContext => {
        getJobsDb()
          .prepare("UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'")
          .run(job.id);
        return {
          job,
          user: alice,
          spoolDir: getJobSpoolDir(job.id),
          updateProgress: (p) => {
            if (p.checkpoint !== undefined) job.checkpoint = p.checkpoint;
            if (p.result !== undefined) job.result = p.result;
            getJobsDb().prepare("UPDATE jobs SET checkpoint_json = ? WHERE id = ?").run(
              JSON.stringify(job.checkpoint),
              job.id
            );
          },
          updateCheckpoint: (cp) => {
            job.checkpoint = cp;
            getJobsDb().prepare("UPDATE jobs SET checkpoint_json = ? WHERE id = ?").run(
              JSON.stringify(cp),
              job.id
            );
          },
          isCancelRequested: () => false,
        };
      };

      try {
        // 1) Happy path: 5 items = 1 triptych + 2 singles = 3 credits (3 Gemini calls)
        const flushJob = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: {
            remainingTriplets: packed5.triplets,
            remainingHashes: packed5.singles.map((s) => s.signatureHash),
            rendered: [],
            failed: [],
            requestedTotal: 5,
            useProfileRef: true,
          },
        }).job;

        const r1 = await handleBakeQueueFlushJob(makeRunner(flushJob));
        assert.equal(r1.outcome, "requeue");
        if (r1.outcome === "requeue") {
          flushJob.checkpoint = r1.checkpoint!;
          const renderedAfterTriplet = (
            (r1.checkpoint ?? {}) as {
              rendered?: Array<{ group?: unknown }>;
            }
          ).rendered ?? [];
          assert.equal(renderedAfterTriplet.length, 3);
          for (const entry of renderedAfterTriplet) {
            assert.deepEqual(entry.group, {
              id: `triptych:${packed5.triplets[0].tripletIndex}`,
              kind: "triptych",
              expectedCount: packed5.triplets[0].panels.length,
            });
          }
        }
        assert.equal(geminiCalls, 1);
        assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1, "one triptych consumes one credit");
        assert.equal(
          (getDb().prepare("SELECT COUNT(*) AS cnt FROM committed_reservations").get() as {
            cnt: number;
          }).cnt,
          1
        );
        const r2 = await handleBakeQueueFlushJob(makeRunner(flushJob));
        assert.equal(r2.outcome, "requeue");
        if (r2.outcome === "requeue") flushJob.checkpoint = r2.checkpoint!;
        const r3 = await handleBakeQueueFlushJob(makeRunner(flushJob));
        assert.equal(r3.outcome, "completed");

        assert.equal(geminiCalls, 3);
        assert.equal(getTodayRenderUsage(alice.id).sharedCount, 3);
        assert.equal(getBakeQueue().length, 0);
        assert.equal(getAllLookbooks().length, 5);

        // 2) Partial failure on packed triplet: refunds 1 CAS credit, keeps 3 items in bake_queue without 3x 1K fallback, still renders single
        clearBakeQueue();
        const queued4 = [];
        for (const sh of [sh1, sh2, sh3, sh4]) {
          queued4.push((await queueOutfitForBake({ baseTop: sh, trousers: tr, footwear: fw }, "office_smart")).item);
        }
        const packed4 = planBakeQueuePacking(queued4, new Map(garments.map((g) => [g.id, g])));
        assert.equal(packed4.triplets.length, 1);
        assert.equal(packed4.singles.length, 1);

        sliceShouldFail = true;
        geminiCalls = 0;
        const partialJob = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: {
            remainingTriplets: packed4.triplets,
            remainingHashes: packed4.singles.map((s) => s.signatureHash),
            rendered: [],
            failed: [],
            requestedTotal: 4,
            useProfileRef: true,
          },
        }).job;

        const p1 = await handleBakeQueueFlushJob(makeRunner(partialJob));
        assert.equal(p1.outcome, "requeue");
        if (p1.outcome === "requeue") {
          partialJob.checkpoint = p1.checkpoint!;
          const cpAfterFail = partialJob.checkpoint as {
            remainingHashes: string[];
            failed: Array<{ signatureHash: string }>;
          };
          assert.equal(cpAfterFail.failed.length, 3);
          assert.equal(cpAfterFail.remainingHashes.length, 1);
        }
        // Triptych credit refunded -> still 3 from earlier run
        assert.equal(getTodayRenderUsage(alice.id).sharedCount, 3);

        const p2 = await handleBakeQueueFlushJob(makeRunner(partialJob));
        assert.equal(p2.outcome, "completed");
        assert.equal(geminiCalls, 2); // 1 failed triptych + 1 single = 2 Gemini calls (not 4)
        assert.equal(getTodayRenderUsage(alice.id).sharedCount, 4);
        assert.equal(getBakeQueue().length, 3); // failed triplet's 3 items remain queued

        // 3) QUOTA_PAUSED preserves packed triplet in checkpoint.remainingTriplets
        updateUserAdminFields(alice.id, { dailyRenderQuota: 4 });
        alice.dailyRenderQuota = 4;
        const queued3 = getBakeQueue();
        const packedPaused = planBakeQueuePacking(queued3, new Map(garments.map((g) => [g.id, g])));
        const pausedJob = enqueueJob({
          user: alice,
          type: "bake_queue.flush",
          pool: "imgen_gateway",
          checkpoint: {
            remainingTriplets: packedPaused.triplets,
            remainingHashes: [],
            rendered: [],
            failed: [],
            requestedTotal: 3,
            useProfileRef: true,
          },
        }).job;

        await assert.rejects(
          () => handleBakeQueueFlushJob(makeRunner(pausedJob)),
          (err: unknown) => {
            if (!(err instanceof PauseJobError) || err.code !== "QUOTA_PAUSED") return false;
            const remTrips = err.checkpoint?.remainingTriplets as unknown[] | undefined;
            return Array.isArray(remTrips) && remTrips.length === 1;
          }
        );
      } finally {
        fetchStub.restore();
      }
    });
  });

  const TINY_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const TINY_PNG = Buffer.from(TINY_PNG_B64, "base64");

  function makeCtx(jobId: string, user: AuthUser): JobHandlerContext {
    const job = getJob(jobId)!;
    return {
      job,
      user,
      spoolDir: getJobSpoolDir(jobId),
      updateProgress: () => {},
      updateCheckpoint: () => {},
      isCancelRequested: () => Boolean(getJob(jobId)?.cancelRequested),
    };
  }

  it("enrichment.import stage-hops normalize -> segment (1-2 items/claim), deletes upload spool, and yields to priority-100 cv_sidecar jobs", async () => {
    const prevWorkerUrl = process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
    process.env.HEIMDALL_ENRICHMENT_WORKER_URL = "http://127.0.0.1:9999";
    const fetchStub = stubFetch(async (url) => {
      if (url.endsWith("/normalize-batch")) {
        return jsonResponse({
          ok: true,
          totalItems: 3,
          items: [
            {
              itemId: "item_1",
              originalFilename: "a.png",
              sheetIndex: 0,
              cellLabel: "#01",
              capturedAtIso: null,
              deltaFromPrevSec: null,
              width: 100,
              height: 100,
              cardWebpBase64: TINY_PNG_B64,
            },
            {
              itemId: "item_2",
              originalFilename: "b.png",
              sheetIndex: 0,
              cellLabel: "#02",
              capturedAtIso: null,
              deltaFromPrevSec: null,
              width: 100,
              height: 100,
              cardWebpBase64: TINY_PNG_B64,
            },
            {
              itemId: "item_3",
              originalFilename: "c.png",
              sheetIndex: 0,
              cellLabel: "#03",
              capturedAtIso: null,
              deltaFromPrevSec: null,
              width: 100,
              height: 100,
              cardWebpBase64: TINY_PNG_B64,
            },
          ],
          sheets: [
            {
              sheetIndex: 0,
              width: 300,
              height: 300,
              cellLabels: ["#01", "#02", "#03"],
              itemIds: ["item_1", "item_2", "item_3"],
              jpegBase64: TINY_PNG_B64,
            },
          ],
        });
      }
      if (url.endsWith("/segment-and-oklch")) {
        return jsonResponse({
          ok: true,
          segmented: true,
          segmentationMethod: "onnx",
          fgRatio: 0.45,
          cardWidth: 100,
          cardHeight: 100,
          cutoutWidth: 100,
          cutoutHeight: 100,
          cardWebpBase64: TINY_PNG_B64,
          cutoutWebpBase64: TINY_PNG_B64,
          dominantHex: "#1E293B",
          oklch: { L: 0.28, C: 0.04, H: 250 },
          undertone: "cool",
          value: "dark",
          swatches: [],
          suggestedColorFamily: "navy",
          suggestedPrimaryColor: "Navy",
        });
      }
      return jsonResponse({ ok: false }, 404);
    });

    try {
      await runWithTenant(alice, async () => {
        const jobId = generateJobId();
        const spoolDir = getUploadSpoolDir(jobId);
        fs.mkdirSync(spoolDir, { recursive: true });
        const paths = ["a.png", "b.png", "c.png"].map((name) => {
          const abs = path.join(spoolDir, name);
          fs.writeFileSync(abs, TINY_PNG);
          return { name, relPath: toSpoolRelPath(abs), mimeType: "image/png" };
        });
        const manifestAbs = path.join(spoolDir, "manifest.json");
        fs.writeFileSync(manifestAbs, JSON.stringify({ kind: "files", files: paths }), "utf8");
        const manifestRel = toSpoolRelPath(manifestAbs);

        const batch = createEnrichmentBatchRecord({
          userSlug: alice.slug,
          stylePack: "menswear",
          status: "queued",
          enableVlmTagging: false,
          segMethod: "auto",
          totalItems: 3,
        });

        enqueueJob({
          id: jobId,
          user: alice,
          type: "enrichment.import",
          pool: "cv_sidecar",
          stage: "normalize",
          priority: 50,
          maxAttempts: 2,
          idempotencyKey: `enr-import:${batch.jobId}`,
          payload: { batchId: batch.jobId },
          checkpoint: {
            batchId: batch.jobId,
            uploadSpool: { manifestRelPath: manifestRel, fileRelPaths: paths.map((p) => p.relPath) },
          },
        });

        const claimNorm = claimNextJobForPool("cv_sidecar");
        assert.equal(claimNorm?.id, jobId);
        const normOutcome = await handleEnrichmentImportJob(makeCtx(jobId, alice));
        assert.equal(normOutcome.outcome, "requeue");
        assert.equal(normOutcome.stage, "segment");
        assert.equal(fs.existsSync(spoolDir), false);
        assert.deepEqual(
          findMissingSpoolPaths({ batchId: batch.jobId }, normOutcome.checkpoint || {}),
          []
        );

        // Simulate requeue into DB at segment stage and enqueue priority-100 preemption job
        const db = getJobsDb();
        db.prepare(
          "UPDATE jobs SET status = 'queued', stage = 'segment', pool = 'cv_sidecar', checkpoint_json = ?, lease_owner = NULL, lease_expires_at_ms = NULL WHERE id = ?"
        ).run(JSON.stringify(normOutcome.checkpoint || {}), jobId);

        const urgentId = generateJobId();
        enqueueJob({
          id: urgentId,
          user: alice,
          type: "enrichment.transform_item",
          pool: "cv_sidecar",
          stage: "transform",
          priority: 100,
          maxAttempts: 1,
          payload: { batchId: batch.jobId, itemId: "item_1", deltaCw: 90 },
        });

        const preemptiveClaim = claimNextJobForPool("cv_sidecar");
        assert.equal(preemptiveClaim?.id, urgentId);
        db.prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(urgentId);

        // First segment claim processes only 1-2 items, yielding before completion
        const segClaim1 = claimNextJobForPool("cv_sidecar");
        assert.equal(segClaim1?.id, jobId);
        const segOutcome1 = await handleEnrichmentImportJob(makeCtx(jobId, alice));
        assert.equal(segOutcome1.outcome, "requeue");
        assert.equal(segOutcome1.stage, "segment");

        // Second segment claim finishes remaining item
        db.prepare(
          "UPDATE jobs SET status = 'queued', stage = 'segment', checkpoint_json = ?, lease_owner = NULL, lease_expires_at_ms = NULL WHERE id = ?"
        ).run(JSON.stringify(segOutcome1.checkpoint || {}), jobId);
        const segClaim2 = claimNextJobForPool("cv_sidecar");
        assert.equal(segClaim2?.id, jobId);
        const segOutcome2 = await handleEnrichmentImportJob(makeCtx(jobId, alice));
        assert.equal(segOutcome2.outcome, "completed");

        const doneBatch = getEnrichmentJob(batch.jobId);
        assert.equal(doneBatch?.status, "awaiting_review");
        assert.equal(doneBatch?.items.length, 3);
        assert.equal(doneBatch?.items.every((it) => it.cardRotated), true);

        // Recover check ensures no false SPOOL_MISSING
        db.prepare(
          "UPDATE jobs SET status = 'completed', checkpoint_json = ? WHERE id = ?"
        ).run(JSON.stringify(segOutcome2.checkpoint || {}), jobId);
        recoverStaleRunningJobs({ isBoot: false });
        assert.equal(getJob(jobId)?.errorCode ?? null, null);
      });
    } finally {
      fetchStub.restore();
      if (prevWorkerUrl === undefined) delete process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
      else process.env.HEIMDALL_ENRICHMENT_WORKER_URL = prevWorkerUrl;
    }
  });

  it("upload.single segments when worker is up and gracefully falls back when worker is down", async () => {
    const prevWorkerUrl = process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
    process.env.HEIMDALL_ENRICHMENT_WORKER_URL = "http://127.0.0.1:9999";
    const fetchStub = stubFetch(async (url) => {
      if (url.endsWith("/segment-and-oklch")) {
        return jsonResponse({
          ok: true,
          segmented: true,
          segmentationMethod: "onnx",
          fgRatio: 0.5,
          cardWidth: 100,
          cardHeight: 100,
          cutoutWidth: 100,
          cutoutHeight: 100,
          cardWebpBase64: TINY_PNG_B64,
          cutoutWebpBase64: TINY_PNG_B64,
          dominantHex: "#FFFFFF",
          oklch: { L: 0.96, C: 0.01, H: 90 },
          undertone: "neutral",
          value: "light",
          swatches: [],
          suggestedColorFamily: "white",
          suggestedPrimaryColor: "White",
        });
      }
      return jsonResponse({ ok: false }, 500);
    });

    try {
      await runWithTenant(alice, async () => {
        // Worker UP (segment directly)
        const upJobId = generateJobId();
        const upSpool = getUploadSpoolDir(upJobId);
        fs.mkdirSync(upSpool, { recursive: true });
        const upAbs = path.join(upSpool, "upload.png");
        fs.writeFileSync(upAbs, TINY_PNG);
        enqueueJob({
          id: upJobId,
          user: alice,
          type: "upload.single",
          pool: "cv_sidecar",
          stage: "segment",
          priority: 100,
          maxAttempts: 1,
          payload: {
            originalFilename: "oxford.png",
            detectedExt: "png",
            detectedMime: "image/png",
            name: "White Oxford",
            category: "shirt",
            subcategory: "oxford_shirt",
            colorFamily: "white",
            autoTag: false,
            runCutout: true,
          },
          checkpoint: { uploadSpool: { relPath: toSpoolRelPath(upAbs) } },
        });
        const upOutcome = await handleUploadSingleJob(makeCtx(upJobId, alice));
        assert.equal(upOutcome.outcome, "completed");
        assert.equal(fs.existsSync(upSpool), false);
        assert.equal((upOutcome.result as { segmented?: boolean })?.segmented, true);
      });
    } finally {
      fetchStub.restore();
    }

    // Worker DOWN + autoTag fallback queues retag_queue entry and cleans spool
    const downStub = stubFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    try {
      await runWithTenant(alice, async () => {
        const downJobId = generateJobId();
        const downSpool = getUploadSpoolDir(downJobId);
        fs.mkdirSync(downSpool, { recursive: true });
        const downAbs = path.join(downSpool, "upload.png");
        fs.writeFileSync(downAbs, TINY_PNG);
        enqueueJob({
          id: downJobId,
          user: alice,
          type: "upload.single",
          pool: "vlm_tagger",
          stage: "tag",
          priority: 100,
          maxAttempts: 1,
          payload: {
            originalFilename: "navy-chino.png",
            detectedExt: "png",
            detectedMime: "image/png",
            autoTag: true,
            runCutout: true,
          },
          checkpoint: { uploadSpool: { relPath: toSpoolRelPath(downAbs) } },
        });

        const tagStep = await handleUploadSingleJob(makeCtx(downJobId, alice));
        assert.equal(tagStep.outcome, "requeue");
        assert.equal(tagStep.stage, "segment");

        const db = getJobsDb();
        db.prepare(
          "UPDATE jobs SET stage = 'segment', pool = 'cv_sidecar', checkpoint_json = ? WHERE id = ?"
        ).run(JSON.stringify(tagStep.checkpoint || {}), downJobId);

        const segStep = await handleUploadSingleJob(makeCtx(downJobId, alice));
        assert.equal(segStep.outcome, "completed");
        assert.equal(fs.existsSync(downSpool), false);
        assert.equal((segStep.result as { segmented?: boolean })?.segmented, false);
        assert.equal((segStep.result as { autoTagged?: boolean })?.autoTagged, false);

        const garments = getAllGarments();
        assert.equal(garments.length, 2);
        const retag = getVisionRetagQueue(alice.slug);
        assert.equal(retag.items.length, 1);
      });
    } finally {
      downStub.restore();
      if (prevWorkerUrl === undefined) delete process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
      else process.env.HEIMDALL_ENRICHMENT_WORKER_URL = prevWorkerUrl;
    }
  });

  it("retag.batch processes 10 queued items as 9 + 1 checkpointed ticks and updates garments cleanly", async () => {
    const prevWorkerUrl = process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
    process.env.HEIMDALL_ENRICHMENT_WORKER_URL = "http://127.0.0.1:9999";
    saveSystemSecretField("geminiApiKey", "test-gemini-key");
    const gCfg = loadGlobalConfig();
    saveGlobalConfig({
      integrations: {
        ...gCfg.integrations,
        imageGen: {
          ...gCfg.integrations.imageGen,
          provider: "gemini_direct",
        },
      },
    });

    let normalizeCalls = 0;
    const fetchStub = stubFetch(async (url, init) => {
      if (url.endsWith("/normalize-batch")) {
        const formData = init?.body as FormData | undefined;
        assert.equal(formData?.get("preserve_order"), "true");
        normalizeCalls += 1;
        const count = 9;
        const items = Array.from({ length: count }, (_, idx) => ({
          itemId: `norm_${idx}`,
          originalFilename: `${String(idx + 1).padStart(2, "0")}_garment_${idx}.png`,
          sheetIndex: 0,
          cellLabel: `#${String(idx + 1).padStart(2, "0")}`,
          capturedAtIso: null,
          deltaFromPrevSec: null,
          width: 100,
          height: 100,
          cardWebpBase64: TINY_PNG_B64,
        }));
        return jsonResponse({
          ok: true,
          totalItems: count,
          items,
          sheets: [
            {
              sheetIndex: 0,
              width: 300,
              height: 300,
              cellLabels: items.map((i) => i.cellLabel),
              itemIds: items.map((i) => i.itemId),
              jpegBase64: TINY_PNG_B64,
            },
          ],
        });
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        const bodyObj = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const promptText = bodyObj.contents?.[0]?.parts?.find((p) => typeof p.text === "string")?.text || "";
        const isSheet = promptText.includes("contact sheet");
        if (isSheet) {
          const tags = Array.from({ length: 9 }, (_, idx) => ({
            cellLabel: `#${String(idx + 1).padStart(2, "0")}`,
            name: `Retagged Shirt ${idx + 1}`,
            category: "shirt",
            subcategory: "oxford_shirt",
            colorFamily: "light_blue",
            primaryColor: "Sky Blue",
            pattern: "solid",
            fabric: "cotton_oxford",
            fitSilhouette: "regular_tailored",
            sleeveType: "long",
            collarType: "button_down",
            careLevel: "low_crease",
            careTrack: "shirt",
            formality: 3,
            warmth: 2,
            rainSafe: true,
            suede: false,
            officeFriendly: true,
          }));
          return jsonResponse({
            candidates: [{ content: { parts: [{ text: JSON.stringify(tags) }] } }],
          });
        }
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      name: "Retagged Shirt 10",
                      category: "shirt",
                      subcategory: "oxford_shirt",
                      colorFamily: "light_blue",
                      primaryColor: "Sky Blue",
                      pattern: "solid",
                      fabric: "cotton_oxford",
                      fitSilhouette: "regular_tailored",
                      sleeveType: "long",
                      collarType: "button_down",
                      careLevel: "low_crease",
                      careTrack: "shirt",
                      formality: 3,
                      warmth: 2,
                      rainSafe: true,
                      suede: false,
                      officeFriendly: true,
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({ ok: false }, 404);
    });

    try {
      await runWithTenant(alice, async () => {
        const garments = Array.from({ length: 10 }, (_, idx) =>
          makeGarment({
            id: `g_rt_${idx}`,
            name: `Old Garment ${idx}`,
            category: "shirt",
            subcategory: "dress_shirt",
            primaryColor: "White",
            colorFamily: "white",
            wearsSinceWash: 4,
            totalWears: 12,
            costEur: 85,
            cardImage: `/api/media/garments/cards/rt_${idx}.png`,
            cutoutImage: `/api/media/garments/cutouts/rt_${idx}.png`,
          })
        );
        insertGarmentsBatch(garments);

        const mediaRoot = path.join(ws.dataDir, "users", alice.slug, "garments", "cards");
        fs.mkdirSync(mediaRoot, { recursive: true });
        for (let idx = 0; idx < 10; idx += 1) {
          fs.writeFileSync(path.join(mediaRoot, `rt_${idx}.png`), TINY_PNG);
        }

        await enqueueRetagItems(
          alice.slug,
          garments.map((g) => ({
            targetType: "committed_garment" as const,
            garmentId: g.id,
            name: g.name,
            currentCategory: g.category,
            currentSubcategory: g.subcategory,
            cardImage: g.cardImage,
            reason: "fallback_test",
          }))
        );

        const retagJobId = generateJobId();
        enqueueJob({
          id: retagJobId,
          user: alice,
          type: "retag.batch",
          pool: "cv_sidecar",
          stage: "prep",
          priority: 40,
          maxAttempts: 2,
          idempotencyKey: "retag:batch",
          payload: { scope: "fallback_queue" },
          checkpoint: { scope: "fallback_queue", tick: 0 },
        });

        const db = getJobsDb();
        // Tick 1 (9 items): prep -> tag
        const prep1 = await handleRetagBatchJob(makeCtx(retagJobId, alice));
        assert.equal(prep1.outcome, "requeue");
        assert.equal(prep1.stage, "tag");
        db.prepare(
          "UPDATE jobs SET stage = 'tag', pool = 'vlm_tagger', checkpoint_json = ? WHERE id = ?"
        ).run(JSON.stringify(prep1.checkpoint || {}), retagJobId);
        const tag1 = await handleRetagBatchJob(makeCtx(retagJobId, alice));
        assert.equal(tag1.outcome, "requeue");
        assert.equal(tag1.stage, "prep");

        // Tick 2 (1 remaining item): prep -> tag -> completed
        db.prepare(
          "UPDATE jobs SET stage = 'prep', pool = 'cv_sidecar', checkpoint_json = ? WHERE id = ?"
        ).run(JSON.stringify(tag1.checkpoint || {}), retagJobId);
        const prep2 = await handleRetagBatchJob(makeCtx(retagJobId, alice));
        assert.equal(prep2.outcome, "requeue");
        assert.equal(prep2.stage, "tag");
        db.prepare(
          "UPDATE jobs SET stage = 'tag', pool = 'vlm_tagger', checkpoint_json = ? WHERE id = ?"
        ).run(JSON.stringify(prep2.checkpoint || {}), retagJobId);
        const tag2 = await handleRetagBatchJob(makeCtx(retagJobId, alice));
        assert.equal(tag2.outcome, "completed");

        cleanupSpoolDir(retagJobId, "jobs");
        assert.equal(normalizeCalls, 1);
        assert.equal(fs.existsSync(getJobSpoolDir(retagJobId)), false);
        assert.equal(getVisionRetagQueue(alice.slug).items.length, 0);
        const updatedGarments = getAllGarments();
        assert.equal(updatedGarments.every((g) => g.colorFamily === "light_blue"), true);
        // Preserved wear counts/cost
        assert.equal(updatedGarments.every((g) => g.totalWears === 12 && g.wearsSinceWash === 4), true);
      });
    } finally {
      fetchStub.restore();
      if (prevWorkerUrl === undefined) delete process.env.HEIMDALL_ENRICHMENT_WORKER_URL;
      else process.env.HEIMDALL_ENRICHMENT_WORKER_URL = prevWorkerUrl;
    }
  });

  it("wakes stopOnWaitingExternal waiters without dropping normal completion waiters", async () => {
    await ws.cleanup();
    ws = createTestWorkspace({ enableJobWorker: true });
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "Password!2026",
      role: "member",
      dailyRenderQuota: 5,
    });

    registerTempHandler("ext.wait_test", async () => ({
      outcome: "waiting_external",
      externalRef: "ext_123",
      nextPollAtMs: Date.now() + 60_000,
      result: { dispatched: true },
    }));

    const { job } = enqueueJob({
      user: alice,
      type: "ext.wait_test",
      pool: "antigravity_rpc",
      stage: "dispatch",
    });

    const regularWait = waitForJob(job.id, { timeoutMs: 10_000 });
    const dispatchWait = await waitForJob(job.id, {
      timeoutMs: 10_000,
      stopOnWaitingExternal: true,
    });
    assert.equal(dispatchWait.status, "waiting_external");
    assert.equal((dispatchWait.result as { dispatched?: boolean })?.dispatched, true);

    registerTempReconciler("ext.wait_test", async () => ({
      outcome: "completed",
      result: { done: true },
    }));
    getJobsDb().prepare("UPDATE jobs SET next_poll_at_ms = ? WHERE id = ?").run(Date.now() - 10, job.id);
    const reconciledCount = await reconcileDueExternalJobsOnce(Date.now());
    assert.equal(reconciledCount, 1);

    const finalJob = await regularWait;
    assert.equal(finalJob.status, "completed");
    assert.equal((finalJob.result as { done?: boolean })?.done, true);
  });

  it("reconcileDueExternalJobsOnce handles due/non-due filtering, concurrency guard, transitions, cancel, disabled user, and boot safety", async () => {
    const db = getJobsDb();
    let resolveInFlight!: () => void;
    let enteredInFlight!: () => void;
    const inFlightGate = new Promise<void>((r) => {
      resolveInFlight = r;
    });
    const inFlightStarted = new Promise<void>((r) => {
      enteredInFlight = r;
    });
    let slowCalls = 0;

    registerTempReconciler("ext.matrix", async (ctx) => {
      const mode = String(ctx.job.payload?.mode || "");
      if (mode === "slow_cancel") {
        slowCalls += 1;
        enteredInFlight();
        await inFlightGate;
        return { outcome: "waiting_external", nextPollAtMs: Date.now() + 5_000 };
      }
      if (mode === "requeue_me") {
        return {
          outcome: "requeue",
          stage: "follow_up",
          pool: "io_local",
          checkpoint: { step: 2 },
        };
      }
      if (mode === "pause_me") {
        throw new PauseJobError("External quota paused", { code: "QUOTA_PAUSED" });
      }
      if (mode === "fail_me") {
        throw new FatalJobError("External fatal failure", { code: "EXT_FATAL" });
      }
      return { outcome: "completed", result: { ok: true } };
    });

    const now = Date.now();
    const mkExtJob = (idSuffix: string, mode: string, dueOffsetMs: number, opts?: { credit?: boolean; user?: AuthUser }) => {
      const targetUser = opts?.user || alice;
      const { job } = enqueueJob({
        user: targetUser,
        type: "ext.matrix",
        pool: "antigravity_rpc",
        stage: "wait",
        payload: { mode },
        checkpoint: opts?.credit
          ? { reservedCreditDate: new Date().toISOString().slice(0, 10), creditSource: "shared" }
          : {},
      });
      db.prepare(
        "UPDATE jobs SET status = 'waiting_external', external_ref = ?, next_poll_at_ms = ? WHERE id = ?"
      ).run(`ext_${idSuffix}`, now + dueOffsetMs, job.id);
      return job.id;
    };

    // Future non-due job should stay waiting_external untouched
    const futureId = mkExtJob("future", "complete_me", 60_000);
    const requeueId = mkExtJob("req", "requeue_me", -500);
    const pauseId = mkExtJob("pause", "pause_me", -400);
    assert.equal(tryReserveRenderCredit(alice.id, "shared", 5).reserved, true);
    assert.equal(tryReserveRenderCredit(bob.id, "shared", 5).reserved, true);
    const failId = mkExtJob("fail", "fail_me", -300, { credit: true });
    const inactiveId = mkExtJob("inactive", "complete_me", -200, { credit: true, user: bob });
    updateUserAdminFields(bob.id, { status: "disabled" });

    assert.equal(hasExternalJobReconciler("ext.matrix"), true);
    const sweepCount = await reconcileDueExternalJobsOnce(now);
    assert.equal(sweepCount, 4);

    assert.equal(getJob(futureId)?.status, "waiting_external");
    assert.equal(getJob(requeueId)?.status, "queued");
    assert.equal(getJob(requeueId)?.stage, "follow_up");
    assert.equal(getJob(requeueId)?.pool, "io_local");
    assert.equal(getJob(pauseId)?.status, "paused");
    assert.equal(getJob(failId)?.status, "failed");
    assert.equal(getJob(failId)?.errorCode, "EXT_FATAL");
    assert.equal(getJob(inactiveId)?.status, "cancelled");
    assert.equal(getJob(inactiveId)?.errorCode, "USER_INACTIVE");
    // Credits reserved for failId and inactiveId should be refunded cleanly
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);
    assert.equal(getTodayRenderUsage(bob.id).sharedCount, 0);

    // Boot recovery leaves future waiting_external intact
    recoverStaleRunningJobs({ isBoot: true });
    assert.equal(getJob(futureId)?.status, "waiting_external");

    // Concurrency guard + cancel_requested mid-reconcile + shutdownJobScheduler wait
    const slowId = mkExtJob("slow", "slow_cancel", -100);
    const sweepPromise = reconcileDueExternalJobsOnce(Date.now());
    await inFlightStarted;
    // Overlapping sweep must skip slowId while in-flight
    const overlapCount = await reconcileDueExternalJobsOnce(Date.now());
    assert.equal(overlapCount, 0);
    assert.equal(slowCalls, 1);

    // Cancel slowId directly via cancelJob and verify concurrent reconcile CAS guard preserves cancelled
    cancelJob(slowId, { userSlug: alice.slug });
    const shutdownPromise = shutdownJobScheduler(5_000);
    resolveInFlight();
    await sweepPromise;
    await shutdownPromise;
    assert.equal(getJob(slowId)?.status, "cancelled");

    // Also verify cancel_requested=1 set on waiting_external mid-reconcile transitions cleanly without overwriting
    const midCancelId = mkExtJob("midcancel", "complete_me", -50);
    db.prepare("UPDATE jobs SET cancel_requested = 1 WHERE id = ?").run(midCancelId);
    await reconcileDueExternalJobsOnce(Date.now());
    assert.equal(getJob(midCancelId)?.status, "cancelled");
  });

  it("handles logs.backfill and logs.prune job handlers directly", async () => {
    await runWithTenant(alice, async () => {
      // logs.prune
      const pruneJob = enqueueJob({
        user: alice,
        type: "logs.prune",
        pool: "io_local",
        stage: "prune",
        priority: 20,
        payload: { retentionDays: 7 },
      }).job;
      const pruneOut = await handleLogsPruneJob(makeCtx(pruneJob.id, alice));
      assert.equal(pruneOut.outcome, "completed");
      assert.equal((pruneOut.result as { ok?: boolean })?.ok, true);
    });

    // logs.backfill success & template failure
    const gCfg = loadGlobalConfig();
    saveGlobalConfig({
      ...gCfg,
      logging: {
        ...gCfg.logging,
        opensearch: {
          ...gCfg.logging.opensearch,
          enabled: true,
          url: "http://127.0.0.1:9200",
        },
      },
    });
    const http = (await import("node:http")).default;
    const { EventEmitter } = await import("node:events");
    type HttpRequestFn = typeof http.request;
    type HttpIncomingMessage = import("node:http").IncomingMessage;
    type HttpRequestOptions = import("node:http").RequestOptions;
    type HttpClientRequest = import("node:http").ClientRequest;
    const makeOsHttpStub = (mode: "ok" | "fail") => {
      const origReq = http.request;
      (http as unknown as { request: HttpRequestFn }).request = ((...args: unknown[]) => {
        const first = args[0] as string | URL | HttpRequestOptions;
        const second = args[1];
        const third = args[2];
        const cb = (typeof second === "function" ? second : third) as
          | ((res: HttpIncomingMessage) => void)
          | undefined;
        const opts = (
          typeof second === "object" && second !== null
            ? second
            : typeof first === "object" && !(first instanceof URL)
              ? first
              : {}
        ) as HttpRequestOptions;
        const reqPath =
          typeof first === "string"
            ? new URL(first).pathname
            : first instanceof URL
              ? first.pathname
              : String(opts.path || "");
        const reqEmitter = new EventEmitter() as InstanceType<typeof EventEmitter> & {
          setTimeout: () => typeof reqEmitter;
          write: () => boolean;
          end: () => typeof reqEmitter;
          destroy: () => typeof reqEmitter;
        };
        reqEmitter.setTimeout = () => reqEmitter;
        reqEmitter.write = () => true;
        reqEmitter.destroy = () => reqEmitter;
        reqEmitter.end = () => {
          queueMicrotask(() => {
            const resEmitter = new EventEmitter() as HttpIncomingMessage;
            resEmitter.statusCode = mode === "fail" ? 500 : 200;
            const body =
              mode === "fail"
                ? JSON.stringify({ error: "boom" })
                : reqPath.includes("_index_template")
                  ? JSON.stringify({ acknowledged: true })
                  : reqPath.includes("_bulk")
                    ? JSON.stringify({ errors: false, items: [] })
                    : JSON.stringify({ ok: true });
            cb?.(resEmitter);
            resEmitter.emit("data", Buffer.from(body, "utf8"));
            resEmitter.emit("end");
          });
          return reqEmitter;
        };
        return reqEmitter as unknown as HttpClientRequest;
      }) as HttpRequestFn;
      return {
        restore: () => {
          (http as unknown as { request: HttpRequestFn }).request = origReq;
        },
      };
    };

    const okStub = makeOsHttpStub("ok");
    try {
      const bfOkJob = enqueueJob({
        user: alice,
        type: "logs.backfill",
        pool: "io_local",
        stage: "backfill",
        priority: 20,
        payload: {},
      }).job;
      const bfOkOut = await runWithTenant(alice, () =>
        handleLogsBackfillJob(makeCtx(bfOkJob.id, alice))
      );
      assert.equal(bfOkOut.outcome, "completed");
    } finally {
      okStub.restore();
    }

    const failStub = makeOsHttpStub("fail");
    try {
      const bfFailJob = enqueueJob({
        user: alice,
        type: "logs.backfill",
        pool: "io_local",
        stage: "backfill",
        priority: 20,
        payload: {},
      }).job;
      await assert.rejects(
        () => runWithTenant(alice, () => handleLogsBackfillJob(makeCtx(bfFailJob.id, alice))),
        (err: unknown) => err instanceof FatalJobError && err.code === "OPENSEARCH_TEMPLATE_FAILED"
      );
    } finally {
      failStub.restore();
    }
  });

  it("formats queued and terminal log backfill job notifications deterministically", () => {
    assert.equal(isActiveJobStatus("queued"), true);
    assert.equal(isActiveJobStatus("running"), true);
    assert.equal(isActiveJobStatus("waiting_external"), true);
    assert.equal(isActiveJobStatus("completed"), false);
    assert.equal(isActiveJobStatus("paused"), false);

    assert.equal(isTerminalOrPausedJobStatus("completed"), true);
    assert.equal(isTerminalOrPausedJobStatus("failed"), true);
    assert.equal(isTerminalOrPausedJobStatus("cancelled"), true);
    assert.equal(isTerminalOrPausedJobStatus("paused"), true);
    assert.equal(isTerminalOrPausedJobStatus("running"), false);

    const queuedNew = formatLogBackfillQueuedNotice({
      jobId: "job_bf_1",
      deduplicated: false,
      date: "2026-12-18",
    });
    assert.equal(queuedNew.ticketTone, "queued");
    assert.equal(queuedNew.diagTone, "queued");
    assert.equal(queuedNew.title, "OPENSEARCH BACKFILL QUEUED");
    assert.match(queuedNew.message, /2026-12-18/);
    assert.match(queuedNew.detail, /job_bf_1/);

    const queuedDup = formatLogBackfillQueuedNotice({ deduplicated: true });
    assert.equal(queuedDup.title, "OPENSEARCH BACKFILL ALREADY QUEUED");
    assert.match(queuedDup.message, /latest local logs/);

    const baseJob: PublicJobSummary = {
      id: "job_bf_test",
      userId: "u1",
      userSlug: "alice",
      type: "logs.backfill",
      pool: "io_local",
      stage: "backfill",
      priority: 20,
      status: "completed",
      idempotencyKey: "logs:backfill:latest",
      result: { ok: true, indexed: 12, failed: 0, total: 12 },
      progressDone: 12,
      progressTotal: 12,
      progressLabel: "Backfilled 12 log event(s)",
      attempts: 1,
      maxAttempts: 3,
      runAfterMs: 1000,
      leaseExpiresAtMs: null,
      nextPollAtMs: null,
      cancelRequested: false,
      errorCode: null,
      errorMessage: null,
      traceId: "tr_bf_1",
      createdAtMs: 1000,
      updatedAtMs: 2500,
      startedAtMs: 1200,
      finishedAtMs: 2500,
      refundState: "none",
      refundOutcome: null,
      refundAttempts: 0,
    };

    const doneMany = formatLogBackfillJobOutcome(baseJob);
    assert.equal(doneMany.ticketTone, "done");
    assert.equal(doneMany.diagTone, "ok");
    assert.equal(doneMany.title, "BACKFILLED 12 LOG EVENTS TO OPENSEARCH");
    assert.equal(doneMany.durationMs, 1300);

    const doneOne = formatLogBackfillJobOutcome({
      ...baseJob,
      result: { ok: true, indexed: 1, failed: 0, total: 1 },
    });
    assert.equal(doneOne.title, "BACKFILLED 1 LOG EVENT TO OPENSEARCH");
    assert.match(doneOne.message, /1 log event\b/);

    const doneZero = formatLogBackfillJobOutcome({
      ...baseJob,
      result: { ok: true, indexed: 0, failed: 0, total: 0 },
    });
    assert.equal(doneZero.title, "BACKFILLED 0 LOG EVENTS TO OPENSEARCH");
    assert.match(doneZero.message, /0 local log events/);

    const partialWarn = formatLogBackfillJobOutcome({
      ...baseJob,
      result: { ok: false, indexed: 4, failed: 2, error: "Bulk partial failure" },
    });
    assert.equal(partialWarn.ticketTone, "warn");
    assert.equal(partialWarn.diagTone, "warn");
    assert.equal(partialWarn.title, "BACKFILL INCOMPLETE (4 INDEXED, 2 FAILED)");
    assert.equal(partialWarn.detail, "Bulk partial failure");

    const tplFail = formatLogBackfillJobOutcome({
      ...baseJob,
      status: "failed",
      result: null,
      errorCode: "OPENSEARCH_TEMPLATE_FAILED",
      errorMessage: "Cluster refused connection",
    });
    assert.equal(tplFail.ticketTone, "fault");
    assert.equal(tplFail.diagTone, "error");
    assert.equal(tplFail.title, "OPENSEARCH TEMPLATE INIT FAILED");
    assert.equal(tplFail.message, "Cluster refused connection");

    const genericFail = formatLogBackfillJobOutcome({
      ...baseJob,
      status: "failed",
      result: null,
      errorCode: "UNHANDLED_ERROR",
      errorMessage: null,
    });
    assert.equal(genericFail.title, "OPENSEARCH BACKFILL FAILED");

    const cancelled = formatLogBackfillJobOutcome({
      ...baseJob,
      status: "cancelled",
      result: null,
      errorMessage: "Stopped by admin",
    });
    assert.equal(cancelled.ticketTone, "warn");
    assert.equal(cancelled.diagTone, "warn");
    assert.equal(cancelled.title, "OPENSEARCH BACKFILL CANCELLED");
    assert.equal(cancelled.detail, "Stopped by admin");

    const paused = formatLogBackfillJobOutcome({
      ...baseJob,
      status: "paused",
      result: null,
      errorMessage: "Paused manually",
    });
    assert.equal(paused.ticketTone, "warn");
    assert.equal(paused.diagTone, "warn");
    assert.equal(paused.title, "OPENSEARCH BACKFILL PAUSED");
    assert.equal(paused.message, "Paused manually");
  });
});

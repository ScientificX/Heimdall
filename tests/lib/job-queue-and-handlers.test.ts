import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "../helpers/env";
import { makeGarment, makeMinimalPng, makeMinimalWebp, makeValidPng } from "../helpers/fixtures";
import {
  createUser,
  getTodayRenderUsage,
  tryReserveRenderCredit,
  updateUserAdminFields,
} from "@/lib/auth";
import {
  buildBakeQueueItem,
  clearBakeQueue,
  getBakeQueue,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "@/lib/bake-queue";
import { loadConfig, loadGlobalConfig, saveConfig, saveGlobalConfig, saveSystemSecretField } from "@/lib/config";
import { getAllLookbooks, insertGarmentsBatch, saveLookbookEntry } from "@/lib/db";
import {
  handleBakeQueueFlushJob,
  handleLookbookRenderJob,
  registerDefaultJobHandlers,
} from "@/lib/job-handlers";
import {
  assertSpoolBudget,
  cleanupSpoolDir,
  enqueueAndWait,
  enqueueJob,
  FatalJobError,
  findMissingSpoolPaths,
  getJob,
  getJobsDb,
  getJobSpoolDir,
  getPoolStats,
  getSpoolUsageBytes,
  getUploadSpoolDir,
  hasJobHandler,
  JOB_ID_RE,
  JOB_POOLS,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  listJobs,
  PauseJobError,
  pruneTerminalJobsAndSpools,
  recoverStaleRunningJobs,
  registerJobHandler,
  resolveSpoolRelPath,
  resumeJob,
  retryJob,
  toPublicJobSummary,
  toSpoolRelPath,
  unregisterJobHandler,
  waitForJob,
  cancelJob,
  type JobHandlerContext,
} from "@/lib/job-queue";
import { getMediaStore } from "@/lib/media-store";
import { runWithTenant } from "@/lib/tenant-context";
import type { AuthUser } from "@/lib/types";

describe("job-queue, job-handlers, and bake-queue", () => {
  let ws: TestWorkspace;
  let alice: AuthUser;
  let bob: AuthUser;
  const customHandlers: string[] = [];

  function registerTempHandler(
    type: string,
    fn: (ctx: JobHandlerContext) => ReturnType<Parameters<typeof registerJobHandler>[1]>
  ) {
    customHandlers.push(type);
    registerJobHandler(type, fn);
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
    unregisterJobHandler("lookbook.render");
    unregisterJobHandler("bake_queue.flush");
    unregisterJobHandler("triptych.run");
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
    registerDefaultJobHandlers();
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

      const makeCtx = (job: typeof dummyJob): JobHandlerContext => ({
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
      });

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
      const { computeOutfitHash, buildSemanticKey } = await import("@/lib/engine");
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

      const { selectBackdrop } = await import("@/lib/lookbook-prompts");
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

      const { planBakeQueuePacking } = await import("@/lib/triptych-baker");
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

      const makeRunner = (job: ReturnType<typeof enqueueJob>["job"]): JobHandlerContext => ({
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
      });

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
        if (r1.outcome === "requeue") flushJob.checkpoint = r1.checkpoint!;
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
});

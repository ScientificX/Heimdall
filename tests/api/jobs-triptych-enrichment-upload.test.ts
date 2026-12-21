import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  clearHeimdallGlobals,
  createTestWorkspace,
  extractSessionCookie,
  jsonResponse,
  makeJsonRequest,
  makeRequest,
  stubFetch,
  type TestWorkspace,
} from "@/../tests/helpers/env";
import { makeMenswearWardrobe, makeMinimalZip, makeValidPng } from "@/../tests/helpers/fixtures";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { GET as enrichmentGET, POST as enrichmentPOST } from "@/app/api/enrichment/route";
import { POST as jobActionPOST } from "@/app/api/jobs/[id]/route";
import { GET as jobsGET } from "@/app/api/jobs/route";
import { DELETE as profilePhotoDELETE, POST as profilePhotoPOST } from "@/app/api/profile/photo/route";
import { GET as stateGET } from "@/app/api/state/route";
import { GET as triptychGET, POST as triptychPOST } from "@/app/api/triptych/route";
import { POST as uploadPOST } from "@/app/api/upload/route";
import { createUser } from "@/lib/core/auth";
import { insertGarmentsBatch } from "@/lib/db";
import { loadConfig, loadGlobalConfig, saveConfig, saveGlobalConfig, saveSystemSecretField } from "@/lib/core/config";
import { enqueueJob, getJobsDb } from "@/lib/jobs/queue";
import { getMediaStore } from "@/lib/core/media-store";
import { buildTenantMediaUrl } from "@/shared/media-url";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { AuthUser } from "@/types";

describe("API routes: jobs, triptych, enrichment, upload, and profile/photo", () => {
  let ws: TestWorkspace;
  let boss: AuthUser;
  let alice: AuthUser;
  let bossCookie: string;
  let aliceCookie: string;
  let fetchStub: ReturnType<typeof stubFetch> | null = null;

  beforeEach(async () => {
    ws = createTestWorkspace();
    boss = createUser({
      slug: "boss",
      displayName: "Boss",
      password: "BossPassword!2026",
      role: "admin",
      dailyRenderQuota: 10,
    });
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    bossCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" }))
    )!;
    aliceCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" }))
    )!;
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    await ws.cleanup();
  });

  it("handles GET /api/jobs and POST /api/jobs/[id] with RBAC and tenant scoping", async () => {
    assert.equal((await jobsGET(makeRequest("/api/jobs"))).status, 401);
    assert.equal((await jobsGET(makeRequest("/api/jobs?scope=all", { cookie: aliceCookie }))).status, 403);
    assert.equal((await jobsGET(makeRequest("/api/jobs?status=bogus", { cookie: aliceCookie }))).status, 400);

    const aJob = enqueueJob({ user: alice, type: "t.job", pool: "io_local" }).job;
    const bJob = enqueueJob({ user: boss, type: "t.job", pool: "io_local" }).job;

    const listAlice = await (await jobsGET(makeRequest("/api/jobs?status=active", { cookie: aliceCookie }))).json();
    assert.equal(listAlice.jobs.length, 1);
    assert.equal(listAlice.jobs[0].id, aJob.id);

    const listAllBoss = await (await jobsGET(makeRequest("/api/jobs?scope=all", { cookie: bossCookie }))).json();
    assert.equal(listAllBoss.jobs.length, 2);

    assert.equal(
      (await jobActionPOST(makeJsonRequest(`/api/jobs/${aJob.id}`, { action: "cancel" }), {
        params: Promise.resolve({ id: aJob.id }),
      })).status,
      401
    );
    assert.equal(
      (await jobActionPOST(makeJsonRequest("/api/jobs/bad/id", { action: "cancel" }, { cookie: aliceCookie }), {
        params: Promise.resolve({ id: "bad/id" }),
      })).status,
      404
    );
    // Cross-tenant isolation
    assert.equal(
      (await jobActionPOST(makeJsonRequest(`/api/jobs/${bJob.id}`, { action: "cancel" }, { cookie: aliceCookie }), {
        params: Promise.resolve({ id: bJob.id }),
      })).status,
      404
    );
    assert.equal(
      (await jobActionPOST(makeJsonRequest(`/api/jobs/${aJob.id}`, [], { cookie: aliceCookie }), {
        params: Promise.resolve({ id: aJob.id }),
      })).status,
      400
    );
    assert.equal(
      (await jobActionPOST(makeJsonRequest(`/api/jobs/${aJob.id}`, { action: "bogus" }, { cookie: aliceCookie }), {
        params: Promise.resolve({ id: aJob.id }),
      })).status,
      400
    );

    const cancelOk = await jobActionPOST(
      makeJsonRequest(`/api/jobs/${aJob.id}`, { action: "cancel" }, { cookie: aliceCookie }),
      { params: Promise.resolve({ id: aJob.id }) }
    );
    assert.equal((await cancelOk.json()).cancelled, true);

    assert.equal(
      (await jobActionPOST(makeJsonRequest(`/api/jobs/${aJob.id}`, { action: "resume" }, { cookie: aliceCookie }), {
        params: Promise.resolve({ id: aJob.id }),
      })).status,
      409
    );

    getJobsDb().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(bJob.id);
    const retried = await jobActionPOST(
      makeJsonRequest(`/api/jobs/${bJob.id}`, { action: "retry" }, { cookie: bossCookie }),
      { params: Promise.resolve({ id: bJob.id }) }
    );
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).transitioned, true);

    // A terminal job with a pending refund is still surfaced by status=active
    // and cannot be retried while its credit settlement is stuck.
    const pJob = enqueueJob({ user: alice, type: "t.pending_refund", pool: "io_local" }).job;
    getJobsDb()
      .prepare(
        `UPDATE jobs
         SET status = 'failed', refund_state = 'pending', reservation_key = 'resv:api_pending:1'
         WHERE id = ?`
      )
      .run(pJob.id);
    const activeWithPending = await (
      await jobsGET(makeRequest("/api/jobs?status=active", { cookie: aliceCookie }))
    ).json();
    assert.equal(activeWithPending.jobs.some((j: { id: string }) => j.id === pJob.id), true);
    assert.equal(
      activeWithPending.jobs.find((j: { id: string }) => j.id === pJob.id).refundState,
      "pending"
    );

    const renderCreditsModule = require("@/lib/core/auth/render-credits") as Record<string, unknown>;
    const originalRefund = renderCreditsModule.refundRenderCreditByKey;
    renderCreditsModule.refundRenderCreditByKey = () => {
      throw new Error("users.db busy");
    };
    try {
      const blockedRetry = await jobActionPOST(
        makeJsonRequest(`/api/jobs/${pJob.id}`, { action: "retry" }, { cookie: aliceCookie }),
        { params: Promise.resolve({ id: pJob.id }) }
      );
      assert.equal(blockedRetry.status, 409);
    } finally {
      renderCreditsModule.refundRenderCreditByKey = originalRefund;
    }
  });

  it("handles GET/POST /api/triptych including abort 499, resume conflicts, and malformed JSON bugs", async () => {
    let workerOk = true;
    fetchStub = stubFetch((url) => {
      if (url.endsWith("/health")) {
        return workerOk
          ? jsonResponse({ ok: true, status: "ok", onnxLoaded: true })
          : jsonResponse({ ok: false }, 503);
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });

    assert.equal((await triptychGET(makeRequest("/api/triptych"))).status, 401);

    const ac = new AbortController();
    ac.abort();
    const abortedRes = await triptychGET(
      makeRequest("/api/triptych", { cookie: aliceCookie, signal: ac.signal })
    );
    assert.equal(abortedRes.status, 499);

    const getRes = await triptychGET(makeRequest("/api/triptych?preview=0", { cookie: aliceCookie }));
    assert.equal(getRes.status, 200);
    const getInitialJson = await getRes.json();
    assert.equal(getInitialJson.preview, null);
    assert.equal(getInitialJson.canPackBakeQueue, false);

    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "preview", tripletCount: 1 }, { cookie: aliceCookie }))).status,
      200
    );
    // Missing profile ref
    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "start" }, { cookie: aliceCookie }))).status,
      400
    );
    // Insufficient outfits when mannequin mode used on empty closet
    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "start", useProfileRef: false }, { cookie: aliceCookie }))).status,
      400
    );

    runWithTenant(alice, () => insertGarmentsBatch(makeMenswearWardrobe()));
    const startedRes = await triptychPOST(
      makeJsonRequest("/api/triptych", { action: "start", tripletCount: 1, useProfileRef: false }, { cookie: aliceCookie })
    );
    assert.equal(startedRes.status, 202);
    const createdJobId = (await startedRes.json()).job.jobId;

    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "bake_queue_triplet", useProfileRef: false }, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "resume", jobId: "nonexistent_99" }, { cookie: aliceCookie }))).status,
      404
    );

    const jdb = getJobsDb();
    jdb.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(createdJobId);
    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "resume", jobId: createdJobId }, { cookie: aliceCookie }))).status,
      409
    );

    jdb.prepare("UPDATE jobs SET status = 'paused' WHERE id = ?").run(createdJobId);
    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "resume", jobId: createdJobId }, { cookie: aliceCookie }))).status,
      202
    );

    assert.equal(
      (await triptychPOST(makeJsonRequest("/api/triptych", { action: "bad_action" }, { cookie: aliceCookie }))).status,
      400
    );

    // TODO(bug): invalid JSON silently falls back to {} -> action "start" (400 missing profile photo),
    // and JSON "null" throws TypeError outside try/catch.
    const badJsonRes = await triptychPOST(
      makeRequest("/api/triptych", {
        method: "POST",
        cookie: aliceCookie,
        headers: { "content-type": "application/json" },
        body: "{bad",
      })
    );
    assert.equal(badJsonRes.status, 400);
    assert.match((await badJsonRes.json()).error, /likeness reference photo/i);

    await assert.rejects(
      () => triptychPOST(makeJsonRequest("/api/triptych", null, { cookie: aliceCookie })),
      TypeError
    );

    // Enable live gen + gemini-3.1-flash-image + profile ref -> canPackBakeQueue flips true, then false when worker is down
    const store = getMediaStore();
    await store.putObject("alice", "reference/profile_ref.jpg", makeValidPng(24, 24), "image/png");
    saveSystemSecretField("geminiApiKey", "AIza_triptych_pack_get");
    saveGlobalConfig({
      ...loadGlobalConfig(),
      integrations: {
        ...loadGlobalConfig().integrations,
        imageGen: { ...loadGlobalConfig().integrations.imageGen, provider: "gemini_direct", model: "gemini-3.1-flash-image" },
      },
    });
    runWithTenant(alice, () => {
      saveConfig({ features: { ...loadConfig().features, liveLookbookGeneration: true } });
    });
    const packEligibleJson = await (await triptychGET(makeRequest("/api/triptych?preview=0", { cookie: aliceCookie }))).json();
    assert.equal(packEligibleJson.canPackBakeQueue, true);

    workerOk = false;
    clearHeimdallGlobals();
    const workerDownJson = await (await triptychGET(makeRequest("/api/triptych?preview=0", { cookie: aliceCookie }))).json();
    assert.equal(workerDownJson.canPackBakeQueue, false);
    workerOk = true;
    clearHeimdallGlobals();
  });

  it("handles GET/POST /api/enrichment, POST /api/upload, and /api/profile/photo", async () => {
    await ws.cleanup();
    ws = createTestWorkspace({ enableJobWorker: true });
    boss = createUser({
      slug: "boss",
      displayName: "Boss",
      password: "BossPassword!2026",
      role: "admin",
      dailyRenderQuota: 10,
    });
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    bossCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" }))
    )!;
    aliceCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" }))
    )!;

    const pngBuf = makeValidPng(24, 24);
    const pngB64 = pngBuf.toString("base64");

    fetchStub = stubFetch((url) => {
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, status: "ok", onnxLoaded: true });
      }
      if (url.endsWith("/normalize-batch")) {
        return jsonResponse({
          ok: true,
          totalItems: 1,
          items: [
            {
              itemId: "item_1",
              originalFilename: "oxford.png",
              sheetIndex: 0,
              cellLabel: "#01",
              capturedAtIso: null,
              deltaFromPrevSec: null,
              width: 24,
              height: 24,
              cardWebpBase64: pngB64,
            },
          ],
          sheets: [
            {
              sheetIndex: 0,
              width: 300,
              height: 300,
              cellLabels: ["#01"],
              itemIds: ["item_1"],
              jpegBase64: pngB64,
            },
          ],
        });
      }
      if (url.endsWith("/segment-and-oklch")) {
        return jsonResponse({
          ok: true,
          segmented: true,
          segmentationMethod: "onnx",
          fgRatio: 0.6,
          cardWidth: 24,
          cardHeight: 24,
          cutoutWidth: 24,
          cutoutHeight: 24,
          cardWebpBase64: pngB64,
          cutoutWebpBase64: pngB64,
          dominantHex: "#9bc1e6",
          oklch: { L: 0.78, C: 0.06, H: 245 },
          undertone: "cool",
          value: "light",
          swatches: [],
          suggestedColorFamily: "light_blue",
          suggestedPrimaryColor: "light blue",
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });

    // /api/enrichment auth & GET ([M-07] workerUrl hidden from non-admins, shown to admins)
    assert.equal((await enrichmentGET(makeRequest("/api/enrichment"))).status, 401);
    const eGet = await enrichmentGET(makeRequest("/api/enrichment", { cookie: aliceCookie }));
    assert.equal(eGet.status, 200);
    const eGetJson = await eGet.json();
    assert.equal(eGetJson.workerHealth.ok, true);
    assert.equal(eGetJson.workerHealth.workerUrl, undefined);

    const eGetBoss = await (await enrichmentGET(makeRequest("/api/enrichment", { cookie: bossCookie }))).json();
    assert.ok(eGetBoss.workerHealth.workerUrl);

    // [M-07] GET /api/triptych also strips workerUrl for non-admins
    const tGetMember = await (await triptychGET(makeRequest("/api/triptych?preview=0", { cookie: aliceCookie }))).json();
    assert.equal(tGetMember.workerHealth.workerUrl, undefined);
    const tGetBoss = await (await triptychGET(makeRequest("/api/triptych?preview=0", { cookie: bossCookie }))).json();
    assert.ok(tGetBoss.workerHealth.workerUrl);

    // [H-03] Overlong x-heimdall-trace-id is rejected and replaced with clean generated traceId
    const badTraceRes = await enrichmentGET(
      makeRequest("/api/enrichment", {
        cookie: aliceCookie,
        headers: { "x-heimdall-trace-id": "BAD/TRACE/" + "x".repeat(200) },
      })
    );
    const returnedTrace = badTraceRes.headers.get("x-heimdall-trace-id") || "";
    assert.match(returnedTrace, /^tr_/);

    // Oversized Content-Length (> 300 MB) returns 413 cleanly before parsing FormData
    const tooBigForm = new FormData();
    const resTooBig = await enrichmentPOST(
      makeRequest("/api/enrichment", {
        method: "POST",
        cookie: aliceCookie,
        headers: { "content-length": String(350 * 1024 * 1024) },
        body: tooBigForm,
      })
    );
    assert.equal(resTooBig.status, 413);

    // Multipart rejections
    const emptyForm = new FormData();
    assert.equal(
      (await enrichmentPOST(makeRequest("/api/enrichment", { method: "POST", cookie: aliceCookie, body: emptyForm }))).status,
      400
    );

    const badZipForm = new FormData();
    badZipForm.append("zip", new File([new Uint8Array(Buffer.from("NOT_A_ZIP"))], "bad.zip", { type: "application/zip" }));
    assert.equal(
      (await enrichmentPOST(makeRequest("/api/enrichment", { method: "POST", cookie: aliceCookie, body: badZipForm }))).status,
      400
    );

    const badImgForm = new FormData();
    badImgForm.append("files", new File([new Uint8Array(Buffer.from("<svg/>"))], "bad.svg", { type: "image/svg+xml" }));
    assert.equal(
      (await enrichmentPOST(makeRequest("/api/enrichment", { method: "POST", cookie: aliceCookie, body: badImgForm }))).status,
      400
    );

    // Valid ZIP multipart + async default (202) and sync=1 (200)
    const asyncZipForm = new FormData();
    asyncZipForm.append(
      "zip",
      new File([new Uint8Array(makeMinimalZip([{ name: "async.png", content: pngBuf }]))], "async.zip", {
        type: "application/zip",
      })
    );
    asyncZipForm.append("enableVlm", "0");
    const eAsync = await enrichmentPOST(
      makeRequest("/api/enrichment", { method: "POST", cookie: aliceCookie, body: asyncZipForm })
    );
    assert.equal(eAsync.status, 202);
    const asyncJson = await eAsync.json();
    assert.equal(asyncJson.async, true);
    assert.ok(asyncJson.queueJob?.id);
    // Clean up async batch after verifying 202
    await new Promise((r) => setTimeout(r, 100));
    await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "delete_job", jobId: asyncJson.job.jobId }, { cookie: aliceCookie }));

    const okZipForm = new FormData();
    okZipForm.append(
      "zip",
      new File([new Uint8Array(makeMinimalZip([{ name: "oxford.png", content: pngBuf }]))], "ok.zip", {
        type: "application/zip",
      })
    );
    okZipForm.append("enableVlm", "0");
    okZipForm.append("sync", "1");
    const eCreated = await enrichmentPOST(
      makeRequest("/api/enrichment", { method: "POST", cookie: aliceCookie, body: okZipForm })
    );
    assert.equal(eCreated.status, 200);
    const createdJobId = (await eCreated.json()).job.jobId;

    // Cross-tenant isolation: Boss cannot mutate/resume/commit Alice's batch
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "commit_job", jobId: createdJobId }, { cookie: bossCookie }))).status,
      404
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "retag_job", jobId: createdJobId }, { cookie: bossCookie }))).status,
      404
    );
    // retag_job and resume_job default to 202 async
    const retagAsync = await enrichmentPOST(
      makeJsonRequest("/api/enrichment", { action: "retag_job", jobId: createdJobId }, { cookie: aliceCookie })
    );
    assert.equal(retagAsync.status, 202);
    await new Promise((r) => setTimeout(r, 60));

    const resumeAsync = await enrichmentPOST(
      makeJsonRequest("/api/enrichment", { action: "resume_job", jobId: createdJobId }, { cookie: aliceCookie })
    );
    assert.equal(resumeAsync.status, 202);
    // Wait briefly until resume job settles back to awaiting_review before commit
    for (let i = 0; i < 25; i++) {
      const state = await (await enrichmentGET(makeRequest("/api/enrichment", { cookie: aliceCookie }))).json();
      const found = state.jobs.find((j: { jobId: string }) => j.jobId === createdJobId);
      if (found?.status === "awaiting_review") break;
      await new Promise((r) => setTimeout(r, 40));
    }

    // Enrichment JSON actions
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "update_item" }, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "rotate_item", jobId: createdJobId, itemId: "item_1", deltaCw: 45 }, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "update_item", jobId: createdJobId, itemId: "item_1", patch: { name: "Updated Oxford" } }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "enqueue_retag_scope", scope: "fallback_queue" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "remove_retag_queue_item", clearAll: true }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "commit_job", jobId: createdJobId }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "delete_job", jobId: createdJobId }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await enrichmentPOST(makeJsonRequest("/api/enrichment", { action: "bogus", jobId: "x" }, { cookie: aliceCookie }))).status,
      400
    );

    // /api/upload
    assert.equal((await uploadPOST(makeRequest("/api/upload", { method: "POST" }))).status, 401);
    assert.equal(
      (await uploadPOST(makeRequest("/api/upload", { method: "POST", cookie: aliceCookie, body: new FormData() }))).status,
      400
    );
    const badUp = new FormData();
    badUp.append("file", new File([new Uint8Array(Buffer.from("<svg/>"))], "x.svg", { type: "image/svg+xml" }));
    assert.equal(
      (await uploadPOST(makeRequest("/api/upload", { method: "POST", cookie: aliceCookie, body: badUp }))).status,
      400
    );

    const okUp = new FormData();
    okUp.append("file", new File([new Uint8Array(pngBuf)], "shirt.png", { type: "image/png" }));
    okUp.append("name", "Uploaded Poplin");
    okUp.append("category", "shirt");
    okUp.append("runCutout", "0");
    const upRes = await uploadPOST(
      makeRequest("/api/upload", { method: "POST", cookie: aliceCookie, body: okUp })
    );
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.garment.name, "Uploaded Poplin");

    // Spool budget backpressure -> 429 on enrichment and upload when spool reaches maxSpoolMb (minimum 64 MB)
    const curGlobal = loadGlobalConfig();
    const fillDir = path.join(ws.dataDir, "cache", "jobs", "job_spool_fill");
    fs.mkdirSync(fillDir, { recursive: true });
    const fillFile = path.join(fillDir, "fill.bin");
    fs.writeFileSync(fillFile, Buffer.alloc(0));
    fs.truncateSync(fillFile, 64 * 1024 * 1024);
    try {
      saveGlobalConfig({
        ...curGlobal,
        queue: { ...curGlobal.queue, maxSpoolMb: 64 },
      });
      const spoolUp = new FormData();
      spoolUp.append("file", new File([new Uint8Array(pngBuf)], "over_spool.png", { type: "image/png" }));
      const spoolOverRes = await uploadPOST(
        makeRequest("/api/upload", { method: "POST", cookie: aliceCookie, body: spoolUp })
      );
      assert.equal(spoolOverRes.status, 429);
    } finally {
      fs.rmSync(fillDir, { recursive: true, force: true });
      saveGlobalConfig(curGlobal);
    }

    // Rate limit 429 on enrichment multipart (>10/min for boss) & upload (>30/min for boss)
    for (let i = 0; i < 10; i++) {
      const f = new FormData();
      f.append("files", new File([new Uint8Array(pngBuf)], `p_${i}.png`, { type: "image/png" }));
      f.append("enableVlm", "0");
      const r = await enrichmentPOST(makeRequest("/api/enrichment", { method: "POST", cookie: bossCookie, body: f }));
      if (r.status === 202 || r.status === 429) {
        assert.ok(true);
      }
    }
    const rlEnrich = new FormData();
    rlEnrich.append("files", new File([new Uint8Array(pngBuf)], "over.png", { type: "image/png" }));
    const rlEnrichRes = await enrichmentPOST(
      makeRequest("/api/enrichment", { method: "POST", cookie: bossCookie, body: rlEnrich })
    );
    assert.equal(rlEnrichRes.status, 429);
    assert.ok(rlEnrichRes.headers.get("retry-after"));

    for (let i = 0; i < 30; i++) {
      const uf = new FormData();
      uf.append("file", new File([new Uint8Array(pngBuf)], `u_${i}.png`, { type: "image/png" }));
      uf.append("async", "1");
      await uploadPOST(makeRequest("/api/upload", { method: "POST", cookie: bossCookie, body: uf }));
    }
    const rlUpload = new FormData();
    rlUpload.append("file", new File([new Uint8Array(pngBuf)], "u_over.png", { type: "image/png" }));
    const rlUploadRes = await uploadPOST(
      makeRequest("/api/upload", { method: "POST", cookie: bossCookie, body: rlUpload })
    );
    assert.equal(rlUploadRes.status, 429);
    assert.ok(rlUploadRes.headers.get("retry-after"));

    // /api/profile/photo
    assert.equal((await profilePhotoPOST(makeRequest("/api/profile/photo", { method: "POST" }))).status, 401);
    assert.equal((await profilePhotoDELETE(makeRequest("/api/profile/photo", { method: "DELETE" }))).status, 401);
    assert.equal(
      (await profilePhotoPOST(makeRequest("/api/profile/photo", { method: "POST", cookie: aliceCookie, body: new FormData() }))).status,
      400
    );
    const badRef = new FormData();
    badRef.append("file", new File([new Uint8Array(Buffer.from("not image"))], "bad.txt", { type: "text/plain" }));
    assert.equal(
      (await profilePhotoPOST(makeRequest("/api/profile/photo", { method: "POST", cookie: aliceCookie, body: badRef }))).status,
      400
    );

    const okRef = new FormData();
    okRef.append("file", new File([new Uint8Array(pngBuf)], "me.png", { type: "image/png" }));
    const refPost = await profilePhotoPOST(
      makeRequest("/api/profile/photo", { method: "POST", cookie: aliceCookie, body: okRef })
    );
    assert.equal(refPost.status, 200);
    const refPostJson = await refPost.json();
    assert.equal(refPostJson.relPath, "reference/profile_ref.png");
    assert.ok(typeof refPostJson.etag === "string" && refPostJson.etag.startsWith('W/"alice-'));
    assert.equal(
      refPostJson.profileRefUrl,
      buildTenantMediaUrl("reference/profile_ref.png", "alice", refPostJson.etag)
    );
    assert.equal(await getMediaStore().exists("alice", "reference/profile_ref.png"), true);

    // Replacing photo rotates ETag and profileRefUrl, and GET /api/state serves the matching URL
    const largerPng = makeValidPng(32, 32);
    const replaceRef = new FormData();
    replaceRef.append("file", new File([new Uint8Array(largerPng)], "me2.png", { type: "image/png" }));
    const replacePost = await profilePhotoPOST(
      makeRequest("/api/profile/photo", { method: "POST", cookie: aliceCookie, body: replaceRef })
    );
    assert.equal(replacePost.status, 200);
    const replaceJson = await replacePost.json();
    assert.ok(typeof replaceJson.etag === "string" && replaceJson.etag.startsWith('W/"alice-'));
    assert.notEqual(replaceJson.etag, refPostJson.etag);
    assert.notEqual(replaceJson.profileRefUrl, refPostJson.profileRefUrl);
    assert.equal(
      replaceJson.profileRefUrl,
      buildTenantMediaUrl("reference/profile_ref.png", "alice", replaceJson.etag)
    );

    const aliceStateRes = await stateGET(makeRequest("/api/state", { cookie: aliceCookie }));
    assert.equal(aliceStateRes.status, 200);
    const aliceStateJson = await aliceStateRes.json();
    assert.equal(aliceStateJson.profileRefUrl, replaceJson.profileRefUrl);

    // Boss uploading the same filename receives a distinct ?u=boss URL
    const bossRef = new FormData();
    bossRef.append("file", new File([new Uint8Array(largerPng)], "boss.png", { type: "image/png" }));
    const bossPost = await profilePhotoPOST(
      makeRequest("/api/profile/photo", { method: "POST", cookie: bossCookie, body: bossRef })
    );
    assert.equal(bossPost.status, 200);
    const bossJson = await bossPost.json();
    assert.ok(bossJson.profileRefUrl.includes("u=boss"));
    assert.equal(
      bossJson.profileRefUrl,
      buildTenantMediaUrl("reference/profile_ref.png", "boss", bossJson.etag)
    );
    assert.notEqual(bossJson.profileRefUrl, replaceJson.profileRefUrl);

    const refDel = await profilePhotoDELETE(
      makeRequest("/api/profile/photo", { method: "DELETE", cookie: aliceCookie })
    );
    assert.equal(refDel.status, 200);
    assert.equal(await getMediaStore().exists("alice", "reference/profile_ref.png"), false);
  });
});

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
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
import { makeGarment, makeMenswearWardrobe, makeValidPng } from "@/../tests/helpers/fixtures";
import { POST as actionsPOST } from "@/app/api/actions/route";
import { POST as adminPOST } from "@/app/api/admin/route";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { GET as stateGET } from "@/app/api/state/route";
import { createUser, getTodayRenderUsage, tryReserveRenderCredit } from "@/lib/core/auth";
import { enqueueBakeQueueFlush } from "@/lib/actions/bake";
import { loadConfig, loadGlobalConfig, saveConfig, saveGlobalConfig, saveSystemSecretField } from "@/lib/core/config";
import {
  commitLookbooksAndDequeueBatch,
  getAllArchivedCombinations,
  getAllLookbooks,
  getDb,
  insertGarmentsBatch,
  saveLookbookEntry,
} from "@/lib/db";
import { buildSemanticKey, computeOutfitHash, generateRankedOutfits } from "@/lib/styling/engine";
import {
  getJob,
  getJobsDb,
  importLegacyJobRecord,
  unregisterExternalJobReconciler,
  unregisterJobHandler,
  waitForJob,
} from "@/lib/jobs/queue";
import { ensureJobSystemReady } from "@/lib/jobs/bootstrap";
import { getMediaStore } from "@/lib/core/media-store";
import { getBakeQueue } from "@/lib/lookbook/bake-queue";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { AuthUser, Garment } from "@/types";

describe("API routes: GET /api/state and POST /api/actions", () => {
  let ws: TestWorkspace;
  let boss: AuthUser;
  let alice: AuthUser;
  let bossCookie: string;
  let aliceCookie: string;
  let wardrobe: Garment[];
  let fetchStub: ReturnType<typeof stubFetch> | null = null;
  let getConvCalls = 0;

  beforeEach(async () => {
    getConvCalls = 0;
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

    wardrobe = makeMenswearWardrobe();
    for (const u of [boss, alice]) {
      runWithTenant(u, () => {
        insertGarmentsBatch(wardrobe);
        const cur = loadConfig();
        saveConfig({
          features: { ...cur.features, liveLookbookGeneration: false },
          integrations: {
            ...cur.integrations,
            imageGen: { ...cur.integrations.imageGen, baseUrl: "http://internal-proxy.local:8317" },
          },
          logging: {
            ...cur.logging,
            opensearch: { ...cur.logging.opensearch, url: "http://internal-os.local:9200" },
          },
        });
      });
    }

    bossCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" }))
    )!;
    aliceCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" }))
    )!;

    fetchStub = stubFetch((url) => {
      if (url.includes("/GetConversation")) {
        getConvCalls += 1;
        return jsonResponse({ conversation: { id: "conv_1", state: { runState: "RUN_STATE_RUNNING" } } });
      }
      if (url.includes("/ListConversations")) {
        return jsonResponse({ conversations: [] });
      }
      if (url.includes("open-meteo.com")) {
        return jsonResponse({ error: "offline" }, 503);
      }
      if (url.includes("/models")) {
        return jsonResponse({ models: [{ name: "models/gemini-2.5-flash-image" }] });
      }
      return jsonResponse({ ok: true });
    });
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    unregisterJobHandler("antigravity.bake");
    unregisterExternalJobReconciler("antigravity.bake");
    unregisterJobHandler("bake_queue.flush");
    unregisterJobHandler("triptych.run");
    unregisterJobHandler("lookbook.render");
    await ws.cleanup();
  });

  it("serves GET /api/state slim and full modes with admin/member redaction", async () => {
    assert.equal((await stateGET(makeRequest("/api/state"))).status, 401);

    const slimRes = await stateGET(
      makeRequest("/api/state?slim=1&tempOverride=5&rainOverride=true&mode=office_smart", {
        cookie: aliceCookie,
      })
    );
    assert.equal(slimRes.status, 200);
    assert.ok(slimRes.headers.get("x-heimdall-trace-id"));
    const slim = await slimRes.json();
    assert.equal(slim.todayWeather.effectiveTempC, 5);
    assert.equal(slim.todayWeather.commuteRainRisk, true);
    assert.equal(Array.isArray(slim.todayOutfits), true);
    assert.equal(typeof slim.lookbooksCount, "number");

    const aliceFullRes = await stateGET(makeRequest("/api/state", { cookie: aliceCookie }));
    assert.equal(aliceFullRes.status, 200);
    const aliceFull = await aliceFullRes.json();
    assert.equal(aliceFull.config.integrations.imageGen.baseUrl, "");
    assert.equal(aliceFull.config.logging.opensearch.url, "");
    assert.equal(aliceFull.adminDirectImgenMode, undefined);
    assert.equal(aliceFull.weekPlan.length, 5);
    assert.equal(typeof aliceFull.nightlyScheduler.enabled, "boolean");
    assert.equal(aliceFull.nightlyScheduler.time, "06:00");
    assert.equal(aliceFull.nightlyScheduler.policyAllowed, false);
    assert.equal(aliceFull.nightlyScheduler.lastTraceId, null);

    // Seed an active waiting_external job + bridge env to prove GET /api/state reads jobs.db without calling syncAntigravityJobs GetConversation RPCs
    ws.setEnv("ANTIGRAVITY_LS_ADDRESS", "127.0.0.1:41999");
    ws.setEnv("ANTIGRAVITY_CSRF_TOKEN", "csrf_state_tok");
    importLegacyJobRecord({
      id: "ag_state_read_1",
      user: boss,
      type: "antigravity.bake",
      pool: "antigravity_rpc",
      stage: "wait",
      status: "waiting_external",
      externalRef: "conv_state_1",
      nextPollAtMs: Date.now() + 60_000,
      checkpoint: {
        bakeJob: {
          jobId: "ag_state_read_1",
          conversationId: "conv_state_1",
          mode: "direct_single",
          title: "State check",
          signatureHashes: ["statehash1234"],
          completedHashes: [],
          status: "running",
          runState: "RUN_STATE_RUNNING",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });

    const bossFullRes = await stateGET(
      makeRequest("/api/state?includeWeek=0", {
        cookie: bossCookie,
        headers: { "x-heimdall-trace-id": "bad/header?val=" + "a".repeat(120) },
      })
    );
    assert.equal(bossFullRes.status, 200);
    assert.equal(getConvCalls, 0);
    assert.match(String(bossFullRes.headers.get("x-heimdall-trace-id") || ""), /^tr_/);
    const bossFull = await bossFullRes.json();
    assert.equal(bossFull.weekPlan.length, 0);
    assert.ok(bossFull.adminDirectImgenMode);
    assert.equal(bossFull.config.integrations.imageGen.baseUrl, "http://internal-proxy.local:8317");
    assert.equal(bossFull.antigravityJobs.length, 1);
    assert.deepEqual(bossFull.activeBakingHashes, ["statehash1234"]);
  });

  it("executes wardrobe, analytics, render queue, calibration, and config actions with bug characterizations", async () => {
    assert.equal((await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }))).status, 401);
    assert.equal(
      (await actionsPOST(makeRequest("/api/actions", { method: "POST", cookie: aliceCookie, headers: { "content-type": "application/json" }, body: "{bad" }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", null, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "nope" }, { cookie: aliceCookie }))).status,
      400
    );

    const slotIds = {
      baseTop: "m_shirt_blue",
      trousers: "m_trousers_chino",
      footwear: "m_shoe_suede",
    };

    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "wear_outfit", garmentIds: ["m_shirt_blue", "m_trousers_chino", "m_shoe_suede"], signatureHash: "sig_wear_1" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "skip_outfit", garmentIds: ["m_shirt_blue", "m_trousers_chino"] }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "boost_outfit", garmentIds: ["m_shirt_white", "m_trousers_grey"] }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "thermal_feedback", feedback: "too_cold" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "laundry_batch", garmentIds: ["m_shirt_blue"], laundryAction: "toss_in_hamper" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "update_garment", id: "m_shirt_white", patch: { notes: "Updated via API" } }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "mark_incoming_delivered" }, { cookie: aliceCookie }))).status,
      200
    );

    // Archive + restore + pack_trip + analytics + simulate_purchase
    const archRes = await actionsPOST(
      makeJsonRequest("/api/actions", { action: "archive_combination", slotIds, reason: "dislike" }, { cookie: aliceCookie })
    );
    assert.equal(archRes.status, 200);
    runWithTenant(alice, () => {
      assert.equal(getAllArchivedCombinations().length, 1);
    });
    const archJson = await archRes.json();
    const restRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "restore_archived_combination", signatureHash: archJson.archived.signatureHash },
        { cookie: aliceCookie }
      )
    );
    assert.equal(restRes.status, 200);

    assert.equal(
      (await actionsPOST(
        makeJsonRequest(
          "/api/actions",
          { action: "pack_trip", days: [{ date: "2026-12-20", dayName: "Mon", tempC: 11, rainRisk: false, dayMode: "office_smart" }] },
          { cookie: aliceCookie }
        )
      )).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "simulate_purchase" }, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(
        makeJsonRequest(
          "/api/actions",
          { action: "simulate_purchase", candidate: makeGarment({ id: "cand_1", category: "knitwear" }) },
          { cookie: aliceCookie }
        )
      )).status,
      200
    );

    // save_api_key & probe_image_gateway RBAC
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "save_api_key", keyType: "cli_proxy", apiKey: "k" }, { cookie: aliceCookie }))).status,
      403
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "save_api_key", keyType: "gemini", apiKey: "AIza_alice_byok" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "probe_image_gateway", override: { baseUrl: "http://169.254.169.254" } }, { cookie: aliceCookie }))).status,
      403
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "probe_image_gateway" }, { cookie: aliceCookie }))).status,
      200
    );

    // TODO(bug): update_config returns unredacted imageGen.baseUrl & opensearch.url to member users.
    const cfgUpdRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "update_config", configPatch: { location: { ...loadConfig("alice").location, city: "Cork" } } },
        { cookie: aliceCookie }
      )
    );
    assert.equal(cfgUpdRes.status, 200);
    const cfgUpdJson = await cfgUpdRes.json();
    assert.equal(cfgUpdJson.config.integrations.imageGen.baseUrl, "http://internal-proxy.local:8317");
    assert.equal(cfgUpdJson.config.logging.opensearch.url, "http://internal-os.local:9200");

    // Bake queue + async lookbook render + flush_bake_queue dedup bug
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "flush_bake_queue_to_antigravity" }, { cookie: aliceCookie }))).status,
      403
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "queue_bake_lookbook", slotIds: { baseTop: "m_shirt_blue" } }, { cookie: aliceCookie }))).status,
      400
    );
    const q1 = await (await actionsPOST(
      makeJsonRequest("/api/actions", { action: "queue_bake_lookbook", slotIds }, { cookie: aliceCookie })
    )).json();
    const q2 = await (await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "queue_bake_lookbook", slotIds: { baseTop: "m_shirt_white", trousers: "m_trousers_grey", footwear: "m_shoe_derby" } },
        { cookie: aliceCookie }
      )
    )).json();
    assert.ok(q1.item.signatureHash && q2.item.signatureHash);

    // Gateway not ready -> 200 { ok: false, fatal: true }
    const flushBlocked = await (await actionsPOST(
      makeJsonRequest("/api/actions", { action: "flush_bake_queue", engineOverride: "live_gateway" }, { cookie: aliceCookie })
    )).json();
    assert.equal(flushBlocked.ok, false);
    assert.equal(flushBlocked.fatal, true);

    // Enable live gen and enqueue 2 flush requests -> TODO(bug): fixed idempotencyKey deduplicates second batch
    await actionsPOST(
      makeJsonRequest("/api/actions", { action: "update_config", configPatch: { features: { ...loadConfig("alice").features, liveLookbookGeneration: true } } }, { cookie: aliceCookie })
    );
    const f1Res = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "live_gateway", signatureHashes: [q1.item.signatureHash] },
        { cookie: aliceCookie }
      )
    );
    assert.equal(f1Res.status, 202);
    const f1Json = await f1Res.json();
    assert.equal(f1Json.deduplicated, false);

    const f2Res = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "live_gateway", signatureHashes: [q2.item.signatureHash] },
        { cookie: aliceCookie }
      )
    );
    assert.equal(f2Res.status, 202);
    assert.equal((await f2Res.json()).deduplicated, true);

    assert.equal(
      (await actionsPOST(
        makeJsonRequest("/api/actions", { action: "generate_live_lookbook", slotIds, async: true }, { cookie: aliceCookie })
      )).status,
      202
    );
    assert.equal(
      (await actionsPOST(
        makeJsonRequest("/api/actions", { action: "direct_render_outfit", slotIds, engineOverride: "live_gateway", async: true }, { cookie: aliceCookie })
      )).status,
      202
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "remove_bake_queue_item", clearAll: true }, { cookie: aliceCookie }))).status,
      200
    );

    // Calibration start/dismiss & TODO(bug): unknown lane wipes ALL calibration data
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "start_taste_calibration", lane: "office_smart" }, { cookie: aliceCookie }))).status,
      200
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "dismiss_taste_calibrator_prompt" }, { cookie: aliceCookie }))).status,
      200
    );
    runWithTenant(alice, () => {
      const cur = loadConfig();
      saveConfig({
        tasteProfile: {
          ...cur.tasteProfile,
          calibrated: true,
          lanes: { office_smart: { calibrated: true, calibratedAt: null, roundsCompleted: 10, formalityBias: 1, colorBoldness: 0, contrastPreference: 0, patternAppetite: 0 } },
        },
      });
      getDb().prepare("UPDATE garments SET notes = 'keep' WHERE id = 'm_shirt_white'").run();
    });
    const resetBogus = await actionsPOST(
      makeJsonRequest("/api/actions", { action: "reset_taste_calibration", lane: "nonexistent_lane" }, { cookie: aliceCookie })
    );
    assert.equal(resetBogus.status, 200);
    const resetJson = await resetBogus.json();
    assert.equal(resetJson.lane, "all");
    assert.equal(resetJson.tasteProfile.calibrated, false);
    assert.deepEqual(resetJson.tasteProfile.lanes, {});

    // Admin policy restriction on save_api_key, /api/state effective key flags, and update_config model selection
    await adminPOST(
      makeJsonRequest("/api/admin", { action: "update_global_policies", policies: { allowUserByok: false } }, { cookie: bossCookie })
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "save_api_key", keyType: "gemini", apiKey: "x" }, { cookie: aliceCookie }))).status,
      403
    );
    const alicePolicyState = await (await stateGET(makeRequest("/api/state?includeWeek=0", { cookie: aliceCookie }))).json();
    assert.equal(alicePolicyState.hasGeminiKey, false);

    const aliceCurCfg = loadConfig("alice");
    const blockedModelRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        {
          action: "update_config",
          configPatch: {
            integrations: {
              ...aliceCurCfg.integrations,
              imageGen: { ...aliceCurCfg.integrations.imageGen, model: "forbidden-model-x" },
            },
          },
        },
        { cookie: aliceCookie }
      )
    );
    assert.equal(blockedModelRes.status, 200);
    assert.notEqual((await blockedModelRes.json()).config.integrations.imageGen.model, "forbidden-model-x");
  });

  it("enforces auth, tenant isolation, validation, and non-refunding behavior on delete_lookbook and direct_render_outfit regenerate", async () => {
    const slotIds = { baseTop: "m_shirt_white", blazer: "m_blazer_navy", trousers: "m_trousers_grey", footwear: "m_shoe_derby" };
    const bossSlots = {
      baseTop: wardrobe.find((g) => g.id === slotIds.baseTop)!,
      blazer: wardrobe.find((g) => g.id === slotIds.blazer)!,
      trousers: wardrobe.find((g) => g.id === slotIds.trousers)!,
      footwear: wardrobe.find((g) => g.id === slotIds.footwear)!,
    };
    const { computeOutfitHash, buildSemanticKey } = await import("@/lib/styling/engine");
    const bossHash = computeOutfitHash(bossSlots);
    const store = getMediaStore();

    // Unauthenticated requests -> 401
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "delete_lookbook", signatureHash: bossHash }))).status,
      401
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "direct_render_outfit", slotIds, regenerate: true }))).status,
      401
    );

    // Seed lookbook + file + 1 used credit on boss
    await store.putObject("boss", `lookbooks/trip_${bossHash}.webp`, makeValidPng(32, 32), "image/png");
    runWithTenant(boss, () => {
      assert.equal(tryReserveRenderCredit(boss.id, "shared", boss.dailyRenderQuota).reserved, true);
      saveLookbookEntry({
        id: `trip_${bossHash}`,
        signatureHash: bossHash,
        semanticKey: buildSemanticKey(bossSlots),
        filePath: `/api/media/lookbooks/trip_${bossHash}.webp`,
        title: "Boss Triptych",
        garmentIds: [slotIds.baseTop, slotIds.blazer, slotIds.trousers, slotIds.footwear],
        renderMeta: { source: "triptych", backdropId: "prior_bg_1", degraded: true, degradedReasons: ["triptych_low_res"] },
      });
    });

    // Cross-tenant isolation: alice cannot delete boss's lookbook -> 404
    const crossTenantRes = await actionsPOST(
      makeJsonRequest("/api/actions", { action: "delete_lookbook", lookbookId: `trip_${bossHash}`, signatureHash: bossHash }, { cookie: aliceCookie })
    );
    assert.equal(crossTenantRes.status, 404);
    assert.equal(await store.exists("boss", `lookbooks/trip_${bossHash}.webp`), true);

    // Invalid inputs -> 400
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "delete_lookbook" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "delete_lookbook", signatureHash: "bad!hash" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "delete_lookbook", lookbookId: "../bad" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await actionsPOST(makeJsonRequest("/api/actions", { action: "delete_lookbook", signatureHash: "deadbeef123456" }, { cookie: bossCookie }))).status,
      404
    );

    // direct_render_outfit with regenerate=true & async=true enqueues regenerate + rotationSalt + excludeBackdropIds
    await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "update_config", configPatch: { features: { ...loadConfig("boss").features, liveLookbookGeneration: true } } },
        { cookie: bossCookie }
      )
    );
    await actionsPOST(
      makeJsonRequest("/api/actions", { action: "save_api_key", keyType: "gemini", apiKey: "AIza_boss_regen" }, { cookie: bossCookie })
    );
    const regenEnqRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "direct_render_outfit", slotIds, dayMode: "office_smart", engineOverride: "live_gateway", regenerate: true, async: true },
        { cookie: bossCookie }
      )
    );
    assert.equal(regenEnqRes.status, 202);
    const regenEnqJson = await regenEnqRes.json();
    const enqJob = getJob(regenEnqJson.job.id);
    assert.ok(enqJob);
    assert.equal(enqJob!.payload.regenerate, true);
    assert.equal(typeof enqJob!.payload.rotationSalt, "string");
    assert.deepEqual(enqJob!.payload.excludeBackdropIds, ["prior_bg_1"]);

    // delete_lookbook happy path -> 200, removes DB + file, does NOT refund render_usage
    const delOkRes = await actionsPOST(
      makeJsonRequest("/api/actions", { action: "delete_lookbook", lookbookId: `trip_${bossHash}`, signatureHash: bossHash }, { cookie: bossCookie })
    );
    assert.equal(delOkRes.status, 200);
    const delOkJson = await delOkRes.json();
    assert.deepEqual(delOkJson.deletedIds, [`trip_${bossHash}`]);
    assert.equal(delOkJson.lookbooksCount, 0);
    runWithTenant(boss, () => {
      assert.equal(getAllLookbooks().length, 0);
      assert.equal(getTodayRenderUsage(boss.id).sharedCount, 1);
    });
    assert.equal(await store.exists("boss", `lookbooks/trip_${bossHash}.webp`), false);
  });

  it("handles flush_bake_queue auto-packing, singles override, eligibility fallbacks, and antigravity_direct isolation", async () => {
    const store = getMediaStore();
    await store.putObject("boss", "reference/profile_ref.jpg", makeValidPng(24, 24), "image/png");
    saveSystemSecretField("cliProxyApiKey", "cp_flush_pack_key");

    const curGlobal = loadGlobalConfig();
    saveGlobalConfig({
      ...curGlobal,
      integrations: {
        ...curGlobal.integrations,
        directImgenMode: "live_gateway",
        imageGen: {
          provider: "cli_proxy_api",
          protocol: "gemini_v1beta",
          model: "gemini-3.1-flash-image",
          aspectRatio: "9:16",
          timeoutMs: 10_000,
          baseUrl: "http://127.0.0.1:18317",
        },
      },
    });
    await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "update_config", configPatch: { features: { ...loadConfig("boss").features, liveLookbookGeneration: true } } },
        { cookie: bossCookie }
      )
    );

    let workerHealthy = true;
    fetchStub?.restore();
    fetchStub = stubFetch((url) => {
      if (url.endsWith("/health")) {
        return workerHealthy
          ? jsonResponse({ ok: true, status: "ok", onnxLoaded: true })
          : jsonResponse({ ok: false }, 503);
      }
      if (url.includes("/ListConversations") || url.includes("/CreateConversation")) {
        return jsonResponse({ conversations: [], conversation: { id: "conv_ag_pack_1" } });
      }
      return jsonResponse({ ok: true });
    });

    // Queue 3 distinct outfits on boss
    const queuedHashes: string[] = [];
    for (const topId of ["m_shirt_white", "m_shirt_blue", "m_knit_camel"]) {
      const qRes = await actionsPOST(
        makeJsonRequest(
          "/api/actions",
          { action: "queue_bake_lookbook", slotIds: { baseTop: topId, trousers: "m_trousers_grey", footwear: "m_shoe_derby" } },
          { cookie: bossCookie }
        )
      );
      const qJson = await qRes.json();
      queuedHashes.push(qJson.item.signatureHash);
    }

    // 1) Auto-pack when eligible -> 1 triptych, 0 singles, 1 credit
    const packAutoRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "live_gateway", packMode: "auto" },
        { cookie: bossCookie }
      )
    );
    assert.equal(packAutoRes.status, 202);
    const packAutoJson = await packAutoRes.json();
    assert.equal(packAutoJson.packSummary.mode, "packed");
    assert.equal(packAutoJson.packSummary.tripletCount, 1);
    assert.equal(packAutoJson.packSummary.singleCount, 0);
    assert.equal(packAutoJson.packSummary.estimatedCredits, 1);
    const autoJob = getJob(packAutoJson.job.id)!;
    assert.equal((autoJob.checkpoint.remainingTriplets as unknown[]).length, 1);
    const parity = await runWithTenant(boss, () =>
      enqueueBakeQueueFlush({
        user: boss,
        targetItems: getBakeQueue(),
        traceId: autoJob.traceId ?? "tr_parity",
        packMode: "auto",
        useProfileRef: true,
      })
    );
    assert.equal(parity.job.id, autoJob.id);
    assert.equal(parity.deduplicated, true);
    assert.deepEqual(parity.flushCheckpoint, autoJob.checkpoint);
    assert.deepEqual(parity.packSummary, packAutoJson.packSummary);
    assert.equal(autoJob.idempotencyKey, "bake:flush");
    getJobsDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(autoJob.id);

    // 2) Explicit packMode: "singles" override -> singles
    const singlesRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "live_gateway", packMode: "singles" },
        { cookie: bossCookie }
      )
    );
    assert.equal(singlesRes.status, 202);
    const singlesJson = await singlesRes.json();
    assert.equal(singlesJson.packSummary.mode, "singles");
    assert.equal(singlesJson.packSummary.fallbackReason, "pack_mode_singles");
    assert.equal(singlesJson.packSummary.estimatedCredits, 3);
    const singlesJob = getJob(singlesJson.job.id)!;
    assert.equal((singlesJob.checkpoint.remainingTriplets as unknown[]).length, 0);
    assert.equal((singlesJob.checkpoint.remainingHashes as string[]).length, 3);
    getJobsDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(singlesJob.id);

    // 3) Worker down fallback -> singles
    workerHealthy = false;
    clearHeimdallGlobals();
    const workerDownRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "live_gateway" },
        { cookie: bossCookie }
      )
    );
    const workerDownJson = await workerDownRes.json();
    assert.equal(workerDownJson.packSummary.mode, "singles");
    assert.equal(workerDownJson.packSummary.fallbackReason, "worker_unhealthy");
    getJobsDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(workerDownJson.job.id);
    workerHealthy = true;
    clearHeimdallGlobals();

    // 4) gemini-2.5 fallback -> singles
    saveGlobalConfig({
      ...loadGlobalConfig(),
      integrations: {
        ...loadGlobalConfig().integrations,
        imageGen: { ...loadGlobalConfig().integrations.imageGen, model: "gemini-2.5-flash-image" },
      },
    });
    const legacyModelJson = await (await actionsPOST(
      makeJsonRequest("/api/actions", { action: "flush_bake_queue", engineOverride: "live_gateway" }, { cookie: bossCookie })
    )).json();
    assert.equal(legacyModelJson.packSummary.mode, "singles");
    assert.equal(legacyModelJson.packSummary.fallbackReason, "model_no_2k");
    getJobsDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(legacyModelJson.job.id);

    // 5) openai_chat fallback -> singles
    saveGlobalConfig({
      ...loadGlobalConfig(),
      integrations: {
        ...loadGlobalConfig().integrations,
        imageGen: { ...loadGlobalConfig().integrations.imageGen, model: "gemini-3.1-flash-image", protocol: "openai_chat" },
      },
    });
    const openAiJson = await (await actionsPOST(
      makeJsonRequest("/api/actions", { action: "flush_bake_queue", engineOverride: "live_gateway" }, { cookie: bossCookie })
    )).json();
    assert.equal(openAiJson.packSummary.mode, "singles");
    assert.equal(openAiJson.packSummary.fallbackReason, "openai_chat_protocol");
    getJobsDb().prepare("UPDATE jobs SET status = 'completed' WHERE id = ?").run(openAiJson.job.id);

    // 6) antigravity_direct remains unchanged (dispatches via jobs.db without triptych packing)
    ws.setEnv("HEIMDALL_DISABLE_JOB_WORKER", undefined);
    ensureJobSystemReady();
    ws.setEnv("ANTIGRAVITY_LS_ADDRESS", "127.0.0.1:41999");
    ws.setEnv("ANTIGRAVITY_CSRF_TOKEN", "csrf_flush_tok");
    const agFlushRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        { action: "flush_bake_queue", engineOverride: "antigravity_direct", signatureHashes: queuedHashes },
        { cookie: bossCookie }
      )
    );
    assert.equal(agFlushRes.status, 200);
    const agFlushJson = await agFlushRes.json();
    assert.equal(agFlushJson.engine, "antigravity_direct");
    assert.equal(agFlushJson.packSummary, undefined);
    assert.equal(agFlushJson.job.signatureHashes.length, 3);

    // Async antigravity_direct flush returns 202 with queueJob
    const agAsyncRes = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        {
          action: "flush_bake_queue_to_antigravity",
          signatureHashes: queuedHashes,
          async: true,
        },
        { cookie: bossCookie }
      )
    );
    assert.equal(agAsyncRes.status, 202);
    const agAsyncJson = await agAsyncRes.json();
    assert.equal(agAsyncJson.async, true);
    assert.equal(agAsyncJson.queueJob.type, "antigravity.bake");
    await waitForJob(agAsyncJson.queueJob.id, { timeoutMs: 10_000, stopOnWaitingExternal: true });
  });

  it("resolves ?outfit=<signatureHash> deep links, enforces tenant isolation, and preserves order after lookbook regen", async () => {
    // 1. Auth & input validation on ?outfit=
    assert.equal((await stateGET(makeRequest("/api/state?outfit=aaaa1111bbbb22"))).status, 401);
    const badRes = await stateGET(
      makeRequest("/api/state?outfit=bad!hash", { cookie: aliceCookie })
    );
    assert.equal(badRes.status, 400);

    // 2. Add two extra shirts so alice exceeds 75 combos + two identical tied shirts/trousers for regen test
    let inBoardHash = "";
    let offBoardHash = "";
    let laundryHash = "";
    let bossOnlyHash = "";
    let tiedHash1 = "";
    let tiedHash2 = "";

    runWithTenant(alice, () => {
      const extraShirts = [
        makeGarment({ id: "a_extra_s1", name: "Extra Shirt 1", category: "shirt", colorFamily: "light_blue" }),
        makeGarment({ id: "a_extra_s2", name: "Extra Shirt 2", category: "shirt", colorFamily: "cream_stone" }),
        makeGarment({
          id: "a_tie_s1",
          name: "Tie Shirt 1",
          category: "shirt",
          subcategory: "ocbd",
          colorFamily: "light_blue",
          oklch: { L: 0.78, C: 0.06, H: 245 },
          formality: 4,
          warmth: 1,
        }),
        makeGarment({
          id: "a_tie_s2",
          name: "Tie Shirt 2",
          category: "shirt",
          subcategory: "ocbd",
          colorFamily: "light_blue",
          oklch: { L: 0.78, C: 0.06, H: 245 },
          formality: 4,
          warmth: 1,
        }),
        makeGarment({
          id: "a_tie_t1",
          name: "Tie Trousers 1",
          category: "trousers",
          subcategory: "wool_flannel",
          colorFamily: "grey",
          oklch: { L: 0.52, C: 0.01, H: 250 },
          formality: 4,
          warmth: 3,
        }),
        makeGarment({
          id: "a_tie_t2",
          name: "Tie Trousers 2",
          category: "trousers",
          subcategory: "wool_flannel",
          colorFamily: "grey",
          oklch: { L: 0.52, C: 0.01, H: 250 },
          formality: 4,
          warmth: 3,
        }),
      ];
      insertGarmentsBatch(extraShirts);

      const allAlice = [...wardrobe, ...extraShirts];
      const byId = new Map(allAlice.map((g) => [g.id, g]));
      const shoe = byId.get("m_shoe_derby")!;
      const s1 = byId.get("a_tie_s1")!;
      const s2 = byId.get("a_tie_s2")!;
      const t1 = byId.get("a_tie_t1")!;
      const t2 = byId.get("a_tie_t2")!;
      const slots1 = { baseTop: s1, trousers: t1, footwear: shoe };
      const slots2 = { baseTop: s2, trousers: t2, footwear: shoe };
      tiedHash1 = computeOutfitHash(slots1);
      tiedHash2 = computeOutfitHash(slots2);
      saveLookbookEntry({
        id: `live_${tiedHash1}`,
        signatureHash: tiedHash1,
        semanticKey: buildSemanticKey(slots1),
        filePath: `/api/media/lookbooks/live_${tiedHash1}.jpg`,
        title: "Tied 1",
        garmentIds: [s1.id, t1.id, shoe.id],
        createdAt: "2026-12-12T10:00:00.000Z",
      });
      saveLookbookEntry({
        id: `live_${tiedHash2}`,
        signatureHash: tiedHash2,
        semanticKey: buildSemanticKey(slots2),
        filePath: `/api/media/lookbooks/live_${tiedHash2}.jpg`,
        title: "Tied 2",
        garmentIds: [s2.id, t2.id, shoe.id],
        createdAt: "2026-12-10T10:00:00.000Z",
      });

      const hamShirt = makeGarment({
        id: "a_hamper_shirt",
        name: "Hamper Oxford",
        category: "shirt",
        laundryState: "in_hamper",
      });
      insertGarmentsBatch([hamShirt]);
      const hamSlots = { baseTop: hamShirt, trousers: t1, footwear: shoe };
      laundryHash = computeOutfitHash(hamSlots);
      saveLookbookEntry({
        id: `live_${laundryHash}`,
        signatureHash: laundryHash,
        semanticKey: buildSemanticKey(hamSlots),
        filePath: `/api/media/lookbooks/live_${laundryHash}.jpg`,
        title: "Hamper Look",
        garmentIds: [hamShirt.id, t1.id, shoe.id],
        createdAt: "2026-12-11T10:00:00.000Z",
      });
    });

    // Seed an isolated boss-only lookbook to verify cross-tenant isolation
    runWithTenant(boss, () => {
      const bossSecretShirt = makeGarment({ id: "boss_only_shirt", name: "Boss Private Shirt", category: "shirt" });
      const bossTr = wardrobe.find((g) => g.id === "m_trousers_grey")!;
      const bossShoe = wardrobe.find((g) => g.id === "m_shoe_derby")!;
      insertGarmentsBatch([bossSecretShirt]);
      const bSlots = { baseTop: bossSecretShirt, trousers: bossTr, footwear: bossShoe };
      bossOnlyHash = computeOutfitHash(bSlots);
      saveLookbookEntry({
        id: `live_${bossOnlyHash}`,
        signatureHash: bossOnlyHash,
        semanticKey: buildSemanticKey(bSlots),
        filePath: `/api/media/lookbooks/live_${bossOnlyHash}.jpg`,
        title: "Boss Secret Look",
        garmentIds: [bossSecretShirt.id, bossTr.id, bossShoe.id],
        createdAt: "2026-12-15T10:00:00.000Z",
      });
    });

    // Baseline /api/state for alice
    const baseStateRes = await stateGET(
      makeRequest("/api/state?mode=office_smart&includeWeek=0", { cookie: aliceCookie })
    );
    assert.equal(baseStateRes.status, 200);
    const baseState = await baseStateRes.json();
    const boardHashes = new Set<string>(baseState.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash));
    inBoardHash = baseState.todayOutfits[0].signatureHash;

    // Pick an off-board combo for alice using the exact same weather from state
    runWithTenant(alice, () => {
      const all250 = generateRankedOutfits(
        baseState.garments,
        "office_smart",
        baseState.todayWeather,
        new Map(),
        getAllLookbooks(),
        { limit: 250 }
      );
      const off = all250.find((o) => !boardHashes.has(o.signatureHash));
      assert.ok(off, "expected an off-board combo beyond top 75 / diversity filter");
      offBoardHash = off!.signatureHash;
    });

    // 3. in_board on slim=1 and full
    const slimInBoard = await (
      await stateGET(makeRequest(`/api/state?slim=1&mode=office_smart&outfit=${inBoardHash}`, { cookie: aliceCookie }))
    ).json();
    assert.deepEqual(slimInBoard.focusedOutfit, {
      signatureHash: inBoardHash,
      status: "in_board",
      outfit: null,
    });

    const fullInBoard = await (
      await stateGET(makeRequest(`/api/state?mode=office_smart&includeWeek=0&outfit=${inBoardHash}`, { cookie: aliceCookie }))
    ).json();
    assert.equal(fullInBoard.focusedOutfit.status, "in_board");

    // 4. Off-board combo resolves with outfit payload
    const offRes = await (
      await stateGET(makeRequest(`/api/state?slim=1&mode=office_smart&outfit=${offBoardHash}`, { cookie: aliceCookie }))
    ).json();
    assert.ok(
      offRes.focusedOutfit.status === "outside_top_limit" ||
        offRes.focusedOutfit.status === "diversity_skipped"
    );
    assert.equal(offRes.focusedOutfit.outfit?.signatureHash, offBoardHash);

    // 5. in_laundry resolves with blockingGarments
    const laundryRes = await (
      await stateGET(makeRequest(`/api/state?slim=1&mode=office_smart&outfit=${laundryHash}`, { cookie: aliceCookie }))
    ).json();
    assert.equal(laundryRes.focusedOutfit.status, "in_laundry");
    assert.equal(laundryRes.focusedOutfit.blockingGarments?.[0]?.id, "a_hamper_shirt");

    // 6. Cross-tenant isolation: alice must NOT see bossOnlyHash
    const crossTenantRes = await (
      await stateGET(makeRequest(`/api/state?slim=1&mode=office_smart&outfit=${bossOnlyHash}`, { cookie: aliceCookie }))
    ).json();
    assert.equal(crossTenantRes.focusedOutfit.status, "not_found");
    assert.equal(crossTenantRes.focusedOutfit.outfit, null);
    assert.equal(crossTenantRes.focusedOutfit.title, undefined);

    // 7. Regen order invariance: replace the second-sorted tied lookbook with a newer timestamp & .png file
    const orderBefore: string[] = baseState.todayOutfits.map(
      (o: { signatureHash: string }) => o.signatureHash
    );
    const idx1 = orderBefore.indexOf(tiedHash1);
    const idx2 = orderBefore.indexOf(tiedHash2);
    assert.ok(idx1 >= 0 && idx2 >= 0);
    const secondTiedHash = idx1 < idx2 ? tiedHash2 : tiedHash1;
    const regenIso = "2026-12-18T11:22:33.000Z";
    runWithTenant(alice, () => {
      const existing = getAllLookbooks().find((l) => l.signatureHash === secondTiedHash)!;
      commitLookbooksAndDequeueBatch(
        [
          {
            ...existing,
            filePath: `/api/media/lookbooks/live_${secondTiedHash}.png`,
            createdAt: regenIso,
          },
        ],
        [secondTiedHash],
        { replaceMatching: true }
      );
    });
    const afterRegenState = await (
      await stateGET(makeRequest("/api/state?mode=office_smart&includeWeek=0", { cookie: aliceCookie }))
    ).json();
    const orderAfter: string[] = afterRegenState.todayOutfits.map(
      (o: { signatureHash: string }) => o.signatureHash
    );
    assert.deepEqual(orderAfter, orderBefore);
    const updatedCombo = afterRegenState.todayOutfits.find(
      (o: { signatureHash: string }) => o.signatureHash === secondTiedHash
    );
    assert.equal(updatedCombo.lookbookImage, `/api/media/lookbooks/live_${secondTiedHash}.png`);
    assert.equal(updatedCombo.lookbookVersion, String(Date.parse(regenIso)));

    // 8. Archive an outfit and verify ?outfit= resolves archived status
    const targetToArchive = baseState.todayOutfits[0];
    const archAct = await actionsPOST(
      makeJsonRequest(
        "/api/actions",
        {
          action: "archive_combination",
          dayMode: "office_smart",
          slotIds: {
            baseTop: targetToArchive.slots.baseTop.id,
            midLayer: targetToArchive.slots.midLayer?.id,
            blazer: targetToArchive.slots.blazer?.id,
            outerwear: targetToArchive.slots.outerwear?.id,
            trousers: targetToArchive.slots.trousers?.id,
            footwear: targetToArchive.slots.footwear.id,
          },
        },
        { cookie: aliceCookie }
      )
    );
    assert.equal(archAct.status, 200);
    const archivedRes = await (
      await stateGET(
        makeRequest(`/api/state?slim=1&mode=office_smart&outfit=${targetToArchive.signatureHash}`, {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.equal(archivedRes.focusedOutfit.status, "archived");
  });
});

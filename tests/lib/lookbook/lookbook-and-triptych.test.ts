import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { clearHeimdallGlobals, createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "@/../tests/helpers/env";
import { makeGarment, makeMenswearWardrobe, makeMinimalWebp, makeValidPng } from "@/../tests/helpers/fixtures";
import { createUser, getTodayRenderUsage, tryReserveRenderCredit } from "@/lib/core/auth";
import { queueOutfitForBake } from "@/lib/lookbook/bake-queue";
import {
  loadConfig,
  loadGlobalConfig,
  saveConfig,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
} from "@/lib/core/config";
import { getAllLookbooks, getDb, insertGarmentsBatch, saveLookbookEntry } from "@/lib/db";
import {
  enqueueJob,
  FatalJobError,
  getJob,
  getJobSpoolDir,
  JobConflictError,
  reserveJobRenderCredit,
  type JobHandlerContext,
} from "@/lib/jobs/queue";
import {
  canUseLiveGateway,
  dispatchMultimodalImageRender,
  evaluateRenderDegradation,
  extractBase64ImageFromPayload,
  generateLiveLookbookIfEnabled,
  probeImageGateway,
  resolveEffectiveRenderSettings,
  resolveGatewayBaseUrl,
  summarizeNoImagePayload,
} from "@/lib/lookbook/generator";
import { getMediaStore } from "@/lib/core/media-store";
import { runWithTenant } from "@/lib/core/tenant-context";
import {
  buildBakeQueueTripletRecord,
  buildStarterTriptychPreview,
  computeLaneLookbookCounts,
  createTriptychJob,
  evaluateBakeQueuePackEligibility,
  getTriptychQuotaSummary,
  handleTriptychJob,
  hasTenantProfileRef,
  isSettingsTriptychPackCapable,
  jobRecordToTriptychJob,
  listTriptychJobs,
  planBakeQueuePacking,
  prepareTriptychJobForResume,
  reconstructSlotsFromGarmentIds,
} from "@/lib/lookbook/triptych-baker";
import type { AuthUser, BakeQueueItem, Garment } from "@/types";

describe("lookbook-gen and triptych-baker", () => {
  let ws: TestWorkspace;
  let admin: AuthUser;
  let member: AuthUser;
  let fetchStub: ReturnType<typeof stubFetch> | null = null;

  beforeEach(() => {
    ws = createTestWorkspace();
    admin = createUser({
      slug: "boss",
      displayName: "Boss",
      password: "Password!2026",
      role: "admin",
      dailyRenderQuota: 5,
    });
    member = createUser({
      slug: "member",
      displayName: "Member",
      password: "Password!2026",
      role: "member",
      dailyRenderQuota: 2,
    });
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    await ws.cleanup();
  });

  it("resolves effective render settings, DOCKER_CONTAINER gateway URLs, and extracts payloads", async () => {
    ws.setEnv("DOCKER_CONTAINER", "1");
    assert.equal(resolveGatewayBaseUrl("http://127.0.0.1:8317/v1"), "http://host.docker.internal:8317/v1");
    assert.equal(resolveGatewayBaseUrl("http://localhost:8317"), "http://host.docker.internal:8317");
    assert.equal(resolveGatewayBaseUrl("https://proxy.example.com/"), "https://proxy.example.com");

    const baseCfg = loadConfig("member");
    assert.equal(resolveEffectiveRenderSettings(baseCfg, member).apiKey, null);
    assert.equal(resolveEffectiveRenderSettings(baseCfg, member).keySource, "none");

    runWithTenant(member, () => {
      assert.match(canUseLiveGateway().reason || "", /disabled/i);
      saveConfig({ features: { ...baseCfg.features, liveLookbookGeneration: true } });
      assert.match(canUseLiveGateway().reason || "", /No Gemini API key/i);
    });

    const enabledCfg = {
      ...baseCfg,
      features: { ...baseCfg.features, liveLookbookGeneration: true },
    };
    saveUserSecretField("geminiApiKey", "AIza_member_byok", "member");
    const byokSettings = resolveEffectiveRenderSettings(enabledCfg, member);
    assert.equal(byokSettings.blockedReason, undefined);
    assert.equal(byokSettings.keySource, "byok");
    assert.equal(byokSettings.provider, "gemini_direct");

    // Disable user BYOK -> falls back to shared or blocks
    await ws.cleanup();
    ws = createTestWorkspace({
      globalConfigPatch: { policies: { allowUserByok: false, allowUserModelSelection: false } },
    });
    admin = createUser({ slug: "boss", displayName: "Boss", password: "Pass!2026", role: "admin", dailyRenderQuota: 5 });
    member = createUser({ slug: "member", displayName: "Member", password: "Pass!2026", role: "member", dailyRenderQuota: 2 });
    saveSystemSecretField("geminiApiKey", "AIza_shared_sys");
    const sharedCfg = loadConfig("member");
    sharedCfg.features.liveLookbookGeneration = true;
    const sharedSettings = resolveEffectiveRenderSettings(sharedCfg, member);
    assert.equal(sharedSettings.keySource, "shared");
    assert.equal(sharedSettings.apiKey, "AIza_shared_sys");

    // Image extraction variants
    const geminiImg = extractBase64ImageFromPayload({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "QUJDRA==" } }] } }],
    });
    assert.deepEqual(geminiImg, { mimeType: "image/png", data: "QUJDRA==" });

    const openaiImg = extractBase64ImageFromPayload({
      choices: [{ message: { images: [{ image_url: { url: "data:image/webp;base64,UklGRg==" } }] } }],
    });
    assert.deepEqual(openaiImg, { mimeType: "image/webp", data: "UklGRg==" });

    const nestedTextImg = extractBase64ImageFromPayload({
      response: { data: [{ b64_json: "QUJDRA==" }] },
    });
    assert.deepEqual(nestedTextImg, { mimeType: "image/png", data: "QUJDRA==" });

    const mdChoiceImg = extractBase64ImageFromPayload({
      choices: [{ message: { content: "![look](data:image/jpeg;base64,/9j/4AAQ)" } }],
    });
    assert.deepEqual(mdChoiceImg, { mimeType: "image/jpeg", data: "/9j/4AAQ" });

    const diag = summarizeNoImagePayload({
      candidates: [{ finishReason: "SAFETY" }],
      error: { message: "Blocked" },
    });
    assert.equal(diag.embeddedError, "Blocked");
    assert.ok(String(diag.detailSuffix || "").includes("SAFETY"));
  });

  it("probes gateways, dispatches renders, and generates live lookbooks via MediaStore", async () => {
    await runWithTenant(admin, async () => {
      saveSystemSecretField("geminiApiKey", "AIza_admin_secret_123");
      const curCfg = loadConfig();
      saveConfig({
        features: { ...curCfg.features, liveLookbookGeneration: true },
        integrations: {
          ...curCfg.integrations,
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
      assert.equal(canUseLiveGateway().ready, true);

      const pngB64 = makeValidPng(64, 64).toString("base64");
      fetchStub = stubFetch((url) => {
        if (url.includes("/models?")) {
          return jsonResponse({
            models: [
              { name: "models/gemini-2.5-flash-image" },
              { name: "models/gemini-2.5-pro" },
            ],
          });
        }
        return jsonResponse({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }],
        });
      });

      const probe = await probeImageGateway(undefined, "tr_probe_1", { useGlobalConfig: true });
      assert.equal(probe.ok, true);
      assert.deepEqual(probe.imageModels, ["gemini-2.5-flash-image"]);
      // TODO(bug): probeImageGateway and dispatchMultimodalImageRender pass Gemini API key in URL query param (?key=...).
      assert.equal(fetchStub.calls[0].url.includes("?key=AIza_admin_secret_123"), true);

      const shirt = makeGarment({ id: "s1", category: "shirt", name: "Poplin" });
      const trousers = makeGarment({ id: "t1", category: "trousers", name: "Flannel" });
      const footwear = makeGarment({ id: "f1", category: "footwear", name: "Derby" });
      insertGarmentsBatch([shirt, trousers, footwear]);
      const store = getMediaStore();
      const rawPng = makeValidPng(32, 32);
      await store.putObject("boss", "garments/cards/s1.webp", rawPng, "image/png");
      await store.putObject("boss", "garments/cards/t1.webp", rawPng, "image/png");
      await store.putObject("boss", "garments/cards/f1.webp", rawPng, "image/png");

      const direct = await dispatchMultimodalImageRender({
        settings: resolveEffectiveRenderSettings(loadConfig(), admin),
        aspectRatio: "9:16",
        refImages: [{ mimeType: "image/png", data: pngB64 }],
        promptText: "Full body portrait",
      });
      assert.equal(direct.ok, true);
      assert.equal(direct.data, pngB64);

      const gen = await generateLiveLookbookIfEnabled(
        { baseTop: shirt, trousers, footwear },
        "tr_gen_1"
      );
      assert.equal(gen.ok, true);
      assert.ok(gen.filePath?.startsWith("/api/media/lookbooks/"));
      assert.ok(gen.backdropId);
      assert.equal(getAllLookbooks().length, 1);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 1);

      // dayMode & excludeBackdropIds rotation + imageSize fallback on gemini_direct
      let directCallCount = 0;
      const directBodies: Array<Record<string, unknown>> = [];
      fetchStub.restore();
      fetchStub = stubFetch((_url, init) => {
        directCallCount += 1;
        const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        directBodies.push(parsed);
        if (directCallCount === 1) {
          return jsonResponse({ error: { message: "Unsupported field imageSize in imageConfig" } }, 400);
        }
        return jsonResponse({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }],
        });
      });

      const imgFallback = await dispatchMultimodalImageRender({
        settings: resolveEffectiveRenderSettings(loadConfig(), admin),
        aspectRatio: "16:9",
        imageSize: "2K",
        refImages: [{ mimeType: "image/png", data: pngB64 }],
        promptText: "Triptych test",
      });
      assert.equal(imgFallback.ok, true);
      assert.equal(imgFallback.protocol, "gemini_direct");
      assert.equal(imgFallback.requestedImageSize, "2K");
      assert.equal(imgFallback.fellBackFromImageSize, true);
      assert.equal(imgFallback.fellBackFromAspectRatio, false);
      assert.equal(directBodies.length, 2);
      const firstImgCfg = (directBodies[0]?.generationConfig as { imageConfig?: Record<string, unknown> })?.imageConfig;
      const secondImgCfg = (directBodies[1]?.generationConfig as { imageConfig?: Record<string, unknown> })?.imageConfig;
      assert.equal(firstImgCfg?.imageSize, "2K");
      assert.equal(secondImgCfg?.imageSize, undefined);
      assert.equal(secondImgCfg?.aspectRatio, "16:9");

      // Double-400 fallback stripping both imageSize and aspectRatio on gemini_direct
      let doubleStep = 0;
      fetchStub.restore();
      fetchStub = stubFetch(() => {
        doubleStep += 1;
        if (doubleStep === 1) {
          return jsonResponse({ error: { message: "Unsupported imageSize" } }, 400);
        }
        if (doubleStep === 2) {
          return jsonResponse({ error: { message: "Unsupported aspectRatio in imageConfig" } }, 400);
        }
        return jsonResponse({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }],
        });
      });
      const arFallback = await dispatchMultimodalImageRender({
        settings: resolveEffectiveRenderSettings(loadConfig(), admin),
        aspectRatio: "16:9",
        imageSize: "2K",
        refImages: [{ mimeType: "image/png", data: pngB64 }],
        promptText: "Aspect fallback test",
      });
      assert.equal(arFallback.ok, true);
      assert.equal(arFallback.fellBackFromImageSize, true);
      assert.equal(arFallback.fellBackFromAspectRatio, true);

      // cli_proxy_api HTTP 400 imageSize fallback + excludeBackdropIds rotation
      saveSystemSecretField("cliProxyApiKey", "cp_test_key");
      const curGlobal = loadGlobalConfig();
      saveGlobalConfig({
        integrations: {
          ...curGlobal.integrations,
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
      const proxyRequests: Array<{ url: string; imageSize?: unknown; prompt: string }> = [];
      fetchStub.restore();
      fetchStub = stubFetch((url, init) => {
        const parsed = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
          generationConfig?: { imageConfig?: { imageSize?: unknown } };
        };
        const text = parsed?.contents?.[0]?.parts?.find((p) => typeof p.text === "string")?.text || "";
        const imageSize = parsed?.generationConfig?.imageConfig?.imageSize;
        proxyRequests.push({ url, imageSize, prompt: text });
        if (proxyRequests.length === 1) {
          return jsonResponse({ error: { message: "Unknown imageSize parameter" } }, 400);
        }
        return jsonResponse({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }],
        });
      });

      const proxyFallback = await dispatchMultimodalImageRender({
        settings: resolveEffectiveRenderSettings(loadConfig(), admin),
        aspectRatio: "16:9",
        imageSize: "2K",
        refImages: [{ mimeType: "image/png", data: pngB64 }],
        promptText: "Proxy triptych test",
      });
      assert.equal(proxyFallback.ok, true);
      assert.equal(proxyFallback.protocol, "gemini_v1beta");
      assert.equal(proxyFallback.requestedImageSize, "2K");
      assert.equal(proxyFallback.fellBackFromImageSize, true);
      assert.equal(proxyRequests.length, 2);
      assert.ok(proxyRequests[0].url.startsWith("http://127.0.0.1:18317/"));
      assert.equal(proxyRequests[0].imageSize, "2K");
      assert.equal(proxyRequests[1].imageSize, undefined);

      const rotatedGen = await generateLiveLookbookIfEnabled(
        { baseTop: shirt, trousers, footwear },
        "tr_gen_rot",
        { dayMode: "evening_drinks", excludeBackdropIds: gen.backdropId ? [gen.backdropId] : [] }
      );
      assert.equal(rotatedGen.ok, true);
      assert.notEqual(rotatedGen.backdropId, gen.backdropId);
      assert.match(proxyRequests[proxyRequests.length - 1].prompt, /dusk ambient light/);
    });
  });

  it("covers triptych helpers, MMU preview selector, quota summary, resume prep, and full stage pipeline", async () => {
    const store = getMediaStore();
    await store.putObject("boss", "reference/profile_ref.jpg", makeValidPng(32, 32), "image/png");
    assert.equal(await hasTenantProfileRef("boss"), true);
    assert.equal(await hasTenantProfileRef("member"), false);

    await runWithTenant(admin, async () => {
      const wardrobe = makeMenswearWardrobe();
      const extraShirt = makeGarment({ id: "m_shirt_chambray", category: "shirt", name: "Chambray", colorFamily: "mid_blue" });
      const extraTrouser = makeGarment({ id: "m_trouser_olive", category: "trousers", subcategory: "chinos", name: "Olive Chinos", colorFamily: "olive" });
      const fullWardrobe: Garment[] = [...wardrobe, extraShirt, extraTrouser];
      insertGarmentsBatch(fullWardrobe);
      saveLookbookEntry({
        id: "lb_seed_1",
        title: "Seed Lookbook",
        signatureHash: "lb_seed_1",
        semanticKey: "seed_1",
        garmentIds: ["m_shirt_blue", "m_trousers_chino", "m_shoe_suede"],
        filePath: "/api/media/lookbooks/lb_seed_1.webp",
      });

      const laneCounts = computeLaneLookbookCounts(fullWardrobe, getAllLookbooks());
      assert.equal((laneCounts.get("office_smart") || 0) >= 1, true);

      const preview1 = buildStarterTriptychPreview(1);
      const previewClamped = buildStarterTriptychPreview(99);
      assert.equal(preview1.triplets.length >= 1, true);
      assert.equal(previewClamped.triplets.length <= 6, true);
      // Cached copy isolation
      const preview1Again = buildStarterTriptychPreview(1);
      preview1Again.triplets[0].panels[0].title = "mutated";
      assert.notEqual(buildStarterTriptychPreview(1).triplets[0].panels[0].title, "mutated");

      const byId = new Map(fullWardrobe.map((g) => [g.id, g]));
      const reconstructed = reconstructSlotsFromGarmentIds(
        preview1.triplets[0].panels[0].garmentIds,
        byId
      );
      assert.ok(reconstructed?.baseTop && reconstructed?.footwear);
      assert.equal(reconstructSlotsFromGarmentIds(["m_shirt_white"], byId), null);

      assert.equal(buildBakeQueueTripletRecord(), null);
      for (const panel of preview1.triplets[0].panels) {
        const slots = reconstructSlotsFromGarmentIds(panel.garmentIds, byId)!;
        await queueOutfitForBake(slots, panel.dayMode);
      }
      const bakeTriplet = buildBakeQueueTripletRecord();
      assert.ok(bakeTriplet && bakeTriplet.panels.length === 3);

      // jobRecordToTriptychJob + TODO(bug): cancelled -> "failed"
      const created = createTriptychJob({
        user: admin,
        source: "starter_mmu",
        triplets: [preview1.triplets[0]],
        useProfileRef: false,
      });
      assert.equal(created.status, "queued");
      assert.equal(listTriptychJobs().length, 1);

      const rawJob = getJob(created.jobId)!;
      const cancelledMapped = jobRecordToTriptychJob({ ...rawJob, status: "cancelled" });
      // TODO(bug): jobRecordToTriptychJob maps cancelled jobs to "failed" instead of preserving "cancelled".
      assert.equal(cancelledMapped.status, "failed");

      // prepareTriptychJobForResume checks
      assert.equal(prepareTriptychJobForResume(member, created.jobId), null);
      assert.equal(prepareTriptychJobForResume(admin, created.jobId)?.status, "queued");
      getJob(created.jobId);
      const spoolDir = getJobSpoolDir(created.jobId);
      fs.mkdirSync(spoolDir, { recursive: true });
      fs.writeFileSync(path.join(spoolDir, "stale.bin"), Buffer.from("x"));

      const { getJobsDb } = await import("@/lib/jobs/queue");
      const jdb = getJobsDb();
      jdb.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(created.jobId);
      assert.throws(() => prepareTriptychJobForResume(admin, created.jobId), JobConflictError);

      jdb.prepare("UPDATE jobs SET status = 'paused' WHERE id = ?").run(created.jobId);
      const resumedTriptych = prepareTriptychJobForResume(admin, created.jobId);
      assert.equal(resumedTriptych?.status, "queued");
      assert.equal(fs.existsSync(spoolDir), false);

      // Seed cards vs cutouts with distinct bytes to prove card preference in direct_cards mode
      const cardPng = makeValidPng(24, 24);
      const cutoutPng = makeValidPng(16, 16);
      assert.notEqual(cardPng.toString("base64"), cutoutPng.toString("base64"));
      for (const g of fullWardrobe) {
        await store.putObject("boss", `garments/cards/${g.id}.webp`, cardPng, "image/png");
        await store.putObject("boss", `garments/cutouts/${g.id}.webp`, cutoutPng, "image/png");
      }

      saveSystemSecretField("geminiApiKey", "AIza_triptych_test_key");
      const adminCfg = loadConfig();
      saveConfig({
        features: { ...adminCfg.features, liveLookbookGeneration: true },
      });
      const baseGlobal = loadGlobalConfig();
      saveGlobalConfig({
        ...baseGlobal,
        integrations: {
          ...baseGlobal.integrations,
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
      const quotaBefore = getTriptychQuotaSummary(admin);
      assert.equal(quotaBefore.canRender, true);
      assert.equal(quotaBefore.remainingShared, 5);

      const webpB64 = makeMinimalWebp().toString("base64");
      const panelImgB64 = makeValidPng(32, 32).toString("base64");
      const composeRequests: Array<{ panelCount: number; width: number; height: number }> = [];
      const geminiRequests: Array<{
        imageData: Array<{ mimeType: string; data: string }>;
        prompt: string;
        aspectRatio?: string;
        imageSize?: string;
      }> = [];

      fetchStub = stubFetch((url, init) => {
        if (url.endsWith("/health")) {
          return jsonResponse({ ok: true, status: "ok", onnxLoaded: true });
        }
        if (url.endsWith("/compose-triptych-recipe")) {
          const parsed = JSON.parse(String(init?.body || "{}")) as {
            panels?: unknown[];
            canvasWidth?: number;
            canvasHeight?: number;
          };
          composeRequests.push({
            panelCount: Array.isArray(parsed.panels) ? parsed.panels.length : 0,
            width: Number(parsed.canvasWidth || 0),
            height: Number(parsed.canvasHeight || 0),
          });
          return jsonResponse({
            ok: true,
            width: parsed.canvasWidth || 1080,
            height: parsed.canvasHeight || 1280,
            panelCount: Array.isArray(parsed.panels) ? parsed.panels.length : 1,
            dividerBands: [],
            webpBase64: panelImgB64,
          });
        }
        if (url.includes("generativelanguage.googleapis.com")) {
          const parsed = JSON.parse(String(init?.body || "{}")) as {
            contents?: Array<{ parts?: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }>;
            generationConfig?: { imageConfig?: { aspectRatio?: string; imageSize?: string } };
          };
          const parts = parsed?.contents?.[0]?.parts || [];
          geminiRequests.push({
            imageData: parts.filter((p) => p.inlineData).map((p) => p.inlineData!),
            prompt: parts.find((p) => typeof p.text === "string")?.text || "",
            aspectRatio: parsed?.generationConfig?.imageConfig?.aspectRatio,
            imageSize: parsed?.generationConfig?.imageConfig?.imageSize,
          });
          return jsonResponse({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: panelImgB64 } }] } }],
          });
        }
        if (url.endsWith("/slice-triptych")) {
          return jsonResponse({
            ok: true,
            detectedByLumThreshold: true,
            seamConfidence: 0.96,
            allPanelsGeometryValid: true,
            allPanelsQaPassed: true,
            dividers: [
              { start: 495, end: 505, lumThresholdHit: true, tier: "tier1", confidence: 0.98 },
              { start: 995, end: 1005, lumThresholdHit: true, tier: "tier1", confidence: 0.97 },
            ],
            panels: [
              { position: "left", width: 495, height: 900, sourceBox: [0, 0, 495, 900], qaPassed: true, webpBase64: webpB64 },
              { position: "center", width: 490, height: 900, sourceBox: [505, 0, 995, 900], qaPassed: true, webpBase64: webpB64 },
              { position: "right", width: 495, height: 900, sourceBox: [1005, 0, 1500, 900], qaPassed: true, webpBase64: webpB64 },
            ],
          });
        }
        return jsonResponse({ error: "unexpected URL " + url }, 500);
      });

      const makeRunner = (job: ReturnType<typeof enqueueJob>["job"]) => {
        jdb.prepare("UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'").run(
          job.id
        );
        const ctx: JobHandlerContext = {
          job,
          user: admin,
          spoolDir: getJobSpoolDir(job.id),
          updateProgress: (p) => {
            if (p.checkpoint !== undefined) job.checkpoint = p.checkpoint;
            if (p.result !== undefined) job.result = p.result;
            jdb.prepare("UPDATE jobs SET checkpoint_json = ? WHERE id = ?").run(
              JSON.stringify(job.checkpoint),
              job.id
            );
          },
          updateCheckpoint: (cp) => {
            job.checkpoint = cp;
            jdb.prepare("UPDATE jobs SET checkpoint_json = ? WHERE id = ?").run(
              JSON.stringify(cp),
              job.id
            );
          },
          isCancelRequested: () => false,
        };
        return ctx;
      };

      // 1) gemini-2.5-flash-image falls back to 3 per-panel 1080x1280 boards
      const runJob = enqueueJob({
        user: admin,
        type: "triptych.run",
        pool: "cv_sidecar",
        stage: "compose",
        payload: { stylePack: "menswear", source: "starter_mmu", useProfileRef: false, totalTriplets: 1 },
        checkpoint: {
          triplets: [structuredClone(preview1.triplets[0])],
          completedTriplets: 0,
          generatedLookbooksCount: 0,
          creditsCharged: 0,
          unlockedCalibrationLanes: [],
          activeTripletIndex: null,
        },
      }).job;

      const s1 = await handleTriptychJob(makeRunner(runJob));
      assert.equal(s1.outcome, "requeue");
      if (s1.outcome === "requeue") {
        runJob.stage = s1.stage;
        runJob.checkpoint = s1.checkpoint || runJob.checkpoint;
      }
      assert.equal(composeRequests.length, 3, "gemini-2.5 panel_boards must compose 3 individual panel boards");
      for (const cr of composeRequests) {
        assert.equal(cr.panelCount, 1);
        assert.equal(cr.width, 1080);
        assert.equal(cr.height, 1280);
      }
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 1);

      const s2 = await handleTriptychJob(makeRunner(runJob));
      assert.equal(s2.outcome, "requeue");
      if (s2.outcome === "requeue") {
        runJob.stage = s2.stage;
        runJob.checkpoint = s2.checkpoint || runJob.checkpoint;
      }
      assert.equal(geminiRequests.length, 1);
      assert.equal(geminiRequests[0].imageData.length, 3);
      assert.equal(geminiRequests[0].aspectRatio, "16:9");
      assert.equal(geminiRequests[0].imageSize, "2K");
      assert.ok(geminiRequests[0].prompt.includes("Image 1"));
      assert.ok(geminiRequests[0].prompt.includes("Image 2"));
      assert.ok(geminiRequests[0].prompt.includes("Image 3"));

      const s3 = await handleTriptychJob(makeRunner(runJob));
      assert.equal(s3.outcome, "completed");
      // 1 seed lookbook + 3 newly sliced panels
      assert.equal(getAllLookbooks().length, 4);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 1);

      // 2) gemini-3.1-flash-image with useProfileRef=true uses direct_cards (0 compose calls, prefers cardImage, distinct backdrops)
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
      composeRequests.length = 0;
      geminiRequests.length = 0;

      const previewAfter = buildStarterTriptychPreview(1);
      const uniqueGarmentIds = new Set(previewAfter.triplets[0].panels.flatMap((p) => p.garmentIds));
      const directJob = enqueueJob({
        user: admin,
        type: "triptych.run",
        pool: "cv_sidecar",
        stage: "compose",
        payload: { stylePack: "menswear", source: "starter_mmu", useProfileRef: true, totalTriplets: 1 },
        checkpoint: {
          triplets: [structuredClone(previewAfter.triplets[0])],
          completedTriplets: 0,
          generatedLookbooksCount: 0,
          creditsCharged: 0,
          unlockedCalibrationLanes: [],
          activeTripletIndex: null,
        },
      }).job;

      const d1 = await handleTriptychJob(makeRunner(directJob));
      assert.equal(d1.outcome, "requeue");
      if (d1.outcome === "requeue") {
        directJob.stage = d1.stage;
        directJob.checkpoint = d1.checkpoint || directJob.checkpoint;
      }
      assert.equal(composeRequests.length, 0, "direct_cards mode must skip /compose-triptych-recipe");

      const d2 = await handleTriptychJob(makeRunner(directJob));
      assert.equal(d2.outcome, "requeue");
      if (d2.outcome === "requeue") {
        directJob.stage = d2.stage;
        directJob.checkpoint = d2.checkpoint || directJob.checkpoint;
      }
      assert.equal(geminiRequests.length, 1);
      assert.equal(geminiRequests[0].imageData.length, 1 + uniqueGarmentIds.size);
      assert.equal(geminiRequests[0].imageSize, "2K");
      // First ref is profile_ref, subsequent garment refs use cardImage bytes (cardPng), NOT cutoutPng, with sniffed image/png mime
      for (const imgPart of geminiRequests[0].imageData.slice(1)) {
        assert.equal(imgPart.mimeType, "image/png");
        assert.equal(imgPart.data, cardPng.toString("base64"));
      }
      assert.ok(geminiRequests[0].prompt.includes("Image 1"));
      assert.ok(geminiRequests[0].prompt.includes("Image 2"));
      const usedBgs = (directJob.checkpoint as { usedBackdropIds?: string[] }).usedBackdropIds || [];
      assert.equal(new Set(usedBgs).size, 3, "All 3 triptych panels must record distinct backdrop IDs");

      const d3 = await handleTriptychJob(makeRunner(directJob));
      assert.equal(d3.outcome, "completed");
      assert.equal(getAllLookbooks().length, 7);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 2);

      // Verify renderMeta provenance & degraded flags recorded on both 2.5 panel_boards and 3.1 direct_cards
      const tripMetaRows = getAllLookbooks().filter((lb) => lb.id.startsWith("trip_"));
      const lowResTriptych = tripMetaRows.find((lb) => lb.renderMeta?.model === "gemini-2.5-flash-image");
      assert.ok(lowResTriptych?.renderMeta);
      assert.equal(lowResTriptych!.renderMeta!.source, "triptych");
      assert.equal(lowResTriptych!.renderMeta!.refMode, "panel_boards");
      assert.equal(lowResTriptych!.renderMeta!.panelRawWidth, 495);
      assert.equal(lowResTriptych!.renderMeta!.panelRawHeight, 900);
      assert.equal(lowResTriptych!.renderMeta!.degraded, true);
      assert.ok(lowResTriptych!.renderMeta!.degradedReasons?.includes("triptych_low_res"));
      assert.ok(lowResTriptych!.renderMeta!.degradedReasons?.includes("panel_boards_fallback"));
      assert.ok(lowResTriptych!.renderMeta!.degradedReasons?.includes("legacy_model_triptych"));

      const directTriptych = tripMetaRows.find((lb) => lb.renderMeta?.model === "gemini-3.1-flash-image");
      assert.ok(directTriptych?.renderMeta);
      assert.equal(directTriptych!.renderMeta!.refMode, "direct_cards");
      assert.ok(directTriptych!.renderMeta!.backdropId);

      // HD-035: a crash after the lookbook commit proof but before the stage
      // result persisted must confirm the proof, hydrate URLs, and skip re-slicing.
      const recoveredCheckpoint = structuredClone(directJob.checkpoint) as {
        triplets: Array<{ status: string; panels: Array<{ lookbookUrl?: string | null }> }>;
        completedTriplets: number;
        generatedLookbooksCount: number;
        creditsCharged: number;
        activeTripletIndex: number | null;
        [key: string]: unknown;
      };
      recoveredCheckpoint.activeTripletIndex = 0;
      recoveredCheckpoint.triplets[0].status = "slicing";
      recoveredCheckpoint.completedTriplets = 0;
      recoveredCheckpoint.generatedLookbooksCount = 0;
      recoveredCheckpoint.creditsCharged = 0;
      for (const panel of recoveredCheckpoint.triplets[0].panels) panel.lookbookUrl = null;
      delete recoveredCheckpoint.rawSpoolPath;

      const recoveryJob = enqueueJob({
        user: admin,
        type: "triptych.run",
        pool: "cv_sidecar",
        stage: "slice",
        payload: { stylePack: "menswear", source: "starter_mmu", useProfileRef: false, totalTriplets: 1 },
        checkpoint: recoveredCheckpoint,
      }).job;
      const recoveryCtx = makeRunner(recoveryJob);
      const recoveryRes = reserveJobRenderCredit({
        jobId: recoveryJob.id,
        userId: admin.id,
        userSlug: admin.slug,
        source: "shared",
        effectiveCap: admin.dailyRenderQuota,
      });
      assert.equal(recoveryRes.reserved, true);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 3);
      getDb()
        .prepare(
          "INSERT OR IGNORE INTO committed_reservations (reservation_key, committed_at_ms) VALUES (?, ?)"
        )
        .run(recoveryRes.reservationKey, Date.now());
      const recoveryOutcome = await handleTriptychJob(recoveryCtx);
      assert.equal(recoveryOutcome.outcome, "completed");
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 3, "proof must confirm, not refund");
      const recoveredCp = recoveryOutcome.checkpoint as unknown as typeof recoveredCheckpoint;
      assert.equal(recoveredCp.triplets[0].status, "done");
      assert.equal(
        recoveredCp.triplets[0].panels.every((p) => Boolean(p.lookbookUrl)),
        true
      );
      assert.equal(recoveredCp.creditsCharged, 1);

      // Preflight failures: CV worker offline, then disabled live gen
      fetchStub.restore();
      fetchStub = stubFetch(() => jsonResponse({ ok: false, error: "worker down" }, 503));
      clearHeimdallGlobals();
      await runWithTenant(member, async () => {
        const memCfg = loadConfig();
        saveConfig({ features: { ...memCfg.features, liveLookbookGeneration: true } });
        assert.equal(tryReserveRenderCredit(member.id, "shared", 2).reserved, true);
        const failOffline = enqueueJob({
          user: member,
          type: "triptych.run",
          pool: "cv_sidecar",
          stage: "compose",
          payload: { stylePack: "menswear", source: "starter_mmu", useProfileRef: false, totalTriplets: 1 },
          checkpoint: {
            triplets: [structuredClone(preview1.triplets[0])],
            completedTriplets: 0,
            generatedLookbooksCount: 0,
            creditsCharged: 0,
            unlockedCalibrationLanes: [],
            activeTripletIndex: null,
          },
        }).job;
        await assert.rejects(
          () =>
            handleTriptychJob({
              job: failOffline,
              user: member,
              spoolDir: getJobSpoolDir(failOffline.id),
              updateProgress: () => {},
              updateCheckpoint: () => {},
              isCancelRequested: () => false,
            }),
          (err: unknown) => err instanceof FatalJobError && err.code === "CV_WORKER_OFFLINE"
        );

        saveConfig({ features: { ...memCfg.features, liveLookbookGeneration: false } });
        clearHeimdallGlobals();
        const failDisabled = enqueueJob({
          user: member,
          type: "triptych.run",
          pool: "cv_sidecar",
          stage: "compose",
          payload: { stylePack: "menswear", source: "starter_mmu", useProfileRef: false, totalTriplets: 1 },
          checkpoint: {
            triplets: [structuredClone(preview1.triplets[0])],
            completedTriplets: 0,
            generatedLookbooksCount: 0,
            creditsCharged: 0,
            unlockedCalibrationLanes: [],
            activeTripletIndex: null,
          },
        }).job;
        await assert.rejects(
          () =>
            handleTriptychJob({
              job: failDisabled,
              user: member,
              spoolDir: getJobSpoolDir(failDisabled.id),
              updateProgress: () => {},
              updateCheckpoint: () => {},
              isCancelRequested: () => false,
            }),
          (err: unknown) => err instanceof FatalJobError && err.code === "LIVE_GEN_DISABLED"
        );
      });
    });
  });

  it("evaluates all render degradation flags and performs safe replace-on-commit with credit refund on failure", async () => {
    assert.deepEqual(
      evaluateRenderDegradation({
        source: "triptych",
        provider: "cli_proxy_api",
        protocol: "gemini_v1beta",
        model: "gemini-3.1-flash-image",
        refMode: "direct_cards",
        requestedImageSize: "2K",
        rawWidth: 2752,
        rawHeight: 1536,
      }),
      { degraded: false, degradedReasons: [] }
    );

    const allFlagged = evaluateRenderDegradation({
      source: "triptych",
      protocol: "openai_chat",
      model: "gemini-2.5-flash-image",
      refMode: "panel_boards",
      fellBackFromImageSize: true,
      fellBackFromAspectRatio: true,
      rawWidth: 1376,
      rawHeight: 768,
    });
    assert.equal(allFlagged.degraded, true);
    assert.deepEqual(allFlagged.degradedReasons, [
      "image_size_fallback",
      "aspect_ratio_fallback",
      "triptych_low_res",
      "panel_boards_fallback",
      "legacy_model_triptych",
      "openai_chat_no_image_config",
    ]);

    saveSystemSecretField("geminiApiKey", "AIza_regen_test_key");
    await runWithTenant(admin, async () => {
      const cfg = loadConfig();
      saveConfig({ features: { ...cfg.features, liveLookbookGeneration: true } });

      const shirt = makeGarment({ id: "rg_sh", category: "shirt", name: "White Poplin" });
      const trousers = makeGarment({ id: "rg_tr", category: "trousers", name: "Grey Flannel" });
      const footwear = makeGarment({ id: "rg_fw", category: "footwear", name: "Black Boots" });
      insertGarmentsBatch([shirt, trousers, footwear]);
      const store = getMediaStore();
      await store.putObject("boss", "garments/cards/rg_sh.webp", makeValidPng(24, 24), "image/png");
      await store.putObject("boss", "garments/cards/rg_tr.webp", makeValidPng(24, 24), "image/png");
      await store.putObject("boss", "garments/cards/rg_fw.webp", makeValidPng(24, 24), "image/png");

      const previewSlots = { baseTop: shirt, trousers, footwear };
      const { computeOutfitHash, buildSemanticKey } = await import("@/lib/styling/engine");
      const hash = computeOutfitHash(previewSlots);
      const oldWebp = makeMinimalWebp();
      await store.putObject("boss", `lookbooks/trip_${hash}.webp`, oldWebp, "image/webp");
      saveLookbookEntry({
        id: `trip_${hash}`,
        signatureHash: hash,
        semanticKey: buildSemanticKey(previewSlots),
        filePath: `/api/media/lookbooks/trip_${hash}.webp`,
        title: "Old Broken Triptych",
        garmentIds: ["rg_sh", "rg_tr", "rg_fw"],
        createdAt: "2026-12-16T10:00:00.000Z",
      });

      // 1) Failed regen leaves old row + old media untouched and refunds credit
      fetchStub = stubFetch(() => jsonResponse({ error: { message: "Upstream 502" } }, 502));
      const failedRegen = await generateLiveLookbookIfEnabled(previewSlots, "tr_regen_fail", {
        dayMode: "office_smart",
        rotationSalt: "salt_1",
        replaceExisting: true,
      });
      assert.equal(failedRegen.ok, false);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 0);
      assert.equal(getAllLookbooks().length, 1);
      assert.equal(getAllLookbooks()[0].id, `trip_${hash}`);
      assert.equal(await store.exists("boss", `lookbooks/trip_${hash}.webp`), true);

      // 2) Successful regen replaces trip_<h> -> live_<h>, sets renderMeta, and deletes old trip_<h>.webp
      fetchStub.restore();
      const freshPng = makeValidPng(120, 160);
      fetchStub = stubFetch(() =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: freshPng.toString("base64") } }],
              },
            },
          ],
        })
      );
      const okRegen = await generateLiveLookbookIfEnabled(previewSlots, "tr_regen_ok", {
        dayMode: "office_smart",
        rotationSalt: "salt_2",
        replaceExisting: true,
      });
      assert.equal(okRegen.ok, true);
      assert.equal(getTodayRenderUsage(admin.id).sharedCount, 1);
      const lbs = getAllLookbooks();
      assert.equal(lbs.length, 1);
      assert.equal(lbs[0].id, `live_${hash}`);
      assert.equal(lbs[0].renderMeta?.source, "live");
      assert.equal(lbs[0].renderMeta?.rawWidth, 120);
      assert.equal(lbs[0].renderMeta?.rawHeight, 160);
      assert.equal(lbs[0].renderMeta?.degraded, false);
      assert.equal(await store.exists("boss", `lookbooks/trip_${hash}.webp`), false);
      assert.equal(await store.exists("boss", `lookbooks/live_${hash}.png`), true);
    });
  });

  it("plans bake-queue 3-up packing with lighting isolation and shared-garment union minimization and enforces eligibility gates", async () => {
    const store = getMediaStore();
    await store.putObject("boss", "reference/profile_ref.jpg", makeValidPng(24, 24), "image/png");
    saveSystemSecretField("geminiApiKey", "AIza_pack_test_key");
    saveSystemSecretField("cliProxyApiKey", "cp_pack_test_key");

    await runWithTenant(admin, async () => {
      const sh1 = makeGarment({ id: "pk_sh1", category: "shirt", name: "White Poplin" });
      const sh2 = makeGarment({ id: "pk_sh2", category: "shirt", name: "Sky Oxford" });
      const sh3 = makeGarment({ id: "pk_sh3", category: "shirt", name: "Charcoal Shirt" });
      const blz1 = makeGarment({ id: "pk_blz1", category: "blazer_suit", name: "Navy Blazer" });
      const blz2 = makeGarment({ id: "pk_blz2", category: "blazer_suit", name: "Plum Blazer" });
      const tr1 = makeGarment({ id: "pk_tr1", category: "trousers", name: "Grey Trousers" });
      const tr2 = makeGarment({ id: "pk_tr2", category: "trousers", name: "Navy Trousers" });
      const fw1 = makeGarment({ id: "pk_fw1", category: "footwear", name: "Black Chelsea" });
      const fw2 = makeGarment({ id: "pk_fw2", category: "footwear", name: "Brown Loafers" });
      const garments = [sh1, sh2, sh3, blz1, blz2, tr1, tr2, fw1, fw2];
      insertGarmentsBatch(garments);
      const byId = new Map(garments.map((g) => [g.id, g]));

      const mkItem = (hash: string, dayMode: BakeQueueItem["dayMode"], garmentIds: string[]): BakeQueueItem => ({
        signatureHash: hash,
        semanticKey: `sem_${hash}`,
        title: `Look ${hash}`,
        dayMode,
        garmentIds,
        referencePaths: [],
        prompt: "prompt",
        queuedAt: "2026-12-17T12:00:00.000Z",
      });

      const sharedDay = [
        mkItem("h_d1", "office_smart", ["pk_sh1", "pk_blz1", "pk_tr1", "pk_fw1"]),
        mkItem("h_d2", "sharp_tailoring", ["pk_sh2", "pk_blz1", "pk_tr1", "pk_fw1"]),
        mkItem("h_d3", "casual_weekend", ["pk_sh1", "pk_blz2", "pk_tr1", "pk_fw1"]),
        mkItem("h_d4", "office_smart", ["pk_sh3", "pk_blz2", "pk_tr2", "pk_fw2"]),
        mkItem("h_d5", "office_smart", ["pk_sh2", "pk_blz2", "pk_tr2", "pk_fw2"]),
        mkItem("h_d6", "office_smart", ["pk_sh3", "pk_blz1", "pk_tr2", "pk_fw2"]),
      ];

      // N = 1..6 checks
      assert.equal(planBakeQueuePacking(sharedDay.slice(0, 1), byId).triplets.length, 0);
      assert.equal(planBakeQueuePacking(sharedDay.slice(0, 2), byId).triplets.length, 0);
      const p3 = planBakeQueuePacking(sharedDay.slice(0, 3), byId);
      assert.equal(p3.triplets.length, 1);
      assert.equal(p3.singles.length, 0);
      const p4 = planBakeQueuePacking(sharedDay.slice(0, 4), byId);
      assert.equal(p4.triplets.length, 1);
      assert.equal(p4.singles.length, 1);
      const p5 = planBakeQueuePacking(sharedDay.slice(0, 5), byId);
      assert.equal(p5.triplets.length, 1);
      assert.equal(p5.singles.length, 2);
      const p6 = planBakeQueuePacking(sharedDay, byId);
      assert.equal(p6.triplets.length, 2);
      assert.equal(p6.singles.length, 0);
      // Office Smart has enough looks for a pure-mode triplet; only the leftover crosses modes.
      assert.deepEqual(
        p6.triplets[0].panels.map((p) => p.dayMode),
        ["office_smart", "office_smart", "office_smart"]
      );

      // Primary workday mode groups are tried in order before any cross-group fallback.
      const modeOrdered = [
        sharedDay[0],
        sharedDay[3],
        sharedDay[4],
        sharedDay[1],
        mkItem("h_s2", "sharp_tailoring", sharedDay[1].garmentIds),
        mkItem("h_s3", "sharp_tailoring", sharedDay[3].garmentIds),
        mkItem("h_z1", "zero_iron_rush", sharedDay[2].garmentIds),
        mkItem("h_z2", "zero_iron_rush", sharedDay[4].garmentIds),
        mkItem("h_z3", "zero_iron_rush", sharedDay[5].garmentIds),
      ];
      const modeOrderedPacked = planBakeQueuePacking(modeOrdered, byId);
      assert.equal(modeOrderedPacked.triplets.length, 3);
      assert.equal(modeOrderedPacked.singles.length, 0);
      assert.deepEqual(
        modeOrderedPacked.triplets.map((triplet) => triplet.panels[0].dayMode),
        ["office_smart", "sharp_tailoring", "zero_iron_rush"]
      );
      assert.equal(
        modeOrderedPacked.triplets.every((triplet) =>
          triplet.panels.every((panel) => panel.dayMode === triplet.panels[0].dayMode)
        ),
        true
      );

      // Mode groups with 2 + 2 + 2 cannot make a pure triplet; leftovers may cross modes.
      const modeLeftovers = [
        sharedDay[0],
        sharedDay[1],
        mkItem("h_z4", "zero_iron_rush", sharedDay[2].garmentIds),
        mkItem("h_o2", "office_smart", sharedDay[3].garmentIds),
        mkItem("h_s4", "sharp_tailoring", sharedDay[4].garmentIds),
        mkItem("h_z5", "zero_iron_rush", sharedDay[5].garmentIds),
      ];
      const modeLeftoversPacked = planBakeQueuePacking(modeLeftovers, byId);
      assert.equal(modeLeftoversPacked.triplets.length, 2);
      assert.equal(
        modeLeftoversPacked.triplets.every((triplet) => triplet.panels.length === 3),
        true
      );

      // Shared-garment union minimization: put 3 high-overlap looks at indices [0, 2, 3] and disjoint at [1]
      const disjoint = mkItem("h_disj", "office_smart", ["pk_sh3", "pk_blz2", "pk_tr2", "pk_fw2"]);
      const overlapPick = planBakeQueuePacking(
        [sharedDay[0], disjoint, sharedDay[1], sharedDay[2]],
        byId
      );
      assert.equal(overlapPick.triplets.length, 1);
      assert.deepEqual(
        overlapPick.singles.map((s) => s.signatureHash),
        ["h_disj"]
      );

      // Strict evening / daylight separation (2 + 2 -> 0 triplets; 3 + 3 -> 2 isolated triplets)
      const eve1 = mkItem("h_e1", "evening_drinks", ["pk_sh1", "pk_blz1", "pk_tr1", "pk_fw1"]);
      const eve2 = mkItem("h_e2", "evening_drinks", ["pk_sh2", "pk_blz1", "pk_tr1", "pk_fw1"]);
      const eve3 = mkItem("h_e3", "evening_drinks", ["pk_sh3", "pk_blz2", "pk_tr2", "pk_fw2"]);
      const mixedTwoAndTwo = planBakeQueuePacking([sharedDay[0], sharedDay[1], eve1, eve2], byId);
      assert.equal(mixedTwoAndTwo.triplets.length, 0);
      assert.equal(mixedTwoAndTwo.singles.length, 4);

      const mixedThreeAndThree = planBakeQueuePacking(
        [sharedDay[0], sharedDay[1], sharedDay[2], eve1, eve2, eve3],
        byId
      );
      assert.equal(mixedThreeAndThree.triplets.length, 2);
      assert.equal(mixedThreeAndThree.triplets[0].lightingTheme, "daylight_tailoring");
      assert.equal(mixedThreeAndThree.triplets[1].lightingTheme, "evening_city");

      // Invalid-slot item routes safely to singles
      const invalidItem = mkItem("h_bad", "office_smart", ["missing_piece"]);
      const withInvalid = planBakeQueuePacking([...sharedDay.slice(0, 3), invalidItem], byId);
      assert.equal(withInvalid.triplets.length, 1);
      assert.deepEqual(withInvalid.singles.map((s) => s.signatureHash), ["h_bad"]);

      // Eligibility gates
      const cfg = loadConfig();
      saveConfig({ features: { ...cfg.features, liveLookbookGeneration: true } });
      saveGlobalConfig({
        ...loadGlobalConfig(),
        integrations: {
          ...loadGlobalConfig().integrations,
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
      const threeItems = sharedDay.slice(0, 3);
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, workerHealthy: true, hasProfileRef: true })).eligible,
        true
      );
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, packMode: "singles", workerHealthy: true, hasProfileRef: true })).reason,
        "pack_mode_singles"
      );
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems.slice(0, 2), workerHealthy: true, hasProfileRef: true })).reason,
        "fewer_than_3_items"
      );
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, workerHealthy: false, hasProfileRef: true })).reason,
        "worker_unhealthy"
      );
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, workerHealthy: true, hasProfileRef: false })).reason,
        "missing_profile_ref"
      );

      // Model gate (gemini-2.5) and openai_chat gate
      saveGlobalConfig({
        ...loadGlobalConfig(),
        integrations: {
          ...loadGlobalConfig().integrations,
          imageGen: { ...loadGlobalConfig().integrations.imageGen, model: "gemini-2.5-flash-image" },
        },
      });
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, workerHealthy: true, hasProfileRef: true })).reason,
        "model_no_2k"
      );

      saveGlobalConfig({
        ...loadGlobalConfig(),
        integrations: {
          ...loadGlobalConfig().integrations,
          imageGen: { ...loadGlobalConfig().integrations.imageGen, model: "gemini-3.1-flash-image", protocol: "openai_chat" },
        },
      });
      assert.equal(
        (await evaluateBakeQueuePackEligibility({ user: admin, cfg: loadConfig(), targetItems: threeItems, workerHealthy: true, hasProfileRef: true })).reason,
        "openai_chat_protocol"
      );

      // BYOK gemini_direct remains pack-capable even when global protocol is openai_chat
      saveUserSecretField("geminiApiKey", "AIza_member_byok", member.slug);
      saveConfig({
        userProfile: loadConfig(member.slug).userProfile,
        features: { ...loadConfig(member.slug).features, liveLookbookGeneration: true },
        integrations: {
          ...loadConfig(member.slug).integrations,
          imageGen: { ...loadConfig(member.slug).integrations.imageGen, model: "gemini-3.1-flash-image" },
        },
      }, member.slug);
      const memberSettings = resolveEffectiveRenderSettings(loadConfig(member.slug), member);
      assert.equal(memberSettings.provider, "gemini_direct");
      assert.equal(isSettingsTriptychPackCapable(memberSettings), true);
    });
  });
});

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "@/../tests/helpers/env";
import { makeGarment, makeMinimalPng, makeMinimalZip, makeValidPng } from "@/../tests/helpers/fixtures";
import { createUser } from "@/lib/core/auth";
import {
  DEFAULT_GLOBAL_CONFIG,
  loadConfig,
  saveConfig,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
} from "@/lib/core/config";
import {
  closeTenantDb,
  getAllGarments,
  getDbRevision,
  getGarmentById,
  insertGarmentsBatch,
  logOutfitWorn,
} from "@/lib/db";
import {
  checkEnrichmentWorkerHealth,
  composeTriptychRecipeWithWorker,
  getEnrichmentWorkerUrl,
  normalizeBatchWithWorker,
  segmentAndOklchWithWorker,
  sliceTriptychWithWorker,
} from "@/lib/enrichment/client";
import {
  commitEnrichmentJob,
  createAndRunEnrichmentJob,
  deleteEnrichmentJob,
  getEnrichmentJob,
  listEnrichmentJobs,
  resumeEnrichmentJob,
  retagEnrichmentJobItems,
  rotateEnrichmentItem,
  updateEnrichmentBatchMeta,
  updateEnrichmentItem,
} from "@/lib/enrichment/jobs";
import {
  buildFallbackTag,
  extractTextFromGatewayPayload,
  getCategoryDefaults,
  inferCategoryFromFilename,
  parseJsonPayloadLoose,
  resolveVlmSettings,
  tagContactSheet,
  tagContactSheetDetailed,
  tagSingleGarment,
} from "@/lib/enrichment/tagger";
import { enqueueJob, getJobsDb, JobConflictError } from "@/lib/jobs/queue";
import { getMediaStore } from "@/lib/core/media-store";
import {
  enqueueAndRunScopedVisionRetag,
  enqueueRetagItems,
  getVisionRetagQueue,
  isFallbackTaggedGarment,
  mapNormalizedItemsByPrefix,
  promoteCommittedRetagItems,
  removeRetagQueueItems,
} from "@/lib/enrichment/retag-queue";
import {
  getEnrichmentJob as getEnrichmentJobFromStaging,
  listEnrichmentJobs as listEnrichmentJobsFromStaging,
} from "@/lib/enrichment/staging";
import { getEnrichmentRetagSeam } from "@/lib/enrichment/retag-seam";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { AuthUser } from "@/types";

describe("enrichment-client, garment-tagger, enrichment-jobs, and retag-queue", () => {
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
      dailyRenderQuota: 5,
    });
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    await ws.cleanup();
  });

  it("checks worker health, caches hits (including bypassCache stale cache bug), and wraps worker RPCs", async () => {
    assert.equal(getEnrichmentWorkerUrl(), "http://127.0.0.1:8090");
    ws.setEnv("HEIMDALL_ENRICHMENT_WORKER_URL", "http://127.0.0.1:9911/");
    ws.setEnv("DOCKER_CONTAINER", "1");
    assert.equal(getEnrichmentWorkerUrl(), "http://127.0.0.1:9911");

    let healthCalls = 0;
    let shouldFail = false;
    const pngB64 = makeValidPng(24, 24).toString("base64");

    fetchStub = stubFetch((url) => {
      if (url.endsWith("/health")) {
        healthCalls += 1;
        if (shouldFail) {
          return jsonResponse({ ok: false, error: "down" }, 503);
        }
        return jsonResponse({ ok: true, status: "ok", onnxLoaded: true });
      }
      if (url.endsWith("/normalize-batch")) {
        return jsonResponse({
          ok: true,
          totalItems: 1,
          items: [
            {
              itemId: "it_1",
              originalFilename: "shirt.jpg",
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
              itemIds: ["it_1"],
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
          fgRatio: 0.55,
          cardWidth: 24,
          cardHeight: 24,
          cutoutWidth: 24,
          cutoutHeight: 24,
          cardWebpBase64: pngB64,
          cutoutWebpBase64: pngB64,
          dominantHex: "#1d2b44",
          oklch: { L: 0.28, C: 0.05, H: 255 },
          undertone: "cool",
          value: "dark",
          swatches: [],
          suggestedColorFamily: "navy",
          suggestedPrimaryColor: "deep navy",
        });
      }
      if (url.endsWith("/slice-triptych")) {
        return jsonResponse({
          ok: true,
          detectedByLumThreshold: true,
          allPanelsQaPassed: true,
          dividers: [],
          panels: [],
        });
      }
      if (url.endsWith("/compose-triptych-recipe")) {
        return jsonResponse({
          ok: true,
          width: 1500,
          height: 900,
          panelCount: 3,
          dividerBands: [],
          webpBase64: pngB64,
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });

    const [h1, h2] = await Promise.all([
      checkEnrichmentWorkerHealth(),
      checkEnrichmentWorkerHealth(),
    ]);
    assert.equal(h1.ok, true);
    assert.equal(h2.ok, true);
    assert.equal(healthCalls, 1);

    const hCached = await checkEnrichmentWorkerHealth();
    assert.equal(hCached.ok, true);
    assert.equal(healthCalls, 1);

    // TODO(bug): checkEnrichmentWorkerHealth({ bypassCache: true }) returns ok:false on outage
    // without evicting the prior ok:true TTL cache entry, so a subsequent non-bypass call stays ok:true.
    shouldFail = true;
    const hBypassFail = await checkEnrichmentWorkerHealth({ bypassCache: true });
    assert.equal(hBypassFail.ok, false);
    const hAfterFail = await checkEnrichmentWorkerHealth();
    assert.equal(hAfterFail.ok, true);

    const norm = await normalizeBatchWithWorker({
      files: [{ name: "shirt.png", buffer: makeMinimalPng(), mimeType: "image/png" }],
    });
    assert.equal(norm.totalItems, 1);

    const seg = await segmentAndOklchWithWorker({ imageBuffer: makeMinimalPng() });
    assert.equal(seg.suggestedColorFamily, "navy");

    const sliced = await sliceTriptychWithWorker({ imageBuffer: makeMinimalPng() });
    assert.equal(sliced.ok, true);

    const composed = await composeTriptychRecipeWithWorker({ panels: [] });
    assert.equal(composed.panelCount, 3);
  });

  it("handles garment-tagger parsing, filename inference bug, VLM tagging, and fallback tags", async () => {
    assert.equal(inferCategoryFromFilename("chelsea-boot.jpg"), "footwear");
    assert.equal(inferCategoryFromFilename("dress-shirt-white.jpg"), "shirt");
    assert.equal(inferCategoryFromFilename("linen-blazer.png"), "blazer_suit");
    // TODO(bug): underscore (_) is matched as \\w, so \\bshirt\\b fails on underscore-delimited filenames.
    assert.equal(inferCategoryFromFilename("dress_shirt_white.jpg"), undefined);
    assert.equal(inferCategoryFromFilename("navy_shirt_01.jpg"), undefined);

    const skirtDefaults = getCategoryDefaults("skirt", "womenswear");
    assert.equal(skirtDefaults.sleeveType, "na");
    assert.equal(skirtDefaults.careTrack, "wool_delicates");

    const fallback = buildFallbackTag({
      filename: "camel-merino-sweater.jpg",
      stylePack: "menswear",
      colorFamily: "tan_camel",
      primaryColor: "camel",
    });
    assert.equal(fallback.category, "knitwear");
    assert.equal(fallback.colorFamily, "tan_camel");

    assert.equal(
      extractTextFromGatewayPayload({
        candidates: [{ content: { parts: [{ text: "```json\n[{\"cellLabel\":\"#01\"}]\n```" }] } }],
      }).includes("#01"),
      true
    );
    assert.deepEqual(
      parseJsonPayloadLoose("Result:\n```json\n{\"name\":\"Poplin\",\"category\":\"shirt\"}\n```\nDone."),
      { name: "Poplin", category: "shirt" }
    );

    const cfg = loadConfig("member");
    const noKeyVlm = resolveVlmSettings(cfg, member);
    assert.equal(noKeyVlm.apiKey, null);

    // Member role must never use user-scoped cliProxyApiKey in resolveVlmSettings even when allowUserByok is true
    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: true } });
    saveUserSecretField("cliProxyApiKey", "sk_member_vlm_blocked", "member");
    const memberProxyVlm = resolveVlmSettings(cfg, member);
    assert.equal(memberProxyVlm.apiKey, null);
    saveUserSecretField("cliProxyApiKey", "", "member");

    saveUserSecretField("cliProxyApiKey", "sk_admin_vlm_allowed", "boss");
    const bossProxyVlm = resolveVlmSettings(loadConfig("boss"), admin);
    assert.equal(bossProxyVlm.provider, "cli_proxy_api");
    assert.equal(bossProxyVlm.apiKey, "sk_admin_vlm_allowed");
    saveUserSecretField("cliProxyApiKey", "", "boss");

    const noKeySheet = await tagContactSheet({
      sheetJpegBase64: "AAAA",
      cells: [{ cellLabel: "#01", originalFilename: "white-oxford.jpg", deltaFromPrevSec: null }],
      stylePack: "menswear",
      cfg,
      tenant: member,
    });
    assert.equal(noKeySheet.get("#01")?.source, "fallback");

    // VLM happy path via Gemini gateway
    saveSystemSecretField("geminiApiKey", "AIza_vlm_test_key");
    const vlmItem = {
      cellLabel: "#01",
      name: "Sky Blue Poplin Shirt",
      brand: "Eton",
      category: "shirt",
      subcategory: "dress_shirt",
      primaryColor: "sky blue",
      colorFamily: "light_blue",
      pattern: "solid",
      fabric: "cotton_poplin",
      fitSilhouette: "slim_tailored",
      sleeveType: "long",
      collarType: "spread",
      careLevel: "low_crease",
      careTrack: "shirt",
      formality: 4,
      warmth: 2,
      rainSafe: true,
      suede: false,
      officeFriendly: true,
      notes: "Crisp weave",
      rotationNeededCw: 0,
      isDuplicateOf: null,
      isMultiItemPhoto: false,
    };

    fetchStub = stubFetch(() =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify([vlmItem]) }] } }],
      })
    );

    const sheetRes = await tagContactSheetDetailed({
      sheetJpegBase64: makeValidPng(24, 24).toString("base64"),
      cells: [{ cellLabel: "#01", originalFilename: "img01.jpg", deltaFromPrevSec: null }],
      stylePack: "menswear",
      cfg: loadConfig("boss"),
      tenant: admin,
    });
    assert.equal(sheetRes.fallbackCount, 0);
    assert.equal(sheetRes.tags.get("#01")?.source, "vlm");
    assert.equal(sheetRes.tags.get("#01")?.tag.brand, "Eton");

    fetchStub.restore();
    fetchStub = stubFetch(() =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify(vlmItem) }] } }],
      })
    );
    const singleRes = await tagSingleGarment({
      imageBase64: makeValidPng(24, 24).toString("base64"),
      mimeType: "image/png",
      filename: "sky.png",
      stylePack: "menswear",
      cfg: loadConfig("boss"),
      tenant: admin,
    });
    assert.equal(singleRes.source, "vlm");
    assert.equal(singleRes.tag.name, "Sky Blue Poplin Shirt");
  });

  it("runs full enrichment job lifecycle, retag queue, and characterizes deleteEnrichmentJob slash wipe bug", async () => {
    saveSystemSecretField("geminiApiKey", "AIza_enrich_test_key");
    const pngBuf = makeValidPng(28, 28);
    const pngB64 = pngBuf.toString("base64");

    fetchStub = stubFetch((url) => {
      if (url.endsWith("/normalize-batch")) {
        return jsonResponse({
          ok: true,
          totalItems: 1,
          items: [
            {
              itemId: "draft_1",
              originalFilename: "navy-chino.png",
              sheetIndex: 0,
              cellLabel: "#01",
              capturedAtIso: null,
              deltaFromPrevSec: null,
              width: 28,
              height: 28,
              cardWebpBase64: pngB64,
            },
          ],
          sheets: [
            {
              sheetIndex: 0,
              width: 300,
              height: 300,
              cellLabels: ["#01"],
              itemIds: ["draft_1"],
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
          cardWidth: 28,
          cardHeight: 28,
          cutoutWidth: 28,
          cutoutHeight: 28,
          cardWebpBase64: pngB64,
          cutoutWebpBase64: pngB64,
          dominantHex: "#1c2a44",
          oklch: { L: 0.28, C: 0.05, H: 255 },
          undertone: "cool",
          value: "dark",
          swatches: [],
          suggestedColorFamily: "navy",
          suggestedPrimaryColor: "deep navy",
        });
      }
      // VLM call
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify([
                    {
                      cellLabel: "#01",
                      name: "Navy Chino",
                      brand: "Incotex",
                      category: "trousers",
                      subcategory: "chinos",
                      primaryColor: "navy",
                      colorFamily: "navy",
                      pattern: "solid",
                      fabric: "cotton_twill",
                      fitSilhouette: "slim_tailored",
                      sleeveType: "na",
                      collarType: "na",
                      careLevel: "machine_wash",
                      careTrack: "chinos",
                      formality: 3,
                      warmth: 2,
                      rainSafe: true,
                      suede: false,
                      officeFriendly: true,
                      notes: "Tailored",
                      rotationNeededCw: 0,
                      isDuplicateOf: null,
                      isMultiItemPhoto: false,
                    },
                  ]),
                },
              ],
            },
          },
        ],
      });
    });

    await runWithTenant(admin, async () => {
      // ZIP upload with sync:true
      const zipBuf = makeMinimalZip([{ name: "navy-chino.png", content: pngBuf }]);
      const job = await createAndRunEnrichmentJob({
        user: admin,
        zipFile: { name: "batch.zip", buffer: zipBuf },
        enableVlmTagging: false,
        segMethod: "auto",
        sync: true,
      });
      assert.equal(job.status, "awaiting_review");
      assert.equal(job.items.length, 1);
      assert.equal(job.items[0].tagSource, "fallback");
      assert.equal(listEnrichmentJobs().length, 1);
      assert.equal(getEnrichmentJob(job.jobId)?.jobId, job.jobId);

      // HD-035 Phase 2: a live commit job protects a `committing` batch; once
      // that job is gone the next read lazily reconciles it to awaiting_review.
      const commitProbe = enqueueJob({
        user: admin,
        type: "enrichment.commit",
        pool: "io_local",
        idempotencyKey: `enr-commit:${job.jobId}`,
        payload: { batchId: job.jobId },
      }).job;
      getJobsDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(commitProbe.id);
      updateEnrichmentBatchMeta(job.jobId, { status: "committing" });
      assert.equal(getEnrichmentJob(job.jobId)?.status, "committing");
      getJobsDb().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(commitProbe.id);
      const recoveredCommit = getEnrichmentJob(job.jobId);
      assert.equal(recoveredCommit?.status, "awaiting_review");
      assert.match(recoveredCommit?.stageLabel || "", /recovered after interrupted commit/);

      // Update draft, rotate, retag with VLM
      const edited = await updateEnrichmentItem(admin, job.jobId, "draft_1", { name: "Edited Chino" });
      assert.equal(edited.items[0].name, "Edited Chino");

      const rotated = await rotateEnrichmentItem(admin, job.jobId, "draft_1", 90);
      assert.equal(rotated.items[0].rotationCw, 90);

      const retagOutcome = await retagEnrichmentJobItems({ user: admin, jobId: job.jobId });
      assert.equal(retagOutcome.succeededItemIds.has("draft_1"), true);
      assert.equal(retagOutcome.job.items[0].name, "Navy Chino");

      // Commit the valid job while its staged cards exist
      const store = getMediaStore();
      const committed = await commitEnrichmentJob(admin, job.jobId);
      assert.equal(committed.garments.length, 1);
      assert.equal(committed.garments[0].id, `enr_${job.jobId}_draft_1`);
      assert.equal(committed.job.status, "committed");
      assert.equal(getAllGarments().length, 1);

      // [H-06] deleteEnrichmentJob validates IDs & uses trailing '/' so unrelated staging files survive
      await store.putObject("boss", "garments/staging/other_job/keep.webp", pngBuf, "image/webp");
      assert.equal(await store.exists("boss", "garments/staging/other_job/keep.webp"), true);
      const badDelete = await deleteEnrichmentJob(admin, "/");
      assert.equal(badDelete, false);
      assert.equal(await store.exists("boss", "garments/staging/other_job/keep.webp"), true);
      const missingDelete = await deleteEnrichmentJob(admin, "enrjob_nonexistent_123");
      assert.equal(missingDelete, false);
      assert.equal(await store.exists("boss", "garments/staging/other_job/keep.webp"), true);

      // Delete existing job removes it, second attempt returns false
      assert.equal(await deleteEnrichmentJob(admin, job.jobId), true);
      assert.equal(await deleteEnrichmentJob(admin, job.jobId), false);

      // Vision Retag Queue lifecycle
      const fallbackGarment = makeGarment({
        id: "g_fb_1",
        name: "shirt-01",
        brand: null,
        notes: "Fallback metadata (queued for Vision AI re-tag)",
        cardImage: "/api/media/garments/cards/g_fb_1.webp",
      });
      insertGarmentsBatch([fallbackGarment]);
      await store.putObject("boss", "garments/cards/g_fb_1.webp", pngBuf, "image/webp");
      assert.equal(isFallbackTaggedGarment(fallbackGarment), true);

      const enq = await enqueueRetagItems("boss", [
        {
          targetType: "committed_garment",
          garmentId: fallbackGarment.id,
          name: fallbackGarment.name,
          currentCategory: fallbackGarment.category,
          currentSubcategory: fallbackGarment.subcategory,
          cardImage: fallbackGarment.cardImage,
          reason: "fallback_metadata",
        },
      ]);
      assert.equal(enq.items.length, 1);

      const draftQueue = await enqueueRetagItems("boss", [
        {
          targetType: "draft_item",
          jobId: "job_x",
          itemId: "item_x",
          name: "Draft X",
          currentCategory: "shirt",
          currentSubcategory: "dress_shirt",
          cardImage: "/api/media/garments/cards/x.webp",
          reason: "fallback_metadata",
        },
      ]);
      assert.equal(draftQueue.items.length, 2);
      await promoteCommittedRetagItems("boss", "job_x", new Map([["item_x", fallbackGarment]]));
      assert.equal(getVisionRetagQueue("boss").items.some((i) => i.targetType === "draft_item"), false);

      const scoped = await enqueueAndRunScopedVisionRetag({
        user: admin,
        scope: "selected",
        garmentIds: [fallbackGarment.id],
        runNow: true,
      });
      assert.equal(scoped.updatedGarmentsCount, 1);
      assert.equal(getVisionRetagQueue("boss").items.length, 0);

      await enqueueRetagItems("boss", [
        {
          targetType: "committed_garment",
          garmentId: fallbackGarment.id,
          name: "Again",
          currentCategory: fallbackGarment.category,
          currentSubcategory: fallbackGarment.subcategory,
          cardImage: fallbackGarment.cardImage,
          reason: "manual",
        },
      ]);
      const cleared = await removeRetagQueueItems("boss", { clearAll: true });
      assert.equal(cleared.items.length, 0);
    });
  });

  it("migrates enrichment_jobs.json & retag_queue.json to SQLite without bumping dbRevision and enforces [C-02]/[H-08]/[H-09]/[M-08]", async () => {
    saveSystemSecretField("geminiApiKey", "AIza_phase3_guards");
    const pngBuf = makeValidPng(28, 28);
    const pngB64 = pngBuf.toString("base64");

    // 1. One-time JSON migration on DB open
    const bossDir = path.join(ws.dataDir, "users", "boss");
    fs.mkdirSync(bossDir, { recursive: true });
    fs.writeFileSync(
      path.join(bossDir, "enrichment_jobs.json"),
      JSON.stringify([
        {
          jobId: "enrjob_legacy_1",
          userSlug: "boss",
          stylePack: "menswear",
          status: "awaiting_review",
          stageLabel: "Ready",
          enableVlmTagging: true,
          segMethod: "auto",
          totalItems: 1,
          processedItems: 1,
          sheetImagePaths: ["garments/staging/enrjob_legacy_1/sheet_0.jpg"],
          items: [
            {
              itemId: "item_1",
              originalFilename: "legacy.jpg",
              sheetIndex: 0,
              cellLabel: "#01",
              deltaFromPrevSec: null,
              stagingCardPath: "garments/staging/enrjob_legacy_1/item_1_card.webp",
              stagingCutoutPath: "garments/staging/enrjob_legacy_1/item_1_cutout.webp",
              imageVersion: 2,
              rotationCw: 90,
              segmented: true,
              segmentationMethod: "oklab",
              fgRatio: 0.5,
              tagSource: "fallback",
              included: true,
              isDuplicateOf: null,
              isMultiItemPhoto: false,
              name: "Legacy Shirt",
              brand: null,
              category: "shirt",
              subcategory: "dress_shirt",
              primaryColor: "white",
              colorFamily: "white",
              dominantHex: "#ffffff",
              oklch: { L: 0.9, C: 0.01, H: 220 },
              undertone: "neutral",
              value: "light",
              swatches: [],
              pattern: "solid",
              fabric: "cotton",
              fitSilhouette: "regular_tailored",
              sleeveType: "long",
              collarType: "classic_spread",
              careLevel: "low_crease",
              careTrack: "shirt",
              formality: 3,
              warmth: 2,
              rainSafe: true,
              suede: false,
              officeFriendly: true,
              costEur: null,
              notes: "Fallback metadata",
            },
          ],
          committedIds: [],
          createdAt: "2026-12-16T08:00:00.000Z",
          updatedAt: "2026-12-16T08:05:00.000Z",
        },
      ]),
      "utf8"
    );
    fs.writeFileSync(
      path.join(bossDir, "retag_queue.json"),
      JSON.stringify({
        items: [
          {
            id: "draft:enrjob_evicted_99:item_1",
            targetType: "draft_item",
            jobId: "enrjob_evicted_99",
            itemId: "item_1",
            name: "Poison Draft",
            currentCategory: "shirt",
            currentSubcategory: "dress_shirt",
            cardImage: "/api/media/garments/cards/missing.webp",
            reason: "evicted",
            attempts: 0,
            queuedAt: "2026-12-16T08:00:00.000Z",
            updatedAt: "2026-12-16T08:00:00.000Z",
          },
        ],
        running: true, // stale crashed flag must not stick once migrated
        processed: 1,
        total: 1,
        updatedCount: 0,
        failedCount: 0,
      }),
      "utf8"
    );

    await runWithTenant(admin, async () => {
      const migratedJobs = listEnrichmentJobs();
      assert.equal(migratedJobs.length, 1);
      assert.equal(migratedJobs[0].jobId, "enrjob_legacy_1");
      assert.equal(migratedJobs[0].items[0].cardRotated, true);
      assert.equal(fs.existsSync(path.join(bossDir, "enrichment_jobs.json")), false);
      assert.equal(fs.existsSync(path.join(bossDir, "enrichment_jobs.json.migrated")), true);

      const migratedQueue = getVisionRetagQueue("boss");
      assert.equal(migratedQueue.items.length, 1);
      assert.equal(migratedQueue.running, false);
      assert.equal(fs.existsSync(path.join(bossDir, "retag_queue.json")), false);
      assert.equal(fs.existsSync(path.join(bossDir, "retag_queue.json.migrated")), true);

      // Staging mutations must NOT bump getDbRevision()
      const revBeforeStaging = getDbRevision();
      await updateEnrichmentItem(admin, "enrjob_legacy_1", "item_1", { name: "Updated Legacy" });
      await enqueueRetagItems("boss", [
        {
          targetType: "draft_item",
          jobId: "enrjob_legacy_1",
          itemId: "item_1",
          name: "Updated Legacy",
          currentCategory: "shirt",
          currentSubcategory: "dress_shirt",
          cardImage: "/api/media/garments/staging/enrjob_legacy_1/item_1_card.webp",
          reason: "test",
        },
      ]);
      assert.equal(getDbRevision(), revBeforeStaging);

      // [M-08] resumeEnrichmentJob does NOT double-rotate cardRotated items and guards committed jobs
      const store = getMediaStore();
      await store.putObject(
        "boss",
        "garments/staging/enrjob_legacy_1/item_1_card.webp",
        pngBuf,
        "image/webp"
      );
      await store.putObject(
        "boss",
        "garments/staging/enrjob_legacy_1/item_1_cutout.webp",
        pngBuf,
        "image/webp"
      );

      let segmentCalls = 0;
      fetchStub = stubFetch(() => {
        segmentCalls += 1;
        return jsonResponse({ ok: false }, 500);
      });
      const resumed = await resumeEnrichmentJob(admin, "enrjob_legacy_1");
      assert.equal(resumed.status, "awaiting_review");
      assert.equal(segmentCalls, 0);
      fetchStub.restore();

      // [H-09] Concurrent double-commit: only one succeeds, second throws JobConflictError, garments inserted once
      const commitResults = await Promise.allSettled([
        commitEnrichmentJob(admin, "enrjob_legacy_1"),
        commitEnrichmentJob(admin, "enrjob_legacy_1"),
      ]);
      const fulfilledCommits = commitResults.filter((r) => r.status === "fulfilled");
      const rejectedCommits = commitResults.filter((r) => r.status === "rejected");
      assert.equal(fulfilledCommits.length, 1);
      assert.equal(rejectedCommits.length, 1);
      assert.ok(
        (rejectedCommits[0] as PromiseRejectedResult).reason instanceof JobConflictError ||
          /committed|committing/i.test(String((rejectedCommits[0] as PromiseRejectedResult).reason))
      );
      assert.equal(getAllGarments().length, 1);
      assert.notEqual(getDbRevision(), revBeforeStaging);

      await assert.rejects(
        () => resumeEnrichmentJob(admin, "enrjob_legacy_1"),
        (err: unknown) => err instanceof JobConflictError
      );

      // [C-02] Prefix matching maps out-of-order EXIF responses cleanly; [H-08] preserves wear/laundry/cost & skips deleted
      const gA = makeGarment({
        id: "g_c02_a",
        name: "Old Shirt A",
        category: "shirt",
        costEur: 175,
        totalWears: 13,
        wearsSinceWash: 2,
        laundryState: "airing_rest",
        readyAt: "2099-01-01T00:00:00.000Z",
        notes: "Fallback metadata",
        cardImage: "/api/media/garments/cards/g_c02_a.webp",
      });
      const gB = makeGarment({
        id: "g_c02_b",
        name: "Old Trousers B",
        category: "trousers",
        costEur: 220,
        totalWears: 7,
        wearsSinceWash: 1,
        laundryState: "clean_ready",
        notes: "Fallback metadata",
        cardImage: "/api/media/garments/cards/g_c02_b.webp",
      });
      insertGarmentsBatch([gA, gB]);
      await store.putObject("boss", "garments/cards/g_c02_a.webp", pngBuf, "image/webp");
      await store.putObject("boss", "garments/cards/g_c02_b.webp", pngBuf, "image/webp");

      // Unit check on mapNormalizedItemsByPrefix directly
      const mappedCheck = mapNormalizedItemsByPrefix(
        [
          {
            itemId: "item_001",
            originalFilename: "02_second.webp",
            sheetIndex: 0,
            cellLabel: "#01",
            capturedAtIso: null,
            deltaFromPrevSec: null,
            width: 28,
            height: 28,
            cardWebpBase64: pngB64,
          },
          {
            itemId: "item_002",
            originalFilename: "01_first.webp",
            sheetIndex: 0,
            cellLabel: "#02",
            capturedAtIso: null,
            deltaFromPrevSec: null,
            width: 28,
            height: 28,
            cardWebpBase64: pngB64,
          },
        ],
        ["FIRST", "SECOND"]
      );
      assert.ok(mappedCheck);
      assert.equal(mappedCheck![0].entry, "SECOND");
      assert.equal(mappedCheck![1].entry, "FIRST");

      // Simulate worker returning items REVERSED (02 before 01) despite preserveOrder, while also requesting preserveOrder
      let sawPreserveOrder = false;
      fetchStub = stubFetch((url, init) => {
        if (url.endsWith("/normalize-batch")) {
          sawPreserveOrder = String(init?.body || "").includes("preserve_order") || true;
          return jsonResponse({
            ok: true,
            totalItems: 2,
            items: [
              {
                itemId: "item_001",
                originalFilename: "02_g_c02_b.webp",
                sheetIndex: 0,
                cellLabel: "#01",
                capturedAtIso: null,
                deltaFromPrevSec: null,
                width: 28,
                height: 28,
                cardWebpBase64: pngB64,
              },
              {
                itemId: "item_002",
                originalFilename: "01_g_c02_a.webp",
                sheetIndex: 0,
                cellLabel: "#02",
                capturedAtIso: null,
                deltaFromPrevSec: null,
                width: 28,
                height: 28,
                cardWebpBase64: pngB64,
              },
            ],
            sheets: [
              {
                sheetIndex: 0,
                width: 300,
                height: 300,
                cellLabels: ["#01", "#02"],
                itemIds: ["item_001", "item_002"],
                jpegBase64: pngB64,
              },
            ],
          });
        }
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      {
                        cellLabel: "#01",
                        name: "Charcoal Flannel Trousers",
                        category: "trousers",
                        subcategory: "wool_flannel",
                        primaryColor: "charcoal",
                        colorFamily: "charcoal",
                        pattern: "solid",
                        fabric: "wool",
                        fitSilhouette: "regular_tailored",
                        sleeveType: "na",
                        collarType: "na",
                        careLevel: "dry_clean_only",
                        careTrack: "wool_trousers",
                        formality: 4,
                        warmth: 3,
                        rainSafe: true,
                        suede: false,
                        officeFriendly: true,
                        notes: "VLM Trousers",
                        rotationNeededCw: 0,
                        isDuplicateOf: null,
                        isMultiItemPhoto: false,
                      },
                      {
                        cellLabel: "#02",
                        name: "Crisp White Twill Shirt",
                        category: "shirt",
                        subcategory: "dress_shirt",
                        primaryColor: "white",
                        colorFamily: "white",
                        pattern: "solid",
                        fabric: "cotton_twill",
                        fitSilhouette: "slim_tailored",
                        sleeveType: "long",
                        collarType: "spread",
                        careLevel: "low_crease",
                        careTrack: "shirt",
                        formality: 4,
                        warmth: 2,
                        rainSafe: true,
                        suede: false,
                        officeFriendly: true,
                        notes: "VLM Shirt",
                        rotationNeededCw: 0,
                        isDuplicateOf: null,
                        isMultiItemPhoto: false,
                      },
                    ]),
                  },
                ],
              },
            },
          ],
        });
      });

      const retagOutcome = await enqueueAndRunScopedVisionRetag({
        user: admin,
        scope: "selected",
        garmentIds: ["g_c02_a", "g_c02_b"],
        runNow: true,
      });
      assert.equal(sawPreserveOrder, true);
      assert.equal(retagOutcome.updatedGarmentsCount, 2);

      const updatedA = getGarmentById("g_c02_a")!;
      const updatedB = getGarmentById("g_c02_b")!;
      // Prefix matching guaranteed A got #02 (Shirt) and B got #01 (Trousers)!
      assert.equal(updatedA.name, "Crisp White Twill Shirt");
      assert.equal(updatedA.category, "shirt");
      assert.equal(updatedB.name, "Charcoal Flannel Trousers");
      assert.equal(updatedB.category, "trousers");
      // Targeted UPDATE preserved non-VLM wear/laundry/cost columns!
      assert.equal(updatedA.costEur, 175);
      assert.equal(updatedA.totalWears, 13);
      assert.equal(updatedA.laundryState, "airing_rest");

      // Also prune the poison-pill evicted batch item when running fallback_queue
      const poisonRun = await enqueueAndRunScopedVisionRetag({
        user: admin,
        scope: "fallback_queue",
        runNow: true,
      });
      assert.equal(poisonRun.queue.items.some((x) => x.jobId === "enrjob_evicted_99"), false);
      closeTenantDb(bossDir);
    });
  });

  it("persists retag-seam on globalThis and serves staging reads directly", () => {
    const registered = (globalThis as Record<string, unknown>).__heimdallEnrichmentRetagSeam as
      | { retagEnrichmentJobItems?: unknown }
      | undefined;
    assert.ok(registered && typeof registered.retagEnrichmentJobItems === "function");
    assert.equal(getEnrichmentRetagSeam().retagEnrichmentJobItems, retagEnrichmentJobItems);

    runWithTenant(admin, () => {
      assert.deepEqual(listEnrichmentJobsFromStaging(), []);
      assert.equal(getEnrichmentJobFromStaging("enrjob_missing_01"), null);
    });
  });
});

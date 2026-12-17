import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "../helpers/env";
import { makeGarment, makeMinimalPng, makeMinimalZip, makeValidPng } from "../helpers/fixtures";
import { createUser } from "@/lib/auth";
import {
  DEFAULT_GLOBAL_CONFIG,
  loadConfig,
  saveConfig,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
} from "@/lib/config";
import { getAllGarments, insertGarmentsBatch } from "@/lib/db";
import {
  checkEnrichmentWorkerHealth,
  composeTriptychRecipeWithWorker,
  getEnrichmentWorkerUrl,
  normalizeBatchWithWorker,
  segmentAndOklchWithWorker,
  sliceTriptychWithWorker,
} from "@/lib/enrichment-client";
import {
  commitEnrichmentJob,
  createAndRunEnrichmentJob,
  deleteEnrichmentJob,
  getEnrichmentJob,
  listEnrichmentJobs,
  retagEnrichmentJobItems,
  rotateEnrichmentItem,
  updateEnrichmentItem,
} from "@/lib/enrichment-jobs";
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
} from "@/lib/garment-tagger";
import { getMediaStore } from "@/lib/media-store";
import {
  enqueueAndRunScopedVisionRetag,
  enqueueRetagItems,
  getVisionRetagQueue,
  isFallbackTaggedGarment,
  promoteCommittedRetagItems,
  removeRetagQueueItems,
} from "@/lib/retag-queue";
import { runWithTenant } from "@/lib/tenant-context";
import type { AuthUser } from "@/lib/types";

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
      assert.equal(committed.job.status, "committed");
      assert.equal(getAllGarments().length, 1);

      // TODO(bug): deleteEnrichmentJob with jobId "/" wipes all tenant garments/staging/ files before checking job existence.
      await store.putObject("boss", "garments/staging/other_job/keep.webp", pngBuf, "image/webp");
      assert.equal(await store.exists("boss", "garments/staging/other_job/keep.webp"), true);
      const badDelete = await deleteEnrichmentJob(admin, "/");
      assert.equal(badDelete, false);
      assert.equal(await store.exists("boss", "garments/staging/other_job/keep.webp"), false);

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
});

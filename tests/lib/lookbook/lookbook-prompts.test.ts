import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createUser } from "@/lib/core/auth";
import { sanitizeAntigravityText, buildSlotFallbackPrompt } from "@/lib/antigravity/security";
import { buildBakeQueueItem } from "@/lib/lookbook/bake-queue";
import { DEFAULT_ANTIGRAVITY_SECURITY, loadConfig, saveConfig, saveSystemSecretField } from "@/lib/core/config";
import { insertGarmentsBatch } from "@/lib/db";
import { generateLiveLookbookIfEnabled } from "@/lib/lookbook/generator";
import {
  BACKDROP_POOLS,
  buildSingleLookbookPrompt,
  buildTriptychLookbookPrompt,
  resolveLighting,
  selectBackdrop,
} from "@/lib/lookbook/prompts";
import { getMediaStore } from "@/lib/core/media-store";
import { runWithTenant } from "@/lib/core/tenant-context";
import { STYLE_LANE_IDS } from "@/shared/taste-lanes";
import type { AuthUser, OutfitSlots } from "@/types";
import { createTestWorkspace, jsonResponse, stubFetch, type TestWorkspace } from "@/../tests/helpers/env";
import { makeGarment, makeValidPng, makeWeather } from "@/../tests/helpers/fixtures";

describe("lookbook-prompts", () => {
  let ws: TestWorkspace;
  let admin: AuthUser;
  let fetchStub: ReturnType<typeof stubFetch> | null = null;

  beforeEach(() => {
    ws = createTestWorkspace();
    admin = createUser({
      slug: "boss",
      displayName: "Boss",
      password: "Password!2026",
      role: "admin",
      dailyRenderQuota: 10,
    });
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    await ws.cleanup();
  });

  it("enforces single-render prompt parity, garment notes, maxLength budgeting, and injection-guard safety", async () => {
    await runWithTenant(admin, async () => {
      const cfg = loadConfig();
      saveSystemSecretField("geminiApiKey", "AIza_prompt_parity_key");
      saveConfig({
        features: { ...cfg.features, liveLookbookGeneration: true },
        integrations: {
          ...cfg.integrations,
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

      const blazer = makeGarment({
        id: "g_blazer",
        name: "Muted Plum Micro-Houndstooth Blazer",
        category: "blazer_suit",
        primaryColor: "muted purplish plum",
        notes: "Textured two-button tailored jacket with white-rimmed buttons and floral grey lining.\n\u202E",
        warmth: 3,
      });
      const shirt = makeGarment({
        id: "g_shirt",
        name: "Royal Oxford Shirt",
        category: "shirt",
        primaryColor: "white",
        notes: "Luminous diamond-basketweave cotton with classic spread collar and pearl buttons.",
        warmth: 1,
      });
      const trousers = makeGarment({
        id: "g_tr",
        name: "Navy Tailored Trousers",
        category: "trousers",
        primaryColor: "classic navy",
        notes: "Clean flat-front tailored wool trousers with crisp center crease and regular hem.",
        warmth: 3,
      });
      const shoes = makeGarment({
        id: "g_sh",
        name: "Black Chelsea Boots",
        category: "footwear",
        primaryColor: "black",
        notes: "Smooth polished black calfskin ankle boots with dark elastic side gussets.",
        warmth: 3,
        rainSafe: true,
        suede: false,
      });
      insertGarmentsBatch([blazer, shirt, trousers, shoes]);

      const store = getMediaStore();
      const png = makeValidPng(32, 32);
      for (const id of ["g_blazer", "g_shirt", "g_tr", "g_sh"]) {
        await store.putObject("boss", `garments/cards/${id}.webp`, png, "image/png");
      }

      const slots: OutfitSlots = {
        blazer,
        baseTop: shirt,
        trousers,
        footwear: shoes,
      };

      const sentPrompts: string[] = [];
      fetchStub = stubFetch((_url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        const parts = body?.contents?.[0]?.parts || [];
        const textPart = parts.find((p: { text?: string }) => typeof p.text === "string");
        if (textPart?.text) sentPrompts.push(textPart.text);
        return jsonResponse({
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: "image/png", data: png.toString("base64") } }] } },
          ],
        });
      });

      const liveRes = await generateLiveLookbookIfEnabled(slots, "tr_parity", {
        dayMode: "sharp_tailoring",
      });
      assert.equal(liveRes.ok, true);
      assert.equal(sentPrompts.length, 1);

      const queueItem = await buildBakeQueueItem(slots, "sharp_tailoring");
      assert.equal(
        queueItem.prompt,
        sentPrompts[0],
        "Live single render and bake queue item must produce identical prompts"
      );

      assert.ok(queueItem.prompt.includes("white-rimmed buttons"));
      assert.equal(/[\r\n\u202E]/.test(queueItem.prompt), false);
      assert.ok(queueItem.prompt.length <= 3000);

      // Zero false-positive matches against DEFAULT_ANTIGRAVITY_SECURITY
      const secCheck = sanitizeAntigravityText(queueItem.prompt, {
        kind: "prompt",
        security: DEFAULT_ANTIGRAVITY_SECURITY,
      });
      assert.equal(secCheck.matchedPatterns.length, 0);
      assert.equal(secCheck.truncated, false);
      assert.equal(secCheck.modified, false);

      // Tight maxLength budget (900) trims secondary notes first while keeping all garment names & framing
      const tight = buildSingleLookbookPrompt({
        slots,
        profile: loadConfig().userProfile,
        dayMode: "sharp_tailoring",
        signatureHash: "sig_tight_900",
        maxLength: 900,
      });
      assert.ok(tight.prompt.length <= 900, `Expected <= 900 chars, got ${tight.prompt.length}`);
      assert.ok(tight.prompt.includes("Muted Plum Micro-Houndstooth Blazer"));
      assert.ok(tight.prompt.includes("Royal Oxford Shirt"));
      assert.ok(tight.prompt.includes("Navy Tailored Trousers"));
      assert.ok(tight.prompt.includes("Black Chelsea Boots"));
      assert.ok(tight.prompt.includes("zero text overlays, zero watermarks"));

      // Note cap of 140 chars
      const longNoteGarment = makeGarment({
        id: "g_long_note",
        name: "Long Note Shirt",
        notes: "word ".repeat(60),
      });
      const capped = buildSingleLookbookPrompt({
        slots: { baseTop: longNoteGarment, trousers, footwear: shoes },
        profile: loadConfig().userProfile,
        dayMode: "office_smart",
        signatureHash: "sig_cap_140",
      });
      assert.ok(capped.prompt.length < 1600);
      assert.ok(!capped.prompt.includes("word ".repeat(40)));

      // Slot-only fallback keeps updated framing and strips names/notes
      const fallback = buildSlotFallbackPrompt(
        [blazer, shirt, trousers, shoes],
        loadConfig().userProfile,
        DEFAULT_ANTIGRAVITY_SECURITY
      );
      assert.ok(fallback.includes("head-to-shoe framing"));
      assert.equal(fallback.includes("white-rimmed buttons"), false);
      assert.equal(fallback.includes("Muted Plum"), false);
    });
  });

  it("rotates low-complexity backdrops deterministically without city hardcoding and respects lighting & suede rules", () => {
    const profile = {
      ...loadConfig("boss").userProfile,
      backdropSetting: "Kyoto wooden machiya street",
    };

    // No hardcoded city names in any scene pool
    for (const lane of STYLE_LANE_IDS) {
      assert.equal(BACKDROP_POOLS[lane].length >= 4, true);
      for (const spec of BACKDROP_POOLS[lane]) {
        assert.equal(/dublin|london|paris|tokyo/i.test(spec.scene), false);
      }
    }

    const coat = makeGarment({
      id: "c_coat",
      name: "Rainproof Trench",
      category: "outerwear",
      warmth: 4,
      rainSafe: true,
      suede: false,
    });
    const shirt = makeGarment({ id: "c_sh", name: "White Poplin", category: "shirt", warmth: 1 });
    const tee = makeGarment({
      id: "c_tee",
      name: "Summer Linen Tee",
      category: "polo_tee",
      sleeveType: "short",
      warmth: 1,
    });
    const trousers = makeGarment({ id: "c_tr", name: "Wool Trousers", category: "trousers", warmth: 3 });
    const boots = makeGarment({
      id: "c_boots",
      name: "Leather Boots",
      category: "footwear",
      rainSafe: true,
      suede: false,
    });
    const suedeLoafers = makeGarment({
      id: "c_suede",
      name: "Suede Loafers",
      category: "footwear",
      rainSafe: false,
      suede: true,
    });

    const rainyToday = makeWeather({ tempC: 8, rain: true });

    // Deterministic selection & zero_iron_rush -> office_smart pool
    const pick1 = selectBackdrop({
      dayMode: "zero_iron_rush",
      slots: { baseTop: shirt, trousers, footwear: boots },
      profile,
      seed: "hash_alpha_1",
    });
    const pick2 = selectBackdrop({
      dayMode: "zero_iron_rush",
      slots: { baseTop: shirt, trousers, footwear: boots },
      profile,
      seed: "hash_alpha_1",
    });
    assert.deepEqual(pick1, pick2);
    assert.ok(BACKDROP_POOLS.office_smart.some((b) => b.id === pick1.id));
    assert.ok(pick1.settingPhrase.startsWith("Kyoto wooden machiya street, "));

    // Weather/lighting & suede safety
    assert.match(
      resolveLighting({
        dayMode: "office_smart",
        slotSets: [[coat, shirt, trousers, boots]],
        cachedToday: rainyToday,
      }),
      /lightly damp stone pavement/
    );
    assert.equal(
      resolveLighting({
        dayMode: "office_smart",
        slotSets: [[coat, shirt, trousers, suedeLoafers]],
        cachedToday: rainyToday,
      }).includes("damp"),
      false,
      "Suede footwear must never be placed on damp pavement"
    );
    assert.equal(
      resolveLighting({
        dayMode: "casual_weekend",
        slotSets: [[tee, trousers, boots]],
        cachedToday: rainyToday,
      }).includes("damp"),
      false,
      "Warm-weather short-sleeve outfit must not use damp rainy pavement"
    );

    const eveningLight = resolveLighting({
      dayMode: "evening_drinks",
      slotSets: [[coat, shirt, trousers, boots]],
      cachedToday: rainyToday,
    });
    assert.match(eveningLight, /neutral, true-to-life illumination on the clothing/);
    assert.match(eveningLight, /soft warm background window glow/);

    // Triptych produces 3 distinct backdrops, even when pool wraps around, and obeys suede check across all panels
    const panelSlotsSafe: OutfitSlots = { outerwear: coat, baseTop: shirt, trousers, footwear: boots };
    const panelSlotsSuede: OutfitSlots = { outerwear: coat, baseTop: shirt, trousers, footwear: suedeLoafers };

    const trip1 = buildTriptychLookbookPrompt({
      panels: [
        { position: "left", dayMode: "office_smart", signatureHash: "h1", slots: panelSlotsSafe },
        { position: "center", dayMode: "office_smart", signatureHash: "h2", slots: panelSlotsSafe },
        { position: "right", dayMode: "office_smart", signatureHash: "h3", slots: panelSlotsSuede },
      ],
      profile,
      lightingTheme: "daylight_tailoring",
      hasProfileRef: true,
      cachedToday: rainyToday,
    });
    const ids1 = trip1.backdrops.map((b) => b.id);
    assert.equal(new Set(ids1).size, 3, "All 3 panels in a triptych must have distinct backdrops");
    assert.equal(trip1.lightingPhrase.includes("damp"), false, "One suede panel blocks damp pavement");

    // Second triptych excluding first triptych's 3 office_smart backdrops wraps cleanly while keeping all 3 panels distinct
    const trip2 = buildTriptychLookbookPrompt({
      panels: [
        { position: "left", dayMode: "office_smart", signatureHash: "h4", slots: panelSlotsSafe },
        { position: "center", dayMode: "office_smart", signatureHash: "h5", slots: panelSlotsSafe },
        { position: "right", dayMode: "office_smart", signatureHash: "h6", slots: panelSlotsSafe },
      ],
      profile,
      lightingTheme: "daylight_tailoring",
      hasProfileRef: true,
      excludeBackdropIds: ids1,
      cachedToday: rainyToday,
    });
    const ids2 = trip2.backdrops.map((b) => b.id);
    assert.equal(new Set(ids2).size, 3, "Wrapped triptych must still pick 3 distinct panel backdrops");
    assert.equal(ids1.includes(ids2[0]), false, "First panel of second triptych picks unused 4th scene");
    assert.match(trip2.lightingPhrase, /lightly damp stone pavement/);

    const tripSec = sanitizeAntigravityText(trip2.prompt, {
      kind: "prompt",
      security: { ...DEFAULT_ANTIGRAVITY_SECURITY, maxPromptLength: 3000 },
    });
    assert.equal(tripSec.matchedPatterns.length, 0);

    // rotationSalt keeps omitted prompt byte-identical and picks a distinct backdrop when supplied
    const baselineA = buildSingleLookbookPrompt({
      slots: panelSlotsSafe,
      profile,
      dayMode: "office_smart",
      signatureHash: "regen_sig_01",
    });
    const baselineB = buildSingleLookbookPrompt({
      slots: panelSlotsSafe,
      profile,
      dayMode: "office_smart",
      signatureHash: "regen_sig_01",
    });
    assert.equal(baselineA.prompt, baselineB.prompt);
    assert.equal(baselineA.backdrop.id, baselineB.backdrop.id);

    const rotated = buildSingleLookbookPrompt({
      slots: panelSlotsSafe,
      profile,
      dayMode: "office_smart",
      signatureHash: "regen_sig_01",
      rotationSalt: "salt_9a8b",
      excludeBackdropIds: [baselineA.backdrop.id],
    });
    assert.notEqual(rotated.backdrop.id, baselineA.backdrop.id);
    assert.ok(BACKDROP_POOLS.office_smart.some((b) => b.id === rotated.backdrop.id));
  });
});

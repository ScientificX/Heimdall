import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTestWorkspace,
  extractSessionCookie,
  jsonResponse,
  makeJsonRequest,
  makeRequest,
  stubFetch,
  type TestWorkspace,
} from "@/../tests/helpers/env";
import { makeGarment, makeMenswearWardrobe } from "@/../tests/helpers/fixtures";
import { GET as stateGET } from "@/app/api/state/route";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { createUser } from "@/lib/core/auth";
import { getUserDataDir, loadConfig, saveConfig } from "@/lib/core/config";
import {
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getPairwiseAffinityMap,
  insertGarmentsBatch,
  saveLookbookEntry,
} from "@/lib/db";
import { generateRankedOutfits } from "@/lib/styling/engine";
import { runWithTenant } from "@/lib/core/tenant-context";
import {
  getGlobalMap,
  TODAY_SOLVE_CACHE_KEY,
  WEEK_PLAN_CACHE_KEY,
  type TodaySolve,
} from "@/lib/styling/solve-cache";
import { getTenantDbPool } from "@/lib/db/context";
import {
  hydrateTodayViewPayload,
  type CompactBoardViewPayload,
  type TodayViewPayload,
} from "@/shared/workspace-read-model";
import type { AuthUser, Garment } from "@/types";

describe("HD-041 /api/state staged views", () => {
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
    });
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "member",
    });
    const wardrobe = makeMenswearWardrobe();
    const extraShirts = ["a", "b", "c", "d"].map((suffix) =>
      makeGarment({
        id: `view_extra_shirt_${suffix}`,
        name: `View Extra Shirt ${suffix}`,
        category: "shirt",
        colorFamily: "light_blue",
      })
    );
    for (const u of [boss, alice]) {
      runWithTenant(u, () => {
        insertGarmentsBatch([...wardrobe, ...extraShirts]);
      });
    }

    bossCookie = extractSessionCookie(
      await loginPOST(
        makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" })
      )
    )!;
    aliceCookie = extractSessionCookie(
      await loginPOST(
        makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" })
      )
    )!;

    fetchStub = stubFetch((url) => {
      if (url.includes("open-meteo.com")) {
        return jsonResponse({ error: "offline" }, 503);
      }
      return jsonResponse({ ok: true });
    });
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    await ws.cleanup();
  });

  it("boot has no solve data; today slices to five; board reuses the same cached 75 solve", async () => {
    // Auth boundary on the new view surface.
    assert.equal((await stateGET(makeRequest("/api/state?view=today"))).status, 401);

    const bootRes = await stateGET(
      makeRequest("/api/state?view=boot", { cookie: aliceCookie })
    );
    assert.equal(bootRes.status, 200);
    assert.ok(bootRes.headers.get("x-heimdall-trace-id"));
    const boot = await bootRes.json();
    assert.equal(boot.currentUser.slug, "alice");
    assert.equal(boot.config.integrations.imageGen.baseUrl, "");
    assert.equal(boot.config.logging.opensearch.url, "");
    assert.equal(typeof boot.hasGeminiKey, "boolean");
    for (const forbidden of [
      "todayWeather",
      "todayOutfits",
      "garments",
      "lookbooks",
      "weekPlan",
      "forecasts",
      "bakeQueue",
      "archivedCombinations",
      "formalityAudit",
      "calibrationOverview",
      "antigravityJobs",
      "retagQueue",
    ]) {
      assert.equal(forbidden in boot, false, `boot must not include ${forbidden}`);
    }
    // boot performs no solve work.
    assert.equal(getGlobalMap<TodaySolve>(TODAY_SOLVE_CACHE_KEY).size, 0);
    assert.equal(getGlobalMap<unknown>(WEEK_PLAN_CACHE_KEY).size, 0);

    const todayRes = await stateGET(
      makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(todayRes.status, 200);
    const today = await todayRes.json();
    assert.match(today.snapshotKey, /^[a-f0-9]{24}$/);
    assert.equal(today.todayOutfits.length, 5);
    assert.ok(today.todayOutfitsTotal >= 5);
    assert.equal(today.todayOutfits.length, Math.min(5, today.todayOutfitsTotal));
    assert.equal(typeof today.lookbooksCount, "number");
    assert.ok(today.todayWeather.effectiveTempC !== undefined);
    assert.equal(typeof today.closetSummary.garmentsCount, "number");
    for (const forbidden of [
      "weekPlan",
      "garments",
      "lookbooks",
      "forecasts",
      "bakeQueue",
      "archivedCombinations",
      "formalityAudit",
      "calibrationOverview",
      "antigravityJobs",
      "retagQueue",
    ]) {
      assert.equal(forbidden in today, false, `today must not include ${forbidden}`);
    }

    const todayCache = getGlobalMap<TodaySolve>(TODAY_SOLVE_CACHE_KEY);
    assert.equal(todayCache.size, 1);
    const cachedSolve = todayCache.values().next().value as TodaySolve;
    assert.equal(cachedSolve.outfits.length, today.todayOutfitsTotal);
    assert.ok(cachedSolve.outfits.length > 5);

    const boardRes = await stateGET(
      makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(boardRes.status, 200);
    const board = await boardRes.json();
    assert.equal(board.snapshotKey, today.snapshotKey);
    assert.equal(board.todayOutfits.length, today.todayOutfitsTotal);
    assert.deepEqual(
      board.todayOutfits.slice(0, 5).map((o: { signatureHash: string }) => o.signatureHash),
      today.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash)
    );
    // Same cache entry, same object: no second solve was performed.
    assert.equal(todayCache.size, 1);
    assert.equal(todayCache.values().next().value, cachedSolve);
    assert.equal(board.todayOutfitsTotal, board.todayOutfits.length);
  });

  it("week solves only the five-day plan and leaves the Today cache untouched", async () => {
    const weekRes = await stateGET(
      makeRequest("/api/state?view=week&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(weekRes.status, 200);
    const week = await weekRes.json();
    assert.equal(week.weekPlan.length, 5);
    assert.equal(week.forecasts.length, 5);
    assert.match(week.snapshotKey, /^[a-f0-9]{24}$/);
    assert.equal("todayOutfits" in week, false);
    assert.equal("todayWeather" in week, false);
    assert.equal("garments" in week, false);
    assert.equal(getGlobalMap<TodaySolve>(TODAY_SOLVE_CACHE_KEY).size, 0);
    const weekCache = getGlobalMap<unknown[]>(WEEK_PLAN_CACHE_KEY);
    assert.equal(weekCache.size, 1);
    const repeat = await (
      await stateGET(makeRequest("/api/state?view=week", { cookie: aliceCookie }))
    ).json();
    assert.equal(weekCache.size, 1);
    assert.deepEqual(
      repeat.weekPlan.map((d: { day: { date: string } }) => d.day.date),
      week.weekPlan.map((d: { day: { date: string } }) => d.day.date)
    );
  });

  it("rendered-first orders the cached Today board without changing its selected membership", async () => {
    saveConfig(
      {
        features: {
          ...loadConfig(alice.slug).features,
          liveLookbookGeneration: true,
        },
      },
      alice.slug
    );

    const before = await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.ok(before.todayOutfits.length > 5);
    assert.equal(
      before.todayOutfits.every((o: { lookbookImage: string | null }) => o.lookbookImage === null),
      true
    );

    const targets = before.todayOutfits.slice(-3);
    runWithTenant(alice, () => {
      for (const target of targets) {
        saveLookbookEntry({
          id: `live_${target.signatureHash}`,
          signatureHash: target.signatureHash,
          semanticKey: target.semanticKey,
          filePath: `/api/media/lookbooks/live_${target.signatureHash}.webp`,
          title: `Rendered ${target.signatureHash}`,
          garmentIds: target.garmentIds,
          createdAt: "2026-12-20T10:00:00.000Z",
        });
      }
    });

    const boardRes = await stateGET(
      makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(boardRes.status, 200);
    const board = await boardRes.json();
    const rendered = board.todayOutfits.filter(
      (o: { lookbookImage: string | null }) => Boolean(o.lookbookImage)
    );
    const unrendered = board.todayOutfits.filter(
      (o: { lookbookImage: string | null }) => !o.lookbookImage
    );
    assert.equal(rendered.length, targets.length);
    assert.ok(unrendered.length > 0, "fixture must contain both rendered and unrendered looks");
    assert.deepEqual(
      board.todayOutfits.slice(0, rendered.length).map((o: { signatureHash: string }) => o.signatureHash),
      rendered.map((o: { signatureHash: string }) => o.signatureHash)
    );
    assert.equal(
      board.todayOutfits.slice(rendered.length).every(
        (o: { lookbookImage: string | null }) => o.lookbookImage === null
      ),
      true
    );

    // The raw generator still returns its score order; the Today projection
    // changes order only and keeps the exact post-render selected membership.
    runWithTenant(alice, () => {
      const raw = generateRankedOutfits(
        getAllGarments(),
        "office_smart",
        board.todayWeather,
        getPairwiseAffinityMap(),
        getAllLookbooks(),
        {
          limit: 75,
          lockedIds: [],
          archivedFilter: getArchivedCombinationFilter(),
          allowPinFallback: false,
        }
      );
      assert.deepEqual(
        raw.map((o) => o.signatureHash).sort(),
        board.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash).sort()
      );
      const firstRawUnrendered = raw.findIndex((o) => !o.lookbookImage);
      assert.ok(
        raw.slice(firstRawUnrendered).some((o) => Boolean(o.lookbookImage)),
        "raw score order must contain a rendered look after an unrendered one"
      );
    });

    const today = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.deepEqual(
      today.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash),
      board.todayOutfits.slice(0, 5).map((o: { signatureHash: string }) => o.signatureHash)
    );

    const full = await (
      await stateGET(
        makeRequest("/api/state?includeWeek=0&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    const slim = await (
      await stateGET(
        makeRequest("/api/state?slim=1&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    for (const view of [full, slim]) {
      assert.deepEqual(
        view.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash),
        board.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash)
      );
    }

    // A cache hit must keep the exact same canonical order.
    const boardAgain = await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.deepEqual(
      boardAgain.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash),
      board.todayOutfits.map((o: { signatureHash: string }) => o.signatureHash)
    );

    saveConfig(
      {
        features: {
          ...loadConfig(alice.slug).features,
          liveLookbookGeneration: false,
        },
      },
      alice.slug
    );
    const legacyBoard = await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    const legacyRendered = legacyBoard.todayOutfits.filter(
      (o: { lookbookImage: string | null }) => Boolean(o.lookbookImage)
    ).length;
    assert.ok(legacyRendered > 0);
    assert.equal(
      legacyBoard.todayOutfits.slice(legacyRendered).every(
        (o: { lookbookImage: string | null }) => o.lookbookImage === null
      ),
      true
    );
  });

  it("keeps full and legacy slim compatibility paths working", async () => {
    const fullRes = await stateGET(
      makeRequest("/api/state?includeWeek=1", { cookie: aliceCookie })
    );
    assert.equal(fullRes.status, 200);
    const full = await fullRes.json();
    assert.equal(full.weekPlan.length, 5);
    assert.ok(Array.isArray(full.garments));
    assert.ok(full.garments.length > 0);
    assert.match(full.snapshotKey, /^[a-f0-9]{24}$/);
    assert.match(full.weekSnapshotKey, /^[a-f0-9]{24}$/);
    assert.equal(full.todayOutfits.length, full.todayOutfitsTotal);
    assert.ok(full.closetSummary);

    const noWeek = await (
      await stateGET(makeRequest("/api/state?view=full&includeWeek=0", { cookie: aliceCookie }))
    ).json();
    assert.equal(noWeek.weekPlan.length, 0);
    assert.equal("weekSnapshotKey" in noWeek && noWeek.weekSnapshotKey !== undefined, false);

    const slim = await (
      await stateGET(
        makeRequest("/api/state?slim=1&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.equal(slim.todayOutfits.length, full.todayOutfits.length);
    assert.equal(typeof slim.lookbooksCount, "number");
  });

  it("rejects unknown views and rotates snapshot identity with mode/lock/weather inputs", async () => {
    assert.equal(
      (await stateGET(makeRequest("/api/state?view=nope", { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await stateGET(makeRequest("/api/state?view=", { cookie: aliceCookie }))).status,
      400
    );
    const bad = await stateGET(makeRequest("/api/state?view=bogus", { cookie: aliceCookie }));
    const badJson = await bad.json();
    assert.equal(badJson.ok, false);
    assert.equal(typeof badJson.error, "string");
    assert.ok(bad.headers.get("x-heimdall-trace-id"));

    const base = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    const mode = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=sharp_tailoring", { cookie: aliceCookie })
      )
    ).json();
    assert.notEqual(mode.snapshotKey, base.snapshotKey);
    assert.equal(mode.todayOutfits[0].dayMode, "sharp_tailoring");

    const temp = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart&tempOverride=3", {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.notEqual(temp.snapshotKey, base.snapshotKey);
    assert.equal(temp.todayWeather.effectiveTempC, 3);

    const oppositeRain = base.todayWeather.commuteRainRisk ? "false" : "true";
    const rain = await (
      await stateGET(
        makeRequest(`/api/state?view=today&mode=office_smart&rainOverride=${oppositeRain}`, {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.notEqual(rain.snapshotKey, base.snapshotKey);
    assert.equal(rain.todayWeather.commuteRainRisk, oppositeRain === "true");

    const pinned = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart&locked=m_shirt_white", {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.notEqual(pinned.snapshotKey, base.snapshotKey);

    // A mode switch must not serve the prior mode's head/board from cache.
    const back = await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.equal(back.snapshotKey, base.snapshotKey);
    assert.equal(back.todayOutfits[0].dayMode, "office_smart");

    // Tenant identity is part of the opaque snapshot key.
    const bossToday = await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: bossCookie })
      )
    ).json();
    assert.notEqual(bossToday.snapshotKey, base.snapshotKey);

    const bossBoot = await (
      await stateGET(makeRequest("/api/state?view=boot", { cookie: bossCookie }))
    ).json();
    assert.equal(bossBoot.config.integrations.imageGen.baseUrl, "http://127.0.0.1:8317");
    assert.ok(bossBoot.adminDirectImgenMode);
  });

  it("resolves a deep-linked in-board hash beyond the head against the full solve before slicing", async () => {
    const board = await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.ok(board.todayOutfits.length > 5);
    const deepHash = board.todayOutfits[board.todayOutfits.length - 1].signatureHash;

    const head = await (
      await stateGET(
        makeRequest(
          `/api/state?view=today&mode=office_smart&outfit=${deepHash}`,
          { cookie: aliceCookie }
        )
      )
    ).json();
    assert.equal(head.todayOutfits.length, 5);
    assert.equal(
      head.todayOutfits.some(
        (o: { signatureHash: string }) => o.signatureHash === deepHash
      ),
      false
    );
    assert.equal(head.focusedOutfit.signatureHash, deepHash);
    assert.equal(head.focusedOutfit.status, "in_board");
  });

  it("supports opt-in compact board payloads with exact hydration parity, >75% reduction, 401, and tenant isolation", async () => {
    assert.equal((await stateGET(makeRequest("/api/state?view=board&compact=1"))).status, 401);

    // Seed realistic 3-cluster OKLCH swatches + extra garments to mirror live
    // enriched closets and verify >75% wire byte reduction on a 75-look board.
    const realisticSwatches = [
      { hex: "#2b3a4a", L: 0.34, C: 0.04, H: 255, weight: 0.62, undertone: "cool", value: "dark" },
      { hex: "#5a6875", L: 0.51, C: 0.03, H: 248, weight: 0.24, undertone: "cool", value: "mid" },
      { hex: "#c7ced4", L: 0.84, C: 0.01, H: 240, weight: 0.14, undertone: "neutral", value: "light" },
    ];
    const extraAlice = Array.from({ length: 6 }, (_, i) =>
      makeGarment({
        id: `alice_compact_trousers_${i}`,
        name: `Alice Compact Trousers ${i}`,
        category: "trousers",
        colorFamily: i % 2 === 0 ? "navy" : "charcoal",
      })
    );
    const aliceExclusive = makeGarment({
      id: "alice_only_compact_shirt",
      name: "Alice Exclusive Compact Shirt",
      category: "shirt",
      colorFamily: "light_blue",
    });
    const bossExclusive = makeGarment({
      id: "boss_only_compact_shirt",
      name: "Boss Exclusive Compact Shirt",
      category: "shirt",
      colorFamily: "white",
    });
    runWithTenant(alice, () => {
      insertGarmentsBatch([...extraAlice, aliceExclusive]);
      const aliceCtx = getTenantDbPool().get(path.resolve(getUserDataDir(alice.slug)));
      assert.ok(aliceCtx);
      aliceCtx.db
        .prepare("UPDATE garments SET swatches_json = ?, notes = ?")
        .run(JSON.stringify(realisticSwatches), "Mid-weight tailored weave for temperate commute.");
      aliceCtx.garmentsCache = null;
    });
    runWithTenant(boss, () => {
      insertGarmentsBatch([bossExclusive]);
    });

    const fullRes = await stateGET(
      makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(fullRes.status, 200);
    const fullText = await fullRes.text();
    const fullPayload = JSON.parse(fullText) as TodayViewPayload;
    assert.ok(Array.isArray(fullPayload.todayOutfits));
    assert.ok(fullPayload.todayOutfits.length >= 25);

    const compactRes = await stateGET(
      makeRequest("/api/state?view=board&compact=1&mode=office_smart", { cookie: aliceCookie })
    );
    assert.equal(compactRes.status, 200);
    const compactText = await compactRes.text();
    const compactPayload = JSON.parse(compactText) as CompactBoardViewPayload;

    assert.equal("todayOutfits" in compactPayload, false);
    assert.equal(typeof compactPayload.garmentsById, "object");
    assert.ok(Array.isArray(compactPayload.todayOutfitsCompact));
    assert.equal(compactPayload.snapshotKey, fullPayload.snapshotKey);
    assert.equal(compactPayload.todayOutfitsTotal, fullPayload.todayOutfitsTotal);
    assert.equal(compactPayload.lookbooksCount, fullPayload.lookbooksCount);
    assert.deepEqual(compactPayload.closetSummary, fullPayload.closetSummary);

    const hydrated = hydrateTodayViewPayload(compactPayload);
    assert.deepEqual(hydrated, fullPayload);

    // Hydrated outfits share identical Garment object references for reused IDs.
    const seenRefs = new Map<string, Garment>();
    let sharedRefChecks = 0;
    for (const outfit of hydrated.todayOutfits) {
      for (const g of [outfit.slots.baseTop, outfit.slots.trousers, outfit.slots.footwear]) {
        if (!g) continue;
        const prev = seenRefs.get(g.id);
        if (prev) {
          assert.equal(g, prev, `expected shared object reference for garment ${g.id}`);
          sharedRefChecks += 1;
        } else {
          seenRefs.set(g.id, g);
        }
      }
    }
    assert.ok(sharedRefChecks > 0, "expected repeated garments across the board");

    const fullBytes = Buffer.byteLength(fullText, "utf8");
    const compactBytes = Buffer.byteLength(compactText, "utf8");
    const reductionPct = ((fullBytes - compactBytes) / fullBytes) * 100;
    assert.ok(
      reductionPct > 75,
      `expected >75% wire byte reduction for compact board, got ${reductionPct.toFixed(1)}% (${compactBytes}/${fullBytes} bytes)`
    );

    // Cross-tenant isolation: distinct snapshotKey and zero garment leakage.
    const bossCompactRes = await stateGET(
      makeRequest("/api/state?view=board&compact=1&mode=office_smart", { cookie: bossCookie })
    );
    assert.equal(bossCompactRes.status, 200);
    const bossCompact = (await bossCompactRes.json()) as CompactBoardViewPayload;
    assert.notEqual(bossCompact.snapshotKey, compactPayload.snapshotKey);
    assert.equal("alice_only_compact_shirt" in bossCompact.garmentsById, false);
    assert.equal("boss_only_compact_shirt" in compactPayload.garmentsById, false);
  });

  it("skips garment/lookbook/affinity loads on warm today/board/week hits, caches calibration views on full, and honors laundry timer expiry", async () => {
    const initialToday = (await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
      )
    ).json()) as TodayViewPayload;
    const initialWeek = await (
      await stateGET(
        makeRequest("/api/state?view=week&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.equal(initialWeek.weekPlan.length, 5);

    const ctx = getTenantDbPool().get(path.resolve(getUserDataDir(alice.slug)));
    assert.ok(ctx, "expected active TenantDbContext for alice");
    // Drop parsed repo caches without bumping ctx.revision so a warm solve-cache
    // hit must leave them unset.
    ctx.garmentsCache = null;
    ctx.lookbooksCache = null;
    ctx.affinityCache = null;

    const warmToday = (await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
      )
    ).json()) as TodayViewPayload;
    assert.equal(warmToday.snapshotKey, initialToday.snapshotKey);
    assert.equal(warmToday.lookbooksCount, initialToday.lookbooksCount);
    assert.deepEqual(warmToday.closetSummary, initialToday.closetSummary);
    assert.equal(ctx.garmentsCache, null);
    assert.equal(ctx.lookbooksCache, null);
    assert.equal(ctx.affinityCache, null);

    const warmBoard = (await (
      await stateGET(
        makeRequest("/api/state?view=board&mode=office_smart", { cookie: aliceCookie })
      )
    ).json()) as TodayViewPayload;
    assert.equal(warmBoard.snapshotKey, initialToday.snapshotKey);
    assert.equal(warmBoard.lookbooksCount, initialToday.lookbooksCount);
    assert.deepEqual(warmBoard.closetSummary, initialToday.closetSummary);
    assert.equal(ctx.garmentsCache, null);
    assert.equal(ctx.lookbooksCache, null);
    assert.equal(ctx.affinityCache, null);

    const warmCompact = (await (
      await stateGET(
        makeRequest("/api/state?view=board&compact=1&mode=office_smart", { cookie: aliceCookie })
      )
    ).json()) as CompactBoardViewPayload;
    assert.equal(warmCompact.snapshotKey, initialToday.snapshotKey);
    assert.equal(ctx.garmentsCache, null);
    assert.equal(ctx.lookbooksCache, null);
    assert.equal(ctx.affinityCache, null);

    const warmWeek = await (
      await stateGET(
        makeRequest("/api/state?view=week&mode=office_smart", { cookie: aliceCookie })
      )
    ).json();
    assert.equal(warmWeek.snapshotKey, initialWeek.snapshotKey);
    assert.equal(ctx.garmentsCache, null);
    assert.equal(ctx.lookbooksCache, null);
    assert.equal(ctx.affinityCache, null);

    // view=full populates __heimdallCalibrationViewCache and reuses it on repeat.
    const full1 = await (
      await stateGET(
        makeRequest("/api/state?view=full&includeWeek=0&mode=office_smart", {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.ok(full1.formalityAudit);
    assert.ok(full1.calibrationOverview);
    const calCache = (
      globalThis as unknown as Record<string, Map<string, unknown> | undefined>
    ).__heimdallCalibrationViewCache;
    assert.ok(calCache && calCache.size >= 1);
    const cachedCalEntry = calCache.values().next().value;

    const full2 = await (
      await stateGET(
        makeRequest("/api/state?view=full&includeWeek=0&mode=office_smart", {
          cookie: aliceCookie,
        })
      )
    ).json();
    assert.equal(calCache.values().next().value, cachedCalEntry);
    assert.deepEqual(full2.formalityAudit, full1.formalityAudit);
    assert.deepEqual(full2.calibrationOverview, full1.calibrationOverview);

    // Expiring a laundry timer forces advanceLaundryTimers() to bump dbRevision
    // even when today would otherwise hit TODAY_SOLVE_CACHE.
    ctx.db
      .prepare(
        "UPDATE garments SET laundry_state = 'airing_rest', ready_at = ? WHERE id = ?"
      )
      .run("2020-01-01T00:00:00.000Z", "m_shirt_white");
    ctx.lastTimerCheckMs = 0;

    const afterTimer = (await (
      await stateGET(
        makeRequest("/api/state?view=today&mode=office_smart", { cookie: aliceCookie })
      )
    ).json()) as TodayViewPayload;
    assert.notEqual(afterTimer.snapshotKey, initialToday.snapshotKey);
    const row = ctx.db
      .prepare("SELECT laundry_state FROM garments WHERE id = ?")
      .get("m_shirt_white") as { laundry_state: string };
    assert.equal(row.laundry_state, "clean_ready");
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "@/lib/core/config";
import {
  adjustPairwiseAffinity,
  advanceLaundryTimers,
  appendLookbookToSeedCatalog,
  archiveCombination,
  clearAllCalibrationData,
  clearArchivedCombinations,
  clearCalibrationDataForLane,
  closeTenantDb,
  commitLookbooksAndDequeueBatch,
  deleteLookbook,
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getBudgetForGarment,
  getDb,
  getDbRevision,
  getPairwiseAffinityMap,
  getRawTasteCalibrationStats,
  getRecentCalibratedPairKeys,
  getTodayLiveRendersCount,
  insertGarmentsBatch,
  invalidateDbCache,
  logOutfitWorn,
  recordCalibrationAffinityDelta,
  recordTasteCalibrationSession,
  recordThermalFeedback,
  restoreArchivedCombination,
  saveLookbookEntry,
  transitionLaundryBatch,
  updateArchivedCombinationReason,
  updateGarmentFields,
} from "@/lib/db";
import { getBakeQueue } from "@/lib/lookbook/bake-queue";
import { runWithTenant } from "@/lib/core/tenant-context";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser, makeGarment } from "@/../tests/helpers/fixtures";

describe("db", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("fails closed without tenant, uses WAL, evicts LRU > 16, and keeps revisions monotonic", () => {
    assert.throws(() => getDb(), /Tenant context required/);

    const revHistory: number[] = [];
    for (let i = 1; i <= 18; i++) {
      const u = makeAuthUser({ id: `u_${i}`, slug: `tenant_${i}` });
      runWithTenant(u, () => {
        const db = getDb();
        const mode = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
        assert.equal(mode.toLowerCase(), "wal");
        revHistory.push(getDbRevision());
      });
    }
    for (let i = 1; i < revHistory.length; i++) {
      assert.ok(revHistory[i] > revHistory[i - 1], "revision must increase monotonically");
    }

    // Evicted tenant_1 reopens with higher revision
    const u1 = makeAuthUser({ id: "u_1", slug: "tenant_1" });
    runWithTenant(u1, () => {
      assert.ok(getDbRevision() > revHistory[revHistory.length - 1]);
      closeTenantDb(path.join(ws.dataDir, "users", "tenant_1"));
    });
  });

  it("migrates legacy bake_queue.json preserving order and records resurrection/duplicate bugs", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const aliceDir = path.join(ws.dataDir, "users", "alice");
    fs.mkdirSync(aliceDir, { recursive: true });
    const legacyPath = path.join(aliceDir, "bake_queue.json");

    fs.writeFileSync(
      legacyPath,
      JSON.stringify([
        {
          signatureHash: "invalid!",
          semanticKey: "k",
          title: "bad",
          dayMode: "office_smart",
          garmentIds: ["a"],
          referencePaths: [],
          prompt: "p",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
        {
          signatureHash: "hash_first_11",
          semanticKey: "k1",
          title: "First",
          dayMode: "office_smart",
          garmentIds: ["g1"],
          referencePaths: [],
          prompt: "p1",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
        {
          signatureHash: "hash_second2",
          semanticKey: "k2",
          title: "Second",
          dayMode: "office_smart",
          garmentIds: ["g2"],
          referencePaths: [],
          prompt: "p2",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
        {
          signatureHash: "hash_first_11",
          semanticKey: "k1",
          title: "FirstDuplicate",
          dayMode: "office_smart",
          garmentIds: ["g1"],
          referencePaths: [],
          prompt: "p1-dup",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
      ]),
      "utf8"
    );

    runWithTenant(alice, () => {
      const items = getBakeQueue();
      assert.equal(items.length, 2);
      // TODO(bug): reverse-loop migration with INSERT OR IGNORE on duplicate signatureHash keeps the last duplicate and shifts its rowid behind later unique items.
      assert.deepEqual(
        items.map((x) => x.signatureHash),
        ["hash_second2", "hash_first_11"]
      );
      assert.equal(items[1].title, "FirstDuplicate");
      assert.equal(fs.existsSync(legacyPath), false);
      assert.equal(fs.existsSync(`${legacyPath}.migrated`), true);

      // TODO(bug): when bake_queue already has rows, an unrenamed bake_queue.json is skipped and resurrects once emptied & reopened.
      fs.writeFileSync(
        legacyPath,
        JSON.stringify([
          {
            signatureHash: "resurrect_99",
            semanticKey: "kr",
            title: "Resurrected",
            dayMode: "office_smart",
            garmentIds: ["g3"],
            referencePaths: [],
            prompt: "pr",
            queuedAt: "2026-12-14T00:00:00.000Z",
          },
        ]),
        "utf8"
      );
      closeTenantDb(aliceDir);
      assert.equal(getBakeQueue().length, 2);
      assert.equal(fs.existsSync(legacyPath), true);
      getDb().prepare("DELETE FROM bake_queue").run();
      closeTenantDb(aliceDir);
      assert.equal(getBakeQueue()[0]?.signatureHash, "resurrect_99");
    });

    // Clean non-duplicate bake_queue.json preserves exact file order on tied queuedAt
    const bob = makeAuthUser({ id: "u_bob", slug: "bob" });
    const bobDir = path.join(ws.dataDir, "users", "bob");
    fs.mkdirSync(bobDir, { recursive: true });
    fs.writeFileSync(
      path.join(bobDir, "bake_queue.json"),
      JSON.stringify([
        {
          signatureHash: "order_1111",
          semanticKey: "k1",
          title: "First",
          dayMode: "office_smart",
          garmentIds: ["g1"],
          referencePaths: [],
          prompt: "p1",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
        {
          signatureHash: "order_2222",
          semanticKey: "k2",
          title: "Second",
          dayMode: "office_smart",
          garmentIds: ["g2"],
          referencePaths: [],
          prompt: "p2",
          queuedAt: "2026-12-14T00:00:00.000Z",
        },
      ]),
      "utf8"
    );
    runWithTenant(bob, () => {
      assert.deepEqual(
        getBakeQueue().map((x) => x.signatureHash),
        ["order_1111", "order_2222"]
      );
    });
  });

  it("syncs seed_catalog.json, commits lookbooks atomically, and updates revision on entries", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const aliceDir = path.join(ws.dataDir, "users", "alice");
    fs.mkdirSync(aliceDir, { recursive: true });
    const seedPath = path.join(aliceDir, "seed_catalog.json");
    const g1 = makeGarment({ id: "g_seed_1", name: "Seed Shirt" });
    fs.writeFileSync(
      seedPath,
      JSON.stringify({
        garments: [g1],
        lookbooks: [
          {
            id: "live_seed_1",
            signatureHash: "seedhash_1111",
            semanticKey: "sem1",
            filePath: "/api/media/lookbooks/bake_seedhash_1111.webp",
            title: "Seed Look",
            garmentIds: ["g_seed_1"],
          },
        ],
      }),
      "utf8"
    );

    runWithTenant(alice, () => {
      assert.equal(getAllGarments().length, 1);
      assert.equal(getAllLookbooks().length, 1);
      // TODO(bug): syncCatalogFromSeedIfChanged uses INSERT OR REPLACE with created_at=now, counting seeded live_* lookbooks in getTodayLiveRendersCount().
      assert.equal(getTodayLiveRendersCount(), 1);

      // Update live wear count, touch seed mtime -> INSERT OR IGNORE preserves live state
      updateGarmentFields("g_seed_1", { laundryState: "in_hamper" });
      const later = new Date(Date.now() + 5000);
      fs.utimesSync(seedPath, later, later);
      assert.equal(getAllGarments()[0].laundryState, "in_hamper");

      saveLookbookEntry({
        id: "live_extra_2",
        signatureHash: "extrahash_222",
        semanticKey: "sem2",
        filePath: "/api/media/lookbooks/bake_extrahash_222.webp",
        title: "Extra",
        garmentIds: ["g_seed_1"],
      });
      appendLookbookToSeedCatalog({
        id: "live_extra_2",
        signatureHash: "extrahash_222",
        semanticKey: "sem2",
        filePath: "/api/media/lookbooks/bake_extrahash_222.webp",
        title: "Extra",
        garmentIds: ["g_seed_1"],
      });
      const updatedSeed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
      assert.equal(updatedSeed.lookbooks.length, 2);

      // Bake queue dequeue + lookbook batch commit
      getDb()
        .prepare(
          "INSERT INTO bake_queue (signature_hash, semantic_key, title, day_mode, garment_ids_json, reference_paths_json, prompt, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run("batch_hash_1", "k", "t", "office_smart", '["g_seed_1"]', "[]", "p", "2026-12-14T00:00:00.000Z");

      const revBeforeBatch = getDbRevision();
      commitLookbooksAndDequeueBatch(
        [
          {
            id: "live_batch_1",
            signatureHash: "batch_hash_1",
            semanticKey: "k",
            filePath: "/api/media/lookbooks/bake_batch_hash_1.webp",
            title: "Batch Look",
            garmentIds: ["g_seed_1"],
          },
        ],
        ["batch_hash_1"]
      );
      assert.ok(getDbRevision() > revBeforeBatch);
      assert.equal(getBakeQueue().length, 0);

      const revBeforeDequeueOnly = getDbRevision();
      commitLookbooksAndDequeueBatch([], ["only_deq_123"]);
      assert.equal(getBakeQueue().length, 0);
      assert.ok(getDbRevision() > revBeforeDequeueOnly);
    });
  });

  it("handles render_meta_json migration, lookbook sort, seed preservation, replaceMatching, and deleteLookbook", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const aliceDir = path.join(ws.dataDir, "users", "alice");
    fs.mkdirSync(aliceDir, { recursive: true });
    const seedPath = path.join(aliceDir, "seed_catalog.json");

    const g1 = makeGarment({ id: "s_white", name: "White Shirt", category: "shirt", twinGroup: "twin_white" });
    const g2 = makeGarment({ id: "s_white_twin", name: "White Twin", category: "shirt", twinGroup: "twin_white" });
    const g3 = makeGarment({ id: "t_navy", name: "Navy Trousers", category: "trousers" });
    const g4 = makeGarment({ id: "f_boots", name: "Chelsea Boots", category: "footwear" });

    // Pre-create legacy SQLite wardrobe.db without render_meta_json to verify idempotent ALTER migration
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const legacyDb = new DatabaseSync(path.join(aliceDir, "wardrobe.db"));
    legacyDb.exec(`
      CREATE TABLE lookbooks (
        id TEXT PRIMARY KEY,
        signature_hash TEXT,
        semantic_key TEXT NOT NULL,
        file_path TEXT NOT NULL,
        title TEXT NOT NULL,
        garment_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      INSERT INTO lookbooks (id, signature_hash, semantic_key, file_path, title, garment_ids_json, created_at)
      VALUES (
        'legacy_no_hash',
        NULL,
        'top:white|tr:navy',
        '/api/media/lookbooks/legacy_no_hash.webp',
        'Legacy No Hash',
        '["s_white","t_navy","f_boots"]',
        '2026-12-01T10:00:00.000Z'
      );
    `);
    legacyDb.close();

    fs.writeFileSync(
      seedPath,
      JSON.stringify({
        garments: [g1, g2, g3, g4],
        lookbooks: [
          {
            id: "trip_hash_a",
            signatureHash: "aaaa1111bbbb22",
            semanticKey: "sem_a",
            filePath: "/api/media/lookbooks/trip_hash_a.webp",
            title: "Triptych A",
            garmentIds: ["s_white", "t_navy", "f_boots"],
            createdAt: "2026-12-10T09:00:00.000Z",
            renderMeta: { source: "triptych", degraded: true, degradedReasons: ["triptych_low_res"], rawWidth: 1200, rawHeight: 675 },
          },
          {
            id: "live_twin_only",
            signatureHash: "twin3333cccc44",
            semanticKey: "sem_twin",
            filePath: "/api/media/lookbooks/live_twin_only.webp",
            title: "Twin Look",
            garmentIds: ["s_white_twin", "t_navy", "f_boots"],
            createdAt: "2026-12-10T08:00:00.000Z",
          },
          {
            id: "tie_first",
            signatureHash: "tie_hash_00001",
            semanticKey: "sem_tie",
            filePath: "/api/media/lookbooks/tie_shared.webp",
            title: "Tie First",
            garmentIds: ["s_white", "t_navy", "f_boots"],
            createdAt: "2026-12-05T00:00:00.000Z",
          },
          {
            id: "tie_second",
            signatureHash: "tie_hash_00002",
            semanticKey: "sem_tie",
            filePath: "/api/media/lookbooks/tie_shared.webp",
            title: "Tie Second",
            garmentIds: ["s_white", "t_navy", "f_boots"],
            createdAt: "2026-12-05T00:00:00.000Z",
          },
        ],
      }),
      "utf8"
    );

    runWithTenant(alice, () => {
      const cols = getDb().prepare("PRAGMA table_info(lookbooks)").all() as Array<{ name: string }>;
      assert.equal(cols.some((c) => c.name === "render_meta_json"), true);

      // Re-opening after close keeps render_meta_json migration idempotent and preserves createdAt + renderMeta on re-sync
      closeTenantDb(aliceDir);
      const later1 = new Date(Date.now() + 2000);
      fs.utimesSync(seedPath, later1, later1);

      const initialLbs = getAllLookbooks();
      assert.equal(initialLbs.length, 5);
      // Sort: newest created_at first; equal created_at tie-breaks by rowid ASC (tie_first before tie_second)
      assert.equal(initialLbs[0].id, "trip_hash_a");
      assert.equal(initialLbs[0].createdAt, "2026-12-10T09:00:00.000Z");
      assert.equal(initialLbs[0].renderMeta?.degraded, true);
      const tieIdx1 = initialLbs.findIndex((l) => l.id === "tie_first");
      const tieIdx2 = initialLbs.findIndex((l) => l.id === "tie_second");
      assert.ok(tieIdx1 >= 0 && tieIdx2 > tieIdx1);

      // Cross-prefix replacement (trip_hash_a -> live_hash_a) + legacy signature_hash IS NULL exact-garment-set replacement
      // Must NOT replace live_twin_only (semantic twin, different garment ID)
      const replaceRes = commitLookbooksAndDequeueBatch(
        [
          {
            id: "live_hash_a",
            signatureHash: "aaaa1111bbbb22",
            semanticKey: "sem_a",
            filePath: "/api/media/lookbooks/live_hash_a.jpg",
            title: "Live A",
            garmentIds: ["f_boots", "s_white", "t_navy"],
            createdAt: "2026-12-17T12:00:00.000Z",
            renderMeta: { source: "live", backdropId: "arch_door", degraded: false },
          },
        ],
        ["aaaa1111bbbb22"],
        { replaceMatching: true }
      );
      assert.deepEqual(replaceRes.supersededIds.sort(), ["legacy_no_hash", "trip_hash_a"]);
      assert.deepEqual(
        replaceRes.supersededFilePaths.sort(),
        ["/api/media/lookbooks/legacy_no_hash.webp", "/api/media/lookbooks/trip_hash_a.webp"]
      );

      const afterReplace = getAllLookbooks();
      assert.equal(afterReplace.some((l) => l.id === "trip_hash_a"), false);
      assert.equal(afterReplace.some((l) => l.id === "legacy_no_hash"), false);
      assert.equal(afterReplace.some((l) => l.id === "live_twin_only"), true);
      assert.equal(afterReplace[0].id, "live_hash_a");

      // Same-ID file extension change (.jpg -> .png) returns the old .jpg filePath for cleanup
      const extChangeRes = commitLookbooksAndDequeueBatch(
        [
          {
            id: "live_hash_a",
            signatureHash: "aaaa1111bbbb22",
            semanticKey: "sem_a",
            filePath: "/api/media/lookbooks/live_hash_a.png",
            title: "Live A PNG",
            garmentIds: ["s_white", "t_navy", "f_boots"],
            createdAt: "2026-12-17T12:05:00.000Z",
            renderMeta: { source: "live", backdropId: "stone_wall", degraded: false },
          },
        ],
        [],
        { replaceMatching: true }
      );
      assert.deepEqual(extChangeRes.supersededIds, []);
      assert.deepEqual(extChangeRes.supersededFilePaths, ["/api/media/lookbooks/live_hash_a.jpg"]);

      // Touching seed_catalog.json mtime after close must NOT resurrect replaced trip_hash_a or overwrite createdAt
      closeTenantDb(aliceDir);
      const later2 = new Date(Date.now() + 4000);
      fs.utimesSync(seedPath, later2, later2);
      const afterResync = getAllLookbooks();
      assert.equal(afterResync.some((l) => l.id === "trip_hash_a"), false);
      assert.equal(afterResync.find((l) => l.id === "live_hash_a")?.createdAt, "2026-12-17T12:05:00.000Z");
      assert.equal(afterResync.find((l) => l.id === "live_hash_a")?.renderMeta?.backdropId, "stone_wall");

      // deleteLookbook when filePath is shared by another row -> deletedFilePaths excludes still-referenced path
      const delTie1 = deleteLookbook({ id: "tie_first" });
      assert.deepEqual(delTie1.deletedIds, ["tie_first"]);
      assert.deepEqual(delTie1.deletedFilePaths, []);

      // deleteLookbook by signatureHash removes tie_second and now returns the unreferenced shared filePath
      const delTie2 = deleteLookbook({ signatureHash: "tie_hash_00002" });
      assert.deepEqual(delTie2.deletedIds, ["tie_second"]);
      assert.deepEqual(delTie2.deletedFilePaths, ["/api/media/lookbooks/tie_shared.webp"]);

      // Deleted rows are also absent from seed_catalog.json and never resurrected on re-sync
      const seedAfterDel = JSON.parse(fs.readFileSync(seedPath, "utf8")) as { lookbooks: Array<{ id: string }> };
      assert.equal(seedAfterDel.lookbooks.some((l) => l.id === "tie_first" || l.id === "tie_second"), false);
      closeTenantDb(aliceDir);
      const later3 = new Date(Date.now() + 6000);
      fs.utimesSync(seedPath, later3, later3);
      assert.equal(getAllLookbooks().some((l) => l.id === "tie_first" || l.id === "tie_second"), false);

      // Missing target returns empty arrays
      assert.deepEqual(deleteLookbook({ id: "does_not_exist" }), { deletedIds: [], deletedFilePaths: [] });
    });
  });

  it("handles laundry timers, budgets, wear logging, batch transitions, and thermal feedback", () => {
    const alice = makeAuthUser({ slug: "alice" });
    runWithTenant(alice, () => {
      saveConfig({
        careBudgets: {
          ...DEFAULT_CONFIG.careBudgets,
          dress_jumpsuit: { maxWears: 2, restHours: 24, hangDryHours: 14 },
          skirt: { maxWears: 4, restHours: 24, hangDryHours: 12 },
        },
      });

      const shirt = makeGarment({ id: "shirt_1", category: "shirt", careLevel: "needs_iron", careTrack: "shirt" });
      const blazer = makeGarment({ id: "blazer_1", category: "blazer_suit", careLevel: "low_crease", careTrack: "blazer_suit" });
      const shoe = makeGarment({ id: "shoe_1", category: "footwear", careLevel: "wipe_brush", careTrack: "footwear" });
      const dress = makeGarment({ id: "dress_1", category: "dress_jumpsuit", careLevel: "low_crease", careTrack: "dress_jumpsuit" });
      const skirt = makeGarment({ id: "skirt_1", category: "skirt", subcategory: "midi_skirt", fabric: "cotton_twill", careTrack: "skirt" });
      const jeans = makeGarment({ id: "jeans_1", category: "trousers", subcategory: "jeans", fabric: "denim", careTrack: "trousers" });
      insertGarmentsBatch([shirt, blazer, shoe, dress, skirt, jeans]);

      // Budgets
      assert.equal(getBudgetForGarment(jeans).maxWears, 9);
      // TODO(bug): getBudgetForGarment maps dress_jumpsuit -> chinos (maxWears 3) and skirt -> chinos (maxWears 3) instead of cfg.careBudgets.dress_jumpsuit / skirt.
      assert.equal(getBudgetForGarment(dress).maxWears, 3);
      assert.equal(getBudgetForGarment(skirt).maxWears, 3);

      // Brief wear vs normal wear
      logOutfitWorn(["shirt_1", "shoe_1"], "office_smart", "sig_1", true);
      let all = new Map(getAllGarments().map((g) => [g.id, g]));
      assert.equal(all.get("shirt_1")?.wearsSinceWash, 0);
      assert.equal(all.get("shirt_1")?.totalWears, 1);
      assert.equal(all.get("shoe_1")?.laundryState, "airing_rest");

      logOutfitWorn(["shirt_1", "shoe_1"], "office_smart", "sig_1", false);
      all = new Map(getAllGarments().map((g) => [g.id, g]));
      assert.equal(all.get("shirt_1")?.laundryState, "in_hamper");
      assert.equal(all.get("shoe_1")?.laundryState, "airing_rest");

      // Timers: airing_rest -> clean_ready, hang_drying + needs_iron -> needs_ironing
      transitionLaundryBatch(["shirt_1"], "start_wash");
      assert.equal(new Map(getAllGarments().map((g) => [g.id, g])).get("shirt_1")?.laundryState, "hang_drying");
      const past = new Date(Date.now() - 60_000).toISOString();
      getDb().prepare("UPDATE garments SET ready_at = ? WHERE id IN ('shirt_1', 'shoe_1')").run(past);
      // Throttled by 30s unless force = true
      advanceLaundryTimers(false);
      assert.equal(new Map(getAllGarments().map((g) => [g.id, g])).get("shirt_1")?.laundryState, "hang_drying");
      advanceLaundryTimers(true);
      all = new Map(getAllGarments().map((g) => [g.id, g]));
      assert.equal(all.get("shirt_1")?.laundryState, "needs_ironing");
      assert.equal(all.get("shirt_1")?.wearsSinceWash, 0);
      assert.equal(all.get("shoe_1")?.laundryState, "clean_ready");

      transitionLaundryBatch(["shirt_1"], "mark_ironed");
      assert.equal(new Map(getAllGarments().map((g) => [g.id, g])).get("shirt_1")?.laundryState, "clean_ready");

      // TODO(bug): transitionLaundryBatch("toss_in_hamper") omits g.category === "blazer_suit", putting non-dry-clean blazers into in_hamper.
      transitionLaundryBatch(["blazer_1"], "toss_in_hamper");
      assert.equal(new Map(getAllGarments().map((g) => [g.id, g])).get("blazer_1")?.laundryState, "in_hamper");

      transitionLaundryBatch(["blazer_1"], "send_dry_clean");
      transitionLaundryBatch(["shirt_1"], "toss_in_hamper");
      transitionLaundryBatch([], "wash_day_reset");
      all = new Map(getAllGarments().map((g) => [g.id, g])).get("blazer_1") ? new Map(getAllGarments().map((g) => [g.id, g])) : all;
      assert.equal(all.get("blazer_1")?.laundryState, "dry_clean_queue");
      assert.equal(all.get("shirt_1")?.laundryState, "clean_ready");

      // Thermal feedback clamps [-4, 4]
      assert.equal(recordThermalFeedback("too_cold"), 0.8);
      for (let i = 0; i < 10; i++) recordThermalFeedback("too_cold");
      assert.equal(loadConfig().location.thermalOffsetC, 4);
      for (let i = 0; i < 20; i++) recordThermalFeedback("too_warm");
      assert.equal(loadConfig().location.thermalOffsetC, -4);
    });
  });

  it("tracks pairwise affinity, calibration ledgers, rollback, and archived combinations", () => {
    const alice = makeAuthUser({ slug: "alice" });
    runWithTenant(alice, () => {
      // TODO(bug): adjustPairwiseAffinity does not clamp initial INSERT to [-3.0, 3.0], only ON CONFLICT DO UPDATE.
      adjustPairwiseAffinity(["b", "a", "a"], 10);
      assert.equal(getPairwiseAffinityMap().get("a::b"), 10);
      adjustPairwiseAffinity(["b", "a"], 0.1);
      assert.equal(getPairwiseAffinityMap().get("a::b"), 3);

      // Organic wear affinity + calibration deltas
      adjustPairwiseAffinity(["c", "d"], 0.5);
      recordTasteCalibrationSession(
        "sess_1",
        [
          { roundIndex: 0, axisFocus: "formality", leftHash: "lh1", rightHash: "rh1", choice: "left" },
          { roundIndex: 1, axisFocus: "boldness", leftHash: "lh2", rightHash: "rh2", choice: "skip" },
        ],
        "office_smart"
      );
      recordTasteCalibrationSession(
        "sess_2",
        [{ roundIndex: 0, axisFocus: "cohesion", leftHash: "lh3", rightHash: "rh3", choice: "archive_left" }],
        "high_low_audit"
      );
      recordCalibrationAffinityDelta("sess_1", "office_smart", ["c", "d"], 0.25);
      recordCalibrationAffinityDelta("sess_1", "office_smart", ["e", "f"], 0.25);

      const rawStats = getRawTasteCalibrationStats();
      assert.equal(rawStats.totalLoggedSwipes, 3);
      assert.equal(rawStats.perLane.office_smart.meaningfulSwipes, 1);
      assert.equal(rawStats.perLane.high_low_audit.archivedViaLane, 1);
      assert.equal(getRecentCalibratedPairKeys(10, "office_smart").has("lh1::rh1"), true);

      const clearedLane = clearCalibrationDataForLane("office_smart");
      assert.equal(clearedLane.deletedSwipes, 2);
      assert.equal(getPairwiseAffinityMap().get("c::d"), 0.5);
      assert.equal(getPairwiseAffinityMap().has("e::f"), false);

      // TODO(bug): clearAllCalibrationData wipes ALL pairwise_affinity rows, including non-calibration affinities.
      const clearedAll = clearAllCalibrationData();
      assert.equal(clearedAll.deletedSwipes, 1);
      assert.equal(getPairwiseAffinityMap().has("c::d"), false);

      // Archived combinations CRUD
      archiveCombination({
        signatureHash: "arch_1234",
        twinSignature: "a+b",
        semanticKey: "sem",
        title: "Bad Combo",
        dayMode: "office_smart",
        garmentIds: ["a", "b"],
        lookbookImage: null,
        reason: "clashed",
      });
      assert.equal(getArchivedCombinationFilter().hashes.has("arch_1234"), true);
      assert.equal(updateArchivedCombinationReason("arch_1234", "updated"), true);
      assert.equal(getAllArchivedCombinations()[0].reason, "updated");
      assert.equal(restoreArchivedCombination("arch_1234"), true);
      assert.equal(clearArchivedCombinations(), 0);

      invalidateDbCache();
    });
  });
});

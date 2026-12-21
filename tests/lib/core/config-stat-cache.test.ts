import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { closeUsersDb, createUser, getUsersDb } from "@/lib/core/auth";
import {
  DEFAULT_CONFIG,
  DEFAULT_GLOBAL_CONFIG,
  getR2SecretSig,
  getSystemSecrets,
  getUserSecrets,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  saveConfig,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
} from "@/lib/core/config";
import {
  computeShortSecretSig,
  isWithinStatTtl,
  resolveStatCoalesceTtlMs,
} from "@/lib/core/stat-cache";
import { runWithTenant } from "@/lib/core/tenant-context";
import {
  archiveCombination,
  clearCalibrationDataForLane,
  commitLookbooksAndDequeueBatch,
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getCalibrationRevision,
  getDbRevision,
  insertGarmentsBatch,
  invalidateDbCache,
  recordTasteCalibrationSession,
} from "@/lib/db";
import { getTenantDbPool } from "@/lib/db/context";
import {
  buildCalibrationOverview,
  buildCalibrationViews,
  buildFormalityCombinationAudit,
} from "@/lib/styling/taste-calibrator";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser, makeGarment, makeValidPng } from "@/../tests/helpers/fixtures";

describe("core stat-cache, db revisions, and calibration views", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("resolves stat coalesce TTL safely under NODE_TEST_CONTEXT and HEIMDALL_STAT_TTL_MS", () => {
    assert.ok(process.env.NODE_TEST_CONTEXT);
    assert.equal(resolveStatCoalesceTtlMs(), 0);

    ws.setEnv("HEIMDALL_STAT_TTL_MS", "250");
    assert.equal(resolveStatCoalesceTtlMs(), 250);

    ws.setEnv("HEIMDALL_STAT_TTL_MS", "0");
    assert.equal(resolveStatCoalesceTtlMs(), 0);

    ws.setEnv("HEIMDALL_STAT_TTL_MS", "-15");
    assert.equal(resolveStatCoalesceTtlMs(), 0);

    ws.setEnv("HEIMDALL_STAT_TTL_MS", "invalid");
    assert.equal(resolveStatCoalesceTtlMs(), 0);

    ws.setEnv("HEIMDALL_STAT_TTL_MS", undefined);
    assert.equal(resolveStatCoalesceTtlMs(), 0);

    assert.equal(isWithinStatTtl(0, 250, 100), false);
    assert.equal(isWithinStatTtl(100, 0, 105), false);
    assert.equal(isWithinStatTtl(100, 250, 349), true);
    assert.equal(isWithinStatTtl(100, 250, 350), false);
  });

  it("coalesces fs.statSync calls to 0 inside 250ms TTL across config, secrets, users.db, and seed checks", () => {
    ws.setEnv("HEIMDALL_STAT_TTL_MS", "250");
    const alice = makeAuthUser({ id: "u_stat_alice", slug: "alice" });

    runWithTenant(alice, () => {
      const seedPath = path.join(ws.dataDir, "users", "alice", "seed_catalog.json");
      fs.mkdirSync(path.dirname(seedPath), { recursive: true });
      fs.writeFileSync(
        seedPath,
        JSON.stringify({ garments: [makeGarment({ id: "g_seed_1" })], lookbooks: [] }),
        "utf8"
      );

      // Prime all caches before spying on fs.statSync
      loadGlobalConfig();
      loadConfig();
      getSystemSecrets();
      getUserSecrets();
      assert.equal(isMultiUserInitialized(), false);
      assert.equal(getAllGarments().length, 1);

      const origStatSync = fs.statSync;
      let statCalls = 0;
      (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((...args: Parameters<typeof fs.statSync>) => {
        statCalls += 1;
        return origStatSync(...args);
      }) as typeof fs.statSync;
      try {
        for (let i = 0; i < 5; i++) {
          loadGlobalConfig();
          loadConfig();
          getSystemSecrets();
          getUserSecrets();
          assert.equal(isMultiUserInitialized(), false);
          assert.equal(getAllGarments().length, 1);
        }
        assert.equal(statCalls, 0);
      } finally {
        (fs as unknown as { statSync: typeof fs.statSync }).statSync = origStatSync;
      }
    });
  });

  it("writes through caches synchronously even when HEIMDALL_STAT_TTL_MS=250", () => {
    ws.setEnv("HEIMDALL_STAT_TTL_MS", "250");
    const alice = makeAuthUser({ id: "u_wt_alice", slug: "alice" });

    runWithTenant(alice, () => {
      // Prime caches with initial state
      assert.equal(loadGlobalConfig().policies.allowUserByok, DEFAULT_GLOBAL_CONFIG.policies.allowUserByok);
      assert.equal(loadConfig().userProfile.displayName, DEFAULT_CONFIG.userProfile.displayName);
      assert.deepEqual(getSystemSecrets(), {});
      assert.deepEqual(getUserSecrets(), {});
      assert.equal(isMultiUserInitialized(), false);

      // Global config write-through
      saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: true } });
      assert.equal(loadGlobalConfig().policies.allowUserByok, true);

      // Per-tenant config write-through
      saveConfig({ userProfile: { ...DEFAULT_CONFIG.userProfile, displayName: "Alice WT" } });
      assert.equal(loadConfig().userProfile.displayName, "Alice WT");

      // System & user secrets write-through + shallow-copy mutation safety
      saveSystemSecretField("r2SecretAccessKey", "r2_secret_value");
      const sysCopy = getSystemSecrets();
      assert.equal(sysCopy.r2SecretAccessKey, "r2_secret_value");
      sysCopy.r2SecretAccessKey = "mutated_in_caller";
      assert.equal(getSystemSecrets().r2SecretAccessKey, "r2_secret_value");

      const cachedSig = getR2SecretSig("r2_secret_value");
      assert.equal(cachedSig, computeShortSecretSig("r2_secret_value"));
      assert.equal(getR2SecretSig("env_override_key"), computeShortSecretSig("env_override_key"));

      saveUserSecretField("geminiApiKey", "AIza_wt_user");
      const userCopy = getUserSecrets();
      assert.equal(userCopy.geminiApiKey, "AIza_wt_user");
      userCopy.geminiApiKey = "mutated";
      assert.equal(getUserSecrets().geminiApiKey, "AIza_wt_user");

      // users.db false -> true immediately on getUsersDb() even with TTL=250
      getUsersDb();
      assert.equal(isMultiUserInitialized(), true);
      closeUsersDb();
      assert.equal(isMultiUserInitialized(), true);

      // seed_catalog.json write-through via insertGarmentsBatch & commitLookbooksAndDequeueBatch
      const userDir = path.join(ws.dataDir, "users", "alice");
      const seedPath = path.join(userDir, "seed_catalog.json");
      fs.writeFileSync(seedPath, JSON.stringify({ garments: [], lookbooks: [] }), "utf8");
      const g1 = makeGarment({ id: "g_wt_1", name: "WT Shirt" });
      insertGarmentsBatch([g1]);
      commitLookbooksAndDequeueBatch(
        [
          {
            id: "lb_wt_1",
            signatureHash: "hash_wt_1",
            semanticKey: "sem_wt_1",
            filePath: "/api/media/lookbooks/lb_wt_1.png",
            title: "WT Look 1",
            garmentIds: [g1.id],
            createdAt: "2026-12-21T10:00:00.000Z",
            renderMeta: null,
          },
        ],
        []
      );

      const ctx = getTenantDbPool().get(path.resolve(userDir));
      assert.ok(ctx);
      assert.ok(ctx!.lastSeedMtimeMs > 0);
      assert.ok(ctx!.lastSeedStatCheckMs > 0);

      const origStatSync = fs.statSync;
      let statCalls = 0;
      (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((...args: Parameters<typeof fs.statSync>) => {
        statCalls += 1;
        return origStatSync(...args);
      }) as typeof fs.statSync;
      try {
        assert.equal(getAllGarments().length, 1);
        assert.equal(getAllLookbooks().length, 1);
        assert.equal(statCalls, 0);
      } finally {
        (fs as unknown as { statSync: typeof fs.statSync }).statSync = origStatSync;
      }

      const seedOnDisk = JSON.parse(fs.readFileSync(seedPath, "utf8"));
      assert.equal(seedOnDisk.garments.length, 1);
      assert.equal(seedOnDisk.lookbooks.length, 1);
    });
  });

  it("caches buildCalibrationViews and getArchivedCombinationFilter and invalidates on skip, clear, and archive", () => {
    createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "member",
    });
    const alice = makeAuthUser({ id: "u_cal_alice", slug: "alice", role: "member" });

    runWithTenant(alice, () => {
      const shirt = makeGarment({ id: "c_shirt", category: "shirt", formality: 4 });
      const trousers = makeGarment({ id: "c_trousers", category: "trousers", formality: 4 });
      const shoe = makeGarment({ id: "c_shoe", category: "footwear", formality: 4 });
      insertGarmentsBatch([shirt, trousers, shoe]);

      const lbRel = path.join("lookbooks", "c_look_1.png");
      const lbFull = path.join(ws.dataDir, "users", "alice", lbRel);
      fs.mkdirSync(path.dirname(lbFull), { recursive: true });
      fs.writeFileSync(lbFull, makeValidPng(8, 8));

      commitLookbooksAndDequeueBatch(
        [
          {
            id: "lb_cal_1",
            signatureHash: "sig_cal_1",
            semanticKey: "sem_cal_1",
            filePath: `/api/media/${lbRel}`,
            title: "Tailored Look 1",
            garmentIds: [shirt.id, trousers.id, shoe.id],
            createdAt: "2026-12-21T10:00:00.000Z",
            renderMeta: null,
          },
        ],
        []
      );

      // Archived filter caches same object reference until invalidateDbCache()
      const filter1 = getArchivedCombinationFilter();
      const filter2 = getArchivedCombinationFilter();
      assert.equal(filter1, filter2);
      invalidateDbCache();
      const filter3 = getArchivedCombinationFilter();
      assert.notEqual(filter1, filter3);

      // Re-fetch live DB cached arrays after invalidateDbCache() so reference-equality guard matches
      const garments = getAllGarments();
      const lookbooks = getAllLookbooks();
      const archived = getAllArchivedCombinations();

      // Calibration views cache hit + exact parity with standalone builders
      const views1 = buildCalibrationViews(garments, lookbooks, archived);
      const views2 = buildCalibrationViews(garments, lookbooks, archived);
      assert.equal(views1, views2);
      assert.deepEqual(views1.formalityAudit, buildFormalityCombinationAudit(garments, lookbooks, archived));
      assert.deepEqual(views1.calibrationOverview, buildCalibrationOverview(garments, lookbooks, archived));

      // Synthetic arrays bypass DB cache without clobbering it
      const synthetic = buildCalibrationViews([...garments], [...lookbooks], [...archived]);
      assert.notEqual(synthetic, views1);
      assert.equal(buildCalibrationViews(garments, lookbooks, archived), views1);

      // recordTasteCalibrationSession with "skip" bumps calibrationRevision without bumping dbRevision
      const revBeforeSkip = getDbRevision();
      const calRevBeforeSkip = getCalibrationRevision();
      recordTasteCalibrationSession(
        "sess_skip_1",
        [
          {
            roundIndex: 1,
            axisFocus: "boldness",
            leftHash: "sig_cal_1",
            rightHash: "sig_cal_missing",
            choice: "skip",
          },
        ],
        "office_smart"
      );
      assert.equal(getDbRevision(), revBeforeSkip);
      assert.equal(getCalibrationRevision(), calRevBeforeSkip + 1);

      const viewsAfterSkip = buildCalibrationViews(garments, lookbooks, archived);
      assert.notEqual(viewsAfterSkip, views1);
      assert.equal(viewsAfterSkip.calibrationOverview.totalLoggedSwipes, 1);

      // clearCalibrationDataForLane invalidates cache & bumps both revisions
      const calRevBeforeClear = getCalibrationRevision();
      clearCalibrationDataForLane("office_smart");
      assert.equal(getCalibrationRevision(), calRevBeforeClear + 1);
      const viewsAfterClear = buildCalibrationViews(
        getAllGarments(),
        getAllLookbooks(),
        getAllArchivedCombinations()
      );
      assert.notEqual(viewsAfterClear, viewsAfterSkip);
      assert.equal(viewsAfterClear.calibrationOverview.totalLoggedSwipes, 0);

      // archiveCombination invalidates both archived filter and calibration views
      const filterBeforeArchive = getArchivedCombinationFilter();
      archiveCombination({
        signatureHash: "sig_cal_1",
        twinSignature: "twin_1",
        semanticKey: "sem_cal_1",
        title: "Tailored Look 1",
        dayMode: "office_smart",
        garmentIds: [shirt.id, trousers.id, shoe.id],
        lookbookImage: `/api/media/${lbRel}`,
        reason: "test archive",
      });
      const filterAfterArchive = getArchivedCombinationFilter();
      assert.notEqual(filterAfterArchive, filterBeforeArchive);
      assert.equal(filterAfterArchive.hashes.has("sig_cal_1"), true);

      const viewsAfterArchive = buildCalibrationViews(
        getAllGarments(),
        getAllLookbooks(),
        getAllArchivedCombinations()
      );
      assert.notEqual(viewsAfterArchive, viewsAfterClear);
      assert.equal(viewsAfterArchive.formalityAudit.totalArchived, 1);
      assert.equal(viewsAfterArchive.formalityAudit.totalLookbooks, 0);
    });
  });
});

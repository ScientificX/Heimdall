import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createUser } from "@/lib/core/auth";
import {
  buildInstancePolicySummary,
  DEFAULT_ANTIGRAVITY_SECURITY,
  DEFAULT_CONFIG,
  DEFAULT_GLOBAL_CONFIG,
  getCliProxyApiKey,
  getConfigPath,
  getDataDir,
  getEffectiveCliProxyApiKey,
  getEffectiveGeminiApiKey,
  getGeminiApiKey,
  getGlobalConfigPath,
  getJobSpoolRootDir,
  getR2Credentials,
  getUploadSpoolRootDir,
  getUserSecretsPath,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  mergeTasteProfile,
  resolveUserProfileRefRelPath,
  saveCliProxyApiKey,
  saveConfig,
  saveGeminiApiKey,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
  validateUserSlug,
} from "@/lib/core/config";
import { DEFAULT_LANE_WEIGHTS } from "@/shared/taste-lanes";
import { runWithTenant } from "@/lib/core/tenant-context";
import { clearHeimdallGlobals, createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser } from "@/../tests/helpers/fixtures";

describe("config", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("validates the HH:MM nightly pre-render time and keeps the 06:00 default", () => {
    const alice = makeAuthUser({ slug: "alice" });
    runWithTenant(alice, () => {
      assert.equal(loadConfig().integrations.nightlyPreRenderTime, "06:00");
      const updated = saveConfig({
        integrations: { ...DEFAULT_CONFIG.integrations, nightlyPreRenderTime: "05:35" },
      });
      assert.equal(updated.integrations.nightlyPreRenderTime, "05:35");
      for (const invalid of ["24:00", "06:60", "6:00", "breakfast"]) {
        assert.throws(
          () =>
            saveConfig({
              integrations: { ...updated.integrations, nightlyPreRenderTime: invalid },
            }),
          `expected ${invalid} to fail config validation`
        );
      }
    });
  });

  it("validates user slugs and rejects traversal/invalid characters", () => {
    assert.equal(validateUserSlug("  Alice_01-b "), "alice_01-b");
    assert.equal(validateUserSlug("a"), "a");
    assert.equal(validateUserSlug("a".repeat(32)), "a".repeat(32));

    for (const bad of ["", "   ", "-alice", "_alice", "a".repeat(33), "a.b", "a/b", "a\\b", "../x"]) {
      assert.throws(() => validateUserSlug(bad), /Invalid user slug/);
    }
  });

  it("fails closed on getDataDir and getUserSecretsPath without tenant context", () => {
    assert.throws(() => getDataDir(), /Tenant context required/);
    assert.throws(() => getUserSecretsPath(), /Tenant context required/);

    const alice = makeAuthUser({ slug: "alice" });
    runWithTenant(alice, () => {
      assert.equal(getDataDir(), path.join(ws.dataDir, "users", "alice"));
      assert.equal(getUserSecretsPath(), path.join(ws.dataDir, "users", "alice", "secrets.local.json"));
    });

    assert.equal(getDataDir("bob"), path.join(ws.dataDir, "users", "bob"));
    assert.equal(getUserSecretsPath("bob"), path.join(ws.dataDir, "users", "bob", "secrets.local.json"));
  });

  it("resolves spool root dirs and reflects isMultiUserInitialized state", () => {
    assert.equal(getJobSpoolRootDir(), path.join(ws.dataDir, "cache", "jobs"));
    assert.equal(getUploadSpoolRootDir(), path.join(ws.dataDir, "cache", "uploads"));
    assert.equal(isMultiUserInitialized(), false);

    createUser({
      slug: "alice",
      displayName: "Alice",
      password: "password123",
    });
    assert.equal(isMultiUserInitialized(), true);
  });

  it("merges taste profiles cleanly and records replaceLanes reset behavior", () => {
    const base = {
      ...DEFAULT_CONFIG.tasteProfile,
      calibrated: true,
      roundsCompleted: 10,
      lanes: {
        office_smart: {
          ...DEFAULT_LANE_WEIGHTS,
          calibrated: true,
          roundsCompleted: 10,
          formalityBias: 0.4,
        },
        casual_weekend: {
          ...DEFAULT_LANE_WEIGHTS,
          calibrated: true,
          roundsCompleted: 10,
          colorBoldness: -0.2,
        },
      },
    };

    const untouched = mergeTasteProfile(base);
    assert.deepEqual(untouched.lanes.office_smart, base.lanes.office_smart);

    const partial = mergeTasteProfile(base, {
      lanes: {
        office_smart: {
          ...DEFAULT_LANE_WEIGHTS,
          calibrated: true,
          roundsCompleted: 15,
          formalityBias: 0.6,
        },
      },
    });
    assert.equal(partial.lanes.office_smart?.formalityBias, 0.6);
    assert.equal(partial.lanes.casual_weekend?.colorBoldness, -0.2);

    const preservedWithEmptyObj = mergeTasteProfile(base, { lanes: {} });
    assert.equal(preservedWithEmptyObj.lanes.office_smart?.formalityBias, 0.4);

    const wiped = mergeTasteProfile(base, { lanes: {}, calibrated: false, roundsCompleted: 0 });
    assert.deepEqual(wiped.lanes, {});

    // TODO(bug): mergeTasteProfile(base, patch, true) sets isExplicitFullReset=true and drops incoming patch.lanes instead of replacing base.lanes with patch.lanes.
    const replaced = mergeTasteProfile(
      base,
      {
        lanes: {
          sharp_tailoring: {
            ...DEFAULT_LANE_WEIGHTS,
            calibrated: true,
            roundsCompleted: 5,
            formalityBias: 0.8,
          },
        },
      },
      true
    );
    assert.deepEqual(replaced.lanes, {});
  });

  it("deep-merges global_config, invalidates on mtime, rejects invalid Zod writes, and documents fallback on corruption", () => {
    const updated = saveGlobalConfig({
      queue: {
        ...DEFAULT_GLOBAL_CONFIG.queue,
        pools: {
          ...DEFAULT_GLOBAL_CONFIG.queue.pools,
          imgen_gateway: { maxGlobal: 4, maxPerTenant: 2 },
        },
      },
    });
    assert.equal(updated.queue.pools.imgen_gateway.maxGlobal, 4);
    assert.equal(updated.queue.pools.cv_sidecar.maxGlobal, 1);

    // Bump mtime explicitly to test mtime-based cache reload
    const gPath = getGlobalConfigPath();
    const rawDisk = JSON.parse(fs.readFileSync(gPath, "utf8"));
    rawDisk.policies.allowUserByok = false;
    fs.writeFileSync(gPath, JSON.stringify(rawDisk, null, 2), "utf8");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(gPath, later, later);
    assert.equal(loadGlobalConfig().policies.allowUserByok, false);

    assert.throws(() => {
      saveGlobalConfig({
        mediaStore: { ...DEFAULT_GLOBAL_CONFIG.mediaStore, ramCacheMaxMb: 1 },
      });
    });

    // TODO(bug): corrupted global_config.json silently falls back to DEFAULT_GLOBAL_CONFIG, and a subsequent saveGlobalConfig overwrites custom settings with defaults.
    fs.writeFileSync(gPath, "{ broken json", "utf8");
    clearHeimdallGlobals();
    assert.equal(loadGlobalConfig().mediaStore.driver, DEFAULT_GLOBAL_CONFIG.mediaStore.driver);
    const overwritten = saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserModelSelection: true } });
    assert.equal(overwritten.queue.pools.imgen_gateway.maxGlobal, DEFAULT_GLOBAL_CONFIG.queue.pools.imgen_gateway.maxGlobal);
  });

  it("isolates per-tenant configs, writes secrets 0600, resolves key precedence, R2 creds, profile refs, and policy summary", () => {
    const alice = makeAuthUser({ slug: "alice" });
    const bob = makeAuthUser({ slug: "bob" });

    const aliceCfg = runWithTenant(alice, () => {
      const cfg = saveConfig({ userProfile: { ...DEFAULT_CONFIG.userProfile, displayName: "Alice" } });
      assert.equal(fs.existsSync(getConfigPath()), true);
      return cfg;
    });
    const bobCfg = loadConfig("bob");
    assert.equal(aliceCfg.userProfile.displayName, "Alice");
    assert.equal(bobCfg.userProfile.displayName, "Magio");

    runWithTenant(alice, () => {
      saveUserSecretField("geminiApiKey", "  AIza_alice_byok_key  ");
      const secPath = getUserSecretsPath();
      const mode = fs.statSync(secPath).mode & 0o777;
      assert.equal(mode, 0o600);
      assert.deepEqual(getEffectiveGeminiApiKey(), { key: "AIza_alice_byok_key", source: "byok" });
      assert.equal(getGeminiApiKey(), "AIza_alice_byok_key");

      // Empty string removes field
      saveGeminiApiKey("   ", "user");
      assert.deepEqual(getEffectiveGeminiApiKey(), { key: null, source: "none" });
    });

    saveGeminiApiKey("AIza_shared_sys_key", "system");
    saveCliProxyApiKey("sk_shared_proxy", "system");
    assert.deepEqual(getEffectiveGeminiApiKey("alice"), { key: "AIza_shared_sys_key", source: "shared" });
    assert.deepEqual(getEffectiveCliProxyApiKey("alice"), { key: "sk_shared_proxy", source: "shared" });

    // allowUserByok=false falls back to shared keys; member role never uses user cliProxyApiKey even when allowUserByok=true
    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: false } });
    saveUserSecretField("geminiApiKey", "AIza_alice_byok_ignored_policy", "alice");
    assert.deepEqual(getEffectiveGeminiApiKey("alice"), {
      key: "AIza_shared_sys_key",
      source: "shared",
    });
    runWithTenant(bob, () => {
      saveCliProxyApiKey("sk_bob_proxy", "user");
      assert.equal(getCliProxyApiKey(), "sk_shared_proxy");
    });

    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: true } });
    assert.deepEqual(getEffectiveGeminiApiKey("alice"), {
      key: "AIza_alice_byok_ignored_policy",
      source: "byok",
    });
    runWithTenant(bob, () => {
      assert.equal(getCliProxyApiKey(), "sk_bob_proxy");
    });
    const memberUser = makeAuthUser({ id: "u_mem_cfg", slug: "member_cfg", role: "member" });
    runWithTenant(memberUser, () => {
      saveCliProxyApiKey("sk_member_blocked", "user");
      assert.equal(getCliProxyApiKey(), "sk_shared_proxy");
      assert.equal(getEffectiveCliProxyApiKey("member_cfg").source, "shared");
    });
    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: false } });

    // R2 credentials: missing -> null, system secrets, then env override
    assert.equal(getR2Credentials(), null);
    saveSystemSecretField("r2AccessKeyId", "ak_file");
    saveSystemSecretField("r2SecretAccessKey", "sk_file");
    saveSystemSecretField("r2Endpoint", "https://r2.example.com/");
    saveSystemSecretField("r2Bucket", "bucket-file");
    assert.deepEqual(getR2Credentials(), {
      accessKeyId: "ak_file",
      secretAccessKey: "sk_file",
      endpoint: "https://r2.example.com",
      bucket: "bucket-file",
      region: "auto",
    });
    ws.setEnv("HEIMDALL_R2_ACCESS_KEY_ID", "ak_env");
    ws.setEnv("HEIMDALL_R2_ENDPOINT", "https://env.example.com///");
    assert.equal(getR2Credentials()?.accessKeyId, "ak_env");
    assert.equal(getR2Credentials()?.endpoint, "https://env.example.com");

    // Profile ref path resolution
    assert.equal(
      resolveUserProfileRefRelPath({
        ...DEFAULT_CONFIG,
        userProfile: { ...DEFAULT_CONFIG.userProfile, referencePhotoPath: "reference/custom.webp" },
      }),
      "reference/custom.webp"
    );
    for (const badRef of ["", "/etc/passwd", "reference/../secrets.local.json", "reference\\a.jpg", "lookbooks/a.jpg"]) {
      assert.equal(
        resolveUserProfileRefRelPath({
          ...DEFAULT_CONFIG,
          userProfile: { ...DEFAULT_CONFIG.userProfile, referencePhotoPath: badRef },
        }),
        "reference/profile_ref.jpg"
      );
    }
    // TODO(bug): resolveUserProfileRefRelPath accepts bare 'reference/', '.svg', and NUL-containing paths instead of validating filename + raster extension.
    assert.equal(
      resolveUserProfileRefRelPath({
        ...DEFAULT_CONFIG,
        userProfile: { ...DEFAULT_CONFIG.userProfile, referencePhotoPath: "reference/xss.svg" },
      }),
      "reference/xss.svg"
    );

    const summary = buildInstancePolicySummary();
    assert.equal(summary.sharedProvider, "gemini_direct");
    assert.equal(summary.hasSharedGatewayKey, true);
    assert.equal(summary.allowUserByok, false);
    assert.equal(DEFAULT_ANTIGRAVITY_SECURITY.maxPromptLength, 3000);
    assert.equal(DEFAULT_GLOBAL_CONFIG.integrations.antigravitySecurity.maxPromptLength, 3000);
  });
});

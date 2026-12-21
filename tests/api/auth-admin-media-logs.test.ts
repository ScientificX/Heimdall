import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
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
import { makeGarment, makeMinimalPng, makeValidPng } from "@/../tests/helpers/fixtures";
import { GET as adminGET, POST as adminPOST } from "@/app/api/admin/route";
import { POST as changePwPOST } from "@/app/api/auth/change-password/route";
import { GET as inviteInfoGET } from "@/app/api/auth/invite-info/route";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { GET as meGET } from "@/app/api/auth/me/route";
import { POST as redeemPOST } from "@/app/api/auth/redeem-invite/route";
import { GET as logsGET, POST as logsPOST } from "@/app/api/logs/route";
import { GET as mediaGET } from "@/app/api/media/[...slug]/route";
import { buildCurrentUserPayload, createInvite, createSession, createUser } from "@/lib/core/auth";
import {
  DEFAULT_GLOBAL_CONFIG,
  getUserDataDir,
  isMultiUserInitialized,
  loadGlobalConfig,
  saveGlobalConfig,
} from "@/lib/core/config";
import { closeAllTenantDbs, insertGarmentsBatch, saveLookbookEntry } from "@/lib/db";
import { getTenantDbPool } from "@/lib/db/context";
import { getJobsDb, listJobs, unregisterJobHandler, waitForJob } from "@/lib/jobs/queue";
import { ensureJobSystemReady } from "@/lib/jobs/bootstrap";
import { logInfo } from "@/lib/observability/logger";
import { getMediaStore, resetMediaStoreForTests } from "@/lib/core/media-store";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { AuthUser } from "@/types";

describe("API routes: auth, admin, media, and logs", () => {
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

    const bLogin = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" })
    );
    assert.equal(bLogin.status, 200);
    bossCookie = extractSessionCookie(bLogin)!;

    const aLogin = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" })
    );
    assert.equal(aLogin.status, 200);
    aliceCookie = extractSessionCookie(aLogin)!;
  });

  afterEach(async () => {
    fetchStub?.restore();
    fetchStub = null;
    unregisterJobHandler("logs.backfill");
    unregisterJobHandler("logs.prune");
    await ws.cleanup();
  });

  it("handles auth login, logout, me, invite-info, redeem-invite, and change-password security", async () => {
    assert.equal((await meGET(makeRequest("/api/auth/me"))).status, 401);
    const meOk = await meGET(makeRequest("/api/auth/me", { cookie: aliceCookie }));
    assert.equal(meOk.status, 200);
    assert.equal((await meOk.json()).user.slug, "alice");

    const badLogin = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: "alice", password: "wrong" })
    );
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.headers.get("clear-site-data"), null);

    // Redeem invite flow
    const { rawCode } = createInvite({ createdBy: boss.id, label: "New Member", dailyRenderQuota: 4 });
    assert.equal((await inviteInfoGET(makeRequest("/api/auth/invite-info?code=invalid"))).status, 400);
    assert.equal((await inviteInfoGET(makeRequest(`/api/auth/invite-info?code=${rawCode}`))).status, 200);

    const dupSlug = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: rawCode,
        slug: "alice",
        displayName: "Dup",
        password: "Password!2026",
      })
    );
    assert.equal(dupSlug.status, 409);

    const redeemed = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: rawCode,
        slug: "carol",
        displayName: "Carol",
        password: "CarolPassword!2026",
        stylePack: "womenswear",
      })
    );
    assert.equal(redeemed.status, 201);
    assert.equal(redeemed.headers.get("clear-site-data"), '"cache"');
    const carolCookie = extractSessionCookie(redeemed)!;
    assert.ok(carolCookie.startsWith("heimdall_session="));

    // Reusing redeemed code fails with 409 conflict
    const reused = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: rawCode,
        slug: "dave",
        displayName: "Dave",
        password: "DavePassword!2026",
      })
    );
    assert.equal(reused.status, 409);

    // Logout revokes only its cookie
    const logoutRes = await logoutPOST(makeRequest("/api/auth/logout", { method: "POST", cookie: carolCookie }));
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.headers.get("clear-site-data"), '"cache"');
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: carolCookie }))).status, 401);

    // Change password checks
    assert.equal((await changePwPOST(makeJsonRequest("/api/auth/change-password", { currentPassword: "x", newPassword: "newpassword123" }))).status, 401);
    assert.equal(
      (await changePwPOST(makeJsonRequest("/api/auth/change-password", { currentPassword: "AlicePassword!2026", newPassword: "short" }, { cookie: aliceCookie }))).status,
      400
    );
    assert.equal(
      (await changePwPOST(makeJsonRequest("/api/auth/change-password", { currentPassword: "wrong", newPassword: "NewPassword!2026" }, { cookie: aliceCookie }))).status,
      403
    );

    const secondAliceLogin = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" })
    );
    const secondAliceCookie = extractSessionCookie(secondAliceLogin)!;

    const changed = await changePwPOST(
      makeJsonRequest(
        "/api/auth/change-password",
        { currentPassword: "AlicePassword!2026", newPassword: "AliceUpdated!2026" },
        { cookie: aliceCookie }
      )
    );
    assert.equal(changed.status, 200);

    const rotatedAliceCookie = extractSessionCookie(changed);
    assert.ok(rotatedAliceCookie && rotatedAliceCookie !== aliceCookie);

    // Password change revokes old sessions on all devices while keeping the rotated current cookie valid
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: aliceCookie }))).status, 401);
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: secondAliceCookie }))).status, 401);
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: rotatedAliceCookie }))).status, 200);

    // Trusted-header password change revokes cookie sessions without issuing a new session cookie
    saveGlobalConfig({
      auth: {
        ...DEFAULT_GLOBAL_CONFIG.auth,
        trustCloudflareAccess: true,
        trustedHeader: "x-sso-user",
        trustedHeaderUserMap: { "alice@example.com": "alice" },
      },
    });
    const hdrChanged = await changePwPOST(
      makeJsonRequest(
        "/api/auth/change-password",
        { currentPassword: "AliceUpdated!2026", newPassword: "AliceHeaderPw!2026" },
        { headers: { "x-sso-user": "alice@example.com" } }
      )
    );
    assert.equal(hdrChanged.status, 200);
    assert.equal(extractSessionCookie(hdrChanged), null);
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: rotatedAliceCookie }))).status, 401);
    saveGlobalConfig({ auth: DEFAULT_GLOBAL_CONFIG.auth });

    // Even when an earlier user sets displayName matching target's slug, target logs in by slug
    // and decoy's password is rejected on change-password
    const decoy = createUser({
      slug: "decoy_first",
      displayName: "target_slug",
      password: "DecoyPassword!2026",
      role: "member",
    });
    assert.ok(decoy.id);
    const target = createUser({
      slug: "target_slug",
      displayName: "Target User",
      password: "TargetPassword!2026",
      role: "member",
    });
    assert.equal(
      (await loginPOST(makeJsonRequest("/api/auth/login", { username: target.slug, password: "DecoyPassword!2026" }))).status,
      401
    );
    const targetLogin = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: target.slug, password: "TargetPassword!2026" })
    );
    assert.equal(targetLogin.status, 200);
    assert.equal(targetLogin.headers.get("clear-site-data"), '"cache"');
    const targetCookie = extractSessionCookie(targetLogin)!;

    const decoyPwAttempt = await changePwPOST(
      makeJsonRequest(
        "/api/auth/change-password",
        { currentPassword: "DecoyPassword!2026", newPassword: "HijackedPassword!2026" },
        { cookie: targetCookie }
      )
    );
    assert.equal(decoyPwAttempt.status, 403);

    const realPwChange = await changePwPOST(
      makeJsonRequest(
        "/api/auth/change-password",
        { currentPassword: "TargetPassword!2026", newPassword: "TargetUpdated!2026" },
        { cookie: targetCookie }
      )
    );
    assert.equal(realPwChange.status, 200);
    const reloginTarget = await loginPOST(
      makeJsonRequest("/api/auth/login", { username: target.slug, password: "TargetUpdated!2026" })
    );
    assert.equal(reloginTarget.status, 200);

    // Invite redemption: displayName conflict returns 409 without burning invite,
    // allowUserByok=false prevents saving keys, allowUserByok=true still ignores byokCliProxyKey
    saveGlobalConfig({ policies: { ...loadGlobalConfig().policies, allowUserByok: false } });
    const invPolicy = createInvite({ createdBy: boss.id, label: "PolicyCheck", dailyRenderQuota: 4 });
    const conflictRes = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: invPolicy.rawCode,
        slug: "erin",
        displayName: "alice",
        password: "ErinPassword!2026",
      })
    );
    assert.equal(conflictRes.status, 409);

    const noByokRes = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: invPolicy.rawCode,
        slug: "erin",
        displayName: "Erin",
        password: "ErinPassword!2026",
        byokGeminiKey: "AIza_blocked_http",
        byokCliProxyKey: "sk_blocked_http",
      })
    );
    assert.equal(noByokRes.status, 201);
    const erinUser = (await noByokRes.json()).user;
    assert.equal(erinUser.hasByokGeminiKey, false);
    assert.equal(erinUser.hasByokCliProxyKey, false);

    saveGlobalConfig({ policies: { ...loadGlobalConfig().policies, allowUserByok: true } });
    const invByok = createInvite({ createdBy: boss.id, label: "ByokCheck", dailyRenderQuota: 4 });
    const okByokRes = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: invByok.rawCode,
        slug: "frank",
        displayName: "Frank",
        password: "FrankPassword!2026",
        byokGeminiKey: "AIza_ok_http",
        byokCliProxyKey: "sk_still_blocked_http",
      })
    );
    assert.equal(okByokRes.status, 201);
    const frankUser = (await okByokRes.json()).user;
    assert.equal(frankUser.hasByokGeminiKey, true);
    assert.equal(frankUser.hasByokCliProxyKey, false);
  });

  it("rejects POST /api/auth/redeem-invite before multi-user initialization without creating users.db", async () => {
    await ws.cleanup();
    ws = createTestWorkspace();
    assert.equal(isMultiUserInitialized(), false);
    const uninitRes = await redeemPOST(
      makeJsonRequest("/api/auth/redeem-invite", {
        code: "bogus_code",
        slug: "first",
        displayName: "First",
        password: "Password!2026",
      })
    );
    assert.equal(uninitRes.status, 400);
    assert.equal(isMultiUserInitialized(), false);
    // Keep unused createSession/buildCurrentUserPayload imports clean if needed
    void createSession;
    void buildCurrentUserPayload;
  });

  it("enforces admin RBAC and handles GET/POST admin governance actions", async () => {
    assert.equal((await adminGET(makeRequest("/api/admin"))).status, 401);
    assert.equal((await adminGET(makeRequest("/api/admin", { cookie: aliceCookie }))).status, 403);
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "create_invite" }, { cookie: aliceCookie }))).status,
      403
    );

    const overviewRes = await adminGET(makeRequest("/api/admin", { cookie: bossCookie }));
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.ok, true);
    assert.equal(overview.users.length, 2);

    // Invites create & revoke
    const invRes = await adminPOST(
      makeJsonRequest(
        "/api/admin",
        { action: "create_invite", label: "VIP", dailyRenderQuota: 8, expiresHours: 24 },
        { cookie: bossCookie }
      )
    );
    assert.equal(invRes.status, 200);
    const invBody = await invRes.json();
    assert.ok(invBody.rawCode);
    const revRes = await adminPOST(
      makeJsonRequest("/api/admin", { action: "revoke_invite", inviteId: invBody.invite.id }, { cookie: bossCookie })
    );
    assert.equal((await revRes.json()).ok, true);

    // User update checks & password reset
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_user", userId: boss.id, status: "disabled" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_user", userId: boss.id, role: "member" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_user", userId: "missing", role: "member" }, { cookie: bossCookie }))).status,
      404
    );
    const updAlice = await adminPOST(
      makeJsonRequest("/api/admin", { action: "update_user", userId: alice.id, dailyRenderQuota: 12 }, { cookie: bossCookie })
    );
    assert.equal((await updAlice.json()).user.dailyRenderQuota, 12);

    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "reset_user_password", userId: alice.id, newPassword: "short" }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "reset_user_password", userId: "missing", newPassword: "LongPassword!2026" }, { cookie: bossCookie }))).status,
      404
    );
    const resetOk = await adminPOST(
      makeJsonRequest(
        "/api/admin",
        { action: "reset_user_password", userId: alice.id, newPassword: "ResetAlice!2026" },
        { cookie: bossCookie }
      )
    );
    assert.equal(resetOk.status, 200);
    assert.equal((await meGET(makeRequest("/api/auth/me", { cookie: aliceCookie }))).status, 401);

    // Global configs, policies, keys, gateway probe, antigravity security, logging
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_global_media_store", driver: "local" }, { cookie: bossCookie }))).status,
      200
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_global_policies", policies: { allowUserByok: true } }, { cookie: bossCookie }))).status,
      200
    );
    assert.equal(
      (await adminPOST(
        makeJsonRequest(
          "/api/admin",
          {
            action: "update_global_image_gen",
            directImgenMode: "live_gateway",
            dailyAutoRenderCapDefault: 7,
            imageGen: { provider: "gemini_direct", protocol: "gemini_v1beta", model: "gemini-2.5-flash-image" },
          },
          { cookie: bossCookie }
        )
      )).status,
      200
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "save_shared_api_key", keyType: "gemini", apiKey: "AIza_admin_shared" }, { cookie: bossCookie }))).status,
      200
    );

    fetchStub = stubFetch(() =>
      jsonResponse({ models: [{ name: "models/gemini-2.5-flash-image" }] })
    );
    const probeRes = await adminPOST(
      makeJsonRequest("/api/admin", { action: "probe_shared_gateway" }, { cookie: bossCookie })
    );
    assert.equal((await probeRes.json()).ok, true);

    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_antigravity_security", antigravitySecurity: { injectionPatterns: ["[bad"] } }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_antigravity_security", antigravitySecurity: { maxTitleLength: 10 } }, { cookie: bossCookie }))).status,
      400
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_antigravity_security", antigravitySecurity: { maxTitleLength: 120 } }, { cookie: bossCookie }))).status,
      200
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_antigravity_security", resetDefaults: true }, { cookie: bossCookie }))).status,
      200
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "update_global_logging", logging: { captureClientErrors: true } }, { cookie: bossCookie }))).status,
      200
    );
    assert.equal(
      (await adminPOST(makeJsonRequest("/api/admin", { action: "bogus" }, { cookie: bossCookie }))).status,
      400
    );
  });

  it("uses SQLite COUNT(*) without warming caches and caches tenant storage stats in GET /api/admin", async () => {
    const charlie = createUser({
      slug: "charlie",
      displayName: "Charlie",
      password: "CharliePassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });

    runWithTenant(alice, () => {
      insertGarmentsBatch([
        makeGarment({ id: "adm_g1", category: "shirt" }),
        makeGarment({ id: "adm_g2", category: "trousers" }),
      ]);
      saveLookbookEntry({
        id: "adm_lb1",
        signatureHash: "adm_hash_1",
        semanticKey: "adm_sem_1",
        filePath: "/api/media/lookbooks/adm_lb1.png",
        title: "Admin Look",
        garmentIds: ["adm_g1", "adm_g2"],
        createdAt: "2026-12-21T10:00:00.000Z",
        renderMeta: null,
      });
    });

    // Drop pooled tenant DBs so alice opens completely cold during GET /api/admin
    closeAllTenantDbs();
    const g = globalThis as Record<string, unknown>;
    (g.__heimdallTenantStorageCache as Map<string, unknown> | undefined)?.clear();

    const firstRes = await adminGET(makeRequest("/api/admin", { cookie: bossCookie }));
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    const aliceRow1 = firstBody.users.find((u: { slug: string }) => u.slug === "alice");
    const charlieRow1 = firstBody.users.find((u: { slug: string }) => u.slug === "charlie");
    assert.ok(aliceRow1 && charlieRow1);
    assert.equal(aliceRow1.garmentsCount, 2);
    assert.equal(aliceRow1.lookbooksCount, 1);
    assert.ok(aliceRow1.dirBytes > 0);
    assert.equal(charlieRow1.garmentsCount, 0);

    const aliceDir = path.resolve(getUserDataDir("alice"));
    const aliceCtx = getTenantDbPool().get(aliceDir);
    assert.ok(aliceCtx);
    assert.equal(aliceCtx!.garmentsCache, null);
    assert.equal(aliceCtx!.lookbooksCache, null);

    // Storage cache stores entries keyed by getUserDataDir(slug) for 60s
    const storageCache = g.__heimdallTenantStorageCache as Map<
      string,
      { stats: { dirBytes: number; wardrobeDbExists: boolean }; checkedAtMs: number }
    >;
    assert.ok(storageCache instanceof Map);
    assert.equal(storageCache.get(aliceDir)?.stats.dirBytes, aliceRow1.dirBytes);

    const extraFile = path.join(aliceDir, "extra.bin");
    fs.writeFileSync(extraFile, Buffer.alloc(4096, 1));

    const secondRes = await adminGET(makeRequest("/api/admin", { cookie: bossCookie }));
    assert.equal(secondRes.status, 200);
    const secondBody = await secondRes.json();
    const aliceRow2 = secondBody.users.find((u: { slug: string }) => u.slug === "alice");
    assert.equal(aliceRow2.dirBytes, aliceRow1.dirBytes);

    // Tenants previously lacking wardrobe.db re-check and refresh once it appears
    const charlieDir = path.resolve(getUserDataDir("charlie"));
    assert.equal(storageCache.get(charlieDir)?.stats.wardrobeDbExists, false);
    runWithTenant(charlie, () => {
      insertGarmentsBatch([makeGarment({ id: "charlie_g1", category: "shirt" })]);
    });
    const thirdRes = await adminGET(makeRequest("/api/admin", { cookie: bossCookie }));
    assert.equal(thirdRes.status, 200);
    const thirdBody = await thirdRes.json();
    const charlieRow3 = thirdBody.users.find((u: { slug: string }) => u.slug === "charlie");
    assert.equal(charlieRow3.garmentsCount, 1);
    assert.equal(storageCache.get(charlieDir)?.stats.wardrobeDbExists, true);
  });

  it("streams tenant-scoped media with private security headers, ETag 304, and allowlist enforcement", async () => {
    const store = getMediaStore();
    await store.putObject("boss", "garments/cards/b1.png", makeValidPng(16, 16), "image/png");
    await store.putObject("alice", "lookbooks/a1.png", makeMinimalPng(), "image/png");

    assert.equal(
      (await mediaGET(makeRequest("/api/media/garments/cards/b1.png"), {
        params: Promise.resolve({ slug: ["garments", "cards", "b1.png"] }),
      })).status,
      401
    );

    // SVG & traversal blocked
    assert.equal(
      (await mediaGET(makeRequest("/api/media/garments/cards/x.svg", { cookie: bossCookie }), {
        params: Promise.resolve({ slug: ["garments", "cards", "x.svg"] }),
      })).status,
      403
    );
    assert.equal(
      (await mediaGET(makeRequest("/api/media/..%2Fsystem", { cookie: bossCookie }), {
        params: Promise.resolve({ slug: ["..", "system", "users.db"] }),
      })).status,
      403
    );

    // Cross-tenant isolation: Alice cannot read Boss's object
    assert.equal(
      (await mediaGET(makeRequest("/api/media/garments/cards/b1.png", { cookie: aliceCookie }), {
        params: Promise.resolve({ slug: ["garments", "cards", "b1.png"] }),
      })).status,
      404
    );

    const okRes = await mediaGET(makeRequest("/api/media/garments/cards/b1.png", { cookie: bossCookie }), {
      params: Promise.resolve({ slug: ["garments", "cards", "b1.png"] }),
    });
    assert.equal(okRes.status, 200);
    assert.ok((okRes.headers.get("cache-control") || "").includes("private"));
    assert.equal(okRes.headers.get("vary"), "Cookie");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("content-security-policy"), "sandbox");
    const etag = okRes.headers.get("etag");
    assert.ok(etag);

    const notMod = await mediaGET(
      makeRequest("/api/media/garments/cards/b1.png", {
        cookie: bossCookie,
        headers: { "if-none-match": etag },
      }),
      { params: Promise.resolve({ slug: ["garments", "cards", "b1.png"] }) }
    );
    assert.equal(notMod.status, 304);

    // Reference photos use tenant-scoped ETags, private no-cache revalidation, and ?u= tenant guard
    const sameRefPng = makeValidPng(20, 20);
    await store.putObject("boss", "reference/profile_ref.png", sameRefPng, "image/png");
    await store.putObject("alice", "reference/profile_ref.png", sameRefPng, "image/png");
    const bossRefLocal = await store.resolveLocalCachePath("boss", "reference/profile_ref.png");
    const aliceRefLocal = await store.resolveLocalCachePath("alice", "reference/profile_ref.png");
    assert.ok(bossRefLocal && aliceRefLocal);
    const sharedTime = new Date(Date.now() - 10_000);
    fs.utimesSync(bossRefLocal!, sharedTime, sharedTime);
    fs.utimesSync(aliceRefLocal!, sharedTime, sharedTime);
    resetMediaStoreForTests();

    const bossRefRes = await mediaGET(
      makeRequest("/api/media/reference/profile_ref.png?u=boss", { cookie: bossCookie }),
      { params: Promise.resolve({ slug: ["reference", "profile_ref.png"] }) }
    );
    const aliceRefRes = await mediaGET(
      makeRequest("/api/media/reference/profile_ref.png?u=alice", { cookie: aliceCookie }),
      { params: Promise.resolve({ slug: ["reference", "profile_ref.png"] }) }
    );
    assert.equal(bossRefRes.status, 200);
    assert.equal(aliceRefRes.status, 200);
    assert.equal(bossRefRes.headers.get("cache-control"), "private, no-cache");
    assert.equal(aliceRefRes.headers.get("cache-control"), "private, no-cache");

    const bossRefEtag = bossRefRes.headers.get("etag")!;
    const aliceRefEtag = aliceRefRes.headers.get("etag")!;
    assert.ok(bossRefEtag.startsWith('W/"boss-'));
    assert.ok(aliceRefEtag.startsWith('W/"alice-'));
    assert.notEqual(bossRefEtag, aliceRefEtag);

    // Boss's ETag must never trigger 304 for Alice; Alice's own ETag must return 304
    const crossEtagRes = await mediaGET(
      makeRequest("/api/media/reference/profile_ref.png", {
        cookie: aliceCookie,
        headers: { "if-none-match": bossRefEtag },
      }),
      { params: Promise.resolve({ slug: ["reference", "profile_ref.png"] }) }
    );
    assert.equal(crossEtagRes.status, 200);

    const ownRef304Res = await mediaGET(
      makeRequest("/api/media/reference/profile_ref.png", {
        cookie: aliceCookie,
        headers: { "if-none-match": aliceRefEtag },
      }),
      { params: Promise.resolve({ slug: ["reference", "profile_ref.png"] }) }
    );
    assert.equal(ownRef304Res.status, 304);
    assert.equal(ownRef304Res.headers.get("cache-control"), "private, no-cache");

    // Mismatched ?u= tenant param fails closed with 404 + no-store
    const mismatchTenantRes = await mediaGET(
      makeRequest("/api/media/reference/profile_ref.png?u=alice", { cookie: bossCookie }),
      { params: Promise.resolve({ slug: ["reference", "profile_ref.png"] }) }
    );
    assert.equal(mismatchTenantRes.status, 404);
    assert.equal(mismatchTenantRes.headers.get("cache-control"), "no-store");
  });

  it("enforces log scoping, downloads, client errors, admin log actions, and OpenSearch bypass bug", async () => {
    assert.equal((await logsGET(makeRequest("/api/logs"))).status, 401);

    runWithTenant(boss, () => logInfo({ category: "admin.governance", event: "boss.only", ok: true }));
    runWithTenant(alice, () => logInfo({ category: "wardrobe.mutations", event: "alice.only", ok: true }));

    const aliceLogsRes = await logsGET(makeRequest("/api/logs", { cookie: aliceCookie }));
    assert.equal(aliceLogsRes.status, 200);
    const aliceLogs = await aliceLogsRes.json();
    assert.equal(aliceLogs.sinkStats, undefined);
    assert.equal(aliceLogs.entries.some((e: { event: string }) => e.event === "boss.only"), false);
    assert.equal(aliceLogs.entries.some((e: { event: string }) => e.event === "alice.only"), true);

    assert.equal(
      (await logsGET(makeRequest("/api/logs?download=1&date=not-a-date", { cookie: aliceCookie }))).status,
      400
    );
    const dlAlice = await logsGET(makeRequest("/api/logs?download=1", { cookie: aliceCookie }));
    assert.equal(dlAlice.status, 200);
    assert.ok((dlAlice.headers.get("content-type") || "").includes("application/x-ndjson"));
    const dlText = await dlAlice.text();
    assert.equal(dlText.includes("boss.only"), false);

    assert.equal(
      (await logsGET(makeRequest("/api/logs?download=1&date=2020-01-01", { cookie: bossCookie }))).status,
      404
    );

    // Non-admin blocked from admin log actions
    assert.equal(
      (await logsPOST(makeJsonRequest("/api/logs", { action: "prune_logs" }, { cookie: aliceCookie }))).status,
      403
    );

    // client_error honors captureClientErrors flag (defaults to true)
    await adminPOST(
      makeJsonRequest("/api/admin", { action: "update_global_logging", logging: { captureClientErrors: false } }, { cookie: bossCookie })
    );
    const ignoredClient = await logsPOST(
      makeJsonRequest("/api/logs", { action: "client_error", error: "UI glitch" }, { cookie: aliceCookie })
    );
    assert.equal((await ignoredClient.json()).ignored, true);

    await adminPOST(
      makeJsonRequest("/api/admin", { action: "update_global_logging", logging: { captureClientErrors: true } }, { cookie: bossCookie })
    );
    const loggedClient = await logsPOST(
      makeJsonRequest("/api/logs", { action: "client_error", error: "UI glitch", event: "ui.fail" }, { cookie: aliceCookie })
    );
    const loggedJson = await loggedClient.json();
    assert.equal(loggedJson.ok, true);
    assert.equal(loggedJson.ignored, undefined);

    // TODO(bug): GET /api/logs?source=opensearch lets non-admin members query OpenSearch even when disabled.
    const origHttpRequest = http.request;
    (http as unknown as { request: typeof http.request }).request = ((...args: unknown[]) => {
      void args;
      const emitter = new EventEmitter() as EventEmitter & {
        setTimeout: () => EventEmitter;
        write: () => void;
        end: () => void;
        destroy: () => void;
      };
      emitter.setTimeout = () => emitter;
      emitter.write = () => {};
      emitter.destroy = () => {};
      emitter.end = () => {
        queueMicrotask(() => emitter.emit("error", new Error("stubbed opensearch")));
      };
      return emitter as unknown as http.ClientRequest;
    }) as typeof http.request;
    try {
      const osForced = await logsGET(makeRequest("/api/logs?source=opensearch", { cookie: aliceCookie }));
      assert.equal(osForced.status, 502);
      const osJson = await osForced.json();
      assert.equal(osJson.source, "opensearch");
    } finally {
      (http as unknown as { request: typeof http.request }).request = origHttpRequest;
    }

    // Admin actions
    const secRes = await logsPOST(
      makeJsonRequest(
        "/api/logs",
        { action: "save_opensearch_secret", secretType: "basic", secretValue: "os_pw" },
        { cookie: bossCookie }
      )
    );
    assert.equal((await secRes.json()).hasOpenSearchSecret, true);

    // Enable live job worker for logs.prune & logs.backfill routes
    ws.setEnv("HEIMDALL_DISABLE_JOB_WORKER", undefined);
    ensureJobSystemReady();

    const pruneRes = await logsPOST(
      makeJsonRequest("/api/logs", { action: "prune_logs", retentionDays: 7 }, { cookie: bossCookie })
    );
    assert.equal(pruneRes.status, 200);
    assert.equal((await pruneRes.json()).ok, true);

    // Reject secret-bearing override fields with 400 and ensure zero persistence in jobs.db
    for (const secretKey of ["password", "apiKey", "authorization"] as const) {
      const secretOverrideRes = await logsPOST(
        makeJsonRequest(
          "/api/logs",
          {
            action: "backfill_opensearch",
            override: {
              url: "http://127.0.0.1:9200",
              [secretKey]: "inline-secret-must-fail",
            },
          },
          { cookie: bossCookie }
        )
      );
      assert.equal(secretOverrideRes.status, 400);
    }
    assert.equal(
      listJobs({ type: "logs.backfill", limit: 20 }).some((j) =>
        JSON.stringify(j.payload).includes("inline-secret-must-fail")
      ),
      false
    );

    // Re-enable captureClientErrors before testing client_error traceId sanitization
    await adminPOST(
      makeJsonRequest("/api/admin", { action: "update_global_logging", logging: { captureClientErrors: true } }, { cookie: bossCookie })
    );

    const ceSanitized = await logsPOST(
      makeJsonRequest(
        "/api/logs",
        {
          action: "client_error",
          traceId: "bad trace\n" + "x".repeat(200),
          event: "ui.err",
          error: "boom",
        },
        {
          cookie: bossCookie,
          headers: { "x-heimdall-trace-id": "bad header! " + "y".repeat(200) },
        }
      )
    );
    assert.equal(ceSanitized.status, 200);
    const ceJson = await ceSanitized.json();
    assert.equal(ceJson.ignored, undefined);
    assert.match(String(ceJson.traceId || ""), /^tr_/);

    // Stub OpenSearch HTTP client so async and sync backfill never touch real network
    fetchStub?.restore();
    const origHttpForBackfill = http.request;
    let templateGate: Promise<void> | null = null;

    (http as unknown as { request: typeof http.request }).request = ((...args: unknown[]) => {
      const first = args[0] as string | URL | http.RequestOptions;
      const second = args[1];
      const third = args[2];
      const cb = (typeof second === "function" ? second : third) as
        | ((res: http.IncomingMessage) => void)
        | undefined;
      const opts = (
        typeof second === "object" && second !== null
          ? second
          : typeof first === "object" && !(first instanceof URL)
            ? first
            : {}
      ) as http.RequestOptions;
      const reqPath =
        typeof first === "string"
          ? new URL(first).pathname
          : first instanceof URL
            ? first.pathname
            : String(opts.path || "");
      const reqEmitter = new EventEmitter() as EventEmitter & {
        setTimeout: () => typeof reqEmitter;
        write: () => boolean;
        end: () => typeof reqEmitter;
        destroy: () => typeof reqEmitter;
      };
      reqEmitter.setTimeout = () => reqEmitter;
      reqEmitter.write = () => true;
      reqEmitter.destroy = () => reqEmitter;
      reqEmitter.end = () => {
        const emitResponse = () => {
          const resEmitter = new EventEmitter() as http.IncomingMessage;
          resEmitter.statusCode = 200;
          const body = reqPath.includes("_index_template")
            ? JSON.stringify({ acknowledged: true })
            : reqPath.includes("_bulk")
              ? JSON.stringify({ errors: false, items: [] })
              : JSON.stringify({ ok: true });
          cb?.(resEmitter);
          resEmitter.emit("data", Buffer.from(body, "utf8"));
          resEmitter.emit("end");
        };
        if (reqPath.includes("_index_template") && templateGate) {
          void templateGate.then(emitResponse);
        } else {
          queueMicrotask(emitResponse);
        }
        return reqEmitter;
      };
      return reqEmitter as unknown as http.ClientRequest;
    }) as typeof http.request;

    try {
      // Default backfill_opensearch is async 202
      const defaultBackfillRes = await logsPOST(
        makeJsonRequest(
          "/api/logs",
          {
            action: "backfill_opensearch",
            override: { url: "http://127.0.0.1:9200", indexPrefix: "heimdall-logs", authType: "none" },
          },
          { cookie: bossCookie }
        )
      );
      assert.equal(defaultBackfillRes.status, 202);
      const defaultBfJson = await defaultBackfillRes.json();
      assert.equal(defaultBfJson.ok, true);
      assert.equal(defaultBfJson.async, true);
      assert.equal(defaultBfJson.deduplicated, false);
      assert.equal(defaultBfJson.queueJob.type, "logs.backfill");
      await waitForJob(defaultBfJson.queueJob.id, { timeoutMs: 10_000 });

      // Explicit async: true remains 202
      const asyncBackfillRes = await logsPOST(
        makeJsonRequest(
          "/api/logs",
          {
            action: "backfill_opensearch",
            date: "2026-12-17",
            async: true,
            override: { url: "http://127.0.0.1:9200", indexPrefix: "heimdall-logs", authType: "none" },
          },
          { cookie: bossCookie }
        )
      );
      assert.equal(asyncBackfillRes.status, 202);
      const asyncBfJson = await asyncBackfillRes.json();
      assert.equal(asyncBfJson.async, true);
      assert.equal(asyncBfJson.queueJob.type, "logs.backfill");
      await waitForJob(asyncBfJson.queueJob.id, { timeoutMs: 10_000 });

      // Explicit sync: true returns 200 with indexed/failed counts
      const syncBackfillRes = await logsPOST(
        makeJsonRequest(
          "/api/logs",
          {
            action: "backfill_opensearch",
            sync: true,
            override: { url: "http://127.0.0.1:9200", indexPrefix: "heimdall-logs", authType: "none" },
          },
          { cookie: bossCookie }
        )
      );
      assert.equal(syncBackfillRes.status, 200);
      const syncBfJson = await syncBackfillRes.json();
      assert.equal(syncBfJson.ok, true);
      assert.equal(typeof syncBfJson.indexed, "number");
      assert.equal(typeof syncBfJson.failed, "number");

      // Active backfill deduplicates by logs:backfill:<date>
      let resolveGate!: () => void;
      templateGate = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      let dedupJobId = "";
      try {
        const firstQueuedRes = await logsPOST(
          makeJsonRequest(
            "/api/logs",
            {
              action: "backfill_opensearch",
              date: "2026-12-16",
              override: { url: "http://127.0.0.1:9200", indexPrefix: "heimdall-logs", authType: "none" },
            },
            { cookie: bossCookie }
          )
        );
        assert.equal(firstQueuedRes.status, 202);
        const firstJson = await firstQueuedRes.json();
        assert.equal(firstJson.deduplicated, false);
        assert.equal(firstJson.queueJob.type, "logs.backfill");
        dedupJobId = firstJson.queueJob.id;

        const dupQueuedRes = await logsPOST(
          makeJsonRequest(
            "/api/logs",
            {
              action: "backfill_opensearch",
              date: "2026-12-16",
              override: { url: "http://127.0.0.1:9200", indexPrefix: "heimdall-logs", authType: "none" },
            },
            { cookie: bossCookie }
          )
        );
        assert.equal(dupQueuedRes.status, 202);
        const dupJson = await dupQueuedRes.json();
        assert.equal(dupJson.deduplicated, true);
        assert.equal(dupJson.queueJob.id, dedupJobId);
      } finally {
        resolveGate();
        templateGate = null;
      }
      if (dedupJobId) {
        await waitForJob(dedupJobId, { timeoutMs: 10_000 });
      }
    } finally {
      (http as unknown as { request: typeof http.request }).request = origHttpForBackfill;
    }

    assert.equal(
      (await logsPOST(makeJsonRequest("/api/logs", { action: "unknown_action" }, { cookie: bossCookie }))).status,
      400
    );
    void getJobsDb;
  });
});

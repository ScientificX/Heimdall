import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  authenticateCredentials,
  authenticateRequest,
  buildClearSessionCookieHeader,
  buildCurrentUserPayload,
  buildSessionCookieHeader,
  checkRateLimit,
  confirmRenderCreditByKey,
  createInvite,
  createSession,
  createUser,
  deleteAllSessionsForUser,
  deleteSession,
  getClientIp,
  getTenantStorageStats,
  getTodayRenderUsage,
  getUsersDb,
  getUserById,
  getUserBySessionToken,
  getUserBySlug,
  hashPassword,
  incrementRenderUsage,
  inspectInviteCode,
  isSecureRequest,
  listReservedRenderCredits,
  listAllUsers,
  listInvites,
  parseCookieHeader,
  pruneResolvedRenderCredits,
  redeemInviteCode,
  refundRenderCreditByKey,
  releaseReservedRenderCredit,
  requireAdminUser,
  requireAuthUser,
  reserveRenderCreditByKey,
  resetRateLimitsForTests,
  revokeInvite,
  SESSION_COOKIE_NAME,
  tryReserveRenderCredit,
  updateUserAdminFields,
  updateUserPassword,
  verifyPassword,
  verifyUserPasswordById,
} from "@/lib/core/auth";
import {
  DEFAULT_GLOBAL_CONFIG,
  isMultiUserInitialized,
  loadConfig,
  saveGlobalConfig,
  saveSystemSecretField,
  saveUserSecretField,
} from "@/lib/core/config";
import { createTestWorkspace, makeRequest, type TestWorkspace } from "@/../tests/helpers/env";

describe("auth", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("hashes and verifies passwords and rejects malformed hex or truncated scrypt digests", () => {
    const h1 = hashPassword("correct-horse-battery");
    const h2 = hashPassword("correct-horse-battery");
    assert.notEqual(h1, h2);
    assert.equal(h1.startsWith("scrypt$"), true);
    assert.equal(verifyPassword("correct-horse-battery", h1), true);
    assert.equal(verifyPassword("wrong-password", h1), false);
    assert.equal(verifyPassword("", h1), false);
    assert.equal(verifyPassword("anything", "bcrypt$salt$hash"), false);
    assert.equal(verifyPassword("anything", "scrypt$onlytwo"), false);
    assert.equal(verifyPassword("anything", "scrypt$$abc"), false);
    assert.equal(verifyPassword("anything-at-all", "scrypt$salt$zzzz"), false);
    assert.equal(verifyPassword("anything-at-all", "scrypt$0123456789abcdef$zzzz"), false);
    assert.equal(verifyPassword("anything-at-all", "scrypt$0123456789abcdef$abzz"), false);
    assert.equal(
      verifyPassword("anything-at-all", `scrypt$0123456789abcdef$${"ab".repeat(32)}`),
      false
    );
    assert.equal(
      verifyPassword("anything-at-all", `scrypt$0123456789abcdef$${"ab".repeat(63)}zz`),
      false
    );
    assert.equal(
      verifyPassword("anything-at-all", `scrypt$not_hex_salt_here$${"ab".repeat(64)}`),
      false
    );
  });

  it("creates users with validation/clamping, authenticates credentials, and manages sessions", () => {
    assert.equal(authenticateCredentials("alice", "password123"), null);

    assert.throws(
      () => createUser({ slug: "admin", displayName: "Admin", password: "password123" }),
      /reserved/
    );
    assert.throws(
      () => createUser({ slug: "alice", displayName: "Alice", password: "short" }),
      /at least 8/
    );

    const alice = createUser({
      slug: "  Alice ",
      displayName: "Alice Example",
      password: "password123",
      role: "admin",
      dailyRenderQuota: 999,
    });
    assert.equal(alice.slug, "alice");
    assert.equal(alice.dailyRenderQuota, 500);

    const nanQuotaUser = createUser({
      slug: "bob",
      displayName: "Bob",
      password: "password123",
      dailyRenderQuota: Number.NaN,
    });
    assert.equal(nanQuotaUser.dailyRenderQuota, 5);

    assert.throws(
      () => createUser({ slug: "alice", displayName: "Dup", password: "password123" }),
      /UNIQUE/
    );

    assert.equal(getUserById(alice.id)?.slug, "alice");
    assert.equal(getUserBySlug("ALICE")?.id, alice.id);
    assert.equal(listAllUsers().length, 2);

    assert.equal(authenticateCredentials("alice", "password123")?.id, alice.id);
    assert.equal(authenticateCredentials("ALICE EXAMPLE", "password123")?.id, alice.id);
    assert.equal(authenticateCredentials("alice", "wrongpass"), null);

    // Exact slug takes precedence over earlier displayName, and new/updated displayNames cannot shadow slugs
    const imposter = createUser({
      slug: "imposter",
      displayName: "target_slug",
      password: "imposter-password",
    });
    const target = createUser({
      slug: "target_slug",
      displayName: "Target User",
      password: "target-password",
    });
    assert.equal(authenticateCredentials("target_slug", "imposter-password"), null);
    assert.equal(authenticateCredentials("target_slug", "target-password")?.id, target.id);
    assert.equal(authenticateCredentials("imposter", "imposter-password")?.id, imposter.id);

    assert.throws(
      () => createUser({ slug: "sneaky", displayName: "ALICE", password: "password123" }),
      /conflicts with an existing username/i
    );
    assert.throws(
      () => updateUserAdminFields(imposter.id, { displayName: "alice" }),
      /conflicts with an existing username/i
    );

    // Ambiguous duplicate display names cannot authenticate via displayName, while slug login still works
    const dupA = createUser({ slug: "dup_a", displayName: "Shared Name", password: "password123" });
    const dupB = createUser({ slug: "dup_b", displayName: "Shared Name", password: "password456" });
    assert.equal(authenticateCredentials("Shared Name", "password123"), null);
    assert.equal(authenticateCredentials("dup_a", "password123")?.id, dupA.id);
    assert.equal(authenticateCredentials("dup_b", "password456")?.id, dupB.id);

    assert.equal(verifyUserPasswordById(target.id, "target-password"), true);
    assert.equal(verifyUserPasswordById(target.id, "imposter-password"), false);
    assert.equal(verifyUserPasswordById(target.id, ""), false);

    // Sessions & password updates
    const { token } = createSession(alice.id, "TestAgent/1.0");
    assert.equal(getUserBySessionToken(token)?.id, alice.id);

    updateUserPassword(alice.id, "newpassword123");
    assert.equal(authenticateCredentials("alice", "newpassword123")?.id, alice.id);

    // Expired session row is rejected
    const expired = createSession(bobId());
    getUsersDb().prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?").run("2020-01-01T00:00:00.000Z", bobId());
    assert.equal(getUserBySessionToken(expired.token), null);

    deleteSession(token);
    assert.equal(getUserBySessionToken(token), null);

    const s1 = createSession(alice.id);
    const s2 = createSession(alice.id);
    deleteAllSessionsForUser(alice.id);
    assert.equal(getUserBySessionToken(s1.token), null);
    assert.equal(getUserBySessionToken(s2.token), null);

    // Disabling user revokes sessions and blocks credential login
    const sActive = createSession(bobId());
    const disabledBob = updateUserAdminFields(bobId(), { status: "disabled", dailyRenderQuota: 12 });
    assert.equal(disabledBob?.status, "disabled");
    assert.equal(disabledBob?.dailyRenderQuota, 12);
    assert.equal(getUserBySessionToken(sActive.token), null);
    assert.equal(authenticateCredentials("bob", "password123"), null);
    assert.equal(verifyUserPasswordById(bobId(), "password123"), false);
    assert.equal(updateUserAdminFields("usr_missing", { role: "admin" }), null);

    function bobId() {
      return nanQuotaUser.id;
    }
  });

  it("parses cookies, resolves client IP & HTTPS detection, builds cookie headers, and enforces rate limits", () => {
    assert.equal(parseCookieHeader(null, "a"), null);
    assert.equal(parseCookieHeader("foo=bar%3Dbaz; bad=%E0%A4%A; other=1", "foo"), "bar=baz");
    assert.equal(parseCookieHeader("bad=%E0%A4%A", "bad"), "%E0%A4%A");

    const reqCf = makeRequest("http://localhost:3000/api/me", {
      headers: { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" },
    });
    assert.equal(getClientIp(reqCf), "1.2.3.4");
    assert.equal(getClientIp(makeRequest("http://localhost:3000", { headers: { "x-forwarded-for": "5.5.5.5, 6.6.6.6" } })), "5.5.5.5");
    assert.equal(getClientIp(makeRequest("http://localhost:3000")), "127.0.0.1");

    assert.equal(isSecureRequest(makeRequest("http://localhost:3000")), false);
    assert.equal(isSecureRequest(makeRequest("https://heimdall.example/")), true);
    assert.equal(isSecureRequest(makeRequest("http://localhost:3000", { headers: { "x-forwarded-proto": "https, http" } })), true);

    ws.setEnv("FORCE_SECURE_COOKIES", "1");
    assert.equal(isSecureRequest(makeRequest("http://localhost:3000")), true);
    assert.match(buildSessionCookieHeader("tok1", makeRequest("http://localhost:3000"), 60), /Secure/);
    assert.match(buildClearSessionCookieHeader(makeRequest("http://localhost:3000")), /Max-Age=0/);
    ws.setEnv("FORCE_SECURE_COOKIES", undefined);

    // Rate limiting
    assert.deepEqual(checkRateLimit("login", "ip1", 2, 60_000).allowed, true);
    assert.deepEqual(checkRateLimit("login", "ip1", 2, 60_000).allowed, true);
    const over = checkRateLimit("login", "ip1", 2, 60_000);
    assert.equal(over.allowed, false);
    assert.equal(over.remaining, 0);
    assert.equal(over.retryAfterSec >= 1, true);
    assert.equal(checkRateLimit("login", "ip2", 2, 60_000).allowed, true);

    // Pruning when size > 2000
    for (let i = 0; i < 2005; i++) {
      checkRateLimit("sweep", `k${i}`, 5, -1);
    }
    assert.equal(checkRateLimit("sweep", "fresh", 5, 60_000).allowed, true);
    resetRateLimitsForTests();
  });

  it("authenticates requests via cookie or trusted headers and enforces requireAuthUser/requireAdminUser", async () => {
    const admin = createUser({ slug: "magio", displayName: "Magio", password: "password123", role: "admin" });
    const member = createUser({ slug: "alice", displayName: "Alice", password: "password123", role: "member" });
    const disabled = createUser({ slug: "disabled_u", displayName: "Dis", password: "password123" });
    updateUserAdminFields(disabled.id, { status: "disabled" });

    const { token: adminTok } = createSession(admin.id);
    const { token: memberTok } = createSession(member.id);

    saveGlobalConfig({
      auth: {
        ...DEFAULT_GLOBAL_CONFIG.auth,
        trustCloudflareAccess: true,
        trustedHeader: "x-custom-user",
        trustedHeaderUserMap: {
          "alice@example.com": "alice",
          "AdminUpper@Example.com": "magio",
          "dis@example.com": "disabled_u",
        },
        apiRateLimitPerMin: 20,
      },
    });

    // Cookie overrides header
    const reqBoth = makeRequest("http://localhost:3000/api/state", {
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(adminTok)}`,
      headers: { "x-custom-user": "alice@example.com" },
    });
    assert.equal(authenticateRequest(reqBoth)?.slug, "magio");

    // Trusted header resolves active mapped user, rejects disabled user
    assert.equal(
      authenticateRequest(makeRequest("http://localhost:3000", { headers: { "x-custom-user": "ALICE@EXAMPLE.COM" } }))?.slug,
      "alice"
    );
    assert.equal(
      authenticateRequest(makeRequest("http://localhost:3000", { headers: { "x-custom-user": "dis@example.com" } })),
      null
    );

    // TODO(bug): authenticateRequest lowercases headerVal before indexing trustedHeaderUserMap, so uppercase map keys never match.
    assert.equal(
      authenticateRequest(makeRequest("http://localhost:3000", { headers: { "x-custom-user": "AdminUpper@Example.com" } })),
      null
    );

    const unauth = requireAuthUser(makeRequest("http://localhost:3000"));
    assert.equal(unauth.response?.status, 401);

    const memberCheck = requireAdminUser(makeRequest("http://localhost:3000", { cookie: `${SESSION_COOKIE_NAME}=${memberTok}` }));
    assert.equal(memberCheck.response?.status, 403);

    const adminCheck = requireAdminUser(makeRequest("http://localhost:3000", { cookie: `${SESSION_COOKIE_NAME}=${adminTok}` }));
    assert.equal(adminCheck.user?.slug, "magio");

    // API rate limit 429
    for (let i = 0; i < 19; i++) {
      const ok = requireAuthUser(makeRequest("http://localhost:3000", { cookie: `${SESSION_COOKIE_NAME}=${memberTok}` }));
      assert.equal(Boolean(ok.user), true);
    }
    const limited = requireAuthUser(makeRequest("http://localhost:3000", { cookie: `${SESSION_COOKIE_NAME}=${memberTok}` }));
    assert.equal(limited.response?.status, 429);
    assert.ok(limited.response?.headers.get("retry-after"));
  });

  it("handles invite lifecycle, initialization/BYOK guards, and redemption across style packs", () => {
    assert.equal(inspectInviteCode("abc").valid, false);

    assert.throws(
      () =>
        redeemInviteCode({
          rawCode: "bogus",
          slug: "attacker",
          displayName: "Attacker",
          password: "password123",
        }),
      /not initialized/i
    );
    assert.equal(isMultiUserInitialized(), false);

    const admin = createUser({ slug: "magio", displayName: "Magio", password: "password123", role: "admin" });
    const inv = createInvite({
      createdBy: admin.id,
      label: "Friends",
      dailyRenderQuota: 999,
      expiresHours: 9999,
    });
    assert.equal(inv.invite.dailyRenderQuota, 200);
    assert.equal(listInvites().length, 1);

    const inspected = inspectInviteCode(inv.rawCode);
    assert.equal(inspected.valid, true);
    assert.equal(inspected.label, "Friends");

    // Revoke works once
    const revokable = createInvite({ createdBy: admin.id, label: "Temp" });
    assert.equal(revokeInvite(revokable.invite.id), true);
    assert.equal(revokeInvite(revokable.invite.id), false);
    assert.equal(inspectInviteCode(revokable.rawCode).valid, false);

    // Redeem womenswear invite with NaN lat/lon fallback
    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: false } });
    const wInv = createInvite({ createdBy: admin.id, label: "W", dailyRenderQuota: 10 });
    const alice = redeemInviteCode({
      rawCode: wInv.rawCode,
      slug: "alice",
      displayName: "Alice",
      password: "password123",
      stylePack: "womenswear",
      location: { city: "Paris, France", lat: Number.NaN, lon: Number.NaN, timezone: "Europe/Paris" },
      byokGeminiKey: "AIza_invite_key",
      byokCliProxyKey: "sk_invite_proxy",
    });
    assert.equal(alice.role, "member");
    const aliceCfg = loadConfig("alice");
    assert.equal(aliceCfg.userProfile.stylePack, "womenswear");
    assert.equal(aliceCfg.userProfile.subjectDescription, "the reference woman");
    assert.equal(aliceCfg.userProfile.backdropSetting, "Paris street-style");
    assert.equal(aliceCfg.location.lat, 53.3498);

    // When allowUserByok is false, neither BYOK Gemini nor member CLIProxy keys are saved
    const payload = buildCurrentUserPayload(alice);
    assert.equal(payload.hasByokGeminiKey, false);
    assert.equal(payload.hasByokCliProxyKey, false);

    // When allowUserByok is true, displayName shadowing an existing slug fails without burning the invite,
    // BYOK Gemini is saved, and member CLIProxy key is still rejected/ignored.
    saveGlobalConfig({ policies: { ...DEFAULT_GLOBAL_CONFIG.policies, allowUserByok: true } });
    const allowInv = createInvite({ createdBy: admin.id, label: "AllowByok", dailyRenderQuota: 5 });
    assert.throws(
      () =>
        redeemInviteCode({
          rawCode: allowInv.rawCode,
          slug: "newmember",
          displayName: "ALICE",
          password: "password123",
        }),
      /conflicts with an existing username/i
    );
    assert.equal(inspectInviteCode(allowInv.rawCode).valid, true);

    const newMem = redeemInviteCode({
      rawCode: allowInv.rawCode,
      slug: "newmember",
      displayName: "New Member",
      password: "password123",
      byokGeminiKey: "AIza_allowed_invite",
      byokCliProxyKey: "sk_blocked_proxy",
    });
    const newMemPayload = buildCurrentUserPayload(newMem);
    assert.equal(newMemPayload.hasByokGeminiKey, true);
    assert.equal(newMemPayload.hasByokCliProxyKey, false);

    // Replay fails
    assert.equal(inspectInviteCode(wInv.rawCode).valid, false);

    // TODO(bug): invite with dailyRenderQuota 26..200 commits user + marks invite redeemed before AppConfigSchema rejects dailyAutoRenderCap > 25.
    const highInv = createInvite({ createdBy: admin.id, label: "HighQuota", dailyRenderQuota: 30 });
    assert.throws(() =>
      redeemInviteCode({
        rawCode: highInv.rawCode,
        slug: "highquota",
        displayName: "HQ",
        password: "password123",
      })
    );
    assert.equal(getUserBySlug("highquota")?.dailyRenderQuota, 30);
    assert.equal(inspectInviteCode(highInv.rawCode).valid, false);
  });

  it("enforces atomic CAS render credits, refunds, storage stats, and uninitialized reservation behavior", () => {
    // TODO(bug): tryReserveRenderCredit returns reserved:true when uninitialized even if effectiveCap <= 0.
    assert.equal(tryReserveRenderCredit("u0", "shared", 0).reserved, true);

    const user = createUser({ slug: "alice", displayName: "Alice", password: "password123" });
    assert.deepEqual(getTodayRenderUsage(user.id), { sharedCount: 0, byokCount: 0 });
    assert.equal(tryReserveRenderCredit(user.id, "shared", 0).reserved, false);

    const r1 = tryReserveRenderCredit(user.id, "shared", 2);
    const r2 = tryReserveRenderCredit(user.id, "shared", 2);
    const r3 = tryReserveRenderCredit(user.id, "shared", 2);
    assert.equal(r1.reserved, true);
    assert.equal(r2.reserved, true);
    assert.equal(r2.usedAfter, 2);
    assert.equal(r3.reserved, false);

    releaseReservedRenderCredit(user.id, "shared", r1.usageDate);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 1);
    releaseReservedRenderCredit(user.id, "shared", r1.usageDate);
    releaseReservedRenderCredit(user.id, "shared", r1.usageDate);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 0);

    incrementRenderUsage(user.id, "byok");
    const byokRes = tryReserveRenderCredit(user.id, "byok", 0);
    assert.equal(byokRes.reserved, true);
    assert.equal(byokRes.usedAfter, 2);

    saveSystemSecretField("geminiApiKey", "AIza_sys_secret_123456");
    saveUserSecretField("geminiApiKey", "AIza_user_secret_123456", "alice");
    const p = buildCurrentUserPayload(user);
    assert.equal(p.hasSharedGeminiKey, true);
    assert.equal(p.hasByokGeminiKey, true);
    assert.equal(JSON.stringify(p).includes("AIza_"), false);

    fs.mkdirSync(path.join(ws.dataDir, "users", "alice", "lookbooks"), { recursive: true });
    fs.writeFileSync(path.join(ws.dataDir, "users", "alice", "lookbooks", "a.webp"), Buffer.alloc(128));
    const stats = getTenantStorageStats("alice");
    assert.equal(stats.dirBytes >= 128, true);
    assert.equal(stats.wardrobeDbExists, false);
  });

  it("keeps the render-credit ledger idempotent across reserve/confirm/refund and stale dates", () => {
    const args = {
      userId: "u0",
      userSlug: "alice",
      jobId: "job_ledger_0",
      source: "shared" as const,
      effectiveCap: 2,
    };
    // Single-user mode is a no-op ledger (legacy behavior preserved).
    assert.equal(reserveRenderCreditByKey({ ...args, reservationKey: "resv:single:1" }).reserved, true);
    assert.equal(confirmRenderCreditByKey("resv:single:1"), "noop_single_user");
    assert.equal(refundRenderCreditByKey("resv:single:1"), "noop_single_user");

    const user = createUser({ slug: "alice", displayName: "Alice", password: "password123" });
    const base = { ...args, userId: user.id };
    const first = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_a:1" });
    assert.equal(first.reserved, true);
    assert.equal(first.alreadyExists, false);
    assert.equal(first.usedAfter, 1);
    const today = first.usageDate;

    const replay = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_a:1" });
    assert.deepEqual(replay, { ...first, alreadyExists: true });
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 1);

    const second = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_b:1" });
    assert.equal(second.reserved, true);
    assert.equal(second.usedAfter, 2);
    const capHit = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_c:1" });
    assert.equal(capHit.reserved, false);
    assert.equal(capHit.usedAfter, 2);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 2);

    assert.equal(confirmRenderCreditByKey("resv:job_a:1"), "committed");
    assert.equal(confirmRenderCreditByKey("resv:job_a:1"), "already_committed");
    assert.equal(refundRenderCreditByKey("resv:job_a:1"), "already_committed");
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 2);

    assert.equal(refundRenderCreditByKey("resv:job_b:1"), "refunded");
    assert.equal(refundRenderCreditByKey("resv:job_b:1"), "already_refunded");
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 1);
    const deadKey = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_b:1" });
    assert.equal(deadKey.reserved, false);
    assert.equal(deadKey.alreadyExists, false);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 1);

    const byok = reserveRenderCreditByKey({
      ...base,
      reservationKey: "resv:job_byok:1",
      source: "byok",
      effectiveCap: 0,
    });
    assert.equal(byok.reserved, true);
    assert.equal(getTodayRenderUsage(user.id).byokCount, 1);
    const fresh = reserveRenderCreditByKey({ ...base, reservationKey: "resv:job_d:1" });
    assert.equal(fresh.reserved, true);
    assert.equal(fresh.usedAfter, 2);

    const reserved = listReservedRenderCredits(100);
    assert.deepEqual(
      reserved.map((r) => r.reservationKey).sort(),
      ["resv:job_byok:1", "resv:job_d:1"]
    );
    assert.equal(pruneResolvedRenderCredits(Date.now() + 60_000), 2);
    assert.equal(listReservedRenderCredits(100).length, 2);

    const db = getUsersDb();
    db.prepare(
      `INSERT INTO render_credit_reservations (
         reservation_key, user_id, user_slug, job_id, triplet_index,
         source, usage_date, status, created_at_ms, updated_at_ms, resolved_at_ms
       ) VALUES (?, ?, ?, ?, NULL, 'shared', ?, 'reserved', ?, ?, NULL)`
    ).run("resv:stale:1", user.id, "alice", "job_stale", "2020-01-01", Date.now(), Date.now());
    db.prepare(
      `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, '2020-01-01', 1, 0)`
    ).run(user.id);
    assert.equal(refundRenderCreditByKey("resv:stale:1"), "refunded_stale");
    const staleUsage = db
      .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = '2020-01-01'")
      .get(user.id) as { shared_count: number };
    assert.equal(Number(staleUsage.shared_count), 1);
    assert.equal(getTodayRenderUsage(user.id).sharedCount, 2);
    assert.equal(
      (db.prepare("SELECT status FROM render_credit_reservations WHERE reservation_key = ?").get(
        "resv:stale:1"
      ) as { status: string }).status,
      "refunded"
    );
    assert.equal(today.length, 10);
  });
});

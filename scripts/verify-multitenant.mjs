#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const REAL_DATA_DIR = path.join(REPO_ROOT, "data");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
const NEXT_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "next");
const MIGRATE_SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-to-multiuser.mjs");

function copyDirRecursive(srcDir, dstDir, skipNames = new Set()) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst, skipNames);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("Could not allocate ephemeral port"));
      });
    });
  });
}

function extractSessionCookie(res) {
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of cookies) {
    const first = c.split(";")[0];
    if (first.startsWith("heimdall_session=")) {
      return first;
    }
  }
  const single = res.headers.get("set-cookie");
  if (single && single.includes("heimdall_session=")) {
    return single.split(";")[0].trim();
  }
  return null;
}

async function waitForServer(baseUrl, child, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Next server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/auth/me`, { redirect: "manual" });
      if (res.status === 401 || res.status === 200) {
        return;
      }
    } catch {
      // retry until bound
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Next server at ${baseUrl}`);
}

function runMediaStoreUnitChecks(tmpRoot) {
  const compileOut = path.join(tmpRoot, "unit-dist");
  fs.mkdirSync(compileOut, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRoot, "node_modules"), "dir");

  execFileSync(
    TSC_BIN,
    [
      "--module",
      "commonjs",
      "--moduleResolution",
      "node",
      "--target",
      "ES2022",
      "--lib",
      "dom,dom.iterable,esnext",
      "--esModuleInterop",
      "--resolveJsonModule",
      "--skipLibCheck",
      "--strict",
      "--outDir",
      compileOut,
      path.join(REPO_ROOT, "src/lib/media-store.ts"),
    ],
    { cwd: REPO_ROOT, stdio: "pipe" }
  );

  const require = createRequire(import.meta.url);
  const libDir = fs.existsSync(path.join(compileOut, "src/lib/media-store.js"))
    ? path.join(compileOut, "src/lib")
    : compileOut;
  const mediaMod = require(path.join(libDir, "media-store.js"));

  // 1. ByteCappedLruCache eviction & recency refresh
  const cache = new mediaMod.ByteCappedLruCache(1024 * 1024); // 1 MiB cap
  const chunk = Buffer.alloc(450 * 1024, 1);
  cache.set("k1", { buffer: chunk, contentType: "image/webp", etag: 'W/"1"' });
  cache.set("k2", { buffer: chunk, contentType: "image/webp", etag: 'W/"2"' });
  assert.ok(cache.get("k1"), "k1 should be present and refreshed to most-recently-used");
  cache.set("k3", { buffer: chunk, contentType: "image/webp", etag: 'W/"3"' });
  assert.ok(cache.get("k1"), "refreshed k1 should survive insertion of k3");
  assert.equal(cache.get("k2"), null, "least-recently-used k2 should be evicted at 1 MiB cap");
  assert.ok(cache.get("k3"), "k3 should be cached");
  assert.ok(cache.getStats().bytes <= 1024 * 1024, "total bytes must not exceed cap");

  // 2. normalizeMediaRelPath traversal & malformed path rejection
  assert.equal(
    mediaMod.normalizeMediaRelPath("garments//cards/test.webp"),
    "garments/cards/test.webp"
  );
  for (const bad of [
    "",
    "../secret.txt",
    "garments/../magio/ref.jpg",
    "a\\b.webp",
    "/abs/path.webp",
    "bad\0.webp",
    "..",
  ]) {
    assert.throws(
      () => mediaMod.normalizeMediaRelPath(bad),
      mediaMod.MediaPathError,
      `Expected MediaPathError for ${JSON.stringify(bad)}`
    );
  }

  console.log("[PASS] MediaStore unit checks (ByteCappedLruCache + path traversal guard)");
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-mt-verify-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const testAdminPw = "MagioVerifyPass!2026";
  let server = null;
  let serverLogs = "";

  try {
    runMediaStoreUnitChecks(tmpRoot);

    if (!fs.existsSync(path.join(REPO_ROOT, ".next", "BUILD_ID"))) {
      throw new Error("Next.js production build (.next) not found. Run `npm run build` first.");
    }

    // Copy real ./data cleanly (excluding cache & logs) so live data is completely untouched
    copyDirRecursive(
      REAL_DATA_DIR,
      tmpDataDir,
      new Set([
        "cache",
        "logs",
        "wardrobe.db-wal",
        "wardrobe.db-shm",
        "users.db-wal",
        "users.db-shm",
        "jobs.db-wal",
        "jobs.db-shm",
      ])
    );

    // Run migrate-to-multiuser twice on temp data to verify both migration & idempotency
    const migrateEnv = { ...process.env, TMPDIR: tmpRoot };
    execFileSync(
      "node",
      [
        MIGRATE_SCRIPT,
        "--data-dir",
        tmpDataDir,
        "--admin-password",
        testAdminPw,
        "--reset-admin-password",
        "--skip-r2-sync",
      ],
      { cwd: REPO_ROOT, env: migrateEnv, stdio: "pipe" }
    );
    execFileSync(
      "node",
      [MIGRATE_SCRIPT, "--data-dir", tmpDataDir, "--skip-r2-sync"],
      { cwd: REPO_ROOT, env: migrateEnv, stdio: "pipe" }
    );

    // Switch temp global_config.json driver to 'local' so tests stay completely offline
    const globalCfgPath = path.join(tmpDataDir, "system", "global_config.json");
    const globalCfg = JSON.parse(fs.readFileSync(globalCfgPath, "utf8"));
    globalCfg.mediaStore.driver = "local";
    fs.writeFileSync(globalCfgPath, JSON.stringify(globalCfg, null, 2), "utf8");

    console.log("[PASS] Temp multi-user migration & idempotent re-run");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(NEXT_BIN, ["start", "-p", String(port), "-H", "127.0.0.1"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HEIMDALL_DATA_DIR: tmpDataDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout.on("data", (d) => {
      serverLogs += d.toString();
    });
    server.stderr.on("data", (d) => {
      serverLogs += d.toString();
    });

    await waitForServer(baseUrl, server);

    // A. Unauthenticated checks
    const rootRes = await fetch(`${baseUrl}/`, { redirect: "manual" });
    assert.ok(
      rootRes.status === 307 || rootRes.status === 302,
      `Expected redirect for unauth GET /, got ${rootRes.status}`
    );
    assert.ok(
      (rootRes.headers.get("location") || "").includes("/login"),
      `Expected / redirect location to include /login, got ${rootRes.headers.get("location")}`
    );

    for (const p of ["/api/state", "/api/media/reference/profile_ref.jpg", "/api/admin"]) {
      const r = await fetch(`${baseUrl}${p}`);
      assert.equal(r.status, 401, `Expected 401 for unauth GET ${p}, got ${r.status}`);
    }
    console.log("[PASS] Unauthenticated middleware & API 401 enforcement");

    // B. Magio login (verifying Secure cookie behind Cloudflare Tunnel X-Forwarded-Proto: https)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        "CF-Connecting-IP": "198.51.100.10",
      },
      body: JSON.stringify({ username: "magio", password: testAdminPw }),
    });
    assert.equal(loginRes.status, 200, "Magio login must succeed");
    const rawSetCookie = (loginRes.headers.getSetCookie?.() || []).join("; ");
    assert.ok(rawSetCookie.includes("HttpOnly"), "Session cookie must be HttpOnly");
    assert.ok(rawSetCookie.includes("SameSite=Lax"), "Session cookie must be SameSite=Lax");
    assert.ok(
      rawSetCookie.includes("Secure"),
      "Session cookie must include Secure when X-Forwarded-Proto: https is set"
    );
    const magioCookie = extractSessionCookie(loginRes);
    assert.ok(magioCookie, "Missing Magio session cookie");

    // C. Magio tenant state & media ETag/304 check
    const magioStateRes = await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(magioStateRes.status, 200);
    const magioState = await magioStateRes.json();
    assert.equal(magioState.currentUser?.slug, "magio");
    assert.equal(magioState.currentUser?.role, "admin");
    assert.equal(magioState.garments?.length, 133, "Magio should retain exact 133 garments");

    const mediaRes = await fetch(`${baseUrl}/api/media/reference/profile_ref.jpg`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(mediaRes.status, 200, "Magio profile_ref.jpg should return 200");
    assert.ok(
      (mediaRes.headers.get("cache-control") || "").includes("private"),
      "Media Cache-Control must include private"
    );
    const etag = mediaRes.headers.get("etag");
    assert.ok(etag, "Media response must include ETag");

    const media304Res = await fetch(`${baseUrl}/api/media/reference/profile_ref.jpg`, {
      headers: { Cookie: magioCookie, "If-None-Match": etag },
    });
    assert.equal(media304Res.status, 304, "Expected 304 on matching If-None-Match");
    console.log("[PASS] Magio login, Secure cookie, 133-garment state & private ETag/304 media");

    // D. Mint invite + Alice onboarding with womenswear pack
    const mintRes = await fetch(`${baseUrl}/api/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: magioCookie },
      body: JSON.stringify({
        action: "create_invite",
        label: "Alice Test",
        dailyRenderQuota: 7,
        expiresHours: 24,
      }),
    });
    assert.equal(mintRes.status, 200);
    const mintJson = await mintRes.json();
    assert.ok(mintJson.rawCode, "Invite rawCode missing");

    const inspectRes = await fetch(
      `${baseUrl}/api/auth/invite-info?code=${encodeURIComponent(mintJson.rawCode)}`
    );
    assert.equal(inspectRes.status, 200);
    const inspectJson = await inspectRes.json();
    assert.equal(inspectJson.valid, true);

    const alicePw = "AlicePass!2026";
    const redeemRes = await fetch(`${baseUrl}/api/auth/redeem-invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: mintJson.rawCode,
        slug: "alice",
        displayName: "Alice",
        password: alicePw,
        stylePack: "womenswear",
        location: {
          city: "London, UK",
          lat: 51.5072,
          lon: -0.1276,
          timezone: "Europe/London",
        },
      }),
    });
    assert.equal(redeemRes.status, 201, "Invite redemption must return 201");
    const aliceCookie = extractSessionCookie(redeemRes);
    assert.ok(aliceCookie, "Missing Alice session cookie");

    // Second redemption of same single-use invite must fail
    const dupRedeemRes = await fetch(`${baseUrl}/api/auth/redeem-invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: mintJson.rawCode,
        slug: "bob",
        displayName: "Bob",
        password: "BobPass!2026",
        stylePack: "menswear",
      }),
    });
    assert.ok(
      dupRedeemRes.status === 400 || dupRedeemRes.status === 409,
      `Duplicate invite redemption must fail (got ${dupRedeemRes.status})`
    );
    console.log("[PASS] Single-use invite mint, Alice womenswear onboarding & replay rejection");

    // E. Strict cross-tenant & RBAC isolation for Alice
    const aliceStateRes = await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceStateRes.status, 200);
    const aliceState = await aliceStateRes.json();
    assert.equal(aliceState.currentUser?.slug, "alice");
    assert.equal(aliceState.currentUser?.role, "member");
    assert.equal(aliceState.garments?.length, 0, "Alice must start with 0 garments");
    assert.equal(
      aliceState.config?.userProfile?.stylePack,
      "womenswear",
      "Alice stylePack must be womenswear"
    );

    const aliceRefRes = await fetch(`${baseUrl}/api/media/reference/profile_ref.jpg`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceRefRes.status, 404, "Alice cannot read Magio's profile_ref.jpg");

    const aliceTravRes = await fetch(
      `${baseUrl}/api/media/..%2Fmagio%2Freference%2Fprofile_ref.jpg`,
      { headers: { Cookie: aliceCookie } }
    );
    assert.ok(
      aliceTravRes.status === 403 || aliceTravRes.status === 404,
      `Encoded traversal must be blocked (got ${aliceTravRes.status})`
    );

    const aliceAdminRes = await fetch(`${baseUrl}/api/admin`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceAdminRes.status, 403, "Non-admin /api/admin must return 403");

    const aliceAgyRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "flush_bake_queue_to_antigravity" }),
    });
    assert.equal(aliceAgyRes.status, 403, "Non-admin Antigravity flush must return 403");

    const aliceLogsRes = await fetch(`${baseUrl}/api/logs`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceLogsRes.status, 200);
    const aliceLogs = await aliceLogsRes.json();
    const leakedEntries = (aliceLogs.entries || []).filter((e) => e.userSlug === "magio");
    assert.equal(leakedEntries.length, 0, "Alice's /api/logs must contain zero Magio entries");
    console.log("[PASS] Cross-tenant DB, media, traversal, admin RBAC & log isolation");

    // E2. Tenant likeness reference photo upload, cross-tenant isolation & delete
    const validPng = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex"
    );
    const badPhotoForm = new FormData();
    badPhotoForm.append("file", new Blob([Buffer.from("not-an-image-payload-12345")]), "bad.jpg");
    const badPhotoRes = await fetch(`${baseUrl}/api/profile/photo`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
      body: badPhotoForm,
    });
    assert.equal(badPhotoRes.status, 400, "Invalid likeness photo magic bytes must return 400");

    const goodPhotoForm = new FormData();
    goodPhotoForm.append("file", new Blob([validPng], { type: "image/png" }), "selfie.png");
    const goodPhotoRes = await fetch(`${baseUrl}/api/profile/photo`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
      body: goodPhotoForm,
    });
    assert.equal(goodPhotoRes.status, 200, "Valid likeness PNG upload must return 200");
    const goodPhotoJson = await goodPhotoRes.json();
    assert.equal(goodPhotoJson.relPath, "reference/profile_ref.png");

    const aliceOwnRefRes = await fetch(`${baseUrl}${goodPhotoJson.profileRefUrl}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceOwnRefRes.status, 200, "Alice can fetch her uploaded likeness photo");

    const magioReadAlicePngRes = await fetch(`${baseUrl}${goodPhotoJson.profileRefUrl}`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(
      magioReadAlicePngRes.status,
      404,
      "Magio must not receive Alice's reference/profile_ref.png"
    );
    const magioOriginalRefRes = await fetch(`${baseUrl}/api/media/reference/profile_ref.jpg`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(magioOriginalRefRes.status, 200, "Magio's own profile_ref.jpg must remain intact");

    const delPhotoRes = await fetch(`${baseUrl}/api/profile/photo`, {
      method: "DELETE",
      headers: { Cookie: aliceCookie },
    });
    assert.equal(delPhotoRes.status, 200, "DELETE /api/profile/photo must return 200");
    const aliceAfterDelRes = await fetch(`${baseUrl}${goodPhotoJson.profileRefUrl}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceAfterDelRes.status, 404, "Deleted likeness photo must return 404");
    console.log("[PASS] Tenant likeness photo upload, magic-byte validation, isolation & delete");

    // E3. SSRF / shared-key probe blocking & admin policy cascade
    assert.equal(
      aliceState.config?.integrations?.imageGen?.baseUrl,
      "",
      "Non-admin /api/state must strip internal imageGen.baseUrl"
    );
    assert.equal(
      aliceState.config?.logging?.opensearch?.url,
      "",
      "Non-admin /api/state must strip internal opensearch.url"
    );

    const aliceUpdateIntegRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        action: "update_config",
        configPatch: {
          userProfile: { referencePhotoPath: "../magio/reference/profile_ref.jpg" },
          integrations: {
            directImgenMode: "antigravity_direct",
            imageGen: {
              provider: "cli_proxy_api",
              baseUrl: "http://169.254.169.254/latest",
              protocol: "openai_chat",
            },
          },
        },
      }),
    });
    assert.equal(aliceUpdateIntegRes.status, 200);
    const aliceUpdJson = await aliceUpdateIntegRes.json();
    assert.notEqual(
      aliceUpdJson.config?.userProfile?.referencePhotoPath,
      "../magio/reference/profile_ref.jpg",
      "update_config must strip referencePhotoPath"
    );
    assert.notEqual(
      aliceUpdJson.config?.integrations?.directImgenMode,
      "antigravity_direct",
      "update_config must coerce non-admin antigravity_direct"
    );
    assert.notEqual(
      aliceUpdJson.config?.integrations?.imageGen?.baseUrl,
      "http://169.254.169.254/latest",
      "update_config must strip non-admin imageGen.baseUrl"
    );
    assert.notEqual(
      aliceUpdJson.config?.integrations?.imageGen?.provider,
      "cli_proxy_api",
      "update_config must strip non-admin imageGen.provider"
    );

    const aliceSaveProxyKeyRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "save_api_key", keyType: "cli_proxy", apiKey: "secret" }),
    });
    assert.equal(aliceSaveProxyKeyRes.status, 403, "Non-admin cli_proxy BYOK key must return 403");

    const aliceSsrfProbeRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        action: "probe_image_gateway",
        override: { provider: "cli_proxy_api", baseUrl: "http://169.254.169.254/" },
      }),
    });
    assert.equal(aliceSsrfProbeRes.status, 403, "Non-admin custom gateway probe must return 403");

    const aliceNoByokProbeRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "probe_image_gateway" }),
    });
    assert.equal(aliceNoByokProbeRes.status, 400, "Probe without personal BYOK Gemini key must return 400");

    // Admin policy cascade: disable live shared generation & change shared model
    const adminPolicyRes = await fetch(`${baseUrl}/api/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: magioCookie },
      body: JSON.stringify({
        action: "update_global_policies",
        policies: { allowLiveLookbookGeneration: false },
      }),
    });
    assert.equal(adminPolicyRes.status, 200);

    const adminModelRes = await fetch(`${baseUrl}/api/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: magioCookie },
      body: JSON.stringify({
        action: "update_global_image_gen",
        imageGen: { model: "gemini-2.5-flash-image" },
      }),
    });
    assert.equal(adminModelRes.status, 200);

    const alicePolicyStateRes = await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(alicePolicyStateRes.status, 200);
    const alicePolicyState = await alicePolicyStateRes.json();
    assert.equal(alicePolicyState.instancePolicy?.allowLiveLookbookGeneration, false);
    assert.equal(alicePolicyState.instancePolicy?.sharedModel, "gemini-2.5-flash-image");

    // Upload minimal shirt/trousers/footwear for Alice to verify direct_render_outfit honors admin policy
    const uploadPiece = async (name, category, subcategory) => {
      const f = new FormData();
      f.append("file", new Blob([validPng], { type: "image/png" }), `${category}.png`);
      f.append("name", name);
      f.append("category", category);
      f.append("subcategory", subcategory);
      const r = await fetch(`${baseUrl}/api/upload`, {
        method: "POST",
        headers: { Cookie: aliceCookie },
        body: f,
      });
      assert.equal(r.status, 200);
      return (await r.json()).id;
    };
    const shirtId = await uploadPiece("Alice White Shirt", "shirt", "dress_shirt");
    const trouserId = await uploadPiece("Alice Navy Trousers", "trousers", "wool_trousers");
    const shoeId = await uploadPiece("Alice Loafers", "footwear", "loafers");

    const blockedRenderRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        action: "direct_render_outfit",
        dayMode: "office_smart",
        slotIds: { baseTop: shirtId, trousers: trouserId, footwear: shoeId },
      }),
    });
    const blockedRenderJson = await blockedRenderRes.json();
    assert.equal(blockedRenderJson.ok, false);
    assert.ok(
      String(blockedRenderJson.reason || "").includes("administrator"),
      `Expected admin policy block reason, got: ${blockedRenderJson.reason}`
    );
    console.log("[PASS] SSRF/key-probe hardening & admin policy cascade verification");

    // F. Rate limit enforcement behind CF-Connecting-IP (15 allowed, 16th -> 429)
    let got429 = false;
    for (let i = 1; i <= 16; i++) {
      const rlRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({ username: "magio", password: "wrong-password-test" }),
      });
      if (rlRes.status === 429) {
        got429 = true;
        assert.ok(rlRes.headers.get("retry-after"), "429 must include Retry-After header");
        break;
      }
      assert.equal(rlRes.status, 401, `Attempt ${i} should return 401 before rate limit`);
    }
    assert.ok(got429, "Expected HTTP 429 after exceeding 15 failed login attempts per IP");
    console.log("[PASS] CF-Connecting-IP login rate limit enforcement (429 + Retry-After)");
  } catch (err) {
    if (serverLogs) {
      console.error("--- Next.js test server output ---\n" + serverLogs.slice(-3000));
    }
    throw err;
  } finally {
    if (server && server.exitCode === null) {
      server.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 400));
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});

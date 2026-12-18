#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const REAL_DATA_DIR = path.join(REPO_ROOT, "data");
const WORKER_DIR = path.join(REPO_ROOT, "services", "enrichment-worker");
const NEXT_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "next");
const MIGRATE_SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-to-multiuser.mjs");
const PYTHON_BIN = process.env.HEIMDALL_PYTHON_BIN || "/tmp/heimdall-worker-venv/bin/python3";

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
        else reject(new Error("Could not allocate port"));
      });
    });
  });
}

function extractSessionCookie(res) {
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of cookies) {
    const first = c.split(";")[0];
    if (first.startsWith("heimdall_session=")) return first;
  }
  const single = res.headers.get("set-cookie");
  if (single && single.includes("heimdall_session=")) return single.split(";")[0].trim();
  return null;
}

async function waitForHttp(url, child, name, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${name} exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url, { redirect: "manual" });
      if (res.status > 0) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${name} at ${url}`);
}

function generateFixturesWithPython(outDir) {
  const pyCode = `
import io, os
from PIL import Image, ImageDraw

out = ${JSON.stringify(outDir)}
os.makedirs(out, exist_ok=True)

def make_garment(fname, color, bg=(240, 240, 238)):
    im = Image.new("RGB", (600, 800), bg)
    d = ImageDraw.Draw(im)
    d.rectangle([150, 120, 450, 700], fill=color)
    im.save(os.path.join(out, fname), format="JPEG", quality=92)

make_garment("selfie.jpg", (185, 138, 112))
make_garment("dress_navy.jpg", (28, 40, 70))
make_garment("dress_emerald.jpg", (26, 78, 56))
make_garment("blouse_ecru.jpg", (226, 218, 204), bg=(40, 42, 48))
make_garment("skirt_black.jpg", (24, 24, 28))
make_garment("trousers_grey.jpg", (118, 122, 128))
make_garment("blazer_camel.jpg", (176, 136, 92))
make_garment("boots_black.jpg", (20, 22, 26))
make_garment("sneakers_white.jpg", (244, 244, 246), bg=(40, 42, 48))

# 1920x1080 3-panel triptych with textured panels and crisp #FFFFFF vertical dividers at x=634..646 and x=1274..1286
trip = Image.new("RGB", (1920, 1080), (236, 235, 230))
td = ImageDraw.Draw(trip)
for idx, (x0, x1, col) in enumerate([(0, 634, (36, 52, 82)), (646, 1274, (82, 54, 46)), (1286, 1920, (38, 72, 58))]):
    cx = (x0 + x1) // 2
    td.ellipse([cx - 46, 70, cx + 46, 170], fill=(195, 148, 122))
    td.rectangle([cx - 115, 180, cx + 115, 860], fill=col)
    for y in range(210, 840, 36):
        td.line([(cx - 105, y), (cx + 105, y)], fill=(210, 210, 214), width=3)
    td.rectangle([cx - 85, 865, cx + 85, 1025], fill=(22, 22, 26))
td.rectangle([634, 0, 646, 1080], fill=(255, 255, 255))
td.rectangle([1274, 0, 1286, 1080], fill=(255, 255, 255))
trip.save(os.path.join(out, "mock_triptych_1920x1080.png"), format="PNG")
`;
  execFileSync(PYTHON_BIN, ["-c", pyCode], { stdio: "pipe" });
}

async function uploadGarment(baseUrl, cookie, fixturesDir, spec) {
  const bytes = fs.readFileSync(path.join(fixturesDir, spec.file));
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: "image/jpeg" }), spec.file);
  fd.append("name", spec.name);
  fd.append("category", spec.category);
  fd.append("colorFamily", spec.colorFamily);
  fd.append("runCutout", "1");
  fd.append("autoTag", "0");
  fd.append("costEur", "140");

  const res = await fetch(`${baseUrl}/api/upload`, {
    method: "POST",
    headers: { Cookie: cookie },
    body: fd,
  });
  assert.equal(res.status, 200, `Upload failed for ${spec.name}`);
  const json = await res.json();
  assert.equal(json.ok, true);

  if (spec.patch) {
    const pRes = await fetch(`${baseUrl}/api/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ action: "update_garment", id: json.garment.id, patch: spec.patch }),
    });
    assert.equal(pRes.status, 200);
  }
  return json.garment.id;
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-triptych-test-"));
  const tempData = path.join(tmpRoot, "data");
  const fixturesDir = path.join(tmpRoot, "fixtures");
  console.log(`[verify-triptych] Isolated workspace data: ${tempData}`);

  generateFixturesWithPython(fixturesDir);
  const mockTriptychB64 = fs
    .readFileSync(path.join(fixturesDir, "mock_triptych_1920x1080.png"))
    .toString("base64");

  // Copy real ./data into isolated temp directory (never touching live ./data or live R2)
  const isAlreadyMulti = fs.existsSync(path.join(REAL_DATA_DIR, "system", "users.db"));
  copyDirRecursive(
    REAL_DATA_DIR,
    tempData,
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

  const testAdminPw = "MagioTriptychTest!2026";
  execFileSync(
    process.execPath,
    [
      MIGRATE_SCRIPT,
      "--data-dir",
      tempData,
      "--admin-password",
      testAdminPw,
      "--reset-admin-password",
      "--skip-r2-sync",
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, TMPDIR: tmpRoot },
      stdio: "pipe",
    }
  );
  assert.ok(isAlreadyMulti || fs.existsSync(path.join(tempData, "system", "users.db")));

  // Mock 16:9 CLIProxyAPI gateway server with request inspection + controllable failure injection
  let failNextGatewayCall = false;
  let gatewayCalls = 0;
  const seenRequests = [];
  const gatewayPort = await getFreePort();
  const mockGateway = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      gatewayCalls += 1;
      const parsed = JSON.parse(raw || "{}");
      const parts = parsed?.contents?.[0]?.parts || [];
      const inlineImages = parts.filter((p) => p.inlineData);
      const textPart = parts.find((p) => typeof p.text === "string")?.text || "";
      const aspectRatio = parsed?.generationConfig?.imageConfig?.aspectRatio;
      const imageSize = parsed?.generationConfig?.imageConfig?.imageSize;
      seenRequests.push({
        url: req.url,
        imageCount: inlineImages.length,
        aspectRatio,
        imageSize,
        promptLength: textPart.length,
      });

      // Small async delay so parallel CAS burst requests overlap in flight!
      await new Promise((r) => setTimeout(r, 180));

      if (failNextGatewayCall) {
        failNextGatewayCall = false;
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Simulated upstream gateway 502 outage" } }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: mockTriptychB64,
                    },
                  },
                ],
              },
            },
          ],
        })
      );
    });
  });
  await new Promise((resolve) => mockGateway.listen(gatewayPort, "127.0.0.1", resolve));

  // Configure temp global_config to use local MediaStore + our mock 16:9 CLIProxyAPI gateway
  const globalCfgPath = path.join(tempData, "system", "global_config.json");
  const globalCfg = JSON.parse(fs.readFileSync(globalCfgPath, "utf8"));
  globalCfg.mediaStore.driver = "local";
  globalCfg.policies.allowLiveLookbookGeneration = true;
  globalCfg.policies.allowUserByok = true;
  globalCfg.integrations.imageGen = {
    provider: "cli_proxy_api",
    baseUrl: `http://127.0.0.1:${gatewayPort}`,
    protocol: "gemini_v1beta",
    model: "gemini-3-pro-image-preview",
    aspectRatio: "9:16",
    timeoutMs: 30000,
  };
  fs.writeFileSync(globalCfgPath, JSON.stringify(globalCfg, null, 2));

  const sysSecretsPath = path.join(tempData, "system", "secrets.local.json");
  fs.writeFileSync(
    sysSecretsPath,
    JSON.stringify({ cliProxyApiKey: "mock-shared-proxy-key" }, null, 2),
    { mode: 0o600 }
  );

  const workerPort = await getFreePort();
  const nextPort = await getFreePort();
  const workerUrl = `http://127.0.0.1:${workerPort}`;
  const baseUrl = `http://127.0.0.1:${nextPort}`;

  let workerProc = null;
  let nextProc = null;
  let logs = "";

  try {
    workerProc = spawn(
      PYTHON_BIN,
      ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", String(workerPort)],
      {
        cwd: WORKER_DIR,
        env: { ...process.env, DISABLE_ONNX: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    workerProc.stdout.on("data", (d) => {
      logs += `[worker] ${d.toString()}`;
    });
    workerProc.stderr.on("data", (d) => {
      logs += `[worker] ${d.toString()}`;
    });
    await waitForHttp(`${workerUrl}/health`, workerProc, "enrichment-worker");

    nextProc = spawn(NEXT_BIN, ["start", "-H", "127.0.0.1", "-p", String(nextPort)], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HEIMDALL_DATA_DIR: tempData,
        HEIMDALL_ENRICHMENT_WORKER_URL: workerUrl,
        NODE_OPTIONS: "--no-warnings",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    nextProc.stdout.on("data", (d) => {
      logs += `[next] ${d.toString()}`;
    });
    nextProc.stderr.on("data", (d) => {
      logs += `[next] ${d.toString()}`;
    });
    await waitForHttp(`${baseUrl}/api/auth/me`, nextProc, "next-start", 25000);

    // 1. Login as Magio & invite Alice (womenswear, dailyRenderQuota = 2)
    const magioLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "magio", password: testAdminPw }),
    });
    assert.equal(magioLogin.status, 200);
    const magioCookie = extractSessionCookie(magioLogin);
    assert.ok(magioCookie);

    const mintRes = await fetch(`${baseUrl}/api/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: magioCookie },
      body: JSON.stringify({ action: "create_invite", label: "Alice Phase 4", dailyRenderQuota: 2 }),
    });
    const mintJson = await mintRes.json();
    assert.ok(mintJson.rawCode);

    const redeemRes = await fetch(`${baseUrl}/api/auth/redeem-invite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: mintJson.rawCode,
        slug: "alice",
        displayName: "Alice",
        password: "AlicePhase4!2026",
        stylePack: "womenswear",
      }),
    });
    assert.equal(redeemRes.status, 201);
    const aliceCookie = extractSessionCookie(redeemRes);
    assert.ok(aliceCookie);

    // 2. Populate Alice's womenswear closet (dresses, skirt, blouse, trousers, blazer, boots, sneakers)
    const ids = {};
    ids.dressNavy = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "dress_navy.jpg",
      name: "Navy Tailored Midi Dress",
      category: "dress_jumpsuit",
      colorFamily: "navy",
      patch: { subcategory: "midi_dress", formality: 4, warmth: 3, officeFriendly: true },
    });
    ids.dressEmerald = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "dress_emerald.jpg",
      name: "Emerald Silk Slip Dress",
      category: "dress_jumpsuit",
      colorFamily: "green",
      patch: { subcategory: "slip_dress", fabric: "silk_satin", formality: 4, warmth: 2 },
    });
    ids.blouseEcru = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "blouse_ecru.jpg",
      name: "Ecru Silk Blouse",
      category: "shirt",
      colorFamily: "cream_stone",
      patch: { subcategory: "silk_blouse", fabric: "silk_crepe", formality: 4, warmth: 2 },
    });
    ids.skirtBlack = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "skirt_black.jpg",
      name: "Black Satin Midi Skirt",
      category: "skirt",
      colorFamily: "black",
      patch: { subcategory: "midi_skirt", fabric: "silk_satin", formality: 4, warmth: 2 },
    });
    ids.trousersGrey = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "trousers_grey.jpg",
      name: "Mid-Grey Tailored Wool Trousers",
      category: "trousers",
      colorFamily: "grey",
      patch: { subcategory: "tailored_trousers", formality: 4, warmth: 3 },
    });
    ids.blazerCamel = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "blazer_camel.jpg",
      name: "Camel Structured Wool Blazer",
      category: "blazer_suit",
      colorFamily: "tan_camel",
      patch: { subcategory: "blazer", formality: 4, warmth: 3 },
    });
    ids.bootsBlack = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "boots_black.jpg",
      name: "Black Calfskin Ankle Boots",
      category: "footwear",
      colorFamily: "black",
      patch: { subcategory: "ankle_boots", formality: 4, warmth: 3 },
    });
    ids.sneakersWhite = await uploadGarment(baseUrl, aliceCookie, fixturesDir, {
      file: "sneakers_white.jpg",
      name: "White Leather Court Sneakers",
      category: "footwear",
      colorFamily: "white",
      patch: { subcategory: "sneakers", formality: 2, warmth: 2 },
    });

    // 3. Likeness Gate Test: requiring profile_ref before selfie upload must reject cleanly with 0 credits charged
    const noRefRes = await fetch(`${baseUrl}/api/triptych`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "start", tripletCount: 1, useProfileRef: true, sync: true }),
    });
    assert.equal(noRefRes.status, 400, "Must gate triptych bake when profile_ref is missing");
    assert.equal(gatewayCalls, 0, "Zero upstream calls allowed when likeness gate blocks");

    // Upload Alice's likeness selfie via POST /api/profile/photo
    const selfieBytes = fs.readFileSync(path.join(fixturesDir, "selfie.jpg"));
    const selfieFd = new FormData();
    selfieFd.append("file", new Blob([selfieBytes], { type: "image/jpeg" }), "selfie.jpg");
    const selfieRes = await fetch(`${baseUrl}/api/profile/photo`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
      body: selfieFd,
    });
    assert.equal(selfieRes.status, 200);
    console.log("[PASS] Likeness reference gate & selfie upload");

    // 4. Upstream Gateway Failure Credit Refund Test
    failNextGatewayCall = true;
    const failBakeRes = await fetch(`${baseUrl}/api/triptych`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "start", tripletCount: 1, useProfileRef: true, sync: true }),
    });
    assert.equal(failBakeRes.status, 502, "Upstream 502 must surface 502");

    const postFailState = await (
      await fetch(`${baseUrl}/api/triptych?triplets=2`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.equal(
      postFailState.quota.usedShared,
      0,
      "Failed upstream gateway render MUST refund reserved credit back to 0"
    );
    console.log("[PASS] Atomic credit refund on upstream gateway failure");

    // 5. Parallel Multi-Tab Burst Test against Atomic SQLite CAS Reservation (dailyRenderQuota = 2)
    const burstResponses = await Promise.all([
      fetch(`${baseUrl}/api/triptych`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: aliceCookie },
        body: JSON.stringify({ action: "start", tripletCount: 1, useProfileRef: true, sync: true }),
      }),
      fetch(`${baseUrl}/api/triptych`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: aliceCookie },
        body: JSON.stringify({ action: "start", tripletCount: 1, useProfileRef: true, sync: true }),
      }),
      fetch(`${baseUrl}/api/triptych`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: aliceCookie },
        body: JSON.stringify({ action: "start", tripletCount: 1, useProfileRef: true, sync: true }),
      }),
    ]);

    const statuses = burstResponses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(
      statuses,
      [200, 200, 429],
      `Expected exactly two 200s and one 429 under parallel burst with quota=2, got ${statuses.join(",")}`
    );

    // Verify Visual Recipe multimodal payload & 16:9 / 2K config
    const lastReq = seenRequests[seenRequests.length - 1];
    assert.equal(lastReq.aspectRatio, "16:9", "Triptych gateway call must request 16:9 aspectRatio");
    assert.equal(lastReq.imageSize, "2K", "Triptych gateway call must request 2K output");

    const postBurstState = await (
      await fetch(`${baseUrl}/api/triptych?triplets=2`, { headers: { Cookie: aliceCookie } })
    ).json();
    assert.equal(postBurstState.quota.usedShared, 2, "Shared usage must cap strictly at 2/2");

    // Inspect generated 720x1280 WebP lookbooks & cross-tenant 404 isolation
    const completedJob = postBurstState.jobs.find((j) => j.status === "completed");
    assert.ok(completedJob, "Completed triptych job must be recorded");
    assert.equal(completedJob.generatedLookbooksCount, 3, "1 triptych credit must yield 3 lookbooks");
    const uniqueStarterIds = new Set(
      completedJob.triplets[0].panels.flatMap((p) => p.garmentIds)
    );
    assert.equal(
      lastReq.imageCount,
      1 + uniqueStarterIds.size,
      "Multimodal triptych call must send profile_ref plus deduplicated garment card images"
    );
    const sampleLookbookUrl = completedJob.triplets[0].panels[0].lookbookUrl;
    assert.ok(sampleLookbookUrl.startsWith("/api/media/lookbooks/trip_"));

    const aliceImgRes = await fetch(`${baseUrl}${sampleLookbookUrl}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceImgRes.status, 200);
    const imgBuf = Buffer.from(await aliceImgRes.arrayBuffer());
    assert.equal(imgBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(imgBuf.subarray(8, 12).toString("ascii"), "WEBP");

    const magioLeakRes = await fetch(`${baseUrl}${sampleLookbookUrl}`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(magioLeakRes.status, 404, "Magio must receive 404 on Alice's triptych lookbook");
    console.log("[PASS] Parallel burst atomic CAS quota cap (2/2), 2-image recipe sheet, 9:16 slicing & 404 isolation");

    // 6. Queue 3 outfits (including 1-piece dress & 2-piece skirt) -> raise quota -> Bake Top 3 Queued as Triptych
    await fetch(`${baseUrl}/api/admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: magioCookie },
      body: JSON.stringify({
        action: "update_user",
        userId: (
          await (await fetch(`${baseUrl}/api/admin`, { headers: { Cookie: magioCookie } })).json()
        ).users.find((u) => u.slug === "alice").id,
        dailyRenderQuota: 4,
      }),
    });

    const queuePayloads = [
      { baseTop: ids.dressNavy, footwear: ids.bootsBlack },
      { baseTop: ids.dressEmerald, blazer: ids.blazerCamel, footwear: ids.bootsBlack },
      { baseTop: ids.blouseEcru, trousers: ids.skirtBlack, footwear: ids.bootsBlack },
    ];
    for (const slotIds of queuePayloads) {
      const qRes = await fetch(`${baseUrl}/api/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: aliceCookie },
        body: JSON.stringify({ action: "queue_bake_lookbook", dayMode: "sharp_tailoring", slotIds }),
      });
      assert.equal(qRes.status, 200);
    }

    const qBakeRes = await fetch(`${baseUrl}/api/triptych`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "bake_queue_triplet", useProfileRef: false, sync: true }),
    });
    assert.equal(qBakeRes.status, 200, "Bake Queue 3-up triptych must succeed");
    const qBakeJson = await qBakeRes.json();
    assert.equal(qBakeJson.job.generatedLookbooksCount, 3);

    // Anonymous mannequin mode (useProfileRef: false) sends the 6 unique garment card images with no selfie
    assert.equal(
      seenRequests[seenRequests.length - 1].imageCount,
      6,
      "Anonymous mannequin mode must attach only the 6 unique garment card images (no selfie)"
    );
    assert.equal(seenRequests[seenRequests.length - 1].imageSize, "2K");

    const aliceFinal = await (
      await fetch(`${baseUrl}/api/state?mode=sharp_tailoring&includeWeek=0`, {
        headers: { Cookie: aliceCookie },
      })
    ).json();
    assert.equal(aliceFinal.bakeQueue.length, 0, "All 3 queued items must be dequeued upon triptych completion");
    assert.ok(aliceFinal.lookbooksCount >= 6, "Alice must have >= 6 registered full-body lookbooks");

    // 7. Verify Magio remains 100% untouched (133 garments, 142 lookbooks)
    const magioFinal = await (
      await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
        headers: { Cookie: magioCookie },
      })
    ).json();
    assert.equal(magioFinal.garments.length, 133, "Magio garment count must remain 133");
    assert.equal(magioFinal.lookbooksCount, 142, "Magio lookbooks count must remain 142");
    console.log("[PASS] Bake-queue 3-up batching, anonymous mannequin toggle & Magio invariance (133/142)");
    console.log("ALL TRIPTYCH BAKER VERIFICATION CHECKS PASSED.");
  } catch (err) {
    if (logs) {
      console.error("--- Triptych verification logs ---\n" + logs.slice(-4500));
    }
    throw err;
  } finally {
    mockGateway.close();
    if (nextProc && nextProc.exitCode === null) nextProc.kill("SIGTERM");
    if (workerProc && workerProc.exitCode === null) workerProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("TRIPTYCH VERIFICATION FAILED:", err);
  process.exit(1);
});

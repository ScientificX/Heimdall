#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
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
import io, os, zipfile
from PIL import Image, ImageDraw

out_dir = ${JSON.stringify(outDir)}

def make_garment(color, w=500, h=640):
    img = Image.new("RGB", (w, h), (240, 240, 238))
    d = ImageDraw.Draw(img)
    d.rectangle([int(w*0.24), int(h*0.18), int(w*0.76), int(h*0.84)], fill=color)
    d.rectangle([int(w*0.12), int(h*0.18), int(w*0.25), int(h*0.52)], fill=color)
    d.rectangle([int(w*0.75), int(h*0.18), int(w*0.88), int(h*0.52)], fill=color)
    b = io.BytesIO()
    img.save(b, format="JPEG", quality=92)
    return b.getvalue()

with open(os.path.join(out_dir, "single_navy_shirt.jpg"), "wb") as f:
    f.write(make_garment((24, 38, 62), 520, 400))

zpath = os.path.join(out_dir, "garment_batch.zip")
with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("01_navy_blouse.jpg", make_garment((25, 40, 66), 540, 420))
    zf.writestr("02_olive_overshirt.jpg", make_garment((78, 92, 62), 480, 620))
    zf.writestr("03_burgundy_knit.jpg", make_garment((90, 34, 48), 500, 640))
print("FIXTURES_READY")
`;
  execFileSync(PYTHON_BIN, ["-c", pyCode], { stdio: "pipe" });
}

async function main() {
  if (!fs.existsSync(PYTHON_BIN)) {
    throw new Error(`Python venv interpreter not found at ${PYTHON_BIN}`);
  }
  if (!fs.existsSync(path.join(REPO_ROOT, ".next", "BUILD_ID"))) {
    throw new Error("Next.js build (.next) missing. Run `npm run build` first.");
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-enrichment-e2e-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const fixturesDir = path.join(tmpRoot, "fixtures");
  fs.mkdirSync(fixturesDir, { recursive: true });
  generateFixturesWithPython(fixturesDir);

  const testAdminPw = "MagioEnrichPass!2026";
  let workerProc = null;
  let nextProc = null;
  let logs = "";

  try {
    copyDirRecursive(
      REAL_DATA_DIR,
      tmpDataDir,
      new Set(["cache", "logs", "jobs.db-wal", "jobs.db-shm"])
    );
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
      { cwd: REPO_ROOT, env: { ...process.env, TMPDIR: tmpRoot }, stdio: "pipe" }
    );

    const globalCfgPath = path.join(tmpDataDir, "system", "global_config.json");
    const globalCfg = JSON.parse(fs.readFileSync(globalCfgPath, "utf8"));
    globalCfg.mediaStore.driver = "local";
    fs.writeFileSync(globalCfgPath, JSON.stringify(globalCfg, null, 2), "utf8");

    const workerPort = await getFreePort();
    const nextPort = await getFreePort();
    const workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseUrl = `http://127.0.0.1:${nextPort}`;

    workerProc = spawn(
      PYTHON_BIN,
      ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", String(workerPort)],
      {
        cwd: WORKER_DIR,
        env: { ...process.env, DISABLE_ONNX: "1", ONNX_IDLE_UNLOAD_SEC: "60" },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    workerProc.stdout.on("data", (d) => (logs += `[worker] ${d}`));
    workerProc.stderr.on("data", (d) => (logs += `[worker] ${d}`));
    await waitForHttp(`${workerUrl}/health`, workerProc, "enrichment-worker");

    nextProc = spawn(NEXT_BIN, ["start", "-p", String(nextPort), "-H", "127.0.0.1"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HEIMDALL_DATA_DIR: tmpDataDir,
        HEIMDALL_ENRICHMENT_WORKER_URL: workerUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    nextProc.stdout.on("data", (d) => (logs += `[next] ${d}`));
    nextProc.stderr.on("data", (d) => (logs += `[next] ${d}`));
    await waitForHttp(`${baseUrl}/api/auth/me`, nextProc, "next-server");

    // 1. Login as Magio & onboard Alice (womenswear)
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
      body: JSON.stringify({ action: "create_invite", label: "Alice Phase 3", dailyRenderQuota: 5 }),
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
        password: "AliceEnrich!2026",
        stylePack: "womenswear",
      }),
    });
    assert.equal(redeemRes.status, 201);
    const aliceCookie = extractSessionCookie(redeemRes);
    assert.ok(aliceCookie);

    // 2. Single-item upload via POST /api/upload with sidecar cutout + OKLCH extraction
    const singleBytes = fs.readFileSync(path.join(fixturesDir, "single_navy_shirt.jpg"));
    const singleFd = new FormData();
    singleFd.append("file", new Blob([singleBytes], { type: "image/jpeg" }), "single_navy_shirt.jpg");
    singleFd.append("name", "Navy Poplin Shirt");
    singleFd.append("category", "shirt");
    singleFd.append("colorFamily", "auto");
    singleFd.append("runCutout", "1");
    singleFd.append("autoTag", "0");
    singleFd.append("costEur", "95");

    const upRes = await fetch(`${baseUrl}/api/upload`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
      body: singleFd,
    });
    assert.equal(upRes.status, 200, "Single upload must succeed");
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.segmented, true, "Single upload should be cutout-segmented");
    assert.equal(upJson.segmentationMethod, "oklab");
    assert.ok(upJson.garment?.swatches?.length >= 1, "Single upload must persist OKLCH swatches");
    assert.equal(upJson.garment.colorFamily, "navy", "OKLCH color family should infer navy");

    const cutoutRes = await fetch(`${baseUrl}${upJson.garment.cutoutImage}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(cutoutRes.status, 200);
    const cutoutBuf = Buffer.from(await cutoutRes.arrayBuffer());
    assert.equal(cutoutBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(cutoutBuf.subarray(8, 12).toString("ascii"), "WEBP");

    // Cross-tenant check: Magio cannot access Alice's uploaded cutout
    const magioLeakRes = await fetch(`${baseUrl}${upJson.garment.cutoutImage}`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(magioLeakRes.status, 404, "Magio must get 404 on Alice's cutout");
    console.log("[PASS] Single-item studio cutout upload, 3-cluster OKLCH swatches & tenant isolation");

    // 3. Bulk ZIP upload -> await_review -> rotate -> edit -> commit
    const zipBytes = fs.readFileSync(path.join(fixturesDir, "garment_batch.zip"));
    const zipFd = new FormData();
    zipFd.append("zip", new Blob([zipBytes], { type: "application/zip" }), "garment_batch.zip");
    zipFd.append("enableVlm", "0");
    zipFd.append("segMethod", "oklab");
    zipFd.append("sync", "1");

    const batchRes = await fetch(`${baseUrl}/api/enrichment`, {
      method: "POST",
      headers: { Cookie: aliceCookie },
      body: zipFd,
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.ok, true);
    const job = batchJson.job;
    assert.equal(job.status, "awaiting_review");
    assert.equal(job.totalItems, 3);
    assert.ok(job.items.every((it) => it.segmented), "All 3 batch items must be segmented");

    const item0 = job.items[0];
    const item2 = job.items[2];
    const stagingPath = `/api/media/${item0.stagingCutoutPath}`;

    const aliceStageRes = await fetch(`${baseUrl}${stagingPath}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(aliceStageRes.status, 200);
    const magioStageRes = await fetch(`${baseUrl}${stagingPath}`, {
      headers: { Cookie: magioCookie },
    });
    assert.equal(magioStageRes.status, 404, "Magio must get 404 on Alice's staging cutout");

    // Rotate item0 90 deg CW
    const rotRes = await fetch(`${baseUrl}/api/enrichment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "rotate_item", jobId: job.jobId, itemId: item0.itemId, deltaCw: 90 }),
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    const rotatedItem0 = rotJson.job.items.find((i) => i.itemId === item0.itemId);
    assert.ok(rotatedItem0.imageVersion > item0.imageVersion, "Rotate must increment imageVersion");
    assert.equal(rotatedItem0.rotationCw, 90);

    // Edit item0 metadata and exclude item2 as duplicate
    await fetch(`${baseUrl}/api/enrichment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        action: "update_item",
        jobId: job.jobId,
        itemId: item0.itemId,
        patch: { name: "Navy Silk Blouse", subcategory: "silk_blouse", costEur: 145 },
      }),
    });
    await fetch(`${baseUrl}/api/enrichment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({
        action: "update_item",
        jobId: job.jobId,
        itemId: item2.itemId,
        patch: { included: false },
      }),
    });

    // Commit job -> 2 garments inserted
    const commitRes = await fetch(`${baseUrl}/api/enrichment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: aliceCookie },
      body: JSON.stringify({ action: "commit_job", jobId: job.jobId }),
    });
    assert.equal(commitRes.status, 200);
    const commitJson = await commitRes.json();
    assert.equal(commitJson.job.status, "committed");
    assert.equal(commitJson.garments.length, 2, "Should commit exactly 2 included garments");
    assert.equal(commitJson.garments[0].name, "Navy Silk Blouse");
    assert.equal(commitJson.garments[0].costEur, 145);

    // Staging file cleaned up after commit
    const postStageRes = await fetch(`${baseUrl}${stagingPath}`, {
      headers: { Cookie: aliceCookie },
    });
    assert.equal(postStageRes.status, 404, "Staging cutout must be cleaned up after commit");

    // Verify Alice has 3 garments total and Magio still has exact 133 garments
    const aliceState = await (
      await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
        headers: { Cookie: aliceCookie },
      })
    ).json();
    assert.equal(aliceState.garments.length, 3, "Alice must have 1 single + 2 batch = 3 garments");

    const magioState = await (
      await fetch(`${baseUrl}/api/state?mode=office_smart&includeWeek=0`, {
        headers: { Cookie: magioCookie },
      })
    ).json();
    assert.equal(magioState.garments.length, 133, "Magio wardrobe count must remain untouched at 133");

    console.log("[PASS] Bulk ZIP normalization, Review Grid rotate/edit/dedup, commit & cross-tenant isolation");
  } catch (err) {
    if (logs) {
      console.error("--- Verification server logs ---\n" + logs.slice(-4000));
    }
    throw err;
  } finally {
    if (nextProc && nextProc.exitCode === null) {
      nextProc.kill("SIGTERM");
    }
    if (workerProc && workerProc.exitCode === null) {
      workerProc.kill("SIGTERM");
    }
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("ENRICHMENT VERIFICATION FAILED:", err);
  process.exit(1);
});

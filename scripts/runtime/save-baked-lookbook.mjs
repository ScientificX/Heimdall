#!/usr/bin/env node
/**
 * Hardened, zero-shell lookbook saver for the Antigravity Bridge worker.
 *
 * Replaces inline double-quoted bash pipelines (`mkdir && cwebp || python3 || cp`)
 * with strict CLI validation, non-symlink source checks, magic-byte validation,
 * `execFileSync(..., { shell: false })`, and atomic temp-file + rename placement.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TENANT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SIGNATURE_HASH_RE = /^[a-zA-Z0-9_-]{6,64}$/;
const MIN_IMAGE_BYTES = 4096;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 30_000;

function fail(message, code = 1) {
  console.error(`[save-baked-lookbook] ERROR: ${message}`);
  process.exit(code);
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

function parseArgs(argv) {
  const out = {
    tenant: "",
    hash: "",
    src: "",
    dataRoot: "",
    dataRootProvided: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "-h" || flag === "--help") {
      console.log(
        "Usage: node scripts/runtime/save-baked-lookbook.mjs --tenant <slug> --hash <signatureHash> --src <imagePath> [--data-root <dir>]"
      );
      process.exit(0);
    }
    const next = argv[i + 1];
    if (flag === "--tenant" && next !== undefined) {
      out.tenant = next.trim();
      i++;
    } else if (flag === "--hash" && next !== undefined) {
      out.hash = next.trim();
      i++;
    } else if (flag === "--src" && next !== undefined) {
      out.src = next.trim();
      i++;
    } else if (flag === "--data-root" && next !== undefined) {
      out.dataRoot = next.trim();
      out.dataRootProvided = true;
      i++;
    } else {
      fail(`Unknown or incomplete argument: ${flag}`, 2);
    }
  }
  return out;
}

function assertContained(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    fail(`Refusing path outside lookbooks directory: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

function verifyWrittenWebp(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size < MIN_IMAGE_BYTES || st.size > MAX_IMAGE_BYTES) {
      return 0;
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const head = Buffer.alloc(12);
      const readBytes = fs.readSync(fd, head, 0, 12, 0);
      if (readBytes < 12) return 0;
      const magic = detectImageMagic(head);
      return magic?.ext === "webp" ? st.size : 0;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 0;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tenant || !TENANT_SLUG_RE.test(args.tenant)) {
    fail("Invalid or missing --tenant slug.", 2);
  }
  if (!args.hash || !SIGNATURE_HASH_RE.test(args.hash)) {
    fail("Invalid or missing --hash signature.", 2);
  }
  if (!args.src || /[\0\r\n]/.test(args.src)) {
    fail("Invalid or missing --src image path.", 2);
  }

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const dataRoot = args.dataRootProvided
    ? path.resolve(args.dataRoot)
    : path.resolve(process.env.HEIMDALL_DATA_DIR || path.join(repoRoot, "data"));

  if (args.dataRootProvided) {
    const tenantDir = path.join(dataRoot, "users", args.tenant);
    const hasConfig = fs.existsSync(path.join(tenantDir, "config.json"));
    const hasDb = fs.existsSync(path.join(tenantDir, "wardrobe.db"));
    if (!hasConfig && !hasDb) {
      fail(
        `--data-root does not contain initialized tenant files (config.json or wardrobe.db) for '${args.tenant}'.`,
        2
      );
    }
  }

  const srcPath = path.resolve(args.src);
  let srcStat;
  try {
    srcStat = fs.lstatSync(srcPath);
  } catch {
    fail(`Source file does not exist: ${srcPath}`);
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    fail("Source path must be a non-symlink regular file.");
  }
  if (srcStat.size < MIN_IMAGE_BYTES) {
    fail(`Source file is too small (${srcStat.size} bytes; minimum ${MIN_IMAGE_BYTES}).`);
  }
  if (srcStat.size > MAX_IMAGE_BYTES) {
    fail(`Source file exceeds ${MAX_IMAGE_BYTES} byte limit (${srcStat.size} bytes).`);
  }

  const srcBuffer = fs.readFileSync(srcPath);
  const srcMagic = detectImageMagic(srcBuffer);
  if (!srcMagic) {
    fail("Source file failed image magic-byte validation (expected PNG, JPEG, or WebP).");
  }

  const lookbooksDir = path.resolve(dataRoot, "users", args.tenant, "lookbooks");
  fs.mkdirSync(lookbooksDir, { recursive: true });
  const dirStat = fs.lstatSync(lookbooksDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    fail("Lookbooks target directory cannot be a symlink.");
  }

  const rand = crypto.randomBytes(4).toString("hex");
  const baseName = `bake_${args.hash}`;
  const tmpFilesToClean = [];

  const cleanupTemps = () => {
    for (const p of tmpFilesToClean) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // best-effort cleanup
      }
    }
  };

  try {
    const tmpWebp = assertContained(path.join(lookbooksDir, `.tmp.${baseName}.${rand}.webp`), lookbooksDir);
    const destWebp = assertContained(path.join(lookbooksDir, `${baseName}.webp`), lookbooksDir);
    tmpFilesToClean.push(tmpWebp);

    if (srcMagic.ext === "webp") {
      fs.writeFileSync(tmpWebp, srcBuffer);
      const bytes = verifyWrittenWebp(tmpWebp);
      if (!bytes) fail("Failed to verify copied WebP image.");
      fs.renameSync(tmpWebp, destWebp);
      console.log(JSON.stringify({ ok: true, fileName: `${baseName}.webp`, bytes, path: destWebp }));
      return;
    }

    // Conversion attempt 1: cwebp (zero-shell)
    try {
      execFileSync("cwebp", ["-q", "84", srcPath, "-o", tmpWebp], {
        shell: false,
        stdio: "pipe",
        timeout: CONVERT_TIMEOUT_MS,
      });
      const bytes = verifyWrittenWebp(tmpWebp);
      if (bytes) {
        fs.renameSync(tmpWebp, destWebp);
        console.log(JSON.stringify({ ok: true, fileName: `${baseName}.webp`, bytes, path: destWebp }));
        return;
      }
    } catch {
      // fall through to Python Pillow or verified raster fallback
    }

    // Clean incomplete cwebp output before next attempt
    try {
      if (fs.existsSync(tmpWebp)) fs.unlinkSync(tmpWebp);
    } catch {
      // ignore
    }

    // Conversion attempt 2: python3 Pillow (zero-shell, argv-passed paths)
    try {
      execFileSync(
        "python3",
        [
          "-c",
          'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "WEBP", quality=84)',
          srcPath,
          tmpWebp,
        ],
        {
          shell: false,
          stdio: "pipe",
          timeout: CONVERT_TIMEOUT_MS,
        }
      );
      const bytes = verifyWrittenWebp(tmpWebp);
      if (bytes) {
        fs.renameSync(tmpWebp, destWebp);
        console.log(JSON.stringify({ ok: true, fileName: `${baseName}.webp`, bytes, path: destWebp }));
        return;
      }
    } catch {
      // fall through to verified raster fallback
    }

    // Conversion attempt 3: verified magic-extension raster copy (not hardcoded .jpg)
    const fallbackFileName = `${baseName}.${srcMagic.ext}`;
    const tmpFallback = assertContained(
      path.join(lookbooksDir, `.tmp.${baseName}.${rand}.${srcMagic.ext}`),
      lookbooksDir
    );
    const destFallback = assertContained(path.join(lookbooksDir, fallbackFileName), lookbooksDir);
    tmpFilesToClean.push(tmpFallback);

    fs.writeFileSync(tmpFallback, srcBuffer);
    fs.renameSync(tmpFallback, destFallback);
    console.log(
      JSON.stringify({
        ok: true,
        fileName: fallbackFileName,
        bytes: srcBuffer.length,
        path: destFallback,
      })
    );
  } finally {
    cleanupTemps();
  }
}

main();

#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_PLATFORM = "linux/arm64";
const READ_CHUNK_SIZE = 64 * 1024;

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(pattern) {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      out += "(?:.+/)?";
      i += 3;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      out += "(?:/.*)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      out += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += escapeRegexChar(pattern[i]);
      i += 1;
    }
  }
  return out;
}

function normalizePattern(rawPattern) {
  let p = rawPattern.replace(/\\/g, "/");
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  while (p.startsWith("/")) {
    p = p.slice(1);
  }
  while (p.endsWith("/") && p.length > 1) {
    p = p.slice(0, -1);
  }
  if (!p || p === ".") return "";
  return p;
}

export function parseDockerignore(content) {
  const rules = [];
  const lines = String(content || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    let negated = false;
    let body = trimmed;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1).trimStart();
    }

    const pattern = normalizePattern(body);
    if (!pattern) continue;

    const regex = new RegExp(`^${globToRegexSource(pattern)}$`);
    const segments = pattern.split("/");
    rules.push({
      raw: rawLine,
      pattern,
      negated,
      segments,
      regex,
    });
  }
  return rules;
}

function getAncestorsAndSelf(relPosix) {
  const parts = relPosix.split("/");
  const paths = [];
  for (let i = 1; i <= parts.length; i++) {
    paths.push(parts.slice(0, i).join("/"));
  }
  return paths;
}

function evaluatePath(relPosix, rules) {
  const candidates = getAncestorsAndSelf(relPosix);
  let ignored = false;
  let lastMatchIdx = -1;

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    let matched = false;
    for (const candidate of candidates) {
      if (rule.regex.test(candidate)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      ignored = !rule.negated;
      lastMatchIdx = i;
    }
  }

  return { ignored, lastMatchIdx };
}

export function isIgnored(relPosix, rules) {
  return evaluatePath(relPosix, rules).ignored;
}

function canSkipDirectory(dirRel, rules) {
  const { ignored, lastMatchIdx } = evaluatePath(dirRel, rules);
  if (!ignored) return false;

  const dirSegs = dirRel.split("/");
  for (let i = lastMatchIdx + 1; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule.negated) continue;
    if (rule.segments[0] === "**") return false;
    if (rule.segments.slice(0, dirSegs.length).includes("**")) return false;
    if (rule.segments.length > dirSegs.length) {
      const prefixPattern = rule.segments.slice(0, dirSegs.length).join("/");
      const prefixRegex = new RegExp(`^${globToRegexSource(prefixPattern)}$`);
      if (prefixRegex.test(dirRel)) return false;
    }
  }
  return true;
}

function updateHashFromFile(hash, filePath) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(READ_CHUNK_SIZE);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function isPathInside(rootRealPath, candidatePath) {
  const rel = path.relative(rootRealPath, candidatePath);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function collectContextEntries(contextDir, rules, skipAbsPaths) {
  const collected = [];

  function walk(dirAbs, dirRel) {
    const dirEntries = fs.readdirSync(dirAbs, { withFileTypes: true });
    for (const entry of dirEntries) {
      const absPath = path.join(dirAbs, entry.name);
      if (skipAbsPaths.has(absPath)) continue;

      const relPosix = dirRel ? `${dirRel}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (canSkipDirectory(relPosix, rules)) continue;
        walk(absPath, relPosix);
      } else if (entry.isSymbolicLink()) {
        if (isIgnored(relPosix, rules)) continue;
        collected.push({ rel: relPosix, absPath, kind: "symlink" });
      } else if (entry.isFile()) {
        if (isIgnored(relPosix, rules)) continue;
        collected.push({ rel: relPosix, absPath, kind: "file" });
      }
    }
  }

  walk(contextDir, "");
  collected.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return collected;
}

export function computeImageContextHash(target, options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const platform = options.platform || DEFAULT_PLATFORM;

  let contextDir;
  if (target === "web") {
    contextDir = repoRoot;
  } else if (target === "worker") {
    contextDir = path.join(repoRoot, "services", "enrichment-worker");
  } else {
    throw new Error(`Unsupported target '${target}' (expected 'web' or 'worker').`);
  }

  const dockerfilePath = path.join(contextDir, "Dockerfile");
  const dockerignorePath = path.join(contextDir, ".dockerignore");
  if (!fs.existsSync(dockerfilePath)) {
    throw new Error(`Missing Dockerfile at ${dockerfilePath}`);
  }

  const hasDockerignore = fs.existsSync(dockerignorePath);
  const rules = hasDockerignore ? parseDockerignore(fs.readFileSync(dockerignorePath, "utf8")) : [];

  const hash = crypto.createHash("sha256");
  hash.update(`target\0${target}\0platform\0${platform}\0`);

  const dfStat = fs.statSync(dockerfilePath);
  hash.update(`dockerfile\0${dfStat.size}\0`);
  updateHashFromFile(hash, dockerfilePath);

  if (hasDockerignore) {
    const diStat = fs.statSync(dockerignorePath);
    hash.update(`dockerignore\0${diStat.size}\0`);
    updateHashFromFile(hash, dockerignorePath);
  } else {
    hash.update("dockerignore\0-1\0");
  }

  const skipAbsPaths = new Set([dockerfilePath, dockerignorePath]);
  const entries = collectContextEntries(contextDir, rules, skipAbsPaths);
  const realContext = fs.realpathSync(contextDir);

  let fileCount = 0;
  for (const item of entries) {
    if (item.kind === "symlink") {
      const linkTarget = fs.readlinkSync(item.absPath);
      const realParent = fs.realpathSync(path.dirname(item.absPath));
      const lexicalResolved = path.resolve(realParent, linkTarget);
      if (!isPathInside(realContext, lexicalResolved)) {
        continue;
      }
      try {
        const realTarget = fs.realpathSync(item.absPath);
        if (!isPathInside(realContext, realTarget)) {
          continue;
        }
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          throw err;
        }
      }
      hash.update(`${item.rel}\0symlink\0${Buffer.byteLength(linkTarget, "utf8")}\0${linkTarget}`);
      fileCount += 1;
    } else {
      const stat = fs.lstatSync(item.absPath);
      hash.update(`${item.rel}\0${stat.size}\0`);
      updateHashFromFile(hash, item.absPath);
      fileCount += 1;
    }
  }

  const sha256 = hash.digest("hex");
  return {
    target,
    platform,
    sha256,
    tag: `uat-ctx-${sha256.slice(0, 12)}`,
    fileCount,
  };
}

function parseCliArgs(argv) {
  let target = null;
  let repoRoot = DEFAULT_REPO_ROOT;
  let platform = DEFAULT_PLATFORM;
  let raw = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--raw") {
      raw = true;
    } else if (arg === "--repo-root") {
      if (i + 1 >= argv.length) {
        throw new Error("--repo-root requires a directory argument");
      }
      repoRoot = argv[++i];
    } else if (arg.startsWith("--repo-root=")) {
      repoRoot = arg.slice("--repo-root=".length);
    } else if (arg === "--platform") {
      if (i + 1 >= argv.length) {
        throw new Error("--platform requires a platform argument");
      }
      platform = argv[++i];
    } else if (arg.startsWith("--platform=")) {
      platform = arg.slice("--platform=".length);
    } else if (arg === "-h" || arg === "--help") {
      return { help: true };
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!target) {
      target = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (target !== "web" && target !== "worker") {
    throw new Error("Target must be 'web' or 'worker'");
  }
  return { help: false, target, repoRoot, platform, raw };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Usage: node scripts/tools/image-context-hash.mjs <web|worker> [--repo-root <dir>] [--platform <plat>] [--raw]");
    process.exit(2);
  }

  if (opts.help) {
    console.log("Usage: node scripts/tools/image-context-hash.mjs <web|worker> [--repo-root <dir>] [--platform <plat>] [--raw]");
    process.exit(0);
  }

  try {
    const res = computeImageContextHash(opts.target, {
      repoRoot: opts.repoRoot,
      platform: opts.platform,
    });
    console.log(opts.raw ? res.sha256 : res.tag);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

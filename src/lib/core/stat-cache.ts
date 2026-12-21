import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

/**
 * @module lib/core/stat-cache
 * OWNS: Short-TTL monotonic stat coalescing helpers, `secrets.local.json` mtime cache, and `users.db` presence cache.
 * COLLABORATORS: `./config`, `./auth/users-db`, `../db/{seed,repo/garments,repo/lookbooks}`, `../styling/taste-calibrator`, `/api/admin`
 * INVARIANTS & TRAPS: Defaults to `0` ms under `NODE_TEST_CONTEXT` unless `HEIMDALL_STAT_TTL_MS` is set; never poison caches on read/parse error.
 * DEBUG TRIAGE: Stale secrets or missing `users.db` detection -> check `__heimdallSecretsCache` / `__heimdallMultiUserInitCache` and `HEIMDALL_STAT_TTL_MS`.
 */

export interface CachedSecretsEntry {
  data: Record<string, string>;
  secretSig: string;
  r2SecretKeySig: string;
  mtimeMs: number | null;
  checkedAtMs: number;
}

interface MultiUserInitCacheEntry {
  exists: boolean;
  checkedAtMs: number;
}

const SECRETS_CACHE_GLOBAL = "__heimdallSecretsCache";
const MULTI_USER_INIT_CACHE_GLOBAL = "__heimdallMultiUserInitCache";
const EMPTY_SECRETS_SIG = sha256Hex12("");

let lastShortSecretSig: { raw: string; sig: string } | null = null;

function sha256Hex12(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

function getSecretsCacheMap(): Map<string, CachedSecretsEntry> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, CachedSecretsEntry> | undefined
  >;
  if (!g[SECRETS_CACHE_GLOBAL]) {
    g[SECRETS_CACHE_GLOBAL] = new Map();
  }
  return g[SECRETS_CACHE_GLOBAL]!;
}

function getMultiUserInitCacheMap(): Map<string, MultiUserInitCacheEntry> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, MultiUserInitCacheEntry> | undefined
  >;
  if (!g[MULTI_USER_INIT_CACHE_GLOBAL]) {
    g[MULTI_USER_INIT_CACHE_GLOBAL] = new Map();
  }
  return g[MULTI_USER_INIT_CACHE_GLOBAL]!;
}

export function resolveStatCoalesceTtlMs(): number {
  const raw = process.env.HEIMDALL_STAT_TTL_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }
  if (process.env.NODE_TEST_CONTEXT) {
    return 0;
  }
  return 250;
}

export function nowMonotonicMs(): number {
  return performance.now();
}

export function isWithinStatTtl(
  checkedAtMs: number,
  ttlMs = resolveStatCoalesceTtlMs(),
  nowMs = nowMonotonicMs()
): boolean {
  return ttlMs > 0 && checkedAtMs > 0 && nowMs - checkedAtMs < ttlMs;
}

export function statMtimeOrNull(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export function statIsFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function computeShortSecretSig(raw: string): string {
  if (lastShortSecretSig && lastShortSecretSig.raw === raw) {
    return lastShortSecretSig.sig;
  }
  const sig = sha256Hex12(raw);
  lastShortSecretSig = { raw, sig };
  return sig;
}

export function readJsonSecretsCached(secPath: string): CachedSecretsEntry {
  const cache = getSecretsCacheMap();
  const hit = cache.get(secPath);
  const now = nowMonotonicMs();
  if (hit && isWithinStatTtl(hit.checkedAtMs, undefined, now)) {
    return hit;
  }

  const mtimeMs = statMtimeOrNull(secPath);
  if (hit && hit.mtimeMs === mtimeMs) {
    hit.checkedAtMs = now;
    return hit;
  }
  if (mtimeMs === null) {
    const empty: CachedSecretsEntry = {
      data: {},
      secretSig: EMPTY_SECRETS_SIG,
      r2SecretKeySig: "",
      mtimeMs: null,
      checkedAtMs: now,
    };
    cache.set(secPath, empty);
    return empty;
  }

  try {
    const rawText = fs.readFileSync(secPath, "utf8");
    const parsed = JSON.parse(rawText);
    const data: Record<string, string> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, string>)
        : {};
    const trimmedR2Key =
      typeof data.r2SecretAccessKey === "string" ? data.r2SecretAccessKey.trim() : "";
    const entry: CachedSecretsEntry = {
      data,
      secretSig: sha256Hex12(rawText),
      r2SecretKeySig: trimmedR2Key ? sha256Hex12(trimmedR2Key) : "",
      mtimeMs,
      checkedAtMs: now,
    };
    cache.set(secPath, entry);
    return entry;
  } catch {
    return {
      data: {},
      secretSig: EMPTY_SECRETS_SIG,
      r2SecretKeySig: "",
      mtimeMs: null,
      checkedAtMs: 0,
    };
  }
}

export function writeJsonSecretsCached(secPath: string, next: Record<string, string>): void {
  const copy = { ...next };
  const serialized = JSON.stringify(copy, null, 2);
  fs.mkdirSync(path.dirname(secPath), { recursive: true });
  fs.writeFileSync(secPath, serialized, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(secPath, 0o600);
  } catch {
    // ignore chmod failure on non-posix fs
  }
  const trimmedR2Key =
    typeof copy.r2SecretAccessKey === "string" ? copy.r2SecretAccessKey.trim() : "";
  getSecretsCacheMap().set(secPath, {
    data: copy,
    secretSig: sha256Hex12(serialized),
    r2SecretKeySig: trimmedR2Key ? sha256Hex12(trimmedR2Key) : "",
    mtimeMs: statMtimeOrNull(secPath),
    checkedAtMs: nowMonotonicMs(),
  });
}

export function isFilePresentCached(filePath: string): boolean {
  const cache = getMultiUserInitCacheMap();
  const hit = cache.get(filePath);
  const now = nowMonotonicMs();
  if (hit && isWithinStatTtl(hit.checkedAtMs, undefined, now)) {
    return hit.exists;
  }
  const exists = statMtimeOrNull(filePath) !== null;
  cache.set(filePath, { exists, checkedAtMs: now });
  return exists;
}

export function markMultiUserInitialized(dbPath: string): void {
  getMultiUserInitCacheMap().set(dbPath, {
    exists: true,
    checkedAtMs: nowMonotonicMs(),
  });
}

export function invalidateMultiUserInitCache(): void {
  getMultiUserInitCacheMap().clear();
}

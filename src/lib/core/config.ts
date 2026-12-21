import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getCurrentTenant } from "./tenant-context";
import {
  computeShortSecretSig,
  isFilePresentCached,
  isWithinStatTtl,
  nowMonotonicMs,
  readJsonSecretsCached,
  statMtimeOrNull,
  writeJsonSecretsCached,
} from "./stat-cache";

/**
 * @module lib/core/config
 * OWNS: Runtime loader/writer for `global_config.json`, per-tenant `config.json`, and `secrets.local.json` (`0600`).
 * COLLABORATORS: `./config-schemas`, `./tenant-context`
 * INVARIANTS & TRAPS: `getDataDir()` and `getUserSecretsPath()` fail closed outside `runWithTenant()` unless given an explicit slug.
 * DEBUG TRIAGE: Stale config after `/admin` edit -> mtime-keyed cache in `loadGlobalConfig()` / `loadConfig()`.
 */
import type {
  AntigravityPromptSecurityConfig,
  AppConfig,
  GlobalConfig,
  GlobalQueueConfig,
  InstancePolicySummary,
  JobPoolName,
  LaneTasteWeights,
  StyleLaneId,
  TasteProfileConfig,
} from "../../types";
import { DEFAULT_LANE_WEIGHTS, STYLE_LANE_IDS } from "../../shared/taste-lanes";

const USER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Returns the root `./data` directory (overridable via `HEIMDALL_DATA_DIR`). */
export function getRootDataDir(): string {
  return path.resolve(process.env.HEIMDALL_DATA_DIR || path.join(process.cwd(), "data"));
}

export function getSystemDir(): string {
  return path.join(getRootDataDir(), "system");
}

export function getUsersRootDir(): string {
  return path.join(getRootDataDir(), "users");
}

export function getMediaCacheRootDir(): string {
  return path.join(getRootDataDir(), "cache", "media");
}

export function getJobSpoolRootDir(): string {
  return path.join(getRootDataDir(), "cache", "jobs");
}

export function getUploadSpoolRootDir(): string {
  return path.join(getRootDataDir(), "cache", "uploads");
}

export function validateUserSlug(slug: string): string {
  const clean = String(slug || "").trim().toLowerCase();
  if (!USER_SLUG_RE.test(clean)) {
    throw new Error(`Invalid user slug: ${slug}`);
  }
  return clean;
}

export function getUserDataDir(slug: string): string {
  return path.join(getUsersRootDir(), validateUserSlug(slug));
}

export function isMultiUserInitialized(): boolean {
  return isFilePresentCached(path.join(getSystemDir(), "users.db"));
}

/**
 * Resolves the active data directory for the current tenant.
 * Fails closed when no tenant context is active.
 */
export function getDataDir(tenantSlug?: string): string {
  if (tenantSlug) {
    return getUserDataDir(tenantSlug);
  }
  const active = getCurrentTenant();
  if (active) {
    return getUserDataDir(active.slug);
  }
  throw new Error("Tenant context required");
}

import {
  mergeQueueConfig,
  mergeTasteProfile,
  AppConfigSchema,
  DEFAULT_CONFIG,
  DEFAULT_ALLOWED_SHARED_MODELS,
  DEFAULT_ANTIGRAVITY_INJECTION_PATTERNS,
  DEFAULT_ANTIGRAVITY_SECURITY,
  DEFAULT_GLOBAL_QUEUE_CONFIG,
  GlobalConfigSchema,
  DEFAULT_GLOBAL_CONFIG,
} from "./config-schemas";
export {
  mergeQueueConfig,
  mergeTasteProfile,
  AppConfigSchema,
  DEFAULT_CONFIG,
  DEFAULT_ALLOWED_SHARED_MODELS,
  DEFAULT_ANTIGRAVITY_INJECTION_PATTERNS,
  DEFAULT_ANTIGRAVITY_SECURITY,
  DEFAULT_GLOBAL_QUEUE_CONFIG,
  GlobalConfigSchema,
  DEFAULT_GLOBAL_CONFIG,
} from "./config-schemas";

const CONFIG_CACHE_GLOBAL = "__heimdallConfigCache";
const GLOBAL_CONFIG_CACHE_GLOBAL = "__heimdallGlobalConfigCache";

interface ConfigCacheEntry {
  cfg: AppConfig;
  mtimeMs: number;
  checkedAtMs: number;
}

interface GlobalConfigCacheEntry {
  path: string;
  mtimeMs: number | null;
  checkedAtMs: number;
  cfg: GlobalConfig;
}

function getConfigCacheMap(): Map<string, ConfigCacheEntry> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, ConfigCacheEntry> | undefined
  >;
  if (!g[CONFIG_CACHE_GLOBAL]) {
    g[CONFIG_CACHE_GLOBAL] = new Map();
  }
  return g[CONFIG_CACHE_GLOBAL]!;
}

export function getGlobalConfigPath(): string {
  return path.join(getSystemDir(), "global_config.json");
}

export function loadGlobalConfig(): GlobalConfig {
  const cfgPath = getGlobalConfigPath();
  const g = globalThis as unknown as Record<string, GlobalConfigCacheEntry | undefined>;
  const cached = g[GLOBAL_CONFIG_CACHE_GLOBAL];
  const now = nowMonotonicMs();
  if (cached && cached.path === cfgPath && isWithinStatTtl(cached.checkedAtMs, undefined, now)) {
    return cached.cfg;
  }
  try {
    const mtimeMs = statMtimeOrNull(cfgPath);
    if (cached && cached.path === cfgPath && cached.mtimeMs === mtimeMs) {
      cached.checkedAtMs = now;
      return cached.cfg;
    }
    if (mtimeMs === null) {
      g[GLOBAL_CONFIG_CACHE_GLOBAL] = {
        path: cfgPath,
        mtimeMs: null,
        checkedAtMs: now,
        cfg: DEFAULT_GLOBAL_CONFIG,
      };
      return DEFAULT_GLOBAL_CONFIG;
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const parsed = GlobalConfigSchema.parse({
      ...DEFAULT_GLOBAL_CONFIG,
      ...raw,
      mediaStore: { ...DEFAULT_GLOBAL_CONFIG.mediaStore, ...(raw.mediaStore || {}) },
      auth: { ...DEFAULT_GLOBAL_CONFIG.auth, ...(raw.auth || {}) },
      enrichment: { ...DEFAULT_GLOBAL_CONFIG.enrichment, ...(raw.enrichment || {}) },
      policies: { ...DEFAULT_GLOBAL_CONFIG.policies, ...(raw.policies || {}) },
      logging: {
        ...DEFAULT_GLOBAL_CONFIG.logging,
        ...(raw.logging || {}),
        opensearch: {
          ...DEFAULT_GLOBAL_CONFIG.logging.opensearch,
          ...(raw.logging?.opensearch || {}),
        },
      },
      queue: mergeQueueConfig(DEFAULT_GLOBAL_CONFIG.queue, raw.queue),
      integrations: {
        ...DEFAULT_GLOBAL_CONFIG.integrations,
        ...(raw.integrations || {}),
        imageGen: {
          ...DEFAULT_GLOBAL_CONFIG.integrations.imageGen,
          ...(raw.integrations?.imageGen || {}),
        },
        antigravitySecurity: {
          ...DEFAULT_GLOBAL_CONFIG.integrations.antigravitySecurity,
          ...(raw.integrations?.antigravitySecurity || {}),
        },
      },
    });
    g[GLOBAL_CONFIG_CACHE_GLOBAL] = { path: cfgPath, mtimeMs, checkedAtMs: now, cfg: parsed };
    return parsed;
  } catch {
    return DEFAULT_GLOBAL_CONFIG;
  }
}

export function saveGlobalConfig(partial: Partial<GlobalConfig>): GlobalConfig {
  const current = loadGlobalConfig();
  const merged = GlobalConfigSchema.parse({
    ...current,
    ...partial,
    mediaStore: { ...current.mediaStore, ...(partial.mediaStore || {}) },
    auth: { ...current.auth, ...(partial.auth || {}) },
    enrichment: { ...current.enrichment, ...(partial.enrichment || {}) },
    policies: { ...current.policies, ...(partial.policies || {}) },
    logging: {
      ...current.logging,
      ...(partial.logging || {}),
      opensearch: {
        ...current.logging.opensearch,
        ...(partial.logging?.opensearch || {}),
      },
    },
    queue: mergeQueueConfig(current.queue, partial.queue),
    integrations: {
      ...current.integrations,
      ...(partial.integrations || {}),
      imageGen: {
        ...current.integrations.imageGen,
        ...(partial.integrations?.imageGen || {}),
      },
      antigravitySecurity: {
        ...current.integrations.antigravitySecurity,
        ...(partial.integrations?.antigravitySecurity || {}),
      },
    },
  });
  const cfgPath = getGlobalConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), "utf8");
  const g = globalThis as unknown as Record<string, GlobalConfigCacheEntry | undefined>;
  g[GLOBAL_CONFIG_CACHE_GLOBAL] = {
    path: cfgPath,
    mtimeMs: statMtimeOrNull(cfgPath),
    checkedAtMs: nowMonotonicMs(),
    cfg: merged,
  };
  return merged;
}

export function getConfigPath(tenantSlug?: string): string {
  return path.join(getDataDir(tenantSlug), "config.json");
}

export function getSystemSecretsPath(): string {
  return path.join(getSystemDir(), "secrets.local.json");
}

export function getUserSecretsPath(tenantSlug?: string): string {
  if (tenantSlug) {
    return path.join(getUserDataDir(tenantSlug), "secrets.local.json");
  }
  const active = getCurrentTenant();
  if (active) {
    return path.join(getUserDataDir(active.slug), "secrets.local.json");
  }
  throw new Error("Tenant context required for user secrets");
}

export function getSecretsPath(tenantSlug?: string): string {
  return getUserSecretsPath(tenantSlug);
}

export function loadConfig(tenantSlug?: string): AppConfig {
  const cfgPath = getConfigPath(tenantSlug);
  const cache = getConfigCacheMap();
  const hit = cache.get(cfgPath);
  const now = nowMonotonicMs();
  if (hit && isWithinStatTtl(hit.checkedAtMs, undefined, now)) {
    return hit.cfg;
  }
  try {
    const mtimeMs = statMtimeOrNull(cfgPath);
    if (mtimeMs === null) {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
      const createdMtime = statMtimeOrNull(cfgPath) ?? Date.now();
      cache.set(cfgPath, { cfg: DEFAULT_CONFIG, mtimeMs: createdMtime, checkedAtMs: now });
      return DEFAULT_CONFIG;
    }
    if (hit && hit.mtimeMs === mtimeMs) {
      hit.checkedAtMs = now;
      return hit.cfg;
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const parsed = AppConfigSchema.parse({
      ...DEFAULT_CONFIG,
      ...raw,
      userProfile: { ...DEFAULT_CONFIG.userProfile, ...(raw.userProfile || {}) },
      features: { ...DEFAULT_CONFIG.features, ...(raw.features || {}) },
      location: { ...DEFAULT_CONFIG.location, ...(raw.location || {}) },
      commuteWindows: { ...DEFAULT_CONFIG.commuteWindows, ...(raw.commuteWindows || {}) },
      careBudgets: { ...DEFAULT_CONFIG.careBudgets, ...(raw.careBudgets || {}) },
      integrations: {
        ...DEFAULT_CONFIG.integrations,
        ...(raw.integrations || {}),
        imageGen: {
          ...DEFAULT_CONFIG.integrations.imageGen,
          ...(raw.integrations?.imageGen || {}),
        },
      },
      logging: {
        ...DEFAULT_CONFIG.logging,
        ...(raw.logging || {}),
        opensearch: {
          ...DEFAULT_CONFIG.logging.opensearch,
          ...(raw.logging?.opensearch || {}),
        },
      },
      tasteProfile: mergeTasteProfile(DEFAULT_CONFIG.tasteProfile, raw.tasteProfile),
    });
    cache.set(cfgPath, { cfg: parsed, mtimeMs, checkedAtMs: now });
    return parsed;
  } catch {
    return DEFAULT_CONFIG;
  }
}

export function saveConfig(partial: Partial<AppConfig>, tenantSlug?: string): AppConfig {
  const current = loadConfig(tenantSlug);
  const merged = AppConfigSchema.parse({
    ...current,
    ...partial,
    userProfile: { ...current.userProfile, ...(partial.userProfile || {}) },
    features: { ...current.features, ...(partial.features || {}) },
    location: { ...current.location, ...(partial.location || {}) },
    commuteWindows: { ...current.commuteWindows, ...(partial.commuteWindows || {}) },
    careBudgets: { ...current.careBudgets, ...(partial.careBudgets || {}) },
    integrations: {
      ...current.integrations,
      ...(partial.integrations || {}),
      imageGen: {
        ...current.integrations.imageGen,
        ...(partial.integrations?.imageGen || {}),
      },
    },
    logging: {
      ...current.logging,
      ...(partial.logging || {}),
      opensearch: {
        ...current.logging.opensearch,
        ...(partial.logging?.opensearch || {}),
      },
    },
    tasteProfile: mergeTasteProfile(current.tasteProfile, partial.tasteProfile),
  });
  const cfgPath = getConfigPath(tenantSlug);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), "utf8");
  getConfigCacheMap().set(cfgPath, {
    cfg: merged,
    mtimeMs: statMtimeOrNull(cfgPath) ?? Date.now(),
    checkedAtMs: nowMonotonicMs(),
  });
  return merged;
}

function readJsonSecretsAt(secPath: string): Record<string, string> {
  return { ...readJsonSecretsCached(secPath).data };
}

function writeJsonSecretsAt(secPath: string, next: Record<string, string>): void {
  writeJsonSecretsCached(secPath, next);
}

export function getSystemSecrets(): Record<string, string> {
  return readJsonSecretsAt(getSystemSecretsPath());
}

export function getUserSecrets(tenantSlug?: string): Record<string, string> {
  return readJsonSecretsAt(getUserSecretsPath(tenantSlug));
}

export function readSystemSecretField(key: string): string | null {
  const raw = getSystemSecrets();
  if (typeof raw[key] === "string" && raw[key].trim()) {
    return raw[key].trim();
  }
  return null;
}

export function saveSystemSecretField(key: string, val: string): void {
  const secPath = getSystemSecretsPath();
  const raw = readJsonSecretsAt(secPath);
  const trimmed = val.trim();
  if (trimmed) {
    raw[key] = trimmed;
  } else {
    delete raw[key];
  }
  writeJsonSecretsAt(secPath, raw);
}

export function readUserSecretField(key: string, tenantSlug?: string): string | null {
  const raw = getUserSecrets(tenantSlug);
  if (typeof raw[key] === "string" && raw[key].trim()) {
    return raw[key].trim();
  }
  return null;
}

export function saveUserSecretField(key: string, val: string, tenantSlug?: string): void {
  const secPath = getUserSecretsPath(tenantSlug);
  const raw = readJsonSecretsAt(secPath);
  const trimmed = val.trim();
  if (trimmed) {
    raw[key] = trimmed;
  } else {
    delete raw[key];
  }
  writeJsonSecretsAt(secPath, raw);
}

export function getEffectiveGeminiApiKey(tenantSlug?: string): {
  key: string | null;
  source: "byok" | "shared" | "none";
} {
  if (loadGlobalConfig().policies.allowUserByok && (tenantSlug || getCurrentTenant())) {
    const byok = readUserSecretField("geminiApiKey", tenantSlug);
    if (byok) return { key: byok, source: "byok" };
  }
  const shared = readSystemSecretField("geminiApiKey");
  if (shared) return { key: shared, source: "shared" };
  return { key: null, source: "none" };
}

export function getEffectiveCliProxyApiKey(tenantSlug?: string): {
  key: string | null;
  source: "byok" | "shared" | "none";
} {
  const activeTenant = getCurrentTenant();
  const targetSlug = tenantSlug || activeTenant?.slug;
  const isActiveNonAdmin = Boolean(
    activeTenant &&
      (!tenantSlug || tenantSlug === activeTenant.slug) &&
      activeTenant.role !== "admin"
  );
  if (loadGlobalConfig().policies.allowUserByok && targetSlug && !isActiveNonAdmin) {
    const byok = readUserSecretField("cliProxyApiKey", targetSlug);
    if (byok) return { key: byok, source: "byok" };
  }
  const shared = readSystemSecretField("cliProxyApiKey");
  if (shared) return { key: shared, source: "shared" };
  return { key: null, source: "none" };
}

export function getGeminiApiKey(): string | null {
  return getEffectiveGeminiApiKey().key;
}

export function saveGeminiApiKey(apiKey: string, scope: "user" | "system" = "user"): void {
  if (scope === "system") {
    saveSystemSecretField("geminiApiKey", apiKey);
  } else {
    saveUserSecretField("geminiApiKey", apiKey);
  }
}

export function getCliProxyApiKey(): string | null {
  return getEffectiveCliProxyApiKey().key;
}

export function saveCliProxyApiKey(apiKey: string, scope: "user" | "system" = "user"): void {
  if (scope === "system") {
    saveSystemSecretField("cliProxyApiKey", apiKey);
  } else {
    saveUserSecretField("cliProxyApiKey", apiKey);
  }
}

export function getOpenSearchPassword(): string | null {
  return readSystemSecretField("opensearchPassword");
}

export function saveOpenSearchPassword(password: string): void {
  saveSystemSecretField("opensearchPassword", password);
}

export function getOpenSearchApiKey(): string | null {
  return readSystemSecretField("opensearchApiKey");
}

export function saveOpenSearchApiKey(apiKey: string): void {
  saveSystemSecretField("opensearchApiKey", apiKey);
}

export function hasOpenSearchSecret(): boolean {
  return Boolean(getOpenSearchPassword() || getOpenSearchApiKey());
}

export interface R2Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  bucket: string;
  region: string;
}

export function getR2Credentials(): R2Credentials | null {
  const globalCfg = loadGlobalConfig();
  const sys = getSystemSecrets();
  const accessKeyId = (process.env.HEIMDALL_R2_ACCESS_KEY_ID || sys.r2AccessKeyId || "").trim();
  const secretAccessKey = (
    process.env.HEIMDALL_R2_SECRET_ACCESS_KEY ||
    sys.r2SecretAccessKey ||
    ""
  ).trim();
  const endpoint = (
    process.env.HEIMDALL_R2_ENDPOINT ||
    sys.r2Endpoint ||
    globalCfg.mediaStore.r2Endpoint ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const bucket = (
    process.env.HEIMDALL_R2_BUCKET ||
    sys.r2Bucket ||
    globalCfg.mediaStore.r2Bucket ||
    "heimdall"
  ).trim();
  const region = (
    process.env.HEIMDALL_R2_REGION ||
    globalCfg.mediaStore.r2Region ||
    "auto"
  ).trim();
  if (!accessKeyId || !secretAccessKey || !endpoint || !bucket) {
    return null;
  }
  return { accessKeyId, secretAccessKey, endpoint, bucket, region };
}

export function getR2SecretSig(secretAccessKey: string): string {
  const entry = readJsonSecretsCached(getSystemSecretsPath());
  const cachedKey =
    typeof entry.data.r2SecretAccessKey === "string" ? entry.data.r2SecretAccessKey.trim() : "";
  if (secretAccessKey === cachedKey && entry.r2SecretKeySig) {
    return entry.r2SecretKeySig;
  }
  return computeShortSecretSig(secretAccessKey);
}

export function resolveUserProfileRefRelPath(cfg: AppConfig): string {
  const rel = cfg.userProfile?.referencePhotoPath?.trim();
  if (
    !rel ||
    rel.startsWith("/") ||
    rel.includes("..") ||
    rel.includes("\\") ||
    !rel.startsWith("reference/")
  ) {
    return "reference/profile_ref.jpg";
  }
  return rel;
}

export function buildInstancePolicySummary(): InstancePolicySummary {
  const globalCfg = loadGlobalConfig();
  const sys = getSystemSecrets();
  const sharedProvider = globalCfg.integrations.imageGen.provider;
  const hasSharedGatewayKey =
    sharedProvider === "gemini_direct"
      ? Boolean(sys.geminiApiKey?.trim())
      : Boolean(sys.cliProxyApiKey?.trim());
  return {
    allowLiveLookbookGeneration: globalCfg.policies.allowLiveLookbookGeneration,
    allowUserByok: globalCfg.policies.allowUserByok,
    allowUserModelSelection: globalCfg.policies.allowUserModelSelection,
    allowedSharedModels: [...globalCfg.policies.allowedSharedModels],
    allowNightlyPreRender: globalCfg.policies.allowNightlyPreRender,
    allowCalendarAutoOccasion: globalCfg.policies.allowCalendarAutoOccasion,
    allowMorningPushBriefing: globalCfg.policies.allowMorningPushBriefing,
    sharedProvider,
    sharedModel: globalCfg.integrations.imageGen.model,
    hasSharedGatewayKey,
  };
}

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getCurrentTenant } from "./tenant-context";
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
  return fs.existsSync(path.join(getSystemDir(), "users.db"));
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

const CareBudgetSchema = z.object({
  maxWears: z.number().int().min(1).max(999),
  restHours: z.number().min(0).max(240),
  hangDryHours: z.number().min(0).max(120),
  careTrack: z.string().optional(),
  blockSuedeInRain: z.boolean().optional(),
});

const ImageGenConfigSchema = z.object({
  provider: z.enum(["gemini_direct", "cli_proxy_api"]).default("gemini_direct"),
  baseUrl: z.string().default("http://127.0.0.1:8317"),
  protocol: z.enum(["gemini_v1beta", "openai_chat"]).default("gemini_v1beta"),
  model: z.string().default("gemini-3-pro-image-preview"),
  aspectRatio: z.string().default("9:16"),
  timeoutMs: z.number().int().min(5000).max(300000).default(90000),
});

const OpenSearchConfigSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().default("http://127.0.0.1:9200"),
  indexPrefix: z.string().default("heimdall-logs"),
  authType: z.enum(["none", "basic", "api_key"]).default("none"),
  username: z.string().default("admin"),
  allowInsecureTls: z.boolean().default(true),
  flushIntervalMs: z.number().int().min(500).max(60000).default(3000),
  batchSize: z.number().int().min(1).max(500).default(25),
});

const LoggingConfigSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  retentionDays: z.number().int().min(1).max(365).default(14),
  logStdout: z.boolean().default(true),
  captureClientErrors: z.boolean().default(true),
  opensearch: OpenSearchConfigSchema.default({
    enabled: false,
    url: "http://127.0.0.1:9200",
    indexPrefix: "heimdall-logs",
    authType: "none",
    username: "admin",
    allowInsecureTls: true,
    flushIntervalMs: 3000,
    batchSize: 25,
  }),
});

const LaneTasteWeightsSchema = z.object({
  calibrated: z.boolean().default(false),
  calibratedAt: z.string().nullable().default(null),
  roundsCompleted: z.number().int().min(0).max(500).default(0),
  formalityBias: z.number().min(-1).max(1).default(0),
  colorBoldness: z.number().min(-1).max(1).default(0),
  contrastPreference: z.number().min(-1).max(1).default(0),
  patternAppetite: z.number().min(-1).max(1).default(0),
});

const TasteProfileConfigSchema = z.object({
  calibrated: z.boolean().default(false),
  cohesionCalibrated: z.boolean().default(false),
  calibratedAt: z.string().nullable().default(null),
  roundsCompleted: z.number().int().min(0).max(500).default(0),
  dismissedPrompt: z.boolean().default(false),
  includeArchiveSignals: z.boolean().default(true),
  formalityBias: z.number().min(-1).max(1).default(0),
  formalityCohesion: z.number().min(-1).max(1).default(0),
  colorBoldness: z.number().min(-1).max(1).default(0),
  contrastPreference: z.number().min(-1).max(1).default(0),
  patternAppetite: z.number().min(-1).max(1).default(0),
  lanes: z
    .object({
      sharp_tailoring: LaneTasteWeightsSchema.optional(),
      office_smart: LaneTasteWeightsSchema.optional(),
      evening_drinks: LaneTasteWeightsSchema.optional(),
      casual_weekend: LaneTasteWeightsSchema.optional(),
    })
    .default({}),
});

export function mergeTasteProfile(
  base: TasteProfileConfig,
  patch?: Partial<TasteProfileConfig>,
  replaceLanes = false
): TasteProfileConfig {
  if (!patch) {
    return {
      ...base,
      lanes: { ...(base.lanes || {}) },
    };
  }
  const isExplicitFullReset =
    replaceLanes ||
    (patch.lanes !== undefined &&
      Object.keys(patch.lanes).length === 0 &&
      patch.calibrated === false &&
      patch.roundsCompleted === 0);

  const mergedLanes: Partial<Record<StyleLaneId, LaneTasteWeights>> = isExplicitFullReset
    ? {}
    : { ...(base.lanes || {}) };

  if (!isExplicitFullReset && patch.lanes) {
    for (const laneId of STYLE_LANE_IDS) {
      const incoming = patch.lanes[laneId];
      if (incoming) {
        mergedLanes[laneId] = {
          ...DEFAULT_LANE_WEIGHTS,
          ...(base.lanes?.[laneId] || {}),
          ...incoming,
        };
      }
    }
  }

  return {
    ...base,
    ...patch,
    lanes: mergedLanes,
  };
}

const UserProfileConfigSchema = z.object({
  displayName: z.string().default("Magio"),
  stylePack: z.enum(["menswear", "womenswear", "unisex"]).default("menswear"),
  subjectDescription: z.string().default("the reference man"),
  appearanceNotes: z
    .string()
    .default("preserve exact facial likeness, curly afro hair, moustache, and ~170 cm build"),
  buildSummary: z.string().default("~170 cm build"),
  backdropSetting: z.string().default("Dublin Georgian street-style"),
  referencePhotoPath: z.string().default(""),
});

export const AppConfigSchema = z.object({
  version: z.number().default(1),
  userProfile: UserProfileConfigSchema.default({
    displayName: "Magio",
    stylePack: "menswear",
    subjectDescription: "the reference man",
    appearanceNotes: "preserve exact facial likeness, curly afro hair, moustache, and ~170 cm build",
    buildSummary: "~170 cm build",
    backdropSetting: "Dublin Georgian street-style",
    referencePhotoPath: "",
  }),
  features: z.object({
    liveLookbookGeneration: z.boolean().default(false),
    nightlyPreRender: z.boolean().default(false),
    studioCutoutView: z.boolean().default(true),
    commuteSliceWeather: z.boolean().default(true),
    tasteLearning: z.boolean().default(true),
    wishlistPreview: z.boolean().default(false),
    includeIncomingOrders: z.boolean().default(true),
    calendarAutoOccasion: z.boolean().default(false),
    morningPushBriefing: z.boolean().default(false),
    deckCyclerDefault: z.boolean().default(false),
    lookbookOnlyInDeck: z.boolean().default(false),
  }),
  location: z.object({
    city: z.string().default("Dublin, Ireland"),
    lat: z.number().default(53.3498),
    lon: z.number().default(-6.2603),
    timezone: z.string().default("Europe/Dublin"),
    officeTempC: z.number().default(21.0),
    thermalOffsetC: z.number().default(0.0),
  }),
  commuteWindows: z.object({
    morningStartHour: z.number().int().min(0).max(23).default(8),
    morningEndHour: z.number().int().min(0).max(23).default(10),
    eveningStartHour: z.number().int().min(0).max(23).default(17),
    eveningEndHour: z.number().int().min(0).max(23).default(20),
  }),
  careBudgets: z.record(z.string(), CareBudgetSchema),
  integrations: z.object({
    calendarIcsUrl: z.string().default(""),
    ntfyTopicUrl: z.string().default(""),
    nightlyPreRenderTime: z.string().default("06:00"),
    dailyAutoRenderCap: z.number().int().min(0).max(25).default(3),
    directImgenMode: z.enum(["auto", "live_gateway", "antigravity_direct"]).default("auto"),
    imageGen: ImageGenConfigSchema.default({
      provider: "gemini_direct",
      baseUrl: "http://127.0.0.1:8317",
      protocol: "gemini_v1beta",
      model: "gemini-3-pro-image-preview",
      aspectRatio: "9:16",
      timeoutMs: 90000,
    }),
  }),
  logging: LoggingConfigSchema.default({
    level: "info",
    retentionDays: 14,
    logStdout: true,
    captureClientErrors: true,
    opensearch: {
      enabled: false,
      url: "http://127.0.0.1:9200",
      indexPrefix: "heimdall-logs",
      authType: "none",
      username: "admin",
      allowInsecureTls: true,
      flushIntervalMs: 3000,
      batchSize: 25,
    },
  }),
  tasteProfile: TasteProfileConfigSchema.default({
    calibrated: false,
    cohesionCalibrated: false,
    calibratedAt: null,
    roundsCompleted: 0,
    dismissedPrompt: false,
    includeArchiveSignals: true,
    formalityBias: 0,
    formalityCohesion: 0,
    colorBoldness: 0,
    contrastPreference: 0,
    patternAppetite: 0,
    lanes: {},
  }),
});

export const DEFAULT_CONFIG: AppConfig = {
  version: 1,
  userProfile: {
    displayName: "Magio",
    stylePack: "menswear",
    subjectDescription: "the reference man",
    appearanceNotes: "preserve exact facial likeness, curly afro hair, moustache, and ~170 cm build",
    buildSummary: "~170 cm build",
    backdropSetting: "Dublin Georgian street-style",
    referencePhotoPath: "",
  },
  features: {
    liveLookbookGeneration: false,
    nightlyPreRender: false,
    studioCutoutView: true,
    commuteSliceWeather: true,
    tasteLearning: true,
    wishlistPreview: false,
    includeIncomingOrders: true,
    calendarAutoOccasion: false,
    morningPushBriefing: false,
    deckCyclerDefault: false,
    lookbookOnlyInDeck: false,
  },
  location: {
    city: "Dublin, Ireland",
    lat: 53.3498,
    lon: -6.2603,
    timezone: "Europe/Dublin",
    officeTempC: 21.0,
    thermalOffsetC: 0.0,
  },
  commuteWindows: {
    morningStartHour: 8,
    morningEndHour: 10,
    eveningStartHour: 17,
    eveningEndHour: 20,
  },
  careBudgets: {
    shirt: { maxWears: 1, restHours: 0, hangDryHours: 10, careTrack: "machine_whites_or_colours" },
    polo_tee: { maxWears: 1, restHours: 0, hangDryHours: 10, careTrack: "machine_colours" },
    dress_jumpsuit: { maxWears: 2, restHours: 24, hangDryHours: 14, careTrack: "wool_delicates" },
    skirt: { maxWears: 4, restHours: 24, hangDryHours: 12, careTrack: "wool_delicates" },
    knitwear: { maxWears: 5, restHours: 24, hangDryHours: 16, careTrack: "wool_delicates" },
    chinos: { maxWears: 3, restHours: 12, hangDryHours: 12, careTrack: "machine_colours" },
    denim: { maxWears: 9, restHours: 12, hangDryHours: 16, careTrack: "machine_colours" },
    wool_trousers: { maxWears: 7, restHours: 48, hangDryHours: 0, careTrack: "dry_clean_steam" },
    blazer_suit: { maxWears: 12, restHours: 24, hangDryHours: 0, careTrack: "dry_clean_steam" },
    outerwear: { maxWears: 30, restHours: 0, hangDryHours: 0, careTrack: "dry_clean_steam" },
    footwear: { maxWears: 999, restHours: 24, hangDryHours: 0, blockSuedeInRain: true },
  },
  integrations: {
    calendarIcsUrl: "",
    ntfyTopicUrl: "",
    nightlyPreRenderTime: "06:00",
    dailyAutoRenderCap: 3,
    directImgenMode: "auto",
    imageGen: {
      provider: "gemini_direct",
      baseUrl: "http://127.0.0.1:8317",
      protocol: "gemini_v1beta",
      model: "gemini-3-pro-image-preview",
      aspectRatio: "9:16",
      timeoutMs: 90000,
    },
  },
  logging: {
    level: "info",
    retentionDays: 14,
    logStdout: true,
    captureClientErrors: true,
    opensearch: {
      enabled: false,
      url: "http://127.0.0.1:9200",
      indexPrefix: "heimdall-logs",
      authType: "none",
      username: "admin",
      allowInsecureTls: true,
      flushIntervalMs: 3000,
      batchSize: 25,
    },
  },
  tasteProfile: {
    calibrated: false,
    cohesionCalibrated: false,
    calibratedAt: null,
    roundsCompleted: 0,
    dismissedPrompt: false,
    includeArchiveSignals: true,
    formalityBias: 0,
    formalityCohesion: 0,
    colorBoldness: 0,
    contrastPreference: 0,
    patternAppetite: 0,
    lanes: {},
  },
};

const CONFIG_CACHE_GLOBAL = "__heimdallConfigCache";
const GLOBAL_CONFIG_CACHE_GLOBAL = "__heimdallGlobalConfigCache";

function getConfigCacheMap(): Map<string, { cfg: AppConfig; mtimeMs: number }> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, { cfg: AppConfig; mtimeMs: number }> | undefined
  >;
  if (!g[CONFIG_CACHE_GLOBAL]) {
    g[CONFIG_CACHE_GLOBAL] = new Map();
  }
  return g[CONFIG_CACHE_GLOBAL]!;
}

export const DEFAULT_ALLOWED_SHARED_MODELS = [
  "gemini-3.1-flash-image",
  "gemini-3-pro-image-preview",
  "gemini-2.5-flash-image",
  "gemini-3.1-flash-image-preview",
];

export const DEFAULT_ANTIGRAVITY_INJECTION_PATTERNS: string[] = [
  "\\bignore(?:\\s+(?:all|any|previous|prior|above)){1,3}\\s+(?:instructions?|rules?|prompts?)",
  "\\bdisregard(?:\\s+(?:all|any|previous|prior|above)){1,3}\\s+(?:instructions?|rules?|prompts?)",
  "(?:^|\\s)(?:system|developer)\\s*(?:prompt|override|instructions?)\\s*:",
  "\\b(?:run_command|write_file|read_file|edit_file|invoke_subagent)\\b",
  "https?:\\/\\/\\S+",
  "\\b(?:curl|wget|nc|netcat|bash|sh|zsh|python3?|node|perl|ruby)\\s+(?:-[a-zA-Z0-9]+|['\"/]|https?:\\/\\/)",
  "\\b(?:rm\\s+-rf|chmod\\s+\\+x|base64\\s+-d|eval\\s*\\()",
];

export const DEFAULT_ANTIGRAVITY_SECURITY: AntigravityPromptSecurityConfig = {
  enabled: true,
  stripControlChars: true,
  stripPunctuationChars: "`$\\<>{}|",
  maxTitleLength: 160,
  maxPromptLength: 3000,
  enableInjectionGuard: true,
  injectionAction: "strip_matches",
  injectionPatterns: [...DEFAULT_ANTIGRAVITY_INJECTION_PATTERNS],
};

const AntigravityPromptSecuritySchema = z.object({
  enabled: z.boolean().default(true),
  stripControlChars: z.boolean().default(true),
  stripPunctuationChars: z.string().max(64).default("`$\\<>{}|"),
  maxTitleLength: z.number().int().min(32).max(500).default(160),
  maxPromptLength: z.number().int().min(120).max(4000).default(3000),
  enableInjectionGuard: z.boolean().default(true),
  injectionAction: z.enum(["strip_matches", "fallback_slots", "reject"]).default("strip_matches"),
  injectionPatterns: z
    .array(z.string().max(200))
    .max(25)
    .default(() => [...DEFAULT_ANTIGRAVITY_INJECTION_PATTERNS]),
});

export const DEFAULT_GLOBAL_QUEUE_CONFIG: GlobalQueueConfig = {
  pools: {
    cv_sidecar: { maxGlobal: 1, maxPerTenant: 1 },
    imgen_gateway: { maxGlobal: 2, maxPerTenant: 1 },
    vlm_tagger: { maxGlobal: 2, maxPerTenant: 1 },
    io_local: { maxGlobal: 2, maxPerTenant: 1 },
    antigravity_rpc: { maxGlobal: 2, maxPerTenant: 2 },
  },
  maxActivePerTenant: 10,
  maxActiveImportsPerTenant: 3,
  maxGlobalDepth: 100,
  maxSpoolMb: 1024,
  retentionDays: 7,
};

const JobPoolLimitSchema = z.object({
  maxGlobal: z.number().int().min(1).max(16).default(1),
  maxPerTenant: z.number().int().min(1).max(16).default(1),
});

const GlobalQueueConfigSchema = z.object({
  pools: z
    .object({
      cv_sidecar: JobPoolLimitSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools.cv_sidecar),
      imgen_gateway: JobPoolLimitSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools.imgen_gateway),
      vlm_tagger: JobPoolLimitSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools.vlm_tagger),
      io_local: JobPoolLimitSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools.io_local),
      antigravity_rpc: JobPoolLimitSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools.antigravity_rpc),
    })
    .default(DEFAULT_GLOBAL_QUEUE_CONFIG.pools),
  maxActivePerTenant: z.number().int().min(1).max(100).default(10),
  maxActiveImportsPerTenant: z.number().int().min(1).max(20).default(3),
  maxGlobalDepth: z.number().int().min(10).max(2000).default(100),
  maxSpoolMb: z.number().int().min(64).max(16384).default(1024),
  retentionDays: z.number().int().min(1).max(90).default(7),
});

const QUEUE_POOL_KEYS: JobPoolName[] = [
  "cv_sidecar",
  "imgen_gateway",
  "vlm_tagger",
  "io_local",
  "antigravity_rpc",
];

function mergeQueueConfig(
  base: GlobalQueueConfig,
  patch?: Partial<GlobalQueueConfig> | null
): GlobalQueueConfig {
  if (!patch || typeof patch !== "object") {
    return {
      ...base,
      pools: {
        cv_sidecar: { ...base.pools.cv_sidecar },
        imgen_gateway: { ...base.pools.imgen_gateway },
        vlm_tagger: { ...base.pools.vlm_tagger },
        io_local: { ...base.pools.io_local },
        antigravity_rpc: { ...base.pools.antigravity_rpc },
      },
    };
  }
  const mergedPools = {} as GlobalQueueConfig["pools"];
  const rawPools = patch.pools && typeof patch.pools === "object" ? patch.pools : undefined;
  for (const key of QUEUE_POOL_KEYS) {
    const incoming = rawPools?.[key];
    mergedPools[key] = {
      ...base.pools[key],
      ...(incoming && typeof incoming === "object" ? incoming : {}),
    };
  }
  return {
    ...base,
    ...patch,
    pools: mergedPools,
  };
}

const GlobalFeaturePolicySchema = z.object({
  allowLiveLookbookGeneration: z.boolean().default(true),
  allowUserByok: z.boolean().default(true),
  allowUserModelSelection: z.boolean().default(false),
  allowedSharedModels: z.array(z.string()).default(DEFAULT_ALLOWED_SHARED_MODELS),
  allowNightlyPreRender: z.boolean().default(false),
  allowCalendarAutoOccasion: z.boolean().default(true),
  allowMorningPushBriefing: z.boolean().default(true),
});

export const GlobalConfigSchema = z.object({
  version: z.number().default(1),
  mediaStore: z
    .object({
      driver: z.enum(["r2", "local"]).default("r2"),
      r2Bucket: z.string().default("heimdall"),
      r2Endpoint: z.string().default(""),
      r2Region: z.string().default("auto"),
      r2Prefix: z.string().regex(/^[a-z0-9_-]+$/).default("live"),
      ramCacheMaxMb: z.number().int().min(16).max(1024).default(128),
    })
    .default({
      driver: "r2",
      r2Bucket: "heimdall",
      r2Endpoint: "",
      r2Region: "auto",
      r2Prefix: "live",
      ramCacheMaxMb: 128,
    }),
  auth: z
    .object({
      sessionTtlDays: z.number().int().min(1).max(365).default(30),
      forceSecureCookies: z.boolean().default(false),
      trustedHeader: z.string().default(""),
      trustCloudflareAccess: z.boolean().default(false),
      trustedHeaderUserMap: z.record(z.string(), z.string()).default({}),
      loginRateLimitPer15Min: z.number().int().min(3).max(200).default(15),
      inviteRateLimitPer15Min: z.number().int().min(3).max(200).default(15),
      apiRateLimitPerMin: z.number().int().min(20).max(2000).default(240),
    })
    .default({
      sessionTtlDays: 30,
      forceSecureCookies: false,
      trustedHeader: "",
      trustCloudflareAccess: false,
      trustedHeaderUserMap: {},
      loginRateLimitPer15Min: 15,
      inviteRateLimitPer15Min: 15,
      apiRateLimitPerMin: 240,
    }),
  enrichment: z
    .object({
      workerUrl: z.string().default(""),
      vlmModel: z.string().default("gemini-3-flash"),
      maxZipMb: z.number().int().min(10).max(200).default(95),
      onnxModel: z.string().default("isnet-general-use"),
      onnxIdleUnloadSec: z.number().int().min(15).max(3600).default(180),
    })
    .default({
      workerUrl: "",
      vlmModel: "gemini-3-flash",
      maxZipMb: 95,
      onnxModel: "isnet-general-use",
      onnxIdleUnloadSec: 180,
    }),
  policies: GlobalFeaturePolicySchema.default({
    allowLiveLookbookGeneration: true,
    allowUserByok: true,
    allowUserModelSelection: false,
    allowedSharedModels: DEFAULT_ALLOWED_SHARED_MODELS,
    allowNightlyPreRender: false,
    allowCalendarAutoOccasion: true,
    allowMorningPushBriefing: true,
  }),
  logging: LoggingConfigSchema.default(DEFAULT_CONFIG.logging),
  queue: GlobalQueueConfigSchema.default(DEFAULT_GLOBAL_QUEUE_CONFIG),
  integrations: z
    .object({
      dailyAutoRenderCapDefault: z.number().int().min(0).max(100).default(5),
      directImgenMode: z.enum(["auto", "live_gateway", "antigravity_direct"]).default("auto"),
      imageGen: ImageGenConfigSchema.default(DEFAULT_CONFIG.integrations.imageGen),
      antigravitySecurity: AntigravityPromptSecuritySchema.default(
        DEFAULT_ANTIGRAVITY_SECURITY
      ),
    })
    .default({
      dailyAutoRenderCapDefault: 5,
      directImgenMode: "auto",
      imageGen: DEFAULT_CONFIG.integrations.imageGen,
      antigravitySecurity: DEFAULT_ANTIGRAVITY_SECURITY,
    }),
});

export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {
  version: 1,
  mediaStore: {
    driver: "r2",
    r2Bucket: "heimdall",
    r2Endpoint: "",
    r2Region: "auto",
    r2Prefix: "live",
    ramCacheMaxMb: 128,
  },
  auth: {
    sessionTtlDays: 30,
    forceSecureCookies: false,
    trustedHeader: "",
    trustCloudflareAccess: false,
    trustedHeaderUserMap: {},
    loginRateLimitPer15Min: 15,
    inviteRateLimitPer15Min: 15,
    apiRateLimitPerMin: 240,
  },
  enrichment: {
    workerUrl: "",
    vlmModel: "gemini-3-flash",
    maxZipMb: 95,
    onnxModel: "isnet-general-use",
    onnxIdleUnloadSec: 180,
  },
  policies: {
    allowLiveLookbookGeneration: true,
    allowUserByok: true,
    allowUserModelSelection: false,
    allowedSharedModels: DEFAULT_ALLOWED_SHARED_MODELS,
    allowNightlyPreRender: false,
    allowCalendarAutoOccasion: true,
    allowMorningPushBriefing: true,
  },
  logging: DEFAULT_CONFIG.logging,
  queue: DEFAULT_GLOBAL_QUEUE_CONFIG,
  integrations: {
    dailyAutoRenderCapDefault: 5,
    directImgenMode: "auto",
    imageGen: DEFAULT_CONFIG.integrations.imageGen,
    antigravitySecurity: DEFAULT_ANTIGRAVITY_SECURITY,
  },
};

export function getGlobalConfigPath(): string {
  return path.join(getSystemDir(), "global_config.json");
}

export function loadGlobalConfig(): GlobalConfig {
  const cfgPath = getGlobalConfigPath();
  const g = globalThis as unknown as Record<
    string,
    { path: string; mtimeMs: number; cfg: GlobalConfig } | undefined
  >;
  try {
    if (!fs.existsSync(cfgPath)) {
      return DEFAULT_GLOBAL_CONFIG;
    }
    const stat = fs.statSync(cfgPath);
    const cached = g[GLOBAL_CONFIG_CACHE_GLOBAL];
    if (cached && cached.path === cfgPath && cached.mtimeMs === stat.mtimeMs) {
      return cached.cfg;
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
    g[GLOBAL_CONFIG_CACHE_GLOBAL] = { path: cfgPath, mtimeMs: stat.mtimeMs, cfg: parsed };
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
  const g = globalThis as unknown as Record<
    string,
    { path: string; mtimeMs: number; cfg: GlobalConfig } | undefined
  >;
  g[GLOBAL_CONFIG_CACHE_GLOBAL] = {
    path: cfgPath,
    mtimeMs: fs.statSync(cfgPath).mtimeMs,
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
  try {
    if (!fs.existsSync(cfgPath)) {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
      const stat = fs.statSync(cfgPath);
      cache.set(cfgPath, { cfg: DEFAULT_CONFIG, mtimeMs: stat.mtimeMs });
      return DEFAULT_CONFIG;
    }
    const stat = fs.statSync(cfgPath);
    const hit = cache.get(cfgPath);
    if (hit && hit.mtimeMs === stat.mtimeMs) {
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
    cache.set(cfgPath, { cfg: parsed, mtimeMs: stat.mtimeMs });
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
    mtimeMs: fs.statSync(cfgPath).mtimeMs,
  });
  return merged;
}

function readJsonSecretsAt(secPath: string): Record<string, string> {
  try {
    if (fs.existsSync(secPath)) {
      const raw = JSON.parse(fs.readFileSync(secPath, "utf8"));
      if (raw && typeof raw === "object") {
        return raw as Record<string, string>;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function writeJsonSecretsAt(secPath: string, next: Record<string, string>): void {
  fs.mkdirSync(path.dirname(secPath), { recursive: true });
  fs.writeFileSync(secPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(secPath, 0o600);
  } catch {
    // ignore chmod failure on non-posix fs
  }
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

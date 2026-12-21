import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getCurrentTenant } from "./tenant-context";

/**
 * @module lib/core/config-schemas
 * OWNS: Zod schemas, default configs, deep-merge helpers, and path/slug validators for global and tenant config.
 * COLLABORATORS: `./tenant-context`, re-exported and wrapped by `./config.ts`
 * INVARIANTS & TRAPS: Zero-`.env` contract; always honors `process.env.HEIMDALL_DATA_DIR`.
 * DEBUG TRIAGE: Config write rejected or silently falls back -> Zod schema + `validateUserSlug()`.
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
    nightlyPreRenderTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "nightlyPreRenderTime must be HH:MM (24 hour)")
      .default("06:00"),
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

export function mergeQueueConfig(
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

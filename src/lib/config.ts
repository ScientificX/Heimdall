import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppConfig, LaneTasteWeights, StyleLaneId, TasteProfileConfig } from "./types";
import { DEFAULT_LANE_WEIGHTS, STYLE_LANE_IDS } from "./taste-lanes";

export function getDataDir(): string {
  return path.join(process.cwd(), "data");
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

let cachedConfig: AppConfig | null = null;
let cachedMtimeMs = 0;

export function getConfigPath(): string {
  return path.join(getDataDir(), "config.json");
}

export function getSecretsPath(): string {
  return path.join(getDataDir(), "secrets.local.json");
}

export function loadConfig(): AppConfig {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
      cachedConfig = DEFAULT_CONFIG;
      return DEFAULT_CONFIG;
    }
    const stat = fs.statSync(cfgPath);
    if (cachedConfig && stat.mtimeMs === cachedMtimeMs) {
      return cachedConfig;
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
    cachedConfig = parsed;
    cachedMtimeMs = stat.mtimeMs;
    return parsed;
  } catch {
    return DEFAULT_CONFIG;
  }
}

export function saveConfig(partial: Partial<AppConfig>): AppConfig {
  const current = loadConfig();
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
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), "utf8");
  cachedConfig = merged;
  cachedMtimeMs = fs.statSync(cfgPath).mtimeMs;
  return merged;
}

function readSecretsFile(): Record<string, string> {
  const secPath = getSecretsPath();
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

function writeSecretsFile(next: Record<string, string>): void {
  const secPath = getSecretsPath();
  fs.mkdirSync(path.dirname(secPath), { recursive: true });
  fs.writeFileSync(secPath, JSON.stringify(next, null, 2), "utf8");
}

function readSecretField(key: string): string | null {
  const raw = readSecretsFile();
  if (typeof raw[key] === "string" && raw[key].trim()) {
    return raw[key].trim();
  }
  return null;
}

function writeSecretField(key: string, val: string): void {
  const raw = readSecretsFile();
  const trimmed = val.trim();
  if (trimmed) {
    raw[key] = trimmed;
  } else {
    delete raw[key];
  }
  writeSecretsFile(raw);
}

export function getGeminiApiKey(): string | null {
  return readSecretField("geminiApiKey");
}

export function saveGeminiApiKey(apiKey: string): void {
  writeSecretField("geminiApiKey", apiKey);
}

export function getCliProxyApiKey(): string | null {
  return readSecretField("cliProxyApiKey");
}

export function saveCliProxyApiKey(apiKey: string): void {
  writeSecretField("cliProxyApiKey", apiKey);
}

export function getOpenSearchPassword(): string | null {
  return readSecretField("opensearchPassword");
}

export function saveOpenSearchPassword(password: string): void {
  writeSecretField("opensearchPassword", password);
}

export function getOpenSearchApiKey(): string | null {
  return readSecretField("opensearchApiKey");
}

export function saveOpenSearchApiKey(apiKey: string): void {
  writeSecretField("opensearchApiKey", apiKey);
}

export function hasOpenSearchSecret(): boolean {
  return Boolean(getOpenSearchPassword() || getOpenSearchApiKey());
}

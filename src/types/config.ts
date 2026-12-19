import type { GlobalQueueConfig } from "./jobs";
import type { LoggingConfig } from "./logging";
import type {
  AntigravityPromptSecurityConfig,
  BakeQueuePackSummary,
  DirectImgenMode,
  ImageGenConfig,
  ImageGenProvider,
} from "./lookbook";
import type { TasteProfileConfig } from "./taste";
import type { DayMode, StylePackId } from "./wardrobe";

export type MediaStoreDriver = "r2" | "local";

export interface GlobalMediaStoreConfig {
  driver: MediaStoreDriver;
  r2Bucket: string;
  r2Endpoint: string;
  r2Region: string;
  r2Prefix: string;
  ramCacheMaxMb: number;
}

export interface GlobalAuthConfig {
  sessionTtlDays: number;
  forceSecureCookies: boolean;
  trustedHeader: string;
  trustCloudflareAccess: boolean;
  trustedHeaderUserMap: Record<string, string>;
  loginRateLimitPer15Min: number;
  inviteRateLimitPer15Min: number;
  apiRateLimitPerMin: number;
}

export interface GlobalEnrichmentConfig {
  workerUrl: string;
  vlmModel: string;
  maxZipMb: number;
  onnxModel: string;
  onnxIdleUnloadSec: number;
}

export interface GlobalFeaturePolicyConfig {
  allowLiveLookbookGeneration: boolean;
  allowUserByok: boolean;
  allowUserModelSelection: boolean;
  allowedSharedModels: string[];
  allowNightlyPreRender: boolean;
  allowCalendarAutoOccasion: boolean;
  allowMorningPushBriefing: boolean;
}

export interface GlobalConfig {
  version: number;
  mediaStore: GlobalMediaStoreConfig;
  auth: GlobalAuthConfig;
  enrichment: GlobalEnrichmentConfig;
  policies: GlobalFeaturePolicyConfig;
  logging: LoggingConfig;
  queue: GlobalQueueConfig;
  integrations: {
    dailyAutoRenderCapDefault: number;
    directImgenMode: DirectImgenMode;
    imageGen: ImageGenConfig;
    antigravitySecurity: AntigravityPromptSecurityConfig;
  };
}

export interface InstancePolicySummary {
  allowLiveLookbookGeneration: boolean;
  allowUserByok: boolean;
  allowUserModelSelection: boolean;
  allowedSharedModels: string[];
  allowNightlyPreRender: boolean;
  allowCalendarAutoOccasion: boolean;
  allowMorningPushBriefing: boolean;
  sharedProvider: ImageGenProvider;
  sharedModel: string;
  hasSharedGatewayKey: boolean;
}

export interface UserProfileConfig {
  displayName: string;
  stylePack: StylePackId;
  subjectDescription: string;
  appearanceNotes: string;
  buildSummary: string;
  backdropSetting: string;
  referencePhotoPath?: string;
}

export interface AppConfig {
  version: number;
  userProfile: UserProfileConfig;
  features: {
    liveLookbookGeneration: boolean;
    nightlyPreRender: boolean;
    studioCutoutView: boolean;
    commuteSliceWeather: boolean;
    tasteLearning: boolean;
    wishlistPreview: boolean;
    includeIncomingOrders: boolean;
    calendarAutoOccasion: boolean;
    morningPushBriefing: boolean;
    deckCyclerDefault: boolean;
    lookbookOnlyInDeck: boolean;
  };
  location: {
    city: string;
    lat: number;
    lon: number;
    timezone: string;
    officeTempC: number;
    thermalOffsetC: number;
  };
  commuteWindows: {
    morningStartHour: number;
    morningEndHour: number;
    eveningStartHour: number;
    eveningEndHour: number;
  };
  careBudgets: Record<
    string,
    {
      maxWears: number;
      restHours: number;
      hangDryHours: number;
      careTrack?: string;
      blockSuedeInRain?: boolean;
    }
  >;
  integrations: {
    calendarIcsUrl: string;
    ntfyTopicUrl: string;
    nightlyPreRenderTime: string;
    dailyAutoRenderCap: number;
    directImgenMode: DirectImgenMode;
    imageGen: ImageGenConfig;
  };
  logging: LoggingConfig;
  tasteProfile: TasteProfileConfig;
}

export interface NightlySchedulerModeOutcome {
  mode: DayMode;
  status:
    | "dispatched"
    | "deduplicated"
    | "no_candidate"
    | "cap_reached"
    | "duplicate"
    | "failed"
    | "skipped";
  signatureHash?: string;
  engine?: string;
  jobId?: string;
  reason?: string;
  packed?: boolean;
  packSummary?: BakeQueuePackSummary;
}

export interface NightlySchedulerStatus {
  enabled: boolean;
  liveGenerationEnabled: boolean;
  policyAllowed: boolean;
  time: string;
  timezone: string;
  due: boolean;
  running: boolean;
  dailyAutoRenderCap: number;
  todayLiveRendersCount: number;
  lastRunDate: string | null;
  lastRunAt: string | null;
  lastTraceId: string | null;
  lastOutcome: string | null;
  lastDispatched: number | null;
  lastOutcomes: NightlySchedulerModeOutcome[];
}

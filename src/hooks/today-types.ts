import type { CompletionTone } from "@/components/ui/HeimdallLoader";
import type {
  AntigravityBakeJob,
  AntigravityBridgeStatus,
  AppConfig,
  ArchivedCombination,
  BakeQueueItem,
  CalibrationOverviewPayload,
  CurrentUserPayload,
  DailyForecastSummary,
  DayMode,
  DirectImgenMode,
  FocusedOutfitResolution,
  FormalityCombinationAudit,
  Garment,
  InstancePolicySummary,
  NightlySchedulerStatus,
  ScoredOutfit,
  VisionRetagQueueState,
} from "@/types";

export interface AppStatePayload {
  currentUser?: CurrentUserPayload;
  instancePolicy?: InstancePolicySummary;
  profileRefUrl?: string | null;
  config: AppConfig;
  hasGeminiKey: boolean;
  hasCliProxyKey: boolean;
  liveGatewayReady?: boolean;
  adminDirectImgenMode?: DirectImgenMode;
  antigravityBridge?: AntigravityBridgeStatus;
  antigravityJobs?: AntigravityBakeJob[];
  activeBakingHashes?: string[];
  todayLiveRendersCount: number;
  bakeQueue: BakeQueueItem[];
  retagQueue?: VisionRetagQueueState;
  archivedCombinations: ArchivedCombination[];
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  todayWeather: DailyForecastSummary;
  forecasts: DailyForecastSummary[];
  nightlyScheduler?: NightlySchedulerStatus;
  garments: Garment[];
  lookbooksCount: number;
  todayOutfits: ScoredOutfit[];
  focusedOutfit?: FocusedOutfitResolution | null;
  weekPlan: { day: DailyForecastSummary; mode: DayMode; outfit: ScoredOutfit | null }[];
}

export interface NotifyOptions {
  tone?: CompletionTone;
  category?: string;
  detail?: string;
  durationMs?: number;
  ttlMs?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export type GarmentCategory =
  | "outerwear"
  | "blazer_suit"
  | "knitwear"
  | "shirt"
  | "polo_tee"
  | "dress_jumpsuit"
  | "skirt"
  | "trousers"
  | "footwear"
  | "accessory";

export type ColorFamily =
  | "white"
  | "cream_stone"
  | "grey"
  | "charcoal"
  | "black"
  | "navy"
  | "light_blue"
  | "mid_blue"
  | "green"
  | "olive"
  | "brown"
  | "tan_camel"
  | "burgundy_plum"
  | "pink"
  | "rust_terracotta"
  | "multi";

export type PatternType =
  | "solid"
  | "micro_houndstooth"
  | "medium_houndstooth"
  | "fine_stripe"
  | "bold_stripe"
  | "pinstripe_chalk"
  | "check_plaid"
  | "textured_weave"
  | "graphic_print"
  | "patchwork";

export type FitSilhouette =
  | "boot_friendly_straight_wide"
  | "regular_tailored"
  | "slim_tapered"
  | "relaxed_casual"
  | "na";

export type LaundryState =
  | "clean_ready"
  | "airing_rest"
  | "in_hamper"
  | "hang_drying"
  | "needs_ironing"
  | "dry_clean_queue";

export type InventoryStatus = "owned" | "incoming" | "wishlist";

export type DayMode =
  | "office_smart"
  | "zero_iron_rush"
  | "sharp_tailoring"
  | "casual_weekend"
  | "evening_drinks";

export interface OklchSwatch {
  hex: string;
  L: number;
  C: number;
  H: number;
  weight?: number;
  undertone: "cool" | "warm" | "neutral";
  value: "light" | "mid" | "dark";
}

export interface Garment {
  id: string;
  name: string;
  brand: string | null;
  category: GarmentCategory;
  subcategory: string;
  primaryColor: string;
  colorFamily: ColorFamily;
  dominantHex: string;
  oklch: { L: number; C: number; H: number };
  undertone: "cool" | "warm" | "neutral";
  value: "light" | "mid" | "dark";
  swatches: OklchSwatch[];
  pattern: PatternType;
  fabric: string;
  fitSilhouette: FitSilhouette;
  sleeveType: "long" | "short" | "sleeveless" | "na";
  collarType: string;
  careLevel: "non_iron" | "low_crease" | "needs_iron" | "dry_clean_only" | "wipe_brush";
  careTrack: string;
  formality: number; // 1..5
  warmth: number; // 1..5
  rainSafe: boolean;
  suede: boolean;
  officeFriendly: boolean;
  status: InventoryStatus;
  laundryState: LaundryState;
  wearsSinceWash: number;
  maxWearsOverride: number | null;
  totalWears: number;
  costEur: number | null;
  lastWornAt: string | null;
  stateChangedAt: string | null;
  readyAt: string | null;
  cardImage: string;
  cutoutImage: string;
  segmented: boolean;
  notes: string;
  twinGroup?: string | null;
  suitGroup?: string | null;
}

export interface WeatherSlice {
  label: string;
  tempC: number;
  feelsLikeC: number;
  rainProbPct: number;
  rainMm: number;
  windKmh: number;
  summary: string;
}

export interface DailyForecastSummary {
  date: string;
  dayName: string;
  morningCommute: WeatherSlice;
  officeIndoor: WeatherSlice;
  eveningReturn: WeatherSlice;
  commuteRainRisk: boolean;
  effectiveTempC: number;
}

export type ImageGenProvider = "gemini_direct" | "cli_proxy_api";
export type ImageGenProtocol = "gemini_v1beta" | "openai_chat";
export type DirectImgenMode = "auto" | "live_gateway" | "antigravity_direct";

export interface LookbookRenderMeta {
  source: "live" | "triptych" | "antigravity" | "manual";
  provider?: ImageGenProvider;
  protocol?: string;
  model?: string;
  refMode?: "direct_cards" | "panel_boards" | "single_cards";
  requestedImageSize?: "1K" | "2K" | "4K";
  fellBackFromImageSize?: boolean;
  fellBackFromAspectRatio?: boolean;
  rawWidth?: number;
  rawHeight?: number;
  panelRawWidth?: number;
  panelRawHeight?: number;
  backdropId?: string;
  degraded?: boolean;
  degradedReasons?: string[];
}

export interface AntigravityBridgeStatus {
  connected: boolean;
  reason?: string;
}

export interface AntigravityBakeJobItemMeta {
  signatureHash: string;
  semanticKey: string;
  title: string;
  garmentIds: string[];
}

export interface AntigravityBakeJob {
  jobId: string;
  conversationId: string;
  dispatchTraceId?: string;
  mode: "flush_queue" | "direct_single";
  title: string;
  signatureHashes: string[];
  completedHashes: string[];
  items?: AntigravityBakeJobItemMeta[];
  replaceExisting?: boolean;
  rotationSalt?: string;
  status: "running" | "completed" | "partial" | "failed";
  runState: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type OpenSearchAuthType = "none" | "basic" | "api_key";

export interface OpenSearchConfig {
  enabled: boolean;
  url: string;
  indexPrefix: string;
  authType: OpenSearchAuthType;
  username: string;
  allowInsecureTls: boolean;
  flushIntervalMs: number;
  batchSize: number;
}

export interface LoggingConfig {
  level: LogLevel;
  retentionDays: number;
  logStdout: boolean;
  captureClientErrors: boolean;
  opensearch: OpenSearchConfig;
}

export interface StructuredLogEntry {
  "@timestamp": string;
  eventId: string;
  level: LogLevel;
  traceId: string;
  jobId?: string;
  service: string;
  category: string;
  event: string;
  userId?: string;
  userSlug?: string;
  ok?: boolean;
  durationMs?: number;
  signatureHash?: string;
  message?: string;
  error?: string;
  meta?: Record<string, unknown>;
}

export interface OpenSearchSinkStats {
  enabled: boolean;
  bufferedCount: number;
  shippedCount: number;
  failedCount: number;
  lastFlushAt: string | null;
  lastError: string | null;
  circuitOpenUntil: string | null;
}

export type FormalityBucketId =
  | "sharp_tailoring"
  | "smart_casual_tailoring"
  | "elevated_smart_casual"
  | "high_low_mix"
  | "relaxed_street";

export type StyleLaneId =
  | "sharp_tailoring"
  | "office_smart"
  | "evening_drinks"
  | "casual_weekend";

export type CalibrationLaneId = StyleLaneId | "high_low_audit";

export interface LaneTasteWeights {
  calibrated: boolean;
  calibratedAt: string | null;
  roundsCompleted: number;
  formalityBias: number;
  colorBoldness: number;
  contrastPreference: number;
  patternAppetite: number;
}

export interface TasteProfileConfig {
  calibrated: boolean;
  cohesionCalibrated?: boolean;
  calibratedAt: string | null;
  roundsCompleted: number;
  dismissedPrompt: boolean;
  includeArchiveSignals: boolean;
  formalityBias: number;
  formalityCohesion: number;
  colorBoldness: number;
  contrastPreference: number;
  patternAppetite: number;
  lanes: Partial<Record<StyleLaneId, LaneTasteWeights>>;
}

export interface OutfitStyleFeatures {
  avgFormality: number;
  minFormality: number;
  maxFormality: number;
  formalitySpread: number;
  colorBoldness: number;
  contrastDeltaL: number;
  patternIntensity: number;
  bucket: FormalityBucketId;
  rolePairKeys: string[];
}

export interface FormalityBucketSummary {
  id: FormalityBucketId;
  label: string;
  description: string;
  lookbookCount: number;
  archivedCount: number;
  sampleImage: string | null;
  avgFormality: number;
  avgSpread: number;
}

export interface FormalityCombinationAudit {
  buckets: FormalityBucketSummary[];
  totalLookbooks: number;
  totalArchived: number;
  archiveDominantTraits: string[];
  recurringArchivedGarments: { id: string; name: string; count: number; cutoutImage: string }[];
  archiveDerivedPriors: {
    formalityBias: number;
    formalityCohesion: number;
    colorBoldness: number;
    contrastPreference: number;
    patternAppetite: number;
    penalizedRolePairs: { key: string; label: string; count: number; penalty: number }[];
  };
}

export interface TasteCalibrationCandidate {
  lookbookId: string;
  signatureHash: string;
  semanticKey: string;
  title: string;
  filePath: string;
  garmentIds: string[];
  bucket: FormalityBucketId;
  bucketLabel: string;
  features: OutfitStyleFeatures;
  createdAt?: string | null;
  version?: string | null;
}

export interface TasteCalibrationDuel {
  roundIndex: number;
  axisFocus:
    | "formality"
    | "cohesion"
    | "boldness"
    | "contrast"
    | "pattern"
    | "bucket_audit"
    | "within_lane_formality"
    | "silhouette";
  axisLabel: string;
  lane?: CalibrationLaneId;
  left: TasteCalibrationCandidate;
  right: TasteCalibrationCandidate;
}

export type TasteDuelChoice =
  | "left"
  | "right"
  | "both"
  | "skip"
  | "archive_left"
  | "archive_right";

export interface CalibrationDecisionSummary {
  id: number;
  sessionId: string;
  roundIndex: number;
  axisFocus: string;
  leftHash: string;
  rightHash: string;
  leftTitle: string;
  rightTitle: string;
  leftImage: string | null;
  rightImage: string | null;
  leftImageVersion?: string | null;
  rightImageVersion?: string | null;
  choice: TasteDuelChoice;
  createdAt: string;
}

export interface CalibrationLaneOverview {
  lane: CalibrationLaneId;
  eligibleLookbooks: number;
  loggedSwipes: number;
  meaningfulSwipes: number;
  archivedViaLane: number;
  trackedAffinityDeltas: number;
  lastActivityAt: string | null;
  recentDecisions: CalibrationDecisionSummary[];
}

export interface CalibrationOverviewPayload {
  lanes: Record<CalibrationLaneId, CalibrationLaneOverview>;
  totalLoggedSwipes: number;
  legacySwipeCount: number;
  totalPairwiseAffinities: number;
  trackedCalibrationAffinityRows: number;
}

export interface ImageGenConfig {
  provider: ImageGenProvider;
  baseUrl: string;
  protocol: ImageGenProtocol;
  model: string;
  aspectRatio: string;
  timeoutMs: number;
}

export interface BakeQueueItem {
  signatureHash: string;
  semanticKey: string;
  title: string;
  dayMode: DayMode;
  garmentIds: string[];
  referencePaths: string[];
  prompt: string;
  queuedAt: string;
}

export interface ArchivedCombination {
  signatureHash: string;
  twinSignature: string;
  semanticKey: string;
  title: string;
  dayMode: DayMode;
  garmentIds: string[];
  lookbookImage: string | null;
  reason: string;
  archivedAt: string;
}

export interface ArchivedFilter {
  hashes: Set<string>;
  twinKeys: Set<string>;
}

export type StylePackId = "menswear" | "womenswear" | "unisex";

export type UserRole = "admin" | "member";
export type UserStatus = "active" | "disabled";
export type MediaStoreDriver = "r2" | "local";

export interface AuthUser {
  id: string;
  slug: string;
  displayName: string;
  role: UserRole;
  dailyRenderQuota: number;
  status: UserStatus;
}

export interface CurrentUserPayload extends AuthUser {
  todaySharedRenders: number;
  todayByokRenders: number;
  hasSharedGeminiKey: boolean;
  hasSharedCliProxyKey: boolean;
  hasByokGeminiKey: boolean;
  hasByokCliProxyKey: boolean;
  mediaStoreDriver: MediaStoreDriver;
}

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

export type AntigravityInjectionAction = "strip_matches" | "fallback_slots" | "reject";

export interface AntigravityPromptSecurityConfig {
  enabled: boolean;
  stripControlChars: boolean;
  stripPunctuationChars: string;
  maxTitleLength: number;
  maxPromptLength: number;
  enableInjectionGuard: boolean;
  injectionAction: AntigravityInjectionAction;
  injectionPatterns: string[];
}

export type JobPoolName =
  | "cv_sidecar"
  | "imgen_gateway"
  | "vlm_tagger"
  | "io_local"
  | "antigravity_rpc";

export type JobStatus =
  | "queued"
  | "running"
  | "waiting_external"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export interface JobPoolLimitConfig {
  maxGlobal: number;
  maxPerTenant: number;
}

export interface GlobalQueueConfig {
  pools: Record<JobPoolName, JobPoolLimitConfig>;
  maxActivePerTenant: number;
  maxActiveImportsPerTenant: number;
  maxGlobalDepth: number;
  maxSpoolMb: number;
  retentionDays: number;
}

export interface JobRecord<
  TPayload = Record<string, unknown>,
  TCheckpoint = Record<string, unknown>,
  TResult = Record<string, unknown>,
> {
  id: string;
  userId: string;
  userSlug: string;
  type: string;
  pool: JobPoolName;
  stage: string;
  priority: number;
  status: JobStatus;
  idempotencyKey: string | null;
  payload: TPayload;
  checkpoint: TCheckpoint;
  result: TResult | null;
  progressDone: number;
  progressTotal: number;
  progressLabel: string;
  attempts: number;
  maxAttempts: number;
  runAfterMs: number;
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
  externalRef: string | null;
  nextPollAtMs: number | null;
  cancelRequested: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  traceId: string;
  createdAtMs: number;
  updatedAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
}

export type PublicJobSummary<TResult = Record<string, unknown>> = Omit<
  JobRecord<Record<string, unknown>, Record<string, unknown>, TResult>,
  "payload" | "checkpoint" | "leaseOwner" | "externalRef"
>;

export interface JobPoolStats {
  pool: JobPoolName;
  maxGlobal: number;
  maxPerTenant: number;
  running: number;
  queued: number;
  waitingExternal: number;
  paused: number;
}

export interface TenantJobPoolSummary {
  pool: JobPoolName;
  maxPerTenant: number;
  running: number;
  queued: number;
  waitingExternal: number;
  paused: number;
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

export interface StylePackSummary {
  id: StylePackId;
  label: string;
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

export interface OutfitSlots {
  baseTop: Garment;
  midLayer?: Garment | null;
  blazer?: Garment | null;
  outerwear?: Garment | null;
  trousers: Garment | null;
  footwear: Garment;
}

export interface ScoreBreakdown {
  colorHarmony: number; // 0..30
  patternBalance: number; // 0..15
  weatherAndThermal: number; // 0..20
  officePeelability: number; // 0..15
  silhouetteAndCollar: number; // 0..10
  rotationAndTaste: number; // 0..10
  oklchDeltaL: number;
}

export interface ScoredOutfit {
  signatureHash: string;
  semanticKey: string;
  dayMode: DayMode;
  slots: OutfitSlots;
  garmentIds: string[];
  totalScore: number;
  peeledScore: number;
  breakdown: ScoreBreakdown;
  whyItWorks: string[];
  cautions: string[];
  lookbookImage: string | null;
  lookbookMatchType: "exact" | "semantic_twin" | null;
  lookbookId?: string | null;
  lookbookVersion?: string | null;
  lookbookRenderMeta?: LookbookRenderMeta | null;
}

export type FocusedOutfitStatus =
  | "in_board"
  | "outside_top_limit"
  | "diversity_skipped"
  | "archived"
  | "in_laundry"
  | "inactive_scope"
  | "mode_or_weather_veto"
  | "pin_mismatch"
  | "not_found";

export interface FocusedOutfitResolution {
  signatureHash: string;
  status: FocusedOutfitStatus;
  outfit: ScoredOutfit | null;
  totalScoredRank?: number;
  reason?: string;
  title?: string;
  lookbookImage?: string | null;
  lookbookVersion?: string | null;
  suggestedMode?: DayMode;
  blockingGarments?: Array<{
    id: string;
    name: string;
    laundryState: LaundryState;
    status: InventoryStatus;
  }>;
}

export interface TripDayRequest {
  dayLabel: string;
  mode: DayMode;
  tempC: number;
  rainRisk: boolean;
}

export interface TripCapsulePlan {
  capsuleItems: Garment[];
  dailyOutfits: { day: TripDayRequest; outfit: ScoredOutfit }[];
  totalItemsCount: number;
  reuseEfficiency: number;
}

export type BridgePresetKey =
  | "mid_grey_flannel"
  | "brown_cavalry_twill"
  | "stone_chino"
  | "ecru_wide_wool_trousers"
  | "black_satin_midi_skirt"
  | "camel_structured_blazer"
  | "charcoal_pleated_trousers"
  | "ecru_heavy_overshirt"
  | "black_lug_chelsea_boots";

export interface OrphanRescueSuggestion {
  presetKey: BridgePresetKey;
  label: string;
  extra90Outfits: number;
}

export interface OrphanDiagnosisItem {
  id: string;
  name: string;
  category: GarmentCategory;
  subcategory: string;
  primaryColor: string;
  cutoutImage: string;
  totalWears: number;
  costEur: number | null;
  unlocked85Count: number;
  unlocked90Count: number;
  smartModes85Count: number;
  peakScore: number;
  reasonBadge: string;
  severity: "gap_bottleneck" | "fit_friction" | "seasonal_casual";
  explanation: string;
  rescueSuggestion: OrphanRescueSuggestion | null;
}

export interface CpwGarmentMetric {
  id: string;
  name: string;
  category: GarmentCategory;
  status: InventoryStatus;
  cutoutImage: string;
  costEur: number;
  totalWears: number;
  realizedCpwEur: number | null;
  projectedAnnualWears: number;
  projectedCpwEur: number;
  unlocked90Count: number;
}

export interface ClosetAnalyticsReport {
  summary: {
    totalActiveWearable: number;
    wornAtLeastOnce: number;
    unwornCount: number;
    utilizationPct: number;
    totalLoggedWears: number;
    workhorse90Count: number;
    orphanOrConstrainedCount: number;
    pricedItemsCount: number;
    trackedInvestmentEur: number;
    avgProjectedCpwEur: number;
  };
  topWorkhorses: {
    id: string;
    name: string;
    category: GarmentCategory;
    cutoutImage: string;
    totalWears: number;
    unlocked90Count: number;
    unlocked85Count: number;
    peakScore: number;
  }[];
  cpwMetrics: CpwGarmentMetric[];
  gapOpportunities: {
    presetKey: BridgePresetKey;
    name: string;
    costEur: number;
    totalNew90Outfits: number;
    rescuedGarmentsCount: number;
  }[];
  orphanDiagnostics: OrphanDiagnosisItem[];
}

export type EnrichmentJobStatus =
  | "queued"
  | "normalizing"
  | "tagging"
  | "segmenting"
  | "awaiting_review"
  | "committing"
  | "committed"
  | "failed";

export type EnrichmentSegmentationMethod = "auto" | "onnx" | "oklab";

export interface EnrichmentWorkerHealth {
  ok: boolean;
  workerUrl?: string;
  onnxEnabled?: boolean;
  onnxLoaded?: boolean;
  modelName?: string;
  idleUnloadSec?: number;
  error?: string;
}

export interface EnrichmentItemDraft {
  itemId: string;
  originalFilename: string;
  sheetIndex: number;
  cellLabel: string;
  deltaFromPrevSec: number | null;
  stagingCardPath: string;
  stagingCutoutPath: string;
  imageVersion: number;
  rotationCw: number;
  cardRotated?: boolean;
  segmented: boolean;
  segmentationMethod: "onnx" | "oklab" | "none";
  fgRatio: number;
  tagSource: "vlm" | "fallback";
  included: boolean;
  isDuplicateOf: string | null;
  isMultiItemPhoto: boolean;
  name: string;
  brand: string | null;
  category: GarmentCategory;
  subcategory: string;
  primaryColor: string;
  colorFamily: ColorFamily;
  dominantHex: string;
  oklch: { L: number; C: number; H: number };
  undertone: "warm" | "cool" | "neutral";
  value: "light" | "mid" | "dark";
  swatches: OklchSwatch[];
  pattern: PatternType;
  fabric: string;
  fitSilhouette: FitSilhouette;
  sleeveType: "long" | "short" | "sleeveless" | "na";
  collarType: string;
  careLevel: Garment["careLevel"];
  careTrack: string;
  formality: number;
  warmth: number;
  rainSafe: boolean;
  suede: boolean;
  officeFriendly: boolean;
  costEur: number | null;
  notes: string;
  committedGarmentId?: string;
}

export interface EnrichmentJobRecord {
  jobId: string;
  userSlug: string;
  stylePack: StylePackId;
  status: EnrichmentJobStatus;
  stageLabel: string;
  enableVlmTagging: boolean;
  segMethod: EnrichmentSegmentationMethod;
  totalItems: number;
  processedItems: number;
  sheetImagePaths: string[];
  items: EnrichmentItemDraft[];
  committedIds: string[];
  vlmModelUsed?: string;
  vlmWarning?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type VisionRetagScope = "fallback_queue" | "filtered" | "selected" | "all";

export interface VisionRetagQueueItem {
  id: string;
  targetType: "committed_garment" | "draft_item";
  garmentId?: string;
  jobId?: string;
  itemId?: string;
  name: string;
  originalFilename?: string;
  currentCategory: GarmentCategory;
  currentSubcategory: string;
  cardImage: string;
  reason: string;
  attempts: number;
  lastError?: string;
  queuedAt: string;
  updatedAt: string;
}

export interface VisionRetagQueueState {
  items: VisionRetagQueueItem[];
  running: boolean;
  processed: number;
  total: number;
  updatedCount: number;
  failedCount: number;
  modelUsed?: string;
  lastRunAt?: string;
  lastError?: string;
}

export type TriptychJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "quota_paused"
  | "failed";

export type TriptychTripletStatus =
  | "planned"
  | "compositing"
  | "generating"
  | "slicing"
  | "done"
  | "quota_paused"
  | "failed";

export interface TriptychPanelOutfitSummary {
  position: "left" | "center" | "right";
  signatureHash: string;
  semanticKey: string;
  dayMode: DayMode;
  styleLane: StyleLaneId;
  formalityBucket: FormalityBucketId;
  title: string;
  totalScore: number;
  garmentIds: string[];
  cutoutImages: string[];
  lookbookUrl: string | null;
  framingMode?: string;
  qaPassed?: boolean;
}

export interface TriptychTripletRecord {
  tripletIndex: number;
  lightingTheme: "daylight_tailoring" | "evening_city";
  status: TriptychTripletStatus;
  creditSource?: "shared" | "byok";
  seamConfidence?: number;
  panels: [
    TriptychPanelOutfitSummary,
    TriptychPanelOutfitSummary,
    TriptychPanelOutfitSummary,
  ];
  error?: string;
  completedAt?: string;
}

export interface TriptychJobRecord {
  jobId: string;
  userSlug: string;
  stylePack: StylePackId;
  source: "starter_mmu" | "bake_queue";
  useProfileRef: boolean;
  status: TriptychJobStatus;
  totalTriplets: number;
  completedTriplets: number;
  generatedLookbooksCount: number;
  creditsCharged: number;
  unlockedCalibrationLanes: StyleLaneId[];
  triplets: TriptychTripletRecord[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TriptychPreviewSummary {
  tripletCount: number;
  outfitCount: number;
  uniqueGarmentsCovered: number;
  totalActiveGarments: number;
  coveragePct: number;
  lanesReadyBefore: StyleLaneId[];
  lanesReadyAfter: StyleLaneId[];
  triplets: TriptychTripletRecord[];
}

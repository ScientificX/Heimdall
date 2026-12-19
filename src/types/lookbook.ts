import type { FormalityBucketId, StyleLaneId } from "./taste";
import type { DayMode, StylePackId } from "./wardrobe";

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

export interface BakeQueuePackSummary {
  mode: "packed" | "singles";
  tripletCount: number;
  singleCount: number;
  estimatedCredits: number;
  totalLooks: number;
  fallbackReason?: string;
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

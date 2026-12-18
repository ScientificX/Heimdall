import type { ColorFamily, FitSilhouette, Garment, GarmentCategory, OklchSwatch, PatternType, StylePackId } from "./wardrobe";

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

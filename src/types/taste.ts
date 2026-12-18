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

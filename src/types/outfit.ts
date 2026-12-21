import type { LookbookRenderMeta } from "./lookbook";
import type { DayMode, Garment, GarmentCategory, InventoryStatus, LaundryState } from "./wardrobe";

export interface OutfitSlots {
  baseTop: Garment;
  midLayer?: Garment | null;
  blazer?: Garment | null;
  outerwear?: Garment | null;
  trousers: Garment | null;
  footwear: Garment;
}

export interface CompactOutfitSlots {
  baseTop: string;
  midLayer?: string | null;
  blazer?: string | null;
  outerwear?: string | null;
  trousers: string | null;
  footwear: string;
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

export type CompactScoredOutfit = Omit<ScoredOutfit, "slots"> & {
  slots: CompactOutfitSlots;
};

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

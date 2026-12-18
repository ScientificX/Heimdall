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

export interface StylePackSummary {
  id: StylePackId;
  label: string;
}

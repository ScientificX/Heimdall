import { DAY_MODE_CATALOG } from "@/shared/day-modes";
import type { ColorFamily, DayMode, FitSilhouette, GarmentCategory, PatternType } from "@/types";

export interface SimFormState {
  presetKey?: string;
  label: string;
  name: string;
  category: GarmentCategory;
  subcategory: string;
  colorFamily: ColorFamily;
  primaryColor: string;
  dominantHex: string;
  oklch: { L: number; C: number; H: number };
  pattern: PatternType;
  fitSilhouette: FitSilhouette;
  formality: number;
  warmth: number;
  costEur: number;
  previewImage: string;
}

export const COLOR_HEX_DEFAULTS: Record<ColorFamily, { hex: string; L: number; C: number; H: number; label: string }> = {
  grey: { hex: "#7a7e85", L: 0.56, C: 0.015, H: 255, label: "mid grey" },
  charcoal: { hex: "#35383f", L: 0.33, C: 0.015, H: 260, label: "dark charcoal" },
  cream_stone: { hex: "#c8bfb0", L: 0.77, C: 0.025, H: 78, label: "warm light stone" },
  brown: { hex: "#3d2b24", L: 0.31, C: 0.032, H: 42, label: "dark chocolate brown" },
  tan_camel: { hex: "#b68f62", L: 0.65, C: 0.072, H: 68, label: "warm camel tan" },
  navy: { hex: "#1d283a", L: 0.27, C: 0.038, H: 258, label: "deep navy" },
  black: { hex: "#16181d", L: 0.2, C: 0.01, H: 265, label: "jet black" },
  white: { hex: "#f3f4f6", L: 0.95, C: 0.005, H: 250, label: "crisp white" },
  light_blue: { hex: "#a9c6e8", L: 0.79, C: 0.055, H: 245, label: "light sky blue" },
  mid_blue: { hex: "#41689c", L: 0.51, C: 0.085, H: 252, label: "mid ocean blue" },
  green: { hex: "#1b4b36", L: 0.37, C: 0.062, H: 156, label: "deep forest green" },
  olive: { hex: "#545e46", L: 0.46, C: 0.042, H: 128, label: "muted olive" },
  burgundy_plum: { hex: "#522838", L: 0.34, C: 0.062, H: 352, label: "deep burgundy plum" },
  pink: { hex: "#eac8d1", L: 0.84, C: 0.038, H: 355, label: "soft pastel pink" },
  rust_terracotta: { hex: "#984834", L: 0.48, C: 0.098, H: 36, label: "warm rust terracotta" },
  multi: { hex: "#64748b", L: 0.54, C: 0.04, H: 245, label: "multi-tone" },
};

export const SIM_PRESETS: SimFormState[] = [
  {
    presetKey: "mid_grey_flannel",
    label: "Mid-Grey Straight S120s Flannels (€169)",
    name: "Straight-Leg Mid-Grey S120s Wool Flannel Trousers",
    category: "trousers",
    subcategory: "wool_flannel",
    colorFamily: "grey",
    primaryColor: "mid grey flannel",
    dominantHex: "#7a7e85",
    oklch: { L: 0.54, C: 0.015, H: 255 },
    pattern: "solid",
    fitSilhouette: "boot_friendly_straight_wide",
    formality: 4,
    warmth: 4,
    costEur: 169,
    previewImage: "/placeholders/mid_grey_flannel.webp",
  },
  {
    presetKey: "brown_cavalry_twill",
    label: "Dark Brown Wool Cavalry Twill Trousers (€225)",
    name: "Dark Brown Wool Cavalry Twill Straight Trousers",
    category: "trousers",
    subcategory: "wool_flannel",
    colorFamily: "brown",
    primaryColor: "dark brown cavalry twill",
    dominantHex: "#3d2b24",
    oklch: { L: 0.31, C: 0.032, H: 42 },
    pattern: "textured_weave",
    fitSilhouette: "boot_friendly_straight_wide",
    formality: 4,
    warmth: 4,
    costEur: 225,
    previewImage: "/placeholders/brown_cavalry_twill.webp",
  },
  {
    presetKey: "stone_chino",
    label: "Classic Stone Straight Tailored Chinos (€120)",
    name: "Stone Straight-Leg Tailored Chinos",
    category: "trousers",
    subcategory: "chinos",
    colorFamily: "cream_stone",
    primaryColor: "warm stone taupe",
    dominantHex: "#c8bfb0",
    oklch: { L: 0.76, C: 0.025, H: 78 },
    pattern: "solid",
    fitSilhouette: "boot_friendly_straight_wide",
    formality: 3,
    warmth: 2,
    costEur: 120,
    previewImage: "/placeholders/stone_chino.webp",
  },
  {
    presetKey: "teal_slim_test",
    label: "Comparison Test: Teal Slim Flannel Trousers (€120)",
    name: "Teal Slim Flannel Trousers",
    category: "trousers",
    subcategory: "wool_flannel",
    colorFamily: "green",
    primaryColor: "teal green",
    dominantHex: "#1f5a56",
    oklch: { L: 0.42, C: 0.068, H: 185 },
    pattern: "solid",
    fitSilhouette: "slim_tapered",
    formality: 3,
    warmth: 3,
    costEur: 120,
    previewImage: "/placeholders/mid_grey_flannel.webp",
  },
  {
    presetKey: "ecru_wide_wool_trousers",
    label: "Ecru High-Waist Wide-Leg Wool Trousers (€175)",
    name: "Ecru High-Waist Wide-Leg Wool Trousers",
    category: "trousers",
    subcategory: "tailored_trousers",
    colorFamily: "cream_stone",
    primaryColor: "warm ecru ivory",
    dominantHex: "#e6dfd2",
    oklch: { L: 0.84, C: 0.022, H: 82 },
    pattern: "solid",
    fitSilhouette: "boot_friendly_straight_wide",
    formality: 4,
    warmth: 3,
    costEur: 175,
    previewImage: "/placeholders/stone_chino.webp",
  },
  {
    presetKey: "black_satin_midi_skirt",
    label: "Black Silk-Satin Bias Midi Skirt (€145)",
    name: "Black Silk-Satin Bias Midi Skirt",
    category: "skirt",
    subcategory: "midi_skirt",
    colorFamily: "black",
    primaryColor: "jet black satin",
    dominantHex: "#16181d",
    oklch: { L: 0.16, C: 0.01, H: 265 },
    pattern: "solid",
    fitSilhouette: "regular_tailored",
    formality: 4,
    warmth: 2,
    costEur: 145,
    previewImage: "/placeholders/mid_grey_flannel.webp",
  },
  {
    presetKey: "camel_structured_blazer",
    label: "Camel Single-Breasted Structured Wool Blazer (€240)",
    name: "Camel Single-Breasted Structured Wool Blazer",
    category: "blazer_suit",
    subcategory: "blazer",
    colorFamily: "tan_camel",
    primaryColor: "warm camel wool",
    dominantHex: "#b68f62",
    oklch: { L: 0.58, C: 0.068, H: 68 },
    pattern: "solid",
    fitSilhouette: "regular_tailored",
    formality: 4,
    warmth: 4,
    costEur: 240,
    previewImage: "/placeholders/brown_cavalry_twill.webp",
  },
  {
    presetKey: "charcoal_pleated_trousers",
    label: "Charcoal Wide-Leg Pleated Wool Trousers (€180)",
    name: "Charcoal Wide-Leg Pleated Wool Trousers",
    category: "trousers",
    subcategory: "wool_flannel",
    colorFamily: "charcoal",
    primaryColor: "deep charcoal wool",
    dominantHex: "#35383f",
    oklch: { L: 0.30, C: 0.015, H: 260 },
    pattern: "solid",
    fitSilhouette: "boot_friendly_straight_wide",
    formality: 4,
    warmth: 4,
    costEur: 180,
    previewImage: "/placeholders/mid_grey_flannel.webp",
  },
  {
    presetKey: "ecru_heavy_overshirt",
    label: "Ecru Heavyweight Cotton-Twill Overshirt (€135)",
    name: "Ecru Heavyweight Cotton-Twill Overshirt",
    category: "outerwear",
    subcategory: "overshirt",
    colorFamily: "cream_stone",
    primaryColor: "ecru cotton twill",
    dominantHex: "#dfd8cb",
    oklch: { L: 0.80, C: 0.024, H: 80 },
    pattern: "solid",
    fitSilhouette: "regular_tailored",
    formality: 3,
    warmth: 3,
    costEur: 135,
    previewImage: "/placeholders/white_dress_shirt.webp",
  },
  {
    presetKey: "black_lug_chelsea_boots",
    label: "Black Calfskin Lug-Sole Chelsea Boots (€210)",
    name: "Black Calfskin Lug-Sole Chelsea Boots",
    category: "footwear",
    subcategory: "chelsea_boots",
    colorFamily: "black",
    primaryColor: "black calfskin",
    dominantHex: "#15171c",
    oklch: { L: 0.15, C: 0.01, H: 260 },
    pattern: "solid",
    fitSilhouette: "na",
    formality: 4,
    warmth: 3,
    costEur: 210,
    previewImage: "/placeholders/brown_cavalry_twill.webp",
  },
];

export const CATEGORY_SUB_OPTIONS: {
  label: string;
  category: GarmentCategory;
  subcategory: string;
  formality: number;
  warmth: number;
}[] = [
  { label: "Trousers · Wool Flannel / Tailored", category: "trousers", subcategory: "wool_flannel", formality: 4, warmth: 4 },
  { label: "Trousers · Smart Chinos", category: "trousers", subcategory: "chinos", formality: 3, warmth: 2 },
  { label: "Trousers · Denim Jeans", category: "trousers", subcategory: "jeans", formality: 2, warmth: 3 },
  { label: "Skirt · Silk-Satin / Pleated Midi", category: "skirt", subcategory: "midi_skirt", formality: 4, warmth: 2 },
  { label: "Dress / Jumpsuit · Tailored Midi Dress", category: "dress_jumpsuit", subcategory: "midi_dress", formality: 4, warmth: 3 },
  { label: "Shirt / Blouse · Dress Shirt / Silk Blouse", category: "shirt", subcategory: "dress_shirt", formality: 4, warmth: 2 },
  { label: "Shirt · Casual Oxford / Linen", category: "shirt", subcategory: "casual_oxford", formality: 3, warmth: 2 },
  { label: "Shirt · Twill Overshirt", category: "shirt", subcategory: "overshirt", formality: 2, warmth: 3 },
  { label: "Polo / Knit · Smart Piqué Polo", category: "polo_tee", subcategory: "pique_polo", formality: 3, warmth: 2 },
  { label: "Knitwear · Quarter-Zip Pullover", category: "knitwear", subcategory: "quarter_zip", formality: 3, warmth: 3 },
  { label: "Knitwear · Crewneck Sweater", category: "knitwear", subcategory: "crewneck_sweater", formality: 3, warmth: 4 },
  { label: "Tailoring · Sport Coat / Blazer", category: "blazer_suit", subcategory: "blazer", formality: 4, warmth: 3 },
  { label: "Outerwear · Wool Overcoat", category: "outerwear", subcategory: "overcoat", formality: 4, warmth: 5 },
];

export const MODE_SHORT: Record<DayMode, string> = DAY_MODE_CATALOG.reduce(
  (acc, item) => {
    acc[item.id] = item.simShortLabel;
    return acc;
  },
  {} as Record<DayMode, string>
);

export const INITIAL_BATCH = 36;
export const BATCH_STEP = 36;

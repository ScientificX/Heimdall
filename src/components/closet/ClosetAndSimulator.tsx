"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OnboardingEnrichmentView } from "@/components/closet/OnboardingEnrichmentView";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import { extractGarmentProfileFromFile, type ExtractedScreenshotProfile } from "@/components/closet/extract-garment-profile";
import type {
  CalibrationLaneId,
  ClosetAnalyticsReport,
  ColorFamily,
  DayMode,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OrphanDiagnosisItem,
  PatternType,
  ScoredOutfit,
  StylePackId,
  VisionRetagQueueState,
  VisionRetagScope,
} from "@/types";

interface ClosetAndSimulatorProps {
  garments: Garment[];
  retagQueue?: VisionRetagQueueState;
  studioCutoutDefault: boolean;
  stylePack?: StylePackId;
  query?: string;
  onQueryChange?: (q: string) => void;
  catFilter?: string;
  onCatFilterChange?: (cat: string) => void;
  statusFilter?: string;
  onStatusFilterChange?: (st: string) => void;
  analyticsTab?: "orphans" | "cpw" | "workhorses";
  onAnalyticsTabChange?: (tab: "orphans" | "cpw" | "workhorses") => void;
  onPinToToday: (id: string) => void;
  onQuickLaundry: (id: string, nextState: "clean_ready" | "in_hamper") => Promise<void>;
  onUpdateGarmentPrice: (id: string, costEur: number) => Promise<void>;
  onMarkIncomingDelivered: () => Promise<void>;
  onUploaded: () => Promise<void>;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
}

interface SimFormState {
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

const COLOR_HEX_DEFAULTS: Record<ColorFamily, { hex: string; L: number; C: number; H: number; label: string }> = {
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

const SIM_PRESETS: SimFormState[] = [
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

const CATEGORY_SUB_OPTIONS: {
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

const MODE_SHORT: Record<DayMode, string> = {
  office_smart: "OFFICE SMART",
  zero_iron_rush: "ZERO-IRON",
  sharp_tailoring: "SHARP TAILORING",
  casual_weekend: "WEEKEND",
  evening_drinks: "EVENING DRINKS",
};

const INITIAL_BATCH = 36;
const BATCH_STEP = 36;

export function ClosetAndSimulator({
  garments,
  retagQueue,
  studioCutoutDefault,
  stylePack = "menswear",
  query: controlledQuery,
  onQueryChange,
  catFilter: controlledCatFilter,
  onCatFilterChange,
  statusFilter: controlledStatusFilter,
  onStatusFilterChange,
  analyticsTab: controlledAnalyticsTab,
  onAnalyticsTabChange,
  onPinToToday,
  onQuickLaundry,
  onUpdateGarmentPrice,
  onMarkIncomingDelivered,
  onUploaded,
  onOpenCalibrator,
}: ClosetAndSimulatorProps) {
  const { openLightbox } = useImageLightbox();
  const jobsPoller = useSharedJobsPoller();
  const [closetSection, setClosetSection] = useState<
    "wardrobe" | "analytics" | "simulator" | "enrich"
  >(
    controlledAnalyticsTab && controlledAnalyticsTab !== "orphans" ? "analytics" : "wardrobe"
  );
  const [internalQuery, setInternalQuery] = useState("");
  const [internalCatFilter, setInternalCatFilter] = useState<string>("all");
  const [internalStatusFilter, setInternalStatusFilter] = useState<string>("all");
  const [showRawPhotos, setShowRawPhotos] = useState(!studioCutoutDefault);
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const simulatorRef = useRef<HTMLDivElement | null>(null);

  // Purchase Simulator & Product Screenshot Lab State
  const [simForm, setSimForm] = useState<SimFormState>(SIM_PRESETS[0]);
  const [showCustomBuilder, setShowCustomBuilder] = useState(false);
  const [screenshotProfile, setScreenshotProfile] = useState<ExtractedScreenshotProfile | null>(null);
  const [extractingPhoto, setExtractingPhoto] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [simResult, setSimResult] = useState<{
    candidateName: string;
    costEur: number;
    verdict?: "strong_buy" | "selective_buy" | "skip_overlap";
    unlocked85Plus: number;
    unlocked90Plus: number;
    projectedAnnualWears: number;
    projectedCostPerWear: number;
    similarOwned: { id: string; name: string }[];
    topElevatedPartners?: { id: string; name: string; count: number }[];
    topSampleOutfits: ScoredOutfit[];
  } | null>(null);
  const [simLoading, setSimLoading] = useState(false);

  // Live Closet Utilization, CPW & Orphan Diagnosis State
  const [analytics, setAnalytics] = useState<ClosetAnalyticsReport | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(true);
  const [internalAnalyticsTab, setInternalAnalyticsTab] = useState<"orphans" | "cpw" | "workhorses">(
    "orphans"
  );
  const [orphanFilter, setOrphanFilter] = useState<
    "all" | "gap_bottleneck" | "fit_friction" | "seasonal_casual"
  >("all");
  const [priceEditId, setPriceEditId] = useState<string>("");
  const [priceEditVal, setPriceEditVal] = useState<string>("85");
  const [savingPrice, setSavingPrice] = useState(false);

  // Scoped Vision AI Re-Tag State
  const [retagBarPref, setRetagBarPref] = useState<boolean | null>(null);
  const pendingSimScrollRef = useRef(false);
  const [retagScope, setRetagScope] = useState<VisionRetagScope>("fallback_queue");
  const [selectedGarmentIds, setSelectedGarmentIds] = useState<Set<string>>(new Set());
  const [retagBusy, setRetagBusy] = useState(false);
  const [retagMsg, setRetagMsg] = useState<string | null>(null);
  const [retagErr, setRetagErr] = useState<string | null>(null);

  const query = controlledQuery ?? internalQuery;
  const catFilter = controlledCatFilter ?? internalCatFilter;
  const statusFilter = controlledStatusFilter ?? internalStatusFilter;
  const analyticsTab = controlledAnalyticsTab ?? internalAnalyticsTab;

  const setQuery = (q: string) => {
    setInternalQuery(q);
    onQueryChange?.(q);
  };
  const setCatFilter = (cat: string) => {
    setInternalCatFilter(cat);
    onCatFilterChange?.(cat);
  };
  const setStatusFilter = (st: string) => {
    setInternalStatusFilter(st);
    onStatusFilterChange?.(st);
  };
  const setAnalyticsTab = (tab: "orphans" | "cpw" | "workhorses") => {
    setInternalAnalyticsTab(tab);
    onAnalyticsTabChange?.(tab);
  };

  // Camera / File Upload Form State
  const [showUpload, setShowUpload] = useState(false);
  const [uploadName, setUploadName] = useState("");
  const [uploadCat, setUploadCat] = useState<GarmentCategory | "auto">("auto");
  const [uploadColor, setUploadColor] = useState<ColorFamily | "auto">("auto");
  const [uploadCost, setUploadCost] = useState("150");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadAutoTag, setUploadAutoTag] = useState(true);
  const [uploadRunCutout, setUploadRunCutout] = useState(true);
  const [uploadOklchProfile, setUploadOklchProfile] = useState<ExtractedScreenshotProfile | null>(
    null
  );
  const [uploading, setUploading] = useState(false);

  const incomingCount = useMemo(
    () => garments.filter((g) => g.status === "incoming").length,
    [garments]
  );

  const fetchAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "closet_analytics" }),
      });
      const data = await res.json();
      if (data.ok && data.analytics) {
        setAnalytics(data.analytics);
      }
    } finally {
      setAnalyticsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics, garments]);

  const runSimulation = useCallback(async (target: SimFormState) => {
    setSimLoading(true);
    try {
      const candidate: Partial<Garment> = {
        name: target.name || "Prospective Purchase",
        category: target.category,
        subcategory: target.subcategory,
        colorFamily: target.colorFamily,
        primaryColor: target.primaryColor,
        dominantHex: target.dominantHex,
        oklch: target.oklch,
        undertone: "neutral",
        value: target.oklch.L >= 0.68 ? "light" : target.oklch.L <= 0.36 ? "dark" : "mid",
        swatches: [],
        pattern: target.pattern,
        fabric: target.subcategory === "chinos" ? "cotton_twill" : "wool_flannel",
        fitSilhouette: target.category === "trousers" ? target.fitSilhouette : "regular_tailored",
        sleeveType: target.category === "trousers" || target.category === "footwear" ? "na" : "long",
        collarType: target.category === "shirt" ? "classic_spread" : "na",
        careLevel: "low_crease",
        careTrack: target.category,
        formality: target.formality,
        warmth: target.warmth,
        rainSafe: true,
        suede: false,
        officeFriendly: target.formality >= 2,
        costEur: target.costEur,
        cardImage: target.previewImage,
        cutoutImage: target.previewImage,
      };
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "simulate_purchase", candidate }),
      });
      const data = await res.json();
      if (data.ok) setSimResult(data.simulation);
    } finally {
      setSimLoading(false);
    }
  }, []);

  async function handleScreenshotFile(file: File) {
    setExtractingPhoto(true);
    setShowCustomBuilder(true);
    try {
      const extracted = await extractGarmentProfileFromFile(file);
      setScreenshotProfile(extracted);
      const cleanTitle = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
      const nextForm: SimFormState = {
        ...simForm,
        presetKey: undefined,
        label: "Custom Screenshot Candidate",
        name:
          cleanTitle &&
          !cleanTitle.toLowerCase().startsWith("screenshot") &&
          !cleanTitle.toLowerCase().startsWith("media")
            ? cleanTitle
            : `${extracted.primaryColor[0].toUpperCase() + extracted.primaryColor.slice(1)} ${simForm.subcategory.replace("_", " ")}`,
        colorFamily: extracted.colorFamily,
        primaryColor: extracted.primaryColor,
        dominantHex: extracted.dominantHex,
        oklch: extracted.oklch,
        previewImage: extracted.previewDataUrl,
      };
      setSimForm(nextForm);
      await runSimulation(nextForm);
    } finally {
      setExtractingPhoto(false);
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return garments.filter((g) => {
      if (catFilter !== "all" && g.category !== catFilter) return false;
      if (statusFilter !== "all" && g.status !== statusFilter) return false;
      if (q) {
        return (
          g.name.toLowerCase().includes(q) ||
          g.primaryColor.toLowerCase().includes(q) ||
          (g.brand && g.brand.toLowerCase().includes(q)) ||
          g.subcategory.toLowerCase().includes(q) ||
          g.notes.toLowerCase().includes(q) ||
          g.id.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [garments, catFilter, statusFilter, query]);

  const fallbackClosetCount = useMemo(
    () =>
      garments.filter(
        (g) =>
          g.status !== "wishlist" &&
          (g.notes === "Cataloged via Heimdall enrichment pipeline" ||
            g.notes.startsWith("Fallback metadata"))
      ).length,
    [garments]
  );
  const queuedRetagCount = retagQueue?.items?.length || 0;
  const effectiveFallbackScopeCount = Math.max(fallbackClosetCount, queuedRetagCount);
  const isRetagBarOpen = retagBarPref ?? effectiveFallbackScopeCount > 0;
  const nonWishlistAllCount = useMemo(
    () => garments.filter((g) => g.status !== "wishlist").length,
    [garments]
  );

  function toggleSelectGarment(id: string) {
    setSelectedGarmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleScopedRetag(runNow: boolean) {
    setRetagBusy(true);
    setRetagErr(null);
    setRetagMsg(null);
    try {
      const scopedGarmentIds =
        retagScope === "selected"
          ? Array.from(selectedGarmentIds)
          : retagScope === "filtered"
            ? filtered.filter((g) => g.status !== "wishlist").map((g) => g.id)
            : undefined;
      if (
        (retagScope === "selected" || retagScope === "filtered") &&
        (!scopedGarmentIds || scopedGarmentIds.length === 0)
      ) {
        setRetagErr(
          retagScope === "selected"
            ? "Select at least one garment card first."
            : "No non-wishlist garments match your current filter."
        );
        return;
      }

      const res = await fetch("/api/enrichment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: runNow ? "run_retag_queue" : "enqueue_retag_scope",
          scope: retagScope,
          garmentIds: scopedGarmentIds,
          runNow,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setRetagErr(data?.error || `Vision re-tag failed (HTTP ${res.status})`);
        return;
      }
      if (!runNow) {
        setRetagMsg(
          `Queued items into Vision Re-Tag Queue (${data.queue?.items?.length || 0} total queued).`
        );
      } else if (res.status === 202 || data.async) {
        setRetagMsg(
          `Vision AI re-tag batch queued (${data.queue?.items?.length || 0} in queue).`
        );
        void jobsPoller?.refreshNow();
      } else {
        const totalUpdated =
          Number(data.updatedGarmentsCount || 0) + Number(data.updatedDraftsCount || 0);
        setRetagMsg(
          `Re-tagged ${totalUpdated} item(s) via ${data.modelUsed || "Vision AI"}${
            data.failedCount ? ` (${data.failedCount} kept in queue for retry)` : ""
          }.`
        );
      }
      await onUploaded();
    } catch {
      setRetagErr("Network error calling Vision AI re-tag queue.");
    } finally {
      setRetagBusy(false);
    }
  }

  useEffect(() => {
    setVisibleCount(INITIAL_BATCH);
  }, [query, catFilter, statusFilter]);

  useEffect(() => {
    if (closetSection !== "wardrobe") return;
    const el = loadMoreRef.current;
    if (!el || visibleCount >= filtered.length) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((prev) => Math.min(filtered.length, prev + BATCH_STEP));
        }
      },
      { rootMargin: "420px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visibleCount, filtered.length, closetSection]);

  useEffect(() => {
    if (closetSection === "simulator" && pendingSimScrollRef.current) {
      pendingSimScrollRef.current = false;
      simulatorRef.current?.scrollIntoView({ behavior: "auto", block: "start" });
    }
  }, [closetSection]);

  const visibleItems = filtered.slice(0, visibleCount);

  const filteredOrphans = useMemo(() => {
    if (!analytics) return [];
    if (orphanFilter === "all") return analytics.orphanDiagnostics;
    return analytics.orphanDiagnostics.filter((o) => o.severity === orphanFilter);
  }, [analytics, orphanFilter]);

  const triggerPresetSimulation = (presetKey: string) => {
    const found = SIM_PRESETS.find((p) => p.presetKey === presetKey) || SIM_PRESETS[0];
    setScreenshotProfile(null);
    setSimForm(found);
    pendingSimScrollRef.current = true;
    setClosetSection("simulator");
    runSimulation(found);
  };

  async function handleSingleUploadFilePick(file: File | null) {
    setUploadFile(file);
    setUploadOklchProfile(null);
    if (!file) return;
    try {
      const profile = await extractGarmentProfileFromFile(file);
      setUploadOklchProfile(profile);
    } catch {
      // ignore non-decodable previews cleanly
    }
  }

  async function handleUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!uploadFile || uploading) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", uploadFile);
      if (uploadName.trim()) {
        fd.append("name", uploadName.trim());
      }
      fd.append("category", uploadCat);
      fd.append("colorFamily", uploadColor);
      if (uploadColor !== "auto") {
        fd.append("primaryColor", uploadColor.replace("_", " "));
      }
      if (uploadCost.trim()) {
        fd.append("costEur", uploadCost.trim());
      }
      fd.append("autoTag", uploadAutoTag ? "1" : "0");
      fd.append("runCutout", uploadRunCutout ? "1" : "0");
      if (uploadOklchProfile) {
        fd.append(
          "clientOklchProfile",
          JSON.stringify({
            dominantHex: uploadOklchProfile.dominantHex,
            oklch: uploadOklchProfile.oklch,
            colorFamily: uploadOklchProfile.colorFamily,
            primaryColor: uploadOklchProfile.primaryColor,
            undertone: uploadOklchProfile.undertone,
            value: uploadOklchProfile.value,
            swatches: uploadOklchProfile.swatches,
          })
        );
      }
      const res = await fetch("/api/upload", { method: "POST", body: fd });
      if (res.ok) {
        setShowUpload(false);
        setUploadFile(null);
        setUploadOklchProfile(null);
        setUploadName("");
        await onUploaded();
      }
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Top Structural Header & 4-Way Mode Matrix */}
      <section className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        <aside className="ticket-spine hidden md:flex">
          <span>HEIMDALL // 04</span>
          <span>CLOSET</span>
        </aside>

        <div className="bg-[var(--bg-panel)] min-w-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">
              SYS.CLOSET // GARMENT INVENTORY &amp; UNLOCK ANALYZER
            </span>
            <span className="dymo-punch tabular-nums">[{garments.length} SPECIMENS]</span>
          </div>

          <div className="swiss-cell reg-mark overflow-hidden p-4 sm:p-5">
            <span className="poster-numeral" aria-hidden="true">04</span>

            <div className="relative z-[1] min-w-0 pr-12">
              <div className="text-[0.6875rem] uppercase tracking-[0.12em] text-[var(--ink-secondary)] mb-1">
                WARDROBE TELEMETRY // STUDIO SPECIMENS &amp; MARGINAL SIMULATOR
              </div>
              <h2 className="font-editorial font-normal text-[clamp(1.75rem,3vw,2.5rem)] text-[var(--ink-primary)] leading-[1.02]">
                {closetSection === "wardrobe"
                  ? `Studio Wardrobe (${filtered.length})`
                  : closetSection === "analytics"
                    ? "Utilization, CPW & Orphan Gaps"
                    : closetSection === "enrich"
                      ? "Bulk ZIP Import & Studio Enrichment"
                      : "Purchase Unlock Simulator"}
              </h2>
              <p className="text-xs text-[var(--ink-secondary)] mt-1.5">
                {closetSection === "wardrobe"
                  ? `${garments.length} CATALOGED PIECES WITH STUDIO CUTOUTS, OKLCH SWATCHES & WEAR TELEMETRY.`
                  : closetSection === "analytics"
                    ? "SCANS ALL WEARABLE PIECES ACROSS MODES TO ISOLATE WORKHORSES, CPW & BOTTLENECKS."
                    : closetSection === "enrich"
                      ? "UPLOAD ZIP OR BATCH PHOTOS FOR 3×3 VLM TAGGING, 800×960 CUTOUTS & INTERACTIVE REVIEW."
                      : "DROP STORE SCREENSHOT OR CONFIGURE WEAVE & EUR PRICE TO SIMULATE 90+ SCORE UNLOCKS."}
              </p>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Closet sections"
            className="grid grid-cols-2 sm:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border-t border-[var(--border-grid)]"
          >
            {[
              { id: "wardrobe" as const, code: "01", label: "WARDROBE", shortLabel: "CLOSET" },
              { id: "analytics" as const, code: "02", label: "ANALYTICS", shortLabel: "STATS" },
              { id: "simulator" as const, code: "03", label: "SIMULATOR", shortLabel: "SIM" },
              { id: "enrich" as const, code: "04", label: "ENRICH / ZIP", shortLabel: "IMPORT" },
            ].map((sec) => {
              const active = closetSection === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setClosetSection(sec.id)}
                  className="tab-secondary px-2.5 sm:px-3 py-2.5 text-[0.625rem] sm:text-[0.6875rem] font-semibold uppercase tracking-[0.04em] sm:tracking-[0.06em] whitespace-nowrap text-center"
                >
                  <span className="sm:hidden">
                    [{sec.code}] {sec.shortLabel}
                  </span>
                  <span className="hidden sm:inline">
                    [{sec.code}] {sec.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* =================================================================== */}
      {/* 1. PURCHASE UNLOCK SIMULATOR & SCREENSHOT OKLCH LAB                 */}
      {/* =================================================================== */}
      {closetSection === "simulator" && (
        <div
          ref={simulatorRef}
          onPaste={(e) => {
            const item = Array.from(e.clipboardData?.items || []).find((i) =>
              i.type.startsWith("image/")
            );
            const f = item?.getAsFile();
            if (f) handleScreenshotFile(f);
          }}
          className="scroll-mt-16 space-y-4"
        >
          <section className="swiss-grid">
            <div className="swiss-cell swiss-cell--panel p-0">
              <div className="chrome-cap-strip">
                <span className="dymo-punch">MARGINAL OUTFIT-UNLOCK SIMULATOR</span>
                <span className="dymo-punch tabular-nums">[{garments.length}-PIECE GRAPH]</span>
              </div>

              <div className="p-4 sm:p-5 space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <p className="text-xs text-[var(--ink-secondary)] max-w-2xl">
                    DROP OR PASTE (⌘V) A PRODUCT SCREENSHOT TO EXTRACT OKLCH L/C/H CHROMA AND TEST
                    EXACT 90+ OUTFIT UNLOCKS, PROJECTED CPW &amp; DUPLICATE OVERLAP.
                  </p>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      aria-selected={showCustomBuilder}
                      onClick={() => setShowCustomBuilder((v) => !v)}
                      className="tab-secondary border border-[var(--border-strong)] py-2 px-3 text-xs font-semibold uppercase tracking-[0.08em]"
                    >
                      {showCustomBuilder ? "HIDE SCREENSHOT LAB [-]" : "SCREENSHOT / CUSTOM [+]"}
                    </button>

                    <button
                      type="button"
                      disabled={simLoading}
                      onClick={() => runSimulation(simForm)}
                      className="action-cell action-cell--volt chrome-frame py-2 px-4 text-xs"
                    >
                      {simLoading ? <HeimdallActionBusy label="SIMULATING" tone="volt" /> : "SIMULATE IMPACT ->"}
                    </button>
                  </div>
                </div>

                {/* Benchmark Presets (Layer 3 Ink Inversion) */}
                <div className="flex flex-wrap gap-1.5 min-w-0">
                  {SIM_PRESETS.map((p) => {
                    const active = Boolean(simForm.presetKey && simForm.presetKey === p.presetKey);
                    return (
                      <button
                        key={p.label}
                        type="button"
                        aria-selected={active}
                        onClick={() => {
                          setScreenshotProfile(null);
                          setSimForm(p);
                          runSimulation(p);
                        }}
                        className="tab-secondary px-3 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] uppercase tracking-[0.04em] text-left max-w-full"
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>

                {/* Custom / Screenshot Dropzone */}
                {showCustomBuilder && (
                  <div className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] p-3.5 grid grid-cols-1 lg:grid-cols-12 gap-4">
                    <div className="lg:col-span-4">
                      <label
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDragActive(true);
                        }}
                        onDragLeave={() => setDragActive(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDragActive(false);
                          const f = e.dataTransfer.files?.[0];
                          if (f && f.type.startsWith("image/")) handleScreenshotFile(f);
                        }}
                        className={`chamber-halftone h-full min-h-[175px] p-3.5 flex flex-col items-center justify-center text-center cursor-pointer ${
                          dragActive
                            ? "border-2 border-[var(--ink-primary)] bg-[var(--signal-primary-tint)]"
                            : "hover:border-[var(--ink-primary)]"
                        }`}
                      >
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.currentTarget.value = "";
                            if (f) handleScreenshotFile(f);
                          }}
                        />

                        {screenshotProfile ? (
                          <div className="w-full flex items-center gap-3 text-left">
                            <img
                              src={screenshotProfile.previewDataUrl}
                              alt="Product screenshot preview"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openLightbox({
                                  src: screenshotProfile.previewDataUrl,
                                  alt: "Product screenshot preview",
                                  title: simForm.name || screenshotProfile.primaryColor,
                                  subtitle: `L:${screenshotProfile.oklch.L.toFixed(2)} C:${screenshotProfile.oklch.C.toFixed(3)} H:${Math.round(screenshotProfile.oklch.H)}°`,
                                  badge: "SYS.SIM // OKLCH SPECIMEN",
                                  surface: "dark",
                                });
                              }}
                              className="w-20 h-24 object-contain specimen-well border border-[var(--border-grid)] p-1 shrink-0 cursor-zoom-in"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[0.625rem] uppercase tracking-[0.08em] font-semibold text-[var(--signal-primary-ink)]">
                                  OKLCH EXTRACTED
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    setScreenshotProfile(null);
                                  }}
                                  className="text-xs text-[var(--ink-muted)] hover:text-[var(--signal-crimson)]"
                                >
                                  [X]
                                </button>
                              </div>
                              <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                {screenshotProfile.primaryColor}
                              </div>
                              <div className="text-[0.625rem] text-[var(--ink-secondary)] tabular-nums">
                                L:{screenshotProfile.oklch.L.toFixed(2)} · C:
                                {screenshotProfile.oklch.C.toFixed(3)} · H:
                                {Math.round(screenshotProfile.oklch.H)}°
                              </div>
                              <div className="flex items-center gap-1 pt-1">
                                {screenshotProfile.swatches.map((sw, idx) => (
                                  <span
                                    key={idx}
                                    className="w-4 h-4 border border-[var(--border-strong)]"
                                    style={{ backgroundColor: sw.hex }}
                                    title={sw.hex}
                                  />
                                ))}
                                <span className="text-[0.625rem] text-[var(--signal-primary-ink)] ml-1 uppercase">
                                  TAP TO REPLACE
                                </span>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--signal-primary-ink)] mb-1">
                              {extractingPhoto
                                ? "[EXTRACTING OKLCH SWATCHES...]"
                                : "[+] DROP PRODUCT SCREENSHOT"}
                            </div>
                            <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
                              CLICK TO BROWSE, DRAG IMAGE, OR PRESS{" "}
                              <kbd className="px-1.5 py-0.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[0.625rem]">
                                ⌘V
                              </kbd>
                            </p>
                          </>
                        )}
                      </label>
                    </div>

                    <div className="lg:col-span-8 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 items-end">
                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          CANDIDATE NAME
                        </label>
                        <input
                          value={simForm.name}
                          onChange={(e) =>
                            setSimForm({ ...simForm, presetKey: undefined, name: e.target.value })
                          }
                          placeholder="e.g. Spier & Mackay Mid-Grey Flannels"
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        />
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          CATEGORY &amp; WEAVE
                        </label>
                        <select
                          value={`${simForm.category}::${simForm.subcategory}`}
                          onChange={(e) => {
                            const opt =
                              CATEGORY_SUB_OPTIONS.find(
                                (o) => `${o.category}::${o.subcategory}` === e.target.value
                              ) || CATEGORY_SUB_OPTIONS[0];
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              category: opt.category,
                              subcategory: opt.subcategory,
                              formality: opt.formality,
                              warmth: opt.warmth,
                            });
                          }}
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          {CATEGORY_SUB_OPTIONS.map((o) => (
                            <option
                              key={`${o.category}::${o.subcategory}`}
                              value={`${o.category}::${o.subcategory}`}
                            >
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)] flex items-center justify-between">
                          <span>COLOUR FAMILY</span>
                          <span
                            className="inline-block w-3 h-3 border border-[var(--border-strong)]"
                            style={{ backgroundColor: simForm.dominantHex }}
                          />
                        </label>
                        <select
                          value={simForm.colorFamily}
                          onChange={(e) => {
                            const cf = e.target.value as ColorFamily;
                            const def = COLOR_HEX_DEFAULTS[cf];
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              colorFamily: cf,
                              primaryColor: def.label,
                              dominantHex: def.hex,
                              oklch: { L: def.L, C: def.C, H: def.H },
                            });
                          }}
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          {(Object.keys(COLOR_HEX_DEFAULTS) as ColorFamily[]).map((cf) => (
                            <option key={cf} value={cf}>
                              {cf.replace("_", " ")} ({COLOR_HEX_DEFAULTS[cf].label})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          PATTERN SCALE
                        </label>
                        <select
                          value={simForm.pattern}
                          onChange={(e) =>
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              pattern: e.target.value as PatternType,
                            })
                          }
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          <option value="solid">Solid</option>
                          <option value="textured_weave">Textured Weave / Flannel / Twill</option>
                          <option value="micro_houndstooth">Micro-Houndstooth</option>
                          <option value="medium_houndstooth">Medium Houndstooth</option>
                          <option value="fine_stripe">Fine Stripe</option>
                          <option value="pinstripe_chalk">Chalk Pinstripe</option>
                          <option value="check_plaid">Check / Windowpane / Plaid</option>
                        </select>
                      </div>

                      <div>
                        <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                          SILHOUETTE / HEM FIT
                        </label>
                        <select
                          value={simForm.fitSilhouette}
                          onChange={(e) =>
                            setSimForm({
                              ...simForm,
                              presetKey: undefined,
                              fitSilhouette: e.target.value as FitSilhouette,
                            })
                          }
                          className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                        >
                          <option value="boot_friendly_straight_wide">
                            Straight / Wide (20–22cm Boot-Friendly)
                          </option>
                          <option value="regular_tailored">Regular Tailored</option>
                          <option value="slim_tapered">Slim Tapered (Narrow Ankle)</option>
                        </select>
                      </div>

                      <div className="flex items-end gap-2">
                        <div className="flex-1">
                          <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                            PRICE (€)
                          </label>
                          <input
                            type="number"
                            min={10}
                            max={2000}
                            value={simForm.costEur}
                            onChange={(e) =>
                              setSimForm({
                                ...simForm,
                                presetKey: undefined,
                                costEur: Math.max(1, Number(e.target.value) || 0),
                              })
                            }
                            className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={simLoading}
                          onClick={() => runSimulation(simForm)}
                          className="action-cell action-cell--volt py-2 px-3 text-xs shrink-0"
                        >
                          RUN -&gt;
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* High-Contrast Tyvek Verdict & Sample Outfits */}
                {simResult && (
                  <div className="space-y-4 pt-3 border-t border-[var(--border-grid)]">
                    <div className="swiss-grid">
                      <div className="swiss-cell stock-tyvek p-0">
                        <div className="chrome-cap-strip">
                          <span className="dymo-punch">
                            SIMULATION VERDICT // {simResult.candidateName.toUpperCase()}
                          </span>
                          <span
                            className={
                              simResult.verdict === "strong_buy"
                                ? "vinyl-sticker text-[0.625rem]"
                                : "dymo-punch"
                            }
                          >
                            {simResult.verdict === "strong_buy"
                              ? "[STRONG BUY]"
                              : simResult.verdict === "selective_buy"
                                ? "[SELECTIVE PICK]"
                                : "[LOW UNLOCK / OVERLAP]"}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-4 gap-[1px] bg-[#B5B8B0]">
                          <div className="bg-[var(--bg-tyvek)] p-3.5">
                            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[#4A505C]">
                              NEW 90+ SCORE UNLOCKS
                            </div>
                            <div className="font-display text-4xl font-bold text-[#090A0D] tabular-nums mt-1">
                              +{simResult.unlocked90Plus}
                            </div>
                            <div className="text-[0.6875rem] text-[#4A505C] tabular-nums">
                              {simResult.unlocked85Plus} TOTAL 85+ OUTFITS
                            </div>
                          </div>

                          <div className="bg-[var(--bg-tyvek)] p-3.5">
                            <div className="text-[0.625rem] uppercase tracking-[0.08em] text-[#4A505C]">
                              PROJECTED COST / WEAR
                            </div>
                            <div className="font-display text-4xl font-bold text-[#090A0D] tabular-nums mt-1">
                              €{simResult.projectedCostPerWear.toFixed(2)}
                            </div>
                            <div className="text-[0.6875rem] text-[#4A505C] tabular-nums">
                              ~{simResult.projectedAnnualWears} WEARS/YR @ €{simResult.costEur}
                            </div>
                          </div>

                          <div className="md:col-span-2 bg-[var(--bg-tyvek)] p-3.5 flex flex-col justify-center">
                            <div className="text-xs font-bold uppercase tracking-[0.06em] text-[#090A0D]">
                              {simResult.similarOwned.length === 0
                                ? "ZERO DUPLICATE OVERLAP // FILLS CLOSET GAP"
                                : `OVERLAP WARNING // ${simResult.similarOwned.length} SIMILAR OWNED`}
                            </div>
                            <p className="text-xs text-[#232730] mt-1">
                              {simResult.similarOwned.length === 0
                                ? `${simResult.candidateName} bridges blazers, coats & shirts without duplicating owned stock.`
                                : `MATCHES: ${simResult.similarOwned.map((s) => s.name).join(", ")}`}
                            </p>
                            {simResult.topElevatedPartners && simResult.topElevatedPartners.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-2">
                                {simResult.topElevatedPartners.slice(0, 3).map((pt) => (
                                  <span
                                    key={pt.id}
                                    className="border border-[#090A0D] px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase text-[#090A0D]"
                                  >
                                    {pt.name} (+{pt.count})
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {simResult.topSampleOutfits.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[0.6875rem] uppercase tracking-[0.08em] font-semibold text-[var(--ink-secondary)]">
                          TOP NEWLY UNLOCKED 90+ OUTFITS WITH {simResult.candidateName.toUpperCase()}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {simResult.topSampleOutfits.map((so) => {
                            const stack = [
                              so.slots.outerwear,
                              so.slots.blazer,
                              so.slots.midLayer,
                              so.slots.baseTop,
                              so.slots.trousers,
                              so.slots.footwear,
                            ].filter(Boolean) as Garment[];
                            return (
                              <div
                                key={so.signatureHash}
                                className="bg-[var(--bg-recessed)] p-3 flex flex-col justify-between gap-2.5"
                              >
                                <div>
                                  <div className="flex items-center justify-between gap-1 mb-2 border-b border-[var(--border-grid)] pb-1.5">
                                    <span className="vinyl-sticker text-[0.625rem] tabular-nums">
                                      {so.totalScore}/99
                                    </span>
                                    <span className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                                      {MODE_SHORT[so.dayMode]}
                                    </span>
                                  </div>

                                  <div className="stock-tyvek grid grid-cols-2 grid-rows-2 aspect-square gap-1.5 specimen-well border border-[var(--border-perf)] p-2 items-center">
                                    {stack.slice(0, 4).map((piece) => {
                                      const pieceSrc = piece.cutoutImage || piece.cardImage;
                                      return (
                                        <img
                                          key={piece.id}
                                          src={pieceSrc}
                                          alt={piece.name}
                                          onClick={() =>
                                            openLightbox({
                                              src: pieceSrc,
                                              alt: piece.name,
                                              title: piece.name,
                                              subtitle: `SIMULATED SCORE ${so.totalScore}/99 · ${MODE_SHORT[so.dayMode]}`,
                                              badge: "SYS.SIM // UNLOCK PREVIEW",
                                              surface: "light",
                                            })
                                          }
                                          className="h-14 w-auto mx-auto object-contain cursor-zoom-in cutout-multiply"
                                        />
                                      );
                                    })}
                                  </div>

                                  <div className="mt-2 space-y-0.5 text-[0.6875rem] text-[var(--ink-secondary)]">
                                    {stack.map((piece) => (
                                      <div
                                        key={piece.id}
                                        className={`truncate ${
                                          piece.id === "sim_candidate"
                                            ? "text-[var(--ink-primary)] font-semibold"
                                            : ""
                                        }`}
                                      >
                                        {piece.id === "sim_candidate" ? "[*] " : "// "}
                                        {piece.name}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* =================================================================== */}
      {/* 2. CLOSET UTILIZATION, CPW ANALYTICS & ORPHAN DIAGNOSIS             */}
      {/* =================================================================== */}
      {closetSection === "analytics" && (
        <section className="swiss-grid">
          <div className="swiss-cell swiss-cell--panel p-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">UTILIZATION, CPW &amp; ORPHAN TELEMETRY</span>
              <span className="dymo-punch">[ANALYTICS]</span>
            </div>
            <div
              role="tablist"
              aria-label="Analytics sub-tabs"
              className="px-4 py-2.5 border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] flex flex-wrap items-center gap-1.5"
            >
              {[
                {
                  id: "orphans" as const,
                  label: `ORPHANS (${analytics?.summary.orphanOrConstrainedCount ?? "..."})`,
                },
                {
                  id: "cpw" as const,
                  label: `CPW (${analytics?.summary.pricedItemsCount ?? "..."})`,
                },
                { id: "workhorses" as const, label: "90+ MVPS" },
              ].map((tb) => (
                <button
                  key={tb.id}
                  type="button"
                  role="tab"
                  aria-selected={analyticsTab === tb.id}
                  onClick={() => setAnalyticsTab(tb.id)}
                  className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase tracking-[0.06em] border border-[var(--border-strong)]"
                >
                  {tb.label}
                </button>
              ))}
            </div>

            <div className="p-4 sm:p-5 space-y-4">
              {analyticsLoading && !analytics ? (
                <HeimdallModuleLoader
                  compact
                  label="COMPUTING UTILIZATION GRAPH"
                  detail="ANALYZING ORPHANS, CPW & 90+ WORKHORSES"
                />
              ) : (
                analytics && (
                  <>
                    {/* High-Contrast Tyvek Summary KPIs */}
                    <div className="swiss-grid border border-[var(--border-strong)]">
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[#B5B8B0]">
                        <div className="stock-tyvek p-3.5">
                          <div className="flex items-baseline justify-between gap-1">
                            <span className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                              {analytics.summary.utilizationPct}%
                            </span>
                            <span className="text-[0.6875rem] font-semibold uppercase tabular-nums">
                              {analytics.summary.wornAtLeastOnce}/
                              {analytics.summary.totalActiveWearable} WORN
                            </span>
                          </div>
                          <div className="mt-2 h-1.5 bg-[#D0D4CC] border border-[#090A0D]">
                            <div
                              className="h-full bg-[#090A0D]"
                              style={{ width: `${Math.max(4, analytics.summary.utilizationPct)}%` }}
                            />
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1.5 tabular-nums">
                            UTILIZATION ({analytics.summary.totalLoggedWears} LOGGED WEARS)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                            {analytics.summary.workhorse90Count}
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            90+ SCORE WORKHORSES (6+ TOP LOOKS EACH)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="flex items-baseline justify-between gap-1">
                            <span className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                              €{analytics.summary.avgProjectedCpwEur.toFixed(2)}
                            </span>
                            <span className="text-[0.6875rem] font-semibold text-[#4A505C] tabular-nums">
                              €{Math.round(analytics.summary.trackedInvestmentEur)}
                            </span>
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            AVG CPW ({analytics.summary.pricedItemsCount} PRICED ITEMS)
                          </div>
                        </div>

                        <div className="stock-tyvek p-3.5">
                          <div className="font-display text-3xl sm:text-4xl font-bold tabular-nums">
                            {analytics.summary.orphanOrConstrainedCount}
                          </div>
                          <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] mt-1">
                            CONSTRAINED / LOW-ROTATION PIECES
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* SUB-TAB A: Orphans */}
                    {analyticsTab === "orphans" && (
                      <div className="space-y-3.5">
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {analytics.gapOpportunities.map((gap) => (
                            <div
                              key={gap.presetKey}
                              className="p-3 bg-[var(--bg-recessed)] flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="text-[0.625rem] uppercase tracking-[0.08em] font-semibold text-[var(--ink-secondary)]">
                                  TOP GAP MULTIPLIER
                                </div>
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate mt-0.5">
                                  {gap.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5 tabular-nums">
                                  UNLOCKS <strong>+{gap.totalNew90Outfits}</strong> 90+ ·{" "}
                                  <strong>{gap.rescuedGarmentsCount}</strong> PIECES
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => triggerPresetSimulation(gap.presetKey)}
                                className="action-cell action-cell--volt chrome-frame py-1.5 px-2.5 text-[0.625rem] shrink-0"
                              >
                                SIM -&gt;
                              </button>
                            </div>
                          ))}
                        </div>

                        <div className="flex flex-wrap gap-1.5 min-w-0">
                          {(
                            [
                              ["all", `ALL (${analytics.orphanDiagnostics.length})`],
                              [
                                "gap_bottleneck",
                                `TROUSER GAPS (${analytics.orphanDiagnostics.filter((x) => x.severity === "gap_bottleneck").length})`,
                              ],
                              [
                                "fit_friction",
                                `FIT & IRON (${analytics.orphanDiagnostics.filter((x) => x.severity === "fit_friction").length})`,
                              ],
                              [
                                "seasonal_casual",
                                `WEEKEND / SUMMER (${analytics.orphanDiagnostics.filter((x) => x.severity === "seasonal_casual").length})`,
                              ],
                            ] as const
                          ).map(([key, lbl]) => (
                            <button
                              key={key}
                              type="button"
                              aria-selected={orphanFilter === key}
                              onClick={() => setOrphanFilter(key)}
                              className="tab-secondary px-3 py-1 border border-[var(--border-strong)] text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap"
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] max-h-[540px] overflow-y-auto">
                          {filteredOrphans.map((item: OrphanDiagnosisItem) => (
                            <div
                              key={item.id}
                              className="bg-[var(--bg-recessed)] p-3 flex flex-col justify-between gap-2.5"
                            >
                              <div className="flex items-start gap-2.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    openLightbox({
                                      src: item.cutoutImage,
                                      alt: item.name,
                                      title: item.name,
                                      subtitle: `${item.reasonBadge} · ${item.totalWears}W · ${item.unlocked90Count} AT 90+`,
                                      badge: "SYS.ORPHAN // SPECIMEN",
                                      surface: "light",
                                    })
                                  }
                                  className="w-12 h-14 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                                >
                                  <img
                                    src={item.cutoutImage}
                                    alt={item.name}
                                    loading="lazy"
                                    decoding="async"
                                    className="max-h-full max-w-full object-contain cutout-multiply"
                                  />
                                </button>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span
                                      className={`px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase border ${
                                        item.severity === "gap_bottleneck"
                                          ? "border-[var(--signal-orange)] text-[var(--signal-orange)] bg-[var(--signal-orange-tint)]"
                                          : item.severity === "fit_friction"
                                            ? "border-[var(--signal-cyan)] text-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)]"
                                            : "border-[var(--border-strong)] text-[var(--ink-secondary)]"
                                      }`}
                                    >
                                      {item.reasonBadge}
                                    </span>
                                    <span className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                                      {item.totalWears}W · {item.unlocked90Count} 90+
                                    </span>
                                  </div>
                                  <div className="text-xs font-semibold text-[var(--ink-primary)] truncate mt-1">
                                    {item.name}
                                  </div>
                                  <p className="text-[0.6875rem] text-[var(--ink-secondary)] mt-1 leading-snug">
                                    {item.explanation}
                                  </p>
                                </div>
                              </div>

                              <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border-grid)]">
                                <button
                                  type="button"
                                  onClick={() => onPinToToday(item.id)}
                                  className="action-cell py-1 px-2.5 text-[0.625rem]"
                                >
                                  STYLE TODAY -&gt;
                                </button>

                                {item.rescueSuggestion && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      triggerPresetSimulation(item.rescueSuggestion!.presetKey)
                                    }
                                    className="action-cell action-cell--volt chrome-frame py-1 px-2.5 text-[0.625rem]"
                                  >
                                    FIX (+{item.rescueSuggestion.extra90Outfits}) -&gt;
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* SUB-TAB B: CPW Tracker */}
                    {analyticsTab === "cpw" && (
                      <div className="space-y-3.5">
                        <form
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (!priceEditId) return;
                            setSavingPrice(true);
                            try {
                              await onUpdateGarmentPrice(
                                priceEditId,
                                Math.max(1, Number(priceEditVal) || 0)
                              );
                              await fetchAnalytics();
                            } finally {
                              setSavingPrice(false);
                            }
                          }}
                          className="border border-[var(--border-grid)] bg-[var(--bg-void)] p-3 flex flex-col sm:flex-row sm:items-center gap-2"
                        >
                          <span className="text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-primary)] font-semibold shrink-0">
                            TAG PRICE (€):
                          </span>
                          <select
                            value={priceEditId}
                            onChange={(e) => {
                              const gid = e.target.value;
                              setPriceEditId(gid);
                              const existing = garments.find((x) => x.id === gid);
                              if (existing?.costEur) setPriceEditVal(String(existing.costEur));
                            }}
                            className="telemetry-input flex-1 px-2.5 py-1.5 text-xs"
                          >
                            <option value="">SELECT GARMENT...</option>
                            {garments
                              .filter((g) => g.status !== "wishlist" && g.category !== "accessory")
                              .map((g) => (
                                <option key={g.id} value={g.id}>
                                  {g.name} {g.costEur ? `(€${g.costEur})` : "(UNPRICED)"}
                                </option>
                              ))}
                          </select>
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              min={1}
                              max={5000}
                              value={priceEditVal}
                              onChange={(e) => setPriceEditVal(e.target.value)}
                              className="telemetry-input w-24 px-2.5 py-1.5 text-xs tabular-nums"
                              placeholder="€"
                            />
                            <button
                              type="submit"
                              disabled={!priceEditId || savingPrice}
                              className="action-cell action-cell--volt py-1.5 px-3 text-xs disabled:opacity-40"
                            >
                              {savingPrice ? <HeimdallActionBusy label="SAVING" tone="volt" /> : "SAVE €"}
                            </button>
                          </div>
                        </form>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                          {analytics.cpwMetrics.map((m) => (
                            <div
                              key={m.id}
                              className="bg-[var(--bg-recessed)] p-3 flex items-center gap-3"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  openLightbox({
                                    src: m.cutoutImage,
                                    alt: m.name,
                                    title: m.name,
                                    subtitle: `€${m.costEur} · ${m.totalWears}X WEARS`,
                                    badge: "SYS.CPW // SPECIMEN",
                                    surface: "light",
                                  })
                                }
                                className="w-11 h-13 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                              >
                                <img
                                  src={m.cutoutImage}
                                  alt={m.name}
                                  loading="lazy"
                                  decoding="async"
                                  className="max-h-full max-w-full object-contain cutout-multiply"
                                />
                              </button>
                              <div className="min-w-0 flex-1">
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                  {m.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5 tabular-nums">
                                  €{m.costEur} · {m.totalWears}X
                                </div>
                                <div className="mt-1 text-xs font-semibold tabular-nums">
                                  {m.realizedCpwEur !== null ? (
                                    <span className="text-[var(--ink-primary)]">
                                      REALIZED €{m.realizedCpwEur.toFixed(2)}/W
                                    </span>
                                  ) : (
                                    <span className="text-[var(--signal-cyan)]">
                                      PROJ €{m.projectedCpwEur.toFixed(2)}/W
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* SUB-TAB C: 90+ MVPs */}
                    {analyticsTab === "workhorses" && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                        {analytics.topWorkhorses.map((w, idx) => (
                          <div
                            key={w.id}
                            className="bg-[var(--bg-recessed)] p-3 flex items-center justify-between gap-2.5"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <button
                                type="button"
                                onClick={() =>
                                  openLightbox({
                                    src: w.cutoutImage,
                                    alt: w.name,
                                    title: w.name,
                                    subtitle: `#${idx + 1} MVP · PEAK ${w.peakScore}/99 · ${w.totalWears}X WEARS`,
                                    badge: "SYS.MVP // SPECIMEN",
                                    surface: "light",
                                  })
                                }
                                className="w-12 h-14 specimen-well border border-[var(--border-perf)] p-1 flex items-center justify-center shrink-0 cursor-zoom-in hover:border-[#090A0D]"
                              >
                                <img
                                  src={w.cutoutImage}
                                  alt={w.name}
                                  className="max-h-full max-w-full object-contain cutout-multiply"
                                />
                              </button>
                              <div className="min-w-0">
                                <span className="text-[0.625rem] uppercase font-semibold text-[var(--ink-secondary)] tabular-nums">
                                  #{idx + 1} MVP · PEAK {w.peakScore}/99
                                </span>
                                <div className="text-xs font-semibold text-[var(--ink-primary)] truncate">
                                  {w.name}
                                </div>
                                <div className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5 tabular-nums">
                                  {w.unlocked90Count} AT 90+ · {w.unlocked85Count} AT 85+ ·{" "}
                                  {w.totalWears}X
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => onPinToToday(w.id)}
                              className="action-cell py-1.5 px-2.5 text-[0.6875rem] shrink-0"
                            >
                              STYLE
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )
              )}
            </div>
          </div>
        </section>
      )}

      {/* =================================================================== */}
      {/* 2B. BULK ENRICHMENT & REVIEW GRID                                   */}
      {/* =================================================================== */}
      {closetSection === "enrich" && (
        <OnboardingEnrichmentView
          stylePack={stylePack}
          onCommitted={async () => {
            await onUploaded();
          }}
          onOpenCalibrator={onOpenCalibrator}
          onViewWardrobe={() => setClosetSection("wardrobe")}
        />
      )}

      {/* =================================================================== */}
      {/* 3. STUDIO DIGITAL CLOSET MATRIX                                     */}
      {/* =================================================================== */}
      {closetSection === "wardrobe" && (
        <div className="space-y-4">
          {garments.length === 0 && (
            <section className="swiss-grid">
              <div className="swiss-cell chamber-halftone p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-bold uppercase text-[var(--ink-primary)]">
                    EMPTY CLOSET // IMPORT YOUR WARDROBE IN ONE BATCH
                  </div>
                  <p className="text-xs text-[var(--ink-secondary)] mt-1">
                    Upload a ZIP or multi-photo batch to auto-tag garments ({stylePack.toUpperCase()})
                    and extract transparent 800×960 studio cutouts + OKLCH swatches.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setClosetSection("enrich")}
                  className="action-cell action-cell--volt chrome-frame px-4 py-2 text-xs font-bold"
                >
                  OPEN BULK IMPORT &amp; REVIEW -&gt;
                </button>
              </div>
            </section>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {incomingCount > 0 && (
                <button
                  type="button"
                  onClick={onMarkIncomingDelivered}
                  className="action-cell action-cell--cyan py-2 px-3 text-xs"
                >
                  INCOMING DELIVERED ({incomingCount}) -&gt; OWNED
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowRawPhotos(!showRawPhotos)}
                className="action-cell py-2 px-3 text-xs"
              >
                {showRawPhotos ? "VIEW: STUDIO CUTOUTS" : "VIEW: RAW PHOTOS"}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setRetagBarPref(!isRetagBarOpen)}
                className={`action-cell py-2 px-3 text-xs ${
                  effectiveFallbackScopeCount > 0 ? "action-cell--orange" : ""
                }`}
              >
                {isRetagBarOpen
                  ? "CLOSE VISION RE-TAG [X]"
                  : `VISION RE-TAG${effectiveFallbackScopeCount > 0 ? ` (${effectiveFallbackScopeCount} FALLBACK)` : ""}`}
              </button>
              <button
                type="button"
                onClick={() => setClosetSection("enrich")}
                className="action-cell action-cell--cyan py-2 px-3 text-xs"
              >
                IMPORT ZIP / BATCH [+]
              </button>
              <button
                type="button"
                onClick={() => setShowUpload(!showUpload)}
                className="action-cell action-cell--volt chrome-frame py-2 px-3.5 text-xs"
              >
                {showUpload ? "CLOSE UPLOAD [X]" : "ADD GARMENT [+]"}
              </button>
            </div>
          </div>

          {isRetagBarOpen && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    VISION AI RE-TAG QUEUE // SCOPED 3×3 CONTACT-SHEET RE-CLASSIFICATION
                  </span>
                  <span className="dymo-punch tabular-nums">[{queuedRetagCount} IN QUEUE]</span>
                </div>
                <div className="p-3.5 sm:p-4 space-y-3">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mr-1">
                        SCOPE:
                      </span>
                      {(
                        [
                          {
                            id: "fallback_queue" as const,
                            label: `FALLBACK / QUEUED (${effectiveFallbackScopeCount})`,
                          },
                          {
                            id: "filtered" as const,
                            label: `CURRENT FILTER (${filtered.filter((g) => g.status !== "wishlist").length})`,
                          },
                          {
                            id: "selected" as const,
                            label: `SELECTED CARDS (${selectedGarmentIds.size})`,
                          },
                          {
                            id: "all" as const,
                            label: `ENTIRE CLOSET (${nonWishlistAllCount})`,
                          },
                        ]
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-selected={retagScope === opt.id}
                          disabled={retagBusy}
                          onClick={() => setRetagScope(opt.id)}
                          className="tab-secondary px-2.5 py-1 text-[0.625rem] font-semibold uppercase border border-[var(--border-strong)]"
                        >
                          {opt.label}
                        </button>
                      ))}

                      {retagScope === "selected" && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedGarmentIds(
                                new Set(
                                  filtered
                                    .filter((g) => g.status !== "wishlist")
                                    .map((g) => g.id)
                                )
                              )
                            }
                            className="action-cell px-2 py-1 text-[0.625rem]"
                          >
                            SELECT FILTERED
                          </button>
                          {selectedGarmentIds.size > 0 && (
                            <button
                              type="button"
                              onClick={() => setSelectedGarmentIds(new Set())}
                              className="action-cell px-2 py-1 text-[0.625rem]"
                            >
                              CLEAR
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={retagBusy}
                        onClick={() => void handleScopedRetag(false)}
                        className="action-cell px-3 py-1.5 text-xs disabled:opacity-50"
                      >
                        QUEUE SCOPE
                      </button>
                      <button
                        type="button"
                        disabled={retagBusy}
                        onClick={() => void handleScopedRetag(true)}
                        className="action-cell action-cell--volt chrome-frame px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
                      >
                        {retagBusy ? "[RE-TAGGING VIA VISION AI...]" : "BATCH RE-TAG NOW ->"}
                      </button>
                    </div>
                  </div>

                  {retagErr && (
                    <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]">
                      ERR // {retagErr}
                    </div>
                  )}
                  {retagMsg && (
                    <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-3 py-2 text-xs text-[var(--ink-primary)]">
                      OK // {retagMsg}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {showUpload && (
            <section className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">INGEST NEW OWNED GARMENT</span>
                  <span className="dymo-punch">[CUTOUT + OKLCH + VLM]</span>
                </div>
                <form
                  onSubmit={handleUploadSubmit}
                  className="p-4 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        PHOTO FILE
                      </label>
                      <input
                        type="file"
                        accept="image/*"
                        required
                        onChange={(e) => void handleSingleUploadFilePick(e.target.files?.[0] || null)}
                        className="mt-1 block w-full text-xs text-[var(--ink-secondary)]"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        ITEM NAME {uploadAutoTag ? "(OPTIONAL W/ AI)" : ""}
                      </label>
                      <input
                        value={uploadName}
                        onChange={(e) => setUploadName(e.target.value)}
                        placeholder={uploadAutoTag ? "Auto-detect or enter name" : "e.g. Mid-Grey Flannels"}
                        required={!uploadAutoTag}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        CATEGORY
                      </label>
                      <select
                        value={uploadCat}
                        onChange={(e) => setUploadCat(e.target.value as GarmentCategory | "auto")}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      >
                        <option value="auto">Auto (AI Detect)</option>
                        <option value="trousers">Trousers</option>
                        <option value="skirt">Skirt</option>
                        <option value="dress_jumpsuit">Dress / Jumpsuit</option>
                        <option value="shirt">Shirt / Blouse</option>
                        <option value="polo_tee">Polo / Tee</option>
                        <option value="knitwear">Knitwear</option>
                        <option value="blazer_suit">Blazer / Suit</option>
                        <option value="outerwear">Outerwear</option>
                        <option value="footwear">Footwear</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        COLOUR FAMILY
                      </label>
                      <select
                        value={uploadColor}
                        onChange={(e) => setUploadColor(e.target.value as ColorFamily | "auto")}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs"
                      >
                        <option value="auto">Auto (OKLCH Extract)</option>
                        {[
                          "grey",
                          "charcoal",
                          "navy",
                          "white",
                          "black",
                          "cream_stone",
                          "brown",
                          "tan_camel",
                          "light_blue",
                          "mid_blue",
                          "green",
                          "olive",
                          "burgundy_plum",
                          "pink",
                          "rust_terracotta",
                        ].map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                        PRICE (€)
                      </label>
                      <input
                        type="number"
                        value={uploadCost}
                        onChange={(e) => setUploadCost(e.target.value)}
                        className="telemetry-input mt-1 w-full px-2.5 py-1.5 text-xs tabular-nums"
                      />
                    </div>
                    <button type="submit" disabled={uploading} className="action-cell action-cell--volt py-2 px-3 text-xs justify-center">
                      {uploading ? "[ENRICHING & SAVING...]" : "SAVE TO CLOSET ->"}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border-grid)] text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-[0.6875rem]">
                        <input
                          type="checkbox"
                          checked={uploadRunCutout}
                          onChange={(e) => setUploadRunCutout(e.target.checked)}
                          className="accent-[var(--signal-primary)]"
                        />
                        STUDIO 800×960 CUTOUT SEGMENTATION
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-[0.6875rem]">
                        <input
                          type="checkbox"
                          checked={uploadAutoTag}
                          onChange={(e) => setUploadAutoTag(e.target.checked)}
                          className="accent-[var(--signal-primary)]"
                        />
                        AI VISION AUTO-TAG ({stylePack.toUpperCase()})
                      </label>
                    </div>

                    {uploadOklchProfile && (
                      <div className="flex items-center gap-2 text-[0.625rem] text-[var(--ink-secondary)]">
                        <span>CLIENT OKLCH: {uploadOklchProfile.primaryColor.toUpperCase()}</span>
                        <div className="flex items-center gap-1">
                          {uploadOklchProfile.swatches.slice(0, 3).map((sw, idx) => (
                            <span
                              key={idx}
                              className="w-3 h-3 border border-[var(--border-strong)]"
                              style={{ backgroundColor: sw.hex }}
                              title={sw.hex}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </form>
              </div>
            </section>
          )}

          {/* Filter Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`SEARCH ${garments.length} PIECES BY NAME, BRAND, COLOUR...`}
              className="telemetry-input sm:col-span-2 px-3 py-2 text-xs uppercase"
            />

            <select
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value)}
              className="telemetry-input px-3 py-2 text-xs uppercase"
            >
              <option value="all">ALL CATEGORIES</option>
              <option value="blazer_suit">BLAZERS &amp; WAISTCOAT</option>
              <option value="outerwear">COATS &amp; JACKETS</option>
              <option value="dress_jumpsuit">DRESSES &amp; JUMPSUITS</option>
              <option value="skirt">SKIRTS</option>
              <option value="shirt">SHIRTS &amp; BLOUSES</option>
              <option value="knitwear">SWEATERS &amp; CARDIGANS</option>
              <option value="polo_tee">POLOS &amp; TEES</option>
              <option value="trousers">TROUSERS &amp; DENIM</option>
              <option value="footwear">FOOTWEAR</option>
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="telemetry-input px-3 py-2 text-xs uppercase"
            >
              <option value="all">ALL STATUSES</option>
              <option value="owned">OWNED</option>
              <option value="incoming">INCOMING</option>
              <option value="wishlist">WISHLIST</option>
            </select>
          </div>

          {/* Contiguous Shared 1px Border Garment Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
            {visibleItems.map((g) => (
              <div
                key={g.id}
                className="closet-card-cv bg-[var(--bg-panel)] flex flex-col justify-between min-w-0"
              >
                <div>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      openLightbox({
                        src: showRawPhotos ? g.cardImage : g.cutoutImage,
                        alt: g.name,
                        title: g.name,
                        subtitle: `${(g.brand || g.category.replace("_", " ")).toUpperCase()} · ${g.primaryColor.toUpperCase()}${g.costEur ? ` · €${g.costEur}` : ""} · ${g.totalWears}W`,
                        badge: `SYS.CLOSET // ${g.category.replace("_", " ").toUpperCase()}`,
                        surface: showRawPhotos ? "dark" : "light",
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openLightbox({
                          src: showRawPhotos ? g.cardImage : g.cutoutImage,
                          alt: g.name,
                          title: g.name,
                          subtitle: `${(g.brand || g.category.replace("_", " ")).toUpperCase()} · ${g.primaryColor.toUpperCase()}${g.costEur ? ` · €${g.costEur}` : ""} · ${g.totalWears}W`,
                          badge: `SYS.CLOSET // ${g.category.replace("_", " ").toUpperCase()}`,
                          surface: showRawPhotos ? "dark" : "light",
                        });
                      }
                    }}
                    className={`relative aspect-[4/5] border-b border-[var(--border-grid)] flex items-center justify-center overflow-hidden cursor-zoom-in group ${
                      showRawPhotos ? "bg-[#090A0D]" : "specimen-well border-0 border-b border-[var(--border-grid)] p-2.5"
                    }`}
                  >
                    <img
                      src={showRawPhotos ? g.cardImage : g.cutoutImage}
                      alt={g.name}
                      loading="lazy"
                      decoding="async"
                      className={`max-h-full max-w-full ${
                        showRawPhotos ? "object-cover w-full h-full" : "object-contain cutout-multiply"
                      }`}
                    />
                    <span className="absolute top-1.5 right-1.5 px-1.5 py-0.5 bg-[#090A0D]/85 border border-[#3B414F] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] text-[0.5625rem] font-bold uppercase text-[#F2F4F0]">
                      [+]
                    </span>

                    <div className="absolute top-1.5 left-1.5 flex flex-col gap-1">
                      {(isRetagBarOpen || retagScope === "selected" || selectedGarmentIds.size > 0) &&
                        g.status !== "wishlist" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRetagScope("selected");
                              toggleSelectGarment(g.id);
                            }}
                            className={`px-1.5 py-0.5 text-[0.5625rem] font-bold uppercase border ${
                              selectedGarmentIds.has(g.id)
                                ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                                : "bg-[#090A0D]/85 text-[#F2F4F0] border-[#3B414F]"
                            }`}
                          >
                            {selectedGarmentIds.has(g.id) ? "[✓ SELECTED]" : "[SELECT]"}
                          </button>
                        )}
                      {g.status === "incoming" && (
                        <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[#090A0D] text-[#00E5FF] border border-[#090A0D]">
                          INCOMING
                        </span>
                      )}
                      {g.status === "wishlist" && (
                        <span className="vinyl-sticker text-[0.5625rem] px-1.5 py-0.5">
                          WISHLIST
                        </span>
                      )}
                      {g.laundryState !== "clean_ready" && (
                        <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D]">
                          {g.laundryState.replace("_", " ")}
                        </span>
                      )}
                    </div>

                    {/* Square Swatch Strip (Opaque, Zero Blur) */}
                    <div className="absolute bottom-1.5 right-1.5 flex items-center gap-1 bg-[#090A0D]/90 border border-[var(--border-strong)] p-1">
                      {(g.swatches.length ? g.swatches.slice(0, 3) : [{ hex: g.dominantHex }]).map(
                        (sw, i) => (
                          <span
                            key={i}
                            className="w-2.5 h-2.5 border border-[#ECEEE9]/40"
                            style={{ backgroundColor: sw.hex }}
                          />
                        )
                      )}
                    </div>
                  </div>

                  <div className="p-2.5">
                    <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] flex items-center justify-between gap-1 tabular-nums">
                      <span className="truncate">{g.brand || g.category.replace("_", " ")}</span>
                      {g.totalWears > 0 && <span className="shrink-0">{g.totalWears}W</span>}
                    </div>
                    <h3 className="text-xs font-semibold text-[var(--ink-primary)] line-clamp-2 mt-0.5">
                      {g.name}
                    </h3>
                    <p className="text-[0.625rem] uppercase text-[var(--ink-secondary)] truncate mt-0.5 tabular-nums">
                      {g.primaryColor}
                      {g.costEur ? ` · €${g.costEur}` : ""}
                    </p>
                  </div>
                </div>

                <div className="px-2.5 pb-2.5 pt-1 flex items-center justify-between gap-1.5">
                  {g.category === "accessory" ? (
                    <span className="flex-1 py-1.5 border border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-muted)] text-[0.625rem] uppercase text-center">
                      ACCESSORY
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onPinToToday(g.id)}
                      className="action-cell flex-1 py-1.5 px-2 text-[0.625rem] justify-between"
                    >
                      <span>STYLE</span>
                      <span>-&gt;</span>
                    </button>
                  )}

                  {g.status !== "wishlist" && g.category !== "accessory" && (
                    <button
                      type="button"
                      onClick={() =>
                        onQuickLaundry(
                          g.id,
                          g.laundryState === "clean_ready" ? "in_hamper" : "clean_ready"
                        )
                      }
                      title={g.laundryState === "clean_ready" ? "Toss in hamper" : "Mark clean"}
                      className={`border px-2 py-1.5 text-[0.625rem] font-semibold ${
                        g.laundryState === "clean_ready"
                          ? "border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-secondary)] hover:border-[var(--signal-orange)] hover:text-[var(--signal-orange)]"
                          : "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]"
                      }`}
                    >
                      {g.laundryState === "clean_ready" ? "[H]" : "[✓]"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {visibleCount < filtered.length && (
            <div ref={loadMoreRef} className="pt-2 flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount(filtered.length)}
                className="action-cell py-2 px-5 text-xs"
              >
                SHOW ALL {filtered.length} PIECES ({filtered.length - visibleCount} MORE) -&gt;
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

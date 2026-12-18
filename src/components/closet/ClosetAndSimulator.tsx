"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { OnboardingEnrichmentView } from "@/components/closet/OnboardingEnrichmentView";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import { extractGarmentProfileFromFile, type ExtractedScreenshotProfile } from "@/components/closet/extract-garment-profile";
import { ClosetCatalogTab } from "@/components/closet/ClosetCatalogTab";
import { ClosetUploaderTab } from "@/components/closet/ClosetUploaderTab";
import { ClosetAnalyticsTab } from "@/components/closet/ClosetAnalyticsTab";
import { ClosetSimulatorTab } from "@/components/closet/ClosetSimulatorTab";
import {
  BATCH_STEP,
  CATEGORY_SUB_OPTIONS,
  COLOR_HEX_DEFAULTS,
  INITIAL_BATCH,
  MODE_SHORT,
  SIM_PRESETS,
  type SimFormState,
} from "@/components/closet/simulator-presets";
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

    const catalogTabProps = { catFilter, effectiveFallbackScopeCount, filtered, garments, handleScopedRetag, handleSingleUploadFilePick, handleUploadSubmit, incomingCount, isRetagBarOpen, loadMoreRef, nonWishlistAllCount, onMarkIncomingDelivered, onPinToToday, onQuickLaundry, openLightbox, query, queuedRetagCount, retagBusy, retagErr, retagMsg, retagScope, selectedGarmentIds, setCatFilter, setClosetSection, setQuery, setRetagBarPref, setRetagScope, setSelectedGarmentIds, setShowRawPhotos, setShowUpload, setStatusFilter, setUploadAutoTag, setUploadCat, setUploadColor, setUploadCost, setUploadName, setUploadRunCutout, setVisibleCount, showRawPhotos, showUpload, statusFilter, stylePack, toggleSelectGarment, uploadAutoTag, uploadCat, uploadColor, uploadCost, uploadName, uploadOklchProfile, uploadRunCutout, uploading, visibleCount, visibleItems };
  const uploaderTabProps = { onOpenCalibrator, onUploaded, setClosetSection, stylePack };
  const analyticsTabProps = { analytics, analyticsLoading, analyticsTab, fetchAnalytics, filteredOrphans, garments, onPinToToday, onUpdateGarmentPrice, openLightbox, orphanFilter, priceEditId, priceEditVal, savingPrice, setAnalyticsTab, setOrphanFilter, setPriceEditId, setPriceEditVal, setSavingPrice, triggerPresetSimulation };
  const simulatorTabProps = { dragActive, extractingPhoto, garments, handleScreenshotFile, openLightbox, runSimulation, screenshotProfile, setDragActive, setScreenshotProfile, setShowCustomBuilder, setSimForm, showCustomBuilder, simForm, simLoading, simResult, simulatorRef };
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
      {closetSection === "simulator" && <ClosetSimulatorTab {...simulatorTabProps} />}

      {/* =================================================================== */}
      {/* 2. CLOSET UTILIZATION, CPW ANALYTICS & ORPHAN DIAGNOSIS             */}
      {/* =================================================================== */}
      {closetSection === "analytics" && <ClosetAnalyticsTab {...analyticsTabProps} />}

      {/* =================================================================== */}
      {/* 2B. BULK ENRICHMENT & REVIEW GRID                                   */}
      {/* =================================================================== */}
      {closetSection === "enrich" && <ClosetUploaderTab {...uploaderTabProps} />}

      {/* =================================================================== */}
      {/* 3. STUDIO DIGITAL CLOSET MATRIX                                     */}
      {/* =================================================================== */}
      {closetSection === "wardrobe" && <ClosetCatalogTab {...catalogTabProps} />}
    </div>
  );
}

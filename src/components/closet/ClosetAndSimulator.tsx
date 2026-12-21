"use client";

import React, { useEffect, useRef, useState } from "react";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { useClosetController } from "@/hooks/useClosetController";
import { ClosetCatalogTab } from "@/components/closet/ClosetCatalogTab";
import { ClosetUploaderTab } from "@/components/closet/ClosetUploaderTab";
import { ClosetAnalyticsTab } from "@/components/closet/ClosetAnalyticsTab";
import { ClosetSimulatorTab } from "@/components/closet/ClosetSimulatorTab";
import { SIM_PRESETS } from "@/components/closet/simulator-presets";
import type {
  CalibrationLaneId,
  Garment,
  StylePackId,
  VisionRetagQueueState,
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
  const [closetSection, setClosetSection] = useState<
    "wardrobe" | "analytics" | "simulator" | "enrich"
  >(
    controlledAnalyticsTab && controlledAnalyticsTab !== "orphans" ? "analytics" : "wardrobe"
  );
  const [internalQuery, setInternalQuery] = useState("");
  const [internalCatFilter, setInternalCatFilter] = useState<string>("all");
  const [internalStatusFilter, setInternalStatusFilter] = useState<string>("all");
  const [showRawPhotos, setShowRawPhotos] = useState(!studioCutoutDefault);
  const [showUpload, setShowUpload] = useState(false);
  const [retagBarPref, setRetagBarPref] = useState<boolean | null>(null);
  const pendingSimScrollRef = useRef(false);
  const [internalAnalyticsTab, setInternalAnalyticsTab] = useState<
    "orphans" | "cpw" | "workhorses"
  >("orphans");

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

  const controller = useClosetController({
    garments,
    retagQueue,
    query,
    catFilter,
    statusFilter,
    onUploaded,
    isWardrobeSectionVisible: closetSection === "wardrobe",
    analyticsMode: "lazy",
    shouldFetchAnalytics: closetSection === "analytics",
    defaultUploadCost: "150",
    observerRootMargin: "420px",
    onUploadSuccess: () => setShowUpload(false),
  });

  const isRetagBarOpen = retagBarPref ?? controller.effectiveFallbackScopeCount > 0;

  useEffect(() => {
    if (closetSection === "simulator" && pendingSimScrollRef.current) {
      pendingSimScrollRef.current = false;
      controller.simulatorRef.current?.scrollIntoView({ behavior: "auto", block: "start" });
    }
  }, [closetSection, controller.simulatorRef]);

  const triggerPresetSimulation = (presetKey: string) => {
    const found = SIM_PRESETS.find((p) => p.presetKey === presetKey) || SIM_PRESETS[0];
    controller.setScreenshotProfile(null);
    controller.setSimForm(found);
    pendingSimScrollRef.current = true;
    setClosetSection("simulator");
    void controller.runSimulation(found);
  };

  const catalogTabProps = {
    catFilter,
    effectiveFallbackScopeCount: controller.effectiveFallbackScopeCount,
    filtered: controller.filtered,
    garments,
    handleScopedRetag: controller.handleScopedRetag,
    handleSingleUploadFilePick: controller.handleSingleUploadFilePick,
    handleUploadSubmit: controller.handleUploadSubmit,
    incomingCount: controller.incomingCount,
    isRetagBarOpen,
    loadMoreRef: controller.loadMoreRef,
    nonWishlistAllCount: controller.nonWishlistAllCount,
    onMarkIncomingDelivered,
    onPinToToday,
    onQuickLaundry,
    openLightbox,
    query,
    queuedRetagCount: controller.queuedRetagCount,
    retagBusy: controller.retagBusy,
    retagErr: controller.retagErr,
    retagMsg: controller.retagMsg,
    retagScope: controller.retagScope,
    selectedGarmentIds: controller.selectedGarmentIds,
    setCatFilter,
    setClosetSection,
    setQuery,
    setRetagBarPref,
    setRetagScope: controller.setRetagScope,
    setSelectedGarmentIds: controller.setSelectedGarmentIds,
    setShowRawPhotos,
    setShowUpload,
    setStatusFilter,
    setUploadAutoTag: controller.setUploadAutoTag,
    setUploadCat: controller.setUploadCat,
    setUploadColor: controller.setUploadColor,
    setUploadCost: controller.setUploadCost,
    setUploadName: controller.setUploadName,
    setUploadRunCutout: controller.setUploadRunCutout,
    setVisibleCount: controller.setVisibleCount,
    showRawPhotos,
    showUpload,
    statusFilter,
    stylePack,
    toggleSelectGarment: controller.toggleSelectGarment,
    uploadAutoTag: controller.uploadAutoTag,
    uploadCat: controller.uploadCat,
    uploadColor: controller.uploadColor,
    uploadCost: controller.uploadCost,
    uploadName: controller.uploadName,
    uploadOklchProfile: controller.uploadOklchProfile,
    uploadRunCutout: controller.uploadRunCutout,
    uploading: controller.uploading,
    visibleCount: controller.visibleCount,
    visibleItems: controller.visibleItems,
  };
  const uploaderTabProps = { onOpenCalibrator, onUploaded, setClosetSection, stylePack };
  const analyticsTabProps = {
    analytics: controller.analytics,
    analyticsLoading: controller.analyticsLoading,
    analyticsTab,
    fetchAnalytics: controller.fetchAnalytics,
    filteredOrphans: controller.filteredOrphans,
    garments,
    onPinToToday,
    onUpdateGarmentPrice,
    openLightbox,
    orphanFilter: controller.orphanFilter,
    priceEditId: controller.priceEditId,
    priceEditVal: controller.priceEditVal,
    savingPrice: controller.savingPrice,
    setAnalyticsTab,
    setOrphanFilter: controller.setOrphanFilter,
    setPriceEditId: controller.setPriceEditId,
    setPriceEditVal: controller.setPriceEditVal,
    setSavingPrice: controller.setSavingPrice,
    triggerPresetSimulation,
  };
  const simulatorTabProps = {
    dragActive: controller.dragActive,
    extractingPhoto: controller.extractingPhoto,
    garments,
    handleScreenshotFile: controller.handleScreenshotFile,
    openLightbox,
    runSimulation: controller.runSimulation,
    screenshotProfile: controller.screenshotProfile,
    setDragActive: controller.setDragActive,
    setScreenshotProfile: controller.setScreenshotProfile,
    setShowCustomBuilder: controller.setShowCustomBuilder,
    setSimForm: controller.setSimForm,
    showCustomBuilder: controller.showCustomBuilder,
    simForm: controller.simForm,
    simLoading: controller.simLoading,
    simResult: controller.simResult,
    simulatorRef: controller.simulatorRef,
  };

  return (
    <div className="space-y-4">
      {/* === [1] Top Structural Header & 4-Way Mode Matrix === */}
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
                  ? `Studio Wardrobe (${controller.filtered.length})`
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

      {/* === [2] Active Closet Section Panel === */}
      {closetSection === "simulator" && <ClosetSimulatorTab {...simulatorTabProps} />}
      {closetSection === "analytics" && <ClosetAnalyticsTab {...analyticsTabProps} />}
      {closetSection === "enrich" && <ClosetUploaderTab {...uploaderTabProps} />}
      {closetSection === "wardrobe" && <ClosetCatalogTab {...catalogTabProps} />}
    </div>
  );
}

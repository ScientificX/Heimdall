"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  extractGarmentProfileFromFile,
  type ExtractedScreenshotProfile,
} from "@/components/closet/extract-garment-profile";
import {
  BATCH_STEP,
  INITIAL_BATCH,
  SIM_PRESETS,
  type SimFormState,
} from "@/components/closet/simulator-presets";
import { MobileClosetFilterSheet } from "@/components/mobile/MobileClosetFilterSheet";
import { MobileGarmentSheet } from "@/components/mobile/MobileGarmentSheet";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import type {
  ClosetAnalyticsReport,
  ColorFamily,
  Garment,
  GarmentCategory,
  ScoredOutfit,
  VisionRetagScope,
} from "@/types";

const ClosetAnalyticsTab = dynamic(() =>
  import("@/components/closet/ClosetAnalyticsTab").then((m) => m.ClosetAnalyticsTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING ANALYTICS" /> }
);
const ClosetSimulatorTab = dynamic(() =>
  import("@/components/closet/ClosetSimulatorTab").then((m) => m.ClosetSimulatorTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING SIMULATOR" /> }
);
const ClosetUploaderTab = dynamic(() =>
  import("@/components/closet/ClosetUploaderTab").then((m) => m.ClosetUploaderTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING BULK ENRICHMENT" /> }
);

/**
 * HD-047 — Mobile `CLOSET` View (`<768px`, `tab === "closet"`).
 *
 * Leads with a clean 3-mode strip (`CLOSET` | `GAPS & SIM` | `+ ADD`), one
 * sticky search + `[FILTER ▾]` bar, and a 2-column `.stock-tyvek` specimen grid
 * where tapping any garment opens `MobileGarmentSheet`.
 */
export function MobileClosetView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { openLightbox } = useImageLightbox();
  const jobsPoller = useSharedJobsPoller();
  const { state, route, mode, navigate, notify, postAction, workspace, setCalibratorState } = ctx;
  const config = state.config;
  const garments = state.garments;
  const studioCutoutDefault = config.features.studioCutoutView;
  const stylePack = config.userProfile.stylePack || "menswear";

  const [section, setSection] = useState<"wardrobe" | "insights" | "add">(
    route.closetAnalytics !== "orphans" ? "insights" : "wardrobe"
  );
  const [insightsMode, setInsightsMode] = useState<"analytics" | "simulator">("analytics");
  const [addMode, setAddMode] = useState<"quick" | "bulk">("quick");
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [activeGarmentId, setActiveGarmentId] = useState<string | null>(null);
  const [showRawPhotos, setShowRawPhotos] = useState(!studioCutoutDefault);
  const [retagScope, setRetagScope] = useState<VisionRetagScope>("fallback_queue");
  const [retagSelectMode, setRetagSelectMode] = useState(false);
  const [selectedGarmentIds, setSelectedGarmentIds] = useState<Set<string>>(() => new Set());
  const [retagBusy, setRetagBusy] = useState(false);
  const [retagErr, setRetagErr] = useState<string | null>(null);
  const [retagMsg, setRetagMsg] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const simulatorRef = useRef<HTMLDivElement | null>(null);

  const byId = useMemo(() => new Map(garments.map((g) => [g.id, g])), [garments]);
  const activeGarment = activeGarmentId ? byId.get(activeGarmentId) ?? null : null;

  const query = route.closetQuery;
  const catFilter = route.closetCat;
  const statusFilter = route.closetStatus;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return garments.filter((g) => {
      if (catFilter !== "all" && g.category !== catFilter) return false;
      if (statusFilter !== "all" && g.status !== statusFilter) return false;
      if (q) {
        return (
          g.name.toLowerCase().includes(q) ||
          g.primaryColor.toLowerCase().includes(q) ||
          Boolean(g.brand && g.brand.toLowerCase().includes(q)) ||
          g.subcategory.toLowerCase().includes(q) ||
          g.notes.toLowerCase().includes(q) ||
          g.id.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [garments, catFilter, statusFilter, query]);

  useEffect(() => {
    setVisibleCount(INITIAL_BATCH);
  }, [query, catFilter, statusFilter]);

  useEffect(() => {
    if (route.closetAnalytics !== "orphans") {
      setSection("insights");
      setInsightsMode("analytics");
    }
  }, [route.closetAnalytics]);

  useEffect(() => {
    if (section !== "wardrobe") return;
    const el = loadMoreRef.current;
    if (!el || visibleCount >= filtered.length) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((prev) => Math.min(filtered.length, prev + BATCH_STEP));
        }
      },
      { rootMargin: "360px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visibleCount, filtered.length, section]);

  const incomingCount = useMemo(
    () => garments.filter((g) => g.status === "incoming").length,
    [garments]
  );
  const fallbackCount = useMemo(
    () =>
      Math.max(
        state.retagQueue?.items?.length || 0,
        garments.filter(
          (g) =>
            g.status !== "wishlist" &&
            (g.notes === "Cataloged via Heimdall enrichment pipeline" ||
              g.notes.startsWith("Fallback metadata"))
        ).length
      ),
    [garments, state.retagQueue]
  );
  const filteredNonWishlistCount = useMemo(
    () => filtered.filter((g) => g.status !== "wishlist").length,
    [filtered]
  );
  const nonWishlistAllCount = useMemo(
    () => garments.filter((g) => g.status !== "wishlist").length,
    [garments]
  );

  const toggleSelectGarment = useCallback((id: string) => {
    setSelectedGarmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
          `Queued into Vision Re-Tag Queue (${data.queue?.items?.length || 0} total queued).`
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
          `Re-tagged ${totalUpdated} item(s) via ${data.modelUsed || "Vision AI"}.`
        );
      }
      workspace.invalidate();
      await workspace.fetchFullState();
    } catch {
      setRetagErr("Network error calling Vision AI re-tag queue.");
    } finally {
      setRetagBusy(false);
    }
  }

  // Lazy Analytics & Simulator state (fetched only when user opens `GAPS & SIM`)
  const [analytics, setAnalytics] = useState<ClosetAnalyticsReport | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [orphanFilter, setOrphanFilter] = useState<
    "all" | "gap_bottleneck" | "fit_friction" | "seasonal_casual"
  >("all");
  const [priceEditId, setPriceEditId] = useState("");
  const [priceEditVal, setPriceEditVal] = useState("85");
  const [savingPrice, setSavingPrice] = useState(false);

  const [simForm, setSimForm] = useState<SimFormState>(SIM_PRESETS[0]);
  const [showCustomBuilder, setShowCustomBuilder] = useState(false);
  const [screenshotProfile, setScreenshotProfile] = useState<ExtractedScreenshotProfile | null>(
    null
  );
  const [extractingPhoto, setExtractingPhoto] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [simLoading, setSimLoading] = useState(false);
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

  const fetchAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "closet_analytics" }),
      });
      const data = await res.json();
      if (data.ok && data.analytics) setAnalytics(data.analytics);
    } finally {
      setAnalyticsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section === "insights" && insightsMode === "analytics" && !analytics && !analyticsLoading) {
      void fetchAnalytics();
    }
  }, [section, insightsMode, analytics, analyticsLoading, fetchAnalytics]);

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
        sleeveType:
          target.category === "trousers" || target.category === "footwear" ? "na" : "long",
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
      const nextForm: SimFormState = {
        ...simForm,
        presetKey: undefined,
        label: "Custom Screenshot Candidate",
        name: `${extracted.primaryColor[0].toUpperCase() + extracted.primaryColor.slice(1)} ${simForm.subcategory.replace("_", " ")}`,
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

  // Quick single-photo upload state
  const [uploadName, setUploadName] = useState("");
  const [uploadCat, setUploadCat] = useState<GarmentCategory | "auto">("auto");
  const [uploadColor, setUploadColor] = useState<ColorFamily | "auto">("auto");
  const [uploadCost, setUploadCost] = useState("");
  const [uploadAutoTag, setUploadAutoTag] = useState(true);
  const [uploadRunCutout, setUploadRunCutout] = useState(true);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadProfile, setUploadProfile] = useState<ExtractedScreenshotProfile | null>(null);
  const [uploading, setUploading] = useState(false);

  const handlePinToToday = (id: string) => {
    const target = byId.get(id);
    let nextMode = mode;
    if (target) {
      if (
        !target.officeFriendly ||
        target.subcategory === "joggers_shorts" ||
        target.subcategory === "cargo_trousers"
      ) {
        nextMode = "casual_weekend";
      } else if (target.subcategory === "waistcoat" && mode === "casual_weekend") {
        nextMode = "sharp_tailoring";
      }
    }
    navigate(
      {
        tab: "today",
        mode: nextMode,
        view: "top5",
        locked: [id],
        vibe: "all",
        outfit: null,
        look: 1,
      },
      { scrollTop: true }
    );
    notify(`Pinned ${target?.name || "piece"} to Today Stage`, {
      tone: "done",
      category: "CLOSET",
    });
  };

  const handleQuickLaundry = async (id: string, nextState: "clean_ready" | "in_hamper") => {
    await postAction(
      { action: "update_garment", id, patch: { laundryState: nextState } },
      nextState === "in_hamper" ? "Moved to hamper" : "Marked clean & ready",
      (prev) => ({
        ...prev,
        garments: prev.garments.map((g) => (g.id === id ? { ...g, laundryState: nextState } : g)),
      })
    );
  };

  const handleUpdateGarmentPrice = async (id: string, costEur: number) => {
    await postAction(
      { action: "update_garment", id, patch: { costEur } },
      `Updated price to €${costEur}`,
      (prev) => ({
        ...prev,
        garments: prev.garments.map((g) => (g.id === id ? { ...g, costEur } : g)),
      })
    );
  };

  const handleMarkIncomingDelivered = async () => {
    await postAction(
      { action: "mark_incoming_delivered" },
      "Incoming orders moved to Owned Closet!",
      (prev) => ({
        ...prev,
        garments: prev.garments.map((g) =>
          g.status === "incoming" ? { ...g, status: "owned" } : g
        ),
      })
    );
  };

  const handleUploaded = async () => {
    workspace.invalidate();
    notify("Wardrobe updated!", { tone: "done", category: "CLOSET" });
    await workspace.fetchFullState();
  };

  async function handleQuickUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!uploadFile || uploading) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", uploadFile);
      if (uploadName.trim()) fd.append("name", uploadName.trim());
      fd.append("category", uploadCat);
      fd.append("colorFamily", uploadColor);
      if (uploadColor !== "auto") fd.append("primaryColor", uploadColor.replace("_", " "));
      if (uploadCost.trim()) fd.append("costEur", uploadCost.trim());
      fd.append("autoTag", uploadAutoTag ? "1" : "0");
      fd.append("runCutout", uploadRunCutout ? "1" : "0");
      if (uploadProfile) {
        fd.append(
          "clientOklchProfile",
          JSON.stringify({
            dominantHex: uploadProfile.dominantHex,
            oklch: uploadProfile.oklch,
            colorFamily: uploadProfile.colorFamily,
            primaryColor: uploadProfile.primaryColor,
            undertone: uploadProfile.undertone,
            value: uploadProfile.value,
            swatches: uploadProfile.swatches,
          })
        );
      }
      const res = await fetch("/api/upload", { method: "POST", body: fd });
      if (res.ok) {
        setUploadFile(null);
        setUploadProfile(null);
        setUploadName("");
        setSection("wardrobe");
        await handleUploaded();
      }
    } finally {
      setUploading(false);
    }
  }

  const activeFilterCount = (catFilter !== "all" ? 1 : 0) + (statusFilter !== "all" ? 1 : 0);
  const visibleItems = filtered.slice(0, visibleCount);
  const filteredOrphans = useMemo(() => {
    if (!analytics) return [];
    if (orphanFilter === "all") return analytics.orphanDiagnostics;
    return analytics.orphanDiagnostics.filter((o) => o.severity === orphanFilter);
  }, [analytics, orphanFilter]);

  return (
    <div className="space-y-2.5">
      {/* Compact 3-Way Section Strip */}
      <div
        role="tablist"
        aria-label="Closet sections"
        className="grid grid-cols-[1.15fr_1fr_0.85fr] gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={section === "wardrobe"}
          onClick={() => setSection("wardrobe")}
          className="tab-secondary tap min-h-[44px] px-2 text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap"
        >
          CLOSET ({filtered.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "insights"}
          onClick={() => setSection("insights")}
          className="tab-secondary tap min-h-[44px] px-2 text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap"
        >
          GAPS &amp; SIM
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "add"}
          onClick={() => setSection("add")}
          className="tab-secondary tap min-h-[44px] px-2 text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap"
        >
          + ADD
        </button>
      </div>

      {section === "wardrobe" && (
        <>
          {/* Single Sticky Search + Filter Sheet Bar */}
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5">
            <input
              type="search"
              value={query}
              onChange={(e) => navigate({ closetQuery: e.target.value }, { replace: true })}
              placeholder={`Search ${garments.length} pieces...`}
              aria-label="Search closet garments"
              className="telemetry-input min-h-[44px] px-3 min-w-0"
            />
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setFilterSheetOpen(true)}
              className={`tap px-3 border border-[var(--border-strong)] text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap ${
                activeFilterCount > 0
                  ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]"
                  : "bg-[var(--bg-panel)] text-[var(--ink-primary)]"
              }`}
            >
              FILTER{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ""} ▾
            </button>
          </div>

          {retagSelectMode && (
            <div className="border border-[var(--border-strong)] bg-[var(--bg-panel)] p-2 space-y-1.5">
              <div className="flex items-center justify-between gap-1.5 text-[0.6875rem] font-bold uppercase">
                <span>RE-TAG SELECTION ({selectedGarmentIds.size} PICKED)</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedGarmentIds(
                        new Set(filtered.filter((g) => g.status !== "wishlist").map((g) => g.id))
                      )
                    }
                    className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem]"
                  >
                    ALL ({filteredNonWishlistCount})
                  </button>
                  {selectedGarmentIds.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedGarmentIds(new Set())}
                      className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem]"
                    >
                      CLEAR
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRetagSelectMode(false)}
                    className="action-cell tap-dense px-2 py-0.5 text-[0.6875rem]"
                  >
                    DONE
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={retagBusy || selectedGarmentIds.size === 0}
                  onClick={() => {
                    setRetagScope("selected");
                    void handleScopedRetag(false);
                  }}
                  className="action-cell tap-dense justify-center text-[0.6875rem]"
                >
                  QUEUE ({selectedGarmentIds.size})
                </button>
                <button
                  type="button"
                  disabled={retagBusy || selectedGarmentIds.size === 0}
                  onClick={() => {
                    setRetagScope("selected");
                    void handleScopedRetag(true);
                  }}
                  className="action-cell action-cell--volt tap-dense justify-center text-[0.6875rem] font-bold"
                >
                  {retagBusy ? "RE-TAGGING..." : `RE-TAG (${selectedGarmentIds.size}) ->`}
                </button>
              </div>
              {retagErr && (
                <div className="text-[0.6875rem] text-[var(--signal-crimson)]">ERR // {retagErr}</div>
              )}
              {retagMsg && (
                <div className="text-[0.6875rem] text-[var(--ink-secondary)]">OK // {retagMsg}</div>
              )}
            </div>
          )}

          {(activeFilterCount > 0 || incomingCount > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {catFilter !== "all" && (
                <button
                  type="button"
                  onClick={() => navigate({ closetCat: "all" })}
                  className="tap-dense px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-bold uppercase"
                >
                  CAT: {catFilter.replace(/_/g, " ")} [X]
                </button>
              )}
              {statusFilter !== "all" && (
                <button
                  type="button"
                  onClick={() => navigate({ closetStatus: "all" })}
                  className="tap-dense px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-bold uppercase"
                >
                  STATUS: {statusFilter} [X]
                </button>
              )}
              {incomingCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleMarkIncomingDelivered()}
                  className="action-cell action-cell--cyan tap-dense px-2 py-0.5 text-[0.6875rem]"
                >
                  DELIVERED ({incomingCount}) -&gt;
                </button>
              )}
            </div>
          )}

          {garments.length === 0 ? (
            <div className="chamber-halftone p-5 text-center space-y-3">
              <div className="text-xs font-bold uppercase">
                EMPTY CLOSET // IMPORT PHOTOS OR A ZIP BATCH
              </div>
              <button
                type="button"
                onClick={() => {
                  setSection("add");
                  setAddMode("bulk");
                }}
                className="tap action-cell action-cell--volt font-bold"
              >
                OPEN BULK IMPORT -&gt;
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {visibleItems.map((g) => {
                const imgSrc = showRawPhotos ? g.cardImage : g.cutoutImage;
                const clean = g.laundryState === "clean_ready";
                return (
                  <article
                    key={g.id}
                    className="closet-card-cv border border-[var(--border-strong)] bg-[var(--bg-panel)] flex flex-col justify-between overflow-hidden min-w-0"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (retagSelectMode && g.status !== "wishlist") {
                          setRetagScope("selected");
                          toggleSelectGarment(g.id);
                          return;
                        }
                        setActiveGarmentId(g.id);
                      }}
                      className="w-full flex flex-col text-left hover:bg-[var(--bg-recessed)] min-w-0"
                    >
                      <div
                        className={`border-0 border-b border-[var(--border-grid)] h-36 w-full grid place-items-center relative overflow-hidden ${
                          showRawPhotos ? "bg-[#090A0D]" : "specimen-well p-2"
                        }`}
                      >
                        <img
                          src={imgSrc}
                          alt={g.name}
                          loading="lazy"
                          decoding="async"
                          className={
                            showRawPhotos
                              ? "w-full h-full object-cover"
                              : "max-h-28 w-auto object-contain cutout-multiply"
                          }
                        />
                        <span
                          aria-hidden="true"
                          title={g.laundryState.replace(/_/g, " ")}
                          className={`absolute top-1.5 right-1.5 w-2 h-2 border border-[#090A0D] ${
                            clean ? "bg-[#090A0D]" : "bg-[var(--signal-orange)]"
                          }`}
                        />
                        {retagSelectMode && g.status !== "wishlist" && (
                          <span
                            className={`absolute bottom-1 left-1 px-1.5 py-0.5 border text-[0.625rem] font-bold uppercase ${
                              selectedGarmentIds.has(g.id)
                                ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                                : "bg-[#090A0D]/85 text-[#F2F4F0] border-[#3B414F]"
                            }`}
                          >
                            {selectedGarmentIds.has(g.id) ? "✓ PICKED" : "+ PICK"}
                          </span>
                        )}
                        {g.status !== "owned" && (
                          <span className="absolute top-1 left-1 px-1 bg-[#090A0D] text-[#00E5FF] text-[0.625rem] font-bold uppercase">
                            {g.status === "incoming" ? "INC" : "WISH"}
                          </span>
                        )}
                      </div>

                      <div className="p-2 w-full min-w-0">
                        <div className="text-xs font-bold text-[var(--ink-primary)] truncate">
                          {g.name}
                        </div>
                        <div className="mt-0.5 flex items-center justify-between gap-1 text-[0.6875rem] text-[var(--ink-secondary)] uppercase">
                          <span className="inline-flex items-center gap-1 min-w-0 truncate">
                            <span
                              className="inline-block w-2.5 h-2.5 border border-[#090A0D] shrink-0"
                              style={{ backgroundColor: g.dominantHex }}
                            />
                            <span className="truncate">{g.category.replace(/_/g, " ")}</span>
                          </span>
                          <span className="shrink-0 tabular-nums">F{g.formality}</span>
                        </div>
                      </div>
                    </button>

                    <div className="border-t border-[var(--border-grid)] flex items-stretch divide-x divide-[var(--border-grid)]">
                      {g.category === "accessory" ? (
                        <span className="flex-1 min-h-[36px] px-2 flex items-center justify-center bg-[var(--bg-recessed)] text-[var(--ink-muted)] text-[0.6875rem] font-semibold uppercase">
                          ACCESSORY
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-mobile-closet-style=""
                          onClick={() => handlePinToToday(g.id)}
                          className="action-cell tap-dense flex-1 border-0 px-2 py-1.5 justify-between text-[0.6875rem] font-bold"
                        >
                          <span>STYLE</span>
                          <span>-&gt;</span>
                        </button>
                      )}

                      {g.status !== "wishlist" && g.category !== "accessory" && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleQuickLaundry(g.id, clean ? "in_hamper" : "clean_ready")
                          }
                          aria-label={
                            clean
                              ? `Move ${g.name} to hamper`
                              : `Mark ${g.name} clean and ready`
                          }
                          title={clean ? "Toss in hamper" : "Mark clean"}
                          className={`tap-dense px-2 text-[0.6875rem] font-bold uppercase inline-flex items-center justify-center shrink-0 ${
                            clean
                              ? "bg-[var(--bg-panel)] text-[var(--ink-secondary)] hover:bg-[var(--signal-orange)] hover:text-[#090A0D]"
                              : "bg-[var(--signal-primary-tint)] text-[var(--ink-primary)] hover:bg-[var(--signal-volt)] hover:text-[#090A0D]"
                          }`}
                        >
                          {clean ? "[H]" : "[✓]"}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {visibleCount < filtered.length && <div ref={loadMoreRef} className="h-6" />}
        </>
      )}

      {section === "insights" && (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]">
            <button
              type="button"
              aria-pressed={insightsMode === "analytics"}
              onClick={() => setInsightsMode("analytics")}
              className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
                insightsMode === "analytics" ? "is-active" : ""
              }`}
            >
              ORPHANS &amp; CPW
            </button>
            <button
              type="button"
              aria-pressed={insightsMode === "simulator"}
              onClick={() => setInsightsMode("simulator")}
              className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
                insightsMode === "simulator" ? "is-active" : ""
              }`}
            >
              PURCHASE SIM
            </button>
          </div>

          {insightsMode === "analytics" ? (
            <ClosetAnalyticsTab
              analytics={analytics}
              analyticsLoading={analyticsLoading}
              analyticsTab={route.closetAnalytics}
              fetchAnalytics={fetchAnalytics}
              filteredOrphans={filteredOrphans}
              garments={garments}
              onPinToToday={handlePinToToday}
              onUpdateGarmentPrice={handleUpdateGarmentPrice}
              openLightbox={openLightbox}
              orphanFilter={orphanFilter}
              priceEditId={priceEditId}
              priceEditVal={priceEditVal}
              savingPrice={savingPrice}
              setAnalyticsTab={(t) => navigate({ closetAnalytics: t })}
              setOrphanFilter={setOrphanFilter}
              setPriceEditId={setPriceEditId}
              setPriceEditVal={setPriceEditVal}
              setSavingPrice={setSavingPrice}
              triggerPresetSimulation={(presetKey) => {
                const found =
                  SIM_PRESETS.find((p) => p.presetKey === presetKey) || SIM_PRESETS[0];
                setScreenshotProfile(null);
                setSimForm(found);
                setInsightsMode("simulator");
                void runSimulation(found);
              }}
            />
          ) : (
            <ClosetSimulatorTab
              dragActive={dragActive}
              extractingPhoto={extractingPhoto}
              garments={garments}
              handleScreenshotFile={handleScreenshotFile}
              openLightbox={openLightbox}
              runSimulation={runSimulation}
              screenshotProfile={screenshotProfile}
              setDragActive={setDragActive}
              setScreenshotProfile={setScreenshotProfile}
              setShowCustomBuilder={setShowCustomBuilder}
              setSimForm={setSimForm}
              showCustomBuilder={showCustomBuilder}
              simForm={simForm}
              simLoading={simLoading}
              simResult={simResult}
              simulatorRef={simulatorRef}
            />
          )}
        </div>
      )}

      {section === "add" && (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 gap-[1px] bg-[var(--border-strong)] border border-[var(--border-strong)]">
            <button
              type="button"
              aria-pressed={addMode === "quick"}
              onClick={() => setAddMode("quick")}
              className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
                addMode === "quick" ? "is-active" : ""
              }`}
            >
              SINGLE PHOTO
            </button>
            <button
              type="button"
              aria-pressed={addMode === "bulk"}
              onClick={() => setAddMode("bulk")}
              className={`tab-secondary tap-dense py-2 text-[0.6875rem] font-bold uppercase ${
                addMode === "bulk" ? "is-active" : ""
              }`}
            >
              BULK ZIP / BATCH
            </button>
          </div>

          {addMode === "quick" ? (
            <form
              onSubmit={(e) => void handleQuickUploadSubmit(e)}
              className="border border-[var(--border-strong)] bg-[var(--bg-panel)] p-3 space-y-3"
            >
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                CAMERA OR PHOTO UPLOAD (AUTO CUTOUT + OKLCH)
              </div>

              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                aria-label="Choose garment photo"
                onChange={async (e) => {
                  const file = e.target.files?.[0] ?? null;
                  setUploadFile(file);
                  setUploadProfile(null);
                  if (!file) return;
                  try {
                    const prof = await extractGarmentProfileFromFile(file);
                    setUploadProfile(prof);
                  } catch {
                    // ignore non-decodable preview
                  }
                }}
                className="telemetry-input w-full p-2"
              />

              <input
                type="text"
                value={uploadName}
                onChange={(e) => setUploadName(e.target.value)}
                required={!uploadAutoTag}
                placeholder={
                  uploadAutoTag
                    ? "Optional garment title (or AI auto-tag)"
                    : "Required garment title"
                }
                aria-label="Garment title"
                className="telemetry-input w-full px-2.5 py-2"
              />

              <div className="grid grid-cols-3 gap-1.5">
                <select
                  value={uploadCat}
                  aria-label="Garment category"
                  onChange={(e) => setUploadCat(e.target.value as GarmentCategory | "auto")}
                  className="telemetry-input px-2 py-2 min-w-0"
                >
                  <option value="auto">Auto Cat</option>
                  <option value="outerwear">Outerwear</option>
                  <option value="blazer_suit">Blazer/Suit</option>
                  <option value="knitwear">Knitwear</option>
                  <option value="shirt">Shirt</option>
                  <option value="polo_tee">Polo/Tee</option>
                  <option value="dress_jumpsuit">One-Piece</option>
                  <option value="trousers">Trousers</option>
                  <option value="skirt">Skirt</option>
                  <option value="footwear">Footwear</option>
                </select>

                <select
                  value={uploadColor}
                  aria-label="Garment color family"
                  onChange={(e) => setUploadColor(e.target.value as ColorFamily | "auto")}
                  className="telemetry-input px-2 py-2 min-w-0"
                >
                  <option value="auto">Auto Color</option>
                  <option value="navy">Navy</option>
                  <option value="black">Black</option>
                  <option value="charcoal">Charcoal</option>
                  <option value="grey">Grey</option>
                  <option value="white">White</option>
                  <option value="cream_stone">Stone/Cream</option>
                  <option value="light_blue">Light Blue</option>
                  <option value="mid_blue">Mid Blue</option>
                  <option value="brown">Brown</option>
                  <option value="tan_camel">Camel/Tan</option>
                  <option value="olive">Olive</option>
                  <option value="green">Green</option>
                  <option value="burgundy_plum">Burgundy</option>
                  <option value="pink">Pink</option>
                  <option value="rust_terracotta">Rust/Terracotta</option>
                </select>

                <input
                  type="number"
                  min={0}
                  value={uploadCost}
                  onChange={(e) => setUploadCost(e.target.value)}
                  placeholder="EUR"
                  aria-label="Optional price in EUR"
                  className="telemetry-input px-2 py-2 min-w-0 tabular-nums"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[var(--border-grid)] text-[0.6875rem]">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={uploadRunCutout}
                    onChange={(e) => setUploadRunCutout(e.target.checked)}
                    className="accent-[var(--signal-primary)]"
                  />
                  <span>STUDIO 800×960 CUTOUT</span>
                </label>

                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={uploadAutoTag}
                    onChange={(e) => setUploadAutoTag(e.target.checked)}
                    className="accent-[var(--signal-primary)]"
                  />
                  <span>AI AUTO-TAG ({stylePack.toUpperCase()})</span>
                </label>
              </div>

              {uploadProfile && (
                <div className="px-2.5 py-1.5 bg-[var(--bg-recessed)] border border-[var(--border-grid)] flex items-center justify-between gap-2 text-[0.6875rem]">
                  <span className="font-semibold uppercase truncate">
                    CLIENT OKLCH: {uploadProfile.primaryColor}
                  </span>
                  <span className="inline-flex items-center gap-1 shrink-0">
                    {uploadProfile.swatches.slice(0, 3).map((sw, idx) => (
                      <span
                        key={idx}
                        className="w-3 h-3 border border-[var(--border-strong)]"
                        style={{ backgroundColor: sw.hex }}
                        title={sw.hex}
                      />
                    ))}
                  </span>
                </div>
              )}

              <button
                type="submit"
                disabled={!uploadFile || uploading}
                className="w-full tap action-cell action-cell--volt justify-center font-bold"
              >
                {uploading ? (
                  <HeimdallActionBusy label="CATALOGING" tone="volt" />
                ) : (
                  "UPLOAD & SEGMENT GARMENT ->"
                )}
              </button>
            </form>
          ) : (
            <ClosetUploaderTab
              onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
              onUploaded={handleUploaded}
              setClosetSection={(sec) => {
                if (sec === "wardrobe") setSection("wardrobe");
              }}
              stylePack={stylePack}
            />
          )}
        </div>
      )}

      {filterSheetOpen && (
        <MobileClosetFilterSheet
          open={filterSheetOpen}
          onClose={() => setFilterSheetOpen(false)}
          catFilter={catFilter}
          onCatFilterChange={(c) => navigate({ closetCat: c })}
          statusFilter={statusFilter}
          onStatusFilterChange={(s) => navigate({ closetStatus: s })}
          showRawPhotos={showRawPhotos}
          onToggleRawPhotos={() => setShowRawPhotos((v) => !v)}
          incomingCount={incomingCount}
          onMarkIncomingDelivered={handleMarkIncomingDelivered}
          fallbackCount={fallbackCount}
          filteredNonWishlistCount={filteredNonWishlistCount}
          selectedCount={selectedGarmentIds.size}
          nonWishlistAllCount={nonWishlistAllCount}
          queuedRetagCount={state.retagQueue?.items?.length || 0}
          retagScope={retagScope}
          onRetagScopeChange={(sc) => {
            setRetagScope(sc);
            if (sc === "selected") setRetagSelectMode(true);
          }}
          retagSelectMode={retagSelectMode}
          onToggleRetagSelectMode={() => setRetagSelectMode((v) => !v)}
          retagBusy={retagBusy}
          retagErr={retagErr}
          retagMsg={retagMsg}
          onRunScopedRetag={handleScopedRetag}
          onOpenVisionRetagQueue={() =>
            navigate({ tab: "queues", queueView: "retag" }, { scrollTop: true })
          }
        />
      )}

      {activeGarment && (
        <MobileGarmentSheet
          open={Boolean(activeGarment)}
          onClose={() => setActiveGarmentId(null)}
          garment={activeGarment}
          showRawPhotos={showRawPhotos}
          onPinToToday={handlePinToToday}
          onQuickLaundry={handleQuickLaundry}
          onUpdateGarmentPrice={handleUpdateGarmentPrice}
        />
      )}
    </div>
  );
}

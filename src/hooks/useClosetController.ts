"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useSharedJobsPoller } from "@/hooks/useJobsPoller";
import {
  countFallbackTaggedGarments,
  filterClosetGarments,
  resolvePinToTodayMode,
} from "@/shared/closet-catalog";
import type {
  ClosetAnalyticsReport,
  ColorFamily,
  Garment,
  GarmentCategory,
  ScoredOutfit,
  VisionRetagQueueState,
  VisionRetagScope,
} from "@/types";

/**
 * @module hooks/useClosetController
 *
 * OWNS:
 *   Headless Closet inventory, batch pagination, Vision AI scoped re-tag queue,
 *   analytics fetching, purchase simulation, single-photo upload, and
 *   workspace-bound garment mutations shared by desktop and mobile Closet views.
 *
 * COLLABORATORS:
 *   - Upstream: `/api/enrichment`, `/api/actions`, `/api/upload`, `useSharedJobsPoller`
 *   - Siblings: `ClosetTabPanel.tsx`, `ClosetAndSimulator.tsx`, `MobileClosetView.tsx`, `@/shared/closet-catalog`
 *
 * INVARIANTS & TRAPS:
 *   - `analyticsMode: "lazy"` (desktop & mobile) fetches `closet_analytics` only when `shouldFetchAnalytics` is true and marks cached analytics stale when garments change while hidden; `"eager"` refreshes on garment changes.
 *   - `handleScreenshotFile` preserves clean filename-to-title extraction (ignoring `screenshot*` / `media*` prefixes) so desktop and mobile share identical behavior.
 *   - Never imports `src/lib/**`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Vision re-tag stays stale after 202 async dispatch -> `handleScopedRetag()` / `jobsPoller.refreshNow()`
 *   - Single photo upload skips OKLCH swatches -> `handleUploadSubmit()`
 *   - Pinning piece keeps wrong occasion mode -> `useClosetWorkspaceActions()` -> `resolvePinToTodayMode()`
 */

export interface ClosetSimResult {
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
}

export function useClosetWorkspaceActions(
  ctx: Pick<WorkspacePanelContext, "state" | "mode" | "navigate" | "notify" | "postAction" | "workspace">,
  pinToastMode: "desktop" | "mobile" = "desktop"
) {
  const { state, mode, navigate, notify, postAction, workspace } = ctx;
  const byId = useMemo(
    () => new Map(state.garments.map((g) => [g.id, g])),
    [state.garments]
  );

  const handlePinToToday = useCallback(
    (id: string) => {
      const target = byId.get(id);
      const nextMode = resolvePinToTodayMode(target, mode);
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
      notify(
        pinToastMode === "mobile"
          ? `Pinned ${target?.name || "piece"} to Today Stage`
          : `Pinned ${target?.name || "piece"} — showing best full-body lookbooks around it!`,
        { tone: "done", category: "CLOSET" }
      );
    },
    [byId, mode, navigate, notify, pinToastMode]
  );

  const handleQuickLaundry = useCallback(
    async (id: string, nextState: "clean_ready" | "in_hamper") => {
      await postAction(
        { action: "update_garment", id, patch: { laundryState: nextState } },
        nextState === "in_hamper" ? "Moved to hamper" : "Marked clean & ready",
        (prev) => ({
          ...prev,
          garments: prev.garments.map((g) =>
            g.id === id ? { ...g, laundryState: nextState } : g
          ),
        })
      );
    },
    [postAction]
  );

  const handleUpdateGarmentPrice = useCallback(
    async (id: string, costEur: number) => {
      await postAction(
        { action: "update_garment", id, patch: { costEur } },
        `Updated price to €${costEur}`,
        (prev) => ({
          ...prev,
          garments: prev.garments.map((g) => (g.id === id ? { ...g, costEur } : g)),
        })
      );
    },
    [postAction]
  );

  const handleMarkIncomingDelivered = useCallback(async () => {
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
  }, [postAction]);

  const handleUploaded = useCallback(async () => {
    workspace.invalidate();
    notify("Wardrobe updated!", { tone: "done", category: "CLOSET" });
    await workspace.fetchFullState();
  }, [workspace, notify]);

  return {
    byId,
    handlePinToToday,
    handleQuickLaundry,
    handleUpdateGarmentPrice,
    handleMarkIncomingDelivered,
    handleUploaded,
  };
}

export interface UseClosetControllerOptions {
  garments: Garment[];
  retagQueue?: VisionRetagQueueState;
  query: string;
  catFilter: string;
  statusFilter: string;
  onUploaded: () => Promise<void>;
  isWardrobeSectionVisible: boolean;
  analyticsMode: "eager" | "lazy";
  shouldFetchAnalytics?: boolean;
  defaultUploadCost?: string;
  observerRootMargin?: string;
  onUploadSuccess?: () => void;
  onScreenshotStarted?: () => void;
}

export function useClosetController(opts: UseClosetControllerOptions) {
  const {
    garments,
    retagQueue,
    query,
    catFilter,
    statusFilter,
    onUploaded,
    isWardrobeSectionVisible,
    analyticsMode,
    shouldFetchAnalytics = false,
    defaultUploadCost = "150",
    observerRootMargin = "420px",
    onUploadSuccess,
    onScreenshotStarted,
  } = opts;
  const jobsPoller = useSharedJobsPoller();

  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const simulatorRef = useRef<HTMLDivElement | null>(null);

  // Scoped Vision AI Re-Tag state
  const [retagScope, setRetagScope] = useState<VisionRetagScope>("fallback_queue");
  const [selectedGarmentIds, setSelectedGarmentIds] = useState<Set<string>>(() => new Set());
  const [retagBusy, setRetagBusy] = useState(false);
  const [retagMsg, setRetagMsg] = useState<string | null>(null);
  const [retagErr, setRetagErr] = useState<string | null>(null);

  // Analytics state
  const [analytics, setAnalytics] = useState<ClosetAnalyticsReport | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(analyticsMode === "eager");
  const analyticsInFlightRef = useRef(false);
  const analyticsStaleRef = useRef(false);
  const prevGarmentsRef = useRef(garments);
  const [orphanFilter, setOrphanFilter] = useState<
    "all" | "gap_bottleneck" | "fit_friction" | "seasonal_casual"
  >("all");
  const [priceEditId, setPriceEditId] = useState("");
  const [priceEditVal, setPriceEditVal] = useState("85");
  const [savingPrice, setSavingPrice] = useState(false);

  // Purchase simulator state
  const [simForm, setSimForm] = useState<SimFormState>(SIM_PRESETS[0]);
  const [showCustomBuilder, setShowCustomBuilder] = useState(false);
  const [screenshotProfile, setScreenshotProfile] = useState<ExtractedScreenshotProfile | null>(null);
  const [extractingPhoto, setExtractingPhoto] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [simResult, setSimResult] = useState<ClosetSimResult | null>(null);
  const [simLoading, setSimLoading] = useState(false);

  // Single-photo upload state
  const [uploadName, setUploadName] = useState("");
  const [uploadCat, setUploadCat] = useState<GarmentCategory | "auto">("auto");
  const [uploadColor, setUploadColor] = useState<ColorFamily | "auto">("auto");
  const [uploadCost, setUploadCost] = useState(defaultUploadCost);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadAutoTag, setUploadAutoTag] = useState(true);
  const [uploadRunCutout, setUploadRunCutout] = useState(true);
  const [uploadOklchProfile, setUploadOklchProfile] = useState<ExtractedScreenshotProfile | null>(null);
  const [uploading, setUploading] = useState(false);

  const filtered = useMemo(
    () => filterClosetGarments(garments, { query, catFilter, statusFilter }),
    [garments, query, catFilter, statusFilter]
  );

  const incomingCount = useMemo(
    () => garments.filter((g) => g.status === "incoming").length,
    [garments]
  );
  const fallbackClosetCount = useMemo(
    () => countFallbackTaggedGarments(garments),
    [garments]
  );
  const queuedRetagCount = retagQueue?.items?.length || 0;
  const effectiveFallbackScopeCount = Math.max(fallbackClosetCount, queuedRetagCount);
  const nonWishlistAllCount = useMemo(
    () => garments.filter((g) => g.status !== "wishlist").length,
    [garments]
  );
  const filteredNonWishlistCount = useMemo(
    () => filtered.filter((g) => g.status !== "wishlist").length,
    [filtered]
  );

  useEffect(() => {
    setVisibleCount(INITIAL_BATCH);
  }, [query, catFilter, statusFilter]);

  useEffect(() => {
    if (!isWardrobeSectionVisible) return;
    const el = loadMoreRef.current;
    if (!el || visibleCount >= filtered.length) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((prev) => Math.min(filtered.length, prev + BATCH_STEP));
        }
      },
      { rootMargin: observerRootMargin }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visibleCount, filtered.length, isWardrobeSectionVisible, observerRootMargin]);

  const toggleSelectGarment = useCallback((id: string) => {
    setSelectedGarmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleScopedRetag = useCallback(
    async (runNow: boolean) => {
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
    },
    [retagScope, selectedGarmentIds, filtered, jobsPoller, onUploaded]
  );

  const fetchAnalytics = useCallback(async () => {
    if (analyticsInFlightRef.current) return;
    analyticsInFlightRef.current = true;
    analyticsStaleRef.current = false;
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
      analyticsInFlightRef.current = false;
      setAnalyticsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (analyticsMode === "eager") {
      void fetchAnalytics();
    }
  }, [analyticsMode, fetchAnalytics, garments]);

  useEffect(() => {
    if (prevGarmentsRef.current === garments) return;
    prevGarmentsRef.current = garments;
    if (analyticsMode === "lazy") {
      if (shouldFetchAnalytics) {
        void fetchAnalytics();
      } else {
        analyticsStaleRef.current = true;
      }
    }
  }, [analyticsMode, garments, shouldFetchAnalytics, fetchAnalytics]);

  useEffect(() => {
    if (
      analyticsMode === "lazy" &&
      shouldFetchAnalytics &&
      (!analytics || analyticsStaleRef.current) &&
      !analyticsInFlightRef.current
    ) {
      analyticsStaleRef.current = false;
      void fetchAnalytics();
    }
  }, [analyticsMode, shouldFetchAnalytics, analytics, fetchAnalytics]);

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

  const handleScreenshotFile = useCallback(
    async (file: File) => {
      setExtractingPhoto(true);
      setShowCustomBuilder(true);
      onScreenshotStarted?.();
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
    },
    [simForm, runSimulation, onScreenshotStarted]
  );

  const handleSingleUploadFilePick = useCallback(async (file: File | null) => {
    setUploadFile(file);
    setUploadOklchProfile(null);
    if (!file) return;
    try {
      const profile = await extractGarmentProfileFromFile(file);
      setUploadOklchProfile(profile);
    } catch {
      // ignore non-decodable previews cleanly
    }
  }, []);

  const handleUploadSubmit = useCallback(
    async (e: React.FormEvent) => {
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
          setUploadFile(null);
          setUploadOklchProfile(null);
          setUploadName("");
          onUploadSuccess?.();
          await onUploaded();
        }
      } finally {
        setUploading(false);
      }
    },
    [
      uploadFile,
      uploading,
      uploadName,
      uploadCat,
      uploadColor,
      uploadCost,
      uploadAutoTag,
      uploadRunCutout,
      uploadOklchProfile,
      onUploadSuccess,
      onUploaded,
    ]
  );

  const visibleItems = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const filteredOrphans = useMemo(() => {
    if (!analytics) return [];
    if (orphanFilter === "all") return analytics.orphanDiagnostics;
    return analytics.orphanDiagnostics.filter((o) => o.severity === orphanFilter);
  }, [analytics, orphanFilter]);

  return {
    filtered,
    visibleItems,
    visibleCount,
    setVisibleCount,
    loadMoreRef,
    simulatorRef,
    incomingCount,
    fallbackClosetCount,
    queuedRetagCount,
    effectiveFallbackScopeCount,
    nonWishlistAllCount,
    filteredNonWishlistCount,
    retagScope,
    setRetagScope,
    selectedGarmentIds,
    setSelectedGarmentIds,
    toggleSelectGarment,
    retagBusy,
    retagMsg,
    retagErr,
    handleScopedRetag,
    analytics,
    analyticsLoading,
    fetchAnalytics,
    orphanFilter,
    setOrphanFilter,
    filteredOrphans,
    priceEditId,
    setPriceEditId,
    priceEditVal,
    setPriceEditVal,
    savingPrice,
    setSavingPrice,
    simForm,
    setSimForm,
    showCustomBuilder,
    setShowCustomBuilder,
    screenshotProfile,
    setScreenshotProfile,
    extractingPhoto,
    dragActive,
    setDragActive,
    simResult,
    simLoading,
    runSimulation,
    handleScreenshotFile,
    uploadName,
    setUploadName,
    uploadCat,
    setUploadCat,
    uploadColor,
    setUploadColor,
    uploadCost,
    setUploadCost,
    uploadFile,
    uploadAutoTag,
    setUploadAutoTag,
    uploadRunCutout,
    setUploadRunCutout,
    uploadOklchProfile,
    uploading,
    handleSingleUploadFilePick,
    handleUploadSubmit,
  };
}

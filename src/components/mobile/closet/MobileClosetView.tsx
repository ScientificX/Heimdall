"use client";

import React, { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { MobileClosetGrid } from "@/components/mobile/closet/MobileClosetGrid";
import { MobileClosetInsights } from "@/components/mobile/closet/MobileClosetInsights";
import { MobileQuickUploadForm } from "@/components/mobile/closet/MobileQuickUploadForm";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { useClosetController, useClosetWorkspaceActions } from "@/hooks/useClosetController";

/**
 * @module components/mobile/closet/MobileClosetView
 *
 * OWNS:
 *   `<768px` `CLOSET` tab (`tab === "closet"`) coordinating the 3-way switch
 *   (`CLOSET` | `GAPS & SIM` | `+ ADD`), search/`FILTER ▾` bar, and dynamic
 *   sheets/sub-tabs powered by `useClosetController`.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `./MobileClosetGrid.tsx`, `./MobileQuickUploadForm.tsx`, dynamic `MobileClosetFilterSheet`, `MobileGarmentSheet`, `useClosetController`
 *
 * INVARIANTS & TRAPS:
 *   - Uses `analyticsMode: "lazy"` so `closet_analytics` only fetches when opening `GAPS & SIM`.
 *   - Dynamically imports `MobileClosetFilterSheet`, `MobileGarmentSheet`, and desktop analytics/simulator/uploader sub-tabs.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Analytics/upload/re-tag failures -> `@/hooks/useClosetController`
 *   - Garment grid card actions -> `./MobileClosetGrid.tsx`
 */

const ClosetUploaderTab = dynamic(
  () => import("@/components/closet/ClosetUploaderTab").then((m) => m.ClosetUploaderTab),
  { loading: () => <HeimdallModuleLoader compact label="LOADING BULK ENRICHMENT" /> }
);
const MobileClosetFilterSheet = dynamic(() =>
  import("@/components/mobile/closet/MobileClosetFilterSheet").then(
    (m) => m.MobileClosetFilterSheet
  )
);
const MobileGarmentSheet = dynamic(() =>
  import("@/components/mobile/closet/MobileGarmentSheet").then((m) => m.MobileGarmentSheet)
);

export function MobileClosetView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, route, navigate, setCalibratorState } = ctx;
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
  const [retagSelectMode, setRetagSelectMode] = useState(false);

  const actions = useClosetWorkspaceActions(ctx, "mobile");
  const ctrl = useClosetController({
    garments,
    retagQueue: state.retagQueue,
    query: route.closetQuery,
    catFilter: route.closetCat,
    statusFilter: route.closetStatus,
    onUploaded: actions.handleUploaded,
    isWardrobeSectionVisible: section === "wardrobe",
    analyticsMode: "lazy",
    shouldFetchAnalytics: section === "insights" && insightsMode === "analytics",
    defaultUploadCost: "",
    observerRootMargin: "360px",
    onUploadSuccess: () => setSection("wardrobe"),
  });

  useEffect(() => {
    if (route.closetAnalytics !== "orphans") {
      setSection("insights");
      setInsightsMode("analytics");
    }
  }, [route.closetAnalytics]);

  const activeGarment = activeGarmentId ? actions.byId.get(activeGarmentId) ?? null : null;
  const activeFilterCount =
    (route.closetCat !== "all" ? 1 : 0) + (route.closetStatus !== "all" ? 1 : 0);

  return (
    <div className="space-y-2.5">
      {/* === [1] Compact 3-Way Section Strip === */}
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
          CLOSET ({ctrl.filtered.length})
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

      {/* === [2] Wardrobe Search, Filter Trigger & 2-Up Specimen Grid === */}
      {section === "wardrobe" && (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5">
            <input
              type="search"
              value={route.closetQuery}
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

          <MobileClosetGrid
            garmentsTotal={garments.length}
            filtered={ctrl.filtered}
            visibleItems={ctrl.visibleItems}
            visibleCount={ctrl.visibleCount}
            loadMoreRef={ctrl.loadMoreRef}
            catFilter={route.closetCat}
            statusFilter={route.closetStatus}
            incomingCount={ctrl.incomingCount}
            showRawPhotos={showRawPhotos}
            retagSelectMode={retagSelectMode}
            setRetagSelectMode={setRetagSelectMode}
            selectedGarmentIds={ctrl.selectedGarmentIds}
            setSelectedGarmentIds={ctrl.setSelectedGarmentIds}
            setRetagScope={ctrl.setRetagScope}
            filteredNonWishlistCount={ctrl.filteredNonWishlistCount}
            retagBusy={ctrl.retagBusy}
            retagErr={ctrl.retagErr}
            retagMsg={ctrl.retagMsg}
            onClearCat={() => navigate({ closetCat: "all" })}
            onClearStatus={() => navigate({ closetStatus: "all" })}
            onMarkIncomingDelivered={actions.handleMarkIncomingDelivered}
            onRunScopedRetag={ctrl.handleScopedRetag}
            onToggleSelectGarment={ctrl.toggleSelectGarment}
            onOpenGarment={setActiveGarmentId}
            onPinToToday={actions.handlePinToToday}
            onQuickLaundry={actions.handleQuickLaundry}
            onOpenBulkImport={() => {
              setSection("add");
              setAddMode("bulk");
            }}
          />
        </>
      )}

      {/* === [3] Gaps & Purchase Simulator Sub-View === */}
      {section === "insights" && (
        <MobileClosetInsights
          ctx={ctx}
          ctrl={ctrl}
          actions={actions}
          insightsMode={insightsMode}
          setInsightsMode={setInsightsMode}
        />
      )}

      {/* === [4] Add Garment (Single Photo or Bulk ZIP) === */}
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
            <MobileQuickUploadForm
              stylePack={stylePack}
              uploadName={ctrl.uploadName}
              setUploadName={ctrl.setUploadName}
              uploadCat={ctrl.uploadCat}
              setUploadCat={ctrl.setUploadCat}
              uploadColor={ctrl.uploadColor}
              setUploadColor={ctrl.setUploadColor}
              uploadCost={ctrl.uploadCost}
              setUploadCost={ctrl.setUploadCost}
              uploadAutoTag={ctrl.uploadAutoTag}
              setUploadAutoTag={ctrl.setUploadAutoTag}
              uploadRunCutout={ctrl.uploadRunCutout}
              setUploadRunCutout={ctrl.setUploadRunCutout}
              uploadFile={ctrl.uploadFile}
              uploadProfile={ctrl.uploadOklchProfile}
              uploading={ctrl.uploading}
              onPickFile={ctrl.handleSingleUploadFilePick}
              onSubmit={ctrl.handleUploadSubmit}
            />
          ) : (
            <ClosetUploaderTab
              onOpenCalibrator={(lane) => setCalibratorState({ open: true, initialLane: lane })}
              onUploaded={actions.handleUploaded}
              setClosetSection={(sec) => {
                if (sec === "wardrobe") setSection("wardrobe");
              }}
              stylePack={stylePack}
            />
          )}
        </div>
      )}

      {/* === [5] Dynamic Filter & Garment Inspector Sheets === */}
      {filterSheetOpen && (
        <MobileClosetFilterSheet
          open={filterSheetOpen}
          onClose={() => setFilterSheetOpen(false)}
          catFilter={route.closetCat}
          onCatFilterChange={(c) => navigate({ closetCat: c })}
          statusFilter={route.closetStatus}
          onStatusFilterChange={(s) => navigate({ closetStatus: s })}
          showRawPhotos={showRawPhotos}
          onToggleRawPhotos={() => setShowRawPhotos((v) => !v)}
          incomingCount={ctrl.incomingCount}
          onMarkIncomingDelivered={actions.handleMarkIncomingDelivered}
          fallbackCount={ctrl.effectiveFallbackScopeCount}
          filteredNonWishlistCount={ctrl.filteredNonWishlistCount}
          selectedCount={ctrl.selectedGarmentIds.size}
          nonWishlistAllCount={ctrl.nonWishlistAllCount}
          queuedRetagCount={ctrl.queuedRetagCount}
          retagScope={ctrl.retagScope}
          onRetagScopeChange={(sc) => {
            ctrl.setRetagScope(sc);
            if (sc === "selected") setRetagSelectMode(true);
          }}
          retagSelectMode={retagSelectMode}
          onToggleRetagSelectMode={() => setRetagSelectMode((v) => !v)}
          retagBusy={ctrl.retagBusy}
          retagErr={ctrl.retagErr}
          retagMsg={ctrl.retagMsg}
          onRunScopedRetag={ctrl.handleScopedRetag}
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
          onPinToToday={actions.handlePinToToday}
          onQuickLaundry={actions.handleQuickLaundry}
          onUpdateGarmentPrice={actions.handleUpdateGarmentPrice}
        />
      )}
    </div>
  );
}

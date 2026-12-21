"use client";

import React, { useRef } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { CLOSET_CATEGORY_FILTERS, CLOSET_STATUS_FILTERS } from "@/shared/closet-catalog";
import type { VisionRetagScope } from "@/types";

/**
 * @module components/mobile/closet/MobileClosetFilterSheet
 *
 * OWNS:
 *   Pull-up Closet filter drawer (`CATEGORY`, `OWNERSHIP STATUS`), scoped
 *   Vision AI re-tag controls (`enqueue_retag_scope` / `run_retag_queue`),
 *   raw-vs-cutout switch, and incoming delivery shortcut.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileClosetView.tsx` (dynamically imported)
 *   - Siblings: `@/shared/closet-catalog`, `DialogSurface` (`history: true`)
 *
 * INVARIANTS & TRAPS:
 *   - Keeps `history: true` so Back closes the filter drawer cleanly.
 *   - Preserves accessory filter chip so users can still inspect accessories on mobile.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Filter chip mismatch vs desktop -> `CLOSET_CATEGORY_FILTERS` / `CLOSET_STATUS_FILTERS`
 */

const MOBILE_CATEGORY_CHIPS = [
  ...CLOSET_CATEGORY_FILTERS.map((c) => ({ id: c.value, label: c.shortLabel })),
  { id: "accessory", label: "ACCESSORIES" },
];

export interface MobileClosetFilterSheetProps {
  open: boolean;
  onClose: () => void;
  catFilter: string;
  onCatFilterChange: (cat: string) => void;
  statusFilter: string;
  onStatusFilterChange: (status: string) => void;
  showRawPhotos: boolean;
  onToggleRawPhotos: () => void;
  incomingCount: number;
  onMarkIncomingDelivered: () => Promise<void>;
  fallbackCount: number;
  filteredNonWishlistCount: number;
  selectedCount: number;
  nonWishlistAllCount: number;
  queuedRetagCount: number;
  retagScope: VisionRetagScope;
  onRetagScopeChange: (scope: VisionRetagScope) => void;
  retagSelectMode: boolean;
  onToggleRetagSelectMode: () => void;
  retagBusy: boolean;
  retagErr: string | null;
  retagMsg: string | null;
  onRunScopedRetag: (runNow: boolean) => Promise<void>;
  onOpenVisionRetagQueue: () => void;
}

export function MobileClosetFilterSheet({
  open,
  onClose,
  catFilter,
  onCatFilterChange,
  statusFilter,
  onStatusFilterChange,
  showRawPhotos,
  onToggleRawPhotos,
  incomingCount,
  onMarkIncomingDelivered,
  fallbackCount,
  filteredNonWishlistCount,
  selectedCount,
  nonWishlistAllCount,
  queuedRetagCount,
  retagScope,
  onRetagScopeChange,
  retagSelectMode,
  onToggleRetagSelectMode,
  retagBusy,
  retagErr,
  retagMsg,
  onRunScopedRetag,
  onOpenVisionRetagQueue,
}: MobileClosetFilterSheetProps) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open,
    onClose,
    initialFocusRef: closeRef,
    history: true,
  });

  if (!open) return null;

  const scopeOptions: ReadonlyArray<{ id: VisionRetagScope; label: string }> = [
    { id: "fallback_queue", label: `FALLBACK (${fallbackCount})` },
    { id: "filtered", label: `FILTERED (${filteredNonWishlistCount})` },
    { id: "selected", label: `SELECTED (${selectedCount})` },
    { id: "all", label: `ALL (${nonWishlistAllCount})` },
  ];

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/78"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-closet-filter-title"
          className="w-full max-h-[88dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Sheet Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-closet-filter-title" className="dymo-punch">
              SYS.CLOSET // FILTER &amp; STUDIO TOOLS
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close closet filter sheet"
              className="dymo-punch tap border border-[#090A0D]"
            >
              DONE [X]
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 space-y-3">
            {/* === [2] Category & Ownership Status Chips === */}
            <div className="space-y-1.5">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                CATEGORY
              </div>
              <div className="flex flex-wrap gap-1.5">
                {MOBILE_CATEGORY_CHIPS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    aria-pressed={catFilter === c.id}
                    onClick={() => onCatFilterChange(c.id)}
                    className={`tab-secondary tap-dense px-2.5 py-1 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
                      catFilter === c.id ? "is-active" : ""
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5 pt-2 border-t border-[var(--border-grid)]">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                OWNERSHIP STATUS
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {CLOSET_STATUS_FILTERS.map((st) => (
                  <button
                    key={st.value}
                    type="button"
                    aria-pressed={statusFilter === st.value}
                    onClick={() => onStatusFilterChange(st.value)}
                    className={`tab-secondary tap-dense px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
                      statusFilter === st.value ? "is-active" : ""
                    }`}
                  >
                    {st.value === "all" ? "ALL STATUS" : st.label}
                  </button>
                ))}
              </div>
            </div>

            {/* === [3] Vision AI Scoped Re-Tag Controls === */}
            <div className="space-y-2 pt-2 border-t border-[var(--border-grid)]">
              <div className="flex items-center justify-between gap-2 text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                <span>VISION AI SCOPED RE-TAG</span>
                <span className="tabular-nums">[{queuedRetagCount} QUEUED]</span>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {scopeOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={retagBusy}
                    aria-pressed={retagScope === opt.id}
                    onClick={() => onRetagScopeChange(opt.id)}
                    className={`tab-secondary tap-dense px-2 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
                      retagScope === opt.id ? "is-active" : ""
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {retagScope === "selected" && (
                <button
                  type="button"
                  onClick={() => {
                    if (!retagSelectMode) onToggleRetagSelectMode();
                    onClose();
                  }}
                  className="action-cell tap-dense w-full justify-between"
                >
                  <span>PICK CARDS IN CLOSET GRID</span>
                  <span>{retagSelectMode ? "ACTIVE ->" : "SELECT ->"}</span>
                </button>
              )}

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={retagBusy}
                  onClick={() => void onRunScopedRetag(false)}
                  className="action-cell tap-dense justify-center"
                >
                  QUEUE SCOPE
                </button>
                <button
                  type="button"
                  disabled={retagBusy}
                  onClick={() => void onRunScopedRetag(true)}
                  className="action-cell action-cell--volt tap-dense justify-center font-bold"
                >
                  {retagBusy ? "RE-TAGGING..." : "RE-TAG NOW ->"}
                </button>
              </div>

              {retagErr && (
                <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-2.5 py-1.5 text-[0.6875rem] text-[var(--signal-crimson)]">
                  ERR // {retagErr}
                </div>
              )}
              {retagMsg && (
                <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] px-2.5 py-1.5 text-[0.6875rem] text-[var(--ink-primary)]">
                  OK // {retagMsg}
                </div>
              )}
            </div>

            {/* === [4] Studio Display & Batch Ops === */}
            <div className="space-y-1.5 pt-2 border-t border-[var(--border-grid)]">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                STUDIO DISPLAY &amp; BATCH OPS
              </div>
              <div className="flex flex-col gap-1.5">
                <button
                  type="button"
                  onClick={onToggleRawPhotos}
                  className="action-cell tap-dense justify-between"
                >
                  <span>SPECIMEN VIEW</span>
                  <span>{showRawPhotos ? "RAW PHOTOS" : "STUDIO CUTOUTS"}</span>
                </button>

                {incomingCount > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      await onMarkIncomingDelivered();
                      onClose();
                    }}
                    className="action-cell action-cell--cyan tap-dense justify-between"
                  >
                    <span>MARK INCOMING DELIVERED</span>
                    <span>{incomingCount} -&gt; OWNED</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenVisionRetagQueue();
                  }}
                  className={`action-cell tap-dense justify-between ${
                    fallbackCount > 0 ? "action-cell--orange" : ""
                  }`}
                >
                  <span>OPEN RE-TAG QUEUE HUB</span>
                  <span>{fallbackCount > 0 ? `${fallbackCount} FALLBACK ->` : "QUEUES ->"}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

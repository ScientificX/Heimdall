"use client";

import React, { useRef } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { VisionRetagScope } from "@/types";

const CATEGORIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "all", label: "ALL" },
  { id: "outerwear", label: "OUTERWEAR" },
  { id: "blazer_suit", label: "BLAZERS" },
  { id: "knitwear", label: "KNITWEAR" },
  { id: "shirt", label: "SHIRTS" },
  { id: "polo_tee", label: "POLOS & TEES" },
  { id: "dress_jumpsuit", label: "ONE-PIECE" },
  { id: "trousers", label: "TROUSERS" },
  { id: "skirt", label: "SKIRTS" },
  { id: "footwear", label: "FOOTWEAR" },
  { id: "accessory", label: "ACCESSORIES" },
];

const STATUSES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "all", label: "ALL STATUS" },
  { id: "owned", label: "OWNED" },
  { id: "incoming", label: "INCOMING" },
  { id: "wishlist", label: "WISHLIST" },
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

/**
 * HD-047 — Pull-Up Closet Filter, Scoped Vision Re-Tag & Batch Actions Sheet (`DialogSurface`).
 */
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
            <div className="space-y-1.5">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.07em] text-[var(--ink-secondary)]">
                CATEGORY
              </div>
              <div className="flex flex-wrap gap-1.5">
                {CATEGORIES.map((c) => (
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
                {STATUSES.map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    aria-pressed={statusFilter === st.id}
                    onClick={() => onStatusFilterChange(st.id)}
                    className={`tab-secondary tap-dense px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
                      statusFilter === st.id ? "is-active" : ""
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            </div>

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

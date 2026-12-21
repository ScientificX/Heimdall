"use client";

import React, { type RefObject } from "react";
import type { Garment, VisionRetagScope } from "@/types";

/**
 * @module components/mobile/closet/MobileClosetGrid
 *
 * OWNS:
 *   2-up `.stock-tyvek` Closet specimen grid with `[data-mobile-closet-style]`
 *   `STYLE ->`, quick laundry `[H]/[✓]`, active filter chips, and Vision AI
 *   re-tag multi-select banner.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileClosetView.tsx`
 *   - Siblings: `MobileGarmentSheet.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Preserves `data-mobile-closet-style` for `scripts/verify/mobile-layout.mjs`.
 *   - Accessories render a passive label instead of `STYLE ->` / laundry triggers.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Card tap toggles selection instead of opening sheet -> `retagSelectMode` prop
 */
export function MobileClosetGrid({
  garmentsTotal,
  filtered,
  visibleItems,
  visibleCount,
  loadMoreRef,
  catFilter,
  statusFilter,
  incomingCount,
  showRawPhotos,
  retagSelectMode,
  setRetagSelectMode,
  selectedGarmentIds,
  setSelectedGarmentIds,
  setRetagScope,
  filteredNonWishlistCount,
  retagBusy,
  retagErr,
  retagMsg,
  onClearCat,
  onClearStatus,
  onMarkIncomingDelivered,
  onRunScopedRetag,
  onToggleSelectGarment,
  onOpenGarment,
  onPinToToday,
  onQuickLaundry,
  onOpenBulkImport,
}: {
  garmentsTotal: number;
  filtered: Garment[];
  visibleItems: Garment[];
  visibleCount: number;
  loadMoreRef: RefObject<HTMLDivElement | null>;
  catFilter: string;
  statusFilter: string;
  incomingCount: number;
  showRawPhotos: boolean;
  retagSelectMode: boolean;
  setRetagSelectMode: (v: boolean) => void;
  selectedGarmentIds: Set<string>;
  setSelectedGarmentIds: (next: Set<string>) => void;
  setRetagScope: (s: VisionRetagScope) => void;
  filteredNonWishlistCount: number;
  retagBusy: boolean;
  retagErr: string | null;
  retagMsg: string | null;
  onClearCat: () => void;
  onClearStatus: () => void;
  onMarkIncomingDelivered: () => Promise<void>;
  onRunScopedRetag: (runNow: boolean) => Promise<void>;
  onToggleSelectGarment: (id: string) => void;
  onOpenGarment: (id: string) => void;
  onPinToToday: (id: string) => void;
  onQuickLaundry: (id: string, nextState: "clean_ready" | "in_hamper") => Promise<void>;
  onOpenBulkImport: () => void;
}) {
  const activeFilterCount = (catFilter !== "all" ? 1 : 0) + (statusFilter !== "all" ? 1 : 0);

  return (
    <>
      {/* === [1] Optional Multi-Select Re-Tag Banner === */}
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
                void onRunScopedRetag(false);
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
                void onRunScopedRetag(true);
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

      {/* === [2] Active Filter Chips & Incoming Delivered Shortcut === */}
      {(activeFilterCount > 0 || incomingCount > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {catFilter !== "all" && (
            <button
              type="button"
              onClick={onClearCat}
              className="tap-dense px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-bold uppercase"
            >
              CAT: {catFilter.replace(/_/g, " ")} [X]
            </button>
          )}
          {statusFilter !== "all" && (
            <button
              type="button"
              onClick={onClearStatus}
              className="tap-dense px-2 py-0.5 border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[0.6875rem] font-bold uppercase"
            >
              STATUS: {statusFilter} [X]
            </button>
          )}
          {incomingCount > 0 && (
            <button
              type="button"
              onClick={() => void onMarkIncomingDelivered()}
              className="action-cell action-cell--cyan tap-dense px-2 py-0.5 text-[0.6875rem]"
            >
              DELIVERED ({incomingCount}) -&gt;
            </button>
          )}
        </div>
      )}

      {/* === [3] 2-Up Specimen Grid or Empty State === */}
      {garmentsTotal === 0 ? (
        <div className="chamber-halftone p-5 text-center space-y-3">
          <div className="text-xs font-bold uppercase">
            EMPTY CLOSET // IMPORT PHOTOS OR A ZIP BATCH
          </div>
          <button
            type="button"
            onClick={onOpenBulkImport}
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
                      onToggleSelectGarment(g.id);
                      return;
                    }
                    onOpenGarment(g.id);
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
                      onClick={() => onPinToToday(g.id)}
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
                        void onQuickLaundry(g.id, clean ? "in_hamper" : "clean_ready")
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
  );
}

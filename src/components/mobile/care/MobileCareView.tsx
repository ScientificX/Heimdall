"use client";

import React, { useMemo, useState } from "react";
import { MobileCareGarmentRow } from "@/components/mobile/care/MobileCareGarmentRow";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { buildMobileCareLedger } from "@/shared/care-ledger";
import { MOBILE_CARE_CLEAN_UNIT, resolveFoldDisposition } from "@/shared/foldability";
import type { LaundryState } from "@/types";

/**
 * @module components/mobile/care/MobileCareView
 *
 * OWNS:
 *   `<768px` Care (`tab === "laundry"`) ledger displaying active care summary,
 *   Wash Day Reset, non-empty hamper wash loads/queues, and folded Clean Inventory.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `./MobileCareGarmentRow.tsx`, `@/shared/care-ledger`, `FoldRegion`
 *
 * INVARIANTS & TRAPS:
 *   - Drops empty `00` KPI cells and empty hamper loads so mobile stays action-first.
 *   - Clean Inventory uses `MOBILE_CARE_CLEAN_UNIT` (`defaultOpen: false`) via `FoldRegion`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Garment appears in wrong wash load -> `buildMobileCareLedger()` in `@/shared/care-ledger`
 *   - Batch button does not reset UI -> `dispatchBatch()` optimistic reducer
 */

type LaundryBatchAction =
  | "start_wash"
  | "mark_dry_ready"
  | "mark_ironed"
  | "toss_in_hamper"
  | "send_dry_clean"
  | "wash_day_reset";

const CLEAN_FOLD = resolveFoldDisposition("mobile.care", MOBILE_CARE_CLEAN_UNIT);

export function MobileCareView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, postAction } = ctx;
  const studioCutoutDefault = state.config.features.studioCutoutView;

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cleanQuery, setCleanQuery] = useState("");

  const ledger = useMemo(() => buildMobileCareLedger(state.garments), [state.garments]);

  const filteredClean = useMemo(() => {
    const q = cleanQuery.trim().toLowerCase();
    if (!q) return ledger.cleanItems;
    return ledger.cleanItems.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.primaryColor.toLowerCase().includes(q) ||
        g.category.toLowerCase().includes(q)
    );
  }, [ledger.cleanItems, cleanQuery]);

  async function dispatchBatch(key: string, ids: string[], laundryAction: LaundryBatchAction) {
    if (ids.length === 0 || busyKey !== null) return;
    setBusyKey(key);
    try {
      await postAction(
        { action: "laundry_batch", garmentIds: ids, laundryAction },
        "Laundry state updated!",
        (prev) => {
          if (laundryAction !== "wash_day_reset") return prev;
          return {
            ...prev,
            garments: prev.garments.map((g) =>
              ["in_hamper", "hang_drying", "needs_ironing", "airing_rest"].includes(
                g.laundryState
              )
                ? { ...g, laundryState: "clean_ready" as LaundryState, wearsSinceWash: 0 }
                : g
            ),
          };
        }
      );
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-2.5">
      {/* === [1] Active Care Summary & Wash Day Reset === */}
      <section className="border border-[var(--border-strong)] bg-[var(--bg-panel)]">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">SYS.CARE // ACTIVE QUEUES</span>
          <span className="dymo-punch tabular-nums">
            {ledger.pendingIds.length} ACTIVE · {ledger.cleanItems.length} CLEAN
          </span>
        </div>

        {ledger.pendingIds.length === 0 ? (
          <div className="chamber-halftone m-2.5 p-4 text-center text-xs font-semibold uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
            ALL {ledger.activeGarmentsCount} GARMENTS CLEAN &amp; READY // ZERO CARE ACTIONS
          </div>
        ) : (
          <div className="p-2.5 space-y-2.5">
            <div className="flex flex-wrap gap-1.5">
              {ledger.summaryPills.map((pill) => (
                <span
                  key={pill.key}
                  className={`px-2 py-1 border text-[0.6875rem] font-bold uppercase tabular-nums ${
                    pill.tone === "crimson"
                      ? "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]"
                      : pill.tone === "cyan"
                        ? "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]"
                        : "border-[var(--signal-orange)] bg-[var(--signal-orange-tint)] text-[var(--ink-primary)]"
                  }`}
                >
                  ● {pill.count} {pill.label}
                </span>
              ))}
            </div>

            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() =>
                void dispatchBatch("wash_day_reset", ledger.pendingIds, "wash_day_reset")
              }
              className="w-full tap action-cell action-cell--volt justify-center font-bold"
            >
              {busyKey === "wash_day_reset" ? (
                <HeimdallActionBusy label="RESETTING" tone="volt" />
              ) : (
                `WASH DAY RESET (ALL ${ledger.pendingIds.length} GARMENTS) ->`
              )}
            </button>

            {ledger.hamperLoads.length > 1 && (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() =>
                  void dispatchBatch(
                    "hamper_all",
                    ledger.hamperLoads.flatMap((l) => l.items.map((g) => g.id)),
                    "start_wash"
                  )
                }
                className="w-full tap-dense action-cell justify-center font-bold text-[0.6875rem]"
              >
                {busyKey === "hamper_all" ? (
                  <HeimdallActionBusy label="STARTING" tone="volt" />
                ) : (
                  `START ALL HAMPER LOADS (${ledger.hamperLoads.reduce(
                    (sum, l) => sum + l.items.length,
                    0
                  )}) ->`
                )}
              </button>
            )}
          </div>
        )}
      </section>

      {/* === [2] Non-Empty Hamper Wash Loads === */}
      {ledger.hamperLoads.map((load) => (
        <section
          key={load.key}
          className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
        >
          <div className="chrome-cap-strip">
            <span className="dymo-punch truncate">{load.label}</span>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() =>
                void dispatchBatch(
                  `load_${load.key}`,
                  load.items.map((g) => g.id),
                  "start_wash"
                )
              }
              className="vinyl-sticker tap-dense text-[0.625rem]"
            >
              START ({load.items.length}) -&gt;
            </button>
          </div>

          <div className="stock-tyvek px-2.5 py-1">
            {load.items.map((g) => (
              <MobileCareGarmentRow
                key={g.id}
                garment={g}
                studioCutoutDefault={studioCutoutDefault}
                busy={busyKey !== null}
                primaryLabel="WASH ->"
                onPrimary={() => void dispatchBatch(`wash_${g.id}`, [g.id], "start_wash")}
                secondaryLabel="DRY CLN"
                onSecondary={() => void dispatchBatch(`dc_${g.id}`, [g.id], "send_dry_clean")}
              />
            ))}
          </div>
        </section>
      ))}

      {/* === [3] Non-Empty Drying, Press, Dry-Clean & Airing Queues === */}
      {ledger.otherSections.map((sec) => (
        <section
          key={sec.state}
          className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
        >
          <div className="chrome-cap-strip">
            <span className="dymo-punch truncate">
              [{sec.code}] {sec.title} ({sec.items.length})
            </span>
            {sec.items.length > 1 && (
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() =>
                  void dispatchBatch(
                    `sec_${sec.state}`,
                    sec.items.map((g) => g.id),
                    sec.batchAction
                  )
                }
                className="dymo-punch tap-dense border border-[#090A0D]"
              >
                {sec.batchLabel}
              </button>
            )}
          </div>

          <div className="stock-tyvek px-2.5 py-1">
            {sec.items.map((g) => (
              <MobileCareGarmentRow
                key={g.id}
                garment={g}
                studioCutoutDefault={studioCutoutDefault}
                busy={busyKey !== null}
                primaryLabel={sec.itemLabel}
                onPrimary={() => void dispatchBatch(`item_${g.id}`, [g.id], sec.batchAction)}
                {...(sec.state === "airing_rest"
                  ? {
                      secondaryLabel: "HAMPER",
                      onSecondary: () =>
                        void dispatchBatch(`airh_${g.id}`, [g.id], "toss_in_hamper"),
                    }
                  : {})}
              />
            ))}
          </div>
        </section>
      ))}

      {/* === [4] Folded Clean Ready Inventory === */}
      {CLEAN_FOLD.presence === "present" && (
        <FoldRegion
          unitId={MOBILE_CARE_CLEAN_UNIT}
          label="Clean ready garment inventory"
          defaultOpen={CLEAN_FOLD.defaultOpen}
          className="border border-[var(--border-strong)] bg-[var(--bg-panel)]"
          title={
            <span className="tabular-nums">
              CLEAN INVENTORY // {ledger.cleanItems.length} PCS
            </span>
          }
          bodyClassName="border-t border-[var(--border-grid)]"
        >
          <div className="p-2.5 bg-[var(--bg-recessed)] border-b border-[var(--border-grid)]">
            <input
              type="search"
              value={cleanQuery}
              onChange={(e) => setCleanQuery(e.target.value)}
              placeholder={`Filter ${ledger.cleanItems.length} clean pieces...`}
              aria-label="Filter clean garments"
              className="telemetry-input w-full px-2.5 py-1.5"
            />
          </div>

          <div className="stock-tyvek px-2.5 py-1 max-h-[380px] overflow-y-auto">
            {filteredClean.slice(0, 50).map((g) => (
              <MobileCareGarmentRow
                key={g.id}
                garment={g}
                studioCutoutDefault={studioCutoutDefault}
                busy={busyKey !== null}
                primaryLabel="HAMPER"
                onPrimary={() => void dispatchBatch(`hamper_${g.id}`, [g.id], "toss_in_hamper")}
                secondaryLabel="DRY CLN"
                onSecondary={() => void dispatchBatch(`dc_${g.id}`, [g.id], "send_dry_clean")}
              />
            ))}
          </div>
        </FoldRegion>
      )}
    </div>
  );
}

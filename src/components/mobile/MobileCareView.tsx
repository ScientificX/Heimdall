"use client";

import React, { useMemo, useState } from "react";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import { MOBILE_CARE_CLEAN_UNIT, resolveFoldDisposition } from "@/shared/foldability";
import { buildMobileCareLedger } from "@/shared/mobile-stage";
import type { Garment, LaundryState } from "@/types";

type LaundryBatchAction =
  | "start_wash"
  | "mark_dry_ready"
  | "mark_ironed"
  | "toss_in_hamper"
  | "send_dry_clean"
  | "wash_day_reset";

const CLEAN_FOLD = resolveFoldDisposition("mobile.care", MOBILE_CARE_CLEAN_UNIT);

/**
 * HD-047 — Mobile `CARE` View (`<768px`, `tab === "laundry"`).
 *
 * Drops the 6-cell `00` KPI grid and empty wash-load chambers, surfacing only
 * active care queues + `WASH DAY RESET`, while folding Clean Inventory.
 */
export function MobileCareView({ ctx }: { ctx: WorkspacePanelContext }) {
  const { openLightbox } = useImageLightbox();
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

  function renderGarmentRow(params: {
    garment: Garment;
    primaryLabel: string;
    onPrimary: () => void;
    secondaryLabel?: string;
    onSecondary?: () => void;
  }) {
    const { garment: g, primaryLabel, onPrimary, secondaryLabel, onSecondary } = params;
    const src = studioCutoutDefault ? g.cutoutImage : g.cardImage;
    return (
      <div key={g.id} className="garment-row">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() =>
              openLightbox({
                src,
                alt: g.name,
                title: g.name,
                subtitle: `${g.fabric.toUpperCase()} · ${g.laundryState.replace(/_/g, " ").toUpperCase()}`,
                badge: "SYS.CARE // SPECIMEN",
                surface: studioCutoutDefault ? "light" : "dark",
              })
            }
            className="cutout-thumb"
          >
            <img
              src={src}
              alt={g.name}
              loading="lazy"
              decoding="async"
              className={studioCutoutDefault ? "cutout-multiply" : ""}
            />
          </button>

          <div className="min-w-0">
            <div className="text-xs font-bold text-[#090A0D] truncate">{g.name}</div>
            <div className="text-[0.6875rem] text-[#4A505C] uppercase truncate">
              {g.fabric.replace(/_/g, " ")} ·{" "}
              {g.maxWearsOverride
                ? `${g.wearsSinceWash}/${g.maxWearsOverride} WEARS`
                : `${g.wearsSinceWash}W SINCE WASH`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={onSecondary}
              className="action-cell tap-dense px-2 py-1 text-[0.6875rem]"
            >
              {secondaryLabel}
            </button>
          )}
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={onPrimary}
            className="action-cell action-cell--volt tap-dense px-2.5 py-1 text-[0.6875rem]"
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {/* Compact Active Care Controller */}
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

      {/* Non-Empty Hamper Wash Loads Only */}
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
            {load.items.map((g) =>
              renderGarmentRow({
                garment: g,
                primaryLabel: "WASH ->",
                onPrimary: () => void dispatchBatch(`wash_${g.id}`, [g.id], "start_wash"),
                secondaryLabel: "DRY CLN",
                onSecondary: () => void dispatchBatch(`dc_${g.id}`, [g.id], "send_dry_clean"),
              })
            )}
          </div>
        </section>
      ))}

      {/* Non-Empty Drying / Ironing / Dry-Clean / Airing Queues */}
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
            {sec.items.map((g) =>
              renderGarmentRow({
                garment: g,
                primaryLabel: sec.itemLabel,
                onPrimary: () => void dispatchBatch(`item_${g.id}`, [g.id], sec.batchAction),
                ...(sec.state === "airing_rest"
                  ? {
                      secondaryLabel: "HAMPER",
                      onSecondary: () =>
                        void dispatchBatch(`airh_${g.id}`, [g.id], "toss_in_hamper"),
                    }
                  : {}),
              })
            )}
          </div>
        </section>
      ))}

      {/* Folded Clean Inventory */}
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
            {filteredClean.slice(0, 50).map((g) =>
              renderGarmentRow({
                garment: g,
                primaryLabel: "HAMPER",
                onPrimary: () => void dispatchBatch(`hamper_${g.id}`, [g.id], "toss_in_hamper"),
                secondaryLabel: "DRY CLN",
                onSecondary: () => void dispatchBatch(`dc_${g.id}`, [g.id], "send_dry_clean"),
              })
            )}
          </div>
        </FoldRegion>
      )}
    </div>
  );
}

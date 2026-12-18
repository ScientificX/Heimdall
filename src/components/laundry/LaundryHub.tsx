"use client";

import { useMemo, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import type { Garment, LaundryState } from "@/types";

interface LaundryHubProps {
  garments: Garment[];
  onBatchAction: (
    ids: string[],
    action:
      | "start_wash"
      | "mark_dry_ready"
      | "mark_ironed"
      | "toss_in_hamper"
      | "send_dry_clean"
      | "wash_day_reset"
  ) => Promise<void>;
}

const WHITES_COLOR_SET = new Set(["white", "cream_stone"]);

function isWhiteLoad(g: Garment): boolean {
  const c = `${g.primaryColor} ${g.colorFamily}`.toLowerCase();
  return WHITES_COLOR_SET.has(g.colorFamily) || c.includes("white") || c.includes("cream") || c.includes("ecru");
}

function isWoolLoad(g: Garment): boolean {
  if (isWhiteLoad(g)) return false;
  const f = `${g.fabric} ${g.subcategory} ${g.careTrack}`.toLowerCase();
  return (
    f.includes("wool") ||
    f.includes("merino") ||
    f.includes("cashmere") ||
    f.includes("flannel") ||
    f.includes("tweed")
  );
}

const STATE_META: {
  key: LaundryState;
  code: string;
  label: string;
  accent: string;
}[] = [
  { key: "clean_ready", code: "01", label: "CLEAN READY", accent: "text-[var(--signal-primary-ink)]" },
  { key: "airing_rest", code: "02", label: "AIRING / REST", accent: "text-[var(--signal-cyan)]" },
  { key: "in_hamper", code: "03", label: "IN HAMPER", accent: "text-[var(--signal-orange)]" },
  { key: "hang_drying", code: "04", label: "HANG DRYING", accent: "text-[var(--signal-cyan)]" },
  { key: "needs_ironing", code: "05", label: "NEEDS IRON", accent: "text-[var(--signal-orange)]" },
  { key: "dry_clean_queue", code: "06", label: "DRY CLEAN", accent: "text-[var(--signal-crimson)]" },
];

export function LaundryHub({ garments, onBatchAction }: LaundryHubProps) {
  const { openLightbox } = useImageLightbox();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showCleanInventory, setShowCleanInventory] = useState(false);

  const active = useMemo(
    () => garments.filter((g) => g.status !== "wishlist"),
    [garments]
  );

  const buckets = useMemo(() => {
    const map: Record<LaundryState, Garment[]> = {
      clean_ready: [],
      airing_rest: [],
      in_hamper: [],
      hang_drying: [],
      needs_ironing: [],
      dry_clean_queue: [],
    };
    for (const g of active) {
      map[g.laundryState]?.push(g);
    }
    return map;
  }, [active]);

  const hamperLoads = useMemo(() => {
    const whites: Garment[] = [];
    const wool: Garment[] = [];
    const colours: Garment[] = [];
    for (const g of buckets.in_hamper) {
      if (isWhiteLoad(g)) whites.push(g);
      else if (isWoolLoad(g)) wool.push(g);
      else colours.push(g);
    }
    return { whites, wool, colours };
  }, [buckets.in_hamper]);

  const pendingActionIds = useMemo(() => {
    const set = new Set<string>();
    for (const g of [
      ...buckets.airing_rest,
      ...buckets.in_hamper,
      ...buckets.hang_drying,
      ...buckets.needs_ironing,
      ...buckets.dry_clean_queue,
    ]) {
      set.add(g.id);
    }
    return Array.from(set);
  }, [buckets]);

  async function runBatch(
    key: string,
    ids: string[],
    action:
      | "start_wash"
      | "mark_dry_ready"
      | "mark_ironed"
      | "toss_in_hamper"
      | "send_dry_clean"
      | "wash_day_reset"
  ) {
    if (ids.length === 0 || busyKey) return;
    setBusyKey(key);
    try {
      await onBatchAction(ids, action);
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* Header Telemetry & Wash Day Reset */}
      <section className="swiss-grid">
        <div className="grid grid-cols-1 md:grid-cols-[1.875rem_minmax(0,1fr)] gap-[1px] bg-[var(--border-grid)]">
          <aside className="ticket-spine hidden md:flex">
            <span>HEIMDALL // 03</span>
            <span>CARE</span>
          </aside>

          <div className="bg-[var(--bg-panel)] min-w-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">SYS.CARE // LAUNDRY TELEMETRY MATRIX</span>
              <span className="dymo-punch tabular-nums">[{active.length} TRACKED PCS]</span>
            </div>
            <div className="swiss-cell reg-mark overflow-hidden p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <span className="poster-numeral" aria-hidden="true">03</span>

              <div className="relative z-[1] min-w-0">
                <div className="text-[0.6875rem] uppercase tracking-[0.12em] text-[var(--ink-secondary)] mb-1">
                  CARE CYCLE CONTROLLER // WEAR BUDGETS &amp; BATCH QUEUES
                </div>
                <h2 className="font-editorial font-normal text-[clamp(1.75rem,3vw,2.5rem)] text-[var(--ink-primary)] leading-[1.02]">
                  Garment Care &amp; Laundry State
                </h2>
                <p className="text-xs text-[var(--ink-secondary)] mt-2 max-w-2xl">
                  {pendingActionIds.length === 0
                    ? "ALL ROTATION GARMENTS NOMINAL // ZERO PENDING WASH, DRY, OR PRESS CYCLES."
                    : `${pendingActionIds.length} GARMENT(S) IN ACTIVE CARE CYCLE // ${buckets.in_hamper.length} HAMPER · ${buckets.hang_drying.length} DRYING · ${buckets.needs_ironing.length} PRESS · ${buckets.dry_clean_queue.length} DRY CLEAN`}
                </p>
              </div>
              <div className="relative z-[1] flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={pendingActionIds.length === 0 || busyKey !== null}
                  onClick={() =>
                    runBatch(
                      "wash_day_reset",
                      pendingActionIds,
                      "wash_day_reset"
                    )
                  }
                  className="action-cell action-cell--volt chrome-frame disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <span>
                    {busyKey === "wash_day_reset" ? (
                      <HeimdallActionBusy label="RESETTING" tone="volt" />
                    ) : (
                      `WASH DAY RESET (${pendingActionIds.length}) ->`
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  aria-selected={showCleanInventory}
                  onClick={() => setShowCleanInventory((v) => !v)}
                  className="tab-secondary px-3 py-2 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase tracking-[0.08em]"
                >
                  <span>
                    {showCleanInventory
                      ? `HIDE CLEAN (${buckets.clean_ready.length})`
                      : `VIEW CLEAN (${buckets.clean_ready.length})`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* 6-Cell KPI Matrix */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-[1px] bg-[var(--border-grid)]">
          {STATE_META.map((m) => {
            const count = buckets[m.key].length;
            return (
              <div key={m.key} className="swiss-cell swiss-cell--recessed reg-mark p-3">
                <div className="text-[0.625rem] tracking-[0.1em] text-[var(--ink-muted)] uppercase">
                  [{m.code}] {m.label}
                </div>
                <div
                  className={`font-display text-3xl font-bold mt-1 tabular-nums ${
                    count > 0 ? m.accent : "text-[var(--ink-muted)]"
                  }`}
                >
                  {String(count).padStart(2, "0")}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Hamper Batch Loads */}
      <section className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">
              <span className="w-1.5 h-1.5 bg-[var(--signal-orange)] inline-block shrink-0" />
              [03] HAMPER WASH LOADS // COLOUR &amp; FIBRE SEPARATION
            </span>
            <span className="dymo-punch tabular-nums">[{buckets.in_hamper.length} IN HAMPER]</span>
          </div>

          {buckets.in_hamper.length === 0 ? (
            <div className="chamber-halftone m-4 p-5 text-center text-xs uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
              HAMPER EMPTY // ZERO WASH LOADS QUEUED
            </div>
          ) : (
            <div className="p-3 sm:p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--border-grid)]">
                <span className="text-[0.6875rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                  BATCH DISPATCH // START WASH MOVES SELECTED LOAD TO HANG DRYING OR CLEAN READY PER CARE TRACK
                </span>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    runBatch(
                      "hamper_all",
                      buckets.in_hamper.map((g) => g.id),
                      "start_wash"
                    )
                  }
                  className="action-cell action-cell--volt chrome-frame py-1.5 px-3 text-[0.6875rem]"
                >
                  <span>
                    {busyKey === "hamper_all" ? (
                      <HeimdallActionBusy label="STARTING" tone="volt" />
                    ) : (
                      `START ALL (${buckets.in_hamper.length}) ->`
                    )}
                  </span>
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                {[
                  {
                    key: "whites",
                    label: "LOAD A // WHITES & ECRU (40°C)",
                    items: hamperLoads.whites,
                  },
                  {
                    key: "wool",
                    label: "LOAD B // WOOL, MERINO & FLANNEL (DELICATE)",
                    items: hamperLoads.wool,
                  },
                  {
                    key: "colours",
                    label: "LOAD C // COLOURS & DENIM (30°C)",
                    items: hamperLoads.colours,
                  },
                ].map((load) => (
                  <div key={load.key} className="bg-[var(--bg-panel)] p-3 flex flex-col justify-between gap-3">
                    <div>
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-grid)] pb-2 mb-2.5">
                        <span className="text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[var(--ink-primary)]">
                          {load.label}
                        </span>
                        <span className="text-[0.6875rem] font-semibold tabular-nums text-[var(--signal-orange)]">
                          [{load.items.length}]
                        </span>
                      </div>

                      {load.items.length === 0 ? (
                        <div className="chamber-halftone p-3 text-center text-[0.6875rem] text-[var(--ink-muted)] uppercase">
                          NO ITEMS QUEUED
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {load.items.map((g) => (
                            <GarmentCareRow
                              key={g.id}
                              garment={g}
                              busy={busyKey !== null}
                              primaryLabel="WASH ->"
                              onPrimary={() => runBatch(`wash_${g.id}`, [g.id], "start_wash")}
                              secondaryLabel="DRY CLEAN"
                              onSecondary={() => runBatch(`dc_${g.id}`, [g.id], "send_dry_clean")}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {load.items.length > 0 && (
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() =>
                          runBatch(
                            `load_${load.key}`,
                            load.items.map((g) => g.id),
                            "start_wash"
                          )
                        }
                        className="action-cell w-full justify-between py-2 text-[0.6875rem]"
                      >
                        <span>
                          {busyKey === `load_${load.key}` ? (
                            <HeimdallActionBusy label="WASHING" tone="volt" />
                          ) : (
                            `START ${load.key.toUpperCase()} (${load.items.length})`
                          )}
                        </span>
                        <span>-&gt;</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Active Post-Wash & Airing Pipelines */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Hang Drying */}
        <CareLanePanel
          code="04"
          title="HANG DRYING"
          dotColor="bg-[var(--signal-cyan)]"
          emptyText="ZERO GARMENTS ON DRYING RACK."
          items={buckets.hang_drying}
          batchLabel={`MARK ALL DRY (${buckets.hang_drying.length}) ->`}
          busy={busyKey !== null}
          busyBatch={busyKey === "dry_all"}
          onBatch={() =>
            runBatch(
              "dry_all",
              buckets.hang_drying.map((g) => g.id),
              "mark_dry_ready"
            )
          }
          renderItem={(g) => (
            <GarmentCareRow
              key={g.id}
              garment={g}
              busy={busyKey !== null}
              primaryLabel="DRY / READY ->"
              onPrimary={() => runBatch(`dry_${g.id}`, [g.id], "mark_dry_ready")}
            />
          )}
        />

        {/* Needs Ironing */}
        <CareLanePanel
          code="05"
          title="NEEDS IRON / STEAM"
          dotColor="bg-[var(--signal-orange)]"
          emptyText="PRESS BOARD CLEAR // ZERO CREASE ITEMS."
          items={buckets.needs_ironing}
          batchLabel={`MARK ALL PRESSED (${buckets.needs_ironing.length}) ->`}
          busy={busyKey !== null}
          busyBatch={busyKey === "iron_all"}
          onBatch={() =>
            runBatch(
              "iron_all",
              buckets.needs_ironing.map((g) => g.id),
              "mark_ironed"
            )
          }
          renderItem={(g) => (
            <GarmentCareRow
              key={g.id}
              garment={g}
              busy={busyKey !== null}
              primaryLabel="IRONED ->"
              onPrimary={() => runBatch(`iron_${g.id}`, [g.id], "mark_ironed")}
            />
          )}
        />

        {/* Dry Clean & Airing */}
        <div className="space-y-4">
          <CareLanePanel
            code="06"
            title="DRY CLEAN QUEUE"
            dotColor="bg-[var(--signal-crimson)]"
            emptyText="ZERO ITEMS AT DRY CLEANER."
            items={buckets.dry_clean_queue}
            batchLabel={`RETURN ALL CLEAN (${buckets.dry_clean_queue.length}) ->`}
            busy={busyKey !== null}
            busyBatch={busyKey === "dc_return_all"}
            onBatch={() =>
              runBatch(
                "dc_return_all",
                buckets.dry_clean_queue.map((g) => g.id),
                "mark_dry_ready"
              )
            }
            renderItem={(g) => (
              <GarmentCareRow
                key={g.id}
                garment={g}
                busy={busyKey !== null}
                primaryLabel="RETURN READY ->"
                onPrimary={() => runBatch(`dcr_${g.id}`, [g.id], "mark_dry_ready")}
              />
            )}
          />

          <CareLanePanel
            code="02"
            title="AIRING / 24H REST"
            dotColor="bg-[#8E96A4]"
            emptyText="NO GARMENTS CURRENTLY RESTING."
            items={buckets.airing_rest}
            batchLabel={`RELEASE RESTING (${buckets.airing_rest.length}) ->`}
            busy={busyKey !== null}
            busyBatch={busyKey === "air_release_all"}
            onBatch={() =>
              runBatch(
                "air_release_all",
                buckets.airing_rest.map((g) => g.id),
                "mark_dry_ready"
              )
            }
            renderItem={(g) => (
              <GarmentCareRow
                key={g.id}
                garment={g}
                busy={busyKey !== null}
                primaryLabel="READY ->"
                onPrimary={() => runBatch(`airr_${g.id}`, [g.id], "mark_dry_ready")}
                secondaryLabel="HAMPER"
                onSecondary={() => runBatch(`airh_${g.id}`, [g.id], "toss_in_hamper")}
              />
            )}
          />
        </div>
      </div>

      {/* Expandable Clean Ready Matrix (Tyvek Stock) */}
      {showCleanInventory && (
        <section className="swiss-grid">
          <div className="swiss-cell stock-tyvek p-0">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">[01] CLEAN READY // MANUAL OVERRIDE INVENTORY</span>
              <span className="dymo-punch tabular-nums">[{buckets.clean_ready.length} PCS]</span>
            </div>
            <div className="p-3 sm:p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
              {buckets.clean_ready.map((g) => (
                <div
                  key={g.id}
                  className="bg-[#F3F4F0] border border-[#B5B8B0] p-2.5 flex items-center gap-2.5 min-w-0"
                >
                  <button
                    type="button"
                    onClick={() =>
                      openLightbox({
                        src: g.cutoutImage || g.cardImage,
                        alt: g.name,
                        title: g.name,
                        subtitle: `${g.careTrack} · WEARS ${g.wearsSinceWash}${g.maxWearsOverride != null ? `/${g.maxWearsOverride}` : ""}`,
                        badge: "SYS.CARE // CLEAN SPECIMEN",
                        surface: "light",
                      })
                    }
                    className="w-11 h-11 shrink-0 specimen-well border border-[#C8CBC2] overflow-hidden flex items-center justify-center cursor-zoom-in hover:border-[#090A0D]"
                  >
                    <img
                      src={g.cutoutImage || g.cardImage}
                      alt={g.name}
                      className="w-full h-full object-contain p-0.5 cutout-multiply"
                    />
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-[#090A0D] truncate">
                      {g.name}
                    </div>
                    <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] tabular-nums">
                      WEARS {g.wearsSinceWash}
                      {g.maxWearsOverride != null ? `/${g.maxWearsOverride}` : ""} · {g.careLevel}
                    </div>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => runBatch(`h_${g.id}`, [g.id], "toss_in_hamper")}
                        className="border border-[#090A0D] bg-[#EAE8E1] text-[#090A0D] px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.06em] hover:bg-[var(--signal-volt)]"
                      >
                        TO HAMPER
                      </button>
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => runBatch(`dc2_${g.id}`, [g.id], "send_dry_clean")}
                        className="border border-[#B5B8B0] px-1.5 py-0.5 text-[0.625rem] uppercase tracking-[0.06em] text-[#4A505C] hover:border-[var(--signal-crimson)] hover:text-[var(--signal-crimson)]"
                      >
                        DRY CLEAN
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function CareLanePanel({
  code,
  title,
  dotColor,
  emptyText,
  items,
  batchLabel,
  busy,
  busyBatch,
  onBatch,
  renderItem,
}: {
  code: string;
  title: string;
  dotColor: string;
  emptyText: string;
  items: Garment[];
  batchLabel: string;
  busy: boolean;
  busyBatch: boolean;
  onBatch: () => void;
  renderItem: (g: Garment) => React.ReactNode;
}) {
  return (
    <section className="swiss-grid">
      <div className="swiss-cell swiss-cell--panel p-0 flex flex-col justify-between">
        <div>
          <div className="chrome-cap-strip">
            <span className="dymo-punch">
              <span className={`w-1.5 h-1.5 ${dotColor} inline-block shrink-0`} />
              [{code}] {title}
            </span>
            <span className="dymo-punch tabular-nums">[{items.length}]</span>
          </div>
          <div className="p-3 space-y-2">
            {items.length === 0 ? (
              <div className="chamber-halftone p-3 text-center text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
                {emptyText}
              </div>
            ) : (
              items.map(renderItem)
            )}
          </div>
        </div>
        {items.length > 0 && (
          <div className="p-3 pt-0">
            <button
              type="button"
              disabled={busy}
              onClick={onBatch}
              className="action-cell action-cell--volt chrome-frame w-full justify-between py-2 text-[0.6875rem]"
            >
              <span>{busyBatch ? <HeimdallActionBusy label="UPDATING" tone="volt" /> : batchLabel}</span>
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function GarmentCareRow({
  garment,
  busy,
  primaryLabel,
  onPrimary,
  secondaryLabel,
  onSecondary,
}: {
  garment: Garment;
  busy: boolean;
  primaryLabel: string;
  onPrimary: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  const { openLightbox } = useImageLightbox();
  return (
    <div className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] p-2 flex items-center gap-2.5 min-w-0">
      <button
        type="button"
        onClick={() =>
          openLightbox({
            src: garment.cutoutImage || garment.cardImage,
            alt: garment.name,
            title: garment.name,
            subtitle: `${garment.careTrack} · ${garment.primaryColor}`,
            badge: "SYS.CARE // SPECIMEN",
            surface: "light",
          })
        }
        className="w-10 h-10 shrink-0 specimen-well border border-[var(--border-perf)] overflow-hidden flex items-center justify-center cursor-zoom-in hover:border-[#090A0D]"
      >
        <img
          src={garment.cutoutImage || garment.cardImage}
          alt={garment.name}
          className="w-full h-full object-contain p-0.5 cutout-multiply"
        />
      </button>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-[var(--ink-primary)] truncate">
          {garment.name}
        </div>
        <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] truncate">
          {garment.careTrack} · {garment.primaryColor}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={onPrimary}
            className="action-cell px-2 py-0.5 text-[0.625rem]"
          >
            {primaryLabel}
          </button>
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              disabled={busy}
              onClick={onSecondary}
              className="action-cell action-cell--crimson px-2 py-0.5 text-[0.625rem]"
            >
              {secondaryLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

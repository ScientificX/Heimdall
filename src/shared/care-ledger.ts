import type { Garment, LaundryState } from "../types";

/**
 * @module shared/care-ledger
 *
 * OWNS:
 *   Pure wash-load classification (`whites`, `wool`, `colours`), laundry bucket
 *   partitioning, and active care-queue ledger projections for desktop and mobile.
 *
 * COLLABORATORS:
 *   - Upstream: `Garment`, `LaundryState` from `../types`
 *   - Siblings: re-exported by `./mobile-stage.ts`; consumed by `LaundryHub.tsx`, `MobileCareView.tsx`, `MobileWorkspace.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - Wishlist items are excluded from all laundry counts and hamper loads.
 *   - White/cream/ecru items win over wool classification so delicate cream merino washes with Load A, not Load B.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Garment sorted into wrong hamper load -> `isWhiteWashLoad()` / `isWoolWashLoad()`
 *   - Mobile Care showing wrong pending badge count -> `buildMobileCareLedger()`
 *   - Desktop KPI tile label or tone mismatch -> `LAUNDRY_STATE_META`
 */

const WHITES_COLOR_SET = new Set(["white", "cream_stone"]);

export const LAUNDRY_STATE_META: ReadonlyArray<{
  key: LaundryState;
  code: string;
  label: string;
  accent: string;
}> = [
  { key: "clean_ready", code: "01", label: "CLEAN READY", accent: "text-[var(--signal-primary-ink)]" },
  { key: "airing_rest", code: "02", label: "AIRING / REST", accent: "text-[var(--signal-cyan)]" },
  { key: "in_hamper", code: "03", label: "IN HAMPER", accent: "text-[var(--signal-orange)]" },
  { key: "hang_drying", code: "04", label: "HANG DRYING", accent: "text-[var(--signal-cyan)]" },
  { key: "needs_ironing", code: "05", label: "NEEDS IRON", accent: "text-[var(--signal-orange)]" },
  { key: "dry_clean_queue", code: "06", label: "DRY CLEAN", accent: "text-[var(--signal-crimson)]" },
];

export function isWhiteWashLoad(g: Garment): boolean {
  const c = `${g.primaryColor} ${g.colorFamily}`.toLowerCase();
  return (
    WHITES_COLOR_SET.has(g.colorFamily) ||
    c.includes("white") ||
    c.includes("cream") ||
    c.includes("ecru")
  );
}

export function isWoolWashLoad(g: Garment): boolean {
  if (isWhiteWashLoad(g)) return false;
  const f = `${g.fabric} ${g.subcategory} ${g.careTrack}`.toLowerCase();
  return (
    f.includes("wool") ||
    f.includes("merino") ||
    f.includes("cashmere") ||
    f.includes("flannel") ||
    f.includes("tweed")
  );
}

export interface LaundryBucketsResult {
  active: Garment[];
  buckets: Record<LaundryState, Garment[]>;
  hamperGroups: {
    whites: Garment[];
    wool: Garment[];
    colours: Garment[];
  };
  pendingIds: string[];
}

export function partitionLaundryBuckets(garments: Garment[]): LaundryBucketsResult {
  const active = garments.filter((g) => g.status !== "wishlist");
  const buckets: Record<LaundryState, Garment[]> = {
    clean_ready: [],
    airing_rest: [],
    in_hamper: [],
    hang_drying: [],
    needs_ironing: [],
    dry_clean_queue: [],
  };
  for (const g of active) {
    buckets[g.laundryState]?.push(g);
  }

  const whites: Garment[] = [];
  const wool: Garment[] = [];
  const colours: Garment[] = [];
  for (const g of buckets.in_hamper) {
    if (isWhiteWashLoad(g)) whites.push(g);
    else if (isWoolWashLoad(g)) wool.push(g);
    else colours.push(g);
  }

  const pendingIds = [
    ...buckets.airing_rest,
    ...buckets.in_hamper,
    ...buckets.hang_drying,
    ...buckets.needs_ironing,
    ...buckets.dry_clean_queue,
  ].map((g) => g.id);

  return {
    active,
    buckets,
    hamperGroups: { whites, wool, colours },
    pendingIds,
  };
}

export interface MobileHamperLoad {
  key: "whites" | "wool" | "colours";
  label: string;
  items: Garment[];
}

export interface MobileCareQueueSection {
  state: Exclude<LaundryState, "clean_ready" | "in_hamper">;
  code: string;
  title: string;
  batchLabel: string;
  batchAction: "mark_dry_ready" | "mark_ironed";
  itemLabel: string;
  items: Garment[];
}

export interface MobileCareLedgerModel {
  activeGarmentsCount: number;
  pendingIds: string[];
  cleanItems: Garment[];
  summaryPills: Array<{
    key: LaundryState;
    label: string;
    count: number;
    tone: "orange" | "cyan" | "crimson";
  }>;
  hamperLoads: MobileHamperLoad[];
  otherSections: MobileCareQueueSection[];
}

export function buildMobileCareLedger(garments: Garment[]): MobileCareLedgerModel {
  const { active, buckets, hamperGroups } = partitionLaundryBuckets(garments);

  const hamperLoads: MobileHamperLoad[] = (
    [
      { key: "whites" as const, label: "LOAD A // WHITES & ECRU (40°C)", items: hamperGroups.whites },
      { key: "wool" as const, label: "LOAD B // WOOL & DELICATES", items: hamperGroups.wool },
      { key: "colours" as const, label: "LOAD C // COLOURS & DENIM (30°C)", items: hamperGroups.colours },
    ]
  ).filter((load) => load.items.length > 0);

  const otherCandidates: MobileCareQueueSection[] = [
    {
      state: "hang_drying",
      code: "04",
      title: "HANG DRYING",
      batchLabel: "ALL DRY ->",
      batchAction: "mark_dry_ready",
      itemLabel: "DRY ->",
      items: buckets.hang_drying,
    },
    {
      state: "needs_ironing",
      code: "05",
      title: "NEEDS PRESS / STEAM",
      batchLabel: "ALL PRESSED ->",
      batchAction: "mark_ironed",
      itemLabel: "PRESSED ->",
      items: buckets.needs_ironing,
    },
    {
      state: "dry_clean_queue",
      code: "06",
      title: "AT DRY CLEANER",
      batchLabel: "RETURNED ->",
      batchAction: "mark_dry_ready",
      itemLabel: "READY ->",
      items: buckets.dry_clean_queue,
    },
    {
      state: "airing_rest",
      code: "02",
      title: "WOOL & SHOE AIRING REST",
      batchLabel: "READY NOW ->",
      batchAction: "mark_dry_ready",
      itemLabel: "READY ->",
      items: buckets.airing_rest,
    },
  ];
  const otherSections = otherCandidates.filter((sec) => sec.items.length > 0);

  const summaryDefs: Array<{
    key: Exclude<LaundryState, "clean_ready">;
    label: string;
    tone: "orange" | "cyan" | "crimson";
  }> = [
    { key: "in_hamper", label: "IN HAMPER", tone: "orange" },
    { key: "hang_drying", label: "DRYING", tone: "cyan" },
    { key: "needs_ironing", label: "NEEDS PRESS", tone: "orange" },
    { key: "dry_clean_queue", label: "DRY CLEAN", tone: "crimson" },
    { key: "airing_rest", label: "AIRING", tone: "cyan" },
  ];
  const summaryPills = summaryDefs
    .filter((d) => buckets[d.key].length > 0)
    .map((d) => ({ key: d.key, label: d.label, count: buckets[d.key].length, tone: d.tone }));

  const pendingIds = [
    ...buckets.in_hamper,
    ...buckets.hang_drying,
    ...buckets.needs_ironing,
    ...buckets.dry_clean_queue,
    ...buckets.airing_rest,
  ].map((g) => g.id);

  return {
    activeGarmentsCount: active.length,
    pendingIds,
    cleanItems: buckets.clean_ready,
    summaryPills,
    hamperLoads,
    otherSections,
  };
}

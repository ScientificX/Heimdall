import type { DayMode } from "../types";

/**
 * @module shared/day-modes
 *
 * OWNS:
 *   Canonical catalog of the 5 occasion DayModes and their display strings
 *   across desktop chrome, mobile sheets, planner labels, and boot frames.
 *
 * COLLABORATORS:
 *   - Upstream: `DayMode` from `../types`
 *   - Siblings: consumed by `MobileWorkspace`, `MobileOccasionSheet`, `MobilePlanView`, `WeekAndTripView`, `WorkspaceBootFrame`, `DesktopCommandHeader`, `simulator-presets`
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - Preserves exact legacy copy per surface (`label`, `shortLabel`, `mobileSub`, `desktopSub`, `plannerLabel`) so splitting out of `MobileOccasionSheet` never defeats `next/dynamic` or alters copy.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Wrong occasion label or code badge on mobile/desktop -> `DAY_MODE_CATALOG`
 *   - Unknown mode falling back to Office Smart -> `getDayModeMeta()`
 */

export interface DayModeMeta {
  id: DayMode;
  code: string;
  label: string;
  shortLabel: string;
  mobileSub: string;
  desktopSub: string;
  plannerLabel: string;
  mobilePlanLabel: string;
  simShortLabel: string;
}

export const DAY_MODE_CATALOG: ReadonlyArray<DayModeMeta> = [
  {
    id: "office_smart",
    code: "01",
    label: "Office Smart",
    shortLabel: "Office",
    mobileSub: "Everyday workwear & smart layers",
    desktopSub: "Business-casual office",
    plannerLabel: "SMART OFFICE",
    mobilePlanLabel: "OFFICE SMART",
    simShortLabel: "OFFICE SMART",
  },
  {
    id: "zero_iron_rush",
    code: "02",
    label: "Zero-Iron Rush",
    shortLabel: "No-Iron",
    mobileSub: "Strictly non-iron shirts & knits",
    desktopSub: "Zero-iron / rush morning",
    plannerLabel: "ZERO-IRON RUSH",
    mobilePlanLabel: "ZERO-IRON",
    simShortLabel: "ZERO-IRON",
  },
  {
    id: "sharp_tailoring",
    code: "03",
    label: "Sharp Tailoring",
    shortLabel: "Tailored",
    mobileSub: "Structured blazers & suiting",
    desktopSub: "Blazers, suits & waistcoats",
    plannerLabel: "SHARP TAILORING",
    mobilePlanLabel: "TAILORING",
    simShortLabel: "SHARP TAILORING",
  },
  {
    id: "casual_weekend",
    code: "04",
    label: "Casual Weekend",
    shortLabel: "Weekend",
    mobileSub: "Relaxed outerwear, denim & knits",
    desktopSub: "Relaxed weekend",
    plannerLabel: "CASUAL WEEKEND",
    mobilePlanLabel: "WEEKEND",
    simShortLabel: "WEEKEND",
  },
  {
    id: "evening_drinks",
    code: "05",
    label: "Evening & Drinks",
    shortLabel: "Evening",
    mobileSub: "Rich dark palettes & sharp silhouettes",
    desktopSub: "Dinner, bar & date night",
    plannerLabel: "EVENING DRINKS",
    mobilePlanLabel: "EVENING",
    simShortLabel: "EVENING DRINKS",
  },
];

export const DAY_MODE_MAP: Readonly<Record<DayMode, DayModeMeta>> = DAY_MODE_CATALOG.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<DayMode, DayModeMeta>
);

export function getDayModeMeta(mode: DayMode): DayModeMeta {
  return DAY_MODE_MAP[mode] ?? DAY_MODE_CATALOG[0];
}

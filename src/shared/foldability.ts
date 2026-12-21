/**
 * View-scoped fold policy.
 *
 * Presence ("is this region part of the current view at all?") and disclosure
 * ("if present, does it start open or folded?") are separate decisions. The
 * policy below is an allowlist: an undeclared view/unit pair is absent, not
 * silently folded into view.
 *
 * Keep this module pure and client-safe. The rendering primitive lives in
 * src/components/ui/FoldRegion.tsx; this module only owns the static contract.
 */

export type FoldViewKey =
  | "closet.onboarding"
  | "queues.all"
  | "queues.bake"
  | "mobile.dossier"
  | "mobile.care"
  | "mobile.plan.trip"
  | "render"
  | "other";

export type FoldUnitId =
  | "triptych.baker"
  | "mobile.dossier.metrics"
  | "mobile.care.clean"
  | "mobile.plan.packing";

export const TRIPTYCH_BAKER_UNIT: FoldUnitId = "triptych.baker";
export const MOBILE_DOSSIER_METRICS_UNIT: FoldUnitId = "mobile.dossier.metrics";
export const MOBILE_CARE_CLEAN_UNIT: FoldUnitId = "mobile.care.clean";
export const MOBILE_PLAN_PACKING_UNIT: FoldUnitId = "mobile.plan.packing";

export interface FoldDisposition {
  presence: "absent" | "present";
  defaultOpen: boolean;
}

const ABSENT: FoldDisposition = { presence: "absent", defaultOpen: false };

/**
 * Only placements that genuinely own the triptych baker appear here. Unknown
 * views and units fall through to ABSENT. "render" is intentionally empty: the
 * read-only Just Rendered view must omit authoring controls, not fold them.
 */
const FOLD_DEFAULTS: Readonly<
  Record<FoldViewKey, Readonly<Partial<Record<FoldUnitId, boolean>>>>
> = {
  "closet.onboarding": { [TRIPTYCH_BAKER_UNIT]: true },
  "queues.all": { [TRIPTYCH_BAKER_UNIT]: false },
  "queues.bake": { [TRIPTYCH_BAKER_UNIT]: true },
  "mobile.dossier": { [MOBILE_DOSSIER_METRICS_UNIT]: false },
  "mobile.care": { [MOBILE_CARE_CLEAN_UNIT]: false },
  "mobile.plan.trip": { [MOBILE_PLAN_PACKING_UNIT]: true },
  render: {},
  other: {},
};

export interface FoldRouteInput {
  /** The Just Rendered overlay takes precedence over the origin page. */
  renderedJob?: string | null;
  tab?: string | null;
  queueView?: string | null;
  /** Onboarding is a Closet placement, not a route tab. */
  onboarding?: boolean;
}

export function resolveFoldViewKey(input: FoldRouteInput): FoldViewKey {
  if (input.renderedJob) return "render";
  if (input.onboarding) return "closet.onboarding";
  if (input.tab === "queues") {
    if (input.queueView === "bake") return "queues.bake";
    if (input.queueView === "all") return "queues.all";
  }
  return "other";
}

/**
 * Resolve the placement's disposition. Returns a fresh object so callers
 * cannot mutate the shared policy table.
 */
export function resolveFoldDisposition(viewKey: string, unitId: string): FoldDisposition {
  if (!Object.prototype.hasOwnProperty.call(FOLD_DEFAULTS, viewKey)) return { ...ABSENT };
  const defaults = FOLD_DEFAULTS[viewKey as FoldViewKey];
  const defaultOpen = defaults[unitId as FoldUnitId];
  if (typeof defaultOpen !== "boolean") return { ...ABSENT };
  return { presence: "present", defaultOpen };
}

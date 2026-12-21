/**
 * @module shared/foldability
 *
 * OWNS:
 *   View-scoped foldability allowlist separating region *presence* from
 *   initial *disclosure* (`defaultOpen`) across desktop and `<768px` views.
 *
 * COLLABORATORS:
 *   - Upstream: pure static policy table (no imports)
 *   - Siblings: consumed by `FoldRegion.tsx`, `StarterTriptychPanel.tsx`, `DossierMetricsFold.tsx`, `MobileCareView.tsx`, `MobileTripCapsulePanel.tsx`, `ControlPlaneView.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Pure isomorphic TS — zero React, Next, or Node imports; relative imports only.
 *   - Undeclared `(viewKey, unitId)` pairs return `ABSENT` (never silently folded into view). `"render"` stays empty so Just Rendered omits authoring controls.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Folded drawer missing or stuck open -> `FOLD_DEFAULTS` entry for `(viewKey, unitId)`
 *   - Route mapped to wrong fold context -> `resolveFoldViewKey()`
 */

export type FoldViewKey =
  | "closet.onboarding"
  | "queues.all"
  | "queues.bake"
  | "mobile.dossier"
  | "mobile.care"
  | "mobile.plan.trip"
  | "mobile.config"
  | "render"
  | "other";

export type FoldUnitId =
  | "triptych.baker"
  | "mobile.dossier.metrics"
  | "mobile.care.clean"
  | "mobile.plan.packing"
  | "mobile.config.profile"
  | "mobile.config.features"
  | "mobile.config.gateway"
  | "mobile.config.taste"
  | "mobile.config.archives";

export const TRIPTYCH_BAKER_UNIT: FoldUnitId = "triptych.baker";
export const MOBILE_DOSSIER_METRICS_UNIT: FoldUnitId = "mobile.dossier.metrics";
export const MOBILE_CARE_CLEAN_UNIT: FoldUnitId = "mobile.care.clean";
export const MOBILE_PLAN_PACKING_UNIT: FoldUnitId = "mobile.plan.packing";
export const MOBILE_CONFIG_PROFILE_UNIT: FoldUnitId = "mobile.config.profile";
export const MOBILE_CONFIG_FEATURES_UNIT: FoldUnitId = "mobile.config.features";
export const MOBILE_CONFIG_GATEWAY_UNIT: FoldUnitId = "mobile.config.gateway";
export const MOBILE_CONFIG_TASTE_UNIT: FoldUnitId = "mobile.config.taste";
export const MOBILE_CONFIG_ARCHIVES_UNIT: FoldUnitId = "mobile.config.archives";

export interface FoldDisposition {
  presence: "absent" | "present";
  defaultOpen: boolean;
}

const ABSENT: FoldDisposition = { presence: "absent", defaultOpen: false };

const FOLD_DEFAULTS: Readonly<
  Record<FoldViewKey, Readonly<Partial<Record<FoldUnitId, boolean>>>>
> = {
  "closet.onboarding": { [TRIPTYCH_BAKER_UNIT]: true },
  "queues.all": { [TRIPTYCH_BAKER_UNIT]: false },
  "queues.bake": { [TRIPTYCH_BAKER_UNIT]: true },
  "mobile.dossier": { [MOBILE_DOSSIER_METRICS_UNIT]: false },
  "mobile.care": { [MOBILE_CARE_CLEAN_UNIT]: false },
  "mobile.plan.trip": { [MOBILE_PLAN_PACKING_UNIT]: true },
  "mobile.config": {
    [MOBILE_CONFIG_PROFILE_UNIT]: true,
    [MOBILE_CONFIG_FEATURES_UNIT]: false,
    [MOBILE_CONFIG_GATEWAY_UNIT]: false,
    [MOBILE_CONFIG_TASTE_UNIT]: false,
    [MOBILE_CONFIG_ARCHIVES_UNIT]: false,
  },
  render: {},
  other: {},
};

export interface FoldRouteInput {
  renderedJob?: string | null;
  tab?: string | null;
  queueView?: string | null;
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

export function resolveFoldDisposition(viewKey: string, unitId: string): FoldDisposition {
  if (!Object.prototype.hasOwnProperty.call(FOLD_DEFAULTS, viewKey)) return { ...ABSENT };
  const defaults = FOLD_DEFAULTS[viewKey as FoldViewKey];
  const defaultOpen = defaults[unitId as FoldUnitId];
  if (typeof defaultOpen !== "boolean") return { ...ABSENT };
  return { presence: "present", defaultOpen };
}

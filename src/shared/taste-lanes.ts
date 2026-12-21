/**
 * @module shared/taste-lanes
 * OWNS: Canonical mapping between `DayMode`, decoupled calibration lanes (`zero_iron_rush -> office_smart`), and lane metadata.
 * COLLABORATORS: `../types`, consumed by styling engine, taste calibrator, and Settings/Today strips
 * INVARIANTS & TRAPS: Pure isomorphic TS; never couple `high_low_audit` weights into style lanes.
 * DEBUG TRIAGE: Wrong calibration lane highlighted -> `resolveStyleLane()`.
 */

import type {
  CalibrationLaneId,
  DayMode,
  FormalityBucketId,
  LaneTasteWeights,
  StyleLaneId,
  TasteProfileConfig,
} from "../types";

export const STYLE_LANE_IDS: StyleLaneId[] = [
  "office_smart",
  "sharp_tailoring",
  "evening_drinks",
  "casual_weekend",
];

export const CALIBRATION_LANE_ORDER: CalibrationLaneId[] = [
  "office_smart",
  "sharp_tailoring",
  "evening_drinks",
  "casual_weekend",
  "high_low_audit",
];

export const DEFAULT_LANE_WEIGHTS: LaneTasteWeights = {
  calibrated: false,
  calibratedAt: null,
  roundsCompleted: 0,
  formalityBias: 0,
  colorBoldness: 0,
  contrastPreference: 0,
  patternAppetite: 0,
};

export const CALIBRATION_LANE_META: Record<
  CalibrationLaneId,
  {
    label: string;
    shortLabel: string;
    description: string;
    prompt: string;
    isBoundaryAudit?: boolean;
  }
> = {
  office_smart: {
    label: "Office Smart",
    shortLabel: "Office Smart",
    description: "Smart-casual tailoring & elevated office looks (also powers Zero-Iron Rush).",
    prompt: "Comparing Office Smart looks — tap the one you'd rather wear",
  },
  sharp_tailoring: {
    label: "Sharp Tailoring",
    shortLabel: "Tailoring",
    description: "Structured blazers & overcoats with tailored trousers and leather boots.",
    prompt: "Comparing Sharp Tailoring looks — tap the one you'd rather wear",
  },
  evening_drinks: {
    label: "Evening & Drinks",
    shortLabel: "Evening",
    description: "Richer evening anchors, dark palettes & night-out silhouettes.",
    prompt: "Comparing Evening & Drinks looks — tap the one you'd rather wear",
  },
  casual_weekend: {
    label: "Casual Weekend",
    shortLabel: "Casual",
    description: "Relaxed tees, casual layers, denim & sneakers for easy days off.",
    prompt: "Comparing Casual Weekend looks — tap the one you'd rather wear",
  },
  high_low_audit: {
    label: "High-Low Audit",
    shortLabel: "High-Low",
    description: "Tests formality clashes vs. cohesive pairings to tune global Cohesion & Archives.",
    prompt: "Testing Formality Clashes — pick the cleaner blend or Archive combos you'd never wear",
    isBoundaryAudit: true,
  },
};

export function resolveStyleLane(mode: DayMode): StyleLaneId {
  return mode === "zero_iron_rush" ? "office_smart" : mode;
}

export function bucketToCalibrationLane(bucket: FormalityBucketId): CalibrationLaneId {
  if (bucket === "sharp_tailoring") return "sharp_tailoring";
  if (bucket === "smart_casual_tailoring" || bucket === "elevated_smart_casual") {
    return "office_smart";
  }
  if (bucket === "relaxed_street") return "casual_weekend";
  return "high_low_audit";
}

export function isLaneCalibrated(
  tp: TasteProfileConfig | undefined,
  lane: CalibrationLaneId
): boolean {
  if (!tp) return false;
  if (lane === "high_low_audit") {
    return Boolean(tp.cohesionCalibrated || (tp.calibrated && tp.formalityCohesion !== 0));
  }
  return Boolean(tp.lanes?.[lane]?.calibrated);
}

export function isAnyTasteCalibrated(tp: TasteProfileConfig | undefined): boolean {
  if (!tp) return false;
  if (tp.calibrated || tp.cohesionCalibrated) return true;
  return STYLE_LANE_IDS.some((id) => Boolean(tp.lanes?.[id]?.calibrated));
}

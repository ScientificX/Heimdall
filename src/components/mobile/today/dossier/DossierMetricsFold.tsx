"use client";

import React from "react";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { MOBILE_DOSSIER_METRICS_UNIT, resolveFoldDisposition } from "@/shared/foldability";
import type { ScoredOutfit } from "@/types";

/**
 * @module components/mobile/today/dossier/DossierMetricsFold
 *
 * OWNS:
 *   Folded 6-axis OKLCH scoring breakdown meters, rationale lines, and caution
 *   badges inside `MobileOutfitDossierSheet` (`MOBILE_DOSSIER_METRICS_UNIT`).
 *
 * COLLABORATORS:
 *   - Upstream: `DossierStudioAndMetrics.tsx`
 *   - Siblings: `FoldRegion`, `@/shared/foldability`
 *
 * INVARIANTS & TRAPS:
 *   - Retains `oklchDeltaL` in the fold title for parity checks.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Metrics drawer starts expanded instead of folded -> `MOBILE_DOSSIER_METRICS_UNIT` in `src/shared/foldability.ts`
 */

const METRICS_DISPOSITION = resolveFoldDisposition(
  "mobile.dossier",
  MOBILE_DOSSIER_METRICS_UNIT
);

export function DossierMetricsFold({ outfit }: { outfit: ScoredOutfit }) {
  if (METRICS_DISPOSITION.presence !== "present") return null;

  const metrics = [
    { label: "Color", val: outfit.breakdown.colorHarmony, max: 30 },
    { label: "Pattern", val: outfit.breakdown.patternBalance, max: 15 },
    { label: "Thermal", val: outfit.breakdown.weatherAndThermal, max: 20 },
    { label: "Peel 21°", val: outfit.breakdown.officePeelability, max: 15 },
    { label: "Collar", val: outfit.breakdown.silhouetteAndCollar, max: 10 },
    { label: "Taste", val: outfit.breakdown.rotationAndTaste, max: 10 },
  ];

  return (
    <FoldRegion
      unitId={MOBILE_DOSSIER_METRICS_UNIT}
      label="Outfit telemetry score breakdown"
      defaultOpen={METRICS_DISPOSITION.defaultOpen}
      className="border border-[var(--border-strong)]"
      title={
        <span className="tabular-nums">
          METRICS // {outfit.totalScore}/99 · PEEL {outfit.peeledScore} · ΔL{" "}
          {outfit.breakdown.oklchDeltaL.toFixed(2)}
        </span>
      }
      meta={
        outfit.cautions.length > 0 ? (
          <span className="px-1.5 py-0.5 text-[0.625rem] bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D] font-bold">
            [! {outfit.cautions.length}]
          </span>
        ) : undefined
      }
      bodyClassName="p-2.5 bg-[var(--bg-recessed)] space-y-2.5 border-t border-[var(--border-grid)]"
    >
      <div className="grid grid-cols-2 gap-2">
        {metrics.map((m) => (
          <div key={m.label} className="space-y-1">
            <div className="flex items-center justify-between gap-1 text-[0.6875rem] text-[var(--ink-secondary)] uppercase">
              <span className="truncate">{m.label}</span>
              <span className="font-semibold text-[var(--ink-primary)] shrink-0 tabular-nums">
                {m.val}/{m.max}
              </span>
            </div>
            <div className="h-1.5 bg-[var(--bg-panel)] border border-[var(--border-grid)] overflow-hidden">
              <div
                className="h-full bg-[var(--ink-primary)]"
                style={{ width: `${Math.min(100, Math.round((m.val / m.max) * 100))}%` }}
              />
            </div>
          </div>
        ))}
      </div>

      {(outfit.whyItWorks.length > 1 || outfit.cautions.length > 0) && (
        <div className="pt-2 border-t border-[var(--border-grid)] space-y-1 text-[0.6875rem]">
          {outfit.whyItWorks.slice(1).map((reason, idx) => (
            <p key={idx} className="text-[var(--ink-secondary)]">
              // {reason}
            </p>
          ))}
          {outfit.cautions.map((c, idx) => (
            <div key={idx} className="flex items-start gap-1.5 text-[var(--signal-orange)]">
              <span className="font-bold shrink-0">[!]</span>
              <span>{c}</span>
            </div>
          ))}
        </div>
      )}
    </FoldRegion>
  );
}

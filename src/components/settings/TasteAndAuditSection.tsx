"use client";

import React, { useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  isLaneCalibrated,
  STYLE_LANE_IDS,
} from "@/shared/taste-lanes";
import type {
  AppConfig,
  ArchivedCombination,
  CalibrationLaneId,
  CalibrationOverviewPayload,
  FormalityCombinationAudit,
  StyleLaneId,
  TasteProfileConfig,
} from "@/types";

/**
 * @module components/settings/TasteAndAuditSection
 *
 * OWNS:
 *   Per-lane taste weight sliders (`office_smart`, `sharp_tailoring`,
 *   `evening_drinks`, `casual_weekend`, plus `high_low_audit`), archive signal
 *   toggle, lane/all reset confirmation, and formality combination audit table.
 *
 * COLLABORATORS:
 *   - Upstream: `ControlPlaneView.tsx`
 *   - Siblings: `@/shared/taste-lanes`
 *
 * INVARIANTS & TRAPS:
 *   - `embedded={true}` drops the outer chrome cap strip when wrapped inside a mobile `FoldRegion`.
 *   - Keeps calibration lanes decoupled; edits patch only the selected lane inside `config.tasteProfile.lanes`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Reset button wipes wrong lane -> `confirmResetTarget` (`"lane"` vs `"all"`)
 *   - Archive priors missing -> `config.tasteProfile.includeArchiveSignals` toggle
 */
export function TasteAndAuditSection({
  config,
  archivedCombinations,
  formalityAudit,
  calibrationOverview,
  onOpenCalibrator,
  onResetTasteCalibration,
  onOpenQueuesHub,
  onUpdateConfig,
  embedded = false,
}: {
  config: AppConfig;
  archivedCombinations: ArchivedCombination[];
  formalityAudit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
  onOpenCalibrator?: (lane?: CalibrationLaneId) => void;
  onResetTasteCalibration?: (lane?: CalibrationLaneId) => Promise<void>;
  onOpenQueuesHub?: (view: "all" | "archived" | "bake" | "calibration") => void;
  onUpdateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  embedded?: boolean;
}) {
  const [selectedLane, setSelectedLane] = useState<CalibrationLaneId>("office_smart");
  const [confirmResetTarget, setConfirmResetTarget] = useState<"lane" | "all" | null>(null);
  const [resettingCal, setResettingCal] = useState(false);

  const calibratedLanesCount = STYLE_LANE_IDS.filter((id) =>
    Boolean(config.tasteProfile.lanes?.[id]?.calibrated)
  ).length;
  const activeMeta = CALIBRATION_LANE_META[selectedLane];
  const isAuditTab = selectedLane === "high_low_audit";
  const currentStyleLane = isAuditTab ? null : (selectedLane as StyleLaneId);
  const currentLaneWeights = currentStyleLane
    ? config.tasteProfile.lanes?.[currentStyleLane] || DEFAULT_LANE_WEIGHTS
    : null;
  const selectedCalibrated = isLaneCalibrated(config.tasteProfile, selectedLane);

  const body = (
    <div className="p-4 sm:p-5 space-y-4">
      {/* === [1] Calibrator Header & Reset Actions === */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-editorial font-normal text-2xl text-[var(--ink-primary)] leading-none">
            Taste Calibrator &amp; Formality Matrix
          </h3>
          <p className="text-xs text-[var(--ink-secondary)] mt-1.5">
            {calibratedLanesCount > 0
              ? `CALIBRATED ${calibratedLanesCount}/${STYLE_LANE_IDS.length} STYLE LANES (${config.tasteProfile.roundsCompleted} SWIPES) — COLOUR & PATTERN WEIGHTS NEVER BLEED ACROSS MODES.`
              : "SWIPE APPLES-TO-APPLES WITHIN ANY DRESS-STYLE LANE BELOW."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto min-w-0">
          {onOpenQueuesHub && (
            <button type="button" onClick={() => onOpenQueuesHub("calibration")} className="action-cell py-1.5 px-2.5 text-[0.6875rem] max-w-full">
              MANAGE IN QUEUES -&gt;
            </button>
          )}
          {onOpenCalibrator && (
            <button type="button" onClick={() => onOpenCalibrator(selectedLane)} className="action-cell action-cell--volt chrome-frame py-1.5 px-2.5 sm:px-3 text-[0.6875rem] max-w-full whitespace-normal text-left">
              {isAuditTab ? "RUN HIGH-LOW AUDIT (30S) ->" : `CALIBRATE ${activeMeta.shortLabel.toUpperCase()} (30S) ->`}
            </button>
          )}
          {onResetTasteCalibration && (
            <>
              <button type="button" disabled={resettingCal} onClick={() => setConfirmResetTarget(confirmResetTarget === "lane" ? null : "lane")} className="action-cell py-1.5 px-2.5 text-[0.6875rem]">
                {isAuditTab ? "RESET COHESION" : "RESET LANE"}
              </button>
              <button type="button" disabled={resettingCal} onClick={() => setConfirmResetTarget(confirmResetTarget === "all" ? null : "all")} className="action-cell action-cell--crimson py-1.5 px-2.5 text-[0.6875rem]">
                RESET ALL
              </button>
            </>
          )}
        </div>
      </div>

      {onResetTasteCalibration && confirmResetTarget && (
        <div className="p-3 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-[var(--ink-primary)] min-w-0 flex-1">
            {confirmResetTarget === "all" ? (
              <>
                CONFIRM COMPLETE RESET ALL? RESETS ALL 5 LANES &amp; COHESION, WIPES{" "}
                <strong>{calibrationOverview?.totalLoggedSwipes ?? 0}</strong> SWIPES &amp;{" "}
                <strong>{calibrationOverview?.totalPairwiseAffinities ?? 0}</strong> AFFINITIES.{" "}
                <strong>{archivedCombinations.length}</strong> ARCHIVED COMBOS STAY UNTOUCHED.
              </>
            ) : (
              <>
                CONFIRM COMPLETE RESET FOR <strong className="text-[var(--signal-crimson)]">{activeMeta.label.toUpperCase()}</strong>? CLEARS THIS LANE&apos;S WEIGHTS, SWIPES &amp; AFFINITY DELTAS.
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={resettingCal}
              onClick={async () => {
                setResettingCal(true);
                try {
                  await onResetTasteCalibration(confirmResetTarget === "all" ? undefined : selectedLane);
                  setConfirmResetTarget(null);
                } finally {
                  setResettingCal(false);
                }
              }}
              className="action-cell action-cell--crimson py-1 px-2.5 text-[0.6875rem]"
            >
              {resettingCal ? <HeimdallActionBusy label="RESETTING" tone="orange" /> : confirmResetTarget === "all" ? "CONFIRM WIPE ALL [!]" : `CONFIRM RESET ${activeMeta.shortLabel.toUpperCase()}`}
            </button>
            <button type="button" disabled={resettingCal} onClick={() => setConfirmResetTarget(null)} className="action-cell py-1 px-2.5 text-[0.6875rem]">
              CANCEL
            </button>
          </div>
        </div>
      )}

      {/* === [2] Archive Signal Toggle & Lane Selector Matrix === */}
      <button
        type="button"
        onClick={() =>
          void onUpdateConfig({
            tasteProfile: { ...config.tasteProfile, includeArchiveSignals: !config.tasteProfile.includeArchiveSignals },
          })
        }
        className="w-full p-3 border border-[var(--border-grid)] bg-[var(--bg-recessed)] flex items-center justify-between gap-2 text-left hover:border-[var(--ink-primary)]"
      >
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.04em] text-[var(--ink-primary)]">
            FACTOR ARCHIVED COMBINATIONS INTO WEIGHT SOLVER
          </div>
          <div className="text-[0.6875rem] text-[var(--ink-secondary)]">
            USES {formalityAudit?.totalArchived ?? archivedCombinations.length} ARCHIVED OUTFITS (SCOPED PER-LANE PRIORS + GLOBAL CLASH PENALTIES)
          </div>
        </div>
        <span className={`px-2.5 py-1 border text-[0.625rem] font-bold uppercase shrink-0 ${config.tasteProfile.includeArchiveSignals ? "bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)] border-[var(--tab-active-bg)]" : "bg-[var(--bg-panel)] text-[var(--ink-muted)] border-[var(--border-strong)]"}`}>
          {config.tasteProfile.includeArchiveSignals ? "[ON]" : "[OFF]"}
        </span>
      </button>

      <div className="flex flex-wrap gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] min-w-0">
        {CALIBRATION_LANE_ORDER.map((laneId) => {
          const meta = CALIBRATION_LANE_META[laneId];
          const laneDone = isLaneCalibrated(config.tasteProfile, laneId);
          return (
            <button
              key={laneId}
              type="button"
              aria-selected={selectedLane === laneId}
              onClick={() => setSelectedLane(laneId)}
              className="tab-secondary flex-1 sm:flex-initial justify-center px-2.5 py-2 text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap flex items-center gap-1.5"
            >
              {laneDone && <span>[✓]</span>}
              <span>{meta.label}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]">
        <span>{activeMeta.description}</span>
        <span className={`px-2 py-0.5 border text-[0.625rem] font-semibold uppercase ${selectedCalibrated ? "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]" : "border-[var(--border-grid)] text-[var(--ink-muted)]"}`}>
          {selectedCalibrated ? (isAuditTab ? "COHESION CALIBRATED" : `CALIBRATED · ${currentLaneWeights?.roundsCompleted || 0} SWIPES`) : "BASELINE DEFAULT"}
        </span>
      </div>

      {/* === [3] Continuous Weight Sliders === */}
      {isAuditTab ? (() => {
        const val = config.tasteProfile.formalityCohesion || 0;
        const archivePrior = formalityAudit?.archiveDerivedPriors.formalityCohesion;
        return (
          <div className="p-3 border border-[var(--border-grid)] bg-[var(--bg-void)] space-y-2 min-w-0 text-xs">
            <div className="flex items-center justify-between gap-2 text-[0.6875rem] tabular-nums">
              <span className="text-[var(--ink-secondary)]">HIGH-LOW MIX</span>
              <span className="font-semibold text-[var(--signal-primary-ink)]">{val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}</span>
              <span className="text-[var(--ink-secondary)]">STRICT COHESION</span>
            </div>
            <input
              type="range" min={-1} max={1} step={0.05} value={val}
              onChange={(e) => void onUpdateConfig({ tasteProfile: { ...config.tasteProfile, calibrated: true, cohesionCalibrated: true, formalityCohesion: Number(e.target.value) } as TasteProfileConfig })}
              className="w-full min-w-0"
            />
            {!config.tasteProfile.cohesionCalibrated && config.tasteProfile.formalityCohesion === 0 && config.tasteProfile.includeArchiveSignals && typeof archivePrior === "number" && archivePrior !== 0 && (
              <div className="text-[0.625rem] text-[var(--ink-muted)] tabular-nums">
                GLOBAL ARCHIVE COHESION PRIOR ACTIVE: {archivePrior >= 0 ? `+${archivePrior.toFixed(2)}` : archivePrior.toFixed(2)}
              </div>
            )}
          </div>
        );
      })() : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] text-xs">
          {([
            { key: "formalityBias", left: "MORE RELAXED", right: "MORE POLISHED" },
            { key: "colorBoldness", left: "QUIET NEUTRALS", right: "RICH CHROMA" },
            { key: "contrastPreference", left: "TONAL BLEND", right: "HIGH CONTRAST" },
            { key: "patternAppetite", left: "CLEAN SOLIDS", right: "FOCAL PATTERNS" },
          ] as const).map((ax) => {
            const val = currentLaneWeights ? currentLaneWeights[ax.key] || 0 : 0;
            return (
              <div key={`${selectedLane}-${ax.key}`} className="p-3 bg-[var(--bg-void)] space-y-2 min-w-0">
                <div className="flex items-center justify-between gap-2 text-[0.6875rem] tabular-nums">
                  <span className="text-[var(--ink-secondary)]">{ax.left}</span>
                  <span className="font-semibold text-[var(--signal-primary-ink)]">{val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}</span>
                  <span className="text-[var(--ink-secondary)]">{ax.right}</span>
                </div>
                <input
                  type="range" min={-1} max={1} step={0.05} value={val}
                  onChange={(e) => {
                    if (!currentStyleLane) return;
                    const nextLane = { ...DEFAULT_LANE_WEIGHTS, ...(config.tasteProfile.lanes?.[currentStyleLane] || {}), calibrated: true, calibratedAt: new Date().toISOString(), [ax.key]: Number(e.target.value) };
                    void onUpdateConfig({ tasteProfile: { ...config.tasteProfile, calibrated: true, lanes: { ...(config.tasteProfile.lanes || {}), [currentStyleLane]: nextLane } } as TasteProfileConfig });
                  }}
                  className="w-full min-w-0"
                />
              </div>
            );
          })}
        </div>
      )}

      {/* === [4] Closet Formality Combination Audit Table === */}
      {formalityAudit && (
        <div className="space-y-2.5 pt-3 border-t border-[var(--border-grid)]">
          <div className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--ink-primary)] tabular-nums">
            CLOSET FORMALITY BUCKETS ({formalityAudit.totalLookbooks} LOOKBOOKS · {formalityAudit.totalArchived} ARCHIVED)
          </div>
          {formalityAudit.archiveDominantTraits.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {formalityAudit.archiveDominantTraits.map((trait) => (
                <span key={trait} className="px-2 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[var(--signal-crimson)] text-[0.625rem] font-semibold uppercase">
                  {trait}
                </span>
              ))}
            </div>
          )}
          <div className="border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] bg-[var(--bg-void)]">
            {formalityAudit.buckets.map((b) => {
              const targetLane = bucketToCalibrationLane(b.id);
              return (
                <div key={b.id} className="p-2.5 flex items-center justify-between gap-2 min-w-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--ink-primary)]">{b.label}</span>
                      <span className="px-1.5 py-0.5 border border-[var(--border-grid)] text-[0.625rem] text-[var(--ink-secondary)] tabular-nums">{b.lookbookCount} LOOKS</span>
                      {b.archivedCount > 0 && (
                        <span className="px-1.5 py-0.5 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] text-[var(--signal-crimson)] text-[0.625rem] tabular-nums">{b.archivedCount} ARCHIVED</span>
                      )}
                    </div>
                    <p className="text-[0.6875rem] text-[var(--ink-muted)] mt-0.5">{b.description}</p>
                  </div>
                  {onOpenCalibrator && b.lookbookCount >= 2 && (
                    <button type="button" onClick={() => { setSelectedLane(targetLane); onOpenCalibrator(targetLane); }} className="action-cell py-1 px-2.5 text-[0.625rem] shrink-0">
                      AUDIT -&gt;
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {formalityAudit.archiveDerivedPriors.penalizedRolePairs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[0.625rem] text-[var(--ink-muted)]">
              <span className="font-semibold uppercase text-[var(--ink-secondary)]">DOWN-RANKED ARCHIVE PATTERNS:</span>
              {formalityAudit.archiveDerivedPriors.penalizedRolePairs.map((rp) => (
                <span key={rp.key} className="px-2 py-0.5 border border-[var(--border-grid)] bg-[var(--bg-void)] text-[var(--ink-secondary)] tabular-nums">
                  {rp.label} (-{rp.penalty})
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (embedded) return body;

  return (
    <section className="swiss-grid">
      <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">SYS.TASTE // PER-LANE WEIGHTS &amp; FORMALITY AUDIT</span>
          <span className="dymo-punch tabular-nums">[{calibratedLanesCount}/{STYLE_LANE_IDS.length} LANES CALIBRATED]</span>
        </div>
        {body}
      </div>
    </section>
  );
}

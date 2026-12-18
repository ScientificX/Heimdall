"use client";

import { useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { appendMediaVersion } from "@/shared/media-url";
import {
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  isLaneCalibrated,
} from "@/shared/taste-lanes";
import type {
  CalibrationLaneId,
  CalibrationOverviewPayload,
  StyleLaneId,
  TasteDuelChoice,
  TasteProfileConfig,
} from "@/types";

interface CalibrationQueuePanelProps {
  tasteProfile: TasteProfileConfig;
  calibrationOverview?: CalibrationOverviewPayload;
  archivedCount: number;
  onOpenCalibrator: (lane?: CalibrationLaneId) => void;
  onResetLane: (lane?: CalibrationLaneId) => Promise<void>;
  onOpenSettings?: () => void;
}

function formatWeightVal(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  return rounded >= 0 ? `+${rounded.toFixed(2)}` : rounded.toFixed(2);
}

function formatChoiceLabel(choice: TasteDuelChoice): {
  label: string;
  toneClass: string;
} {
  switch (choice) {
    case "left":
      return {
        label: "PICKED A",
        toneClass: "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]",
      };
    case "right":
      return {
        label: "PICKED B",
        toneClass: "border-[var(--signal-primary-ink)] bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)]",
      };
    case "both":
      return {
        label: "LOVED BOTH",
        toneClass: "border-[var(--signal-cyan)] bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)]",
      };
    case "archive_left":
      return {
        label: "ARCHIVED A",
        toneClass: "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]",
      };
    case "archive_right":
      return {
        label: "ARCHIVED B",
        toneClass: "border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] text-[var(--signal-crimson)]",
      };
    default:
      return {
        label: "SKIPPED",
        toneClass: "border-[var(--border-grid)] bg-[var(--bg-panel)] text-[var(--ink-secondary)]",
      };
  }
}

export function CalibrationQueuePanel({
  tasteProfile,
  calibrationOverview,
  archivedCount,
  onOpenCalibrator,
  onResetLane,
  onOpenSettings,
}: CalibrationQueuePanelProps) {
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [confirmResetLane, setConfirmResetLane] = useState<CalibrationLaneId | null>(null);
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [expandedLane, setExpandedLane] = useState<CalibrationLaneId | null>(null);

  const calibratedCount = CALIBRATION_LANE_ORDER.filter((lane) =>
    isLaneCalibrated(tasteProfile, lane)
  ).length;
  const totalLoggedSwipes = calibrationOverview?.totalLoggedSwipes ?? 0;
  const legacySwipes = calibrationOverview?.legacySwipeCount ?? 0;
  const totalAffinities = calibrationOverview?.totalPairwiseAffinities ?? 0;

  return (
    <section className="space-y-4">
      {/* Header & Global Reset Controls */}
      <div className="swiss-grid">
        <div className="swiss-cell swiss-cell--panel p-0">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">
              SYS.TASTE // CALIBRATION LANE REGISTRY ({calibratedCount}/5)
            </span>
            <span className="dymo-punch tabular-nums">
              [{totalLoggedSwipes} SWIPES · {totalAffinities} AFFINITIES]
            </span>
          </div>

          <div className="p-4 flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="font-editorial font-normal text-2xl text-[var(--ink-primary)] leading-none">
                Taste Calibration Lanes ({calibratedCount}/5)
              </h3>
              <p className="text-xs text-[var(--ink-secondary)] mt-1.5 tabular-nums">
                {totalLoggedSwipes} LOGGED SWIPES · {totalAffinities} ACTIVE PAIRWISE AFFINITIES ·{" "}
                {archivedCount} ARCHIVED SIGNATURES PRESERVED.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="action-cell py-1.5 px-3 text-[0.6875rem]"
                >
                  SLIDERS IN SETTINGS -&gt;
                </button>
              )}

              {!confirmResetAll && (
                <button
                  type="button"
                  disabled={busyTarget !== null}
                  onClick={() => {
                    setConfirmResetLane(null);
                    setConfirmResetAll(true);
                  }}
                  className="action-cell action-cell--crimson py-1.5 px-3 text-[0.6875rem] disabled:opacity-40"
                >
                  COMPLETE RESET ALL [X]
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Two-step Unconditional Reset All Guard */}
      {confirmResetAll && (
        <div className="swiss-grid">
          <div className="swiss-cell p-0 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)]">
            <div className="chrome-cap-strip">
              <span className="dymo-punch">[!] DESTRUCTIVE WIPE CONFIRMATION</span>
              <span className="vinyl-sticker vinyl-sticker--crimson">[ARCHIVE PROTECTED]</span>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-xs text-[var(--ink-primary)] leading-relaxed">
                THIS PERMANENTLY RESETS ALL <strong>5 CALIBRATION LANES</strong> &amp; GLOBAL COHESION,
                DELETES ALL <strong>{totalLoggedSwipes}</strong> LOGGED SWIPES &amp; COOLDOWNS, AND
                WIPES ALL <strong>{totalAffinities}</strong> PAIRWISE AFFINITIES. YOUR{" "}
                <strong>{archivedCount}</strong> ARCHIVED SIGNATURES STAY UNTOUCHED.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busyTarget === "__all__"}
                  onClick={async () => {
                    setBusyTarget("__all__");
                    try {
                      await onResetLane(undefined);
                      setConfirmResetAll(false);
                    } finally {
                      setBusyTarget(null);
                    }
                  }}
                  className="action-cell action-cell--crimson py-1.5 px-3 text-xs font-semibold disabled:opacity-40"
                >
                  {busyTarget === "__all__" ? (
                    <HeimdallActionBusy label="WIPING" tone="volt" />
                  ) : (
                    "CONFIRM COMPLETE WIPE [!]"
                  )}
                </button>
                <button
                  type="button"
                  disabled={busyTarget !== null}
                  onClick={() => setConfirmResetAll(false)}
                  className="action-cell py-1.5 px-3 text-xs"
                >
                  CANCEL
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Legacy Pre-Lane Swipe Chip */}
      {legacySwipes > 0 && (
        <div className="border border-[var(--border-grid)] bg-[var(--bg-panel)] px-3 py-2 text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
          <strong className="text-[var(--ink-primary)] tabular-nums">{legacySwipes}</strong>{" "}
          LEGACY PRE-LANE SWIPES IN SQLITE HISTORY (CLEARED ON COMPLETE RESET ALL).
        </div>
      )}

      {/* 5 Calibration Lane Modules (Balanced 2x2 + Full-Width Audit Footer) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {CALIBRATION_LANE_ORDER.map((laneId, idx) => {
          const meta = CALIBRATION_LANE_META[laneId];
          const overview = calibrationOverview?.lanes?.[laneId];
          const isAudit = laneId === "high_low_audit";
          const laneCalibrated = isLaneCalibrated(tasteProfile, laneId);
          const styleLaneWeights = !isAudit
            ? tasteProfile.lanes?.[laneId as StyleLaneId] || DEFAULT_LANE_WEIGHTS
            : null;
          const eligibleCount = overview?.eligibleLookbooks ?? 0;
          const loggedSwipes = overview?.loggedSwipes ?? 0;
          const trackedDeltas = overview?.trackedAffinityDeltas ?? 0;
          const recentDecisions = overview?.recentDecisions || [];
          const hasDataToReset = laneCalibrated || loggedSwipes > 0 || trackedDeltas > 0;
          const isExpanded = expandedLane === laneId;
          const isConfirmingThisLane = confirmResetLane === laneId;

          const lastTimestamp = !isAudit
            ? styleLaneWeights?.calibratedAt || overview?.lastActivityAt
            : laneCalibrated
              ? overview?.lastActivityAt || tasteProfile.calibratedAt
              : overview?.lastActivityAt;

          return (
            <div key={laneId} className={`swiss-grid ${isAudit ? "lg:col-span-2" : ""}`.trim()}>
              <div className="swiss-cell swiss-cell--panel p-0 min-w-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    [0{idx + 1}] {meta.label.toUpperCase()}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {laneCalibrated && (
                      <span className="vinyl-sticker text-[0.625rem]">[✓] CALIBRATED</span>
                    )}
                    <span className="dymo-punch tabular-nums">
                      {laneCalibrated ? `${eligibleCount} LOOKS` : `BASELINE · ${eligibleCount} LOOKS`}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 sm:p-4 space-y-3">
                  {/* Card Top Row */}
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <p className="text-xs text-[var(--ink-secondary)]">{meta.description}</p>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums">
                        <span>
                          <strong className="text-[var(--ink-primary)]">{loggedSwipes}</strong> SWIPES
                        </span>
                        <span>
                          <strong className="text-[var(--ink-primary)]">{trackedDeltas}</strong> TRACKED PAIRS
                        </span>
                        {lastTimestamp && (
                          <span>UPDATED {new Date(lastTimestamp).toLocaleDateString()}</span>
                        )}
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busyTarget !== null || eligibleCount < 2}
                        onClick={() => onOpenCalibrator(laneId)}
                        className="action-cell action-cell--volt chrome-frame py-1.5 px-3 text-[0.6875rem] disabled:opacity-40"
                      >
                        {laneCalibrated ? "RETUNE (30S) ->" : "CALIBRATE (30S) ->"}
                      </button>

                      {!isConfirmingThisLane && (
                        <button
                          type="button"
                          disabled={!hasDataToReset || busyTarget !== null}
                          onClick={() => {
                            setConfirmResetAll(false);
                            setConfirmResetLane(laneId);
                          }}
                          title={
                            hasDataToReset
                              ? `Reset ${meta.label} weights, swipe history & tracked pairwise affinity`
                              : "Already at clean baseline"
                          }
                          className="action-cell action-cell--crimson py-1.5 px-3 text-[0.6875rem] disabled:opacity-40"
                        >
                          RESET
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Per-Lane Confirmation Bar */}
                  {isConfirmingThisLane && (
                    <div className="p-3 bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs text-[var(--ink-primary)] min-w-0 flex-1">
                        RESET <strong className="text-[var(--signal-crimson)]">{meta.label.toUpperCase()}</strong>{" "}
                        WEIGHTS, DELETE <strong>{loggedSwipes}</strong> SWIPES/COOLDOWNS, AND REVERSE{" "}
                        <strong>{trackedDeltas}</strong> DELTAS? OTHER LANES &amp; ARCHIVES STAY UNTOUCHED.
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={busyTarget === laneId}
                          onClick={async () => {
                            setBusyTarget(laneId);
                            try {
                              await onResetLane(laneId);
                              setConfirmResetLane(null);
                            } finally {
                              setBusyTarget(null);
                            }
                          }}
                          className="action-cell action-cell--crimson py-1 px-2.5 text-[0.6875rem]"
                        >
                          {busyTarget === laneId ? (
                            <HeimdallActionBusy label="RESETTING" tone="volt" />
                          ) : (
                            `CONFIRM RESET ${meta.shortLabel.toUpperCase()}?`
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busyTarget !== null}
                          onClick={() => setConfirmResetLane(null)}
                          className="action-cell py-1 px-2.5 text-[0.6875rem]"
                        >
                          CANCEL
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Compact Learned Weight Snapshot Matrix */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)]">
                    {isAudit ? (
                      <div className="col-span-2 sm:col-span-4 bg-[var(--bg-recessed)] px-3 py-1.5 flex items-center justify-between text-[0.6875rem] tabular-nums">
                        <span className="text-[var(--ink-secondary)] uppercase">
                          GLOBAL FORMALITY COHESION
                        </span>
                        <strong className="text-[var(--ink-primary)]">
                          {formatWeightVal(tasteProfile.formalityCohesion || 0)}
                        </strong>
                      </div>
                    ) : (
                      (
                        [
                          { key: "formalityBias", label: "POLISH" },
                          { key: "colorBoldness", label: "CHROMA" },
                          { key: "contrastPreference", label: "CONTRAST" },
                          { key: "patternAppetite", label: "PATTERNS" },
                        ] as const
                      ).map((ax) => {
                        const val = styleLaneWeights?.[ax.key] ?? 0;
                        return (
                          <div
                            key={ax.key}
                            className="bg-[var(--bg-recessed)] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[0.6875rem] tabular-nums"
                          >
                            <span className="text-[var(--ink-muted)]">{ax.label}</span>
                            <strong
                              className={
                                Math.abs(val) >= 0.15
                                  ? "text-[var(--ink-primary)]"
                                  : "text-[var(--ink-secondary)]"
                              }
                            >
                              {formatWeightVal(val)}
                            </strong>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Expandable Recent Swipes Drawer */}
                  {recentDecisions.length > 0 && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setExpandedLane(isExpanded ? null : laneId)}
                        className="text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                      >
                        {isExpanded
                          ? `[-] HIDE RECENT SWIPES (${recentDecisions.length})`
                          : `[+] SHOW ${recentDecisions.length} RECENT ${
                              recentDecisions.length === 1 ? "SWIPE" : "SWIPES"
                            }`}
                      </button>

                      {isExpanded && (
                        <div className="mt-2 border border-[var(--border-grid)] divide-y divide-[var(--border-grid)] max-h-72 overflow-y-auto bg-[var(--bg-recessed)]">
                          {recentDecisions.map((d) => {
                            const badge = formatChoiceLabel(d.choice);
                            return (
                              <div
                                key={d.id}
                                className="p-2 flex items-center justify-between gap-2 min-w-0"
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <div className="flex items-center gap-1 shrink-0">
                                    {d.leftImage ? (
                                      <img
                                        src={appendMediaVersion(d.leftImage, d.leftImageVersion)!}
                                        alt={d.leftTitle}
                                        className="w-7 h-9 object-cover object-top border border-[var(--border-grid)]"
                                      />
                                    ) : (
                                      <div className="w-7 h-9 bg-[var(--bg-panel)] border border-[var(--border-grid)] flex items-center justify-center text-[0.5625rem] text-[var(--ink-muted)]">
                                        A
                                      </div>
                                    )}
                                    <span className="text-[0.5625rem] text-[var(--ink-muted)]">//</span>
                                    {d.rightImage ? (
                                      <img
                                        src={appendMediaVersion(d.rightImage, d.rightImageVersion)!}
                                        alt={d.rightTitle}
                                        className="w-7 h-9 object-cover object-top border border-[var(--border-grid)]"
                                      />
                                    ) : (
                                      <div className="w-7 h-9 bg-[var(--bg-panel)] border border-[var(--border-grid)] flex items-center justify-center text-[0.5625rem] text-[var(--ink-muted)]">
                                        B
                                      </div>
                                    )}
                                  </div>

                                  <div className="min-w-0 flex-1">
                                    <div className="text-[0.6875rem] font-medium text-[var(--ink-primary)] truncate">
                                      {d.leftTitle}{" "}
                                      <span className="text-[var(--ink-muted)]">VS</span>{" "}
                                      {d.rightTitle}
                                    </div>
                                    <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] truncate tabular-nums">
                                      {d.axisFocus.replace(/_/g, " ")} ·{" "}
                                      {new Date(d.createdAt).toLocaleDateString()}
                                    </div>
                                  </div>
                                </div>

                                <span
                                  className={`px-2 py-0.5 border text-[0.625rem] font-semibold uppercase tracking-[0.06em] shrink-0 whitespace-nowrap ${badge.toneClass}`}
                                >
                                  {badge.label}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

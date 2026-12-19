"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy, HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { appendMediaVersion } from "@/shared/media-url";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_META,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  isLaneCalibrated,
} from "@/shared/taste-lanes";
import type {
  CalibrationLaneId,
  CalibrationOverviewPayload,
  FormalityBucketId,
  FormalityCombinationAudit,
  LaneTasteWeights,
  TasteCalibrationDuel,
  TasteDuelChoice,
  TasteProfileConfig,
} from "@/types";

interface DuelDecision {
  roundIndex: number;
  axisFocus: string;
  leftHash: string;
  rightHash: string;
  choice: TasteDuelChoice;
}

interface CalibrationSummaryResult {
  lane: CalibrationLaneId;
  tasteProfile: TasteProfileConfig;
  archetype: string;
  summary: string;
  newlyArchivedCount: number;
  audit?: FormalityCombinationAudit;
  calibrationOverview?: CalibrationOverviewPayload;
}

interface TasteCalibratorModalProps {
  open: boolean;
  initialLane?: CalibrationLaneId;
  bucketFilter?: FormalityBucketId;
  tasteProfile?: TasteProfileConfig;
  archivedCount: number;
  onClose: () => void;
  onCompleted: (result: CalibrationSummaryResult) => Promise<void> | void;
}

const LANE_AXIS_GAUGES: Array<{
  key: keyof Pick<
    LaneTasteWeights,
    "formalityBias" | "colorBoldness" | "contrastPreference" | "patternAppetite"
  >;
  leftLabel: string;
  rightLabel: string;
}> = [
  { key: "formalityBias", leftLabel: "MORE RELAXED", rightLabel: "MORE POLISHED" },
  { key: "colorBoldness", leftLabel: "QUIET NEUTRALS", rightLabel: "RICH CHROMA" },
  { key: "contrastPreference", leftLabel: "TONAL BLEND", rightLabel: "HIGH CONTRAST" },
  { key: "patternAppetite", leftLabel: "CLEAN SOLIDS", rightLabel: "STATEMENT PATTERNS" },
];

export function TasteCalibratorModal({
  open,
  initialLane,
  bucketFilter,
  tasteProfile,
  archivedCount,
  onClose,
  onCompleted,
}: TasteCalibratorModalProps) {
  const { openLightbox } = useImageLightbox();
  const { surfaceRef, isTop } = useDialogSurface<HTMLDivElement>({
    open,
    onClose,
    history: true,
  });
  const resolveDefaultLane = useCallback((): CalibrationLaneId => {
    if (initialLane) return initialLane;
    if (bucketFilter) return bucketToCalibrationLane(bucketFilter);
    return "office_smart";
  }, [initialLane, bucketFilter]);

  const [activeLane, setActiveLane] = useState<CalibrationLaneId>(resolveDefaultLane);
  const [laneCounts, setLaneCounts] = useState<Partial<Record<CalibrationLaneId, number>>>({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string>("");
  const [duels, setDuels] = useState<TasteCalibrationDuel[]>([]);
  const [cursor, setCursor] = useState(0);
  const [decisions, setDecisions] = useState<DuelDecision[]>([]);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [result, setResult] = useState<CalibrationSummaryResult | null>(null);
  const startMsRef = useRef<number>(Date.now());

  const startSession = useCallback(async (targetLane: CalibrationLaneId) => {
    setLoading(true);
    setErrorMsg(null);
    setResult(null);
    setDecisions([]);
    setCursor(0);
    setElapsedSec(0);
    startMsRef.current = Date.now();
    try {
      const res = await fetch("/api/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start_taste_calibration",
          lane: targetLane,
          rounds: 10,
        }),
      });
      const json = await res.json();
      if (json.laneCounts && typeof json.laneCounts === "object") {
        setLaneCounts(json.laneCounts as Partial<Record<CalibrationLaneId, number>>);
      }
      if (!res.ok || !json.ok || !Array.isArray(json.duels) || json.duels.length === 0) {
        setErrorMsg(
          json.reason ||
            json.error ||
            `Not enough pre-baked full-body lookbooks in ${CALIBRATION_LANE_META[targetLane].label} yet.`
        );
        setDuels([]);
      } else {
        setSessionId(String(json.sessionId || ""));
        setDuels(json.duels as TasteCalibrationDuel[]);
      }
    } catch {
      setErrorMsg("Failed to start calibration session.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const nextLane = resolveDefaultLane();
    setActiveLane(nextLane);
    void startSession(nextLane);
  }, [open, resolveDefaultLane, startSession]);

  const handleSelectLane = useCallback(
    (lane: CalibrationLaneId) => {
      if (submitting) return;
      setActiveLane(lane);
      void startSession(lane);
    },
    [submitting, startSession]
  );

  useEffect(() => {
    if (!open || loading || submitting || result || duels.length === 0) return;
    const t = setInterval(() => {
      setElapsedSec(Math.round((Date.now() - startMsRef.current) / 1000));
    }, 1000);
    return () => clearInterval(t);
  }, [open, loading, submitting, result, duels.length]);

  // Preload next 2 duel lookbooks for instant 0ms swaps
  useEffect(() => {
    if (!open || duels.length === 0) return;
    for (let offset = 1; offset <= 2; offset++) {
      const next = duels[cursor + offset];
      if (!next) continue;
      [
        appendMediaVersion(next.left.filePath, next.left.version),
        appendMediaVersion(next.right.filePath, next.right.version),
      ].forEach((src) => {
        const img = new window.Image();
        img.src = src;
      });
    }
  }, [open, duels, cursor]);

  const submitSession = useCallback(
    async (finalDecisions: DuelDecision[]) => {
      setSubmitting(true);
      setErrorMsg(null);
      try {
        const candidates: Record<
          string,
          {
            garmentIds: string[];
            title: string;
            semanticKey: string;
            filePath: string;
            features: TasteCalibrationDuel["left"]["features"];
          }
        > = {};
        for (const d of duels) {
          for (const side of [d.left, d.right]) {
            candidates[side.signatureHash] = {
              garmentIds: side.garmentIds,
              title: side.title,
              semanticKey: side.semanticKey,
              filePath: side.filePath,
              features: side.features,
            };
          }
        }
        const res = await fetch("/api/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "submit_taste_calibration",
            sessionId,
            lane: activeLane,
            decisions: finalDecisions,
            candidates,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json.ok) {
          setErrorMsg(json.reason || json.error || "Failed to save taste calibration.");
          return;
        }
        const summaryPayload: CalibrationSummaryResult = {
          lane: (json.lane as CalibrationLaneId) || activeLane,
          tasteProfile: json.tasteProfile,
          archetype: json.archetype,
          summary: json.summary,
          newlyArchivedCount: Number(json.newlyArchivedCount || 0),
          audit: json.audit,
          calibrationOverview: json.calibrationOverview,
        };
        setResult(summaryPayload);
        await onCompleted(summaryPayload);
      } catch {
        setErrorMsg("Network error saving calibration.");
      } finally {
        setSubmitting(false);
      }
    },
    [duels, sessionId, activeLane, onCompleted]
  );

  const currentDuel = duels[cursor];

  const handleChoice = useCallback(
    (choice: TasteDuelChoice) => {
      if (!currentDuel || submitting || loading || result) return;
      const entry: DuelDecision = {
        roundIndex: currentDuel.roundIndex,
        axisFocus: currentDuel.axisFocus,
        leftHash: currentDuel.left.signatureHash,
        rightHash: currentDuel.right.signatureHash,
        choice,
      };
      const nextDecisions = [...decisions, entry];
      setDecisions(nextDecisions);
      if (cursor + 1 >= duels.length) {
        void submitSession(nextDecisions);
      } else {
        setCursor((c) => c + 1);
      }
    },
    [currentDuel, submitting, loading, result, decisions, cursor, duels.length, submitSession]
  );

  const handleUndo = useCallback(() => {
    if (submitting || result || cursor === 0 || decisions.length === 0) return;
    setDecisions((prev) => prev.slice(0, -1));
    setCursor((c) => Math.max(0, c - 1));
  }, [submitting, result, cursor, decisions.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (loading || submitting || result || !currentDuel) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleChoice("left");
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handleChoice("right");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        handleChoice("both");
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        handleChoice("skip");
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, loading, submitting, result, currentDuel, handleChoice, handleUndo, isTop]);

  const effectiveProfile = result?.tasteProfile || tasteProfile;

  const nextLane = useMemo(() => {
    const others = CALIBRATION_LANE_ORDER.filter((l) => l !== activeLane);
    const uncalibrated = others.find((l) => !isLaneCalibrated(effectiveProfile, l));
    if (uncalibrated) return uncalibrated;
    const idx = CALIBRATION_LANE_ORDER.indexOf(activeLane);
    return CALIBRATION_LANE_ORDER[(idx + 1) % CALIBRATION_LANE_ORDER.length];
  }, [activeLane, effectiveProfile]);

  if (!open) return null;

  const progressPct =
    duels.length > 0 ? Math.round(((result ? duels.length : cursor) / duels.length) * 100) : 0;
  const activeLaneMeta = CALIBRATION_LANE_META[activeLane];

  const solvedLaneWeights: LaneTasteWeights =
    activeLane !== "high_low_audit"
      ? result?.tasteProfile.lanes?.[activeLane] || DEFAULT_LANE_WEIGHTS
      : DEFAULT_LANE_WEIGHTS;

  return (
    <DialogSurface>
    <div
      ref={surfaceRef}
      role="dialog"
      aria-modal="true"
      aria-label="30-Second Taste Calibrator"
      className="fixed inset-0 z-50 h-[100dvh] flex flex-col bg-[var(--bg-void)] text-[var(--ink-primary)] overflow-hidden pt-safe px-safe"
    >
      {/* Top Opaque Telemetry Header */}
      <header className="shrink-0 border-b border-[var(--border-grid)] bg-[var(--bg-panel)]">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">
            SYS.CALIBRATE // {activeLaneMeta.label.toUpperCase()} · 30S TASTE MATRIX
          </span>
          <span className="dymo-punch tabular-nums">
            {!result && duels.length > 0 ? `${elapsedSec}S ELAPSED` : "[READY]"}
          </span>
        </div>

        <div className="max-w-4xl mx-auto px-3 sm:px-5 py-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-editorial font-normal text-lg sm:text-xl text-[var(--ink-primary)] truncate">
              {activeLaneMeta.label} Calibrator
            </h2>
            {duels.length > 0 && !result && (
              <div className="text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] flex items-center gap-2 tabular-nums">
                <span>
                  ROUND <strong className="text-[var(--ink-primary)]">{cursor + 1}</strong>/{duels.length}
                </span>
                <span>//</span>
                <span className="text-[var(--ink-primary)] font-semibold truncate">
                  {currentDuel?.axisLabel}
                </span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close calibrator"
            className="action-cell action-cell--crimson tap py-1.5 px-2.5 text-xs shrink-0"
          >
            CLOSE [X]
          </button>
        </div>

        {/* Scrollable 5-Lane Selector Matrix (Layer 3 Ink Inversion) */}
        <div className="max-w-4xl mx-auto px-3 sm:px-5 pb-2.5 flex items-center gap-[1px] overflow-x-auto no-scrollbar">
          {CALIBRATION_LANE_ORDER.map((laneId) => {
            const meta = CALIBRATION_LANE_META[laneId];
            const active = activeLane === laneId;
            const calibrated = isLaneCalibrated(effectiveProfile, laneId);
            const count = laneCounts[laneId];
            return (
              <button
                key={laneId}
                type="button"
                aria-selected={active}
                disabled={submitting}
                onClick={() => handleSelectLane(laneId)}
                className="tab-secondary tap-dense px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] uppercase tracking-[0.06em] whitespace-nowrap flex items-center gap-1.5 shrink-0"
              >
                {calibrated && <span>[✓]</span>}
                <span>{meta.shortLabel}</span>
                {typeof count === "number" && (
                  <span className="tabular-nums opacity-75">[{count}]</span>
                )}
              </button>
            );
          })}
        </div>

        {/* Sharp Square Progress Bar */}
        <div className="w-full h-1.5 bg-[var(--bg-recessed)] border-t border-[var(--border-grid)]">
          <div
            className="h-full bg-[var(--ink-primary)]"
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </header>

      {/* Main Content Body */}
      <div className="flex-1 overflow-y-auto overscroll-y-contain px-2.5 sm:px-5 py-3 flex flex-col justify-center">
        <div className="max-w-4xl w-full mx-auto">
          {loading ? (
            <div className="swiss-grid">
              <div className="swiss-cell swiss-cell--panel p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">TASTE.CALIBRATOR // SYNC</span>
                  <span className="dymo-punch">[MATRIX]</span>
                </div>
                <div className="p-4 sm:p-5">
                  <HeimdallModuleLoader
                    label="COMPILING DUEL MATRIX"
                    detail={`PAIRING APPLES-TO-APPLES ${activeLaneMeta.label.toUpperCase()} LOOKBOOKS`}
                  />
                </div>
              </div>
            </div>
          ) : errorMsg ? (
            <div className="swiss-grid">
              <div className="swiss-cell p-0 border border-[var(--signal-crimson)]">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">CALIBRATION UNAVAILABLE</span>
                  <span className="vinyl-sticker vinyl-sticker--crimson">[ERR]</span>
                </div>
                <div className="p-6 text-center space-y-3">
                  <p className="text-xs uppercase text-[var(--signal-crimson)]">{errorMsg}</p>
                  <button
                    type="button"
                    onClick={onClose}
                    className="action-cell action-cell--volt chrome-frame py-2 px-4 text-xs"
                  >
                    CLOSE [X]
                  </button>
                </div>
              </div>
            </div>
          ) : result ? (
            /* High-Contrast Tyvek Calibration Verdict Sheet */
            <div className="swiss-grid">
              <div className="swiss-cell stock-tyvek p-0">
                <div className="chrome-cap-strip">
                  <span className="dymo-punch">
                    {activeLaneMeta.label.toUpperCase()} // WEIGHTS SOLVED
                  </span>
                  <span className="dymo-punch tabular-nums">[{elapsedSec}S]</span>
                </div>

                <div className="p-4 sm:p-6 space-y-5">
                  <div className="space-y-1 border-b border-dashed border-[#B5B8B0] pb-4">
                    <div className="text-[0.625rem] uppercase tracking-[0.14em] text-[#4A505C]">
                      CALIBRATION ARCHETYPE VERDICT
                    </div>
                    <h3 className="font-editorial font-normal text-3xl sm:text-4xl text-[#090A0D] leading-none">
                      {result.archetype}
                    </h3>
                    <p className="text-xs text-[#232730] pt-1">{result.summary}</p>
                    <div className="text-[0.6875rem] uppercase tracking-[0.06em] text-[#4A505C] pt-1 tabular-nums">
                      FACTORED {decisions.filter((d) => d.choice !== "skip").length} SWIPES +{" "}
                      {archivedCount + result.newlyArchivedCount} ARCHIVED SIGNATURES
                      {result.newlyArchivedCount > 0 && (
                        <span className="text-[var(--signal-crimson)] font-semibold">
                          {" "}
                          ({result.newlyArchivedCount} NEWLY ARCHIVED)
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Quantitative Axis Track Gauges */}
                  <div className="space-y-3">
                    {activeLane === "high_low_audit" ? (
                      (() => {
                        const val = result.tasteProfile.formalityCohesion || 0;
                        const pct = Math.round(((val + 1) / 2) * 100);
                        return (
                          <div className="space-y-1 text-[0.6875rem] tabular-nums">
                            <div className="flex items-center justify-between gap-2 font-semibold text-[#232730]">
                              <span>HIGH-LOW MIX</span>
                              <span className="vinyl-sticker text-[0.625rem]">
                                {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                              </span>
                              <span>STRICT COHESION</span>
                            </div>
                            <div className="relative h-2 bg-[#D0D4CC] border border-[#090A0D]">
                              <div
                                className="absolute top-1/2 -translate-y-1/2 w-3 h-3 bg-[var(--signal-volt)] border border-[#090A0D]"
                                style={{ left: `calc(${pct}% - 6px)` }}
                              />
                            </div>
                          </div>
                        );
                      })()
                    ) : (
                      LANE_AXIS_GAUGES.map((g) => {
                        const val = solvedLaneWeights[g.key] || 0;
                        const pct = Math.round(((val + 1) / 2) * 100);
                        return (
                          <div key={g.key} className="space-y-1 text-[0.6875rem] tabular-nums">
                            <div className="flex items-center justify-between gap-2 font-semibold text-[#232730]">
                              <span>{g.leftLabel}</span>
                              <span className="vinyl-sticker text-[0.625rem]">
                                {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                              </span>
                              <span>{g.rightLabel}</span>
                            </div>
                            <div className="relative h-2 bg-[#D0D4CC] border border-[#090A0D]">
                              <div
                                className="absolute top-1/2 -translate-y-1/2 w-3 h-3 bg-[var(--signal-volt)] border border-[#090A0D]"
                                style={{ left: `calc(${pct}% - 6px)` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => handleSelectLane(nextLane)}
                      className="action-cell justify-between py-2.5 px-3 text-xs"
                    >
                      <span>CALIBRATE {CALIBRATION_LANE_META[nextLane].shortLabel.toUpperCase()}</span>
                      <span>-&gt;</span>
                    </button>
                    <button
                      type="button"
                      onClick={onClose}
                      className="action-cell action-cell--volt chrome-frame justify-between py-2.5 px-3 text-xs font-semibold"
                    >
                      <span>[✓] APPLY &amp; RE-RANK TODAY</span>
                      <span>-&gt;</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : currentDuel ? (
            <div className="space-y-2.5">
              <div className="text-center text-[0.6875rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                {activeLaneMeta.prompt}
              </div>

              {/* Side-by-Side 2-Col Duel Matrix (Zero Overflow down to 320px) */}
              <div className="grid grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] items-stretch">
                {(
                  [
                    {
                      side: "left",
                      item: currentDuel.left,
                      choice: "left" as const,
                      archChoice: "archive_left" as const,
                      tag: "A",
                    },
                    {
                      side: "right",
                      item: currentDuel.right,
                      choice: "right" as const,
                      archChoice: "archive_right" as const,
                      tag: "B",
                    },
                  ] as const
                ).map(({ side, item, choice, archChoice, tag }) => (
                  <div
                    key={`${activeLane}-${currentDuel.roundIndex}-${side}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleChoice(choice)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleChoice(choice);
                      }
                    }}
                    className="group bg-[var(--bg-panel)] flex flex-col cursor-pointer select-none min-w-0"
                  >
                    <div className="px-2.5 py-1.5 bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] flex items-center justify-between gap-2 text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-primary)] group-hover:bg-[var(--tab-active-bg)] group-hover:text-[var(--tab-active-ink)]">
                      <span>OPTION [{tag}]</span>
                      <span className="tabular-nums">F{item.features.avgFormality.toFixed(1)}</span>
                    </div>

                    <div className="contact-frame border-0 border-b border-[var(--border-grid)]">
                      <div className="contact-frame__rebate">
                        <span className="truncate">FRM {tag} // {item.bucketLabel}</span>
                        <span className="shrink-0">ISO 400</span>
                      </div>
                      <div className="relative aspect-[3/4] max-h-[40dvh] sm:max-h-[44dvh] w-full bg-[#090A0D] overflow-hidden reg-mark">
                        <img
                          src={appendMediaVersion(item.filePath, item.version)}
                          alt={item.title}
                          className="w-full h-full object-cover object-top"
                        />
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openLightbox({
                              src: appendMediaVersion(item.filePath, item.version),
                              alt: item.title,
                              title: item.title,
                              subtitle: `OPTION [${tag}] · ${item.bucketLabel} · F${item.features.avgFormality.toFixed(1)}`,
                              badge: `SYS.CALIBRATE // OPTION [${tag}] INSPECT`,
                              surface: "dark",
                            });
                          }}
                          title={`Zoom Option ${tag}`}
                          className="absolute top-1.5 right-1.5 px-1.5 py-0.5 bg-[#090A0D]/90 border border-[#3B414F] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D] text-[0.625rem] font-bold uppercase text-[#F2F4F0]"
                        >
                          [+]
                        </button>
                      </div>
                    </div>

                    <div className="p-2 sm:p-2.5 flex-1 flex flex-col justify-between gap-1.5 min-w-0">
                      <div className="text-[0.6875rem] sm:text-xs font-medium text-[var(--ink-primary)] line-clamp-2 leading-snug">
                        {item.title}
                      </div>

                      <div className="grid grid-cols-1 gap-1.5">
                        <div className="border border-[var(--border-strong)] bg-[var(--bg-recessed)] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] py-1 px-2 text-center text-[0.625rem] font-semibold uppercase tracking-[0.08em]">
                          PICK [{tag}] -&gt;
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleChoice(archChoice);
                          }}
                          className="action-cell action-cell--crimson w-full justify-center py-1 px-2 text-[0.625rem]"
                        >
                          ARCHIVE [X]
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Bottom Controls Matrix */}
      {!loading && !errorMsg && !result && duels.length > 0 && (
        <footer className="shrink-0 border-t border-[var(--border-grid)] bg-[var(--bg-panel)] px-3 sm:px-5 pt-2.5 pb-safe-nav">
          <div className="max-w-4xl mx-auto flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleChoice("both")}
                className="action-cell flex-1 min-h-[2.375rem] py-1.5 px-2.5 text-xs justify-center"
              >
                LOVE BOTH [+]
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => handleChoice("skip")}
                className="action-cell min-h-[2.375rem] py-1.5 px-2.5 text-xs justify-center"
              >
                SKIP [&gt;&gt;]
              </button>

              <button
                type="button"
                disabled={submitting || cursor === 0}
                onClick={handleUndo}
                title="Undo previous round (Z)"
                className="action-cell min-h-[2.375rem] py-1.5 px-2.5 text-xs justify-center disabled:opacity-40"
              >
                UNDO
              </button>
            </div>

            {decisions.length >= 3 && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submitSession(decisions)}
                className="action-cell action-cell--volt min-h-[2.375rem] px-3.5 py-1.5 text-xs font-semibold shrink-0"
              >
                {submitting ? <HeimdallActionBusy label="SAVING" tone="volt" /> : "APPLY NOW ->"}
              </button>
            )}
          </div>
        </footer>
      )}
    </div>
    </DialogSurface>
  );
}

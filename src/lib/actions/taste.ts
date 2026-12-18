import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { loadAntigravityJobs, markHashCompletedInJobs, syncAntigravityJobs } from "../antigravity/bridge";
import { getClientIp, requireAuthUser } from "../core/auth";
import {
  buildBakeQueueItem,
  clearBakeQueue,
  getBakeQueue,
  queueOutfitForBake,
  removeBakeQueueItem,
} from "../lookbook/bake-queue";
import {
  getDataDir,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  readUserSecretField,
  saveCliProxyApiKey,
  saveConfig,
  saveGeminiApiKey,
  saveGlobalConfig,
} from "../core/config";
import {
  adjustPairwiseAffinity,
  archiveCombination,
  clearAllCalibrationData,
  clearArchivedCombinations,
  clearCalibrationDataForLane,
  commitLookbooksAndDequeueBatch,
  deleteLookbook,
  getAllArchivedCombinations,
  getAllGarments,
  getAllLookbooks,
  getArchivedCombinationFilter,
  getDbRevision,
  getPairwiseAffinityMap,
  getRecentCalibratedPairKeys,
  logOutfitWorn,
  recordCalibrationAffinityDelta,
  recordTasteCalibrationSession,
  recordThermalFeedback,
  restoreArchivedCombination,
  transitionLaundryBatch,
  updateArchivedCombinationReason,
  updateGarmentFields,
} from "../db";
import {
  analyzeClosetUtilizationAndOrphans,
  buildSemanticKey,
  computeOutfitHash,
  computeTwinKeyFromIds,
  packTripCapsule,
  simulatePurchaseUnlock,
} from "../styling/engine";
import { buildTwinCanonicalMap } from "../styling/garment-rules";
import {
  buildCalibrationDuels,
  buildCalibrationOverview,
  buildFormalityCombinationAudit,
  computeArchiveTasteSignals,
  computeLanePoolCounts,
  extractOutfitStyleFeatures,
  solveTasteWeightsFromSession,
} from "../styling/taste-calibrator";
import {
  bucketToCalibrationLane,
  CALIBRATION_LANE_ORDER,
  DEFAULT_LANE_WEIGHTS,
  STYLE_LANE_IDS,
} from "../../shared/taste-lanes";
import type {
  AntigravityBakeJob,
  AuthUser,
  BakeQueueItem,
  CalibrationLaneId,
  ClosetAnalyticsReport,
  DayMode,
  FormalityBucketId,
  Garment,
  OutfitSlots,
  OutfitStyleFeatures,
  StyleLaneId,
  TasteDuelChoice,
  TriptychTripletRecord,
} from "../../types";
import {
  canUseLiveGateway,
  cleanupSupersededLookbookMedia,
  probeImageGateway,
  resolveEffectiveRenderSettings,
} from "../lookbook/generator";
import { evaluateBakeQueuePackEligibility, planBakeQueuePacking } from "../lookbook/triptych-baker";
import { createTraceId, logDebug, logError, logInfo, logWarn, sanitizeTraceId } from "../observability/logger";
import {
  detectImageMagic,
  getMediaStore,
  inferContentType,
  parseImageDimensions,
} from "../core/media-store";
import { isValidSignatureHash, MAX_BAKE_IMAGE_BYTES } from "../antigravity/security";
import { formatOutfitPlusTitle } from "../styling/style-packs";
import { ensureJobSystemReady } from "../jobs/bootstrap";
import {
  enqueueJob,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  resumeJob,
  toPublicJobSummary,
  waitForJob,
} from "../jobs/queue";
import { runWithTenant } from "../core/tenant-context";
import { getFiveDayCommuteForecast } from "../styling/weather";

import { jsonTraced } from "./http";
import type { ActionContext } from "./context";
import {
  collectPriorBackdropIds,
  dispatchAntigravityViaQueue,
  enqueueLiveLookbookRender,
  resolveImgenEngine,
} from "./runtime";


export async function handleTasteActions(ctx: ActionContext): Promise<Response | null> {
  const { auth, body, traceId, started, clientSource, action } = ctx;

    if (action === "start_taste_calibration") {
          const garments = getAllGarments();
          const lookbooks = getAllLookbooks();
          const archived = getAllArchivedCombinations();
          const rawLane = typeof body.lane === "string" ? body.lane : "";
          const bucketFilter = body.bucketFilter ? (String(body.bucketFilter) as FormalityBucketId) : undefined;
          const lane: CalibrationLaneId = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
            ? (rawLane as CalibrationLaneId)
            : bucketFilter
              ? bucketToCalibrationLane(bucketFilter)
              : "office_smart";
          const recentPairs = getRecentCalibratedPairKeys(80, lane);
          const rounds = typeof body.rounds === "number" ? body.rounds : 10;
    
          const duels = buildCalibrationDuels(garments, lookbooks, archived, recentPairs, {
            lane,
            rounds,
          });
          const laneCounts = computeLanePoolCounts(garments, lookbooks, archived);
          const audit = buildFormalityCombinationAudit(garments, lookbooks, archived);
          const sessionId = `cal_${Date.now().toString(36)}_${traceId.slice(-4)}`;
    
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "taste.calibration_started",
            ok: true,
            durationMs: Date.now() - started,
            meta: { sessionId, rounds: duels.length, lane, bucketFilter: bucketFilter || "none" },
          });
    
          return jsonTraced(
            {
              ok: true,
              sessionId,
              lane,
              laneCounts,
              duels,
              audit,
              traceId,
            },
            traceId
          );
        }

    if (action === "submit_taste_calibration") {
          const sessionId = String(body.sessionId || `cal_${Date.now().toString(36)}`);
          const rawLane = typeof body.lane === "string" ? body.lane : "";
          const lane: CalibrationLaneId = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
            ? (rawLane as CalibrationLaneId)
            : "office_smart";
          const decisions = Array.isArray(body.decisions)
            ? (body.decisions as Array<{
                roundIndex: number;
                axisFocus: string;
                leftHash: string;
                rightHash: string;
                choice: TasteDuelChoice;
              }>)
            : [];
          const candidateMeta = (body.candidates || {}) as Record<
            string,
            {
              garmentIds?: string[];
              title?: string;
              semanticKey?: string;
              filePath?: string;
              features?: OutfitStyleFeatures;
            }
          >;
    
          const garments = getAllGarments();
          const calTwinMap = buildTwinCanonicalMap(garments);
          const byId = new Map(garments.map((g) => [g.id, g]));
          const lookbooks = getAllLookbooks();
          const cfg = loadConfig();
    
          // Build feature map and process any archive_left / archive_right decisions first
          const featuresByHash = new Map<string, OutfitStyleFeatures>();
          let newlyArchivedCount = 0;
    
          const resolveCandidatePieces = (hash: string): { garmentIds: string[]; pieces: typeof garments } => {
            const metaIds = candidateMeta[hash]?.garmentIds;
            const lbMatch = lookbooks.find((l) => l.signatureHash === hash);
            const ids = Array.isArray(metaIds) && metaIds.length ? metaIds : lbMatch?.garmentIds || [];
            const pieces = ids.map((id) => byId.get(id)).filter(Boolean) as typeof garments;
            return { garmentIds: ids, pieces };
          };
    
          for (const d of decisions) {
            for (const h of [d.leftHash, d.rightHash]) {
              if (!h || featuresByHash.has(h)) continue;
              if (candidateMeta[h]?.features) {
                featuresByHash.set(h, candidateMeta[h].features!);
              } else {
                const { pieces } = resolveCandidatePieces(h);
                if (pieces.length > 0) {
                  featuresByHash.set(h, extractOutfitStyleFeatures(pieces));
                }
              }
            }
    
            const rejectedHash =
              d.choice === "archive_left"
                ? d.leftHash
                : d.choice === "archive_right"
                  ? d.rightHash
                  : "";
            if (rejectedHash) {
              const { garmentIds } = resolveCandidatePieces(rejectedHash);
              if (garmentIds.length > 0) {
                const meta = candidateMeta[rejectedHash];
                archiveCombination({
                  signatureHash: rejectedHash,
                  twinSignature: computeTwinKeyFromIds(garmentIds, calTwinMap),
                  semanticKey: meta?.semanticKey || "",
                  title: meta?.title || `Calibrator Look #${rejectedHash}`,
                  dayMode: "office_smart",
                  garmentIds,
                  lookbookImage: meta?.filePath || null,
                  reason: "Archived in Taste Calibrator",
                });
                removeBakeQueueItem(rejectedHash);
                newlyArchivedCount += 1;
              }
            }
    
            if (cfg.features.tasteLearning) {
              if (d.choice === "left" || d.choice === "right") {
                const winHash = d.choice === "left" ? d.leftHash : d.rightHash;
                const loseHash = d.choice === "left" ? d.rightHash : d.leftHash;
                const winIds = resolveCandidatePieces(winHash).garmentIds;
                const loseIds = resolveCandidatePieces(loseHash).garmentIds;
                if (winIds.length >= 2) {
                  recordCalibrationAffinityDelta(sessionId, lane, winIds, +0.16);
                }
                if (lane !== "high_low_audit" && loseIds.length >= 2) {
                  recordCalibrationAffinityDelta(sessionId, lane, loseIds, -0.06);
                }
              } else if (d.choice === "archive_left" || d.choice === "archive_right") {
                const rejIds = resolveCandidatePieces(rejectedHash).garmentIds;
                if (rejIds.length >= 2) {
                  recordCalibrationAffinityDelta(sessionId, lane, rejIds, -0.35);
                }
              }
            }
          }
    
          const allArchived = getAllArchivedCombinations();
          const archiveSignals = computeArchiveTasteSignals(garments, allArchived);
          const { profile, archetype, summary } = solveTasteWeightsFromSession(
            decisions,
            featuresByHash,
            cfg.tasteProfile,
            archiveSignals,
            lane
          );
    
          const updatedConfig = saveConfig({ tasteProfile: profile });
          if (decisions.length > 0) {
            recordTasteCalibrationSession(sessionId, decisions, lane);
          }
          const audit = buildFormalityCombinationAudit(garments, lookbooks, allArchived);
          const calibrationOverview = buildCalibrationOverview(garments, lookbooks, allArchived);
    
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "taste.calibration_completed",
            ok: true,
            durationMs: Date.now() - started,
            meta: {
              sessionId,
              lane,
              rounds: decisions.length,
              newlyArchivedCount,
              totalArchived: allArchived.length,
              archetype,
              formalityBias: profile.formalityBias,
              formalityCohesion: profile.formalityCohesion,
              colorBoldness: profile.colorBoldness,
              contrastPreference: profile.contrastPreference,
              patternAppetite: profile.patternAppetite,
              laneWeights: lane !== "high_low_audit" ? profile.lanes?.[lane] : undefined,
            },
          });
    
          return jsonTraced(
            {
              ok: true,
              lane,
              tasteProfile: updatedConfig.tasteProfile,
              archetype,
              summary,
              newlyArchivedCount,
              archivedCombinations: allArchived,
              audit,
              calibrationOverview,
              traceId,
            },
            traceId
          );
        }

    if (action === "reset_taste_calibration") {
          const current = loadConfig();
          const rawLane = typeof body.lane === "string" ? body.lane : "";
          const laneToReset = CALIBRATION_LANE_ORDER.includes(rawLane as CalibrationLaneId)
            ? (rawLane as CalibrationLaneId)
            : undefined;
    
          const garments = getAllGarments();
          const lookbooks = getAllLookbooks();
          const archived = getAllArchivedCombinations();
    
          let dbCleared: Record<string, number> = {};
          let resetProfile;
    
          if (laneToReset === "high_low_audit") {
            dbCleared = clearCalibrationDataForLane("high_low_audit");
            const nextLanes = { ...(current.tasteProfile.lanes || {}) };
            const anyLaneCalibrated = STYLE_LANE_IDS.some((id) => Boolean(nextLanes[id]?.calibrated));
            const remainingRounds = STYLE_LANE_IDS.reduce(
              (sum, id) => sum + (nextLanes[id]?.roundsCompleted || 0),
              0
            );
            resetProfile = {
              ...current.tasteProfile,
              formalityCohesion: 0,
              cohesionCalibrated: false,
              calibrated: anyLaneCalibrated,
              roundsCompleted: remainingRounds,
            };
          } else if (laneToReset) {
            const styleLane = laneToReset as StyleLaneId;
            dbCleared = clearCalibrationDataForLane(styleLane);
            const nextLanes = {
              ...(current.tasteProfile.lanes || {}),
              [styleLane]: { ...DEFAULT_LANE_WEIGHTS },
            };
            const anyOtherCalibrated =
              STYLE_LANE_IDS.some((id) => id !== styleLane && Boolean(nextLanes[id]?.calibrated)) ||
              Boolean(current.tasteProfile.cohesionCalibrated) ||
              current.tasteProfile.formalityCohesion !== 0;
            const postOverview = buildCalibrationOverview(garments, lookbooks, archived);
            const remainingRounds =
              STYLE_LANE_IDS.reduce((sum, id) => sum + (nextLanes[id]?.roundsCompleted || 0), 0) +
              postOverview.lanes.high_low_audit.meaningfulSwipes;
            resetProfile = {
              ...current.tasteProfile,
              lanes: nextLanes,
              calibrated: anyOtherCalibrated,
              roundsCompleted: remainingRounds,
            };
          } else {
            dbCleared = clearAllCalibrationData();
            resetProfile = {
              calibrated: false,
              cohesionCalibrated: false,
              calibratedAt: null,
              roundsCompleted: 0,
              dismissedPrompt: false,
              includeArchiveSignals: current.tasteProfile.includeArchiveSignals,
              formalityBias: 0,
              formalityCohesion: 0,
              colorBoldness: 0,
              contrastPreference: 0,
              patternAppetite: 0,
              lanes: {},
            };
          }
    
          const updatedConfig = saveConfig({ tasteProfile: resetProfile });
          const audit = buildFormalityCombinationAudit(garments, lookbooks, archived);
          const calibrationOverview = buildCalibrationOverview(garments, lookbooks, archived);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "taste.calibration_reset",
            ok: true,
            durationMs: Date.now() - started,
            meta: { lane: laneToReset || "all", ...dbCleared },
          });
          return jsonTraced(
            {
              ok: true,
              lane: laneToReset || "all",
              tasteProfile: updatedConfig.tasteProfile,
              audit,
              calibrationOverview,
              cleared: dbCleared,
              traceId,
            },
            traceId
          );
        }

    if (action === "dismiss_taste_calibrator_prompt") {
          const current = loadConfig();
          const updatedConfig = saveConfig({
            tasteProfile: { ...current.tasteProfile, dismissedPrompt: true },
          });
          return jsonTraced({ ok: true, tasteProfile: updatedConfig.tasteProfile, traceId }, traceId);
        }

  return null;
}

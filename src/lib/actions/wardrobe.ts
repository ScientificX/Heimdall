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
import { buildSemanticKey, computeOutfitHash, computeTwinKeyFromIds } from "../styling/engine";
import { analyzeClosetUtilizationAndOrphans } from "../styling/analytics";
import { packTripCapsule, simulatePurchaseUnlock } from "../styling/planners";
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
  AppConfig,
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
import { getGlobalMap } from "../styling/solve-cache";
import { getFiveDayCommuteForecast } from "../styling/weather";

import { jsonTraced } from "./http";
import type { ActionContext } from "./context";
import {
  collectPriorBackdropIds,
  dispatchAntigravityViaQueue,
  enqueueLiveLookbookRender,
  resolveImgenEngine,
} from "./runtime";

const ANALYTICS_CACHE_KEY = "__heimdallAnalyticsCache";
const ANALYTICS_INFLIGHT_KEY = "__heimdallAnalyticsInflight";
const ANALYTICS_CACHE_MAX = 16;

function buildAnalyticsTasteKey(config: AppConfig): string {
  const tp = config.tasteProfile;
  const lanesKey = STYLE_LANE_IDS.map((k) => {
    const l = tp.lanes?.[k];
    return l
      ? `${k}:${l.calibrated ? 1 : 0}:${l.formalityBias}:${l.colorBoldness}:${l.contrastPreference}:${l.patternAppetite}`
      : `${k}:0`;
  }).join("|");
  const tasteKey = `${tp.calibrated ? 1 : 0}:${tp.cohesionCalibrated ? 1 : 0}:${tp.includeArchiveSignals ? 1 : 0}:${tp.formalityBias}:${tp.formalityCohesion}:${tp.colorBoldness}:${tp.contrastPreference}:${tp.patternAppetite}:${lanesKey}`;
  return `${config.userProfile.stylePack}:${config.features.includeIncomingOrders ? 1 : 0}:${config.features.wishlistPreview ? 1 : 0}:${config.features.liveLookbookGeneration ? 1 : 0}:${config.features.tasteLearning ? 1 : 0}:${config.location.city}:${config.location.thermalOffsetC}:${config.location.officeTempC}:${tasteKey}`;
}

export async function handleWardrobeActions(ctx: ActionContext): Promise<Response | null> {
  const { auth, body, traceId, started, clientSource, action } = ctx;

    if (action === "wear_outfit") {
          const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
          const dayMode = body.dayMode || "office_smart";
          const signatureHash = String(body.signatureHash || "manual");
          const briefWearOnly = Boolean(body.briefWearOnly);
          logOutfitWorn(garmentIds, dayMode, signatureHash, briefWearOnly);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "outfit.worn",
            ok: true,
            durationMs: Date.now() - started,
            signatureHash,
            meta: { dayMode, briefWearOnly, pieceCount: garmentIds.length, clientSource },
          });
          return jsonTraced({ ok: true, traceId }, traceId);
        }

    if (action === "skip_outfit") {
          const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
          adjustPairwiseAffinity(garmentIds, -0.25);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "taste.skip",
            ok: true,
            durationMs: Date.now() - started,
            meta: { pieceCount: garmentIds.length },
          });
          return jsonTraced({ ok: true, traceId }, traceId);
        }

    if (action === "boost_outfit") {
          const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
          adjustPairwiseAffinity(garmentIds, +0.35);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "taste.boost",
            ok: true,
            durationMs: Date.now() - started,
            meta: { pieceCount: garmentIds.length },
          });
          return jsonTraced({ ok: true, traceId }, traceId);
        }

    if (action === "thermal_feedback") {
          const nextOffset = recordThermalFeedback(body.feedback);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "thermal.feedback",
            ok: true,
            durationMs: Date.now() - started,
            meta: { feedback: body.feedback, nextOffset },
          });
          return jsonTraced({ ok: true, thermalOffsetC: nextOffset, traceId }, traceId);
        }

    if (action === "laundry_batch") {
          const garmentIds = Array.isArray(body.garmentIds) ? body.garmentIds : [];
          transitionLaundryBatch(garmentIds, body.laundryAction);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "laundry.batch",
            ok: true,
            durationMs: Date.now() - started,
            meta: { laundryAction: body.laundryAction, count: garmentIds.length },
          });
          return jsonTraced({ ok: true, traceId }, traceId);
        }

    if (action === "update_garment") {
          updateGarmentFields(body.id, body.patch || {});
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "garment.updated",
            ok: true,
            durationMs: Date.now() - started,
            meta: { id: body.id, fields: Object.keys(body.patch || {}) },
          });
          return jsonTraced({ ok: true, traceId }, traceId);
        }

    if (action === "archive_combination") {
          const all = getAllGarments();
          const byId = new Map(all.map((g) => [g.id, g]));
          const twinMap = buildTwinCanonicalMap(all);
          const ids = body.slotIds || {};
    
          let signatureHash = "";
          let semanticKey = "";
          let title = "";
          let garmentIds: string[] = [];
          let twinSignature = "";
    
          const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
          const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
          const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
          const isOnePiece = baseTop?.category === "dress_jumpsuit";
    
          if (baseTop && (trousers || isOnePiece) && footwear) {
            const slots: OutfitSlots = {
              baseTop,
              midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
              blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
              outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
              trousers: isOnePiece ? null : trousers,
              footwear,
            };
            signatureHash = computeOutfitHash(slots);
            semanticKey = buildSemanticKey(slots);
            garmentIds = [
              slots.outerwear,
              slots.blazer,
              slots.midLayer,
              slots.baseTop,
              slots.trousers,
              slots.footwear,
            ]
              .filter(Boolean)
              .map((g) => g!.id);
            twinSignature = computeTwinKeyFromIds(garmentIds, twinMap);
            title = [
              slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name,
              slots.baseTop.name,
              slots.trousers?.name || slots.footwear.name,
            ]
              .filter(Boolean)
              .join(" + ");
          } else {
            signatureHash = String(body.signatureHash || "").trim();
            garmentIds = Array.isArray(body.garmentIds)
              ? body.garmentIds.map((x: unknown) => String(x)).filter(Boolean)
              : [];
            if (!signatureHash || garmentIds.length === 0) {
              return NextResponse.json(
                { ok: false, reason: "Missing outfit slots or signature/garmentIds to archive." },
                { status: 400 }
              );
            }
            semanticKey = String(body.semanticKey || "");
            twinSignature = computeTwinKeyFromIds(garmentIds, twinMap);
            title =
              String(body.title || "").trim() ||
              garmentIds
                .slice(0, 3)
                .map((gid) => byId.get(gid)?.name || gid)
                .join(" + ");
          }
    
          const archived = archiveCombination({
            signatureHash,
            twinSignature,
            semanticKey,
            title,
            dayMode: body.dayMode || "office_smart",
            garmentIds,
            lookbookImage: body.lookbookImage ? String(body.lookbookImage) : null,
            reason: String(body.reason || "").trim().slice(0, 140),
          });
          removeBakeQueueItem(signatureHash);
    
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "combination.archived",
            ok: true,
            durationMs: Date.now() - started,
            signatureHash,
            meta: { title, reason: archived.reason || undefined },
          });
    
          return jsonTraced(
            {
              ok: true,
              archived,
              archivedCombinations: getAllArchivedCombinations(),
              bakeQueue: getBakeQueue(),
              traceId,
            },
            traceId
          );
        }

    if (action === "restore_archived_combination") {
          if (body.clearAll) {
            clearArchivedCombinations();
          } else if (body.signatureHash) {
            restoreArchivedCombination(String(body.signatureHash));
          } else {
            return jsonTraced({ ok: false, reason: "Missing signatureHash", traceId }, traceId, 400);
          }
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: body.clearAll ? "combination.archived_cleared" : "combination.restored",
            ok: true,
            durationMs: Date.now() - started,
            signatureHash: body.signatureHash ? String(body.signatureHash) : undefined,
          });
          return jsonTraced(
            {
              ok: true,
              archivedCombinations: getAllArchivedCombinations(),
              traceId,
            },
            traceId
          );
        }

    if (action === "update_archived_reason") {
          const signatureHash = String(body.signatureHash || "").trim();
          if (!signatureHash) {
            return jsonTraced({ ok: false, reason: "Missing signatureHash", traceId }, traceId, 400);
          }
          const reason = String(body.reason || "").trim().slice(0, 140);
          updateArchivedCombinationReason(signatureHash, reason);
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "combination.reason_updated",
            ok: true,
            durationMs: Date.now() - started,
            signatureHash,
            meta: { reason },
          });
          return jsonTraced(
            {
              ok: true,
              archivedCombinations: getAllArchivedCombinations(),
              traceId,
            },
            traceId
          );
        }

    if (action === "pack_trip") {
          const garments = getAllGarments();
          const affinity = getPairwiseAffinityMap();
          const lookbooks = getAllLookbooks();
          const archivedFilter = getArchivedCombinationFilter();
          const plan = packTripCapsule(garments, body.days || [], affinity, lookbooks, archivedFilter);
          return NextResponse.json({ ok: true, plan });
        }

    if (action === "closet_analytics") {
          const cfg = loadConfig();
          const rev = getDbRevision();
          const archivedFilter = getArchivedCombinationFilter();
          const key = `${auth.user.id}|${rev}|${buildAnalyticsTasteKey(cfg)}|${archivedFilter.hashes.size}`;
          const analyticsCache = getGlobalMap<ClosetAnalyticsReport>(ANALYTICS_CACHE_KEY);
          const analyticsInflight = getGlobalMap<Promise<ClosetAnalyticsReport>>(ANALYTICS_INFLIGHT_KEY);
          let report = analyticsCache.get(key);
          if (report) {
            analyticsCache.delete(key);
            analyticsCache.set(key, report);
          } else {
            const pending = analyticsInflight.get(key);
            if (pending) {
              report = await pending;
            } else {
              const promise = (async () => {
                const garments = getAllGarments();
                const forecasts = await getFiveDayCommuteForecast();
                const affinity = getPairwiseAffinityMap();
                const lookbooks = getAllLookbooks();
                const computed = analyzeClosetUtilizationAndOrphans(
                  garments,
                  forecasts[0],
                  affinity,
                  lookbooks,
                  archivedFilter
                );
                if (analyticsCache.size >= ANALYTICS_CACHE_MAX) {
                  const oldest = analyticsCache.keys().next().value;
                  if (oldest !== undefined) analyticsCache.delete(oldest);
                }
                analyticsCache.set(key, computed);
                return computed;
              })();
              analyticsInflight.set(key, promise);
              try {
                report = await promise;
              } finally {
                analyticsInflight.delete(key);
              }
            }
          }
          return jsonTraced({ ok: true, analytics: report, traceId }, traceId);
        }

    if (action === "simulate_purchase") {
          if (!body.candidate || typeof body.candidate !== "object" || Array.isArray(body.candidate)) {
            return jsonTraced({ ok: false, error: "candidate object is required", traceId }, traceId, 400);
          }
          const garments = getAllGarments();
          const forecasts = await getFiveDayCommuteForecast();
          const affinity = getPairwiseAffinityMap();
          const lookbooks = getAllLookbooks();
          const sim = simulatePurchaseUnlock(garments, body.candidate, forecasts[0], affinity, lookbooks);
          return jsonTraced({ ok: true, simulation: sim, traceId }, traceId);
        }


    if (action === "mark_incoming_delivered" || action === "mark_ct_delivered") {
          const all = getAllGarments().filter((g) => g.status === "incoming");
          for (const g of all) {
            updateGarmentFields(g.id, { status: "owned" });
          }
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "garment.incoming_delivered",
            ok: true,
            durationMs: Date.now() - started,
            meta: { count: all.length, action },
          });
          return jsonTraced({ ok: true, count: all.length, traceId }, traceId);
        }
  return null;
}

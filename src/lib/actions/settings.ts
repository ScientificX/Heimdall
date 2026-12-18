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


export async function handleSettingsActions(ctx: ActionContext): Promise<Response | null> {
  const { auth, body, traceId, started, clientSource, action } = ctx;

    if (action === "update_config") {
          const rawPatch = (body.configPatch || {}) as Record<string, unknown>;
          const patch: Record<string, unknown> = { ...rawPatch };
    
          // referencePhotoPath is exclusively managed by /api/profile/photo
          if (patch.userProfile && typeof patch.userProfile === "object") {
            const cleanProfile = { ...(patch.userProfile as Record<string, unknown>) };
            delete cleanProfile.referencePhotoPath;
            patch.userProfile = cleanProfile;
          }
    
          if (auth.user.role !== "admin") {
            delete patch.logging;
            if (patch.integrations && typeof patch.integrations === "object") {
              const curCfg = loadConfig();
              const globalCfg = isMultiUserInitialized() ? loadGlobalConfig() : null;
              const cleanInteg = { ...(patch.integrations as Record<string, unknown>) };
              if (cleanInteg.directImgenMode === "antigravity_direct") {
                cleanInteg.directImgenMode = "live_gateway";
              }
              if (cleanInteg.imageGen && typeof cleanInteg.imageGen === "object") {
                const reqImg = cleanInteg.imageGen as Record<string, unknown>;
                const nextImg: Record<string, unknown> = {
                  ...curCfg.integrations.imageGen,
                  provider: "gemini_direct",
                  baseUrl: "",
                  protocol: "gemini_v1beta",
                };
                if (typeof reqImg.model === "string" && reqImg.model.trim()) {
                  const requestedModel = reqImg.model.trim();
                  const byokAllowed = !globalCfg || globalCfg.policies.allowUserByok;
                  const hasByok =
                    byokAllowed && Boolean(readUserSecretField("geminiApiKey", auth.user.slug));
                  const allowedByPolicy =
                    !globalCfg ||
                    (globalCfg.policies.allowUserModelSelection &&
                      globalCfg.policies.allowedSharedModels.includes(requestedModel));
                  if (hasByok || allowedByPolicy) {
                    nextImg.model = requestedModel;
                  }
                }
                cleanInteg.imageGen = nextImg;
              }
              patch.integrations = cleanInteg;
            }
          }
    
          const updated = saveConfig(patch);
          if (
            auth.user.role === "admin" &&
            isMultiUserInitialized() &&
            patch.logging &&
            typeof patch.logging === "object"
          ) {
            saveGlobalConfig({ logging: updated.logging });
          }
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "config.updated",
            ok: true,
            durationMs: Date.now() - started,
            meta: { sections: Object.keys(patch) },
          });
          return jsonTraced({ ok: true, config: updated, traceId }, traceId);
        }

    if (action === "save_api_key") {
          const keyType = body.keyType === "cli_proxy" ? "cli_proxy" : "gemini";
          const multi = isMultiUserInitialized();
          if (auth.user.role !== "admin" && multi) {
            if (!loadGlobalConfig().policies.allowUserByok) {
              return jsonTraced(
                { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
                traceId,
                403
              );
            }
            if (keyType === "cli_proxy") {
              return jsonTraced(
                { ok: false, error: "Personal BYOK supports Official Gemini API keys only.", traceId },
                traceId,
                403
              );
            }
          }
          if (typeof body.apiKey !== "string") {
            return jsonTraced({ ok: false, error: "apiKey string is required", traceId }, traceId, 400);
          }
          const scope: "user" | "system" =
            body.scope === "system" && auth.user.role === "admin" ? "system" : "user";
          const hasValue = Boolean(body.apiKey.trim());
          if (keyType === "cli_proxy") {
            saveCliProxyApiKey(body.apiKey, scope);
          } else {
            saveGeminiApiKey(body.apiKey, scope);
          }
          logInfo({
            traceId,
            category: "wardrobe.mutations",
            event: "secrets.api_key_updated",
            ok: true,
            durationMs: Date.now() - started,
            meta: { keyType, scope, operation: hasValue ? "set" : "cleared" },
          });
          return jsonTraced({ ok: true, scope, traceId }, traceId);
        }

    if (action === "probe_image_gateway") {
          if (auth.user.role !== "admin") {
            if (isMultiUserInitialized() && !loadGlobalConfig().policies.allowUserByok) {
              return jsonTraced(
                { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
                traceId,
                403
              );
            }
            if (
              body.override?.provider === "cli_proxy_api" ||
              (typeof body.override?.baseUrl === "string" && body.override.baseUrl.trim() !== "")
            ) {
              return jsonTraced(
                { ok: false, error: "Custom gateway endpoints are restricted to administrators.", traceId },
                traceId,
                403
              );
            }
            const probe = await probeImageGateway(undefined, traceId, { onlyByokGemini: true });
            return jsonTraced({ ...probe, traceId }, traceId, probe.ok ? 200 : 400);
          }
          if (body.scope === "user") {
            if (isMultiUserInitialized() && !loadGlobalConfig().policies.allowUserByok) {
              return jsonTraced(
                { ok: false, error: "Personal BYOK keys are disabled by the administrator.", traceId },
                traceId,
                403
              );
            }
            const probe = await probeImageGateway(undefined, traceId, { onlyByokGemini: true });
            return jsonTraced({ ...probe, traceId }, traceId, probe.ok ? 200 : 400);
          }
          const probe = await probeImageGateway(body.override, traceId, {
            useGlobalConfig: isMultiUserInitialized(),
          });
          return jsonTraced({ ...probe, traceId }, traceId);
        }

  return null;
}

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


export async function handleLookbookActions(ctx: ActionContext): Promise<Response | null> {
  const { auth, body, traceId, started, clientSource, action } = ctx;

    if (action === "delete_lookbook") {
          const lookbookId =
            body.lookbookId !== undefined && body.lookbookId !== null
              ? String(body.lookbookId).trim()
              : "";
          const signatureHash =
            body.signatureHash !== undefined && body.signatureHash !== null
              ? String(body.signatureHash).trim()
              : "";
    
          if (lookbookId && !/^[a-zA-Z0-9_-]{2,96}$/.test(lookbookId)) {
            return jsonTraced({ ok: false, reason: "Invalid lookbookId.", traceId }, traceId, 400);
          }
          if (signatureHash && !isValidSignatureHash(signatureHash)) {
            return jsonTraced({ ok: false, reason: "Invalid signatureHash.", traceId }, traceId, 400);
          }
          if (!lookbookId && !signatureHash) {
            return jsonTraced(
              { ok: false, reason: "lookbookId or signatureHash is required.", traceId },
              traceId,
              400
            );
          }
    
          const { deletedIds, deletedFilePaths } = deleteLookbook({
            id: lookbookId || undefined,
            signatureHash: signatureHash || undefined,
          });
          if (deletedIds.length === 0) {
            return jsonTraced({ ok: false, reason: "Lookbook not found.", traceId }, traceId, 404);
          }
    
          await cleanupSupersededLookbookMedia(auth.user.slug, deletedFilePaths, traceId);
    
          logInfo({
            traceId,
            category: "imgen.gateway",
            event: "lookbook.deleted",
            ok: true,
            signatureHash: signatureHash || undefined,
            meta: {
              deletedIds,
              deletedFilesCount: deletedFilePaths.length,
            },
          });
    
          return jsonTraced(
            {
              ok: true,
              deletedIds,
              lookbooksCount: getAllLookbooks().length,
              traceId,
            },
            traceId
          );
        }

    if (action === "ingest_baked_lookbook") {
          if (auth.user.role !== "admin") {
            return jsonTraced(
              { ok: false, reason: "Antigravity Bridge is restricted to admin users.", traceId },
              traceId,
              403
            );
          }
          const signatureHash = String(body.signatureHash || "").trim();
          const semanticKey = String(body.semanticKey || "").trim();
          const title = String(body.title || "").trim() || `Look #${signatureHash}`;
          const fileName = String(body.fileName || "").trim();
          const garmentIds = Array.isArray(body.garmentIds)
            ? body.garmentIds.map((g: unknown) => String(g).trim()).filter(Boolean)
            : [];
    
          if (!isValidSignatureHash(signatureHash)) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              error: "Invalid or missing signatureHash.",
            });
            return jsonTraced(
              { ok: false, reason: "Invalid or missing signatureHash.", traceId },
              traceId,
              400
            );
          }
          if (!/^[a-zA-Z0-9_-]+\.(webp|png|jpg|jpeg)$/i.test(fileName)) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              signatureHash,
              error: "Invalid lookbook fileName.",
              meta: { fileName },
            });
            return jsonTraced(
              { ok: false, reason: "Invalid lookbook fileName.", traceId },
              traceId,
              400
            );
          }
          const lookbooksDir = path.resolve(getDataDir(), "lookbooks");
          const absFile = path.resolve(lookbooksDir, fileName);
          if (!absFile.startsWith(lookbooksDir + path.sep) || !fs.existsSync(absFile)) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              signatureHash,
              error: "Lookbook image file not found on disk.",
              meta: { fileName },
            });
            return jsonTraced(
              { ok: false, reason: "Lookbook image file not found on disk.", traceId },
              traceId,
              400
            );
          }
          const fileStat = fs.lstatSync(absFile);
          if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              signatureHash,
              error: "Symlinks and non-regular files are forbidden.",
              meta: { fileName },
            });
            return jsonTraced(
              { ok: false, reason: "Lookbook path must be a non-symlink regular file.", traceId },
              traceId,
              400
            );
          }
          const fileBytes = fileStat.size;
          if (fileBytes < 4096 || fileBytes > MAX_BAKE_IMAGE_BYTES) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              signatureHash,
              error: "Lookbook image file size out of allowed bounds.",
              meta: { fileName, fileBytes },
            });
            return jsonTraced(
              { ok: false, reason: "Lookbook image file size out of allowed bounds.", traceId },
              traceId,
              400
            );
          }
          const fileBuf = fs.readFileSync(absFile);
          if (!detectImageMagic(fileBuf)) {
            logWarn({
              traceId,
              category: "antigravity.bridge",
              event: "ingest.rejected",
              ok: false,
              signatureHash,
              error: "Lookbook file failed image magic-byte validation.",
              meta: { fileName, fileBytes },
            });
            return jsonTraced(
              { ok: false, reason: "Lookbook file failed image magic-byte validation.", traceId },
              traceId,
              400
            );
          }
          const store = getMediaStore();
          if (store.driver === "r2") {
            await store.putObject(
              auth.user.slug,
              `lookbooks/${fileName}`,
              fileBuf,
              inferContentType(fileName)
            );
          }
    
          const dims = parseImageDimensions(fileBuf);
          const entry = {
            id: `bake_${signatureHash}`,
            signatureHash,
            semanticKey,
            filePath: `/api/media/lookbooks/${fileName}`,
            title,
            garmentIds,
            createdAt: new Date().toISOString(),
            renderMeta: {
              source: "antigravity" as const,
              ...(dims ? { rawWidth: dims.width, rawHeight: dims.height } : {}),
              degraded: false,
            },
          };
    
          const { supersededFilePaths } = commitLookbooksAndDequeueBatch([entry], [signatureHash], {
            replaceMatching: true,
          });
          if (supersededFilePaths.length > 0) {
            await cleanupSupersededLookbookMedia(auth.user.slug, supersededFilePaths, traceId);
          }
          markHashCompletedInJobs(signatureHash, traceId);
    
          logInfo({
            traceId,
            category: "antigravity.bridge",
            event: "ingest.complete",
            ok: true,
            durationMs: Date.now() - started,
            signatureHash,
            meta: {
              filePath: entry.filePath,
              fileName,
              fileBytes,
              semanticKey,
              garmentCount: garmentIds.length,
              ingestSource: "http_api",
            },
          });
    
          return jsonTraced(
            {
              ok: true,
              filePath: entry.filePath,
              lookbooksCount: getAllLookbooks().length,
              traceId,
            },
            traceId
          );
        }

    if (action === "poll_antigravity_jobs") {
          if (auth.user.role !== "admin") {
            return jsonTraced(
              { ok: false, reason: "Antigravity Bridge is restricted to admin users.", traceId },
              traceId,
              403
            );
          }
          const { jobs, activeHashes } = await syncAntigravityJobs(traceId);
          logDebug({
            traceId,
            category: "antigravity.bridge",
            event: "jobs.polled",
            ok: true,
            durationMs: Date.now() - started,
            meta: {
              activeCount: activeHashes.length,
              jobsCount: jobs.length,
              runningJobs: jobs
                .filter((j) => j.status === "running")
                .map((j) => ({ jobId: j.jobId, runState: j.runState })),
            },
          });
          return jsonTraced(
            {
              ok: true,
              jobs,
              activeHashes,
              bakeQueue: getBakeQueue(),
              lookbooksCount: getAllLookbooks().length,
              traceId,
            },
            traceId
          );
        }

  return null;
}

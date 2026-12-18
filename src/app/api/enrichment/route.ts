import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, requireAuthUser } from "@/lib/auth";
import { isMultiUserInitialized, loadConfig, loadGlobalConfig } from "@/lib/config";
import { getGarmentById } from "@/lib/db";
import { checkEnrichmentWorkerHealth } from "@/lib/enrichment-client";
import {
  createEnrichmentBatchRecord,
  deleteEnrichmentJob,
  getEnrichmentBatchTaggingDone,
  getEnrichmentJob,
  listEnrichmentJobs,
  updateEnrichmentBatchMeta,
  updateEnrichmentItem,
  type UploadSpoolManifest,
} from "@/lib/enrichment-jobs";
import { registerDefaultJobHandlers } from "@/lib/job-handlers";
import {
  assertSpoolBudget,
  cleanupSpoolDir,
  enqueueJob,
  ensureJobSchedulerStarted,
  findLatestJobByIdempotencyKey,
  findMissingSpoolPaths,
  generateJobId,
  getUploadSpoolDir,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  resumeJob,
  toPublicJobSummary,
  toSpoolRelPath,
  waitForJob,
} from "@/lib/job-queue";
import { logError, logInfo, sanitizeTraceId } from "@/lib/logger";
import { detectImageMagic, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/media-store";
import {
  enqueueScopedRetagItems,
  getVisionRetagQueue,
  removeRetagQueueItems,
} from "@/lib/retag-queue";
import { runWithTenant } from "@/lib/tenant-context";
import type { EnrichmentSegmentationMethod, Garment, VisionRetagScope } from "@/lib/types";

function getMaxZipUploadBytes(): { bytes: number; mb: number } {
  const mb = isMultiUserInitialized()
    ? loadGlobalConfig().enrichment.maxZipMb || 95
    : 95;
  return { bytes: mb * 1024 * 1024, mb };
}

const MAX_BATCH_IMAGES = 60;
const MAX_BATCH_RAW_BYTES = 300 * 1024 * 1024;

function isZipMagic(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
  );
}

function jsonTraced(data: unknown, traceId: string, status = 200, extraHeaders?: Record<string, string>) {
  return NextResponse.json(data, {
    status,
    headers: {
      "X-Heimdall-Trace-Id": traceId,
      ...(extraHeaders || {}),
    },
  });
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
  return runWithTenant(auth.user, async () => {
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();

    const [workerHealth, jobs] = await Promise.all([
      checkEnrichmentWorkerHealth(),
      Promise.resolve(listEnrichmentJobs()),
    ]);
    const maxZip = getMaxZipUploadBytes();
    const retagQueue = getVisionRetagQueue(auth.user.slug);
    const safeWorkerHealth =
      auth.user.role === "admin"
        ? workerHealth
        : { ...workerHealth, workerUrl: undefined };

    return jsonTraced(
      {
        ok: true,
        workerHealth: safeWorkerHealth,
        maxZipMb: maxZip.mb,
        jobs,
        retagQueue,
        traceId,
      },
      traceId
    );
  });
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));

  return runWithTenant(auth.user, async () => {
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();
    const contentType = req.headers.get("content-type") || "";

    try {
      if (contentType.includes("multipart/form-data")) {
        const ip = getClientIp(req);
        const rl = checkRateLimit("enrichment_upload", `${auth.user.id}:${ip}`, 10, 60_000);
        if (!rl.allowed) {
          return jsonTraced(
            {
              ok: false,
              error: `Too many enrichment upload requests. Retry in ${rl.retryAfterSec}s.`,
              traceId,
            },
            traceId,
            429,
            { "Retry-After": String(rl.retryAfterSec) }
          );
        }

        const maxZip = getMaxZipUploadBytes();
        const maxMultipartBytes = Math.max(maxZip.bytes, MAX_BATCH_RAW_BYTES) + 2 * 1024 * 1024;
        const contentLength = Number(req.headers.get("content-length") || "0");
        if (Number.isFinite(contentLength) && contentLength > maxMultipartBytes) {
          return jsonTraced(
            {
              ok: false,
              error: "Upload payload exceeds 300 MB batch upload limit",
              traceId,
            },
            traceId,
            413
          );
        }

        const form = await req.formData();
        const zipEntry = form.get("zip") as File | null;
        const fileEntries = form
          .getAll("files")
          .filter((x): x is File => typeof File !== "undefined" && x instanceof File && x.size > 0);
        const enableVlm = form.get("enableVlm") !== "0" && form.get("enableVlm") !== "false";
        const rawMethod = String(form.get("segMethod") || "auto");
        const segMethod: EnrichmentSegmentationMethod =
          rawMethod === "oklab" || rawMethod === "onnx" ? rawMethod : "auto";
        const sync = form.get("sync") === "1" || form.get("sync") === "true";

        if (zipEntry && zipEntry.size > 0) {
          if (zipEntry.size > maxZip.bytes) {
            return jsonTraced(
              {
                ok: false,
                error: `ZIP archive exceeds ${maxZip.mb} MB limit (split into 2 batches if larger)`,
                traceId,
              },
              traceId,
              413
            );
          }
          const zipBuf = Buffer.from(await zipEntry.arrayBuffer());
          if (zipBuf.length > maxZip.bytes) {
            return jsonTraced(
              {
                ok: false,
                error: `ZIP archive exceeds ${maxZip.mb} MB limit (split into 2 batches if larger)`,
                traceId,
              },
              traceId,
              413
            );
          }
          if (!isZipMagic(zipBuf)) {
            return jsonTraced(
              { ok: false, error: "Uploaded ZIP file has invalid ZIP signature", traceId },
              traceId,
              400
            );
          }

          assertSpoolBudget(zipBuf.length);
          const queueJobId = generateJobId();
          const spoolDir = getUploadSpoolDir(queueJobId);
          let createdBatchId: string | null = null;
          try {
            fs.mkdirSync(spoolDir, { recursive: true });
            const zipAbs = path.join(spoolDir, "batch.zip");
            fs.writeFileSync(zipAbs, zipBuf);
            const zipRel = toSpoolRelPath(zipAbs);
            const manifest: UploadSpoolManifest = {
              kind: "zip",
              zip: { name: zipEntry.name || "batch.zip", relPath: zipRel },
            };
            const manifestAbs = path.join(spoolDir, "manifest.json");
            fs.writeFileSync(manifestAbs, JSON.stringify(manifest), "utf8");
            const manifestRel = toSpoolRelPath(manifestAbs);

            const cfg = loadConfig(auth.user.slug);
            const batch = createEnrichmentBatchRecord({
              userSlug: auth.user.slug,
              stylePack: cfg.userProfile.stylePack || "menswear",
              status: "queued",
              stageLabel: "Queued for photo normalization...",
              enableVlmTagging: enableVlm,
              segMethod,
              totalItems: 0,
            });
            createdBatchId = batch.jobId;

            const { job: queueJob } = enqueueJob({
              id: queueJobId,
              user: auth.user,
              type: "enrichment.import",
              pool: "cv_sidecar",
              stage: "normalize",
              priority: 50,
              maxAttempts: 2,
              idempotencyKey: `enr-import:${batch.jobId}`,
              payload: { batchId: batch.jobId },
              checkpoint: {
                batchId: batch.jobId,
                uploadSpool: { manifestRelPath: manifestRel, fileRelPaths: [zipRel] },
              },
              progressTotal: 1,
              progressLabel: "Queued for photo normalization...",
              traceId,
            });

            if (sync) {
              const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
              const finalBatch = getEnrichmentJob(batch.jobId);
              if (done.status === "failed") {
                return jsonTraced(
                  {
                    ok: false,
                    error: done.errorMessage || finalBatch?.error || "Enrichment failed",
                    job: finalBatch,
                    queueJob: toPublicJobSummary(done),
                    traceId,
                  },
                  traceId,
                  done.errorCode === "NORMALIZE_INVALID_INPUT" ? 400 : 500
                );
              }
              return jsonTraced(
                {
                  ok: true,
                  job: finalBatch,
                  queueJob: toPublicJobSummary(done),
                  traceId,
                },
                traceId,
                200
              );
            }

            return jsonTraced(
              {
                ok: true,
                async: true,
                job: batch,
                queueJob: toPublicJobSummary(queueJob),
                traceId,
              },
              traceId,
              202
            );
          } catch (err) {
            cleanupSpoolDir(queueJobId, "uploads");
            if (createdBatchId && !(err instanceof JobWaitTimeoutError)) {
              await deleteEnrichmentJob(auth.user, createdBatchId).catch(() => {});
            }
            throw err;
          }
        }

        if (fileEntries.length === 0) {
          return jsonTraced(
            { ok: false, error: "Provide a ZIP archive or one or more image files", traceId },
            traceId,
            400
          );
        }
        if (fileEntries.length > MAX_BATCH_IMAGES) {
          return jsonTraced(
            { ok: false, error: `Batch exceeds maximum of ${MAX_BATCH_IMAGES} images`, traceId },
            traceId,
            400
          );
        }

        let declaredTotalBytes = 0;
        for (const f of fileEntries) {
          if (f.size > MAX_IMAGE_UPLOAD_BYTES) {
            return jsonTraced(
              { ok: false, error: `'${f.name}' exceeds 15 MB per-image limit`, traceId },
              traceId,
              413
            );
          }
          declaredTotalBytes += f.size;
        }
        if (declaredTotalBytes > MAX_BATCH_RAW_BYTES) {
          return jsonTraced(
            { ok: false, error: "Batch exceeds 300 MB total raw image limit", traceId },
            traceId,
            413
          );
        }

        assertSpoolBudget(declaredTotalBytes);
        const queueJobId = generateJobId();
        const spoolDir = getUploadSpoolDir(queueJobId);
        let createdBatchId: string | null = null;

        try {
          fs.mkdirSync(spoolDir, { recursive: true });
          const spooledFiles: Array<{ name: string; relPath: string; mimeType: string }> = [];
          const fileRelPaths: string[] = [];
          let actualBytes = 0;

          for (let idx = 0; idx < fileEntries.length; idx++) {
            const f = fileEntries[idx];
            const buf = Buffer.from(await f.arrayBuffer());
            if (buf.length > MAX_IMAGE_UPLOAD_BYTES) {
              cleanupSpoolDir(queueJobId, "uploads");
              return jsonTraced(
                { ok: false, error: `'${f.name}' exceeds 15 MB per-image limit`, traceId },
                traceId,
                413
              );
            }
            actualBytes += buf.length;
            if (actualBytes > MAX_BATCH_RAW_BYTES) {
              cleanupSpoolDir(queueJobId, "uploads");
              return jsonTraced(
                { ok: false, error: "Batch exceeds 300 MB total raw image limit", traceId },
                traceId,
                413
              );
            }
            const magic = detectImageMagic(buf);
            if (!magic) {
              cleanupSpoolDir(queueJobId, "uploads");
              return jsonTraced(
                { ok: false, error: `'${f.name}' is not a valid JPEG, PNG, or WebP image`, traceId },
                traceId,
                400
              );
            }

            const diskName = `${String(idx + 1).padStart(3, "0")}_upload.${magic.ext}`;
            const diskAbs = path.join(spoolDir, diskName);
            fs.writeFileSync(diskAbs, buf);
            const relPath = toSpoolRelPath(diskAbs);
            fileRelPaths.push(relPath);
            spooledFiles.push({
              name: f.name || `photo_${idx + 1}.${magic.ext}`,
              relPath,
              mimeType: magic.mime,
            });
          }

          const manifest: UploadSpoolManifest = { kind: "files", files: spooledFiles };
          const manifestAbs = path.join(spoolDir, "manifest.json");
          fs.writeFileSync(manifestAbs, JSON.stringify(manifest), "utf8");
          const manifestRel = toSpoolRelPath(manifestAbs);

          const cfg = loadConfig(auth.user.slug);
          const batch = createEnrichmentBatchRecord({
            userSlug: auth.user.slug,
            stylePack: cfg.userProfile.stylePack || "menswear",
            status: "queued",
            stageLabel: "Queued for photo normalization...",
            enableVlmTagging: enableVlm,
            segMethod,
            totalItems: spooledFiles.length,
          });
          createdBatchId = batch.jobId;

          const { job: queueJob } = enqueueJob({
            id: queueJobId,
            user: auth.user,
            type: "enrichment.import",
            pool: "cv_sidecar",
            stage: "normalize",
            priority: 50,
            maxAttempts: 2,
            idempotencyKey: `enr-import:${batch.jobId}`,
            payload: { batchId: batch.jobId },
            checkpoint: {
              batchId: batch.jobId,
              uploadSpool: { manifestRelPath: manifestRel, fileRelPaths },
            },
            progressTotal: spooledFiles.length,
            progressLabel: "Queued for photo normalization...",
            traceId,
          });

          if (sync) {
            const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
            const finalBatch = getEnrichmentJob(batch.jobId);
            if (done.status === "failed") {
              return jsonTraced(
                {
                  ok: false,
                  error: done.errorMessage || finalBatch?.error || "Enrichment failed",
                  job: finalBatch,
                  queueJob: toPublicJobSummary(done),
                  traceId,
                },
                traceId,
                done.errorCode === "NORMALIZE_INVALID_INPUT" ? 400 : 500
              );
            }
            return jsonTraced(
              {
                ok: true,
                job: finalBatch,
                queueJob: toPublicJobSummary(done),
                traceId,
              },
              traceId,
              200
            );
          }

          return jsonTraced(
            {
              ok: true,
              async: true,
              job: batch,
              queueJob: toPublicJobSummary(queueJob),
              traceId,
            },
            traceId,
            202
          );
        } catch (err) {
          cleanupSpoolDir(queueJobId, "uploads");
          if (createdBatchId && !(err instanceof JobWaitTimeoutError)) {
            await deleteEnrichmentJob(auth.user, createdBatchId).catch(() => {});
          }
          throw err;
        }
      }

      // JSON review, commit & Vision Re-Tag Queue actions
      const body = await req.json();
      const action = String(body?.action || "");

      if (action === "run_retag_queue" || action === "enqueue_retag_scope") {
        const rawScope = String(body?.scope || "fallback_queue");
        const scope: VisionRetagScope =
          rawScope === "selected" || rawScope === "filtered" || rawScope === "all"
            ? rawScope
            : "fallback_queue";
        const garmentIds = Array.isArray(body?.garmentIds)
          ? body.garmentIds.map((x: unknown) => String(x)).filter(Boolean)
          : undefined;
        const itemIds = Array.isArray(body?.itemIds)
          ? body.itemIds.map((x: unknown) => String(x)).filter(Boolean)
          : undefined;
        const targetJobId = body?.jobId ? String(body.jobId) : undefined;
        const runNow = action === "run_retag_queue" && body?.runNow !== false;
        const sync = Boolean(body?.sync);

        const { queue, targetIds } = await enqueueScopedRetagItems({
          user: auth.user,
          scope,
          garmentIds,
          jobId: targetJobId,
          itemIds,
        });

        if (!runNow || targetIds.length === 0) {
          return jsonTraced(
            {
              ok: true,
              queue,
              updatedGarmentsCount: 0,
              updatedDraftsCount: 0,
              failedCount: 0,
              jobs: listEnrichmentJobs(),
              traceId,
            },
            traceId,
            200
          );
        }

        const { job: queueJob, deduplicated } = enqueueJob({
          user: auth.user,
          type: "retag.batch",
          pool: "cv_sidecar",
          stage: "prep",
          priority: 40,
          maxAttempts: 2,
          idempotencyKey: "retag:batch",
          payload: { scope },
          checkpoint: {
            scope,
            pendingIds: scope === "fallback_queue" ? null : targetIds,
            attemptedIds: [],
            total: targetIds.length,
            processed: 0,
            updatedGarmentsCount: 0,
            updatedDraftsCount: 0,
            failedCount: 0,
            tick: 0,
          },
          progressTotal: targetIds.length,
          progressLabel: `Queued ${targetIds.length} item(s) for Vision AI re-tag`,
          traceId,
        });

        if (sync) {
          const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
          if (done.status === "failed") {
            return jsonTraced(
              {
                ok: false,
                error: done.errorMessage || "Vision re-tag queue failed",
                queue: getVisionRetagQueue(auth.user.slug),
                traceId,
              },
              traceId,
              500
            );
          }
          const resObj = (done.result || {}) as {
            updatedGarmentsCount?: number;
            updatedDraftsCount?: number;
            failedCount?: number;
            modelUsed?: string;
            lastError?: string;
          };
          return jsonTraced(
            {
              ok: true,
              queue: getVisionRetagQueue(auth.user.slug),
              updatedGarmentsCount: Number(resObj.updatedGarmentsCount || 0),
              updatedDraftsCount: Number(resObj.updatedDraftsCount || 0),
              failedCount: Number(resObj.failedCount || 0),
              modelUsed: resObj.modelUsed,
              lastError: resObj.lastError,
              jobs: listEnrichmentJobs(),
              queueJob: toPublicJobSummary(done),
              traceId,
            },
            traceId,
            200
          );
        }

        return jsonTraced(
          {
            ok: true,
            async: true,
            deduplicated,
            queue: getVisionRetagQueue(auth.user.slug),
            queueJob: toPublicJobSummary(queueJob),
            updatedGarmentsCount: 0,
            updatedDraftsCount: 0,
            failedCount: 0,
            jobs: listEnrichmentJobs(),
            traceId,
          },
          traceId,
          202
        );
      }

      if (action === "remove_retag_queue_item") {
        const ids = Array.isArray(body?.ids)
          ? body.ids.map((x: unknown) => String(x)).filter(Boolean)
          : body?.id
            ? [String(body.id)]
            : [];
        const clearAll = Boolean(body?.clearAll);
        const queue = await removeRetagQueueItems(auth.user.slug, { ids, clearAll });
        return jsonTraced({ ok: true, queue, traceId }, traceId);
      }

      const jobId = String(body?.jobId || "");
      if (!jobId) {
        return jsonTraced({ ok: false, error: "jobId is required", traceId }, traceId, 400);
      }

      if (action === "retag_job") {
        const batch = getEnrichmentJob(jobId);
        if (!batch) {
          return jsonTraced({ ok: false, error: `Enrichment job not found: ${jobId}`, traceId }, traceId, 404);
        }
        const itemIds = Array.isArray(body?.itemIds)
          ? body.itemIds.map((x: unknown) => String(x)).filter(Boolean)
          : undefined;
        const sync = Boolean(body?.sync);

        const { job: queueJob, deduplicated } = enqueueJob({
          user: auth.user,
          type: "enrichment.retag",
          pool: "vlm_tagger",
          stage: "retag",
          priority: 50,
          maxAttempts: 3,
          idempotencyKey: `enr-retag:${jobId}`,
          payload: { batchId: jobId, ...(itemIds ? { itemIds } : {}) },
          progressTotal: 1,
          progressLabel: "Re-tagging draft items with Vision AI",
          traceId,
        });

        if (sync) {
          const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
          if (done.status === "failed") {
            return jsonTraced(
              { ok: false, error: done.errorMessage || "Enrichment re-tag failed", traceId },
              traceId,
              500
            );
          }
          const resObj = (done.result || {}) as {
            retagCount?: number;
            modelUsed?: string;
            retagError?: string;
          };
          return jsonTraced(
            {
              ok: true,
              job: getEnrichmentJob(jobId),
              retagCount: Number(resObj.retagCount || 0),
              modelUsed: resObj.modelUsed,
              retagError: resObj.retagError,
              retagQueue: getVisionRetagQueue(auth.user.slug),
              queueJob: toPublicJobSummary(done),
              traceId,
            },
            traceId,
            200
          );
        }

        return jsonTraced(
          {
            ok: true,
            async: true,
            deduplicated,
            job: batch,
            queueJob: toPublicJobSummary(queueJob),
            retagQueue: getVisionRetagQueue(auth.user.slug),
            traceId,
          },
          traceId,
          202
        );
      }

      if (action === "update_item") {
        const itemId = String(body?.itemId || "");
        if (!itemId) {
          return jsonTraced({ ok: false, error: "itemId is required", traceId }, traceId, 400);
        }
        const job = await updateEnrichmentItem(auth.user, jobId, itemId, body?.patch || {});
        return jsonTraced({ ok: true, job, traceId }, traceId);
      }

      if (action === "rotate_item") {
        const itemId = String(body?.itemId || "");
        const deltaCw = Number(body?.deltaCw ?? 90);
        if (!itemId) {
          return jsonTraced({ ok: false, error: "itemId is required", traceId }, traceId, 400);
        }
        if (![0, 90, 180, 270, -90, -180, -270].includes(deltaCw)) {
          return jsonTraced({ ok: false, error: "Invalid rotation angle", traceId }, traceId, 400);
        }
        const batch = getEnrichmentJob(jobId);
        if (!batch) {
          return jsonTraced({ ok: false, error: `Enrichment job not found: ${jobId}`, traceId }, traceId, 404);
        }

        const { job: queueJob, deduplicated } = enqueueJob({
          user: auth.user,
          type: "enrichment.transform_item",
          pool: "cv_sidecar",
          stage: "transform",
          priority: 100,
          maxAttempts: 2,
          idempotencyKey: `enr-xform:${jobId}:${itemId}`,
          payload: { batchId: jobId, itemId, deltaCw },
          progressTotal: 1,
          progressLabel: "Rotating and re-segmenting item",
          traceId,
        });

        if (body?.async === true) {
          return jsonTraced(
            {
              ok: true,
              async: true,
              deduplicated,
              job: batch,
              queueJob: toPublicJobSummary(queueJob),
              traceId,
            },
            traceId,
            202
          );
        }

        const done = await waitForJob(queueJob.id, { timeoutMs: 120_000 });
        if (done.status === "failed") {
          return jsonTraced(
            { ok: false, error: done.errorMessage || "Item rotation failed", traceId },
            traceId,
            400
          );
        }
        return jsonTraced({ ok: true, job: getEnrichmentJob(jobId), traceId }, traceId, 200);
      }

      if (action === "resegment_item") {
        const itemId = String(body?.itemId || "");
        const method = body?.method === "oklab" ? "oklab" : body?.method === "onnx" ? "onnx" : "auto";
        if (!itemId) {
          return jsonTraced({ ok: false, error: "itemId is required", traceId }, traceId, 400);
        }
        const batch = getEnrichmentJob(jobId);
        if (!batch) {
          return jsonTraced({ ok: false, error: `Enrichment job not found: ${jobId}`, traceId }, traceId, 404);
        }

        const { job: queueJob, deduplicated } = enqueueJob({
          user: auth.user,
          type: "enrichment.transform_item",
          pool: "cv_sidecar",
          stage: "transform",
          priority: 100,
          maxAttempts: 2,
          idempotencyKey: `enr-xform:${jobId}:${itemId}`,
          payload: { batchId: jobId, itemId, deltaCw: 0, methodOverride: method },
          progressTotal: 1,
          progressLabel: "Re-segmenting studio cutout",
          traceId,
        });

        if (body?.async === true) {
          return jsonTraced(
            {
              ok: true,
              async: true,
              deduplicated,
              job: batch,
              queueJob: toPublicJobSummary(queueJob),
              traceId,
            },
            traceId,
            202
          );
        }

        const done = await waitForJob(queueJob.id, { timeoutMs: 120_000 });
        if (done.status === "failed") {
          return jsonTraced(
            { ok: false, error: done.errorMessage || "Item re-segmentation failed", traceId },
            traceId,
            400
          );
        }
        return jsonTraced({ ok: true, job: getEnrichmentJob(jobId), traceId }, traceId, 200);
      }

      if (action === "commit_job") {
        const batch = getEnrichmentJob(jobId);
        if (!batch) {
          return jsonTraced({ ok: false, error: `Enrichment job not found: ${jobId}`, traceId }, traceId, 404);
        }
        if (batch.status === "committed") {
          return jsonTraced({ ok: true, job: batch, garments: [], traceId }, traceId, 200);
        }
        if (batch.status !== "awaiting_review") {
          return jsonTraced(
            {
              ok: false,
              error: `Enrichment job '${jobId}' cannot be committed while in '${batch.status}' status.`,
              traceId,
            },
            traceId,
            409
          );
        }

        const { job: queueJob, deduplicated } = enqueueJob({
          user: auth.user,
          type: "enrichment.commit",
          pool: "io_local",
          stage: "commit",
          priority: 80,
          maxAttempts: 1,
          idempotencyKey: `enr-commit:${jobId}`,
          payload: { batchId: jobId },
          progressTotal: Math.max(1, batch.items.filter((i) => i.included).length),
          progressLabel: "Committing reviewed garments",
          traceId,
        });

        if (body?.async === true) {
          return jsonTraced(
            {
              ok: true,
              async: true,
              deduplicated,
              job: batch,
              queueJob: toPublicJobSummary(queueJob),
              traceId,
            },
            traceId,
            202
          );
        }

        const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
        if (done.status === "failed") {
          const status = done.errorCode === "CONFLICT" ? 409 : 400;
          return jsonTraced(
            { ok: false, error: done.errorMessage || "Commit failed", traceId },
            traceId,
            status
          );
        }
        const committedIds = Array.isArray((done.result as { committedIds?: unknown })?.committedIds)
          ? ((done.result as { committedIds: unknown[] }).committedIds.map(String))
          : [];
        const garments: Garment[] = committedIds
          .map((gid) => getGarmentById(gid))
          .filter((g): g is Garment => Boolean(g));
        return jsonTraced(
          { ok: true, job: getEnrichmentJob(jobId), garments, traceId },
          traceId,
          200
        );
      }

      if (action === "resume_job") {
        const batch = getEnrichmentJob(jobId);
        if (!batch) {
          return jsonTraced({ ok: false, error: `Enrichment job not found: ${jobId}`, traceId }, traceId, 404);
        }
        if (batch.status === "committed" || batch.status === "committing") {
          return jsonTraced(
            {
              ok: false,
              error: `Enrichment job '${jobId}' is already '${batch.status}' and cannot be resumed.`,
              traceId,
            },
            traceId,
            409
          );
        }

        const sync = Boolean(body?.sync);
        const existingQ = findLatestJobByIdempotencyKey(auth.user.slug, `enr-import:${jobId}`);
        let queueJob;

        if (existingQ && (existingQ.status === "queued" || existingQ.status === "running")) {
          queueJob = existingQ;
        } else if (
          existingQ &&
          (existingQ.status === "paused" || existingQ.status === "failed") &&
          existingQ.stage === "normalize" &&
          findMissingSpoolPaths(existingQ.payload, existingQ.checkpoint).length === 0
        ) {
          const resumed = resumeJob(existingQ.id, { userSlug: auth.user.slug });
          queueJob = resumed?.job || existingQ;
        } else {
          if (batch.items.length === 0) {
            return jsonTraced(
              {
                ok: false,
                error: "Job interrupted before photo normalization completed. Please re-upload batch.",
                traceId,
              },
              traceId,
              400
            );
          }
          const taggingDone = !batch.enableVlmTagging || getEnrichmentBatchTaggingDone(jobId);
          const stage = taggingDone ? "segment" : "tag";
          const pool = stage === "tag" ? "vlm_tagger" : "cv_sidecar";
          const resumeCheckpoint = {
            batchId: jobId,
            taggedSheets: [],
            skippedItemIds: [],
            totalItems: batch.totalItems,
          };

          if (existingQ && (existingQ.status === "paused" || existingQ.status === "failed")) {
            const resumed = resumeJob(existingQ.id, {
              userSlug: auth.user.slug,
              stage,
              pool,
              priority: 50,
              maxAttempts: 3,
              checkpoint: resumeCheckpoint,
              progressDone: batch.items.filter((it) => it.cardRotated).length,
              progressTotal: Math.max(1, batch.totalItems),
              progressLabel: "Resuming enrichment pipeline...",
            });
            queueJob = resumed?.job;
          }
          if (!queueJob) {
            queueJob = enqueueJob({
              user: auth.user,
              type: "enrichment.import",
              pool,
              stage,
              priority: 50,
              maxAttempts: 3,
              idempotencyKey: `enr-import:${jobId}`,
              payload: { batchId: jobId },
              checkpoint: resumeCheckpoint,
              progressTotal: Math.max(1, batch.totalItems),
              progressLabel: "Resuming enrichment pipeline...",
              traceId,
            }).job;
          }
        }

        const updatedBatch = updateEnrichmentBatchMeta(jobId, {
          status: "queued",
          stageLabel: "Resuming enrichment pipeline...",
          error: null,
        });

        if (sync) {
          const done = await waitForJob(queueJob.id, { timeoutMs: 180_000 });
          const finalBatch = getEnrichmentJob(jobId);
          if (done.status === "failed") {
            return jsonTraced(
              {
                ok: false,
                error: done.errorMessage || finalBatch?.error || "Resume failed",
                job: finalBatch,
                traceId,
              },
              traceId,
              500
            );
          }
          return jsonTraced(
            {
              ok: true,
              job: finalBatch,
              queueJob: toPublicJobSummary(done),
              traceId,
            },
            traceId,
            200
          );
        }

        return jsonTraced(
          {
            ok: true,
            async: true,
            job: updatedBatch,
            queueJob: toPublicJobSummary(queueJob),
            traceId,
          },
          traceId,
          202
        );
      }

      if (action === "delete_job") {
        const deleted = await deleteEnrichmentJob(auth.user, jobId);
        logInfo({
          traceId,
          category: "wardrobe.mutations",
          event: "enrichment.deleted",
          ok: deleted,
          meta: { jobId },
        });
        return jsonTraced({ ok: deleted, traceId }, traceId);
      }

      return jsonTraced({ ok: false, error: "Unknown enrichment action", traceId }, traceId, 400);
    } catch (err) {
      if (err instanceof JobQueueBackpressureError) {
        return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 429);
      }
      if (err instanceof JobConflictError) {
        return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 409);
      }
      if (err instanceof JobWaitTimeoutError) {
        return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 504);
      }
      const msg = err instanceof Error ? err.message : "Enrichment request failed";
      logError({
        traceId,
        category: "http.api",
        event: "enrichment.error",
        ok: false,
        error: msg,
      });
      return jsonTraced({ ok: false, error: msg, traceId }, traceId, 400);
    }
  });
}

import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth";
import { isMultiUserInitialized, loadGlobalConfig } from "@/lib/config";
import { checkEnrichmentWorkerHealth } from "@/lib/enrichment-client";
import {
  commitEnrichmentJob,
  createAndRunEnrichmentJob,
  deleteEnrichmentJob,
  listEnrichmentJobs,
  resumeEnrichmentJob,
  retagEnrichmentJobItems,
  rotateEnrichmentItem,
  updateEnrichmentItem,
} from "@/lib/enrichment-jobs";
import { createTraceId, logError, logInfo } from "@/lib/logger";
import { detectImageMagic, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/media-store";
import {
  enqueueAndRunScopedVisionRetag,
  getVisionRetagQueue,
  removeRetagQueueItems,
} from "@/lib/retag-queue";
import { runWithTenant } from "@/lib/tenant-context";
import type { EnrichmentSegmentationMethod, VisionRetagScope } from "@/lib/types";

function getMaxZipUploadBytes(): { bytes: number; mb: number } {
  const mb = isMultiUserInitialized()
    ? loadGlobalConfig().enrichment.maxZipMb || 95
    : 95;
  return { bytes: mb * 1024 * 1024, mb };
}
const MAX_BATCH_IMAGES = 60;

function isZipMagic(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
  );
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const [workerHealth, jobs] = await Promise.all([
      checkEnrichmentWorkerHealth(),
      Promise.resolve(listEnrichmentJobs()),
    ]);
    const maxZip = getMaxZipUploadBytes();
    const retagQueue = getVisionRetagQueue(auth.user.slug);
    return NextResponse.json({
      ok: true,
      workerHealth,
      maxZipMb: maxZip.mb,
      jobs,
      retagQueue,
    });
  });
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
    const contentType = req.headers.get("content-type") || "";

    try {
      if (contentType.includes("multipart/form-data")) {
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
          const maxZip = getMaxZipUploadBytes();
          if (zipEntry.size > maxZip.bytes) {
            return NextResponse.json(
              {
                ok: false,
                error: `ZIP archive exceeds ${maxZip.mb} MB limit (split into 2 batches if larger)`,
                traceId,
              },
              { status: 413 }
            );
          }
          const zipBuf = Buffer.from(await zipEntry.arrayBuffer());
          if (!isZipMagic(zipBuf)) {
            return NextResponse.json(
              { ok: false, error: "Uploaded ZIP file has invalid ZIP signature", traceId },
              { status: 400 }
            );
          }
          const job = await createAndRunEnrichmentJob({
            user: auth.user,
            zipFile: { name: zipEntry.name || "batch.zip", buffer: zipBuf },
            enableVlmTagging: enableVlm,
            segMethod,
            sync,
            traceId,
          });
          return NextResponse.json(
            { ok: true, job, traceId },
            { status: sync ? 200 : 202, headers: { "X-Heimdall-Trace-Id": traceId } }
          );
        }

        if (fileEntries.length === 0) {
          return NextResponse.json(
            { ok: false, error: "Provide a ZIP archive or one or more image files", traceId },
            { status: 400 }
          );
        }
        if (fileEntries.length > MAX_BATCH_IMAGES) {
          return NextResponse.json(
            { ok: false, error: `Batch exceeds maximum of ${MAX_BATCH_IMAGES} images`, traceId },
            { status: 400 }
          );
        }

        const images: Array<{ name: string; buffer: Buffer; mimeType: string }> = [];
        for (const f of fileEntries) {
          if (f.size > MAX_IMAGE_UPLOAD_BYTES) {
            return NextResponse.json(
              { ok: false, error: `'${f.name}' exceeds 15 MB per-image limit`, traceId },
              { status: 413 }
            );
          }
          const buf = Buffer.from(await f.arrayBuffer());
          const magic = detectImageMagic(buf);
          if (!magic) {
            return NextResponse.json(
              { ok: false, error: `'${f.name}' is not a valid JPEG, PNG, or WebP image`, traceId },
              { status: 400 }
            );
          }
          images.push({ name: f.name || `photo_${images.length + 1}.${magic.ext}`, buffer: buf, mimeType: magic.mime });
        }

        const job = await createAndRunEnrichmentJob({
          user: auth.user,
          imageFiles: images,
          enableVlmTagging: enableVlm,
          segMethod,
          sync,
          traceId,
        });
        return NextResponse.json(
          { ok: true, job, traceId },
          { status: sync ? 200 : 202, headers: { "X-Heimdall-Trace-Id": traceId } }
        );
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

        const outcome = await enqueueAndRunScopedVisionRetag({
          user: auth.user,
          scope,
          garmentIds,
          jobId: targetJobId,
          itemIds,
          runNow,
          traceId,
        });
        return NextResponse.json({
          ok: true,
          ...outcome,
          jobs: listEnrichmentJobs(),
          traceId,
        });
      }

      if (action === "remove_retag_queue_item") {
        const ids = Array.isArray(body?.ids)
          ? body.ids.map((x: unknown) => String(x)).filter(Boolean)
          : body?.id
            ? [String(body.id)]
            : [];
        const clearAll = Boolean(body?.clearAll);
        const queue = await removeRetagQueueItems(auth.user.slug, { ids, clearAll });
        return NextResponse.json({ ok: true, queue, traceId });
      }

      const jobId = String(body?.jobId || "");
      if (!jobId) {
        return NextResponse.json({ ok: false, error: "jobId is required", traceId }, { status: 400 });
      }

      if (action === "retag_job") {
        const itemIds = Array.isArray(body?.itemIds)
          ? body.itemIds.map((x: unknown) => String(x)).filter(Boolean)
          : undefined;
        const outcome = await retagEnrichmentJobItems({
          user: auth.user,
          jobId,
          itemIds,
          traceId,
        });
        return NextResponse.json({
          ok: true,
          job: outcome.job,
          retagCount: outcome.succeededItemIds.size,
          modelUsed: outcome.modelUsed,
          retagError: outcome.error,
          retagQueue: getVisionRetagQueue(auth.user.slug),
          traceId,
        });
      }

      if (action === "update_item") {
        const itemId = String(body?.itemId || "");
        if (!itemId) {
          return NextResponse.json({ ok: false, error: "itemId is required", traceId }, { status: 400 });
        }
        const job = await updateEnrichmentItem(auth.user, jobId, itemId, body?.patch || {});
        return NextResponse.json({ ok: true, job, traceId });
      }

      if (action === "rotate_item") {
        const itemId = String(body?.itemId || "");
        const deltaCw = Number(body?.deltaCw ?? 90);
        if (!itemId) {
          return NextResponse.json({ ok: false, error: "itemId is required", traceId }, { status: 400 });
        }
        if (![0, 90, 180, 270, -90, -180, -270].includes(deltaCw)) {
          return NextResponse.json({ ok: false, error: "Invalid rotation angle", traceId }, { status: 400 });
        }
        const job = await rotateEnrichmentItem(auth.user, jobId, itemId, deltaCw);
        return NextResponse.json({ ok: true, job, traceId });
      }

      if (action === "resegment_item") {
        const itemId = String(body?.itemId || "");
        const method = body?.method === "oklab" ? "oklab" : body?.method === "onnx" ? "onnx" : "auto";
        if (!itemId) {
          return NextResponse.json({ ok: false, error: "itemId is required", traceId }, { status: 400 });
        }
        const job = await rotateEnrichmentItem(auth.user, jobId, itemId, 0, method);
        return NextResponse.json({ ok: true, job, traceId });
      }

      if (action === "commit_job") {
        const result = await commitEnrichmentJob(auth.user, jobId, traceId);
        return NextResponse.json({ ok: true, ...result, traceId });
      }

      if (action === "resume_job") {
        const job = await resumeEnrichmentJob(auth.user, jobId, traceId);
        return NextResponse.json({ ok: true, job, traceId });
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
        return NextResponse.json({ ok: deleted, traceId });
      }

      return NextResponse.json({ ok: false, error: "Unknown enrichment action", traceId }, { status: 400 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Enrichment request failed";
      logError({
        traceId,
        category: "http.api",
        event: "enrichment.error",
        ok: false,
        error: msg,
      });
      return NextResponse.json(
        { ok: false, error: msg, traceId },
        { status: 400, headers: { "X-Heimdall-Trace-Id": traceId } }
      );
    }
  });
}

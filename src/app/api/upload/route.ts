import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, getClientIp, requireAuthUser } from "@/lib/auth";
import { registerDefaultJobHandlers, type UploadSinglePayload } from "@/lib/job-handlers";
import {
  assertSpoolBudget,
  cleanupSpoolDir,
  enqueueJob,
  ensureJobSchedulerStarted,
  generateJobId,
  getUploadSpoolDir,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  toPublicJobSummary,
  toSpoolRelPath,
  waitForJob,
} from "@/lib/job-queue";
import { logError, sanitizeTraceId } from "@/lib/logger";
import { detectImageMagic, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/media-store";
import { runWithTenant } from "@/lib/tenant-context";

const ClientOklchProfileSchema = z.object({
  dominantHex: z.string().regex(/^#[0-9a-f]{6}$/i),
  oklch: z.object({
    L: z.number().min(0).max(1),
    C: z.number().min(0).max(0.5),
    H: z.number().min(0).max(360),
  }),
  colorFamily: z.string().optional(),
  primaryColor: z.string().optional(),
  undertone: z.enum(["warm", "cool", "neutral"]),
  value: z.enum(["light", "mid", "dark"]),
  swatches: z
    .array(
      z.object({
        hex: z.string(),
        L: z.number(),
        C: z.number(),
        H: z.number(),
        weight: z.number().optional(),
        undertone: z.enum(["warm", "cool", "neutral"]),
        value: z.enum(["light", "mid", "dark"]),
      })
    )
    .max(6),
});

function jsonTraced(data: unknown, traceId: string, status = 200, extraHeaders?: Record<string, string>) {
  return NextResponse.json(data, {
    status,
    headers: {
      "X-Heimdall-Trace-Id": traceId,
      ...(extraHeaders || {}),
    },
  });
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();

    const ip = getClientIp(req);
    const rl = checkRateLimit("garment_upload", `${auth.user.id}:${ip}`, 30, 60_000);
    if (!rl.allowed) {
      return jsonTraced(
        {
          ok: false,
          error: `Too many upload requests. Retry in ${rl.retryAfterSec}s.`,
          traceId,
        },
        traceId,
        429,
        { "Retry-After": String(rl.retryAfterSec) }
      );
    }

    const contentLength = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_UPLOAD_BYTES + 1024 * 1024) {
      return jsonTraced(
        { ok: false, error: "Image exceeds 15 MB upload limit", traceId },
        traceId,
        413
      );
    }

    let spooledJobId: string | null = null;
    try {
      const form = await req.formData();
      const file = form.get("file") as File | null;
      const rawName = String(form.get("name") || "").trim();
      const rawCategory = String(form.get("category") || "").trim();
      const rawSubcategory = String(form.get("subcategory") || "").trim();
      const rawColorFamily = String(form.get("colorFamily") || "").trim();
      const normalizedCategory = rawCategory === "auto" ? "" : rawCategory;
      const normalizedColorFamily = rawColorFamily === "auto" ? "" : rawColorFamily;
      const rawPrimaryColor = String(form.get("primaryColor") || "").trim();
      const rawPattern = String(form.get("pattern") || "").trim();
      const rawFormality = form.get("formality");
      const rawWarmth = form.get("warmth");
      const rawCareLevel = String(form.get("careLevel") || "").trim();
      const rawFitSilhouette = String(form.get("fitSilhouette") || "").trim();
      const rawCostEur = form.get("costEur");
      const costEur =
        rawCostEur && String(rawCostEur).trim() !== "" && Number.isFinite(Number(rawCostEur))
          ? Math.max(0, Number(rawCostEur))
          : null;

      const autoTag = form.get("autoTag") === "1" || form.get("autoTag") === "true";
      const runCutout = form.get("runCutout") !== "0" && form.get("runCutout") !== "false";
      const asyncMode = form.get("async") === "1" || form.get("async") === "true";

      const parsedFormality =
        rawFormality !== null && String(rawFormality).trim() !== "" ? Number(rawFormality) : Number.NaN;
      const formality = Number.isFinite(parsedFormality)
        ? Math.max(1, Math.min(5, Math.round(parsedFormality)))
        : null;
      const parsedWarmth =
        rawWarmth !== null && String(rawWarmth).trim() !== "" ? Number(rawWarmth) : Number.NaN;
      const warmth = Number.isFinite(parsedWarmth)
        ? Math.max(1, Math.min(5, Math.round(parsedWarmth)))
        : null;

      let clientOklch: z.infer<typeof ClientOklchProfileSchema> | null = null;
      const rawClientOklch = form.get("clientOklchProfile");
      if (typeof rawClientOklch === "string" && rawClientOklch.trim()) {
        try {
          const parsed = ClientOklchProfileSchema.safeParse(JSON.parse(rawClientOklch));
          if (parsed.success) {
            clientOklch = parsed.data;
          }
        } catch {
          // ignore malformed client OKLCH payload
        }
      }

      if (!file) {
        return jsonTraced({ ok: false, error: "Photo file is required", traceId }, traceId, 400);
      }
      if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
        return jsonTraced(
          { ok: false, error: "Image exceeds 15 MB upload limit", traceId },
          traceId,
          413
        );
      }

      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.length > MAX_IMAGE_UPLOAD_BYTES) {
        return jsonTraced(
          { ok: false, error: "Image exceeds 15 MB upload limit", traceId },
          traceId,
          413
        );
      }
      const detected = detectImageMagic(buf);
      if (!detected) {
        return jsonTraced(
          {
            ok: false,
            error: "Unsupported image format (must be valid JPEG, PNG, or WebP)",
            traceId,
          },
          traceId,
          400
        );
      }

      assertSpoolBudget(buf.length);
      const queueJobId = generateJobId();
      spooledJobId = queueJobId;
      const spoolDir = getUploadSpoolDir(queueJobId);
      fs.mkdirSync(spoolDir, { recursive: true });
      const spoolAbs = path.join(spoolDir, `upload.${detected.ext}`);
      fs.writeFileSync(spoolAbs, buf);
      const spoolRel = toSpoolRelPath(spoolAbs);

      const payload: UploadSinglePayload = {
        originalFilename: file.name || `garment.${detected.ext}`,
        detectedExt: detected.ext,
        detectedMime: detected.mime,
        name: rawName || undefined,
        category: normalizedCategory || undefined,
        subcategory: rawSubcategory || undefined,
        colorFamily: normalizedColorFamily || undefined,
        primaryColor: rawPrimaryColor || undefined,
        pattern: rawPattern || undefined,
        formality,
        warmth,
        careLevel: rawCareLevel || undefined,
        fitSilhouette: rawFitSilhouette || undefined,
        costEur,
        autoTag,
        runCutout,
        brand: form.get("brand") ? String(form.get("brand")) : null,
        fabric: form.get("fabric") ? String(form.get("fabric")) : null,
        sleeveType: form.get("sleeveType") ? String(form.get("sleeveType")) : null,
        collarType: form.get("collarType") ? String(form.get("collarType")) : null,
        careTrack: form.get("careTrack") ? String(form.get("careTrack")) : null,
        rainSafe:
          form.get("rainSafe") !== null
            ? form.get("rainSafe") === "1" || form.get("rainSafe") === "true"
            : null,
        suede:
          form.get("suede") !== null
            ? form.get("suede") === "1" || form.get("suede") === "true"
            : null,
        officeFriendly:
          form.get("officeFriendly") !== null
            ? form.get("officeFriendly") === "1" || form.get("officeFriendly") === "true"
            : null,
        notes: form.get("notes") ? String(form.get("notes")) : null,
        clientOklch,
      };

      const { job } = enqueueJob({
        id: queueJobId,
        user: auth.user,
        type: "upload.single",
        pool: autoTag ? "vlm_tagger" : "cv_sidecar",
        stage: autoTag ? "tag" : "segment",
        priority: 100,
        maxAttempts: 1,
        payload: payload as unknown as Record<string, unknown>,
        checkpoint: { uploadSpool: { relPath: spoolRel } },
        progressTotal: 2,
        progressLabel: autoTag ? "Tagging garment with Vision AI..." : "Segmenting garment cutout...",
        traceId,
      });

      if (asyncMode) {
        return jsonTraced(
          {
            ok: true,
            async: true,
            queueJob: toPublicJobSummary(job),
            traceId,
          },
          traceId,
          202
        );
      }

      const done = await waitForJob(job.id, { timeoutMs: 120_000 });
      if (done.status !== "completed" || !done.result) {
        return jsonTraced(
          { ok: false, error: done.errorMessage || "Upload failed", traceId },
          traceId,
          500
        );
      }

      return jsonTraced(
        {
          ok: true,
          ...(done.result as Record<string, unknown>),
          traceId,
        },
        traceId,
        200
      );
    } catch (err) {
      if (spooledJobId && !(err instanceof JobWaitTimeoutError)) {
        cleanupSpoolDir(spooledJobId, "uploads");
      }
      if (err instanceof JobQueueBackpressureError) {
        return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 429);
      }
      if (err instanceof JobWaitTimeoutError) {
        return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 504);
      }
      const errMsg = err instanceof Error ? err.message : "Upload failed";
      logError({
        traceId,
        category: "http.api",
        event: "upload.failed",
        ok: false,
        durationMs: Date.now() - started,
        error: errMsg,
      });
      return jsonTraced({ ok: false, error: errMsg, traceId }, traceId, 500);
    }
  });
}

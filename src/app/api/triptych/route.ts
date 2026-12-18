import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, requireAuthUser } from "@/lib/auth";
import { getBakeQueue } from "@/lib/bake-queue";
import { loadConfig } from "@/lib/config";
import { checkEnrichmentWorkerHealth } from "@/lib/enrichment-client";
import { registerDefaultJobHandlers } from "@/lib/job-handlers";
import {
  ensureJobSchedulerStarted,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
} from "@/lib/job-queue";
import { sanitizeTraceId } from "@/lib/logger";
import { resolveEffectiveRenderSettings } from "@/lib/lookbook-gen";
import { runWithTenant } from "@/lib/tenant-context";
import {
  buildBakeQueueTripletRecord,
  buildStarterTriptychPreview,
  createTriptychJob,
  getTriptychQuotaSummary,
  hasTenantProfileRef,
  isSettingsTriptychPackCapable,
  listTriptychJobs,
  prepareTriptychJobForResume,
  waitForTriptychJob,
} from "@/lib/triptych-baker";

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "X-Heimdall-Trace-Id": traceId },
  });
}

function syncStatusForJob(status: string): number {
  if (status === "quota_paused") return 429;
  if (status === "failed") return 502;
  return 200;
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
    if (req.signal.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();

    const url = new URL(req.url);
    const tripletsParam = Number(url.searchParams.get("triplets") || "3");
    const tripletCount = Number.isFinite(tripletsParam)
      ? Math.max(1, Math.min(6, Math.round(tripletsParam)))
      : 3;
    const includePreview = url.searchParams.get("preview") !== "0";

    const [workerHealth, hasProfileRef] = await Promise.all([
      checkEnrichmentWorkerHealth(),
      hasTenantProfileRef(auth.user.slug),
    ]);
    if (req.signal.aborted) {
      return new NextResponse(null, { status: 499 });
    }
    const cfg = loadConfig();
    const quota = getTriptychQuotaSummary(auth.user);
    const canPackBakeQueue = Boolean(
      cfg.features.liveLookbookGeneration &&
        workerHealth.ok &&
        hasProfileRef &&
        isSettingsTriptychPackCapable(resolveEffectiveRenderSettings(cfg, auth.user))
    );
    const jobs = listTriptychJobs();
    const preview = includePreview ? buildStarterTriptychPreview(tripletCount) : null;
    const bakeQueueCount = getBakeQueue().length;

    const isAdmin = auth.user.role === "admin";
    const safeWorkerHealth = isAdmin
      ? workerHealth
      : { ...workerHealth, workerUrl: undefined };

    return jsonTraced(
      {
        ok: true,
        workerHealth: safeWorkerHealth,
        hasProfileRef,
        canPackBakeQueue,
        quota,
        jobs,
        preview,
        bakeQueueCount,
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
  const ip = getClientIp(req);
  const rl = checkRateLimit("triptych_post", `${auth.user.id}:${ip}`, 24, 60_000);
  if (!rl.allowed) {
    return jsonTraced(
      {
        ok: false,
        error: `Too many triptych requests. Retry in ${rl.retryAfterSec}s.`,
        traceId,
      },
      traceId,
      429
    );
  }

  return runWithTenant(auth.user, async () => {
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = String(body.action || "start");
    const sync = Boolean(body.sync);

    if (action === "preview") {
      const rawCount = Number(body.tripletCount ?? 3);
      const tripletCount = Number.isFinite(rawCount)
        ? Math.max(1, Math.min(6, Math.round(rawCount)))
        : 3;
      const preview = buildStarterTriptychPreview(tripletCount);
      return jsonTraced({ ok: true, preview, traceId }, traceId);
    }

    try {
      if (action === "start") {
        const rawCount = Number(body.tripletCount ?? 3);
        const tripletCount = Number.isFinite(rawCount)
          ? Math.max(1, Math.min(6, Math.round(rawCount)))
          : 3;
        const useProfileRef = body.useProfileRef !== false;
        if (useProfileRef && !(await hasTenantProfileRef(auth.user.slug))) {
          return jsonTraced(
            {
              ok: false,
              error:
                "Upload your likeness reference photo first, or enable anonymous editorial mannequin mode.",
              traceId,
            },
            traceId,
            400
          );
        }

        const preview = buildStarterTriptychPreview(tripletCount);
        if (preview.triplets.length === 0) {
          return jsonTraced(
            {
              ok: false,
              error:
                "Not enough unphotographed outfit combinations available yet (need at least 3 distinct outfits in your closet).",
              traceId,
            },
            traceId,
            400
          );
        }

        const job = createTriptychJob({
          user: auth.user,
          source: "starter_mmu",
          triplets: preview.triplets,
          useProfileRef,
          traceId,
        });

        if (sync) {
          const completed = await waitForTriptychJob(auth.user, job.jobId);
          return jsonTraced(
            { ok: completed.status === "completed", job: completed, traceId },
            traceId,
            syncStatusForJob(completed.status)
          );
        }

        return jsonTraced({ ok: true, job, traceId }, traceId, 202);
      }

      if (action === "bake_queue_triplet") {
        const useProfileRef = body.useProfileRef !== false;
        if (useProfileRef && !(await hasTenantProfileRef(auth.user.slug))) {
          return jsonTraced(
            {
              ok: false,
              error:
                "Upload your likeness reference photo first, or enable anonymous editorial mannequin mode.",
              traceId,
            },
            traceId,
            400
          );
        }
        const triplet = buildBakeQueueTripletRecord();
        if (!triplet) {
          return jsonTraced(
            {
              ok: false,
              error: "At least 3 valid outfits are required in the Bake Queue to render a 3-up triptych.",
              traceId,
            },
            traceId,
            400
          );
        }

        const job = createTriptychJob({
          user: auth.user,
          source: "bake_queue",
          triplets: [triplet],
          useProfileRef,
          traceId,
        });

        if (sync) {
          const completed = await waitForTriptychJob(auth.user, job.jobId);
          return jsonTraced(
            { ok: completed.status === "completed", job: completed, traceId },
            traceId,
            syncStatusForJob(completed.status)
          );
        }

        return jsonTraced({ ok: true, job, traceId }, traceId, 202);
      }

      if (action === "resume") {
        const jobId = String(body.jobId || "").trim();
        const prepared = prepareTriptychJobForResume(auth.user, jobId);
        if (!prepared) {
          return jsonTraced({ ok: false, error: "Triptych job not found.", traceId }, traceId, 404);
        }
        if (sync) {
          const completed = await waitForTriptychJob(auth.user, prepared.jobId);
          return jsonTraced(
            { ok: completed.status === "completed", job: completed, traceId },
            traceId,
            syncStatusForJob(completed.status)
          );
        }
        return jsonTraced({ ok: true, job: prepared, traceId }, traceId, 202);
      }

      return jsonTraced({ ok: false, error: `Unknown triptych action '${action}'`, traceId }, traceId, 400);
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
      throw err;
    }
  });
}

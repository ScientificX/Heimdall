import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, requireAuthUser } from "@/lib/auth";
import { getBakeQueue } from "@/lib/bake-queue";
import { checkEnrichmentWorkerHealth } from "@/lib/enrichment-client";
import { createTraceId } from "@/lib/logger";
import { runWithTenant } from "@/lib/tenant-context";
import {
  buildBakeQueueTripletRecord,
  buildStarterTriptychPreview,
  createTriptychJob,
  executeTriptychJob,
  getTriptychQuotaSummary,
  hasTenantProfileRef,
  listTriptychJobs,
} from "@/lib/triptych-baker";

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "X-Heimdall-Trace-Id": traceId },
  });
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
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
    const quota = getTriptychQuotaSummary(auth.user);
    const jobs = listTriptychJobs();
    const preview = includePreview ? buildStarterTriptychPreview(tripletCount) : null;
    const bakeQueueCount = getBakeQueue().length;

    return jsonTraced(
      {
        ok: true,
        workerHealth,
        hasProfileRef,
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

  const traceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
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
      });

      if (sync) {
        const completed = await executeTriptychJob(auth.user, job.jobId, traceId);
        const status =
          completed.status === "quota_paused"
            ? 429
            : completed.status === "failed"
              ? 502
              : 200;
        return jsonTraced({ ok: completed.status === "completed", job: completed, traceId }, traceId, status);
      }

      void executeTriptychJob(auth.user, job.jobId, traceId);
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
      });

      if (sync) {
        const completed = await executeTriptychJob(auth.user, job.jobId, traceId);
        const status =
          completed.status === "quota_paused"
            ? 429
            : completed.status === "failed"
              ? 502
              : 200;
        return jsonTraced({ ok: completed.status === "completed", job: completed, traceId }, traceId, status);
      }

      void executeTriptychJob(auth.user, job.jobId, traceId);
      return jsonTraced({ ok: true, job, traceId }, traceId, 202);
    }

    if (action === "resume") {
      const jobId = String(body.jobId || "").trim();
      const existing = listTriptychJobs().find((j) => j.jobId === jobId);
      if (!existing) {
        return jsonTraced({ ok: false, error: "Triptych job not found.", traceId }, traceId, 404);
      }
      if (sync) {
        const completed = await executeTriptychJob(auth.user, existing.jobId, traceId);
        const status =
          completed.status === "quota_paused"
            ? 429
            : completed.status === "failed"
              ? 502
              : 200;
        return jsonTraced({ ok: completed.status === "completed", job: completed, traceId }, traceId, status);
      }
      void executeTriptychJob(auth.user, existing.jobId, traceId);
      return jsonTraced({ ok: true, job: existing, traceId }, traceId, 202);
    }

    return jsonTraced({ ok: false, error: `Unknown triptych action '${action}'`, traceId }, traceId, 400);
  });
}

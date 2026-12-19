import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/core/auth";
import { runWithTenant } from "@/lib/core/tenant-context";
import { getAllLookbooks } from "@/lib/db";
import { ensureJobSystemReady } from "@/lib/jobs/bootstrap";
import { getJob, JOB_ID_RE } from "@/lib/jobs/queue";
import { buildRenderedBatch } from "@/lib/lookbook/render-batch";
import { sanitizeTraceId } from "@/lib/observability/logger";
import { ACTIVE_JOB_STATUSES } from "@/shared/job-status";
import { isRenderJobType } from "@/shared/render-completion";

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      "X-Heimdall-Trace-Id": traceId,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
  const { id } = await context.params;

  return runWithTenant(auth.user, async () => {
    ensureJobSystemReady();

    if (!id || !JOB_ID_RE.test(id)) {
      return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
    }

    const job = getJob(id);
    // Deliberately tenant-strict for every role: the lookbook lookup happens
    // inside this user's tenant DB, so an admin must not open another tenant's
    // job manifest through their own context.
    if (!job || job.userSlug !== auth.user.slug || !isRenderJobType(job.type)) {
      return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
    }

    if (ACTIVE_JOB_STATUSES.has(job.status)) {
      return jsonTraced(
        { ok: false, error: "Render is still in progress.", traceId },
        traceId,
        409
      );
    }

    const batch = buildRenderedBatch(job, getAllLookbooks());
    if (!batch) {
      return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
    }

    return jsonTraced({ ok: true, batch, traceId }, traceId);
  });
}

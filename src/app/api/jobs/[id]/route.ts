import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth";
import { registerDefaultJobHandlers } from "@/lib/job-handlers";
import {
  cancelJob,
  ensureJobSchedulerStarted,
  getJob,
  JOB_ID_RE,
  JobConflictError,
  resumeJob,
  retryJob,
  toPublicJobSummary,
} from "@/lib/job-queue";
import { sanitizeTraceId } from "@/lib/logger";
import { runWithTenant } from "@/lib/tenant-context";

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      "X-Heimdall-Trace-Id": traceId,
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
  const { id } = await context.params;

  return runWithTenant(auth.user, async () => {
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();

    if (!id || !JOB_ID_RE.test(id)) {
      return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
    }

    const existing = getJob(id);
    const isAdmin = auth.user.role === "admin";
    if (!existing || (!isAdmin && existing.userSlug !== auth.user.slug)) {
      return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonTraced({ ok: false, error: "JSON object body is required.", traceId }, traceId, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonTraced({ ok: false, error: "Invalid JSON body.", traceId }, traceId, 400);
    }

    const action = String(body.action || "").trim();
    const scopeOpts = isAdmin ? undefined : { userSlug: auth.user.slug };

    if (action === "cancel") {
      const res = cancelJob(id, scopeOpts);
      if (!res) {
        return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
      }
      return jsonTraced(
        {
          ok: true,
          cancelled: res.cancelled,
          cancelRequested: res.cancelRequested,
          job: toPublicJobSummary(res.job),
          traceId,
        },
        traceId
      );
    }

    if (action === "retry" || action === "resume") {
      if (existing.status === "cancelled") {
        return jsonTraced(
          {
            ok: false,
            error: "Cancelled jobs cannot be resumed.",
            job: toPublicJobSummary(existing),
            traceId,
          },
          traceId,
          409
        );
      }
      try {
        const res = action === "retry" ? retryJob(id, scopeOpts) : resumeJob(id, scopeOpts);
        if (!res) {
          return jsonTraced({ ok: false, error: "Job not found.", traceId }, traceId, 404);
        }
        return jsonTraced(
          {
            ok: true,
            transitioned: res.transitioned,
            job: toPublicJobSummary(res.job),
            traceId,
          },
          traceId
        );
      } catch (err) {
        if (err instanceof JobConflictError) {
          return jsonTraced({ ok: false, error: err.message, traceId }, traceId, 409);
        }
        throw err;
      }
    }

    return jsonTraced(
      { ok: false, error: `Unsupported job action '${action}'.`, traceId },
      traceId,
      400
    );
  });
}

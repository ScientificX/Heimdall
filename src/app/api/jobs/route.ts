import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/core/auth";
import { ensureJobSystemReady } from "@/lib/jobs/bootstrap";
import {
  getPoolStats,
  listJobs,
  toPublicJobSummary,
} from "@/lib/jobs/queue";
import { sanitizeTraceId } from "@/lib/observability/logger";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { JobStatus } from "@/types";

const VALID_JOB_STATUSES = new Set<JobStatus>([
  "queued",
  "running",
  "waiting_external",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);

function jsonTraced(data: unknown, traceId: string, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      "X-Heimdall-Trace-Id": traceId,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));

  return runWithTenant(auth.user, async () => {
    ensureJobSystemReady();

    const url = new URL(req.url);
    const scopeParam = url.searchParams.get("scope");
    const scopeAll = scopeParam === "all";
    if (scopeAll && auth.user.role !== "admin") {
      return jsonTraced(
        { ok: false, error: "Administrator access required for global job scope.", traceId },
        traceId,
        403
      );
    }

    const typeFilter = url.searchParams.get("type")?.trim() || undefined;
    const statusRaw = url.searchParams.get("status")?.trim() || "";
    let statuses: JobStatus[] | undefined;

    if (statusRaw === "active") {
      statuses = ["queued", "running", "waiting_external", "paused"];
    } else if (statusRaw) {
      const parts = statusRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const invalid = parts.filter((s) => !VALID_JOB_STATUSES.has(s as JobStatus));
      if (invalid.length > 0) {
        return jsonTraced(
          { ok: false, error: `Invalid status filter: ${invalid.join(", ")}`, traceId },
          traceId,
          400
        );
      }
      if (parts.length > 0) {
        statuses = parts as JobStatus[];
      }
    }

    const limitParam = Number(url.searchParams.get("limit") || "50");
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(200, Math.round(limitParam)))
      : 50;

    const jobs = listJobs({
      ...(scopeAll ? {} : { userSlug: auth.user.slug }),
      type: typeFilter,
      statuses,
      includeRefundPending: statusRaw === "active",
      limit,
    }).map((job) => toPublicJobSummary(job, { includeRefundError: scopeAll }));

    const pools = scopeAll
      ? getPoolStats()
      : getPoolStats({ userSlug: auth.user.slug });

    return jsonTraced(
      {
        ok: true,
        scope: scopeAll ? "all" : "tenant",
        jobs,
        pools,
        traceId,
      },
      traceId
    );
  });
}

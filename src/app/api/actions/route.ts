import { NextRequest } from "next/server";
import { getClientIp, requireAuthUser } from "@/lib/core/auth";
import { runWithTenant } from "@/lib/core/tenant-context";
import { logError, logWarn, sanitizeTraceId } from "@/lib/observability/logger";
import { JobConflictError, JobQueueBackpressureError, JobWaitTimeoutError } from "@/lib/jobs/queue";
import { jsonTraced } from "@/lib/actions/http";
import type { ActionContext } from "@/lib/actions/context";
import { handleWardrobeActions } from "@/lib/actions/wardrobe";
import { handleSettingsActions } from "@/lib/actions/settings";
import { handleBakeActions } from "@/lib/actions/bake";
import { handleLookbookActions } from "@/lib/actions/lookbooks";
import { handleTasteActions } from "@/lib/actions/taste";

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id"));
    const clientSource = getClientIp(req);
    let action = "unknown";

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let body: Record<string, any>;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        body = (await req.json()) as Record<string, any>;
      } catch {
        return jsonTraced({ ok: false, error: "Invalid JSON body", traceId }, traceId, 400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonTraced({ ok: false, error: "JSON object body is required", traceId }, traceId, 400);
      }
      action = String(body.action || "");

        const ctx: ActionContext = { auth: { user: auth.user }, action, body, traceId, started, clientSource };
    for (const handler of [handleWardrobeActions, handleSettingsActions, handleBakeActions, handleLookbookActions, handleTasteActions]) {
      const handled = await handler(ctx);
      if (handled) return handled;
    }


    logWarn({
      traceId,
      category: "http.api",
      event: "action.unknown",
      ok: false,
      meta: { action },
    });
    return jsonTraced({ ok: false, error: "Unknown action", traceId }, traceId, 400);
  } catch (err) {
    if (err instanceof JobQueueBackpressureError) {
      return jsonTraced({ ok: false, error: err.message, code: err.code, traceId }, traceId, 429);
    }
    if (err instanceof JobConflictError) {
      return jsonTraced({ ok: false, error: err.message, code: "JOB_CONFLICT", traceId }, traceId, 409);
    }
    if (err instanceof JobWaitTimeoutError) {
      return jsonTraced({ ok: false, error: err.message, code: "JOB_TIMEOUT", traceId }, traceId, 504);
    }
    const errMsg = err instanceof Error ? err.message : "Server error";
    const isClientErr = err instanceof Error && err.name === "ZodError";
    logError({
      traceId,
      category: "http.api",
      event: "action.exception",
      ok: false,
      durationMs: Date.now() - started,
      error: errMsg,
      meta: { action },
    });
    return jsonTraced({ ok: false, error: errMsg, traceId }, traceId, isClientErr ? 400 : 500);
  }
  });
}

import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/auth";
import {
  hasOpenSearchSecret,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  saveOpenSearchApiKey,
  saveOpenSearchPassword,
} from "@/lib/config";
import {
  createTraceId,
  getRawLogFilePath,
  listLogDates,
  logInfo,
  logWarn,
  readLocalLogs,
  readLocalLogsForDate,
  sanitizeTraceId,
} from "@/lib/logger";
import { registerDefaultJobHandlers } from "@/lib/job-handlers";
import {
  enqueueJob,
  ensureJobSchedulerStarted,
  JobConflictError,
  JobQueueBackpressureError,
  JobWaitTimeoutError,
  toPublicJobSummary,
  waitForJob,
} from "@/lib/job-queue";
import {
  ensureOpenSearchTemplate,
  flushOpenSearchBuffer,
  getOpenSearchSinkStats,
  probeOpenSearch,
  queryOpenSearchLogs,
} from "@/lib/opensearch-sink";
import { runWithTenant } from "@/lib/tenant-context";
import type { OpenSearchAuthType } from "@/lib/types";

const ADMIN_LOG_ACTIONS = new Set([
  "probe_opensearch",
  "init_opensearch_template",
  "flush_opensearch",
  "backfill_opensearch",
  "save_opensearch_secret",
  "prune_logs",
]);

const SECRET_OVERRIDE_KEY_RE = /password|passwd|secret|api[-_]?key|token|authorization/i;
const VALID_OS_AUTH_TYPES = new Set<OpenSearchAuthType>(["none", "basic", "api_key"]);

function sanitizeOpenSearchOverride(raw: unknown):
  | {
      ok: true;
      override?: {
        url?: string;
        indexPrefix?: string;
        authType?: OpenSearchAuthType;
        username?: string;
        allowInsecureTls?: boolean;
      };
    }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, override: undefined };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid OpenSearch override payload." };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (SECRET_OVERRIDE_KEY_RE.test(key)) {
      return {
        ok: false,
        error: "Save OpenSearch credentials via Settings before running backfill.",
      };
    }
  }

  const out: {
    url?: string;
    indexPrefix?: string;
    authType?: OpenSearchAuthType;
    username?: string;
    allowInsecureTls?: boolean;
  } = {};
  if (typeof obj.url === "string") out.url = obj.url.trim();
  if (typeof obj.indexPrefix === "string") out.indexPrefix = obj.indexPrefix.trim();
  if (typeof obj.authType === "string" && VALID_OS_AUTH_TYPES.has(obj.authType as OpenSearchAuthType)) {
    out.authType = obj.authType as OpenSearchAuthType;
  }
  if (typeof obj.username === "string") out.username = obj.username.trim();
  if (typeof obj.allowInsecureTls === "boolean") out.allowInsecureTls = obj.allowInsecureTls;
  return { ok: true, override: out };
}

export async function GET(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const isAdmin = auth.user.role === "admin";
    const scopedUserId = isAdmin ? undefined : auth.user.id;

    const url = new URL(req.url);
    const sourceParam = (url.searchParams.get("source") || "auto") as "auto" | "opensearch" | "local";
    const level = url.searchParams.get("level") || "";
    const category = url.searchParams.get("category") || "";
    const traceId = url.searchParams.get("traceId") || "";
    const q = url.searchParams.get("q") || "";
    const date = url.searchParams.get("date") || "";
    const parsedLimit = Number(url.searchParams.get("limit") || 100);
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(1000, Math.round(parsedLimit)))
      : 100;
    const download = url.searchParams.get("download") === "1";

    const dates = listLogDates();

    if (download) {
      const targetDate = date || dates[0] || new Date().toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
        return NextResponse.json(
          { ok: false, error: "Invalid log date format (expected YYYY-MM-DD)" },
          { status: 400 }
        );
      }
      if (isAdmin) {
        const filePath = getRawLogFilePath(targetDate);
        if (!filePath) {
          return NextResponse.json(
            { ok: false, error: `No local log file for ${targetDate}` },
            { status: 404 }
          );
        }
        const raw = fs.readFileSync(filePath, "utf8");
        return new NextResponse(raw, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Content-Disposition": `attachment; filename="heimdall-${targetDate}.jsonl"`,
          },
        });
      }
      const userEntries = readLocalLogsForDate(targetDate, auth.user.id);
      const raw = userEntries.map((e) => JSON.stringify(e)).join("\n") + (userEntries.length ? "\n" : "");
      return new NextResponse(raw, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": `attachment; filename="heimdall-${auth.user.slug}-${targetDate}.jsonl"`,
        },
      });
    }

    const loggingCfg = isMultiUserInitialized()
      ? loadGlobalConfig().logging
      : loadConfig().logging;
    const sinkStats = getOpenSearchSinkStats();
    const wantOpenSearch =
      sourceParam === "opensearch" ||
      (sourceParam === "auto" && loggingCfg.opensearch.enabled);

    let openSearchError: string | undefined;

    if (wantOpenSearch) {
      const osRes = await queryOpenSearchLogs({
        level: level || undefined,
        category: category || undefined,
        traceId: traceId || undefined,
        q: q || undefined,
        date: date || undefined,
        limit,
        userId: scopedUserId,
      });
      if (osRes.ok) {
        return NextResponse.json({
          ok: true,
          source: "opensearch",
          entries: osRes.entries,
          total: osRes.total,
          stats: osRes.stats,
          dates,
          sinkStats: isAdmin ? sinkStats : undefined,
          hasOpenSearchSecret: isAdmin ? hasOpenSearchSecret() : false,
        });
      }
      openSearchError = osRes.error;
      if (sourceParam === "opensearch") {
        return NextResponse.json(
          {
            ok: false,
            source: "opensearch",
            error: osRes.error || "OpenSearch query failed",
            entries: [],
            total: 0,
            stats: osRes.stats,
            dates,
            sinkStats: isAdmin ? sinkStats : undefined,
            hasOpenSearchSecret: isAdmin ? hasOpenSearchSecret() : false,
          },
          { status: 502 }
        );
      }
    }

    const localRes = readLocalLogs({
      level: level || undefined,
      category: category || undefined,
      traceId: traceId || undefined,
      q: q || undefined,
      date: date || undefined,
      limit,
      userId: scopedUserId,
    });

    return NextResponse.json({
      ok: true,
      source: "local",
      openSearchError,
      entries: localRes.entries,
      total: localRes.total,
      stats: localRes.stats,
      dates,
      sinkStats: isAdmin ? sinkStats : undefined,
      hasOpenSearchSecret: isAdmin ? hasOpenSearchSecret() : false,
    });
  });
}

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const reqTraceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id")) || createTraceId();
    try {
      const body = await req.json();
      const action = String(body?.action || "");

      if (ADMIN_LOG_ACTIONS.has(action) && auth.user.role !== "admin") {
        return NextResponse.json(
          { ok: false, error: "Administrator access required for OpenSearch/log management" },
          { status: 403 }
        );
      }

      if (action === "client_error") {
        const clientTraceId = sanitizeTraceId(body?.traceId) || reqTraceId;
        const loggingCfg = isMultiUserInitialized()
          ? loadGlobalConfig().logging
          : loadConfig().logging;
        if (!loggingCfg.captureClientErrors) {
          return NextResponse.json({ ok: true, ignored: true });
        }
      logWarn({
        traceId: clientTraceId,
        category: "client.errors",
        event: String(body.event || "ui.action_failed"),
        ok: false,
        error: String(body.error || "Client action failed"),
        meta: {
          route: body.route ? String(body.route) : undefined,
          viewportWidth: typeof body.viewportWidth === "number" ? body.viewportWidth : undefined,
          actionName: body.actionName ? String(body.actionName) : undefined,
        },
      });
      return NextResponse.json({ ok: true, traceId: clientTraceId });
    }

    if (action === "probe_opensearch") {
      const probe = await probeOpenSearch(body.override);
      let templateResult: { ok: boolean; templateName: string; error?: string } | undefined;
      if (probe.ok && body.initTemplate) {
        templateResult = await ensureOpenSearchTemplate(body.override);
      }
      if (probe.ok) {
        logInfo({
          traceId: reqTraceId,
          category: "observability.opensearch",
          event: "opensearch.probed",
          ok: true,
          durationMs: probe.latencyMs,
          meta: {
            clusterName: probe.clusterName,
            version: probe.version,
            templateInitialized: templateResult?.ok,
            templateName: templateResult?.templateName,
          },
        });
      } else {
        logWarn({
          traceId: reqTraceId,
          category: "observability.opensearch",
          event: "opensearch.probe_failed",
          ok: false,
          durationMs: probe.latencyMs,
          error: probe.error,
          meta: { endpoint: probe.endpoint },
        });
      }
      return NextResponse.json({
        ...probe,
        template: templateResult,
        sinkStats: getOpenSearchSinkStats(),
        traceId: reqTraceId,
      });
    }

    if (action === "init_opensearch_template") {
      const tpl = await ensureOpenSearchTemplate(body.override);
      logInfo({
        traceId: reqTraceId,
        category: "observability.opensearch",
        event: tpl.ok ? "opensearch.template_ready" : "opensearch.template_failed",
        ok: tpl.ok,
        error: tpl.error,
        meta: { templateName: tpl.templateName },
      });
      return NextResponse.json({ ...tpl, traceId: reqTraceId });
    }

    if (action === "flush_opensearch") {
      const res = await flushOpenSearchBuffer(true);
      return NextResponse.json({
        ...res,
        sinkStats: getOpenSearchSinkStats(),
        traceId: reqTraceId,
      });
    }

    if (action === "backfill_opensearch") {
      const parsed = sanitizeOpenSearchOverride(body.override);
      if (!parsed.ok) {
        return NextResponse.json(
          { ok: false, error: parsed.error, traceId: reqTraceId },
          { status: 400 }
        );
      }
      const dateStr = body.date ? String(body.date).trim() : "";
      registerDefaultJobHandlers();
      ensureJobSchedulerStarted();

      const { job: queueJob, deduplicated } = enqueueJob({
        user: auth.user,
        type: "logs.backfill",
        pool: "io_local",
        stage: "backfill",
        priority: 20,
        maxAttempts: 3,
        idempotencyKey: `logs:backfill:${dateStr || "latest"}`,
        payload: {
          ...(dateStr ? { date: dateStr } : {}),
          ...(parsed.override ? { override: parsed.override } : {}),
        },
        progressTotal: 1,
        progressLabel: dateStr ? `Backfilling logs for ${dateStr}` : "Backfilling latest logs",
        traceId: reqTraceId,
      });

      const sync = Boolean(body.sync);
      if (!sync) {
        return NextResponse.json(
          {
            ok: true,
            async: true,
            deduplicated,
            queueJob: toPublicJobSummary(queueJob),
            sinkStats: getOpenSearchSinkStats(),
            traceId: reqTraceId,
          },
          { status: 202 }
        );
      }

      const done = await waitForJob(queueJob.id, { timeoutMs: 120_000 });
      if (done.status === "failed" && done.errorCode === "OPENSEARCH_TEMPLATE_FAILED") {
        return NextResponse.json(
          {
            ok: false,
            indexed: 0,
            failed: Number(done.checkpoint?.failed || 0),
            error: done.errorMessage || "Failed to initialize OpenSearch template before backfill.",
            sinkStats: getOpenSearchSinkStats(),
            traceId: reqTraceId,
          },
          { status: 502 }
        );
      }
      if (done.status === "failed") {
        return NextResponse.json(
          {
            ok: false,
            error: done.errorMessage || "Backfill failed",
            sinkStats: getOpenSearchSinkStats(),
            traceId: reqTraceId,
          },
          { status: 500 }
        );
      }
      if (done.status === "cancelled") {
        return NextResponse.json(
          {
            ok: false,
            error: done.errorMessage || "Backfill cancelled",
            sinkStats: getOpenSearchSinkStats(),
            traceId: reqTraceId,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({
        ...(done.result || {}),
        sinkStats: getOpenSearchSinkStats(),
        traceId: reqTraceId,
      });
    }

    if (action === "save_opensearch_secret") {
      const secretType = body.secretType === "api_key" ? "api_key" : "basic";
      const val = String(body.secretValue || "");
      if (secretType === "api_key") {
        saveOpenSearchApiKey(val);
      } else {
        saveOpenSearchPassword(val);
      }
      logInfo({
        traceId: reqTraceId,
        category: "wardrobe.mutations",
        event: "secrets.opensearch_updated",
        ok: true,
        meta: { secretType, operation: val.trim() ? "set" : "cleared" },
      });
      return NextResponse.json({
        ok: true,
        hasOpenSearchSecret: hasOpenSearchSecret(),
        traceId: reqTraceId,
      });
    }

    if (action === "prune_logs") {
      const retentionDays =
        typeof body.retentionDays === "number" ? body.retentionDays : undefined;
      registerDefaultJobHandlers();
      ensureJobSchedulerStarted();

      const { job: queueJob, deduplicated } = enqueueJob({
        user: auth.user,
        type: "logs.prune",
        pool: "io_local",
        stage: "prune",
        priority: 20,
        maxAttempts: 1,
        idempotencyKey: "logs:prune",
        payload: retentionDays !== undefined ? { retentionDays } : {},
        progressTotal: 1,
        progressLabel: "Pruning old logs",
        traceId: reqTraceId,
      });

      if (body.async === true) {
        return NextResponse.json(
          {
            ok: true,
            async: true,
            deduplicated,
            queueJob: toPublicJobSummary(queueJob),
            traceId: reqTraceId,
          },
          { status: 202 }
        );
      }

      const done = await waitForJob(queueJob.id, { timeoutMs: 60_000 });
      if (done.status === "failed") {
        return NextResponse.json(
          { ok: false, error: done.errorMessage || "Log prune failed", traceId: reqTraceId },
          { status: 500 }
        );
      }
      return NextResponse.json({
        ...(done.result || { ok: true, removed: 0, dates: listLogDates() }),
        traceId: reqTraceId,
      });
    }

    return NextResponse.json({ ok: false, error: "Unknown logs action" }, { status: 400 });
    } catch (err) {
      if (err instanceof JobQueueBackpressureError) {
        return NextResponse.json(
          { ok: false, error: err.message, code: err.code, traceId: reqTraceId },
          { status: 429 }
        );
      }
      if (err instanceof JobConflictError) {
        return NextResponse.json(
          { ok: false, error: err.message, code: "JOB_CONFLICT", traceId: reqTraceId },
          { status: 409 }
        );
      }
      if (err instanceof JobWaitTimeoutError) {
        return NextResponse.json(
          { ok: false, error: err.message, code: "JOB_TIMEOUT", traceId: reqTraceId },
          { status: 504 }
        );
      }
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Logs API error" },
        { status: 500 }
      );
    }
  });
}

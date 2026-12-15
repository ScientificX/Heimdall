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
  pruneOldLogs,
  readLocalLogs,
  readLocalLogsForDate,
} from "@/lib/logger";
import {
  backfillEntriesToOpenSearch,
  ensureOpenSearchTemplate,
  flushOpenSearchBuffer,
  getOpenSearchSinkStats,
  probeOpenSearch,
  queryOpenSearchLogs,
} from "@/lib/opensearch-sink";
import { runWithTenant } from "@/lib/tenant-context";

const ADMIN_LOG_ACTIONS = new Set([
  "probe_opensearch",
  "init_opensearch_template",
  "flush_opensearch",
  "backfill_opensearch",
  "save_opensearch_secret",
  "prune_logs",
]);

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
    const reqTraceId = req.headers.get("x-heimdall-trace-id")?.trim() || createTraceId();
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
        const loggingCfg = isMultiUserInitialized()
          ? loadGlobalConfig().logging
          : loadConfig().logging;
        if (!loggingCfg.captureClientErrors) {
          return NextResponse.json({ ok: true, ignored: true });
        }
      logWarn({
        traceId: String(body.traceId || reqTraceId),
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
      return NextResponse.json({ ok: true, traceId: String(body.traceId || reqTraceId) });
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
      const entries = readLocalLogsForDate(body.date ? String(body.date) : undefined);
      const tpl = await ensureOpenSearchTemplate(body.override);
      if (!tpl.ok) {
        logWarn({
          traceId: reqTraceId,
          category: "observability.opensearch",
          event: "opensearch.backfill_failed",
          ok: false,
          error: tpl.error || "Template setup failed",
        });
        return NextResponse.json(
          {
            ok: false,
            indexed: 0,
            failed: entries.length,
            error: tpl.error || "Failed to initialize OpenSearch template before backfill.",
            sinkStats: getOpenSearchSinkStats(),
            traceId: reqTraceId,
          },
          { status: 502 }
        );
      }
      const res = await backfillEntriesToOpenSearch(entries, body.override);
      logInfo({
        traceId: reqTraceId,
        category: "observability.opensearch",
        event: "opensearch.backfill_complete",
        ok: res.ok,
        error: res.error,
        meta: { total: entries.length, indexed: res.indexed, failed: res.failed },
      });
      return NextResponse.json({
        ...res,
        total: entries.length,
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
      const removed = pruneOldLogs(
        typeof body.retentionDays === "number" ? body.retentionDays : undefined
      );
      logInfo({
        traceId: reqTraceId,
        category: "observability.logs",
        event: "logs.pruned",
        ok: true,
        meta: { removedFiles: removed },
      });
      return NextResponse.json({ ok: true, removed, dates: listLogDates(), traceId: reqTraceId });
    }

    return NextResponse.json({ ok: false, error: "Unknown logs action" }, { status: 400 });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Logs API error" },
        { status: 500 }
      );
    }
  });
}

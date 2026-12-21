import {
  listLogDates,
  logInfo,
  logWarn,
  pruneOldLogs,
  readLocalLogsForDate,
} from "../../observability/logger";

/**
 * @module lib/jobs/handlers/logs
 * OWNS: Durable job handlers for `logs.backfill` (local JSONL -> OpenSearch) and `logs.prune`.
 * COLLABORATORS: `../observability/logger`, `../observability/opensearch-sink`, registered by `./handlers.ts`
 * INVARIANTS & TRAPS: Checkpoints OpenSearch backfill results cleanly without raw secrets.
 * DEBUG TRIAGE: Backfill reports partial/skipped entries -> `handleLogsBackfillJob()`.
 */
import {
  backfillEntriesToOpenSearch,
  ensureOpenSearchTemplate,
} from "../../observability/opensearch-sink";
import { FatalJobError, type JobHandlerContext, type JobStageOutcome } from "../queue";
import type { OpenSearchAuthType } from "../../../types";

export async function handleLogsBackfillJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as {
    date?: string;
    override?: {
      url?: string;
      indexPrefix?: string;
      authType?: OpenSearchAuthType;
      username?: string;
      allowInsecureTls?: boolean;
    };
  };
  const date = typeof payload.date === "string" && payload.date ? payload.date : undefined;
  const override = payload.override;
  const entries = readLocalLogsForDate(date);
  const tpl = await ensureOpenSearchTemplate(override);
  if (!tpl.ok) {
    logWarn({
      traceId: ctx.job.traceId,
      jobId: ctx.job.id,
      category: "observability.opensearch",
      event: "opensearch.backfill_failed",
      ok: false,
      error: tpl.error || "Template setup failed",
    });
    throw new FatalJobError(
      tpl.error || "Failed to initialize OpenSearch template before backfill.",
      {
        code: "OPENSEARCH_TEMPLATE_FAILED",
        checkpoint: { failed: entries.length },
      }
    );
  }

  const res = await backfillEntriesToOpenSearch(entries, override);
  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "observability.opensearch",
    event: "opensearch.backfill_complete",
    ok: res.ok,
    error: res.error,
    meta: { total: entries.length, indexed: res.indexed, failed: res.failed },
  });

  const total = Math.max(1, entries.length);
  return {
    outcome: "completed",
    result: {
      ...res,
      total: entries.length,
    },
    progressDone: total,
    progressTotal: total,
    progressLabel: res.ok
      ? `Backfilled ${res.indexed} log event(s)`
      : `Backfill incomplete (${res.indexed}/${entries.length})`,
  };
}

export async function handleLogsPruneJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as { retentionDays?: number };
  const retentionDays =
    typeof payload.retentionDays === "number" && Number.isFinite(payload.retentionDays)
      ? payload.retentionDays
      : undefined;
  const removed = pruneOldLogs(retentionDays);
  const dates = listLogDates();
  logInfo({
    traceId: ctx.job.traceId,
    jobId: ctx.job.id,
    category: "observability.logs",
    event: "logs.pruned",
    ok: true,
    meta: { removedFiles: removed },
  });
  return {
    outcome: "completed",
    result: { ok: true, removed, dates },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: `Pruned ${removed} log file(s)`,
  };
}

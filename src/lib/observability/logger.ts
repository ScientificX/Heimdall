import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  getRootDataDir,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
} from "../core/config";
import { enqueueOpenSearchDoc } from "./opensearch-sink";
import { getCurrentTenant } from "../core/tenant-context";
import type { LoggingConfig, LogLevel, StructuredLogEntry } from "../../types";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SECRET_KEY_RE =
  /password|passwd|secret|token|csrf|cookie|credential|api[-_]?key|^authorization$/i;
const MAX_DAILY_LOG_BYTES = 10 * 1024 * 1024;
const LAST_PRUNE_GLOBAL = "__heimdallLastLogPruneMs";

function getLogsDir(): string {
  return path.join(getRootDataDir(), "logs");
}

function getEffectiveLoggingConfig(): LoggingConfig {
  try {
    if (isMultiUserInitialized()) {
      return loadGlobalConfig().logging;
    }
    return loadConfig().logging;
  } catch {
    return DEFAULT_CONFIG.logging;
  }
}

function logFileNameForDate(dateStr: string): string {
  return `heimdall-${dateStr}.jsonl`;
}

export const TRACE_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export function createTraceId(): string {
  const tsPart = Date.now().toString(36);
  const randPart = crypto.randomBytes(2).toString("hex");
  return `tr_${tsPart}_${randPart}`;
}

export function sanitizeTraceId(raw?: string | null): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (TRACE_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return createTraceId();
}

function computeEventId(ts: string, traceId: string, category: string, event: string): string {
  const nonce = crypto.randomBytes(4).toString("hex");
  const digest = crypto
    .createHash("sha1")
    .update(`${ts}|${traceId}|${category}|${event}|${nonce}`)
    .digest("hex")
    .slice(0, 16);
  return `evt_${digest}`;
}

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 5) return "[max-depth]";

  if (typeof value === "string") {
    const dataUriMatch = value.match(/^data:image\/[a-z0-9+]+;base64,([A-Za-z0-9+/=\s]+)$/i);
    if (dataUriMatch) {
      const kb = Math.round((dataUriMatch[1].length * 0.75) / 1024);
      return `<base64:${kb}KB>`;
    }
    if (value.length > 512 && /^[A-Za-z0-9+/=\r\n]+$/.test(value.slice(0, 256))) {
      const kb = Math.round((value.length * 0.75) / 1024);
      return `<base64:${kb}KB>`;
    }
    if (/(?:sk-[a-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})/i.test(value)) {
      return "[REDACTED]";
    }
    if (value.length > 1200) {
      return `${value.slice(0, 1200)}...[truncated]`;
    }
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (value instanceof Error) {
    return sanitizeForLog(value.message);
  }

  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeForLog(item, depth + 1));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

export function pruneOldLogs(retentionDaysOverride?: number): number {
  const cfg = getEffectiveLoggingConfig();
  const keepDays = Math.max(1, retentionDaysOverride ?? cfg.retentionDays ?? 14);
  const dir = getLogsDir();
  if (!fs.existsSync(dir)) return 0;

  const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  let removed = 0;

  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/^heimdall-(\d{4}-\d{2}-\d{2})\.jsonl$/);
    if (!m) continue;
    const fileTs = Date.parse(`${m[1]}T23:59:59.999Z`);
    if (Number.isFinite(fileTs) && fileTs < cutoffMs) {
      try {
        fs.unlinkSync(path.join(dir, name));
        removed += 1;
      } catch {
        // ignore cleanup errors
      }
    }
  }
  return removed;
}

function maybePeriodicPrune(): void {
  const g = globalThis as unknown as Record<string, number | undefined>;
  const now = Date.now();
  const last = g[LAST_PRUNE_GLOBAL] || 0;
  if (now - last < 60 * 60 * 1000) return;
  g[LAST_PRUNE_GLOBAL] = now;
  pruneOldLogs();
}

export function logEvent(params: {
  level?: LogLevel;
  traceId?: string;
  jobId?: string;
  category: string;
  event: string;
  ok?: boolean;
  durationMs?: number;
  signatureHash?: string;
  message?: string;
  error?: string;
  meta?: Record<string, unknown>;
}): void {
  try {
    const cfg = getEffectiveLoggingConfig();
    const level: LogLevel = params.level || "info";
    const configuredMin = LEVEL_RANK[cfg.level || "info"] ?? LEVEL_RANK.info;
    if (LEVEL_RANK[level] < configuredMin) {
      return;
    }

    const ts = new Date().toISOString();
    const traceId = sanitizeTraceId(params.traceId);
    const jobId =
      typeof params.jobId === "string" && params.jobId.trim()
        ? params.jobId.trim().slice(0, 80)
        : undefined;
    const tenant = getCurrentTenant();
    const entry: StructuredLogEntry = {
      "@timestamp": ts,
      eventId: computeEventId(ts, traceId, params.category, params.event),
      level,
      traceId,
      ...(jobId ? { jobId } : {}),
      service: "heimdall",
      category: params.category,
      event: params.event,
      ...(tenant ? { userId: tenant.id, userSlug: tenant.slug } : {}),
      ...(params.ok !== undefined ? { ok: params.ok } : {}),
      ...(params.durationMs !== undefined ? { durationMs: Math.round(params.durationMs) } : {}),
      ...(params.signatureHash ? { signatureHash: params.signatureHash } : {}),
      ...(params.message ? { message: String(sanitizeForLog(params.message)) } : {}),
      ...(params.error ? { error: String(sanitizeForLog(params.error)) } : {}),
      ...(params.meta ? { meta: sanitizeForLog(params.meta) as Record<string, unknown> } : {}),
    };

    const logsDir = getLogsDir();
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, logFileNameForDate(ts.slice(0, 10)));

    let canWrite = true;
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      if (st.size >= MAX_DAILY_LOG_BYTES) {
        canWrite = false;
      }
    }
    if (canWrite) {
      fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    }

    maybePeriodicPrune();

    if (cfg.logStdout) {
      const timeOnly = ts.slice(11, 19);
      const jobStr = entry.jobId ? ` job=${entry.jobId}` : "";
      const durStr = entry.durationMs !== undefined ? ` durationMs=${entry.durationMs}` : "";
      const hashStr = entry.signatureHash ? ` #${entry.signatureHash}` : "";
      const errStr = entry.error ? ` err="${entry.error}"` : "";
      const msgStr = entry.message ? ` — ${entry.message}` : "";
      process.stdout.write(
        `[${timeOnly}] [${level.toUpperCase()}] [${traceId}] [${params.category}] ${params.event}${jobStr}${hashStr}${durStr}${msgStr}${errStr}\n`
      );
    }

    enqueueOpenSearchDoc(entry);
  } catch {
    // Logging must never crash caller execution
  }
}

export const logDebug = (p: Omit<Parameters<typeof logEvent>[0], "level">) =>
  logEvent({ ...p, level: "debug" });
export const logInfo = (p: Omit<Parameters<typeof logEvent>[0], "level">) =>
  logEvent({ ...p, level: "info" });
export const logWarn = (p: Omit<Parameters<typeof logEvent>[0], "level">) =>
  logEvent({ ...p, level: "warn" });
export const logError = (p: Omit<Parameters<typeof logEvent>[0], "level">) =>
  logEvent({ ...p, level: "error" });

export function listLogDates(): string[] {
  const dir = getLogsDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((f) => f.match(/^heimdall-(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1])
    .filter((d): d is string => Boolean(d))
    .sort((a, b) => b.localeCompare(a));
}

export function getRawLogFilePath(dateStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const full = path.join(getLogsDir(), logFileNameForDate(dateStr));
  return fs.existsSync(full) ? full : null;
}

export function readLocalLogsForDate(dateStr?: string, userId?: string): StructuredLogEntry[] {
  const dates = dateStr ? [dateStr] : listLogDates();
  const entries: StructuredLogEntry[] = [];
  for (const d of dates) {
    const filePath = getRawLogFilePath(d);
    if (!filePath) continue;
    try {
      const lines = fs.readFileSync(filePath, "utf8").split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Partial<StructuredLogEntry>;
          if (!parsed || typeof parsed["@timestamp"] !== "string") continue;
          if (userId && parsed.userId !== userId) continue;
          entries.push(parsed as StructuredLogEntry);
        } catch {
          // skip malformed line
        }
      }
    } catch {
      // ignore unreadable file
    }
  }
  entries.sort((a, b) => b["@timestamp"].localeCompare(a["@timestamp"]));
  return entries;
}

export function readLocalLogs(params: {
  level?: string;
  category?: string;
  traceId?: string;
  q?: string;
  date?: string;
  limit?: number;
  userId?: string;
}): {
  entries: StructuredLogEntry[];
  total: number;
  stats: {
    errors24h: number;
    rendersToday: number;
    bridgeJobs24h: number;
    p95RenderMs: number | null;
  };
} {
  const all = readLocalLogsForDate(params.date || undefined, params.userId);
  const nowMs = Date.now();
  const cutoff24h = nowMs - 24 * 60 * 60 * 1000;
  const todayPrefix = new Date().toISOString().slice(0, 10);

  let errors24h = 0;
  let rendersToday = 0;
  let bridgeJobs24h = 0;
  const renderDurations: number[] = [];

  for (const e of all) {
    const eMs = Date.parse(e["@timestamp"]);
    if (e.level === "error" && Number.isFinite(eMs) && eMs >= cutoff24h) {
      errors24h += 1;
    }
    if (
      e.category === "imgen.gateway" &&
      e.event === "render.complete" &&
      e["@timestamp"].startsWith(todayPrefix)
    ) {
      rendersToday += 1;
    }
    if (
      e.category === "imgen.gateway" &&
      e.event === "render.complete" &&
      Number.isFinite(eMs) &&
      eMs >= cutoff24h &&
      typeof e.durationMs === "number"
    ) {
      renderDurations.push(e.durationMs);
    }
    if (
      e.category === "antigravity.bridge" &&
      e.event === "dispatch.success" &&
      Number.isFinite(eMs) &&
      eMs >= cutoff24h
    ) {
      bridgeJobs24h += 1;
    }
  }

  let p95RenderMs: number | null = null;
  if (renderDurations.length > 0) {
    renderDurations.sort((a, b) => a - b);
    p95RenderMs = renderDurations[Math.min(renderDurations.length - 1, Math.floor(renderDurations.length * 0.95))];
  }

  const query = (params.q || "").trim().toLowerCase();
  const filtered = all.filter((e) => {
    if (params.level && e.level !== params.level) return false;
    if (params.category && e.category !== params.category) return false;
    if (params.traceId && e.traceId !== params.traceId) return false;
    if (query) {
      const hay = `${e.traceId} ${e.category} ${e.event} ${e.signatureHash || ""} ${e.message || ""} ${e.error || ""} ${e.meta ? JSON.stringify(e.meta) : ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const limit = Math.min(300, Math.max(1, params.limit || 100));
  return {
    entries: filtered.slice(0, limit),
    total: filtered.length,
    stats: {
      errors24h,
      rendersToday,
      bridgeJobs24h,
      p95RenderMs,
    },
  };
}

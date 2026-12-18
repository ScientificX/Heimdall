import http from "node:http";
import https from "node:https";
import {
  DEFAULT_CONFIG,
  getOpenSearchApiKey,
  getOpenSearchPassword,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
} from "../core/config";
import type {
  OpenSearchConfig,
  OpenSearchSinkStats,
  StructuredLogEntry,
} from "../../types";

interface SinkRuntimeState {
  buffer: StructuredLogEntry[];
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  shippedCount: number;
  failedCount: number;
  consecutiveFailures: number;
  lastFlushAt: string | null;
  lastError: string | null;
  circuitOpenUntilMs: number;
}

const GLOBAL_SINK_KEY = "__heimdallOpenSearchSinkState";

function getSinkState(): SinkRuntimeState {
  const g = globalThis as unknown as Record<string, SinkRuntimeState | undefined>;
  if (!g[GLOBAL_SINK_KEY]) {
    g[GLOBAL_SINK_KEY] = {
      buffer: [],
      flushTimer: null,
      flushing: false,
      shippedCount: 0,
      failedCount: 0,
      consecutiveFailures: 0,
      lastFlushAt: null,
      lastError: null,
      circuitOpenUntilMs: 0,
    };
  }
  return g[GLOBAL_SINK_KEY]!;
}

export function resolveOpenSearchBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "http://127.0.0.1:9200").trim().replace(/\/+$/, "");
  if (process.env.DOCKER_CONTAINER === "1") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        parsed.hostname = "host.docker.internal";
        return parsed.toString().replace(/\/+$/, "");
      }
    } catch {
      // keep raw trimmed URL
    }
  }
  return trimmed;
}

function resolveEffectiveOsConfig(override?: Partial<OpenSearchConfig>): OpenSearchConfig {
  let base = DEFAULT_CONFIG.logging.opensearch;
  try {
    base = isMultiUserInitialized()
      ? loadGlobalConfig().logging.opensearch
      : loadConfig().logging.opensearch;
  } catch {
    base = DEFAULT_CONFIG.logging.opensearch;
  }
  const merged = { ...base, ...(override || {}) };
  return {
    ...merged,
    url: resolveOpenSearchBaseUrl(merged.url),
    indexPrefix: (merged.indexPrefix || "heimdall-logs").trim().replace(/[^a-z0-9_-]/gi, "-").toLowerCase(),
  };
}

function buildAuthHeaders(cfg: OpenSearchConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cfg.authType === "basic") {
    const pass = getOpenSearchPassword();
    if (cfg.username && pass) {
      headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${pass}`).toString("base64")}`;
    }
  } else if (cfg.authType === "api_key") {
    const apiKey = getOpenSearchApiKey();
    if (apiKey) {
      headers.Authorization =
        apiKey.includes(" ") ? apiKey : `ApiKey ${apiKey}`;
    }
  }
  return headers;
}

async function osHttpRequest(opts: {
  cfg: OpenSearchConfig;
  method: "GET" | "POST" | "PUT";
  path: string;
  body?: string;
  contentType?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; status: number; raw: string; json: Record<string, unknown> | null; error?: string }> {
  const { cfg, method, path: reqPath, body, contentType = "application/json", timeoutMs = 5000 } = opts;

  let parsedUrl: URL;
  try {
    const base = cfg.url.endsWith("/") ? cfg.url.slice(0, -1) : cfg.url;
    parsedUrl = new URL(`${base}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      raw: "",
      json: null,
      error: err instanceof Error ? err.message : "Invalid OpenSearch URL",
    };
  }

  const isHttps = parsedUrl.protocol === "https:";
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...buildAuthHeaders(cfg),
  };
  if (body !== undefined) {
    headers["Content-Type"] = contentType;
    headers["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
  }

  const agent = isHttps && cfg.allowInsecureTls ? new https.Agent({ rejectUnauthorized: false }) : undefined;

  return new Promise((resolve) => {
    const mod = isHttps ? https : http;
    const req = mod.request(
      parsedUrl,
      {
        method,
        headers,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          const status = res.statusCode || 0;
          const ok = status >= 200 && status < 300;
          const osErrObj = json?.error as { reason?: string; type?: string } | string | undefined;
          const errMsg = !ok
            ? typeof osErrObj === "string"
              ? osErrObj
              : osErrObj?.reason || `OpenSearch HTTP ${status}`
            : undefined;
          resolve({ ok, status, raw, json, error: errMsg });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`OpenSearch request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      resolve({
        ok: false,
        status: 0,
        raw: "",
        json: null,
        error: err.message || "OpenSearch network failure",
      });
    });

    if (body !== undefined) {
      req.write(body, "utf8");
    }
    req.end();
  });
}

function indexNameForTimestamp(prefix: string, tsIso: string): string {
  const datePart = (tsIso || new Date().toISOString()).slice(0, 10).replace(/-/g, ".");
  return `${prefix}-${datePart}`;
}

function buildBulkNdjson(entries: StructuredLogEntry[], prefix: string): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const idxName = indexNameForTimestamp(prefix, entry["@timestamp"]);
    lines.push(JSON.stringify({ index: { _index: idxName, _id: entry.eventId } }));
    lines.push(JSON.stringify(entry));
  }
  return `${lines.join("\n")}\n`;
}

function scheduleFlush(): void {
  const st = getSinkState();
  if (st.flushTimer) return;
  const cfg = resolveEffectiveOsConfig();
  const delay = Math.max(500, cfg.flushIntervalMs || 3000);
  st.flushTimer = setTimeout(() => {
    st.flushTimer = null;
    void flushOpenSearchBuffer();
  }, delay);
  if (typeof st.flushTimer.unref === "function") {
    st.flushTimer.unref();
  }
}

export function enqueueOpenSearchDoc(entry: StructuredLogEntry): void {
  const cfg = resolveEffectiveOsConfig();
  if (!cfg.enabled) return;

  const st = getSinkState();
  if (st.buffer.length >= 500) {
    st.buffer.shift();
  }
  st.buffer.push(entry);

  if (Date.now() < st.circuitOpenUntilMs) {
    return;
  }

  if (st.buffer.length >= Math.max(1, cfg.batchSize || 25)) {
    void flushOpenSearchBuffer();
  } else {
    scheduleFlush();
  }
}

export async function flushOpenSearchBuffer(
  force = false
): Promise<{ ok: boolean; shipped: number; error?: string }> {
  const st = getSinkState();
  const cfg = resolveEffectiveOsConfig();

  if (!cfg.enabled) {
    return { ok: false, shipped: 0, error: "OpenSearch shipping is disabled in config." };
  }
  if (st.flushing || st.buffer.length === 0) {
    return { ok: true, shipped: 0 };
  }
  if (!force && Date.now() < st.circuitOpenUntilMs) {
    return {
      ok: false,
      shipped: 0,
      error: st.lastError || "OpenSearch circuit breaker open.",
    };
  }

  st.flushing = true;
  const batch = st.buffer.splice(0, Math.min(200, st.buffer.length));
  try {
    const ndjson = buildBulkNdjson(batch, cfg.indexPrefix);
    const res = await osHttpRequest({
      cfg,
      method: "POST",
      path: "/_bulk",
      body: ndjson,
      contentType: "application/x-ndjson",
      timeoutMs: 8000,
    });

    if (!res.ok) {
      throw new Error(res.error || `HTTP ${res.status}`);
    }

    const items = Array.isArray(res.json?.items) ? (res.json!.items as Record<string, unknown>[]) : [];
    let itemErrCount = 0;
    let firstItemErr = "";
    for (const row of items) {
      const idxRes = row.index as { status?: number; error?: { reason?: string } } | undefined;
      if (idxRes && typeof idxRes.status === "number" && idxRes.status >= 300) {
        itemErrCount += 1;
        if (!firstItemErr) {
          firstItemErr = idxRes.error?.reason || `Bulk item HTTP ${idxRes.status}`;
        }
      }
    }

    const succeeded = Math.max(0, batch.length - itemErrCount);
    st.shippedCount += succeeded;
    st.failedCount += itemErrCount;
    st.lastFlushAt = new Date().toISOString();

    if (itemErrCount > 0) {
      st.lastError = firstItemErr;
    } else {
      st.lastError = null;
      st.consecutiveFailures = 0;
      st.circuitOpenUntilMs = 0;
    }

    if (st.buffer.length > 0 && itemErrCount === 0) {
      scheduleFlush();
    }

    return { ok: itemErrCount === 0, shipped: succeeded, error: firstItemErr || undefined };
  } catch (err) {
    // Re-queue failed batch up to cap
    st.buffer = [...batch, ...st.buffer].slice(-500);
    st.failedCount += batch.length;
    st.consecutiveFailures += 1;
    const backoffSteps = [5000, 15000, 30000, 60000];
    const backoff = backoffSteps[Math.min(backoffSteps.length - 1, st.consecutiveFailures - 1)];
    st.circuitOpenUntilMs = Date.now() + backoff;
    const msg = err instanceof Error ? err.message : "OpenSearch bulk flush failed";
    st.lastError = msg;
    return { ok: false, shipped: 0, error: msg };
  } finally {
    st.flushing = false;
  }
}

export function getOpenSearchSinkStats(): OpenSearchSinkStats {
  const cfg = resolveEffectiveOsConfig();
  const st = getSinkState();
  return {
    enabled: cfg.enabled,
    bufferedCount: st.buffer.length,
    shippedCount: st.shippedCount,
    failedCount: st.failedCount,
    lastFlushAt: st.lastFlushAt,
    lastError: st.lastError,
    circuitOpenUntil: st.circuitOpenUntilMs > Date.now() ? new Date(st.circuitOpenUntilMs).toISOString() : null,
  };
}

export async function probeOpenSearch(override?: Partial<OpenSearchConfig>): Promise<{
  ok: boolean;
  clusterName?: string;
  version?: string;
  latencyMs: number;
  endpoint: string;
  error?: string;
}> {
  const cfg = resolveEffectiveOsConfig(override);
  const started = Date.now();
  const res = await osHttpRequest({
    cfg,
    method: "GET",
    path: "/",
    timeoutMs: 4500,
  });
  const latencyMs = Date.now() - started;

  if (!res.ok) {
    return {
      ok: false,
      latencyMs,
      endpoint: cfg.url,
      error: res.error || "Unable to reach OpenSearch",
    };
  }

  const st = getSinkState();
  st.consecutiveFailures = 0;
  st.circuitOpenUntilMs = 0;

  return {
    ok: true,
    clusterName: String(res.json?.cluster_name || "opensearch"),
    version: String((res.json?.version as { number?: string } | undefined)?.number || "unknown"),
    latencyMs,
    endpoint: cfg.url,
  };
}

export async function ensureOpenSearchTemplate(override?: Partial<OpenSearchConfig>): Promise<{
  ok: boolean;
  templateName: string;
  error?: string;
}> {
  const cfg = resolveEffectiveOsConfig(override);
  const templateName = `${cfg.indexPrefix}-template`;
  const templateBody = {
    index_patterns: [`${cfg.indexPrefix}-*`],
    priority: 100,
    template: {
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
      },
      mappings: {
        properties: {
          "@timestamp": { type: "date" },
          eventId: { type: "keyword" },
          traceId: { type: "keyword" },
          userId: { type: "keyword" },
          userSlug: { type: "keyword" },
          level: { type: "keyword" },
          service: { type: "keyword" },
          category: { type: "keyword" },
          event: { type: "keyword" },
          signatureHash: { type: "keyword" },
          ok: { type: "boolean" },
          durationMs: { type: "double" },
          message: {
            type: "text",
            fields: { keyword: { type: "keyword", ignore_above: 512 } },
          },
          error: {
            type: "text",
            fields: { keyword: { type: "keyword", ignore_above: 512 } },
          },
          meta: {
            type: "object",
            dynamic: true,
          },
        },
      },
    },
  };

  const res = await osHttpRequest({
    cfg,
    method: "PUT",
    path: `/_index_template/${encodeURIComponent(templateName)}`,
    body: JSON.stringify(templateBody),
    timeoutMs: 6000,
  });

  return {
    ok: res.ok,
    templateName,
    error: res.error,
  };
}

export async function backfillEntriesToOpenSearch(
  entries: StructuredLogEntry[],
  override?: Partial<OpenSearchConfig>
): Promise<{
  ok: boolean;
  indexed: number;
  failed: number;
  error?: string;
}> {
  const cfg = resolveEffectiveOsConfig(override);
  if (entries.length === 0) {
    return { ok: true, indexed: 0, failed: 0 };
  }

  let indexed = 0;
  let failed = 0;
  let lastError = "";

  for (let i = 0; i < entries.length; i += 200) {
    const chunk = entries.slice(i, i + 200);
    const ndjson = buildBulkNdjson(chunk, cfg.indexPrefix);
    const res = await osHttpRequest({
      cfg,
      method: "POST",
      path: "/_bulk",
      body: ndjson,
      contentType: "application/x-ndjson",
      timeoutMs: 12000,
    });

    if (!res.ok) {
      failed += chunk.length;
      lastError = res.error || `HTTP ${res.status}`;
      continue;
    }

    const items = Array.isArray(res.json?.items) ? (res.json!.items as Record<string, unknown>[]) : [];
    let chunkFailed = 0;
    for (const row of items) {
      const idxRes = row.index as { status?: number; error?: { reason?: string } } | undefined;
      if (idxRes && typeof idxRes.status === "number" && idxRes.status >= 300) {
        chunkFailed += 1;
        if (!lastError) lastError = idxRes.error?.reason || `Bulk HTTP ${idxRes.status}`;
      }
    }
    indexed += Math.max(0, chunk.length - chunkFailed);
    failed += chunkFailed;
  }

  const st = getSinkState();
  st.shippedCount += indexed;
  st.failedCount += failed;
  if (indexed > 0) {
    st.lastFlushAt = new Date().toISOString();
    st.lastError = failed === 0 ? null : lastError;
  }

  return {
    ok: failed === 0,
    indexed,
    failed,
    error: lastError || undefined,
  };
}

export async function queryOpenSearchLogs(params: {
  level?: string;
  category?: string;
  traceId?: string;
  q?: string;
  date?: string;
  limit?: number;
  userId?: string;
}): Promise<{
  ok: boolean;
  entries: StructuredLogEntry[];
  total: number;
  stats: {
    errors24h: number;
    rendersToday: number;
    bridgeJobs24h: number;
    p95RenderMs: number | null;
  };
  error?: string;
}> {
  const cfg = resolveEffectiveOsConfig();
  const limit = Math.min(300, Math.max(1, params.limit || 100));
  const must: Record<string, unknown>[] = [];
  const filter: Record<string, unknown>[] = [];
  const userScopeFilter: Record<string, unknown>[] = params.userId
    ? [{ term: { userId: params.userId } }]
    : [];

  if (params.userId) {
    filter.push({ term: { userId: params.userId } });
  }
  if (params.level) {
    filter.push({ term: { level: params.level } });
  }
  if (params.category) {
    filter.push({ term: { category: params.category } });
  }
  if (params.traceId) {
    filter.push({ term: { traceId: params.traceId } });
  }
  if (params.date) {
    filter.push({
      range: {
        "@timestamp": {
          gte: `${params.date}T00:00:00.000Z`,
          lte: `${params.date}T23:59:59.999Z`,
        },
      },
    });
  }
  if (params.q && params.q.trim()) {
    must.push({
      query_string: {
        query: `*${params.q.trim().replace(/["\\/:+\-&|!(){}[\]^~*?]/g, " ").trim()}*`,
        default_operator: "AND",
      },
    });
  }

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const searchBody = {
    size: limit,
    sort: [{ "@timestamp": { order: "desc" } }],
    query: {
      bool: {
        must: must.length > 0 ? must : [{ match_all: {} }],
        filter,
      },
    },
    aggs: {
      errors_24h: {
        filter: {
          bool: {
            filter: [
              ...userScopeFilter,
              { term: { level: "error" } },
              { range: { "@timestamp": { gte: since24h } } },
            ],
          },
        },
      },
      renders_today: {
        filter: {
          bool: {
            filter: [
              ...userScopeFilter,
              { term: { category: "imgen.gateway" } },
              { term: { event: "render.complete" } },
              { range: { "@timestamp": { gte: `${todayPrefix}T00:00:00.000Z` } } },
            ],
          },
        },
      },
      bridge_jobs_24h: {
        filter: {
          bool: {
            filter: [
              ...userScopeFilter,
              { term: { category: "antigravity.bridge" } },
              { term: { event: "dispatch.success" } },
              { range: { "@timestamp": { gte: since24h } } },
            ],
          },
        },
      },
      render_p95: {
        filter: {
          bool: {
            filter: [
              ...userScopeFilter,
              { term: { category: "imgen.gateway" } },
              { term: { event: "render.complete" } },
              { range: { "@timestamp": { gte: since24h } } },
            ],
          },
        },
        aggs: {
          pct: {
            percentiles: { field: "durationMs", percents: [95] },
          },
        },
      },
    },
  };

  const target = params.date
    ? `/${encodeURIComponent(indexNameForTimestamp(cfg.indexPrefix, `${params.date}T00:00:00.000Z`))}/_search?ignore_unavailable=true`
    : `/${encodeURIComponent(`${cfg.indexPrefix}-*`)}/_search?ignore_unavailable=true`;

  const res = await osHttpRequest({
    cfg,
    method: "POST",
    path: target,
    body: JSON.stringify(searchBody),
    timeoutMs: 6000,
  });

  if (!res.ok) {
    return {
      ok: false,
      entries: [],
      total: 0,
      stats: { errors24h: 0, rendersToday: 0, bridgeJobs24h: 0, p95RenderMs: null },
      error: res.error || `HTTP ${res.status}`,
    };
  }

  const hitsObj = res.json?.hits as {
    total?: { value?: number } | number;
    hits?: { _source?: StructuredLogEntry }[];
  } | undefined;
  const total =
    typeof hitsObj?.total === "number"
      ? hitsObj.total
      : Number(hitsObj?.total?.value || 0);
  const entries = (hitsObj?.hits || [])
    .map((h) => h._source)
    .filter(Boolean) as StructuredLogEntry[];

  const aggs = res.json?.aggregations as Record<string, Record<string, unknown>> | undefined;
  const p95Raw = (
    (aggs?.render_p95?.pct as { values?: { "95.0"?: number | null } } | undefined)?.values?.["95.0"]
  );

  return {
    ok: true,
    entries,
    total,
    stats: {
      errors24h: Number(aggs?.errors_24h?.doc_count || 0),
      rendersToday: Number(aggs?.renders_today?.doc_count || 0),
      bridgeJobs24h: Number(aggs?.bridge_jobs_24h?.doc_count || 0),
      p95RenderMs: typeof p95Raw === "number" && Number.isFinite(p95Raw) ? Math.round(p95Raw) : null,
    },
  };
}

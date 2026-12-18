import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createUser } from "@/lib/core/auth";
import {
  DEFAULT_GLOBAL_CONFIG,
  saveGlobalConfig,
  saveOpenSearchApiKey,
  saveOpenSearchPassword,
} from "@/lib/core/config";
import {
  createTraceId,
  getRawLogFilePath,
  listLogDates,
  logDebug,
  logError,
  logEvent,
  logInfo,
  logWarn,
  pruneOldLogs,
  readLocalLogs,
  readLocalLogsForDate,
  sanitizeForLog,
  sanitizeTraceId,
} from "@/lib/observability/logger";
import {
  backfillEntriesToOpenSearch,
  enqueueOpenSearchDoc,
  ensureOpenSearchTemplate,
  flushOpenSearchBuffer,
  getOpenSearchSinkStats,
  probeOpenSearch,
  queryOpenSearchLogs,
  resolveOpenSearchBaseUrl,
} from "@/lib/observability/opensearch-sink";
import { runWithTenant } from "@/lib/core/tenant-context";
import type { StructuredLogEntry } from "@/types";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeAuthUser } from "@/../tests/helpers/fixtures";

describe("logger and opensearch-sink", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("sanitizes traces and log payloads, prunes old logs, enforces 10 MiB cap, and scopes local queries", () => {
    createUser({ slug: "init_admin", displayName: "Init", password: "password123", role: "admin" });

    assert.match(createTraceId(), /^tr_[a-z0-9]+_[a-f0-9]+$/);
    assert.equal(sanitizeTraceId("  tr_valid_1234  "), "tr_valid_1234");
    assert.notEqual(sanitizeTraceId("bad trace\nwith spaces"), "bad trace\nwith spaces");

    const nested: Record<string, unknown> = { a: { b: { c: { d: { e: { f: { g: "deep" } } } } } } };
    const sanNested = sanitizeForLog(nested) as Record<string, unknown>;
    const deepest = (((((sanNested.a as Record<string, unknown>).b as Record<string, unknown>).c as Record<string, unknown>).d as Record<string, unknown>).e as Record<string, unknown>).f;
    assert.equal(deepest, "[max-depth]");

    assert.equal((sanitizeForLog(Array.from({ length: 50 }, (_, i) => i)) as unknown[]).length, 40);
    assert.match(String(sanitizeForLog("hello world ".repeat(150))), /\.\.\.\[truncated\]$/);
    assert.match(String(sanitizeForLog(`data:image/png;base64,${"A".repeat(2048)}`)), /^<base64:\d+KB>$/);
    assert.match(String(sanitizeForLog("A".repeat(600))), /^<base64:\d+KB>$/);
    assert.equal(sanitizeForLog("sk-secret_key_1234567890"), "[REDACTED]");
    assert.equal(sanitizeForLog("AIzaSyDummyKeyValue1234567890123"), "[REDACTED]");
    assert.equal(sanitizeForLog("Bearer token_123456789012"), "[REDACTED]");
    assert.deepEqual(
      sanitizeForLog({ password: "123", Authorization: "Bearer x", api_key: "abc", ok: true }),
      { password: "[REDACTED]", Authorization: "[REDACTED]", api_key: "[REDACTED]", ok: true }
    );
    assert.equal(sanitizeForLog(new Error("AIzaSyDummyKeyValue1234567890123")), "[REDACTED]");

    const logsDir = path.join(ws.dataDir, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const oldLog = path.join(logsDir, "heimdall-2020-01-01.jsonl");
    const keepOther = path.join(logsDir, "README.txt");
    fs.writeFileSync(oldLog, "{}\n");
    fs.writeFileSync(keepOther, "keep");
    assert.equal(pruneOldLogs(7), 1);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(keepOther), true);

    const alice = makeAuthUser({ id: "u_alice", slug: "alice" });
    const bob = makeAuthUser({ id: "u_bob", slug: "bob" });

    saveGlobalConfig({ logging: { ...DEFAULT_GLOBAL_CONFIG.logging, level: "info", logStdout: false } });
    logDebug({ category: "test", event: "skip_me" });
    runWithTenant(alice, () => {
      logInfo({ category: "imgen.gateway", event: "render.complete", durationMs: 420, ok: true, jobId: "  job_1  " });
      logError({ category: "imgen.gateway", event: "render.failed", error: "upstream err" });
    });
    runWithTenant(bob, () => {
      logWarn({ category: "antigravity.bridge", event: "dispatch.success", traceId: "tr_bob_01" });
    });

    const today = new Date().toISOString().slice(0, 10);
    assert.deepEqual(listLogDates(), [today]);
    assert.equal(getRawLogFilePath("bad-date"), null);
    assert.ok(getRawLogFilePath(today));

    // Append malformed line and missing-@timestamp object to verify skip logic
    fs.appendFileSync(getRawLogFilePath(today)!, "{not-json\n{\"level\":\"info\"}\n");
    assert.equal(readLocalLogsForDate(today, alice.id).length, 2);

    const aliceLogs = readLocalLogs({ userId: alice.id });
    assert.equal(aliceLogs.total, 2);
    assert.equal(aliceLogs.stats.errors24h, 1);
    assert.equal(aliceLogs.stats.rendersToday, 1);
    assert.equal(aliceLogs.stats.p95RenderMs, 420);

    const emptyLogs = readLocalLogs({ category: "none" });
    assert.equal(emptyLogs.total, 0);
    assert.equal(emptyLogs.stats.p95RenderMs, 420);

    // 10 MiB daily log cap skips writes once file size >= 10 MiB
    const hugeFile = getRawLogFilePath(today)!;
    const beforeSize = fs.statSync(hugeFile).size;
    fs.writeFileSync(hugeFile, Buffer.alloc(10 * 1024 * 1024, 0x20));
    logEvent({ category: "test", event: "should_not_append" });
    assert.equal(fs.statSync(hugeFile).size, 10 * 1024 * 1024);
    assert.ok(beforeSize > 0);
  });

  it("handles opensearch-sink buffering, bulk NDJSON, circuit breaker, template, backfill, and search", async () => {
    ws.setEnv("DOCKER_CONTAINER", "1");
    assert.equal(resolveOpenSearchBaseUrl("http://127.0.0.1:9200/"), "http://host.docker.internal:9200");
    assert.equal(resolveOpenSearchBaseUrl("https://search.internal:9200/"), "https://search.internal:9200");
    ws.setEnv("DOCKER_CONTAINER", undefined);

    createUser({ slug: "admin_u", displayName: "Admin", password: "password123", role: "admin" });

    const requests: Array<{ method: string; path: string; auth?: string; body: string }> = [];
    let mode: "ok" | "fail" | "partial" = "ok";

    const origHttpRequest = http.request;
    (http as unknown as { request: typeof http.request }).request = ((
      urlOrOpts: URL | string | http.RequestOptions,
      optsOrCb?: http.RequestOptions | ((res: http.IncomingMessage) => void),
      maybeCb?: (res: http.IncomingMessage) => void
    ) => {
      const parsed =
        urlOrOpts instanceof URL
          ? urlOrOpts
          : new URL(typeof urlOrOpts === "string" ? urlOrOpts : "http://127.0.0.1:9200/");
      const opts = (typeof optsOrCb === "function" ? {} : optsOrCb || {}) as http.RequestOptions;
      const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (res: http.IncomingMessage) => void;

      const reqEmitter = new EventEmitter() as http.ClientRequest & { _chunks: Buffer[] };
      const chunks: Buffer[] = [];
      (reqEmitter as unknown as { write: (d: string | Buffer) => boolean }).write = (d: string | Buffer) => {
        chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8"));
        return true;
      };
      (reqEmitter as unknown as { destroy: (err?: Error) => unknown }).destroy = (err?: Error) => {
        if (err) queueMicrotask(() => reqEmitter.emit("error", err));
        return reqEmitter;
      };
      (reqEmitter as unknown as { end: () => unknown }).end = () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const hdrs = (opts.headers || {}) as Record<string, string>;
        const reqPath = `${parsed.pathname}${parsed.search}`;
        requests.push({
          method: String(opts.method || "GET"),
          path: reqPath,
          auth: hdrs.Authorization || hdrs.authorization,
          body,
        });

        queueMicrotask(() => {
          const resEmitter = new EventEmitter() as http.IncomingMessage;
          let status = 200;
          let respBody = "{}";

          if (reqPath === "/" && String(opts.method) === "GET") {
            if (mode === "fail") {
              status = 500;
              respBody = JSON.stringify({ error: { reason: "down" } });
            } else {
              respBody = JSON.stringify({ cluster_name: "heimdall-test", version: { number: "2.18.0" } });
            }
          } else if (reqPath === "/_bulk") {
            if (mode === "fail") {
              status = 503;
              respBody = JSON.stringify({ error: "unavailable" });
            } else {
              const lines = body.trim().split("\n");
              const docCount = Math.floor(lines.length / 2);
              const items = Array.from({ length: docCount }, (_, idx) => ({
                index:
                  mode === "partial" && idx === 0
                    ? { status: 400, error: { reason: "mapper_parsing_exception" } }
                    : { status: 201 },
              }));
              respBody = JSON.stringify({ errors: mode === "partial", items });
            }
          } else if (reqPath.startsWith("/_index_template/")) {
            respBody = JSON.stringify({ acknowledged: true });
          } else if (reqPath.includes("/_search")) {
            respBody = JSON.stringify({
              hits: {
                total: { value: 1 },
                hits: [
                  {
                    _source: {
                      "@timestamp": "2026-12-17T00:00:00.000Z",
                      eventId: "evt_1",
                      level: "info",
                      traceId: "tr_1",
                      service: "heimdall",
                      category: "imgen.gateway",
                      event: "render.complete",
                      userId: "u1",
                    },
                  },
                ],
              },
              aggregations: {
                errors_24h: { doc_count: 2 },
                renders_today: { doc_count: 1 },
                bridge_jobs_24h: { doc_count: 0 },
                render_p95: { pct: { values: { "95.0": 812.4 } } },
              },
            });
          } else {
            status = 404;
          }

          resEmitter.statusCode = status;
          cb(resEmitter);
          resEmitter.emit("data", Buffer.from(respBody, "utf8"));
          resEmitter.emit("end");
        });
        return reqEmitter;
      };
      return reqEmitter;
    }) as typeof http.request;

    const osUrl = "http://127.0.0.1:19200";
    const sampleEntry = (i: number): StructuredLogEntry => ({
      "@timestamp": "2026-12-17T01:00:00.000Z",
      eventId: `evt_${i}`,
      level: "info",
      traceId: `tr_${i}`,
      service: "heimdall",
      category: "test",
      event: "ping",
      userId: "u1",
    });

    try {
      // Disabled no-op
      enqueueOpenSearchDoc(sampleEntry(0));
      assert.equal(getOpenSearchSinkStats().bufferedCount, 0);

      saveGlobalConfig({
        logging: {
          ...DEFAULT_GLOBAL_CONFIG.logging,
          logStdout: false,
          opensearch: {
            ...DEFAULT_GLOBAL_CONFIG.logging.opensearch,
            enabled: true,
            url: osUrl,
            authType: "basic",
            username: "admin",
            batchSize: 500,
          },
        },
      });
      saveOpenSearchPassword("secret_pw");

      for (let i = 0; i < 10; i++) {
        enqueueOpenSearchDoc(sampleEntry(i));
      }
      assert.equal(getOpenSearchSinkStats().bufferedCount, 10);

      const f1 = await flushOpenSearchBuffer(true);
      assert.equal(f1.ok, true);
      assert.equal(f1.shipped, 10);
      assert.equal(
        requests[requests.length - 1].auth,
        `Basic ${Buffer.from("admin:secret_pw").toString("base64")}`
      );
      assert.match(requests[requests.length - 1].body, /"heimdall-logs-2026\.12\.17"/);

      // Failure opens circuit breaker; enqueue while circuit open caps buffer at 500
      mode = "fail";
      enqueueOpenSearchDoc(sampleEntry(99));
      const fFail = await flushOpenSearchBuffer(true);
      assert.equal(fFail.ok, false);
      assert.ok(getOpenSearchSinkStats().circuitOpenUntil);
      const blocked = await flushOpenSearchBuffer(false);
      assert.equal(blocked.ok, false);

      for (let i = 0; i < 505; i++) {
        enqueueOpenSearchDoc(sampleEntry(1000 + i));
      }
      assert.equal(getOpenSearchSinkStats().bufferedCount, 500);

      mode = "ok";
      saveGlobalConfig({
        logging: {
          ...DEFAULT_GLOBAL_CONFIG.logging,
          logStdout: false,
          opensearch: {
            ...DEFAULT_GLOBAL_CONFIG.logging.opensearch,
            enabled: true,
            url: osUrl,
            authType: "api_key",
            batchSize: 500,
          },
        },
      });
      saveOpenSearchApiKey("my_api_key");
      const forced = await flushOpenSearchBuffer(true);
      assert.equal(forced.ok, true);
      assert.equal(forced.shipped, 200);
      assert.equal(requests[requests.length - 1].auth, "ApiKey my_api_key");

      // Partial item errors
      mode = "partial";
      const partial = await flushOpenSearchBuffer(true);
      assert.equal(partial.ok, false);
      assert.equal(partial.shipped, 199);
      assert.match(String(partial.error), /mapper_parsing_exception/);

      mode = "ok";
      const probeOk = await probeOpenSearch();
      assert.equal(probeOk.ok, true);
      assert.equal(probeOk.clusterName, "heimdall-test");
      assert.equal(probeOk.version, "2.18.0");

      const tpl = await ensureOpenSearchTemplate();
      assert.equal(tpl.ok, true);
      assert.equal(tpl.templateName, "heimdall-logs-template");

      const backfill = await backfillEntriesToOpenSearch(
        Array.from({ length: 205 }, (_, i) => sampleEntry(i))
      );
      assert.equal(backfill.ok, true);
      assert.equal(backfill.indexed, 205);

      const qRes = await queryOpenSearchLogs({
        userId: "u1",
        level: "info",
        date: "2026-12-17",
        q: "render",
        limit: 20,
      });
      assert.equal(qRes.ok, true);
      assert.equal(qRes.total, 1);
      assert.equal(qRes.stats.p95RenderMs, 812);
      const searchReq = JSON.parse(requests[requests.length - 1].body);
      assert.equal(searchReq.aggs.errors_24h.filter.bool.filter[0].term.userId, "u1");
    } finally {
      (http as unknown as { request: typeof http.request }).request = origHttpRequest;
    }
  });
});

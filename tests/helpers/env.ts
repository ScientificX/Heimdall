import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { closeUsersDb, resetRateLimitsForTests } from "@/lib/core/auth";
import { DEFAULT_GLOBAL_CONFIG, saveGlobalConfig } from "@/lib/core/config";
import { closeAllTenantDbs } from "@/lib/db";
import { closeJobQueue, shutdownJobScheduler } from "@/lib/jobs/queue";
import { resetMediaStoreForTests } from "@/lib/core/media-store";
import { shutdownNightlyScheduler } from "@/lib/jobs/scheduler";
import type { GlobalConfig } from "@/types";

const MANAGED_ENV_KEYS = [
  "HEIMDALL_DATA_DIR",
  "HEIMDALL_STAT_TTL_MS",
  "HEIMDALL_DISABLE_JOB_WORKER",
  "HEIMDALL_R2_ACCESS_KEY_ID",
  "HEIMDALL_R2_SECRET_ACCESS_KEY",
  "HEIMDALL_R2_ENDPOINT",
  "HEIMDALL_R2_BUCKET",
  "HEIMDALL_R2_REGION",
  "HEIMDALL_ENRICHMENT_WORKER_URL",
  "HEIMDALL_VLM_TAGGER_MODEL",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_PROJECT_ID",
  "FORCE_SECURE_COOKIES",
  "DOCKER_CONTAINER",
  "NEXT_RUNTIME",
  "NEXT_PHASE",
] as const;

export function clearHeimdallGlobals(): void {
  try {
    shutdownNightlyScheduler();
  } catch {
    // ignore
  }
  const g = globalThis as Record<string, unknown>;
  delete g.__heimdallGlobalConfigCache;
  (g.__heimdallConfigCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallSecretsCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallMultiUserInitCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallWeatherCacheMap as Map<unknown, unknown> | undefined)?.clear();
  delete g.__heimdallLastLogPruneMs;
  (g.__heimdallWorkerHealthCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallWorkerHealthInFlight as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallTriptychPreviewCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallTodaySolveCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallTodaySolveInflight as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallWeekPlanCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallWeekPlanInflight as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallArchiveSignalsCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallCalibrationViewCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallTenantStorageCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallAnalyticsCache as Map<unknown, unknown> | undefined)?.clear();
  (g.__heimdallAnalyticsInflight as Map<unknown, unknown> | undefined)?.clear();

  const sink = g.__heimdallOpenSearchSinkState as { flushTimer?: ReturnType<typeof setTimeout> | null } | undefined;
  if (sink?.flushTimer) {
    clearTimeout(sink.flushTimer);
  }
  delete g.__heimdallOpenSearchSinkState;
}

export interface GlobalConfigPatch {
  version?: number;
  mediaStore?: Partial<GlobalConfig["mediaStore"]>;
  auth?: Partial<GlobalConfig["auth"]>;
  enrichment?: Partial<GlobalConfig["enrichment"]>;
  policies?: Partial<GlobalConfig["policies"]>;
  logging?: Partial<GlobalConfig["logging"]> & {
    opensearch?: Partial<GlobalConfig["logging"]["opensearch"]>;
  };
  queue?: Partial<GlobalConfig["queue"]> & {
    pools?: Partial<GlobalConfig["queue"]["pools"]>;
  };
  integrations?: Partial<GlobalConfig["integrations"]> & {
    imageGen?: Partial<GlobalConfig["integrations"]["imageGen"]>;
    antigravitySecurity?: Partial<GlobalConfig["integrations"]["antigravitySecurity"]>;
  };
}

export interface TestWorkspace {
  rootDir: string;
  dataDir: string;
  setEnv: (key: string, value: string | undefined) => void;
  cleanup: () => Promise<void>;
}

export function createTestWorkspace(opts?: {
  writeGlobalConfig?: boolean;
  enableJobWorker?: boolean;
  globalConfigPatch?: GlobalConfigPatch;
}): TestWorkspace {
  const savedEnv = new Map<string, string | undefined>();
  const recordEnv = (key: string) => {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
  };
  for (const k of MANAGED_ENV_KEYS) {
    recordEnv(k);
    if (k !== "HEIMDALL_DATA_DIR" && k !== "HEIMDALL_DISABLE_JOB_WORKER") {
      delete process.env[k];
    }
  }

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-test-"));
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  process.env.HEIMDALL_DATA_DIR = dataDir;
  if (opts?.enableJobWorker) {
    delete process.env.HEIMDALL_DISABLE_JOB_WORKER;
  } else {
    process.env.HEIMDALL_DISABLE_JOB_WORKER = "1";
  }

  // Ensure clean singleton state before test starts
  try {
    closeAllTenantDbs();
  } catch {
    // ignore
  }
  try {
    closeUsersDb();
  } catch {
    // ignore
  }
  try {
    resetRateLimitsForTests();
  } catch {
    // ignore
  }
  try {
    resetMediaStoreForTests();
  } catch {
    // ignore
  }
  clearHeimdallGlobals();

  if (opts?.writeGlobalConfig !== false) {
    const patch = opts?.globalConfigPatch || {};
    const base = DEFAULT_GLOBAL_CONFIG;
    saveGlobalConfig({
      ...base,
      ...(patch.version !== undefined ? { version: patch.version } : {}),
      mediaStore: {
        ...base.mediaStore,
        driver: "local",
        ...(patch.mediaStore || {}),
      },
      auth: {
        ...base.auth,
        ...(patch.auth || {}),
      },
      enrichment: {
        ...base.enrichment,
        ...(patch.enrichment || {}),
      },
      policies: {
        ...base.policies,
        ...(patch.policies || {}),
      },
      logging: {
        ...base.logging,
        logStdout: false,
        ...(patch.logging || {}),
        opensearch: {
          ...base.logging.opensearch,
          enabled: false,
          ...(patch.logging?.opensearch || {}),
        },
      },
      queue: {
        ...base.queue,
        ...(patch.queue || {}),
        pools: {
          ...base.queue.pools,
          ...(patch.queue?.pools || {}),
        },
      },
      integrations: {
        ...base.integrations,
        ...(patch.integrations || {}),
        imageGen: {
          ...base.integrations.imageGen,
          ...(patch.integrations?.imageGen || {}),
        },
        antigravitySecurity: {
          ...base.integrations.antigravitySecurity,
          ...(patch.integrations?.antigravitySecurity || {}),
        },
      },
    });
  }

  const setEnv = (key: string, value: string | undefined) => {
    recordEnv(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;

    const g = globalThis as Record<string, unknown>;
    if (g.__heimdallJobQueue) {
      try {
        await shutdownJobScheduler(2000);
      } catch {
        try {
          closeJobQueue();
        } catch {
          // ignore
        }
      }
    }
    try {
      closeAllTenantDbs();
    } catch {
      // ignore
    }
    try {
      closeUsersDb();
    } catch {
      // ignore
    }
    try {
      resetRateLimitsForTests();
    } catch {
      // ignore
    }
    try {
      resetMediaStoreForTests();
    } catch {
      // ignore
    }
    try {
      clearHeimdallGlobals();
    } catch {
      // ignore
    }

    for (const [k, prev] of savedEnv.entries()) {
      if (prev === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev;
      }
    }

    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return { rootDir, dataDir, setEnv, cleanup };
}

export interface FetchCallRecord {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string | null;
}

export function stubFetch(
  handler: (url: string, init?: RequestInit, callIndex?: number) => Response | Promise<Response>
): { calls: FetchCallRecord[]; restore: () => void } {
  const origFetch = globalThis.fetch;
  const calls: FetchCallRecord[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method || (typeof input === "object" && "method" in input ? input.method : "GET") || "GET").toUpperCase();

    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined);
    if (rawHeaders) {
      new Headers(rawHeaders).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }

    let bodyText: string | null = null;
    if (typeof init?.body === "string") {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array || Buffer.isBuffer(init?.body)) {
      bodyText = Buffer.from(init.body).toString("utf8");
    }

    const idx = calls.length;
    calls.push({ url, method, headers, bodyText });
    return await handler(url, init, idx);
  }) as typeof globalThis.fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = origFetch;
    },
  };
}

function toAbsUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `http://localhost:3000${url.startsWith("/") ? "" : "/"}${url}`;
}

export function makeRequest(
  url: string,
  opts?: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: BodyInit | null;
    signal?: AbortSignal;
  }
): NextRequest {
  const headers = new Headers(opts?.headers || {});
  if (opts?.cookie && !headers.has("cookie")) {
    headers.set("cookie", opts.cookie);
  }
  const init: ConstructorParameters<typeof NextRequest>[1] = {
    method: opts?.method || "GET",
    headers,
    ...(opts?.body !== undefined ? { body: opts.body } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
  };
  return new NextRequest(toAbsUrl(url), init);
}

export function makeJsonRequest(
  url: string,
  body: unknown,
  opts?: {
    method?: string;
    cookie?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }
): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(opts?.headers || {}),
  };
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return makeRequest(url, {
    method: opts?.method || "POST",
    cookie: opts?.cookie,
    headers,
    body: payload,
    signal: opts?.signal,
  });
}

export function jsonResponse(
  data: unknown,
  status = 200,
  headers?: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      ...(headers || {}),
    },
  });
}

export function extractSessionCookie(res: Response): string | null {
  const hdrs = res.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies = typeof hdrs.getSetCookie === "function" ? hdrs.getSetCookie() : [];
  for (const c of setCookies) {
    const first = c.split(";")[0]?.trim();
    if (first && first.startsWith("heimdall_session=")) return first;
  }
  const single = res.headers.get("set-cookie");
  if (single && single.includes("heimdall_session=")) {
    const first = single.split(";")[0]?.trim();
    return first || null;
  }
  return null;
}

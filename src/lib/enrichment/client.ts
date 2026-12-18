import { isMultiUserInitialized, loadGlobalConfig } from "../core/config";
import type {
  ColorFamily,
  EnrichmentWorkerHealth,
  OklchSwatch,
} from "../../types";

export interface WorkerNormalizedItem {
  itemId: string;
  originalFilename: string;
  sheetIndex: number;
  cellLabel: string;
  capturedAtIso: string | null;
  deltaFromPrevSec: number | null;
  width: number;
  height: number;
  cardWebpBase64: string;
}

export interface WorkerContactSheet {
  sheetIndex: number;
  width: number;
  height: number;
  cellLabels: string[];
  itemIds: string[];
  jpegBase64: string;
}

export interface WorkerNormalizeBatchResult {
  ok: boolean;
  totalItems: number;
  items: WorkerNormalizedItem[];
  sheets: WorkerContactSheet[];
}

export interface WorkerSegmentResult {
  ok: boolean;
  segmented: boolean;
  segmentationMethod: "onnx" | "oklab" | "none";
  fgRatio: number;
  cardWidth: number;
  cardHeight: number;
  cutoutWidth: number;
  cutoutHeight: number;
  cardWebpBase64: string;
  cutoutWebpBase64: string;
  dominantHex: string;
  oklch: { L: number; C: number; H: number };
  undertone: "warm" | "cool" | "neutral";
  value: "light" | "mid" | "dark";
  swatches: OklchSwatch[];
  suggestedColorFamily: ColorFamily;
  suggestedPrimaryColor: string;
}

export interface WorkerSliceTriptychResult {
  ok: boolean;
  detectedByLumThreshold: boolean;
  seamConfidence?: number;
  allPanelsGeometryValid?: boolean;
  allPanelsQaPassed?: boolean;
  dividers: Array<{
    start: number;
    end: number;
    lumThresholdHit: boolean;
    tier?: string;
    confidence?: number;
  }>;
  panels: Array<{
    position: "left" | "center" | "right";
    width: number;
    height: number;
    sourceBox: [number, number, number, number];
    framingMode?: string;
    panelWidthRatio?: number;
    entropyBits?: number;
    lumaStd?: number;
    geometryValid?: boolean;
    hasVisualDetail?: boolean;
    qaPassed?: boolean;
    webpBase64: string;
  }>;
}

export interface WorkerComposeRecipeResult {
  ok: boolean;
  width: number;
  height: number;
  panelCount: number;
  dividerBands: Array<[number, number]>;
  webpBase64: string;
}

export function getEnrichmentWorkerUrl(): string {
  const testOverride = process.env.HEIMDALL_ENRICHMENT_WORKER_URL?.trim();
  if (testOverride) return testOverride.replace(/\/+$/, "");
  if (isMultiUserInitialized()) {
    const cfgUrl = loadGlobalConfig().enrichment.workerUrl?.trim();
    if (cfgUrl) return cfgUrl.replace(/\/+$/, "");
  }
  return process.env.DOCKER_CONTAINER === "1"
    ? "http://enrichment-worker:8090"
    : "http://127.0.0.1:8090";
}

const WORKER_HEALTH_INFLIGHT_GLOBAL = "__heimdallWorkerHealthInFlight";
const WORKER_HEALTH_CACHE_GLOBAL = "__heimdallWorkerHealthCache";
const WORKER_HEALTH_CACHE_TTL_MS = 3000;
const WORKER_HEALTH_TIMEOUT_MS = 4000;

function getWorkerHealthInFlightMap(): Map<string, Promise<EnrichmentWorkerHealth>> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, Promise<EnrichmentWorkerHealth>> | undefined
  >;
  if (!g[WORKER_HEALTH_INFLIGHT_GLOBAL]) {
    g[WORKER_HEALTH_INFLIGHT_GLOBAL] = new Map();
  }
  return g[WORKER_HEALTH_INFLIGHT_GLOBAL]!;
}

function getWorkerHealthCacheMap(): Map<
  string,
  { health: EnrichmentWorkerHealth; expiresAt: number }
> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, { health: EnrichmentWorkerHealth; expiresAt: number }> | undefined
  >;
  if (!g[WORKER_HEALTH_CACHE_GLOBAL]) {
    g[WORKER_HEALTH_CACHE_GLOBAL] = new Map();
  }
  return g[WORKER_HEALTH_CACHE_GLOBAL]!;
}

async function probeWorkerHealthOnce(
  workerUrl: string,
  timeoutMs: number
): Promise<{ health: EnrichmentWorkerHealth; aborted: boolean; elapsedMs: number }> {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${workerUrl}/health`, {
      cache: "no-store",
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Partial<EnrichmentWorkerHealth> & {
      detail?: string;
    };
    if (!res.ok || !json.ok) {
      return {
        health: {
          ok: false,
          workerUrl,
          error: json.detail || json.error || `Worker returned HTTP ${res.status}`,
        },
        aborted: false,
        elapsedMs: Date.now() - startedAt,
      };
    }
    return {
      health: {
        ok: true,
        workerUrl,
        onnxEnabled: Boolean(json.onnxEnabled),
        onnxLoaded: Boolean(json.onnxLoaded),
        modelName: json.modelName,
        idleUnloadSec: json.idleUnloadSec,
      },
      aborted: false,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return {
      health: {
        ok: false,
        workerUrl,
        error: aborted
          ? "Enrichment worker health check timed out"
          : err instanceof Error
            ? err.message
            : "Enrichment worker unreachable",
      },
      aborted,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkEnrichmentWorkerHealth(opts?: {
  bypassCache?: boolean;
}): Promise<EnrichmentWorkerHealth> {
  const workerUrl = getEnrichmentWorkerUrl();
  const healthCache = getWorkerHealthCacheMap();
  if (!opts?.bypassCache) {
    const cached = healthCache.get(workerUrl);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.health;
    }
  }

  const inFlight = getWorkerHealthInFlightMap();
  const existing = inFlight.get(workerUrl);
  if (existing) {
    return existing;
  }

  const promise = (async (): Promise<EnrichmentWorkerHealth> => {
    let probe = await probeWorkerHealthOnce(workerUrl, WORKER_HEALTH_TIMEOUT_MS);
    // Retry once if Node event-loop blocking caused the timer to fire late past the deadline.
    if (!probe.health.ok && probe.aborted && probe.elapsedMs > WORKER_HEALTH_TIMEOUT_MS + 500) {
      probe = await probeWorkerHealthOnce(workerUrl, WORKER_HEALTH_TIMEOUT_MS);
    }
    if (probe.health.ok) {
      healthCache.set(workerUrl, {
        health: probe.health,
        expiresAt: Date.now() + WORKER_HEALTH_CACHE_TTL_MS,
      });
    }
    return probe.health;
  })();

  inFlight.set(workerUrl, promise);
  try {
    return await promise;
  } finally {
    if (inFlight.get(workerUrl) === promise) {
      inFlight.delete(workerUrl);
    }
  }
}

export async function normalizeBatchWithWorker(opts: {
  zipFile?: { name: string; buffer: Buffer };
  files?: Array<{ name: string; buffer: Buffer; mimeType?: string }>;
  maxItems?: number;
  maxEdge?: number;
  preserveOrder?: boolean;
}): Promise<WorkerNormalizeBatchResult> {
  const workerUrl = getEnrichmentWorkerUrl();
  const fd = new FormData();
  if (opts.zipFile) {
    fd.append(
      "zip_file",
      new Blob([new Uint8Array(opts.zipFile.buffer)], { type: "application/zip" }),
      opts.zipFile.name || "batch.zip"
    );
  } else if (opts.files && opts.files.length > 0) {
    for (const f of opts.files) {
      fd.append(
        "files",
        new Blob([new Uint8Array(f.buffer)], { type: f.mimeType || "application/octet-stream" }),
        f.name
      );
    }
  } else {
    throw new Error("Either zipFile or files must be provided");
  }
  if (opts.maxItems) fd.append("max_items", String(opts.maxItems));
  if (opts.maxEdge) fd.append("max_edge", String(opts.maxEdge));
  if (opts.preserveOrder) fd.append("preserve_order", "true");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const res = await fetch(`${workerUrl}/normalize-batch`, {
      method: "POST",
      body: fd,
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as WorkerNormalizeBatchResult & {
      detail?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(json.detail || `Worker /normalize-batch failed (HTTP ${res.status})`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function segmentAndOklchWithWorker(opts: {
  imageBuffer: Buffer;
  rotationCw?: number;
  method?: "auto" | "onnx" | "oklab";
  maxEdge?: number;
}): Promise<WorkerSegmentResult> {
  const workerUrl = getEnrichmentWorkerUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(`${workerUrl}/segment-and-oklch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        imageBase64: opts.imageBuffer.toString("base64"),
        rotationCw: opts.rotationCw ?? 0,
        method: opts.method ?? "auto",
        maxEdge: opts.maxEdge ?? 1080,
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as WorkerSegmentResult & {
      detail?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(json.detail || `Worker /segment-and-oklch failed (HTTP ${res.status})`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function sliceTriptychWithWorker(opts: {
  imageBuffer: Buffer;
  targetWidth?: number;
  targetHeight?: number;
}): Promise<WorkerSliceTriptychResult> {
  const workerUrl = getEnrichmentWorkerUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(`${workerUrl}/slice-triptych`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        imageBase64: opts.imageBuffer.toString("base64"),
        targetWidth: opts.targetWidth ?? 720,
        targetHeight: opts.targetHeight ?? 1280,
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as WorkerSliceTriptychResult & {
      detail?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(json.detail || `Worker /slice-triptych failed (HTTP ${res.status})`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function composeTriptychRecipeWithWorker(opts: {
  panels: Array<{
    label: string;
    subtitle?: string;
    items: Array<{ role: string; name: string; imageBase64: string }>;
  }>;
  canvasWidth?: number;
  canvasHeight?: number;
}): Promise<WorkerComposeRecipeResult> {
  const workerUrl = getEnrichmentWorkerUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(`${workerUrl}/compose-triptych-recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        panels: opts.panels,
        canvasWidth: opts.canvasWidth ?? 1920,
        canvasHeight: opts.canvasHeight ?? 1080,
      }),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as WorkerComposeRecipeResult & {
      detail?: string;
    };
    if (!res.ok || !json.ok) {
      throw new Error(json.detail || `Worker /compose-triptych-recipe failed (HTTP ${res.status})`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

import { isMultiUserInitialized, loadGlobalConfig } from "./config";
import type {
  ColorFamily,
  EnrichmentWorkerHealth,
  OklchSwatch,
} from "./types";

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

export async function checkEnrichmentWorkerHealth(): Promise<EnrichmentWorkerHealth> {
  const workerUrl = getEnrichmentWorkerUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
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
        ok: false,
        workerUrl,
        error: json.detail || json.error || `Worker returned HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      workerUrl,
      onnxEnabled: Boolean(json.onnxEnabled),
      onnxLoaded: Boolean(json.onnxLoaded),
      modelName: json.modelName,
      idleUnloadSec: json.idleUnloadSec,
    };
  } catch (err) {
    return {
      ok: false,
      workerUrl,
      error:
        err instanceof Error
          ? err.name === "AbortError"
            ? "Enrichment worker health check timed out"
            : err.message
          : "Enrichment worker unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function normalizeBatchWithWorker(opts: {
  zipFile?: { name: string; buffer: Buffer };
  files?: Array<{ name: string; buffer: Buffer; mimeType?: string }>;
  maxItems?: number;
  maxEdge?: number;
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

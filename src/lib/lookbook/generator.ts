import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import {
  getTodayRenderUsage,
  releaseReservedRenderCredit,
  tryReserveRenderCredit,
} from "../core/auth";
import {
  getCliProxyApiKey,
  getGeminiApiKey,
  loadConfig,
  loadGlobalConfig,
  readSystemSecretField,
  readUserSecretField,
  resolveUserProfileRefRelPath,
} from "../core/config";
import { commitLookbooksAndDequeueBatch } from "../db";
import { buildSemanticKey, computeOutfitHash } from "../styling/engine";
import { logInfo, logWarn } from "../observability/logger";
import { buildSingleLookbookPrompt } from "./prompts";
import {
  detectImageMagic,
  getMediaStore,
  normalizeMediaRelPath,
  parseImageDimensions,
} from "../core/media-store";
import { formatOutfitPlusTitle } from "../styling/style-packs";
import { getCurrentTenant } from "../core/tenant-context";
import type {
  AppConfig,
  AuthUser,
  DayMode,
  ImageGenProtocol,
  ImageGenProvider,
  LookbookRenderMeta,
  OutfitSlots,
} from "../../types";
import { peekCachedTodayForecast } from "../styling/weather";

export interface EffectiveRenderSettings {
  blockedReason?: string;
  provider: ImageGenProvider;
  baseUrl: string;
  protocol: ImageGenProtocol;
  model: string;
  aspectRatio: string;
  timeoutMs: number;
  keySource: "byok" | "shared" | "none";
  apiKey: string | null;
}

export function resolveEffectiveRenderSettings(
  cfg: AppConfig,
  tenant: AuthUser | null | undefined
): EffectiveRenderSettings {
  const globalCfg = loadGlobalConfig();
  const policies = globalCfg.policies;
  const globalImg = globalCfg.integrations.imageGen;
  const tenantSlug = tenant?.slug ?? getCurrentTenant()?.slug;
  const isAdmin = tenant?.role === "admin";
  const byokGemini = tenantSlug ? readUserSecretField("geminiApiKey", tenantSlug) : null;

  // Personal Gemini BYOK path (available when instance policy allows BYOK)
  if (policies.allowUserByok && byokGemini) {
    return {
      provider: "gemini_direct",
      baseUrl: globalImg.baseUrl,
      protocol: globalImg.protocol,
      model: cfg.integrations.imageGen.model || globalImg.model || "gemini-3-pro-image-preview",
      aspectRatio: globalImg.aspectRatio || "9:16",
      timeoutMs: globalImg.timeoutMs || 90000,
      keySource: "byok",
      apiKey: byokGemini,
    };
  }

  // Shared server gateway path: controlled authoritatively by global_config + instance policies
  if (!policies.allowLiveLookbookGeneration) {
    return {
      blockedReason: "Live lookbook generation is disabled by the instance administrator.",
      provider: globalImg.provider,
      baseUrl: globalImg.baseUrl,
      protocol: globalImg.protocol,
      model: globalImg.model || "gemini-3-pro-image-preview",
      aspectRatio: globalImg.aspectRatio || "9:16",
      timeoutMs: globalImg.timeoutMs || 90000,
      keySource: "none",
      apiKey: null,
    };
  }

  const sharedProvider = globalImg.provider;
  const sharedKey =
    sharedProvider === "gemini_direct"
      ? readSystemSecretField("geminiApiKey")
      : readSystemSecretField("cliProxyApiKey");

  const requestedModel = cfg.integrations.imageGen.model;
  const model =
    !isAdmin &&
    policies.allowUserModelSelection &&
    policies.allowedSharedModels.includes(requestedModel)
      ? requestedModel
      : globalImg.model || "gemini-3-pro-image-preview";

  return {
    provider: sharedProvider,
    baseUrl: globalImg.baseUrl,
    protocol: globalImg.protocol,
    model,
    aspectRatio: globalImg.aspectRatio || "9:16",
    timeoutMs: globalImg.timeoutMs || 90000,
    keySource: sharedKey || sharedProvider === "cli_proxy_api" ? "shared" : "none",
    apiKey: sharedKey,
  };
}

async function resolveLocalMediaFile(apiMediaUrl: string): Promise<string | null> {
  const prefix = "/api/media/";
  if (!apiMediaUrl.startsWith(prefix)) return null;
  const slug = getCurrentTenant()?.slug;
  if (!slug) return null;
  try {
    const rel = normalizeMediaRelPath(apiMediaUrl.slice(prefix.length));
    return await getMediaStore().resolveLocalCachePath(slug, rel);
  } catch {
    return null;
  }
}

function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function extFromMimeType(mimeType: string): string {
  if (mimeType.includes("jpeg") || mimeType.includes("jpg")) return "jpg";
  if (mimeType.includes("webp")) return "webp";
  return "png";
}

export function resolveGatewayBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl || "http://127.0.0.1:8317").trim().replace(/\/+$/, "");
  if (process.env.DOCKER_CONTAINER === "1") {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        parsed.hostname = "host.docker.internal";
        return parsed.toString().replace(/\/+$/, "");
      }
    } catch {
      // keep raw trimmed url
    }
  }
  return trimmed;
}

function parseDataUriImage(urlStr: string): { data: string; mimeType: string } | null {
  const match = urlStr.match(/data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)/i);
  if (!match) return null;
  return {
    mimeType: match[1].toLowerCase(),
    data: match[2].replace(/\s+/g, ""),
  };
}

export function extractBase64ImageFromPayload(
  payload: unknown,
  depth = 0
): { data: string; mimeType: string } | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;

  // 1 & 2. Native Gemini / v1beta candidates[0].content.parts[] (camelCase or snake_case)
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  for (const cand of candidates) {
    const content = (cand as Record<string, unknown>)?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      const p = part as Record<string, unknown>;
      const inlineCamel = p.inlineData as { data?: string; mimeType?: string } | undefined;
      if (inlineCamel?.data) {
        return {
          data: inlineCamel.data,
          mimeType: inlineCamel.mimeType || "image/png",
        };
      }
      const inlineSnake = p.inline_data as { data?: string; mime_type?: string } | undefined;
      if (inlineSnake?.data) {
        return {
          data: inlineSnake.data,
          mimeType: inlineSnake.mime_type || "image/png",
        };
      }
      if (typeof p.text === "string") {
        const uri = parseDataUriImage(p.text);
        if (uri) return uri;
      }
    }
  }

  // 3 & 4. OpenAI Chat Completions multimodal message.images / message.content / markdown data URI
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  for (const ch of choices) {
    const msg = (ch as Record<string, unknown>)?.message as Record<string, unknown> | undefined;
    if (!msg) continue;

    const images = Array.isArray(msg.images) ? msg.images : [];
    for (const im of images) {
      const imObj = im as Record<string, unknown>;
      const urlVal =
        typeof imObj.image_url === "string"
          ? imObj.image_url
          : ((imObj.image_url as Record<string, unknown> | undefined)?.url as string | undefined) ||
            (imObj.url as string | undefined);
      if (typeof urlVal === "string") {
        const uri = parseDataUriImage(urlVal);
        if (uri) return uri;
      }
      if (typeof imObj.b64_json === "string") {
        return { data: imObj.b64_json, mimeType: "image/png" };
      }
    }

    if (typeof msg.content === "string") {
      const uri = parseDataUriImage(msg.content);
      if (uri) return uri;
    } else if (Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        const b = blk as Record<string, unknown>;
        if (typeof b.text === "string") {
          const uri = parseDataUriImage(b.text);
          if (uri) return uri;
        }
        const imgUrl = (b.image_url as Record<string, unknown> | undefined)?.url;
        if (typeof imgUrl === "string") {
          const uri = parseDataUriImage(imgUrl);
          if (uri) return uri;
        }
      }
    }
  }

  // OpenAI /v1/images/generations direct data[] wrapper
  const dataArr = Array.isArray(obj.data) ? obj.data : [];
  for (const d of dataArr) {
    const item = d as Record<string, unknown>;
    if (typeof item.b64_json === "string") {
      return { data: item.b64_json, mimeType: "image/png" };
    }
  }

  if (depth < 2 && obj.response && typeof obj.response === "object") {
    return extractBase64ImageFromPayload(obj.response, depth + 1);
  }

  return null;
}

export function summarizeNoImagePayload(payload: unknown): {
  diagnostics: Record<string, unknown>;
  embeddedError?: string;
  detailSuffix?: string;
} {
  if (!payload || typeof payload !== "object") {
    return {
      diagnostics: { payloadType: payload === null ? "null" : typeof payload },
    };
  }

  const obj = payload as Record<string, unknown>;
  let target = obj;
  let wrappedInResponse = false;
  if (
    !Array.isArray(obj.candidates) &&
    !Array.isArray(obj.choices) &&
    obj.error === undefined &&
    obj.response &&
    typeof obj.response === "object"
  ) {
    target = obj.response as Record<string, unknown>;
    wrappedInResponse = true;
  }

  const topKeys = Object.keys(target).slice(0, 12);
  let embeddedError: string | undefined;
  const rawErr = target.error ?? obj.error;
  if (typeof rawErr === "string" && rawErr.trim()) {
    embeddedError = rawErr.trim().slice(0, 240);
  } else if (rawErr && typeof rawErr === "object") {
    const msg = (rawErr as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) {
      embeddedError = msg.trim().slice(0, 240);
    } else {
      const code = (rawErr as Record<string, unknown>).code;
      const status = (rawErr as Record<string, unknown>).status;
      const fallback = [status, code].filter((v) => v !== undefined && v !== null).join(" ");
      if (fallback) embeddedError = fallback.slice(0, 240);
    }
  }

  const candidates = Array.isArray(target.candidates) ? target.candidates : [];
  const finishReasonsSet = new Set<string>();
  const finishMessages: string[] = [];
  const partKeys: string[] = [];
  const textFragments: string[] = [];

  for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
    const cand = candidates[cIdx] as Record<string, unknown> | undefined;
    if (!cand || typeof cand !== "object") continue;
    const fr = cand.finishReason ?? cand.finish_reason;
    if (typeof fr === "string" && fr.trim()) {
      finishReasonsSet.add(fr.trim());
    }
    const fm = cand.finishMessage ?? cand.finish_message;
    if (typeof fm === "string" && fm.trim() && finishMessages.length < 3) {
      finishMessages.push(fm.trim().slice(0, 200));
    }
    const content = cand.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (cIdx === 0 && partKeys.length < 10) {
        const keys = Object.keys(p);
        if (keys.length > 0) {
          partKeys.push(keys.join("+"));
        }
      }
      if (typeof p.text === "string") {
        const trimmed = p.text.trim();
        if (trimmed && !/^data:image\//i.test(trimmed)) {
          textFragments.push(trimmed);
        }
      }
    }
  }

  const choices = Array.isArray(target.choices) ? target.choices : [];
  const choiceFinishReasonsSet = new Set<string>();
  for (const ch of choices) {
    if (!ch || typeof ch !== "object") continue;
    const chObj = ch as Record<string, unknown>;
    const cfr = chObj.finish_reason ?? chObj.finishReason;
    if (typeof cfr === "string" && cfr.trim()) {
      choiceFinishReasonsSet.add(cfr.trim());
    }
    const msg = chObj.message as Record<string, unknown> | undefined;
    if (!msg) continue;
    if (typeof msg.content === "string") {
      const trimmed = msg.content.trim();
      if (trimmed && !/^data:image\//i.test(trimmed)) {
        textFragments.push(trimmed);
      }
    } else if (Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        const b = blk as Record<string, unknown> | undefined;
        if (b && typeof b.text === "string") {
          const trimmed = b.text.trim();
          if (trimmed && !/^data:image\//i.test(trimmed)) {
            textFragments.push(trimmed);
          }
        }
      }
    }
  }

  const rawPromptFeedback = (target.promptFeedback ?? target.prompt_feedback) as
    | Record<string, unknown>
    | undefined;
  let promptFeedback: { blockReason?: string; blockReasonMessage?: string } | undefined;
  if (rawPromptFeedback && typeof rawPromptFeedback === "object") {
    const br = rawPromptFeedback.blockReason ?? rawPromptFeedback.block_reason;
    const brm = rawPromptFeedback.blockReasonMessage ?? rawPromptFeedback.block_reason_message;
    if (typeof br === "string" || typeof brm === "string") {
      promptFeedback = {
        ...(typeof br === "string" ? { blockReason: br } : {}),
        ...(typeof brm === "string" ? { blockReasonMessage: brm.slice(0, 200) } : {}),
      };
    }
  }

  const rawUsage = target.usageMetadata ?? target.usage;
  const usage = rawUsage && typeof rawUsage === "object" ? rawUsage : undefined;

  const textPreview =
    textFragments.length > 0
      ? textFragments.join(" ").replace(/\s+/g, " ").trim().slice(0, 280)
      : undefined;
  const finishReasons = [...finishReasonsSet];
  const choiceFinishReasons = [...choiceFinishReasonsSet];

  const diagnostics: Record<string, unknown> = {
    ...(wrappedInResponse ? { wrappedInResponse: true } : {}),
    topKeys,
    ...(embeddedError ? { embeddedError } : {}),
    ...(Array.isArray(target.candidates) ? { candidateCount: candidates.length } : {}),
    ...(finishReasons.length > 0 ? { finishReasons } : {}),
    ...(finishMessages.length > 0 ? { finishMessages } : {}),
    ...(partKeys.length > 0 ? { partKeys } : {}),
    ...(promptFeedback ? { promptFeedback } : {}),
    ...(choiceFinishReasons.length > 0 ? { choiceFinishReasons } : {}),
    ...(usage ? { usage } : {}),
    ...(textPreview ? { textPreview } : {}),
  };

  let detailSuffix: string | undefined;
  const nonStopReasons = [...finishReasons, ...choiceFinishReasons].filter(
    (r) => r.toUpperCase() !== "STOP"
  );
  if (promptFeedback?.blockReason) {
    detailSuffix = `promptFeedback=${promptFeedback.blockReason}`;
  } else if (nonStopReasons.length > 0) {
    detailSuffix = `finishReason=${nonStopReasons.join(",")}`;
  } else if (textPreview) {
    detailSuffix = `modelText="${textPreview.slice(0, 160)}"`;
  } else if (finishReasons.some((r) => r.toUpperCase() === "STOP") || choiceFinishReasons.some((r) => r.toUpperCase() === "STOP")) {
    detailSuffix = `finishReason=STOP, parts=${partKeys.join("|") || "none"}`;
  }

  return { diagnostics, embeddedError, detailSuffix };
}

export async function probeImageGateway(
  override?: {
    provider?: ImageGenProvider;
    baseUrl?: string;
    protocol?: ImageGenProtocol;
  },
  traceId?: string,
  opts?: {
    onlyByokGemini?: boolean;
    useGlobalConfig?: boolean;
  }
): Promise<{
  ok: boolean;
  provider: ImageGenProvider;
  endpoint: string;
  latencyMs: number;
  models: string[];
  imageModels: string[];
  warning?: string;
  error?: string;
}> {
  const cfg = loadConfig();
  const baseImgCfg = opts?.useGlobalConfig
    ? loadGlobalConfig().integrations.imageGen
    : cfg.integrations.imageGen;
  const provider: ImageGenProvider = opts?.onlyByokGemini
    ? "gemini_direct"
    : override?.provider || baseImgCfg.provider;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    if (provider === "gemini_direct") {
      const apiKey = opts?.onlyByokGemini
        ? readUserSecretField("geminiApiKey")
        : opts?.useGlobalConfig
          ? readSystemSecretField("geminiApiKey")
          : getGeminiApiKey();
      const endpoint = "https://generativelanguage.googleapis.com/v1beta/models";
      if (!apiKey) {
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "probe.failed",
          ok: false,
          durationMs: Date.now() - started,
          error: "No Gemini API key stored",
          meta: { provider, endpoint },
        });
        return {
          ok: false,
          provider,
          endpoint,
          latencyMs: Date.now() - started,
          models: [],
          imageModels: [],
          error: opts?.onlyByokGemini
            ? "No personal Gemini BYOK API key stored for your account."
            : opts?.useGlobalConfig
              ? "No shared Gemini API key configured by the administrator."
              : "No Gemini API key configured.",
        };
      }
      const res = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey)}`, {
        signal: controller.signal,
        cache: "no-store",
      });
      const json = (await res.json().catch(() => ({}))) as {
        models?: { name?: string }[];
        error?: { message?: string };
      };
      if (!res.ok) {
        const errMsg = json?.error?.message || `HTTP ${res.status} from Google AI Studio`;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "probe.failed",
          ok: false,
          durationMs: Date.now() - started,
          error: errMsg,
          meta: { provider, endpoint, httpStatus: res.status },
        });
        return {
          ok: false,
          provider,
          endpoint,
          latencyMs: Date.now() - started,
          models: [],
          imageModels: [],
          error: errMsg,
        };
      }
      const models = (json.models || [])
        .map((m) => String(m.name || "").replace(/^models\//, ""))
        .filter(Boolean);
      const imageModels = models.filter((m) => /image|banana|imagen/i.test(m));
      const latencyMs = Date.now() - started;
      logInfo({
        traceId,
        category: "imgen.gateway",
        event: "probe.complete",
        ok: true,
        durationMs: latencyMs,
        meta: { provider, endpoint, modelsCount: models.length, imageModels },
      });
      return {
        ok: true,
        provider,
        endpoint,
        latencyMs,
        models: models.slice(0, 40),
        imageModels,
        warning:
          imageModels.length === 0
            ? "Connected, but no image generation models were returned for this API key."
            : undefined,
      };
    }

    // cli_proxy_api gateway probe (admin / legacy only)
    const baseUrl = resolveGatewayBaseUrl(override?.baseUrl || baseImgCfg.baseUrl);
    const proxyKey = opts?.useGlobalConfig
      ? readSystemSecretField("cliProxyApiKey")
      : getCliProxyApiKey();
    const headers: Record<string, string> = {};
    if (proxyKey) {
      headers.Authorization = `Bearer ${proxyKey}`;
      headers["x-goog-api-key"] = proxyKey;
    }

    let endpoint = `${baseUrl}/v1/models`;
    let res = await fetch(endpoint, { headers, signal: controller.signal, cache: "no-store" });
    if (res.status === 404) {
      endpoint = `${baseUrl}/v1beta/models`;
      res = await fetch(endpoint, { headers, signal: controller.signal, cache: "no-store" });
    }

    const json = (await res.json().catch(() => ({}))) as {
      data?: { id?: string }[];
      models?: { name?: string; id?: string }[];
      error?: { message?: string } | string;
    };

    if (!res.ok) {
      const errMsg =
        typeof json?.error === "string"
          ? json.error
          : json?.error?.message || `HTTP ${res.status} from ${endpoint}`;
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "probe.failed",
        ok: false,
        durationMs: Date.now() - started,
        error: errMsg,
        meta: { provider, endpoint, httpStatus: res.status },
      });
      return {
        ok: false,
        provider,
        endpoint,
        latencyMs: Date.now() - started,
        models: [],
        imageModels: [],
        error: errMsg,
      };
    }

    const rawModels = Array.isArray(json.data)
      ? json.data.map((m) => String(m.id || ""))
      : Array.isArray(json.models)
        ? json.models.map((m) => String(m.id || m.name || "").replace(/^models\//, ""))
        : [];
    const models = [...new Set(rawModels.filter(Boolean))];
    const imageModels = models.filter((m) => /image|banana|imagen/i.test(m));
    const latencyMs = Date.now() - started;

    logInfo({
      traceId,
      category: "imgen.gateway",
      event: "probe.complete",
      ok: true,
      durationMs: latencyMs,
      meta: { provider, endpoint, modelsCount: models.length, imageModels },
    });

    return {
      ok: true,
      provider,
      endpoint,
      latencyMs,
      models: models.slice(0, 60),
      imageModels,
      warning:
        imageModels.length === 0
          ? "Gateway reachable, but no image-capable model (*image* / *banana*) was found in its pool. Ensure an Antigravity or paid image credential is signed into CLIProxyAPI."
          : undefined,
    };
  } catch (err) {
    const errMsg =
      err instanceof Error
        ? err.name === "AbortError"
          ? "Gateway probe timed out after 8s"
          : err.message
        : "Connection failed";
    const endpoint =
      provider === "cli_proxy_api"
        ? resolveGatewayBaseUrl(override?.baseUrl || baseImgCfg.baseUrl)
        : "https://generativelanguage.googleapis.com/v1beta/models";
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "probe.failed",
      ok: false,
      durationMs: Date.now() - started,
      error: errMsg,
      meta: { provider, endpoint },
    });
    return {
      ok: false,
      provider,
      endpoint,
      latencyMs: Date.now() - started,
      models: [],
      imageModels: [],
      error: errMsg,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Quick pre-flight check so routers know whether inline live gateway rendering is ready.
 */
export function canUseLiveGateway(): { ready: boolean; reason?: string } {
  const cfg = loadConfig();
  if (!cfg.features.liveLookbookGeneration) {
    return {
      ready: false,
      reason: "Live lookbook generation is disabled in your Settings.",
    };
  }
  const tenant = getCurrentTenant();
  const settings = resolveEffectiveRenderSettings(cfg, tenant);
  if (settings.blockedReason) {
    return {
      ready: false,
      reason: settings.blockedReason,
    };
  }

  if (!tenant) {
    return {
      ready: false,
      reason: "Tenant context required for lookbook rendering.",
    };
  }
  if (settings.keySource !== "byok") {
    const usage = getTodayRenderUsage(tenant.id);
    const effectiveCap = tenant.dailyRenderQuota;
    if (usage.sharedCount >= effectiveCap) {
      return {
        ready: false,
        reason: `Daily shared render limit reached (${usage.sharedCount}/${effectiveCap}). Add a personal Gemini BYOK key in Settings or wait until tomorrow.`,
      };
    }
  }

  if (settings.provider === "gemini_direct") {
    if (!settings.apiKey) {
      return {
        ready: false,
        reason: "No Gemini API key configured (add a shared key in Admin or personal Gemini BYOK key in Settings).",
      };
    }
    return { ready: true };
  }
  if (!settings.baseUrl?.trim()) {
    return {
      ready: false,
      reason: "No CLIProxyAPI base URL configured.",
    };
  }
  return { ready: true };
}

export function evaluateRenderDegradation(meta: LookbookRenderMeta): {
  degraded: boolean;
  degradedReasons: string[];
} {
  const degradedReasons: string[] = [];
  if (meta.fellBackFromImageSize === true) {
    degradedReasons.push("image_size_fallback");
  }
  if (meta.fellBackFromAspectRatio === true) {
    degradedReasons.push("aspect_ratio_fallback");
  }
  if (meta.source === "triptych" && typeof meta.rawWidth === "number" && meta.rawWidth < 2000) {
    degradedReasons.push("triptych_low_res");
  }
  if (meta.refMode === "panel_boards") {
    degradedReasons.push("panel_boards_fallback");
  }
  if (meta.source === "triptych" && meta.model && /gemini-2\.5/i.test(meta.model)) {
    degradedReasons.push("legacy_model_triptych");
  }
  if (meta.source === "triptych" && meta.protocol === "openai_chat") {
    degradedReasons.push("openai_chat_no_image_config");
  }
  return {
    degraded: degradedReasons.length > 0,
    degradedReasons,
  };
}

export async function cleanupSupersededLookbookMedia(
  userSlug: string,
  filePaths: string[],
  traceId?: string
): Promise<void> {
  if (!userSlug || !Array.isArray(filePaths) || filePaths.length === 0) return;
  const store = getMediaStore();
  const seen = new Set<string>();
  const prefix = "/api/media/";

  for (const rawPath of filePaths) {
    const bare = String(rawPath || "").split("?")[0].trim();
    if (!bare.startsWith(prefix)) continue;
    let relPath: string;
    try {
      relPath = normalizeMediaRelPath(bare.slice(prefix.length));
    } catch {
      continue;
    }
    if (!relPath.startsWith("lookbooks/") || seen.has(relPath)) continue;
    seen.add(relPath);
    try {
      await store.deleteObject(userSlug, relPath);
    } catch (err) {
      logWarn({
        traceId,
        category: "media.store",
        event: "lookbook.cleanup_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        meta: { userSlug, relPath },
      });
    }
  }
}

export async function dispatchMultimodalImageRender(opts: {
  settings: EffectiveRenderSettings;
  aspectRatio: string;
  imageSize?: "1K" | "2K" | "4K";
  refImages: Array<{ mimeType: string; data: string }>;
  promptText: string;
  traceId?: string;
  signatureHash?: string;
}): Promise<{
  ok: boolean;
  data?: string;
  mimeType?: string;
  provider: ImageGenProvider;
  protocol?: string;
  model: string;
  requestedImageSize?: "1K" | "2K" | "4K";
  fellBackFromImageSize?: boolean;
  fellBackFromAspectRatio?: boolean;
  reason?: string;
}> {
  const { settings, aspectRatio, imageSize, refImages, promptText, traceId, signatureHash } = opts;
  const { provider, model, timeoutMs } = settings;
  const effectiveProtocol = provider === "gemini_direct" ? "gemini_direct" : settings.protocol;
  let fellBackFromImageSize = false;
  let fellBackFromAspectRatio = false;
  const started = Date.now();
  const refPayloadKb = Math.round(
    refImages.reduce((acc, im) => acc + Math.round(im.data.length * 0.75), 0) / 1024
  );
  let extracted: { data: string; mimeType: string } | null = null;
  let rawResponse: unknown = null;
  let httpStatus: number | undefined;
  let responseContentType: string | undefined;
  let responseBodyBytes: number | undefined;

  if (provider === "gemini_direct") {
    const apiKey = settings.apiKey;
    if (!apiKey) {
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.failed",
        ok: false,
        durationMs: Date.now() - started,
        signatureHash,
        error: "No Gemini API key configured",
        meta: { provider, model },
      });
      return {
        ok: false,
        provider,
        protocol: effectiveProtocol,
        model,
        requestedImageSize: imageSize,
        fellBackFromImageSize,
        fellBackFromAspectRatio,
        reason: "No Gemini API key configured.",
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const ai = new GoogleGenAI({ apiKey });
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
        ...refImages.map((img) => ({ inlineData: img })),
        { text: promptText },
      ];
      const genConfig: Record<string, unknown> = {
        responseModalities: ["IMAGE", "TEXT"],
        abortSignal: controller.signal,
      };
      if (aspectRatio || imageSize) {
        const imageConfig: Record<string, unknown> = {};
        if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
        if (imageSize) imageConfig.imageSize = imageSize;
        genConfig.imageConfig = imageConfig;
      }
      let response: unknown;
      try {
        response = await ai.models.generateContent({
          model,
          contents: [{ role: "user", parts }],
          config: genConfig as { responseModalities: string[]; abortSignal?: AbortSignal },
        });
      } catch (firstErr) {
        if (
          !controller.signal.aborted &&
          firstErr instanceof Error &&
          /imageConfig|aspectRatio|imageSize/i.test(firstErr.message)
        ) {
          if (imageSize && aspectRatio && /imageSize/i.test(firstErr.message)) {
            fellBackFromImageSize = true;
            logWarn({
              traceId,
              category: "imgen.gateway",
              event: "render.image_size_fallback",
              ok: false,
              signatureHash,
              error: firstErr.message,
              meta: { provider, model, aspectRatio, imageSize },
            });
            try {
              response = await ai.models.generateContent({
                model,
                contents: [{ role: "user", parts }],
                config: {
                  responseModalities: ["IMAGE", "TEXT"],
                  imageConfig: { aspectRatio },
                  abortSignal: controller.signal,
                } as { responseModalities: string[]; abortSignal?: AbortSignal },
              });
            } catch (secondErr) {
              if (
                !controller.signal.aborted &&
                secondErr instanceof Error &&
                /imageConfig|aspectRatio/i.test(secondErr.message)
              ) {
                fellBackFromAspectRatio = true;
                response = await ai.models.generateContent({
                  model,
                  contents: [{ role: "user", parts }],
                  config: { responseModalities: ["IMAGE", "TEXT"], abortSignal: controller.signal },
                });
              } else {
                throw secondErr;
              }
            }
          } else if (aspectRatio || imageSize) {
            if (imageSize) fellBackFromImageSize = true;
            if (aspectRatio) fellBackFromAspectRatio = true;
            response = await ai.models.generateContent({
              model,
              contents: [{ role: "user", parts }],
              config: { responseModalities: ["IMAGE", "TEXT"], abortSignal: controller.signal },
            });
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      rawResponse = response;
      extracted = extractBase64ImageFromPayload(response);
    } catch (err) {
      const isTimedOut =
        controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
      const errMsg = isTimedOut
        ? `Gemini direct request timed out after ${Math.round(timeoutMs / 1000)}s`
        : err instanceof Error
          ? err.message
          : "Gemini request failed";
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.failed",
        ok: false,
        durationMs: Date.now() - started,
        signatureHash,
        error: errMsg,
        meta: {
          provider,
          model,
          aspectRatio,
          timeoutMs,
          refCount: refImages.length,
          refPayloadKb,
        },
      });
      return {
        ok: false,
        provider,
        protocol: effectiveProtocol,
        model,
        requestedImageSize: imageSize,
        fellBackFromImageSize,
        fellBackFromAspectRatio,
        reason: errMsg,
      };
    } finally {
      clearTimeout(timer);
    }
  } else {
    const baseUrl = resolveGatewayBaseUrl(settings.baseUrl);
    const proxyKey = settings.apiKey;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (proxyKey) {
      headers.Authorization = `Bearer ${proxyKey}`;
      headers["x-goog-api-key"] = proxyKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let endpoint: string;
      let reqBody: Record<string, unknown>;

      if (settings.protocol === "openai_chat") {
        endpoint = `${baseUrl}/v1/chat/completions`;
        reqBody = {
          model,
          modalities: ["text", "image"],
          messages: [
            {
              role: "user",
              content: [
                ...refImages.map((img) => ({
                  type: "image_url",
                  image_url: { url: `data:${img.mimeType};base64,${img.data}` },
                })),
                { type: "text", text: promptText },
              ],
            },
          ],
        };
      } else {
        endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        reqBody = {
          contents: [
            {
              role: "user",
              parts: [
                ...refImages.map((img) => ({ inlineData: img })),
                { text: promptText },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"],
            imageConfig: {
              aspectRatio,
              ...(imageSize ? { imageSize } : {}),
            },
          },
        };
      }

      let res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: controller.signal,
      });
      httpStatus = res.status;
      responseContentType = res.headers.get("content-type") || "";

      let rawBody = await res.text();
      responseBodyBytes = Buffer.byteLength(rawBody, "utf8");

      if (
        !res.ok &&
        res.status === 400 &&
        settings.protocol !== "openai_chat" &&
        imageSize &&
        /imageSize|imageConfig/i.test(rawBody) &&
        !controller.signal.aborted
      ) {
        fellBackFromImageSize = true;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "render.image_size_fallback",
          ok: false,
          signatureHash,
          error: rawBody.trim().replace(/\s+/g, " ").slice(0, 220),
          meta: { provider, model, aspectRatio, imageSize },
        });
        reqBody = {
          ...reqBody,
          generationConfig: {
            responseModalities: ["IMAGE", "TEXT"],
            imageConfig: { aspectRatio },
          },
        };
        res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(reqBody),
          signal: controller.signal,
        });
        httpStatus = res.status;
        responseContentType = res.headers.get("content-type") || "";
        rawBody = await res.text();
        responseBodyBytes = Buffer.byteLength(rawBody, "utf8");
      }

      let json: unknown = {};
      let jsonParseError: string | null = null;
      if (rawBody.trim()) {
        try {
          json = JSON.parse(rawBody);
        } catch (parseErr) {
          jsonParseError = parseErr instanceof Error ? parseErr.message : "Invalid JSON";
        }
      }

      if (!res.ok) {
        const errMsg = (json as { error?: { message?: string } | string })?.error;
        const bodyFallback = rawBody.trim().replace(/\s+/g, " ").slice(0, 220);
        const textErr =
          typeof errMsg === "string" && errMsg.trim()
            ? errMsg.trim()
            : typeof errMsg === "object" && errMsg?.message
              ? errMsg.message
              : bodyFallback || `CLIProxyAPI returned HTTP ${res.status}`;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "render.failed",
          ok: false,
          durationMs: Date.now() - started,
          signatureHash,
          error: textErr,
          meta: {
            provider,
            model,
            endpoint,
            httpStatus,
            responseContentType,
            responseBodyBytes,
            jsonParseError,
            timeoutMs,
            aspectRatio,
            refCount: refImages.length,
            refPayloadKb,
          },
        });
        return {
          ok: false,
          provider,
          protocol: effectiveProtocol,
          model,
          requestedImageSize: imageSize,
          fellBackFromImageSize,
          fellBackFromAspectRatio,
          reason: textErr,
        };
      }

      if (jsonParseError || !rawBody.trim()) {
        const reason = jsonParseError
          ? `CLIProxyAPI returned HTTP ${res.status} with invalid JSON (${jsonParseError})`
          : `CLIProxyAPI returned HTTP ${res.status} with an empty response body`;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "render.failed",
          ok: false,
          durationMs: Date.now() - started,
          signatureHash,
          error: reason,
          meta: {
            provider,
            model,
            endpoint,
            httpStatus,
            responseContentType,
            responseBodyBytes,
            jsonParseError,
            bodyPreview: rawBody.slice(0, 300),
            timeoutMs,
            aspectRatio,
            refCount: refImages.length,
            refPayloadKb,
          },
        });
        return {
          ok: false,
          provider,
          protocol: effectiveProtocol,
          model,
          requestedImageSize: imageSize,
          fellBackFromImageSize,
          fellBackFromAspectRatio,
          reason,
        };
      }

      rawResponse = json;
      extracted = extractBase64ImageFromPayload(json);
    } catch (err) {
      const isTimedOut =
        controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
      const reason = isTimedOut
        ? `CLIProxyAPI request timed out after ${Math.round(timeoutMs / 1000)}s${httpStatus ? ` (while reading HTTP ${httpStatus} body)` : ""}`
        : err instanceof Error
          ? err.message
          : "CLIProxyAPI request failed";
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.failed",
        ok: false,
        durationMs: Date.now() - started,
        signatureHash,
        error: reason,
        meta: {
          provider,
          model,
          baseUrl,
          httpStatus,
          responseContentType,
          responseBodyBytes,
          timeoutMs,
          aspectRatio,
          refCount: refImages.length,
          refPayloadKb,
        },
      });
      return {
        ok: false,
        provider,
        protocol: effectiveProtocol,
        model,
        requestedImageSize: imageSize,
        fellBackFromImageSize,
        fellBackFromAspectRatio,
        reason,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!extracted?.data) {
    const summary = summarizeNoImagePayload(rawResponse);
    const reason = summary.embeddedError
      ? `Gateway returned HTTP ${httpStatus ?? 200} with error: ${summary.embeddedError}`
      : summary.detailSuffix
        ? `Model response did not include an image payload (${summary.detailSuffix}).`
        : "Model response did not include an image payload. Check that the selected model supports image output.";
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "render.failed",
      ok: false,
      durationMs: Date.now() - started,
      signatureHash,
      error: reason,
      meta: {
        provider,
        model,
        protocol: settings.protocol,
        aspectRatio,
        timeoutMs,
        refCount: refImages.length,
        refPayloadKb,
        httpStatus,
        responseContentType,
        responseBodyBytes,
        ...summary.diagnostics,
      },
    });
    return {
      ok: false,
      provider,
      protocol: effectiveProtocol,
      model,
      requestedImageSize: imageSize,
      fellBackFromImageSize,
      fellBackFromAspectRatio,
      reason,
    };
  }

  return {
    ok: true,
    data: extracted.data,
    mimeType: extracted.mimeType,
    provider,
    protocol: effectiveProtocol,
    model,
    requestedImageSize: imageSize,
    fellBackFromImageSize,
    fellBackFromAspectRatio,
  };
}

/**
 * Config-flagged live full-body lookbook generator supporting Official Gemini API and CLIProxyAPI.
 * Uses authoritative admin global config for shared gateway renders and personal Gemini BYOK when present.
 */
export interface LookbookCreditReservation {
  reserved: boolean;
  usedAfter: number;
  usageDate?: string;
  reservationKey?: string | null;
}

export interface LookbookCreditControl {
  reserve: (source: "shared" | "byok") => LookbookCreditReservation;
  confirm: () => void;
  release: () => void;
  releaseOnError?: boolean;
}

export async function generateLiveLookbookIfEnabled(
  slots: OutfitSlots,
  traceId?: string,
  opts?: {
    dayMode?: DayMode;
    excludeBackdropIds?: string[];
    rotationSalt?: string;
    replaceExisting?: boolean;
    credit?: LookbookCreditControl;
  }
): Promise<{
  ok: boolean;
  filePath?: string;
  provider?: ImageGenProvider;
  model?: string;
  backdropId?: string;
  renderMeta?: LookbookRenderMeta;
  reason?: string;
}> {
  const started = Date.now();
  const hash = computeOutfitHash(slots);
  const cfg = loadConfig();
  if (!cfg.features.liveLookbookGeneration) {
    const reason = "Live lookbook generation is disabled in Settings (features.liveLookbookGeneration = false).";
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "render.blocked",
      ok: false,
      signatureHash: hash,
      error: reason,
    });
    return { ok: false, reason };
  }

  const tenant = getCurrentTenant();
  if (!tenant) {
    return { ok: false, reason: "Tenant context required for lookbook rendering." };
  }
  const activeSlug = tenant.slug;
  const settings = resolveEffectiveRenderSettings(cfg, tenant);
  if (settings.blockedReason) {
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "render.blocked",
      ok: false,
      signatureHash: hash,
      error: settings.blockedReason,
    });
    return { ok: false, reason: settings.blockedReason };
  }

  const provider = settings.provider;
  const model = settings.model;
  const aspectRatio = settings.aspectRatio;
  const keySource = settings.keySource;
  const creditSource: "shared" | "byok" = keySource === "byok" ? "byok" : "shared";
  let reservedCreditDate: string | null = null;
  let creditReservationKey: string | null = null;
  let creditOpen = false;

  const effectiveCap = tenant.dailyRenderQuota;
  const reservation: LookbookCreditReservation = opts?.credit
    ? opts.credit.reserve(creditSource)
    : tryReserveRenderCredit(tenant.id, creditSource, effectiveCap);
  if (!reservation.reserved) {
    const reason = `Daily shared render limit reached (${reservation.usedAfter}/${effectiveCap}). Add a personal Gemini BYOK key in Settings to keep rendering.`;
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "render.blocked",
      ok: false,
      signatureHash: hash,
      error: reason,
      meta: { usedToday: reservation.usedAfter, dailyQuota: tenant.dailyRenderQuota, effectiveCap },
    });
    return { ok: false, reason };
  }
  creditOpen = true;
  if (opts?.credit) {
    creditReservationKey = reservation.reservationKey ?? null;
  } else {
    reservedCreditDate = reservation.usageDate ?? null;
  }

  const releaseCreditOnFailure = () => {
    if (!creditOpen) return;
    creditOpen = false;
    if (opts?.credit) {
      if (opts.credit.releaseOnError !== false) opts.credit.release();
      return;
    }
    if (reservedCreditDate) {
      releaseReservedRenderCredit(tenant.id, creditSource, reservedCreditDate);
      reservedCreditDate = null;
    }
  };

  try {
    const store = getMediaStore();
    const refRel = resolveUserProfileRefRelPath(cfg);
    let refSelfie = await store.resolveLocalCachePath(activeSlug, refRel);
    if (!refSelfie && refRel !== "reference/profile_ref.jpg") {
      refSelfie = await store.resolveLocalCachePath(activeSlug, "reference/profile_ref.jpg");
    }
    const refImages: { mimeType: string; data: string }[] = [];

    if (refSelfie && fs.existsSync(refSelfie)) {
      refImages.push({
        mimeType: inferMimeType(refSelfie),
        data: fs.readFileSync(refSelfie).toString("base64"),
      });
    }

    for (const g of [slots.outerwear, slots.blazer, slots.midLayer, slots.baseTop, slots.trousers, slots.footwear]) {
      if (!g) continue;
      const f = await resolveLocalMediaFile(g.cardImage);
      if (f && fs.existsSync(f)) {
        refImages.push({
          mimeType: inferMimeType(f),
          data: fs.readFileSync(f).toString("base64"),
        });
      }
    }

    const { prompt: promptText, backdrop } = buildSingleLookbookPrompt({
      slots,
      profile: cfg.userProfile,
      dayMode: opts?.dayMode ?? "office_smart",
      signatureHash: hash,
      rotationSalt: opts?.rotationSalt,
      aspectRatio,
      excludeBackdropIds: opts?.excludeBackdropIds,
      cachedToday: peekCachedTodayForecast(cfg),
    });

    const refPayloadKb = Math.round(
      refImages.reduce((acc, im) => acc + Math.round(im.data.length * 0.75), 0) / 1024
    );
    logInfo({
      traceId,
      category: "imgen.gateway",
      event: "render.start",
      signatureHash: hash,
      meta: {
        provider,
        model,
        protocol: settings.protocol,
        backdropId: backdrop.id,
        refCount: refImages.length,
        refPayloadKb,
      },
    });

    const renderRes = await dispatchMultimodalImageRender({
      settings,
      aspectRatio,
      refImages,
      promptText,
      traceId,
      signatureHash: hash,
    });

    if (!renderRes.ok || !renderRes.data || !renderRes.mimeType) {
      releaseCreditOnFailure();
      return {
        ok: false,
        provider: renderRes.provider,
        model: renderRes.model,
        reason: renderRes.reason,
      };
    }

    const imgBuf = Buffer.from(renderRes.data, "base64");
    const magic = detectImageMagic(imgBuf);
    if (!magic) {
      releaseCreditOnFailure();
      return {
        ok: false,
        provider: renderRes.provider,
        model: renderRes.model,
        reason: "Upstream gateway returned an invalid image payload.",
      };
    }
    const ext = magic.ext;
    const outName = `live_${hash}.${ext}`;
    await store.putObject(activeSlug, `lookbooks/${outName}`, imgBuf, magic.mime);

    const dims = parseImageDimensions(imgBuf);
    const baseMeta: LookbookRenderMeta = {
      source: "live",
      provider: renderRes.provider,
      protocol: renderRes.protocol,
      model: renderRes.model,
      refMode: "single_cards",
      requestedImageSize: "1K",
      fellBackFromImageSize: Boolean(renderRes.fellBackFromImageSize),
      fellBackFromAspectRatio: Boolean(renderRes.fellBackFromAspectRatio),
      ...(dims ? { rawWidth: dims.width, rawHeight: dims.height } : {}),
      backdropId: backdrop.id,
    };
    const renderMeta: LookbookRenderMeta = {
      ...baseMeta,
      ...evaluateRenderDegradation(baseMeta),
    };

    const apiUrl = `/api/media/lookbooks/${outName}`;
    const entry = {
      id: `live_${hash}`,
      signatureHash: hash,
      semanticKey: buildSemanticKey(slots),
      filePath: apiUrl,
      title: formatOutfitPlusTitle(slots),
      garmentIds: [
        slots.baseTop.id,
        slots.midLayer?.id,
        slots.blazer?.id,
        slots.outerwear?.id,
        slots.trousers?.id,
        slots.footwear.id,
      ].filter(Boolean) as string[],
      createdAt: new Date().toISOString(),
      renderMeta,
    };

    const { supersededFilePaths } = commitLookbooksAndDequeueBatch([entry], [hash], {
      replaceMatching: Boolean(opts?.replaceExisting),
      reservationKey: opts?.credit ? creditReservationKey : undefined,
    });
    creditOpen = false;
    if (opts?.credit) opts.credit.confirm();
    if (supersededFilePaths.length > 0) {
      await cleanupSupersededLookbookMedia(activeSlug, supersededFilePaths, traceId);
    }

    logInfo({
      traceId,
      category: "imgen.gateway",
      event: "render.complete",
      ok: true,
      durationMs: Date.now() - started,
      signatureHash: hash,
      meta: {
        provider,
        model,
        filePath: apiUrl,
        bytes: imgBuf.length,
        mimeType: magic.mime,
        backdropId: backdrop.id,
        degraded: renderMeta.degraded,
      },
    });

    return { ok: true, filePath: apiUrl, provider, model, backdropId: backdrop.id, renderMeta };
  } catch (err) {
    releaseCreditOnFailure();
    throw err;
  }
}

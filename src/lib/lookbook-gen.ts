import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import {
  getTodayRenderUsage,
  releaseReservedRenderCredit,
  tryReserveRenderCredit,
} from "./auth";
import { removeBakeQueueItem } from "./bake-queue";
import {
  getCliProxyApiKey,
  getGeminiApiKey,
  isMultiUserInitialized,
  loadConfig,
  loadGlobalConfig,
  readSystemSecretField,
  readUserSecretField,
  resolveUserProfileRefRelPath,
} from "./config";
import { appendLookbookToSeedCatalog, getTodayLiveRendersCount, saveLookbookEntry } from "./db";
import { buildSemanticKey, computeOutfitHash } from "./engine";
import { logInfo, logWarn } from "./logger";
import { getMediaStore, normalizeMediaRelPath } from "./media-store";
import { formatOutfitPlusTitle } from "./style-packs";
import { getCurrentTenant } from "./tenant-context";
import type {
  AppConfig,
  AuthUser,
  ImageGenProtocol,
  ImageGenProvider,
  OutfitSlots,
} from "./types";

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
  if (!isMultiUserInitialized()) {
    const imgCfg = cfg.integrations.imageGen;
    const provider = imgCfg.provider;
    const apiKey = provider === "gemini_direct" ? getGeminiApiKey() : getCliProxyApiKey();
    return {
      provider,
      baseUrl: imgCfg.baseUrl,
      protocol: imgCfg.protocol,
      model: imgCfg.model || "gemini-3-pro-image-preview",
      aspectRatio: imgCfg.aspectRatio || "9:16",
      timeoutMs: imgCfg.timeoutMs || 90000,
      keySource: apiKey ? "shared" : "none",
      apiKey,
    };
  }

  const globalCfg = loadGlobalConfig();
  const policies = globalCfg.policies;
  const globalImg = globalCfg.integrations.imageGen;
  const tenantSlug = tenant?.slug;
  const isAdmin = tenant?.role === "admin";
  const byokGemini = readUserSecretField("geminiApiKey", tenantSlug);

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
  const slug = getCurrentTenant()?.slug || "__legacy__";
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
  payload: unknown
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

  return null;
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
              ? "No shared Gemini API key stored in ./data/system/secrets.local.json."
              : "No Gemini API key stored in secrets.local.json.",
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

  if (isMultiUserInitialized() && tenant && settings.keySource !== "byok") {
    const usage = getTodayRenderUsage(tenant.id);
    const effectiveCap = tenant.dailyRenderQuota;
    if (usage.sharedCount >= effectiveCap) {
      return {
        ready: false,
        reason: `Daily shared render limit reached (${usage.sharedCount}/${effectiveCap}). Add a personal Gemini BYOK key in Settings or wait until tomorrow.`,
      };
    }
  } else if (!isMultiUserInitialized()) {
    const dailyCap = cfg.integrations.dailyAutoRenderCap;
    const usedToday = getTodayLiveRendersCount();
    if (dailyCap > 0 && usedToday >= dailyCap) {
      return {
        ready: false,
        reason: `Daily live render cap reached (${usedToday}/${dailyCap}).`,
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

export async function dispatchMultimodalImageRender(opts: {
  settings: EffectiveRenderSettings;
  aspectRatio: string;
  refImages: Array<{ mimeType: string; data: string }>;
  promptText: string;
  traceId?: string;
  signatureHash?: string;
}): Promise<{
  ok: boolean;
  data?: string;
  mimeType?: string;
  provider: ImageGenProvider;
  model: string;
  reason?: string;
}> {
  const { settings, aspectRatio, refImages, promptText, traceId, signatureHash } = opts;
  const { provider, model, timeoutMs } = settings;
  const started = Date.now();
  let extracted: { data: string; mimeType: string } | null = null;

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
        model,
        reason: "No Gemini API key configured in ./data/secrets.local.json.",
      };
    }
    try {
      const ai = new GoogleGenAI({ apiKey });
      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
        ...refImages.map((img) => ({ inlineData: img })),
        { text: promptText },
      ];
      const genConfig: Record<string, unknown> = {
        responseModalities: ["IMAGE", "TEXT"],
      };
      if (aspectRatio) {
        genConfig.imageConfig = { aspectRatio };
      }
      let response: unknown;
      try {
        response = await ai.models.generateContent({
          model,
          contents: [{ role: "user", parts }],
          config: genConfig as { responseModalities: string[] },
        });
      } catch (firstErr) {
        if (aspectRatio && firstErr instanceof Error && /imageConfig|aspectRatio/i.test(firstErr.message)) {
          response = await ai.models.generateContent({
            model,
            contents: [{ role: "user", parts }],
            config: { responseModalities: ["IMAGE", "TEXT"] },
          });
        } else {
          throw firstErr;
        }
      }
      extracted = extractBase64ImageFromPayload(response);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Gemini request failed";
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.failed",
        ok: false,
        durationMs: Date.now() - started,
        signatureHash,
        error: errMsg,
        meta: { provider, model },
      });
      return { ok: false, provider, model, reason: errMsg };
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
            imageConfig: { aspectRatio },
          },
        };
      }

      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = (json as { error?: { message?: string } | string })?.error;
        const textErr =
          typeof errMsg === "string"
            ? errMsg
            : errMsg?.message || `CLIProxyAPI returned HTTP ${res.status}`;
        logWarn({
          traceId,
          category: "imgen.gateway",
          event: "render.failed",
          ok: false,
          durationMs: Date.now() - started,
          signatureHash,
          error: textErr,
          meta: { provider, model, endpoint, httpStatus: res.status },
        });
        return { ok: false, provider, model, reason: textErr };
      }
      extracted = extractBase64ImageFromPayload(json);
    } catch (err) {
      const reason =
        err instanceof Error
          ? err.name === "AbortError"
            ? `CLIProxyAPI request timed out after ${Math.round(timeoutMs / 1000)}s`
            : err.message
          : "CLIProxyAPI request failed";
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.failed",
        ok: false,
        durationMs: Date.now() - started,
        signatureHash,
        error: reason,
        meta: { provider, model, baseUrl },
      });
      return { ok: false, provider, model, reason };
    } finally {
      clearTimeout(timer);
    }
  }

  if (!extracted?.data) {
    const reason =
      "Model response did not include an image payload. Check that the selected model supports image output.";
    logWarn({
      traceId,
      category: "imgen.gateway",
      event: "render.failed",
      ok: false,
      durationMs: Date.now() - started,
      signatureHash,
      error: reason,
      meta: { provider, model },
    });
    return {
      ok: false,
      provider,
      model,
      reason,
    };
  }

  return {
    ok: true,
    data: extracted.data,
    mimeType: extracted.mimeType,
    provider,
    model,
  };
}

/**
 * Config-flagged live full-body lookbook generator supporting Official Gemini API and CLIProxyAPI.
 * Uses authoritative admin global config for shared gateway renders and personal Gemini BYOK when present.
 */
export async function generateLiveLookbookIfEnabled(
  slots: OutfitSlots,
  traceId?: string
): Promise<{
  ok: boolean;
  filePath?: string;
  provider?: ImageGenProvider;
  model?: string;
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
  const activeSlug = tenant?.slug || "__legacy__";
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

  if (isMultiUserInitialized() && tenant) {
    const effectiveCap = tenant.dailyRenderQuota;
    const reservation = tryReserveRenderCredit(tenant.id, creditSource, effectiveCap);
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
    reservedCreditDate = reservation.usageDate;
  } else if (!isMultiUserInitialized()) {
    const dailyCap = cfg.integrations.dailyAutoRenderCap;
    const usedToday = getTodayLiveRendersCount();
    if (dailyCap > 0 && usedToday >= dailyCap) {
      const reason = `Daily live render cap reached (${usedToday}/${dailyCap}). Increase integrations.dailyAutoRenderCap in config.json.`;
      logWarn({
        traceId,
        category: "imgen.gateway",
        event: "render.blocked",
        ok: false,
        signatureHash: hash,
        error: reason,
        meta: { usedToday, dailyCap },
      });
      return { ok: false, reason };
    }
  }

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
        refCount: refImages.length,
        refPayloadKb,
      },
    });

    const isOnePiece = slots.baseTop.category === "dress_jumpsuit";
    const desc = [
      slots.outerwear ? `Outerwear: ${slots.outerwear.name} (${slots.outerwear.primaryColor})` : null,
      slots.blazer ? `Blazer: ${slots.blazer.name} (${slots.blazer.primaryColor})` : null,
      slots.midLayer ? `Mid-layer: ${slots.midLayer.name} (${slots.midLayer.primaryColor})` : null,
      `${isOnePiece ? "One-piece" : "Base top"}: ${slots.baseTop.name} (${slots.baseTop.primaryColor})`,
      slots.trousers
        ? `${slots.trousers.category === "skirt" ? "Skirt" : "Trousers"}: ${slots.trousers.name} (${slots.trousers.primaryColor})`
        : null,
      `Footwear: ${slots.footwear.name} (${slots.footwear.primaryColor})`,
    ]
      .filter(Boolean)
      .join("; ");

    const profile = cfg.userProfile;
    const stylePackPhrase =
      profile.stylePack === "unisex" ? "tailored fashion" : profile.stylePack;
    const promptText =
      `Generate a photorealistic ${aspectRatio} vertical full-body ${profile.backdropSetting} ${stylePackPhrase} lookbook portrait ` +
      `of ${profile.subjectDescription} (${profile.appearanceNotes}) wearing this exact outfit in soft natural daylight: ${desc}. ` +
      `Sharp head-to-shoe framing with full footwear visible, zero text overlays, zero watermarks.`;

    const renderRes = await dispatchMultimodalImageRender({
      settings,
      aspectRatio,
      refImages,
      promptText,
      traceId,
      signatureHash: hash,
    });

    if (!renderRes.ok || !renderRes.data || !renderRes.mimeType) {
      if (reservedCreditDate && tenant) {
        releaseReservedRenderCredit(tenant.id, creditSource, reservedCreditDate);
        reservedCreditDate = null;
      }
      return {
        ok: false,
        provider: renderRes.provider,
        model: renderRes.model,
        reason: renderRes.reason,
      };
    }

    const ext = extFromMimeType(renderRes.mimeType);
    const outName = `live_${hash}.${ext}`;
    const imgBuf = Buffer.from(renderRes.data, "base64");
    await store.putObject(activeSlug, `lookbooks/${outName}`, imgBuf, renderRes.mimeType);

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
    };

    saveLookbookEntry(entry);
    appendLookbookToSeedCatalog(entry);
    removeBakeQueueItem(hash);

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
        mimeType: renderRes.mimeType,
      },
    });

    return { ok: true, filePath: apiUrl, provider, model };
  } catch (err) {
    if (reservedCreditDate && tenant) {
      releaseReservedRenderCredit(tenant.id, creditSource, reservedCreditDate);
      reservedCreditDate = null;
    }
    throw err;
  }
}

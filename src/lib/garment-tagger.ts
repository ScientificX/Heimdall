import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import {
  getCliProxyApiKey,
  getGeminiApiKey,
  isMultiUserInitialized,
  loadGlobalConfig,
  readSystemSecretField,
  readUserSecretField,
} from "./config";
import { logInfo, logWarn } from "./logger";
import { resolveGatewayBaseUrl } from "./lookbook-gen";
import type {
  AppConfig,
  AuthUser,
  ColorFamily,
  FitSilhouette,
  Garment,
  GarmentCategory,
  ImageGenProtocol,
  ImageGenProvider,
  PatternType,
  StylePackId,
} from "./types";

const VALID_CATEGORIES = [
  "outerwear",
  "blazer_suit",
  "knitwear",
  "shirt",
  "polo_tee",
  "dress_jumpsuit",
  "skirt",
  "trousers",
  "footwear",
  "accessory",
] as const;

const VALID_COLORS = [
  "white",
  "cream_stone",
  "grey",
  "charcoal",
  "black",
  "navy",
  "light_blue",
  "mid_blue",
  "green",
  "olive",
  "brown",
  "tan_camel",
  "burgundy_plum",
  "pink",
  "rust_terracotta",
  "multi",
] as const;

const VALID_PATTERNS = [
  "solid",
  "micro_houndstooth",
  "medium_houndstooth",
  "fine_stripe",
  "bold_stripe",
  "pinstripe_chalk",
  "check_plaid",
  "textured_weave",
  "graphic_print",
  "patchwork",
] as const;

const VALID_SILHOUETTES = [
  "boot_friendly_straight_wide",
  "regular_tailored",
  "slim_tapered",
  "relaxed_casual",
  "na",
] as const;

const VALID_CARE_LEVELS = [
  "non_iron",
  "low_crease",
  "needs_iron",
  "dry_clean_only",
  "wipe_brush",
] as const;

const VlmTagItemSchema = z.object({
  cellLabel: z.string().optional(),
  name: z.string().min(2).max(96),
  brand: z.string().nullable().default(null),
  category: z.enum(VALID_CATEGORIES).catch("shirt"),
  subcategory: z.string().min(2).max(48).catch("dress_shirt"),
  primaryColor: z.string().min(2).max(48).catch("mid grey"),
  colorFamily: z.enum(VALID_COLORS).catch("grey"),
  pattern: z.enum(VALID_PATTERNS).catch("solid"),
  fabric: z.string().min(2).max(48).catch("cotton_twill"),
  fitSilhouette: z.enum(VALID_SILHOUETTES).catch("regular_tailored"),
  sleeveType: z.enum(["long", "short", "sleeveless", "na"]).catch("long"),
  collarType: z.string().min(1).max(40).catch("classic_spread"),
  careLevel: z.enum(VALID_CARE_LEVELS).catch("low_crease"),
  careTrack: z.string().min(2).max(48).catch("machine_colours"),
  formality: z.number().int().min(1).max(5).catch(3),
  warmth: z.number().int().min(1).max(5).catch(3),
  rainSafe: z.boolean().catch(true),
  suede: z.boolean().catch(false),
  officeFriendly: z.boolean().catch(true),
  notes: z.string().max(240).catch(""),
  rotationNeededCw: z
    .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
    .catch(0),
  isDuplicateOf: z.string().nullable().catch(null),
  isMultiItemPhoto: z.boolean().catch(false),
});

export type VlmGarmentTag = z.infer<typeof VlmTagItemSchema>;

interface EffectiveVlmSettings {
  provider: ImageGenProvider;
  baseUrl: string;
  protocol: ImageGenProtocol;
  model: string;
  apiKey: string | null;
}

function resolveVlmSettings(
  cfg: AppConfig,
  tenant: AuthUser | null | undefined
): EffectiveVlmSettings {
  const globalVlmModel = isMultiUserInitialized()
    ? loadGlobalConfig().enrichment.vlmModel?.trim()
    : "";
  const defaultModel =
    process.env.HEIMDALL_VLM_TAGGER_MODEL?.trim() || globalVlmModel || "gemini-2.5-flash";

  if (!isMultiUserInitialized()) {
    const gemKey = getGeminiApiKey();
    if (gemKey) {
      return {
        provider: "gemini_direct",
        baseUrl: "",
        protocol: "gemini_v1beta",
        model: defaultModel,
        apiKey: gemKey,
      };
    }
    return {
      provider: cfg.integrations.imageGen.provider,
      baseUrl: cfg.integrations.imageGen.baseUrl,
      protocol: cfg.integrations.imageGen.protocol,
      model: defaultModel,
      apiKey: getCliProxyApiKey(),
    };
  }

  const globalCfg = loadGlobalConfig();
  const slug = tenant?.slug;

  if (globalCfg.policies.allowUserByok && slug) {
    const byokGemini = readUserSecretField("geminiApiKey", slug);
    if (byokGemini) {
      return {
        provider: "gemini_direct",
        baseUrl: "",
        protocol: "gemini_v1beta",
        model: defaultModel,
        apiKey: byokGemini,
      };
    }
    const byokProxy = readUserSecretField("cliProxyApiKey", slug);
    if (byokProxy) {
      return {
        provider: "cli_proxy_api",
        baseUrl: globalCfg.integrations.imageGen.baseUrl,
        protocol: globalCfg.integrations.imageGen.protocol,
        model: defaultModel,
        apiKey: byokProxy,
      };
    }
  }

  const sysGemini = readSystemSecretField("geminiApiKey");
  const sysProxy = readSystemSecretField("cliProxyApiKey");

  if (globalCfg.integrations.imageGen.provider === "cli_proxy_api" && (sysProxy || !sysGemini)) {
    return {
      provider: "cli_proxy_api",
      baseUrl: globalCfg.integrations.imageGen.baseUrl,
      protocol: globalCfg.integrations.imageGen.protocol,
      model: defaultModel,
      apiKey: sysProxy,
    };
  }
  if (sysGemini) {
    return {
      provider: "gemini_direct",
      baseUrl: "",
      protocol: "gemini_v1beta",
      model: defaultModel,
      apiKey: sysGemini,
    };
  }
  return {
    provider: "cli_proxy_api",
    baseUrl: globalCfg.integrations.imageGen.baseUrl,
    protocol: globalCfg.integrations.imageGen.protocol,
    model: defaultModel,
    apiKey: sysProxy,
  };
}

function normalizeTagObject(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    cellLabel: raw.cellLabel ?? raw.cell_label,
    name: raw.name,
    brand: raw.brand ?? null,
    category: raw.category,
    subcategory: raw.subcategory ?? raw.sub_category,
    primaryColor: raw.primaryColor ?? raw.primary_color,
    colorFamily: raw.colorFamily ?? raw.color_family,
    pattern: raw.pattern,
    fabric: raw.fabric,
    fitSilhouette: raw.fitSilhouette ?? raw.fit_silhouette,
    sleeveType: raw.sleeveType ?? raw.sleeve_type,
    collarType: raw.collarType ?? raw.collar_type,
    careLevel: raw.careLevel ?? raw.care_level,
    careTrack: raw.careTrack ?? raw.care_track,
    formality: raw.formality !== undefined ? Number(raw.formality) : undefined,
    warmth: raw.warmth !== undefined ? Number(raw.warmth) : undefined,
    rainSafe: raw.rainSafe ?? raw.rain_safe,
    suede: raw.suede,
    officeFriendly: raw.officeFriendly ?? raw.office_friendly,
    notes: raw.notes ?? "",
    rotationNeededCw:
      raw.rotationNeededCw !== undefined || raw.rotation_needed_cw !== undefined
        ? Number(raw.rotationNeededCw ?? raw.rotation_needed_cw)
        : 0,
    isDuplicateOf: raw.isDuplicateOf ?? raw.is_duplicate_of ?? null,
    isMultiItemPhoto: raw.isMultiItemPhoto ?? raw.is_multi_item_photo ?? false,
  };
}

function extractTextFromGatewayPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const obj = payload as Record<string, unknown>;
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  for (const c of candidates) {
    const parts = (c as { content?: { parts?: Array<{ text?: string }> } })?.content?.parts;
    if (Array.isArray(parts)) {
      const joined = parts
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n");
      if (joined) return joined;
    }
  }
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  for (const ch of choices) {
    const content = (ch as { message?: { content?: unknown } })?.message?.content;
    if (typeof content === "string" && content.trim()) return content;
  }
  if (typeof obj.text === "string") return obj.text;
  return "";
}

function parseJsonPayloadLoose(rawText: string): unknown {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

function buildStylePackPromptContext(stylePack: StylePackId): string {
  if (stylePack === "womenswear") {
    return (
      "STYLE PACK: womenswear. Map one-piece dresses and jumpsuits strictly to category='dress_jumpsuit' " +
      "(subcategories: midi_dress, maxi_dress, mini_dress, wrap_dress, slip_dress, knit_dress, sheath_dress, jumpsuit) " +
      "and skirts strictly to category='skirt' (subcategories: midi_skirt, pleated_skirt, pencil_skirt, mini_skirt, maxi_skirt, satin_skirt). " +
      "Map blouses/shells to category='shirt' (blouse, silk_blouse, camisole_shell, dress_shirt), knitwear/cardigans to 'knitwear' (cardigan, crewneck_sweater, turtleneck), " +
      "blazers to 'blazer_suit' (blazer, boucle_jacket), trousers to 'trousers' (tailored_trousers, wool_flannel, jeans), and shoes to 'footwear' (heels_pumps, slingbacks, ankle_boots, knee_boots, ballet_flats, loafers, chelsea_boots, sneakers)."
    );
  }
  if (stylePack === "unisex") {
    return (
      "STYLE PACK: unisex. Use gender-neutral garment descriptions across categories " +
      "(outerwear, blazer_suit, knitwear, shirt, polo_tee, dress_jumpsuit, skirt, trousers, footwear, accessory) " +
      "and favor accurate silhouette tags such as boot_friendly_straight_wide, regular_tailored, relaxed_casual."
    );
  }
  return (
    "STYLE PACK: menswear. Map pieces into category values " +
    "(outerwear, blazer_suit, knitwear, shirt, polo_tee, trousers, footwear, accessory) " +
    "with classic subcategories like dress_shirt, casual_oxford, wool_flannel, chinos, jeans, blazer, chelsea_boots, sneakers, crewneck_sweater."
  );
}

export function buildFallbackTag(opts: {
  filename: string;
  category?: GarmentCategory;
  colorFamily?: ColorFamily;
  primaryColor?: string;
}): VlmGarmentTag {
  const stem = opts.filename
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const titleName = stem
    ? stem.replace(/\b\w/g, (ch) => ch.toUpperCase()).slice(0, 80)
    : "Wardrobe Garment";
  const category: GarmentCategory = opts.category || "shirt";
  const subByCat: Record<GarmentCategory, string> = {
    outerwear: "casual_jacket",
    blazer_suit: "blazer",
    knitwear: "crewneck_sweater",
    shirt: "dress_shirt",
    polo_tee: "pique_polo",
    dress_jumpsuit: "midi_dress",
    skirt: "midi_skirt",
    trousers: "tailored_trousers",
    footwear: "chelsea_boots",
    accessory: "leather_belt",
  };
  const silhouetteByCat: Record<GarmentCategory, FitSilhouette> = {
    outerwear: "regular_tailored",
    blazer_suit: "regular_tailored",
    knitwear: "regular_tailored",
    shirt: "regular_tailored",
    polo_tee: "regular_tailored",
    dress_jumpsuit: "regular_tailored",
    skirt: "regular_tailored",
    trousers: "boot_friendly_straight_wide",
    footwear: "na",
    accessory: "na",
  };

  return {
    name: titleName,
    brand: null,
    category,
    subcategory: subByCat[category],
    primaryColor: opts.primaryColor || "mid grey",
    colorFamily: opts.colorFamily || "grey",
    pattern: "solid" as PatternType,
    fabric: category === "trousers" ? "wool_flannel" : "cotton_twill",
    fitSilhouette: silhouetteByCat[category],
    sleeveType:
      category === "trousers" ||
      category === "skirt" ||
      category === "footwear" ||
      category === "accessory"
        ? "na"
        : "long",
    collarType: category === "shirt" ? "classic_spread" : "na",
    careLevel: category === "blazer_suit" || category === "outerwear" ? "dry_clean_only" : "low_crease",
    careTrack: category,
    formality: category === "blazer_suit" ? 4 : 3,
    warmth: category === "outerwear" ? 4 : 3,
    rainSafe: true,
    suede: false,
    officeFriendly: true,
    notes: "Cataloged via Heimdall enrichment pipeline",
    rotationNeededCw: 0,
    isDuplicateOf: null,
    isMultiItemPhoto: false,
  };
}

async function callVisionJsonGateway(opts: {
  settings: EffectiveVlmSettings;
  images: Array<{ mimeType: string; data: string }>;
  prompt: string;
}): Promise<unknown> {
  const { settings, images, prompt } = opts;
  if (!settings.apiKey && settings.provider !== "cli_proxy_api") {
    throw new Error("No Gemini API key configured");
  }

  if (settings.provider === "gemini_direct") {
    const ai = new GoogleGenAI({ apiKey: settings.apiKey! });
    const parts = [
      ...images.map((im) => ({ inlineData: im })),
      { text: prompt },
    ];
    const response = await ai.models.generateContent({
      model: settings.model,
      contents: [{ role: "user", parts }],
      config: {
        responseMimeType: "application/json",
      },
    });
    const text = extractTextFromGatewayPayload(response);
    return parseJsonPayloadLoose(text);
  }

  const baseUrl = resolveGatewayBaseUrl(settings.baseUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (settings.apiKey) {
    headers.Authorization = `Bearer ${settings.apiKey}`;
    headers["x-goog-api-key"] = settings.apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 75_000);
  try {
    let endpoint: string;
    let body: Record<string, unknown>;
    if (settings.protocol === "openai_chat") {
      endpoint = `${baseUrl}/v1/chat/completions`;
      body = {
        model: settings.model,
        messages: [
          {
            role: "user",
            content: [
              ...images.map((im) => ({
                type: "image_url",
                image_url: { url: `data:${im.mimeType};base64,${im.data}` },
              })),
              { type: "text", text: prompt },
            ],
          },
        ],
      };
    } else {
      endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`;
      body = {
        contents: [
          {
            role: "user",
            parts: [...images.map((im) => ({ inlineData: im })), { text: prompt }],
          },
        ],
        generationConfig: {
          responseMimeType: "application/json",
        },
      };
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = await res.json();
    if (!res.ok) {
      throw new Error(`VLM gateway returned HTTP ${res.status}`);
    }
    const text = extractTextFromGatewayPayload(json);
    return parseJsonPayloadLoose(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function tagContactSheet(opts: {
  sheetJpegBase64: string;
  cells: Array<{ cellLabel: string; originalFilename: string; deltaFromPrevSec: number | null }>;
  stylePack: StylePackId;
  cfg: AppConfig;
  tenant: AuthUser | null | undefined;
  traceId?: string;
}): Promise<Map<string, { tag: VlmGarmentTag; source: "vlm" | "fallback" }>> {
  const results = new Map<string, { tag: VlmGarmentTag; source: "vlm" | "fallback" }>();
  const settings = resolveVlmSettings(opts.cfg, opts.tenant);

  if (!settings.apiKey && settings.provider !== "cli_proxy_api") {
    for (const c of opts.cells) {
      results.set(c.cellLabel, {
        tag: buildFallbackTag({ filename: c.originalFilename }),
        source: "fallback",
      });
    }
    return results;
  }

  const cellHints = opts.cells
    .map(
      (c) =>
        `${c.cellLabel} (${c.originalFilename}${c.deltaFromPrevSec !== null ? `, +${c.deltaFromPrevSec}s from previous` : ""})`
    )
    .join("; ");

  const prompt = [
    "You are cataloging garments from a numbered 3x3 contact sheet for Heimdall Wardrobe OS.",
    buildStylePackPromptContext(opts.stylePack),
    `Cells present: ${cellHints}.`,
    "Return a strict JSON array with ONE object per cell containing:",
    `cellLabel ("#01"..), name, brand (string|null), category (${VALID_CATEGORIES.join("|")}), subcategory, primaryColor, colorFamily (${VALID_COLORS.join("|")}), pattern (${VALID_PATTERNS.join("|")}), fabric, fitSilhouette (${VALID_SILHOUETTES.join("|")}), sleeveType ("long"|"short"|"sleeveless"|"na"), collarType, careLevel (${VALID_CARE_LEVELS.join("|")}), careTrack, formality (1..5), warmth (1..5), rainSafe (bool), suede (bool), officeFriendly (bool), notes, rotationNeededCw (0|90|180|270 clockwise to stand garment upright), isDuplicateOf (previous cellLabel string like "#01" if same garment photographed in a burst, else null), isMultiItemPhoto (bool).`,
  ].join("\n");

  const started = Date.now();
  try {
    const parsed = await callVisionJsonGateway({
      settings,
      images: [{ mimeType: "image/jpeg", data: opts.sheetJpegBase64 }],
      prompt,
    });
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { items?: unknown[] })?.items)
        ? (parsed as { items: unknown[] }).items
        : [];

    for (let i = 0; i < opts.cells.length; i++) {
      const cell = opts.cells[i];
      const match =
        list.find(
          (row) =>
            row &&
            typeof row === "object" &&
            String((row as Record<string, unknown>).cellLabel ?? (row as Record<string, unknown>).cell_label ?? "").trim() ===
              cell.cellLabel
        ) || list[i];

      if (match && typeof match === "object") {
        const zodRes = VlmTagItemSchema.safeParse(normalizeTagObject(match as Record<string, unknown>));
        if (zodRes.success) {
          results.set(cell.cellLabel, { tag: zodRes.data, source: "vlm" });
          continue;
        }
      }
      results.set(cell.cellLabel, {
        tag: buildFallbackTag({ filename: cell.originalFilename }),
        source: "fallback",
      });
    }

    logInfo({
      traceId: opts.traceId,
      category: "imgen.gateway",
      event: "vlm.sheet_tagged",
      ok: true,
      durationMs: Date.now() - started,
      meta: { cellCount: opts.cells.length, model: settings.model },
    });
  } catch (err) {
    logWarn({
      traceId: opts.traceId,
      category: "imgen.gateway",
      event: "vlm.sheet_fallback",
      ok: false,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : "VLM sheet tagging failed",
    });
    for (const c of opts.cells) {
      results.set(c.cellLabel, {
        tag: buildFallbackTag({ filename: c.originalFilename }),
        source: "fallback",
      });
    }
  }

  return results;
}

export async function tagSingleGarment(opts: {
  imageBase64: string;
  mimeType: string;
  filename: string;
  hintCategory?: GarmentCategory;
  stylePack: StylePackId;
  cfg: AppConfig;
  tenant: AuthUser | null | undefined;
  traceId?: string;
}): Promise<{ tag: VlmGarmentTag; source: "vlm" | "fallback" }> {
  const settings = resolveVlmSettings(opts.cfg, opts.tenant);
  if (!settings.apiKey && settings.provider !== "cli_proxy_api") {
    return {
      tag: buildFallbackTag({ filename: opts.filename, category: opts.hintCategory }),
      source: "fallback",
    };
  }

  const prompt = [
    "Identify this single wardrobe garment for Heimdall Wardrobe OS.",
    buildStylePackPromptContext(opts.stylePack),
    opts.hintCategory ? `Category hint: ${opts.hintCategory}.` : "",
    "Return ONE strict JSON object with:",
    `name, brand (string|null), category (${VALID_CATEGORIES.join("|")}), subcategory, primaryColor, colorFamily (${VALID_COLORS.join("|")}), pattern (${VALID_PATTERNS.join("|")}), fabric, fitSilhouette (${VALID_SILHOUETTES.join("|")}), sleeveType ("long"|"short"|"sleeveless"|"na"), collarType, careLevel (${VALID_CARE_LEVELS.join("|")}), careTrack, formality (1..5), warmth (1..5), rainSafe (bool), suede (bool), officeFriendly (bool), notes, rotationNeededCw (0|90|180|270), isDuplicateOf (null), isMultiItemPhoto (bool).`,
  ]
    .filter(Boolean)
    .join("\n");

  const started = Date.now();
  try {
    const parsed = await callVisionJsonGateway({
      settings,
      images: [{ mimeType: opts.mimeType, data: opts.imageBase64 }],
      prompt,
    });
    const obj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (obj && typeof obj === "object") {
      const zodRes = VlmTagItemSchema.safeParse(normalizeTagObject(obj as Record<string, unknown>));
      if (zodRes.success) {
        logInfo({
          traceId: opts.traceId,
          category: "imgen.gateway",
          event: "vlm.single_tagged",
          ok: true,
          durationMs: Date.now() - started,
          meta: { model: settings.model, category: zodRes.data.category },
        });
        return { tag: zodRes.data, source: "vlm" };
      }
    }
  } catch (err) {
    logWarn({
      traceId: opts.traceId,
      category: "imgen.gateway",
      event: "vlm.single_fallback",
      ok: false,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : "VLM single garment tag failed",
    });
  }

  return {
    tag: buildFallbackTag({ filename: opts.filename, category: opts.hintCategory }),
    source: "fallback",
  };
}

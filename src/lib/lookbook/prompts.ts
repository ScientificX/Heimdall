import { resolveStyleLane } from "../../shared/taste-lanes";
import type {
  DailyForecastSummary,
  DayMode,
  Garment,
  OutfitSlots,
  StyleLaneId,
  StylePackId,
  UserProfileConfig,
} from "../../types";

export interface BackdropSpec {
  id: string;
  scene: string;
}

export interface ResolvedBackdrop {
  id: string;
  settingPhrase: string;
  lightingPhrase: string;
}

export const MAX_GARMENT_NOTE_CHARS = 140;

export const BACKDROP_POOLS: Record<StyleLaneId, readonly BackdropSpec[]> = {
  sharp_tailoring: [
    {
      id: "tailoring_limestone_facade",
      scene: "smooth pale limestone facade with subtle pillars",
    },
    {
      id: "tailoring_brick_door",
      scene: "quiet brick facade with a dark painted paneled door and iron railings",
    },
    {
      id: "tailoring_stone_archway",
      scene: "clean stone steps beside a tall recessed archway",
    },
    {
      id: "tailoring_courtyard_wall",
      scene: "pale stone courtyard wall with tall dark-framed windows",
    },
  ],
  office_smart: [
    {
      id: "office_townhouse_door",
      scene: "brick townhouse facade with a painted paneled doorway and cast-iron railing",
    },
    {
      id: "office_glass_limestone",
      scene: "clean glass-and-limestone building wall",
    },
    {
      id: "office_stone_sidewalk",
      scene: "quiet stone sidewalk beside a neutral facade and a single blurred tree",
    },
    {
      id: "office_granite_wall",
      scene: "smooth matte concrete-and-granite wall with clean vertical lines",
    },
  ],
  evening_drinks: [
    {
      id: "evening_brick_lantern",
      scene: "dark-brick doorway with a faint warm glass lantern behind at dusk",
    },
    {
      id: "evening_paneled_cobble",
      scene: "quiet cobblestone edge beside a dark paneled facade and distant soft window glow",
    },
    {
      id: "evening_stone_entrance",
      scene: "matte stone entrance wall with muted warm sidelight at twilight",
    },
    {
      id: "evening_railed_steps",
      scene: "iron-railed townhouse steps with soft warm interior window glow at dusk",
    },
  ],
  casual_weekend: [
    {
      id: "casual_cafe_window",
      scene: "clean muted-plaster cafe facade with plain glass window and quiet pavement",
    },
    {
      id: "casual_park_railing",
      scene: "pale brick wall along a simple park railing",
    },
    {
      id: "casual_painted_door",
      scene: "painted residential doorway with a plain stone step",
    },
    {
      id: "casual_stone_walkway",
      scene: "quiet light-stone walkway with a low trimmed hedge and blurred facade",
    },
  ],
};

export const TRIPTYCH_PANEL_POSES = [
  "natural relaxed stance",
  "relaxed pose with one hand in pocket",
  "casual mid-stride walking toward camera",
] as const;

export const GARMENT_FIDELITY_CLAUSE =
  "Reproduce each referenced garment's exact real color, shade, fabric weave or pattern, lapel or collar shape, pocket style, buttons, and hem length directly from the reference photos under neutral, color-accurate light on the clothing rather than substituting generic details.";

const COMPACT_GARMENT_FIDELITY_CLAUSE =
  "Reproduce exact garment colors, weaves, patterns, collars, pockets, and buttons directly from the reference photos.";

export const FRAMING_AND_BACKGROUND_CLAUSE =
  "uncluttered softly blurred background, no pedestrians, no vehicles, no signage, sharp head-to-shoe framing with full footwear visible, zero text overlays, zero watermarks";

const COMPACT_FRAMING_AND_BACKGROUND_CLAUSE =
  "uncluttered background, no pedestrians or signage, sharp head-to-shoe framing with full footwear visible, zero text overlays, zero watermarks";

const CONTROL_AND_BIDI_RE =
  /[\r\n\t\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

export function normalizePromptFragment(raw: unknown, maxChars?: number): string {
  const cleaned = String(raw ?? "")
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned || !maxChars || maxChars <= 0 || cleaned.length <= maxChars) {
    return cleaned;
  }
  const sliced = cleaned.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(" ");
  const boundary =
    lastSpace >= Math.floor(maxChars * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return boundary.replace(/[,;:\-\s]+$/g, "").trim() || sliced.trim();
}

export function stableHashUint32(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function getOrderedSlotEntries(
  slots: OutfitSlots
): Array<{ key: string; label: string; garment: Garment }> {
  const isOnePiece = slots.baseTop.category === "dress_jumpsuit";
  const entries: Array<{ key: string; label: string; garment: Garment | null | undefined }> = [
    { key: "outerwear", label: "Outerwear", garment: slots.outerwear },
    { key: "blazer", label: "Blazer", garment: slots.blazer },
    { key: "midLayer", label: "Mid-layer", garment: slots.midLayer },
    {
      key: "baseTop",
      label: isOnePiece ? "One-piece" : "Base top",
      garment: slots.baseTop,
    },
    {
      key: "trousers",
      label: slots.trousers?.category === "skirt" ? "Skirt" : "Trousers",
      garment: slots.trousers,
    },
    { key: "footwear", label: "Footwear", garment: slots.footwear },
  ];
  return entries.filter(
    (entry): entry is { key: string; label: string; garment: Garment } => Boolean(entry.garment)
  );
}

function isWarmWeatherOutfit(pieces: Garment[]): boolean {
  if (pieces.length === 0) return false;
  const hasStructuredOuter = pieces.some(
    (g) => g.category === "outerwear" || g.category === "blazer_suit"
  );
  if (hasStructuredOuter) return false;
  const hasShortOrSleevelessTop = pieces.some(
    (g) =>
      (g.category === "shirt" || g.category === "polo_tee" || g.category === "dress_jumpsuit") &&
      (g.sleeveType === "short" || g.sleeveType === "sleeveless")
  );
  if (hasShortOrSleevelessTop) return true;
  const nonFootwear = pieces.filter((g) => g.category !== "footwear");
  return nonFootwear.length > 0 && nonFootwear.every((g) => g.warmth <= 2);
}

function isDampPavementCompatible(pieces: Garment[]): boolean {
  if (pieces.length === 0) return false;
  if (pieces.some((g) => g.suede)) return false;
  if (isWarmWeatherOutfit(pieces)) return false;
  return pieces.some(
    (g) => g.rainSafe && (g.category === "outerwear" || g.category === "footwear")
  );
}

export function resolveLighting(opts: {
  dayMode: DayMode;
  slotSets: Garment[][];
  lightingTheme?: "daylight_tailoring" | "evening_city";
  cachedToday?: DailyForecastSummary | null;
}): string {
  const lane = resolveStyleLane(opts.dayMode);
  const isEvening =
    opts.lightingTheme === "evening_city" ||
    (!opts.lightingTheme && lane === "evening_drinks");

  if (isEvening) {
    return "balanced dusk ambient light with soft warm background window glow and neutral, true-to-life illumination on the clothing";
  }

  const allPieces = opts.slotSets.flat();
  let base = "soft, neutral natural daylight";
  if (allPieces.some((g) => g.category === "outerwear" || g.warmth >= 4)) {
    base = "crisp, neutral overcast daylight";
  } else if (opts.slotSets.length > 0 && opts.slotSets.every((s) => isWarmWeatherOutfit(s))) {
    base = "bright, soft neutral daylight";
  }

  if (
    opts.cachedToday?.commuteRainRisk &&
    opts.slotSets.length > 0 &&
    opts.slotSets.every((s) => isDampPavementCompatible(s))
  ) {
    return `${base} with lightly damp stone pavement`;
  }

  return base;
}

export function selectBackdrop(opts: {
  dayMode: DayMode;
  slots: OutfitSlots;
  profile: UserProfileConfig;
  seed: string;
  excludeIds?: Iterable<string>;
  hardExcludeIds?: Iterable<string>;
  cachedToday?: DailyForecastSummary | null;
  lightingOverride?: string;
}): ResolvedBackdrop {
  const lane = resolveStyleLane(opts.dayMode);
  const pool = BACKDROP_POOLS[lane] || BACKDROP_POOLS.office_smart;
  const softExclude = new Set(opts.excludeIds || []);
  const hardExclude = new Set(opts.hardExcludeIds || []);
  const bothAvailable = pool.filter(
    (item) => !hardExclude.has(item.id) && !softExclude.has(item.id)
  );
  const hardAvailable =
    bothAvailable.length > 0
      ? bothAvailable
      : pool.filter((item) => !hardExclude.has(item.id));
  const candidates = hardAvailable.length > 0 ? hardAvailable : pool;
  const idx = stableHashUint32(opts.seed || lane) % candidates.length;
  const chosen = candidates[idx];

  const anchor = normalizePromptFragment(opts.profile.backdropSetting, 160);
  const settingPhrase = anchor ? `${anchor}, ${chosen.scene}` : chosen.scene;
  const pieces = getOrderedSlotEntries(opts.slots).map((e) => e.garment);
  const lightingPhrase =
    opts.lightingOverride ??
    resolveLighting({
      dayMode: opts.dayMode,
      slotSets: [pieces],
      cachedToday: opts.cachedToday,
    });

  return {
    id: chosen.id,
    settingPhrase,
    lightingPhrase,
  };
}

export function formatStylePackPhrase(stylePack: StylePackId): string {
  return stylePack === "unisex" ? "tailored fashion" : stylePack;
}

export function buildSubjectClause(
  profile: UserProfileConfig,
  opts?: { hasProfileRef?: boolean; profileRefLabel?: string }
): string {
  const stylePackPhrase = formatStylePackPhrase(profile.stylePack);
  if (opts?.hasProfileRef === false) {
    const build =
      normalizePromptFragment(profile.buildSummary, 120) || "balanced tailored proportions";
    return `an editorial ${stylePackPhrase} fashion model (${build})`;
  }
  const subject = normalizePromptFragment(profile.subjectDescription, 120) || "the reference person";
  const appearance =
    normalizePromptFragment(profile.appearanceNotes, 220) ||
    normalizePromptFragment(profile.buildSummary, 120) ||
    "natural likeness and proportions";
  const refSuffix = opts?.profileRefLabel ? `, matching ${opts.profileRefLabel}` : "";
  return `${subject} (${appearance}${refSuffix})`;
}

export function formatGarmentLine(
  label: string,
  garment: Garment,
  opts?: {
    includeNotes?: boolean;
    maxNoteChars?: number;
    refTag?: string;
  }
): string {
  const name = normalizePromptFragment(garment.name, 140) || garment.id;
  const color = normalizePromptFragment(garment.primaryColor, 80);
  const tag = opts?.refTag ? ` [${opts.refTag}]` : "";
  const base = color ? `${label}${tag}: ${name} (${color})` : `${label}${tag}: ${name}`;
  if (opts?.includeNotes === false) {
    return base;
  }
  const maxNoteChars = opts?.maxNoteChars ?? MAX_GARMENT_NOTE_CHARS;
  const note = maxNoteChars > 0 ? normalizePromptFragment(garment.notes, maxNoteChars) : "";
  return note ? `${base} - ${note}` : base;
}

const NOTE_DROP_PRIORITY = [
  "footwear",
  "trousers",
  "baseTop",
  "midLayer",
  "blazer",
  "outerwear",
] as const;

export function buildSingleLookbookPrompt(opts: {
  slots: OutfitSlots;
  profile: UserProfileConfig;
  dayMode?: DayMode;
  signatureHash: string;
  rotationSalt?: string;
  aspectRatio?: string;
  excludeBackdropIds?: Iterable<string>;
  cachedToday?: DailyForecastSummary | null;
  includeNotes?: boolean;
  maxLength?: number;
}): { prompt: string; backdrop: ResolvedBackdrop } {
  const dayMode = opts.dayMode ?? "office_smart";
  const aspectRatio = normalizePromptFragment(opts.aspectRatio || "9:16", 16) || "9:16";
  const seed = opts.rotationSalt ? `${opts.signatureHash}:${opts.rotationSalt}` : opts.signatureHash;
  const backdrop = selectBackdrop({
    dayMode,
    slots: opts.slots,
    profile: opts.profile,
    seed,
    excludeIds: opts.excludeBackdropIds,
    cachedToday: opts.cachedToday,
  });

  const stylePackPhrase = formatStylePackPhrase(opts.profile.stylePack);
  const subjectClause = buildSubjectClause(opts.profile, { hasProfileRef: true });
  const entries = getOrderedSlotEntries(opts.slots);
  const includeNotes = opts.includeNotes !== false;

  const assemblePrompt = (
    noteLimits: Map<string, number>,
    compact = false
  ): string => {
    const desc = entries
      .map((entry) => {
        const limit = noteLimits.get(entry.key) ?? 0;
        return formatGarmentLine(entry.label, entry.garment, {
          includeNotes: limit > 0,
          maxNoteChars: limit,
        });
      })
      .join("; ");

    if (compact) {
      return (
        `Photorealistic ${aspectRatio} vertical full-body ${stylePackPhrase} portrait ` +
        `of ${subjectClause}, against a ${backdrop.settingPhrase}, in ${backdrop.lightingPhrase}. ` +
        `Wearing this exact outfit from the reference photos: ${desc}. ` +
        `${COMPACT_GARMENT_FIDELITY_CLAUSE} ${COMPACT_FRAMING_AND_BACKGROUND_CLAUSE}.`
      );
    }

    return (
      `Generate a photorealistic ${aspectRatio} vertical full-body ${stylePackPhrase} lookbook portrait ` +
      `of ${subjectClause}, standing in a natural relaxed stance against a ${backdrop.settingPhrase}, in ${backdrop.lightingPhrase}. ` +
      `Wearing this exact outfit from the reference photos: ${desc}. ` +
      `${GARMENT_FIDELITY_CLAUSE} ${FRAMING_AND_BACKGROUND_CLAUSE}.`
    );
  };

  const fullNotes = new Map<string, number>();
  for (const e of entries) {
    fullNotes.set(e.key, includeNotes ? MAX_GARMENT_NOTE_CHARS : 0);
  }
  let prompt = assemblePrompt(fullNotes, false);

  const maxLength = opts.maxLength;
  if (!maxLength || maxLength <= 0 || prompt.length <= maxLength) {
    return { prompt, backdrop };
  }

  // Pass 2: shrink notes across slots
  if (includeNotes) {
    const shrunkNotes = new Map<string, number>();
    for (const e of entries) shrunkNotes.set(e.key, 80);
    prompt = assemblePrompt(shrunkNotes, false);
    if (prompt.length <= maxLength) {
      return { prompt, backdrop };
    }

    // Pass 3: drop lowest-priority slot notes one by one (Footwear -> Outerwear)
    const progressiveNotes = new Map<string, number>(shrunkNotes);
    for (const key of NOTE_DROP_PRIORITY) {
      if (!progressiveNotes.has(key)) continue;
      progressiveNotes.set(key, 0);
      prompt = assemblePrompt(progressiveNotes, false);
      if (prompt.length <= maxLength) {
        return { prompt, backdrop };
      }
    }
  }

  // Pass 4: compact non-garment clauses so all garment names and trailing framing rules survive
  const zeroNotes = new Map<string, number>();
  for (const e of entries) zeroNotes.set(e.key, 0);
  const compactPrompt = assemblePrompt(zeroNotes, true);
  if (compactPrompt.length <= maxLength || compactPrompt.length < prompt.length) {
    prompt = compactPrompt;
  }

  return { prompt, backdrop };
}

export interface TriptychPromptPanelInput {
  position: "left" | "center" | "right";
  dayMode: DayMode;
  signatureHash: string;
  slots: OutfitSlots;
  boardRefLabel?: string;
  garmentRefLabels?: Map<string, string>;
}

export function buildTriptychLookbookPrompt(opts: {
  panels: [TriptychPromptPanelInput, TriptychPromptPanelInput, TriptychPromptPanelInput];
  profile: UserProfileConfig;
  lightingTheme: "daylight_tailoring" | "evening_city";
  hasProfileRef: boolean;
  excludeBackdropIds?: Iterable<string>;
  cachedToday?: DailyForecastSummary | null;
  includeNotes?: boolean;
}): {
  prompt: string;
  backdrops: [ResolvedBackdrop, ResolvedBackdrop, ResolvedBackdrop];
  lightingPhrase: string;
} {
  const stylePackPhrase = formatStylePackPhrase(opts.profile.stylePack);
  const subjectClause = buildSubjectClause(opts.profile, {
    hasProfileRef: opts.hasProfileRef,
    profileRefLabel: opts.hasProfileRef ? "Image 1" : undefined,
  });

  const slotSets = opts.panels.map((p) =>
    getOrderedSlotEntries(p.slots).map((entry) => entry.garment)
  );
  const lightingPhrase = resolveLighting({
    dayMode: opts.panels[0].dayMode,
    slotSets,
    lightingTheme: opts.lightingTheme,
    cachedToday: opts.cachedToday,
  });

  const seenBackdrops = new Set<string>(opts.excludeBackdropIds || []);
  const panelSeenBackdrops = new Set<string>();
  const backdrops: ResolvedBackdrop[] = [];
  const includeNotes = opts.includeNotes !== false;

  const panelLines = opts.panels.map((panel, idx) => {
    const backdrop = selectBackdrop({
      dayMode: panel.dayMode,
      slots: panel.slots,
      profile: opts.profile,
      seed: panel.signatureHash,
      excludeIds: seenBackdrops,
      hardExcludeIds: panelSeenBackdrops,
      cachedToday: opts.cachedToday,
      lightingOverride: lightingPhrase,
    });
    seenBackdrops.add(backdrop.id);
    panelSeenBackdrops.add(backdrop.id);
    backdrops.push(backdrop);

    const posLabel =
      panel.position === "left"
        ? "LEFT PANEL"
        : panel.position === "center"
          ? "CENTER PANEL"
          : "RIGHT PANEL";
    const pose = TRIPTYCH_PANEL_POSES[idx] || TRIPTYCH_PANEL_POSES[0];
    const desc = getOrderedSlotEntries(panel.slots)
      .map((entry) =>
        formatGarmentLine(entry.label, entry.garment, {
          includeNotes,
          maxNoteChars: MAX_GARMENT_NOTE_CHARS,
          refTag: panel.boardRefLabel ? undefined : panel.garmentRefLabels?.get(entry.garment.id),
        })
      )
      .join("; ");

    if (panel.boardRefLabel) {
      return `- ${posLabel} (PANEL ${idx + 1}): pose: ${pose}; background: ${backdrop.settingPhrase}; wearing ONLY the garments shown in ${panel.boardRefLabel} - ${desc}.`;
    }
    return `- ${posLabel} (PANEL ${idx + 1}): pose: ${pose}; background: ${backdrop.settingPhrase}; wearing ONLY these referenced garments - ${desc}.`;
  });

  const prompt = [
    `Generate a photorealistic 16:9 horizontal three-panel full-body ${stylePackPhrase} lookbook triptych in ${lightingPhrase}.`,
    `CRITICAL GARMENT FIDELITY AND LAYOUT: ${GARMENT_FIDELITY_CLAUSE} Divide the 16:9 frame into THREE equal-width side-by-side vertical 9:16 portrait panels separated by two crisp solid pure-white (#FFFFFF, 12px wide) vertical divider bars at exact 1/3 and 2/3 width.`,
    `In all three panels, show ${subjectClause} (${FRAMING_AND_BACKGROUND_CLAUSE}, never crop forehead or shoes), using a distinct simple background and distinct natural pose in each panel:`,
    ...panelLines,
  ].join("\n");

  return {
    prompt,
    backdrops: backdrops as [ResolvedBackdrop, ResolvedBackdrop, ResolvedBackdrop],
    lightingPhrase,
  };
}

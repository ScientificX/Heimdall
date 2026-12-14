import { getShortCityName, oklchDeltaE } from "./garment-rules";
import type {
  BridgePresetKey,
  ColorFamily,
  DayMode,
  FitSilhouette,
  Garment,
  GarmentCategory,
  OrphanDiagnosisItem,
  OrphanRescueSuggestion,
  OutfitSlots,
  OutfitStyleFeatures,
  PatternType,
  StylePackId,
} from "./types";

export interface BridgeArchetypeSpec {
  presetKey: BridgePresetKey;
  fallbackName: string;
  costEur: number;
  category: GarmentCategory;
  subcategory: string;
  colorFamily: ColorFamily;
  primaryColor: string;
  L: number;
  pattern: PatternType;
  fabric: string;
  fitSilhouette: FitSilhouette;
  careTrack: string;
  formality: number;
  warmth: number;
  placeholderImg: string;
}

export interface TonalColumnEvaluation {
  veto: boolean;
  bonus: number;
  why?: string;
}

export interface SilhouetteScoreEvaluation {
  score: number;
  whys: string[];
  cautions: string[];
}

export interface StylePackStrategy {
  id: StylePackId;
  passesSharpTailoringGate: (
    slots: OutfitSlots,
    styleFeatures: OutfitStyleFeatures,
    lockedIds: Set<string>
  ) => boolean;
  passesWarmWeatherOnePieceGate: (
    slots: OutfitSlots,
    effectiveTempC: number,
    lockedIds: Set<string>
  ) => boolean;
  passesDelicateHemRainGate: (
    slots: OutfitSlots,
    activeRainRisk: boolean,
    lockedIds: Set<string>
  ) => boolean;
  passesSleeveLayeringGate: (slots: OutfitSlots) => boolean;
  evaluateTonalColumnRule: (slots: OutfitSlots) => TonalColumnEvaluation;
  computeOutfitWarmthPoints: (slots: OutfitSlots, targetTempC: number) => number;
  scoreSilhouetteAndProportions: (
    slots: OutfitSlots,
    mode: DayMode
  ) => SilhouetteScoreEvaluation;
  getBridgeArchetypes: () => BridgeArchetypeSpec[];
  diagnoseOrphanGarment: (ctx: {
    garment: Garment;
    u85: number;
    u90: number;
    smart85: number;
    rescue: OrphanRescueSuggestion | null;
    city: string;
  }) => {
    reasonBadge: string;
    severity: OrphanDiagnosisItem["severity"];
    explanation: string;
  } | null;
}

const LUXURY_COLUMN_FAMILIES = new Set<ColorFamily>([
  "white",
  "cream_stone",
  "tan_camel",
  "brown",
  "burgundy_plum",
  "navy",
  "charcoal",
  "black",
  "olive",
  "grey",
]);

const CLOSED_BOOT_SUBCATEGORIES = new Set([
  "chelsea_boots",
  "ankle_boots",
  "knee_boots",
  "lug_boots",
  "combat_boots",
  "riding_boots",
]);

const MIDI_HEMLINE_SUBCATEGORIES = new Set([
  "midi_dress",
  "wrap_dress",
  "knit_dress",
  "slip_dress",
  "sheath_dress",
  "shirt_dress",
  "midi_skirt",
  "pleated_skirt",
  "pencil_skirt",
  "satin_skirt",
]);

const MINI_KNEE_SUBCATEGORIES = new Set([
  "mini_dress",
  "mini_skirt",
  "a_line_skirt",
]);

const ELEVATED_WOMENS_FOOTWEAR = new Set([
  "heels_pumps",
  "slingbacks",
  "ankle_boots",
  "knee_boots",
  "chelsea_boots",
  "loafers",
  "loafers_mules",
]);

export function isOnePieceGarment(g?: Garment | null): boolean {
  return Boolean(g && g.category === "dress_jumpsuit");
}

export function isBottomGarment(g?: Garment | null): boolean {
  return Boolean(g && (g.category === "trousers" || g.category === "skirt"));
}

export function isBlazerGarment(g?: Garment | null): boolean {
  return Boolean(g && g.category === "blazer_suit" && g.subcategory !== "waistcoat");
}

export function formatOutfitEditorialTitle(slots: OutfitSlots): string {
  const hero = slots.outerwear || slots.blazer || slots.midLayer;
  if (hero) {
    return `${hero.name} & ${slots.baseTop.name}`;
  }
  if (slots.trousers) {
    return `${slots.baseTop.name} & ${slots.trousers.name}`;
  }
  return `${slots.baseTop.name} & ${slots.footwear.name}`;
}

export function formatOutfitPlusTitle(slots: OutfitSlots): string {
  const hero = slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name;
  if (slots.trousers) {
    return [hero, slots.baseTop.name, slots.trousers.name].filter(Boolean).join(" + ");
  }
  return [hero, slots.baseTop.name, slots.footwear.name].filter(Boolean).join(" + ");
}

function commonFallbackOrphanDiagnostics(ctx: {
  garment: Garment;
  u85: number;
  u90: number;
  smart85: number;
  rescue: OrphanRescueSuggestion | null;
  city: string;
  bottomNoun: string;
}): {
  reasonBadge: string;
  severity: OrphanDiagnosisItem["severity"];
  explanation: string;
} | null {
  const { garment: g, u85, u90, smart85, rescue, city, bottomNoun } = ctx;
  if (g.careLevel === "needs_iron" && u90 <= 2 && g.officeFriendly) {
    return {
      reasonBadge: "Ironing Friction Gate",
      severity: "fit_friction",
      explanation: `Requires pressing after wash so it is automatically skipped on Zero-Iron Rush mornings${rescue && rescue.extra90Outfits >= 2 ? `; pairs into +${rescue.extra90Outfits} new 90+ looks with ${rescue.label}` : ""}.`,
    };
  }
  if (g.subcategory === "joggers_shorts") {
    return {
      reasonBadge: "Warm-Weather >=17°C Gate",
      severity: "seasonal_casual",
      explanation: `Gated out of cool ${getShortCityName(city)} commute days (<17°C) unless explicitly pinned via Style Today for summer or travel.`,
    };
  }
  if (g.category === "dress_jumpsuit" && g.warmth <= 2 && g.sleeveType === "sleeveless") {
    return {
      reasonBadge: "Warm-Weather >=17°C Gate",
      severity: "seasonal_casual",
      explanation: `Gated out of cool ${getShortCityName(city)} commute days (<17°C) unless layered under knitwear/tailoring or pinned for warm weather.`,
    };
  }
  if (!g.officeFriendly && smart85 === 0 && u90 <= 1) {
    const patterned = !["solid", "textured_weave"].includes(g.pattern);
    return {
      reasonBadge: patterned ? "Weekend Graphic / Pattern" : "Casual Weekend Only",
      severity: "seasonal_casual",
      explanation: patterned
        ? `Statement ${g.pattern.replace("_", " ")} piece excluded from weekday office/tailoring modes and requires solid neutral anchors.`
        : `Relaxed casual formality (F=${g.formality}/5) keeps it out of weekday office & evening tailoring rotation.`,
    };
  }
  if (u85 <= 2 && g.totalWears === 0) {
    return {
      reasonBadge: "Low Rotation Versatility",
      severity: "gap_bottleneck",
      explanation: `Matches only ${u85} high-scoring (85+) combinations across your current ${bottomNoun} and outerwear palette.`,
    };
  }
  return null;
}

/**
 * Exact v1.5 Menswear Strategy — preserves 100% 0-diff parity on Magio's 133 garments & 1,125 ranked looks.
 */
const MENSWEAR_STRATEGY: StylePackStrategy = {
  id: "menswear",
  passesSharpTailoringGate(slots, _styleFeatures, lockedIds) {
    if (lockedIds.size > 0) return true;
    const { baseTop, blazer, trousers } = slots;
    if (!blazer || !trousers) return false;
    if (
      trousers.subcategory === "jeans" ||
      baseTop.subcategory === "t_shirt" ||
      baseTop.subcategory === "graphic_tee"
    ) {
      return false;
    }
    return true;
  },
  passesWarmWeatherOnePieceGate() {
    return true;
  },
  passesDelicateHemRainGate() {
    return true;
  },
  passesSleeveLayeringGate(slots) {
    const { baseTop, midLayer, blazer } = slots;
    if (baseTop.category === "shirt" && baseTop.sleeveType === "short" && (blazer || midLayer)) {
      return false;
    }
    return true;
  },
  evaluateTonalColumnRule(slots) {
    const { baseTop, midLayer, blazer, outerwear, trousers } = slots;
    if (!trousers) return { veto: false, bonus: 0 };
    const visibleTop = midLayer || baseTop;
    if (
      visibleTop.subcategory !== "waistcoat" &&
      visibleTop.colorFamily === trousers.colorFamily &&
      ["charcoal", "navy", "brown", "olive", "green", "tan_camel", "burgundy_plum"].includes(
        visibleTop.colorFamily
      )
    ) {
      const dE = oklchDeltaE(visibleTop, trousers);
      if (dE < 0.12 && !blazer && !outerwear) {
        return { veto: true, bonus: 0 };
      }
    }
    return { veto: false, bonus: 0 };
  },
  computeOutfitWarmthPoints(slots) {
    const { baseTop, midLayer, blazer, outerwear, trousers } = slots;
    let pts = trousers ? baseTop.warmth * 1.0 + trousers.warmth * 0.7 : baseTop.warmth * 1.65;
    if (midLayer) pts += midLayer.warmth * 1.15;
    if (blazer) pts += blazer.warmth * 1.1;
    if (outerwear) pts += outerwear.warmth * 1.35;
    return pts;
  },
  scoreSilhouetteAndProportions(slots, mode) {
    const { baseTop, midLayer, trousers, footwear } = slots;
    let mechScore = 7;
    const whys: string[] = [];
    const cautions: string[] = [];

    if (footwear.subcategory === "chelsea_boots" && trousers) {
      if (trousers.fitSilhouette === "boot_friendly_straight_wide") {
        mechScore += 3;
        whys.push("Straight/wide leg opening glides cleanly over Chelsea boot shafts without snagging.");
      } else if (trousers.fitSilhouette === "regular_tailored") {
        mechScore += 1.5;
      } else if (trousers.fitSilhouette === "slim_tapered") {
        mechScore -= 3.5;
        cautions.push("Slim-tapered ankle hem may catch slightly on Chelsea boot pull-tabs.");
      }
    }
    if (midLayer && baseTop.category === "shirt") {
      if (baseTop.collarType === "point" || baseTop.collarType === "button_down") {
        mechScore = Math.min(10, mechScore + 1.5);
        whys.push(
          `${baseTop.collarType === "point" ? "Point" : "Button-down"} collar stays neatly tucked inside your ${midLayer.subcategory.replace("_", " ")}.`
        );
      }
    }
    if (mode === "evening_drinks" && footwear.subcategory === "chelsea_boots") {
      mechScore = Math.min(10, mechScore + 1.2);
    }
    return {
      score: Math.max(1, Math.min(10, Math.round(mechScore * 10) / 10)),
      whys,
      cautions,
    };
  },
  getBridgeArchetypes() {
    return [
      {
        presetKey: "mid_grey_flannel",
        fallbackName: "Mid-Grey S120s Straight Wool Flannels (€169)",
        costEur: 169,
        category: "trousers",
        subcategory: "wool_flannel",
        colorFamily: "grey",
        primaryColor: "mid grey flannel",
        L: 0.54,
        pattern: "solid",
        fabric: "wool_flannel",
        fitSilhouette: "boot_friendly_straight_wide",
        careTrack: "wool_trousers",
        formality: 4,
        warmth: 4,
        placeholderImg: "/placeholders/mid_grey_flannel.webp",
      },
      {
        presetKey: "stone_chino",
        fallbackName: "Light Stone Straight Tailored Chinos (€120)",
        costEur: 120,
        category: "trousers",
        subcategory: "chinos",
        colorFamily: "cream_stone",
        primaryColor: "warm stone taupe",
        L: 0.72,
        pattern: "solid",
        fabric: "wool_flannel",
        fitSilhouette: "boot_friendly_straight_wide",
        careTrack: "wool_trousers",
        formality: 4,
        warmth: 2,
        placeholderImg: "/placeholders/stone_chino.webp",
      },
      {
        presetKey: "brown_cavalry_twill",
        fallbackName: "Dark Brown Wool Cavalry Twill Trousers (€225)",
        costEur: 225,
        category: "trousers",
        subcategory: "wool_flannel",
        colorFamily: "brown",
        primaryColor: "dark brown cavalry twill",
        L: 0.28,
        pattern: "textured_weave",
        fabric: "wool_flannel",
        fitSilhouette: "boot_friendly_straight_wide",
        careTrack: "wool_trousers",
        formality: 4,
        warmth: 4,
        placeholderImg: "/placeholders/brown_cavalry_twill.webp",
      },
    ];
  },
  diagnoseOrphanGarment(ctx) {
    const { garment: g, u90, rescue } = ctx;
    if (
      g.officeFriendly &&
      g.category !== "trousers" &&
      u90 <= 2 &&
      rescue &&
      rescue.extra90Outfits >= 2
    ) {
      return {
        reasonBadge: "Trouser Palette Gap",
        severity: "gap_bottleneck",
        explanation: `Currently reaches 90+ in only ${u90} owned outfit${u90 === 1 ? "" : "s"} because your owned smart trousers skew dark navy/black/charcoal — adding ${rescue.label} unlocks +${rescue.extra90Outfits} new 90+ combinations.`,
      };
    }
    if (g.category === "trousers" && g.fitSilhouette === "slim_tapered" && u90 <= 2) {
      return {
        reasonBadge: "Slim Hem vs. Chelsea Boot",
        severity: "fit_friction",
        explanation:
          "Slim-tapered ankle opening incurs a -3.5 pt silhouette penalty over Chelsea boot shafts; scores best with low-profile leather sneakers.",
      };
    }
    if (g.category === "shirt" && g.sleeveType === "short" && u90 <= 2) {
      return {
        reasonBadge: "Short-Sleeve Layering Ceiling",
        severity: "fit_friction",
        explanation: `Blocked under blazers, quarter-zips, and crewnecks by tailoring sleeve rules — reserved for solo warm-weather (>16°C) wear${rescue ? ` (+${rescue.extra90Outfits} combos with ${rescue.label})` : ""}.`,
      };
    }
    return commonFallbackOrphanDiagnostics({ ...ctx, bottomNoun: "trouser" });
  },
};

const WOMENSWEAR_STRATEGY: StylePackStrategy = {
  id: "womenswear",
  passesSharpTailoringGate(slots, styleFeatures, lockedIds) {
    if (lockedIds.size > 0) return true;
    const { baseTop, blazer, outerwear, trousers, footwear } = slots;
    if (baseTop.subcategory === "graphic_tee" || footwear.subcategory === "sneakers") {
      return false;
    }
    // 1. Standalone or coat-layered tailored dress / jumpsuit (formality >= 4)
    if (baseTop.category === "dress_jumpsuit") {
      return baseTop.formality >= 4 && footwear.formality >= 3;
    }
    if (!trousers) return false;
    if (trousers.subcategory === "jeans" || trousers.subcategory === "denim_skirt") {
      return false;
    }
    // 2. Structured blazer + tailored trousers or skirt (incl. skirt-suits & sleeveless silk shells)
    if (blazer && baseTop.subcategory !== "t_shirt") {
      return true;
    }
    // 3. Elevated silk/satin blouse + formal high-waist trousers/skirt (+ optional tailored coat)
    if (
      baseTop.formality >= 4 &&
      trousers.formality >= 4 &&
      footwear.formality >= 3 &&
      (styleFeatures.avgFormality >= 3.75 || Boolean(outerwear && outerwear.formality >= 4))
    ) {
      return true;
    }
    return false;
  },
  passesWarmWeatherOnePieceGate(slots, effectiveTempC, lockedIds) {
    const { baseTop, midLayer, blazer, outerwear } = slots;
    if (baseTop.category !== "dress_jumpsuit") return true;
    if (lockedIds.has(baseTop.id)) return true;
    const isUnlayeredSummerDress =
      baseTop.warmth <= 2 && !midLayer && !blazer && !outerwear;
    if (isUnlayeredSummerDress && effectiveTempC < 17) {
      return false;
    }
    return true;
  },
  passesDelicateHemRainGate(slots, activeRainRisk, lockedIds) {
    if (!activeRainRisk) return true;
    const { baseTop, outerwear, trousers } = slots;
    const lowerPiece = trousers || baseTop;
    if (lockedIds.has(lowerPiece.id)) return true;
    const isFloorGrazingSilk =
      (lowerPiece.subcategory === "maxi_dress" || lowerPiece.subcategory === "maxi_skirt") &&
      !lowerPiece.rainSafe &&
      /silk|satin|chiffon/i.test(lowerPiece.fabric);
    if (isFloorGrazingSilk && !outerwear?.rainSafe) {
      return false;
    }
    return true;
  },
  passesSleeveLayeringGate(slots) {
    const { baseTop, midLayer, blazer } = slots;
    // Bulky puff/statement sleeves clash under slim structured blazers
    if (blazer && /puff_sleeve|balloon_sleeve/i.test(baseTop.subcategory)) {
      return false;
    }
    // Short-sleeve casual collared shirts still blocked under knit pullovers unless sleeveless shell/blouse
    if (
      midLayer &&
      midLayer.subcategory !== "cardigan" &&
      midLayer.subcategory !== "knit_cardigan" &&
      baseTop.category === "shirt" &&
      baseTop.sleeveType === "short" &&
      !/blouse|shell|camisole/i.test(baseTop.subcategory)
    ) {
      return false;
    }
    return true;
  },
  evaluateTonalColumnRule(slots) {
    const { baseTop, midLayer, blazer, outerwear, trousers } = slots;
    const visibleTop = midLayer || baseTop;
    const anchorPartner = trousers || blazer || outerwear;
    if (!anchorPartner || anchorPartner.id === visibleTop.id) {
      return { veto: false, bonus: 0 };
    }
    if (
      visibleTop.colorFamily === anchorPartner.colorFamily &&
      LUXURY_COLUMN_FAMILIES.has(visibleTop.colorFamily)
    ) {
      const dE = oklchDeltaE(visibleTop, anchorPartner);
      if (dE < 0.14) {
        const textureContrast = visibleTop.fabric !== anchorPartner.fabric;
        return {
          veto: false,
          bonus: textureContrast ? 5.0 : 3.5,
          why: textureContrast
            ? `Editorial monochrome ${visibleTop.colorFamily.replace("_", "/")} column elevated by ${visibleTop.fabric.replace("_", " ")} vs. ${anchorPartner.fabric.replace("_", " ")} texture contrast.`
            : `Intentional monochrome ${visibleTop.colorFamily.replace("_", "/")} column elongates your silhouette cleanly.`,
        };
      }
    }
    return { veto: false, bonus: 0 };
  },
  computeOutfitWarmthPoints(slots, targetTempC) {
    const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
    let pts: number;
    if (!trousers && baseTop.category === "dress_jumpsuit") {
      pts = baseTop.warmth * 1.65;
      if (targetTempC <= 13 && CLOSED_BOOT_SUBCATEGORIES.has(footwear.subcategory)) {
        pts += 0.85;
      }
    } else {
      const bottomWarmth = trousers ? trousers.warmth : baseTop.warmth * 0.7;
      pts = baseTop.warmth * 1.0 + bottomWarmth * 0.7;
      if (
        trousers?.category === "skirt" &&
        targetTempC <= 13 &&
        CLOSED_BOOT_SUBCATEGORIES.has(footwear.subcategory)
      ) {
        pts += 0.65;
      }
    }
    if (midLayer) pts += midLayer.warmth * 1.15;
    if (blazer) pts += blazer.warmth * 1.1;
    if (outerwear) pts += outerwear.warmth * 1.35;
    return pts;
  },
  scoreSilhouetteAndProportions(slots, mode) {
    const { baseTop, midLayer, blazer, trousers, footwear } = slots;
    let mechScore = 7;
    const whys: string[] = [];
    const cautions: string[] = [];
    const lowerPiece = trousers || baseTop;

    if (MIDI_HEMLINE_SUBCATEGORIES.has(lowerPiece.subcategory)) {
      if (ELEVATED_WOMENS_FOOTWEAR.has(footwear.subcategory)) {
        mechScore += 2.5;
        whys.push("Midi hemline proportions align cleanly with sleek boot shaft or elongated toe line.");
      } else if (footwear.subcategory === "high_top_sneakers") {
        mechScore -= 2.5;
        cautions.push("Chunky ankle-height sneakers can foreshorten a mid-calf midi hemline.");
      }
    } else if (MINI_KNEE_SUBCATEGORIES.has(lowerPiece.subcategory)) {
      if (
        footwear.subcategory === "knee_boots" ||
        footwear.subcategory === "loafers" ||
        footwear.subcategory === "ballet_flats" ||
        footwear.subcategory === "chelsea_boots"
      ) {
        mechScore += 2.0;
        whys.push("Balanced leg-to-footwear proportion anchors the shorter hemline without feeling overdone.");
      }
    } else if (trousers?.category === "trousers") {
      if (
        trousers.fitSilhouette === "boot_friendly_straight_wide" &&
        ELEVATED_WOMENS_FOOTWEAR.has(footwear.subcategory)
      ) {
        mechScore += 2.5;
        whys.push("Fluid wide/straight tailored trouser drape breaks cleanly over sleek footwear.");
      } else if (
        trousers.fitSilhouette === "slim_tapered" &&
        footwear.subcategory === "chelsea_boots"
      ) {
        mechScore -= 2.0;
        cautions.push("Slim ankle hem works cleaner with ballet flats, loafers, or sleek ankle boots.");
      }
    }

    if (baseTop.sleeveType === "sleeveless" && (blazer || midLayer)) {
      mechScore = Math.min(10, mechScore + 1.5);
      whys.push("Zero-bulk sleeveless base layers smoothly underneath structured tailoring or knitwear.");
    }

    if (
      mode === "evening_drinks" &&
      (footwear.subcategory === "heels_pumps" ||
        footwear.subcategory === "slingbacks" ||
        footwear.subcategory === "ankle_boots" ||
        footwear.subcategory === "knee_boots" ||
        footwear.subcategory === "chelsea_boots")
    ) {
      mechScore = Math.min(10, mechScore + 1.0);
    }

    return {
      score: Math.max(1, Math.min(10, Math.round(mechScore * 10) / 10)),
      whys,
      cautions,
    };
  },
  getBridgeArchetypes() {
    return [
      {
        presetKey: "ecru_wide_wool_trousers",
        fallbackName: "Ecru High-Waist Wide-Leg Wool Trousers (€175)",
        costEur: 175,
        category: "trousers",
        subcategory: "tailored_trousers",
        colorFamily: "cream_stone",
        primaryColor: "warm ecru ivory",
        L: 0.84,
        pattern: "solid",
        fabric: "wool_crepe",
        fitSilhouette: "boot_friendly_straight_wide",
        careTrack: "wool_trousers",
        formality: 4,
        warmth: 3,
        placeholderImg: "/placeholders/stone_chino.webp",
      },
      {
        presetKey: "black_satin_midi_skirt",
        fallbackName: "Black Silk-Satin Bias Midi Skirt (€145)",
        costEur: 145,
        category: "skirt",
        subcategory: "midi_skirt",
        colorFamily: "black",
        primaryColor: "jet black satin",
        L: 0.16,
        pattern: "solid",
        fabric: "silk_satin",
        fitSilhouette: "regular_tailored",
        careTrack: "skirt",
        formality: 4,
        warmth: 2,
        placeholderImg: "/placeholders/mid_grey_flannel.webp",
      },
      {
        presetKey: "camel_structured_blazer",
        fallbackName: "Camel Single-Breasted Structured Wool Blazer (€240)",
        costEur: 240,
        category: "blazer_suit",
        subcategory: "blazer",
        colorFamily: "tan_camel",
        primaryColor: "warm camel wool",
        L: 0.58,
        pattern: "solid",
        fabric: "wool_flannel",
        fitSilhouette: "regular_tailored",
        careTrack: "blazer_suit",
        formality: 4,
        warmth: 4,
        placeholderImg: "/placeholders/brown_cavalry_twill.webp",
      },
    ];
  },
  diagnoseOrphanGarment(ctx) {
    const { garment: g, u90, rescue } = ctx;
    if (
      g.officeFriendly &&
      g.category !== "trousers" &&
      g.category !== "skirt" &&
      u90 <= 2 &&
      rescue &&
      rescue.extra90Outfits >= 2
    ) {
      return {
        reasonBadge:
          g.category === "dress_jumpsuit"
            ? "Tailored Layering Anchor Gap"
            : "Bottoms / Skirt Palette Gap",
        severity: "gap_bottleneck",
        explanation: `Currently reaches 90+ in only ${u90} owned outfit${u90 === 1 ? "" : "s"} — adding ${rescue.label} unlocks +${rescue.extra90Outfits} new 90+ combinations.`,
      };
    }
    if (
      (g.category === "skirt" || g.category === "dress_jumpsuit") &&
      MIDI_HEMLINE_SUBCATEGORIES.has(g.subcategory) &&
      u90 <= 1
    ) {
      return {
        reasonBadge: "Hemline vs. Footwear Pairing",
        severity: "fit_friction",
        explanation:
          "Midi silhouettes unlock their highest proportion scores when paired with sleek ankle/knee boots, slingbacks, or pointed pumps.",
      };
    }
    return commonFallbackOrphanDiagnostics({ ...ctx, bottomNoun: "trouser/skirt" });
  },
};

const UNISEX_STRATEGY: StylePackStrategy = {
  id: "unisex",
  passesSharpTailoringGate(slots, styleFeatures, lockedIds) {
    if (lockedIds.size > 0) return true;
    const { baseTop, blazer, outerwear, trousers, footwear } = slots;
    if (baseTop.subcategory === "graphic_tee") return false;
    if (baseTop.category === "dress_jumpsuit") {
      return baseTop.formality >= 4 && footwear.formality >= 3;
    }
    if (!trousers || trousers.subcategory === "jeans") return false;
    if (blazer) return true;
    if (outerwear && outerwear.formality >= 4 && styleFeatures.avgFormality >= 3.65) {
      return true;
    }
    return false;
  },
  passesWarmWeatherOnePieceGate: WOMENSWEAR_STRATEGY.passesWarmWeatherOnePieceGate,
  passesDelicateHemRainGate: WOMENSWEAR_STRATEGY.passesDelicateHemRainGate,
  passesSleeveLayeringGate(slots) {
    const { baseTop, blazer } = slots;
    if (blazer && /puff_sleeve|balloon_sleeve/i.test(baseTop.subcategory)) {
      return false;
    }
    return true;
  },
  evaluateTonalColumnRule(slots) {
    const { baseTop, midLayer, blazer, outerwear, trousers } = slots;
    const visibleTop = midLayer || baseTop;
    const anchorPartner = trousers || blazer || outerwear;
    if (!anchorPartner || anchorPartner.id === visibleTop.id) {
      return { veto: false, bonus: 0 };
    }
    if (
      visibleTop.colorFamily === anchorPartner.colorFamily &&
      LUXURY_COLUMN_FAMILIES.has(visibleTop.colorFamily)
    ) {
      const dE = oklchDeltaE(visibleTop, anchorPartner);
      if (dE < 0.14) {
        const textureContrast = visibleTop.fabric !== anchorPartner.fabric;
        return {
          veto: false,
          bonus: textureContrast ? 3.5 : 2.5,
          why: `Architectural tonal ${visibleTop.colorFamily.replace("_", "/")} pairing${textureContrast ? " with contrasting fabric weave depth" : ""}.`,
        };
      }
    }
    return { veto: false, bonus: 0 };
  },
  computeOutfitWarmthPoints: WOMENSWEAR_STRATEGY.computeOutfitWarmthPoints,
  scoreSilhouetteAndProportions(slots, mode) {
    const { baseTop, midLayer, outerwear, trousers, footwear } = slots;
    let mechScore = 7;
    const whys: string[] = [];
    const cautions: string[] = [];

    if (trousers) {
      if (
        (trousers.fitSilhouette === "boot_friendly_straight_wide" ||
          trousers.fitSilhouette === "relaxed_casual") &&
        (CLOSED_BOOT_SUBCATEGORIES.has(footwear.subcategory) ||
          footwear.subcategory === "derby_shoes" ||
          footwear.subcategory === "loafers" ||
          footwear.subcategory === "sneakers")
      ) {
        mechScore += 2.5;
        whys.push("Relaxed/wide architectural leg drape balances grounded footwear cleanly.");
      } else if (
        trousers.fitSilhouette === "slim_tapered" &&
        CLOSED_BOOT_SUBCATEGORIES.has(footwear.subcategory)
      ) {
        mechScore -= 3.0;
        cautions.push("Slim-tapered hem can bunch over boot shafts.");
      }
    }

    if ((midLayer || outerwear) && (baseTop.collarType === "point" || baseTop.collarType === "crewneck" || baseTop.sleeveType === "sleeveless")) {
      mechScore = Math.min(10, mechScore + 1.2);
    }
    if (mode === "evening_drinks" && CLOSED_BOOT_SUBCATEGORIES.has(footwear.subcategory)) {
      mechScore = Math.min(10, mechScore + 1.0);
    }

    return {
      score: Math.max(1, Math.min(10, Math.round(mechScore * 10) / 10)),
      whys,
      cautions,
    };
  },
  getBridgeArchetypes() {
    return [
      {
        presetKey: "charcoal_pleated_trousers",
        fallbackName: "Charcoal Wide-Leg Pleated Wool Trousers (€180)",
        costEur: 180,
        category: "trousers",
        subcategory: "wool_flannel",
        colorFamily: "charcoal",
        primaryColor: "deep charcoal wool",
        L: 0.30,
        pattern: "solid",
        fabric: "wool_flannel",
        fitSilhouette: "boot_friendly_straight_wide",
        careTrack: "wool_trousers",
        formality: 4,
        warmth: 4,
        placeholderImg: "/placeholders/mid_grey_flannel.webp",
      },
      {
        presetKey: "ecru_heavy_overshirt",
        fallbackName: "Ecru Heavyweight Cotton-Twill Overshirt (€135)",
        costEur: 135,
        category: "outerwear",
        subcategory: "overshirt",
        colorFamily: "cream_stone",
        primaryColor: "ecru cotton twill",
        L: 0.80,
        pattern: "solid",
        fabric: "cotton_twill",
        fitSilhouette: "regular_tailored",
        careTrack: "outerwear",
        formality: 3,
        warmth: 3,
        placeholderImg: "/placeholders/white_dress_shirt.webp",
      },
      {
        presetKey: "black_lug_chelsea_boots",
        fallbackName: "Black Calfskin Lug-Sole Chelsea Boots (€210)",
        costEur: 210,
        category: "footwear",
        subcategory: "chelsea_boots",
        colorFamily: "black",
        primaryColor: "black calfskin",
        L: 0.15,
        pattern: "solid",
        fabric: "calfskin_leather",
        fitSilhouette: "na",
        careTrack: "footwear",
        formality: 4,
        warmth: 3,
        placeholderImg: "/placeholders/brown_cavalry_twill.webp",
      },
    ];
  },
  diagnoseOrphanGarment(ctx) {
    const { garment: g, u90, rescue } = ctx;
    if (
      g.officeFriendly &&
      g.category !== "trousers" &&
      g.category !== "skirt" &&
      u90 <= 2 &&
      rescue &&
      rescue.extra90Outfits >= 2
    ) {
      return {
        reasonBadge: "Capsule Anchor Gap",
        severity: "gap_bottleneck",
        explanation: `Currently reaches 90+ in only ${u90} owned outfit${u90 === 1 ? "" : "s"} — adding ${rescue.label} unlocks +${rescue.extra90Outfits} new 90+ combinations.`,
      };
    }
    return commonFallbackOrphanDiagnostics({ ...ctx, bottomNoun: "bottoms" });
  },
};

export function getStylePackStrategy(stylePack?: StylePackId | null): StylePackStrategy {
  if (stylePack === "womenswear") return WOMENSWEAR_STRATEGY;
  if (stylePack === "unisex") return UNISEX_STRATEGY;
  return MENSWEAR_STRATEGY;
}

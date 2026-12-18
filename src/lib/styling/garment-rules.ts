import type { Garment } from "../../types";

const AUTO_TWIN_SUBCATEGORIES = new Set([
  "dress_shirt",
  "t_shirt",
  "pique_polo",
  "blouse",
  "silk_blouse",
  "camisole_shell",
]);
const AUTO_TWIN_COLOR_FAMILIES = new Set(["white", "black"]);
const twinMapCache = new WeakMap<Garment[], Map<string, string>>();

function oklabFromOklch(L: number, C: number, Hdeg: number) {
  const rad = (Hdeg * Math.PI) / 180;
  return { L, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}

/** Computes perceptual OKLab Euclidean color distance between two garments. */
export function oklchDeltaE(g1: Garment, g2: Garment): number {
  const c1 = oklabFromOklch(g1.oklch.L, g1.oklch.C, g1.oklch.H);
  const c2 = oklabFromOklch(g2.oklch.L, g2.oklch.C, g2.oklch.H);
  return Math.sqrt((c1.L - c2.L) ** 2 + (c1.a - c2.a) ** 2 + (c1.b - c2.b) ** 2);
}

/**
 * Builds a deterministic garmentId -> canonicalTwinId map using explicit DB `twinGroup`
 * tags first, then conservative OKLCH clustering (< 0.045) over interchangeable solid basics.
 */
export function buildTwinCanonicalMap(garments: Garment[]): Map<string, string> {
  const cached = twinMapCache.get(garments);
  if (cached) return cached;

  const map = new Map<string, string>();
  const autoBuckets = new Map<string, Garment[]>();

  for (const g of garments) {
    if (g.twinGroup) {
      map.set(g.id, g.twinGroup);
      continue;
    }
    if (
      AUTO_TWIN_SUBCATEGORIES.has(g.subcategory) &&
      AUTO_TWIN_COLOR_FAMILIES.has(g.colorFamily) &&
      g.pattern === "solid"
    ) {
      const bucketKey = `${g.category}|${g.subcategory}|${g.colorFamily}|${g.pattern}`;
      const list = autoBuckets.get(bucketKey) || [];
      list.push(g);
      autoBuckets.set(bucketKey, list);
    }
  }

  for (const bucket of autoBuckets.values()) {
    if (bucket.length < 2) continue;
    const sorted = bucket.slice().sort((a, b) => a.id.localeCompare(b.id));
    const visited = new Set<number>();

    for (let i = 0; i < sorted.length; i++) {
      if (visited.has(i)) continue;
      visited.add(i);
      const component: Garment[] = [sorted[i]];
      const queue = [i];

      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (let j = 0; j < sorted.length; j++) {
          if (visited.has(j)) continue;
          if (oklchDeltaE(sorted[cur], sorted[j]) < 0.045) {
            visited.add(j);
            component.push(sorted[j]);
            queue.push(j);
          }
        }
      }

      if (component.length >= 2) {
        const canonicalId = component[0].id;
        for (const item of component) {
          map.set(item.id, canonicalId);
        }
      }
    }
  }

  twinMapCache.set(garments, map);
  return map;
}

export function canonicalTwinId(id: string, twinMap?: Map<string, string>): string {
  return twinMap?.get(id) || id;
}

export function areVisualTwins(
  idA: string,
  idB: string,
  twinMap?: Map<string, string>
): boolean {
  if (idA === idB) return true;
  return canonicalTwinId(idA, twinMap) === canonicalTwinId(idB, twinMap);
}

export function computeTwinKeyFromIds(
  garmentIds: string[],
  twinMap?: Map<string, string>
): string {
  return garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
}

/** Blocks sporty relaxed-fit fleeces/windbreakers/graphic jackets in evening drinks mode. */
export function isEveningBlockedOuterwear(g?: Garment | null): boolean {
  if (!g || g.category !== "outerwear") return false;
  return (
    g.formality <= 2 &&
    (g.fitSilhouette === "relaxed_casual" ||
      g.fabric === "fleece" ||
      g.pattern === "patchwork" ||
      g.pattern === "graphic_print")
  );
}

/** Identifies tailored overcoats and clean structured work jackets suitable as evening anchors. */
export function isEveningAnchorOuterwear(g?: Garment | null): boolean {
  if (!g || g.category !== "outerwear") return false;
  if (g.subcategory === "overcoat") return true;
  return (
    g.subcategory === "casual_jacket" &&
    g.fitSilhouette === "regular_tailored" &&
    g.pattern === "solid" &&
    ["black", "charcoal", "navy", "brown"].includes(g.colorFamily) &&
    !["nylon_poly", "fleece"].includes(g.fabric)
  );
}

/** Identifies warm, rain-safe regular-tailored coats/jackets suitable for layering over knits in cold weather. */
export function isColdLayeringOuterwear(g: Garment): boolean {
  if (g.subcategory === "overcoat") return true;
  return (
    g.category === "outerwear" &&
    g.warmth >= 4 &&
    g.rainSafe &&
    g.fitSilhouette === "regular_tailored"
  );
}

/** Blocks slim-tapered cargo joggers over Chelsea boot shafts. */
export function isCuffedCargoVsBootsVeto(
  trousers: Garment | null | undefined,
  footwear: Garment
): boolean {
  if (!trousers) return false;
  return (
    trousers.subcategory === "cargo_trousers" &&
    trousers.fitSilhouette === "slim_tapered" &&
    footwear.subcategory === "chelsea_boots"
  );
}

/** Blocks vivid saturated pink tops under green/olive tailoring blazers. */
export function isGreenBlazerVividPinkVeto(
  blazer: Garment | null | undefined,
  baseTop: Garment
): boolean {
  return Boolean(
    blazer &&
      (blazer.colorFamily === "green" || blazer.colorFamily === "olive") &&
      baseTop.colorFamily === "pink" &&
      baseTop.oklch.C > 0.08
  );
}

/** Blocks mixing suited blazers with same-color trousers/skirts from outside the matched suit group. */
export function isMismatchedSuitTrousersVeto(
  blazer: Garment | null | undefined,
  trousers: Garment | null | undefined
): boolean {
  if (!trousers) return false;
  return Boolean(
    blazer &&
      blazer.suitGroup &&
      blazer.colorFamily === trousers.colorFamily &&
      trousers.suitGroup !== blazer.suitGroup
  );
}

const FOOTWEAR_COLOR_RANK: Record<string, number> = {
  black: 0,
  brown: 1,
  charcoal: 2,
};

/** Selects the highest-versatility rain-capable anchor footwear for carry-on packing. */
export function pickTripAnchorFootwear(pool: Garment[], anyRain: boolean): Garment | undefined {
  const candidates = pool.filter((g) => g.category === "footwear" && (!anyRain || g.rainSafe));
  candidates.sort((a, b) => {
    if (b.formality !== a.formality) return b.formality - a.formality;
    if (a.suede !== b.suede) return Number(a.suede) - Number(b.suede);
    const colA = FOOTWEAR_COLOR_RANK[a.colorFamily] ?? 3;
    const colB = FOOTWEAR_COLOR_RANK[b.colorFamily] ?? 3;
    if (colA !== colB) return colA - colB;
    const leaA = a.fabric === "leather" ? 0 : 1;
    const leaB = b.fabric === "leather" ? 0 : 1;
    if (leaA !== leaB) return leaA - leaB;
    return a.id.localeCompare(b.id);
  });
  return candidates[0];
}

const OVERCOAT_COLOR_RANK: Record<string, number> = {
  charcoal: 0,
  black: 1,
  navy: 2,
  brown: 3,
  tan_camel: 4,
};

/** Selects the primary rain-safe overcoat anchor for cool/wet trip capsules. */
export function pickTripAnchorOvercoat(pool: Garment[]): Garment | undefined {
  const candidates = pool.filter((g) => g.category === "outerwear" && g.rainSafe);
  candidates.sort((a, b) => {
    const ocA = a.subcategory === "overcoat" ? 0 : 1;
    const ocB = b.subcategory === "overcoat" ? 0 : 1;
    if (ocA !== ocB) return ocA - ocB;
    const solidA = a.pattern === "solid" || a.pattern === "textured_weave" ? 0 : 1;
    const solidB = b.pattern === "solid" || b.pattern === "textured_weave" ? 0 : 1;
    if (solidA !== solidB) return solidA - solidB;
    const colA = OVERCOAT_COLOR_RANK[a.colorFamily] ?? 5;
    const colB = OVERCOAT_COLOR_RANK[b.colorFamily] ?? 5;
    if (colA !== colB) return colA - colB;
    if (b.warmth !== a.warmth) return b.warmth - a.warmth;
    return a.id.localeCompare(b.id);
  });
  return candidates[0];
}

/** Extracts the short display city name from a configured location string (e.g. "Dublin, Ireland" -> "Dublin"). */
export function getShortCityName(city: string | undefined | null): string {
  return (city || "Local").split(",")[0].trim() || "Local";
}

import crypto from "node:crypto";
import { loadConfig } from "../core/config";
import { getAllArchivedCombinations, getBudgetForGarment, LookbookEntry } from "../db";
import {
  areVisualTwins,
  buildTwinCanonicalMap,
  canonicalTwinId,
  computeTwinKeyFromIds,
  getShortCityName,
  isColdLayeringOuterwear,
  isCuffedCargoVsBootsVeto,
  isEveningAnchorOuterwear,
  isEveningBlockedOuterwear,
  isGreenBlazerVividPinkVeto,
  isMismatchedSuitTrousersVeto,
  oklchDeltaE,
  pickTripAnchorFootwear,
  pickTripAnchorOvercoat,
} from "./garment-rules";
import {
  formatOutfitPlusTitle,
  getStylePackStrategy,
  isBlazerGarment,
  isBottomGarment,
  type StylePackStrategy,
  type TonalColumnEvaluation,
} from "./style-packs";
import {
  type ArchiveTasteSignals,
  buildArchiveTasteSignals,
  extractOutfitStyleFeatures,
} from "./taste-calibrator";
import { resolveStyleLane } from "../../shared/taste-lanes";
import { toMediaVersion } from "../../shared/media-url";
import type {
  AppConfig,
  ArchivedCombination,
  ArchivedFilter,
  ClosetAnalyticsReport,
  ColorFamily,
  CpwGarmentMetric,
  DailyForecastSummary,
  DayMode,
  FocusedOutfitResolution,
  Garment,
  InventoryStatus,
  LaundryState,
  LookbookRenderMeta,
  OrphanDiagnosisItem,
  OrphanRescueSuggestion,
  OutfitSlots,
  OutfitStyleFeatures,
  ScoredOutfit,
  StyleLaneId,
  TripCapsulePlan,
  TripDayRequest,
} from "../../types";

export { computeTwinKeyFromIds, oklchDeltaE };

export function compareSignatureHashAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function computeOutfitHash(slots: OutfitSlots): string {
  const key = [
    slots.baseTop.id,
    slots.midLayer?.id || "-",
    slots.blazer?.id || "-",
    slots.outerwear?.id || "-",
    slots.trousers?.id || "-",
    slots.footwear.id,
  ].join("|");
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 14);
}

export function buildSemanticKey(slots: OutfitSlots): string {
  const topKind =
    slots.baseTop.pattern === "fine_stripe" || slots.baseTop.pattern === "bold_stripe"
      ? slots.baseTop.pattern
      : slots.baseTop.subcategory === "pique_polo"
        ? "pique_polo"
        : slots.baseTop.category === "shirt"
          ? "dress_shirt"
          : slots.baseTop.subcategory;
  const parts = [`top:${slots.baseTop.colorFamily}:${topKind}`];
  if (slots.midLayer) {
    parts.push(`mid:${slots.midLayer.colorFamily}:${slots.midLayer.subcategory}`);
  }
  if (slots.blazer) {
    parts.push(`layer:${slots.blazer.id}`);
  }
  if (slots.outerwear && !slots.blazer) {
    parts.push(`outer:${slots.outerwear.id}`);
  } else if (!slots.midLayer && !slots.blazer && !slots.outerwear) {
    parts.push("solo");
  }
  if (slots.trousers) {
    const trPat = slots.trousers.pattern === "pinstripe_chalk" ? "pinstripe_chalk" : "solid";
    parts.push(`tr:${slots.trousers.colorFamily}:${trPat}`);
  } else {
    parts.push(`onepiece:${slots.baseTop.subcategory}`);
  }
  return parts.join("|");
}

export function isOutfitArchived(
  signatureHash: string,
  garmentIds: string[],
  archived?: ArchivedFilter,
  twinMap?: Map<string, string>
): boolean {
  if (!archived || (archived.hashes.size === 0 && archived.twinKeys.size === 0)) {
    return false;
  }
  if (archived.hashes.has(signatureHash)) return true;
  return archived.twinKeys.has(computeTwinKeyFromIds(garmentIds, twinMap));
}

interface IndexedLookbook {
  id: string;
  filePath: string;
  version: string | null;
  renderMeta: LookbookRenderMeta | null;
}

interface LookbookIndex {
  byHash: Map<string, IndexedLookbook>;
  byExactSetKey: Map<string, IndexedLookbook>;
  byTwinSetKey: Map<string, IndexedLookbook>;
}

const lookbookIndexCache = new WeakMap<
  LookbookEntry[],
  { twinMap?: Map<string, string>; index: LookbookIndex }
>();

function getLookbookIndex(
  lookbooks: LookbookEntry[],
  twinMap?: Map<string, string>
): LookbookIndex {
  const cached = lookbookIndexCache.get(lookbooks);
  if (cached && cached.twinMap === twinMap) {
    return cached.index;
  }
  const byHash = new Map<string, IndexedLookbook>();
  const byExactSetKey = new Map<string, IndexedLookbook>();
  const byTwinSetKey = new Map<string, IndexedLookbook>();

  for (const lb of lookbooks) {
    const indexed: IndexedLookbook = {
      id: lb.id,
      filePath: lb.filePath,
      version: toMediaVersion(lb.createdAt),
      renderMeta: lb.renderMeta || null,
    };
    if (lb.signatureHash && !byHash.has(lb.signatureHash)) {
      byHash.set(lb.signatureHash, indexed);
    }
    const exactKey = lb.garmentIds.slice().sort().join("+");
    if (!byExactSetKey.has(exactKey)) {
      byExactSetKey.set(exactKey, indexed);
    }
    const twinKey = lb.garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
    if (!byTwinSetKey.has(twinKey)) {
      byTwinSetKey.set(twinKey, indexed);
    }
  }

  const index = { byHash, byExactSetKey, byTwinSetKey };
  lookbookIndexCache.set(lookbooks, { twinMap, index });
  return index;
}

/**
 * Strict 1-to-1 Visual Fidelity O(1) Lookbook Matcher:
 * Every visible piece in the outfit MUST match the rendered lookbook's garments
 * (exact ID, or an interchangeable identical white shirt / hidden white undershirt twin).
 * NEVER attaches a lookbook with a different jacket, sweater, shirt color, or trousers!
 */
function findVerifiedLookbook(
  garmentIds: string[],
  signatureHash: string,
  lookbooks: LookbookEntry[],
  twinMap?: Map<string, string>
): { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null {
  const idx = getLookbookIndex(lookbooks, twinMap);
  const byHashMatch = idx.byHash.get(signatureHash);
  if (byHashMatch) {
    return { entry: byHashMatch, matchType: "exact" };
  }
  const exactKey = garmentIds.slice().sort().join("+");
  const exactMatch = idx.byExactSetKey.get(exactKey);
  if (exactMatch) {
    return { entry: exactMatch, matchType: "exact" };
  }
  const twinKey = garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
  const twinMatch = idx.byTwinSetKey.get(twinKey);
  if (twinMatch) {
    return { entry: twinMatch, matchType: "semantic_twin" };
  }
  return null;
}

export function filterEligibleGarments(
  all: Garment[],
  mode: DayMode,
  overrideWishlist?: boolean,
  preloadedConfig?: AppConfig
): Garment[] {
  const cfg = preloadedConfig ?? loadConfig();
  const allowIncoming = cfg.features.includeIncomingOrders;
  const allowWishlist = overrideWishlist ?? cfg.features.wishlistPreview;

  return all.filter((g) => {
    if (g.category === "accessory") return false;
    if (g.status === "incoming" && !allowIncoming) return false;
    if (g.status === "wishlist" && !allowWishlist) return false;

    if (
      g.laundryState === "in_hamper" ||
      g.laundryState === "hang_drying" ||
      g.laundryState === "dry_clean_queue" ||
      g.laundryState === "airing_rest"
    ) {
      return false;
    }
    if (g.laundryState === "needs_ironing" && mode === "zero_iron_rush") {
      return false;
    }
    if (mode === "zero_iron_rush" && g.careLevel === "needs_iron") {
      return false;
    }
    return true;
  });
}

function isPatterned(g?: Garment | null): boolean {
  if (!g) return false;
  return !["solid", "textured_weave"].includes(g.pattern);
}

const ACCENT_COLOR_FAMILIES = new Set([
  "burgundy_plum",
  "green",
  "olive",
  "pink",
  "rust_terracotta",
  "tan_camel",
  "mid_blue",
  "light_blue",
]);

const EVENING_SMART_DENIM_FAMILIES = new Set(["black", "charcoal", "navy", "grey", "mid_blue"]);
const HOUNDSTOOTH_SHOWN_FAMILIES = new Set(["black", "white", "pink", "mid_blue", "light_blue", "charcoal"]);
const BLACK_SHOE_ANCHOR_FAMILIES = new Set(["charcoal", "black", "navy", "grey"]);
const BROWN_SHOE_ANCHOR_FAMILIES = new Set(["grey", "navy", "cream_stone", "olive", "brown", "tan_camel"]);
const RICH_EVENING_FAMILIES = new Set(["black", "charcoal", "burgundy_plum", "navy", "green", "brown"]);
const MENSWEAR_TONAL_VETO_FAMILIES = new Set<ColorFamily>([
  "charcoal",
  "navy",
  "brown",
  "olive",
  "green",
  "tan_camel",
  "burgundy_plum",
]);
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

export const SLOT_KEY_NUMBER_LIMIT = 255;
const SLOT_EMPTY_NUM = 255;
const SLOT_EMPTY_BIG = 0xffff;
const SLOT_EMPTY_BIG_N = 0xffffn;
const SLOT_SHOE_MUL_NUM = 1099511627776; // 256^5
const SLOT_TR_MUL_NUM = 4294967296; // 256^4
const SLOT_OUT_MUL_NUM = 16777216; // 256^3
const SLOT_BLZ_MUL_NUM = 65536; // 256^2
const SLOT_MID_MUL_NUM = 256;

/**
 * Packs 6 garment slot indices (`-1` = empty sentinel `255`) into an exact
 * 48-bit IEEE-754 integer (`< 2^53`) using base-256 multiplication (never `<<`).
 */
export function encodeSlotKeyNumber(
  t: number,
  m: number,
  b: number,
  o: number,
  tr: number,
  s: number
): number {
  return (
    (t < 0 ? SLOT_EMPTY_NUM : t) +
    (m < 0 ? SLOT_EMPTY_NUM : m) * SLOT_MID_MUL_NUM +
    (b < 0 ? SLOT_EMPTY_NUM : b) * SLOT_BLZ_MUL_NUM +
    (o < 0 ? SLOT_EMPTY_NUM : o) * SLOT_OUT_MUL_NUM +
    (tr < 0 ? SLOT_EMPTY_NUM : tr) * SLOT_TR_MUL_NUM +
    (s < 0 ? SLOT_EMPTY_NUM : s) * SLOT_SHOE_MUL_NUM
  );
}

export function decodeSlotKeyNumber(
  key: number
): [number, number, number, number, number, number] {
  const t = key % 256;
  let rem = (key - t) / 256;
  const m = rem % 256;
  rem = (rem - m) / 256;
  const b = rem % 256;
  rem = (rem - b) / 256;
  const o = rem % 256;
  rem = (rem - o) / 256;
  const tr = rem % 256;
  const s = (rem - tr) / 256;
  return [
    t === SLOT_EMPTY_NUM ? -1 : t,
    m === SLOT_EMPTY_NUM ? -1 : m,
    b === SLOT_EMPTY_NUM ? -1 : b,
    o === SLOT_EMPTY_NUM ? -1 : o,
    tr === SLOT_EMPTY_NUM ? -1 : tr,
    s === SLOT_EMPTY_NUM ? -1 : s,
  ];
}

/**
 * Packs 6 garment slot indices (`-1` = empty sentinel `0xFFFF`) into a 96-bit
 * `BigInt` (16 bits per slot) for closets with `M >= 255`.
 */
export function encodeSlotKeyBigInt(
  t: number,
  m: number,
  b: number,
  o: number,
  tr: number,
  s: number
): bigint {
  return (
    BigInt(t < 0 ? SLOT_EMPTY_BIG : t) |
    (BigInt(m < 0 ? SLOT_EMPTY_BIG : m) << 16n) |
    (BigInt(b < 0 ? SLOT_EMPTY_BIG : b) << 32n) |
    (BigInt(o < 0 ? SLOT_EMPTY_BIG : o) << 48n) |
    (BigInt(tr < 0 ? SLOT_EMPTY_BIG : tr) << 64n) |
    (BigInt(s < 0 ? SLOT_EMPTY_BIG : s) << 80n)
  );
}

export function decodeSlotKeyBigInt(
  key: bigint
): [number, number, number, number, number, number] {
  const t = Number(key & SLOT_EMPTY_BIG_N);
  const m = Number((key >> 16n) & SLOT_EMPTY_BIG_N);
  const b = Number((key >> 32n) & SLOT_EMPTY_BIG_N);
  const o = Number((key >> 48n) & SLOT_EMPTY_BIG_N);
  const tr = Number((key >> 64n) & SLOT_EMPTY_BIG_N);
  const s = Number((key >> 80n) & SLOT_EMPTY_BIG_N);
  return [
    t === SLOT_EMPTY_BIG ? -1 : t,
    m === SLOT_EMPTY_BIG ? -1 : m,
    b === SLOT_EMPTY_BIG ? -1 : b,
    o === SLOT_EMPTY_BIG ? -1 : o,
    tr === SLOT_EMPTY_BIG ? -1 : tr,
    s === SLOT_EMPTY_BIG ? -1 : s,
  ];
}

function encodeSortedTupleNumber(buf: Int32Array | number[], len: number): number {
  return encodeSlotKeyNumber(
    len > 0 ? buf[0] : -1,
    len > 1 ? buf[1] : -1,
    len > 2 ? buf[2] : -1,
    len > 3 ? buf[3] : -1,
    len > 4 ? buf[4] : -1,
    len > 5 ? buf[5] : -1
  );
}

function encodeSortedTupleBigInt(buf: Int32Array | number[], len: number): bigint {
  return encodeSlotKeyBigInt(
    len > 0 ? buf[0] : -1,
    len > 1 ? buf[1] : -1,
    len > 2 ? buf[2] : -1,
    len > 3 ? buf[3] : -1,
    len > 4 ? buf[4] : -1,
    len > 5 ? buf[5] : -1
  );
}

function insertionSortInt32(buf: Int32Array, len: number): void {
  for (let i = 1; i < len; i++) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j];
      j -= 1;
    }
    buf[j + 1] = v;
  }
}

function computeOutfitHashFromIndices(
  indexedGarments: Garment[],
  t: number,
  m: number,
  b: number,
  o: number,
  tr: number,
  s: number
): string {
  const key = `${indexedGarments[t].id}|${m < 0 ? "-" : indexedGarments[m].id}|${b < 0 ? "-" : indexedGarments[b].id}|${o < 0 ? "-" : indexedGarments[o].id}|${tr < 0 ? "-" : indexedGarments[tr].id}|${indexedGarments[s].id}`;
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 14);
}

function scoreSilhouetteNumeric(
  packId: StylePackStrategy["id"],
  baseTop: Garment,
  midLayer: Garment | null | undefined,
  blazer: Garment | null | undefined,
  outerwear: Garment | null | undefined,
  trousers: Garment | null | undefined,
  footwear: Garment,
  mode: DayMode
): number {
  let mechScore = 7;
  const fwSub = footwear.subcategory;

  if (packId === "menswear") {
    if (fwSub === "chelsea_boots" && trousers) {
      if (trousers.fitSilhouette === "boot_friendly_straight_wide") {
        mechScore += 3;
      } else if (trousers.fitSilhouette === "regular_tailored") {
        mechScore += 1.5;
      } else if (trousers.fitSilhouette === "slim_tapered") {
        mechScore -= 3.5;
      }
    }
    if (
      midLayer &&
      baseTop.category === "shirt" &&
      (baseTop.collarType === "point" || baseTop.collarType === "button_down")
    ) {
      mechScore = Math.min(10, mechScore + 1.5);
    }
    if (mode === "evening_drinks" && fwSub === "chelsea_boots") {
      mechScore = Math.min(10, mechScore + 1.2);
    }
  } else if (packId === "womenswear") {
    const lowerPiece = trousers || baseTop;
    if (MIDI_HEMLINE_SUBCATEGORIES.has(lowerPiece.subcategory)) {
      if (ELEVATED_WOMENS_FOOTWEAR.has(fwSub)) {
        mechScore += 2.5;
      } else if (fwSub === "high_top_sneakers") {
        mechScore -= 2.5;
      }
    } else if (MINI_KNEE_SUBCATEGORIES.has(lowerPiece.subcategory)) {
      if (
        fwSub === "knee_boots" ||
        fwSub === "loafers" ||
        fwSub === "ballet_flats" ||
        fwSub === "chelsea_boots"
      ) {
        mechScore += 2.0;
      }
    } else if (trousers?.category === "trousers") {
      if (
        trousers.fitSilhouette === "boot_friendly_straight_wide" &&
        ELEVATED_WOMENS_FOOTWEAR.has(fwSub)
      ) {
        mechScore += 2.5;
      } else if (trousers.fitSilhouette === "slim_tapered" && fwSub === "chelsea_boots") {
        mechScore -= 2.0;
      }
    }
    if (baseTop.sleeveType === "sleeveless" && (blazer || midLayer)) {
      mechScore = Math.min(10, mechScore + 1.5);
    }
    if (
      mode === "evening_drinks" &&
      (fwSub === "heels_pumps" ||
        fwSub === "slingbacks" ||
        fwSub === "ankle_boots" ||
        fwSub === "knee_boots" ||
        fwSub === "chelsea_boots")
    ) {
      mechScore = Math.min(10, mechScore + 1.0);
    }
  } else {
    if (trousers) {
      if (
        (trousers.fitSilhouette === "boot_friendly_straight_wide" ||
          trousers.fitSilhouette === "relaxed_casual") &&
        (CLOSED_BOOT_SUBCATEGORIES.has(fwSub) ||
          fwSub === "derby_shoes" ||
          fwSub === "loafers" ||
          fwSub === "sneakers")
      ) {
        mechScore += 2.5;
      } else if (
        trousers.fitSilhouette === "slim_tapered" &&
        CLOSED_BOOT_SUBCATEGORIES.has(fwSub)
      ) {
        mechScore -= 3.0;
      }
    }
    if (
      (midLayer || outerwear) &&
      (baseTop.collarType === "point" ||
        baseTop.collarType === "crewneck" ||
        baseTop.sleeveType === "sleeveless")
    ) {
      mechScore = Math.min(10, mechScore + 1.2);
    }
    if (mode === "evening_drinks" && CLOSED_BOOT_SUBCATEGORIES.has(fwSub)) {
      mechScore = Math.min(10, mechScore + 1.0);
    }
  }

  return Math.max(1, Math.min(10, Math.round(mechScore * 10) / 10));
}

export const DENSE_AFFINITY_THRESHOLD = 256;

export interface PairwiseAffinityLookup {
  readonly mode: "dense" | "sparse" | "map";
  readonly hasAff: Uint8Array;
  readonly nonZeroCount: number;
  readonly denseMatrix: Float64Array | null;
  readonly denseStride: number;
  getPair: (lo: number, hi: number) => number;
  sumSortedIndices: (indices: Int32Array | number[], len: number) => number;
}

function sumSortedDense(
  matrix: Float64Array,
  stride: number,
  indices: Int32Array | number[],
  len: number
): number {
  if (len === 2) {
    return matrix[indices[0] * stride + indices[1]];
  }
  if (len === 3) {
    const a = indices[0];
    const b = indices[1];
    const c = indices[2];
    const rowA = a * stride;
    return matrix[rowA + b] + matrix[rowA + c] + matrix[b * stride + c];
  }
  if (len === 4) {
    const a = indices[0];
    const b = indices[1];
    const c = indices[2];
    const d = indices[3];
    const rowA = a * stride;
    const rowB = b * stride;
    return (
      matrix[rowA + b] +
      matrix[rowA + c] +
      matrix[rowA + d] +
      matrix[rowB + c] +
      matrix[rowB + d] +
      matrix[c * stride + d]
    );
  }
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const row = indices[i] * stride;
    for (let j = i + 1; j < len; j++) {
      sum += matrix[row + indices[j]];
    }
  }
  return sum;
}

function nextPow2(n: number): number {
  let p = 16;
  while (p < n) p <<= 1;
  return p;
}

function compareGarmentIdAsc(a: Garment, b: Garment): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * Builds an adaptive O(1) pairwise affinity lookup over the M active solve garments
 * (sorted by UTF-16 `id` ascending so `lo < hi` matches canonical `ids.sort()` order).
 * Uses IEEE-754 `Float64Array` (never `Float32Array`) so `Math.round(tasteScore * 10) / 10`
 * midpoints match JS `number` arithmetic bit-for-bit.
 * - `M <= 256` (unless `forceSparse`): L2-resident dense symmetric `Float64Array(M * M)`.
 * - `M > 256`: 1-byte `hasAff` gate + flat open-addressing hash table (`Int32Array` + `Float64Array`).
 */
export function buildPairwiseAffinityLookup(
  indexedGarments: Garment[],
  idToIdx: Map<string, number>,
  affinityMap: Map<string, number>,
  forceSparse = false
): PairwiseAffinityLookup {
  const M = indexedGarments.length;
  const hasAff = new Uint8Array(M);

  if (M === 0 || affinityMap.size === 0) {
    return {
      mode: !forceSparse && M <= DENSE_AFFINITY_THRESHOLD ? "dense" : M < 65536 ? "sparse" : "map",
      hasAff,
      nonZeroCount: 0,
      denseMatrix: null,
      denseStride: 0,
      getPair: () => 0,
      sumSortedIndices: () => 0,
    };
  }

  const loArr: number[] = [];
  const hiArr: number[] = [];
  const valArr: number[] = [];
  for (const [key, val] of affinityMap.entries()) {
    if (!val) continue;
    const sep = key.indexOf("::");
    if (sep <= 0) continue;
    const idA = key.slice(0, sep);
    const idB = key.slice(sep + 2);
    if (!(idA < idB)) continue;
    const idxA = idToIdx.get(idA);
    if (idxA === undefined) continue;
    const idxB = idToIdx.get(idB);
    if (idxB === undefined) continue;
    hasAff[idxA] = 1;
    hasAff[idxB] = 1;
    loArr.push(idxA);
    hiArr.push(idxB);
    valArr.push(val);
  }

  const nonZeroCount = valArr.length;
  if (nonZeroCount === 0) {
    return {
      mode: !forceSparse && M <= DENSE_AFFINITY_THRESHOLD ? "dense" : M < 65536 ? "sparse" : "map",
      hasAff,
      nonZeroCount: 0,
      denseMatrix: null,
      denseStride: 0,
      getPair: () => 0,
      sumSortedIndices: () => 0,
    };
  }

  if (!forceSparse && M <= DENSE_AFFINITY_THRESHOLD) {
    const matrix = new Float64Array(M * M);
    for (let k = 0; k < nonZeroCount; k++) {
      const lo = loArr[k];
      const hi = hiArr[k];
      const v = valArr[k];
      matrix[lo * M + hi] = v;
      matrix[hi * M + lo] = v;
    }
    const getPair = (lo: number, hi: number): number => {
      if ((hasAff[lo] & hasAff[hi]) === 0) return 0;
      return matrix[lo * M + hi];
    };
    const sumSortedIndices = (indices: Int32Array | number[], len: number): number => {
      let sum = 0;
      for (let i = 0; i < len; i++) {
        const a = indices[i];
        if (!hasAff[a]) continue;
        const row = a * M;
        for (let j = i + 1; j < len; j++) {
          const b = indices[j];
          if (hasAff[b]) sum += matrix[row + b];
        }
      }
      return sum;
    };
    return {
      mode: "dense",
      hasAff,
      nonZeroCount,
      denseMatrix: matrix,
      denseStride: M,
      getPair,
      sumSortedIndices,
    };
  }

  if (M < 65536) {
    const cap = nextPow2(Math.max(16, nonZeroCount * 2));
    const mask = cap - 1;
    const keys = new Int32Array(cap);
    const vals = new Float64Array(cap);
    for (let k = 0; k < nonZeroCount; k++) {
      const packed = (((loArr[k] << 16) | hiArr[k]) + 1) | 0;
      let slot = (Math.imul(packed, 0x9e3779b1) >>> 0) & mask;
      while (keys[slot] !== 0) {
        slot = (slot + 1) & mask;
      }
      keys[slot] = packed;
      vals[slot] = valArr[k];
    }
    const getPair = (lo: number, hi: number): number => {
      if ((hasAff[lo] & hasAff[hi]) === 0) return 0;
      const packed = (((lo << 16) | hi) + 1) | 0;
      let slot = (Math.imul(packed, 0x9e3779b1) >>> 0) & mask;
      while (true) {
        const k = keys[slot];
        if (k === packed) return vals[slot];
        if (k === 0) return 0;
        slot = (slot + 1) & mask;
      }
    };
    const sumSortedIndices = (indices: Int32Array | number[], len: number): number => {
      let sum = 0;
      for (let i = 0; i < len; i++) {
        const a = indices[i];
        if (!hasAff[a]) continue;
        const aShift = a << 16;
        for (let j = i + 1; j < len; j++) {
          const b = indices[j];
          if (!hasAff[b]) continue;
          const packed = ((aShift | b) + 1) | 0;
          let slot = (Math.imul(packed, 0x9e3779b1) >>> 0) & mask;
          while (true) {
            const k = keys[slot];
            if (k === packed) {
              sum += vals[slot];
              break;
            }
            if (k === 0) break;
            slot = (slot + 1) & mask;
          }
        }
      }
      return sum;
    };
    return {
      mode: "sparse",
      hasAff,
      nonZeroCount,
      denseMatrix: null,
      denseStride: 0,
      getPair,
      sumSortedIndices,
    };
  }

  const fallback = new Map<string, number>();
  for (let k = 0; k < nonZeroCount; k++) {
    fallback.set(`${indexedGarments[loArr[k]].id}::${indexedGarments[hiArr[k]].id}`, valArr[k]);
  }
  const getPair = (lo: number, hi: number): number => {
    if ((hasAff[lo] & hasAff[hi]) === 0) return 0;
    return fallback.get(`${indexedGarments[lo].id}::${indexedGarments[hi].id}`) || 0;
  };
  const sumSortedIndices = (indices: Int32Array | number[], len: number): number => {
    let sum = 0;
    for (let i = 0; i < len; i++) {
      const a = indices[i];
      if (!hasAff[a]) continue;
      for (let j = i + 1; j < len; j++) {
        const b = indices[j];
        if (hasAff[b]) sum += getPair(a, b);
      }
    }
    return sum;
  };
  return {
    mode: "map",
    hasAff,
    nonZeroCount,
    denseMatrix: null,
    denseStride: 0,
    getPair,
    sumSortedIndices,
  };
}

interface GarmentSolveMeta {
  indexedGarments: Garment[];
  idToIdx: Map<string, number>;
  twinOf: Uint16Array;
  canonTwinStrToInt: Map<string, number>;
  hasPlusInCanonTwin: boolean;
  useBigIntKey: boolean;
  isPat: Uint8Array;
  patScore: Float64Array;
  isAccent: Uint8Array;
  hasRichTex: Uint8Array;
  isPlum: Uint8Array;
  isGreen: Uint8Array;
  daysSinceWorn: Float64Array;
  recentPenalty: Float64Array;
  formality: Uint8Array;
  chroma: Float64Array;
  oklabL: Float64Array;
  oklabA: Float64Array;
  oklabB: Float64Array;
  isDelicateMaxiHem: Uint8Array;
}

interface IntegerLookbookIndex {
  bySlotKey: Map<number | bigint, IndexedLookbook>;
  byExactIntKey: Map<number | bigint, IndexedLookbook>;
  byTwinIntKey: Map<number | bigint, IndexedLookbook>;
  inAnyLookbookTwin: Uint8Array;
  lbTwinPairLenMask: Uint8Array | null;
  hasNonCanonicalLbHash: boolean;
}

function buildGarmentSolveMeta(
  poolById: Map<string, Garment>,
  twinMap: Map<string, string>,
  nowMs: number | null
): GarmentSolveMeta {
  const indexedGarments = Array.from(poolById.values()).sort(compareGarmentIdAsc);
  const M = indexedGarments.length;
  const idToIdx = new Map<string, number>();
  const twinOf = new Uint16Array(M);
  const canonTwinStrToInt = new Map<string, number>();
  let hasPlusInCanonTwin = false;
  const isPat = new Uint8Array(M);
  const patScore = new Float64Array(M);
  const isAccent = new Uint8Array(M);
  const hasRichTex = new Uint8Array(M);
  const isPlum = new Uint8Array(M);
  const isGreen = new Uint8Array(M);
  const daysSinceWorn = new Float64Array(M);
  const recentPenalty = new Float64Array(M);
  const formality = new Uint8Array(M);
  const chroma = new Float64Array(M);
  const oklabL = new Float64Array(M);
  const oklabA = new Float64Array(M);
  const oklabB = new Float64Array(M);
  const isDelicateMaxiHem = new Uint8Array(M);

  for (let i = 0; i < M; i++) {
    const g = indexedGarments[i];
    idToIdx.set(g.id, i);
    const canon = canonicalTwinId(g.id, twinMap);
    if (canon.includes("+")) hasPlusInCanonTwin = true;
    const existingTwin = canonTwinStrToInt.get(canon);
    if (existingTwin !== undefined) {
      twinOf[i] = existingTwin;
    } else {
      canonTwinStrToInt.set(canon, i);
      twinOf[i] = i;
    }

    isPat[i] = g.pattern !== "solid" && g.pattern !== "textured_weave" ? 1 : 0;
    patScore[i] =
      g.pattern === "solid"
        ? 0
        : g.pattern === "textured_weave"
          ? 0.25
          : g.pattern === "fine_stripe" || g.pattern === "micro_houndstooth"
            ? 0.68
            : 1.0;
    isAccent[i] = ACCENT_COLOR_FAMILIES.has(g.colorFamily) ? 1 : 0;
    hasRichTex[i] =
      g.pattern === "textured_weave" ||
      g.fabric === "wool_flannel" ||
      g.fabric === "oxford_cotton"
        ? 1
        : 0;
    isPlum[i] = g.colorFamily === "burgundy_plum" ? 1 : 0;
    isGreen[i] = g.colorFamily === "green" || g.colorFamily === "olive" ? 1 : 0;
    formality[i] = g.formality;
    chroma[i] = g.oklch?.C ?? 0.02;
    const rad = (g.oklch.H * Math.PI) / 180;
    oklabL[i] = g.oklch.L;
    oklabA[i] = g.oklch.C * Math.cos(rad);
    oklabB[i] = g.oklch.C * Math.sin(rad);
    isDelicateMaxiHem[i] =
      (g.subcategory === "maxi_dress" || g.subcategory === "maxi_skirt") &&
      !g.rainSafe &&
      /silk|satin|chiffon/i.test(g.fabric)
        ? 1
        : 0;

    if (nowMs === null || !g.lastWornAt) {
      daysSinceWorn[i] = Infinity;
      recentPenalty[i] = 0;
    } else {
      const daysAgo = (nowMs - Date.parse(g.lastWornAt)) / (86400 * 1000);
      daysSinceWorn[i] = daysAgo;
      recentPenalty[i] = daysAgo < 2 ? 1.2 : daysAgo < 4 ? 0.4 : 0;
    }
  }

  return {
    indexedGarments,
    idToIdx,
    twinOf,
    canonTwinStrToInt,
    hasPlusInCanonTwin,
    useBigIntKey: M >= SLOT_KEY_NUMBER_LIMIT,
    isPat,
    patScore,
    isAccent,
    hasRichTex,
    isPlum,
    isGreen,
    daysSinceWorn,
    recentPenalty,
    formality,
    chroma,
    oklabL,
    oklabA,
    oklabB,
    isDelicateMaxiHem,
  };
}

function buildIntegerLookbookIndex(
  lookbooks: LookbookEntry[],
  meta: GarmentSolveMeta,
  twinMap: Map<string, string>
): IntegerLookbookIndex {
  const M = meta.indexedGarments.length;
  const bySlotKey = new Map<number | bigint, IndexedLookbook>();
  const byExactIntKey = new Map<number | bigint, IndexedLookbook>();
  const byTwinIntKey = new Map<number | bigint, IndexedLookbook>();
  const inAnyLookbookTwin = new Uint8Array(M);
  const lbTwinPairLenMask = M <= 512 && lookbooks.length > 0 ? new Uint8Array(M * M) : null;
  let hasNonCanonicalLbHash = false;

  const exactBuf = new Int32Array(6);
  const twinBuf = new Int32Array(6);
  const slotTwinBuf = new Int32Array(6);
  const { idToIdx, canonTwinStrToInt, useBigIntKey, twinOf } = meta;

  for (const lb of lookbooks) {
    const ids = lb.garmentIds;
    if (!ids || ids.length === 0 || ids.length > 6) continue;
    const indexed: IndexedLookbook = {
      id: lb.id,
      filePath: lb.filePath,
      version: toMediaVersion(lb.createdAt),
      renderMeta: lb.renderMeta || null,
    };

    // Map via canonTwinStrToInt so lookbooks referencing a hamper-sidelined twin still
    // index cleanly for any clean twin present in the active solve pool.
    let allTwinsInPool = true;
    for (let i = 0; i < ids.length; i++) {
      const twinInt = canonTwinStrToInt.get(canonicalTwinId(ids[i], twinMap));
      if (twinInt === undefined) {
        allTwinsInPool = false;
        break;
      }
      twinBuf[i] = twinInt;
    }
    if (allTwinsInPool) {
      for (let i = 0; i < ids.length; i++) {
        inAnyLookbookTwin[twinBuf[i]] = 1;
      }
      if (lbTwinPairLenMask && ids.length >= 2) {
        const lenBit = 1 << ids.length;
        for (let i = 0; i < ids.length; i++) {
          const ti = twinBuf[i];
          const rowI = ti * M;
          for (let j = i + 1; j < ids.length; j++) {
            const tj = twinBuf[j];
            lbTwinPairLenMask[rowI + tj] |= lenBit;
            lbTwinPairLenMask[tj * M + ti] |= lenBit;
          }
        }
      }
      insertionSortInt32(twinBuf, ids.length);
      const twinKey = useBigIntKey
        ? encodeSortedTupleBigInt(twinBuf, ids.length)
        : encodeSortedTupleNumber(twinBuf, ids.length);
      if (!byTwinIntKey.has(twinKey)) {
        byTwinIntKey.set(twinKey, indexed);
      }
    }

    let allExactInPool = true;
    const resolved: Garment[] = [];
    for (let i = 0; i < ids.length; i++) {
      const idx = idToIdx.get(ids[i]);
      if (idx === undefined) {
        allExactInPool = false;
        break;
      }
      exactBuf[i] = idx;
      resolved.push(meta.indexedGarments[idx]);
    }
    if (allExactInPool) {
      insertionSortInt32(exactBuf, ids.length);
      const exactKey = useBigIntKey
        ? encodeSortedTupleBigInt(exactBuf, ids.length)
        : encodeSortedTupleNumber(exactBuf, ids.length);
      if (!byExactIntKey.has(exactKey)) {
        byExactIntKey.set(exactKey, indexed);
      }

      const slots = assignSlotsFromResolvedGarments(resolved);
      if (slots) {
        const tIdx = idToIdx.get(slots.baseTop.id)!;
        const mIdx = slots.midLayer ? idToIdx.get(slots.midLayer.id)! : -1;
        const bIdx = slots.blazer ? idToIdx.get(slots.blazer.id)! : -1;
        const oIdx = slots.outerwear ? idToIdx.get(slots.outerwear.id)! : -1;
        const trIdx = slots.trousers ? idToIdx.get(slots.trousers.id)! : -1;
        const sIdx = idToIdx.get(slots.footwear.id)!;
        if (lb.signatureHash) {
          if (computeOutfitHash(slots) === lb.signatureHash) {
            const slotKey = useBigIntKey
              ? encodeSlotKeyBigInt(tIdx, mIdx, bIdx, oIdx, trIdx, sIdx)
              : encodeSlotKeyNumber(tIdx, mIdx, bIdx, oIdx, trIdx, sIdx);
            if (!bySlotKey.has(slotKey)) {
              bySlotKey.set(slotKey, indexed);
            }
            if (lbTwinPairLenMask) {
              let slotLen = 0;
              slotTwinBuf[slotLen++] = twinOf[tIdx];
              if (mIdx >= 0) slotTwinBuf[slotLen++] = twinOf[mIdx];
              if (bIdx >= 0) slotTwinBuf[slotLen++] = twinOf[bIdx];
              if (oIdx >= 0) slotTwinBuf[slotLen++] = twinOf[oIdx];
              if (trIdx >= 0) slotTwinBuf[slotLen++] = twinOf[trIdx];
              slotTwinBuf[slotLen++] = twinOf[sIdx];
              if (slotLen >= 2) {
                const lenBit = 1 << slotLen;
                for (let i = 0; i < slotLen; i++) {
                  const ti = slotTwinBuf[i];
                  const rowI = ti * M;
                  for (let j = i + 1; j < slotLen; j++) {
                    const tj = slotTwinBuf[j];
                    lbTwinPairLenMask[rowI + tj] |= lenBit;
                    lbTwinPairLenMask[tj * M + ti] |= lenBit;
                  }
                }
              }
            }
          } else {
            hasNonCanonicalLbHash = true;
          }
        }
      }
    }
  }

  for (let i = 0; i < M; i++) {
    inAnyLookbookTwin[i] = inAnyLookbookTwin[twinOf[i]];
  }

  return {
    bySlotKey,
    byExactIntKey,
    byTwinIntKey,
    inAnyLookbookTwin,
    lbTwinPairLenMask,
    hasNonCanonicalLbHash,
  };
}

function lookupVerifiedLookbookInt(
  ctx: SolveContext,
  slotKey: number | bigint,
  t: number,
  m: number,
  b: number,
  o: number,
  tr: number,
  s: number,
  exactBuf: Int32Array,
  twinBuf: Int32Array
): { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null {
  const lbIdx = ctx.intLookbookIndex;
  const bySlot = lbIdx.bySlotKey.get(slotKey);
  if (bySlot) {
    return { entry: bySlot, matchType: "exact" };
  }
  const { twinOf, useBigIntKey } = ctx.meta;
  let len = 0;
  exactBuf[len++] = t;
  if (m >= 0) exactBuf[len++] = m;
  if (b >= 0) exactBuf[len++] = b;
  if (o >= 0) exactBuf[len++] = o;
  if (tr >= 0) exactBuf[len++] = tr;
  exactBuf[len++] = s;

  for (let i = 0; i < len; i++) {
    twinBuf[i] = twinOf[exactBuf[i]];
  }
  insertionSortInt32(exactBuf, len);
  const exactKey = useBigIntKey
    ? encodeSortedTupleBigInt(exactBuf, len)
    : encodeSortedTupleNumber(exactBuf, len);
  const exactMatch = lbIdx.byExactIntKey.get(exactKey);
  if (exactMatch) {
    return { entry: exactMatch, matchType: "exact" };
  }

  insertionSortInt32(twinBuf, len);
  const twinKey = useBigIntKey
    ? encodeSortedTupleBigInt(twinBuf, len)
    : encodeSortedTupleNumber(twinBuf, len);
  const twinMatch = lbIdx.byTwinIntKey.get(twinKey);
  if (twinMatch) {
    return { entry: twinMatch, matchType: "semantic_twin" };
  }
  return null;
}

function buildArchivedTwinIntSet(
  archivedFilter: ArchivedFilter | undefined,
  meta: GarmentSolveMeta
): Set<number | bigint> | null {
  if (!archivedFilter || archivedFilter.twinKeys.size === 0 || meta.hasPlusInCanonTwin) {
    return null;
  }
  const set = new Set<number | bigint>();
  const { canonTwinStrToInt, useBigIntKey } = meta;
  const buf = new Int32Array(6);

  for (const rawKey of archivedFilter.twinKeys) {
    const parts = rawKey.split("+");
    if (parts.length === 0 || parts.length > 6) continue;
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const twinInt = canonTwinStrToInt.get(parts[i]);
      if (twinInt === undefined) {
        ok = false;
        break;
      }
      buf[i] = twinInt;
    }
    if (!ok) continue;
    insertionSortInt32(buf, parts.length);
    set.add(
      useBigIntKey
        ? encodeSortedTupleBigInt(buf, parts.length)
        : encodeSortedTupleNumber(buf, parts.length)
    );
  }
  return set;
}

interface SolveContext {
  cfg: AppConfig;
  mode: DayMode;
  weather: DailyForecastSummary;
  pack: StylePackStrategy;
  lane: StyleLaneId;
  laneCalibrated: boolean;
  effectiveFormalityBias: number;
  effectiveCohesion: number;
  effectiveBoldness: number;
  effectiveContrast: number;
  effectivePattern: number;
  targetFormality: number;
  useArchive: boolean;
  rolePairPenalties: Map<string, number> | null;
  shortCity: string;
  targetTemp: number;
  idealWarmth: number;
  officeTempC: number;
  activeRainRisk: boolean;
  blockSuedeInRain: boolean;
  tasteLearning: boolean;
  prioritizeLookbooks: boolean;
  nowMs: number | null;
  lockedSet: Set<string>;
  twinMap: Map<string, string>;
  lookbooks: LookbookEntry[];
  lookbookIndex: LookbookIndex;
  intLookbookIndex: IntegerLookbookIndex;
  meta: GarmentSolveMeta;
  affinity: PairwiseAffinityLookup;
}

interface PrecomputedOutfitScalars {
  pieceCount: number;
  avgFormality: number;
  minF: number;
  maxF: number;
  formalitySpread: number;
  colorBoldness: number;
  patternIntensity: number;
  patternCount: number;
  hasRichTexture: boolean;
  recentPenalty: number;
  topPat: boolean;
  midPat: boolean;
  blzPat: boolean;
  outPat: boolean;
  trPat: boolean;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function insertSortedIdx(
  src: Int32Array | number[],
  srcLen: number,
  extraIdx: number,
  dst: number[] | Int32Array
): number {
  let placed = false;
  let k = 0;
  for (let i = 0; i < srcLen; i++) {
    const v = src[i];
    if (!placed && extraIdx < v) {
      dst[k++] = extraIdx;
      placed = true;
    }
    dst[k++] = v;
  }
  if (!placed) dst[k++] = extraIdx;
  return k;
}

function computeInlineRolePairPenalty(
  slots: OutfitSlots,
  penalties: Map<string, number>
): number {
  const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
  let rpOuter: Garment | null = null;
  let rpMid: Garment | null = null;
  let rpBase: Garment | null = null;
  let rpTrousers: Garment | null = null;
  let rpShoe: Garment | null = null;
  let hasBlazerSuit = false;

  const inspect = (p: Garment | null | undefined) => {
    if (!p) return;
    if (p.category === "blazer_suit") hasBlazerSuit = true;
    if (!rpOuter && (p.category === "outerwear" || p.subcategory === "overshirt")) {
      rpOuter = p;
    }
    if (!rpMid && p.category === "knitwear" && p.subcategory !== "knit_polo") {
      rpMid = p;
    }
    if (
      !rpBase &&
      (p.category === "dress_jumpsuit" ||
        (p.category === "shirt" && p.subcategory !== "overshirt") ||
        p.category === "polo_tee" ||
        p.subcategory === "knit_polo")
    ) {
      rpBase = p;
    }
    if (!rpTrousers && (p.category === "trousers" || p.category === "skirt")) {
      rpTrousers = p;
    }
    if (!rpShoe && p.category === "footwear") {
      rpShoe = p;
    }
  };

  inspect(baseTop);
  inspect(midLayer);
  inspect(blazer);
  inspect(outerwear);
  inspect(trousers);
  inspect(footwear);

  const outerG = rpOuter as Garment | null;
  const midG = rpMid as Garment | null;
  const baseG = rpBase as Garment | null;
  const trG = rpTrousers as Garment | null;
  const shoeG = rpShoe as Garment | null;

  let maxPairPenalty = 0;
  if (outerG && outerG.formality <= 2 && shoeG && shoeG.formality >= 4) {
    const p = penalties.get("outer_casual+footwear_dress") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  if (midG && midG.pattern === "patchwork" && baseG && baseG.formality >= 4) {
    const p = penalties.get("mid_patchwork+shirt_dress") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  if (
    baseG &&
    baseG.category === "shirt" &&
    baseG.sleeveType === "short" &&
    baseG.pattern !== "solid" &&
    shoeG &&
    shoeG.formality >= 4
  ) {
    const p = penalties.get("shirt_short_pattern+footwear_dress") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  if (baseG && baseG.formality <= 2 && !hasBlazerSuit && trG && trG.formality >= 4) {
    const p = penalties.get("top_casual+trousers_tailored") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  if (midG && midG.formality <= 2 && shoeG && shoeG.formality <= 2) {
    const p = penalties.get("knit_casual+sneakers") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  if (trG && trG.pattern === "graphic_print") {
    const p = penalties.get("trousers_graphic_statement") || 0;
    if (p > maxPairPenalty) maxPairPenalty = p;
  }
  return maxPairPenalty;
}

function buildSolveContext(
  cfg: AppConfig,
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  lockedSet: Set<string>,
  twinMap: Map<string, string>,
  poolById: Map<string, Garment>,
  archiveSignals: ArchiveTasteSignals | undefined,
  nowMs: number | null
): SolveContext {
  const tp = cfg.tasteProfile;
  const lane = resolveStyleLane(mode);
  const laneTp = tp?.lanes?.[lane];
  const useArchive = tp?.includeArchiveSignals !== false && Boolean(archiveSignals);
  const priors = useArchive ? archiveSignals!.archiveDerivedPriors : null;
  const lanePrior = useArchive ? archiveSignals!.lanePriors[lane] : null;
  const effectiveFormalityBias = laneTp?.calibrated
    ? laneTp.formalityBias
    : mode === "casual_weekend" || mode === "sharp_tailoring"
      ? 0
      : lanePrior?.formalityBias || 0;
  const effectiveCohesion = tp?.cohesionCalibrated
    ? tp.formalityCohesion
    : tp?.calibrated && tp.formalityCohesion !== 0
      ? tp.formalityCohesion
      : priors?.formalityCohesion || 0;
  const effectiveBoldness = laneTp?.calibrated
    ? laneTp.colorBoldness
    : tp?.colorBoldness
      ? tp.colorBoldness
      : lanePrior?.colorBoldness || 0;
  const effectiveContrast = laneTp?.calibrated
    ? laneTp.contrastPreference
    : tp?.contrastPreference
      ? tp.contrastPreference
      : lanePrior?.contrastPreference || 0;
  const effectivePattern = laneTp?.calibrated
    ? laneTp.patternAppetite
    : tp?.patternAppetite
      ? tp.patternAppetite
      : lanePrior?.patternAppetite || 0;

  const baseTargetFormality =
    mode === "sharp_tailoring"
      ? 4.1
      : mode === "office_smart"
        ? 3.4
        : mode === "zero_iron_rush"
          ? 3.3
          : mode === "evening_drinks"
            ? 3.6
            : 2.2;
  const targetFormality = Math.max(
    1.5,
    Math.min(4.6, baseTargetFormality + effectiveFormalityBias * 0.4)
  );

  const sliceTemp =
    mode === "evening_drinks"
      ? (weather.eveningReturn?.feelsLikeC ?? weather.effectiveTempC)
      : weather.effectiveTempC;
  const targetTemp = sliceTemp - cfg.location.thermalOffsetC;
  const idealWarmth =
    targetTemp <= 4 ? 10.5 : targetTemp <= 8 ? 8.2 : targetTemp <= 12 ? 6.6 : targetTemp <= 16 ? 5.2 : 3.8;

  const eveningRainRisk =
    (weather.eveningReturn?.rainProbPct ?? 0) >= 45 || (weather.eveningReturn?.rainMm ?? 0) >= 0.5;
  const activeRainRisk =
    mode === "evening_drinks" ? weather.commuteRainRisk && eveningRainRisk : weather.commuteRainRisk;

  const meta = buildGarmentSolveMeta(poolById, twinMap, nowMs);
  const affinity = buildPairwiseAffinityLookup(meta.indexedGarments, meta.idToIdx, affinityMap);
  const intLookbookIndex = buildIntegerLookbookIndex(lookbooks, meta, twinMap);

  return {
    cfg,
    mode,
    weather,
    pack: getStylePackStrategy(cfg.userProfile?.stylePack),
    lane,
    laneCalibrated: Boolean(laneTp?.calibrated),
    effectiveFormalityBias,
    effectiveCohesion,
    effectiveBoldness,
    effectiveContrast,
    effectivePattern,
    targetFormality,
    useArchive,
    rolePairPenalties:
      useArchive && archiveSignals!.rolePairPenalties.size > 0
        ? archiveSignals!.rolePairPenalties
        : null,
    shortCity: getShortCityName(cfg.location.city),
    targetTemp,
    idealWarmth,
    officeTempC: cfg.location.officeTempC,
    activeRainRisk,
    blockSuedeInRain: cfg.careBudgets.footwear?.blockSuedeInRain !== false,
    tasteLearning: Boolean(cfg.features.tasteLearning && affinity.nonZeroCount > 0),
    prioritizeLookbooks: !cfg.features.liveLookbookGeneration,
    nowMs,
    lockedSet,
    twinMap,
    lookbooks,
    lookbookIndex: getLookbookIndex(lookbooks, twinMap),
    intLookbookIndex,
    meta,
    affinity,
  };
}

function findVerifiedLookbookIndexed(
  garmentIds: string[],
  signatureHash: string,
  idx: LookbookIndex,
  twinMap: Map<string, string>
): { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null {
  const byHashMatch = idx.byHash.get(signatureHash);
  if (byHashMatch) {
    return { entry: byHashMatch, matchType: "exact" };
  }
  const exactKey = garmentIds.slice().sort().join("+");
  const exactMatch = idx.byExactSetKey.get(exactKey);
  if (exactMatch) {
    return { entry: exactMatch, matchType: "exact" };
  }
  const twinKey = garmentIds.map((id) => canonicalTwinId(id, twinMap)).sort().join("+");
  const twinMatch = idx.byTwinSetKey.get(twinKey);
  if (twinMatch) {
    return { entry: twinMatch, matchType: "semantic_twin" };
  }
  return null;
}

function computeScalarsForSlots(
  ctx: SolveContext,
  slots: OutfitSlots
): PrecomputedOutfitScalars {
  const { meta } = ctx;
  const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
  let sumF = 0;
  let minF = 5;
  let maxF = 1;
  let sumC = 0;
  let maxC = 0;
  let accentCount = 0;
  let maxPat = 0;
  let patSum = 0;
  let pieceCount = 0;
  let recentPenalty = 0;
  let hasRichTexture = false;

  const visit = (g: Garment) => {
    const idx = meta.idToIdx.get(g.id)!;
    const f = meta.formality[idx];
    sumF += f;
    if (f < minF) minF = f;
    if (f > maxF) maxF = f;

    const c = meta.chroma[idx];
    sumC += c;
    if (c > maxC) maxC = c;
    if (meta.isAccent[idx]) accentCount += 1;

    const ps = meta.patScore[idx];
    if (ps > maxPat) maxPat = ps;
    patSum += ps;

    if (meta.hasRichTex[idx]) hasRichTexture = true;
    recentPenalty += meta.recentPenalty[idx];
    pieceCount += 1;
  };

  visit(baseTop);
  if (midLayer) visit(midLayer);
  if (blazer) visit(blazer);
  if (outerwear) visit(outerwear);
  if (trousers) visit(trousers);
  visit(footwear);

  const avgFormality = round2(sumF / pieceCount);
  const formalitySpread = Math.max(0, maxF - minF);
  const meanC = sumC / pieceCount;
  const chromaNorm = clamp01((meanC * 0.55 + maxC * 0.45) / 0.14);
  const colorBoldness = round2(clamp01(chromaNorm * 0.65 + (accentCount / pieceCount) * 0.45));
  const patternIntensity = round2(clamp01(maxPat * 0.72 + (patSum / pieceCount) * 0.4));

  const topPat = meta.isPat[meta.idToIdx.get(baseTop.id)!] === 1;
  const midPat = midLayer ? meta.isPat[meta.idToIdx.get(midLayer.id)!] === 1 : false;
  const blzPat = blazer ? meta.isPat[meta.idToIdx.get(blazer.id)!] === 1 : false;
  const outPat = outerwear ? meta.isPat[meta.idToIdx.get(outerwear.id)!] === 1 : false;
  const trPat = trousers ? meta.isPat[meta.idToIdx.get(trousers.id)!] === 1 : false;

  return {
    pieceCount,
    avgFormality,
    minF,
    maxF,
    formalitySpread,
    colorBoldness,
    patternIntensity,
    patternCount:
      (topPat ? 1 : 0) + (midPat ? 1 : 0) + (blzPat ? 1 : 0) + (outPat ? 1 : 0) + (trPat ? 1 : 0),
    hasRichTexture,
    recentPenalty,
    topPat,
    midPat,
    blzPat,
    outPat,
    trPat,
  };
}

function isEveningSmartDenim(tr: Garment): boolean {
  return (
    (tr.subcategory === "jeans" || tr.subcategory === "denim_skirt") &&
    tr.pattern === "solid" &&
    EVENING_SMART_DENIM_FAMILIES.has(tr.colorFamily)
  );
}

function isPlumBlazerInnerClash(blazer: Garment, inner: Garment): boolean {
  if (blazer.colorFamily !== "burgundy_plum") return false;
  if (inner.colorFamily === "navy") return true;
  return inner.colorFamily === "pink" && inner.oklch.C > 0.085;
}

interface ResolvedBucketItem {
  slotKey: number | bigint;
  topIdx: number;
  midIdx: number;
  blzIdx: number;
  outIdx: number;
  trIdx: number;
  shoeIdx: number;
  signatureHash: string;
}

function materializeWinner(
  ctx: SolveContext,
  item: ResolvedBucketItem,
  exactBuf: Int32Array,
  twinBuf: Int32Array
): ScoredOutfit {
  const { mode, weather, pack, meta, affinity } = ctx;
  const { indexedGarments, useBigIntKey } = meta;
  const baseTop = indexedGarments[item.topIdx];
  const midLayer = item.midIdx >= 0 ? indexedGarments[item.midIdx] : null;
  const blazer = item.blzIdx >= 0 ? indexedGarments[item.blzIdx] : null;
  const outerwear = item.outIdx >= 0 ? indexedGarments[item.outIdx] : null;
  const trousers = item.trIdx >= 0 ? indexedGarments[item.trIdx] : null;
  const footwear = indexedGarments[item.shoeIdx];
  const slots: OutfitSlots = { baseTop, midLayer, blazer, outerwear, trousers, footwear };
  const scalars = computeScalarsForSlots(ctx, slots);
  const tonalEval = pack.evaluateTonalColumnRule(slots);

  let pairSum = 0;
  if (ctx.tasteLearning) {
    let n = 0;
    if (affinity.hasAff[item.topIdx]) exactBuf[n++] = item.topIdx;
    if (item.midIdx >= 0 && affinity.hasAff[item.midIdx]) exactBuf[n++] = item.midIdx;
    if (item.blzIdx >= 0 && affinity.hasAff[item.blzIdx]) exactBuf[n++] = item.blzIdx;
    if (item.outIdx >= 0 && affinity.hasAff[item.outIdx]) exactBuf[n++] = item.outIdx;
    if (item.trIdx >= 0 && affinity.hasAff[item.trIdx]) exactBuf[n++] = item.trIdx;
    if (affinity.hasAff[item.shoeIdx]) exactBuf[n++] = item.shoeIdx;
    if (n >= 2) {
      insertionSortInt32(exactBuf, n);
      pairSum = affinity.sumSortedIndices(exactBuf, n);
    }
  }

  const whyItWorks: string[] = [];
  const cautions: string[] = [];

  // A. OKLCH Perceptual Color Harmony & Contrast (0..30)
  let colorScore = 21;
  const focalLayer = blazer || outerwear || midLayer || trousers || footwear;
  const lowerAnchor = trousers || baseTop;
  const shownTop = midLayer || baseTop;
  const deltaL = Math.round(Math.abs(shownTop.oklch.L - focalLayer.oklch.L) * 100) / 100;

  if (deltaL >= 0.35) {
    colorScore += 5;
    whyItWorks.push(
      `High perceptual contrast (ΔL ${deltaL.toFixed(2)}) between ${shownTop.primaryColor} and ${focalLayer.primaryColor} frames your look cleanly.`
    );
  } else if (deltaL >= 0.18) {
    colorScore += 3;
  }

  if (tonalEval.bonus > 0) {
    colorScore += tonalEval.bonus;
    if (tonalEval.why) whyItWorks.push(tonalEval.why);
  }

  if (
    blazer?.colorFamily === "burgundy_plum" &&
    blazer.pattern === "micro_houndstooth" &&
    baseTop.colorFamily === "white" &&
    lowerAnchor.colorFamily === "navy"
  ) {
    colorScore += 4;
    whyItWorks.push("Crisp white creates clean separation between your muted plum micro-houndstooth and deep navy trousers.");
  } else if (
    (outerwear?.pattern === "medium_houndstooth" ||
      (blazer?.pattern === "medium_houndstooth" && blazer.colorFamily === "multi")) &&
    baseTop.colorFamily === "green"
  ) {
    colorScore += 4;
    whyItWorks.push("Deep forest green acts as a rich British tailoring neutral against houndstooth.");
  } else if (
    blazer?.pattern === "medium_houndstooth" &&
    blazer.colorFamily === "multi" &&
    HOUNDSTOOTH_SHOWN_FAMILIES.has(shownTop.colorFamily)
  ) {
    colorScore += 4;
    const topLabel = shownTop.primaryColor
      ? shownTop.primaryColor[0].toUpperCase() + shownTop.primaryColor.slice(1)
      : shownTop.colorFamily.replace(/_/g, " ");
    whyItWorks.push(`${topLabel} balances the crisp black-and-white houndstooth cleanly.`);
  } else if (
    footwear.colorFamily === "black" &&
    BLACK_SHOE_ANCHOR_FAMILIES.has(lowerAnchor.colorFamily)
  ) {
    colorScore += 2;
  } else if (
    footwear.colorFamily === "brown" &&
    BROWN_SHOE_ANCHOR_FAMILIES.has(lowerAnchor.colorFamily)
  ) {
    colorScore += 3;
  }
  if (footwear.colorFamily === "brown" && lowerAnchor.colorFamily === "black") {
    colorScore -= 5;
  }
  if (mode === "evening_drinks") {
    const hasDarkAnchor =
      RICH_EVENING_FAMILIES.has(shownTop.colorFamily) ||
      Boolean(blazer) ||
      isEveningAnchorOuterwear(outerwear);
    if (hasDarkAnchor && (shownTop.oklch.L <= 0.5 || Boolean(blazer) || Boolean(outerwear))) {
      colorScore += 3.5;
      whyItWorks.push(
        "Rich evening palette and low-glare tonal depth suit dinner, cocktail bar, and night-out lighting."
      );
    } else if (shownTop.colorFamily === "light_blue" && !blazer && !outerwear && !midLayer) {
      colorScore -= 3.5;
    }
  }
  if (ctx.effectiveBoldness !== 0) {
    colorScore += Math.max(
      -3.5,
      Math.min(3.5, ctx.effectiveBoldness * (scalars.colorBoldness - 0.42) * 6.5)
    );
  }
  if (ctx.effectiveContrast !== 0) {
    colorScore += Math.max(
      -2.5,
      Math.min(2.5, ctx.effectiveContrast * (deltaL - 0.28) * 6.0)
    );
  }
  colorScore = Math.max(8, Math.min(30, colorScore));

  // B. Pattern & Texture Balance (0..15)
  let patternScore = 12;
  if (scalars.patternCount === 1) {
    patternScore = 15;
    whyItWorks.push("Single focal pattern anchored by calm solid textures.");
  } else if (scalars.patternCount === 0 && scalars.hasRichTexture) {
    patternScore = 14;
    whyItWorks.push("Tonal solids elevated by tactile weave depth.");
  }
  if (ctx.effectivePattern !== 0) {
    patternScore += Math.max(
      -2.5,
      Math.min(2.5, ctx.effectivePattern * (scalars.patternIntensity - 0.35) * 4.5)
    );
  }
  patternScore = Math.max(4, Math.min(15, patternScore));

  // C. 3-Slice Commute Thermal & Rain Fit (0..20)
  const outfitWarmthPoints = pack.computeOutfitWarmthPoints(slots, ctx.targetTemp);
  const warmthDiff = Math.abs(outfitWarmthPoints - ctx.idealWarmth);
  let weatherScore = Math.max(6, Math.round(20 - warmthDiff * 2.4));

  if (ctx.activeRainRisk) {
    const outerShell = outerwear || blazer;
    if (outerShell?.rainSafe) {
      weatherScore = Math.min(20, weatherScore + 2);
      whyItWorks.push(`Rain-ready outer layer and leather boots handle ${ctx.shortCity} shower risk.`);
    } else if (!outerShell || !outerShell.rainSafe) {
      weatherScore = Math.max(5, weatherScore - 3);
      cautions.push("Shower risk — carry an umbrella when wearing tailored wool/linen blazers without an overcoat.");
    }
  }

  // D. 21°C Heated Office Peelability Dual-Pass Score (0..15)
  let peelScore = 13;
  if (baseTop.subcategory === "t_shirt" && !midLayer && !blazer && mode !== "casual_weekend") {
    peelScore -= 6;
  }
  if (midLayer && midLayer.warmth >= 4 && ctx.officeTempC >= 21) {
    peelScore -= 2;
    cautions.push(`Chunky knit may run warm in a ${ctx.officeTempC}°C heated office.`);
  }
  if (baseTop.careLevel === "non_iron" || shownTop.careLevel === "low_crease") {
    peelScore = Math.min(15, peelScore + 2);
  }
  if (baseTop.laundryState === "needs_ironing" || baseTop.careLevel === "needs_iron") {
    cautions.push(`${baseTop.name} requires a quick press/steam.`);
  }
  if (trousers?.subcategory === "joggers_shorts" && weather.effectiveTempC < 16) {
    cautions.push("Warm-weather shorts styling — ideal for summer, travel, or warm sunny afternoons.");
  }

  // E. Silhouette, Hemline-to-Footwear & Layering Mechanics (0..10)
  const silEval = pack.scoreSilhouetteAndProportions(slots, mode);
  const mechScore = silEval.score;
  whyItWorks.push(...silEval.whys);
  cautions.push(...silEval.cautions);

  // F. Mode Alignment, Rotation Freshness & Learned Pairwise Taste (0..10)
  let tasteScore = 6.8;
  tasteScore -= Math.abs(scalars.avgFormality - ctx.targetFormality) * 1.8;

  const hasHighLowClash = scalars.minF <= 2 && scalars.maxF >= 4;
  if (ctx.effectiveCohesion > 0) {
    if (hasHighLowClash) {
      tasteScore -= Math.min(3.5, ctx.effectiveCohesion * scalars.formalitySpread * 1.4);
    } else {
      tasteScore += Math.min(0.9, ctx.effectiveCohesion * 0.8);
    }
  } else if (ctx.effectiveCohesion < 0 && hasHighLowClash) {
    tasteScore += Math.min(1.5, Math.abs(ctx.effectiveCohesion) * 1.4);
  }

  if (ctx.rolePairPenalties) {
    tasteScore -= computeInlineRolePairPenalty(slots, ctx.rolePairPenalties);
  }

  if (
    ctx.laneCalibrated &&
    Math.abs(scalars.avgFormality - ctx.targetFormality) <= 0.35 &&
    scalars.formalitySpread <= 1
  ) {
    whyItWorks.push("Aligned with your calibrated formality & colour taste weights.");
  }

  tasteScore -= scalars.recentPenalty;
  if (ctx.tasteLearning) {
    tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
  }

  const garmentIds: string[] = [baseTop.id];
  if (midLayer) garmentIds.push(midLayer.id);
  if (blazer) garmentIds.push(blazer.id);
  if (outerwear) garmentIds.push(outerwear.id);
  if (trousers) garmentIds.push(trousers.id);
  garmentIds.push(footwear.id);

  let verifiedLb: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null = null;
  if (ctx.intLookbookIndex.hasNonCanonicalLbHash) {
    const byHashMatch = ctx.lookbookIndex.byHash.get(item.signatureHash);
    if (byHashMatch) {
      verifiedLb = { entry: byHashMatch, matchType: "exact" };
    }
  }
  if (!verifiedLb) {
    verifiedLb = lookupVerifiedLookbookInt(
      ctx,
      useBigIntKey
        ? encodeSlotKeyBigInt(item.topIdx, item.midIdx, item.blzIdx, item.outIdx, item.trIdx, item.shoeIdx)
        : item.slotKey,
      item.topIdx,
      item.midIdx,
      item.blzIdx,
      item.outIdx,
      item.trIdx,
      item.shoeIdx,
      exactBuf,
      twinBuf
    );
  }

  const lookbookImage = verifiedLb?.entry.filePath || null;
  const lookbookMatchType = verifiedLb?.matchType || null;
  const lookbookId = verifiedLb?.entry.id || null;
  const lookbookVersion = verifiedLb?.entry.version || null;
  const lookbookRenderMeta = verifiedLb?.entry.renderMeta || null;

  if (lookbookImage) {
    tasteScore += 2.2;
  }
  tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

  const totalScore = Math.min(
    99,
    Math.round(colorScore + patternScore + weatherScore + peelScore + mechScore + tasteScore)
  );
  const peeledScore = Math.min(
    99,
    Math.round((colorScore + patternScore + peelScore * 1.8 + mechScore) * 1.18)
  );

  return {
    signatureHash: item.signatureHash,
    semanticKey: buildSemanticKey(slots),
    dayMode: mode,
    slots,
    garmentIds,
    totalScore,
    peeledScore,
    breakdown: {
      colorHarmony: Math.round(colorScore),
      patternBalance: Math.round(patternScore),
      weatherAndThermal: Math.round(weatherScore),
      officePeelability: Math.round(peelScore),
      silhouetteAndCollar: Math.round(mechScore),
      rotationAndTaste: Math.round(tasteScore),
      oklchDeltaL: deltaL,
    },
    whyItWorks: whyItWorks.slice(0, 3),
    cautions,
    lookbookImage,
    lookbookMatchType,
    lookbookId,
    lookbookVersion,
    lookbookRenderMeta,
  };
}

export function scoreOutfitCandidate(
  slots: OutfitSlots,
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  lockedIds: Set<string> = new Set(),
  archiveSignals?: ArchiveTasteSignals,
  twinMap?: Map<string, string>,
  allowPinFallback = false,
  preloadedConfig?: AppConfig
): ScoredOutfit | null {
  // generateRankedOutfits() evaluates thousands of candidates per solve. Calling loadConfig()
  // here re-stats config.json for every one of them (~65% of a cold solve in profiling), so
  // callers that already hold the config can pass it through instead.
  const cfg = preloadedConfig ?? loadConfig();
  const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
  const allPieces = [baseTop, midLayer, blazer, outerwear, trousers, footwear].filter(Boolean) as Garment[];
  const styleFeatures = extractOutfitStyleFeatures(allPieces);
  const tp = cfg.tasteProfile;
  const lane = resolveStyleLane(mode);
  const laneTp = tp?.lanes?.[lane];
  const useArchive = tp?.includeArchiveSignals !== false && Boolean(archiveSignals);
  const priors = useArchive ? archiveSignals!.archiveDerivedPriors : null;
  const lanePrior = useArchive ? archiveSignals!.lanePriors[lane] : null;
  const effectiveFormalityBias = laneTp?.calibrated
    ? laneTp.formalityBias
    : mode === "casual_weekend" || mode === "sharp_tailoring"
      ? 0
      : lanePrior?.formalityBias || 0;
  const effectiveCohesion = tp?.cohesionCalibrated
    ? tp.formalityCohesion
    : tp?.calibrated && tp.formalityCohesion !== 0
      ? tp.formalityCohesion
      : priors?.formalityCohesion || 0;
  const effectiveBoldness = laneTp?.calibrated
    ? laneTp.colorBoldness
    : tp?.colorBoldness
      ? tp.colorBoldness
      : lanePrior?.colorBoldness || 0;
  const effectiveContrast = laneTp?.calibrated
    ? laneTp.contrastPreference
    : tp?.contrastPreference
      ? tp.contrastPreference
      : lanePrior?.contrastPreference || 0;
  const effectivePattern = laneTp?.calibrated
    ? laneTp.patternAppetite
    : tp?.patternAppetite
      ? tp.patternAppetite
      : lanePrior?.patternAppetite || 0;

  for (const reqId of lockedIds) {
    if (!allPieces.some((p) => p.id === reqId)) return null;
  }

  // --- STYLE-PACK & HARD VETOES ---
  const pack = getStylePackStrategy(cfg.userProfile?.stylePack);
  const shortsPinned = trousers ? lockedIds.has(trousers.id) : false;
  if (trousers?.subcategory === "joggers_shorts") {
    if (blazer || outerwear) return null;
    if (!shortsPinned && (mode !== "casual_weekend" || weather.effectiveTempC < 17)) return null;
  }
  if (!pack.passesWarmWeatherOnePieceGate(slots, weather.effectiveTempC, lockedIds)) {
    return null;
  }

  if (trousers) {
    const isEveningSmartDenim =
      mode === "evening_drinks" &&
      (trousers.subcategory === "jeans" || trousers.subcategory === "denim_skirt") &&
      trousers.pattern === "solid" &&
      ["black", "charcoal", "navy", "grey", "mid_blue"].includes(trousers.colorFamily);

    if (
      mode !== "casual_weekend" &&
      !trousers.officeFriendly &&
      !isEveningSmartDenim &&
      !lockedIds.has(trousers.id)
    ) {
      return null;
    }
  }

  if (mode === "evening_drinks" && lockedIds.size === 0) {
    if (
      baseTop.subcategory === "graphic_tee" ||
      midLayer?.subcategory === "hoodie_sweatshirt" ||
      isEveningBlockedOuterwear(outerwear)
    ) {
      return null;
    }
  }

  if (
    mode !== "casual_weekend" &&
    !baseTop.officeFriendly &&
    !midLayer &&
    !outerwear &&
    !lockedIds.has(baseTop.id)
  ) {
    return null;
  }
  if (mode === "sharp_tailoring" && !pack.passesSharpTailoringGate(slots, styleFeatures, lockedIds)) {
    return null;
  }
  if (!pack.passesSleeveLayeringGate(slots)) {
    return null;
  }
  if (midLayer) {
    if (midLayer.id === baseTop.id) return null;
    if (midLayer.subcategory === "hoodie_sweatshirt" && blazer) return null;
    if (
      baseTop.category === "dress_jumpsuit" &&
      midLayer.subcategory === "hoodie_sweatshirt" &&
      mode !== "casual_weekend"
    ) {
      return null;
    }
    if (
      baseTop.subcategory === "pique_polo" ||
      baseTop.subcategory === "overshirt" ||
      baseTop.subcategory === "knit_polo"
    ) {
      return null;
    }
    if (midLayer.subcategory === "knit_polo" && baseTop.category === "shirt") return null;
  }
  if (midLayer && blazer && midLayer.warmth >= 4) return null;

  // Don't pair sporty nylon bombers/windbreakers directly over formal dress shirts in office modes (tailored gilets ARE allowed!)
  if (
    outerwear &&
    !midLayer &&
    !blazer &&
    baseTop.subcategory === "dress_shirt" &&
    outerwear.formality <= 2 &&
    outerwear.subcategory !== "gilet" &&
    mode !== "casual_weekend"
  ) {
    return null;
  }
  if (isCuffedCargoVsBootsVeto(trousers, footwear)) return null;

  // Hard Colour Clash Blocks
  const hasPlum = allPieces.some((p) => p.colorFamily === "burgundy_plum");
  const hasGreen = allPieces.some((p) => p.colorFamily === "green" || p.colorFamily === "olive");
  if (hasPlum && hasGreen) return null;

  if (blazer?.colorFamily === "burgundy_plum") {
    const visibleInner = midLayer || baseTop;
    if (visibleInner.colorFamily === "navy") return null;
    if (visibleInner.colorFamily === "pink" && visibleInner.oklch.C > 0.085) return null;
  }
  if (
    isGreenBlazerVividPinkVeto(blazer, baseTop) ||
    (midLayer && isGreenBlazerVividPinkVeto(blazer, midLayer))
  ) {
    return null;
  }

  const tonalEval = pack.evaluateTonalColumnRule(slots);
  if (tonalEval.veto) return null;
  if (isMismatchedSuitTrousersVeto(blazer, trousers)) {
    return null;
  }

  // Pattern Clash Blocks
  const topPat = isPatterned(baseTop);
  const midPat = isPatterned(midLayer);
  const blzPat = isPatterned(blazer);
  const outPat = isPatterned(outerwear);
  const trPat = isPatterned(trousers);

  if (topPat && midPat) return null;
  if ((topPat || midPat) && blzPat) return null;
  if ((topPat || midPat) && trPat) return null;
  if (blzPat && trPat) return null;
  if (blzPat && outPat && blazer?.pattern !== "micro_houndstooth") return null;
  if (baseTop.pattern === "bold_stripe" && outPat) return null;

  // Rain & Suede Commute Shield (Evening mode checks evening return rain window specifically)
  const eveningRainRisk =
    (weather.eveningReturn?.rainProbPct ?? 0) >= 45 || (weather.eveningReturn?.rainMm ?? 0) >= 0.5;
  const activeRainRisk =
    mode === "evening_drinks" ? weather.commuteRainRisk && eveningRainRisk : weather.commuteRainRisk;

  if (
    activeRainRisk &&
    cfg.careBudgets.footwear?.blockSuedeInRain !== false &&
    footwear.suede &&
    !allowPinFallback
  ) {
    return null;
  }
  if (!pack.passesDelicateHemRainGate(slots, activeRainRisk, lockedIds)) {
    return null;
  }

  const whyItWorks: string[] = [];
  const cautions: string[] = [];

  // A. OKLCH Perceptual Color Harmony & Contrast (0..30)
  let colorScore = 21;
  const focalLayer = blazer || outerwear || midLayer || trousers || footwear;
  const lowerAnchor = trousers || baseTop;
  const shownTop = midLayer || baseTop;
  const deltaL = Math.round(Math.abs(shownTop.oklch.L - focalLayer.oklch.L) * 100) / 100;

  if (deltaL >= 0.35) {
    colorScore += 5;
    whyItWorks.push(
      `High perceptual contrast (ΔL ${deltaL.toFixed(2)}) between ${shownTop.primaryColor} and ${focalLayer.primaryColor} frames your look cleanly.`
    );
  } else if (deltaL >= 0.18) {
    colorScore += 3;
  }

  if (tonalEval.bonus > 0) {
    colorScore += tonalEval.bonus;
    if (tonalEval.why) whyItWorks.push(tonalEval.why);
  }

  if (
    blazer?.colorFamily === "burgundy_plum" &&
    blazer.pattern === "micro_houndstooth" &&
    baseTop.colorFamily === "white" &&
    lowerAnchor.colorFamily === "navy"
  ) {
    colorScore += 4;
    whyItWorks.push("Crisp white creates clean separation between your muted plum micro-houndstooth and deep navy trousers.");
  } else if (
    (outerwear?.pattern === "medium_houndstooth" ||
      (blazer?.pattern === "medium_houndstooth" && blazer.colorFamily === "multi")) &&
    baseTop.colorFamily === "green"
  ) {
    colorScore += 4;
    whyItWorks.push("Deep forest green acts as a rich British tailoring neutral against houndstooth.");
  } else if (
    blazer?.pattern === "medium_houndstooth" &&
    blazer.colorFamily === "multi" &&
    ["black", "white", "pink", "mid_blue", "light_blue", "charcoal"].includes(shownTop.colorFamily)
  ) {
    colorScore += 4;
    const topLabel = shownTop.primaryColor
      ? shownTop.primaryColor[0].toUpperCase() + shownTop.primaryColor.slice(1)
      : shownTop.colorFamily.replace(/_/g, " ");
    whyItWorks.push(`${topLabel} balances the crisp black-and-white houndstooth cleanly.`);
  } else if (
    footwear.colorFamily === "black" &&
    ["charcoal", "black", "navy", "grey"].includes(lowerAnchor.colorFamily)
  ) {
    colorScore += 2;
  } else if (
    footwear.colorFamily === "brown" &&
    ["grey", "navy", "cream_stone", "olive", "brown", "tan_camel"].includes(lowerAnchor.colorFamily)
  ) {
    colorScore += 3;
  }
  if (footwear.colorFamily === "brown" && lowerAnchor.colorFamily === "black") {
    colorScore -= 5;
  }
  if (mode === "evening_drinks") {
    const richEveningFamilies = ["black", "charcoal", "burgundy_plum", "navy", "green", "brown"];
    const hasDarkAnchor =
      richEveningFamilies.includes(shownTop.colorFamily) ||
      Boolean(blazer) ||
      isEveningAnchorOuterwear(outerwear);
    if (hasDarkAnchor && (shownTop.oklch.L <= 0.5 || Boolean(blazer) || Boolean(outerwear))) {
      colorScore += 3.5;
      whyItWorks.push(
        "Rich evening palette and low-glare tonal depth suit dinner, cocktail bar, and night-out lighting."
      );
    } else if (shownTop.colorFamily === "light_blue" && !blazer && !outerwear && !midLayer) {
      colorScore -= 3.5;
    }
  }
  if (effectiveBoldness !== 0) {
    colorScore += Math.max(
      -3.5,
      Math.min(3.5, effectiveBoldness * (styleFeatures.colorBoldness - 0.42) * 6.5)
    );
  }
  if (effectiveContrast !== 0) {
    colorScore += Math.max(
      -2.5,
      Math.min(2.5, effectiveContrast * (deltaL - 0.28) * 6.0)
    );
  }
  colorScore = Math.max(8, Math.min(30, colorScore));

  // B. Pattern & Texture Balance (0..15)
  let patternScore = 12;
  const patternCount = [topPat, midPat, blzPat, outPat, trPat].filter(Boolean).length;
  const hasRichTexture = allPieces.some(
    (p) => p.pattern === "textured_weave" || p.fabric === "wool_flannel" || p.fabric === "oxford_cotton"
  );
  if (patternCount === 1) {
    patternScore = 15;
    whyItWorks.push("Single focal pattern anchored by calm solid textures.");
  } else if (patternCount === 0 && hasRichTexture) {
    patternScore = 14;
    whyItWorks.push("Tonal solids elevated by tactile weave depth.");
  }
  if (effectivePattern !== 0) {
    patternScore += Math.max(
      -2.5,
      Math.min(2.5, effectivePattern * (styleFeatures.patternIntensity - 0.35) * 4.5)
    );
  }
  patternScore = Math.max(4, Math.min(15, patternScore));

  // C. 3-Slice Commute Thermal & Rain Fit (0..20)
  const shortCity = getShortCityName(cfg.location.city);
  const sliceTemp =
    mode === "evening_drinks"
      ? (weather.eveningReturn?.feelsLikeC ?? weather.effectiveTempC)
      : weather.effectiveTempC;
  const targetTemp = sliceTemp - cfg.location.thermalOffsetC;
  const outfitWarmthPoints = pack.computeOutfitWarmthPoints(slots, targetTemp);

  const idealWarmth =
    targetTemp <= 4 ? 10.5 : targetTemp <= 8 ? 8.2 : targetTemp <= 12 ? 6.6 : targetTemp <= 16 ? 5.2 : 3.8;
  const warmthDiff = Math.abs(outfitWarmthPoints - idealWarmth);
  let weatherScore = Math.max(6, Math.round(20 - warmthDiff * 2.4));

  if (activeRainRisk) {
    const outerShell = outerwear || blazer;
    if (outerShell?.rainSafe) {
      weatherScore = Math.min(20, weatherScore + 2);
      whyItWorks.push(`Rain-ready outer layer and leather boots handle ${shortCity} shower risk.`);
    } else if (!outerShell || !outerShell.rainSafe) {
      weatherScore = Math.max(5, weatherScore - 3);
      cautions.push("Shower risk — carry an umbrella when wearing tailored wool/linen blazers without an overcoat.");
    }
  }

  // D. 21°C Heated Office Peelability Dual-Pass Score (0..15)
  let peelScore = 13;
  if (baseTop.subcategory === "t_shirt" && !midLayer && !blazer && mode !== "casual_weekend") {
    peelScore -= 6;
  }
  if (midLayer && midLayer.warmth >= 4 && cfg.location.officeTempC >= 21) {
    peelScore -= 2;
    cautions.push(`Chunky knit may run warm in a ${cfg.location.officeTempC}°C heated office.`);
  }
  if (baseTop.careLevel === "non_iron" || shownTop.careLevel === "low_crease") {
    peelScore = Math.min(15, peelScore + 2);
  }
  if (baseTop.laundryState === "needs_ironing" || baseTop.careLevel === "needs_iron") {
    cautions.push(`${baseTop.name} requires a quick press/steam.`);
  }
  if (trousers?.subcategory === "joggers_shorts" && weather.effectiveTempC < 16) {
    cautions.push("Warm-weather shorts styling — ideal for summer, travel, or warm sunny afternoons.");
  }

  // E. Silhouette, Hemline-to-Footwear & Layering Mechanics (0..10)
  const silEval = pack.scoreSilhouetteAndProportions(slots, mode);
  const mechScore = silEval.score;
  whyItWorks.push(...silEval.whys);
  cautions.push(...silEval.cautions);

  // F. Mode Alignment, Rotation Freshness & Learned Pairwise Taste (0..10)
  let tasteScore = 6.8;
  const avgFormality = styleFeatures.avgFormality;
  const baseTargetFormality =
    mode === "sharp_tailoring"
      ? 4.1
      : mode === "office_smart"
        ? 3.4
        : mode === "zero_iron_rush"
          ? 3.3
          : mode === "evening_drinks"
            ? 3.6
            : 2.2;
  const targetFormality = Math.max(
    1.5,
    Math.min(4.6, baseTargetFormality + effectiveFormalityBias * 0.40)
  );
  tasteScore -= Math.abs(avgFormality - targetFormality) * 1.8;

  const hasHighLowClash =
    styleFeatures.minFormality <= 2 && styleFeatures.maxFormality >= 4;
  if (effectiveCohesion > 0) {
    if (hasHighLowClash) {
      tasteScore -= Math.min(3.5, effectiveCohesion * styleFeatures.formalitySpread * 1.4);
    } else {
      tasteScore += Math.min(0.9, effectiveCohesion * 0.8);
    }
  } else if (effectiveCohesion < 0 && hasHighLowClash) {
    tasteScore += Math.min(1.5, Math.abs(effectiveCohesion) * 1.4);
  }

  if (
    useArchive &&
    archiveSignals!.rolePairPenalties.size > 0 &&
    styleFeatures.rolePairKeys.length > 0
  ) {
    let maxPairPenalty = 0;
    for (const key of styleFeatures.rolePairKeys) {
      const p = archiveSignals!.rolePairPenalties.get(key) || 0;
      if (p > maxPairPenalty) maxPairPenalty = p;
    }
    tasteScore -= maxPairPenalty;
  }

  if (laneTp?.calibrated && Math.abs(avgFormality - targetFormality) <= 0.35 && styleFeatures.formalitySpread <= 1) {
    whyItWorks.push("Aligned with your calibrated formality & colour taste weights.");
  }

  const recentPenalty = allPieces.reduce((acc, p) => {
    if (!p.lastWornAt) return acc;
    const daysAgo = (Date.now() - new Date(p.lastWornAt).getTime()) / (86400 * 1000);
    return daysAgo < 2 ? acc + 1.2 : daysAgo < 4 ? acc + 0.4 : acc;
  }, 0);
  tasteScore -= recentPenalty;

  if (cfg.features.tasteLearning && affinityMap.size > 0) {
    const ids = allPieces.map((p) => p.id).sort();
    let pairSum = 0;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        pairSum += affinityMap.get(`${ids[i]}::${ids[j]}`) || 0;
      }
    }
    tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
  }

  const signatureHash = computeOutfitHash(slots);
  const semanticKey = buildSemanticKey(slots);
  const garmentIds = allPieces.map((p) => p.id);

  const verifiedLb = findVerifiedLookbook(garmentIds, signatureHash, lookbooks, twinMap);
  const lookbookImage = verifiedLb?.entry.filePath || null;
  const lookbookMatchType = verifiedLb?.matchType || null;
  const lookbookId = verifiedLb?.entry.id || null;
  const lookbookVersion = verifiedLb?.entry.version || null;
  const lookbookRenderMeta = verifiedLb?.entry.renderMeta || null;

  if (lookbookImage) {
    tasteScore += 2.2;
  }
  tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

  const totalScore = Math.min(
    99,
    Math.round(colorScore + patternScore + weatherScore + peelScore + mechScore + tasteScore)
  );
  const peeledScore = Math.min(99, Math.round((colorScore + patternScore + peelScore * 1.8 + mechScore) * 1.18));

  return {
    signatureHash,
    semanticKey,
    dayMode: mode,
    slots,
    garmentIds,
    totalScore,
    peeledScore,
    breakdown: {
      colorHarmony: Math.round(colorScore),
      patternBalance: Math.round(patternScore),
      weatherAndThermal: Math.round(weatherScore),
      officePeelability: Math.round(peelScore),
      silhouetteAndCollar: Math.round(mechScore),
      rotationAndTaste: Math.round(tasteScore),
      oklchDeltaL: deltaL,
    },
    whyItWorks: whyItWorks.slice(0, 3),
    cautions,
    lookbookImage,
    lookbookMatchType,
    lookbookId,
    lookbookVersion,
    lookbookRenderMeta,
  };
}

function assignSlotsFromResolvedGarments(resolved: Garment[]): OutfitSlots | null {
  const trousers = resolved.find((g) => isBottomGarment(g)) || null;
  const onePiece = resolved.find((g) => g.category === "dress_jumpsuit") || null;
  const footwear = resolved.find((g) => g.category === "footwear");
  if ((!trousers && !onePiece) || !footwear) return null;

  const blazer = resolved.find((g) => isBlazerGarment(g)) || null;
  const outerwear =
    resolved.find(
      (g) => g.category === "outerwear" || g.subcategory === "overshirt"
    ) || null;

  if (onePiece && !trousers) {
    const extraMid =
      resolved.find(
        (g) =>
          g.id !== onePiece.id &&
          g.id !== footwear.id &&
          g.id !== blazer?.id &&
          g.id !== outerwear?.id
      ) || null;
    return { baseTop: onePiece, midLayer: extraMid, blazer, outerwear, trousers: null, footwear };
  }
  if (!trousers) return null;

  // Determine baseTop and optional midLayer (including waistcoat layers) among remaining upper-body garments
  const uppers = resolved.filter(
    (g) =>
      g.id !== trousers.id &&
      g.id !== footwear.id &&
      g.id !== blazer?.id &&
      g.id !== outerwear?.id
  );

  if (uppers.length === 0) return null;

  let baseTop: Garment;
  let midLayer: Garment | null = null;

  if (uppers.length === 1) {
    baseTop = uppers[0];
  } else {
    const shirtOrTee = uppers.find((u) => u.category === "shirt" || u.category === "polo_tee") || uppers[0];
    const knit = uppers.find((u) => u.id !== shirtOrTee.id) || null;
    baseTop = shirtOrTee;
    midLayer = knit;
  }

  return { baseTop, midLayer, blazer, outerwear, trousers, footwear };
}

/**
 * Reconstruct exact OutfitSlots from a pre-baked LookbookEntry (substituting a clean visual twin
 * if a white shirt/tee in the lookbook is currently in the hamper!).
 */
function reconstructSlotsFromLookbook(
  lb: LookbookEntry,
  eligibleById: Map<string, Garment>,
  eligiblePool: Garment[],
  twinMap?: Map<string, string>
): OutfitSlots | null {
  const resolved: Garment[] = [];
  for (const rawId of lb.garmentIds) {
    let g = eligibleById.get(rawId);
    if (!g) {
      // Check if an identical clean visual twin is available in the pool
      g = eligiblePool.find((cand) => areVisualTwins(rawId, cand.id, twinMap));
    }
    if (!g) return null;
    resolved.push(g);
  }

  return assignSlotsFromResolvedGarments(resolved);
}

const EMPTY_INT32_ARRAY = new Int32Array(0);

interface BucketStore {
  useBigIntKey: boolean;
  numBucketBufs: Array<Float64Array | null>;
  numBucketLens: Int32Array;
  bigBuckets: Array<bigint[] | null>;
}

interface Step2RolePenalties {
  useArchivePen: boolean;
  penOuterCasBoot: number;
  penMidPatchDress: number;
  penShortPatBoot: number;
  penTopCasTr: number;
  penKnitCasSnk: number;
  penTrGraphic: number;
}

interface Step2TrMeta {
  id: string;
  idx: number;
  tw: number;
  colorFamily: ColorFamily;
  fabric: string;
  oklchL: number;
  warmth07: number;
  fitCode: number;
  suitGroup: string | null;
  isBlackAnchor: boolean;
  isBrownAnchor: boolean;
  isBlack: boolean;
  isNavy: boolean;
  isMidi: boolean;
  isMini: boolean;
  isWomensTrousers: boolean;
  pat: boolean;
  patScore: number;
  accent: number;
  richTex: boolean;
  plum: boolean;
  green: boolean;
  f: number;
  c: number;
  recent: number;
  inLb: boolean;
  isShorts: boolean;
  isSkirt: boolean;
  isSlimCargo: boolean;
  isGraphic: boolean;
  isDelicateMaxiHemBlocked: boolean;
}

interface Step2ShoeMeta {
  id: string;
  idx: number;
  tw: number;
  patScore: number;
  accent: number;
  richTex: boolean;
  plum: boolean;
  green: boolean;
  f: number;
  c: number;
  recent: number;
  inLb: boolean;
  isChelsea: boolean;
  isBlack: boolean;
  isBrown: boolean;
  isClosedBoot: boolean;
  isElevatedWomens: boolean;
  isHighTopSnk: boolean;
  isMiniPartner: boolean;
  isEveWomensShoe: boolean;
  isUnisexWidePartner: boolean;
}

interface ValidUpperPair {
  tIdx: number;
  mIdx: number;
  bIdx: number;
  oIdx: number;
  tTw: number;
  mTw: number;
  bTw: number;
  oTw: number;
  shownTopIdx: number;
  shownTopL: number;
  shownTopFamily: ColorFamily;
  shownTopFabric: string;
  hasUpperFocal: boolean;
  upperFocalL: number;
  hasLayerBlzOrOut: boolean;
  hasUpperPatBeforeTr: boolean;
  hasBlzPlumHoundstooth: boolean;
  greenOrMultiHoundstoothBonus: boolean;
  eveningAdj: number;
  baseRolePenMidPatch: number;
  canMenswearTonalVeto: boolean;
  canLuxuryColumn: boolean;
  hasFormalOuter4: boolean;
  blzSuitGroup: string | null;
  blzColorFamily: ColorFamily | null;
  layerShapeBit: number;
  lbLenBit: number;
  upperLbPossible: boolean;
  outRainSafe: boolean;
  upperPatCount: number;
  upperPatMax: number;
  upperPatSum: number;
  upperFormalitySum: number;
  upperMinF: number;
  upperMaxF: number;
  upperChromaSum: number;
  upperMaxC: number;
  upperAccentCount: number;
  upperPieceCount: number;
  upperRecentPenalty: number;
  upperHasRichTex: boolean;
  upperHasPlum: boolean;
  upperHasGreen: boolean;
  upperAffIndices: Int32Array;
  upperAffSum: number;
  peelScore: number;
  baseWarmthUpper: number;
  rainShellSafe: boolean;
  slotKeyNumPrefix: number;
  slotKeyBigPrefix: bigint;
  upperBaseMech: number;
  upperHasBlazerSuit: boolean;
  rpOuterCasual: boolean;
  rpMidCasual: boolean;
  rpBaseShortPatShirt: boolean;
  rpBaseCasual: boolean;
  sharpSatisfied: boolean;
  unmatchedAmbigLocks: string[];
}

function encodeFitSilhouetteCode(fit: string): number {
  if (fit === "boot_friendly_straight_wide") return 1;
  if (fit === "regular_tailored") return 2;
  if (fit === "slim_tapered") return 3;
  if (fit === "relaxed_casual") return 4;
  return 0;
}

function pushToBucketStore(
  store: BucketStore,
  prioritizeLb: boolean,
  slotKey: number | bigint,
  totalScore: number,
  lbMatch: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null
): void {
  const clampedScore = totalScore < 0 ? 0 : totalScore > 99 ? 99 : totalScore;
  const bIdx =
    (prioritizeLb && lbMatch !== null ? 200 : 0) +
    clampedScore * 2 +
    (lbMatch !== null && lbMatch.matchType === "exact" ? 1 : 0);
  if (store.useBigIntKey) {
    let arr = store.bigBuckets[bIdx];
    if (arr === null) {
      arr = [slotKey as bigint];
      store.bigBuckets[bIdx] = arr;
    } else {
      arr.push(slotKey as bigint);
    }
    return;
  }
  const len = store.numBucketLens[bIdx];
  let buf = store.numBucketBufs[bIdx];
  if (buf === null) {
    buf = new Float64Array(64);
    store.numBucketBufs[bIdx] = buf;
  } else if (len === buf.length) {
    const next = new Float64Array(len << 1);
    next.set(buf);
    store.numBucketBufs[bIdx] = next;
    buf = next;
  }
  buf[len] = slotKey as number;
  store.numBucketLens[bIdx] = len + 1;
}

function evaluateStep1Lookbooks(
  ctx: SolveContext,
  lookbooks: LookbookEntry[],
  poolById: Map<string, Garment>,
  pool: Garment[],
  twinMap: Map<string, string>,
  lockedSet: Set<string>,
  mode: DayMode,
  weather: DailyForecastSummary,
  allowPinFallback: boolean,
  store: BucketStore,
  seenStep1SlotKeys: Set<number | bigint>,
  step1TopTrShape: Uint8Array | null,
  step1DressShape: Uint8Array | null,
  scratchAff: Int32Array,
  scratchExact: Int32Array,
  scratchTwin: Int32Array
): void {
  const { meta, affinity, pack, intLookbookIndex } = ctx;
  const { idToIdx, indexedGarments, useBigIntKey } = meta;
  const { hasNonCanonicalLbHash } = intLookbookIndex;
  const M = indexedGarments.length;
  const hasAff = affinity.hasAff;
  const packId = pack.id;
  const useArchivePen = ctx.rolePairPenalties !== null;
  const rolePen = ctx.rolePairPenalties;
  const effBold = ctx.effectiveBoldness;
  const effContrast = ctx.effectiveContrast;
  const effPattern = ctx.effectivePattern;
  const effCohesion = ctx.effectiveCohesion;
  const targetF = ctx.targetFormality;
  const targetTemp = ctx.targetTemp;
  const idealWarmth = ctx.idealWarmth;
  const activeRain = ctx.activeRainRisk;
  const officeTempC = ctx.officeTempC;
  const tasteLearning = ctx.tasteLearning;
  const prioritizeLb = ctx.prioritizeLookbooks;

  for (const lb of lookbooks) {
    const slots = reconstructSlotsFromLookbook(lb, poolById, pool, twinMap);
    if (!slots) continue;
    const { baseTop, midLayer, blazer, outerwear, trousers, footwear } = slots;
    if (lockedSet.size > 0) {
      let missingLock = false;
      for (const lid of lockedSet) {
        if (
          baseTop.id !== lid &&
          midLayer?.id !== lid &&
          blazer?.id !== lid &&
          outerwear?.id !== lid &&
          trousers?.id !== lid &&
          footwear.id !== lid
        ) {
          missingLock = true;
          break;
        }
      }
      if (missingLock) continue;
    }

    const tIdx = idToIdx.get(baseTop.id)!;
    const mIdx = midLayer ? idToIdx.get(midLayer.id)! : -1;
    const bIdx = blazer ? idToIdx.get(blazer.id)! : -1;
    const oIdx = outerwear ? idToIdx.get(outerwear.id)! : -1;
    const trIdx = trousers ? idToIdx.get(trousers.id)! : -1;
    const fIdx = idToIdx.get(footwear.id)!;
    const slotKey = useBigIntKey
      ? encodeSlotKeyBigInt(tIdx, mIdx, bIdx, oIdx, trIdx, fIdx)
      : encodeSlotKeyNumber(tIdx, mIdx, bIdx, oIdx, trIdx, fIdx);
    if (seenStep1SlotKeys.has(slotKey)) continue;
    seenStep1SlotKeys.add(slotKey);
    const shapeBit = 1 << ((mIdx >= 0 ? 1 : 0) | (bIdx >= 0 ? 2 : 0) | (oIdx >= 0 ? 4 : 0));
    if (trIdx >= 0) {
      if (step1TopTrShape) step1TopTrShape[tIdx * M + trIdx] |= shapeBit;
    } else if (step1DressShape) {
      step1DressShape[tIdx] |= shapeBit;
    }

    const shortsPinned = trousers ? lockedSet.has(trousers.id) : false;
    if (trousers?.subcategory === "joggers_shorts") {
      if (blazer || outerwear) continue;
      if (!shortsPinned && (mode !== "casual_weekend" || weather.effectiveTempC < 17)) continue;
    }
    if (!pack.passesWarmWeatherOnePieceGate(slots, weather.effectiveTempC, lockedSet)) continue;
    if (trousers) {
      if (
        mode !== "casual_weekend" &&
        !trousers.officeFriendly &&
        !(mode === "evening_drinks" && isEveningSmartDenim(trousers)) &&
        !lockedSet.has(trousers.id)
      ) {
        continue;
      }
    }
    if (mode === "evening_drinks" && lockedSet.size === 0) {
      if (
        baseTop.subcategory === "graphic_tee" ||
        midLayer?.subcategory === "hoodie_sweatshirt" ||
        isEveningBlockedOuterwear(outerwear)
      ) {
        continue;
      }
    }
    if (
      mode !== "casual_weekend" &&
      !baseTop.officeFriendly &&
      !midLayer &&
      !outerwear &&
      !lockedSet.has(baseTop.id)
    ) {
      continue;
    }
    const scalars = computeScalarsForSlots(ctx, slots);
    if (mode === "sharp_tailoring") {
      if (!pack.passesSharpTailoringGate(slots, { avgFormality: scalars.avgFormality } as OutfitStyleFeatures, lockedSet)) {
        continue;
      }
    }
    if (!pack.passesSleeveLayeringGate(slots)) continue;
    if (midLayer) {
      if (midLayer.id === baseTop.id) continue;
      if (midLayer.subcategory === "hoodie_sweatshirt" && blazer) continue;
      if (
        baseTop.category === "dress_jumpsuit" &&
        midLayer.subcategory === "hoodie_sweatshirt" &&
        mode !== "casual_weekend"
      ) {
        continue;
      }
      if (
        baseTop.subcategory === "pique_polo" ||
        baseTop.subcategory === "overshirt" ||
        baseTop.subcategory === "knit_polo"
      ) {
        continue;
      }
      if (midLayer.subcategory === "knit_polo" && baseTop.category === "shirt") continue;
    }
    if (midLayer && blazer && midLayer.warmth >= 4) continue;
    if (
      outerwear &&
      !midLayer &&
      !blazer &&
      baseTop.subcategory === "dress_shirt" &&
      outerwear.formality <= 2 &&
      outerwear.subcategory !== "gilet" &&
      mode !== "casual_weekend"
    ) {
      continue;
    }
    if (isCuffedCargoVsBootsVeto(trousers, footwear)) continue;
    const hasPlum =
      meta.isPlum[tIdx] ||
      (mIdx >= 0 && meta.isPlum[mIdx]) ||
      (bIdx >= 0 && meta.isPlum[bIdx]) ||
      (oIdx >= 0 && meta.isPlum[oIdx]) ||
      (trIdx >= 0 && meta.isPlum[trIdx]) ||
      meta.isPlum[fIdx];
    const hasGreen =
      meta.isGreen[tIdx] ||
      (mIdx >= 0 && meta.isGreen[mIdx]) ||
      (bIdx >= 0 && meta.isGreen[bIdx]) ||
      (oIdx >= 0 && meta.isGreen[oIdx]) ||
      (trIdx >= 0 && meta.isGreen[trIdx]) ||
      meta.isGreen[fIdx];
    if (hasPlum && hasGreen) continue;
    if (blazer && isPlumBlazerInnerClash(blazer, midLayer || baseTop)) continue;
    if (
      isGreenBlazerVividPinkVeto(blazer, baseTop) ||
      (midLayer && isGreenBlazerVividPinkVeto(blazer, midLayer))
    ) {
      continue;
    }
    const tonalEval = pack.evaluateTonalColumnRule(slots);
    if (tonalEval.veto) continue;
    if (isMismatchedSuitTrousersVeto(blazer, trousers)) continue;
    if (scalars.topPat && scalars.midPat) continue;
    if ((scalars.topPat || scalars.midPat) && scalars.blzPat) continue;
    if ((scalars.topPat || scalars.midPat) && scalars.trPat) continue;
    if (scalars.blzPat && scalars.trPat) continue;
    if (scalars.blzPat && scalars.outPat && blazer?.pattern !== "micro_houndstooth") continue;
    if (baseTop.pattern === "bold_stripe" && scalars.outPat) continue;
    if (activeRain && ctx.blockSuedeInRain && footwear.suede && !(allowPinFallback && lockedSet.has(footwear.id))) {
      continue;
    }
    if (!pack.passesDelicateHemRainGate(slots, activeRain, lockedSet)) continue;

    let pairSum = 0;
    if (tasteLearning) {
      let n = 0;
      if (hasAff[tIdx]) scratchAff[n++] = tIdx;
      if (mIdx >= 0 && hasAff[mIdx]) scratchAff[n++] = mIdx;
      if (bIdx >= 0 && hasAff[bIdx]) scratchAff[n++] = bIdx;
      if (oIdx >= 0 && hasAff[oIdx]) scratchAff[n++] = oIdx;
      if (trIdx >= 0 && hasAff[trIdx]) scratchAff[n++] = trIdx;
      if (hasAff[fIdx]) scratchAff[n++] = fIdx;
      if (n >= 2) {
        insertionSortInt32(scratchAff, n);
        pairSum = affinity.sumSortedIndices(scratchAff, n);
      }
    }

    const focalLayer = blazer || outerwear || midLayer || trousers || footwear;
    const lowerAnchor = trousers || baseTop;
    const shownTop = midLayer || baseTop;
    const deltaL = Math.round(Math.abs(shownTop.oklch.L - focalLayer.oklch.L) * 100) / 100;
    let colorScore = 21 + (deltaL >= 0.35 ? 5 : deltaL >= 0.18 ? 3 : 0) + tonalEval.bonus;
    if (
      blazer?.colorFamily === "burgundy_plum" &&
      blazer.pattern === "micro_houndstooth" &&
      baseTop.colorFamily === "white" &&
      lowerAnchor.colorFamily === "navy"
    ) {
      colorScore += 4;
    } else if (
      (outerwear?.pattern === "medium_houndstooth" ||
        (blazer?.pattern === "medium_houndstooth" && blazer.colorFamily === "multi")) &&
      baseTop.colorFamily === "green"
    ) {
      colorScore += 4;
    } else if (
      blazer?.pattern === "medium_houndstooth" &&
      blazer.colorFamily === "multi" &&
      HOUNDSTOOTH_SHOWN_FAMILIES.has(shownTop.colorFamily)
    ) {
      colorScore += 4;
    } else if (
      footwear.colorFamily === "black" &&
      BLACK_SHOE_ANCHOR_FAMILIES.has(lowerAnchor.colorFamily)
    ) {
      colorScore += 2;
    } else if (
      footwear.colorFamily === "brown" &&
      BROWN_SHOE_ANCHOR_FAMILIES.has(lowerAnchor.colorFamily)
    ) {
      colorScore += 3;
    }
    if (footwear.colorFamily === "brown" && lowerAnchor.colorFamily === "black") colorScore -= 5;
    if (mode === "evening_drinks") {
      const hasDarkAnchor =
        RICH_EVENING_FAMILIES.has(shownTop.colorFamily) ||
        Boolean(blazer) ||
        isEveningAnchorOuterwear(outerwear);
      if (hasDarkAnchor && (shownTop.oklch.L <= 0.5 || Boolean(blazer) || Boolean(outerwear))) {
        colorScore += 3.5;
      } else if (shownTop.colorFamily === "light_blue" && !blazer && !outerwear && !midLayer) {
        colorScore -= 3.5;
      }
    }
    if (effBold !== 0) {
      colorScore += Math.max(-3.5, Math.min(3.5, effBold * (scalars.colorBoldness - 0.42) * 6.5));
    }
    if (effContrast !== 0) {
      colorScore += Math.max(-2.5, Math.min(2.5, effContrast * (deltaL - 0.28) * 6.0));
    }
    colorScore = Math.max(8, Math.min(30, colorScore));

    let patternScore =
      scalars.patternCount === 1 ? 15 : scalars.patternCount === 0 && scalars.hasRichTexture ? 14 : 12;
    if (effPattern !== 0) {
      patternScore += Math.max(-2.5, Math.min(2.5, effPattern * (scalars.patternIntensity - 0.35) * 4.5));
    }
    patternScore = Math.max(4, Math.min(15, patternScore));

    const warmthPts = pack.computeOutfitWarmthPoints(slots, targetTemp);
    let weatherScore = Math.max(6, Math.round(20 - Math.abs(warmthPts - idealWarmth) * 2.4));
    if (activeRain) {
      const outerShell = outerwear || blazer;
      weatherScore = outerShell?.rainSafe ? Math.min(20, weatherScore + 2) : Math.max(5, weatherScore - 3);
    }

    let peelScore = 13;
    if (baseTop.subcategory === "t_shirt" && !midLayer && !blazer && mode !== "casual_weekend") peelScore -= 6;
    if (midLayer && midLayer.warmth >= 4 && officeTempC >= 21) peelScore -= 2;
    if (baseTop.careLevel === "non_iron" || shownTop.careLevel === "low_crease") {
      peelScore = Math.min(15, peelScore + 2);
    }
    const mechScore = scoreSilhouetteNumeric(packId, baseTop, midLayer, blazer, outerwear, trousers, footwear, mode);

    let tasteScore = 6.8 - Math.abs(scalars.avgFormality - targetF) * 1.8;
    const hasHighLowClash = scalars.minF <= 2 && scalars.maxF >= 4;
    if (effCohesion > 0) {
      tasteScore += hasHighLowClash
        ? -Math.min(3.5, effCohesion * scalars.formalitySpread * 1.4)
        : Math.min(0.9, effCohesion * 0.8);
    } else if (effCohesion < 0 && hasHighLowClash) {
      tasteScore += Math.min(1.5, Math.abs(effCohesion) * 1.4);
    }
    if (useArchivePen) {
      tasteScore -= computeInlineRolePairPenalty(slots, rolePen!);
    }
    tasteScore -= scalars.recentPenalty;
    if (tasteLearning) {
      tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
    }

    let verifiedLb: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null = null;
    if (hasNonCanonicalLbHash) {
      const h = computeOutfitHashFromIndices(indexedGarments, tIdx, mIdx, bIdx, oIdx, trIdx, fIdx);
      const byH = ctx.lookbookIndex.byHash.get(h);
      if (byH) verifiedLb = { entry: byH, matchType: "exact" };
    }
    if (!verifiedLb) {
      verifiedLb = lookupVerifiedLookbookInt(
        ctx,
        slotKey,
        tIdx,
        mIdx,
        bIdx,
        oIdx,
        trIdx,
        fIdx,
        scratchExact,
        scratchTwin
      );
    }
    if (verifiedLb !== null) tasteScore += 2.2;
    tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));
    const totalScore = Math.min(
      99,
      Math.round(colorScore + patternScore + weatherScore + peelScore + mechScore + tasteScore)
    );
    pushToBucketStore(store, prioritizeLb, slotKey, totalScore, verifiedLb);
  }
}

function buildStep2ValidUpperPairs(
  ctx: SolveContext,
  topCandidates: Garment[],
  layerCombos: Array<{ mid?: Garment | null; blz?: Garment | null; out?: Garment | null }>,
  dummyShoe: Garment,
  lockedSet: Set<string>,
  mode: DayMode,
  ambiguousLocks2: string[],
  inTr2: Set<string> | null,
  inShoe2: Set<string> | null,
  pens: Step2RolePenalties
): ValidUpperPair[] {
  const { meta, affinity, pack, intLookbookIndex } = ctx;
  const { idToIdx, indexedGarments, useBigIntKey, twinOf } = meta;
  const { inAnyLookbookTwin, lbTwinPairLenMask } = intLookbookIndex;
  const M = indexedGarments.length;
  const hasAff = affinity.hasAff;
  const isMenswear = pack.id === "menswear";
  const isWomenswear = pack.id === "womenswear";
  const officeTempC = ctx.officeTempC;
  const tasteLearning = ctx.tasteLearning;
  const useArchivePen = pens.useArchivePen;
  const penMidPatchDress = pens.penMidPatchDress;

  const validUpperPairs: ValidUpperPair[] = [];
  for (const top of topCandidates) {
    const tIdx = idToIdx.get(top.id)!;
    const topPat = meta.isPat[tIdx] === 1;
    const topIsGraphic = top.subcategory === "graphic_tee";
    const topIsTee = top.subcategory === "t_shirt";
    const topIsDressShirt = top.subcategory === "dress_shirt";
    const topIsKnit = top.category === "knitwear";
    const topBlocksMid =
      top.subcategory === "pique_polo" ||
      top.subcategory === "overshirt" ||
      top.subcategory === "knit_polo";
    const topLocked = lockedSet.has(top.id);
    const topIsBoldStripe = top.pattern === "bold_stripe";
    const topF = meta.formality[tIdx];
    const topC = meta.chroma[tIdx];
    const topPs = meta.patScore[tIdx];
    const topAcc = meta.isAccent[tIdx];
    const topRich = meta.hasRichTex[tIdx] === 1;
    const topPlum = meta.isPlum[tIdx] === 1;
    const topGreen = meta.isGreen[tIdx] === 1;
    const topRecent = meta.recentPenalty[tIdx];
    const topInLb = inAnyLookbookTwin[tIdx] === 1;
    const topNonIron = top.careLevel === "non_iron";
    const topLowCrease = top.careLevel === "low_crease";

    for (const lc of layerCombos) {
      const mid = lc.mid || null;
      const blz = lc.blz || null;
      const out = lc.out || null;
      if (topIsKnit && mid) continue;

      if (mid) {
        if (mid.id === top.id) continue;
        if (topBlocksMid) continue;
        if (mid.subcategory === "hoodie_sweatshirt" && blz) continue;
        if (mid.subcategory === "knit_polo" && top.category === "shirt") continue;
        if (blz && mid.warmth >= 4) continue;
      }

      if (mode === "evening_drinks" && lockedSet.size === 0) {
        if (
          topIsGraphic ||
          mid?.subcategory === "hoodie_sweatshirt" ||
          isEveningBlockedOuterwear(out)
        ) {
          continue;
        }
      }

      if (mode !== "casual_weekend" && !top.officeFriendly && !mid && !out && !topLocked) {
        continue;
      }

      let sharpSatisfied = true;
      if (mode === "sharp_tailoring" && lockedSet.size === 0) {
        if (isMenswear) {
          if (!blz || topIsTee || topIsGraphic) continue;
        } else if (isWomenswear) {
          if (topIsGraphic) continue;
          if (blz && !topIsTee) {
            sharpSatisfied = true;
          } else {
            if (topF < 4) continue;
            sharpSatisfied = false;
          }
        } else {
          if (topIsGraphic) continue;
          if (blz) {
            sharpSatisfied = true;
          } else if (out && out.formality >= 4) {
            sharpSatisfied = false;
          } else {
            continue;
          }
        }
      }

      if (!pack.passesSleeveLayeringGate({ baseTop: top, midLayer: mid, blazer: blz, outerwear: out, trousers: null, footwear: dummyShoe })) {
        continue;
      }

      if (
        out &&
        !mid &&
        !blz &&
        topIsDressShirt &&
        out.formality <= 2 &&
        out.subcategory !== "gilet" &&
        mode !== "casual_weekend"
      ) {
        continue;
      }

      const unmatchedAmbigLocks: string[] = [];
      if (ambiguousLocks2.length > 0) {
        let impossible = false;
        for (const lid of ambiguousLocks2) {
          if (top.id === lid || mid?.id === lid || blz?.id === lid || out?.id === lid) {
            continue;
          }
          if (!inTr2!.has(lid) && !inShoe2!.has(lid)) {
            impossible = true;
            break;
          }
          unmatchedAmbigLocks.push(lid);
        }
        if (impossible) continue;
      }

      const mIdx = mid ? idToIdx.get(mid.id)! : -1;
      const bIdx = blz ? idToIdx.get(blz.id)! : -1;
      const oIdx = out ? idToIdx.get(out.id)! : -1;

      const midPat = mIdx >= 0 && meta.isPat[mIdx] === 1;
      const blzPat = bIdx >= 0 && meta.isPat[bIdx] === 1;
      const outPat = oIdx >= 0 && meta.isPat[oIdx] === 1;

      if (topPat && midPat) continue;
      if ((topPat || midPat) && blzPat) continue;
      if (blzPat && outPat && blz!.pattern !== "micro_houndstooth") continue;
      if (topIsBoldStripe && outPat) continue;

      const upperHasPlum =
        topPlum ||
        (mIdx >= 0 && meta.isPlum[mIdx] === 1) ||
        (bIdx >= 0 && meta.isPlum[bIdx] === 1) ||
        (oIdx >= 0 && meta.isPlum[oIdx] === 1);
      const upperHasGreen =
        topGreen ||
        (mIdx >= 0 && meta.isGreen[mIdx] === 1) ||
        (bIdx >= 0 && meta.isGreen[bIdx] === 1) ||
        (oIdx >= 0 && meta.isGreen[oIdx] === 1);
      if (upperHasPlum && upperHasGreen) continue;

      if (blz && isPlumBlazerInnerClash(blz, mid || top)) continue;
      if (
        isGreenBlazerVividPinkVeto(blz, top) ||
        (mid && isGreenBlazerVividPinkVeto(blz, mid))
      ) {
        continue;
      }

      let fSum = topF;
      let minF = topF;
      let maxF = topF;
      let cSum = topC;
      let maxC = topC;
      let accCnt = topAcc;
      let patMax = topPs;
      let patSum = topPs;
      let pieceCnt = 1;
      let recPen = topRecent;
      let rich = topRich;
      let upperAllInLb = topInLb;
      const affIdx: number[] = [];
      if (hasAff[tIdx]) affIdx.push(tIdx);

      const addUpper = (idx: number) => {
        const f = meta.formality[idx];
        fSum += f;
        if (f < minF) minF = f;
        if (f > maxF) maxF = f;
        const c = meta.chroma[idx];
        cSum += c;
        if (c > maxC) maxC = c;
        accCnt += meta.isAccent[idx];
        const ps = meta.patScore[idx];
        if (ps > patMax) patMax = ps;
        patSum += ps;
        if (meta.hasRichTex[idx]) rich = true;
        recPen += meta.recentPenalty[idx];
        pieceCnt += 1;
        if (upperAllInLb && !inAnyLookbookTwin[idx]) upperAllInLb = false;
        if (hasAff[idx]) affIdx.push(idx);
      };
      if (mIdx >= 0) addUpper(mIdx);
      if (bIdx >= 0) addUpper(bIdx);
      if (oIdx >= 0) addUpper(oIdx);

      let upperAffSum = 0;
      if (tasteLearning && affIdx.length >= 2) {
        affIdx.sort((a, b) => a - b);
        upperAffSum = affinity.denseMatrix
          ? sumSortedDense(affinity.denseMatrix, affinity.denseStride, affIdx, affIdx.length)
          : affinity.sumSortedIndices(affIdx, affIdx.length);
      }

      let peelScore = 13;
      if (topIsTee && !mid && !blz && mode !== "casual_weekend") peelScore -= 6;
      if (mid && mid.warmth >= 4 && officeTempC >= 21) peelScore -= 2;
      if (topNonIron || (mid ? mid.careLevel === "low_crease" : topLowCrease)) {
        peelScore = Math.min(15, peelScore + 2);
      }

      const baseWarmthUpper =
        top.warmth +
        (mid ? mid.warmth * 1.15 : 0) +
        (blz ? blz.warmth * 1.1 : 0) +
        (out ? out.warmth * 1.35 : 0);
      const outerShell = out || blz;
      const rainShellSafe = Boolean(outerShell?.rainSafe);

      let upperBaseMech = 0;
      if (isMenswear) {
        if (
          mid &&
          top.category === "shirt" &&
          (top.collarType === "point" || top.collarType === "button_down")
        ) {
          upperBaseMech = 1.5;
        }
      } else if (isWomenswear) {
        if (top.sleeveType === "sleeveless" && (blz || mid)) {
          upperBaseMech = 1.5;
        }
      } else if (
        (mid || out) &&
        (top.collarType === "point" ||
          top.collarType === "crewneck" ||
          top.sleeveType === "sleeveless")
      ) {
        upperBaseMech = 1.2;
      }

      let rpOuterCasual = false;
      let rpMidPatchwork = false;
      let rpMidCasual = false;
      let rpBaseDress = false;
      let rpBaseShortPatShirt = false;
      let rpBaseCasual = false;
      let upperHasBlazerSuit = false;
      if (useArchivePen) {
        let rpOuter: Garment | null = null;
        let rpMid: Garment | null = null;
        let rpBase: Garment | null = null;
        const inspectUp = (p: Garment | null) => {
          if (!p) return;
          if (p.category === "blazer_suit") upperHasBlazerSuit = true;
          if (!rpOuter && (p.category === "outerwear" || p.subcategory === "overshirt")) rpOuter = p;
          if (!rpMid && p.category === "knitwear" && p.subcategory !== "knit_polo") rpMid = p;
          if (
            !rpBase &&
            (p.category === "dress_jumpsuit" ||
              (p.category === "shirt" && p.subcategory !== "overshirt") ||
              p.category === "polo_tee" ||
              p.subcategory === "knit_polo")
          ) {
            rpBase = p;
          }
        };
        inspectUp(top);
        inspectUp(mid);
        inspectUp(blz);
        inspectUp(out);
        const oG = rpOuter as Garment | null;
        const mG = rpMid as Garment | null;
        const bG = rpBase as Garment | null;
        rpOuterCasual = Boolean(oG && oG.formality <= 2);
        rpMidPatchwork = Boolean(mG && mG.pattern === "patchwork");
        rpMidCasual = Boolean(mG && mG.formality <= 2);
        rpBaseDress = Boolean(bG && bG.formality >= 4);
        rpBaseShortPatShirt = Boolean(
          bG && bG.category === "shirt" && bG.sleeveType === "short" && bG.pattern !== "solid"
        );
        rpBaseCasual = Boolean(bG && bG.formality <= 2);
      }

      const tTw = twinOf[tIdx];
      const mTw = mIdx >= 0 ? twinOf[mIdx] : -1;
      const bTw = bIdx >= 0 ? twinOf[bIdx] : -1;
      const oTw = oIdx >= 0 ? twinOf[oIdx] : -1;
      const layerShapeBit = 1 << ((mIdx >= 0 ? 1 : 0) | (bIdx >= 0 ? 2 : 0) | (oIdx >= 0 ? 4 : 0));
      const lbLenBit = 1 << (pieceCnt + 2);
      let upperLbPossible = upperAllInLb;
      if (upperLbPossible && lbTwinPairLenMask) {
        if (mTw >= 0 && (lbTwinPairLenMask[tTw * M + mTw] & lbLenBit) === 0) upperLbPossible = false;
        else if (bTw >= 0 && (lbTwinPairLenMask[tTw * M + bTw] & lbLenBit) === 0) upperLbPossible = false;
        else if (oTw >= 0 && (lbTwinPairLenMask[tTw * M + oTw] & lbLenBit) === 0) upperLbPossible = false;
        else if (mTw >= 0 && bTw >= 0 && (lbTwinPairLenMask[mTw * M + bTw] & lbLenBit) === 0) upperLbPossible = false;
        else if (mTw >= 0 && oTw >= 0 && (lbTwinPairLenMask[mTw * M + oTw] & lbLenBit) === 0) upperLbPossible = false;
        else if (bTw >= 0 && oTw >= 0 && (lbTwinPairLenMask[bTw * M + oTw] & lbLenBit) === 0) upperLbPossible = false;
      }

      const shownTop = mid || top;
      const shownTopIdx = mIdx >= 0 ? mIdx : tIdx;
      const shownTopFamily = shownTop.colorFamily;
      const hasLayerBlzOrOut = Boolean(blz || out);
      const upperFocal = blz || out || mid;
      const hasBlzPlumHoundstooth =
        blz?.colorFamily === "burgundy_plum" &&
        blz.pattern === "micro_houndstooth" &&
        top.colorFamily === "white";
      const hasMultiHoundstooth =
        blz?.pattern === "medium_houndstooth" && blz.colorFamily === "multi";
      const hasOuterHoundstooth =
        out?.pattern === "medium_houndstooth" || hasMultiHoundstooth;
      const greenOrMultiHoundstoothBonus =
        (hasOuterHoundstooth && top.colorFamily === "green") ||
        (hasMultiHoundstooth && HOUNDSTOOTH_SHOWN_FAMILIES.has(shownTopFamily));
      const eveningAdj =
        mode === "evening_drinks"
          ? (RICH_EVENING_FAMILIES.has(shownTopFamily) ||
              Boolean(blz) ||
              isEveningAnchorOuterwear(out)) &&
            (shownTop.oklch.L <= 0.5 || Boolean(blz) || Boolean(out))
            ? 3.5
            : shownTopFamily === "light_blue" && !blz && !out && !mid
              ? -3.5
              : 0
          : 0;

      validUpperPairs.push({
        tIdx,
        mIdx,
        bIdx,
        oIdx,
        tTw,
        mTw,
        bTw,
        oTw,
        shownTopIdx,
        shownTopL: shownTop.oklch.L,
        shownTopFamily,
        shownTopFabric: shownTop.fabric,
        hasUpperFocal: upperFocal !== null,
        upperFocalL: upperFocal ? upperFocal.oklch.L : 0,
        hasLayerBlzOrOut,
        hasUpperPatBeforeTr: topPat || midPat || blzPat,
        hasBlzPlumHoundstooth,
        greenOrMultiHoundstoothBonus,
        eveningAdj,
        baseRolePenMidPatch: rpMidPatchwork && rpBaseDress ? penMidPatchDress : 0,
        canMenswearTonalVeto:
          isMenswear &&
          !hasLayerBlzOrOut &&
          shownTop.subcategory !== "waistcoat" &&
          MENSWEAR_TONAL_VETO_FAMILIES.has(shownTopFamily),
        canLuxuryColumn: !isMenswear && LUXURY_COLUMN_FAMILIES.has(shownTopFamily),
        hasFormalOuter4: Boolean(out && out.formality >= 4),
        blzSuitGroup: blz?.suitGroup || null,
        blzColorFamily: blz ? blz.colorFamily : null,
        layerShapeBit,
        lbLenBit,
        upperLbPossible,
        outRainSafe: Boolean(out?.rainSafe),
        upperPatCount: (topPat ? 1 : 0) + (midPat ? 1 : 0) + (blzPat ? 1 : 0) + (outPat ? 1 : 0),
        upperPatMax: patMax,
        upperPatSum: patSum,
        upperFormalitySum: fSum,
        upperMinF: minF,
        upperMaxF: maxF,
        upperChromaSum: cSum,
        upperMaxC: maxC,
        upperAccentCount: accCnt,
        upperPieceCount: pieceCnt,
        upperRecentPenalty: recPen,
        upperHasRichTex: rich,
        upperHasPlum,
        upperHasGreen,
        upperAffIndices: affIdx.length > 0 ? new Int32Array(affIdx) : EMPTY_INT32_ARRAY,
        upperAffSum,
        peelScore,
        baseWarmthUpper,
        rainShellSafe,
        slotKeyNumPrefix: useBigIntKey
          ? 0
          : tIdx +
            (mIdx < 0 ? SLOT_EMPTY_NUM : mIdx) * SLOT_MID_MUL_NUM +
            (bIdx < 0 ? SLOT_EMPTY_NUM : bIdx) * SLOT_BLZ_MUL_NUM +
            (oIdx < 0 ? SLOT_EMPTY_NUM : oIdx) * SLOT_OUT_MUL_NUM,
        slotKeyBigPrefix: useBigIntKey
          ? BigInt(tIdx) |
            (BigInt(mIdx < 0 ? SLOT_EMPTY_BIG : mIdx) << 16n) |
            (BigInt(bIdx < 0 ? SLOT_EMPTY_BIG : bIdx) << 32n) |
            (BigInt(oIdx < 0 ? SLOT_EMPTY_BIG : oIdx) << 48n)
          : 0n,
        upperBaseMech,
        upperHasBlazerSuit,
        rpOuterCasual,
        rpMidCasual,
        rpBaseShortPatShirt,
        rpBaseCasual,
        sharpSatisfied,
        unmatchedAmbigLocks,
      });
    }
  }

  return validUpperPairs;
}

/**
 * 100% monomorphic Number + Float64Array Step 2b scanner for M < 255.
 * Zero BigInt values, zero raw Garment reads (preventing TurboFan `wrong map` deopts
 * on synthetic bridge items), and direct denseMatrix zero-pair skips.
 */
function scanStep2SeparatesNum(
  ctx: SolveContext,
  mode: DayMode,
  validUpperPairs: ValidUpperPair[],
  trMetaList: Step2TrMeta[],
  shoeMetaList: Step2ShoeMeta[],
  trAmbigLocks: string[],
  shoeAmbigLocks: string[],
  inShoe2: Set<string> | null,
  pens: Step2RolePenalties,
  numBucketBufs: Array<Float64Array | null>,
  numBucketLens: Int32Array,
  seenStep1SlotKeys: Set<number | bigint>,
  step1TopTrShape: Uint8Array | null,
  scratchAff: Int32Array,
  scratchExact: Int32Array,
  scratchTwin: Int32Array
): void {
  const { meta, affinity, pack, intLookbookIndex } = ctx;
  const { indexedGarments, oklabL, oklabA, oklabB } = meta;
  const { lbTwinPairLenMask, hasNonCanonicalLbHash } = intLookbookIndex;
  const M = indexedGarments.length;
  const hasAff = affinity.hasAff;
  const denseMatrix = affinity.denseMatrix;
  const denseStride = affinity.denseStride;
  const packId = pack.id;
  const isMenswear = packId === "menswear";
  const isWomenswear = packId === "womenswear";
  const effBold = ctx.effectiveBoldness;
  const effContrast = ctx.effectiveContrast;
  const effPattern = ctx.effectivePattern;
  const effCohesion = ctx.effectiveCohesion;
  const targetF = ctx.targetFormality;
  const targetTemp = ctx.targetTemp;
  const idealWarmth = ctx.idealWarmth;
  const activeRain = ctx.activeRainRisk;
  const tasteLearning = ctx.tasteLearning;
  const prioritizeLb = ctx.prioritizeLookbooks;
  const {
    useArchivePen,
    penOuterCasBoot,
    penShortPatBoot,
    penTopCasTr,
    penKnitCasSnk,
    penTrGraphic,
  } = pens;

  const upperTrAffScratch = new Int32Array(5);
  const trLen = trMetaList.length;
  const shoeLen = shoeMetaList.length;
  const hasStep1Keys = seenStep1SlotKeys.size > 0;
  const checkTrAmbigBase = trAmbigLocks.length > 0;
  const checkShoeAmbigBase = shoeAmbigLocks.length > 0;

  for (let ui = 0; ui < validUpperPairs.length; ui++) {
    const up = validUpperPairs[ui];
    const hasUpperPatBeforeTr = up.hasUpperPatBeforeTr;
    const hasLayerBlzOrOut = up.hasLayerBlzOrOut;
    const upAffIndices = up.upperAffIndices;
    const upAffLen = upAffIndices.length;
    const shownTopIdx = up.shownTopIdx;
    const shownTopL = up.shownTopL;
    const shownTopFamily = up.shownTopFamily;
    const shownTopFabric = up.shownTopFabric;
    const canMenswearTonalVeto = up.canMenswearTonalVeto;
    const canLuxuryColumn = up.canLuxuryColumn;
    const hasBlzPlumHoundstooth = up.hasBlzPlumHoundstooth;
    const greenOrMultiHoundstoothBonus = up.greenOrMultiHoundstoothBonus;
    const eveningAdj = up.eveningAdj;
    const hasUpperFocal = up.hasUpperFocal;
    const upperFocalL = up.upperFocalL;
    const baseRolePenMidPatch = up.baseRolePenMidPatch;
    const blzSuitGroup = up.blzSuitGroup;
    const blzColorFamily = up.blzColorFamily;
    const upUnmatchedAmbig = up.unmatchedAmbigLocks;
    const hasUpAmbig = upUnmatchedAmbig.length > 0;
    const checkTrAmbig = hasUpAmbig && checkTrAmbigBase;
    const checkShoeAmbig = hasUpAmbig && checkShoeAmbigBase;
    const upLbLenBit = up.lbLenBit;
    const upTTw = up.tTw;
    const upMTw = up.mTw;
    const upBTw = up.bTw;
    const upOTw = up.oTw;
    const upTIdx = up.tIdx;
    const upMIdx = up.mIdx;
    const upBIdx = up.bIdx;
    const upOIdx = up.oIdx;
    const upLayerShapeBit = up.layerShapeBit;
    const upPeelScore = up.peelScore;
    const upBaseMech = up.upperBaseMech;
    const upNumPrefix = up.slotKeyNumPrefix;
    const upSharp = up.sharpSatisfied;
    const upFormalOuter4 = up.hasFormalOuter4;
    const upRainShellSafe = up.rainShellSafe;
    const upBaseWarmth = up.baseWarmthUpper;
    const upRpBaseCasualNoBlz = useArchivePen && up.rpBaseCasual && !up.upperHasBlazerSuit;
    const upRpOuterCas = up.rpOuterCasual;
    const upRpShortPat = up.rpBaseShortPatShirt;
    const upRpMidCas = up.rpMidCasual;

    const topTrRow = step1TopTrShape ? upTIdx * M : 0;

    for (let ti = 0; ti < trLen; ti++) {
      const tm = trMetaList[ti];
      if (tm.isShorts && hasLayerBlzOrOut) continue;
      if (!upSharp && isWomenswear && tm.f < 4) continue;
      if (hasUpperPatBeforeTr && tm.pat) continue;
      if ((up.upperHasPlum && tm.green) || (up.upperHasGreen && tm.plum)) continue;
      const trFamily = tm.colorFamily;
      if (blzSuitGroup !== null && blzColorFamily === trFamily && tm.suitGroup !== blzSuitGroup) {
        continue;
      }
      if (tm.isDelicateMaxiHemBlocked && !up.outRainSafe) continue;

      if (checkTrAmbig) {
        let missLock = false;
        for (let li = 0; li < upUnmatchedAmbig.length; li++) {
          const lid = upUnmatchedAmbig[li];
          if (tm.id !== lid && !inShoe2!.has(lid)) {
            missLock = true;
            break;
          }
        }
        if (missLock) continue;
      }

      const tmIdx = tm.idx;
      let tonalBonus = 0;
      if (canMenswearTonalVeto) {
        if (shownTopFamily === trFamily) {
          const dL = oklabL[shownTopIdx] - oklabL[tmIdx];
          const dA = oklabA[shownTopIdx] - oklabA[tmIdx];
          const dB = oklabB[shownTopIdx] - oklabB[tmIdx];
          if (Math.sqrt(dL * dL + dA * dA + dB * dB) < 0.12) continue;
        }
      } else if (canLuxuryColumn && shownTopFamily === trFamily && tmIdx !== shownTopIdx) {
        const dL = oklabL[shownTopIdx] - oklabL[tmIdx];
        const dA = oklabA[shownTopIdx] - oklabA[tmIdx];
        const dB = oklabB[shownTopIdx] - oklabB[tmIdx];
        if (Math.sqrt(dL * dL + dA * dA + dB * dB) < 0.14) {
          const textureContrast = shownTopFabric !== tm.fabric;
          tonalBonus = isWomenswear
            ? textureContrast
              ? 5.0
              : 3.5
            : textureContrast
              ? 3.5
              : 2.5;
        }
      }

      const step1Possible =
        hasStep1Keys &&
        (step1TopTrShape ? (step1TopTrShape[topTrRow + tmIdx] & upLayerShapeBit) !== 0 : true);
      const tmTw = tm.tw;
      let utLbPossible = up.upperLbPossible && tm.inLb;
      if (utLbPossible && lbTwinPairLenMask) {
        const trRow = tmTw * M;
        if (
          (lbTwinPairLenMask[trRow + upTTw] & upLbLenBit) === 0 ||
          (upMTw >= 0 && (lbTwinPairLenMask[trRow + upMTw] & upLbLenBit) === 0) ||
          (upBTw >= 0 && (lbTwinPairLenMask[trRow + upBTw] & upLbLenBit) === 0) ||
          (upOTw >= 0 && (lbTwinPairLenMask[trRow + upOTw] & upLbLenBit) === 0)
        ) {
          utLbPossible = false;
        }
      }

      const utPlum = up.upperHasPlum || tm.plum;
      const utGreen = up.upperHasGreen || tm.green;
      const utFSum = up.upperFormalitySum + tm.f;
      const utMinF = tm.f < up.upperMinF ? tm.f : up.upperMinF;
      const utMaxF = tm.f > up.upperMaxF ? tm.f : up.upperMaxF;
      const utCSum = up.upperChromaSum + tm.c;
      const utMaxC = tm.c > up.upperMaxC ? tm.c : up.upperMaxC;
      const utAcc = up.upperAccentCount + tm.accent;
      const utPatMax = tm.patScore > up.upperPatMax ? tm.patScore : up.upperPatMax;
      const utPatSum = up.upperPatSum + tm.patScore;
      const utPatCount = up.upperPatCount + (tm.pat ? 1 : 0);
      const nConst = up.upperPieceCount + 2;
      const utRich = up.upperHasRichTex || tm.richTex;
      const utRecent = up.upperRecentPenalty + tm.recent;
      const utNumPrefix = upNumPrefix + tmIdx * SLOT_TR_MUL_NUM;

      const focalL = hasUpperFocal ? upperFocalL : tm.oklchL;
      const deltaL = Math.round(Math.abs(shownTopL - focalL) * 100) / 100;
      let utColorBase = 21 + (deltaL >= 0.35 ? 5 : deltaL >= 0.18 ? 3 : 0) + tonalBonus;
      let utColorMatchedBranch = false;
      if (hasBlzPlumHoundstooth && tm.isNavy) {
        utColorBase += 4;
        utColorMatchedBranch = true;
      } else if (greenOrMultiHoundstoothBonus) {
        utColorBase += 4;
        utColorMatchedBranch = true;
      }
      const allowBlackShoeBonus = !utColorMatchedBranch && tm.isBlackAnchor;
      const allowBrownShoeBonus = !utColorMatchedBranch && tm.isBrownAnchor;
      const trIsBlack = tm.isBlack;
      const contrastAdj =
        effContrast !== 0
          ? Math.max(-2.5, Math.min(2.5, effContrast * (deltaL - 0.28) * 6.0))
          : 0;

      const utBasePattern = utPatCount === 1 ? 15 : utPatCount === 0 && utRich ? 14 : 12;
      const zeroShoePatAdj =
        effPattern !== 0
          ? Math.max(
              -2.5,
              Math.min(
                2.5,
                effPattern * (round2(clamp01(utPatMax * 0.72 + (utPatSum / nConst) * 0.4)) - 0.35) * 4.5
              )
            )
          : 0;
      const utWarmthPts = upBaseWarmth + tm.warmth07;
      const needsShoeWarmthCheck = !isMenswear && tm.isSkirt && targetTemp <= 13;
      let utWeatherScore = 0;
      if (!needsShoeWarmthCheck) {
        utWeatherScore = Math.max(6, Math.round(20 - Math.abs(utWarmthPts - idealWarmth) * 2.4));
        if (activeRain) {
          utWeatherScore = upRainShellSafe
            ? Math.min(20, utWeatherScore + 2)
            : Math.max(5, utWeatherScore - 3);
        }
      }

      let utRolePenBase = 0;
      if (useArchivePen) {
        utRolePenBase = baseRolePenMidPatch;
        if (upRpBaseCasualNoBlz && tm.f >= 4 && penTopCasTr > utRolePenBase) {
          utRolePenBase = penTopCasTr;
        }
        if (tm.isGraphic && penTrGraphic > utRolePenBase) {
          utRolePenBase = penTrGraphic;
        }
      }

      const trFitCode = tm.fitCode;
      const trIsMidi = tm.isMidi;
      const trIsMini = tm.isMini;
      const trIsWomensTrousers = tm.isWomensTrousers;
      const tmIsSlimCargo = tm.isSlimCargo;

      let mensNonChelseaMech = 0;
      let mensChelseaMech = 0;
      if (isMenswear) {
        let m0 = 7;
        if (upBaseMech > 0) m0 = Math.min(10, m0 + upBaseMech);
        mensNonChelseaMech = Math.max(1, Math.min(10, Math.round(m0 * 10) / 10));
        let m1 = 7 + (trFitCode === 1 ? 3 : trFitCode === 2 ? 1.5 : trFitCode === 3 ? -3.5 : 0);
        if (upBaseMech > 0) m1 = Math.min(10, m1 + upBaseMech);
        if (mode === "evening_drinks") m1 = Math.min(10, m1 + 1.2);
        mensChelseaMech = Math.max(1, Math.min(10, Math.round(m1 * 10) / 10));
      }

      let utAffLen = upAffLen;
      let utAffSrc: Int32Array = upAffIndices;
      let utAffSum = up.upperAffSum;
      if (tasteLearning && hasAff[tmIdx]) {
        utAffLen = insertSortedIdx(upAffIndices, upAffLen, tmIdx, upperTrAffScratch);
        utAffSrc = upperTrAffScratch;
        utAffSum =
          utAffLen >= 2
            ? denseMatrix !== null
              ? sumSortedDense(denseMatrix, denseStride, upperTrAffScratch, utAffLen)
              : affinity.sumSortedIndices(upperTrAffScratch, utAffLen)
            : 0;
      }

      for (let si = 0; si < shoeLen; si++) {
        const sm = shoeMetaList[si];
        if (tmIsSlimCargo && sm.isChelsea) continue;
        if ((utPlum && sm.green) || (utGreen && sm.plum)) continue;

        if (checkShoeAmbig) {
          let missLock = false;
          for (let li = 0; li < upUnmatchedAmbig.length; li++) {
            const lid = upUnmatchedAmbig[li];
            if (tm.id !== lid && sm.id !== lid) {
              missLock = true;
              break;
            }
          }
          if (missLock) continue;
        }

        const avgFormality = round2((utFSum + sm.f) / nConst);
        if (!upSharp) {
          if (isWomenswear) {
            if (sm.f < 3 || (avgFormality < 3.75 && !upFormalOuter4)) {
              continue;
            }
          } else if (packId === "unisex") {
            if (avgFormality < 3.65) continue;
          }
        }

        const smIdx = sm.idx;
        const numSlotKey = utNumPrefix + smIdx * SLOT_SHOE_MUL_NUM;
        if (step1Possible && seenStep1SlotKeys.has(numSlotKey)) continue;

        let verifiedLb: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null = null;
        if (hasNonCanonicalLbHash) {
          const h = computeOutfitHashFromIndices(indexedGarments, upTIdx, upMIdx, upBIdx, upOIdx, tmIdx, smIdx);
          const byH = ctx.lookbookIndex.byHash.get(h);
          if (byH) verifiedLb = { entry: byH, matchType: "exact" };
        }
        if (
          !verifiedLb &&
          utLbPossible &&
          sm.inLb &&
          (!lbTwinPairLenMask ||
            ((lbTwinPairLenMask[sm.tw * M + tmTw] & upLbLenBit) !== 0 &&
              (lbTwinPairLenMask[sm.tw * M + upTTw] & upLbLenBit) !== 0))
        ) {
          verifiedLb = lookupVerifiedLookbookInt(
            ctx,
            numSlotKey,
            upTIdx,
            upMIdx,
            upBIdx,
            upOIdx,
            tmIdx,
            smIdx,
            scratchExact,
            scratchTwin
          );
        }

        let pairSum = utAffSum;
        if (tasteLearning && hasAff[smIdx]) {
          if (utAffLen === 0) {
            pairSum = 0;
          } else if (denseMatrix !== null) {
            const smRow = smIdx * denseStride;
            if (utAffLen === 1) {
              pairSum = denseMatrix[smRow + utAffSrc[0]];
            } else {
              let hasShoePair = false;
              for (let i = 0; i < utAffLen; i++) {
                if (denseMatrix[smRow + utAffSrc[i]] !== 0) {
                  hasShoePair = true;
                  break;
                }
              }
              if (hasShoePair) {
                let placed = false;
                let k = 0;
                for (let i = 0; i < utAffLen; i++) {
                  const v = utAffSrc[i];
                  if (!placed && smIdx < v) {
                    scratchAff[k++] = smIdx;
                    placed = true;
                  }
                  scratchAff[k++] = v;
                }
                if (!placed) scratchAff[k++] = smIdx;
                pairSum = sumSortedDense(denseMatrix, denseStride, scratchAff, k);
              }
            }
          } else if (utAffLen === 1) {
            const other = utAffSrc[0];
            pairSum = other < smIdx ? affinity.getPair(other, smIdx) : affinity.getPair(smIdx, other);
          } else {
            let placed = false;
            let k = 0;
            for (let i = 0; i < utAffLen; i++) {
              const v = utAffSrc[i];
              if (!placed && smIdx < v) {
                scratchAff[k++] = smIdx;
                placed = true;
              }
              scratchAff[k++] = v;
            }
            if (!placed) scratchAff[k++] = smIdx;
            pairSum = affinity.sumSortedIndices(scratchAff, k);
          }
        }

        const minF = sm.f < utMinF ? sm.f : utMinF;
        const maxF = sm.f > utMaxF ? sm.f : utMaxF;
        let colorScore = utColorBase;
        if (allowBlackShoeBonus && sm.isBlack) colorScore += 2;
        else if (allowBrownShoeBonus && sm.isBrown) colorScore += 3;
        if (sm.isBrown && trIsBlack) colorScore -= 5;
        colorScore += eveningAdj;
        if (effBold !== 0) {
          const maxC = sm.c > utMaxC ? sm.c : utMaxC;
          const meanC = (utCSum + sm.c) / nConst;
          const chromaNorm = clamp01((meanC * 0.55 + maxC * 0.45) / 0.14);
          const colorBoldness = round2(clamp01(chromaNorm * 0.65 + ((utAcc + sm.accent) / nConst) * 0.45));
          colorScore += Math.max(-3.5, Math.min(3.5, effBold * (colorBoldness - 0.42) * 6.5));
        }
        if (effContrast !== 0) colorScore += contrastAdj;
        if (colorScore < 8) colorScore = 8;
        else if (colorScore > 30) colorScore = 30;

        let patternScore =
          utPatCount === 0 && !utRich && sm.richTex ? 14 : utBasePattern;
        if (effPattern !== 0) {
          if (sm.patScore === 0) {
            patternScore += zeroShoePatAdj;
          } else {
            const patMax = sm.patScore > utPatMax ? sm.patScore : utPatMax;
            const patternIntensity = round2(clamp01(patMax * 0.72 + ((utPatSum + sm.patScore) / nConst) * 0.4));
            patternScore += Math.max(-2.5, Math.min(2.5, effPattern * (patternIntensity - 0.35) * 4.5));
          }
        }
        if (patternScore < 4) patternScore = 4;
        else if (patternScore > 15) patternScore = 15;

        let weatherScore = utWeatherScore;
        if (needsShoeWarmthCheck) {
          const pts = sm.isClosedBoot ? utWarmthPts + 0.65 : utWarmthPts;
          weatherScore = Math.max(6, Math.round(20 - Math.abs(pts - idealWarmth) * 2.4));
          if (activeRain) {
            weatherScore = upRainShellSafe
              ? Math.min(20, weatherScore + 2)
              : Math.max(5, weatherScore - 3);
          }
        }

        let mechScore = 0;
        if (isMenswear) {
          mechScore = sm.isChelsea ? mensChelseaMech : mensNonChelseaMech;
        } else {
          let mech = 7;
          if (isWomenswear) {
            if (trIsMidi) {
              if (sm.isElevatedWomens) mech += 2.5;
              else if (sm.isHighTopSnk) mech -= 2.5;
            } else if (trIsMini) {
              if (sm.isMiniPartner) mech += 2.0;
            } else if (trIsWomensTrousers) {
              if (trFitCode === 1 && sm.isElevatedWomens) mech += 2.5;
              else if (trFitCode === 3 && sm.isChelsea) mech -= 2.0;
            }
            if (upBaseMech > 0) mech = Math.min(10, mech + upBaseMech);
            if (mode === "evening_drinks" && sm.isEveWomensShoe) mech = Math.min(10, mech + 1.0);
          } else {
            if ((trFitCode === 1 || trFitCode === 4) && sm.isUnisexWidePartner) {
              mech += 2.5;
            } else if (trFitCode === 3 && sm.isClosedBoot) {
              mech -= 3.0;
            }
            if (upBaseMech > 0) mech = Math.min(10, mech + upBaseMech);
            if (mode === "evening_drinks" && sm.isClosedBoot) mech = Math.min(10, mech + 1.0);
          }
          mechScore = Math.max(1, Math.min(10, Math.round(mech * 10) / 10));
        }

        let tasteScore = 6.8 - Math.abs(avgFormality - targetF) * 1.8;
        const hasHighLowClash = minF <= 2 && maxF >= 4;
        if (effCohesion > 0) {
          tasteScore += hasHighLowClash
            ? -Math.min(3.5, effCohesion * Math.max(0, maxF - minF) * 1.4)
            : Math.min(0.9, effCohesion * 0.8);
        } else if (effCohesion < 0 && hasHighLowClash) {
          tasteScore += Math.min(1.5, Math.abs(effCohesion) * 1.4);
        }
        if (useArchivePen) {
          let rp = utRolePenBase;
          if (sm.f >= 4) {
            if (upRpOuterCas && penOuterCasBoot > rp) rp = penOuterCasBoot;
            if (upRpShortPat && penShortPatBoot > rp) rp = penShortPatBoot;
          } else if (sm.f <= 2 && upRpMidCas && penKnitCasSnk > rp) {
            rp = penKnitCasSnk;
          }
          tasteScore -= rp;
        }
        tasteScore -= utRecent + sm.recent;
        if (tasteLearning) {
          tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
        }
        if (verifiedLb !== null) tasteScore += 2.2;
        tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

        const rawTotal = Math.round(colorScore + patternScore + weatherScore + upPeelScore + mechScore + tasteScore);
        const totalScore = rawTotal < 0 ? 0 : rawTotal > 99 ? 99 : rawTotal;
        const bIdx =
          (prioritizeLb && verifiedLb !== null ? 200 : 0) +
          totalScore * 2 +
          (verifiedLb !== null && verifiedLb.matchType === "exact" ? 1 : 0);
        const bLen = numBucketLens[bIdx];
        let buf = numBucketBufs[bIdx];
        if (buf === null) {
          buf = new Float64Array(64);
          numBucketBufs[bIdx] = buf;
        } else if (bLen === buf.length) {
          const next = new Float64Array(bLen << 1);
          next.set(buf);
          numBucketBufs[bIdx] = next;
          buf = next;
        }
        buf[bLen] = numSlotKey;
        numBucketLens[bIdx] = bLen + 1;
      }
    }
  }
}

/** BigInt Step 2b scanner for M >= 255. */
function scanStep2SeparatesBig(
  ctx: SolveContext,
  mode: DayMode,
  validUpperPairs: ValidUpperPair[],
  trMetaList: Step2TrMeta[],
  shoeMetaList: Step2ShoeMeta[],
  trAmbigLocks: string[],
  shoeAmbigLocks: string[],
  inShoe2: Set<string> | null,
  pens: Step2RolePenalties,
  bigBuckets: Array<bigint[] | null>,
  seenStep1SlotKeys: Set<number | bigint>,
  step1TopTrShape: Uint8Array | null,
  scratchAff: Int32Array,
  scratchExact: Int32Array,
  scratchTwin: Int32Array
): void {
  const { meta, affinity, pack, intLookbookIndex } = ctx;
  const { indexedGarments, oklabL, oklabA, oklabB } = meta;
  const { lbTwinPairLenMask, hasNonCanonicalLbHash } = intLookbookIndex;
  const M = indexedGarments.length;
  const hasAff = affinity.hasAff;
  const denseMatrix = affinity.denseMatrix;
  const denseStride = affinity.denseStride;
  const packId = pack.id;
  const isMenswear = packId === "menswear";
  const isWomenswear = packId === "womenswear";
  const effBold = ctx.effectiveBoldness;
  const effContrast = ctx.effectiveContrast;
  const effPattern = ctx.effectivePattern;
  const effCohesion = ctx.effectiveCohesion;
  const targetF = ctx.targetFormality;
  const targetTemp = ctx.targetTemp;
  const idealWarmth = ctx.idealWarmth;
  const activeRain = ctx.activeRainRisk;
  const tasteLearning = ctx.tasteLearning;
  const prioritizeLb = ctx.prioritizeLookbooks;
  const {
    useArchivePen,
    penOuterCasBoot,
    penShortPatBoot,
    penTopCasTr,
    penKnitCasSnk,
    penTrGraphic,
  } = pens;

  const upperTrAffScratch = new Int32Array(5);
  const trLen = trMetaList.length;
  const shoeLen = shoeMetaList.length;
  const hasStep1Keys = seenStep1SlotKeys.size > 0;
  const checkTrAmbigBase = trAmbigLocks.length > 0;
  const checkShoeAmbigBase = shoeAmbigLocks.length > 0;

  for (let ui = 0; ui < validUpperPairs.length; ui++) {
    const up = validUpperPairs[ui];
    const hasUpperPatBeforeTr = up.hasUpperPatBeforeTr;
    const hasLayerBlzOrOut = up.hasLayerBlzOrOut;
    const upAffIndices = up.upperAffIndices;
    const upAffLen = upAffIndices.length;
    const shownTopIdx = up.shownTopIdx;
    const shownTopL = up.shownTopL;
    const shownTopFamily = up.shownTopFamily;
    const shownTopFabric = up.shownTopFabric;
    const checkTrAmbig = up.unmatchedAmbigLocks.length > 0 && checkTrAmbigBase;
    const checkShoeAmbig = up.unmatchedAmbigLocks.length > 0 && checkShoeAmbigBase;
    const upLbLenBit = up.lbLenBit;
    const upTTw = up.tTw;
    const topTrRow = step1TopTrShape ? up.tIdx * M : 0;

    for (let ti = 0; ti < trLen; ti++) {
      const tm = trMetaList[ti];
      if (tm.isShorts && hasLayerBlzOrOut) continue;
      if (!up.sharpSatisfied && isWomenswear && tm.f < 4) continue;
      if (hasUpperPatBeforeTr && tm.pat) continue;
      if ((up.upperHasPlum && tm.green) || (up.upperHasGreen && tm.plum)) continue;
      const trFamily = tm.colorFamily;
      if (up.blzSuitGroup !== null && up.blzColorFamily === trFamily && tm.suitGroup !== up.blzSuitGroup) {
        continue;
      }
      if (tm.isDelicateMaxiHemBlocked && !up.outRainSafe) continue;

      if (checkTrAmbig) {
        let missLock = false;
        for (const lid of up.unmatchedAmbigLocks) {
          if (tm.id !== lid && !inShoe2!.has(lid)) {
            missLock = true;
            break;
          }
        }
        if (missLock) continue;
      }

      const tmIdx = tm.idx;
      let tonalBonus = 0;
      if (up.canMenswearTonalVeto) {
        if (shownTopFamily === trFamily) {
          const dL = oklabL[shownTopIdx] - oklabL[tmIdx];
          const dA = oklabA[shownTopIdx] - oklabA[tmIdx];
          const dB = oklabB[shownTopIdx] - oklabB[tmIdx];
          if (Math.sqrt(dL * dL + dA * dA + dB * dB) < 0.12) continue;
        }
      } else if (up.canLuxuryColumn && shownTopFamily === trFamily && tmIdx !== shownTopIdx) {
        const dL = oklabL[shownTopIdx] - oklabL[tmIdx];
        const dA = oklabA[shownTopIdx] - oklabA[tmIdx];
        const dB = oklabB[shownTopIdx] - oklabB[tmIdx];
        if (Math.sqrt(dL * dL + dA * dA + dB * dB) < 0.14) {
          const textureContrast = shownTopFabric !== tm.fabric;
          tonalBonus = isWomenswear
            ? textureContrast
              ? 5.0
              : 3.5
            : textureContrast
              ? 3.5
              : 2.5;
        }
      }

      const step1Possible =
        hasStep1Keys &&
        (step1TopTrShape ? (step1TopTrShape[topTrRow + tmIdx] & up.layerShapeBit) !== 0 : true);
      const tmTw = tm.tw;
      let utLbPossible = up.upperLbPossible && tm.inLb;
      if (utLbPossible && lbTwinPairLenMask) {
        const trRow = tmTw * M;
        if (
          (lbTwinPairLenMask[trRow + upTTw] & upLbLenBit) === 0 ||
          (up.mTw >= 0 && (lbTwinPairLenMask[trRow + up.mTw] & upLbLenBit) === 0) ||
          (up.bTw >= 0 && (lbTwinPairLenMask[trRow + up.bTw] & upLbLenBit) === 0) ||
          (up.oTw >= 0 && (lbTwinPairLenMask[trRow + up.oTw] & upLbLenBit) === 0)
        ) {
          utLbPossible = false;
        }
      }

      const utPlum = up.upperHasPlum || tm.plum;
      const utGreen = up.upperHasGreen || tm.green;
      const utFSum = up.upperFormalitySum + tm.f;
      const utMinF = tm.f < up.upperMinF ? tm.f : up.upperMinF;
      const utMaxF = tm.f > up.upperMaxF ? tm.f : up.upperMaxF;
      const utCSum = up.upperChromaSum + tm.c;
      const utMaxC = tm.c > up.upperMaxC ? tm.c : up.upperMaxC;
      const utAcc = up.upperAccentCount + tm.accent;
      const utPatMax = tm.patScore > up.upperPatMax ? tm.patScore : up.upperPatMax;
      const utPatSum = up.upperPatSum + tm.patScore;
      const utPatCount = up.upperPatCount + (tm.pat ? 1 : 0);
      const nConst = up.upperPieceCount + 2;
      const utRich = up.upperHasRichTex || tm.richTex;
      const utRecent = up.upperRecentPenalty + tm.recent;
      const utBigPrefix = up.slotKeyBigPrefix | (BigInt(tmIdx) << 64n);

      const focalL = up.hasUpperFocal ? up.upperFocalL : tm.oklchL;
      const deltaL = Math.round(Math.abs(shownTopL - focalL) * 100) / 100;
      let utColorBase = 21 + (deltaL >= 0.35 ? 5 : deltaL >= 0.18 ? 3 : 0) + tonalBonus;
      let utColorMatchedBranch = false;
      if (up.hasBlzPlumHoundstooth && tm.isNavy) {
        utColorBase += 4;
        utColorMatchedBranch = true;
      } else if (up.greenOrMultiHoundstoothBonus) {
        utColorBase += 4;
        utColorMatchedBranch = true;
      }
      const allowBlackShoeBonus = !utColorMatchedBranch && tm.isBlackAnchor;
      const allowBrownShoeBonus = !utColorMatchedBranch && tm.isBrownAnchor;
      const contrastAdj =
        effContrast !== 0
          ? Math.max(-2.5, Math.min(2.5, effContrast * (deltaL - 0.28) * 6.0))
          : 0;

      const utBasePattern = utPatCount === 1 ? 15 : utPatCount === 0 && utRich ? 14 : 12;
      const zeroShoePatAdj =
        effPattern !== 0
          ? Math.max(
              -2.5,
              Math.min(
                2.5,
                effPattern * (round2(clamp01(utPatMax * 0.72 + (utPatSum / nConst) * 0.4)) - 0.35) * 4.5
              )
            )
          : 0;
      const utWarmthPts = up.baseWarmthUpper + tm.warmth07;
      const needsShoeWarmthCheck = !isMenswear && tm.isSkirt && targetTemp <= 13;
      let utWeatherScore = 0;
      if (!needsShoeWarmthCheck) {
        utWeatherScore = Math.max(6, Math.round(20 - Math.abs(utWarmthPts - idealWarmth) * 2.4));
        if (activeRain) {
          utWeatherScore = up.rainShellSafe
            ? Math.min(20, utWeatherScore + 2)
            : Math.max(5, utWeatherScore - 3);
        }
      }

      let utRolePenBase = 0;
      if (useArchivePen) {
        utRolePenBase = up.baseRolePenMidPatch;
        if (up.rpBaseCasual && !up.upperHasBlazerSuit && tm.f >= 4 && penTopCasTr > utRolePenBase) {
          utRolePenBase = penTopCasTr;
        }
        if (tm.isGraphic && penTrGraphic > utRolePenBase) {
          utRolePenBase = penTrGraphic;
        }
      }

      let mensNonChelseaMech = 0;
      let mensChelseaMech = 0;
      if (isMenswear) {
        let m0 = 7;
        if (up.upperBaseMech > 0) m0 = Math.min(10, m0 + up.upperBaseMech);
        mensNonChelseaMech = Math.max(1, Math.min(10, Math.round(m0 * 10) / 10));
        let m1 = 7 + (tm.fitCode === 1 ? 3 : tm.fitCode === 2 ? 1.5 : tm.fitCode === 3 ? -3.5 : 0);
        if (up.upperBaseMech > 0) m1 = Math.min(10, m1 + up.upperBaseMech);
        if (mode === "evening_drinks") m1 = Math.min(10, m1 + 1.2);
        mensChelseaMech = Math.max(1, Math.min(10, Math.round(m1 * 10) / 10));
      }

      let utAffLen = upAffLen;
      let utAffSrc: Int32Array = upAffIndices;
      let utAffSum = up.upperAffSum;
      if (tasteLearning && hasAff[tmIdx]) {
        utAffLen = insertSortedIdx(upAffIndices, upAffLen, tmIdx, upperTrAffScratch);
        utAffSrc = upperTrAffScratch;
        utAffSum =
          utAffLen >= 2
            ? denseMatrix !== null
              ? sumSortedDense(denseMatrix, denseStride, upperTrAffScratch, utAffLen)
              : affinity.sumSortedIndices(upperTrAffScratch, utAffLen)
            : 0;
      }

      for (let si = 0; si < shoeLen; si++) {
        const sm = shoeMetaList[si];
        if (tm.isSlimCargo && sm.isChelsea) continue;
        if ((utPlum && sm.green) || (utGreen && sm.plum)) continue;

        if (checkShoeAmbig) {
          let missLock = false;
          for (const lid of up.unmatchedAmbigLocks) {
            if (tm.id !== lid && sm.id !== lid) {
              missLock = true;
              break;
            }
          }
          if (missLock) continue;
        }

        const avgFormality = round2((utFSum + sm.f) / nConst);
        if (!up.sharpSatisfied) {
          if (isWomenswear) {
            if (sm.f < 3 || (avgFormality < 3.75 && !up.hasFormalOuter4)) {
              continue;
            }
          } else if (packId === "unisex") {
            if (avgFormality < 3.65) continue;
          }
        }

        const smIdx = sm.idx;
        const bigSlotKey = utBigPrefix | (BigInt(smIdx) << 80n);
        if (step1Possible && seenStep1SlotKeys.has(bigSlotKey)) continue;

        let verifiedLb: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null = null;
        if (hasNonCanonicalLbHash) {
          const h = computeOutfitHashFromIndices(indexedGarments, up.tIdx, up.mIdx, up.bIdx, up.oIdx, tmIdx, smIdx);
          const byH = ctx.lookbookIndex.byHash.get(h);
          if (byH) verifiedLb = { entry: byH, matchType: "exact" };
        }
        if (
          !verifiedLb &&
          utLbPossible &&
          sm.inLb &&
          (!lbTwinPairLenMask ||
            ((lbTwinPairLenMask[sm.tw * M + tmTw] & upLbLenBit) !== 0 &&
              (lbTwinPairLenMask[sm.tw * M + upTTw] & upLbLenBit) !== 0))
        ) {
          verifiedLb = lookupVerifiedLookbookInt(
            ctx,
            bigSlotKey,
            up.tIdx,
            up.mIdx,
            up.bIdx,
            up.oIdx,
            tmIdx,
            smIdx,
            scratchExact,
            scratchTwin
          );
        }

        let pairSum = utAffSum;
        if (tasteLearning && hasAff[smIdx]) {
          if (utAffLen === 0) {
            pairSum = 0;
          } else if (denseMatrix !== null) {
            const smRow = smIdx * denseStride;
            if (utAffLen === 1) {
              pairSum = denseMatrix[smRow + utAffSrc[0]];
            } else {
              let hasShoePair = false;
              for (let i = 0; i < utAffLen; i++) {
                if (denseMatrix[smRow + utAffSrc[i]] !== 0) {
                  hasShoePair = true;
                  break;
                }
              }
              if (hasShoePair) {
                let placed = false;
                let k = 0;
                for (let i = 0; i < utAffLen; i++) {
                  const v = utAffSrc[i];
                  if (!placed && smIdx < v) {
                    scratchAff[k++] = smIdx;
                    placed = true;
                  }
                  scratchAff[k++] = v;
                }
                if (!placed) scratchAff[k++] = smIdx;
                pairSum = sumSortedDense(denseMatrix, denseStride, scratchAff, k);
              }
            }
          } else if (utAffLen === 1) {
            const other = utAffSrc[0];
            pairSum = other < smIdx ? affinity.getPair(other, smIdx) : affinity.getPair(smIdx, other);
          } else {
            let placed = false;
            let k = 0;
            for (let i = 0; i < utAffLen; i++) {
              const v = utAffSrc[i];
              if (!placed && smIdx < v) {
                scratchAff[k++] = smIdx;
                placed = true;
              }
              scratchAff[k++] = v;
            }
            if (!placed) scratchAff[k++] = smIdx;
            pairSum = affinity.sumSortedIndices(scratchAff, k);
          }
        }

        const minF = sm.f < utMinF ? sm.f : utMinF;
        const maxF = sm.f > utMaxF ? sm.f : utMaxF;
        let colorScore = utColorBase;
        if (allowBlackShoeBonus && sm.isBlack) colorScore += 2;
        else if (allowBrownShoeBonus && sm.isBrown) colorScore += 3;
        if (sm.isBrown && tm.isBlack) colorScore -= 5;
        colorScore += up.eveningAdj;
        if (effBold !== 0) {
          const maxC = sm.c > utMaxC ? sm.c : utMaxC;
          const meanC = (utCSum + sm.c) / nConst;
          const chromaNorm = clamp01((meanC * 0.55 + maxC * 0.45) / 0.14);
          const colorBoldness = round2(clamp01(chromaNorm * 0.65 + ((utAcc + sm.accent) / nConst) * 0.45));
          colorScore += Math.max(-3.5, Math.min(3.5, effBold * (colorBoldness - 0.42) * 6.5));
        }
        if (effContrast !== 0) colorScore += contrastAdj;
        if (colorScore < 8) colorScore = 8;
        else if (colorScore > 30) colorScore = 30;

        let patternScore =
          utPatCount === 0 && !utRich && sm.richTex ? 14 : utBasePattern;
        if (effPattern !== 0) {
          if (sm.patScore === 0) {
            patternScore += zeroShoePatAdj;
          } else {
            const patMax = sm.patScore > utPatMax ? sm.patScore : utPatMax;
            const patternIntensity = round2(clamp01(patMax * 0.72 + ((utPatSum + sm.patScore) / nConst) * 0.4));
            patternScore += Math.max(-2.5, Math.min(2.5, effPattern * (patternIntensity - 0.35) * 4.5));
          }
        }
        if (patternScore < 4) patternScore = 4;
        else if (patternScore > 15) patternScore = 15;

        let weatherScore = utWeatherScore;
        if (needsShoeWarmthCheck) {
          const pts = sm.isClosedBoot ? utWarmthPts + 0.65 : utWarmthPts;
          weatherScore = Math.max(6, Math.round(20 - Math.abs(pts - idealWarmth) * 2.4));
          if (activeRain) {
            weatherScore = up.rainShellSafe
              ? Math.min(20, weatherScore + 2)
              : Math.max(5, weatherScore - 3);
          }
        }

        let mechScore = 0;
        if (isMenswear) {
          mechScore = sm.isChelsea ? mensChelseaMech : mensNonChelseaMech;
        } else {
          let mech = 7;
          if (isWomenswear) {
            if (tm.isMidi) {
              if (sm.isElevatedWomens) mech += 2.5;
              else if (sm.isHighTopSnk) mech -= 2.5;
            } else if (tm.isMini) {
              if (sm.isMiniPartner) mech += 2.0;
            } else if (tm.isWomensTrousers) {
              if (tm.fitCode === 1 && sm.isElevatedWomens) mech += 2.5;
              else if (tm.fitCode === 3 && sm.isChelsea) mech -= 2.0;
            }
            if (up.upperBaseMech > 0) mech = Math.min(10, mech + up.upperBaseMech);
            if (mode === "evening_drinks" && sm.isEveWomensShoe) mech = Math.min(10, mech + 1.0);
          } else {
            if ((tm.fitCode === 1 || tm.fitCode === 4) && sm.isUnisexWidePartner) {
              mech += 2.5;
            } else if (tm.fitCode === 3 && sm.isClosedBoot) {
              mech -= 3.0;
            }
            if (up.upperBaseMech > 0) mech = Math.min(10, mech + up.upperBaseMech);
            if (mode === "evening_drinks" && sm.isClosedBoot) mech = Math.min(10, mech + 1.0);
          }
          mechScore = Math.max(1, Math.min(10, Math.round(mech * 10) / 10));
        }

        let tasteScore = 6.8 - Math.abs(avgFormality - targetF) * 1.8;
        const hasHighLowClash = minF <= 2 && maxF >= 4;
        if (effCohesion > 0) {
          tasteScore += hasHighLowClash
            ? -Math.min(3.5, effCohesion * Math.max(0, maxF - minF) * 1.4)
            : Math.min(0.9, effCohesion * 0.8);
        } else if (effCohesion < 0 && hasHighLowClash) {
          tasteScore += Math.min(1.5, Math.abs(effCohesion) * 1.4);
        }
        if (useArchivePen) {
          let rp = utRolePenBase;
          if (sm.f >= 4) {
            if (up.rpOuterCasual && penOuterCasBoot > rp) rp = penOuterCasBoot;
            if (up.rpBaseShortPatShirt && penShortPatBoot > rp) rp = penShortPatBoot;
          } else if (sm.f <= 2 && up.rpMidCasual && penKnitCasSnk > rp) {
            rp = penKnitCasSnk;
          }
          tasteScore -= rp;
        }
        tasteScore -= utRecent + sm.recent;
        if (tasteLearning) {
          tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
        }
        if (verifiedLb !== null) tasteScore += 2.2;
        tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

        const rawTotal = Math.round(colorScore + patternScore + weatherScore + up.peelScore + mechScore + tasteScore);
        const totalScore = rawTotal < 0 ? 0 : rawTotal > 99 ? 99 : rawTotal;
        const bIdx =
          (prioritizeLb && verifiedLb !== null ? 200 : 0) +
          totalScore * 2 +
          (verifiedLb !== null && verifiedLb.matchType === "exact" ? 1 : 0);
        let arr = bigBuckets[bIdx];
        if (arr === null) {
          arr = [bigSlotKey];
          bigBuckets[bIdx] = arr;
        } else {
          arr.push(bigSlotKey);
        }
      }
    }
  }
}

function scanStep3OnePieces(
  ctx: SolveContext,
  mode: DayMode,
  weather: DailyForecastSummary,
  dressesList: Garment[],
  blazers: Garment[],
  outerwears: Garment[],
  midLayers: Garment[],
  baseShoeCandidates: Garment[],
  lockedSet: Set<string>,
  prioritizeLocked: (arr: Garment[], cap: number) => Garment[],
  pens: Step2RolePenalties,
  store: BucketStore,
  seenStep1SlotKeys: Set<number | bigint>,
  step1DressShape: Uint8Array | null,
  scratchAff: Int32Array,
  scratchExact: Int32Array,
  scratchTwin: Int32Array
): void {
  const { meta, affinity, pack, intLookbookIndex } = ctx;
  const { idToIdx, indexedGarments, useBigIntKey, twinOf } = meta;
  const { inAnyLookbookTwin, lbTwinPairLenMask, hasNonCanonicalLbHash } = intLookbookIndex;
  const M = indexedGarments.length;
  const hasAff = affinity.hasAff;
  const isMenswear = pack.id === "menswear";
  const isWomenswear = pack.id === "womenswear";
  const effBold = ctx.effectiveBoldness;
  const effContrast = ctx.effectiveContrast;
  const effPattern = ctx.effectivePattern;
  const effCohesion = ctx.effectiveCohesion;
  const targetF = ctx.targetFormality;
  const targetTemp = ctx.targetTemp;
  const idealWarmth = ctx.idealWarmth;
  const activeRain = ctx.activeRainRisk;
  const officeTempC = ctx.officeTempC;
  const tasteLearning = ctx.tasteLearning;
  const prioritizeLb = ctx.prioritizeLookbooks;
  const {
    useArchivePen,
    penOuterCasBoot,
    penMidPatchDress,
    penShortPatBoot,
    penKnitCasSnk,
  } = pens;

  let dressCandidates = prioritizeLocked(dressesList, 18);
  let onePieceLayers: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
    { mid: null, blz: null, out: null },
  ];
  const coldOuters3 =
    weather.effectiveTempC <= 11 ? outerwears.filter(isColdLayeringOuterwear) : [];
  for (const b of blazers) {
    onePieceLayers.push({ mid: null, blz: b, out: null });
    for (const o of coldOuters3) {
      onePieceLayers.push({ mid: null, blz: b, out: o });
    }
  }
  for (const o of outerwears) {
    onePieceLayers.push({ mid: null, blz: null, out: o });
  }
  for (const m of prioritizeLocked(
    midLayers.filter((x) => x.subcategory !== "waistcoat" && x.warmth <= 4),
    10
  )) {
    onePieceLayers.push({ mid: m, blz: null, out: null });
    for (const o of coldOuters3) {
      onePieceLayers.push({ mid: m, blz: null, out: o });
    }
  }

  let shoeCandidates3 =
    mode === "sharp_tailoring" && lockedSet.size === 0
      ? baseShoeCandidates.filter((s) => s.formality >= 3)
      : baseShoeCandidates;
  let skipStep3 = false;
  const ambiguousLocks3: string[] = [];

  if (lockedSet.size > 0) {
    const inDress = new Set(dressCandidates.map((g) => g.id));
    const inShoe = new Set(shoeCandidates3.map((g) => g.id));
    const inMid = new Set<string>();
    const inBlz = new Set<string>();
    const inOut = new Set<string>();
    for (const lc of onePieceLayers) {
      if (lc.mid) inMid.add(lc.mid.id);
      if (lc.blz) inBlz.add(lc.blz.id);
      if (lc.out) inOut.add(lc.out.id);
    }

    for (const lid of lockedSet) {
      const hits =
        (inDress.has(lid) ? 1 : 0) +
        (inShoe.has(lid) ? 1 : 0) +
        (inMid.has(lid) ? 1 : 0) +
        (inBlz.has(lid) ? 1 : 0) +
        (inOut.has(lid) ? 1 : 0);
      if (hits === 0) {
        skipStep3 = true;
        break;
      }
      if (hits === 1) {
        if (inDress.has(lid)) dressCandidates = dressCandidates.filter((g) => g.id === lid);
        else if (inShoe.has(lid)) shoeCandidates3 = shoeCandidates3.filter((g) => g.id === lid);
        else if (inMid.has(lid)) onePieceLayers = onePieceLayers.filter((lc) => lc.mid?.id === lid);
        else if (inBlz.has(lid)) onePieceLayers = onePieceLayers.filter((lc) => lc.blz?.id === lid);
        else onePieceLayers = onePieceLayers.filter((lc) => lc.out?.id === lid);
      } else {
        ambiguousLocks3.push(lid);
      }
    }
  }

  if (skipStep3 || !dressCandidates.length || !shoeCandidates3.length || !onePieceLayers.length) {
    return;
  }

  const inShoe3 = ambiguousLocks3.length > 0 ? new Set(shoeCandidates3.map((g) => g.id)) : null;
  const shoeMeta3 = shoeCandidates3.map((shoe) => {
    const idx = idToIdx.get(shoe.id)!;
    const fwSub = shoe.subcategory;
    return {
      shoe,
      idx,
      tw: twinOf[idx],
      patScore: meta.patScore[idx],
      accent: meta.isAccent[idx],
      richTex: meta.hasRichTex[idx] === 1,
      plum: meta.isPlum[idx] === 1,
      green: meta.isGreen[idx] === 1,
      f: meta.formality[idx],
      c: meta.chroma[idx],
      recent: meta.recentPenalty[idx],
      inLb: inAnyLookbookTwin[idx] === 1,
      isBlack: shoe.colorFamily === "black",
      isBrown: shoe.colorFamily === "brown",
      isChelsea: fwSub === "chelsea_boots",
      isClosedBoot: CLOSED_BOOT_SUBCATEGORIES.has(fwSub),
      isElevatedWomens: ELEVATED_WOMENS_FOOTWEAR.has(fwSub),
      isHighTopSnk: fwSub === "high_top_sneakers",
      isMiniPartner:
        fwSub === "knee_boots" || fwSub === "loafers" || fwSub === "ballet_flats" || fwSub === "chelsea_boots",
      isEveWomensShoe:
        fwSub === "heels_pumps" || fwSub === "slingbacks" || fwSub === "ankle_boots" || fwSub === "knee_boots" || fwSub === "chelsea_boots",
    };
  });
  const dummyShoe3 = shoeMeta3[0].shoe;

  for (const dress of dressCandidates) {
    const dIdx = idToIdx.get(dress.id)!;
    const dPat = meta.isPat[dIdx] === 1;
    const dF = meta.formality[dIdx];
    if (mode === "sharp_tailoring" && lockedSet.size === 0 && (dF < 4 || dress.subcategory === "graphic_tee")) {
      continue;
    }
    const dC = meta.chroma[dIdx];
    const dPs = meta.patScore[dIdx];
    const dAcc = meta.isAccent[dIdx];
    const dRich = meta.hasRichTex[dIdx] === 1;
    const dPlum = meta.isPlum[dIdx] === 1;
    const dGreen = meta.isGreen[dIdx] === 1;
    const dRecent = meta.recentPenalty[dIdx];
    const dInLb = inAnyLookbookTwin[dIdx] === 1;
    const dLocked = lockedSet.has(dress.id);
    const dBoldStripe = dress.pattern === "bold_stripe";
    const dBlocksMid =
      dress.subcategory === "pique_polo" ||
      dress.subcategory === "overshirt" ||
      dress.subcategory === "knit_polo";
    const dIsBlack = dress.colorFamily === "black";
    const dIsMidi = isWomenswear && MIDI_HEMLINE_SUBCATEGORIES.has(dress.subcategory);
    const dIsMini = isWomenswear && !dIsMidi && MINI_KNEE_SUBCATEGORIES.has(dress.subcategory);
    const dIsNonIron = dress.careLevel === "non_iron";
    const dIsLowCrease = dress.careLevel === "low_crease";
    const dIsTee = dress.subcategory === "t_shirt";

    for (const lc of onePieceLayers) {
      const mid = lc.mid || null;
      const blz = lc.blz || null;
      const out = lc.out || null;
      if (mid) {
        if (mid.id === dress.id || dBlocksMid) continue;
        if (mid.subcategory === "hoodie_sweatshirt" && (blz || mode !== "casual_weekend")) continue;
        if (blz && mid.warmth >= 4) continue;
      }
      if (mode === "evening_drinks" && lockedSet.size === 0) {
        if (
          dress.subcategory === "graphic_tee" ||
          mid?.subcategory === "hoodie_sweatshirt" ||
          isEveningBlockedOuterwear(out)
        ) {
          continue;
        }
      }
      if (mode !== "casual_weekend" && !dress.officeFriendly && !mid && !out && !dLocked) {
        continue;
      }

      const unmatchedAmbig3: string[] = [];
      if (ambiguousLocks3.length > 0) {
        let impossible = false;
        for (const lid of ambiguousLocks3) {
          if (dress.id === lid || mid?.id === lid || blz?.id === lid || out?.id === lid) {
            continue;
          }
          if (!inShoe3!.has(lid)) {
            impossible = true;
            break;
          }
          unmatchedAmbig3.push(lid);
        }
        if (impossible) continue;
      }

      const partialSlots: OutfitSlots = {
        baseTop: dress,
        midLayer: mid,
        blazer: blz,
        outerwear: out,
        trousers: null,
        footwear: dummyShoe3,
      };
      if (!pack.passesWarmWeatherOnePieceGate(partialSlots, weather.effectiveTempC, lockedSet)) {
        continue;
      }
      if (!pack.passesSleeveLayeringGate(partialSlots)) continue;
      if (
        out &&
        !mid &&
        !blz &&
        dress.subcategory === "dress_shirt" &&
        out.formality <= 2 &&
        out.subcategory !== "gilet" &&
        mode !== "casual_weekend"
      ) {
        continue;
      }

      const mIdx = mid ? idToIdx.get(mid.id)! : -1;
      const bIdx = blz ? idToIdx.get(blz.id)! : -1;
      const oIdx = out ? idToIdx.get(out.id)! : -1;
      const midPat = mIdx >= 0 && meta.isPat[mIdx] === 1;
      const blzPat = bIdx >= 0 && meta.isPat[bIdx] === 1;
      const outPat = oIdx >= 0 && meta.isPat[oIdx] === 1;
      if (dPat && midPat) continue;
      if ((dPat || midPat) && blzPat) continue;
      if (blzPat && outPat && blz!.pattern !== "micro_houndstooth") continue;
      if (dBoldStripe && outPat) continue;

      const upperPlum =
        dPlum ||
        (mIdx >= 0 && meta.isPlum[mIdx] === 1) ||
        (bIdx >= 0 && meta.isPlum[bIdx] === 1) ||
        (oIdx >= 0 && meta.isPlum[oIdx] === 1);
      const upperGreen =
        dGreen ||
        (mIdx >= 0 && meta.isGreen[mIdx] === 1) ||
        (bIdx >= 0 && meta.isGreen[bIdx] === 1) ||
        (oIdx >= 0 && meta.isGreen[oIdx] === 1);
      if (upperPlum && upperGreen) continue;
      if (blz && isPlumBlazerInnerClash(blz, mid || dress)) continue;
      if (
        isGreenBlazerVividPinkVeto(blz, dress) ||
        (mid && isGreenBlazerVividPinkVeto(blz, mid))
      ) {
        continue;
      }
      if (activeRain && !pack.passesDelicateHemRainGate(partialSlots, activeRain, lockedSet)) {
        continue;
      }
      const tonalEval = pack.evaluateTonalColumnRule(partialSlots);
      if (tonalEval.veto) continue;

      let fSum = dF;
      let minF = dF;
      let maxF = dF;
      let cSum = dC;
      let maxC = dC;
      let accCnt = dAcc;
      let patMax = dPs;
      let patSum = dPs;
      let pieceCnt = 1;
      let recPen = dRecent;
      let rich = dRich;
      let upperAllInLb = dInLb;
      const affIdx: number[] = [];
      if (hasAff[dIdx]) affIdx.push(dIdx);

      const addUpper = (idx: number) => {
        const f = meta.formality[idx];
        fSum += f;
        if (f < minF) minF = f;
        if (f > maxF) maxF = f;
        const c = meta.chroma[idx];
        cSum += c;
        if (c > maxC) maxC = c;
        accCnt += meta.isAccent[idx];
        const ps = meta.patScore[idx];
        if (ps > patMax) patMax = ps;
        patSum += ps;
        if (meta.hasRichTex[idx]) rich = true;
        recPen += meta.recentPenalty[idx];
        pieceCnt += 1;
        if (upperAllInLb && !inAnyLookbookTwin[idx]) upperAllInLb = false;
        if (hasAff[idx]) affIdx.push(idx);
      };
      if (mIdx >= 0) addUpper(mIdx);
      if (bIdx >= 0) addUpper(bIdx);
      if (oIdx >= 0) addUpper(oIdx);

      let upperAffSum = 0;
      if (tasteLearning && affIdx.length >= 2) {
        affIdx.sort((a, b) => a - b);
        upperAffSum = affinity.sumSortedIndices(affIdx, affIdx.length);
      }
      const patCount = (dPat ? 1 : 0) + (midPat ? 1 : 0) + (blzPat ? 1 : 0) + (outPat ? 1 : 0);
      const utBasePattern = patCount === 1 ? 15 : patCount === 0 && rich ? 14 : 12;

      let peelScore = 13;
      if (dIsTee && !mid && !blz && mode !== "casual_weekend") peelScore -= 6;
      if (mid && mid.warmth >= 4 && officeTempC >= 21) peelScore -= 2;
      if (dIsNonIron || (mid ? mid.careLevel === "low_crease" : dIsLowCrease)) {
        peelScore = Math.min(15, peelScore + 2);
      }

      const shownTop = mid || dress;
      const upperFocal = blz || out || mid;
      const fixedDeltaL = upperFocal
        ? Math.round(Math.abs(shownTop.oklch.L - upperFocal.oklch.L) * 100) / 100
        : -1;
      const fixedDeltaBonus =
        fixedDeltaL >= 0 ? (fixedDeltaL >= 0.35 ? 5 : fixedDeltaL >= 0.18 ? 3 : 0) : 0;
      const fixedContrastAdj =
        fixedDeltaL >= 0 && effContrast !== 0
          ? Math.max(-2.5, Math.min(2.5, effContrast * (fixedDeltaL - 0.28) * 6.0))
          : 0;
      let utColorBaseNoDelta = 21 + tonalEval.bonus;
      let matchedBranch = false;
      if (
        (out?.pattern === "medium_houndstooth" ||
          (blz?.pattern === "medium_houndstooth" && blz.colorFamily === "multi")) &&
        dress.colorFamily === "green"
      ) {
        utColorBaseNoDelta += 4;
        matchedBranch = true;
      } else if (
        blz?.pattern === "medium_houndstooth" &&
        blz.colorFamily === "multi" &&
        HOUNDSTOOTH_SHOWN_FAMILIES.has(shownTop.colorFamily)
      ) {
        utColorBaseNoDelta += 4;
        matchedBranch = true;
      }
      const allowBlackBonus = !matchedBranch && BLACK_SHOE_ANCHOR_FAMILIES.has(dress.colorFamily);
      const allowBrownBonus = !matchedBranch && BROWN_SHOE_ANCHOR_FAMILIES.has(dress.colorFamily);
      const eveningAdj =
        mode === "evening_drinks"
          ? (RICH_EVENING_FAMILIES.has(shownTop.colorFamily) ||
              Boolean(blz) ||
              isEveningAnchorOuterwear(out)) &&
            (shownTop.oklch.L <= 0.5 || Boolean(blz) || Boolean(out))
            ? 3.5
            : shownTop.colorFamily === "light_blue" && !blz && !out && !mid
              ? -3.5
              : 0
          : 0;

      const baseWarmth =
        dress.warmth * 1.65 +
        (mid ? mid.warmth * 1.15 : 0) +
        (blz ? blz.warmth * 1.1 : 0) +
        (out ? out.warmth * 1.35 : 0);
      const outerShell = out || blz;
      const rainShellSafe = Boolean(outerShell?.rainSafe);
      const needsBootWarmth = !isMenswear && targetTemp <= 13;
      let baseWeather = 0;
      if (!needsBootWarmth) {
        let ws = Math.max(6, Math.round(20 - Math.abs(baseWarmth - idealWarmth) * 2.4));
        if (activeRain) ws = rainShellSafe ? Math.min(20, ws + 2) : Math.max(5, ws - 3);
        baseWeather = ws;
      }

      let upperBaseMech = 0;
      if (isWomenswear) {
        if (dress.sleeveType === "sleeveless" && (blz || mid)) upperBaseMech = 1.5;
      } else if (!isMenswear) {
        if (
          (mid || out) &&
          (dress.collarType === "point" ||
            dress.collarType === "crewneck" ||
            dress.sleeveType === "sleeveless")
        ) {
          upperBaseMech = 1.2;
        }
      } else if (
        mid &&
        dress.category === "shirt" &&
        (dress.collarType === "point" || dress.collarType === "button_down")
      ) {
        upperBaseMech = 1.5;
      }

      let rpOuterCasual = false;
      let rpMidCasual = false;
      let rpBaseShortPatShirt = false;
      let baseRolePen = 0;
      if (useArchivePen) {
        let rpOuter: Garment | null = null;
        let rpMid: Garment | null = null;
        let rpBase: Garment | null = null;
        const inspectUp = (p: Garment | null) => {
          if (!p) return;
          if (!rpOuter && (p.category === "outerwear" || p.subcategory === "overshirt")) rpOuter = p;
          if (!rpMid && p.category === "knitwear" && p.subcategory !== "knit_polo") rpMid = p;
          if (
            !rpBase &&
            (p.category === "dress_jumpsuit" ||
              (p.category === "shirt" && p.subcategory !== "overshirt") ||
              p.category === "polo_tee" ||
              p.subcategory === "knit_polo")
          ) {
            rpBase = p;
          }
        };
        inspectUp(dress);
        inspectUp(mid);
        inspectUp(blz);
        inspectUp(out);
        const oG = rpOuter as Garment | null;
        const mG = rpMid as Garment | null;
        const bG = rpBase as Garment | null;
        rpOuterCasual = Boolean(oG && oG.formality <= 2);
        rpMidCasual = Boolean(mG && mG.formality <= 2);
        rpBaseShortPatShirt = Boolean(
          bG && bG.category === "shirt" && bG.sleeveType === "short" && bG.pattern !== "solid"
        );
        if (mG && mG.pattern === "patchwork" && bG && bG.formality >= 4) {
          baseRolePen = penMidPatchDress;
        }
      }

      const slotKeyNumPrefix = useBigIntKey
        ? 0
        : dIdx +
          (mIdx < 0 ? SLOT_EMPTY_NUM : mIdx) * SLOT_MID_MUL_NUM +
          (bIdx < 0 ? SLOT_EMPTY_NUM : bIdx) * SLOT_BLZ_MUL_NUM +
          (oIdx < 0 ? SLOT_EMPTY_NUM : oIdx) * SLOT_OUT_MUL_NUM +
          SLOT_EMPTY_NUM * SLOT_TR_MUL_NUM;
      const slotKeyBigPrefix = useBigIntKey
        ? BigInt(dIdx) |
          (BigInt(mIdx < 0 ? SLOT_EMPTY_BIG : mIdx) << 16n) |
          (BigInt(bIdx < 0 ? SLOT_EMPTY_BIG : bIdx) << 32n) |
          (BigInt(oIdx < 0 ? SLOT_EMPTY_BIG : oIdx) << 48n) |
          (SLOT_EMPTY_BIG_N << 64n)
        : 0n;
      const dShapeBit = 1 << ((mIdx >= 0 ? 1 : 0) | (bIdx >= 0 ? 2 : 0) | (oIdx >= 0 ? 4 : 0));
      const step1Possible3 =
        seenStep1SlotKeys.size > 0 &&
        (step1DressShape ? (step1DressShape[dIdx] & dShapeBit) !== 0 : true);
      const dTw = twinOf[dIdx];
      const mTw3 = mIdx >= 0 ? twinOf[mIdx] : -1;
      const bTw3 = bIdx >= 0 ? twinOf[bIdx] : -1;
      const oTw3 = oIdx >= 0 ? twinOf[oIdx] : -1;
      const lbLenBit3 = 1 << (pieceCnt + 1);
      let upperLbPossible3 = upperAllInLb;
      if (upperLbPossible3 && lbTwinPairLenMask) {
        if (mTw3 >= 0 && (lbTwinPairLenMask[dTw * M + mTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
        else if (bTw3 >= 0 && (lbTwinPairLenMask[dTw * M + bTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
        else if (oTw3 >= 0 && (lbTwinPairLenMask[dTw * M + oTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
        else if (mTw3 >= 0 && bTw3 >= 0 && (lbTwinPairLenMask[mTw3 * M + bTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
        else if (mTw3 >= 0 && oTw3 >= 0 && (lbTwinPairLenMask[mTw3 * M + oTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
        else if (bTw3 >= 0 && oTw3 >= 0 && (lbTwinPairLenMask[bTw3 * M + oTw3] & lbLenBit3) === 0) upperLbPossible3 = false;
      }

      for (let si = 0; si < shoeMeta3.length; si++) {
        const sm = shoeMeta3[si];
        if ((upperPlum && sm.green) || (upperGreen && sm.plum)) continue;
        if (unmatchedAmbig3.length > 0) {
          let missLock = false;
          for (const lid of unmatchedAmbig3) {
            if (sm.shoe.id !== lid) {
              missLock = true;
              break;
            }
          }
          if (missLock) continue;
        }

        const slotKey: number | bigint = useBigIntKey
          ? slotKeyBigPrefix | (BigInt(sm.idx) << 80n)
          : slotKeyNumPrefix + sm.idx * SLOT_SHOE_MUL_NUM;
        if (step1Possible3 && seenStep1SlotKeys.has(slotKey)) continue;

        let verifiedLb: { entry: IndexedLookbook; matchType: "exact" | "semantic_twin" } | null = null;
        if (hasNonCanonicalLbHash) {
          const h = computeOutfitHashFromIndices(indexedGarments, dIdx, mIdx, bIdx, oIdx, -1, sm.idx);
          const byH = ctx.lookbookIndex.byHash.get(h);
          if (byH) verifiedLb = { entry: byH, matchType: "exact" };
        }
        if (
          !verifiedLb &&
          upperLbPossible3 &&
          sm.inLb &&
          (!lbTwinPairLenMask ||
            ((lbTwinPairLenMask[sm.tw * M + dTw] & lbLenBit3) !== 0 &&
              (mTw3 < 0 || (lbTwinPairLenMask[sm.tw * M + mTw3] & lbLenBit3) !== 0) &&
              (bTw3 < 0 || (lbTwinPairLenMask[sm.tw * M + bTw3] & lbLenBit3) !== 0) &&
              (oTw3 < 0 || (lbTwinPairLenMask[sm.tw * M + oTw3] & lbLenBit3) !== 0)))
        ) {
          verifiedLb = lookupVerifiedLookbookInt(
            ctx,
            slotKey,
            dIdx,
            mIdx,
            bIdx,
            oIdx,
            -1,
            sm.idx,
            scratchExact,
            scratchTwin
          );
        }

        let pairSum = upperAffSum;
        if (tasteLearning && hasAff[sm.idx]) {
          if (affIdx.length === 0) {
            pairSum = 0;
          } else if (affIdx.length === 1) {
            const other = affIdx[0];
            pairSum = other < sm.idx ? affinity.getPair(other, sm.idx) : affinity.getPair(sm.idx, other);
          } else {
            const len = insertSortedIdx(affIdx, affIdx.length, sm.idx, scratchAff);
            pairSum = affinity.sumSortedIndices(scratchAff, len);
          }
        }

        const n = pieceCnt + 1;
        const sMinF = sm.f < minF ? sm.f : minF;
        const sMaxF = sm.f > maxF ? sm.f : maxF;
        let deltaLBonus = fixedDeltaBonus;
        let contrastAdj = fixedContrastAdj;
        if (fixedDeltaL < 0) {
          const deltaL = Math.round(Math.abs(shownTop.oklch.L - sm.shoe.oklch.L) * 100) / 100;
          deltaLBonus = deltaL >= 0.35 ? 5 : deltaL >= 0.18 ? 3 : 0;
          if (effContrast !== 0) {
            contrastAdj = Math.max(-2.5, Math.min(2.5, effContrast * (deltaL - 0.28) * 6.0));
          }
        }
        let colorScore = utColorBaseNoDelta + deltaLBonus;
        if (allowBlackBonus && sm.isBlack) colorScore += 2;
        else if (allowBrownBonus && sm.isBrown) colorScore += 3;
        if (sm.isBrown && dIsBlack) colorScore -= 5;
        colorScore += eveningAdj;
        if (effBold !== 0) {
          const sMaxC = sm.c > maxC ? sm.c : maxC;
          const meanC = (cSum + sm.c) / n;
          const chromaNorm = clamp01((meanC * 0.55 + sMaxC * 0.45) / 0.14);
          const colorBoldness = round2(clamp01(chromaNorm * 0.65 + ((accCnt + sm.accent) / n) * 0.45));
          colorScore += Math.max(-3.5, Math.min(3.5, effBold * (colorBoldness - 0.42) * 6.5));
        }
        if (effContrast !== 0) colorScore += contrastAdj;
        if (colorScore < 8) colorScore = 8;
        else if (colorScore > 30) colorScore = 30;

        let patternScore = patCount === 0 && !rich && sm.richTex ? 14 : utBasePattern;
        if (effPattern !== 0) {
          const sPatMax = sm.patScore > patMax ? sm.patScore : patMax;
          const patternIntensity = round2(clamp01(sPatMax * 0.72 + ((patSum + sm.patScore) / n) * 0.4));
          patternScore += Math.max(-2.5, Math.min(2.5, effPattern * (patternIntensity - 0.35) * 4.5));
        }
        if (patternScore < 4) patternScore = 4;
        else if (patternScore > 15) patternScore = 15;

        let weatherScore = baseWeather;
        if (needsBootWarmth) {
          const pts = sm.isClosedBoot ? baseWarmth + 0.85 : baseWarmth;
          weatherScore = Math.max(6, Math.round(20 - Math.abs(pts - idealWarmth) * 2.4));
          if (activeRain) {
            weatherScore = rainShellSafe
              ? Math.min(20, weatherScore + 2)
              : Math.max(5, weatherScore - 3);
          }
        }

        let mech = 7;
        if (isMenswear) {
          if (upperBaseMech > 0) mech = Math.min(10, mech + upperBaseMech);
          if (mode === "evening_drinks" && sm.isChelsea) mech = Math.min(10, mech + 1.2);
        } else if (isWomenswear) {
          if (dIsMidi) {
            if (sm.isElevatedWomens) mech += 2.5;
            else if (sm.isHighTopSnk) mech -= 2.5;
          } else if (dIsMini && sm.isMiniPartner) {
            mech += 2.0;
          }
          if (upperBaseMech > 0) mech = Math.min(10, mech + upperBaseMech);
          if (mode === "evening_drinks" && sm.isEveWomensShoe) mech = Math.min(10, mech + 1.0);
        } else {
          if (upperBaseMech > 0) mech = Math.min(10, mech + upperBaseMech);
          if (mode === "evening_drinks" && sm.isClosedBoot) mech = Math.min(10, mech + 1.0);
        }
        const mechScore = Math.max(1, Math.min(10, Math.round(mech * 10) / 10));

        const avgFormality = round2((fSum + sm.f) / n);
        let tasteScore = 6.8 - Math.abs(avgFormality - targetF) * 1.8;
        const hasHighLowClash = sMinF <= 2 && sMaxF >= 4;
        if (effCohesion > 0) {
          tasteScore += hasHighLowClash
            ? -Math.min(3.5, effCohesion * Math.max(0, sMaxF - sMinF) * 1.4)
            : Math.min(0.9, effCohesion * 0.8);
        } else if (effCohesion < 0 && hasHighLowClash) {
          tasteScore += Math.min(1.5, Math.abs(effCohesion) * 1.4);
        }
        if (useArchivePen) {
          let rp = baseRolePen;
          if (sm.f >= 4) {
            if (rpOuterCasual && penOuterCasBoot > rp) rp = penOuterCasBoot;
            if (rpBaseShortPatShirt && penShortPatBoot > rp) rp = penShortPatBoot;
          } else if (sm.f <= 2 && rpMidCasual && penKnitCasSnk > rp) {
            rp = penKnitCasSnk;
          }
          tasteScore -= rp;
        }
        tasteScore -= recPen + sm.recent;
        if (tasteLearning) {
          tasteScore += Math.max(-2.5, Math.min(3.0, pairSum));
        }
        if (verifiedLb !== null) tasteScore += 2.2;
        tasteScore = Math.max(1, Math.min(10, Math.round(tasteScore * 10) / 10));

        const totalScore = Math.min(
          99,
          Math.round(colorScore + patternScore + weatherScore + peelScore + mechScore + tasteScore)
        );
        pushToBucketStore(store, prioritizeLb, slotKey, totalScore, verifiedLb);
      }
    }
  }
}

function drainMixedRadixBuckets(
  ctx: SolveContext,
  store: BucketStore,
  limit: number,
  lockedSet: Set<string>,
  excludeHashes: Set<string>,
  archivedFilter: ArchivedFilter | undefined,
  archivedTwinIntKeys: Set<number | bigint> | null,
  hasArchivedFilter: boolean,
  twinMap: Map<string, string>,
  inspectHash: string | null,
  onInspectHash:
    | ((hit: {
        outfit: ScoredOutfit;
        inResult: boolean;
        reason: "in_board" | "diversity_skipped" | "outside_top_limit";
        totalScoredRank: number;
      } | null) => void)
    | undefined,
  scratchExact: Int32Array,
  scratchTwin: Int32Array
): ScoredOutfit[] {
  const { meta, intLookbookIndex } = ctx;
  const { indexedGarments, useBigIntKey, twinOf } = meta;
  const { inAnyLookbookTwin, hasNonCanonicalLbHash } = intLookbookIndex;
  const { numBucketBufs, numBucketLens, bigBuckets } = store;
  const prioritizeLb = ctx.prioritizeLookbooks;
  const resolvedBuckets: Array<ResolvedBucketItem[] | null> = new Array(400).fill(null);

  const isArchivedFast = (
    signatureHash: string,
    tIdx: number,
    mIdx: number,
    bIdx: number,
    oIdx: number,
    trIdx: number,
    fIdx: number
  ): boolean => {
    if (!hasArchivedFilter || !archivedFilter) return false;
    if (archivedFilter.hashes.has(signatureHash)) return true;
    if (archivedTwinIntKeys !== null) {
      if (archivedTwinIntKeys.size === 0) return false;
      let len = 0;
      scratchTwin[len++] = twinOf[tIdx];
      if (mIdx >= 0) scratchTwin[len++] = twinOf[mIdx];
      if (bIdx >= 0) scratchTwin[len++] = twinOf[bIdx];
      if (oIdx >= 0) scratchTwin[len++] = twinOf[oIdx];
      if (trIdx >= 0) scratchTwin[len++] = twinOf[trIdx];
      scratchTwin[len++] = twinOf[fIdx];
      insertionSortInt32(scratchTwin, len);
      const twinKey = useBigIntKey
        ? encodeSortedTupleBigInt(scratchTwin, len)
        : encodeSortedTupleNumber(scratchTwin, len);
      return archivedTwinIntKeys.has(twinKey);
    }
    const ids: string[] = [indexedGarments[tIdx].id];
    if (mIdx >= 0) ids.push(indexedGarments[mIdx].id);
    if (bIdx >= 0) ids.push(indexedGarments[bIdx].id);
    if (oIdx >= 0) ids.push(indexedGarments[oIdx].id);
    if (trIdx >= 0) ids.push(indexedGarments[trIdx].id);
    ids.push(indexedGarments[fIdx].id);
    return archivedFilter.twinKeys.has(computeTwinKeyFromIds(ids, twinMap));
  };

  const resolveBucket = (b: number): ResolvedBucketItem[] => {
    const cached = resolvedBuckets[b];
    if (cached !== null) return cached;
    const rawLen = useBigIntKey ? (bigBuckets[b]?.length ?? 0) : numBucketLens[b];
    if (rawLen === 0) {
      resolvedBuckets[b] = [];
      return [];
    }
    const items: ResolvedBucketItem[] = [];
    if (useBigIntKey) {
      const raw = bigBuckets[b]!;
      for (let i = 0; i < rawLen; i++) {
        const slotKey = raw[i];
        const [topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx] = decodeSlotKeyBigInt(slotKey);
        const signatureHash = computeOutfitHashFromIndices(
          indexedGarments,
          topIdx,
          midIdx,
          blzIdx,
          outIdx,
          trIdx,
          shoeIdx
        );
        if (excludeHashes.has(signatureHash)) continue;
        if (isArchivedFast(signatureHash, topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx)) continue;
        items.push({ slotKey, topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx, signatureHash });
      }
    } else {
      const buf = numBucketBufs[b]!;
      for (let i = 0; i < rawLen; i++) {
        const slotKey = buf[i];
        const [topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx] = decodeSlotKeyNumber(slotKey);
        const signatureHash = computeOutfitHashFromIndices(
          indexedGarments,
          topIdx,
          midIdx,
          blzIdx,
          outIdx,
          trIdx,
          shoeIdx
        );
        if (excludeHashes.has(signatureHash)) continue;
        if (isArchivedFast(signatureHash, topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx)) continue;
        items.push({ slotKey, topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx, signatureHash });
      }
    }
    if (items.length > 1) {
      items.sort((a, c) => compareSignatureHashAsc(a.signatureHash, c.signatureHash));
      let write = 1;
      for (let i = 1; i < items.length; i++) {
        if (items[i].signatureHash !== items[write - 1].signatureHash) {
          items[write++] = items[i];
        }
      }
      items.length = write;
    }
    resolvedBuckets[b] = items;
    return items;
  };

  const lookupLookbookPath = (item: ResolvedBucketItem): string | null => {
    if (hasNonCanonicalLbHash) {
      const byH = ctx.lookbookIndex.byHash.get(item.signatureHash);
      if (byH) return byH.filePath;
    }
    if (
      !inAnyLookbookTwin[item.topIdx] ||
      (item.midIdx >= 0 && !inAnyLookbookTwin[item.midIdx]) ||
      (item.blzIdx >= 0 && !inAnyLookbookTwin[item.blzIdx]) ||
      (item.outIdx >= 0 && !inAnyLookbookTwin[item.outIdx]) ||
      (item.trIdx >= 0 && !inAnyLookbookTwin[item.trIdx]) ||
      !inAnyLookbookTwin[item.shoeIdx]
    ) {
      return null;
    }
    const hit = lookupVerifiedLookbookInt(
      ctx,
      item.slotKey,
      item.topIdx,
      item.midIdx,
      item.blzIdx,
      item.outIdx,
      item.trIdx,
      item.shoeIdx,
      scratchExact,
      scratchTwin
    );
    return hit ? hit.entry.filePath : null;
  };

  const diverse: ScoredOutfit[] = [];
  const diverseByHash = new Map<string, ScoredOutfit>();
  const usedTopTr = new Map<string, number>();
  const usedLookbooks = new Set<string>();
  let skippedInspectByDiversity = false;
  let inspectFoundRank = -1;
  let inspectFoundItem: ResolvedBucketItem | null = null;
  let rankOffset = 0;

  for (let b = 399; b >= 0; b--) {
    if (diverse.length >= limit && (!inspectHash || inspectFoundRank > 0)) break;
    if ((useBigIntKey ? (bigBuckets[b]?.length ?? 0) : numBucketLens[b]) === 0) continue;
    const items = resolveBucket(b);
    if (items.length === 0) continue;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (inspectHash && inspectFoundRank < 0 && item.signatureHash === inspectHash) {
        inspectFoundRank = rankOffset + i + 1;
        inspectFoundItem = item;
      }

      if (diverse.length >= limit) continue;

      const lbImage = b >= 200 || (!prioritizeLb && intLookbookIndex.byTwinIntKey.size > 0)
        ? lookupLookbookPath(item)
        : null;
      if (lbImage && usedLookbooks.has(lbImage)) {
        if (inspectHash && item.signatureHash === inspectHash) {
          skippedInspectByDiversity = true;
        }
        continue;
      }

      const focalKey =
        item.blzIdx >= 0
          ? indexedGarments[item.blzIdx].id
          : item.midIdx >= 0
            ? indexedGarments[item.midIdx].id
            : item.outIdx >= 0
              ? indexedGarments[item.outIdx].id
              : "solo";
      const baseTop = indexedGarments[item.topIdx];
      const bottomKey =
        item.trIdx >= 0 ? indexedGarments[item.trIdx].id : `1p:${baseTop.id}`;
      const topTrKey = `${baseTop.colorFamily}::${bottomKey}::${focalKey}`;
      if ((usedTopTr.get(topTrKey) || 0) >= 1 && lockedSet.size === 0) {
        if (inspectHash && item.signatureHash === inspectHash) {
          skippedInspectByDiversity = true;
        }
        continue;
      }

      const materialized = materializeWinner(ctx, item, scratchExact, scratchTwin);
      diverse.push(materialized);
      diverseByHash.set(materialized.signatureHash, materialized);
      if (lbImage) usedLookbooks.add(lbImage);
      usedTopTr.set(topTrKey, (usedTopTr.get(topTrKey) || 0) + 1);
    }

    rankOffset += items.length;
  }

  if (diverse.length < limit) {
    for (let b = 399; b >= 0; b--) {
      if (diverse.length >= limit) break;
      const items = resolvedBuckets[b];
      if (!items || items.length === 0) continue;
      for (let i = 0; i < items.length; i++) {
        if (diverse.length >= limit) break;
        const item = items[i];
        if (diverseByHash.has(item.signatureHash)) continue;
        const lbImage = lookupLookbookPath(item);
        if (lbImage && usedLookbooks.has(lbImage)) {
          if (inspectHash && item.signatureHash === inspectHash) {
            skippedInspectByDiversity = true;
          }
          continue;
        }
        const materialized = materializeWinner(ctx, item, scratchExact, scratchTwin);
        diverse.push(materialized);
        diverseByHash.set(materialized.signatureHash, materialized);
        if (lbImage) usedLookbooks.add(lbImage);
      }
    }
  }

  if (inspectHash && onInspectHash) {
    if (inspectFoundRank < 0 || !inspectFoundItem) {
      onInspectHash(null);
    } else {
      const inBoard = diverseByHash.get(inspectHash);
      if (inBoard) {
        onInspectHash({
          outfit: inBoard,
          inResult: true,
          reason: "in_board",
          totalScoredRank: inspectFoundRank,
        });
      } else {
        onInspectHash({
          outfit: materializeWinner(ctx, inspectFoundItem, scratchExact, scratchTwin),
          inResult: false,
          reason: skippedInspectByDiversity ? "diversity_skipped" : "outside_top_limit",
          totalScoredRank: inspectFoundRank,
        });
      }
    }
  }

  return diverse;
}

export function generateRankedOutfits(
  allGarments: Garment[],
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  options: {
    limit?: number;
    lockedIds?: string[];
    excludeHashes?: Set<string>;
    archivedFilter?: ArchivedFilter;
    overrideWishlist?: boolean;
    allowPinFallback?: boolean;
    inspectHash?: string;
    onInspectHash?: (hit: {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null) => void;
  } = {}
): ScoredOutfit[] {
  const cfg = loadConfig();
  const limit = options.limit ?? 12;
  const lockedSet = new Set(options.lockedIds || []);
  const excludeHashes = options.excludeHashes || new Set<string>();
  const archivedFilter = options.archivedFilter;
  const nowMs = Date.now();
  const archiveSignals =
    cfg.tasteProfile?.includeArchiveSignals !== false
      ? buildArchiveTasteSignals(allGarments)
      : undefined;

  const twinMap = buildTwinCanonicalMap(allGarments);
  const pool = filterEligibleGarments(allGarments, mode, options.overrideWishlist, cfg);
  for (const lid of lockedSet) {
    if (!pool.some((p) => p.id === lid)) {
      const found = allGarments.find((g) => g.id === lid);
      if (found) pool.push(found);
    }
  }
  const poolById = new Map(pool.map((g) => [g.id, g]));
  const allowPinFallback = Boolean(options.allowPinFallback && lockedSet.size > 0);
  const ctx = buildSolveContext(
    cfg,
    mode,
    weather,
    affinityMap,
    lookbooks,
    lockedSet,
    twinMap,
    poolById,
    archiveSignals,
    nowMs
  );
  const { meta, pack, intLookbookIndex } = ctx;
  const { idToIdx, indexedGarments, useBigIntKey, twinOf } = meta;
  const { inAnyLookbookTwin } = intLookbookIndex;
  const M = indexedGarments.length;
  const step1TopTrShape = lookbooks.length > 0 && M <= 512 ? new Uint8Array(M * M) : null;
  const step1DressShape = lookbooks.length > 0 && M <= 512 ? new Uint8Array(M) : null;
  const scratchAff = new Int32Array(6);
  const scratchExact = new Int32Array(6);
  const scratchTwin = new Int32Array(6);
  const archivedTwinIntKeys = buildArchivedTwinIntSet(archivedFilter, meta);
  const hasArchivedFilter = Boolean(
    archivedFilter && (archivedFilter.hashes.size > 0 || archivedFilter.twinKeys.size > 0)
  );

  const isMenswear = pack.id === "menswear";
  const isWomenswear = pack.id === "womenswear";
  const rolePen = ctx.rolePairPenalties;
  const pens: Step2RolePenalties = {
    useArchivePen: rolePen !== null,
    penOuterCasBoot: rolePen !== null ? rolePen.get("outer_casual+footwear_dress") || 0 : 0,
    penMidPatchDress: rolePen !== null ? rolePen.get("mid_patchwork+shirt_dress") || 0 : 0,
    penShortPatBoot: rolePen !== null ? rolePen.get("shirt_short_pattern+footwear_dress") || 0 : 0,
    penTopCasTr: rolePen !== null ? rolePen.get("top_casual+trousers_tailored") || 0 : 0,
    penKnitCasSnk: rolePen !== null ? rolePen.get("knit_casual+sneakers") || 0 : 0,
    penTrGraphic: rolePen !== null ? rolePen.get("trousers_graphic_statement") || 0 : 0,
  };
  const activeRain = ctx.activeRainRisk;

  // 400 exact mixed-radix buckets: hasLbPrioritized * 200 + totalScore * 2 + isExactLb
  const store: BucketStore = {
    useBigIntKey,
    numBucketBufs: useBigIntKey ? [] : new Array(400).fill(null),
    numBucketLens: useBigIntKey ? new Int32Array(0) : new Int32Array(400),
    bigBuckets: useBigIntKey ? new Array(400).fill(null) : [],
  };
  const seenStep1SlotKeys = new Set<number | bigint>();

  // 1. Pre-baked lookbooks
  if (lookbooks.length > 0) {
    evaluateStep1Lookbooks(
      ctx,
      lookbooks,
      poolById,
      pool,
      twinMap,
      lockedSet,
      mode,
      weather,
      allowPinFallback,
      store,
      seenStep1SlotKeys,
      step1TopTrShape,
      step1DressShape,
      scratchAff,
      scratchExact,
      scratchTwin
    );
  }

  // 2. Separates combinatorial search
  const shirts = pool.filter((g) => g.category === "shirt" && g.subcategory !== "overshirt");
  const polosAndTees = pool.filter((g) => g.category === "polo_tee" || g.subcategory === "knit_polo");
  const midLayers = pool.filter(
    (g) => (g.category === "knitwear" && g.subcategory !== "knit_polo") || g.subcategory === "waistcoat"
  );
  const blazers = pool.filter((g) => isBlazerGarment(g));
  const outerwears = pool.filter((g) => g.category === "outerwear" || g.subcategory === "overshirt");
  const trousersList = pool.filter((g) => isBottomGarment(g));
  const dressesList = pool.filter((g) => g.category === "dress_jumpsuit");
  const footwearList = pool.filter((g) => g.category === "footwear");

  const prioritizeLocked = (arr: Garment[], cap: number) => {
    const pinned = arr.filter((g) => lockedSet.has(g.id));
    const rest = arr.filter((g) => !lockedSet.has(g.id));
    return [...pinned, ...rest].slice(0, Math.max(cap, pinned.length));
  };

  const soloKnitTops =
    shirts.length === 0 && polosAndTees.length === 0
      ? midLayers.filter((m) => m.subcategory !== "waistcoat")
      : allowPinFallback
        ? midLayers.filter((m) => m.subcategory !== "waistcoat" && lockedSet.has(m.id))
        : [];
  let topCandidates = [
    ...prioritizeLocked(shirts, 16),
    ...prioritizeLocked(polosAndTees, 14),
    ...prioritizeLocked(soloKnitTops, 10),
  ];
  let trCandidates = prioritizeLocked(trousersList, 24);
  const baseShoeCandidates = prioritizeLocked(footwearList, 5).filter((shoe) => {
    if (
      activeRain &&
      ctx.blockSuedeInRain &&
      shoe.suede &&
      !(allowPinFallback && lockedSet.has(shoe.id))
    ) {
      return false;
    }
    if (
      mode === "sharp_tailoring" &&
      lockedSet.size === 0 &&
      isWomenswear &&
      shoe.subcategory === "sneakers"
    ) {
      return false;
    }
    return true;
  });

  if (topCandidates.length && trCandidates.length && baseShoeCandidates.length) {
    let layerCombos: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
      { mid: null, blz: null, out: null },
    ];
    for (const b of blazers) layerCombos.push({ mid: null, blz: b, out: null });
    for (const o of outerwears) layerCombos.push({ mid: null, blz: null, out: o });
    const coldOuters =
      weather.effectiveTempC <= 11 ? outerwears.filter(isColdLayeringOuterwear) : [];
    for (const m of prioritizeLocked(midLayers, 18)) {
      layerCombos.push({ mid: m, blz: null, out: null });
      if (m.subcategory === "waistcoat") {
        for (const b of blazers.filter((x) => x.colorFamily === m.colorFamily)) {
          layerCombos.push({ mid: m, blz: b, out: null });
        }
      }
      if (coldOuters.length > 0) {
        for (const o of coldOuters) layerCombos.push({ mid: m, blz: null, out: o });
      }
    }

    let shoeCandidates2 = baseShoeCandidates;
    let skipStep2 = false;
    const ambiguousLocks2: string[] = [];

    if (lockedSet.size > 0) {
      const inTop = new Set(topCandidates.map((g) => g.id));
      const inTr = new Set(trCandidates.map((g) => g.id));
      const inShoe = new Set(shoeCandidates2.map((g) => g.id));
      const inMid = new Set<string>();
      const inBlz = new Set<string>();
      const inOut = new Set<string>();
      for (const lc of layerCombos) {
        if (lc.mid) inMid.add(lc.mid.id);
        if (lc.blz) inBlz.add(lc.blz.id);
        if (lc.out) inOut.add(lc.out.id);
      }

      for (const lid of lockedSet) {
        const hits =
          (inTop.has(lid) ? 1 : 0) +
          (inTr.has(lid) ? 1 : 0) +
          (inShoe.has(lid) ? 1 : 0) +
          (inMid.has(lid) ? 1 : 0) +
          (inBlz.has(lid) ? 1 : 0) +
          (inOut.has(lid) ? 1 : 0);
        if (hits === 0) {
          skipStep2 = true;
          break;
        }
        if (hits === 1) {
          if (inTop.has(lid)) topCandidates = topCandidates.filter((g) => g.id === lid);
          else if (inTr.has(lid)) trCandidates = trCandidates.filter((g) => g.id === lid);
          else if (inShoe.has(lid)) shoeCandidates2 = shoeCandidates2.filter((g) => g.id === lid);
          else if (inMid.has(lid)) layerCombos = layerCombos.filter((lc) => lc.mid?.id === lid);
          else if (inBlz.has(lid)) layerCombos = layerCombos.filter((lc) => lc.blz?.id === lid);
          else layerCombos = layerCombos.filter((lc) => lc.out?.id === lid);
        } else {
          ambiguousLocks2.push(lid);
        }
      }
    }

    if (!skipStep2 && topCandidates.length && trCandidates.length && shoeCandidates2.length && layerCombos.length) {
      trCandidates = trCandidates.filter((tr) => {
        if (
          tr.subcategory === "joggers_shorts" &&
          !lockedSet.has(tr.id) &&
          (mode !== "casual_weekend" || weather.effectiveTempC < 17)
        ) {
          return false;
        }
        if (
          mode !== "casual_weekend" &&
          !tr.officeFriendly &&
          !(mode === "evening_drinks" && isEveningSmartDenim(tr)) &&
          !lockedSet.has(tr.id)
        ) {
          return false;
        }
        if (mode === "sharp_tailoring" && lockedSet.size === 0) {
          if (tr.subcategory === "jeans") return false;
          if (isWomenswear && tr.subcategory === "denim_skirt") return false;
        }
        return true;
      });

      const inTr2 = ambiguousLocks2.length > 0 ? new Set(trCandidates.map((g) => g.id)) : null;
      const inShoe2 = ambiguousLocks2.length > 0 ? new Set(shoeCandidates2.map((g) => g.id)) : null;
      const trAmbigLocks =
        ambiguousLocks2.length > 0 ? ambiguousLocks2.filter((lid) => inTr2!.has(lid)) : [];
      const shoeAmbigLocks =
        ambiguousLocks2.length > 0 ? ambiguousLocks2.filter((lid) => inShoe2!.has(lid)) : [];

      const trMetaList: Step2TrMeta[] = trCandidates.map((tr) => {
        const idx = idToIdx.get(tr.id)!;
        const isMidi = isWomenswear && MIDI_HEMLINE_SUBCATEGORIES.has(tr.subcategory);
        const isMini = isWomenswear && !isMidi && MINI_KNEE_SUBCATEGORIES.has(tr.subcategory);
        return {
          id: tr.id,
          idx,
          tw: twinOf[idx],
          colorFamily: tr.colorFamily,
          fabric: tr.fabric,
          oklchL: tr.oklch.L,
          warmth07: tr.warmth * 0.7,
          fitCode: encodeFitSilhouetteCode(tr.fitSilhouette),
          suitGroup: tr.suitGroup || null,
          isBlackAnchor: BLACK_SHOE_ANCHOR_FAMILIES.has(tr.colorFamily),
          isBrownAnchor: BROWN_SHOE_ANCHOR_FAMILIES.has(tr.colorFamily),
          isBlack: tr.colorFamily === "black",
          isNavy: tr.colorFamily === "navy",
          isMidi,
          isMini,
          isWomensTrousers: isWomenswear && !isMidi && !isMini && tr.category === "trousers",
          pat: meta.isPat[idx] === 1,
          patScore: meta.patScore[idx],
          accent: meta.isAccent[idx],
          richTex: meta.hasRichTex[idx] === 1,
          plum: meta.isPlum[idx] === 1,
          green: meta.isGreen[idx] === 1,
          f: meta.formality[idx],
          c: meta.chroma[idx],
          recent: meta.recentPenalty[idx],
          inLb: inAnyLookbookTwin[idx] === 1,
          isShorts: tr.subcategory === "joggers_shorts",
          isSkirt: tr.category === "skirt",
          isSlimCargo: tr.subcategory === "cargo_trousers" && tr.fitSilhouette === "slim_tapered",
          isGraphic: tr.pattern === "graphic_print",
          isDelicateMaxiHemBlocked:
            activeRain && !isMenswear && meta.isDelicateMaxiHem[idx] === 1 && !lockedSet.has(tr.id),
        };
      });

      const shoeMetaList: Step2ShoeMeta[] = shoeCandidates2.map((shoe) => {
        const idx = idToIdx.get(shoe.id)!;
        const fwSub = shoe.subcategory;
        return {
          id: shoe.id,
          idx,
          tw: twinOf[idx],
          patScore: meta.patScore[idx],
          accent: meta.isAccent[idx],
          richTex: meta.hasRichTex[idx] === 1,
          plum: meta.isPlum[idx] === 1,
          green: meta.isGreen[idx] === 1,
          f: meta.formality[idx],
          c: meta.chroma[idx],
          recent: meta.recentPenalty[idx],
          inLb: inAnyLookbookTwin[idx] === 1,
          isChelsea: fwSub === "chelsea_boots",
          isBlack: shoe.colorFamily === "black",
          isBrown: shoe.colorFamily === "brown",
          isClosedBoot: CLOSED_BOOT_SUBCATEGORIES.has(fwSub),
          isElevatedWomens: ELEVATED_WOMENS_FOOTWEAR.has(fwSub),
          isHighTopSnk: fwSub === "high_top_sneakers",
          isMiniPartner:
            fwSub === "knee_boots" || fwSub === "loafers" || fwSub === "ballet_flats" || fwSub === "chelsea_boots",
          isEveWomensShoe:
            fwSub === "heels_pumps" || fwSub === "slingbacks" || fwSub === "ankle_boots" || fwSub === "knee_boots" || fwSub === "chelsea_boots",
          isUnisexWidePartner:
            CLOSED_BOOT_SUBCATEGORIES.has(fwSub) || fwSub === "derby_shoes" || fwSub === "loafers" || fwSub === "sneakers",
        };
      });

      if (trMetaList.length > 0 && shoeMetaList.length > 0) {
        const validUpperPairs = buildStep2ValidUpperPairs(
          ctx,
          topCandidates,
          layerCombos,
          shoeCandidates2[0],
          lockedSet,
          mode,
          ambiguousLocks2,
          inTr2,
          inShoe2,
          pens
        );
        if (validUpperPairs.length > 0) {
          if (useBigIntKey) {
            scanStep2SeparatesBig(
              ctx,
              mode,
              validUpperPairs,
              trMetaList,
              shoeMetaList,
              trAmbigLocks,
              shoeAmbigLocks,
              inShoe2,
              pens,
              store.bigBuckets,
              seenStep1SlotKeys,
              step1TopTrShape,
              scratchAff,
              scratchExact,
              scratchTwin
            );
          } else {
            scanStep2SeparatesNum(
              ctx,
              mode,
              validUpperPairs,
              trMetaList,
              shoeMetaList,
              trAmbigLocks,
              shoeAmbigLocks,
              inShoe2,
              pens,
              store.numBucketBufs,
              store.numBucketLens,
              seenStep1SlotKeys,
              step1TopTrShape,
              scratchAff,
              scratchExact,
              scratchTwin
            );
          }
        }
      }
    }
  }

  // 3. One-piece combinatorial search
  if (
    dressesList.length &&
    baseShoeCandidates.length &&
    !(mode === "sharp_tailoring" && lockedSet.size === 0 && isMenswear)
  ) {
    scanStep3OnePieces(
      ctx,
      mode,
      weather,
      dressesList,
      blazers,
      outerwears,
      midLayers,
      baseShoeCandidates,
      lockedSet,
      prioritizeLocked,
      pens,
      store,
      seenStep1SlotKeys,
      step1DressShape,
      scratchAff,
      scratchExact,
      scratchTwin
    );
  }

  // 4. 400-bucket mixed-radix lazy top-down drain
  const inspectHash = options.inspectHash && options.onInspectHash ? options.inspectHash : null;
  const diverse = drainMixedRadixBuckets(
    ctx,
    store,
    limit,
    lockedSet,
    excludeHashes,
    archivedFilter,
    archivedTwinIntKeys,
    hasArchivedFilter,
    twinMap,
    inspectHash,
    options.onInspectHash,
    scratchExact,
    scratchTwin
  );

  if (diverse.length === 0 && allowPinFallback && mode !== "casual_weekend") {
    return generateRankedOutfits(allGarments, "casual_weekend", weather, affinityMap, lookbooks, options);
  }
  return diverse;
}

export interface KnownOutfitComboRef {
  signatureHash: string | null;
  garmentIds: string[];
  title?: string;
  dayMode?: DayMode;
  filePath?: string | null;
  createdAt?: string | null;
}

const MODE_PROBE_ORDER: DayMode[] = [
  "office_smart",
  "casual_weekend",
  "sharp_tailoring",
  "evening_drinks",
  "zero_iron_rush",
];

function isBlockingLaundryForMode(garment: Garment, mode: DayMode): boolean {
  if (
    garment.laundryState === "in_hamper" ||
    garment.laundryState === "hang_drying" ||
    garment.laundryState === "dry_clean_queue" ||
    garment.laundryState === "airing_rest"
  ) {
    return true;
  }
  return mode === "zero_iron_rush" && garment.laundryState === "needs_ironing";
}

/**
 * Resolves an explicit `?outfit=<signatureHash>` link that did not appear in the
 * current Top-N `todayOutfits` board (ranking overflow, diversity skip, archive,
 * laundry state, scope toggle, pin mismatch, or mode/weather veto).
 */
export function resolveFocusedOutfit(
  focusHash: string,
  todayOutfits: ScoredOutfit[],
  allGarments: Garment[],
  mode: DayMode,
  weather: DailyForecastSummary,
  affinityMap: Map<string, number>,
  lookbooks: LookbookEntry[],
  archivedCombinations: ArchivedCombination[],
  archivedFilter: ArchivedFilter,
  options: {
    limit?: number;
    lockedIds?: string[];
    knownCombos?: KnownOutfitComboRef[];
    overrideWishlist?: boolean;
  } = {}
): FocusedOutfitResolution {
  if (todayOutfits.some((o) => o.signatureHash === focusHash)) {
    return { signatureHash: focusHash, status: "in_board", outfit: null };
  }

  const arch = archivedCombinations.find((a) => a.signatureHash === focusHash);
  if (arch) {
    return {
      signatureHash: focusHash,
      status: "archived",
      outfit: null,
      title: arch.title || undefined,
      lookbookImage: arch.lookbookImage || null,
      reason: arch.reason
        ? `This outfit is in your Archived Queue (${arch.reason}).`
        : "This outfit is in your Archived Queue.",
    };
  }
  if (archivedFilter.hashes.has(focusHash)) {
    return {
      signatureHash: focusHash,
      status: "archived",
      outfit: null,
      reason: "This outfit is in your Archived Queue.",
    };
  }

  const allById = new Map(allGarments.map((g) => [g.id, g]));
  const twinMap = buildTwinCanonicalMap(allGarments);
  const cfg = loadConfig();
  const lockedIds = options.lockedIds || [];
  const lockedSet = new Set(lockedIds);
  const limit = options.limit ?? 75;
  const allowWishlist = options.overrideWishlist ?? cfg.features.wishlistPreview;

  const combinedRefs: KnownOutfitComboRef[] = [
    ...lookbooks.map((lb) => ({
      signatureHash: lb.signatureHash,
      garmentIds: lb.garmentIds,
      title: lb.title,
      filePath: lb.filePath,
      createdAt: lb.createdAt ?? null,
    })),
    ...(options.knownCombos || []),
  ];

  let known: KnownOutfitComboRef | null = null;
  for (const entry of combinedRefs) {
    if (entry.signatureHash === focusHash) {
      known = entry;
      break;
    }
    if (!entry.signatureHash && entry.garmentIds.length > 0) {
      const resolvedForHash = entry.garmentIds
        .map((id) => allById.get(id))
        .filter((g): g is Garment => Boolean(g));
      if (resolvedForHash.length === entry.garmentIds.length) {
        const candidateSlots = assignSlotsFromResolvedGarments(resolvedForHash);
        if (candidateSlots && computeOutfitHash(candidateSlots) === focusHash) {
          known = entry;
          break;
        }
      }
    }
  }

  if (known) {
    const verifiedLb = known.filePath
      ? null
      : findVerifiedLookbook(known.garmentIds, focusHash, lookbooks, twinMap);
    const knownLookbookImage = known.filePath || verifiedLb?.entry.filePath || null;
    const knownLookbookVersion = known.filePath
      ? toMediaVersion(known.createdAt)
      : verifiedLb?.entry.version || null;

    if (isOutfitArchived(focusHash, known.garmentIds, archivedFilter, twinMap)) {
      return {
        signatureHash: focusHash,
        status: "archived",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "Matches a twin combination in your Archived Queue.",
      };
    }

    const resolved: Garment[] = [];
    let missingAny = known.garmentIds.length === 0;
    for (const gid of known.garmentIds) {
      const found = allById.get(gid);
      if (!found) {
        missingAny = true;
        break;
      }
      resolved.push(found);
    }
    if (missingAny) {
      return {
        signatureHash: focusHash,
        status: "not_found",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "One or more garments in this outfit are no longer in your closet.",
      };
    }

    const blockingLaundry = resolved.filter((g) => isBlockingLaundryForMode(g, mode));
    if (blockingLaundry.length > 0) {
      const blockingGarments: Array<{
        id: string;
        name: string;
        laundryState: LaundryState;
        status: InventoryStatus;
      }> = blockingLaundry.map((g) => ({
        id: g.id,
        name: g.name,
        laundryState: g.laundryState,
        status: g.status,
      }));
      return {
        signatureHash: focusHash,
        status: "in_laundry",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        blockingGarments,
        reason: `Currently unavailable: ${blockingLaundry
          .map((g) => `${g.name} (${g.laundryState.replace(/_/g, " ")})`)
          .join(", ")}.`,
      };
    }

    const blockingScope = resolved.filter(
      (g) =>
        g.category === "accessory" ||
        (g.status === "incoming" && !cfg.features.includeIncomingOrders) ||
        (g.status === "wishlist" && !allowWishlist)
    );
    if (blockingScope.length > 0) {
      const blockingGarments = blockingScope.map((g) => ({
        id: g.id,
        name: g.name,
        laundryState: g.laundryState,
        status: g.status,
      }));
      return {
        signatureHash: focusHash,
        status: "inactive_scope",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        blockingGarments,
        reason: `Hidden by active SCOPE filters (${blockingScope
          .map((g) => `${g.name}: ${g.status}`)
          .join(", ")}).`,
      };
    }

    if (lockedIds.length > 0 && lockedIds.some((id) => !known!.garmentIds.includes(id))) {
      return {
        signatureHash: focusHash,
        status: "pin_mismatch",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "Excluded by your currently pinned garment filter.",
      };
    }

    const slots = assignSlotsFromResolvedGarments(resolved);
    if (!slots) {
      return {
        signatureHash: focusHash,
        status: "not_found",
        outfit: null,
        title: known.title || undefined,
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        reason: "This outfit could not be reconstructed from current garment categories.",
      };
    }

    const archiveSignals =
      cfg.tasteProfile?.includeArchiveSignals !== false
        ? buildArchiveTasteSignals(allGarments, archivedCombinations)
        : undefined;
    const allowPinFallback = lockedSet.size > 0;
    const failsZeroIronCare =
      mode === "zero_iron_rush" && resolved.some((g) => g.careLevel === "needs_iron");
    const scored = failsZeroIronCare
      ? null
      : scoreOutfitCandidate(
          slots,
          mode,
          weather,
          affinityMap,
          lookbooks,
          lockedSet,
          archiveSignals,
          twinMap,
          allowPinFallback && lockedSet.has(slots.footwear.id),
          cfg
        );

    if (!scored) {
      const candidateModes = Array.from(
        new Set([known.dayMode, ...MODE_PROBE_ORDER].filter((m): m is DayMode => Boolean(m && m !== mode)))
      );
      let suggestedMode: DayMode | undefined;
      for (const probeMode of candidateModes) {
        const probeIronBlocked =
          probeMode === "zero_iron_rush" &&
          resolved.some((g) => g.laundryState === "needs_ironing" || g.careLevel === "needs_iron");
        if (probeIronBlocked) continue;
        if (
          scoreOutfitCandidate(
            slots,
            probeMode,
            weather,
            affinityMap,
            lookbooks,
            new Set(),
            archiveSignals,
            twinMap,
            false,
            cfg
          ) !== null
        ) {
          suggestedMode = probeMode;
          break;
        }
      }

      return {
        signatureHash: focusHash,
        status: "mode_or_weather_veto",
        outfit: null,
        title: known.title || formatOutfitPlusTitle(slots),
        lookbookImage: knownLookbookImage,
        lookbookVersion: knownLookbookVersion,
        ...(suggestedMode ? { suggestedMode } : {}),
        reason: suggestedMode
          ? `Filtered by current mode or weather rules — available under ${suggestedMode.replace(/_/g, " ").toUpperCase()}.`
          : "Filtered out by current mode or weather rules (rain suede shield, formality, or warmth).",
      };
    }

    let inspected: {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds,
      archivedFilter,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        inspected = hit;
      },
    });
    const hit = inspected as {
      outfit: ScoredOutfit;
      inResult: boolean;
      reason: "in_board" | "diversity_skipped" | "outside_top_limit";
      totalScoredRank: number;
    } | null;

    if (hit) {
      if (hit.reason === "in_board") {
        return { signatureHash: focusHash, status: "in_board", outfit: null };
      }
      return {
        signatureHash: focusHash,
        status: hit.reason,
        outfit: hit.outfit,
        totalScoredRank: hit.totalScoredRank,
        reason:
          hit.reason === "diversity_skipped"
            ? "Skipped by the board's diversity/duplicate-photo filter."
            : `Ranked #${hit.totalScoredRank} (outside Top ${limit} board).`,
      };
    }

    return {
      signatureHash: focusHash,
      status: "outside_top_limit",
      outfit: scored,
      reason: `Ranked outside the Top ${limit} board for this mode.`,
    };
  }

  let combHit: {
    outfit: ScoredOutfit;
    inResult: boolean;
    reason: "in_board" | "diversity_skipped" | "outside_top_limit";
    totalScoredRank: number;
  } | null = null;
  generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
    limit,
    lockedIds,
    archivedFilter,
    overrideWishlist: options.overrideWishlist,
    allowPinFallback: lockedIds.length > 0,
    inspectHash: focusHash,
    onInspectHash: (hit) => {
      combHit = hit;
    },
  });
  const directCombHit = combHit as {
    outfit: ScoredOutfit;
    inResult: boolean;
    reason: "in_board" | "diversity_skipped" | "outside_top_limit";
    totalScoredRank: number;
  } | null;
  if (directCombHit) {
    if (directCombHit.inResult) {
      return { signatureHash: focusHash, status: "in_board", outfit: null };
    }
    return {
      signatureHash: focusHash,
      status: directCombHit.reason,
      outfit: directCombHit.outfit,
      totalScoredRank: directCombHit.totalScoredRank,
      reason:
        directCombHit.reason === "diversity_skipped"
          ? "Skipped by the board's diversity/duplicate-photo filter."
          : `Ranked #${directCombHit.totalScoredRank} (outside Top ${limit} board).`,
    };
  }

  if (lockedIds.length > 0) {
    let unpinnedHit: { outfit: ScoredOutfit } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds: [],
      archivedFilter,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback: false,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        unpinnedHit = hit;
      },
    });
    const matchedUnpinned = unpinnedHit as { outfit: ScoredOutfit } | null;
    if (matchedUnpinned) {
      return {
        signatureHash: focusHash,
        status: "pin_mismatch",
        outfit: null,
        title: formatOutfitPlusTitle(matchedUnpinned.outfit.slots),
        reason: "Excluded by your currently pinned garment filter.",
      };
    }
  }

  if (archivedFilter.twinKeys.size > 0) {
    let unarchivedHit: { outfit: ScoredOutfit } | null = null;
    generateRankedOutfits(allGarments, mode, weather, affinityMap, lookbooks, {
      limit,
      lockedIds: [],
      archivedFilter: undefined,
      overrideWishlist: options.overrideWishlist,
      allowPinFallback: false,
      inspectHash: focusHash,
      onInspectHash: (hit) => {
        unarchivedHit = hit;
      },
    });
    const matchedUnarchived = unarchivedHit as { outfit: ScoredOutfit } | null;
    if (matchedUnarchived) {
      return {
        signatureHash: focusHash,
        status: "archived",
        outfit: null,
        title: formatOutfitPlusTitle(matchedUnarchived.outfit.slots),
        reason: "Matches a twin combination in your Archived Queue.",
      };
    }
  }

  return {
    signatureHash: focusHash,
    status: "not_found",
    outfit: null,
    reason: "This outfit link could not be found in your current wardrobe.",
  };
}

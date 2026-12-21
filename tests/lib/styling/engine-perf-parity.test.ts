import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  clearHeimdallGlobals,
  createTestWorkspace,
  extractSessionCookie,
  jsonResponse,
  makeJsonRequest,
  stubFetch,
  type TestWorkspace,
} from "@/../tests/helpers/env";
import { makeAuthUser, makeGarment, makeMenswearWardrobe, makeWeather } from "@/../tests/helpers/fixtures";
import { POST as actionsPOST } from "@/app/api/actions/route";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { createUser } from "@/lib/core/auth";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "@/lib/core/config";
import { runWithTenant } from "@/lib/core/tenant-context";
import {
  archiveCombination,
  getAllArchivedCombinations,
  insertGarmentsBatch,
  restoreArchivedCombination,
  type LookbookEntry,
} from "@/lib/db";
import {
  buildPairwiseAffinityLookup,
  buildSemanticKey,
  compareSignatureHashAsc,
  computeOutfitHash,
  decodeSlotKeyBigInt,
  decodeSlotKeyNumber,
  DENSE_AFFINITY_THRESHOLD,
  encodeSlotKeyBigInt,
  encodeSlotKeyNumber,
  filterEligibleGarments,
  generateRankedOutfits,
  isOutfitArchived,
  resolveFocusedOutfit,
  scoreOutfitCandidate,
  SLOT_KEY_NUMBER_LIMIT,
} from "@/lib/styling/engine";
import {
  buildTwinCanonicalMap,
  isColdLayeringOuterwear,
} from "@/lib/styling/garment-rules";
import { isBlazerGarment, isBottomGarment } from "@/lib/styling/style-packs";
import {
  buildArchiveTasteSignals,
  computeArchiveTasteSignals,
} from "@/lib/styling/taste-calibrator";
import { DEFAULT_LANE_WEIGHTS } from "@/shared/taste-lanes";
import type {
  ArchivedFilter,
  DailyForecastSummary,
  DayMode,
  Garment,
  OutfitSlots,
  ScoredOutfit,
  StylePackId,
} from "@/types";

const DAY_MODES: DayMode[] = [
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
];

const STYLE_PACKS: StylePackId[] = ["menswear", "womenswear", "unisex"];

const FIXED_NOW_MS = Date.parse("2026-12-20T09:00:00.000Z");

function daysAgoIso(days: number): string {
  return new Date(FIXED_NOW_MS - days * 86_400_000).toISOString();
}

/**
 * Brute-force reference oracle invoking `scoreOutfitCandidate()` directly
 * across Step 1 (lookbooks), Step 2 (separates), Step 3 (one-pieces),
 * sort, and diversity filtering — mirroring pre-P01 `generateRankedOutfits`.
 */
function oracleGenerateRankedOutfits(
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
    onScored?: (scored: ScoredOutfit[]) => void;
  } = {}
): ScoredOutfit[] {
  const cfg = loadConfig();
  const limit = options.limit ?? 12;
  const lockedSet = new Set(options.lockedIds || []);
  const excludeHashes = options.excludeHashes || new Set<string>();
  const archivedFilter = options.archivedFilter;
  const archiveSignals =
    cfg.tasteProfile?.includeArchiveSignals !== false
      ? computeArchiveTasteSignals(allGarments, getAllArchivedCombinations())
      : undefined;

  const twinMap = buildTwinCanonicalMap(allGarments);
  const pool = filterEligibleGarments(allGarments, mode, options.overrideWishlist);
  for (const lid of lockedSet) {
    if (!pool.some((p) => p.id === lid)) {
      const found = allGarments.find((g) => g.id === lid);
      if (found) pool.push(found);
    }
  }
  const poolById = new Map(pool.map((g) => [g.id, g]));
  const allowPinFallback = Boolean(options.allowPinFallback && lockedSet.size > 0);
  const scoredByHash = new Map<string, ScoredOutfit>();

  // Step 1: lookbooks
  for (const lb of lookbooks) {
    const resolved: Garment[] = [];
    let ok = true;
    for (const rawId of lb.garmentIds) {
      let g = poolById.get(rawId);
      if (!g) {
        const canonRaw = twinMap.get(rawId) || rawId;
        g = pool.find((cand) => cand.id === rawId || (twinMap.get(cand.id) || cand.id) === canonRaw);
      }
      if (!g) {
        ok = false;
        break;
      }
      resolved.push(g);
    }
    if (!ok) continue;
    const trousers = resolved.find((g) => isBottomGarment(g)) || null;
    const onePiece = resolved.find((g) => g.category === "dress_jumpsuit") || null;
    const footwear = resolved.find((g) => g.category === "footwear");
    if ((!trousers && !onePiece) || !footwear) continue;
    const blazer = resolved.find((g) => isBlazerGarment(g)) || null;
    const outerwear =
      resolved.find((g) => g.category === "outerwear" || g.subcategory === "overshirt") || null;
    let slots: OutfitSlots | null = null;
    if (onePiece && !trousers) {
      const extraMid =
        resolved.find(
          (g) =>
            g.id !== onePiece.id &&
            g.id !== footwear.id &&
            g.id !== blazer?.id &&
            g.id !== outerwear?.id
        ) || null;
      slots = { baseTop: onePiece, midLayer: extraMid, blazer, outerwear, trousers: null, footwear };
    } else if (trousers) {
      const uppers = resolved.filter(
        (g) =>
          g.id !== trousers.id &&
          g.id !== footwear.id &&
          g.id !== blazer?.id &&
          g.id !== outerwear?.id
      );
      if (uppers.length === 1) {
        slots = { baseTop: uppers[0], midLayer: null, blazer, outerwear, trousers, footwear };
      } else if (uppers.length > 1) {
        const shirtOrTee =
          uppers.find((u) => u.category === "shirt" || u.category === "polo_tee") || uppers[0];
        const knit = uppers.find((u) => u.id !== shirtOrTee.id) || null;
        slots = { baseTop: shirtOrTee, midLayer: knit, blazer, outerwear, trousers, footwear };
      }
    }
    if (!slots) continue;
    const candidate = scoreOutfitCandidate(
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
    if (
      candidate &&
      !excludeHashes.has(candidate.signatureHash) &&
      !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
    ) {
      scoredByHash.set(candidate.signatureHash, candidate);
    }
  }

  // Step 2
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
  const topCandidates = [
    ...prioritizeLocked(shirts, 16),
    ...prioritizeLocked(polosAndTees, 14),
    ...prioritizeLocked(soloKnitTops, 10),
  ];
  const trCandidates = prioritizeLocked(trousersList, 24);
  const shoeCandidates = prioritizeLocked(footwearList, 5);

  if (topCandidates.length && trCandidates.length && shoeCandidates.length) {
    const layerCombos: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
      { mid: null, blz: null, out: null },
    ];
    for (const b of blazers) layerCombos.push({ mid: null, blz: b, out: null });
    for (const o of outerwears) layerCombos.push({ mid: null, blz: null, out: o });
    for (const m of prioritizeLocked(midLayers, 18)) {
      layerCombos.push({ mid: m, blz: null, out: null });
      if (m.subcategory === "waistcoat") {
        for (const b of blazers.filter((x) => x.colorFamily === m.colorFamily)) {
          layerCombos.push({ mid: m, blz: b, out: null });
        }
      }
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          layerCombos.push({ mid: m, blz: null, out: o });
        }
      }
    }

    for (const top of topCandidates) {
      for (const tr of trCandidates) {
        for (const lc of layerCombos) {
          if (top.category === "knitwear" && lc.mid) continue;
          for (const shoe of shoeCandidates) {
            const candidate = scoreOutfitCandidate(
              { baseTop: top, midLayer: lc.mid, blazer: lc.blz, outerwear: lc.out, trousers: tr, footwear: shoe },
              mode,
              weather,
              affinityMap,
              lookbooks,
              lockedSet,
              archiveSignals,
              twinMap,
              allowPinFallback && lockedSet.has(shoe.id),
              cfg
            );
            if (
              candidate &&
              !excludeHashes.has(candidate.signatureHash) &&
              !scoredByHash.has(candidate.signatureHash) &&
              !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
            ) {
              scoredByHash.set(candidate.signatureHash, candidate);
            }
          }
        }
      }
    }
  }

  // Step 3
  if (dressesList.length && shoeCandidates.length) {
    const dressCandidates = prioritizeLocked(dressesList, 18);
    const onePieceLayers: { mid?: Garment | null; blz?: Garment | null; out?: Garment | null }[] = [
      { mid: null, blz: null, out: null },
    ];
    for (const b of blazers) {
      onePieceLayers.push({ mid: null, blz: b, out: null });
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          onePieceLayers.push({ mid: null, blz: b, out: o });
        }
      }
    }
    for (const o of outerwears) onePieceLayers.push({ mid: null, blz: null, out: o });
    for (const m of prioritizeLocked(
      midLayers.filter((x) => x.subcategory !== "waistcoat" && x.warmth <= 4),
      10
    )) {
      onePieceLayers.push({ mid: m, blz: null, out: null });
      if (weather.effectiveTempC <= 11) {
        for (const o of outerwears.filter(isColdLayeringOuterwear)) {
          onePieceLayers.push({ mid: m, blz: null, out: o });
        }
      }
    }

    for (const dress of dressCandidates) {
      for (const lc of onePieceLayers) {
        for (const shoe of shoeCandidates) {
          const candidate = scoreOutfitCandidate(
            { baseTop: dress, midLayer: lc.mid, blazer: lc.blz, outerwear: lc.out, trousers: null, footwear: shoe },
            mode,
            weather,
            affinityMap,
            lookbooks,
            lockedSet,
            archiveSignals,
            twinMap,
            allowPinFallback && lockedSet.has(shoe.id),
            cfg
          );
          if (
            candidate &&
            !excludeHashes.has(candidate.signatureHash) &&
            !scoredByHash.has(candidate.signatureHash) &&
            !isOutfitArchived(candidate.signatureHash, candidate.garmentIds, archivedFilter, twinMap)
          ) {
            scoredByHash.set(candidate.signatureHash, candidate);
          }
        }
      }
    }
  }

  const scored = [...scoredByHash.values()];
  scored.sort((a, b) => {
    if (!cfg.features.liveLookbookGeneration) {
      const aHas = a.lookbookImage ? 1 : 0;
      const bHas = b.lookbookImage ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
    }
    const scoreDiff = b.totalScore - a.totalScore;
    if (scoreDiff !== 0) return scoreDiff;
    const aExact = a.lookbookMatchType === "exact" ? 1 : 0;
    const bExact = b.lookbookMatchType === "exact" ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return compareSignatureHashAsc(a.signatureHash, b.signatureHash);
  });
  options.onScored?.(scored);

  const diverse: ScoredOutfit[] = [];
  const usedTopTr = new Map<string, number>();
  const usedLookbooks = new Set<string>();
  for (const item of scored) {
    if (diverse.length >= limit) break;
    if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) continue;
    const focalKey =
      item.slots.blazer?.id || item.slots.midLayer?.id || item.slots.outerwear?.id || "solo";
    const bottomKey = item.slots.trousers ? item.slots.trousers.id : `1p:${item.slots.baseTop.id}`;
    const topTrKey = `${item.slots.baseTop.colorFamily}::${bottomKey}::${focalKey}`;
    if ((usedTopTr.get(topTrKey) || 0) >= 1 && lockedSet.size === 0) continue;
    diverse.push(item);
    if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
    usedTopTr.set(topTrKey, (usedTopTr.get(topTrKey) || 0) + 1);
  }
  if (diverse.length < limit) {
    for (const item of scored) {
      if (diverse.length >= limit) break;
      if (item.lookbookImage && usedLookbooks.has(item.lookbookImage)) continue;
      if (!diverse.some((d) => d.signatureHash === item.signatureHash)) {
        diverse.push(item);
        if (item.lookbookImage) usedLookbooks.add(item.lookbookImage);
      }
    }
  }
  if (diverse.length === 0 && allowPinFallback && mode !== "casual_weekend") {
    return oracleGenerateRankedOutfits(allGarments, "casual_weekend", weather, affinityMap, lookbooks, options);
  }
  return diverse;
}

function makeEdgeCaseWardrobe(): Garment[] {
  return [
    makeGarment({ id: "e_sh_white", category: "shirt", subcategory: "dress_shirt", colorFamily: "white", oklch: { L: 0.94, C: 0.01, H: 220 }, formality: 4, warmth: 1, twinGroup: "twin_w", lastWornAt: daysAgoIso(1) }),
    makeGarment({ id: "e_sh_white2", category: "shirt", subcategory: "dress_shirt", colorFamily: "white", oklch: { L: 0.93, C: 0.01, H: 220 }, formality: 4, warmth: 1, twinGroup: "twin_w", lastWornAt: daysAgoIso(10) }),
    makeGarment({ id: "e_sh_pink", category: "shirt", subcategory: "dress_shirt", colorFamily: "pink", oklch: { L: 0.72, C: 0.11, H: 350 }, pattern: "bold_stripe", formality: 4, warmth: 1, lastWornAt: daysAgoIso(3) }),
    makeGarment({ id: "e_sh_puff", category: "shirt", subcategory: "puff_sleeve_blouse", colorFamily: "cream_stone", oklch: { L: 0.85, C: 0.02, H: 85 }, sleeveType: "short", formality: 4, warmth: 1 }),
    makeGarment({ id: "e_tee_grp", category: "polo_tee", subcategory: "graphic_tee", colorFamily: "navy", oklch: { L: 0.25, C: 0.05, H: 255 }, pattern: "graphic_print", formality: 1, warmth: 1, officeFriendly: false }),
    makeGarment({ id: "e_mid_wc", category: "blazer_suit", subcategory: "waistcoat", colorFamily: "navy", oklch: { L: 0.24, C: 0.04, H: 255 }, formality: 4, warmth: 2 }),
    makeGarment({ id: "e_mid_hood", category: "knitwear", subcategory: "hoodie_sweatshirt", colorFamily: "grey", oklch: { L: 0.55, C: 0.01, H: 240 }, pattern: "patchwork", fabric: "fleece", formality: 1, warmth: 3, officeFriendly: false }),
    makeGarment({ id: "e_mid_knit", category: "knitwear", subcategory: "merino_crewneck", colorFamily: "tan_camel", oklch: { L: 0.62, C: 0.07, H: 70 }, formality: 3, warmth: 3 }),
    makeGarment({ id: "e_blz_plum", category: "blazer_suit", subcategory: "structured_blazer", colorFamily: "burgundy_plum", oklch: { L: 0.34, C: 0.085, H: 12 }, pattern: "micro_houndstooth", formality: 4, warmth: 3, rainSafe: false }),
    makeGarment({ id: "e_blz_green", category: "blazer_suit", subcategory: "structured_blazer", colorFamily: "green", oklch: { L: 0.36, C: 0.075, H: 150 }, formality: 4, warmth: 3, rainSafe: false }),
    makeGarment({ id: "e_blz_navy", category: "blazer_suit", subcategory: "structured_blazer", colorFamily: "navy", oklch: { L: 0.25, C: 0.045, H: 255 }, formality: 4, warmth: 3, rainSafe: false, suitGroup: "suit_a" }),
    makeGarment({ id: "e_out_coat", category: "outerwear", subcategory: "overcoat", colorFamily: "charcoal", oklch: { L: 0.28, C: 0.01, H: 245 }, formality: 5, warmth: 5, rainSafe: true }),
    makeGarment({ id: "e_out_cas", category: "outerwear", subcategory: "casual_jacket", colorFamily: "olive", oklch: { L: 0.45, C: 0.055, H: 118 }, fitSilhouette: "relaxed_casual", fabric: "nylon_poly", formality: 2, warmth: 3, rainSafe: true }),
    makeGarment({ id: "e_tr_navy_ok", category: "trousers", subcategory: "wool_flannel", colorFamily: "navy", oklch: { L: 0.25, C: 0.045, H: 255 }, formality: 4, warmth: 4, suitGroup: "suit_a" }),
    makeGarment({ id: "e_tr_navy_bad", category: "trousers", subcategory: "wool_flannel", colorFamily: "navy", oklch: { L: 0.26, C: 0.04, H: 255 }, formality: 4, warmth: 4 }),
    makeGarment({ id: "e_tr_cargo", category: "trousers", subcategory: "cargo_trousers", colorFamily: "olive", oklch: { L: 0.46, C: 0.055, H: 118 }, fitSilhouette: "slim_tapered", formality: 2, warmth: 3, officeFriendly: false }),
    makeGarment({ id: "e_tr_shorts", category: "trousers", subcategory: "joggers_shorts", colorFamily: "cream_stone", oklch: { L: 0.80, C: 0.03, H: 82 }, formality: 1, warmth: 1, officeFriendly: false }),
    makeGarment({ id: "e_sk_maxi", category: "skirt", subcategory: "maxi_skirt", colorFamily: "black", oklch: { L: 0.16, C: 0.005, H: 240 }, fabric: "silk_satin", formality: 4, warmth: 2, rainSafe: false }),
    makeGarment({ id: "e_sk_denim", category: "skirt", subcategory: "denim_skirt", colorFamily: "navy", oklch: { L: 0.25, C: 0.04, H: 255 }, fabric: "denim", formality: 2, warmth: 2, officeFriendly: false }),
    makeGarment({ id: "e_dr_summer", category: "dress_jumpsuit", subcategory: "slip_dress", colorFamily: "black", oklch: { L: 0.16, C: 0.005, H: 240 }, fabric: "silk_satin", sleeveType: "sleeveless", formality: 4, warmth: 2, rainSafe: false }),
    makeGarment({ id: "e_fw_chelsea", category: "footwear", subcategory: "chelsea_boots", colorFamily: "black", oklch: { L: 0.16, C: 0.005, H: 240 }, fabric: "leather", formality: 4, warmth: 3, rainSafe: true }),
    makeGarment({ id: "e_fw_suede", category: "footwear", subcategory: "loafers", colorFamily: "brown", oklch: { L: 0.34, C: 0.06, H: 55 }, fabric: "suede", suede: true, formality: 3, warmth: 1, rainSafe: false }),
    makeGarment({ id: "e_fw_snk", category: "footwear", subcategory: "sneakers", colorFamily: "white", oklch: { L: 0.92, C: 0.01, H: 220 }, fabric: "leather", formality: 1, warmth: 2, rainSafe: true }),
  ];
}

describe("P01 engine performance & 0-diff parity", () => {
  let ws: TestWorkspace;
  let origDateNow: typeof Date.now;

  beforeEach(() => {
    origDateNow = Date.now;
    Date.now = () => FIXED_NOW_MS;
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    Date.now = origDateNow;
    await ws.cleanup();
  });

  it("matches the brute-force scoreOutfitCandidate oracle across 5 modes x 3 style packs x 3 weather profiles", () => {
    const user = makeAuthUser({ slug: "parity_matrix" });
    const wardrobe = makeEdgeCaseWardrobe();
    const byId = new Map(wardrobe.map((g) => [g.id, g]));

    const lbSlots: OutfitSlots = {
      baseTop: byId.get("e_sh_white")!,
      blazer: byId.get("e_blz_plum")!,
      trousers: byId.get("e_tr_navy_ok")!,
      footwear: byId.get("e_fw_chelsea")!,
    };
    const lbSlots2: OutfitSlots = {
      baseTop: byId.get("e_dr_summer")!,
      outerwear: byId.get("e_out_coat")!,
      trousers: null,
      footwear: byId.get("e_fw_chelsea")!,
    };
    const lookbooks: LookbookEntry[] = [
      {
        id: "lb_1",
        signatureHash: computeOutfitHash(lbSlots),
        semanticKey: buildSemanticKey(lbSlots),
        filePath: "/api/media/lookbooks/lb_1.webp",
        title: "Plum Blazer",
        garmentIds: ["e_sh_white", "e_blz_plum", "e_tr_navy_ok", "e_fw_chelsea"],
        createdAt: daysAgoIso(5),
      },
      {
        id: "lb_2",
        signatureHash: computeOutfitHash(lbSlots2),
        semanticKey: buildSemanticKey(lbSlots2),
        filePath: "/api/media/lookbooks/lb_2.webp",
        title: "Dress Coat",
        garmentIds: ["e_dr_summer", "e_out_coat", "e_fw_chelsea"],
        createdAt: daysAgoIso(4),
      },
    ];

    // Multi-pair 0.05-step affinities sensitive to IEEE-754 addition order
    const affinity = new Map<string, number>([
      ["e_blz_navy::e_sh_white", 0.35],
      ["e_blz_navy::e_tr_navy_ok", 0.15],
      ["e_fw_chelsea::e_sh_white", 0.25],
      ["e_fw_chelsea::e_tr_navy_ok", -0.1],
      ["e_sh_white::e_tr_navy_ok", 0.05],
      ["e_blz_green::e_mid_knit", 0.45],
      ["e_mid_knit::e_tr_navy_bad", 0.15],
      ["e_dr_summer::e_fw_chelsea", 0.55],
      ["e_fw_chelsea::e_out_cas", -0.35],
      ["e_out_cas::e_tee_grp", 0.2],
    ]);

    const weathers: Array<[string, DailyForecastSummary]> = [
      ["cool_rainy", makeWeather({ tempC: 8, rain: true })],
      ["mild_dry", makeWeather({ tempC: 11, rain: false })],
      ["warm_dry", makeWeather({ tempC: 20, rain: false })],
    ];

    runWithTenant(user, () => {
      insertGarmentsBatch(wardrobe);
      // Seed high-low archived combo so rolePairPenalties & lanePriors exercise inline path
      archiveCombination({
        signatureHash: "arch_hl_1",
        twinSignature: "e_fw_chelsea+e_out_cas+e_tee_grp+e_tr_navy_bad",
        semanticKey: "sem_hl",
        title: "Archived High-Low",
        dayMode: "office_smart",
        garmentIds: ["e_out_cas", "e_tee_grp", "e_tr_navy_bad", "e_fw_chelsea"],
        lookbookImage: null,
        reason: "clash",
      });

      for (const pack of STYLE_PACKS) {
        saveConfig({
          userProfile: { ...DEFAULT_CONFIG.userProfile, stylePack: pack },
          features: {
            ...DEFAULT_CONFIG.features,
            tasteLearning: true,
            liveLookbookGeneration: pack === "unisex",
          },
          tasteProfile: {
            ...DEFAULT_CONFIG.tasteProfile,
            calibrated: true,
            cohesionCalibrated: true,
            includeArchiveSignals: true,
            formalityCohesion: 0.35,
            lanes: {
              office_smart: {
                ...DEFAULT_LANE_WEIGHTS,
                calibrated: true,
                roundsCompleted: 6,
                formalityBias: 0.2,
                colorBoldness: 0.15,
                contrastPreference: 0.25,
                patternAppetite: 0.1,
              },
            },
          },
        });

        for (const [wName, weather] of weathers) {
          for (const mode of DAY_MODES) {
            const actual = generateRankedOutfits(wardrobe, mode, weather, affinity, lookbooks, {
              limit: 25,
            });
            const expected = oracleGenerateRankedOutfits(wardrobe, mode, weather, affinity, lookbooks, {
              limit: 25,
            });
            assert.deepEqual(actual, expected, `diff for pack=${pack} weather=${wName} mode=${mode}`);
          }
        }
      }
    });
  });

  it("preserves exact lockedIds narrowing, ambiguous knitwear locks, and allowPinFallback retries", () => {
    const user = makeAuthUser({ slug: "parity_locks" });
    const wardrobe = makeEdgeCaseWardrobe();
    const rainy = makeWeather({ tempC: 8, rain: true });
    const mild = makeWeather({ tempC: 11, rain: false });

    runWithTenant(user, () => {
      saveConfig({
        userProfile: { ...DEFAULT_CONFIG.userProfile, stylePack: "womenswear" },
        features: { ...DEFAULT_CONFIG.features, liveLookbookGeneration: false },
      });

      const cases: Array<{
        label: string;
        mode: DayMode;
        weather: DailyForecastSummary;
        lockedIds: string[];
        allowPinFallback?: boolean;
      }> = [
        { label: "shirt", mode: "office_smart", weather: mild, lockedIds: ["e_sh_white"] },
        { label: "trousers", mode: "office_smart", weather: mild, lockedIds: ["e_tr_navy_ok"] },
        { label: "footwear", mode: "office_smart", weather: mild, lockedIds: ["e_fw_chelsea"] },
        { label: "suede rain blocked", mode: "office_smart", weather: rainy, lockedIds: ["e_fw_suede"], allowPinFallback: false },
        { label: "suede rain fallback", mode: "office_smart", weather: rainy, lockedIds: ["e_fw_suede"], allowPinFallback: true },
        { label: "blazer", mode: "sharp_tailoring", weather: mild, lockedIds: ["e_blz_navy"] },
        { label: "outerwear", mode: "office_smart", weather: mild, lockedIds: ["e_out_coat"] },
        { label: "waistcoat", mode: "office_smart", weather: mild, lockedIds: ["e_mid_wc"] },
        { label: "ambiguous knit fallback", mode: "office_smart", weather: mild, lockedIds: ["e_mid_knit"], allowPinFallback: true },
        { label: "dress_jumpsuit", mode: "evening_drinks", weather: mild, lockedIds: ["e_dr_summer"] },
        { label: "multi lock shirt+tr", mode: "office_smart", weather: mild, lockedIds: ["e_sh_white", "e_tr_navy_ok"] },
        { label: "conflict two shirts", mode: "office_smart", weather: mild, lockedIds: ["e_sh_white", "e_sh_white2"] },
        { label: "conflict dress+tr", mode: "office_smart", weather: mild, lockedIds: ["e_dr_summer", "e_tr_navy_ok"] },
        { label: "missing id", mode: "office_smart", weather: mild, lockedIds: ["nonexistent_id"] },
        { label: "fallback to casual_weekend", mode: "sharp_tailoring", weather: mild, lockedIds: ["e_tr_shorts"], allowPinFallback: true },
      ];

      for (const c of cases) {
        const actual = generateRankedOutfits(wardrobe, c.mode, c.weather, new Map(), [], {
          limit: 15,
          lockedIds: c.lockedIds,
          allowPinFallback: c.allowPinFallback,
        });
        const expected = oracleGenerateRankedOutfits(wardrobe, c.mode, c.weather, new Map(), [], {
          limit: 15,
          lockedIds: c.lockedIds,
          allowPinFallback: c.allowPinFallback,
        });
        assert.deepEqual(actual, expected, `lock case failed: ${c.label}`);
      }
    });
  });

  it("produces identical lookups for dense (M<=256) vs forced sparse (M>256) affinity tables and 270-garment solves", () => {
    const garments = Array.from({ length: 270 }, (_, i) =>
      makeGarment({
        id: `g_${String(i).padStart(3, "0")}`,
        category: i < 200 ? "shirt" : i < 240 ? "trousers" : i < 260 ? "blazer_suit" : "footwear",
        colorFamily: i % 2 === 0 ? "white" : "navy",
        oklch: { L: i % 2 === 0 ? 0.92 : 0.26, C: 0.03, H: 240 },
        formality: 4,
        warmth: i >= 200 && i < 240 ? 3 : 2,
      })
    );
    const idToIdx = new Map(garments.map((g, idx) => [g.id, idx]));
    const affinity = new Map<string, number>([
      ["g_000::g_200", 0.35],
      ["g_000::g_260", 0.15],
      ["g_200::g_260", -0.25],
      ["g_001::g_268", 0.55], // high index > 256
      ["g_239::g_269", -0.4], // high index > 256
      ["g_002::g_205", 0], // zero ignored
      ["g_200::g_000", 99.0], // non-canonical reversed key ignored by both & oracle
    ]);

    const dense = buildPairwiseAffinityLookup(garments.slice(0, DENSE_AFFINITY_THRESHOLD), new Map(garments.slice(0, DENSE_AFFINITY_THRESHOLD).map((g, i) => [g.id, i])), affinity, false);
    const sparse = buildPairwiseAffinityLookup(garments.slice(0, DENSE_AFFINITY_THRESHOLD), new Map(garments.slice(0, DENSE_AFFINITY_THRESHOLD).map((g, i) => [g.id, i])), affinity, true);
    assert.equal(dense.mode, "dense");
    assert.equal(sparse.mode, "sparse");

    for (let i = 0; i < DENSE_AFFINITY_THRESHOLD; i++) {
      for (let j = i + 1; j < DENSE_AFFINITY_THRESHOLD; j++) {
        assert.equal(sparse.getPair(i, j), dense.getPair(i, j));
      }
    }

    // Full 270-garment solve (auto-selects sparse mode since M > 256)
    const fullLookup = buildPairwiseAffinityLookup(garments, idToIdx, affinity);
    assert.equal(fullLookup.mode, "sparse");
    assert.equal(fullLookup.getPair(1, 268), 0.55);
    assert.equal(fullLookup.getPair(239, 269), -0.4);
    assert.equal(fullLookup.getPair(0, 200), 0.35);

    const user = makeAuthUser({ slug: "sparse_270" });
    runWithTenant(user, () => {
      const weather = makeWeather({ tempC: 11, rain: false });
      const actual = generateRankedOutfits(garments, "office_smart", weather, affinity, [], {
        limit: 12,
        lockedIds: ["g_268"],
      });
      const expected = oracleGenerateRankedOutfits(garments, "office_smart", weather, affinity, [], {
        limit: 12,
        lockedIds: ["g_268"],
      });
      assert.deepEqual(actual, expected);
      assert.ok(actual.length > 0);
    });
  });

  it("caches buildArchiveTasteSignals per tenant/revision/poolSig and clears cleanly", () => {
    const alice = makeAuthUser({ slug: "arch_alice" });
    const bob = makeAuthUser({ slug: "arch_bob" });
    const wardrobe = makeMenswearWardrobe();

    runWithTenant(alice, () => {
      insertGarmentsBatch(wardrobe);
      const s1 = buildArchiveTasteSignals(wardrobe);
      const s2 = buildArchiveTasteSignals(wardrobe);
      assert.equal(s1, s2);
      assert.equal(s1.totalArchived, 0);

      archiveCombination({
        signatureHash: "h_arch_1",
        twinSignature: "m_shirt_white+m_shoe_derby+m_trousers_grey",
        semanticKey: "sem_1",
        title: "Archived 1",
        dayMode: "office_smart",
        garmentIds: ["m_shirt_white", "m_trousers_grey", "m_shoe_derby"],
        lookbookImage: null,
        reason: "test",
      });
      const s3 = buildArchiveTasteSignals(wardrobe);
      assert.notEqual(s3, s1);
      assert.equal(s3.totalArchived, 1);

      // Subset pool missing an archived piece produces its own exact cached entry matching computeArchiveTasteSignals
      const subset = wardrobe.filter((g) => g.id !== "m_trousers_grey");
      const sSub = buildArchiveTasteSignals(subset);
      const expectedSub = computeArchiveTasteSignals(subset, getAllArchivedCombinations());
      assert.deepEqual(sSub, expectedSub);
      assert.equal(sSub.totalArchived, 1); // shirt + shoe still has 2 pieces
      assert.notEqual(sSub, s3);

      // Cross-tenant isolation
      runWithTenant(bob, () => {
        const sBob = buildArchiveTasteSignals(wardrobe);
        assert.equal(sBob.totalArchived, 0);
      });

      restoreArchivedCombination("h_arch_1");
      const sRestored = buildArchiveTasteSignals(wardrobe);
      assert.equal(sRestored.totalArchived, 0);

      const g = globalThis as Record<string, unknown>;
      const cache = g.__heimdallArchiveSignalsCache as Map<unknown, unknown> | undefined;
      assert.ok(cache && cache.size > 0);
      clearHeimdallGlobals();
      assert.equal(cache.size, 0);
    });
  });

  it("hardens analyticsCache on globalThis with taste/archive invalidation, tenant isolation, and inflight coalescing", async () => {
    let weatherCalls = 0;
    const fetchStub = stubFetch(async (url) => {
      if (url.includes("open-meteo.com")) {
        weatherCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return jsonResponse({ error: "offline" }, 503);
      }
      return jsonResponse({ ok: true });
    });

    try {
      const alice = createUser({
        slug: "an_alice",
        displayName: "Alice",
        password: "AlicePassword!2026",
        role: "member",
        dailyRenderQuota: 5,
      });
      const bob = createUser({
        slug: "an_bob",
        displayName: "Bob",
        password: "BobPassword!2026",
        role: "member",
        dailyRenderQuota: 5,
      });
      const wardrobe = makeMenswearWardrobe();
      for (const u of [alice, bob]) {
        runWithTenant(u, () => insertGarmentsBatch(wardrobe));
      }

      const aliceCookie = extractSessionCookie(
        await loginPOST(makeJsonRequest("/api/auth/login", { username: "an_alice", password: "AlicePassword!2026" }))
      )!;
      const bobCookie = extractSessionCookie(
        await loginPOST(makeJsonRequest("/api/auth/login", { username: "an_bob", password: "BobPassword!2026" }))
      )!;

      // 1. Concurrent cold requests coalesce via __heimdallAnalyticsInflight
      const [r1, r2] = await Promise.all([
        actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie })),
        actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie })),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(weatherCalls, 1);

      const j1 = await r1.json();
      const j2 = await r2.json();
      assert.deepEqual(j1.analytics, j2.analytics);

      // 2. Warm cache hit does not call weather fetch or recompute
      const g = globalThis as Record<string, unknown>;
      const cache = g.__heimdallAnalyticsCache as Map<string, unknown>;
      assert.equal(cache.size, 1);
      const rHit = await actionsPOST(
        makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie })
      );
      assert.equal(rHit.status, 200);
      assert.equal(weatherCalls, 1);

      // 3. Updating tasteLearning invalidates cache key
      runWithTenant(alice, () => {
        saveConfig({
          features: { ...loadConfig().features, tasteLearning: !loadConfig().features.tasteLearning },
        });
      });
      await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie }));
      assert.equal(cache.size, 2);

      // 4. Updating thermalOffsetC invalidates cache key
      runWithTenant(alice, () => {
        saveConfig({
          location: { ...loadConfig().location, thermalOffsetC: loadConfig().location.thermalOffsetC + 1 },
        });
      });
      await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie }));
      assert.equal(cache.size, 3);

      // 5. Archiving a combination invalidates cache key via revision + archive count
      runWithTenant(alice, () => {
        archiveCombination({
          signatureHash: "an_arch_1",
          twinSignature: "m_shirt_white+m_shoe_derby+m_trousers_grey",
          semanticKey: "sem_an",
          title: "Arch",
          dayMode: "office_smart",
          garmentIds: ["m_shirt_white", "m_trousers_grey", "m_shoe_derby"],
          lookbookImage: null,
          reason: "test",
        });
      });
      await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: aliceCookie }));
      assert.equal(cache.size, 4);

      // 6. Cross-tenant isolation creates separate cache entry
      await actionsPOST(makeJsonRequest("/api/actions", { action: "closet_analytics" }, { cookie: bobCookie }));
      assert.equal(cache.size, 5);

      // 7. clearHeimdallGlobals() clears both analytics maps
      clearHeimdallGlobals();
      assert.equal(cache.size, 0);
      const inflight = g.__heimdallAnalyticsInflight as Map<string, unknown> | undefined;
      assert.equal(inflight ? inflight.size : 0, 0);
    } finally {
      fetchStub.restore();
    }
  });

  it("encodes and decodes 48-bit base-256 Number and 96-bit BigInt slotKeys without 32-bit shift collisions", () => {
    assert.equal(SLOT_KEY_NUMBER_LIMIT, 255);

    // Number round-trips across boundary values and -1 empty sentinel
    const numSamples: Array<[number, number, number, number, number, number]> = [
      [0, -1, -1, -1, 0, 0],
      [254, 254, 254, 254, 254, 254],
      [1, 2, 3, 4, 5, 6],
      [17, -1, 99, -1, 210, 42],
    ];
    for (const s of numSamples) {
      const k = encodeSlotKeyNumber(...s);
      assert.ok(Number.isSafeInteger(k));
      assert.deepEqual(decodeSlotKeyNumber(k), s);
    }

    // Explicitly prove no 32-bit `<<` truncation collision (40 & 31 === 8, 32 & 31 === 0)
    assert.notEqual(
      encodeSlotKeyNumber(0, 1, 0, 0, 0, 0),
      encodeSlotKeyNumber(0, 0, 0, 0, 0, 1)
    );
    assert.notEqual(
      encodeSlotKeyNumber(1, 0, 0, 0, 0, 0),
      encodeSlotKeyNumber(0, 0, 0, 0, 1, 0)
    );

    // BigInt round-trips across M >= 255 and 16-bit boundary values
    const bigSamples: Array<[number, number, number, number, number, number]> = [
      [0, -1, -1, -1, 0, 0],
      [255, 269, 300, 1024, 32767, 65534],
      [65534, 65534, 65534, 65534, 65534, 65534],
      [255, -1, 65534, -1, 260, 268],
    ];
    for (const s of bigSamples) {
      const k = encodeSlotKeyBigInt(...s);
      assert.equal(typeof k, "bigint");
      assert.deepEqual(decodeSlotKeyBigInt(k), s);
    }
  });

  it("maintains 0-diff parity on M>=260 BigInt slotKey solves with hamper twin lookbooks, archives, and liveLookbookGeneration modes", () => {
    const garments = Array.from({ length: 270 }, (_, i) =>
      makeGarment({
        id: `b_${String(i).padStart(3, "0")}`,
        category: i < 200 ? "shirt" : i < 240 ? "trousers" : i < 260 ? "blazer_suit" : "footwear",
        colorFamily: i % 2 === 0 ? "white" : "navy",
        oklch: { L: i % 2 === 0 ? 0.92 : 0.26, C: 0.03, H: 240 },
        formality: 4,
        warmth: i >= 200 && i < 240 ? 3 : 2,
        ...(i === 0 || i === 1
          ? { twinGroup: "big_white_twin", colorFamily: "white" as const, oklch: { L: 0.92, C: 0.03, H: 240 } }
          : {}),
        ...(i === 0 ? { laundryState: "in_hamper" as const } : {}),
      })
    );
    const byId = new Map(garments.map((g) => [g.id, g]));
    const lbExactSlots: OutfitSlots = {
      baseTop: byId.get("b_002")!,
      blazer: byId.get("b_243")!,
      trousers: byId.get("b_200")!,
      footwear: byId.get("b_268")!,
    };
    const lbHamperTwinSlots: OutfitSlots = {
      baseTop: byId.get("b_000")!, // in_hamper; b_001 is clean_ready twin
      blazer: byId.get("b_241")!,
      trousers: byId.get("b_201")!,
      footwear: byId.get("b_269")!,
    };
    const lookbooks: LookbookEntry[] = [
      {
        id: "lb_big_exact",
        signatureHash: computeOutfitHash(lbExactSlots),
        semanticKey: buildSemanticKey(lbExactSlots),
        filePath: "/api/media/lookbooks/lb_big_exact.webp",
        title: "Big Exact",
        garmentIds: ["b_002", "b_243", "b_200", "b_268"],
        createdAt: daysAgoIso(2),
      },
      {
        id: "lb_big_twin",
        signatureHash: computeOutfitHash(lbHamperTwinSlots),
        semanticKey: buildSemanticKey(lbHamperTwinSlots),
        filePath: "/api/media/lookbooks/lb_big_twin.webp",
        title: "Big Hamper Twin",
        garmentIds: ["b_000", "b_241", "b_201", "b_269"],
        createdAt: daysAgoIso(3),
      },
    ];
    const archivedFilter: ArchivedFilter = {
      hashes: new Set([computeOutfitHash({ baseTop: byId.get("b_003")!, trousers: byId.get("b_200")!, footwear: byId.get("b_260")! })]),
      twinKeys: new Set(["b_200+b_260+big_white_twin"]),
    };
    const affinity = new Map<string, number>([
      ["b_001::b_201", 0.35],
      ["b_002::b_268", 0.45],
      ["b_201::b_269", -0.2],
    ]);

    const user = makeAuthUser({ slug: "bigint_parity" });
    runWithTenant(user, () => {
      const weather = makeWeather({ tempC: 11, rain: false });
      for (const liveGen of [false, true]) {
        saveConfig({
          features: { ...DEFAULT_CONFIG.features, liveLookbookGeneration: liveGen, tasteLearning: true },
        });
        const actual = generateRankedOutfits(garments, "office_smart", weather, affinity, lookbooks, {
          limit: 20,
          archivedFilter,
        });
        const expected = oracleGenerateRankedOutfits(garments, "office_smart", weather, affinity, lookbooks, {
          limit: 20,
          archivedFilter,
        });
        assert.deepEqual(actual, expected, `BigInt parity diff for liveGen=${liveGen}`);
        assert.ok(actual.some((o) => o.lookbookMatchType === "semantic_twin"));
        assert.ok(actual.some((o) => o.lookbookMatchType === "exact"));
      }
    });
  });

  it("matches exact oracle archived twin suppression and hamper-twin lookbooks across liveLookbookGeneration modes", () => {
    const user = makeAuthUser({ slug: "p02_twins" });
    const rawWardrobe = makeEdgeCaseWardrobe();
    // Put e_sh_white in hamper while its twin e_sh_white2 remains clean_ready
    const wardrobe = rawWardrobe.map((g) =>
      g.id === "e_sh_white" ? { ...g, laundryState: "in_hamper" as const } : g
    );
    const byId = new Map(wardrobe.map((g) => [g.id, g]));
    const lbTwinSlots: OutfitSlots = {
      baseTop: byId.get("e_sh_white")!,
      blazer: byId.get("e_blz_navy")!,
      trousers: byId.get("e_tr_navy_ok")!,
      footwear: byId.get("e_fw_chelsea")!,
    };
    const lookbooks: LookbookEntry[] = [
      {
        id: "lb_hamper_twin",
        signatureHash: computeOutfitHash(lbTwinSlots),
        semanticKey: buildSemanticKey(lbTwinSlots),
        filePath: "/api/media/lookbooks/lb_hamper_twin.webp",
        title: "Hamper Twin Look",
        garmentIds: ["e_sh_white", "e_blz_navy", "e_tr_navy_ok", "e_fw_chelsea"],
        createdAt: daysAgoIso(2),
      },
    ];
    const archivedFilter: ArchivedFilter = {
      hashes: new Set(),
      twinKeys: new Set(["e_blz_green+e_fw_chelsea+e_tr_navy_bad+twin_w"]),
    };

    runWithTenant(user, () => {
      const weather = makeWeather({ tempC: 11, rain: false });
      for (const liveGen of [false, true]) {
        saveConfig({
          features: { ...DEFAULT_CONFIG.features, liveLookbookGeneration: liveGen },
        });
        const actual = generateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
          limit: 20,
          archivedFilter,
        });
        const expected = oracleGenerateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
          limit: 20,
          archivedFilter,
        });
        assert.deepEqual(actual, expected, `twin/archive parity diff for liveGen=${liveGen}`);
        assert.ok(actual.some((o) => o.lookbookMatchType === "semantic_twin"));
        assert.equal(
          actual.some(
            (o) =>
              o.slots.baseTop.id === "e_sh_white2" &&
              o.slots.blazer?.id === "e_blz_green" &&
              o.slots.trousers?.id === "e_tr_navy_bad" &&
              o.slots.footwear.id === "e_fw_chelsea"
          ),
          false
        );
      }
    });
  });

  it("reports exact inspectHash rank and reason across in_board, diversity_skipped, outside_top_limit, and null with exclude/archive filters", () => {
    const user = makeAuthUser({ slug: "p02_inspect" });
    const wardrobe = makeMenswearWardrobe();
    const byId = new Map(wardrobe.map((g) => [g.id, g]));
    const whiteShirt = byId.get("m_shirt_white")!;
    const blueShirt = byId.get("m_shirt_blue")!;
    const blazer = byId.get("m_blazer_navy")!;
    const greyTr = byId.get("m_trousers_grey")!;
    const chino = byId.get("m_trousers_chino")!;
    const derby = byId.get("m_shoe_derby")!;

    const s1: OutfitSlots = { baseTop: whiteShirt, blazer, trousers: greyTr, footwear: derby };
    const s2: OutfitSlots = { baseTop: blueShirt, blazer, trousers: chino, footwear: derby };
    const h1 = computeOutfitHash(s1);
    const h2 = computeOutfitHash(s2);
    const lookbooks: LookbookEntry[] = [
      {
        id: "lb_i1",
        signatureHash: h1,
        semanticKey: buildSemanticKey(s1),
        filePath: "/api/media/lookbooks/shared.webp",
        title: "Look 1",
        garmentIds: [whiteShirt.id, blazer.id, greyTr.id, derby.id],
        createdAt: daysAgoIso(2),
      },
      {
        id: "lb_i2",
        signatureHash: h2,
        semanticKey: buildSemanticKey(s2),
        filePath: "/api/media/lookbooks/shared.webp", // duplicate photo forces diversity_skipped on lower-ranked
        title: "Look 2",
        garmentIds: [blueShirt.id, blazer.id, chino.id, derby.id],
        createdAt: daysAgoIso(3),
      },
    ];

    runWithTenant(user, () => {
      saveConfig({
        features: { ...DEFAULT_CONFIG.features, liveLookbookGeneration: false },
      });
      const weather = makeWeather({ tempC: 11, rain: false });
      const baseline = oracleGenerateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
        limit: 500,
      });
      // Exclude rank #1 and archive rank #2 so totalScoredRank reflects exact post-filter rank
      const excludeHashes = new Set([baseline[0].signatureHash === h1 || baseline[0].signatureHash === h2 ? baseline[2].signatureHash : baseline[0].signatureHash]);
      const archivedCandidate = baseline.find(
        (o) => !excludeHashes.has(o.signatureHash) && o.signatureHash !== h1 && o.signatureHash !== h2
      )!;
      const archivedFilter: ArchivedFilter = {
        hashes: new Set([archivedCandidate.signatureHash]),
        twinKeys: new Set(),
      };

      let preDiversityOracle: ScoredOutfit[] = [];
      const fullOracle = oracleGenerateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
        limit: 500,
        excludeHashes,
        archivedFilter,
        onScored: (s) => {
          preDiversityOracle = s;
        },
      });
      const boardOracle = oracleGenerateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
        limit: 2,
        excludeHashes,
        archivedFilter,
      });

      type InspectHit = {
        outfit: ScoredOutfit;
        inResult: boolean;
        reason: "in_board" | "diversity_skipped" | "outside_top_limit";
        totalScoredRank: number;
      };
      const inspect = (hash: string, limit: number): InspectHit | null => {
        let hit: InspectHit | null = null;
        generateRankedOutfits(wardrobe, "office_smart", weather, new Map(), lookbooks, {
          limit,
          excludeHashes,
          archivedFilter,
          inspectHash: hash,
          onInspectHash: (h) => {
            hit = h;
          },
        });
        return hit;
      };

      // 1. in_board
      const inBoardHash = boardOracle[0].signatureHash;
      const inBoardHit = inspect(inBoardHash, 2)!;
      assert.equal(inBoardHit.inResult, true);
      assert.equal(inBoardHit.reason, "in_board");
      assert.equal(
        inBoardHit.totalScoredRank,
        preDiversityOracle.findIndex((o) => o.signatureHash === inBoardHash) + 1
      );
      assert.deepEqual(
        inBoardHit.outfit,
        preDiversityOracle.find((o) => o.signatureHash === inBoardHash)
      );

      // 2. diversity_skipped (shared photo duplicate)
      const dupWinner = [h1, h2].find((h) => boardOracle.some((o) => o.signatureHash === h));
      const dupLoser = [h1, h2].find((h) => h !== dupWinner)!;
      const divHit = inspect(dupLoser, 5)!;
      assert.equal(divHit.inResult, false);
      assert.equal(divHit.reason, "diversity_skipped");
      assert.equal(
        divHit.totalScoredRank,
        preDiversityOracle.findIndex((o) => o.signatureHash === dupLoser) + 1
      );
      assert.deepEqual(
        divHit.outfit,
        preDiversityOracle.find((o) => o.signatureHash === dupLoser)
      );

      // 3. outside_top_limit (deep in tail)
      const tailTarget = fullOracle[fullOracle.length - 1];
      const tailHit = inspect(tailTarget.signatureHash, 2)!;
      assert.equal(tailHit.inResult, false);
      assert.equal(tailHit.reason, "outside_top_limit");
      assert.equal(
        tailHit.totalScoredRank,
        preDiversityOracle.findIndex((o) => o.signatureHash === tailTarget.signatureHash) + 1
      );
      assert.deepEqual(
        tailHit.outfit,
        preDiversityOracle.find((o) => o.signatureHash === tailTarget.signatureHash)
      );

      // 4. null (missing/excluded hash)
      assert.equal(inspect("deadbeef000000", 2), null);

      // 5. resolveFocusedOutfit end-to-end check on outside_top_limit
      const focused = resolveFocusedOutfit(
        tailTarget.signatureHash,
        boardOracle,
        wardrobe,
        "office_smart",
        weather,
        new Map(),
        lookbooks,
        [],
        archivedFilter,
        { limit: 2 }
      );
      assert.equal(focused.status, "outside_top_limit");
      assert.equal(focused.outfit?.signatureHash, tailTarget.signatureHash);
    });
  });
});

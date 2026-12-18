import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
} from "@/lib/styling/garment-rules";
import { makeGarment } from "@/../tests/helpers/fixtures";

describe("garment-rules", () => {
  it("computes oklchDeltaE and clusters twins cleanly", () => {
    const a = makeGarment({ id: "a", oklch: { L: 0.9, C: 0.01, H: 359 } });
    const b = makeGarment({ id: "b", oklch: { L: 0.9, C: 0.01, H: 1 } });
    assert.equal(oklchDeltaE(a, a), 0);
    assert.ok(oklchDeltaE(a, b) < 0.001);

    // Explicit twinGroup overrides auto clustering; auto clustering chains via BFS (< 0.045)
    const g1 = makeGarment({
      id: "s1",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      pattern: "solid",
      oklch: { L: 0.9, C: 0.01, H: 200 },
    });
    const g2 = makeGarment({
      id: "s2",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      pattern: "solid",
      oklch: { L: 0.93, C: 0.01, H: 200 },
    });
    const g3 = makeGarment({
      id: "s3",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      pattern: "solid",
      oklch: { L: 0.96, C: 0.01, H: 200 },
    });
    const singleton = makeGarment({
      id: "s_single",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "black",
      pattern: "solid",
      oklch: { L: 0.2, C: 0.01, H: 200 },
    });
    const explicit = makeGarment({
      id: "s_exp",
      twinGroup: "custom_twin_grp",
      category: "shirt",
      subcategory: "dress_shirt",
      colorFamily: "white",
      pattern: "solid",
    });

    const arr = [g3, g2, g1, singleton, explicit];
    const map = buildTwinCanonicalMap(arr);
    assert.equal(buildTwinCanonicalMap(arr), map); // WeakMap identity cache
    assert.equal(map.get("s1"), "s1");
    assert.equal(map.get("s2"), "s1");
    assert.equal(map.get("s3"), "s1");
    assert.equal(map.has("s_single"), false);
    assert.equal(map.get("s_exp"), "custom_twin_grp");

    assert.equal(canonicalTwinId("s2", map), "s1");
    assert.equal(canonicalTwinId("unmapped", map), "unmapped");
    assert.equal(areVisualTwins("s1", "s3", map), true);
    assert.equal(areVisualTwins("x", "x", map), true);
    assert.equal(areVisualTwins("s1", "s_single", map), false);
    assert.equal(computeTwinKeyFromIds(["s3", "t1", "s2"], map), "s1+s1+t1");
  });

  it("evaluates evening/cold/silhouette/suit vetoes accurately", () => {
    const fleece = makeGarment({
      id: "fl",
      category: "outerwear",
      formality: 2,
      fabric: "fleece",
      fitSilhouette: "relaxed_casual",
    });
    const coat = makeGarment({
      id: "oc",
      category: "outerwear",
      subcategory: "overcoat",
      formality: 4,
      warmth: 5,
      rainSafe: true,
    });
    const cleanJacket = makeGarment({
      id: "cj",
      category: "outerwear",
      subcategory: "casual_jacket",
      colorFamily: "navy",
      pattern: "solid",
      fabric: "cotton_twill",
      fitSilhouette: "regular_tailored",
      warmth: 4,
      rainSafe: true,
    });

    assert.equal(isEveningBlockedOuterwear(fleece), true);
    assert.equal(isEveningBlockedOuterwear(coat), false);
    assert.equal(isEveningAnchorOuterwear(coat), true);
    assert.equal(isEveningAnchorOuterwear(cleanJacket), true);
    assert.equal(isColdLayeringOuterwear(coat), true);
    assert.equal(isColdLayeringOuterwear(cleanJacket), true);

    const cargo = makeGarment({ id: "c", category: "trousers", subcategory: "cargo_trousers", fitSilhouette: "slim_tapered" });
    const chelsea = makeGarment({ id: "b", category: "footwear", subcategory: "chelsea_boots" });
    assert.equal(isCuffedCargoVsBootsVeto(cargo, chelsea), true);
    assert.equal(isCuffedCargoVsBootsVeto(null, chelsea), false);

    const greenBlazer = makeGarment({ id: "gb", category: "blazer_suit", colorFamily: "green" });
    const vividPink = makeGarment({ id: "vp", colorFamily: "pink", oklch: { L: 0.72, C: 0.09, H: 350 } });
    const mutedPink = makeGarment({ id: "mp", colorFamily: "pink", oklch: { L: 0.8, C: 0.05, H: 350 } });
    assert.equal(isGreenBlazerVividPinkVeto(greenBlazer, vividPink), true);
    assert.equal(isGreenBlazerVividPinkVeto(greenBlazer, mutedPink), false);

    const suitBlazer = makeGarment({ id: "sb", category: "blazer_suit", colorFamily: "navy", suitGroup: "navy_suit" });
    const oddTrousers = makeGarment({ id: "ot", category: "trousers", colorFamily: "navy", suitGroup: null });
    const matchTrousers = makeGarment({ id: "mt", category: "trousers", colorFamily: "navy", suitGroup: "navy_suit" });
    assert.equal(isMismatchedSuitTrousersVeto(suitBlazer, oddTrousers), true);
    assert.equal(isMismatchedSuitTrousersVeto(suitBlazer, matchTrousers), false);
    assert.equal(isMismatchedSuitTrousersVeto(suitBlazer, null), false);
  });

  it("picks trip anchor footwear/overcoat and extracts short city name", () => {
    const suede = makeGarment({ id: "sh1", category: "footwear", formality: 4, suede: true, rainSafe: false, colorFamily: "brown", fabric: "suede" });
    const brownLeather = makeGarment({ id: "sh2", category: "footwear", formality: 4, suede: false, rainSafe: true, colorFamily: "brown", fabric: "leather" });
    const blackLeather = makeGarment({ id: "sh3", category: "footwear", formality: 4, suede: false, rainSafe: true, colorFamily: "black", fabric: "leather" });

    assert.equal(pickTripAnchorFootwear([suede, brownLeather, blackLeather], true)?.id, "sh3");
    assert.equal(pickTripAnchorFootwear([suede], true), undefined);

    const parka = makeGarment({ id: "oc1", category: "outerwear", subcategory: "parka", colorFamily: "navy", pattern: "solid", rainSafe: true, warmth: 5 });
    const charcoalCoat = makeGarment({ id: "oc2", category: "outerwear", subcategory: "overcoat", colorFamily: "charcoal", pattern: "solid", rainSafe: true, warmth: 4 });
    const dryCoat = makeGarment({ id: "oc3", category: "outerwear", subcategory: "overcoat", colorFamily: "black", pattern: "solid", rainSafe: false, warmth: 5 });
    assert.equal(pickTripAnchorOvercoat([parka, dryCoat, charcoalCoat])?.id, "oc2");

    assert.equal(getShortCityName("Dublin, Ireland"), "Dublin");
    assert.equal(getShortCityName(""), "Local");
    assert.equal(getShortCityName(null), "Local");
    assert.equal(getShortCityName(", IE"), "Local");
  });
});

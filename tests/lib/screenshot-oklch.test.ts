import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyMenswearColorFamily, rgbToOklch } from "@/lib/screenshot-oklch";

describe("screenshot-oklch", () => {
  it("converts sRGB colors to rounded OKLCH and unrounded a/bLab", () => {
    const black = rgbToOklch(0, 0, 0);
    assert.equal(black.L, 0);
    assert.equal(black.C, 0);

    const white = rgbToOklch(255, 255, 255);
    assert.equal(white.L, 1);
    assert.equal(white.C, 0);

    const navy = rgbToOklch(28, 40, 62);
    assert.ok(navy.L > 0.2 && navy.L < 0.35);
    assert.ok(navy.H >= 240 && navy.H <= 280);
    assert.equal(typeof navy.a, "number");
    assert.equal(typeof navy.bLab, "number");

    const pureRed = rgbToOklch(255, 0, 0);
    assert.ok(pureRed.C > 0.2);
    assert.ok(pureRed.H >= 25 && pureRed.H <= 32);
  });

  it("classifies neutral lightness bands, chromatic hue sectors, and documents purple gap", () => {
    assert.equal(classifyMenswearColorFamily(0.9, 0.01, 200).colorFamily, "white");
    assert.equal(classifyMenswearColorFamily(0.7, 0.01, 200).colorFamily, "cream_stone");
    assert.equal(classifyMenswearColorFamily(0.5, 0.01, 200).colorFamily, "grey");
    assert.equal(classifyMenswearColorFamily(0.3, 0.01, 200).colorFamily, "charcoal");
    assert.equal(classifyMenswearColorFamily(0.18, 0.01, 200).colorFamily, "black");

    assert.equal(classifyMenswearColorFamily(0.72, 0.04, 80).colorFamily, "cream_stone");
    assert.equal(classifyMenswearColorFamily(0.28, 0.05, 255).colorFamily, "navy");
    assert.equal(classifyMenswearColorFamily(0.72, 0.06, 240).colorFamily, "light_blue");
    assert.equal(classifyMenswearColorFamily(0.5, 0.08, 240).colorFamily, "mid_blue");

    assert.equal(classifyMenswearColorFamily(0.45, 0.05, 130).colorFamily, "olive");
    assert.equal(classifyMenswearColorFamily(0.38, 0.08, 165).colorFamily, "green");

    assert.equal(classifyMenswearColorFamily(0.72, 0.08, 350).colorFamily, "pink");
    assert.equal(classifyMenswearColorFamily(0.35, 0.08, 10).colorFamily, "burgundy_plum");

    assert.equal(classifyMenswearColorFamily(0.45, 0.1, 35).colorFamily, "rust_terracotta");
    assert.equal(classifyMenswearColorFamily(0.3, 0.05, 35).colorFamily, "brown");
    assert.equal(classifyMenswearColorFamily(0.62, 0.08, 70).colorFamily, "tan_camel");

    // TODO(bug): hues in (285, 315) (violet/purple) fall through to tan_camel / brown instead of burgundy_plum / multi.
    assert.equal(classifyMenswearColorFamily(0.6, 0.1, 300).colorFamily, "tan_camel");
    assert.equal(classifyMenswearColorFamily(0.35, 0.1, 300).colorFamily, "brown");
  });
});

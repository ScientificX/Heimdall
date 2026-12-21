import type { ColorFamily } from "../types";

/**
 * @module shared/color-oklch
 * OWNS: Client/server perceptual sRGB -> OKLCH/OKLab conversion and neutral/chromatic color-family classification.
 * COLLABORATORS: `../types`, consumed by screenshot/upload color extraction and tests
 * INVARIANTS & TRAPS: Pure isomorphic TS; zero Node/React/Next imports.
 * DEBUG TRIAGE: Wrong color band or swatch lightness -> `rgbToOklch()` / classification thresholds.
 */

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function rgbToOklch(r: number, g: number, b: number): {
  L: number;
  C: number;
  H: number;
  a: number;
  bLab: number;
} {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bLab = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.sqrt(a * a + bLab * bLab);
  let H = (Math.atan2(bLab, a) * 180) / Math.PI;
  if (H < 0) H += 360;

  return {
    L: Math.round(L * 1000) / 1000,
    C: Math.round(C * 1000) / 1000,
    H: Math.round(H * 10) / 10,
    a,
    bLab,
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function classifyMenswearColorFamily(L: number, C: number, H: number): {
  colorFamily: ColorFamily;
  primaryColor: string;
} {
  // Low-chroma neutrals first
  if (C < 0.026) {
    if (L >= 0.82) return { colorFamily: "white", primaryColor: "crisp white" };
    if (L >= 0.66) return { colorFamily: "cream_stone", primaryColor: "light stone grey" };
    if (L >= 0.43) return { colorFamily: "grey", primaryColor: "mid grey" };
    if (L >= 0.26) return { colorFamily: "charcoal", primaryColor: "dark charcoal" };
    return { colorFamily: "black", primaryColor: "jet black" };
  }

  // Warm light neutrals (stone, beige, ecru, camel)
  if (H >= 48 && H <= 108 && C < 0.065 && L >= 0.62) {
    return { colorFamily: "cream_stone", primaryColor: "warm stone beige" };
  }

  // Blue / Navy spectrum (215°..285°)
  if (H >= 210 && H <= 285) {
    if (L < 0.36) return { colorFamily: "navy", primaryColor: "deep navy" };
    if (L >= 0.66) return { colorFamily: "light_blue", primaryColor: "light sky blue" };
    return { colorFamily: "mid_blue", primaryColor: "mid ocean blue" };
  }

  // Green / Olive / Teal spectrum (110°..209°)
  if (H >= 110 && H < 210) {
    if (H < 142 || (C < 0.065 && L < 0.56)) {
      return { colorFamily: "olive", primaryColor: "muted olive" };
    }
    return { colorFamily: "green", primaryColor: L < 0.42 ? "deep forest green" : "teal green" };
  }

  // Pink / Burgundy / Plum spectrum (315°..360° or 0°..24°)
  if (H >= 315 || H < 24) {
    if (L >= 0.65) return { colorFamily: "pink", primaryColor: "soft blush pink" };
    return { colorFamily: "burgundy_plum", primaryColor: "deep burgundy plum" };
  }

  // Rust / Terracotta / Camel / Brown spectrum (24°..109°)
  if (H >= 24 && H < 48) {
    if (C >= 0.08 && L >= 0.38) {
      return { colorFamily: "rust_terracotta", primaryColor: "warm rust terracotta" };
    }
    return { colorFamily: "brown", primaryColor: L < 0.36 ? "dark espresso brown" : "warm chestnut brown" };
  }

  if (L >= 0.52) {
    return { colorFamily: "tan_camel", primaryColor: "warm camel tan" };
  }
  return { colorFamily: "brown", primaryColor: "dark chocolate brown" };
}

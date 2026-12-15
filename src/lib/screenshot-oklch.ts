import type { ColorFamily, OklchSwatch } from "./types";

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

export interface ExtractedScreenshotProfile {
  previewDataUrl: string;
  dominantHex: string;
  oklch: { L: number; C: number; H: number };
  colorFamily: ColorFamily;
  primaryColor: string;
  undertone: "warm" | "cool" | "neutral";
  value: "light" | "mid" | "dark";
  swatches: OklchSwatch[];
}

/**
 * Extracts perceptual OKLCH garment colour & preview dataUrl directly in the browser
 * from any dropped/pasted/selected product screenshot (filtering out studio background).
 */
export async function extractGarmentProfileFromFile(file: File): Promise<ExtractedScreenshotProfile> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = objectUrl;
    });

    // 1. Build compact preview card dataUrl (max 360px) for unlocked outfit previews
    const prevScale = Math.min(1, 360 / Math.max(img.width, img.height));
    const pw = Math.max(1, Math.round(img.width * prevScale));
    const ph = Math.max(1, Math.round(img.height * prevScale));
    const prevCanvas = document.createElement("canvas");
    prevCanvas.width = pw;
    prevCanvas.height = ph;
    const prevCtx = prevCanvas.getContext("2d")!;
    prevCtx.drawImage(img, 0, 0, pw, ph);
    const previewDataUrl = prevCanvas.toDataURL("image/webp", 0.84);

    // 2. Sample 96x120 grid for background-masked central garment clustering
    const sw = 96;
    const sh = 120;
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
    const ctx = sampleCanvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0, sw, sh);
    const { data } = ctx.getImageData(0, 0, sw, sh);

    // Estimate studio backdrop colour from outer 7% perimeter border pixels
    let bgL = 0;
    let bgA = 0;
    let bgB = 0;
    let bgCount = 0;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (x < 6 || x >= sw - 6 || y < 7 || y >= sh - 7) {
          const idx = (y * sw + x) * 4;
          if (data[idx + 3] < 128) continue;
          const ok = rgbToOklch(data[idx], data[idx + 1], data[idx + 2]);
          bgL += ok.L;
          bgA += ok.a;
          bgB += ok.bLab;
          bgCount++;
        }
      }
    }
    const hasOpaqueBackdrop = bgCount > 0;
    if (hasOpaqueBackdrop) {
      bgL /= bgCount;
      bgA /= bgCount;
      bgB /= bgCount;
    }

    // Collect foreground garment pixels from central crop (20%..80% X, 16%..84% Y)
    interface PxSample {
      r: number;
      g: number;
      b: number;
      L: number;
      C: number;
      H: number;
      a: number;
      bLab: number;
    }
    const fg: PxSample[] = [];
    const allCenter: PxSample[] = [];

    for (let y = Math.floor(sh * 0.16); y < Math.floor(sh * 0.84); y++) {
      for (let x = Math.floor(sw * 0.2); x < Math.floor(sw * 0.8); x++) {
        const idx = (y * sw + x) * 4;
        if (data[idx + 3] < 128) continue;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const ok = rgbToOklch(r, g, b);
        const sample: PxSample = { r, g, b, ...ok };
        allCenter.push(sample);

        if (!hasOpaqueBackdrop) {
          fg.push(sample);
        } else {
          const distBg = Math.sqrt((ok.L - bgL) ** 2 + (ok.a - bgA) ** 2 + (ok.bLab - bgB) ** 2);
          if (distBg > 0.075) {
            fg.push(sample);
          }
        }
      }
    }

    const activeSamples = fg.length >= 80 ? fg : [...allCenter];
    if (activeSamples.length === 0) {
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        activeSamples.push({ r, g, b, ...rgbToOklch(r, g, b) });
      }
    }
    if (activeSamples.length === 0) {
      const neutral: OklchSwatch = {
        hex: "#808080",
        L: 0.6,
        C: 0,
        H: 0,
        weight: 1,
        undertone: "neutral",
        value: "mid",
      };
      return {
        previewDataUrl,
        dominantHex: neutral.hex,
        oklch: { L: neutral.L, C: neutral.C, H: neutral.H },
        colorFamily: "grey",
        primaryColor: "mid grey",
        undertone: "neutral",
        value: "mid",
        swatches: [neutral],
      };
    }

    // 3-cluster k-means in OKLab (L, a, bLab) so the true largest fabric cluster wins (not a fixed 45% dark percentile!)
    const sorted = [...activeSamples].sort((p, q) => p.L - q.L);
    const n = Math.max(1, sorted.length);
    const seeds = [
      sorted[Math.floor(n * 0.18)],
      sorted[Math.floor(n * 0.52)],
      sorted[Math.floor(n * 0.85)],
    ].filter(Boolean);

    let centroids = seeds.map((s) => ({ L: s.L, a: s.a, bLab: s.bLab }));
    let clusters: PxSample[][] = centroids.map(() => []);

    for (let iter = 0; iter < 8; iter++) {
      clusters = centroids.map(() => []);
      for (const px of activeSamples) {
        let bestK = 0;
        let bestD = Infinity;
        for (let k = 0; k < centroids.length; k++) {
          const c = centroids[k];
          const d = (px.L - c.L) ** 2 + (px.a - c.a) ** 2 + (px.bLab - c.bLab) ** 2;
          if (d < bestD) {
            bestD = d;
            bestK = k;
          }
        }
        clusters[bestK].push(px);
      }
      centroids = centroids.map((oldC, k) => {
        const grp = clusters[k];
        if (!grp.length) return oldC;
        return {
          L: grp.reduce((s, p) => s + p.L, 0) / grp.length,
          a: grp.reduce((s, p) => s + p.a, 0) / grp.length,
          bLab: grp.reduce((s, p) => s + p.bLab, 0) / grp.length,
        };
      });
    }

    const slices = clusters.filter((c) => c.length > 0);
    slices.sort((a, b) => b.length - a.length);

    const swatches: OklchSwatch[] = slices.map((bucket) => {
      const m = bucket.length;
      const rAvg = bucket.reduce((s, p) => s + p.r, 0) / m;
      const gAvg = bucket.reduce((s, p) => s + p.g, 0) / m;
      const bAvg = bucket.reduce((s, p) => s + p.b, 0) / m;
      const ok = rgbToOklch(rAvg, gAvg, bAvg);
      const undertone: "warm" | "cool" | "neutral" =
        ok.C < 0.022 ? "neutral" : ok.H >= 20 && ok.H <= 135 ? "warm" : ok.H >= 195 && ok.H <= 300 ? "cool" : "neutral";
      const value: "light" | "mid" | "dark" = ok.L >= 0.68 ? "light" : ok.L <= 0.36 ? "dark" : "mid";
      return {
        hex: rgbToHex(rAvg, gAvg, bAvg),
        L: ok.L,
        C: ok.C,
        H: ok.H,
        weight: Math.round((m / n) * 100) / 100,
        undertone,
        value,
      };
    });

    const primary = swatches[0];
    const classified = classifyMenswearColorFamily(primary.L, primary.C, primary.H);

    return {
      previewDataUrl,
      dominantHex: primary.hex,
      oklch: { L: primary.L, C: primary.C, H: primary.H },
      colorFamily: classified.colorFamily,
      primaryColor: classified.primaryColor,
      undertone: primary.undertone,
      value: primary.value,
      swatches,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

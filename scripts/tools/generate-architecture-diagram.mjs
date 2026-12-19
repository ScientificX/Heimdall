#!/usr/bin/env node
/**
 * Generates dual-theme (dark & light) Tactile Graphic Realism SVG system
 * architecture schematics for README.md:
 *   - docs/assets/architecture-dark.svg
 *   - docs/assets/architecture-light.svg
 *
 * Usage:
 *   node scripts/tools/generate-architecture-diagram.mjs
 *   node scripts/tools/generate-architecture-diagram.mjs --check
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ASSETS_DIR = path.join(REPO_ROOT, "docs", "assets");

const FONT_MONO =
  "'IBM Plex Mono', 'SFMono-Regular', ui-monospace, Menlo, Consolas, 'Liberation Mono', monospace";
const FONT_SANS = "'Helvetica Neue', Arial, 'Liberation Sans', sans-serif";

const THEMES = {
  dark: {
    id: "dark",
    file: "architecture-dark.svg",
    canvas: "#090A0D",
    vpsBg: "#0D0F14",
    panel: "#101217",
    recessed: "#151821",
    tyvek: "#151821",
    headerBarBg: "#1A1E28",
    headerBarInk: "#F2F4F0",
    headerBarMuted: "#9EA6B4",
    inkPrimary: "#F2F4F0",
    inkSecondary: "#9EA6B4",
    inkMuted: "#6F7888",
    inkInverse: "#090A0D",
    borderGrid: "#262B36",
    borderStrong: "#586174",
    borderOuter: "#4A5262",
    borderPerf: "#3C4352",
    halftoneDot: "#1C2029",
    volt: "#C8FF00",
    crimson: "#FF1F4B",
    crimsonTint: "#281119",
    orange: "#FF5B1A",
    orangeTint: "#241712",
    cyan: "#00E5FF",
    cyanTint: "#0D2028",
    dymoBg: "#090A0D",
    dymoInk: "#F2F4F0",
    dymoStroke: "#2D3340",
    stickerBg: "#C8FF00",
    stickerInk: "#090A0D",
    stickerBorder: "#090A0D",
    stickerShadow: "#000000",
    pillBg: "#151821",
    pillStroke: "#4A5262",
    pillInk: "#F2F4F0",
    wirePrimary: "#D7DCE5",
    wireMuted: "#7E8798",
    chromeStops: [
      { offset: "0%", color: "#8E98A8" },
      { offset: "24%", color: "#3B424F" },
      { offset: "48%", color: "#D0D7E2" },
      { offset: "51%", color: "#11141A" },
      { offset: "74%", color: "#2D3440" },
      { offset: "92%", color: "#7D8797" },
      { offset: "100%", color: "#1B2028" },
    ],
  },
  light: {
    id: "light",
    file: "architecture-light.svg",
    canvas: "#EAEBE6",
    vpsBg: "#E0E2DC",
    panel: "#F3F4F0",
    recessed: "#E0E2DC",
    tyvek: "#EAE8E1",
    headerBarBg: "#090A0D",
    headerBarInk: "#F2F4F0",
    headerBarMuted: "#AFB6C3",
    inkPrimary: "#090A0D",
    inkSecondary: "#4A505C",
    inkMuted: "#616875",
    inkInverse: "#F2F4F0",
    borderGrid: "#C6C9C2",
    borderStrong: "#090A0D",
    borderOuter: "#090A0D",
    borderPerf: "#8F968D",
    halftoneDot: "#C2C6BE",
    volt: "#C8FF00",
    crimson: "#D91636",
    crimsonTint: "#F7DFE3",
    orange: "#CC3D00",
    orangeTint: "#FCE6DD",
    cyan: "#00738A",
    cyanTint: "#DDF0F4",
    dymoBg: "#090A0D",
    dymoInk: "#F2F4F0",
    dymoStroke: "#090A0D",
    stickerBg: "#C8FF00",
    stickerInk: "#090A0D",
    stickerBorder: "#090A0D",
    stickerShadow: "#090A0D",
    pillBg: "#F3F4F0",
    pillStroke: "#090A0D",
    pillInk: "#090A0D",
    wirePrimary: "#090A0D",
    wireMuted: "#555C69",
    chromeStops: [
      { offset: "0%", color: "#FFFFFF" },
      { offset: "24%", color: "#D6DDE6" },
      { offset: "47%", color: "#F8FAFC" },
      { offset: "50%", color: "#687282" },
      { offset: "70%", color: "#A3ACB9" },
      { offset: "90%", color: "#EDF1F7" },
      { offset: "100%", color: "#8993A2" },
    ],
  },
};

function esc(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function n(v) {
  return Math.round(v * 10) / 10;
}

function centerBaseline(boxY, boxH, fontSize) {
  return n(boxY + boxH / 2 + fontSize * 0.35);
}

function estimateMonoPillWidth(text, fontSize, letterSpacing = 0.4, padX = 16) {
  const len = text.length;
  return Math.ceil(0.62 * fontSize * len + letterSpacing * Math.max(0, len - 1) + padX);
}

function textEl({
  x,
  y,
  text,
  font = FONT_MONO,
  size = 9.5,
  weight = "400",
  fill,
  anchor = "start",
  tracking = 0,
}) {
  const attrs = [
    `x="${n(x)}"`,
    `y="${n(y)}"`,
    `font-family="${esc(font)}"`,
    `font-size="${n(size)}"`,
    `font-weight="${weight}"`,
    `fill="${fill}"`,
  ];
  if (anchor !== "start") attrs.push(`text-anchor="${anchor}"`);
  if (tracking !== 0) attrs.push(`letter-spacing="${n(tracking)}"`);
  return `<text ${attrs.join(" ")}>${esc(text)}</text>`;
}

function pillEl({
  x,
  y,
  w,
  h,
  text,
  fill,
  stroke,
  textFill,
  fontSize = 8.5,
  weight = "700",
  tracking = 0.4,
  strokeWidth = 1,
}) {
  const width = w ?? estimateMonoPillWidth(text, fontSize, tracking, 14);
  const cx = x + width / 2;
  const ty = centerBaseline(y, h, fontSize);
  return [
    `<rect x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(h)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" />`,
    textEl({
      x: cx,
      y: ty,
      text,
      font: FONT_MONO,
      size: fontSize,
      weight,
      fill: textFill,
      anchor: "middle",
      tracking,
    }),
  ].join("\n  ");
}

function dymoEl(t, { x, y, w, h = 20, text, size = 9.5, tracking = 0.55 }) {
  const width = w ?? estimateMonoPillWidth(text, size, tracking, 16);
  return pillEl({
    x,
    y,
    w: width,
    h,
    text,
    fill: t.dymoBg,
    stroke: t.dymoStroke,
    textFill: t.dymoInk,
    fontSize: size,
    weight: "700",
    tracking,
  });
}

function arrowHead(x, y, dir, color, size = 6) {
  const half = size * 0.55;
  let pts;
  if (dir === "right") {
    pts = `${n(x)},${n(y)} ${n(x - size)},${n(y - half)} ${n(x - size)},${n(y + half)}`;
  } else if (dir === "left") {
    pts = `${n(x)},${n(y)} ${n(x + size)},${n(y - half)} ${n(x + size)},${n(y + half)}`;
  } else if (dir === "down") {
    pts = `${n(x)},${n(y)} ${n(x - half)},${n(y - size)} ${n(x + half)},${n(y - size)}`;
  } else {
    pts = `${n(x)},${n(y)} ${n(x - half)},${n(y + size)} ${n(x + half)},${n(y + size)}`;
  }
  return `<polygon points="${pts}" fill="${color}" />`;
}

function drawWire({
  points,
  color,
  width = 1.5,
  dashed = false,
  startArrow = null,
  endArrow = null,
}) {
  const out = [];
  const ptsStr = points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ");
  const first = points[0];
  const second = points[1];
  const prev = points[points.length - 2];
  const last = points[points.length - 1];

  // Trim line endpoints slightly behind arrowheads so mitered tips stay sharp.
  const trimmed = points.map(([x, y]) => [x, y]);
  const trim = 4.5;
  if (startArrow && second) {
    if (first[0] === second[0]) {
      trimmed[0][1] += first[1] < second[1] ? trim : -trim;
    } else if (first[1] === second[1]) {
      trimmed[0][0] += first[0] < second[0] ? trim : -trim;
    }
  }
  if (endArrow && prev) {
    const li = trimmed.length - 1;
    if (last[0] === prev[0]) {
      trimmed[li][1] += last[1] > prev[1] ? -trim : trim;
    } else if (last[1] === prev[1]) {
      trimmed[li][0] += last[0] > prev[0] ? -trim : trim;
    }
  }

  const trimmedStr = trimmed.map(([x, y]) => `${n(x)},${n(y)}`).join(" ");
  const dashAttr = dashed ? ' stroke-dasharray="4 3"' : "";
  out.push(
    `<polyline points="${trimmedStr}" fill="none" stroke="${color}" stroke-width="${width}"${dashAttr} />`
  );
  if (startArrow) {
    out.push(arrowHead(first[0], first[1], startArrow, color));
  }
  if (endArrow) {
    out.push(arrowHead(last[0], last[1], endArrow, color));
  }
  // Keep unused ptsStr reference out of lint complaints
  void ptsStr;
  return out.join("\n  ");
}

function crosshair(x, y, color) {
  return [
    `<line x1="${n(x - 5)}" y1="${n(y)}" x2="${n(x + 5)}" y2="${n(y)}" stroke="${color}" stroke-width="1" />`,
    `<line x1="${n(x)}" y1="${n(y - 5)}" x2="${n(x)}" y2="${n(y + 5)}" stroke="${color}" stroke-width="1" />`,
  ].join("\n  ");
}

function miniEmblem(x, y, size, borderColor) {
  const s = size / 30;
  const r = (rx, ry, rw, rh, fill, stroke = null) =>
    `<rect x="${n(x + rx * s)}" y="${n(y + ry * s)}" width="${n(rw * s)}" height="${n(rh * s)}" fill="${fill}"${stroke ? ` stroke="${stroke}" stroke-width="1"` : ""} />`;
  const p = (pts, fill) =>
    `<polygon points="${pts
      .map(([px, py]) => `${n(x + px * s)},${n(y + py * s)}`)
      .join(" ")}" fill="${fill}" />`;

  return [
    r(0, 0, 30, 30, "#090A0D", borderColor),
    r(1.5, 1.5, 27, 3.5, "#C8FF00"),
    r(7, 8.5, 4, 16.5, "#F2F4F0"),
    r(19, 8.5, 4, 16.5, "#F2F4F0"),
    r(11, 15, 8, 3, "#F2F4F0"),
    p(
      [
        [15, 12.5],
        [18, 16.5],
        [15, 20.5],
        [12, 16.5],
      ],
      "#C8FF00"
    ),
    p(
      [
        [15, 14.3],
        [16.5, 16.5],
        [15, 18.7],
        [13.5, 16.5],
      ],
      "#090A0D"
    ),
    r(14.1, 15.6, 1.8, 1.8, "#C8FF00"),
    r(7, 26.5, 16, 1.5, "#262B36"),
    r(7, 26.5, 6, 1.5, "#C8FF00"),
  ].join("\n  ");
}

function renderSvg(t) {
  const chromeStopsXml = t.chromeStops
    .map((s) => `<stop offset="${s.offset}" stop-color="${s.color}" />`)
    .join("\n      ");

  const stickerText = "MULTI-TENANT // FAIL-CLOSED";
  const stickerW = 200;
  const stickerX = 974;
  const stickerY = 8;
  const stickerH = 22;

  const dymoLeft1W = 190;
  const dymoLeft2W = 66;
  const dymoRightW = 224;

  // Bulkhead pass-through coordinates along x=154 and x=488
  const wireLocalX = 154;
  const wireTunnelX = 488;
  const wireCliproxyX = 716;
  const wireWorkerX = 412;
  const wireDataX = 690;
  const wireWorkerDataX = 147;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 880" width="1200" height="880" role="img" aria-labelledby="arch-title arch-desc">
  <title id="arch-title">Heimdall v2.2 System Architecture and Deployment Topology</title>
  <desc id="arch-desc">Self-hosted multi-tenant wardrobe intelligence topology: Browser and Mobile PWA clients through Cloudflare Edge and UFW zero-ingress firewall into cloudflared (heimdall_edge), Next.js 15 Heimdall container (fail-closed AsyncLocalStorage tenancy, 17 API routes, 5-pool SQLite job queue, OKLCH engine, R2MediaStore), air-gapped FastAPI ONNX enrichment-worker (heimdall_internal), zero-.env ./data bind mount, host CLIProxyAPI with Gemini Direct failover, optional Antigravity Bridge, Open-Meteo API, private Cloudflare R2 bucket, and optional OpenSearch 2.18.</desc>
  <defs>
    <linearGradient id="chromeRail" x1="0%" y1="0%" x2="0%" y2="100%">
      ${chromeStopsXml}
    </linearGradient>
    <pattern id="halftone" width="8" height="8" patternUnits="userSpaceOnUse">
      <rect x="0" y="0" width="1" height="1" fill="${t.halftoneDot}" />
      <rect x="4" y="4" width="1" height="1" fill="${t.halftoneDot}" />
    </pattern>
    <pattern id="hazard" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect x="0" y="0" width="4" height="8" fill="${t.crimson}" />
      <rect x="4" y="0" width="4" height="8" fill="${t.canvas}" />
    </pattern>
  </defs>

  <!-- Outer Field & Primary Chassis Perimeter -->
  <rect x="0" y="0" width="1200" height="880" fill="${t.canvas}" />
  <rect x="16" y="16" width="1168" height="848" fill="${t.canvas}" stroke="${t.borderOuter}" stroke-width="1.5" />

  <!-- ===================================================================== -->
  <!-- 1. MASTHEAD CHROME RAIL & SEAM STICKER                                -->
  <!-- ===================================================================== -->
  <rect x="16" y="16" width="1168" height="28" fill="url(#chromeRail)" stroke="${t.borderOuter}" stroke-width="1.5" />
  ${dymoEl(t, { x: 24, y: 20, w: dymoLeft1W, h: 20, text: "SYS.ARCH // HEIMDALL v2.2", size: 9.5, tracking: 0.5 })}
  ${dymoEl(t, { x: 24 + dymoLeft1W + 6, y: 20, w: dymoLeft2W, h: 20, text: "FIG. 01", size: 9.5, tracking: 0.5 })}
  ${dymoEl(t, { x: stickerX - 12 - dymoRightW, y: 20, w: dymoRightW, h: 20, text: "ZERO-.ENV // 4 GB VPS + 2 GB SWAP", size: 9.5, tracking: 0.45 })}

  <!-- Die-Cut Acid Volt Seam Sticker (Hard 2px 2px offset) -->
  <rect x="${stickerX + 2}" y="${stickerY + 2}" width="${stickerW}" height="${stickerH}" fill="${t.stickerShadow}" />
  ${pillEl({
    x: stickerX,
    y: stickerY,
    w: stickerW,
    h: stickerH,
    text: stickerText,
    fill: t.stickerBg,
    stroke: t.stickerBorder,
    textFill: t.stickerInk,
    fontSize: 9.5,
    weight: "700",
    tracking: 0.6,
    strokeWidth: 1.5,
  })}

  <!-- ===================================================================== -->
  <!-- 2. TITLE & TELEMETRY STRIP                                            -->
  <!-- ===================================================================== -->
  <rect x="16" y="44" width="1168" height="48" fill="${t.panel}" stroke="${t.borderOuter}" stroke-width="1" />
  ${miniEmblem(28, 53, 30, t.borderOuter)}
  ${textEl({ x: 70, y: 66, text: "HEIMDALL", font: FONT_SANS, size: 18, weight: "700", fill: t.inkPrimary, tracking: 1.2 })}
  ${textEl({ x: 70, y: 82, text: "System Architecture & Multi-Tenant Deployment Topology", font: FONT_MONO, size: 10.5, weight: "400", fill: t.inkSecondary })}

  <!-- 4 Contiguous Swiss Telemetry Cells -->
  <rect x="644" y="44" width="135" height="48" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 656, y: 60, text: "PUBLIC PORTS", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkMuted, tracking: 0.6 })}
  ${textEl({ x: 656, y: 78, text: "0 WEB · SSH ONLY", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}

  <rect x="779" y="44" width="135" height="48" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 791, y: 60, text: "RAM CAPS", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkMuted, tracking: 0.6 })}
  ${textEl({ x: 791, y: 78, text: "1024+1792+192m", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}

  <rect x="914" y="44" width="135" height="48" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 926, y: 60, text: "TENANCY", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkMuted, tracking: 0.6 })}
  ${textEl({ x: 926, y: 78, text: "ALS + SQLITE WAL", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}

  <rect x="1049" y="44" width="135" height="48" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 1061, y: 60, text: "NETWORKS", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkMuted, tracking: 0.6 })}
  ${textEl({ x: 1061, y: 78, text: "3 DOCKER BRIDGES", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}

  <!-- ===================================================================== -->
  <!-- 3. OPEN WORKSPACE FIELD WITH HALFTONE & REGISTRATION CROSSHAIRS       -->
  <!-- ===================================================================== -->
  <rect x="17" y="93" width="1166" height="730" fill="url(#halftone)" />
  ${crosshair(25, 101, t.inkMuted)}
  ${crosshair(1175, 101, t.inkMuted)}
  ${crosshair(25, 815, t.inkMuted)}
  ${crosshair(1175, 815, t.inkMuted)}

  <!-- ===================================================================== -->
  <!-- 4. TOP BAND — PUBLIC SURFACE & CONTROL PLANE                          -->
  <!-- ===================================================================== -->
  <!-- [01] CLIENTS -->
  <rect x="34" y="108" width="260" height="76" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="34" y="108" width="260" height="22" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 44, y: 123, text: "[01] CLIENTS", font: FONT_SANS, size: 11.5, weight: "700", fill: t.inkPrimary, tracking: 0.5 })}
  ${pillEl({ x: 224, y: 111, w: 62, h: 16, text: "SPA / PWA", fill: t.panel, stroke: t.borderGrid, textFill: t.inkSecondary, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 44, y: 145, text: "Browser SPA & Mobile PWA", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 44, y: 160, text: "/ · /login · /invite · /admin", font: FONT_MONO, size: 9, fill: t.inkSecondary })}
  ${textEl({ x: 44, y: 175, text: "Dark & Light · 320px+ · ETag", font: FONT_MONO, size: 9, fill: t.inkMuted })}

  <!-- Clients -> Cloudflare Edge -->
  ${drawWire({ points: [[294, 146], [356, 146]], color: t.wirePrimary, width: 1.75, endArrow: "right" })}
  ${textEl({ x: 325, y: 139, text: "HTTPS", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, anchor: "middle" })}
  ${textEl({ x: 325, y: 158, text: "TLS 1.3", font: FONT_MONO, size: 8.5, fill: t.inkSecondary, anchor: "middle" })}

  <!-- [02] CLOUDFLARE EDGE -->
  <rect x="356" y="108" width="478" height="76" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="356" y="108" width="478" height="22" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="356" y="108" width="4" height="76" fill="${t.cyan}" />
  ${textEl({ x: 370, y: 123, text: "[02] CLOUDFLARE EDGE", font: FONT_SANS, size: 11.5, weight: "700", fill: t.inkPrimary, tracking: 0.5 })}
  ${pillEl({ x: 712, y: 111, w: 114, h: 16, text: "EDGE PROXY & WAF", fill: t.cyanTint, stroke: t.cyan, textFill: t.cyan, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 370, y: 145, text: "DNS Proxy · 100 MB body cap (ZIP <= 95 MB) · OpenTofu", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  <!-- Cloudflare 3 sub-cells -->
  <rect x="368" y="154" width="146" height="23" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 441, y: 169, text: "SSL Full (strict)", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary, anchor: "middle" })}
  <rect x="514" y="154" width="158" height="23" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 593, y: 169, text: "Bypass /api/* Cache", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary, anchor: "middle" })}
  <rect x="672" y="154" width="154" height="23" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 749, y: 169, text: "WAF Auth 15 req/m", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary, anchor: "middle" })}

  <!-- IAC // DELIVERY -->
  <rect x="936" y="108" width="230" height="76" fill="${t.recessed}" stroke="${t.borderPerf}" stroke-width="1.25" stroke-dasharray="4 3" />
  <line x1="936" y1="130" x2="1166" y2="130" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 946, y: 123, text: "IAC // DELIVERY", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${pillEl({ x: 1066, y: 111, w: 92, h: 16, text: "CONTROL PLANE", fill: t.panel, stroke: t.borderGrid, textFill: t.inkMuted, fontSize: 7.5, tracking: 0.3 })}
  ${textEl({ x: 946, y: 145, text: "OpenTofu (CF Edge & R2)", font: FONT_MONO, size: 9, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 159, text: "Ansible + AES-256 Vault", font: FONT_MONO, size: 9, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 173, text: "GHCR · Lima + act UAT", font: FONT_MONO, size: 9, fill: t.inkMuted })}

  <!-- ===================================================================== -->
  <!-- 5. UFW BOUNDARY & INGRESS / TUNNEL WIRES                             -->
  <!-- ===================================================================== -->
  <rect x="34" y="203" width="12" height="6" fill="url(#hazard)" stroke="${t.crimson}" stroke-width="0.75" />
  <line x1="46" y1="206" x2="822" y2="206" stroke="${t.crimson}" stroke-width="1.25" stroke-dasharray="5 3" />
  <rect x="822" y="203" width="12" height="6" fill="url(#hazard)" stroke="${t.crimson}" stroke-width="0.75" />

  <!-- Optional Local/Tailscale wire at x=154 -->
  <rect x="${wireLocalX - 4}" y="201" width="8" height="10" fill="${t.canvas}" />
  ${drawWire({ points: [[wireLocalX, 184], [wireLocalX, 273]], color: t.wireMuted, width: 1.25, dashed: true, endArrow: "down" })}
  ${pillEl({ x: wireLocalX - 36, y: 197, w: 72, h: 17, text: "DEV / LAN", fill: t.panel, stroke: t.borderPerf, textFill: t.inkMuted, fontSize: 8, tracking: 0.3 })}

  <!-- UFW Deny Incoming Pill -->
  ${pillEl({ x: 210, y: 196, w: 248, h: 20, text: "UFW DENY INCOMING · SSH ONLY", fill: t.dymoBg, stroke: t.crimson, textFill: t.dymoInk, fontSize: 9, tracking: 0.5 })}
  <rect x="217" y="203" width="6" height="6" fill="${t.crimson}" />

  <!-- Outbound Tunnel wire at x=488 -->
  <rect x="${wireTunnelX - 5}" y="201" width="10" height="10" fill="${t.canvas}" />
  ${drawWire({ points: [[wireTunnelX, 184], [wireTunnelX, 273]], color: t.cyan, width: 1.75, startArrow: "up", endArrow: "down" })}
  ${pillEl({ x: 500, y: 196, w: 162, h: 20, text: "OUTBOUND QUIC / HTTP2", fill: t.cyanTint, stroke: t.cyan, textFill: t.cyan, fontSize: 8.5, tracking: 0.4 })}

  <!-- ===================================================================== -->
  <!-- 6. LEFT COLUMN — [03] SELF-HOSTED VPS · DOCKER COMPOSE               -->
  <!-- ===================================================================== -->
  <rect x="34" y="224" width="800" height="582" fill="${t.vpsBg}" stroke="${t.borderOuter}" stroke-width="1.5" />
  <rect x="34" y="224" width="800" height="26" fill="url(#chromeRail)" stroke="${t.borderOuter}" stroke-width="1.5" />

  <!-- Bulkhead pass-through channels through the VPS chrome rail so wires never collide with chrome/Dymo -->
  <rect x="${wireLocalX - 7}" y="223" width="14" height="28" fill="${t.canvas}" />
  <line x1="${wireLocalX - 7}" y1="224" x2="${wireLocalX - 7}" y2="250" stroke="${t.borderOuter}" stroke-width="1" />
  <line x1="${wireLocalX + 7}" y1="224" x2="${wireLocalX + 7}" y2="250" stroke="${t.borderOuter}" stroke-width="1" />
  ${drawWire({ points: [[wireLocalX, 222], [wireLocalX, 252]], color: t.wireMuted, width: 1.25, dashed: true })}

  <rect x="${wireTunnelX - 7}" y="223" width="14" height="28" fill="${t.canvas}" />
  <line x1="${wireTunnelX - 7}" y1="224" x2="${wireTunnelX - 7}" y2="250" stroke="${t.borderOuter}" stroke-width="1" />
  <line x1="${wireTunnelX + 7}" y1="224" x2="${wireTunnelX + 7}" y2="250" stroke="${t.borderOuter}" stroke-width="1" />
  ${drawWire({ points: [[wireTunnelX, 222], [wireTunnelX, 252]], color: t.cyan, width: 1.75 })}

  ${dymoEl(t, { x: 42, y: 227, w: 98, h: 20, text: "[03] VPS HOST", size: 9, tracking: 0.4 })}
  ${dymoEl(t, { x: 174, y: 227, w: 244, h: 20, text: "SELF-HOSTED · DOCKER COMPOSE", size: 9, tracking: 0.45 })}
  ${dymoEl(t, { x: 600, y: 227, w: 224, h: 20, text: "ZERO-.ENV (NO SECRETS IN ENV)", size: 9, tracking: 0.4 })}

  <!-- Sub-row A1: Optional local loopback / Tailscale -->
  <rect x="50" y="273" width="252" height="39" fill="${t.panel}" stroke="${t.borderPerf}" stroke-width="1.25" stroke-dasharray="4 3" />
  ${textEl({ x: 60, y: 289, text: "127.0.0.1:3000", font: FONT_MONO, size: 10.5, weight: "700", fill: t.inkPrimary })}
  ${pillEl({ x: 228, y: 278, w: 66, h: 16, text: "DEV / OPT", fill: t.recessed, stroke: t.borderGrid, textFill: t.inkMuted, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 60, y: 304, text: "Local dev or Tailscale (no tunnel)", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}
  ${drawWire({ points: [[wireLocalX, 312], [wireLocalX, 350]], color: t.wireMuted, width: 1.25, dashed: true, endArrow: "down" })}

  <!-- Sub-row A2: NET heimdall_edge + cloudflared -->
  <rect x="320" y="259" width="276" height="60" fill="${t.recessed}" stroke="${t.cyan}" stroke-width="1.25" stroke-dasharray="4 3" />
  ${textEl({ x: 328, y: 270, text: "NET: heimdall_edge", font: FONT_MONO, size: 8.5, weight: "700", fill: t.cyan, tracking: 0.3 })}
  <rect x="328" y="273" width="260" height="39" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.25" />
  <rect x="328" y="273" width="3" height="39" fill="${t.cyan}" />
  ${textEl({ x: 338, y: 289, text: "cloudflared", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.3 })}
  ${pillEl({ x: 538, y: 277, w: 42, h: 16, text: "192m", fill: t.recessed, stroke: t.borderGrid, textFill: t.inkPrimary, fontSize: 8.5 })}
  ${textEl({ x: 338, y: 304, text: "non-root · --no-autoupdate", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}

  ${drawWire({ points: [[wireTunnelX, 312], [wireTunnelX, 350]], color: t.cyan, width: 1.75, endArrow: "down" })}
  ${pillEl({ x: wireTunnelX - 38, y: 325, w: 76, h: 17, text: "HTTP :3000", fill: t.panel, stroke: t.cyan, textFill: t.cyan, fontSize: 8, tracking: 0.3 })}

  <!-- Sub-row A3: HOST systemd + CLIProxyAPI -->
  <rect x="612" y="259" width="208" height="60" fill="${t.recessed}" stroke="${t.orange}" stroke-width="1.25" stroke-dasharray="4 3" />
  ${textEl({ x: 620, y: 270, text: "HOST: systemd", font: FONT_MONO, size: 8.5, weight: "700", fill: t.orange, tracking: 0.3 })}
  <rect x="620" y="273" width="192" height="39" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.25" />
  <rect x="620" y="273" width="3" height="39" fill="${t.orange}" />
  ${textEl({ x: 630, y: 289, text: "CLIProxyAPI", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.3 })}
  ${pillEl({ x: 758, y: 277, w: 46, h: 16, text: ":8317", fill: t.orangeTint, stroke: t.orange, textFill: t.orange, fontSize: 8.5 })}
  ${textEl({ x: 630, y: 304, text: "ufw allow 172.16/12", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}

  ${drawWire({ points: [[wireCliproxyX, 312], [wireCliproxyX, 350]], color: t.orange, width: 1.5, startArrow: "up", endArrow: "down" })}
  ${pillEl({ x: wireCliproxyX - 62, y: 325, w: 124, h: 17, text: "host.docker.internal", fill: t.panel, stroke: t.orange, textFill: t.orange, fontSize: 8, tracking: 0.2 })}

  <!-- Sub-row B: heimdall Container -->
  <rect x="50" y="350" width="770" height="200" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="50" y="350" width="770" height="28" fill="${t.headerBarBg}" stroke="${t.borderStrong}" stroke-width="1" />
  ${textEl({ x: 62, y: 368, text: "heimdall", font: FONT_SANS, size: 12.5, weight: "700", fill: t.headerBarInk, tracking: 0.6 })}
  ${textEl({ x: 132, y: 368, text: "Next.js 15 · React 19 · Node 22 · non-root", font: FONT_MONO, size: 9.5, fill: t.headerBarMuted })}
  ${pillEl({ x: 622, y: 355, w: 122, h: 18, text: "no-new-privileges", fill: t.dymoBg, stroke: t.dymoStroke, textFill: t.dymoInk, fontSize: 8, tracking: 0.3 })}
  ${pillEl({ x: 752, y: 355, w: 58, h: 18, text: "1024m", fill: t.volt, stroke: "#090A0D", textFill: "#090A0D", fontSize: 9, tracking: 0.4 })}

  <!-- Gate Strip (2 Contiguous Cells) -->
  <rect x="60" y="386" width="302" height="50" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 70, y: 400, text: "AUTH & TENANCY GATE", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 70, y: 414, text: "middleware.ts (heimdall_session)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 70, y: 428, text: "scryptSync -> runWithTenant (ALS)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}

  <rect x="362" y="386" width="448" height="50" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 372, y: 400, text: "17 API ROUTES · FAIL-CLOSED PER TENANT", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 372, y: 414, text: "/state · /actions · /auth/* · /admin · /jobs/*", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 372, y: 428, text: "/enrichment · /triptych · /media/* · /upload · /logs · /profile", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}

  <!-- 3 Contiguous Domain Columns -->
  <rect x="60" y="444" width="244" height="96" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="60" y="444" width="244" height="20" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 70, y: 458, text: "STYLING & TASTE CORE", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 70, y: 477, text: "100-pt perceptual OKLCH", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 70, y: 491, text: "Style packs: M / W / unisex", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 70, y: 505, text: "5-day planner & trip packer", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 70, y: 519, text: "BT 4-lane calibrator + priors", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 70, y: 533, text: "Caches keyed by tenant + rev", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <rect x="304" y="444" width="256" height="96" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="304" y="444" width="256" height="20" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 314, y: 458, text: "JOBS, RENDER & VLM", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 314, y: 477, text: "instrumentation.ts scheduler", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 314, y: 491, text: "5 SQLite-leased worker pools", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 314, y: 505, text: "Triptych MMU baker + CAS", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 314, y: 519, text: "lookbook-gen & VLM tagger", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 314, y: 533, text: "Prompt sanitizer & nonces", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <rect x="560" y="444" width="250" height="96" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="560" y="444" width="250" height="20" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 570, y: 458, text: "MEDIASTORE & LOGGER", font: FONT_MONO, size: 9, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 570, y: 477, text: "R2MediaStore / LocalDisk", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 570, y: 491, text: "128 MB RAM LRU + disk tier", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 570, y: 505, text: "Path allowlist + magic bytes", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 570, y: 519, text: "ETag · private · CSP: sandbox", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 570, y: 533, text: "tr_* secret-scrubbed logger", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- Sub-row C: Air-gapped CV Worker (NET: heimdall_internal) -->
  <rect x="50" y="582" width="510" height="88" fill="${t.recessed}" stroke="${t.crimson}" stroke-width="1.25" stroke-dasharray="4 3" />
  <rect x="50" y="582" width="4" height="88" fill="${t.crimson}" />
  ${textEl({ x: 62, y: 595, text: "NET: heimdall_internal (internal: true)", font: FONT_MONO, size: 8.5, weight: "700", fill: t.crimson, tracking: 0.3 })}
  ${pillEl({ x: 466, y: 585, w: 84, h: 15, text: "NO INTERNET", fill: t.crimsonTint, stroke: t.crimson, textFill: t.crimson, fontSize: 8, tracking: 0.3 })}

  <!-- Wire heimdall <-> enrichment-worker -->
  ${drawWire({ points: [[wireWorkerX, 550], [wireWorkerX, 601]], color: t.wirePrimary, width: 1.5, startArrow: "up", endArrow: "down" })}
  ${pillEl({ x: wireWorkerX - 38, y: 559, w: 76, h: 17, text: "HTTP :8090", fill: t.panel, stroke: t.borderStrong, textFill: t.inkPrimary, fontSize: 8, tracking: 0.3 })}

  <!-- Inner enrichment-worker Card -->
  <rect x="62" y="601" width="488" height="59" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.25" />
  ${textEl({ x: 72, y: 618, text: "enrichment-worker", font: FONT_SANS, size: 11.5, weight: "700", fill: t.inkPrimary, tracking: 0.3 })}
  ${textEl({ x: 202, y: 618, text: "Py 3.11 · FastAPI · 1 worker", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${pillEl({ x: 442, y: 605, w: 46, h: 16, text: ":8090", fill: t.recessed, stroke: t.borderGrid, textFill: t.inkPrimary, fontSize: 8.5 })}
  ${pillEl({ x: 494, y: 605, w: 48, h: 16, text: "1792m", fill: t.recessed, stroke: t.borderGrid, textFill: t.inkPrimary, fontSize: 8.5 })}

  <rect x="68" y="628" width="160" height="26" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 148, y: 644, text: "rembg ONNX (120s unload)", font: FONT_MONO, size: 8, weight: "700", fill: t.inkSecondary, anchor: "middle" })}
  <rect x="228" y="628" width="156" height="26" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 306, y: 644, text: "OKLab + 3-cluster OKLCH", font: FONT_MONO, size: 8, weight: "700", fill: t.inkSecondary, anchor: "middle" })}
  <rect x="384" y="628" width="160" height="26" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 464, y: 644, text: "EXIF 3x3 & Triptych Slicer", font: FONT_MONO, size: 8, weight: "700", fill: t.inkSecondary, anchor: "middle" })}

  <!-- Wire heimdall <-> ./data bind mount -->
  ${drawWire({ points: [[wireDataX, 550], [wireDataX, 698]], color: t.wirePrimary, width: 1.75, startArrow: "up", endArrow: "down" })}
  <rect x="${wireDataX - 86}" y="608" width="172" height="32" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1" />
  ${textEl({ x: wireDataX, y: 621, text: "./data:/app/data (rw)", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary, anchor: "middle" })}
  ${textEl({ x: wireDataX, y: 634, text: "WAL DBs · config · cache · logs", font: FONT_MONO, size: 8, fill: t.inkMuted, anchor: "middle" })}

  <!-- Wire enrichment-worker <- ./data (:ro mount) -->
  ${drawWire({ points: [[wireWorkerDataX, 660], [wireWorkerDataX, 698]], color: t.wireMuted, width: 1.5, startArrow: "up" })}
  ${pillEl({ x: wireWorkerDataX - 62, y: 676, w: 124, h: 16, text: "models/ · system:ro", fill: t.panel, stroke: t.borderPerf, textFill: t.inkSecondary, fontSize: 8, tracking: 0.2 })}

  <!-- Sub-row D: ./data Bind Mount -->
  <rect x="50" y="698" width="770" height="94" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="50" y="698" width="770" height="22" fill="${t.tyvek}" stroke="${t.borderStrong}" stroke-width="1" />
  ${textEl({ x: 60, y: 713, text: "./data", font: FONT_MONO, size: 10, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 106, y: 713, text: "BIND MOUNT — ZERO-.ENV PERSISTENCE", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkSecondary, tracking: 0.4 })}
  ${textEl({ x: 810, y: 713, text: "NO .ENV FILES · SQLITE WAL", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkMuted, anchor: "end", tracking: 0.4 })}

  <rect x="50" y="720" width="193" height="72" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 60, y: 736, text: "models/ & system/", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 60, y: 752, text: "isnet-general-use.onnx", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 60, y: 766, text: "global_config.json", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 60, y: 780, text: "secrets.local.json (600)", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <rect x="243" y="720" width="193" height="72" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 253, y: 736, text: "system/*.db (WAL)", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 253, y: 752, text: "users.db (auth, TCC credits)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 253, y: 766, text: "jobs.db (leases, pools)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 253, y: 780, text: "cloudflared/ creds", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <rect x="436" y="720" width="192" height="72" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 446, y: 736, text: "users/<slug>/", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 446, y: 752, text: "wardrobe.db (LRU <= 16)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 446, y: 766, text: "config.json · BYOK", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 446, y: 780, text: "config · seed · media", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <rect x="628" y="720" width="192" height="72" fill="${t.panel}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 638, y: 736, text: "cache/ & logs/", font: FONT_MONO, size: 8.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 638, y: 752, text: "cache/media/ disk tier", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 638, y: 766, text: "cache/{jobs,uploads}/", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 638, y: 780, text: "logs/*.jsonl (14d)", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- ===================================================================== -->
  <!-- 7. RIGHT COLUMN — EXTERNAL, CLOUD & OPTIONAL COMPANIONS               -->
  <!-- ===================================================================== -->
  <!-- [04] GEMINI & AI API -->
  <rect x="936" y="224" width="230" height="108" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="936" y="224" width="230" height="22" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="936" y="224" width="4" height="108" fill="${t.orange}" />
  ${textEl({ x: 948, y: 239, text: "[04] GEMINI & AI API", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 948, y: 260, text: "ImageGen & VLM Upstream", font: FONT_MONO, size: 9.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 948, y: 277, text: "Primary via CLIProxyAPI", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 292, text: "Failover: Gemini Direct", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 307, text: "Live toggle (no rebuild)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 322, text: "Optional tenant BYOK", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- [05] ANTIGRAVITY BRIDGE -->
  <rect x="936" y="348" width="230" height="90" fill="${t.recessed}" stroke="${t.borderPerf}" stroke-width="1.25" stroke-dasharray="4 3" />
  <line x1="936" y1="370" x2="1166" y2="370" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 946, y: 363, text: "[05] ANTIGRAVITY", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${pillEl({ x: 1094, y: 351, w: 64, h: 16, text: "OPT · $0", fill: t.panel, stroke: t.borderGrid, textFill: t.inkMuted, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 946, y: 384, text: "Local Worker File-Drop", font: FONT_MONO, size: 9.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 946, y: 399, text: "ConversationService RPC", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 414, text: "Zero-shell atomic drop", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 429, text: "save-baked-lookbook.mjs", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- [06] OPEN-METEO API -->
  <rect x="936" y="454" width="230" height="74" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="936" y="454" width="230" height="22" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 946, y: 469, text: "[06] OPEN-METEO API", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${textEl({ x: 946, y: 490, text: "Hourly 5-Day Forecast", font: FONT_MONO, size: 9.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 946, y: 505, text: "3-slice commute window", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 520, text: "3.5s timeout + fallback", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- [07] CLOUDFLARE R2 -->
  <rect x="936" y="544" width="230" height="132" fill="${t.panel}" stroke="${t.borderStrong}" stroke-width="1.5" />
  <rect x="936" y="544" width="230" height="22" fill="${t.recessed}" stroke="${t.borderGrid}" stroke-width="1" />
  <rect x="936" y="544" width="4" height="132" fill="${t.cyan}" />
  ${textEl({ x: 948, y: 559, text: "[07] CLOUDFLARE R2", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${pillEl({ x: 1098, y: 547, w: 60, h: 16, text: "PRIVATE", fill: t.cyanTint, stroke: t.cyan, textFill: t.cyan, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 948, y: 584, text: "Bucket: r2:heimdall", font: FONT_MONO, size: 9.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 948, y: 602, text: "users/<slug>/media/", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 620, text: "S3 API · lazy LRU/disk", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 638, text: "live/ & backups/daily/", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 948, y: 656, text: "VACUUM INTO + rclone", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- [08] OPENSEARCH 2.18 -->
  <rect x="936" y="692" width="230" height="114" fill="${t.recessed}" stroke="${t.borderPerf}" stroke-width="1.25" stroke-dasharray="4 3" />
  <line x1="936" y1="714" x2="1166" y2="714" stroke="${t.borderGrid}" stroke-width="1" />
  ${textEl({ x: 946, y: 707, text: "[08] OPENSEARCH", font: FONT_SANS, size: 11, weight: "700", fill: t.inkPrimary, tracking: 0.4 })}
  ${pillEl({ x: 1094, y: 695, w: 64, h: 16, text: "OPTIONAL", fill: t.panel, stroke: t.borderGrid, textFill: t.inkMuted, fontSize: 8, tracking: 0.3 })}
  ${textEl({ x: 946, y: 731, text: "Logs & Dashboards 2.18", font: FONT_MONO, size: 9.5, weight: "700", fill: t.inkPrimary })}
  ${textEl({ x: 946, y: 748, text: "Async _bulk (logger sink)", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 764, text: "500-doc ring + breaker", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 780, text: "Backfill: logs/*.jsonl", font: FONT_MONO, size: 8.5, fill: t.inkSecondary })}
  ${textEl({ x: 946, y: 796, text: "Idempotent _id: eventId", font: FONT_MONO, size: 8.5, fill: t.inkMuted })}

  <!-- ===================================================================== -->
  <!-- 8. GUTTER WIRES (STRICTLY DISJOINT Y-INTERVALS, ZERO CROSSINGS)       -->
  <!-- ===================================================================== -->
  <!-- A: CLIProxyAPI -> Gemini & AI API (PRIMARY) -->
  ${drawWire({ points: [[812, 288], [936, 288]], color: t.orange, width: 1.5, endArrow: "right" })}
  ${pillEl({ x: 856, y: 280, w: 58, h: 16, text: "PRIMARY", fill: t.panel, stroke: t.orange, textFill: t.orange, fontSize: 7.5, tracking: 0.3 })}

  <!-- B: heimdall -> Gemini & AI API (FAILOVER) -->
  ${drawWire({ points: [[820, 384], [850, 384], [850, 314], [936, 314]], color: t.orange, width: 1.5, dashed: true, endArrow: "right" })}
  ${pillEl({ x: 862, y: 306, w: 60, h: 16, text: "FAILOVER", fill: t.panel, stroke: t.orange, textFill: t.orange, fontSize: 7.5, tracking: 0.2 })}

  <!-- C: heimdall <-> Antigravity Bridge (RPC / DROP) -->
  ${drawWire({ points: [[820, 410], [936, 410]], color: t.wireMuted, width: 1.25, dashed: true, startArrow: "left", endArrow: "right" })}
  ${pillEl({ x: 850, y: 402, w: 70, h: 16, text: "RPC / DROP", fill: t.panel, stroke: t.borderPerf, textFill: t.inkSecondary, fontSize: 7.5, tracking: 0.2 })}

  <!-- D: heimdall -> Open-Meteo API (HTTPS) -->
  ${drawWire({ points: [[820, 491], [936, 491]], color: t.wirePrimary, width: 1.5, endArrow: "right" })}
  ${pillEl({ x: 860, y: 483, w: 50, h: 16, text: "HTTPS", fill: t.panel, stroke: t.borderStrong, textFill: t.inkPrimary, fontSize: 7.5, tracking: 0.3 })}

  <!-- E: heimdall <-> Cloudflare R2 (S3 API) -->
  ${drawWire({ points: [[820, 534], [850, 534], [850, 586], [936, 586]], color: t.cyan, width: 1.75, startArrow: "left", endArrow: "right" })}
  ${pillEl({ x: 863, y: 578, w: 56, h: 16, text: "S3 API", fill: t.panel, stroke: t.cyan, textFill: t.cyan, fontSize: 7.5, tracking: 0.3 })}

  <!-- F: ./data -> Cloudflare R2 (rclone) -->
  ${drawWire({ points: [[820, 728], [850, 728], [850, 646], [936, 646]], color: t.cyan, width: 1.5, dashed: true, startArrow: "left", endArrow: "right" })}
  ${pillEl({ x: 863, y: 638, w: 56, h: 16, text: "rclone", fill: t.panel, stroke: t.cyan, textFill: t.cyan, fontSize: 7.5, tracking: 0.3 })}

  <!-- G: ./data & logger -> OpenSearch 2.18 (LOGS / _bulk) -->
  ${drawWire({ points: [[820, 762], [936, 762]], color: t.wireMuted, width: 1.25, dashed: true, endArrow: "right" })}
  ${pillEl({ x: 846, y: 754, w: 76, h: 16, text: "LOGS / _bulk", fill: t.panel, stroke: t.borderPerf, textFill: t.inkSecondary, fontSize: 7.5, tracking: 0.2 })}

  <!-- ===================================================================== -->
  <!-- 9. BOTTOM LEGEND BAR                                                  -->
  <!-- ===================================================================== -->
  <rect x="16" y="824" width="1168" height="40" fill="${t.panel}" stroke="${t.borderOuter}" stroke-width="1" />

  ${drawWire({ points: [[30, 844], [58, 844]], color: t.wirePrimary, width: 1.75, endArrow: "right" })}
  ${textEl({ x: 66, y: 847, text: "Core traffic / mount", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  ${drawWire({ points: [[204, 844], [232, 844]], color: t.cyan, width: 1.75, endArrow: "right" })}
  ${textEl({ x: 240, y: 847, text: "Edge tunnel / R2", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  ${drawWire({ points: [[354, 844], [382, 844]], color: t.orange, width: 1.5, endArrow: "right" })}
  ${textEl({ x: 390, y: 847, text: "AI / VLM gateway", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  ${drawWire({ points: [[504, 844], [532, 844]], color: t.wireMuted, width: 1.5, dashed: true, endArrow: "right" })}
  ${textEl({ x: 540, y: 847, text: "Optional / failover / sync", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  <rect x="712" y="839" width="10" height="10" fill="${t.crimson}" />
  <rect x="724" y="841" width="14" height="6" fill="url(#hazard)" stroke="${t.crimson}" stroke-width="0.75" />
  ${textEl({ x: 746, y: 847, text: "UFW / air-gap", font: FONT_MONO, size: 9.5, fill: t.inkSecondary })}

  ${textEl({ x: 1170, y: 847, text: "GEN: scripts/tools/generate-architecture-diagram.mjs", font: FONT_MONO, size: 9, fill: t.inkMuted, anchor: "end" })}
</svg>
`;
}

function main() {
  const checkOnly = process.argv.includes("--check");
  if (!checkOnly) {
    fs.mkdirSync(ASSETS_DIR, { recursive: true });
  }

  let mismatches = 0;
  for (const theme of Object.values(THEMES)) {
    const outPath = path.join(ASSETS_DIR, theme.file);
    const svg = renderSvg(theme);
    if (checkOnly) {
      if (!fs.existsSync(outPath)) {
        console.error(`[check] Missing generated diagram: ${path.relative(REPO_ROOT, outPath)}`);
        mismatches++;
        continue;
      }
      const existing = fs.readFileSync(outPath, "utf8");
      if (existing !== svg) {
        console.error(
          `[check] Out-of-date diagram: ${path.relative(REPO_ROOT, outPath)} — run node scripts/tools/generate-architecture-diagram.mjs`
        );
        mismatches++;
      } else {
        console.log(`[check] OK: ${path.relative(REPO_ROOT, outPath)}`);
      }
    } else {
      fs.writeFileSync(outPath, svg, "utf8");
      console.log(`Generated ${path.relative(REPO_ROOT, outPath)} (${svg.length} bytes)`);
    }
  }

  if (checkOnly && mismatches > 0) {
    process.exit(1);
  }
}

main();

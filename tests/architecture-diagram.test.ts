import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../..");
const GENERATOR_SCRIPT = path.join(REPO_ROOT, "scripts/generate-architecture-diagram.mjs");
const DARK_SVG_PATH = path.join(REPO_ROOT, "docs/assets/architecture-dark.svg");
const LIGHT_SVG_PATH = path.join(REPO_ROOT, "docs/assets/architecture-light.svg");
const README_PATH = path.join(REPO_ROOT, "README.md");

describe("README system architecture SVG diagrams", () => {
  it("keeps generated dark and light SVGs strictly in sync with generator --check", () => {
    const res = spawnSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `Generator --check failed:\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /\[check\] OK: docs\/assets\/architecture-dark\.svg/);
    assert.match(res.stdout, /\[check\] OK: docs\/assets\/architecture-light\.svg/);
  });

  it("enforces GitHub-safe SVG primitives, 0px radius, and Graphic Realism theme tokens", () => {
    for (const svgPath of [DARK_SVG_PATH, LIGHT_SVG_PATH]) {
      const svg = fs.readFileSync(svgPath, "utf8");
      const name = path.basename(svgPath);

      assert.ok(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), `${name} missing XML header`);
      assert.ok(
        svg.includes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 880" width="1200" height="880"'),
        `${name} missing expected SVG root dimensions`
      );
      assert.match(svg, /<title id="arch-title">.+<\/title>/, `${name} missing title`);
      assert.match(svg, /<desc id="arch-desc">.+<\/desc>/, `${name} missing desc`);

      // GitHub <img> SVG safety & visual invariants
      assert.equal(/<script\b/i.test(svg), false, `${name} must not contain <script>`);
      assert.equal(/<foreignObject\b/i.test(svg), false, `${name} must not contain <foreignObject>`);
      assert.equal(/<circle\b/i.test(svg), false, `${name} must not contain <circle>`);
      assert.equal(/\br[xy]\s*=/i.test(svg), false, `${name} must keep 0px corners (no rx/ry)`);
      assert.equal(/feGaussianBlur|\bfilter=/i.test(svg), false, `${name} must not use blur filters`);
      assert.equal(/@import|javascript:/i.test(svg), false, `${name} contains unsafe CSS/URL directive`);
      assert.equal(/\son[a-z]+\s*=/i.test(svg), false, `${name} must not contain inline event handlers`);
      assert.equal(/dominant-baseline=/i.test(svg), false, `${name} must use explicit numeric y baselines`);

      const externalUrls = svg.match(/https?:\/\/[^\s"'<>]+/g) || [];
      assert.deepEqual(
        externalUrls,
        ["http://www.w3.org/2000/svg"],
        `${name} contains unexpected external URLs: ${externalUrls.join(", ")}`
      );

      // Core v2.2 architectural facts
      for (const expected of [
        "cloudflared",
        "heimdall_edge",
        "heimdall_internal",
        "enrichment-worker",
        "CLIProxyAPI",
        "17 API ROUTES",
        "runWithTenant",
        "users.db",
        "jobs.db",
        "wardrobe.db",
        "CLOUDFLARE R2",
        "OPENSEARCH",
        "OPEN-METEO",
        "ANTIGRAVITY",
      ]) {
        assert.ok(svg.includes(expected), `${name} missing architectural marker "${expected}"`);
      }
    }

    const darkSvg = fs.readFileSync(DARK_SVG_PATH, "utf8");
    assert.ok(darkSvg.includes('fill="#090A0D"'));
    assert.ok(darkSvg.includes('fill="#101217"'));
    assert.ok(darkSvg.includes("#00E5FF"));
    assert.ok(darkSvg.includes("#FF1F4B"));

    const lightSvg = fs.readFileSync(LIGHT_SVG_PATH, "utf8");
    assert.ok(lightSvg.includes('fill="#EAEBE6"'));
    assert.ok(lightSvg.includes('fill="#F3F4F0"'));
    assert.ok(lightSvg.includes('fill="#EAE8E1"'));
    assert.ok(lightSvg.includes("#00738A"));
    assert.ok(lightSvg.includes("#D91636"));

    // Every Light-mode Acid Volt rect must have a crisp #090A0D border
    const voltRects = lightSvg.match(/<rect\b[^>]*fill="#C8FF00"[^>]*>/g) || [];
    assert.ok(voltRects.length >= 2, "Expected Acid Volt elements in light SVG");
    for (const rect of voltRects) {
      // Mini-emblem inner accents sit inside an outer #090A0D frame; large badges must carry stroke="#090A0D".
      const isStickerOrBadge = rect.includes('height="22"') || rect.includes('height="18"');
      if (isStickerOrBadge) {
        assert.ok(rect.includes('stroke="#090A0D"'), `Light Volt badge missing #090A0D stroke: ${rect}`);
      }
    }
  });

  it("embeds dual-theme architecture <picture> in README.md without legacy Mermaid block", () => {
    const readme = fs.readFileSync(README_PATH, "utf8");
    const sectionMatch = readme.match(/## System Architecture([\s\S]*?)## Tech Stack/);
    assert.ok(sectionMatch, "README.md missing System Architecture section");
    const section = sectionMatch[1];

    assert.equal(section.includes("```mermaid"), false, "Legacy mermaid block should be replaced");
    assert.ok(section.includes("docs/assets/architecture-dark.svg"));
    assert.ok(section.includes("docs/assets/architecture-light.svg"));
    assert.ok(section.includes('prefers-color-scheme: dark'));
    assert.ok(section.includes('prefers-color-scheme: light'));
  });
});

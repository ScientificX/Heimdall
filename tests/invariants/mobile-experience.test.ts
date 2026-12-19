import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "../helpers/paths";

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

describe("HD-040 mobile experience invariants", () => {
  it("defines layout-level safe-area primitives, a QA notch hook and 16px coarse-pointer fields", () => {
    const css = read("src/styles/globals.css");

    for (const token of ["--safe-top:", "--safe-right:", "--safe-bottom:", "--safe-left:"]) {
      assert.ok(css.includes(token), `missing safe-area token ${token}`);
    }
    assert.ok(css.includes('html[data-safe-sim="notch"]'));
    assert.match(css, /@media \(pointer: coarse\), \(max-width: 767px\)/);
    assert.match(css, /input:not\(\[type="range"\]\):not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)/);
    assert.match(css, /font-size:\s*16px/);
    assert.match(css, /\.pb-safe-nav\s*\{[\s\S]*?var\(--safe-bottom\)/);
    assert.ok(css.includes(".mobile-gutter"));
    assert.ok(css.includes(".chrome-cap-strip--seam"));
    assert.ok(css.includes("--mobile-action-dock-height"));
    assert.ok(css.includes(".mobile-dock-offset"));
    assert.match(css, /\.tap\s*\{[\s\S]*?min-width:\s*44px/);
    assert.match(css, /\.tap-dense\s*\{[\s\S]*?min-width:\s*36px/);
  });

  it("keeps viewport zoom enabled and advertises viewport-fit=cover + interactive-widget", () => {
    const layout = read("src/app/layout.tsx");
    assert.match(layout, /viewportFit:\s*"cover"/);
    assert.match(layout, /interactiveWidget:\s*"resizes-content"/);
    assert.equal(/maximumScale\s*:/.test(layout), false);
    assert.equal(/userScalable\s*:\s*false/.test(layout), false);
  });

  it("wires the compact header, MENU sheet, safe-area gutters and bottom-nav semantics", () => {
    const page = read("src/app/page.tsx");

    assert.ok(page.includes("MobileMenuSheet"));
    assert.ok(page.includes('id="heimdall-app-shell"'));
    assert.ok(page.includes("mobile-gutter"));
    assert.ok(page.includes("pt-safe"));
    assert.ok(page.includes('aria-haspopup="dialog"'));
    assert.ok(page.includes('aria-label="Primary"'));
    assert.match(page, /aria-current=\{active \? "page" : undefined\}/);
    assert.ok(page.includes("hasMobileActionDock"));
    assert.ok(page.includes("resolveMobileCarouselIndex"));
    assert.ok(page.includes("MobileOutfitActionDock"));
    assert.ok(page.includes('aria-roledescription="carousel"'));
  });

  it("runs every full-screen overlay through the shared DialogSurface/useDialogSurface contract", () => {
    const surfaces = [
      "src/components/ui/ImageLightbox.tsx",
      "src/components/taste/TasteCalibratorModal.tsx",
      "src/components/queues/ArchivedQueuePanel.tsx",
      "src/components/ui/JustRenderedView.tsx",
      "src/components/ui/MobileMenuSheet.tsx",
    ];
    for (const rel of surfaces) {
      const src = read(rel);
      assert.ok(src.includes("useDialogSurface"), `${rel} must use useDialogSurface`);
      assert.ok(src.includes("DialogSurface"), `${rel} must portal via DialogSurface`);
    }
    assert.ok(read("src/hooks/useDialogSurface.ts").includes('shell.inert = true'));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes('main.style.overflow = "hidden"'));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes("dialogStack"));
    assert.ok(read("src/components/ui/MobileMenuSheet.tsx").includes("history: true"));
  });
});

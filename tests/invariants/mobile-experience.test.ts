import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT } from "../helpers/paths";

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function readDirConcat(relDir: string): string {
  const full = path.join(REPO_ROOT, relDir);
  const collect = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...collect(child));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(child);
      }
    }
    return out;
  };
  return collect(full)
    .sort()
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
}

function exists(rel: string): boolean {
  return fs.existsSync(path.join(REPO_ROOT, rel));
}

describe("HD-040 & HD-047 mobile experience invariants", () => {
  it("defines layout-level safe-area primitives, a QA notch hook and 16px coarse-pointer fields", () => {
    const css = read("src/styles/globals.css");

    for (const token of ["--safe-top:", "--safe-right:", "--safe-bottom:", "--safe-left:"]) {
      assert.ok(css.includes(token), `missing safe-area token ${token}`);
    }
    assert.ok(css.includes('html[data-safe-sim="notch"]'));
    assert.match(css, /@media \(pointer: coarse\), \(max-width: 767px\)/);
    assert.match(
      css,
      /input:not\(\[type="range"\]\):not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)/
    );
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

  it("routes <768px to MobileWorkspace and removes superseded shared-tree mobile docks", () => {
    const page = read("src/app/page.tsx");
    const mobileShellTree = readDirConcat("src/components/mobile/shell");
    const mobileShell = read("src/components/mobile/shell/MobileShell.tsx");
    const bootFrame = read("src/components/today/WorkspaceBootFrame.tsx");

    assert.ok(page.includes("useMobileViewport"));
    assert.ok(page.includes("<MobileWorkspace"));
    assert.equal(page.includes("MobileOutfitActionDock"), false);
    assert.equal(page.includes("MobileMenuSheet"), false);
    assert.equal(exists("src/components/today/MobileOutfitActionDock.tsx"), false);
    assert.equal(exists("src/components/ui/MobileMenuSheet.tsx"), false);

    assert.ok(mobileShellTree.includes("MobileShell"));
    assert.ok(mobileShellTree.includes("MobileTodayStage"));
    assert.ok(mobileShellTree.includes("MobileSystemSheet"));
    assert.ok(mobileShellTree.includes("MobileOccasionSheet"));
    assert.ok(mobileShellTree.includes("MobileWeatherSheet"));
    assert.ok(mobileShellTree.includes("mobile-dock-offset--action"));

    assert.ok(mobileShell.includes('id="heimdall-app-shell"'));
    assert.ok(mobileShell.includes("mobile-gutter"));
    assert.ok(mobileShell.includes("pt-safe"));
    assert.ok(mobileShell.includes("pb-safe-nav"));
    assert.ok(mobileShell.includes("grid-cols-4"));
    assert.ok(mobileShell.includes('aria-label="Primary"'));
    assert.match(mobileShell, /aria-current=\{active \? "page" : undefined\}/);
    assert.ok(mobileShell.includes("data-mobile-occasion-trigger"));
    assert.ok(mobileShell.includes("data-mobile-weather-trigger"));
    assert.ok(mobileShell.includes("data-mobile-sys-trigger"));
    assert.ok(mobileShell.includes("data-mobile-sys-breadcrumb"));

    assert.ok(bootFrame.includes("useMobileViewport"));
    assert.ok(bootFrame.includes("MobileStageBootSkeleton"));
    assert.ok(bootFrame.includes("grid-cols-4"));
  });

  it("enforces the zero-scroll Contact-Sheet Stage, BRIEF dock, Closet STYLE trigger and in-place Dossier SWAP contract", () => {
    const stageTree = readDirConcat("src/components/mobile/today");
    const dossier = read("src/components/mobile/today/dossier/MobileOutfitDossierSheet.tsx");
    const dossierSpec = read("src/components/mobile/today/dossier/DossierSpecimenList.tsx");
    const closetTree = readDirConcat("src/components/mobile/closet");
    const garmentSheet = read("src/components/mobile/closet/MobileGarmentSheet.tsx");

    assert.ok(stageTree.includes('aria-roledescription="carousel"'));
    assert.ok(stageTree.includes("resolveMobileCarouselIndex"));
    assert.ok(stageTree.includes("resolveVirtualStageWindow"));
    assert.ok(stageTree.includes("shouldPrefetchMobileBoard"));
    assert.ok(stageTree.includes("data-mobile-dossier-trigger"));
    assert.ok(stageTree.includes("data-mobile-wear-trigger"));
    assert.ok(stageTree.includes("data-mobile-brief-trigger"));
    assert.ok(stageTree.includes("WEAR TODAY ->"));
    assert.ok(stageTree.includes('"BRIEF"'));

    assert.ok(closetTree.includes("data-mobile-closet-style"));
    assert.ok(closetTree.includes("<span>STYLE</span>"));
    assert.ok(garmentSheet.includes("STYLE -&gt;"));

    // In-place SWAP contract: ~68dvh max height, flat unblurred #090A0D/42 scrim,
    // live 40x48 header thumbnail + WEAR -> chip, and companion delta badges.
    assert.ok(dossier.includes("max-h-[68dvh]"));
    assert.ok(dossier.includes("bg-[#090A0D]/42"));
    assert.ok(dossierSpec.includes("SWAPPED"));
    assert.ok(dossierSpec.includes("AUTO-PAIRED"));
    assert.ok(stageTree.includes("MOBILE_DOSSIER_METRICS_UNIT"));
  });

  it("runs every full-screen and pull-up overlay through DialogSurface + useDialogSurface", () => {
    const surfaces = [
      "src/components/ui/ImageLightbox.tsx",
      "src/components/taste/TasteCalibratorModal.tsx",
      "src/components/queues/ArchivedQueuePanel.tsx",
      "src/components/ui/JustRenderedView.tsx",
      "src/components/mobile/shell/MobileSystemSheet.tsx",
      "src/components/mobile/shell/MobileArchivedLoadingSheet.tsx",
      "src/components/mobile/today/dossier/MobileOutfitDossierSheet.tsx",
      "src/components/mobile/today/sheets/MobileOccasionSheet.tsx",
      "src/components/mobile/today/sheets/MobileWeatherSheet.tsx",
      "src/components/mobile/today/sheets/MobileShortlistCompareSheet.tsx",
      "src/components/mobile/closet/MobileGarmentSheet.tsx",
      "src/components/mobile/closet/MobileClosetFilterSheet.tsx",
    ];
    for (const rel of surfaces) {
      const src = read(rel);
      assert.ok(src.includes("useDialogSurface"), `${rel} must use useDialogSurface`);
      assert.ok(src.includes("DialogSurface"), `${rel} must portal via DialogSurface`);
    }

    const mobileHistorySheets = [
      "src/components/mobile/shell/MobileSystemSheet.tsx",
      "src/components/mobile/today/dossier/MobileOutfitDossierSheet.tsx",
      "src/components/mobile/today/sheets/MobileOccasionSheet.tsx",
      "src/components/mobile/today/sheets/MobileWeatherSheet.tsx",
      "src/components/mobile/today/sheets/MobileShortlistCompareSheet.tsx",
      "src/components/mobile/closet/MobileGarmentSheet.tsx",
      "src/components/mobile/closet/MobileClosetFilterSheet.tsx",
    ];
    for (const rel of mobileHistorySheets) {
      assert.ok(read(rel).includes("history: true"), `${rel} must enable history: true`);
    }

    // MobileArchivedLoadingSheet is URL-routed (?archived=1), so it must omit history: true
    assert.equal(
      read("src/components/mobile/shell/MobileArchivedLoadingSheet.tsx").includes("history: true"),
      false
    );

    assert.ok(read("src/hooks/useDialogSurface.ts").includes("shell.inert = true"));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes('main.style.overflow = "hidden"'));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes("dialogStack"));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes("dismissForNavigation"));
    assert.ok(read("src/hooks/useDialogSurface.ts").includes("!skipHistoryBack && window.location.href === openedHref"));

    const sysSheet = read("src/components/mobile/shell/MobileSystemSheet.tsx");
    assert.equal(sysSheet.includes('<Link href="/admin" onClick={onClose}'), false);
    assert.ok(sysSheet.includes('href="/admin"'));
    assert.ok(sysSheet.includes("replace"));
    assert.ok(sysSheet.includes("dismissForNavigation()"));
  });

  it("wraps mobile Settings sections in mobile.config FoldRegion drawers while preserving desktop", () => {
    const controlPlane = read("src/components/settings/ControlPlaneView.tsx");
    assert.ok(controlPlane.includes("useMobileViewport"));
    assert.ok(controlPlane.includes("MOBILE_CONFIG_PROFILE_UNIT"));
    assert.ok(controlPlane.includes("MOBILE_CONFIG_FEATURES_UNIT"));
    assert.ok(controlPlane.includes("MOBILE_CONFIG_GATEWAY_UNIT"));
    assert.ok(controlPlane.includes("MOBILE_CONFIG_TASTE_UNIT"));
    assert.ok(controlPlane.includes("MOBILE_CONFIG_ARCHIVES_UNIT"));
    assert.ok(controlPlane.includes("FoldRegion"));
  });
});

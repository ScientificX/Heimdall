import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_ROUTE_STATE, type AtelierRouteState } from "@/shared/url-router";
import { REPO_ROOT } from "../helpers/paths";

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function readMany(rels: string[]): string {
  return rels.map(read).join("\n");
}

const MOBILE_OWNED_FILES = [
  "src/components/mobile/MobileWorkspace.tsx",
  "src/components/mobile/MobileShell.tsx",
  "src/components/mobile/MobileTodayStage.tsx",
  "src/components/mobile/MobileOutfitDossierSheet.tsx",
  "src/components/mobile/MobileOccasionSheet.tsx",
  "src/components/mobile/MobileWeatherSheet.tsx",
  "src/components/mobile/MobileShortlistCompareSheet.tsx",
  "src/components/mobile/MobileSystemSheet.tsx",
  "src/components/mobile/MobilePlanView.tsx",
  "src/components/mobile/MobileCareView.tsx",
  "src/components/mobile/MobileClosetView.tsx",
  "src/components/mobile/MobileClosetFilterSheet.tsx",
  "src/components/mobile/MobileGarmentSheet.tsx",
];

// Shared modules directly mounted inside MobileWorkspace (actions, modals, and sub-tabs)
const MOBILE_REACHABLE_FILES = [
  ...MOBILE_OWNED_FILES,
  "src/hooks/useTodayActions.ts",
  "src/components/today/OutfitRenderActions.tsx",
  "src/components/queues/ArchivedQueuePanel.tsx",
  "src/components/taste/TasteCalibratorModal.tsx",
  "src/components/ui/JustRenderedView.tsx",
  "src/components/closet/ClosetAnalyticsTab.tsx",
  "src/components/closet/ClosetSimulatorTab.tsx",
  "src/components/closet/ClosetUploaderTab.tsx",
  "src/components/closet/OnboardingEnrichmentView.tsx",
  "src/components/workspace/QueuesTabPanel.tsx",
  "src/components/queues/QueuesHubView.tsx",
  "src/components/queues/StarterTriptychPanel.tsx",
  "src/components/queues/CalibrationQueuePanel.tsx",
  "src/components/workspace/ConfigTabPanel.tsx",
  "src/components/settings/ControlPlaneView.tsx",
  "src/components/admin/LogViewerPanel.tsx",
];

const DESKTOP_WORKSPACE_FILES = [
  "src/app/page.tsx",
  "src/hooks/useTodayActions.ts",
  "src/components/today/OutfitCard.tsx",
  "src/components/today/LookDeckCycler.tsx",
  "src/components/today/OutfitRenderActions.tsx",
  "src/components/planner/WeekAndTripView.tsx",
  "src/components/laundry/LaundryHub.tsx",
  "src/components/workspace/ClosetTabPanel.tsx",
  "src/components/closet/ClosetAndSimulator.tsx",
  "src/components/closet/ClosetCatalogTab.tsx",
  "src/components/closet/ClosetAnalyticsTab.tsx",
  "src/components/closet/ClosetSimulatorTab.tsx",
  "src/components/closet/ClosetUploaderTab.tsx",
  "src/components/closet/OnboardingEnrichmentView.tsx",
  "src/components/workspace/QueuesTabPanel.tsx",
  "src/components/queues/QueuesHubView.tsx",
  "src/components/queues/ArchivedQueuePanel.tsx",
  "src/components/queues/StarterTriptychPanel.tsx",
  "src/components/queues/CalibrationQueuePanel.tsx",
  "src/components/taste/TasteCalibratorModal.tsx",
  "src/components/workspace/ConfigTabPanel.tsx",
  "src/components/settings/ControlPlaneView.tsx",
  "src/components/admin/LogViewerPanel.tsx",
];

function extractDispatchedActions(source: string): Set<string> {
  const actions = new Set<string>();
  const re = /\baction\s*:\s*"([a-z0-9_]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (m[1] !== "client_error") {
      actions.add(m[1]);
    }
  }
  return actions;
}

describe("HD-047 mobile-vs-web feature parity invariants", () => {
  it("exposes 100% of desktop API actions across the mobile workspace tree", () => {
    const desktopActions = extractDispatchedActions(readMany(DESKTOP_WORKSPACE_FILES));
    const mobileActions = extractDispatchedActions(readMany(MOBILE_REACHABLE_FILES));

    assert.ok(desktopActions.size >= 25, `expected >=25 desktop actions, found ${desktopActions.size}`);
    const missingOnMobile = [...desktopActions].filter((a) => !mobileActions.has(a));
    assert.deepEqual(
      missingOnMobile,
      [],
      `desktop actions missing from mobile tree: ${missingOnMobile.join(", ")}`
    );
  });

  it("consumes every canonical AtelierRouteState parameter on mobile", () => {
    const mobileTree = readMany([
      ...MOBILE_OWNED_FILES,
      "src/components/workspace/QueuesTabPanel.tsx",
      "src/components/workspace/ConfigTabPanel.tsx",
    ]);
    const routeKeys = Object.keys(DEFAULT_ROUTE_STATE) as Array<keyof AtelierRouteState>;

    for (const key of routeKeys) {
      assert.ok(
        new RegExp(`\\b${key}\\b`).test(mobileTree),
        `AtelierRouteState.${key} is not consumed anywhere in the mobile workspace tree`
      );
    }
  });

  it("preserves Today deep-link diagnostics, semantic-twin 1:1 upgrades, and multi-piece cutouts", () => {
    const stage = read("src/components/mobile/MobileTodayStage.tsx");
    const dossier = read("src/components/mobile/MobileOutfitDossierSheet.tsx");

    // HD-034 ?outfit=<hash> deep-link parity
    assert.ok(stage.includes("resolveDeckSelection"));
    for (const status of [
      "focused_loading",
      "focused_unavailable",
      "filtered_out",
      "focused_off_board",
    ]) {
      assert.ok(stage.includes(status), `MobileTodayStage must handle ${status}`);
    }
    assert.ok(stage.includes("RESTORE OUTFIT ->"));
    assert.ok(stage.includes("CLEAR PINS -&gt;"));
    assert.ok(stage.includes("SWITCH TO"));

    // Semantic-twin 1:1 render upgrade & OKLCH Delta-L telemetry
    assert.ok(stage.includes('lookbookMatchType === "exact"'));
    assert.ok(dossier.includes('lookbookMatchType === "semantic_twin"'));
    assert.ok(dossier.includes("RENDER 1:1 ->"));
    assert.ok(dossier.includes("oklchDeltaL"));

    // 5+ piece layered outfits never slice off footwear in cutout view
    assert.equal(stage.includes("slidePieces.slice(0, 4)"), false);
    assert.ok(stage.includes("grid-cols-3"));
  });

  it("preserves full Plan, Care, and Closet capabilities (STYLE, scoped re-tag, upload flags, hamper batch)", () => {
    const plan = read("src/components/mobile/MobilePlanView.tsx");
    const care = read("src/components/mobile/MobileCareView.tsx");
    const closet = read("src/components/mobile/MobileClosetView.tsx");
    const filterSheet = read("src/components/mobile/MobileClosetFilterSheet.tsx");
    const garmentSheet = read("src/components/mobile/MobileGarmentSheet.tsx");

    // Plan: 5-day + Trip Capsule + live Dossier actions (wear, feedback, archive, render, regen, delete, queue)
    assert.ok(plan.includes("pack_trip"));
    assert.ok(plan.includes("onWearOutfit={actions.handleWearOutfit}"));
    assert.ok(plan.includes("onFeedback={actions.handleFeedback}"));
    assert.ok(plan.includes("onRegenerateOutfit={actions.handleRegenerateOutfit}"));
    assert.ok(plan.includes("onDeleteLookbook={actions.handleDeleteLookbook}"));

    // Care: all 6 batch actions including multi-load START ALL HAMPER & airing_rest -> HAMPER
    for (const laundryAction of [
      "start_wash",
      "mark_dry_ready",
      "mark_ironed",
      "toss_in_hamper",
      "send_dry_clean",
      "wash_day_reset",
    ]) {
      assert.ok(
        care.includes(laundryAction) || read("src/shared/mobile-stage.ts").includes(laundryAction),
        `MobileCareView missing laundry action ${laundryAction}`
      );
    }
    assert.ok(care.includes("START ALL HAMPER LOADS"));
    assert.ok(care.includes('sec.state === "airing_rest"'));

    // Closet: 1-tap STYLE -> on cards & sheet, all 4 Vision AI re-tag scopes, upload cutout/autotag flags + OKLCH preview, and full 15 color families
    assert.ok(closet.includes("data-mobile-closet-style"));
    assert.ok(garmentSheet.includes("STYLE -&gt;"));
    for (const scope of ["fallback_queue", "filtered", "selected", "all"]) {
      assert.ok(
        filterSheet.includes(`"${scope}"`),
        `MobileClosetFilterSheet missing Vision re-tag scope ${scope}`
      );
    }
    assert.ok(closet.includes("enqueue_retag_scope"));
    assert.ok(closet.includes("run_retag_queue"));
    assert.ok(closet.includes("uploadRunCutout"));
    assert.ok(closet.includes("uploadAutoTag"));
    assert.ok(closet.includes("CLIENT OKLCH:"));
    assert.ok(closet.includes('value="pink"'));
    assert.ok(closet.includes('value="rust_terracotta"'));
    assert.ok(garmentSheet.includes("garment.swatches"));
  });
});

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

function collectFiles(relDir: string): string[] {
  const full = path.join(REPO_ROOT, relDir);
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(childRel));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(childRel);
    }
  }
  return out.sort();
}

function readDirConcat(relDir: string): string {
  return readMany(collectFiles(relDir));
}

const MOBILE_OWNED_FILES = collectFiles("src/components/mobile");

const SHARED_CLIENT_HOOKS = [
  "src/hooks/useWorkspaceOrchestrator.ts",
  "src/hooks/useTodayActions.ts",
  "src/hooks/useClosetController.ts",
  "src/hooks/useTripPlanner.ts",
];

// Shared modules directly mounted inside MobileWorkspace (actions, modals, and sub-tabs)
const MOBILE_REACHABLE_FILES = [
  ...MOBILE_OWNED_FILES,
  ...SHARED_CLIENT_HOOKS,
  "src/components/today/OutfitRenderActions.tsx",
  "src/components/queues/ArchivedQueuePanel.tsx",
  "src/components/taste/TasteCalibratorModal.tsx",
  "src/components/ui/JustRenderedView.tsx",
  "src/components/closet/ClosetAnalyticsTab.tsx",
  "src/components/closet/ClosetSimulatorTab.tsx",
  "src/components/closet/ClosetUploaderTab.tsx",
  "src/components/closet/OnboardingEnrichmentView.tsx",
  "src/components/workspace/tabs/QueuesTabPanel.tsx",
  "src/components/queues/QueuesHubView.tsx",
  "src/components/queues/StarterTriptychPanel.tsx",
  "src/components/queues/CalibrationQueuePanel.tsx",
  "src/components/workspace/tabs/ConfigTabPanel.tsx",
  ...collectFiles("src/components/settings"),
  "src/components/admin/LogViewerPanel.tsx",
];

const DESKTOP_WORKSPACE_FILES = [
  "src/app/page.tsx",
  "src/components/workspace/DesktopWorkspace.tsx",
  "src/components/workspace/DesktopCommandHeader.tsx",
  "src/components/today/DesktopTodayView.tsx",
  ...SHARED_CLIENT_HOOKS,
  "src/components/today/OutfitCard.tsx",
  "src/components/today/LookDeckCycler.tsx",
  "src/components/today/OutfitRenderActions.tsx",
  "src/components/planner/WeekAndTripView.tsx",
  "src/components/laundry/LaundryHub.tsx",
  "src/components/workspace/tabs/ClosetTabPanel.tsx",
  "src/components/closet/ClosetAndSimulator.tsx",
  "src/components/closet/ClosetCatalogTab.tsx",
  "src/components/closet/ClosetAnalyticsTab.tsx",
  "src/components/closet/ClosetSimulatorTab.tsx",
  "src/components/closet/ClosetUploaderTab.tsx",
  "src/components/closet/OnboardingEnrichmentView.tsx",
  "src/components/workspace/tabs/QueuesTabPanel.tsx",
  "src/components/queues/QueuesHubView.tsx",
  "src/components/queues/ArchivedQueuePanel.tsx",
  "src/components/queues/StarterTriptychPanel.tsx",
  "src/components/queues/CalibrationQueuePanel.tsx",
  "src/components/taste/TasteCalibratorModal.tsx",
  "src/components/workspace/tabs/ConfigTabPanel.tsx",
  ...collectFiles("src/components/settings"),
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
      "src/components/workspace/tabs/QueuesTabPanel.tsx",
      "src/components/workspace/tabs/ConfigTabPanel.tsx",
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
    const todayTree = readDirConcat("src/components/mobile/today");

    // HD-034 ?outfit=<hash> deep-link parity
    assert.ok(todayTree.includes("resolveDeckSelection"));
    for (const status of [
      "focused_loading",
      "focused_unavailable",
      "filtered_out",
      "focused_off_board",
    ]) {
      assert.ok(todayTree.includes(status), `mobile/today must handle ${status}`);
    }
    assert.ok(todayTree.includes("RESTORE OUTFIT ->"));
    assert.ok(todayTree.includes("CLEAR PINS -&gt;"));
    assert.ok(todayTree.includes("SWITCH TO"));

    // Semantic-twin 1:1 render upgrade & OKLCH Delta-L telemetry
    assert.ok(todayTree.includes('lookbookMatchType === "exact"'));
    assert.ok(todayTree.includes('lookbookMatchType === "semantic_twin"'));
    assert.ok(todayTree.includes("RENDER 1:1 ->"));
    assert.ok(todayTree.includes("oklchDeltaL"));

    // 5+ piece layered outfits never slice off footwear in cutout view
    assert.equal(todayTree.includes("slidePieces.slice(0, 4)"), false);
    assert.ok(todayTree.includes("grid-cols-3"));
  });

  it("preserves full Plan, Care, and Closet capabilities (STYLE, scoped re-tag, upload flags, hamper batch)", () => {
    const planTree = readDirConcat("src/components/mobile/plan");
    const careTree = readDirConcat("src/components/mobile/care");
    const closetTree = readDirConcat("src/components/mobile/closet");
    const closetCatalog = read("src/shared/closet-catalog.ts");
    const closetHook = read("src/hooks/useClosetController.ts");
    const tripHook = read("src/hooks/useTripPlanner.ts");
    const careLedger = read("src/shared/care-ledger.ts");

    // Plan: 5-day + Trip Capsule + live Dossier actions
    assert.ok(planTree.includes("useTripPlanner") && tripHook.includes("pack_trip"));
    assert.ok(planTree.includes("onWearOutfit={actions.handleWearOutfit}"));
    assert.ok(planTree.includes("onFeedback={actions.handleFeedback}"));
    assert.ok(planTree.includes("onRegenerateOutfit={actions.handleRegenerateOutfit}"));
    assert.ok(planTree.includes("onDeleteLookbook={actions.handleDeleteLookbook}"));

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
        careTree.includes(laundryAction) || careLedger.includes(laundryAction),
        `mobile/care missing laundry action ${laundryAction}`
      );
    }
    assert.ok(careTree.includes("START ALL HAMPER LOADS"));
    assert.ok(careTree.includes('sec.state === "airing_rest"'));

    // Closet: 1-tap STYLE -> on cards & sheet, all 4 Vision AI re-tag scopes, upload cutout/autotag flags + OKLCH preview, and full 15 color families
    assert.ok(closetTree.includes("data-mobile-closet-style"));
    assert.ok(closetTree.includes("STYLE -&gt;"));
    for (const scope of ["fallback_queue", "filtered", "selected", "all"]) {
      assert.ok(
        closetTree.includes(`"${scope}"`),
        `mobile/closet missing Vision re-tag scope ${scope}`
      );
    }
    assert.ok(closetHook.includes("enqueue_retag_scope"));
    assert.ok(closetHook.includes("run_retag_queue"));
    assert.ok(closetTree.includes("uploadRunCutout"));
    assert.ok(closetTree.includes("uploadAutoTag"));
    assert.ok(closetTree.includes("CLIENT OKLCH:"));
    assert.ok(closetCatalog.includes('value: "pink"'));
    assert.ok(closetCatalog.includes('value: "rust_terracotta"'));
    assert.ok(closetTree.includes("garment.swatches"));
  });
});

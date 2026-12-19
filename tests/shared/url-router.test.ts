import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_ROUTE_STATE,
  formatRouteDocumentTitle,
  normalizeOutfitHashParam,
  normalizeRenderJobIdParam,
  parseRouteFromSearch,
  serializeRouteToSearch,
} from "@/shared/url-router";

describe("url-router", () => {
  it("parses search strings with validation, deduplication, and base inheritance", () => {
    const empty = parseRouteFromSearch("");
    assert.deepEqual(empty.route, DEFAULT_ROUTE_STATE);
    assert.equal(empty.hasExplicitView, false);
    assert.equal(empty.hasExplicitPhotos, false);

    const parsed = parseRouteFromSearch(
      "?tab=today&mode=evening_drinks&view=deck&pin=g1,%20g2%20,g1,&vibe=sharp&photos=1&look=3&compare=true&archived=1"
    );
    assert.equal(parsed.route.tab, "today");
    assert.equal(parsed.route.mode, "evening_drinks");
    assert.equal(parsed.route.view, "deck");
    assert.deepEqual(parsed.route.locked, ["g1", "g2"]);
    assert.equal(parsed.route.vibe, "sharp");
    assert.equal(parsed.route.photosOnly, true);
    assert.equal(parsed.route.outfit, null);
    assert.equal(parsed.route.look, 3);
    assert.equal(parsed.route.compare, true);
    assert.equal(parsed.route.archivedOpen, true);
    assert.equal(parsed.hasExplicitView, true);
    assert.equal(parsed.hasExplicitPhotos, true);

    // ?outfit=<hash> without view opens deck and sets hasExplicitView
    const withOutfitOnly = parseRouteFromSearch("?outfit=a1b2c3d4e5f6a7");
    assert.equal(withOutfitOnly.route.outfit, "a1b2c3d4e5f6a7");
    assert.equal(withOutfitOnly.route.view, "deck");
    assert.equal(withOutfitOnly.route.look, 1);
    assert.equal(withOutfitOnly.hasExplicitView, true);

    // All-digit 14-char SHA-1 hex prefix parses strictly as outfit (never numeric look)
    const allDigitHash = parseRouteFromSearch("?outfit=12345678901234");
    assert.equal(allDigitHash.route.outfit, "12345678901234");
    assert.equal(allDigitHash.route.look, 1);
    assert.equal(allDigitHash.route.view, "deck");

    // Explicit view=top5 is preserved even if outfit param is present
    const explicitTop5WithOutfit = parseRouteFromSearch("?view=top5&outfit=a1b2c3d4e5f6a7");
    assert.equal(explicitTop5WithOutfit.route.view, "top5");
    assert.equal(explicitTop5WithOutfit.route.outfit, "a1b2c3d4e5f6a7");

    // Invalid outfit hashes fall back cleanly
    for (const badOutfit of ["abc", "bad/path", "x!@#$%^"]) {
      const res = parseRouteFromSearch(`?outfit=${encodeURIComponent(badOutfit)}`);
      assert.equal(res.route.outfit, null);
      assert.equal(res.route.view, "top5");
      assert.equal(res.hasExplicitView, false);
      assert.equal(normalizeOutfitHashParam(badOutfit), null);
    }

    // Invalid numbers & enums fall back cleanly
    const bad = parseRouteFromSearch("tab=bogus&mode=bad&view=grid&look=0&photos=maybe");
    assert.equal(bad.route.tab, "today");
    assert.equal(bad.route.mode, "office_smart");
    assert.equal(bad.route.view, "top5");
    assert.equal(bad.route.look, 1);
    assert.equal(bad.hasExplicitView, false);
    assert.equal(bad.hasExplicitPhotos, false);

    // Non-today tabs preserve today's state (including outfit) from base
    const inherited = parseRouteFromSearch("tab=closet&panel=cpw&cat=shirt&status=owned&q=linen", {
      mode: "sharp_tailoring",
      view: "deck",
      locked: ["g9", "g9"],
      outfit: "f0e1d2c3b4a596",
      look: 2,
    });
    assert.equal(inherited.route.tab, "closet");
    assert.equal(inherited.route.mode, "sharp_tailoring");
    assert.equal(inherited.route.view, "deck");
    assert.deepEqual(inherited.route.locked, ["g9"]);
    assert.equal(inherited.route.outfit, "f0e1d2c3b4a596");
    assert.equal(inherited.route.closetAnalytics, "cpw");
    assert.equal(inherited.route.closetQuery, "linen");
  });

  it("parses the cross-portal rendered job id and ignores invalid values", () => {
    const jobId = "job_mxrgowpm_c1f1a3";
    assert.equal(normalizeRenderJobIdParam(jobId), jobId);
    assert.equal(normalizeRenderJobIdParam(`  ${jobId}  `), jobId);
    assert.equal(normalizeRenderJobIdParam("bad/id"), null);
    assert.equal(normalizeRenderJobIdParam("abc"), null);
    assert.equal(normalizeRenderJobIdParam("a".repeat(81)), null);

    const onQueues = parseRouteFromSearch(`?tab=queues&queue=bake&rendered=${jobId}`);
    assert.equal(onQueues.route.tab, "queues");
    assert.equal(onQueues.route.queueView, "bake");
    assert.equal(onQueues.route.renderedJob, jobId);

    const onToday = parseRouteFromSearch(`?outfit=a1b2c3d4e5f6a7&rendered=${jobId}`);
    assert.equal(onToday.route.tab, "today");
    assert.equal(onToday.route.view, "deck");
    assert.equal(onToday.route.outfit, "a1b2c3d4e5f6a7");
    assert.equal(onToday.route.renderedJob, jobId);

    const invalid = parseRouteFromSearch("?tab=queues&rendered=bad%2Fid&queue=bake");
    assert.equal(invalid.route.renderedJob, null);
    assert.equal(invalid.route.tab, "queues");
    assert.equal(invalid.route.queueView, "bake");

    const inherited = parseRouteFromSearch("tab=closet&panel=cpw", {
      renderedJob: jobId,
    });
    assert.equal(inherited.route.renderedJob, jobId);
  });

  it("serializes canonical queries and formats route document titles", () => {
    assert.equal(serializeRouteToSearch(DEFAULT_ROUTE_STATE), "");

    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        mode: "casual_weekend",
        view: "top5",
        vibe: "ignored_in_top5",
        photosOnly: true,
        outfit: "ignored_in_top5",
        look: 4,
        compare: true,
        locked: ["g1"],
      }),
      "?mode=casual_weekend&pin=g1"
    );

    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        view: "deck",
        vibe: "tailored",
        photosOnly: true,
        look: 2,
        compare: true,
      }),
      "?view=deck&vibe=tailored&photos=1&look=2&compare=1"
    );

    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        view: "deck",
        outfit: "a1b2c3d4e5f6a7",
        look: 4,
      }),
      "?view=deck&outfit=a1b2c3d4e5f6a7"
    );

    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        tab: "closet",
        closetAnalytics: "workhorses",
        closetCat: "trousers",
        closetStatus: "wishlist",
        closetQuery: "navy",
      }),
      "?tab=closet&panel=workhorses&cat=trousers&status=wishlist&q=navy"
    );

    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        tab: "queues",
        queueView: "bake",
      }),
      "?tab=queues&queue=bake"
    );

    const renderedJob = "job_mxrgowpm_c1f1a3";
    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        renderedJob,
      }),
      `?rendered=${renderedJob}`
    );
    assert.equal(
      serializeRouteToSearch({
        ...DEFAULT_ROUTE_STATE,
        tab: "queues",
        queueView: "bake",
        renderedJob,
      }),
      `?tab=queues&queue=bake&rendered=${renderedJob}`
    );

    assert.equal(formatRouteDocumentTitle(DEFAULT_ROUTE_STATE), "Heimdall · Today");
    assert.equal(formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, tab: "week" }), "Heimdall · 5-Day & Trip");
    assert.equal(formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, tab: "laundry" }), "Heimdall · Laundry Hub");
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, tab: "closet", closetQuery: "  merino " }),
      'Heimdall · Closet ("merino")'
    );
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, tab: "queues", queueView: "calibration" }),
      "Heimdall · Calibration Lanes"
    );
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, tab: "config" }),
      "Heimdall · config.json"
    );
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, archivedOpen: true }),
      "Heimdall · Archived Queue"
    );
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, view: "deck", mode: "evening_drinks", look: 2 }),
      "Heimdall · Evening & Drinks (Look 2)"
    );
    assert.equal(
      formatRouteDocumentTitle({
        ...DEFAULT_ROUTE_STATE,
        view: "deck",
        mode: "office_smart",
        outfit: "12345678901234",
        look: 2,
      }),
      "Heimdall · Office Smart-Casual (#123456)"
    );
    assert.equal(
      formatRouteDocumentTitle({ ...DEFAULT_ROUTE_STATE, locked: ["g1"], mode: "zero_iron_rush" }),
      "Heimdall · Zero-Iron Rush (Pinned)"
    );
    assert.equal(
      formatRouteDocumentTitle({
        ...DEFAULT_ROUTE_STATE,
        tab: "queues",
        queueView: "bake",
        renderedJob,
      }),
      "Heimdall · Just Rendered"
    );
  });
});

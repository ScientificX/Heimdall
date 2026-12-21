import test from "node:test";
import assert from "node:assert/strict";
import {
  CLOSET_CATEGORY_FILTERS,
  CLOSET_STATUS_FILTERS,
  UPLOAD_CATEGORY_OPTIONS,
  UPLOAD_COLOR_OPTIONS,
  countFallbackTaggedGarments,
  filterClosetGarments,
  resolvePinToTodayMode,
} from "@/shared/closet-catalog";
import { makeGarment } from "@/../tests/helpers/fixtures";

test("upload color options retain all 15 non-multi color families including pink and rust_terracotta", () => {
  const values = UPLOAD_COLOR_OPTIONS.map((o) => o.value);
  assert.equal(values.length, 16); // auto + 15 colors
  assert.ok(values.includes("pink"));
  assert.ok(values.includes("rust_terracotta"));
  assert.ok(CLOSET_CATEGORY_FILTERS.length >= 9);
  assert.equal(CLOSET_STATUS_FILTERS.length, 4);
  assert.ok(UPLOAD_CATEGORY_OPTIONS.length >= 10);
});

test("filterClosetGarments filters by category, status, and search fields", () => {
  const items = [
    makeGarment({
      id: "b1",
      name: "Navy Blazer",
      brand: "Suitsupply",
      category: "blazer_suit",
      status: "owned",
    }),
    makeGarment({
      id: "t1",
      name: "Grey Flannels",
      category: "trousers",
      status: "incoming",
      primaryColor: "charcoal",
    }),
  ];
  assert.deepEqual(
    filterClosetGarments(items, { query: "suitsupply", catFilter: "all", statusFilter: "all" }).map(
      (g) => g.id
    ),
    ["b1"]
  );
  assert.deepEqual(
    filterClosetGarments(items, { query: "", catFilter: "trousers", statusFilter: "incoming" }).map(
      (g) => g.id
    ),
    ["t1"]
  );
  assert.equal(
    filterClosetGarments(items, { query: "charcoal", catFilter: "blazer_suit", statusFilter: "all" })
      .length,
    0
  );
});

test("countFallbackTaggedGarments excludes wishlist and matches enrichment fallback notes", () => {
  const items = [
    makeGarment({ id: "a", notes: "Cataloged via Heimdall enrichment pipeline" }),
    makeGarment({ id: "b", notes: "Fallback metadata (VLM unavailable)" }),
    makeGarment({ id: "c", status: "wishlist", notes: "Fallback metadata (skip)" }),
    makeGarment({ id: "d", notes: "Verified manually" }),
  ];
  assert.equal(countFallbackTaggedGarments(items), 2);
});

test("resolvePinToTodayMode switches non-office pieces to casual_weekend and waistcoats out of casual_weekend", () => {
  assert.equal(
    resolvePinToTodayMode(makeGarment({ id: "p1", officeFriendly: false }), "office_smart"),
    "casual_weekend"
  );
  assert.equal(
    resolvePinToTodayMode(makeGarment({ id: "p2", subcategory: "joggers_shorts" }), "sharp_tailoring"),
    "casual_weekend"
  );
  assert.equal(
    resolvePinToTodayMode(makeGarment({ id: "p3", subcategory: "waistcoat" }), "casual_weekend"),
    "sharp_tailoring"
  );
  assert.equal(
    resolvePinToTodayMode(makeGarment({ id: "p4", officeFriendly: true }), "evening_drinks"),
    "evening_drinks"
  );
  assert.equal(resolvePinToTodayMode(undefined, "zero_iron_rush"), "zero_iron_rush");
});

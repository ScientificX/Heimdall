import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isRenderedOutfit,
  orderRenderedFirst,
  type RenderOrderableOutfit,
} from "@/shared/outfit-order";

function outfit(id: string, lookbookImage: string | null): RenderOrderableOutfit & { id: string } {
  return { id, lookbookImage };
}

describe("outfit-order", () => {
  it("recognizes only non-empty lookbook images as rendered", () => {
    assert.equal(isRenderedOutfit({ lookbookImage: "/api/media/lookbooks/a.webp" }), true);
    assert.equal(isRenderedOutfit({ lookbookImage: null }), false);
    assert.equal(isRenderedOutfit({ lookbookImage: "" }), false);
  });

  it("keeps the existing order inside the rendered and unrendered buckets", () => {
    const input = [
      outfit("u1", null),
      outfit("r1", "/api/media/lookbooks/r1.webp"),
      outfit("u2", null),
      outfit("r2", "/api/media/lookbooks/r2.webp"),
    ];
    const snapshot = input.map((item) => item.id);

    const ordered = orderRenderedFirst(input);

    assert.deepEqual(
      ordered.map((item) => item.id),
      ["r1", "r2", "u1", "u2"]
    );
    assert.equal(ordered[0], input[1]);
    assert.equal(ordered[1], input[3]);
    assert.equal(ordered[2], input[0]);
    assert.equal(ordered[3], input[2]);
    assert.notEqual(ordered, input);
    assert.deepEqual(
      input.map((item) => item.id),
      snapshot,
      "the input array must not be mutated"
    );
  });

  it("is idempotent and preserves membership, duplicates and empty input", () => {
    const input = [
      outfit("u1", null),
      outfit("r1", "/a.webp"),
      outfit("u2", null),
      outfit("r1-copy", "/a.webp"),
    ];
    const ordered = orderRenderedFirst(input);

    assert.deepEqual(orderRenderedFirst(ordered), ordered);
    assert.equal(ordered.length, input.length);
    assert.deepEqual(
      ordered.map((item) => item.id).sort(),
      input.map((item) => item.id).sort()
    );
    assert.deepEqual(orderRenderedFirst([]), []);
    assert.deepEqual(
      orderRenderedFirst([outfit("r", "/a.webp"), outfit("u", null)]).map((item) => item.id),
      ["r", "u"]
    );
    assert.deepEqual(
      orderRenderedFirst([outfit("u", null)]).map((item) => item.id),
      ["u"]
    );
  });

  it("keeps rendered-first order through ordinary filtered deck views", () => {
    const ordered = orderRenderedFirst([
      outfit("u1", null),
      outfit("r1", "/a.webp"),
      outfit("u2", null),
      outfit("r2", "/b.webp"),
    ]);

    assert.deepEqual(
      ordered.filter((item) => item.id !== "r1").map((item) => item.id),
      ["r2", "u1", "u2"]
    );
    assert.deepEqual(
      ordered.filter((item) => Boolean(item.lookbookImage)).map((item) => item.id),
      ["r1", "r2"]
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRenderBatchBlocks,
  formatRenderGroupCount,
  formatRenderGroupLabel,
} from "@/shared/render-groups";
import type { RenderBatchGroup, RenderBatchItem } from "@/types";

function item(hash: string, groupId?: string): RenderBatchItem {
  return {
    signatureHash: hash,
    lookbookId: null,
    title: `Look ${hash}`,
    filePath: null,
    createdAt: null,
    renderMeta: null,
    unavailable: false,
    ...(groupId ? { groupId } : {}),
  };
}

function group(id: string, ordinal: number, expectedCount = 3): RenderBatchGroup {
  return { id, kind: "triptych", ordinal, expectedCount };
}

describe("render-group read model", () => {
  it("keeps a single-triplet triptych.run flat because its view header already names the triptych", () => {
    const blocks = buildRenderBatchBlocks({
      jobType: "triptych.run",
      items: [item("a1", "triptych:0"), item("a2", "triptych:0"), item("a3", "triptych:0")],
      groups: [group("triptych:0", 1)],
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].kind, "singles");
    assert.deepEqual(blocks[0].items.map(({ ordinal }) => ordinal), [1, 2, 3]);
  });

  it("shows a foldable group for a sole group in a bake queue flush, where the header does not name it", () => {
    const blocks = buildRenderBatchBlocks({
      jobType: "bake_queue.flush",
      items: [item("a1", "triptych:0"), item("a2", "triptych:0"), item("a3", "triptych:0")],
      groups: [group("triptych:0", 1)],
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].kind, "group");
    if (blocks[0].kind === "group") {
      assert.equal(blocks[0].group.id, "triptych:0");
      assert.deepEqual(blocks[0].items.map(({ ordinal }) => ordinal), [1, 2, 3]);
    }
  });

  it("keeps multiple triptych groups and singles in outcome order with their original ordinals", () => {
    const blocks = buildRenderBatchBlocks({
      jobType: "bake_queue.flush",
      items: [
        item("a1", "triptych:0"),
        item("a2", "triptych:0"),
        item("a3", "triptych:0"),
        item("s1"),
        item("s2"),
        item("b1", "triptych:1"),
        item("b2", "triptych:1"),
        item("b3", "triptych:1"),
        item("s3"),
      ],
      groups: [group("triptych:0", 1), group("triptych:1", 2)],
    });
    assert.deepEqual(
      blocks.map((block) => ({
        kind: block.kind,
        ordinals: block.items.map(({ ordinal }) => ordinal),
        groupId: block.kind === "group" ? block.group.id : null,
      })),
      [
        { kind: "group", ordinals: [1, 2, 3], groupId: "triptych:0" },
        { kind: "singles", ordinals: [4, 5], groupId: null },
        { kind: "group", ordinals: [6, 7, 8], groupId: "triptych:1" },
        { kind: "singles", ordinals: [9], groupId: null },
      ]
    );
  });

  it("treats unknown group ids as plain singles and never invents a group from adjacency", () => {
    const blocks = buildRenderBatchBlocks({
      jobType: "bake_queue.flush",
      items: [item("a1", "missing:0"), item("a2", "missing:0"), item("a3")],
      groups: [group("triptych:0", 1)],
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].kind, "singles");
    assert.equal(blocks[0].items.length, 3);

    const noGroups = buildRenderBatchBlocks({
      jobType: "bake_queue.flush",
      items: [item("a1"), item("a2"), item("a3")],
    });
    assert.equal(noGroups.length, 1);
    assert.equal(noGroups[0].kind, "singles");
  });

  it("does not duplicate a group header when unexpected non-contiguous items share its id, and keeps every item", () => {
    const blocks = buildRenderBatchBlocks({
      jobType: "bake_queue.flush",
      items: [item("a1", "triptych:0"), item("s1"), item("a2", "triptych:0")],
      groups: [group("triptych:0", 1)],
    });
    assert.deepEqual(
      blocks.map((block) => ({
        kind: block.kind,
        ordinals: block.items.map(({ ordinal }) => ordinal),
      })),
      [
        { kind: "group", ordinals: [1] },
        { kind: "singles", ordinals: [2, 3] },
      ]
    );
  });

  it("handles partial groups and formats group labels/counts", () => {
    const partial = group("triptych:1", 2, 3);
    assert.equal(formatRenderGroupCount(partial, 2), "2 OF 3 LOOKBOOKS");
    assert.equal(formatRenderGroupCount(partial, 3), "3 LOOKBOOKS");
    assert.equal(formatRenderGroupCount(group("x", 1, 1), 1), "1 LOOKBOOK");
    assert.equal(formatRenderGroupLabel(partial), "TRIPTYCH 02");

    assert.deepEqual(buildRenderBatchBlocks({ jobType: "lookbook.render", items: [] }), []);
  });
});

import type { RenderBatch, RenderBatchGroup, RenderBatchItem } from "../types";

/**
 * @module shared/render-groups
 * OWNS: Provenance-preserving view model grouping triptych panels inside `JustRenderedView`.
 * COLLABORATORS: `../types`, consumed by `JustRenderedView` and `/api/jobs/[id]/rendered`
 * INVARIANTS & TRAPS: Never infers groups from adjacency; honors explicit `groupId` / `groups[]` only (HD-042).
 * DEBUG TRIAGE: Triplet renders flat or duplicated -> `group` block builder in this module.
 */

export interface RenderBatchViewItem {
  item: RenderBatchItem;
  /** 1-based ordinal in the job's complete outcome order, not the block order. */
  ordinal: number;
}

export type RenderBatchBlock =
  | { kind: "group"; group: RenderBatchGroup; items: RenderBatchViewItem[] }
  | { kind: "singles"; items: RenderBatchViewItem[] };

/**
 * Turn the flat render batch into presentation blocks without changing outcome
 * order. This is deliberately a pure read-model helper: the view does not read
 * job payloads and never invents groups from counts or adjacency.
 *
 * A single-triplet triptych.run is intentionally presented as one flat singles
 * block: the view header already says "3-UP TRIPTYCH", so a second group frame
 * would add chrome without adding information.
 */
export function buildRenderBatchBlocks(
  batch: Pick<RenderBatch, "jobType" | "items" | "groups">
): RenderBatchBlock[] {
  const views: RenderBatchViewItem[] = batch.items.map((item, index) => ({
    item,
    ordinal: index + 1,
  }));
  if (views.length === 0) return [];

  const groups = (batch.groups ?? []).filter((group) => group.kind === "triptych");
  const byId = new Map(groups.map((group) => [group.id, group]));
  const hasKnownGroupedItems = views.some(
    ({ item }) => Boolean(item.groupId && byId.has(item.groupId))
  );
  if (!hasKnownGroupedItems) return [{ kind: "singles", items: views }];

  const soleGroup =
    groups.length === 1 && views.every(({ item }) => item.groupId === groups[0].id);
  if (batch.jobType === "triptych.run" && soleGroup) {
    return [{ kind: "singles", items: views }];
  }

  const blocks: RenderBatchBlock[] = [];
  const emittedGroups = new Set<string>();
  let pendingSingles: RenderBatchViewItem[] = [];

  function flushSingles(): void {
    if (pendingSingles.length > 0) {
      blocks.push({ kind: "singles", items: pendingSingles });
      pendingSingles = [];
    }
  }

  for (let index = 0; index < views.length; index += 1) {
    const view = views[index];
    const group = view.item.groupId ? byId.get(view.item.groupId) : undefined;

    if (!group || emittedGroups.has(group.id)) {
      pendingSingles.push(view);
      continue;
    }

    flushSingles();
    const members: RenderBatchViewItem[] = [view];
    let cursor = index + 1;
    while (
      cursor < views.length &&
      views[cursor].item.groupId === group.id
    ) {
      members.push(views[cursor]);
      cursor += 1;
    }
    blocks.push({ kind: "group", group, items: members });
    emittedGroups.add(group.id);
    index = cursor - 1;
  }

  flushSingles();
  return blocks;
}

export function formatRenderGroupLabel(group: RenderBatchGroup): string {
  return `TRIPTYCH ${String(Math.max(1, Math.floor(group.ordinal))).padStart(2, "0")}`;
}

export function formatRenderGroupCount(group: RenderBatchGroup, itemCount: number): string {
  const count = Math.max(0, Math.floor(itemCount));
  const expected = Math.max(1, Math.floor(group.expectedCount));
  if (count > 0 && count < expected) {
    return `${count} OF ${expected} LOOKBOOK${expected === 1 ? "" : "S"}`;
  }
  return `${count} LOOKBOOK${count === 1 ? "" : "S"}`;
}

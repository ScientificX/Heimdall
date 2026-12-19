import type {
  JobRecord,
  RenderBatch,
  RenderBatchGroup,
  RenderBatchItem,
  RenderGroupRef,
} from "../../types";
import { isRenderJobType } from "../../shared/render-completion";
import { isValidSignatureHash } from "../antigravity/security";
import type { LookbookEntry } from "../db/types";

export interface RenderRef {
  signatureHash: string;
  title?: string;
  groupId?: string;
}

export interface RenderRefExtraction {
  refs: RenderRef[];
  requestedCount: number;
  groups?: RenderBatchGroup[];
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function countOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

const RENDER_GROUP_ID_RE = /^[a-zA-Z0-9:_-]{1,80}$/;

function renderGroupRefOf(value: unknown): RenderGroupRef | null {
  const group = recordOf(value);
  if (!group || group.kind !== "triptych") return null;
  if (typeof group.id !== "string" || !RENDER_GROUP_ID_RE.test(group.id)) return null;
  const expectedCount = countOf(group.expectedCount);
  if (expectedCount === null || expectedCount < 1 || expectedCount > 99) return null;
  return { id: group.id, kind: "triptych", expectedCount };
}

function pushRef(
  refs: RenderRef[],
  seen: Set<string>,
  signatureHash: unknown,
  title?: unknown
): boolean {
  if (typeof signatureHash !== "string") return false;
  const hash = signatureHash.trim();
  if (!hash || !isValidSignatureHash(hash) || seen.has(hash)) return false;
  seen.add(hash);
  const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : undefined;
  refs.push(cleanTitle ? { signatureHash: hash, title: cleanTitle } : { signatureHash: hash });
  return true;
}

/**
 * Rebuild the ordered rendered-item references from a durable job record.
 * `PublicJobSummary` strips payload/checkpoint, so this runs server-side only.
 */
export function extractRenderRefs(job: JobRecord): RenderRefExtraction {
  const refs: RenderRef[] = [];
  const seen = new Set<string>();
  const groupsById = new Map<string, RenderBatchGroup>();
  let nextGroupOrdinal = 0;

  if (!isRenderJobType(job.type)) {
    return { refs, requestedCount: 0 };
  }

  function addRef(
    signatureHash: unknown,
    title: unknown,
    group: RenderGroupRef | null = null
  ): void {
    const before = refs.length;
    if (!pushRef(refs, seen, signatureHash, title)) return;
    if (!group) return;
    let stored = groupsById.get(group.id);
    if (!stored) {
      stored = { ...group, ordinal: ++nextGroupOrdinal };
      groupsById.set(group.id, stored);
    }
    refs[before].groupId = stored.id;
  }

  function finish(requestedCount: number): RenderRefExtraction {
    return {
      refs,
      requestedCount,
      ...(groupsById.size > 0 ? { groups: [...groupsById.values()] } : {}),
    };
  }

  if (job.type === "lookbook.render") {
    if (job.status === "completed") {
      const payload = recordOf(job.payload) ?? {};
      addRef(payload.signatureHash, undefined);
    }
    return finish(1);
  }

  if (job.type === "bake_queue.flush") {
    const result = recordOf(job.result);
    const checkpoint = recordOf(job.checkpoint) ?? {};
    for (const source of [result?.rendered, checkpoint.rendered]) {
      for (const entry of arrayOf(source)) {
        const item = recordOf(entry);
        if (item) addRef(item.signatureHash, item.title, renderGroupRefOf(item.group));
      }
    }
    const requestedCount = Math.max(
      refs.length,
      countOf(result?.requestedCount) ?? 0,
      countOf(checkpoint.requestedTotal) ?? 0,
      countOf(job.progressTotal) ?? 0
    );
    return finish(requestedCount);
  }

  if (job.type === "triptych.run") {
    const payload = recordOf(job.payload) ?? {};
    const checkpoint = recordOf(job.checkpoint) ?? {};
    const triplets = arrayOf(checkpoint.triplets)
      .map((value) => recordOf(value))
      .filter((value): value is Record<string, unknown> => Boolean(value));
    for (const [arrayIndex, triplet] of triplets.entries()) {
      if (triplet.status !== "done") continue;
      const tripletIndex = countOf(triplet.tripletIndex) ?? arrayIndex;
      const panels = arrayOf(triplet.panels);
      const group: RenderGroupRef = {
        id: `triptych:${tripletIndex}`,
        kind: "triptych",
        expectedCount: Math.max(1, panels.length),
      };
      for (const panelValue of panels) {
        const panel = recordOf(panelValue);
        if (panel) addRef(panel.signatureHash, panel.title, group);
      }
    }
    const totalTriplets = Math.max(
      countOf(payload.totalTriplets) ?? 0,
      triplets.length,
      countOf(job.progressTotal) ?? 0
    );
    return finish(Math.max(refs.length, totalTriplets * 3));
  }

  // antigravity.bake
  const result = recordOf(job.result);
  const checkpoint = recordOf(job.checkpoint) ?? {};
  const bakeJob = recordOf(result?.job) ?? recordOf(checkpoint.bakeJob) ?? {};
  const titles = new Map<string, string>();
  for (const entry of arrayOf(bakeJob.items)) {
    const item = recordOf(entry);
    if (
      item &&
      typeof item.signatureHash === "string" &&
      typeof item.title === "string" &&
      item.title.trim()
    ) {
      titles.set(item.signatureHash, item.title);
    }
  }
  for (const signatureHash of arrayOf(bakeJob.completedHashes)) {
    addRef(
      signatureHash,
      typeof signatureHash === "string" ? titles.get(signatureHash) : undefined
    );
  }
  return finish(
    Math.max(
      refs.length,
      arrayOf(bakeJob.signatureHashes).length,
      countOf(job.progressTotal) ?? 0
    )
  );
}

export function buildRenderedBatch(
  job: JobRecord,
  lookbooks: LookbookEntry[]
): RenderBatch | null {
  if (!isRenderJobType(job.type)) return null;
  const { refs, requestedCount, groups } = extractRenderRefs(job);

  const bySignature = new Map<string, LookbookEntry>();
  for (const lookbook of lookbooks) {
    if (lookbook.signatureHash && !bySignature.has(lookbook.signatureHash)) {
      bySignature.set(lookbook.signatureHash, lookbook);
    }
  }

  const items: RenderBatchItem[] = refs.map((ref) => {
    const entry = bySignature.get(ref.signatureHash) ?? null;
    return {
      signatureHash: ref.signatureHash,
      lookbookId: entry?.id ?? null,
      title: entry?.title || ref.title || `Lookbook ${ref.signatureHash.slice(0, 6)}`,
      filePath: entry?.filePath ?? null,
      createdAt: entry?.createdAt ?? null,
      renderMeta: entry?.renderMeta ?? null,
      unavailable: !entry,
      ...(ref.groupId ? { groupId: ref.groupId } : {}),
    };
  });

  return {
    jobId: job.id,
    jobType: job.type,
    status: job.status,
    completedAtMs: job.finishedAtMs ?? job.updatedAtMs ?? null,
    requestedCount: Math.max(requestedCount, items.length),
    renderedCount: items.length,
    items,
    ...(groups && groups.length > 0 ? { groups } : {}),
  };
}

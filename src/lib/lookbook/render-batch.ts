import type { JobRecord, RenderBatch, RenderBatchItem } from "../../types";
import { isRenderJobType } from "../../shared/render-completion";
import { isValidSignatureHash } from "../antigravity/security";
import type { LookbookEntry } from "../db/types";

export interface RenderRef {
  signatureHash: string;
  title?: string;
}

export interface RenderRefExtraction {
  refs: RenderRef[];
  requestedCount: number;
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

function pushRef(
  refs: RenderRef[],
  seen: Set<string>,
  signatureHash: unknown,
  title?: unknown
): void {
  if (typeof signatureHash !== "string") return;
  const hash = signatureHash.trim();
  if (!hash || !isValidSignatureHash(hash) || seen.has(hash)) return;
  seen.add(hash);
  const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : undefined;
  refs.push(cleanTitle ? { signatureHash: hash, title: cleanTitle } : { signatureHash: hash });
}

/**
 * Rebuild the ordered rendered-item references from a durable job record.
 * `PublicJobSummary` strips payload/checkpoint, so this runs server-side only.
 */
export function extractRenderRefs(job: JobRecord): RenderRefExtraction {
  const refs: RenderRef[] = [];
  const seen = new Set<string>();

  if (!isRenderJobType(job.type)) {
    return { refs, requestedCount: 0 };
  }

  if (job.type === "lookbook.render") {
    if (job.status === "completed") {
      const payload = recordOf(job.payload) ?? {};
      pushRef(refs, seen, payload.signatureHash);
    }
    return { refs, requestedCount: 1 };
  }

  if (job.type === "bake_queue.flush") {
    const result = recordOf(job.result);
    const checkpoint = recordOf(job.checkpoint) ?? {};
    for (const source of [result?.rendered, checkpoint.rendered]) {
      for (const entry of arrayOf(source)) {
        const item = recordOf(entry);
        if (item) pushRef(refs, seen, item.signatureHash, item.title);
      }
    }
    const requestedCount = Math.max(
      refs.length,
      countOf(result?.requestedCount) ?? 0,
      countOf(checkpoint.requestedTotal) ?? 0,
      countOf(job.progressTotal) ?? 0
    );
    return { refs, requestedCount };
  }

  if (job.type === "triptych.run") {
    const payload = recordOf(job.payload) ?? {};
    const checkpoint = recordOf(job.checkpoint) ?? {};
    const triplets = arrayOf(checkpoint.triplets)
      .map((value) => recordOf(value))
      .filter((value): value is Record<string, unknown> => Boolean(value));
    for (const triplet of triplets) {
      if (triplet.status !== "done") continue;
      for (const panelValue of arrayOf(triplet.panels)) {
        const panel = recordOf(panelValue);
        if (panel) pushRef(refs, seen, panel.signatureHash, panel.title);
      }
    }
    const totalTriplets = Math.max(
      countOf(payload.totalTriplets) ?? 0,
      triplets.length,
      countOf(job.progressTotal) ?? 0
    );
    return {
      refs,
      requestedCount: Math.max(refs.length, totalTriplets * 3),
    };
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
    pushRef(
      refs,
      seen,
      signatureHash,
      typeof signatureHash === "string" ? titles.get(signatureHash) : undefined
    );
  }
  return {
    refs,
    requestedCount: Math.max(
      refs.length,
      arrayOf(bakeJob.signatureHashes).length,
      countOf(job.progressTotal) ?? 0
    ),
  };
}

export function buildRenderedBatch(
  job: JobRecord,
  lookbooks: LookbookEntry[]
): RenderBatch | null {
  if (!isRenderJobType(job.type)) return null;
  const { refs, requestedCount } = extractRenderRefs(job);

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
  };
}

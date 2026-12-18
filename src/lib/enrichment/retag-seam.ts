import type { AuthUser, EnrichmentJobRecord } from "../../types";

/**
 * Leaf seam that breaks the `enrichment/jobs.ts ↔ enrichment/retag-queue.ts`
 * import cycle. `enrichment/jobs.ts` registers its implementations here at
 * module load; retag-queue reads them at call time.
 */
export interface EnrichmentRetagSeam {
  listEnrichmentJobs: () => EnrichmentJobRecord[];
  getEnrichmentJob: (jobId: string) => EnrichmentJobRecord | null;
  retagEnrichmentJobItems: (opts: {
    user: AuthUser;
    jobId: string;
    itemIds?: string[];
    traceId?: string;
  }) => Promise<{
    job: EnrichmentJobRecord;
    succeededItemIds: Set<string>;
    modelUsed?: string;
    error?: string;
  }>;
}

let registeredSeam: EnrichmentRetagSeam | null = null;

export function registerEnrichmentRetagSeam(impl: EnrichmentRetagSeam): void {
  registeredSeam = impl;
}

export function getEnrichmentRetagSeam(): EnrichmentRetagSeam {
  if (!registeredSeam) {
    throw new Error(
      "Enrichment retag seam is not registered: load @/lib/enrichment/jobs before using retag-queue draft helpers"
    );
  }
  return registeredSeam;
}

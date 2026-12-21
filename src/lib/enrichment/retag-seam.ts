import type { AuthUser, EnrichmentJobRecord } from "../../types";
import { getEnrichmentJob, listEnrichmentJobs } from "./staging";

const ENRICHMENT_RETAG_SEAM_GLOBAL = "__heimdallEnrichmentRetagSeam";

/**
 * Cross-chunk seam that breaks the `enrichment/jobs.ts ↔ enrichment/retag-queue.ts`
 * import cycle. Read helpers (`listEnrichmentJobs`, `getEnrichmentJob`) default to
 * `./staging` so synchronous read paths work without side-effect loading
 * `enrichment/jobs.ts`; `retagEnrichmentJobItems` is registered by `enrichment/jobs.ts`
 * onto `globalThis` at module load.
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

function readRegisteredSeam(): EnrichmentRetagSeam | null {
  const value = (globalThis as Record<string, unknown>)[ENRICHMENT_RETAG_SEAM_GLOBAL];
  return value ? (value as EnrichmentRetagSeam) : null;
}

export function registerEnrichmentRetagSeam(impl: EnrichmentRetagSeam): void {
  (globalThis as Record<string, unknown>)[ENRICHMENT_RETAG_SEAM_GLOBAL] = impl;
}

export function getEnrichmentRetagSeam(): EnrichmentRetagSeam {
  const registeredSeam = readRegisteredSeam();
  if (!registeredSeam) {
    throw new Error(
      "Enrichment retag seam is not registered: load @/lib/enrichment/jobs before using retag-queue draft helpers"
    );
  }
  return {
    ...registeredSeam,
    listEnrichmentJobs: registeredSeam.listEnrichmentJobs ?? listEnrichmentJobs,
    getEnrichmentJob: registeredSeam.getEnrichmentJob ?? getEnrichmentJob,
  };
}

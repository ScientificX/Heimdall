import {
  handleAntigravityBakeJob,
  reconcileAntigravityBakeJob,
} from "../../antigravity/bridge";
import { handleEnrichmentImportJob } from "../../enrichment/jobs";
import { handleRetagBatchJob } from "../../enrichment/retag-queue";
import { handleTriptychJob } from "../../lookbook/triptych-baker";
import { handleBakeQueueFlushJob } from "./bake-flush";
import {
  handleEnrichmentCommitJob,
  handleEnrichmentRetagJob,
  handleEnrichmentTransformItemJob,
} from "./enrichment";
import { handleLogsBackfillJob, handleLogsPruneJob } from "./logs";
import { handleLookbookRenderJob } from "./render";
import { handleUploadSingleJob } from "./upload";
import {
  hasExternalJobReconciler,
  hasJobHandler,
  registerExternalJobReconciler,
  registerJobHandler,
} from "../queue";

/**
 * @module lib/jobs/handlers
 *
 * OWNS:
 *   Default built-in job handler registration (`registerDefaultJobHandlers()`)
 *   and public re-exports for all handler modules.
 *
 * COLLABORATORS:
 *   - Upstream: `./{render,bake-flush,upload,enrichment,logs}`, `../../antigravity/bridge`, `../../lookbook/triptych-baker`, `../../enrichment/{jobs,retag-queue}`
 *   - Siblings: wired by `../bootstrap.ts` via `setDefaultJobHandlerRegistrar()`
 *
 * INVARIANTS & TRAPS:
 *   - Relative imports only — standalone Node verify scripts compile without `@/` aliases.
 *   - Registration is idempotent (`!hasJobHandler(...)`) so repeated boot checks stay safe.
 *
 * TRIAGE SWITCHBOARD (When X job type fails -> open Y):
 *   - `lookbook.render` -> `./render.ts`
 *   - `bake_queue.flush` (3-up packed + singles) -> `./bake-flush.ts`
 *   - `upload.single` (VLM tag + CV cutout) -> `./upload.ts`
 *   - `enrichment.{retag,transform_item,commit}` -> `./enrichment.ts`
 *   - `logs.{backfill,prune}` -> `./logs.ts`
 *   - `triptych.run` -> `../../lookbook/triptych-baker.ts`
 *   - `antigravity.bake` (+ reconciler) -> `../../antigravity/bridge.ts`
 *   - `enrichment.import` / `retag.batch` -> `../../enrichment/{jobs,retag-queue}.ts`
 */

export { handleLogsBackfillJob, handleLogsPruneJob } from "./logs";
export {
  handleEnrichmentCommitJob,
  handleEnrichmentRetagJob,
  handleEnrichmentTransformItemJob,
} from "./enrichment";
export { handleLookbookRenderJob } from "./render";
export { handleBakeQueueFlushJob } from "./bake-flush";
export { handleUploadSingleJob, type UploadSinglePayload } from "./upload";

/** Registers all built-in Heimdall job handlers onto the global scheduler registry. */
export function registerDefaultJobHandlers(): void {
  if (!hasJobHandler("triptych.run")) {
    registerJobHandler("triptych.run", handleTriptychJob);
  }
  if (!hasJobHandler("lookbook.render")) {
    registerJobHandler("lookbook.render", handleLookbookRenderJob);
  }
  if (!hasJobHandler("bake_queue.flush")) {
    registerJobHandler("bake_queue.flush", handleBakeQueueFlushJob);
  }
  if (!hasJobHandler("enrichment.import")) {
    registerJobHandler("enrichment.import", handleEnrichmentImportJob);
  }
  if (!hasJobHandler("enrichment.retag")) {
    registerJobHandler("enrichment.retag", handleEnrichmentRetagJob);
  }
  if (!hasJobHandler("enrichment.transform_item")) {
    registerJobHandler("enrichment.transform_item", handleEnrichmentTransformItemJob);
  }
  if (!hasJobHandler("enrichment.commit")) {
    registerJobHandler("enrichment.commit", handleEnrichmentCommitJob);
  }
  if (!hasJobHandler("retag.batch")) {
    registerJobHandler("retag.batch", handleRetagBatchJob);
  }
  if (!hasJobHandler("upload.single")) {
    registerJobHandler("upload.single", handleUploadSingleJob);
  }
  if (!hasJobHandler("antigravity.bake")) {
    registerJobHandler("antigravity.bake", handleAntigravityBakeJob);
  }
  if (!hasExternalJobReconciler("antigravity.bake")) {
    registerExternalJobReconciler("antigravity.bake", reconcileAntigravityBakeJob);
  }
  if (!hasJobHandler("logs.backfill")) {
    registerJobHandler("logs.backfill", handleLogsBackfillJob);
  }
  if (!hasJobHandler("logs.prune")) {
    registerJobHandler("logs.prune", handleLogsPruneJob);
  }
}

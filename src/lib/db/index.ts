/**
 * @module lib/db/index
 *
 * OWNS:
 *   Public facade barrel for per-tenant `wardrobe.db` pooling and repositories.
 *
 * COLLABORATORS:
 *   - Upstream: `./pool`, `./repo/*`, `./types`
 *   - Siblings: consumed across `src/lib/**`, `src/app/api/**`, and `scripts/verify/*.mjs`
 *
 * INVARIANTS & TRAPS:
 *   - Relative imports only — standalone Node verify scripts compile without `@/` aliases.
 *
 * TRIAGE SWITCHBOARD (When X breaks in wardrobe.db -> open Y):
 *   - Pool eviction, WAL setup, monotonic `getDbRevision()` -> `./pool.ts`
 *   - Garment CRUD, VLM patches, enrichment commit, seed sync -> `./repo/garments.ts`
 *   - Laundry timers, wear budgets, `wear_logs`, thermal offset -> `./repo/laundry-and-wear.ts`
 *   - Lookbooks, `bake_queue` dequeue, `committed_reservations` -> `./repo/lookbooks.ts`
 *   - Archived outfit combinations -> `./repo/archives.ts`
 *   - Pairwise affinity, calibration duels, lane rollback -> `./repo/calibration.ts`
 */

export {
  closeAllTenantDbs,
  closeTenantDb,
  getCalibrationRevision,
  getDb,
  getDbRevision,
  invalidateDbCache,
} from "./pool";
export * from "./repo/garments";
export * from "./repo/laundry-and-wear";
export * from "./repo/lookbooks";
export * from "./repo/archives";
export * from "./repo/calibration";
export type { LookbookEntry } from "./types";

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDataDir } from "../core/config";
import {
  getTenantDbPool,
  invalidateContextCaches,
  MAX_OPEN_TENANT_DBS,
  nextTenantRevision,
  type TenantDbContext,
} from "./context";
import {
  migrateLegacyBakeQueueIfNeeded,
  migrateLegacyEnrichmentJobsIfNeeded,
  migrateLegacyRetagQueueIfNeeded,
} from "./migrations/legacy";
import { initializeSchema } from "./schema";
import { syncCatalogFromSeedIfChanged } from "./seed";

export function closeTenantDb(dataDir: string): void {
  const key = path.resolve(dataDir);
  const pool = getTenantDbPool();
  const ctx = pool.get(key);
  if (ctx) {
    pool.delete(key);
    try {
      ctx.db.close();
    } catch {
      // ignore close error
    }
  }
}

export function closeAllTenantDbs(): void {
  const pool = getTenantDbPool();
  for (const ctx of pool.values()) {
    try {
      ctx.db.close();
    } catch {
      // ignore close error
    }
  }
  pool.clear();
}

export function getTenantContext(): TenantDbContext {
  const dataDir = path.resolve(getDataDir());
  const pool = getTenantDbPool();
  const existing = pool.get(dataDir);
  if (existing) {
    pool.delete(dataDir);
    pool.set(dataDir, existing);
    syncCatalogFromSeedIfChanged(existing);
    return existing;
  }

  if (pool.size >= MAX_OPEN_TENANT_DBS) {
    const oldestKey = pool.keys().next().value;
    if (oldestKey) {
      const oldest = pool.get(oldestKey);
      pool.delete(oldestKey);
      if (oldest) {
        try {
          oldest.db.close();
        } catch {
          // ignore
        }
      }
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "wardrobe.db");
  const db = new DatabaseSync(dbPath);
  initializeSchema(db);
  const ctx: TenantDbContext = {
    dataDir,
    db,
    revision: nextTenantRevision(),
    calibrationRevision: 0,
    lastSeedMtimeMs: 0,
    lastSeedStatCheckMs: 0,
    lastTimerCheckMs: 0,
    garmentsCache: null,
    lookbooksCache: null,
    affinityCache: null,
    archivedCache: null,
    archivedFilterCache: null,
  };
  pool.set(dataDir, ctx);
  migrateLegacyBakeQueueIfNeeded(db, dataDir);
  migrateLegacyEnrichmentJobsIfNeeded(db, dataDir);
  migrateLegacyRetagQueueIfNeeded(db, dataDir);
  syncCatalogFromSeedIfChanged(ctx);
  return ctx;
}

export function getDbRevision(): number {
  return getTenantContext().revision;
}

export function getCalibrationRevision(): number {
  return getTenantContext().calibrationRevision;
}

export function invalidateDbCache(): void {
  invalidateContextCaches(getTenantContext());
}

export function getDb(): DatabaseSync {
  return getTenantContext().db;
}

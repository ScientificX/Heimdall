import type { DatabaseSync } from "node:sqlite";
import type { ArchivedCombination, ArchivedFilter, Garment } from "../../types";
import type { LookbookEntry } from "./types";

export interface TenantDbContext {
  dataDir: string;
  db: DatabaseSync;
  revision: number;
  calibrationRevision: number;
  lastSeedMtimeMs: number;
  lastSeedStatCheckMs: number;
  lastTimerCheckMs: number;
  garmentsCache: Garment[] | null;
  lookbooksCache: LookbookEntry[] | null;
  affinityCache: Map<string, number> | null;
  archivedCache: ArchivedCombination[] | null;
  archivedFilterCache: ArchivedFilter | null;
}

const TENANT_POOL_GLOBAL = "__heimdallTenantDbPool";
const TENANT_REV_GLOBAL = "__heimdallNextTenantRev";
export const MAX_OPEN_TENANT_DBS = 16;

export function nextTenantRevision(): number {
  const g = globalThis as unknown as Record<string, number | undefined>;
  const next = (g[TENANT_REV_GLOBAL] ?? 0) + 1;
  g[TENANT_REV_GLOBAL] = next;
  return next;
}

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getTenantDbPool(): Map<string, TenantDbContext> {
  const g = globalThis as unknown as Record<
    string,
    Map<string, TenantDbContext> | undefined
  >;
  if (!g[TENANT_POOL_GLOBAL]) {
    g[TENANT_POOL_GLOBAL] = new Map();
  }
  return g[TENANT_POOL_GLOBAL]!;
}

export function invalidateContextCaches(ctx: TenantDbContext): void {
  ctx.revision = nextTenantRevision();
  ctx.garmentsCache = null;
  ctx.lookbooksCache = null;
  ctx.affinityCache = null;
  ctx.archivedCache = null;
  ctx.archivedFilterCache = null;
}

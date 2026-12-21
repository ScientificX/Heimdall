import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getUserDataDir, validateUserSlug } from "../../core/config";
import { nowMonotonicMs, statMtimeOrNull } from "../../core/stat-cache";
import { logError } from "../../observability/logger";
import type { LookbookRenderMeta } from "../../../types";
import {
  getTenantDbPool,
  invalidateContextCaches,
  MAX_OPEN_TENANT_DBS,
  nextTenantRevision,
  safeJsonParse,
  type TenantDbContext,
} from "../context";
import { getDb, getTenantContext, invalidateDbCache } from "../pool";
import { initializeSchema } from "../schema";
import type { LookbookEntry } from "../types";

/**
 * @module lib/db/repo/lookbooks
 *
 * OWNS:
 *   Per-tenant `lookbooks` persistence, `bake_queue` atomic dequeue,
 *   `committed_reservations` crash-recovery proofs, and `seed_catalog.json`
 *   lookbook mirror synchronization.
 *
 * COLLABORATORS:
 *   - Upstream: `../pool`, `../context`, `../schema`, `../../core/config`
 *   - Siblings: re-exported from `../index.ts`; queried by `../../jobs/queue/credit-settlement.ts`
 *
 * INVARIANTS & TRAPS:
 *   - `BEGIN IMMEDIATE ... COMMIT` blocks must remain strictly synchronous (no `await`).
 *   - `hasCommittedReservationForSlug()` must NEVER create a tenant dir/DB or run seed sync.
 *   - Mutating `lookbooks` without updating `seed_catalog.json` + `ctx.lastSeedMtimeMs` causes resurrection/wipe on next `syncCatalogFromSeedIfChanged()`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Deleted lookbook reappears on next request -> `syncLookbooksToSeedCatalog()` / `ctx.lastSeedMtimeMs`
 *   - Orphaned credit refund check misses commit proof -> `hasCommittedReservationForSlug()`
 *
 * WARDROBE.DB <-> SEED_CATALOG.JSON <-> REVISION LOCKSTEP:
 *   saveLookbookEntry / commitLookbooksAndDequeueBatch / deleteLookbook
 *     │
 *     ├── 1. BEGIN IMMEDIATE ──► mutate `lookbooks` (+ `bake_queue`, `committed_reservations`) ──► COMMIT
 *     ├── 2. syncLookbooksToSeedCatalog() ──► atomic .tmp rename ──► update `ctx.lastSeedMtimeMs`
 *     └── 3. invalidateContextCaches(ctx) ──► clears lookbooksCache + bumps `getDbRevision()`
 *   (NOTE: Staging tables `enrichment_*` / `retag_queue*` intentionally skip step 3!)
 */

function exactGarmentSetKey(garmentIds: string[]): string {
  return Array.from(new Set(garmentIds.map((id) => String(id || "").trim()).filter(Boolean)))
    .sort()
    .join(",");
}

function syncLookbooksToSeedCatalog(
  ctx: TenantDbContext,
  opts: { upsert?: LookbookEntry[]; removeIds?: Set<string> }
): void {
  const seedPath = path.join(ctx.dataDir, "seed_catalog.json");
  if (statMtimeOrNull(seedPath) === null) return;
  let tmp: string | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    let list: LookbookEntry[] = Array.isArray(raw.lookbooks) ? raw.lookbooks : [];
    if (opts.removeIds && opts.removeIds.size > 0) {
      list = list.filter((lb) => !opts.removeIds!.has(String(lb.id)));
    }
    if (opts.upsert && opts.upsert.length > 0) {
      for (const entry of opts.upsert) {
        const sanitized: LookbookEntry = {
          id: entry.id,
          signatureHash: entry.signatureHash,
          semanticKey: entry.semanticKey,
          filePath: entry.filePath,
          title: entry.title,
          garmentIds: entry.garmentIds,
          ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
          ...(entry.renderMeta !== undefined ? { renderMeta: entry.renderMeta } : {}),
        };
        const idx = list.findIndex((lb) => lb.id === sanitized.id);
        if (idx >= 0) {
          list[idx] = sanitized;
        } else {
          list.push(sanitized);
        }
      }
    }
    raw.lookbooks = list;
    tmp = `${seedPath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), "utf8");
    fs.renameSync(tmp, seedPath);
    tmp = null;
    const mtimeMs = statMtimeOrNull(seedPath);
    if (mtimeMs !== null) {
      ctx.lastSeedMtimeMs = mtimeMs;
      ctx.lastSeedStatCheckMs = nowMonotonicMs();
    }
  } catch (err) {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    logError({
      category: "db.lifecycle",
      event: "seed.sync_lookbooks_failed",
      ok: false,
      error: err instanceof Error ? err.message : "Failed syncing lookbooks to seed_catalog.json",
    });
  }
}

function upsertLookbooksInTx(
  db: DatabaseSync,
  entries: LookbookEntry[],
  replaceMatching: boolean
): { supersededIds: string[]; supersededFilePaths: string[] } {
  const supersededIdSet = new Set<string>();
  const candidateOldPaths = new Set<string>();

  if (replaceMatching && entries.length > 0) {
    const existingRows = db
      .prepare("SELECT id, signature_hash, file_path, garment_ids_json FROM lookbooks")
      .all() as Array<{
      id: string;
      signature_hash: string | null;
      file_path: string;
      garment_ids_json: string;
    }>;
    const incomingIds = new Set(entries.map((e) => e.id));

    for (const entry of entries) {
      const entryExactKey = exactGarmentSetKey(entry.garmentIds);
      for (const row of existingRows) {
        const rowId = String(row.id);
        const rowPath = row.file_path ? String(row.file_path) : "";
        if (rowId === entry.id) {
          if (rowPath && rowPath !== entry.filePath) {
            candidateOldPaths.add(rowPath);
          }
          continue;
        }
        if (incomingIds.has(rowId)) continue;
        const rowHash = row.signature_hash ? String(row.signature_hash) : null;
        const hashMatches = Boolean(entry.signatureHash && rowHash === entry.signatureHash);
        const legacySetMatches =
          !rowHash &&
          entry.garmentIds.length > 0 &&
          exactGarmentSetKey(safeJsonParse<string[]>(row.garment_ids_json, [])) === entryExactKey;
        if (hashMatches || legacySetMatches) {
          supersededIdSet.add(rowId);
          if (rowPath) {
            candidateOldPaths.add(rowPath);
          }
        }
      }
    }

    if (supersededIdSet.size > 0) {
      const delLb = db.prepare("DELETE FROM lookbooks WHERE id = ?");
      for (const id of supersededIdSet) {
        delLb.run(id);
      }
    }
  }

  const insLb = db.prepare(`
    INSERT OR REPLACE INTO lookbooks (
      id, signature_hash, semantic_key, file_path, title, garment_ids_json, created_at, render_meta_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const fallbackNow = new Date().toISOString();
  for (const entry of entries) {
    insLb.run(
      entry.id,
      entry.signatureHash,
      entry.semanticKey,
      entry.filePath,
      entry.title,
      JSON.stringify(entry.garmentIds),
      entry.createdAt || fallbackNow,
      entry.renderMeta ? JSON.stringify(entry.renderMeta) : null
    );
  }

  let supersededFilePaths: string[] = [];
  if (candidateOldPaths.size > 0) {
    const remainingRows = db
      .prepare("SELECT DISTINCT file_path FROM lookbooks")
      .all() as Array<{ file_path: string }>;
    const remainingPaths = new Set(remainingRows.map((r) => String(r.file_path)));
    supersededFilePaths = Array.from(candidateOldPaths).filter((p) => !remainingPaths.has(p));
  }

  return {
    supersededIds: Array.from(supersededIdSet),
    supersededFilePaths,
  };
}

export function getLookbookCount(): number {
  const ctx = getTenantContext();
  if (ctx.lookbooksCache) return ctx.lookbooksCache.length;
  const row = ctx.db.prepare("SELECT COUNT(*) AS cnt FROM lookbooks").get() as
    | { cnt?: number }
    | undefined;
  return Number(row?.cnt || 0);
}

export function getAllLookbooks(): LookbookEntry[] {
  const ctx = getTenantContext();
  if (ctx.lookbooksCache) return ctx.lookbooksCache;
  // Sort newest created_at first; preserve rowid ASC tie-break for equal-timestamp batch-seeded duplicates.
  const rows = ctx.db
    .prepare("SELECT * FROM lookbooks ORDER BY created_at DESC, rowid ASC")
    .all() as Record<string, unknown>[];
  ctx.lookbooksCache = rows.map((r) => ({
    id: String(r.id),
    signatureHash: r.signature_hash ? String(r.signature_hash) : null,
    semanticKey: String(r.semantic_key),
    filePath: String(r.file_path),
    title: String(r.title),
    garmentIds: safeJsonParse<string[]>(r.garment_ids_json, []),
    createdAt: r.created_at ? String(r.created_at) : null,
    renderMeta: safeJsonParse<LookbookRenderMeta | null>(r.render_meta_json, null),
  }));
  return ctx.lookbooksCache;
}

export function saveLookbookEntry(
  entry: LookbookEntry,
  options?: { replaceMatching?: boolean }
): { supersededIds: string[]; supersededFilePaths: string[] } {
  const db = getDb();
  const normalized: LookbookEntry = {
    ...entry,
    createdAt: entry.createdAt || new Date().toISOString(),
    renderMeta: entry.renderMeta ?? null,
  };
  let result: { supersededIds: string[]; supersededFilePaths: string[] } = {
    supersededIds: [],
    supersededFilePaths: [],
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    result = upsertLookbooksInTx(db, [normalized], Boolean(options?.replaceMatching));
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
  invalidateDbCache();
  return result;
}

export function getTodayLiveRendersCount(): number {
  const db = getDb();
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM lookbooks WHERE id LIKE 'live_%' AND created_at >= ?")
    .get(todayPrefix) as { cnt: number };
  return Number(row?.cnt || 0);
}

export function appendLookbookToSeedCatalog(entry: LookbookEntry): void {
  const ctx = getTenantContext();
  syncLookbooksToSeedCatalog(ctx, { upsert: [entry] });
  invalidateContextCaches(ctx);
}

export function commitLookbooksAndDequeueBatch(
  entries: LookbookEntry[],
  signatureHashesToDequeue: string[],
  options?: { replaceMatching?: boolean; reservationKey?: string | null }
): { supersededIds: string[]; supersededFilePaths: string[] } {
  if (entries.length === 0 && signatureHashesToDequeue.length === 0) {
    return { supersededIds: [], supersededFilePaths: [] };
  }
  const ctx = getTenantContext();
  const db = ctx.db;
  const nowIso = new Date().toISOString();
  const normalized = entries.map((entry) => ({
    ...entry,
    createdAt: entry.createdAt || nowIso,
    renderMeta: entry.renderMeta ?? null,
  }));

  const delQueue = db.prepare("DELETE FROM bake_queue WHERE signature_hash = ?");
  let result: { supersededIds: string[]; supersededFilePaths: string[] } = {
    supersededIds: [],
    supersededFilePaths: [],
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    if (normalized.length > 0) {
      result = upsertLookbooksInTx(db, normalized, Boolean(options?.replaceMatching));
      if (options?.reservationKey) {
        db.prepare(
          `INSERT OR IGNORE INTO committed_reservations (reservation_key, committed_at_ms)
           VALUES (?, ?)`
        ).run(options.reservationKey, Date.now());
      }
    }
    for (const hash of signatureHashesToDequeue) {
      if (hash) delQueue.run(hash);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  if (normalized.length > 0 || result.supersededIds.length > 0) {
    syncLookbooksToSeedCatalog(ctx, {
      upsert: normalized,
      removeIds: new Set(result.supersededIds),
    });
  }
  invalidateContextCaches(ctx);
  return result;
}

export function hasCommittedReservation(reservationKey: string): boolean {
  if (!reservationKey) return false;
  try {
    const row = getDb()
      .prepare("SELECT 1 AS hit FROM committed_reservations WHERE reservation_key = ? LIMIT 1")
      .get(reservationKey) as { hit?: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Recovery-safe commit-proof lookup for a possibly inactive tenant.
 * Never creates a tenant directory or DB, never runs seed catalog sync, and
 * reuses the shared TenantDbPool so `closeAllTenantDbs()` still owns cleanup.
 */
export function hasCommittedReservationForSlug(
  slug: string,
  reservationKey: string
): boolean {
  if (!reservationKey) return false;
  const cleanSlug = validateUserSlug(slug);
  const dataDir = path.resolve(getUserDataDir(cleanSlug));
  const dbPath = path.join(dataDir, "wardrobe.db");
  if (!fs.existsSync(dbPath)) return false;

  const pool = getTenantDbPool();
  let ctx = pool.get(dataDir);
  if (ctx) {
    pool.delete(dataDir);
    pool.set(dataDir, ctx);
  } else {
    if (pool.size >= MAX_OPEN_TENANT_DBS) {
      const oldestKey = pool.keys().next().value;
      if (oldestKey) {
        const oldest = pool.get(oldestKey);
        pool.delete(oldestKey);
        try {
          oldest?.db.close();
        } catch {
          // ignore
        }
      }
    }
    const db = new DatabaseSync(dbPath);
    initializeSchema(db);
    ctx = {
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
  }

  try {
    const row = ctx.db
      .prepare("SELECT 1 AS hit FROM committed_reservations WHERE reservation_key = ? LIMIT 1")
      .get(reservationKey) as { hit?: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

export function deleteLookbook(target: {
  id?: string;
  signatureHash?: string;
}): { deletedIds: string[]; deletedFilePaths: string[] } {
  const cleanId = target.id ? String(target.id).trim() : "";
  const cleanHash = target.signatureHash ? String(target.signatureHash).trim() : "";
  if (!cleanId && !cleanHash) {
    return { deletedIds: [], deletedFilePaths: [] };
  }

  const ctx = getTenantContext();
  const db = ctx.db;
  let deletedIds: string[] = [];
  let deletedFilePaths: string[] = [];

  db.exec("BEGIN IMMEDIATE");
  try {
    const matched = (
      cleanId
        ? db.prepare("SELECT id, file_path FROM lookbooks WHERE id = ?").all(cleanId)
        : db.prepare("SELECT id, file_path FROM lookbooks WHERE signature_hash = ?").all(cleanHash)
    ) as Array<{ id: string; file_path: string }>;

    if (matched.length === 0) {
      db.exec("COMMIT");
      return { deletedIds: [], deletedFilePaths: [] };
    }

    deletedIds = matched.map((r) => String(r.id));
    const candidatePaths = Array.from(
      new Set(matched.map((r) => (r.file_path ? String(r.file_path) : "")).filter(Boolean))
    );
    const delStmt = db.prepare("DELETE FROM lookbooks WHERE id = ?");
    for (const id of deletedIds) {
      delStmt.run(id);
    }

    if (candidatePaths.length > 0) {
      const remainingRows = db
        .prepare("SELECT DISTINCT file_path FROM lookbooks")
        .all() as Array<{ file_path: string }>;
      const remainingPaths = new Set(remainingRows.map((r) => String(r.file_path)));
      deletedFilePaths = candidatePaths.filter((p) => !remainingPaths.has(p));
    }

    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  syncLookbooksToSeedCatalog(ctx, { removeIds: new Set(deletedIds) });
  invalidateContextCaches(ctx);
  return { deletedIds, deletedFilePaths };
}

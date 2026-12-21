import type { ArchivedCombination, ArchivedFilter, DayMode } from "../../../types";
import { safeJsonParse } from "../context";
import { getDb, getTenantContext, invalidateDbCache } from "../pool";

/**
 * @module lib/db/repo/archives
 *
 * OWNS:
 *   Per-tenant archived outfit combination CRUD and cached `ArchivedFilter`
 *   hash/twin-key lookup set (`archived_combinations`).
 *
 * COLLABORATORS:
 *   - Upstream: `../pool` (`getDb`, `getTenantContext`, `invalidateDbCache`), `../context`
 *   - Siblings: re-exported from `../index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Every mutating helper must call `invalidateDbCache()` so `ctx.archivedCache` and `getDbRevision()` stay consistent.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Archived look still appears in Today ranking -> `getArchivedCombinationFilter()` (`hashes` + `twinKeys`)
 *   - Restore button reports no change -> `restoreArchivedCombination()`
 */

export function getAllArchivedCombinations(): ArchivedCombination[] {
  const ctx = getTenantContext();
  if (ctx.archivedCache) return ctx.archivedCache;
  const rows = ctx.db
    .prepare("SELECT * FROM archived_combinations ORDER BY archived_at DESC")
    .all() as Record<string, unknown>[];
  ctx.archivedCache = rows.map((r) => ({
    signatureHash: String(r.signature_hash),
    twinSignature: String(r.twin_signature || ""),
    semanticKey: String(r.semantic_key || ""),
    title: String(r.title || ""),
    dayMode: (r.day_mode ? String(r.day_mode) : "office_smart") as DayMode,
    garmentIds: safeJsonParse<string[]>(r.garment_ids_json, []),
    lookbookImage: r.lookbook_image ? String(r.lookbook_image) : null,
    reason: String(r.reason || ""),
    archivedAt: String(r.archived_at || ""),
  }));
  return ctx.archivedCache;
}

export function getArchivedCombinationFilter(): ArchivedFilter {
  const ctx = getTenantContext();
  if (ctx.archivedFilterCache) return ctx.archivedFilterCache;
  const list = getAllArchivedCombinations();
  const filter: ArchivedFilter = {
    hashes: new Set(list.map((x) => x.signatureHash)),
    twinKeys: new Set(list.map((x) => x.twinSignature).filter(Boolean)),
  };
  ctx.archivedFilterCache = filter;
  return filter;
}

export function archiveCombination(
  entry: Omit<ArchivedCombination, "archivedAt"> & { archivedAt?: string }
): ArchivedCombination {
  const db = getDb();
  const archivedAt = entry.archivedAt || new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO archived_combinations (
      signature_hash, twin_signature, semantic_key, title, day_mode,
      garment_ids_json, lookbook_image, reason, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.signatureHash,
    entry.twinSignature,
    entry.semanticKey,
    entry.title,
    entry.dayMode,
    JSON.stringify(entry.garmentIds || []),
    entry.lookbookImage || null,
    entry.reason || "",
    archivedAt
  );
  invalidateDbCache();
  return {
    ...entry,
    archivedAt,
  };
}

export function updateArchivedCombinationReason(signatureHash: string, reason: string): boolean {
  const db = getDb();
  const res = db
    .prepare("UPDATE archived_combinations SET reason = ? WHERE signature_hash = ?")
    .run(reason, signatureHash);
  invalidateDbCache();
  return Number(res.changes || 0) > 0;
}

export function restoreArchivedCombination(signatureHash: string): boolean {
  const db = getDb();
  const res = db
    .prepare("DELETE FROM archived_combinations WHERE signature_hash = ?")
    .run(signatureHash);
  invalidateDbCache();
  return Number(res.changes || 0) > 0;
}

export function clearArchivedCombinations(): number {
  const db = getDb();
  const res = db.prepare("DELETE FROM archived_combinations").run();
  invalidateDbCache();
  return Number(res.changes || 0);
}

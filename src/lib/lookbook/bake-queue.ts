import { isValidSignatureHash } from "../antigravity/security";
import { loadConfig, loadGlobalConfig, resolveUserProfileRefRelPath } from "../core/config";
import { getDb } from "../db";
import { buildSemanticKey, computeOutfitHash } from "../styling/engine";
import { buildSingleLookbookPrompt } from "./prompts";
import { getMediaStore, normalizeMediaRelPath } from "../core/media-store";
import { getCurrentTenant } from "../core/tenant-context";
import type { BakeQueueItem, DayMode, OutfitSlots } from "../../types";
import { peekCachedTodayForecast } from "../styling/weather";

function safeJsonArray(raw: unknown): string[] {
  try {
    if (typeof raw !== "string" || !raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function rowToBakeQueueItem(r: Record<string, unknown>): BakeQueueItem | null {
  const signatureHash = String(r.signature_hash || "");
  if (!isValidSignatureHash(signatureHash)) return null;
  return {
    signatureHash,
    semanticKey: String(r.semantic_key || ""),
    title: String(r.title || ""),
    dayMode: String(r.day_mode || "office_smart") as DayMode,
    garmentIds: safeJsonArray(r.garment_ids_json),
    referencePaths: safeJsonArray(r.reference_paths_json),
    prompt: String(r.prompt || ""),
    queuedAt: String(r.queued_at || ""),
  };
}

async function resolveCardAbsPath(apiMediaUrl: string): Promise<string | null> {
  const prefix = "/api/media/";
  if (!apiMediaUrl.startsWith(prefix)) return null;
  const slug = getCurrentTenant()?.slug;
  if (!slug) return null;
  try {
    const rel = normalizeMediaRelPath(apiMediaUrl.slice(prefix.length));
    return await getMediaStore().resolveLocalCachePath(slug, rel);
  } catch {
    return null;
  }
}

export function getBakeQueue(): BakeQueueItem[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM bake_queue ORDER BY queued_at DESC, rowid DESC")
    .all() as Record<string, unknown>[];
  return rows.map(rowToBakeQueueItem).filter((item): item is BakeQueueItem => item !== null);
}

export async function buildBakeQueueItem(
  slots: OutfitSlots,
  dayMode: DayMode,
  opts?: { rotationSalt?: string; excludeBackdropIds?: string[] }
): Promise<BakeQueueItem> {
  const signatureHash = computeOutfitHash(slots);
  const garmentList = [
    slots.outerwear,
    slots.blazer,
    slots.midLayer,
    slots.baseTop,
    slots.trousers,
    slots.footwear,
  ].filter(Boolean);

  const garmentIds = garmentList.map((g) => g!.id);
  const referencePaths: string[] = [];
  const slug = getCurrentTenant()?.slug;
  if (!slug) throw new Error("Tenant context required");
  const cfg = loadConfig();
  const store = getMediaStore();
  const refRel = resolveUserProfileRefRelPath(cfg);
  let profileRef = await store.resolveLocalCachePath(slug, refRel);
  if (!profileRef && refRel !== "reference/profile_ref.jpg") {
    profileRef = await store.resolveLocalCachePath(slug, "reference/profile_ref.jpg");
  }
  if (profileRef) {
    referencePaths.push(profileRef);
  }
  for (const g of garmentList) {
    const abs = await resolveCardAbsPath(g!.cardImage);
    if (abs) referencePaths.push(abs);
  }

  const heroTitle = [
    slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name,
    slots.baseTop.name,
    slots.trousers?.name || (!slots.outerwear && !slots.blazer && !slots.midLayer ? slots.footwear.name : null),
  ]
    .filter(Boolean)
    .join(" + ");

  const { prompt } = buildSingleLookbookPrompt({
    slots,
    profile: cfg.userProfile,
    dayMode,
    signatureHash,
    rotationSalt: opts?.rotationSalt,
    excludeBackdropIds: opts?.excludeBackdropIds,
    aspectRatio: "9:16",
    cachedToday: peekCachedTodayForecast(cfg),
    maxLength: loadGlobalConfig().integrations.antigravitySecurity.maxPromptLength,
  });

  return {
    signatureHash,
    semanticKey: buildSemanticKey(slots),
    title: heroTitle,
    dayMode,
    garmentIds,
    referencePaths,
    prompt,
    queuedAt: new Date().toISOString(),
  };
}

export async function queueOutfitForBake(
  slots: OutfitSlots,
  dayMode: DayMode
): Promise<{ ok: boolean; item: BakeQueueItem; alreadyQueued: boolean }> {
  const signatureHash = computeOutfitHash(slots);
  const db = getDb();
  const preExistingRow = db
    .prepare("SELECT * FROM bake_queue WHERE signature_hash = ?")
    .get(signatureHash) as Record<string, unknown> | undefined;
  const preExisting = preExistingRow ? rowToBakeQueueItem(preExistingRow) : null;
  if (preExisting) {
    return { ok: true, item: preExisting, alreadyQueued: true };
  }

  const item = await buildBakeQueueItem(slots, dayMode);

  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO bake_queue (
          signature_hash, semantic_key, title, day_mode,
          garment_ids_json, reference_paths_json, prompt, queued_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.signatureHash,
        item.semanticKey,
        item.title,
        item.dayMode,
        JSON.stringify(item.garmentIds),
        JSON.stringify(item.referencePaths),
        item.prompt,
        item.queuedAt
      );
    const inserted = Number(res.changes || 0) === 1;
    const row = db
      .prepare("SELECT * FROM bake_queue WHERE signature_hash = ?")
      .get(item.signatureHash) as Record<string, unknown> | undefined;
    db.exec("COMMIT");
    const stored = (row && rowToBakeQueueItem(row)) || item;
    return { ok: true, item: stored, alreadyQueued: !inserted };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

export function removeBakeQueueItem(signatureHash: string): BakeQueueItem[] {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM bake_queue WHERE signature_hash = ?").run(signatureHash);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
  return getBakeQueue();
}

export function clearBakeQueue(): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM bake_queue").run();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

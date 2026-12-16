import fs from "node:fs";
import path from "node:path";
import { isValidSignatureHash } from "./antigravity-security";
import { getDataDir, loadConfig, resolveUserProfileRefRelPath } from "./config";
import { buildSemanticKey, computeOutfitHash } from "./engine";
import { getMediaStore, normalizeMediaRelPath } from "./media-store";
import { getCurrentTenant } from "./tenant-context";
import type { BakeQueueItem, DayMode, OutfitSlots } from "./types";

function getBakeQueuePath(): string {
  return path.join(getDataDir(), "bake_queue.json");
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
  const queuePath = getBakeQueuePath();
  try {
    if (!fs.existsSync(queuePath)) return [];
    const raw = JSON.parse(fs.readFileSync(queuePath, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is BakeQueueItem =>
        Boolean(item) &&
        typeof item === "object" &&
        isValidSignatureHash(item.signatureHash) &&
        typeof item.title === "string" &&
        typeof item.prompt === "string" &&
        typeof item.semanticKey === "string" &&
        typeof item.dayMode === "string" &&
        typeof item.queuedAt === "string" &&
        Array.isArray(item.garmentIds) &&
        Array.isArray(item.referencePaths)
    );
  } catch {
    return [];
  }
}

function saveBakeQueue(items: BakeQueueItem[]): void {
  const queuePath = getBakeQueuePath();
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  fs.writeFileSync(queuePath, JSON.stringify(items, null, 2), "utf8");
}

export async function buildBakeQueueItem(slots: OutfitSlots, dayMode: DayMode): Promise<BakeQueueItem> {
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

  const isOnePiece = slots.baseTop.category === "dress_jumpsuit";
  const pieceSummary = [
    slots.outerwear ? `Outerwear: ${slots.outerwear.name} (${slots.outerwear.primaryColor})` : null,
    slots.blazer ? `Blazer: ${slots.blazer.name} (${slots.blazer.primaryColor})` : null,
    slots.midLayer ? `Mid-layer: ${slots.midLayer.name} (${slots.midLayer.primaryColor})` : null,
    `${isOnePiece ? "One-piece" : "Base top"}: ${slots.baseTop.name} (${slots.baseTop.primaryColor})`,
    slots.trousers
      ? `${slots.trousers.category === "skirt" ? "Skirt" : "Trousers"}: ${slots.trousers.name} (${slots.trousers.primaryColor})`
      : null,
    `Footwear: ${slots.footwear.name} (${slots.footwear.primaryColor})`,
  ]
    .filter(Boolean)
    .join("; ");

  const heroTitle = [
    slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name,
    slots.baseTop.name,
    slots.trousers?.name || (!slots.outerwear && !slots.blazer && !slots.midLayer ? slots.footwear.name : null),
  ]
    .filter(Boolean)
    .join(" + ");

  const profile = cfg.userProfile;
  return {
    signatureHash,
    semanticKey: buildSemanticKey(slots),
    title: heroTitle,
    dayMode,
    garmentIds,
    referencePaths,
    prompt: `Photorealistic 9:16 vertical full-body ${profile.backdropSetting} portrait of ${profile.subjectDescription} (${profile.buildSummary}) in soft daylight wearing: ${pieceSummary}. No text overlays or watermarks.`,
    queuedAt: new Date().toISOString(),
  };
}

export async function queueOutfitForBake(
  slots: OutfitSlots,
  dayMode: DayMode
): Promise<{ ok: boolean; item: BakeQueueItem; alreadyQueued: boolean }> {
  const signatureHash = computeOutfitHash(slots);
  const current = getBakeQueue();
  const existing = current.find((q) => q.signatureHash === signatureHash);
  if (existing) {
    return { ok: true, item: existing, alreadyQueued: true };
  }

  const item = await buildBakeQueueItem(slots, dayMode);
  saveBakeQueue([item, ...current]);
  return { ok: true, item, alreadyQueued: false };
}

export function removeBakeQueueItem(signatureHash: string): BakeQueueItem[] {
  const next = getBakeQueue().filter((item) => item.signatureHash !== signatureHash);
  saveBakeQueue(next);
  return next;
}

export function clearBakeQueue(): void {
  saveBakeQueue([]);
}

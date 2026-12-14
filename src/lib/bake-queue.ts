import fs from "node:fs";
import path from "node:path";
import { getDataDir, loadConfig } from "./config";
import { buildSemanticKey, computeOutfitHash } from "./engine";
import type { BakeQueueItem, DayMode, OutfitSlots } from "./types";

function getBakeQueuePath(): string {
  return path.join(getDataDir(), "bake_queue.json");
}

function resolveCardAbsPath(apiMediaUrl: string): string | null {
  const prefix = "/api/media/";
  if (!apiMediaUrl.startsWith(prefix)) return null;
  const full = path.join(getDataDir(), apiMediaUrl.slice(prefix.length));
  return fs.existsSync(full) ? full : null;
}

export function getBakeQueue(): BakeQueueItem[] {
  const queuePath = getBakeQueuePath();
  try {
    if (!fs.existsSync(queuePath)) return [];
    const raw = JSON.parse(fs.readFileSync(queuePath, "utf8"));
    return Array.isArray(raw) ? (raw as BakeQueueItem[]) : [];
  } catch {
    return [];
  }
}

function saveBakeQueue(items: BakeQueueItem[]): void {
  const queuePath = getBakeQueuePath();
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  fs.writeFileSync(queuePath, JSON.stringify(items, null, 2), "utf8");
}

export function buildBakeQueueItem(slots: OutfitSlots, dayMode: DayMode): BakeQueueItem {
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
  const profileRef = path.join(getDataDir(), "reference", "profile_ref.jpg");
  if (fs.existsSync(profileRef)) {
    referencePaths.push(profileRef);
  }
  for (const g of garmentList) {
    const abs = resolveCardAbsPath(g!.cardImage);
    if (abs) referencePaths.push(abs);
  }

  const pieceSummary = [
    slots.outerwear ? `Outerwear: ${slots.outerwear.name} (${slots.outerwear.primaryColor})` : null,
    slots.blazer ? `Blazer: ${slots.blazer.name} (${slots.blazer.primaryColor})` : null,
    slots.midLayer ? `Mid-layer: ${slots.midLayer.name} (${slots.midLayer.primaryColor})` : null,
    `Base top: ${slots.baseTop.name} (${slots.baseTop.primaryColor})`,
    `Trousers: ${slots.trousers.name} (${slots.trousers.primaryColor})`,
    `Footwear: ${slots.footwear.name} (${slots.footwear.primaryColor})`,
  ]
    .filter(Boolean)
    .join("; ");

  const heroTitle = [
    slots.outerwear?.name || slots.blazer?.name || slots.midLayer?.name,
    slots.baseTop.name,
    slots.trousers.name,
  ]
    .filter(Boolean)
    .join(" + ");

  const profile = loadConfig().userProfile;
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

export function queueOutfitForBake(
  slots: OutfitSlots,
  dayMode: DayMode
): { ok: boolean; item: BakeQueueItem; alreadyQueued: boolean } {
  const signatureHash = computeOutfitHash(slots);
  const current = getBakeQueue();
  const existing = current.find((q) => q.signatureHash === signatureHash);
  if (existing) {
    return { ok: true, item: existing, alreadyQueued: true };
  }

  const item = buildBakeQueueItem(slots, dayMode);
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

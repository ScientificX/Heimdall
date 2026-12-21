import type { Garment } from "../types";

/**
 * @module shared/closet-summary
 * OWNS: Computes lightweight closet readiness summary (`garmentsCount`, `missingCoreSlots`, `hasFallbackTaggedInCloset`).
 * COLLABORATORS: `../types`, consumed by `/api/state` Today head and `@/shared/workspace-read-model`
 * INVARIANTS & TRAPS: Pure isomorphic TS; relative imports only.
 * DEBUG TRIAGE: Empty-Today recovery shows wrong missing slot -> `buildClosetSummary()`.
 */

export interface ClosetSummary {
  garmentsCount: number;
  missingCoreSlots: string[];
  hasFallbackTaggedInCloset: boolean;
}

export function computeClosetSummary(
  garments: Garment[],
  includeIncomingOrders: boolean
): ClosetSummary {
  const activeWearableGarments = garments.filter(
    (g) =>
      g.category !== "accessory" &&
      (g.status === "owned" || (g.status === "incoming" && includeIncomingOrders))
  );
  const ownedTopsCount = activeWearableGarments.filter(
    (g) => g.category === "shirt" || g.category === "polo_tee" || g.category === "knitwear"
  ).length;
  const ownedOnePieceCount = activeWearableGarments.filter(
    (g) => g.category === "dress_jumpsuit"
  ).length;
  const ownedBottomsCount = activeWearableGarments.filter(
    (g) => g.category === "trousers" || g.category === "skirt"
  ).length;
  const ownedFootwearCount = activeWearableGarments.filter(
    (g) => g.category === "footwear"
  ).length;
  const missingCoreSlots: string[] = [];
  if (ownedFootwearCount === 0) missingCoreSlots.push("Footwear");
  if (ownedOnePieceCount === 0 && ownedBottomsCount === 0) {
    missingCoreSlots.push("Trousers / Skirt / One-Piece");
  }
  if (ownedOnePieceCount === 0 && ownedTopsCount === 0) {
    missingCoreSlots.push("Top / Knitwear");
  }
  const hasFallbackTaggedInCloset = garments.some(
    (g) =>
      g.notes === "Cataloged via Heimdall enrichment pipeline" ||
      g.notes.startsWith("Fallback metadata")
  );
  return {
    garmentsCount: garments.length,
    missingCoreSlots,
    hasFallbackTaggedInCloset,
  };
}

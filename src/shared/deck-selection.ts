import type { FocusedOutfitResolution, ScoredOutfit } from "../types";

/**
 * @module shared/deck-selection
 * OWNS: Pure resolution of `?outfit=<hash>` / `?look=<n>` into Deck display states (`deck_match`, `filtered_out`, `focused_*`).
 * COLLABORATORS: `../types`, consumed by `LookDeckCycler` and `useMobileStageController`
 * INVARIANTS & TRAPS: Pure isomorphic TS; relative imports only.
 * DEBUG TRIAGE: Deep link jumps to look #1 or wrong banner -> `resolveDeckSelection()`.
 */

export type DeckSelectionResult =
  | {
      kind: "deck_match";
      index: number;
      outfit: ScoredOutfit;
      resolvedBy: "outfit_hash" | "pinned_hash" | "index";
    }
  | {
      kind: "filtered_out";
      outfit: ScoredOutfit;
      signatureHash: string;
    }
  | {
      kind: "focused_off_board";
      outfit: ScoredOutfit;
      focused: FocusedOutfitResolution;
    }
  | {
      kind: "focused_unavailable";
      focused: FocusedOutfitResolution;
    }
  | {
      kind: "focused_loading";
      signatureHash: string;
    }
  | {
      kind: "empty";
    };

function clampIndex(lookIndex: number, length: number): number {
  if (length <= 0) return 0;
  const safe = Number.isFinite(lookIndex) ? Math.floor(lookIndex) : 0;
  return Math.min(Math.max(0, safe), length - 1);
}

export function resolveDeckSelection(input: {
  allOutfits: ScoredOutfit[];
  activeDeck: ScoredOutfit[];
  outfitHash: string | null;
  lookIndex: number;
  focusedOutfit: FocusedOutfitResolution | null;
  isResolvingFocused: boolean;
  pinnedHash: string | null;
}): DeckSelectionResult {
  const {
    allOutfits,
    activeDeck,
    outfitHash,
    lookIndex,
    focusedOutfit,
    isResolvingFocused,
    pinnedHash,
  } = input;

  if (outfitHash !== null) {
    const deckIdx = activeDeck.findIndex((o) => o.signatureHash === outfitHash);
    if (deckIdx >= 0) {
      return {
        kind: "deck_match",
        index: deckIdx,
        outfit: activeDeck[deckIdx],
        resolvedBy: "outfit_hash",
      };
    }

    const filteredMatch = allOutfits.find((o) => o.signatureHash === outfitHash);
    if (filteredMatch) {
      return {
        kind: "filtered_out",
        outfit: filteredMatch,
        signatureHash: outfitHash,
      };
    }

    if (focusedOutfit?.signatureHash === outfitHash) {
      if (focusedOutfit.outfit) {
        return {
          kind: "focused_off_board",
          outfit: focusedOutfit.outfit,
          focused: focusedOutfit,
        };
      }
      if (focusedOutfit.status !== "in_board") {
        return {
          kind: "focused_unavailable",
          focused: focusedOutfit,
        };
      }
    }

    if (isResolvingFocused) {
      return {
        kind: "focused_loading",
        signatureHash: outfitHash,
      };
    }

    if (activeDeck.length > 0) {
      const idx = clampIndex(lookIndex, activeDeck.length);
      return {
        kind: "deck_match",
        index: idx,
        outfit: activeDeck[idx],
        resolvedBy: "index",
      };
    }

    return { kind: "empty" };
  }

  if (activeDeck.length === 0) {
    return { kind: "empty" };
  }

  if (pinnedHash !== null) {
    const pinnedIdx = activeDeck.findIndex((o) => o.signatureHash === pinnedHash);
    if (pinnedIdx >= 0) {
      return {
        kind: "deck_match",
        index: pinnedIdx,
        outfit: activeDeck[pinnedIdx],
        resolvedBy: "pinned_hash",
      };
    }
  }

  const idx = clampIndex(lookIndex, activeDeck.length);
  return {
    kind: "deck_match",
    index: idx,
    outfit: activeDeck[idx],
    resolvedBy: "index",
  };
}

/**
 * Maps a mobile Top-5 carousel's scrollLeft to a slide index using the
 * rendered slide width + gap (rather than a page-relative offsetLeft).
 */
export function resolveMobileCarouselIndex(
  scrollLeft: number,
  clientWidth: number,
  gap: number,
  length: number
): number {
  if (length <= 0) return 0;
  if (!Number.isFinite(scrollLeft) || !Number.isFinite(clientWidth) || clientWidth <= 0) return 0;
  const step = clientWidth + (Number.isFinite(gap) ? Math.max(0, gap) : 0);
  if (step <= 0) return 0;
  return clampIndex(Math.round(scrollLeft / step), length);
}

export function resolveMobileSlideIndex(
  topFiveHashes: string[],
  activeHash: string | null,
  fallbackIndex: number
): number {
  if (topFiveHashes.length === 0) return 0;
  if (activeHash) {
    const matched = topFiveHashes.indexOf(activeHash);
    if (matched >= 0) return matched;
  }
  return clampIndex(fallbackIndex, topFiveHashes.length);
}

export function resolveAdjacentDeckIndex(
  deckLength: number,
  currentIndex: number | null,
  direction: "next" | "prev"
): number | null {
  if (deckLength <= 0) return null;
  if (currentIndex === null) {
    return direction === "next" ? 0 : deckLength - 1;
  }
  if (deckLength <= 1) return null;
  return direction === "next"
    ? (currentIndex + 1) % deckLength
    : (currentIndex - 1 + deckLength) % deckLength;
}

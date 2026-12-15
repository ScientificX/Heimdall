"use client";

import React, { useState } from "react";
import type { ScoredOutfit } from "@/lib/types";

interface OutfitRenderActionsProps {
  outfit: ScoredOutfit;
  liveGenEnabled?: boolean;
  canDirectRender?: boolean;
  isQueuedForBake?: boolean;
  isBakingInAntigravity?: boolean;
  onGenerateLiveLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
  surface?: "dark" | "light";
  compact?: boolean;
  className?: string;
}

export function OutfitRenderActions({
  outfit,
  liveGenEnabled = false,
  canDirectRender = false,
  isQueuedForBake = false,
  isBakingInAntigravity = false,
  onGenerateLiveLookbook,
  onDirectRender,
  onQueueForBake,
  surface = "dark",
  compact = false,
  className = "",
}: OutfitRenderActionsProps) {
  const [busyAction, setBusyAction] = useState<"render" | "queue" | null>(null);
  const busy = busyAction !== null;

  if (outfit.lookbookImage || outfit.garmentIds.includes("sim_candidate")) {
    return null;
  }

  const directRenderHandler =
    onDirectRender || (liveGenEnabled ? onGenerateLiveLookbook : undefined);
  const showDirectRender = Boolean(directRenderHandler && (canDirectRender || liveGenEnabled));

  if (!showDirectRender && !onQueueForBake) {
    return null;
  }

  return (
    <div className={`flex flex-wrap items-center gap-1.5 min-w-0 ${className}`}>
      {showDirectRender && directRenderHandler && (
        <button
          type="button"
          disabled={busy || isBakingInAntigravity}
          onClick={async () => {
            setBusyAction("render");
            try {
              await directRenderHandler(outfit);
            } finally {
              setBusyAction(null);
            }
          }}
          title="Push directly to imgen without adding to queue"
          className={`flex-1 action-cell action-cell--volt justify-center whitespace-nowrap ${
            compact ? "py-1.5 px-2 text-[10px]" : "min-w-[130px]"
          }`}
        >
          {isBakingInAntigravity
            ? "[BAKING IN AG...]"
            : busyAction === "render"
              ? "[RENDERING...]"
              : "RENDER NOW ->"}
        </button>
      )}

      {onQueueForBake && (
        <button
          type="button"
          disabled={busy || isQueuedForBake || isBakingInAntigravity}
          onClick={async () => {
            setBusyAction("queue");
            try {
              await onQueueForBake(outfit);
            } finally {
              setBusyAction(null);
            }
          }}
          className={`${showDirectRender ? "" : "w-full"} action-cell justify-center whitespace-nowrap ${
            compact ? "py-1.5 px-2 text-[10px]" : ""
          } ${
            isQueuedForBake
              ? "bg-[#090A0D] text-[#C8FF00] border-[#090A0D]"
              : surface === "light"
                ? "action-cell--light"
                : ""
          }`}
        >
          {isQueuedForBake
            ? compact || showDirectRender
              ? "[QUEUED]"
              : "[QUEUED FOR AG BAKE]"
            : compact || showDirectRender
              ? "+ QUEUE"
              : "+ QUEUE FOR ANTIGRAVITY ($0)"}
        </button>
      )}
    </div>
  );
}

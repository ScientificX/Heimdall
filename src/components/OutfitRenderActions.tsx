"use client";

import React, { useState } from "react";
import { HeimdallActionBusy } from "@/components/HeimdallLoader";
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
  onBusyChange?: (busy: boolean) => void;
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
  onBusyChange,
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
            onBusyChange?.(true);
            try {
              await directRenderHandler(outfit);
            } finally {
              setBusyAction(null);
              onBusyChange?.(false);
            }
          }}
          title="Push directly to imgen without adding to queue"
          className={`flex-1 action-cell action-cell--volt chrome-frame justify-center whitespace-nowrap ${
            compact ? "py-1.5 px-2 text-[0.625rem]" : "min-w-[130px]"
          }`}
        >
          {isBakingInAntigravity ? (
            <HeimdallActionBusy label="BAKING IN AG" tone="orange" />
          ) : busyAction === "render" ? (
            <HeimdallActionBusy label="RENDERING" tone="volt" />
          ) : (
            "RENDER NOW ->"
          )}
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
            compact ? "py-1.5 px-2 text-[0.625rem]" : ""
          } ${
            isQueuedForBake
              ? "bg-[#090A0D] text-[#C8FF00] border-[#090A0D]"
              : surface === "light"
                ? "action-cell--tyvek"
                : ""
          }`}
        >
          {isQueuedForBake
            ? compact || showDirectRender
              ? "[QUEUED]"
              : "[QUEUED FOR BAKE]"
            : compact || showDirectRender
              ? "+ QUEUE"
              : "+ QUEUE FOR BAKE"}
        </button>
      )}
    </div>
  );
}

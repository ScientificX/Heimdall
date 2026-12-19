"use client";

import React from "react";
import { LaundryHub } from "@/components/laundry/LaundryHub";
import type { WorkspacePanelContext } from "@/components/workspace/workspace-panel-context";
import type { LaundryState } from "@/types";

export function LaundryTabPanel({ ctx }: { ctx: WorkspacePanelContext }) {
  const { state, postAction } = ctx;

  return (
    <LaundryHub
      garments={state.garments}
      onBatchAction={async (ids, laundryAction) => {
        await postAction(
          { action: "laundry_batch", garmentIds: ids, laundryAction },
          "Laundry state updated!",
          (prev) => {
            if (laundryAction !== "wash_day_reset") return prev;
            return {
              ...prev,
              garments: prev.garments.map((g) =>
                ["in_hamper", "hang_drying", "needs_ironing", "airing_rest"].includes(
                  g.laundryState
                )
                  ? { ...g, laundryState: "clean_ready" as LaundryState, wearsSinceWash: 0 }
                  : g
              ),
            };
          }
        );
      }}
    />
  );
}

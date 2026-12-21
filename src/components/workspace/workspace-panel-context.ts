import type React from "react";
import type { AppStatePayload, NotifyOptions } from "@/hooks/today-types";
import type { UseWorkspaceDataResult } from "@/hooks/useWorkspaceData";
import type { useTodayActions } from "@/hooks/useTodayActions";
import type { CompletionTone } from "@/components/ui/HeimdallLoader";
import type { AtelierRouteState } from "@/shared/url-router";

/**
 * @module components/workspace/workspace-panel-context
 * OWNS: Shared `WorkspacePanelContext` contract threaded from `useWorkspaceOrchestrator` to desktop/mobile tabs.
 * COLLABORATORS: `@/hooks/useWorkspaceOrchestrator`, `DesktopWorkspace`, `MobileWorkspace`, `*TabPanel`
 * INVARIANTS & TRAPS: Type-only module; keep zero imports from `src/lib/**`.
 * DEBUG TRIAGE: Prop mismatch across workspace tabs -> `WorkspacePanelContext` interface.
 */
import type { CalibrationLaneId, DayMode } from "@/types";

export type WorkspaceTodayActions = ReturnType<typeof useTodayActions>;

export interface WorkspacePanelContext {
  state: AppStatePayload;
  route: AtelierRouteState;
  mode: DayMode;
  theme: "light" | "dark";
  toggleTheme: () => void;
  navigate: (
    patchOrUpdater: Partial<AtelierRouteState> | ((prev: AtelierRouteState) => AtelierRouteState),
    opts?: { replace?: boolean; scrollTop?: boolean }
  ) => void;
  notify: (msg: string, opts?: NotifyOptions) => void;
  postAction: (
    payload: Record<string, unknown>,
    successMsg?: string,
    optimisticUpdater?: (prev: AppStatePayload) => AppStatePayload,
    meta?: { category?: string; tone?: CompletionTone; handleErrorLocally?: boolean }
  ) => Promise<any>;
  workspace: UseWorkspaceDataResult;
  actions: WorkspaceTodayActions;
  setCalibratorState: React.Dispatch<
    React.SetStateAction<{ open: boolean; initialLane?: CalibrationLaneId }>
  >;
  flushingProgress: {
    done: number;
    total: number;
    activeHash?: string;
  } | null;
}

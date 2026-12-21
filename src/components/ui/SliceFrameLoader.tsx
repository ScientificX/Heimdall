"use client";

import React from "react";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";

/**
 * @module components/ui/SliceFrameLoader
 *
 * OWNS:
 *   Shared in-frame slice loading placeholder and retry error card displayed
 *   while deferred `/api/state` slices (`week`, `full`) resolve on desktop or mobile.
 *
 * COLLABORATORS:
 *   - Upstream: `HeimdallModuleLoader` (`@/components/ui/HeimdallLoader`)
 *   - Siblings: consumed by `MobileWorkspace.tsx` and `DesktopWorkspace.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Keeps surrounding header/navigation chrome mounted and interactive during slice errors (HD-041).
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Retry button missing on slice fetch failure -> pass `onRetry` prop into `SliceFrameLoader`
 */
export function SliceFrameLoader({
  label,
  error,
  onRetry,
  compactError = false,
}: {
  label: string;
  error?: string | null;
  onRetry?: () => void;
  compactError?: boolean;
}) {
  return (
    <div className={compactError ? "space-y-2.5" : "space-y-3"}>
      <HeimdallModuleLoader
        compact
        label={label}
        detail={error ? "// SLICE FAILED — CHROME REMAINS LIVE" : "// LOADING IN-FRAME SLICE"}
      />
      {error && (
        <div className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] p-3 flex flex-wrap items-center justify-between gap-2">
          <span
            className={`${
              compactError ? "text-[0.6875rem] break-words" : "text-xs"
            } font-semibold uppercase text-[var(--signal-crimson)]`}
          >
            ERR // {error}
          </span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="action-cell action-cell--volt tap-dense px-3 py-1.5 text-[0.6875rem] font-bold"
            >
              RETRY SLICE -&gt;
            </button>
          )}
        </div>
      )}
    </div>
  );
}

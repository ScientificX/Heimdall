"use client";

import React, { useRef } from "react";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { SliceFrameLoader } from "@/components/ui/SliceFrameLoader";
import { useDialogSurface } from "@/hooks/useDialogSurface";

/**
 * @module components/mobile/shell/MobileArchivedLoadingSheet
 *
 * OWNS:
 *   Fallback bottom sheet rendered while URL-routed `?archived=1` waits for the
 *   full `/api/state` slice on mobile.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx`
 *   - Siblings: `DialogSurface`, `SliceFrameLoader`, `ArchivedQueuePanel`
 *
 * INVARIANTS & TRAPS:
 *   - Intentionally omits the `history` flag on `useDialogSurface` because `?archived=1` already owns the browser history entry.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Back button pops two entries when opening `?archived=1` -> ensure `history` stays omitted
 */
export function MobileArchivedLoadingSheet({
  error,
  onRetry,
  onClose,
}: {
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: true,
    onClose,
    initialFocusRef: closeRef,
  });

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/78"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-archived-loading-title"
          className="w-full max-h-[70dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-archived-loading-title" className="dymo-punch">
              SYS.ARCHIVES // LOADING
            </span>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>
          <div className="p-3">
            <SliceFrameLoader
              compactError
              label="LOADING ARCHIVED COMBINATIONS"
              error={error}
              onRetry={onRetry}
            />
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

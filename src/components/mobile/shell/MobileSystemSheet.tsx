"use client";

import React, { useRef } from "react";
import Link from "next/link";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { HeimdallTheme } from "@/hooks/useHeimdallTheme";

/**
 * @module components/mobile/shell/MobileSystemSheet
 *
 * OWNS:
 *   Top-right `SYS` drawer hosting occasional pipeline/admin surfaces
 *   (`QUEUES`, `30S CALIBRATOR`, `SETTINGS`, `ADMIN`), Wardrobe `SCOPE` toggles,
 *   appearance theme switcher, and sign out.
 *
 * COLLABORATORS:
 *   - Upstream: `MobileWorkspace.tsx` (dynamically imported)
 *   - Siblings: `DialogSurface`, `useDialogSurface` (`history: true`)
 *
 * INVARIANTS & TRAPS:
 *   - Must retain `history: true` and `id="mobile-menu-title"` for Back-to-close and `mobile-layout.mjs`.
 *   - Opening Taste Calibrator from here must go through `transitionMobileDialog()` in `MobileWorkspace` so `popstate` unwinds cleanly.
 *   - Route `<Link href="/admin" replace>` must call `dismissForNavigation()` before `onClose()` so `useDialogSurface` cleanup does not call `window.history.back()` and abort the Next.js transition.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Queue/calibration count badge incorrect -> props passed by `MobileWorkspace.tsx`
 *   - Android Back closes wrong overlay -> `useDialogSurface({ history: true })`
 *   - Admin link closes sheet without loading `/admin` -> `dismissForNavigation()` on `<Link href="/admin">`
 */

export interface MobileSystemSheetProps {
  open: boolean;
  onClose: () => void;
  theme: HeimdallTheme;
  onToggleTheme: () => void;
  isAdmin: boolean;
  onOpenQueues: () => void;
  onOpenConfig: () => void;
  onOpenCalibrator: () => void;
  onSignOut: () => void;
  includeIncomingOrders: boolean;
  wishlistPreview: boolean;
  onToggleIncomingOrders: () => void;
  onToggleWishlistPreview: () => void;
  displayName: string;
  role: string;
  garmentCount: number;
  lookbookCount: number;
  bakeQueueCount: number;
  archivedCount: number;
  retagCount: number;
  activeLaneLabel: string;
  isTasteCalibrated: boolean;
}

const ROW =
  "w-full min-h-[50px] px-3 py-2 flex items-center justify-between gap-3 text-left border-b border-[var(--border-grid)] bg-[var(--bg-panel)] hover:bg-[var(--bg-recessed)]";

function SysValue({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "volt" | "crimson" | "orange";
}) {
  return (
    <span
      className={`shrink-0 border border-[var(--border-strong)] px-2 py-0.5 text-[0.6875rem] font-bold uppercase tracking-[0.04em] tabular-nums ${
        tone === "volt"
          ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
          : tone === "orange"
            ? "bg-[var(--signal-orange)] text-[#090A0D] border-[#090A0D]"
            : tone === "crimson"
              ? "text-[var(--signal-crimson)] border-[var(--signal-crimson)]"
              : "bg-[var(--bg-panel)] text-[var(--ink-primary)]"
      }`}
    >
      {children}
    </span>
  );
}

export function MobileSystemSheet({
  open,
  onClose,
  theme,
  onToggleTheme,
  isAdmin,
  onOpenQueues,
  onOpenConfig,
  onOpenCalibrator,
  onSignOut,
  includeIncomingOrders,
  wishlistPreview,
  onToggleIncomingOrders,
  onToggleWishlistPreview,
  displayName,
  role,
  garmentCount,
  lookbookCount,
  bakeQueueCount,
  archivedCount,
  retagCount,
  activeLaneLabel,
  isTasteCalibrated,
}: MobileSystemSheetProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef, dismissForNavigation } = useDialogSurface<HTMLDivElement>({
    open,
    onClose,
    initialFocusRef: closeButtonRef,
    history: true,
  });

  if (!open) return null;

  const totalQueueCount = bakeQueueCount + archivedCount + retagCount;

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
          aria-labelledby="mobile-menu-title"
          className="w-full max-h-[90dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          {/* === [1] Sheet Header Bar === */}
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-menu-title" className="dymo-punch">
              SYS.MENU // PIPELINES &amp; CONTROLS
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close mobile system menu"
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {/* === [2] Tenant Identity & Wardrobe Summary Strip === */}
            <div className="px-3 py-2 border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] flex flex-wrap items-center justify-between gap-1.5 text-[0.6875rem] uppercase tracking-[0.05em]">
              <span className="font-semibold">
                {displayName} // {role}
              </span>
              <span className="text-[var(--ink-secondary)] tabular-nums">
                {garmentCount} PCS · {lookbookCount} LB
              </span>
            </div>

            {/* === [3] Pipelines, Scope Switches, Theme, Settings & Sign Out === */}
            <div className="flex flex-col">
              <button
                type="button"
                onClick={onOpenQueues}
                data-mobile-sys-queues=""
                className={ROW}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [01] QUEUES &amp; PIPELINE HUB
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5 tabular-nums">
                    BAKE {bakeQueueCount} · ARCH {archivedCount} · RETAG {retagCount}
                  </span>
                </span>
                <SysValue tone={bakeQueueCount > 0 || retagCount > 0 ? "volt" : undefined}>
                  {totalQueueCount > 0 ? `${totalQueueCount} ->` : "OPEN ->"}
                </SysValue>
              </button>

              <button type="button" onClick={onOpenCalibrator} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [02] 30S TASTE CALIBRATOR
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    Active lane: {activeLaneLabel}
                  </span>
                </span>
                <SysValue tone={!isTasteCalibrated ? "volt" : undefined}>
                  {!isTasteCalibrated ? "INIT ->" : "RUN ->"}
                </SysValue>
              </button>

              <button
                type="button"
                aria-pressed={includeIncomingOrders}
                onClick={onToggleIncomingOrders}
                className={ROW}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [03] SCOPE // INCOMING ORDERS
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    Include incoming wardrobe orders in recommendations
                  </span>
                </span>
                <SysValue tone={includeIncomingOrders ? "volt" : undefined}>
                  {includeIncomingOrders ? "ON" : "OFF"}
                </SysValue>
              </button>

              <button
                type="button"
                aria-pressed={wishlistPreview}
                onClick={onToggleWishlistPreview}
                className={ROW}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [04] SCOPE // WISHLIST PREVIEW
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    Preview prospective wardrobe pieces
                  </span>
                </span>
                <SysValue tone={wishlistPreview ? "volt" : undefined}>
                  {wishlistPreview ? "ON" : "OFF"}
                </SysValue>
              </button>

              <button type="button" onClick={onToggleTheme} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [05] APPEARANCE THEME
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    {theme === "light" ? "Archival Xerox Light" : "Anodized Obsidian Dark"}
                  </span>
                </span>
                <SysValue>{theme === "light" ? "[DRK]" : "[LGT]"}</SysValue>
              </button>

              <button type="button" onClick={onOpenConfig} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [06] SETTINGS / CONFIG.JSON
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    Profile, gateway, integrations &amp; schedule
                  </span>
                </span>
                <SysValue>-&gt;</SysValue>
              </button>

              {isAdmin && (
                <Link
                  href="/admin"
                  replace
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    dismissForNavigation();
                    onClose();
                  }}
                  className={ROW}
                >
                  <span className="min-w-0">
                    <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                      [07] ADMIN CONSOLE
                    </span>
                    <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                      Users, invites, quotas &amp; the job queue
                    </span>
                  </span>
                  <SysValue>-&gt;</SysValue>
                </Link>
              )}

              <button
                type="button"
                onClick={onSignOut}
                className={`${ROW} border-b-0 text-[var(--signal-crimson)]`}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [{isAdmin ? "08" : "07"}] SIGN OUT
                  </span>
                  <span className="block text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5">
                    End this session
                  </span>
                </span>
                <SysValue tone="crimson">[OUT]</SysValue>
              </button>
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

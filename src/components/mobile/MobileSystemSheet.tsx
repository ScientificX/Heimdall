"use client";

import React, { useRef } from "react";
import Link from "next/link";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { HeimdallTheme } from "@/hooks/useHeimdallTheme";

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

/**
 * HD-047 — Top-right `SYS` drawer (`<768px`).
 *
 * Houses occasional pipeline & governance surfaces (`QUEUES`, `30S CALIBRATOR`,
 * `SETTINGS`, `ADMIN`), Wardrobe `SCOPE` switches, `THEME`, and `SIGN OUT` so
 * the primary bottom bar stays focused on the 4 daily tasks.
 */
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
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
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
            <div className="px-3 py-2 border-b border-[var(--border-grid)] bg-[var(--bg-recessed)] flex flex-wrap items-center justify-between gap-1.5 text-[0.6875rem] uppercase tracking-[0.05em]">
              <span className="font-semibold">
                {displayName} // {role}
              </span>
              <span className="text-[var(--ink-secondary)] tabular-nums">
                {garmentCount} PCS · {lookbookCount} LB
              </span>
            </div>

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
                <Link href="/admin" onClick={onClose} className={ROW}>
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

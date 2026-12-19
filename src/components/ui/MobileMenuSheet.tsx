"use client";

import React, { useRef } from "react";
import Link from "next/link";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { HeimdallTheme } from "@/hooks/useHeimdallTheme";

interface MobileMenuSheetProps {
  open: boolean;
  onClose: () => void;
  theme: HeimdallTheme;
  onToggleTheme: () => void;
  isAdmin: boolean;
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
}

const ROW =
  "w-full min-h-[52px] px-3 py-2.5 flex items-center justify-between gap-3 text-left border-b border-[var(--border-grid)] bg-[var(--bg-panel)] hover:bg-[var(--bg-recessed)]";

function MenuValue({ children, tone }: { children: React.ReactNode; tone?: "volt" | "crimson" }) {
  return (
    <span
      className={`shrink-0 border border-[var(--border-strong)] px-1.5 py-0.5 text-[0.6875rem] font-bold uppercase tracking-[0.04em] ${
        tone === "volt"
          ? "bg-[var(--signal-volt)] text-[#090A0D]"
          : tone === "crimson"
            ? "text-[var(--signal-crimson)]"
            : "bg-[var(--bg-panel)] text-[var(--ink-primary)]"
      }`}
    >
      {children}
    </span>
  );
}

/**
 * HD-040 — below `sm`, the header's utility cluster lives here so the 320px
 * header only has brand + weather + a 44px MENU control. Uses the shared
 * DialogSurface contract (focus trap, inert shell, scroll lock, Back close).
 */
export function MobileMenuSheet({
  open,
  onClose,
  theme,
  onToggleTheme,
  isAdmin,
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
}: MobileMenuSheetProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open,
    onClose,
    initialFocusRef: closeButtonRef,
    history: true,
  });

  if (!open) return null;

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex items-end justify-center bg-[#090A0D]/80"
        onClick={onClose}
      >
        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-menu-title"
          className="w-full max-h-[92dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-menu-title" className="dymo-punch">
              SYS.MENU // MOBILE UTILITIES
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
                aria-pressed={includeIncomingOrders}
                onClick={onToggleIncomingOrders}
                className={ROW}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [01] SCOPE // INCOMING ORDERS
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    Include incoming wardrobe orders in recommendations
                  </span>
                </span>
                <MenuValue tone={includeIncomingOrders ? "volt" : undefined}>
                  {includeIncomingOrders ? "ON" : "OFF"}
                </MenuValue>
              </button>

              <button
                type="button"
                aria-pressed={wishlistPreview}
                onClick={onToggleWishlistPreview}
                className={ROW}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [02] SCOPE // WISHLIST TROUSERS
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    Preview straight mid-grey flannels &amp; stone chinos
                  </span>
                </span>
                <MenuValue tone={wishlistPreview ? "volt" : undefined}>
                  {wishlistPreview ? "ON" : "OFF"}
                </MenuValue>
              </button>

              <button type="button" onClick={onToggleTheme} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [03] THEME
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    {theme === "light" ? "Archival Xerox Light" : "Anodized Obsidian Dark"}
                  </span>
                </span>
                <MenuValue>{theme === "light" ? "[DRK]" : "[LGT]"}</MenuValue>
              </button>

              <button type="button" onClick={onOpenCalibrator} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [04] 30S TASTE CALIBRATOR
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    Apples-to-apples looks in the active lane
                  </span>
                </span>
                <MenuValue>RUN -&gt;</MenuValue>
              </button>

              {isAdmin && (
                <Link href="/admin" onClick={onClose} className={ROW}>
                  <span className="min-w-0">
                    <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                      [05] ADMIN CONSOLE
                    </span>
                    <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                      Users, invites, quotas &amp; the job queue
                    </span>
                  </span>
                  <MenuValue>-&gt;</MenuValue>
                </Link>
              )}

              <button type="button" onClick={onOpenConfig} className={ROW}>
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [06] SETTINGS / CONFIG.JSON
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    Profile, gateway, integrations &amp; schedule
                  </span>
                </span>
                <MenuValue>-&gt;</MenuValue>
              </button>

              <button
                type="button"
                onClick={onSignOut}
                className={`${ROW} border-b-0 text-[var(--signal-crimson)]`}
              >
                <span className="min-w-0">
                  <span className="block text-[0.6875rem] font-bold uppercase tracking-[0.05em]">
                    [07] SIGN OUT
                  </span>
                  <span className="block text-[0.625rem] text-[var(--ink-secondary)] mt-0.5">
                    End this session
                  </span>
                </span>
                <MenuValue tone="crimson">[OUT]</MenuValue>
              </button>
            </div>
          </div>

          <div className="shrink-0 px-3 py-2 border-t border-[var(--border-grid)] text-[0.625rem] uppercase tracking-[0.05em] text-[var(--ink-secondary)]">
            TAP OUTSIDE OR PRESS BACK TO CLOSE
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

"use client";

import React, { useEffect, useRef, useState } from "react";
import type { DayMode } from "@/types";
import type { ActiveTab } from "@/shared/url-router";

const DETENT_FRAMES = ["|", "/", "-", "\\"] as const;

export function useDetentGlyph(active: boolean, intervalMs = 140): string {
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (!active) {
      setIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setIdx((prev) => (prev + 1) % DETENT_FRAMES.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);

  return active ? DETENT_FRAMES[idx] : "|";
}

/* ==========================================================================
   TIER 2 — NON-BLOCKING WORKSPACE SPROCKET RAIL & TOOLBAR DETENT
   ========================================================================== */

export interface HeimdallSyncRailProps {
  active: boolean;
  tone?: "cyan" | "volt" | "orange";
  className?: string;
}

export function HeimdallSyncRail({
  active,
  tone = "cyan",
  className = "",
}: HeimdallSyncRailProps) {
  if (!active) return null;
  const toneClass =
    tone === "volt"
      ? "sync-rail--volt"
      : tone === "orange"
        ? "sync-rail--orange"
        : "";
  return (
    <div
      role="progressbar"
      aria-label="Syncing telemetry"
      aria-busy="true"
      className={`sync-rail ${toneClass} ${className}`.trim()}
    />
  );
}

export interface HeimdallSyncBadgeProps {
  active: boolean;
  label?: string;
  tone?: "cyan" | "volt" | "orange";
  className?: string;
}

export function HeimdallSyncBadge({
  active,
  label = "SCORING",
  tone = "cyan",
  className = "",
}: HeimdallSyncBadgeProps) {
  const glyph = useDetentGlyph(active, 120);
  if (!active) return null;

  const toneStyle =
    tone === "volt"
      ? "bg-[var(--signal-volt)] text-[#090A0D]"
      : tone === "orange"
        ? "bg-[var(--signal-orange)] text-[#090A0D]"
        : "bg-[var(--signal-cyan)] text-[var(--ink-on-cyan)]";

  return (
    <span
      role="status"
      aria-live="polite"
      className={`px-2 py-1 text-[0.625rem] font-bold uppercase border border-[#090A0D] tabular-nums whitespace-nowrap inline-flex items-center gap-1 ${toneStyle} ${className}`.trim()}
    >
      <span>[{label} //</span>
      <span className="inline-block w-[1ch] text-center">{glyph}]</span>
    </span>
  );
}

/* ==========================================================================
   TIER 3 — LOCAL MODULE CHAMBER LOADER (SCOPED TO ONE PANEL / MODAL)
   ========================================================================== */

export interface HeimdallModuleLoaderProps {
  label: string;
  detail?: string;
  compact?: boolean;
  className?: string;
}

export function HeimdallModuleLoader({
  label,
  detail,
  compact = false,
  className = "",
}: HeimdallModuleLoaderProps) {
  const glyph = useDetentGlyph(true, 140);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`chamber-halftone border border-[var(--border-grid)] reg-mark ${
        compact ? "p-3.5 sm:p-4" : "p-5 sm:p-6"
      } text-left space-y-2 ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pr-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1 shrink-0" aria-hidden="true">
            <span className="detent-cell" />
            <span className="detent-cell" />
            <span className="detent-cell" />
            <span className="detent-cell" />
          </div>
          <span className="text-[0.6875rem] sm:text-xs font-bold uppercase tracking-[0.08em] text-[var(--ink-primary)] truncate">
            {label}
          </span>
        </div>
        <span className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)] tabular-nums shrink-0">
          [CHAMBER // {glyph}]
        </span>
      </div>
      {detail && (
        <p className="text-[0.625rem] sm:text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)]">
          // {detail}
        </p>
      )}
    </div>
  );
}

/* ==========================================================================
   TIER 4 — INLINE BUTTON DETENT & SINGLE-FRAME DARKROOM SCANNER
   ========================================================================== */

export interface HeimdallActionBusyProps {
  label: string;
  tone?: "volt" | "orange" | "cyan";
  className?: string;
}

export function HeimdallActionBusy({
  label,
  tone: _tone = "volt",
  className = "",
}: HeimdallActionBusyProps) {
  const glyph = useDetentGlyph(true, 130);
  return (
    <span
      className={`inline-flex items-center gap-1 tabular-nums whitespace-nowrap uppercase ${className}`.trim()}
    >
      <span>[{label}</span>
      <span className="inline-block w-[1ch] text-center">{glyph}]</span>
    </span>
  );
}

export interface HeimdallFrameScannerProps {
  active: boolean;
  mode?: "render" | "bake";
  label?: string;
}

export function HeimdallFrameScanner({
  active,
  mode = "render",
  label,
}: HeimdallFrameScannerProps) {
  const glyph = useDetentGlyph(active, 130);
  if (!active) return null;

  const isBake = mode === "bake";
  const textLabel = label || (isBake ? "BAKING IN AG" : "EXPOSING 1:1");

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="absolute inset-0 z-20 pointer-events-none bg-[#090A0D]/55 border border-[#090A0D] flex flex-col justify-between overflow-hidden"
    >
      <div
        className={`scan-aperture-bar ${isBake ? "scan-aperture-bar--orange" : ""}`.trim()}
      />
      <div className="px-2 py-1.5 flex items-center justify-between gap-2 text-[0.5625rem] font-bold uppercase tracking-[0.1em] text-[#F2F4F0]">
        <span className="bg-[#090A0D] px-1.5 py-0.5 border border-[#3B414F]">
          + DARKROOM // {isBake ? "QUEUE" : "DIRECT"}
        </span>
        <span className="bg-[#090A0D] px-1.5 py-0.5 border border-[#3B414F] tabular-nums">
          SCAN [{glyph}]
        </span>
      </div>
      <div className="p-2 flex items-center justify-between gap-2">
        <span
          className={`vinyl-sticker text-[0.625rem] ${isBake ? "vinyl-sticker--orange" : ""}`.trim()}
        >
          [{textLabel} // {glyph}]
        </span>
      </div>
    </div>
  );
}

/* ==========================================================================
   BOTTOM-RIGHT THERMAL DISPATCH COMPLETION DOCK
   ========================================================================== */

export type CompletionTone = "done" | "queued" | "warn" | "fault";

export interface CompletionTicket {
  id: string;
  tone: CompletionTone;
  category?: string;
  message: string;
  detail?: string;
  durationMs?: number;
  ttlMs?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

const TONE_META: Record<
  CompletionTone,
  {
    stamp: string;
    stickerClass: string;
    railClass: string;
    barClass: string;
    defaultTtlMs: number;
  }
> = {
  done: {
    stamp: "[DONE]",
    stickerClass: "",
    railClass: "bg-[var(--signal-volt)]",
    barClass: "bg-[var(--signal-volt)]",
    defaultTtlMs: 3800,
  },
  queued: {
    stamp: "[QUEUED]",
    stickerClass: "vinyl-sticker--cyan",
    railClass: "bg-[var(--signal-cyan)]",
    barClass: "bg-[var(--signal-cyan)]",
    defaultTtlMs: 4500,
  },
  warn: {
    stamp: "[WARN]",
    stickerClass: "vinyl-sticker--orange",
    railClass: "bg-[var(--signal-orange)]",
    barClass: "bg-[var(--signal-orange)]",
    defaultTtlMs: 5500,
  },
  fault: {
    stamp: "[FAULT]",
    stickerClass: "vinyl-sticker--crimson",
    railClass: "bg-[var(--signal-crimson)]",
    barClass: "bg-[var(--signal-crimson)]",
    defaultTtlMs: 7000,
  },
};

function CompletionTicketCard({
  ticket,
  onDismiss,
}: {
  ticket: CompletionTicket;
  onDismiss: (id: string) => void;
}) {
  const meta = TONE_META[ticket.tone];
  const hasActions = Boolean(ticket.actionLabel && ticket.onAction);
  const ttlMs =
    ticket.ttlMs ?? (hasActions ? Math.max(meta.defaultTtlMs, 6000) : meta.defaultTtlMs);
  const [hovered, setHovered] = useState(false);

  // Fallback dismissal timer when OS reduced-motion disables the stepped TTL bar animation
  useEffect(() => {
    if (hovered || typeof window === "undefined") return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) return;
    const timer = window.setTimeout(() => onDismiss(ticket.id), ttlMs);
    return () => window.clearTimeout(timer);
  }, [hovered, onDismiss, ticket.id, ttlMs]);

  const elapsedLabel =
    typeof ticket.durationMs === "number" && Number.isFinite(ticket.durationMs)
      ? `T+${(ticket.durationMs / 1000).toFixed(1)}S`
      : null;

  return (
    <div
      role={ticket.tone === "fault" ? "alert" : "status"}
      aria-live={ticket.tone === "fault" ? "assertive" : "polite"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="pointer-events-auto completion-ticket flex items-stretch"
    >
      {/* Left 4px Material Tone Rail */}
      <div
        aria-hidden="true"
        className={`w-1.5 shrink-0 border-r border-[#090A0D] ${meta.railClass}`}
      />

      {/* Seam-Breaking Die-Cut Stamp */}
      <span className={`vinyl-sticker vinyl-sticker--seam text-[0.625rem] ${meta.stickerClass}`.trim()}>
        {meta.stamp}
      </span>

      <div className="min-w-0 flex-1 flex flex-col">
        {/* Top Metadata Strip */}
        <div className="bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] px-2.5 py-1 pr-20 flex items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
          <span className="font-bold text-[var(--ink-primary)] truncate">
            [{ticket.category || "SYS"}]
          </span>
          {elapsedLabel && (
            <span className="tabular-nums shrink-0">{elapsedLabel}</span>
          )}
        </div>

        {/* Flush-Left Body + Non-Overlapping Dismiss Cell */}
        <div className="px-3 py-2.5 flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-[0.04em] text-[var(--ink-primary)] leading-snug break-words">
              {ticket.message}
            </div>
            {ticket.detail && (
              <div className="text-[0.625rem] uppercase tracking-[0.04em] text-[var(--ink-secondary)] break-words">
                // {ticket.detail}
              </div>
            )}

            {(ticket.actionLabel || ticket.secondaryLabel) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {ticket.actionLabel && ticket.onAction && (
                  <button
                    type="button"
                    onClick={() => {
                      const fn = ticket.onAction;
                      onDismiss(ticket.id);
                      fn?.();
                    }}
                    className="vinyl-sticker px-2 py-0.5 text-[0.625rem] font-bold uppercase shrink-0"
                  >
                    {ticket.actionLabel}
                  </button>
                )}
                {ticket.secondaryLabel && ticket.onSecondary && (
                  <button
                    type="button"
                    onClick={() => {
                      const fn = ticket.onSecondary;
                      onDismiss(ticket.id);
                      fn?.();
                    }}
                    className="action-cell px-2 py-0.5 text-[0.625rem] uppercase shrink-0"
                  >
                    {ticket.secondaryLabel}
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => onDismiss(ticket.id)}
            aria-label="Dismiss notification"
            title="Dismiss"
            className="shrink-0 px-1.5 py-0.5 border border-[var(--border-grid)] text-[0.625rem] font-bold uppercase text-[var(--ink-secondary)] hover:bg-[#090A0D] hover:text-[#F2F4F0] hover:border-[#090A0D]"
          >
            [X]
          </button>
        </div>

        {/* Bottom Stepped Mechanical TTL Countdown Strip */}
        <div className="border-t border-[#090A0D] bg-[var(--bg-recessed)] overflow-hidden">
          <div
            onAnimationEnd={() => onDismiss(ticket.id)}
            style={{ animationDuration: `${ttlMs}ms` }}
            className={`completion-ticket__ttl ${meta.barClass}`}
          />
        </div>
      </div>
    </div>
  );
}

export interface HeimdallCompletionDockProps {
  tickets: CompletionTicket[];
  onDismiss: (id: string) => void;
  bottomOffsetClass?: string;
}

export function HeimdallCompletionDock({
  tickets,
  onDismiss,
  bottomOffsetClass = "mobile-dock-offset",
}: HeimdallCompletionDockProps) {
  if (tickets.length === 0) return null;
  const visible = tickets.slice(-3);

  return (
    <div
      aria-label="Task completions and status dispatches"
      className={`fixed ${bottomOffsetClass} right-2 sm:right-5 z-50 flex flex-col gap-3.5 w-[min(360px,calc(100vw-1rem))] pointer-events-none`}
    >
      {visible.map((ticket) => (
        <CompletionTicketCard
          key={ticket.id}
          ticket={ticket}
          onDismiss={onDismiss}
        />
      ))}
    </div>
  );
}

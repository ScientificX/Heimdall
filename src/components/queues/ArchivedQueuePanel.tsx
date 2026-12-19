"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import type { ArchivedCombination, DayMode, Garment } from "@/types";

interface ArchivedQueuePanelProps {
  items: ArchivedCombination[];
  garmentsById: Map<string, Garment>;
  studioCutoutDefault: boolean;
  variant: "drawer" | "panel";
  fullHeight?: boolean;
  onClose?: () => void;
  onOpenFullHub?: () => void;
  onRestore: (signatureHash: string) => Promise<void>;
  onRestoreAll: () => Promise<void>;
  onUpdateReason: (signatureHash: string, reason: string) => Promise<void>;
}

const MODE_LABELS: Record<DayMode, string> = {
  office_smart: "SMART OFFICE",
  zero_iron_rush: "ZERO-IRON RUSH",
  sharp_tailoring: "SHARP TAILORING",
  casual_weekend: "CASUAL WEEKEND",
  evening_drinks: "EVENING DRINKS",
};

const QUICK_REASONS = ["Color clash", "Fit / Hem", "Not my vibe", "Duplicate"];

export function ArchivedQueuePanel({
  items,
  garmentsById,
  studioCutoutDefault,
  variant,
  fullHeight = false,
  onClose,
  onOpenFullHub,
  onRestore,
  onRestoreAll,
  onUpdateReason,
}: ArchivedQueuePanelProps) {
  const { openLightbox } = useImageLightbox();
  const { surfaceRef } = useDialogSurface<HTMLElement>({
    open: variant === "drawer",
    onClose: onClose ?? (() => {}),
  });
  const [query, setQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<"all" | DayMode>("all");
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [reasonDrafts, setReasonDrafts] = useState<Record<string, string>>({});
  const [savedHash, setSavedHash] = useState<string | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (modeFilter !== "all" && item.dayMode !== modeFilter) return false;
      if (!q) return true;
      const pieces = item.garmentIds
        .map((id) => garmentsById.get(id)?.name ?? "")
        .join(" ")
        .toLowerCase();
      return (
        item.title.toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q) ||
        item.signatureHash.toLowerCase().includes(q) ||
        pieces.includes(q)
      );
    });
  }, [items, query, modeFilter, garmentsById]);

  async function handleSaveReason(item: ArchivedCombination, reasonText?: string) {
    if (busyHash !== null) return;
    const val = (reasonText ?? reasonDrafts[item.signatureHash] ?? item.reason).trim();
    setBusyHash(item.signatureHash);
    try {
      await onUpdateReason(item.signatureHash, val);
      setReasonDrafts((prev) => ({ ...prev, [item.signatureHash]: val }));
      setSavedHash(item.signatureHash);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        setSavedHash((cur) => (cur === item.signatureHash ? null : cur));
      }, 1500);
    } finally {
      setBusyHash(null);
    }
  }

  async function handleRestore(signatureHash: string) {
    if (busyHash !== null) return;
    setBusyHash(signatureHash);
    try {
      await onRestore(signatureHash);
      setReasonDrafts((prev) => {
        if (!(signatureHash in prev)) return prev;
        const copy = { ...prev };
        delete copy[signatureHash];
        return copy;
      });
    } finally {
      setBusyHash(null);
    }
  }

  async function handleRestoreAll() {
    if (busyHash !== null) return;
    setBusyHash("__all__");
    try {
      await onRestoreAll();
      setReasonDrafts({});
      setConfirmClearAll(false);
    } finally {
      setBusyHash(null);
    }
  }

  const content = (
    <div
      className={`flex flex-col min-w-0 max-w-full bg-[var(--bg-canvas)] ${
        variant === "drawer" ? "h-full" : fullHeight ? "min-h-[520px]" : ""
      }`}
    >
      {/* Header Cap & Actions */}
      <div className={`chrome-cap-strip ${variant !== "drawer" ? "pr-28 sm:pr-36" : ""}`.trim()}>
        <span className="dymo-punch truncate">SYS.ARCHIVE // NEVER SHOW SIGNATURES</span>
        {variant === "drawer" && (
          <span className="vinyl-sticker vinyl-sticker--crimson">[{items.length} BLOCKED]</span>
        )}
      </div>

      <div className="p-3 sm:p-4 border-b border-[var(--border-grid)] bg-[var(--bg-panel)] space-y-3 min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-display text-xl font-bold uppercase tracking-[0.04em] text-[var(--ink-primary)]">
              ARCHIVED COMBINATIONS ({items.length})
            </h2>
            <p className="text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] mt-0.5">
              PERMANENTLY EXCLUDED BY EXACT HASH + SEMANTIC TWIN // ZERO SURFACE RISK
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenFullHub && variant === "drawer" && (
              <button
                type="button"
                onClick={onOpenFullHub}
                className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
              >
                OPEN HUB -&gt;
              </button>
            )}
            {onClose && variant === "drawer" && (
              <button
                type="button"
                onClick={onClose}
                className="action-cell action-cell--crimson py-1.5 px-2.5 text-[0.6875rem]"
              >
                CLOSE [X]
              </button>
            )}
          </div>
        </div>

        {/* Search + Filter + Restore All Row */}
        <div className="flex flex-col sm:flex-row gap-2 min-w-0">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="SEARCH TITLE, PIECE, REASON, HASH..."
            className="telemetry-input flex-1 min-w-0 px-2.5 py-1.5 text-xs uppercase"
          />
          <select
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value as "all" | DayMode)}
            className="telemetry-input min-w-0 px-2.5 py-1.5 text-xs uppercase"
          >
            <option value="all">ALL MODES ({items.length})</option>
            {(Object.keys(MODE_LABELS) as DayMode[]).map((m) => (
              <option key={m} value={m}>
                {MODE_LABELS[m]}
              </option>
            ))}
          </select>
          {items.length > 0 &&
            (confirmClearAll ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyHash !== null}
                  onClick={handleRestoreAll}
                  className="action-cell action-cell--crimson py-1.5 px-2.5 text-[0.6875rem]"
                >
                  {busyHash === "__all__" ? (
                    <HeimdallActionBusy label="RESTORING" tone="volt" />
                  ) : (
                    "CONFIRM RESTORE ALL [!]"
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(false)}
                  className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
                >
                  CANCEL
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearAll(true)}
                className="action-cell py-1.5 px-2.5 text-[0.6875rem]"
              >
                RESTORE ALL
              </button>
            ))}
        </div>
      </div>

      {/* Body Matrix */}
      <div className="flex-1 overflow-y-auto p-3 sm:p-4">
        {filtered.length === 0 ? (
          <div className="chamber-halftone p-6 text-center">
            <div className="text-xs font-semibold uppercase tracking-[0.1em] text-[var(--ink-secondary)]">
              {items.length === 0
                ? "ZERO ARCHIVED SIGNATURES // ALL COMBINATIONS ACTIVE"
                : "ZERO ARCHIVED ITEMS MATCH FILTER"}
            </div>
          </div>
        ) : (
          <div
            className={
              variant === "drawer"
                ? "space-y-3"
                : "grid grid-cols-1 lg:grid-cols-2 gap-3"
            }
          >
            {filtered.map((item) => {
              const draft = reasonDrafts[item.signatureHash] ?? item.reason;
              const dirty = draft.trim() !== item.reason.trim();
              const isBusy = busyHash === "__all__" || busyHash === item.signatureHash;
              const resolvedGarments = item.garmentIds
                .map((id) => garmentsById.get(id))
                .filter((g): g is Garment => Boolean(g));

              return (
                <article
                  key={item.signatureHash}
                  className="swiss-grid"
                >
                  <div className="swiss-cell swiss-cell--panel p-3 sm:p-4">
                    <div className="flex flex-col sm:flex-row gap-3">
                      {/* Thumbnail Preview: Lookbook or Composite Grid */}
                      <div className="w-full sm:w-24 shrink-0 flex sm:flex-col gap-1.5">
                        {item.lookbookImage ? (
                          <button
                            type="button"
                            onClick={() =>
                              openLightbox({
                                src: item.lookbookImage!,
                                alt: item.title,
                                title: item.title,
                                subtitle: `ARCHIVED · ${MODE_LABELS[item.dayMode] ?? item.dayMode}${item.reason ? ` · ${item.reason}` : ""}`,
                                badge: "SYS.ARCHIVE // LOOKBOOK INSPECT",
                                surface: "dark",
                              })
                            }
                            className="w-24 aspect-[3/4] border border-[var(--border-strong)] bg-[#090A0D] overflow-hidden shrink-0 cursor-zoom-in hover:border-[var(--ink-primary)]"
                          >
                            <img
                              src={item.lookbookImage}
                              alt={item.title}
                              className="w-full h-full object-cover object-top"
                            />
                          </button>
                        ) : (
                          <div className="w-24 aspect-square grid grid-cols-2 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-grid)] shrink-0">
                          {resolvedGarments.slice(0, 4).map((g) => {
                            const pieceSrc = studioCutoutDefault
                              ? g.cutoutImage || g.cardImage
                              : g.cardImage || g.cutoutImage;
                            return (
                              <button
                                key={g.id}
                                type="button"
                                onClick={() =>
                                  openLightbox({
                                    src: pieceSrc,
                                    alt: g.name,
                                    title: g.name,
                                    subtitle: `ARCHIVED COMBO PIECE · ${item.title}`,
                                    badge: "SYS.ARCHIVE // SPECIMEN",
                                    surface: studioCutoutDefault ? "light" : "dark",
                                  })
                                }
                                className="specimen-well border-0 flex items-center justify-center overflow-hidden p-0.5 cursor-zoom-in hover:bg-[#DFDDD5]"
                              >
                                <img
                                  src={pieceSrc}
                                  alt={g.name}
                                  className={`w-full h-full object-contain ${
                                    studioCutoutDefault ? "cutout-multiply" : ""
                                  }`}
                                />
                              </button>
                            );
                          })}
                        </div>
                      )}
                      <div className="text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-muted)] tabular-nums">
                        <div>{item.signatureHash.slice(0, 10)}</div>
                        <div>{new Date(item.archivedAt).toLocaleDateString()}</div>
                      </div>
                    </div>

                    {/* Metadata + Reason Editor */}
                    <div className="flex-1 min-w-0 space-y-2.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 mb-1">
                            <span className="bg-[var(--signal-crimson-tint)] border border-[var(--signal-crimson)] px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--signal-crimson)]">
                              ARCHIVED
                            </span>
                            <span className="border border-[var(--border-grid)] px-1.5 py-0.5 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                              {MODE_LABELS[item.dayMode] ?? item.dayMode}
                            </span>
                          </div>
                          <h3 className="font-editorial font-normal text-lg text-[var(--ink-primary)] leading-snug">
                            {item.title}
                          </h3>
                        </div>

                        <button
                          type="button"
                          disabled={busyHash !== null}
                          onClick={() => handleRestore(item.signatureHash)}
                          className="action-cell action-cell--volt chrome-frame py-1 px-2.5 text-[0.625rem] shrink-0"
                        >
                          {isBusy ? <HeimdallActionBusy label="RESTORING" tone="volt" /> : "RESTORE ->"}
                        </button>
                      </div>

                      {/* Garment Piece Pills */}
                      <div className="flex flex-wrap gap-1">
                        {resolvedGarments.map((g) => (
                          <span
                            key={g.id}
                            className="border border-[var(--border-grid)] bg-[var(--bg-recessed)] px-2 py-0.5 text-[0.625rem] uppercase tracking-[0.04em] text-[var(--ink-secondary)]"
                          >
                            {g.name}
                          </span>
                        ))}
                      </div>

                      {/* Reason Note + Quick Chips */}
                      <div className="pt-2 border-t border-[var(--border-grid)] space-y-2">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-muted)] mr-1">
                            NOTE TAGS:
                          </span>
                          {QUICK_REASONS.map((r) => {
                            const selected = item.reason.toLowerCase() === r.toLowerCase();
                            return (
                              <button
                                key={r}
                                type="button"
                                aria-selected={selected}
                                disabled={busyHash !== null}
                                onClick={() => handleSaveReason(item, r)}
                                className="tab-secondary border border-[var(--border-grid)] px-1.5 py-0.5 text-[0.625rem] uppercase tracking-[0.06em]"
                              >
                                {r}
                              </button>
                            );
                          })}
                        </div>

                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={140}
                            value={draft}
                            onChange={(e) =>
                              setReasonDrafts((prev) => ({
                                ...prev,
                                [item.signatureHash]: e.target.value,
                              }))
                            }
                            placeholder="RECORD ARCHIVE RATIONALE (MAX 140 CHARS)..."
                            className="telemetry-input flex-1 px-2.5 py-1 text-xs"
                          />
                          {dirty && (
                            <button
                              type="button"
                              disabled={busyHash !== null}
                              onClick={() => handleSaveReason(item)}
                              className="action-cell py-1 px-2.5 text-[0.625rem]"
                            >
                              SAVE
                            </button>
                          )}
                          {savedHash === item.signatureHash && (
                            <span className="text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-primary)]">
                              [SAVED]
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  if (variant === "drawer") {
    return (
      <DialogSurface>
        <div className="fixed inset-0 z-50 flex justify-end bg-[#090A0D]/80">
          <div
            className="fixed inset-0"
            onClick={onClose}
            aria-hidden="true"
          />
          <aside
            ref={surfaceRef}
            role="dialog"
            aria-modal="true"
            aria-label="Archived combinations"
            className="relative z-10 w-full max-w-[32.5rem] h-full border-l border-[var(--border-strong)] bg-[var(--bg-canvas)] pt-safe pb-safe px-safe"
          >
            {content}
          </aside>
        </div>
      </DialogSurface>
    );
  }

  return (
    <section className="relative mt-3">
      <span className="vinyl-sticker vinyl-sticker--crimson vinyl-sticker--seam">
        [{items.length} BLOCKED]
      </span>
      <div className="swiss-grid">
        <div className="swiss-cell p-0">{content}</div>
      </div>
    </section>
  );
}

"use client";

import React, { useEffect, useRef, useState } from "react";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import {
  MOBILE_DOSSIER_METRICS_UNIT,
  resolveFoldDisposition,
} from "@/shared/foldability";
import { appendMediaVersion } from "@/shared/media-url";
import {
  buildOutfitEditorialHeadline,
  extractOutfitPieces,
  type SwappableSlotRole,
} from "@/shared/sub-vibes";
import type { ScoredOutfit } from "@/types";

export interface LiveSlotSwapFeedback {
  note: string;
  tone: "volt" | "orange";
  primarySlot?: SwappableSlotRole;
  companionRolesChanged?: SwappableSlotRole[];
}

export interface MobileOutfitDossierSheetProps {
  open: boolean;
  onClose: () => void;
  outfit: ScoredOutfit | null;
  rank: number;
  headerPrefix?: string;
  showStagePeekHint?: boolean;
  lockedIds?: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender: boolean;
  isShortlisted?: boolean;
  isQueuedForBake: boolean;
  isBakingInAntigravity: boolean;
  swapFeedback?: LiveSlotSwapFeedback | null;
  onToggleLock?: (id: string) => void;
  onSwapSlot?: (slotKey: SwappableSlotRole, currentItemId: string) => void;
  onToggleShortlist?: (outfit: ScoredOutfit) => void;
  onWearOutfit?: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback?: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

const METRICS_DISPOSITION = resolveFoldDisposition(
  "mobile.dossier",
  MOBILE_DOSSIER_METRICS_UNIT
);

/**
 * HD-047 — Pull-Up `~62dvh` Tyvek Specimen Dossier Sheet (`DialogSurface`).
 *
 * Uses a flat `#090A0D/42` scrim (zero blur) so the upper Contact-Sheet Stage
 * portrait remains visible and updates live during consecutive stationary-thumb
 * `[SWAP]` taps, while also rendering a `40×48px` live header thumb + `WEAR ->`
 * trigger and flagging `SWAPPED` / `AUTO-PAIRED` companion garment rows.
 */
export function MobileOutfitDossierSheet({
  open,
  onClose,
  outfit,
  rank,
  headerPrefix,
  showStagePeekHint = true,
  lockedIds = [],
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender,
  isShortlisted = false,
  isQueuedForBake,
  isBakingInAntigravity,
  swapFeedback = null,
  onToggleLock,
  onSwapSlot,
  onToggleShortlist,
  onWearOutfit,
  onFeedback,
  onArchiveOutfit,
  onGenerateLiveLookbook,
  onDirectRender,
  onRegenerateOutfit,
  onDeleteLookbook,
  onQueueForBake,
}: MobileOutfitDossierSheetProps) {
  const { openLightbox } = useImageLightbox();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: open && Boolean(outfit),
    onClose,
    initialFocusRef: closeButtonRef,
    history: true,
  });

  const [busyAction, setBusyAction] = useState<
    "wear" | "brief" | "regen" | "twin_render" | "twin_queue" | "delete" | "archive" | null
  >(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
  }, [outfit?.signatureHash, outfit?.lookbookId, open]);

  if (!open || !outfit) return null;

  const pieces = extractOutfitPieces(outfit);
  const headline = buildOutfitEditorialHeadline(outfit);
  const lookbookSrc = appendMediaVersion(outfit.lookbookImage, outfit.lookbookVersion);
  const hasLookbook = Boolean(lookbookSrc);
  const isExactLookbook =
    outfit.lookbookMatchType === "exact" &&
    hasLookbook &&
    !outfit.garmentIds.includes("sim_candidate");
  const showRegenBtn = Boolean(
    isExactLookbook && onRegenerateOutfit && (canDirectRender || liveGenEnabled)
  );
  const busy = busyAction !== null;

  const heroPiece =
    outfit.slots.outerwear ||
    outfit.slots.blazer ||
    outfit.slots.midLayer ||
    outfit.slots.baseTop;
  const miniPreviewSrc =
    lookbookSrc || (studioCutoutDefault ? heroPiece.cutoutImage : heroPiece.cardImage);

  const metrics = [
    { label: "Color", val: outfit.breakdown.colorHarmony, max: 30 },
    { label: "Pattern", val: outfit.breakdown.patternBalance, max: 15 },
    { label: "Thermal", val: outfit.breakdown.weatherAndThermal, max: 20 },
    { label: "Peel 21°", val: outfit.breakdown.officePeelability, max: 15 },
    { label: "Collar", val: outfit.breakdown.silhouetteAndCollar, max: 10 },
    { label: "Taste", val: outfit.breakdown.rotationAndTaste, max: 10 },
  ];

  const frameLabel = headerPrefix || `FRM ${String(rank).padStart(2, "0")}`;

  return (
    <DialogSurface>
      <div
        className="fixed inset-0 z-[70] flex flex-col justify-between bg-[#090A0D]/42"
        onClick={onClose}
      >
        <div className="pt-safe px-3 pt-12 flex items-start justify-between pointer-events-none">
          {showStagePeekHint && (
            <span className="border border-[var(--signal-volt)] bg-[#090A0D] text-[#F2F4F0] px-2 py-0.5 text-[0.625rem] font-bold uppercase tracking-[0.06em]">
              STAGE UPDATES LIVE · TAP PORTRAIT TO CLOSE
            </span>
          )}
        </div>

        <div
          ref={surfaceRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-dossier-title"
          className="w-full max-h-[68dvh] flex flex-col bg-[var(--bg-panel)] text-[var(--ink-primary)] border-t-2 border-[var(--border-strong)] pb-safe"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="chrome-cap-strip shrink-0">
            <span id="mobile-dossier-title" className="dymo-punch truncate">
              {frameLabel} // SPECIMEN DOSSIER · #{outfit.signatureHash.slice(0, 6)}
            </span>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close outfit specimen dossier"
              className="dymo-punch tap border border-[#090A0D]"
            >
              CLOSE [X]
            </button>
          </div>

          {/* Live 40x48 Header Preview + Score + Direct WEAR -> Trigger */}
          <div className="shrink-0 px-2.5 py-2 bg-[var(--bg-recessed)] border-b border-[var(--border-grid)] flex items-center gap-2.5">
            <button
              type="button"
              onClick={() =>
                openLightbox({
                  src: miniPreviewSrc,
                  alt: headline,
                  title: headline,
                  subtitle: `${outfit.totalScore}% MATCH · PEEL ${outfit.peeledScore}`,
                  badge: `${frameLabel} // INSPECT`,
                  surface: hasLookbook || !studioCutoutDefault ? "dark" : "light",
                })
              }
              className={`w-10 h-12 border border-[#090A0D] shrink-0 overflow-hidden grid place-items-center ${
                hasLookbook ? "bg-[#090A0D]" : "bg-[var(--bg-tyvek)] p-0.5"
              }`}
              title="Zoom look preview"
            >
              <img
                src={miniPreviewSrc}
                alt={headline}
                className={
                  hasLookbook
                    ? "w-full h-full object-cover object-top"
                    : `w-full h-full object-contain ${studioCutoutDefault ? "cutout-multiply" : ""}`
                }
              />
            </button>

            <div className="min-w-0 flex-1">
              <div className="font-editorial text-base leading-tight text-[var(--ink-primary)] truncate">
                {headline}
              </div>
              <div className="text-[0.6875rem] text-[var(--ink-secondary)] mt-0.5 tabular-nums truncate">
                <strong className="text-[var(--ink-primary)]">{outfit.totalScore}% MATCH</strong> ·
                PEEL {outfit.peeledScore} · ΔL {outfit.breakdown.oklchDeltaL.toFixed(2)} ·{" "}
                {isExactLookbook ? "1:1 EXACT" : hasLookbook ? "TWIN" : `${pieces.length} PCS`}
              </div>
            </div>

            {onWearOutfit && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusyAction("wear");
                  try {
                    await onWearOutfit(outfit, false);
                    onClose();
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="tap-dense px-2.5 py-1.5 border border-[#090A0D] bg-[var(--signal-volt)] text-[#090A0D] text-[0.6875rem] font-bold uppercase tracking-[0.05em] whitespace-nowrap shrink-0 disabled:opacity-45"
              >
                {busyAction === "wear" ? "..." : "WEAR ->"}
              </button>
            )}
          </div>

          {swapFeedback && (
            <div
              role="status"
              aria-live="polite"
              className={`shrink-0 px-3 py-1.5 text-[0.6875rem] font-bold uppercase tracking-[0.05em] border-b border-[#090A0D] ${
                swapFeedback.tone === "orange"
                  ? "bg-[var(--signal-orange)] text-[#090A0D]"
                  : "bg-[#090A0D] text-[#C8FF00]"
              }`}
            >
              // {swapFeedback.note}
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {outfit.whyItWorks[0] && (
              <div className="px-3 py-1.5 bg-[var(--bg-panel)] border-b border-[var(--border-grid)] text-[0.6875rem] text-[var(--ink-secondary)]">
                {outfit.whyItWorks[0]}
              </div>
            )}

            {/* Tyvek Garment Specimen Rows */}
            <div className="stock-tyvek px-2.5 py-1 border-b border-[var(--border-grid)]">
              <div className="flex items-center justify-between gap-2 border-b border-dashed border-[#B5B8B0] py-1 text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#4A505C]">
                <span>GARMENT SPECIMEN DOSSIER // {pieces.length} PCS</span>
                <span>TYVEK STOCK</span>
              </div>

              {pieces.map(({ role, slotKey, item }, pieceIdx) => {
                const isLocked = lockedIds.includes(item.id);
                const isPrimarySwapped = swapFeedback?.primarySlot === slotKey;
                const isCompanionPaired =
                  !isPrimarySwapped &&
                  Boolean(swapFeedback?.companionRolesChanged?.includes(slotKey));
                const thumbSrc = studioCutoutDefault ? item.cutoutImage : item.cardImage;

                return (
                  <div
                    key={item.id}
                    className={`garment-row ${
                      isLocked
                        ? "border-l-4 border-l-[#090A0D] bg-[#DEDBD2] pl-2 pr-1"
                        : isPrimarySwapped
                          ? "border-l-4 border-l-[#090A0D] bg-[#F4F6DC] pl-2 pr-1"
                          : isCompanionPaired
                            ? "border-l-4 border-l-[#0088A3] bg-[#E5EFF2] pl-2 pr-1"
                            : ""
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          openLightbox({
                            src: thumbSrc,
                            alt: item.name,
                            title: item.name,
                            subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                            badge: "SYS.INSPECT // SPECIMEN",
                            surface: studioCutoutDefault ? "light" : "dark",
                          })
                        }
                        className="cutout-thumb"
                        title={`Inspect ${item.name}`}
                      >
                        <img
                          src={thumbSrc}
                          alt={item.name}
                          loading="lazy"
                          decoding="async"
                          className={studioCutoutDefault ? "cutout-multiply" : ""}
                        />
                      </button>

                      <div className="min-w-0">
                        <div className="flex items-center gap-1 flex-wrap">
                          <span className="text-[0.6875rem] uppercase tracking-[0.06em] font-semibold text-[#4A505C]">
                            [0{pieceIdx + 1}] {role}
                          </span>
                          {isPrimarySwapped && (
                            <span className="px-1.5 py-0.5 text-[0.625rem] font-bold uppercase bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D]">
                              SWAPPED
                            </span>
                          )}
                          {isCompanionPaired && (
                            <span className="px-1.5 py-0.5 text-[0.625rem] font-bold uppercase bg-[#090A0D] text-[#00E5FF]">
                              AUTO-PAIRED
                            </span>
                          )}
                          {item.status === "incoming" && (
                            <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase bg-[#090A0D] text-[#00E5FF]">
                              INCOMING
                            </span>
                          )}
                          {item.status === "wishlist" && (
                            <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase bg-[#090A0D] text-[#FF4D00]">
                              WISHLIST
                            </span>
                          )}
                          {item.careLevel === "non_iron" && (
                            <span className="px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase border border-[#090A0D] text-[#090A0D]">
                              NON-IRON
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-bold text-[#090A0D] line-clamp-2 mt-0.5">
                          {item.name}
                        </p>
                        <div className="flex items-center gap-1.5 mt-0.5 text-[0.6875rem] text-[#4A505C]">
                          <span
                            className="inline-block w-2.5 h-2.5 border border-[#090A0D] shrink-0"
                            style={{ backgroundColor: item.dominantHex }}
                          />
                          <span className="truncate uppercase">{item.primaryColor}</span>
                          <span>· F{item.formality}/5</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {onSwapSlot && !isLocked && (
                        <button
                          type="button"
                          data-dossier-swap={slotKey}
                          onClick={() => onSwapSlot(slotKey, item.id)}
                          title={`Swap to next outfit with a different ${role.toLowerCase()}`}
                          className={`action-cell tap-dense px-2 py-1 text-[0.6875rem] ${
                            isPrimarySwapped
                              ? "bg-[var(--signal-volt)] text-[#090A0D] border-[#090A0D]"
                              : ""
                          }`}
                        >
                          [SWAP]
                        </button>
                      )}
                      {onToggleLock && (
                        <button
                          type="button"
                          data-dossier-pin={item.id}
                          onClick={() => onToggleLock(item.id)}
                          title={isLocked ? "Unpin garment" : "Pin garment"}
                          className={
                            isLocked
                              ? "vinyl-sticker tap-dense px-2 py-1 text-[0.6875rem]"
                              : "action-cell tap-dense px-2 py-1 text-[0.6875rem]"
                          }
                        >
                          {isLocked ? "[■ PINNED]" : "[PIN]"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Secondary Actions & Lookbook Studio */}
            <div className="p-2.5 space-y-2 bg-[var(--bg-panel)]">
              <div className="flex flex-wrap items-center gap-1.5">
                {onWearOutfit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusyAction("brief");
                      try {
                        await onWearOutfit(outfit, true);
                        onClose();
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    className="action-cell tap-dense flex-1 justify-center text-[0.6875rem]"
                  >
                    {busyAction === "brief" ? "LOGGING..." : "BRIEF WEAR"}
                  </button>
                )}

                {onToggleShortlist && (
                  <button
                    type="button"
                    aria-pressed={isShortlisted}
                    onClick={() => onToggleShortlist(outfit)}
                    className={`tab-secondary tap-dense px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase ${
                      isShortlisted ? "is-active" : ""
                    }`}
                  >
                    {isShortlisted ? "★ SAVED" : "☆ SAVE"}
                  </button>
                )}

                {onFeedback && (
                  <>
                    <button
                      type="button"
                      aria-label="Boost outfit affinity"
                      onClick={() => void onFeedback(outfit, "boost")}
                      className="action-cell tap-dense px-2.5 justify-center font-bold"
                    >
                      [+]
                    </button>
                    <button
                      type="button"
                      aria-label="Downrank outfit affinity"
                      onClick={() => void onFeedback(outfit, "skip")}
                      className="action-cell action-cell--crimson tap-dense px-2.5 justify-center font-bold"
                    >
                      [-]
                    </button>
                  </>
                )}

                {onArchiveOutfit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusyAction("archive");
                      try {
                        await onArchiveOutfit(outfit);
                        onClose();
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    className="action-cell action-cell--crimson tap-dense px-2.5 text-[0.6875rem]"
                  >
                    {busyAction === "archive" ? "..." : "ARCH [X]"}
                  </button>
                )}
              </div>

              {isExactLookbook ? (
                (showRegenBtn || onDeleteLookbook) && (
                  <div className="pt-2 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-secondary)]">
                      1:1 LOOKBOOK STUDIO
                    </span>
                    <div className="flex items-center gap-1.5">
                      {showRegenBtn && onRegenerateOutfit && (
                        <button
                          type="button"
                          disabled={busy || isBakingInAntigravity}
                          onClick={async () => {
                            setConfirmDelete(false);
                            setBusyAction("regen");
                            try {
                              await onRegenerateOutfit(outfit);
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                          className="action-cell tap-dense text-[0.6875rem]"
                        >
                          {isBakingInAntigravity ? (
                            <HeimdallActionBusy label="BAKING" tone="orange" />
                          ) : busyAction === "regen" ? (
                            <HeimdallActionBusy label="REGEN" tone="volt" />
                          ) : (
                            "[REGEN 1:1]"
                          )}
                        </button>
                      )}

                      {onDeleteLookbook &&
                        (confirmDelete ? (
                          <>
                            <button
                              type="button"
                              disabled={busy || isBakingInAntigravity}
                              onClick={async () => {
                                setBusyAction("delete");
                                try {
                                  await onDeleteLookbook(outfit);
                                  setConfirmDelete(false);
                                } finally {
                                  setBusyAction(null);
                                }
                              }}
                              className="action-cell action-cell--crimson tap-dense text-[0.6875rem]"
                            >
                              {busyAction === "delete" ? "DELETING..." : "CONFIRM DEL [X]"}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmDelete(false)}
                              className="action-cell tap-dense text-[0.6875rem]"
                            >
                              CANCEL
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busy || isBakingInAntigravity}
                            onClick={() => setConfirmDelete(true)}
                            className="action-cell action-cell--crimson tap-dense text-[0.6875rem]"
                          >
                            DEL
                          </button>
                        ))}
                    </div>
                  </div>
                )
              ) : outfit.lookbookMatchType === "semantic_twin" && hasLookbook ? (
                ((canDirectRender || liveGenEnabled) || onQueueForBake) && (
                  <div className="pt-2 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[0.6875rem] font-semibold uppercase text-[var(--ink-secondary)]">
                      TWIN PHOTO // UPGRADE TO 1:1
                    </span>
                    <div className="flex items-center gap-1.5">
                      {(canDirectRender || liveGenEnabled) && (
                        <button
                          type="button"
                          disabled={busy || isBakingInAntigravity}
                          onClick={async () => {
                            setBusyAction("twin_render");
                            try {
                              await (onDirectRender || onGenerateLiveLookbook)(outfit);
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                          className="action-cell action-cell--volt tap-dense text-[0.6875rem]"
                        >
                          {isBakingInAntigravity ? (
                            <HeimdallActionBusy label="BAKING" tone="orange" />
                          ) : busyAction === "twin_render" ? (
                            <HeimdallActionBusy label="RENDERING" tone="volt" />
                          ) : (
                            "RENDER 1:1 ->"
                          )}
                        </button>
                      )}
                      {onQueueForBake && (
                        <button
                          type="button"
                          disabled={busy || isQueuedForBake || isBakingInAntigravity}
                          onClick={async () => {
                            setBusyAction("twin_queue");
                            try {
                              await onQueueForBake(outfit);
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                          className="action-cell tap-dense text-[0.6875rem]"
                        >
                          {isQueuedForBake ? "[QUEUED]" : "+ QUEUE"}
                        </button>
                      )}
                    </div>
                  </div>
                )
              ) : (
                <div className="pt-2 border-t border-[var(--border-grid)]">
                  <OutfitRenderActions
                    outfit={outfit}
                    liveGenEnabled={liveGenEnabled}
                    canDirectRender={canDirectRender}
                    isQueuedForBake={isQueuedForBake}
                    isBakingInAntigravity={isBakingInAntigravity}
                    onGenerateLiveLookbook={onGenerateLiveLookbook}
                    onDirectRender={onDirectRender}
                    onQueueForBake={onQueueForBake}
                    surface="light"
                    compact
                  />
                </div>
              )}

              {METRICS_DISPOSITION.presence === "present" && (
                <FoldRegion
                  unitId={MOBILE_DOSSIER_METRICS_UNIT}
                  label="Outfit telemetry score breakdown"
                  defaultOpen={METRICS_DISPOSITION.defaultOpen}
                  className="border border-[var(--border-strong)]"
                  title={
                    <span className="tabular-nums">
                      METRICS // {outfit.totalScore}/99 · PEEL {outfit.peeledScore} · ΔL{" "}
                      {outfit.breakdown.oklchDeltaL.toFixed(2)}
                    </span>
                  }
                  meta={
                    outfit.cautions.length > 0 ? (
                      <span className="px-1.5 py-0.5 text-[0.625rem] bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D] font-bold">
                        [! {outfit.cautions.length}]
                      </span>
                    ) : undefined
                  }
                  bodyClassName="p-2.5 bg-[var(--bg-recessed)] space-y-2.5 border-t border-[var(--border-grid)]"
                >
                  <div className="grid grid-cols-2 gap-2">
                    {metrics.map((m) => (
                      <div key={m.label} className="space-y-1">
                        <div className="flex items-center justify-between gap-1 text-[0.6875rem] text-[var(--ink-secondary)] uppercase">
                          <span className="truncate">{m.label}</span>
                          <span className="font-semibold text-[var(--ink-primary)] shrink-0 tabular-nums">
                            {m.val}/{m.max}
                          </span>
                        </div>
                        <div className="h-1.5 bg-[var(--bg-panel)] border border-[var(--border-grid)] overflow-hidden">
                          <div
                            className="h-full bg-[var(--ink-primary)]"
                            style={{
                              width: `${Math.min(100, Math.round((m.val / m.max) * 100))}%`,
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  {(outfit.whyItWorks.length > 1 || outfit.cautions.length > 0) && (
                    <div className="pt-2 border-t border-[var(--border-grid)] space-y-1 text-[0.6875rem]">
                      {outfit.whyItWorks.slice(1).map((reason, idx) => (
                        <p key={idx} className="text-[var(--ink-secondary)]">
                          // {reason}
                        </p>
                      ))}
                      {outfit.cautions.map((c, idx) => (
                        <div
                          key={idx}
                          className="flex items-start gap-1.5 text-[var(--signal-orange)]"
                        >
                          <span className="font-bold shrink-0">[!]</span>
                          <span>{c}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </FoldRegion>
              )}
            </div>
          </div>
        </div>
      </div>
    </DialogSurface>
  );
}

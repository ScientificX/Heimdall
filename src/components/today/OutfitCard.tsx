"use client";

import React, { useEffect, useState } from "react";
import { HeimdallActionBusy, HeimdallFrameScanner } from "@/components/ui/HeimdallLoader";
import { useImageLightbox } from "@/components/ui/image-lightbox-context";
import { OutfitRenderActions } from "@/components/today/OutfitRenderActions";
import { appendMediaVersion, getDegradedBadgeInfo } from "@/shared/media-url";
import type { Garment, ScoredOutfit } from "@/types";

export type SwappableSlotRole = "outer" | "midLayer" | "baseTop" | "trousers" | "footwear";

interface OutfitCardProps {
  anchorId?: string;
  rank: number;
  totalInDeck?: number;
  weatherSpineLabel?: string;
  outfit: ScoredOutfit;
  lockedIds: string[];
  studioCutoutDefault: boolean;
  liveGenEnabled: boolean;
  canDirectRender?: boolean;
  isShortlisted?: boolean;
  isQueuedForBake?: boolean;
  isBakingInAntigravity?: boolean;
  onToggleLock: (id: string) => void;
  onSwapSlot?: (slotKey: SwappableSlotRole, currentItemId: string) => void;
  onToggleShortlist?: (outfit: ScoredOutfit) => void;
  onWearOutfit: (outfit: ScoredOutfit, briefOnly?: boolean) => Promise<void>;
  onFeedback: (outfit: ScoredOutfit, kind: "boost" | "skip") => Promise<void>;
  onArchiveOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onGenerateLiveLookbook: (outfit: ScoredOutfit) => Promise<void>;
  onDirectRender?: (outfit: ScoredOutfit) => Promise<void>;
  onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>;
  onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>;
  onQueueForBake?: (outfit: ScoredOutfit) => Promise<void>;
}

function buildEditorialTitle(outfit: ScoredOutfit): string {
  const hero = outfit.slots.outerwear || outfit.slots.blazer || outfit.slots.midLayer;
  if (hero) {
    return `${hero.name} & ${outfit.slots.baseTop.name}`;
  }
  if (outfit.slots.trousers) {
    return `${outfit.slots.baseTop.name} & ${outfit.slots.trousers.name}`;
  }
  return `${outfit.slots.baseTop.name} & ${outfit.slots.footwear.name}`;
}

export function OutfitCard({
  anchorId,
  rank,
  totalInDeck,
  weatherSpineLabel,
  outfit,
  lockedIds,
  studioCutoutDefault,
  liveGenEnabled,
  canDirectRender = false,
  isShortlisted = false,
  isQueuedForBake = false,
  isBakingInAntigravity = false,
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
}: OutfitCardProps) {
  const { openLightbox } = useImageLightbox();
  const hasLookbook = Boolean(outfit.lookbookImage);
  const lookbookSrc = appendMediaVersion(outfit.lookbookImage, outfit.lookbookVersion);
  const isExactLookbook =
    outfit.lookbookMatchType === "exact" &&
    hasLookbook &&
    !outfit.garmentIds.includes("sim_candidate");
  const degradedBadge = isExactLookbook ? getDegradedBadgeInfo(outfit.lookbookRenderMeta) : null;
  const directRenderHandler = onDirectRender || (liveGenEnabled ? onGenerateLiveLookbook : undefined);
  const showDirectRenderBtn = Boolean(directRenderHandler && (canDirectRender || liveGenEnabled));
  const showRegenBtn = Boolean(
    isExactLookbook && onRegenerateOutfit && (canDirectRender || liveGenEnabled)
  );
  const [viewMode, setViewMode] = useState<"lookbook" | "cutouts">(
    hasLookbook ? "lookbook" : "cutouts"
  );
  const [metricsOpen, setMetricsOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"render" | "delete" | "wear" | "archive" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsRenderBusy, setActionsRenderBusy] = useState(false);
  const busy = busyAction !== null;
  const frameScanning = busyAction === "render" || actionsRenderBusy || isBakingInAntigravity;
  const frameMode = isBakingInAntigravity ? "bake" : "render";

  useEffect(() => {
    setViewMode(hasLookbook ? "lookbook" : "cutouts");
    setMetricsOpen(false);
    setConfirmDelete(false);
  }, [hasLookbook, outfit.signatureHash, outfit.lookbookId]);

  const pieces: { role: string; slotKey: SwappableSlotRole; item: Garment }[] = [
    outfit.slots.outerwear
      ? { role: "Outerwear", slotKey: "outer" as const, item: outfit.slots.outerwear }
      : null,
    outfit.slots.blazer
      ? { role: "Blazer", slotKey: "outer" as const, item: outfit.slots.blazer }
      : null,
    outfit.slots.midLayer
      ? {
          role: outfit.slots.midLayer.subcategory === "waistcoat" ? "Waistcoat" : "Mid-Layer",
          slotKey: "midLayer" as const,
          item: outfit.slots.midLayer,
        }
      : null,
    {
      role: outfit.slots.baseTop.category === "dress_jumpsuit" ? "One-Piece" : "Base Top",
      slotKey: "baseTop" as const,
      item: outfit.slots.baseTop,
    },
    outfit.slots.trousers
      ? {
          role: outfit.slots.trousers.category === "skirt" ? "Skirt" : "Trousers",
          slotKey: "trousers" as const,
          item: outfit.slots.trousers,
        }
      : null,
    { role: "Footwear", slotKey: "footwear" as const, item: outfit.slots.footwear },
  ].filter(Boolean) as { role: string; slotKey: SwappableSlotRole; item: Garment }[];

  const showLookbook = viewMode === "lookbook" && hasLookbook;
  const eagerHero = rank <= 2;

  const metrics = [
    { label: "Color Harmony", val: outfit.breakdown.colorHarmony, max: 30 },
    { label: "Pattern Scale", val: outfit.breakdown.patternBalance, max: 15 },
    { label: "Commute Temp", val: outfit.breakdown.weatherAndThermal, max: 20 },
    { label: "Office Peel", val: outfit.breakdown.officePeelability, max: 15 },
    { label: "Boot & Collar", val: outfit.breakdown.silhouetteAndCollar, max: 10 },
    { label: "Taste & Rest", val: outfit.breakdown.rotationAndTaste, max: 10 },
  ];

  const headline = buildEditorialTitle(outfit);
  const indexCode = `NO.${String(rank).padStart(2, "0")}`;
  const hasSeamSticker = rank === 1 || Boolean(totalInDeck);

  return (
    <article id={anchorId} className="scroll-mt-20 relative mt-3 min-w-0">
      {/* Seam-breaking die-cut fluorescent vinyl sticker */}
      {hasSeamSticker && (
        <span className="vinyl-sticker vinyl-sticker--seam">
          MATCH {outfit.totalScore}% // ΔL {outfit.breakdown.oklchDeltaL.toFixed(2)}
        </span>
      )}

      <div className="swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        {/* Rotated vertical ticket-stub spine */}
        <aside className="ticket-spine hidden md:flex">
          <span>HEIMDALL // #{outfit.signatureHash.slice(0, 6)}</span>
          <span>
            {weatherSpineLabel ||
              `PEEL ${outfit.peeledScore} · ${outfit.dayMode.replace(/_/g, " ")}`}
          </span>
        </aside>

        {/* Main module workspace */}
        <div className="bg-[var(--bg-panel)] min-w-0 flex flex-col">
          {/* Layer 2: Stamped Specular Chrome Rail + Matte Dymo Knockout */}
          <header className={`chrome-cap-strip ${hasSeamSticker ? "pr-40 sm:pr-48" : ""}`.trim()}>
            <span className="dymo-punch truncate">
              <span className="sm:hidden">
                {indexCode} // {outfit.lookbookImage ? "LOOKBOOK" : "SPECIMEN"}
              </span>
              <span className="hidden sm:inline">
                {indexCode} // {outfit.lookbookImage ? "1:1 LOOKBOOK" : "SPECIMEN MATRIX"} // #
                {outfit.signatureHash.slice(0, 6)}
              </span>
            </span>
            {!hasSeamSticker && (
              <span className="dymo-punch shrink-0">
                MATCH {outfit.totalScore}% // ΔL {outfit.breakdown.oklchDeltaL.toFixed(2)}
              </span>
            )}
          </header>

          <div className="flex flex-col md:flex-row min-w-0 flex-1">
            {/* Left / Top Contact-Sheet Portrait or Tyvek Specimen Matrix */}
            <div className="relative md:w-[20rem] lg:w-[22.5rem] xl:w-[24.375rem] shrink-0 bg-[#090A0D] border-b md:border-b-0 md:border-r border-[var(--border-grid)] flex flex-col">
              {showLookbook ? (
                <div className="contact-frame border-0 flex-1 flex flex-col justify-between">
                  <div className="contact-frame__rebate">
                    <span>FRM {String(rank).padStart(2, "0")}A // ISO 400</span>
                    <div className="flex items-center gap-1">
                      {outfit.lookbookMatchType === "semantic_twin" &&
                        showDirectRenderBtn &&
                        directRenderHandler && (
                          <button
                            type="button"
                            disabled={busy || isBakingInAntigravity}
                            onClick={async () => {
                              setBusyAction("render");
                              try {
                                await directRenderHandler(outfit);
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                            title="Render an exact 1:1 portrait directly without queueing"
                            className="tap-dense border border-[#C8FF00] bg-[#090A0D] px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[#C8FF00] hover:bg-[#C8FF00] hover:text-[#090A0D] whitespace-nowrap disabled:opacity-60"
                          >
                            {isBakingInAntigravity ? (
                              <HeimdallActionBusy label="BAKING" tone="orange" />
                            ) : busyAction === "render" ? (
                              <HeimdallActionBusy label="RENDERING" tone="volt" />
                            ) : (
                              "RENDER 1:1 ->"
                            )}
                          </button>
                        )}
                      <button
                        type="button"
                        onClick={() => setViewMode("cutouts")}
                        className="tap-dense border border-[#3B414F] px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[#F2F4F0] hover:bg-[var(--signal-volt)] hover:text-[#090A0D] hover:border-[#090A0D] whitespace-nowrap"
                      >
                        [CUTOUTS]
                      </button>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() =>
                      openLightbox({
                        src: lookbookSrc!,
                        alt: `Full-body lookbook #${rank}`,
                        title: headline,
                        subtitle: `${outfit.totalScore}% MATCH · PEEL ${outfit.peeledScore} · #${outfit.signatureHash.slice(0, 6)}`,
                        badge: `${indexCode} // 1:1 LOOKBOOK INSPECT`,
                        surface: "dark",
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openLightbox({
                          src: lookbookSrc!,
                          alt: `Full-body lookbook #${rank}`,
                          title: headline,
                          subtitle: `${outfit.totalScore}% MATCH · PEEL ${outfit.peeledScore} · #${outfit.signatureHash.slice(0, 6)}`,
                          badge: `${indexCode} // 1:1 LOOKBOOK INSPECT`,
                          surface: "dark",
                        });
                      }
                    }}
                    className="relative aspect-[3/4] sm:aspect-[4/5] md:aspect-auto md:flex-1 md:min-h-[480px] w-full overflow-hidden bg-[#090A0D] cursor-zoom-in group reg-mark"
                  >
                    <img
                      src={lookbookSrc!}
                      alt={`Full-body lookbook #${rank}`}
                      loading={eagerHero ? "eager" : "lazy"}
                      decoding="async"
                      className="h-full w-full object-cover object-top"
                    />
                    <HeimdallFrameScanner active={frameScanning} mode={frameMode} />
                    <span className="absolute bottom-2 right-2 px-2 py-0.5 bg-[#090A0D]/90 border border-[#3B414F] text-[#F2F4F0] group-hover:bg-[var(--signal-volt)] group-hover:text-[#090A0D] group-hover:border-[#090A0D] text-[0.625rem] font-bold uppercase tracking-[0.08em]">
                      [+] ZOOM
                    </span>
                  </div>

                  {/* Flat High-Contrast Film-Rebate Bottom Readout Strip */}
                  <div className="border-t border-[#232730] bg-[#090A0D] px-3 py-2 flex items-center justify-between gap-2 text-[0.6875rem]">
                    <div className="min-w-0">
                      <div className="font-display text-base font-bold text-[#F2F4F0] leading-none">
                        {totalInDeck ? `LOOK ${rank} OF ${totalInDeck}` : `RANK ${indexCode}`}
                      </div>
                      <div className="text-[0.625rem] text-[#8E96A4] mt-1 tabular-nums">
                        {outfit.totalScore}% MATCH · 21°C PEEL {outfit.peeledScore}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {degradedBadge && (
                        <span
                          className={`vinyl-sticker ${degradedBadge.toneClass} text-[0.5625rem]`}
                          title={degradedBadge.title}
                        >
                          {degradedBadge.label}
                        </span>
                      )}
                      {outfit.lookbookMatchType === "exact" ? (
                        <span className="vinyl-sticker text-[0.625rem]">1:1 EXACT</span>
                      ) : (
                        <span className="dymo-punch border border-[#3B414F] text-[0.625rem]">
                          VERIFIED TWIN
                        </span>
                      )}
                    </div>
                  </div>

                  {isExactLookbook && (showRegenBtn || onDeleteLookbook) && (
                    <div
                      className="border-t border-[#232730] bg-[#090A0D] px-3 py-2 flex flex-wrap items-center justify-between gap-1.5"
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setConfirmDelete(false);
                      }}
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setConfirmDelete(false);
                        }
                      }}
                    >
                      {showRegenBtn && onRegenerateOutfit && (
                        <button
                          type="button"
                          disabled={busy || isBakingInAntigravity}
                          onClick={async () => {
                            setConfirmDelete(false);
                            setBusyAction("render");
                            try {
                              await onRegenerateOutfit(outfit);
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                          title="Re-render single 1:1 lookbook with a fresh backdrop (1 credit)"
                          className="action-cell tap-dense text-[0.625rem] whitespace-nowrap"
                        >
                          {isBakingInAntigravity ? (
                            <HeimdallActionBusy label="BAKING" tone="orange" />
                          ) : busyAction === "render" ? (
                            <HeimdallActionBusy label="REGEN" tone="volt" />
                          ) : (
                            "[REGEN]"
                          )}
                        </button>
                      )}
                      {onDeleteLookbook && (
                        <div className="flex items-center gap-1 ml-auto">
                          {confirmDelete ? (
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
                                className="action-cell action-cell--crimson tap-dense text-[0.625rem] whitespace-nowrap"
                              >
                                {busyAction === "delete" ? "[DELETING...]" : "CONFIRM DEL [X]"}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmDelete(false)}
                                className="action-cell tap-dense text-[0.625rem] whitespace-nowrap"
                              >
                                CANCEL
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={busy || isBakingInAntigravity}
                              onClick={() => setConfirmDelete(true)}
                              title="Delete this lookbook image and record"
                              className="action-cell action-cell--crimson tap-dense text-[0.625rem] whitespace-nowrap"
                            >
                              DEL
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="stock-tyvek min-h-[340px] md:h-full md:min-h-[500px] w-full p-3 sm:p-4 flex flex-col justify-between">
                  <div className="flex items-center justify-between gap-2 text-[0.6875rem] border-b border-dashed border-[#B5B8B0] pb-2 mb-3">
                    <span className="font-display text-lg font-bold text-[#090A0D] leading-none">
                      {totalInDeck ? `LOOK ${rank} / ${totalInDeck}` : `SPEC ${indexCode}`}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {hasLookbook && (
                        <button
                          type="button"
                          onClick={() => setViewMode("lookbook")}
                          className="action-cell action-cell--tyvek tap-dense py-0.5 px-2 text-[0.625rem]"
                        >
                          [LOOKBOOK]
                        </button>
                      )}
                      <span className="vinyl-sticker text-[0.625rem]">{outfit.totalScore}% MATCH</span>
                    </div>
                  </div>

                  <div className="relative grid grid-cols-2 gap-[1px] bg-[#B5B8B0] border border-[#B5B8B0] flex-1">
                    <HeimdallFrameScanner active={frameScanning} mode={frameMode} />
                    {pieces.map(({ role, item }) => {
                      const pieceSrc = studioCutoutDefault ? item.cutoutImage : item.cardImage;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() =>
                            openLightbox({
                              src: pieceSrc,
                              alt: item.name,
                              title: item.name,
                              subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                              badge: `${indexCode} // GARMENT SPECIMEN`,
                              surface: studioCutoutDefault ? "light" : "dark",
                            })
                          }
                          className="specimen-well border-0 p-2.5 flex flex-col items-center justify-center relative cursor-zoom-in text-center hover:bg-[#DFDDD5]"
                        >
                          <img
                            src={pieceSrc}
                            alt={item.name}
                            loading="lazy"
                            decoding="async"
                            className={`h-24 sm:h-28 w-auto object-contain ${
                              studioCutoutDefault ? "cutout-multiply" : ""
                            }`}
                          />
                          <span className="mt-1.5 text-[0.625rem] uppercase tracking-[0.08em] text-[#4A505C] font-semibold">
                            {role} [+]
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <OutfitRenderActions
                    outfit={outfit}
                    liveGenEnabled={liveGenEnabled}
                    canDirectRender={canDirectRender}
                    isQueuedForBake={isQueuedForBake}
                    isBakingInAntigravity={isBakingInAntigravity}
                    onGenerateLiveLookbook={onGenerateLiveLookbook}
                    onDirectRender={onDirectRender}
                    onQueueForBake={onQueueForBake}
                    onBusyChange={setActionsRenderBusy}
                    surface="light"
                    className="mt-3"
                  />
                </div>
              )}
            </div>

            {/* Right / Bottom Industrial Telemetry Spec Sheet */}
            <div className="flex-1 p-4 sm:p-5 lg:p-6 flex flex-col justify-between gap-4 min-w-0 relative overflow-hidden reg-mark bg-[var(--bg-panel)]">
              <span className="poster-numeral" aria-hidden="true">
                {String(rank).padStart(2, "0")}
              </span>

              <div className="relative z-[1] space-y-4 min-w-0">
                {/* Editorial Title & Styling Rationale */}
                <div className="min-w-0 pr-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                    <span>
                      {outfit.lookbookImage ? "// CURATED FULL-BODY" : "// COMPOSITE SPEC"}
                    </span>
                    <span className="text-[var(--ink-primary)] font-semibold tabular-nums">
                      INDOOR 21°C READY ({outfit.peeledScore})
                    </span>
                  </div>
                  <h2 className="font-editorial font-normal text-[clamp(1.75rem,3vw,2.5rem)] text-[var(--ink-primary)] leading-[1.02] mt-1.5">
                    {headline}
                  </h2>
                  {outfit.whyItWorks[0] && (
                    <p className="text-xs text-[var(--ink-secondary)] mt-2 leading-relaxed">
                      {outfit.whyItWorks[0]}
                    </p>
                  )}
                </div>

                {/* Unbleached Tyvek Garment-Tag Dossier */}
                <div className="stock-tyvek border border-[var(--border-perf)] px-3 py-1.5">
                  <div className="flex items-center justify-between gap-2 border-b border-dashed border-[#B5B8B0] pb-1.5 mb-1 text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[#4A505C]">
                    <span>GARMENT SPECIMEN DOSSIER // {pieces.length} PCS</span>
                    <span>TYVEK STOCK</span>
                  </div>

                  {pieces.map(({ role, slotKey, item }, pieceIdx) => {
                    const isLocked = lockedIds.includes(item.id);
                    const thumbSrc = studioCutoutDefault ? item.cutoutImage : item.cardImage;
                    return (
                      <div
                        key={item.id}
                        className={`garment-row ${
                          isLocked
                            ? "border-l-4 border-l-[#090A0D] bg-[#DEDBD2] pl-2 pr-1"
                            : "hover:border-l-4 hover:border-l-[#090A0D] hover:pl-2"
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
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
                            className="cutout-thumb cursor-zoom-in hover:border-[#090A0D]"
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
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[0.625rem] uppercase tracking-[0.08em] font-semibold text-[#4A505C]">
                                [0{pieceIdx + 1}] {role}
                              </span>
                              {item.status === "incoming" && (
                                <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[#090A0D] text-[#00E5FF]">
                                  INCOMING
                                </span>
                              )}
                              {item.status === "wishlist" && (
                                <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase bg-[#090A0D] text-[#FF4D00]">
                                  WISHLIST
                                </span>
                              )}
                              {item.careLevel === "non_iron" && (
                                <span className="px-1.5 py-0.5 text-[0.5625rem] font-semibold uppercase border border-[#090A0D] text-[#090A0D]">
                                  NON-IRON
                                </span>
                              )}
                            </div>
                            <p className="text-xs sm:text-sm font-semibold text-[#090A0D] truncate mt-0.5">
                              {item.name}
                            </p>
                            <div className="flex items-center gap-1.5 mt-0.5 text-[0.625rem] text-[#4A505C]">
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
                              onClick={() => onSwapSlot(slotKey, item.id)}
                              title={`Cycle to next look with a different ${role.toLowerCase()}`}
                              className="action-cell tap-dense px-2 py-1 text-[0.625rem]"
                            >
                              [SWAP]
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onToggleLock(item.id)}
                            title={isLocked ? "Unlock piece" : "Pin piece & reroll others"}
                            className={
                              isLocked
                                ? "vinyl-sticker px-2 py-1 text-[0.625rem]"
                                : "action-cell px-2 py-1 text-[0.625rem]"
                            }
                          >
                            <span className="sm:hidden">{isLocked ? "[PINNED]" : "[PIN]"}</span>
                            <span className="hidden sm:inline">
                              {isLocked ? "[■ PINNED]" : "[PIN]"}
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Collapsible Telemetry Score Breakdown Accordion */}
                <div>
                  <button
                    type="button"
                    onClick={() => setMetricsOpen((v) => !v)}
                    className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--bg-recessed)] hover:border-[var(--ink-primary)] flex items-center justify-between gap-2 text-[0.6875rem] text-[var(--ink-secondary)]"
                  >
                    <span className="flex items-center gap-2 font-semibold min-w-0 uppercase tracking-[0.06em]">
                      <span className="text-[var(--ink-primary)]">[METRICS]</span>
                      <span className="truncate tabular-nums">
                        SCORE <strong className="text-[var(--ink-primary)]">{outfit.totalScore}/99</strong> · PEEL {outfit.peeledScore}
                      </span>
                      {outfit.cautions.length > 0 && (
                        <span className="px-1.5 py-0.5 text-[0.625rem] bg-[var(--signal-orange)] text-[#090A0D] border border-[#090A0D] font-bold shrink-0">
                          [! {outfit.cautions.length}]
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                      {metricsOpen ? "▲" : "▼"}
                    </span>
                  </button>

                  {metricsOpen && (
                    <div className="border-x border-b border-[var(--border-strong)] bg-[var(--bg-recessed)] p-3 space-y-3">
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        {metrics.map((m) => (
                          <div key={m.label} className="space-y-1">
                            <div className="flex items-center justify-between gap-1 text-[0.625rem] text-[var(--ink-secondary)] uppercase">
                              <span className="truncate">{m.label}</span>
                              <span className="font-semibold text-[var(--ink-primary)] shrink-0 tabular-nums">
                                {m.val}/{m.max}
                              </span>
                            </div>
                            <div className="h-1.5 bg-[var(--bg-panel)] border border-[var(--border-grid)] overflow-hidden">
                              <div
                                className="h-full bg-[var(--ink-primary)]"
                                style={{ width: `${Math.min(100, Math.round((m.val / m.max) * 100))}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>

                      {(outfit.whyItWorks.length > 1 || outfit.cautions.length > 0) && (
                        <div className="pt-2 border-t border-[var(--border-grid)] space-y-1.5 text-[0.6875rem]">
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
                    </div>
                  )}
                </div>
              </div>

              {/* Hardware Action Footer */}
              <div className="relative z-[1] pt-3 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-1 sm:flex-initial">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusyAction("wear");
                      try {
                        await onWearOutfit(outfit, false);
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    className="tap flex-1 sm:flex-initial action-cell action-cell--volt chrome-frame justify-center min-h-[44px] px-4 whitespace-nowrap"
                  >
                    {busyAction === "wear" ? "[LOGGING...]" : "WEAR TODAY ->"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusyAction("wear");
                      try {
                        await onWearOutfit(outfit, true);
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                    title="Log outfit without consuming shirt laundry wear budget"
                    className="tap action-cell justify-center min-h-[44px] whitespace-nowrap"
                  >
                    BRIEF WEAR
                  </button>
                </div>

                <div className="flex items-center gap-1 flex-wrap">
                  {onToggleShortlist && (
                    <button
                      type="button"
                      aria-selected={isShortlisted}
                      onClick={() => onToggleShortlist(outfit)}
                      title={
                        isShortlisted ? "Remove from shortlist" : "Save look to shortlist to compare"
                      }
                      className="tab-secondary tap min-h-[44px] px-2.5 py-1.5 border border-[var(--border-strong)] text-[0.6875rem] font-semibold uppercase tracking-[0.06em]"
                    >
                      <span className="sm:hidden">{isShortlisted ? "[★]" : "[☆]"}</span>
                      <span className="hidden sm:inline">
                        {isShortlisted ? "[★ SAVED]" : "[SHORTLIST]"}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onFeedback(outfit, "boost")}
                    title="Boost pairwise affinity for these garments"
                    aria-label="Boost outfit affinity"
                    className="action-cell tap min-h-[44px] min-w-[44px] px-2.5 py-1.5 justify-center text-xs font-bold"
                  >
                    [+]
                  </button>
                  <button
                    type="button"
                    onClick={() => onFeedback(outfit, "skip")}
                    title="Penalize this pairing"
                    aria-label="Downrank outfit affinity"
                    className="action-cell action-cell--crimson tap min-h-[44px] min-w-[44px] px-2.5 py-1.5 justify-center text-xs font-bold"
                  >
                    [-]
                  </button>
                  {onArchiveOutfit && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusyAction("archive");
                        try {
                          await onArchiveOutfit(outfit);
                        } finally {
                          setBusyAction(null);
                        }
                      }}
                      title="Archive / Never show this combination again"
                      className="tap min-h-[44px] action-cell action-cell--crimson whitespace-nowrap"
                    >
                      ARCHIVE [X]
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

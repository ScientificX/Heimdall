"use client";

import React, { useEffect, useState } from "react";
import { useImageLightbox } from "@/components/ImageLightbox";
import { OutfitRenderActions } from "@/components/OutfitRenderActions";
import type { Garment, ScoredOutfit } from "@/lib/types";

export type SwappableSlotRole = "outer" | "midLayer" | "baseTop" | "trousers" | "footwear";

interface OutfitCardProps {
  anchorId?: string;
  rank: number;
  totalInDeck?: number;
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
  onQueueForBake,
}: OutfitCardProps) {
  const { openLightbox } = useImageLightbox();
  const hasLookbook = Boolean(outfit.lookbookImage);
  const directRenderHandler = onDirectRender || (liveGenEnabled ? onGenerateLiveLookbook : undefined);
  const showDirectRenderBtn = Boolean(directRenderHandler && (canDirectRender || liveGenEnabled));
  const [viewMode, setViewMode] = useState<"lookbook" | "cutouts">(
    hasLookbook ? "lookbook" : "cutouts"
  );
  const [metricsOpen, setMetricsOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"render" | "wear" | "archive" | null>(null);
  const busy = busyAction !== null;

  useEffect(() => {
    setViewMode(hasLookbook ? "lookbook" : "cutouts");
    setMetricsOpen(false);
  }, [hasLookbook, outfit.signatureHash]);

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

  return (
    <article
      id={anchorId}
      className="scroll-mt-20 border border-[var(--border-grid)] bg-[var(--bg-panel)] flex flex-col min-w-0"
    >
      {/* Top Module Telemetry Cap Strip */}
      <div className={rank === 1 ? "cap-strip" : "cap-strip cap-strip--panel"}>
        <span className="truncate">
          {indexCode} // {outfit.lookbookImage ? "1:1 LOOKBOOK" : "SPECIMEN MATRIX"} // #{outfit.signatureHash.slice(0, 6)}
        </span>
        <span className="shrink-0">
          MATCH {outfit.totalScore}% // ΔL {outfit.breakdown.oklchDeltaL.toFixed(2)}
        </span>
      </div>

      <div className="flex flex-col md:flex-row min-w-0">
        {/* Left / Top Portrait or Specimen Matrix Column */}
        <div className="relative md:w-[320px] lg:w-[390px] xl:w-[425px] shrink-0 bg-[var(--bg-void)] border-b md:border-b-0 md:border-r border-[var(--border-grid)] flex flex-col">
          {/* Opaque Top-Right Image Mode & Twin Direct-Render Controls */}
          {hasLookbook && (
            <div className="flex items-center justify-end gap-[1px] bg-[var(--border-grid)] border-b border-[var(--border-grid)]">
              {outfit.lookbookMatchType === "semantic_twin" && showDirectRenderBtn && directRenderHandler && (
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
                  className="px-2.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] bg-[var(--signal-primary)] text-[var(--ink-on-accent)] hover:bg-[var(--bg-polymer-light)] hover:text-[var(--ink-on-light)] whitespace-nowrap disabled:opacity-60"
                >
                  {isBakingInAntigravity
                    ? "[BAKING...]"
                    : busyAction === "render"
                      ? "[RENDERING]"
                      : "RENDER 1:1 ->"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewMode(showLookbook ? "cutouts" : "lookbook")}
                className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] bg-[var(--bg-panel)] text-[var(--ink-primary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] whitespace-nowrap"
              >
                {showLookbook ? "[CUTOUTS]" : "[LOOKBOOK]"}
              </button>
            </div>
          )}

          {showLookbook ? (
            <div className="flex-1 flex flex-col justify-between bg-[var(--bg-void)]">
              <div
                role="button"
                tabIndex={0}
                onClick={() =>
                  openLightbox({
                    src: outfit.lookbookImage!,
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
                      src: outfit.lookbookImage!,
                      alt: `Full-body lookbook #${rank}`,
                      title: headline,
                      subtitle: `${outfit.totalScore}% MATCH · PEEL ${outfit.peeledScore} · #${outfit.signatureHash.slice(0, 6)}`,
                      badge: `${indexCode} // 1:1 LOOKBOOK INSPECT`,
                      surface: "dark",
                    });
                  }
                }}
                className="relative aspect-[3/4] sm:aspect-[4/5] md:aspect-auto md:flex-1 md:min-h-[480px] w-full overflow-hidden bg-[var(--bg-void)] cursor-zoom-in group"
              >
                <img
                  src={outfit.lookbookImage!}
                  alt={`Full-body lookbook #${rank}`}
                  loading={eagerHero ? "eager" : "lazy"}
                  decoding="async"
                  className="h-full w-full object-cover object-top"
                />
                <span className="absolute bottom-2 right-2 px-2 py-0.5 bg-[#090A0D]/90 border border-[var(--border-strong)] text-[#F2F4F0] group-hover:bg-[var(--signal-primary)] group-hover:text-[var(--ink-on-accent)] group-hover:border-[#090A0D] text-[10px] font-bold uppercase tracking-[0.08em]">
                  [+] ZOOM
                </span>
              </div>
              {/* Flat High-Contrast Bottom Spec Readout Strip */}
              <div className="border-t border-[var(--border-grid)] bg-[var(--bg-void)] px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                <div className="min-w-0">
                  <div className="font-display text-base font-bold text-[var(--ink-primary)] leading-none">
                    {totalInDeck ? `LOOK ${rank} OF ${totalInDeck}` : `RANK ${indexCode}`}
                  </div>
                  <div className="text-[10px] text-[var(--ink-secondary)] mt-1">
                    {outfit.totalScore}% MATCH · 21°C PEEL {outfit.peeledScore}
                  </div>
                </div>
                <span
                  className={`px-2 py-0.5 border text-[10px] font-semibold uppercase tracking-[0.08em] whitespace-nowrap ${
                    outfit.lookbookMatchType === "exact"
                      ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                      : "bg-[var(--bg-elevated)] text-[var(--signal-cyan)] border-[var(--signal-cyan)]"
                  }`}
                >
                  {outfit.lookbookMatchType === "exact" ? "1:1 EXACT" : "VERIFIED TWIN"}
                </span>
              </div>
            </div>
          ) : (
            <div className="swiss-cell--light min-h-[340px] md:h-full md:min-h-[500px] w-full p-3 sm:p-4 flex flex-col justify-between">
              <div className="flex items-center justify-between text-[11px] border-b border-[var(--border-light)] pb-2 mb-3">
                <span className="font-display text-lg font-bold text-[var(--ink-on-light)] leading-none">
                  {totalInDeck ? `LOOK ${rank} / ${totalInDeck}` : `SPEC ${indexCode}`}
                </span>
                <span className="px-2 py-0.5 bg-[#090A0D] text-[#C8FF00] font-semibold text-[10px] uppercase tracking-[0.08em]">
                  {outfit.totalScore}% MATCH
                </span>
              </div>

              <div className="grid grid-cols-2 gap-[1px] bg-[var(--border-light)] border border-[var(--border-light)] flex-1">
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
                      className="specimen-well p-2.5 flex flex-col items-center justify-center relative cursor-zoom-in text-center hover:border-[var(--ink-on-light)]"
                    >
                      <img
                        src={pieceSrc}
                        alt={item.name}
                        loading="lazy"
                        decoding="async"
                        className="h-24 sm:h-28 w-auto object-contain"
                      />
                      <span className="mt-1.5 text-[10px] uppercase tracking-[0.08em] text-[var(--ink-muted-light)] font-semibold">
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
                surface="light"
                className="mt-3"
              />
            </div>
          )}
        </div>

        {/* Right / Bottom Industrial Telemetry Spec Sheet */}
        <div className="flex-1 p-3.5 sm:p-5 lg:p-6 flex flex-col justify-between gap-4 min-w-0 reg-mark bg-[var(--bg-panel)]">
          <div className="space-y-4 min-w-0">
            {/* Editorial Title & Styling Rationale */}
            <div className="min-w-0 pr-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                <span>
                  {outfit.lookbookImage ? "// CURATED FULL-BODY" : "// COMPOSITE SPEC"}
                </span>
                <span className="text-[var(--signal-primary-ink)] font-semibold">
                  INDOOR 21°C READY ({outfit.peeledScore})
                </span>
              </div>
              <h2 className="font-editorial text-2xl sm:text-3xl font-normal text-[var(--ink-primary)] leading-[0.98] mt-1.5">
                {headline}
              </h2>
              {outfit.whyItWorks[0] && (
                <p className="text-xs text-[var(--ink-secondary)] mt-2 leading-relaxed">
                  {outfit.whyItWorks[0]}
                </p>
              )}
            </div>

            {/* 1px-Divided Garment Spec Matrix */}
            <div className="border-y border-[var(--border-grid)] divide-y divide-[var(--border-grid)]">
              {pieces.map(({ role, slotKey, item }, pieceIdx) => {
                const isLocked = lockedIds.includes(item.id);
                return (
                  <div
                    key={item.id}
                    className={`py-2 flex items-center justify-between gap-2 ${
                      isLocked
                        ? "border-l-4 border-l-[var(--signal-primary)] bg-[var(--signal-primary-tint)] pl-2 pr-1"
                        : ""
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <button
                        type="button"
                        onClick={() =>
                          openLightbox({
                            src: studioCutoutDefault ? item.cutoutImage : item.cardImage,
                            alt: item.name,
                            title: item.name,
                            subtitle: `${role.toUpperCase()} · ${item.primaryColor} · F${item.formality}/5`,
                            badge: "SYS.INSPECT // SPECIMEN",
                            surface: studioCutoutDefault ? "light" : "dark",
                          })
                        }
                        className="w-11 h-12 specimen-well flex items-center justify-center shrink-0 overflow-hidden p-1 cursor-zoom-in hover:border-[var(--signal-primary)]"
                        title={`Inspect ${item.name}`}
                      >
                        <img
                          src={studioCutoutDefault ? item.cutoutImage : item.cardImage}
                          alt={item.name}
                          loading="lazy"
                          decoding="async"
                          className="max-h-full max-w-full object-contain"
                        />
                      </button>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[10px] uppercase tracking-[0.08em] font-semibold text-[var(--ink-muted)]">
                            [0{pieceIdx + 1}] {role}
                          </span>
                          {item.status === "incoming" && (
                            <span className="px-1.5 py-0.5 text-[9px] font-semibold uppercase bg-[var(--signal-cyan-tint)] text-[var(--signal-cyan)] border border-[var(--signal-cyan)]">
                              INCOMING
                            </span>
                          )}
                          {item.status === "wishlist" && (
                            <span className="px-1.5 py-0.5 text-[9px] font-semibold uppercase bg-[var(--signal-orange-tint)] text-[var(--signal-orange)] border border-[var(--signal-orange)]">
                              WISHLIST
                            </span>
                          )}
                          {item.careLevel === "non_iron" && (
                            <span className="px-1.5 py-0.5 text-[9px] font-semibold uppercase bg-[var(--signal-primary-tint)] text-[var(--signal-primary-ink)] border border-[var(--signal-primary-ink)]">
                              NON-IRON
                            </span>
                          )}
                        </div>
                        <p className="text-xs sm:text-sm font-medium text-[var(--ink-primary)] truncate mt-0.5">
                          {item.name}
                        </p>
                        <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-[var(--ink-secondary)]">
                          <span
                            className="inline-block w-2.5 h-2.5 border border-[var(--border-strong)] shrink-0"
                            style={{ backgroundColor: item.dominantHex }}
                          />
                          <span className="truncate uppercase">{item.primaryColor}</span>
                          <span className="text-[var(--ink-muted)]">· F{item.formality}/5</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {onSwapSlot && !isLocked && (
                        <button
                          type="button"
                          onClick={() => onSwapSlot(slotKey, item.id)}
                          title={`Cycle to next look with a different ${role.toLowerCase()}`}
                          className="action-cell px-2 py-1.5 text-[10px]"
                        >
                          [SWAP]
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onToggleLock(item.id)}
                        title={isLocked ? "Unlock piece" : "Pin piece & reroll others"}
                        className={`px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] border shrink-0 ${
                          isLocked
                            ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                            : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[var(--signal-primary)]"
                        }`}
                      >
                        <span className="sm:hidden">{isLocked ? "[PINNED]" : "[PIN]"}</span>
                        <span className="hidden sm:inline">{isLocked ? "[■ PINNED]" : "[PIN]"}</span>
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
                className="w-full px-3 py-2 border border-[var(--border-strong)] bg-[var(--bg-void)] hover:border-[var(--signal-primary)] flex items-center justify-between gap-2 text-[11px] text-[var(--ink-secondary)]"
              >
                <span className="flex items-center gap-2 font-semibold min-w-0 uppercase tracking-[0.06em]">
                  <span className="text-[var(--signal-primary-ink)]">[METRICS]</span>
                  <span className="truncate">
                    SCORE <strong className="text-[var(--ink-primary)]">{outfit.totalScore}/99</strong> · PEEL {outfit.peeledScore}
                  </span>
                  {outfit.cautions.length > 0 && (
                    <span className="px-1.5 py-0.5 text-[10px] bg-[var(--signal-orange)] text-[var(--ink-on-accent)] font-bold shrink-0">
                      [! {outfit.cautions.length}]
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                  {metricsOpen ? "▲" : "▼"}
                </span>
              </button>

              {metricsOpen && (
                <div className="border-x border-b border-[var(--border-strong)] bg-[var(--bg-void)] p-3 space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {metrics.map((m) => (
                      <div key={m.label} className="space-y-1">
                        <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--ink-secondary)] uppercase">
                          <span className="truncate">{m.label}</span>
                          <span className="font-semibold text-[var(--ink-primary)] shrink-0">
                            {m.val}/{m.max}
                          </span>
                        </div>
                        <div className="h-1.5 bg-[var(--bg-panel)] border border-[var(--border-grid)] overflow-hidden">
                          <div
                            className="h-full bg-[var(--signal-primary)]"
                            style={{ width: `${Math.min(100, Math.round((m.val / m.max) * 100))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  {(outfit.whyItWorks.length > 1 || outfit.cautions.length > 0) && (
                    <div className="pt-2 border-t border-[var(--border-grid)] space-y-1.5 text-[11px]">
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
          <div className="pt-3 border-t border-[var(--border-grid)] flex flex-wrap items-center justify-between gap-2">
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
                className="flex-1 sm:flex-initial action-cell action-cell--volt justify-center min-h-[40px] px-4 whitespace-nowrap"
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
                className="action-cell justify-center min-h-[40px] whitespace-nowrap"
              >
                BRIEF WEAR
              </button>
            </div>

            <div className="flex items-center gap-1 flex-wrap">
              {onToggleShortlist && (
                <button
                  type="button"
                  onClick={() => onToggleShortlist(outfit)}
                  title={isShortlisted ? "Remove from shortlist" : "Save look to shortlist to compare"}
                  className={`min-h-[38px] px-2.5 py-1.5 border text-[11px] font-semibold uppercase tracking-[0.06em] ${
                    isShortlisted
                      ? "bg-[var(--signal-primary)] text-[var(--ink-on-accent)] border-[var(--signal-primary)]"
                      : "bg-[var(--bg-void)] text-[var(--ink-secondary)] border-[var(--border-strong)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[var(--signal-primary)]"
                  }`}
                >
                  <span className="sm:hidden">{isShortlisted ? "[★]" : "[☆]"}</span>
                  <span className="hidden sm:inline">{isShortlisted ? "[★ SAVED]" : "[SHORTLIST]"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onFeedback(outfit, "boost")}
                title="Boost pairwise affinity for these garments"
                aria-label="Boost outfit affinity"
                className="min-h-[38px] min-w-[38px] px-2.5 py-1.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[var(--ink-secondary)] hover:bg-[var(--signal-primary)] hover:text-[var(--ink-on-accent)] hover:border-[var(--signal-primary)] text-xs font-bold"
              >
                [+]
              </button>
              <button
                type="button"
                onClick={() => onFeedback(outfit, "skip")}
                title="Penalize this pairing"
                aria-label="Downrank outfit affinity"
                className="min-h-[38px] min-w-[38px] px-2.5 py-1.5 bg-[var(--bg-void)] border border-[var(--border-strong)] text-[var(--ink-secondary)] hover:bg-[var(--signal-crimson)] hover:text-[var(--ink-primary)] hover:border-[var(--signal-crimson)] text-xs font-bold"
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
                  className="min-h-[38px] action-cell action-cell--crimson whitespace-nowrap"
                >
                  ARCHIVE [X]
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

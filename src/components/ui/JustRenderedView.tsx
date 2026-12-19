"use client";

import React, { useEffect, useRef, useState } from "react";
import { HeimdallModuleLoader } from "@/components/ui/HeimdallLoader";
import { DialogSurface } from "@/components/ui/DialogSurface";
import { FoldRegion } from "@/components/ui/FoldRegion";
import { useImageLightbox } from "@/components/ui/ImageLightbox";
import { useDialogSurface } from "@/hooks/useDialogSurface";
import { appendMediaVersion, getDegradedBadgeInfo, toMediaVersion } from "@/shared/media-url";
import {
  buildRenderBatchBlocks,
  formatRenderGroupCount,
  formatRenderGroupLabel,
} from "@/shared/render-groups";
import type { RenderBatch, RenderBatchItem } from "@/types";

interface JustRenderedViewProps {
  jobId: string;
  onClose: () => void;
}

interface RenderBatchResponse {
  ok?: boolean;
  batch?: RenderBatch;
  error?: string;
}

const JOB_TYPE_LABELS: Record<RenderBatch["jobType"], string> = {
  "lookbook.render": "LIVE LOOKBOOK",
  "bake_queue.flush": "BAKE QUEUE FLUSH",
  "triptych.run": "3-UP TRIPTYCH",
  "antigravity.bake": "ANTIGRAVITY BAKE",
};

const RENDER_GRID_CLASS =
  "grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-[1px] bg-[var(--border-grid)] border border-[var(--border-chassis)]";

function RenderedItemCard({
  item,
  ordinal,
  onOpen,
}: {
  item: RenderBatchItem;
  ordinal: number;
  onOpen: (item: RenderBatchItem, src: string) => void;
}) {
  const src = item.filePath
    ? appendMediaVersion(item.filePath, toMediaVersion(item.createdAt))
    : null;
  const degraded = getDegradedBadgeInfo(item.renderMeta);
  const number = String(ordinal).padStart(2, "0");

  return (
    <li className="min-w-0 bg-[var(--bg-panel)] flex flex-col">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-grid)]">
        <span className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
          ITEM {number}
        </span>
        {degraded && (
          <span
            className={`vinyl-sticker vinyl-sticker--seam text-[0.625rem] ${degraded.toneClass}`.trim()}
            title={degraded.title}
          >
            {degraded.label}
          </span>
        )}
      </div>

      {src ? (
        <button
          type="button"
          onClick={() => onOpen(item, src)}
          className="block w-full aspect-[4/5] bg-[var(--bg-void)] border-b border-[var(--border-grid)] overflow-hidden cursor-zoom-in focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)]"
          aria-label={`Inspect lookbook: ${item.title}`}
        >
          <img
            src={src}
            alt={item.title}
            loading="lazy"
            className="w-full h-full object-contain block"
          />
        </button>
      ) : (
        <div
          className="aspect-[4/5] chamber-halftone border-b border-[var(--border-grid)] p-4 grid place-items-center text-center"
          role="img"
          aria-label={`${item.title} is no longer available`}
        >
          <span className="text-[0.625rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
            LOOKBOOK NO LONGER AVAILABLE
          </span>
        </div>
      )}

      <div className="px-3 py-2.5 min-w-0 flex-1">
        <h3
          className="font-display text-base font-bold uppercase tracking-[0.02em] text-[var(--ink-primary)] break-words"
          title={item.title}
        >
          {item.title}
        </h3>
        <div className="mt-1 text-[0.625rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] tabular-nums">
          {item.unavailable ? "DELETED OR REPLACED" : `#${item.signatureHash.slice(0, 6)}`}
        </div>
      </div>
    </li>
  );
}

export function JustRenderedView({ jobId, onClose }: JustRenderedViewProps) {
  const { openLightbox } = useImageLightbox();
  const [batch, setBatch] = useState<RenderBatch | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ status: number | null; message: string } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const { surfaceRef } = useDialogSurface<HTMLDivElement>({
    open: true,
    onClose,
    initialFocusRef: closeButtonRef,
  });

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setBatch(null);

    void (async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/rendered`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (res.status === 401) {
          window.location.assign("/login");
          return;
        }
        const data = (await res.json().catch(() => null)) as RenderBatchResponse | null;
        if (!res.ok || !data?.ok || !data.batch) {
          if (!controller.signal.aborted) {
            setError({
              status: res.status,
              message:
                res.status === 404
                  ? "That render record has expired or is no longer available."
                  : res.status === 409
                    ? "This render is still in progress."
                    : data?.error || `Could not load this render batch (HTTP ${res.status}).`,
            });
          }
          return;
        }
        if (!controller.signal.aborted) setBatch(data.batch);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        if (!controller.signal.aborted) {
          setError({ status: null, message: "Network error while loading this render batch." });
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [jobId, reloadToken]);

  function handleInspect(item: RenderBatchItem, src: string) {
    const degraded = getDegradedBadgeInfo(item.renderMeta);
    openLightbox({
      src,
      alt: item.title,
      title: item.title,
      subtitle: degraded
        ? `${degraded.label} · ${degraded.title}`
        : `JUST RENDERED · ${JOB_TYPE_LABELS[batch?.jobType ?? "lookbook.render"]}`,
      badge: "1:1 LOOKBOOK // JUST RENDERED",
      surface: "dark",
    });
  }

  const renderedCount = batch?.renderedCount ?? 0;
  const blocks = batch ? buildRenderBatchBlocks(batch) : [];
  const isGrouped = blocks.some((block) => block.kind === "group");

  return (
    <DialogSurface>
    <div
      ref={surfaceRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="just-rendered-title"
      className="fixed inset-0 z-[80] flex flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)] pt-safe px-safe pb-safe"
    >
      <header className="shrink-0 border-b border-[var(--border-grid)] bg-[var(--bg-panel)]">
        <div className="chrome-cap-strip">
          <span className="dymo-punch">SYS.RENDER // JUST RENDERED</span>
          <span className="dymo-punch tabular-nums">
            {batch
              ? `[${renderedCount} ITEM${renderedCount === 1 ? "" : "S"}]`
              : loading
                ? "[OPENING]"
                : "[NO BATCH]"}
          </span>
        </div>
        <div className="max-w-6xl mx-auto px-3 sm:px-5 py-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="just-rendered-title"
              className="font-editorial font-normal text-xl sm:text-2xl text-[var(--ink-primary)] leading-tight"
            >
              Just rendered
            </h2>
            <p className="text-[0.6875rem] uppercase tracking-[0.06em] text-[var(--ink-secondary)] mt-1">
              {batch
                ? `${JOB_TYPE_LABELS[batch.jobType]} · ${batch.renderedCount} OF ${batch.requestedCount} REQUESTED`
                : loading
                  ? "RESOLVING THIS RENDER BATCH"
                  : "RENDER RECORD UNAVAILABLE"}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close Just Rendered view"
            className="action-cell action-cell--crimson px-2.5 py-1.5 text-xs shrink-0"
          >
            CLOSE [X]
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pb-3">
        <div className="max-w-6xl mx-auto px-3 sm:px-5 py-3 sm:py-4">
          {loading && (
            <HeimdallModuleLoader
              label="JUST RENDERED // LOADING BATCH"
              detail="Resolving every lookbook produced by this render..."
            />
          )}

          {!loading && error && (
            <div className="chamber-halftone border border-[var(--border-grid)] p-5 sm:p-6 space-y-3">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.08em] text-[var(--signal-orange)]">
                {error.status === 409 ? "RENDER IN PROGRESS" : "RENDER RECORD UNAVAILABLE"}
              </div>
              <p className="text-xs text-[var(--ink-primary)] break-words">{error.message}</p>
              <div className="flex flex-wrap items-center gap-2">
                {error.status !== 404 && error.status !== 409 && (
                  <button
                    type="button"
                    onClick={() => setReloadToken((value) => value + 1)}
                    className="action-cell px-3 py-1.5 text-[0.6875rem]"
                  >
                    RETRY LOAD
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  className="action-cell px-3 py-1.5 text-[0.6875rem]"
                >
                  CLOSE
                </button>
              </div>
            </div>
          )}

          {!loading && !error && batch && batch.items.length === 0 && (
            <div className="chamber-halftone border border-[var(--border-grid)] p-5 sm:p-6 space-y-2">
              <div className="text-[0.6875rem] font-bold uppercase tracking-[0.08em] text-[var(--ink-primary)]">
                NO RENDERED LOOKBOOKS IN THIS BATCH
              </div>
              <p className="text-xs text-[var(--ink-secondary)]">
                This render did not save any lookbook items. Close this view to return to where you
                started.
              </p>
            </div>
          )}

          {!loading && !error && batch && batch.items.length > 0 && (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[0.625rem] uppercase tracking-[0.08em] text-[var(--ink-secondary)]">
                <span>
                  Exhibits saved by this render. Select any image to inspect it full-screen.
                </span>
                <span className="tabular-nums">
                  {batch.items.length} RENDERED
                  {batch.requestedCount > batch.renderedCount
                    ? ` · ${batch.requestedCount - batch.renderedCount} NOT RENDERED`
                    : ""}
                </span>
              </div>
              {isGrouped ? (
                <div className="flex flex-col gap-3">
                  {blocks.map((block) =>
                    block.kind === "group" ? (
                      <FoldRegion
                        key={`group-${block.group.id}`}
                        unitId={`render-group:${block.group.id}`}
                        label={`${formatRenderGroupLabel(block.group)} — ${formatRenderGroupCount(
                          block.group,
                          block.items.length
                        )}`}
                        title={`SYS.RESULT // ${formatRenderGroupLabel(block.group)}`}
                        meta={
                          <span className="dymo-punch tabular-nums">
                            {formatRenderGroupCount(block.group, block.items.length)}
                          </span>
                        }
                        defaultOpen
                        className="min-w-0"
                        bodyClassName="mt-2"
                      >
                        <ol className={RENDER_GRID_CLASS}>
                          {block.items.map(({ item, ordinal }) => (
                            <RenderedItemCard
                              key={item.signatureHash}
                              item={item}
                              ordinal={ordinal}
                              onOpen={handleInspect}
                            />
                          ))}
                        </ol>
                      </FoldRegion>
                    ) : (
                      <ol
                        key={`singles-${block.items[0]?.item.signatureHash ?? "empty"}`}
                        className={RENDER_GRID_CLASS}
                      >
                        {block.items.map(({ item, ordinal }) => (
                          <RenderedItemCard
                            key={item.signatureHash}
                            item={item}
                            ordinal={ordinal}
                            onOpen={handleInspect}
                          />
                        ))}
                      </ol>
                    )
                  )}
                </div>
              ) : (
                <ol className={RENDER_GRID_CLASS}>
                  {blocks
                    .flatMap((block) => block.items)
                    .map(({ item, ordinal }) => (
                      <RenderedItemCard
                        key={item.signatureHash}
                        item={item}
                        ordinal={ordinal}
                        onOpen={handleInspect}
                      />
                    ))}
                </ol>
              )}
            </>
          )}
        </div>
      </div>
    </div>
    </DialogSurface>
  );
}

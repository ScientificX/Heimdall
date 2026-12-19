"use client";

import React, { useId, useState, type ReactNode } from "react";

export interface FoldRegionProps {
  /** Stable unit id, also exposed as data-fold-unit for verification hooks. */
  unitId: string;
  /** Accessible name of the region (the toggle announces its expanded state). */
  label: string;
  /** Visible chrome title rendered in the existing dymo-punch style. */
  title: ReactNode;
  /** Live status/count chips carried in the header at rest. */
  meta?: ReactNode;
  /** Initial disclosure state. The placement owns this default. */
  defaultOpen: boolean;
  /** The body is always mounted; folding only hides it from layout and AT. */
  children: ReactNode;
  className?: string;
  headerClassName?: string;
  bodyClassName?: string;
}

/**
 * The single fold presentation primitive.
 *
 * The whole chrome strip is one native button. Its body stays mounted (so
 * polling, drafts, selections and effects keep running) and is removed from
 * layout and the accessibility tree with native `hidden` + `inert` while
 * folded. There is no transition: the design system's snap is immediate.
 */
export function FoldRegion({
  unitId,
  label,
  title,
  meta,
  defaultOpen,
  children,
  className,
  headerClassName,
  bodyClassName,
}: FoldRegionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();

  return (
    <div className={className} data-fold-unit={unitId} data-fold-state={open ? "open" : "folded"}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
        className={`chrome-cap-strip min-h-11 w-full cursor-pointer text-left focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--signal-volt)] md:min-h-0 ${
          headerClassName ?? ""
        }`.trim()}
      >
        <span className="dymo-punch min-w-0">{title}</span>
        <span className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {meta}
          <span
            aria-hidden="true"
            className={`dymo-punch shrink-0 tabular-nums ${
              open ? "" : "bg-[var(--signal-volt)] text-[#090A0D]"
            }`.trim()}
          >
            {open ? "FOLD [-]" : "OPEN [+]"}
          </span>
        </span>
      </button>
      <div
        id={bodyId}
        hidden={!open}
        inert={!open ? true : undefined}
        className={bodyClassName}
        data-fold-body
      >
        {children}
      </div>
    </div>
  );
}

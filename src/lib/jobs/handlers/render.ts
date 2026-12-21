import { FatalJobError } from "../queue/errors";
import {
  confirmJobRenderCredit,
  releaseJobRenderCredit,
  reserveJobRenderCredit,
} from "../queue/credit-settlement";
import { getAllGarments } from "../../db";
import { generateLiveLookbookIfEnabled } from "../../lookbook/generator";
import type { JobHandlerContext, JobStageOutcome } from "../queue/state";
import type { DayMode, OutfitSlots } from "../../../types";

/**
 * @module lib/jobs/handlers/render
 *
 * OWNS:
 *   `lookbook.render` single-outfit job handler and shared `normalizeDayMode()`
 *   helper used by render and bake-queue flush handlers.
 *
 * COLLABORATORS:
 *   - Upstream: `../db`, `../lookbook/generator`, `./credit-settlement`, `./errors`
 *   - Siblings: wired by `./handlers.ts`; `normalizeDayMode()` reused by `./handlers-bake-flush.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Credit reservation/confirm/release callbacks pass `releaseOnError: false` so terminal `writeTerminalJob()` owns durable refund settlement on crashes.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - `INVALID_SLOTS` on one-piece dress/jumpsuit -> `isOnePiece` check on `baseTop.category`
 *   - Render fails without refunding credit -> `credit.reserve` / `credit.release` callbacks + `./credit-settlement.ts`
 */

const VALID_DAY_MODES = new Set<DayMode>([
  "office_smart",
  "zero_iron_rush",
  "sharp_tailoring",
  "casual_weekend",
  "evening_drinks",
]);

export function normalizeDayMode(raw: unknown): DayMode {
  return typeof raw === "string" && VALID_DAY_MODES.has(raw as DayMode)
    ? (raw as DayMode)
    : "office_smart";
}

interface LookbookRenderPayload {
  signatureHash?: string;
  dayMode?: string;
  regenerate?: boolean;
  rotationSalt?: string;
  excludeBackdropIds?: string[];
  slotIds?: {
    baseTop?: string;
    midLayer?: string | null;
    blazer?: string | null;
    outerwear?: string | null;
    trousers?: string | null;
    footwear?: string;
  };
}

export async function handleLookbookRenderJob(
  ctx: JobHandlerContext
): Promise<JobStageOutcome> {
  const payload = (ctx.job.payload || {}) as unknown as LookbookRenderPayload;
  const ids = payload.slotIds || {};
  const byId = new Map(getAllGarments().map((g) => [g.id, g]));
  const baseTop = ids.baseTop ? byId.get(ids.baseTop) : undefined;
  const trousers = ids.trousers ? byId.get(ids.trousers) || null : null;
  const footwear = ids.footwear ? byId.get(ids.footwear) : undefined;
  const isOnePiece = baseTop?.category === "dress_jumpsuit";

  if (!baseTop || (!isOnePiece && !trousers) || !footwear) {
    throw new FatalJobError("Missing required garment slots.", { code: "INVALID_SLOTS" });
  }

  const slots: OutfitSlots = {
    baseTop,
    midLayer: ids.midLayer ? byId.get(ids.midLayer) || null : null,
    blazer: ids.blazer ? byId.get(ids.blazer) || null : null,
    outerwear: ids.outerwear ? byId.get(ids.outerwear) || null : null,
    trousers: isOnePiece ? null : trousers,
    footwear,
  };

  const res = await generateLiveLookbookIfEnabled(slots, ctx.job.traceId, {
    dayMode: normalizeDayMode(payload.dayMode),
    replaceExisting: Boolean(payload.regenerate),
    rotationSalt: typeof payload.rotationSalt === "string" ? payload.rotationSalt : undefined,
    excludeBackdropIds: Array.isArray(payload.excludeBackdropIds)
      ? payload.excludeBackdropIds.map((id) => String(id)).filter(Boolean)
      : undefined,
    credit: {
      reserve: (source) =>
        reserveJobRenderCredit({
          jobId: ctx.job.id,
          userId: ctx.user.id,
          userSlug: ctx.user.slug,
          source,
          effectiveCap: ctx.user.dailyRenderQuota,
        }),
      confirm: () => {
        confirmJobRenderCredit(ctx.job.id);
      },
      release: () => {
        releaseJobRenderCredit(ctx.job.id, "lookbook_render_failed");
      },
      releaseOnError: false,
    },
  });
  if (!res.ok) {
    ctx.updateProgress({
      result: {
        provider: res.provider,
        model: res.model,
      },
    });
    throw new FatalJobError(res.reason || "Lookbook render failed.", {
      code: "RENDER_FAILED",
    });
  }

  return {
    outcome: "completed",
    result: {
      filePath: res.filePath,
      provider: res.provider,
      model: res.model,
    },
    progressDone: 1,
    progressTotal: 1,
    progressLabel: "Lookbook cached",
  };
}

# Unified SQLite Job Queue — Phase 3 & Phase 4 Execution Plan

- **Status:** Implemented
- **Date:** `2026-12-17`
- **Repo Baseline:** `HEAD` `e0c6264` (`origin/main`) + pre-existing uncommitted CI/UAT/R2 working-tree edits
- **Backlog IDs:** `HD-032` (Phase 3), `HD-033` (Phase 4); `findings.md` IDs: `[C-02]`, `[H-03]`, `[H-06]`, `[H-08]`, `[H-09]`, `[H-14]`, `[H-33]`, `[M-07]`, `[M-08]`; deferred: `[H-34]`, `[H-35]`
- **Related:** `AGENTS.md`, [docs/ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [docs/MULTI_USER_AND_ENRICHMENT_PLAN.md](../MULTI_USER_AND_ENRICHMENT_PLAN.md), [docs/LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md](../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md), [docs/HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [docs/LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [docs/DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md); follow-up: [2026-12-18-render-credit-ledger-and-crash-recovery.md](2026-12-18-render-credit-ledger-and-crash-recovery.md) (`HD-035`/`HD-036` — credit settlement & crash recovery on top of this queue)
- **Execution Order:** Step 0 (persist plan & sync trackers) → Phase 3 (`HD-032`: enrichment, re-tag & single upload + Phase 3 verification) → Phase 4 (`HD-033`: external reconciler, Antigravity, logs, unified poller, admin monitor & legacy cleanup) + final verification & documentation

---

## 1. Context & Product-Direction Rationale

Phases 1 and 2 (`da9fc43`..`e0c6264`) established the durable SQLite job scheduler (`data/system/jobs.db`), concurrency pools (`cv_sidecar`, `imgen_gateway`, `vlm_tagger`, `io_local`, `antigravity_rpc`), lease recovery, `wardrobe.db:bake_queue`, and queue migration for `triptych.run`, `lookbook.render`, and `bake_queue.flush`.

Remaining background and batch operations still rely on per-tenant JSON files (`enrichment_jobs.json`, `retag_queue.json`, `antigravity_jobs.json`), in-memory buffering of multi-file/ZIP uploads, uncoordinated per-component polling timers, and synchronous UI-coupled Antigravity or OpenSearch maintenance operations. Completing Phase 3 and Phase 4 brings the entire asynchronous and batch workload surface under the unified two-layer persistence model, eliminates critical and high-severity reliability/concurrency hazards, and consolidates client polling and admin observability.

---

## 2. Locked Decisions & Non-Goals

- **No extra infrastructure services:** Single Node 22 standalone process (`1024m`), single-worker Python CV sidecar (`1792m`, `--workers 1`), `cloudflared` (`192m`). Zero Redis or external broker dependencies.
- **Two-layer durable storage:**
  - Global queue execution state lives in `data/system/jobs.db` (never store raw image/ZIP bytes, base64 payloads, or plaintext secrets in `payload_json` or `checkpoint_json`).
  - User-editable staging backlogs live per tenant in `wardrobe.db`: `bake_queue`, `enrichment_batches`, `enrichment_draft_items`, `retag_queue`, and `retag_queue_meta`.
  - Transient uploads and intermediate sheets spool under `data/cache/uploads/<jobId>/` and `data/cache/jobs/<jobId>/`.
- **Zero `getDbRevision()` thrash on staging writes:** Mutations and one-time legacy JSON migrations for `enrichment_batches`, `enrichment_draft_items`, `retag_queue`, and `retag_queue_meta` must never call `invalidateContextCaches()` / bump `getDbRevision()`. Only committed `garments` mutations invalidate outfit scoring caches.
- **Pure-sync SQLite transactions & `globalThis` singletons:** All `BEGIN IMMEDIATE ... COMMIT` blocks remain synchronous with zero `await`s; mutable queue/reconciler state stays on `globalThis`; relative imports inside `src/lib/*.ts`.
- **Sync compatibility:** Existing sync callers (`POST /api/upload`, `rotate_item`, `resegment_item`, `commit_job`, `prune_logs`, `flush_bake_queue` Antigravity dispatch, and `sync=1` / `body.sync === true`) continue to return completed/dispatched `200` results unless `async=1` / `async: true` is passed. `backfill_opensearch` defaults to `202` async with `sync: true` opt-in (matching `retag.batch` and `enrichment.retag`).
- **Priority tiers:** `100` (`upload.single`, `enrichment.transform_item`, `triptych.slice`), `90` (`lookbook.render`, direct `antigravity.bake`), `80` (`enrichment.commit`, `triptych.compose`, `triptych.generate`), `50` (`enrichment.import`, `bake_queue.flush`, `enrichment.retag`, queue `antigravity.bake`), `40` (`retag.batch`), `20` (`logs.backfill`, `logs.prune`).
- **Explicit non-goals / deferred:**
  - `[H-34]` (ASGI body-size middleware, streaming `build_contact_sheets`, `_frame_portrait_panel` resize-before-pad) and `[H-35]` (`OnnxSessionManager` lock contention & active-inference refcount) in `services/enrichment-worker/`.
  - Refactoring `runSingleTriptychTriplet` (`HD-030`) to hop across `cv_sidecar` and `imgen_gateway`.
  - Autonomous scheduled jobs (`HD-001`–`HD-003`) and SSE/WebSockets.

---

## 3. Current Baseline, Constraints & Risks

- **Baseline committed:** `jobs.db` schema (including `waiting_external`, `external_ref`, `next_poll_at_ms`), `src/app/api/jobs/**`, `src/instrumentation.ts`, `bake_queue` SQLite migration, `lookbook-prompts.ts`, `HD-013`, `HD-030`, `HD-031`, `HD-005` (`node:test`), and `_get_compute_semaphore()` in `services/enrichment-worker/app.py`.
- **Pre-existing dirty working tree:** Preserve unrelated CI/UAT/R2 uncommitted edits across the repository; make only surgical additive updates to `AGENTS.md`, `scripts/ops/sync-state-to-r2.sh`, and `scripts/ops/hydrate-state-from-r2.sh`.
- **Key traps mitigated in design:**
  - `findMissingSpoolPaths` inspects `payload` and `checkpoint`: strip `uploadSpool` before requeuing past `normalize` so crash recovery during `tag`/`segment` never triggers `SPOOL_MISSING`.
  - Test stubs return valid PNG bytes inside `*WebpBase64` fields: validate decoded buffers with `detectImageMagic` rather than assuming WebP-only headers.
  - Do not call `insertGarmentsBatch` inside an outer `BEGIN IMMEDIATE` transaction; use a single-transaction atomic commit helper in `src/lib/db/index.ts`.

---

## 4. Target Design

### Phase 3 (`HD-032`)
1. **Queue & type extensions (`src/types/index.ts`, `src/lib/jobs/queue.ts`):** `EnrichmentJobStatus` includes `"committing"`, `EnrichmentItemDraft.cardRotated`, optional `EnrichmentWorkerHealth.workerUrl`, `generateJobId()`, optional `EnqueueJobSpec.id`, and `findLatestJobByIdempotencyKey()`.
2. **Per-tenant SQLite staging & targeted VLM patch (`src/lib/db/index.ts`):**
   - `enrichment_batches`, `enrichment_draft_items`, `retag_queue`, `retag_queue_meta` with one-time idempotent `.migrated` imports from `enrichment_jobs.json` and `retag_queue.json`.
   - `updateGarmentVlmFieldsBatch` / `updateGarmentVlmFields` (`[H-08]`): targeted `UPDATE garments SET ... WHERE id = ?` for VLM-owned columns only, skipping deleted rows cleanly.
   - `commitEnrichmentGarmentsAtomically`: single atomic transaction verifying `status = 'committing'`, inserting garments, updating draft rows, promoting `retag_queue` drafts, and marking batch `committed`.
3. **Contact-sheet order preservation (`[C-02]`):** `preserve_order` / `preserveOrder` flag on `/normalize-batch` and `build_contact_sheets`, paired with deterministic `01_`..`09_` prefix parsing (`mapNormalizedItemsByPrefix`) in `src/lib/enrichment/retag-queue.ts`.
4. **Enrichment, re-tag & upload jobs (`src/lib/enrichment/jobs.ts`, `src/lib/enrichment/retag-queue.ts`, `src/lib/jobs/handlers.ts`, `src/app/api/enrichment/route.ts`, `src/app/api/upload/route.ts`):**
   - `enrichment.import` (`normalize` → `tag` → `segment` processing 1–2 items per claim so priority-`100` jobs preempt cleanly).
   - `enrichment.retag`, `enrichment.transform_item` (priority `100`), `enrichment.commit` (`[H-09]` atomic `awaiting_review` → `committing` transition), `deleteEnrichmentJob` strict ID/prefix validation (`[H-06]`), and `[M-08]` `cardRotated` double-rotation guard.
   - `retag.batch` (`prep` → `tag` up to 9 items/tick, sheet JPEG spooled under `data/cache/jobs/<jobId>/`, dead-garment/missing-batch pruning).
   - `upload.single` (`tag` → `segment` at priority `100`, disk-spooled input, worker-down fallback).
   - Per-endpoint rate limits (`10/min` enrichment multipart, `30/min` single upload), `300 MB` aggregate multi-file upload cap, spool budget checks (`assertSpoolBudget`), `sanitizeTraceId`, and non-admin `workerUrl` stripping (`[M-07]`).

### Phase 4 (`HD-033`)
1. **Server-side `waiting_external` reconciler (`src/lib/jobs/queue.ts`):** Pluggable `registerExternalJobReconciler` on `globalThis`, `5s` sweep in `onFallbackTick()`, per-job concurrency guard, `waitForJob(..., { stopOnWaitingExternal })`, and `reconcileDueExternalJobsOnce()`.
2. **Antigravity Bridge migration (`src/lib/antigravity/bridge.ts`, `src/app/api/actions/route.ts`, `src/app/api/state/route.ts` — `[H-14]`):** Migrate `antigravity_jobs.json` → `jobs.db` (`antigravity.bake`), preserve all grace windows (`45s` startup, `30s` idle settle, `10m` unverified child retry, `30m` late recovery) and `HD-013` `replaceExisting`/`rotationSalt`/`minMtimeMs`/`replaceMatching`, and remove lazy `syncAntigravityJobs()` from `GET /api/state`.
3. **Log maintenance jobs (`src/app/api/logs/route.ts`, `src/lib/jobs/handlers.ts`):** `logs.backfill` and `logs.prune` (priority `20`), strict `override` credential key rejection so no secrets enter `jobs.db`, and `sanitizeTraceId` (`[H-03]`).
4. **Unified `useJobsPoller` hook (`src/hooks/useJobsPoller.ts`) & Admin Job Queue panel (`src/components/admin/AdminJobQueuePanel.tsx`, `src/app/admin/page.tsx`):** Single visibility-aware `2000ms` chained `setTimeout` + `AbortController` poller replacing the 4 independent loops across `page.tsx`, `StarterTriptychPanel.tsx`, and `OnboardingEnrichmentView.tsx`; add `[04] JOB QUEUE` tab in `/admin` adhering strictly to `docs/DESIGN_SYSTEM.md`.
5. **Cleanup & documentation:** Remove the 5 retired JSONs from `scripts/ops/sync-state-to-r2.sh`, update `scripts/verify/antigravity-security.mjs` and `src/components/queues/QueuesHubView.tsx:238`, and sync HLD, LLD, roadmap, `AGENTS.md`, and `findings.md`.

---

## 5. Verification & Test Plan

- `npm run typecheck`
- `npm run test:all` (extending `tests/lib/enrichment-and-tagger.test.ts`, `tests/lib/job-queue-and-handlers.test.ts`, `tests/lib/antigravity.test.ts`, `tests/api/jobs-triptych-enrichment-upload.test.ts`, `tests/api/auth-admin-media-logs.test.ts`, `tests/api/state-and-actions.test.ts`, and `scripts/verify/antigravity-security.mjs`)
- `python3 -m py_compile services/enrichment-worker/app.py services/enrichment-worker/pipeline.py` (plus `npm run test:worker` if worker venv is present)
- `DOCKER_BUILD=1 npm run build` (verifying `.next/server/instrumentation.js`)
- `node scripts/tools/generate-architecture-diagram.mjs --check`
- `bash -n scripts/ops/sync-state-to-r2.sh scripts/ops/hydrate-state-from-r2.sh`
- Design-system hard-ban grep check on modified and new UI files (`src/components/admin/AdminJobQueuePanel.tsx`, `src/**/*.tsx`, `src/**/*.css`)

---

## 6. Open Questions / Re-plan Triggers

- None open before execution. Re-plan if `tests/scripts/uat-pipeline.test.ts` explicitly enforces the 5 retired JSON filenames inside `sync-state-to-r2.sh`, or if any existing caller breaks on `202` async semantics where sync wasn't explicitly preserved.

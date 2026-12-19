# Render Credit TCC Ledger, `refund_state` Settlement & Crash Recovery

- **Status:** Implemented — Phases 1–2 (HD-036 deferred)
- **Date:** `2026-12-18`
- **Repo Baseline:** `ae67c38` (`main`, after `HD-037` Stage A+B) plus the uncommitted `HD-035` implementation and docs reconciliation in the working tree
- **Backlog IDs:** `HD-035` (Phases 1–2: TCC credit ledger, orthogonal `jobs.refund_state`, `enrichment.commit` crash recovery), `HD-036` (Phase 3: immutable lookbook keys & orphan-media GC); `findings.md`: `[M-10]` (residual closure) + new notes for single-render crash credit leak, dropped/double refund windows, and `enrichment.commit` `SIGKILL` stall
- **Related:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-17-job-queue-phase-3-and-4.md](2026-12-17-job-queue-phase-3-and-4.md), [2026-12-18-folder-structure-and-modularization.md](2026-12-18-folder-structure-and-modularization.md), [../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md](../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md)
- **Execution Order:** Step 0 (persist plan & sync trackers) → Phase 1 (`users.db` ledger → `wardrobe.db` commit proof → `jobs.refund_state` + settlement → render handlers → API/UI "settled" wiring) → Phase 2 (`enrichment.commit` recovery) → verification & doc sync. Phase 3 (`HD-036`) is deferred to a separate follow-up change.
- **Implementation Note (`2026-12-18`):** Phases 1–2 are implemented in the working tree on top of `ae67c38` (pending commit); verified with `npm run typecheck`, `npm run test:all`, and `DOCKER_BUILD=1 npm run build`. HD-036 remains Draft.

---

## 1. Context & Product-Direction Rationale

Heimdall runs one Node 22 process hosting the in-process SQLite job scheduler (`data/system/jobs.db`), plus `data/system/users.db` (`render_usage` quota counters), per-tenant `data/users/<slug>/wardrobe.db`, `MediaStore` (R2 or local), a stateless CV sidecar, and irreversible image-gen gateways. A literal 3PC table does not fit: gateways and R2 cannot `PREPARE`/abort, SQLite WAL gives no atomic cross-DB commit (`ATTACH` is non-atomic in WAL), and holding write locks across a 10–90 s render violates the sync-transaction invariant.

The real gaps left after Phases 1–4 are narrower cross-store windows:

1. **Single-render credit leak on crash** — `generateLiveLookbookIfEnabled()` keeps `reservedCreditDate` only in a JS local; an OOM/`SIGKILL` during the gateway call leaks the credit (`lookbook.render`, `bake_queue.flush` singles).
2. **Dropped refunds** — all 13 refund sites in `src/lib/jobs/queue.ts` call `extractAndStripReservedCredit()` and commit `status = 'failed' | 'cancelled'` *before* calling `releaseReservedRenderCredit()` from RAM; a crash between the two commits (or a swallowed `users.db` error in `maybeRefundReservedCreditAfterCommit()`) loses the refund, and `recoverStaleRunningJobs()` only scans `status = 'running'`.
3. **Double refunds / free renders** — `triptych-baker.ts` calls `refundCheckpointCreditIfToday()` against `users.db` *before* `jobs.db` persists the stripped checkpoint; and `slice` commits lookbooks + unlinks `rawAbsPath` before `jobs.db` clears the reservation, so recovery can refund an already-saved render. `render_usage` is a blind `- 1` counter with no idempotency key.
4. **`enrichment.commit` `SIGKILL` stall** — `enrichment_batches.status = 'committing'` only reverts in an in-process `catch`; a hard kill bricks the batch behind `409`.
5. **In-place lookbook overwrites & orphans** — deterministic keys (`live_<hash>.<ext>`, `trip_<hash>.webp`) are written before the `wardrobe.db` commit, overwriting live images on regen and orphaning objects on failure.

This plan closes (1)–(4) with a **Try-Confirm/Cancel (TCC)** reservation ledger plus an **orthogonal `refund_state` column** on `jobs` (`HD-035`). Item (5) — immutable lookbook filenames + orphan-media GC — is designed in §4.9 but deferred to a separate `HD-036` follow-up.

---

## 2. Locked Decisions & Non-Goals

- **Scope lock (2026-12-18): execute Phases 1–2 only (`HD-035`).** Phase 3 — immutable lookbook keys and orphan-media GC (`HD-036`) — is deferred to a separate follow-up change and is not part of this implementation; §4.9 is retained as the design reference for that follow-up.
- **Option B — orthogonal `refund_state`, not new `JobStatus` values.** `JobStatus` keeps its 7 values. A job’s *outcome* (`failed` / `cancelled`) is decided and committed immediately; its *credit settlement* is tracked separately:
  ```text
  jobs.status:        running ─────────────► failed | cancelled          (outcome, written once)
  jobs.refund_state:  none ──► pending ──► done                          (settlement)
                               └─(same tx as the terminal write, only if a reservation exists)
  ```
  `done` means "settled" — either refunded or confirmed; the authoritative result lives in `users.db:render_credit_reservations.status`.
- **"Terminal" ≠ "settled".** A job is **settled** iff `status ∈ {completed, failed, cancelled}` **and** `refund_state ≠ 'pending'`. Every layer that previously asked "is this job terminal?" for the purpose of *waiting, polling, retrying, pruning, or notifying* switches to the settled predicate via one shared pure helper (`src/shared/job-status.ts`). Outcome-only checks (badges, error copy, HTTP 502 mapping) keep using `status`.
- **Idempotent TCC ledger in `users.db`, `render_usage` kept in lockstep** inside the same transaction so existing quota/admin readers (`getTodayRenderUsage`, `getTriptychQuotaSummary`) are untouched.
- **UTC-midnight rule preserved:** settlement always flips the ledger row `reserved → refunded` (never stuck), but decrements `render_usage` only when `usage_date === todayUtc` (matches the stale-date invariant in `scripts/verify/job-queue.mjs`).
- **Scheduler-owned credit fields leave `checkpoint_json`:** `reservation_key`, `reservation_source`, `reservation_seq` become real `jobs` columns. Legacy rows carrying `checkpoint.reservedCreditDate` are still honored (fallback path) until drained.
- **Per-attempt reservation keys** (`resv:<jobId>:<seq>`, monotonic `reservation_seq`) so a retried job never collides with a previous attempt’s ledger row.
- **Commit proof in `wardrobe.db`** (`committed_reservations`) written inside `commitLookbooksAndDequeueBatch()`, so settlement confirms instead of refunding an already-saved render and a retried `slice` skips duplicate work.
- **Synchronous happy path:** settlement runs immediately after the terminal `COMMIT`; only crashes or `users.db` errors leave `refund_state = 'pending'` for the boot/5 s sweep.
- **Idempotency index unchanged:** `idx_jobs_active_idem` still covers only `queued | running | waiting_external | paused`, so a `failed + pending` job does **not** block a fresh enqueue with the same key (safe because reservation keys are per job + seq).
- **Refund settlement is never user-blocking.** No bake/flush/triptych button, progress strip, or panel state is gated on `refund_state`. A pending refund still counts against `render_usage` until it settles (normally milliseconds; seconds if `users.db` is briefly busy), so only a user already at their cap waits — exactly as if the credit were spent. A *new* job (new triptych, new flush, new render) always gets its own job row and reservation key and is never blocked by another job's pending refund.
- **User-facing surface = notifications only.** The existing failure toast fires as soon as the job fails; a separate `"1 render credit refunded"` toast (plus quota refresh) fires when settlement actually refunds (`refund_outcome = 'refunded'`). No `REFUNDING CREDIT...` state in the triptych panel, no hidden Resume button.
- **Retry/resume of the *same* job while pending:** server-side only — `requeuePausedOrFailedJob()` attempts one synchronous settlement first (so this succeeds in practice); only if `users.db` is still failing does it throw `JobConflictError` (`409`), surfaced through the existing error toast. Resume stays visible.
- **Zero new HTTP routes** (`tests/invariants/design-system.test.ts` route count stays `17`). `tryReserveRenderCredit` / `releaseReservedRenderCredit` remain exported for legacy callers/tests.
- **Non-goals (deferred):** normalizing `checkpoint_json.triplets[]` into a table or child jobs; retiring `seed_catalog.json`; `AbortSignal` fencing into handlers; multi-node workers/Postgres; editing `scripts/migrations/migrate-to-multiuser.mjs` (new `users.db` table is created idempotently in `getUsersDb()`).

---

## 3. Current Baseline, Constraints & Risks

- **Baseline after HD-037:** `HD-037` Stage A (`6166fe8`) + Stage B (`82edf92`..`caa9dc0`) are done, so all paths below are the post-split locations. `MediaStore.statObject` already exists; `HD-037` is the latest implemented backlog ID; `HD-035`/`HD-036` are unblocked (the HD-037 plan asked for this plan's file lists to be remapped once, which is this refresh).
- **Post-HD-037 remap:** `src/lib/db/index.ts` re-exports, but the DDL is in `src/lib/db/schema.ts` and the helpers are in `src/lib/db/repositories.ts`; job handlers remain in `src/lib/jobs/handlers.ts` (with `handlers-enrichment.ts`/`handlers-logs.ts` split out); tests now mirror `tests/lib/{core,db,jobs,lookbook,enrichment}/`. **The new client-safe predicate module must be `src/shared/job-status.ts`**, not `src/lib/job-status.ts` — `src/hooks` and `src/components` may not import `src/lib` (`tests/invariants/architecture-boundaries.test.ts`).
- **Import graph:** `src/lib/db/*` and `src/lib/core/auth.ts` do not import `src/lib/jobs/queue.ts`, so `src/lib/jobs/queue.ts` may import `hasCommittedReservationForSlug` from `../db` and the ledger helpers from `../core/auth` with relative imports.
- **Fail-closed tenancy for recovery reads:** `hasCommittedReservationForSlug(slug, key)` must `validateUserSlug()`, return `false` without creating anything if `wardrobe.db` does not exist (deleted/disabled tenant), reuse `TenantDbPool` (so `closeAllTenantDbs()` still cleans up), and skip `syncCatalogFromSeedIfChanged()`.
- **Single-user mode (`!isMultiUserInitialized()`):** ledger helpers no-op (`reserved: true`, settlement `noop_single_user`); `refund_state` still transitions `pending → done`.
- **Manual `JobHandlerContext` mocks:** 6 test helpers plus `syntheticCtx` in `triptych-baker.ts` build contexts by hand — credit helpers are therefore standalone exports keyed by `jobId`, not new required `JobHandlerContext` members.
- **Composite-predicate blast radius:** today `WAIT_DONE_STATUSES`, `TERMINAL_STATUSES`, `notifyWaiters()`, `waitForJob()`, `pruneTerminalJobsAndSpools()`, `useJobsPoller` (`ACTIVE_JOB_STATUSES` / `TERMINAL_OR_PAUSED_STATUSES`), `log-backfill-format.ts`, and `page.tsx` key off `status` alone. Server waiters/prune/retry and the background poller cadence route through the settled helper; **user-blocking UI gates (`StarterTriptychPanel` `isRunning`, `page.tsx` `activeFlush` → `flushingProgress` → `QueuesHubView` `isFlushing`) deliberately stay on `status`** so a pending refund never disables new bakes.
- **Design system:** read `docs/DESIGN_SYSTEM.md` before touching `AdminJobQueuePanel.tsx` (0 px radius, 0 ms snaps, no `shadow-*`, `backdrop-blur*`, `transition-all`, `duration-*`, `hover:scale-*`).
- **Lookbook IDs vs filenames (deferred HD-036):** keep `lookbooks.id` as `live_<hash>` / `trip_<hash>` (`WHERE id LIKE 'live_%'` and existing ID assertions); only `filePath` gains a nonce.

---

## 4. Target Design

### 4.1 Schemas

**`users.db`** (`src/lib/core/auth.ts` → `getUsersDb()`):
```sql
CREATE TABLE IF NOT EXISTS render_credit_reservations (
  reservation_key TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL,
  user_slug       TEXT NOT NULL,
  job_id          TEXT NOT NULL,
  triplet_index   INTEGER,
  source          TEXT NOT NULL CHECK (source IN ('shared', 'byok')),
  usage_date      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'refunded')),
  created_at_ms   INTEGER NOT NULL,
  updated_at_ms   INTEGER NOT NULL,
  resolved_at_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_rcr_status ON render_credit_reservations(status, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_rcr_job    ON render_credit_reservations(job_id);
```

**`wardrobe.db`** (`src/lib/db/schema.ts` DDL + `src/lib/db/repositories.ts` helpers):
```sql
CREATE TABLE IF NOT EXISTS committed_reservations (
  reservation_key TEXT PRIMARY KEY,
  committed_at_ms INTEGER NOT NULL
);
```
Staging-style table: writes do **not** bump `getDbRevision()` beyond what `commitLookbooksAndDequeueBatch()` already does.

**`jobs.db`** (`src/lib/jobs/queue.ts` → `getJobsDb()`, idempotent `PRAGMA table_info` migration):
```sql
ALTER TABLE jobs ADD COLUMN reservation_key    TEXT;
ALTER TABLE jobs ADD COLUMN reservation_source TEXT;
ALTER TABLE jobs ADD COLUMN reservation_seq    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN refund_state       TEXT NOT NULL DEFAULT 'none';  -- 'none' | 'pending' | 'done'
ALTER TABLE jobs ADD COLUMN refund_attempts    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN refund_error       TEXT;
ALTER TABLE jobs ADD COLUMN refund_outcome     TEXT;  -- 'refunded' | 'refunded_stale' | 'confirmed' | 'noop' (set when refund_state -> 'done')

CREATE INDEX IF NOT EXISTS idx_jobs_refund_pending
  ON jobs(updated_at_ms) WHERE refund_state = 'pending';
```
(`ALTER TABLE ... ADD COLUMN` cannot carry a `CHECK` on existing SQLite tables; validate `refund_state` values in `rowToJob()` and only ever write literals.)

### 4.2 Types & shared predicates

- `src/types/index.ts`:
  - `export type JobRefundState = "none" | "pending" | "done";`
  - `JobRecord` gains `reservationKey: string | null`, `reservationSource: "shared" | "byok" | null`, `refundState: JobRefundState`, `refundOutcome: "refunded" | "refunded_stale" | "confirmed" | "noop" | null`, `refundAttempts: number`, `refundError: string | null`.
  - `PublicJobSummary` exposes `refundState` and `refundOutcome` (omits `reservationKey`, `reservationSource`; `refundError` only for admin `scope=all`).
  - `TriptychJobRecord` / `TriptychJobStatus` unchanged.
  - `JobStageOutcome` (`requeue` / `completed`) gains optional `cleanupSpoolFiles?: string[]`, unlinked strictly **after** the stage-result `COMMIT`.
- **New pure helper `src/shared/job-status.ts`** (CommonJS-testable, shared zone — imported by server code, `src/hooks/useJobsPoller.ts` and `src/app/page.tsx`; must stay free of `node:`/React imports):
  ```ts
  export const ACTIVE_JOB_STATUSES = new Set(["queued", "running", "waiting_external"]);
  export const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);
  export function isRefundPending(j: { refundState?: string | null }): boolean;
  /** Outcome decided AND credit settled. */
  export function isJobSettled(j: { status: string; refundState?: string | null }): boolean;
  /** Still needs polling: active status OR terminal-with-pending-refund. */
  export function isJobInFlight(j: { status: string; refundState?: string | null }): boolean;
  /** Stable phase key for transition detection: "active" | "refund_pending" | <status>. */
  export function jobPhase(j: { status: string; refundState?: string | null }): string;
  /** Toast copy for page.tsx: failure/completion text, merged or standalone "1 render credit refunded" (only when refundOutcome === 'refunded'). */
  export function describeJobTransitionNotice(job: PublicJobSummary, prevPhase: string): { message: string; tone: "done" | "fault"; category: string } | null;
  ```
  `src/shared/log-backfill-format.ts` re-exports / delegates `isActiveJobStatus` to keep its current API.

### 4.3 `users.db` ledger helpers (`src/lib/core/auth.ts`)

All synchronous `BEGIN IMMEDIATE ... COMMIT` on `getUsersDb()`:

| Function | Behavior |
| :--- | :--- |
| `reserveRenderCreditByKey({ reservationKey, userId, userSlug, jobId, tripletIndex?, source, effectiveCap })` | Existing `reserved`/`committed` row → `{ reserved: true, alreadyExists: true }`. Existing `refunded` row → `{ reserved: false }`. Shared: CAS `UPDATE render_usage ... WHERE shared_count < ?`; on `0` changes `ROLLBACK` + `{ reserved: false, usedAfter }`. Else insert ledger row `reserved` + increment counter. |
| `confirmRenderCreditByKey(key)` | `UPDATE ... SET status='committed' WHERE reservation_key=? AND status='reserved'` → `committed \| already_committed \| already_refunded \| not_found \| noop_single_user`. |
| `refundRenderCreditByKey(key)` | `UPDATE ... SET status='refunded' WHERE reservation_key=? AND status='reserved'`; only when `changes === 1` **and** `usage_date === todayUtc`, decrement `render_usage` for that `(user_id, usage_date, source)`. Returns `refunded \| refunded_stale \| already_refunded \| already_committed \| not_found \| noop_single_user`. Calling twice decrements once. |
| `listReservedRenderCredits(limit)` | `status = 'reserved'` rows for boot orphan reconciliation. |
| `pruneResolvedRenderCredits(olderThanMs)` | Deletes `committed`/`refunded` rows past retention (called from the existing retention sweep). |

### 4.4 `wardrobe.db` commit proof (`src/lib/db/repositories.ts`)

- `commitLookbooksAndDequeueBatch(entries, hashes, { replaceMatching?, reservationKey? })` → `INSERT OR IGNORE INTO committed_reservations` inside the existing transaction when `reservationKey` is set and `entries.length > 0`.
- `hasCommittedReservation(key)` (current tenant) and `hasCommittedReservationForSlug(slug, key)` (recovery-safe read per §3).

### 4.5 `jobs.db` settlement (`src/lib/jobs/queue.ts`)

**One terminal writer replaces the 13 duplicated refund blocks** (`cancelJob`, `executeClaimedJob` ×7 paths, `recoverStaleRunningJobs` ×2, `reconcileSingleExternalJobRecord` ×4):

```ts
// inside the caller's existing withImmediateTx
function writeTerminal(db, row, target: "failed" | "cancelled", fields): { job: JobRecord; needsSettlement: boolean }
```
- `needsSettlement = row.reservation_key != null || hasValidLegacyReservedCreditDate(row.checkpoint_json)`.
- Writes `status = target`, `finished_at_ms = now`, error fields, clears lease/poll columns, and sets `refund_state = needsSettlement ? 'pending' : 'none'`. **Does not** strip `reservation_key` or legacy checkpoint keys — the pending row is the durable intent.

After the caller’s `COMMIT`:
- Always: spool cleanup + `logInfo/logWarn` for the outcome (as today).
- If `needsSettlement`: call `settleJobCredit(jobId)` synchronously.
- `notifyWaiters()` fires **only when the job is settled** (either `needsSettlement === false`, or `settleJobCredit` reached `done`).

**`settleJobCredit(jobId): JobRecord | null`** (idempotent, safe to call from anywhere, any number of times):
1. Read row; return if `refund_state !== 'pending'`.
2. Decide via ledger (outside any `jobs.db` tx):
   - `reservation_key` present → if `hasCommittedReservationForSlug(user_slug, key)` then `confirmRenderCreditByKey(key)` else `refundRenderCreditByKey(key)`.
   - Legacy fallback → if `checkpoint.reservedCreditDate === todayUtc`, `releaseReservedRenderCredit(...)` (best-effort; legacy rows are not idempotent and drain once).
   - On throw: `UPDATE jobs SET refund_attempts = refund_attempts + 1, refund_error = ?, updated_at_ms = ? WHERE id = ? AND refund_state = 'pending'`, log `job.credit_settle_failed`, return `null`.
3. `withImmediateTx`: `UPDATE jobs SET refund_state = 'done', refund_outcome = ?, reservation_key = NULL, reservation_source = NULL, refund_error = NULL, checkpoint_json = <legacy keys stripped>, updated_at_ms = ? WHERE id = ? AND refund_state = 'pending' RETURNING *`.
4. Log `job.credit_settled` (`outcome: refunded | refunded_stale | confirmed | noop`), then `notifyWaiters(job)`.

**Sweeps:**
- `settlePendingRefundsOnce(limit = 50)` — `SELECT id FROM jobs WHERE refund_state = 'pending' ORDER BY updated_at_ms LIMIT ?` → `settleJobCredit` each. Called on boot in `ensureJobSchedulerStarted()` (after `recoverStaleRunningJobs({ isBoot: true })`) and every 5 s from `onFallbackTick()` (`lastRefundSweepMs` on the singleton, reset in `closeJobQueue()`).
- `reconcileOrphanedReservedCreditsOnce()` (boot only) — for each `listReservedRenderCredits()` row whose `job_id` is missing, or terminal with `refund_state ≠ 'pending'`, or whose `jobs.reservation_key` no longer equals the ledger key: confirm if `hasCommittedReservationForSlug`, else refund. Covers a crash between the `jobs.db` key write and the `users.db` reserve.

**Status-predicate changes inside `src/lib/jobs/queue.ts`:**
- `notifyWaiters()` and `waitForJob()` readiness: `WAIT_DONE_STATUSES.has(status) && refundState !== 'pending'` (paused unchanged; `stopOnWaitingExternal` unchanged).
- `pruneTerminalJobsAndSpools()`: add `AND refund_state != 'pending'` to the delete CTE and include pending rows in the active-ID set (keep their spool dirs).
- `requeuePausedOrFailedJob()` (`resumeJob` / `retryJob`): if `refund_state = 'pending'`, call `settleJobCredit()` once; if still pending → `JobConflictError("Job is still settling its render credit; retry shortly.")`. On successful requeue reset `refund_state = 'none'`, `refund_attempts = 0`, `refund_error = NULL`.
- `cancelJob()` on an already-terminal pending row: call `settleJobCredit()` once and return the fresh row (no other behavior change).
- `recoverStaleRunningJobs()` requeue path keeps `reservation_key` (the next attempt reuses it); fail paths go through `writeTerminal`.

**Job-scoped credit helpers (exported):**
- `getJobReservationKey(jobId)`.
- `reserveJobRenderCredit({ jobId, userId, userSlug, source, effectiveCap, tripletIndex? })`:
  1. `jobs.db` tx: require `status = 'running'`; reuse existing `reservation_key`, else `reservation_seq += 1`, `reservation_key = 'resv:' || id || ':' || reservation_seq`, `reservation_source = source`. **Commit before touching `users.db`** (intent first).
  2. `reserveRenderCreditByKey(...)`. If `!reserved && !alreadyExists`, clear `reservation_key` (`WHERE reservation_key = ?`).
- `confirmJobRenderCredit(jobId)` — confirm in ledger, then clear `reservation_key`.
- `releaseJobRenderCredit(jobId, reason)` — confirm if committed-proof exists, else refund; clear `reservation_key` only after the ledger call succeeds (rethrow otherwise so the stage fails into `refund_state = 'pending'`).

### 4.6 Render handlers

- **`src/lib/lookbook/generator.ts` (`generateLiveLookbookIfEnabled`)** — optional `opts.credit = { reserve, confirm, release, releaseOnError }`. Pass `reservationKey` to `commitLookbooksAndDequeueBatch`, call `confirm` right after it, and `release` on uncommitted failure only when `releaseOnError !== false`. Without `opts.credit`, keep the legacy `tryReserveRenderCredit` path (direct unit-test callers).
- **`src/lib/jobs/handlers.ts`**
  - `handleLookbookRenderJob` → job-scoped helpers with `releaseOnError: false` (failure flows `running → failed + refund_state: pending → done`).
  - `handleBakeQueueFlushJob` singles → `releaseOnError: true` (a per-item failure settles before advancing; if release throws or the process dies, `reservation_key` stays set and the terminal write picks it up).
  - Remove `reservedCreditDate` / `creditSource` from `BakeFlushCheckpoint` and the `onProgress` plumbing.
- **`src/lib/lookbook/triptych-baker.ts`**
  - Delete `refundCheckpointCreditIfToday()` and all `cp.reservedCreditDate` / `cp.creditSource` writes; drop the fields from `TriptychJobCheckpoint`.
  - `compose` → `reserveJobRenderCredit({ ..., tripletIndex })`; `generate` / `slice` gate on `getJobReservationKey(job.id)` (multi-user) instead of `cp.reservedCreditDate`.
  - `slice`: if `hasCommittedReservation(key)` at entry → skip re-slice/upload/commit, `confirmJobRenderCredit`, hydrate `panelMeta.lookbookUrl` from `getAllLookbooks()`, mark `done`, continue. Otherwise pass `reservationKey` to `commitLookbooksAndDequeueBatch`, then `confirmJobRenderCredit`. **Remove the early `unlinkSafe(rawAbsPath)`**; return `cleanupSpoolFiles: [cp.rawSpoolPath]`.
  - `runSingleTriptychTriplet` → `releaseJobRenderCredit(opts.ctx.job.id, code)` on cancel / non-fatal failure; unlink `cleanupSpoolFiles` after the synthetic checkpoint is persisted.
  - `jobRecordToTriptychJob()` unchanged. `prepareTriptychJobForResume()` runs the pending check (via `resumeJob`'s settle-then-409 guard) **before** deleting the spool dir.

### 4.7 API & UI — notifications only, never blocking

Rule: user-blocking gates stay on `status`; only background polling cadence and toasts look at `refundState` / `refundOutcome`.

| File | Change |
| :--- | :--- |
| `src/app/api/jobs/route.ts` | `status=active` also returns `refund_state = 'pending'` rows (`listJobs({ includeRefundPending: true })`) so the poller can observe settlement. `VALID_JOB_STATUSES` unchanged. |
| `src/app/api/jobs/[id]/route.ts` | No change — `retry`/`resume` already map `JobConflictError` to `409` (only reachable if `users.db` is still failing after the synchronous settle attempt). |
| `src/app/api/triptych/route.ts` | No change — `waitForTriptychJob()` resolves once settled, so sync callers get `502`/`429` after the refund lands. |
| `src/hooks/useJobsPoller.ts` | Background only: keep scheduling polls while any job `isJobInFlight()` (invisible to the user). Fire `onJobTransition(job, prevPhase)` on **every** `jobPhase()` change from an in-flight phase (`active → failed`, `active → completed`, `refund_pending → failed/cancelled`, …). `activeJobs` / `hasActive` exposed to components keep the **status-only** meaning, so nothing that gates UI changes. |
| `src/app/page.tsx` | In `handlePolledJobTransition`: existing failure/completion toasts unchanged (fire on `active → terminal`). Add: when a job reaches a settled phase with `refundOutcome === 'refunded'`, `notify("1 render credit refunded", { tone: "done", category: "CREDIT" })` and refresh state/quota — merged into the failure toast as `"… (1 credit refunded)"` when both happen in the same poll (the normal synchronous path), separate toast when the refund lands later. `activeFlush` detection stays status-only, so `flushingProgress` / `QueuesHubView` `isFlushing` never block a new flush. |
| `src/components/queues/StarterTriptychPanel.tsx` | **No change.** `isRunning` stays `queued \| running`; bake buttons, Resume, and status copy ignore `refundState`. |
| `src/components/admin/AdminJobQueuePanel.tsx` | Optional ops visibility only (admin `/admin` tab, not on any bake path): a small `REFUND PENDING` tag + `refundError` when `refundState === 'pending'`, so a refund stuck behind a failing `users.db` is diagnosable. Retry button unchanged (server guard handles it). |

### 4.8 Phase 2 — `enrichment.commit` recovery (`src/lib/enrichment/jobs.ts`)

- `reconcileStaleCommittingBatch(userSlug, batchId): boolean` — if `jobs.db` exists and `findLatestJobByIdempotencyKey(userSlug, "enr-commit:" + batchId)` is `queued`/`running`, return `false`; otherwise `UPDATE enrichment_batches SET status = 'awaiting_review', stage_label = 'Ready for review (recovered after interrupted commit)', updated_at = ? WHERE id = ? AND status = 'committing'`, log `enrichment.commit_recovered`. Safe because `commitEnrichmentGarmentsAtomically()` inserts all garments and flips to `committed` in one transaction, so `committing` ⇒ zero garments committed.
- Call it lazily whenever a row reads `committing` in `getEnrichmentJob()`, `listEnrichmentJobs()`, and before the status guard in `commitEnrichmentJob()` (covers `commit_job`, `resume_job`, and `/admin` retry).
- Deterministic `garmentId` from `(batchId, itemId)` instead of `Date.now()` + random, so a retry overwrites the same `garments/{cards,cutouts}/` keys instead of orphaning them (verify no ID-format regex rejects it first).

### 4.9 Phase 3 — immutable lookbook keys & orphan GC (`HD-036`, deferred — follow-up, not in this change)

- Nonce-suffixed filenames: `live_<hash>_<8hex>.<ext>`, `trip_<hash>_<8hex>.webp` (IDs unchanged); best-effort delete of just-uploaded keys if the DB commit throws.
- `upsertLookbooksInTx()` tracks a differing old `file_path` for the same `id` even when `replaceMatching === false`.
- `MediaStore.listPrefixDetailed()` (`relPath`, `lastModifiedMs`) on local + R2 drivers; `listReferencedMediaRelPathsForCurrentTenant()` in `src/lib/db/repositories.ts` must union **every** media reference: `garments.{card_image,cutout_image}`, `lookbooks.file_path`, `archived_combinations.lookbook_image`, `enrichment_draft_items.item_json` staging paths, `enrichment_batches.sheet_image_paths_json`, the tenant profile reference photo in `config.json`, and `seed_catalog.json` lookbook/garment paths (resurrection source). Add a test that seeds one object per reference source and asserts GC keeps all of them.
- `media.gc` job type (`io_local`, priority `10`, `maxAttempts: 1`, `idempotencyKey: "media:gc"`, 24 h cadence per tenant): skip if any media-writing job for the tenant is in flight; delete only unreferenced keys older than 60 min under `lookbooks/`, `garments/{cards,cutouts,staging}/`.

---

## 5. Ordered Execution Steps

0. **Persist & sync** — this file; `HD-035`/`HD-036` in `docs/ROADMAP_AND_BACKLOG.md`; `[M-10]` + new notes in local `findings.md`; cross-link from `2026-12-17-job-queue-phase-3-and-4.md`.
1. **`users.db` ledger** — table, indexes, 5 helpers (`src/lib/core/auth.ts`).
2. **`wardrobe.db` proof** — `committed_reservations`, `reservationKey` option, `hasCommittedReservation[ForSlug]` (`src/lib/db/schema.ts` + `src/lib/db/repositories.ts`).
3. **Shared predicates** — `src/shared/job-status.ts`; delegate from `src/shared/log-backfill-format.ts`.
4. **`jobs.db` settlement** — columns/index migration, `rowToJob`/`toPublicJobSummary`, `writeTerminal` + `settleJobCredit` + sweeps + orphan reconciler, waiter/prune/retry/cancel predicate changes, job-scoped credit helpers, `cleanupSpoolFiles`.
5. **Render handlers** — `src/lib/lookbook/generator.ts`, `src/lib/jobs/handlers.ts`, `src/lib/lookbook/triptych-baker.ts` per §4.6.
6. **API/UI** — read `docs/DESIGN_SYSTEM.md`, then §4.7.
7. **Phase 2** — `src/lib/enrichment/jobs.ts` per §4.8.
8. **Phase 3 — deferred (do not include in this change):** §4.9 design is retained for the `HD-036` follow-up.
9. **Tests, verify scripts, docs** — §6, §7.

---

## 6. Verification & Test Plan

- `tests/lib/core/auth.test.ts` — keyed reserve idempotency + cap rollback; confirm/refund idempotency (double refund decrements once); refund-after-confirm no-op; stale `usage_date` flips to `refunded` without touching today; single-user no-op.
- `tests/shared/job-status.test.ts` *(new)* — `isJobSettled`, `isJobInFlight`, `jobPhase` truth table across all 7 statuses × 3 refund states; plus a pure `describeJobTransitionNotice(job, prevPhase)` helper (in `src/shared/job-status.ts`, so the CommonJS tests can cover the `page.tsx` toast logic) returning the merged `"… (1 credit refunded)"` copy, the standalone `"1 render credit refunded"` copy for a delayed `refund_pending → settled` transition, and no refund copy for `confirmed` / `refunded_stale` / `noop`.
- **Non-blocking guarantee** — with alice's job A `failed + refund_state = 'pending'`: enqueueing a new `triptych.run`, a new `bake_queue.flush` (same `bake:flush` idempotency key), and a new `lookbook.render` all succeed (`deduplicated: false`) and reserve their own keys.
- `tests/lib/jobs/job-queue-and-handlers.test.ts`
  - Each terminal path with a reservation commits `status = failed|cancelled` + `refund_state = pending`, then settles to `done` with exactly one refund.
  - **Crash between terminal commit and settlement** (stub `refundRenderCreditByKey` to throw): row stays `failed + pending`, `refund_attempts` increments, `waitForJob` does not resolve; un-stub → `settlePendingRefundsOnce()` settles, waiter resolves, `render_usage` back to `0`.
  - **Crash after ledger refund, before `refund_state = done`**: second settlement is a no-op on `render_usage`.
  - **Committed proof present**: settlement confirms, never refunds.
  - **Reservation key written, no ledger row** (crash before `users.db`): settles to `done` as `not_found`.
  - Deleted tenant directory: settlement does not create files and still refunds.
  - `retryJob` on pending → `JobConflictError`; same idempotency key can enqueue while old row is `failed + pending`; prune skips pending rows and their spools; legacy `checkpoint.reservedCreditDate` rows settle once; boot orphan reconciler resolves a stray `reserved` ledger row.
- `tests/lib/lookbook/lookbook-and-triptych.test.ts` — single-render crash (row stuck `running` with `reservation_key`) → boot recovery → refunded once; `slice` crash after commit → retry detects proof, keeps raw spool until stage commit, no re-slice, no refund; `jobRecordToTriptychJob` status mapping unchanged; resume of the same job while pending settles first, `409` only if `users.db` keeps failing. *(Deferred HD-036: nonce filename regex, regen does not overwrite on failed commit.)*
- `tests/lib/enrichment/enrichment-and-tagger.test.ts` — stuck `committing` with failed/missing commit job → `awaiting_review` → retry commits with identical garment IDs; stuck `committing` with a running commit job stays put.
- `tests/api/jobs-triptych-enrichment-upload.test.ts` — `status=active` includes pending rows; `retry` on pending with a failing `users.db` stub → `409`, with a healthy one → settles then `200`; `401`/`403` cross-tenant unchanged.
- `scripts/verify/job-queue.mjs` — add keyed-ledger + `refund_state` settlement checks; existing `2020-01-01` stale-date check must still pass.

```bash
npm run typecheck
npm run test:all
DOCKER_BUILD=1 npm run build
wc -c AGENTS.md   # must stay <= 20000
```

---

## 7. Required Doc Updates (on completion)

- This plan → `Implemented` after Phases 1–2 land (`HD-036` stays `Draft`).
- `docs/ROADMAP_AND_BACKLOG.md` → `HD-035` status (leave `HD-036` as `Draft`).
- `docs/HIGH_LEVEL_DESIGN.md` → cross-store credit settlement (TCC + `refund_state`) in the job-queue section.
- `docs/LOW_LEVEL_DESIGN.md` → new tables/columns/indexes, `JobRecord`/`PublicJobSummary` fields, settled-vs-terminal contract, `enrichment.commit` recovery. *(Phase 3 immutable keys + `media.gc` only when HD-036 is done.)*
- `findings.md` (local) → close `[M-10]` and the new notes.
- `AGENTS.md` → only if the atomic-render-quota invariant line needs the ledger mention; keep `<= 20,000` bytes.

---

## 8. Open Questions

- None. Scope is locked (2026-12-18): Phases 1–2 only (`HD-035`); Phase 3 (`HD-036`) is deferred to a separate follow-up.

**Re-plan triggers:** deterministic enrichment garment IDs collide with an existing ID regex/consumer (fallback: `pending_garment_id` column on `enrichment_draft_items`); a consumer outside the listed files relies on `status === "failed"` meaning "fully done" for refresh timing; Phase 3 filename change breaks a script/test beyond `tests/lib/lookbook/lookbook-and-triptych.test.ts`.

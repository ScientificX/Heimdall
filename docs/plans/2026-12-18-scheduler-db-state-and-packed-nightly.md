# HD-038 — Implementation Handover: DB-Backed Scheduler State & Queue-Packed Nightly Pre-Render

- **Status:** Implemented (working tree, 2026-12-19)
- **Date:** `2026-12-19`
- **Repo Baseline:** `ae67c38` (`main`) plus the uncommitted `HD-035`, `HD-001`, cold-load and day-mode-grouping working tree
- **Backlog IDs:** `HD-038` (follow-up to `HD-001`)
- **Related / Supersedes:** [2026-12-18-scheduler-nightly-pre-render.md](2026-12-18-scheduler-nightly-pre-render.md), [2026-12-18-render-credit-ledger-and-crash-recovery.md](2026-12-18-render-credit-ledger-and-crash-recovery.md), [2026-12-17-job-queue-phase-3-and-4.md](2026-12-17-job-queue-phase-3-and-4.md), [../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md](../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md)
- **Execution Order:** read baseline → Phase A cap-credit correction in the scheduler → Phase B scheduler state in `users.db` → Phase C package the nightly path through `bake_queue.flush` → tests + docs + full verification.

> **Handover note:** The working tree contains a large uncommitted HEIMDALL implementation (HD-035, HD-001 and follow-up fixes). **Do not reset, checkout, or overwrite unrelated files.** Read `AGENTS.md` in full first. This file is the source of truth for remaining HD-038 work.

> **Implementation note (`2026-12-19`):** Phases A–C are implemented in the working tree without resetting the prerequisite HD-035/HD-001 changes. The scheduler now claims/finishes `users.db:nightly_scheduler_state` (with lazy legacy JSON import), budgets shared credits from `render_usage.shared_count`, and routes eligible gateway trios through the shared `enqueueBakeQueueFlush()` helper and one nightly `bake_queue.flush`; all fallback/active-flush/cleanup guards and outcome metadata are covered by tests. Verified with `npm run typecheck`, `npm test` (133 pass / 1 skipped), `npm run test:all`, `DOCKER_BUILD=1 npm run build`, `bash -n` over the ops/UAT/hook scripts, the existing R2 script tests, and `git diff --check`.

---

## 0. Already in the working tree — do not redo

- **HD-001 nightly scheduler** — `src/lib/scheduler.ts`:
  - `PRIMARY_WORKDAY_MODES = ["office_smart", "sharp_tailoring", "zero_iron_rush"]`.
  - 60 s globalThis tick (`ensureNightlySchedulerStarted()`), startup tick deferred 1 s, `shutdownNightlyScheduler()`.
  - Tenant-timezone due calculation, persisted local-date claim in `users/<slug>/scheduler_state.json`, `lastRunDate/lastTraceId/lastOutcome/lastOutcomes`.
  - `runNightlyPreRenderForCurrentTenant()` / `runDueNightlyPreRenders()`, cap gate, policy gates, async `direct_render_outfit` dispatch via `handleBakeActions`, `scheduler.nightly_render` logs, `/api/state` → `nightlyScheduler` status, Settings time input.
  - Scheduler tests: `tests/lib/scheduler.test.ts`.
- **Cold-load fixes** — `generateRankedOutfits()` passes `preloadedConfig` into `scoreOutfitCandidate`; `/api/state` today/week caches live on `globalThis` with in-flight promise coalescing. Do not change scoring.
- **Day-mode-first packing grouping — implemented 2026-12-19**:
  - `src/lib/lookbook/triptych-planning.ts`: `DAY_MODE_GROUP_ORDER` and `packResolvedByDayMode()`.
  - `planBakeQueuePacking()` now packs exact-dayMode buckets in order `office_smart → sharp_tailoring → zero_iron_rush → casual_weekend` before cross-mode leftovers. Leftovers are restored to queue order, then passed through `packResolvedPartition` for cross-mode fallback. The `evening_drinks` lighting partition stays strictly separate (`lightingTheme: evening_city` vs `daylight_tailoring`).
  - Tests added in `tests/lib/lookbook/lookbook-and-triptych.test.ts`; docs updated in `docs/LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md`, `docs/LOW_LEVEL_DESIGN.md`, README and this plan.
  - Last verification before handover: `npm run typecheck`, `npm test` (121 pass / 1 skipped), `npm run test:verify`, `DOCKER_BUILD=1 npm run build` all passed.
- **Existing infrastructure to reuse (do not duplicate):**
  - `evaluateBakeQueuePackEligibility()` and `planBakeQueuePacking()` in `src/lib/lookbook/triptych-planning.ts`.
  - `bake_queue.flush` action in `src/lib/actions/bake.ts`; handler `handleBakeQueueFlushJob` in `src/lib/jobs/handlers.ts`.
  - TCC ledger / `reserveJobRenderCredit` / `confirmJobRenderCredit` / `releaseJobRenderCredit` / `settleJobCredit` (HD-035).
  - `getTodayRenderUsage()`, `getTodayLiveRendersCount()`, `getTriptychQuotaSummary()`.
  - `users.db` DDL lives at the top of `getUsersDb()` in `src/lib/core/auth.ts`.

---

## 1. Goal and agreed scope

Two remaining deliverables:

1. **Move the nightly scheduler's daily claim/status from the JSON file into `users.db`** (atomic conditional UPSERT, one row per user, legacy import, remove JSON ops allowlists).
2. **Make eligible nightly pre-renders use the existing bake-queue 3-up packing path** rather than three separate `lookbook.render` jobs.

A mandatory correction inside this scope: the scheduler's **preflight budget must be credit-based**, not lookbook-row based. Do not repeat the old sentence “a triplet consumes 3 cap slots” — it is wrong.

**Not agreed / out of scope** (do not fold in unless the user explicitly asks):
- A global `getEffectiveSharedRenderCap` refactor or enforcing `dailyAutoRenderCap` on all manual multi-user render paths. (Known gap: the Settings “personal shared self-cap” is not enforced in multi-user; leave it alone here.)
- A unified `RenderCreditSession` API or replacing `tryReserveRenderCredit` call sites.
- `HD-002`, `HD-003`, scoring changes, regeneration, multi-node scheduling, new HTTP routes.

---

## 2. Phase A — credit-based budget correction (scheduler only)

This must be done before packing.

### The facts

- The authoritative shared quota is a **credit** quota: `users.db:render_usage.shared_count` (UTC date) against `user.dailyRenderQuota`. `reserveRenderCreditByKey` increments it atomically when a reservation is made.
- A normal single render = **1 credit**.
- A 3-up triptych = **1 credit for 3 lookbooks**; `runSingleTriptychTriplet()` calls `reserveJobRenderCredit({ ..., tripletIndex })` once.
- `getTodayLiveRendersCount()` counts `lookbooks WHERE id LIKE 'live_%' AND created_at >= today` — it counts **completed live lookbook rows only**, not credits. It also misses `trip_*` triptych lookbooks. It is a display counter, not a gate.
- `dailyAutoRenderCap` is a config value; in multi-user code the render gates currently use `user.dailyRenderQuota` only. The scheduler's existing `getEffectiveNightlyRenderCap()` computes `dailyAutoRenderCap > 0 ? min(dailyAutoRenderCap, dailyRenderQuota) : dailyRenderQuota`. Keep that scheduler policy, but compare it to **credits**.

### Required changes

- In `src/lib/scheduler.ts`, replace the scheduler preflight use of `getTodayLiveRendersCount()` with `getTodayRenderUsage(user.id).sharedCount`.
- Keep `getEffectiveNightlyRenderCap()` formula but treat its output as a credit cap. Rename local variables/comments to credits to avoid regressions.
- `remainingCredits = max(0, effectiveCap - getTodayRenderUsage(user.id).sharedCount)`.
- A packed triplet needs **1** remaining credit, not 3. A single needs 1. If packing falls back to singles, dispatch at most `remainingCredits` singles.
- After enqueueing a packed group, decrement the in-run credit budget by 1; for a single by 1.
- `getTodayLiveRendersCount()` may stay in the `/api/state` payload as display data; do not use it for quota/packing decisions.
- The preflight is only advisory; the job-handler TCC reservation is still the final atomic gate (`reserveJobRenderCredit` → `reserveRenderCreditByKey`).
- Test helpers: use `tryReserveRenderCredit` / `render_usage` data to construct “already spent” states; do not rely on lookbook row counts for cap.

**Do not** make a shared cap helper or change manual render gates in this task. If you think that is needed, stop and ask.

---

## 3. Phase B — scheduler state in `users.db`

### Schema (add to inline DDL in `getUsersDb()` in `src/lib/core/auth.ts`)

```sql
CREATE TABLE IF NOT EXISTS nightly_scheduler_state (
  user_id            TEXT PRIMARY KEY,
  last_run_date      TEXT,             -- tenant-local YYYY-MM-DD
  last_run_at        TEXT,             -- now.toISOString()
  last_trace_id      TEXT,
  last_outcome       TEXT,
  last_dispatched    INTEGER NOT NULL DEFAULT 0,
  last_outcomes_json TEXT NOT NULL DEFAULT '[]',
  updated_at         TEXT NOT NULL
);
```

- No FK, one row per user_id. No `getDbRevision()` bump (system metadata, not wardrobe cache data).
- New module `src/lib/core/nightly-scheduler-state.ts` (name is a suggestion; keep it shallow):
  - `readNightlySchedulerState(userId)` → nullable row;
  - `claimNightlySchedulerDate({ userId, localDate, runAt, traceId, force? })` → boolean; one conditional UPSERT with `ON CONFLICT(user_id) DO UPDATE ... WHERE nightly_scheduler_state.last_run_date IS NOT excluded.last_run_date` (or equivalent), and check `.changes === 1`;
  - `finishNightlySchedulerRun({ userId, localDate, outcome, dispatched, outcomes })` → guarded update (`WHERE user_id=? AND last_run_date=?`);
  - one-time legacy importer (see below).
- The claim writes `last_outcome='running'`, `last_trace_id`, `last_run_at`, `last_dispatched=0`, `last_outcomes_json='[]'` in the same statement. On any API call, `force` must preserve existing `opts.force` semantics (bypass same-date guard for tests/re-runs). If implementation doesn’t need `force`, don’t silently change its meaning.
- `lastRunDate` in `NightlySchedulerStatus` becomes null if no row. The public `NightlySchedulerStatus` shape and `/api/state` `nightlyScheduler` field stay unchanged.
- Replace `readPersistedState` / `writePersistedState` / `getSchedulerStatePath`; drop now-unused `fs`/`path`/`getDataDir` imports. Keep tick/in-flight/due logic.
- Legacy import: if no DB row and `users/<slug>/scheduler_state.json` exists, validate the fields, `INSERT OR IGNORE`, rename file to `.migrated`, best-effort. (`data/users/*/scheduler_state.json` does not exist in the current local data; this is defensive.) Run it lazily before read/claim/status.
- Remove `scheduler_state.json` from all four `STATE_FILES` arrays in:
  `scripts/ops/sync-state-to-r2.sh`, `hydrate-state-from-r2.sh`, `backup-to-r2.sh`, `restore-from-r2.sh`.
- Update `tests/lib/scheduler.test.ts` assertions that read the JSON file (`users/<slug>/scheduler_state.json`) to query the DB row instead. Add a new `tests/lib/core/nightly-scheduler-state.test.ts`.

---

## 4. Phase C — queue-packed nightly pre-render

### Step by step

1. After gates and `getFiveDayCommuteForecast()`, score the 3 primary workday modes exactly as today (`generateRankedOutfits(..., limit: 75)`, first unphotographed, distinct by mode). Do not dispatch inside the loop; collect `{ mode, outfit, signatureHash, slots }`.
2. Compute remaining credits from Phase A. If fewer than 3 candidates or fewer than 1 credit: keep the existing per-mode single fallback (subject to remaining credits).
3. Resolve engine via `resolveImgenEngine(user.role)`. Non-dashboard? If target is `antigravity_direct`, use existing per-mode direct path. Packing is gateway-only.
4. Check for an active `bake_queue.flush` job for this user. If one exists: record `flush_in_progress`, do not stage, do not race the user's flush.
5. Build transient `BakeQueueItem`s with `buildBakeQueueItem(slots, mode)`; call `evaluateBakeQueuePackEligibility({ user, cfg, targetItems, packMode: "auto", useProfileRef: true })`. If ineligible → leave no staged queue rows, record fallback reason, use current per-mode `direct_render_outfit` singles (respect remaining credits).
6. If eligible:
   - Call `queueOutfitForBake(slots, mode)` for the 3 selected outfits (remember whether each was new; a cleanup must only remove rows this scheduler inserted, not user rows).
   - Reuse the existing flush planning/enqueue flow from `flush_bake_queue` in `src/lib/actions/bake.ts`: `planBakeQueuePacking`, `packSummary`, `remainingTriplets`, `remainingHashes`, checkpoint shape. **Extract that block into a reusable helper with an optional idempotency key** (public action keeps `"bake:flush"`; nightly uses `"bake:flush:nightly:<localDate>"`). Do not copy the planner or triptych slicing; do not create a new job type.
   - Enqueue one `bake_queue.flush`: pool `imgen_gateway`, priority `50`, `maxAttempts: 1`, `requestedTotal: 3`, `signatureHashes` limited to the 3 nightly candidates, shared `traceId`.
   - Record the shared jobId / `packSummary` on the 3 mode outcomes; decrement in-run credit budget by 1. Extend optional outcome fields (`packed`, `packSummary`) if needed; keep existing fields intact.
   - Emit `scheduler.nightly_render` events for pack planning/queue/fallback with the same `traceId`.
7. On staging/enqueue failure: clean up only newly inserted nightly bake_queue rows, log the failure; **do not silently fall back to three extra singles** after potentially enqueuing a packed job (avoid double spend).
8. The single fallback is the existing async `direct_render_outfit` ActionContext path (same as HD-001), with same traceId and cap decrement by 1 per single.
9. Triptych lookbooks are committed as `trip_*`; do not use `getTodayLiveRendersCount()` to measure packed output; the 1-credit TCC reservation inside `runSingleTriptychTriplet` is the source of truth.

### Important consequence of the already-implemented day-mode grouping

`planBakeQueuePacking` now prefers homogeneous same-mode trios first, then crosses leftovers. HD-001 selects only **one** candidate per primary mode, so a nightly trio of 3 different modes is, by definition, all leftovers and is still allowed to cross modes. If the product wants nightly triptychs to stay same-mode, that requires changing selection to up to 3 looks per mode or leaving them singles — **not part of this task; flag it before implementing**.

### Cap interaction reminder

A packed triptych costs 1 credit total and yields 3 lookbooks. It must not require 3 credits nor consume 3 cap slots. Daily cap decision is credits (`getTodayRenderUsage().sharedCount`). The old `getTodayLiveRendersCount` value is display-only.

---

## 5. Files expected to change

- `src/lib/core/auth.ts` — `nightly_scheduler_state` DDL in `getUsersDb()`.
- `src/lib/core/nightly-scheduler-state.ts` *(new)* — typed row, read, atomic claim, finish, legacy import.
- `src/lib/scheduler.ts` — DB state I/O, credit-budget correction, collect candidates, packed-vs-single branch, outcomes/logs.
- `src/lib/actions/bake.ts` — extract reusable flush planning/enqueue helper with optional idempotency key.
- `src/types/config.ts` — optional `packSummary`/packing metadata on `NightlySchedulerModeOutcome` / `NightlySchedulerStatus`.
- `scripts/ops/{sync-state-to-r2,hydrate-state-from-r2,backup-to-r2,restore-from-r2}.sh` — remove `scheduler_state.json` allowlist entries.
- `tests/lib/scheduler.test.ts` — update JSON state assertions, cap tests.
- `tests/lib/core/nightly-scheduler-state.test.ts` *(new)*.
- `tests/lib/jobs/job-queue-and-handlers.test.ts` / `tests/lib/lookbook/lookbook-and-triptych.test.ts` — flush helper / packing integration coverage.
- Docs: `docs/HIGH_LEVEL_DESIGN.md` §3.6, `docs/LOW_LEVEL_DESIGN.md` users.db schema + §3.5 state contract + 4.3, `README.md` per-tenant data layout, HD-001 plan link.
- Do not touch score/ranking files except as already modified in the working tree.

---

## 6. Ordered execution checklist

1. Read `AGENTS.md`, `docs/plans/README.md`, this file. Confirm `git status --short`; record but **do not reset** uncommitted files. Run `npm test` baseline.
2. **Phase A (credits):** change scheduler preflight from lookbook-row count to `getTodayRenderUsage().sharedCount`, cap math and tests. (No global helper.)
3. **Phase B (DB state):** add DDL + store; red tests first for first claim / same-date false / next-date true / concurrent one winner / finish round-trip / legacy import / absent row. Then switch scheduler and update its tests; remove JSON allowlists.
4. **Phase C (packing):** extract flush helper + unit test proving the existing action produces identical `bake_queue.flush` checkpoint/packSummary; then add candidate collection + packed branch + guards and fallback.
5. Packing tests:
   - 3 eligible → one `bake_queue.flush` job with 1 triplet + 0 singles, `estimatedCredits === 1`, 3 bake-queue rows, **no** `lookbook.render` jobs;
   - reservation ledger increments `shared_count` by 1 for the triplet (not 3), commit proof written;
   - fewer than 3 candidates / 0 credits / worker unhealthy / model ineligible / Antigravity → existing single path or no dispatch; no leftover nightly-staged queue rows;
   - active user `bake_queue.flush` → skip; distinct nightly idempotency key; traceId shared through log and job;
   - 3-mode selection with the new day-mode grouping still falls back to a cross-mode trio (expected “not enough items”).
6. Sync docs and run final verification:
   - `npm run typecheck`
   - `npm test`
   - `npm run test:all`
   - `DOCKER_BUILD=1 npm run build`
   - `bash -n scripts/ops/*.sh ...` and the existing R2 script tests
   - `git diff --check`
7. Update `docs/ROADMAP_AND_BACKLOG.md` HD-038 status after implementation; update this plan's `Status:`.

---

## 7. Known constraints / gotchas

- Do not add a second triptych planner/slicer; reuse `evaluateBakeQueuePackEligibility`, `planBakeQueuePacking`, `handleBakeQueueFlushJob`.
- Keep `bake_queue` flush public action behavior/response shape; its idempotency key must remain `"bake:flush"` for normal callers.
- Existing `bake_queue.flush` handler validates target items through `queueByHash`; staging items via `queueOutfitForBake` is required for the checkpoint to process them.
- `buildBakeQueueItem` is async (builds prompts/card refs); `queueOutfitForBake` is async. Do not block a synchronous transaction with these.
- `evaluateBakeQueuePackEligibility` does async worker/profile checks; it requires ≥3 target items, live generation, gateway config/api key, Gemini-3-class model, non-openai_chat protocol, profile ref if used, and healthy worker.
- TCC: `reserveJobRenderCredit` requires the job to be `running`; handler reserves per tripet/single. Do not reserve before job claim or pre-charge in scheduler.
- Existing `dailyAutoRenderCap` doesn’t gate manual renders in multi-user; don’t “fix” that here unless explicitly asked.
- `scheduler_state.json` entries were added to four ops allowlists; remove them only after legacy importer exists.
- `getNightlySchedulerStatus()` is called on every full `/api/state`; keep it cheap (one indexed PK read).
- Nightly `preRender` uses `nightlyPreRenderTime` validated `HH:MM` and tenant-local date; DB claim must use the same local date.
- All server code imports relative inside `src/lib` (architecture/invariant tests enforce acyclic graph).
- Never store image/base64 bytes in jobs payload/checkpoint; spool stays in `data/cache`.
- The previous “cap in lookbook rows” statement in older chat/plan drafts is **obsolete**; this file is the corrected handover.

## 8. Done / not done

- Done: HD-001 scheduler in working tree, cold-load fixes, day-mode-first bake-queue grouping.
- Done in HD-038: `users.db` state move + legacy importer, scheduler credit-budget correction, nightly queue-packed branch with single fallback, shared flush helper, ops allowlist removal, tests and design-doc sync.
- Not part of this change: global shared-cap/manual-render enforcement, unified `RenderCreditSession`, HD-002/HD-003, scoring changes, regeneration, multi-node scheduling, and same-mode-only nightly selection.
- Current plan status: **Implemented (working tree, 2026-12-19)**.

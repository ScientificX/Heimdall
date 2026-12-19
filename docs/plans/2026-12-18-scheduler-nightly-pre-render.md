# HD-001 — Active Scheduler & Nightly Pre-Render Runner

- **Status:** Implemented (working tree)
- **Date:** `2026-12-18`
- **Repo Baseline:** `ae67c38` (`main`) plus the uncommitted `HD-035` working tree
- **Backlog IDs:** `HD-001` (`v1.6`); related follow-ups `HD-002`, `HD-003`
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-17-job-queue-phase-3-and-4.md](2026-12-17-job-queue-phase-3-and-4.md), [2026-12-18-render-credit-ledger-and-crash-recovery.md](2026-12-18-render-credit-ledger-and-crash-recovery.md), [2026-12-18-scheduler-db-state-and-packed-nightly.md](2026-12-18-scheduler-db-state-and-packed-nightly.md) (HD-038 follow-up — supersedes the `scheduler_state.json` store and single-only nightly dispatch)
- **Execution Order:** persist plan/tracker → cold-load profile fix → `src/lib/scheduler.ts` + bootstrap/state wiring → config/UI + status → tests + docs → verification
- **HD-038 implementation note (`2026-12-19`):** the daily claim/status now lives in `users.db:nightly_scheduler_state`; the preflight budget is shared credits (`render_usage.shared_count`), and eligible gateway trios route through `bake_queue.flush` at 1 credit / 3 looks. The JSON-state and lookbook-row-cap details below remain as HD-001 design history.
- **Implementation Note (`2026-12-18`):** Implemented in the working tree on top of `ae67c38` +
  uncommitted HD-035 (pending commit). Verified with `npm run typecheck`, `npm run test:all`
  (full Node suites + verify scripts), `DOCKER_BUILD=1 npm run build`, an exact live-data 5-mode/week
  ranking snapshot, and the isolated scheduler suite. Cold full `/api/state` dropped from
  ~11.5 s to ~3.5 s; only gateway/Antigravity dispatch and state-cache coalescing were exercised
  offline (no live network render was run).

---

## 1. Context & Product-Direction Rationale

`features.nightlyPreRender` and `integrations.nightlyPreRenderTime` (`"06:00"`) are present in
`config.json`, the config schema and Settings UI, but nothing reads them: there is no cron,
scheduler or background timer that calls the lookbook render path. The flag is therefore inert.

The same `/api/state` cold load that the morning dashboard depends on is also slow. Profiling
the real `magio` workspace (133 garments / 167 lookbooks) showed a cold full state solve of
**~11.5 s**: 2.2 s for the current mode's Top-75 plus **9.3 s** for `solveFiveDayWeek()` (five
more full Top-N solves). The dominant hot-path cost was `scoreOutfitCandidate()` calling
`loadConfig()` (two filesystem stats) for every scored candidate — ~65 % inclusive CPU time.
That is a parity-preserving hoist (`generateRankedOutfits` already loads the config once) and
the measured cold full load falls to **~3.5 s** (slim ≈ 0.7 s) with byte-identical rankings.

## 2. Locked Decisions & Non-Goals

- **One in-process scheduler tick, not one timer per tenant.** `src/lib/scheduler.ts` keeps a
  `globalThis`-stored timer/state, ticks once per minute, and runs the due tenants under
  `runWithTenant`. All mutable state lives on `globalThis` and is clearable for tests.
- **Local wall-clock schedule.** `nightlyPreRenderTime` is read in the tenant's
  `config.location.timezone`. A tenant is due when local HH:MM ≥ the configured time and its
  persisted `lastRunDate` is not today's local date (boot after 06:00 catches up once).
- **Durable per-tenant claim.** `data/users/<slug>/scheduler_state.json` records the local
  date/trace/outcome before dispatch. It is added to the R2 state-sync allowlist; a restart does
  not re-run the same morning. In-memory in-flight/edit guards prevent concurrent ticks.
- **Eligibility gates:** active user; `features.nightlyPreRender`; `features.liveLookbookGeneration`;
  instance policy `allowNightlyPreRender` (or a personal Gemini BYOK, matching the UI gate).
- **Three primary workday modes**, in week-plan order: `office_smart`, `sharp_tailoring`,
  `zero_iron_rush`. For each, score today's ranked board with the existing engine and pick the
  first ranked outfit with no `lookbookImage` (i.e. the top unphotographed look).
- **Reuse the real render path.** Dispatch calls the existing `direct_render_outfit` action
  handler with `async: true` in a constructed `ActionContext` (`clientSource: "scheduler"`), so
  engine selection (`resolveImgenEngine` → gateway or Antigravity bridge), validation, job
  idempotency (`render:<hash>`) and credit reservation stay in one place. No new HTTP route.
- **Cap:** use the effective daily auto cap already shown in Settings (`dailyAutoRenderCap`,
  clamped to the user's quota in multi-user mode; `0` = quota/unlimited single-user) and count
  `getTodayLiveRendersCount()` plus dispatches made in this run. Never dispatch past the cap.
- **Observability:** one `traceId` per due tenant run; `scheduler.nightly_render` log category for
  run start/finish, per-mode skip/selection, and dispatch results; pass the same traceId through
  the action context into the job. Persist the last trace/outcome for the Settings status line.
- **Cold-load fix is in scope:** add an optional preloaded `AppConfig` argument to
  `scoreOutfitCandidate()` and pass the generator's already-loaded config at all internal call
  sites; move the `/api/state` solve/week caches onto `globalThis` and coalesce in-flight
  solves per key. No scoring math/order changes (compare full pre/post ranking snapshot on
  live data).
- **Non-goals:** `HD-002` ntfy briefing, `HD-003` calendar switch, multi-process/distributed
  scheduling, retroactive renders, new API routes, and lazy-loading the week plan in the UI.

## 3. Current Baseline, Constraints & Risks

- HD-035 is uncommitted in the working tree; do not revert its changes. Follow relative-import
  and acyclic `src/lib` graph invariants. Scheduler imports action helpers one-way only; nothing
  in the actions/jobs graph imports scheduler (bootstrapped from `src/instrumentation.ts` and
  lazily from `/api/state`).
- The job worker is disabled in tests (`HEIMDALL_DISABLE_JOB_WORKER=1`). The scheduler timer must
  respect that gate; exported run functions must still be directly testable in an isolated
  workspace/tenant.
- `ensureJobSystemReady()` starts the queue; scheduler's dispatch path uses it as before. Tests
  should not let a 60 s timer leak across workspaces; global state must be reset in
  `clearHeimdallGlobals()` or a scheduler shutdown helper.
- Config is keyed by tenant + revision; a repeated `loadConfig()` per candidate was only valid
  because the returned object was compared by identity/values. A single per-solve snapshot is
  sufficient and follows the existing `generateRankedOutfits` contract.
- Missing/invalid schedule strings must fall back safely (never crash the tick). Unknown
  timezones fall back to UTC only for the schedule computation, without changing config.
- Do not leak tokens/keys into logs; scheduler logs meta only (mode/hash/jobId/engine/counts).

## 4. Target Design

- `src/lib/scheduler.ts` (new):
  - `PRIMARY_WORKDAY_MODES`, `parseNightlyPreRenderTime`, `isNightlyPreRenderDue`.
  - `ensureNightlySchedulerStarted()`, `shutdownNightlyScheduler()` (test/clean shutdown).
  - `runDueNightlyPreRenders(now?)` → iterates `listAllUsers()` and wraps each in
    `runWithTenant(user, ...)`; `runNightlyPreRenderForCurrentTenant({ now?, force? })` returns a
    structured summary and is exported for tests.
  - Reads/writes `scheduler_state.json` atomically inside the tenant's data dir; exposes
    `getNightlySchedulerStatus(config?)` for the API/UI.
  - For each eligible primary mode: `getFiveDayCommuteForecast()[0]`, `getAllGarments`,
    `getAllLookbooks`, `getPairwiseAffinityMap`, `getArchivedCombinationFilter`,
    `generateRankedOutfits(..., { limit: 75, archivedFilter })`, pick first `!lookbookImage`.
    Then `handleBakeActions({ auth: { user }, action: "direct_render_outfit", body: { slotIds,
    dayMode, async: true }, traceId, started: Date.now(), clientSource: "scheduler" })`; read the
    JSON response (202 expected). Dedupe signatures across modes and stop at cap.
- Bootstrap/wiring: `src/instrumentation.ts` calls `ensureNightlySchedulerStarted()` after
  `ensureJobSystemReady()`; `/api/state` GET also lazily calls it and returns a
  `nightlyScheduler` status payload (enabled/time/timezone/last run/trace/outcome; no secrets).
- Config/UI: add schema validation for `HH:MM`, expose a time input next to the
  `nightlyPreRender` flag as `integrations.nightlyPreRenderTime` (saves via existing
  `onUpdateConfig`), display the last scheduler trace/outcome when available.
- `src/app/api/state/route.ts` imports the status helper; do not couple it to the big action
  graph beyond the scheduler module. Update `AppStatePayload` typing.
- Cold-load fix: engine signature extends with optional `preloadedConfig?: AppConfig`, passed
  from `generateRankedOutfits` and `resolveFocusedOutfit`. Update docs for the extra parameter.

## 5. Ordered Execution Steps

1. Persist this plan and update `docs/ROADMAP_AND_BACKLOG.md` (HD-001 In Progress).
2. Apply the `scoreOutfitCandidate` config-hoist and re-verify exact ranking parity.
3. Add scheduler module + state file persistence + timer bootstrap + state endpoint status.
4. Add config schema validation, state types and Settings time/status controls.
5. Add scheduler tests (due-time/timezone, flag/policy/cap gates, per-mode selection, gateway
   and Antigravity dispatch, idempotency/concurrency, persisted claim, trace propagation).
6. Update docs/source-of-truth and trackers, then run typecheck, full Node tests and build.

## 6. Verification & Test Plan

- `npm run typecheck`
- `npm test -- tests/lib/scheduler.test.ts` (plus `tests/api/state-and-actions.test.ts`)
- `npm run test:all` (all Node + verify gates)
- `DOCKER_BUILD=1 npm run build`
- Live-data parity check (isolated copy): all 5 modes' top-75 hashes/scores and the week plan
  before vs after the engine hoist are identical.
- New tests cover: 06:00 local due/not-due and next-day, timezone, disabled flag/live flag/policy,
  daily auto cap, cap=0, no unphotographed candidates, one dispatch per primary mode, persisted
  last-run prevents same-day rerun, duplicate tick/concurrency guard, gateway vs Antigravity
  routing, and scheduler event logs containing the same traceId as the enqueued job.

## 7. Required Doc Updates

- `docs/ROADMAP_AND_BACKLOG.md` — HD-001 status, v1.6 roadmap note and plan link; per-row file list.
- `docs/HIGH_LEVEL_DESIGN.md` — scheduler/process topology + 06:00 flow.
- `docs/LOW_LEVEL_DESIGN.md` — scheduler state file/status contract, dispatch/eligibility/cap rules,
  `GET /api/state` new payload field.
- `README.md` — user-facing schedulers/always-on note (if the existing config docs are there).
- `AGENTS.md` — update Section 6 idle-feature note (nightly no longer idle; keep size ≤ 20,000 B).
- `findings.md` (local, gitignored) — note cold-load profiling result if applicable.

## 8. Open Questions

- None blocking. `dailyAutoRenderCap` counts today's live lookbooks globally per tenant (matching
  the Settings counter); manual renders also consume that displayed cap. This matches the current
  UI contract and can be revisited if a separate auto-only counter is desired.

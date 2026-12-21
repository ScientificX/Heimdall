# Heimdall — High-Level System Design (HLD)

## 1. Executive Overview & Architectural Principles

**Heimdall** is a self-hosted, multi-tenant wardrobe intelligence and lookbook operating system for a developer workstation (macOS) or an always-on home server (Linux / Windows Docker host). Invited users sign in through `/login` and work in isolated tenant directories; the server is typically exposed through Cloudflare Tunnel.

### Core Architectural Principles

1. **Zero-`.env` Runtime Mutability**: Instance-wide settings (media store, auth policy, shared gateways, logging/observability, queue policy) live in `./data/system/global_config.json`; per-tenant settings (location/commute windows, category care budgets, and calibrated taste weights) live in `./data/users/<slug>/config.json`. Changes made through `/admin` or the **`config.json`** UI tab are validated by Zod (`GlobalConfigSchema` / `AppConfigSchema`), persisted atomically, and picked up on subsequent requests via `mtimeMs` cache invalidation—no process or container restarts required.
2. **Self-Contained Data Directory (`./data`)**: Persistent metadata, SQLite databases, config, secrets, local media cache, job state, and logs live under a single bind-mounted `./data` volume; canonical media is accessed through `MediaStore` (private Cloudflare R2 by default, with a local disk fallback/cache). Backups take consistent SQLite snapshots with `VACUUM INTO` (never raw copies of live WAL files).
3. **Graceful Degradation by Default**:
   - If **Open-Meteo** is offline or times out (`3.5s`), Heimdall falls back to a deterministic 5-day Dublin temperate rain/chill profile (`buildFallbackForecast`) and caches the result for 15 minutes.
   - If **OpenSearch** is disabled or unreachable, logs continue writing to local daily JSONL files and `stdout`, while an in-memory circuit breaker (`5s -> 15s -> 30s -> 60s`) protects request latency; logs can be idempotently backfilled later via deterministic `_id = eventId`.
   - If **CLIProxyAPI** / Gemini Direct is unavailable or capped by `dailyAutoRenderCap`, `directImgenMode: "auto"` routes lookbook generation through the zero-cost **Antigravity Bridge** (or queues prompts cleanly in SQLite `wardrobe.db:bake_queue`).
4. **Deterministic Invalidation & Fast Interactive Re-Querying**: Database mutations increment an in-memory monotonic `dbRevision`, allowing `/api/state?slim=1` to compute or serve cached 75-look rankings cleanly without re-serializing all tenant garments, 5-day forecasts, and analytics on every filter or mode toggle.
5. **Strict Secret Isolation**: Sensitive credentials never share a file with shareable config (`config.json`) and are recursively scrubbed from all structured logs and HTTP API responses.
6. **Fail-Closed Multi-Tenancy**: Authenticated API handlers bind an `AuthUser` with `runWithTenant`; tenant-scoped reads fail closed without that context. Accounts, sessions, invites, quotas, and the render-credit TCC ledger are shared in `system/users.db`, while wardrobe data and media live under `users/<slug>/` or private R2 prefixes.

---

## 2. System Context & Container Architecture

```mermaid
flowchart TB
  subgraph Clients["Browser & Mobile Client Surface"]
    browser["Desktop Browser (Next.js SPA)"]
    pwa["Mobile PWA (LAN / Tailscale / Tunnel)"]
  end

  subgraph App["Heimdall Next.js 15 App Server (Port 3000)"]
    ui["Client App Shell (page.tsx, domain components, URL router, useJobsPoller)"]
    apiState["GET /api/state (Slim & Full State + Caches)"]
    apiActions["POST /api/actions (28+ Mutations & Job/Bridge Dispatch)"]
    apiAuth["/api/auth/*, /login, /invite/[code], /admin (Accounts, Sessions & Invites)"]
    apiJobs["GET /api/jobs & POST /api/jobs/[id] (Unified Queue & Admin Monitor)"]
    apiLogs["GET & POST /api/logs (Dual-Source Search & Async Backfill/Prune)"]
    apiUpload["POST /api/upload & /api/enrichment (Disk-Spooled Pipeline + CV Sidecar)"]
    apiMedia["GET /api/media/* (Private Tenant MediaStream)"]
    libs["Server Domain Libs (styling, lookbook, db, auth, jobs, enrichment, antigravity, actions, media-store, logger)"]
  end

  subgraph Storage["Self-Contained Persistence Layer (./data)"]
    jobsDb[("system/jobs.db (job queue + refund_state settlement)")]
    usersDb[("system/users.db (users, sessions, invites, render_usage, TCC ledger)")]
    sqlite[("users/<slug>/wardrobe.db (SQLite WAL + staging & commit-proof tables)")]
    cfg["system/{global_config,secrets.local}.json + tenant config/secrets.local.json"]
    seed["seed_catalog.json & cache/{uploads,jobs} Spool"]
    media["garments/{cards,cutouts,staging}, lookbooks & reference/profile_ref.jpg"]
    logsDisk["logs/heimdall-YYYY-MM-DD.jsonl"]
  end

  subgraph External["External & Local Companion Services"]
    meteo["Open-Meteo Forecast API (Hourly Weather)"]
    gateway["CLIProxyAPI (8317) or Gemini Direct API"]
    agLS["Antigravity ConversationService (Child Subagents -> File Drop)"]
    r2["Private Cloudflare R2 (media & snapshots)"]
    opensearch["Shared OpenSearch (9200) & Dashboards (5601)"]
  end

  browser --> ui
  pwa --> ui
  ui --> apiState
  ui --> apiActions
  ui --> apiAuth
  ui --> apiJobs
  ui --> apiLogs
  ui --> apiUpload
  ui --> apiMedia

  apiState --> libs
  apiActions --> libs
  apiAuth --> libs
  apiLogs --> libs
  apiUpload --> sqlite
  apiUpload --> media
  apiMedia --> media

  libs --> sqlite
  libs --> jobsDb
  libs --> usersDb
  libs --> cfg
  libs --> seed
  libs --> logsDisk
  libs --> meteo
  libs --> gateway
  libs --> agLS
  media -. "R2MediaStore (default)" .-> r2
  libs -. "Async Batched _bulk NDJSON" .-> opensearch
```

### Architectural Boundaries

| Boundary | Responsibilities | Key Guarantees |
| :--- | :--- | :--- |
| **Presentation Tier** (`src/app/page.tsx`, `src/components/**`, `src/shared/**`, `src/hooks/**`) | Viewport-split presentation over one shared data/routing core: desktop (`>=768px`) renders the 5-tab Atelier light-table (`OutfitCard`, `LookDeckCycler`, `WeekAndTripView`, `LaundryHub`, `ClosetAndSimulator`, `QueuesHubView`), while mobile (`<768px`, `useMobileViewport`) mounts `MobileWorkspace` (`src/components/mobile/**`: 44px command bar + `SYS` drawer, 4-tab `TODAY`/`PLAN`/`CARE`/`CLOSET` nav, zero-scroll `100dvh` Contact-Sheet Stage lazily extending `today` `5 -> 75` via `ensureBoard()`, pull-up `DialogSurface` sheets, 5-day vertical `PLAN` agenda, action-first `CARE` ledger, and 2-up `CLOSET` specimen grid). Shares URL search-param routing, optimistic mutations, client OKLCH sampling, `FoldRegion`, and `useJobsPoller`. | Full `pushState` / `popstate` browser navigation (`history: true` Back-to-close on mobile sheets); single mounted viewport tree post-hydration; client failure telemetry via `/api/logs`; shared helpers free of server imports. |
| **API & Orchestration Tier** (`src/app/api/*`) | Authentication/RBAC, request validation, `traceId` issuance/propagation (`X-Heimdall-Trace-Id`), tenant binding (`runWithTenant`), slim vs. full state assembly, and server-side result caching (`todaySolveCache`, `weekPlanCache`, `analyticsCache`). | Every non-public route authenticates; handlers bind `runWithTenant` (the known `/api/auth/me` TODO is the static-test allowlist exception); uniform traced JSON responses. |
| **Domain & Storage Tier** (`src/lib/**`, `./data/*`) | Pure outfit scoring (`styling/engine.ts`), per-lane A/B calibration (`styling/taste-calibrator.ts`, `shared/taste-lanes.ts`), WAL SQLite persistence (`db/{schema,pool}.ts`, `db/repo/*`), fail-closed tenant context (`core/tenant-context.ts`, `core/auth/{users-db,sessions-and-ratelimit,invites,render-credits,crypto,http,index}.ts`), action dispatch (`actions/*`), durable jobs (`jobs/queue/{state,db,credit-settlement,recovery-and-prune,external-reconciler,worker-loop,ticker,index}.ts`, `jobs/handlers/*.ts`, `jobs/scheduler.ts`), timed laundry transitions, media ETag caching and dual-engine lookbook rendering. Layered boundaries: `types → shared → lib`; `lib` is server-only and acyclic across all sub-folders. | Seed catalog auto-hydration without overwriting live wear/laundry counters; exact + visual-twin combo suppression; per-tenant isolation; render-credit settlement across `jobs.db`/`users.db`/tenant `wardrobe.db`; boundaries, acyclicity, orientation docblocks, and LOC ceilings enforced by `tests/invariants/architecture-boundaries.test.ts`. |

---

## 3. Core End-to-End Workflows

### 3.1 Daily Outfit Ranking, Caching & Slim Re-Query Flow

When opening Heimdall or switching Dress Modes (`office_smart`, `zero_iron_rush`, `sharp_tailoring`, `casual_weekend`, `evening_drinks`), pinning garments, or scrubbing the simulated commute weather drawer, the client separates fast re-scoring from heavyweight metadata hydration.

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant UI as "SPA Shell & URL Router"
  participant API as "GET /api/state"
  participant Config as "core/config.ts & styling/weather.ts"
  participant DB as "db/{pool,repositories}.ts (SQLite WAL)"
  participant Engine as "styling/engine.ts (OKLCH Scorer)"

  User->>UI: Switch mode / toggle pin / scrub weather
  UI->>UI: history.pushState(?mode=...&pin=...)
  UI->>API: GET /api/state?mode=...&locked=...&slim=1
  API->>Config: loadConfig() & getFiveDayCommuteForecast()
  API->>DB: getAllGarments(), getAllLookbooks(), getPairwiseAffinityMap(), getArchivedCombinationFilter()
  API->>API: Build composite cacheKey (userId + dbRevision + cfgKey + tasteKey + lanesKey + mode + locked + weather)
  alt Cache Miss in todaySolveCache (max 96 entries)
    API->>Engine: generateRankedOutfits(limit: 75)
    Engine->>Engine: Pass 1 Evaluate all pre-baked lookbooks directly
    Engine->>Engine: Pass 2 Combinatorial search with hard vetoes & 100-pt rubric
    Engine-->>API: Top 75 ScoredOutfits in generator order
    API->>API: Stable-partition verified lookbook photos first (HD-045)
    API->>API: Store in todaySolveCache
  end
  API-->>UI: 200 OK { todayWeather, todayOutfits, lookbooksCount } + X-Heimdall-Trace-Id
```

- **Two-Pass Generation Guarantee**: `generateRankedOutfits()` first evaluates every pre-baked lookbook in SQLite directly before running the combinatorial beam (`16` shirts + `14` polos/tees × `24` trousers × layering combos × `5` footwear), ensuring verified 1:1 studio lookbooks are never pruned by category caps.
- **Cold Full Hydration**: On non-Today/non-Week tabs (`closet`, `queues`, `laundry`, `config`), the UI requests `view=full` (`includeWeek=0` on post-mutation refreshes) to receive the complete payload: `config`, key presence flags, OpenSearch sink metrics, Antigravity Bridge status/jobs, bake queue, archived combos, single-pass cached `buildCalibrationViews()` (`formalityAudit` + `calibrationOverview`), 5-day forecast & optional 5-day plan, all garments, and recent wear/affinity logs.
- **View-Scoped Post-Mutation Refreshes & Warm-Path Coalescing (`HD-046` `P03`–`P04`)**:
  - `src/lib/core/stat-cache.ts` coalesces filesystem `statSync` checks behind a `250 ms` monotonic TTL (`0 ms` under `NODE_TEST_CONTEXT`, configurable via `HEIMDALL_STAT_TTL_MS`) with synchronous write-through invalidation for `global_config.json`, `config.json`, `secrets.local.json`, `users.db` presence, and `seed_catalog.json`.
  - Non-`boot` `GET /api/state` calls run throttled `advanceLaundryTimers()` before reading `dbRevision`, check `todaySolveCache`/`weekPlanCache` using only the cached `ArchivedFilter`, and skip loading `garments`, `lookbooks`, and `pairwise_affinity` on warm `today`, `board`, `slim`, and `week` hits (`TodaySolve` caches `lookbooksCount` and `closetSummary`). `GET /api/state?view=board&compact=1` sends deduplicated `{ garmentsById, todayOutfitsCompact }` payloads hydrated client-side via `hydrateTodayViewPayload()`.
  - `planPostMutationRefresh()` (`src/shared/workspace-read-model.ts`) patches `bakeQueue`, `archivedCombinations`, and `tasteProfile` directly from the `POST /api/actions` response (`0` `/api/state` fetches) for 5 queue/archive-note/prompt-dismiss actions, and for invalidating mutations or job-progress ticks marks off-screen loaded slices in `staleSlices` while refetching only the active slice (`today`, `board`, `week`, or `full&includeWeek=0`). Desktop `ClosetAndSimulator.tsx` now fetches `closet_analytics` lazily when the Analytics sub-tab is active.
- **Paint-first boot (HD-041, 2026-12-19):** the first HTML is the real Heimdall chrome + Today mode rail + `TodayBootSkeleton`; it no longer waits for any solver. `GET /api/state` is split into staged read views: `boot` (config/user/policy only, no engine), `today` (five outfits projected from one cached limit-75 `TodaySolve`), `board` (the same cached 75-look solve, optionally `?compact=1`), `week` (the deferred five-day solve), and the retained full snapshot. A Top-5 boot issues only `boot`+`today`; Deck/deep links wait for `board&compact=1`; the Week tab (or an empty-Today auto-relax) is the only consumer that asks for `week`; other tabs keep using the full snapshot. Snapshot keys derived from the solve-cache identity let the client coordinator (`useWorkspaceData`) discard late responses and older-mode heads/boards. Non-Today tab panels and large overlays are `next/dynamic` chunks loaded on trigger, so the initial route JS carries only the chrome, Today card primitives and coordinator. Ranking/diversity order is unchanged (same `generateRankedOutfits(limit: 75)` call and cache key). Before the `TodaySolve` is cached, the Today board is stable-partitioned so verified lookbook photos come first in both live-generation modes (`HD-045`); Top 5 inherits the same canonical order, while week and other generator callers stay untouched.
- **Cold-load hot path (2026-12-18):** profiling the live-shaped workspace (133 garments / 167 lookbooks) found each full state solve was dominated by `scoreOutfitCandidate()` calling `loadConfig()` (two filesystem stats) for every candidate. `generateRankedOutfits()` now loads the config once and passes `preloadedConfig` into the scorer; all five mode boards plus the week plan stay byte-identical while the cold full solve drops from ~11.5 s to ~3.5 s (slim ≈ 0.7 s). `weekPlanCache`/`todaySolveCache` now live on `globalThis` and share an in-flight promise per key, so concurrent first requests coalesce instead of each paying for a cold solve.

---

### 3.2 Dual-Engine Lookbook Rendering & Zero-Network File-Drop Bridge

Heimdall triggers rendering through **Render Now** / **Render 1:1** (`direct_render_outfit`), **Generate Live** (`generate_live_lookbook`), **Flush Bake Queue** (`flush_bake_queue`), the starter triptych endpoint (`triptych.run`), or the admin-only **Flush to Antigravity** (`flush_bake_queue_to_antigravity`). Gateway renders, triptych runs, and triptych flushes always enter the durable `jobs.db` queue (`lookbook.render`, `triptych.run`, `bake_queue.flush`); synchronous callers await `waitForJob`, async callers receive a job summary and poll. The Antigravity bridge remains the zero-cost, file-drop alternative.

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant UI as "OutfitCard / QueuesHubView"
  participant Actions as "POST /api/actions"
  participant Router as "Direct Engine Policy"
  participant Queue as "jobs.db scheduler"
  participant Gateway as "lookbook/generator.ts + triptych-baker.ts"
  participant Bridge as "antigravity/bridge.ts"
  participant AG as "Antigravity Worker & image-generator"
  participant Disk as "./data/users/<slug>/lookbooks & SQLite"

  User->>UI: Tap Render Now / Generate Live / Flush Bake Queue
  UI->>Actions: POST { action, async? }
  Actions->>Router: Resolve integrations.directImgenMode (auto / live_gateway / antigravity_direct)
  Actions->>Queue: enqueue lookbook.render / bake_queue.flush / antigravity.bake
  Actions-->>UI: 202 job summary, or await waitForJob (settled) for sync calls

  alt Live Gateway job (liveLookbookGeneration=true & under dailyAutoRenderCap)
    Queue->>Gateway: run render / triptych packing / bake-queue flush handler
    Gateway->>Gateway: Reserve TCC credit; select direct refs or fallback boards
    Gateway->>Gateway: Load profile_ref.jpg + garment card images as base64
    Gateway->>Gateway: Call Gemini SDK or CLIProxyAPI (gemini_v1beta / openai_chat)
    Gateway->>Disk: Write media, then commit lookbooks + committed_reservations + dequeue in one transaction
    Gateway-->>Queue: completed (credit confirmed) or failed/cancelled (durable refund pending)
    Queue-->>UI: useJobsPoller GET /api/jobs
  else Route to Antigravity Bridge ($0 Antigravity Direct via jobs.db)
    Queue->>Bridge: Run antigravity.bake; dispatch ConversationService/CreateConversation
    Bridge->>Disk: Transition job to waiting_external in system/jobs.db (external_ref, 5s poll)
    AG->>AG: Spawn image-generator subagent(s) with garment + profile refs
    AG->>Disk: Atomic save .tmp.bake_{hash}.webp -> mv bake_{hash}.webp
    Bridge->>Disk: Background 5s reconciler detects bake_{hash}.webp (> 4096 bytes)
    Bridge->>Disk: Validate + save lookbooks row, append seed_catalog.json, pop bake_queue, mark completed
    Queue-->>UI: useJobsPoller sees completion (optional poll_antigravity_jobs refresh)
  end
```

Why **zero-network atomic file-drop** was chosen over HTTP callbacks from Antigravity workers:
- Worker sandboxes may run without loopback network access (`localhost:3000`) or delegate image generation into child `image-generator` subagents while the parent conversation appears `RUN_STATE_IDLE`.
- Having the worker perform `temp write -> mv` directly into the active tenant's `./data/users/<slug>/lookbooks/bake_<hash>.webp` (or the matching `MediaStore` cache path) alongside subagent-aware polling (`ListConversations` with `parentConversationId`, `45s` startup grace, `30s` idle settle, and `30m` late-file recovery) makes completion detection resilient to sandbox isolation and race conditions.
- **Render-credit settlement (HD-035):** a shared render reserves an idempotent TCC row in `users.db:render_credit_reservations` (key `resv:<jobId>:<seq>`) and updates `render_usage` in the same transaction. For failed/cancelled jobs that still hold a credit reservation, the terminal `jobs.db` UPDATE records `refund_state = 'pending'` in the same statement; `settleJobCredit` then checks `wardrobe.db:committed_reservations` and either confirms the charge or refunds it exactly once. Completion confirms the reservation in place. Boot and 5s sweeps retry pending settlement, waiters/pruning/poller use the shared settled/in-flight predicates (`src/shared/job-status.ts`), and UI gates stay status-only so a pending refund never blocks new work.
- **Just Rendered completion view (HD-039):** every render-complete notification with rendered items — gateway bake-queue flush, Antigravity bake, waited single render and the new polled `triptych.run` completion ticket — offers **View all N rendered**. That action sets the top-level `rendered=<jobId>` URL parameter and opens a portal-independent full-screen overlay which reads `GET /api/jobs/[id]/rendered` and resolves the job-exact batch (including mixed triptych panels/singles) from the existing job record and current tenant lookbooks; closing returns to the originating Today / Week / Queues / Closet context. No new render table is introduced.
- **View-scoped foldability (HD-042):** `src/shared/foldability.ts` declares presence + default disclosure per view/unit (triptych baker: onboarding and Queues → Bake open, Queues → All folded; absent from the read-only Just Rendered view). The shared `FoldRegion` primitive is one chrome-strip button with `aria-expanded`/`aria-controls`; its body remains mounted behind `hidden` + `inert`, so polling, selections and drafts survive a fold. Fold state is local and ephemeral (no URL/config/DB field) and never toggles itself on job or data changes. Just Rendered receives additive, optional triptych group provenance in the existing batch manifest — `triptych.run` from checkpoint triplet records and `bake_queue.flush` recorded when its triplet panels are appended — and the view emits foldable group blocks only when they add information; single-triplet jobs and legacy flushes stay flat.

---

### 3.3 Per-Lane Taste Calibration & Archive Feedback Architecture

Heimdall decouples **dress-code formality expectations** (controlled per day mode) from **personal aesthetic taste** (boldness, contrast, pattern appetite, and fine within-lane polish) while letting users explicitly audit casual-vs-tailored boundaries.

```mermaid
flowchart LR
  subgraph Modal["30-Second Taste Calibrator Modal"]
    laneSelect["Lane Selector (Office Smart / Tailoring / Evening / Casual / High-Low Audit)"]
    duelEngine["buildCalibrationDuels() - 8 to 10 Apples-to-Apples Pairs"]
    actions["Swipe Choice (Pick A / Pick B / Love Both / Skip / Archive Look)"]
  end

  subgraph Solver["Solver & Transactional Ledger"]
    feat["extractOutfitStyleFeatures() & 5 Formality Buckets"]
    btSolver["solveTasteWeightsFromSession()"]
    ledger[("taste_calibrations & taste_calibration_affinity_deltas")]
    archTable[("archived_combinations")]
  end

  subgraph EngineConsumers["Scoring & Rollback"]
    laneWeights["config.json -> tasteProfile.lanes[StyleLaneId]"]
    globalCohesion["config.json -> tasteProfile.formalityCohesion"]
    priors["Archive Role-Pair Penalties & Lane Priors"]
    scorer["scoreOutfitCandidate(mode -> resolveStyleLane)"]
  end

  laneSelect --> duelEngine
  duelEngine --> actions
  actions --> btSolver
  actions -->|"Archive Choice"| archTable
  actions -->|"+0.16 win / -0.06 lose or -0.35 archive"| ledger

  archTable --> priors
  priors --> btSolver
  btSolver -->|"4 Style Lanes Only"| laneWeights
  btSolver -->|"High-Low Audit Only"| globalCohesion

  laneWeights --> scorer
  globalCohesion --> scorer
  priors --> scorer
  ledger -->|"Weighted into pairwise_affinity"| scorer
  ledger -. "Per-Lane Reset reverses sum(delta)" .-> scorer
```

Key architectural invariants:
- Calibrating `sharp_tailoring` **never** alters `casual_weekend` rankings (and vice versa), and uncalibrated lanes avoid inheriting cross-lane `formalityBias` shifts.
- `high_low_audit` modifies **only** global `formalityCohesion` and explicit archives; normal picks inside `high_low_audit` do **not** apply `-0.06` penalties to unselected cohesive vs. clash alternatives.
- Every swipe that adjusts `pairwise_affinity` appends a reversible delta row in `taste_calibration_affinity_deltas` so clearing a single lane reverses only that lane's score shifts.

---

### 3.4 Dual-Sink Structured Observability & OpenSearch Pipeline

```mermaid
flowchart LR
  req["API / UI Request"] -->|"X-Heimdall-Trace-Id or createTraceId()"| emit["logEvent() in src/lib/observability/logger.ts"]
  emit --> scrub["sanitizeForLog() (Secret Key Regex & Base64 Truncation)"]
  scrub --> levelGate{"level >= logging.level?"}
  levelGate -->|"No"| drop["No-op"]
  levelGate -->|"Yes"| disk["Local Sink: ./data/logs/heimdall-YYYY-MM-DD.jsonl (10 MB cap, 14d prune)"]
  scrub --> stdout["Stdout Sink (Console Bracketed Summary)"]
  scrub --> memBuf["enqueueOpenSearchDoc() (Ring Buffer <= 500 Docs)"]
  memBuf -->|"Batch >= 25 or 3000ms Timer"| cb{"Circuit Breaker Open?"}
  cb -->|"Closed"| bulk["POST /_bulk NDJSON (Index: heimdall-logs-YYYY.MM.DD, _id: eventId)"]
  cb -->|"Open (5s..60s)"| hold["Retain in Buffer up to 500"]
  bulk -->|"Success"| osNode[("Shared OpenSearch 2.18.0")]
  osNode --> dashboards["OpenSearch Dashboards (5601) & UI LogViewerPanel"]
  disk -. "Manual Backfill (_id = eventId, chunk=200)" .-> osNode
```

Because `eventId` is indexed as `_id` in every `_bulk` action, streaming delivery and manual historical backfills from `./data/logs/heimdall-*.jsonl` are strictly idempotent without duplicate documents.

### 3.5 Multi-Tenant Authentication & Request Isolation

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant MW as "src/middleware.ts"
  participant Route as "src/app/api/**/route.ts"
  participant Auth as "src/lib/core/auth/"
  participant Tenant as "src/lib/core/tenant-context.ts"
  participant Store as "TenantDbPool / MediaStore"

  User->>MW: Page request
  alt no heimdall_session cookie
    MW-->>User: 302 /login?next=...
  end
  Note over MW,Route: Middleware skips /api/*; route handlers are the authoritative gate
  User->>Route: API request (HttpOnly session cookie or mapped trusted header)
  Route->>Auth: requireAuthUser(req) / requireAdminUser(req)
  Auth-->>Route: AuthUser + per-IP rate limit, or 401/403
  Route->>Tenant: runWithTenant(auth.user, ...)
  Tenant->>Store: AsyncLocalStorage tenant dir, LRU tenant DB / tenant-scoped MediaStore
  Store-->>Route: Tenant data and media
  Route-->>User: Traced JSON or private media response
```

- Accounts, sessions, invites, daily render quotas, and the TCC credit ledger share `system/users.db`; each tenant's wardrobe data lives in `users/<slug>/` (and its private media under the same slug/R2 prefix).
- `middleware.ts` only redirects page routes that lack a `heimdall_session` cookie and deliberately skips `/api/*`. API handlers call `requireAuthUser` / `requireAdminUser`, then `runWithTenant` (the known `/api/auth/me` allowlist exception still authenticates but does not bind a tenant context); `getDataDir()` fails closed without that context. Trusted header authentication must be explicitly configured and mapped in `global_config.json`.
- `TenantDbPool` keeps at most 16 tenant databases open (LRU) with monotonic revisions. Admin-only `/admin` and `scope=all` APIs govern users, invites, quotas, and cross-tenant logs. Media reads use the authenticated `MediaStore` allowlist with `Cache-Control: private`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.

### 3.6 Nightly Scheduler & 06:00 Pre-Render Flow (HD-001 / HD-038)

`src/lib/jobs/scheduler.ts` owns the single process-wide scheduler tick (a `globalThis`-stored 60 s interval, started from `src/instrumentation.ts` and lazily from `GET /api/state`; disabled with `HEIMDALL_DISABLE_JOB_WORKER=1` and during production builds). Each tick enumerates active users, binds `runWithTenant`, and evaluates that tenant's local `config.location.timezone` wall clock against `integrations.nightlyPreRenderTime` (default `06:00`).

```mermaid
sequenceDiagram
  autonumber
  participant Timer as "scheduler.ts 60s tick"
  participant Tenant as "runWithTenant(user)"
  participant Engine as "generateRankedOutfits + weather"
  participant Action as "direct_render_outfit (handleBakeActions)"
  participant Jobs as "jobs.db"
  Timer->>Tenant: active users → local date due & not already claimed in users.db?
  Tenant->>Tenant: gates; credit cap = dailyAutoRenderCap clamped to quota; used = render_usage.shared_count
  Tenant->>Tenant: claimNightlySchedulerDate (conditional UPSERT) + traceId
  loop office_smart, sharp_tailoring, zero_iron_rush
    Tenant->>Engine: score today's board, collect top outfit with no lookbookImage (fresh per mode)
    Engine-->>Tenant: slots + signatureHash (no dispatch inside the loop)
  end
  alt 3 candidates, ≥1 credit, live gateway, no active flush, pack eligible
    Tenant->>Tenant: stage 3 bake_queue rows; shared helper plans checkpoint/packSummary
    Tenant->>Jobs: enqueue one bake_queue.flush (priority 50, maxAttempts 1, 1 credit / 3 looks)
  else single fallback
    Tenant->>Action: async ActionContext, clientSource="scheduler", shared traceId
    Action->>Jobs: enqueue lookbook.render (gateway) or antigravity.bake (bridge)
  end
  Tenant->>Tenant: finishNightlySchedulerRun + scheduler.nightly_render events with traceId
```

- **Eligibility & credit budget:** active user, `features.nightlyPreRender`, `features.liveLookbookGeneration`, and instance policy `allowNightlyPreRender` (or a personal Gemini BYOK key, mirroring the Settings lock). The effective cap remains `dailyAutoRenderCap` clamped to `dailyRenderQuota` in multi-user mode (`0` = quota / unlimited single-user). It is compared with `getTodayRenderUsage(user.id).sharedCount` (**credits**, not completed lookbook rows); a single or a packed 3-up triptych costs `1` credit. `todayLiveRendersCount` is display data in `/api/state` only. The preflight is advisory: the job-handler TCC reservation is the final atomic gate, and the in-run budget decrements by one per enqueued single or packed group.
- **Primary workday modes:** `office_smart`, `sharp_tailoring`, `zero_iron_rush`. The scheduler collects the first ranked outfit without a `lookbookImage` that was not already chosen for an earlier mode in the same run, without dispatching inside the scoring loop. With one candidate per mode, the new day-mode-first packing still legitimately crosses the three mode leftovers to form a trio.
- **Durable claim:** `system/users.db:nightly_scheduler_state` has one row per user. `claimNightlySchedulerDate()` performs a single conditional UPSERT (`last_run_date IS NOT excluded.last_run_date`, or `force` for reruns) and checks `.changes === 1`; a failed claim is `already_ran`/`not_due`. `finishNightlySchedulerRun()` updates outcome/dispatched/outcomes only for the matching claimed date. A legacy `users/<slug>/scheduler_state.json` is validated, imported with `INSERT OR IGNORE`, and renamed `.migrated`; it is no longer in any R2 state allowlist.
- **Dispatch reuse & packing:** gateway runs with three candidates, at least one credit, and no active `bake_queue.flush` build transient items and call `evaluateBakeQueuePackEligibility`. Eligible trios are staged with `queueOutfitForBake()` and enqueued through the same `enqueueBakeQueueFlush()` helper as the public action (checkpoint/packSummary unchanged; public key `"bake:flush"`, nightly key `"bake:flush:nightly:<localDate>"`). One `bake_queue.flush` job targets only those three hashes, at `priority: 50`, `maxAttempts: 1`; all three mode outcomes share its `jobId`, `packed: true`, and `packSummary` (`1` triplet, `0` singles, `estimatedCredits: 1`). A pre-existing flush records `flush_in_progress` and skips; ineligible, fewer-than-three-candidate, or Antigravity cases fall back to the existing async `direct_render_outfit` singles within remaining credits. Staging/enqueue failures remove only rows the scheduler inserted and never dispatch extra singles after the attempt.
- **Settings/status:** the Settings flag exposes a time input for `nightlyPreRenderTime`; `GET /api/state` full responses include the unchanged `nightlyScheduler: NightlySchedulerStatus` field shape (enabled, timezone/time, due, cap/today count, last trace/outcome). `lastRunDate` is `null` with no DB row; the status path performs one primary-key read. No new HTTP route is introduced.

---

## 4. Deployment & Networking Topologies

### 4.1 Local macOS + Tailscale Development / Host Mode
- **Execution**: `npm run dev` or `npm run build && npm run start` listens on `0.0.0.0:3000`.
- **Authentication**: The app is fail-closed multi-tenant even locally; it needs an initialized `data/system/users.db` (hydrated or migrated) and serves `/login`, `/invite/[code]`, and `/admin`. A blank `./data` directory has no interactive bootstrap/setup path.
- **Companion Services**: CLIProxyAPI runs via Homebrew on `127.0.0.1:8317`; Antigravity bridge environment variables (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`) are automatically inherited when the server is launched inside an Antigravity session.
- **Mobile Access**: Personal devices reach Heimdall over Tailscale MagicDNS (port `3000`) or local Wi-Fi IP without exposing ports to the public internet.

### 4.2 Always-On PC (Docker Compose Container Mode)
- `Dockerfile` compiles Next.js in standalone mode (`DOCKER_BUILD=1`) onto `node:22-bookworm-slim` (`~0` native add-on compilation needed since `node:sqlite` is built into Node 22).
- `docker-compose.yml` mounts `./data:/app/data`, gives the worker `./data/models:/app/models` and read-only `./data/system:/app/config`, configures `host.docker.internal:host-gateway`, and sets `DOCKER_CONTAINER=1`.
- Both `resolveGatewayBaseUrl()` (`src/lib/lookbook/generator.ts`) and `resolveOpenSearchBaseUrl()` (`src/lib/observability/opensearch-sink.ts`) detect `DOCKER_CONTAINER=1` and automatically translate configured `127.0.0.1` / `localhost` URLs to `host.docker.internal` so config remains portable across native and Docker deployments.

### 4.3 Shared Single-Node OpenSearch Stack
- Defined separately in `infra/opensearch/docker-compose.yml` so **one** lightweight OpenSearch (`Xms512m` / `Xmx512m`, `discovery.type=single-node`) and OpenSearch Dashboards instance can serve Heimdall alongside other personal self-hosted apps without duplicating JVM overhead.
- `PUT /_index_template/heimdall-logs-template` configures `number_of_shards: 1` and `number_of_replicas: 0`, ensuring single-node clusters report **GREEN** rather than yellow unassigned-replica status.

### 4.4 Production VPS (Cloudflare Tunnel + Private R2)
- **Topology:** `docker-compose.yml` + `docker-compose.prod.yml` run `heimdall` on host loopback (`127.0.0.1:3000`), the enrichment worker on the `internal: true` `heimdall_internal` network, and `cloudflared` on `heimdall_edge`; UFW exposes only SSH. Cloudflare Tunnel publishes the hostname without opening inbound web ports.
- **State and media:** production uses `mediaStore.driver: "r2"` with the `live` prefix, `MediaStore` RAM/disk cache, secure cookies, and nightly `VACUUM INTO` SQLite/state snapshots to R2. `/admin` governs users, invites, quotas, gateway providers, and global config. See [VPS_DEPLOYMENT.md](VPS_DEPLOYMENT.md) for the full runbook and UAT workflow.

---

## 5. Security, Privacy & Reliability Design

| Domain | Mechanism | Implementation Location |
| :--- | :--- | :--- |
| **Authentication & Tenant Isolation** | `requireAuthUser` / `requireAdminUser` authenticate every non-public API from the session cookie or an explicitly mapped trusted header and apply per-IP rate limits; handlers then bind `runWithTenant` (the known `/api/auth/me` allowlist exception does not yet bind a tenant context). `middleware.ts` only redirects cookie-less page routes; it does not trust unverified Cloudflare headers. | `src/lib/core/auth/`, `src/lib/core/tenant-context.ts`, `src/middleware.ts` |
| **Media Authorization & Allowlist** | `normalizeMediaRelPath()` restricts reads to `garments/{cards,cutouts,staging}/`, `lookbooks/`, and `reference/` raster files; uploads are checked with `detectImageMagic()`. Traversal/invalid paths return `403`, missing or other-tenant media returns `404`, and responses keep private cache headers with CSP sandbox. Strict filename validation also gates `ingest_baked_lookbook` (`^[a-zA-Z0-9_-]+\.(webp\|png\|jpg\|jpeg)$`). | `src/app/api/media/[...slug]/route.ts`, `src/lib/core/media-store.ts`, `src/lib/actions/lookbooks.ts` |
| **Secret Segregation & Redaction** | Shared API keys, R2 credentials, and OpenSearch credentials live in `./data/system/secrets.local.json`; per-tenant `secrets.local.json` is only for optional BYOK Gemini/CLIProxy keys. `sanitizeForLog()` masks keys matching `/password\|passwd\|secret\|token\|csrf\|cookie\|credential\|api[-_]?key\|^authorization$/i`, `sk-` / `AIza` / `Bearer` token strings, base64 `data:image/*` payloads, and strings `> 1200` chars. | `src/lib/core/config.ts`, `src/lib/observability/logger.ts` |
| **OpenSearch Transport** | Supports `none`, `basic`, and `api_key` auth, plus explicit `allowInsecureTls` flag via a per-request `https.Agent({ rejectUnauthorized: !cfg.allowInsecureTls })`. | `src/lib/observability/opensearch-sink.ts` |
| **SQLite Crash Resilience & Credit Settlement** | Uses `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL` with synchronous multi-step transactions for seed sync, session logging, per-lane delta reversals, and the TCC credit ledger. Failed/cancelled jobs with a credit reservation durably set `refund_state = 'pending'`; `wardrobe.db:committed_reservations` proves saved lookbooks, while boot/5s sweeps settle refunds exactly once. | `src/lib/db/{schema,pool}.ts`, `src/lib/db/repo/*`, `src/lib/jobs/queue/{credit-settlement,index}.ts`, `src/lib/core/auth/{render-credits,index}.ts`, `src/shared/job-status.ts` |
| **Mobile Shell & Viewport Safety** | Below 768px the app shell uses safe-area-derived gutters (`--safe-*`), a compact `<640px` header + MENU sheet, a fully visible 5-cell occasion grid and one `DialogSurface` overlay contract (portal, inert shell, scroll lock, focus trap/restore, Back-to-close). `viewportFit: cover` + `interactiveWidget: resizes-content`, 16px coarse-pointer inputs and 44/36px touch floors are statically and CDP-audited (`npm run test:mobile`, opt-in). | `src/styles/globals.css`, `src/app/layout.tsx`, `src/app/page.tsx`, `src/components/ui/DialogSurface.tsx`, `src/hooks/useDialogSurface.ts`, `tests/invariants/mobile-experience.test.ts` |

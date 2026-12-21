# Heimdall — Low-Level Class, Module & API Design (LLD)

This document specifies Heimdall's TypeScript domain models, SQLite relational schema, scoring mathematics, calibration solver, background bridge state machines, URL history router, UI component contracts, and HTTP REST APIs.

---

## 1. Codebase Module Map & Layer Dependencies

Heimdall is organized in runtime layers: **type-only** contracts (`src/types/**`), **pure isomorphic helpers** (`src/shared/**`), **server/domain modules** (`src/lib/{core,db,observability,styling,lookbook,antigravity,enrichment,jobs,actions}/`, acyclic), **client hooks** (`src/hooks/**`), **domain-grouped UI** (`src/components/{ui,today,planner,laundry,closet,queues,taste,settings,admin}/**`), and the App Router (`src/app/**`). Styles live in `src/styles/{globals,tokens}.css`. Boundaries are enforced by `tests/invariants/architecture-boundaries.test.ts`; imports inside `src/{lib,shared,types}` are relative, everywhere else uses `@/…`.

```mermaid
flowchart TD
  subgraph UI["Client SPA Layer"]
    page["src/app/page.tsx"]
    router["src/shared/url-router.ts"]
    oklchClient["src/shared/color-oklch.ts"]
    comps["src/components/* (domain-grouped views)"]
  end

  subgraph API["Next.js App Router APIs"]
    rState["/api/state/route.ts"]
    rActions["/api/actions/route.ts"]
    rLogs["/api/logs/route.ts"]
    rUpload["/api/upload/route.ts"]
    rMedia["/api/media/[...slug]/route.ts"]
  end

  subgraph Domain["Core Domain & Planners"]
    engine["src/lib/styling/engine.ts"]
    calibrator["src/lib/styling/taste-calibrator.ts"]
    lanes["src/shared/taste-lanes.ts"]
    weather["src/lib/styling/weather.ts"]
    lookgen["src/lib/lookbook/generator.ts"]
    bridge["src/lib/antigravity/bridge.ts"]
    bakeq["src/lib/lookbook/bake-queue.ts"]
  end

  subgraph Infra["Persistence, Config & Telemetry"]
    db["src/lib/db/{schema,pool,repositories}.ts (node:sqlite WAL)"]
    cfg["src/lib/core/config.ts (Zod + secrets)"]
    auth["src/lib/core/{auth,tenant-context}.ts"]
    logger["src/lib/observability/logger.ts (JSONL + redaction)"]
    osSink["src/lib/observability/opensearch-sink.ts"]
  end

  page --> router
  page --> comps
  comps --> oklchClient
  page --> rState
  page --> rActions
  comps --> rLogs
  comps --> rUpload

  rState --> engine
  rState --> calibrator
  rState --> weather
  rState --> bridge
  rActions --> engine
  rActions --> calibrator
  rActions --> lookgen
  rActions --> bridge
  rActions --> bakeq
  rLogs --> logger
  rLogs --> osSink
  rUpload --> db
  rMedia --> cfg
  rState --> auth
  rActions --> auth
  rUpload --> auth
  rMedia --> auth

  engine --> db
  engine --> calibrator
  engine --> lanes
  engine --> cfg
  calibrator --> lanes
  calibrator --> db
  lookgen --> db
  lookgen --> bakeq
  lookgen --> engine
  bridge --> db
  bridge --> bakeq
  db --> cfg
  db --> logger
  logger --> osSink
  logger --> cfg
  osSink --> cfg
```

### Module Inventory

| Layer | File Path | LOC | Primary Responsibility |
| :--- | :--- | :---: | :--- |
| **Shared Types** | `src/types/*` (`index.ts` barrel) | — | Type-only domain contracts, API payloads, taste calibration & observability interfaces. |
| **Config & Secrets** | `src/lib/core/config.ts`, `config-schemas.ts` | 553 + 594 | Zod validation (`AppConfigSchema`), deep lane merging (`mergeTasteProfile`), `mtimeMs` cache, secret helpers (`./data/system/secrets.local.json` and per-tenant `secrets.local.json`). |
| **Persistence** | `src/lib/db/*.ts` (incl. `migrations/legacy.ts`) | 2,497 | `node:sqlite` WAL initialization/schema, tenant pool/context, repositories, `seed_catalog.json` auto-sync, timed laundry advances, cache revision counter, transactional calibration deltas & lane resets. |
| **Styling Engine** | `src/lib/styling/engine.ts` | 1,562 | OKLCH math, visual twins, hard vetoes, 6-factor scorer, two-pass `generateRankedOutfits`, `solveFiveDayWeek`, `packTripCapsule`, purchase sim, orphan/CPW report. |
| **Taste Lanes** | `src/shared/taste-lanes.ts` | 106 | Constants & mapping helpers (`resolveStyleLane`, `bucketToCalibrationLane`, `isLaneCalibrated`, `isAnyTasteCalibrated`). |
| **Taste Calibrator** | `src/lib/styling/taste-calibrator.ts` | 1,313 | 5-axis feature extraction, 5 formality buckets, per-lane eligibility filters, archive priors/penalties, duel scheduler, Bradley-Terry weight solver. |
| **Weather** | `src/lib/styling/weather.ts` | 256 | Open-Meteo 5-day hourly fetcher, 15-min cache, 3.5s abort timeout, commute slice aggregation, Dublin deterministic fallback. |
| **Nightly Scheduler** | `src/lib/jobs/scheduler.ts` | — | Single process-wide 60 s tick (globalThis timer, tenant-timezone due check), atomic `users.db:nightly_scheduler_state` claim, shared-credit cap gates, 3-up `bake_queue.flush` packing for the three primary workday modes with `direct_render_outfit` single fallback, correlated `scheduler.nightly_render` logs. |
| **Live Imgen** | `src/lib/lookbook/generator.ts` | 1,538 | Gemini Direct SDK & CLIProxyAPI (`gemini_v1beta` / `openai_chat`) gateway probes, daily cap enforcement, multi-shape base64 payload extractor. |
| **Prompt Builder** | `src/lib/lookbook/prompts.ts` | 521 | Unified single/triptych lookbook prompt builder: rotating backdrops, card-first garment refs, cached weather nudge, prompt-length budget. |
| **Bake Queue** | `src/lib/lookbook/bake-queue.ts` | 206 | Per-tenant SQLite queue in `users/<slug>/wardrobe.db:bake_queue` (legacy `bake_queue.json` is read once by `migrateLegacyBakeQueueIfNeeded()` and renamed `.migrated`); newest-first (`queued_at DESC, rowid DESC`), dedupe by `signatureHash`, prompts built via `prompts.ts`. |
| **Action Dispatch** | `src/lib/actions/*.ts` | — | Domain-grouped `/api/actions` dispatch for wardrobe, bake/render, settings, taste, and lookbooks, plus shared context/response helpers. |
| **Job Queue** | `src/lib/jobs/queue/`, `src/lib/jobs/handlers/`, `src/shared/job-status.ts` | 5,149 | Durable SQLite WAL scheduler (`system/jobs.db`): pools/leases, `waiting_external` reconciler, TCC credit settlement (`refund_state` + boot/5s sweeps), shared settled/in-flight predicates. |
| **AG Bridge** | `src/lib/antigravity/bridge.ts` | 1,718 | `ConversationService` Connect RPC client, worker prompt templating, subagent-aware polling, zero-network file-drop auto-ingestion. |
| **Logger** | `src/lib/observability/logger.ts` | 379 | `traceId`/`eventId` synthesis, recursive secret/base64 redaction, 10 MB daily JSONL writer, hourly retention pruner, local search/stats. |
| **OpenSearch Sink** | `src/lib/observability/opensearch-sink.ts` | 680 | Async ring buffer (`<= 500`), `_bulk` NDJSON shipper (`_id = eventId`), circuit breaker, template installer (`replicas: 0`), idempotent backfill, DSL search + aggs. |
| **Client OKLCH** | `src/shared/color-oklch.ts` + `src/components/closet/extract-garment-profile.ts` | — | Pure sRGB→OKLCH math & colour-family classifier; browser Canvas sampling, outer-7% studio background masking, 3-cluster OKLab k-means live in the closet component helper. |
| **URL Router** | `src/shared/url-router.ts` + `src/hooks/useAtelierRouter.ts` | — | Bidirectional URL query parser/serializer plus the `History` API (`pushState`/`replaceState`/`popstate`) hook (`useAtelierRouter`). |
| **API Routes** | `src/app/api/**/route.ts` | — | 18 Next.js route handlers (state, actions, auth, admin, enrichment, triptych, media, upload, profile/photo, logs, jobs, and the `jobs/[id]/rendered` manifest). |
| **Client Views** | `src/app/**/*.tsx`, `src/components/**/*.tsx` | — | Layout shell, `page.tsx` SPA coordinator, 21 domain-grouped components/modals, and `src/hooks/**`. |

---

## 2. Domain Model & TypeScript Class/Interface Diagrams

### 2.1 Wardrobe, Scoring, Weather & Analytics Domain

```mermaid
classDiagram
  class Garment {
    +string id
    +string name
    +GarmentCategory category
    +string subcategory
    +ColorFamily colorFamily
    +string dominantHex
    +oklch L_C_H
    +PatternType pattern
    +FitSilhouette fitSilhouette
    +InventoryStatus status
    +LaundryState laundryState
    +number formality
    +number warmth
    +boolean rainSafe
    +boolean suede
    +boolean officeFriendly
    +number wearsSinceWash
    +number totalWears
    +number costEur
  }

  class OklchSwatch {
    +string hex
    +number L
    +number C
    +number H
    +number weight
    +string undertone
    +string value
  }

  class OutfitSlots {
    +Garment baseTop
    +Garment midLayer
    +Garment blazer
    +Garment outerwear
    +Garment trousers
    +Garment footwear
  }

  class ScoreBreakdown {
    +number colorHarmony
    +number patternBalance
    +number weatherAndThermal
    +number officePeelability
    +number silhouetteAndCollar
    +number rotationAndTaste
    +number oklchDeltaL
  }

  class ScoredOutfit {
    +string signatureHash
    +string semanticKey
    +DayMode dayMode
    +string[] garmentIds
    +number totalScore
    +number peeledScore
    +string[] whyItWorks
    +string[] cautions
    +string lookbookImage
    +string lookbookMatchType
  }

  class DailyForecastSummary {
    +string date
    +string dayName
    +boolean commuteRainRisk
    +number effectiveTempC
  }

  class WeatherSlice {
    +string label
    +number tempC
    +number feelsLikeC
    +number rainProbPct
    +number rainMm
    +number windKmh
  }

  class TripCapsulePlan {
    +Garment[] capsuleItems
    +number totalItemsCount
    +number reuseEfficiency
  }

  class ClosetAnalyticsReport {
    +summary metrics
    +topWorkhorses list
    +CpwGarmentMetric[] cpwMetrics
    +gapOpportunities list
    +OrphanDiagnosisItem[] orphanDiagnostics
  }

  Garment "1" *-- "0..*" OklchSwatch : swatches
  OutfitSlots "1" o-- "3..6" Garment : slots
  ScoredOutfit "1" *-- "1" OutfitSlots : slots
  ScoredOutfit "1" *-- "1" ScoreBreakdown : breakdown
  DailyForecastSummary "1" *-- "3" WeatherSlice : am_office_pm
  TripCapsulePlan "1" *-- "0..*" Garment : capsuleItems
  TripCapsulePlan "1" *-- "0..*" ScoredOutfit : dailyOutfits
```

### 2.2 Configuration, Per-Lane Taste Calibration, Queues & Observability Domain

```mermaid
classDiagram
  class AppConfig {
    +number version
    +features flags
    +location dublinSettings
    +commuteWindows hours
    +careBudgets map
    +integrations settings
  }

  class TasteProfileConfig {
    +boolean calibrated
    +boolean cohesionCalibrated
    +boolean includeArchiveSignals
    +number formalityBias
    +number formalityCohesion
    +number colorBoldness
    +number contrastPreference
    +number patternAppetite
    +lanes map_by_StyleLaneId
  }

  class LaneTasteWeights {
    +boolean calibrated
    +string calibratedAt
    +number roundsCompleted
    +number formalityBias
    +number colorBoldness
    +number contrastPreference
    +number patternAppetite
  }

  class TasteCalibrationCandidate {
    +string lookbookId
    +string signatureHash
    +string title
    +string filePath
    +string[] garmentIds
    +FormalityBucketId bucket
  }

  class OutfitStyleFeatures {
    +number avgFormality
    +number minFormality
    +number maxFormality
    +number formalitySpread
    +number colorBoldness
    +number contrastDeltaL
    +number patternIntensity
    +FormalityBucketId bucket
    +string[] rolePairKeys
  }

  class TasteCalibrationDuel {
    +number roundIndex
    +string axisFocus
    +string axisLabel
    +CalibrationLaneId lane
  }

  class AntigravityBakeJob {
    +string jobId
    +string conversationId
    +string dispatchTraceId
    +string mode
    +string[] signatureHashes
    +string[] completedHashes
    +string status
    +string runState
  }

  class BakeQueueItem {
    +string signatureHash
    +string semanticKey
    +string title
    +DayMode dayMode
    +string[] garmentIds
    +string[] referencePaths
  }

  class ArchivedCombination {
    +string signatureHash
    +string twinSignature
    +string semanticKey
    +string title
    +string reason
    +string archivedAt
  }

  class StructuredLogEntry {
    +string timestamp
    +string eventId
    +LogLevel level
    +string traceId
    +string service
    +string category
    +string event
    +boolean ok
    +number durationMs
  }

  class OpenSearchSinkStats {
    +boolean enabled
    +number bufferedCount
    +number shippedCount
    +number failedCount
    +string lastFlushAt
    +string circuitOpenUntil
  }

  AppConfig "1" *-- "1" TasteProfileConfig : tasteProfile
  TasteProfileConfig "1" *-- "0..4" LaneTasteWeights : lanes
  TasteCalibrationCandidate "1" *-- "1" OutfitStyleFeatures : features
  TasteCalibrationDuel "1" *-- "2" TasteCalibrationCandidate : left_and_right
```

---

## 3. Persistence Layer: SQLite Schema & Flat File Contracts

### 3.1 SQLite Entity-Relationship Diagram (`./data/users/<slug>/wardrobe.db`)

`src/lib/db/pool.ts` opens the active tenant's `./data/users/<slug>/wardrobe.db` using Node 22 built-in `DatabaseSync` with `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`. `src/lib/db/schema.ts` initializes the schema idempotently (including the `committed_reservations` credit-commit proof), and `src/lib/db/migrations/legacy.ts` performs one-time legacy JSON queue imports before those files are renamed `*.migrated`. `src/lib/db/index.ts` is the public re-export barrel and triage switchboard; helpers live in `src/lib/db/repo/{garments,laundry-and-wear,lookbooks,archives,calibration}.ts` (legacy `repositories.ts` retired in `HD-048`).

This ER diagram covers only the tenant `wardrobe.db`. The `users.db:render_credit_reservations` TCC ledger, the `jobs.db` credit-settlement columns and the full DDL for both new tables are specified in [§3.4](#34-render-credit-settlement-schema-hd-035).

```mermaid
erDiagram
  garments {
    TEXT id PK
    TEXT name
    TEXT brand
    TEXT category
    TEXT subcategory
    TEXT color_family
    TEXT dominant_hex
    TEXT oklch_json
    TEXT pattern
    TEXT fit_silhouette
    TEXT care_level
    TEXT care_track
    INTEGER formality
    INTEGER warmth
    INTEGER rain_safe
    INTEGER suede
    INTEGER office_friendly
    TEXT status
    TEXT laundry_state
    INTEGER wears_since_wash
    INTEGER max_wears_override
    INTEGER total_wears
    REAL cost_eur
    TEXT last_worn_at
    TEXT ready_at
  }

  lookbooks {
    TEXT id PK
    TEXT signature_hash
    TEXT semantic_key
    TEXT file_path
    TEXT title
    TEXT garment_ids_json
    TEXT created_at
  }

  committed_reservations {
    TEXT reservation_key PK
    INTEGER committed_at_ms
  }

  wear_logs {
    INTEGER id PK
    TEXT worn_date
    TEXT day_mode
    TEXT signature_hash
    TEXT garment_ids_json
    TEXT thermal_feedback
    TEXT created_at
  }

  pairwise_affinity {
    TEXT pair_key PK
    TEXT item_a
    TEXT item_b
    REAL score
    TEXT updated_at
  }

  archived_combinations {
    TEXT signature_hash PK
    TEXT twin_signature
    TEXT semantic_key
    TEXT title
    TEXT day_mode
    TEXT garment_ids_json
    TEXT lookbook_image
    TEXT reason
    TEXT archived_at
  }

  taste_calibrations {
    INTEGER id PK
    TEXT session_id
    INTEGER round_index
    TEXT axis_focus
    TEXT left_hash
    TEXT right_hash
    TEXT choice
    TEXT lane
    TEXT created_at
  }

  taste_calibration_affinity_deltas {
    INTEGER id PK
    TEXT session_id
    TEXT lane
    TEXT pair_key
    REAL delta
    TEXT created_at
  }

  garments }o--o{ pairwise_affinity : "sorted id_a::id_b pairs"
  pairwise_affinity ||--o{ taste_calibration_affinity_deltas : "reversible delta ledger"
  lookbooks }o--o| archived_combinations : "signature_hash suppression"
  taste_calibrations }o--o| taste_calibration_affinity_deltas : "session_id & lane"
```

#### Cache Invalidation, Stat Coalescing & Transactional Integrity in `src/lib/core/stat-cache.ts` and `src/lib/db/{context,pool,repo/*,seed}.ts`
- **In-Process Read Caches, `dbRevision` & `calibrationRevision`**: `garmentsCache`, `lookbooksCache`, `affinityCache`, `archivedCache`, and `archivedFilterCache` avoid repeated JSON parsing and Set allocation per request; every wardrobe mutation calls `invalidateDbCache()`, incrementing `dbRevision` so API caches (`todaySolveCache`, `weekPlanCache`, `__heimdallAnalyticsCache`, `__heimdallArchiveSignalsCache`) miss cleanly on the next call. `ctx.calibrationRevision` (`getCalibrationRevision()`) increments after `COMMIT` in `recordTasteCalibrationSession()`, `clearCalibrationDataForLane()`, and `clearAllCalibrationData()` so skip-only sessions invalidate `globalThis.__heimdallCalibrationViewCache` (LRU max `16`, keyed by `${dataDir}|${rev}|${calRev}|${mediaDriver}` when inputs match cached DB arrays by reference) even when `dbRevision` does not change. `GET /api/state`'s `todaySolveCache`/`weekPlanCache`, `POST /api/actions` `closet_analytics` (`__heimdallAnalyticsCache` / `__heimdallAnalyticsInflight`, LRU max `16`, keyed by user + `dbRevision` + full taste/location/feature digest + archive count), and `GET /api/admin`'s `globalThis.__heimdallTenantStorageCache` (`60 s` TTL, re-checking `wardrobe.db` presence when cached `wardrobeDbExists === false`) live on `globalThis` with per-key in-flight promise coalescing where async and are cleared by `clearHeimdallGlobals()`. `GET /api/admin` uses `getGarmentCount()` / `getLookbookCount()` (`SELECT COUNT(*)` without populating cold garment/lookbook caches).
- **250 ms Monotonic Stat Coalescing & Secrets Cache (`src/lib/core/stat-cache.ts`, `HD-046` `P03`)**: `resolveStatCoalesceTtlMs()` defaults to `250 ms` at runtime, `0 ms` under `NODE_TEST_CONTEXT`, and honors `HEIMDALL_STAT_TTL_MS`. `nowMonotonicMs()` / `isWithinStatTtl()` gate `fs.statSync` calls in `loadGlobalConfig()`, `loadConfig()`, `isMultiUserInitialized()` (`__heimdallMultiUserInitCache`), `syncCatalogFromSeedIfChanged()` (`ctx.lastSeedStatCheckMs`), and `readJsonSecretsCached()` (`__heimdallSecretsCache`: caches parsed `secrets.local.json`, `secretSig`, `r2SecretKeySig`, and `mtimeMs` without poisoning on read/parse error). All `save*`, `writeJsonSecretsCached()` (`0600`), `getUsersDb()`, and seed-catalog writers perform synchronous write-through cache updates.
- **Non-Destructive Seed Hydration (`syncCatalogFromSeedIfChanged`)**: Checks `seed_catalog.json` `mtimeMs` (TTL-coalesced via `ctx.lastSeedStatCheckMs`) in `src/lib/db/seed.ts` on tenant DB open. Uses `INSERT OR IGNORE` for `garments` (never overwriting live `wears_since_wash`, `laundry_state`, `total_wears`, or custom price edits) and `INSERT OR REPLACE` for `lookbooks` inside a single `BEGIN ... COMMIT` transaction.
- **Transactional Per-Lane Calibration Reset (`clearCalibrationDataForLane`)**: Queries `SUM(delta)` grouped by `pair_key` for that `lane` in `taste_calibration_affinity_deltas`, subtracts exact sums from `pairwise_affinity.score` (clamped to `[-3.0, +3.0]`), deletes near-zero rows (`ABS(score) < 0.005`), and removes that lane's rows from `taste_calibration_affinity_deltas` and `taste_calibrations`. `clearAllCalibrationData()` truncates all three tables atomically.

---

### 3.2 Laundry State Machine & Care Budgets

Every garment transitions across six states (`LaundryState`) driven by wear logging (`logOutfitWorn`), passive clock expiry (`advanceLaundryTimers` throttled to 30s), and batch actions (`transitionLaundryBatch`).

```mermaid
stateDiagram-v2
  [*] --> clean_ready

  clean_ready --> airing_rest: "wear (wears < maxWears and restHours > 0) or briefWearOnly"
  clean_ready --> in_hamper: "wear (nextWears >= maxWears, machine washable)"
  clean_ready --> dry_clean_queue: "wear (nextWears >= maxWears, dry_clean_only or blazer/wool)"

  airing_rest --> clean_ready: "ready_at elapsed (advanceLaundryTimers)"
  in_hamper --> hang_drying: "start_wash (ready_at = now + hangDryHours)"
  hang_drying --> clean_ready: "mark_dry_ready / ready_at elapsed (non_iron or low_crease)"
  hang_drying --> needs_ironing: "mark_dry_ready / ready_at elapsed (careLevel = needs_iron)"
  needs_ironing --> clean_ready: "mark_ironed"

  clean_ready --> dry_clean_queue: "send_dry_clean"
  dry_clean_queue --> clean_ready: "manual update_garment (clean_ready)"
```

**Default Category & Track Care Budgets (`DEFAULT_CONFIG.careBudgets` in `src/lib/core/config.ts`)**:

| Track / Category Key | Max Wears (`maxWears`) | Rest Hours (`restHours`) | Hang Dry Hours (`hangDryHours`) | Care Track / Special Rule |
| :--- | :---: | :---: | :---: | :--- |
| `shirt` | 1 | 0 | 10 | `machine_whites_or_colours` |
| `polo_tee` | 1 | 0 | 10 | `machine_colours` |
| `knitwear` | 5 | 24 | 16 | `wool_delicates` |
| `chinos` | 3 | 12 | 12 | `machine_colours` |
| `denim` | 9 | 12 | 16 | `machine_colours` |
| `wool_trousers` | 7 | 48 | 0 | `dry_clean_steam` |
| `blazer_suit` | 12 | 24 | 0 | `dry_clean_steam` |
| `outerwear` | 30 | 0 | 0 | `dry_clean_steam` |
| `footwear` | 999 | 24 | 0 | `blockSuedeInRain: true` |

---

### 3.3 Flat File & SQLite Queue Contracts Under `./data/`

- **`./data/system/jobs.db` (`src/lib/jobs/queue/`, SQLite WAL):** Durable multi-tenant execution queue (`jobs` table with partial unique active `idempotency_key` index and `waiting_external` poll index `idx_jobs_external_poll`). Supports bounded per-pool caps (`cv_sidecar` 1/1, `imgen_gateway` 2/1, `vlm_tagger` 2/1, `io_local` 2/1, `antigravity_rpc` 2/2), backpressure (`maxActivePerTenant: 10`, `maxActiveImportsPerTenant: 3`, `maxGlobalDepth: 100`, `maxSpoolMb: 1024`), 60s leases with 20s renewal, 5s server-side `waiting_external` reconciler (`reconcileDueExternalJobsOnce`), and priority tiers (`100` interactive uploads/rotates/slices, `90` live/direct renders, `80` commits/compositing, `50` batch imports/flushes/retags, `40` `retag.batch`, `20` `logs.*`). **Credit settlement columns** (HD-035): `reservation_key`, `reservation_source`, `reservation_seq`, `refund_state` (`none | pending | done`), `refund_outcome` (`refunded | refunded_stale | confirmed | noop`), `refund_attempts`, `refund_error`, plus partial index `idx_jobs_refund_pending`. The failure/cancel terminal writer commits the outcome and `refund_state='pending'` in one statement; `settleJobCredit` confirms via the ledger/commit proof or refunds, while successful render handlers confirm the reservation in place. Boot sweeps (`reconcileOrphanedReservedCreditsOnce`) and boot/5s sweeps (`settlePendingRefundsOnce`) recover crashes. `src/shared/job-status.ts` (`isJobSettled`, `isJobInFlight`, `jobPhase`) governs waiters/pruning/background polling, while user-blocking gates remain status-only and `waitForJob` resolves only after settlement.
- **`./data/system/users.db:render_credit_reservations` (`src/lib/core/auth/`, SQLite WAL):** TCC ledger keyed by `reservation_key` (`resv:<jobId>:<seq>`), with `user_id`, `user_slug`, `job_id`, `triplet_index`, `source` (`shared | byok`), `usage_date`, `status` (`reserved | committed | refunded`), and timestamps. `reserveRenderCreditByKey` atomically CAS-increments `render_usage` in the same transaction and is idempotent per key (a refunded key is dead); `confirmRenderCreditByKey`/`refundRenderCreditByKey` are one-shot, and refunds decrement `render_usage` only when `usage_date` is today UTC. `listReservedRenderCredits` feeds the boot orphan reconciler.
- **`./data/system/users.db:nightly_scheduler_state` (`src/lib/core/nightly-scheduler-state.ts`, SQLite WAL):** one local-date claim/status row per `user_id` (`last_run_date`, `last_run_at`, `last_trace_id`, `last_outcome`, `last_dispatched`, `last_outcomes_json`, `updated_at`). The claim is a single conditional UPSERT; reads are private status/claim paths, not tenant wardrobe data (no FK, no `getDbRevision()` bump). A legacy `users/<slug>/scheduler_state.json` is imported once and renamed `.migrated`.
- **`./data/users/<slug>/wardrobe.db` staging tables (`src/lib/db/schema.ts` DDL; `src/lib/db/repo/{garments,lookbooks}.ts` helpers):** `bake_queue`, `enrichment_batches`, `enrichment_draft_items`, `retag_queue`, `retag_queue_meta`, and `committed_reservations` (`reservation_key`, `committed_at_ms`; written inside the same transaction as a lookbook commit so crash settlement confirms rather than refunds an already-saved render). Enrichment/retag staging mutations never call `invalidateContextCaches()` / bump `getDbRevision()`; lookbook and bake-queue commits invalidate the tenant context cache as usual.

| File | Writer Module | Reader Module(s) | Retention / Format Specification |
| :--- | :--- | :--- | :--- |
| `./data/system/global_config.json` & `./data/users/<slug>/config.json` | `src/lib/core/config.ts` | All server & API modules | Validated by Zod schemas (`GlobalConfigSchema` / `AppConfigSchema`); cached in memory keyed by `mtimeMs`; defaults created automatically if missing. |
| `./data/system/secrets.local.json` & per-tenant `secrets.local.json` | `src/lib/core/config.ts` | `config.ts`, `src/lib/lookbook/generator.ts`, `src/lib/observability/opensearch-sink.ts` | JSON map of `{ geminiApiKey, cliProxyApiKey, opensearchPassword, opensearchApiKey }`. Never returned by HTTP GET or persisted inside `jobs.db`. |
| `./data/users/<slug>/seed_catalog.json` | `src/lib/db/repositories.ts` (`commitEnrichmentGarmentsAtomically`, `commitLookbooksAndDequeueBatch`), `src/lib/db/seed.ts` | `src/lib/db/seed.ts` | Canonical `{ garments: Garment[], lookbooks: LookbookEntry[] }` snapshot written atomically via temp file + rename. |
| `./data/system/users.db:nightly_scheduler_state` | `src/lib/core/nightly-scheduler-state.ts` | `src/lib/jobs/scheduler.ts` (`getNightlySchedulerStatus`, claim/finish) | One row per user; atomic conditional UPSERT claims tenant-local `YYYY-MM-DD`; guarded finish persists outcome/dispatched/per-mode outcomes. Legacy JSON is imported once and renamed `.migrated`; no R2 state-file allowlist. |
| `./data/cache/{uploads,jobs}/<jobId>/` | `src/lib/jobs/handlers/`, `src/lib/enrichment/jobs.ts`, `src/lib/lookbook/triptych-baker.ts` | `src/lib/jobs/handlers/`, `src/lib/jobs/queue/` | Disk-spooled multipart uploads and intermediate contact sheets bounded by `maxSpoolMb` (`1024 MB`); pruned immediately on stage handoff/terminal cleanup. |
| `./data/logs/heimdall-YYYY-MM-DD.jsonl` | `src/lib/observability/logger.ts` | `logger.ts`, `logs/route.ts` | Line-delimited `StructuredLogEntry` records; `traceId` clamped to `/^[a-zA-Z0-9_-]{4,64}$/`; max `10 MB` (`MAX_DAILY_LOG_BYTES`) per day; auto-pruned beyond `logging.retentionDays` (`14`). |

---

### 3.4 Render-Credit Settlement Schema (HD-035)

One reservation spans three SQLite databases. There is no cross-database FK (nor a cross-DB transaction); the shared `reservation_key` (`resv:<jobId>:<seq>`) is the link. Authority is split by where the fact lives:

| Database | Object | Role |
| :--- | :--- | :--- |
| `system/users.db` | `render_credit_reservations` (table) | **TCC ledger** — is a credit `reserved`, `committed`, or `refunded`? Updated in the same transaction as `render_usage`. |
| `users/<slug>/wardrobe.db` | `committed_reservations` (table) | **Commit proof** — was the lookbook actually saved? Inserted in the same transaction as the lookbook rows. |
| `system/jobs.db` | `jobs.reservation_key`, `jobs.reservation_source`, `jobs.reservation_seq`, `jobs.refund_state`, `jobs.refund_outcome`, `jobs.refund_attempts`, `jobs.refund_error` (columns) | **Settlement glue** — which reservation belongs to this job, and has its refund been settled? |

#### `users.db:render_credit_reservations` — TCC ledger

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

- `reserveRenderCreditByKey()` takes `BEGIN IMMEDIATE`, reuses an existing `reserved`/`committed` row (so a replay never double-charges), and for a new key CAS-increments `render_usage` + inserts the ledger row in the same transaction. A key in `refunded` state is dead and is not reusable.
- `confirmRenderCreditByKey()` moves `reserved -> committed` once; `refundRenderCreditByKey()` moves `reserved -> refunded` once (idempotent) and decrements `render_usage` only when `usage_date` is the current UTC day.
- This ledger lives in `users.db` because `render_usage` lives there: quota CAS and reservation state must be atomic, and the ledger must still be settleable if a tenant's wardrobe DB is unavailable.

#### `wardrobe.db:committed_reservations` — commit proof

```sql
CREATE TABLE IF NOT EXISTS committed_reservations (
  reservation_key TEXT PRIMARY KEY,
  committed_at_ms INTEGER NOT NULL
);
```

`commitLookbooksAndDequeueBatch(entries, hashes, { reservationKey })` inserts the proof row with `INSERT OR IGNORE` in the **same `BEGIN IMMEDIATE … COMMIT`** as the lookbook upsert and bake-queue dequeue. It is intentionally tiny and stores no ledger state. `settleJobCredit()` checks it via `hasCommittedReservationForSlug()`: proof present → confirm the ledger row (do not refund); proof absent → refund. This closes the crash window after the lookbook commit but before the job/ledger update (and lets the triptych slice stage skip re-slicing when proof exists).

#### `jobs.db:jobs` — credit settlement columns (ALTER TABLE additions, not a new table)

`getJobsDb()` adds these columns idempotently with `PRAGMA table_info(jobs)` on older databases:

| Column | Type / default | Meaning |
| :--- | :--- | :--- |
| `reservation_key` | `TEXT` | Current/attempt key (`resv:<jobId>:<seq>`); cleared on confirm/release/settlement. |
| `reservation_source` | `TEXT` | `shared` or `byok` for this attempt. |
| `reservation_seq` | `INTEGER NOT NULL DEFAULT 0` | Monotonic per-job attempt counter producing unique keys on retry. |
| `refund_state` | `TEXT NOT NULL DEFAULT 'none'` | `none | pending | done`. Terminal failed/cancelled writes set `pending` when a reservation exists. |
| `refund_outcome` | `TEXT` | `refunded | refunded_stale | confirmed | noop` — set alongside `refund_state='done'`. |
| `refund_attempts` | `INTEGER NOT NULL DEFAULT 0` | Incremented when settlement throws. |
| `refund_error` | `TEXT` | Last settlement error; cleared on success. |

Partial index: `CREATE INDEX IF NOT EXISTS idx_jobs_refund_pending ON jobs(updated_at_ms) WHERE refund_state = 'pending';`.

Settlement ladder: terminal write sets `status='failed'|'cancelled'` + `refund_state='pending'` in one statement → immediate `settleJobCredit()` → if that throws, the boot and 5s `settlePendingRefundsOnce()` sweeps retry until `done`. `isJobSettled`/`isJobInFlight`/`jobPhase` in `src/shared/job-status.ts` define the distinction between a terminal outcome and a settled credit.

---

### 3.5 Nightly Scheduler State & Pre-Render Contract (HD-001 / HD-038)

- **Timer & concurrency:** `src/lib/jobs/scheduler.ts` stores `{ started, timer, tickRunning, inFlightUserIds }` under `globalThis.__heimdallNightlySchedulerState`; `ensureNightlySchedulerStarted()` arms one unref'd 60 s interval after `ensureJobSystemReady()` in `src/instrumentation.ts` and lazily in `GET /api/state`. `HEIMDALL_DISABLE_JOB_WORKER=1` and `NEXT_PHASE=phase-production-build` skip it. A tick guard and per-user `inFlightUserIds` prevent concurrent solves/dispatches.
- **Due calculation:** parse `integrations.nightlyPreRenderTime` as 24-hour `HH:MM` (Zod-validated; parser also accepts `H:MM` and invalid values fall back to `06:00`). `getNightlyLocalClock(now, config.location.timezone)` returns local `YYYY-MM-DD` + minute-of-day via `Intl.DateTimeFormat` (bad tzdata falls back to UTC). Due iff `features.nightlyPreRender`, `localDate !== lastRunDate`, and local minute-of-day ≥ scheduled time; a boot after 06:00 catches up once.
- **Eligibility & credit budget:** active users only; `features.liveLookbookGeneration`; instance policy `allowNightlyPreRender` OR a personal Gemini BYOK key (`getEffectiveGeminiApiKey(slug).source === "byok"`). Effective credit cap is `dailyAutoRenderCap` limited by the user's quota in multi-user mode; `0` means the admin quota (multi-user) or unlimited (single-user legacy). The preflight compares that cap with `getTodayRenderUsage(user.id).sharedCount`; a single costs `1` credit and a packed 3-up triptych costs `1` credit for 3 looks. `getTodayLiveRendersCount()` counts completed `live_*` lookbook rows only, misses `trip_*`, and is display-only in `/api/state`. A pre-run cap-reached check is a no-op without a claim; the in-run `remainingCredits` decrements by one per enqueued single or packed group, and the job-handler TCC reservation remains the final atomic gate.
- **Selection:** for `office_smart`, `sharp_tailoring`, `zero_iron_rush` (in that order) it calls `generateRankedOutfits(..., { limit: 75, archivedFilter })` with today's forecast and collects the first ranked outfit that has no `lookbookImage` and was not selected for an earlier mode this run. No dispatch happens inside that loop. With one candidate per mode, the day-mode-first `planBakeQueuePacking()` grouping still crosses the three mode leftovers into one daylight trio.
- **DB state schema (`src/lib/core/auth/users-db.ts` → `getUsersDb()`):**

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

  There is no FK and one row per user; this is system metadata, so writes do not bump `getDbRevision()`.
- **Claim, finish & legacy import (`src/lib/core/nightly-scheduler-state.ts`):** `claimNightlySchedulerDate({ userId, localDate, runAt, traceId, force? })` is one conditional UPSERT (`WHERE ? = 1 OR nightly_scheduler_state.last_run_date IS NOT excluded.last_run_date`) and requires `.changes === 1`; it writes `last_outcome='running'`, trace, run time, `last_dispatched=0`, and `last_outcomes_json='[]'` in the same statement. `force` preserves the scheduler's `opts.force` same-date rerun semantics. `finishNightlySchedulerRun({ userId, localDate, outcome, dispatched, outcomes })` is guarded by `WHERE user_id=? AND last_run_date=?`. Before read/claim/status, a missing row triggers best-effort import of `users/<slug>/scheduler_state.json`: validate known fields/outcomes, `INSERT OR IGNORE`, then rename the file `.migrated`. Absent DB rows yield `lastRunDate: null`; the status path is a primary-key read.
- **Packing & single fallback:** after selection and `resolveImgenEngine(user.role)`, a gateway target with 3 candidates, at least 1 credit, and no active `bake_queue.flush` (queued/running/waiting_external/paused) builds transient `BakeQueueItem`s with `buildBakeQueueItem()` and evaluates `evaluateBakeQueuePackEligibility({ packMode: "auto", useProfileRef: true })`. If ineligible, or fewer than 3 candidates, no credit, or Antigravity/non-gateway, the scheduler uses the existing async `direct_render_outfit` path for the candidates within remaining credits. If eligible it stages the 3 selected outfits with `queueOutfitForBake()` (tracking `alreadyQueued`) and calls the shared `enqueueBakeQueueFlush()` helper in `src/lib/actions/bake.ts`; that helper owns `planBakeQueuePacking`, `packSummary`, checkpoint shape, and enqueue. Public `flush_bake_queue` keeps idempotency key `"bake:flush"` and response shape; nightly uses `"bake:flush:nightly:<localDate>"`. The one `bake_queue.flush` job uses pool `imgen_gateway`, priority `50`, `maxAttempts: 1`, `requestedTotal: 3`, and only the 3 nightly `signatureHashes`. Its checkpoint keeps `remainingTriplets`, `remainingHashes`, `rendered`, `failed`, `activeHash`, `useProfileRef`, and `packSummary`; the 3 mode outcomes share its `jobId`, `packed: true`, and `packSummary` (`estimatedCredits: 1`). A pre-existing active flush records `flush_in_progress` and skips. Staging/enqueue failure removes only newly inserted queue rows and never dispatches extra fallback singles. The handler's single `reserveJobRenderCredit` inside `runSingleTriptychTriplet` is the authoritative 1-credit charge; nothing is pre-charged in the scheduler.
- **Audit & events:** the claim writes the tenant-local run date, `now.toISOString()` run time, and trace id before scoring; completion/failure finishes that row. The same `traceId` flows into the helper/job payload and `scheduler.nightly_render` records (`nightly.run.started`, `nightly.mode.selected`, `nightly.pack.planned`, `nightly.pack.queued`, `nightly.pack.fallback`, `nightly.pack.skipped`, `nightly.pack.failed`, `nightly.render.dispatched`, `nightly.render.failed`, `nightly.run.completed`, `nightly.run.failed`). `lastDispatched` counts enqueued render job operations (a packed trio is one `bake_queue.flush`).
- **Status payload:** `GET /api/state` full responses keep the existing `nightlyScheduler: { enabled, liveGenerationEnabled, policyAllowed, time, timezone, due, running, dailyAutoRenderCap, todayLiveRendersCount, lastRunDate, lastRunAt, lastTraceId, lastOutcome, lastDispatched, lastOutcomes }` shape from `getNightlySchedulerStatus()`. `lastRunDate`/trace fields are `null` when no row exists; no secret or credential is exposed. The Settings flag row adds an `HH:MM` time input and shows the last run date/trace.

---

## 4. Core Module LLD Specifications

### 4.1 Outfit Scoring & Planning Engine (`src/lib/styling/engine.ts`)

#### A. Perceptual Colour Math & Canonical Identity
- **OKLab & ΔE**: `oklabFromOklch(L, C, H)` converts `oklch` (`a = C * cos(H_rad)`, `b = C * sin(H_rad)`), and `oklchDeltaE(g1, g2)` computes Euclidean distance `sqrt(ΔL² + Δa² + Δb²)`.
- **Canonical Outfit Hash (`computeOutfitHash`)**: First 14 hex characters of `SHA-1` over `"{baseTop.id}|{midLayer.id|-}|{blazer.id|-}|{outerwear.id|-}|{trousers.id}|{footwear.id}"`.
- **Visual Twin Normalization (`VISUAL_TWIN_GROUPS`)**: Maps interchangeable wardrobe basics (e.g., 4 white dress shirts `ct_white_twill_classic`, `ct_white_twill_point`, `ct_white_royal_oxford`, `chat_marco_capelli_white`; plain white tees `zip_094`, `zip_097`, `zip_098`, `zip_099`; black polos `ct_black_pique_polo`, `zip_109`) onto one canonical ID so:
  1. `findVerifiedLookbook()` returns `"exact"` for ID/hash matches or `"semantic_twin"` when a twin garment substitutes cleanly (e.g., while the exact shirt is in laundry).
  2. `isOutfitArchived()` blocks both exact `signatureHash` matches and normalized `twinSignature` variants.

#### B. Hard Filtering & Menswear Vetoes
Before scoring, `filterEligibleGarments(all, mode)` removes `accessory`, disables unready laundry states (`in_hamper`, `hang_drying`, `dry_clean_queue`, `airing_rest`), enforces `zero_iron_rush` (`needs_iron` and `needs_ironing` excluded), and checks `includeIncomingOrders` / `wishlistPreview` toggles (pinned `lockedIds` re-enter pool in `generateRankedOutfits`).

Inside `scoreOutfitCandidate()`, candidates returning `null` violate one of these hard vetoes:
1. **Unlocked Shorts / Joggers Gate**: `joggers_shorts` forbidden under blazers/outerwear and blocked below `17°C` or outside `casual_weekend` unless pinned.
2. **Office / Smart Trouser & Top Gates**: Outside `casual_weekend`, trousers must be `officeFriendly` (exception: solid black/charcoal/navy/grey/mid-blue jeans in `evening_drinks`), and solo `baseTop` must be `officeFriendly` when unlayered.
3. **Evening Drinks Cleanliness (`lockedIds.size === 0`)**: Rejects `graphic_tee`, `hoodie_sweatshirt`, and sporty outer IDs `zip_068`, `zip_034`, `zip_065`, `zip_066`.
4. **Sharp Tailoring Standard (`lockedIds.size === 0`)**: Requires a `blazer`, excludes jeans, and excludes casual tees (`t_shirt`, `graphic_tee`).
5. **Layering Physics**: Blocks short-sleeve button-ups under blazers/knitwear; blocks mid-layers on top of `pique_polo`/`overshirt`/`knit_polo`; blocks `knit_polo` over shirts; blocks hoodies or chunky (`warmth >= 4`) knitwear under blazers; blocks casual (`formality <= 2`) non-gilet outerwear straight over `dress_shirt` outside weekend; blocks `zip_012` trousers with Chelsea boots.
6. **Hard Colour Clashes**: Blocks wearing `burgundy_plum` with `green`/`olive`; blocks plum blazer with `navy` or saturated `pink` (`C > 0.085`); blocks `zip_070` with `pink` (`C > 0.08`); blocks un-layered near-monochrome tone-on-tone clashes (`ΔE < 0.12` in same dark/mid color family); blocks `zip_037` with non-`zip_023` navy trousers.
7. **Hard Pattern Clashes**: Blocks two adjacent patterned pieces among base+mid, upper+blazer, upper+trousers, blazer+trousers, blazer+outerwear (except `micro_houndstooth` blazer), and `bold_stripe` under patterned outerwear.
8. **Suede Commute Shield**: Rejects `suede` footwear on commute rain risk days (`morning` or `evening` `rainProbPct >= 45` or `rainMm >= 0.5`; `evening_drinks` checks both commute risk and `eveningReturn` rain) when `careBudgets.footwear.blockSuedeInRain !== false`.

`scoreOutfitCandidate(..., allowPinFallback?, preloadedConfig?)` remains exported for single-candidate evaluation and oracle parity checks, passing the caller's `AppConfig` snapshot so `config.json` is never re-statted per candidate. Inside `generateRankedOutfits()`, the Track A (`HD-046` `P01`–`P02`) fast path preserves strict `0-diff` parity:
- **`SolveContext` & `GarmentSolveMeta`**: Resolves config, style pack, effective lane taste weights, weather targets, `nowMs`, and cached `ArchiveTasteSignals` (`buildArchiveTasteSignals()`, `globalThis.__heimdallArchiveSignalsCache`, LRU max `16`, keyed by `${dataDir}|${rev}|${poolSig}` over archive-referenced garments only) once per solve. Active pool garments `0..M-1` are sorted in UTF-16 `id` order with typed metadata arrays (`isPat`, `patScore`, `isAccent`, `hasRichTex`, `isPlum`, `isGreen`, `daysSinceWorn`, `recentPenalty`, `formality`, `chroma`, `oklabL/A/B`, `isDelicateMaxiHem`, `twinOf`).
- **Adaptive `Float64Array` / Sparse Pairwise Affinity**: `buildPairwiseAffinityLookup()` uses `Float64Array` (never `Float32Array`, avoiding `X.05` midpoint drift) in canonical ascending UTF-16 index order: a symmetric `Float64Array(M * M)` table (`denseMatrix` + `sumSortedDense`) when `M <= 256` (`DENSE_AFFINITY_THRESHOLD`), skipping `shoe` pair re-sums whenever every `(shoe, upper/trouser)` entry is `0`; switches automatically to a 1-byte `hasAff` degree gate + power-of-two packed open-addressing table (`Int32Array` `((lo << 16) | hi) + 1` keys + `Float64Array` values) when `M > 256`, hoisting upper-body partial affinity sums out of the `shoe` loop.
- **Up-Front `lockedIds` Narrowing & Monomorphic Step 2 Scanners**: Narrows candidate domains by slot capability before looping (tracking ambiguous multi-domain locks and preserving Pass-2 `allowPinFallback` retry) and splits `generateRankedOutfits()` into focused module helpers (`evaluateStep1Lookbooks`, `buildStep2ValidUpperPairs`, `scanStep2SeparatesNum` for `M < 255`, `scanStep2SeparatesBig` for `M >= 255`, `scanStep3OnePieces`, `drainMixedRadixBuckets`). `scanStep2SeparatesNum` reads strictly uniform primitive metadata structs (`Step2TrMeta`, `Step2ShoeMeta`, `ValidUpperPair`, `Int32Array` affinity index slices — zero raw `Garment` reads and zero `BigInt` values), avoiding TurboFan `wrong map` deopts on synthetic bridge garments, and hoists shoe-independent vetoes, inline OKLab tonal checks, `peelScore`, `deltaL`, menswear `mechScore`, solid-shoe `effPattern`, and non-skirt/non-dress `weatherScore` out of the innermost `shoe` loop.
- **48-bit Base-256 `Number` / 96-bit `BigInt` `slotKey` & Integer Lookbook Index**: Encodes 6-slot outfits `(top, mid, blz, out, tr, shoe)` using base-256 multiplication (`255` = empty sentinel, exact `< 2^53` integer) when `M < 255` (`SLOT_KEY_NUMBER_LIMIT`) and 16-bit-per-slot `96`-bit `BigInt` (`0xFFFFn` sentinel) when `M >= 255` — never JS 32-bit `<<`. Indexes `LookbookEntry[]` into `bySlotKey`, `byExactIntKey`, and `byTwinIntKey` (mapping hamper-sidelined twins through `canonTwinStrToInt`), adds L1-resident `lbTwinPairLenMask` (`M <= 512`) and `step1TopTrShape`/`step1DressShape` bitmask gates so `seenStep1SlotKeys` and `lookupVerifiedLookbookInt` are skipped on >99% of inner-loop candidates with zero false negatives, and pre-indexes `archivedFilter.twinKeys` into integer keys.
- **400-Bucket Mixed-Radix Lazy Drain**: Pushes only unboxed `Float64Array` `slotKey` entries (or `bigint[]` when `M >= 255`) into `buckets[hasLbPrioritized * 200 + totalScore * 2 + isExactLb]` (`0..399`). Drains `399 → 0`, running SHA-1, tie-break sort (`compareSignatureHashAsc`), duplicate suppression, and `excludeHashes`/`archivedFilter` checks only on visited top buckets, and materializes prose (`whyItWorks`, `cautions`, `semanticKey`) strictly for the `<= limit` winning outfits while accumulating exact `totalScoredRank` offsets for `options.inspectHash` diagnostics.

#### C. 6-Factor Scoring Rubric (`totalScore` capped at `99`)

| Component | Range | Core Formula & Signals |
| :--- | :---: | :--- |
| **A. Color Harmony** | `8..30` | Base `21`. Rewards perceptual lightness separation between visible top and focal layer (`ΔL >= 0.35`: `+5`, `>= 0.18`: `+3`), hero blazer/houndstooth/leather-shoe harmonies (`+2` to `+4`), brown shoes + black trousers penalty (`-5`), evening dark anchor (`+3.5`) or unlayered light-blue tee/shirt evening penalty (`-3.5`), plus per-lane taste weights: `clamp(effectiveBoldness * (colorBoldness - 0.42) * 6.5, -3.5, +3.5)` and `clamp(effectiveContrast * (ΔL - 0.28) * 6.0, -2.5, +2.5)`. |
| **B. Pattern Balance** | `4..15` | Base `12`. Single focal pattern (`15`) or textured monochrome solids (`14`), modulated by `clamp(effectivePattern * (patternIntensity - 0.35) * 4.5, -2.5, +2.5)`. |
| **C. Thermal & Rain Fit** | `6..20` | Target temp `sliceTemp - thermalOffsetC` matched against weighted warmth sum `base*1.0 + tr*0.7 + mid*1.15 + blz*1.1 + outer*1.35` vs. temperature tiers (`<=4C: 10.5`, `<=8C: 8.2`, `<=12C: 6.6`, `<=16C: 5.2`, `>16C: 3.8`): `round(20 - |diff| * 2.4)`. Rain-safe shell adds `+2`; unprotected wool/linen in rain subtracts `-3`. |
| **D. 21°C Office Peelability** | `0..15` | Base `13`. Penalizes bare t-shirt (`-6` outside weekend) or chunky `warmth >= 4` mid-layer at `>=21°C` indoor (`-2`); rewards `non_iron`/`low_crease` (`+2`). Outputs separate indoor metric `peeledScore = min(99, round((color + pattern + peel*1.8 + mech) * 1.18))`. |
| **E. Silhouette & Collar** | `1..10` | Base `7`. Chelsea boots reward `boot_friendly_straight_wide` (`+3`), `regular_tailored` (`+1.5`), and penalize `slim_tapered` (`-3.5`). Shirts under mid-layers reward `point`/`button_down` collars (`+1.5`). Evening Chelsea boots gain `+1.2`. |
| **F. Mode, Rotation & Taste** | `1..10` | Base `6.8`. Aligns `avgFormality` against mode baseline (`sharp: 4.1`, `office: 3.4`, `rush: 3.3`, `evening: 3.6`, `weekend: 2.2`) shifted by calibrated `effectiveFormalityBias * 0.40` (`clamp [1.5, 4.6]`), subtracting `|avgFormality - target| * 1.8`. Applies global `effectiveCohesion` against high-low clashes (`minF <= 2 && maxF >= 4`, up to `-3.5`), subtracts max archive role-pair penalty (`up to -3.5`), recency penalty (`<2d: -1.2`, `<4d: -0.4`), `pairwise_affinity` sum (`[-2.5, +3.0]`), and `+2.2` verified lookbook bonus. |

**Today board display order (HD-045):** `generateRankedOutfits(limit: 75)` keeps its existing scoring, diversity and tie-break order. Only the Today projection in `src/app/api/state/route.ts` then calls `orderRenderedFirst()` (`src/shared/outfit-order.ts`), a stable partition that places outfits with `Boolean(lookbookImage)` before unrendered outfits and preserves the existing relative order in each bucket. It runs before the `TodaySolve` is cached, so Top 5 and the deck share the canonical order for both `liveLookbookGeneration` modes. This is a sort, not a filter or a render dispatch; membership and counts are unchanged for the same selected solve. Week, trip, scheduler, analytics and other `generateRankedOutfits()` callers remain in generator order.

#### D. Planners & Closet Analytics
- **`solveFiveDayWeek()`**: Simulates 5 consecutive days (`office_smart`, `sharp_tailoring`, `zero_iron_rush`, `office_smart`, `casual_weekend`) with cloned laundry state advancing `restHours` timers across synthetic `24h` steps and preventing duplicate outfit hashes or lookbook photos.
- **`packTripCapsule()`**: Selects an anchor shoe (plus secondary rain-safe shoe) and overcoat (`avgTemp <= 12°C`), forbids reusing base tops across trip days, and scores candidates by `totalScore + 8*hasLookbook + 4.5*reusedItemCount + 3*nonIron`, maximizing `reuseEfficiency`.
- **`simulatePurchaseUnlock()`**: Evaluates a hypothetical item (`sim_candidate`) under normalized dry mild weather across all 5 day modes, counting unique `>=85` and `>=90` outfits, identifying lookalike owned pieces, computing `projectedAnnualWears` and `projectedCostPerWear`, and assigning `"strong_buy" | "selective_buy" | "skip_overlap"`.
- **`analyzeClosetUtilizationAndOrphans()`**: Sweeps the active closet (`6` weather/mode probes + targeted per-item rescue probes if unreached), simulates `3` bridge trousers (`wish_mid_grey_flannel`, `wish_stone_chino`, `wish_brown_cavalry_twill`), and categorizes low-versatility items by severity (`gap_bottleneck`, `fit_friction`, `seasonal_casual`).

---

### 4.2 Per-Lane Taste Calibrator (`src/shared/taste-lanes.ts`, `src/lib/styling/taste-calibrator.ts`)

1. **5 Formality Buckets (`classifyFormalityBucket`)**:
   - `high_low_mix`: `minFormality <= 2 && maxFormality >= 4 && avgFormality < 3.65`
   - `sharp_tailoring`: `avgFormality >= 3.8 && minFormality >= 3`
   - `smart_casual_tailoring`: contains `blazer_suit` or `overcoat`, or `avgFormality >= 3.25`
   - `elevated_smart_casual`: `avgFormality >= 2.55`
   - `relaxed_street`: everything else (`< 2.55`)
2. **4 Style Lanes + 1 Global Boundary Audit Lane (`resolveStyleLane`)**:
   - `office_smart` and `zero_iron_rush` both map via `resolveStyleLane()` to `"office_smart"` (`smart_casual_tailoring` + `elevated_smart_casual` pool).
   - `sharp_tailoring`, `evening_drinks` (strict evening anchor + dark richness filter, relaxing to smart/sharp pool only if `< 6` candidates exist), and `casual_weekend` (`relaxed_street` + low-formality `<= 2.9` casual non-blazer looks) map 1:1.
   - `high_low_audit` pairs `high_low_mix` looks against cohesive looks sorted by spread contrast.
3. **Duel Scheduler (`buildCalibrationDuels`)**:
   - Generates up to `10` pairs (`clamp(rounds ?? 10, 1, 15)`).
   - Within the 4 style lanes, tests `boldness` (3), `contrast` (2), `pattern` (2), `within_lane_formality` (2), and `silhouette` (1) while awarding `sameFormalityBonus` (`+0.5` when `|avgFormality_L - avgFormality_R| <= 0.65`, `-0.9 * diff` otherwise).
   - Penalizes lookbooks reused within the session (`-3.5` each) and recently shown DB pairs (`-6.0`), alternating sides (`r % 2 === 1`) to avoid positional bias.
4. **Weight Solver (`solveTasteWeightsFromSession`)**:
   - Computes normalized 5D vectors `v(f)` (`formality`, `cohesion`, `boldness`, `contrast`, `pattern` clamped to `[-1, 1]`).
   - Seeds initial weights from lane-specific (or global cohesion) archive priors (`computeArchiveTasteSignals`), blending any prior calibration at `0.6 * archivePrior + 0.3 * prevWeight`.
   - Applies decaying Bradley-Terry gradient step `lr = max(0.20, 0.36 - idx * 0.015)` across choices: `left`/`right` (`lr * (win - lose)`), `both` (`0.35 * lr * mean`), `archive_left`/`archive_right` (penalizing rejected vectors and auto-archiving the outfit).
   - In `high_low_audit`, mutates **only** global `formalityCohesion` (`cohesionCalibrated = true`), never touching per-lane weights or penalizing non-selected losers in `pairwise_affinity`.

---

### 4.3 Lookbook Generation, Bake Queue & Antigravity Bridge

```mermaid
stateDiagram-v2
  [*] --> running: "dispatchBakeToAntigravity() -> CreateConversation"

  running --> completed: "All signatureHashes found on disk (> 4096 B) & ingested"
  running --> SUBAGENT_RUNNING: "ListConversations(parentConversationId) reports active child"
  running --> CHILDREN_CHECK_RETRY: "Child check failed while parent idle (age < 10m)"
  running --> IDLE_GRACE_WAIT: "Parent idle/cancelling & age < 45s or idle < 30s"

  SUBAGENT_RUNNING --> running: "Child finished or heartbeat"
  IDLE_GRACE_WAIT --> completed: "Files detected before settle"
  IDLE_GRACE_WAIT --> partial: "Settled idle (age >= 45s & idle >= 30s), some hashes saved"
  IDLE_GRACE_WAIT --> failed: "Settled idle or HTTP 404 with 0 hashes saved"

  partial --> completed: "Late file detected within 30m lookback"
  failed --> completed: "Late file detected within 30m lookback or HTTP ingest"
```

- **Gateway Protocol Support (`src/lib/lookbook/generator.ts`)**:
  - `gemini_direct`: Uses `@google/genai` `ai.models.generateContent` with `responseModalities: ["IMAGE", "TEXT"]`.
  - `cli_proxy_api`: Sends either native `POST {baseUrl}/v1beta/models/{model}:generateContent` (`gemini_v1beta`) or `POST {baseUrl}/v1/chat/completions` (`openai_chat`), attaching both `Authorization: Bearer` and `x-goog-api-key` if configured.
  - `extractBase64ImageFromPayload()` extracts base64 image blobs uniformly from Gemini `inlineData`/`inline_data`, OpenAI `message.images`, markdown `data:image/*` URLs, or `/v1/images/generations` `b64_json`.
- **Antigravity Bridge Protocol (`src/lib/antigravity/bridge.ts`)**:
  - Dispatches up to `10` queued items per conversation via `CreateConversation` (tagged `["heimdall", "lookbook-bake"]`, `model: "flash"`).
  - Polling guards: `MIN_STARTUP_GRACE_MS = 45_000`, `IDLE_SETTLE_WINDOW_MS = 30_000`, `LATE_FILE_LOOKBACK_MS = 1_800_000` (30 min), `MAX_UNVERIFIED_IDLE_MS = 600_000` (10 min), `MIN_VALID_IMAGE_BYTES = 4096`.
  - Worker saves `.tmp.bake_<hash>.webp` (`cwebp` or Pillow fallback) then atomically renames (`mv`) to `bake_<hash>.webp` so `findSavedBakeFile()` never ingests half-written images.
- **Bake-queue triptych packing (`src/lib/lookbook/triptych-planning.ts`)**: `planBakeQueuePacking()` first splits by lighting theme (`evening_drinks` isolated, never mixed with daylight), then packs exact `dayMode` buckets in order `office_smart → sharp_tailoring → zero_iron_rush → casual_weekend` while a bucket has ≥3 items, using the existing unique-garment-union minimisation. Only the leftovers are re-sorted to queue order and allowed to form cross-mode daylight fallback trios; any final 0–2 items become singles. The same-mode-first policy keeps the per-panel occasion/lighting brief coherent for the image model; it does not change the ordering of singles. The public `flush_bake_queue` action and nightly scheduler share `enqueueBakeQueueFlush()` in `src/lib/actions/bake.ts` for eligibility evaluation, planning, `packSummary`, checkpoint construction, and `bake_queue.flush` enqueue/resume: public callers keep `"bake:flush"` and the existing 202 response, while the nightly path stages only its 3 mode candidates, targets only their hashes, and uses `"bake:flush:nightly:<localDate>"` so it never collides with a user flush.

---

### 4.4 Structured Logging & OpenSearch Sink (`src/lib/observability/logger.ts`, `src/lib/observability/opensearch-sink.ts`)

- **Traceability IDs**: `createTraceId()` generates `tr_<epochBase36>_<4hex>`; `computeEventId()` hashes `ts|traceId|category|event|nonce8` into `evt_<sha1-16>`.
- **Sanitization (`sanitizeForLog`)**: Redacts keys matching `SECRET_KEY_RE`, redacts inline `sk-*`, `AIza*`, `Bearer *` tokens, replaces `data:image/*;base64,...` or large base64 strings with `<base64:NKB>`, truncates strings at `1200` chars, arrays at `40` items, and objects at recursion depth `5`.
- **OpenSearch Sink (`SinkRuntimeState`)**:
  - Stored on `globalThis.__heimdallOpenSearchSinkState` so state persists across HMR / route workers.
  - Buffers up to `500` events (`shift()` evicts oldest on overflow), flushes at `batchSize` (`25`, max `200` per `_bulk` HTTP call) or `flushIntervalMs` (`3000 ms`, `.unref()` timer), timeout `8000 ms`.
  - Failures re-queue the batch and trip circuit breaker backoff: `[5000, 15000, 30000, 60000]` ms.
  - `ensureOpenSearchTemplate()` installs `{indexPrefix}-template` covering `{indexPrefix}-*` with `number_of_shards: 1`, `number_of_replicas: 0`, keyword fields (`eventId`, `traceId`, `level`, `service`, `category`, `event`, `signatureHash`), `durationMs: double`, `dynamic: true` `meta`.
  - `queryOpenSearchLogs()` returns hits plus server-side aggregations: `errors_24h`, `renders_today`, `bridge_jobs_24h`, and `render_p95` (`95.0` percentile on `durationMs`).

---

### 4.5 Weather & Client OKLCH Extraction (`src/lib/styling/weather.ts`, `src/shared/color-oklch.ts`, `src/components/closet/extract-garment-profile.ts`)

- **Weather (`getFiveDayCommuteForecast`)**: Fetches hourly forecast (`temperature_2m`, `apparent_temperature`, `precipitation_probability`, `precipitation`, `wind_speed_10m`) from Open-Meteo for `cfg.location`, aggregates `morningCommute` (`morningStartHour..morningEndHour`, default `8..10`) and `eveningReturn` (`eveningStartHour..eveningEndHour`, default `17..20`), sets `commuteRainRisk = rainProbPct >= 45 || rainMm >= 0.5`, caches `15 min` keyed by `(lat, lon, officeTempC)`.
- **Browser Garment Colour Extractor (`extractGarmentProfileFromFile`)**: Downscales uploaded image to a `<=360px` WebP data URL preview and a `96x120` sampling grid, estimates studio backdrop OKLab from outer `7%` perimeter border pixels, masks central `20%..80% X, 16%..84% Y` foreground pixels (`ΔE > 0.075` from background), runs `8`-iteration 3-cluster OKLab k-means, and classifies `primary` cluster via `classifyMenswearColorFamily(L, C, H)` into one of `16` menswear colour families.

---

### 4.6 Frontend Architecture & URL History Router (`src/shared/url-router.ts`, `src/hooks/useAtelierRouter.ts`, `src/components/**`)

#### URL Query Parameter Specification (`AtelierRouteState`)

All defaults are elided from the URL (`?` is omitted on default Today view) and synchronized with `window.history.pushState` / `replaceState` / `popstate`:

| Query Key | Type / Values | Active On | Description |
| :--- | :--- | :--- | :--- |
| `tab` | `today` \| `week` \| `laundry` \| `closet` \| `queues` \| `config` | All non-`today` tabs | Primary workspace section. |
| `mode` | `DayMode` (`office_smart`, `zero_iron_rush`, `sharp_tailoring`, `casual_weekend`, `evening_drinks`) | `tab=today` | Dress mode filter & scoring target formality. |
| `view` | `top5` \| `deck` | `tab=today` | Curated Top-5 list vs. 75-look Spotlight Deck Cycler. |
| `archived` | `1` | `tab=today` | Opens inline Archived Combinations drawer. |
| `pin` | Comma-separated `garmentId`s | `tab=today` | Required locked garments (`lockedIds`). |
| `vibe` | `all` or look vibe filter | `view=deck` | Sub-filter inside Spotlight Deck Cycler. |
| `photos` | `1` | `view=deck` | Shows verified 1:1 full-body photos only. |
| `outfit` | 6–64 char `signatureHash` (`[a-zA-Z0-9_-]`) | `tab=today` (`view=deck`) | Canonical outfit combo deep link (infers `view=deck` when `view` is omitted; overrides and elides `look` when set). |
| `look` | `number >= 1` | `view=deck` | Legacy 1-based deck card index fallback (upgraded to `outfit` on load). |
| `compare` | `1` | `view=deck` | Opens side-by-side comparison tray. |
| `panel` | `orphans` \| `cpw` \| `workhorses` | `tab=closet` | Active Closet Analytics sub-panel. |
| `cat` | `all` or `GarmentCategory` | `tab=closet` | Category filter in garment grid. |
| `status` | `all` \| `owned` \| `incoming` \| `wishlist` | `tab=closet` | Inventory status filter. |
| `q` | Search string | `tab=closet` | Text filter on name/brand/colour/notes. |
| `queue` | `all` \| `archived` \| `bake` \| `calibration` | `tab=queues` | Sub-tab inside Queues Hub. |
| `rendered` | 4–80 char job id (`[a-zA-Z0-9_-]`) | All tabs | Opens the cross-portal **Just Rendered** overlay for a completed render job. It is independent of the active tab and preserves the underlying portal state; closing or browser Back clears it. |

#### UI Component Hierarchy

| Component File | Role & Key Responsibilities |
| :--- | :--- |
| `src/app/layout.tsx` | Root HTML document, PWA `manifest.json`, viewport config, `<link>` Google Fonts (`Instrument Serif`, `Barlow Condensed`, `IBM Plex Mono`, `Space Grotesk`), pre-paint theme bootstrap script (`heimdall_theme`). |
| `src/app/page.tsx` | Master SPA state container, optimistic mutation wrapper (`postAction` + client error telemetry to `/api/logs`), weather drawer, header scope popover, HD-041 staged `/api/state` view coordinator (`useWorkspaceData`), SSR `WorkspaceBootFrame`/`TodayBootSkeleton`, on-demand dynamic non-Today panels/overlays, 5-tab mobile PWA bottom nav. |
| `src/components/ui/JustRenderedView.tsx` | Cross-portal full-screen **Just Rendered** overlay driven by `?rendered=<jobId>`. Fetches `/api/jobs/[id]/rendered`, renders ordered responsive lookbook cards (degraded badges, missing-item tile, `ImageLightbox` inspection), groups triptych results from server provenance when grouping adds information, and closes back to the originating portal with Escape or the close button. |
| `src/components/ui/FoldRegion.tsx` | Single fold presentation primitive: one native chrome-strip `<button>` with `aria-expanded`/`aria-controls`, a mounted body hidden natively with `hidden` + `inert`, and a labelled `FOLD` / `OPEN` state. |
| `src/shared/foldability.ts` | View-scoped allowlist (`triptych.baker`: onboarding / Queues → Bake open, Queues → All folded, render absent), pure policy resolver and route-fact view-key helper. |
| `src/shared/render-groups.ts` | Pure read-model for Just Rendered grouping: `buildRenderBatchBlocks`, group label/count formatting, single-triplet omission and safe unknown-id fallback. |
| `src/components/today/OutfitCard.tsx` | Renders lookbook photo or studio/card cutout collage, 6-factor score breakdown badges, `whyItWorks`/`cautions`, slot swaps (`baseTop`, `midLayer`, `blazer`, `outerwear`, `trousers`, `footwear`), pin/wear/boost/skip/archive/queue/render actions. |
| `src/components/today/LookDeckCycler.tsx` | 75-look interactive deck viewer with keyboard/swipe navigation, `photosOnly` toggle, vibe filter, shortlist & side-by-side compare mode, live trace feedback. |
| `src/components/planner/WeekAndTripView.tsx` | 5-day forecast outfit rotation board + Carry-On Trip Capsule Packer form (`pack_trip`) with reuse efficiency metrics. |
| `src/components/laundry/LaundryHub.tsx` | Groups garments by `LaundryState`, displays active rest/dry countdowns, and triggers batch actions (`wash_day_reset`, `start_wash`, `mark_dry_ready`, `mark_ironed`). |
| `src/components/closet/ClosetAndSimulator.tsx` | Closet tab container/orchestrator; delegates to the four split tabs below and owns shared upload/retag/lightbox state. |
| `src/components/closet/ClosetCatalogTab.tsx` | Searchable garment grid, quick price & laundry edits, and garment actions. |
| `src/components/closet/ClosetUploaderTab.tsx` | Photo upload form (`extractGarmentProfileFromFile` + `POST /api/upload`), batch uploads, and onboarding enrichment review. |
| `src/components/closet/ClosetAnalyticsTab.tsx` | `ClosetAnalyticsReport` (Orphans, CPW, Bridge Trouser gaps) analytics views. |
| `src/components/closet/ClosetSimulatorTab.tsx` | Purchase Impact Simulator/tab and simulator preset controls. |
| `src/components/queues/QueuesHubView.tsx` | Unified Queues Hub (`All`, `Archived`, `Bake`, `Calibration`), Antigravity Bridge live job progress cards, prompt copy, and batch **Flush to Antigravity**. |
| `src/components/queues/ArchivedQueuePanel.tsx` | Lists suppressed exact/twin combinations with editable archive reason notes (`update_archived_reason`) and 1-click/bulk restore. |
| `src/components/queues/CalibrationQueuePanel.tsx` | Per-lane calibration overview (`eligibleLookbooks`, `loggedSwipes`, `trackedAffinityDeltas`), expandable recent decision thumbnails, and single-lane or full calibration reset. |
| `src/components/taste/TasteCalibratorModal.tsx` | Full-screen 30-Second A/B duel overlay with 5-lane pill selector, keyboard/button swipes, mid-session archiving, archetype result summary, and **"Calibrate Next Lane"** flow. |
| `src/components/settings/ControlPlaneView.tsx` | Live tenant `./data/users/<slug>/config.json` editor: feature flags, per-lane taste weight sliders, formality bucket audit, Direct-to-Imgen gateway config/probe (`probe_image_gateway`), OpenSearch config + embedded `LogViewerPanel`. |
| `src/components/admin/LogViewerPanel.tsx` | Real-time log explorer switching `auto`/`opensearch`/`local`, Trace ID filter pills, OpenSearch probe/template/backfill controls, and raw JSONL file download. |

#### View-Scoped Foldability Contract (HD-042)

- `src/shared/foldability.ts` separates **presence** from **disclosure** and is an allowlist: an undeclared view/unit pair is absent. Current defaults for `triptych.baker` are `closet.onboarding` = present/open, `queues.bake` = present/open, `queues.all` = present/folded, `render` = absent. Fold state is local React state (initialised from the policy), not URL/config/DB; `FoldRegion` resets when the placement view key changes.
- `FoldRegion` makes its existing `.chrome-cap-strip` the single toggle button (no nested buttons), sets `aria-expanded` and `aria-controls`, and toggles local state only. Its body remains in the DOM and uses native `hidden` plus `inert` while folded, preserving hooks/polling/drafts; no automatic toggle occurs on job/data changes. No animation or new material layer is introduced.
- Just Rendered grouping consumes `batch.groups` + `item.groupId` through `buildRenderBatchBlocks()`. A single-triplet `triptych.run` remains flat because the view header already says `3-UP TRIPTYCH`; multiple groups and mixed flush groups render foldable blocks (default open). Unknown group ids stay single cards, non-contiguous entries never create a duplicate group header, and original item ordinals are preserved.

---

## 5. Complete REST API Contract Reference

### 5.1 `GET /api/state`
Retrieves scored outfit recommendations and workspace state. Sets `X-Heimdall-Trace-Id`. Requires a session and runs inside `runWithTenant(auth.user, ...)`.

- **Staged read views (HD-041)**: `view=boot|today|board|week|full`; an omitted `view` keeps the legacy full response. An unknown or empty `view` returns `400 { ok: false, error, traceId }` with the trace header. `includeWeek` applies only to the full view.
  - `boot`: `{ snapshotKey, currentUser, instancePolicy, config, hasGeminiKey, hasCliProxyKey, liveGatewayReady, adminDirectImgenMode?, todayLiveRendersCount, nightlyScheduler }` — no weather/solve/catalogue/queue payloads and no Today/week solve.
  - `today`: `{ snapshotKey, todayWeather, todayOutfits (first 5), todayOutfitsTotal, lookbooksCount, closetSummary, focusedOutfit? }` — projects one cached `TodaySolve` (limit 75, stable-partitioned rendered-first) and serializes only the head; no week, garments, lookbooks, queues or reports.
  - `board`: the same shape as `today` with all 75 outfits from the same cached `TodaySolve`/snapshot key; a cache miss recomputes the identical 75 solve. Passing `?compact=1` returns `CompactBoardViewPayload` (`{ snapshotKey, todayWeather, garmentsById, todayOutfitsCompact, todayOutfitsTotal, lookbooksCount, closetSummary, focusedOutfit? }`) with outfit slots storing garment IDs (preserving `undefined` vs `null` on optional layers) and hydrated client-side via `hydrateTodayViewPayload()`; default `view=board` keeps full `todayOutfits: ScoredOutfit[]`.
  - `week`: `{ snapshotKey, weekPlan, forecasts }` — runs/reads only the deferred five-day solve; never computes the Today solve.
  - `full` / omitted: the existing full payload plus `snapshotKey`, `weekSnapshotKey`, `todayOutfitsTotal`, `closetSummary`; `includeWeek=0` skips the five-day solve. `formalityAudit` and `calibrationOverview` come from the shared single-pass, LRU-cached `buildCalibrationViews()` (`globalThis.__heimdallCalibrationViewCache`).
  - `slim=1` (only honoured without `view`) keeps the legacy 75-outfit slim payload plus `snapshotKey`, `todayOutfitsTotal` and `closetSummary` while older callers migrate.
- **Query Parameters** (same for all views):
  - `mode`: `DayMode` (default `"office_smart"`)
  - `locked`: Comma-separated pinned `garmentId`s
  - `tempOverride`: Optional numeric `°C` simulation override
  - `rainOverride`: `"true" | "false"` rain commute simulation toggle
  - `includeWeek`: `"0"` skips `solveFiveDayWeek()` on the full view (`weekPlanCache` on `globalThis` + in-flight coalescing is used when `"1"` / omitted)
  - `compact`: `"1"` (honoured on `view=board`) enables `compactBoardPayload()` deduplicated `garmentsById` + `todayOutfitsCompact` encoding.
  - `outfit`: Optional `signatureHash` (`^[a-zA-Z0-9_-]{6,64}$`; HTTP `400` if malformed). `today`/`board` resolve membership against the full 75-look solve before slicing, so an in-board hash outside the head stays `in_board`; off-board links use the existing full-data resolution with status `in_board` | `outside_top_limit` | `diversity_skipped` | `archived` | `in_laundry` | `inactive_scope` | `mode_or_weather_veto` | `pin_mismatch` | `not_found`.
- **Snapshot identity**: `snapshotKey` is an opaque `sha256(seed).slice(0, 24)` (24 hex chars) seeded from the same inputs as the solve cache: tenant id, `dbRevision`, config/taste key, archived count, mode, sorted locks, effective temperature and rain. It excludes `view`, projection, `compact` or `limit`; `today`, `board`, and `board&compact=1` therefore share one key. `week` hashes its own cache key (tenant, revision, config/taste, forecast signature); `weekSnapshotKey` carries it on full responses.
- **One solve, several projections (`HD-041` / `HD-046` `P03`–`P04`)**: for non-`boot` views, `GET /api/state` calls throttled `advanceLaundryTimers()` (`30 s`, `0` SQL inside window) before reading `dbRevision`, then reads only `getArchivedCombinationFilter()` (cached on `ctx.archivedFilterCache`) to form the solve keys. `garments`, `lookbooks`, and `pairwise_affinity` load lazily only inside solve-cache misses, off-board `focusHash` resolution, or `view=full`. `__heimdallTodaySolveCache` (`96` entries, in-flight coalescing via `__heimdallTodaySolveInflight`) stores `TodaySolve = { outfits: ScoredOutfit[], lookbooksCount: number, closetSummary: ClosetSummary }` (`src/lib/styling/solve-cache.ts`, `src/lib/styling/state-views.ts`); `today` returns `.slice(0, 5)`, `board` returns the full array (or `compactBoardPayload()` when `compact=1`), and `slim`/`today`/`board` reuse the cached scalars directly.
- **`closetSummary`**: `{ garmentsCount, missingCoreSlots[], hasFallbackTaggedInCloset }` computed server-side inside `TodaySolve` so Today's empty state does not need the garment catalogue.
- **Phase timing**: `state.served` metadata includes `view`, optional `compact: true`, `cache: { today, week }` outcomes (`hit | miss | coalesced`) and `timingsMs: { authConfig, weather, garments, today, week, extras, serialize }`; existing `durationMs` and trace ids stay. No payload values or secrets are logged.
- **Client coordinator (`HD-041` / `HD-046` `P04`)**: `src/shared/workspace-read-model.ts` is the pure contract (`StateView`, `TODAY_HEAD_LIMIT = 5`, `CompactBoardViewPayload` / `compactBoardPayload()` / `hydrateTodayViewPayload()`, `StaleSlices`, `planWorkspaceRequests()`, `planPostMutationRefresh()`, generation-checked `reduceWorkspaceSlices()` with `replaceStaleBoard`, selectors and empty-Today auto-relax predicates). `src/hooks/useWorkspaceData.ts` owns request generations, `AbortController`s, `staleSlices` tracking, compact board hydration, response patching, and snapshot discard; `page.tsx` renders the real SSR chrome (`WorkspaceBootFrame`) with `TodayBootSkeleton` while boot/head is pending, requests `boot`+`today` only for a Top-5 boot, requests `board&compact=1` for Deck/deep links, `week` for the Week tab or the empty-Today fallback, and the full snapshot for other tabs; non-Today panel wrappers and overlays are `next/dynamic` chunks loaded on trigger. On `POST /api/actions`, `planPostMutationRefresh()` classifies 5 actions (`queue_bake_lookbook`, `remove_bake_queue_item`, `clear_bake_queue`, `update_archived_reason`, `dismiss_taste_calibrator_prompt`) as `patch_only` (`0` `/api/state` fetches), while invalidating actions and job-progress ticks mark off-screen loaded slices in `staleSlices` and refetch only the active slice (`today`, `board`, `week`, or `full` with `includeWeek=0`); tab switches lazily refetch any stale slice. Desktop `ClosetAndSimulator.tsx` now uses `analyticsMode: "lazy"` (`shouldFetchAnalytics: closetSection === "analytics"`, matching `MobileClosetView.tsx`). A full response hydrates all slices; a head never shortens an existing board unless `replaceStaleBoard: true` is set.
- **Full Response**: `{ snapshotKey, weekSnapshotKey?, config, hasGeminiKey, hasCliProxyKey, hasOpenSearchSecret, openSearchSinkStats, antigravityBridge, antigravityJobs, activeBakingHashes, todayLiveRendersCount, bakeQueue, archivedCombinations, formalityAudit, calibrationOverview, todayWeather, forecasts, nightlyScheduler, garments, lookbooksCount, todayOutfits, todayOutfitsTotal, closetSummary, focusedOutfit?, weekPlan, wearLogs, topPairs }`. `nightlyScheduler` is the `NightlySchedulerStatus` contract in §3.5.

### 5.2 `POST /api/actions`
Executes all **27** mutating and computational wardrobe/calibration/imaging operations, keyed by `body.action` and returning `{ ..., traceId }` with `X-Heimdall-Trace-Id`.

| Action (`body.action`) | Key Request Fields | Behavior & Response Summary |
| :--- | :--- | :--- |
| `wear_outfit` | `garmentIds[]`, `dayMode`, `signatureHash`, `briefWearOnly?` | Logs `wear_logs`, increments `total_wears`/`wears_since_wash`, transitions laundry states, boosts affinity `+0.25` (if `tasteLearning`). |
| `skip_outfit` | `garmentIds[]` | Applies `-0.25` pairwise affinity adjustment across pieces. |
| `boost_outfit` | `garmentIds[]` | Applies `+0.35` pairwise affinity adjustment across pieces. |
| `thermal_feedback` | `feedback` (`"too_cold" \| "just_right" \| "too_warm"`) | Shifts `config.location.thermalOffsetC` by `+0.8` / `0` / `-0.8` (clamped `[-4, 4]`); returns `{ ok, thermalOffsetC }`. |
| `laundry_batch` | `garmentIds[]`, `laundryAction` | Executes `start_wash`, `mark_dry_ready`, `mark_ironed`, `toss_in_hamper`, `send_dry_clean`, or `wash_day_reset`. |
| `update_garment` | `id`, `patch` | Updates mutable fields (`name`, `status`, `laundryState`, `officeFriendly`, `formality`, `careLevel`, `costEur`). |
| `mark_ct_delivered` | *(none)* | Transitions all `status = 'incoming'` garments to `'owned'`; returns `{ ok, count }`. |
| `update_config` | `configPatch` (`Partial<AppConfig>`) | Zod-merges the patch into the tenant's `./data/users/<slug>/config.json` (preserving `tasteProfile.lanes`); returns `{ ok, config }`. |
| `save_api_key` | `keyType` (`"gemini" \| "cli_proxy"`), `apiKey`, `scope?` (`"user"` default; `"system"` allowed for admins) | Saves or clears the key in the tenant's or (admin-only) system `secrets.local.json`; returns the effective `scope`. |
| `probe_image_gateway` | `override?` (`{ provider, baseUrl, protocol }`) | Queries `/v1beta/models` or `/v1/models`; returns `{ ok, provider, endpoint, latencyMs, models, imageModels, warning?, error? }`. |
| `queue_bake_lookbook` | `slotIds`, `dayMode?` | Deduplicates by `signatureHash`, inserts into `wardrobe.db:bake_queue`; returns `{ ok, item, alreadyQueued, bakeQueue }`. |
| `remove_bake_queue_item` | `signatureHash?`, `clearAll?` | Removes single item or clears `wardrobe.db:bake_queue`; returns `{ ok, bakeQueue }`. |
| `archive_combination` | `slotIds` OR (`signatureHash`, `garmentIds[]`, `title?`), `dayMode?`, `lookbookImage?`, `reason?` | Inserts into `archived_combinations` (max 140-char reason), pops from `wardrobe.db:bake_queue`; returns `{ ok, archived, archivedCombinations, bakeQueue }`. |
| `restore_archived_combination` | `signatureHash?`, `clearAll?` | Restores one or all archived combinations; returns `{ ok, archivedCombinations }`. |
| `update_archived_reason` | `signatureHash`, `reason` | Edits archive note (`max 140` chars); returns `{ ok, archivedCombinations }`. |
| `pack_trip` | `days[]` (`TripDayRequest[]`) | Solves optimal carry-on capsule; returns `{ ok, plan }`. *(Note: omits `traceId` wrapper).* |
| `closet_analytics` | *(none)* | Returns cached or freshly computed `ClosetAnalyticsReport` keyed by `dbRevision \| includeIncomingOrders`. |
| `simulate_purchase` | `candidate` (`Garment`) | Evaluates hypothetical garment across all 5 modes; returns `{ ok, simulation }`. |
| `generate_live_lookbook` | `slotIds` | Enqueues `lookbook.render` (priority `90`) via `jobs.db`; enforces `features.liveLookbookGeneration` and reserves shared credits through the TCC ledger (`render_credit_reservations` / `render_usage`). |
| `flush_bake_queue_to_antigravity` | `signatureHashes?[]`, `async?` | Enqueues `antigravity.bake` (`priority: 50`, `waiting_external`); returns dispatched `200` (sync wait for dispatch) or `202` when `async: true`. |
| `direct_render_outfit` | `slotIds`, `dayMode?`, `engineOverride?`, `regenerate?`, `async?` | Routes `"auto" \| "live_gateway" \| "antigravity_direct"` via `lookbook.render` (`priority: 90`) or `antigravity.bake` (`priority: 90`). |
| `ingest_baked_lookbook` | `signatureHash`, `fileName`, `semanticKey?`, `title?`, `garmentIds?[]` | Validates filename (`^[a-zA-Z0-9_-]+\.(webp\|png\|jpg\|jpeg)$`) exists in `lookbooks/`, saves DB + seed entry, updates `antigravity.bake` progress/completion in `jobs.db`. |
| `poll_antigravity_jobs` | *(none)* | Reconciles active `antigravity.bake` jobs (sharing the server `reconciling` mutex with the 5s background sweep); returns `{ ok, jobs, activeHashes, bakeQueue, lookbooksCount }`. |
| `start_taste_calibration` | `lane?`, `bucketFilter?`, `rounds?` | Builds lane-filtered A/B duels avoiding recent DB pairs; returns `{ ok, sessionId, lane, laneCounts, duels, audit }`. |
| `submit_taste_calibration` | `sessionId`, `lane`, `decisions[]`, `candidates` | Processes archives, logs swipe affinity deltas (`+0.16`/`-0.06` or `-0.35`), solves lane or cohesion weights, saves config & DB session; returns `{ ok, lane, tasteProfile, archetype, summary, newlyArchivedCount, archivedCombinations, audit, calibrationOverview }`. |
| `reset_taste_calibration` | `lane?` | Resets single style lane (reversing its tracked deltas), `high_low_audit` cohesion only, or full reset across all tables/config. |
| `dismiss_taste_calibrator_prompt` | *(none)* | Persists `tasteProfile.dismissedPrompt = true` in the tenant's `./data/users/<slug>/config.json`. |

### 5.3 `GET & POST /api/logs`
- **`GET /api/logs`**:
  - Params: `source` (`auto | opensearch | local`), `level`, `category`, `traceId`, `q`, `date` (`YYYY-MM-DD`), `limit` (default `100`), `download=1` (streams raw `heimdall-<date>.jsonl` attachment).
  - Auto fallback: queries OpenSearch first when `logging.opensearch.enabled` is true; falls back cleanly to local JSONL with `openSearchError` populated if OpenSearch fails (only returns HTTP `502` when `source=opensearch` explicitly).
- **`POST /api/logs`** (`7` actions):
  - `client_error`: Ingests frontend action failures (`traceId`, `event`, `error`, `route`, `viewportWidth`, `actionName`) when `logging.captureClientErrors` is enabled.
  - `probe_opensearch`: Tests connection (`override?`) and optionally calls `ensureOpenSearchTemplate()` when `initTemplate=true`.
  - `init_opensearch_template`: Creates/updates `{indexPrefix}-template` (`number_of_replicas: 0`).
  - `flush_opensearch`: Forces immediate `flushOpenSearchBuffer(true)`.
  - `backfill_opensearch`: Enqueues `logs.backfill` (`pool: "io_local"`, `priority: 20`, `maxAttempts: 3`) after rejecting any secret-bearing `override` keys (`400`, allowlisting only `{ url, indexPrefix, authType, username, allowInsecureTls }` while reading saved credentials at runtime). Returns `202` asynchronously by default (`{ ok: true, async: true, deduplicated, queueJob, sinkStats, traceId }`), or `200`/`409`/`500`/`502` synchronously when `sync: true` (matching `retag.batch` / `enrichment.retag`).
  - `save_opensearch_secret`: Stores `basic` password or `api_key` in `system/secrets.local.json`.
  - `prune_logs`: Enqueues `logs.prune` (`pool: "io_local"`, `priority: 20`) and returns `200` (`{ ok, removed, dates }`) or `202` when `async: true`.

### 5.4 `POST /api/upload`, `GET/POST /api/enrichment`, and `GET/POST /api/jobs`
- **`POST /api/upload`**: Rate-limited (`30/min` per `userId:ip`), validates `15 MB` + magic bytes, checks `assertSpoolBudget()`, spools raw photo under `data/cache/uploads/<jobId>/`, and enqueues `upload.single` (`priority: 100`, `tag` -> `segment` with graceful worker-down fallback). Returns `200` (`{ ok, id, garment, segmented, traceId }`) synchronously or `202` when `async=1`/`true`.
- **`GET/POST /api/enrichment`**: `GET` returns batches, `retagQueue`, and sanitized `workerHealth` (stripping internal `workerUrl` for non-admins). Multipart `POST` is rate-limited (`10/min` per `userId:ip`), enforces `maxZipMb` (`95 MB`), `60` files × `15 MB`, `300 MB` aggregate file cap (`413`), and `assertSpoolBudget()` (`429`), then disk-spools inputs and enqueues `enrichment.import` (`normalize` -> `tag` -> `segment` processing 1–2 items/claim; returns `202`, or `200` when `sync=1`). Actions dispatch `enrichment.retag` (`202` / `sync`), `enrichment.transform_item` (`priority: 100`, `200` / `async`), `enrichment.commit` (`priority: 80`, atomic `awaiting_review -> committing`, `200` / `async`), `resume_job`, and `retag.batch` (`run_retag_queue`, 9 items/tick `prep` -> `tag` with `preserveOrder: true` on worker `/normalize-batch` + `01_`..`09_` prefix matching and targeted garment column updates). A `committing` batch lazily recovers to `awaiting_review` when its `enr-commit:<batchId>` job is missing/finished (`reconcileStaleCommittingBatch`), and committed garment IDs are deterministic (`enr_<batchId>_<itemId>`) so retries overwrite the same media keys.
- **`GET /api/jobs` & `POST /api/jobs/[id]`**: Lists tenant jobs and pool stats (`?scope=all` restricted to `admin` `403`, consumed by unified `useJobsPoller` and `/admin?tab=jobs`), and supports `cancel` | `retry` | `resume` (cross-tenant `404` for non-admins, invalid transitions `409`). `status=active` includes terminal rows with `refund_state='pending'` so polling observes settlement; `PublicJobSummary` exposes `refundState`, `refundOutcome`, and `refundAttempts` (with `refundError` only on admin `scope=all`).
- **`GET /api/jobs/[id]/rendered`**: returns the job-exact rendered batch for `lookbook.render`, `bake_queue.flush`, `triptych.run`, and `antigravity.bake` — `{ ok, batch: { jobId, jobType, status, completedAtMs, requestedCount, renderedCount, items: [{ signatureHash, lookbookId, title, filePath, createdAt, renderMeta, unavailable, groupId? }], groups?: [{ id, kind: "triptych", ordinal, expectedCount }] }, traceId }`, `Cache-Control: no-store`. It requires session auth and **tenant-owned** job ids (admin included; missing, foreign, malformed, or non-render jobs return `404`), rejects active jobs with `409`, and never exposes job `payload`/`checkpoint`. Refs are derived server-side from the job record (`lookbook.render` payload hash, flush `result.rendered`/checkpoint, completed triptych triplet panels, Antigravity `completedHashes`) and resolved against the current tenant lookbook rows; deleted or replaced items remain in order as `unavailable: true` with null media fields. **Group provenance (HD-042):** `triptych.run` derives one group per completed triplet from `checkpoint.triplets` (id `triptych:<tripletIndex>`, expectedCount = panel count); `bake_queue.flush` records the same optional `group` descriptor on each rendered entry when a triplet's panels are appended, so it survives result/checkpoint copies. `groups[].ordinal` is 1-based among groups with rendered items; partial groups keep their expected count. Legacy flush records without group data stay flat and no endpoint heuristically infers groups from adjacency. Completion tickets use `getRenderCompletionSummary()`/`formatRenderCompletionAction()` from `src/shared/render-completion.ts` and call `navigate({ renderedJob: job.id })`; the waited direct-render path carries `jobId`, the polled `triptych.run` transition adds its own completion ticket, and polled `lookbook.render` does not notify because the waited response already does.

### 5.5 `GET /api/media/[...slug]`
Serves tenant-scoped binary assets via `getMediaStore()` (`R2MediaStore` or `LocalDiskMediaStore`):
- Enforces session auth (`401`), prefix/extension allowlist (`garments/cards/`, `garments/cutouts/`, `garments/staging/`, `lookbooks/`, `reference/` with `.webp`/`.jpg`/`.jpeg`/`.png`) & traversal guard (`403` `media.forbidden`), and missing paths (`404`). Rejects mismatched `?u=<slug>` query params with `404` and `Cache-Control: no-store`.
- Generates tenant-scoped weak `ETag: W/"<slug>-<sizeHex>-<mtimeHex>"` with HTTP `304` `If-None-Match` negotiation, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
- Serves `reference/*` with `Cache-Control: private, no-cache` (cached locally in browser and revalidated via `ETag`) and other allowlisted media with `Cache-Control: private, max-age=604800, stale-while-revalidate=2592000`, backed by a `128 MB` byte-capped RAM LRU + disk cache tier.
- `profileRefUrl` returned by `POST /api/profile/photo` and `GET /api/state` uses `/api/media/reference/profile_ref.<ext>?u=<slug>&v=<etagToken>` (while `userProfile.referencePhotoPath` stays bare), and successful `POST /api/auth/login`, `POST /api/auth/logout`, and `POST /api/auth/redeem-invite` responses emit `Clear-Site-Data: "cache"`.

# Heimdall — Low-Level Class, Module & API Design (LLD)

This document specifies Heimdall's TypeScript domain models, SQLite relational schema, scoring mathematics, calibration solver, background bridge state machines, URL history router, UI component contracts, and HTTP REST APIs.

---

## 1. Codebase Module Map & Layer Dependencies

Heimdall is organized in runtime layers: **type-only** contracts (`src/types/**`), **pure isomorphic helpers** (`src/shared/**`), **server/domain modules** (`src/lib/{core,db,observability,styling,lookbook,antigravity,enrichment,jobs}/`, acyclic), **client hooks** (`src/hooks/**`), **domain-grouped UI** (`src/components/{ui,today,planner,laundry,closet,queues,taste,settings,admin}/**`), and the App Router (`src/app/**`). Styles live in `src/styles/{globals,tokens}.css`. Boundaries are enforced by `tests/invariants/architecture-boundaries.test.ts`; imports inside `src/{lib,shared,types}` are relative, everywhere else uses `@/…`.

```mermaid
flowchart TD
  subgraph UI["Client SPA Layer"]
    page["src/app/page.tsx"]
    router["src/shared/url-router.ts"]
    oklchClient["src/shared/color-oklch.ts"]
    comps["src/components/* (11 Feature Views)"]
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
    db["src/lib/db/index.ts (node:sqlite WAL)"]
    cfg["src/lib/core/config.ts (Zod + secrets)"]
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
| **Config & Secrets** | `src/lib/core/config.ts` | 461 | Zod validation (`AppConfigSchema`), deep lane merging (`mergeTasteProfile`), `mtimeMs` cache, secret helpers (`./data/secrets.local.json`). |
| **Persistence** | `src/lib/db/index.ts` | 1025 | `node:sqlite` WAL initialization, `seed_catalog.json` auto-sync, timed laundry advances, cache revision counter, transactional calibration deltas & lane resets. |
| **Styling Engine** | `src/lib/styling/engine.ts` | 1657 | OKLCH math, visual twins, hard vetoes, 6-factor scorer, two-pass `generateRankedOutfits`, `solveFiveDayWeek`, `packTripCapsule`, purchase sim, orphan/CPW report. |
| **Taste Lanes** | `src/shared/taste-lanes.ts` | 106 | Constants & mapping helpers (`resolveStyleLane`, `bucketToCalibrationLane`, `isLaneCalibrated`, `isAnyTasteCalibrated`). |
| **Taste Calibrator** | `src/lib/styling/taste-calibrator.ts` | 1253 | 5-axis feature extraction, 5 formality buckets, per-lane eligibility filters, archive priors/penalties, duel scheduler, Bradley-Terry weight solver. |
| **Weather** | `src/lib/styling/weather.ts` | 187 | Open-Meteo 5-day hourly fetcher, 15-min cache, 3.5s abort timeout, commute slice aggregation, Dublin deterministic fallback. |
| **Live Imgen** | `src/lib/lookbook/generator.ts` | 722 | Gemini Direct SDK & CLIProxyAPI (`gemini_v1beta` / `openai_chat`) gateway probes, daily cap enforcement, multi-shape base64 payload extractor. |
| **Bake Queue** | `src/lib/lookbook/bake-queue.ts` | 112 | Persistent FIFO/FILO render queue in `./data/bake_queue.json`, prompt builder & deduplication by `signatureHash`. |
| **AG Bridge** | `src/lib/antigravity/bridge.ts` | 951 | `ConversationService` Connect RPC client, worker prompt templating, subagent-aware polling, zero-network file-drop auto-ingestion. |
| **Logger** | `src/lib/observability/logger.ts` | 336 | `traceId`/`eventId` synthesis, recursive secret/base64 redaction, 10 MB daily JSONL writer, hourly retention pruner, local search/stats. |
| **OpenSearch Sink** | `src/lib/observability/opensearch-sink.ts` | 657 | Async ring buffer (`<= 500`), `_bulk` NDJSON shipper (`_id = eventId`), circuit breaker, template installer (`replicas: 0`), idempotent backfill, DSL search + aggs. |
| **Client OKLCH** | `src/shared/color-oklch.ts` + `src/components/closet/extract-garment-profile.ts` | — | Pure sRGB→OKLCH math & colour-family classifier; browser Canvas sampling, outer-7% studio background masking, 3-cluster OKLab k-means live in the closet component helper. |
| **URL Router** | `src/shared/url-router.ts` + `src/hooks/useAtelierRouter.ts` | — | Bidirectional URL query parser/serializer plus the `History` API (`pushState`/`replaceState`/`popstate`) hook (`useAtelierRouter`). |
| **API Routes** | `src/app/api/**/route.ts` | — | 17 Next.js route handlers (state, actions, auth, admin, enrichment, triptych, media, upload, profile/photo, logs, jobs). |
| **Client Views** | `src/app/**/*.tsx`, `src/components/**/*.tsx` | — | Layout shell, `page.tsx` SPA coordinator, 17 domain-grouped components/modals, and `src/hooks/**`. |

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

### 3.1 SQLite Entity-Relationship Diagram (`./data/wardrobe.db`)

`src/lib/db/index.ts` opens `./data/wardrobe.db` using Node 22 built-in `DatabaseSync` with `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`. Schema migrations run idempotently on connection initialization (e.g., `ALTER TABLE taste_calibrations ADD COLUMN lane TEXT NOT NULL DEFAULT 'all'`).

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

#### Cache Invalidation & Transactional Integrity in `src/lib/db/index.ts`
- **In-Process Read Caches & `dbRevision`**: `garmentsCache`, `lookbooksCache`, `affinityCache`, and `archivedCache` avoid repeated JSON parsing per request; every mutation calls `invalidateDbCache()`, incrementing `dbRevision` so API caches (`todaySolveCache`, `cachedWeekPlan`, `cachedAnalyticsReport`) miss cleanly on the next call.
- **Non-Destructive Seed Hydration (`syncCatalogFromSeedIfChanged`)**: Checks `seed_catalog.json` `mtimeMs` on `getDb()`. Uses `INSERT OR IGNORE` for `garments` (never overwriting live `wears_since_wash`, `laundry_state`, `total_wears`, or custom price edits) and `INSERT OR REPLACE` for `lookbooks` inside a single `BEGIN ... COMMIT` transaction.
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

- **`./data/system/jobs.db` (`src/lib/jobs/queue.ts`, SQLite WAL):** Durable multi-tenant execution queue (`jobs` table with partial unique active `idempotency_key` index and `waiting_external` poll index `idx_jobs_external_poll`). Supports bounded per-pool caps (`cv_sidecar` 1/1, `imgen_gateway` 2/1, `vlm_tagger` 2/1, `io_local` 2/1, `antigravity_rpc` 2/2), backpressure (`maxActivePerTenant: 10`, `maxActiveImportsPerTenant: 3`, `maxGlobalDepth: 100`, `maxSpoolMb: 1024`), 60s leases with 20s renewal, 5s server-side `waiting_external` reconciler (`reconcileDueExternalJobsOnce`), and priority tiers (`100` interactive uploads/rotates/slices, `90` live/direct renders, `80` commits/compositing, `50` batch imports/flushes/retags, `40` `retag.batch`, `20` `logs.*`).
- **`./data/users/<slug>/wardrobe.db` staging tables (`src/lib/db/index.ts`):** `bake_queue`, `enrichment_batches`, `enrichment_draft_items`, `retag_queue`, and `retag_queue_meta` (migrated one-time to `.migrated` from legacy JSONs). Staging mutations never call `invalidateContextCaches()` / bump `getDbRevision()`.

| File | Writer Module | Reader Module(s) | Retention / Format Specification |
| :--- | :--- | :--- | :--- |
| `./data/system/global_config.json` & `config.json` | `src/lib/core/config.ts` | All server & API modules | Validated by Zod schemas; cached in memory keyed by `mtimeMs`; defaults created automatically if missing. |
| `./data/secrets.local.json` & per-user `secrets.local.json` | `src/lib/core/config.ts` | `config.ts`, `lookbook-gen.ts`, `opensearch-sink.ts` | JSON map of `{ geminiApiKey, cliProxyApiKey, opensearchPassword, opensearchApiKey }`. Never returned by HTTP GET or persisted inside `jobs.db`. |
| `./data/users/<slug>/seed_catalog.json` | `src/lib/db/index.ts` (`commitEnrichmentGarmentsAtomically`, `commitLookbooksAndDequeueBatch`) | `src/lib/db/index.ts` | Canonical `{ garments: Garment[], lookbooks: LookbookEntry[] }` snapshot written atomically via temp file + rename. |
| `./data/cache/{uploads,jobs}/<jobId>/` | `upload`, `enrichment`, `retag-queue`, `triptych-baker` | `job-handlers.ts`, `job-queue.ts` | Disk-spooled multipart uploads and intermediate contact sheets bounded by `maxSpoolMb` (`1024 MB`); pruned immediately on stage handoff/terminal cleanup. |
| `./data/logs/heimdall-YYYY-MM-DD.jsonl` | `src/lib/observability/logger.ts` | `logger.ts`, `logs/route.ts` | Line-delimited `StructuredLogEntry` records; `traceId` clamped to `/^[a-zA-Z0-9_-]{4,64}$/`; max `10 MB` (`MAX_DAILY_LOG_BYTES`) per day; auto-pruned beyond `logging.retentionDays` (`14`). |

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

#### C. 6-Factor Scoring Rubric (`totalScore` capped at `99`)

| Component | Range | Core Formula & Signals |
| :--- | :---: | :--- |
| **A. Color Harmony** | `8..30` | Base `21`. Rewards perceptual lightness separation between visible top and focal layer (`ΔL >= 0.35`: `+5`, `>= 0.18`: `+3`), hero blazer/houndstooth/leather-shoe harmonies (`+2` to `+4`), brown shoes + black trousers penalty (`-5`), evening dark anchor (`+3.5`) or unlayered light-blue tee/shirt evening penalty (`-3.5`), plus per-lane taste weights: `clamp(effectiveBoldness * (colorBoldness - 0.42) * 6.5, -3.5, +3.5)` and `clamp(effectiveContrast * (ΔL - 0.28) * 6.0, -2.5, +2.5)`. |
| **B. Pattern Balance** | `4..15` | Base `12`. Single focal pattern (`15`) or textured monochrome solids (`14`), modulated by `clamp(effectivePattern * (patternIntensity - 0.35) * 4.5, -2.5, +2.5)`. |
| **C. Thermal & Rain Fit** | `6..20` | Target temp `sliceTemp - thermalOffsetC` matched against weighted warmth sum `base*1.0 + tr*0.7 + mid*1.15 + blz*1.1 + outer*1.35` vs. temperature tiers (`<=4C: 10.5`, `<=8C: 8.2`, `<=12C: 6.6`, `<=16C: 5.2`, `>16C: 3.8`): `round(20 - |diff| * 2.4)`. Rain-safe shell adds `+2`; unprotected wool/linen in rain subtracts `-3`. |
| **D. 21°C Office Peelability** | `0..15` | Base `13`. Penalizes bare t-shirt (`-6` outside weekend) or chunky `warmth >= 4` mid-layer at `>=21°C` indoor (`-2`); rewards `non_iron`/`low_crease` (`+2`). Outputs separate indoor metric `peeledScore = min(99, round((color + pattern + peel*1.8 + mech) * 1.18))`. |
| **E. Silhouette & Collar** | `1..10` | Base `7`. Chelsea boots reward `boot_friendly_straight_wide` (`+3`), `regular_tailored` (`+1.5`), and penalize `slim_tapered` (`-3.5`). Shirts under mid-layers reward `point`/`button_down` collars (`+1.5`). Evening Chelsea boots gain `+1.2`. |
| **F. Mode, Rotation & Taste** | `1..10` | Base `6.8`. Aligns `avgFormality` against mode baseline (`sharp: 4.1`, `office: 3.4`, `rush: 3.3`, `evening: 3.6`, `weekend: 2.2`) shifted by calibrated `effectiveFormalityBias * 0.40` (`clamp [1.5, 4.6]`), subtracting `|avgFormality - target| * 1.8`. Applies global `effectiveCohesion` against high-low clashes (`minF <= 2 && maxF >= 4`, up to `-3.5`), subtracts max archive role-pair penalty (`up to -3.5`), recency penalty (`<2d: -1.2`, `<4d: -0.4`), `pairwise_affinity` sum (`[-2.5, +3.0]`), and `+2.2` verified lookbook bonus. |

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

#### UI Component Hierarchy

| Component File | Role & Key Responsibilities |
| :--- | :--- |
| `src/app/layout.tsx` | Root HTML document, PWA `manifest.json`, viewport config, `<link>` Google Fonts (`Cormorant Garamond` + `Plus Jakarta Sans`), pre-paint dark-mode bootstrap script (`heimdall-theme`). |
| `src/app/page.tsx` | Master SPA state container, optimistic mutation wrapper (`postAction` + client error telemetry to `/api/logs`), weather drawer, header scope popover, slim/full `/api/state` sync, 5-tab mobile PWA bottom nav. |
| `src/components/today/OutfitCard.tsx` | Renders lookbook photo or studio/card cutout collage, 6-factor score breakdown badges, `whyItWorks`/`cautions`, slot swaps (`baseTop`, `midLayer`, `blazer`, `outerwear`, `trousers`, `footwear`), pin/wear/boost/skip/archive/queue/render actions. |
| `src/components/today/LookDeckCycler.tsx` | 75-look interactive deck viewer with keyboard/swipe navigation, `photosOnly` toggle, vibe filter, shortlist & side-by-side compare mode, live trace feedback. |
| `src/components/planner/WeekAndTripView.tsx` | 5-day forecast outfit rotation board + Carry-On Trip Capsule Packer form (`pack_trip`) with reuse efficiency metrics. |
| `src/components/laundry/LaundryHub.tsx` | Groups garments by `LaundryState`, displays active rest/dry countdowns, and triggers batch actions (`wash_day_reset`, `start_wash`, `mark_dry_ready`, `mark_ironed`). |
| `src/components/closet/ClosetAndSimulator.tsx` | Searchable garment grid, quick price & laundry edits, photo upload form (`extractGarmentProfileFromFile` + `POST /api/upload`), `ClosetAnalyticsReport` (Orphans, CPW, Bridge Trouser gaps), and Purchase Impact Simulator. |
| `src/components/queues/QueuesHubView.tsx` | Unified Queues Hub (`All`, `Archived`, `Bake`, `Calibration`), Antigravity Bridge live job progress cards, prompt copy, and batch **Flush to Antigravity**. |
| `src/components/queues/ArchivedQueuePanel.tsx` | Lists suppressed exact/twin combinations with editable archive reason notes (`update_archived_reason`) and 1-click/bulk restore. |
| `src/components/queues/CalibrationQueuePanel.tsx` | Per-lane calibration overview (`eligibleLookbooks`, `loggedSwipes`, `trackedAffinityDeltas`), expandable recent decision thumbnails, and single-lane or full calibration reset. |
| `src/components/taste/TasteCalibratorModal.tsx` | Full-screen 30-Second A/B duel overlay with 5-lane pill selector, keyboard/button swipes, mid-session archiving, archetype result summary, and **"Calibrate Next Lane"** flow. |
| `src/components/settings/ControlPlaneView.tsx` | Live `./data/config.json` editor: feature flags, per-lane taste weight sliders, formality bucket audit, Direct-to-Imgen gateway config/probe (`probe_image_gateway`), OpenSearch config + embedded `LogViewerPanel`. |
| `src/components/admin/LogViewerPanel.tsx` | Real-time log explorer switching `auto`/`opensearch`/`local`, Trace ID filter pills, OpenSearch probe/template/backfill controls, and raw JSONL file download. |

---

## 5. Complete REST API Contract Reference

### 5.1 `GET /api/state`
Retrieves scored outfit recommendations and full application state. Sets `X-Heimdall-Trace-Id` response header.

- **Query Parameters**:
  - `mode`: `DayMode` (default `"office_smart"`)
  - `locked`: Comma-separated pinned `garmentId`s
  - `tempOverride`: Optional numeric `°C` simulation override
  - `rainOverride`: `"true" | "false"` rain commute simulation toggle
  - `includeWeek`: `"0"` skips `solveFiveDayWeek()` (`cachedWeekPlan` used when `"1"` / omitted)
  - `slim`: `"1"` returns fast path `{ todayWeather, todayOutfits, lookbooksCount, focusedOutfit? }` without querying Antigravity Bridge or rebuilding analytics/week plan
  - `outfit`: Optional `signatureHash` (`^[a-zA-Z0-9_-]{6,64}$`; HTTP `400` if malformed). Resolves off-board or unavailable deep links (`focusedOutfit` returned on both `slim=1` and full responses with status `in_board` | `outside_top_limit` | `diversity_skipped` | `archived` | `in_laundry` | `inactive_scope` | `mode_or_weather_veto` | `pin_mismatch` | `not_found`).
- **Full Response (`slim !== "1"`)**: `{ config, hasGeminiKey, hasCliProxyKey, hasOpenSearchSecret, openSearchSinkStats, antigravityBridge, antigravityJobs, activeBakingHashes, todayLiveRendersCount, bakeQueue, archivedCombinations, formalityAudit, calibrationOverview, todayWeather, forecasts, garments, lookbooksCount, todayOutfits, focusedOutfit?, weekPlan, wearLogs, topPairs }`.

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
| `update_config` | `configPatch` (`Partial<AppConfig>`) | Zod-merges patch into `./data/config.json` (preserving `tasteProfile.lanes`); returns `{ ok, config }`. |
| `save_api_key` | `keyType` (`"gemini" \| "cli_proxy"`), `apiKey` | Saves or clears key in `./data/secrets.local.json`. |
| `probe_image_gateway` | `override?` (`{ provider, baseUrl, protocol }`) | Queries `/v1beta/models` or `/v1/models`; returns `{ ok, provider, endpoint, latencyMs, models, imageModels, warning?, error? }`. |
| `queue_bake_lookbook` | `slotIds`, `dayMode?` | Deduplicates by `signatureHash`, inserts into `wardrobe.db:bake_queue`; returns `{ ok, item, alreadyQueued, bakeQueue }`. |
| `remove_bake_queue_item` | `signatureHash?`, `clearAll?` | Removes single item or clears `wardrobe.db:bake_queue`; returns `{ ok, bakeQueue }`. |
| `archive_combination` | `slotIds` OR (`signatureHash`, `garmentIds[]`, `title?`), `dayMode?`, `lookbookImage?`, `reason?` | Inserts into `archived_combinations` (max 140-char reason), pops from `wardrobe.db:bake_queue`; returns `{ ok, archived, archivedCombinations, bakeQueue }`. |
| `restore_archived_combination` | `signatureHash?`, `clearAll?` | Restores one or all archived combinations; returns `{ ok, archivedCombinations }`. |
| `update_archived_reason` | `signatureHash`, `reason` | Edits archive note (`max 140` chars); returns `{ ok, archivedCombinations }`. |
| `pack_trip` | `days[]` (`TripDayRequest[]`) | Solves optimal carry-on capsule; returns `{ ok, plan }`. *(Note: omits `traceId` wrapper).* |
| `closet_analytics` | *(none)* | Returns cached or freshly computed `ClosetAnalyticsReport` keyed by `dbRevision \| includeIncomingOrders`. |
| `simulate_purchase` | `candidate` (`Garment`) | Evaluates hypothetical garment across all 5 modes; returns `{ ok, simulation }`. |
| `generate_live_lookbook` | `slotIds` | Enqueues `lookbook.render` (priority `90`) via `jobs.db`; enforces `features.liveLookbookGeneration` & atomic CAS render quotas. |
| `flush_bake_queue_to_antigravity` | `signatureHashes?[]`, `async?` | Enqueues `antigravity.bake` (`priority: 50`, `waiting_external`); returns dispatched `200` (sync wait for dispatch) or `202` when `async: true`. |
| `direct_render_outfit` | `slotIds`, `dayMode?`, `engineOverride?`, `regenerate?`, `async?` | Routes `"auto" \| "live_gateway" \| "antigravity_direct"` via `lookbook.render` (`priority: 90`) or `antigravity.bake` (`priority: 90`). |
| `ingest_baked_lookbook` | `signatureHash`, `fileName`, `semanticKey?`, `title?`, `garmentIds?[]` | Validates filename (`^[a-zA-Z0-9_-]+\.(webp\|png\|jpg\|jpeg)$`) exists in `lookbooks/`, saves DB + seed entry, updates `antigravity.bake` progress/completion in `jobs.db`. |
| `poll_antigravity_jobs` | *(none)* | Reconciles active `antigravity.bake` jobs (sharing the server `reconciling` mutex with the 5s background sweep); returns `{ ok, jobs, activeHashes, bakeQueue, lookbooksCount }`. |
| `start_taste_calibration` | `lane?`, `bucketFilter?`, `rounds?` | Builds lane-filtered A/B duels avoiding recent DB pairs; returns `{ ok, sessionId, lane, laneCounts, duels, audit }`. |
| `submit_taste_calibration` | `sessionId`, `lane`, `decisions[]`, `candidates` | Processes archives, logs swipe affinity deltas (`+0.16`/`-0.06` or `-0.35`), solves lane or cohesion weights, saves config & DB session; returns `{ ok, lane, tasteProfile, archetype, summary, newlyArchivedCount, archivedCombinations, audit, calibrationOverview }`. |
| `reset_taste_calibration` | `lane?` | Resets single style lane (reversing its tracked deltas), `high_low_audit` cohesion only, or full reset across all tables/config. |
| `dismiss_taste_calibrator_prompt` | *(none)* | Persists `tasteProfile.dismissedPrompt = true` in `./data/config.json`. |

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
- **`GET/POST /api/enrichment`**: `GET` returns batches, `retagQueue`, and sanitized `workerHealth` (stripping internal `workerUrl` for non-admins). Multipart `POST` is rate-limited (`10/min` per `userId:ip`), enforces `maxZipMb` (`95 MB`), `60` files × `15 MB`, `300 MB` aggregate file cap (`413`), and `assertSpoolBudget()` (`429`), then disk-spools inputs and enqueues `enrichment.import` (`normalize` -> `tag` -> `segment` processing 1–2 items/claim; returns `202`, or `200` when `sync=1`). Actions dispatch `enrichment.retag` (`202` / `sync`), `enrichment.transform_item` (`priority: 100`, `200` / `async`), `enrichment.commit` (`priority: 80`, atomic `awaiting_review -> committing`, `200` / `async`), `resume_job`, and `retag.batch` (`run_retag_queue`, 9 items/tick `prep` -> `tag` with `preserveOrder: true` on worker `/normalize-batch` + `01_`..`09_` prefix matching and targeted garment column updates).
- **`GET /api/jobs` & `POST /api/jobs/[id]`**: Lists tenant jobs and pool stats (`?scope=all` restricted to `admin` `403`, consumed by unified `useJobsPoller` and `/admin?tab=jobs`), and supports `cancel` | `retry` | `resume` (cross-tenant `404` for non-admins, invalid transitions `409`).

### 5.5 `GET /api/media/[...slug]`
Serves tenant-scoped binary assets via `getMediaStore()` (`R2MediaStore` or `LocalDiskMediaStore`):
- Enforces session auth (`401`), prefix/extension allowlist (`garments/cards/`, `garments/cutouts/`, `garments/staging/`, `lookbooks/`, `reference/` with `.webp`/`.jpg`/`.jpeg`/`.png`) & traversal guard (`403` `media.forbidden`), and missing paths (`404`). Rejects mismatched `?u=<slug>` query params with `404` and `Cache-Control: no-store`.
- Generates tenant-scoped weak `ETag: W/"<slug>-<sizeHex>-<mtimeHex>"` with HTTP `304` `If-None-Match` negotiation, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
- Serves `reference/*` with `Cache-Control: private, no-cache` (cached locally in browser and revalidated via `ETag`) and other allowlisted media with `Cache-Control: private, max-age=604800, stale-while-revalidate=2592000`, backed by a `128 MB` byte-capped RAM LRU + disk cache tier.
- `profileRefUrl` returned by `POST /api/profile/photo` and `GET /api/state` uses `/api/media/reference/profile_ref.<ext>?u=<slug>&v=<etagToken>` (while `userProfile.referencePhotoPath` stays bare), and successful `POST /api/auth/login`, `POST /api/auth/logout`, and `POST /api/auth/redeem-invite` responses emit `Clear-Site-Data: "cache"`.

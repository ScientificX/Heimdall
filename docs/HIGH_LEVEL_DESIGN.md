# Heimdall — High-Level System Design (HLD)

## 1. Executive Overview & Architectural Principles

**Heimdall** is a local-first, single-tenant personal wardrobe intelligence and lookbook operating system designed to run seamlessly on a developer workstation (macOS) or an always-on home server (Linux / Windows Docker host), accessible from any personal device via LAN or Tailscale MagicDNS.

### Core Architectural Principles

1. **Zero-`.env` Runtime Mutability**: All feature flags, location/commute windows, category care budgets, image gateway settings, logging controls, and calibrated taste weights reside in `./data/config.json`. Changes made via the **`config.json`** UI tab are validated by Zod (`AppConfigSchema`), persisted atomically, and picked up on subsequent requests via `mtimeMs` cache invalidation—no process or container restarts required.
2. **Self-Contained Data Directory (`./data`)**: Every stateful artifact—SQLite database, config, secrets, garment cards/cutouts, full-body lookbooks, render queues, and logs—lives under a single bind-mounted `./data` volume, making backup and cross-host migration a folder copy.
3. **Graceful Degradation by Default**:
   - If **Open-Meteo** is offline or times out (`3.5s`), Heimdall falls back to a deterministic 5-day Dublin temperate rain/chill profile (`buildFallbackForecast`) and caches the result for 15 minutes.
   - If **OpenSearch** is disabled or unreachable, logs continue writing to local daily JSONL files and `stdout`, while an in-memory circuit breaker (`5s -> 15s -> 30s -> 60s`) protects request latency; logs can be idempotently backfilled later via deterministic `_id = eventId`.
   - If **CLIProxyAPI** / Gemini Direct is unavailable or capped by `dailyAutoRenderCap`, `directImgenMode: "auto"` routes lookbook generation through the zero-cost **Antigravity Bridge** (or queues prompts cleanly in SQLite `wardrobe.db:bake_queue`).
4. **Deterministic Invalidation & Fast Interactive Re-Querying**: Database mutations increment an in-memory monotonic `dbRevision`, allowing `/api/state?slim=1` to compute or serve cached 75-look rankings cleanly without re-serializing all 133 garments, 5-day forecasts, and analytics on every filter or mode toggle.
5. **Strict Secret Isolation**: Sensitive credentials never share a file with shareable config (`config.json`) and are recursively scrubbed from all structured logs and HTTP API responses.

---

## 2. System Context & Container Architecture

```mermaid
flowchart TB
  subgraph Clients["Personal Client Surface"]
    browser["Desktop Browser (Next.js SPA)"]
    pwa["Mobile PWA (LAN / Tailscale MagicDNS)"]
  end

  subgraph App["Heimdall Next.js 15 App Server (Port 3000)"]
    ui["Client App Shell (page.tsx, URL Router, 17 Components, useJobsPoller)"]
    apiState["GET /api/state (Slim & Full State + Caches)"]
    apiActions["POST /api/actions (28+ Mutations & Job/Bridge Dispatch)"]
    apiJobs["GET /api/jobs & POST /api/jobs/[id] (Unified Queue & Admin Monitor)"]
    apiLogs["GET & POST /api/logs (Dual-Source Search & Async Backfill/Prune)"]
    apiUpload["POST /api/upload & /api/enrichment (Disk-Spooled Pipeline + CV Sidecar)"]
    apiMedia["GET /api/media/* (Private Tenant MediaStream)"]
    libs["Server Domain Libs (engine, job-queue, job-handlers, enrichment-jobs, retag-queue, bridge, logger)"]
  end

  subgraph Storage["Self-Contained Persistence Layer (./data)"]
    jobsDb[("system/jobs.db & system/users.db (SQLite WAL Queue + Auth)")]
    sqlite[("users/<slug>/wardrobe.db (SQLite WAL + Staging Tables)")]
    cfg["config.json & secrets.local.json"]
    seed["seed_catalog.json & cache/{uploads,jobs} Spool"]
    media["garments/{cards,cutouts}, lookbooks & reference/profile_ref.jpg"]
    logsDisk["logs/heimdall-YYYY-MM-DD.jsonl"]
  end

  subgraph External["External & Local Companion Services"]
    meteo["Open-Meteo Forecast API (Hourly Weather)"]
    gateway["CLIProxyAPI (8317) or Gemini Direct API"]
    agLS["Antigravity ConversationService (Child Subagents -> File Drop)"]
    opensearch["Shared OpenSearch (9200) & Dashboards (5601)"]
  end

  browser --> ui
  pwa --> ui
  ui --> apiState
  ui --> apiActions
  ui --> apiLogs
  ui --> apiUpload
  ui --> apiMedia

  apiState --> libs
  apiActions --> libs
  apiLogs --> libs
  apiUpload --> sqlite
  apiUpload --> media
  apiMedia --> media

  libs --> sqlite
  libs --> cfg
  libs --> seed
  libs --> logsDisk
  libs --> meteo
  libs --> gateway
  libs --> agLS
  libs -. "Async Batched _bulk NDJSON" .-> opensearch
```

### Architectural Boundaries

| Boundary | Responsibilities | Key Guarantees |
| :--- | :--- | :--- |
| **Presentation Tier** (`src/app/page.tsx`, `src/components/**`, `src/shared/**`, `src/hooks/useAtelierRouter.ts`) | Tab/sub-view routing synced to URL search params, optimistic state mutations, client OKLCH screenshot sampling (`src/components/closet/extract-garment-profile.ts`), and responsive (`320px+`) PWA rendering. | Full `pushState` / `popstate` browser navigation; client failure telemetry reported via `/api/logs`. |
| **API & Orchestration Tier** (`src/app/api/*`) | Request validation, `traceId` issuance/propagation (`X-Heimdall-Trace-Id`), slim vs. full state assembly, server-side result caching (`todaySolveCache`, `cachedWeekPlan`, `cachedAnalyticsReport`). | Zero unhandled telemetry exceptions; uniform traced JSON responses. |
| **Domain & Storage Tier** (`src/lib/**`, `./data/*`) | Pure outfit scoring (`styling/engine.ts`), per-lane A/B calibration (`styling/taste-calibrator.ts`, `shared/taste-lanes.ts`), WAL SQLite persistence (`db/index.ts`), timed laundry transitions, media ETag caching, dual-engine lookbook rendering. Layered boundaries: `types → shared → lib`; `lib` is server-only and acyclic across `core/db/observability/styling/lookbook/antigravity/enrichment/jobs`. | Seed catalog auto-hydration without overwriting live wear/laundry counters; exact + visual-twin combo suppression; boundary/acyclicity enforced by `tests/invariants/architecture-boundaries.test.ts`. |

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
  participant Config as "config.ts & weather.ts"
  participant DB as "db.ts (SQLite WAL)"
  participant Engine as "engine.ts (OKLCH Scorer)"

  User->>UI: Switch mode / toggle pin / scrub weather
  UI->>UI: history.pushState(?mode=...&pin=...)
  UI->>API: GET /api/state?mode=...&locked=...&slim=1
  API->>Config: loadConfig() & getFiveDayCommuteForecast()
  API->>DB: getAllGarments(), getAllLookbooks(), getPairwiseAffinityMap(), getArchivedCombinationFilter()
  API->>API: Build composite cacheKey (dbRevision + cfgKey + tasteKey + lanesKey + mode + locked + weather)
  alt Cache Miss in todaySolveCache (max 64 entries)
    API->>Engine: generateRankedOutfits(limit: 75)
    Engine->>Engine: Pass 1 Evaluate all pre-baked lookbooks directly
    Engine->>Engine: Pass 2 Combinatorial search with hard vetoes & 100-pt rubric
    Engine-->>API: Top 75 ScoredOutfits (1:1 lookbook photos prioritized if liveGen=false)
    API->>API: Store in todaySolveCache
  end
  API-->>UI: 200 OK { todayWeather, todayOutfits, lookbooksCount } + X-Heimdall-Trace-Id
```

- **Two-Pass Generation Guarantee**: `generateRankedOutfits()` first evaluates every pre-baked lookbook in SQLite directly before running the combinatorial beam (`16` shirts + `14` polos/tees × `24` trousers × layering combos × `5` footwear), ensuring verified 1:1 studio lookbooks are never pruned by category caps.
- **Cold Full Hydration**: On initial mount or after a mutation (`mutationEpochRef`), the UI omits `slim=1` to receive the complete payload: `config`, key presence flags, OpenSearch sink metrics, Antigravity Bridge status/jobs, bake queue, archived combos, formality audit, per-lane calibration overview, 5-day forecast & 5-day plan, all garments, and recent wear/affinity logs.

---

### 3.2 Dual-Engine Lookbook Rendering & Zero-Network File-Drop Bridge

Heimdall supports two complementary rendering pipelines triggered by **Render Now** / **Render 1:1** (`direct_render_outfit`), **Generate Live** (`generate_live_lookbook`), or **Flush to Antigravity** (`flush_bake_queue_to_antigravity`).

```mermaid
sequenceDiagram
  autonumber
  actor User
  participant UI as "OutfitCard / QueuesHubView"
  participant Actions as "POST /api/actions"
  participant Router as "Direct Engine Policy"
  participant Gateway as "lookbook-gen.ts (CLIProxyAPI / Gemini)"
  participant Bridge as "antigravity-bridge.ts"
  participant AG as "Antigravity Worker & image-generator"
  participant Disk as "./data/lookbooks & SQLite"

  User->>UI: Tap Render Now / Flush Bake Queue
  UI->>Actions: POST { action: direct_render_outfit / flush_bake_queue_to_antigravity }
  Actions->>Router: Resolve integrations.directImgenMode (auto / live_gateway / antigravity_direct)

  alt Route to Live Gateway (liveLookbookGeneration=true & under dailyAutoRenderCap)
    Router->>Gateway: generateLiveLookbookIfEnabled(slots, traceId)
    Gateway->>Gateway: Load profile_ref.jpg + garment card images as base64
    Gateway->>Gateway: Call Gemini SDK or CLIProxyAPI (gemini_v1beta / openai_chat)
    Gateway->>Disk: Write live_{hash}.{ext}, upsert lookbooks + seed_catalog.json, remove from bake_queue
    Gateway-->>Actions: { ok: true, filePath, engine: live_gateway }
  else Route to Antigravity Bridge ($0 Antigravity Direct via jobs.db)
    Router->>Bridge: Enqueue antigravity.bake -> ConversationService/CreateConversation
    Bridge->>Disk: Transition job to waiting_external in system/jobs.db (external_ref, 5s poll)
    Bridge-->>Actions: { ok: true, job, engine: antigravity_direct }
    Actions-->>UI: Trigger unified useJobsPoller (GET /api/jobs, 2s visibility-aware)
    AG->>AG: Spawn image-generator subagent(s) with garment + profile refs
    AG->>Disk: Atomic save .tmp.bake_{hash}.webp -> mv bake_{hash}.webp
    Bridge->>Disk: Background 5s reconciler detects bake_{hash}.webp (> 4096 bytes)
    Bridge->>Disk: Save lookbooks row, append seed_catalog.json, pop bake_queue, mark completed
    Bridge->>AG: Check GetConversation + ListConversations(parentConversationId) before idle settle
    UI->>Actions: POST { action: poll_antigravity_jobs } (optional explicit refresh)
  end
```

Why **zero-network atomic file-drop** was chosen over HTTP callbacks from Antigravity workers:
- Worker sandboxes may run without loopback network access (`localhost:3000`) or delegate image generation into child `image-generator` subagents while the parent conversation appears `RUN_STATE_IDLE`.
- Having the worker perform `temp write -> mv` directly into `./data/lookbooks/bake_<hash>.webp` alongside subagent-aware polling (`ListConversations` with `parentConversationId`, `45s` startup grace, `30s` idle settle, and `30m` late-file recovery) makes completion detection resilient to sandbox isolation and race conditions.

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

---

## 4. Deployment & Networking Topologies

### 4.1 Local macOS + Tailscale Development / Host Mode
- **Execution**: `npm run dev` or `npm run build && npm run start` listens on `0.0.0.0:3000`.
- **Companion Services**: CLIProxyAPI runs via Homebrew on `127.0.0.1:8317`; Antigravity bridge environment variables (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`) are automatically inherited when the server is launched inside an Antigravity session.
- **Mobile Access**: Personal devices reach Heimdall over Tailscale MagicDNS (port `3000`) or local Wi-Fi IP without exposing ports to the public internet.

### 4.2 Always-On PC (Docker Compose Container Mode)
- `Dockerfile` compiles Next.js in standalone mode (`DOCKER_BUILD=1`) onto `node:22-bookworm-slim` (`~0` native add-on compilation needed since `node:sqlite` is built into Node 22).
- `docker-compose.yml` mounts `./data:/app/data`, configures `host.docker.internal:host-gateway`, and sets `DOCKER_CONTAINER=1`.
- Both `resolveGatewayBaseUrl()` (`src/lib/lookbook/generator.ts`) and `resolveOpenSearchBaseUrl()` (`src/lib/observability/opensearch-sink.ts`) detect `DOCKER_CONTAINER=1` and automatically translate configured `127.0.0.1` / `localhost` URLs to `host.docker.internal` so config remains portable across native and Docker deployments.

### 4.3 Shared Single-Node OpenSearch Stack
- Defined separately in `infra/opensearch/docker-compose.yml` so **one** lightweight OpenSearch (`Xms512m` / `Xmx512m`, `discovery.type=single-node`) and OpenSearch Dashboards instance can serve Heimdall alongside other personal self-hosted apps without duplicating JVM overhead.
- `PUT /_index_template/heimdall-logs-template` configures `number_of_shards: 1` and `number_of_replicas: 0`, ensuring single-node clusters report **GREEN** rather than yellow unassigned-replica status.

---

## 5. Security, Privacy & Reliability Design

| Domain | Mechanism | Implementation Location |
| :--- | :--- | :--- |
| **Path Traversal Prevention** | Resolves `[...slug]` against `path.resolve(getDataDir())` and rejects any path outside `dataRoot + path.sep` with HTTP `403`. Strict regex validation on `ingest_baked_lookbook` filenames (`^[a-zA-Z0-9_-]+\.(webp\|png\|jpg\|jpeg)$`). | `src/app/api/media/[...slug]/route.ts`, `src/app/api/actions/route.ts` |
| **Secret Segregation & Redaction** | API keys and OpenSearch credentials live solely in `./data/secrets.local.json`. `sanitizeForLog()` masks keys matching `/password\|passwd\|secret\|token\|csrf\|cookie\|credential\|api[-_]?key\|^authorization$/i`, `sk-` / `AIza` / `Bearer` token strings, base64 `data:image/*` payloads, and strings `> 1200` chars. | `src/lib/core/config.ts`, `src/lib/observability/logger.ts` |
| **OpenSearch Transport** | Supports `none`, `basic`, and `api_key` auth, plus explicit `allowInsecureTls` flag via a per-request `https.Agent({ rejectUnauthorized: !cfg.allowInsecureTls })`. | `src/lib/observability/opensearch-sink.ts` |
| **SQLite Crash Resilience** | Uses `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL` with multi-step transactions (`BEGIN` / `COMMIT` / `ROLLBACK`) for seed sync, session logging, and per-lane delta reversals. | `src/lib/db/index.ts` |
| **UI Overflow & Viewport Safety** | Tailwind v4 design tokens and flexbox `100dvh` layout guarantee zero horizontal overflow on narrow mobile devices (`320×740`) without disabling zoom/scroll ergonomics. | `src/app/layout.tsx`, `src/app/page.tsx` |

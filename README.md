# Heimdall — Personal Wardrobe Intelligence & Full-Body Lookbook OS

Heimdall is a self-hosted personal menswear recommendation engine, full-body lookbook studio, multi-stage laundry tracker, carry-on trip packer, purchase impact simulator, and observability-enabled wardrobe operating system.

It runs locally around a persistent `./data` directory containing a 133-piece cataloged wardrobe in SQLite (`node:sqlite` WAL mode), 136+ verified full-body lookbooks, hot-reloadable configuration (`./data/config.json`), and structured JSONL + OpenSearch traceability telemetry.

---

## Core Capabilities

- **100-Point Perceptual OKLCH Styling Engine**: Scores outfit combinations across perceptual OKLCH colour contrast (ΔL and ΔE), pattern/texture balance, 3-slice commute weather (morning, heated indoor office at 21°C, evening return), silhouette/collar mechanics, rotation freshness, and learned pairwise garment affinity—while enforcing hard menswear colour, pattern, fabric, and rain-suede vetoes.
- **Spotlight 75-Look Deck Cycler & Top-5 List**: Switch seamlessly between the curated Top-5 morning view and an interactive 75-look swipeable deck with visual slot swaps, pinned pieces, vibe filtering, comparison tray, and full browser History API navigation (`back`/`forward` URL query state).
- **Per-Lane Taste Calibration (30-Second A/B Duels)**: Separate dress-code formality from within-lane personal taste across four independent style lanes (`office_smart`, `sharp_tailoring`, `evening_drinks`, `casual_weekend`) plus a global `high_low_audit` clash boundary calibrator, with archive-derived priors and transactional per-lane rollback (`taste_calibration_affinity_deltas`).
- **Dual-Engine Lookbook Rendering**:
  - **Live Gateway**: On-demand 9:16 portrait rendering via local **CLIProxyAPI** (`gemini_v1beta` / `openai_chat`) or direct **Gemini API**, gated by feature flags and a daily render cap.
  - **Antigravity Bridge**: Zero-API-cost background generation via Antigravity `ConversationService`, featuring subagent-aware polling and zero-network atomic file-drop auto-ingestion (`bake_<hash>.webp` into `./data/lookbooks/`).
- **5-Day Weather Planner, Trip Packer & Purchase Simulator**: Plans non-repeating 5-day rotations over simulated laundry rest timers, builds high-reuse carry-on capsules, diagnoses "orphan" garments bottlenecks, tracks realized/projected Cost-Per-Wear (`CPW`), and previews prospective purchases before buying.
- **Multi-Stage Laundry Hub & Queues Hub**: Automates timed transitions (`airing_rest`, `hang_drying`) from category care budgets and unifies the **Archived Queue** (exact + visual-twin combo suppression), **Bake Queue** (pending renders + live Antigravity jobs), and **Calibration Lanes** ledger.
- **Traceability Logging & OpenSearch Integration**: Generates correlated `traceId` (`tr_*`) events across UI, API routes, renderers, weather sync, and database lifecycle, writing scrubbed daily rotating JSONL (`./data/logs/`) with optional non-blocking batched shipping to a shared single-node OpenSearch stack.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Framework** | Next.js `15.1.6` (App Router, standalone Docker output support) |
| **UI Runtime** | React `19.0.0`, Tailwind CSS `v4.0.0`, Lucide Icons |
| **Language & Validation** | TypeScript `5.7.2`, Zod `3.24.1` |
| **Database** | Node 22+ built-in `node:sqlite` (`DatabaseSync`, WAL mode, zero external ORM) |
| **External Integrations** | Open-Meteo Hourly Forecast API, `@google/genai`, CLIProxyAPI, Antigravity `ConversationService`, OpenSearch `2.18.0` REST `_bulk`/`_search` |

---

## Repository Layout

```text
heimdall/
├── Dockerfile                  # Multi-stage Node 22 Bookworm Slim standalone image
├── docker-compose.yml          # Self-hosted Heimdall container (port 3000, ./data mount)
├── package.json                # Next.js scripts (NODE_OPTIONS='--no-warnings')
├── public/
│   └── manifest.json           # Mobile PWA standalone home-screen manifest
├── docs/                       # System architecture, low-level design, roadmap, and expansion plans
│   ├── HIGH_LEVEL_DESIGN.md
│   ├── LOW_LEVEL_DESIGN.md
│   ├── MULTI_USER_AND_ENRICHMENT_PLAN.md
│   └── ROADMAP_AND_BACKLOG.md
├── infra/
│   └── opensearch/             # Optional shared single-node OpenSearch + Dashboards stack
│       ├── docker-compose.yml
│       └── README.md
├── data/                       # Self-contained persistent runtime state & media
│   ├── wardrobe.db             # SQLite database (7 tables, WAL mode)
│   ├── config.json             # Hot-reloadable feature flags, budgets & taste weights
│   ├── secrets.local.json      # Local API keys & OpenSearch secrets (keep private)
│   ├── seed_catalog.json       # Canonical garment & lookbook seed manifest
│   ├── bake_queue.json         # Pending lookbook render queue
│   ├── antigravity_jobs.json   # Recent Antigravity Bridge batch/single jobs
│   ├── garments/{cards,cutouts}/
│   ├── lookbooks/              # Pre-baked & live-rendered 9:16 portrait images
│   ├── reference/profile_ref.jpg
│   └── logs/heimdall-YYYY-MM-DD.jsonl
└── src/
    ├── app/
    │   ├── layout.tsx          # PWA metadata, Google Fonts <link>, dark-mode init script
    │   ├── page.tsx            # Top-level SPA shell, state sync & optimistic actions
    │   └── api/
    │       ├── state/route.ts  # GET full or slim morning state + ranked outfits
    │       ├── actions/route.ts# POST 27 wardrobe, queue, calibration & imgen mutations
    │       ├── logs/route.ts   # GET/POST dual-source log queries & OpenSearch ops
    │       ├── upload/route.ts # POST multipart garment photo upload + SQLite insert
    │       └── media/[...slug]/route.ts # ETag-cached static media server from ./data
    ├── components/             # 11 modular client feature views & modals
    └── lib/                    # 14 core domain, persistence, bridge & logging modules
```

---

## Quick Start

### 1. Local macOS / Development (Node 22+)

Node 22+ is required for native `node:sqlite`.

```bash
npm install
npm run dev
# Open http://localhost:3000
```

For production builds locally:

```bash
npm run build
npm run start
```

> **Note:** `npm run build` requires no outbound network access for fonts because Google Fonts CSS is loaded via standard `<link>` tags in `src/app/layout.tsx` rather than `next/font/google`.

### 2. Always-On PC via Docker Compose

All persistent state, SQLite tables, media assets, config, and logs reside inside `./data`. Mounting `./data:/app/data` makes migrations between macOS and a home server portable.

```bash
docker compose up -d --build
```

The container sets `DOCKER_BUILD=1` during image creation (enabling Next.js `output: "standalone"`), `DOCKER_CONTAINER=1` at runtime (automatically rewriting `127.0.0.1` / `localhost` gateway and OpenSearch URLs to `host.docker.internal`), and `TZ=Europe/Dublin`.

### 3. Mobile PWA ("Add to Home Screen")

1. Access `http://<your-host-lan-ip>:3000` or your Tailscale MagicDNS hostname (e.g., `http://favours-macbook-pro.tail99d34b.ts.net:3000`) from Safari on iOS or Chrome on Android.
2. Choose **Add to Home Screen** to launch Heimdall in standalone portrait PWA mode (`manifest.json`), with responsive navigation optimized down to `320px` viewports.

### 4. Optional Shared Single-Node OpenSearch Stack

Run one lightweight OpenSearch (`9200`) + OpenSearch Dashboards (`5601`) stack for centralized log search and visual analytics:

```bash
cd infra/opensearch
docker compose up -d
```

Then open **Heimdall -> `config.json` -> Observability & OpenSearch**, enable shipping, click **Test & Init Template** (`heimdall-logs-template` with `number_of_replicas: 0` for `GREEN` single-node health), and click **Backfill Local -> OpenSearch**. See [infra/opensearch/README.md](infra/opensearch/README.md) for Tailscale and security configuration.

---

## Configuration & Secret Management

Heimdall intentionally avoids `.env` feature flags so behavior can be tuned live from the **`config.json`** UI tab without restarting Node or Docker:

- **`./data/config.json`**: Validated by Zod (`AppConfigSchema` in `src/lib/config.ts`) and cached by file `mtimeMs`. Holds feature toggles (`liveLookbookGeneration`, `studioCutoutView`, `wishlistPreview`, `includeIncomingOrders`, `deckCyclerDefault`, `lookbookOnlyInDeck`, etc.), Dublin commute hours and thermal offset, category care budgets, image gateway settings, logging & OpenSearch parameters, and per-lane `tasteProfile` weights.
- **`./data/secrets.local.json`**: Stores sensitive credentials separately (`geminiApiKey`, `cliProxyApiKey`, `opensearchPassword`, `opensearchApiKey`). Structured logging (`src/lib/logger.ts`) redacts matching secret fields before persisting logs or shipping telemetry.

---

## Documentation Suite

| Document | Audience & Scope |
| :--- | :--- |
| [High-Level System Design (HLD)](docs/HIGH_LEVEL_DESIGN.md) | System boundaries, container topology, end-to-end sequences (ranking, dual-engine imgen, per-lane taste calibration, observability), Docker/Tailscale deployment, and security model. |
| [Low-Level Class & Module Design (LLD)](docs/LOW_LEVEL_DESIGN.md) | TypeScript domain `classDiagram`s, SQLite `erDiagram`, laundry state machine, exact scoring rubric & calibration math, Antigravity Bridge state machine, URL router spec, component map, and complete REST API reference. |
| [Roadmap & Backlog](docs/ROADMAP_AND_BACKLOG.md) | Shipped release history (`v1.0`–`v1.5`), forward milestone roadmap (`v1.6`–`v2.2`), and prioritized engineering backlog (`P0`–`P3`) with grounded acceptance criteria. |
| [Photo Enrichment & Multi-User Plan](docs/MULTI_USER_AND_ENRICHMENT_PLAN.md) | Technical blueprint for the reproducible garment enrichment + triptych pipeline (`v2.1`) and directory-per-user self-hosted multi-user architecture (`v2.2`). |
| [Shared OpenSearch Setup Guide](infra/opensearch/README.md) | Standalone single-node OpenSearch + Dashboards Docker setup and template bootstrap instructions. |

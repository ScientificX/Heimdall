<div align="center">

<img src="public/icon.svg" alt="Heimdall Emblem" width="76" />

# HEIMDALL

**Self-Hosted Multi-Tenant Wardrobe Intelligence, Visual Lookbook Studio & Styling OS**

[![Next.js 15](https://img.shields.io/badge/Next.js-15.1.6-090A0D?style=flat-square&logo=nextdotjs&logoColor=C8FF00)](https://nextjs.org/)
[![React 19](https://img.shields.io/badge/React-19.0-090A0D?style=flat-square&logo=react&logoColor=C8FF00)](https://react.dev/)
[![TypeScript 5.7](https://img.shields.io/badge/TypeScript-5.7-090A0D?style=flat-square&logo=typescript&logoColor=C8FF00)](https://www.typescriptlang.org/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-node%3Asqlite%20WAL-090A0D?style=flat-square&logo=sqlite&logoColor=C8FF00)](https://nodejs.org/)
[![Enrichment Worker](https://img.shields.io/badge/CV%20Sidecar-FastAPI%20%2B%20ONNX-090A0D?style=flat-square&logo=fastapi&logoColor=C8FF00)](services/enrichment-worker/app.py)
[![Cloudflare R2](https://img.shields.io/badge/MediaStore-Cloudflare%20R2-090A0D?style=flat-square&logo=cloudflare&logoColor=C8FF00)](src/lib/media-store.ts)
[![Docker Compose](https://img.shields.io/badge/Deploy-Docker%20%2B%20IaC-090A0D?style=flat-square&logo=docker&logoColor=C8FF00)](docker-compose.yml)

[Capabilities](#key-capabilities) · [Walkthrough](#see-it-in-action) · [Architecture](#system-architecture) · [Quick Start](#quick-start) · [VPS & IaC](#production-vps-iac--local-uat) · [Docs](#documentation-suite)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
  <img src="docs/assets/hero-dark.png" alt="Heimdall Spotlight Deck Full-Body Lookbook View" width="100%" />
</picture>

<sub>Adaptive Graphic Realism UI — Obsidian Dark and Clinical Polymer Light modes featuring full-body 1:1 lookbooks and perceptual OKLCH telemetry.</sub>

</div>

---

Heimdall is a self-hosted, multi-tenant wardrobe operating system that pairs a **100-point perceptual OKLCH styling engine** with **automated studio-cutout photo enrichment**, **5-day commute weather planning**, **30-second per-lane taste calibration**, and **dual-engine full-body lookbook rendering**. Every user tenant operates in an isolated directory backed by native `node:sqlite` WAL databases, private Cloudflare R2 media storage, and zero-`.env` configuration.

---

## See It in Action

<div align="center">

<img src="docs/assets/demo.gif" alt="Heimdall Interactive Walkthrough — Spotlight Deck, Mode Switching, 5-Day Planner, Closet & Light Theme" width="100%" />

<sub>Full-body lookbook deck cycling, Sharp Tailoring mode re-ranking, 5-Day Weather Matrix, ONNX Studio Cutout Closet, and instant Light Mode toggle.</sub>

</div>

<br />

<table>
  <tr>
    <td width="38%" valign="top">
      <a href="docs/assets/view-planner.png"><img src="docs/assets/view-planner.png" alt="5-Day Weather Matrix" width="100%" /></a>
      <br />
      <sub><strong>5-Day Weather Matrix &amp; Trip Packer</strong> — Non-repeating daily full-body lookbooks &amp; flat-lay matrices scored against commute weather.</sub>
    </td>
    <td width="38%" valign="top">
      <a href="docs/assets/view-closet.png"><img src="docs/assets/view-closet.png" alt="Studio Wardrobe Cutout Catalog" width="100%" /></a>
      <br />
      <sub><strong>Studio Cutout Closet &amp; Enrichment</strong> — Transparent ONNX cutouts, OKLCH swatches, Vision Re-Tag Queue, and purchase simulator.</sub>
    </td>
    <td width="24%" valign="top">
      <a href="docs/assets/view-mobile.png"><img src="docs/assets/view-mobile.png" alt="Mobile Portrait PWA" width="100%" /></a>
      <br />
      <sub><strong>Mobile PWA</strong> — Standalone portrait layout optimized down to 320px viewports.</sub>
    </td>
  </tr>
</table>

---

## Key Capabilities

| Area | What Heimdall Ships (`v2.2`) |
| :--- | :--- |
| **100-Pt OKLCH Engine & Style Packs** | Scores outfits across perceptual OKLCH contrast (`ΔL`, `ΔE`), pattern scale, 3-slice commute weather (morning, heated indoor office, evening return), silhouette/collar physics, rotation freshness, and learned garment affinity. Polymorphic [`style-packs.ts`](src/lib/style-packs.ts) supports **`menswear`**, **`womenswear`**, and **`unisex`** closets (including 1-piece `dress_jumpsuit`, `skirt`, monochrome texture bonuses, and sleeveless layering). |
| **Spotlight 75-Look Deck & Per-Lane Calibration** | Switch between curated **Top-5** picks and a **75-look interactive deck** with visual slot swaps, garment pinning, vibe filtering, shortlist comparisons, and browser History API URL state. Decoupled **30-second Bradley-Terry A/B duels** tune four independent style lanes (`office_smart`, `sharp_tailoring`, `evening_drinks`, `casual_weekend`) plus `high_low_audit`, with transactional per-lane rollback. |
| **CPU-Only Photo Enrichment Sidecar** | FastAPI CV worker ([`services/enrichment-worker/`](services/enrichment-worker/app.py)) converts bulk ZIPs or single uploads into EXIF-normalized `3×3` contact sheets, generates `800×960` transparent WebP studio cutouts via `rembg` (`isnet-general-use` ONNX with automatic idle model unload + OKLab border matte fallback), extracts 3-cluster OKLCH swatches, feeds the VLM tagger + **Vision Re-Tag Queue**, and presents an interactive Review Grid before SQLite commit. |
| **Starter Triptych Baker & Dual-Engine Lookbooks** | New closets unlock full-body lookbooks in batches of 3 via Submodular MMU selection, `1920×1080` 3-Column Visual Recipe sheets, and a 3-tier CV seam slicer (`720×1280` WebP) governed by an atomic SQLite CAS quota ledger (`1` credit = `3` lookbooks, auto-refunded on failure). Renders route via **`CLIProxyAPI`**, live **`gemini_direct`** failover, personal **BYOK** keys, or the zero-cost **Antigravity Bridge** file-drop pipeline. |
| **5-Day Planner, Trip Packer & Laundry Hub** | Builds non-repeating 5-day weather rotations, compiles minimal carry-on trip capsules, diagnoses "orphan" wardrobe bottlenecks, tracks realized/projected Cost-Per-Wear (`CPW`), previews prospective purchases, and automates timed `airing_rest` / `hang_drying` transitions from per-category care budgets. |
| **Multi-Tenant Security, R2 `MediaStore` & Telemetry** | Invite-only auth (`/login`, `/invite/[code]`, `/admin`) with `scryptSync` credentials, `HttpOnly`/`Secure` session cookies behind Cloudflare Tunnel, `CF-Connecting-IP` rate limiting, directory-per-user SQLite WAL pools, private Cloudflare R2 [`R2MediaStore`](src/lib/media-store.ts) (`128 MB` RAM LRU + local disk cache), correlated `tr_*` trace IDs, scrubbed daily JSONL logs, and optional single-node OpenSearch shipping. |

---

## System Architecture

```mermaid
flowchart LR
  Client["Browser / Mobile PWA (Dark & Light UI)"] --> Tunnel["Cloudflare Tunnel (cloudflared)"]
  Tunnel --> Web["Heimdall Web (Next.js 15 + React 19)"]

  subgraph AppHost["Self-Hosted Runtime (Zero-.env)"]
    Web --> AuthDB["System Auth (data/system/users.db)"]
    Web --> TenantDB["Per-Tenant SQLite WAL (data/users/slug/)"]
    Web --> LRU["MediaStore (128 MB RAM LRU + Disk Cache)"]
    Web -->|"heimdall_internal"| Worker["CV Enrichment Worker (FastAPI + ONNX)"]
  end

  LRU <--> R2[("Cloudflare R2 Private Bucket")]
  Web --> Weather["Open-Meteo Hourly API"]
  Web --> Imgen["CLIProxyAPI / Gemini Direct / Antigravity Bridge"]
  Web -.->|"Optional _bulk"| OS["OpenSearch 2.18.0 + Dashboards"]
```

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Web Application** | Next.js `15.1.6` (App Router, `standalone` output), React `19.0.0`, Tailwind CSS `v4.0.0`, TypeScript `5.7.2`, Zod `3.24.1` |
| **Persistence & Media** | Node `22+` built-in `node:sqlite` (`DatabaseSync`, WAL mode, zero external ORM), `@aws-sdk/client-s3` (`R2MediaStore` + `128 MB` RAM LRU + disk tier) |
| **CV Enrichment Sidecar** | Python FastAPI + Uvicorn, `rembg` (`isnet-general-use` ONNX Runtime), Pillow, NumPy, SciPy, scikit-learn (3-cluster OKLCH K-Means) |
| **AI, Weather & Telemetry** | Open-Meteo Forecast API, `@google/genai`, `CLIProxyAPI`, Antigravity `ConversationService`, OpenSearch `2.18.0` |
| **Infra & Delivery** | Docker Compose (`1024m` app + `1792m` worker + `192m` `cloudflared` profile), OpenTofu (Cloudflare DNS/Tunnel/Rulesets/R2), Ansible Vault, GitHub Actions (`GHCR`), Lima + `act` UAT |

---

## Quick Start

### 1. Local Development (`Node 22+`)

Node `22+` is required for native `node:sqlite`.

```bash
npm install
npm run dev
# Open http://localhost:3000
```

To test the production bundle locally:

```bash
npm run build
npm run start
```

> **Offline Build Note:** `npm run build` requires no outbound font download during compilation because Google Fonts CSS is loaded via standard `<link>` tags in [`src/app/layout.tsx`](src/app/layout.tsx).

To run the optional Python CV enrichment sidecar locally outside Docker:

```bash
cd services/enrichment-worker
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8090
```

### 2. Self-Hosted Stack via Docker Compose

[`docker-compose.yml`](docker-compose.yml) builds and networks both **`heimdall`** (`127.0.0.1:3000`) and **`enrichment-worker`** (on `heimdall_internal`), mounting `./data:/app/data` and `./data/models:/app/models`:

```bash
docker compose up -d --build
```

The container sets `DOCKER_BUILD=1` at build time (enabling Next.js `standalone` output) and `DOCKER_CONTAINER=1` at runtime (automatically routing `127.0.0.1` / `localhost` gateway and OpenSearch targets to `host.docker.internal`).

### 3. Mobile PWA ("Add to Home Screen")

1. Open your Heimdall URL (e.g., `https://heimdall.toesk.uk` or your own reverse-proxied / Tailscale Serve host) in Safari on iOS or Chrome on Android.
2. Select **Add to Home Screen** to launch Heimdall as a standalone portrait PWA ([`public/manifest.json`](public/manifest.json)) with responsive telemetry controls down to `320px`.

### 4. Optional Single-Node OpenSearch Stack

Run centralized log indexing and dashboards via [`infra/opensearch/`](infra/opensearch/README.md):

```bash
cd infra/opensearch
docker compose up -d
```

Then open **Heimdall -> `[CFG]` -> Observability & OpenSearch**, enable shipping, run **Test & Init Template** (`heimdall-logs-template` with `number_of_replicas: 0`), and click **Backfill Local -> OpenSearch**.

---

## Production VPS, IaC & Local UAT

Heimdall runs in production at **`heimdall.toesk.uk`** (with isolated UAT parity at **`uat-heimdall.toesk.uk`**) on a **4 GB RAM Linux VPS** using [`docker-compose.prod.yml`](docker-compose.prod.yml) and zero `.env` files — all inbound web ports stay closed behind Cloudflare Tunnel (`cloudflared`), and `CLIProxyAPI` fails over to `gemini_direct` at runtime with no container rebuild.

Common operations are wrapped in [`Makefile`](Makefile):

| Target | Purpose |
| :--- | :--- |
| `make tf-plan` / `make tf-apply` | Preview and apply Cloudflare Tunnel, DNS, Cache/WAF Rulesets, and R2 lifecycle via OpenTofu |
| `make bootstrap` | Full 4 GB VPS convergence via Ansible Vault (swap, `ufw`, Docker, `CLIProxyAPI`, R2 hydrate, ONNX warmup) |
| `make deploy` | Fast release rollout (`<20s`: R2 SQLite checkpoint, `GHCR` pull, container swap, 3-point health gate) |
| `make rollback TAG=sha-XXXXXXX` | Roll back container release and optionally restore dated daily state from R2 (`FROM_DAILY=YYYY-MM-DD`) |
| `make r2-sync` / `make r2-list-daily` | Snapshot multi-tenant SQLite WAL DBs and state to `r2:heimdall/live/` and `backups/daily/` |
| `make uat-up` / `make uat` / `make uat-fast` | Run full local GitHub Actions parity via `nektos/act` against a Lima Ubuntu VM + local `:5050` registry |

See the full runbook in [`docs/VPS_DEPLOYMENT.md`](docs/VPS_DEPLOYMENT.md).

---

## Zero-`.env` Configuration, Layout & Verification

Runtime behavior and credentials are stored in structured JSON and SQLite files under `./data/` instead of `.env` files, allowing live tuning from `/admin` and the **`[CFG]`** tab:

- **`./data/system/global_config.json`**: Instance-wide `mediaStore` (`r2` / `local`), auth rate limits & session TTL, `enrichment` worker URL & ONNX idle unload timeout, feature policies, OpenSearch shipper settings, and shared `imageGen` gateway defaults.
- **`./data/system/secrets.local.json`**: Server secrets (`sessionSecret`, R2 credentials, `cliProxyApiKey`, `geminiApiKey`, OpenSearch auth). Structured logging ([`src/lib/logger.ts`](src/lib/logger.ts)) scrubs matching secret values before persistence or shipping.
- **`./data/system/users.db`**: Multi-tenant user accounts, active sessions, single-use invite tokens, and atomic CAS render quota ledger.
- **`./data/users/<slug>/`**: Isolated per-user `wardrobe.db`, `config.json`, `seed_catalog.json`, `bake_queue.json`, `enrichment_jobs.json`, `retag_queue.json`, `antigravity_jobs.json`, and local media/cache directories.

<details>
<summary><strong>Repository Layout</strong> (click to expand)</summary>

```text
heimdall/
├── Dockerfile                      # Multi-stage Node 22 Bookworm Slim standalone image
├── docker-compose.yml              # Self-hosted web + internal enrichment-worker stack
├── docker-compose.prod.yml         # 4 GB VPS memory caps + cloudflared edge overlay
├── Makefile                        # OpenTofu, Ansible Vault, R2 sync & Lima UAT targets
├── package.json                    # Next.js 15.1.6 scripts (NODE_OPTIONS='--no-warnings')
├── public/                         # PWA manifest, icons, and studio placeholder cutouts
├── deploy/templates/               # Production global_config, secrets & cloudflared templates
├── docs/                           # Architecture, LLD, enrichment/tenancy, VPS runbook & assets
├── services/
│   └── enrichment-worker/          # CPU-only FastAPI + ONNX rembg + OKLab + triptych slicer
├── infra/
│   ├── terraform/                  # Cloudflare Tunnel, DNS, Cache/WAF rulesets & R2 lifecycle
│   ├── ansible/                    # AES-256 Vault playbooks (site, deploy, rollback)
│   ├── uat/                        # Lima Ubuntu VM + local OCI registry + act CI parity
│   └── opensearch/                 # Standalone OpenSearch 2.18.0 + Dashboards Compose stack
├── scripts/                        # R2 backup/hydrate/sync, multi-user migration & verify gates
└── src/
    ├── middleware.ts               # Session & Cloudflare Access edge gate
    ├── app/
    │   ├── layout.tsx              # PWA metadata, Google Fonts <link>, dark/light theme init
    │   ├── tokens.css              # Graphic Realism CSS tokens (Obsidian Dark & Clinical Polymer)
    │   ├── page.tsx                # Main SPA shell (Today, 5-Day, Laundry, Closet, Queues, Config)
    │   ├── admin/page.tsx          # Multi-tenant admin governance & invite minting console
    │   ├── login/page.tsx          # Session sign-in gate
    │   ├── invite/[code]/page.tsx  # Single-use tenant onboarding & style-pack selector
    │   └── api/                    # 15 route handlers (state, actions, auth, admin, enrichment,
    │                               # triptych, media, upload, profile/photo, logs)
    ├── components/                 # 15 modular UI views, deck cycler, calibrator & queues
    └── lib/                        # 24 domain modules (OKLCH engine, style-packs, media-store,
                                    # auth, db, triptych-baker, garment-tagger, retag-queue, etc.)
```

</details>

### Verification Scripts

Run the verification suite against isolated temporary state without touching live `./data/`:

```bash
npx tsc --noEmit                                # TypeScript strict check
node scripts/verify-style-packs.mjs             # Polymorphic menswear/womenswear/unisex physics
node scripts/verify-parity.mjs                  # Zero-deviation Top-75 ranking parity
node scripts/verify-multitenant.mjs             # Auth, tenant isolation, R2/local MediaStore & ETag
node scripts/verify-enrichment.mjs              # Onboarding enrichment & VLM tagging pipeline
node scripts/verify-triptych.mjs                # Submodular triptych selector, slicer & CAS credits
pytest services/enrichment-worker/test_worker.py # Python CV worker unit & API tests
```

---

## Documentation Suite

| Document | Scope |
| :--- | :--- |
| [High-Level System Design (`HLD`)](docs/HIGH_LEVEL_DESIGN.md) | System boundaries, container topology, ranking/imgen/calibration sequences, and security model. |
| [Low-Level Design (`LLD`)](docs/LOW_LEVEL_DESIGN.md) | Domain class diagrams, SQLite schema, laundry state machine, exact OKLCH scoring math, and REST API reference. |
| [Photo Enrichment & Multi-User Plan](docs/MULTI_USER_AND_ENRICHMENT_PLAN.md) | Architecture blueprint for the ONNX enrichment sidecar, triptych baker, R2 `MediaStore`, and multi-tenant isolation. |
| [Production VPS Runbook](docs/VPS_DEPLOYMENT.md) | Zero-`.env` 4 GB VPS bootstrap, Cloudflare Tunnel + Edge Rulesets, `CLIProxyAPI`, and R2 backup/restore runbook. |
| [Roadmap & Engineering Backlog](docs/ROADMAP_AND_BACKLOG.md) | Delivered milestones (`v1.0`–`v2.2`) and prioritized forward engineering backlog (`HD-001`–`HD-029`). |
| [Shared OpenSearch Setup Guide](infra/opensearch/README.md) | Standalone single-node OpenSearch `2.18.0` + Dashboards setup and index template bootstrap. |

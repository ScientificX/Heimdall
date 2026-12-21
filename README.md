<div align="center">

<img src="public/icon.svg" alt="Heimdall Emblem" width="76" />

# HEIMDALL

**Self-Hosted Multi-Tenant Wardrobe Intelligence, Visual Lookbook Studio & Styling OS**

[![Next.js 15](https://img.shields.io/badge/Next.js-15.1.6-090A0D?style=flat-square&logo=nextdotjs&logoColor=C8FF00)](https://nextjs.org/)
[![React 19](https://img.shields.io/badge/React-19.0-090A0D?style=flat-square&logo=react&logoColor=C8FF00)](https://react.dev/)
[![TypeScript 5.7](https://img.shields.io/badge/TypeScript-5.7-090A0D?style=flat-square&logo=typescript&logoColor=C8FF00)](https://www.typescriptlang.org/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-node%3Asqlite%20WAL-090A0D?style=flat-square&logo=sqlite&logoColor=C8FF00)](https://nodejs.org/)
[![Enrichment Worker](https://img.shields.io/badge/CV%20Sidecar-FastAPI%20%2B%20ONNX-090A0D?style=flat-square&logo=fastapi&logoColor=C8FF00)](services/enrichment-worker/app.py)
[![Cloudflare R2](https://img.shields.io/badge/MediaStore-Cloudflare%20R2-090A0D?style=flat-square&logo=cloudflare&logoColor=C8FF00)](src/lib/core/media-store.ts)
[![Docker Compose](https://img.shields.io/badge/Deploy-Docker%20%2B%20IaC-090A0D?style=flat-square&logo=docker&logoColor=C8FF00)](docker-compose.yml)

[Capabilities](#key-capabilities) · [Walkthrough](#see-it-in-action) · [Architecture](#system-architecture) · [Quick Start](#quick-start) · [VPS & IaC](#production-vps-iac--local-uat) · [Docs](#documentation-suite)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
  <img src="docs/assets/hero-dark.png" alt="Heimdall Spotlight Deck Full-Body Lookbook View" width="100%" />
</picture>

<sub>Tactile Graphic Realism UI — Anodized Chassis &amp; Liquid Gunmetal (Dark) and Archival Xerox &amp; Silver Mylar (Light), featuring stamped chrome rails, contact-sheet full-body lookbooks, and Tyvek cutout dossiers.</sub>

</div>

---

Heimdall is a self-hosted, multi-tenant wardrobe operating system that pairs a **100-point perceptual OKLCH styling engine** with **automated studio-cutout photo enrichment**, **5-day commute weather planning**, **30-second per-lane taste calibration**, and **dual-engine full-body lookbook rendering**. Every user tenant operates in an isolated directory backed by native `node:sqlite` WAL databases, private Cloudflare R2 media storage, and zero-`.env` configuration.

---

## See It in Action

<div align="center">

<img src="docs/assets/demo.gif" alt="Heimdall Interactive Walkthrough — Cold Boot Sequence, Spotlight Deck, Mode Switching, 5-Day Planner, Closet & Light Theme" width="100%" />

<sub>Cold-boot hardware sequence (<code>STAGE 02 → 04</code>) snapping into Look #1, full-body deck cycling, Sharp Tailoring mode re-ranking, 5-Day Weather Matrix, Tyvek Studio Cutout Closet, and instant Light Mode toggle.</sub>

</div>

<br />

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/boot-loader.gif"><img src="docs/assets/boot-loader.gif" alt="Heimdall Cold-Boot Hardware Chassis Animation" width="100%" /></a>
      <br />
      <sub><strong>Cold-Boot Hardware Chassis</strong> — Tier 1 <a href="src/components/ui/HeimdallLoader.tsx"><code>HeimdallBootChassis</code></a> (<a href="src/app/loading.tsx"><code>loading.tsx</code></a>) with stepped Acid Volt scanline, cyan sprocket rail, Tyvek row indexer, and live <code>02 → 04</code> telemetry stages.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/view-planner.png"><img src="docs/assets/view-planner.png" alt="5-Day Weather Matrix" width="100%" /></a>
      <br />
      <sub><strong>5-Day Weather Matrix &amp; Trip Packer</strong> — Non-repeating daily full-body lookbooks &amp; Tyvek flat-lay matrices scored against commute weather.</sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="68%" valign="top">
      <a href="docs/assets/view-closet.png"><img src="docs/assets/view-closet.png" alt="Tyvek Studio Wardrobe Cutout Catalog" width="100%" /></a>
      <br />
      <sub><strong>Tyvek Studio Cutout Closet &amp; Enrichment</strong> — Transparent ONNX cutouts, OKLCH swatches, Vision Re-Tag Queue, and purchase unlock simulator.</sub>
    </td>
    <td width="32%" valign="top">
      <a href="docs/assets/view-mobile.png"><img src="docs/assets/view-mobile.png" alt="Mobile Portrait PWA (Archival Xerox Light)" width="100%" /></a>
      <br />
      <sub><strong>Mobile PWA (Archival Xerox Light)</strong> — Standalone portrait layout optimized down to 320px viewports.</sub>
    </td>
  </tr>
</table>

---

## Key Capabilities

| Area | What Heimdall Ships (`v2.2`) |
| :--- | :--- |
| **100-Pt OKLCH Engine & Style Packs** | Scores outfits across perceptual OKLCH contrast (`ΔL`, `ΔE`), pattern scale, 3-slice commute weather (morning, heated indoor office, evening return), silhouette/collar physics, rotation freshness, and learned garment affinity. Polymorphic [`style-packs.ts`](src/lib/styling/style-packs.ts) supports **`menswear`**, **`womenswear`**, and **`unisex`** closets (including 1-piece `dress_jumpsuit`, `skirt`, monochrome texture bonuses, and sleeveless layering). |
| **Spotlight 75-Look Deck & Per-Lane Calibration** | Switch between curated **Top-5** picks and a **75-look interactive deck** with visual slot swaps, garment pinning, vibe filtering, shortlist comparisons, and browser History API URL state. Decoupled **30-second Bradley-Terry A/B duels** tune four independent style lanes (`office_smart`, `sharp_tailoring`, `evening_drinks`, `casual_weekend`) plus `high_low_audit`, with transactional per-lane rollback. |
| **CPU-Only Photo Enrichment Sidecar** | FastAPI CV worker ([`services/enrichment-worker/`](services/enrichment-worker/app.py)) converts bulk ZIPs or single uploads into EXIF-normalized `3×3` contact sheets, generates `800×960` transparent WebP studio cutouts via `rembg` (`isnet-general-use` ONNX with automatic idle model unload + OKLab border matte fallback), extracts 3-cluster OKLCH swatches, feeds the VLM tagger + **Vision Re-Tag Queue**, and presents an interactive Review Grid before SQLite commit. |
| **Starter Triptych Baker & Dual-Engine Lookbooks** | New closets unlock full-body lookbooks in batches of 3 via Submodular MMU selection, card-first direct garment references at `2K` (with per-panel fallback boards), and a 3-tier CV seam slicer (`720×1280` WebP) governed by an idempotent TCC render-credit ledger (`users.db:render_credit_reservations`, commit proof in `wardrobe.db:committed_reservations`, `1` credit = `3` lookbooks, crash-safe settlement). Bake-queue 3-up packing prefers homogeneous `office_smart` / `sharp_tailoring` / `zero_iron_rush` trios before cross-mode leftovers (evening and daylight are never mixed). Renders route via **`CLIProxyAPI`**, live **`gemini_direct`** failover, personal **BYOK** keys, or the zero-cost **Antigravity Bridge** file-drop pipeline. Every render-complete notification now offers **View all N rendered**, opening a portal-independent **Just Rendered** view ([`JustRenderedView.tsx`](src/components/ui/JustRenderedView.tsx)) backed by `GET /api/jobs/[id]/rendered`. |
| **Nightly Scheduler & 06:00 Pre-Render (HD-001 / HD-038)** | A single in-process 60 s scheduler (started by `src/instrumentation.ts` / `GET /api/state`) checks each tenant's local time against `integrations.nightlyPreRenderTime` and atomically claims the day in `users.db:nightly_scheduler_state`. Under the credit-based `dailyAutoRenderCap` (`render_usage.shared_count`) and policy gates, it scores the top unphotographed look for `office_smart`, `sharp_tailoring`, and `zero_iron_rush`; an eligible gateway trio is staged into `bake_queue` and dispatched as one 3-up `bake_queue.flush` (1 credit for 3 looks), while ineligible, partial, or Antigravity runs use the existing async `direct_render_outfit` singles. Every run emits correlated `scheduler.nightly_render` events with `traceId`; Settings exposes the time field and last successful run. |
| **5-Day Planner, Trip Packer & Laundry Hub** | Builds non-repeating 5-day weather rotations, compiles minimal carry-on trip capsules, diagnoses "orphan" wardrobe bottlenecks, tracks realized/projected Cost-Per-Wear (`CPW`), previews prospective purchases, and automates timed `airing_rest` / `hang_drying` transitions from per-category care budgets. |
| **Tactile Graphic Realism UI, Mobile Field Edition & 4-Tier Loader** | Designed around [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md): `0px` orthogonal corners, `0ms` mechanical state snaps, Archival Xerox Light default + Anodized Dark mode, stamped chrome cap rails, Tyvek cutouts, a dedicated `<768px` **Mobile Field Edition** (`100dvh` zero-scroll Contact-Sheet Stage, pull-up Tyvek Dossier sheet with live in-place `[SWAP]`, 4-tab `TODAY`/`PLAN`/`CARE`/`CLOSET` nav + `SYS` drawer), and a 4-tier loader system ([`HeimdallLoader.tsx`](src/components/ui/HeimdallLoader.tsx): `HeimdallBootChassis`, `HeimdallSyncRail`, `HeimdallModuleLoader`, `HeimdallFrameScanner`, and bottom-right `CompletionTicket` dock). |
| **Multi-Tenant Security, R2 `MediaStore` & Telemetry** | Fail-closed `runWithTenant` isolation (`__legacy__` fallback removed), invite-only auth (`/login`, `/invite/[code]`, `/admin`) with `scryptSync`, `HttpOnly`/`Secure` cookies, strict `/api/media` allowlist & magic-byte validation, non-root container + default-deny `.dockerignore`, prompt-hardened zero-shell Antigravity ingestion ([`security.ts`](src/lib/antigravity/security.ts), [`save-baked-lookbook.mjs`](scripts/runtime/save-baked-lookbook.mjs)), private R2 [`R2MediaStore`](src/lib/core/media-store.ts) (`128 MB` RAM LRU + disk cache), `tr_*` trace IDs, scrubbed daily JSONL, and optional OpenSearch shipping. |

---

## System Architecture

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-dark.svg" alt="Heimdall v2.2 System Architecture and Deployment Topology — Browser and Mobile PWA clients, Cloudflare Edge, UFW zero-ingress boundary, cloudflared, Next.js 15 Heimdall container with fail-closed AsyncLocalStorage tenancy and 5-pool SQLite job scheduler, air-gapped FastAPI ONNX enrichment worker, zero-.env ./data persistence, host CLIProxyAPI, Gemini Direct failover, Antigravity Bridge, Open-Meteo, Cloudflare R2, and optional OpenSearch" width="100%" />
</picture>

<sub>Zero-ingress 4 GB VPS topology with strict network isolation (<code>heimdall_edge</code> + air-gapped <code>heimdall_internal</code>), fail-closed <code>runWithTenant</code> multi-tenancy, zero-<code>.env</code> <code>./data</code> state, and runtime-switchable AI/VLM gateways. Regenerate both themes with <code>node scripts/tools/generate-architecture-diagram.mjs</code>.</sub>

</div>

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

> **Tenant initialization:** Heimdall is fail-closed multi-tenant and has no blank-slate signup or setup endpoint: a fresh checkout with an empty `./data` has no user accounts and authenticated requests return `401`. Local development needs an initialized `./data/system/users.db` and tenant directory — hydrate one from R2, or migrate existing pre-v2.2 `./data` with `node scripts/migrations/migrate-to-multiuser.mjs --data-dir ./data --skip-r2-sync --admin-password <at-least-8-chars>`. Never run that migration against an R2-backed deployment without `--skip-r2-sync`.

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

The worker also mounts `./data/system:/app/config:ro` for its system-level configuration; tenant data stays in `./data/users/<slug>/`, and tenant BYOK keys live in that tenant's `secrets.local.json`.

### 3. Mobile PWA ("Add to Home Screen")

1. Open your Heimdall URL (e.g., `https://heimdall.toesk.uk` or your own reverse-proxied / Tailscale Serve host) in Safari on iOS or Chrome on Android.
2. Select **Add to Home Screen** to launch Heimdall as a standalone portrait PWA ([`public/manifest.json`](public/manifest.json)) with responsive telemetry controls down to `320px`.
3. Below `768px`, Heimdall mounts the **Mobile Field Edition** ([`MobileWorkspace.tsx`](src/components/mobile/shell/MobileWorkspace.tsx)): a single-row `44px` command bar (`HEIMDALL` + Occasion/Weather triggers + **`SYS ≡`** pipelines drawer), a zero-scroll `100dvh` **Contact-Sheet Stage** unifying Top-5 and the 75-look board (`[DOSSIER · N]` | **`WEAR TODAY ->`** | **`BRIEF`**), a pull-up `.stock-tyvek` **Outfit Dossier** with live in-place `[SWAP]`, and a 4-cell daily bottom matrix (**`TODAY`**, **`PLAN`**, **`CARE`**, **`CLOSET`**) with full notch/home-indicator safe-area insets and `DialogSurface` focus/scroll locking. Desktop (`>=768px`) keeps the full 5-tab Atelier layout untouched.
4. Optional layout regression check (needs a running server on an isolated `HEIMDALL_DATA_DIR` copy and a session cookie): `node scripts/verify/mobile-layout.mjs --cookie heimdall_session=<token>` — or wrap it as `npm run test:mobile -- --cookie heimdall_session=<token>`. It emulates 320×568 and 390×844 through Chrome DevTools (`npm test` itself stays browser-free).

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
| `make rollback TAG=sha-XXXXXXX` | Roll back container release (`ENV=prod\|uat`) and optionally restore dated daily state from R2 (`FROM_DAILY=YYYY-MM-DD`) |
| `make r2-sync` / `make r2-list-daily` | Snapshot multi-tenant SQLite WAL DBs and state to `r2:heimdall/live/` and `backups/daily/` |
| `make uat-up` / `make uat` / `make uat-fast` | Run bare-machine `act` CI/CD parity or parallel content-addressed fast UAT rollout against Lima VM + `:5050` registry |
| `make uat-logs` / `make uat-ssh` | Stream UAT container logs (`SVC=`, `TAIL=`) or open an interactive SSH shell into `heimdall-uat` |
| `make uat-prune` / `make uat-rollback TAG=...` | Prune stale VM/`:5050` registry images (+ GC) or roll back UAT containers (`FROM_DAILY=` supported) |
| `make uat-hook-install` | Install opt-in `main`-only pre-push git hook ([`scripts/git-hooks/pre-push`](scripts/git-hooks/pre-push)) with commit-locked `make uat` memoization |

See the full runbook in [`docs/VPS_DEPLOYMENT.md`](docs/VPS_DEPLOYMENT.md).

---

## Zero-`.env` Configuration, Layout & Verification

Runtime behavior and credentials are stored in structured JSON and SQLite files under `./data/` instead of `.env` files, allowing live tuning from `/admin` and the **`[CFG]`** tab:

- **`./data/system/global_config.json`**: Instance-wide `mediaStore` (`r2` / `local`), auth rate limits & session TTL, `enrichment` worker URL & ONNX idle unload timeout, feature policies, OpenSearch shipper settings, and shared `imageGen` gateway defaults.
- **`./data/system/secrets.local.json`**: Server secrets (`sessionSecret`, R2 credentials, `cliProxyApiKey`, `geminiApiKey`, OpenSearch auth). Structured logging ([`src/lib/observability/logger.ts`](src/lib/observability/logger.ts)) scrubs matching secret values before persistence or shipping.
- **`./data/system/users.db`**: Multi-tenant user accounts, active sessions, single-use invite tokens, the render-credit TCC ledger (`render_credit_reservations` + `render_usage`), and the nightly scheduler's per-user local-date claim/status (`nightly_scheduler_state`).
- **`./data/users/<slug>/`**: Isolated per-user `wardrobe.db` (including `bake_queue`, `enrichment_batches`, `retag_queue`, `committed_reservations`), `config.json`, optional tenant `secrets.local.json` (BYOK keys), `seed_catalog.json`, and local media/cache directories. Legacy JSON queue files are read once during migration and renamed `*.migrated`; a pre-HD-038 `scheduler_state.json` is imported into `users.db` and similarly renamed `scheduler_state.json.migrated`.

<details>
<summary><strong>Repository Layout</strong> (click to expand)</summary>

```text
heimdall/
├── AGENTS.md                       # Engineering invariants, UI rules & verification commands
├── findings.md                     # Codebase audit & prioritized hardening backlog
├── Dockerfile                      # Multi-stage Node 22 Bookworm Slim standalone image
├── .dockerignore                   # Default-deny Docker build context allowlist
├── docker-compose.yml              # Self-hosted web + internal enrichment-worker stack
├── docker-compose.prod.yml         # 4 GB VPS memory caps + cloudflared edge overlay
├── Makefile                        # OpenTofu, Ansible Vault, R2 sync & Lima UAT targets
├── package.json                    # Next.js 15.1.6 scripts (NODE_OPTIONS='--no-warnings')
├── public/                         # PWA manifest, icons, and studio placeholder cutouts
├── docs/                           # Architecture, Design System, LLD, enrichment, VPS runbook & assets
├── infra/
│   ├── templates/                  # Production global_config, secrets & cloudflared templates
│   ├── terraform/                  # Cloudflare Tunnel, DNS, Cache/WAF rulesets & R2 lifecycle
│   ├── ansible/                    # AES-256 Vault playbooks (site, deploy, rollback)
│   ├── uat/                        # Lima Ubuntu VM + local OCI registry + act CI parity
│   └── opensearch/                 # Standalone OpenSearch 2.18.0 + Dashboards Compose stack
├── services/
│   └── enrichment-worker/          # FastAPI CV worker: app.py, worker/{config,onnx_manager,imaging,color,segment,triptych},
│                                   # pipeline.py facade, tests/test_worker.py
├── scripts/
│   ├── ops/                        # R2 backup/restore/sync/hydrate shell scripts
│   ├── runtime/                    # save-baked-lookbook.mjs
│   ├── migrations/                 # migrate-to-multiuser.mjs
│   ├── tools/                      # run-tests, image-context-hash, architecture diagram generator
│   ├── verify/                     # style-packs, antigravity-security, job-queue + lib/compile-ts.mjs
│   │   └── e2e/                    # parity, multitenant, enrichment & triptych suites
│   └── git-hooks/pre-push
└── src/
    ├── middleware.ts               # Page-only session-cookie gate (API auth lives in route handlers)
    ├── instrumentation.ts          # Node boot -> jobs/bootstrap (queue handlers + 60s night scheduler)
    ├── app/
    │   ├── layout.tsx              # PWA metadata, Google Fonts <link>, light-default theme init
    │   ├── loading.tsx             # App Router Suspense fallback -> HeimdallBootChassis
    │   ├── page.tsx                # Main SPA shell (Today, 5-Day, Laundry, Closet, Queues, Config)
    │   ├── admin/page.tsx          # Multi-tenant admin governance & invite minting console
    │   ├── login/page.tsx          # Session sign-in gate
    │   ├── invite/[code]/page.tsx  # Single-use tenant onboarding & style-pack selector
    │   └── api/                    # 18 route handlers (state, actions, auth, admin, enrichment,
    │                               # triptych, media, upload, profile/photo, logs, jobs, rendered)
    ├── styles/{globals,tokens}.css # Design tokens & Tailwind entry
    ├── types/                      # Type-only domain contracts (barrel index.ts)
    ├── shared/                     # Isomorphic pure TS (color-oklch, url-router, taste-lanes, media-url, ...)
    ├── hooks/                      # Client hooks (useWorkspaceOrchestrator, useAtelierRouter, useJobsPoller, useClosetController, useTripPlanner)
    ├── components/{ui,today,planner,laundry,closet,queues,taste,settings,admin,workspace/tabs}/  # Desktop/shared views
    ├── components/mobile/{shell,today/{stage,dossier,sheets},plan,care,closet}/  # <768px Field Edition domain sub-folders
    └── lib/{core/auth,db/repo,observability,styling,lookbook,antigravity,enrichment,jobs/{queue,handlers},actions}/ # Server/domain only; acyclic
```

</details>

### Verification Scripts

The automated unit, API, and invariant suites use isolated temporary state and never touch live `./data/`:

```bash
npm run typecheck                                # TypeScript strict check (includes .tsx)
npm test                                         # node:test unit/API/invariant suites
npm run test:verify                              # style-pack, antigravity-security & job-queue checks
npm run test:all                                 # full Node verification gate
DISABLE_ONNX=1 PYTHONPATH=services/enrichment-worker pytest -v services/enrichment-worker/tests/test_worker.py
```

The live `./data`-backed E2E suites in `scripts/verify/e2e/` (`parity.mjs`, `multitenant.mjs`, `enrichment.mjs`, `triptych.mjs`) are separate from those isolated gates: they read local state, require a production build for the server-backed cases, and the last two need the Python worker environment. See [AGENTS.md](AGENTS.md#4-development--verification-commands) for the exact commands and prerequisites.

---

## Documentation Suite

| Document | Scope |
| :--- | :--- |
| [Design System (`Tactile Graphic Realism`)](docs/DESIGN_SYSTEM.md) | Visual invariants, 4-layer material budget, `tokens.css` rules, and 4-tier `HeimdallLoader` contract. |
| [High-Level System Design (`HLD`)](docs/HIGH_LEVEL_DESIGN.md) | System boundaries, container topology, ranking/imgen/calibration sequences, and security model. |
| [Low-Level Design (`LLD`)](docs/LOW_LEVEL_DESIGN.md) | Domain class diagrams, SQLite schema, laundry state machine, exact OKLCH scoring math, and REST API reference. |
| [Photo Enrichment & Multi-User Plan](docs/MULTI_USER_AND_ENRICHMENT_PLAN.md) | Architecture blueprint for the ONNX enrichment sidecar, triptych baker, R2 `MediaStore`, and multi-tenant isolation. |
| [Production VPS Runbook](docs/VPS_DEPLOYMENT.md) | Zero-`.env` 4 GB VPS bootstrap, Cloudflare Tunnel + Edge Rulesets, `CLIProxyAPI`, and R2 backup/restore runbook. |
| [Roadmap & Engineering Backlog](docs/ROADMAP_AND_BACKLOG.md) | Delivered milestones (`v1.0`–`v2.2`) and prioritized forward engineering backlog (`HD-001`–`HD-048`). |
| [Engineering & Agent Guide](AGENTS.md) | Runtime architecture invariants, security guardrails, UI rules, and verification commands. |
| [Codebase Audit & Findings](findings.md) | Local-only (gitignored) engineering audit across web app, CV worker, and IaC with tracked fixes. |
| [Shared OpenSearch Setup Guide](infra/opensearch/README.md) | Standalone single-node OpenSearch `2.18.0` + Dashboards setup and index template bootstrap. |

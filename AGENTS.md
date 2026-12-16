# AGENTS.md — Heimdall Engineering & Agent Guide

Heimdall is a self-hosted, multi-tenant wardrobe intelligence, visual lookbook studio, and styling OS (v2.2 shipped). It pairs a 100-point perceptual OKLCH styling engine with a CPU-only Python CV enrichment sidecar, 5-day commute weather & trip planning, per-lane Bradley-Terry taste calibration, and dual-engine full-body lookbook rendering.

For deep design specifications, read:

- `docs/HIGH_LEVEL_DESIGN.md` — topology, sequences, security model
- `docs/LOW_LEVEL_DESIGN.md` — schemas, scoring math, laundry state machine, API reference
- `docs/DESIGN_SYSTEM.md` — Tactile Graphic Realism UI spec, 4-layer material budget, `tokens.css` primitives & `[H-22]` `@layer` rules
- `docs/MULTI_USER_AND_ENRICHMENT_PLAN.md` — tenancy, R2 MediaStore, enrichment & triptych blueprint
- `docs/VPS_DEPLOYMENT.md` — 4 GB VPS bootstrap, Cloudflare Tunnel, OpenTofu/Ansible, R2 backups
- `docs/ROADMAP_AND_BACKLOG.md` — shipped releases (v1.0–v1.5, v2.1–v2.2) & forward backlog (HD-001–HD-029)
- `findings.md` — full codebase audit & escalated security/reliability/infra backlog

## 1. Tech Stack & Runtime Requirements

- **Web App:** Next.js 15.1.6 (App Router, standalone when `DOCKER_BUILD=1`), React 19.0.0, TypeScript 5.7.2 (`strict: true`), Tailwind CSS v4.0.0, Zod 3.24.1, `@aws-sdk/client-s3`, `@google/genai`, `lucide-react`.
- **Node & Database:** Node 22+ required for built-in `node:sqlite` (`DatabaseSync`, WAL mode, zero external ORM). `package.json` runs scripts with `NODE_OPTIONS='--no-warnings'` to suppress the SQLite experimental warning.
- **CV Sidecar (`services/enrichment-worker/`):** Python 3.11, FastAPI + Uvicorn (`--workers 1`), `rembg` (`isnet-general-use` ONNX + OKLab fallback), Pillow, NumPy, SciPy, scikit-learn (3-cluster OKLCH K-Means).
- **Infra & Delivery:** Docker Compose (`1024m` web + `1792m` worker + `192m` `cloudflared` in prod), OpenTofu ~1.10.0 (Cloudflare Tunnel/DNS/Rulesets/R2 lifecycle), Ansible + AES-256 Vault, GitHub Actions (GHCR), local Lima + `nektos/act` UAT (`:5050` registry), optional OpenSearch 2.18.0.

## 2. Repository Map

```text
src/
├── middleware.ts                 # Session cookie (`heimdall_session`) + CF Access header gate
├── app/
│   ├── layout.tsx                # PWA metadata, Google Fonts <link>, dark/light init script
│   ├── globals.css & tokens.css  # Graphic Realism tokens (Light default + Dark chassis)
│   ├── loading.tsx               # App Router Suspense fallback -> HeimdallBootChassis
│   ├── page.tsx                  # Main SPA shell (~2.4k LOC: Today, 5-Day, Laundry, Closet, Queues, Config)
│   ├── admin/page.tsx            # Multi-tenant admin console (~1.8k LOC)
│   ├── login/page.tsx            # Session login gate
│   ├── invite/[code]/page.tsx    # Single-use invite onboarding & style-pack selector
│   └── api/                      # 15 route handlers:
│       ├── state/route.ts        # GET full or ?slim=1 ranked state + 5-day forecast + caches
│       ├── actions/route.ts      # POST ~28 domain/render/calibration/config actions (~1.5k LOC)
│       ├── admin/route.ts        # GET/POST admin governance, invites, global policies & security
│       ├── auth/                 # login, logout, me, change-password, invite-info, redeem-invite
│       ├── media/[...slug]/      # Authenticated tenant-scoped media streaming (ETag + private cache)
│       ├── upload/route.ts       # Single garment upload (magic-byte validated)
│       ├── enrichment/route.ts   # Bulk ZIP/multi-photo enrichment jobs & Vision Re-Tag Queue
│       ├── triptych/route.ts     # 3-up starter lookbook baker & bake-queue triplet jobs
│       ├── profile/photo/        # Tenant likeness reference photo upload/delete
│       └── logs/route.ts         # Scoped JSONL + OpenSearch log viewer & probe/backfill
├── components/                   # 16 client views; largest: ClosetAndSimulator (~2.3k), ControlPlaneView (~1.6k)
│   └── HeimdallLoader.tsx        # 4-tier loading architecture + bottom-right CompletionTicket dock
└── lib/                          # 25 domain modules (~17.8k LOC):
    ├── tenant-context.ts         # AsyncLocalStorage tenant binding (`runWithTenant`)
    ├── auth.ts                   # `system/users.db`, scryptSync, cookies, invites, rate limits, CAS quotas
    ├── config.ts                 # Zod-validated per-tenant `config.json` & `system/global_config.json`
    ├── db.ts                     # `TenantDbPool` (LRU max 16), `wardrobe.db` WAL, monotonic revisions
    ├── media-store.ts            # `R2MediaStore` (128 MB RAM LRU + disk cache) & `LocalDiskMediaStore`
    ├── engine.ts                 # 100-pt OKLCH scorer, Top-75 ranker, 5-day/trip planners, orphan/CPW analytics
    ├── style-packs.ts            # Polymorphic `menswear` | `womenswear` | `unisex` physics & bridge presets
    ├── garment-rules.ts          # Shared color/twin/suit/deltaE predicates
    ├── taste-calibrator.ts & taste-lanes.ts # Per-lane Bradley-Terry A/B duels & archive priors
    ├── screenshot-oklch.ts       # Client/server OKLCH extraction helpers
    ├── weather.ts                # 3-slice Open-Meteo commute forecast cache
    ├── lookbook-gen.ts           # Live gateway (`cli_proxy_api` / `gemini_direct`) & BYOK resolution
    ├── triptych-baker.ts         # Submodular MMU selector, recipe composer, seam slicer, CAS credit refund
    ├── bake-queue.ts             # Persistent lookbook bake queue (`bake_queue.json`)
    ├── antigravity-bridge.ts     # $0 Antigravity ConversationService worker bridge & drop ingestion
    ├── antigravity-security.ts   # Prompt sanitization, nonce delimiters, safe command builder
    ├── enrichment-client.ts, enrichment-jobs.ts, garment-tagger.ts, retag-queue.ts
    └── logger.ts, opensearch-sink.ts, url-router.ts, types.ts
services/enrichment-worker/       # FastAPI CV worker: /health, /admin/unload-model, /normalize-batch,
                                  # /segment-and-oklch, /slice-triptych, /compose-triptych-recipe
scripts/                          # verify-*.mjs, save-baked-lookbook.mjs, migrate-to-multiuser.mjs,
                                  # backup/restore/sync/hydrate-state-from-r2.sh, git-hooks/pre-push
infra/                            # terraform/ (OpenTofu), ansible/ (prod/uat/ci), uat/ (Lima+act), opensearch/
data/                             # Gitignored runtime state: system/, users/<slug>/, cache/media/, models/
```

## 3. Non-Negotiable Architecture & Security Invariants

- **Zero-`.env` Runtime Configuration:**
  - Do not introduce `.env` files for application or VPS configuration. All runtime settings and secrets live in `./data/system/global_config.json`, `./data/system/secrets.local.json`, `./data/users/<slug>/config.json`, and `./data/users/<slug>/secrets.local.json` (plus Ansible Vault for IaC).
  - Always honor `process.env.HEIMDALL_DATA_DIR` so tests and scripts stay isolated from live `./data/`.

- **Fail-Closed Multi-Tenancy:**
  - The legacy `__legacy__` single-user fallback was removed (`fdab52a`). `getDataDir()` and `getUserSecretsPath()` in `src/lib/config.ts` throw unless bound via `runWithTenant(auth.user, ...)` (`src/lib/tenant-context.ts`) or given an explicit `tenantSlug`.
  - Every authenticated route must call `requireAuthUser(req)` (or `requireAdminUser(req)`) and wrap all work inside `runWithTenant(auth.user, ...)`.
  - Every server-side cache (`todaySolveCache`, `weekPlanCache`, `analyticsCache`, weather caches) must include tenant identity + `getDbRevision()` + relevant config/input parameters in its key.

- **Strict Media Allowlist & Magic-Byte Validation:**
  - All media keys must pass `normalizeMediaRelPath()` (`src/lib/media-store.ts`), which restricts access to `garments/cards/`, `garments/cutouts/`, `garments/staging/`, `lookbooks/`, and `reference/` with raster extensions `.webp`, `.jpg`, `.jpeg`, `.png` only (never `.svg`).
  - `/api/media/[...slug]` must preserve `Cache-Control: private`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
  - Validate uploaded image bytes with `detectImageMagic()` before persisting.

- **SQLite WAL & Pool Discipline:**
  - Both `users.db` and per-tenant `wardrobe.db` use `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`.
  - `db.ts` manages an LRU pool (`MAX_OPEN_TENANT_DBS = 16`) with process-wide monotonic `nextTenantRevision()`. Scripts that open DBs in temp dirs should call `closeAllTenantDbs()` / `closeUsersDb()` before cleanup.
  - Never back up live WAL SQLite files with plain `cp`; use `sqlite3 ... "VACUUM INTO ..."`.

- **Secrets, Vault & Structured Logging:**
  - Use `src/lib/logger.ts` (`logInfo`, `logWarn`, `logError`, `logDebug`) with `traceId` (`tr_*`) and `X-Heimdall-Trace-Id`. `sanitizeForLog()` scrubs configured secrets and large base64 strings—never bypass it with raw `console.log` of payloads or headers.
  - Never commit `data/`, `secrets.local.json`, `infra/ansible/.vault_pass`, `infra/uat/.act.secrets`, or unencrypted `vault.yml`. Run `make vault-check` whenever touching Ansible inventory/vault files.

- **Untrusted Data in VLM & Antigravity Prompts:**
  - Garment titles, filenames, notes, and user profile fields are untrusted input.
  - Never interpolate untrusted strings into double-quoted shell commands. Use `src/lib/antigravity-security.ts` (`isValidSignatureHash`, `shellSingleQuote`, `sanitizeAntigravityText`, `wrapUntrustedManifestBlock`, `buildSaveBakedLookbookCommand`) and the zero-shell `scripts/save-baked-lookbook.mjs` saver.

- **Styling Engine Parity, Style Packs & Calibration Isolation:**
  - Preserve exact 0-diff Top-75 parity on `menswear` (`scripts/verify-parity.mjs`) unless a scoring change is explicitly approved.
  - Maintain polymorphic support across `menswear`, `womenswear`, and `unisex` (`src/lib/style-packs.ts`), including nullable trousers for 1-piece `dress_jumpsuit`, skirt bottoms, monochrome column rules, and sleeveless layering.
  - Keep the four style calibration lanes (`office_smart`, `sharp_tailoring`, `evening_drinks`, `casual_weekend`; `zero_iron_rush` maps to `office_smart`) plus `high_low_audit` decoupled, recording affinity edits in `taste_calibration_affinity_deltas` for clean rollback.

- **Atomic Render Quotas:**
  - Shared lookbook renders and triptych jobs (1 credit = 3 lookbooks) reserve credits via atomic SQLite CAS on `render_usage` in `users.db` and must refund on upstream/slicer failure.

- **Offline-Safe Build & Docker Networking:**
  - Keep Google Fonts loaded via `<link>` in `src/app/layout.tsx` (do not use `next/font/google`, which requires network during `next build`).
  - Inside Docker (`DOCKER_CONTAINER=1`), `localhost`/`127.0.0.1` gateway and OpenSearch URLs rewrite to `host.docker.internal`.
  - `enrichment-worker` runs single-worker (`--workers 1`) under a `1792m` prod memory cap; preserve ONNX idle unload and avoid unbounded in-memory image buffers.

## 4. UI & Design System Conventions

Read `docs/DESIGN_SYSTEM.md` before building new views or refactoring `src/app/page.tsx`, `src/app/admin/page.tsx`, or `src/components/*`.

- **Themes (`src/app/tokens.css`, `src/app/layout.tsx`):**
  - Default **Light Mode ("Archival Xerox & Silver Mylar"):** `--bg-canvas: #EAEBE6`, `--bg-panel: #F3F4F0`, `--bg-recessed: #E0E2DC`, `--bg-tyvek: #EAE8E1`.
  - **Dark Mode ("Anodized Chassis & Liquid Gunmetal"):** `--bg-canvas: #090A0D`, `--bg-panel: #101217`, `--bg-recessed: #151821`. Persisted via `localStorage['heimdall_theme']`; preserve the exact root theme attribute/class contract initialized in `src/app/layout.tsx`.

- **Hard Visual Bans:**
  - **0px radius invariant:** Never introduce `rounded-*` classes (other than `rounded-none`) or non-zero `border-radius` on any element (buttons, inputs, badges, thumbnails, modals).
  - **Zero soft SaaS effects:** Never use `backdrop-blur*`, glassmorphism, soft blurred `shadow-*`, glowing neon shadows, ambient multi-color gradients, chamfered 45° sci-fi `clip-path` polygons, or smooth fade/scale transitions (`transition-all`, `duration-*`, `hover:scale-*`). Interactive states snap in `0ms`.
  - **Authorized physical exceptions only:** Hard-horizon metallic chrome (`--chrome-rail`, `--chrome-bezel`), `0px`-blur die-cut sticker offsets (`2px 2px 0px #090A0D` on `.vinyl-sticker`), monochrome inline SVG Xerox toner grit, `.chamber-halftone`, and `.pattern-hazard`.

- **4-Layer Material Budget & Signal Discipline:**
  1. **Paper / Chassis Grid (~80%):** Contiguous `1px` shared-border matrices (`.swiss-grid`, `.swiss-cell`)—no floating island cards. Use `.chamber-halftone` for empty/recessed states and `.stock-tyvek` (`--bg-tyvek` + `1px solid #C4C7BE` perimeter + `1px dashed` dividers) for garment cutouts (`background: var(--bg-tyvek)` on thumb + `object-fit: contain; mix-blend-mode: multiply; filter: contrast(1.12) brightness(1.06)` so near-white `rembg`/studio cards dissolve without grey boxes or vertical cropping).
  2. **Stamped Chrome Rails (~10%):** Use `.chrome-cap-strip` for module header bars instead of full-width Acid Volt banners. Always back rail text with matte-black `.dymo-punch` knockouts—never float raw thin text directly on reflective chrome.
  3. **Ink-Inverted Secondary Controls (~7%):** Sub-lanes, filter rows, and queue tabs invert foreground/background ink (`#090A0D` ↔ `#F2F4F0`) or use `.chrome-frame`—do not fill secondary tab rows with Acid Volt.
  4. **Focal Signals & Seam Stickers (~3%):** Reserve `--signal-volt` (`#C8FF00`), `--signal-crimson`, `--signal-orange`, and `--signal-cyan` for the active global route tab, `:hover`/`:focus-visible` hardware triggers (`.action-cell`), and `.vinyl-sticker` badges. In Light Mode, any Volt element must carry a `1px solid #090A0D` border.

- **Typography, Poster Scale & Icons:**
  - `--font-editorial` (`Instrument Serif`, weight 400, tight leading) for primary headlines; `--font-display` (`Barlow Condensed` uppercase bold) for wordmarks, metrics, and cropped `.poster-numeral` watermarks; `--font-mono` (`IBM Plex Mono`, `tabular-nums`) for all specs, `[01]` indices, `.ticket-spine` rails, and controls. Keep `.poster-numeral` watermarks in open headline negative space clear of destructive action clusters (`ARCHIVE [X]`).
  - Keep Google Fonts in `src/app/layout.tsx` `<link>` tags only (never add CSS `@import url(...)` or `next/font/google`).
  - Prefer raw monospace glyphs (`->`, `+`, `//`, `[X]`, `▼`); when using `lucide-react`, constrain to `12px–14px` unboxed or `0px`-square-framed icons without rounded pastel badges.

- **Loading, Mobile PWA & Tailwind v4 Cascade (`[H-22]`):**
  - Reuse the 4-tier loading system in `src/components/HeimdallLoader.tsx` (`HeimdallBootChassis`, `HeimdallSyncRail`/`HeimdallSyncBadge`, `HeimdallModuleLoader`, `HeimdallActionBusy`/`HeimdallFrameScanner`) and bottom-right `CompletionTicket` dock instead of generic spinners.
  - Maintain responsive layouts down to `320px` width and respect `.pb-safe-nav`.
  - **Tailwind v4 Cascade Caveat (`[H-22]`):** `src/app/tokens.css` currently defines unlayered classes (`.swiss-cell`, `.swiss-grid`, `.action-cell`, `.font-display`) imported outside `@layer`, which override Tailwind `@layer` utilities (`p-*`, `border-*`)—verify computed styles when combining utility classes with these selectors (or audit call sites when migrating them into `@layer components`; tracked as `[H-22]` in `findings.md`).

## 5. Development & Verification Commands

`package.json` has `dev`, `build`, and `start` (no `npm test` script yet). All `scripts/verify-*.mjs` scripts run against isolated temp directories and do not mutate `./data/`.

```bash
# TypeScript & production build (matches CI)
npx tsc --noEmit
DOCKER_BUILD=1 npm run build

# Isolated Node verification suites
node scripts/verify-style-packs.mjs
node scripts/verify-antigravity-security.mjs
node scripts/verify-parity.mjs
node scripts/verify-multitenant.mjs
node scripts/verify-enrichment.mjs
node scripts/verify-triptych.mjs

# Python CV worker tests (run inside worker venv with requirements.txt + pytest + httpx)
DISABLE_ONNX=1 PYTHONPATH=services/enrichment-worker pytest -v services/enrichment-worker/test_worker.py

# IaC, Compose, Vault & shell syntax gates
docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
make tf-validate
make vault-check
(cd infra/ansible && ansible-playbook -i inventory/ci/hosts.yml --syntax-check playbooks/site.yml playbooks/deploy.yml playbooks/rollback.yml)
bash -n scripts/*.sh infra/uat/uat-ctl.sh

# Fast UI design-system invariant check on modified components (expect zero matches)
git diff --name-only -- 'src/**/*.tsx' 'src/**/*.css' | xargs -r grep -nE 'rounded-(sm|md|lg|xl|2xl|3xl|full)|backdrop-blur|transition-all|hover:scale-'
```

**Pre-push Hook & Local UAT:** `scripts/git-hooks/pre-push` (installed via `make uat-hook-install`) automatically runs `make uat` (Lima Ubuntu VM + `:5050` registry + `nektos/act`) when pushing to `main`. Never bypass CI/UAT checks unless explicitly instructed.

## 6. Deployment & Infrastructure Guardrails

- **Environments:**
  - **Prod:** `heimdall.toesk.uk`, `r2_state_prefix: "live"`, `manage_r2_lifecycle: true`, GHCR (`ghcr.io/scientificx/heimdall`).
  - **UAT:** `uat-heimdall.toesk.uk`, `r2_state_prefix: "uat"`, `manage_r2_lifecycle: false`, local `host.lima.internal:5050` registry under `act`.

- **Rules for Agents:**
  - Never run destructive or live infra mutations (`make tf-apply`, `make bootstrap`, `make deploy`, `make rollback`, `rclone sync` to `live`) unless explicitly requested by the user.
  - Never enable zone-singleton Cloudflare rulesets (`enable_cache_bypass_ruleset`, `enable_auth_ratelimit`) or bucket-wide R2 lifecycle (`manage_r2_lifecycle`) in UAT (`infra/ansible/inventory/uat/group_vars/all/vars.yml`).
  - `deploy.yml` preserves live `/opt/heimdall/data/system/global_config.json` by default so runtime `/admin` changes persist; only pass `force_render_global_config=true` (`make config-sync`) intentionally.
  - Do not re-run `scripts/migrate-to-multiuser.mjs` against an R2-backed deployment without `--skip-r2-sync` until `[C-05]` in `findings.md` is resolved.

## 7. Known Open Risks & Undeveloped Flags

Before starting larger changes, check `findings.md` (comprehensive audit across app, worker, and IaC; `[C-01]` is fixed in `fdab52a` and `[C-03]` hardening is in progress):

- **Key open criticals:** `[C-02]` EXIF-sort index scramble in `retag-queue.ts`/`pipeline.py`, `[C-04]` missing `.dockerignore`, `[C-05]` R2 sync wipe risk in `migrate-to-multiuser.mjs`, `[C-06]`/`[C-07]` root containers vs WAL backup/secret mount, `[C-08]`–`[C-10]` OpenSSH/CI/OpenTofu hardening.
- **Idle config flags (v1.6 backlog):** `features.nightlyPreRender`, `features.morningPushBriefing`, and `features.calendarAutoOccasion` exist in `config.json` and UI, but their background scheduler/dispatcher (`HD-001`–`HD-003`) is not yet implemented.
- **Large files:** `src/app/page.tsx`, `src/components/ClosetAndSimulator.tsx`, `src/app/admin/page.tsx`, `src/lib/engine.ts`, and `src/app/api/actions/route.ts` are large (~1.5k–2.4k LOC); make targeted, well-scoped edits and avoid unrelated churn.
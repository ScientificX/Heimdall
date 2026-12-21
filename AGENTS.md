# AGENTS.md — Heimdall Engineering & Agent Guide

Heimdall is a self-hosted, multi-tenant wardrobe intelligence, visual lookbook studio, and styling OS (`v2.2` shipped). It combines a 100-point perceptual OKLCH styling engine, a CPU-only Python CV enrichment sidecar, 5-day commute weather & trip planning, per-lane Bradley-Terry taste calibration, and dual-engine full-body lookbook rendering.

**Runtime constraints** (exact dependency versions live in `package.json`, `services/enrichment-worker/requirements*.txt`, and `.github/workflows/ci-cd.yml`):
- **Web app:** Node `22+` required for built-in `node:sqlite` (`DatabaseSync`, zero external ORM); Next.js App Router (standalone when `DOCKER_BUILD=1`); TypeScript `strict: true`; Tailwind CSS v4.
- **CV sidecar (`services/enrichment-worker/`):** Python `3.11`, FastAPI + Uvicorn (`--workers 1`), `rembg` (`isnet-general-use` ONNX + OKLab fallback). Prod Compose caps: `1024m` web, `1792m` worker, `192m` `cloudflared`.
- **Docker networking:** When `DOCKER_CONTAINER=1`, `localhost`/`127.0.0.1` gateway and OpenSearch URLs rewrite to `host.docker.internal`.

## 1. Hard Safety & Live-Infra Guardrails

- **Environments:**
  - **Prod:** `heimdall.toesk.uk`, `r2_state_prefix: "live"`, `manage_r2_lifecycle: true`, GHCR (`ghcr.io/scientificx/heimdall`).
  - **UAT:** `uat-heimdall.toesk.uk`, `r2_state_prefix: "uat"`, `manage_r2_lifecycle: false`, local `host.lima.internal:5050` registry under `act`.
- **Never run live/remote-mutating commands unless explicitly requested:** `make tf-apply`, `make bootstrap`, `make deploy`, `make rollback`, `make config-sync`, `make r2-sync`, `make uat-seed-r2`, `rclone sync` to `live`, or `./scripts/ops/backup-to-r2.sh`, `./scripts/ops/restore-from-r2.sh`, `./scripts/ops/sync-state-to-r2.sh`, `./scripts/ops/hydrate-state-from-r2.sh`.
- **`Makefile` `ENV` trap:** `infra/ansible/ansible.cfg` defaults `inventory` to `inventory/prod/hosts.yml`. `make bootstrap`, `make deploy`, and `make vault-set` **ignore `ENV=uat`** and always target `prod`. `ENV=prod|uat` (default `prod`) is honored only by `vault-encrypt`, `vault-edit`, `config-sync`, and `rollback`. Deploy UAT via `make uat`, `make uat-fast`, or `./infra/uat/uat-ctl.sh`.
- **UAT singleton ban:** Never enable zone-singleton Cloudflare rulesets (`enable_cache_bypass_ruleset`, `enable_auth_ratelimit`) or bucket-wide R2 lifecycle (`manage_r2_lifecycle`) in `infra/ansible/inventory/uat/group_vars/all/vars.yml`.
- **Live config preservation:** `deploy.yml` preserves `/opt/heimdall/data/system/global_config.json` so runtime `/admin` changes persist; only pass `force_render_global_config=true` (`make config-sync`) intentionally.
- **R2 migration hazard (`[C-05]`):** Do not re-run `scripts/migrations/migrate-to-multiuser.mjs` against an R2-backed deployment without `--skip-r2-sync`.
- **Never commit secrets or local-only files:** `data/`, `secrets.local.json`, `infra/ansible/.vault_pass`, `infra/uat/.act.secrets`, unencrypted `vault.yml`, `findings.md`, or `docs/ENVIRONMENTS_CHEATSHEET.md`. Run `make vault-check` whenever touching Ansible inventory/vault files.

## 2. Core Architecture & Security Invariants

- **Zero-`.env` configuration:** Never introduce `.env` files for app or VPS config. Runtime settings and secrets live in `./data/system/{global_config,secrets.local}.json` and `./data/users/<slug>/{config,secrets.local}.json` (plus Ansible Vault for IaC). Always honor `process.env.HEIMDALL_DATA_DIR`.
- **Fail-closed multi-tenancy & auth:**
  - `getDataDir()` and `getUserSecretsPath()` (`src/lib/core/config.ts`) throw unless bound via `runWithTenant(auth.user, ...)` (`src/lib/core/tenant-context.ts`) or given an explicit `tenantSlug`.
  - Every non-public `/api/*` handler must call `requireAuthUser(req)` (or `requireAdminUser(req)`) and wrap work in `runWithTenant(auth.user, ...)` (checked by `tests/invariants/design-system.test.ts`; `/api/auth/me` is currently an allowlisted `TODO(bug)`).
  - `src/middleware.ts` **only** redirects UI page routes via `heimdall_session` — it skips all `/api/*` routes and fails closed on unverified `cf-access-authenticated-user-email` headers. Authoritative API and CF Access auth live in `src/lib/core/auth/`.
- **Caches & `globalThis` singletons:** Key all server-side in-memory/`globalThis` caches by tenant identity + `getDbRevision()` + relevant inputs. Store mutable cross-request singletons on `globalThis` and register cleanup in `clearHeimdallGlobals()` (`tests/helpers/env.ts`).
- **SQLite WAL, pooling & `seed_catalog.json` lockstep:**
  - Three SQLite WAL DBs (`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`): `system/users.db`, `system/jobs.db`, and per-tenant `users/<slug>/wardrobe.db` (`TenantDbPool`, `MAX_OPEN_TENANT_DBS = 16`, monotonic `nextTenantRevision()`).
  - Keep `BEGIN IMMEDIATE ... COMMIT` blocks strictly synchronous (no `await` inside transactions). Never back up live WAL DBs with `cp`; use `sqlite3 ... "VACUUM INTO ..."`.
  - Close temp-dir handles before cleanup via `closeAllTenantDbs()`, `closeUsersDb()`, and `await shutdownJobScheduler()` / `closeJobQueue()`.
  - **`seed_catalog.json` resurrection trap:** `syncCatalogFromSeedIfChanged()` (`src/lib/db/seed.ts`) replays per-tenant `seed_catalog.json` with `INSERT OR REPLACE` whenever its `mtimeMs` changes. Mutate/delete `garments` and `lookbooks` through `src/lib/db/index.ts` helpers (`saveLookbookEntry`, `deleteLookbook`, `commitLookbooksAndDequeueBatch`, `insertGarmentsBatch`, `updateGarmentFields`) so `seed_catalog.json` and `ctx.lastSeedMtimeMs` stay in lockstep; raw SQLite edits will be wiped or resurrected.
- **Durable background job queue (`src/lib/jobs/queue/`):**
  - Route long-running async work (renders, triptychs, bake-queue flushes, enrichment, re-tag, Antigravity bakes, log backfill/prune) through `enqueueJob()` on `system/jobs.db` (pool caps + active-only `idx_jobs_active_idem`), never detached in-memory promises.
  - Never store raw image/ZIP bytes, base64 payloads, or plaintext secrets in `payload_json` or `checkpoint_json`; spool transient files under `data/cache/{uploads,jobs}/<jobId>/`.
  - Staging-table writes (`enrichment_batches`, `enrichment_draft_items`, `retag_queue`, `retag_queue_meta`) must **not** call `invalidateContextCaches()` / bump `getDbRevision()`.
  - Keep relative imports inside `src/lib/**`, `src/shared/**` and `src/types/**` so standalone Node scripts run cleanly. Runtime boundaries, acyclic imports, mobile domain sub-folders, orientation docblocks, and per-zone LOC ceilings are enforced by `tests/invariants/architecture-boundaries.test.ts` (`types → shared → lib`; components/hooks never import lib).
- **Media allowlist & headers:** Pass all media keys through `normalizeMediaRelPath()` (`src/lib/core/media-store.ts`): restricted to `garments/{cards,cutouts,staging}/`, `lookbooks/`, and `reference/` with `.webp`, `.jpg`, `.jpeg`, `.png` only (never `.svg`). Validate uploaded bytes with `detectImageMagic()`. Preserve `Cache-Control: private`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` on `/api/media/[...slug]`.
- **Logging & untrusted prompt/shell boundaries:** Use `src/lib/observability/logger.ts` (`logInfo`, `logWarn`, `logError`, `logDebug`) with `traceId` (`tr_*`) and `X-Heimdall-Trace-Id`; rely on `sanitizeForLog()` instead of raw `console.log` of payloads or headers. Treat garment titles, filenames, notes, and user profile fields as untrusted: never interpolate into double-quoted shell commands; use `src/lib/antigravity/security.ts` (`isValidSignatureHash`, `shellSingleQuote`, `sanitizeAntigravityText`, `wrapUntrustedManifestBlock`, `buildSaveBakedLookbookCommand`) and zero-shell `scripts/runtime/save-baked-lookbook.mjs`.
- **Styling engine parity, style packs & calibration:** Preserve exact `0-diff` Top-75 parity on `menswear` (`scripts/verify/e2e/parity.mjs`) unless a scoring change is approved. Maintain polymorphic support for `menswear`, `womenswear`, and `unisex` (`src/lib/styling/style-packs.ts`: nullable trousers for `dress_jumpsuit`, skirts, monochrome columns, sleeveless layering). Keep calibration lanes (`office_smart`, `sharp_tailoring`, `evening_drinks`, `casual_weekend`; `zero_iron_rush -> office_smart`) plus `high_low_audit` decoupled, recording edits in `taste_calibration_affinity_deltas`.
- **Atomic render quotas:** Shared lookbook renders and triptychs (`1` credit = `3` lookbooks) use the TCC ledger (`users.db:render_credit_reservations`) in the same transaction as the `render_usage` CAS; credit settlement is tracked by orthogonal `jobs.refund_state` and the boot/5s `settleJobCredit` sweep. Waiters/prune/poll use `src/shared/job-status.ts` (`isJobSettled`/`isJobInFlight`); user-facing gates stay status-only. Lookbook commit proof lives in `wardrobe.db:committed_reservations`.
- **Offline-safe builds & worker memory:** Load Google Fonts solely via `<link>` in `src/app/layout.tsx` (never `next/font/google` or CSS `@import url()`). Preserve `enrichment-worker` ONNX idle unload and avoid unbounded in-memory image buffers.
- **UI & Design System:** **Read `docs/DESIGN_SYSTEM.md` before editing `src/app/**/*.tsx`, `src/styles/**/*.css`, or `src/components/**`.**
  - Hard bans (key classes checked in `tests/invariants/design-system.test.ts`): `0px` radius only (no `rounded-*` other than `rounded-none` or non-zero `border-radius`), `0ms` snap states, no `backdrop-blur*`, glassmorphism, soft `shadow-*`, glowing shadows, ambient gradients, chamfered `clip-path`, `transition-all`, `duration-*`, or `hover:scale-*`.
  - Preserve the light-default `localStorage['heimdall_theme']` contract in `src/app/layout.tsx`, reuse `HeimdallLoader.tsx` 4-tier loaders + `CompletionTicket`, and support `320px+` mobile (`.pb-safe-nav`).
  - **Tailwind v4 cascade caveat (`[H-22]`):** `src/styles/tokens.css` currently defines unlayered classes (`.swiss-cell`, `.swiss-grid`, `.action-cell`, `.font-display`) that override Tailwind `@layer` utilities (`p-*`, `border-*`); verify computed styles when combining them.

## 3. Mandatory Workflow Gates

- **Tests (required for every code change):** Update or add tests covering happy paths, edge cases, and failure/auth/tenant-isolation boundaries in the same change (add regression tests for bug fixes, or flip `// TODO(bug):` tests).
  - **Node/TS:** Place `*.test.ts` under `tests/` (`node:test`, `node:assert/strict`) using `createTestWorkspace()`, `stubFetch()`, `makeRequest()`, and `makeJsonRequest()` from `tests/helpers/env.ts` (isolated temp `HEIMDALL_DATA_DIR`, no live `./data/` or live network, `HEIMDALL_DISABLE_JOB_WORKER=1` by default unless testing worker execution, full teardown).
  - **New API routes:** Test `401`, `403`/cross-tenant isolation, `400` invalid input, and happy path (and update the route-count assertion in `tests/invariants/design-system.test.ts` when adding/removing routes).
  - **Python worker / verify scripts:** Add offline tests (`DISABLE_ONNX=1`) in `services/enrichment-worker/tests/test_worker.py`; update the matching `scripts/verify/**/*.mjs` when changing a verified contract.
  - **Exemption:** Only strictly doc-only, comment-only, or pure visual-copy changes may omit tests; state explicitly why in the final summary.
- **Docs (required for every behavior/contract change):** Update the matching source(s) of truth in Section 5 alongside code and tests. When no docs change, state explicitly why in the final summary.
- **Plans (`docs/plans/`):** Before/when drafting any non-trivial plan (even if deferred), **read `docs/plans/README.md`**, write `docs/plans/YYYY-MM-DD-<topic-slug>.md`, and update `docs/ROADMAP_AND_BACKLOG.md` (plus local `findings.md`, Section 6 below, and overlapping/superseded plans) **on draft** with links to the full plan. In read-only planning mode, list persisting the plan and tracker updates as the first execution step.

## 4. Development & Verification Commands

**TypeScript caveat:** `tsconfig.test.json` compiles only `src/lib/**/*.ts`, `src/shared/**/*.ts`, `src/types/**/*.ts`, `src/app/api/**/*.ts`, `src/middleware.ts`, `src/instrumentation.ts`, and `tests/**/*.ts` — it **excludes `.tsx` UI files**, and CommonJS tests cannot import `.tsx` directly (put unit-testable UI logic in pure `src/shared/*.ts` or `src/lib/*.ts` helpers). Always run `npm run typecheck` alongside `npm test`.

```bash
# Typecheck & production build (matches CI)
npm run typecheck                                # tsc --noEmit (covers .tsx)
DOCKER_BUILD=1 npm run build

# Automated tests (isolated temp dirs; never mutate ./data/)
npm test                                         # All tests/**/*.test.ts
npm test -- tests/invariants/design-system.test.ts   # Filter to matching test file(s)
npm run test:verify                              # scripts/verify/{style-packs,antigravity-security,job-queue}.mjs
npm run test:all                                 # Full CI Node gate (use for cross-cutting/queue/pack/security changes)
npm run test:worker                              # Needs venv: pip install -r services/enrichment-worker/requirements-dev.txt

# Live `./data/`-backed E2E & parity suites (last 3 need `.next` build;
# last 2 need HEIMDALL_PYTHON_BIN, defaulting to /tmp/heimdall-worker-venv/bin/python3)
node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-parity.json
node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json
node scripts/verify/e2e/multitenant.mjs
node scripts/verify/e2e/enrichment.mjs
node scripts/verify/e2e/triptych.mjs

# IaC, Compose, Vault & shell syntax gates
docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
make tf-validate
make vault-check
(cd infra/ansible && ansible-playbook -i inventory/ci/hosts.yml --syntax-check playbooks/site.yml playbooks/deploy.yml playbooks/rollback.yml)
for f in scripts/ops/*.sh infra/uat/uat-ctl.sh scripts/git-hooks/pre-push; do bash -n "$f" || exit 1; done
```

**Pre-push hook & local UAT:** `scripts/git-hooks/pre-push` (`make uat-hook-install`) runs `make uat` (Lima Ubuntu VM + `:5050` registry + `nektos/act`) on push to `main`, skipping only when `infra/uat/.last-green-act` matches the exact pushed `commit` + `tree` (`FORCE_UAT=1` forces re-run; `SKIP_UAT=1` emergency bypass). Run `make help` for `uat-{fast,logs,ssh,prune,rollback}` targets. Never bypass CI/UAT unless explicitly instructed.

## 5. Documentation & Plans Routing Table

| Path | Scope | Update When |
| :--- | :--- | :--- |
| `README.md` | Product overview, setup, architecture diagrams | User-facing changes; regenerate `docs/assets/architecture-{dark,light}.svg` via `node scripts/tools/generate-architecture-diagram.mjs` (`--check` to verify) |
| `docs/HIGH_LEVEL_DESIGN.md` | Topology, sequences, security model | Architecture, trust-boundary, or flow changes |
| `docs/LOW_LEVEL_DESIGN.md` | Schemas, scoring math, state machines, config/worker/API contracts | DB, scoring, config, worker endpoint, or API changes |
| `docs/DESIGN_SYSTEM.md` | Tokens, 4-layer material budget, `tokens.css` & loader contracts | UI primitive, token, or visual rule changes |
| `docs/VPS_DEPLOYMENT.md` | VPS bootstrap, Docker, Cloudflare Tunnel, OpenTofu/Ansible, R2 backups | Infra/deploy changes (and `infra/opensearch/README.md` for OpenSearch) |
| `docs/ROADMAP_AND_BACKLOG.md` | Shipped releases, roadmap, `HD-*` backlog | On plan draft, milestone, or backlog status change (link `plans/<file>.md`) |
| `docs/plans/` (`README.md`) | Detailed outlines for newly drafted plans + template/sync rules | On drafting, revising, completing, or superseding any non-trivial plan |
| `docs/*_PLAN.md` *(legacy)* | `MULTI_USER_AND_ENRICHMENT_PLAN.md`, `LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md` *(shipped)* | Only if revising or relocating with inbound links updated |
| `findings.md` *(gitignored, local)* | Full codebase audit (`[C-*]`–`[L-*]`) — never commit | When addressing, uncovering, or planning a finding |
| `AGENTS.md` | Always-on invariants, safety bans & gates (keep `<= 20,000` bytes) | When conventions, core invariants, or verification gates change |

## 6. Top-Level Directory Map & Active Risks

```text
src/
├── middleware.ts & instrumentation.ts  # Page-only cookie redirect; Node boot -> jobs/bootstrap
├── app/                                # Pure App Router: pages, loading, middleware hooks, api/**/route.ts
├── styles/{globals,tokens}.css         # Design tokens & Tailwind entry
├── types/                              # Type-only domain contracts (barrel: index.ts)
├── shared/                             # Isomorphic pure TS (color-oklch, url-router parse/serialize, taste-lanes, media-url, ...)
├── hooks/                              # Client hooks (useAtelierRouter, useJobsPoller)
├── components/{ui,today,planner,laundry,closet,queues,taste,settings,admin,workspace}/  # Desktop/shared views
├── components/mobile/{shell,today,plan,care,closet}/  # <768px Field Edition (no loose depth-2 files)
└── lib/{core,db/repo,observability,styling,lookbook,antigravity,enrichment,jobs,actions}/  # Server/domain; acyclic
services/enrichment-worker/             # FastAPI CV worker: app.py, worker/*, tests/test_worker.py, pipeline.py facade
tests/{api,lib,shared,scripts,invariants,helpers}/  # node:test suites -> .test-dist/
scripts/{ops,runtime,migrations,tools,verify}/      # R2 ops, saver, migrations, tools, verify + git-hooks/
infra/{templates,terraform,ansible,uat,opensearch}/ # IaC, templates & UAT
docs/                                   # HLD, LLD, Design System, VPS runbook, roadmap/backlog, assets/ & plans/
data/                                   # Gitignored runtime state: system/, users/<slug>/, cache/, models/
```

- **Open risks (`findings.md`):** `[C-01]` `fdab52a`, `[C-02]`, `[C-03]` `a51ea41`, `[C-04]` `ecfd396`, `[C-06]` `0f654bb`, and `[C-10]` are fixed. Key open criticals: `[C-05]` R2 sync wipe risk in `migrate-to-multiuser.mjs`, `[C-07]` worker root + full `./data/system` mount, `[C-08]`–`[C-09]` OpenSSH/Cloudflare workflow hardening (`[H-34]`, `[H-35]` remain deferred).
- **Stage B2 / HD-048–HD-049:** Monoliths split and grouped into `db/repo/*`, `core/auth/{crypto,http,users-db,sessions-and-ratelimit,invites,render-credits,index}`, `jobs/queue/{errors,spool,state,db,credit-settlement,recovery-and-prune,external-reconciler,worker-loop,ticker,index}`, `jobs/handlers/{render,bake-flush,upload,enrichment,logs,index}`, `settings/*Section`, `admin/Admin*Panel`, `workspace/tabs/*TabPanel`, `mobile/today/{stage,dossier,sheets}/*`, `today/DesktopTodayView`, and `hooks/useWorkspaceOrchestrator` with orientation docblocks, triage switchboards, and 5 ASCII diagrams (`scheduler.ts` = 60 s nightly cron; `queue/ticker.ts` = 1 s queue tick).

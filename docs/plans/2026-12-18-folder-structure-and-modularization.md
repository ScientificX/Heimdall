# Folder Structure, Runtime Boundaries & Module Decomposition

- **Status:** Implemented — Stage A (`6166fe8`) + Stage B splits (`82edf92`..`caa9dc0`)
- **Date:** `2026-12-18` (review drafted `2026-12-17`)
- **Repo Baseline:** `431a549` (`main`, `HD-032`/`HD-033`/`HD-034` committed)
- **Backlog IDs:** `HD-037` (this plan); absorbs the file-layout part of `HD-014` (Stage B); coordinates with `HD-009` (`src/lib/db/migrations/`), `HD-018` (`src/lib/actions/`), `HD-035` (implemented in the working tree after Stage A) and `HD-036` (Draft follow-up); `findings.md`: `[C-04]`, `[H-22]`, `[H-34]`, `[H-35]`, `[M-30]`, `[M-34]` (referenced, not fixed here)
- **Related:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-17-job-queue-phase-3-and-4.md](2026-12-17-job-queue-phase-3-and-4.md), [2026-12-18-outfit-ranking-stability-and-deep-linking.md](2026-12-18-outfit-ranking-stability-and-deep-linking.md), [2026-12-18-render-credit-ledger-and-crash-recovery.md](2026-12-18-render-credit-ledger-and-crash-recovery.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), [../VPS_DEPLOYMENT.md](../VPS_DEPLOYMENT.md)
- **Execution Order:** Step 0 (persist plan & trackers) → **Stage A** (zero behavior change): Phase 1 foundation (`src/types`, `src/shared`, `src/hooks`, `src/styles`, boundary test) → Phase 2 `src/lib/` domains + cycle breaks → Phase 3 `src/components/` + `tests/` mirror → Phase 4 `scripts/` groups + `deploy/templates` → `infra/templates` → Phase 5 worker package → **Stage B** (`HD-014`, one commit per split): 6A `api/actions` → 6B `engine` → 6C `db` → 6D `jobs` → 6E `config`/`auth`/`triptych-baker` → 6F frontend monoliths
- **Implementation Note (`2026-12-18`):** Stage A landed in `6166fe8`. Stage B landed in commits `82edf92` (6A api/actions → `src/lib/actions/*`), `d5ce767` (6B engine → `styling/{planners,analytics}`), `b85ef60` (6C db → `context/schema/pool/repositories/migrations`), `4bdb2c3` (6D jobs → errors/spool + handler groups), `144d4d4` (6E config/`config-schemas`, auth crypto/http, triptych planning), and `a70992e`..`caa9dc0` (6F theme/ticket/Today-actions hooks, `ClosetAndSimulator` catalog/uploader/simulator/analytics tab components, simulator presets). The remaining Stage B2 splits (`page.tsx`, `admin/page.tsx`, `ControlPlaneView.tsx`, `db/repositories.ts`, `core/auth.ts`, `jobs/{queue,handlers}.ts`) and `<768px` mobile domain restructuring are tracked in [2026-12-21-stage-b2-and-mobile-structuring.md](2026-12-21-stage-b2-and-mobile-structuring.md) (`HD-048`, In Progress).

---

## 1. Context & Product-Direction Rationale

A structural review (`2026-12-17`) found:

1. **Flat `src/lib/` (31 files) mixing four runtime tiers** — a `"use client"` React hook (`url-router.ts`), a browser `File`/canvas helper (`screenshot-oklch.ts`), isomorphic helpers consumed by client components (`types.ts`, `media-url.ts`, `taste-lanes.ts`, `deck-selection.ts`, `log-backfill-format.ts`), and ~22 Node-only server modules.
2. **Circular imports**: `job-queue.ts` statically imports `registerDefaultJobHandlers` from `job-handlers.ts`, which pulls every domain handler back (`antigravity-bridge`, `enrichment-jobs`, `retag-queue`, `triptych-baker` → `job-queue`); plus `enrichment-jobs.ts ↔ retag-queue.ts` (5 dynamic `await import()` workarounds).
3. **Flat `src/components/` (17 files)** mixing shared primitives (`HeimdallLoader` — 18 importers, `ImageLightbox` — 11) with feature views and private sub-panels.
4. **Overloaded route files and 1k–2.7k LOC monoliths** (`page.tsx`, `admin/page.tsx`, `api/actions/route.ts`, `job-queue.ts`, `db.ts`, `triptych-baker.ts`, `engine.ts`, `ClosetAndSimulator.tsx`, `pipeline.py`, …).
5. **Flat `scripts/` mixing five concerns** (VPS R2 ops, runtime saver, one-off migration, CI tooling, offline vs live-`./data/` verify suites) with 5× duplicated `tsc` compile blocks.
6. **`infra/templates/`** isolated from `infra/`; **`.idea/`** not ignored.

## 2. Locked Decisions & Non-Goals

- **Layered runtime boundaries (depth 1) + domain grouping (depth 2)**, not `src/features/*` (user-confirmed `2026-12-18`).
- **Boundary rules** (enforced by `tests/invariants/architecture-boundaries.test.ts`):
  - `src/types/**` — type-only; no runtime imports, no `node:*`, no `react`.
  - `src/shared/**` — pure isomorphic TS; no `"use client"`, no `node:*`, no `react`, imports only `src/types` / `src/shared`.
  - `src/lib/**` — server/domain only; no `"use client"`, no `react`; **acyclic**.
  - `src/components/**`, `src/hooks/**` — no imports from `src/lib/**` (types via `@/types`, helpers via `@/shared/**`).
- **Imports:** `@/…` everywhere outside `src/{lib,shared,types}`; **relative** inside them (standalone `tsc` in `verify-*.mjs` has no path mapping).
- **No permanent re-export shims** for old paths (private repo, no external consumers).
- **Stage A is move-only** (`git mv` + import rewrites + the two minimal cycle-break extractions); **Stage B** splits monoliths one commit at a time with `0-diff` parity.
- **Unchanged:** all 17 API URLs and 4 page routes; `src/middleware.ts` & `src/instrumentation.ts` at `src/` root; root `Dockerfile`, `.dockerignore`, Compose files, `tsconfig*.json`, `next.config.mjs`, `Makefile` location; `infra/terraform/` name; live `./data/` layout; VPS destination `/opt/heimdall/scripts/*.sh` (only the repo **source** path changes); legacy `docs/*_PLAN.md` locations.
- **Non-goals:** functional fixes (`[H-22]`, `[H-34]`, `[H-35]`, `HD-018`, `HD-035`) inside structural commits.

## 3. Current Baseline, Constraints & Risks

- `tsconfig.test.json` compiles `src/lib/**`, `src/app/api/**`, `src/middleware.ts`, `src/instrumentation.ts`, `tests/**` to CJS; `tests/helpers/register.cjs` maps `@/*` → `.test-dist/src/*`. **New `src/types/**` and `src/shared/**` must be added to `include`.**
- Five `scripts/verify-*.mjs` run standalone `tsc` over hard-coded `src/lib/*.ts` lists and then `require()` from `compileOut`; these lists and the emitted-path probes must be updated per move.
- `src/lib/antigravity/security.ts` builds the `scripts/runtime/save-baked-lookbook.mjs` path into Antigravity prompts; move only when no external bake is in flight.
- `infra/ansible/roles/heimdall_app/tasks/main.yml` copies `scripts/*-r2.sh` to `/opt/heimdall/scripts/`; systemd unit and `rollback.yml` reference the **destination** (unchanged).
- `services/enrichment-worker/.dockerignore` is default-deny; `scripts/tools/image-context-hash.mjs` mirrors its semantics for UAT image tags.
- `tests/design-system.test.ts` asserts exactly 17 `route.ts` files.
- `HD-035` originally listed ~15 pre-split `src/lib/*` paths; those were remapped in its plan before implementation.

## 4. Target Design

```text
src/
├── instrumentation.ts, middleware.ts     # Next.js root hooks (unchanged)
├── app/                                  # Pure App Router: layout, loading, pages, api/**/route.ts
├── styles/{globals,tokens}.css           # from src/app/
├── types/                                # from src/lib/types.ts, split by domain + index.ts barrel
├── shared/                               # isomorphic pure TS
│   ├── color-oklch.ts                    # rgbToOklch, classifyMenswearColorFamily
│   ├── deck-selection.ts, log-backfill-format.ts, media-url.ts, taste-lanes.ts
│   └── url-router.ts                     # parse/serialize/title (hook moved out)
├── hooks/{useAtelierRouter,useJobsPoller}.ts
├── components/
│   ├── ui/            HeimdallLoader, ImageLightbox
│   ├── today/         OutfitCard, LookDeckCycler, OutfitRenderActions
│   ├── planner/       WeekAndTripView
│   ├── laundry/       LaundryHub
│   ├── closet/        ClosetAndSimulator, OnboardingEnrichmentView, extract-garment-profile.ts
│   ├── queues/        QueuesHubView, ArchivedQueuePanel, CalibrationQueuePanel, StarterTriptychPanel
│   ├── taste/         TasteCalibratorModal
│   ├── settings/      ControlPlaneView
│   └── admin/         AdminJobQueuePanel, LogViewerPanel
└── lib/                                  # server/domain only, acyclic
    ├── core/          tenant-context, config, auth, media-store
    ├── db/            index.ts (Stage B: pool, schema, repositories, migrations/)
    ├── observability/ logger, opensearch-sink
    ├── styling/       engine, garment-rules, style-packs, taste-calibrator, weather
    ├── lookbook/      prompts, generator, triptych-baker, bake-queue
    ├── antigravity/   bridge, security
    ├── enrichment/    client, tagger, jobs, retag-queue (+ cycle-break leaf)
    └── jobs/          queue, handlers, bootstrap
scripts/
├── git-hooks/pre-push
├── ops/           backup-to-r2.sh, restore-from-r2.sh, sync-state-to-r2.sh, hydrate-state-from-r2.sh
├── runtime/       save-baked-lookbook.mjs
├── migrations/    migrate-to-multiuser.mjs
├── tools/         run-tests.mjs, image-context-hash.mjs, generate-architecture-diagram.mjs
└── verify/        style-packs.mjs, antigravity-security.mjs, job-queue.mjs, lib/compile-ts.mjs,
                   e2e/{parity,multitenant,enrichment,triptych}.mjs
infra/templates/   # from infra/templates/
services/enrichment-worker/
├── app.py         # thin FastAPI entrypoint (uvicorn app:app unchanged)
├── worker/        config, onnx_manager, imaging, color, segment, triptych (+ pipeline.py facade)
└── tests/test_worker.py
tests/
├── helpers/       env.ts, fixtures.ts, paths.ts (REPO_ROOT), register.cjs
├── invariants/    architecture-boundaries, architecture-diagram, design-system
├── api/, shared/, scripts/
└── lib/{antigravity,core,db,enrichment,jobs,lookbook,observability,styling}/
```

### Cycle breaks

1. **`jobs/queue.ts` → `jobs/handlers.ts` edge removed.** Default-handler registration moves to `src/lib/jobs/bootstrap.ts` (`ensureJobSystemReady()` = `registerDefaultJobHandlers()` + `ensureJobSchedulerStarted()`); `queue.ts` exposes a `globalThis`-stored default-handler initializer hook so `ensureJobSchedulerStarted()` keeps registering defaults when `bootstrap.ts` has been loaded (callers: `instrumentation.ts`, job-triggering API routes, tests, `verify-job-queue`).
2. **`enrichment/jobs.ts ↔ enrichment/retag-queue.ts`.** The read/dispatch helpers `retag-queue` needs from `enrichment-jobs` move behind a leaf/registration seam so the static graph is acyclic.

## 5. Ordered Execution Steps

- **Step 0:** persist this plan, add `HD-037` to the roadmap, capture parity baseline (`/tmp/heimdall-parity-pre-reorg.json`).
- **Phase 1:** `.idea/` → `.gitignore`; `src/styles/`; split `src/lib/types.ts` → `src/types/*`; move/split `media-url`, `taste-lanes`, `deck-selection`, `log-backfill-format`, `url-router` (+ `src/hooks/useAtelierRouter.ts`), `screenshot-oklch` (+ `src/components/closet/extract-garment-profile.ts`); extend `tsconfig.test.json`; add `tests/helpers/paths.ts` and `tests/invariants/architecture-boundaries.test.ts`.
- **Phase 2:** `git mv` server modules into domains; break both cycles; rewrite imports in `src/`, `tests/`, `scripts/verify-*.mjs`.
- **Phase 3:** group components; `@/` imports in `QueuesHubView`; mirror `tests/lib/**`, add `tests/shared/`, `tests/invariants/`.
- **Phase 4:** `deploy/templates` → `infra/templates`; group `scripts/`; shared `scripts/verify/lib/compile-ts.mjs`; update `package.json`, `Makefile`, CI, Ansible `src:`, `uat-ctl.sh`, `antigravity-security` saver path, admin copy, tests, diagram footer.
- **Phase 5:** split `pipeline.py` into `worker/` (keep a `pipeline.py` compatibility facade only if tests need it), move tests, update worker `Dockerfile`/`.dockerignore`, `test:worker`, CI.
- **Stage B (6A–6F):** as listed in the header; each commit green on `npm run test:all` + parity.

## 6. Verification & Test Plan

```bash
npm run typecheck
npm run test:all
DOCKER_BUILD=1 npm run build && test -f .next/server/instrumentation.js
node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-pre-reorg.json   # scripts/verify/e2e/parity.mjs before Phase 4
node scripts/tools/generate-architecture-diagram.mjs --check
node scripts/tools/image-context-hash.mjs web && node scripts/tools/image-context-hash.mjs worker
python3 -m py_compile services/enrichment-worker/app.py services/enrichment-worker/worker/*.py
npm run test:worker                                  # when worker venv present
docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
for f in scripts/ops/*.sh infra/uat/uat-ctl.sh scripts/git-hooks/pre-push; do bash -n "$f" || exit 1; done
(cd infra/ansible && ansible-playbook -i inventory/ci/hosts.yml --syntax-check playbooks/site.yml playbooks/deploy.yml playbooks/rollback.yml)  # when ansible present
```

## 7. Required Doc Updates

`AGENTS.md` (directory map, commands, paths — keep `<= 20,000` bytes), `README.md` (tree, links), `docs/HIGH_LEVEL_DESIGN.md`, `docs/LOW_LEVEL_DESIGN.md`, `docs/DESIGN_SYSTEM.md` (`src/styles/tokens.css`, component paths), `docs/VPS_DEPLOYMENT.md` (`infra/templates/`, `scripts/ops/`), `docs/ROADMAP_AND_BACKLOG.md` (`HD-037`, `HD-014`), local `findings.md` path references.

## 8. Open Questions

- None for Stage A. Stage B ordering may be re-sequenced around `HD-035` once that plan is approved.

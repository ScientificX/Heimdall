# HD-049 — Domain Subfolder Grouping for Decomposed Modules

- **Status:** Implemented (2026-12-21)
- **Date:** `2026-12-21`
- **Repo Baseline:** `f7ec279` (`main`) plus uncommitted verified `HD-047` / `HD-037` / `HD-048` working tree (do not reset)
- **Backlog IDs:** `HD-049`; extends `HD-048` (`src/lib/jobs/`, `src/lib/core/`, `src/components/mobile/today/`, `src/components/workspace/`)
- **Related / Supersedes:** [2026-12-21-stage-b2-and-mobile-structuring.md](2026-12-21-stage-b2-and-mobile-structuring.md) (`HD-048`), [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md)
- **Execution Order:** `Step 0` (persist plan & sync trackers) → `P1` (`src/lib/jobs/{handlers,queue}/`) → `P2` (`src/lib/core/auth/`) → `P3` (`src/components/mobile/today/{stage,dossier,sheets}/`) → `P4` (`src/components/workspace/tabs/`) → `P5` (boundary ratchets, docs & full verification)

---

## 1. Context & Product-Direction Rationale

After `HD-048` split the Stage B2 monoliths, three directories grew into 12–18 flat files with repeated filename prefixes (`handlers-*.ts`, `auth-*.ts`, `MobileStage*.tsx`, `Dossier*.tsx`), and `src/components/workspace/` mixes 3 shell files with 5 thin `*TabPanel.tsx` adapters. In addition, `src/lib/jobs/scheduler-loop.ts` (1 s queue tick) sat beside `src/lib/jobs/scheduler.ts` (60 s nightly pre-render cron), creating an avoidable naming trap. Grouping these clusters into cohesive subfolders makes ownership obvious in the file tree while preserving public import paths.

## 2. Locked Decisions & Non-Goals

- **Directory barrels (`index.ts`) for backend subsystems (`jobs/handlers/`, `jobs/queue/`, `core/auth/`):** Mirrors `src/lib/db/index.ts`, keeping existing `from "@/lib/jobs/queue"`, `from "../jobs/queue"`, `from "@/lib/jobs/handlers"`, and `from "@/lib/core/auth"` imports working with zero caller churn.
- **No barrel `index.ts` files for dynamically-imported UI subfolders** (`mobile/today/{stage,dossier,sheets}/`, `workspace/tabs/`): Direct leaf imports preserve `next/dynamic` chunk splitting.
- **Rename `scheduler-loop.ts` → `queue/ticker.ts`:** Distinguishes the 1 s job-queue ticker from top-level nightly `scheduler.ts` while keeping exported symbol names (`ensureJobSchedulerStarted`, `wakeScheduler`, `shutdownJobScheduler`) identical.
- **Kept flat (non-goals):** `src/shared/` (19 isomorphic modules matching `tests/shared/*.test.ts`), `src/hooks/` (13 flat client hooks), `src/lib/core/{config,config-schemas}.ts`, and already-clean 1–11 file directories. Zero behavior, API, schema, or visual changes.

## 3. Current Baseline, Constraints & Risks

- **Working-tree preservation:** Do not run `git reset`, `git checkout --`, `git stash`, or `git clean`; use file moves (`mv` / `fs.renameSync`) and remove old flat files so TypeScript/Node never shadows `foo/index.ts` with a lingering `foo.ts`.
- **CJS `export *` getter-only seam (`render-credits.ts`):** Fault-injection tests monkeypatch `refundRenderCreditByKey` on the defining module. `src/lib/jobs/queue/credit-settlement.ts` must import `../../core/auth/render-credits` directly, and `tests/api/jobs-triptych-enrichment-upload.test.ts` + `tests/lib/jobs/render-credit-settlement.test.ts` must require `@/lib/core/auth/render-credits`.
- **Standalone `compileTs()` explicit entrypoints:** `scripts/verify/job-queue.mjs` compiles explicit `.ts` paths without `@/` aliases; update its 3 entries to `jobs/queue/index`, `jobs/handlers/index`, and `core/auth/index`.
- **Import specifier & acyclicity rules:** Relative imports only inside `src/{types,shared,lib}/**`; `@/` alias imports only inside `src/{app,components,hooks}/**`; zero circular imports.
- **Design-system comment scan:** Keep banned class tokens out of all `.tsx` comments and code.

## 4. Target Design

### Phase 1 — `src/lib/jobs/`
- Root: `bootstrap.ts`, `scheduler.ts` (60 s nightly pre-render cron)
- `handlers/`: `index.ts` (from `handlers.ts`), `render.ts` (`handlers-render.ts`), `bake-flush.ts` (`handlers-bake-flush.ts`), `upload.ts` (`handlers-upload.ts`), `enrichment.ts` (`handlers-enrichment.ts`), `logs.ts` (`handlers-logs.ts`)
- `queue/`: `index.ts` (from `queue.ts`), `errors.ts`, `spool.ts`, `state.ts`, `db.ts`, `credit-settlement.ts`, `recovery-and-prune.ts`, `external-reconciler.ts`, `worker-loop.ts`, `ticker.ts` (from `scheduler-loop.ts`)

### Phase 2 — `src/lib/core/`
- Root: `config.ts`, `config-schemas.ts`, `media-store.ts`, `nightly-scheduler-state.ts`, `tenant-context.ts`
- `auth/`: `index.ts` (from `auth.ts`), `crypto.ts` (`auth-crypto.ts`), `http.ts` (`auth-http.ts`), `users-db.ts`, `sessions-and-ratelimit.ts`, `invites.ts`, `render-credits.ts`

### Phase 3 — `src/components/mobile/today/`
- Root: `MobileTodayStage.tsx`, `useMobileStageController.ts`
- `stage/`: `MobileStagePlate.tsx`, `MobileStageSlide.tsx`, `MobileStageActionDock.tsx`, `MobileStageMicroBars.tsx`, `MobileStageRecoveryStates.tsx`, `MobileStageBootSkeleton.tsx`
- `dossier/`: `MobileOutfitDossierSheet.tsx`, `DossierSpecimenList.tsx`, `DossierStudioAndMetrics.tsx`, `DossierMetricsFold.tsx`
- `sheets/`: `MobileOccasionSheet.tsx`, `MobileWeatherSheet.tsx`, `MobileShortlistCompareSheet.tsx`

### Phase 4 — `src/components/workspace/`
- Root: `DesktopWorkspace.tsx`, `DesktopCommandHeader.tsx`, `workspace-panel-context.ts`
- `tabs/`: `ClosetTabPanel.tsx`, `ConfigTabPanel.tsx`, `LaundryTabPanel.tsx`, `QueuesTabPanel.tsx`, `WeekTabPanel.tsx`

## 5. Ordered Execution Steps

1. **Step 0 — Persist plan & sync trackers:** Write this plan, add `HD-049` to `docs/ROADMAP_AND_BACKLOG.md`, cross-link `HD-048`, and note in local `findings.md` if present.
2. **P1 — Group `src/lib/jobs/{handlers,queue}/`:** Move 16 files, update relative imports and `@module`/switchboard docblocks, update `scripts/verify/job-queue.mjs`, remove old flat files, run `npm run typecheck && npm run test:all`.
3. **P2 — Group `src/lib/core/auth/`:** Move 7 files, update relative imports and `@module`/switchboard docblocks, update the 3 `render-credits` seams and `scripts/verify/job-queue.mjs`, remove old flat files, run `npm run typecheck && npm run test:all`.
4. **P3 — Group `src/components/mobile/today/{stage,dossier,sheets}/`:** Move 13 files, update `@/` imports (preserving `next/dynamic`), update `tests/invariants/mobile-experience.test.ts` (`readDirConcat` recursive walk + updated paths), remove old flat files, run `npm run typecheck && npm test`.
5. **P4 — Group `src/components/workspace/tabs/`:** Move 5 `*TabPanel.tsx` files, update `DesktopWorkspace.tsx`, `MobileWorkspace.tsx`, and `tests/invariants/mobile-feature-parity.test.ts`, remove old flat files, run `npm run typecheck && npm test`.
6. **P5 — Ratchet boundaries, sync docs & verify:** Add subfolder guardrails to `tests/invariants/architecture-boundaries.test.ts`, update `AGENTS.md` (`<= 20,000` bytes), `README.md`, `docs/HIGH_LEVEL_DESIGN.md`, `docs/LOW_LEVEL_DESIGN.md`, `docs/DESIGN_SYSTEM.md`, flip `HD-049` to `Implemented (2026-12-21)`, and run full verification.

## 6. Verification & Test Plan

- `npm run typecheck`
- `npm run test:all` (covers `architecture-boundaries`, `mobile-experience`, `mobile-feature-parity`, `render-credit-settlement`, `job-queue.mjs`, `style-packs.mjs`, `antigravity-security.mjs`)
- `DOCKER_BUILD=1 npm run build && test -f .next/server/instrumentation.js` (confirm `/` First Load JS remains ~`135 kB`)
- `test ! -f /tmp/heimdall-parity-hd048.json || node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-hd048.json`
- `node scripts/tools/generate-architecture-diagram.mjs --check`
- `test "$(wc -c < AGENTS.md)" -le 20000`
- `for f in scripts/ops/*.sh infra/uat/uat-ctl.sh scripts/git-hooks/pre-push; do bash -n "$f" || exit 1; done`

## 7. Required Doc Updates

- `AGENTS.md` (Section 6 directory/Stage B2 bullet, `<= 20,000` bytes)
- `README.md` (directory map if referencing flat files)
- `docs/HIGH_LEVEL_DESIGN.md` & `docs/LOW_LEVEL_DESIGN.md` (module paths)
- `docs/DESIGN_SYSTEM.md` (§6 mobile paths)
- `docs/ROADMAP_AND_BACKLOG.md` & this plan (`Implemented (2026-12-21)`)

## 8. Open Questions

None — all 4 phases approved (`2026-12-21`).

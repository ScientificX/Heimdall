# HD-048 — Stage B2 Module Decomposition, Mobile View Layer Structuring & Diagnostic Readability

- **Status:** Implemented (2026-12-21)
- **Date:** `2026-12-21`
- **Repo Baseline:** `f7ec279` (`main`) plus uncommitted verified baseline work from `HD-047` and `HD-037` boundary hardening (do not reset)
- **Backlog IDs:** `HD-048`; extends `HD-037` (Stage B2 follow-up) and refactors `HD-047` mobile view layer (`src/components/mobile/**`) without visual/behavior regression
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-18-folder-structure-and-modularization.md](2026-12-18-folder-structure-and-modularization.md) (`HD-037`), [2026-12-20-mobile-field-edition-ux.md](2026-12-20-mobile-field-edition-ux.md) (`HD-047`), [2026-12-21-domain-subfolder-grouping.md](2026-12-21-domain-subfolder-grouping.md) (`HD-049`), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md)
- **Execution Order:** `Step 0` (persist plan, trackers & parity baseline) → `P1` (shared catalogs, headless hooks & desktop wiring) → `P2` (mobile `shell/`, `today/`, `plan/`, `care/`, `closet/` restructuring & `next/dynamic` chunk fixes) → `P3` (`ControlPlaneView` split & `<768px` `mobile.config.*` foldability) → `P4` (`src/app/page.tsx` & `src/app/admin/page.tsx` splits) → `P5` (`src/lib/db/repo/*` & `src/lib/core/*` splits) → `P6` (`src/lib/jobs/{queue,handlers}` splits) → `P7` (orientation headers, boundary/LOC ratchet, docs & full verification)

---

## 1. Context & Product-Direction Rationale

Following `HD-037` (runtime boundary layering) and `HD-047` (Mobile Field Edition `<768px` view layer), two compounding maintainability gaps remain:

1. **Flat mobile view layer, duplicated logic & defeated `next/dynamic` boundaries:** `src/components/mobile/` holds 15 flat files up to `1,288` LOC (`MobileTodayStage.tsx`, `MobileClosetView.tsx`), duplicates ~420+ LOC of desktop state/metadata (`DayMode` tables, Closet controller, Trip Capsule solver, Care wash-load ledger), and breaks code splitting via static cross-imports (`MobileWorkspace` importing `MOBILE_DAY_MODES` from `MobileOccasionSheet`; `MobileTodayStage` statically importing dossier/compare sheets).
2. **Remaining Stage B2 monoliths & missing diagnostic signposts:** `src/app/page.tsx` (`1,929` LOC), `src/app/admin/page.tsx` (`1,859` LOC), `ControlPlaneView.tsx` (`1,615` LOC), `src/lib/db/repositories.ts` (`1,611` LOC), `src/lib/core/auth.ts` (`1,321` LOC), `src/lib/jobs/queue.ts` (`3,763` LOC), and `src/lib/jobs/handlers.ts` (`1,109` LOC) concentrate unrelated failure domains without top-of-file triage maps or state-machine diagrams, making 15–30 second fault localization difficult.

## 2. Locked Decisions & Non-Goals

- **Two equal mandatory objectives:** (1) Structural decomposition + `<768px` domain sub-folders + chunk boundary fixes + `mobile.config.*` `FoldRegion` drawers; (2) Human-first diagnostic readability (top-of-file orientation docblocks, facade triage switchboards, 5 inline ASCII lifecycle diagrams, extracted predicates replacing prop-soup/nested ternaries, and numbered visual-region JSX banners).
- **Zero `.md` files inside `src/`:** All module documentation lives in `.ts`/`.tsx` comments so Docker build contexts stay clean.
- **Zero behavior or visual regressions:** Preserve exact `0-diff` Top-75 `menswear` parity, all `18` API route handlers, all Graphic Realism design-system invariants (including inside comments), all `DialogSurface` history semantics, and all `mobile-layout.mjs` / `first-paint.mjs` DOM attributes.
- **Strict runtime & import boundaries:** Relative imports only inside `src/{types,shared,lib}/**`; `@/` alias imports only inside `src/{app,components,hooks}/**`; zero cycles across `src/**`; zero `src/lib/**` imports from client code.
- **Non-goals:** Changing styling engine scoring, altering database schemas, changing API contracts/payloads, or modifying live infrastructure.

## 3. Current Baseline, Constraints & Risks

- **Working-tree preservation:** Existing uncommitted `HD-047` and `HD-037` boundary-hardening edits are the verified baseline; do not run `git reset`, `git checkout --`, `git stash`, or `git clean`.
- **Standalone verification compilation:** `scripts/verify/{style-packs,antigravity-security,job-queue}.mjs` compile `src/lib/**` and `src/shared/**` without `@/` path aliases.
- **SQLite & `seed_catalog.json` lockstep:** All `BEGIN IMMEDIATE ... COMMIT` transactions stay strictly synchronous; `garments`/`lookbooks` mutations keep `seed_catalog.json` and `ctx.lastSeedMtimeMs` synchronized; staging tables never call `invalidateContextCaches()`.
- **Global singletons:** Preserve `globalThis.__heimdallJobQueue` and `globalThis.__heimdallDefaultJobHandlerRegistrar` keys referenced by `tests/helpers/env.ts`.
- **Design-system comment scan:** `tests/invariants/design-system.test.ts` scans entire `.tsx`/`.css` text including comments for banned styling class names.
- **SSR & `first-paint.mjs` Gate 1:** `src/app/page.tsx` must retain `useMobileViewport`, `<MobileWorkspace`, and synchronous `<WorkspaceBootFrame` while `!state`.
- **`AGENTS.md` byte cap:** Must remain `<= 20,000` bytes.

## 4. Target Design

### Shared Isomorphic Modules & Headless Hooks
- `src/shared/day-modes.ts` — canonical `DAY_MODE_CATALOG` + `getDayModeMeta()`.
- `src/shared/care-ledger.ts` — wash-load predicates, ledger model builder, `LAUNDRY_STATE_META`, and `partitionLaundryBuckets` (re-exported from `src/shared/mobile-stage.ts`).
- `src/shared/closet-catalog.ts` — filter/upload constants (all 15 color families incl. `pink` & `rust_terracotta`), `filterClosetGarments()`, `countFallbackTaggedGarments()`, `resolvePinToTodayMode()`.
- `src/shared/sub-vibes.ts` — export `LiveSlotSwapFeedback`; wire desktop `OutfitCard.tsx` and `WeekAndTripView.tsx`.
- `src/shared/mobile-stage.ts` — add `canRestoreFocusedArchiveOutfit()` and `shouldFlagMobileSysAttention()`.
- `src/shared/foldability.ts` — register `"mobile.config"` `FoldViewKey` and 5 `MOBILE_CONFIG_*_UNIT` IDs.
- `src/hooks/{dialog-transition,useTripPlanner,useClosetController,useWorkspaceOrchestrator}.ts` & `src/components/ui/SliceFrameLoader.tsx`.

### Mobile View Layer (`src/components/mobile/{shell,today,plan,care,closet}/`)
- Zero loose depth-2 files in `src/components/mobile/`; every file `<= 360` LOC.
- `shell/`: `MobileWorkspace.tsx`, `MobileShell.tsx`, `MobileSystemSheet.tsx`, `MobileArchivedLoadingSheet.tsx`.
- `today/`: `MobileTodayStage.tsx`, `useMobileStageController.ts`, `MobileStageMicroBars.tsx`, `MobileStagePlate.tsx`, `MobileStageActionDock.tsx`, `MobileStageRecoveryStates.tsx`, `MobileStageBootSkeleton.tsx`, `MobileOutfitDossierSheet.tsx`, `DossierSpecimenList.tsx`, `DossierStudioAndMetrics.tsx`, `MobileOccasionSheet.tsx`, `MobileWeatherSheet.tsx`, `MobileShortlistCompareSheet.tsx`.
- `plan/`: `MobilePlanView.tsx`, `MobileAgendaRow.tsx`, `MobileTripCapsulePanel.tsx`.
- `care/`: `MobileCareView.tsx`, `MobileCareGarmentRow.tsx`.
- `closet/`: `MobileClosetView.tsx`, `MobileClosetGrid.tsx`, `MobileQuickUploadForm.tsx`, `MobileClosetFilterSheet.tsx`, `MobileGarmentSheet.tsx`.

### Desktop UI Splits
- `src/components/settings/`: split `ControlPlaneView.tsx` into `ProfileAndSecuritySection.tsx`, `FeatureFlagsSection.tsx`, `GatewayAndLocationSection.tsx`, `TasteAndAuditSection.tsx` + `<768px` `FoldRegion` wrappers.
- `src/app/page.tsx` → `src/hooks/useWorkspaceOrchestrator.ts`, `src/components/workspace/{DesktopWorkspace,DesktopCommandHeader}.tsx`, `src/components/today/DesktopTodayView.tsx`.
- `src/app/admin/page.tsx` → `src/components/admin/{admin-types.ts,AdminUsersAndInvitesPanel.tsx,AdminGatewayPoliciesPanel.tsx,AdminAntigravityGuardrailsPanel.tsx,AdminObservabilityPanel.tsx}`.

### Backend Splits (relative imports, strict DAG, 100% re-export compatibility)
- `src/lib/db/repositories.ts` → retired into `src/lib/db/repo/{garments,laundry-and-wear,lookbooks,archives,calibration}.ts` re-exported from `src/lib/db/index.ts`.
- `src/lib/core/auth.ts` → `src/lib/core/{users-db,sessions-and-ratelimit,invites,render-credits,auth}.ts` (`buildCurrentUserPayload` hosted in `auth.ts` to keep DAG acyclic).
- `src/lib/jobs/queue.ts` → `src/lib/jobs/{state,db,credit-settlement,recovery-and-prune,external-reconciler,worker-loop,queue}.ts` (scheduler hooks registered in `state.ts` to keep DAG acyclic).
- `src/lib/jobs/handlers.ts` → `src/lib/jobs/{handlers-render,handlers-bake-flush,handlers-upload,handlers}.ts`.

### Diagnostic Readability Standard
- Orientation docblocks (`@module`, `OWNS:`, `COLLABORATORS:`, `INVARIANTS & TRAPS:`, `DEBUG TRIAGE`) across all enforced zones.
- Triage switchboard headers on `src/app/page.tsx`, `src/app/admin/page.tsx`, `MobileWorkspace.tsx`, `DesktopWorkspace.tsx`, `src/lib/db/index.ts`, `src/lib/core/auth.ts`, `src/lib/jobs/queue.ts`, and `src/lib/jobs/handlers.ts`.
- 5 inline ASCII lifecycle/precedence diagrams: `useMobileStageController.ts`, `useWorkspaceOrchestrator.ts`, `render-credits.ts` & `credit-settlement.ts`, `worker-loop.ts` & `external-reconciler.ts`, and `garments.ts` & `lookbooks.ts`.

## 5. Ordered Execution Steps

1. **Step 0:** Persist this plan, sync `docs/ROADMAP_AND_BACKLOG.md`, cross-link `HD-037`/`HD-047`, note in local `findings.md`, and capture `/tmp/heimdall-parity-hd048.json`.
2. **P1:** Shared catalogs, headless hooks, `SliceFrameLoader`, desktop wiring, and unit tests.
3. **P2:** Mobile domain sub-folders, `next/dynamic` sheet/chunk fixes, remove flat mobile files, update `mobile-experience.test.ts` and `mobile-feature-parity.test.ts`.
4. **P3:** `ControlPlaneView` split & `<768px` `mobile.config.*` `FoldRegion` drawers + `foldability.test.ts`.
5. **P4:** `src/app/page.tsx` and `src/app/admin/page.tsx` splits + parity test list sync.
6. **P5:** `src/lib/db/repo/*` and `src/lib/core/*` backend splits + `npm run test:verify`.
7. **P6:** `src/lib/jobs/{queue,handlers}` splits + `npm run test:verify`.
8. **P7:** Remaining orientation headers, `architecture-boundaries.test.ts` ratchet (depth-2 mobile ban, orientation headers, per-zone LOC ceilings), docs sync, and full final verification gate.

## 6. Verification & Test Plan

- Per-phase gate: `npm run typecheck && npm test` (plus `npm run test:verify` after P5 and P6).
- Final gate:
  - `npm run typecheck`
  - `npm run test:all`
  - `DOCKER_BUILD=1 npm run build && test -f .next/server/instrumentation.js`
  - `node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-hd048.json`
  - `node scripts/tools/generate-architecture-diagram.mjs --check`
  - `node scripts/tools/image-context-hash.mjs web && node scripts/tools/image-context-hash.mjs worker`
  - `test "$(wc -c < AGENTS.md)" -le 20000`
  - `bash -n` on `scripts/ops/*.sh`, `infra/uat/uat-ctl.sh`, and `scripts/git-hooks/pre-push`

## 7. Required Doc Updates

- `AGENTS.md` (Section 2 boundary note & Section 6 directory map, `<= 20,000` bytes)
- `README.md` (directory map)
- `docs/HIGH_LEVEL_DESIGN.md` & `docs/LOW_LEVEL_DESIGN.md` (updated module layouts)
- `docs/DESIGN_SYSTEM.md` (§6 mobile paths & §7 `mobile.config.*` fold units)
- `docs/ROADMAP_AND_BACKLOG.md` & `findings.md` *(local only)*

## 8. Open Questions

None — full scope, module boundaries, DAG cycle-break seams, LOC ceilings, and verification gates are locked.

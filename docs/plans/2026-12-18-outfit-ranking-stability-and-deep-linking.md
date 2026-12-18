# Deterministic Outfit Tie-Breaking & `signatureHash` Deep Linking

- **Status:** Implemented
- **Date:** `2026-12-18`
- **Repo Baseline:** `e0c6264` (`main`) + pre-existing uncommitted working tree (job-queue Phase 3–4 & related updates)
- **Backlog IDs:** `HD-034`
- **Related:** [../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md](../LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md) (`HD-013`), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md)
- **Execution Order:** Baseline parity capture → Tracker sync (`HD-034`) → Engine tie-breaker & `resolveFocusedOutfit` → `/api/state` & `url-router.ts` → `deck-selection.ts` + `LookDeckCycler.tsx` + `page.tsx` → Tests, docs & verification

---

## 1. Context & Product-Direction Rationale

Clicking `[REGEN]` on an outfit in the Today view (`LookDeckCycler` or Top-5) dispatches `direct_render_outfit` with `regenerate: true`, saves the replacement lookbook with `createdAt = now`, and triggers `fetchFullState()`. Because `getAllLookbooks()` sorts `ORDER BY created_at DESC, rowid ASC` (needed so `getLookbookIndex()` selects the newest render on duplicate rows) and `generateRankedOutfits()` previously sorted solely by `hasLookbook` and rounded integer `totalScore` without a tie-breaker, the newly regenerated lookbook jumped ahead of tied outfits into an earlier `todayOutfits` index (and could even flip winners in `usedTopTr` diversity pruning or `solveFiveDayWeek()`). Meanwhile, `src/shared/url-router.ts`, `LookDeckCycler.tsx`, and `page.tsx` tracked the selected look solely by 1-based positional index (`?look=N` / `mobileSlideIdx`), causing React to swap a completely different outfit into view on refresh.

Combining a deterministic `signatureHash` tie-breaker with `?outfit=<signatureHash>` deep linking eliminates both the spurious board reshuffling and positional jumps—even when an outfit's rank genuinely shifts (first-time cutout render `+2.2` `tasteScore`, background bake-queue flush, weather refresh, or reload/bookmarking).

---

## 2. Locked Decisions & Non-Goals

- **Deterministic tie-breaker + `?outfit=<signatureHash>` deep linking:** Apply both fixes together. Keep `getAllLookbooks()` sorted `ORDER BY created_at DESC, rowid ASC` (`src/lib/db/index.ts`) so image resolution remains newest-first; tie-break `generateRankedOutfits()` and `packTripCapsule()` by preferring `lookbookMatchType === "exact"` over `"semantic_twin"` and then ascending `signatureHash` (`compareSignatureHashAsc`).
- **Separate `?outfit=` query param:** Keep `?look=N` as a legacy numeric fallback rather than overloading `?look=` so all-digit 14-char SHA-1 hashes (`^[a-zA-Z0-9_-]{6,64}$`) cannot be misparsed as numeric indices.
- **Full `/api/state` off-board resolution:** When `?outfit=<signatureHash>` is absent from the Top-75 `todayOutfits` board, resolve it on `/api/state` (both `slim=1` and full responses) across `lookbooks`, `bake_queue`, `archived_combinations`, and combinatorial candidates—surfacing ranked #76+ or diversity-skipped combos and explaining unavailable combos (`archived`, `in_laundry`, `inactive_scope`, `mode_or_weather_veto`, `pin_mismatch`, `not_found`).
- **No new API routes & client bundle isolation:** Reuse `GET /api/state` (route count stays `17`). Keep `src/shared/url-router.ts` and `src/shared/deck-selection.ts` free of `node:*` imports, and keep `src/lib/styling/engine.ts` free of `src/lib/lookbook/bake-queue.ts` imports to avoid circular dependencies and preserve standalone `scripts/verify/e2e/parity.mjs` compilation.
- **Approved parity exception:** Tie-break ordering in `generateRankedOutfits()` / `packTripCapsule()` changes tied rank positions once relative to pre-change `verify-parity.mjs` snapshots while preserving identical `totalScore` values.

---

## 3. Current Baseline, Constraints & Risks

- Pre-existing uncommitted edits on disk (`src/app/api/state/route.ts`, `src/app/page.tsx`, `src/types/index.ts`, `docs/`) must be preserved intact.
- `tests/lib/db.test.ts` asserts `getAllLookbooks()` returns newest `created_at` first.
- `src/lib/styling/engine.ts` must only use relative imports (`./...`) for `scripts/verify/e2e/parity.mjs`.
- Client slim-fetch loops can occur if off-board `focusedOutfit` resolutions are not cached alongside `clientCacheRef` in `src/app/page.tsx`.
- `LookDeckCycler.tsx` and `page.tsx` must respect `docs/DESIGN_SYSTEM.md` (`0px` corners, `0ms` snaps, `320px+` mobile widths) and React Rules of Hooks.

---

## 4. Target Design

1. **Types (`src/types/index.ts`):** Add `FocusedOutfitStatus` (`in_board`, `outside_top_limit`, `diversity_skipped`, `archived`, `in_laundry`, `inactive_scope`, `mode_or_weather_veto`, `pin_mismatch`, `not_found`) and `FocusedOutfitResolution`.
2. **Engine (`src/lib/styling/engine.ts`):**
   - Add `exact > semantic_twin > compareSignatureHashAsc()` tie-breaker to `generateRankedOutfits()` and `packTripCapsule()` so exact 1:1 lookbooks are never displaced by tied semantic twins.
   - Extract `assignSlotsFromResolvedGarments()` from `reconstructSlotsFromLookbook()`.
   - Extend `generateRankedOutfits()` options with `inspectHash` / `onInspectHash` (without changing its `ScoredOutfit[]` return type).
   - Export `resolveFocusedOutfit()` and `KnownOutfitComboRef`.
3. **State API (`src/app/api/state/route.ts`):** Validate optional `?outfit=` with `isValidSignatureHash()` (`400` if invalid), keep `todaySolveCache` keyed without `focusHash`, lazily run `resolveFocusedOutfit()` when missing from `todayOutfits`, and include `focusedOutfit` in both `slim=1` and full payloads.
4. **Router & Selection (`src/shared/url-router.ts`, `src/shared/deck-selection.ts`):**
   - Add `outfit: string | null` to `AtelierRouteState` (`normalizeOutfitHashParam()`, auto-enable `view: "deck"` when `?outfit=` is provided on Today without `view`, serialize `outfit` instead of `look`, expose `routeRef`).
   - Add pure `resolveDeckSelection()`, `resolveMobileSlideIndex()`, and `resolveAdjacentDeckIndex()` in `src/shared/deck-selection.ts`.
5. **UI (`src/components/today/LookDeckCycler.tsx`, `src/app/page.tsx`):**
   - `LookDeckCycler` resolves active cards by `signatureHash`, upgrades legacy `?look=N` URLs (`replace: true`), anchors Look `#1` across background refreshes, renders inline telemetry bars and recovery states for filtered/off-board/unavailable deep links, and advances cleanly on archive or non-brief wear.
   - `page.tsx` sends `?outfit=` when needed, caches `focusedOutfit`, anchors active outfits across actions in both Deck and Top-5 (mobile carousel + desktop scroll), and disables auto-casual relaxation on explicit `?outfit=` links.

---

## 5. Ordered Execution Steps

1. Capture pre-change `verify-parity.mjs` baseline snapshot (when `data/` exists).
2. Persist this plan and update `docs/ROADMAP_AND_BACKLOG.md` (`HD-034`) and `docs/LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md`.
3. Add `FocusedOutfitStatus` / `FocusedOutfitResolution` to `src/types/index.ts`.
4. Add tie-breakers, `assignSlotsFromResolvedGarments`, `inspectHash`, and `resolveFocusedOutfit()` to `src/lib/styling/engine.ts`.
5. Extend `GET /api/state` (`src/app/api/state/route.ts`) and `src/shared/url-router.ts`.
6. Create `src/shared/deck-selection.ts` and update `src/components/today/LookDeckCycler.tsx` + `src/app/page.tsx`.
7. Add unit and API tests (`engine.test.ts`, `url-router.test.ts`, `deck-selection.test.ts`, `state-and-actions.test.ts`).
8. Update `docs/LOW_LEVEL_DESIGN.md` and flip plan/roadmap status to `Implemented`.
9. Run `npm run typecheck`, `npm test`, `npm run test:verify`, `DOCKER_BUILD=1 npm run build`, and parity diff verification.

---

## 6. Verification & Test Plan

- `npm run typecheck` — zero TypeScript errors across all server and `.tsx` files.
- `npm test` — all `tests/**/*.test.ts` suites pass (including `design-system.test.ts`, `engine.test.ts`, `url-router.test.ts`, `deck-selection.test.ts`, `state-and-actions.test.ts`, `db.test.ts`).
- `npm run test:verify` — `verify-{style-packs,antigravity-security,job-queue}.mjs` pass.
- `DOCKER_BUILD=1 npm run build` — Next.js standalone production build passes.
- `scripts/verify/e2e/parity.mjs` — compare before/after snapshots to verify identical `totalScore` multisets and only approved tie-break reordering, and verify `--compare` on the updated snapshot exits `0`.

---

## 7. Required Doc Updates

- `docs/LOW_LEVEL_DESIGN.md`: document `?outfit=` query parameter in Section 4.6 and `outfit` / `focusedOutfit` in Section 5.1 (`GET /api/state`).
- `docs/ROADMAP_AND_BACKLOG.md`: add and finalize `HD-034`.
- `docs/LOOKBOOK_REGEN_AND_QUEUE_PACKING_PLAN.md`: link `HD-034` follow-up.

---

## 8. Open Questions

None.

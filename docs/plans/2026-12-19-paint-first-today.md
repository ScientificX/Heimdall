# HD-041 — Paint-First Today Boot: Defer the 75-Look Board and Five-Day Solve

- **Status:** Implemented (2026-12-19; Phases 0–3 + 5; Phase 4 not triggered)
- **Date:** `2026-12-19`
- **Repo Baseline:** `3e339cf` (`main`) — includes `HD-040` (`7159b24`) and the HD-041/HD-042 plan records
- **Backlog IDs:** `HD-041`; addresses the first-paint slice of `findings.md` [H-16] and the staged-read races covered by [H-24]
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-18-scheduler-nightly-pre-render.md](2026-12-18-scheduler-nightly-pre-render.md) (the cold-load hoist and timing baseline), [2026-12-19-mobile-experience-hardening.md](2026-12-19-mobile-experience-hardening.md) (landed in `7159b24`; supplies the shell baseline), [2026-12-19-just-rendered-view.md](2026-12-19-just-rendered-view.md), [2026-12-18-outfit-ranking-stability-and-deep-linking.md](2026-12-18-outfit-ranking-stability-and-deep-linking.md), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (small shared UI primitive; no fold state in the read model), [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md) & [2026-12-21-hd046-implementation-milestones.md](2026-12-21-hd046-implementation-milestones.md) (`HD-046` `P01`–`P12` follow-up covering the `[H-16]` scoring hot path, view-scoped post-mutation refreshes + `?compact=1` board, and dynamic chunk deduplication)
- **Execution Order:** Phase 0 baseline → Phase 1 paint-first frame → Phase 2 one-solve staged state views → Phase 3 bundle boundary → Phase 4 conditional fast preview → Phase 5 verification and docs

**Suggested landing slices:** (1) paint-first SSR frame + in-frame boot skeleton against the existing data path; (2) `/api/state` views, one cached `TodaySolve`, client coordinator and deferred Week; (3) dynamic non-Today bundles; (4) conditional fast preview only if measurement demands it. Each slice can be reviewed and verified independently. Keep the legacy full/`slim` response working until its callers have moved.

---

## 1. Context & Product-Direction Rationale

The first screen after opening Heimdall is Today. Today should paint its real header, navigation and outfit frame first, then fill in the current pick. It currently paints a full-screen boot loader until one large `/api/state` response arrives; that response first computes the current mode's 75-look board and then the five-day plan, and also contains the data for every other tab.

**Measure the right paint.** The boot chassis already paints before the API responds, so an FCP-only improvement could look good while the user still stares at a loader. This plan reports three distinct points:

| Point | Meaning |
| :--- | :--- |
| **Shell paint** | First pixel of the real workspace chrome and Today frame — not the boot chassis. Guardrail: browser FCP for that real frame. |
| **First real Today** | First genuine `ScoredOutfit` card rendered for the current mode and inputs. This is the primary user-facing target. |
| **Board / Week ready** | The 75-look Spotlight board / five-day plan is available. Both are explicitly later states. |

### Baseline (before implementation)

| Observation | Current baseline | Source / where |
| :--- | :--- | :--- |
| The initial client fetch asks for the full snapshot, including week | `fetchFullState()` sets `includeWeek=1` and is started from a post-hydration `useEffect` | `src/app/page.tsx` — `fetchFullState`, initial effect |
| The initial response computes the board and then the week | `generateRankedOutfits(..., { limit: 75 })`, followed by `solveFiveDayWeek()` (five more `generateRankedOutfits` calls, limit 8 each) | `src/app/api/state/route.ts`; `src/lib/styling/planners.ts` — `solveFiveDayWeek` |
| No real content until that response | While `state === null`, the page returns `<HeimdallBootChassis variant="workspace" />`; the HTML/FCP loader is not the workspace | `src/app/page.tsx` — pre-state return |
| `slim=1` is not a first-paint path | It still serializes all 75 outfits and still performs the full board solve | `src/app/api/state/route.ts` — slim branch |
| All tabs are in the first JS request | `page.tsx` statically imports Today, Deck, Closet, Queues, Settings, Week, Laundry, Calibrator, Just Rendered and archive components | `src/app/page.tsx` top-level imports |
| Measured initial route JS (after HD-040) | **210 kB First Load JS** reported by `next build`; **785.4 KiB raw / 206.1 KiB gzip** across all `/page` route chunks, including the 93.2 KiB-gzip route chunk. All tab components still load eagerly. | `DOCKER_BUILD=1 npm run build` at `3e339cf`, `2026-12-19`; sum of `.next/app-build-manifest.json` `/page` JS chunks |
| Isolated cold profile after the HD-001 config hoist | Today's 75 board ≈ **0.7 s**; adding the five-day solve makes the full request ≈ **3.5 s** (week ≈ **2.8 s**) | HD-001 addendum in [findings.md](../../findings.md), `magio`-shaped 133 garments / 167 lookbooks |

Those timings are lab measurements from an in-process solve against an isolated copy, not a live-user RUM baseline. Phase 0 replaces them with a repeatable browser + server baseline against the exact implementation being changed.

### The `limit` trap

Simply changing `limit: 75` to `limit: 5` does **not** make scoring cheaper. `generateRankedOutfits()` scores every eligible pre-baked lookbook and every eligible combinatorial candidate, sorts the full scored set, and only then takes a diversity-filtered slice (the `limit` check is in the final diversity loops). A limit-5 request still pays the candidate-search cost. Calling limit 5 and then limit 75 with different cache entries would pay it twice.

So the useful split is not “calculate five instead of 75”. It is:

1. **One** existing `limit: 75` solve, kept server-side as the authoritative board.
2. Return only its first five outfits for the initial Today paint, and the rest from that same cached solve when Deck needs them.
3. Do not calculate or send the five-day plan until it is asked for.
4. Do not download, parse or execute non-Today UI before the first real Today card.

A cheap *provisional* lookbook preview is a separate, conditional optimisation (Phase 4) if measurement shows the remaining single solve still misses the first-real-Today budget. It would not be called Top 5.

**What HD-001 did — and did not do — for this plan:** HD-001 did not make first paint independent of state and is not a strict prerequisite for this refactor. It cut the cost of the solve that remains: hoisting `loadConfig()` out of `scoreOutfitCandidate()` took today's 75-look board from roughly 2.2 s to 0.7 s on the isolated profile, and moving the existing today/week caches to `globalThis` with in-flight promise coalescing stopped concurrent cold requests running the same solve twice. That headroom is what lets HD-041 keep one authoritative limit-75 solve and split the request around it instead of changing scoring for first paint. HD-001 did **not** defer the five-day solve (still ~2.8 s), shrink the response or page JS, or stop the page rendering the boot chassis until everything returns. Those are HD-041's work.

The mobile shell work is already touching `page.tsx`, so making the page paint before data is cheapest before that file gains another set of changes. This plan changes presentation and read models only; ranking output stays identical.

### Visual preview — before and after (proposed concept boards)

These are illustrative state mockups, **not recordings or implemented UI**. Stage labels are schematic; the 0.7 s and 2.8 s figures are isolated HD-001 solve measurements, not end-to-end browser timings. The HD-040 mobile shell is now landed (`7159b24`) and is the visual baseline.

![01 — Before/after storyboard: boot gate versus shell, Today head, Deck and Week](../assets/first-paint-hd041/01-before-after-storyboard.png)

![02 — Proposed after sequence: real frame, five looks, then Deck and Week on demand](../assets/first-paint-hd041/02-after-sequence.png)

![03 — Critical path before and after: one full-snapshot request versus staged views](../assets/first-paint-hd041/03-critical-path-before-after.png)

![04 — Animated before/after loop: the frame paints first](../assets/first-paint-hd041/04-first-paint-loop.gif)

**The loader compromise (05–06).** Keep the boot sequence's visual language, but scope it to Today's loading card. The real header, occasion rail, tabs and bottom nav are already live; only the card waits. The four-stage rail labels its work explicitly (`FRAME & CHROME [LIVE]`, `TODAY HEAD [RANKING]`, `DECK BOARD [ON DEMAND]`, `5-DAY PLAN [ON DEMAND]`) and the scanner runs inside the card. On success it hands off to the real five-look head without a page-level swap; on failure the card offers a local retry. If the head is already warm, it disappears immediately — there is no minimum dwell time.

![05 — The in-frame boot compromise: live chrome, boot rail and scanner inside Today's skeleton](../assets/first-paint-hd041/05-inframe-boot-compromise.png)

![06 — Animated in-frame boot hand-off: skeleton rail to real Today without a page swap](../assets/first-paint-hd041/06-inframe-boot-loop.gif)

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **Ranking semantics do not move.** `generateRankedOutfits()` remains the single source of ordering, diversity, ties, pins, archive filtering and weather/scoring behaviour. No scoring/tie-break mutations. Full Top-75 parity across modes and weather profiles is a merge gate.
2. **The workspace frame paints while state is pending — the loader stays.** Keep `HeimdallBootChassis` for route transitions, lazy-chunk boundaries and local retry; we are not deleting the loading UI. What changes is its scope on initial boot: the server-rendered HTML shows the actual header, primary navigation and Today frame with an in-frame skeleton, rather than using the full-screen boot chassis as the page-level gate until every solve and tab payload returns. Reuse the boot sequence's four-stage rail and scanner *inside* that Today skeleton (see 05–06): the chrome is live, only the card waits, and Board/Week are labelled on-demand rather than implied to be queued. A slow request should leave usable chrome and a panel-level loader, not an app-wide waiting screen.
3. **One solve, several projections.** The Today request caches a `TodaySolve` containing the full 75-outfit board. The initial Today projection serializes only five of those outfits; the Board projection reads the same cached object. The limit 75 call and the cache key do not change per projection. Never call the generator with limit 5 to produce the official head.
4. **Defer the week completely.** The first request never computes, serializes or requires `weekPlan`. Load the week slice only when the Week tab is opened (or when the currently-deferred auto-relax rule genuinely needs it). Do not parallelize `solveFiveDayWeek()` — each day mutates a simulated wardrobe and consumes the previous day's choices.
5. **Every slice has a snapshot identity.** Responses carry an opaque key derived from the same tenant, DB revision, config/taste, mode, locks, temperature/rain and forecast inputs as the existing solve cache. The client has one coordinator, aborts obsolete requests and discards any response whose key no longer equals the current request's key. Old mode data never fills a new mode's board.
6. **Extend `/api/state`; do not add a second authenticated surface.** Add an explicit `view` to the existing route. No view keeps the existing full response for compatibility. New boot/initial paths use only the minimal views. Auth, tenant wrapping, rate limiting and trace headers remain exactly as they are.
7. **Paint before code for other tabs.** Today shell + Today card code is in the initial client entry. Deck, Week, Closet, Queues, Settings, laundry and the large overlays are loaded when their panel or trigger is actually needed. Inactive tabs must not mount hidden UI or fetch their data.
8. **No new persistence or infrastructure.** No DB table, durable job, service-worker cache, new dependency or persisted per-user board snapshot. The in-memory `globalThis` caches and their invalidation remain; a cold process still pays for its solve. Nightly pre-render is not a dependency of first paint.
9. **Preserve route intent.** `deckCyclerDefault`, `?outfit=<hash>`, `look=N`, locks and mode query parameters still work. A Deck/deep-linked view waits in the Today frame for the Board slice; it never silently becomes Top-5, and an out-of-board hash is resolved against the full board before reporting anything.
10. **A fast lookbook preview is conditional.** If Phase 0 shows that the single Today solve still misses the first-real-Today target, Phase 4 may add a clearly labelled provisional preview built only from already-prebaked lookbooks using the same score function. It never calls itself Top 5, never resolves deep links, and is replaced by the authoritative head.
11. **No full-screen state gate on retry.** A first-request failure leaves the real shell and an in-place error/retry in the Today panel; navigable chrome stays present. Errors in later slices stay local to their panel.

### Explicit non-goals

- Rewriting `scoreOutfitCandidate`, changing candidate caps/limits, adding approximate ranking, or optimizing `solveFiveDayWeek` internals. This plan defers work; it does not alter the scoring engine. The remaining H-16 engine cleanup is separate.
- A general per-tab API redesign. Non-Today tabs may continue to use the existing full snapshot after the user opens them. Only the boot path is being split now.
- Background/durable computation, server-push, prefetching all tabs on idle, or prewarming from the scheduler. We may prefetch a slice only after its user intent is clear (for example, opening Deck requests Board).
- Service-worker/offline caching, media/image-loading optimisation, database or queue changes, auth/session changes, and visual redesign. Follow the existing Graphic Realism system and loaders.
- Replacing the Google Font `<link>` mechanism or changing typography. Phase 0 records its blocking cost; if fonts become the remaining limiter, that is a separate follow-up within the existing font/link constraints.

---

## 3. Current Baseline, Constraints & Risks

- **One giant object is assumed throughout.** `HomePage` holds one `AppStatePayload | null`; Today actions, the poller, header badges, Deck and all tabs read from it. `if (!state)` currently guards the entire page. Splitting the network request without splitting what each subtree may treat as ready will either crash on missing fields or quietly render zero/empty values as real data. Introduce explicit readiness for Boot, Today head, Board, Week and full/library data; keep old action paths whole where they need the full object.
- **Cache-key hygiene matters more than the split.** `todayCacheKey` already includes tenant, `getDbRevision()`, config/taste/archive inputs, mode, sorted locks, temperature and rain; the week has its own key. Reuse those keys. Do **not** include `view`, `head`, `limit` or the response projection in them. `getOrComputeCached` coalesces concurrent misses; the Today head and Board request must share that one entry. Caches live on `globalThis` and are cleared by `clearHeimdallGlobals()` in tests — extend those clearers for any new map.
- **Deep links depend on data outside the head.** `resolveFocusedOutfit()` needs the full garments, lookbooks, archived combinations and (for `knownCombos`) the bake queue. It may legitimately be heavier than a normal Today head. It must not drag that work into a cold boot, and a head response must not classify a hash as missing until the full board has been consulted.
- **Week has two non-Week consumers.** The auto-relax effect switches away from an empty `office_smart` mode based on `weekPlan.some(...)`, and the Week tab renders the plan. The fallback decision must wait for the Week slice instead of forcing a five-day solve on first load. Only do this resolution when Today is empty; normal boots never request Week.
- **Default view can be Deck.** `config.features.deckCyclerDefault` and URL state decide whether Top-5 or Deck renders. Boot config arrives in parallel with the Today head, so the first client route must remember its initial intent and request Board for Deck after the head is known. Do not briefly mount Top-5 as the default and lose a deep link.
- **Mutations are a separate path.** `postAction()` calls `fetchFullState()` after an action, and background job/poller callbacks also refresh. The first landing may keep that existing full-snapshot refresh as its compatibility path, merging a valid full response into the new coordinator. It must not make initial boot call `view=full`; splitting every mutation is a follow-up.
- **Existing API compatibility.** `slim=1`, `includeWeek`, `?outfit=` and the unparameterized full response have API tests and existing UI callers. Keep them working during the migration, then switch the initial path and mode switches to the new view contract. Invalid `view` should be a sanitized 400. Any new response fields must keep admin redaction and no cross-tenant leaks.
- **HD-040 is landed and is the shell baseline.** Commit `7159b24` introduced the compact header, safe-area primitives, `MobileMenuSheet`, Today action dock, `DialogSurface` overlay contract and `scripts/verify/mobile-layout.mjs`. Preserve those contracts while extracting the static frame; do not revert or duplicate them. HD-039's JustRendered is also in the baseline. HD-042's foldable-region primitive is orthogonal and must not be wired into the read-model work.
- **Testing limits.** `tsconfig.test.json` does not compile `.tsx`/client hooks. Put request planning, slice merging and snapshot comparison in a pure `.ts` module under `src/shared` (or testable helpers in `src/lib` where server-only) and test that directly. DOM/browser timing claims belong in an opt-in CDP check, not `npm test`.
- **Lab versus real users.** The only current numbers are from an isolated, live-shaped `magio` copy and a local production build. Do not use `./data/` or mint sessions against live tenants. Freeze the Phase 0 budget only after a clean build and copy; report p50/p75 with the environment recorded rather than treating one laptop run as a universal millisecond promise.

---

## 4. Target Design

### 4.1 First-paint timeline

```text
navigation
  └─ HTML: real Heimdall chrome + current tab/mode frame + Today skeleton   ← shell paint (FCP)
       └─ hydration starts
            ├─ view=boot   → config/user/policy/capability flags (no engine)
            └─ view=today  → weather + first 5 of one full 75-outfit solve  ← first real Today
                 └─ only when Deck/deep link/default-Deck needs it:
                      view=board → remaining/all 75 from the same cached solve
                 └─ only when Week is opened (or empty-Today fallback needs it):
                      view=week  → five-day plan
                 └─ only when another tab is opened:
                      existing full snapshot (until that tab gets its own smaller read model)
```

The initial Today paint must not wait for Board, Week or full-library data. The initial API traffic must not include `weekPlan`, all garments/lookbooks, queue state, audits or calibration reports.

### 4.2 Staged `/api/state` read views

Extend the existing handler rather than adding routes (so the API route count/auth invariants stay intact):

| `view` | Response payload | Solver work | When requested |
| :--- | :--- | :--- | :--- |
| `boot` | Safe client config/feature flags, current user, instance policy, availability/capability booleans, cheap scheduler status if needed. **No** garments, lookbooks, queues, weather solve, rank/audits or admin job lists. | None | Immediately after hydration; alongside Today. |
| `today` | `todayWeather`, **five** `todayOutfits` + `lookbooksCount` + optional `focusedOutfit`, plus snapshot identity. No `weekPlan`, garment catalogue, lookbooks or reports. | One existing `generateRankedOutfits(..., {limit:75})`, result cached in full. | Immediately after hydration. |
| `board` | `todayOutfits` (all 75 from the day's cached solve), current day's weather if needed to validate, snapshot identity. | Cache hit from `today`. A miss recomputes the same 75 solve. | Deck becomes active / Deck is the configured default / a deep link needs the board. |
| `week` | `weekPlan` and the forecast needed to render it, snapshot identity. | Existing `solveFiveDayWeek()` cache. | Week tab first opened, or empty-Today auto-relax needs it. |
| *(omitted)* or `full` | Existing full response, including `garments`, `lookbooks`, queues, audits, calibration and admin fields. | Existing full path. | Non-Today tab or after-action full refresh. Never on the initial boot path. |

Contract notes:

- `view=today` and `view=board` receive the same `mode`, locks and temperature/rain params as today's request. Both compute/reuse the same cache key. A new/unknown view is rejected; `includeWeek` applies only to the full view.
- Every view response uses the existing `X-Heimdall-Trace-Id`, `requireAuthUser`, `runWithTenant` and sanitized logging. Do not add a cacheable unauthenticated variant. The snapshot key is an opaque hash, not a user ID or secret.
- Keep the legacy `slim=1` response during migration so existing tests and callers do not break. It is not the new first-paint response and can be retired once the client and tests no longer depend on it.
- Five is a presentation constant for the head (named once in a shared/server constant), not a new user preference. The 75 limit stays where it is today.
- A `today` request with an `outfit` hash resolves membership against the full 75 before slicing, so an in-board-but-not-in-head outfit is not falsely reported as outside the board. Resolving an out-of-board hash continues to use the existing full-data path only on that link request.

### 4.3 One cached solve, two projections

The server should cache the solve itself, not two differently-shaped responses, for example:

```text
TodaySolve = { outfits: ScoredOutfit[] /* 75, definitive order */, ...metadata }
view=today → { ...todayWeather, todayOutfits: solve.outfits.slice(0, 5), ... }
view=board → { ...todayWeather, todayOutfits: solve.outfits, ... }
```

- Both views call one `getOrComputeCached(... todayCacheKey ...)` seam. In-flight coalescing returns the same `TodaySolve`; `outfits.slice(0,5)` is the only trim.
- Do not add a separate head cache, change the generator's `limit` per view, or recompute after a head response. A later Board request is normally a cache hit; if the entry was evicted, it may recompute the identical solve.
- Keep the full-board objects server-side and only send the five serialized outfits for the head. Existing `todayOutfits` consumers that need all 75 (Deck, cross-board navigation) must consume the Board slice after it loads.
- The existing solve cache already holds these 75 objects for the current request; this rearrangement should not increase its retained size. Add eviction/clearing coverage rather than introducing a second long-lived store.

### 4.4 Client coordinator and UI readiness

- Add a small pure read-model module (names illustrative: `src/shared/workspace-read-model.ts`) that describes the slices, their snapshot keys and the legal request order, plus a client hook/store (for example `useWorkspaceData`) that owns requests. `HomePage` should ask it which parts are ready instead of using one `state === null` gate.
- The client state must distinguish `boot` from `todayHead`, `todayBoard`, `week` and optional `full`. A full response can hydrate all slices for compatibility; a head response must never overwrite an already-loaded full/board slice with a shorter array. Readiness is per slice, not inferred from “array is non-empty”.
- Request ordering: boot and head can run in parallel. Board is requested only once the view needs it (default Deck, navigation to Deck, or a Board-dependent deep link), after the frame has painted. Week only on the Week tab (or the empty-Today fallback). Non-Today tabs can continue to request the full snapshot. Do not issue a speculative Board or Week request from a Top-5 boot.
- On mode/lock/override changes, immediately invalidate/abandon head, board and focused resolution for the old snapshot, then start the new head. Use a generation token + `AbortController` and reject late responses whose snapshot key does not match. Do not render a mismatched board (the current `clientCacheRef`/slim path must give way to the same coordinator).
- Remove the `if (!state)` return and render the real chrome + Today frame in all states. Today's card area owns its loading/error states. If a tab chunk has not loaded, use a local frame-sized fallback; never replace the whole document with the boot chassis.
- Deep-link and fallback rules:
  - Deck-config users see the Today frame/skeleton and load Board; do not show Top-5 as a temporary default.
  - `?outfit` resolves after the board needed to validate it; unavailable reasons are unchanged.
  - Empty `office_smart` auto-relax waits for the Week slice; if Week is not loaded yet, resolve it lazily and navigate only after the decision.
  - Initial mode/params are read once, as today; switching modes goes through the coordinator rather than the old all-75 `slim` fetch.
- Existing mutation/poller refreshes may still consume a full snapshot. They must go through the same merge and snapshot checks; do not let a late pre-mutation full response replace a newer head/board.

### 4.5 Bundle boundary

- Extract/render a static `WorkspaceChrome` (or equivalent) that needs no solver data. Use it as the SSR pre-state page and keep its markup aligned with the loaded header/nav so hydration does not jump. If badge/weather controls require data, omit the value or show a placeholder rather than inventing a zero.
- Move non-Today tab bodies behind `next/dynamic` at their actual visibility boundary: `WeekAndTripView`, `ClosetAndSimulator`, `QueuesHubView`, `ControlPlaneView`, `LaundryHub`, and the Archive drawer. Load `LookDeckCycler` only for Deck. Load `TasteCalibratorModal`, `JustRenderedView` and large overlays only when opened. Keep small shared primitives (icons, header cells, error surfaces) static.
- Do not put the initial shell behind `dynamic(..., { ssr:false })`: the first HTML must still contain the real chrome and Today frame. Use lightweight inline skeletons, not a new loader library. Reuse the existing design-token shapes.
- Keep heavy boot-only loader code out of the initial client path if it remains imported solely for the removed state gate; `loading.tsx` can still use it for route transitions.
- Acceptance is measured from the built route: the initial document/route chunks must not contain the deferred tab/overlay modules, and the browser must not request them before their trigger. Record the gzip size of the initial route JS before and after; do not rely on source-level import counts.

### 4.6 Conditional fast preview (only if needed)

If Phase 0/2 measurement shows the one authoritative solve still misses the first-real-Today budget after week/state/code-graph deferral:

- Extract the existing first scoring pass over eligible pre-baked lookbooks (the lookbook loop in `generateRankedOutfits`) into a shared server helper; use the exact same score inputs, but **no** combinatorial search. Return up to five such candidates as a preview.
- The UI labels this state as `PREVIEW` / known-lookbook picks; it is never labelled Top 5, never written to canonical `todayOutfits`, never used for `?outfit` resolution, archive state, pins, or a persistence claim. The head slice replaces it once the full solve completes. With no eligible lookbook, keep the skeleton/empty state.
- Treat Phase 4 as a measured escalation. If a cheap preview is not fast or would complicate the snapshot contract, do not ship it; prioritise the normal single-solve head path.

### 4.7 Expected change map

| Area | Files | Contract |
| :--- | :--- | :--- |
| Server read views | `src/app/api/state/route.ts`; new server-only shaping helper if needed; `src/hooks/today-types.ts` | `boot` / `today` / `board` / `week` projection from one `TodaySolve`; existing full and `slim` paths kept during migration |
| Client orchestration | `src/shared/workspace-read-model.ts` *(new, pure)*; `src/hooks/useWorkspaceData.ts` *(new)*; `src/app/page.tsx` | Slice readiness, snapshot matching, request order, abort/generation handling, local error/retry |
| First-paint UI | `src/app/page.tsx`; new Today boot-skeleton component (e.g. `src/components/today/TodayBootSkeleton.tsx`); reuse `src/components/ui/HeimdallLoader.tsx` primitives without changing its transition role | Live chrome + four-stage in-frame rail/scanner; full-screen `HeimdallBootChassis` stays for route transitions |
| Bundle boundary | `src/app/page.tsx` plus existing Week/Closet/Queues/Settings/Laundry/Deck/Calibrator/JustRendered/Archive components | `next/dynamic` at tab/overlay visibility; shell + Today card remain eager and SSR-visible |
| Verification | `tests/api/state-and-actions.test.ts`, new pure read-model/cache tests, `scripts/verify/first-paint.mjs` *(new; reuses HD-040's CDP setup)* | One-solve, auth/tenant, abort/race, paint-with-state-held, bundle and timing gates |

No database schema, job handler, queue, scheduler, auth/session or dependency change is expected. The only server cache change is the value type already held under `todayCacheKey` (the full `TodaySolve`), plus its existing `globalThis` clearing.

---

## 5. Ordered Execution Steps

### Phase 0 — Baseline, instrumentation and budgets

1. Freeze a clean production build and an isolated copy of the live-shaped 133-garment / 167-lookbook tenant under a temp `HEIMDALL_DATA_DIR`. Never use the live `./data/` copy.
2. Add phase-level timing metadata to the existing server `state.served` event (auth/config, weather wait, today cache hit/miss + solve, week cache hit/miss + solve, extras/report builders, serialization). Keep existing `durationMs` and trace IDs; include no payload values or secrets.
3. Add an opt-in browser harness, e.g. `scripts/verify/first-paint.mjs`, reusing the no-dependency CDP pattern now shipped in `scripts/verify/mobile-layout.mjs` (HD-040). It should capture navigation timing, FCP, first real Today card, Board ready, Week ready, initial route JS transfer, and which deferred chunks/requests occurred. Use Performance marks exposed by the page (not a DOM scrape alone), device-emulate 390×844 plus a desktop viewport, and distinguish cold-process from warm-cache runs.
4. Run the baseline for initial Top-5, default-Deck, a deep-linked outfit, empty wardrobe and a non-admin tenant. Record medians/p75, build identity and date in an appendix here. Freeze the measurement profile and **working targets** now:
   - shell paints with `/api/state` held/unresolved (ordering gate);
   - reduce p75 time to first real Today by at least **50%** from the baseline, and initial route JS gzip by at least **40%**, with no CLS regression beyond the project's existing budget;
   - full Top-75 parity and no extra Today solve.
5. Do not start refactoring before the baseline can be rerun automatically. Use `3e339cf` (HD-040 landed) as the comparison baseline; record the fresh build identity and chunk hashes alongside the numbers.

### Phase 1 — Paint the real workspace frame

1. Extract the static chrome/Today frame (or a shared subcomponent usable in both the pre-state and loaded renders). Render it in the initial SSR output with an in-frame boot skeleton when there is no state: the four-stage rail and scanner live inside the card, with the surrounding chrome already interactive (HD-041 concepts 05–06).
2. Replace the page-level boot-chassis return with the real frame; keep `HeimdallBootChassis` for route-level transitions and other loading boundaries. Do not fabricate weather, counts or user data in the SSR frame; render placeholders or omit those controls until their slice arrives.
3. Keep all current data requests intact in this phase — this is a pure visual/readiness refactor, not the API change. Verify with a request paused past 5 s that the real frame still paints and the page does not jump when data/hydration arrives.
4. Run the mobile layout checks and existing design-system tests. Any HD-040 layout/touch contract must hold in the SSR pre-state frame.

### Phase 2 — Split the read path and defer Week

1. Add `view=boot|today|board|week` (and keep omitted/`full`) to `/api/state`. Extract a typed response builder so server-side shaping and tests do not rely on copying the existing giant object. Add server logs for cache hit/miss and view.
2. Change the temporary global today cache to hold the full `TodaySolve` object; make `today` return `.slice(0, 5)` and `board` return the full cached board through the same key/in-flight promise. Leave `limit: 75` exactly as it is. Do not include view or projection in the cache key.
3. Add the client coordinator and replace the initial `fetchFullState()` mount effect with boot + today. Stop requesting Week on initial load. Move auto-relax behind a lazy week decision.
4. Route Deck/deep-link needs to Board; do not request it for a Top-5 boot. Keep default-Deck, `?outfit`, pins, locks and `look=N` semantics. Add per-slice readiness and local retry/error UI.
5. Keep the full snapshot and `postAction` refresh as the compatibility path for mutations and non-Today tabs. Merge by snapshot; do not allow old full/head responses to overwrite newer data.
6. Add the API/coordinator tests before or with each switch; update old tests that assumed `todayOutfits.length === 75` on the initial/slim response. Leave legacy `slim` working until all callers are migrated.

### Phase 3 — Cut the non-Today bundle out of the first request

1. Replace static imports in the initial client entry with dynamic imports at the tab/overlay visibility boundaries. Keep Today's frame/card primitives and the static chrome eager. Do not dynamically hide the SSR frame.
2. Split the boot-only loader from the loaded-screen imports where possible; keep the existing loading-state design and 4-tier loader contract for actual loading boundaries.
3. Build and inspect the route manifest/network waterfall. Confirm no Week/Closet/Queues/Settings/Calibrator/Deck code or request is in the Top-5 first-paint path. Record before/after route sizes in the plan appendix; target the Phase 0 gzip reduction.

### Phase 4 — Conditional fast preview (measurement-gated)

1. Only if the first-real-Today target still fails, extract the pre-baked-lookbook scoring pass and add the labelled preview described in 4.6.
2. Prove it uses the same scoring path with parity tests and that it is replaced by the authoritative head. Never use it for deep links, archive/pin decisions or saved data.
3. If it makes the coordinator/snapshot contract more fragile than the budget gain justifies, stop and record that decision; the shell/head/board path remains the deliverable.

### Phase 5 — Lock, clean up and document

1. Remove dead initial-state branches, legacy first-load assumptions and (only when no caller remains) the old slim path. Keep the default full response until all non-Today consumers have an equivalent.
2. Update tests and docs listed below. Add the first-paint benchmark run command to the verification notes, not to the default unit-test loop.
3. Run the complete verification matrix; capture a fresh live-shaped ranking parity file before the commit and compare after. Update this plan's status and measured outcomes.

---

## 6. Verification & Test Plan

### Contract and unit coverage

- **API view tests (`tests/api/state-and-actions.test.ts` or a new adjacent file):**
  - `view=today` returns at most five outfits, current weather, `lookbooksCount`, no `weekPlan`, no full garments/lookbooks/reports;
  - `view=board` returns all 75 and the first five have the same hashes/order as `today`;
  - `view=week` works without recomputing Today; `view=boot` includes no solve data;
  - invalid view → 400; missing/invalid session → 401; tenant B never receives tenant A's snapshot; admin-only fields remain redacted for members;
  - mode/lock/temp/rain changes produce a new snapshot and do not return a prior mode's head/board.
- **Single-solve tests (injectable cache/calculator or exported helper):** one sequential/parallel head+board pair invokes the expensive generator once; the cache key ignores projection/limit; an evicted cache may recompute; `clearHeimdallGlobals()` clears the new entry types.
- **Pure client read-model tests:** Top-5 boot requests no Board/Week; default-Deck or deep link requests Board after bootstrap; a late response for an old snapshot is discarded; full snapshots merge without shortening a loaded board; head remains usable if week fails; empty-Today fallback runs only after Week resolves; deep links do not produce a false "not found" from a five-item head.
- **Parity:** capture before/after Top-75 rankings across all day modes and weather profiles; the full generated board and existing `resolveFocusedOutfit` outcomes must be 0-diff. Also snapshot `solveFiveDayWeek` results before/after to prove deferral did not reorder days. Add/extend a verify script if the existing parity script does not cover the week.

### Browser and build gates

- **Paint independence:** with the state APIs delayed/blocked in CDP, the real header/navigation/Today frame still paints. This is the key regression proof; it is stronger than a faster stopwatch.
- **Request waterfall:** initial load contains `boot`/`today` and no `week`, no full-library call, no Board call for Top-5; Board appears only on Deck/default-Deck/deep-link; Week only on Week. Deferred chunks are not requested before their trigger.
- **Timing harness:** cold process and warm cache, 390×844 mobile and desktop, default Top-5, default Deck, deep link and empty wardrobe. Compare p50/p75 FCP/shell-first-real-Today/board/week, initial route JS gzip, and CLS. Record exact baseline inputs; do not mix dev and production builds.
- **Visible states:** skeleton → real card does not shift the header; errors/retries stay within Today; mode change never flashes a previous mode's outfits; Deck/deep-link loading has a usable frame and no silent switch to Top-5.
- **Commands:**
  ```bash
  npm run typecheck
  npm test
  npm run test:all
  DOCKER_BUILD=1 npm run build
  # on an isolated copied tenant, with the built app:
  HEIMDALL_DATA_DIR=/tmp/heimdall-hd041-profile node scripts/verify/first-paint.mjs
  HEIMDALL_DATA_DIR=/tmp/heimdall-hd041-profile node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-hd041-before.json
  HEIMDALL_DATA_DIR=/tmp/heimdall-hd041-profile node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-hd041-before.json
  ```
  The parity capture must be taken before the change (from the clean baseline build) and compared against the post-change build; the first-paint script's final name/arguments are illustrative until Phase 0.
- **Acceptance gate:** all correctness tests green, 0-diff rankings/week, shell paint while state is blocked, no initial Week/full request, one solve serving head and board, and the frozen Phase 0 budget met or explicitly documented as missed with the remaining follow-up. Do not claim a paint improvement from loader micro-optimisation or an unrun local benchmark.

### Definition of done

- [ ] With `/api/state` held, `/` paints the real header/nav/Today frame and the in-frame boot skeleton; the full-screen chassis is not the initial page gate. Header, mode rail, sub-tabs and bottom nav remain usable.
- [ ] The boot rail's live/ranking/on-demand labels are accurate; stage 03/04 do not imply a queued Board or Week solve. A warm head removes the skeleton immediately (no artificial dwell).
- [ ] `view=today` returns exactly the five-outfit head and no week/catalogue/report payload; `view=board` returns 75 from the same cached `TodaySolve` with no second generator call; `view=week` stays off the boot path.
- [ ] Top-5 boot requests no Board or Week. Default-Deck, `look=N` and `?outfit` use Board correctly and never silently fall back to Top-5.
- [ ] Non-Today tab/overlay code is absent from the initial route chunks and is not requested before its trigger. The baseline route-JS measurement is rerun on `3e339cf`-equivalent builds and recorded with the improvement.
- [ ] Auth/tenant/view-validation, snapshot/abort/race, cache single-flight and compatibility tests pass; Top-75 and five-day-plan outputs are 0-diff.
- [ ] No new persistence, queue, scheduler, dependency, or scoring change; HD-040 mobile and accessibility gates stay green.
- [ ] This plan, roadmap/tracker status, HIGH/LOW design docs and local findings note are updated with the measured outcome.

---

## 7. Required Doc Updates

- `docs/HIGH_LEVEL_DESIGN.md`: Today's request/read flow and the paint-first boundary (server read views → client coordinator → deferred panels), if the architecture described there includes the current state flow.
- `docs/LOW_LEVEL_DESIGN.md`: `/api/state` view contract, snapshot key, cached `TodaySolve`, cache-key exclusions (`view`/`limit`), and what each tab may receive. Keep unimplemented phases marked Draft.
- `docs/DESIGN_SYSTEM.md` only if a new shared skeleton/frame primitive changes the loader contract; otherwise reuse existing loading patterns and state why no DS change.
- `docs/ROADMAP_AND_BACKLOG.md`: keep `HD-041` status and link synchronized as phases land.
- `findings.md` (local only): update H-16/H-24 notes with what this plan does and does not address; never commit it.
- This plan: baseline appendix and post-implementation measurements; mark partial/completed phases honestly. Do not present the staged view API as shipped until it exists.

---

## 8. Open Questions

- **Phase 4 trigger threshold:** is a labelled lookbook-only preview acceptable if the single solve still exceeds the frozen first-real-Today budget, or should the default stay shell + skeleton until the authoritative result? The proposed default is **no provisional ranking** unless Phase 0 proves the need.
- **Budget profile:** freeze exact CPU/network throttling and device settings in Phase 0; the 50% time / 40% gzip numbers above are working targets, not a claim about live users. No product-direction decision is needed to start Phases 0–3.

---

## Implementation Record (2026-12-19)

Implemented on `3e339cf`. No scoring, DB schema, queue, scheduler, auth or dependency changes.

- **Server read views** — `src/app/api/state/route.ts`, `src/lib/styling/solve-cache.ts`, `src/lib/styling/state-views.ts`, `src/shared/workspace-read-model.ts`, `src/shared/closet-summary.ts`: `view=boot|today|board|week|full` (omitted = legacy full); unknown view → 400. `today` returns the first five of the cached limit-75 `TodaySolve` plus `todayOutfitsTotal`/`closetSummary`; `board` returns all 75 from the same cache entry and snapshot key; `week` runs only the deferred five-day solve with no Today solve; `boot` does no engine work. `slim=1` and the full payload stay compatible; full adds `snapshotKey`, `weekSnapshotKey`, `todayOutfitsTotal`, `closetSummary`. `state.served` now logs `view`, cache outcomes (`hit|miss|coalesced`) and `timingsMs` (`authConfig`, `weather`, `garments`, `today`, `week`, `extras`, `serialize`).
- **Client coordinator** — `src/hooks/useWorkspaceData.ts` + pure `src/shared/workspace-read-model.ts`: Top-5 boot requests `boot`+`today` only; explicit Deck/deep links request `board`; Week tab or the empty-Today fallback requests `week`; other tabs request the full snapshot. Request generations + `AbortController` discard late responses; a head never shortens a loaded board; full snapshots hydrate all slices; mode/lock/temp/rain changes reset today slices immediately. `useAtelierRouter` exposes `routeReady` and explicit view/photos flags.
- **Paint-first UI** — `WorkspaceBootFrame` renders the SSR real header, Today occasion rail/view switch and bottom nav with `TodayBootSkeleton` in the card (four-stage rail with `FRAME & CHROME [LIVE]`, `TODAY HEAD [RANKING]`, `DECK BOARD [ON DEMAND]`, `5-DAY PLAN [ON DEMAND]`; in-card scanner; local retry). `HeimdallBootChassis` was split into its own module and remains for `loading.tsx`/admin route transitions only. Slice errors retry inside Today or the active tab frame.
- **Bundle boundary** — non-Today tab wrappers (`src/components/workspace/{Week,Laundry,Closet,Queues,Config}TabPanel.tsx`), `LookDeckCycler`, `ArchivedQueuePanel`, `TasteCalibratorModal`, `JustRenderedView` and `MobileMenuSheet` load through `next/dynamic` on trigger; Today shell/card primitives stay eager. `ImageLightbox`'s context/hook was split so `OutfitCard` no longer pulls the provider/dialog modules into the page chunk.
- **Tests** — new `tests/api/state-views.test.ts`, `tests/shared/workspace-read-model.test.ts`, `tests/lib/styling/solve-cache.test.ts`: auth/tenant/view validation, no-solve boot, five-item head, same-cache board, week-only solve, snapshot rotation, deep-link membership before slicing, one-solve/coalescing/eviction, request planning, generation/snapshot discard, full merge without shortening, empty-Today fallback and closet summary. `npm run typecheck`, `npm test` (181 pass), `npm run test:all`, `DOCKER_BUILD=1 npm run build`.
- **Opt-in first-paint audit** — new `scripts/verify/first-paint.mjs` (`npm run test:first-paint`), Chrome CDP against an isolated live-shaped 133-garment copy + production build, PASS (two runs, 2026-12-19, local macOS headless Chrome). With `/api/state` paused: FCP 60–112 ms; real header/app shell/5 mode tabs/bottom nav/skeleton present; boot chassis absent; no Today head mark until release. Normal Top-5 requests `boot`,`today` only: warm-cache mobile 390×844 FCP 48 ms, Today head 68 ms; desktop 1440×900 FCP 40 ms, Today head 41 ms; a first cold-ish mobile run reached the Today head at 934 ms. Board after the Deck tab; Week only after 5-DAY; full only after CLOSET; explicit `?view=deck` requests `boot`,`board` only. HD-040 `npm run test:mobile` re-run: PASS across 2 viewports × 6 tabs.
- **Measured bundle (same manifest method as baseline, `DOCKER_BUILD=1 npm run build`)**: `/page` route-chunk gzip **210,193 B → 147,273 B (205.3 → 143.8 KiB, −29.9%)**; the `/page` route chunk itself **94,859 B → 38,100 B gzip (−59.8%)**; Next reports First Load JS **210 kB → 147 kB**. **The aggregate 40% route-JS target was missed**: the unchanged shared framework chunks (~104 KiB gzip) dominate the manifest sum. The route-specific chunk exceeds the 40% target; remaining follow-up is to defer more Today-hosted action/poller modules or split after hydration (Phase 3 continuation). No CLS measurement was captured in this pass, and a pre-change browser timing baseline was not re-captured: the plan's 0.7 s/2.8 s/3.5 s figures remain isolated in-process numbers, so the "≥50% p75 first-real-Today" target is not claimed as measured. The opt-in harness is ready for the before/after p50/p75 and CLS pass.
- **Phase 4 (conditional fast preview) not triggered / not shipped** — the authoritative single solve remains the only ranking path; no provisional preview is labelled or used for deep links.
- **Docs** — LLD §5.1 view/snapshot/coordinator contract, HLD §3.1 paint-first paragraph, DESIGN_SYSTEM loader/HD-041 in-frame skeleton contract, ROADMAP status; local `findings.md` H-16/H-24 notes updated (gitignored, never committed).

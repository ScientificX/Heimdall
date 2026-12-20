# HD-045 — Rendered-First Order for the Today Top-75 Board

- **Status:** Implemented (2026-12-20)
- **Date:** `2026-12-20`
- **Repo Baseline:** `3ca799f` (`main`) plus the current uncommitted documentation changes for `HD-043`/`HD-044`; relevant runtime source is unchanged
- **Backlog IDs:** `HD-045`
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (the cached `TodaySolve` and its `today`/`board` projections), [2026-12-18-outfit-ranking-stability-and-deep-linking.md](2026-12-18-outfit-ranking-stability-and-deep-linking.md) (score order, deterministic ties and hash-anchored selection), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md)
- **Execution Order:** pure ordering helper + tests → Today solve integration → projection, cache and deep-link regression tests → docs and full verification

---

## 1. Context & Product-Direction Rationale

Today has one authoritative 75-outfit board. The **Top 5** list is its first five
items, and **CYCLE [75]** (the Spotlight Deck Cycler) reads the whole board. The
board is computed once in `src/app/api/state/route.ts` via
`generateRankedOutfits(..., { limit: 75 })`, stored in `TodaySolve`, and projected
by `today` (slice `0..4`), `board` (all 75) and `full`/`slim`.

That board is not consistently rendered-first today. `generateRankedOutfits()`
puts outfits with a lookbook image before unrendered ones **only when
`features.liveLookbookGeneration` is off**. When live generation is on, its sort
uses `totalScore` and the deterministic tie-breakers; the `+2.2` lookbook score
bonus helps a rendered outfit but does not guarantee it leads the board. A user
with live generation enabled can therefore see an unrendered card before a
rendered one, even though the Deck setting already advertises “1:1 full-body
photos ranked first”.

The requested behavior is an ordering change only: when the current Top-75 board
is shown, outfits with a rendered lookbook come first. It must not quietly turn
the board into a different set of 75 outfits or turn on automatic rendering.

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **Sort the selected board, not the candidate pool.** Take the 75 outfits
   selected by the existing ranking and stable-partition that list into rendered
   first, unrendered second. Relative order inside each bucket is unchanged.
2. **“Rendered” means `Boolean(outfit.lookbookImage)`.** This is the server's
   existing verified lookbook attachment (exact or semantic-twin lookbook,
   including legacy rows without `renderMeta` and studio-cutout renders). It is
   not a new flag, a `renderMeta` test, a file-existence check, or a client
   check. A rendered flag with no usable lookbook is neither counted nor guessed
   at.
3. **Do not make the existing pre-selection sort unconditional.** Moving the
   current `if (!cfg.features.liveLookbookGeneration)` block out of its
   condition would change which candidates survive diversity/limit and would
   change Top-75 membership. The new ordering is applied after that work.
4. **One canonical server order for every projection.** `today`, `board`,
   `full`, `slim`, Top 5, the deck, filters over the deck, and hash deep links
   all consume the same ordered `TodaySolve`. There is no second client-side
   sort and no per-surface comparator.
5. **Rendered-first is a sort, not a filter.** Every selected outfit remains in
   the list, counts are unchanged and the `photosOnly` filter still hides
   unrendered cards only when the user asks for it.
6. **The explicit shuffle still wins.** `LookDeckCycler`'s user-triggered
   `SHUFFLE` is an intentional override, not ranking order. It stays as is.
7. **No new setting, schema, persistence or render dispatch.** The behavior
   applies in both `liveLookbookGeneration` modes. A render still refreshes the
   board through the existing database revision/cache invalidation; ordering is
   never stored as a separate mutable field.

### Explicit non-goals

- No auto-render to fill the prefix, no placeholder cards, and no promotion of
  rendered outfits that are outside the selected Top 75.
- No changes to scoring, the `+2.2` lookbook bonus, diversity, tie-breakers,
  garment eligibility, locks, archive/laundry filtering, or the 75 limit.
- No changes to five-day plans, trips, scheduler picks, purchase simulation,
  triptych selection, calibrators or their use of `generateRankedOutfits()`.
- No new UI toggle, segmented gallery, badge or persisted preference. The
  existing rendered image and deck controls remain the signal.

---

## 3. Current Baseline, Constraints & Risks

### Current data flow

- `src/app/api/state/route.ts` calls
  `generateRankedOutfits(..., { limit: 75, ... })` inside the read-through
  `TodaySolve` cache. `today` then serializes `todayOutfits.slice(0, 5)` and
  `board` serializes the full array; `full` and `slim` return it as well.
- In `src/lib/styling/engine.ts`, `generateRankedOutfits()` currently sorts by
  lookbook presence only when live generation is off. With live generation on
  it sorts by `totalScore`, then exact-match preference and deterministic hash;
  `lookbookImage` earns a `+2.2` taste bonus before that sort but is not a
  primary key.
- The deck narrows that array with `.filter()` for sub-vibes and `photosOnly`;
  those operations preserve relative order. Only the explicit shuffle branch
  rearranges it. Top 5 reads the first five directly.
- The board cache key includes tenant, database revision, config/taste, mode,
  locks and weather. Rendering a lookbook changes lookbook rows and the
  database revision, so the next request re-solves if necessary. The ordering
  must therefore be applied when the cached `TodaySolve` is built, before its
  `today` slice, not only when a full response is serialized.

### Constraints and traps

- **Membership invariant is about the ordering operation.** For the same
  selected board and same data/config, the sorted list contains exactly the
  same hashes and count. Rendering an outfit may separately change scores,
  membership and selection through existing rules; the plan does not promise a
  stable Top-75 set across a render.
- **Do not widen the change through `generateRankedOutfits()`'s callers.**
  Scheduler pre-render, five-day planners, trip packing, analytics, purchase
  simulation and triptych planning call the same generator. A global change
  would alter unrelated choices. Apply the helper only to the Today board
  result in `src/app/api/state/route.ts`.
- **Top 5 inherits the new order.** It is the first five items of the same
  board, so the rendered prefix can change what appears there. That is part of
  using one canonical order, not a separate feature; do not special-case the
  head to disagree with the board.
- **Do not break stable identity.** Reordering changes numeric positions, but
  `?outfit=<signatureHash>`, the deck's hash anchor and the Top-5 carousel's
  hash anchor already preserve the selected outfit across refreshes. Preserve
  that behavior; do not introduce index-based selection.
- **Hash-only anchors are intentionally more stable than `?look=N`.** Existing
  legacy index links may resolve to a different numbered position after this
  change; that is expected, and their existing upgrade path must still work.
- **A cached old order must not leak.** `TodaySolve` is built per revision; the
  ordering helper is called inside the cache producer. Tests must clear the
  shared caches between fixtures as they do today. Deployments get fresh
  process caches.
- **All rendered means all first; none rendered means unchanged.** There is no
  “top 75 rendered” quota. If only 7 of the selected 75 have lookbooks, the
  prefix is those 7 in their existing relative order.
- **Pure helper placement.** Put the predicate/partition in an isomorphic
  module with no Node or DB imports so it can be unit-tested and reused without
  coupling state serialization to React or storage.

---

## 4. Target Design

### 4.1 Pure ordering helper

Add `src/shared/outfit-order.ts` (new, small):

```ts
export function isRenderedOutfit(outfit: Pick<ScoredOutfit, "lookbookImage">): boolean {
  return Boolean(outfit.lookbookImage);
}

export function orderRenderedFirst(outfits: readonly ScoredOutfit[]): ScoredOutfit[] {
  // Stable partition: keep the existing relative order inside both buckets.
  return [...outfits.filter(isRenderedOutfit), ...outfits.filter((o) => !isRenderedOutfit(o))];
}
```

The helper returns a new array (never mutates the generator result), is
idempotent, preserves duplicates and every item, and uses a caller's existing
deterministic order as the tie-breaker within each bucket. An index-preserving
single pass is an acceptable equivalent implementation.

Examples:

| Existing selected order | Displayed order |
| :--- | :--- |
| `[U1, R1, U2, R2]` | `[R1, R2, U1, U2]` |
| `[R1, U1, R2]` | `[R1, R2, U1]` |
| `[U1, U2]` | `[U1, U2]` |

### 4.2 Canonical Today solve

In `src/app/api/state/route.ts`, wrap only the generator result in the
`TodaySolve` cache producer:

```ts
outfits: orderRenderedFirst(
  generateRankedOutfits(garments, mode, todayWeather, affinityMap, lookbooks, {
    limit: 75,
    lockedIds,
    archivedFilter,
    allowPinFallback: lockedIds.length > 0,
  })
)
```

Leave `generateRankedOutfits()` untouched. Because this runs before the
`TodaySolve` is cached, `today`'s first-five slice, `board`'s full list,
`full`/`slim`, and the focused/deep-link checks all see the same order. Do not
sort again at API serialization boundaries.

### 4.3 Surfaces and invariants

- **Board / deck:** `LookDeckCycler` receives the ordered array. `.filter()` for
  sub-vibes and `photosOnly` preserves rendered-first relative order. The
  explicit `SHUFFLE` override is unchanged. No edits to the component are
  expected beyond tests or a stale comment if one is found.
- **Top 5:** uses the first five entries of that same ordered array. The exact
  `today` head must equal `board.slice(0, 5)` by hash and order.
- **Deep links and refreshes:** selection continues to resolve by
  `signatureHash`; reordering must not change the selected card. `in_board` /
  off-board classification is membership-only and is unaffected.
- **Counts and labels:** every order position has the same count and membership
  as before the partition. No new render count is added; “ranked” remains a
  positional label, not a claim that score alone determines display position.
- **Other surfaces:** week plans, trip capsules, scheduler selection, shopping,
  analytics and triptych planners are deliberately untouched because they do
  not call the state-route helper.

---

## 5. Ordered Execution Steps

1. **Persist the direction.** Add this draft and its roadmap row/links. No
   runtime changes in this planning step.
2. **Add the helper and unit tests.** Create
   `src/shared/outfit-order.ts` and `tests/shared/outfit-order.test.ts`. Cover
   mixed orders, all/none rendered, empty list, non-mutation, idempotence and
   preservation of duplicate entries and in-bucket order.
3. **Wire the Today solve.** Import the helper into
   `src/app/api/state/route.ts` and wrap only the existing limit-75 call inside
   the cached `TodaySolve` producer. Add no sort in the engine, page, deck or
   fetch hook.
4. **Add integration/regression tests.** Extend the state-view and
   state/action suites (and any fixture builder needed) to assert rendered
   prefix, unchanged membership/count, `today`/`board` prefix equality, both
   `liveLookbookGeneration` modes, cache-hit stability, rendered-after-refresh
   ordering, filters preserving order, explicit shuffle unchanged, and
   hash-anchored deep links after a reorder. Keep the existing deterministic
   tie-break and raw-generator parity tests green.
5. **Docs and verification.** Update the links listed in §7, run the checks in
   §6 and the manual acceptance pass, then mark this plan and `HD-045`
   implemented with the landing commit.

---

## 6. Verification & Test Plan

### Automated

```bash
npm run typecheck
npm test -- tests/shared/outfit-order.test.ts tests/api/state-views.test.ts tests/api/state-and-actions.test.ts tests/lib/styling/engine.test.ts
npm test
npm run test:verify
DOCKER_BUILD=1 npm run build
```

Expected:

- `orderRenderedFirst()` returns a new, stable, same-length array; every
  rendered item precedes every unrendered item; hashes in each bucket keep
  their input order.
- With `liveLookbookGeneration: true` and a board containing both buckets, the
  API response's rendered count matches the rendered prefix length, and the
  board has no rendered item after an unrendered item. The same assertions pass
  with the flag off.
- For a fixed fixture/input, the board's hash set and count equal the
  pre-partition candidate set; no item is dropped or duplicated. Top 5 equals
  `board.slice(0, 5)` in order, and repeated cache hits return the same order.
- Rendering an in-board outfit that was unrendered moves it into the rendered
  prefix after refresh while the selected hash remains selected. A rendered
  outfit outside the chosen board is not promoted merely because it is
  rendered.
- Generator-only tests and `scripts/verify/e2e/parity.mjs` show no score or
  generator-ranking diff—the new ordering is confined to the Today board
  projection.

### Manual acceptance checklist (isolated test tenant)

1. Configure live generation on and use a tenant whose Top-75 board has both
   rendered and unrendered outfits. Open **CYCLE [75]**: every card before the
   first unrendered card has its lookbook image; no rendered card follows an
   unrendered one. Confirm the rendered count equals the prefix length.
2. Compare the same board before and after the change using a fixed fixture:
   the 75 hashes and counts match as a set; only order changed. Verify Top 5 is
   the new first five and matches the deck.
3. Turn live generation off and repeat the prefix check. If the board has few
   rendered looks, confirm the untouched remainder still follows in its old
   relative order.
4. Render an unrendered card in the board and let the completion refresh land.
   It should move into the rendered prefix; the anchored card must not jump to
   another outfit and Back/reload links still select by hash.
5. Apply a sub-vibe filter and `photosOnly`; rendered-first order survives.
   Trigger Shuffle; its explicit random order is allowed to differ.

---

## 7. Required Doc Updates

- **`docs/LOW_LEVEL_DESIGN.md`** — in the Styling Engine/Today state sections,
  document that the limit-75 result is stable-partitioned rendered-first after
  selection for the Today projection, and that `today` is the same ordered
  board's first five. State that scoring and the other generator callers are
  unchanged.
- **`docs/HIGH_LEVEL_DESIGN.md`** — update the rendering flow’s “lookbook
  photos prioritized if liveGen=false” note and the Top-75/Top-5 wording to the
  rendered-first Today order for both modes.
- **`docs/ROADMAP_AND_BACKLOG.md`** — `HD-045` row, intro range and plan link,
  and reconciliation note; flip to Implemented with the landing commit when
  shipped.
- **`src/components/settings/ControlPlaneView.tsx`** — the existing
  `lookbookOnlyInDeck` description already promises photos ranked first; no
  setting or copy change is needed unless the implemented wording becomes
  inaccurate.
- No schema, API contract, design-token, privacy or deployment documentation
  change is required.

---

## 8. Open Questions

None blocking. This plan interprets the request as sorting the **existing**
selected Top-75 board. Making every Top-75 item rendered (by dispatching
renders) or admitting rendered outfits from outside the selected 75 are
separate product changes and are explicitly out of scope.

---

## 9. Implementation Notes (2026-12-20)

- Added [`src/shared/outfit-order.ts`](../../src/shared/outfit-order.ts) with
  `isRenderedOutfit()` and a non-mutating stable `orderRenderedFirst()`
  partition.
- Applied `orderRenderedFirst()` inside the cached `TodaySolve` producer in
  [`src/app/api/state/route.ts`](../../src/app/api/state/route.ts). The
  generator, scoring, diversity, limit and every other generator caller remain
  unchanged.
- Added helper coverage in
  [`tests/shared/outfit-order.test.ts`](../../tests/shared/outfit-order.test.ts)
  and API coverage in
  [`tests/api/state-views.test.ts`](../../tests/api/state-views.test.ts) for the
  rendered prefix, membership preservation, both live-generation modes,
  `today`/`board`/`full`/`slim` consistency, raw-generator order and cache
  hits.
- Updated [`docs/LOW_LEVEL_DESIGN.md`](../LOW_LEVEL_DESIGN.md) and
  [`docs/HIGH_LEVEL_DESIGN.md`](../HIGH_LEVEL_DESIGN.md) to document the
  canonical Today-board order.
- Verification: `npm run typecheck`, focused tests (10/10), `npm test`
  (202/202), `npm run test:verify`, and `DOCKER_BUILD=1 npm run build` all
  passed. The interactive manual checklist remains for a local UI session.

# HD-042 — Foldability: View-Scoped Presence and Foldable Regions

- **Status:** Implemented (2026-12-19)
- **Date:** `2026-12-19`
- **Repo Baseline:** `3e339cf` (`main`) — includes `HD-040` (`7159b24`) and the HD-041/HD-042 plan records
- **Backlog IDs:** `HD-042`
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-19-just-rendered-view.md](2026-12-19-just-rendered-view.md) (the `rendered=<jobId>` view and flat render manifest), [2026-12-19-mobile-experience-hardening.md](2026-12-19-mobile-experience-hardening.md) (touch targets and `DialogSurface`), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (view mounting and bundle boundaries), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md)
- **Execution Order:** policy + fold contract → `FoldRegion` primitive → triptych authoring pilot → Just-Rendered triptych result groups (optional group provenance) → mobile/keyboard pass → docs and full verification. Phases 1–2 are independently shippable; Phase 3 is the only part that needs a new (additive) render-reference field.

---

## 1. Context & Product-Direction Rationale

Heimdall is deliberately dense: a view is a stack of large, always-expanded modules. The
`StarterTriptychPanel` alone is a 679-line, full-width panel with upload, likeness, batch-size,
quota, preview, job and result controls. It is always expanded in both places it appears:

- Closet onboarding (`OnboardingEnrichmentView.tsx`, as Step 02).
- Queues Hub (`QueuesHubView.tsx`) in both the `bake` sub-view and the `all` sub-view. `all` also
  mounts the re-tag, archived and calibration panels.

There is no shared disclosure primitive today: only the two header popovers use
`aria-expanded`. Folding is always ad hoc or absent. Separately, the new Just Rendered view
(`HD-039`) flattens every rendered item into one list. A triptych job produces three cards per
triplet, and a packed `bake_queue.flush` can mix triptych panels with singles, but the batch has
no group identity. The view therefore cannot say "these three cards are one triptych"; every
panel looks like an independent render.

The useful distinction is not just "collapsed or not". It is:

1. **Does this thing belong in this view at all?** An authoring triptych baker does not belong
   inside a read-only render result. Showing it folded would still be the wrong screen.
2. **If it belongs, how much should it occupy at rest?** A secondary queue module can be
   present but folded to a meaningful header. A triptych result group can be shown, and folded
   as a group, without losing its identity.

That pair — **view-scoped presence and disclosure** — is what "foldability" should mean. It is a
property of the *placement* of a region in a view, not a boolean on a component. A fold widget
alone cannot decide that the triptych baker should not be on the render screen, and hiding via
CSS cannot replace not rendering something irrelevant.

The trigger examples for this draft are:

- **Triptych authoring vs. the render view.** Just Rendered is an outcome-only, full-screen
  view driven by `?rendered=<jobId>`. Its origin page stays mounted behind an inert, opaque
  dialog. Authoring controls such as the triptych baker must never be added to this view;
  they stay on the origin and are inaccessible while the dialog is open. Do not add a folded
  triptych baker to Just Rendered to "fix" clutter: omit it.
- **The triptych baker in Queues.** In `Queues → All` it is a secondary module among four;
  it is a reasonable first candidate to start folded. In `Queues → Bake`, and during
  onboarding, it is the primary task and starts open. It stays foldable in every placement.
- **Triptych results in Just Rendered.** When a job has more than one identifiable group, or
  a flush mixes triptychs and singles, its triptych output is a foldable group rather than
  three unexplained neighbours. A flat job with one visible triptych and a header that
  already says "3-UP TRIPTYCH" does not get a second, redundant group frame.

**Why now.** HD-039 has just introduced one shared render-results view across every portal;
HD-040 is establishing the shared overlay and touch-target rules; HD-041 is changing where
non-Today views mount and load. A tiny, explicit fold contract is cheaper to add before those
surfaces are copied into more views. This is not a general redesign of the information
architecture and not a licence to turn every section into an accordion.

### Visual preview — before/after concept boards

These concept boards were produced before implementation and remain a design reference. They are
DOM-level mockups, not screenshots of the shipped UI; see §4 for the implemented contract and §9
for the verification that landed.

![01 — Queues → All before/after: the 679-line triptych baker always expanded versus the foldable chrome header with the dispatch queue moved up](../assets/foldability-hd042/01-queues-triptych-before-after.png)

![02 — Just Rendered before/after: six flat cards versus provenance-backed triptych groups, with Group 02 folded to its header](../assets/foldability-hd042/02-just-rendered-triptych-groups-before-after.png)

![03 — Animated interaction replay: fold Group 01 to its header, reopen it, with Group 02 left folded](../assets/foldability-hd042/03-just-rendered-fold-loop.gif)

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **Two separate axes: presence and disclosure.**
   - `absent` — the host view must not render the region at all.
   - `present` + `open` — full content.
   - `present` + `folded` — a compact but self-identifying header plus a toggle; the body is
     hidden.
   "Folded" is never a synonym for "absent". If a thing does not belong in a view, omit it;
   do not ship a folded header for it.

2. **The host view owns presence; the placement owns the default.** A component must not
   decide that it is hidden on some page. The same triptych component can start open in
   onboarding and folded in `Queues → All` because those are different placements in
   different views. No `foldable` flag inside `StarterTriptychPanel` turns into a hidden
   feature switch.

3. **The view is the current route context, with overlays taking precedence.**
   A view is identified from existing state: `renderedJob !== null` is the `render` view;
   otherwise `tab` plus its relevant sub-view (`queueView`, onboarding placement, etc.).
   This adds **no URL parameter** and no route. In the Just Rendered overlay the underlying
   origin view stays mounted and inert; its fold state is not reset when the overlay opens or
   closes. It is not part of the overlay's view tree.

4. **Fold state is view-local and ephemeral in v1.** It is React state keyed by
   `(view, unit)`, not a user preference, not in `config.json`, not in SQLite, not in
   `localStorage`, and not in URL history. Leaving a view or refreshing returns to that
   view's declared default. Browser Back still closes the view; it does not toggle a fold.
   Persistence can be considered later as a separate preference feature.

5. **Folding hides presentation, not work.** A folded region stays mounted. Its body is
   hidden from layout and the accessibility tree; its hooks, polling, subscriptions, drafts,
   file selection and job notifications keep running. Folding must not reset the component,
   cancel a render, stop progress, or schedule a refresh. Only `absent` (not part of the
   view) avoids mounting the region. Do not promise data-fetch or bundle savings from a fold.
   If a consumer wants deferred mounting, that is a separate "defer" concept, not this one.

6. **Folding never changes state by itself.** The default is used for the first render of
   that placement. A poll, job transition, error, or data refresh must not open or close a
   region the user has toggled. A new job the user starts from inside the open body is
   naturally visible; a job completing while the body is folded changes only the header
   summary. There is no "force open on error": the header must carry the error/status and
   the open affordance.
   For initial defaults, use static placement rules, not asynchronously loaded state. Do not
   briefly start open and then collapse when jobs arrive.

7. **A folded state must be legible by itself.** The resting header always carries: the
   region's title, a compact status/count or outcome summary that the placement can supply,
   and a labelled toggle. An unlabelled chevron or a mystery collapsed row is not acceptable.
   If a header needs live status, the placement passes it from data it already has; the
   header must not introduce a second fetch or a second poller just to say "3 running".
   If a status exists (active job, paused job, error), it must remain visible while folded.

8. **Do not add redundant chrome.** The fold trigger reuses the region's existing
   `.chrome-cap-strip` / `.dymo-punch` material. There is no new border, card, round corner,
   shadow, gradient, or animated height. Per the design system, the change is a `0ms` snap.
   When a group wrapper would only repeat information already in the view header (for
   example one triptych in a single-triplet `triptych.run`), omit the wrapper rather than
   adding a foldable frame around it.

9. **Triptych results are grouped from provenance, never from a pattern.** The current render
   manifest is flat. New triptych output groups come from explicit, optional group metadata
   attached when the triplet is recorded, and from the triplet records that already exist in
   a `triptych.run` checkpoint. Do not infer groups from "three consecutive cards", image
   count, or a client-side guess. Old jobs without group data remain flat. No new database
   table, job type, route, or media path is required.

10. **Accessibility is part of the contract.** Toggle is a native `<button>` with a visible
    text label, `aria-expanded`, and `aria-controls` referencing the body. The body is hidden
    natively (and `inert` where descendants could still be reachable), so hidden controls
    are not tabbable or announced. Toggling does not move focus off the button, and the
    header's hit area meets the touch-target floor settled by HD-040. A fold is not a modal
    and must not push history or create another dialog layer. An `aria-live` status may only
    announce meaningful job status, never each fold toggle.

11. **First adoption is intentionally narrow:** the general contract/primitive, the
    triptych authoring panel in its three placements, and triptych result groups in Just
    Rendered. Other large panels are follow-ups after this is proven; they are not silently
    folded in the same change.

### Explicit non-goals

- A global "compact mode", density preference, or per-user saved folds; a new theme,
  navigation redesign, or a generic accordion system.
- Turning every queue/settings/onboarding section into a collapsible panel at once.
- Changing permissions, credit reservation, job scheduling, render output, prompt/scoring
  logic, media storage, or the `/api/jobs` public summary.
- Adding a `fold` URL parameter, browser history entries, server config, or DB migration.
- Suspending/resuming work, unmounting stateful bodies to save memory, or lazily loading a
  folded body. If deferred mounting is needed later, extract its data/lifecycle first and
  treat it as a separate design.
- Hiding errors, destructive confirmations, required setup, quota state, or active-job status
  inside a collapsed area with no summary. Folding a required onboarding step is allowed;
  silently removing it is not.
- Replacing responsive layout (`hidden md:block` etc.) with fold state. Responsive rules
  decide what fits; foldability decides what is secondary in a given view.

---

## 3. Current Baseline, Constraints & Risks

### What exists now

| Surface | Current behaviour | Relevance to this plan |
| :--- | :--- | :--- |
| `StarterTriptychPanel` | One `<section>` with its own chrome strip, copy, likeness upload, batch size, preview, job list, and results. Always fully rendered. Props include `mode="onboarding" \| "queue_hub"`. | The pilot foldable authoring region. Must preserve its existing effects and local state. |
| `QueuesHubView` | `queueView === "all"` mounts re-tag (when non-empty), archived, calibration and bake panels. `bake` mounts the triptych panel and queue controls. | Placement rules: `all` starts folded, `bake` starts open. |
| `OnboardingEnrichmentView` | Renders the triptych panel as Step 02 after the enrichment review. | The primary onboarding task; starts open. |
| `JustRenderedView` | Full-screen overlay from top-level `route.renderedJob`; flat `<ol>` of `RenderBatchItem` cards; lightbox for inspection; close returns to the origin view. | The render view. Authoring is already absent from its tree because it lives on the inert origin page. Triptych result grouping is the new piece. |
| `src/lib/lookbook/render-batch.ts` | `extractRenderRefs()` rebuilds hashes from payload/checkpoint/result; `buildRenderedBatch()` resolves current lookbooks. `RenderBatch`/`RenderBatchItem` have no group field. For `bake_queue.flush`, completed `remainingTriplets` are removed from the checkpoint. | Group provenance must be recorded while the triplet is still known; it cannot be reconstructed after the fact from a completed flush. |
| `DialogSurface` / `useDialogSurface` | Portals full-screen dialogs below the lightbox and makes the app shell inert (HD-040 working tree). | Confirms the Just Rendered view is already exclusive. Fold toggles inside it must not create another dialog/history layer. |

### Constraints and traps

- **`StarterTriptychPanel` contains real lifecycle.** It fetches its state, watches
  `useSharedJobsPoller`, and calls `onLookbooksGenerated` when an active job becomes
  `completed` or `quota_paused`. Its batch-size selection, preview and file input are local
  state. An implementation that conditionally renders the panel body when folded will lose
  child state on collapse, stop those callbacks, and may miss a completion refresh. Use a
  mounted body with the native `hidden` attribute (and `inert`), not `{open && <Body/>}`.
- **The header is not allowed to contain nested buttons.** The existing chrome strip holds
  quota/status text. Converting the whole strip into a toggle must not put separate action
  buttons inside it. Actions remain in the body; the header is one button with text/status
  children. Preserve the two-punch layout visually.
- **The fold toggle must not conflict with the outer chrome.** Do not wrap the panel in a
  second `.swiss-grid`/`.chrome-cap-strip`; the region's own header becomes the trigger and
  the existing inner well becomes its body. Avoid duplicate border rows and double padding.
- **View keys are not the same as tabs.** `?rendered=...` leaves `tab` untouched so the origin
  can be restored. `queueView` is a sub-view; a queue `all` view and a queue `bake` view are
  different placements. Onboarding is not a route tab. Resolve precedence explicitly rather
  than reading `tab` alone.
- **Unknown/undeclared pairs default to absent.** Policy should be an allowlist for
  fold-participating units. A future view must opt a unit in; it should not inherit a
  foldable triptych just because it embeds the same component. Component-internal defaults
  would defeat this.
- **No grouping data exists today.** For `triptych.run`, all triplets remain in
  `checkpoint.triplets` (including status), so the read path can derive groups. For
  `bake_queue.flush`, the handler removes a triplet from `remainingTriplets` once done and
  pushes its panels to `rendered[]` with only hash/file/provider/model. Attach an optional
  group descriptor at that push point, or retain a completed-group history; do not add a
  third derivation path.
- **Old jobs must not change visually.** The render manifest is also consumed by tests and
  persisted job history. New fields must be optional/back-compatible; missing groups fall
  back to the current flat list. `triptych.run` groups can work retroactively from its
  checkpoint, but legacy packed flushes cannot be recovered and must stay flat.
- **Do not overstate the data.** A quota-paused or partially failed triplet can have two or
  one completed panels. It is still one group with an accurate "2 of 3" style count. A
  deleted lookbook stays as an unavailable card in its group. Do not pad missing panels or
  drop the group when filenames are missing.
- **No new `?rendered` semantics.** Grouping is presentation of the same job-exact batch.
  `requestedCount`, `renderedCount`, ordering, dedup, auth, `404`/`409`, `no-store`, and
  versioned media URLs stay unchanged. The public `/api/jobs` summary remains stripped.
- **Concurrent UI work.** HD-040 touches `DialogSurface`, mobile safe areas and touch
  sizes; HD-041 moves tab bodies behind dynamic imports/readiness gates. Land or reconcile
  with those before changing the shared overlay/mount points. The fold primitive belongs in
  the small shared UI chunk (not a new heavy provider), and none of this state belongs in
  the paint-first read model. Do not rewrite `page.tsx` or `JustRenderedView` wholesale.
- **Testing boundary.** `tsconfig.test.json` excludes `.tsx`. Keep policy resolution and group
  derivation in pure `.ts` modules and test those. A DOM interaction check is an opt-in
  verification (or the HD-040 browser gate), not a `node:test` `.tsx` import. Do not add a
  dependency for this.

---

## 4. Target Design

### 4.1 Vocabulary and the policy decision

A **fold unit** is a named region with one identity, one header, and one body. It is not a
single control. Examples: `triptych.baker`, `render.triptych-group`.

A **view key** identifies the composition currently on screen:

```text
if route.renderedJob != null      → "render"          (overlay takes precedence)
else if route.tab === "queues"    → `queues.${route.queueView}`
else if onboarding placement      → "closet.onboarding"
else                              → route.tab          (only units declared for that view participate)
```

The policy resolver returns one of:

```ts
type FoldDisposition =
  | { presence: "absent" }
  | { presence: "present"; defaultOpen: boolean };
```

The first implementation can keep a small declarative table in
`src/shared/foldability.ts`; it must be the single place that answers "is this unit here, and
how does it start?". A view that omits the unit gets `absent`; an unknown unit/view pair also
returns `absent`. There is no side effect and no React import in that module.

| View key | Triptych authoring baker | Triptych results in Just Rendered |
| :--- | :--- | :--- |
| `closet.onboarding` | present, starts **open**, foldable | n/a |
| `queues.all` | present, starts **folded**, foldable | n/a |
| `queues.bake` | present, starts **open**, foldable | n/a |
| `render` | **absent** — never render an authoring module inside this view; the origin shell stays inert | see §4.3: a sole redundant group frame is omitted; multi/mixed groups are foldable and start open |

These defaults are static per placement. They do not depend on quota, job status, viewport,
or data arrival. Live status is carried in the header (next section), not used to decide
whether the body starts open.

State is a simple per-unit `open | folded` value in the owning client component, initialised
once from the placement's default. Use a `key={`${viewKey}:${unitId}`}` (or equivalent
resettable component boundary) so a genuinely new view gets its own default. Re-renders,
mode changes that stay in the same view, job poll updates and errors must not re-initialise
it. No global provider or `localStorage` is needed for v1.

### 4.2 `FoldRegion` — the one presentation primitive

New client component `src/components/ui/FoldRegion.tsx` (name flexible), consumed by both
pilots:

- **Props (shape, not final spelling):** a stable `unitId`, a resolved placement (or
  resolved default/presence), a header/title renderer, an optional live `status`/`summary`
  node or text, and the existing body as children. The caller resolves policy; the primitive
  does not know what a triptych is or which page it is on.
- **Markup:** the region's existing chrome strip becomes one `<button type="button">` with
  `aria-expanded={open}` and `aria-controls={bodyId}` (stable `useId`). A visible
  `OPEN [+]` / `FOLD [−]` label (or the established glyph convention) sits at the end. The
  body is a sibling of the header, still rendered, and gets the native `hidden` attribute and
  `inert` while folded. Ensure an author CSS rule cannot override `[hidden] { display: none }`
  for the body. Add a small `data-fold-unit`/`data-fold-state` hook only if the verification
  script needs it.
- **Behaviour:** a click, Enter or Space toggles local state only. It does not call
  `navigate`, push history, fetch, mutate the server, or change a job. Focus remains on the
  toggle. No animation, transitions, or scroll-to-top. Re-opening shows the same component
  instance, same selected batch size, same uploaded likeness, same inline notices, and same
  results.
- **Header content:** the existing title and compact status/quota text stay. Add the fold
  label and, when folded, a one-line outcome summary supplied by the placement. For the
  triptych panel this can read `3-UP BAKER · 2/5 CREDITS · JOB RUNNING 1/3 · OPEN [+]`.
  Do not add a second poll or status fetcher to fill this line. Do not put interactive
  children inside the toggle button.
- **Accessibility:** the heading is a proper heading sibling of/inside the control as
  required by the existing heading hierarchy; the toggle's accessible name is meaningful
  without relying on the glyph (e.g. "Open 3-up triptych baker" / "Fold 3-up triptych
  baker"). A folded body is excluded from the accessibility tree and is not tabbable even
  where `inert` is unavailable; keep the native `hidden` as the baseline. With the HD-040
  overlay contract, a fold inside the Just Rendered dialog stays a disclosure, not a second
  modal and not a history entry. Hit area follows HD-040's target floors; at 320px the
  header must wrap its status rather than push the toggle off-screen.
- **Styling:** reuse `.chrome-cap-strip`, `.dymo-punch`, `.swiss-grid`, existing tokens and
  `.action-cell` treatments. No new material layer or token. No `rounded-*`, shadow, blur,
  gradient, or `transition-all` / duration classes. The state change is an instantaneous
  printed-sheet snap.

### 4.3 Just Rendered triptych groups

The render view keeps its current header and item cards. The change is to stop flattening
triptych sets and to make a set a foldable block when grouping adds information.

**Server manifest (additive, optional):**

- Add an optional group descriptor to internal rendered references (for example
  `renderGroup?: { id: string; kind: "triptych"; ordinal: number }`) and carry it into the
  read model as `RenderBatchGroup = { id, kind: "triptych", ordinal }` plus
  `RenderBatchItem.groupId: string | null` (and a `groups` list if that is simpler for the
  view). IDs are stable within one job; do not expose filesystem/job payload data.
- **`triptych.run`:** derive one group per completed triplet from `checkpoint.triplets` and
  its `tripletIndex`; all completed panels of that triplet share its group ID, in
  left→center→right order. This also repairs old `triptych.run` records from existing
  checkpoints.
- **`bake_queue.flush`:** when a triplet succeeds, attach the same optional descriptor to
  every panel entry before/while appending to `rendered[]` (the flush handler currently
  strips this context). Preserve it through checkpoint/last-result copies. Attach no group
  to single renders. Legacy flushes without the field stay flat — no count/order heuristic.
- Keep first-seen hash dedup and item order. A group survives unavailable/deleted panels and
  partial triplet completion; an explicit group with one or two surviving items is valid and
  should display its real count. Do not invent missing cards.
- Keep response security and auth exactly as today: tenant-owned job only, active job
  `409`, non-render/unknown/foreign `404`, `no-store`, no `payload`/`checkpoint`. The only
  API change is additive group metadata in this same response. No route count change.

**View composition:**

- Walk the ordered items and produce blocks in outcome order. A block is either one card or
  a group of consecutive items sharing a group id. A group has an accessible heading
  (`TRIPTYCH 01 // 2 OF 3 LOOKBOOKS` for a partial, `// 3 LOOKBOOKS` complete) and the fold
  toggle; its cards keep their existing ordinal/title/unavailable/degraded/lightbox
  presentation. A group does not reorder items relative to singles.
- **Omit the wrapper when it adds no information.** If the whole view is one triptych group
  and the view header already identifies the batch as `3-UP TRIPTYCH` (the single-triplet
  `triptych.run` case), render the current flat card grid without a redundant group header.
  Likewise, do not add a fold around a single item. When there are several groups, or a
  packed flush contains triptych groups and singles, every triptych group gets its foldable
  header; singles remain plain cards.
- **Default open for every result group.** The purpose of Just Rendered is to inspect what
  was just produced; the first implementation makes groups foldable but does not hide them
  by default. The user can fold any group. (A future "fold all"/first-open default is a
  product decision, not required for the contract; see Open Questions.)
- Folded groups keep their heading/count and the toggle. Their cards are hidden/inert; the
  existing per-card lightbox and `unavailable` states are unchanged. Toggling a group never
  triggers a fetch or changes the batch.
- If old/odd job data has an item referring to an unknown group id, treat it as an
  ungrouped card rather than dropping the item. If a declared group has zero resolved items,
  do not draw an empty frame.

### 4.4 Files and boundaries

| File | Purpose |
| :--- | :--- |
| `src/shared/foldability.ts` *(new)* | View keys, fold units, policy table, pure resolver/reducer for tests. No React/server imports. |
| `src/shared/render-groups.ts` *(new)* | Pure Just Rendered block planner: flat/single-triptych handling, ordered groups + singles, unknown-id fallback, label/count formatting. |
| `src/components/ui/FoldRegion.tsx` *(new)* | Accessible, mounted-body fold chrome; no app-domain knowledge. |
| `src/components/queues/StarterTriptychPanel.tsx` | Reuse its existing chrome as the fold header; body becomes the hidden/inert sibling. Preserve every hook and callback. |
| `src/components/queues/QueuesHubView.tsx` | Pass the `queues.all` / `queues.bake` placement defaults; do not make the panel infer them. |
| `src/components/closet/OnboardingEnrichmentView.tsx` | Pass the onboarding placement; remains open by default. |
| `src/components/ui/JustRenderedView.tsx` | Render grouped blocks and foldable triptych group headers; omit redundant single-group chrome. |
| `src/types/jobs.ts`, `src/lib/jobs/handlers.ts`, `src/lib/lookbook/render-batch.ts` | Optional group provenance in internal rendered refs; additive batch grouping fields; preserve legacy flat fallback. |
| Tests | Pure fold policy tests; render-batch helper and API manifest tests. |

No new API route, DB table, config field, media key, or job type. Do not introduce a global
provider for fold state; props/local state are enough for two adjacent features and keep
HD-041's bundle boundaries intact.

---

## 5. Ordered Execution Steps

### Phase 0 — Persist the direction (this draft)

1. Add this plan and the `HD-042` backlog row; link the overlapped `HD-039`, `HD-040` and
   `HD-041` plans. Record the interpretation that "render view" is the Just Rendered overlay
   (`?rendered=<jobId>`). If that is wrong, change the policy row first; the contract is
   still the same.
2. Do not start with a new design token or a general accordion framework.

### Phase 1 — Resolve, then render the primitive

3. Add `src/shared/foldability.ts` with view/unit types, the allowlist policy table from
   §4.1, a pure `resolveFoldDisposition` (unknown → absent) and toggle/default logic if it
   can be kept pure. Add `tests/shared/foldability.test.ts` for: `render` precedence over
   origin tab; `queues.all` vs `queues.bake` vs onboarding defaults; unknown pair absent;
   no mutation/shared state between calls; and a folded unit does not change view state.
4. Add `FoldRegion.tsx` using the existing chrome. Make the default/defaultOpen explicit per
   placement, render the body unconditionally, and verify (browser/React inspection) that
   hiding uses `hidden` + `inert`, the toggle has `aria-expanded`/`aria-controls`, no nested
   buttons exist, and focus stays on the header after a toggle. Add no animation or effects.

### Phase 2 — Triptych authoring placement pilot

5. Refactor `StarterTriptychPanel` so its existing chrome strip is the `FoldRegion` header
   and its current inner panel/body is the region body. Keep the body mounted and all
   existing effects/polling intact. Pass live status/quota/worker summary that is already in
   the component into the header summary. Do not create a second card around it.
6. Thread placement from the two callers: `OnboardingEnrichmentView` → onboarding
   (open); `QueuesHubView` → `queueView === "bake"` open and `queueView === "all"` folded.
   The component's `mode` prop stays a content/copy concern; it is not the view policy.
7. Check the two non-obvious states by hand: folding while a triptych job is running must
   show progress/error in the header and must still deliver the existing completion
   callback/refresh; folding after choosing a batch size/likeness must reopen with those
   values and notices intact. In the Just Rendered overlay, confirm no triptych authoring
   controls are in its tree and the origin panel is inert, not removed/reset.
8. Stop here if the user wants the authoring pilot first: it needs no server/data change and
   delivers the view-scoped fold behaviour on its own.

### Phase 3 — Triptych result groups in Just Rendered

9. Add optional group provenance to the internal render references. For `triptych.run`,
   derive groups from `checkpoint.triplets`; for `bake_queue.flush`, record the group while
   a triplet is still active and its panels are appended to `rendered[]` (including
   paused/partial and requeue paths). Do not change panel hashes, order, credit flow,
   packing, or job payload summary. Preserve unknown/legacy entries as ungrouped.
10. Extend the read model/types with the additive grouping fields and make
    `extractRenderRefs`/`buildRenderedBatch` preserve them, keeping first-seen dedup and
    unavailable/current-lookbook resolution. Add focused helper/API tests before touching
    the view.
11. Update `JustRenderedView` to compose ordered single/group blocks. Give a triptych group
    its header/toggle only when grouping adds information (not for a sole group already
    named in the view header; not for singles). Keep all existing card/lightbox/unavailable
    behaviour and the response states. Use FoldRegion and default groups open.
12. Exercise the edge cases: single-triplet job, multiple triplets, mixed flush (triptych +
    singles), quota-paused/partial triplet, a group with an unavailable/deleted item, old
    flush without metadata, duplicate hashes, missing group id, and a failed group with no
    cards. No heuristics in any of these.

### Phase 4 — Mobile, docs, verification

13. Reconcile with HD-040's touch targets and `DialogSurface` changes, and HD-041's dynamic
    tab boundaries. Confirm the toggle is reachable at 320px, does not overflow its chrome
    header, and does not change the modal's focus/scroll/Back contract. Add a fold assertion
    to the opt-in layout gate if one exists by then.
14. Update the docs listed in §7, then run the gates in §6. If group provenance is deferred,
    keep the policy table's render row stating that the baker is absent and report the
    grouping as deferred rather than claiming it shipped.

---

## 6. Verification & Test Plan

### Automated

- `npm run typecheck` — must cover the new component props, policy types and optional group
  fields.
- `npm test -- tests/shared/foldability.test.ts tests/lib/lookbook/render-batch.test.ts tests/api/render-batch.test.ts`
  then `npm test` — pure policy outcomes, legacy/new manifest construction, ordering,
  dedup, partial/unavailable groups, auth/404/409 unchanged.
- `npm run test:all` and `DOCKER_BUILD=1 npm run build` — route count stays the same (no new
  `/api` route), design-system invariants stay green, client bundles build.
- No new route-count or auth-invariant edit is expected. Existing render-batch tests must
  pass unchanged for the old-job flat path; add new cases beside them.
- If a browser/CDP gate is available from HD-040, add checks for `aria-expanded`,
  `aria-controls`, hidden body/tab order, and the toggle's 320px hit area. Do not add a
  `.tsx` import to `node:test`.

### Manual acceptance matrix

| Scenario | Expected |
| :--- | :--- |
| Closet onboarding | Triptych Step 02 is open on first arrival and has a fold toggle. Folding leaves the header with step identity/status and lets the user reopen it. |
| Queues → All | Triptych starts folded with a self-identifying header; other queue panels stay where they are. Quota/job state is visible in the header. |
| Queues → Bake | Triptych starts open; the toggle still works. The body does not lose selected count or notices when folded and reopened. |
| Active triptych job, folded | Header reports progress/status; poll/callback still fires; no automatic expand or collapse. |
| Just Rendered from a triptych completion | No authoring triptych panel in the view; the single triple's cards are the current flat grid unless the batch has multiple/mixed groups. |
| Just Rendered from multiple triplets / packed flush | Triptych cards are in foldable groups in original order; singles remain singles; counts and unavailable/degraded states are correct. |
| Legacy packed flush without group data | Flat cards, no guessed group headers. |
| Keyboard / screen reader | Tab reaches each toggle; Enter/Space toggles; button name/expanded state is announced; hidden body controls are skipped; Escape/Back still close the dialog only. |
| 320×568 and 390×844 | Header wraps, toggle stays on-screen and ≥ the agreed target; no horizontal scroll; no animation. |
| Browser refresh / leaving the view | Defaults return (ephemeral state). Browser back from Just Rendered restores the origin and its prior folds because the origin stayed mounted. |

### Failure/regression checks

- Folding must not create a second fetch, a second poller, a new history entry, a toast, a
  quota change or a job-state change. Check network/job state before and after a toggle.
- `aria-expanded` must be false/true exactly with the visible body; no hidden tab stops.
- No fold around required error/empty states that removes the message or action.
- No regression to HD-039 counts/ordering, lightbox, media versioning, or 404/409 handling.
- No design-system violations; no `transition-*`, soft shadow, rounded corners, or new token.

---

## 7. Required Doc Updates

- **`docs/DESIGN_SYSTEM.md`** — add a concise Foldability section: presence vs disclosure,
  header-owns-toggle, native button/ARIA, mounted hidden body, no animation, chrome reuse,
  no redundant wrapper, and when not to fold.
- **`docs/HIGH_LEVEL_DESIGN.md`** — describe the view-scoped fold contract and the render
  view's result-group behaviour, including that authoring stays out of Just Rendered.
- **`docs/LOW_LEVEL_DESIGN.md`** — update the Just Rendered manifest/UI sections with the
  optional triptych group fields and legacy flat fallback; note the placement policy and
  ephemeral state. Keep the route inventory unchanged (no new route).
- **`docs/plans/2026-12-19-just-rendered-view.md`** — cross-link the grouping/extension and
  note the additive group fields supersede its "flat cards only" assumption when implemented.
- **`docs/plans/2026-12-19-mobile-experience-hardening.md`** and
  **`docs/plans/2026-12-19-paint-first-today.md`** — cross-link interaction points (touch
  target/overlay contract; shared chunk and no fold state in the read model) if the links
  are not already recorded here.
- **`docs/ROADMAP_AND_BACKLOG.md`** — keep `HD-042` status and the plan link current when
  phases land. `README.md` only if the user-facing feature list needs the new affordance;
  no AGENTS.md change is expected unless foldability becomes an always-on repo invariant.

---

## 8. Open Questions

The implementation adopts the draft defaults: "render view" is the Just Rendered overlay
(`?rendered=<jobId>`); triptych result groups start open and fold on demand; fold state is
ephemeral per placement; and both pilots (authoring baker and result groups) ship together.
The former questions are retained here as the decision record only.

---

## 9. Implementation Note (2026-12-19)

Landed: `src/shared/foldability.ts`, `src/components/ui/FoldRegion.tsx`,
`src/shared/render-groups.ts`, the `StarterTriptychPanel` / `QueuesHubView` /
`OnboardingEnrichmentView` placement pilot, optional group provenance in
`src/types/jobs.ts` / `src/lib/jobs/handlers.ts` / `src/lib/lookbook/render-batch.ts`, and
the grouped `JustRenderedView` rendering. New coverage:
`tests/shared/foldability.test.ts` and `tests/shared/render-groups.test.ts`; updated render
batch/handler tests. `npm run typecheck`, `npm test` (197 pass), `npm run test:all`, and
`DOCKER_BUILD=1 npm run build` pass. No fold URL/config/DB
state, no new API route, and no render pipeline logic change were added. The HD-041
boot path remains independent and untouched.

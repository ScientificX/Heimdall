# HD-039 — Just-Rendered View From Every Render-Complete Notification

- **Status:** Implemented in working tree (2026-12-19)
- **Date:** `2026-12-19`
- **Repo Baseline:** `ae67c38` (`main`) plus the current uncommitted working tree (`HD-035`, `HD-001`, and related in-flight edits — do not reset or overwrite unrelated files)
- **Backlog IDs:** `HD-039`
- **Related / Supersedes:** [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md), [../HIGH_LEVEL_DESIGN.md](../HIGH_LEVEL_DESIGN.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), [2026-12-17-job-queue-phase-3-and-4.md](2026-12-17-job-queue-phase-3-and-4.md), [2026-12-18-render-credit-ledger-and-crash-recovery.md](2026-12-18-render-credit-ledger-and-crash-recovery.md), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (follow-up triptych result groups and additive group provenance)
- **Execution Order:** server manifest reader + tests → authenticated read endpoint → URL-addressable Just Rendered view → notification wiring for every render portal → docs and full verification.

---

## 1. Context & Product-Direction Rationale

Render completion is announced in the bottom-right thermal completion dock (`HeimdallCompletionDock` /
`CompletionTicket`, `src/components/ui/HeimdallLoader.tsx`), but the ticket only reports status. It rarely
gives the user a way to see the lookbooks that were actually produced:

- `bake_queue.flush` shows `Rendered X/Y queued looks via Gateway!` with no action.
- `antigravity.bake` shows **View Today**, which lands on the general Today board rather than the baked items.
- Waited `direct_render_outfit` successes (Today Top-5 / Deck, 5-Day & Trip, per-item Queues render) show a
  success ticket with no action.
- `triptych.run` (Queues Hub and the Closet onboarding `StarterTriptychPanel`) has no completion ticket at all;
  its three-up panels only appear as the job's inline state. A triptych job can contain multiple triplets
  (and therefore many rendered lookbooks).

After a render the user currently hunts across Today (only the active mode's Top-5 / deck), the 5-Day planner,
and the Bake Queue to find what was just produced. The completion notification should be a doorway to the
outcome, not just status copy.

The change is low-risk because every user-initiated render already converges on four durable `jobs.db` job
types (`lookbook.render`, `bake_queue.flush`, `triptych.run`, `antigravity.bake`), and each job record already
holds the outcome references needed to rebuild its exact rendered set. No render pipeline or credit contract
needs to change.

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **A render batch is one render job.** Its identity is the `jobs.db` job id; there is no new
   `render_batches` table and no client-supplied list of hashes in a URL. The job record is the manifest.
2. **The Just Rendered view is URL-addressable and portal-independent.** It opens through a new top-level
   route-state field / query parameter `rendered=<jobId>` and renders as a full-screen overlay from the app
   shell. Opening it does not change the active tab, mode, outfit, queue filter, or scroll-origin state;
   closing it returns to the originating portal.
3. **One authenticated, tenant-scoped read endpoint** resolves a job id to the render batch:
   `GET /api/jobs/{jobId}/rendered`. Derivation stays server-side because `/api/jobs` deliberately strips
   `payload` and `checkpoint` from `PublicJobSummary`.
4. **Every render-completion ticket with at least one rendered item gets a primary action** — e.g.
   `VIEW ALL 6 RENDERED` (singular: `VIEW RENDERED`) — that calls `navigate({ renderedJob: job.id })`.
   This includes partial successes (for example a flush that rendered 4/6 before failing), triptych quota
   pauses, and mixed triptych-panel + single lookbooks from one packed flush.
5. **Resolve current lookbooks, not frozen file paths.** The manifest maps each rendered `signatureHash` to
   the tenant's current `lookbooks` row. A deleted or replaced item stays in the list (counts and order are
   preserved) and renders as an "unavailable" tile instead of silently disappearing.
6. **Existing ticket TTL behaviour stays unchanged.** The view itself is reload-safe while its job record
   exists (jobs have bounded retention), and the URL is bookmarkable; this increment does not add a second
   notification or a global "last render" chrome control.

### Explicit non-goals

- No cross-job recent-renders gallery, archive, or search; one view shows exactly one completed job's outcome.
- No delete/re-render/queue/retry controls inside the view and no per-item "open in Today" link in v1.
  Existing `ImageLightbox` inspection is the only item action.
- No changes to job payloads/results, render credit reservations, `PublicJobSummary`, or `/api/jobs` listing.
- No new notification for asynchronous `lookbook.render` jobs that complete via polling: waited direct-render
  requests already produce their own success ticket, and adding a poller success ticket would double-notify.
  The nightly scheduler (`scheduler.nightly_render` / async `lookbook.render`) is not a portal and stays out
  of scope.
- No admin console render notifications, no push notifications, no schema migration, and no new media
  authorization path (thumbnails continue to use the existing `/api/media/lookbooks/*` route).

---

## 3. Current Baseline, Constraints & Risks

### Where completion is observed today

| Origin | Render job / path | Completion observation | Current ticket |
| :--- | :--- | :--- | :--- |
| Today Top-5 / Deck; 5-Day & Trip; Queues per-item | waited `direct_render_outfit` → `lookbook.render` | `useTodayActions.ts` success branch after `postAction()` | `"New ... lookbook cached!"` / `"Regenerated ... cached!"` — **no action** |
| Today / Week planner / Queues, Antigravity direct | `antigravity.bake` | `page.tsx` `handlePolledJobTransition` | `"New 1:1 full-body lookbook baked & ready!"`, action **View Today** |
| Queues → Bake Queue (flush all / singles / packed) | `bake_queue.flush` | `page.tsx` `handlePolledJobTransition` | success / partial copy, **no action**; already includes `renderedCount`, `failedCount`, `requestedCount`, and `durationMs` |
| Queues Hub triptych panel; Closet onboarding `StarterTriptychPanel` | `triptych.run` | page-level `useJobsPoller` transition (the panel separately refreshes `/api/triptych`) | **no global completion ticket**; only inline panel state and the earlier dispatch notice |
| Closet onboarding | same `StarterTriptychPanel` | same page-level poller | same |

### Where the rendered item references live

All four render job records already contain enough information to reconstruct their items **on the server**:

| `job.type` | Rendered item references | Requested / count source |
| :--- | :--- | :--- |
| `lookbook.render` | `payload.signatureHash` (one signature) | one; `status === "completed"` |
| `bake_queue.flush` | `result.rendered[].signatureHash` (final result also covers packed triptych panels); fall back to `checkpoint.rendered[]` for older/partial rows | `result.requestedCount`, `result.renderedCount`, `result.failedCount` |
| `triptych.run` | `checkpoint.triplets[].panels[].signatureHash` where triplet `status === "done"` (left→right order per triplet) | `result.generatedLookbooksCount` / `checkpoint.completedTriplets` |
| `antigravity.bake` | `result.job.completedHashes` (fallback `checkpoint.bakeJob.completedHashes`) | `signatureHashes.length`, `completedHashes.length` |

`PublicJobSummary` removes both `payload` and `checkpoint`, so the browser cannot derive the triptych and
Antigravity manifests from `/api/jobs`. That is why the manifest needs its own server reader.

### Constraints, traps, and mitigations

- **No extra notification for `lookbook.render` poller transitions.** The waited `direct_render_outfit`
  response already notifies from `useTodayActions`. `useJobsPoller` calls `onJobTransition` only when a job
  moves from an active phase (or `refund_pending`); its first snapshot does not replay completions. Do not add
  a second success ticket for the same job. (Scheduler renders are the only async `lookbook.render` caller
  today and are explicitly out of scope.)
- **A direct wait response does carry `jobId`.** `enqueueLiveLookbookRender()` returns `jobId` on the waited
  `live_gateway` path; `direct_render_outfit` also returns it through `jsonTraced`. Use `res.jobId` for the
  ticket action. The Antigravity direct path only returns a dispatch acknowledgement; its completion arrives
  later through the `antigravity.bake` transition, which already has `job.id`.
- **Packed flushes mix item kinds.** A single `bake_queue.flush` may contain triptych panels and singles; the
  view must union `rendered[]` entries in outcome order, not assume every item is a 1:1 single or that the
  requested count is `completedTriplets * 3`.
- **Triptych job counts live in the triptych result, not a generic render result.** Use
  `generatedLookbooksCount` for the ticket's rendered count. A quota-paused triptych with some completed
  triplets must still open the view for those completed panels (and include the pause reason in the ticket
  copy, not as a manifest error).
- **Route parsing resets tab-specific fields.** `parseRouteFromSearch()` derives many fields inside
  `tab === "today" | "closet" | "queues"` branches. `rendered` is cross-portal: parse and serialize it at the
  top level for every tab, and preserve it through tab-state patches without wiping `tab` / `mode` /
  `outfit` / `queue`.
- **Route-count invariant.** `tests/invariants/design-system.test.ts` asserts `17` route files; adding
  `src/app/api/jobs/[id]/rendered/route.ts` requires updating that assertion to `18` (and the LLD route
  inventory table/API section).
- **Tenant isolation.** `getJob()` is a global lookup. The new GET must require the job's
  `userSlug === auth.user.slug` for everyone (including admins — an admin must not view another tenant's
  render manifest through their own tenant context), and always run inside `runWithTenant(auth.user)`.
  Return `404` for unknown, foreign-tenant, and non-render jobs alike (do not reveal existence).
- **Job retention / stale links.** Completed jobs are pruned by the existing retention policy. An opened URL
  must render a clear "render record expired / not found" state, not a spinner forever. No cross-job lookup.
- **Replaced or deleted lookbooks.** Lookbook rows are replaced on regeneration by signature hash and can be
  deleted. Resolve each reference against the current `getAllLookbooks()` index; an absent row becomes an
  `unavailable` item with `filePath: null` and a fallback title. Never return filesystem paths — only the
  existing `/api/media/lookbooks/...` URL, which remains session-scoped.
- **Do not trust client lists.** The only input is the job id (validated with the existing `JOB_ID_RE`
  semantics / `[A-Za-z0-9_-]{4,80}`). Refuse active jobs (`409`) or jobs of non-render types (`404`); do not
  accept `signatureHash` query parameters.
- **Test boundaries.** `tsconfig.test.json` excludes `.tsx`. Put the manifest derivation and completion
  copy/count helpers in `src/lib` / `src/shared` pure modules and test those; the view is verified by
  `npm run typecheck` / `DOCKER_BUILD=1 npm run build` and a manual portal checklist.
- **UI rules.** The overlay must reuse existing primitives (`.chrome-cap-strip`, `.dymo-punch`, `.swiss-grid`,
  `.swiss-cell`, `HeimdallModuleLoader`, `ImageLightbox`), zero border radius, no soft shadows/transitions,
  and hold at `320px` width. No new design token is needed.

---

## 4. Target Design

### 4.1 Read endpoint — `GET /api/jobs/[id]/rendered`

New file: `src/app/api/jobs/[id]/rendered/route.ts` (same `[id]` dynamic-segment name as the existing
`/api/jobs/[id]` route).

- `requireAuthUser(req)` → `401` on missing session; run the whole read under `runWithTenant(auth.user)`.
- `ensureJobSystemReady()`; `getJob(id)`; reject if `!job`, malformed id, `job.userSlug !== auth.user.slug`, or
  `!RENDER_JOB_TYPES.has(job.type)` with `{ ok: false, error: "Job not found.", traceId }` and `404`.
- If the job is still active (`queued` / `running` / `waiting_external`), return `409`
  `"Render is still in progress."`; the view only opens for an outcome. `paused` (quota-paused triptych) is a
  valid outcome if it has rendered items.
- Build the batch with a new server helper module `src/lib/lookbook/render-batch.ts`:
  - `extractRenderRefs(job: JobRecord): RenderRef[]` — pure, per the table in §3; filter empty/duplicate
    `signatureHash` values while preserving first-seen order; keep optional `title` for triptych panel /
    Antigravity item fallback.
  - `buildRenderedBatch(job, lookbooks): RenderedBatch` — index `lookbooks` by `signatureHash`, add
    `lookbookId`, title, `filePath`, `createdAt`, `renderMeta`, `unavailable`.
  - A `RENDER_JOB_TYPES`/`isRenderJobType` shared guard (same module as the completion helper, §4.4).
- Response (`200`, `Cache-Control: no-store`, `X-Heimdall-Trace-Id` like the sibling jobs route):

```json
{
  "ok": true,
  "batch": {
    "jobId": "job_mxrgowpm_c1f1a3",
    "jobType": "bake_queue.flush",
    "status": "completed",
    "completedAtMs": 1766090000000,
    "requestedCount": 6,
    "renderedCount": 5,
    "items": [
      {
        "signatureHash": "a1b2c3d4e5f6a7",
        "lookbookId": "live_a1b2c3d4e5f6a7",
        "title": "Linen overshirt + ecru trousers",
        "filePath": "/api/media/lookbooks/live_a1b2c3d4e5f6a7.webp",
        "createdAt": "2026-12-19T01:23:45.000Z",
        "renderMeta": { "source": "live", "degraded": false },
        "unavailable": false
      }
    ]
  },
  "traceId": "tr_..."
}
```

- Items are in job outcome order (triptych left→center→right, then singles). `renderedCount` is
  `items.length` (not the requested total); `requestedCount` is the job's best-known total. Each unavailable
  item remains in `items` with `lookbookId: null`, `filePath: null`, `title` from the job metadata when
  available, and `unavailable: true`.
- The response must **not** include `payload`, `checkpoint`, raw storage status, or any filesystem path. Do not
  widen the `/api/jobs` public summary.

### 4.2 URL state and the Just Rendered view

- Extend `AtelierRouteState` (`src/shared/url-router.ts`) with `renderedJob: string | null`
  (default `null`), serialized as `rendered=<jobId>` regardless of `tab`. Parsing validates the job id shape
  (same character/length contract as `JOB_ID_RE`) and ignores invalid values rather than failing the route.
  Add it to `DEFAULT_ROUTE_STATE`, `parseRouteFromSearch` (top-level, not inside a tab branch), and
  `serializeRouteToSearch` (omit when null); `formatRouteDocumentTitle` returns
  `Heimdall · Just Rendered` while set. Existing params keep their current precedence and round-trip.
- `page.tsx` renders `<JustRenderedView />` whenever `route.renderedJob` is a non-null job id, above the
  current tab content (sibling of the completion dock) so it works identically from Today, Week, Queues
  (including Closet onboarding). Opening uses `navigate({ renderedJob: jobId })` (push so browser Back
  closes it); closing uses `navigate({ renderedJob: null })` and leaves every other route field untouched.
- New component `src/components/ui/JustRenderedView.tsx` (cross-portal shell view; no new domain folder):
  - Fetch the read endpoint on mount / job id change with `cache: "no-store"` and an `AbortController`.
  - Loading: `HeimdallModuleLoader`; expired/404: `.chamber-halftone` message with a Close button and retry
    for transient failures; empty batch: "No rendered items in this batch."; partial batches: show the
    rendered count and a concise "N of M requested" line.
  - Full-screen `role="dialog" aria-modal="true"` overlay, scrollable body; `.chrome-cap-strip` +
    `.dymo-punch` header labelled `JUST RENDERED // N ITEMS`; close button has an accessible label; Escape
    closes; body scrolls independently; respect `.pb-safe-nav` / mobile bottom safe area. It sits below the
    existing `ImageLightbox` (`z-[100]`) so item inspection still layers correctly.
  - Items in an ordered grid (1 column at 320px, 2–3 columns as width allows): ordinal, title, optional
    degraded badge via `getDegradedBadgeInfo(item.renderMeta)`, and an `<img>` whose src is
    `appendMediaVersion(item.filePath, toMediaVersion(item.createdAt))` (reuse `src/shared/media-url.ts` for
    cache-busting). Clicking an image opens the existing `useImageLightbox`. Missing items show a bordered
    placeholder with the title/signature suffix and "LOOKBOOK NO LONGER AVAILABLE".
  - No radius/soft-shadow/gradient/transition classes; use the existing Tailwind token utilities and
    primitives. No new lightbox, no new toast system, no new HTTP polling loop.

### 4.3 Completion-notification wiring (all portals)

Create `src/shared/render-completion.ts` (isomorphic, unit-testable) with:

- `RENDER_JOB_TYPES` / `isRenderJobType()`;
- `getRenderCompletionSummary(job: Pick<PublicJobSummary, ...>): { renderedCount, requestedCount } | null`
  for the four job types (`lookbook.render` = 1 when completed, `bake_queue.flush` from `result.renderedCount`,
  `triptych.run` from `result.generatedLookbooksCount`, `antigravity.bake` from
  `result.job.completedHashes.length` with graceful `0`);
- `formatRenderCompletionAction(count)` → `VIEW RENDERED` for 1, `VIEW ALL N RENDERED` otherwise;
  return no action when count is 0;
- `getRenderJobIdFromDirectResponse(res)`-style narrow helper if useful for `jobId` extraction from
  `direct_render_outfit` (`res.jobId ?? res.job?.id`).

Ticket changes — keep existing copy/tone/duration where it already exists:

| Location | Change |
| :--- | :--- |
| `src/app/page.tsx` `handlePolledJobTransition` → `bake_queue.flush` | On the success, partial-success, and failed-with-rendered branches, add `actionLabel: formatRenderCompletionAction(renderedCount)` and `onAction: () => navigate({ renderedJob: job.id })` whenever `renderedCount > 0`. Leave the queued/cancelled-with-0 branch untouched. |
| `src/app/page.tsx` `handlePolledJobTransition` → `antigravity.bake` | On completed, replace the current **View Today** action with the Just Rendered action for `job.id` (use completed lookbook count for the label). Keep fault/refund branches unchanged. |
| `src/app/page.tsx` `handlePolledJobTransition` → `triptych.run` | Add the missing success ticket: for `completed` and `paused` (quota-paused) outcomes with `generatedLookbooksCount > 0`, push a `LOOKBOOK` / `done` (or partial `queued`) ticket with the count and the Just Rendered action. This is the single completion ticket for both Queues Hub and Closet onboarding because the page-level poller is shared by both. Keep `StarterTriptychPanel`'s inline progress notice; it is not a ticket. |
| `src/hooks/useTodayActions.ts` → `handleGenerateLiveLookbook`, `handleRegenerateOutfit`, `handleRenderBakeQueueItemLive` | On waited `live_gateway` success (and any direct response whose `jobId` is present), add the same Just Rendered action pointing at `res.jobId`; keep the existing success text/tone. Antigravity direct response stays the queued dispatch ticket — its completion is handled by the poller row above. |
| `src/hooks/useTodayActions.ts` → `handleFlushBakeQueue` | No change: its notification is the queued acknowledgement, not the completion. The completed `bake_queue.flush` transition in `page.tsx` owns the view action. |
| `src/components/queues/StarterTriptychPanel.tsx` | No new ticket. Its job/summary refresh continues; the page-level `triptych.run` transition supplies the completion ticket. |

All view actions call the same `navigate({ renderedJob: job.id })` path (wrap in a small `openJustRendered`
callback if useful); do not navigate to Today. Do not add a `lookbook.render` terminal branch to
`handlePolledJobTransition` — that is the only duplicate-ticket risk, and waited direct renders already
notify. The refund-pending branch (`describeJobTransitionNotice`) stays a separate credit notice and does
not receive a view action.

---

## 5. Ordered Execution Steps

1. **Shared types/helpers + manifest extraction.** Add the `RenderedBatch` DTO types (in `src/types/lookbook.ts`
   or `src/types/jobs.ts`), `src/shared/render-completion.ts`, and
   `src/lib/lookbook/render-batch.ts::extractRenderRefs()` / `buildRenderedBatch()`. Export the render-job
   guard. Add unit tests for all four job types, packed-flush unions, multi-triplet triptych order, missing
   lookbooks, duplicate hash collapse, and count fallbacks.
2. **Read endpoint.** Add `src/app/api/jobs/[id]/rendered/route.ts` following the sibling `/api/jobs/[id]`
   auth/trace pattern; add 401/400-or-404/409/happy-path/cross-tenant tests; update the route-count assertion
   in `tests/invariants/design-system.test.ts` from `17` to `18`.
3. **URL state.** Extend `src/shared/url-router.ts` with `renderedJob` (`rendered`), document title and
   round-trip parse/serialize; extend `tests/shared/url-router.test.ts` for portability across tabs, invalid
   values, and preservation of unrelated params.
4. **View component.** Add `src/components/ui/JustRenderedView.tsx`; mount it in `page.tsx` from the route
   state; add fetch/abort, loading/error/empty, ordered responsive item grid, `ImageLightbox` open, missing
   tile, Escape/close, and accessible dialog labelling. Reuse existing classes/primitives only.
5. **Wire all notifications.** Update `handlePolledJobTransition` (flush, Antigravity, triptych),
   `useTodayActions` (waited direct success paths) to use the shared action-label helper and
   `navigate({ renderedJob: jobId })`; add the triptych completion ticket; do not add a poller success ticket
   for `lookbook.render`. Verify there is at most one completion ticket per job transition and zero-action
   tickets when `renderedCount === 0`.
6. **Docs and final verification.** Update LLD/HLD/README (below), update this plan's status and `HD-039` row
   after implementation; run the commands in §6 and the manual portal checklist.

---

## 6. Verification & Test Plan

### Automated

```bash
npm run typecheck
npm test -- tests/shared/url-router.test.ts tests/shared/render-completion.test.ts tests/lib/lookbook/render-batch.test.ts tests/api/render-batch.test.ts tests/invariants/design-system.test.ts
npm test
npm run test:verify
DOCKER_BUILD=1 npm run build
```

Expected:

- New manifest tests cover all 4 job types, mixed packed flush (triplets + singles), multi-triplet order,
  quota-paused/partial output, deleted/missing lookbooks, duplicate refs, malformed job ids, and legacy
  checkpoint/result fallbacks.
- API tests cover `401` unauthenticated, `404` malformed/unknown/foreign-tenant/non-render, `409` active,
  `200` happy path (all rendered items, including triptych panels), `unavailable` item shape, no `payload` /
  `checkpoint` / absolute paths in the response, and `Cache-Control: no-store`.
- Router tests assert `?rendered=job_...` round-trips from any tab, invalid ids are ignored, and opening/closing
  the view does not change `tab`, `mode`, `outfit`, or `queue`.
- Completion-helper tests assert counts per job type, singular/plural labels, no action at zero, and that
  `bake_queue.flush` copy uses the existing rendered/requested counts.
- `tests/invariants/design-system.test.ts` route count is `18`; the new TSX contains no banned
  `rounded-*`, `backdrop-blur`, soft-shadow, `transition-all`, or `hover:scale-*` classes.
- `npm test` / `test:verify` / production build pass with no live network or `./data/` mutation (isolated
  `createTestWorkspace()` fixtures, stub job rows + lookbooks).

### Manual acceptance checklist (dev server; use isolated temp data or a test tenant)

1. **Today** — render a single lookbook (waited live gateway) → ticket has `VIEW RENDERED` → opens one item;
   close/Back returns to the same Today mode/outfit. **5-Day & Trip** regenerate does the same.
2. **Queues per-item render** and **Flush Bake Queue** (packed + singles) → completion ticket shows the full
   rendered count → view lists every single and every triptych panel, in order; partial failure shows only the
   rendered subset, never the failed look.
3. **Triptych** from Queues Hub and from Closet onboarding (multi-triplet) → one completion ticket per job;
   view shows 3 items per completed triplet; quota pause shows the completed panels with the pause message.
4. **Antigravity direct** completion → the completion ticket's action opens the batch, not the Today board.
5. Reload `/...?rendered=<jobId>` after the ticket disappears → view still loads; a deleted lookbook shows the
   unavailable tile; an expired/unknown id shows the clear error state with Close.
6. 320px mobile width, keyboard Escape/focus, and `ImageLightbox` stacking all behave; opening the view does
   not change the underlying portal URL state other than `rendered=...`; browser Back restores the portal.

---

## 7. Required Doc Updates

- **`docs/LOW_LEVEL_DESIGN.md`** — §4.6 URL query parameter table: add `rendered` (`jobId`, all tabs, opens
  the Just Rendered overlay); UI component hierarchy row for `JustRenderedView`; §5.4: add the
  `GET /api/jobs/[id]/rendered` contract (`401/404/409/200`, tenant ownership, DTO, derivation table, no
  payload/checkpoint exposure); note the completion ticket → view flow in the client polling section.
- **`docs/HIGH_LEVEL_DESIGN.md`** — add one sentence to the Rendering flow describing completion tickets
  opening the job-exact Just Rendered view (no diagram/topology change).
- **`README.md`** — one user-facing feature/flow line for the Just Rendered completion action if the feature
  list is updated.
- **`docs/ROADMAP_AND_BACKLOG.md`** — add/update `HD-039` (Draft → Implemented when landed) and its relative
  link; this draft updates the backlog now. Update the intro count/list.
- **`docs/plans/README.md` linkage** is via this file; after implementation update this plan's **Status** and
  the roadmap row with the implementing commit.
- **`docs/DESIGN_SYSTEM.md`** — no new token/primitive rule is introduced (reuse existing primitives), so no
  edit is required unless the implementation adds a new class. `AGENTS.md` needs no change; `findings.md`
  has no matching finding.

---

## 8. Open Questions

None blocking. Deferred follow-ups (do not fold into this increment): per-item "Open in Today" /
delete / re-render actions inside the view; a persistent last-render chip or history beyond the ticket's
existing TTL; scheduler-push tickets; and surfacing an un-rendered/failed item list with retry controls.

---

## 9. Implementation Notes (2026-12-19)

- Added [`src/shared/render-completion.ts`](../../src/shared/render-completion.ts) (`RENDER_JOB_TYPES`,
  `getRenderCompletionSummary`, `formatRenderCompletionAction`, `extractRenderJobId`) and
  [`src/lib/lookbook/render-batch.ts`](../../src/lib/lookbook/render-batch.ts) (`extractRenderRefs`,
  `buildRenderedBatch`) with unit coverage for all four job types, packed-flush unions, multi-triplet
  triptych order, paused/partial counts, missing lookbooks and fallback sources.
- Added `GET /api/jobs/[id]/rendered` ([route](../../src/app/api/jobs/%5Bid%5D/rendered/route.ts)) with
  tenant-strict auth (`401`/`404`/`409`/`200`), `Cache-Control: no-store`, and no payload/checkpoint exposure
  ([API tests](../../tests/api/render-batch.test.ts)). Route-count invariant updated to `18`.
- Added `renderedJob` / `rendered=<jobId>` to the URL router
  ([`url-router.ts`](../../src/shared/url-router.ts)) and mounted the cross-portal
  [`JustRenderedView`](../../src/components/ui/JustRenderedView.tsx) in `page.tsx`; `ImageLightbox` now
  exposes `isOpen` so Escape closes the lightbox first and only then the overlay.
- Wired the Just Rendered action into flush, Antigravity, waited direct render, and the new triptych
  `completed`/`paused` completion ticket; polled `lookbook.render` deliberately stays notification-free to
  avoid duplicate tickets.
- Verification: `npm run typecheck`, `npm test` (148 pass), `npm run test:verify` and
  `DOCKER_BUILD=1 npm run build` all pass.

- **HD-042 follow-up (2026-12-19):** the existing render-batch response now carries optional
  triptych provenance (`groups[]` + `item.groupId`) and `JustRenderedView` renders foldable group blocks
  when grouping adds information. No new route, table or job type; legacy batches stay flat. See
  [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md).

# HD-046 — End-to-End Runtime Performance Engineering

- **Status:** Draft
- **Date:** `2026-12-20`
- **Repo Baseline:** `fea8674` (`main`, post-`HD-040`/`HD-041`/`HD-042`/`HD-045`)
- **Backlog IDs:** `HD-046`; addresses `findings.md` `[H-13]`, `[H-16]`, `[H-26]`, `[H-34]`, `[M-03]`, `[M-11]`, and the eager-analytics / post-mutation refresh slices of `[M-24]` and `[H-24]`
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-18-scheduler-nightly-pre-render.md](2026-12-18-scheduler-nightly-pre-render.md), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (`HD-041` staged boot baseline), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (`HD-042` `FoldRegion` contract), [2026-12-19-wardrobe-driven-purchase-intelligence.md](2026-12-19-wardrobe-driven-purchase-intelligence.md) (`HD-043` `S0`–`S6` solver & OKLab worker consumers), [2026-12-20-rendered-first-top-75.md](2026-12-20-rendered-first-top-75.md) (`HD-045` Today board partition)
- **Execution Order:** Phase 1 (`0-diff` combinatorial solver & analytics acceleration) → Phase 2 (view-scoped mutation refreshes, cached audits & sync FS syscall elimination) → Phase 3 (media zero-copy/304, lazy waterfall & image pagination) → Phase 4 (React render isolation, input debouncing, compositor keyframes & chunk deduplication) → Phase 5 (event-driven `jobs.db` dormancy & non-blocking observability I/O) → Phase 6 (Python CV worker `float32`/LUT vectorization, ONNX arena/RSS trim & Node↔Worker multipart streaming)

---

## 1. Context & Product-Direction Rationale

`HD-001` hoisted per-candidate `loadConfig()` out of `scoreOutfitCandidate()` and `HD-041` made initial Today boot paint-first by splitting `/api/state` into `boot`, `today` (head 5), `board` (75), `week`, and `full` while dynamically importing non-Today tabs. However, deep profiling and full-stack runtime auditing against a Magio-scale tenant (`133` garments, `167` lookbooks, `24` archived combos, `104` pairwise affinities) show seven major runtime bottlenecks remaining across the Node server, React client, SQLite job queue, and Python CV sidecar:

| Runtime Path / Subsystem | Measured Baseline (`fea8674`, isolated 133g/167lb benchmark) | Root Cause | Target After `HD-046` |
| :--- | :--- | :--- | :--- |
| **Single-mode solve (`generateRankedOutfits`)** | **`206.8 ms`** (`sharp_tailoring`) to **`1,470.5 ms`** (`casual_weekend`); **`968.3 ms`** (`office_smart`, dry) | Evaluates **421,964** candidates/call; runs `extractOutfitStyleFeatures` before cheap vetoes; constructs **165k–230k** full `ScoredOutfit` objects with OpenSSL SHA-1 (`170 ms`), ISO `new Date(lastWornAt)` parses, double `.sort().join("+")` lookbook/twin keys, prose allocations, and a `4.1M`-comparison full sort when `totalScore` is an integer `0..99`. | **`< 45 ms`** p50 across all modes (**25–35× faster**, synchronous event-loop block eliminated) with **100% `0-diff` parity**. |
| **Multi-solve planners & Closet Analytics** | `solveFiveDayWeek`: **`3,368.5 ms`**<br>`buildStarterTriptychPreview`: **`2,910.7 ms`**<br>`analyzeClosetUtilizationAndOrphans`: **`11,905.7 ms`** | 5 to 40+ sequential `generateRankedOutfits` calls; `lockedIds` pins do not prune outer category loops (`30×` top / `24×` trouser / `5×` shoe wasted iterations); `ArchiveTasteSignals` recomputed every call. | `solveFiveDayWeek` **`< 150 ms`**;<br>`triptychPreview` **`< 180 ms`**;<br>`closet_analytics` **`< 450 ms`**. |
| **First user mutation (`WEAR`, `BOOST`, `SKIP`, `+ QUEUE`, `LAUNDRY`)** | **`~3.5–4.6 s`** button busy spinner + **`509.3 KB`** JSON payload | `HomePage.postAction` (`src/app/page.tsx:477`) unconditionally calls `fetchFullState()` → `GET /api/state?view=full&includeWeek=1`, undoing `HD-041` on the first click by forcing cold `TodaySolve` + cold `solveFiveDayWeek` + uncached audits. | **`< 60 ms`** on Today (`view=today` `~24 KB` or direct action-payload patch; Week/Full deferred until visited). |
| **Warm `/api/state` & `/api/media` sync FS syscalls** | `view=full` (warm solve): **`11.3 ms`**, **`1,748` sync FS syscalls** (`exists=1056, stat=683, read=9`); `view=boot`: **`54` sync FS syscalls** (`read=7`) | `buildFormalityCombinationAudit` & `buildCalibrationOverview` are uncached and stat all 167 lookbooks twice; `readJsonSecretsAt` (`secrets.local.json`) has **zero** cache (re-reading/parsing/SHA-256-hashing on every R2 `getMediaStore()` call). | **`0` sync FS syscalls** inside sub-second stat-coalescing TTL on warm `boot`/`today`/`board`/`week`/`full`/`media` hits. |
| **Media & DOM image waterfall** | `/api/media` copies full buffers on `200` and reads disk/R2 before checking `304`; `120` eager staging images (`~368 MB` RGBA) in Enrichment Review; `75` full-res `756×1344` (`~665 KB`) WebPs fetched for `20×24 px` Deck filmstrip stamps; `10` dual-mounted `OutfitCard`s on Today | `new Uint8Array(obj.buffer)` copies `Buffer` bytes; `store.getObject()` precedes `If-None-Match`; `0/35` `<img>` tags set `width`/`height` and `25/35` omit `loading="lazy"`/`decoding="async"`; `StarterTriptychPanel` fetches images & preview while folded (`[hidden]`). | Zero-copy `200`, stat-first `304`, **1** eager `fetchPriority="high"` LCP hero, **`0`** network fetches from hidden folded panels, paginated grids. |
| **React client re-render & input churn** | `0` `React.memo` boundaries; 2 s full-tree poll re-renders; keystroke `replaceState` thrash; Settings slider `429`/disk-write storm (`[H-26]`); `~105 KB` duplicated `ImageLightbox` JS across 7 chunks | Unmemoized `JobsPollerContext`, `ImageLightboxContext` (unused `isOpen`), `useTodayActions`, and `panelContext`; render-phase `setDeckAnchor` double-render in `LookDeckCycler`; barrel `ImageLightbox.tsx` imports; monolithic `114.2 KB` `ClosetTabPanel`. | Isolated subtree renders, debounced URL/config commits, **`0`** duplicated lightbox chunks, split Closet sub-tabs (**−65% initial Closet JS**). |
| **Background queue, logging & Python CV worker** | Idle `jobs.db`: **`5` `BEGIN IMMEDIATE` write tx/s** (`432k/day`) + `10` sync `stat`/s; `logEvent`: `12` sync VFS syscalls/line; `readLocalLogs`: up to **`140 MB`** sync slurp (`300–900 ms` freeze); Node import: **`600 MB`** heap spike (`1024m` cap); Python worker: **`~1,745 MB`** peak RSS (`1792m` cap), `float64` `pow(2.4)`, `56–201 MB` 3D broadcast, `~80 MB` `sklearn`, `500+` sequential R2 calls & $O(N^2)$ (`3,600`) draft SQL `UPDATE`s | Unconditional 1 s `setInterval` write-lock polling; `fs.appendFileSync`/`readFileSync`; `readFileSync` + `new Uint8Array(buf)` copy instead of `fs.openAsBlob`; `rembg` ignoring ORT thread/arena options + glibc dirty heap retention; unbatched sequential R2 & full-batch draft rewrites. | **`0` queries/s** when `jobs.db` is idle; **`0` sync syscalls** per log line; **`< 15 ms`** async reverse log scan; **`< 4 MB`** Node upload stream; **`−350–500 MB`** worker peak/idle RSS & **3–10× faster** CV math. |

Why now: `HD-040`–`HD-042` and `HD-045` stabilized the UI shell, staged boot read model, and foldable regions, while `HD-043` (`S1`–`S6`) is about to add multi-mode marginal `with`/`without` wardrobe evaluations and server-side `enrichment-worker` (`method: "oklab"`) product swatching. Accelerating the solver, read/mutation cycle, I/O layer, and CV worker first removes multi-second Node event-loop stalls and container OOM risk on the `1024m`/`1792m` production VPS caps while multiplying the speed of `HD-043`.

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **Bit-for-bit `0-diff` scoring & ranking parity is a hard merge gate.**
   - Every optimization in `src/lib/styling/{engine,planners,analytics,taste-calibrator,garment-rules,style-packs}.ts` must produce **100% identical** `ScoredOutfit` rankings, scores, breakdowns, `signatureHash` tie-breaks, `whyItWorks`, `cautions`, 5-day week plans, trip capsules, and analytics counts across `menswear`, `womenswear`, and `unisex`.
   - Pruning rules may only hoist or short-circuit conditions that already unconditionally return `null` inside `scoreOutfitCandidate()`.
2. **Preserve all Graphic Realism (`docs/DESIGN_SYSTEM.md`) & UX contracts (`HD-040`, `HD-041`, `HD-042`, `HD-045`).**
   - `0px` border radius, `0ms` snap transitions, light-default `localStorage['heimdall_theme']`, `<link>`-only Google Fonts in `src/app/layout.tsx`, `HeimdallLoader.tsx` 4-tier loaders + `CompletionTicket`, `DialogSurface` focus/inert/safe-area behavior, and `FoldRegion` mounted `hidden`/`inert` DOM semantics remain untouched.
   - Moving `.scan-aperture-bar` and `.sync-rail` animations to compositor-only `transform` must keep the exact `steps(8, end)` stepped mechanical motion and pixel geometry.
3. **Mutations refresh only active slices; background slices invalidate lazily.**
   - `postAction` must stop forcing `GET /api/state?view=full&includeWeek=1` when the user is on Today, Week, or Laundry. Active views re-fetch only their required slice (`today`, `board`, `week`, or `full`), while inactive loaded slices are marked stale so they reload on next tab entry.
   - Actions whose HTTP response already carries the authoritative mutated collection (`archive_combination`, `restore_archived_combination`, `update_archived_reason`, `queue_bake_lookbook`, `remove_bake_queue_item`, `dismiss_taste_calibrator_prompt`) patch `useWorkspaceData` directly without redundant `/api/state` round-trips when active scores are unchanged.
4. **Coalesce filesystem `stat` checks in memory with immediate write-through invalidation.**
   - Cache `secrets.local.json` (`readJsonSecretsAt`) by `mtimeMs` just like `config.json` and `global_config.json`, and apply a short monotonic `250 ms` `stat`-skip window across `loadConfig`, `loadGlobalConfig`, `readJsonSecretsAt`, `syncCatalogFromSeedIfChanged`, and `isMultiUserInitialized`.
   - Every in-process writer (`saveConfig`, `saveGlobalConfig`, `save*SecretField`, seed catalog writers) and `clearHeimdallGlobals()` must invalidate/update the cache immediately so tests and runtime mutations observe zero staleness.
5. **All new caches live on `globalThis` and clear in `clearHeimdallGlobals()`.**
   - Key every server cache by tenant identity + `getDbRevision()` + relevant config/input digest (`AGENTS.md` §2), cap entry counts with deterministic LRU eviction, and register cleanup in `tests/helpers/env.ts`.
6. **Keep existing `/api/state` and `/api/media/[...slug]` wire compatibility & security headers.**
   - Preserve `requireAuthUser` + `runWithTenant` on every API route, `normalizeMediaRelPath()` prefix/extension allowlisting, and `Cache-Control: private`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` on `/api/media/[...slug]`.
7. **Zero new runtime services or heavy native Node image dependencies.**
   - Do not add `sharp` or Chromium to the `1024m` Next.js container, and remove `scikit-learn` from `services/enrichment-worker/requirements.txt` once replaced by deterministic pure-NumPy `float32` K-Means++ (`k <= 3`, `default_rng(42)`).

### Explicit non-goals

- Changing outfit scoring weights, candidate pool caps (`16` shirts / `14` polos / `24` trousers / `5` shoes), or `footwearList` ordering (`[H-17]` and `[H-15]` change scoring parity and remain separate product decisions).
- Deleting `SIM_PRESETS` or `getBridgeArchetypes()` in this plan — owned by `HD-043` Slice `S3` (Phase 1 here accelerates the underlying solver so both current analytics and `HD-043` `S1`–`S2` run an order of magnitude faster).
- Service Worker (`sw.js`) offline caching (`HD-016`) or replacing Google Fonts with `next/font/google` (banned by `AGENTS.md` offline-build rule).
- Multi-process / Redis job coordination (`jobs.db` runs inside a single Node container per deployment).

---

## 3. Current Baseline, Constraints & Risks

- **Parity & `Date.now()` sensitivity in `scoreOutfitCandidate()`:**
  - Line `650` of `src/lib/styling/engine.ts` computes `(Date.now() - new Date(p.lastWornAt).getTime()) / (86400 * 1000)`. Capturing `const nowMs = Date.now()` once at the entry of `generateRankedOutfits()` (or accepting an optional `nowMs` internal parameter) and pre-parsing `Date.parse(g.lastWornAt)` per garment eliminates ~450,000 Date allocations per solve while keeping `scripts/verify/e2e/parity.mjs` (`FIXED_NOW_MS` `Date.now` stub) 100% bit-identical.
- **400-bucket lazy SHA-1 & `inspectHash` edge case:**
  - In `generateRankedOutfits()`, `scored.sort()` orders strictly by:
    1. `hasLookbook` (`1 | 0`, active only when `!cfg.features.liveLookbookGeneration`),
    2. `totalScore` (integer `0..99`),
    3. `lookbookMatchType === "exact"` (`1 | 0`),
    4. `compareSignatureHashAsc(a.signatureHash, b.signatureHash)`.
  - That defines exactly `2 × 100 × 2 = 400` disjoint integer buckets (`0..399`). Within a single bucket, `signatureHash` tie-breaking is still required before diversity selection so tied candidates enter `usedTopTr` / `usedLookbooks` in the exact same deterministic order.
  - When `options.inspectHash` is provided (deep-link diagnostics in `resolveFocusedOutfit`), `totalScoredRank` requires knowing the exact rank of `inspectHash` across all surviving candidates: count higher-bucket survivors via `bucket.length` in $O(1)$ per bucket and only hash/sort the single bucket containing `inspectHash` (or fall back to full-bucket hashing only when `inspectHash` is set).
- **Lookbook matching without eager per-candidate SHA-1:**
  - Step 1 already evaluates every pre-baked `LookbookEntry` directly (`~167` items). By indexing `LookbookIndex` not only by `signatureHash`, `exactSetKey`, and `twinSetKey`, but also by canonical 6-slot ID tuple (`baseTop|midLayer|blazer|outerwear|trousers|footwear`) and tracking `garmentIdsInAnyLookbook: Set<number>` (dense integer garment indices), Step 2/3 candidates that share **any** piece absent from `garmentIdsInAnyLookbook` skip `findVerifiedLookbook` in $O(1)$ with zero array/string allocations, and exact 6-slot matches hit in $O(1)$ without running SHA-1 on unrendered candidates.
- **`seed_catalog.json` resurrection & transaction rules (`AGENTS.md` §2):**
  - Do not alter `seed_catalog.json` write lockstep on garment/lookbook mutations; keep all SQLite `BEGIN IMMEDIATE ... COMMIT` blocks strictly synchronous. The `250 ms` `statSync` coalescing window on `syncCatalogFromSeedIfChanged()` must live on `TenantDbContext` (`ctx.lastSeedStatCheckMs`) and reset immediately whenever `syncLookbooksToSeedCatalog`, `appendGarmentsToSeedCatalog`, `applyVlmPatchToSeedCatalog`, or `invalidateContextCaches` runs.
- **`tsconfig.test.json` & architecture boundary rules (`tests/invariants/architecture-boundaries.test.ts`):**
  - Keep `src/types → src/shared → src/lib` acyclic with relative imports inside `src/lib/**`, `src/shared/**`, and `src/types/**`. Put unit-testable client mutation-refresh planning and poll-digest helpers in `src/shared/*.ts` so `npm test` tests them directly without compiling `.tsx`.
- **Python `float32` vs `float64` swatch & seam tolerance:**
  - `worker/color.py` rounds exported OKLCH `L` and `C` to 3 decimals (`round(val, 3)`), `H` to 1 decimal, and hex to 8-bit sRGB. Switching `rgb_array_to_oklab` and NumPy K-Means++ (`default_rng(42)`) to `float32` (~7 significant decimal digits) preserves contract tolerances verified in `services/enrichment-worker/tests/test_worker.py` while halving memory bandwidth and dropping `~80 MB` of `scikit-learn` RSS. Verify with deterministic color-swatch & border-matte regression assertions in `test_worker.py`.

---

## 4. Target Design

### 4.1 Phase 1 — Zero-Diff Combinatorial Solver & Analytics Acceleration (`src/lib/styling/`)

**Files:** `src/lib/styling/engine.ts`, `src/lib/styling/taste-calibrator.ts`, `src/lib/styling/garment-rules.ts`, `src/lib/styling/style-packs.ts`, `src/lib/styling/planners.ts`, `src/lib/styling/analytics.ts`, `src/lib/actions/wardrobe.ts`, `tests/helpers/env.ts`.

1. **Per-Solve Precomputed Garment Table & Flat `Float32Array` Affinity Matrix (`engine.ts`):**
   - Build a `SolveContext` once at the top of `generateRankedOutfits()`:
     - Resolve `cfg`, `pack = getStylePackStrategy(cfg.userProfile?.stylePack)`, `lane = resolveStyleLane(mode)`, effective taste weights (`effectiveFormalityBias`, `effectiveCohesion`, `effectiveBoldness`, `effectiveContrast`, `effectivePattern`), `shortCity`, `targetTemp`, `idealWarmth`, `activeRainRisk`, `blockSuedeInRain`, and `nowMs = Date.now()` **once** instead of per candidate.
     - Cache `ArchiveTasteSignals` by `(tenantDataDir, getDbRevision())` on `globalThis.__heimdallArchiveSignalsCache` (max 16 entries, cleared in `clearHeimdallGlobals()`) so 5-day week, trip, triptych, and 20+ analytics sweeps compute archive priors **once** per DB revision instead of 20–50 times.
     - Assign every garment in `pool` a dense integer index `0..N-1` (ordered by `g.id` ascending so index order already matches `.sort()` order for `pairwise_affinity`!).
     - Precompute typed per-garment arrays / metadata (`GarmentSolveMeta`):
       - `isPat: Uint8Array` (`!["solid", "textured_weave"].includes(g.pattern)`),
       - `patScore: Float32Array` (`0 | 0.25 | 0.68 | 1.0`),
       - `isAccent: Uint8Array`, `hasRichTex: Uint8Array`,
       - `recentPenalty: Float32Array` (`lastWornAt` parsed **once** per garment instead of 450,000 `new Date()` calls),
       - `twinCanonIdx: Int32Array` and `inLookbookPieceSet: Uint8Array`.
     - Populate `affMatrix = new Float32Array(N * N)` from `affinityMap` (`70 KB` for `N = 133`, L1/L2 cache-resident): summing pairwise affinity for an outfit's 3–6 pieces becomes direct `affMatrix[idxA * N + idxB]` arithmetic with **zero** array allocations, `.sort()`, or `${a}::${b}` string concatenations.
2. **Up-Front `lockedIds` Domain Pruning & Outer-Loop Veto Hoisting (`engine.ts`):**
   - **Pin domain narrowing:** Partition `lockedSet` by slot capability before loop entry:
     - Required bottom (`trousers`/`skirt`) → filter `trCandidates` to that bottom and skip Step 3 (`dressesList`).
     - Required 1-piece (`dress_jumpsuit`) → skip Step 2 two-piece search and filter `dressCandidates`.
     - Required `footwear` → filter `shoeCandidates` to that shoe (`5 → 1`).
     - Required base-top-only (`shirt` non-`overshirt`, `polo_tee`) → filter `topCandidates` (`30 → 1`) and skip Step 3.
     - Required `blazer`, `outerwear`/`overshirt`, or `waistcoat` → filter `layerCombos` / `onePieceLayers` once before entering `top × tr`.
     - Required non-waistcoat `knitwear` → keep `(top, lc)` branches where `top.id === lid || lc.mid?.id === lid`.
   - **Outer-loop veto hoisting (strictly preserving `0-diff` semantics):**
     - Pre-filter `shoeCandidates` for `activeRainRisk && blockSuedeInRain && shoe.suede && !(allowPinFallback && lockedSet.has(shoe.id))`.
     - Pre-filter `trCandidates` for `mode !== "casual_weekend"` `officeFriendly` / `isEveningSmartDenim` / `joggers_shorts` `< 17°C` gates.
     - Pre-build valid `(top, lc)` pairs before iterating `trCandidates` (checking `midLayer` compatibility, `passesSleeveLayeringGate`, `topPat/midPat/blzPat/outPat` clashes, sporty outer over dress shirt, plum/green/vivid-pink blazer clashes, `evening_drinks` top/mid/outer blocks, non-weekend `!top.officeFriendly && !mid && !out`, and `joggers_shorts` `blazer || outerwear` guard).
     - At `(top, tr, lc)` level (before `shoeCandidates`), check `(topPat || midPat || blzPat) && trPat`, plum+green across upper+trouser, `evaluateTonalColumnRule`, `isMismatchedSuitTrousersVeto`, and `passesDelicateHemRainGate`.
3. **Inline Post-Veto Feature Math, 400-Bucket Priority Radix & Lazy Materialization (`engine.ts`):**
   - Compute `avgFormality`, `minF`, `maxF`, `colorBoldness`, `patternIntensity`, and `rolePairPenalties` inline using scalar locals **after** all hard vetoes pass (zero intermediate `allPieces` or `rolePairKeys` heap arrays).
   - Compute numeric `colorScore`, `patternScore`, `weatherScore`, `peelScore`, `mechScore`, `tasteScore`, and `totalScore` without allocating `whyItWorks` / `cautions` string arrays during candidate scanning.
   - Push surviving compact records into `buckets[bucketIdx]` (`bucketIdx ∈ [0..399]`).
   - Walk `bucketIdx` from `399` down to `0` until `diverse.length >= limit`: for each visited non-empty bucket, compute `signatureHash` (filtering `excludeHashes` and `archivedFilter`), tie-break sort **only that bucket** by `compareSignatureHashAsc`, apply the exact `usedLookbooks` + `topTrKey` diversity filter, and materialize `whyItWorks`, `cautions`, and `semanticKey` **only** for the `<= limit` selected `ScoredOutfit` winners!
4. **`analyticsCache` Hardening (`src/lib/actions/wardrobe.ts`, `tests/helpers/env.ts` — closes `[M-11]`):**
   - Move `analyticsCache` (and an in-flight coalescing map) to `globalThis.__heimdallAnalyticsCache` / `__heimdallAnalyticsInflight`, clear both in `clearHeimdallGlobals()`, and key by `${auth.user.id}|${rev}|${buildTasteKey(cfg)}|${archivedFilter.hashes.size}`.

---

### 4.2 Phase 2 — View-Scoped Mutation Refreshes, Cached Audits & Sync FS Syscall Elimination

**Files:** `src/shared/workspace-read-model.ts`, `src/hooks/useWorkspaceData.ts`, `src/app/page.tsx`, `src/hooks/useTodayActions.ts`, `src/components/closet/ClosetAndSimulator.tsx`, `src/lib/core/config.ts`, `src/lib/db/{context,seed,repositories}.ts`, `src/lib/styling/taste-calibrator.ts`, `src/app/api/state/route.ts`, `src/app/api/admin/route.ts`, `tests/helpers/env.ts`.

1. **Mutation-Scoped Refresh Policy (`workspace-read-model.ts`, `useWorkspaceData.ts`, `page.tsx`):**
   - Introduce a pure `planPostMutationRefresh(action, activeTab, todayView, loadedSlices)` helper in `src/shared/workspace-read-model.ts`:
     - **Response-patched non-scoring mutations** (`queue_bake_lookbook`, `remove_bake_queue_item`, `clear_bake_queue`, `update_archived_reason`, `dismiss_taste_calibrator_prompt`): patch `bakeQueue` / `archivedCombinations` / `config.tasteProfile.dismissedPrompt` directly in `useWorkspaceData` — **`0` `/api/state` requests**.
     - **Score-affecting mutations** (`wear_outfit`, `boost_outfit`, `skip_outfit`, `archive_combination`, `restore_archived_combination`, `thermal_feedback`, `reset_taste_calibration`, `submit_taste_calibration`, `update_config` affecting `buildTasteKey`):
       - Patch returned `archivedCombinations` / `bakeQueue` / `config` immediately.
       - Mark non-active loaded slices (`week`, `full`, `board`) stale (`staleSlices` bitmask/flags) without fetching them now.
       - Fetch **only** what the active surface renders: `view=today` on Today `top5` (`~24 KB`), `view=board` on Today `deck`, `view=week` on Week, or `view=full&includeWeek=0` on Closet/Queues/Laundry/Settings! When the user later switches to a tab whose slice is marked stale, `planWorkspaceRequests` reloads that slice lazily.
     - **Active-job progress ticks (`page.tsx:767-782`):** When a background `bake_queue.flush` or `antigravity.bake` job increments `renderedCount`, refresh only the active view (`today`/`board` on Today; `full&includeWeek=0` on Queues) instead of `refreshFull()` (`includeWeek=1`).
2. **Lazy & Single-Flight `closet_analytics` (`ClosetAndSimulator.tsx:178-197` — closes `[M-24]` analytics slice):**
   - Fetch `closet_analytics` **only** when `closetSection === "analytics"` and the last fetched `(snapshotKey / garmentsRef)` is stale; suppress duplicate fetches during optimistic garment mutations until the authoritative mutation settles.
3. **Mtime-Cached `secrets.local.json` & `250 ms` Monotonic Stat Coalescing (`src/lib/core/config.ts`, `src/lib/db/seed.ts`):**
   - Add `globalThis.__heimdallSecretsCache` (`Map<string, { data: Record<string, string>; mtimeMs: number; checkedAtMs: number }>`) for `readJsonSecretsAt()`, invalidated immediately by `writeJsonSecretsAt()` and cleared in `clearHeimdallGlobals()`.
   - Add `checkedAtMs` (`performance.now()`) with `STAT_COALESCE_TTL_MS = 250` to `loadGlobalConfig()`, `loadConfig()`, `readJsonSecretsAt()`, `ctx.lastSeedStatCheckMs` in `syncCatalogFromSeedIfChanged()`, and `isMultiUserInitialized()` (`globalThis.__heimdallMultiUserInitCache`). In-process writes update/clear their entry synchronously.
   - Cache `secretSig` on the cached system secrets entry so `getMediaStore()` in R2 mode performs **0 filesystem syscalls and 0 SHA-256 hashes** on hot media requests.
4. **Cached `formalityAudit` / `calibrationOverview` & Fast `/api/state` Cache-Hit Path (`taste-calibrator.ts`, `state/route.ts`, `admin/route.ts`):**
   - Cache `formalityAudit` and `calibrationOverview` on `globalThis.__heimdallCalibrationViewCache` keyed by `${tenantId}|${rev}|${calibrationStatsRev}` (where `taste_calibrations` writes also bump a lightweight calibration counter or `rev`), and share a single `buildLookbookStyleCandidates(garments, lookbooks, [])` pass between both builders (**eliminating `1,670+` sync FS syscalls per `view=full` read**).
   - Cache `ArchivedFilter` on `TenantDbContext` (`ctx.archivedFilterCache`, invalidated in `invalidateContextCaches`).
   - On `/api/state` `view=today` / `view=board` / `view=week`, probe `TODAY_SOLVE_CACHE` / `WEEK_PLAN_CACHE` using `(rev, cfgKey)` **before** loading `affinityMap` (and store `lookbooksCount` + `closetSummary` on `TodaySolve`), avoiding unnecessary table scans on warm hits.
   - In `GET /api/admin` (`src/app/api/admin/route.ts:40-67`, `[M-03]`), replace `getAllGarments().length` / `getAllLookbooks().length` with lightweight `SELECT COUNT(*) FROM garments` / `SELECT COUNT(*) FROM lookbooks` helpers that do not deserialize JSON columns or evict active `TenantDbPool` caches, and cache `getTenantStorageStats(slug)` for `60 s` per tenant.

---

### 4.3 Phase 3 — Media Delivery (`304` / Zero-Copy) & Image Decoding Waterfall

**Files:** `src/app/api/media/[...slug]/route.ts`, `src/lib/core/media-store.ts`, `src/components/today/{OutfitCard,LookDeckCycler}.tsx`, `src/components/closet/{ClosetCatalogTab,ClosetAnalyticsTab,ClosetSimulatorTab,OnboardingEnrichmentView}.tsx`, `src/components/queues/{QueuesHubView,ArchivedQueuePanel,CalibrationQueuePanel,StarterTriptychPanel}.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/components/ui/{ImageLightbox,JustRenderedView}.tsx`, `src/app/page.tsx`.

1. **Stat-First `304` & Zero-Copy `200` in `/api/media/[...slug]/route.ts` + `media-store.ts`:**
   - When `req.headers.get("if-none-match")` is present, call `await store.statObject(auth.user.slug, relPath)` **before** `store.getObject(...)`: on ETag match, return `304 Not Modified` immediately with **zero** disk/R2 payload read!
   - On `200 OK`, pass a zero-copy typed-array view `new Uint8Array(obj.buffer.buffer, obj.buffer.byteOffset, obj.buffer.byteLength)` instead of `new Uint8Array(obj.buffer)` (eliminating a full `memcpy` of every 90–800 KB image buffer per request).
   - When `?v=` query version is present on non-`reference/` assets, emit `Cache-Control: private, max-age=31536000, immutable` (keeping `private, max-age=604800, stale-while-revalidate=2592000` when unversioned and `private, no-cache` on `reference/`, while preserving `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`).
   - In `LocalDiskMediaStore.putObject` and `R2MediaStore.putObject`, compute the weak ETag from `body.byteLength` and `Date.now()` / single write timestamp rather than running a redundant post-write `fsp.stat`.
2. **Single-Mounted Top-5 List & Strict LCP Hero Priority (`page.tsx`, `OutfitCard.tsx`):**
   - Eliminate dual-mounting 10 `OutfitCard` trees (`md:hidden` × 5 + `hidden md:block` × 5) on Today `top5`: use a single responsive container (or viewport media hook after hydration with SSR-compatible layout classes) mounting **5** `OutfitCard`s instead of **10** (−50% Today DOM nodes & `<img>` elements).
   - Change `OutfitCard.tsx:134` from `eagerHero = rank <= 2` to **`eagerHero = rank === 1`**: set `loading="eager" fetchPriority="high" decoding="async"` strictly on `#1` and `loading="lazy" decoding="async"` on `#2..#5` so offscreen mobile slide `#2` (~665 KB) never competes with LCP `#1`.
3. **Complete 35-Site `<img>` Hygiene, Folded-Panel Deferral & Grid Pagination:**
   - Add intrinsic `width`/`height` hints (e.g. `800×960` cutouts, `720×1280` lookbooks) and `loading="lazy" decoding="async"` across all remaining non-LCP `<img>` sites (`OnboardingEnrichmentView`, `ArchivedQueuePanel`, `QueuesHubView`, `WeekAndTripView`, `StarterTriptychPanel`, `ClosetAnalyticsTab`, `ClosetSimulatorTab`, `LookDeckCycler`, `JustRenderedView`, `ControlPlaneView`, `TasteCalibratorModal`).
   - In `StarterTriptychPanel.tsx`, pass `isOpen` from its `FoldRegion` placement: while folded (`!isOpen`), fetch only lightweight status (`includePreview: false`) and rely on `loading="lazy"` so `[hidden]` DOM triggers **`0` media requests and `0` 7-sweep preview solves** until the user clicks `OPEN [+]`, 100% preserving `HD-042` mounted-DOM rules.
   - Add `IntersectionObserver` pagination (`INITIAL_BATCH = 24`, `+24` step) + `.closet-card-cv` (`content-visibility: auto`) to `OnboardingEnrichmentView` (`120` simultaneous images → `48` lazy-decoded) and `ArchivedQueuePanel` / `QueuesHubView` Bake Queue.
   - In `LookDeckCycler.tsx:669-717` (75-pill horizontal filmstrip), replace the `20×24 px` full-lookbook `<img>` stamp (`~2,100×` pixel over-fetch across 35–75 lookbooks) with a zero-network stacked 3-band deterministic garment `dominantHex` / OKLCH color bar + `[IMG]` dot indicator (instant 0-byte paint, zero 10–25 MB burst on Deck open).

---

### 4.4 Phase 4 — React Re-Render Isolation, Input Debouncing, Compositor CSS & Chunk Deduplication

**Files:** `src/hooks/{useJobsPoller,useTodayActions,useWorkspaceData,useAtelierRouter}.ts`, `src/components/ui/{ImageLightbox,image-lightbox-context}.tsx`, `src/components/today/{OutfitCard,LookDeckCycler}.tsx`, `src/components/closet/{ClosetAndSimulator,ClosetCatalogTab,extract-garment-profile}.tsx`, `src/components/settings/ControlPlaneView.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/app/{page,layout}.tsx`, `src/styles/tokens.css`, `next.config.mjs`, `package.json`.

1. **Context Stability & `React.memo` Boundaries:**
   - **`useJobsPoller` (`src/hooks/useJobsPoller.ts`):** Memoize the returned provider object with `useMemo`; compute a lightweight poll fingerprint (`id:status:refundState:progressDone:progressTotal:updatedAtMs`) in a pure `src/shared/job-status.ts` helper and skip `setJobs` / `setPools` when unchanged across 2 s polls.
   - **`ImageLightboxProvider` (`src/components/ui/ImageLightbox.tsx`):** Remove unused `isOpen` from `ImageLightboxContextValue` (or memoize `{ openLightbox, closeLightbox }` permanently since both callbacks have `[]` deps!), and hoist `useImageLightbox()` out of per-row `GarmentCareRow` (`LaundryHub.tsx:606`).
   - **Action & panel memoization:** Move `useTodayActions` above early returns in `HomePage`, stabilize handlers via a latest-props ref + `useCallback`, memoize `bakeQueueHashSet` (`Set<string>`), `byId`, and `panelContext`, and wrap `OutfitCard`, `ClosetCatalogCard`, `GarmentCareRow`, and workspace tab panels in `React.memo`.
   - **`LookDeckCycler` (`src/components/today/LookDeckCycler.tsx:255-286,501-526`):** Remove `lookIndex` and `outfitHash` from `scopeKey` (which only tracks filter-scope changes when `outfitHash === null`) to eliminate the synchronous render-phase `setDeckAnchor` double-render on every card advance, memoize `shortlistHashSet`, and pass a stable `onDeckRouteChange` callback so `window` `keydown` listeners do not re-bind every render.
2. **Input, Search & Range-Slider Debouncing (closes `[H-26]`):**
   - **Closet search (`ClosetAndSimulator.tsx` / `ClosetCatalogTab.tsx`):** Keep controlled input text in local component state, filter `garments` via `useDeferredValue(localQuery)`, and debounce URL `navigate({ closetQuery }, { replace: true })` by `250 ms` (preventing 2,208-LOC `HomePage` re-renders and Safari `history.replaceState` rate-limit hits on every keystroke).
   - **Today temp slider (`page.tsx:1558-1569`) & Settings taste/numeric controls (`ControlPlaneView.tsx` — `[H-26]`):** Separate instant local draft state (`draftTempOverride`, `draftTasteWeights`, raw numeric input strings allowing `""`/`"-"`) from committed state; commit range drags on `onPointerUp`/`onKeyUp` (with `300 ms` fallback debounce) so dragging a slider updates the `0ms` numeric readout smoothly without firing 20–40 `POST /api/actions` + `/api/state` requests.
   - **Mobile carousel swipe (`page.tsx:1939-1953`):** Update active slide index only when the snapped index integer changes (guarded in a ref before `setState`), preventing redundant `OutfitCard` re-renders via `React.memo(OutfitCard)`.
3. **Client Image CPU, Compositor Keyframes & Bundle Deduplication:**
   - **`extract-garment-profile.ts`:** Add `{ includePreviewDataUrl?: boolean }` option (default `false` for single-garment upload, skipping synchronous `toDataURL("image/webp")`), decode/downscale off-main-thread via `createImageBitmap(file, { resizeWidth, resizeHeight, resizeQuality: "medium" })` where supported (with `Image` fallback), and use `URL.createObjectURL(file)` client-side in Purchase Simulator instead of round-tripping duplicated base64 strings through `simulate_purchase`.
   - **Chunk deduplication & Closet code-splitting:** Switch all 14 `useImageLightbox` imports from `@/components/ui/ImageLightbox` to `@/components/ui/image-lightbox-context` (eliminating ~105 KB raw `ImageLightbox` + `DialogSurface` duplication across 7 dynamic chunks), remove dead top-level imports in `Closet*Tab.tsx`, and `next/dynamic`-import `ClosetAnalyticsTab`, `ClosetSimulatorTab`, and `ClosetUploaderTab` inside `ClosetAndSimulator.tsx` (−65% initial Closet chunk JS).
   - **CSS compositor-only loader animations (`src/styles/tokens.css:707-760,825-841`):** Convert `heimdall-scan-step` from `top: 6% → 94%` (Layout+Paint) to `transform: translateY(...)` inside the fixed-aspect container, and `heimdall-sprocket-step` from `background-position` (Paint) to `transform: translateX(...)` on an `inset: 0; left: -16px` pseudo-element, keeping `steps(8, end)` identical; add `isolation: isolate` on `.specimen-well` and `.closet-card-cv`.
   - **Build & font critical path (`next.config.mjs`, `package.json`, `src/app/layout.tsx`):** Change `productionBrowserSourceMaps` to `process.env.HEIMDALL_SOURCE_MAPS === "1"`, remove unused `"lucide-react"` from `package.json`, and drop unused `Space+Grotesk:wght@600;700` from the `layout.tsx` Google Fonts `<link>` URL (keeping `Barlow Condensed`, `IBM Plex Sans`, and `JetBrains Mono` via `<link>` per `AGENTS.md`).

---

### 4.5 Phase 5 — Event-Driven `jobs.db` Dormancy & Non-Blocking Observability Pipeline

**Files:** `src/lib/jobs/{queue,spool}.ts`, `src/app/api/jobs/route.ts`, `src/lib/observability/{logger,opensearch-sink}.ts`, `src/app/api/logs/route.ts`, `tests/helpers/env.ts`.

1. **Event-Driven Job Scheduler Dormancy & Slim Poll Projection (`src/lib/jobs/queue.ts`, `spool.ts`):**
   - Cache prepared `StatementSync` handles on `JobQueueSingletonState` instead of recompiling SQL every tick.
   - Add a single read-only probe statement (no `BEGIN IMMEDIATE` write lock!) inspecting `due_queued`, `next_run_ms`, `running_cnt`, `next_poll_ms`, and `pending_refunds`:
     - Only call `claimNextJobForPool(pool)` (`BEGIN IMMEDIATE`) when `due_queued > 0` and `inFlightCount(pool) < maxGlobal`.
     - Only run `recoverStaleRunningJobs` when `running_cnt > 0`, `reconcileDueExternalJobsOnce` when `next_poll_ms <= now`, and `settlePendingRefundsOnce` when `pending_refunds > 0`.
     - When `due_queued === 0 && running_cnt === 0 && pending_refunds === 0 && state.inFlight.size === 0`: clear the 1,000 ms `setInterval` completely (**`0` SQLite queries/sec and `0` FS syscalls/sec at idle**) and arm at most one exact `setTimeout` for `min(next_run_ms, next_poll_ms) - now` (woken immediately on any `enqueueJob` / `resumeJob` / `wakeScheduler()`).
   - Add `listPublicJobSummaries()` omitting `payload_json` and `checkpoint_json` from `SELECT` for `GET /api/jobs` (−85% JSON parse churn per 2 s poll).
   - Cache active spool byte count in memory on `globalThis.__heimdallSpoolBytesState` (updated on spool write/cleanup and reconciled lazily every 60 s) instead of walking `data/cache/{jobs,uploads}` synchronously via `fs.readdirSync`/`statSync` on every `assertSpoolBudget()`.
2. **Zero-Syscall Buffered JSONL Logger, Keep-Alive OpenSearch Agents & Async Reverse Log Reader (`logger.ts`, `opensearch-sink.ts`, `api/logs/route.ts` — closes `[H-13]`):**
   - Replace per-event `mkdirSync` + `existsSync` + `statSync` + `appendFileSync` + `randomBytes` + `sha1` in `logEvent()` with:
     - A `globalThis.__heimdallLogWriter` singleton holding an open `fs.WriteStream` (flags `"a"`), `dateStr`, and in-memory `bytesWritten` counter (rotated automatically on UTC date rollover and closed/cleared in `clearHeimdallGlobals()`, with sync fallback only during `process.on("exit")` or tests that read immediately after flushing via an exported `flushLocalLogger()` helper).
     - Fast monotonic IDs (`evt_<bootHex>_<seq36>`), fast-path `sanitizeForLog` (`value.startsWith("data:image/")` arithmetic byte length instead of multi-MB regex capture group; skip secret regex when `value.length < 15`), and passing pre-resolved `opensearch` config + serialized JSON line straight to `enqueueOpenSearchDoc`.
   - Reuse persistent `http.Agent` / `https.Agent` singletons (`keepAlive: true, maxSockets: 8`) in `opensearch-sink.ts` instead of creating `new https.Agent` per request, and replace `buffer.shift()` with bulk `splice` / ring index.
   - Rewrite `readLocalLogs` (`[H-13]`) as async reverse-64 KB-chunk scanning:
     - Compute 24h KPI stats (`errors24h`, `rendersToday`, `bridgeJobs24h`, `p95RenderMs`) exclusively from today's and yesterday's files using direct ISO-8601 string comparison (`ts >= cutoff24hIso`, zero `Date.parse` or `localeCompare` sort!).
     - Pre-filter raw JSONL lines by `userId` / `traceId` / `q` substring before `JSON.parse`, and stop retaining parsed entry objects once `limit` newest matches are collected.
     - Stream `/api/logs?download=1` via `Readable.toWeb(fs.createReadStream(filePath))` instead of `fs.readFileSync`.

---

### 4.6 Phase 6 — Python CV Worker Vectorization, ONNX Arena/RSS Trim & Zero-Copy Node↔Worker Streaming

**Files:** `services/enrichment-worker/{app.py,requirements.txt}`, `services/enrichment-worker/worker/{color,segment,imaging,triptych,onnx_manager}.py`, `services/enrichment-worker/tests/test_worker.py`, `src/lib/enrichment/{client,jobs,retag-queue}.ts`, `src/lib/lookbook/{triptych-baker,generator,bake-queue}.ts`, `src/lib/core/media-store.ts`, `src/app/api/enrichment/route.ts`.

1. **ONNX Session Tuning, `malloc_trim(0)` & Streaming Upload Gate (`onnx_manager.py`, `app.py` — closes `[H-34]`):**
   - Pass explicit `ort.SessionOptions` to `rembg.new_session`: `intra_op_num_threads = 2`, `inter_op_num_threads = 1`, `execution_mode = ORT_SEQUENTIAL`, `session.intra_op.allow_spinning = "0"`, and `CPUExecutionProvider` `arena_extend_strategy = "kSameAsRequested"` (**saves ~200–300 MB** of BFC power-of-two arena slack and stops idle thread spin).
   - Call `ctypes.CDLL("libc.so.6").malloc_trim(0)` (guarded `try/except` for macOS dev) immediately after `gc.collect()` in `unload()` and `reap_if_idle()` so Linux glibc returns **300–700 MB** of freed ORT pages to the OS instead of retaining dirty heap.
   - Add ASGI `Content-Length` / streaming body-size cap middleware in `app.py`, acquire `_get_compute_semaphore()` **before** reading spooled `UploadFile`s into memory in `/normalize-batch` (streaming and releasing one upload at a time so `300 MB` raw uploads never coexist with `1.3 GB` active ONNX inference), `del body, b64` before `await` on JSON endpoints, and downscale oversized panels before padding in `_frame_portrait_panel` (preventing `[H-34]` tall-aspect pad-before-resize OOM).
2. **Vectorized `float32` Color, Matte, Contact-Sheet & Triptych Math (`worker/{color,segment,imaging,triptych}.py`):**
   - **`color.py`:** Replace `float64` eager `np.power(..., 2.4)` with a 1 KB 256-entry `float32` `_SRGB_TO_LIN_LUT` + two `float32` `@` matrix multiplies (**15–25× faster** OKLab conversion); replace `(H*W, n_bg, 3)` `float64` broadcast (`56–201 MB`) with iterative 2D `float32` squared-distance `np.minimum` (`4.6 MB`, threshold on `thresh * thresh` with zero full-frame `sqrt`); replace `sklearn.cluster.KMeans` with a ~35-line deterministic pure-NumPy `float32` K-Means++ (`k <= 3`, `n_init=5`, `default_rng(42)`) and remove `scikit-learn` from `requirements.txt` (**−80 MB permanent worker RSS**); replace `np.isin` connected-component loops with a boolean label LUT (`keep_lut[labeled]`).
   - **`segment.py` & `imaging.py`:** Use `rembg.remove(rgb, session=session, only_mask=True)` + zero-copy `np.asarray(rgba)[..., 3]` instead of `rgba.split()[3]` 4-channel copies; generate contact-sheet cell thumbnails directly from the already-decoded `rgb` image during `normalize_image_bytes` (eliminating 60× redundant WebP re-decodes in `build_contact_sheets`); add `include_card: bool = True` to `segment_and_extract_oklch` so `rotation_cw == 0` items skip redundant lossy WebP card re-encoding.
   - **`triptych.py`:** Resize each recipe tile with `LANCZOS` **once** directly to `(cell_w, img_box_h)` instead of twice; share one `(H, W, 3)` `uint8` array view across `slice_triptych_bytes` and one `uint8` `np.bincount` pass across `_compute_panel_qa` + `_frame_portrait_panel` (**8–12× faster** panel QA/framing, −20 MB/panel).
3. **Zero-Copy Node↔Worker Multipart Streaming & Bounded-Concurrent MediaStore/SQL (`src/lib/`):**
   - Stream spooled batch files in `normalizeBatchWithWorker` via Node 22 `await fs.openAsBlob(absPath, { type })` (**600 MB → `< 4 MB`** Node heap!) and switch `route.ts` upload spool writes to `fsp.writeFile`.
   - Switch `segmentAndOklchWithWorker` and `sliceTriptychWithWorker` (`client.ts`) from Base64 JSON to `multipart/form-data` binary `Blob`s (already supported by `app.py`!).
   - In `handleTriptychJob` (`triptych-baker.ts`), determine `direct_cards` eligibility from garment ID counts **before** fetching images in `stage === "compose"` (eliminating duplicate R2 reads of all 9–14 garments), and parallelize `generate` reference reads + `slice` 3-panel `putObject` writes with `Promise.all`.
   - In `generator.ts:1381-1403`, read references concurrently via `store.getObject()` (hitting the 128 MB RAM LRU directly instead of `resolveLocalCachePath` + `fs.readFileSync`).
   - In `enrichment/jobs.ts`: stop uploading duplicate `_cutout.webp` copies during `normalizeAndStageBatch` and unchanged `_card.webp` copies during `segmentBatchSlice` (**−120 R2 `PutObject`s** per 60-item batch); run MediaStore reads/writes through bounded concurrency (`concurrency = 6`) and batch staging cleanup via S3 `DeleteObjectsCommand` (`MediaStore.deleteObjectsBatch`); add single-row `updateSingleDraftItemAtomic(jobId, itemId, mutator)` so 60-item segmentation performs **60** SQLite row `UPDATE`s instead of **3,600** ($O(N^2) \to O(N)$).

---

## 5. Ordered Execution Steps

1. **Phase 1 — Benchmark Harness & `0-Diff` Solver / Analytics Acceleration**
   - Add an offline, non-mutating micro-benchmark script `scripts/verify/perf-benchmark.mjs` (isolated temp `HEIMDALL_DATA_DIR`, deterministic synthetic 133-garment / 167-lookbook fixture + optional `--compare-parity`) to lock baseline and post-change timings.
   - Implement `SolveContext`, dense integer garment indexing, `Float32Array` `affMatrix`, `(tenant, rev)`-cached `ArchiveTasteSignals`, `lockedIds` domain pruning, outer-loop veto hoisting, inline scalar style features, and 400-bucket lazy SHA-1/prose materialization in `src/lib/styling/engine.ts` (`+ taste-calibrator.ts`).
   - Harden `analyticsCache` on `globalThis` with full taste/archive cache key (`src/lib/actions/wardrobe.ts`, `tests/helpers/env.ts`).
   - Verify **exact `0-diff` parity** across all 5 `DayMode`s, 3 weather profiles, 3 style packs, `solveFiveDayWeek`, `packTripCapsule`, `simulatePurchaseUnlock`, `analyzeClosetUtilizationAndOrphans`, and `resolveFocusedOutfit`.
2. **Phase 2 — View-Scoped Mutation Refreshes, Cached Audits & Sync FS Syscall Elimination**
   - Implement `planPostMutationRefresh` + `staleSlices` tracking in `src/shared/workspace-read-model.ts` & `src/hooks/useWorkspaceData.ts`; wire `HomePage.postAction` and mid-job progress refreshes to active-slice-only updates and direct action-response patching.
   - Gate `ClosetAndSimulator` `fetchAnalytics()` strictly on `closetSection === "analytics"`.
   - Add `mtimeMs` caching + `250 ms` monotonic stat coalescing to `config.ts` (`readJsonSecretsAt`, `loadConfig`, `loadGlobalConfig`, `isMultiUserInitialized`) and `seed.ts` (`ctx.lastSeedStatCheckMs`) with immediate write-through invalidation.
   - Cache `formalityAudit`, `calibrationOverview`, and `ArchivedFilter`; short-circuit `/api/state` `today`/`board`/`week` cache hits before loading `affinityMap`; switch `/api/admin` tenant counts to `SELECT COUNT(*)` + 60 s storage-stat cache.
3. **Phase 3 — Media `304` / Zero-Copy & DOM Image Waterfall Optimization**
   - Refactor `/api/media/[...slug]/route.ts` to stat-first `304`, zero-copy `Uint8Array` views, and `?v=` `immutable` private caching; drop post-write `fsp.stat` in `media-store.ts`.
   - Collapse dual-mounted mobile/desktop Top-5 `OutfitCard` lists in `src/app/page.tsx` into a single 5-card mount and set `loading="eager" fetchPriority="high"` strictly on rank `#1`.
   - Sweep all 35 `<img>` sites for `width`/`height` + `loading="lazy"` + `decoding="async"`, defer folded `StarterTriptychPanel` preview/images until opened, paginate `OnboardingEnrichmentView` & `ArchivedQueuePanel` / `QueuesHubView`, and replace `LookDeckCycler`'s 75-pill `20×24 px` `<img>` stamps with deterministic swatch bars.
4. **Phase 4 — React Re-Render Isolation, Debounced Controls, Compositor CSS & Chunk Deduplication**
   - Stabilize `useJobsPoller` (poll digest + `useMemo`), `ImageLightboxProvider` (drop unused `isOpen`, memoize value, unify imports to `image-lightbox-context.ts`), `useTodayActions`, `panelContext`, and `LookDeckCycler` (`scopeKey` double-render fix); add `React.memo` boundaries.
   - Debounce Closet search URL sync (`useDeferredValue` + `250 ms` `replaceState`), commit Today temp & Settings taste sliders on release/debounce (`[H-26]`), and guard mobile carousel scroll state updates.
   - Optimize `extract-garment-profile.ts` (`createImageBitmap`, optional `previewDataUrl`, Simulator `blob:` URLs), dynamically split Closet sub-tabs, switch loader keyframes in `tokens.css` to compositor `transform`, gate `productionBrowserSourceMaps`, drop unused `lucide-react`, and trim `Space Grotesk` from `layout.tsx`.
5. **Phase 5 — Event-Driven `jobs.db` Dormancy & Non-Blocking Observability Pipeline**
   - Implement read-only wake probing, idle timer dormancy, cached `StatementSync` handles, `listPublicJobSummaries()` column projection, and cached spool byte accounting in `src/lib/jobs/{queue,spool}.ts`.
   - Implement persistent async `WriteStream` logging, monotonic event IDs, fast-path `sanitizeForLog`, reusable `keepAlive` OpenSearch HTTP(S) agents, streaming log downloads, and async reverse-chunk `readLocalLogs` (`[H-13]`) in `src/lib/observability/{logger,opensearch-sink}.ts` & `src/app/api/logs/route.ts`.
6. **Phase 6 — Python CV Worker Vectorization, ONNX Arena/RSS Trim & Node↔Worker Streaming**
   - Configure explicit ORT `SessionOptions` + `malloc_trim(0)`, ASGI body-size middleware, semaphore-gated streaming `/normalize-batch`, and safe `_frame_portrait_panel` downscale-before-pad (`[H-34]`) in `services/enrichment-worker/`.
   - Land `float32` `_SRGB_TO_LIN_LUT`, 2D squared-distance matting, boolean label LUTs, pure-NumPy `float32` K-Means++ (removing `scikit-learn`), `only_mask=True`, in-memory contact-sheet thumbnails, `include_card=False` fast path, and single-pass `triptych.py` resizing/bincount QA.
   - Switch Node `enrichment/client.ts` & `jobs.ts` to `fs.openAsBlob` + binary `multipart/form-data`, eliminate duplicate triptych `compose` reads, read `generator.ts` refs from `store.getObject()` RAM LRU, deduplicate/parallelize MediaStore R2 ops (`deleteObjectsBatch`, `concurrency = 6`), and reduce `updateDraftItemsAtomic` to single-row `UPDATE`s.

---

## 6. Verification & Test Plan

Every phase must ship with unit, API, invariant, and regression tests covering happy paths, edge cases, and auth/tenant-isolation boundaries (`AGENTS.md` §3):

- **Typecheck, Production Build & Full Automated Suite (every phase):**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```
- **Phase 1 (`0-Diff` Parity & Solver Benchmark Gates):**
  - Unit tests (`tests/lib/engine-perf-parity.test.ts`): assert bit-identical `ScoredOutfit[]` output (hashes, scores, breakdowns, `whyItWorks`, `cautions`) across all 5 `DayMode`s, 3 style packs (`menswear`, `womenswear`, `unisex`), rain/dry/warm weather, multi-category `lockedIds` pins, `allowPinFallback`, `archivedFilter` (`hashes` + `twinKeys`), `liveLookbookGeneration: true | false`, and `inspectHash` (`in_board`, `diversity_skipped`, `outside_top_limit`), plus `analyticsCache` invalidation on taste/archive changes (`[M-11]`).
  - Live-shaped parity gate (when `./data/` is present) & isolated benchmark:
    ```bash
    node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-parity-pre.json
    # after Phase 1:
    node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-pre.json
    node scripts/verify/perf-benchmark.mjs
    ```
    Expected: `0` diffs across all Top-75 boards and week plans; single-mode solve `< 45 ms`, `solveFiveDayWeek` `< 150 ms`, cold `closet_analytics` `< 450 ms`.
- **Phase 2 (Staged Mutation Refresh & Syscall Gate):**
  - Unit tests (`tests/shared/workspace-read-model.test.ts`): verify `planPostMutationRefresh` selects `today` vs `board` vs `week` vs `0` fetches per action/tab and marks inactive slices stale until visited.
  - API & cache tests (`tests/api/state-views.test.ts`, `tests/lib/config-stat-cache.test.ts`, `tests/api/admin.test.ts`): verify immediate write-through invalidation on `saveConfig` / `save*SecretField` / lookbook save (zero stale reads within the `250 ms` stat window), tenant isolation on cached `formalityAudit` / `calibrationOverview`, and `0` sync `readFileSync`/`statSync` calls on warm `view=today|full` inside TTL.
- **Phase 3 & Phase 4 (Media `304`/Zero-Copy, DOM/Mobile & First-Paint Gates):**
  - API tests (`tests/api/media.test.ts`): verify `If-None-Match` returns `304` via `statObject` without invoking `getObject` disk/R2 read, `401`/`403`/cross-tenant `?u=` isolation, preserved `CSP: sandbox` + `Vary: Cookie` + `nosniff`, and `?v=` `private, max-age=31536000, immutable` vs `reference/` `private, no-cache`.
  - Pure helper tests (`tests/shared/job-status.test.ts`): poll-digest equality detection.
  - Design-system & browser layout/paint gates:
    ```bash
    npm test -- tests/invariants/design-system.test.ts tests/invariants/architecture-boundaries.test.ts
    npm run test:mobile
    npm run test:first-paint
    ```
    Verify `.next` chunk manifests confirm `ImageLightbox` is absent from dynamic tab chunks and initial Closet chunk raw JS drops by `>= 55%`.
- **Phase 5 (Job Queue Dormancy & Async Log Reader Gates):**
  - Queue tests (`tests/lib/job-queue-dormancy.test.ts` + `scripts/verify/job-queue.mjs`): verify idle queue executes `0` SQLite statements over a 3 s window, wakes immediately on `enqueueJob`, wakes accurately on delayed `run_after_ms` / `waiting_external` `next_poll_at_ms` / `refund_state = 'pending'`, and `GET /api/jobs` omits `payload`/`checkpoint` without breaking `useJobsPoller` or `/admin`.
  - Logger tests (`tests/lib/logger-async.test.ts`, `tests/api/logs.test.ts`): verify multi-file reverse scan (`[H-13]`) returns identical 24h KPI stats and newest-first filtered entries across tenant boundaries (`401`/non-admin `userId` isolation) without reading older-than-24h files when `limit` is satisfied.
- **Phase 6 (Python Worker Offline & Enrichment Pipeline Gates):**
  - Python worker suite:
    ```bash
    npm run test:worker
    ```
    Add tests in `services/enrichment-worker/tests/test_worker.py` covering `_SRGB_TO_LIN_LUT` `float32` vs reference OKLab `ΔE < 1e-4`, pure-NumPy K-Means++ determinism, `include_card=False` skipping card WebP re-encode, tall narrow `_frame_portrait_panel` (`200×12000`) bounded memory (`[H-34]`), ASGI oversized-body `413` rejection, and `OnnxSessionManager` ORT `SessionOptions` + unload cleanup.
  - Node enrichment/triptych tests (`tests/lib/enrichment-jobs.test.ts`, `tests/lib/triptych-baker.test.ts`): verify `fs.openAsBlob` multipart requests, `direct_cards` `compose` zero-image-read skip, deduplicated R2 staging `putObject` counts, `deleteObjectsBatch`, and single-row `updateSingleDraftItemAtomic` SQL update count.

---

## 7. Required Doc Updates

Update alongside each shipping phase (labeling nothing as shipped while in `Draft`):

- **`docs/LOW_LEVEL_DESIGN.md`** — document the 400-bucket lazy solver & `Float32Array` affinity matrix (Phase 1), view-scoped post-mutation refresh & `250 ms` stat-coalescing contract (Phase 2), `/api/media` stat-first `304` & `?v=` `immutable` headers (Phase 3), event-driven `jobs.db` dormancy & async reverse JSONL reader (Phase 5), and `enrichment-worker` `include_card` / ORT arena / NumPy K-Means++ contracts (Phase 6).
- **`docs/HIGH_LEVEL_DESIGN.md`** — update request/mutation data-flow and Node↔Worker binary `multipart/form-data` streaming diagrams/notes (Phases 2 & 6).
- **`docs/DESIGN_SYSTEM.md`** — note compositor-only `transform` `steps(8, end)` implementation for `.scan-aperture-bar` and `.sync-rail` and removal of redundant `Space Grotesk` fallback from `layout.tsx` `<link>` (Phase 4).
- **`docs/VPS_DEPLOYMENT.md`** — note reduced worker idle/peak RSS behavior (`malloc_trim`, ORT `kSameAsRequested` arena, `scikit-learn` removal) under the `1792m` Compose limit (Phase 6).
- **`docs/ROADMAP_AND_BACKLOG.md` & `findings.md`** — transition `HD-046` and linked findings (`[H-13]`, `[H-16]`, `[H-26]`, `[H-34]`, `[M-03]`, `[M-11]`, `[M-24]`) from `Draft`/`Planned` to `Implemented` as phases land.

---

## 8. Open Questions

1. **Optional server-side thumbnail tier vs zero-storage swatch/lazy strategy (Phase 3):** Replacing `LookDeckCycler`'s 75-pill `20×24 px` `<img>` stamps with deterministic OKLCH swatch bars + adding `IntersectionObserver` pagination + `loading="lazy"` + `content-visibility: auto` eliminates the worst image bursts with **zero** new R2 objects or worker jobs. Should we stop there, or also add an optional `garments/thumbs/<id>_240.webp` (`~8–14 KB`) derivative generated by `enrichment-worker` for 133+ item Closet/Laundry grids?
2. **Normalized `garmentsById` wire dictionary on `view=board` (`341.6 KB` → `~55 KB`, Phase 2/3):** `view=board` currently embeds full `Garment` objects inside each of the 75 `ScoredOutfit.slots` (`341.6 KB` JSON for 75 outfits referencing ~45 distinct garments). Should `/api/state?view=board` add an optional `?compact=1` normalized `{ garmentsById, outfits }` wire format hydrated client-side in `useWorkspaceData` (keeping default `/api/state` backward-compatible for tests and scripts)?

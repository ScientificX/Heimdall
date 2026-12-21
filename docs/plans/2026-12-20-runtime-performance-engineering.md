# HD-046 — End-to-End Runtime Performance Engineering

- **Status:** Proposed *(spec & open questions locked `2026-12-21`; 12-phase runbook ready)*
- **Date:** `2026-12-20` *(reworked `2026-12-21` for solver math refinements, locked wire/media decisions, and `HD-047`/`HD-048`/`HD-049` decomposed module baseline)*
- **Repo Baseline:** `f7ec279` (`main`, post-`HD-040`/`HD-041`/`HD-042`/`HD-045`/`HD-047`) plus `HD-048` Stage B2 decomposition and `HD-049` domain subfolder grouping in the working tree
- **Backlog IDs:** `HD-046`; addresses `findings.md` `[H-13]`, `[H-16]`, `[H-26]`, `[H-34]`, `[M-03]`, `[M-11]`, and the eager-analytics / post-mutation refresh slices of `[M-24]` and `[H-24]`
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [2026-12-18-scheduler-nightly-pre-render.md](2026-12-18-scheduler-nightly-pre-render.md), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (`HD-041` staged boot baseline), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (`HD-042` `FoldRegion` contract), [2026-12-19-wardrobe-driven-purchase-intelligence.md](2026-12-19-wardrobe-driven-purchase-intelligence.md) & [2026-12-21-hd043-implementation-milestones.md](2026-12-21-hd043-implementation-milestones.md) (`HD-043` `M01`–`M14` solver & OKLab worker consumers), [2026-12-20-rendered-first-top-75.md](2026-12-20-rendered-first-top-75.md) (`HD-045` Today board partition), [2026-12-20-mobile-field-edition-ux.md](2026-12-20-mobile-field-edition-ux.md) (`HD-047`), [2026-12-21-stage-b2-and-mobile-structuring.md](2026-12-21-stage-b2-and-mobile-structuring.md) (`HD-048`), [2026-12-21-domain-subfolder-grouping.md](2026-12-21-domain-subfolder-grouping.md) (`HD-049`), and **12-phase agent execution runbook [2026-12-21-hd046-implementation-milestones.md](2026-12-21-hd046-implementation-milestones.md)** (`P01`–`P12`)
- **Execution Order:** 12 bounded single-PR phases (`P01`–`P12`) across 6 subsystems:
  - **Domain 1 (Solver & Analytics):** `P01` (`SolveContext`, `Float64Array`/sparse affinity, `lockedIds` & outer-loop veto pruning, `globalThis` `analyticsCache`) → `P02` (base-256/`BigInt` `slotKey` $O(1)$ lookbook index & 400-bucket mixed-radix lazy SHA-1/prose drain)
  - **Domain 2 (Server Syscalls & Client Staged Mutations):** `P03` (`mtimeMs` secrets cache, `250 ms` stat coalescing, cached calibration/formality audits, `SELECT COUNT(*)` `/api/admin`) → `P04` (`planPostMutationRefresh`, `staleSlices`, lazy desktop `closet_analytics`, opt-in `?compact=1` `view=board`)
  - **Domain 3 (Media Delivery & DOM Waterfalls):** `P05` (`/api/media` stat-first `304`, 3-arg zero-copy `200`, `?v=` `private, immutable`) + `P06` (rank-1 `fetchPriority="high"` on desktop & mobile, 47-site `<img>` hygiene, folded `StarterTriptychPanel` deferral, paginated grids, scrollport-windowed Deck filmstrip `<img>` pills)
  - **Domain 4 (React Isolation, Controls & Bundles):** `P07` (`computeJobsPollDigest`, stable `ImageLightboxProvider`, `LookDeckCycler` single-render fix, `React.memo`, debounced search & release-committed sliders) → `P08` (`createImageBitmap`, unified `image-lightbox-context` imports + boundary ratchet, `next/dynamic` Closet sub-tabs, compositor `transform` CSS, build/font trim)
  - **Domain 5 (Job Queue Dormancy & Async Observability):** `P09` (read-only wake probe, `0`-query idle `jobs.db` dormancy, slim `/api/jobs` projection, in-memory spool counter) + `P10` (async `fs.WriteStream` logger, `flushLocalLogger()`, `keepAlive` OpenSearch agents, reverse-`64 KB`-chunk `readLocalLogs`)
  - **Domain 6 (Python CV Sidecar & Node↔Worker Streaming):** `P11` (explicit ORT `SessionOptions` + `kSameAsRequested` arena, `malloc_trim(0)`, semaphore-first uploads & safe framing, `float32` LUT OKLab + pure-NumPy K-Means++ dropping `scikit-learn`) → `P12` (`fs.openAsBlob` multipart streaming, `direct_cards` `compose` skip, RAM-LRU `getObject`, bounded-concurrent MediaStore + `DeleteObjectsCommand`, $O(1)$ single-row draft SQL, final docs sync)

---

## 1. Context & Product-Direction Rationale

`HD-001` hoisted per-candidate `loadConfig()` out of `scoreOutfitCandidate()`, `HD-041` made initial Today boot paint-first (`boot`, `today`, `board`, `week`, `full`), `HD-047` split `<768px` mobile (`MobileWorkspace` with virtualized `MobileStagePlate`) from `>=768px` desktop (`DesktopWorkspace`), and `HD-048`/`HD-049` decomposed monoliths into clean domain subfolders with strict per-zone LOC ceilings.

Even with those structural wins in place, empirical benchmarks against an isolated Magio-scale tenant (`133` garments, `167` lookbooks, `24` archived combos, `104` pairwise affinities) expose seven major runtime bottlenecks across the Node server, React client, SQLite job queue, and Python CV sidecar:

| Runtime Path / Subsystem | Measured Baseline (isolated `133`g / `167`lb benchmark) | Root Cause | Target After `HD-046` |
| :--- | :--- | :--- | :--- |
| **Single-mode solve (`generateRankedOutfits`)** | **`206.8 ms`** (`sharp_tailoring`) to **`1,470.5 ms`** (`casual_weekend`); **`968.3 ms`** (`office_smart`, dry) | Evaluates **421,964** candidates/call; runs `extractOutfitStyleFeatures` before cheap vetoes; constructs **165k–230k** full `ScoredOutfit` objects with OpenSSL SHA-1 (`170 ms`), ISO `new Date(lastWornAt)` parses, double `.sort().join("+")` lookbook/twin keys, prose allocations, and a `4.1M`-comparison full sort when `totalScore` is an integer `0..99`. | **`< 45 ms`** p50 across all modes (**25–35× faster**, synchronous event-loop block eliminated) with **100% `0-diff` parity**. |
| **Multi-solve planners & Closet Analytics** | `solveFiveDayWeek`: **`3,368.5 ms`**<br>`buildStarterTriptychPreview`: **`2,910.7 ms`**<br>`analyzeClosetUtilizationAndOrphans`: **`11,905.7 ms`** | 5 to 40+ sequential `generateRankedOutfits` calls; `lockedIds` pins do not prune outer category loops (`30×` top / `24×` trouser / `5×` shoe wasted iterations); `ArchiveTasteSignals` recomputed every call. | `solveFiveDayWeek` **`< 150 ms`**;<br>`triptychPreview` **`< 180 ms`**;<br>`closet_analytics` **`< 450 ms`**. |
| **First user mutation & `view=board` wire size** | **`~3.5–4.6 s`** button busy spinner + **`509.3 KB`** JSON (`view=full`); **`341.6 KB`** duplicated garments on `view=board` | `useWorkspaceOrchestrator.postAction` (`src/hooks/useWorkspaceOrchestrator.ts:183`) unconditionally calls `fetchFullState()` → `GET /api/state?view=full&includeWeek=1`, undoing `HD-041` on the first click; `view=board` repeats ~45 distinct `Garment` JSON objects across 75 `slots`. | **`< 60 ms`** on Today (`view=today` `~24 KB` or 0-fetch response patch); **`~55 KB`** on `view=board?compact=1`. |
| **Warm `/api/state` & `/api/media` sync FS syscalls** | `view=full` (warm solve): **`11.3 ms`**, **`1,748` sync FS syscalls** (`exists=1056, stat=683, read=9`); `view=boot`: **`54` sync FS syscalls** (`read=7`) | `buildFormalityCombinationAudit` & `buildCalibrationOverview` are uncached and stat all 167 lookbooks twice; `readJsonSecretsAt` (`secrets.local.json`) has **zero** cache (re-reading/parsing/SHA-256-hashing on every R2 `getMediaStore()` call). | **`0` sync FS syscalls** inside `250 ms` stat-coalescing TTL on warm `boot`/`today`/`board`/`week`/`full`/`media` hits. |
| **Media & DOM image waterfall** | `/api/media` copies full buffers on `200` and reads disk/R2 before checking `304`; `120` eager staging images (`~368 MB` RGBA) in Enrichment Review; `75` full-res `756×1344` (`~665 KB`) WebPs fetched for `20×24 px` Deck filmstrip stamps; rank `#2` eagerly competes with `#1` on both desktop & mobile | `new Uint8Array(obj.buffer)` copies `Buffer` bytes; `store.getObject()` precedes `If-None-Match`; `OutfitCard.tsx:134` (`rank <= 2`) and `MobileStageSlide.tsx:109` (`sIdx <= 1`) both eagerly fetch look `#2`; `47` `<img>` sites lack intrinsic `width`/`height`; `StarterTriptychPanel` fetches images & preview while folded (`[hidden]`). | Zero-copy `200`, stat-first `304`, **1** eager `fetchPriority="high"` LCP hero, **`0`** network fetches from hidden folded panels, paginated grids, scrollport-windowed Deck pill `<img>`s (`~10–13` visible vs `75`). |
| **React client re-render & input churn** | `0` `React.memo` boundaries; 2 s full-tree poll re-renders; keystroke `replaceState` thrash; Settings slider `429`/disk-write storm (`[H-26]`); **11** desktop components still bundling `ImageLightbox` | Unmemoized `JobsPollerContext` & `ImageLightboxContext` (unused `isOpen`); render-phase `setDeckAnchor` double-render in `LookDeckCycler`; 11 remaining `@/components/ui/ImageLightbox` barrel imports; un-split `ClosetAndSimulator` sub-tabs. | Isolated subtree renders, debounced URL/config commits, **`0`** duplicated lightbox chunks (enforced by boundary test), split Closet sub-tabs (**−65% initial Closet JS**). |
| **Background queue, logging & Python CV worker** | Idle `jobs.db`: **`5` `BEGIN IMMEDIATE` write tx/s** (`432k/day`) + `10` sync `stat`/s; `logEvent`: `12` sync VFS syscalls/line; `readLocalLogs`: up to **`140 MB`** sync slurp (`300–900 ms` freeze); Node import: **`600 MB`** heap spike (`1024m` cap); Python worker: **`~1,745 MB`** peak RSS (`1792m` cap), `float64` `pow(2.4)`, `56–201 MB` 3D broadcast, `~80 MB` `sklearn`, `500+` sequential R2 calls & $O(N^2)$ (`3,600`) draft SQL `UPDATE`s | Unconditional 1 s `setInterval` write-lock polling in `queue/ticker.ts`; `fs.appendFileSync`/`readFileSync`; `readFileSync` + `new Uint8Array(buf)` copy instead of `fs.openAsBlob`; `rembg` ignoring ORT thread/arena options + `glibc` dirty heap retention; unbatched sequential R2 & full-batch draft rewrites. | **`0` queries/s** when `jobs.db` is idle; **`0` sync syscalls** per log line; **`< 15 ms`** async reverse log scan; **`< 4 MB`** Node upload stream; **`−350–500 MB`** worker peak/idle RSS & **3–10× faster** CV math. |

Why now: `HD-047`, `HD-048`, and `HD-049` finalized the mobile/desktop component boundaries and decomposed `src/lib/` into small domain modules, while `HD-043` (`M01`–`M14`) is queued to add multi-mode marginal `with`/`without` wardrobe evaluations and server-side `enrichment-worker` (`method: "oklab"`) product swatching. Landing `HD-046` in small, verifiable phases removes multi-second Node event-loop stalls and container OOM risk under the `1024m`/`1792m` production VPS caps while accelerating `HD-043` by an order of magnitude.

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **Bit-for-bit `0-diff` scoring & ranking parity is a hard merge gate.**
   - Every optimization in `src/lib/styling/{engine,planners,analytics,taste-calibrator,garment-rules,style-packs}.ts` must produce **100% identical** `ScoredOutfit` rankings, scores, breakdowns, `signatureHash` tie-breaks, `whyItWorks`, `cautions`, 5-day week plans, trip capsules, and analytics counts across `menswear`, `womenswear`, and `unisex`.
   - Use **`Float64Array`** (never `Float32Array`) for pairwise affinity values so IEEE-754 double precision matches JS `number` identically and cannot flip a borderline `X.05` midpoint at `Math.round(tasteScore * 10) / 10`.
   - Pruning rules may only hoist or short-circuit conditions that already unconditionally return `null` inside `scoreOutfitCandidate()`.
2. **Adaptive $O(1)$ pairwise affinity storage (`M <= 256` dense `Float64Array` vs `M > 256` L1-resident packed sparse hash table).**
   - Index only the **`M` active solve garments** (sorted by `g.id` ascending so `idxA < idxB` automatically matches lexicographical `${id1}::${id2}` canonicalization) rather than the entire closet table.
   - When `M <= 256` (`<= 512 KB`, fits inside CPU L2 cache), populate a flat symmetric `Float64Array(M * M)` and hoist upper-triangle partial sums (`top+blz`, `top+tr`, `blz+tr`, plus optional `mid`/`out`) outside the innermost `shoe` loop.
   - When `M > 256` (e.g. `N = 2,000+` uncapped closets where `M * M * 8` would hit `32 MB` and spill L2/L3 cache), switch automatically to a 1-byte degree gate (`hasAff: Uint8Array(M)`) + flat power-of-two open-addressing hash table (`Int32Array` keys packing `(lo << 16) | hi` up to `65,535` items + `Float64Array` values sized to `nextPow2(nonZeroPairs * 2)`, typically `< 32 KB` L1-resident).
3. **48-bit base-256 `Number` / 96-bit `BigInt` `slotKey` + 400-bucket mixed-radix lazy drain.**
   - Encode canonical 6-slot outfits `(top, mid, blz, out, tr, shoe)` using base-256 multiplication (`* 256`, `* 65536`, `* 16777216`, `* 4294967296`, `* 1099511627776`) into a single IEEE-754 `53`-bit exact integer `Number` when `M < 255` (`255` = empty-slot sentinel), and `16`-bit-per-slot `96`-bit `BigInt` shifts (`0xFFFFn` sentinel) when `M >= 255` — **never** JS 32-bit-truncating `<<`.
   - Bucket survivors into `bucketIdx = hasLbPrioritized * 200 + totalScore * 2 + isExactLb` (`0..399`), draining `399 → 0` and running SHA-1, tie-break sort, diversity selection, and prose allocation lazily only on visited top buckets.
4. **Preserve all Graphic Realism (`docs/DESIGN_SYSTEM.md`), UX (`HD-040`–`HD-047`), & Stage B2 boundary contracts (`HD-048`–`HD-049`).**
   - `0px` border radius, `0ms` snap transitions, light-default `localStorage['heimdall_theme']`, `<link>`-only Google Fonts in `src/app/layout.tsx`, `HeimdallLoader.tsx` 4-tier loaders + `CompletionTicket`, `DialogSurface` focus/inert/safe-area behavior, and `FoldRegion` mounted `hidden`/`inert` DOM semantics remain untouched.
   - Moving `.scan-aperture-bar` and `.sync-rail` animations to compositor-only `transform` must preserve the exact `steps(8, end)` stepped mechanical motion and pixel geometry.
   - Every new or edited file must satisfy `tests/invariants/architecture-boundaries.test.ts` orientation docblocks (`@module` + `OWNS:` / `DEBUG TRIAGE`), import-layer rules (`types → shared → lib`, relative imports inside `src/{types,shared,lib}`), and per-zone LOC ceilings (`components/mobile/** <= 360`, `components/{workspace,settings}/** <= 480`, `lib/{db/repo,core}/** <= 620`, `media-store.ts` & `lib/jobs/** <= 860`).
5. **Mutations refresh only active slices; background slices invalidate lazily.**
   - `useWorkspaceOrchestrator.postAction` must stop forcing `GET /api/state?view=full&includeWeek=1` when the user is on Today, Week/Plan, or Care/Laundry. Active views re-fetch only their required slice (`today`, `board`, `week`, or `full&includeWeek=0`), while inactive loaded slices are marked stale in `staleSlices` so they reload lazily on next tab entry.
   - Actions whose HTTP response already carries the authoritative mutated collection (`queue_bake_lookbook`, `remove_bake_queue_item`, `clear_bake_queue`, `update_archived_reason`, `dismiss_taste_calibrator_prompt`) patch `useWorkspaceData` directly with **`0` `/api/state` requests**.
6. **Coalesce filesystem `stat` checks in memory with write-through invalidation & test-safe defaults.**
   - Cache `secrets.local.json` (`readJsonSecretsAt` + `secretSig`) by `mtimeMs`, replace double `existsSync + statSync` calls with a single `try { fs.statSync } catch` (`ENOENT`), and apply a `resolveStatCoalesceTtlMs()` monotonic `stat`-skip window (`250 ms` in live runtime; `0 ms` when `process.env.NODE_TEST_CONTEXT` is set unless `HEIMDALL_STAT_TTL_MS` explicitly overrides it, so raw external `fs.writeFileSync` + `fs.utimesSync` tests in `config.test.ts` and `db.test.ts` observe disk edits instantaneously without `250 ms` sleeps).
   - Every in-process writer (`saveConfig`, `saveGlobalConfig`, `writeJsonSecretsAt`, seed catalog writers) and `clearHeimdallGlobals()` must update/invalidate its cache entry synchronously.
7. **All new caches & background handles live on `globalThis` and clear in `clearHeimdallGlobals()`.**
   - Key every server cache by tenant identity + `getDbRevision()` + relevant config/input digest (`AGENTS.md` §2), cap entry counts with deterministic LRU eviction, and register cleanup in `tests/helpers/env.ts`.
8. **Zero-storage, zero-UI-loss image burst elimination — Option C *(resolves former Open Question 1)*.**
   - Defer generating/storing new `garments/thumbs/<id>_240.webp` R2 objects while **keeping real photo previews** on visible Deck filmstrip pills. Eliminate image decode/network bursts with zero R2 bloat via: (a) **scrollport-windowed `<img>` mounting** in `LookDeckCycler`'s 75-pill filmstrip (keeping all 75 `<button>` pills mounted for `pillRefs` auto-scroll, mounting `<img className="w-5 h-6">` strictly for the `~10–14` pills intersecting `filmstripRef` with tight `rootMargin: "0px 96px"` / `|idx - activeIndex| <= 6`, and rendering a matching `20×24 px` 3-band deterministic garment `dominantHex` swatch placeholder on offscreen pills to bypass Chromium's `1,250–2,500 px` native `loading="lazy"` preload burst), (b) `IntersectionObserver` (`24 + 24`) pagination + `.closet-card-cv` (`content-visibility: auto`), (c) `loading="lazy" decoding="async"` + intrinsic `width`/`height` across all `47` `<img>` sites, and (d) `?v=` `Cache-Control: private, max-age=31536000, immutable` on `/api/media/[...slug]`.
9. **Opt-in `?compact=1` normalized wire dictionary on `GET /api/state?view=board` *(resolves former Open Question 2)*.**
   - Keep default `GET /api/state?view=board` 100% backward-compatible (full embedded `ScoredOutfit[]`). When `?compact=1` is passed by `useWorkspaceData`, return `{ garmentsById: Record<string, Garment>, todayOutfitsCompact: CompactScoredOutfit[] }` (`slots` holding garment ID strings instead of repeated `Garment` objects, shrinking `341.6 KB → ~55 KB`) and hydrate each `ScoredOutfit.slots` client-side by shared `Garment` object reference.
10. **Zero new runtime services or heavy native Node image dependencies.**
    - Do not add `sharp` or Chromium to the `1024m` Next.js container, and remove `scikit-learn` from `services/enrichment-worker/requirements.txt` once replaced by deterministic pure-NumPy `float32` K-Means++ (`k <= 3`, `n_init = 5`, `default_rng(42)`).

### Explicit non-goals

- Changing outfit scoring weights, candidate pool caps (`16` shirts / `14` polos / `24` trousers / `5` shoes), or `footwearList` ordering (`[H-17]` and `[H-15]` change scoring parity and remain separate product decisions).
- Deleting `SIM_PRESETS` or `getBridgeArchetypes()` in this plan — owned by `HD-043` Milestone `M08` (`P01`–`P02` here accelerate the underlying solver so both current analytics and `HD-043` `M04`–`M07` run an order of magnitude faster).
- Service Worker (`sw.js`) offline caching (`HD-016`) or replacing Google Fonts with `next/font/google` (banned by `AGENTS.md` offline-build rule).
- Multi-process / Redis job coordination (`jobs.db` runs inside a single Node container per deployment).

---

## 3. Current Baseline, Constraints & Risks

- **Post-`HD-047`/`HD-048`/`HD-049` baseline deltas & tight LOC ceilings:**
  - `HD-047` already replaced the old shared-DOM dual-mounted 10-card Today list (`md:hidden` × 5 + `hidden md:block` × 5) with viewport-switched `<MobileWorkspace />` (`MobileStagePlate` virtual window) vs `<DesktopWorkspace />` (`DesktopTodayView` 5 `OutfitCard`s), and `MobileClosetView` already passes `analyticsMode: "lazy"` into `useClosetController`. However, **both** `OutfitCard.tsx:134` (`rank <= 2`) and `MobileStageSlide.tsx:109` (`sIdx <= 1`) still eagerly load look `#2` alongside `#1`, desktop `ClosetAndSimulator.tsx` still passes `analyticsMode: "eager"`, and **11** desktop files still import `useImageLightbox` from `@/components/ui/ImageLightbox` instead of `image-lightbox-context.ts`.
  - **Tight per-zone LOC ceilings (`tests/invariants/architecture-boundaries.test.ts`):**
    - `src/lib/core/config.ts` is `561 / 620` LOC (`59` lines headroom) → extract stat-coalescing helpers to `src/lib/core/stat-cache.ts` (with orientation docblock) if `config.ts` approaches `600` LOC.
    - `src/lib/core/media-store.ts` is `839 / 860` LOC (`21` lines headroom) → extract S3 `DeleteObjectsCommand` / bounded-concurrency batch helper to `src/lib/core/media-batch.ts` (with orientation docblock) rather than bloating `media-store.ts` past `860` LOC.
    - `src/components/mobile/**` ceiling is `360` LOC (`MobileStagePlate.tsx` is `319` LOC); `src/components/settings/**` ceiling is `480` LOC (`GatewayAndLocationSection.tsx` is `406` LOC).
- **`HD-043` `M01`–`M03` coordination on `src/lib/styling/engine.ts`:**
  - `HD-043` `M01`–`M03` threads `{ model, taste, env }` (`taste.recencyReferenceMs: number | null`, `taste.includeLookbookBonus: boolean`, and `options.requiredGarmentId`) through `engine.ts`. `P01`/`P02`'s `SolveContext` should cleanly model `nowMs: number | null` (using `Date.now()` once at `generateRankedOutfits()` entry by default, or `null` to skip recency penalty) and `prioritizeLookbooks: boolean` (`!cfg.features.liveLookbookGeneration && includeLookbookBonus !== false`) so `HD-043` and `HD-046` compose with zero merge friction in either landing order.
- **400-bucket mixed-radix lazy SHA-1 & `inspectHash` rank fidelity:**
  - `generateRankedOutfits()` sorts strictly by `(hasLookbookPrioritized, totalScore [0..99], isExactLookbook, signatureHash asc)`, defining `2 × 100 × 2 = 400` exact buckets (`0..399`).
  - Within each visited non-empty bucket, every candidate in that bucket is hashed and sorted by `compareSignatureHashAsc` before running the stateful `usedLookbooks` / `usedTopTr` diversity filter so tied outfits claim diversity slots in the exact same order.
  - When `options.inspectHash` is passed (`resolveFocusedOutfit` deep-link diagnostics), count higher-bucket survivors in $O(1)$ via `buckets[b].length` and hash/sort until the bucket containing the target outfit is resolved (or fall back to full-bucket hashing only on `inspectHash` calls, which are single rare deep-link requests).
- **Async logger flush before `readLocalLogs()` & cross-tenant log safety (`[H-13]`):**
  - Moving `logEvent()` to an async `fs.WriteStream` buffers bytes briefly in stream memory; `readLocalLogs()` must `await flushLocalLogger()` at function entry so `/api/logs` callers and automated tests immediately observe just-emitted log events.
  - Raw JSONL substring pre-filtering (`rawLine.includes(userId)`) is strictly a CPU optimization before `JSON.parse`: every candidate line must still pass full `JSON.parse` and `parsed.userId === userId` equality checks so a substring inside another field can never leak cross-tenant logs.
- **`seed_catalog.json` resurrection & synchronous SQLite transactions (`AGENTS.md` §2):**
  - Preserve `seed_catalog.json` lockstep across all garment/lookbook mutations and keep every `BEGIN IMMEDIATE ... COMMIT` block strictly synchronous.

---

## 4. Target Design

### 4.1 Domain 1 (`P01`–`P02`) — Zero-Diff Combinatorial Solver & Analytics Acceleration (`src/lib/styling/`)

**Files:** `scripts/verify/perf-benchmark.mjs` *(new)*, `src/lib/styling/engine.ts`, `src/lib/styling/taste-calibrator.ts`, `src/lib/actions/wardrobe.ts`, `tests/helpers/env.ts`, `tests/lib/styling/engine-perf-parity.test.ts` *(new)*.

1. **Per-Solve `SolveContext` & Adaptive `Float64Array` / Packed-Int Sparse Affinity (`P01`):**
   - Resolve `cfg`, `pack`, `lane`, effective lane taste scalars (`effectiveFormalityBias`, `effectiveCohesion`, `effectiveBoldness`, `effectiveContrast`, `effectivePattern`), `shortCity`, `targetTemp`, `idealWarmth`, `activeRainRisk`, `blockSuedeInRain`, and `nowMs = Date.now()` **once** at the top of `generateRankedOutfits()`.
   - Cache `ArchiveTasteSignals` by `(tenantDataDir, getDbRevision())` on `globalThis.__heimdallArchiveSignalsCache` (LRU max `16`, cleared in `clearHeimdallGlobals()`) so week, trip, triptych, and analytics multi-solves compute archive priors once per DB revision.
   - Collect the `M` active candidate garments for the solve, sort them once by `g.id` ascending (`0..M-1`), and precompute flat typed per-garment tables (`GarmentSolveMeta`):
     - `isPat: Uint8Array`, `patScore: Float64Array`, `isAccent: Uint8Array`, `hasRichTex: Uint8Array`, `daysSinceWorn: Float64Array` (`Date.parse(g.lastWornAt)` parsed **once** per garment instead of `421,964 × 4` `new Date()` allocations), `twinOf: Uint16Array`, and `inAnyLookbookTwin: Uint8Array`.
   - Build pairwise affinity lookup over the `M` active items:
     - **`M <= 256` (standard/large closets, `<= 512 KB` L2-resident):** symmetric `Float64Array(M * M)`. Hoist upper-triangle partial sums (`affTopMidBlzOut`, `affUpperTr`) **outside** the innermost `shoeCandidates` loop so each shoe iteration performs at most `3–5` L1/L2 array reads instead of `6–15` string-keyed `Map.get(`${a}::${b}`)` probes + `.sort()` allocations.
     - **`M > 256` (`N = 2,000+` uncapped closets):** `hasAff: Uint8Array(M)` 1-byte degree gate + flat open-addressing hash table (`keys: Int32Array(cap)` storing `((lo << 16) | hi) + 1` so `0` = empty slot, `vals: Float64Array(cap)` with `cap = nextPow2(Math.max(16, nonZeroPairs * 2))`).
2. **Up-Front `lockedIds` Domain Narrowing & Outer-Loop Veto Hoisting (`P01`):**
   - Partition `lockedSet` by slot capability before loop entry: pin bottoms (`trCandidates` filtered, Step 3 skipped), 1-piece `dress_jumpsuit` (Step 2 skipped, `dressCandidates` filtered), `footwear` (`shoeCandidates` `5 → 1`), base-top-only `shirt`/`polo_tee` (`topCandidates` `30 → 1`, Step 3 skipped), `blazer`/`outerwear`/`overshirt`/`waistcoat` (`layerCombos`/`onePieceLayers` filtered), and non-waistcoat `knitwear` (`top === lid || lc.mid === lid`). Preserve Pass-2 (`allowPinFallback = true`) retry semantics identically when Pass-1 yields `< limit`.
   - Hoist candidate-independent hard vetoes out of `shoeCandidates`:
     - Pre-filter `shoeCandidates` for `activeRainRisk && blockSuedeInRain && shoe.suede && !(allowPinFallback && lockedSet.has(shoe.id))`.
     - Pre-filter `trCandidates` for non-weekend `officeFriendly` / `isEveningSmartDenim` / `joggers_shorts < 17°C` vetoes.
     - Pre-build valid `(top, lc)` upper-body pairs once before `trCandidates` (`midLayer` compatibility, `passesSleeveLayeringGate`, `top/mid/blz/out` pattern clashes, sporty outer over dress shirt, plum/green/vivid-pink blazer clashes, `evening_drinks` top/mid/outer blocks, non-weekend `!top.officeFriendly && !mid && !out`, and `joggers_shorts` `blz || out` guard).
     - At `(top, tr, lc)` before `shoeCandidates`, evaluate `(topPat || midPat || blzPat) && trPat`, plum+green across upper+trouser, `evaluateTonalColumnRule`, `isMismatchedSuitTrousersVeto`, and `passesDelicateHemRainGate`.
   - Harden `analyticsCache` (`[M-11]`) on `globalThis.__heimdallAnalyticsCache` + `__heimdallAnalyticsInflight` (cleared in `clearHeimdallGlobals()`) keyed by `${auth.user.id}|${rev}|${buildTasteKey(cfg)}|${archivedFilter.hashes.size}`.
3. **$O(1)$ Integer `slotKey` Lookbook Index & 400-Bucket Mixed-Radix Lazy Drain (`P02`):**
   - Index active lookbooks into `bySlotKey` (6-slot base-256 `Number` / 96-bit `BigInt` key), `byExactIntKey`, and `byTwinIntKey` (canonical sorted `twinOf` integer tuple key).
   - Step 1 evaluates the ~167 pre-baked `LookbookEntry` combos and records evaluated `slotKey`s in `seenStep1SlotKeys: Set<number | bigint>` so Step 2/3 skips already-scored Step-1 combos in $O(1)$ with zero SHA-1 calls.
   - Step 2/3 skips `findVerifiedLookbook` completely in $O(1)$ whenever **any** piece has `inAnyLookbookTwin[idx] === 0`.
   - Compute `avgFormality`, `minF`, `maxF`, `colorBoldness`, `patternIntensity`, `rolePairPenalties`, and numeric score components inline with scalar locals **after** all hard vetoes pass (allocating **zero** `whyItWorks` / `cautions` arrays during the scan), and push compact survivor records into `buckets[0..399]`.
   - Drain `bucketIdx` from `399` down to `0` until `diverse.length >= limit`: compute `signatureHash` (filtering `excludeHashes` and `archivedFilter`), tie-break sort **only** the visited bucket by `compareSignatureHashAsc`, apply the exact `usedLookbooks` + `usedTopTr` diversity filter, and materialize prose (`whyItWorks`, `cautions`, `semanticKey`) strictly for the `<= limit` final winners.

---

### 4.2 Domain 2 (`P03`–`P04`) — Server Stat Coalescing, Cached Audits & Client Staged Mutations

**Files:** `src/lib/core/{config,stat-cache}.ts`, `src/lib/db/{context,seed,index}.ts`, `src/lib/db/repo/{garments,lookbooks,archives,calibration}.ts`, `src/lib/styling/taste-calibrator.ts`, `src/app/api/{state,admin}/route.ts`, `src/types/api.ts`, `src/shared/workspace-read-model.ts`, `src/hooks/{useWorkspaceData,useWorkspaceOrchestrator}.ts`, `src/components/closet/ClosetAndSimulator.tsx`, `tests/helpers/env.ts`.

1. **Mtime-Cached `secrets.local.json` & Test-Safe `250 ms` Stat Coalescing (`P03`):**
   - Cache `readJsonSecretsAt()` (plus precomputed `secretSig` for `getMediaStore()`) on `globalThis.__heimdallSecretsCache` keyed by absolute path, invalidated synchronously inside `writeJsonSecretsAt()` and cleared in `clearHeimdallGlobals()`.
   - Replace `fs.existsSync(p) + fs.statSync(p)` pairs in `config.ts` and `seed.ts` with a single `try { fs.statSync(p) } catch` (`ENOENT` → missing) and gate repeated `statSync` probes within `resolveStatCoalesceTtlMs()` (`250 ms` in production/dev runtime; `0 ms` when `NODE_TEST_CONTEXT` is set unless `HEIMDALL_STAT_TTL_MS` overrides it) across `loadGlobalConfig`, `loadConfig`, `readJsonSecretsAt`, `isMultiUserInitialized`, and `ctx.lastSeedStatCheckMs` in `syncCatalogFromSeedIfChanged()`.
   - Keep `src/lib/core/config.ts <= 620` LOC by placing shared stat-coalescing helpers in `src/lib/core/stat-cache.ts` (with full orientation docblock).
2. **Cached Single-Pass Calibration/Formality Audits, Warm `/api/state` Short-Circuit & `SELECT COUNT(*)` `/api/admin` (`P03` — closes `[M-03]`):**
   - Cache `{ formalityAudit, calibrationOverview }` on `globalThis.__heimdallCalibrationViewCache` keyed by `${tenantDataDir}|${rev}|${calibrationRev}` (bumping `calibrationRev` on `taste_calibrations` writes in `db/repo/calibration.ts`) and share a single `buildLookbookStyleCandidates(garments, lookbooks, [])` pass between both builders (**eliminating `1,670+` sync FS syscalls per `view=full` read**).
   - Cache `ArchivedFilter` on `TenantDbContext` (`ctx.archivedFilterCache`, cleared in `invalidateContextCaches()`).
   - On `GET /api/state` `view=today|board|week`, probe `TODAY_SOLVE_CACHE` / `WEEK_PLAN_CACHE` using `(rev, cfgKey)` **before** scanning `pairwise_affinity` (storing `lookbooksCount` and `closetSummary` on `TodaySolve`).
   - In `GET /api/admin` (`[M-03]`), use lightweight `SELECT COUNT(*) FROM garments` / `SELECT COUNT(*) FROM lookbooks` helpers (`getTenantQuickCounts()`) instead of deserializing `getAllGarments()` / `getAllLookbooks()`, and cache `getTenantStorageStats(slug)` for `60 s` on `globalThis.__heimdallTenantStorageCache`.
3. **Mutation-Scoped Refresh Policy, Lazy Desktop Analytics & Opt-In `?compact=1` Board (`P04` — closes `[M-24]` analytics slice):**
   - Add pure `planPostMutationRefresh({ action, activeTab, todayView, isMobile, loadedSlices })` in `src/shared/workspace-read-model.ts`:
     - **0-fetch response-patched mutations** (`queue_bake_lookbook`, `remove_bake_queue_item`, `clear_bake_queue`, `update_archived_reason`, `dismiss_taste_calibrator_prompt`): patch `bakeQueue` / `archivedCombinations` / `config` in `useWorkspaceData` with **`0` `/api/state` round-trips**.
     - **Score-affecting mutations** (`wear_outfit`, `boost_outfit`, `skip_outfit`, `archive_combination`, `restore_archived_combination`, `thermal_feedback`, `reset_taste_calibration`, `submit_taste_calibration`, taste/weather `update_config`) and mid-job `renderedCount` ticks in `useWorkspaceOrchestrator.ts`: mark inactive loaded slices stale (`staleSlices`) and fetch **only** the active slice (`view=today` on desktop Top-5 / mobile unexpanded Today, `view=board?compact=1` on Deck / expanded mobile stage, `view=week` on Week/Plan, `view=full&includeWeek=0` on Closet/Queues/Care/Settings). Reload stale background slices lazily on tab entry.
   - Switch desktop `ClosetAndSimulator.tsx` from `analyticsMode: "eager"` to `analyticsMode: "lazy"` (matching `MobileClosetView`, so `closet_analytics` only runs when `closetSection === "analytics"`).
   - Add opt-in `?compact=1` on `GET /api/state?view=board` returning `{ garmentsById, todayOutfitsCompact }` (`341.6 KB → ~55 KB`), hydrated in `useWorkspaceData.ts` by shared `Garment` object reference while keeping default `view=board` unchanged.

---

### 4.3 Domain 3 (`P05`–`P06`) — Media `304`/Zero-Copy Delivery & DOM Image Waterfalls

**Files:** `src/app/api/media/[...slug]/route.ts`, `src/lib/core/media-store.ts`, `src/components/today/{OutfitCard,LookDeckCycler}.tsx`, `src/components/mobile/today/stage/MobileStageSlide.tsx`, `src/components/queues/{StarterTriptychPanel,QueuesHubView,ArchivedQueuePanel,CalibrationQueuePanel}.tsx`, `src/components/closet/{OnboardingEnrichmentView,ClosetCatalogTab,ClosetAnalyticsTab,ClosetSimulatorTab}.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/components/ui/JustRenderedView.tsx`, `src/components/taste/TasteCalibratorModal.tsx`, `src/components/mobile/**`.

1. **Stat-First `304`, 3-Arg Zero-Copy `200` & `?v=` `private, immutable` (`P05`):**
   - In `/api/media/[...slug]/route.ts`, when `If-None-Match` is present, call `await store.statObject(targetSlug, relPath)` **before** `store.getObject(...)`: on ETag match, return `304 Not Modified` with **`0` disk/R2 payload reads**.
   - On `200 OK`, wrap `obj.buffer` in a 3-argument zero-copy view `new Uint8Array(obj.buffer.buffer, obj.buffer.byteOffset, obj.buffer.byteLength)` (never 1-arg `new Uint8Array(obj.buffer)` which copies bytes, and never 1-arg `new Uint8Array(obj.buffer.buffer)` which leaks `8 KB` Node slab pool neighbors!).
   - When `?v=` is present on non-`reference/` keys, emit `Cache-Control: private, max-age=31536000, immutable` (keeping `private, max-age=604800, stale-while-revalidate=2592000` when unversioned and `private, no-cache` on `reference/`, while preserving `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`).
   - Drop redundant post-write `fsp.stat` in `LocalDiskMediaStore.putObject` and `R2MediaStore.putObject` (computing weak ETag from `body.byteLength` + write timestamp, keeping `media-store.ts <= 860` LOC).
2. **Strict Rank-1 LCP Priority, 47-Site `<img>` Hygiene, Folded Deferral, Pagination & Scrollport-Windowed Deck Pill `<img>`s (`P06`):**
   - Change **both** desktop `OutfitCard.tsx:134` (`rank <= 2` → `rank === 1`) and mobile `MobileStageSlide.tsx:109` (`sIdx <= 1` → `sIdx === 0`) so **only** look `#1` sets `loading="eager" fetchPriority="high" decoding="async"`, while `#2+` use `loading="lazy" decoding="async"`.
   - Add intrinsic `width`/`height` hints (`800×960` cutouts/cards, `720×1280` / `756×1344` lookbooks) and `loading="lazy" decoding="async"` across all remaining non-LCP `<img>` sites across desktop and `src/components/mobile/**` (`47` sites total).
   - Pass `isOpen` into `StarterTriptychPanel.tsx` from its `FoldRegion` placement: while folded (`!isOpen`), request status with `includePreview: false` and rely on `loading="lazy"` so `[hidden]` DOM fires **`0` media fetches and `0` 7-sweep preview solves** until opened, preserving `HD-042` mounted `hidden`+`inert` semantics.
   - Add `IntersectionObserver` (`INITIAL_BATCH = 24`, `+24` step) + `.closet-card-cv` (`content-visibility: auto`) pagination to `OnboardingEnrichmentView` (`120` simultaneous images → `48` lazy-decoded), `ArchivedQueuePanel`, and `QueuesHubView` Bake Queue.
   - In `LookDeckCycler.tsx:513-563` (75-pill horizontal filmstrip), keep real `20×24 px` (`w-5 h-6`) photo previews on visible pills without triggering Chromium's `35–75`-lookbook `loading="lazy"` preload burst: observe pills against the filmstrip scroll container (`root: filmstripRef.current`, `rootMargin: "0px 96px"`) and mount `<img>` only for visible/active-neighborhood (`|idx - activeIndex| <= 6`) pills, rendering an exact-geometry `w-5 h-6` 3-band garment `dominantHex` swatch placeholder for offscreen pills (`0 px` layout shift, `0` offscreen network requests, bounded decoded RGBA RAM).

---

### 4.4 Domain 4 (`P07`–`P08`) — React Render Isolation, Debounced Controls, GPU Compositor CSS & Chunk Deduplication

**Files:** `src/shared/job-status.ts`, `src/hooks/{useJobsPoller,useTodayActions,useClosetController,useWorkspaceOrchestrator}.ts`, `src/components/ui/{ImageLightbox,image-lightbox-context,JustRenderedView}.tsx`, `src/components/today/{OutfitCard,LookDeckCycler,DesktopTodayView}.tsx`, `src/components/mobile/today/sheets/MobileWeatherSheet.tsx`, `src/components/settings/{TasteAndAuditSection,GatewayAndLocationSection}.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/components/workspace/tabs/*TabPanel.tsx`, `src/components/closet/{ClosetAndSimulator,ClosetCatalogTab,ClosetAnalyticsTab,ClosetSimulatorTab,ClosetUploaderTab,OnboardingEnrichmentView,extract-garment-profile}.tsx`, `src/components/queues/{StarterTriptychPanel,ArchivedQueuePanel,QueuesHubView}.tsx`, `src/components/taste/TasteCalibratorModal.tsx`, `src/styles/tokens.css`, `src/app/layout.tsx`, `next.config.mjs`, `package.json`, `tests/invariants/architecture-boundaries.test.ts`.

1. **Context Stability, Single-Render `LookDeckCycler` & `React.memo` Boundaries (`P07`):**
   - Add pure `computeJobsPollDigest(jobs, pools)` in `src/shared/job-status.ts` and memoize `useJobsPoller`'s context value so 2 s background polls skip `setJobs`/`setPools` and cause **`0` React re-renders** when job digests are unchanged.
   - Remove unused `isOpen` from `ImageLightboxContextValue`, memoize `{ openLightbox, closeLightbox }` permanently in `ImageLightboxProvider`, and hoist `useImageLightbox()` out of per-row `GarmentCareRow` (`LaundryHub.tsx:535`).
   - Fix `LookDeckCycler`'s render-phase `setDeckAnchor` double-render by removing `lookIndex` and `outfitHash` from `scopeKey`, memoize `shortlistHashSet`, and stabilize `onDeckRouteChange` so `window` `keydown` listeners do not re-bind on every card step.
   - Stabilize `useTodayActions` callbacks via a latest-props ref + `useCallback`, memoize `bakeQueueHashSet` (`Set<string>`) and `byId`, and wrap `OutfitCard`, Closet catalog cards, Care rows, and `workspace/tabs/*TabPanel` in `React.memo`.
2. **Debounced Closet Search & Release-Committed Range/Numeric Controls (`P07` — closes `[H-26]`):**
   - In `useClosetController.ts`, keep search input text in instant local state, filter via `useDeferredValue(localQuery)`, and debounce URL `navigate({ closetQuery }, { replace: true })` by `250 ms`.
   - In `TasteAndAuditSection.tsx`, `GatewayAndLocationSection.tsx`, `DesktopTodayView.tsx`, and `MobileWeatherSheet.tsx` (`[H-26]`), maintain local slider/numeric draft state (`""` and `"-"` allowed while typing `officeTempC`/`thermalOffsetC`) and commit range drags on `onPointerUp`/`onKeyUp` (with `300 ms` fallback debounce) so dragging updates the `0ms` readout smoothly without `429` storms.
3. **Lightbox Chunk Deduplication, Dynamic Closet Sub-Tabs, `createImageBitmap` & GPU Compositor CSS (`P08`):**
   - Migrate all **11 remaining** `useImageLightbox` / `LightboxImage` imports (`JustRenderedView`, `LookDeckCycler`, `StarterTriptychPanel`, `ArchivedQueuePanel`, `QueuesHubView`, `TasteCalibratorModal`, `OnboardingEnrichmentView`, `ClosetAnalyticsTab`, `ClosetCatalogTab`, `ClosetSimulatorTab`, `ClosetUploaderTab`) from `@/components/ui/ImageLightbox` to `@/components/ui/image-lightbox-context`, remove `export { useImageLightbox }` from `ImageLightbox.tsx`, and add a ratchet in `tests/invariants/architecture-boundaries.test.ts` so only `src/app/layout.tsx` may import `ImageLightbox.tsx`.
   - Dynamically import `ClosetAnalyticsTab`, `ClosetSimulatorTab`, and `ClosetUploaderTab` via `next/dynamic` inside `ClosetAndSimulator.tsx` (**−65% initial Closet chunk JS**).
   - In `extract-garment-profile.ts`, decode/downscale off-main-thread via `createImageBitmap(file, { resizeWidth, resizeHeight, resizeQuality: "medium" })` (with `Image` fallback), default `includePreviewDataUrl` to `false` on single uploads, and use `URL.createObjectURL(file)` `blob:` previews in Simulator.
   - In `src/styles/tokens.css`, convert `heimdall-scan-step` (`top` → `transform: translateY(...)`) and `heimdall-sprocket-step` (`background-position` → `transform: translateX(...)` on an `inset: 0; left: -16px` pseudo-element) to GPU compositor-only animations keeping `steps(8, end)` identical; gate `productionBrowserSourceMaps` on `process.env.HEIMDALL_SOURCE_MAPS === "1"` in `next.config.mjs`, remove unused `"lucide-react"` from `package.json`, and drop unused `Space+Grotesk:wght@600;700` from `src/app/layout.tsx`'s `<link>`.

---

### 4.5 Domain 5 (`P09`–`P10`) — Event-Driven `jobs.db` Dormancy & Async Observability Pipeline

**Files:** `src/lib/jobs/queue/{state,db,ticker,worker-loop,spool,index}.ts`, `src/app/api/jobs/route.ts`, `src/lib/observability/{logger,opensearch-sink}.ts`, `src/app/api/logs/route.ts`, `tests/helpers/env.ts`, `scripts/verify/job-queue.mjs`.

1. **Event-Driven `jobs.db` Idle Dormancy, Slim Poll Projection & Cached Spool Bytes (`P09`):**
   - Cache prepared `StatementSync` handles on `JobQueueSingletonState` (`queue/state.ts` & `queue/db.ts`) instead of recompiling SQL every tick.
   - In `queue/ticker.ts` & `queue/worker-loop.ts`, run a single **read-only** wake-probe `SELECT` (`due_queued`, `next_run_ms`, `running_cnt`, `next_poll_ms`, `pending_refunds`) — never taking a `BEGIN IMMEDIATE` write lock unless `due_queued > 0` and pool capacity is available.
   - When `due_queued === 0 && running_cnt === 0 && pending_refunds === 0 && state.inFlight.size === 0`, clear the `1,000 ms` `setInterval` completely (**`0` SQLite queries/s and `0` WAL write locks/s at idle**) and arm at most one exact `setTimeout` (`unref()`ed) for `min(next_run_ms, next_poll_ms) - now`, woken immediately via `wakeQueueTicker()` on any `enqueueJob` / `cancelJob` / `retryJob`.
   - Add `listPublicJobSummaries()` omitting `payload_json` and `checkpoint_json` from `SELECT` on `GET /api/jobs` (−85% poll JSON parse churn), and track active spool bytes in memory on `globalThis.__heimdallSpoolBytesState` in `queue/spool.ts` (60 s lazy disk reconciliation).
2. **Buffered `WriteStream` Logger, Keep-Alive OpenSearch Agents & Reverse `64 KB` Log Reader (`P10` — closes `[H-13]`):**
   - Replace per-line `mkdirSync` + `existsSync` + `statSync` + `appendFileSync` + `randomBytes` + `sha1` in `src/lib/observability/logger.ts` with `globalThis.__heimdallLogWriter` (persistent `fs.WriteStream` flags `"a"`, UTC date rollover, `10 MB` cap check via in-memory `bytesWritten`, exported `await flushLocalLogger()`, and deterministic teardown in `clearHeimdallGlobals()`), monotonic `evt_<bootHex>_<seq36>` IDs, and fast-path `sanitizeForLog` (arithmetic byte estimate on `data:image/` prefixes instead of multi-MB regex capture groups).
   - Reuse persistent `keepAlive: true` (`maxSockets: 8`) `http.Agent` / `https.Agent` singletons and ring-index batch draining in `opensearch-sink.ts`.
   - Rewrite `readLocalLogs()` (`[H-13]`): automatically `await flushLocalLogger()` at entry, compute 24h KPIs (`errors24h`, `rendersToday`, `bridgeJobs24h`, `p95RenderMs`) exclusively from today's and yesterday's files via ISO-8601 string comparison (`ts >= cutoff24hIso`), scan older files asynchronously in reverse `64 KB` chunks (`fh.read`) with raw substring pre-filtering + mandatory post-`JSON.parse` `entry.userId === userId` enforcement stopping as soon as `limit` matches are collected, and stream `/api/logs?download=1` via `Readable.toWeb(fs.createReadStream(filePath))`.

---

### 4.6 Domain 6 (`P11`–`P12`) — Python CV Worker Vectorization, ONNX Trim & Zero-Copy Node↔Worker Streaming

**Files:** `services/enrichment-worker/{app.py,requirements.txt}`, `services/enrichment-worker/worker/{onnx_manager,color,segment,imaging,triptych}.py`, `services/enrichment-worker/tests/test_worker.py`, `src/lib/enrichment/{client,jobs,staging}.ts`, `src/app/api/enrichment/route.ts`, `src/lib/lookbook/{triptych-baker,generator}.ts`, `src/lib/core/{media-store,media-batch}.ts`.

1. **ONNX Session/Arena Discipline, `malloc_trim(0)`, Semaphore-First Uploads & `float32` Vectorization (`P11` — closes `[H-34]`):**
   - **`worker/onnx_manager.py`:** Pass explicit `ort.SessionOptions` (`intra_op_num_threads = 2`, `inter_op_num_threads = 1`, `ORT_SEQUENTIAL`, `session.intra_op.allow_spinning = "0"`) and `CPUExecutionProvider` `{"arena_extend_strategy": "kSameAsRequested"}` to `rembg.new_session` (**saves ~200–300 MB** of power-of-two `BFCArena` slack and stops idle thread busy-spin); call cross-platform guarded `ctypes.CDLL("libc.so.6").malloc_trim(0)` after `gc.collect()` on unload/idle reap (**returns 300–700 MB** of `glibc` dirty heap to Linux).
   - **`app.py` & `worker/triptych.py` (`[H-34]`):** Add ASGI body-size `413` middleware, acquire `_get_compute_semaphore()` **before** reading spooled `UploadFile` bytes in `/normalize-batch` (streaming one file at a time so `300 MB` uploads never coexist with active ONNX inference), `del body, b64` before `await` on JSON fallback routes, and downscale tall narrow panels *before* horizontal padding in `_frame_portrait_panel`.
   - **`worker/{color,segment,imaging,triptych}.py`:** Replace `float64` eager `np.power(..., 2.4)` with a `1 KB` 256-entry `float32` `_SRGB_TO_LIN_LUT` + two `float32` BLAS `@` multiplies (**15–25× faster** OKLab); replace `(H*W, n_bg, 3)` `float64` broadcast (`56–201 MB`) with `4.6 MB` 2D `float32` squared-distance `np.minimum` (`thresh * thresh`); replace `np.isin` component loops with `keep_lut[labeled]`; replace `sklearn.cluster.KMeans` with ~35-line deterministic pure-NumPy `float32` K-Means++ (`k <= 3, n_init = 5, default_rng(42)`) and remove `scikit-learn` from `requirements.txt` (**−80 MB permanent RSS**); pass `only_mask=True` to `rembg.remove`, generate contact-sheet cell thumbnails directly from decoded `rgb` in `normalize_image_bytes`, support `include_card: bool = True` to skip unrotated card re-encodes, and use single-`LANCZOS` tile resize + single `uint8` `np.bincount` QA/luma in `triptych.py`.
2. **Zero-Copy Node↔Worker Streaming (`fs.openAsBlob`), Parallel R2 / Batch Delete & $O(1)$ Draft SQL (`P12`):**
   - Stream spooled batch files in `normalizeBatchWithWorker` (`enrichment/client.ts`) via Node 22 `await fs.openAsBlob(absPath, { type })` (**`600 MB → < 4 MB`** Node heap!) and write upload spools asynchronously via `fsp.writeFile` in `api/enrichment/route.ts`.
   - Switch `segmentAndOklchWithWorker` (`includeCard: rotationCw % 360 !== 0`) and `sliceTriptychWithWorker` (`client.ts`) from Base64 JSON to binary `multipart/form-data` `Blob`s (keeping JSON fallback in `app.py` for existing worker unit tests).
   - Determine `direct_cards` eligibility from unique garment ID counts **before** downloading images in `stage === "compose"` (`triptych-baker.ts`), parallelize `slice` 3-panel `putObject`s, and read `generator.ts` garment refs concurrently via `store.getObject()` (hitting the `128 MB` RAM LRU directly instead of `resolveLocalCachePath` + `fs.readFileSync`).
   - Stop uploading duplicate `_cutout.webp` staging copies during `normalizeAndStageBatch` and unchanged `_card.webp` copies during `segmentBatchSlice` (**−120 R2 `PutObject`s** per 60-item batch); run MediaStore batch reads/writes with bounded concurrency (`6`), add `deleteObjectsBatch` (`DeleteObjectsCommand`, placed in `src/lib/core/media-batch.ts` to keep `media-store.ts <= 860` LOC), and add `updateSingleDraftItemAtomic(jobId, itemId, mutator)` in `enrichment/staging.ts` + `enrichment/jobs.ts` (`3,600 → 60` SQLite `UPDATE`s).

---

## 5. Ordered 12-Phase Execution Summary (`P01`–`P12`)

See **[2026-12-21-hd046-implementation-milestones.md](2026-12-21-hd046-implementation-milestones.md)** for the full agent-executable runbook (file-by-file contracts, parallel worktree DAG, `HD-043` coordination rules, 12 review red flags, and copy-ready verification gates):

| Phase | Subsystem Slice | Key Deliverable & Target Gate |
| :---: | :--- | :--- |
| **`P01`** | Solver `SolveContext`, `Float64Array`/Sparse Affinity & `lockedIds`/Veto Pruning | `scripts/verify/perf-benchmark.mjs` + hoisted outer-loop vetoes + `globalThis` `analyticsCache` (`[M-11]`) — **`0-diff` parity** |
| **`P02`** | Base-256/`BigInt` `slotKey` $O(1)$ Lookbook Index & 400-Bucket Lazy Drain | Lazy SHA-1/prose top-down bucket drain (`[H-16]`) — **`< 45 ms`/mode, `< 150 ms` week, `< 450 ms` analytics, `0-diff` parity** |
| **`P03`** | Sync FS Stat Coalescing, Cached Calibration Audits & `SELECT COUNT(*)` Admin | `mtimeMs` secrets cache + test-safe `250 ms` stat coalescing + cached single-pass audits + `/api/admin` counts (`[M-03]`) — **`0` warm sync FS syscalls** |
| **`P04`** | View-Scoped Mutation Refreshes, Lazy Desktop Analytics & `?compact=1` Board | `planPostMutationRefresh` + `staleSlices` + lazy desktop `closet_analytics` (`[M-24]`) + `?compact=1` (`342 KB → ~55 KB`) — **`< 60 ms` Today mutations** |
| **`P05`** | `/api/media/[...slug]` Stat-First `304`, Zero-Copy `200` & `?v=` `immutable` | `statObject` before `getObject`, 3-arg `Uint8Array` view, `?v=` `private, immutable` — **`0` disk/R2 reads on `304`, `0` buffer copies on `200`** |
| **`P06`** | Desktop+Mobile Rank-1 LCP, 47-Site `<img>` Hygiene, Folded Deferral & Windowed Deck Pills | Rank-1 `fetchPriority="high"` (`OutfitCard` + `MobileStageSlide`), folded `StarterTriptychPanel` `includePreview: false`, `24+24` pagination, scrollport-windowed Deck pill `<img>`s |
| **`P07`** | React Render Isolation, Poll Digest & Debounced Search/Sliders (`[H-26]`) | `computeJobsPollDigest`, stable `ImageLightboxProvider`, single-render `LookDeckCycler`, `React.memo`, debounced Closet search & release-committed sliders |
| **`P08`** | Lightbox Chunk Deduplication, Dynamic Closet Sub-Tabs, `createImageBitmap` & GPU CSS | Migrate 11 `ImageLightbox` imports + boundary ratchet, `next/dynamic` Closet tabs (**−65% initial Closet JS**), `createImageBitmap`, compositor `transform` CSS |
| **`P09`** | Event-Driven `jobs.db` Idle Dormancy, Slim `/api/jobs` & In-Memory Spool Counter | Cached `StatementSync`, read-only wake probe, `0`-query/s idle dormancy, `listPublicJobSummaries()`, `__heimdallSpoolBytesState` |
| **`P10`** | Buffered `WriteStream` Logger, Keep-Alive OpenSearch & Reverse `64 KB` Log Reader | `globalThis.__heimdallLogWriter` + `flushLocalLogger()`, `keepAlive` agents, async reverse-chunk `readLocalLogs` (`[H-13]`) + streaming `?download=1` |
| **`P11`** | Python CV Worker ORT Arenas, `malloc_trim(0)`, Safe Framing & `float32`/NumPy Math | Explicit ORT `SessionOptions` + `kSameAsRequested`, `malloc_trim(0)`, semaphore-first `/normalize-batch` & safe framing (`[H-34]`), `float32` LUT + NumPy K-Means++ (drop `scikit-learn`) |
| **`P12`** | `fs.openAsBlob` Multipart Streaming, Parallel R2 / Batch Delete, $O(1)$ Draft SQL & Docs | `600 MB → < 4 MB` Node upload stream, `direct_cards` `compose` skip, RAM-LRU `getObject`, `-120` R2 puts + `DeleteObjectsCommand`, `3,600 → 60` draft SQL writes, final docs sync |

---

## 6. Verification & Test Plan

Every phase ships with unit, API, invariant, and regression tests covering happy paths, edge cases, and auth/tenant-isolation boundaries (`AGENTS.md` §3):

- **Core Gate (all 12 phases):**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```
- **Solver `0-Diff` Parity & Benchmark Gates (`P01`–`P02`):**
  ```bash
  node scripts/verify/perf-benchmark.mjs
  # When live-shaped ./data/ is present locally:
  node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-parity-pre.json
  node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-pre.json
  ```
  Plus `tests/lib/styling/engine-perf-parity.test.ts` verifying bit-identical `ScoredOutfit[]` across all 5 `DayMode`s, 3 style packs (`menswear`, `womenswear`, `unisex`), rain/dry/warm weather, `lockedIds` + `allowPinFallback`, `archivedFilter`, `liveLookbookGeneration: true | false`, `inspectHash`, `M <= 256` dense vs `M > 256` sparse affinity parity, and `< 255` `Number` vs `>= 255` `BigInt` `slotKey` parity.
- **State, Stat-Cache & Media Gates (`P03`–`P05`):**
  - `tests/lib/core/config-stat-cache.test.ts` (`HEIMDALL_STAT_TTL_MS=250` coalescing + immediate write-through invalidation + `secretSig` caching), `tests/shared/workspace-read-model.test.ts` (`planPostMutationRefresh` + `staleSlices`), `tests/api/state-views.test.ts` (`?compact=1` hydration & tenant isolation), `tests/api/admin.test.ts`, and `tests/api/media.test.ts` (`statObject`-only `304`, 3-arg zero-copy `200`, `?v=` `private, immutable`, `401`/`403` cross-tenant `?u=` isolation, preserved `CSP: sandbox` + `Vary: Cookie` + `nosniff`).
- **UI, Bundle, Mobile & First-Paint Gates (`P06`–`P08`):**
  ```bash
  npm test -- tests/invariants/design-system.test.ts tests/invariants/architecture-boundaries.test.ts
  npm run test:mobile
  npm run test:first-paint
  ```
  Confirm `.next` chunk manifests contain zero `ImageLightbox` duplication across dynamic tab chunks and initial Closet chunk raw JS drops by `>= 55%`.
- **Queue Dormancy & Async Observability Gates (`P09`–`P10`):**
  - `tests/lib/jobs/job-queue-dormancy.test.ts` + `scripts/verify/job-queue.mjs` (`0` SQLite queries over 3 s idle window, immediate wake on `enqueueJob`, exact timer wake on future `run_after_ms` / `next_poll_at_ms` / `pending` refund); `tests/lib/observability/logger-async.test.ts` & `tests/api/logs.test.ts` (auto-`flushLocalLogger()`, 2-file 24h KPI parity, reverse-`64 KB`-chunk pagination, strict post-`JSON.parse` `entry.userId === userId` tenant isolation).
- **Python CV Worker & Enrichment Streaming Gates (`P11`–`P12`):**
  ```bash
  npm run test:worker
  ```
  Offline (`DISABLE_ONNX=1`) `services/enrichment-worker/tests/test_worker.py` tests for `_SRGB_TO_LIN_LUT` `float32` vs `float64` OKLab `ΔE < 1e-4`, deterministic NumPy K-Means++ (`default_rng(42)`), `include_card=False`, tall narrow `_frame_portrait_panel` (`200×12000`) memory safety (`[H-34]`), ASGI `413` body cap, and ORT `SessionOptions` + guarded `malloc_trim`; Node `tests/lib/enrichment/enrichment-perf.test.ts` & `tests/lib/lookbook/lookbook-and-triptych.test.ts` verifying `fs.openAsBlob` multipart requests, `direct_cards` `compose` zero-download skip, `-120` R2 puts, `deleteObjectsBatch`, and `60`-write `updateSingleDraftItemAtomic`.

---

## 7. Required Doc Updates

Update alongside each shipping phase (or finalized in `P12`; label nothing as shipped while in `Proposed`):

- **`docs/LOW_LEVEL_DESIGN.md`** — document the 400-bucket mixed-radix lazy solver, `Float64Array`/sparse affinity lookup & base-256/`BigInt` `slotKey` (`P01`–`P02`), `250 ms` stat coalescing, view-scoped post-mutation refresh & `?compact=1` board contract (`P03`–`P04`), `/api/media` stat-first `304` & `?v=` `private, immutable` headers (`P05`), event-driven `jobs.db` dormancy & async reverse JSONL reader (`P09`–`P10`), and `enrichment-worker` `include_card` / ORT `kSameAsRequested` arena / NumPy K-Means++ contracts (`P11`–`P12`).
- **`docs/HIGH_LEVEL_DESIGN.md`** — update request/mutation data-flow and Node↔Worker `fs.openAsBlob` binary `multipart/form-data` streaming notes (`P04`, `P12`).
- **`docs/DESIGN_SYSTEM.md`** — note compositor-only `transform` `steps(8, end)` implementation for `.scan-aperture-bar` and `.sync-rail` and removal of unused `Space Grotesk` from `layout.tsx` `<link>` (`P08`).
- **`docs/VPS_DEPLOYMENT.md`** — note reduced worker idle/peak RSS behavior (`malloc_trim(0)`, ORT `kSameAsRequested` arena, `scikit-learn` removal, semaphore-first upload streaming) under the `1792m` Compose limit (`P11`).
- **`docs/ROADMAP_AND_BACKLOG.md` & `findings.md`** — transition `HD-046` and linked findings (`[H-13]`, `[H-16]`, `[H-26]`, `[H-34]`, `[M-03]`, `[M-11]`, `[M-24]`) to `Implemented` as phases land.

---

## 8. Open Questions

None — all open questions resolved and locked on `2026-12-21` (see Locked Decisions `#2`, `#3`, `#6`, `#8`, and `#9`).

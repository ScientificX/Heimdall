# HD-046 — 12-Phase Implementation Runbook (`P01`–`P12`)

- **Status:** In Progress *(`P01`–`P04` implemented in working tree `2026-12-21`; `P05`–`P12` pending — executable phase breakdown for [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md))*
- **Date:** `2026-12-21`
- **Repo Baseline:** `f7ec279` (`main`, post-`HD-047`) plus `HD-048` Stage B2 decomposition and `HD-049` domain subfolder grouping in the working tree
- **Backlog IDs:** `HD-046`; addresses `findings.md` `[H-13]`, `[H-16]`, `[H-26]`, `[H-34]`, `[M-03]`, `[M-11]`, and the eager-analytics / post-mutation refresh slices of `[M-24]` and `[H-24]`
- **Related / Supersedes:** Companion execution runbook to [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md) (normative design blueprint); coordinates with [2026-12-19-agent-orchestration-protocol.md](2026-12-19-agent-orchestration-protocol.md) (`HD-044`), [2026-12-21-hd043-implementation-milestones.md](2026-12-21-hd043-implementation-milestones.md) (`HD-043` `M01`–`M14`), [2026-12-21-stage-b2-and-mobile-structuring.md](2026-12-21-stage-b2-and-mobile-structuring.md) (`HD-048`), and [2026-12-21-domain-subfolder-grouping.md](2026-12-21-domain-subfolder-grouping.md) (`HD-049`)
- **Execution Order:** `P01 → P02` (Track A: Solver) · `P03 → P04` (Track B: State & Mutations) · `P05`, `P06` (Track C: Media & DOM) · `P07 → P08` (Track D: React & Bundles) · `P09`, `P10` (Track E: Queue & Logs) · `P11 → P12` (Track F: Python CV & Node Streaming)

---

## 1. Context & Product-Direction Rationale

[2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md) specifies the full-stack performance architecture for `HD-046` across six subsystems. Attempting to land all six subsystems in one monolithic change would touch ~65 TypeScript, React, CSS, and Python files at once, making `0-diff` scoring regressions, stale-cache edge cases, or LOC-ceiling violations hard to isolate.

This runbook decomposes `HD-046` into **12 bounded, single-PR, agent-executable phases (`P01`–`P12`)** (`~3–10` files per phase), each with:
- A self-contained contract and clear file ownership aligned to the **post-`HD-048`/`HD-049` decomposed module tree**,
- Explicit **per-zone LOC-ceiling** and **orientation-docblock** guardrails enforced by `tests/invariants/architecture-boundaries.test.ts`,
- An explicit **6-track dependency DAG** so independent phases can run sequentially in one checkout or in parallel isolated git worktrees (`HD-044`), and
- Deterministic **before/after verification gates** and **12 code-review red flags**.

---

## 2. Locked Decisions & Non-Goals

All ten locked decisions in [2026-12-20-runtime-performance-engineering.md §2](2026-12-20-runtime-performance-engineering.md) govern every phase without exception. In addition, these execution rules are locked for `P01`–`P12`:

1. **Every phase leaves `main` shippable and green.**
   - No phase may merge with failing `npm run typecheck`, `npm run test:all`, or `DOCKER_BUILD=1 npm run build` (plus `npm run test:worker` on `P11`–`P12` and `npm run test:mobile` / `npm run test:first-paint` on `P06`–`P08`).
2. **Respect Stage B2 (`HD-048`/`HD-049`) boundaries, orientation docblocks & LOC ceilings.**
   - Layering: `src/types` → `src/shared` → `src/lib` (strictly relative imports inside `src/{types,shared,lib}`; `@/` imports in `src/{app,components,hooks}`; `components`/`hooks` never import `src/lib`).
   - Every new file created inside `components/{mobile,workspace,settings,admin}/`, `lib/{db/repo,core,jobs}/`, `hooks/`, or `shared/` **must** include an orientation docblock (`@module` + `OWNS:` / `DEBUG TRIAGE`).
   - Watch tight LOC ceilings before editing:
     - `src/lib/core/config.ts`: currently **`561 / 620` LOC** → put new stat-coalescing helpers in `src/lib/core/stat-cache.ts` (`P03`).
     - `src/lib/core/media-store.ts`: currently **`839 / 860` LOC** → `P05` removes post-write `fsp.stat` (net negative LOC), and `P12` places S3 `DeleteObjectsCommand` + bounded-concurrency batch helpers in `src/lib/core/media-batch.ts`.
     - `src/components/mobile/**`: **`<= 360` LOC** (`MobileStagePlate.tsx` is `319` LOC).
     - `src/components/settings/**` & `src/components/workspace/**`: **`<= 480` LOC** (`GatewayAndLocationSection.tsx` is `406` LOC).
     - `src/lib/jobs/**`: **`<= 860` LOC** (`external-reconciler.ts` is `769` LOC).
3. **Serialize edits on shared hub files across parallel worktrees.**
   - `tests/helpers/env.ts` (`clearHeimdallGlobals()`) is touched by `P01`, `P03`, `P09`, and `P10` (additive 1-line cache resets — trivial rebase, or merge sequentially).
   - `src/hooks/useClosetController.ts` and `src/hooks/useWorkspaceOrchestrator.ts` are touched by `P04` and `P07` → land `P04` before `P07` (or rebase `P07` onto `P04`).
   - `src/lib/core/media-store.ts` is touched by `P05` and `P12` → land `P05` before `P12`.
   - `src/components/today/LookDeckCycler.tsx` and `src/components/closet/Closet*Tab.tsx` are touched by `P06`, `P07`, and `P08` → run `P06 → P07 → P08` in order across frontend phases.
4. **`HD-043` (`M01`–`M03`, `M08`) coordination on `src/lib/styling/engine.ts`:**
   - If `HD-046` `P01`–`P02` lands **before** `HD-043` `M01`–`M03`: structure `SolveContext` with `nowMs: number | null` (default `Date.now()`, skipping recency math when `null`) and `prioritizeLookbooks: boolean` (default `!cfg.features.liveLookbookGeneration`), so `HD-043` `M02` simply wires `taste.recencyReferenceMs` and `taste.includeLookbookBonus` straight into `SolveContext`.
   - If `HD-043` `M01`–`M03` lands **first**: preserve the `{ model, taste, env }` context signature and `options.requiredGarmentId` pin narrowing inside `SolveContext`.

### Non-goals

- Do not bundle unrelated refactors, scoring-weight tweaks, or schema migrations into `P01`–`P12`.
- Never mutate live `./data/` or run remote-mutating infra targets (`make deploy`, `make r2-sync`, etc.).

---

## 3. Dependency Graph, Parallel Tracks & 12 Review Red Flags

### 3.1 Phase Dependency DAG

```mermaid
flowchart LR
  subgraph TrackA["Track A — 0-Diff Solver & Analytics"]
    P01["P01: Benchmark + SolveContext + Float64/Sparse Affinity + Pin/Veto Pruning"] --> P02["P02: Base-256/BigInt slotKey + 400-Bucket Lazy Drain"]
  end

  subgraph TrackB["Track B — Server Syscalls & Staged Mutations"]
    P03["P03: Secrets Cache + 250ms Stat Coalescing + Audit Cache + Admin Counts"] --> P04["P04: planPostMutationRefresh + staleSlices + Lazy Analytics + ?compact=1"]
  end

  subgraph TrackC["Track C — Media & DOM Waterfalls"]
    P05["P05: /api/media Stat-First 304 + 3-Arg Zero-Copy + ?v= immutable"]
    P06["P06: Rank-1 LCP (Desktop+Mobile) + 47 img Hygiene + Fold Deferral + Windowed Deck Pills"]
  end

  subgraph TrackD["Track D — React Isolation & Bundles"]
    P07["P07: Poll Digest + Memo Boundaries + Single-Render Deck + Debounced Search/Sliders"] --> P08["P08: Lightbox Dedupe Ratchet + Dynamic Closet Tabs + createImageBitmap + GPU CSS"]
  end

  subgraph TrackE["Track E — Queue Dormancy & Async Logs"]
    P09["P09: Read-Only Wake Probe + 0-Query Idle jobs.db + Slim /api/jobs + Spool Counter"]
    P10["P10: Async WriteStream Logger + Keep-Alive OpenSearch + Reverse 64KB Log Reader"]
  end

  subgraph TrackF["Track F — Python CV & Node Streaming"]
    P11["P11: ORT kSameAsRequested + malloc_trim + Safe Framing + float32 LUT & NumPy KMeans++"] --> P12["P12: fs.openAsBlob Multipart + Parallel R2/Batch Delete + O(1) Draft SQL + Docs"]
  end

  P04 -. "shared hooks (orchestrator/closet)" .-> P07
  P06 -. "shared UI files" .-> P07
  P05 -. "media-store.ts" .-> P12
```

### 3.2 Recommended Execution Schedule

- **Single-agent sequential order (highest user-perceived ROI first):**
  `P01 → P02 → P03 → P04 → P05 → P06 → P07 → P08 → P09 → P10 → P11 → P12`
- **Multi-worktree parallel waves (`HD-044`):**
  - **Wave 1 (6 independent branches from baseline):** `P01`, `P03`, `P05`, `P06`, `P09`, `P11`
  - **Wave 2 (after Wave 1 merges):** `P02`, `P04`, `P10`, `P12`
  - **Wave 3 (after `P04` + `P06` merge):** `P07` → `P08`

### 3.3 The 12 Code-Review Red Flags (Reject Immediately If Present)

| # | Red Flag in Diff | Why It Breaks Heimdall | Required Implementation |
| :---: | :--- | :--- | :--- |
| **1** | `shoeIdx << 40` or `trIdx << 32` on a JS `Number` | JS `<<` truncates shift operands to `Int32` (`40 & 31 = 8`), colliding with `midIdx`! | Base-256 multiplication (`* 4294967296`, `* 1099511627776`) for `M < 255`; `BigInt` (`<< 48n`, `16 bits/slot`) for `M >= 255`. |
| **2** | `new Float32Array(...)` for `affMatrix` | `float32` `0.35 → 0.349999994` flips `Math.round(tasteScore * 10) / 10` at `X.05` midpoints, breaking `0-diff` parity! | Always use `Float64Array` for affinity values and sum in canonical garment index order. |
| **3** | 1-arg `new Uint8Array(obj.buffer)` or 1-arg `new Uint8Array(obj.buffer.buffer)` | First copies every byte; second leaks neighboring `8 KB` Node slab pool memory! | Always use 3-arg `new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)`. |
| **4** | `Cache-Control: public, immutable` on `/api/media/*` | Leaks private tenant photos into shared CDN/proxy caches! | Must remain **`private`** (`private, max-age=31536000, immutable` + `Vary: Cookie` + `nosniff` + `CSP: sandbox`). |
| **5** | Module-level `Map` cache not on `globalThis` / missing from `clearHeimdallGlobals()` | Leaks stale state across `node:test` isolated workspaces and Next.js hot reloads. | Store on `globalThis.__heimdall*` and clear inside `clearHeimdallGlobals()` (`tests/helpers/env.ts`). |
| **6** | Unconditional `250 ms` stat skip during `NODE_TEST_CONTEXT` or missing write-through invalidation | Breaks raw `fs.writeFileSync` + `fs.utimesSync` reload assertions in `config.test.ts:189` and `db.test.ts:243`! | Default TTL to `0` under `NODE_TEST_CONTEXT` unless `HEIMDALL_STAT_TTL_MS` is set, **and** invalidate synchronously on every `save*`/seed write. |
| **7** | Conditional unmount `{open && children}` inside `FoldRegion` to stop fetches | Breaks `HD-042` mounted stateful-work invariant and fails `design-system.test.ts`! | Keep `FoldRegion` `hidden={!open}` + `inert`; pass `isOpen` to set `includePreview: false` + `loading="lazy"`. |
| **8** | Adding `transition-*`, `duration-*`, `rounded-*` (other than `rounded-none`), or `backdrop-blur*` | Violates `docs/DESIGN_SYSTEM.md` (`0px` radius, `0ms` snap) and fails `design-system.test.ts`. | Discrete `steps(8, end)` keyframes only; zero eased transitions. |
| **9** | Missing orientation docblock or exceeding per-zone LOC ceiling (`config.ts > 620`, `media-store.ts > 860`, `mobile/** > 360`) | Fails `tests/invariants/architecture-boundaries.test.ts`! | Extract focused sibling modules (`stat-cache.ts`, `media-batch.ts`) with `@module` + `OWNS:` + `DEBUG TRIAGE` docblocks. |
| **10** | `BEGIN IMMEDIATE` inside the idle `jobs.db` wake probe | Acquires an exclusive SQLite WAL write lock on every check even when no work is due! | Wake probe must be a bare read-only `SELECT`; `BEGIN IMMEDIATE` runs only inside `claimNextJobForPool` when `due_queued > 0`. |
| **11** | Raw `line.includes(userId)` log pre-filter without post-`JSON.parse` `entry.userId === userId` check (or missing `await flushLocalLogger()`) | Substring match inside another JSON field could leak cross-tenant logs; un-flushed `WriteStream` hides recent logs! | `await flushLocalLogger()` at `readLocalLogs()` entry and always enforce `parsed.userId === userId` after `JSON.parse`. |
| **12** | Bare `ctypes.CDLL("libc.so.6").malloc_trim(0)` without `try/except` | Crashes `pytest` on macOS (`libc.so.6` does not exist on Darwin)! | Wrap in a helper catching `(OSError, AttributeError)`. |

---

## 4. Phase-by-Phase Specifications (`P01`–`P12`)

---

### `P01` — Benchmark Harness, `SolveContext`, `Float64Array`/Sparse Affinity & `lockedIds`/Veto Pruning *(Implemented in working tree)*

- **Goal:** Establish a deterministic offline benchmark + `0-diff` parity harness, precompute per-solve garment/taste/archive state once, replace string-keyed pairwise affinity lookups with L1/L2-resident typed arrays (including `M > 256` sparse scaling), prune outer loops via `lockedIds` and hoisted vetoes, and harden `analyticsCache` on `globalThis`.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049`).
- **Parallelizable with:** `P03`, `P05`, `P06`, `P09`, `P10`, `P11`.
- **Closes / mitigates:** `[M-11]`, first half of `[H-16]`.
- **Files:**
  - *Create:* `scripts/verify/perf-benchmark.mjs`
  - *Modify:* `src/lib/styling/engine.ts`, `src/lib/styling/taste-calibrator.ts`, `src/lib/actions/wardrobe.ts`, `tests/helpers/env.ts`
  - *Create:* `tests/lib/styling/engine-perf-parity.test.ts`
- **Scope & Exact Mechanics:**
  1. **`scripts/verify/perf-benchmark.mjs`:** Offline benchmark using an isolated temp `HEIMDALL_DATA_DIR` (`fs.mkdtempSync`), seeded deterministically (`mulberry32`) with a realistic `133`-garment / `167`-lookbook / `24`-archive / `104`-affinity wardrobe. Measures `generateRankedOutfits` across all 5 `DayMode`s, `solveFiveDayWeek`, `buildStarterTriptychPreview`, and `analyzeClosetUtilizationAndOrphans`, and supports `--capture <file>` / `--compare <file>` for JSON `0-diff` verification without touching `./data/`.
  2. **Cached `ArchiveTasteSignals` (`taste-calibrator.ts`, `tests/helpers/env.ts`):** Cache `buildArchiveTasteSignals` on `globalThis.__heimdallArchiveSignalsCache` keyed by `${getDataDir()}|${getDbRevision()}` (LRU cap `16`, cleared in `clearHeimdallGlobals()`).
  3. **`SolveContext` & `GarmentSolveMeta` (`engine.ts`):**
     - Capture `nowMs: number | null = Date.now()` once at `generateRankedOutfits()` entry (keeping `scoreOutfitCandidate()` exported and backward-compatible).
     - Resolve `cfg`, `pack`, `lane`, effective lane taste scalars, `shortCity`, `targetTemp`, `idealWarmth`, `activeRainRisk`, and `blockSuedeInRain` once per solve.
     - Index active candidate garments `0..M-1` sorted by `g.id` ascending; precompute `isPat: Uint8Array`, `patScore: Float64Array`, `isAccent: Uint8Array`, `hasRichTex: Uint8Array`, and `daysSinceWorn: Float64Array` (`Date.parse(g.lastWornAt)` parsed once per garment).
     - **Adaptive Pairwise Affinity Lookup:**
       - When `M <= 256`: allocate `affMatrix = new Float64Array(M * M)` (`<= 512 KB`). Hoist upper-triangle partial sums (`top+mid`, `top+blz`, `top+out`, `mid+blz`, `mid+out`, `blz+out` at `(top, lc)` level; `+ tr` terms at `(top, lc, tr)` level) so the innermost `shoe` loop only adds `shoe` affinity terms.
       - When `M > 256`: allocate `hasAff = new Uint8Array(M)` + power-of-two open-addressing table (`keys: Int32Array(cap)` storing `((lo << 16) | hi) + 1`, `vals: Float64Array(cap)`), skipping probes completely whenever `(hasAff[a] & hasAff[b]) === 0`.
  4. **Up-Front `lockedIds` Domain Narrowing & Outer-Loop Veto Hoisting (`engine.ts`):**
     - Narrow `topCandidates`, `trCandidates`, `dressCandidates`, `shoeCandidates`, `layerCombos`, and `onePieceLayers` before loop entry based on `lockedSet` category capabilities (preserving Pass-2 `allowPinFallback = true` retry when Pass-1 yields `< limit`).
     - Pre-filter `shoeCandidates` (rain suede veto), `trCandidates` (mode/temp vetoes), `(top, lc)` upper-body combos (sleeve gate, upper pattern clashes, sporty-outer-over-dress-shirt, plum/green/pink blazer clashes, `evening_drinks` upper blocks, non-weekend casual-top-without-layer, `joggers_shorts` blazer/outer guard), and `(top, lc, tr)` combos (upper×trouser pattern clash, plum+green, `evaluateTonalColumnRule`, `isMismatchedSuitTrousersVeto`, `passesDelicateHemRainGate`) before entering `shoeCandidates`.
  5. **`analyticsCache` Hardening (`src/lib/actions/wardrobe.ts`, `[M-11]`):** Store `globalThis.__heimdallAnalyticsCache` + `__heimdallAnalyticsInflight` keyed by `${auth.user.id}|${rev}|${buildTasteKey(cfg)}|${archivedFilter.hashes.size}`, cleared in `clearHeimdallGlobals()`.
- **Verification:**
  - `node scripts/verify/perf-benchmark.mjs --capture /tmp/hd046-p01-pre.json` (before `engine.ts` edits) and `--compare /tmp/hd046-p01-pre.json` (after) → **`0` diffs**.
  - `npm test -- tests/lib/styling/engine-perf-parity.test.ts` (asserts `0-diff` across 5 modes, 3 style packs, rain/dry/warm, `lockedIds` + Pass-2 fallback, `M <= 256` dense vs forced `M > 256` sparse table equivalence, and `analyticsCache` taste/archive invalidation).
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P02` — Base-256/`BigInt` $O(1)$ Lookbook Index & 400-Bucket Mixed-Radix Lazy Drain *(Implemented in working tree)*

- **Goal:** Eliminate eager per-survivor SHA-1 (`170 ms`), `.sort().join("+")` lookbook/twin strings, `165k–230k` `ScoredOutfit` + prose allocations, and the `4.1M`-comparison full sort, bringing single-mode solves `< 45 ms`, `solveFiveDayWeek` `< 150 ms`, and cold `closet_analytics` `< 450 ms` with strict `0-diff` parity.
- **Depends on:** `P01`.
- **Parallelizable with:** `P03`–`P12`.
- **Closes / mitigates:** `[H-16]`.
- **Files:**
  - *Modify:* `src/lib/styling/engine.ts`, `tests/lib/styling/engine-perf-parity.test.ts`, `scripts/verify/perf-benchmark.mjs`
- **Scope & Exact Mechanics:**
  1. **6-Slot Positional Integer `slotKey` (`engine.ts`):**
     - For `M < 255` (`255` = empty-slot sentinel): pack `(topIdx, midIdx, blzIdx, outIdx, trIdx, shoeIdx)` via base-256 multiplication (`top + mid * 256 + blz * 65536 + out * 16777216 + tr * 4294967296 + shoe * 1099511627776` — exact `48`-bit IEEE-754 integer `< 2^53`).
     - For `M >= 255` (`0xFFFFn` = empty-slot sentinel): pack `16` bits per slot into a `96`-bit `BigInt` (`BigInt(top) | (BigInt(mid) << 16n) | (BigInt(blz) << 32n) | (BigInt(out) << 48n) | (BigInt(tr) << 64n) | (BigInt(shoe) << 80n)`).
  2. **$O(1)$ Lookbook & Twin Equivalence Index (`engine.ts`):**
     - Precompute `twinOf: Uint16Array(M)` (mapping each garment to the lowest garment index in its `twinGroup`, or itself) and `inAnyLookbookTwin: Uint8Array(M)`.
     - Index `LookbookEntry[]` into `bySlotKey`, `byExactIntKey`, and `byTwinIntKey`.
     - Step 1 records evaluated `slotKey`s in `seenStep1SlotKeys`; Step 2/3 skips `seenStep1SlotKeys.has(slotKey)` in $O(1)$ without SHA-1, and skips lookbook lookup completely whenever any active slot has `inAnyLookbookTwin[idx] === 0`.
  3. **Inline Scalar Post-Veto Features & 400-Bucket Mixed-Radix Lazy Drain (`engine.ts`):**
     - Compute `avgFormality`, `minF`, `maxF`, `colorBoldness`, `patternIntensity`, `rolePairPenalties`, and numeric score breakdowns inline using scalar locals after hard vetoes pass — **zero** `allPieces`, `rolePairKeys`, `whyItWorks`, or `cautions` arrays allocated during candidate scanning.
     - Push compact survivor records into `buckets[bucketIdx]` where `bucketIdx = hasLbPrioritized * 200 + totalScore * 2 + isExactLb` (`0..399`).
     - Drain `bucketIdx` from `399` down to `0` until `diverse.length >= limit`:
       - Compute `signatureHash` only for candidates in visited buckets; apply `excludeHashes` and `archivedFilter` (`hashes` + `twinKeys`).
       - Sort **only that bucket** by `compareSignatureHashAsc`.
       - Apply the exact `usedLookbooks` + `usedTopTr` diversity filter, and call the prose builder (`whyItWorks`, `cautions`, `semanticKey`) **only** for the `<= limit` winning `ScoredOutfit`s!
       - When `options.inspectHash` is supplied (`resolveFocusedOutfit`), count higher-bucket survivors via `bucket.length` (post-archive/exclude filtering in the target bucket) so `totalScoredRank` and `reason` (`in_board` | `diversity_skipped` | `outside_top_limit`) match 100%.
- **Verification:**
  - `node scripts/verify/perf-benchmark.mjs --compare /tmp/hd046-p01-pre.json` → **`0` diffs**, single-mode solve **`< 45 ms`** across all 5 modes, `solveFiveDayWeek` **`< 150 ms`**, `analyzeClosetUtilizationAndOrphans` **`< 450 ms`**.
  - When live-shaped `./data/` exists locally: `node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity-pre.json` → **`0` diffs**.
  - Expand `tests/lib/styling/engine-perf-parity.test.ts` to test `M >= 260` `BigInt` `slotKey` path, `liveLookbookGeneration: true | false`, `archivedFilter` twin suppression, and `inspectHash` across all 3 diagnostic outcomes.
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P03` — Sync FS `stat` Coalescing, Cached Calibration Audits & Lightweight `/api/admin` *(Implemented in working tree)*

- **Goal:** Eliminate the `1,748` sync filesystem syscalls on warm `/api/state?view=full`, cache `secrets.local.json` + `secretSig` by `mtimeMs`, add test-safe `250 ms` monotonic `stat` coalescing with synchronous write-through invalidation, and remove full-table JSON deserialization from `GET /api/admin`.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049`).
- **Parallelizable with:** `P01`–`P02`, `P05`–`P12`.
- **Closes / mitigates:** `[M-03]`.
- **Files:**
  - *Create:* `src/lib/core/stat-cache.ts` *(with orientation docblock; keeps `config.ts` well below its `620` LOC ceiling)*
  - *Modify:* `src/lib/core/config.ts` (`561/620` LOC), `src/lib/db/context.ts`, `src/lib/db/seed.ts`, `src/lib/db/repo/{garments,lookbooks,archives,calibration}.ts`, `src/lib/db/index.ts`, `src/lib/styling/taste-calibrator.ts`, `src/app/api/state/route.ts`, `src/app/api/admin/route.ts`, `tests/helpers/env.ts`
  - *Create:* `tests/lib/core/config-stat-cache.test.ts`
  - *Modify:* `tests/api/admin.test.ts`
- **Scope & Exact Mechanics:**
  1. **`src/lib/core/stat-cache.ts` & `config.ts`:**
     - Export `resolveStatCoalesceTtlMs()`: if `process.env.HEIMDALL_STAT_TTL_MS` is set, return `Math.max(0, Number(process.env.HEIMDALL_STAT_TTL_MS))`; otherwise return `0` when `process.env.NODE_TEST_CONTEXT` is active and `250` in normal runtime.
     - Replace `fs.existsSync(p) + fs.statSync(p)` double syscalls with a single `statMtimeOrNull(p)` (`try { return fs.statSync(p).mtimeMs; } catch { return null; }`).
     - Cache `readJsonSecretsAt()` + SHA-256 `secretSig` on `globalThis.__heimdallSecretsCache` keyed by absolute path (`{ data, secretSig, mtimeMs, checkedAtMs }`), updated/invalidated synchronously inside `writeJsonSecretsAt()`.
     - Add `checkedAtMs` (`performance.now()`) stat-skip gating to `loadGlobalConfig`, `loadConfig`, `readJsonSecretsAt`, `isMultiUserInitialized` (`globalThis.__heimdallMultiUserInitCache`), and `ctx.lastSeedStatCheckMs` in `syncCatalogFromSeedIfChanged()` (`src/lib/db/seed.ts`), resetting `checkedAtMs` immediately on `saveGlobalConfig`, `saveConfig`, and every seed catalog write helper.
  2. **Cached Single-Pass Calibration/Formality Audits & `ArchivedFilter` (`taste-calibrator.ts`, `db/context.ts`, `db/repo/{archives,calibration}.ts`):**
     - Cache `ArchivedFilter` on `ctx.archivedFilterCache` (cleared in `invalidateContextCaches()`).
     - Track `ctx.calibrationRevision` (incremented on `saveTasteCalibration` / `rollbackTasteCalibration` in `db/repo/calibration.ts`) and cache `{ formalityAudit, calibrationOverview }` on `globalThis.__heimdallCalibrationViewCache` keyed by `${dataDir}|${getDbRevision()}|${getCalibrationRevision()}` (LRU max `16`), sharing **one** `buildLookbookStyleCandidates(garments, lookbooks, [])` call across both builders.
  3. **Warm `/api/state` Fast Path & Lightweight `GET /api/admin` (`state/route.ts`, `admin/route.ts`, `[M-03]`):**
     - On `/api/state` `view=today|board|week`, check `TODAY_SOLVE_CACHE` / `WEEK_PLAN_CACHE` using `(rev, cfgKey)` **before** loading `getPairwiseAffinityMap()` (caching `lookbooksCount` and `closetSummary` on `TodaySolve`).
     - Add `getGarmentCount()` / `getLookbookCount()` (`SELECT COUNT(*)`) in `db/repo/{garments,lookbooks}.ts` (re-exported via `db/index.ts`) and cache `getTenantStorageStats(slug)` for `60 s` on `globalThis.__heimdallTenantStorageCache` in `GET /api/admin`.
     - Register all new `globalThis.__heimdall*` caches in `clearHeimdallGlobals()` (`tests/helpers/env.ts`).
- **Verification:**
  - `npm test -- tests/lib/core/config.test.ts tests/lib/db/db.test.ts tests/lib/core/config-stat-cache.test.ts tests/api/admin.test.ts` (verifies `HEIMDALL_STAT_TTL_MS=250` achieves `0` `fs.statSync` calls on repeated reads inside `250 ms`, immediate write-through invalidation on `saveConfig`/`writeJsonSecretsAt`/lookbook commit, and full compatibility with raw `fs.writeFileSync` + `fs.utimesSync` tests).
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P04` — View-Scoped Mutation Refreshes, Lazy Desktop Analytics & Opt-In `?compact=1` Board *(Implemented in working tree)*

- **Goal:** Stop `postAction` from forcing `GET /api/state?view=full&includeWeek=1` (`~3.5–4.6 s`, `509 KB`) on every click, gate desktop `closet_analytics` lazily on the Analytics tab, and shrink `view=board` wire payloads from `341.6 KB` to `~55 KB` via opt-in `?compact=1`.
- **Depends on:** `P03` (recommended so active-slice refreshes also benefit from warm stat/solve fast paths).
- **Parallelizable with:** `P01`–`P02`, `P05`–`P06`, `P09`–`P12` *(serialize before `P07` on `useWorkspaceOrchestrator.ts` & `useClosetController.ts`)*.
- **Closes / mitigates:** `[M-24]` (eager analytics slice), partial `[H-24]`.
- **Files:**
  - *Modify:* `src/types/api.ts` (or `src/types/index.ts`), `src/shared/workspace-read-model.ts`, `src/app/api/state/route.ts`, `src/hooks/useWorkspaceData.ts`, `src/hooks/useWorkspaceOrchestrator.ts`, `src/components/closet/ClosetAndSimulator.tsx`
  - *Modify:* `tests/shared/workspace-read-model.test.ts`, `tests/api/state-views.test.ts`
- **Scope & Exact Mechanics:**
  1. **`planPostMutationRefresh()` & `staleSlices` (`src/shared/workspace-read-model.ts`, `useWorkspaceData.ts`, `useWorkspaceOrchestrator.ts`):**
     - Classify actions into:
       - **0-fetch response-patched actions** (`queue_bake_lookbook`, `remove_bake_queue_item`, `clear_bake_queue`, `update_archived_reason`, `dismiss_taste_calibrator_prompt`): patch `bakeQueue`, `archivedCombinations`, or `config` directly from the `POST /api/actions` JSON payload — **`0` `/api/state` requests**.
       - **Score/state-invalidating actions** (`wear_outfit`, `boost_outfit`, `skip_outfit`, `archive_combination`, `restore_archived_combination`, `thermal_feedback`, `submit_taste_calibration`, `reset_taste_calibration`, `update_config`, laundry/garment mutations) and mid-job `renderedCount` progress ticks (`useWorkspaceOrchestrator.ts`): mark non-active loaded slices (`board`, `week`, `full`) in `staleSlices`, and fetch **only** the slice needed by the currently visible surface (`today` on Top-5 / unexpanded mobile stage, `board` on Deck / expanded mobile stage, `week` on Week/Plan, `full` with `includeWeek=0` on Closet/Queues/Care/Settings).
     - When the user navigates to a tab whose slice is in `staleSlices`, `planWorkspaceRequests` triggers that slice fetch lazily and clears its stale bit.
  2. **Lazy Desktop `closet_analytics` (`ClosetAndSimulator.tsx`, `[M-24]`):**
     - Switch `useClosetController` invocation in `ClosetAndSimulator.tsx` from `analyticsMode: "eager"` to `analyticsMode: "lazy"` (matching `MobileClosetView.tsx`), so `POST /api/actions` `{ action: "closet_analytics" }` runs only when `closetSection === "analytics"` and suppresses duplicate re-fires while optimistic garment mutations are in flight.
  3. **Opt-In `?compact=1` Normalized Board Projection (`api/state/route.ts`, `useWorkspaceData.ts`):**
     - When `view=board&compact=1` is requested, serialize `{ garmentsById: Record<string, Garment>, todayOutfitsCompact: CompactScoredOutfit[] }` where each outfit's `slots` stores `{ baseTop: string | null, midLayer?: string | null, ... }` garment IDs instead of full `Garment` clones.
     - Keep default `GET /api/state?view=board` (without `compact=1`) returning full `todayOutfits: ScoredOutfit[]` so all existing API consumers and scripts stay 100% backward-compatible.
     - Hydrate `todayOutfitsCompact` inside `useWorkspaceData.ts` by binding `slots` references to shared `garmentsById[id]` instances.
- **Verification:**
  - `npm test -- tests/shared/workspace-read-model.test.ts tests/api/state-views.test.ts` (covers `planPostMutationRefresh` across all action types + tabs, `staleSlices` lazy reload on tab switch, `?compact=1` round-trip hydration equality vs non-compact `view=board` + payload byte reduction `> 75%`, and `401`/tenant isolation).
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P05` — `/api/media/[...slug]` Stat-First `304`, 3-Arg Zero-Copy `200` & `?v=` `immutable`

- **Goal:** Eliminate disk/R2 payload reads on `304 Not Modified`, eliminate per-request `Buffer` `memcpy` on `200 OK`, enable immutable private browser caching on versioned `?v=` media URLs, and remove redundant post-write `fsp.stat` syscalls in `MediaStore`.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049`).
- **Parallelizable with:** `P01`–`P04`, `P06`–`P11` *(serialize before `P12` on `media-store.ts`)*.
- **Files:**
  - *Modify:* `src/app/api/media/[...slug]/route.ts`, `src/lib/core/media-store.ts` (`839/860` LOC — keep `<= 860` LOC!), `tests/api/media.test.ts`
- **Scope & Exact Mechanics:**
  1. **Stat-First `If-None-Match` (`src/app/api/media/[...slug]/route.ts`):**
     - When `req.headers.get("if-none-match")` is present, call `const meta = await store.statObject(targetSlug, relPath)` **before** `store.getObject(...)`. If `!meta`, return `404`; if `ifNoneMatchMatches(inm, meta.etag)`, return `304` immediately with `ETag`, `Cache-Control`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` — **`0` payload bytes read from disk or R2**.
  2. **3-Arg Zero-Copy `Uint8Array` View on `200 OK`:**
     - Construct `const bodyView = new Uint8Array(obj.buffer.buffer, obj.buffer.byteOffset, obj.buffer.byteLength)` (see Red Flag #3: never 1-arg!).
  3. **Versioned `?v=` `private, immutable` Cache Header:**
     - Keep `reference/` strictly `Cache-Control: private, no-cache`.
     - For `garments/*` and `lookbooks/*`: when `req.nextUrl.searchParams.get("v")` is non-empty, emit `Cache-Control: private, max-age=31536000, immutable`; otherwise keep `private, max-age=604800, stale-while-revalidate=2592000`. Always preserve `Vary: Cookie`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
  4. **Eliminate Post-Write `fsp.stat` (`media-store.ts`):**
     - In `LocalDiskMediaStore.putObject` and `R2MediaStore.putObject`, compute weak ETag directly from `body.byteLength` and write timestamp (`Date.now()`) instead of running an extra `await fsp.stat(absPath)` right after rename.
- **Verification:**
  - `npm test -- tests/api/media.test.ts tests/lib/core/media-store.test.ts` (asserts `statObject` hit returns `304` with `getObject` spy count `=== 0`, sliced-`Buffer` `200` returns exact sub-slice bytes without leaking adjacent slab bytes, `?v=123` sets `private, max-age=31536000, immutable`, `reference/` stays `private, no-cache`, and `401`/`403` cross-tenant `?u=` isolation holds).
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P06` — Rank-1 LCP Priority (Desktop + Mobile), 47-Site `<img>` Hygiene, Folded Deferral, Pagination & Scrollport-Windowed Deck Pill `<img>`s

- **Goal:** Ensure LCP look `#1` never competes with `#2` on either desktop or `<768px` mobile, eliminate `10–25 MB` Deck filmstrip and `120`-image Enrichment decode bursts with **zero UI loss and zero new R2 thumbnail objects**, stop folded `[hidden]` `StarterTriptychPanel` network/solve work while preserving `HD-042`, and add intrinsic dimensions + lazy/async attributes across all `47` `<img>` sites.
- **Depends on:** Baseline (`f7ec279` + `HD-047`/`HD-048`/`HD-049`).
- **Parallelizable with:** `P01`–`P05`, `P09`–`P12` *(run before `P07`–`P08` on shared UI components)*.
- **Files:**
  - *Modify:* `src/components/today/{OutfitCard,LookDeckCycler}.tsx`, `src/components/mobile/today/stage/MobileStageSlide.tsx` (`181/360` LOC), `src/components/queues/{StarterTriptychPanel,QueuesHubView,ArchivedQueuePanel,CalibrationQueuePanel}.tsx`, `src/components/closet/{OnboardingEnrichmentView,ClosetCatalogTab,ClosetAnalyticsTab,ClosetSimulatorTab}.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/components/ui/JustRenderedView.tsx`, `src/components/taste/TasteCalibratorModal.tsx`, `src/components/mobile/**` (remaining `<img>` dimension hints; keep every file `<= 360` LOC)
- **Scope & Exact Mechanics:**
  1. **Strict Rank-1 LCP Hero Priority (`OutfitCard.tsx` & `MobileStageSlide.tsx`):**
     - `OutfitCard.tsx:134`: change `const eagerHero = rank <= 2;` → `const eagerHero = rank === 1;`, adding `fetchPriority={eagerHero ? "high" : undefined}` on `#1` and `loading="lazy" decoding="async"` on `#2..#5`.
     - `MobileStageSlide.tsx:109`: change `loading={sIdx <= 1 ? "eager" : "lazy"}` → `loading={sIdx === 0 ? "eager" : "lazy"}` (keeping `fetchPriority={sIdx === 0 ? "high" : undefined}`).
  2. **47-Site `<img>` Intrinsic Dimensions & Lazy/Async Sweep:**
     - Add intrinsic `width`/`height` attributes matching aspect frames (`800`×`960` garment cards/cutouts, `720`×`1280` / `756`×`1344` lookbooks) and `loading="lazy" decoding="async"` across all non-LCP `<img>` tags in desktop and mobile components (leaving CSS sizing classes intact).
  3. **Folded `StarterTriptychPanel` Deferral (`QueuesHubView.tsx`, `StarterTriptychPanel.tsx`):**
     - Pass `isOpen` from `QueuesHubView`'s `FoldRegion` state into `StarterTriptychPanel` (`default true` when rendered standalone/open in Bake or Onboarding). While `!isOpen`, fetch `/api/triptych?includePreview=0` (or defer preview until `isOpen` becomes `true`) and use `loading="lazy"` on panel `<img>`s — **never** unmount `FoldRegion` children (`HD-042` invariant).
  4. **`IntersectionObserver` (`24 + 24`) Pagination + `.closet-card-cv`:**
     - Paginate `OnboardingEnrichmentView` (`120` items → initial `24`, `+24` via sentinel `IntersectionObserver` + explicit `SHOW MORE` button fallback for keyboard/test users), `ArchivedQueuePanel`, and `QueuesHubView` Bake Queue cards, applying `.closet-card-cv` (`content-visibility: auto`).
  5. **Scrollport-Windowed `<img>` Pills with Offscreen Swatch Placeholders in `LookDeckCycler.tsx` *(Option C)*:**
     - Keep all 75 `<button>` pills mounted in `LookDeckCycler.tsx:513-563` so `pillRefs.current.get(activeIndex)?.scrollIntoView(...)` preserves exact `0 px`-shift geometry, and **keep real `20×24 px` (`w-5 h-6`) photo previews** on visible pills.
     - Attach a `filmstripRef` to the `overflow-x-auto` container and track intersecting pill indices via `IntersectionObserver` (`root: filmstripRef.current`, tight `rootMargin: "0px 96px 0px 96px"`), mounting `<img src={thumb} width={20} height={24} decoding="async" ... />` strictly when `visiblePillSet.has(idx) || Math.abs(idx - activeIndex) <= 6` (`~10–14` pills instead of Chromium's `35–75` native `loading="lazy"` margin).
     - When a pill is scrolled outside that window, render an exact-dimensions `w-5 h-6` 3-band deterministic garment `dominantHex` swatch placeholder (`top/dress`, `mid/blazer/outer`, `trousers/footwear`) so offscreen pills trigger **`0` network requests** and release decoded RGBA bitmaps while scrolled away (re-painting instantaneously from browser cache once `?v=` `private, immutable` from `P05` is cached).
- **Verification:**
  - `npm test -- tests/invariants/design-system.test.ts tests/invariants/architecture-boundaries.test.ts`
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`
  - `npm run test:first-paint && npm run test:mobile` (when browser harness is available locally).

---

### `P07` — React Render Isolation, Poll Digest & Debounced Search/Sliders (`[H-26]`)

- **Goal:** Stop 2 s idle job polls and lightbox state from re-rendering the workspace tree, eliminate `LookDeckCycler`'s double-render per card step, isolate list/tab re-renders with `React.memo`, debounce Closet URL `replaceState` search, and decouple slider drags / raw numeric inputs from instant network/disk mutations.
- **Depends on:** `P04` and `P06` (shared hooks & Today/Settings UI files).
- **Parallelizable with:** `P01`–`P03`, `P05`, `P09`–`P12`.
- **Closes / mitigates:** `[H-26]`.
- **Files:**
  - *Modify:* `src/shared/job-status.ts`, `src/hooks/{useJobsPoller,useTodayActions,useClosetController,useWorkspaceOrchestrator}.ts`, `src/components/ui/{ImageLightbox,image-lightbox-context}.tsx`, `src/components/laundry/LaundryHub.tsx`, `src/components/today/{OutfitCard,LookDeckCycler,DesktopTodayView}.tsx`, `src/components/mobile/today/sheets/MobileWeatherSheet.tsx` (`205/360` LOC), `src/components/settings/{TasteAndAuditSection,GatewayAndLocationSection}.tsx` (`328/480` & `406/480` LOC — keep `<= 480`!), `src/components/workspace/tabs/*TabPanel.tsx`
  - *Modify:* `tests/shared/job-status.test.ts` (or create if absent)
- **Scope & Exact Mechanics:**
  1. **Poll Digest & Context Memoization (`job-status.ts`, `useJobsPoller.ts`, `ImageLightbox.tsx`, `LaundryHub.tsx`):**
     - Add pure `computeJobsPollDigest(jobs, pools)` in `src/shared/job-status.ts` encoding `id:status:refundState:progressDone:progressTotal:updatedAtMs` + pool active/queued counts; in `useJobsPoller.ts`, skip `setJobs`/`setPools` when the digest matches `lastDigestRef.current`, and wrap the context value in `useMemo`.
     - Remove unused `isOpen` from `ImageLightboxContextValue`, memoize `{ openLightbox, closeLightbox }` permanently in `ImageLightboxProvider`, and pass `openLightbox` down as a prop from `LaundryHub` into `GarmentCareRow` instead of calling `useContext` per row.
  2. **Single-Render `LookDeckCycler` & `React.memo` Boundaries:**
     - Remove `lookIndex` and `outfitHash` from `LookDeckCycler`'s `scopeKey` so stepping cards does not trigger a render-phase `setDeckAnchor` double-render; memoize `shortlistHashSet` (`Set<string>`) and stabilize `onDeckRouteChange` so `window` `keydown` does not re-bind every step.
     - Stabilize `useTodayActions` handlers via a latest-inputs ref + `useCallback`, memoize `bakeQueueHashSet` and `byId`, and wrap `OutfitCard`, Closet catalog cards, `GarmentCareRow`, and `workspace/tabs/*TabPanel` in `React.memo`.
  3. **Debounced Closet Search & Commit-On-Release Range/Numeric Controls (`[H-26]`):**
     - In `useClosetController.ts`, keep controlled search input in local `queryDraft` state, filter `garments` via `useDeferredValue(queryDraft)`, and debounce `navigate({ closetQuery }, { replace: true })` by `250 ms`.
     - In `TasteAndAuditSection.tsx`, `GatewayAndLocationSection.tsx`, `DesktopTodayView.tsx`, and `MobileWeatherSheet.tsx`, hold local draft values during range drags and raw string drafts (`""`, `"-"`, `"-1.5"`) for `officeTempC` / `thermalOffsetC`, committing `POST /api/actions` only on `onPointerUp`/`onKeyUp`/`onBlur` (with `300 ms` fallback debounce).
- **Verification:**
  - `npm test -- tests/shared/job-status.test.ts tests/invariants/design-system.test.ts tests/invariants/architecture-boundaries.test.ts`
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P08` — Client Image CPU (`createImageBitmap`), Lightbox Chunk Deduplication, Closet Code-Splitting & GPU Compositor CSS

- **Goal:** Eliminate all duplicated `ImageLightbox` + `DialogSurface` code across dynamic chunks (enforced by an architecture invariant test), dynamically code-split Closet sub-tabs (**−65% initial Closet JS**), move client upload image decode off the main thread, convert stepped loader animations to GPU compositor `transform`, and trim unused font/package weight.
- **Depends on:** `P07`.
- **Parallelizable with:** `P01`–`P05`, `P09`–`P12`.
- **Files:**
  - *Modify:* `src/components/ui/{ImageLightbox,image-lightbox-context,JustRenderedView}.tsx`, `src/components/today/LookDeckCycler.tsx`, `src/components/queues/{StarterTriptychPanel,ArchivedQueuePanel,QueuesHubView}.tsx`, `src/components/taste/TasteCalibratorModal.tsx`, `src/components/closet/{ClosetAndSimulator,ClosetCatalogTab,ClosetAnalyticsTab,ClosetSimulatorTab,ClosetUploaderTab,OnboardingEnrichmentView,extract-garment-profile}.tsx`, `src/styles/tokens.css`, `src/app/layout.tsx`, `next.config.mjs`, `package.json`, `tests/invariants/architecture-boundaries.test.ts`
- **Scope & Exact Mechanics:**
  1. **Unify All 11 Remaining `useImageLightbox` Imports + Boundary Ratchet:**
     - Move `LightboxImage` type re-export (if needed) to `src/components/ui/image-lightbox-context.ts`, switch all **11** remaining files (`JustRenderedView`, `LookDeckCycler`, `StarterTriptychPanel`, `ArchivedQueuePanel`, `QueuesHubView`, `TasteCalibratorModal`, `OnboardingEnrichmentView`, `ClosetAnalyticsTab`, `ClosetCatalogTab`, `ClosetSimulatorTab`, `ClosetUploaderTab`) from `@/components/ui/ImageLightbox` to `@/components/ui/image-lightbox-context`, delete `export { useImageLightbox }` from `ImageLightbox.tsx`, and add an assertion in `tests/invariants/architecture-boundaries.test.ts` that **only** `src/app/layout.tsx` imports `ImageLightbox.tsx`.
  2. **Dynamic Closet Sub-Tabs (`ClosetAndSimulator.tsx`):**
     - Load `ClosetAnalyticsTab`, `ClosetSimulatorTab`, and `ClosetUploaderTab` via direct-leaf `next/dynamic` imports (using `SliceFrameLoader` fallback) while keeping `ClosetCatalogTab` static for instant default Closet entry, and prune dead top-level imports in `Closet*Tab.tsx`.
  3. **Off-Thread `createImageBitmap` & `blob:` Previews (`extract-garment-profile.ts`, `ClosetSimulatorTab.tsx`):**
     - Use `await createImageBitmap(file, { resizeWidth, resizeHeight, resizeQuality: "medium" })` when available in `globalThis` (with `HTMLImageElement` fallback), add `{ includePreviewDataUrl?: boolean }` defaulting to `false` on single uploads (skipping synchronous `canvas.toDataURL("image/webp")`), and render Simulator previews via `URL.createObjectURL(file)` (`URL.revokeObjectURL` on cleanup) instead of round-tripping base64 through `/api/actions`.
  4. **GPU Compositor-Only `steps(8, end)` Keyframes & Build/Font Trim (`tokens.css`, `layout.tsx`, `next.config.mjs`, `package.json`):**
     - In `src/styles/tokens.css`, convert `heimdall-scan-step` from `top: 6% → 94%` (Layout+Paint) to `transform: translateY(...)` and `heimdall-sprocket-step` from `background-position` (Paint) to `transform: translateX(...)` on an `inset: 0; left: -16px` pseudo-element, keeping `steps(8, end)` and `0px`/`0ms` Graphic Realism geometry identical; add `isolation: isolate` on `.specimen-well` and `.closet-card-cv`.
     - Set `productionBrowserSourceMaps: process.env.HEIMDALL_SOURCE_MAPS === "1"` in `next.config.mjs`, remove unused `"lucide-react"` from `package.json`, and drop unused `Space+Grotesk:wght@600;700` from the Google Fonts `<link>` in `src/app/layout.tsx` (preserving `<link>`-only loading of `Barlow Condensed`, `IBM Plex Sans`, and `JetBrains Mono` per `AGENTS.md`).
- **Verification:**
  - `npm test -- tests/invariants/architecture-boundaries.test.ts tests/invariants/design-system.test.ts`
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build` (inspect `.next` build output to confirm Closet chunk reduction and zero `ImageLightbox` duplication across dynamic tab chunks).
  - `npm run test:mobile && npm run test:first-paint` (when browser harness is available locally).

---

### `P09` — Event-Driven `jobs.db` Idle Dormancy, Slim `/api/jobs` Projection & In-Memory Spool Counter

- **Goal:** Drop idle `jobs.db` polling from `5` `BEGIN IMMEDIATE` write-lock transactions/sec (`432,000/day`) + `10` sync `stat`/sec to **`0` queries/sec and `0` syscalls/sec at idle**, shrink 2 s `GET /api/jobs` poll SQL/JSON work by ~85%, and replace recursive synchronous spool-directory walks with an in-memory byte counter.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049` `src/lib/jobs/queue/*` split).
- **Parallelizable with:** `P01`–`P08`, `P10`–`P12`.
- **Files:**
  - *Modify:* `src/lib/jobs/queue/state.ts` (`514/860` LOC), `src/lib/jobs/queue/db.ts` (`199/860` LOC), `src/lib/jobs/queue/ticker.ts` (`192/860` LOC), `src/lib/jobs/queue/worker-loop.ts` (`636/860` LOC), `src/lib/jobs/queue/spool.ts` (`151/860` LOC), `src/lib/jobs/queue/index.ts` (`507/860` LOC), `src/app/api/jobs/route.ts`, `tests/helpers/env.ts`, `scripts/verify/job-queue.mjs`
  - *Create:* `tests/lib/jobs/job-queue-dormancy.test.ts`
- **Scope & Exact Mechanics:**
  1. **Cached `StatementSync` Handles & Read-Only Wake Probe (`queue/state.ts`, `queue/db.ts`, `queue/worker-loop.ts`):**
     - Cache prepared `StatementSync` handles on `JobQueueSingletonState` (cleared on `closeJobQueue()`).
     - Execute a single read-only probe query (zero `BEGIN IMMEDIATE`!) returning `{ due_queued, next_run_ms, running_cnt, next_poll_ms, pending_refunds }`:
       - Call `claimNextJobForPool(pool)` (`BEGIN IMMEDIATE`) **only** when `due_queued > 0` and pool slots are free.
       - Run `recoverStaleRunningJobs` only when `running_cnt > 0`, `reconcileDueExternalJobsOnce` only when `next_poll_ms !== null && next_poll_ms <= now`, and `settlePendingRefundsOnce` only when `pending_refunds > 0`.
  2. **True Idle Timer Dormancy & Instant Wake (`queue/ticker.ts`, `queue/index.ts`):**
     - When `due_queued === 0 && running_cnt === 0 && pending_refunds === 0 && state.inFlight.size === 0`, clear the `1,000 ms` `setInterval` (`state.tickerInterval = null`) and schedule at most one `.unref()`ed `setTimeout` (`state.nextWakeTimeout`) for `Math.max(10, earliestFutureMs - now)` when `next_run_ms` or `next_poll_ms` exists.
     - Call `wakeQueueTicker()` synchronously at the end of `enqueueJob`, `retryJob`, `cancelJob`, and pending-refund transitions, and clear `nextWakeTimeout` inside `shutdownJobScheduler()` / `closeJobQueue()`.
  3. **Slim Poll Projection & In-Memory Spool Bytes (`queue/db.ts`, `api/jobs/route.ts`, `queue/spool.ts`):**
     - Add `listPublicJobSummaries()` omitting `payload_json` and `checkpoint_json` from `SELECT` for `GET /api/jobs` (keeping full `getJobById` for `/api/jobs/[id]` and `/admin` detail views).
     - Track active spool byte totals on `globalThis.__heimdallSpoolBytesState` in `queue/spool.ts` (incremented on spool writes, decremented on cleanup, reconciled from disk at most once per `60 s`, cleared in `clearHeimdallGlobals()`).
- **Verification:**
  - `npm test -- tests/lib/jobs/job-queue-and-handlers.test.ts tests/lib/jobs/job-queue-dormancy.test.ts` (verifies `0` SQLite queries over a `2.5 s` idle window after queue drain, `< 30 ms` immediate wake on `enqueueJob`, accurate delayed `run_after_ms` + `waiting_external` `next_poll_at_ms` + `refund_state = 'pending'` timer wakeups, and `GET /api/jobs` contract compatibility).
  - `node scripts/verify/job-queue.mjs`
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P10` — Zero-Syscall Buffered JSONL Logger, Keep-Alive OpenSearch Agents & Reverse `64 KB` Log Reader (`[H-13]`)

- **Goal:** Eliminate the `12` synchronous VFS syscalls per log event, reuse persistent `keepAlive` OpenSearch sockets, and replace the synchronous `140 MB` full-history `readLocalLogs` slurp (`300–900 ms` freeze) with a `< 15 ms` async reverse-`64 KB`-chunk reader and streaming downloads.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049`).
- **Parallelizable with:** `P01`–`P09`, `P11`–`P12`.
- **Closes / mitigates:** `[H-13]`.
- **Files:**
  - *Modify:* `src/lib/observability/logger.ts` (`379` LOC), `src/lib/observability/opensearch-sink.ts` (`680` LOC), `src/app/api/logs/route.ts`, `tests/helpers/env.ts`
  - *Create:* `tests/lib/observability/logger-async.test.ts`
  - *Modify:* `tests/lib/observability/logger-and-opensearch.test.ts`, `tests/api/logs.test.ts` (or matching API log suite)
- **Scope & Exact Mechanics:**
  1. **Buffered `fs.WriteStream` Logger & Fast Sanitizer (`src/lib/observability/logger.ts`):**
     - Manage `globalThis.__heimdallLogWriter` (`{ stream, dateStr, logDir, bytesWritten, pendingDrain }`), rotating automatically on UTC date change and enforcing the `10 MB` daily cap via `bytesWritten` in memory (`0` sync VFS syscalls on hot `logEvent()` calls).
     - Export `flushLocalLogger(): Promise<void>` (waiting for pending stream writes to flush to OS fd) and `closeLocalLoggerSync()` (registered in `clearHeimdallGlobals()`).
     - Generate monotonic `evt_<bootHex>_<seq36>` IDs instead of per-line `crypto.randomBytes`, and optimize `sanitizeForLog`: handle `value.startsWith("data:image/")` via O(1) string index/length arithmetic instead of multi-MB regex capture groups, and skip secret regex checks when `value.length < 15`.
  2. **Keep-Alive OpenSearch HTTP(S) Agents (`src/lib/observability/opensearch-sink.ts`):**
     - Cache persistent `http.Agent` and `https.Agent` (`keepAlive: true, maxSockets: 8`, keyed by `insecureSkipVerify`, destroyed in `clearHeimdallGlobals()`) instead of allocating a new `Agent` + TLS handshake per `_bulk` flush, and drain queued docs with bulk `splice` instead of repeated `Array.shift()`.
  3. **Async Reverse-`64 KB`-Chunk `readLocalLogs` & Streaming `?download=1` (`logger.ts`, `api/logs/route.ts`, `[H-13]`):**
     - `await flushLocalLogger()` at the very start of `readLocalLogs()` so buffered lines are immediately visible.
     - Compute 24h KPIs (`errors24h`, `rendersToday`, `bridgeJobs24h`, `p95RenderMs`) strictly from today's and yesterday's log files using direct ISO-8601 string comparison (`ts >= cutoff24hIso`).
     - Scan log files newest-first in reverse `64 KB` buffers (`await fh.read(...)`): pre-filter raw lines by ASCII `userId` / `traceId` / case-folded `q` substring before `JSON.parse`, **always** enforce post-parse `parsed.userId === userId` authorization equality (Red Flag #11!), and stop reading older files once `limit` matching entries are collected.
     - Stream `GET /api/logs?download=1` via `Readable.toWeb(fs.createReadStream(filePath))` instead of `fs.readFileSync`.
- **Verification:**
  - `npm test -- tests/lib/observability/logger-and-opensearch.test.ts tests/lib/observability/logger-async.test.ts` (tests immediate `logInfo` → `readLocalLogs` visibility, multi-day reverse pagination stopping early without reading older files, `10 MB` cap enforcement, cross-tenant `userId` substring-spoof rejection where `message` contains another user's `usr_*` ID, and streaming download).
  - `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.

---

### `P11` — Python CV Sidecar: ONNX Arena/Thread Discipline, `malloc_trim(0)`, Safe Framing & `float32`/NumPy Vectorization (`[H-34]`)

- **Goal:** Pull `enrichment-worker` peak RSS `~500 MB` back from the `1,792 MB` Docker OOM cliff, return `300–700 MB` of freed ONNX `glibc` heap on idle unload, drop `scikit-learn` (`−80 MB` permanent RSS), close `[H-34]` tall-aspect & body-size memory hazards, and accelerate OKLab/matting/triptych math by `3–25×`.
- **Depends on:** Baseline (`f7ec279` + `HD-048`/`HD-049`).
- **Parallelizable with:** `P01`–`P10`.
- **Closes / mitigates:** `[H-34]`.
- **Files:**
  - *Modify:* `services/enrichment-worker/requirements.txt`, `services/enrichment-worker/app.py`, `services/enrichment-worker/worker/{onnx_manager,color,segment,imaging,triptych}.py`, `services/enrichment-worker/tests/test_worker.py`
- **Scope & Exact Mechanics:**
  1. **Explicit ORT `SessionOptions` & Cross-Platform `malloc_trim(0)` (`worker/onnx_manager.py`):**
     - Pass `ort.SessionOptions` (`intra_op_num_threads = max(1, int(os.getenv("ORT_INTRA_OP_NUM_THREADS", "2")))`, `inter_op_num_threads = 1`, `ORT_SEQUENTIAL`, `ORT_ENABLE_ALL`, `add_session_config_entry("session.intra_op.allow_spinning", "0")`) and `providers=[("CPUExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"})]` into `rembg.new_session`.
     - Add `_trim_native_heap()` calling `ctypes.CDLL("libc.so.6").malloc_trim(0)` inside `try / except (OSError, AttributeError): pass` after `gc.collect()` in `unload()` and `reap_if_idle()`.
  2. **ASGI Body Cap, Semaphore-First Upload Streaming & Safe Framing (`app.py`, `worker/triptych.py`, `[H-34]`):**
     - Add ASGI middleware rejecting requests exceeding `MAX_BODY_BYTES` (default `320 MB` batch / `32 MB` single) with HTTP `413` before buffering JSON or multipart bodies.
     - In `/normalize-batch`, acquire `async with _get_compute_semaphore():` **before** iterating `files`, reading/normalizing/closing **one** `UploadFile` at a time (`await up.read()` → normalize → `await up.close()`) instead of building a `300 MB` `raw_items` list in RAM; `del body, b64` before `await` on JSON fallback routes.
     - In `_frame_portrait_panel` (`triptych.py`), downscale oversized tall/wide panels proportionally toward target dimensions **before** allocating horizontal/vertical `9:16` padding buffers (preventing `200 × 40,000` pad-before-resize multi-GB allocations).
  3. **`1 KB` `float32` `_SRGB_TO_LIN_LUT`, 2D Squared-Distance Matte & Pure-NumPy K-Means++ (`worker/color.py`, `requirements.txt`):**
     - Precompute 256-entry `float32` `_SRGB_TO_LIN_LUT` at import time and compute `rgb_array_to_oklab` via `_SRGB_TO_LIN_LUT[rgb_u8] @ _M1_T` → in-place `np.cbrt(..., out=lms)` → `lms @ _M2_T`.
     - Replace `(H*W, n_bg, 3)` `float64` broadcast norm in border matting with a 2D `float32` squared-distance loop (`min_d2 > thresh * thresh`), and replace `np.isin(labeled, keep_labels)` loops with `keep_lut[labeled]`.
     - Implement deterministic pure-NumPy `float32` K-Means++ (`k <= 3, n_init = 5, max_iter = 30, tol = 1e-4, rng = np.random.default_rng(42)`) and remove `scikit-learn` from `services/enrichment-worker/requirements.txt`.
  4. **Zero-Redundancy Image Passes (`worker/{segment,imaging,triptych}.py`):**
     - Use `rembg.remove(rgb, session=session, only_mask=True)` + `np.asarray(rgba)[..., 3]`; generate contact-sheet cell thumbnails directly from decoded `rgb` inside `normalize_image_bytes` (eliminating 60× WebP re-decodes in `build_contact_sheets`); accept `include_card: bool = True` (`includeCard` form/JSON field) in `segment_and_extract_oklch` so `rotation_cw % 360 == 0` skips re-encoding `card_webp_b64`.
     - In `triptych.py`, resize recipe tiles with `LANCZOS` once directly to `(cell_w, img_box_h)` and compute `_compute_panel_qa` + framing luma from one `uint8` `np.bincount(gray_u8.ravel(), minlength=256)` pass.
- **Verification:**
  - `npm run test:worker` (`DISABLE_ONNX=1 pytest` covering `_SRGB_TO_LIN_LUT` accuracy `< 1e-5` vs `float64` formula, deterministic NumPy K-Means++ swatch parity, `include_card=False` omitting card re-encode, `200 × 12,000` tall-panel framing `< 50 MB` allocation `[H-34]`, ASGI `413` oversized body rejection, multipart + JSON endpoint compatibility, and `_trim_native_heap()` macOS safety).
  - Verify `grep -i scikit-learn services/enrichment-worker/requirements.txt` returns nothing.

---

### `P12` — Zero-Copy Node↔Worker Streaming (`fs.openAsBlob`), Bounded-Concurrent R2 / Batch Delete, $O(1)$ Draft SQL & Final Docs Sync

- **Goal:** Drop Node batch-upload heap spikes from `600 MB` to `< 4 MB`, switch `/segment-and-oklch` & `/slice-triptych` client calls from Base64 JSON to binary multipart, eliminate `120` redundant R2 staging uploads + double triptych `compose` reads + `3,540` wasted SQLite draft row writes per 60-item batch, and synchronize shipped architecture/design/VPS docs.
- **Depends on:** `P05` (shared `media-store.ts`) and `P11` (`includeCard` worker parameter).
- **Parallelizable with:** `P01`–`P04`, `P06`–`P10`.
- **Files:**
  - *Create:* `src/lib/core/media-batch.ts` *(with orientation docblock; keeps `media-store.ts <= 860` LOC)*
  - *Modify:* `src/lib/core/media-store.ts` (`839/860` LOC), `src/lib/enrichment/{client,jobs,staging}.ts`, `src/app/api/enrichment/route.ts`, `src/lib/lookbook/{triptych-baker,generator}.ts`, `docs/{LOW_LEVEL_DESIGN,HIGH_LEVEL_DESIGN,DESIGN_SYSTEM,VPS_DEPLOYMENT,ROADMAP_AND_BACKLOG}.md`, `findings.md`
  - *Create:* `tests/lib/enrichment/enrichment-perf.test.ts`
  - *Modify:* `tests/lib/lookbook/lookbook-and-triptych.test.ts`
- **Scope & Exact Mechanics:**
  1. **Node 22 `fs.openAsBlob` & Binary Multipart (`enrichment/client.ts`, `enrichment/jobs.ts`, `api/enrichment/route.ts`):**
     - Write upload spool files asynchronously with `await fsp.writeFile(...)` in `src/app/api/enrichment/route.ts`.
     - Pass spooled file descriptors `{ absPath, filename, mimeType }` into `normalizeBatchWithWorker` and attach `await fs.openAsBlob(absPath, { type: mimeType })` directly to `FormData` (**`600 MB` double-buffered `readFileSync` + `Uint8Array` copy → `< 4 MB` streaming chunks**).
     - Switch `segmentAndOklchWithWorker` (passing `includeCard: String(rotationCw % 360 !== 0)`) and `sliceTriptychWithWorker` in `enrichment/client.ts` from Base64 JSON to `multipart/form-data` binary `Blob`s.
  2. **Eliminate Double Triptych Ref Downloads & Disk-Only Generator Reads (`triptych-baker.ts`, `generator.ts`):**
     - In `handleTriptychJob` (`triptych-baker.ts`), count unique garment IDs across the 3 panels **before** fetching bytes in `stage === "compose"`: when `direct_cards` mode applies (`<= 14` unique garments on `gemini-3*`), transition straight to `generate` with **`0` `compose` R2 reads**, and parallelize the 3 sliced panel `store.putObject` writes with `Promise.all`.
     - In `generator.ts:1381-1403`, replace `resolveLocalCachePath` + `fs.readFileSync` with `await Promise.all(... store.getObject(slug, rel))` so hot garment references hit the `128 MB` RAM LRU directly.
  3. **Deduplicated Staging Uploads, Bounded-Concurrent (`6`) MediaStore + `deleteObjectsBatch`, & $O(1)$ Single-Row Draft SQL (`core/{media-store,media-batch}.ts`, `enrichment/{jobs,staging}.ts`):**
     - In `normalizeAndStageBatch`, upload only the normalized staging `_card.webp` (pointing initial draft `cutoutRelPath` at `_card.webp` until segmentation runs: **−60 R2 `PutObject`s**); in `segmentBatchSlice`, skip re-uploading `_card.webp` when `rotationCw % 360 === 0` (**−60 R2 `PutObject`s**).
     - Add `mapWithConcurrency(items, 6, fn)` and `deleteObjectsBatch(slug, relPaths)` (`DeleteObjectsCommand` in chunks of `<= 1,000` keys for R2 + parallel `fsp.unlink` for local disk/cache) in `src/lib/core/media-batch.ts`, delegating from `MediaStore`.
     - Add `updateSingleDraftItemAtomic(jobId, itemId, mutator)` in `src/lib/enrichment/staging.ts` updating **only** `WHERE job_id = ? AND item_id = ?` inside `BEGIN IMMEDIATE ... COMMIT` (**`3,600 → 60` SQLite row writes** per 60-item batch, zero `getDbRevision()` bump per `AGENTS.md` §2).
  4. **Documentation & Tracker Closeout (`AGENTS.md` §5):**
     - Update `docs/LOW_LEVEL_DESIGN.md`, `docs/HIGH_LEVEL_DESIGN.md`, `docs/DESIGN_SYSTEM.md`, `docs/VPS_DEPLOYMENT.md`, `docs/ROADMAP_AND_BACKLOG.md`, [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md), this runbook, and local gitignored `findings.md` to reflect shipped behavior.
- **Verification:**
  - `npm test -- tests/lib/enrichment/enrichment-and-tagger.test.ts tests/lib/enrichment/enrichment-perf.test.ts tests/lib/lookbook/lookbook-and-triptych.test.ts` (asserts `fs.openAsBlob` multipart wire format, `direct_cards` `compose` `getObject` count `=== 0`, `60` fewer staging `putObject`s on normalize + `60` fewer on unrotated segment, single `DeleteObjectsCommand` batch delete, and `60` single-row SQLite `UPDATE`s instead of `3,600`).
  - Full closeout suite:
    ```bash
    npm run typecheck
    npm run test:all
    npm run test:worker
    DOCKER_BUILD=1 npm run build
    node scripts/verify/perf-benchmark.mjs
    node scripts/tools/generate-architecture-diagram.mjs --check
    ```

---

## 5. Ordered Execution Steps

Execute `P01` through `P12` in sequential single-PR slices (or along the 3 multi-worktree waves in §3.2), running the phase's verification commands and updating phase status in `docs/ROADMAP_AND_BACKLOG.md` as each slice merges.

---

## 6. Verification & Test Plan

Every phase enforces:
1. `npm run typecheck` (`tsc --noEmit`, covering `.tsx` UI files excluded from `tsconfig.test.json`),
2. `npm run test:all` (all `tests/**/*.test.ts` including `design-system.test.ts` and `architecture-boundaries.test.ts`, plus `scripts/verify/{style-packs,antigravity-security,job-queue}.mjs`),
3. `DOCKER_BUILD=1 npm run build` (standalone production bundle verification), and
4. Domain-specific gates (`perf-benchmark.mjs` & `parity.mjs` on `P01`–`P02`; `test:first-paint` & `test:mobile` on `P06`–`P08`; `test:worker` on `P11`–`P12`).

---

## 7. Required Doc Updates

Each phase updates only docs whose shipped contracts changed in that phase (finalized in `P12`):
- `P02` → `docs/LOW_LEVEL_DESIGN.md` (scoring engine internals: `Float64Array`/sparse affinity + 400-bucket mixed-radix lazy solver).
- `P03`–`P04` → `docs/LOW_LEVEL_DESIGN.md` & `docs/HIGH_LEVEL_DESIGN.md` (`250 ms` stat coalescing, `planPostMutationRefresh`, `?compact=1` `view=board`).
- `P05`, `P08` → `docs/LOW_LEVEL_DESIGN.md` & `docs/DESIGN_SYSTEM.md` (`/api/media` stat-first `304` + `?v=` `private, immutable`, compositor `transform` `steps(8, end)` loader keyframes).
- `P09`–`P10` → `docs/LOW_LEVEL_DESIGN.md` (idle `jobs.db` dormancy & async reverse-chunk JSONL reader).
- `P11`–`P12` → `docs/LOW_LEVEL_DESIGN.md`, `docs/HIGH_LEVEL_DESIGN.md`, `docs/VPS_DEPLOYMENT.md`, `docs/ROADMAP_AND_BACKLOG.md`, and local `findings.md`.

---

## 8. Open Questions

None — all design and sequencing decisions for `P01`–`P12` are locked.

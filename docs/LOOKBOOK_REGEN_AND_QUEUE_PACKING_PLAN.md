# Lookbook Regeneration, Provenance & Bake Queue Triptych Packing — Implementation Plan

**Status:** Implemented (committed across `9459d56`..`adfded6`)  
**Date:** `2026-12-17`  
**Repo Baseline:** `HEAD` `658cd9d` (`Docs: refresh README with dark-primary Graphic Realism UI and boot loader`) **plus** the uncommitted working tree currently on disk (`37` modified files). **Do not revert or discard the uncommitted working tree** — Part 1 builds directly on it.  
**Backlog IDs:** `HD-013` (Part 1, `P1`), `HD-030` (Part 2, `P2`); relates to `HD-025` & `HD-031`.  
**Related Follow-Up:** [plans/2026-12-18-outfit-ranking-stability-and-deep-linking.md](plans/2026-12-18-outfit-ranking-stability-and-deep-linking.md) (`HD-034` — deterministic tie-breaking and `signatureHash` deep linking so `[REGEN]` never jumps the active card).  
**Execution Order:** Complete and verify **Part 1** (`HD-013`) first so safe replacement, provenance metadata, and `[REGEN]` / delete controls are in place, then execute **Part 2** (`HD-030`) immediately afterward (`CLIProxyAPI` `2K` + `direct_cards` fidelity is already verified live).

---

## 1. Context, Locked Decisions & Current Baseline

### 1.1 Why This Work Exists

1. **Legacy low-res triptych artifacts in live state:** `9` starter `trip_*` lookbooks in `magio` (generated `2026-12-17T11:14Z`, prior to `HD-031`) were rendered with the old single `1920×1080` cutout contact sheet (`~189×227 px` per garment) and suffered severe garment color and design drift.
2. **No lookbook regeneration or deletion path:**
   - `OutfitRenderActions` (`src/components/today/OutfitRenderActions.tsx:39-41`) returns `null` whenever `outfit.lookbookImage` is truthy.
   - `OutfitCard` (`src/components/today/OutfitCard.tsx:175`) only exposes `RENDER 1:1 ->` when `outfit.lookbookMatchType === "semantic_twin"`.
   - `triptych-baker.ts` (`src/lib/lookbook/triptych-baker.ts:344`) skips outfits where `o.lookbookMatchType === "exact"`.
   - There is no `deleteLookbook` helper in `src/lib/db/index.ts` and no `delete_lookbook` or `regenerate: true` flow in `src/app/api/actions/route.ts`.
3. **Five structural traps block a naive "re-render button":**
   - **Trap 1 — Cross-prefix `id` shadowing (first-row-wins):** `lookbooks` keys primary `id` on prefix + hash (`live_<hash>`, `trip_<hash>`, `bake_<hash>`, `lb_*`, `nb*`). `getAllLookbooks()` (`src/lib/db/index.ts:716`) queries `SELECT * FROM lookbooks` with no `ORDER BY`, and `getLookbookIndex()` (`src/lib/styling/engine.ts:126-138`) keeps the *first* row seen per `signatureHash` or garment set. Re-rendering `trip_<hash>` as `live_<hash>` appends a second row behind `trip_<hash>`, so the UI keeps showing the old broken triptych slice.
   - **Trap 2 — `seed_catalog.json` resurrection and `created_at` wipe:** `syncCatalogFromSeedIfChanged()` (`src/lib/db/index.ts:397-401, 446-456`) runs `INSERT OR REPLACE` from `seed_catalog.json` whenever its `mtimeMs` changes, writing `now` into `created_at` for every row. Deleting or replacing only in SQLite is overwritten on restart/sync unless `seed_catalog.json` is atomically updated in lockstep (keeping `ctx.lastSeedMtimeMs` synced and preserving `createdAt` + `renderMeta`).
   - **Trap 3 — 7-day private HTTP cache on identical filenames:** `GET /api/media/[...slug]` (`src/app/api/media/[...slug]/route.ts:68, 81`) returns `Cache-Control: private, max-age=604800, stale-while-revalidate=2592000`. Rendering `live_<hash>.jpg` twice overwrites the same URL `/api/media/lookbooks/live_<hash>.jpg` while `<img src={outfit.lookbookImage}>` (`src/components/today/OutfitCard.tsx:240`) has no `?v=` cache buster.
   - **Trap 4 — No render provenance or silent downgrade detection:** The `lookbooks` schema (`src/lib/db/index.ts:172-180`) has no metadata column recording `provider`, `model`, `refMode`, `requestedImageSize`, `fellBackFromImageSize`, raw image dimensions (`rawWidth × rawHeight`), `backdropId`, or `degraded` flags (for example, catching if `CLIProxyAPI` silently ignores `imageSize: "2K"` and returns a `1K` triptych sheet).
   - **Trap 5 — Deterministic backdrop repeat + Antigravity stale drop:** `buildSingleLookbookPrompt()` (`src/lib/lookbook/prompts.ts:342`) hashes only `opts.signatureHash`, so a regen picks the exact same backdrop. Meanwhile `autoIngestCompletedFilesForJob()` (`src/lib/antigravity/bridge.ts:343`) skips any hash already in `lookbookHashes` and does not guard against an older `bake_<hash>.webp` file sitting on disk.

### 1.2 Already Present in the Uncommitted Working Tree (Top of `658cd9d`)

Verify and build directly on these uncommitted modules already present on disk:

- **Durable SQLite background job queue:** `src/lib/jobs/queue.ts`, `src/lib/jobs/handlers.ts`, `src/instrumentation.ts`, `src/app/api/jobs/`, `scripts/verify/job-queue.mjs`, plus `bake_queue` migrated from JSON to SQLite in `src/lib/lookbook/bake-queue.ts` and `src/lib/db/index.ts:233-242`.
  - Pool limits in `src/lib/core/config.ts:447-460` (`imgen_gateway: { maxGlobal: 2, maxPerTenant: 1 }`).
  - Partial unique index `idx_jobs_active_idem` on `jobs(user_slug, idempotency_key)` applies **only** to active statuses `('queued', 'running', 'waiting_external', 'paused')` (`src/lib/jobs/queue.ts:457-460`), so completed jobs do **not** block a later regeneration.
- **Unified lookbook prompts & rotating architectural backdrops (`HD-031`):**
  - `src/lib/lookbook/prompts.ts` (`BACKDROP_POOLS`, `TRIPTYCH_PANEL_POSES`, `GARMENT_FIDELITY_CLAUSE`, `FRAMING_AND_BACKGROUND_CLAUSE`, `selectBackdrop`, `resolveLighting`, `buildSingleLookbookPrompt`, `buildTriptychLookbookPrompt`).
  - `src/lib/styling/weather.ts` (`peekCachedTodayForecast` for damp-pavement nudge when safe).
  - `src/lib/lookbook/generator.ts` (`dispatchMultimodalImageRender` with `imageSize` retry at lines `782-835` and `937-971`; `generateLiveLookbookIfEnabled` with `opts?: { dayMode?: DayMode; excludeBackdropIds?: string[] }` at `1134-1145`).
  - `src/lib/lookbook/triptych-baker.ts` (`loadGarmentReferenceImage` card-first at `627`, `resolveMaxDirectTriptychRefs` at `662`, `refMode?: "direct_cards" | "panel_boards"`, 3 per-panel `2×ceil(N/2)` fallback boards via `services/enrichment-worker/`, `imageSize: "2K"` at `1385`).
  - `src/lib/core/config.ts:427, 438` & `infra/templates/global_config.prod.json:73`: `maxPromptLength` default bumped to `3000` *(operator note: live `data/system/global_config.json` still has `900`; never mutate `./data/` automatically from code or tests)*.
- **Native `node:test` harness (`HD-005`):** `scripts/tools/run-tests.mjs`, `tsconfig.test.json`, `package.json` (`npm test`, `npm run test:all`), `tests/` (including `tests/lib/lookbook-prompts.test.ts` and `tests/api/state-and-actions.test.ts`).

### 1.3 Locked Product & Engineering Decisions (Do Not Revisit)

1. **Zero new backdrop config fields or UI:** Keep reusing `userProfile.backdropSetting`.
2. **Simple, single-plane architectural backdrops:** Door panels, walls, stone steps, railings, plain frontages — no busy crowds or signage.
3. **Neutral, color-accurate lighting on garments:** Evening warmth belongs in background glow only; rotation stays occasion/outfit-first with subtle damp-pavement nudge only when cached weather reports rain risk and all slots are suede-free, non-warm-weather, and `rainSafe`.
4. **Keep `gemini-3.1-flash-image` as active default:** Do not hardcode `gemini-3-pro-image-preview` (`CLIProxyAPI` at `127.0.0.1:8317` currently exposes only `gemini-3.1-flash-image`; `3.1-flash` supports `2K`, `10` high-fidelity object slots vs `6`, and lower `2K` list pricing: ~\$0.101 vs ~\$0.134).
5. **Regenerations are always single `1:1` renders:** Never batch or pack a regeneration into a triptych. Regens consume 1 render credit via `tryReserveRenderCredit` and refund via `releaseReservedRenderCredit` (`src/lib/core/auth.ts:915, 990`) on upstream/validation failure.
6. **Manual `[REGEN]` and delete work on every exact lookbook:** Do not restrict controls only to `degraded: true` rows — the `9` legacy broken `trip_*` rows in `magio` have `render_meta_json = NULL` and must be regenerable right away.

### 1.4 Safe Replace-on-Commit Flow (Part 1)

```mermaid
flowchart TD
    A["User clicks REGEN on exact lookbook"] --> B["POST /api/actions direct_render_outfit with regenerate=true"]
    B --> C["Generate rotationSalt and exclude prior backdropId"]
    C --> D["Reserve 1 credit via tryReserveRenderCredit"]
    D --> E["Dispatch single render with fresh backdrop seed"]
    E -->|"Gateway or validation fails"| F["releaseReservedRenderCredit and keep existing row and file intact"]
    E -->|"Valid image buffer"| G["Parse raw dimensions and compute evaluateRenderDegradation"]
    G --> H["Put new object to MediaStore"]
    H --> I["BEGIN IMMEDIATE: delete superseded lookbooks, insert new row, dequeue bake_queue"]
    I --> J["Atomically update seed_catalog.json and invalidateContextCaches"]
    J --> K["Best-effort delete superseded unreferenced MediaStore objects"]
    K --> L["UI renders clean URL plus ?v=createdAtMs"]
```

---

## 2. Part 1 (Primary): Lookbook Regeneration, Safe Replacement, Cache-Busting & Provenance (`HD-013`)

### Step 1.1 — Schema, Domain Types & Seed Timestamp Preservation

- **Files:** `src/types/index.ts`, `src/lib/db/index.ts`
- **Details:**
  1. Add `LookbookRenderMeta` in `src/types/index.ts`:
     ```ts
     export interface LookbookRenderMeta {
       source: "live" | "triptych" | "antigravity" | "manual";
       provider?: ImageGenProvider;
       protocol?: string;
       model?: string;
       refMode?: "direct_cards" | "panel_boards" | "single_cards";
       requestedImageSize?: "1K" | "2K" | "4K";
       fellBackFromImageSize?: boolean;
       fellBackFromAspectRatio?: boolean;
       rawWidth?: number;
       rawHeight?: number;
       panelRawWidth?: number;
       panelRawHeight?: number;
       backdropId?: string;
       degraded?: boolean;
       degradedReasons?: string[];
     }
     ```
  2. Extend `ScoredOutfit` (`src/types/index.ts:702-703`) with optional:
     - `lookbookId?: string | null;`
     - `lookbookVersion?: string | null;`
     - `lookbookRenderMeta?: LookbookRenderMeta | null;`
  3. Extend `TasteCalibrationCandidate` (`src/types/index.ts:301-311`) with optional `createdAt?: string | null;` / `version?: string | null;` (and mirror on calibration duel history image fields if needed).
  4. In `src/lib/db/index.ts`:
     - Add idempotent `PRAGMA table_info(lookbooks)` migration adding `render_meta_json TEXT` alongside existing migrations around `src/lib/db/index.ts:244-254`.
     - Extend `LookbookEntry` (`src/lib/db/index.ts:704-711`) with `createdAt?: string | null;` and `renderMeta?: LookbookRenderMeta | null;`.
     - Update `getAllLookbooks()` (`src/lib/db/index.ts:713-726`) SQL to:
       `SELECT * FROM lookbooks ORDER BY created_at DESC, rowid DESC`
       and hydrate `createdAt: r.created_at ? String(r.created_at) : null` and `renderMeta: safeJsonParse<LookbookRenderMeta | null>(r.render_meta_json, null)`.
     - Fix `syncCatalogFromSeedIfChanged()` (`src/lib/db/index.ts:397-401, 446-456`): include `render_meta_json` in `INSERT OR REPLACE`, pass `lb.createdAt || now` (never clobber existing `createdAt` with `now`), and serialize `lb.renderMeta ? JSON.stringify(lb.renderMeta) : null`.

### Step 1.2 — Atomic Replace-on-Commit, Seed Sync & Delete Helpers

- **Files:** `src/lib/db/index.ts`, `src/lib/core/media-store.ts`, `src/lib/lookbook/generator.ts`
- **Details:**
  1. In `src/lib/db/index.ts`, add internal helpers:
     - `exactGarmentSetKey(garmentIds: string[]): string` — sorted unique trimmed IDs joined by `,` (never semantic twin canonicalization).
     - `syncLookbooksToSeedCatalog(ctx, opts: { upsert?: LookbookEntry[]; removeIds?: Set<string> }): void` — atomically rewrites `seed_catalog.json` via `${seedPath}.tmp.${crypto.randomBytes(4).toString("hex")}` + `fs.renameSync`, removes `removeIds`, upserts `upsert` (retaining `createdAt` and `renderMeta`), and sets `ctx.lastSeedMtimeMs = fs.statSync(seedPath).mtimeMs`. Reuse this helper in `appendLookbookToSeedCatalog` (`:754-782`), `commitLookbooksAndDequeueBatch` (`:784-855`), and `deleteLookbook`.
  2. Update `commitLookbooksAndDequeueBatch(entries, signatureHashesToDequeue, options?: { replaceMatching?: boolean })` (`src/lib/db/index.ts:784-855`) to return `{ supersededIds: string[]; supersededFilePaths: string[] }`:
     - Inside `BEGIN IMMEDIATE ... COMMIT`, when `options?.replaceMatching` is `true`, inspect existing rows in `lookbooks` for each `entry`:
       - Match `row.id === entry.id` (captures extension change on same ID, e.g., `.jpg` -> `.png`), **OR**
       - Match `row.id !== entry.id` where `(entry.signatureHash && row.signature_hash === entry.signatureHash)` **OR** `(!row.signature_hash && entry.garmentIds.length > 0 && exactGarmentSetKey(parsedRowGarmentIds) === exactGarmentSetKey(entry.garmentIds))`.
       - Delete superseded `row.id !== entry.id` rows before running `INSERT OR REPLACE` for `entry` (writing `entry.createdAt || nowIso` and `render_meta_json`).
     - Compute `supersededFilePaths`: unique prior `file_path` values from replaced/superseded rows that are **not** referenced by any remaining row in `lookbooks` after the commit.
     - Sync `seed_catalog.json` via `syncLookbooksToSeedCatalog` (removing `supersededIds`, upserting `entries`), then call `invalidateContextCaches(ctx)`.
  3. Update `saveLookbookEntry(entry, options?: { replaceMatching?: boolean })` (`src/lib/db/index.ts:728-743`) to persist `created_at` (`entry.createdAt || nowIso`) and `render_meta_json`, and support the same `replaceMatching` semantics (or have callers use `commitLookbooksAndDequeueBatch`).
  4. Add exported `deleteLookbook(target: { id?: string; signatureHash?: string }): { deletedIds: string[]; deletedFilePaths: string[] }` in `src/lib/db/index.ts`:
     - Inside `BEGIN IMMEDIATE ... COMMIT`, select matching row(s) by `id` (and/or `signature_hash` when provided — prefer matching `id` if supplied, else `signature_hash`), delete them, compute `deletedFilePaths` excluding any `file_path` still referenced by remaining rows in `lookbooks`, sync `seed_catalog.json`, call `invalidateContextCaches(ctx)`, and return `{ deletedIds, deletedFilePaths }`.
  5. Add a helper `cleanupSupersededLookbookMedia(userSlug: string, filePaths: string[], traceId?: string): Promise<void>`:
     - Call **only after** SQLite commit/delete succeeds (so failed regens never erase the old image).
     - Convert `/api/media/...` -> `normalizeMediaRelPath(...)`, skip non-`lookbooks/` paths safely, call `await getMediaStore().deleteObject(userSlug, relPath)` (`src/lib/core/media-store.ts:45, 340, 561`), and log warnings on error without failing the caller.
  6. **Verify cache eviction in `src/lib/core/media-store.ts`:**
     - `LocalDiskMediaStore.putObject` (`:323-338`) and `R2MediaStore.putObject` (`:536-559`) already update `this.cache` with a new weak ETag and write `diskCachePath`.
     - If an old file still sits in `userMirrorPath` (`data/users/<slug>/lookbooks/...`) while `diskCachePath` was cleared, `R2MediaStore.getObject` (`:518-531`) reads `userMirrorPath`. Ensure `putObject` on `R2MediaStore` unlinks any stale `userMirrorPath` (or updates it cleanly) when overwriting a key, and verify `deleteObject` removes both RAM and disk tiers in tests.

### Step 1.3 — Client-Safe Cache-Busting & Parity Preservation

- **Files:** `src/shared/media-url.ts` *(new)*, `src/lib/styling/engine.ts`, `src/lib/styling/taste-calibrator.ts`, `src/components/today/OutfitCard.tsx`, `src/components/today/LookDeckCycler.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/components/taste/TasteCalibratorModal.tsx`
- **Details:**
  1. **Keep `LookbookEntry.filePath` and `ScoredOutfit.lookbookImage` bare (without `?v=`)** everywhere in SQLite, `MediaStore`, `seed_catalog.json`, `archived_combinations`, and `engine.ts`:
     - Preserves exact `0-diff` parity in `scripts/verify/e2e/parity.mjs:286` (and requires zero edits to `verify-parity.mjs`'s `compileFiles` list).
     - Keeps `mediaUrlExistsOnDisk(lb.filePath)` (`src/lib/styling/taste-calibrator.ts:602`), `normalizeMediaRelPath`, `findSavedBakeFile` (`src/lib/antigravity/bridge.ts:268`), and `usedLookbooks.has(item.lookbookImage)` (`src/lib/styling/engine.ts:1003, 1018, 1091`) working without changes.
  2. Create `src/shared/media-url.ts` (**must contain zero Node.js `fs`/`path`/`crypto` imports** because client components import it):
     - `toMediaVersion(iso: string | null | undefined): string | null` — returns `String(ms)` if `Date.parse(iso)` is finite, else `null`.
     - `appendMediaVersion(url: string | null | undefined, version: string | null | undefined): string | null` — returns `null` if `!url`; returns `url` unchanged if `!version` or query already has `v=`; otherwise appends `${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}`.
     - Because `GET /api/media/[...slug]` (`src/app/api/media/[...slug]/route.ts:68, 81`) returns `Cache-Control: private, max-age=604800, stale-while-revalidate=2592000` and `Vary: Cookie`, browsers key their private cache on the full URL including `?v=`, while Next.js `[...slug]` ignores the query string.
  3. Update `getLookbookIndex` / `findVerifiedLookbook` / `scoreOutfit` (`src/lib/styling/engine.ts:114-173, 640-674`):
     - Index `{ filePath, id, version: toMediaVersion(lb.createdAt), renderMeta: lb.renderMeta || null }` in `byHash`, `byExactSetKey`, and `byTwinSetKey`. (Keeping the first entry per key now selects the newest row because `getAllLookbooks()` sorts `created_at DESC, rowid DESC`.)
     - Populate `lookbookImage`, `lookbookMatchType`, `lookbookId`, `lookbookVersion`, and `lookbookRenderMeta` on `ScoredOutfit`.
  4. Propagate `version` (`toMediaVersion(lb.createdAt)`) through `TasteCalibrationCandidate` and `byHash` in `src/lib/styling/taste-calibrator.ts:621, 753-785`.
  5. Render with `appendMediaVersion(...)` at every lookbook `<img src>`, lightbox trigger, and preload site:
     - `src/components/today/OutfitCard.tsx:216, 228, 240`
     - `src/components/today/LookDeckCycler.tsx:352, 524, 623, 627`
     - `src/components/planner/WeekAndTripView.tsx:284, 296, 308, 659, 671, 683`
     - `src/components/taste/TasteCalibratorModal.tsx:165, 584, 593`

### Step 1.4 — Backdrop Re-Roll on Regeneration

- **Files:** `src/lib/lookbook/prompts.ts`, `src/lib/lookbook/generator.ts`, `src/lib/lookbook/bake-queue.ts`
- **Details:**
  1. Add `rotationSalt?: string;` to `buildSingleLookbookPrompt` options (`src/lib/lookbook/prompts.ts:325-345`), compute the seed below, and pass `seed` into `selectBackdrop(...)`, keeping output identical when `rotationSalt` is omitted:
     ```ts
     const seed = opts.rotationSalt ? `${opts.signatureHash}:${opts.rotationSalt}` : opts.signatureHash;
     ```
  2. Extend `generateLiveLookbookIfEnabled` (`src/lib/lookbook/generator.ts:1134-1145`) `opts` with `rotationSalt?: string; replaceExisting?: boolean;`. Pass `rotationSalt` and `excludeBackdropIds` into `buildSingleLookbookPrompt`.
  3. Extend `buildBakeQueueItem` (`src/lib/lookbook/bake-queue.ts:57`) with optional `opts?: { rotationSalt?: string; excludeBackdropIds?: string[] }` so Antigravity single regens also rotate backdrops.

### Step 1.5 — Render Provenance, Raw Dimensions & Degraded Detection

- **Files:** `src/lib/core/media-store.ts`, `src/lib/lookbook/generator.ts`, `src/lib/lookbook/triptych-baker.ts`
- **Details:**
  1. Add zero-dependency `parseImageDimensions(buf: Buffer): { width: number; height: number } | null` next to `detectImageMagic` (`src/lib/core/media-store.ts:126`), parsing PNG (`IHDR`), JPEG (`SOF0`/`SOF1`/`SOF2`, `0xC0`–`0xC2`), and WebP (`VP8 `, `VP8L`, `VP8X` RIFF chunks).
  2. **No Python worker edit needed for raw triptych dimensions:** Parse `parseImageDimensions(rawTriptychBuf)` in Node before calling `sliceTriptychWithWorker` (`src/lib/lookbook/triptych-baker.ts:1523`), and read panel crop dimensions from `slicedPanel.sourceBox` (`[x0, y0, x1, y1]` in `WorkerSliceTriptychResult` at `src/lib/enrichment/client.ts:73`, where `x1 - x0` and `y1 - y0` give each raw panel's pre-frame crop size). If `services/enrichment-worker/pipeline.py` is ever touched, `npm run test:worker` must also be run.
  3. Update `dispatchMultimodalImageRender` (`src/lib/lookbook/generator.ts:709-724, 782-835, 937-971`) to return:
     - `protocol?: string` (`"gemini_direct"` for Official Gemini, or `settings.protocol`)
     - `requestedImageSize?: "1K" | "2K" | "4K"`
     - `fellBackFromImageSize?: boolean` (`true` whenever the `imageSize` 400 retry fires on `gemini_direct` or `cli_proxy_api`)
     - `fellBackFromAspectRatio?: boolean` (`true` whenever the `aspectRatio` strip retry fires)
  4. Add pure helper `evaluateRenderDegradation(meta: LookbookRenderMeta): { degraded: boolean; degradedReasons: string[] }`:
     - `fellBackFromImageSize === true` -> `"image_size_fallback"`
     - `fellBackFromAspectRatio === true` -> `"aspect_ratio_fallback"`
     - `meta.source === "triptych" && typeof meta.rawWidth === "number" && meta.rawWidth < 2000` -> `"triptych_low_res"` *(catches silent `CLIProxyAPI` `2K -> 1K` fallback)*
     - `meta.refMode === "panel_boards"` -> `"panel_boards_fallback"`
     - `meta.source === "triptych" && meta.model && /gemini-2\.5/i.test(meta.model)` -> `"legacy_model_triptych"`
     - `meta.source === "triptych" && meta.protocol === "openai_chat"` -> `"openai_chat_no_image_config"`
  5. Record `createdAt` + `renderMeta` (through `evaluateRenderDegradation`) on commit in:
     - `generateLiveLookbookIfEnabled` (`src/lib/lookbook/generator.ts:1296-1325`): `source: "live"`, `refMode: "single_cards"`, `requestedImageSize: "1K"`, `backdropId: backdrop.id`, `rawWidth`, `rawHeight`, commit via `commitLookbooksAndDequeueBatch([entry], [hash], { replaceMatching: Boolean(opts?.replaceExisting) })`, then call `cleanupSupersededLookbookMedia` after commit.
     - `src/lib/lookbook/triptych-baker.ts` (`:1523-1584`): `source: "triptych"`, `refMode` (preserve across `generate` -> `slice` stage in `TriptychJobCheckpoint` rather than deleting before `slice`), `requestedImageSize: "2K"`, `fellBackFromImageSize`, `rawWidth`, `rawHeight`, `panelRawWidth`, `panelRawHeight`, `backdropId: cp.panelBackdropIds[pIdx]` (store per-panel backdrop IDs alongside `usedBackdropIds`), commit with `{ replaceMatching: true }`, and call `cleanupSupersededLookbookMedia` after commit.

### Step 1.6 — Job Queue & Antigravity Bridge Regen Wiring

- **Files:** `src/lib/jobs/handlers.ts`, `src/types/index.ts`, `src/lib/antigravity/bridge.ts`
- **Details:**
  1. Extend `LookbookRenderPayload` (`src/lib/jobs/handlers.ts:30-41`) with `regenerate?: boolean; rotationSalt?: string; excludeBackdropIds?: string[];` and forward them in `handleLookbookRenderJob` (`:62-112`) to `generateLiveLookbookIfEnabled`.
  2. Extend `AntigravityBakeJob` (`src/types/index.ts:155-169`) with `replaceExisting?: boolean; rotationSalt?: string;` and add an optional `opts?: { replaceExisting?: boolean; rotationSalt?: string }` argument to `dispatchBakeToAntigravity` (`src/lib/antigravity/bridge.ts`).
  3. Update `autoIngestCompletedFilesForJob` (`src/lib/antigravity/bridge.ts:331-410`):
     - At `:343`, only skip if `lookbookHashes.has(hash) && !job.replaceExisting` (or already in `completed`).
     - When `job.replaceExisting` is `true`, after `fs.lstatSync` (`:379`), require `st.mtimeMs >= Date.parse(job.createdAt) - 1000` before ingesting — prevents an older `bake_<hash>.webp` sitting on disk from being immediately re-ingested as the new regen.
     - Attach `createdAt: new Date().toISOString()` and `renderMeta: { source: "antigravity", rawWidth: dims?.width, rawHeight: dims?.height, degraded: false }` from `parseImageDimensions(buf)`.
     - Commit via `commitLookbooksAndDequeueBatch([entry], [hash], { replaceMatching: Boolean(job.replaceExisting) })` and call `cleanupSupersededLookbookMedia` after commit. Never delete the prior `MediaStore` file before the new drop finishes.

### Step 1.7 — API Actions (`src/app/api/actions/route.ts`)

- **Files:** `src/app/api/actions/route.ts`
- **Details:**
  1. Extend `enqueueLiveLookbookRender` (`:159-195`) and `direct_render_outfit` (`:1021-1085`) to handle `body.regenerate === true`:
     - Generate `rotationSalt` (`body.rotationSalt` sanitized, or `crypto.randomBytes(4).toString("hex")`).
     - Inspect current exact lookbooks matching `signatureHash` (or exact sorted `garmentIds` when `signature_hash IS NULL`) to populate `excludeBackdropIds` with any existing `renderMeta.backdropId`.
     - For `live_gateway`, enqueue `lookbook.render` with `regenerate: true`, `rotationSalt`, `excludeBackdropIds`.
     - For `antigravity_direct`, build the queue item via `buildBakeQueueItem(slots, dayMode, { rotationSalt, excludeBackdropIds })` and dispatch with `{ replaceExisting: true, rotationSalt }`.
     - Include `regenerate: Boolean(body.regenerate)` in `direct_render.routed` log meta.
  2. Add `delete_lookbook` action inside the existing authenticated `runWithTenant(auth.user, ...)` handler:
     - Validate `signatureHash` via `isValidSignatureHash` (if present) and `lookbookId` via `/^[a-zA-Z0-9_-]{2,96}$/` (if present). Require at least one valid identifier (`400` via `jsonTraced` if invalid/missing).
     - Call `deleteLookbook({ id: lookbookId, signatureHash })`. Return `404` via `jsonTraced` if `deletedIds.length === 0`.
     - Call `await cleanupSupersededLookbookMedia(auth.user.slug, deletedFilePaths, traceId)`.
     - Do **not** refund `render_usage` on deletion.
     - Log `lookbook.deleted` via `logInfo` and return `200` via `jsonTraced`.
  3. Confirm `todaySolveCache`, `weekPlanCache`, and `analyticsCache` include `getDbRevision()` so `invalidateContextCaches(ctx)` invalidates them automatically on replace or delete.

### Step 1.8 — UI Controls & Degraded Badge

- **Files:** `src/components/today/OutfitCard.tsx`, `src/components/today/LookDeckCycler.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/app/page.tsx`
- **Details:**
  1. Leave `src/components/today/OutfitRenderActions.tsx` focused on unphotographed outfits.
  2. In `src/components/today/OutfitCard.tsx`:
     - Add optional `onRegenerateOutfit?: (outfit: ScoredOutfit) => Promise<void>` and `onDeleteLookbook?: (outfit: ScoredOutfit) => Promise<void>` props (plus regenerating/deleting state or matching busy pattern).
     - When `outfit.lookbookMatchType === "exact" && !outfit.garmentIds.includes("sim_candidate")`:
       - Render `[REGEN]` (`.action-cell`, tooltip `"Re-render single 1:1 lookbook with a fresh backdrop (1 credit)"`) when `onRegenerateOutfit` and direct render permissions are available; show `HeimdallActionBusy` / `HeimdallFrameScanner` while in flight.
       - Render a two-step inline confirmation delete control (e.g., `DEL` -> `CONFIRM DEL [X]`, resetting on blur/`Escape`) when `onDeleteLookbook` is provided, kept clear of `ARCHIVE [X]` and `.poster-numeral` watermarks.
     - When `outfit.lookbookRenderMeta?.degraded` is `true`, show a crisp `.vinyl-sticker` badge (e.g. `1K FALLBACK`, `PANEL BOARD`, `LOW RES`, or `FALLBACK`, with `title` listing `degradedReasons`, `model`, and raw dimensions).
  3. Wire handlers in `src/app/page.tsx` (calling `direct_render_outfit` with `regenerate: true`, and `delete_lookbook`), forwarding to `OutfitCard`, `LookDeckCycler`, and `WeekAndTripView`.
  4. **Design-system invariants (`AGENTS.md` Section 4 & `DESIGN_SYSTEM.md`):** `0px` border radius only, zero `backdrop-blur*` / soft `shadow-*` / `transition-all` / `duration-*` / `hover:scale-*`, `0ms` snap states, `1px solid #090A0D` border on Light Mode `--signal-volt` elements, monochrome glyphs, `>= 320px` responsive layout, mind `[H-22]` unlayered `.action-cell` / `.swiss-cell` specificity in `src/styles/tokens.css`.

### Step 1.9 — Mandatory Tests (Part 1)

All tests use isolated temp `HEIMDALL_DATA_DIR`, `HEIMDALL_DISABLE_JOB_WORKER=1` (unless explicitly testing worker execution), zero live network calls, and `afterEach`/`finally` teardown:

- `tests/lib/db.test.ts`: `render_meta_json` migration idempotency; `getAllLookbooks()` `created_at DESC, rowid DESC` sort; `syncCatalogFromSeedIfChanged()` preserves `createdAt` + `renderMeta` and never resurrects replaced/deleted rows; `commitLookbooksAndDequeueBatch(..., { replaceMatching: true })` replaces cross-prefix `trip_<h>` -> `live_<h>` and legacy `signature_hash IS NULL` exact-garment-set rows without touching semantic twins, and returns old `filePath` on same-ID extension changes; `deleteLookbook` by `id` and `signatureHash`.
- `tests/lib/media-store.test.ts`: `putObject` overwrite and `deleteObject` evict/refresh RAM LRU and disk cache; `parseImageDimensions` parses valid PNG, JPEG, and WebP (`VP8 `, `VP8L`, `VP8X`) and returns `null` on corrupt/truncated headers.
- `tests/lib/engine.test.ts`: `lookbookImage` stays bare (no `?v=`); `lookbookId`, `lookbookVersion`, and `lookbookRenderMeta` populate accurately; newest row wins if duplicates exist.
- `tests/lib/lookbook-prompts.test.ts`: omitted `rotationSalt` stays byte-identical; non-empty `rotationSalt` + `excludeBackdropIds` picks a distinct backdrop from the same lane pool.
- `tests/lib/lookbook-and-triptych.test.ts`: `dispatchMultimodalImageRender` sets `fellBackFromImageSize` on 400 retry (`gemini_direct` and `cli_proxy_api`); `evaluateRenderDegradation` flags all degradation conditions (`image_size_fallback`, `triptych_low_res`, `panel_boards_fallback`, `legacy_model_triptych`, `openai_chat_no_image_config`); failed regen keeps prior DB row + media file and releases credit; successful regen commits DB first, then cleans up superseded media.
- `tests/lib/antigravity.test.ts`: `replaceExisting: true` ignores stale `bake_<hash>.webp` older than `job.createdAt - 1000`, ingests fresh drop, replaces `trip_<hash>` with `bake_<hash>`, and stores `renderMeta`.
- `tests/lib/job-queue-and-handlers.test.ts`: `lookbook.render` forwards `regenerate` / `rotationSalt` / `excludeBackdropIds`; completed job does not block subsequent regen while active job deduplicates.
- `tests/api/state-and-actions.test.ts`: `delete_lookbook` and `direct_render_outfit` (`regenerate: true`) enforce `401` unauthenticated, cross-tenant `404` isolation, `400` on invalid hash/ID, `404` when absent, and `200` on happy path without refunding `render_usage`.

---

## 3. Part 2 (Follow-Up): Bake Queue 3-Up Triptych Auto-Packing on Flush (`HD-030`)

> [!NOTE]
> **Live Probe Verified (`2026-12-17`):** Tested directly against `CLIProxyAPI` (`gemini_v1beta`, `gemini-3.1-flash-image`, `aspectRatio: "16:9"`, `imageSize: "2K"`) on the original failing triplet `job_mxrgowpm_c1f1a3` triplet `1` (`07e0ae18e96577`, `270dfb8c1fec61`, `cc16675de996b5`) with `refMode: "direct_cards"` (`13` refs = `1` likeness + `12` unique cards, `1,186 KB`, `4,041`-char prompt). Result: HTTP `200` (`STOP`) in `55.8 s`, `4,281` prompt / `2,181` candidate (`1,680` image) tokens, **`2752 × 1536 px`** JPEG (`2,894,127` bytes, `~917 × 1536 px`/panel before `720 × 1280` framing), crisp white dividers, accurate plum blazer + white-rimmed buttons (`zip_039`), olive linen blazer + horn buttons + Breton stripe tee (`zip_070`/`zip_103`), and striped ringer collar/waffle texture + cargos (`zip_096`/`zip_009`); one minor nuance was a slight shift in multi-block sleeve proportions on `zip_068`. Part 2 is **unblocked** and should be implemented directly after Part 1 (`HD-013`) is verified.

### 3.1 Credit & Cost Math (`gemini-3.1-flash-image`, approximate `gemini_direct` list rates: `1K` ~\$0.067, `2K` ~\$0.101 -> ~\$0.034/look)

| Queue Size `N` | Separate `1K` Singles (`N × 1K`) | Auto-Packed (`floor(N/3) × 2K + (N % 3) × 1K`) | Credits Saved | Est. `gemini_direct` Cost (`Singles` vs `Packed`) |
| :---: | :--- | :--- | :---: | :--- |
| `1` | `1 × 1K` (`1` credit) | `1 × 1K` (`1` credit) | `0` | ~\$0.067 vs ~\$0.067 |
| `2` | `2 × 1K` (`2` credits) | `2 × 1K` (`2` credits) | `0` | ~\$0.134 vs ~\$0.134 |
| `3` | `3 × 1K` (`3` credits) | `1 × 2K` (`1` credit) | **`2`** | ~\$0.202 vs ~\$0.101 *(`N=3` costs less than `N=2`)* |
| `4` | `4 × 1K` (`4` credits) | `1 × 2K + 1 × 1K` (`2` credits) | **`2`** | ~\$0.269 vs ~\$0.168 |
| `5` | `5 × 1K` (`5` credits) | `1 × 2K + 2 × 1K` (`3` credits) | **`2`** | ~\$0.336 vs ~\$0.235 |
| `6` | `6 × 1K` (`6` credits) | `2 × 2K` (`2` credits) | **`4`** | ~\$0.403 vs ~\$0.202 *(`N=6` costs less than `N=5`)* |

*(Note: when `live_gateway` uses `cli_proxy_api` behind subscription quota rather than per-token billing, packing primarily saves `2` Heimdall credits per triplet, reduces `RPD` usage by `3×`, and finishes in 1 upstream call per 3 looks under `maxPerTenant: 1`.)*

### 3.2 Architecture & Implementation Steps (`HD-030`)

- **Files:** `src/lib/lookbook/triptych-baker.ts`, `src/lib/jobs/handlers.ts`, `src/app/api/actions/route.ts`, `src/components/queues/QueuesHubView.tsx`, `src/app/page.tsx`
- **Behavior:**
  1. **Pack strictly at flush time** (`flush_bake_queue` in `src/app/api/actions/route.ts:868` -> `handleBakeQueueFlushJob` in `src/lib/jobs/handlers.ts:114`). Clicking `+ QUEUE FOR BAKE` on a 3rd item never triggers rendering automatically.
  2. **All-or-nothing eligibility gates (auto-fallback to sequential `1K` singles if any fails):**
     - `resolved.targetEngine === "live_gateway"` (`antigravity_direct` remains unchanged)
     - `body.packMode !== "singles"`
     - `targetItems.length >= 3`
     - `enrichment-worker` `/health` check succeeds
     - Resolved gateway model supports `2K` (`/gemini-3/i`) and `protocol !== "openai_chat"`
     - Likeness reference satisfies triptych baker requirement (`hasTenantProfileRef(user.slug)` unless anonymous mode is explicitly passed)
  3. **Triplet grouping helper (`src/lib/lookbook/triptych-baker.ts`):**
     - Reconstruct `OutfitSlots` for each target item using `reconstructSlotsFromGarmentIds`.
     - Partition eligible items by lighting theme first (`evening_drinks` -> `"evening_city"` vs all others -> `"daylight_tailoring"`). Never mix evening and daylight into a single triptych.
     - Within the daylight partition, group by exact `dayMode` (`office_smart`, `sharp_tailoring`, `zero_iron_rush`, `casual_weekend`) before any cross-mode packing: form homogeneous same-mode trios while a group has `>=3` items, then pool only the leftovers (in original queue order) to form cross-mode fallback trios. Within each group/fallback pool, keep the existing shared-garment union minimisation.
     - Within each partition, while `>= 3` items remain, greedily select a 3-item group minimizing the union size of unique garment IDs (preferring `<= 10` total images including likeness ref, and within the `14`-image `direct_cards` cap) so shared garments maximize VLM fidelity.
     - Remaining `0–2` items after grouping and cross-mode leftovers become `1K` singles.
     - Reuse the shared triptych recipe/slice/commit primitives from `src/lib/lookbook/triptych-baker.ts` rather than duplicating CV or CAS credit code.
  4. **Partial-failure policy:** If a packed triplet fails upstream or in slicing, refund its **single** CAS credit via `releaseReservedRenderCredit` and keep/mark those 3 items for retry — **never** silently fall back to `3` separate `1K` calls (which would triple credit spend unexpectedly).
  5. **UI (`src/components/queues/QueuesHubView.tsx:599-622`, `src/app/page.tsx:1169, 1221`):**
     - When eligible under `live_gateway`, display the packed plan on the primary button, e.g. `FLUSH ALL (5) -> 1 TRIPTYCH + 2 SINGLES (3 CR)`.
     - When `bakeQueue.length % 3 === 2` and packing is eligible, show a concise inline hint: `ADD 1 MORE LOOK TO PACK 3-UP FOR 1 CREDIT`.
     - Offer an explicit secondary `FLUSH AS SINGLES` button sending `packMode: "singles"`.
- **Required Tests (`HD-030`):** Partitioning & shared-garment greedy grouping (`N = 1..6`, evening/daylight separation), gate fallbacks (worker down, `gemini-2.5`, `openai_chat`, `packMode: "singles"`, `antigravity_direct`), partial-failure single-credit refund without silent `3×` retry, and `flush_bake_queue` API route tests.

---

## 4. Non-Goals / Deferred Scope

- Multi-variant side-by-side lookbook version archive & revert UI (deferred to optional v2 polish of `HD-013`).
- Any user-facing backdrop selector or new backdrop keys in `config.json`.
- Changing the default imgen model from `gemini-3.1-flash-image` to `gemini-3-pro-image-preview`.
- Mutating live `data/system/global_config.json` automatically (`maxPromptLength: 900` -> `3000` remains an operator/admin update).

---

## 5. Verification Commands

```bash
# 1. Capture parity baseline before editing src/lib/styling/engine.ts (requires local ./data/)
node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-parity.json

# 2. Typecheck + self-contained Node verification & unit/integration suites
npm run typecheck
npm run test:all

# 3. Run Python worker pytest suite only if services/enrichment-worker/pipeline.py changed
npm run test:worker

# 4. Production Next.js standalone build
DOCKER_BUILD=1 npm run build

# 5. Compare Top-75 Magio parity after edits (expect 0 differences)
node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json

# 6. Graphic Realism UI invariant check on modified components (expect 0 matches)
git diff --name-only -- 'src/**/*.tsx' 'src/**/*.css' | xargs -r grep -nE 'rounded-(sm|md|lg|xl|2xl|3xl|full)|backdrop-blur|transition-all|hover:scale-'
```

---

## 6. Pitfalls & Re-Plan Triggers

- **Pitfall 1 (`verify-parity.mjs:286`):** Asserts strict equality on `ScoredOutfit.lookbookImage`. Keep `lookbookImage` bare in `engine.ts` and attach `?v=` only at UI/display boundaries via browser-safe `src/shared/media-url.ts`.
- **Pitfall 2 (`R2MediaStore` `userMirrorPath`):** `R2MediaStore.getObject` falls back to `userMirrorPath` (`data/users/<slug>/...`) only on miss, but verify overwrites/deletes clear both `this.cache` and disk cache paths.
- **Pitfall 3 (Quota split):** Daily shared credits live in `users.db` (`tryReserveRenderCredit`), not `getTodayLiveRendersCount()` (`src/lib/db/index.ts:745`).
- **Pitfall 4 (Silent proxy downgrade & prompt truncation):** Although live `CLIProxyAPI` honored `imageSize: "2K"` at `2752 × 1536 px` in the `2026-12-17` probe, keep the `rawWidth < 2000` check in `evaluateRenderDegradation` as a runtime regression guard in case a future upstream model or proxy silently ignores `imageSize`. Note also that live `data/system/global_config.json` still sets `antigravitySecurity.maxPromptLength = 900` (truncating `>900`-char Bake Queue prompts until updated by admin).
- **Re-plan if:**
  1. `verify-parity.mjs --compare` reports any diff on `Magio`.
  2. `pipeline.py` needs modification and no compatible Python worker venv is available locally (keep dimension parsing in Node instead).
  3. `R2MediaStore` overwrite/eviction behaves unexpectedly under test or `CLIProxyAPI` stops honoring `2K` during Part 2 verification -> keep Part 2 behind `packMode: "singles"` fallback.

# Heimdall — Reproducible Photo Enrichment & Multi-User Tenancy Plan

This document specifies the design to **(1) turn Heimdall's manual wardrobe photo-enrichment and triptych lookbook workflow into a reproducible, cross-platform automated pipeline**, and **(2) extend Heimdall into a multi-user self-hosted server platform** where invited users operate inside isolated personal closets with identical styling intelligence.

---

## 1. Reproducible Garment Photo Enrichment & Lookbook Pipeline

### 1.1 Baseline Workflow Being Productized

Heimdall's initial `133`-garment catalog (`130/133` transparent studio cutouts) and starter lookbook library (`136` total lookbook assets) were produced through a six-step pipeline whose exact parameters serve as the specification for automation:

1. **Normalization & Capture-Burst Sheet Construction**: EXIF transposition (`ImageOps.exif_transpose`), RGB conversion, `1080px` max-edge thumbnailing (`LANCZOS`), WebP card output (`q=86, method=4`), timestamp-delta (`delta_from_prev_sec`) burst metadata, and tiling into **`3×3` labeled contact sheets** (`540×680` cells on charcoal backdrop) so 9 garments are cataloged per vision call.
2. **Structured VLM Semantic Cataloging**: Vision tagging of every sheet cell into strict JSON capturing orientation corrections (`rotation_needed_cw`: `0 | 90 | 180 | 270`), duplicate suppression (`is_duplicate_of`), `is_multi_item_photo`, `category`, `subcategory`, `primary_color`, `color_family`, `pattern`, `fabric`, `fit_silhouette`, `sleeve_type`, `collar_type`, `care_level`, `care_track`, `formality (1–5)`, `warmth (1–5)`, `rain_safe`, `suede`, `office_friendly`, and styling notes.
3. **Foreground Mask Segmentation**: Extracted alpha foreground masks (originally via macOS Apple Vision `VNGenerateForegroundInstanceMaskRequest`, with a pure-Python **OKLab border-seeded K-Means background matte** fallback).
4. **Studio Canvas Framing & Perceptual OKLCH Extraction**:
   - Validate usable cutout coverage (`0.03 < fg_ratio < 0.96`).
   - Crop tight alpha bounding box (`alpha > 32`, `12px` pad) and center onto a **`800×960` transparent WebP canvas** (`q=88, method=4`).
   - Erode foreground mask by `4` binary iterations to strip edge background halos (or use central `50%` crop on unsegmented fallback), deterministically subsample up to `6,000` pixels (`seed=42`), and run **3-cluster OKLab K-Means** (`n_init=5`) to populate `dominantHex`, `oklch { L, C, H }`, `undertone`, `value`, and weighted `swatches[]`.
5. **Catalog Upsert & Review**: Write validated metadata and studio image URLs into SQLite `garments` and `seed_catalog.json`.
6. **3-Panel Lookbook Triptych Baking & Slicing**: Group 3 compatible outfits per `16:9` lookbook generation call (3× generation efficiency), locate vertical divider columns (`avg_lum > 228` across 40 vertical samples around `W/3` and `2W/3`), crop clean `9:16` portrait WebPs (`q=88`), and register them in SQLite `lookbooks`.

---

### 1.2 Target Automated Cross-Platform Architecture

To remove macOS (`Apple Vision`) and ad-hoc local script dependencies so the exact workflow runs reliably inside a Linux/Windows home server Docker container (as well as macOS):

```mermaid
flowchart LR
  upload["ZIP Batch or Single Upload (/api/enrichment/* & /api/upload)"] --> norm["1. Normalize & 3x3 Contact Sheets (EXIF + 1080px WebP)"]
  norm --> vlm["2. Structured VLM Tagger (Gemini / CLIProxyAPI: Rotate, Dedup & Attributes)"]
  vlm --> seg["3. Cross-Platform Cutout Sidecar (ONNX rembg / u2net_cloth_seg -> OKLab Matte Fallback)"]
  seg --> oklch["4. Studio 800x960 WebP + 4-Iter Eroded 3-Cluster OKLab K-Means"]
  oklch --> review["5. Interactive Review & Confirm Grid (Rotate, Fix Duplicate, Edit Tags)"]
  review --> db[("Per-User wardrobe.db")]
  db --> triptych["6. Starter Lookbook Triptych Baker (3 Outfits/Call -> Auto-Slice 9:16)"]
```

#### Concrete Components to Build

| Component | Target Path(s) | Design & Behavior |
| :--- | :--- | :--- |
| **Python Enrichment Worker Sidecar** | `services/enrichment-worker/` *(new)*, `docker-compose.yml` | Containerized FastAPI service on internal Docker network (`http://enrichment-worker:8090`, no host port exposed) sized for **CPU-only Docker hosting**. Implements `/normalize-batch`, `/segment-and-oklch`, and `/slice-triptych` using Pillow, NumPy, SciPy, scikit-learn, and `rembg` ONNX models (`u2net_cloth_seg` / `isnet-general-use`, CPU inference with pure-Python OKLab border-seeded matte fallback when ONNX is disabled). Unloads the ONNX model after an idle timeout and runs under Docker CPU share limits so bulk upload bursts never impact live Next.js ranking performance. |
| **VLM Garment Tagger** | `src/lib/enrichment/tagger.ts` *(new)* | Calls Gemini Direct SDK (`gemini-2.5-flash`) or configured CLIProxyAPI endpoint with a Zod-verified JSON schema matching `Garment` + `rotation_needed_cw`, `is_duplicate_of`, and `is_multi_item_photo`, supporting selectable `menswear` / `womenswear` / `unisex` style packs on onboarding. Batches bulk uploads via `3×3` contact sheets and supports single-item auto-tagging on `POST /api/upload`. |
| **Enrichment Job Orchestrator** | `src/lib/enrichment/jobs.ts` *(new)*, `src/app/api/enrichment/route.ts` *(new)* | Manages persistent resumable job states (`queued -> normalizing -> tagging -> segmenting -> awaiting_review -> committed | failed`) inside per-user `enrichment_jobs.json`, enforcing upload size/magic-byte validation (`<= 15 MB` per image, ZIP bomb bounds), writing cards and `800×960` cutouts through `MediaStore` (`R2MediaStore` -> `r2:heimdall/live/users/{slug}/media/...`), and logging correlated `traceId` steps. |
| **Upgraded Single-Item Upload** | `src/app/api/upload/route.ts` | Replaces static `hexFallback` / `segmented = 0` inserts with server-side worker cutout segmentation + 3-cluster OKLab K-Means swatches (plus optional VLM pre-fill), persisting card and cutout assets via `MediaStore` (`R2MediaStore` default) and elevating user uploads to the same fidelity as the seeded catalog. |
| **Onboarding & Review Grid UI** | `src/components/closet/OnboardingEnrichmentView.tsx` *(new)*, `src/components/closet/ClosetAndSimulator.tsx` | Drag-and-drop ZIP/multi-photo uploader showing real-time stage progress and a **Review & Confirm** grid: side-by-side original card vs. `800×960` transparent cutout, clickable `90°` rotation button, duplicate suppress toggle, swatch dots, and editable metadata before SQLite commit. |
| **Starter Lookbook Triptych Baker** | `src/lib/lookbook/triptych-baker.ts` *(new)* | After closet commit + `profile_ref.jpg` + `userProfile` persona save, selects 12–18 high-versatility outfits across active `DayMode`s, packs 3 outfits per `16:9` gateway prompt, dispatches to the sidecar's `/slice-triptych` divider detector, writes `lookbooks/*.webp` via `MediaStore` (`R2MediaStore` -> `r2:heimdall/live/users/{slug}/media/lookbooks/`), and inserts records into `lookbooks` + `seed_catalog.json`. |

---

## 2. Multi-User Self-Hosted Architecture

### 2.1 Recommended Isolation Model: Directory-per-User Tenancy + Private R2 MediaStore

Instead of retrofitting a `user_id` column into every SQL query across `src/lib/db/index.ts` (which risks accidental cross-tenant data leakage and single-DB SQLite write lock contention), Heimdall adopts **directory-per-user isolation** for local SQLite WAL databases and runtime JSON state, paired with a **private Cloudflare R2 object store (`heimdall`)** for media assets and atomic DB backups:

```text
./data/                                  # Local runtime disk (DBs in WAL mode, state, two-tier cache, local secrets)
├── system/
│   ├── users.db                         # users, sessions, invite_tokens, daily_render_usage
│   ├── global_config.json               # shared gateway URLs, mediaStore driver ("r2" default), OpenSearch endpoint, quotas
│   └── secrets.local.json               # LOCAL ONLY: R2 S3 credentials, session HMAC secret, shared API keys, OpenSearch auth
├── cache/
│   └── media/{userSlug}/...             # Tier-2 local disk cache for R2MediaStore (<1 ms local/reference reads)
└── users/
    ├── magio/                           # Owner tenant ("Magio", role: "admin" — migrated verbatim from v1.5)
    │   ├── wardrobe.db                  # Isolated 7-table SQLite WAL DB
    │   ├── config.json                  # User location, commute hours, Magio userProfile, flags, per-lane weights
    │   ├── secrets.local.json           # LOCAL ONLY: Optional user BYOK overrides (Gemini / CLIProxy key)
    │   ├── seed_catalog.json
    │   ├── bake_queue.json
    │   ├── antigravity_jobs.json
    │   ├── enrichment_jobs.json
    │   ├── reference/profile_ref.jpg    # Also mirrored in R2 live/users/magio/media/reference/ & cached locally
    │   ├── garments/{cards,cutouts}/    # Local fallback / cached media mirrors
    │   └── lookbooks/
    └── <userSlug>/                      # Completely isolated invited user area
        └── ...
```

#### Cloudflare R2 Storage & Backup Architecture (`r2:heimdall`)

- **Strict Bucket Privacy:** Bucket **`heimdall`** is strictly **private** (no public `r2.dev` URL or public bucket policy). All media is served exclusively through session-authenticated `GET /api/media/[...slug]`.
- **Secrets Policy:** Never upload `secrets.local.json` to plaintext R2 (keep it local / in a password manager). In multi-tenant mode, `./data/system/secrets.local.json` holds server secrets (R2 S3 credentials, session HMAC secret, shared API keys) and `./data/users/{slug}/secrets.local.json` holds optional BYOK overrides.
- **`MediaStore` Abstraction (`src/lib/core/media-store.ts`):** Exposes `getObject`, `putObject`, `deleteObject`, `exists`, `listPrefix`, and `resolveLocalCachePath` (used by `lookbook-gen.ts` and admin-only `antigravity-bridge.ts` to pass local file paths for reference images):
  - **`R2MediaStore` (default):** Uses `@aws-sdk/client-s3` against private bucket `heimdall` (`live/users/${userSlug}/media/...`) backed by a two-tier local cache (**128 MB byte-capped in-memory LRU** + local disk cache under `./data/cache/media/`) so warm reads stay `<1 ms` with identical `ETag`/`304` mobile caching.
  - **`LocalDiskMediaStore`:** Fallback driver (`mediaStore.driver = "local"`) for offline or local-only environments.
- **SQLite Residency & Snapshots:** SQLite databases (`users.db`, `wardrobe.db`) remain on local disk in WAL mode for sub-millisecond transactional queries and receive periodic/on-demand `VACUUM INTO` backups to R2 (`live/` and `backups/daily/`).

```text
r2:heimdall/
├── snapshots/
│   └── pre-multitenant-v1.5-38e6b04/         # Immutable pre-refactor baseline (paired w/ commit 38e6b04)
│       ├── manifest.json + SHA256SUMS
│       ├── wardrobe.db                       # Atomic VACUUM INTO snapshot (no -wal/-shm)
│       ├── config.json, seed_catalog.json, bake_queue.json, antigravity_jobs.json
│       ├── reference/profile_ref.jpg
│       ├── garments/{cards,cutouts}/*.webp
│       └── lookbooks/*.webp
├── live/
│   ├── system/
│   │   ├── users.db                          # Periodic atomic VACUUM INTO backup
│   │   └── global_config.json
│   └── users/
│       ├── magio/                            # Owner tenant (migrated from v1.5)
│       │   ├── db/wardrobe.db
│       │   ├── state/{config.json,seed_catalog.json,bake_queue.json,antigravity_jobs.json,enrichment_jobs.json}
│       │   └── media/{reference/,garments/cards/,garments/cutouts/,lookbooks/}
│       └── <userSlug>/                       # Strictly isolated prefix per invited user
│           ├── db/wardrobe.db
│           ├── state/...
│           └── media/...
└── backups/
    └── daily/YYYY-MM-DD/                     # Rolling atomic DB + state snapshots (30–90d lifecycle rule)
```

**Architectural Benefits:**
- **Strict Tenant Isolation**: Personal selfies (`profile_ref.jpg`), full-body lookbooks, wear logs, and taste weights cannot cross user directory or R2 prefix boundaries even under query bugs.
- **Zero Cross-User SQLite Contention**: One user's heavy closet import or calibration reset never stalls another user's `/api/state` ranking.
- **Zero Behavior Deviation for `Magio`**: Your existing `133` garments, `141` lookbooks, wear logs, `profile_ref.jpg`, and likeness prompt migrate verbatim into `./data/users/magio/` and `r2:heimdall/live/users/magio/`.
- **Trivial Backup & Deletion**: Exporting or deleting an account is a self-contained copy or removal of `./data/users/{userSlug}/` and `r2:heimdall/live/users/{userSlug}/`.

```mermaid
flowchart TB
  magio["Magio (Admin / Owner)"] --> mw["Next.js Middleware (Session Cookie -> Verified userId)"]
  userB["Invited User B"] --> mw

  mw --> routes["App & API Routes (/api/state, /actions, /media, /enrichment, /upload, /admin)"]
  routes --> tenantMgr["Tenant Context Manager (LRU DB & Config Pool keyed by userId)"]
  routes --> mediaStore["MediaStore (R2MediaStore Default + 128 MB RAM LRU + ./data/cache/media)"]

  tenantMgr --> sysDB["./data/system/users.db & global_config.json"]
  tenantMgr --> dirMagio["./data/users/magio/* (wardrobe.db + config)"]
  tenantMgr --> dirB["./data/users/<userSlug>/*"]
  mediaStore <--> r2[("Private R2 r2:heimdall/live/users/{slug}/media/*")]
  routes --> worker["Enrichment Sidecar (ONNX Cutout + OKLab + Triptych Slicer)"]
  routes --> imgen["Shared or BYOK VLM / Imgen Gateway (Per-User Daily Quota)"]
  routes -. "userId-tagged telemetry" .-> os["Shared OpenSearch"]
```

---

### 2.2 Authentication, Invites & Access Boundaries

- **Account Store (`./data/system/users.db`)**:
  - `users`: `id TEXT PK`, `slug TEXT UNIQUE`, `display_name TEXT`, `password_hash TEXT`, `role TEXT` (`"admin" | "member"` — `Magio` is seeded as `role: "admin"`, `slug: "magio"`), `daily_render_quota INTEGER`, `status TEXT` (`"active" | "disabled"`), `created_at TEXT`.
  - `sessions`: `token_hash TEXT PK`, `user_id TEXT`, `expires_at TEXT`, `user_agent TEXT`, `created_at TEXT`.
  - `invites`: `id TEXT PK`, `code_hash TEXT UNIQUE`, `created_by TEXT`, `daily_render_quota INTEGER`, `expires_at TEXT`, `redeemed_by TEXT`, `redeemed_at TEXT`.
  - `render_usage`: `user_id TEXT`, `usage_date TEXT`, `count INTEGER`, `PRIMARY KEY (user_id, usage_date)` (server-side quota accounting even when lookbook rows are deleted or re-rolled).
- **Security Controls (Cloudflare Tunnel Public HTTPS Hardening)**:
  - Passwords hashed with Node built-in `crypto.scryptSync` + per-user 16-byte random salt (`timingSafeEqual` verification).
  - Session tokens are random 32-byte URL-safe strings stored SHA-256 hashed in `sessions` and delivered via `HttpOnly; SameSite=Lax; Path=/` cookies (`Secure` enforced behind `X-Forwarded-Proto: https` / Cloudflare Tunnel TLS termination).
  - Client IP attribution via `CF-Connecting-IP` (falling back to `X-Forwarded-For`), per-IP/account rate limiting on `/login`, `/invite/[code]`, and `/api/*`, plus optional Cloudflare Access / trusted-header SSO support (`global_config.auth.trustedHeader`) when explicitly enabled.
  - **Invite-Only Onboarding (`/invite/[code]`, `/login`, `/admin`)**: Admins generate single-use time-bounded invite links with pre-assigned daily imgen quotas and onboarding style pack selection (`menswear` / `womenswear` / `unisex`); no unauthenticated public sign-up is open by default.
  - **Authenticated Media Boundary (`GET /api/media/[...slug]`)**: Enforces valid session (`401` otherwise), resolves paths strictly inside the authenticated user's scope (`403` on traversal), reads via `MediaStore` (`R2MediaStore` default with **128 MB byte-capped in-memory LRU** + `./data/cache/media/` disk tier, or `LocalDiskMediaStore`), keys cache entries by `${user.slug}:${relativePath}`, and returns `Cache-Control: private, max-age=604800` with `ETag`/`304` support so Cloudflare/shared proxies never cache private selfies or lookbooks.

---

### 2.3 Refactoring Single-Tenant Singletons to Tenant Contexts

| Module | Current Global Singleton Coupling | Multi-Tenant Target Design |
| :--- | :--- | :--- |
| **`src/lib/core/config.ts`** | Single `getDataDir()`, `cachedConfig`, `cachedMtimeMs` | Separate `loadGlobalConfig()` / `loadSystemSecrets()` vs. `loadUserConfig(userId)` (`Map<userId, { cfg, mtimeMs }>`). Add `userProfile` schema (`displayName`, `stylePack`, `heightCm`, `buildDescription`, `appearanceNotes`, `backdropSetting`) and `mediaStore` config (`driver: "r2" \| "local"`, `r2Bucket: "heimdall"`). |
| **`src/lib/db/index.ts`** | Single `dbInstance`, `dbRevision`, `garmentsCache`, `lookbooksCache`, `affinityCache`, `archivedCache` | Introduce `TenantDbPool` (`Map<userId, TenantDbContext>`, LRU cap e.g. `16` open SQLite connections with idle close). Pass explicit `userId` into every DB helper. |
| **`src/lib/styling/engine.ts`** | Single-slot `cachedLbRef` / `cachedLbIndex` global (`engine.ts:119-120`) | Replace with `WeakMap<LookbookEntry[], LookbookIndex>` so concurrent tenants (`Magio` + invited users) never evict or thrash each other's lookbook index. |
| **`src/lib/core/media-store.ts`, `/api/media/*`, `/api/upload`** | Direct `./data/` reads/writes and fixed 360-entry `MEDIA_CACHE` | Route all reads/writes through `MediaStore` (`R2MediaStore` default backed by `r2:heimdall` + 128 MB byte-capped LRU + `./data/cache/media/` disk tier, or `LocalDiskMediaStore`). Key all cache entries by `${user.slug}:${relPath}`. |
| **`src/app/api/state/route.ts` & `actions/route.ts`** | Module-global `todaySolveCache`, `cachedWeekPlan`, `cachedAnalyticsReport` | Derive `user` strictly from verified session cookie (never body/query param); prefix all cache keys with `${user.id}|`; bound cache sizes. |
| **`src/lib/styling/weather.ts`** | Single global `weatherCache` object | Key `weatherCache` as a `Map<"${lat},${lon},${officeTempC}", { ts, days }>` so users in different cities never invalidate each other. |
| **`src/lib/lookbook/bake-queue.ts`, `lookbook-gen.ts`, `antigravity-bridge.ts`** | Hardcoded physical appearance (`"curly afro hair, moustache, ~170 cm"`), `"Dublin Georgian street-style"`, global `./data/bake_queue.json`, direct `./data/` paths, Antigravity workspace prompt assumptions | Construct lookbook prompts dynamically from `userConfig.userProfile` + `userConfig.location.city`, resolve local reference image paths via `MediaStore.resolveLocalCachePath()`, write generated lookbooks via `MediaStore.putObject()`, store queues/jobs inside `${userDir}/`, and restrict Antigravity Bridge strictly to `role === "admin"` (`Magio`) while invited members use Live Gateway (`CLIProxyAPI` / Gemini / BYOK) governed by per-user daily quotas. |
| **`src/lib/observability/logger.ts` & `opensearch-sink.ts`** | Shared `./data/logs/heimdall-*.jsonl` with no `userId` dimension; all logs visible in Settings | Add `userId` keyword field to `StructuredLogEntry` and `heimdall-logs-template`; restrict system-wide log browsing/OpenSearch admin ops to `role === "admin"`, and scope member log views to `entry.userId === user.id`. |

---

### 2.4 De-Hardcoding Personal Wardrobe Assumptions & Zero-Deviation Parity Safeguards

An audit of `src/lib/styling/engine.ts`, `src/lib/styling/taste-calibrator.ts`, `src/components/`, and `src/app/` identified personal IDs, asset URLs, and city assumptions that must become dynamic/attribute-driven **without altering `Magio`'s baseline scores or rankings by even 0.01 pt**:

1. **Pre- & Post-Refactor Top-75 Parity Harness (Mandatory Gate):** Before changing any scoring or rule code in Phase 1, capture a deterministic JSON snapshot of `Magio`'s Top-75 outfits (hashes, exact scores, factor breakdowns, and `lookbookImage` matches) across all 5 `DayMode`s. Assert **exact 0-diff parity** after Phase 1 refactoring.
2. **Explicit `twinGroup` + OKLCH Auto-Grouping (`VISUAL_TWIN_GROUPS`):** Add an explicit `twin_group` column to `garments` (seeded with `Magio`'s 3 existing `VISUAL_TWIN_GROUPS` from `engine.ts:75-79` and `taste-calibrator.ts:95-97`), supplemented by conservative `(category, subcategory, colorFamily, pattern)` + `oklchDeltaE < 0.045` grouping for new garments. This prevents false merges caused by photo lighting variance while preserving 100% identical lookbook matching and archive twin suppression.
3. **Explicit `suitGroup` for Matched Suiting (`zip_037` + `zip_023`):** Add an explicit `suit_group` column on `garments` (seeded so `zip_037` navy blazer and `zip_023` navy suit trousers share a suit group) instead of hardcoding IDs at `engine.ts:369`, ensuring mismatched navy trousers remain vetoed while the matched suit stays paired.
4. **Attribute-Based Evening Outer Gate (`zip_034`, `zip_065`, `zip_066`, `zip_068` vs. `zip_058`):** Replace the ID blocklist (`engine.ts:290-293` and `taste-calibrator.ts:324`) using `fit_silhouette === "relaxed_casual"` / fabric predicates (`fleece` / `nylon_poly` casual relaxed pieces) rather than naive `subcategory` checks — ensuring `zip_058` (`casual_jacket`, `formality = 2`, `regular_tailored`, `cotton_twill`) stays allowed in evening mode.
5. **Hero Colour & Cut Harmonies + Dynamic Trip Anchors & Closet Gap Benchmarks:**
   - Generalize ID-specific bonuses/blocks (`zip_039`, `zip_064`, `chat_camel_houndstooth_coat`, `zip_070`, `zip_037`, `zip_012`, `zip_058`, `zip_063`, `zip_075`, `zip_069`) into colour-family/pattern/OKLCH/silhouette predicates verified against the Top-75 parity snapshot.
   - In `packTripCapsule()`, pick the highest-versatility rain-safe footwear and overcoat (`avgTemp <= 12°C`) dynamically from the user's catalog instead of `shoe_black_chelsea` / `chat_charcoal_coat` (scoring cleanly so `Magio`'s top picks match).
   - In `analyzeClosetUtilizationAndOrphans()`, synthesize missing neutral bridge trousers (`grey wool`, `cream_stone chino`, `brown wool/twill`) dynamically when the user lacks clean owned items in those palettes rather than referencing `wish_mid_grey_flannel`.
6. **Shared Static Placeholder Assets in `public/`:** Move simulator/orphan gap fallback images (`wish_mid_grey_flannel.webp`, `ct_white_twill_classic.webp` currently referenced at `engine.ts:1111-1112, 1423-1424` and `ClosetAndSimulator.tsx:89-140`) into shared static assets under `public/placeholders/` so new users with empty closets never trigger `404`s on `/api/media/*`.
7. **UI & Route Copy Generalization:** Rename `mark_ct_delivered` -> `mark_incoming_delivered` (keeping backwards-compatible alias during migration), render `config.location.city` dynamically in weather headings, and avoid hardcoded filesystem paths in [QueuesHubView.tsx](file:///Users/qdanov/development/heimdall/src/components/queues/QueuesHubView.tsx) and [ControlPlaneView.tsx](file:///Users/qdanov/development/heimdall/src/components/settings/ControlPlaneView.tsx).

---

## 3. Phased Delivery & Migration Plan

| Stage / Phase | Scope | Key Deliverables & Exit Verification |
| :---: | :--- | :--- |
| **Stage 0: Pre-Refactor R2 Backup & Plan Doc Sync** *(First)* | Lock in immutable `v1.5` backup to private Cloudflare R2 (`r2:heimdall`) and align docs | Create `scripts/ops/backup-to-r2.sh` (`VACUUM INTO` + integrity check + `manifest.json` + `SHA256SUMS` + secret guard + `rclone sync/check`) and `scripts/ops/restore-from-r2.sh`; verify `--stage-only`; upload baseline to `r2:heimdall/snapshots/pre-multitenant-v1.5-38e6b04/`. |
| **Phase 1: Engine & Persona Generalization + Parity Harness** | De-hardcode personal IDs, placeholder images, location text, and prompt likeness strings | Pre/post Top-75 parity test across all 5 `DayMode`s on `Magio` asserting **exact 0-diff parity**; `twinGroup` & `suitGroup` columns, `fit_silhouette`/`fabric` evening gate preserving `zip_058`, `WeakMap` lookbook index, `public/placeholders/`, `userProfile` Zod config, and `mark_incoming_delivered`. |
| **Phase 2: `MediaStore` (R2 Default), Tenancy, Auth & `Magio` Migration** | Build `MediaStore` (`R2MediaStore` default), `users.db`, Cloudflare Tunnel auth hardening, `TenantDbPool`, `/admin`, onboarding style packs, and migrate `Magio` | Implement `src/lib/core/media-store.ts` (`R2MediaStore` over `r2:heimdall` + 128 MB LRU + `./data/cache/media/`, plus `LocalDiskMediaStore` fallback), `system/users.db`, `CF-Connecting-IP` + rate limiting + `Secure` cookies behind Cloudflare Tunnel, selectable `menswear`/`womenswear`/`unisex` onboarding (`HD-028`), and shared server quota + optional BYOK overrides. Run idempotent `scripts/migrations/migrate-to-multiuser.mjs` migrating `./data/*` into `Magio` (`./data/users/magio/`, `role: "admin"`), syncing 431 media files to `r2:heimdall/live/users/magio/media/`, and backing up DBs to `r2:heimdall/live/` without touching `snapshots/pre-multitenant-v1.5-38e6b04/`. Verify User B gets `401`/`403`/`404` on `Magio`'s `/api/media/*` and `/api/state`. |
| **Phase 3: Cross-Platform Enrichment Worker & Upload Upgrade** | Containerized CPU-only Python worker (`rembg` + OKLab + sheets) + VLM tagger + Review UI | Upload ZIP of sample garments + run single-item upload writing directly to `MediaStore` (`R2MediaStore`); verify `800×960` transparent WebPs (`segmented = 1`), 3-cluster OKLCH swatches, rotation/duplicate flags, CPU-only ONNX idle unload + CPU share cap, and clean Linux Docker execution (`docker compose up --build`). |
| **Phase 4: Polymorphic Style-Pack Engine & Visual-Recipe Triptych Baker** | Polymorphic `menswear` / `womenswear` / `unisex` styling physics (`HD-028`), 2-image Visual-Recipe Triptych Baker, 3-tier CV seam slicer, and atomic CAS daily quota ledger (`HD-025`) | `Magio` passes `verify-parity.mjs` with `0 differences`; `womenswear` & `unisex` closets score 1-piece (`dress_jumpsuit`) & 2-piece (`skirt` / `trousers`) outfits across all 5 `DayMode`s and 4 calibration lanes; Submodular MMU + Calibration-Seeding selector unlocks Per-Lane Taste Calibration in 2–3 triptych calls (`9:16` WebPs saved straight to `R2MediaStore` under `live/users/{slug}/media/lookbooks/`); atomic SQLite CAS credit reservation prevents multi-tab quota races and auto-refunds upstream failures. |

---

### 3.1 Phase 4 Frontier Design Specification (`HD-028` & `HD-025`)

1. **Polymorphic Style-Pack Strategy (`src/lib/styling/style-packs.ts`):**
   - **Zero-Deviation `Magio` Invariant:** `MenswearPackStrategy` preserves the exact `v1.5` weights, broken-suit veto (`oklchDeltaE < 0.12`), Chelsea-boot hem mechanics, and 3 trouser bridge presets (`wish_mid_grey_flannel`, `wish_stone_chino`, `wish_brown_cavalry_twill`).
   - **Nullable-Bottom 6-Slot Algebra:** Extends `GarmentCategory` with `"dress_jumpsuit"` and `"skirt"`; sets `OutfitSlots.trousers: Garment | null` (`null` iff `baseTop.category === "dress_jumpsuit"`), while `skirt` slots directly into `trousers` for full 2-piece combinatorics.
   - **Pack-Specific Physics (`womenswear` & `unisex`):**
     - Replaces menswear dark tonal broken-suit veto with an **Editorial Monochrome Column Bonus** (`+3.5 pts` for `ΔE < 0.10`, `+1.5 pts` extra on contrasting fabric textures such as silk/satin + wool/knit).
     - Unlocks standalone structured `dress_jumpsuit` (`formality >= 4`), skirt-suits, and silk/satin blouse + tailored trousers/midi skirts in `sharp_tailoring` and `evening_drinks`.
     - Rewards `sleeveless` shells, silk camisoles, and slip dresses under blazers/cardigans; models 1-piece thermal coverage ($1.65 \cdot w_{\text{one-piece}} + \beta_{\text{boot}}$ in cool weather $\le 13^\circ\text{C}$, warm-weather floor $\ge 17^\circ\text{C}$ for unlayered lightweight dresses); scores hemline-to-shaft footwear geometry; provides pack-specific Capsule Bridge presets and orphan diagnostics.
2. **Visual-Recipe Triptych Baker & 3-Tier CV Seam Slicer (`src/lib/lookbook/triptych-baker.ts`, `services/enrichment-worker`):**
   - **Submodular MMU + Calibration-Seeding Selector:** Maximizes normalized score + new hero garment coverage + feature dispersion + a **Calibration Lane Deficit Bonus** so every feasible `StyleLaneId` reaches `>= 2` lookbooks within 2–3 triptych calls, unlocking immediate Per-Lane Taste Calibration duels.
   - **2-Image Multimodal Prompting (`POST /compose-triptych-recipe`):** Sidecar composites the 3 outfits' cutouts head-to-toe into an annotated `1920×1080` 3-column recipe canvas separated by `12px` `#FFFFFF` dividers (`x = 640`, `x = 1280`), passing `[profile_ref, recipe_sheet]` to eliminate cross-panel garment bleed.
   - **3-Tier CV Seam Detector & Saliency Framing (`POST /slice-triptych`):** Locates dividers via Tier-1 bright low-variance band (`col_lum > 225, col_std < 26`), Tier-2 uniform neutral/dark divider (`col_std < 12` + Sobel edge spikes), and Tier-3 minimum vertical gradient-energy seam; preserves 100% vertical head-to-shoe span using Sobel foreground centroid horizontal framing (or lateral edge-median padding when narrower than `9:16`) plus per-panel entropy/width QA checks.
   - **Atomic SQLite CAS Quota Ledger & Resumable Jobs:** `tryReserveRenderCredit` atomically reserves `1` credit per `16:9` triptych call (`3` lookbooks) in `users.db` prior to upstream dispatch, calls `releaseReservedRenderCredit` on upstream gateway error/timeout, supports BYOK bypass, and persists triplet-by-triplet state in `./data/users/{slug}/triptych_jobs.json`.

---

## 4. Locked-In Architecture Decisions

All foundational design decisions are locked in:

1. **Owner Tenant:** Display name **`Magio`**, slug **`magio`** (`./data/users/magio/`, `role: "admin"`), migrating the complete `v1.5` baseline verbatim with zero ranking/behavior deviation (`stylePack: "menswear"`).
2. **Cloudflare R2 Bucket:** Strictly **private** bucket named **`heimdall`** (no public `r2.dev` URL; all media served only through session-authenticated `/api/media/[...slug]`).
3. **Secrets Policy:** Never upload `secrets.local.json` to plaintext R2; keep server secrets in local `./data/system/secrets.local.json` and optional user BYOK overrides in `./data/users/{slug}/secrets.local.json`.
4. **Media Storage Architecture:** `MediaStore` interface (`src/lib/core/media-store.ts`) defaulted to **`R2MediaStore`** backed by a two-tier local cache (`128 MB` RAM LRU + `./data/cache/media/` disk tier), with `LocalDiskMediaStore` fallback; SQLite DBs remain local in WAL mode with `VACUUM INTO` backups to R2.
5. **Wardrobe Style Packs on Onboarding:** Selectable **`menswear` / `womenswear`** (plus **`unisex`**) during user onboarding (`userProfile.stylePack`), integrating `HD-028` cleanly while keeping `Magio`'s menswear scoring 100% unchanged.
6. **Network Exposure:** **Public HTTPS behind Cloudflare Tunnel** — `Secure` cookies via `X-Forwarded-Proto`, `CF-Connecting-IP` attribution, rate limiting on `/login`, `/invite/*`, and `/api/*`, `Cache-Control: private` media headers, and optional Cloudflare Access trusted-header support.
7. **LLM / Image Key Billing Model:** **Shared server quota + optional per-user BYOK override** — invited users draw against admin-assigned `daily_render_quota` using the host server's shared gateway key, with optional user-owned key overrides in `./data/users/{slug}/secrets.local.json`.
8. **Phase 3 Sidecar Hardware Profile:** **CPU-only Docker host** running `rembg` ONNX (`u2net_cloth_seg` / `isnet-general-use`) CPU inference with idle model unload, Docker CPU share caps, and pure-Python OKLab matte fallback.

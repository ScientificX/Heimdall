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
| **Python Enrichment Worker Sidecar** | `services/enrichment-worker/` *(new)*, `docker-compose.yml` | Containerized FastAPI service on internal Docker network (`http://enrichment-worker:8090`, no host port exposed). Implements `/normalize-batch`, `/segment-and-oklch`, and `/slice-triptych` using Pillow, NumPy, SciPy, scikit-learn, and `rembg` ONNX models (`u2net_cloth_seg` / `isnet-general-use`, CPU-safe with optional GPU ONNX Runtime; pure-Python OKLab border-seeded matte fallback when ONNX is disabled). |
| **VLM Garment Tagger** | `src/lib/garment-tagger.ts` *(new)* | Calls Gemini Direct SDK (`gemini-2.5-flash`) or configured CLIProxyAPI endpoint with a Zod-verified JSON schema matching `Garment` + `rotation_needed_cw`, `is_duplicate_of`, and `is_multi_item_photo`. Batches bulk uploads via `3×3` contact sheets and supports single-item auto-tagging on `POST /api/upload`. |
| **Enrichment Job Orchestrator** | `src/lib/enrichment-jobs.ts` *(new)*, `src/app/api/enrichment/route.ts` *(new)* | Manages persistent resumable job states (`queued -> normalizing -> tagging -> segmenting -> awaiting_review -> committed | failed`) inside per-user `enrichment_jobs.json`, enforcing upload size/magic-byte validation (`<= 15 MB` per image, ZIP bomb bounds) and logging correlated `traceId` steps. |
| **Upgraded Single-Item Upload** | `src/app/api/upload/route.ts` | Replaces static `hexFallback` / `segmented = 0` inserts with server-side worker cutout segmentation + 3-cluster OKLab K-Means swatches (plus optional VLM pre-fill), elevating user uploads to the same fidelity as the seeded catalog. |
| **Onboarding & Review Grid UI** | `src/components/OnboardingEnrichmentView.tsx` *(new)*, `src/components/ClosetAndSimulator.tsx` | Drag-and-drop ZIP/multi-photo uploader showing real-time stage progress and a **Review & Confirm** grid: side-by-side original card vs. `800×960` transparent cutout, clickable `90°` rotation button, duplicate suppress toggle, swatch dots, and editable metadata before SQLite commit. |
| **Starter Lookbook Triptych Baker** | `src/lib/triptych-baker.ts` *(new)* | After closet commit + `profile_ref.jpg` + `userProfile` persona save, selects 12–18 high-versatility outfits across active `DayMode`s, packs 3 outfits per `16:9` gateway prompt, dispatches to the sidecar's `/slice-triptych` divider detector, writes `lookbooks/*.webp`, and inserts records into `lookbooks` + `seed_catalog.json`. |

---

## 2. Multi-User Self-Hosted Architecture

### 2.1 Recommended Isolation Model: Directory-per-User Tenancy

Instead of retrofitting a `user_id` column into every SQL query across `src/lib/db.ts` (which risks accidental cross-tenant data leakage and single-DB SQLite write lock contention), Heimdall adopts **directory-per-user isolation** anchored by a lightweight shared system directory:

```text
./data/
├── system/
│   ├── users.db                  # users, sessions, invite_tokens, daily_render_usage
│   ├── global_config.json        # shared gateway URLs, OpenSearch endpoint, invite policy, quotas
│   └── secrets.local.json        # server-level API keys, session HMAC secret, OpenSearch auth
└── users/
    ├── owner/                    # Existing single-user ./data/* migrated cleanly with zero data loss
    │   ├── wardrobe.db           # Isolated 7-table SQLite WAL DB
    │   ├── config.json           # User location, commute hours, persona, flags, per-lane weights
    │   ├── secrets.local.json    # Optional user BYOK overrides (Gemini / CLIProxy key)
    │   ├── seed_catalog.json
    │   ├── bake_queue.json
    │   ├── antigravity_jobs.json
    │   ├── enrichment_jobs.json
    │   ├── reference/profile_ref.jpg
    │   ├── garments/{cards,cutouts}/
    │   └── lookbooks/
    └── guest_user/               # Completely isolated second user area
        └── ...
```

**Architectural Benefits:**
- **Strict Tenant Isolation**: Personal selfies (`profile_ref.jpg`), full-body lookbooks, wear logs, and taste weights cannot cross user directory boundaries even under query bugs.
- **Zero Cross-User SQLite Contention**: One user's heavy closet import or calibration reset never stalls another user's `/api/state` ranking.
- **Trivial Backup & Deletion**: Exporting or deleting an account is a self-contained copy or removal of `./data/users/{userSlug}/`.

```mermaid
flowchart TB
  userA["User A (Phone / Desktop)"] --> mw["Next.js Middleware (Session Cookie -> Verified userId)"]
  userB["User B (Phone / Desktop)"] --> mw

  mw --> routes["App & API Routes (/api/state, /actions, /media, /enrichment, /upload, /admin)"]
  routes --> tenantMgr["Tenant Context Manager (LRU DB & Config Pool keyed by userId)"]

  tenantMgr --> sysDB["./data/system/users.db & global_config.json"]
  tenantMgr --> dirA["./data/users/userA/*"]
  tenantMgr --> dirB["./data/users/userB/*"]
  routes --> worker["Enrichment Sidecar (ONNX Cutout + OKLCH + Triptych Slicer)"]
  routes --> imgen["Shared or BYOK VLM / Imgen Gateway (Per-User Daily Quota)"]
  routes -. "userId-tagged telemetry" .-> os["Shared OpenSearch"]
```

---

### 2.2 Authentication, Invites & Access Boundaries

- **Account Store (`./data/system/users.db`)**:
  - `users`: `id TEXT PK`, `slug TEXT UNIQUE`, `display_name TEXT`, `password_hash TEXT`, `role TEXT` (`"admin" | "member"`), `daily_render_quota INTEGER`, `status TEXT` (`"active" | "disabled"`), `created_at TEXT`.
  - `sessions`: `token_hash TEXT PK`, `user_id TEXT`, `expires_at TEXT`, `user_agent TEXT`, `created_at TEXT`.
  - `invites`: `id TEXT PK`, `code_hash TEXT UNIQUE`, `created_by TEXT`, `daily_render_quota INTEGER`, `expires_at TEXT`, `redeemed_by TEXT`, `redeemed_at TEXT`.
  - `render_usage`: `user_id TEXT`, `usage_date TEXT`, `count INTEGER`, `PRIMARY KEY (user_id, usage_date)` (server-side quota accounting even when lookbook rows are deleted or re-rolled).
- **Security Controls**:
  - Passwords hashed with Node built-in `crypto.scryptSync` + per-user 16-byte random salt (`timingSafeEqual` verification).
  - Session tokens are random 32-byte URL-safe strings stored SHA-256 hashed in `sessions` and delivered via `HttpOnly; SameSite=Lax; Path=/` cookies (`Secure` set automatically behind TLS/X-Forwarded-Proto).
  - Optional trusted-header SSO support (`global_config.auth.trustedHeader`) for Tailscale / Authelia / Authentik deployments when explicitly enabled.
  - **Invite-Only Onboarding (`/invite/[code]`, `/login`, `/admin`)**: Admins generate single-use time-bounded invite links with pre-assigned daily imgen quotas; no unauthenticated public sign-up is open by default.
  - **Authenticated Media Boundary (`GET /api/media/[...slug]`)**: Enforces valid session (`401` otherwise), resolves paths strictly inside `getUserDataDir(user.id)` (`403` on traversal), keys in-memory `MEDIA_CACHE` by `${user.id}:${resolvedPath}`, and switches response headers to `Cache-Control: private, max-age=604800` so shared proxies never cache private selfies or lookbooks.

---

### 2.3 Refactoring Single-Tenant Singletons to Tenant Contexts

| Module | Current Global Singleton Coupling | Multi-Tenant Target Design |
| :--- | :--- | :--- |
| **`src/lib/config.ts`** | Single `getDataDir()`, `cachedConfig`, `cachedMtimeMs` | Separate `loadGlobalConfig()` / `loadSystemSecrets()` vs. `loadUserConfig(userId)` (`Map<userId, { cfg, mtimeMs }>`). Add `userProfile` schema (`displayName`, `stylePack`, `heightCm`, `buildDescription`, `appearanceNotes`, `backdropSetting`). |
| **`src/lib/db.ts`** | Single `dbInstance`, `dbRevision`, `garmentsCache`, `lookbooksCache`, `affinityCache`, `archivedCache` | Introduce `TenantDbPool` (`Map<userId, TenantDbContext>`, LRU cap e.g. `16` open SQLite connections with idle close). Pass explicit `userId` into every DB helper. |
| **`src/app/api/state/route.ts` & `actions/route.ts`** | Module-global `todaySolveCache`, `cachedWeekPlan`, `cachedAnalyticsReport` | Derive `user` strictly from verified session cookie (never body/query param); prefix all cache keys with `${user.id}|`; bound cache sizes. |
| **`src/lib/weather.ts`** | Single global `weatherCache` object | Key `weatherCache` as a `Map<"${lat},${lon},${officeTempC}", { ts, days }>` so users in different cities never invalidate each other. |
| **`src/lib/bake-queue.ts`, `lookbook-gen.ts`, `antigravity-bridge.ts`** | Hardcoded physical appearance (`"curly afro hair, moustache, ~170 cm"`), `"Dublin Georgian street-style"`, global `./data/bake_queue.json`, Antigravity workspace prompt assumptions | Construct lookbook prompts dynamically from `userConfig.userProfile` + `userConfig.location.city` + `${userDir}/reference/profile_ref.jpg`; store queues/jobs inside `${userDir}/`; restrict Antigravity Bridge to `role === "admin"` when `ANTIGRAVITY_LS_ADDRESS` is present, while normal users use Live Gateway (`CLIProxyAPI` / Gemini / BYOK) governed by per-user daily quotas. |
| **`src/lib/logger.ts` & `opensearch-sink.ts`** | Shared `./data/logs/heimdall-*.jsonl` with no `userId` dimension; all logs visible in Settings | Add `userId` keyword field to `StructuredLogEntry` and `heimdall-logs-template`; restrict system-wide log browsing/OpenSearch admin ops to `role === "admin"`, and scope member log views to `entry.userId === user.id`. |

---

### 2.4 De-Hardcoding Personal Wardrobe Assumptions in Engine & UI

An audit of `src/lib/engine.ts`, `src/lib/taste-calibrator.ts`, `src/components/`, and `src/app/` identified personal IDs and city assumptions that must become dynamic/attribute-driven so any new user's wardrobe scores accurately:

1. **Dynamic Visual Twins (`VISUAL_TWIN_GROUPS`)**: Replace static IDs (`ct_white_twill_classic`, `zip_094`, `ct_black_pique_polo`, etc.) with automatic similarity grouping (`(category, subcategory, colorFamily, pattern)` with `oklchDeltaE < 0.045`), plus optional per-garment `twinGroup` field in `garments` for user overrides.
2. **Attribute-Based Evening Outer Gate (`EVENING_BLOCKED_OUTER_IDS`)**: Replace `zip_068`/`zip_034`/`zip_065`/`zip_066` checks with attribute predicates: `category === "outerwear" && formality <= 2 && ["windbreaker", "puffer", "track_jacket", "anorak"].includes(subcategory)`.
3. **Hero Colour & Cut Harmonies**: Generalize ID-specific bonuses/blocks (`zip_039`, `zip_064`, `chat_camel_houndstooth_coat`, `zip_070`, `zip_037`, `zip_012`, `zip_058`, `zip_063`, `zip_075`, `zip_069`) into colour-family/pattern/OKLCH rules (e.g., `burgundy_plum` tailored layer + `white` base + `navy` trousers; houndstooth outer/blazer + `green` or neutral high-contrast top; `slim_tapered` hem vs. boots check already uses attributes).
4. **Dynamic Trip Anchors & Closet Gap Benchmarks**:
   - In `packTripCapsule()`, pick the highest-versatility rain-safe footwear and overcoat (`avgTemp <= 12°C`) dynamically from the user's catalog instead of `shoe_black_chelsea` / `chat_charcoal_coat`.
   - In `analyzeClosetUtilizationAndOrphans()`, synthesize missing neutral bridge trousers (`grey wool`, `cream_stone chino`, `brown wool/twill`) dynamically when the user lacks clean owned items in those palettes rather than referencing `wish_mid_grey_flannel`.
5. **UI & Route Copy Generalization**: Rename `mark_ct_delivered` -> `mark_incoming_delivered` (keeping backwards-compatible alias during migration), render `config.location.city` dynamically in weather headings, and avoid hardcoded filesystem paths in [QueuesHubView.tsx](file:///Users/qdanov/development/heimdall/src/components/QueuesHubView.tsx) and [ControlPlaneView.tsx](file:///Users/qdanov/development/heimdall/src/components/ControlPlaneView.tsx).

---

## 3. Phased Delivery & Migration Plan

| Phase | Scope | Key Deliverables & Exit Verification |
| :---: | :--- | :--- |
| **Phase 1: Engine & Persona Generalization** | De-hardcode personal IDs, location text, and prompt likeness strings | `userProfile` Zod config, attribute-based twin/outer/hero rules, `mark_incoming_delivered`. Regression check confirms top-5 rankings on existing catalog match baseline. |
| **Phase 2: Multi-User Tenancy, Auth & Data Migration** | Build `users.db`, session middleware, `TenantDbPool`, Admin invites, and migrate existing data | Idempotent `scripts/migrate-to-multiuser.mjs` moves `./data/*` into `./data/users/{ownerSlug}/` after creating a pre-flight backup. Security tests confirm User B receives `401`/`403`/`404` on User A `/api/media/*` and `/api/state`. |
| **Phase 3: Cross-Platform Enrichment Worker & Upload Upgrade** | Containerized Python worker (`rembg` + OKLab + sheets) + VLM tagger + Review UI | Upload ZIP of sample garments + run single-item upload; verify `800×960` transparent WebPs (`segmented = 1`), 3-cluster OKLCH swatches, rotation/duplicate flags, and clean Linux Docker execution (`docker compose up --build`). |
| **Phase 4: Starter Triptych Baker & Quotas** | 3-up starter lookbook baker, divider slicing, and per-user daily render caps | Invited User B completes onboarding, generates 3–6 starter triptychs within daily quota, runs Per-Lane Taste Calibration in isolation, and verifies owner closet remains completely untouched. |

---

## 4. Design Decisions to Confirm Before Implementation

Before writing implementation code for Phases 1–4, confirm these four configuration choices:

1. **Wardrobe Taxonomy Pack for Additional Users**: Menswear categories/vetoes only initially, or add a selectable `stylePack` (`menswear` | `womenswear` | `unisex` covering dresses, skirts, jumpsuits, heels/flats, bags)?
2. **Server Network Exposure**: Tailscale / LAN-only (`http://...` with optional TLS via `tailscale serve`), or public internet exposure behind Caddy / Nginx / Cloudflare Tunnel (`HTTPS`, rate-limiting, `Secure` cookies)?
3. **LLM / Image Key Billing Model**: Invited users share the host server's CLIProxyAPI / Gemini key under admin-assigned daily quotas, strict per-user Bring-Your-Own-Key (BYOK), or shared quota with optional BYOK override?
4. **Server Hardware Profile**: CPU-only Docker host (`u2net_cloth_seg` / `isnet-general-use` ONNX CPU inference) vs. NVIDIA GPU acceleration?

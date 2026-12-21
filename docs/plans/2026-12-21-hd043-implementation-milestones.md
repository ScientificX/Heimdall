# HD-043 Implementation Milestones — Agent-Executable Runbook (M01–M14)

- **Status:** Proposed
- **Date:** `2026-12-21`
- **Repo Baseline:** `fea8674` (`main`, plus awareness of `HD-046` solver optimization and `HD-047` `src/components/mobile/MobileClosetView.tsx`)
- **Backlog IDs:** `HD-043`
- **Related / Supersedes:** Companion execution runbook for [`2026-12-19-wardrobe-driven-purchase-intelligence.md`](2026-12-19-wardrobe-driven-purchase-intelligence.md); coordinates with [`2026-12-21-hd046-implementation-milestones.md`](2026-12-21-hd046-implementation-milestones.md) (`HD-046` `P01`–`P02` solver & `P11` worker); synced with [`../ROADMAP_AND_BACKLOG.md`](../ROADMAP_AND_BACKLOG.md)
- **Execution Order:** `M01` → `M02` → `M03` → (`M04` ∥ `M09`) → `M05` → `M06` → `M07` → `M08` → `M10` → `M11` → `M12` → `M13` → `M14`

---

## 1. Context & Product-Direction Rationale

The architecture and product decisions for **HD-043 (Wardrobe-Driven Purchase Intelligence & Deal Scout)** are locked in [`2026-12-19-wardrobe-driven-purchase-intelligence.md`](2026-12-19-wardrobe-driven-purchase-intelligence.md) (§1–§8). However, its 8 high-level slices (`S0`–`S7`) each bundle multiple subsystems, schema changes, UI migrations, and adapter contracts—too broad to hand cleanly to an implementation agent in one shot.

This runbook breaks `S0`–`S7` into **14 bounded, single-PR / single-commit milestones (`M01`–`M14`)**:
- Each milestone touches roughly **3–8 files**, has **zero live-network test dependencies**, and leaves `main` green and shippable when merged.
- It is **tool-agnostic**: any coding agent can execute a single milestone given only its section (`Mxx`), [`AGENTS.md`](../../AGENTS.md), and the linked blueprint sections.
- No extra workflow tooling or orchestration wrapper is required.

---

## 2. Locked Decisions, Non-Goals & Standing Guardrails

All product decisions locked in [`2026-12-19-wardrobe-driven-purchase-intelligence.md`](2026-12-19-wardrobe-driven-purchase-intelligence.md) §2 and §8 apply verbatim. In addition, **every milestone agent must obey these standing guardrails**:

1. **Acyclic runtime boundaries** ([`tests/invariants/architecture-boundaries.test.ts`](../../tests/invariants/architecture-boundaries.test.ts)):
   - Strict one-way layering: `src/types` → `src/shared` → `src/lib/styling` → `src/lib/purchasing` → `src/lib/{actions,jobs}`.
   - Use relative imports inside `src/types/**`, `src/shared/**`, and `src/lib/**` so standalone Node scripts run cleanly.
   - `src/components/**` and `src/hooks/**` must **never** import `src/lib/**`.
   - `src/lib/styling/**` must **never** import `src/lib/purchasing/**`. Share pure keys/taxonomies via `src/shared/`.
2. **Fail-closed multi-tenancy, SQLite WAL & cache hygiene:**
   - Every non-public `/api/*` route calls `requireAuthUser(req)` (or `requireAdminUser(req)`) and wraps work in `runWithTenant(auth.user, ...)`.
   - Adding `src/app/api/purchase/route.ts` (`M06`) increments the asserted `routes.length` in [`tests/invariants/design-system.test.ts`](../../tests/invariants/design-system.test.ts) from `18` to `19`.
   - Never add `purchase_*` tables to `seed_catalog.json` (`syncCatalogFromSeedIfChanged()` replays it with `INSERT OR REPLACE`).
   - Keep `BEGIN IMMEDIATE ... COMMIT` blocks strictly synchronous (no `await` inside transactions).
   - Writes to `purchase_source_cursors` and unchanged price-check observations must **not** call `invalidateContextCaches()` or bump `getDbRevision()`.
   - Store any new server-side in-memory singleton cache on `globalThis`, key it by tenant identity + revision + digests, and register cleanup in `clearHeimdallGlobals()` ([`tests/helpers/env.ts`](../../tests/helpers/env.ts)).
3. **Design System & Mobile Parity (`HD-047`):**
   - Read [`docs/DESIGN_SYSTEM.md`](../DESIGN_SYSTEM.md) before editing any `.tsx` or `.css` file (`0px` border radius, `0ms` snap states, no `backdrop-blur*`, soft `shadow-*`, ambient gradients, `transition-all`, `duration-*`, or `hover:scale-*`; reuse `DialogSurface` and `FoldRegion`).
   - `<768px` mobile Closet ([`src/components/mobile/MobileClosetView.tsx`](../../src/components/mobile/MobileClosetView.tsx)) currently mounts `ClosetSimulatorTab` and imports `SIM_PRESETS`. [`tests/invariants/mobile-feature-parity.test.ts`](../../tests/invariants/mobile-feature-parity.test.ts) enforces 100% desktop-vs-mobile `/api/actions` parity and `AtelierRouteState` key consumption. Both desktop (`ClosetAndSimulator.tsx`) and mobile (`MobileClosetView.tsx`) plus `mobile-feature-parity.test.ts` **must cut over together in `M08`**.
4. **Zero-`.env`, Safety & Offline Tests:**
   - Never introduce `.env` files. Config lives in `data/system/global_config.json` and `data/users/<slug>/config.json`, always honoring `process.env.HEIMDALL_DATA_DIR`.
   - Every unit, API, and adapter test runs offline with `createTestWorkspace()`, `stubFetch()`, and fake CDP transports—zero `./data/` mutations and zero live internet calls.
   - Never solve, click through, wait out, or bypass CAPTCHAs, Cloudflare Turnstile, login walls, or `403` anti-bot challenges; surface explicit `unavailable_challenge` status instead.
   - Never touch unrelated files in the working tree or run live/remote-mutating infra commands.

---

## 3. Dependency Graph & Parallelism Map

```mermaid
flowchart LR
  M01["M01 S0a: StylingModel v1"] --> M02["M02 S0b: Explicit Context"]
  M02 --> M03["M03 S1a: Purchase Types + Enum"]
  M03 --> M04["M04 S1b: evaluatePurchase Core"]
  M03 --> M09["M09 S4a: Config + SSRF + Mapper"]
  M04 --> M05["M05 S2a: Needs + DB Tables"]
  M05 --> M06["M06 S2b: GET /api/purchase"]
  M06 --> M07["M07 S3a: Desk UI + Router"]
  M07 --> M08["M08 S3b: Cutover + Delete Presets"]
  M08 --> M10["M10 S4b: Offer Inbox + Settings"]
  M09 --> M10
  M10 --> M11["M11 S5: Watchlist + web_scout"]
  M11 --> M12["M12 S6a: HTTP Adapters"]
  M12 --> M13["M13 S6b+c: CDP Zara + Primark"]
  M13 --> M14["M14 S7: Feedback Replay + Docs"]
```

| Milestone | Slice | Title | Depends On | Parallelizable With | Shared Hub Files to Serialize |
| :---: | :---: | :--- | :---: | :---: | :--- |
| **`M01`** | `S0a` | `StylingModel` `v1` Contract, Registry & Digest Harness | — | — | `src/types/index.ts` |
| **`M02`** | `S0b` | Thread Explicit `{ model, taste, env }` (`0-Diff` Parity) | `M01` | — | `src/lib/styling/engine.ts` |
| **`M03`** | `S1a` | Purchase Domain Types & `requiredGarmentId` Enumeration | `M02` | — | `src/types/index.ts`, `src/lib/styling/engine.ts` |
| **`M04`** | `S1b` | Pure `evaluatePurchase()` Core & Transitional Adapter | `M03` | **`M09`** | — *(disjoint from `M09`)* |
| **`M05`** | `S2a` | `purchase_briefs` / `purchase_feedback` & `derivePurchaseNeeds()` | `M04` | `M09` | `src/lib/db/schema.ts`, `src/lib/db/repositories.ts` |
| **`M06`** | `S2b` | `GET /api/purchase` (`needs`), Brief/Dismiss Actions & Cache | `M05` | `M09` | `src/app/api/actions/route.ts` |
| **`M07`** | `S3a` | Shared Taxonomy, `?csec=acquisition` Router & Desk Components | `M06` | `M09` | — *(disjoint from `M09`)* |
| **`M08`** | `S3b` | Desktop + Mobile Cutover (`HD-047`-Safe) & Delete Hardcodes | `M07` | — | `src/types/outfit.ts`, `src/lib/styling/style-packs.ts` |
| **`M09`** | `S4a` | Sizing/CPW Config, SSRF Guard & Zero-VLM Taxonomy/OKLab Mapper | `M03` | **`M04`–`M07`** | `src/types/config.ts`, `src/lib/core/config-schemas.ts` |
| **`M10`** | `S4b` | `purchase_offers`, Offer Inbox, Decision Sheet & Settings | `M08`, `M09` | — | `src/lib/db/schema.ts`, `src/lib/db/repositories.ts` |
| **`M11`** | `S5` | Price Observations, `"web_scout"` Pool, Refresh Job & Watchlist | `M10` | — | `src/lib/db/schema.ts`, `src/lib/jobs/handlers.ts` |
| **`M12`** | `S6a` | `OfferSource` Contract, Cursors, `scout_sources` & HTTP Adapters | `M11` | — | `src/lib/db/schema.ts`, `src/lib/jobs/handlers.ts` |
| **`M13`** | `S6b+c` | External-CDP `zara_ie`, Catalogue `primark_ie` & `/admin` Sources | `M12` | — | `src/app/api/admin/route.ts` |
| **`M14`** | `S7` | Purchase-to-Closet Outcome Linking, Wear Replay & Final Docs | `M13` | — | `docs/*`, `AGENTS.md` |

> [!WARNING]
> **Serialize these shared hub files:** Never run two concurrent branches that both edit `src/types/index.ts`, `src/lib/db/schema.ts`, `src/lib/db/repositories.ts`, `src/app/api/actions/route.ts`, or `src/lib/jobs/handlers.ts`. Notice `M09` is intentionally disjoint from `M04`–`M07` so it can run in parallel once `M03` lands.

---

## 4. Detailed Agent Milestones (`M01` – `M14`)

### `M01` (`S0a`) — `StylingModel` `v1` Contract, Registry & Canonical Digest Harness

- **Slice & Prerequisites:** `S0a` · Depends on: none.
- **Goal:** Define the immutable `StylingModel` `v1` contract, rubric registry, and canonical SHA-256 digest functions with golden digest pinning tests—without altering `engine.ts` yet.
- **In-Scope Files:**
  - *Create:* `src/types/styling-model.ts`, `src/lib/styling/styling-model.ts`, `tests/lib/styling/styling-model.test.ts`
  - *Modify:* `src/types/index.ts` (re-export `styling-model.ts`)
  - *Out of scope:* Do **not** modify `src/lib/styling/engine.ts`, any UI, or any scoring math.
- **Implementation Checklist & Traps:**
  - Implement `StyleModelVersion`, `StylingModelRubric`, `ResolvedStylingModel`, `StylingTasteContext`, and `StylingEnvironmentContext` exactly per blueprint §4.0.
  - Implement canonical sorted-key JSON serialization so `styleModelDigest` and `calibrationDigest` (`sha256:<16-hex>`) are stable regardless of object insertion order.
  - Provide `resolveStylingModel(stylePack)` and `resolveStylingContextFromConfig(cfg, { affinityMap, archiveSignals, recencyReferenceMs, includeLookbookBonus })`.
  - Match every numeric constant in `src/lib/styling/engine.ts` (`lines 255–687, 860–916`) verbatim so `M02` is a zero-diff substitution.
  - Keep imports strictly relative inside `src/types/**` and `src/lib/**`.
- **Acceptance Criteria:**
  - Pinned `styleModelDigest` values exist for `menswear`, `womenswear`, and `unisex`.
  - Mutating any rubric weight/cap/threshold changes `styleModelDigest` (test verifies sensitivity).
  - Mutating `tasteProfile` or `affinityMap` changes `calibrationDigest` without altering `styleModelDigest` or `styleModelVersion`.
  - Zero behavior change anywhere in runtime scoring.
- **Required Docs in Commit:** None required yet (runtime threading lands in `M02`); note in final summary that `docs/LOW_LEVEL_DESIGN.md` updates with `M02`.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/styling/styling-model.test.ts tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M02` (`S0b`) — Thread Explicit `{ model, taste, env }` Through Scoring (`0-Diff` Parity)

- **Slice & Prerequisites:** `S0b` · Depends on: `M01`.
- **Goal:** Replace internal `loadConfig()` calls and inline numeric rubric constants inside `scoreOutfitCandidate()`, `generateRankedOutfits()`, and `filterEligibleGarments()` with explicit `{ model, taste, env }` resolved once at outer boundaries, preserving **exact `0-diff` parity**.
- **In-Scope Files:**
  - *Modify:* `src/lib/styling/engine.ts`, `src/lib/styling/planners.ts`, `src/lib/styling/analytics.ts`, `src/app/api/state/route.ts`, `src/lib/jobs/scheduler.ts` *(verify exact path if relocated)*, `src/lib/lookbook/triptych-baker.ts`, `docs/LOW_LEVEL_DESIGN.md`
  - *Modify/Extend:* `tests/lib/styling/styling-model.test.ts` (add zero-`loadConfig()` check + `0-diff` golden parity test across 5 modes × 3 style packs)
  - *Out of scope:* Do **not** alter scoring rules, weights, caps, `SIM_PRESETS`, or `getBridgeArchetypes()`.
- **Implementation Checklist & Traps:**
  - Coordinate cleanly with any `HD-046` `P01`–`P02` edits in `engine.ts` (`docs/plans/2026-12-21-hd046-implementation-milestones.md`): honor `taste.recencyReferenceMs` (falling back to `Date.now()` once per solve when `undefined`, and disabling recency penalty when `null`) and `taste.includeLookbookBonus` (defaulting `true` for live ranking).
  - Resolve `{ model, taste, env }` once at each outer entry point (`/api/state`, `planners.ts`, `analytics.ts`, `scheduler.ts`, `triptych-baker.ts`) and pass explicitly down.
  - Keep optional legacy parameter fallback on outer helpers only if needed so untouched unit tests continue compiling—never call `loadConfig()` inside the inner candidate scoring loop.
- **Acceptance Criteria:**
  - `scoreOutfitCandidate()` and `generateRankedOutfits()` make zero internal `loadConfig()` calls when given explicit `{ model, taste, env }`.
  - Top-75 across all 5 `DayMode`s and 5-day week plan are `0-diff` identical across `menswear`, `womenswear`, and `unisex`.
  - `scripts/verify/style-packs.mjs` passes.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` with the `StylingModel` `v1` contract and 3-digest provenance (`styleModelDigest`, `calibrationDigest`, `purchasePolicyVersion`).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  # If live ./data/ baseline snapshot exists:
  # node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json
  ```

---

### `M03` (`S1a`) — Purchase Domain Types & `requiredGarmentId` Engine Enumeration

- **Slice & Prerequisites:** `S1a` · Depends on: `M02`.
- **Goal:** Introduce `src/types/purchase.ts` contracts and add `enumerateEligibleOutfitsForCandidate()` to `src/lib/styling/engine.ts` enforcing normal eligibility gates **without** `lockedIds` bypasses.
- **In-Scope Files:**
  - *Create:* `src/types/purchase.ts`, `tests/lib/styling/candidate-enumeration.test.ts`
  - *Modify:* `src/types/index.ts` (re-export `purchase.ts`), `src/lib/styling/engine.ts`
  - *Out of scope:* Do **not** create `evaluatePurchase()`, UI, or DB tables yet.
- **Implementation Checklist & Traps:**
  - Add all domain types from blueprint §4.1 (`AttributeProvenanceSource`, `AttributeConfidence`, `TrackedAttribute`, `WardrobeNeedKind`, `NeedConstraintSpec`, `NeedEvidence`, `WardrobeNeed`, `PurchaseItemSpec`, `SizeMatchStatus`, `OfferSizeVariant`, `PurchaseOffer`, `PurchaseFitVerdict`, `OfferPriceDecision`, `PurchaseReasonCode`, `ReservationPriceSummary`, `PurchaseEvaluation`).
  - Add `enumerateEligibleOutfitsForCandidate()` in `engine.ts` with:
    - `lockedIds = new Set<string>()` so `passesSharpTailoringGate`, `passesWarmWeatherOnePieceGate`, `passesDelicateHemRainGate`, `officeFriendly`, `evening_drinks` outer blocks, and suede-in-rain shield apply identically to owned garments.
    - `taste = { ...baseTaste, recencyReferenceMs: null, includeLookbookBonus: false }` on **both** `without` and `with` runs.
    - No `16/14/24/5` display pool truncation on partner slots; deterministic ID-sorted traversal capped at `MAX_MODE_COMBINATIONS = 25_000`, setting `exact: false` when hit.
    - Canonical deduplication via `computeTwinKeyFromIds(garmentIds, twinMap)`.
  - Do **not** alter `generateRankedOutfits()` display behavior.
- **Acceptance Criteria:**
  - Pinned jeans still fail `sharp_tailoring` and unlayered summer dresses still fail `11°C` when passed as `requiredGarmentId`.
  - Pre-rendered owned lookbooks receive zero `+2.2` bonus during enumeration.
  - Budget-capped traversal deterministically returns `{ exact: false, evaluatedCombinations: 25_000 }`.
  - `tests/invariants/architecture-boundaries.test.ts` stays green.
- **Required Docs in Commit:** None required yet (evaluator contract documented in `M04`).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/styling/candidate-enumeration.test.ts tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M04` (`S1b`) — Pure `evaluatePurchase()` Core & Transitional `simulate_purchase` Adapter

- **Slice & Prerequisites:** `S1b` · Depends on: `M03`. *(Can run in parallel with `M09`.)*
- **Goal:** Build the pure, deterministic `evaluatePurchase()` engine with versioned weather benchmarks, `with`/`without` marginal lift, continuous OKLab overlap, rotation-share wear range, 3-tier `reservationPrice`, and orthogonal `fit`/`offerDecision` verdicts; wire a transitional adapter behind the existing `simulate_purchase` action so current UI stays unbroken until `M08`.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/benchmarks.ts`, `src/lib/purchasing/evaluate.ts`, `tests/lib/purchasing/evaluate.test.ts`
  - *Modify:* `src/lib/styling/planners.ts` (keep `simulatePurchaseUnlock` signature only as needed or delegate in action), `src/lib/actions/wardrobe.ts` (transitional adapter mapping `PurchaseEvaluation` → legacy `simulate_purchase` shape), `docs/LOW_LEVEL_DESIGN.md`
  - *Out of scope:* Do **not** delete `SIM_PRESETS`, `ClosetSimulatorTab.tsx`, or add DB tables/new API routes.
- **Implementation Checklist & Traps:**
  - Implement `BENCHMARK_DRY_MILD_V1` (`11°C` dry), `BENCHMARK_WET_COOL_V1` (`8°C`, rain), `BENCHMARK_WARM_DRY_V1` (`19°C` dry) and scenario weights `(0.55, 0.25, 0.20)` per blueprint §4.4.
  - Implement required-attribute readiness check: any `null` or `"unknown"` required field returns `evaluable: false`, `missingRequiredFields`, `fit: "weak"`, `offerDecision: "watch"`, `reasons: ["incomplete_attributes"]`.
  - Implement top-5 marginal lift ($\Delta U$), continuous OKLab overlap similarity ($O \in [0, 1]$, visual twins clamped `>= 0.92`), rotation-share wear range (`p10`/`p50`/`p90`, `0` when `union85Plus === 0`—**no 4-wear floor**), and 3-tier `reservationPrice` (`user_target` → `wardrobe_role_median` over `>= 3` priced items in `category` → `null` / `no_target_cpw`).
  - Missing price yields `allInPriceMinor: null` and never `€150`.
  - `skip_overlap` triggers strictly on `maxSimilarity >= 0.82 && expectedScoreLift < 0.75 && rescuedOrphans.length === 0`.
  - Remember `src/lib/styling/**` must **never** import `src/lib/purchasing/**`; keep the transitional call in `src/lib/actions/wardrobe.ts`.
- **Acceptance Criteria:**
  - Identical inputs always yield identical `inputDigest` and output (zero `Math.random()` or `Date.now()`).
  - Unit tests cover all `fit`, `offerDecision`, `sizeMatch`, overlap-band, missing-cost, `no_target_cpw`, and `exact: false` truncation branches.
  - Existing `simulate_purchase` UI/API tests pass via the transitional adapter.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` with `evaluatePurchase()`, benchmark grid, wear/CPW/reservation-price math, and verdict matrix.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/purchasing/evaluate.test.ts tests/api/state-and-actions.test.ts tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M05` (`S2a`) — `purchase_briefs` / `purchase_feedback` Schema & Pure `derivePurchaseNeeds()`

- **Slice & Prerequisites:** `S2a` · Depends on: `M04`.
- **Goal:** Add the first two `wardrobe.db` purchase tables (`purchase_briefs`, `purchase_feedback`), shared semantic-key helpers, and the pure `derivePurchaseNeeds()` engine with zero hardcoded product names.
- **In-Scope Files:**
  - *Create:* `src/shared/purchase-keys.ts`, `src/lib/purchasing/needs.ts`, `tests/lib/purchasing/needs.test.ts`
  - *Modify:* `src/lib/db/schema.ts`, `src/lib/db/repositories.ts`, `src/lib/db/index.ts`
  - *Out of scope:* Do **not** touch `seed_catalog.json`, create `/api/purchase`, or edit UI components.
- **Implementation Checklist & Traps:**
  - Create `src/shared/purchase-keys.ts` (`buildNeedSemanticKey`, `isValidNeedSemanticKey`, `isValidOfferId`) so both `styling/analytics.ts` (`M08`), `purchasing/*`, and React components share key logic cleanly.
  - Add exact `purchase_briefs` and `purchase_feedback` DDL + indexes from blueprint §4.2 to `initializeSchema(db)` (idempotent `CREATE TABLE IF NOT EXISTS`).
  - Add synchronous repository helpers in `src/lib/db/repositories.ts` (re-exported from `src/lib/db/index.ts`).
  - Implement Bayesian mode-demand weighting ($\alpha = 10$, baseline prior `0.34 / 0.16 / 0.16 / 0.22 / 0.12`) and Rules A–D (`coverage`, `orphan_rescue`, `redundancy`, `explicit`), confidence tiers (`high` / `medium` / `low` / `explicit`), and dismissal filtering from blueprint §4.3.
  - Ensure output contains **zero** product names, brands, placeholder images, or guessed prices.
- **Acceptance Criteria:**
  - Strong coverage produces zero overconfident needs.
  - Thin closets (`< 8` items) emit `"low"` confidence only.
  - Real role deficits / blocked items emit inspectable evidence and stable `semanticKey`s.
  - Dismissed `semanticKey`s stay excluded until `undismiss_need`; explicit briefs appear with `confidence: "explicit"`.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` with `purchase_briefs` / `purchase_feedback` schemas and `heimdall.needs.v1` derivation rules.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/purchasing/needs.test.ts tests/lib/db/db.test.ts tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M06` (`S2b`) — Authenticated `GET /api/purchase` (`needs` View), Brief/Dismiss Actions & Cache

- **Slice & Prerequisites:** `S2b` · Depends on: `M05`.
- **Goal:** Expose `GET /api/purchase` (`view=needs` and initial `desk`/`watchlist` scaffolding), wire Zod-validated purchase brief/dismiss/ephemeral-eval actions into `/api/actions`, add a tenant-keyed `globalThis` cache, and verify auth/isolation boundaries.
- **In-Scope Files:**
  - *Create:* `src/app/api/purchase/route.ts`, `src/lib/actions/purchase.ts`, `tests/api/purchase.test.ts`
  - *Modify:* `src/app/api/actions/route.ts` (register `handlePurchaseActions`), `tests/helpers/env.ts` (clear cache in `clearHeimdallGlobals()`), `tests/invariants/design-system.test.ts` (update `routes.length` `18 → 19`)
  - *Out of scope:* Do **not** add purchase data to `/api/state` boot payload and do **not** add UI yet.
- **Implementation Checklist & Traps:**
  - `GET /api/purchase` must call `requireAuthUser(req)` and wrap all work in `runWithTenant(auth.user, ...)`. Emit `X-Heimdall-Trace-Id`, `Cache-Control: private, no-store`, `Vary: Cookie`.
  - Key the `globalThis` LRU cache by `(tenantId, wardrobeDbRevision, purchaseRevision, styleModelDigest, calibrationDigest, purchasePolicyVersion)`.
  - `src/lib/actions/purchase.ts` implements Zod-validated `evaluate_purchase_item`, `save_purchase_brief`, `archive_purchase_brief`, and `record_purchase_feedback` (`dismiss_need`, `undismiss_need`), returning `jsonTraced(...)`.
  - Verify `GET /api/state?view=boot` and `view=today` payloads remain untouched (preserving `HD-041` paint-first boot).
- **Acceptance Criteria:**
  - `GET /api/purchase` returns `401` unauthenticated, `400` on invalid `view` / malformed `need`, and isolates tenants strictly (cross-tenant brief/dismiss access fails).
  - Needs response contains zero product names, brands, images, or prices.
  - `tests/invariants/design-system.test.ts` passes with `routes.length === 19`.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` with `GET /api/purchase` and `/api/actions` purchase payloads.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/api/purchase.test.ts tests/invariants/design-system.test.ts tests/api/state-views.test.ts
  ```

---

### `M07` (`S3a`) — Shared Garment Taxonomy, `?csec=acquisition` Router & Acquisition Desk Components

- **Slice & Prerequisites:** `S3a` · Depends on: `M06`. *(Read [`docs/DESIGN_SYSTEM.md`](../DESIGN_SYSTEM.md) first.)*
- **Goal:** Extract non-inventory shared taxonomy constants, extend URL routing for `?csec=acquisition&need=...&offer=...`, and build the new Acquisition Desk components (`AcquisitionDeskView`, `AcquisitionNeedRail`, `AcquisitionDecisionSheet`, `ManualEvaluateSheet`) matching Graphic Realism tokens and concept boards—before deleting the legacy simulator files in `M08`.
- **In-Scope Files:**
  - *Create:* `src/shared/garment-taxonomy.ts`, `src/components/closet/AcquisitionDeskView.tsx`, `src/components/closet/AcquisitionNeedRail.tsx`, `src/components/closet/AcquisitionDecisionSheet.tsx`, `src/components/closet/ManualEvaluateSheet.tsx`
  - *Modify:* `src/shared/url-router.ts` (add `closetSection`, `purchaseNeed`, `purchaseOffer`; alias `?csec=simulator` → `"acquisition"`), `tests/shared/url-router.test.ts` *(verify exact filename)*
  - *Out of scope:* Do **not** delete `simulator-presets.ts`, `ClosetSimulatorTab.tsx`, or `getBridgeArchetypes()` yet (that happens atomically in `M08`).
- **Implementation Checklist & Traps:**
  - `src/shared/garment-taxonomy.ts` holds `CATEGORY_SUB_OPTIONS` (including footwear, dresses, and skirts—fixing the gap noted in `[M-25]`), `COLOR_FAMILY_CENTROIDS`, and `MODE_SHORT`—**zero** product names, brands, or prices.
  - Design strictly per blueprint §4.6 and concept assets in `docs/assets/purchase-intelligence-hd043/`:
    - Desktop: `~315px` `AcquisitionNeedRail` (`role="tablist"`, keyboard arrows, top 3 active needs + `FoldRegion` for `ALL NEEDS` / `LOW-EVIDENCE SIGNALS` / `DISMISSED`).
    - Mobile `<640px`: single active need with `01 / 03` prev/next stepper (`44px` touch targets, zero horizontal overflow at `320px`).
    - `ManualEvaluateSheet` inside `DialogSurface`: starts **completely blank** (no prefilled garment or `€150` price), supports screenshot drop/paste (`extractGarmentProfileFromFile`) and labels results `USER-SUPPLIED CANDIDATE`.
    - All mandatory empty states implemented (`NO CONFIDENT GAPS`, `NO MATCHING OFFERS IN ENABLED SOURCES YET`, `PRICE UNKNOWN`, `SET TARGET CPW`).
  - Zero `rounded-*` (other than `rounded-none`), `backdrop-blur*`, soft `shadow-*`, `transition-all`, `duration-*`, or `hover:scale-*`. Never import `src/lib/**` from components.
- **Acceptance Criteria:**
  - URL router parses/serializes `?tab=closet&csec=acquisition&need=...&offer=...` and maps legacy `?csec=simulator` cleanly.
  - All new components compile cleanly under `tsc --noEmit` and pass `design-system.test.ts` + `architecture-boundaries.test.ts`.
  - No hardcoded candidate preset appears anywhere in the new files.
- **Required Docs in Commit:** Update `docs/DESIGN_SYSTEM.md` **only if** introducing any new CSS class (prefer existing `.swiss-grid`, `.stock-tyvek`, `.chrome-cap-strip`, `.dymo-punch`, `.tab-secondary`, `.action-cell`, `DialogSurface`, `FoldRegion`).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/shared/ tests/invariants/design-system.test.ts tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M08` (`S3b`) — Desktop + Mobile Closet Cutover (`HD-047`-Safe) & Hardcoded Candidate Deletion

- **Slice & Prerequisites:** `S3b` · Depends on: `M07`. *(Critical cutover milestone.)*
- **Goal:** Switch **both** desktop and mobile Closet views onto `AcquisitionDeskView`, remove bridge-based `gapOpportunities` from Analytics, delete all hardcoded candidate inventories (`SIM_PRESETS`, `ClosetSimulatorTab`, `getBridgeArchetypes`, `BridgePresetKey`), and lock the ban with a static invariant test.
- **In-Scope Files:**
  - *Modify:* `src/components/closet/ClosetAndSimulator.tsx`, `src/components/mobile/MobileClosetView.tsx` (**HD-047 parity!**), `src/components/closet/ClosetAnalyticsTab.tsx`, `src/lib/styling/analytics.ts`, `src/lib/styling/style-packs.ts`, `src/types/outfit.ts`, `src/lib/actions/wardrobe.ts` (remove transitional `simulate_purchase`), `tests/invariants/mobile-feature-parity.test.ts`, `scripts/verify/style-packs.mjs` (remove bridge-preset assertions if present), `tests/api/state-and-actions.test.ts` *(update if testing deleted `simulate_purchase`)*
  - *Delete:* `src/components/closet/simulator-presets.ts`, `src/components/closet/ClosetSimulatorTab.tsx`
  - *Create:* `tests/invariants/no-hardcoded-candidates.test.ts`
- **Implementation Checklist & Traps:**
  - Rename Closet tab `[03] SIMULATOR` (`[03] SIM`) → `[03] ACQUISITION` (`[03] SCOUT` on `<640px`) on desktop **and** update the mobile `CLOSET` insights switcher in `MobileClosetView.tsx` to render `AcquisitionDeskView` (consuming `route.closetSection`, `route.purchaseNeed`, `route.purchaseOffer`).
  - Update `MOBILE_REACHABLE_FILES` and `DESKTOP_WORKSPACE_FILES` in `tests/invariants/mobile-feature-parity.test.ts` so every dispatched purchase action and new `AtelierRouteState` key stays in 100% parity.
  - Delete the 3×4 (`12`) `sim_bridge` `generateRankedOutfits()` passes in `src/lib/styling/analytics.ts` and remove `gapOpportunities` / `triggerPresetSimulation`; link orphan cards to `?tab=closet&csec=acquisition&need=<needSemanticKey>` via `VIEW NEED ->` using `buildNeedSemanticKey`.
  - Add `tests/invariants/no-hardcoded-candidates.test.ts` failing if `SIM_PRESETS`, `BridgePresetKey`, `BridgeArchetypeSpec`, `getBridgeArchetypes`, `simulator-presets`, or `ClosetSimulatorTab` appear anywhere under `src/`.
- **Acceptance Criteria:**
  - `src/` contains zero hardcoded candidate presets or bridge archetypes.
  - `ClosetAnalyticsTab` shows diagnosis + `VIEW NEED ->` links only (no duplicate candidate cards/CTAs).
  - Desktop & mobile Closet feature parity invariant passes; `DOCKER_BUILD=1 npm run build` succeeds.
  - Optional CDP check (`npm run test:mobile`) confirms `320px` single-need stepper with zero horizontal overflow.
- **Required Docs in Commit:** Update `docs/HIGH_LEVEL_DESIGN.md` (Acquisition Desk dataflow) and `docs/LOW_LEVEL_DESIGN.md` (remove `simulatePurchaseUnlock` / `gapOpportunities` references). Note `[M-25]` closure and `[H-16]` bridge-pass removal in local `findings.md` (never commit `findings.md`).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```

---

### `M09` (`S4a`) — Sizing/CPW Config Schemas, SSRF Guard & Zero-VLM Taxonomy/OKLab Mapper

- **Slice & Prerequisites:** `S4a` · Depends on: `M03`. *(Disjoint from `M04`–`M07` — may run in parallel.)*
- **Goal:** Add optional `userProfile.sizeProfile`, `AppConfig.purchasing`, and `GlobalConfig.purchasing` schemas (`Zero-.env`), build the DNS-resolved SSRF guard, and build the zero-VLM deterministic lexical taxonomy mapper + `enrichment-worker` OKLab swatch client.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/ssrf-guard.ts`, `src/lib/purchasing/taxonomy-mapper.ts`, `tests/lib/purchasing/ssrf-guard.test.ts`, `tests/lib/purchasing/taxonomy-mapper.test.ts`
  - *Modify:* `src/types/config.ts`, `src/lib/core/config-schemas.ts`, `src/lib/core/config.ts` *(defaults/helpers if needed)*
  - *Out of scope:* Do **not** edit `src/lib/db/*`, `src/app/api/*`, or any `.tsx` UI files.
- **Implementation Checklist & Traps:**
  - Config defaults must stay fail-closed: `GlobalConfig.purchasing.allowedSources = ["manual"]`, `enableScheduledRefresh = false`, `browserCdpUrl = ""`, all `UserSizeProfile` fields `null`, `targetCpwMinor = null`, `enabledSourceIds = []`.
  - `ssrf-guard.ts`: `https:` only (unless test-injected loopback flag never enabled in prod), `dns.lookup(host, { all: true })` blocking `127.0.0.0/8`, `::1`, RFC1918, `169.254.0.0/16`, `100.64.0.0/10`, `fc00::/7`, manual redirect loop (max `3` hops, re-validating every target IP), strict byte caps (`<= 5 MB` images / `<= 2 MB` HTML), and `10s` `AbortController` timeout. Strip URL credentials before logging.
  - `taxonomy-mapper.ts`: parse title/breadcrumb/material/weave/fit/collar/sleeve + multi-pack regex (`/\b(\d+)\s*[- ]?pack\b/i` → `packQuantity`). Leave unrecognised required fields `{ value: null, confidence: "unknown" }`.
  - Product-image colour extraction POSTs raster-verified bytes (`detectImageMagic()`) to internal `enrichment-worker` `/segment-and-oklch` with `method: "oklab"`, `maxEdge: 480` (**zero ONNX RAM load, zero paid VLM calls**), falling back to lexical `COLOR_FAMILY_CENTROIDS` (`confidence: "low"`) only if unavailable.
- **Acceptance Criteria:**
  - Config schema tests verify defaults, bounds, and backward compatibility with existing `config.json` / `global_config.json` lacking `purchasing` / `sizeProfile`.
  - SSRF tests block `http:`, metadata IPs, private DNS results, IPv6-mapped IPv4, redirect-to-localhost, and oversized bodies via injected lookup + `stubFetch`.
  - Taxonomy tests cover multi-pack detection, unknown-field preservation, mocked `enrichment-worker` OKLab response, and low-confidence colour fallback.
- **Required Docs in Commit:** Document config fields in `docs/LOW_LEVEL_DESIGN.md` (config schemas section).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/purchasing/ssrf-guard.test.ts tests/lib/purchasing/taxonomy-mapper.test.ts tests/lib/core/config.test.ts
  ```

---

### `M10` (`S4b`) — `purchase_offers` Persistence, Offer Inbox, Inline Decision Sheet & Settings Controls

- **Slice & Prerequisites:** `S4b` · Depends on: `M08`, `M09`.
- **Goal:** Persist manual and SSRF-fetched single-URL offers in `purchase_offers`, render matched offers inside `AcquisitionDecisionSheet` with orthogonal fit/price/size badges, and add optional `sizeProfile` + `targetCpw` controls to Settings.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/offers.ts`, `tests/api/purchase-offers.test.ts`
  - *Modify:* `src/lib/db/schema.ts`, `src/lib/db/repositories.ts`, `src/lib/db/index.ts`, `src/app/api/purchase/route.ts` (`view=desk`), `src/lib/actions/purchase.ts` (`save_purchase_offer`, `dismiss_offer`), `src/components/closet/AcquisitionDecisionSheet.tsx`, `src/components/closet/AcquisitionDeskView.tsx`, `src/components/settings/ControlPlaneView.tsx`
- **Implementation Checklist & Traps:**
  - Add exact `purchase_offers` table + indexes from blueprint §4.2 (integer minor units, `UNIQUE(source_id, source_variant_key)`).
  - Never fabricate shipping, tax, price, or size—store `null` when unknown.
  - Render orthogonal badges: `STRONG FIT` / `SELECTIVE FIT` / `WEAK FIT` / `OVERLAP` separately from `BUY BELOW €X` / `PRICE WAIT` / `PRICE UNKNOWN` / `SET TARGET CPW` / `SIZE UNVERIFIED` / `STALE` / `OUT OF STOCK`.
  - In `ControlPlaneView.tsx`, keep inputs `>= 16px` on coarse pointers (preserving `HD-040` iOS no-zoom rule) and debounce or submit explicitly (avoid `[H-26]` slider storms). Ensure Settings controls work on both desktop and mobile (`SYS -> SETTINGS`).
- **Acceptance Criteria:**
  - Manually added offer appears only under needs where it evaluates meaningfully; stale/out-of-stock rows lose active buy CTA.
  - `STRONG FIT` + `PRICE WAIT` render side-by-side when `allInPriceMinor > reservationPrice.amountMinor`.
  - Auth (`401`), invalid input (`400`), SSRF rejection, and cross-tenant isolation tests pass.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` with `purchase_offers` schema and offer-inbox action contracts.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```

---

### `M11` (`S5`) — Price Observations Ledger, `"web_scout"` Pool, `purchase.refresh_offers` Job & Watchlist Sheet

- **Slice & Prerequisites:** `S5` · Depends on: `M10`.
- **Goal:** Track point-in-time price/stock observations, add the durable `"web_scout"` job pool and `purchase.refresh_offers` job handler, and ship `AcquisitionWatchlistSheet` (`WATCHLIST · n`) with threshold-crossing alerts.
- **In-Scope Files:**
  - *Create:* `src/components/closet/AcquisitionWatchlistSheet.tsx`, `tests/lib/purchasing/watchlist-refresh.test.ts`
  - *Modify:* `src/types/jobs.ts` (add `"web_scout"` to `JobPoolName`), `src/lib/core/config-schemas.ts` (default pool limits `{ maxGlobal: 1, maxPerTenant: 1 }`), `src/lib/db/schema.ts`, `src/lib/db/repositories.ts`, `src/lib/db/index.ts`, `src/lib/jobs/queue.ts`, `src/lib/jobs/handlers.ts`, `src/lib/actions/purchase.ts` (`watch_purchase_offer`, `unwatch_purchase_offer`, `refresh_purchase_offers`), `src/app/api/purchase/route.ts` (`view=watchlist`), `src/components/closet/AcquisitionDeskView.tsx`, `tests/invariants/mobile-feature-parity.test.ts` *(verify parity if action list changes)*
- **Implementation Checklist & Traps:**
  - Add `purchase_price_observations` table + index from blueprint §4.2.
  - **Cache invariance trap:** Recording an observation where price, shipping, stock, and fetch status are unchanged must **not** bump `getDbRevision()`.
  - `purchase.refresh_offers` uses `pool: "web_scout"` and idempotency key `purchase:refresh:<userSlug>`, enforces `minHostDelayMs`, marks unreachable pages `fetch_status = 'stale'` (never deleting the offer), and emits a `CompletionTicket` **only** on a real reservation-price crossing or size back-in-stock transition.
  - `AcquisitionWatchlistSheet` uses `DialogSurface`, shows price deltas vs first-seen and reservation price, and never creates a second need feed.
- **Acceptance Criteria:**
  - Unchanged refreshes emit zero alert notifications and zero `getDbRevision()` bumps.
  - Duplicate concurrent refresh requests coalesce via idempotency key; failed fetches mark offers `stale`.
  - Watch state and observation history are strictly tenant-scoped.
  - `scripts/verify/job-queue.mjs` passes with `"web_scout"` registered.
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` (`purchase_price_observations`, `"web_scout"` pool, `purchase.refresh_offers`).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```

---

### `M12` (`S6a`) — `OfferSource` Contract, Cursors, `purchase.scout_sources` & HTTP Adapters (M&S IE + CT IE)

- **Slice & Prerequisites:** `S6a` · Depends on: `M11`.
- **Goal:** Define the `OfferSource` adapter interface, persist `purchase_source_cursors` (daily read caps & ETags), register `purchase.scout_sources`, and implement the two online HTTP adapters: **M&S Ireland** and **Charles Tyrwhitt EU/IE**—all disabled by default.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/sources/index.ts`, `src/lib/purchasing/sources/marks-spencer-ie.ts`, `src/lib/purchasing/sources/charles-tyrwhitt-ie.ts`, `tests/lib/purchasing/sources-http.test.ts`, `tests/fixtures/purchasing/{ms-ie-product.html,ms-ie-sitemap.xml,ct-ie-product.html,ct-ie-sitemap.xml}`
  - *Modify:* `src/lib/db/schema.ts`, `src/lib/db/repositories.ts`, `src/lib/db/index.ts`, `src/lib/jobs/handlers.ts`, `src/lib/jobs/scheduler.ts` *(opt-in tick guarded by `enableScheduledRefresh`)*
- **Implementation Checklist & Traps:**
  - Add `purchase_source_cursors` DDL (blueprint §4.2); cursor/read-count updates must **not** bump `getDbRevision()`.
  - Enforce robots-disallowed path blocklist (`/search`, `/filter`, `/cart`, `/bag`, `/account`, `/checkout`), slug prefiltering before product reads, `maxProductReadsPerNeedPerDay` (`15`), `maxProductReadsPerTenantPerDay` (`40`), and `minHostDelayMs` (`2500 ms`).
  - **M&S IE currency trap:** On sampled IE pages, Product JSON-LD reported `priceCurrency: "GBP"` while embedded app state and rendered symbol showed `EUR`. Parser **must** read locale EUR embedded state and validate against the visible `€` price string—rejecting/flagging mismatch instead of trusting JSON-LD currency.
  - **Charles Tyrwhitt EU/IE trap:** Filter EU sitemap strictly to `en_IE` URLs; extract `productPriceCurrency`, price, collar/sleeve or waist/fit variants, and stock from deterministic HTML markup (no Product JSON-LD on samples).
- **Acceptance Criteria:**
  - Offline fixture tests pass via `stubFetch`: M&S EUR override beats contradictory JSON-LD `GBP`, CT `en_IE` extraction populates variants, slug prefilter skips irrelevant URLs, and daily read cap halts scanning cleanly.
  - Sources default to disabled (`allowedSources: ["manual"]`, `enabledSourceIds: []`).
- **Required Docs in Commit:** Update `docs/LOW_LEVEL_DESIGN.md` (`OfferSource` contract, `purchase_source_cursors`, M&S/CT extraction notes).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm test -- tests/lib/purchasing/sources-http.test.ts tests/lib/jobs/ tests/invariants/architecture-boundaries.test.ts
  ```

---

### `M13` (`S6b` + `S6c`) — External-CDP `zara_ie`, Catalogue-Only `primark_ie` & `/admin` Source Governance

- **Slice & Prerequisites:** `S6b` + `S6c` · Depends on: `M12`.
- **Goal:** Keep `web` (`1024m`) and `enrichment-worker` (`1792m`) Chromium-free by connecting `zara_ie` to an optional external WebSocket CDP endpoint (`global_config.purchasing.browserCdpUrl`), add catalogue-only `primark_ie` (`purchasableOnline: false`), and add `/admin` source governance controls.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/sources/cdp-client.ts`, `src/lib/purchasing/sources/zara-ie.ts`, `src/lib/purchasing/sources/primark-ie.ts`, `tests/lib/purchasing/sources-browser-and-catalogue.test.ts`, `tests/fixtures/purchasing/{zara-ie-product.html,primark-ie-product.html}`
  - *Modify:* `src/lib/purchasing/sources/index.ts`, `src/app/api/admin/route.ts`, `src/app/admin/page.tsx`, `src/components/closet/AcquisitionDecisionSheet.tsx` (`INCLUDE IN-STORE CATALOGUE` toggle + source-unavailable banner)
- **Implementation Checklist & Traps:**
  - **Zero bundled Chromium/Playwright.** `cdp-client.ts` uses WebSocket CDP over `global_config.purchasing.browserCdpUrl` with desktop Chrome UA + `en-IE` locale, reuses one incognito context per batch, aborts image/font/video/analytics sub-requests, and closes the context cleanly in `finally`.
  - When `browserCdpUrl` is empty or unreachable → return `unavailable_no_browser`. When Zara responds with `403`, CAPTCHA, or Turnstile → abort immediately and return `unavailable_challenge` (**never** attempt to solve or bypass).
  - Parse Zara `ProductGroup` JSON-LD (`hasVariant` → SKU, colour, size, EUR price, availability, image).
  - `primark_ie`: HTTP sitemap + Product JSON-LD, hardcoded `purchasableOnline: false` (`catalogue_only_in_store`). Excluded from online `"buy"` shortlists; visible only when `INCLUDE IN-STORE CATALOGUE` is toggled on.
  - `/admin`: allow admin to manage `allowedSources`, `enableScheduledRefresh`, `browserCdpUrl`, and view cursor health (`last_status`, `daily_reads_count`, `last_error`) with strict SSRF/URL validation and zero secret leakage.
- **Acceptance Criteria:**
  - Offline fixture + fake-CDP tests verify `zara_ie` `hasVariant` expansion, `unavailable_no_browser`, `unavailable_challenge`, and `primark_ie` exclusion from online `"buy"` shortlist.
  - `package.json` and `Dockerfile` add **zero** browser binaries.
  - `/admin` governance actions enforce `requireAdminUser`.
- **Required Docs in Commit:** Update `docs/HIGH_LEVEL_DESIGN.md` (external CDP boundary) and `docs/LOW_LEVEL_DESIGN.md` (`zara_ie`, `primark_ie`, `/admin` purchasing fields).
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  ```

---

### `M14` (`S7`) — Purchase-to-Closet Outcome Linking, Realized-Wear Replay & Final Documentation Sweep

- **Slice & Prerequisites:** `S7` · Depends on: `M13`.
- **Goal:** Close the feedback loop by letting users mark offers purchased, link them to newly onboarded `garments.id`, and compare realized `wear_logs` against historical evaluation `wearRange` (`p10`/`p50`/`p90`) without mutating historical digests; finalize all project documentation.
- **In-Scope Files:**
  - *Create:* `src/lib/purchasing/feedback-replay.ts`, `tests/lib/purchasing/feedback-replay.test.ts`
  - *Modify:* `src/lib/actions/purchase.ts` (`mark_purchased`, `link_owned_garment`), `src/components/closet/AcquisitionWatchlistSheet.tsx` / `AcquisitionDecisionSheet.tsx`, `docs/HIGH_LEVEL_DESIGN.md`, `docs/LOW_LEVEL_DESIGN.md`, `docs/ROADMAP_AND_BACKLOG.md`, `README.md`, `AGENTS.md` *(verify `<= 20,000` bytes)*, `docs/plans/2026-12-19-wardrobe-driven-purchase-intelligence.md` (`Status: Implemented`)
- **Implementation Checklist & Traps:**
  - Record `mark_purchased` and `link_owned_garment` as distinct `purchase_feedback` events—never infer a purchase from clicking `VIEW OFFER ↗` or a wear from a purchase.
  - `feedback-replay.ts` computes realized annualised wear rate vs stored `wearRange` (`p10`, `p50`, `p90`) and reports calibration bias summaries for a future `purchase_policy.v2` version bump without silently rewriting past evaluation digests.
  - Verify `AGENTS.md` remains `<= 20,000` bytes and run `node scripts/tools/generate-architecture-diagram.mjs --check` (or regenerate SVGs if topology boxes changed).
- **Acceptance Criteria:**
  - Linked purchased garment accurately compares realized wears against stored `p10/p50/p90` while leaving original `evaluation_digest` immutable.
  - All docs, `HD-043` status, and architecture diagram check are green.
- **Required Docs in Commit:** Final sweep across `HLD`, `LLD`, `README.md`, `ROADMAP_AND_BACKLOG.md`, `AGENTS.md`, and both `HD-043` plan headers.
- **Exact Verification Commands:**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  node scripts/tools/generate-architecture-diagram.mjs --check
  wc -c AGENTS.md
  ```

---

## 5. Copy-Paste Worker Prompt Template (Tool-Agnostic)

Hand this template to any implementation agent for a single milestone:

```text
Implement Milestone <Mxx> from docs/plans/2026-12-21-hd043-implementation-milestones.md.

Read first:
1. AGENTS.md (hard safety bans, tenancy, SQLite, test & doc gates)
2. docs/plans/2026-12-21-hd043-implementation-milestones.md — Section 2 and Milestone <Mxx>
3. The referenced section(s) of docs/plans/2026-12-19-wardrobe-driven-purchase-intelligence.md
4. docs/DESIGN_SYSTEM.md (if <Mxx> touches any .tsx or .css file)

Rules:
- Stay strictly inside <Mxx>'s In-Scope Files; do not refactor unrelated code or touch dirty files outside scope.
- All tests must run offline (no live network, no ./data/ mutations, zero .env files).
- Do not bypass CAPTCHAs, bot challenges, or auth/SSRF checks.
- Run every verification command listed under <Mxx> and report exact pass/fail results.
- Finish with a concise summary of changed files, test output, doc updates, and any residual risks.
```

---

## 6. Verification & Test Plan

- Every milestone runs its targeted `node:test` suites + `npm run typecheck` before merging.
- Milestones touching cross-cutting contracts, `src/lib/styling/engine.ts`, `src/lib/jobs/`, or UI bundles (`M02`, `M08`, `M10`, `M11`, `M13`, `M14`) run the full CI gate: `npm run typecheck && npm run test:all && DOCKER_BUILD=1 npm run build`.
- `M02` (and `M03` if touching live code paths) additionally validates `0-diff` parity via `node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json` when a captured baseline snapshot is available.
- No live retailer URL is ever fetched inside `npm test` or CI; all source-adapter tests run against saved fixtures in `tests/fixtures/purchasing/` via `stubFetch` and a fake CDP transport.

---

## 7. Required Doc Updates

- **On draft (this document):** Cross-link `2026-12-21-hd043-implementation-milestones.md` from [`2026-12-19-wardrobe-driven-purchase-intelligence.md`](2026-12-19-wardrobe-driven-purchase-intelligence.md) and [`../ROADMAP_AND_BACKLOG.md`](../ROADMAP_AND_BACKLOG.md).
- **As milestones ship:** Each milestone (`M02`, `M04`–`M06`, `M08`–`M14`) updates its matching architecture/design doc section in the same commit; `M14` completes the final sweep across `HLD`, `LLD`, `README.md`, `AGENTS.md`, and `ROADMAP_AND_BACKLOG.md`.

---

## 8. Open Questions

None — all product and technical choices are locked in [`2026-12-19-wardrobe-driven-purchase-intelligence.md`](2026-12-19-wardrobe-driven-purchase-intelligence.md) §8. Execution starts with **`M01` (`StylingModel` `v1` Contract, Registry & Canonical Digest Harness)**.

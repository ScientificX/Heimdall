# HD-043 — Wardrobe-Driven Purchase Intelligence and Deal Scout

- **Status:** Proposed *(fleshed out & all open questions resolved `2026-12-20`; ready for `S0` execution)*
- **Date:** `2026-12-19` *(updated `2026-12-20`)*
- **Repo Baseline:** `fea8674` (`main`)
- **Backlog IDs:** `HD-043` *(also supersedes `findings.md` `[M-25]` in `S3` and removes the 12 bridge-archetype solver passes contributing to `[H-16]`)*
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [../LOW_LEVEL_DESIGN.md](../LOW_LEVEL_DESIGN.md) (`simulatePurchaseUnlock()` baseline), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), [2026-12-18-outfit-ranking-stability-and-deep-linking.md](2026-12-18-outfit-ranking-stability-and-deep-linking.md), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (lazy non-Today views), [2026-12-20-rendered-first-top-75.md](2026-12-20-rendered-first-top-75.md), [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md) & [2026-12-21-hd046-implementation-milestones.md](2026-12-21-hd046-implementation-milestones.md) (`HD-046` `P01`–`P02` `0-diff` solver acceleration & `P11` `oklab` worker vectorization), [2026-12-21-hd043-implementation-milestones.md](2026-12-21-hd043-implementation-milestones.md) (14-milestone implementation runbook `M01`–`M14`)
- **Execution Order:** `S0` styling model baseline → `S1` purchase evaluation core → `S2` wardrobe need read model & `GET /api/purchase` → `S3` Acquisition Desk UI & hardcode deletion → `S4` manual offers, optional size profile & tiered CPW decision → `S5` watchlist, price observations & durable refresh → `S6` public-web source adapters (HTTP + external CDP) → `S7` outcome feedback & versioned policy calibration

---

## 1. Context & Product-Direction Rationale

The simulator currently presents ten "benchmark presets" as possible purchases. They are not suggestions derived from the user's wardrobe: they are the static [`SIM_PRESETS`](../../src/components/closet/simulator-presets.ts) array, initialized as the form default (`SIM_PRESETS[0]`) and rendered as candidate buttons. Closet Analytics has a second version of the same problem: its `gapOpportunities` and orphan-rescue suggestions are computed from hard-coded style-pack bridge archetypes (`getBridgeArchetypes()` in [`style-packs.ts`](../../src/lib/styling/style-packs.ts)), complete with invented item names, colors, placeholder images, and prices.

Those candidates are useful as a developer demo, but as product advice they are backwards. They encode a developer's taste and a fixed price, claim a wardrobe gap before checking the wardrobe, and can never discover anything outside the source array. The desired direction is **need-first and offer-backed**: determine what the wardrobe can actually use from owned-garment evidence, then evaluate real items and market offers matching that need.

There is also no market side today. The user types one price into a form; there is no offer, merchant, stock, size, shipping, observation time, or price history. "Deal" cannot mean anything in the current model.

Finally, the existing [`simulatePurchaseUnlock()`](../../src/lib/styling/planners.ts) evaluator is a prototype rather than a sound basis for spending decisions:
- It counts gross candidate-containing outfits rather than marginal wardrobe lift over what the user can already wear.
- It truncates candidate searches to `limit: 36` per mode and display pool caps (`16` shirts / `14` polos / `24` trousers / `5` shoes).
- It uses `lockedIds: ["sim_candidate"]`, which bypasses mode/weather eligibility gates in [`engine.ts`](../../src/lib/styling/engine.ts) (`passesSharpTailoringGate`, `evening_drinks` outer block, `officeFriendly`, `passesWarmWeatherOnePieceGate`).
- It clamps today's live forecast temperature (`8..14°C`) while inheriting live `morningCommute` fields, making verdicts drift with daily weather.
- It lets owned outfits keep their `+2.2` rendered-lookbook bonus while hypothetical purchases cannot have a lookbook yet.
- It uses a fixed `unlocked × 1.15 + 90+ × 0.7` wear formula with an unconditional `4`-wear floor, defaults a missing price to `€150`, applies a universal `€9` CPW threshold, and overloads `skip_overlap` to cover low unlock counts and high CPW alongside 4-field exact-equality overlap.

The target workflow is one end-to-end chain:

> **Wardrobe evidence → acquisition need → real offer or user-supplied item → deterministic marginal evaluation → separate wardrobe-fit and offer-price decisions with inspectable reasons.**

**Public-web feasibility baseline (verified `2026-12-19`).** A no-signup probe confirmed that public product pages and sitemaps are usable for the four target Ireland/EU retailers: **M&S Ireland**, **Charles Tyrwhitt (EU/IE)**, **Zara Ireland**, and **Primark/Penneys Ireland**. M&S, Charles Tyrwhitt, and Primark work over direct HTTP + public XML sitemaps. Zara's product pages require a JavaScript-capable browser with a standard desktop Chrome UA and `en-IE` locale to render full `ProductGroup` JSON-LD (`hasVariant`). Primark Ireland is browsable/catalogue-only (`purchasableOnline: false`). Affiliate feeds and account-gated merchant APIs are out of scope.

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **No hard-coded candidate inventory in production (`S3`).**
   - Delete `SIM_PRESETS` from runtime code: no default simulated garment, no preset button strip, and no `presetKey` bridge from Analytics.
   - Delete `BridgeArchetypeSpec` and `getBridgeArchetypes()` from every style pack, and remove bridge-simulated `gapOpportunities` and preset-key orphan rescues from [`analytics.ts`](../../src/lib/styling/analytics.ts).
   - Style packs continue to own scoring rules, role vocabulary, compatibility physics, and root-cause orphan diagnostics—never products, brands, colors-as-products, placeholder costs, or shopping lists.
   - Named hypothetical garments may exist only under `tests/`.
2. **Needs are earned from evidence; candidates require a real source.**
   - A `WardrobeNeed` is derived purely from the owned wardrobe, mode demand, and coverage/orphan/redundancy evidence (or an explicit user brief). It describes a role and attribute constraints, never a brand, product name, exact color product, image, or price.
   - Concrete candidates come exclusively from normalized market offers, watched product URLs, or explicitly user-authored items/screenshots. A need with zero matching offers renders as an inspectable need with `0` offers—never filled with a fallback preset.
   - Empty and low-confidence states are first-class UI states.
3. **Deterministic, versioned evaluation.**
   - Identical `(snapshot, itemSpec, demand, styleModel, tasteContext, purchasePolicy)` inputs always produce bit-identical outputs and digests. Zero `Math.random()`, zero wall-clock reads (`recencyReferenceMs: null`), and zero hidden `loadConfig()` calls inside scoring.
4. **Evaluate marginal wardrobe lift, not gross permutations.**
   - Compare baseline owned capability (`without`) against augmented capability (`with`) across demand-weighted contexts, neutralizing `verifiedLookbookBonus` (`+2.2`) on both sides so pre-rendered owned photos do not bias garment-physics comparisons.
   - Enumerate candidate combinations using `requiredGarmentId` (which enforces every normal mode/weather/style-pack gate, unlike `lockedIds`) and disclose `{ exact: false, lowerBound }` whenever a hard compute cap is hit.
5. **Separate wardrobe fit from offer economics.**
   - Return `fit` (`"strong" | "selective" | "weak" | "skip_overlap"`), `offerDecision` (`"buy" | "watch" | "pass"`), `wearRange` (`p10`/`p50`/`p90`), `overlap`, `allInPriceMinor`, `reservationPrice`, and structured `reasons` as orthogonal fields.
   - `skip_overlap` is strictly reserved for genuine substitutability (`maxOverlap >= 0.82` with negligible marginal lift). Non-overlapping items that fail to unlock outfits receive `fit: "weak"` + `low_marginal_fit`, never `skip_overlap`.
6. **Offers are not `Garment` rows.**
   - Persist market/user offers, point-in-time price observations, user briefs, feedback, and source cursors in dedicated `wardrobe.db` tables—never in `garments` or `seed_catalog.json` (avoiding the `syncCatalogFromSeedIfChanged()` resurrection trap).
   - Store all monetary values in **integer minor units** (`cents`, e.g. `16900` for `€169.00`) alongside ISO `currency` (`"EUR"`). Compare only same-currency amounts; never invent shipping, tax, or currency FX rates.
7. **Styling rules are a versioned `StylingModel` (`S0`).**
   - Extract code-owned scoring weights, component caps/floors, thresholds, rounding, search caps, and style-pack rule bindings into `src/lib/styling/styling-model.ts` (`styleModelVersion: "heimdall.styling.v1"` + canonical `styleModelDigest`).
   - Keep tenant taste/calibration (`calibrationDigest`) and purchase evaluation thresholds (`purchasePolicyVersion`) separately versioned and digested. `S0` must preserve **exact `0-diff` Top-75 parity** across all style packs and modes.
8. **Optional user size profile with `SIZE UNVERIFIED` honesty *(locked `2026-12-20`)*.**
   - Add an optional `userProfile.sizeProfile` object with nullable fields (`topSize`, `collarCm`, `sleeveCm`, `waistIn`, `inseamIn`, `shoeSizeEu`, `dressSkirtSize`).
   - When the user configures the relevant role size, offer evaluation checks variant stock against that size (`sizeMatch: "in_stock" | "out_of_stock"`). When unset—or when a retailer listing lacks parseable size tokens—offers remain evaluable with `sizeMatch: "unverified"` (`SIZE UNVERIFIED` badge + `size_unverified` reason code). Never infer garment size from `fitSilhouette`.
9. **Tiered buy-below (`reservationPrice`) resolution without universal thresholds *(locked `2026-12-20`)*.**
   - Resolve target cost-per-wear in strict order:
     1. Explicit user `purchasing.targetCpwMinor` (per-category override if set, else global user target; `source: "user_target"`).
     2. User's own wardrobe category median CPW when `>= 3` owned priced items (`costEur > 0`) exist in the candidate's `GarmentCategory` (`source: "wardrobe_role_median"`).
     3. Otherwise `null` (`source: "none"`): omit `reservationPrice`, set `offerDecision: "watch"`, and attach reason `no_target_cpw` (prompting the user to set a target CPW or price 3 owned pieces—never falling back to an arbitrary universal `€9` or `€4` threshold).
10. **Lean containers: built-in HTTP sources + external CDP endpoint for Zara *(locked `2026-12-20`)*.**
    - Keep `web` (`1024m`) and `enrichment-worker` (`1792m`) images free of bundled Chromium/Playwright binaries.
    - HTTP sources (`marks_spencer_ie`, `charles_tyrwhitt_ie`, `primark_ie`) run natively in the Node worker via `fetch`.
    - `zara_ie` (`transport: "browser"`) connects over WebSocket CDP to an optional admin-configured `global_config.json -> purchasing.browserCdpUrl` (e.g., an opt-in browser container, Tailscale/LAN Chrome instance, or local dev browser). When `browserCdpUrl` is unset or unreachable—or if Zara serves an anti-bot challenge—`zara_ie` reports explicit `unavailable_no_browser` / `unavailable_challenge` status and never attempts to solve or bypass any CAPTCHA/Turnstile gate.
11. **Zero-VLM deterministic taxonomy mapper + `enrichment-worker` OKLab pixel swatches *(locked `2026-12-20`)*.**
    - Public-web adapters make **zero paid VLM calls**. Raw JSON-LD/HTML titles, breadcrumbs, material compositions, and fit tokens pass through a deterministic lexical mapper (`src/lib/purchasing/taxonomy-mapper.ts`) attaching per-field `{ provenance, confidence }`. Unmapped required fields stay `"unknown"` rather than defaulting silently.
    - Perceptual colour (`oklch`, `dominantHex`, `undertone`, `value`, `swatches`) uses browser canvas k-means (`extractGarmentProfileFromFile`) for dropped screenshots, and uses the existing internal Python `enrichment-worker` `POST /segment-and-oklch` (`method: "oklab"`, `maxEdge: 480` — pure-Python border-matte + 3-cluster OKLab k-means, zero ONNX RAM load) on fetched product images (`<= 5 MB`), falling back to lexical colour-family centroids (`confidence: "low"`) only when image/worker extraction is unavailable.
12. **Conservative crawl budgets & single-release legacy enum removal *(locked `2026-12-20`)*.**
    - Sources are disabled by default (`enabledSources: []`). When enabled, discovery runs in a dedicated `web_scout` job pool (`maxGlobal: 1`, `maxPerTenant: 1`, `>= 2500 ms` per-host spacing, `24h` sitemap cursor check, max `15` product reads/need/day, max `40` product reads/tenant/day, `72h` offer staleness, `14d` expiry, `12h` watched-offer refresh).
    - Keep `legacyVerdict` (`"strong_buy" | "selective_buy" | "skip_overlap"`) strictly inside the transitional `simulate_purchase` action wrapper during `S1`–`S2`, and delete it in `S3` alongside `ClosetSimulatorTab`.

### Non-goals

- Universal fashion search, cross-currency FX conversion, affiliate link injection, or automated cart/checkout.
- Changing daily outfit scoring, style-pack physics, or Today Top-75 / 5-Day Week parity (`S0` is strictly `0-diff`).
- Neural wear-prediction models (start with deterministic demand-weighted rotation share and versioned policy calibration in `S7`).
- Bypassing anti-bot challenges, CAPTCHAs, Cloudflare Turnstile, login walls, or `robots.txt`-disallowed search/cart/account paths.

---

## 3. Current Baseline, Architectural Boundaries & Risks

- **Acyclic `src/lib/` boundary (`tests/invariants/architecture-boundaries.test.ts`):**
  - The dependency DAG must remain strictly one-way:
    `src/types` → `src/shared` → `src/lib/styling` → `src/lib/purchasing` → `src/lib/{actions,jobs}`.
  - `src/lib/styling/*` (`styling-model.ts`, `engine.ts`, `analytics.ts`, `planners.ts`, `style-packs.ts`) must **never** import `src/lib/purchasing/*`. Shared pure helpers (`buildNeedSemanticKey`, `CATEGORY_SUB_OPTIONS`, `COLOR_FAMILY_CENTROIDS`, `MODE_SHORT`) live in `src/shared/` (`purchase-keys.ts`, `garment-taxonomy.ts`) so both `styling/analytics.ts` (orphan → `needKey` links), `purchasing/*`, and React components (`src/components/closet/*`) consume them without cycles or `components → lib` violations.
- **API tenancy & route-count gate (`tests/invariants/design-system.test.ts`):**
  - Adding `src/app/api/purchase/route.ts` in `S2` increments the asserted API route count from `18` to `19`. The handler must call `requireAuthUser(req)` and wrap execution in `runWithTenant(auth.user, ...)`.
- **`seed_catalog.json` & `getDbRevision()` invariants:**
  - `syncCatalogFromSeedIfChanged()` replays `seed_catalog.json` into `garments` and `lookbooks`. None of the 5 new `purchase_*` tables are part of `seed_catalog.json`.
  - Background sitemap cursor updates (`purchase_source_cursors`) and unchanged price-check timestamps must **not** call `invalidateContextCaches()` / bump `getDbRevision()` (preventing unnecessary Today/Week solve cache evictions). User mutations (`purchase_briefs`, `purchase_offers` create/watch/delete, `purchase_feedback`, or an actual offer price/stock state transition) bump a dedicated purchase revision or tenant DB revision as appropriate.
- **SSRF & untrusted HTML safety:**
  - User-pasted offer URLs (`S4`/`S5`) and sitemap product URLs (`S6`) pass through a shared SSRF guard (`https:` scheme only in production; DNS resolution check rejecting loopback `127.0.0.0/8`, `::1`, RFC1918, link-local `169.254.0.0/16`, CGNAT `100.64.0.0/10`, IPv6 ULA `fc00::/7`; manual redirect validation max `3` hops; strict byte caps and `10s` abort timeouts; credentials stripped via `sanitizeForLog()`).
  - Retailer titles/descriptions are untrusted strings: render strictly via React text nodes (never `dangerouslySetInnerHTML`) and never interpolate into prompts or shell commands.

---

## 4. Target Design

### 4.0 Versioned `StylingModel` Foundation (`S0`)

Create `src/lib/styling/styling-model.ts` defining the immutable rule contract and `v1` registry. Scoring separates **rules** from **tenant taste** and **environment settings**:

```ts
// src/types/styling-model.ts (re-exported from src/types/index.ts)
export type StyleModelVersion = "heimdall.styling.v1";

export interface StylingModelRubric {
  colorHarmony: {
    base: number; min: number; max: number;
    highContrastDeltaL: number; highContrastBonus: number;
    midContrastDeltaL: number; midContrastBonus: number;
    boldnessPivot: number; boldnessScale: number; boldnessCap: number;
    contrastPivot: number; contrastScale: number; contrastCap: number;
    eveningRichBonus: number; eveningLightBlueSoloPenalty: number;
    brownShoeBlackBottomPenalty: number;
    blackShoeCoolBottomBonus: number; brownShoeWarmBottomBonus: number;
    heritageTriadBonus: number;
  };
  patternBalance: {
    base: number; min: number; max: number;
    singlePatternScore: number; tactileSolidScore: number;
    patternPivot: number; patternScale: number; patternCap: number;
  };
  weatherThermal: {
    max: number; minDry: number; minRain: number;
    warmthSlopePenalty: number; rainShellBonus: number; rainExposedPenalty: number;
    idealWarmthCurve: ReadonlyArray<{ maxTargetTempC: number; idealPoints: number }>;
  };
  officePeelability: {
    base: number; max: number;
    soloTeePenalty: number;
    warmKnitOfficeThresholdC: number; warmKnitMinWarmth: number; warmKnitPenalty: number;
    lowCreaseBonus: number;
  };
  silhouetteAndCollar: { min: number; max: number; packRulesId: string };
  modeAndTaste: {
    base: number; min: number; max: number;
    modeTargetFormality: Readonly<Record<DayMode, number>>;
    biasScale: number; targetMin: number; targetMax: number; formalitySlope: number;
    cohesionClashMaxPenalty: number; cohesionClashScale: number;
    cohesionAlignedMaxBonus: number; cohesionAlignedScale: number;
    negativeCohesionMaxBonus: number;
    recency2dPenalty: number; recency4dPenalty: number;
    affinityMin: number; affinityMax: number;
    verifiedLookbookBonus: number;
  };
  totals: { maxTotalScore: number; peeledScoreMultiplier: number; peeledScale: number };
  searchCaps: {
    shirts: number; polosAndTees: number; soloKnits: number;
    midLayers: number; onePieceMidLayers: number;
    trousers: number; dresses: number; footwear: number;
    coldLayerMaxTempC: number; shortsMinTempC: number;
    eveningRainProbPct: number; eveningRainMm: number;
  };
}

export interface ResolvedStylingModel {
  styleModelVersion: StyleModelVersion;
  stylePack: StylePackId;
  styleModelDigest: string; // "sha256:<16-hex>" over canonical JSON of version + stylePack + rubric
  rubric: Readonly<StylingModelRubric>;
  packStrategy: StylePackStrategy;
}

export interface StylingTasteContext {
  tasteProfile: TasteProfileConfig;
  tasteLearningEnabled: boolean;
  affinityMap: ReadonlyMap<string, number>;
  archiveSignals?: ArchiveTasteSignals;
  /** Wall-clock anchor for recency penalties; MUST be `null` in purchase evaluation! */
  recencyReferenceMs: number | null;
  /** True in daily display scoring; MUST be `false` in with/without purchase evaluation! */
  includeLookbookBonus: boolean;
  calibrationDigest: string; // "sha256:<16-hex>" over tasteProfile + affinityMap + archiveSignals
}

export interface StylingEnvironmentContext {
  shortCity: string;
  officeTempC: number;
  thermalOffsetC: number;
  blockSuedeInRain: boolean;
  includeIncomingOrders: boolean;
  wishlistPreview: boolean;
  liveLookbookGeneration: boolean;
}
```

- **Resolution & Callers:** `resolveStylingContextFromConfig(cfg, { affinityMap, archiveSignals, recencyReferenceMs })` builds `{ model, taste, env }` once at the outer entry point (`/api/state`, `planners.ts`, `analytics.ts`, `scheduler.ts`, `triptych-baker.ts`, `purchasing/evaluate.ts`).
- **Zero internal `loadConfig()` in scoring:** `scoreOutfitCandidate()` and `generateRankedOutfits()` accept explicit `{ model, taste, env }` (keeping an optional legacy wrapper overload only for external test call sites so existing tests stay green while migrating).
- **Version discipline:** `tests/lib/styling/styling-model.test.ts` pins the exact `styleModelDigest` for `menswear`, `womenswear`, and `unisex` on `"heimdall.styling.v1"`, plus `0-diff` Top-75 golden snapshots across all 5 `DayMode`s. Any edit to `rubric` or `StylePackStrategy` physics without bumping `styleModelVersion` fails CI immediately.

---

### 4.1 Domain & Config Contracts (`src/types/purchase.ts` & `src/types/config.ts`)

#### Config schema extensions (`Zero-.env` compliant)

1. **`UserProfileConfig` (`data/users/<slug>/config.json`):**
   ```ts
   export interface UserSizeProfile {
     topSize: string | null;        // e.g. "M", "38R", "UK 10"
     collarCm: number | null;       // e.g. 39, 40 (or neck inches normalized)
     sleeveCm: number | null;       // e.g. 84, 86
     waistIn: number | null;        // e.g. 32
     inseamIn: number | null;       // e.g. 30, 32
     shoeSizeEu: number | null;     // e.g. 42, 39.5
     dressSkirtSize: string | null; // e.g. "IE 10", "S"
   }
   ```
   Added as `sizeProfile?: UserSizeProfile` on `UserProfileConfig` (all fields default to `null`).

2. **`AppConfig.purchasing` (`data/users/<slug>/config.json`):**
   ```ts
   export interface UserPurchasingConfig {
     currency: "EUR";
     targetCpwMinor: number | null; // e.g. 400 = €4.00/wear; null => use wardrobe median (>=3 priced) or watch
     categoryTargetCpwMinor: Partial<Record<GarmentCategory, number>>;
     enabledSourceIds: OfferSourceId[]; // subset of instance-allowed sources opted into by tenant
   }
   ```

3. **`GlobalConfig.purchasing` (`data/system/global_config.json`):**
   ```ts
   export type OfferSourceId =
     | "manual"
     | "marks_spencer_ie"
     | "charles_tyrwhitt_ie"
     | "zara_ie"
     | "primark_ie";

   export interface GlobalPurchasingConfig {
     allowedSources: OfferSourceId[];          // default: ["manual"] (admin enables web sources explicitly)
     enableScheduledRefresh: boolean;          // default: false
     browserCdpUrl: string;                    // default: "" (optional ws:// or http:// CDP endpoint for zara_ie)
     sitemapRefreshHours: number;              // default: 24 (min 6, max 168)
     watchedOfferRefreshHours: number;         // default: 12 (min 2, max 168)
     maxProductReadsPerNeedPerDay: number;     // default: 15 (min 1, max 50)
     maxProductReadsPerTenantPerDay: number;   // default: 40 (min 1, max 150)
     minHostDelayMs: number;                   // default: 2500 (min 1000, max 30000)
     offerStaleAfterHours: number;             // default: 72
     offerExpireAfterDays: number;             // default: 14
   }
   ```
   Also add `"web_scout"` to `JobPoolName` in [`src/types/jobs.ts`](../../src/types/jobs.ts) with default pool limits `{ maxGlobal: 1, maxPerTenant: 1 }`.

#### Core purchase domain types (`src/types/purchase.ts`)

```ts
export type AttributeProvenanceSource =
  | "user"
  | "screenshot_oklch"
  | "worker_oklab"
  | "json_ld"
  | "embedded_state"
  | "html_selector"
  | "lexical_rule"
  | "lexical_color_fallback";

export type AttributeConfidence = "high" | "medium" | "low" | "unknown";

export interface TrackedAttribute<T> {
  value: T | null;
  provenance: AttributeProvenanceSource;
  confidence: AttributeConfidence;
}

export type WardrobeNeedKind = "coverage" | "orphan_rescue" | "redundancy" | "explicit";
export type NeedConfidence = "high" | "medium" | "low" | "explicit";

export interface NeedConstraintSpec {
  category: GarmentCategory;
  allowedSubcategories?: string[];
  excludedColorFamilies?: ColorFamily[];
  preferredColorFamilies?: ColorFamily[];
  lightnessBand?: { minL: number; maxL: number };
  formalityRange?: { min: number; max: number };
  warmthRange?: { min: number; max: number };
  allowedPatterns?: PatternType[];
  allowedSilhouettes?: FitSilhouette[];
  requireRainSafe?: boolean;
  requireLowCrease?: boolean;
  requireOfficeFriendly?: boolean;
  maxPriceMinor?: number | null;
}

export interface NeedEvidence {
  affectedModes: Array<{
    mode: DayMode;
    demandWeight: number;
    qualifying85Count: number;
    target85Count: number;
  }>;
  blockedGarments: Array<{
    id: string;
    name: string;
    category: GarmentCategory;
    cutoutImage: string;
    current85Count: number;
    current90Count: number;
    blockingReason: string;
  }>;
  singlePointGarment?: {
    id: string;
    name: string;
    wearSharePct: number;
    modeSharePct: number;
    ownedSubstitutesCount: number;
  };
  ownedWearSampleSize: number;
  activeClosetSize: number;
  whySummary: string; // plain-language 1-sentence explanation
}

export interface WardrobeNeed {
  semanticKey: string;          // e.g. "need:coverage:sharp_tailoring:blazer_suit"
  kind: WardrobeNeedKind;
  roleLabel: string;            // e.g. "TAILORED LAYER", "NEUTRAL TROUSERS"
  headline: string;             // outcome statement, never a product/brand/price
  constraints: NeedConstraintSpec;
  targetModes: DayMode[];
  evidence: NeedEvidence;
  demandWeight: number;         // 0..1
  opportunityScore: number;     // deterministic ranking key
  confidence: NeedConfidence;
  dismissed: boolean;
  briefId?: string | null;
  algorithmVersion: "heimdall.needs.v1";
}

export interface PurchaseItemSpec {
  title: string;
  brand: string | null;
  packQuantity: number; // 1 for single item; >1 when multi-pack detected
  category: TrackedAttribute<GarmentCategory>;
  subcategory: TrackedAttribute<string>;
  colorFamily: TrackedAttribute<ColorFamily>;
  primaryColor: TrackedAttribute<string>;
  dominantHex: TrackedAttribute<string>;
  oklch: TrackedAttribute<{ L: number; C: number; H: number }>;
  undertone: TrackedAttribute<"warm" | "cool" | "neutral">;
  value: TrackedAttribute<"light" | "mid" | "dark">;
  swatches: OklchSwatch[];
  pattern: TrackedAttribute<PatternType>;
  fabric: TrackedAttribute<string>;
  fitSilhouette: TrackedAttribute<FitSilhouette>;
  sleeveType: TrackedAttribute<Garment["sleeveType"]>;
  collarType: TrackedAttribute<Garment["collarType"]>;
  careLevel: TrackedAttribute<Garment["careLevel"]>;
  formality: TrackedAttribute<number>;
  warmth: TrackedAttribute<number>;
  rainSafe: TrackedAttribute<boolean>;
  suede: TrackedAttribute<boolean>;
  officeFriendly: TrackedAttribute<boolean>;
}

export type SizeMatchStatus = "in_stock" | "out_of_stock" | "unverified";

export interface OfferSizeVariant {
  label: string;         // raw label e.g. "32W 32L", "40 / 86cm", "EU 42", "M"
  sku?: string | null;
  inStock: boolean;
  priceMinor?: number | null;
}

export interface PurchaseOffer {
  id: string;                      // "poff_<ulid/hash>"
  sourceId: OfferSourceId;
  sourceTransport: "manual" | "http" | "browser";
  purchasableOnline: boolean;      // false for primark_ie
  merchantName: string;
  sourceProductKey: string;
  sourceVariantKey: string;
  sourceUrl: string | null;
  imageUrl: string | null;
  itemSpec: PurchaseItemSpec;
  currency: "EUR";
  priceMinor: number | null;       // null => PRICE UNKNOWN
  shippingMinor: number | null;    // null if unknown; never fabricated
  taxMinor: number | null;         // EUR prices are VAT-inclusive (0 extra); null if unknown cross-border
  allInPriceMinor: number | null;  // priceMinor + (shippingMinor ?? 0) + (taxMinor ?? 0) when priceMinor !== null
  shippingKnown: boolean;
  variants: OfferSizeVariant[];
  inStock: boolean | null;
  watchState: "none" | "watching" | "archived";
  fetchStatus: "ok" | "stale" | "unavailable" | "parse_error";
  lastError: string | null;
  observedAt: string;
  staleAfter: string | null;
  expiresAt: string | null;
}

export type PurchaseFitVerdict = "strong" | "selective" | "weak" | "skip_overlap";
export type OfferPriceDecision = "buy" | "watch" | "pass";

export type PurchaseReasonCode =
  | "high_marginal_lift"
  | "unlocks_starved_mode"
  | "rescues_orphans"
  | "low_marginal_fit"
  | "overlap_near_duplicate"
  | "overlap_partial"
  | "below_reservation_price"
  | "historic_price_low"
  | "offer_above_reservation"
  | "no_target_cpw"
  | "unknown_cost"
  | "shipping_unverified"
  | "size_verified_in_stock"
  | "size_unavailable"
  | "size_unverified"
  | "multi_pack_bundle"
  | "stale_offer"
  | "out_of_stock"
  | "catalogue_only_in_store"
  | "incomplete_attributes";

export interface ReservationPriceSummary {
  amountMinor: number | null;
  currency: "EUR";
  targetCpwMinor: number | null;
  source: "user_target" | "wardrobe_role_median" | "none";
  rolePricedSampleCount: number;
}

export interface PurchaseEvaluation {
  evaluatorVersion: "heimdall.purchase_eval.v1";
  styleModelVersion: StyleModelVersion;
  styleModelDigest: string;
  calibrationDigest: string;
  purchasePolicyVersion: "heimdall.purchase_policy.v1";
  inputDigest: string;
  evaluable: boolean;              // false when required scoring fields are "unknown"
  missingRequiredFields: string[];
  counts: {
    exact: boolean;                // false => union/perMode are honest lower bounds
    evaluatedCombinations: number;
    union85Plus: number;
    union90Plus: number;
    perMode: Record<DayMode, { count85Plus: number; count90Plus: number; exact: boolean }>;
    scoreBands: { s80_84: number; s85_89: number; s90_94: number; s95_99: number };
  };
  marginal: {
    expectedScoreLift: number;     // ΔU weighted across modes & weather scenarios
    newlyViableModes: DayMode[];   // modes crossing <3 -> >=3 outfits at 85+
    rescuedOrphans: Array<{ id: string; name: string; gained85: number; gained90: number }>;
    topElevatedPartners: Array<{ id: string; name: string; count90: number }>;
  };
  overlap: {
    maxSimilarity: number;         // 0..1
    band: "none" | "low" | "moderate" | "near_duplicate";
    counterparts: Array<{
      id: string;
      name: string;
      cutoutImage: string;
      similarity: number;
      deltaE: number;
      reasons: string[];
    }>;
  };
  wearRange: { p10: number; p50: number; p90: number };
  cpwRangeMinor: {
    optimisticMinor: number | null;   // allIn / p90
    expectedMinor: number | null;     // allIn / p50
    conservativeMinor: number | null; // allIn / p10
  };
  sizeMatch: {
    status: SizeMatchStatus;
    configuredUserSize: string | null;
    matchedVariantLabels: string[];
  };
  reservationPrice: ReservationPriceSummary;
  fit: PurchaseFitVerdict;
  offerDecision: OfferPriceDecision;
  reasons: PurchaseReasonCode[];
  sampleOutfits: ScoredOutfit[]; // up to 4 diverse samples, disclosed behind FULL EVALUATION [+]
}
```

---

### 4.2 SQLite Schema (`wardrobe.db`)

Extend `initializeSchema(db)` in [`src/lib/db/schema.ts`](../../src/lib/db/schema.ts) idempotently (`CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`). None of these tables touch `seed_catalog.json`:

```sql
CREATE TABLE IF NOT EXISTS purchase_briefs (
  id TEXT PRIMARY KEY,
  semantic_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  target_modes_json TEXT NOT NULL,
  max_price_minor INTEGER,
  currency TEXT NOT NULL DEFAULT 'EUR',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'fulfilled' | 'archived'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_offers (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,               -- 'manual' | 'marks_spencer_ie' | 'charles_tyrwhitt_ie' | 'zara_ie' | 'primark_ie'
  source_transport TEXT NOT NULL,        -- 'manual' | 'http' | 'browser'
  purchasable_online INTEGER NOT NULL DEFAULT 1,
  merchant_name TEXT NOT NULL,
  source_product_key TEXT NOT NULL,
  source_variant_key TEXT NOT NULL,
  source_url TEXT,
  image_url TEXT,
  item_spec_json TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  price_minor INTEGER,
  shipping_minor INTEGER,
  tax_minor INTEGER,
  all_in_price_minor INTEGER,
  shipping_known INTEGER NOT NULL DEFAULT 0,
  variants_json TEXT NOT NULL DEFAULT '[]',
  in_stock INTEGER,                      -- NULL=unknown, 0=out, 1=in
  watch_state TEXT NOT NULL DEFAULT 'none', -- 'none' | 'watching' | 'archived'
  matched_need_keys_json TEXT NOT NULL DEFAULT '[]',
  fetch_status TEXT NOT NULL DEFAULT 'ok',  -- 'ok' | 'stale' | 'unavailable' | 'parse_error'
  last_error TEXT,
  observed_at TEXT NOT NULL,
  stale_after TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, source_variant_key)
);

CREATE INDEX IF NOT EXISTS idx_purchase_offers_watch_observed
  ON purchase_offers(watch_state, observed_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_offers_source_status
  ON purchase_offers(source_id, fetch_status, expires_at);

CREATE TABLE IF NOT EXISTS purchase_price_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  price_minor INTEGER,
  shipping_minor INTEGER,
  all_in_price_minor INTEGER,
  in_stock INTEGER,
  in_stock_user_size INTEGER,
  observed_at TEXT NOT NULL,
  FOREIGN KEY (offer_id) REFERENCES purchase_offers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_purchase_price_obs_offer_time
  ON purchase_price_observations(offer_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS purchase_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL, -- 'dismiss_need' | 'undismiss_need' | 'dismiss_offer' | 'watch_offer' | 'unwatch_offer' | 'mark_purchased' | 'link_owned_garment'
  need_semantic_key TEXT,
  offer_id TEXT,
  linked_garment_id TEXT,
  evaluation_digest TEXT,
  style_model_version TEXT,
  purchase_policy_version TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_purchase_feedback_need
  ON purchase_feedback(need_semantic_key, event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_source_cursors (
  source_id TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  cursor_token TEXT,
  seen_product_keys_json TEXT NOT NULL DEFAULT '[]',
  daily_reads_date TEXT,
  daily_reads_count INTEGER NOT NULL DEFAULT 0,
  last_scan_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'idle', -- 'idle' | 'ok' | 'unavailable_no_browser' | 'unavailable_challenge' | 'http_error'
  last_error TEXT,
  updated_at TEXT NOT NULL
);
```

---

### 4.3 Wardrobe Need Derivation (`src/lib/purchasing/needs.ts` — `S2`)

`derivePurchaseNeeds({ garments, wearLogs, briefs, feedback, model, taste, env, policy })` is a pure function with zero product presets.

1. **Bayesian Mode-Demand Weighting ($w_m$):**
   - Count recent `wear_logs` (up to `180` rows / `90` days) per `DayMode`: $c_m$, total $N = \sum_m c_m$.
   - Blend against baseline work/weekend prior $w_{m,0}$ (`office_smart: 0.34`, `zero_iron_rush: 0.16`, `sharp_tailoring: 0.16`, `casual_weekend: 0.22`, `evening_drinks: 0.12`) with prior strength $\alpha = 10$:
     $$w_m = \frac{c_m + \alpha \cdot w_{m,0}}{N + \alpha}$$
   - When $N = 0$, $w_m = w_{m,0}$ and `ownedWearSampleSize = 0` (capping non-structural need confidence at `"medium"`).

2. **Four Deterministic Need Rules (`heimdall.needs.v1`):**
   - **Rule A — Mode Coverage Deficit (`need:coverage:<mode>:<role>`):**
     - Run canonical owned outfit enumeration under `BENCHMARK_DRY_MILD_V1` (`11°C` dry) for each mode where $w_m \ge 0.10$.
     - Target unique `85+` canonical outfit count: `12` (`office_smart`, `casual_weekend`, `zero_iron_rush`) and `8` (`sharp_tailoring`, `evening_drinks`).
     - If qualifying count $< \text{target}$, inspect slot participation and hard-gate failures (e.g., `0` tailoring blazers blocking `sharp_tailoring`, `0` `low_crease`/`non_iron` tops blocking `zero_iron_rush`, `0` office-friendly trousers/skirts blocking `office_smart`, `0` footwear). Emit a role-level need with derived `NeedConstraintSpec` (e.g., `category: "blazer_suit"`, `formalityRange: { min: 4, max: 5 }`).
   - **Rule B — Blocked Owned Garments / Orphan Rescue (`need:orphan:<missing_role>:<band>`):**
     - Identify active non-footwear owned garments with `u85 <= 2` (or `officeFriendly && u90 <= 1`) that are **not** merely `seasonal_casual` (`joggers_shorts`, sleeveless `warmth <= 2` summer dresses) or self-inflicted `fit_friction` (slim hem over boots).
     - Inspect why pairings fail or lose points across existing closet partners (e.g., patterned blazers/shirts lacking solid neutral bottoms in `L ∈ [0.30, 0.82]`; formal shirts lacking `formality >= 4` tailoring layers; midi skirts/dresses lacking elevated footwear).
     - Group blocked items by the **missing complementary role + attribute range** (`buildNeedSemanticKey` in `src/shared/purchase-keys.ts`). Never simulate a hardcoded product to prove a gap.
   - **Rule C — Single-Point Fragility / Redundancy (`need:redundancy:<category>:<subcategory>`):**
     - Fires only when `ownedWearSampleSize >= 15` (or a single item participates in `>= 65%` of `85+` outfits in a mode with $w_m \ge 0.20$), has `0` owned counterparts with `similarity >= 0.75`, and its `careBudget.maxWears <= 3` (meaning laundry turnaround starves the rotation).
   - **Rule D — Explicit User Brief (`need:brief:<id>`):**
     - Maps active rows from `purchase_briefs` verbatim with `confidence: "explicit"`.

3. **Confidence & Dismissal Semantics:**
   - `"high"`: `activeClosetSize >= 15` AND (`ownedWearSampleSize >= 10` OR complete `0`-piece role absence in a mode with $w_m \ge 0.15$).
   - `"medium"`: `activeClosetSize >= 8` AND (`blockedGarments.length >= 2` OR mode coverage `< 50%` of target OR `blockedGarments[0]?.costEur >= 150`).
   - `"low"`: thin closet (`activeClosetSize < 8`) or single unpriced low-rotation piece. Rendered exclusively in the secondary `LOW-EVIDENCE SIGNALS` disclosure, never in the top-3 active rail.
   - Dismissed needs (`purchase_feedback` latest event for `need_semantic_key` is `dismiss_need`) are excluded from the active rail (recoverable via `DISMISSED (n)`).

---

### 4.4 Purchase Evaluator Math (`src/lib/purchasing/evaluate.ts` — `S1`)

`evaluatePurchase({ snapshot, itemSpec, offer, demand, model, taste, env, policy })` is pure and deterministic.

1. **Required-Attribute Readiness Check:**
   - Required attributes to run scoring: `category`, `subcategory`, `colorFamily`, `oklch`, `pattern`, `fabric`, `fitSilhouette`, `formality`, `warmth`.
   - If any required attribute has `value === null` or `confidence === "unknown"`, return `evaluable: false`, `missingRequiredFields`, `fit: "weak"`, `offerDecision: "watch"`, `reasons: ["incomplete_attributes"]`—never substitute preset defaults.

2. **Versioned Weather Scenario Grid (Independent of Live Forecast):**
   - **Primary Eligibility Benchmark (`BENCHMARK_DRY_MILD_V1`):** `morningCommute: 11°C` (`feelsLike: 10°C`, `rain: 0`), `officeIndoor: 21°C`, `eveningReturn: 10°C` (`feelsLike: 9.5°C`, `rain: 0`), `commuteRainRisk: false`, `effectiveTempC: 11`. Used for like-for-like per-mode/union `85+` and `90+` counts.
   - **Wear-Distribution Scenario Weights ($w_s$):**
     - `dry_mild` (`11°C`, dry): $w_s = 0.55$
     - `wet_cool` (`8°C`, `commuteRainRisk: true`, `rainProbPct: 70`, `rainMm: 2.0`): $w_s = 0.25$
     - `warm_dry` (`19°C`, dry): $w_s = 0.20$

3. **Eligible Inclusion Enumeration (`requiredGarmentId`, NOT `lockedIds`):**
   - Add `enumerateEligibleOutfitsForCandidate()` in [`src/lib/styling/engine.ts`](../../src/lib/styling/engine.ts):
     - Synthesizes `sim_candidate` in `clean_ready` state alongside `cleanOwned` (`owned` + `incoming` if `env.includeIncomingOrders`).
     - Passes `lockedIds = new Set()` so **every** hard veto (`passesSharpTailoringGate`, `passesWarmWeatherOnePieceGate`, `passesDelicateHemRainGate`, `officeFriendly`, `evening_drinks` outer block, suede-in-rain shield) applies identically to an owned garment.
     - Passes `taste = { ...baseTaste, recencyReferenceMs: null, includeLookbookBonus: false }` on **both** the `without` and `with` runs.
     - Removes display pool truncation (`16/14/24/5`) on partner slots while bounding total scored combinations per mode to `MAX_MODE_COMBINATIONS = 25_000` (deterministic ID-sorted traversal). If the cap is reached, marks `exact: false` (`"at least N"`).
     - Deduplicates canonical outfit combinations using `computeTwinKeyFromIds(garmentIds, twinMap)`.

4. **With / Without Marginal Lift ($\Delta U$):**
   - For each $(m, s)$ with joint weight $\pi_{m,s} = w_m \cdot w_s$:
     - Let $S_{(1)} \ge \dots \ge S_{(K)}$ ($K = 5$) be the top-$K$ diverse canonical outfit scores (padding missing slots $< K$ with baseline floor `70` so unlocking an unusable mode produces large positive lift).
     - $\Delta U = \sum_{m,s} \pi_{m,s} \cdot \max\!\left(0,\; \bar{S}_K^{\text{with}}(m,s) - \bar{S}_K^{\text{without}}(m,s)\right)$.

5. **Continuous Perceptual Overlap ($O \in [0, 1]$):**
   - Against each owned garment $g$ in the same role family (`g.category === c.category`, plus `trousers ↔ skirt` in `womenswear`/`unisex`):
     $$\text{sim}(c,g) = 0.35 \cdot \max\!\left(0, 1 - \frac{\Delta E_{\text{OKLab}}(c,g)}{0.22}\right) + 0.20 \cdot \mathbb{I}[\text{subcat}] + 0.15 \cdot \mathbb{I}[\text{pattern}] + 0.12 \cdot \mathbb{I}[\text{fit}] + 0.10 \cdot \left(1 - \frac{|F_c - F_g|}{4}\right) + 0.08 \cdot \left(1 - \frac{|W_c - W_g|}{4}\right)$$
   - Visual twins (`areVisualTwins` or $\Delta E < 0.045$ on matching solid basic subcategory) clamp to $\ge 0.92$.
   - Overlap bands: `< 0.50` `"none"`, `0.50..0.64` `"low"`, `0.65..0.81` `"moderate"`, `>= 0.82` `"near_duplicate"`.

6. **Annual Wear Range (`p10`/`p50`/`p90`), CPW & Reservation Price:**
   - In each context $(m, s)$ ($D_{m,s} = 365 \cdot \pi_{m,s}$ days/yr), let $C_{m,s}$ be the set of competitive outfits (`totalScore >= 85` and within `4` points of the best owned/augmented outfit in $(m,s)$), and $C_{m,s}^{\text{cand}} \subseteq C_{m,s}$ be those containing `sim_candidate`.
   - Candidate rotation share in $(m,s)$:
     $$\rho_{m,s} = \begin{cases} 0 & \text{if } |C_{m,s}^{\text{cand}}| = 0 \\ \min\!\left(f_{\max},\; \frac{|C_{m,s}^{\text{cand}}|}{|C_{m,s}|} \cdot (1 - 0.55 \cdot O_{\text{near}})\right) & \text{otherwise} \end{cases}$$
     where $f_{\max} = \frac{1}{\max(1,\; \lceil \text{restHours}/24 \rceil + 1)}$ respects garment rest/laundry cadence and $O_{\text{near}} = \max(0, (\text{maxSimilarity} - 0.65) / 0.35)$ discounts redundant substitutes.
   - `p50 = Math.min(120, Math.round(sum(D_{m,s} * rho_{m,s})))` (`0` when `union85Plus === 0` — **no 4-wear floor**).
   - `p10 = Math.floor(p50 * 0.65)`, `p90 = Math.min(120, Math.ceil(p50 * 1.35))`.
   - **Reservation Price (`buy-below`):**
     - Resolve `targetCpwMinor` via Locked Decision #9 (`user_target` → `wardrobe_role_median` over `>= 3` priced owned items in `category` → `null`).
     - If `targetCpwMinor !== null && p50 > 0`, `reservationPrice.amountMinor = Math.floor(targetCpwMinor * p50)`; else `null`.

7. **Orthogonal Verdict Matrix:**
   - **`fit`:**
     - `"skip_overlap"`: `overlap.maxSimilarity >= 0.82 && marginal.expectedScoreLift < 0.75 && marginal.rescuedOrphans.length === 0`
     - `"weak"`: `counts.union85Plus === 0 || (marginal.expectedScoreLift < 0.35 && counts.union90Plus < 2 && marginal.rescuedOrphans.length === 0)`
     - `"strong"`: `overlap.maxSimilarity < 0.75 && (marginal.expectedScoreLift >= 1.8 || marginal.newlyViableModes.length >= 1 || marginal.rescuedOrphans.length >= 2 || (counts.union90Plus >= 12 && overlap.maxSimilarity < 0.60))`
     - `"selective"`: all other positive-fit cases.
   - **`offerDecision`:**
     - `"pass"`: `fit === "skip_overlap" || fit === "weak"`
     - `"watch"`: `!offer.purchasableOnline` (`catalogue_only_in_store`), `offer.fetchStatus !== "ok"` (`stale_offer`), `offer.inStock === false` (`out_of_stock`), `sizeMatch.status === "out_of_stock"` (`size_unavailable`), `offer.allInPriceMinor === null` (`unknown_cost`), `reservationPrice.amountMinor === null` (`no_target_cpw`), or `offer.allInPriceMinor > reservationPrice.amountMinor` (`offer_above_reservation`).
     - `"buy"`: `fit ∈ {"strong", "selective"}`, `offer.purchasableOnline`, `offer.fetchStatus === "ok"`, `offer.inStock !== false`, `sizeMatch.status !== "out_of_stock"`, and `offer.allInPriceMinor <= reservationPrice.amountMinor` (if `sizeMatch.status === "unverified"`, `reasons` includes `"size_unverified"` so the badge stays visible next to the CTA).

---

### 4.5 Public-Web Sourcing, Taxonomy Mapper & SSRF/CDP Boundaries (`S5`–`S6`)

#### Retailer extraction matrix (probed `2026-12-19`)

| Source (`OfferSourceId`) | Transport & Online Status | Discovery Sitemap | Product Extraction & Known Traps |
| :--- | :--- | :--- | :--- |
| **`marks_spencer_ie`** | `http` · `purchasableOnline: true` | `https://www.marksandspencer.com/ie/sitemap/sitemap_index.xml` → category product sitemaps | Server HTML contains Product JSON-LD + embedded Next/app state. **Trap:** IE JSON-LD reported `priceCurrency: "GBP"` while embedded/visible locale price was `EUR`; parser MUST extract locale EUR state and cross-check the rendered `€` price string. Disallow `/search`, `/account`, `/bag`. |
| **`charles_tyrwhitt_ie`** | `http` · `purchasableOnline: true` | `https://www.charlestyrwhitt.com/eu/sitemap_index.xml` → filter `en_IE` product URLs | Server HTML lacks Product JSON-LD on sampled pages; extract `productPriceCurrency` (`EUR`), minor price, collar/sleeve or waist/fit variants, and stock from deterministic HTML data attributes / meta tags. Disallow `/search`, `/cart`, `/account`. |
| **`zara_ie`** | `browser` (external CDP) · `purchasableOnline: true` | `https://www.zara.com/sitemaps/sitemap-product-ie-en.xml.gz` | Default headless UA gets `403`. Connect via `global_config.purchasing.browserCdpUrl` with desktop Chrome UA + `en-IE` locale, reuse one incognito browser context across batch reads, block analytics/video/font requests, and parse `ProductGroup` JSON-LD (`hasVariant` → SKU, colour, size, EUR price, availability, image). Abort immediately to `unavailable_challenge` on any `403` / CAPTCHA / Turnstile response. |
| **`primark_ie`** | `http` · `purchasableOnline: false` | `https://www.primark.com/en-ie/sitemap/sitemap.xml` (`lastmod` supported) | Server HTML Product JSON-LD provides EUR price, colour, sizes, and availability. Marked `purchasableOnline: false` (`catalogue_only_in_store`); excluded from online `"buy"` shortlists and surfaced only when user toggles `INCLUDE IN-STORE CATALOGUE`. |

Reference probe URLs: [M&S IE sitemap](https://www.marksandspencer.com/ie/sitemap/sitemap_index.xml), [M&S sampled product](https://www.marksandspencer.com/ie/3-pack-cotton-blend-slim-fit-shirts/p/clp22288170), [Charles Tyrwhitt EU sitemap](https://www.charlestyrwhitt.com/eu/sitemap_index.xml), [Zara robots](https://www.zara.com/robots.txt), [Zara IE product sitemap](https://www.zara.com/sitemaps/sitemap-product-ie-en.xml.gz), [Zara sampled product](https://www.zara.com/ie/en/short-faux-fur-coat-p01255716.html), [Primark robots](https://www.primark.com/robots.txt), [Primark IE sitemap](https://www.primark.com/en-ie/sitemap/sitemap.xml).

#### Deterministic taxonomy & colour pipeline (`src/lib/purchasing/taxonomy-mapper.ts`)

1. **Slug Prefilter (Zero Product-Page Fetch Waste):**
   - Map each `WardrobeNeed.constraints` (`category`, `allowedSubcategories`, `stylePack`) to an inclusion/exclusion slug token set (e.g., `blazer_suit` matches `blazer|sport-coat|jacket|suit-jacket`, excludes `pyjama|kids|girls|boys|underwear|socks|gift-card`). Sitemap URLs failing slug prefiltering are never fetched.
2. **Lexical Attribute Extraction (`heimdall.taxonomy.v1`):**
   - Parse title, breadcrumb/category, material composition (`100% Merino Wool`, `Linen Blend`, `Calf Leather`, `Suede`), weave/pattern (`herringbone`, `houndstooth`, `flannel`, `twill`, `oxford`, `pinstripe`, `poplin`, `satin`), fit (`slim`, `tailored`, `regular`, `straight`, `wide`, `relaxed`), collar/sleeve tokens, and multi-pack count (`/\b(\d+)\s*[- ]?pack\b/i` → `packQuantity`).
   - Derive `warmth` (`1..5`), `formality` (`1..5`), `careLevel`, `rainSafe`, `suede`, and `officeFriendly` via explicit lookup tables keyed by `(subcategory, fabric, fitSilhouette)` with `provenance: "lexical_rule"` and `confidence: "high" | "medium"`. Any unrecognised required field stays `{ value: null, confidence: "unknown" }`.
3. **Zero-VLM Perceptual OKLCH Extraction:**
   - Fetch the offer's primary product image URL (`<= 5 MB`, `detectImageMagic()` raster check, SSRF-guarded) and POST bytes to internal `enrichment-worker` `/segment-and-oklch` with `method: "oklab"` and `maxEdge: 480` (pure-Python border-matte + 3-cluster OKLab k-means; does **not** load the ONNX model into RAM).
   - Populate `oklch`, `dominantHex`, `colorFamily`, `primaryColor`, `undertone`, `value`, and `swatches` with `provenance: "worker_oklab"`, `confidence: "high"`.
   - If the worker or image is unreachable, fall back to deterministic colour-name lexicon matching against `COLOR_FAMILY_CENTROIDS` (`provenance: "lexical_color_fallback"`, `confidence: "low"`), or `"unknown"` if the colour token is unrecognised.

---

### 4.6 Surface: One Acquisition Desk (`S3`–`S5`)

**Visual concept boards (design references in Graphic Realism tokens, not shipped screenshots):**

![Desktop Acquisition Desk concept: a three-item need rail beside one selected need, its real offer matches, and one evaluation](../assets/purchase-intelligence-hd043/acquisition-desk-desktop.png)

![Mobile Acquisition Desk concept: one active need with a 01/03 switcher, stacked evidence, one offer list, and vertical evaluation](../assets/purchase-intelligence-hd043/acquisition-desk-mobile.png)

Concept HTML source: [`acquisition-desk-concept.html`](../assets/purchase-intelligence-hd043/acquisition-desk-concept.html).

#### URL router & navigation contract (`src/shared/url-router.ts`)
- Extend `AtelierRouteState` for `tab === "closet"`:
  - `closetSection: "wardrobe" | "analytics" | "acquisition" | "enrich"` (query param `?csec=acquisition`; legacy `?csec=simulator` parses to `"acquisition"`, default `"wardrobe"`).
  - `purchaseNeed: string | null` (`?need=<semanticKey>`, validated against `/^[a-z0-9:_-]{4,96}$/`).
  - `purchaseOffer: string | null` (`?offer=<offerId>`, validated against `/^[a-zA-Z0-9_-]{4,80}$/`).
- Rename Closet tab `[03] SIMULATOR` (`[03] SIM`) → `[03] ACQUISITION` (`[03] SCOUT` on `<640px`).
- **Analytics cleanup:** Remove the 3 `TOP GAP MULTIPLIER` cards and `FIX (+N) ->` simulator buttons from [`ClosetAnalyticsTab.tsx`](../../src/components/closet/ClosetAnalyticsTab.tsx). Orphan cards with a corresponding `needSemanticKey` render a neutral `VIEW NEED ->` link (`?tab=closet&csec=acquisition&need=<key>`).

#### Component breakdown (`src/components/closet/`)
- `AcquisitionDeskView.tsx` — owns lazy `GET /api/purchase` fetch (never blocks Today boot), masthead (`GAPS, NOT GUESSES.`), `WATCHLIST · n` button, `+ EVALUATE ITEM` button, and `+ ADD BRIEF` action.
- `AcquisitionNeedRail.tsx` — desktop `~315px` left rail showing top 3 active needs (`role="tablist"` keyboard navigation) + `ALL NEEDS` / `LOW-EVIDENCE SIGNALS` `FoldRegion`; mobile `<640px` renders **one** active need with a `01 / 03` prev/next stepper (`44px` touch targets, `0px` radius, zero horizontal overflow at `320px`).
- `AcquisitionDecisionSheet.tsx` — selected need outcome headline, 4-cell `.stock-tyvek` evidence strip, `WHY THIS NEED EXISTS` sentence, `DISMISS NEED` control, and matched real offer list. Separate `STRONG FIT` / `SELECTIVE FIT` badge from `BUY BELOW €X` / `PRICE WAIT` / `SIZE UNVERIFIED` / `PRICE UNKNOWN` badges. Inline expansion shows fit, wear range (`p10–p90`), and buy-below price (`source` labelled: `YOUR TARGET`, `CLOSET MEDIAN`, or `SET TARGET CPW`), with `FoldRegion` (`FULL EVALUATION [+]`) for score bands, overlap counterparts, and up to 4 sample outfits.
- `ManualEvaluateSheet.tsx` — hosted in `DialogSurface` (inert background, scroll lock, focus trap, Escape/Back close). Starts **completely blank** (no prefilled garment or `€150` price), supports screenshot drop/paste (`extractGarmentProfileFromFile`), URL paste, or manual attribute selection (`src/shared/garment-taxonomy.ts`), and labels results `USER-SUPPLIED CANDIDATE`.
- `AcquisitionWatchlistSheet.tsx` — hosted in `DialogSurface`, showing watched offers, observed price history (`purchase_price_observations` delta vs first-seen & reservation price), freshness badge, and `REFRESH NOW` trigger.

#### Mandatory empty & degraded states

| State | UI Copy & Badge | Primary Action |
| :--- | :--- | :--- |
| No confident need | `NO CONFIDENT GAPS IN CURRENT WARDROBE.` (zero products/presets shown) | `+ ADD A BRIEF` or `EVALUATE A SPECIFIC ITEM` |
| Need present, `0` offers | Need evidence remains; `NO MATCHING OFFERS IN ENABLED SOURCES YET.` | `PASTE A PRODUCT LINK` / `+ EVALUATE ITEM` |
| Offer missing price | `[PRICE UNKNOWN]` — CPW & buy-below omitted, never defaulted to `€150` | `ADD / VERIFY PRICE` |
| No target CPW & `<3` priced role items | `[SET TARGET CPW]` — fit & wear range shown; buy-below omitted (`no_target_cpw`) | `SET TARGET CPW (€/WEAR)` |
| Size profile unset for role | `[SIZE UNVERIFIED]` alongside stock status | `SET SIZE PROFILE` (optional) |
| Offer stale or out of stock | Muted row with `[STALE]` / `[OUT OF STOCK]`; `VIEW OFFER ↗` demoted | `REFRESH OFFER` |
| Source failed / Zara no browser | Banner `SOURCE UNAVAILABLE (ZARA_IE: NO BROWSER ENDPOINT)` — never disguised as `0` offers | `VIEW SOURCE STATUS` |

---

### 4.7 API, Actions & Background Job Contracts

1. **`GET /api/purchase` (`src/app/api/purchase/route.ts` — added in `S2`):**
   - Query params: `view=desk|needs|watchlist` (default `desk`), optional `need=<semanticKey>`, `offer=<offerId>`.
   - Headers: `X-Heimdall-Trace-Id`, `Cache-Control: private, no-store`, `Vary: Cookie`.
   - Server-side `globalThis` LRU cache keyed by `(tenantId, wardrobeDbRevision, purchaseRevision, styleModelDigest, calibrationDigest, purchasePolicyVersion)` and registered in `clearHeimdallGlobals()`.

2. **`POST /api/actions` (`src/lib/actions/purchase.ts` — Zod-validated payloads, `jsonTraced` responses):**
   - `evaluate_purchase_item`: `{ action: "evaluate_purchase_item", itemSpec, priceMinor?: number | null, shippingMinor?: number | null, variants?: OfferSizeVariant[] }` → ephemeral `PurchaseEvaluation`.
   - `save_purchase_brief` / `archive_purchase_brief`: create, update, or archive a row in `purchase_briefs`.
   - `save_purchase_offer`: normalize & persist a manual item or SSRF-fetched single product URL into `purchase_offers` (+ initial `purchase_price_observations` row).
   - `watch_purchase_offer` / `unwatch_purchase_offer`: toggle `watch_state` (`'watching' | 'none' | 'archived'`) + write `purchase_feedback`.
   - `record_purchase_feedback`: record `dismiss_need`, `undismiss_need`, `dismiss_offer`, `mark_purchased`, or `link_owned_garment`.
   - `refresh_purchase_offers`: enqueue `purchase.refresh_offers` (watched offers) or `purchase.scout_sources` (enabled source adapters for active needs) onto `jobs.db` (`pool: "web_scout"`).

3. **Durable `jobs.db` Handlers (`src/lib/jobs/handlers.ts`):**
   - `purchase.refresh_offers` (`pool: "web_scout"`, idempotency key `purchase:refresh:<userSlug>`): re-reads watched `source_url`s respecting `minHostDelayMs`, appends `purchase_price_observations`, marks unreachable pages `fetch_status = 'stale'`, and emits a `CompletionTicket` only when an offer crosses `<= reservationPrice` or returns to stock in the user's size.
   - `purchase.scout_sources` (`pool: "web_scout"`, idempotency key `purchase:scout:<userSlug>`): iterates tenant-enabled & instance-allowed sources, scans sitemaps using `purchase_source_cursors`, prefilters slugs against active top needs, fetches up to `maxProductReadsPerNeedPerDay` / `maxProductReadsPerTenantPerDay`, extracts `PurchaseItemSpec` + `enrichment-worker` OKLab swatches, persists matching offers, and records source health (`ok`, `unavailable_no_browser`, `unavailable_challenge`, `http_error`).

---

## 5. Lean Implementation Slices (`S0` – `S7`)

> [!TIP]
> For concrete single-PR milestone tickets (`M01`–`M14`), exact file scopes, `HD-047` mobile parity cutover notes, and per-milestone verification commands, use the companion runbook: [`2026-12-21-hd043-implementation-milestones.md`](2026-12-21-hd043-implementation-milestones.md).

Each slice lands green on its own commit(s) with tests and doc sync before the next starts.

| Slice | Scope | Key Files | Depends On |
| :---: | :--- | :--- | :---: |
| **`S0`** | Versioned `StylingModel` (`v1`) + explicit `{ model, taste, env }` threading; `0-diff` parity | `src/types/styling-model.ts`, `src/lib/styling/{styling-model,engine,planners,analytics,triptych-baker}.ts`, `tests/lib/styling/styling-model.test.ts` | — |
| **`S1`** | Pure `evaluatePurchase()`, fixed benchmarks, `requiredGarmentId` enumeration, transitional `simulate_purchase` adapter | `src/types/purchase.ts`, `src/lib/purchasing/evaluate.ts`, `src/lib/styling/engine.ts`, `tests/lib/purchasing/evaluate.test.ts` | `S0` |
| **`S2`** | Pure `derivePurchaseNeeds()`, `purchase_briefs`/`purchase_feedback` tables, `GET /api/purchase` (`needs` view) | `src/shared/purchase-keys.ts`, `src/lib/purchasing/needs.ts`, `src/lib/db/{schema,repositories}.ts`, `src/app/api/purchase/route.ts`, `tests/api/purchase.test.ts` | `S0`–`S1` |
| **`S3`** | Acquisition Desk UI, URL router `?csec=acquisition`, delete `SIM_PRESETS` & `getBridgeArchetypes()`, Analytics `VIEW NEED ->` links | `src/shared/{url-router,garment-taxonomy}.ts`, `src/components/closet/{AcquisitionDeskView,AcquisitionNeedRail,AcquisitionDecisionSheet,ManualEvaluateSheet,ClosetAndSimulator,ClosetAnalyticsTab}.tsx`, delete `simulator-presets.ts` & `ClosetSimulatorTab.tsx`, `tests/invariants/no-hardcoded-candidates.test.ts` | `S2` |
| **`S4`** | `purchase_offers` table, optional `userProfile.sizeProfile`, tiered `targetCpwMinor` setting, manual/screenshot/URL offer inbox & inline decision sheet | `src/lib/core/config-schemas.ts`, `src/lib/purchasing/{offers,ssrf-guard,taxonomy-mapper}.ts`, `src/lib/actions/purchase.ts`, `src/components/settings/ControlPlaneView.tsx` | `S3` |
| **`S5`** | `purchase_price_observations`, `AcquisitionWatchlistSheet`, `"web_scout"` job pool, `purchase.refresh_offers` job & threshold alerts | `src/types/jobs.ts`, `src/lib/jobs/{queue,handlers}.ts`, `src/components/closet/AcquisitionWatchlistSheet.tsx`, `tests/lib/purchasing/watchlist-refresh.test.ts` | `S4` |
| **`S6`** | Public-web `OfferSource` adapters: `S6a` HTTP (`marks_spencer_ie`, `charles_tyrwhitt_ie`), `S6b` external CDP (`zara_ie`), `S6c` catalogue-only (`primark_ie`) + admin source controls | `src/lib/purchasing/sources/{index,marks-spencer-ie,charles-tyrwhitt-ie,zara-ie,primark-ie,cdp-client}.ts`, `src/components/admin/`, `tests/lib/purchasing/sources/*.test.ts` + saved HTML/JSON-LD fixtures | `S5` |
| **`S7`** | Outcome feedback loop (`mark_purchased` → `link_owned_garment` → realized wears vs `p10/p50/p90` replay) & versioned `purchase_policy.v2` calibration tooling | `src/lib/purchasing/feedback-replay.ts`, `tests/lib/purchasing/feedback-replay.test.ts` | `S4`–`S6` |

### Per-Slice Exit Criteria

- **`S0` Exit:** `resolveStylingModel()` produces pinned `styleModelDigest`s for all 3 style packs; `scoreOutfitCandidate()` and `generateRankedOutfits()` make zero internal `loadConfig()` calls; Top-75 across all 5 modes + 5-day week plan are `0-diff` identical against pre-`S0` snapshots; mutating a rubric weight without bumping `styleModelVersion` fails `styling-model.test.ts`.
- **`S1` Exit:** `evaluatePurchase()` is pure and deterministic (`recencyReferenceMs: null`, `includeLookbookBonus: false`); `requiredGarmentId` enforces every mode/weather/style-pack veto (e.g., jeans still fail `sharp_tailoring`, unlayered summer dress fails `11°C`); `exact: false` lower bounds are surfaced honestly when budget-capped; missing price yields `allInPriceMinor: null` and never `€150`; `skip_overlap` fires only on `maxSimilarity >= 0.82`.
- **`S2` Exit:** `GET /api/purchase?view=needs` enforces `401`, `400`, and cross-tenant isolation (`routes.length === 19` in `design-system.test.ts`); well-covered roles emit zero needs; thin closets emit `"low"` confidence; payload contains zero product names, brands, images, or prices.
- **`S3` Exit:** `SIM_PRESETS`, `ClosetSimulatorTab.tsx`, `simulator-presets.ts`, `BridgePresetKey`, `BridgeArchetypeSpec`, `getBridgeArchetypes()`, `gapOpportunities`, and `triggerPresetSimulation` are completely deleted; `no-hardcoded-candidates.test.ts` enforces zero production candidate presets; manual evaluation sheet starts blank; `320px` mobile audit passes with single-need `01 / N` stepper and `0px` horizontal overflow.
- **`S4` Exit:** Users can configure optional `sizeProfile` and `targetCpwMinor`; offers match active needs via `evaluatePurchase()`; `SIZE UNVERIFIED`, `PRICE UNKNOWN`, and `SET TARGET CPW` badges render honestly when data is absent; `STRONG FIT` + `PRICE WAIT` render side-by-side when fit is high but `allInPriceMinor > reservationPrice`.
- **`S5` Exit:** Watched offers record `purchase_price_observations` without bumping `getDbRevision()` on unchanged checks; SSRF guard blocks private/link-local IPs and redirects; `purchase.refresh_offers` is idempotent and marks failed fetches `stale` rather than deleting or hiding offers.
- **`S6` Exit:** Saved offline fixture tests pass for M&S IE (verifying EUR embedded state overrides contradictory JSON-LD `GBP`), Charles Tyrwhitt IE, Zara IE (`ProductGroup` `hasVariant` expansion behind mocked CDP transport), and Primark IE (`purchasableOnline: false` excluded from online buy shortlist); `zara_ie` cleanly reports `unavailable_no_browser` when `browserCdpUrl` is empty and `unavailable_challenge` on `403`/anti-bot pages; all sources default to disabled.
- **`S7` Exit:** Purchased offers can link to newly onboarded `garments.id`; realized wear counts compare against stored evaluation `wearRange` (`p10`/`p50`/`p90`) without mutating historical evaluation digests.

---

## 6. Verification & Test Plan

- **Unit & Domain Suites (`npm test` — isolated temp `HEIMDALL_DATA_DIR`, zero live network):**
  - `tests/lib/styling/styling-model.test.ts` — version/digest pinning, zero `loadConfig()` spy check, `0-diff` Top-75 golden parity across `menswear`, `womenswear`, `unisex`, and `calibrationDigest` isolation.
  - `tests/lib/purchasing/evaluate.test.ts` — determinism, `requiredGarmentId` gate enforcement vs `lockedIds`, lookbook-bonus neutralization, canonical twin deduplication, truncation `lowerBound` flag, continuous OKLab overlap vs 4-field equality, wear range (`0` wears when `0` unlocks), tiered `reservationPrice` (`user_target` → `wardrobe_role_median` → `none`), and `sizeMatch` (`in_stock` / `out_of_stock` / `unverified`).
  - `tests/lib/purchasing/needs.test.ts` — Bayesian mode demand ($N=0$ prior vs $N=50$ wear logs), coverage deficit, orphan grouping by missing complementary role, single-point redundancy, explicit briefs, dismissal persistence, and low-evidence demotion.
  - `tests/lib/purchasing/taxonomy-mapper.test.ts` — lexical mapping, multi-pack detection (`3-pack`), unknown-attribute preservation, and mocked `enrichment-worker` `/segment-and-oklch` (`method: "oklab"`) vs lexical colour fallback.
  - `tests/lib/purchasing/ssrf-guard.test.ts` — scheme check, DNS private/link-local/IPv6-mapped IP rejection, redirect hop re-validation, and byte-limit abort.
  - `tests/lib/purchasing/sources.test.ts` — saved HTML/XML/JSON-LD snapshots for M&S IE, Charles Tyrwhitt IE, Zara IE, and Primark IE via `stubFetch` + fake CDP transport (zero live internet).
  - `tests/api/purchase.test.ts` — `GET /api/purchase` and `POST /api/actions` (`401`, `403`/cross-tenant isolation, `400` Zod errors, happy paths, `/api/state` boot payload non-regression).
  - `tests/invariants/no-hardcoded-candidates.test.ts` (from `S3`) — static AST/grep check confirming `SIM_PRESETS`, `BridgeArchetypeSpec`, `getBridgeArchetypes`, and `BridgePresetKey` do not exist anywhere under `src/`.
- **Full CI & Parity Gates (run per slice):**
  ```bash
  npm run typecheck
  npm run test:all
  DOCKER_BUILD=1 npm run build
  node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json   # S0 & S1
  ```

---

## 7. Required Doc Updates (Per Slice Landing)

- **[`docs/LOW_LEVEL_DESIGN.md`](../LOW_LEVEL_DESIGN.md):** Document `StylingModel` (`v1`) & 3-digest provenance (`S0`), replace `simulatePurchaseUnlock()` with `evaluatePurchase()` math & benchmarks (`S1`), add `purchase_*` SQLite schemas & `GET /api/purchase` / `purchase.*` action contracts (`S2`–`S5`), and document `web_scout` pool + `OfferSource` adapter rules (`S5`–`S6`).
- **[`docs/HIGH_LEVEL_DESIGN.md`](../HIGH_LEVEL_DESIGN.md):** Add the Acquisition Desk dataflow, `StylingModel` boundary, `enrichment-worker` OKLab swatch reuse, and opt-in public-web / external-CDP boundary (`S3`–`S6`).
- **[`docs/DESIGN_SYSTEM.md`](../DESIGN_SYSTEM.md):** Only if a new reusable visual class is introduced (current design reuses `.swiss-grid`, `.stock-tyvek`, `.chrome-cap-strip`, `.dymo-punch`, `.tab-secondary`, `.action-cell`, `DialogSurface`, and `FoldRegion`).
- **[`README.md`](../../README.md):** Update user-facing feature overview once `S3`–`S6` ship (and run `node scripts/tools/generate-architecture-diagram.mjs --check` or regenerate SVGs if topology boxes change).
- **[`docs/ROADMAP_AND_BACKLOG.md`](../ROADMAP_AND_BACKLOG.md):** Keep `HD-043` slice progress (`S0`..`S7`) and commit SHAs current.
- **[`AGENTS.md`](../../AGENTS.md):** Add the permanent no-hardcoded-candidate-inventory and `StylingModel` version-bump invariant once `S0`/`S3` land (keeping `AGENTS.md <= 20,000` bytes).
- **[`findings.md`](../../findings.md)** *(local-only, gitignored)*: Mark `[M-25]` superseded/closed when `S3` lands and note the removal of the 12 bridge-archetype `generateRankedOutfits` runs under `[H-16]`.

---

## 8. Resolved Product & Architecture Decisions (`2026-12-20`)

All five open questions from the `2026-12-19` draft are now locked:

| # | Question | Locked Resolution (`2026-12-20`) |
| :---: | :--- | :--- |
| **1** | **Size & fit matching** | Optional nullable `userProfile.sizeProfile`; filter/verify variant stock when configured for that role, otherwise keep offers eligible with an explicit `SIZE UNVERIFIED` badge (`size_unverified`). Never guess size from `fitSilhouette`. |
| **2** | **Target CPW & buy-below default** | Strict 3-tier resolution: explicit user `targetCpwMinor` → user's own wardrobe category median CPW (`>= 3` priced items in category) → `null` (`WATCH` / `no_target_cpw`, prompting user to set target CPW). No universal `€9` or `€4` fallback. |
| **3** | **Crawl cadence & budgets** | Disabled by default; `web_scout` pool (`1` global / `1` per-tenant, `>= 2.5s` per-host spacing), `24h` sitemap cursor check, `<= 15` product reads/need/day (`<= 40`/tenant/day), `72h` offer staleness, `14d` expiry, `12h` watched-offer refresh. |
| **4** | **Zara browser runtime (`S6b`)** | Keep `web` (`1024m`) and `enrichment-worker` (`1792m`) lean with zero bundled Chromium. HTTP adapters (`marks_spencer_ie`, `charles_tyrwhitt_ie`, `primark_ie`) run in-process; `zara_ie` connects to an optional external `global_config.purchasing.browserCdpUrl` and reports `unavailable_no_browser` when unconfigured. |
| **5** | **Attribute/OKLCH extraction & legacy enum** | Zero paid VLM calls: deterministic lexical taxonomy mapper (`taxonomy-mapper.ts`) + `enrichment-worker` `/segment-and-oklch` (`method: "oklab"`, zero ONNX RAM load) on product images, with low-confidence colour-centroid fallback. Legacy `verdict` enum stays only in the `S1`–`S2` compatibility adapter and is deleted in `S3`. |

No blocking open questions remain. Execution begins with **Slice `S0` (`StylingModel` `v1` baseline)** when approved.

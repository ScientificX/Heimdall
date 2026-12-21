# HD-047 — Mobile Field Edition UX: Contact-Sheet Stage, Tyvek Dossier Sheets & 4-Tab Shell

- **Status:** Implemented (2026-12-20)
- **Date:** `2026-12-20`
- **Repo Baseline:** `fea8674` (`main`, post-`HD-045`) plus current uncommitted documentation updates for `HD-043`/`HD-044`/`HD-046` (do not reset unrelated files)
- **Backlog IDs:** `HD-047`; `findings.md` `MOB-13`–`MOB-17` (retains `HD-040` safe-area, touch-floor, `16px` input, and `DialogSurface` primitives; supersedes `HD-040`'s `<768px` shared-tree layout)
- **Related / Supersedes:** [../ROADMAP_AND_BACKLOG.md](../ROADMAP_AND_BACKLOG.md), [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), [2026-12-19-mobile-experience-hardening.md](2026-12-19-mobile-experience-hardening.md) (`HD-040` — primitives retained, `<768px` IA superseded), [2026-12-19-paint-first-today.md](2026-12-19-paint-first-today.md) (`HD-041` — staged `boot`/`today`/`board` reads), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (`HD-042` — `FoldRegion` policy), [2026-12-19-wardrobe-driven-purchase-intelligence.md](2026-12-19-wardrobe-driven-purchase-intelligence.md) (`HD-043` — Closet Acquisition Desk mobile alignment), [2026-12-20-rendered-first-top-75.md](2026-12-20-rendered-first-top-75.md) (`HD-045` — rendered-first `TodaySolve` order), [2026-12-20-runtime-performance-engineering.md](2026-12-20-runtime-performance-engineering.md) (`HD-046` — single-mounted Top-5 DOM & `image-lightbox-context` chunk deduplication), [2026-12-21-stage-b2-and-mobile-structuring.md](2026-12-21-stage-b2-and-mobile-structuring.md) (`HD-048` — refactors flat `src/components/mobile/` into `shell/`, `today/`, `plan/`, `care/`, `closet/` + adds `mobile.config.*` foldability)
- **Execution Order:** `M0` pure mobile stage/board-demand helpers & viewport gate → `M1` 4-tab mobile shell + `MobileSystemSheet` (`SYS`) → `M2` full-viewport Today Contact-Sheet Stage + pull-up Tyvek Dossier/Occasion/Weather sheets → `M3` mobile `PLAN` (5-day vertical agenda + compact Trip) & `CARE` (action-first ledger) → `M4` mobile `CLOSET` (2-up visual grid + Garment/Filter sheets) & `SYS` views (`QUEUES`/`SETTINGS` breadcrumb + fold defaults) → `M5` invariants, CDP verification updates (`test:mobile`, `test:first-paint`) & docs

---

## 1. Context & Product-Direction Rationale

`HD-040` fixed mechanical mobile defects at `320px`–`390px` (clipped header buttons, missing `env(safe-area-inset-*)` padding, sub-`24px` touch targets, `<16px` iOS auto-zoom inputs, and dialog focus/scroll locking), but deliberately kept **one shared responsive DOM tree** (`md:` overrides on desktop studio modules). As a result, the phone experience still renders a compressed desktop control room rather than a phone-native workflow.

### Measured UX Clutter Baseline (`<768px`, post-`HD-045`)

| ID | Clutter Vector | Current `<768px` Symptom & Source |
| :--- | :--- | :--- |
| **`MOB-13`** | **8–10 stacked horizontal chrome bands & duplicated readouts on Today** | Above and around a single Today look, mobile stacks: (1) header (`48px`), (2) 5-cell occasion grid (`44px`), (3) `TOP 5` / `CYCLE [75]` + `ARCH [N]` toolbar (`48px`), (4) optional calibrator hazard strip (`~56px`) & pin strip (`~52px`), (5) carousel counter + `<`/`>` row + dot row (`~84px`), (6) seam sticker + `.chrome-cap-strip` + top film rebate (`~60px`), (7) 3:4 photo + bottom film rebate + `[REGEN]`/`DEL` bar, (8) `~650px` below-fold spec sheet inside *every* horizontal slide (title, rationale, 4-row Tyvek dossier, `[METRICS]`, full card action footer), (9) sticky `MobileOutfitActionDock` (`58px`), and (10) 5-cell bottom nav (`51px`). `LOOK 01 // 05` + match score appear three times; `WEAR TODAY ->` and `BRIEF` appear twice (`src/app/page.tsx`, `OutfitCard.tsx`, `MobileOutfitActionDock.tsx`). |
| **`MOB-14`** | **Two competing Today browsing paradigms (`TOP 5` vs `CYCLE [75]`)** | Mobile forces users to choose between a 5-card horizontal carousel (where each slide also scrolls `~1,300px` vertically) and `LookDeckCycler.tsx` (which stacks three more control rows — `[<-] TOP 5` + `PREV`/`NEXT` + `[SHUF]`/`[SHORTLIST]`, sub-vibe chips + `[1:1 ONLY]`, and a 75-pill thumbnail filmstrip — before the outfit card). |
| **`MOB-15`** | **No week-at-a-glance on `5-DAY`** | `WeekAndTripView.tsx` renders an editorial masthead (`poster-numeral` `02`, subtitle, heading, 2-tab switch) above a horizontal rail of `82vw` full-height cards. Users cannot see their 5-day weather/outfit rotation on one screen. |
| **`MOB-16`** | **Zero-state & toolbar noise in `LAUNDRY` and `CLOSET`** | `LaundryHub.tsx` leads with a masthead + 2×3 6-cell KPI wall (`00` across inactive buckets) + 3 wash-load panels (including empty `NO ITEMS QUEUED` boxes). `ClosetAndSimulator.tsx` + `ClosetCatalogTab.tsx` stack a masthead, 2×2 section tabs, 5 wrapped utility buttons, optional re-tag bar, search input, and 9+ category/status chips — pushing the first garment below the fold. |
| **`MOB-17`** | **`QUEUES` occupies 20% of primary mobile navigation** | `[05] QUEUES` sits permanently in the 5-cell `320px` bottom bar (`64px`/cell) alongside daily morning/wardrobe tasks, even though queue flushing, archive auditing, calibration, and re-tagging are occasional pipeline operations akin to `SETTINGS`. |

### Product Direction: "Pocket Contact-Sheet & Tyvek Field Edition"

`docs/DESIGN_SYSTEM.md` defines every Heimdall surface as **printed archival stock clamped into a machined hardware frame**.
- **Desktop (`>=768px`) remains the Atelier Light-Table:** multi-column broadsheet matrices, side-by-side contact-sheet portraits + open Tyvek dossiers, and 5-tab top chrome (100% untouched).
- **Mobile (`<768px`) becomes the Pocket Contact-Sheet Loupe:** a dedicated mobile presentation layer (`src/components/mobile/**`) built on the exact same Graphic Realism tokens (`0px` radius, `0ms` snaps, Xerox putty/obsidian stock, `.chrome-cap-strip` + `.dymo-punch`, `.stock-tyvek` multiply cutouts, `.contact-frame` film rebates, `3%` Acid Volt sticker budget, and tri-font tension), where **one primary artifact owns the viewport** and secondary inspection/filtering pulls up on physical Tyvek/chrome `DialogSurface` sheets.

### Visual Concept Boards & Interactive Flow Loops (`docs/assets/mobile-field-hd047/`)

![01 — Today at 390×844: 9-bar clutter audit vs. full-viewport Contact-Sheet Stage (Light Mode & Anodized Dark 2×2 Tyvek Cutout Plate)](../assets/mobile-field-hd047/01-today-before-after-stage.png)

![02 — Pull-up DialogSurface sheets: Tyvek Specimen Dossier, Occasion & Board Filter Sheet, and SYS Pipelines Sheet](../assets/mobile-field-hd047/02-today-sheets-architecture.png)

![03 — Phone-native daily workflows: 5-Day Vertical Dispatch Agenda, Action-First Care Ledger, and 2-Up Closet Specimen Grid](../assets/mobile-field-hd047/03-daily-tabs-plan-care-closet.png)

![04 — Animated interaction replay: Today morning stage -> swipe -> Tyvek cutout flip -> pull-up Dossier pin & live slot swap -> unfold score metrics -> one-tap Wear Today commit](../assets/mobile-field-hd047/04-today-stage-dossier-flow.gif)

![05 — Animated shell tour: 4-tab mobile navigation across Today, Occasion sheet, 5-Day Plan, Care ledger, Closet Garment sheet, and SYS pipelines](../assets/mobile-field-hd047/05-navigation-tabs-tour.gif)

![06 — Deep dive: ~62dvh Dossier in-place [SWAP] mechanics (exposed upper portrait + live header thumb + stationary thumb target + AUTO-PAIRED companion highlight)](../assets/mobile-field-hd047/06-dossier-swap-mechanics.png)

![07 — Ergonomic comparison: 3 stationary taps (keep Dossier open) vs. 6 ping-pong taps (auto-close on [SWAP])](../assets/mobile-field-hd047/07-swap-stay-open-vs-autoclose.png)

![08 — Animated stationary-thumb [SWAP] loop inside MobileOutfitDossierSheet](../assets/mobile-field-hd047/08-live-swap-thumb-loop.gif)

```text
+------------------------------------------+   +------------------------------------------+
| HEIMDALL     [OFFICE v] [11° DRY]  [SYS] |   | SYS.DOSSIER // NO.01 · #a4c91e   [CLOSE] | <- .chrome-cap-strip
+------------------------------------------+   +------------------------------------------+
| FRM 01 / 75        [1:1 EXACT] [CUTOUTS] |   | GARMENT SPECIMEN DOSSIER // 4 PCS  TYVEK |
|------------------------------------------|   | [img] [01] BLAZER · Navy Hopsack         |
|                                          |   |       [SWAP]                     [PIN]   |
|                                          |   | - - - - - - - - - - - - - - - - - - - - -|
|          FULL-STAGE 3:4 PORTRAIT         |   | [img] [02] BASE TOP · Sky Twill NON-IRON |
|         (or 2x2 Tyvek Cutout Plate)      |   |       [SWAP]                  [PINNED]   |
|                                          |   | - - - - - - - - - - - - - - - - - - - - -|
|          <-- swipe 01 .. 75 -->          |   | [BRIEF WEAR]  [SHORTLIST]  [+] [-] [ARCH]|
|                                          |   | [REGEN 1:1]                         [DEL]|
|                                     [+]  |   |------------------------------------------|
|------------------------------------------|   | METRICS // 95/99 · PEEL 91        [OPEN] | <- FoldRegion
| Navy Hopsack Blazer & Sky Twill Shirt    |   +------------------------------------------+
| 95% MATCH · PEEL 91 · [■][■][■][■]       |
+------------------------------------------+
| [DOSSIER · 4] |  WEAR TODAY ->   | BRIEF | <- Single Hardware Trigger Row (0 scroll)
+------------------------------------------+
|  [01] TODAY | [02] PLAN | [03] CARE | [04] CLOSET | <- 4-Cell 80px+ Bottom Matrix
+------------------------------------------+
```

---

## 2. Locked Decisions & Non-Goals

### Locked Decisions (User-Confirmed `2026-12-20`)

1. **Unified Full-Screen Contact-Sheet Stage + Pull-Up Tyvek Dossier Sheet on Today:**
   - Replace both the mobile Top-5 vertical-in-horizontal carousel and the separate mobile `LookDeckCycler` toolbar wall with **one locked-viewport (`100dvh`, zero document scroll) Contact-Sheet Stage**.
   - Users swipe horizontally across ranked looks (`01..75`, rendered-first per `HD-045`). Garment breakdown, `[PIN]`, `[SWAP]`, `[BRIEF WEAR]`, `[+]`/`[-]` affinity, `ARCHIVE [X]`, lookbook render/regen/delete, and a folded `[METRICS]` breakdown live in a pull-up **`MobileOutfitDossierSheet`** (`DialogSurface`).
   - Occasion switching (`5` modes) + deck refinements (sub-vibe, `1:1 ONLY`, `SHUFFLE`, shortlist compare, archived drawer trigger) live in a compact **`MobileOccasionSheet`** opened from the top bar's `[<MODE> ▾]` pill. Weather slices, thermal simulator overrides, and yesterday's thermal feedback live in **`MobileWeatherSheet`** opened from the weather pill.
2. **4 Daily Bottom Tabs + `SYS` Sheet for Occasional Ops:**
   - Primary mobile bottom navigation (`nav[aria-label="Primary"]`) renders **4 wide cells** (`>=80px` wide at `320px`): **`TODAY`**, **`PLAN`** (`tab="week"`), **`CARE`** (`tab="laundry"`), and **`CLOSET`** (`tab="closet"`).
   - Occasional/pipeline surfaces — **`QUEUES`** (`tab="queues"`), **`30S TASTE CALIBRATOR`**, **`SETTINGS`** (`tab="config"`), **`ADMIN`** (`/admin`), Wardrobe **`SCOPE`** toggles, **`THEME`**, and **`SIGN OUT`** — live in **`MobileSystemSheet`** (`SYS` button in the top-right header, displaying a live badge/dot when queues or uncalibrated lanes warrant attention).
3. **Dedicated `<768px` Mobile View Layer (`src/components/mobile/**`), Desktop Untouched:**
   - Desktop (`>=768px`) keeps its exact existing components, 5-tab top header, `OutfitCard`, `LookDeckCycler`, `WeekAndTripView`, `LaundryHub`, `ClosetAndSimulator`, and `QueuesHubView` with zero geometry changes.
   - Mobile (`<768px`) mounts purpose-built view shells under `src/components/mobile/**` wired to the **exact same** `useWorkspaceData`, `useTodayActions`, `useAtelierRouter`, `useJobsPoller`, `DialogSurface`, `FoldRegion`, and `tokens.css` primitives.
4. **100% Graphic Realism Fidelity:**
   - Zero `rounded-*` (except `rounded-none`), zero `backdrop-blur*`, zero soft `shadow-*` (only `2px 2px 0 0 #090A0D` on `.vinyl-sticker`), zero smooth transitions/animations (`0ms` snaps and `steps()` mechanical loaders only), and strict `3%` Acid Volt budget.
5. **Preserve `HD-041` Paint-First Boot & `HD-045` Rendered-First Order:**
   - Initial mobile Today paint still SSR-renders the live chrome + in-frame `[data-today-boot-skeleton]` and fetches **only** `view=boot` + `view=today` (5-look head). The full 75-look `view=board` loads lazily via `workspace.ensureBoard()` only when swiping near the end of the 5-look head (`index >= 3`), opening board-level filters/swaps, or landing on a `?view=deck` / `?outfit=<hash>` deep link.
6. **Canonical URL Router Compatibility:**
   - Keep `src/shared/url-router.ts` query parameters (`tab`, `mode`, `view`, `outfit`, `look`, `pin`, `vibe`, `photos`, `compare`, `archived`, `rendered`, `cat`, `status`, `panel`, `q`, `queue`) 100% compatible across mobile and desktop so deep links, browser Back/Forward, and window resizes never break or lose state.

### Explicit Non-Goals

- **No desktop UI redesign** (`>=768px` remains pixel-identical).
- **No scoring, style-pack, calibration, job-queue, API route, or SQLite schema changes** (`0-diff` Top-75 parity preserved; route count in `tests/invariants/design-system.test.ts` remains `18`).
- **No third-party UI/sheet/gesture dependencies** (no Vaul, Radix, Framer Motion, or Swiper — build strictly on native scroll-snap, `DialogSurface`, and `FoldRegion`).
- **No offline Service Worker (`sw.js`)** in this slice (tracked separately in `HD-016`).
- **No removal of mobile access to power features:** Trip Capsule, Vision Re-Tag, Triptych Baker, Purchase Simulator / `HD-043` Acquisition Desk, and `config.json` Settings all remain reachable on mobile through clean sheets or `SYS` views rather than cluttering primary daily screens.

---

## 3. Current Baseline, Constraints & Risks

1. **SSR Hydration & Single Mounted Viewport Tree:**
   - During SSR and the initial client hydration pass, `window.matchMedia` is unavailable. Rendering different HTML on server vs. first client render causes React hydration mismatches, while keeping *both* desktop and mobile trees mounted via `md:hidden` / `hidden md:block` after hydration duplicates `<img>` loads, `id` attributes, keyboard listeners, and landmark queries in `scripts/verify/mobile-layout.mjs`.
   - **Mitigation:** `WorkspaceBootFrame` uses pure CSS (`md:hidden` / `hidden md:flex`) for its lightweight static boot shell (zero duplicate `id`s). Once hydrated (`useMobileViewport()` hook backed by `window.matchMedia("(max-width: 767px)")`), `HomePage` mounts **only** `<MobileWorkspace />` when `isMobile === true` or the existing desktop `<main>`/header tree when `isMobile === false`.
2. **Staged Head-to-Board Hand-Off (`HD-041` + `HD-045`):**
   - `scripts/verify/first-paint.mjs` Gate 2 fails if a default `/?` load requests `view=board`, `view=week`, or `view=full` before user interaction.
   - Because `HD-045` orders `TodaySolve` rendered-first *before* `today` (`0..4`) and `board` (`0..74`) slice it, `board.todayOutfits.slice(0, 5)` has the **exact same hashes and indices** as `head.todayOutfits`. Adding an explicit `wantBoard` flag (`ensureBoard()`) to `planWorkspaceRequests()` lets mobile paint looks `01..05` immediately from `view=today` and seamlessly append looks `06..75` on demand with zero slide jump.
3. **Chained `DialogSurface` History Markers (`useDialogSurface.ts`):**
   - `useDialogSurface({ history: true })` pushes a `heimdallOverlay` history state marker and calls `history.back()` on close when `location.href` is unchanged (`src/hooks/useDialogSurface.ts:134-187`). Opening a second `history: true` modal (e.g., `MobileSystemSheet` → `TasteCalibratorModal`, or `MobileOccasionSheet` → `ArchivedQueuePanel` drawer) requires unwinding the first sheet before pushing the next marker (as `openMobileCalibrator` already does in `src/app/page.tsx:1032-1039`) or providing a shared `transitionDialog(closeCurrent, openNext)` helper so `popstate` never closes the newly opened sheet.
4. **Tailwind v4 Cascade (`[H-22]`) & iOS Viewport Constraints:**
   - Keep reusable mobile structural classes inside `@layer components` in `src/styles/tokens.css` / `src/styles/globals.css`, verify computed `16px` input font sizes and `44px`/`36px` hit areas in headless Chrome, and keep the Today stage locked inside `h-[100dvh] overflow-hidden` flex column geometry so Safari's dynamic address bar and notches (`--safe-top`, `--safe-bottom`) never clip the bottom trigger dock.
5. **TypeScript Test Boundary (`tsconfig.test.json`):**
   - `.tsx` files are excluded from `tsconfig.test.json`. All mobile stage index resolution, `head -> board` prefetch threshold math, active filter badge derivation, care-bucket pruning, and fold dispositions must live in pure `src/shared/*.ts` modules with unit tests under `tests/shared/`.
6. **Coordination with `HD-043` (Purchase Intelligence):**
   - `HD-043` Slice `S3` replaces `ClosetSimulatorTab.tsx` with `AcquisitionDeskView.tsx` (`?tab=closet&csec=acquisition`), which already specifies a `<640px` single-need `01 / 03` stepper and `DialogSurface` sheets (`ManualEvaluateSheet`, `AcquisitionWatchlistSheet`). `MobileClosetView` will host the active Simulator/Analytics sub-views cleanly behind a single `[GAPS & SIM]` (or `[ACQUISITION]` once `HD-043` lands) segmented mode so neither plan blocks the other.

---

## 4. Target Design

```mermaid
flowchart TD
  Router["useAtelierRouter + useWorkspaceData + useTodayActions"] --> Gate{"useMobileViewport (<768px)"}
  Gate -->|"false (>=768px)"| Desktop["Existing Desktop Atelier Tree (Untouched)"]
  Gate -->|"true (<768px)"| MobileShell["MobileShell (Top Command Bar + 4-Tab Bottom Matrix)"]
  MobileShell --> Today["[01] MobileTodayStage (100dvh Contact-Sheet Stage)"]
  MobileShell --> Plan["[02] MobilePlanView (5-Day Agenda + Compact Trip)"]
  MobileShell --> Care["[03] MobileCareView (Action-First Care Ledger)"]
  MobileShell --> Closet["[04] MobileClosetView (2-Up Specimen Grid)"]
  MobileShell --> SysViews["SYS Views: MobileQueuesView & MobileConfigView"]
  Today --> Dossier["MobileOutfitDossierSheet (DialogSurface + Tyvek + FoldRegion)"]
  Today --> Occasion["MobileOccasionSheet (Modes + Vibe/1:1/Shuffle/Compare/Archive)"]
  Today --> Weather["MobileWeatherSheet (3-Slice Commute + Sim + Thermal Feedback)"]
  MobileShell --> SysSheet["MobileSystemSheet (Queues, Calibrator, Settings, Scope, Theme, Admin)"]
  Closet --> GarmentSheet["MobileGarmentSheet & MobileClosetFilterSheet (DialogSurface)"]
```

### 4.1 Viewport Gate & Bundle Boundaries (`src/hooks/useMobileViewport.ts`, `src/app/page.tsx`, `src/components/today/WorkspaceBootFrame.tsx`)

- **`src/hooks/useMobileViewport.ts` *(new)*:**
  - Subscribes to `window.matchMedia("(max-width: 767px)")` via `useSyncExternalStore` (server snapshot `false`, client snapshot immediate on hydration).
- **`WorkspaceBootFrame.tsx` (SSR / Pre-State First Paint):**
  - Desktop (`hidden md:block` / `md:flex`) retains the current 5-tab top header + `TodayBootSkeleton`.
  - Mobile (`md:hidden`) renders the **new 44px single-row command bar** (`HEIMDALL` | `[OFFICE ▾]` | `--°` | `SYS ≡`), a full-stage darkroom boot frame (`data-today-boot-skeleton=""` with `.chamber-halftone--dark` + `.scan-aperture-bar` + 4-stage compact ledger so `scripts/verify/first-paint.mjs` Gate 1 passes without change), and the **4-cell bottom nav** (`TODAY`, `PLAN`, `CARE`, `CLOSET`).
- **`src/components/mobile/MobileWorkspace.tsx` *(new)*:**
  - Mounted when `isMobile` is `true` after `state` boot completes.
  - Dynamically imports non-Today mobile views (`MobilePlanView`, `MobileCareView`, `MobileClosetView`, `MobileQueuesView`, `MobileConfigView`) and sheets (`MobileOutfitDossierSheet`, `MobileOccasionSheet`, `MobileWeatherSheet`, `MobileSystemSheet`, `MobileGarmentSheet`) via `next/dynamic` so initial mobile Today JS stays minimal. All mobile views import `useImageLightbox` strictly from `@/components/ui/image-lightbox-context` (never `ImageLightbox.tsx`) and debounce search/range inputs per `HD-046` Phases 3–4.

### 4.2 4-Tab Mobile Shell, Contextual Command Bar & `MobileSystemSheet` (`SYS`)

- **`src/components/mobile/MobileShell.tsx` *(new)*:**
  - Root `#heimdall-app-shell` (`h-[100dvh] flex flex-col overflow-hidden bg-[var(--bg-canvas)]`).
  - **Top Command Bar (`h-11` + `pt-safe`, `border-b border-[var(--border-grid)]`):**
    - **Brand Trigger:** Volt square + `HEIMDALL` (`tap`, resets to Today default).
    - **Contextual Center Controls (`min-w-0 flex-1 flex items-center justify-end gap-1 px-1`):**
      - When `tab === "today"`:
        - **Occasion Trigger (`[data-mobile-occasion-trigger]`):** `tap-dense h-9 px-2 border border-[var(--border-strong)] bg-[var(--bg-panel)]` showing active `shortLabel` (`OFFICE ▾`, `NO-IRON ▾`, `TAILORED ▾`, `WEEKEND ▾`, `EVENING ▾`) plus an orange/volt dot when deck refinements (`locked.length > 0`, `vibe !== "all"`, `photosOnly`, `shuffled`) are active.
        - **Weather Trigger (`[data-mobile-weather-trigger]`):** `tap-dense h-9 px-2 border` showing `11° DRY` or cyan `9° RAIN` (or orange dot when `tempOverride`/`rainOverride` is active).
      - When `tab === "queues"` or `tab === "config"` (system destinations outside the 4 bottom tabs):
        - **`[<- TODAY]`** quick-return cell + active system badge (`SYS // QUEUES` or `SYS // CFG`).
      - When `tab === "week" | "laundry" | "closet"`:
        - Compact tabular telemetry stamp (`5-DAY`, `${pendingCount} CARE`, `${garmentsCount} PCS`).
    - **`SYS` Trigger (`button[aria-haspopup="dialog"][data-mobile-sys-trigger]`):** `tap h-11 px-2.5` (`SYS ≡`), with an attention badge when `totalQueueCount > 0` or `!isAnyTasteCalibrated(config.tasteProfile) && !config.tasteProfile.dismissedPrompt`.
    - Bottom edge: `HeimdallSyncRail`.
  - **Scroll Architecture:**
    - When `tab === "today"` (and not in `compare` overlay): `<main>` uses `flex-1 min-h-0 overflow-hidden flex flex-col` — **zero vertical page scroll**.
    - For all other tabs (`week`, `laundry`, `closet`, `queues`, `config`): `<main>` uses `flex-1 min-h-0 overflow-y-auto overscroll-y-contain mobile-gutter py-2.5 space-y-2.5`.
  - **4-Cell Bottom Navigation (`nav[aria-label="Primary"]`):**
    - `grid grid-cols-4 gap-[1px] bg-[var(--border-grid)] border-t border-[var(--border-grid)] pb-safe-nav`.
    - Cells (`min-h-[48px]`, `>=80px` wide at `320px`):
      1. `[01] TODAY` (`tab: "today"`)
      2. `[02] PLAN` (`tab: "week"`)
      3. `[03] CARE` (`tab: "laundry"`, badge = `hamperCount` or active care count)
      4. `[04] CLOSET` (`tab: "closet"`)
    - Active cell: `aria-current="page"`, `bg-[var(--signal-volt)] text-[#090A0D] border border-[#090A0D] font-bold`, and `2px` top `#090A0D` bar. When `tab` is `"queues"` or `"config"`, none of the 4 bottom tabs claims `aria-current="page"`; the header `SYS` button highlights as active (`bg-[var(--tab-active-bg)] text-[var(--tab-active-ink)]`), and tapping any of the 4 bottom tabs exits immediately to that daily tab.
- **`src/components/mobile/MobileSystemSheet.tsx` *(new, replaces `MobileMenuSheet.tsx`)*:**
  - Built on `DialogSurface` + `useDialogSurface({ history: true })` with `aria-labelledby="mobile-menu-title"` (preserving the dialog landmark ID).
  - Grouped into clear tactile sections:
    1. **Pipelines & Calibration:**
       - `QUEUES & PIPELINE HUB` (`BAKE ${bakeCount} · ARCH ${archCount} · RETAG ${retagCount}`) → navigates to `?tab=queues`
       - `30S TASTE CALIBRATOR` (shows active lane label + `UNCALIBRATED` volt chip if uncalibrated) → transitions cleanly via `transitionDialog` to `TasteCalibratorModal`
    2. **Wardrobe Scope & Appearance:**
       - `SCOPE // INCOMING ORDERS` (`ON` / `OFF`)
       - `SCOPE // WISHLIST PREVIEW` (`ON` / `OFF`)
       - `THEME` (`[DRK]` / `[LGT]`)
    3. **System & Session:**
       - `SETTINGS / CONFIG.JSON` → navigates to `?tab=config`
       - `ADMIN CONSOLE` (admin only) → `/admin`
       - `SIGN OUT` (`[OUT]`, crimson)

### 4.3 Today: Full-Viewport Contact-Sheet Stage (`src/components/mobile/MobileTodayStage.tsx`)

Unifies Top-5 and Deck into one tactile darkroom stage filling `main` (`flex-1 min-h-0 flex flex-col`):

1. **Conditional Active-Constraint Micro-Bar (`shrink-0`, rendered *only* when `lockedIds.length > 0 || subVibe !== "all" || lookbookOnly || shuffledOrder !== null`):**
   - Single `32px` `.stock-tyvek` strip showing compact active filter pills (e.g. `PIN: Navy Blazer [X]`, `VIBE: Blazers [X]`, `1:1 ONLY [X]`, `SHUFFLED [X]`) + `[RESET]`. Takes `0px` in the default morning state.
2. **Contact-Sheet Frame (`flex-1 min-h-0 flex flex-col border border-[var(--border-strong)] bg-[#090A0D]`):**
   - **Top Film-Rebate Bar (`.contact-frame__rebate`, `shrink-0`):**
     - Left: tabular counter `FRM 01 / 75` (uses `activeSlide + 1` and `activeTotal`; when board is filtered, `01 / ${activeDeck.length} (FILT)`), plus `<` / `>` `36×36px` `.tap-dense` step triggers for single-handed button stepping alongside swipe.
     - Right: single focal badge (`1:1 EXACT` `.vinyl-sticker`, degraded render badge if applicable, or `TWIN` `.dymo-punch`) + `[CUTOUTS]` / `[PHOTO]` mode toggle when `hasLookbook` is true (or `RENDER 1:1 ->` quick trigger when unrendered/twin and `canDirectRender`).
   - **Swipeable Visual Plate (`flex-1 min-h-0 relative`):**
     - Horizontal `overflow-x-auto snap-x snap-mandatory flex h-full no-scrollbar` (`role="region" aria-roledescription="carousel" aria-label="Today ranked looks"`).
     - **Performance windowing:** Renders lightweight slide shells for `activeDeck` and mounts full `<img>` / 2×2 `.stock-tyvek` cutout grids for `[activeSlide - 2 .. activeSlide + 2]` so swiping 75 looks never mounts 300 garment images simultaneously.
     - **Lookbook Slide:** Full-height `object-cover object-top` portrait inside `#090A0D` with `HeimdallFrameScanner` during active render/bake and `[+]` corner zoom badge opening `ImageLightbox`.
     - **Unrendered / Cutout Slide:** Full-height `.stock-tyvek` 2×2 (or 2×3) `.specimen-well` grid (`object-contain cutout-multiply` so boots/coats never crop) with tap-to-zoom on each piece and a compact bottom `OutfitRenderActions` strip (`RENDER 1:1 ->` / `+ BAKE QUEUE`).
     - **On-Demand Board Extension:** When `activeSlide >= 3` and `!workspace.boardReady && !workspace.boardPending`, calls `workspace.ensureBoard()` automatically so looks `06..75` arrive before the user finishes swiping Look `05`.
   - **Bottom Editorial & Swatch Caption (`shrink-0 bg-[var(--bg-panel)] border-t border-[var(--border-grid)] px-3 py-2`):**
     - Entire caption strip is a `<button>` that opens `MobileOutfitDossierSheet` (giving users a large intuitive pull-up/tap target in addition to `[DOSSIER]`).
     - Line 1: `Instrument Serif` headline (`text-xl leading-tight truncate`, e.g. *Navy Hopsack Blazer & Sky Twill Shirt*).
     - Line 2: `95% MATCH` (bold tabular) · `21°C PEEL 91` · inline 10×10px hex swatch squares for each piece (double `#090A0D` ring on pinned pieces) · orange `[! N]` caution badge if `cautions.length > 0` · right-aligned `SPEC [▲]`.
3. **Single Hardware Trigger Row (`shrink-0 grid grid-cols-[auto_minmax(0,1fr)_auto] gap-[1px] bg-[var(--border-strong)] border-x border-b border-[var(--border-strong)]`):**
   - **`[DOSSIER · N]`** (`tap min-h-[48px] px-3 bg-[var(--bg-panel)] font-mono text-xs font-bold uppercase`): Opens `MobileOutfitDossierSheet` (displays pin icon/count when `lockedIds.length > 0`).
   - **`WEAR TODAY ->`** (`tap min-h-[48px] px-4 action-cell action-cell--volt justify-center font-bold text-xs`): Primary one-tap morning commit (`onWearOutfit(activeOutfit, false)`).
   - **`BRIEF`** (`tap min-h-[48px] px-3 action-cell justify-center font-bold text-xs`): One-tap brief wear commit (`onWearOutfit(activeOutfit, true)` — logs wear without consuming shirt laundry wear budget; `[★ SHORTLIST]` lives inside `MobileOutfitDossierSheet` and `MobileOccasionSheet`).
4. **Empty / Off-Board Deep-Link States:**
   - Reuses the exact empty-closet / missing-core-slot / casual-fallback / `FocusedOutfitResolution` (`off_board` / `unavailable`) recovery actions inside the single stage frame without overflow.

### 4.4 Pull-Up Sheets (`DialogSurface` + Graphic Realism Materiality)

All mobile sheets portal via `DialogSurface` + `useDialogSurface({ history: true })`, respect `--safe-top` / `--safe-bottom`, use `0px` corners and `0ms` instant snaps, and share a `transitionDialog()` helper when launching another dialog.

1. **`src/components/mobile/MobileOutfitDossierSheet.tsx` *(new)*:**
   - Reused by **both** Today (`MobileTodayStage`) and Plan (`MobilePlanView` day inspection)!
   - Chrome rail header: `NO.01 // SPECIMEN DOSSIER · #a1b2c3` + `CLOSE [X]` (`44×44px`).
   - **Rationale Line:** Primary `whyItWorks[0]` sentence + `INDOOR 21°C READY (${peeledScore})`.
   - **`.stock-tyvek` Specimen Rows:** Each garment row shows `44×48px` `.cutout-thumb` (taps to `ImageLightbox`), role + status badges (`INCOMING`, `WISHLIST`, `NON-IRON`), full garment title (2-line clamp, not tiny truncated 1-line), hex swatch + `F{n}/5`, and `36px+` (`tap-dense`) **`[SWAP]`** + **`[PIN]`** buttons.
     - On Today, tapping `[SWAP]` calls `ensureBoard()` (if needed) and cycles to the next outfit in `activeDeck` with a different garment in that slot, updating the live dossier & stage in-place with a swap banner (`SWAPPED BASE TOP -> ...`) so users can rapidly remix slots without closing and reopening the sheet!
   - **Tactile Action Matrix (`grid-cols-2` / `grid-cols-4` shared `1px` borders):**
     - `BRIEF WEAR` (log without consuming shirt wear budget)
     - `SHORTLIST [★]` (when on Today)
     - `BOOST [+]` / `PENALIZE [-]`
     - `ARCHIVE COMBO [X]` (crimson)
   - **Lookbook Studio Row:** `OutfitRenderActions` (`RENDER 1:1 ->` / `+ BAKE QUEUE`) when unrendered/twin, or `[REGEN 1:1]` + inline two-step `DEL` / `CONFIRM DEL [X]` when `isExactLookbook`.
   - **Folded Telemetry Breakdown (`FoldRegion`, unit `mobile.dossier.metrics`, default `folded`):**
     - Header: `METRICS // SCORE 95/99 · ΔL 0.42` (+ `[! N]` caution count).
     - Body: 6 OKLCH/thermal bar meters, remaining `whyItWorks` bullets, and full `[!]` caution callouts.
2. **`src/components/mobile/MobileOccasionSheet.tsx` *(new)*:**
   - Chrome rail header: `SYS.MODE // OCCASION & BOARD FILTER` + `DONE [X]`.
   - **5 Occasion Rows (`[data-mode-tab]`):** Full-width `48px` high-contrast `.tab-secondary` rows (`[01] OFFICE SMART` + *"Everyday workwear"*, etc.) — selecting an occasion updates `mode` immediately.
   - **Board Refinements Section** (triggers `ensureBoard()` when interacted with):
     - Sub-vibe filter chips (`getSubVibesForMode(mode)` extracted to `src/shared/sub-vibes.ts` so desktop `LookDeckCycler` and mobile share one source of truth!).
     - Binary hardware toggles: `[1:1 PHOTOS ONLY]`, `[SHUFFLE ORDER]`.
     - Quick drawers: `COMPARE SHORTLIST [${shortlistCount}] ->` and `ARCHIVED COMBINATIONS [${archivedCount}] ->` (cleanly transitions to `ArchivedQueuePanel` drawer).
3. **`src/components/mobile/MobileWeatherSheet.tsx` *(new)*:**
   - Chrome rail header: `WX.TELEMETRY // ${city} · 3-SLICE COMMUTE` + `CLOSE [X]`.
   - 3-slice commute cards (Morning, Office `21°C`, Evening Return), Suede Shield callout, interactive Temp/Rain simulation override controls (`[RESET]`), and `YESTERDAY FELT: [CHILLY] [SPOT ON] [TOO WARM]`.

### 4.5 Daily Tabs Redesign (`PLAN`, `CARE`, `CLOSET`)

1. **`src/components/mobile/MobilePlanView.tsx` *(new — `tab === "week"`)*:**
   - Top `44px` 2-way switch: `[01] 5-DAY HORIZON` | `[02] TRIP CAPSULE` (no giant masthead/watermark).
   - **5-Day Horizon (Week-at-a-Glance Vertical Agenda):**
     - Renders all 5 days in one scannable vertical `.swiss-grid` (`~92px` per row → all 5 days visible on one `844px` screen!):
       - Left column (`76px`, recessed): `D01 · MON`, `12-20`, `11° DRY` / cyan `9° RAIN`.
       - Middle column (`56×74px` `.contact-frame` or `.stock-tyvek` mini composite): lookbook portrait or hero cutout thumbnail.
       - Right column (`min-w-0 flex-1`): occasion tag (`SMART OFFICE`), 1-line `Instrument Serif` headline, 4 mini hex swatches, score stamp (`94%` or `1:1` dot).
     - Tapping any day opens `MobileOutfitDossierSheet` in read/manage mode for that day's `ScoredOutfit` (full pieces, lightbox zoom, render/regen/bake queue, archive).
   - **Trip Capsule:**
     - Compact itinerary rows (day label input at `16px`, mode `<select>` at `16px`, temp stepper, `RAIN` toggle, `[X]` remove) + `[+ ADD DAY]` & `SOLVE TRIP CAPSULE ->`.
     - Solved result: `FoldRegion` (`PACKING MANIFEST // ${uniquePieces} PCS -> ${days} DAYS`, default `open`) with `.stock-tyvek` piece rows + compact day agenda rows (tap to open `MobileOutfitDossierSheet`).
2. **`src/components/mobile/MobileCareView.tsx` *(new — `tab === "laundry"`)*:**
   - **Compact Status Header:** `.chrome-cap-strip` (`SYS.CARE // ${activeCount} IN CYCLE · ${cleanCount} CLEAN`) + active state summary chips (showing **only non-zero** buckets!) + full-width `WASH DAY RESET (${pendingCount}) ->` primary CTA when `pendingCount > 0`.
   - **Zero-State Ticket:** When `pendingCount === 0`, renders one crisp `.chamber-halftone` nominal card (`ALL ${active.length} GARMENTS CLEAN & READY`) — **hiding** the 6-cell `00` KPI grid and the 3 empty wash-load panels.
   - **Active Care Buckets Only:** Renders `IN HAMPER` (only non-empty Fibre/Colour Loads A/B/C, each with `START LOAD ->`), `HANG DRYING` (`MARK DRY ->`), `NEEDS IRONING` (`MARK PRESSED ->`), `DRY CLEAN` (`COLLECTED ->`), and `AIRING / REST` (`READY EARLY ->`) only when `items.length > 0`.
   - **Folded Clean Inventory (`FoldRegion`, unit `mobile.care.clean`, default `folded`):** `CLEAN INVENTORY // ${cleanCount} PCS` with a quick `16px` filter input and one-tap `HAMPER` / `DRY CLEAN` triggers.
3. **`src/components/mobile/MobileClosetView.tsx` + `MobileGarmentSheet.tsx` + `MobileClosetFilterSheet.tsx` *(new — `tab === "closet"`)*:**
   - **Compact 3-Way Mode Strip (`44px`):** `[CLOSET (${filtered.length})]` | `[GAPS & SIM]` | `[+ ADD]`.
   - **`CLOSET` Mode:**
     - Single sticky `44px` search + filter bar: `16px` search input + `[FILTER${activeFilterCount ? ` · ${activeFilterCount}` : ""} ▾]` trigger (opens `MobileClosetFilterSheet` containing Category chips, Status chips, `CUTOUTS / RAW` photo switch, `INCOMING DELIVERED (${incomingCount})` action, and `VISION RE-TAG` launcher).
     - Clean **2-column `.stock-tyvek` specimen grid** (`.closet-card-cv` content-visibility retained): crisp cutout/photo well, 1-line bold title, hex swatch + `F{n}/5` + status/laundry indicator dot. Zero per-card button soup.
     - Tapping any card opens **`MobileGarmentSheet` (`DialogSurface`)**: large cutout/raw preview (tap for `ImageLightbox`), OKLCH/hex metadata, wear count & EUR CPW inline editor, **`PIN TO TODAY ->`** (pins garment & navigates straight to `?tab=today&pin=<id>`), and **`TOSS IN HAMPER` / `MARK CLEAN`**.
   - **`GAPS & SIM` Mode:** Segmented toggle between `ClosetAnalyticsTab` and `ClosetSimulatorTab` (ready to swap cleanly to `AcquisitionDeskView` when `HD-043` Slice `S3` lands).
   - **`+ ADD` Mode:** Segmented toggle between mobile single-photo quick upload (camera/library friendly) and `ClosetUploaderTab` (Bulk ZIP / Batch Enrichment & Review Grid).

### 4.6 Occasional System Views on Mobile (`QUEUES` & `SETTINGS`)

- When `tab === "queues"` or `tab === "config"` on `<768px`, `MobileShell` renders a sticky contextual breadcrumb strip (`[<- TODAY]` + `SYS // QUEUES` or `SYS // SETTINGS`) and strips redundant decorative mastheads:
  - **`QueuesHubView` on mobile:** Defaults `queueView` segmented selector to compact pills (`ALL`, `BAKE`, `ARCH`, `CAL`, `RETAG`); `StarterTriptychPanel` remains governed by `HD-042` `FoldRegion` (`folded` in `queues.all`, `open` in `queues.bake`).
  - **`ControlPlaneView` on mobile (`MobileConfigView` wrapper or `FoldRegion` sections):** Wraps secondary configuration groups into `HD-042` `FoldRegion` panels so mobile users see a clean TOC of hardware drawers (`PROFILE & LOCATION` open; `FEATURES & SCHEDULE`, `IMAGE GATEWAY`, `OBSERVABILITY` folded until tapped) rather than a 3,500px form scroll.

### 4.7 Pure Shared Helpers (`src/shared/`)

To keep all state/navigation/disclosure rules unit-testable under `tsconfig.test.json`:
- **`src/shared/sub-vibes.ts` *(new, extracted from `LookDeckCycler.tsx`)*:** Pure `getSubVibesForMode(mode)` and `filterOutfitsByDeckScope()` shared by desktop `LookDeckCycler` and mobile `MobileTodayStage` / `MobileOccasionSheet`.
- **`src/shared/mobile-stage.ts` *(new)*:**
  - `shouldPrefetchMobileBoard({ activeIndex, headLimit, boardReady, boardPending, hasDeckFilters })`: returns `true` when `activeIndex >= headLimit - 2` (Look `04` of `05`) or any board filter/swap is active.
  - `resolveVirtualStageWindow(activeIndex, total, radius = 2)`: computes hydrated image window `[start, end]` for 75-slide smooth memory usage.
  - `summarizeActiveStageFilters({ lockedIds, subVibe, lookbookOnly, isShuffled })`: drives the conditional micro-bar and `[OFFICE ▾]` indicator dot.
  - `selectActiveCareSections(buckets)`: filters laundry buckets and hamper sub-loads to active non-empty work items.
- **`src/shared/workspace-read-model.ts` & `src/hooks/useWorkspaceData.ts`:**
  - Add optional `wantBoard?: boolean` to `WorkspaceRequestInput` (default `false`, reset to `false` on `queryKey` change) and `ensureBoard: () => void` on `UseWorkspaceDataResult`. Existing `planWorkspaceRequests` callers and `HD-041` tests remain backward-compatible.
- **`src/shared/foldability.ts`:**
  - Register new explicit `FoldViewKey` / `FoldUnitId` pairs per `HD-042`'s allowlist contract:
    - `mobile.dossier` → `mobile.dossier.metrics: false` (starts folded)
    - `mobile.care` → `mobile.care.clean: false` (starts folded)
    - `mobile.plan.trip` → `mobile.plan.packing: true` (starts open once solved)
    - `mobile.config` → `mobile.config.profile: true`, `mobile.config.features: false`, `mobile.config.gateway: false`, `mobile.config.observability: false`

---

## 5. Ordered Execution Steps

| Phase | Scope | Key Files | Exit Criteria |
| :---: | :--- | :--- | :--- |
| **`M0`** | **Pure Mobile Helpers, `ensureBoard` & Fold Policy** | `src/shared/{sub-vibes,mobile-stage}.ts` *(new)*, `src/shared/{workspace-read-model,foldability}.ts`, `src/hooks/{useWorkspaceData,useMobileViewport}.ts`, `LookDeckCycler.tsx`, `tests/shared/{mobile-stage,workspace-read-model,foldability}.test.ts` | Unit tests pass for board prefetch threshold, virtual slide window, sub-vibe filtering, active care pruning, and fold dispositions; zero desktop behavior change. |
| **`M1`** | **4-Tab Mobile Shell, Boot Skeleton & `MobileSystemSheet`** | `src/components/mobile/{MobileShell,MobileSystemSheet,MobileStageBootSkeleton,dialog-transition}.tsx` *(new)*, `src/components/today/WorkspaceBootFrame.tsx`, delete/retire `MobileMenuSheet.tsx` | `<768px` renders 44px single-row command bar + 4-cell bottom nav (`TODAY`, `PLAN`, `CARE`, `CLOSET`) + `SYS` sheet (with chained dialog transition safety); `>=768px` desktop shell unchanged; `[data-today-boot-skeleton]` preserved on SSR first paint. |
| **`M2`** | **Today Contact-Sheet Stage & Pull-Up Dossier/Occasion/Weather Sheets** | `src/components/mobile/{MobileTodayStage,MobileOutfitDossierSheet,MobileOccasionSheet,MobileWeatherSheet,MobileShortlistCompareSheet}.tsx` *(new)*, `src/app/page.tsx`, delete `MobileOutfitActionDock.tsx` | Today `<768px` fits in `100dvh` with **zero vertical document scroll** and **zero duplicate CTAs**; swiping Look `04` seamlessly loads `board` (`06..75`); `[DOSSIER]` opens Tyvek sheet with live `[PIN]`/`[SWAP]`/actions/folded `[METRICS]`; `[<MODE> ▾]` and weather pill open `DialogSurface` sheets. |
| **`M3`** | **Mobile `PLAN` & `CARE` Views** | `src/components/mobile/{MobilePlanView,MobileCareView}.tsx` *(new)* | `PLAN` displays all 5 days in one scannable vertical agenda (tapping any day opens `MobileOutfitDossierSheet`) + compact Trip solver; `CARE` hides empty KPIs/loads, surfaces active care actions first, and folds clean inventory. |
| **`M4`** | **Mobile `CLOSET` Grid/Sheets & `SYS` Views (`QUEUES` / `SETTINGS`)** | `src/components/mobile/{MobileClosetView,MobileGarmentSheet,MobileClosetFilterSheet,MobileWorkspace}.tsx` *(new)*, `src/components/settings/ControlPlaneView.tsx` | `CLOSET` opens directly to search/filter + 2-up `.stock-tyvek` grid with tap-to-open `MobileGarmentSheet`; `QUEUES` and `SETTINGS` show `[<- TODAY]` system breadcrumb and folded secondary drawers on `<768px`. |
| **`M5`** | **Invariants, CDP Audits (`test:mobile`, `test:first-paint`) & Docs** | `tests/invariants/{mobile-experience,design-system}.test.ts`, `scripts/verify/mobile-layout.mjs`, `docs/{DESIGN_SYSTEM,HIGH_LEVEL_DESIGN,ROADMAP_AND_BACKLOG}.md`, `README.md`, `findings.md` | All static invariants, `npm run test:all`, `DOCKER_BUILD=1 npm run build`, `npm run test:mobile` (`320×568`, `390×844`, `844×390`, notch sim), and `npm run test:first-paint` pass green. |

---

## 6. Verification & Test Plan

### Automated CLI Gates (Required)

```bash
npm run typecheck
npm test -- tests/shared/mobile-stage.test.ts tests/shared/workspace-read-model.test.ts tests/shared/foldability.test.ts tests/invariants/mobile-experience.test.ts tests/invariants/design-system.test.ts
npm test
npm run test:all
DOCKER_BUILD=1 npm run build
```

### Opt-In Headless Chrome CDP & Parity Gates (Isolated `HEIMDALL_DATA_DIR` Copy Only)

```bash
# 1. Verify 0-diff styling engine parity (no scoring/ranking regressions)
node scripts/verify/e2e/parity.mjs --capture /tmp/heimdall-parity.json
node scripts/verify/e2e/parity.mjs --compare /tmp/heimdall-parity.json

# 2. Verify HD-041 paint-first boot & staged network budget (boot + today only on initial Today load)
npm run test:first-paint

# 3. Verify updated mobile geometry, 100dvh Today zero-scroll, 4-tab nav, and DialogSurface sheets
npm run test:mobile
```

### Concrete Test Assertions

1. **Unit tests (`tests/shared/mobile-stage.test.ts`):**
   - `shouldPrefetchMobileBoard` stays `false` on slides `0..2` with default filters (preserving `HD-041` 2-request Today boot) and flips `true` at slide `3`, on `[SWAP]`, or when `vibe`/`photosOnly`/`shuffle` is active.
   - `resolveVirtualStageWindow` clamps cleanly across `0`, `1`, `5`, and `75` outfits.
   - `selectActiveCareSections` returns zero sections when all garments are `clean_ready` and omits empty hamper sub-loads (`whites`/`wool`/`colours`).
   - `planWorkspaceRequests` honors `wantBoard: true` without regressing any existing `HD-041` request-plan test cases.
2. **Static invariants (`tests/invariants/mobile-experience.test.ts` & `design-system.test.ts`):**
   - Every new mobile overlay (`MobileSystemSheet`, `MobileOutfitDossierSheet`, `MobileOccasionSheet`, `MobileWeatherSheet`, `MobileGarmentSheet`, `MobileClosetFilterSheet`, `MobileShortlistCompareSheet`) uses `DialogSurface` + `useDialogSurface`.
   - Primary mobile nav renders 4 daily tabs with `aria-label="Primary"` and `aria-current="page"`.
   - Zero visual hard-bans (`rounded-*`, `backdrop-blur`, `transition-all`, `hover:scale-*`, non-zero `border-radius`, external CSS `@import`).
3. **Updated `scripts/verify/mobile-layout.mjs` assertions (`320×568` & `390×844`, plus `data-safe-sim="notch"`):**
   - Zero horizontal overflow (`docWidth <= innerWidth`), zero clipped interactive controls, zero targets `<24×24px`, zero form controls `<16px`.
   - **New Today stage clutter gate:** on `/?tab=today` at `320×568` and `390×844`, assert `main.scrollHeight <= main.clientHeight + 1` (**zero vertical scroll on Today stage**), exactly **one** visible `WEAR TODAY` CTA in the viewport, and `WEAR TODAY` bounding box completely visible inside the first viewport above the bottom nav!
   - **4-tab nav & `SYS` contract:** `today`, `week`, `laundry`, `closet` each assert `aria-current="page"` on `nav[aria-label="Primary"]` (`4` cells, each `>=78px` wide at `320px`); `queues` and `config` assert the `[<- TODAY]` / `SYS` active breadcrumb.
   - **Sheet dialog audits:** programmatically open & Escape-close `MobileSystemSheet`, `MobileOccasionSheet` (`5` `[data-mode-tab]` rows), and `MobileOutfitDossierSheet`, verifying focus trap, `#heimdall-app-shell` `inert`, `main` scroll lock, and clean restoration.
4. **Desktop non-regression check (`1280×800`):**
   - Desktop renders 5 top nav tabs, side-by-side `OutfitCard` Top-5 stack, `LookDeckCycler`, and 5-column `WeekAndTripView` with zero layout changes.

---

## 7. Required Doc Updates (On Completion)

- **`docs/DESIGN_SYSTEM.md`:** Update §5 (*Pre-Flight UI Audit Checklist*), §6 (*Mobile Shell, Safe Areas & Overlay Contract*), and §7 (*View-Scoped Foldability Contract*) to document the `<768px` Field Edition architecture (4-tab bottom matrix + `SYS` sheet, `100dvh` Contact-Sheet Stage + pull-up Tyvek Dossier sheet, new `FoldRegion` mobile units, and updated `npm run test:mobile` single-viewport Today gate).
- **`README.md`:** Update the Mobile PWA overview to describe the Contact-Sheet Stage, pull-up Tyvek Dossier, 4-tab daily navigation (`TODAY`, `PLAN`, `CARE`, `CLOSET`), and `SYS` drawer.
- **`docs/HIGH_LEVEL_DESIGN.md`:** Document the `<768px` `MobileWorkspace` vs `>=768px` desktop presentation split over the shared `useWorkspaceData` / `useAtelierRouter` / `DialogSurface` layer.
- **`docs/ROADMAP_AND_BACKLOG.md` & `findings.md`:** Flip `HD-047` and `MOB-13`–`MOB-17` to `Implemented` with commit SHA and measured before/after viewport metrics.
- **`docs/plans/2026-12-19-mobile-experience-hardening.md`:** Confirm cross-link noting `HD-040` primitives remain active while `<768px` IA/views moved to `HD-047`.

---

## 8. Open Questions

None — all product-direction and tactical UX forks are locked (`2026-12-20`):

1. **Rightmost quick-action slot in Today's 3-cell trigger row (`[DOSSIER · N]` | `WEAR TODAY ->` | `BRIEF`):** Locked to **`BRIEF`** (one-tap brief wear; `[★ SHORTLIST]` lives inside `MobileOutfitDossierSheet` and `MobileOccasionSheet`).
2. **`[SWAP]` behavior inside `MobileOutfitDossierSheet`:** Locked to **`~68dvh` live in-place `[SWAP]`** over a flat `#090A0D/42` scrim (upper stage portrait peeks live above, `40×48px` live header thumb + `WEAR ->` shortcut, and `SWAPPED` / `AUTO-PAIRED` companion-slot delta badges).

---

## 9. Implementation Record (`2026-12-20`)

- **Shared pure modules & hooks (`M0`):** Added `src/shared/sub-vibes.ts` (shared with desktop `LookDeckCycler.tsx`), `src/shared/mobile-stage.ts`, `wantBoard` / `ensureBoard()` support in `src/shared/workspace-read-model.ts` + `src/hooks/useWorkspaceData.ts`, mobile `FoldRegion` units in `src/shared/foldability.ts` (`MOBILE_DOSSIER_METRICS_UNIT`, `MOBILE_CARE_CLEAN_UNIT`, `MOBILE_PLAN_PACKING_UNIT`), and `src/hooks/useMobileViewport.ts` (`useSyncExternalStore` over `matchMedia("(max-width: 767px)")`).
- **Dedicated `<768px` Field Edition layer (`M1`–`M4`):** Shipped `MobileWorkspace`, `MobileShell` (44px single-row command bar + 4-cell `TODAY`/`PLAN`/`CARE`/`CLOSET` nav + `SYS` breadcrumb), `MobileStageBootSkeleton` (wired into `WorkspaceBootFrame`), `MobileTodayStage` (zero-scroll `100dvh` Contact-Sheet Stage + `[DOSSIER · N | WEAR TODAY -> | BRIEF]`), `MobileOutfitDossierSheet` (`max-h-[68dvh]`, `#090A0D/42` unblurred scrim, live `40×48px` thumb + `WEAR ->`, `SWAPPED`/`AUTO-PAIRED` delta badges), `MobileOccasionSheet`, `MobileWeatherSheet`, `MobileShortlistCompareSheet`, `MobileSystemSheet`, `MobilePlanView`, `MobileCareView`, `MobileClosetView`, `MobileGarmentSheet`, `MobileClosetFilterSheet`, and `dialog-transition.ts`. Removed superseded `MobileOutfitActionDock.tsx`, `MobileMenuSheet.tsx`, and dual-mounted `<768px` Top-5 `OutfitCard` trees from `src/app/page.tsx` while keeping `>=768px` desktop untouched.
- **Verification (`M5`):** Added `tests/shared/mobile-stage.test.ts` and `tests/shared/sub-vibes.test.ts`, expanded `tests/shared/foldability.test.ts`, `tests/shared/workspace-read-model.test.ts`, and `tests/invariants/mobile-experience.test.ts`, and updated `scripts/verify/mobile-layout.mjs` + `scripts/verify/first-paint.mjs`. `npm run typecheck`, `npm run test:all` (`211 pass, 0 fail` + all verify scripts), and `DOCKER_BUILD=1 npm run build` green.

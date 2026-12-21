# Heimdall // OS — Tactile Graphic Realism Design System

Heimdall pairs Bungie *Marathon*-inspired **Graphic Realism** (Swiss International grids, hardware telemetry, serif + monospace tension) with underground club-poster materiality (crushed Xerox toner grain, 1-bit halftone chambers, stamped specular chrome rails, archival Tyvek garment tags, and die-cut fluorescent vinyl stickers).

Treat every view as **printed archival stock clamped into a machined hardware frame**.

---

## 1. Non-Negotiable Visual Invariants

1. **Zero Border Radius (`0px`):** Every container, button, input, thumbnail, badge, modal, and skeleton uses `0px` corners.
2. **Zero Soft SaaS Polish:** No `backdrop-filter`, `backdrop-blur`, soft ambient `box-shadow`, neon outer glows, radial hero washes, or smooth opacity/scale transitions (`transition: none` / `0ms` snaps only).
3. **Zero Sci-Fi Clichés:** No 45° chamfered `clip-path` octagons and no novelty sci-fi display fonts (`Orbitron`, `Rajdhani`). Keep geometry strictly orthogonal (`90deg`).
4. **Offline-Safe Font Loading:** Fonts load exclusively via `<link>` in `src/app/layout.tsx` (`Instrument Serif`, `Barlow Condensed`, `IBM Plex Mono`, `Space Grotesk`). Do not add `@import url('https://fonts.googleapis.com/...')` in CSS or `next/font/google` in TS.
5. **Heimdall Loader Contract:** Use the 4-tier architecture (`HeimdallSyncRail`, `HeimdallSyncBadge`, `HeimdallModuleLoader`, `HeimdallActionBusy`, `HeimdallFrameScanner`, `CompletionTicket` in `src/components/ui/HeimdallLoader.tsx`; the full-screen `HeimdallBootChassis` lives in `src/components/ui/HeimdallBootChassis.tsx`) rather than ad-hoc spinners or toast libraries. **HD-041 in-frame Today boot:** initial paint renders the real chrome + Today control matrix and a `TodayBootSkeleton` inside the Today card (four-stage rail: `FRAME & CHROME [LIVE]`, `TODAY HEAD [RANKING]`, `DECK BOARD [ON DEMAND]`, `5-DAY PLAN [ON DEMAND]`, plus the in-card scanner). The full-screen `HeimdallBootChassis` is only for route transitions/lazy boundaries (`loading.tsx`), never the initial page gate; the skeleton hosts no minimum dwell time and errors retry locally inside Today.

---

## 2. Four-Layer Material Hierarchy

| Layer | Viewport Share | Primitives | Usage Rules |
|---|---|---|---|
| **1. Xerox Stock & Anodized Chassis** | ~80% | `.swiss-grid`, `.swiss-cell`, `.chamber-halftone`, `.stock-tyvek` | Shared `1px` borders (`gap: 1px` over `--border-grid`). Empty states and recessed wells use `.chamber-halftone`. Garment specimen lists use `.stock-tyvek`. |
| **2. Stamped Specular Chrome** | ~10% | `.chrome-cap-strip` + `.dymo-punch`, `.chrome-frame` | Replaces full-width Acid Volt banners on module headers (`NO.02 // 1:1 LOOKBOOK`, `SYS.QUEUES`). Always back text inside `.chrome-cap-strip` with `.dymo-punch`. |
| **3. High-Contrast Ink Inversions** | ~7% | `.tab-secondary`, inverted `.swiss-cell` | Secondary lane selectors (`OFFICE SMART`, `TOP 5`, queue filters) invert ink (`#090A0D` ↔ `#F2F4F0`) instead of competing with primary Acid Volt signals. |
| **4. Die-Cut Vinyl Stickers** | ~3% | `.vinyl-sticker`, `.vinyl-sticker--seam`, `.action-cell:hover` | Reserved for top-level active nav route, primary `:hover`/`:focus-visible` snaps, and focal telemetry stamps (`1:1 EXACT`, `MATCH 95%`). Always add `1px solid #090A0D` around Volt in Light Mode. |

---

## 3. Garment Cutouts, Contact Frames & Poster Scale

- **Dissolving Studio Backdrops on `.stock-tyvek`:**
  - `rembg` cutouts and catalog cards often carry near-white (`#E6E6E6–#F4F4F4`) rather than pure `#FFFFFF` backdrops, which render as muddy grey boxes under plain `mix-blend-mode: multiply`.
  - Set `.cutout-thumb` background to `var(--bg-tyvek)` (not `#FFFFFF`), give `.stock-tyvek` an explicit `1px solid #C4C7BE` perimeter border so it holds crisp edges in Light Mode, and style the `<img>` with `object-fit: contain; mix-blend-mode: multiply; filter: contrast(1.12) brightness(1.06);` so boots and long coats never crop vertically.
- **Contact-Sheet Framing (`.contact-frame`):**
  - Frame lookbook photography with a top film-rebate bar (`FRM 02A // ISO 400` in `#9CA3AF` or amber `#D49B38`) and dark utility overlay buttons (`[CUTOUTS]`, `[+] ZOOM` in `#090A0D` inverting to `--signal-volt` on `:hover`) so only one focal badge (`1:1 EXACT`) fires in Acid Volt inside the image corner.
- **Poster Watermarks (`.poster-numeral`) & Spines (`.ticket-spine`):**
  - Place oversized cropped condensed numerals (`01`, `02`, `95`) in open upper-right headline negative space—keep them clear of destructive footer buttons (`ARCHIVE [X]`, `[+]`, `[-]`).
  - Use `28px–34px` vertical rotated `.ticket-spine` cells (`writing-mode: vertical-rl; transform: rotate(180deg)`) on desktop/tablet modules; collapse or stack cleanly on `320px` mobile viewports while respecting `.pb-safe-nav`.

---

## 4. Reference Token & `@layer components` Guide (`src/styles/tokens.css`)

To resolve `[H-22]` in `findings.md` without breaking Tailwind v4 utility overrides (`p-*`, `border-*`, `bg-*`), keep CSS custom properties on `:root` / dark-theme selectors, and place reusable structural/material classes inside `@layer components`:

```css
/* NOTE: Do NOT add Google Fonts @import here; fonts load via <link> in src/app/layout.tsx */

:root,
[data-theme="light"] {
  --bg-canvas:          #EAEBE6;
  --bg-panel:           #F3F4F0;
  --bg-recessed:        #E0E2DC;
  --bg-tyvek:           #EAE8E1;

  --ink-primary:        #090A0D;
  --ink-secondary:      #4A505C;
  --ink-muted:          #7B8290;
  --ink-inverse:        #F2F4F0;

  --border-grid:        #C6C9C2;
  --border-chassis:     #949990;
  --border-strong:      #090A0D;
  --border-perf:        #AFB4AC;

  --signal-volt:        #C8FF00;
  --signal-crimson:     #D91636;
  --signal-orange:      #FF4D00;
  --signal-cyan:        #0088A3;

  --chrome-rail: linear-gradient(
    180deg,
    #FFFFFF 0%,
    #D6DDE6 24%,
    #F8FAFC 47%,
    #687282 50%,
    #A3ACB9 70%,
    #EDF1F7 90%,
    #8993A2 100%
  );

  --chrome-bezel: linear-gradient(
    135deg,
    #FFFFFF 0%,
    #4E5664 32%,
    #F1F5F9 50%,
    #1E222A 72%,
    #CBD5E1 100%
  );

  --chrome-edge-top:    #FFFFFF;
  --chrome-edge-bottom: #1E222A;
  --halftone-dot:       #B6BBC4;
  --poster-watermark:   rgba(9, 10, 13, 0.06);
  --grit-blend:         multiply;
  --grit-opacity:       0.055;

  --font-editorial:     'Instrument Serif', Georgia, serif;
  --font-display:       'Barlow Condensed', sans-serif;
  --font-mono:          'IBM Plex Mono', monospace;
}

.dark,
[data-theme="dark"] {
  --bg-canvas:          #090A0D;
  --bg-panel:           #101217;
  --bg-recessed:        #151821;
  --bg-tyvek:           #EAE8E1;

  --ink-primary:        #F2F4F0;
  --ink-secondary:      #8E96A4;
  --ink-muted:          #4E5564;
  --ink-inverse:        #090A0D;

  --border-grid:        #232730;
  --border-chassis:     #3B414F;
  --border-strong:      #4A5262;
  --border-perf:        #343A46;

  --signal-volt:        #C8FF00;
  --signal-crimson:     #FF1F4B;
  --signal-orange:      #FF4D00;
  --signal-cyan:        #00E5FF;

  --chrome-rail: linear-gradient(
    180deg,
    #8E98A8 0%,
    #3B424F 24%,
    #D0D7E2 48%,
    #11141A 51%,
    #2D3440 74%,
    #7D8797 92%,
    #1B2028 100%
  );

  --chrome-edge-top:    #9AA4B4;
  --chrome-edge-bottom: #050608;
  --halftone-dot:       #2A303C;
  --poster-watermark:   rgba(242, 244, 240, 0.05);
  --grit-blend:         screen;
  --grit-opacity:       0.042;
}

@layer base {
  *, *::before, *::after {
    box-sizing: border-box;
    border-radius: 0px !important;
  }

  html, body {
    background-color: var(--bg-canvas);
    color: var(--ink-primary);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }

  /* Inline Monochrome Crushed Xerox Toner Grit (Offline-safe, zero network fetch) */
  body::after {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 9999;
    opacity: var(--grit-opacity);
    mix-blend-mode: var(--grit-blend);
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='[http://www.w3.org/2000/svg'%3E%3Cfilter](http://www.w3.org/2000/svg'%3E%3Cfilter) id='x'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.88' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3CfeComponentTransfer%3E%3CfeFuncR type='linear' slope='2.8' intercept='-0.85'/%3E%3CfeFuncG type='linear' slope='2.8' intercept='-0.85'/%3E%3CfeFuncB type='linear' slope='2.8' intercept='-0.85'/%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23x)'/%3E%3C/svg%3E");
    background-size: 180px 180px;
  }
}

@layer components {
  .swiss-grid {
    display: grid;
    gap: 1px;
    background-color: var(--border-grid);
    border: 1px solid var(--border-chassis);
  }

  .swiss-cell {
    background-color: var(--bg-panel);
    padding: 1.125rem;
    position: relative;
  }

  .chrome-cap-strip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    background-image: var(--chrome-rail);
    border-top: 1px solid var(--chrome-edge-top);
    border-bottom: 1px solid var(--chrome-edge-bottom);
    padding: 4px 10px;
    position: relative;
  }

  .dymo-punch {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    background-color: #090A0D;
    color: #F2F4F0;
    padding: 2px 8px;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    line-height: 1.2;
  }

  .chrome-frame {
    border: 1px solid transparent;
    border-image: var(--chrome-bezel) 1;
  }

  .vinyl-sticker {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    background-color: var(--signal-volt);
    color: #090A0D;
    border: 1px solid #090A0D;
    box-shadow: 2px 2px 0px 0px #090A0D;
    padding: 2px 8px;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    line-height: 1.2;
  }

  .stock-tyvek {
    background-color: var(--bg-tyvek);
    color: #090A0D;
    border: 1px solid #C4C7BE;
  }

  .stock-tyvek .cutout-thumb {
    width: 44px;
    height: 44px;
    padding: 2px;
    border: 1px solid #C8CBC2;
    background-color: var(--bg-tyvek);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .stock-tyvek .cutout-thumb img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    mix-blend-mode: multiply;
    filter: contrast(1.12) brightness(1.06);
  }

  .chamber-halftone {
    background-color: var(--bg-recessed);
    background-image: radial-gradient(var(--halftone-dot) 1.15px, transparent 1.15px);
    background-size: 5px 5px;
    border: 1px dashed var(--border-perf);
  }

  .ticket-spine {
    writing-mode: vertical-rl;
    transform: rotate(180deg);
    padding: 0.75rem 0.375rem;
    background-color: var(--bg-recessed);
    color: var(--ink-secondary);
    font-size: 10px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .poster-numeral {
    position: absolute;
    top: 1.75rem;
    right: 0.75rem;
    font-family: var(--font-display);
    font-size: clamp(4.5rem, 8vw, 7.5rem);
    font-weight: 700;
    line-height: 0.8;
    letter-spacing: -0.04em;
    color: var(--poster-watermark);
    pointer-events: none;
    user-select: none;
  }

  .action-cell {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.5rem 0.875rem;
    background-color: var(--bg-panel);
    color: var(--ink-primary);
    border: 1px solid var(--border-strong);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    cursor: pointer;
    transition: none;
  }

  .action-cell:hover,
  .action-cell:focus-visible {
    background-color: var(--signal-volt);
    color: #090A0D;
    border-color: #090A0D;
    outline: none;
  }
}
```

> **Migration Note for `[H-22]`:** When moving existing `src/styles/tokens.css` classes into `@layer components`, audit call sites in `src/app/page.tsx` and `src/components/**` where Tailwind utilities (`p-*`, `bg-*`, `border-*`) sit on the same element as `.swiss-cell` or `.action-cell`—those Tailwind utilities will now win cleanly as intended.

---

## 5. Pre-Flight UI Audit Checklist

- [ ] Zero `rounded-*` (other than `rounded-none`), `backdrop-blur*`, `transition-all`, or `hover:scale-*` classes in modified `.tsx`/`.css` files.
- [ ] Module header bars use `.chrome-cap-strip` + `.dymo-punch` rather than stacked full-width Acid Volt fills.
- [ ] Every Light-Mode Acid Volt badge/button includes a `1px solid #090A0D` border.
- [ ] Garment cutouts inside `.stock-tyvek` use `var(--bg-tyvek)` thumb backgrounds + `object-fit: contain` + `multiply` blending without cropping footwear silhouettes.
- [ ] Loading states use `HeimdallLoader.tsx` primitives (or the HD-041 `TodayBootSkeleton` / HD-047 `MobileStageBootSkeleton` inside a live Today frame) and mobile layouts hold cleanly at `320px` width with `.pb-safe-nav`.
- [ ] Mobile shell (`<768px`) follows [plans/2026-12-20-mobile-field-edition-ux.md](plans/2026-12-20-mobile-field-edition-ux.md) *(Implemented — HD-047)* built on [plans/2026-12-19-mobile-experience-hardening.md](plans/2026-12-19-mobile-experience-hardening.md) *(HD-040 primitives)*: safe-area tokens, 44/36px touch targets, 16px coarse-pointer inputs, 44px single-row command bar + `SYS` sheet, 4-cell daily bottom matrix (`TODAY`, `PLAN`, `CARE`, `CLOSET`), zero-scroll `100dvh` Contact-Sheet Stage + `[DOSSIER · N | WEAR TODAY -> | BRIEF]`, pull-up `.stock-tyvek` Dossier sheet with in-place `[SWAP]`, and the shared `DialogSurface` focus/scroll-lock contract.

> **Implemented note (`HD-040` 2026-12-19 + `HD-047` 2026-12-20):** `<768px` mounts a dedicated `MobileWorkspace` (`src/components/mobile/**`) while `>=768px` desktop remains untouched. Safe-area tokens, 16px coarse-pointer fields, and `DialogSurface` (focus trap, inert `#heimdall-app-shell`, `<main>` scroll lock, Back-to-close) back every sheet; see §6–§7 below and [plans/2026-12-20-mobile-field-edition-ux.md](plans/2026-12-20-mobile-field-edition-ux.md).


---

## 6. Mobile Field Edition, Safe Areas & Overlay Contract (HD-040 & HD-047)

- **Dedicated `<768px` Presentation Layer (`src/components/mobile/{shell,today/{stage,dossier,sheets},plan,care,closet}/`):** `useMobileViewport()` (`matchMedia("(max-width: 767px)")`) dynamically mounts `MobileWorkspace` (`shell/`) on phones while keeping `DesktopWorkspace` (`>=768px`) in a separate chunk (zero loose depth-2 files in `src/components/mobile/`). `WorkspaceBootFrame` renders matching responsive boot chrome + `today/stage/MobileStageBootSkeleton` prior to hydration.
- **44px Command Bar, 4-Tab Primary Matrix & `SYS` Drawer:**
  - Primary bottom `nav[aria-label="Primary"]` renders **4 daily cells** (`>=80px` wide at `320px`, `aria-current="page"`): `[01] TODAY`, `[02] PLAN`, `[03] CARE`, `[04] CLOSET`.
  - Occasional pipeline & governance surfaces (`QUEUES`, `30S TASTE CALIBRATOR`, Wardrobe `SCOPE` switches, `THEME`, `SETTINGS`, `ADMIN`, `SIGN OUT`) live in **`MobileSystemSheet`** opened from the top-right `SYS ≡` trigger. Navigating to `QUEUES` or `SETTINGS` displays a `[<- TODAY]` + `SYS // QUEUES|CFG` breadcrumb in the top bar.
- **Zero-Scroll `100dvh` Contact-Sheet Stage & In-Place Dossier `[SWAP]`:**
  - `MobileTodayStage` unifies Top-5 and the 75-look Deck into one locked-viewport (`overflow-hidden`, `main.scrollHeight <= main.clientHeight`) swipeable darkroom contact-sheet stage (`FRM 01 / 75`, `[PHOTO]`/`[CUTOUTS]` flip, `±2` virtualized slide hydration), preserving HD-041's 2-request (`boot` + `today`) initial boot and lazily calling `workspace.ensureBoard()` at Look `04` or on filter/swap demand over HD-045's rendered-first board order.
  - One 3-cell hardware trigger row sits above the bottom nav: **`[DOSSIER · N]`** | **`WEAR TODAY ->`** | **`BRIEF`**.
  - **`MobileOutfitDossierSheet`** caps at `max-h-[68dvh]` over a flat unblurred `#090A0D/42` scrim so the upper portrait peeks live above; tapping `[SWAP]` keeps the Dossier **open in-place**, updating the stage behind it, a live `40×48px` header thumbnail + `WEAR ->` chip, and `SWAPPED` / `AUTO-PAIRED` companion-slot badges.
- **Daily Mobile Tabs:** `MobilePlanView` renders a 5-day vertical dispatch agenda (tap any row -> `MobileOutfitDossierSheet`) + compact Trip Capsule solver; `MobileCareView` hides `00` KPI walls and empty wash loads while folding Clean Inventory; `MobileClosetView` renders a 2-column `.stock-tyvek` specimen grid opening `MobileGarmentSheet` and `MobileClosetFilterSheet`.
- **Safe-area tokens & utilities:** `--safe-top/right/bottom/left` alias `env(safe-area-inset-*)`; `--mobile-nav-total` composes `--mobile-nav-height` (`55px`) + `--safe-bottom`; `--mobile-action-dock-height` (`56px`) offsets `HeimdallCompletionDock` above Today's trigger dock. `html[data-safe-sim="notch"]` (`47px` top / `34px` bottom) is a QA-only emulation hook. `.pt-safe`, `.px-safe`, `.pb-safe-nav`, `.mobile-gutter`, and `.safe-page-4`/`.safe-page-6` handle insets consistently.
- **Touch, input & type floors:** `.tap` = `44×44` (primary CTAs, nav, sheet close), `.tap-dense` = `36×36` (chips, steppers, slot buttons), `.action-cell`/`.tab-secondary` = `36px` mobile floor in `@layer components` (`>=24×24` hard floor everywhere). `@media (pointer: coarse), (max-width: 767px)` keeps text/select/textarea controls at `16px` (no `maximumScale=1` or `userScalable:false`), and floors `9px`/`10px` utility labels to `11px` (`0.6875rem`). `.chrome-cap-strip--seam` reserves seam-sticker clearance.
- **Overlay contract** (`src/components/ui/DialogSurface.tsx` + `src/hooks/useDialogSurface.ts` + `transitionMobileDialog`): portal to `document.body`; mark `#heimdall-app-shell` `inert`; lock `<main>` scroll; trap Tab and restore focus; Escape/backdrop close; `history: true` sheets unwind cleanly on Android/browser Back (route `<Link>` exits call `dismissForNavigation()` before `onClose()` so unmount `history.back()` does not abort Next.js transitions). Active consumers: `ImageLightbox`, `TasteCalibratorModal`, `ArchivedQueuePanel` drawer, `JustRenderedView`, `MobileSystemSheet`, `MobileOutfitDossierSheet`, `MobileOccasionSheet`, `MobileWeatherSheet`, `MobileShortlistCompareSheet`, `MobileGarmentSheet`, `MobileClosetFilterSheet`. Never add a `fixed inset-0` overlay without `DialogSurface`.
- **Verification:** `npm run test:mobile` (opt-in; Chrome CDP + test cookie against isolated `HEIMDALL_DATA_DIR`) audits `320×568` and `390×844` across all six tabs for overflow, clipped controls, sub-`24px` targets, `<16px` inputs, 4-tab `aria-current` / `SYS //` breadcrumbs, **zero-scroll Today stage**, single `WEAR TODAY` CTA, and `DialogSurface` contracts across `SYS`, `Occasion`, and `Dossier` sheets. Default `npm test` enforces static rules via `tests/invariants/mobile-experience.test.ts`.

---

## 7. View-Scoped Foldability Contract (HD-042)

- **Presence and disclosure are separate decisions.** A view either does not render a region at all (`absent`) or renders it present with a declared default (`open` / `folded`). Do not show a fold control for something that does not belong in the view: for example, the triptych authoring baker is absent from the read-only Just Rendered overlay, not folded inside it. `src/shared/foldability.ts` is the allowlist; undeclared view/unit pairs are absent.
- **Placement owns the default, not the component.** `closet.onboarding` and `queues.bake` start the triptych baker open; `queues.all` starts it folded. Mobile Field Edition placements (`mobile.dossier` → `MOBILE_DOSSIER_METRICS_UNIT`, `mobile.care` → `MOBILE_CARE_CLEAN_UNIT`, `mobile.plan.trip` → `MOBILE_PLAN_PACKING_UNIT`, and `mobile.config` → `MOBILE_CONFIG_PROFILE_UNIT` open, `MOBILE_CONFIG_{FEATURES,GATEWAY,TASTE,ARCHIVES}_UNIT` folded) keep primary specimen and profile actions above the fold while leaving desktop `>=768px` Settings unfolded. A host must not introduce its own boolean feature switch or let a component guess its page. View keys are derived from existing route context (with `rendered=<jobId>` taking precedence) — no fold URL parameter is added.
- **`FoldRegion` is the single presentation primitive** (`src/components/ui/FoldRegion.tsx`). Its existing `.chrome-cap-strip` is one native `<button>` with `aria-expanded`, `aria-controls`, and a meaningful accessible name. A visible `FOLD` / `OPEN` label is mandatory; an unlabelled chevron or a collapsed row with no identity is not a valid fold.
- **Folding hides presentation, not work.** The body remains mounted and keeps hooks, polling, selections and drafts alive. While folded use native `hidden` plus `inert`; do not conditionally render the body to save work. Absence (not being in the view) is the only operation that avoids mounting.
- **No automatic toggles.** A poll, job completion, error or data refresh must not open or close what the user folded. The resting header must carry the live status/count it replaces (worker state, quota, current job state for the baker; group identity/count for triptych results). Initial defaults are static by placement.
- **Folded state is view-local and ephemeral** in v1: local React state, not URL history, `localStorage`, config or SQLite. Browser Back still closes the dialog; it does not toggle a fold.
- **No new material or motion.** Reuse `.chrome-cap-strip`, `.dymo-punch` and existing tokens; a fold is a `0ms` snap with no height transition, shadow, blur or new card. A fold must not wrap the region in a second chrome/border.
- **Triptych results use explicit provenance.** Just Rendered receives optional `groups[]` and `item.groupId` from server-side triplet records. A foldable group header is shown when grouping adds information (multiple groups or a mixed flush); a single-triplet `triptych.run` stays flat because the view header already says `3-UP TRIPTYCH`. Never infer groups from counts or adjacency; legacy data stays flat.

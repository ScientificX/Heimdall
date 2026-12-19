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
- [ ] Loading states use `HeimdallLoader.tsx` primitives (or the HD-041 `TodayBootSkeleton` inside a live Today frame) and mobile layouts hold cleanly at `320px` width with `.pb-safe-nav`.
- [ ] Mobile shell follows [plans/2026-12-19-mobile-experience-hardening.md](plans/2026-12-19-mobile-experience-hardening.md) *(Implemented — HD-040)*: safe-area primitives, 44/36px touch targets, 16px coarse-pointer inputs, compact `<640px` header + MENU sheet, fully visible 5-cell occasion grid, and the shared overlay/focus contract.

> **Implemented note (2026-12-19, HD-040):** the 320×568 / 390×844 audit defects are fixed in the working tree: the header utility cluster moved into a `<640px` MENU sheet, safe-area tokens cover the shell and every overlay, and `DialogSurface` now owns focus, scroll lock, inert shell and Back-to-close. Use the checklist items and §6 below; see [plans/2026-12-19-mobile-experience-hardening.md](plans/2026-12-19-mobile-experience-hardening.md) for the mockups and acceptance criteria.


---

## 6. Mobile Shell, Safe Areas & Overlay Contract (HD-040)

- **Safe-area tokens:** `--safe-top/right/bottom/left` alias `env(safe-area-inset-*)`; `--mobile-nav-total` composes the bottom-nav height + bottom inset. `html[data-safe-sim="notch"]` (47px top / 34px bottom) is a QA-only emulation hook.
- **Utilities:** `.pt-safe`, `.px-safe`, `.pb-safe-nav`, `.mobile-gutter` (below `md`; mirrors `px-2.5`/`sm:px-5` plus side insets), `.safe-page-4`/`.safe-page-6` for standalone shells. Header, main, bottom nav, completion dock and every overlay use these; never hard-code device insets.
- **Breakpoints:** unchanged (`md = 768px`); compact header below `sm = 640px`: brand + Today weather + 44px `MENU`. `SCOPE`, theme, 30s calibrator, admin, settings and sign-out live in `MobileMenuSheet` (built on `DialogSurface`). Above `sm` the desktop utility cluster stays.
- **Occasion grid:** below `md` the five occasion buttons are a 5-column grid (44px tall, short labels, code prefix hidden); above `sm` the horizontal rail returns and the active tab scrolls into view.
- **Touch floors:** `.tap` = 44×44 (primary CTA, nav, dialog close), `.tap-dense` = 36×36 (dots, pins, chips); `.action-cell`/`.tab-secondary` get a 36px mobile floor in `@layer components` so Tailwind `min-h-*` utilities can still raise individual controls. Nothing interactive is below 24×24.
- **Inputs:** `@media (pointer: coarse), (max-width: 767px)` forces form controls to 16px (range/checkbox/radio excluded) so iOS does not auto-zoom. Never add `maximumScale=1` or `userScalable:false`.
- **Type floor:** below `md`, 9px/10px utility labels floor to 11px (`line-height: 1.35`); actions are 12–13px.
- **Seam clearance:** `.chrome-cap-strip--seam` reserves the sticker width (5.75rem, 6.5rem from `sm`); pair it with short mobile module labels. Do not add per-component magic padding.
- **Overlay contract** (`src/components/ui/DialogSurface.tsx` + `src/hooks/useDialogSurface.ts`): portal to `document.body`; mark `#heimdall-app-shell` `inert`; lock every `<main>` scroll container; trap Tab and restore focus; Escape/backdrop close; `history: true` overlays push a marker so Back closes instead of leaving, and strip it safely when a menu action navigates. Current consumers: `ImageLightbox`, `TasteCalibratorModal`, `ArchivedQueuePanel` drawer, `MobileMenuSheet`, `JustRenderedView` (URL-backed). Never add another `fixed inset-0` overlay without this contract.
- **Verification:** `npm run test:mobile` (opt-in; needs Chrome + a test session cookie, run against an isolated `HEIMDALL_DATA_DIR` copy) checks 320×568 and 390×844 across all six tabs for overflow, clipped interactive controls, sub-24px targets, <16px inputs, bottom-nav `aria-current` and the menu dialog contract. Default `npm test` stays browser-free via `tests/invariants/mobile-experience.test.ts`. Set `document.documentElement.dataset.safeSim = "notch"` in devtools to exercise the insets.

---

## 7. View-Scoped Foldability Contract (HD-042)

- **Presence and disclosure are separate decisions.** A view either does not render a region at all (`absent`) or renders it present with a declared default (`open` / `folded`). Do not show a fold control for something that does not belong in the view: for example, the triptych authoring baker is absent from the read-only Just Rendered overlay, not folded inside it. `src/shared/foldability.ts` is the allowlist; undeclared view/unit pairs are absent.
- **Placement owns the default, not the component.** `closet.onboarding` and `queues.bake` start the triptych baker open; `queues.all` starts it folded. A host must not introduce its own boolean feature switch or let a component guess its page. View keys are derived from existing route context (with `rendered=<jobId>` taking precedence) — no fold URL parameter is added.
- **`FoldRegion` is the single presentation primitive** (`src/components/ui/FoldRegion.tsx`). Its existing `.chrome-cap-strip` is one native `<button>` with `aria-expanded`, `aria-controls`, and a meaningful accessible name. A visible `FOLD` / `OPEN` label is mandatory; an unlabelled chevron or a collapsed row with no identity is not a valid fold.
- **Folding hides presentation, not work.** The body remains mounted and keeps hooks, polling, selections and drafts alive. While folded use native `hidden` plus `inert`; do not conditionally render the body to save work. Absence (not being in the view) is the only operation that avoids mounting.
- **No automatic toggles.** A poll, job completion, error or data refresh must not open or close what the user folded. The resting header must carry the live status/count it replaces (worker state, quota, current job state for the baker; group identity/count for triptych results). Initial defaults are static by placement.
- **Folded state is view-local and ephemeral** in v1: local React state, not URL history, `localStorage`, config or SQLite. Browser Back still closes the dialog; it does not toggle a fold.
- **No new material or motion.** Reuse `.chrome-cap-strip`, `.dymo-punch` and existing tokens; a fold is a `0ms` snap with no height transition, shadow, blur or new card. A fold must not wrap the region in a second chrome/border.
- **Triptych results use explicit provenance.** Just Rendered receives optional `groups[]` and `item.groupId` from server-side triplet records. A foldable group header is shown when grouping adds information (multiple groups or a mixed flush); a single-triplet `triptych.run` stays flat because the view header already says `3-UP TRIPTYCH`. Never infer groups from counts or adjacency; legacy data stays flat.

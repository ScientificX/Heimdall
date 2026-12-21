# HD-040 — Mobile Experience Hardening: 320px PWA Shell, Safe Areas & Touch Ergonomics

- **Status:** Implemented (2026-12-19)
- **Date:** `2026-12-19`
- **Repo Baseline:** `ae67c38` (`main`) plus the current uncommitted working tree (`HD-035`, `HD-038`, `HD-039` in flight — do not reset or overwrite unrelated files)
- **Backlog IDs:** `HD-040`
- **Related / Supersedes:** [../DESIGN_SYSTEM.md](../DESIGN_SYSTEM.md), [../../README.md](../../README.md), [2026-12-19-just-rendered-view.md](2026-12-19-just-rendered-view.md), [2026-12-18-outfit-ranking-stability-and-deep-linking.md](2026-12-18-outfit-ranking-stability-and-deep-linking.md), [2026-12-19-view-scoped-foldability.md](2026-12-19-view-scoped-foldability.md) (shared fold toggle hit areas and overlay contract), [2026-12-20-mobile-field-edition-ux.md](2026-12-20-mobile-field-edition-ux.md) (`HD-047`, Implemented 2026-12-20 — retains `HD-040`'s safe-area, touch-floor, `16px` input, and `DialogSurface` primitives while replacing the `<768px` shared-tree IA/views with a dedicated Mobile Field Edition view layer)
- **Execution Order:** base prerequisites + audit baseline → safe-area & viewport primitives → compact header/menu & nav semantics → mode rail / seam headers → touch, input and type floor → shared overlay surface contract → mobile Today action reachability → all-screen sweep + automated layout gate + docs.

---

## 1. Context & Product-Direction Rationale

The v1.1 milestone promised a "narrow-mobile (`320px+`) PWA responsive layout", `docs/DESIGN_SYSTEM.md` (§5) states that mobile layouts hold cleanly at `320px` with `.pb-safe-nav`, and the README tells users to **Add to Home Screen**. The morning workflow — open the PWA, take the top look, log wear, glance at laundry, fix a pick at the bus stop — is the most phone-shaped part of the product. The current responsive layer was built by adding `md:` overrides to desktop modules; it has never been checked control-by-control at the bottom of the supported range, in standalone safe-area mode, or with touch emulation.

**Audit method (2026-12-19).** Headless Chrome device emulation (320×568 and 390×844, DPR 2, touch, `isMobile`), after the Today boot sequence completes, against an isolated copy of the live-shaped `magio` tenant (133 garments / 167 lookbooks). The full Today Top-5 and Deck, 5-Day, Laundry, Closet, Queues and Settings tabs were loaded; geometry was read from the live DOM (bounding boxes, overflow, interactive control sizes). At 390px **no tab has document-level horizontal overflow** — the page's gutters and grids mostly fit. The defects are therefore shell-level, overlay-level and control-level, not a wholesale layout failure.

### Findings (all measured unless marked)

| ID | Finding | Where |
| :--- | :--- | :--- |
| **MOB-01** | **At 320px, Settings and Sign Out are unreachable.** The header utility cluster (`ml-auto … shrink-0`) ends at **x=385** on a 320px viewport; `[CFG]` is clipped at the right edge and `[OUT]` is completely outside. The root is `overflow-hidden`, so there is no way to scroll to them. At 390 it only fits because labels are 10px and gaps are 4px. | `src/app/page.tsx` header utility cluster (`weather`, `SCOPE`, `[DRK][ADM][CFG][OUT]`); root shell |
| **MOB-02** | **Safe-area insets only exist under the bottom nav.** `viewportFit: "cover"` plus `appleWebApp.statusBarStyle: "black-translucent"` means the standalone PWA draws behind the status bar, but the repo has a single `env(safe-area-inset-*)` use (`.pb-safe-nav` in `src/styles/globals.css`). The header starts at y=0, modals/drawers/lightbox have no top side inset, and `HeimdallCompletionDock` hard-codes `bottom-[68px]` while the nav grows by the safe inset — the dock overlaps the nav on notched devices. | `src/app/layout.tsx`, `src/styles/globals.css`, `src/app/page.tsx` header, `src/components/taste/TasteCalibratorModal.tsx`, `src/components/ui/ImageLightbox.tsx`, `src/components/queues/ArchivedQueuePanel.tsx` drawer, `HeimdallCompletionDock` in `src/components/ui/HeimdallLoader.tsx` |
| **MOB-03** | **Touch targets below the size floor in dense matrices.** At 390 the probe found **≥30** visible buttons/links per screen smaller than 28px in one dimension on Queues and Settings. Examples: carousel page dots are **20×8** (inactive **8×8**), `[PIN]` garment buttons ≈52×25, archive reason chips, settings city chips, duplicate `[+]`/`[-]` glyph buttons. WCAG 2.2 AA is 24×24; platform guidance is 44×44. | `src/app/page.tsx` carousel dots/controls, `src/components/today/OutfitCard.tsx` specimen rows, `QueuesHubView.tsx`, `ArchivedQueuePanel.tsx`, `ControlPlaneView.tsx`, `LookDeckCycler.tsx` |
| **MOB-04** | **iOS focus zoom on every settings field.** At least 16 `telemetry-input … text-xs` controls in `ControlPlaneView` (plus Week's search field) render at **12px**. iOS Safari auto-zooms any focused form control below 16px, shifting the shell and hiding the field's label. There is no `pointer: coarse` override and no `maximum-scale` hack (correctly). | `src/components/settings/ControlPlaneView.tsx`, `src/components/planner/WeekAndTripView.tsx`, `src/styles/globals.css` |
| **MOB-05** | **Full-screen overlays are not complete mobile surfaces.** `TasteCalibratorModal` and `ImageLightbox` are `fixed inset-0` with no scroll lock on the `main` scroll container, no `inert` on the app shell, no focus trap/restore, no labelled close affordance contract, and no safe-area padding. The calibrator's open state is local React state, so Android/browser **Back exits the app** instead of closing the overlay. The archive drawer has the same gaps. | `src/components/taste/TasteCalibratorModal.tsx:322-682`, `src/components/ui/ImageLightbox.tsx`, `src/components/queues/ArchivedQueuePanel.tsx:426-438` |
| **MOB-06** | **Seam stickers clip module titles.** At 390 the Queues chrome header reads `SYS.QUEUES // ARCHIVE · IMGEN BAKE` with `[05] HUB` sitting on top of the text; Deck's `SYS.DECK // OFFICE SMART // [01/75]` is clipped the same way. `pr-24 sm:pr-28` does not match the seam sticker width; `OutfitCard` compensates with `pr-40`, leaving a 198px title at 390. | `src/components/queues/QueuesHubView.tsx`, `src/components/today/LookDeckCycler.tsx`, `src/app/page.tsx` chrome header strips, `src/components/today/OutfitCard.tsx` |
| **MOB-07** | **Occasion mode is off-screen.** The 5 mode buttons measure **538px** inside a 390 viewport: `[04] WEEKEND` starts at x=328 (clipped), `[05] EVENING` is fully outside. It is an overflow-x rail with no affordance and no scroll-active-into-view, so a deep-linked `?mode=evening_drinks` opens with the active tab invisible. | `src/app/page.tsx` "Day occasion modes" tablist |
| **MOB-08** | **The primary action is buried.** At 390 the OutfitCard's 3:4 lookbook hero alone is **493px** tall, then the rebate strip, regen row, editorial headline, paragraph, 4-row specimen matrix and rationale come before the Hardware Action Footer. The screenshot's first 844px viewport stops before `WEAR TODAY ->`. There is no persistent mobile CTA; actions live inside the horizontally-scrolling carousel, so a `position: sticky` footer inside the card cannot pin to the viewport. | `src/components/today/OutfitCard.tsx`, mobile Top-5 carousel in `src/app/page.tsx` |
| **MOB-09** | **Mobile nav has no state semantics.** The desktop nav sets `aria-current="page"`; the 5-cell bottom nav does not, has no accessible name, and communicates the active tab only through fill colour. | `src/app/page.tsx` bottom `<nav>` |
| **MOB-10** | **Virtual keyboard / dvh edge is unhandled.** The shell is `h-[100dvh]` with an internal `main` scroller; the viewport has no `interactiveWidget` hint and there is no `visualViewport`/scroll-padding handling. On-field editing in Settings or Week has no protection from the keyboard covering the focused field. (Needs iOS/Android verification once fixed.) | `src/app/layout.tsx`, `src/app/page.tsx` shell, field containers |
| **MOB-11** | **No mobile regression gate exists.** `tests/invariants/design-system.test.ts` checks hard-banned classes and route auth, but nothing renders a 320px viewport or asserts target size/safe area/overlay focus. `npm test` is DOM-free (no browser dependency). | `tests/invariants/design-system.test.ts`, `package.json` |
| **MOB-12** | **No in-repo evidence for other screens.** Laundry/Closet sub-panels beyond the top, `/admin`, `/login`, `/invite/[code]`, onboarding/enrichment, triptych panels and the completion dock were not geometrically audited in this pass. Given MOB-01/03/06 they need the same sweep. | audit coverage gap |

**Why now:** these are the exact screens a phone user hits before coffee — the top-of-app controls at 320px are unusable, the action is several screens down, and standalone PWA chrome fights the notch. The fixes are local UI-layer work (no scoring, API or schema impact) and can be landed as one small, testable increment before the offline PWA work in `v2.0` builds on top.

### Visual preview — draft concept boards (not implemented)

These boards pair the current 320×568 / 390×844 audit captures with **DOM-level concept mocks** of the proposed states. The "after" panels were produced by runtime style injection only; no application source changed and none of this is shipped. Use them to judge the direction, not as a contract.

![01 — 320px shell: clipped header, compact header, MENU sheet](../assets/mobile-hd040/01-shell-320-before-after.png)

![02 — Today at 320px: clipped occasion rail before, visible 5-cell grid + sticky action dock after](../assets/mobile-hd040/02-today-320-before-after.png)

![03 — Calibrator at 390px: missing safe-area insets before, DialogSurface padding after](../assets/mobile-hd040/03-calibrator-safe-area-before-after.png)

---

## 2. Locked Decisions & Non-Goals

### Locked decisions

1. **One responsive tree; breakpoints stay.** `md` remains the phone/desktop boundary (768px) and the five-tab bottom navigation + five top-level tabs stay. Add a **compact header mode below `sm` (640px)** — no UA sniffing, no separate mobile route.
2. **The mobile header becomes brand + (Today only) weather + `MENU`.** Below `sm`, `SCOPE`, theme, `[ADM]`, `[CFG]` and `[OUT]` move into a bottom-sheet menu opened by a 44×44 `MENU` button. The SCORE/SCOPE toggles are extracted into one shared panel component used by the existing desktop popover and the new sheet; no duplicate logic. Above `sm` the header is unchanged.
3. **Safe area is a layout primitive, not per-screen guesses.** Add `--safe-top/right/bottom/left` aliases of `env(safe-area-inset-*)` and composed utilities. Apply to: app header top, main horizontal gutter, bottom nav bottom (and sides), every overlay's top/footer, the archive drawer, the completion dock, and standalone-page shells (login/invite/admin). Expose a **QA-only `html[data-safe-sim="notch"]` override** (e.g. top 47px, bottom 34px, sides 0) so emulation can prove the contract without a physical device.
4. **Touch floor.** Primary navigation, primary CTAs, destructive actions and dialog close controls are **≥44×44 CSS px**; dense matrix controls (pin, reason chips, recurrence chips, dots) **≥36×36**; nothing interactive is below 24×24 (WCAG 2.2 AA). Hit areas may be larger than the visible mark by wrapping the mark in a padded button; do not use transforms to fake size or add visual bulk to the design.
5. **iOS no-zoom rule.** At coarse pointers / below 768px, every `input`, `select` and `textarea` renders at **16px minimum**. Do not add `maximum-scale=1` or user-scalable=no. Since Tailwind utilities currently beat `@layer components` (`[H-22]`), place this rule with sufficient specificity (unlayered base rule or explicit `.telemetry-input` media rule) and verify computed style in the browser.
6. **One shared overlay surface contract** (new `DialogSurface` primitive / `useDialogSurface` hook): portal to `document.body`, `role="dialog" aria-modal="true"` + `aria-labelledby`, safe-area-aware chrome, **lock the `main` scroll container**, mark the app shell `inert`, trap Tab, restore focus, close on Escape/backdrop, and provide a ≥44px close. Use it for `ImageLightbox`, `TasteCalibratorModal`, the `ArchivedQueuePanel` drawer, the new mobile menu sheet and (if landed) HD-039's `JustRenderedView`. In-page task overlays push one history marker so **Android/browser Back closes the overlay** instead of exiting the app; closing via the UI returns through `history.back()`.
7. **Seam stickers stay; titles never sit under them.** Use a shared reserved padding / `--chrome-seam-reserve` on `.chrome-cap-strip` and short mobile header labels (`SYS.QUEUES // HUB`, `SYS.DECK // 01/75`) below `sm`. Do not solve this with per-component magic padding again.
8. **Mobile occasion selector = fully visible 5-cell grid below `sm`.** Drop the `[0N]` code prefix there, use `shortLabel` (OFFICE · NO-IRON · TAILORED · WEEKEND · EVENING) and a ≥44px cell. Above `sm` keep the existing horizontal rail. A deep-linked active mode can never be off-screen.
9. **Mobile Today keeps the full, uncropped 3:4 lookbook.** Primary actions become reachable via a **mobile-only sticky action dock** rendered as a sibling of the horizontal carousel (the carousel is a scroll container, so a footer sticky inside it cannot pin to the viewport): active slide index/score, `WEAR TODAY ->`, `[BRIEF]`, shortlist toggle. The dock and completion dock share one bottom-stack offset token; they must never overlap. Cards keep their detail order; `[METRICS]` stays collapsed by default.
10. **Typographic floor on mobile.** Control/nav labels and metadata are never below **11px** in the 320–767 layout; actions are 12–13px. No global desktop type changes.
11. **No new runtime dependencies.** No Radix/Vaul/Playwright package. The browser audit is an opt-in Node script using the already-installed system Chrome via its DevTools Protocol (`WebSocket`, no package) and never touches live tenant data.
12. **Accessibility basics are part of the contract.** Bottom nav gets `aria-label="Primary"` and `aria-current="page"`; the mode tablist and carousel get correct roles/`aria-selected`/live slide announcements and ArrowLeft/ArrowRight support; every icon-only control keeps a name; the mobile menu and dialogs return focus to their trigger.

### Explicit non-goals

- No offline service worker / cache strategy (that is the v2.0 PWA work), no push notifications, no native wrapper, no share-sheet APIs.
- No new top-level routes or tab information architecture; bottom nav stays five cells.
- No scoring, API, DB-schema, media, auth or URL-parameter changes (`HD-040` is presentation-layer only; the history marker is runtime state, not a new query param).
- No desktop visual redesign or change to the Graphic Realism language: zero radius, 0ms snaps, no blur/soft shadows/gradients, no new fonts. Safe-area padding must not move desktop geometry.
- No rework of admin/enrichment features; they only receive the shared sweep fixes (overflow, touch target, safe area, focus).
- No device-specific `@media (max-width: 375px)` whack-a-mole; use the token/primitive layer plus component breakpoints.

---

## 3. Current Baseline, Constraints & Risks

- **Shell shape to preserve:** `src/app/page.tsx` renders a `h-[100dvh] flex flex-col overflow-hidden` root; the header is outside the scroll, `<main>` is the single mobile scroll container (`flex-1 overflow-y-auto overscroll-y-contain`), and the bottom nav is a sibling. The header therefore does not need `sticky` on mobile and tab changes reset `main.scrollTop` (`useEffect` on `tab`). Do not replace this with window scrolling.
- **Why the sticky-footer idea fails:** the mobile Top-5 carousel is `overflow-x-auto snap-x snap-mandatory`. A `position: sticky; bottom: 0` descendant pins to that scroll container (which spans the whole card), not the viewport — hence the sibling action dock in decision 9.
- **Existing safe-area prerequisite is already in place:** `src/app/layout.tsx` sets `viewportFit: "cover"` and `appleWebApp.statusBarStyle: "black-translucent"`. That is why the missing top inset is a visible bug in installed iOS, not just a hypothetical. `viewportFit` must stay.
- **`interactiveWidget`:** add `interactiveWidget: "resizes-content"` to the Next `viewport` export (supported by Chromium/Android; harmless on iOS). Supplement with `scroll-margin-bottom` on form fields and verify real keyboard behaviour — do not assume it solves iOS.
- **Tailwind v4 cascade caveat `[H-22]`:** structural classes in `tokens.css` live in `@layer components`; utilities in `@layer utilities` win over them, while the unlayered rules at the top of `globals.css` (html/body, inputs) win over utilities. Adding `text-base`/`min-h-*` to a `.telemetry-input`/`.action-cell` element can silently lose. The mobile media rules must be placed/specific enough and verified with computed styles, not just source review.
- **Emulation limitation:** CSS `env(safe-area-inset-top)` is 0 in headless Chrome. The `data-safe-sim="notch"` CSS override is the test seam; the manual acceptance still includes a real standalone iOS check.
- **Next.js dev overlay:** in dev, `nextjs-portal` (the bottom-left lightning button) overlaps the bottom nav. It is not app UI; the audit script must ignore it so it doesn't create a false positive/obscure the active nav cell.
- **In-flight work:** the working tree is actively changing (`HD-038` scheduler state, `HD-039` JustRenderedView). Both touch `page.tsx`/`HeimdallLoader.tsx`; HD-039 adds another full-screen overlay. **Land or stabilise those first** (or agree the `DialogSurface` interface), and never reset unrelated files. The new overlay must be born on the shared contract rather than migrated later.
- **Test harness limits:** `tsconfig.test.json` excludes `.tsx`; CommonJS tests cannot render components. `npm test` has no DOM. Keep layout logic in pure helpers where possible; verify rendering with the opt-in CDP script and documented manual checks.
- **Tenancy/safety:** the audit needed a session on a copy of tenant data. Never mint sessions against live `./data`; put the copy in a temp dir (`HEIMDALL_DATA_DIR`) and delete it after.
- **Risk of regression on desktop:** every change must be scoped with responsive classes so ≥768px layout is pixel-identical. No scoring/parity changes, so `npm run test:verify` and the `0-diff` ranking checks stay untouched.

---

## 4. Target Design

### 4.1 Safe-area & viewport primitives (`src/styles/globals.css`, `src/app/layout.tsx`)

Add root-level aliases and compose them once:

```css
:root {
  --safe-top: env(safe-area-inset-top, 0px);
  --safe-right: env(safe-area-inset-right, 0px);
  --safe-bottom: env(safe-area-inset-bottom, 0px);
  --safe-left: env(safe-area-inset-left, 0px);
  --mobile-nav-h: 62px; /* nav cells 44px + code/label rows */
  --mobile-bottom-stack: calc(var(--mobile-nav-h) + var(--safe-bottom));
}
html[data-safe-sim="notch"] { --safe-top: 47px; --safe-bottom: 34px; }
```

- Utility primitives (names final at implementation): `.pt-safe`, `.pb-safe`, `.px-safe`, `.pb-safe-nav` (existing, update to use `--safe-bottom` plus 0.35rem), `.mobile-gutter` = `padding-inline: calc(0.625rem + var(--safe-left)) calc(0.625rem + var(--safe-right))` (desktop rules unchanged via `@media (max-width: 767px)`).
- Apply:
  - header: `padding-top: var(--safe-top)` on the `<header>` (the inner 48px row stays exactly as-is);
  - `<main>` and header inner row: mobile gutter (`max(10px, safe-left)` semantics);
  - bottom nav: `padding-bottom: calc(0.35rem + var(--safe-bottom))` + safe left/right (existing `.pb-safe-nav`);
  - `HeimdallCompletionDock`: replace the default `bottom-[68px]` with `bottom: calc(var(--mobile-bottom-stack) + 0.5rem)` below `md`; add a stacked offset token when the Today action dock is present;
  - all overlay chrome: top/footer safe inset (see 4.4);
  - `/login`, `/invite/[code]`, `/admin` page shells: top/bottom safe padding.
- `viewport` gains `interactiveWidget: "resizes-content"`; form fields get scroll margin so focus scrolls clear of the keyboard; optionally set `overscroll-behavior-y: none` on `html` (app already has `overscroll-y-contain` on main).
- Verify with `html[data-safe-sim="notch"]` (screenshots + DOM: header content y ≥ 47, nav content bottom ≤ viewport − 34, no dock/nav overlap).

### 4.2 Mobile header, menu & nav semantics (`src/app/page.tsx`, new `src/components/ui/MobileMenuSheet.tsx`, extracted scope panel)

- Below `sm` (`<640px`), render the compact header row: brand button, Today weather chip (existing behaviour), `MENU` button (`aria-haspopup="dialog"`, `aria-expanded`, 44×44). The utility cluster is `hidden sm:flex` (or rendered only ≥sm) on mobile.
- The menu is a bottom sheet built on `DialogSurface` (4.4), not a new overlay implementation. Contents as 44px rows: `SCOPE` (the two feature toggles at parity with the current popover, or a `SCOPE` opener), theme toggle, `[ADM]` (admin only), `[CFG] SETTINGS`, `[OUT] SIGN OUT` (with the current try/finally behaviour), plus the small instance/tenant context. `SCOPE` toggle logic is extracted from the inline popover into one `WardrobeScopePanel` component used by both triggers.
- The existing `filtersRef` outside-click `mousedown` listener is replaced/handled by the overlay primitive's backdrop; do not layer two dismissal mechanisms.
- Bottom nav: add `aria-label="Primary"`, `aria-current="page"` on the active cell, and a non-colour active marker (e.g. the existing border + an `aria-hidden` 2px top bar). Keep `min-h-[44px]`/five cells; do not make labels smaller.
- Desktop nav/markup is unchanged above `sm`; `[CFG]`, `[ADM]`, `[OUT]` remain in the header there.

### 4.3 Mode rail, seam headers & chrome (`src/app/page.tsx`, `QueuesHubView.tsx`, `LookDeckCycler.tsx`, `OutfitCard.tsx`, ...)

- Mode selector: below `sm`, `grid grid-cols-5 gap-[1px]` with `min-h-11` cells, code prefix `hidden sm:inline`, label = `m.shortLabel`; remove `overflow-x-auto` at that breakpoint. At ≥sm restore the current horizontal strip with full labels. On mount/route change, scroll the active tab into view (`scrollIntoView({inline: "nearest"})`) for the ≥sm rail.
- Seam clearance: add a `chrome-cap-strip--seam` (or `--chrome-seam-reserve`) variant whose right padding matches the seam sticker box (measured, not guessed) and `min-w-0` + truncate on the title. At `<sm` use the short module labels (`SYS.QUEUES // HUB`, `SYS.DECK // 01/75`, `SYS.PLAN // 5-DAY`, `SYS.CLOSET // WARDROBE`, etc.). Reuse the variant in every module header that carries a seam sticker (Queues, Deck, Week, Closet, OutfitCard, Laundry, Settings). Do not change the sticker art.
- Week day-card chrome header (390 observed `D01 // TOD` clipped) gets the same short-label treatment; verify the 82vw/310px carousel card can hold `D01 // TODAY` at 320.

### 4.4 Shared overlay surface contract (new `src/components/ui/DialogSurface.tsx`, `src/hooks/useDialogSurface.ts`)

One primitive with two exports (name illustrative):

- **Structure:** portal to `document.body`; wrapper `fixed inset-0 z-[…]`; content column `h-[100dvh] max-h-[100dvh] flex flex-col`; top chrome/footer respect `--safe-top`/`--safe-bottom`; `role="dialog" aria-modal="true" aria-labelledby`; close control ≥44px with accessible name.
- **Focus & scroll:** on open store `document.activeElement`, focus the dialog/first field, trap Tab within it, restore focus on close; set `inert` on the app shell (and any other body child) while open; lock the `<main>` scroll container (capture its `scrollTop` and set `overflow: hidden`; restore exactly); keep background page from scrolling. Use `createPortal` so `inert` does not trap the dialog itself.
- **Dismissal:** Escape; backdrop click (non-destructive surfaces); close button. Task overlays (calibrator, archive drawer, future JustRendered) push a history marker entry and close on `popstate` (so Android Back closes, not leaves); UI close navigates back through that entry. Do not add a URL query parameter.
- **Adopt it in:** `TasteCalibratorModal` (replace its ad-hoc `fixed inset-0 … h-[100dvh]` root), `ImageLightbox` (its provider is already sibling of app content), `ArchivedQueuePanel` drawer (`variant === "drawer"`), the new `MobileMenuSheet`, and `JustRenderedView` from HD-039 if present. The inline static `ArchivedQueuePanel` variant stays inline.
- **Responsive content inside:** calibrator duel grid stays 2-up but its header/footer use safe padding; lightbox `max-h-[78dvh]` becomes `max-h-[calc(100dvh-var(--safe-top)-var(--safe-bottom)-…)]` where needed. Keep 0px corners and 0ms snaps.
- **Keyboard contract:** add ArrowLeft/ArrowRight for the calibrator choices and carousel; Escape is handled once, centrally, not with stacked document listeners.

### 4.5 Touch targets, inputs & typography (`src/styles/globals.css`, all listed components)

- Add shared target classes, e.g. `.tap` (`min-width:44px; min-height:44px`) and `.tap-dense` (`min-width:36px; min-height:36px`) in `@layer components`; apply directly or via existing Tailwind `min-h-11 min-w-11` where safer. Sites: carousel dots (wrap the 8px mark in a 44px button), prev/next arrows (28 → 44), `[PIN]` row buttons, `[+]`/`[-]` feedback, archive reason chips, Settings city chips, theme/menu rows, dialog closes, queue filter chips, Week "switch" buttons.
- The dot mark itself can stay 8px; only the hit box grows. Ensure adjacent targets do not overlap and that the wide active dot still reads as the current page (`aria-current="true"`).
- Add the coarse-pointer / `<768px` input rule at 16px (decision 5) and ensure `.telemetry-input`'s 12px utilities cannot override it (test computed `font-size` with the CDP script).
- Type floor: sweep `text-[0.5625rem]` (9px) and select `text-[0.625rem]` (10px) uses on interactive/nav copy to ≥11px on mobile; leave metadata/spec captions if legible but never under 10px. Keep desktop classes intact with `sm:` overrides or new mobile-only rules. Verify the 5-cell bottom nav still fits at 320 (64px per cell → keep labels short: `TODAY`, `5-DAY`, `LAUNDRY`, `CLOSET`, `QUEUES`).
- Add `touch-action: manipulation` is already global — retain. No hover-only critical controls (zoom badge etc. are visible always) — audit for any remaining.

### 4.6 Mobile Today: action reachability + carousel a11y (`src/app/page.tsx`, `OutfitCard.tsx`)

- New mobile-only **sticky action dock** (`md:hidden`, `sticky bottom-0 z-…`) as a sibling right after the Top-5 carousel inside `<main>`: shows active slide's rank/score (from `resolveMobileSlideIndex`) and the three primary actions available on the page (`onWearOutfit(active, false)`, `onWearOutfit(active, true)`, shortlist if present). Local busy state + disabled states mirror `OutfitCard`; reuse the same labels and tone. Add `pb` reserve in the scroll content so the dock doesn't cover the card end.
- The dock's height joins `--mobile-bottom-stack`; verify with a completion ticket visible that the toast, dock and bottom nav stack without overlap. Do not put the dock inside the `overflow-x-auto` carousel.
- Carousel: `role="region" aria-roledescription="carousel" aria-label="Top 5 looks"`; each slide a labelled group; `aria-live="polite"` “Look N of M” summary; dot buttons with `aria-label`/`aria-current`; keyboard Left/Right and Home/End when focus is in the carousel; all arrow/dot hit boxes ≥44px. Replace the page-relative `child.offsetLeft` scroll arithmetic with a scroll-container-relative computation or `scrollIntoView({block:"nearest", inline:"start"})`, and verify the scroll-snap index resolver still agrees.
- Keep the hero 3:4 uncropped and keep the card's detail ordering. `[METRICS]` stays collapsed; no new modal needed for details.

### 4.7 Per-screen sweep (after primitives land)

Walk all of these at **320×568, 390×844, 430×932, 768×1024 and 844×390**, both themes, touch emulation. Fix anything that violates the rules above; do not stop at the audited top-level views.

- Today Top-5 + Deck (incl. all Deck control rows, mode rail, archive strip, weather expand, scope menu/sheet, completion ticket, `ImageLightbox`).
- 5-Day (day carousel + Trip tab), Laundry, all Closet sub-tabs (catalog/analytics/simulator/upload), all Queues tabs (overview/archive/bake/calibration/retag), Settings (all `<details>`/sections), `/admin`, `/login`, `/invite/[code]`, onboarding/enrichment, triptych panels.
- Overlays: TasteCalibrator (both grid columns at 320), archive drawer, lightbox, mobile menu, HD-039 JustRenderedView if merged.
- Acceptable truncation policy: titles may `line-clamp`/ellipsis if the full value is available by `title`/detail; labels, prices and action text must not be cut; no horizontal page overflow; no interactive element clipped without a scrollable ancestor.

---

## 5. Ordered Execution Steps

1. **Prerequisites & baseline.** Ensure HD-038/HD-039 edits are committed or agree the `DialogSurface` interface; rebase on them. Re-run the 320/390 audit and save its JSON as the before evidence. Do not reset the dirty tree. Keep an isolated temp `HEIMDALL_DATA_DIR` copy (no live-tenant session).
2. **Safe-area & viewport primitives.** Add the CSS aliases/utilities + `data-safe-sim` hook in `globals.css`; `interactiveWidget` in `layout.tsx`; apply header/main/bottom-nav/completion-dock safe padding in `page.tsx`/`HeimdallLoader.tsx`; update standalone shells. Confirm ≥768px layout is unchanged.
3. **Compact header, menu & nav semantics.** Extract the scope toggle panel; build `MobileMenuSheet` on the shared overlay skeleton (if it lands in step 5, build the skeleton first as a small shell); hide the utility cluster below `sm` and add the 44px `MENU`; add bottom-nav `aria-label`/`aria-current` + active marker.
4. **Mode rail, seam headers & chrome sweep.** Mobile 5-cell mode grid with `shortLabel`; `chrome-cap-strip--seam` + short module labels on Queues/Deck/Week/Closet/OutfitCard; fix Week day-card clipping.
5. **Overlay surface contract.** Implement `DialogSurface`/`useDialogSurface` (portal, inert shell, main scroll lock, focus trap/restore, Escape/backdrop, history close, safe areas), migrate `ImageLightbox`, `TasteCalibratorModal`, archive drawer, mobile menu and (if present) `JustRenderedView`. Add `aria-labelledby` and keyboard arrows for calibrator options.
6. **Touch, input & type floor.** Add `.tap`/`.tap-dense` and apply the enumerated control fixes across Today, Deck, OutfitCard, Queues, Settings, Week, Closet; add the 16px coarse-pointer form rule and mobile typography floor.
7. **Mobile Today action dock + carousel a11y.** Implement the sibling sticky dock, bottom-stack tokens, carousel roles/arrow keys/live state, 44px dots, corrected scroll math; test the dock with a completion ticket visible.
8. **Full-screen sweep & regression gate.** Walk every screen in 4.7; add `scripts/verify/mobile-layout.mjs` (opt-in `npm run test:mobile`) and static invariants in `tests/invariants/design-system.test.ts`; add pure helper tests for any extracted logic (`deck-selection` etc. already cover index resolution). Fix findings until the gate is clean.
9. **Docs & close-out.** Update DESIGN_SYSTEM/README/HLD + roadmap/findings; mark this plan `Implemented` (or `Partially Implemented` with a follow-up) in the same change.

---

## 6. Verification & Test Plan

### Automated

```bash
npm run typecheck
npm test -- tests/invariants/design-system.test.ts tests/shared/deck-selection.test.ts tests/shared/url-router.test.ts
npm test
npm run test:all
DOCKER_BUILD=1 npm run build
```

Expected:

- New static invariants (in `tests/invariants/design-system.test.ts`) assert that `globals.css` defines/uses all four safe-area inset aliases, retains `viewportFit: "cover"` and does **not** add `maximumScale`/`userScalable: false`, defines the coarse-pointer 16px input rule, and that the mobile bottom nav carries `aria-current` (or the shared component used by it does). Keep the existing route-count assertion at its current value (17 unless HD-039 already raised it; do not hardcode a wrong count).
- Any extracted pure helper (e.g. carousel offset/index helpers) gets `node:test` coverage in `tests/shared/` for 320/narrow edge cases, 1 slide, 5 slides, index clamping and mode changes.
- Static design-system bans remain green: no new `rounded-*`, `backdrop-blur`, `transition-all`, `hover:scale-*`, gradients or shadows. No CSS `@import`/Google font change.
- **New opt-in browser gate** `scripts/verify/mobile-layout.mjs` (Node + system Chrome via CDP; no new npm dependency; `npm run test:mobile`):
  - boots nothing by itself — takes `--base-url` and `--cookie` for a server running against an isolated temp `HEIMDALL_DATA_DIR` copy; documents the one-line setup; never touches the live tenant;
  - emulates 320×568, 390×844, 844×390, DPR2/touch, and applies `document.documentElement.dataset.safeSim = "notch"` (plus a second pass without) to exercise the safe-area math;
  - visits Today Top-5, Today Deck, Week, Laundry, Closet, Queues, Settings (and opens weather, mobile menu, scope, lightbox, calibrator, archive drawer, completion ticket);
  - **fails** on: `documentElement.scrollWidth > innerWidth`; any visible interactive element whose box extends past the viewport without an `overflow-x:auto|scroll` ancestor; any visible button/link/input with a dimension below 24px (warn below 44 primary / 36 dense); any `<input|select|textarea>` whose computed font-size is below 16px at coarse pointer; a dialog missing `aria-modal`; focus escaping a dialog; `main` scrolling while a dialog is open; missing `aria-current` on the active bottom-nav cell; dock overlapping bottom nav; and console/page errors.
  - writes a JSON summary + screenshots for each screen/viewport (temp or `--out`, not committed) and exits non-zero with the defect list.
  - This gate is opt-in (CI has no guaranteed Chrome). If it proves flaky, keep it as a manual PR checklist step rather than a required check; record the decision in DESIGN_SYSTEM.
- Manual (real device, because `env(safe-area-inset-*)` cannot be fully emulated):
  1. iPhone standalone (Add to Home Screen, notch device): header content clears the status bar, bottom nav clears the home indicator, modal header/footer clear both, completion dock + mobile action dock + nav do not overlap.
  2. 320×568 class device: header shows brand/weather/MENU; MENU opens the sheet with SCOPE, theme, admin, CFG, sign-out; no clipped action; all 5 modes visible; carousel dots/arrows tappable with fingers; all tabs reachable.
  3. Focus a Settings/Week input on iOS — page must not pinch-zoom; keyboard must not permanently cover the label (scroll into view).
  4. Open calibrator / lightbox / archive drawer: background cannot scroll, Tab stays inside, Escape closes, focus returns to trigger; Android Back closes the overlay and leaves URL/history clean.
  5. 844×390 landscape: no horizontal overflow; desktop nav appears at ≥768 as designed; no clipped mobile nav remnants.
  6. VoiceOver/TalkBack: bottom nav announces current tab; mode tabs expose selection; carousel announces “Look N of M”; dialogs announce their title.
  7. Desktop 1024/1280 screenshot before/after is unchanged (no geometry regressions from safe-area padding).

---

## 7. Required Doc Updates

- **`docs/DESIGN_SYSTEM.md`** — add the safe-area token aliases and utilities, mobile breakpoint/compact-header rule, `MENU` sheet + 5-cell mode grid, 44/36/24px touch-target floor, 16px coarse-pointer form rule, seam reserve rule, overlay surface contract (inert/scroll lock/focus/history/safe-area) and updated §5 checklist (replace the currently optimistic 320px claim with the real gate). Link this plan as Draft until implemented.
- **`README.md`** — update the Mobile PWA section with the supported widths, compact header/menu behaviour, and the new verification command if it ships.
- **`docs/HIGH_LEVEL_DESIGN.md`** (and `LOW_LEVEL_DESIGN.md` only if the history-marker contract or viewport contract is documented there) — describe the mobile shell/safe-area and overlay focus/history contract.
- **`docs/ROADMAP_AND_BACKLOG.md`** — this draft adds `HD-040` (P1) and links this plan; update the status line when implementation lands.
- **`findings.md`** (gitignored, local) — record the MOB-01…MOB-12 audit findings and their status.
- **`AGENTS.md`** — only if a new mandatory gate is added (keep ≤20,000 bytes); otherwise no change.
- Any overlapping plan: coordinate the shared overlay primitive with `2026-12-19-just-rendered-view.md` (its full-screen view must consume the same surface).

---

## 8. Open Questions

1. **CI promotion:** should `scripts/verify/mobile-layout.mjs` remain an opt-in `npm run test:mobile` (recommended initial posture, no Chrome dependency in CI) or become a required gate once stable? If required, a pinned headless Chrome provision is an infra change outside this plan.
2. **Safe-sim hook in production CSS:** a ~5-line `html[data-safe-sim="notch"]` override is recommended for repeatable QA; confirm it is acceptable to ship rather than gate it to dev only.
3. **Action dock contents:** proposed `WEAR TODAY ->` + `[BRIEF]` + shortlist toggle. Should it also include a one-tap archive/modify affordance, or do destructive actions stay in the card?
4. **Sequencing with HD-039:** the JustRenderedView overlay should adopt `DialogSurface`; confirm whether HD-039 lands before this plan (then step 5 migrates it) or this plan lands first (then HD-039 implements against the contract).


---

## Implementation Record (2026-12-19)

Implemented in the working tree on top of `5cbee6f`:

- `src/styles/globals.css`: safe-area token aliases + QA notch simulation, `.pt-safe`/`.px-safe`/`.safe-page-*`/`.mobile-gutter`, `.pb-safe-nav`, 16px coarse-pointer form rule, mobile 11px type floor, `.tap`/`.tap-dense`, action/tab 36px floor, seam clearance and completion-dock offsets.
- `src/app/layout.tsx`: `interactiveWidget: "resizes-content"` (zoom still unrestricted); `src/app/page.tsx`: compact `<640px` header + `MENU` trigger, mobile menu state, 5-cell occasion grid with active-tab scroll, safe gutters, bottom-nav `aria-current` + marker, a11y carousel controls (5-cell dot hit areas, ArrowLeft/Right/Home/End, live label, relative scroll math) and the sticky `MobileOutfitActionDock`; completion-dock stacking uses `--mobile-action-dock-height`.
- New `MobileMenuSheet`, `DialogSurface` (+ `useDialogSurface`), `MobileOutfitActionDock`; `ImageLightbox`, `TasteCalibratorModal`, `ArchivedQueuePanel` drawer and `JustRenderedView` now use the shared dialog contract; `OutfitCard`, `LookDeckCycler`, `QueuesHubView`, `WeekAndTripView` get mobile label/seam/tap adjustments.
- `src/shared/deck-selection.ts`: new `resolveMobileCarouselIndex()` used by the mobile carousel + tests in `tests/shared/deck-selection.test.ts`; new `tests/invariants/mobile-experience.test.ts` for the shell/a11y/CSS contract.
- `scripts/verify/mobile-layout.mjs` + `npm run test:mobile` (opt-in CDP audit): passed for 320×568 and 390×844 over Today, 5-Day, Laundry, Closet, Queues and Settings — zero overflow, clipped controls, sub-24px targets or <16px inputs.
- Verified locally: `npm run typecheck`, `npm test`, `npm run test:all`, `DOCKER_BUILD=1 npm run build`; manual checks cover the menu dialog contract (Escape/Back, focus, inert, scroll lock), calibrator and lightbox flows, and `data-safe-sim="notch"` (`47px` header offset / `34px` nav inset).
- **Follow-up evolution (`2026-12-20`, `HD-047`, Proposed):** [2026-12-20-mobile-field-edition-ux.md](2026-12-20-mobile-field-edition-ux.md) builds on `HD-040`'s CSS safe-area tokens, `16px` input floor, `.tap`/`.tap-dense` primitives, and `DialogSurface` overlay stack while superseding Decision 1/8/9 on `<768px` with a dedicated `src/components/mobile/**` Field Edition layer (4 daily bottom tabs + `SYS` sheet, and a zero-scroll `100dvh` Contact-Sheet Stage + pull-up Tyvek Dossier sheet).

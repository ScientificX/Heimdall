/**
 * @module hooks/dialog-transition
 *
 * OWNS:
 *   Coordinated handoff between two sequential `useDialogSurface({ history: true })`
 *   overlays so browser history stays clean on mobile/desktop sheet chaining.
 *
 * COLLABORATORS:
 *   - Upstream: browser `window.setTimeout` / `popstate` unwind
 *   - Siblings: `src/hooks/useDialogSurface.ts`, `MobileWorkspace.tsx`, `MobileSystemSheet.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Default `180ms` wait lets the first dialog's `history.back()` popstate settle before the successor pushes its own history entry; skipping it causes the successor to immediately close.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Second sheet flashes open then closes immediately -> check `delayMs` in `transitionMobileDialog()`
 */
export function transitionMobileDialog(
  closeCurrent: () => void,
  openNext: () => void,
  delayMs = 180
): void {
  closeCurrent();
  if (typeof window !== "undefined") {
    window.setTimeout(openNext, delayMs);
  } else {
    openNext();
  }
}

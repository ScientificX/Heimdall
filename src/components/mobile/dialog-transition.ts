/**
 * Safely closes a `useDialogSurface({ history: true })` sheet and opens a
 * successor `history: true` dialog after the browser finishes unwinding the
 * first overlay's `history.back()` popstate event.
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

"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * @module hooks/useHeimdallTheme
 * OWNS: Client light/dark theme toggle synced with `localStorage['heimdall_theme']` and `documentElement`.
 * COLLABORATORS: `src/app/layout.tsx` boot script, `useWorkspaceOrchestrator`, `WorkspaceBootFrame`
 * INVARIANTS & TRAPS: Light (`Archival Xerox`) is the default; never invert boot default in `layout.tsx`.
 * DEBUG TRIAGE: Theme flashes on reload -> compare `localStorage['heimdall_theme']` key with `layout.tsx`.
 */

export type HeimdallTheme = "dark" | "light";

export function useHeimdallTheme() {
  const [theme, setTheme] = useState<HeimdallTheme>("light");

  useEffect(() => {
    try {
      const stored =
        document.documentElement.dataset.theme === "dark" ||
        localStorage.getItem("heimdall_theme") === "dark"
          ? "dark"
          : "light";
      setTheme(stored);
      document.documentElement.dataset.theme = stored;
      document.documentElement.classList.toggle("dark", stored === "dark");
    } catch {
      // ignore storage failure
    }
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "light" ? "dark" : "light";
      try {
        document.documentElement.dataset.theme = next;
        document.documentElement.classList.toggle("dark", next === "dark");
        localStorage.setItem("heimdall_theme", next);
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", next === "dark" ? "#090A0D" : "#EAEBE6");
      } catch {
        // ignore storage failure
      }
      return next;
    });
  }, []);

  return { theme, toggleTheme };
}

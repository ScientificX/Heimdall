"use client";

import React, { useEffect, useState } from "react";
import { HeimdallActionBusy } from "@/components/ui/HeimdallLoader";

function sanitizeNextPath(raw: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /[\\\x00-\x1f\x7f]/.test(trimmed)) {
    return "/";
  }
  if (typeof window !== "undefined") {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      if (parsed.origin !== window.location.origin) return "/";
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return "/";
    }
  }
  return trimmed;
}

export default function LoginPage() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [nextPath, setNextPath] = useState("/");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      setNextPath(sanitizeNextPath(sp.get("next")));
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!username.trim() || !password) {
      setError("Enter both username and password.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: username.trim(),
          password,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        setError(data?.error || `Authentication failed (HTTP ${res.status})`);
        return;
      }
      window.location.assign(nextPath);
    } catch {
      setError("Network error while signing in.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-[100dvh] safe-page-4 bg-[var(--bg-canvas)] text-[var(--ink-primary)] flex items-center justify-center">
      <div className="w-full max-w-md swiss-grid md:grid-cols-[1.875rem_minmax(0,1fr)]">
        <aside className="ticket-spine hidden md:flex">
          <span>HEIMDALL // BUILD 05.4</span>
          <span>PRIVATE TENANT AUTH GATE</span>
        </aside>

        <div className="swiss-cell swiss-cell--panel p-0 bg-[var(--bg-panel)]">
          <div className="chrome-cap-strip">
            <span className="dymo-punch">HEIMDALL // WARDROBE OS</span>
            <span className="dymo-punch">[AUTH GATE]</span>
          </div>

          <form onSubmit={handleSubmit} className="p-5 sm:p-6 space-y-4">
            <div className="space-y-1 border-b border-[var(--border-grid)] pb-3">
              <div className="text-[0.625rem] font-semibold uppercase tracking-[0.12em] text-[var(--ink-secondary)]">
                // WORKSPACE ACCESS
              </div>
              <h1 className="font-editorial font-normal text-2xl sm:text-3xl text-[var(--ink-primary)] leading-none">
                Sign In to Workspace
              </h1>
              <p className="text-[0.6875rem] text-[var(--ink-secondary)]">
                PRIVATE MULTI-TENANT SESSION AUTHENTICATION
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="border border-[var(--signal-crimson)] bg-[var(--signal-crimson-tint)] px-3 py-2 text-xs text-[var(--signal-crimson)]"
              >
                ERROR // {error}
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="login-username"
                className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]"
              >
                USERNAME OR DISPLAY NAME
              </label>
              <input
                id="login-username"
                name="username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="magio"
                className="telemetry-input w-full px-3 py-2 text-xs"
                disabled={submitting}
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="login-password"
                className="block text-[0.625rem] font-semibold uppercase tracking-[0.08em] text-[var(--ink-secondary)]"
              >
                PASSWORD
              </label>
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="telemetry-input w-full px-3 py-2 text-xs"
                disabled={submitting}
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="action-cell action-cell--volt chrome-frame w-full py-2.5 text-xs font-bold uppercase tracking-[0.08em] disabled:opacity-50"
            >
              {submitting ? <HeimdallActionBusy label="AUTHENTICATING" tone="volt" /> : "SIGN IN ->"}
            </button>

            <div className="pt-2 border-t border-[var(--border-grid)] text-[0.625rem] text-[var(--ink-muted)] flex items-center justify-between gap-2">
              <span>INVITE-ONLY SELF-HOSTED INSTANCE</span>
              <span>HTTPONLY · R2 PRIVATE</span>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

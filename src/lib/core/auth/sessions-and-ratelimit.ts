import crypto from "node:crypto";
import { sha256Hex } from "./crypto";
import { isMultiUserInitialized, loadGlobalConfig } from "../config";
import { getUsersDb, rowToAuthUser } from "./users-db";
import type { AuthUser } from "../../../types";

/**
 * @module lib/core/auth/sessions-and-ratelimit
 *
 * OWNS:
 *   Opaque session token lifecycle stored hashed in `users.db:sessions`, plus
 *   in-memory fixed-window API/auth rate limiting on `globalThis.__heimdallRateLimits`.
 *
 * COLLABORATORS:
 *   - Upstream: `./users-db`, `./auth-crypto`, `./config`
 *   - Siblings: re-exported from `./auth.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Raw session tokens are never stored; only SHA-256 hex digests hit SQLite.
 *   - `globalThis.__heimdallRateLimits` is cleared by `resetRateLimitsForTests()` in `tests/helpers/env.ts`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Valid cookie returns 401 unexpectedly -> `getUserBySessionToken()` (`expires_at` / `status = 'active'`)
 *   - Unexpected 429 burst -> `checkRateLimit()` bucket window
 */

const RATE_LIMIT_GLOBAL = "__heimdallRateLimits";

export function createSession(
  userId: string,
  userAgent = ""
): { token: string; expiresAt: string; maxAgeSec: number } {
  const db = getUsersDb();
  const ttlDays = loadGlobalConfig().auth.sessionTtlDays || 30;
  const maxAgeSec = ttlDays * 24 * 60 * 60;
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + maxAgeSec * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(tokenHash, userId, expiresAt, String(userAgent || "").slice(0, 200), new Date(nowMs).toISOString());

  // Opportunistically clean expired sessions
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date(nowMs).toISOString());
  return { token, expiresAt, maxAgeSec };
}

export function getUserBySessionToken(token: string): AuthUser | null {
  if (!token || !isMultiUserInitialized()) return null;
  const db = getUsersDb();
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.id, u.slug, u.display_name, u.role, u.daily_render_quota, u.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`
    )
    .get(sha256Hex(token), nowIso) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function deleteSession(token: string): void {
  if (!token || !isMultiUserInitialized()) return;
  const db = getUsersDb();
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256Hex(token));
}

export function deleteAllSessionsForUser(userId: string): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

export function checkRateLimit(
  bucket: string,
  key: string,
  maxHits: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const g = globalThis as unknown as Record<
    string,
    Map<string, { count: number; resetAtMs: number }> | undefined
  >;
  if (!g[RATE_LIMIT_GLOBAL]) {
    g[RATE_LIMIT_GLOBAL] = new Map();
  }
  const store = g[RATE_LIMIT_GLOBAL]!;
  const now = Date.now();
  if (store.size > 2000) {
    for (const [k, v] of store.entries()) {
      if (v.resetAtMs <= now) store.delete(k);
    }
  }

  const fullKey = `${bucket}:${key}`;
  let entry = store.get(fullKey);
  if (!entry || entry.resetAtMs <= now) {
    entry = { count: 0, resetAtMs: now + windowMs };
    store.set(fullKey, entry);
  }
  entry.count += 1;
  const remaining = Math.max(0, maxHits - entry.count);
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAtMs - now) / 1000));
  return {
    allowed: entry.count <= maxHits,
    remaining,
    retryAfterSec,
  };
}

export function resetRateLimitsForTests(): void {
  const g = globalThis as unknown as Record<string, Map<string, unknown> | undefined>;
  g[RATE_LIMIT_GLOBAL]?.clear();
}

import { NextResponse } from "next/server";
import { getClientIp, parseCookieHeader, SESSION_COOKIE_NAME } from "./http";
import {
  getSystemSecrets,
  getUserSecrets,
  isMultiUserInitialized,
  loadGlobalConfig,
} from "../config";
import { getTodayRenderUsage } from "./render-credits";
import { checkRateLimit, getUserBySessionToken } from "./sessions-and-ratelimit";
import { getUserBySlug } from "./users-db";
import type { AuthUser, CurrentUserPayload } from "../../../types";

/**
 * @module lib/core/auth
 *
 * OWNS:
 *   Authoritative request authentication (`authenticateRequest`, `requireAuthUser`,
 *   `requireAdminUser`), `buildCurrentUserPayload`, and the public auth barrel.
 *
 * COLLABORATORS:
 *   - Upstream: `./users-db`, `./sessions-and-ratelimit`, `./invites`, `./render-credits`, `./crypto`, `./http`
 *   - Siblings: consumed across `src/app/api/**`, `src/lib/jobs/**`, and `tests/**`
 *
 * INVARIANTS & TRAPS:
 *   - Relative imports only — standalone Node verify scripts compile without `@/` aliases.
 *   - Fails closed on unverified CF Access headers and uninitialized multi-user state.
 *
 * TRIAGE SWITCHBOARD (When X breaks in auth/users/quotas -> open Y):
 *   - `users.db` schema, user CRUD, disabled status, storage stats -> `./users-db.ts`
 *   - Session token hashing/expiry or 429 rate limits -> `./sessions-and-ratelimit.ts`
 *   - Invite minting, inspection, or redemption races -> `./invites.ts`
 *   - Daily render caps or TCC `render_credit_reservations` -> `./render-credits.ts`
 *   - Password scrypt hashing / SHA-256 -> `./crypto.ts`
 *   - Cookie parsing, HTTPS flags, client IP -> `./http.ts`
 */

export * from "./crypto";
export * from "./http";
export * from "./users-db";
export * from "./sessions-and-ratelimit";
export * from "./invites";
export * from "./render-credits";

export function authenticateRequest(req: Request): AuthUser | null {
  if (!isMultiUserInitialized()) {
    return null;
  }

  const token = parseCookieHeader(req.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (token) {
    const user = getUserBySessionToken(token);
    if (user) return user;
  }

  const authCfg = loadGlobalConfig().auth;
  const headerName =
    authCfg.trustedHeader.trim() ||
    (authCfg.trustCloudflareAccess ? "cf-access-authenticated-user-email" : "");
  if (headerName) {
    const headerVal = req.headers.get(headerName)?.trim().toLowerCase();
    if (headerVal) {
      const mappedSlug = authCfg.trustedHeaderUserMap[headerVal];
      if (mappedSlug) {
        const user = getUserBySlug(mappedSlug);
        if (user && user.status === "active") return user;
      }
    }
  }

  return null;
}

export function requireAuthUser(
  req: Request
): { user: AuthUser; response?: never } | { user?: never; response: NextResponse } {
  const user = authenticateRequest(req);
  if (!user) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Authentication required" },
        { status: 401 }
      ),
    };
  }

  const limit = loadGlobalConfig().auth.apiRateLimitPerMin || 240;
  const rl = checkRateLimit("api", `${user.id}:${getClientIp(req)}`, limit, 60_000);
  if (!rl.allowed) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Too many requests. Please slow down." },
        {
          status: 429,
          headers: { "Retry-After": String(rl.retryAfterSec) },
        }
      ),
    };
  }
  return { user };
}

export function requireAdminUser(
  req: Request
): { user: AuthUser; response?: never } | { user?: never; response: NextResponse } {
  const auth = requireAuthUser(req);
  if (auth.response) return auth;
  if (auth.user.role !== "admin") {
    return {
      response: NextResponse.json(
        { ok: false, error: "Administrator access required" },
        { status: 403 }
      ),
    };
  }
  return auth;
}

export function buildCurrentUserPayload(user: AuthUser): CurrentUserPayload {
  const usage = getTodayRenderUsage(user.id);
  const sys = getSystemSecrets();
  const userSec = getUserSecrets(user.slug);
  return {
    ...user,
    todaySharedRenders: usage.sharedCount,
    todayByokRenders: usage.byokCount,
    hasSharedGeminiKey: Boolean(sys.geminiApiKey?.trim()),
    hasSharedCliProxyKey: Boolean(sys.cliProxyApiKey?.trim()),
    hasByokGeminiKey: Boolean(userSec.geminiApiKey?.trim()),
    hasByokCliProxyKey: Boolean(userSec.cliProxyApiKey?.trim()),
    mediaStoreDriver: loadGlobalConfig().mediaStore.driver,
  };
}

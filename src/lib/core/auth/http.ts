import { isMultiUserInitialized, loadGlobalConfig } from "../config";

/**
 * @module lib/core/auth/http
 * OWNS: Session cookie name/parsing/builders, HTTPS detection, and client IP extraction from proxy headers.
 * COLLABORATORS: `./config`, consumed by `./auth.ts` and auth API routes
 * INVARIANTS & TRAPS: Always keeps `HttpOnly` and `SameSite=Lax`; sets `Secure` when TLS or proxy HTTPS is detected.
 * DEBUG TRIAGE: Cookie dropped on HTTP localhost or HTTPS proxy -> `isSecureRequest()`.
 */

export const SESSION_COOKIE_NAME = "heimdall_session";

export function parseCookieHeader(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const v = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

/** Extracts client IP prioritizing Cloudflare Tunnel's `CF-Connecting-IP` header. */
export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return "127.0.0.1";
}

export function isSecureRequest(req: Request): boolean {
  if (isMultiUserInitialized() && loadGlobalConfig().auth.forceSecureCookies) return true;
  if (process.env.FORCE_SECURE_COOKIES === "1") return true;
  const xfProto = req.headers.get("x-forwarded-proto");
  if (xfProto) {
    const first = xfProto.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function buildSessionCookieHeader(
  token: string,
  req: Request,
  maxAgeSec: number
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.round(maxAgeSec))}`,
  ];
  if (isSecureRequest(req)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookieHeader(req: Request): string {
  return buildSessionCookieHeader("", req, 0);
}

import { NextRequest, NextResponse } from "next/server";
import {
  authenticateCredentials,
  buildCurrentUserPayload,
  buildSessionCookieHeader,
  checkRateLimit,
  createSession,
  getClientIp,
} from "@/lib/core/auth";
import { isMultiUserInitialized, loadGlobalConfig } from "@/lib/core/config";
import { logInfo, logWarn } from "@/lib/observability/logger";

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const maxHits = isMultiUserInitialized()
    ? loadGlobalConfig().auth.loginRateLimitPer15Min || 15
    : 15;
  const rl = checkRateLimit("login", ip, maxHits, 15 * 60 * 1000);
  if (!rl.allowed) {
    logWarn({
      category: "auth.security",
      event: "login.rate_limited",
      ok: false,
      meta: { ip, retryAfterSec: rl.retryAfterSec },
    });
    return NextResponse.json(
      { ok: false, error: "Too many login attempts. Please wait before trying again." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  try {
    const body = await req.json();
    const username = String(body?.username || body?.slug || "").trim();
    const password = String(body?.password || "");

    if (!isMultiUserInitialized()) {
      return NextResponse.json(
        { ok: false, error: "Multi-user authentication is not initialized yet." },
        { status: 400 }
      );
    }

    const user = authenticateCredentials(username, password);
    if (!user) {
      logWarn({
        category: "auth.security",
        event: "login.failed",
        ok: false,
        meta: { ip, username: username.toLowerCase() },
      });
      return NextResponse.json(
        { ok: false, error: "Invalid username or password" },
        { status: 401 }
      );
    }

    const { token, maxAgeSec } = createSession(user.id, req.headers.get("user-agent") || "");
    logInfo({
      category: "auth.security",
      event: "login.success",
      ok: true,
      meta: { ip, userId: user.id, userSlug: user.slug },
    });

    const res = NextResponse.json({
      ok: true,
      user: buildCurrentUserPayload(user),
    });
    res.headers.set("Set-Cookie", buildSessionCookieHeader(token, req, maxAgeSec));
    res.headers.set("Clear-Site-Data", '"cache"');
    return res;
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Login failed" },
      { status: 400 }
    );
  }
}

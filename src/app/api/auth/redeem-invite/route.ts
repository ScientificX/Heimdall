import { NextRequest, NextResponse } from "next/server";
import {
  buildCurrentUserPayload,
  buildSessionCookieHeader,
  checkRateLimit,
  createSession,
  getClientIp,
  redeemInviteCode,
} from "@/lib/core/auth";
import { isMultiUserInitialized, loadGlobalConfig } from "@/lib/core/config";
import { logInfo, logWarn } from "@/lib/observability/logger";
import type { StylePackId } from "@/types";

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const maxHits = isMultiUserInitialized()
    ? loadGlobalConfig().auth.inviteRateLimitPer15Min || 15
    : 15;
  const rl = checkRateLimit("invite_redeem", ip, maxHits, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many invite redemption attempts. Please wait." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  try {
    if (!isMultiUserInitialized()) {
      return NextResponse.json(
        { ok: false, error: "Multi-user authentication is not initialized yet." },
        { status: 400 }
      );
    }
    const body = await req.json();
    const rawCode = String(body?.code || "").trim();
    const slug = String(body?.slug || "").trim().toLowerCase();
    const displayName = String(body?.displayName || slug).trim();
    const password = String(body?.password || "");
    const rawPack = String(body?.stylePack || "menswear");
    const stylePack: StylePackId =
      rawPack === "womenswear" || rawPack === "unisex" ? rawPack : "menswear";
    const loc =
      body?.location && typeof body.location === "object"
        ? {
            city: String(body.location.city || "Dublin, Ireland"),
            lat: Number(body.location.lat ?? 53.3498),
            lon: Number(body.location.lon ?? -6.2603),
            timezone: String(body.location.timezone || "Europe/Dublin"),
          }
        : undefined;

    const user = redeemInviteCode({
      rawCode,
      slug,
      displayName,
      password,
      stylePack,
      location: loc,
      byokGeminiKey: typeof body?.byokGeminiKey === "string" ? body.byokGeminiKey : undefined,
    });

    const { token, maxAgeSec } = createSession(user.id, req.headers.get("user-agent") || "");
    logInfo({
      category: "auth.onboarding",
      event: "invite.redeemed",
      ok: true,
      meta: { ip, newUserId: user.id, newUserSlug: user.slug, stylePack },
    });

    const res = NextResponse.json(
      {
        ok: true,
        user: buildCurrentUserPayload(user),
      },
      { status: 201 }
    );
    res.headers.set("Set-Cookie", buildSessionCookieHeader(token, req, maxAgeSec));
    res.headers.set("Clear-Site-Data", '"cache"');
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invite redemption failed";
    logWarn({
      category: "auth.onboarding",
      event: "invite.redeem_failed",
      ok: false,
      error: msg,
      meta: { ip },
    });
    const status = msg.includes("already") || msg.includes("conflict") ? 409 : 400;
    return NextResponse.json({ ok: false, error: msg }, { status });
  }
}

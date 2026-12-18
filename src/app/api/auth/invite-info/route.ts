import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIp, inspectInviteCode } from "@/lib/core/auth";
import { isMultiUserInitialized, loadGlobalConfig } from "@/lib/core/config";

export async function GET(req: NextRequest) {
  const ip = getClientIp(req);
  const maxHits = isMultiUserInitialized()
    ? loadGlobalConfig().auth.inviteRateLimitPer15Min || 15
    : 15;
  const rl = checkRateLimit("invite_info", ip, maxHits, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many invite checks. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  const code = new URL(req.url).searchParams.get("code") || "";
  const info = inspectInviteCode(code);
  return NextResponse.json({ ok: info.valid, ...info }, { status: info.valid ? 200 : 400 });
}

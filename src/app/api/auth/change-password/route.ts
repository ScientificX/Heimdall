import { NextRequest, NextResponse } from "next/server";
import {
  buildSessionCookieHeader,
  createSession,
  deleteAllSessionsForUser,
  parseCookieHeader,
  requireAuthUser,
  SESSION_COOKIE_NAME,
  updateUserPassword,
  verifyUserPasswordById,
} from "@/lib/core/auth";
import { isMultiUserInitialized } from "@/lib/core/config";
import { logInfo } from "@/lib/observability/logger";
import { runWithTenant } from "@/lib/core/tenant-context";

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    if (!isMultiUserInitialized()) {
      return NextResponse.json(
        { ok: false, error: "Multi-user mode is not initialized." },
        { status: 400 }
      );
    }
    try {
      const body = await req.json();
      const currentPassword = String(body?.currentPassword || "");
      const newPassword = String(body?.newPassword || "");

      if (newPassword.length < 8) {
        return NextResponse.json(
          { ok: false, error: "New password must be at least 8 characters." },
          { status: 400 }
        );
      }

      if (!verifyUserPasswordById(auth.user.id, currentPassword)) {
        return NextResponse.json(
          { ok: false, error: "Current password is incorrect." },
          { status: 403 }
        );
      }

      const hadSessionCookie = Boolean(
        parseCookieHeader(req.headers.get("cookie"), SESSION_COOKIE_NAME)
      );
      updateUserPassword(auth.user.id, newPassword);
      deleteAllSessionsForUser(auth.user.id);
      logInfo({
        category: "auth.security",
        event: "password.changed",
        ok: true,
      });

      const res = NextResponse.json({ ok: true });
      if (hadSessionCookie) {
        const { token, maxAgeSec } = createSession(
          auth.user.id,
          req.headers.get("user-agent") || ""
        );
        res.headers.set("Set-Cookie", buildSessionCookieHeader(token, req, maxAgeSec));
      }
      return res;
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Password change failed" },
        { status: 400 }
      );
    }
  });
}

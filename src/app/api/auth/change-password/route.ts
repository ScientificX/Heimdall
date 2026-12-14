import { NextRequest, NextResponse } from "next/server";
import {
  authenticateCredentials,
  requireAuthUser,
  updateUserPassword,
} from "@/lib/auth";
import { isMultiUserInitialized } from "@/lib/config";
import { logInfo } from "@/lib/logger";
import { runWithTenant } from "@/lib/tenant-context";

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

      const verified = authenticateCredentials(auth.user.slug, currentPassword);
      if (!verified) {
        return NextResponse.json(
          { ok: false, error: "Current password is incorrect." },
          { status: 403 }
        );
      }

      updateUserPassword(auth.user.id, newPassword);
      logInfo({
        category: "auth.security",
        event: "password.changed",
        ok: true,
      });
      return NextResponse.json({ ok: true });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Password change failed" },
        { status: 400 }
      );
    }
  });
}

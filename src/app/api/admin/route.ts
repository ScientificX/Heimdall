import { NextRequest, NextResponse } from "next/server";
import {
  createInvite,
  deleteAllSessionsForUser,
  getTenantStorageStats,
  getTodayRenderUsage,
  listAllUsers,
  listInvites,
  requireAdminUser,
  revokeInvite,
  updateUserAdminFields,
  updateUserPassword,
} from "@/lib/auth";
import {
  getUserSecrets,
  loadConfig,
  loadGlobalConfig,
  saveGlobalConfig,
} from "@/lib/config";
import { getAllGarments, getAllLookbooks } from "@/lib/db";
import { logInfo } from "@/lib/logger";
import { getMediaStore, resetMediaStoreForTests } from "@/lib/media-store";
import { runWithTenant } from "@/lib/tenant-context";

export async function GET(req: NextRequest) {
  const auth = requireAdminUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const users = listAllUsers().map((u) => {
      const usage = getTodayRenderUsage(u.id);
      const storage = getTenantStorageStats(u.slug);
      const userCfg = loadConfig(u.slug);
      const userSec = getUserSecrets(u.slug);
      let garmentsCount = 0;
      let lookbooksCount = 0;
      if (storage.wardrobeDbExists) {
        const counts = runWithTenant(u, () => ({
          garmentsCount: getAllGarments().length,
          lookbooksCount: getAllLookbooks().length,
        }));
        garmentsCount = counts.garmentsCount;
        lookbooksCount = counts.lookbooksCount;
      }
      return {
        ...u,
        stylePack: userCfg.userProfile.stylePack,
        city: userCfg.location.city,
        todaySharedRenders: usage.sharedCount,
        todayByokRenders: usage.byokCount,
        hasByokGeminiKey: Boolean(userSec.geminiApiKey?.trim()),
        hasByokCliProxyKey: Boolean(userSec.cliProxyApiKey?.trim()),
        garmentsCount,
        lookbooksCount,
        dirBytes: storage.dirBytes,
      };
    });

    const invites = listInvites();
    const globalConfig = loadGlobalConfig();
    let mediaCacheStats = { entries: 0, bytes: 0, maxBytes: 128 * 1024 * 1024 };
    let activeDriver = globalConfig.mediaStore.driver;
    try {
      const store = getMediaStore();
      mediaCacheStats = store.getCacheStats();
      activeDriver = store.driver;
    } catch {
      // ignore if R2 creds not configured yet
    }

    return NextResponse.json({
      ok: true,
      users,
      invites,
      mediaStore: {
        driver: activeDriver,
        r2Bucket: globalConfig.mediaStore.r2Bucket,
        ramCache: mediaCacheStats,
      },
      globalConfig,
    });
  });
}

export async function POST(req: NextRequest) {
  const auth = requireAdminUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    try {
      const body = await req.json();
      const action = String(body?.action || "");

      if (action === "create_invite") {
        const { invite, rawCode } = createInvite({
          createdBy: auth.user.id,
          label: typeof body.label === "string" ? body.label : "",
          dailyRenderQuota:
            typeof body.dailyRenderQuota === "number" ? body.dailyRenderQuota : 5,
          expiresHours: typeof body.expiresHours === "number" ? body.expiresHours : 72,
        });
        logInfo({
          category: "admin.governance",
          event: "invite.created",
          ok: true,
          meta: { inviteId: invite.id, quota: invite.dailyRenderQuota },
        });
        return NextResponse.json({
          ok: true,
          invite,
          rawCode,
          invitePath: `/invite/${rawCode}`,
        });
      }

      if (action === "revoke_invite") {
        const revoked = revokeInvite(String(body.inviteId || ""));
        logInfo({
          category: "admin.governance",
          event: "invite.revoked",
          ok: revoked,
          meta: { inviteId: body.inviteId },
        });
        return NextResponse.json({ ok: revoked });
      }

      if (action === "update_user") {
        const userId = String(body.userId || "");
        if (!userId) {
          return NextResponse.json({ ok: false, error: "userId is required" }, { status: 400 });
        }
        if (userId === auth.user.id && body.status === "disabled") {
          return NextResponse.json(
            { ok: false, error: "Cannot disable your own active admin account" },
            { status: 400 }
          );
        }
        if (userId === auth.user.id && body.role === "member") {
          return NextResponse.json(
            { ok: false, error: "Cannot demote your own admin role" },
            { status: 400 }
          );
        }
        const updated = updateUserAdminFields(userId, {
          dailyRenderQuota:
            typeof body.dailyRenderQuota === "number" ? body.dailyRenderQuota : undefined,
          status:
            body.status === "active" || body.status === "disabled" ? body.status : undefined,
          role: body.role === "admin" || body.role === "member" ? body.role : undefined,
          displayName: typeof body.displayName === "string" ? body.displayName : undefined,
        });
        if (!updated) {
          return NextResponse.json({ ok: false, error: "User not found" }, { status: 404 });
        }
        logInfo({
          category: "admin.governance",
          event: "user.updated",
          ok: true,
          meta: { targetUserId: userId, role: updated.role, status: updated.status },
        });
        return NextResponse.json({ ok: true, user: updated });
      }

      if (action === "reset_user_password") {
        const userId = String(body.userId || "");
        const newPassword = String(body.newPassword || "");
        if (!userId || newPassword.length < 8) {
          return NextResponse.json(
            { ok: false, error: "userId and password (>= 8 chars) required" },
            { status: 400 }
          );
        }
        updateUserPassword(userId, newPassword);
        deleteAllSessionsForUser(userId);
        logInfo({
          category: "admin.governance",
          event: "user.password_reset",
          ok: true,
          meta: { targetUserId: userId },
        });
        return NextResponse.json({ ok: true });
      }

      if (action === "update_global_media_store") {
        const current = loadGlobalConfig();
        const driver = body.driver === "local" ? "local" : "r2";
        const updated = saveGlobalConfig({
          mediaStore: {
            ...current.mediaStore,
            driver,
          },
        });
        resetMediaStoreForTests();
        logInfo({
          category: "admin.governance",
          event: "media_store.updated",
          ok: true,
          meta: { driver },
        });
        return NextResponse.json({ ok: true, globalConfig: updated });
      }

      return NextResponse.json({ ok: false, error: "Unknown admin action" }, { status: 400 });
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Admin action failed" },
        { status: 400 }
      );
    }
  });
}

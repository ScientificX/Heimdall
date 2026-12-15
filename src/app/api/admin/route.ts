import { NextRequest, NextResponse } from "next/server";
import { getAntigravityBridgeStatus } from "@/lib/antigravity-bridge";
import {
  createInvite,
  deleteAllSessionsForUser,
  getTenantStorageStats,
  getTodayRenderUsage,
  getUserById,
  listAllUsers,
  listInvites,
  requireAdminUser,
  revokeInvite,
  updateUserAdminFields,
  updateUserPassword,
} from "@/lib/auth";
import { getBakeQueue } from "@/lib/bake-queue";
import {
  getSystemSecrets,
  getUserSecrets,
  hasOpenSearchSecret,
  loadConfig,
  loadGlobalConfig,
  saveGlobalConfig,
  saveSystemSecretField,
} from "@/lib/config";
import { getAllGarments, getAllLookbooks } from "@/lib/db";
import { logInfo } from "@/lib/logger";
import { probeImageGateway } from "@/lib/lookbook-gen";
import { getMediaStore, resetMediaStoreForTests } from "@/lib/media-store";
import { getOpenSearchSinkStats } from "@/lib/opensearch-sink";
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
    const sysSecrets = getSystemSecrets();
    const antigravityBridge = await getAntigravityBridgeStatus();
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
      hasSharedGeminiKey: Boolean(sysSecrets.geminiApiKey?.trim()),
      hasSharedCliProxyKey: Boolean(sysSecrets.cliProxyApiKey?.trim()),
      hasOpenSearchSecret: hasOpenSearchSecret(),
      openSearchSinkStats: getOpenSearchSinkStats(),
      antigravityBridge,
      bakeQueueCount: getBakeQueue().length,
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
        if (!getUserById(userId)) {
          return NextResponse.json({ ok: false, error: "User not found" }, { status: 404 });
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

      if (action === "update_global_policies") {
        const current = loadGlobalConfig();
        const incoming = (body.policies || {}) as Record<string, unknown>;
        const nextPolicies = {
          ...current.policies,
          ...(typeof incoming.allowLiveLookbookGeneration === "boolean"
            ? { allowLiveLookbookGeneration: incoming.allowLiveLookbookGeneration }
            : {}),
          ...(typeof incoming.allowUserByok === "boolean"
            ? { allowUserByok: incoming.allowUserByok }
            : {}),
          ...(typeof incoming.allowUserModelSelection === "boolean"
            ? { allowUserModelSelection: incoming.allowUserModelSelection }
            : {}),
          ...(Array.isArray(incoming.allowedSharedModels)
            ? {
                allowedSharedModels: incoming.allowedSharedModels
                  .map((m) => String(m).trim())
                  .filter(Boolean),
              }
            : {}),
          ...(typeof incoming.allowNightlyPreRender === "boolean"
            ? { allowNightlyPreRender: incoming.allowNightlyPreRender }
            : {}),
          ...(typeof incoming.allowCalendarAutoOccasion === "boolean"
            ? { allowCalendarAutoOccasion: incoming.allowCalendarAutoOccasion }
            : {}),
          ...(typeof incoming.allowMorningPushBriefing === "boolean"
            ? { allowMorningPushBriefing: incoming.allowMorningPushBriefing }
            : {}),
        };
        const updated = saveGlobalConfig({ policies: nextPolicies });
        logInfo({
          category: "admin.governance",
          event: "policies.updated",
          ok: true,
          meta: { keys: Object.keys(incoming) },
        });
        return NextResponse.json({ ok: true, globalConfig: updated });
      }

      if (action === "update_global_image_gen") {
        const current = loadGlobalConfig();
        const incomingImg = (body.imageGen || {}) as Record<string, unknown>;
        const incomingVlmModel =
          typeof body.vlmModel === "string" ? body.vlmModel.trim() : "";
        const updated = saveGlobalConfig({
          ...(incomingVlmModel
            ? {
                enrichment: {
                  ...current.enrichment,
                  vlmModel: incomingVlmModel,
                },
              }
            : {}),
          integrations: {
            ...current.integrations,
            ...(typeof body.dailyAutoRenderCapDefault === "number"
              ? { dailyAutoRenderCapDefault: body.dailyAutoRenderCapDefault }
              : {}),
            imageGen: {
              ...current.integrations.imageGen,
              ...(incomingImg.provider === "gemini_direct" ||
              incomingImg.provider === "cli_proxy_api"
                ? { provider: incomingImg.provider }
                : {}),
              ...(typeof incomingImg.baseUrl === "string"
                ? { baseUrl: incomingImg.baseUrl.trim() }
                : {}),
              ...(incomingImg.protocol === "gemini_v1beta" ||
              incomingImg.protocol === "openai_chat"
                ? { protocol: incomingImg.protocol }
                : {}),
              ...(typeof incomingImg.model === "string" && incomingImg.model.trim()
                ? { model: incomingImg.model.trim() }
                : {}),
              ...(typeof incomingImg.aspectRatio === "string" && incomingImg.aspectRatio.trim()
                ? { aspectRatio: incomingImg.aspectRatio.trim() }
                : {}),
              ...(typeof incomingImg.timeoutMs === "number"
                ? { timeoutMs: incomingImg.timeoutMs }
                : {}),
            },
          },
        });
        logInfo({
          category: "admin.governance",
          event: "global_image_gen.updated",
          ok: true,
          meta: {
            provider: updated.integrations.imageGen.provider,
            model: updated.integrations.imageGen.model,
          },
        });
        return NextResponse.json({ ok: true, globalConfig: updated });
      }

      if (action === "save_shared_api_key") {
        const keyType = body.keyType === "cli_proxy" ? "cli_proxy" : "gemini";
        const val = String(body.apiKey || "");
        saveSystemSecretField(keyType === "cli_proxy" ? "cliProxyApiKey" : "geminiApiKey", val);
        logInfo({
          category: "admin.governance",
          event: "secrets.shared_api_key_updated",
          ok: true,
          meta: { keyType, operation: val.trim() ? "set" : "cleared" },
        });
        return NextResponse.json({ ok: true });
      }

      if (action === "probe_shared_gateway") {
        const probe = await probeImageGateway(body.override, undefined, { useGlobalConfig: true });
        return NextResponse.json({ ...probe });
      }

      if (action === "update_global_logging") {
        const current = loadGlobalConfig();
        const incoming = (body.logging || {}) as Record<string, unknown>;
        const updated = saveGlobalConfig({
          logging: {
            ...current.logging,
            ...(incoming as Partial<typeof current.logging>),
            opensearch: {
              ...current.logging.opensearch,
              ...((incoming.opensearch as Partial<typeof current.logging.opensearch>) || {}),
            },
          },
        });
        logInfo({
          category: "admin.governance",
          event: "global_logging.updated",
          ok: true,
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

import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { validateInjectionPattern } from "@/lib/antigravity/security";
import { getAntigravityBridgeStatus } from "@/lib/antigravity/bridge";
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
} from "@/lib/core/auth";
import { getBakeQueue } from "@/lib/lookbook/bake-queue";
import {
  DEFAULT_ANTIGRAVITY_SECURITY,
  getSystemSecrets,
  getUserDataDir,
  getUserSecrets,
  hasOpenSearchSecret,
  loadConfig,
  loadGlobalConfig,
  saveGlobalConfig,
  saveSystemSecretField,
} from "@/lib/core/config";
import { nowMonotonicMs, statMtimeOrNull } from "@/lib/core/stat-cache";
import { getGarmentCount, getLookbookCount } from "@/lib/db";
import { logInfo } from "@/lib/observability/logger";
import { probeImageGateway } from "@/lib/lookbook/generator";
import { getMediaStore, resetMediaStoreForTests } from "@/lib/core/media-store";
import { getOpenSearchSinkStats } from "@/lib/observability/opensearch-sink";
import { runWithTenant } from "@/lib/core/tenant-context";

const TENANT_STORAGE_CACHE_GLOBAL = "__heimdallTenantStorageCache";
const TENANT_STORAGE_TTL_MS = 60_000;

interface TenantStorageCacheEntry {
  stats: { dirBytes: number; wardrobeDbExists: boolean };
  checkedAtMs: number;
}

function getCachedTenantStorageStats(slug: string): {
  dirBytes: number;
  wardrobeDbExists: boolean;
} {
  const g = globalThis as unknown as Record<
    string,
    Map<string, TenantStorageCacheEntry> | undefined
  >;
  if (!g[TENANT_STORAGE_CACHE_GLOBAL]) {
    g[TENANT_STORAGE_CACHE_GLOBAL] = new Map();
  }
  const cache = g[TENANT_STORAGE_CACHE_GLOBAL]!;
  const userDir = getUserDataDir(slug);
  const now = nowMonotonicMs();
  const hit = cache.get(userDir);
  if (hit && now - hit.checkedAtMs < TENANT_STORAGE_TTL_MS) {
    if (hit.stats.wardrobeDbExists) {
      return hit.stats;
    }
    if (statMtimeOrNull(path.join(userDir, "wardrobe.db")) === null) {
      return hit.stats;
    }
  }
  const stats = getTenantStorageStats(slug);
  cache.set(userDir, { stats, checkedAtMs: now });
  return stats;
}

export async function GET(req: NextRequest) {
  const auth = requireAdminUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const users = listAllUsers().map((u) => {
      const usage = getTodayRenderUsage(u.id);
      const storage = getCachedTenantStorageStats(u.slug);
      const userCfg = loadConfig(u.slug);
      const userSec = getUserSecrets(u.slug);
      let garmentsCount = 0;
      let lookbooksCount = 0;
      if (storage.wardrobeDbExists) {
        const counts = runWithTenant(u, () => ({
          garmentsCount: getGarmentCount(),
          lookbooksCount: getLookbookCount(),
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
        const incomingDirectMode =
          body.directImgenMode === "auto" ||
          body.directImgenMode === "live_gateway" ||
          body.directImgenMode === "antigravity_direct"
            ? body.directImgenMode
            : undefined;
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
            ...(incomingDirectMode ? { directImgenMode: incomingDirectMode } : {}),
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
            directImgenMode: updated.integrations.directImgenMode,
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

      if (action === "update_antigravity_security") {
        const current = loadGlobalConfig();
        if (body.resetDefaults === true) {
          const resetCfg = {
            ...DEFAULT_ANTIGRAVITY_SECURITY,
            injectionPatterns: [...DEFAULT_ANTIGRAVITY_SECURITY.injectionPatterns],
          };
          const updated = saveGlobalConfig({
            integrations: {
              ...current.integrations,
              antigravitySecurity: resetCfg,
            },
          });
          logInfo({
            category: "admin.governance",
            event: "antigravity_security.updated",
            ok: true,
            meta: { resetDefaults: true },
          });
          return NextResponse.json({ ok: true, globalConfig: updated });
        }

        const incoming = body.antigravitySecurity;
        if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
          return NextResponse.json(
            { ok: false, error: "antigravitySecurity object is required" },
            { status: 400 }
          );
        }
        const raw = incoming as Record<string, unknown>;
        const nextSec = {
          ...current.integrations.antigravitySecurity,
          injectionPatterns: [...current.integrations.antigravitySecurity.injectionPatterns],
        };

        if (raw.enabled !== undefined) {
          if (typeof raw.enabled !== "boolean") {
            return NextResponse.json({ ok: false, error: "enabled must be a boolean" }, { status: 400 });
          }
          nextSec.enabled = raw.enabled;
        }
        if (raw.stripControlChars !== undefined) {
          if (typeof raw.stripControlChars !== "boolean") {
            return NextResponse.json(
              { ok: false, error: "stripControlChars must be a boolean" },
              { status: 400 }
            );
          }
          nextSec.stripControlChars = raw.stripControlChars;
        }
        if (raw.enableInjectionGuard !== undefined) {
          if (typeof raw.enableInjectionGuard !== "boolean") {
            return NextResponse.json(
              { ok: false, error: "enableInjectionGuard must be a boolean" },
              { status: 400 }
            );
          }
          nextSec.enableInjectionGuard = raw.enableInjectionGuard;
        }
        if (raw.stripPunctuationChars !== undefined) {
          if (typeof raw.stripPunctuationChars !== "string") {
            return NextResponse.json(
              { ok: false, error: "stripPunctuationChars must be a string" },
              { status: 400 }
            );
          }
          if (raw.stripPunctuationChars.length > 64) {
            return NextResponse.json(
              { ok: false, error: "stripPunctuationChars cannot exceed 64 characters" },
              { status: 400 }
            );
          }
          nextSec.stripPunctuationChars = raw.stripPunctuationChars;
        }
        if (raw.maxTitleLength !== undefined) {
          if (
            typeof raw.maxTitleLength !== "number" ||
            !Number.isInteger(raw.maxTitleLength) ||
            raw.maxTitleLength < 32 ||
            raw.maxTitleLength > 500
          ) {
            return NextResponse.json(
              { ok: false, error: "maxTitleLength must be an integer between 32 and 500" },
              { status: 400 }
            );
          }
          nextSec.maxTitleLength = raw.maxTitleLength;
        }
        if (raw.maxPromptLength !== undefined) {
          if (
            typeof raw.maxPromptLength !== "number" ||
            !Number.isInteger(raw.maxPromptLength) ||
            raw.maxPromptLength < 120 ||
            raw.maxPromptLength > 4000
          ) {
            return NextResponse.json(
              { ok: false, error: "maxPromptLength must be an integer between 120 and 4000" },
              { status: 400 }
            );
          }
          nextSec.maxPromptLength = raw.maxPromptLength;
        }
        if (raw.injectionAction !== undefined) {
          if (
            raw.injectionAction !== "strip_matches" &&
            raw.injectionAction !== "fallback_slots" &&
            raw.injectionAction !== "reject"
          ) {
            return NextResponse.json(
              {
                ok: false,
                error: "injectionAction must be strip_matches, fallback_slots, or reject",
              },
              { status: 400 }
            );
          }
          nextSec.injectionAction = raw.injectionAction;
        }
        if (raw.injectionPatterns !== undefined) {
          if (!Array.isArray(raw.injectionPatterns)) {
            return NextResponse.json(
              { ok: false, error: "injectionPatterns must be an array" },
              { status: 400 }
            );
          }
          const cleaned = raw.injectionPatterns.map((p) => String(p).trim()).filter(Boolean);
          if (cleaned.length > 25) {
            return NextResponse.json(
              { ok: false, error: "injectionPatterns cannot exceed 25 patterns" },
              { status: 400 }
            );
          }
          for (const pat of cleaned) {
            const check = validateInjectionPattern(pat);
            if (!check.ok) {
              return NextResponse.json(
                { ok: false, error: `Invalid regex pattern "${pat}": ${check.error}` },
                { status: 400 }
              );
            }
          }
          nextSec.injectionPatterns = cleaned;
        }

        const updated = saveGlobalConfig({
          integrations: {
            ...current.integrations,
            antigravitySecurity: nextSec,
          },
        });
        logInfo({
          category: "admin.governance",
          event: "antigravity_security.updated",
          ok: true,
          meta: {
            enabled: updated.integrations.antigravitySecurity.enabled,
            injectionAction: updated.integrations.antigravitySecurity.injectionAction,
            patternCount: updated.integrations.antigravitySecurity.injectionPatterns.length,
          },
        });
        return NextResponse.json({ ok: true, globalConfig: updated });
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

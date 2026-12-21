import type {
  AntigravityBridgeStatus,
  AuthUser,
  DirectImgenMode,
  GlobalConfig,
  GlobalFeaturePolicyConfig,
  ImageGenProvider,
  MediaStoreDriver,
  OpenSearchSinkStats,
  StylePackId,
} from "@/types";

/**
 * @module components/admin/admin-types
 *
 * OWNS:
 *   Shared client view-model contracts and formatting helpers for the `/admin`
 *   instance governance console and its extracted tab panels.
 *
 * COLLABORATORS:
 *   - Upstream: `@/types` domain types returned by `/api/admin`
 *   - Siblings: consumed by `src/app/admin/page.tsx` and `Admin*Panel.tsx`
 *
 * INVARIANTS & TRAPS:
 *   - Pure types + `formatMb()` only — zero React or runtime side effects.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Payload shape mismatch after changing `/api/admin` -> `AdminPayload` / `AdminUserRow`
 */

export interface AdminUserRow extends AuthUser {
  createdAt: string;
  stylePack: StylePackId;
  city: string;
  todaySharedRenders: number;
  todayByokRenders: number;
  hasByokGeminiKey: boolean;
  hasByokCliProxyKey: boolean;
  garmentsCount: number;
  lookbooksCount: number;
  dirBytes: number;
}

export interface AdminInviteRow {
  id: string;
  label: string;
  createdBy: string;
  dailyRenderQuota: number;
  expiresAt: string;
  redeemedBy: string | null;
  redeemedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AdminPayload {
  ok: boolean;
  users: AdminUserRow[];
  invites: AdminInviteRow[];
  mediaStore: {
    driver: MediaStoreDriver;
    r2Bucket: string;
    ramCache: {
      entries: number;
      bytes: number;
      maxBytes: number;
    };
  };
  globalConfig: GlobalConfig;
  hasSharedGeminiKey: boolean;
  hasSharedCliProxyKey: boolean;
  hasOpenSearchSecret: boolean;
  openSearchSinkStats?: OpenSearchSinkStats;
  antigravityBridge: AntigravityBridgeStatus;
  bakeQueueCount: number;
}

export interface GatewayProbeResult {
  ok: boolean;
  provider: ImageGenProvider;
  endpoint: string;
  latencyMs: number;
  models: string[];
  imageModels: string[];
  warning?: string;
  error?: string;
}

export type AdminTab = "users" | "gateway" | "observability" | "jobs";

export type RunAdminActionFn = (
  payload: Record<string, unknown>,
  busyKey: string
) => Promise<Record<string, any> | null>;

export type EmitAdminNoticeFn = (msg: string, category?: string) => void;

export type PatchPolicyFn = (
  patch: Partial<GlobalFeaturePolicyConfig>,
  noticeMsg?: string
) => Promise<void>;

export type PatchGlobalImageGenFn = (
  patch: Partial<GlobalConfig["integrations"]["imageGen"]>,
  defaultCap?: number,
  noticeMsg?: string,
  directImgenMode?: DirectImgenMode
) => Promise<void>;

export function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

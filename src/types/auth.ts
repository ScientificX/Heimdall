import type { MediaStoreDriver } from "./config";

export type UserRole = "admin" | "member";

export type UserStatus = "active" | "disabled";

export interface AuthUser {
  id: string;
  slug: string;
  displayName: string;
  role: UserRole;
  dailyRenderQuota: number;
  status: UserStatus;
}

export interface CurrentUserPayload extends AuthUser {
  todaySharedRenders: number;
  todayByokRenders: number;
  hasSharedGeminiKey: boolean;
  hasSharedCliProxyKey: boolean;
  hasByokGeminiKey: boolean;
  hasByokCliProxyKey: boolean;
  mediaStoreDriver: MediaStoreDriver;
}

import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthUser } from "../../types";

/**
 * @module lib/core/tenant-context
 * OWNS: `AsyncLocalStorage<AuthUser>` tenant binding stored on `globalThis.__heimdallTenantAls`.
 * COLLABORATORS: `../../types`; read by `./config.ts`, `../db/pool.ts`, `../jobs/queue/worker-loop.ts`
 * INVARIANTS & TRAPS: Returns `null` outside `runWithTenant()` so callers fail closed instead of leaking tenants.
 * DEBUG TRIAGE: `Tenant context required` error -> ensure route/handler wraps work in `runWithTenant(user, ...)`.
 */

const ALS_GLOBAL_KEY = "__heimdallTenantAls";

function getTenantAls(): AsyncLocalStorage<AuthUser> {
  const g = globalThis as unknown as Record<string, AsyncLocalStorage<AuthUser> | undefined>;
  if (!g[ALS_GLOBAL_KEY]) {
    g[ALS_GLOBAL_KEY] = new AsyncLocalStorage<AuthUser>();
  }
  return g[ALS_GLOBAL_KEY]!;
}

/** Runs `fn` with `user` bound as the active tenant for all synchronous & async descendants. */
export function runWithTenant<T>(user: AuthUser, fn: () => T): T {
  return getTenantAls().run(user, fn);
}

/** Returns the active tenant in the current AsyncLocalStorage context, or null if unbound. */
export function getCurrentTenant(): AuthUser | null {
  return getTenantAls().getStore() ?? null;
}

/** Returns the active tenant or throws if executed without an authenticated tenant context. */
export function requireCurrentTenant(): AuthUser {
  const tenant = getCurrentTenant();
  if (!tenant) {
    throw new Error("Active tenant context is required");
  }
  return tenant;
}

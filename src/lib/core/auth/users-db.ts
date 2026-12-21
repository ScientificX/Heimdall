import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashPassword, verifyPassword } from "./crypto";
import {
  getSystemDir,
  getUserDataDir,
  isMultiUserInitialized,
  validateUserSlug,
} from "../config";
import { invalidateMultiUserInitCache, markMultiUserInitialized } from "../stat-cache";
import type { AuthUser, UserRole, UserStatus } from "../../../types";

/**
 * @module lib/core/auth/users-db
 *
 * OWNS:
 *   `system/users.db` SQLite WAL connection singleton, DDL schema (users,
 *   sessions, invites, render_usage, render_credit_reservations,
 *   nightly_scheduler_state), user CRUD, password checks, and storage stats.
 *
 * COLLABORATORS:
 *   - Upstream: `./config`, `./auth-crypto`
 *   - Siblings: imported by `./sessions-and-ratelimit`, `./invites`, `./render-credits`, `./auth`
 *
 * INVARIANTS & TRAPS:
 *   - Connection is stored on `globalThis.__heimdallUsersDbConn` and cleaned up by `closeUsersDb()` in `tests/helpers/env.ts`.
 *   - `updateUserAdminFields()` inlines session revocation (`DELETE FROM sessions`) so this file never imports `./sessions-and-ratelimit`.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Login rejects valid user after disable -> `authenticateCredentials()` / `status === 'active'`
 *   - Display name shadows another slug -> `assertDisplayNameDoesNotShadowSlug()`
 */

export const RESERVED_SLUGS = new Set([
  "__legacy__",
  "system",
  "admin",
  "login",
  "invite",
  "api",
  "cache",
  "root",
]);

const USERS_DB_GLOBAL = "__heimdallUsersDbConn";

function getUsersDbPath(): string {
  return path.join(getSystemDir(), "users.db");
}

export function closeUsersDb(): void {
  const g = globalThis as unknown as Record<
    string,
    { path: string; db: DatabaseSync } | undefined
  >;
  if (g[USERS_DB_GLOBAL]) {
    try {
      g[USERS_DB_GLOBAL]!.db.close();
    } catch {
      // ignore close error
    }
    delete g[USERS_DB_GLOBAL];
  }
  invalidateMultiUserInitCache();
}

export function getUsersDb(): DatabaseSync {
  const dbPath = getUsersDbPath();
  const g = globalThis as unknown as Record<
    string,
    { path: string; db: DatabaseSync } | undefined
  >;
  const existing = g[USERS_DB_GLOBAL];
  if (existing && existing.path === dbPath) {
    return existing.db;
  }
  if (existing) {
    try {
      existing.db.close();
    } catch {
      // ignore
    }
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      daily_render_quota INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT UNIQUE NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      daily_render_quota INTEGER NOT NULL DEFAULT 5,
      expires_at TEXT NOT NULL,
      redeemed_by TEXT,
      redeemed_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS render_usage (
      user_id TEXT NOT NULL,
      usage_date TEXT NOT NULL,
      shared_count INTEGER NOT NULL DEFAULT 0,
      byok_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, usage_date)
    );

    CREATE TABLE IF NOT EXISTS render_credit_reservations (
      reservation_key TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL,
      user_slug       TEXT NOT NULL,
      job_id          TEXT NOT NULL,
      triplet_index   INTEGER,
      source          TEXT NOT NULL CHECK (source IN ('shared', 'byok')),
      usage_date      TEXT NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'refunded')),
      created_at_ms   INTEGER NOT NULL,
      updated_at_ms   INTEGER NOT NULL,
      resolved_at_ms  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_rcr_status ON render_credit_reservations(status, updated_at_ms);
    CREATE INDEX IF NOT EXISTS idx_rcr_job    ON render_credit_reservations(job_id);

    CREATE TABLE IF NOT EXISTS nightly_scheduler_state (
      user_id            TEXT PRIMARY KEY,
      last_run_date      TEXT,
      last_run_at        TEXT,
      last_trace_id      TEXT,
      last_outcome       TEXT,
      last_dispatched    INTEGER NOT NULL DEFAULT 0,
      last_outcomes_json TEXT NOT NULL DEFAULT '[]',
      updated_at         TEXT NOT NULL
    );
  `);
  g[USERS_DB_GLOBAL] = { path: dbPath, db };
  markMultiUserInitialized(dbPath);
  return db;
}

export function rowToAuthUser(r: Record<string, unknown>): AuthUser {
  return {
    id: String(r.id),
    slug: String(r.slug),
    displayName: String(r.display_name),
    role: (r.role === "admin" ? "admin" : "member") as UserRole,
    dailyRenderQuota: Number(r.daily_render_quota ?? 5),
    status: (r.status === "disabled" ? "disabled" : "active") as UserStatus,
  };
}

export function getUserById(userId: string): AuthUser | null {
  if (!isMultiUserInitialized()) return null;
  const db = getUsersDb();
  const row = db
    .prepare("SELECT id, slug, display_name, role, daily_render_quota, status FROM users WHERE id = ?")
    .get(userId) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function getUserBySlug(slug: string): AuthUser | null {
  if (!isMultiUserInitialized()) return null;
  const clean = String(slug || "").trim().toLowerCase();
  if (!clean) return null;
  const db = getUsersDb();
  const row = db
    .prepare("SELECT id, slug, display_name, role, daily_render_quota, status FROM users WHERE slug = ?")
    .get(clean) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function listAllUsers(): Array<AuthUser & { createdAt: string }> {
  const db = getUsersDb();
  const rows = db
    .prepare("SELECT id, slug, display_name, role, daily_render_quota, status, created_at FROM users ORDER BY created_at ASC")
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    ...rowToAuthUser(r),
    createdAt: String(r.created_at),
  }));
}

export function assertDisplayNameDoesNotShadowSlug(
  db: DatabaseSync,
  displayName: string,
  excludeUserId?: string
): void {
  const lower = displayName.trim().toLowerCase();
  if (!lower) return;
  const conflict = excludeUserId
    ? (db.prepare("SELECT id FROM users WHERE slug = ? AND id != ? LIMIT 1").get(lower, excludeUserId) as { id: string } | undefined)
    : (db.prepare("SELECT id FROM users WHERE slug = ? LIMIT 1").get(lower) as { id: string } | undefined);
  if (conflict) {
    throw new Error(`Display name '${displayName.trim()}' conflicts with an existing username`);
  }
}

export function createUser(opts: {
  id?: string;
  slug: string;
  displayName: string;
  password: string;
  role?: UserRole;
  dailyRenderQuota?: number;
}): AuthUser {
  const cleanSlug = validateUserSlug(opts.slug);
  if (RESERVED_SLUGS.has(cleanSlug)) {
    throw new Error(`Username '${cleanSlug}' is reserved`);
  }
  const displayName = String(opts.displayName || cleanSlug).trim().slice(0, 64);
  if (!displayName) throw new Error("Display name is required");
  if (!opts.password || opts.password.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }

  const db = getUsersDb();
  const id = opts.id || `usr_${crypto.randomBytes(6).toString("hex")}`;
  const role: UserRole = opts.role === "admin" ? "admin" : "member";
  const rawQuota = opts.dailyRenderQuota ?? 5;
  const quota = Number.isFinite(rawQuota) ? Math.max(0, Math.min(500, Math.round(rawQuota))) : 5;
  const now = new Date().toISOString();
  const passwordHash = hashPassword(opts.password);
  if (displayName.toLowerCase() !== cleanSlug) {
    assertDisplayNameDoesNotShadowSlug(db, displayName);
  }

  db.prepare(
    `INSERT INTO users (id, slug, display_name, password_hash, role, daily_render_quota, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
  ).run(id, cleanSlug, displayName, passwordHash, role, quota, now);

  return {
    id,
    slug: cleanSlug,
    displayName,
    role,
    dailyRenderQuota: quota,
    status: "active",
  };
}

export function updateUserPassword(userId: string, newPassword: string): void {
  if (!newPassword || newPassword.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  const db = getUsersDb();
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(newPassword), userId);
}

export function updateUserAdminFields(
  userId: string,
  patch: {
    dailyRenderQuota?: number;
    status?: UserStatus;
    role?: UserRole;
    displayName?: string;
  }
): AuthUser | null {
  const db = getUsersDb();
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (patch.dailyRenderQuota !== undefined && Number.isFinite(patch.dailyRenderQuota)) {
    sets.push("daily_render_quota = ?");
    vals.push(Math.max(0, Math.min(500, Math.round(patch.dailyRenderQuota))));
  }
  if (patch.status === "active" || patch.status === "disabled") {
    sets.push("status = ?");
    vals.push(patch.status);
  }
  if (patch.role === "admin" || patch.role === "member") {
    sets.push("role = ?");
    vals.push(patch.role);
  }
  if (patch.displayName !== undefined && patch.displayName.trim()) {
    const nextDisplayName = patch.displayName.trim().slice(0, 64);
    assertDisplayNameDoesNotShadowSlug(db, nextDisplayName, userId);
    sets.push("display_name = ?");
    vals.push(nextDisplayName);
  }
  if (sets.length > 0) {
    vals.push(userId);
    db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }
  if (patch.status === "disabled" && isMultiUserInitialized()) {
    // Inline delete keeps users-db independent of ./sessions-and-ratelimit.
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }
  return getUserById(userId);
}

export function authenticateCredentials(slugOrName: string, password: string): AuthUser | null {
  if (!isMultiUserInitialized()) return null;
  const clean = String(slugOrName || "").trim().toLowerCase();
  if (!clean || !password) return null;
  const db = getUsersDb();
  let row = db
    .prepare(
      `SELECT id, slug, display_name, password_hash, role, daily_render_quota, status
       FROM users WHERE slug = ? LIMIT 1`
    )
    .get(clean) as Record<string, unknown> | undefined;
  if (!row) {
    const matches = db
      .prepare(
        `SELECT id, slug, display_name, password_hash, role, daily_render_quota, status
         FROM users WHERE lower(display_name) = ? LIMIT 2`
      )
      .all(clean) as Record<string, unknown>[];
    if (matches.length !== 1) return null;
    row = matches[0];
  }
  if (row.status !== "active") return null;
  if (!verifyPassword(password, String(row.password_hash))) return null;
  return rowToAuthUser(row);
}

export function verifyUserPasswordById(userId: string, password: string): boolean {
  if (!isMultiUserInitialized() || !userId || !password) return false;
  const db = getUsersDb();
  const row = db
    .prepare("SELECT password_hash, status FROM users WHERE id = ?")
    .get(userId) as { password_hash: string; status: string } | undefined;
  if (!row || row.status !== "active") return false;
  return verifyPassword(password, String(row.password_hash));
}

export function getTenantStorageStats(userSlug: string): {
  dirBytes: number;
  wardrobeDbExists: boolean;
} {
  const dir = getUserDataDir(userSlug);
  const dbExists = fs.existsSync(path.join(dir, "wardrobe.db"));
  let dirBytes = 0;
  const walk = (p: string) => {
    if (!fs.existsSync(p)) return;
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          dirBytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir);
  return { dirBytes, wardrobeDbExists: dbExists };
}

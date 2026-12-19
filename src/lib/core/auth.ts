import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NextResponse } from "next/server";
import {
  DEFAULT_CONFIG,
  getRootDataDir,
  getSystemDir,
  getSystemSecrets,
  getUserDataDir,
  getUserSecrets,
  isMultiUserInitialized,
  loadGlobalConfig,
  saveConfig,
  saveUserSecretField,
  validateUserSlug,
} from "./config";
import type {
  AuthUser,
  CurrentUserPayload,
  StylePackId,
  UserRole,
  UserStatus,
} from "../../types";

const RESERVED_SLUGS = new Set([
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
const RATE_LIMIT_GLOBAL = "__heimdallRateLimits";

export interface InviteRecord {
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
  return db;
}

import { hashPassword, sha256Hex, verifyPassword } from "./auth-crypto";
export { hashPassword, sha256Hex, verifyPassword } from "./auth-crypto";

function rowToAuthUser(r: Record<string, unknown>): AuthUser {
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
    .prepare(
      "SELECT id, slug, display_name, role, daily_render_quota, status FROM users WHERE id = ?"
    )
    .get(userId) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function getUserBySlug(slug: string): AuthUser | null {
  if (!isMultiUserInitialized()) return null;
  const clean = String(slug || "").trim().toLowerCase();
  if (!clean) return null;
  const db = getUsersDb();
  const row = db
    .prepare(
      "SELECT id, slug, display_name, role, daily_render_quota, status FROM users WHERE slug = ?"
    )
    .get(clean) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function listAllUsers(): Array<AuthUser & { createdAt: string }> {
  const db = getUsersDb();
  const rows = db
    .prepare(
      "SELECT id, slug, display_name, role, daily_render_quota, status, created_at FROM users ORDER BY created_at ASC"
    )
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    ...rowToAuthUser(r),
    createdAt: String(r.created_at),
  }));
}

function assertDisplayNameDoesNotShadowSlug(
  db: DatabaseSync,
  displayName: string,
  excludeUserId?: string
): void {
  const lower = displayName.trim().toLowerCase();
  if (!lower) return;
  const conflict = excludeUserId
    ? (db.prepare("SELECT id FROM users WHERE slug = ? AND id != ? LIMIT 1").get(lower, excludeUserId) as
        | { id: string }
        | undefined)
    : (db.prepare("SELECT id FROM users WHERE slug = ? LIMIT 1").get(lower) as
        | { id: string }
        | undefined);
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
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(
    hashPassword(newPassword),
    userId
  );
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
  if (patch.status === "disabled") {
    deleteAllSessionsForUser(userId);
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

export function createSession(
  userId: string,
  userAgent = ""
): { token: string; expiresAt: string; maxAgeSec: number } {
  const db = getUsersDb();
  const ttlDays = loadGlobalConfig().auth.sessionTtlDays || 30;
  const maxAgeSec = ttlDays * 24 * 60 * 60;
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + maxAgeSec * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(tokenHash, userId, expiresAt, String(userAgent || "").slice(0, 200), new Date(nowMs).toISOString());

  // Opportunistically clean expired sessions
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date(nowMs).toISOString());
  return { token, expiresAt, maxAgeSec };
}

export function getUserBySessionToken(token: string): AuthUser | null {
  if (!token || !isMultiUserInitialized()) return null;
  const db = getUsersDb();
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.id, u.slug, u.display_name, u.role, u.daily_render_quota, u.status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`
    )
    .get(sha256Hex(token), nowIso) as Record<string, unknown> | undefined;
  return row ? rowToAuthUser(row) : null;
}

export function deleteSession(token: string): void {
  if (!token || !isMultiUserInitialized()) return;
  const db = getUsersDb();
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256Hex(token));
}

export function deleteAllSessionsForUser(userId: string): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

import {
  SESSION_COOKIE_NAME,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  getClientIp,
  isSecureRequest,
  parseCookieHeader,
} from "./auth-http";
export {
  SESSION_COOKIE_NAME,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  getClientIp,
  isSecureRequest,
  parseCookieHeader,
} from "./auth-http";

export function checkRateLimit(
  bucket: string,
  key: string,
  maxHits: number,
  windowMs: number
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const g = globalThis as unknown as Record<
    string,
    Map<string, { count: number; resetAtMs: number }> | undefined
  >;
  if (!g[RATE_LIMIT_GLOBAL]) {
    g[RATE_LIMIT_GLOBAL] = new Map();
  }
  const store = g[RATE_LIMIT_GLOBAL]!;
  const now = Date.now();
  if (store.size > 2000) {
    for (const [k, v] of store.entries()) {
      if (v.resetAtMs <= now) store.delete(k);
    }
  }

  const fullKey = `${bucket}:${key}`;
  let entry = store.get(fullKey);
  if (!entry || entry.resetAtMs <= now) {
    entry = { count: 0, resetAtMs: now + windowMs };
    store.set(fullKey, entry);
  }
  entry.count += 1;
  const remaining = Math.max(0, maxHits - entry.count);
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAtMs - now) / 1000));
  return {
    allowed: entry.count <= maxHits,
    remaining,
    retryAfterSec,
  };
}

export function resetRateLimitsForTests(): void {
  const g = globalThis as unknown as Record<string, Map<string, unknown> | undefined>;
  g[RATE_LIMIT_GLOBAL]?.clear();
}

export function authenticateRequest(req: Request): AuthUser | null {
  if (!isMultiUserInitialized()) {
    return null;
  }

  const token = parseCookieHeader(req.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (token) {
    const user = getUserBySessionToken(token);
    if (user) return user;
  }

  const authCfg = loadGlobalConfig().auth;
  const headerName =
    authCfg.trustedHeader.trim() ||
    (authCfg.trustCloudflareAccess ? "cf-access-authenticated-user-email" : "");
  if (headerName) {
    const headerVal = req.headers.get(headerName)?.trim().toLowerCase();
    if (headerVal) {
      const mappedSlug = authCfg.trustedHeaderUserMap[headerVal];
      if (mappedSlug) {
        const user = getUserBySlug(mappedSlug);
        if (user && user.status === "active") return user;
      }
    }
  }

  return null;
}

export function requireAuthUser(
  req: Request
): { user: AuthUser; response?: never } | { user?: never; response: NextResponse } {
  const user = authenticateRequest(req);
  if (!user) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Authentication required" },
        { status: 401 }
      ),
    };
  }

  const limit = loadGlobalConfig().auth.apiRateLimitPerMin || 240;
  const rl = checkRateLimit("api", `${user.id}:${getClientIp(req)}`, limit, 60_000);
  if (!rl.allowed) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Too many requests. Please slow down." },
        {
          status: 429,
          headers: { "Retry-After": String(rl.retryAfterSec) },
        }
      ),
    };
  }
  return { user };
}

export function requireAdminUser(
  req: Request
): { user: AuthUser; response?: never } | { user?: never; response: NextResponse } {
  const auth = requireAuthUser(req);
  if (auth.response) return auth;
  if (auth.user.role !== "admin") {
    return {
      response: NextResponse.json(
        { ok: false, error: "Administrator access required" },
        { status: 403 }
      ),
    };
  }
  return auth;
}

export function createInvite(opts: {
  createdBy: string;
  label?: string;
  dailyRenderQuota?: number;
  expiresHours?: number;
}): { invite: InviteRecord; rawCode: string } {
  const db = getUsersDb();
  const id = `inv_${crypto.randomBytes(5).toString("hex")}`;
  const rawCode = crypto.randomBytes(18).toString("base64url");
  const codeHash = sha256Hex(rawCode);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const rawHours = opts.expiresHours ?? 72;
  const expiresHours = Number.isFinite(rawHours) ? Math.max(1, Math.min(720, Math.round(rawHours))) : 72;
  const expiresAt = new Date(nowMs + expiresHours * 3600 * 1000).toISOString();
  const rawInviteQuota = opts.dailyRenderQuota ?? 5;
  const quota = Number.isFinite(rawInviteQuota) ? Math.max(0, Math.min(200, Math.round(rawInviteQuota))) : 5;
  const label = String(opts.label || "").trim().slice(0, 80);

  db.prepare(
    `INSERT INTO invites (id, code_hash, label, created_by, daily_render_quota, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, codeHash, label, opts.createdBy, quota, expiresAt, createdAt);

  return {
    rawCode,
    invite: {
      id,
      label,
      createdBy: opts.createdBy,
      dailyRenderQuota: quota,
      expiresAt,
      redeemedBy: null,
      redeemedAt: null,
      revokedAt: null,
      createdAt,
    },
  };
}

export function listInvites(): InviteRecord[] {
  const db = getUsersDb();
  const rows = db
    .prepare(
      `SELECT id, label, created_by, daily_render_quota, expires_at, redeemed_by, redeemed_at, revoked_at, created_at
       FROM invites ORDER BY created_at DESC LIMIT 100`
    )
    .all() as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    label: String(r.label || ""),
    createdBy: String(r.created_by),
    dailyRenderQuota: Number(r.daily_render_quota ?? 5),
    expiresAt: String(r.expires_at),
    redeemedBy: r.redeemed_by ? String(r.redeemed_by) : null,
    redeemedAt: r.redeemed_at ? String(r.redeemed_at) : null,
    revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    createdAt: String(r.created_at),
  }));
}

export function revokeInvite(inviteId: string): boolean {
  const db = getUsersDb();
  const res = db
    .prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL")
    .run(new Date().toISOString(), inviteId);
  return Number(res.changes || 0) > 0;
}

export function inspectInviteCode(rawCode: string): {
  valid: boolean;
  reason?: string;
  label?: string;
  dailyRenderQuota?: number;
  expiresAt?: string;
} {
  if (!isMultiUserInitialized()) {
    return { valid: false, reason: "Multi-user mode is not initialized yet." };
  }
  const clean = String(rawCode || "").trim();
  if (!clean) return { valid: false, reason: "Missing invite code" };
  const db = getUsersDb();
  const row = db
    .prepare(
      `SELECT label, daily_render_quota, expires_at, redeemed_at, revoked_at
       FROM invites WHERE code_hash = ?`
    )
    .get(sha256Hex(clean)) as Record<string, unknown> | undefined;
  if (!row) return { valid: false, reason: "Invalid invite code" };
  if (row.revoked_at) return { valid: false, reason: "This invite link was revoked" };
  if (row.redeemed_at) return { valid: false, reason: "This invite link has already been used" };
  if (Date.parse(String(row.expires_at)) <= Date.now()) {
    return { valid: false, reason: "This invite link has expired" };
  }
  return {
    valid: true,
    label: String(row.label || ""),
    dailyRenderQuota: Number(row.daily_render_quota ?? 5),
    expiresAt: String(row.expires_at),
  };
}

function buildStarterUserProfile(displayName: string, stylePack: StylePackId, city: string) {
  const shortCity = (city || "Local").split(",")[0].trim() || "Local";
  const subjectDescription =
    stylePack === "womenswear"
      ? "the reference woman"
      : stylePack === "unisex"
        ? "the reference person"
        : "the reference man";
  return {
    displayName,
    stylePack,
    subjectDescription,
    appearanceNotes: "preserve exact facial likeness, natural hairstyle, and build",
    buildSummary: "natural proportions",
    backdropSetting: `${shortCity} street-style`,
  };
}

export function redeemInviteCode(opts: {
  rawCode: string;
  slug: string;
  displayName: string;
  password: string;
  stylePack?: StylePackId;
  location?: {
    city: string;
    lat: number;
    lon: number;
    timezone: string;
  };
  byokGeminiKey?: string;
  byokCliProxyKey?: string;
}): AuthUser {
  if (!isMultiUserInitialized()) {
    throw new Error("Multi-user authentication is not initialized yet.");
  }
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
  const codeHash = sha256Hex(String(opts.rawCode || "").trim());
  const nowIso = new Date().toISOString();
  const userId = `usr_${crypto.randomBytes(6).toString("hex")}`;
  const passwordHash = hashPassword(opts.password);

  let assignedQuota = 5;
  db.exec("BEGIN IMMEDIATE");
  try {
    const inv = db
      .prepare(
        `SELECT id, daily_render_quota, expires_at, redeemed_at, revoked_at
         FROM invites WHERE code_hash = ?`
      )
      .get(codeHash) as Record<string, unknown> | undefined;

    if (!inv) throw new Error("Invalid invite code");
    if (inv.revoked_at) throw new Error("This invite link was revoked");
    if (inv.redeemed_at) throw new Error("This invite link has already been used");
    if (Date.parse(String(inv.expires_at)) <= Date.now()) {
      throw new Error("This invite link has expired");
    }

    const existingUser = db
      .prepare("SELECT id FROM users WHERE slug = ?")
      .get(cleanSlug) as { id: string } | undefined;
    if (existingUser) {
      throw new Error(`Username '${cleanSlug}' is already taken`);
    }
    if (displayName.toLowerCase() !== cleanSlug) {
      assertDisplayNameDoesNotShadowSlug(db, displayName);
    }

    assignedQuota = Number(inv.daily_render_quota ?? 5);
    db.prepare(
      `INSERT INTO users (id, slug, display_name, password_hash, role, daily_render_quota, status, created_at)
       VALUES (?, ?, ?, ?, 'member', ?, 'active', ?)`
    ).run(userId, cleanSlug, displayName, passwordHash, assignedQuota, nowIso);

    const upd = db
      .prepare(
        `UPDATE invites SET redeemed_by = ?, redeemed_at = ?
         WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL`
      )
      .run(userId, nowIso, String(inv.id));
    if (Number(upd.changes || 0) !== 1) {
      throw new Error("Invite redemption conflict");
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  const stylePack: StylePackId =
    opts.stylePack === "womenswear" || opts.stylePack === "unisex" ? opts.stylePack : "menswear";
  const parsedLat = opts.location ? Number(opts.location.lat) : Number.NaN;
  const parsedLon = opts.location ? Number(opts.location.lon) : Number.NaN;
  const loc = opts.location?.city?.trim()
    ? {
        city: opts.location.city.trim(),
        lat: Number.isFinite(parsedLat) ? parsedLat : DEFAULT_CONFIG.location.lat,
        lon: Number.isFinite(parsedLon) ? parsedLon : DEFAULT_CONFIG.location.lon,
        timezone: opts.location.timezone?.trim() || DEFAULT_CONFIG.location.timezone,
        officeTempC: DEFAULT_CONFIG.location.officeTempC,
        thermalOffsetC: DEFAULT_CONFIG.location.thermalOffsetC,
      }
    : DEFAULT_CONFIG.location;

  const userDir = getUserDataDir(cleanSlug);
  for (const sub of ["reference", "garments/cards", "garments/cutouts", "lookbooks"]) {
    fs.mkdirSync(path.join(userDir, sub), { recursive: true });
  }

  const globalCfg = loadGlobalConfig();
  saveConfig(
    {
      userProfile: buildStarterUserProfile(displayName, stylePack, loc.city),
      location: loc,
      features: {
        ...DEFAULT_CONFIG.features,
        liveLookbookGeneration: true,
        includeIncomingOrders: false,
      },
      integrations: {
        ...DEFAULT_CONFIG.integrations,
        dailyAutoRenderCap: assignedQuota,
        imageGen: {
          ...DEFAULT_CONFIG.integrations.imageGen,
          provider: "gemini_direct",
          baseUrl: "",
          model: globalCfg.integrations.imageGen.model,
          aspectRatio: globalCfg.integrations.imageGen.aspectRatio,
          timeoutMs: globalCfg.integrations.imageGen.timeoutMs,
        },
      },
    },
    cleanSlug
  );

  // Invited accounts are always created with role 'member': only persist an official
  // Gemini BYOK key when instance policy allows BYOK, and never persist a CLIProxyAPI key.
  if (globalCfg.policies.allowUserByok && opts.byokGeminiKey?.trim()) {
    saveUserSecretField("geminiApiKey", opts.byokGeminiKey.trim(), cleanSlug);
  }

  return {
    id: userId,
    slug: cleanSlug,
    displayName,
    role: "member",
    dailyRenderQuota: assignedQuota,
    status: "active",
  };
}

export function getTodayRenderUsage(userId: string): {
  sharedCount: number;
  byokCount: number;
} {
  if (!isMultiUserInitialized()) {
    return { sharedCount: 0, byokCount: 0 };
  }
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  const row = db
    .prepare(
      "SELECT shared_count, byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?"
    )
    .get(userId, today) as { shared_count: number; byok_count: number } | undefined;
  return {
    sharedCount: Number(row?.shared_count || 0),
    byokCount: Number(row?.byok_count || 0),
  };
}

export function incrementRenderUsage(userId: string, source: "shared" | "byok"): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  if (source === "byok") {
    db.prepare(
      `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 0, 1)
       ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
    ).run(userId, today);
  } else {
    db.prepare(
      `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 1, 0)
       ON CONFLICT(user_id, usage_date) DO UPDATE SET shared_count = shared_count + 1`
    ).run(userId, today);
  }
}

/**
 * Atomically reserves 1 render credit in SQLite using BEGIN IMMEDIATE + conditional compare-and-swap
 * so concurrent tabs/requests can never overrun `effectiveCap`.
 */
export function tryReserveRenderCredit(
  userId: string,
  source: "shared" | "byok",
  effectiveCap: number
): {
  reserved: boolean;
  usedAfter: number;
  usageDate: string;
} {
  const today = new Date().toISOString().slice(0, 10);
  if (!isMultiUserInitialized()) {
    return { reserved: true, usedAfter: 0, usageDate: today };
  }
  const db = getUsersDb();
  if (source === "byok") {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 1)
         ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
      ).run(userId, today);
      const row = db
        .prepare("SELECT byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(userId, today) as { byok_count: number } | undefined;
      db.exec("COMMIT");
      return { reserved: true, usedAfter: Number(row?.byok_count || 1), usageDate: today };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  if (effectiveCap <= 0) {
    const cur = getTodayRenderUsage(userId);
    return { reserved: false, usedAfter: cur.sharedCount, usageDate: today };
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO render_usage (user_id, usage_date, shared_count, byok_count)
       VALUES (?, ?, 0, 0)`
    ).run(userId, today);
    const upd = db
      .prepare(
        `UPDATE render_usage
         SET shared_count = shared_count + 1
         WHERE user_id = ? AND usage_date = ? AND shared_count < ?`
      )
      .run(userId, today, effectiveCap);
    const row = db
      .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
      .get(userId, today) as { shared_count: number } | undefined;
    db.exec("COMMIT");
    return {
      reserved: Number(upd.changes) === 1,
      usedAfter: Number(row?.shared_count || 0),
      usageDate: today,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

/** Refunds a previously reserved credit when an upstream gateway fails or returns no valid image. */
export function releaseReservedRenderCredit(
  userId: string,
  source: "shared" | "byok",
  usageDate?: string
): void {
  if (!isMultiUserInitialized()) return;
  const db = getUsersDb();
  const dateKey = usageDate || new Date().toISOString().slice(0, 10);
  if (source === "byok") {
    db.prepare(
      `UPDATE render_usage
       SET byok_count = CASE WHEN byok_count > 0 THEN byok_count - 1 ELSE 0 END
       WHERE user_id = ? AND usage_date = ?`
    ).run(userId, dateKey);
  } else {
    db.prepare(
      `UPDATE render_usage
       SET shared_count = CASE WHEN shared_count > 0 THEN shared_count - 1 ELSE 0 END
       WHERE user_id = ? AND usage_date = ?`
    ).run(userId, dateKey);
  }
}

export interface ReserveRenderCreditByKeyInput {
  reservationKey: string;
  userId: string;
  userSlug: string;
  jobId: string;
  tripletIndex?: number | null;
  source: "shared" | "byok";
  effectiveCap: number;
}

export interface ReserveRenderCreditByKeyResult {
  reserved: boolean;
  alreadyExists: boolean;
  usedAfter: number;
  usageDate: string;
}

export type ConfirmRenderCreditByKeyResult =
  | "committed"
  | "already_committed"
  | "already_refunded"
  | "not_found"
  | "noop_single_user";

export type RefundRenderCreditByKeyResult =
  | "refunded"
  | "refunded_stale"
  | "already_refunded"
  | "already_committed"
  | "not_found"
  | "noop_single_user";

export interface RenderCreditReservationRow {
  reservationKey: string;
  userId: string;
  userSlug: string;
  jobId: string;
  tripletIndex: number | null;
  source: "shared" | "byok";
  usageDate: string;
  status: "reserved" | "committed" | "refunded";
  createdAtMs: number;
  updatedAtMs: number;
  resolvedAtMs: number | null;
}

function rowToRenderCreditReservation(
  r: Record<string, unknown>
): RenderCreditReservationRow {
  return {
    reservationKey: String(r.reservation_key),
    userId: String(r.user_id),
    userSlug: String(r.user_slug),
    jobId: String(r.job_id),
    tripletIndex:
      r.triplet_index === null || r.triplet_index === undefined
        ? null
        : Number(r.triplet_index),
    source: r.source === "byok" ? "byok" : "shared",
    usageDate: String(r.usage_date),
    status:
      r.status === "committed" || r.status === "refunded"
        ? r.status
        : "reserved",
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
    resolvedAtMs:
      r.resolved_at_ms === null || r.resolved_at_ms === undefined
        ? null
        : Number(r.resolved_at_ms),
  };
}

/**
 * Reserve one render credit under an idempotent ledger key (TCC "try").
 * `render_usage` is incremented in the same transaction so existing quota
 * readers stay untouched. A reused `reserved`/`committed` key never
 * double-charges; a `refunded` key is dead and must not be reused.
 */
export function reserveRenderCreditByKey(
  input: ReserveRenderCreditByKeyInput
): ReserveRenderCreditByKeyResult {
  const today = new Date().toISOString().slice(0, 10);
  if (!isMultiUserInitialized()) {
    return { reserved: true, alreadyExists: false, usedAfter: 0, usageDate: today };
  }
  const db = getUsersDb();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db
      .prepare("SELECT * FROM render_credit_reservations WHERE reservation_key = ?")
      .get(input.reservationKey) as Record<string, unknown> | undefined;
    if (existing) {
      const row = rowToRenderCreditReservation(existing);
      db.exec("COMMIT");
      if (row.status === "refunded") {
        return {
          reserved: false,
          alreadyExists: false,
          usedAfter: getRenderUsageForDate(input.userId, row.usageDate).sharedCount,
          usageDate: row.usageDate,
        };
      }
      return {
        reserved: true,
        alreadyExists: true,
        usedAfter: getRenderUsageForDate(input.userId, row.usageDate).sharedCount,
        usageDate: row.usageDate,
      };
    }

    let usedAfter = 0;
    if (input.source === "byok") {
      db.prepare(
        `INSERT INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 1)
         ON CONFLICT(user_id, usage_date) DO UPDATE SET byok_count = byok_count + 1`
      ).run(input.userId, today);
      const row = db
        .prepare("SELECT byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(input.userId, today) as { byok_count: number } | undefined;
      usedAfter = Number(row?.byok_count || 1);
    } else {
      if (input.effectiveCap <= 0) {
        const row = db
          .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
          .get(input.userId, today) as { shared_count: number } | undefined;
        db.exec("COMMIT");
        return {
          reserved: false,
          alreadyExists: false,
          usedAfter: Number(row?.shared_count || 0),
          usageDate: today,
        };
      }
      db.prepare(
        `INSERT OR IGNORE INTO render_usage (user_id, usage_date, shared_count, byok_count)
         VALUES (?, ?, 0, 0)`
      ).run(input.userId, today);
      const upd = db
        .prepare(
          `UPDATE render_usage
           SET shared_count = shared_count + 1
           WHERE user_id = ? AND usage_date = ? AND shared_count < ?`
        )
        .run(input.userId, today, input.effectiveCap);
      const row = db
        .prepare("SELECT shared_count FROM render_usage WHERE user_id = ? AND usage_date = ?")
        .get(input.userId, today) as { shared_count: number } | undefined;
      usedAfter = Number(row?.shared_count || 0);
      if (Number(upd.changes) !== 1) {
        db.exec("COMMIT");
        return { reserved: false, alreadyExists: false, usedAfter, usageDate: today };
      }
    }

    db.prepare(
      `INSERT INTO render_credit_reservations (
         reservation_key, user_id, user_slug, job_id, triplet_index,
         source, usage_date, status, created_at_ms, updated_at_ms, resolved_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, NULL)`
    ).run(
      input.reservationKey,
      input.userId,
      input.userSlug,
      input.jobId,
      input.tripletIndex ?? null,
      input.source,
      today,
      now,
      now
    );
    db.exec("COMMIT");
    return { reserved: true, alreadyExists: false, usedAfter, usageDate: today };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

function getRenderUsageForDate(
  userId: string,
  usageDate: string
): { sharedCount: number; byokCount: number } {
  const db = getUsersDb();
  const row = db
    .prepare(
      "SELECT shared_count, byok_count FROM render_usage WHERE user_id = ? AND usage_date = ?"
    )
    .get(userId, usageDate) as { shared_count: number; byok_count: number } | undefined;
  return {
    sharedCount: Number(row?.shared_count || 0),
    byokCount: Number(row?.byok_count || 0),
  };
}

export function confirmRenderCreditByKey(
  reservationKey: string
): ConfirmRenderCreditByKeyResult {
  if (!isMultiUserInitialized()) return "noop_single_user";
  const db = getUsersDb();
  const now = Date.now();
  const upd = db
    .prepare(
      `UPDATE render_credit_reservations
       SET status = 'committed', resolved_at_ms = ?, updated_at_ms = ?
       WHERE reservation_key = ? AND status = 'reserved'`
    )
    .run(now, now, reservationKey);
  if (Number(upd.changes) === 1) return "committed";
  const row = db
    .prepare("SELECT status FROM render_credit_reservations WHERE reservation_key = ?")
    .get(reservationKey) as { status?: string } | undefined;
  if (!row) return "not_found";
  if (row.status === "committed") return "already_committed";
  if (row.status === "refunded") return "already_refunded";
  return "not_found";
}

/**
 * Refund a ledger reservation idempotently. The ledger always flips to
 * `refunded` so settlement can finish; `render_usage` is decremented only
 * when the reservation belongs to today's UTC usage bucket.
 */
export function refundRenderCreditByKey(
  reservationKey: string
): RefundRenderCreditByKeyResult {
  if (!isMultiUserInitialized()) return "noop_single_user";
  const db = getUsersDb();
  const today = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const raw = db
      .prepare("SELECT * FROM render_credit_reservations WHERE reservation_key = ?")
      .get(reservationKey) as Record<string, unknown> | undefined;
    if (!raw) {
      db.exec("COMMIT");
      return "not_found";
    }
    const row = rowToRenderCreditReservation(raw);
    if (row.status === "committed") {
      db.exec("COMMIT");
      return "already_committed";
    }
    if (row.status === "refunded") {
      db.exec("COMMIT");
      return "already_refunded";
    }
    const upd = db
      .prepare(
        `UPDATE render_credit_reservations
         SET status = 'refunded', resolved_at_ms = ?, updated_at_ms = ?
         WHERE reservation_key = ? AND status = 'reserved'`
      )
      .run(now, now, reservationKey);
    if (Number(upd.changes) !== 1) {
      db.exec("COMMIT");
      return "already_refunded";
    }
    if (row.usageDate === today) {
      if (row.source === "byok") {
        db.prepare(
          `UPDATE render_usage
           SET byok_count = CASE WHEN byok_count > 0 THEN byok_count - 1 ELSE 0 END
           WHERE user_id = ? AND usage_date = ?`
        ).run(row.userId, row.usageDate);
      } else {
        db.prepare(
          `UPDATE render_usage
           SET shared_count = CASE WHEN shared_count > 0 THEN shared_count - 1 ELSE 0 END
           WHERE user_id = ? AND usage_date = ?`
        ).run(row.userId, row.usageDate);
      }
    }
    db.exec("COMMIT");
    return row.usageDate === today ? "refunded" : "refunded_stale";
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

export function listReservedRenderCredits(limit = 100): RenderCreditReservationRow[] {
  if (!isMultiUserInitialized()) return [];
  const db = getUsersDb();
  const capped = Math.max(1, Math.min(500, Math.round(limit)));
  const rows = db
    .prepare(
      `SELECT * FROM render_credit_reservations
       WHERE status = 'reserved'
       ORDER BY created_at_ms ASC, reservation_key ASC
       LIMIT ?`
    )
    .all(capped) as Record<string, unknown>[];
  return rows.map(rowToRenderCreditReservation);
}

export function pruneResolvedRenderCredits(olderThanMs: number): number {
  if (!isMultiUserInitialized()) return 0;
  const db = getUsersDb();
  const cutoff = Math.max(0, Math.round(olderThanMs));
  const result = db
    .prepare(
      `DELETE FROM render_credit_reservations
       WHERE status IN ('committed', 'refunded')
         AND COALESCE(resolved_at_ms, updated_at_ms) < ?`
    )
    .run(cutoff);
  return Number(result.changes || 0);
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

export function buildCurrentUserPayload(user: AuthUser): CurrentUserPayload {
  const usage = getTodayRenderUsage(user.id);
  const sys = getSystemSecrets();
  const userSec = getUserSecrets(user.slug);
  return {
    ...user,
    todaySharedRenders: usage.sharedCount,
    todayByokRenders: usage.byokCount,
    hasSharedGeminiKey: Boolean(sys.geminiApiKey?.trim()),
    hasSharedCliProxyKey: Boolean(sys.cliProxyApiKey?.trim()),
    hasByokGeminiKey: Boolean(userSec.geminiApiKey?.trim()),
    hasByokCliProxyKey: Boolean(userSec.cliProxyApiKey?.trim()),
    mediaStoreDriver: loadGlobalConfig().mediaStore.driver,
  };
}

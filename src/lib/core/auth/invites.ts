import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashPassword, sha256Hex } from "./crypto";
import {
  DEFAULT_CONFIG,
  getUserDataDir,
  isMultiUserInitialized,
  loadGlobalConfig,
  saveConfig,
  saveUserSecretField,
  validateUserSlug,
} from "../config";
import {
  assertDisplayNameDoesNotShadowSlug,
  getUsersDb,
  RESERVED_SLUGS,
} from "./users-db";
import type { AuthUser, StylePackId } from "../../../types";

/**
 * @module lib/core/auth/invites
 *
 * OWNS:
 *   Single-use onboarding invite minting, inspection, revocation, and atomic
 *   redemption into a new tenant workspace directory + starter `config.json`.
 *
 * COLLABORATORS:
 *   - Upstream: `./users-db`, `./auth-crypto`, `./config`
 *   - Siblings: re-exported from `./auth.ts`
 *
 * INVARIANTS & TRAPS:
 *   - `redeemInviteCode()` uses synchronous `BEGIN IMMEDIATE` to prevent double-redemption races.
 *   - Invited users are always created as `member` and never persist a CLIProxyAPI key.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Valid invite rejected as already used/expired -> `inspectInviteCode()` / `redeemInviteCode()`
 *   - BYOK key not saved on signup -> check `globalCfg.policies.allowUserByok`
 */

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

  // Invited accounts are always role 'member': persist official Gemini BYOK only when allowed.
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

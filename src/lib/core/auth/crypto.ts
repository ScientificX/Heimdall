import crypto from "node:crypto";

/**
 * @module lib/core/auth/crypto
 * OWNS: Password hashing/verification (`scryptSync` + timing-safe compare) and SHA-256 hex digest helper.
 * COLLABORATORS: `./users-db`, `./sessions-and-ratelimit`, `./invites`, re-exported from `./auth.ts`
 * INVARIANTS & TRAPS: Rejects malformed hex salts or truncated digests before `timingSafeEqual`.
 * DEBUG TRIAGE: Valid password fails check -> `SCRYPT_DIGEST_RE` / `verifyPassword()`.
 */

const SCRYPT_KEY_BYTES = 64;
const SCRYPT_SALT_RE = /^[0-9a-f]{16,}$/i;
const SCRYPT_DIGEST_RE = /^[0-9a-f]{128}$/i;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_BYTES).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password) return false;
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  if (!SCRYPT_SALT_RE.test(salt) || !SCRYPT_DIGEST_RE.test(hexDigest)) return false;
  try {
    const expected = Buffer.from(hexDigest, "hex");
    if (expected.length !== SCRYPT_KEY_BYTES) return false;
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEY_BYTES);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

const args = process.argv.slice(2);
let dataDir = path.join(REPO_ROOT, "data");
let adminPassword = null;
let resetAdminPassword = false;
let skipR2Sync = false;
let dryRun = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--data-dir" && args[i + 1]) {
    dataDir = path.resolve(args[++i]);
  } else if (a === "--admin-password" && args[i + 1]) {
    adminPassword = args[++i];
  } else if (a === "--reset-admin-password") {
    resetAdminPassword = true;
  } else if (a === "--skip-r2-sync") {
    skipR2Sync = true;
  } else if (a === "--dry-run") {
    dryRun = true;
  } else if (a === "-h" || a === "--help") {
    console.log(
      "Usage: node scripts/migrations/migrate-to-multiuser.mjs [--data-dir <path>] [--admin-password <pw>] [--reset-admin-password] [--skip-r2-sync] [--dry-run]"
    );
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${a}`);
    process.exit(2);
  }
}

if (adminPassword !== null && adminPassword.length < 8) {
  console.error("Error: --admin-password must be at least 8 characters.");
  process.exit(2);
}
if (resetAdminPassword && !adminPassword) {
  console.error("Error: --reset-admin-password requires --admin-password <pw>.");
  process.exit(2);
}

const SYSTEM_DIR = path.join(dataDir, "system");
const USERS_ROOT = path.join(dataDir, "users");
const MAGIO_DIR = path.join(USERS_ROOT, "magio");
const CACHE_MAGIO_DIR = path.join(dataDir, "cache", "media", "magio");
const LEGACY_DB_PATH = path.join(dataDir, "wardrobe.db");
const MAGIO_DB_PATH = path.join(MAGIO_DIR, "wardrobe.db");
const USERS_DB_PATH = path.join(SYSTEM_DIR, "users.db");
const SYSTEM_SECRETS_PATH = path.join(SYSTEM_DIR, "secrets.local.json");
const GLOBAL_CONFIG_PATH = path.join(SYSTEM_DIR, "global_config.json");

const NON_SECRET_STATE_FILES = [
  "config.json",
  "seed_catalog.json",
  "bake_queue.json",
  "antigravity_jobs.json",
  "enrichment_jobs.json",
];
const MEDIA_DIRS = ["reference", "garments", "lookbooks"];
const LEGACY_CLEANUP_ITEMS = [
  "wardrobe.db",
  "wardrobe.db-wal",
  "wardrobe.db-shm",
  "config.json",
  "seed_catalog.json",
  "bake_queue.json",
  "antigravity_jobs.json",
  "enrichment_jobs.json",
  "secrets.local.json",
  "garments",
  "lookbooks",
  "reference",
];

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function generateRandomPassword(length = 18) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function countFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countFilesRecursive(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function escapeSqlLiteral(p) {
  return p.replace(/'/g, "''");
}

function vacuumSqliteTo(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const tmpDst = `${dstPath}.vacuum.${crypto.randomBytes(4).toString("hex")}`;
  if (fs.existsSync(tmpDst)) fs.unlinkSync(tmpDst);

  const srcDb = new DatabaseSync(srcPath);
  try {
    srcDb.exec(`VACUUM INTO '${escapeSqlLiteral(tmpDst)}'`);
  } finally {
    srcDb.close();
  }

  const checkDb = new DatabaseSync(tmpDst);
  try {
    const res = checkDb.prepare("PRAGMA integrity_check").get();
    if (!res || res.integrity_check !== "ok") {
      throw new Error(`SQLite integrity_check failed for ${dstPath}: ${JSON.stringify(res)}`);
    }
  } finally {
    checkDb.close();
  }

  // Remove stale WAL/SHM sidecars beside replaced DB if overwriting
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dstPath}${suffix}`;
    if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
  }
  fs.renameSync(tmpDst, dstPath);
}

function getWardrobeCounts(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);
    const countOf = (t) =>
      tables.includes(t) ? Number(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c) : 0;
    return {
      garments: countOf("garments"),
      lookbooks: countOf("lookbooks"),
      wearLogs: countOf("wear_logs"),
      archived: countOf("archived_combinations"),
    };
  } finally {
    db.close();
  }
}

function parseRcloneR2Section() {
  const confPath =
    process.env.RCLONE_CONFIG || path.join(os.homedir(), ".config", "rclone", "rclone.conf");
  let rawText = "";
  try {
    if (!fs.existsSync(confPath)) return {};
    rawText = fs.readFileSync(confPath, "utf8");
  } catch {
    return {};
  }
  const lines = rawText.split(/\r?\n/);
  let inR2 = false;
  const result = {};
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inR2 = line.slice(1, -1).trim() === "r2";
      continue;
    }
    if (!inR2) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === "access_key_id") result.accessKeyId = v;
    if (k === "secret_access_key") result.secretAccessKey = v;
    if (k === "endpoint") result.endpoint = v.replace(/\/+$/, "");
    if (k === "region") result.region = v;
  }
  return result;
}

function runRclone(rcloneArgs, env) {
  execFileSync("rclone", rcloneArgs, {
    env,
    stdio: "pipe",
  });
}

function ensureUsersDbSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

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
  `);
}

function buildDefaultMagioUserProfile(existing = {}) {
  return {
    displayName: "Magio",
    stylePack: existing.stylePack === "womenswear" || existing.stylePack === "unisex" ? existing.stylePack : "menswear",
    subjectDescription: existing.subjectDescription || "the reference man",
    appearanceNotes:
      existing.appearanceNotes ||
      "preserve exact facial likeness, curly afro hair, moustache, and ~170 cm build",
    buildSummary: existing.buildSummary || "~170 cm build",
    backdropSetting: existing.backdropSetting || "Dublin Georgian street-style",
  };
}

function main() {
  if (!fs.existsSync(dataDir)) {
    console.error(`Error: Data directory not found: ${dataDir}`);
    process.exit(1);
  }

  const alreadyMultiUser = fs.existsSync(USERS_DB_PATH) && fs.existsSync(MAGIO_DB_PATH);
  const hasLegacyRootDb = fs.existsSync(LEGACY_DB_PATH);

  if (!alreadyMultiUser && !hasLegacyRootDb) {
    console.error(
      `Error: Neither ${LEGACY_DB_PATH} nor ${USERS_DB_PATH} exists. Cannot migrate empty data dir.`
    );
    process.exit(1);
  }

  const sourceDbPath = hasLegacyRootDb ? LEGACY_DB_PATH : MAGIO_DB_PATH;
  const sourceCounts = getWardrobeCounts(sourceDbPath);
  const sourceMediaCounts = {};
  let totalSourceMediaFiles = 0;
  for (const dir of MEDIA_DIRS) {
    const dirPath = fs.existsSync(path.join(dataDir, dir))
      ? path.join(dataDir, dir)
      : path.join(MAGIO_DIR, dir);
    const count = countFilesRecursive(dirPath);
    sourceMediaCounts[dir] = count;
    totalSourceMediaFiles += count;
  }

  const existingSysSecrets = readJsonSafe(SYSTEM_SECRETS_PATH, {});
  const legacySecrets = readJsonSafe(path.join(dataDir, "secrets.local.json"), {});
  const rcloneR2 = parseRcloneR2Section();
  const r2AccessKeyId = (
    process.env.HEIMDALL_R2_ACCESS_KEY_ID ||
    existingSysSecrets.r2AccessKeyId ||
    rcloneR2.accessKeyId ||
    ""
  ).trim();
  const r2SecretAccessKey = (
    process.env.HEIMDALL_R2_SECRET_ACCESS_KEY ||
    existingSysSecrets.r2SecretAccessKey ||
    rcloneR2.secretAccessKey ||
    ""
  ).trim();
  const r2Endpoint = (
    process.env.HEIMDALL_R2_ENDPOINT ||
    existingSysSecrets.r2Endpoint ||
    rcloneR2.endpoint ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const r2Bucket = (process.env.HEIMDALL_R2_BUCKET || existingSysSecrets.r2Bucket || "heimdall").trim();
  const r2Region = (process.env.HEIMDALL_R2_REGION || rcloneR2.region || "auto").trim();

  if (!dryRun && !skipR2Sync && (!r2AccessKeyId || !r2SecretAccessKey || !r2Endpoint)) {
    console.error(
      "Error: R2 credentials missing and --skip-r2-sync was not specified. Check ~/.config/rclone/rclone.conf [r2] or HEIMDALL_R2_* env vars."
    );
    process.exit(1);
  }

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          dataDir,
          alreadyMultiUser,
          hasLegacyRootDb,
          sourceCounts,
          sourceMediaCounts,
          totalSourceMediaFiles,
          r2Configured: Boolean(r2AccessKeyId && r2SecretAccessKey && r2Endpoint),
          r2Bucket,
          r2Endpoint: r2Endpoint || "(unset)",
          skipR2Sync,
        },
        null,
        2
      )
    );
    return;
  }

  // 1. Pre-flight safety copy in OS temp before touching live data when migrating legacy -> multiuser
  let preflightBackupDir = null;
  if (hasLegacyRootDb && !alreadyMultiUser) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    preflightBackupDir = path.join(os.tmpdir(), `heimdall-pre-multiuser-backup-${ts}`);
    fs.mkdirSync(preflightBackupDir, { recursive: true, mode: 0o700 });
    for (const item of fs.readdirSync(dataDir)) {
      if (item === "cache" || item === "logs") continue;
      const src = path.join(dataDir, item);
      const dst = path.join(preflightBackupDir, item);
      const st = fs.statSync(src);
      if (st.isDirectory()) copyDirRecursive(src, dst);
      else if (st.isFile()) fs.copyFileSync(src, dst);
    }
    try {
      fs.chmodSync(preflightBackupDir, 0o700);
    } catch {
      // ignore on platforms without posix chmod
    }
    console.log(`Pre-flight local safety backup created at ${preflightBackupDir}`);
  }

  // 2. Scaffold directories
  fs.mkdirSync(SYSTEM_DIR, { recursive: true });
  fs.mkdirSync(MAGIO_DIR, { recursive: true });
  fs.mkdirSync(CACHE_MAGIO_DIR, { recursive: true });
  for (const sub of ["reference", "garments/cards", "garments/cutouts", "lookbooks"]) {
    fs.mkdirSync(path.join(MAGIO_DIR, sub), { recursive: true });
  }

  // 3. Migrate wardrobe.db via atomic VACUUM INTO + verify exact counts
  if (hasLegacyRootDb) {
    vacuumSqliteTo(LEGACY_DB_PATH, MAGIO_DB_PATH);
    const migratedCounts = getWardrobeCounts(MAGIO_DB_PATH);
    if (
      migratedCounts.garments !== sourceCounts.garments ||
      migratedCounts.lookbooks !== sourceCounts.lookbooks ||
      migratedCounts.wearLogs !== sourceCounts.wearLogs ||
      migratedCounts.archived !== sourceCounts.archived
    ) {
      throw new Error(
        `DB row count mismatch after VACUUM INTO: source=${JSON.stringify(sourceCounts)} migrated=${JSON.stringify(migratedCounts)}`
      );
    }
  }

  // 4. Copy Magio non-secret state JSONs and normalize Magio userProfile without touching scoring/features
  for (const file of NON_SECRET_STATE_FILES) {
    const legacyFile = path.join(dataDir, file);
    const targetFile = path.join(MAGIO_DIR, file);
    if (fs.existsSync(legacyFile)) {
      if (file === "config.json") {
        const cfg = readJsonSafe(legacyFile, {});
        cfg.userProfile = buildDefaultMagioUserProfile(cfg.userProfile);
        fs.writeFileSync(targetFile, JSON.stringify(cfg, null, 2), "utf8");
      } else {
        fs.copyFileSync(legacyFile, targetFile);
      }
    } else if (file === "config.json" && fs.existsSync(targetFile)) {
      const cfg = readJsonSafe(targetFile, {});
      cfg.userProfile = buildDefaultMagioUserProfile(cfg.userProfile);
      fs.writeFileSync(targetFile, JSON.stringify(cfg, null, 2), "utf8");
    }
  }

  // 5. Copy media directories if present in legacy root and verify file counts
  for (const dir of MEDIA_DIRS) {
    const legacyMedia = path.join(dataDir, dir);
    const targetMedia = path.join(MAGIO_DIR, dir);
    if (fs.existsSync(legacyMedia)) {
      copyDirRecursive(legacyMedia, targetMedia);
    }
    const targetCount = countFilesRecursive(targetMedia);
    if (targetCount !== sourceMediaCounts[dir]) {
      throw new Error(
        `Media file count mismatch in '${dir}': expected=${sourceMediaCounts[dir]} actual=${targetCount}`
      );
    }
  }

  // 6. Write ./data/system/secrets.local.json (chmod 600, never uploaded to R2)
  const mergedSecrets = {
    ...legacySecrets,
    ...existingSysSecrets,
  };
  if (r2AccessKeyId) mergedSecrets.r2AccessKeyId = r2AccessKeyId;
  if (r2SecretAccessKey) mergedSecrets.r2SecretAccessKey = r2SecretAccessKey;
  if (r2Endpoint) mergedSecrets.r2Endpoint = r2Endpoint;
  if (r2Bucket) mergedSecrets.r2Bucket = r2Bucket;
  if (!mergedSecrets.sessionSecret) {
    mergedSecrets.sessionSecret = crypto.randomBytes(32).toString("hex");
  }
  const tmpSecrets = `${SYSTEM_SECRETS_PATH}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpSecrets, JSON.stringify(mergedSecrets, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.chmodSync(tmpSecrets, 0o600);
  fs.renameSync(tmpSecrets, SYSTEM_SECRETS_PATH);
  fs.chmodSync(SYSTEM_SECRETS_PATH, 0o600);

  // 7. Write ./data/system/global_config.json (preserve existing driver/customizations on re-run)
  const magioCfg = readJsonSafe(path.join(MAGIO_DIR, "config.json"), {});
  const existingGlobal = readJsonSafe(GLOBAL_CONFIG_PATH, null);
  const nextGlobal = existingGlobal
    ? {
        ...existingGlobal,
        mediaStore: {
          driver: existingGlobal.mediaStore?.driver || "r2",
          r2Bucket: existingGlobal.mediaStore?.r2Bucket || r2Bucket || "heimdall",
          r2Endpoint: existingGlobal.mediaStore?.r2Endpoint || r2Endpoint || "",
          r2Region: existingGlobal.mediaStore?.r2Region || r2Region || "auto",
          ramCacheMaxMb: existingGlobal.mediaStore?.ramCacheMaxMb || 128,
        },
      }
    : {
        version: 1,
        mediaStore: {
          driver: "r2",
          r2Bucket: r2Bucket || "heimdall",
          r2Endpoint: r2Endpoint || "",
          r2Region: r2Region || "auto",
          ramCacheMaxMb: 128,
        },
        auth: {
          sessionTtlDays: 30,
          trustedHeader: "",
          trustCloudflareAccess: false,
          trustedHeaderUserMap: {},
          loginRateLimitPer15Min: 15,
          inviteRateLimitPer15Min: 15,
          apiRateLimitPerMin: 240,
        },
        logging: magioCfg.logging || {
          level: "info",
          retentionDays: 14,
          logStdout: true,
          captureClientErrors: true,
          opensearch: {
            enabled: false,
            url: "http://127.0.0.1:9200",
            indexPrefix: "heimdall-logs",
            authType: "none",
            username: "admin",
            allowInsecureTls: true,
            flushIntervalMs: 3000,
            batchSize: 25,
          },
        },
        integrations: {
          dailyAutoRenderCapDefault: 5,
          imageGen: magioCfg.integrations?.imageGen || {
            provider: "gemini_direct",
            baseUrl: "http://127.0.0.1:8317",
            protocol: "gemini_v1beta",
            model: "gemini-3-pro-image-preview",
            aspectRatio: "9:16",
            timeoutMs: 90000,
          },
        },
      };
  fs.writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify(nextGlobal, null, 2), "utf8");

  // 8. Initialize ./data/system/users.db and seed owner Magio
  let generatedPassword = null;
  let passwordUpdated = false;
  const usersDb = new DatabaseSync(USERS_DB_PATH);
  try {
    ensureUsersDbSchema(usersDb);
    const existingMagio = usersDb
      .prepare("SELECT id FROM users WHERE slug = 'magio'")
      .get();
    if (!existingMagio) {
      const initialPw = adminPassword || generateRandomPassword(18);
      if (!adminPassword) {
        generatedPassword = initialPw;
      }
      const nowIso = new Date().toISOString();
      usersDb
        .prepare(
          `INSERT INTO users (id, slug, display_name, password_hash, role, daily_render_quota, status, created_at)
           VALUES ('usr_magio', 'magio', 'Magio', ?, 'admin', 50, 'active', ?)`
        )
        .run(hashPassword(initialPw), nowIso);
      passwordUpdated = true;
    } else if (resetAdminPassword && adminPassword) {
      usersDb
        .prepare("UPDATE users SET password_hash = ?, display_name = 'Magio', role = 'admin', status = 'active' WHERE slug = 'magio'")
        .run(hashPassword(adminPassword));
      usersDb.prepare("DELETE FROM sessions WHERE user_id = ?").run(existingMagio.id);
      passwordUpdated = true;
    }

    const integrity = usersDb.prepare("PRAGMA integrity_check").get();
    if (!integrity || integrity.integrity_check !== "ok") {
      throw new Error(`users.db integrity_check failed: ${JSON.stringify(integrity)}`);
    }
  } finally {
    usersDb.close();
  }

  // 9. Sync live state & media to Cloudflare R2 (never touching secrets.local.json or pre-multitenant snapshot)
  if (!skipR2Sync) {
    if (!r2AccessKeyId || !r2SecretAccessKey || !r2Endpoint) {
      throw new Error(
        "R2 credentials missing and --skip-r2-sync was not specified. Check ~/.config/rclone/rclone.conf [r2] or HEIMDALL_R2_* env vars."
      );
    }

    const rcloneEnv = { ...process.env };
    if (!rcloneEnv.RCLONE_CA_CERT && rcloneEnv.SSL_CERT_FILE) {
      rcloneEnv.RCLONE_CA_CERT = rcloneEnv.SSL_CERT_FILE;
    }

    const remoteRoot = `r2:${r2Bucket}/live`;
    for (const dir of MEDIA_DIRS) {
      const localDir = path.join(MAGIO_DIR, dir);
      const remoteDir = `${remoteRoot}/users/magio/media/${dir}`;
      console.log(`Syncing media ${dir}/ -> ${remoteDir} ...`);
      runRclone(["sync", localDir, remoteDir], rcloneEnv);
      runRclone(["check", localDir, remoteDir], rcloneEnv);
    }

    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-r2-live-stage-"));
    try {
      const stagedUsersDb = path.join(stageDir, "users.db");
      const stagedMagioDb = path.join(stageDir, "wardrobe.db");
      vacuumSqliteTo(USERS_DB_PATH, stagedUsersDb);
      vacuumSqliteTo(MAGIO_DB_PATH, stagedMagioDb);

      console.log(`Uploading SQLite VACUUM INTO snapshots to ${remoteRoot}/ ...`);
      runRclone(["copyto", stagedUsersDb, `${remoteRoot}/system/users.db`], rcloneEnv);
      runRclone(["copyto", stagedMagioDb, `${remoteRoot}/users/magio/db/wardrobe.db`], rcloneEnv);
      runRclone(
        ["copyto", GLOBAL_CONFIG_PATH, `${remoteRoot}/system/global_config.json`],
        rcloneEnv
      );

      for (const file of NON_SECRET_STATE_FILES) {
        const localFile = path.join(MAGIO_DIR, file);
        if (fs.existsSync(localFile)) {
          runRclone(["copyto", localFile, `${remoteRoot}/users/magio/state/${file}`], rcloneEnv);
        }
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }

  // 10. Clean up legacy root files only after every verification & R2 sync passes
  if (hasLegacyRootDb) {
    for (const item of LEGACY_CLEANUP_ITEMS) {
      const target = path.join(dataDir, item);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }

  const finalCounts = getWardrobeCounts(MAGIO_DB_PATH);
  const finalMediaTotal = MEDIA_DIRS.reduce(
    (sum, d) => sum + countFilesRecursive(path.join(MAGIO_DIR, d)),
    0
  );

  console.log("");
  console.log("=== Heimdall Multi-User Migration Complete ===");
  console.log(`Data Root:       ${dataDir}`);
  console.log(`Owner Tenant:    Magio (@magio, role=admin)`);
  console.log(`Wardrobe DB:     ${finalCounts.garments} garments, ${finalCounts.lookbooks} lookbooks`);
  console.log(`Media Assets:    ${finalMediaTotal} files`);
  console.log(`MediaStore:      ${nextGlobal.mediaStore.driver} (bucket: ${nextGlobal.mediaStore.r2Bucket})`);
  console.log(`R2 Live Sync:    ${skipR2Sync ? "SKIPPED (--skip-r2-sync)" : `SYNCED -> r2:${r2Bucket}/live/`}`);
  if (generatedPassword) {
    console.log(`Initial Magio Password (shown once): ${generatedPassword}`);
  } else if (passwordUpdated) {
    console.log(`Magio password initialized from --admin-password.`);
  } else {
    console.log(`Existing Magio user & password preserved (idempotent re-run).`);
  }
}

main();

#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Repo layout: <root>/scripts/ops/*.sh. Ansible deploys these flat to
# <root>/scripts/*.sh on the VPS, so resolve the Heimdall root from both layouts.
REPO_ROOT=""
for candidate in "${SCRIPT_DIR}/.." "${SCRIPT_DIR}/../.."; do
  if [[ -f "${candidate}/docker-compose.yml" || -f "${candidate}/package.json" || -d "${candidate}/data" ]]; then
    REPO_ROOT="$(cd "${candidate}" && pwd)"
    break
  fi
done
if [[ -z "$REPO_ROOT" ]]; then
  REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
fi

REMOTE="${HEIMDALL_R2_REMOTE:-r2:heimdall}"
PREFIX="live"
DATA_DIR="${REPO_ROOT}/data"
DAILY=0
DAILY_DATE="$(date -u +%Y-%m-%d)"
DRY_RUN=0
STAGE_ONLY=0

usage() {
  cat <<'EOF'
Usage: scripts/ops/sync-state-to-r2.sh [options]

Atomically snapshots multi-tenant Heimdall state (system/users.db + every
users/<slug>/wardrobe.db via SQLite VACUUM INTO, plus global_config.json and
per-user allowlisted state JSONs), verifies SQLite PRAGMA integrity_check and
secret exclusion guards, and syncs to Cloudflare R2 under <remote>/<prefix>/
(default <remote>/live/) without touching <remote>/<prefix>/users/<slug>/media/.

Options:
  --prefix <name>           R2 namespace prefix: 'live' (default) or 'uat'/custom.
                            'live' writes to <remote>/live/ & <remote>/backups/daily/;
                            other prefixes write to <remote>/<prefix>/ & <remote>/<prefix>/backups/daily/
  --daily                   Also push an immutable dated state backup under
                            daily backups root (<YYYY-MM-DD>/)
  --daily-date <YYYY-MM-DD> Override UTC date folder used with --daily
  --remote <rclone-remote>  rclone remote:bucket (default: r2:heimdall)
  --data-dir <path>         Source Heimdall data directory (default: <repo>/data)
  --dry-run                 Stage & verify locally, then run rclone with --dry-run
  --stage-only              Stage & self-verify locally without calling rclone
  -h, --help                Show this help and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --daily)
      DAILY=1
      shift
      ;;
    --daily-date)
      [[ $# -ge 2 ]] || { echo "Error: --daily-date requires YYYY-MM-DD" >&2; exit 2; }
      DAILY=1
      DAILY_DATE="$2"
      shift 2
      ;;
    --remote)
      [[ $# -ge 2 ]] || { echo "Error: --remote requires a value" >&2; exit 2; }
      REMOTE="$2"
      shift 2
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "Error: --prefix requires a value" >&2; exit 2; }
      PREFIX="$2"
      shift 2
      ;;
    --data-dir)
      [[ $# -ge 2 ]] || { echo "Error: --data-dir requires a value" >&2; exit 2; }
      DATA_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --stage-only)
      STAGE_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$DATA_DIR" != "/" ]]; then
  DATA_DIR="${DATA_DIR%/}"
fi
REMOTE="${REMOTE%/}"
PREFIX="${PREFIX#/}"
PREFIX="${PREFIX%/}"

R2_LOCK_WAIT_SEC="${R2_LOCK_WAIT_SEC:-15}"
if [[ ! "$R2_LOCK_WAIT_SEC" =~ ^[0-9]+$ ]]; then
  echo "Error: Invalid R2_LOCK_WAIT_SEC '${R2_LOCK_WAIT_SEC}' (expected non-negative integer)." >&2
  exit 2
fi

LOCK_DIR="${DATA_DIR}/.r2-state.lock"
LOCK_OWNED=0
STAGING_DIR=""

cleanup() {
  if [[ -n "${STAGING_DIR:-}" ]]; then
    rm -rf "$STAGING_DIR"
  fi
  if [[ "${LOCK_OWNED:-0}" -eq 1 && -d "${LOCK_DIR:-}" ]]; then
    local owner_pid
    owner_pid="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    if [[ "$owner_pid" == "$$" ]]; then
      rm -rf "$LOCK_DIR"
    fi
    LOCK_OWNED=0
  fi
}

acquire_r2_lock() {
  mkdir -p "$DATA_DIR"
  local waited=0
  local holder_pid=""
  while true; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      printf '%s\n' "$$" > "${LOCK_DIR}/pid"
      LOCK_OWNED=1
      return 0
    fi

    holder_pid="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    if [[ -z "$holder_pid" && -d "$LOCK_DIR" ]]; then
      sleep 1
      holder_pid="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    fi

    if [[ "$holder_pid" =~ ^[0-9]+$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      if [[ "$waited" -ge "$R2_LOCK_WAIT_SEC" ]]; then
        echo "Error: Another R2 state sync/hydrate is running (PID ${holder_pid})." >&2
        exit 1
      fi
      sleep 1
      waited=$((waited + 1))
      continue
    fi

    if [[ -d "$LOCK_DIR" ]]; then
      echo "Warning: Removing stale R2 state lock ${LOCK_DIR} (PID ${holder_pid:-unknown})." >&2
      rm -rf "$LOCK_DIR" 2>/dev/null || true
    fi
  done
}

if [[ ! "$PREFIX" =~ ^[a-z0-9_-]+$ ]]; then
  echo "Error: Invalid --prefix '${PREFIX}' (must match ^[a-z0-9_-]+$)." >&2
  exit 2
fi

if [[ "$PREFIX" == "live" ]]; then
  STATE_ROOT="${REMOTE}/live"
  DAILY_ROOT="${REMOTE}/backups/daily"
else
  STATE_ROOT="${REMOTE}/${PREFIX}"
  DAILY_ROOT="${REMOTE}/${PREFIX}/backups/daily"
fi

if [[ ! "$DAILY_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "Error: Invalid --daily-date '${DAILY_DATE}' (expected YYYY-MM-DD)." >&2
  exit 2
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: Required tool '$1' is not installed or not in PATH." >&2
    exit 1
  fi
}

require_cmd sqlite3
require_cmd node

if command -v sha256sum >/dev/null 2>&1; then
  SHA_MODE="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_MODE="shasum"
else
  echo "Error: Neither 'sha256sum' nor 'shasum' was found in PATH." >&2
  exit 1
fi

if [[ "$STAGE_ONLY" -eq 0 ]]; then
  require_cmd rclone
fi

USERS_DB="${DATA_DIR}/system/users.db"
if [[ ! -f "$USERS_DB" ]]; then
  echo "Error: Multi-tenant system DB not found at '${USERS_DB}'." >&2
  echo "Run scripts/migrations/migrate-to-multiuser.mjs first (or use scripts/ops/backup-to-r2.sh for single-user v1.5)." >&2
  exit 1
fi

if [[ -z "${RCLONE_CA_CERT:-}" && -n "${SSL_CERT_FILE:-}" && -f "${SSL_CERT_FILE}" ]]; then
  export RCLONE_CA_CERT="${SSL_CERT_FILE}"
fi

GIT_COMMIT="unknown"
GIT_SHORT="nogit"
GIT_BRANCH="unknown"
GIT_DIRTY="false"
if command -v git >/dev/null 2>&1 && git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  GIT_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
  GIT_SHORT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo nogit)"
  GIT_BRANCH="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || true)" ]]; then
    GIT_DIRTY="true"
  fi
fi

trap cleanup EXIT INT TERM
acquire_r2_lock

_TMP_BASE="${TMPDIR:-/tmp}"
_TMP_BASE="${_TMP_BASE%/}"
STAGING_DIR="$(mktemp -d "${_TMP_BASE}/heimdall-r2-state-sync.XXXXXX")"

vacuum_and_verify() {
  local src_db="$1"
  local dst_db="$2"
  mkdir -p "$(dirname "$dst_db")"
  local dst_escaped="${dst_db//\'/\'\'}"
  sqlite3 -cmd ".timeout 10000" "$src_db" "VACUUM INTO '${dst_escaped}';"
  sqlite3 "$dst_db" "PRAGMA journal_mode=DELETE;" >/dev/null
  local integrity
  integrity="$(sqlite3 "$dst_db" "PRAGMA integrity_check;")"
  if [[ "$integrity" != "ok" ]]; then
    echo "Error: SQLite integrity check failed for '${dst_db}': ${integrity}" >&2
    exit 1
  fi
  rm -f "${dst_db}-wal" "${dst_db}-shm"
}

echo "[1/6] Staging system/users.db, system/jobs.db (if present), and global_config.json..."
mkdir -p "${STAGING_DIR}/system" "${STAGING_DIR}/users"
vacuum_and_verify "$USERS_DB" "${STAGING_DIR}/system/users.db"

JOBS_DB="${DATA_DIR}/system/jobs.db"
if [[ -f "$JOBS_DB" ]]; then
  vacuum_and_verify "$JOBS_DB" "${STAGING_DIR}/system/jobs.db"
fi

if [[ -f "${DATA_DIR}/system/global_config.json" ]]; then
  cp -p "${DATA_DIR}/system/global_config.json" "${STAGING_DIR}/system/global_config.json"
fi

echo "[2/6] Staging per-tenant SQLite snapshots and allowlisted state JSONs..."
STATE_FILES=(
  "config.json"
  "seed_catalog.json"
)

TENANT_SLUGS=()
if [[ -d "${DATA_DIR}/users" ]]; then
  for tenant_dir in "${DATA_DIR}/users"/*; do
    [[ -d "$tenant_dir" ]] || continue
    slug="$(basename "$tenant_dir")"
    if [[ ! "$slug" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
      echo "    Skipping non-tenant directory '${slug}'."
      continue
    fi
    if [[ ! -f "${tenant_dir}/wardrobe.db" ]]; then
      echo "    Skipping '${slug}' (no wardrobe.db)."
      continue
    fi
    TENANT_SLUGS+=("$slug")
    vacuum_and_verify "${tenant_dir}/wardrobe.db" "${STAGING_DIR}/users/${slug}/db/wardrobe.db"
    mkdir -p "${STAGING_DIR}/users/${slug}/state"
    for sfile in "${STATE_FILES[@]}"; do
      if [[ -f "${tenant_dir}/${sfile}" ]]; then
        cp -p "${tenant_dir}/${sfile}" "${STAGING_DIR}/users/${slug}/state/${sfile}"
      fi
    done
  done
fi

if [[ "${#TENANT_SLUGS[@]}" -eq 0 ]]; then
  echo "Error: Zero tenant wardrobe.db databases found under '${DATA_DIR}/users/'." >&2
  exit 1
fi

find "$STAGING_DIR" \( -name '.DS_Store' -o -name 'Thumbs.db' \) -delete

echo "[3/6] Running strict exclusion guard (secrets, tunnel credentials, WAL/SHM, logs)..."
VIOLATIONS="$(find "$STAGING_DIR" \( \
  -iname '*secret*' -o \
  -iname '*credential*' -o \
  -iname '*.token' -o \
  -iname '*.pem' -o \
  -iname '*.key' -o \
  -name '*.db-wal' -o \
  -name '*.db-shm' -o \
  -path '*/cloudflared' -o \
  -path '*/cloudflared/*' -o \
  -path '*/logs' -o \
  -path '*/logs/*' \
\) -print)"
if [[ -n "$VIOLATIONS" ]]; then
  echo "Error: Exclusion guard triggered! Refusing to sync staged files:" >&2
  echo "$VIOLATIONS" >&2
  exit 1
fi

echo "[4/6] Generating manifest.json and SHA256SUMS..."
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REGISTERED_USERS_COUNT="$(sqlite3 "${STAGING_DIR}/system/users.db" "SELECT COUNT(*) FROM users;")"

TENANT_STATS_JSON="{"
first_slug=1
for slug in "${TENANT_SLUGS[@]}"; do
  tdb="${STAGING_DIR}/users/${slug}/db/wardrobe.db"
  g_cnt="$(sqlite3 "$tdb" "SELECT COUNT(*) FROM garments;")"
  l_cnt="$(sqlite3 "$tdb" "SELECT COUNT(*) FROM lookbooks;")"
  w_cnt="$(sqlite3 "$tdb" "SELECT COUNT(*) FROM wear_logs;")"
  if [[ "$first_slug" -eq 0 ]]; then
    TENANT_STATS_JSON+=","
  fi
  first_slug=0
  TENANT_STATS_JSON+="\"${slug}\":{\"garments\":${g_cnt},\"lookbooks\":${l_cnt},\"wearLogs\":${w_cnt}}"
done
TENANT_STATS_JSON+="}"

export STAGING_DIR CREATED_AT GIT_COMMIT GIT_SHORT GIT_BRANCH GIT_DIRTY
export REGISTERED_USERS_COUNT TENANT_STATS_JSON

node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const stagingDir = process.env.STAGING_DIR;
const manifestPath = path.join(stagingDir, "manifest.json");
const tenantStats = JSON.parse(process.env.TENANT_STATS_JSON || "{}");

function walkStats(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = walkStats(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      if (full === manifestPath) continue;
      files += 1;
      bytes += fs.statSync(full).size;
    }
  }
  return { files, bytes };
}

const base = walkStats(stagingDir);
const totals = Object.values(tenantStats).reduce(
  (acc, cur) => ({
    garments: acc.garments + Number(cur.garments || 0),
    lookbooks: acc.lookbooks + Number(cur.lookbooks || 0),
    wearLogs: acc.wearLogs + Number(cur.wearLogs || 0),
  }),
  { garments: 0, lookbooks: 0, wearLogs: 0 }
);

function buildManifest(totalBytes) {
  return (
    JSON.stringify(
      {
        schemaVersion: 2,
        kind: "multi-tenant-state",
        createdAt: process.env.CREATED_AT,
        git: {
          commit: process.env.GIT_COMMIT,
          shortCommit: process.env.GIT_SHORT,
          branch: process.env.GIT_BRANCH,
          dirty: process.env.GIT_DIRTY === "true",
        },
        counts: {
          registeredUsers: Number(process.env.REGISTERED_USERS_COUNT || 0),
          stagedTenants: Object.keys(tenantStats).length,
          garments: totals.garments,
          lookbooks: totals.lookbooks,
          wearLogs: totals.wearLogs,
          totalFiles: base.files + 1,
          totalBytes,
        },
        tenants: tenantStats,
        excluded: [
          "system/secrets.local.json",
          "system/cloudflared/*",
          "users/*/secrets.local.json",
          "users/*/media/* (managed live by R2MediaStore)",
          "cache/",
          "models/",
          "logs/",
          "*.db-wal",
          "*.db-shm",
        ],
        sqliteIntegrityCheck: "ok",
      },
      null,
      2
    ) + "\n"
  );
}

let content = buildManifest(base.bytes);
for (let i = 0; i < 3; i++) {
  const nextTotal = base.bytes + Buffer.byteLength(content, "utf8");
  const nextContent = buildManifest(nextTotal);
  if (nextContent === content) break;
  content = nextContent;
}
fs.writeFileSync(manifestPath, content, { encoding: "utf8", mode: 0o600 });
NODE

if [[ "$SHA_MODE" == "sha256sum" ]]; then
  (cd "$STAGING_DIR" && find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 sha256sum > SHA256SUMS)
  (cd "$STAGING_DIR" && sha256sum -c SHA256SUMS >/dev/null)
else
  (cd "$STAGING_DIR" && find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort | tr '\n' '\0' | xargs -0 shasum -a 256 > SHA256SUMS)
  (cd "$STAGING_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null)
fi

MANIFEST_SUMMARY="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(`${m.counts.stagedTenants} tenant(s) [${Object.keys(m.tenants).join(", ")}], ${m.counts.garments} garments, ${m.counts.lookbooks} lookbooks, ${m.counts.totalFiles} state files (${(m.counts.totalBytes/1048576).toFixed(2)} MiB)`);' "${STAGING_DIR}/manifest.json")"
echo "    Staged manifest: ${MANIFEST_SUMMARY}"

if [[ "$STAGE_ONLY" -eq 1 ]]; then
  echo "[5/6] Skipping rclone (--stage-only enabled)."
  echo "[6/6] Stage-only self-verification passed cleanly."
  echo "Multi-tenant state verified (${MANIFEST_SUMMARY}); all secrets & tunnel credentials excluded."
  exit 0
fi

REMOTE_NAME="${REMOTE%%:*}"
if ! rclone listremotes | grep -qx "${REMOTE_NAME}:"; then
  echo "Error: rclone remote '${REMOTE_NAME}:' is not configured." >&2
  echo "Run 'rclone config' to configure Cloudflare R2 remote '${REMOTE_NAME}' first." >&2
  exit 1
fi

RCLONE_COMMON=(--transfers 8 --checkers 8 --fast-list --stats-one-line --stats 5s)
if [[ "$DRY_RUN" -eq 1 ]]; then
  RCLONE_COMMON+=(--dry-run)
fi

LIVE_URI="${STATE_ROOT}"
echo "[5/6] Syncing system + tenant DB/state prefixes to ${LIVE_URI}/ (leaving users/*/media/ untouched)..."
rclone sync "${STAGING_DIR}/system" "${LIVE_URI}/system" "${RCLONE_COMMON[@]}"
for slug in "${TENANT_SLUGS[@]}"; do
  rclone sync "${STAGING_DIR}/users/${slug}/db" "${LIVE_URI}/users/${slug}/db" "${RCLONE_COMMON[@]}"
  rclone sync "${STAGING_DIR}/users/${slug}/state" "${LIVE_URI}/users/${slug}/state" "${RCLONE_COMMON[@]}"
done
rclone copyto "${STAGING_DIR}/manifest.json" "${LIVE_URI}/manifest.json" "${RCLONE_COMMON[@]}"
rclone copyto "${STAGING_DIR}/SHA256SUMS" "${LIVE_URI}/SHA256SUMS" "${RCLONE_COMMON[@]}"

if [[ "$DAILY" -eq 1 ]]; then
  DAILY_URI="${DAILY_ROOT}/${DAILY_DATE}"
  echo "      Syncing rolling daily state backup to ${DAILY_URI}/..."
  rclone sync "$STAGING_DIR" "$DAILY_URI" "${RCLONE_COMMON[@]}"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[6/6] Skipping rclone check (--dry-run enabled)."
  exit 0
fi

echo "[6/6] Verifying parity with rclone check..."
rclone check "${STAGING_DIR}/system" "${LIVE_URI}/system" --fast-list
for slug in "${TENANT_SLUGS[@]}"; do
  rclone check "${STAGING_DIR}/users/${slug}/db" "${LIVE_URI}/users/${slug}/db" --fast-list
  rclone check "${STAGING_DIR}/users/${slug}/state" "${LIVE_URI}/users/${slug}/state" --fast-list
done
if [[ "$DAILY" -eq 1 ]]; then
  rclone check "$STAGING_DIR" "${DAILY_ROOT}/${DAILY_DATE}" --fast-list
fi

echo ""
echo "Multi-tenant R2 state sync complete & verified!"
echo "  Live URI   : ${LIVE_URI}/"
if [[ "$DAILY" -eq 1 ]]; then
  echo "  Daily URI  : ${DAILY_ROOT}/${DAILY_DATE}/"
fi
echo "  Git Commit : ${GIT_COMMIT} (${GIT_BRANCH})"
echo "  Contents   : ${MANIFEST_SUMMARY}"
echo "  Note       : secrets.local.json and cloudflared/credentials.json were intentionally excluded."

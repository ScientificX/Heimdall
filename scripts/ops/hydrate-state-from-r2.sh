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
FROM_DAILY=""
LIST_DAILY=0
OVERWRITE_GLOBAL_CONFIG=0
INCLUDE_MEDIA=0
YES=0
SKIP_PREBACKUP=0

usage() {
  cat <<'EOF'
Usage: scripts/ops/hydrate-state-from-r2.sh [options]

Bootstraps or restores multi-tenant Heimdall state (system/users.db + every
users/<slug>/wardrobe.db and state JSONs) from Cloudflare R2 (<remote>/<prefix>/
or <remote>/backups/daily/<YYYY-MM-DD>/).

Media files under users/<slug>/media/ are NOT bulk-downloaded by default because
R2MediaStore lazy-streams and caches them on demand into ./data/cache/media/.
Existing local secrets.local.json, cloudflared/, models/, cache/, and logs/ are
always preserved untouched, and an existing local data/system/global_config.json
is preserved by default unless --overwrite-global-config is passed.

Options:
  --prefix <name>           R2 namespace prefix: 'live' (default) or 'uat'/custom
  --from-daily <YYYY-MM-DD> Restore from daily backup instead of active state prefix
  --list-daily              List dated daily state backups on R2 and exit
  --overwrite-global-config Replace existing local data/system/global_config.json
                            with the copy from R2
  --include-media           Also download users/<slug>/media/** locally
  --remote <rclone-remote>  rclone remote:bucket (default: r2:heimdall)
  --data-dir <path>         Target Heimdall data directory (default: <repo>/data)
  --yes                     Skip interactive confirmation prompt
  --skip-prebackup          Skip backing up existing local DBs/state before swap
  -h, --help                Show this help and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-daily)
      [[ $# -ge 2 ]] || { echo "Error: --from-daily requires YYYY-MM-DD" >&2; exit 2; }
      FROM_DAILY="$2"
      shift 2
      ;;
    --list-daily)
      LIST_DAILY=1
      shift
      ;;
    --overwrite-global-config)
      OVERWRITE_GLOBAL_CONFIG=1
      shift
      ;;
    --include-media)
      INCLUDE_MEDIA=1
      shift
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
    --yes)
      YES=1
      shift
      ;;
    --skip-prebackup)
      SKIP_PREBACKUP=1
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

if [[ -n "$FROM_DAILY" && ! "$FROM_DAILY" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "Error: Invalid --from-daily '${FROM_DAILY}' (expected YYYY-MM-DD)." >&2
  exit 2
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: Required tool '$1' is not installed or not in PATH." >&2
    exit 1
  fi
}

require_cmd rclone
require_cmd sqlite3

if command -v sha256sum >/dev/null 2>&1; then
  SHA_MODE="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_MODE="shasum"
else
  echo "Error: Neither 'sha256sum' nor 'shasum' was found in PATH." >&2
  exit 1
fi

if [[ -z "${RCLONE_CA_CERT:-}" && -n "${SSL_CERT_FILE:-}" && -f "${SSL_CERT_FILE}" ]]; then
  export RCLONE_CA_CERT="${SSL_CERT_FILE}"
fi

REMOTE_NAME="${REMOTE%%:*}"
if ! rclone listremotes | grep -qx "${REMOTE_NAME}:"; then
  echo "Error: rclone remote '${REMOTE_NAME}:' is not configured." >&2
  echo "Run 'rclone config' to configure Cloudflare R2 remote '${REMOTE_NAME}' first." >&2
  exit 1
fi

if [[ "$LIST_DAILY" -eq 1 ]]; then
  echo "Available daily state backups under ${DAILY_ROOT}/:"
  rclone lsd "${DAILY_ROOT}" || true
  exit 0
fi

if [[ -n "$FROM_DAILY" ]]; then
  SOURCE_URI="${DAILY_ROOT}/${FROM_DAILY}"
else
  SOURCE_URI="${STATE_ROOT}"
fi

REMOTE_USERS_DB="$(rclone lsf "${SOURCE_URI}/system/users.db" 2>/dev/null || true)"
if [[ -z "$REMOTE_USERS_DB" ]]; then
  echo "Error: '${SOURCE_URI}/system/users.db' not found on R2." >&2
  exit 1
fi

echo "WARNING: Stop any running Heimdall container/server before hydrating SQLite databases."
echo "Source : ${SOURCE_URI}"
echo "Target : ${DATA_DIR}"
echo "Note   : Existing secrets.local.json, cloudflared/, models/, cache/, and logs/ will be preserved."
if [[ -f "${DATA_DIR}/system/global_config.json" && "$OVERWRITE_GLOBAL_CONFIG" -eq 0 ]]; then
  echo "Config : Existing ${DATA_DIR}/system/global_config.json will be PRESERVED (pass --overwrite-global-config to replace)."
fi

if [[ "$YES" -eq 0 ]]; then
  read -r -p "Type 'yes' to hydrate state: " REPLY
  if [[ "$REPLY" != "yes" ]]; then
    echo "Hydration cancelled."
    exit 1
  fi
fi

trap cleanup EXIT INT TERM
acquire_r2_lock

_TMP_BASE="${TMPDIR:-/tmp}"
_TMP_BASE="${_TMP_BASE%/}"
STAGING_DIR="$(mktemp -d "${_TMP_BASE}/heimdall-r2-hydrate.XXXXXX")"

echo "[1/5] Downloading multi-tenant state from ${SOURCE_URI}..."
RCLONE_COPY_ARGS=(
  "$SOURCE_URI"
  "$STAGING_DIR"
  --transfers 12
  --checkers 12
  --fast-list
  --stats-one-line
  --stats 5s
  --exclude "/backups/**"
)
if [[ "$INCLUDE_MEDIA" -eq 0 ]]; then
  RCLONE_COPY_ARGS+=(--exclude "/users/*/media/**")
fi
rclone copy "${RCLONE_COPY_ARGS[@]}"

echo "[2/5] Verifying checksums and SQLite integrity before modifying ${DATA_DIR}..."
if [[ ! -f "${STAGING_DIR}/system/users.db" ]]; then
  echo "Error: Downloaded state is missing system/users.db." >&2
  exit 1
fi

if [[ -f "${STAGING_DIR}/SHA256SUMS" ]]; then
  if [[ "$SHA_MODE" == "sha256sum" ]]; then
    (cd "$STAGING_DIR" && sha256sum -c SHA256SUMS >/dev/null)
  else
    (cd "$STAGING_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null)
  fi
fi

USERS_INTEGRITY="$(sqlite3 "${STAGING_DIR}/system/users.db" "PRAGMA integrity_check;")"
if [[ "$USERS_INTEGRITY" != "ok" ]]; then
  echo "Error: Downloaded system/users.db failed integrity_check: ${USERS_INTEGRITY}" >&2
  exit 1
fi

if [[ -f "${STAGING_DIR}/system/jobs.db" ]]; then
  JOBS_INTEGRITY="$(sqlite3 "${STAGING_DIR}/system/jobs.db" "PRAGMA integrity_check;")"
  if [[ "$JOBS_INTEGRITY" != "ok" ]]; then
    echo "Error: Downloaded system/jobs.db failed integrity_check: ${JOBS_INTEGRITY}" >&2
    exit 1
  fi
fi

TENANT_SLUGS=()
if [[ -d "${STAGING_DIR}/users" ]]; then
  for tdir in "${STAGING_DIR}/users"/*; do
    [[ -d "$tdir" ]] || continue
    slug="$(basename "$tdir")"
    [[ "$slug" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || continue
    if [[ -f "${tdir}/db/wardrobe.db" ]]; then
      t_int="$(sqlite3 "${tdir}/db/wardrobe.db" "PRAGMA integrity_check;")"
      if [[ "$t_int" != "ok" ]]; then
        echo "Error: Downloaded users/${slug}/db/wardrobe.db failed integrity_check: ${t_int}" >&2
        exit 1
      fi
      TENANT_SLUGS+=("$slug")
    fi
  done
fi

if [[ "${#TENANT_SLUGS[@]}" -eq 0 ]]; then
  echo "Error: Zero tenant wardrobe.db files found in '${SOURCE_URI}/users/'." >&2
  exit 1
fi

STATE_FILES=(
  "config.json"
  "seed_catalog.json"
  # Retired legacy JSON files retained below as optional pre-migration fallback when hydrating older backups:
  "bake_queue.json"
  "antigravity_jobs.json"
  "enrichment_jobs.json"
  "triptych_jobs.json"
  "retag_queue.json"
)

echo "[3/5] Creating pre-hydrate local safety backup (if existing DBs exist)..."
if [[ "$SKIP_PREBACKUP" -eq 0 && ( -f "${DATA_DIR}/system/users.db" || -f "${DATA_DIR}/system/jobs.db" || -d "${DATA_DIR}/users" ) ]]; then
  PREBACKUP_DIR="$(mktemp -d "${_TMP_BASE}/heimdall-pre-hydrate-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
  chmod 700 "$PREBACKUP_DIR"
  if [[ -d "${DATA_DIR}/system" ]]; then
    mkdir -p "${PREBACKUP_DIR}/system"
    for sysfile in "users.db" "users.db-wal" "users.db-shm" "jobs.db" "jobs.db-wal" "jobs.db-shm" "global_config.json"; do
      if [[ -f "${DATA_DIR}/system/${sysfile}" ]]; then
        cp -p "${DATA_DIR}/system/${sysfile}" "${PREBACKUP_DIR}/system/${sysfile}"
      fi
    done
  fi
  if [[ -d "${DATA_DIR}/users" ]]; then
    mkdir -p "${PREBACKUP_DIR}/users"
    for udir in "${DATA_DIR}/users"/*; do
      [[ -d "$udir" ]] || continue
      uslug="$(basename "$udir")"
      [[ "$uslug" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || continue
      ubackup="${PREBACKUP_DIR}/users/${uslug}"
      for ufile in "wardrobe.db" "wardrobe.db-wal" "wardrobe.db-shm" "${STATE_FILES[@]}"; do
        if [[ -f "${udir}/${ufile}" ]]; then
          mkdir -p "$ubackup"
          cp -p "${udir}/${ufile}" "${ubackup}/${ufile}"
        fi
      done
      if [[ "$INCLUDE_MEDIA" -eq 1 ]]; then
        for mdir in "reference" "garments" "lookbooks"; do
          if [[ -d "${udir}/${mdir}" ]]; then
            mkdir -p "${ubackup}/${mdir}"
            cp -R "${udir}/${mdir}/." "${ubackup}/${mdir}/"
          fi
        done
      fi
    done
  fi
  echo "    Local safety backup saved to: ${PREBACKUP_DIR}"
fi

echo "[4/5] Installing system & tenant state into ${DATA_DIR}..."
mkdir -p "${DATA_DIR}/system" "${DATA_DIR}/users" "${DATA_DIR}/cache/media" "${DATA_DIR}/models" "${DATA_DIR}/logs"
chmod 700 "${DATA_DIR}/system"

rm -f "${DATA_DIR}/system/users.db" "${DATA_DIR}/system/users.db-wal" "${DATA_DIR}/system/users.db-shm"
cp -p "${STAGING_DIR}/system/users.db" "${DATA_DIR}/system/users.db"

rm -f "${DATA_DIR}/system/jobs.db" "${DATA_DIR}/system/jobs.db-wal" "${DATA_DIR}/system/jobs.db-shm"
if [[ -f "${STAGING_DIR}/system/jobs.db" ]]; then
  cp -p "${STAGING_DIR}/system/jobs.db" "${DATA_DIR}/system/jobs.db"
fi

if [[ -f "${STAGING_DIR}/system/global_config.json" ]]; then
  if [[ ! -f "${DATA_DIR}/system/global_config.json" || "$OVERWRITE_GLOBAL_CONFIG" -eq 1 ]]; then
    cp -p "${STAGING_DIR}/system/global_config.json" "${DATA_DIR}/system/global_config.json"
  fi
fi

for slug in "${TENANT_SLUGS[@]}"; do
  target_user_dir="${DATA_DIR}/users/${slug}"
  mkdir -p "$target_user_dir"
  rm -f "${target_user_dir}/wardrobe.db" "${target_user_dir}/wardrobe.db-wal" "${target_user_dir}/wardrobe.db-shm"
  cp -p "${STAGING_DIR}/users/${slug}/db/wardrobe.db" "${target_user_dir}/wardrobe.db"

  for sfile in "${STATE_FILES[@]}"; do
    rm -f "${target_user_dir}/${sfile}"
    if [[ -f "${STAGING_DIR}/users/${slug}/state/${sfile}" ]]; then
      cp -p "${STAGING_DIR}/users/${slug}/state/${sfile}" "${target_user_dir}/${sfile}"
    fi
  done

  if [[ "$INCLUDE_MEDIA" -eq 1 && -d "${STAGING_DIR}/users/${slug}/media" ]]; then
    for mdir in "reference" "garments" "lookbooks"; do
      if [[ -d "${STAGING_DIR}/users/${slug}/media/${mdir}" ]]; then
        mkdir -p "${target_user_dir}/${mdir}"
        cp -R "${STAGING_DIR}/users/${slug}/media/${mdir}/." "${target_user_dir}/${mdir}/"
      fi
    done
  fi
done

echo "[5/5] Enabling WAL mode and verifying hydrated SQLite databases..."
sqlite3 "${DATA_DIR}/system/users.db" "PRAGMA journal_mode=WAL;" >/dev/null
FINAL_USERS_INT="$(sqlite3 "${DATA_DIR}/system/users.db" "PRAGMA integrity_check;")"
if [[ "$FINAL_USERS_INT" != "ok" ]]; then
  echo "Error: Hydrated system/users.db failed integrity_check: ${FINAL_USERS_INT}" >&2
  exit 1
fi

if [[ -f "${DATA_DIR}/system/jobs.db" ]]; then
  sqlite3 "${DATA_DIR}/system/jobs.db" "PRAGMA journal_mode=WAL;" >/dev/null
  FINAL_JOBS_INT="$(sqlite3 "${DATA_DIR}/system/jobs.db" "PRAGMA integrity_check;")"
  if [[ "$FINAL_JOBS_INT" != "ok" ]]; then
    echo "Error: Hydrated system/jobs.db failed integrity_check: ${FINAL_JOBS_INT}" >&2
    exit 1
  fi
fi

for slug in "${TENANT_SLUGS[@]}"; do
  tdb="${DATA_DIR}/users/${slug}/wardrobe.db"
  sqlite3 "$tdb" "PRAGMA journal_mode=WAL;" >/dev/null
  t_int="$(sqlite3 "$tdb" "PRAGMA integrity_check;")"
  if [[ "$t_int" != "ok" ]]; then
    echo "Error: Hydrated users/${slug}/wardrobe.db failed integrity_check: ${t_int}" >&2
    exit 1
  fi
done

echo ""
echo "Multi-tenant state hydration complete!"
echo "  Source  : ${SOURCE_URI}"
echo "  Tenants : ${TENANT_SLUGS[*]}"
if [[ -f "${DATA_DIR}/system/secrets.local.json" ]]; then
  chmod 600 "${DATA_DIR}/system/secrets.local.json"
  echo "  Secrets : ${DATA_DIR}/system/secrets.local.json present (chmod 600)."
else
  echo "  NOTICE  : Create ${DATA_DIR}/system/secrets.local.json (chmod 600) from infra/templates/secrets.local.example.json before starting Heimdall."
fi
if [[ -f "${DATA_DIR}/system/cloudflared/credentials.json" ]]; then
  echo "  Tunnel  : ${DATA_DIR}/system/cloudflared/credentials.json present."
else
  echo "  NOTICE  : Place Tunnel config.yml + credentials.json in ${DATA_DIR}/system/cloudflared/ (chown 65532:65532) before starting docker-compose.prod.yml."
fi

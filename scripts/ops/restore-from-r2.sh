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
DATA_DIR="${REPO_ROOT}/data"
SNAPSHOT_NAME=""
LIST_ONLY=0
YES=0
SKIP_PREBACKUP=0

usage() {
  cat <<'EOF'
Usage: scripts/ops/restore-from-r2.sh [options] [snapshot-name]

Downloads an immutable Heimdall snapshot from Cloudflare R2, verifies
SHA256SUMS and SQLite integrity BEFORE touching local ./data, creates a local
safety backup of existing ./data, and restores the snapshot while preserving
local secrets.local.json and logs/.

Options:
  --name <snapshot-name>    Snapshot folder under <remote>/snapshots/<name>/
  --list                    List available snapshots on R2 and exit
  --remote <rclone-remote>  rclone remote:bucket (default: $HEIMDALL_R2_REMOTE or r2:heimdall)
  --data-dir <path>         Target Heimdall data directory (default: <repo>/data)
  --yes                     Skip interactive confirmation prompt
  --skip-prebackup          Skip backing up existing local ./data before swap
  -h, --help                Show this help and exit
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --name)
      [[ $# -ge 2 ]] || { echo "Error: --name requires a value" >&2; exit 2; }
      SNAPSHOT_NAME="$2"
      shift 2
      ;;
    --list)
      LIST_ONLY=1
      shift
      ;;
    --remote)
      [[ $# -ge 2 ]] || { echo "Error: --remote requires a value" >&2; exit 2; }
      REMOTE="$2"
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
    -*)
      echo "Error: Unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -z "$SNAPSHOT_NAME" ]]; then
        SNAPSHOT_NAME="$1"
        shift
      else
        echo "Error: Unexpected positional argument '$1'" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
done

REMOTE="${REMOTE%/}"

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

REMOTE_NAME="${REMOTE%%:*}"
if ! rclone listremotes | grep -qx "${REMOTE_NAME}:"; then
  echo "Error: rclone remote '${REMOTE_NAME}:' is not configured." >&2
  echo "Run 'rclone config' to configure Cloudflare R2 remote '${REMOTE_NAME}' first." >&2
  exit 1
fi

if [[ "$LIST_ONLY" -eq 1 ]]; then
  echo "Available snapshots under ${REMOTE}/snapshots/:"
  rclone lsd "${REMOTE}/snapshots" || true
  exit 0
fi

if [[ -z "$SNAPSHOT_NAME" ]]; then
  echo "Error: Snapshot name is required (or pass --list to view available snapshots)." >&2
  usage >&2
  exit 2
fi

if [[ ! "$SNAPSHOT_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Error: Invalid snapshot name '${SNAPSHOT_NAME}'." >&2
  exit 2
fi

SOURCE_URI="${REMOTE}/snapshots/${SNAPSHOT_NAME}"
REMOTE_MANIFEST="$(rclone lsf "${SOURCE_URI}/manifest.json" 2>/dev/null || true)"
if [[ -z "$REMOTE_MANIFEST" ]]; then
  echo "Error: Snapshot '${SNAPSHOT_NAME}' not found at '${SOURCE_URI}' (missing manifest.json)." >&2
  exit 1
fi

echo "WARNING: Stop any running Heimdall / Next.js server or Docker container before restoring wardrobe.db."
echo "Source : ${SOURCE_URI}"
echo "Target : ${DATA_DIR}"
echo "Note   : Existing local secrets.local.json and logs/ will be preserved."

if [[ "$YES" -eq 0 ]]; then
  read -r -p "Type 'yes' to restore: " REPLY
  if [[ "$REPLY" != "yes" ]]; then
    echo "Restore cancelled."
    exit 1
  fi
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/heimdall-r2-restore.XXXXXX")"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

echo "[1/5] Downloading snapshot from ${SOURCE_URI}..."
rclone copy "$SOURCE_URI" "$STAGING_DIR" --transfers 16 --checkers 16 --fast-list --stats-one-line --stats 5s

echo "[2/5] Verifying SHA256SUMS and SQLite integrity before modifying local data..."
if [[ ! -f "${STAGING_DIR}/SHA256SUMS" || ! -f "${STAGING_DIR}/wardrobe.db" ]]; then
  echo "Error: Downloaded snapshot is incomplete (missing SHA256SUMS or wardrobe.db)." >&2
  exit 1
fi

if [[ "$SHA_MODE" == "sha256sum" ]]; then
  (cd "$STAGING_DIR" && sha256sum -c SHA256SUMS)
else
  (cd "$STAGING_DIR" && shasum -a 256 -c SHA256SUMS)
fi

STAGED_INTEGRITY="$(sqlite3 "${STAGING_DIR}/wardrobe.db" "PRAGMA integrity_check;")"
if [[ "$STAGED_INTEGRITY" != "ok" ]]; then
  echo "Error: Downloaded SQLite integrity check failed: ${STAGED_INTEGRITY}" >&2
  exit 1
fi

echo "[3/5] Creating pre-restore local safety backup..."
if [[ -d "$DATA_DIR" && "$SKIP_PREBACKUP" -eq 0 ]]; then
  PREBACKUP_DIR="${TMPDIR:-/tmp}/heimdall-pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$PREBACKUP_DIR"
  chmod 700 "$PREBACKUP_DIR"
  cp -R "${DATA_DIR}/." "${PREBACKUP_DIR}/"
  echo "    Local safety backup saved to: ${PREBACKUP_DIR}"
fi
mkdir -p "$DATA_DIR"

echo "[4/5] Swapping restored state into ${DATA_DIR} (preserving secrets.local.json and logs/)..."
rm -f "${DATA_DIR}/wardrobe.db" "${DATA_DIR}/wardrobe.db-wal" "${DATA_DIR}/wardrobe.db-shm"
STATE_FILES=(
  "config.json"
  "seed_catalog.json"
  "bake_queue.json"
  "antigravity_jobs.json"
  "enrichment_jobs.json"
)
for file in "${STATE_FILES[@]}"; do
  rm -f "${DATA_DIR}/${file}"
  if [[ -f "${STAGING_DIR}/${file}" ]]; then
    cp -p "${STAGING_DIR}/${file}" "${DATA_DIR}/${file}"
  fi
done

MEDIA_DIRS=("reference" "garments" "lookbooks")
for dir in "${MEDIA_DIRS[@]}"; do
  rm -rf "${DATA_DIR}/${dir}"
  if [[ -d "${STAGING_DIR}/${dir}" ]]; then
    mkdir -p "${DATA_DIR}/${dir}"
    cp -R "${STAGING_DIR}/${dir}/." "${DATA_DIR}/${dir}/"
  fi
done

cp -p "${STAGING_DIR}/wardrobe.db" "${DATA_DIR}/wardrobe.db"

echo "[5/5] Enabling WAL mode and verifying restored wardrobe.db..."
sqlite3 "${DATA_DIR}/wardrobe.db" "PRAGMA journal_mode=WAL;" >/dev/null
FINAL_INTEGRITY="$(sqlite3 "${DATA_DIR}/wardrobe.db" "PRAGMA integrity_check;")"
if [[ "$FINAL_INTEGRITY" != "ok" ]]; then
  echo "Error: Restored SQLite integrity check failed: ${FINAL_INTEGRITY}" >&2
  exit 1
fi

echo ""
echo "Restore complete!"
if [[ -f "${STAGING_DIR}/manifest.json" ]]; then
  if command -v node >/dev/null 2>&1; then
    node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(`  Snapshot : ${m.snapshotName} (${m.createdAt})\n  Git      : ${m.git?.commit} (${m.git?.branch})\n  Counts   : ${m.counts?.garments} garments, ${m.counts?.lookbooks} lookbooks, ${m.counts?.mediaFiles} media files`);' "${STAGING_DIR}/manifest.json"
  else
    cat "${STAGING_DIR}/manifest.json"
  fi
fi

if [[ -f "${DATA_DIR}/secrets.local.json" ]]; then
  echo "  Secrets  : Existing ${DATA_DIR}/secrets.local.json preserved untouched."
else
  echo "  WARNING  : ${DATA_DIR}/secrets.local.json was not found! Restore it locally from your password manager (secrets are never stored in R2)."
fi

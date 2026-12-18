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
OVERWRITE=0
DRY_RUN=0
STAGE_ONLY=0

usage() {
  cat <<'EOF'
Usage: scripts/ops/backup-to-r2.sh [options] [snapshot-name]

Creates an atomic, integrity-checked Heimdall backup (SQLite VACUUM INTO +
allowlisted state JSONs + media assets, strictly excluding secrets.local.json,
logs/, and WAL/SHM sidecars), generates manifest.json + SHA256SUMS, and syncs
it to Cloudflare R2 via rclone.

Options:
  --name <snapshot-name>    Target folder under <remote>/snapshots/<name>/
                            Default: snapshot-<UTC_YYYYMMDDTHHMMSSZ>-<short_sha>
  --remote <rclone-remote>  rclone remote:bucket (default: $HEIMDALL_R2_REMOTE or r2:heimdall)
  --data-dir <path>         Source Heimdall data directory (default: <repo>/data)
  --overwrite               Allow replacing an existing snapshot directory on R2
  --dry-run                 Stage & verify locally, then run rclone sync --dry-run
  --stage-only              Stage & self-verify locally without calling rclone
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
    --overwrite)
      OVERWRITE=1
      shift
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

if [[ ! -f "${DATA_DIR}/wardrobe.db" ]]; then
  echo "Error: Database not found at '${DATA_DIR}/wardrobe.db'." >&2
  exit 1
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

if [[ -z "$SNAPSHOT_NAME" ]]; then
  SNAPSHOT_NAME="snapshot-$(date -u +%Y%m%dT%H%M%SZ)-${GIT_SHORT}"
fi

if [[ ! "$SNAPSHOT_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Error: Invalid snapshot name '${SNAPSHOT_NAME}'. Use only letters, numbers, '.', '_', '-'." >&2
  exit 2
fi

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/heimdall-r2-backup.XXXXXX")"
cleanup() {
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

echo "[1/6] Staging atomic SQLite snapshot via VACUUM INTO..."
STAGED_DB="${STAGING_DIR}/wardrobe.db"
STAGED_DB_ESCAPED="${STAGED_DB//\'/\'\'}"
sqlite3 -cmd ".timeout 10000" "${DATA_DIR}/wardrobe.db" "VACUUM INTO '${STAGED_DB_ESCAPED}';"
sqlite3 "$STAGED_DB" "PRAGMA journal_mode=DELETE;" >/dev/null
INTEGRITY="$(sqlite3 "$STAGED_DB" "PRAGMA integrity_check;")"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "Error: Staged SQLite integrity check failed: ${INTEGRITY}" >&2
  exit 1
fi
rm -f "${STAGED_DB}-wal" "${STAGED_DB}-shm"
if [[ -e "${STAGED_DB}-wal" || -e "${STAGED_DB}-shm" ]]; then
  echo "Error: Unexpected WAL/SHM sidecar file present in staging directory." >&2
  exit 1
fi

echo "[2/6] Copying allowlisted state files and media directories..."
STATE_FILES=(
  "config.json"
  "seed_catalog.json"
  "bake_queue.json"
  "antigravity_jobs.json"
  "enrichment_jobs.json"
)
for file in "${STATE_FILES[@]}"; do
  if [[ -f "${DATA_DIR}/${file}" ]]; then
    cp -p "${DATA_DIR}/${file}" "${STAGING_DIR}/${file}"
  fi
done

MEDIA_DIRS=(
  "reference"
  "garments/cards"
  "garments/cutouts"
  "lookbooks"
)
for rel_dir in "${MEDIA_DIRS[@]}"; do
  if [[ -d "${DATA_DIR}/${rel_dir}" ]]; then
    mkdir -p "${STAGING_DIR}/${rel_dir}"
    cp -R "${DATA_DIR}/${rel_dir}/." "${STAGING_DIR}/${rel_dir}/"
  fi
done

find "$STAGING_DIR" \( -name '.DS_Store' -o -name 'Thumbs.db' \) -delete

echo "[3/6] Running exclusion guard (secrets, logs, WAL/SHM)..."
VIOLATIONS="$(find "$STAGING_DIR" \( -iname '*secret*' -o -name '*.db-wal' -o -name '*.db-shm' -o -path '*/logs' -o -path '*/logs/*' \) -print)"
if [[ -n "$VIOLATIONS" ]]; then
  echo "Error: Exclusion guard triggered! Refusing to continue with staged files:" >&2
  echo "$VIOLATIONS" >&2
  exit 1
fi

echo "[4/6] Generating manifest.json and SHA256SUMS..."
GARMENTS_COUNT="$(sqlite3 "$STAGED_DB" "SELECT COUNT(*) FROM garments;")"
LOOKBOOKS_COUNT="$(sqlite3 "$STAGED_DB" "SELECT COUNT(*) FROM lookbooks;")"
WEAR_LOGS_COUNT="$(sqlite3 "$STAGED_DB" "SELECT COUNT(*) FROM wear_logs;")"
ARCHIVED_COUNT="$(sqlite3 "$STAGED_DB" "SELECT COUNT(*) FROM archived_combinations;")"
CALIBRATIONS_COUNT="$(sqlite3 "$STAGED_DB" "SELECT COUNT(*) FROM taste_calibrations;")"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

export STAGING_DIR SNAPSHOT_NAME CREATED_AT GIT_COMMIT GIT_SHORT GIT_BRANCH GIT_DIRTY
export GARMENTS_COUNT LOOKBOOKS_COUNT WEAR_LOGS_COUNT ARCHIVED_COUNT CALIBRATIONS_COUNT

node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const stagingDir = process.env.STAGING_DIR;
const manifestPath = path.join(stagingDir, "manifest.json");

function walkStats(dir) {
  let files = 0;
  let bytes = 0;
  let mediaFiles = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = walkStats(full);
      files += sub.files;
      bytes += sub.bytes;
      mediaFiles += sub.mediaFiles;
    } else if (entry.isFile()) {
      if (full === manifestPath) continue;
      files += 1;
      bytes += fs.statSync(full).size;
      const rel = path.relative(stagingDir, full).replace(/\\/g, "/");
      if (
        rel.startsWith("reference/") ||
        rel.startsWith("garments/") ||
        rel.startsWith("lookbooks/")
      ) {
        mediaFiles += 1;
      }
    }
  }
  return { files, bytes, mediaFiles };
}

const base = walkStats(stagingDir);

function buildManifest(totalBytes) {
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        snapshotName: process.env.SNAPSHOT_NAME,
        createdAt: process.env.CREATED_AT,
        git: {
          commit: process.env.GIT_COMMIT,
          shortCommit: process.env.GIT_SHORT,
          branch: process.env.GIT_BRANCH,
          dirty: process.env.GIT_DIRTY === "true",
        },
        counts: {
          garments: Number(process.env.GARMENTS_COUNT),
          lookbooks: Number(process.env.LOOKBOOKS_COUNT),
          wearLogs: Number(process.env.WEAR_LOGS_COUNT),
          archivedCombinations: Number(process.env.ARCHIVED_COUNT),
          tasteCalibrations: Number(process.env.CALIBRATIONS_COUNT),
          mediaFiles: base.mediaFiles,
          totalFiles: base.files + 1,
          totalBytes,
        },
        excluded: ["secrets.local.json", "logs/", "*.db-wal", "*.db-shm"],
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
  if (nextContent === content) {
    content = nextContent;
    break;
  }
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

MANIFEST_SUMMARY="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(`${m.counts.garments} garments, ${m.counts.lookbooks} lookbooks, ${m.counts.mediaFiles} media files, ${m.counts.totalFiles} total files (${(m.counts.totalBytes/1048576).toFixed(2)} MiB)`);' "${STAGING_DIR}/manifest.json")"
echo "    Staged manifest: ${MANIFEST_SUMMARY}"

if [[ "$STAGE_ONLY" -eq 1 ]]; then
  echo "[5/6] Skipping rclone (--stage-only enabled)."
  echo "[6/6] Stage-only self-verification passed cleanly."
  echo "Snapshot '${SNAPSHOT_NAME}' verified (${MANIFEST_SUMMARY}); secrets.local.json intentionally excluded."
  exit 0
fi

REMOTE_NAME="${REMOTE%%:*}"
if ! rclone listremotes | grep -qx "${REMOTE_NAME}:"; then
  echo "Error: rclone remote '${REMOTE_NAME}:' is not configured." >&2
  echo "Run 'rclone config' to configure Cloudflare R2 remote '${REMOTE_NAME}', then re-run this script." >&2
  exit 1
fi

TARGET_URI="${REMOTE}/snapshots/${SNAPSHOT_NAME}"

if [[ "$OVERWRITE" -eq 0 && "$DRY_RUN" -eq 0 ]]; then
  EXISTING="$(rclone lsf "${TARGET_URI}/manifest.json" 2>/dev/null || true)"
  if [[ -n "$EXISTING" ]]; then
    echo "Error: Snapshot already exists at '${TARGET_URI}'. Pass --overwrite to replace." >&2
    exit 1
  fi
fi

echo "[5/6] Syncing staged snapshot to ${TARGET_URI}..."
RCLONE_ARGS=(
  "$STAGING_DIR"
  "$TARGET_URI"
  --transfers 16
  --checkers 16
  --fast-list
  --stats-one-line
  --stats 5s
)
if [[ "$DRY_RUN" -eq 1 ]]; then
  RCLONE_ARGS+=(--dry-run)
fi
rclone sync "${RCLONE_ARGS[@]}"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[6/6] Skipping rclone check (--dry-run enabled)."
  echo "Dry-run completed for ${TARGET_URI} (${MANIFEST_SUMMARY}); secrets.local.json intentionally excluded."
  exit 0
fi

echo "[6/6] Verifying 100% parity with rclone check..."
rclone check "$STAGING_DIR" "$TARGET_URI" --fast-list

echo ""
echo "Backup complete & verified!"
echo "  Target URI : ${TARGET_URI}"
echo "  Git Commit : ${GIT_COMMIT} (${GIT_BRANCH})"
echo "  Contents   : ${MANIFEST_SUMMARY}"
echo "  Note       : secrets.local.json was intentionally excluded (keep it local / in a password manager)."

#!/usr/bin/env bash
set -euo pipefail

export PATH="${HOME}/.local/bin:${PATH}"

DOCKER_SOCK="${HOME}/.docker/run/docker.sock"
if [[ -z "${DOCKER_HOST:-}" && -S "${DOCKER_SOCK}" ]]; then
  export DOCKER_HOST="unix://${DOCKER_SOCK}"
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
VM="heimdall-uat"
LIMA_YAML="${REPO_ROOT}/infra/uat/lima-heimdall-uat.yaml"
KEY="${HOME}/.ssh/heimdall_uat_ci"
SECRETS="${REPO_ROOT}/infra/uat/.act.secrets"
KH="${REPO_ROOT}/infra/uat/known_hosts"
VAULT_PASS_FILE="${REPO_ROOT}/infra/ansible/.vault_pass"
STAMP_FILE="${REPO_ROOT}/infra/uat/.last-green-act"
LAST_DEPLOY_FILE="${REPO_ROOT}/infra/uat/.last-deploy"
TF_UAT_DATA_DIR="${REPO_ROOT}/infra/uat/.terraform-uat"
SSH_CONTROL_PATH="/tmp/heimdall-uat-ssh-%C"
ONNX_MODEL_FILE="isnet-general-use.onnx"
ONNX_MODEL_SHA256="60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a"
MANIFEST_ACCEPT="application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"
REGISTRY_CONTAINER="heimdall-uat-registry"
REGISTRY_HOST_PORT="5050"
UAT_SSH_PORT="2222"

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command '$1' not found in PATH."
}

require_docker() {
  require_cmd docker
  docker info >/dev/null 2>&1 || die "Docker daemon is not reachable. Start Docker Desktop first."
}

now_mono() {
  python3 -c 'import time; print(f"{time.monotonic():.2f}")'
}

elapsed_sec() {
  python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[2]) - float(sys.argv[1])):.1f}s")' "$1" "$2"
}

to_bool() {
  case "${1:-}" in
    1|true|TRUE|True|yes|YES|Yes) printf 'true\n' ;;
    *) printf 'false\n' ;;
  esac
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  fi
}

uat_ssh() {
  [[ -f "${KEY}" ]] || die "Missing SSH key ${KEY}. Run 'make uat-up' first."
  [[ -f "${KH}" ]] || die "Missing known_hosts ${KH}. Run 'make uat-up' first."
  if [[ $# -gt 0 ]]; then
    ssh \
      -p "${UAT_SSH_PORT}" \
      -i "${KEY}" \
      -o StrictHostKeyChecking=yes \
      -o UserKnownHostsFile="${KH}" \
      -o ControlMaster=auto \
      -o ControlPersist=300s \
      -o ServerAliveInterval=15 \
      -o ControlPath="${SSH_CONTROL_PATH}" \
      "deploy@127.0.0.1" \
      "$@"
  else
    ssh \
      -p "${UAT_SSH_PORT}" \
      -i "${KEY}" \
      -o StrictHostKeyChecking=yes \
      -o UserKnownHostsFile="${KH}" \
      -o ControlMaster=auto \
      -o ControlPersist=300s \
      -o ServerAliveInterval=15 \
      -o ControlPath="${SSH_CONTROL_PATH}" \
      "deploy@127.0.0.1"
  fi
}

resolve_ansible_python() {
  local av_bin py_cand
  av_bin="$(command -v ansible-vault 2>/dev/null || true)"
  if [[ -n "${av_bin}" ]]; then
    py_cand="$(python3 - "${av_bin}" <<'PY'
import os, pathlib, sys
p = pathlib.Path(os.path.realpath(sys.argv[1])).parent
for name in ("python3", "python"):
    cand = p / name
    if cand.is_file() and os.access(cand, os.X_OK):
        print(str(cand))
        break
PY
)"
    if [[ -n "${py_cand}" && -x "${py_cand}" ]]; then
      if "${py_cand}" -c 'import ansible.parsing.vault' >/dev/null 2>&1; then
        printf '%s\n' "${py_cand}"
        return 0
      fi
    fi
  fi
  command -v python3
}

registry_has_tag() {
  local repo="$1" tag="$2" code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --head -H "Accept: ${MANIFEST_ACCEPT}" --max-time 5 "http://127.0.0.1:${REGISTRY_HOST_PORT}/v2/${repo}/manifests/${tag}" 2>/dev/null || echo "000")"
  [[ "${code}" == "200" ]]
}

vm_deployed_tag() {
  local image_name="$1"
  uat_ssh bash -s -- "${image_name}" <<'REMOTE_TAG_PY' 2>/dev/null || true
python3 - "$1" <<'PY'
import pathlib, re, sys
p = pathlib.Path("/opt/heimdall/docker-compose.release.yml")
if p.is_file():
    m = re.search(r"heimdall-uat/" + re.escape(sys.argv[1]) + r":([^\s\"']+)", p.read_text(encoding="utf-8"))
    if m:
        print(m.group(1))
PY
REMOTE_TAG_PY
}

resolve_act_docker_socket() {
  if [[ -S "${DOCKER_SOCK}" ]]; then
    printf 'unix://%s\n' "${DOCKER_SOCK}"
  elif [[ -n "${DOCKER_HOST:-}" ]]; then
    printf '%s\n' "${DOCKER_HOST}"
  else
    printf 'unix:///var/run/docker.sock\n'
  fi
}

cmd_up() {
  require_docker
  require_cmd limactl
  require_cmd ssh-keygen
  require_cmd ssh-keyscan
  require_cmd python3

  [[ -f "${LIMA_YAML}" ]] || die "Missing Lima template: ${LIMA_YAML}"
  [[ -f "${VAULT_PASS_FILE}" ]] || die "Missing Ansible Vault password file: ${VAULT_PASS_FILE}"

  # 1. Start local OCI registry (127.0.0.1:5050 -> registry:2, delete enabled for GC)
  if docker container inspect "${REGISTRY_CONTAINER}" >/dev/null 2>&1; then
    local has_delete_env
    has_delete_env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "${REGISTRY_CONTAINER}" 2>/dev/null | grep -cx 'REGISTRY_STORAGE_DELETE_ENABLED=true' || true)"
    if [[ "${has_delete_env}" != "1" ]]; then
      echo "==> Recreating ${REGISTRY_CONTAINER} with REGISTRY_STORAGE_DELETE_ENABLED=true (preserving volume heimdall_uat_registry)..."
      docker rm -f "${REGISTRY_CONTAINER}" >/dev/null
      docker run -d \
        --name "${REGISTRY_CONTAINER}" \
        --restart unless-stopped \
        -e REGISTRY_STORAGE_DELETE_ENABLED=true \
        -p "127.0.0.1:${REGISTRY_HOST_PORT}:5000" \
        -v heimdall_uat_registry:/var/lib/registry \
        registry:2 >/dev/null
    elif [[ "$(docker inspect -f '{{.State.Running}}' "${REGISTRY_CONTAINER}")" != "true" ]]; then
      echo "==> Starting existing ${REGISTRY_CONTAINER}..."
      docker start "${REGISTRY_CONTAINER}" >/dev/null
    fi
  else
    echo "==> Creating local OCI registry (${REGISTRY_CONTAINER} on 127.0.0.1:${REGISTRY_HOST_PORT})..."
    docker run -d \
      --name "${REGISTRY_CONTAINER}" \
      --restart unless-stopped \
      -e REGISTRY_STORAGE_DELETE_ENABLED=true \
      -p "127.0.0.1:${REGISTRY_HOST_PORT}:5000" \
      -v heimdall_uat_registry:/var/lib/registry \
      registry:2 >/dev/null
  fi

  local i
  for i in 1 2 3 4 5; do
    if curl -fsS "http://127.0.0.1:${REGISTRY_HOST_PORT}/v2/" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  curl -fsS "http://127.0.0.1:${REGISTRY_HOST_PORT}/v2/" >/dev/null || die "Local OCI registry not responding on 127.0.0.1:${REGISTRY_HOST_PORT}"

  # 2. Ensure dedicated UAT SSH keypair (never shared with prod)
  if [[ ! -f "${KEY}" ]]; then
    echo "==> Generating dedicated UAT SSH keypair at ${KEY}..."
    mkdir -p "${HOME}/.ssh"
    chmod 700 "${HOME}/.ssh"
    ssh-keygen -t ed25519 -N "" -C "heimdall-uat-ci" -f "${KEY}" >/dev/null
    chmod 600 "${KEY}"
    chmod 644 "${KEY}.pub"
  fi
  [[ -f "${KEY}.pub" ]] || die "Missing public key ${KEY}.pub"

  # 3. Create or start Lima UAT VM
  local vm_status
  vm_status="$(limactl list --format '{{.Status}}' "${VM}" 2>/dev/null || true)"
  if [[ -z "${vm_status}" ]]; then
    echo "==> Creating and starting Lima VM '${VM}' (Ubuntu 26.04 aarch64 vz)..."
    limactl start --name="${VM}" --tty=false "${LIMA_YAML}"
  elif [[ "${vm_status}" != "Running" ]]; then
    echo "==> Starting existing Lima VM '${VM}'..."
    limactl start --tty=false "${VM}"
  else
    echo "==> Lima VM '${VM}' is already Running."
  fi

  # 4. Provision deploy user, SSH key, NOPASSWD sudo, and optional extra CA inside VM
  local pub_b64
  pub_b64="$(base64 < "${KEY}.pub" | tr -d '\n')"
  limactl shell "${VM}" sudo bash -c '
    set -euo pipefail
    PUB_KEY="$(printf "%s" "$1" | base64 -d)"
    if ! id -u deploy >/dev/null 2>&1; then
      useradd -m -s /bin/bash -G sudo deploy
    fi
    install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh
    touch /home/deploy/.ssh/authorized_keys
    if ! grep -qxF "${PUB_KEY}" /home/deploy/.ssh/authorized_keys; then
      printf "%s\n" "${PUB_KEY}" >> /home/deploy/.ssh/authorized_keys
    fi
    chown deploy:deploy /home/deploy/.ssh/authorized_keys
    chmod 0600 /home/deploy/.ssh/authorized_keys
    printf "%s\n" "deploy ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-deploy
    chmod 0440 /etc/sudoers.d/90-deploy
    visudo -cf /etc/sudoers.d/90-deploy >/dev/null
  ' _ "${pub_b64}"

  if [[ -n "${UAT_EXTRA_CA_FILE:-}" ]]; then
    [[ -f "${UAT_EXTRA_CA_FILE}" ]] || die "UAT_EXTRA_CA_FILE does not exist: ${UAT_EXTRA_CA_FILE}"
    echo "==> Installing UAT_EXTRA_CA_FILE into Lima VM trust store..."
    limactl shell "${VM}" sudo tee /usr/local/share/ca-certificates/uat-extra.crt >/dev/null < "${UAT_EXTRA_CA_FILE}"
    limactl shell "${VM}" sudo chmod 0644 /usr/local/share/ca-certificates/uat-extra.crt
    limactl shell "${VM}" sudo update-ca-certificates
  fi

  # 5. Sanity-check VM -> Mac host local OCI registry connectivity
  limactl shell "${VM}" curl -fsS "http://host.lima.internal:${REGISTRY_HOST_PORT}/v2/" >/dev/null \
    || die "Lima VM cannot reach http://host.lima.internal:${REGISTRY_HOST_PORT}/v2/"

  # 6. Capture SSH host key into infra/uat/known_hosts ([127.0.0.1]:2222 + [host.docker.internal]:2222)
  local scanned=""
  for i in 1 2 3 4 5; do
    scanned="$(ssh-keyscan -p "${UAT_SSH_PORT}" -t ed25519 127.0.0.1 2>/dev/null | grep -E '^\[?127\.0\.0\.1' || true)"
    if [[ -n "${scanned}" ]]; then
      break
    fi
    sleep 1
  done
  [[ -n "${scanned}" ]] || die "Failed to scan SSH host key from 127.0.0.1:${UAT_SSH_PORT}"

  python3 - "${KH}" "${UAT_SSH_PORT}" "${scanned}" <<'PY'
import pathlib
import sys

kh_path = pathlib.Path(sys.argv[1])
port = sys.argv[2]
raw_lines = [ln.strip() for ln in sys.argv[3].splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
if not raw_lines:
    raise SystemExit("No SSH host key lines captured")

out = []
for line in raw_lines:
    parts = line.split(None, 2)
    if len(parts) != 3:
        continue
    _, key_type, key_val = parts
    out.append(f"[127.0.0.1]:{port} {key_type} {key_val}")
    out.append(f"[host.docker.internal]:{port} {key_type} {key_val}")

if not out:
    raise SystemExit("Failed to format known_hosts entries")

kh_path.write_text("\n".join(out) + "\n", encoding="utf-8")
kh_path.chmod(0o644)
PY

  # 7. Write gitignored infra/uat/.act.secrets (0600, double-quoted, \n-escaped)
  python3 - "${SECRETS}" "${UAT_SSH_PORT}" "${KEY}" "${KH}" "${VAULT_PASS_FILE}" <<'PY'
import os
import pathlib
import sys

secrets_path = pathlib.Path(sys.argv[1])
port = sys.argv[2]
priv_key_path = pathlib.Path(sys.argv[3])
kh_path = pathlib.Path(sys.argv[4])
vault_pass_path = pathlib.Path(sys.argv[5])

priv_key = priv_key_path.read_text(encoding="utf-8").replace("\r", "").rstrip("\n") + "\n"
known_hosts = kh_path.read_text(encoding="utf-8").replace("\r", "").rstrip("\n")
vault_pass = vault_pass_path.read_text(encoding="utf-8").replace("\r", "").strip("\n")
if not vault_pass:
    raise SystemExit(f"Vault password file is empty: {vault_pass_path}")

def fmt(k: str, v: str) -> str:
    escaped = v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    return f'{k}="{escaped}"'

lines = [
    fmt("VPS_HOST", "host.docker.internal"),
    fmt("VPS_PORT", port),
    fmt("VPS_USER", "deploy"),
    fmt("VPS_SSH_PRIVATE_KEY", priv_key),
    fmt("VPS_SSH_KNOWN_HOSTS", known_hosts),
    fmt("ANSIBLE_VAULT_PASSWORD", vault_pass),
]
gh_token = os.environ.get("GITHUB_TOKEN", "").strip()
if gh_token:
    lines.append(fmt("GITHUB_TOKEN", gh_token))

fd = os.open(secrets_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, ("\n".join(lines) + "\n").encode("utf-8"))
finally:
    os.close(fd)
os.chmod(secrets_path, 0o600)
PY

  if [[ "${SEED_LOCAL_MODELS:-0}" == "1" ]]; then
    local local_onnx="${REPO_ROOT}/data/models/${ONNX_MODEL_FILE}"
    if [[ -f "${local_onnx}" ]]; then
      local actual_sha
      actual_sha="$(sha256_file "${local_onnx}")"
      [[ "${actual_sha}" == "${ONNX_MODEL_SHA256}" ]] || die "Local ONNX checksum mismatch (${actual_sha} != ${ONNX_MODEL_SHA256})"
      echo "==> Seeding ${ONNX_MODEL_FILE} into Lima VM (SEED_LOCAL_MODELS=1)..."
      limactl shell "${VM}" sudo install -d -m 0755 -o deploy -g deploy /opt/heimdall/data/models
      limactl shell "${VM}" sudo tee "/opt/heimdall/data/models/${ONNX_MODEL_FILE}" >/dev/null < "${local_onnx}"
      limactl shell "${VM}" sudo chown deploy:deploy "/opt/heimdall/data/models/${ONNX_MODEL_FILE}"
      limactl shell "${VM}" sudo chmod 0644 "/opt/heimdall/data/models/${ONNX_MODEL_FILE}"
    else
      echo "WARNING: SEED_LOCAL_MODELS=1 set, but ${local_onnx} does not exist; skipping seed."
    fi
  fi

  echo "OK: UAT environment is ready (VM=${VM}, registry=127.0.0.1:${REGISTRY_HOST_PORT}, secrets=${SECRETS})."
}

cmd_seed_r2() {
  require_cmd rclone

  local assume_yes="false"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --yes|-y)
        assume_yes="true"
        shift
        ;;
      *)
        die "Unknown flag for seed-r2: $1"
        ;;
    esac
  done

  local src="r2:heimdall/live"
  local dst="r2:heimdall/uat"

  # Hard safety guard: never write UAT seed data into prod/live paths
  case "${dst}" in
    *live*|*infra/tfstate/prod*)
      die "Refusing unsafe R2 destination: ${dst}"
      ;;
  esac

  if [[ "${assume_yes}" != "true" ]]; then
    if [[ ! -t 0 ]]; then
      die "seed-r2 requires confirmation in interactive mode or --yes in non-interactive mode."
    fi
    local reply
    read -r -p "Sync ${src} -> ${dst} (excluding /backups/**)? [y/N] " reply
    case "${reply}" in
      [yY]|[yY][eE][sS]) ;;
      *)
        echo "Aborted."
        exit 1
        ;;
    esac
  fi

  echo "==> Cloning ${src} -> ${dst} (excluding /backups/**)..."
  rclone sync "${src}" "${dst}" --exclude "/backups/**" --transfers 16 --checkers 16 --stats-one-line
  rclone lsf "${dst}/system/users.db" | grep -qx "users.db" \
    || die "Verification failed: ${dst}/system/users.db not found after sync."
  echo "OK: ${dst} seeded and verified."
}

ensure_uat_up() {
  require_cmd limactl

  local reg_running="false"
  local vm_status=""
  reg_running="$(docker inspect -f '{{.State.Running}}' "${REGISTRY_CONTAINER}" 2>/dev/null || true)"
  vm_status="$(limactl list --format '{{.Status}}' "${VM}" 2>/dev/null || true)"

  if [[ ! -f "${SECRETS}" || ! -f "${KH}" || "${reg_running}" != "true" || "${vm_status}" != "Running" ]]; then
    echo "==> UAT box/registry/secrets not fully ready; running 'up' automatically..."
    cmd_up
  fi
}

ensure_r2_seeded() {
  require_cmd rclone

  if ! rclone lsf "r2:heimdall/uat/system/users.db" 2>/dev/null | grep -qx "users.db"; then
    echo "==> r2:heimdall/uat/ is not seeded yet; cloning live/ -> uat/ once..."
    cmd_seed_r2 --yes
  fi
}

cmd_act() {
  require_docker
  require_cmd act
  require_cmd python3

  local t_total0 t_pre1 t_act0 t_act1
  t_total0="$(now_mono)"

  ensure_uat_up
  ensure_r2_seeded
  [[ -f "${SECRETS}" ]] || die "Missing ${SECRETS}. Run './infra/uat/uat-ctl.sh up' first."

  local sock ACT_IMAGE ACT_JOBS ACT_PULL pull_flag
  sock="$(resolve_act_docker_socket)"
  ACT_IMAGE="catthehacker/ubuntu:act-24.04"
  ACT_JOBS="${ACT_JOBS:-3}"
  ACT_PULL="${ACT_PULL:-0}"

  pull_flag="--pull=false"
  if [[ "${ACT_PULL}" == "1" ]]; then
    pull_flag="--pull=true"
  elif ! docker image inspect "${ACT_IMAGE}" >/dev/null 2>&1; then
    echo "==> Pre-pulling act runner image (${ACT_IMAGE}) for linux/arm64..."
    docker pull --platform linux/arm64 "${ACT_IMAGE}"
  fi

  local full_run=0 start_sha="" start_clean=0
  [[ $# -eq 0 ]] && full_run=1
  start_sha="$(git -C "${REPO_ROOT}" rev-parse HEAD 2>/dev/null || true)"
  if [[ -z "$(git -C "${REPO_ROOT}" status --porcelain --untracked-files=all 2>/dev/null || true)" ]]; then
    start_clean=1
  fi

  local -a act_args=(
    workflow_dispatch
    -W "${REPO_ROOT}/.github/workflows/ci-cd.yml"
    --input target_env=uat
    --secret-file "${SECRETS}"
    -P "ubuntu-latest=${ACT_IMAGE}"
    --container-architecture linux/arm64
    --container-daemon-socket "${sock}"
    --concurrent-jobs "${ACT_JOBS}"
    "${pull_flag}"
  )
  if [[ "${FORCE_BUILD:-0}" == "1" ]]; then
    act_args+=(--env FORCE_BUILD=1)
  fi
  if [[ $# -gt 0 ]]; then
    act_args+=("$@")
  fi

  t_pre1="$(now_mono)"
  t_act0="${t_pre1}"
  local act_rc=0
  set +e
  act "${act_args[@]}"
  act_rc=$?
  set -e
  t_act1="$(now_mono)"

  if [[ "${act_rc}" -eq 0 && "${full_run}" -eq 1 && "${start_clean}" -eq 1 && -n "${start_sha}" ]]; then
    local end_sha="" end_clean=0 end_tree=""
    end_sha="$(git -C "${REPO_ROOT}" rev-parse HEAD 2>/dev/null || true)"
    if [[ -z "$(git -C "${REPO_ROOT}" status --porcelain --untracked-files=all 2>/dev/null || true)" ]]; then
      end_clean=1
    fi
    if [[ "${end_sha}" == "${start_sha}" && "${end_clean}" -eq 1 ]]; then
      end_tree="$(git -C "${REPO_ROOT}" rev-parse "${end_sha}^{tree}" 2>/dev/null || true)"
      if [[ "${end_sha}" =~ ^[0-9a-f]{40}$ && "${end_tree}" =~ ^[0-9a-f]{40}$ ]]; then
        python3 - "${STAMP_FILE}" "${end_sha}" "${end_tree}" <<'PY'
import datetime, json, os, pathlib, sys, tempfile

stamp_path = pathlib.Path(sys.argv[1])
commit_sha = sys.argv[2]
tree_sha = sys.argv[3]
stamp_path.parent.mkdir(parents=True, exist_ok=True)
payload = {
    "commit": commit_sha,
    "tree": tree_sha,
    "target_env": "uat",
    "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
fd, tmp_name = tempfile.mkstemp(prefix=".last-green-act.", dir=str(stamp_path.parent))
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_name, stamp_path)
except Exception:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
    raise
PY
        echo "==> Recorded green UAT stamp for ${end_sha:0:7} at ${STAMP_FILE}"
      fi
    fi
  elif [[ "${act_rc}" -ne 0 && -f "${STAMP_FILE}" && -n "${start_sha}" ]]; then
    local stamped_commit=""
    stamped_commit="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("commit",""))' "${STAMP_FILE}" 2>/dev/null || true)"
    if [[ "${stamped_commit}" == "${start_sha}" ]]; then
      rm -f "${STAMP_FILE}"
    fi
  fi

  echo "==> Timing (uat): preflight=$(elapsed_sec "${t_total0}" "${t_pre1}"), act=$(elapsed_sec "${t_act0}" "${t_act1}"), total=$(elapsed_sec "${t_total0}" "${t_act1}")"
  return "${act_rc}"
}

_FAST_TMP_SHM=""
_FAST_WEB_PID=""
_FAST_WORKER_PID=""

cleanup_fast() {
  local pid
  for pid in "${_FAST_WEB_PID:-}" "${_FAST_WORKER_PID:-}"; do
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      kill "${pid}" 2>/dev/null || true
    fi
  done
  if [[ -n "${_FAST_TMP_SHM:-}" ]]; then
    rm -rf "${_FAST_TMP_SHM}"
  fi
}

cmd_fast() {
  require_docker
  require_cmd tofu
  require_cmd ansible-playbook
  require_cmd python3
  require_cmd node
  require_cmd curl

  local t_total0 t_pre1 t_tofu0 t_tofu1 t_ans0 t_ans1
  t_total0="$(now_mono)"

  [[ -f "${VAULT_PASS_FILE}" ]] || die "Missing vault password file ${VAULT_PASS_FILE}."

  local tofu_ver
  tofu_ver="$(tofu version 2>/dev/null | head -n 1 || true)"
  if ! python3 - "${tofu_ver}" <<'PY'
import re, sys
m = re.search(r"(\d+)\.(\d+)\.(\d+)", sys.argv[1])
if not m:
    raise SystemExit(1)
ver = tuple(int(x) for x in m.groups())
raise SystemExit(0 if ver >= (1, 10, 0) else 1)
PY
  then
    die "OpenTofu >= 1.10.0 required (found: ${tofu_ver:-unknown}). Run 'brew upgrade opentofu' to install OpenTofu >= 1.10.0."
  fi

  local only="${ONLY:-}"
  case "${only}" in
    ""|web|worker) ;;
    *) die "Invalid ONLY='${only}' (expected '', 'web', or 'worker')." ;;
  esac

  ensure_uat_up
  [[ -f "${KEY}" ]] || die "Missing SSH key ${KEY}. Run 'make uat-up' first."
  [[ -f "${KH}" ]] || die "Missing known_hosts ${KH}. Run 'make uat-up' first."

  if [[ "${VERIFY:-0}" == "1" ]]; then
    echo "==> Running VERIFY=1 pre-build checks (typecheck + test:all)..."
    (cd "${REPO_ROOT}" && npm run typecheck && npm run test:all)
  fi

  t_pre1="$(now_mono)"

  local dirty_suffix=""
  if [[ -n "$(git -C "${REPO_ROOT}" status --porcelain 2>/dev/null || true)" ]]; then
    dirty_suffix="+dirty"
  fi

  local web_ctx worker_ctx web_tag worker_tag
  web_ctx="$(node "${REPO_ROOT}/scripts/tools/image-context-hash.mjs" web)"
  worker_ctx="$(node "${REPO_ROOT}/scripts/tools/image-context-hash.mjs" worker)"
  web_tag="${web_ctx}"
  worker_tag="${worker_ctx}"

  local do_web=1 do_worker=1 web_status="" worker_status=""
  if [[ "${only}" == "web" ]]; then
    do_worker=0
    local deployed_worker
    deployed_worker="$(vm_deployed_tag "heimdall-enrichment-worker")"
    if [[ -n "${deployed_worker}" ]]; then
      worker_tag="${deployed_worker}"
    fi
    worker_status="skipped"
  elif [[ "${only}" == "worker" ]]; then
    do_web=0
    local deployed_web
    deployed_web="$(vm_deployed_tag "heimdall")"
    if [[ -n "${deployed_web}" ]]; then
      web_tag="${deployed_web}"
    fi
    web_status="skipped"
  fi

  if [[ "${do_web}" -eq 1 ]]; then
    if [[ "${FORCE_BUILD:-0}" != "1" ]] && registry_has_tag "heimdall-uat/heimdall" "${web_tag}"; then
      do_web=0
      web_status="reused"
      echo "==> Reusing localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${web_tag}"
    else
      web_status="rebuilt"
    fi
  fi

  if [[ "${do_worker}" -eq 1 ]]; then
    if [[ "${FORCE_BUILD:-0}" != "1" ]] && registry_has_tag "heimdall-uat/heimdall-enrichment-worker" "${worker_tag}"; then
      do_worker=0
      worker_status="reused"
      echo "==> Reusing localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${worker_tag}"
    else
      worker_status="rebuilt"
    fi
  fi

  _FAST_TMP_SHM="$(mktemp -d)"
  chmod 0700 "${_FAST_TMP_SHM}"
  trap cleanup_fast EXIT INT TERM

  export DOCKER_BUILDKIT=1
  local no_cache_flag=""
  if [[ "${NO_CACHE:-0}" == "1" ]]; then
    no_cache_flag="--no-cache"
  fi

  if [[ "${do_web}" -eq 1 ]]; then
    echo "==> Building & pushing heimdall-uat/heimdall:${web_tag}${dirty_suffix}..."
    (
      t0="$(python3 -c 'import time; print(f"{time.monotonic():.2f}")')"
      if [[ -n "${no_cache_flag}" ]]; then
        docker build "${no_cache_flag}" -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${web_tag}" -f "${REPO_ROOT}/Dockerfile" "${REPO_ROOT}"
      else
        docker build -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${web_tag}" -f "${REPO_ROOT}/Dockerfile" "${REPO_ROOT}"
      fi
      docker push "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${web_tag}"
      t1="$(python3 -c 'import time; print(f"{time.monotonic():.2f}")')"
      python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[2]) - float(sys.argv[1])):.1f}s")' "${t0}" "${t1}" > "${_FAST_TMP_SHM}/web.sec"
    ) > "${_FAST_TMP_SHM}/web.log" 2>&1 &
    _FAST_WEB_PID=$!
  fi

  if [[ "${do_worker}" -eq 1 ]]; then
    echo "==> Building & pushing heimdall-uat/heimdall-enrichment-worker:${worker_tag}${dirty_suffix}..."
    (
      t0="$(python3 -c 'import time; print(f"{time.monotonic():.2f}")')"
      if [[ -n "${no_cache_flag}" ]]; then
        docker build "${no_cache_flag}" -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${worker_tag}" -f "${REPO_ROOT}/services/enrichment-worker/Dockerfile" "${REPO_ROOT}/services/enrichment-worker"
      else
        docker build -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${worker_tag}" -f "${REPO_ROOT}/services/enrichment-worker/Dockerfile" "${REPO_ROOT}/services/enrichment-worker"
      fi
      docker push "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${worker_tag}"
      t1="$(python3 -c 'import time; print(f"{time.monotonic():.2f}")')"
      python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[2]) - float(sys.argv[1])):.1f}s")' "${t0}" "${t1}" > "${_FAST_TMP_SHM}/worker.sec"
    ) > "${_FAST_TMP_SHM}/worker.log" 2>&1 &
    _FAST_WORKER_PID=$!
  fi

  local build_rc=0
  if [[ -n "${_FAST_WEB_PID}" ]]; then
    set +e
    wait "${_FAST_WEB_PID}"
    local web_rc=$?
    set -e
    _FAST_WEB_PID=""
    if [[ "${web_rc}" -ne 0 ]]; then
      echo "ERROR: web build/push failed:" >&2
      cat "${_FAST_TMP_SHM}/web.log" >&2
      build_rc=1
    else
      cat "${_FAST_TMP_SHM}/web.log"
    fi
  fi
  if [[ -n "${_FAST_WORKER_PID}" ]]; then
    set +e
    wait "${_FAST_WORKER_PID}"
    local worker_rc=$?
    set -e
    _FAST_WORKER_PID=""
    if [[ "${worker_rc}" -ne 0 ]]; then
      echo "ERROR: worker build/push failed:" >&2
      cat "${_FAST_TMP_SHM}/worker.log" >&2
      build_rc=1
    else
      cat "${_FAST_TMP_SHM}/worker.log"
    fi
  fi
  if [[ "${build_rc}" -ne 0 ]]; then
    return "${build_rc}"
  fi

  local web_sec="0.0s" worker_sec="0.0s"
  [[ -f "${_FAST_TMP_SHM}/web.sec" ]] && web_sec="$(cat "${_FAST_TMP_SHM}/web.sec")"
  [[ -f "${_FAST_TMP_SHM}/worker.sec" ]] && worker_sec="$(cat "${_FAST_TMP_SHM}/worker.sec")"

  t_tofu0="$(now_mono)"
  cp "${VAULT_PASS_FILE}" "${_FAST_TMP_SHM}/vault_pass"
  chmod 0600 "${_FAST_TMP_SHM}/vault_pass"

  export CI_GHCR_USERNAME="${CI_GHCR_USERNAME:-${USER:-deploy}}"
  export CI_GHCR_TOKEN="${CI_GHCR_TOKEN:-local-fast-unused}"

  local ans_py
  ans_py="$(resolve_ansible_python)"
  "${ans_py}" "${REPO_ROOT}/infra/ansible/scripts/prepare-tofu-from-vault.py" \
    --emit-config \
    --env uat \
    --shm-dir "${_FAST_TMP_SHM}"

  local state_pass
  state_pass="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["state_passphrase"])' "${_FAST_TMP_SHM}/tfvars.json")"
  export TF_VAR_state_passphrase="${state_pass}"
  export TF_DATA_DIR="${TF_UAT_DATA_DIR}"
  export TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-${XDG_CACHE_HOME:-${HOME}/.cache}/opentofu/plugin-cache}"
  mkdir -p "${TF_DATA_DIR}" "${TF_PLUGIN_CACHE_DIR}"

  tofu -chdir="${REPO_ROOT}/infra/terraform" init -input=false -reconfigure -backend-config="${_FAST_TMP_SHM}/backend.hcl"
  tofu -chdir="${REPO_ROOT}/infra/terraform" output -json | "${ans_py}" "${REPO_ROOT}/infra/ansible/scripts/prepare-tofu-from-vault.py" \
    --merge-outputs \
    --shm-dir "${_FAST_TMP_SHM}"
  t_tofu1="$(now_mono)"

  t_ans0="$(now_mono)"
  local sync_r2 verify_wal verify_tunnel profile_on
  sync_r2="$(to_bool "${SYNC_R2:-0}")"
  verify_wal="$(to_bool "${VERIFY_WAL:-0}")"
  verify_tunnel="$(to_bool "${VERIFY_TUNNEL:-1}")"
  profile_on="${PROFILE:-0}"

  (
    cd "${REPO_ROOT}/infra/ansible"
    if [[ "${profile_on}" == "1" ]]; then
      export ANSIBLE_CALLBACKS_ENABLED=profile_tasks
    fi
    VPS_HOST="127.0.0.1" \
    VPS_PORT="${UAT_SSH_PORT}" \
    VPS_USER="deploy" \
    ANSIBLE_SSH_ARGS="-o ControlMaster=auto -o ControlPersist=300s -o ServerAliveInterval=15 -o ControlPath=${SSH_CONTROL_PATH} -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KH} -i ${KEY}" \
    ansible-playbook \
      -i "inventory/uat/hosts.yml" \
      --vault-password-file "${_FAST_TMP_SHM}/vault_pass" \
      -e "@${_FAST_TMP_SHM}/extra_vars.json" \
      -e "release_tag=${web_tag}" \
      -e "web_release_tag=${web_tag}" \
      -e "worker_release_tag=${worker_tag}" \
      -e "run_predeploy_r2_sync=${sync_r2}" \
      -e "verify_wal_backup=${verify_wal}" \
      -e "verify_public_tunnel=${verify_tunnel}" \
      "playbooks/deploy.yml"
  )
  t_ans1="$(now_mono)"

  python3 - "${LAST_DEPLOY_FILE}" "${web_tag}" "${worker_tag}" "${web_status}" "${worker_status}" "${dirty_suffix}" <<'PY'
import datetime, json, os, pathlib, sys, tempfile

dest = pathlib.Path(sys.argv[1])
dest.parent.mkdir(parents=True, exist_ok=True)
payload = {
    "web_tag": sys.argv[2],
    "worker_tag": sys.argv[3],
    "web_status": sys.argv[4],
    "worker_status": sys.argv[5],
    "dirty": bool(sys.argv[6]),
    "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
fd, tmp = tempfile.mkstemp(prefix=".last-deploy.", dir=str(dest.parent))
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, dest)
except Exception:
    if os.path.exists(tmp):
        os.unlink(tmp)
    raise
PY

  local web_desc="${web_status}${dirty_suffix}" worker_desc="${worker_status}${dirty_suffix}"
  if [[ "${web_status}" == "rebuilt" ]]; then
    web_desc="${web_desc} ${web_sec}"
  fi
  if [[ "${worker_status}" == "rebuilt" ]]; then
    worker_desc="${worker_desc} ${worker_sec}"
  fi
  echo "==> Timing (uat-fast): preflight=$(elapsed_sec "${t_total0}" "${t_pre1}"), web=${web_tag} (${web_desc}), worker=${worker_tag} (${worker_desc}), tofu=$(elapsed_sec "${t_tofu0}" "${t_tofu1}"), ansible=$(elapsed_sec "${t_ans0}" "${t_ans1}"), total=$(elapsed_sec "${t_total0}" "${t_ans1}")"
}

cmd_reset() {
  require_cmd limactl
  echo "==> Deleting Lima VM '${VM}' and resetting local UAT SSH/secrets..."
  limactl delete -f "${VM}" >/dev/null 2>&1 || true
  rm -f "${KH}" "${SECRETS}" "${STAMP_FILE}" "${LAST_DEPLOY_FILE}"
  cmd_up
}

cmd_down() {
  if command -v limactl >/dev/null 2>&1; then
    limactl stop "${VM}" >/dev/null 2>&1 || true
  fi
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    docker stop "${REGISTRY_CONTAINER}" >/dev/null 2>&1 || true
  fi
  echo "OK: Stopped ${VM} and ${REGISTRY_CONTAINER}."
}

probe_http() {
  local url="$1"
  local code
  if [[ "${url}" == https://* && -n "${SSL_CERT_FILE:-}" && -f "${SSL_CERT_FILE}" ]]; then
    code="$(curl --cacert "${SSL_CERT_FILE}" -sS -o /dev/null -w '%{http_code}' --max-time 5 "${url}" 2>/dev/null || echo "000")"
  else
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${url}" 2>/dev/null || echo "000")"
  fi
  printf "  %-38s -> HTTP %s\n" "${url}" "${code}"
}

cmd_status() {
  echo "=== Lima VM (${VM}) ==="
  if command -v limactl >/dev/null 2>&1; then
    limactl list "${VM}" || true
  else
    echo "limactl not installed"
  fi

  echo ""
  echo "=== Local OCI Registry (${REGISTRY_CONTAINER}) ==="
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    docker ps -a --filter "name=^${REGISTRY_CONTAINER}$" --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
  else
    echo "Docker daemon unreachable"
  fi

  echo ""
  echo "=== UAT Endpoints ==="
  probe_http "http://127.0.0.1:3100/login"
  probe_http "http://127.0.0.1:5602"
  probe_http "https://uat-heimdall.toesk.uk/login"

  if command -v limactl >/dev/null 2>&1 && [[ "$(limactl list --format '{{.Status}}' "${VM}" 2>/dev/null || true)" == "Running" && -f "${KEY}" && -f "${KH}" ]]; then
    echo ""
    echo "=== VM Runtime, Mesh Health & Disk ==="
    uat_ssh bash -s <<'REMOTE_STATUS' || true
set -euo pipefail
for name in heimdall heimdall-enrichment-worker heimdall-cloudflared; do
  docker inspect --format '  {{.Name}}: status={{.State.Status}} image={{.Config.Image}}' "$name" 2>/dev/null || echo "  /${name}: missing"
done
mesh_json="$(docker exec heimdall node -e "fetch('http://enrichment-worker:8090/health').then(r=>r.text()).then(t=>console.log(t)).catch(e=>{console.error(e);process.exit(1)})" 2>/dev/null || echo "unreachable")"
echo "  mesh /health: ${mesh_json}"
df -h / | awk 'NR==2 {printf "  VM root disk: %s used / %s total (%s full, %s avail)\n", $3, $2, $5, $4}'
REMOTE_STATUS
  fi
}

cmd_logs() {
  require_cmd ssh
  local tail_lines="${TAIL:-100}"
  local svc="${SVC:-}"
  [[ "${tail_lines}" =~ ^[0-9]+$ ]] || die "Invalid TAIL='${tail_lines}' (expected integer)."
  if [[ -n "${svc}" ]]; then
    [[ "${svc}" =~ ^[a-zA-Z0-9_-]+$ ]] || die "Invalid SVC='${svc}'."
  fi
  local remote_cmd="cd /opt/heimdall && docker compose -f docker-compose.yml -f docker-compose.prod.yml -f docker-compose.release.yml logs -f --tail=${tail_lines}"
  if [[ -n "${svc}" ]]; then
    remote_cmd="${remote_cmd} ${svc}"
  fi
  uat_ssh "${remote_cmd}"
}

cmd_ssh() {
  require_cmd ssh
  if [[ $# -gt 0 ]]; then
    uat_ssh "$@"
  else
    uat_ssh
  fi
}

cmd_prune() {
  require_docker
  require_cmd python3

  local vm_running=0
  if command -v limactl >/dev/null 2>&1 && [[ "$(limactl list --format '{{.Status}}' "${VM}" 2>/dev/null || true)" == "Running" && -f "${KEY}" && -f "${KH}" ]]; then
    vm_running=1
  fi

  local vm_keep_web="" vm_keep_worker=""
  if [[ "${vm_running}" -eq 1 ]]; then
    echo "==> Pruning unused Heimdall images inside VM '${VM}' (preserving active & previous release refs)..."
    local keep_dump keep_dump_file
    keep_dump_file="$(mktemp)"
    uat_ssh bash -s > "${keep_dump_file}" <<'REMOTE_PRUNE'
set -euo pipefail
KEEP_FILE="$(mktemp)"
trap 'rm -f "$KEEP_FILE"' EXIT
{
  docker ps -a --filter 'name=^/heimdall' --format '{{.Image}}' 2>/dev/null || true
  for rel in /opt/heimdall/docker-compose.release.yml /opt/heimdall/docker-compose.release.prev.yml; do
    if [ -f "$rel" ]; then
      sed -n 's/^[[:space:]]*image:[[:space:]]*["'\'']\{0,1\}\([^"'\''#[:space:]]*\)["'\'']\{0,1\}.*/\1/p' "$rel" || true
    fi
  done
} | sort -u > "$KEEP_FILE"

removed=0
while IFS= read -r ref; do
  [ -n "$ref" ] || continue
  case "$ref" in
    *heimdall*|*enrichment-worker*) ;;
    *) continue ;;
  esac
  case "$ref" in
    *:\<none\>|*\<none\>*) continue ;;
  esac
  if grep -qxF "$ref" "$KEEP_FILE"; then
    continue
  fi
  if docker rmi "$ref" >/dev/null 2>&1; then
    removed=$((removed + 1))
  fi
done < <(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null || true)

docker image prune -f >/dev/null 2>&1 || true
echo "VM_REMOVED=${removed}"
sed -n 's|.*heimdall-uat/heimdall:\([^"'\''[:space:]]*\).*|WEB=\1|p' /opt/heimdall/docker-compose.release.yml /opt/heimdall/docker-compose.release.prev.yml 2>/dev/null || true
sed -n 's|.*heimdall-uat/heimdall-enrichment-worker:\([^"'\''[:space:]]*\).*|WORKER=\1|p' /opt/heimdall/docker-compose.release.yml /opt/heimdall/docker-compose.release.prev.yml 2>/dev/null || true
REMOTE_PRUNE
    keep_dump="$(cat "${keep_dump_file}")"
    rm -f "${keep_dump_file}"
    echo "${keep_dump}" | grep '^VM_REMOVED=' || true
    vm_keep_web="$(echo "${keep_dump}" | sed -n 's/^WEB=//p' | tr '\n' ',' | sed 's/,$//')"
    vm_keep_worker="$(echo "${keep_dump}" | sed -n 's/^WORKER=//p' | tr '\n' ',' | sed 's/,$//')"
  else
    echo "==> Lima VM '${VM}' is not running; skipping VM image prune."
  fi

  if docker container inspect "${REGISTRY_CONTAINER}" >/dev/null 2>&1 && [[ "$(docker inspect -f '{{.State.Running}}' "${REGISTRY_CONTAINER}")" == "true" ]]; then
    local has_delete_env
    has_delete_env="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "${REGISTRY_CONTAINER}" 2>/dev/null | grep -cx 'REGISTRY_STORAGE_DELETE_ENABLED=true' || true)"
    if [[ "${has_delete_env}" != "1" ]]; then
      echo "WARNING: ${REGISTRY_CONTAINER} lacks REGISTRY_STORAGE_DELETE_ENABLED=true; run 'make uat-up' to enable registry manifest deletion & GC."
    else
      echo "==> Pruning stale tags from local OCI registry (127.0.0.1:${REGISTRY_HOST_PORT})..."
      python3 - "http://127.0.0.1:${REGISTRY_HOST_PORT}" "${MANIFEST_ACCEPT}" "${vm_keep_web}" "${vm_keep_worker}" <<'PY'
import json, sys, urllib.error, urllib.request

base_url, accept_hdr, keep_web_csv, keep_worker_csv = sys.argv[1:5]
repos = {
    "heimdall-uat/heimdall": [t for t in keep_web_csv.split(",") if t],
    "heimdall-uat/heimdall-enrichment-worker": [t for t in keep_worker_csv.split(",") if t],
}

def req(path, method="GET", headers=None):
    r = urllib.request.Request(f"{base_url}{path}", method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return 404, {}, b""
        raise

for repo, vm_keep in repos.items():
    code, _, body = req(f"/v2/{repo}/tags/list")
    if code == 404 or not body:
        print(f"  {repo}: no tags")
        continue
    tags = (json.loads(body.decode("utf-8")).get("tags") or [])
    if not tags:
        print(f"  {repo}: 0 tags")
        continue

    tag_info = []
    for tag in tags:
        m_code, hdrs, m_body = req(f"/v2/{repo}/manifests/{tag}", method="GET", headers={"Accept": accept_hdr})
        if m_code != 200:
            continue
        digest = hdrs.get("Docker-Content-Digest") or hdrs.get("docker-content-digest")
        created = ""
        try:
            m_json = json.loads(m_body.decode("utf-8"))
            cfg_digest = (m_json.get("config") or {}).get("digest")
            if cfg_digest:
                b_code, _, b_body = req(f"/v2/{repo}/blobs/{cfg_digest}")
                if b_code == 200:
                    created = json.loads(b_body.decode("utf-8")).get("created") or ""
        except Exception:
            pass
        tag_info.append((created, tag, digest))

    keep_tags = set(vm_keep)
    if not keep_tags:
        sorted_tags = sorted(tag_info, key=lambda x: (x[0], x[1]), reverse=True)
        keep_tags = {item[1] for item in sorted_tags[:3]}

    keep_digests = {digest for _, tag, digest in tag_info if tag in keep_tags and digest}
    deleted = 0
    for _, tag, digest in tag_info:
        if tag in keep_tags or not digest or digest in keep_digests:
            continue
        d_code, _, _ = req(f"/v2/{repo}/manifests/{digest}", method="DELETE")
        if d_code in (200, 202):
            deleted += 1
            keep_digests.add(digest)
    print(f"  {repo}: kept {len(keep_tags)} tag(s), deleted {deleted} unreferenced manifest digest(s)")
PY
      docker exec "${REGISTRY_CONTAINER}" bin/registry garbage-collect --delete-untagged /etc/docker/registry/config.yml
    fi
  else
    echo "==> Local OCI registry '${REGISTRY_CONTAINER}' is not running; skipping registry GC."
  fi

  if [[ "${PRUNE_ACT:-0}" == "1" ]]; then
    echo "==> Cleaning exited act containers and ~/.cache/act{,cache} (PRUNE_ACT=1)..."
    local exited_ids
    exited_ids="$(docker ps -aq --filter 'name=^/act-' --filter 'status=exited' || true)"
    if [[ -n "${exited_ids}" ]]; then
      echo "${exited_ids}" | xargs docker rm -f >/dev/null || true
    fi
    rm -rf "${HOME}/.cache/act" "${HOME}/.cache/actcache"
  fi
}

cmd_rollback() {
  require_cmd ansible-playbook
  require_cmd python3
  [[ -f "${KEY}" ]] || die "Missing SSH key ${KEY}. Run 'make uat-up' first."
  [[ -f "${KH}" ]] || die "Missing known_hosts ${KH}. Run 'make uat-up' first."
  [[ -f "${VAULT_PASS_FILE}" ]] || die "Missing vault password file ${VAULT_PASS_FILE}."

  local tag="${TAG:-}"
  local from_daily="${FROM_DAILY:-}"
  [[ -n "${tag}" && "${tag}" != "main" ]] || die "Pass an explicit UAT tag: make uat-rollback TAG=<tag> [FROM_DAILY=YYYY-MM-DD]"
  if [[ -n "${from_daily}" ]]; then
    [[ "${from_daily}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "Invalid FROM_DAILY='${from_daily}' (expected YYYY-MM-DD)."
  fi

  (
    cd "${REPO_ROOT}/infra/ansible"
    VPS_HOST="127.0.0.1" \
    VPS_PORT="${UAT_SSH_PORT}" \
    VPS_USER="deploy" \
    ANSIBLE_SSH_ARGS="-o ControlMaster=auto -o ControlPersist=300s -o ServerAliveInterval=15 -o ControlPath=${SSH_CONTROL_PATH} -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KH} -i ${KEY}" \
    ansible-playbook \
      -i "inventory/uat/hosts.yml" \
      --vault-password-file "${VAULT_PASS_FILE}" \
      -e "rollback_tag=${tag}" \
      -e "restore_from_daily=${from_daily}" \
      "playbooks/rollback.yml"
  )
}

usage() {
  cat <<'EOF'
Usage: ./infra/uat/uat-ctl.sh <command> [args]

Commands:
  up                 Start local :5050 registry + Lima Ubuntu 26.04 VM and generate .act.secrets
  seed-r2 [--yes]    Clone r2:heimdall/live -> r2:heimdall/uat (excluding /backups/**)
  act [act args...]  Run full GitHub Actions pipeline via act (auto-starts UAT box & seeds R2 on first run)
  fast               Build/push changed :5050 images in parallel + OpenTofu + fast Ansible deploy.yml
  logs               Stream UAT container logs (SVC=heimdall|enrichment-worker|cloudflared TAIL=100)
  ssh [cmd...]       Open SSH session (or run command) on Lima UAT VM as deploy@127.0.0.1:2222
  prune              Prune unused VM/registry images & run registry GC (PRUNE_ACT=1 cleans act caches)
  rollback           Roll back UAT to TAG=<tag> (optional FROM_DAILY=YYYY-MM-DD)
  reset              Delete & recreate the Lima VM cleanly (make uat-clean calls reset then act)
  down               Stop the Lima VM and local OCI registry container
  status             Show VM, registry container, runtime/mesh health, and UAT endpoint HTTP statuses
EOF
}

SUBCMD="${1:-}"
if [[ -z "${SUBCMD}" ]]; then
  usage
  exit 1
fi
shift

case "${SUBCMD}" in
  up) cmd_up "$@" ;;
  seed-r2) cmd_seed_r2 "$@" ;;
  act) cmd_act "$@" ;;
  fast) cmd_fast "$@" ;;
  logs) cmd_logs "$@" ;;
  ssh) cmd_ssh "$@" ;;
  prune) cmd_prune "$@" ;;
  rollback) cmd_rollback "$@" ;;
  reset) cmd_reset "$@" ;;
  down) cmd_down "$@" ;;
  status) cmd_status "$@" ;;
  -h|--help|help) usage ;;
  *)
    echo "Unknown command: ${SUBCMD}" >&2
    usage
    exit 1
    ;;
esac

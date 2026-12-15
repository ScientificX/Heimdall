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

  # 1. Start local OCI registry (127.0.0.1:5050 -> registry:2)
  if docker container inspect "${REGISTRY_CONTAINER}" >/dev/null 2>&1; then
    if [[ "$(docker inspect -f '{{.State.Running}}' "${REGISTRY_CONTAINER}")" != "true" ]]; then
      echo "==> Starting existing ${REGISTRY_CONTAINER}..."
      docker start "${REGISTRY_CONTAINER}" >/dev/null
    fi
  else
    echo "==> Creating local OCI registry (${REGISTRY_CONTAINER} on 127.0.0.1:${REGISTRY_HOST_PORT})..."
    docker run -d \
      --name "${REGISTRY_CONTAINER}" \
      --restart unless-stopped \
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
  ensure_uat_up
  ensure_r2_seeded
  [[ -f "${SECRETS}" ]] || die "Missing ${SECRETS}. Run './infra/uat/uat-ctl.sh up' first."

  local sock
  sock="$(resolve_act_docker_socket)"

  exec act workflow_dispatch \
    -W "${REPO_ROOT}/.github/workflows/ci-cd.yml" \
    --input target_env=uat \
    --secret-file "${SECRETS}" \
    -P ubuntu-latest=catthehacker/ubuntu:act-24.04 \
    --container-architecture linux/arm64 \
    --container-daemon-socket "${sock}" \
    "$@"
}

_FAST_TMP_SHM=""

cmd_fast() {
  require_docker
  require_cmd tofu
  require_cmd ansible-playbook
  require_cmd python3

  [[ -f "${KEY}" ]] || die "Missing SSH key ${KEY}. Run 'make uat-up' first."
  [[ -f "${KH}" ]] || die "Missing known_hosts ${KH}. Run 'make uat-up' first."
  [[ -f "${VAULT_PASS_FILE}" ]] || die "Missing vault password file ${VAULT_PASS_FILE}."

  local short_sha epoch tag
  short_sha="$(git -C "${REPO_ROOT}" rev-parse --short=7 HEAD 2>/dev/null || echo "dev0000")"
  epoch="$(date +%s)"
  tag="uat-local-${short_sha}-${epoch}"

  echo "==> Building & pushing UAT images (${tag}) to localhost:${REGISTRY_HOST_PORT}..."
  docker build -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${tag}" -f "${REPO_ROOT}/Dockerfile" "${REPO_ROOT}"
  docker push "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall:${tag}"
  docker build -t "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${tag}" -f "${REPO_ROOT}/services/enrichment-worker/Dockerfile" "${REPO_ROOT}/services/enrichment-worker"
  docker push "localhost:${REGISTRY_HOST_PORT}/heimdall-uat/heimdall-enrichment-worker:${tag}"

  _FAST_TMP_SHM="$(mktemp -d)"
  chmod 0700 "${_FAST_TMP_SHM}"
  trap 'rm -rf "${_FAST_TMP_SHM:-}" "${REPO_ROOT}/infra/terraform/env.auto.tfvars.json"' EXIT

  cp "${VAULT_PASS_FILE}" "${_FAST_TMP_SHM}/vault_pass"
  chmod 0600 "${_FAST_TMP_SHM}/vault_pass"

  export CI_GHCR_USERNAME="${CI_GHCR_USERNAME:-${USER:-deploy}}"
  export CI_GHCR_TOKEN="${CI_GHCR_TOKEN:-local-fast-unused}"

  python3 "${REPO_ROOT}/infra/ansible/scripts/prepare-tofu-from-vault.py" \
    --emit-config \
    --env uat \
    --shm-dir "${_FAST_TMP_SHM}"

  cp "${_FAST_TMP_SHM}/tfvars.json" "${REPO_ROOT}/infra/terraform/env.auto.tfvars.json"
  chmod 0600 "${REPO_ROOT}/infra/terraform/env.auto.tfvars.json"
  local state_pass
  state_pass="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["state_passphrase"])' "${_FAST_TMP_SHM}/tfvars.json")"
  export TF_VAR_state_passphrase="${state_pass}"

  tofu -chdir="${REPO_ROOT}/infra/terraform" init -input=false -reconfigure -backend-config="${_FAST_TMP_SHM}/backend.hcl"
  tofu -chdir="${REPO_ROOT}/infra/terraform" output -json | python3 "${REPO_ROOT}/infra/ansible/scripts/prepare-tofu-from-vault.py" \
    --merge-outputs \
    --shm-dir "${_FAST_TMP_SHM}"

  (
    cd "${REPO_ROOT}/infra/ansible"
    VPS_HOST="127.0.0.1" \
    VPS_PORT="${UAT_SSH_PORT}" \
    VPS_USER="deploy" \
    ANSIBLE_SSH_ARGS="-o ControlMaster=auto -o ControlPersist=60s -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KH} -i ${KEY}" \
    ansible-playbook \
      -i "inventory/uat/hosts.yml" \
      --vault-password-file "${_FAST_TMP_SHM}/vault_pass" \
      -e "@${_FAST_TMP_SHM}/extra_vars.json" \
      -e "release_tag=${tag}" \
      "playbooks/deploy.yml"
  )
}

cmd_reset() {
  require_cmd limactl
  echo "==> Deleting Lima VM '${VM}' and resetting local UAT SSH/secrets..."
  limactl delete -f "${VM}" >/dev/null 2>&1 || true
  rm -f "${KH}" "${SECRETS}"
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
  local -a extra=()
  if [[ "${url}" == https://* && -n "${SSL_CERT_FILE:-}" && -f "${SSL_CERT_FILE}" ]]; then
    extra+=(--cacert "${SSL_CERT_FILE}")
  fi
  local code
  code="$(curl "${extra[@]}" -sS -o /dev/null -w '%{http_code}' --max-time 5 "${url}" 2>/dev/null || echo "000")"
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
}

usage() {
  cat <<'EOF'
Usage: ./infra/uat/uat-ctl.sh <command> [args]

Commands:
  up                 Start local :5050 registry + Lima Ubuntu 26.04 VM and generate .act.secrets
  seed-r2 [--yes]    Clone r2:heimdall/live -> r2:heimdall/uat (excluding /backups/**)
  act [act args...]  Run full GitHub Actions pipeline via act (auto-starts UAT box & seeds R2 on first run)
  fast               Build/push local :5050 images and run Ansible deploy.yml without verify/tofu apply
  reset              Delete & recreate the Lima VM cleanly (make uat-clean calls reset then act)
  down               Stop the Lima VM and local OCI registry container
  status             Show VM, registry container, and UAT endpoint HTTP statuses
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

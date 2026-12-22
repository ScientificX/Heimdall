#!/usr/bin/env bash
# Idempotent, non-interactive development environment bootstrap for Heimdall.
# Installs Node dependencies, Python 3.11 CV enrichment worker venv, PyYAML,
# OpenTofu 1.10, and Ansible Core + Galaxy collections without touching ./data/.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

LOCAL_BIN="$HOME/.local/bin"
LOCAL_VENVS="$HOME/.local/venvs"
WORKER_DIR="$REPO_ROOT/services/enrichment-worker"
WORKER_VENV="$WORKER_DIR/.venv"
ANSIBLE_VENV="$LOCAL_VENVS/ansible"
TOFU_VERSION="1.10.10"

mkdir -p "$LOCAL_BIN" "$LOCAL_VENVS"
export PATH="$LOCAL_BIN:$PATH"

# Persist PATH and HEIMDALL_PYTHON_BIN for non-interactive shells sourcing ~/.bashrc.
if [[ -f "$HOME/.bashrc" ]]; then
  if [[ "$(uname -s)" == "Linux" ]]; then
    sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
  fi
  PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
  PYBIN_LINE="export HEIMDALL_PYTHON_BIN=\"$WORKER_VENV/bin/python3\""
  grep -qxF "$PATH_LINE" "$HOME/.bashrc" || printf '\n%s\n' "$PATH_LINE" >> "$HOME/.bashrc"
  grep -qxF "$PYBIN_LINE" "$HOME/.bashrc" || printf '%s\n' "$PYBIN_LINE" >> "$HOME/.bashrc"
fi

# 1. Web app dependencies (Node 22+ required for built-in node:sqlite)
echo "==> Installing Node dependencies (npm ci)"
npm ci --no-audit --no-fund

# 2. Python 3.11 CV enrichment worker virtualenv (matches CI verify-worker)
echo "==> Setting up Python 3.11 enrichment worker environment"
if command -v uv >/dev/null 2>&1; then
  if [[ ! -x "$WORKER_VENV/bin/python" ]] || ! "$WORKER_VENV/bin/python" -c 'import sys; assert sys.version_info[:2] == (3, 11)' >/dev/null 2>&1; then
    uv venv --python 3.11 --clear "$WORKER_VENV"
  fi
  uv pip install --python "$WORKER_VENV/bin/python" -r "$WORKER_DIR/requirements-dev.txt"
else
  PY_BIN="$(command -v python3.11 || command -v python3)"
  if [[ ! -x "$WORKER_VENV/bin/python" ]]; then
    "$PY_BIN" -m venv "$WORKER_VENV"
  fi
  "$WORKER_VENV/bin/pip" install -q -r "$WORKER_DIR/requirements-dev.txt"
fi

ln -sfn "$WORKER_VENV/bin/pytest" "$LOCAL_BIN/pytest"
ln -sfn "$WORKER_VENV/bin/uvicorn" "$LOCAL_BIN/uvicorn"
ln -sfn "$WORKER_VENV" /tmp/heimdall-worker-venv

# 3. PyYAML for system python3 (required by `make vault-check`)
if ! python3 -c "import yaml" >/dev/null 2>&1; then
  echo "==> Installing PyYAML for system python3"
  python3 -m pip install -q --no-input pyyaml 2>/dev/null || python3 -m pip install -q --user --no-input pyyaml
fi

# 4. OpenTofu 1.10 (matches CI verify-iac and infra/terraform/versions.tf)
if ! command -v tofu >/dev/null 2>&1; then
  echo "==> Installing OpenTofu v${TOFU_VERSION}"
  OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$(uname -m)" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) echo "Unsupported architecture for OpenTofu: $(uname -m)" >&2; exit 1 ;;
  esac
  TOFU_TMP="$(mktemp -d)"
  trap 'rm -rf "${TOFU_TMP:-}"' EXIT
  curl -fsSL "https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/tofu_${TOFU_VERSION}_${OS}_${ARCH}.tar.gz" \
    -o "$TOFU_TMP/tofu.tar.gz"
  tar -xzf "$TOFU_TMP/tofu.tar.gz" -C "$TOFU_TMP" tofu
  install -m 0755 "$TOFU_TMP/tofu" "$LOCAL_BIN/tofu"
  rm -rf "$TOFU_TMP"
  trap - EXIT
fi

# 5. Ansible Core + Galaxy collections (matches CI verify-iac)
echo "==> Setting up Ansible Core and Galaxy collections"
if command -v uv >/dev/null 2>&1; then
  if [[ ! -x "$ANSIBLE_VENV/bin/ansible-playbook" ]]; then
    uv venv --clear "$ANSIBLE_VENV"
    uv pip install --python "$ANSIBLE_VENV/bin/python" ansible-core
  fi
else
  if [[ ! -x "$ANSIBLE_VENV/bin/ansible-playbook" ]]; then
    python3 -m venv "$ANSIBLE_VENV"
    "$ANSIBLE_VENV/bin/pip" install -q --no-input ansible-core
  fi
fi

for tool in ansible ansible-playbook ansible-vault ansible-galaxy; do
  ln -sfn "$ANSIBLE_VENV/bin/$tool" "$LOCAL_BIN/$tool"
done

"$LOCAL_BIN/ansible-galaxy" collection install -r "$REPO_ROOT/infra/ansible/requirements.yml"

echo "==> Heimdall dev environment ready."

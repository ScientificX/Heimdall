#!/usr/bin/env python3
"""
Bridges Ansible Vault (`vars.yml` + `!vault` `vault.yml`) and OpenTofu inside
ephemeral `/dev/shm` RAM storage during GitHub Actions `deploy-prod` (or local runs).

Modes:
  1. `--emit-config`: Decrypts `heimdall-prod` inventory vars via `ansible-inventory`
     in memory and writes `<shm>/backend.hcl` + `<shm>/prod.tfvars.json` (mode 0600).
  2. `--merge-outputs`: Reads `tofu output -json` from stdin and writes `<shm>/extra_vars.json`
     (mode 0600) passing `cloudflared_tunnel_id`, `vault_tunnel_credentials_json`, and
     ephemeral GHCR pull credentials straight into `ansible-playbook`.

Never prints secret values to stdout or stderr.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys


def write_0600(path: pathlib.Path, content: str) -> None:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)


def find_ansible_inventory() -> str:
    candidates = [
        shutil.which("ansible-inventory"),
        str(pathlib.Path.home() / ".local/bin/ansible-inventory"),
    ]
    for c in candidates:
        if c and pathlib.Path(c).is_file():
            return c
    raise RuntimeError("ansible-inventory binary not found in PATH.")


def emit_config(ansible_dir: pathlib.Path, shm_dir: pathlib.Path) -> int:
    vault_pass = shm_dir / "vault_pass"
    if not vault_pass.is_file():
        print(f"Error: Missing vault password file at {vault_pass}", file=sys.stderr)
        return 1

    inv_bin = find_ansible_inventory()
    proc = subprocess.run(
        [
            inv_bin,
            "-i",
            str(ansible_dir / "inventory/prod/hosts.yml"),
            "--vault-password-file",
            str(vault_pass),
            "--host",
            "heimdall-prod",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    hostvars = json.loads(proc.stdout.decode("utf-8"))

    required = [
        "cloudflare_account_id",
        "cloudflare_zone_id",
        "vault_r2_endpoint",
        "vault_r2_access_key_id",
        "vault_r2_secret_access_key",
        "vault_cloudflare_api_token",
        "vault_tofu_state_passphrase",
    ]
    missing = [k for k in required if not str(hostvars.get(k) or "").strip()]
    if missing:
        print(f"Error: Missing required OpenTofu variables in vars.yml/vault.yml: {', '.join(missing)}", file=sys.stderr)
        return 1

    r2_bucket = str(hostvars.get("r2_bucket") or "heimdall").strip()
    r2_endpoint = str(hostvars["vault_r2_endpoint"]).strip()
    r2_ak = str(hostvars["vault_r2_access_key_id"]).strip()
    r2_sk = str(hostvars["vault_r2_secret_access_key"]).strip()

    backend_hcl = (
        f'bucket = {json.dumps(r2_bucket)}\n'
        f'key    = "infra/tfstate/prod/terraform.tfstate"\n'
        f'region = "auto"\n'
        f"use_lockfile = true\n"
        f"endpoints = {{\n"
        f"  s3 = {json.dumps(r2_endpoint)}\n"
        f"}}\n"
        f"access_key = {json.dumps(r2_ak)}\n"
        f"secret_key = {json.dumps(r2_sk)}\n"
        f"skip_credentials_validation = true\n"
        f"skip_metadata_api_check     = true\n"
        f"skip_region_validation      = true\n"
        f"skip_requesting_account_id  = true\n"
        f"skip_s3_checksum            = true\n"
        f"use_path_style              = true\n"
    )
    write_0600(shm_dir / "backend.hcl", backend_hcl)

    tfvars = {
        "cloudflare_api_token": str(hostvars["vault_cloudflare_api_token"]).strip(),
        "cloudflare_r2_api_token": str(hostvars.get("vault_cloudflare_r2_api_token") or "").strip(),
        "cloudflare_account_id": str(hostvars["cloudflare_account_id"]).strip(),
        "cloudflare_zone_id": str(hostvars["cloudflare_zone_id"]).strip(),
        "hostname": str(hostvars.get("heimdall_domain") or "heimdall.toesk.uk").strip(),
        "tunnel_name": str(hostvars.get("cloudflare_tunnel_name") or "heimdall-vps").strip(),
        "r2_bucket_name": r2_bucket,
        "r2_jurisdiction": str(hostvars.get("r2_jurisdiction") or "default").strip(),
        "daily_backup_retention_days": int(hostvars.get("daily_backup_retention_days") or 60),
        "enable_cache_bypass_ruleset": bool(hostvars.get("enable_cache_bypass_ruleset", False)),
        "enable_auth_ratelimit": bool(hostvars.get("enable_auth_ratelimit", False)),
        "state_passphrase": str(hostvars["vault_tofu_state_passphrase"]).strip(),
    }
    write_0600(shm_dir / "prod.tfvars.json", json.dumps(tfvars, indent=2) + "\n")
    print("OK: Prepared /dev/shm OpenTofu backend.hcl and prod.tfvars.json (0600) from Ansible Vault.")
    return 0


def merge_outputs(shm_dir: pathlib.Path) -> int:
    outputs = json.loads(sys.stdin.read())
    tunnel_id = str(outputs["tunnel_id"]["value"]).strip()
    tunnel_creds_json = str(outputs["tunnel_credentials_json"]["value"]).strip()
    parsed_creds = json.loads(tunnel_creds_json)
    if parsed_creds.get("TunnelID") != tunnel_id:
        raise RuntimeError("OpenTofu tunnel_credentials_json TunnelID mismatch.")

    extra = {
        "cloudflared_tunnel_id": tunnel_id,
        "vault_tunnel_credentials_json": tunnel_creds_json,
        "ci_ghcr_username": os.environ.get("CI_GHCR_USERNAME", ""),
        "ci_ghcr_token": os.environ.get("CI_GHCR_TOKEN", ""),
    }
    write_0600(shm_dir / "extra_vars.json", json.dumps(extra) + "\n")
    print(f"OK: Bridged OpenTofu Tunnel {tunnel_id} + synthesized credentials into /dev/shm/extra_vars.json (0600).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--shm-dir", required=True)
    parser.add_argument(
        "--ansible-dir",
        default=str(pathlib.Path(__file__).resolve().parents[1]),
    )
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--emit-config", action="store_true")
    group.add_argument("--merge-outputs", action="store_true")
    args = parser.parse_args()

    shm = pathlib.Path(args.shm_dir)
    if args.emit_config:
        return emit_config(pathlib.Path(args.ansible_dir), shm)
    return merge_outputs(shm)


if __name__ == "__main__":
    raise SystemExit(main())

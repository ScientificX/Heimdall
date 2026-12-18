#!/usr/bin/env python3
"""
Bridges Ansible Vault (`vars.yml` + `!vault` `vault.yml`) and OpenTofu inside
ephemeral `/dev/shm` RAM storage during GitHub Actions `deploy-prod` (or local runs).

Handles both Ansible <=2.18 decrypted strings and Ansible 2.19+ `{"__ansible_vault": "..."}`
wrapped JSON objects emitted by `ansible-inventory --host`. Never prints secret values.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
from typing import Any


def write_0600(path: pathlib.Path, content: str) -> None:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)


def parse_bool(val: Any, default: bool) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        low = val.strip().lower()
        if low in ("true", "yes", "1"):
            return True
        if low in ("false", "no", "0", ""):
            return False
    raise RuntimeError(f"Invalid boolean value: {val!r}")


def find_ansible_bin(name: str) -> str:
    candidates = [
        shutil.which(name),
        str(pathlib.Path.home() / ".local/bin" / name),
    ]
    for c in candidates:
        if c and pathlib.Path(c).is_file():
            return c
    raise RuntimeError(f"{name} binary not found in PATH.")


def build_vault_lib(vault_pass: pathlib.Path) -> Any | None:
    """Load Ansible's VaultLib once for fast in-process decryption when `ansible` is importable."""
    try:
        from ansible.parsing.vault import VaultLib, VaultSecret
    except Exception:
        return None
    secret_bytes = vault_pass.read_bytes().rstrip(b"\r\n")
    if not secret_bytes:
        raise RuntimeError(f"Vault password file is empty: {vault_pass}")
    return VaultLib([("default", VaultSecret(secret_bytes))])


def unwrap_vault_value(
    val: Any,
    vault_bin: str | None,
    vault_pass: pathlib.Path,
    vault_lib: Any | None = None,
) -> str:
    """Unwrap plain strings or `{'__ansible_vault': '$ANSIBLE_VAULT;...'}` dicts via VaultLib or `ansible-vault decrypt`."""
    if val is None:
        return ""
    ciphertext: str | None = None
    if isinstance(val, dict) and "__ansible_vault" in val:
        ciphertext = str(val["__ansible_vault"])
    elif isinstance(val, str) and val.lstrip().startswith("$ANSIBLE_VAULT;"):
        ciphertext = val

    if ciphertext is not None:
        if vault_lib is not None:
            decrypted = vault_lib.decrypt(ciphertext.strip().encode("utf-8"))
            return decrypted.decode("utf-8") if isinstance(decrypted, bytes) else str(decrypted)
        resolved_vault_bin = vault_bin or find_ansible_bin("ansible-vault")
        dec = subprocess.run(
            [
                resolved_vault_bin,
                "decrypt",
                "--vault-password-file",
                str(vault_pass),
                "--output",
                "-",
                "-",
            ],
            input=ciphertext.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        return dec.stdout.decode("utf-8")

    if isinstance(val, dict):
        raise RuntimeError(f"Unexpected dict value while unwrapping scalar: keys={list(val.keys())}")
    return str(val)


def emit_config(ansible_dir: pathlib.Path, shm_dir: pathlib.Path, env_name: str) -> int:
    vault_pass = shm_dir / "vault_pass"
    if not vault_pass.is_file():
        print(f"Error: Missing vault password file at {vault_pass}", file=sys.stderr)
        return 1

    inv_bin = find_ansible_bin("ansible-inventory")
    vault_lib = build_vault_lib(vault_pass)
    vault_bin = None if vault_lib is not None else find_ansible_bin("ansible-vault")
    proc = subprocess.run(
        [
            inv_bin,
            "-i",
            str(ansible_dir / f"inventory/{env_name}/hosts.yml"),
            "--vault-password-file",
            str(vault_pass),
            "--host",
            f"heimdall-{env_name}",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    raw_hostvars = json.loads(proc.stdout.decode("utf-8"))

    def get_str(key: str, default: str = "") -> str:
        if key not in raw_hostvars or raw_hostvars[key] is None:
            return default
        return unwrap_vault_value(raw_hostvars[key], vault_bin, vault_pass, vault_lib=vault_lib).strip()

    required = [
        "cloudflare_account_id",
        "cloudflare_zone_id",
        "vault_r2_endpoint",
        "vault_r2_access_key_id",
        "vault_r2_secret_access_key",
        "vault_cloudflare_api_token",
        "vault_tofu_state_passphrase",
    ]
    resolved = {k: get_str(k) for k in required}
    missing = [k for k, v in resolved.items() if not v]
    if missing:
        print(f"Error: Missing required OpenTofu variables in vars.yml/vault.yml: {', '.join(missing)}", file=sys.stderr)
        return 1

    for k, v in resolved.items():
        if "$ANSIBLE_VAULT" in v or "__ansible_vault" in v:
            raise RuntimeError(f"Variable {k} remained encrypted after unwrap_vault_value!")

    r2_endpoint = resolved["vault_r2_endpoint"]
    if not r2_endpoint.startswith("https://") or "{" in r2_endpoint:
        raise RuntimeError("Resolved vault_r2_endpoint is not a valid https:// URL.")

    r2_bucket = get_str("r2_bucket", "heimdall")
    r2_ak = resolved["vault_r2_access_key_id"]
    r2_sk = resolved["vault_r2_secret_access_key"]

    backend_hcl = (
        f'bucket = {json.dumps(r2_bucket)}\n'
        f'key    = {json.dumps(f"infra/tfstate/{env_name}/terraform.tfstate")}\n'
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
        "env_name": env_name,
        "cloudflare_api_token": resolved["vault_cloudflare_api_token"],
        "cloudflare_r2_api_token": get_str("vault_cloudflare_r2_api_token"),
        "cloudflare_account_id": resolved["cloudflare_account_id"],
        "cloudflare_zone_id": resolved["cloudflare_zone_id"],
        "hostname": get_str("heimdall_domain", "heimdall.toesk.uk"),
        "tunnel_name": get_str("cloudflare_tunnel_name", "heimdall-vps"),
        "r2_bucket_name": r2_bucket,
        "r2_jurisdiction": get_str("r2_jurisdiction", "default"),
        "manage_r2_lifecycle": parse_bool(raw_hostvars.get("manage_r2_lifecycle"), True),
        "daily_backup_retention_days": int(raw_hostvars.get("daily_backup_retention_days") or 60),
        "uat_daily_backup_retention_days": int(raw_hostvars.get("uat_daily_backup_retention_days") or 14),
        "enable_cache_bypass_ruleset": parse_bool(raw_hostvars.get("enable_cache_bypass_ruleset"), False),
        "enable_auth_ratelimit": parse_bool(raw_hostvars.get("enable_auth_ratelimit"), False),
        "state_passphrase": resolved["vault_tofu_state_passphrase"],
    }
    for k, v in tfvars.items():
        if isinstance(v, str) and ("$ANSIBLE_VAULT" in v or "__ansible_vault" in v):
            raise RuntimeError(f"tfvars[{k}] remained encrypted!")

    write_0600(shm_dir / "tfvars.json", json.dumps(tfvars, indent=2) + "\n")
    print(f"OK: Prepared & verified decrypted /dev/shm OpenTofu backend.hcl and tfvars.json (env={env_name}, 0600).")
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
    parser.add_argument("--env", choices=["prod", "uat"], default="prod")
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
        return emit_config(pathlib.Path(args.ansible_dir), shm, args.env)
    return merge_outputs(shm)


if __name__ == "__main__":
    raise SystemExit(main())

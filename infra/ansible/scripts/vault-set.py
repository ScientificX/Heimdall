#!/usr/bin/env python3
"""
Surgically sets or rotates a single `!vault`-encrypted variable inside
infra/ansible/inventory/prod/group_vars/all/vault.yml without touching or
re-encrypting any sibling secrets (keeping `git diff` limited to one key).

Usage:
  make vault-set NAME=vault_ghcr_read_token
  pbpaste | python3 infra/ansible/scripts/vault-set.py --name vault_ghcr_read_token --stdin
"""

from __future__ import annotations

import argparse
import getpass
import os
import pathlib
import re
import shutil
import subprocess
import sys


KEY_RE = re.compile(r"^vault_[a-z0-9_]+$")


def find_ansible_vault() -> str:
    candidates = [
        shutil.which("ansible-vault"),
        str(pathlib.Path.home() / ".local/bin/ansible-vault"),
    ]
    for c in candidates:
        if c and pathlib.Path(c).is_file():
            return c
    raise RuntimeError("ansible-vault binary not found in PATH or ~/.local/bin.")


def splice_variable_block(text: str, key: str, replacement_block: str) -> str:
    """Replace only `key:` (single-line or multi-line `!vault |` block) or append if new."""
    lines = text.splitlines()
    start_idx = None
    end_idx = None
    prefix = f"{key}:"

    for idx, line in enumerate(lines):
        if line.startswith(prefix):
            start_idx = idx
            end_idx = idx + 1
            while end_idx < len(lines):
                nxt = lines[end_idx]
                if nxt.strip() == "":
                    # Peek ahead: if subsequent non-empty line is still indented, keep consuming
                    look = end_idx + 1
                    while look < len(lines) and lines[look].strip() == "":
                        look += 1
                    if look < len(lines) and (lines[look].startswith(" ") or lines[look].startswith("\t")):
                        end_idx = look + 1
                        continue
                    break
                if nxt.startswith(" ") or nxt.startswith("\t"):
                    end_idx += 1
                else:
                    break
            break

    rep_lines = replacement_block.rstrip().splitlines()
    if start_idx is not None and end_idx is not None:
        new_lines = lines[:start_idx] + rep_lines + lines[end_idx:]
    else:
        if lines and lines[-1].strip() != "":
            lines.append("")
        new_lines = lines + rep_lines

    return "\n".join(new_lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Encrypt and update a single variable in vault.yml.")
    parser.add_argument("--name", required=True, help="Variable name (e.g. vault_ghcr_read_token)")
    parser.add_argument("--stdin", action="store_true", help="Read secret value from stdin instead of TTY prompt")
    parser.add_argument(
        "--vault-file",
        default=str(pathlib.Path(__file__).resolve().parents[1] / "inventory/prod/group_vars/all/vault.yml"),
    )
    parser.add_argument(
        "--vault-pass-file",
        default=str(pathlib.Path(__file__).resolve().parents[1] / ".vault_pass"),
    )
    args = parser.parse_args()

    key = args.name.strip()
    if not KEY_RE.match(key):
        print(f"Error: Invalid variable name '{key}' (must match vault_[a-z0-9_]+).", file=sys.stderr)
        return 2

    vault_file = pathlib.Path(args.vault_file)
    if not vault_file.is_file():
        print(f"Error: {vault_file} does not exist.", file=sys.stderr)
        return 1

    if args.stdin:
        secret_val = sys.stdin.read().rstrip("\r\n")
    else:
        secret_val = getpass.getpass(f"Enter new value for {key} (leave empty to set \"\"): ")

    if secret_val == "":
        replacement = f'{key}: ""'
    else:
        av_bin = find_ansible_vault()
        cmd = [av_bin, "encrypt_string", "--stdin-name", key]
        vp = pathlib.Path(args.vault_pass_file)
        if vp.is_file():
            cmd.extend(["--vault-password-file", str(vp)])
        else:
            cmd.append("--ask-vault-pass")

        proc = subprocess.run(
            cmd,
            input=secret_val.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        replacement = proc.stdout.decode("utf-8").rstrip()

    updated = splice_variable_block(vault_file.read_text(encoding="utf-8"), key, replacement)
    tmp_path = vault_file.with_suffix(".yml.tmp")
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(updated)
    os.replace(tmp_path, vault_file)

    state_desc = 'cleared to ""' if secret_val == "" else "encrypted with AES-256 !vault"
    print(f"OK: {key} {state_desc} in {vault_file} (all sibling secrets untouched).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

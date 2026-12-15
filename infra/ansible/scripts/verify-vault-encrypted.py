#!/usr/bin/env python3
"""
AST-level Ansible Vault guard for infra/ansible/inventory/prod/group_vars/all/vault.yml.
Ensures no non-empty secret is ever committed in plaintext (supports per-variable `!vault`
blocks as well as legacy whole-file `$ANSIBLE_VAULT;` encryption). Never prints secret values.
"""

from __future__ import annotations

import pathlib
import re
import sys
import yaml

ALLOWLIST_PLAIN_KEYS = {"vault_ghcr_username"}
HEX_RE = re.compile(r"^[0-9a-fA-F]+$")


class VaultTaggedScalar:
    def __init__(self, raw: str) -> None:
        self.raw = raw


class VaultYamlLoader(yaml.SafeLoader):
    pass


def _construct_vault(loader: yaml.Loader, node: yaml.Node) -> VaultTaggedScalar:
    if not isinstance(node, yaml.ScalarNode):
        raise yaml.constructor.ConstructorError(
            None, None, f"!vault tag must wrap a scalar string, got {type(node).__name__}", node.start_mark
        )
    return VaultTaggedScalar(loader.construct_scalar(node))


VaultYamlLoader.add_constructor("!vault", _construct_vault)
VaultYamlLoader.add_constructor("!vault-encrypted", _construct_vault)


def verify_vault_file(path: pathlib.Path) -> int:
    if not path.is_file():
        print(f"Error: Vault file not found at {path}", file=sys.stderr)
        return 1

    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    if not lines:
        print(f"Error: Vault file {path} is empty.", file=sys.stderr)
        return 1

    # Case 1: Whole-file encryption
    if lines[0].startswith("$ANSIBLE_VAULT;"):
        print(f"OK: {path} uses whole-file Ansible Vault encryption ({lines[0]}).")
        return 0

    # Case 2: Per-variable `!vault` YAML mapping
    try:
        doc = yaml.load(text, Loader=VaultYamlLoader)  # noqa: S506 — custom SafeLoader subclass
    except Exception as exc:
        print(f"Error: Failed to parse {path} as YAML: {exc}", file=sys.stderr)
        return 1

    if not isinstance(doc, dict) or not doc:
        print(f"Error: {path} must parse to a non-empty YAML dictionary.", file=sys.stderr)
        return 1

    violations: list[str] = []
    encrypted_count = 0
    empty_count = 0

    for key, val in doc.items():
        if key in ALLOWLIST_PLAIN_KEYS:
            if not isinstance(val, str):
                violations.append(f"{key} (expected string)")
            continue

        if val == "" or val is None:
            empty_count += 1
            continue

        if not isinstance(val, VaultTaggedScalar):
            violations.append(f"{key} (PLAIN TEXT / UNENCRYPTED VALUE DETECTED!)")
            continue

        vlines = [ln.strip() for ln in val.raw.strip().splitlines() if ln.strip()]
        if len(vlines) < 2 or not vlines[0].startswith("$ANSIBLE_VAULT;1.") or "AES256" not in vlines[0]:
            violations.append(f"{key} (malformed $ANSIBLE_VAULT AES256 header)")
            continue

        body_hex = "".join(vlines[1:])
        if not body_hex or len(body_hex) % 2 != 0 or not HEX_RE.match(body_hex):
            violations.append(f"{key} (invalid hex ciphertext payload)")
            continue

        encrypted_count += 1

    if violations:
        print(f"SECURITY VIOLATION in {path}:", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        print("Encrypt secrets using: make vault-set NAME=<variable_name>", file=sys.stderr)
        return 1

    if encrypted_count == 0:
        print(f"Error: {path} contains 0 `!vault`-encrypted variables.", file=sys.stderr)
        return 1

    print(
        f"OK: {path} passed AST `!vault` audit "
        f"({encrypted_count} AES-256 `!vault` secrets, {empty_count} empty optional keys)."
    )
    return 0


if __name__ == "__main__":
    default_vault = (
        pathlib.Path(__file__).resolve().parents[1]
        / "inventory/prod/group_vars/all/vault.yml"
    )
    target = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else default_vault
    raise SystemExit(verify_vault_file(target))

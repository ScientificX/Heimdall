import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const PREPARE_SCRIPT = path.join(REPO_ROOT, "infra/ansible/scripts/prepare-tofu-from-vault.py");
const PREPARE_SCRIPT_DIR = path.dirname(PREPARE_SCRIPT);

function findWorkingPython3(): string {
  const candidates = [
    process.env.HEIMDALL_PYTHON_BIN || "",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      const probe = spawnSync(cand, ["-c", "import sys; print(sys.version_info[0])"], {
        encoding: "utf8",
      });
      if (probe.status === 0 && probe.stdout.trim() === "3") {
        return cand;
      }
    } catch {
      // Continue trying next python3 candidate
    }
  }
  return "/usr/bin/python3";
}

const PYTHON3_BIN = findWorkingPython3();

function findWorkingAnsiblePython(): { pythonBin: string; vaultBin: string } | null {
  const pathCandidates = (process.env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean)
    .concat([path.join(os.homedir(), ".local/bin")]);

  for (const dir of pathCandidates) {
    const vaultBin = path.join(dir, "ansible-vault");
    try {
      if (!fs.existsSync(vaultBin)) continue;
      const realVault = fs.realpathSync(vaultBin);
      const binDir = path.dirname(realVault);
      for (const pyName of ["python3", "python"]) {
        const pyCand = path.join(binDir, pyName);
        if (!fs.existsSync(pyCand)) continue;
        const probe = spawnSync(pyCand, ["-c", "import ansible.parsing.vault; print('ok')"], {
          encoding: "utf8",
        });
        if (probe.status === 0 && probe.stdout.trim() === "ok") {
          return { pythonBin: pyCand, vaultBin };
        }
      }
    } catch {
      // Blocked or unreadable in sandbox; continue probing
    }
  }
  return null;
}

describe("prepare-tofu-from-vault.py", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("merge_outputs writes 0600 extra_vars.json without printing secrets and rejects mismatched TunnelID", () => {
    const shmDir = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-tofu-bridge-"));
    tempDirs.push(shmDir);

    const validOutputs = {
      tunnel_id: { value: "tun-123456" },
      tunnel_credentials_json: {
        value: JSON.stringify({
          AccountTag: "acct",
          TunnelID: "tun-123456",
          TunnelSecret: "SUPER_SECRET_TUNNEL_TOKEN",
        }),
      },
    };

    const okRes = spawnSync(PYTHON3_BIN, [PREPARE_SCRIPT, "--merge-outputs", "--shm-dir", shmDir], {
      input: JSON.stringify(validOutputs),
      encoding: "utf8",
      env: {
        ...process.env,
        CI_GHCR_USERNAME: "tester",
        CI_GHCR_TOKEN: "SECRET_GHCR_TOKEN_VALUE",
      },
    });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(okRes.stdout.includes("SUPER_SECRET_TUNNEL_TOKEN"), false);
    assert.equal(okRes.stdout.includes("SECRET_GHCR_TOKEN_VALUE"), false);

    const extraPath = path.join(shmDir, "extra_vars.json");
    assert.equal(fs.statSync(extraPath).mode & 0o777, 0o600);
    const extra = JSON.parse(fs.readFileSync(extraPath, "utf8")) as Record<string, string>;
    assert.equal(extra.cloudflared_tunnel_id, "tun-123456");
    assert.equal(extra.ci_ghcr_username, "tester");
    assert.equal(extra.ci_ghcr_token, "SECRET_GHCR_TOKEN_VALUE");

    const badOutputs = {
      tunnel_id: { value: "tun-123456" },
      tunnel_credentials_json: {
        value: JSON.stringify({
          AccountTag: "acct",
          TunnelID: "tun-other",
          TunnelSecret: "SECRET",
        }),
      },
    };
    const badRes = spawnSync(PYTHON3_BIN, [PREPARE_SCRIPT, "--merge-outputs", "--shm-dir", shmDir], {
      input: JSON.stringify(badOutputs),
      encoding: "utf8",
    });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr, /TunnelID mismatch/);
  });

  it("validates scalar unwrapping invariants and rejects raw dicts", () => {
    const res = spawnSync(
      PYTHON3_BIN,
      [
        "-c",
        `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("prep", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.unwrap_vault_value("plain", None, pathlib.Path("/nonexistent")) == "plain"
assert mod.unwrap_vault_value(None, None, pathlib.Path("/nonexistent")) == ""
assert mod.parse_bool("true", False) is True
assert mod.parse_bool("no", True) is False
try:
    mod.unwrap_vault_value({"other": "bad"}, None, pathlib.Path("/nonexistent"))
    raise SystemExit("expected RuntimeError")
except RuntimeError:
    pass
print("ok")
`,
        PREPARE_SCRIPT,
      ],
      { cwd: PREPARE_SCRIPT_DIR, encoding: "utf8" }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "ok");
  });

  it("decrypts Ansible vault strings in-process via build_vault_lib without printing secret values", (t) => {
    const ansibleEnv = findWorkingAnsiblePython();
    if (!ansibleEnv) {
      t.skip("ansible.parsing.vault / ansible-vault is unavailable or blocked in this execution environment");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-vaultlib-"));
    tempDirs.push(tmpDir);
    const passFile = path.join(tmpDir, "vault_pass");
    fs.writeFileSync(passFile, "test-passphrase-12345\n", { mode: 0o600 });

    const secretText = "heimdall-secret-value-xyz";
    const encRes = spawnSync(
      ansibleEnv.vaultBin,
      ["encrypt_string", "--vault-password-file", passFile, "--stdin-name", "vault_test"],
      { input: secretText, encoding: "utf8" }
    );
    assert.equal(encRes.status, 0, encRes.stderr);

    // Extract raw $ANSIBLE_VAULT;... block from YAML output
    const rawVaultLines = encRes.stdout
      .split(/\r?\n/)
      .filter((ln) => ln.trim().startsWith("$ANSIBLE_VAULT;") || /^\s+[0-9a-fA-F]+$/.test(ln))
      .map((ln) => ln.trim());
    const ciphertext = rawVaultLines.join("\n");
    assert.match(ciphertext, /^\$ANSIBLE_VAULT;/);

    const decRes = spawnSync(
      ansibleEnv.pythonBin,
      [
        "-c",
        `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("prep", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
lib = mod.build_vault_lib(pathlib.Path(sys.argv[2]))
assert lib is not None
v1 = mod.unwrap_vault_value({"__ansible_vault": sys.argv[3]}, None, pathlib.Path(sys.argv[2]), vault_lib=lib)
v2 = mod.unwrap_vault_value(sys.argv[3], None, pathlib.Path(sys.argv[2]), vault_lib=lib)
assert v1 == sys.argv[4] and v2 == sys.argv[4]
print("DECRYPT_OK")
`,
        PREPARE_SCRIPT,
        passFile,
        ciphertext,
        secretText,
      ],
      { encoding: "utf8" }
    );
    assert.equal(decRes.status, 0, decRes.stderr);
    assert.equal(decRes.stdout.trim(), "DECRYPT_OK");
    assert.equal(decRes.stdout.includes(secretText), false);
  });
});

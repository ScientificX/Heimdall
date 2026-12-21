import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const HASH_SCRIPT = path.join(REPO_ROOT, "scripts/tools/image-context-hash.mjs");
const PRE_PUSH_HOOK = path.join(REPO_ROOT, "scripts/git-hooks/pre-push");
const HYDRATE_SCRIPT = path.join(REPO_ROOT, "scripts/ops/hydrate-state-from-r2.sh");
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts/ops/sync-state-to-r2.sh");

const dynamicImport = new Function("u", "return import(u)") as <T>(u: string) => Promise<T>;

interface HashModule {
  parseDockerignore: (content: string) => unknown[];
  computeImageContextHash: (
    target: "web" | "worker",
    options?: { repoRoot?: string; platform?: string }
  ) => { target: string; platform: string; sha256: string; tag: string; fileCount: number };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
}

function createSqliteFile(dbPath: string, ddlSql: string[]): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    for (const stmt of ddlSql) {
      db.exec(stmt);
    }
  } finally {
    db.close();
  }
}

function runGit(repoDir: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const res = spawnSync("git", args, {
    cwd: repoDir,
    env: env ?? process.env,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout.trim();
}

function createSyntheticRepo(root: string): void {
  fs.copyFileSync(path.join(REPO_ROOT, ".dockerignore"), path.join(root, ".dockerignore"));
  writeText(path.join(root, "Dockerfile"), "FROM node:22-bookworm-slim\nCOPY . .\n");
  writeText(path.join(root, "package.json"), '{"name":"heimdall-test"}\n');
  writeText(path.join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
  writeText(path.join(root, "next.config.ts"), "export default {};\n");
  writeText(path.join(root, "tsconfig.json"), "{}\n");
  writeText(path.join(root, "src/app.ts"), "export const v = 1;\n");
  writeText(path.join(root, "public/logo.png"), "png-bytes");

  const workerDir = path.join(root, "services/enrichment-worker");
  fs.mkdirSync(workerDir, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "services/enrichment-worker/.dockerignore"),
    path.join(workerDir, ".dockerignore")
  );
  writeText(path.join(workerDir, "Dockerfile"), "FROM python:3.11-slim-bookworm\nCOPY app.py .\n");
  writeText(path.join(workerDir, "requirements.txt"), "fastapi==0.115.0\n");
  writeText(path.join(workerDir, "pipeline.py"), "def run(): return 1\n");
  writeText(path.join(workerDir, "app.py"), "app = object()\n");
  writeText(path.join(workerDir, "worker/__init__.py"), "");
  writeText(path.join(workerDir, "worker/config.py"), "MAX_BATCH_ITEMS = 60\n");
  writeText(path.join(workerDir, "worker/color.py"), "def rgb_to_oklab(): pass\n");
  writeText(path.join(workerDir, "tests/test_worker.py"), "def test_ok(): pass\n");
}

function installStubRclone(binDir: string, fakeR2Dir: string, logFile: string): void {
  const script = `#!/usr/bin/env python3
import os, pathlib, shutil, sys

args = sys.argv[1:]
with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")

if not args:
    sys.exit(1)
cmd = args[0]
if cmd == "listremotes":
    print("r2:")
    sys.exit(0)
if cmd == "lsf":
    uri = args[1]
    rel = uri.split("://")[-1]
    # Strip 'r2:heimdall/' prefix
    after = uri.split("r2:heimdall/", 1)[1] if "r2:heimdall/" in uri else uri
    p = pathlib.Path(${JSON.stringify(fakeR2Dir)}) / after
    if p.is_file():
        print(p.name)
    sys.exit(0)
if cmd == "copy":
    src_uri = args[1]
    dst_dir = pathlib.Path(args[2])
    after = src_uri.split("r2:heimdall/", 1)[1] if "r2:heimdall/" in src_uri else src_uri
    src_dir = pathlib.Path(${JSON.stringify(fakeR2Dir)}) / after
    for item in src_dir.rglob("*"):
        rel = item.relative_to(src_dir)
        out = dst_dir / rel
        if item.is_dir():
            out.mkdir(parents=True, exist_ok=True)
        else:
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, out)
    sys.exit(0)
sys.exit(0)
`;
  writeText(path.join(binDir, "rclone"), script, 0o755);
}

function installSqlite3ShimIfMissing(binDir: string): void {
  const probe = spawnSync("/bin/sh", ["-c", "command -v sqlite3 >/dev/null 2>&1"]);
  if (probe.status === 0) {
    return;
  }

  const shimJs = path.join(binDir, "_sqlite3_shim.mjs");
  const shimBody = `import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
let busyTimeout = 0;
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-cmd") {
    const cmdArg = args[++i] || "";
    const m = /^\\.timeout\\s+(\\d+)/.exec(cmdArg.trim());
    if (m) busyTimeout = Number(m[1]);
  } else if (a.startsWith("-") && pos.length === 0) {
    continue;
  } else {
    pos.push(a);
  }
}

const [dbPath, sql] = pos;
if (!dbPath || !sql) {
  process.exit(0);
}

const db = new DatabaseSync(dbPath);
try {
  if (busyTimeout > 0) {
    db.exec(\`PRAGMA busy_timeout = \${busyTimeout};\`);
  }
  if (/^\\s*(SELECT|PRAGMA|EXPLAIN|WITH)\\b/i.test(sql)) {
    const rows = db.prepare(sql).all();
    for (const row of rows) {
      console.log(Object.values(row).map((v) => (v === null ? "" : String(v))).join("|"));
    }
  } else {
    db.exec(sql);
  }
} finally {
  db.close();
}
`;
  writeText(shimJs, shimBody, 0o644);
  const wrapper = `#!/usr/bin/env sh
exec "${process.execPath}" --no-warnings "${shimJs}" "$@"
`;
  writeText(path.join(binDir, "sqlite3"), wrapper, 0o755);
}

describe("UAT pipeline scripts and safety invariants", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    // Track dirs cleanly per test
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("image-context-hash.mjs produces deterministic hashes respecting .dockerignore, Dockerfiles, and platform", async () => {
    const tmpRepo = makeTempDir("heimdall-ctx-hash-");
    tempDirs.push(tmpRepo);
    createSyntheticRepo(tmpRepo);

    const mod = await dynamicImport<HashModule>(pathToFileURL(HASH_SCRIPT).href);
    const webBase = mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" });
    const webRepeat = mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" });
    const workerBase = mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" });

    assert.match(webBase.tag, /^uat-ctx-[0-9a-f]{12}$/);
    assert.match(webBase.sha256, /^[0-9a-f]{64}$/);
    assert.equal(webBase.sha256, webRepeat.sha256);
    assert.match(workerBase.tag, /^uat-ctx-[0-9a-f]{12}$/);

    // Ignored paths must not perturb web or worker hashes
    writeText(path.join(tmpRepo, "data/system/secrets.local.json"), '{"secret":"ignored"}');
    writeText(path.join(tmpRepo, "README.md"), "# changed readme\n");
    writeText(path.join(tmpRepo, "src/secrets.local.json"), '{"secret":"nope"}');
    writeText(path.join(tmpRepo, "src/.DS_Store"), "ds-store-junk");
    writeText(path.join(tmpRepo, "node_modules/pkg/index.js"), "console.log(1)\n");
    writeText(path.join(tmpRepo, "services/enrichment-worker/tests/test_worker.py"), "def test_changed(): pass\n");
    writeText(path.join(tmpRepo, "services/enrichment-worker/test_worker.py"), "def test_changed(): pass\n");
    writeText(path.join(tmpRepo, "services/enrichment-worker/worker/__pycache__/color.cpython-312.pyc"), "pyc-bytes");
    writeText(path.join(tmpRepo, "services/enrichment-worker/worker/.DS_Store"), "ds-store-junk");
    writeText(path.join(tmpRepo, "services/enrichment-worker/data/model.onnx"), "ignored-binary");

    assert.equal(
      mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" }).sha256,
      webBase.sha256
    );
    assert.equal(
      mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" }).sha256,
      workerBase.sha256
    );

    // Escaping symlink inside allowlisted dir is skipped safely
    const outsideFile = makeTempDir("heimdall-ctx-outside-");
    tempDirs.push(outsideFile);
    writeText(path.join(outsideFile, "leak.txt"), "outside");
    fs.symlinkSync(path.join(outsideFile, "leak.txt"), path.join(tmpRepo, "src/escape-link"));
    assert.equal(
      mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" }).sha256,
      webBase.sha256
    );
    fs.unlinkSync(path.join(tmpRepo, "src/escape-link"));

    // Platform changes hash
    const webAmd64 = mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/amd64" });
    assert.notEqual(webAmd64.sha256, webBase.sha256);

    // Editing src/ changes web hash without changing worker hash
    writeText(path.join(tmpRepo, "src/app.ts"), "export const v = 2;\n");
    const webAfterSrc = mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" });
    assert.notEqual(webAfterSrc.sha256, webBase.sha256);
    assert.equal(
      mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" }).sha256,
      workerBase.sha256
    );

    // Editing worker app.py changes worker hash
    writeText(path.join(tmpRepo, "services/enrichment-worker/app.py"), "app = {'v': 2}\n");
    const workerAfterApp = mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" });
    assert.notEqual(workerAfterApp.sha256, workerBase.sha256);

    // Editing a worker package module (allowed via `!worker/**`) changes the worker hash
    writeText(path.join(tmpRepo, "services/enrichment-worker/worker/color.py"), "def rgb_to_oklab(): return None\n");
    const workerAfterColor = mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" });
    assert.notEqual(workerAfterColor.sha256, workerAfterApp.sha256);

    // Editing Dockerfile or .dockerignore changes hash
    writeText(path.join(tmpRepo, "Dockerfile"), "FROM node:22-bookworm-slim\nENV TEST=1\nCOPY . .\n");
    const webAfterDf = mod.computeImageContextHash("web", { repoRoot: tmpRepo, platform: "linux/arm64" });
    assert.notEqual(webAfterDf.sha256, webAfterSrc.sha256);

    writeText(
      path.join(tmpRepo, "services/enrichment-worker/.dockerignore"),
      "*\n!requirements.txt\n!pipeline.py\n!app.py\n# comment\n"
    );
    const workerAfterDi = mod.computeImageContextHash("worker", { repoRoot: tmpRepo, platform: "linux/arm64" });
    assert.notEqual(workerAfterDi.sha256, workerAfterColor.sha256);

    // CLI invocation prints tag and --raw prints full hex
    const cliTag = spawnSync(process.execPath, [HASH_SCRIPT, "web", "--repo-root", tmpRepo], { encoding: "utf8" });
    assert.equal(cliTag.status, 0, cliTag.stderr);
    assert.equal(cliTag.stdout.trim(), webAfterDf.tag);

    const cliRaw = spawnSync(process.execPath, [HASH_SCRIPT, "worker", "--repo-root", tmpRepo, "--raw"], {
      encoding: "utf8",
    });
    assert.equal(cliRaw.status, 0, cliRaw.stderr);
    assert.equal(cliRaw.stdout.trim(), workerAfterDi.sha256);
  });

  it("pre-push hook enforces commit+tree-locked memoization and branch/flag rules", () => {
    const tmpRepo = makeTempDir("heimdall-hook-");
    tempDirs.push(tmpRepo);
    const stubLog = path.join(tmpRepo, ".uat-stub.log");
    const stubScript = path.join(tmpRepo, ".uat-stub.sh");
    writeText(stubScript, `#!/usr/bin/env bash\necho "CALLED" >> "${stubLog}"\n`, 0o755);

    runGit(tmpRepo, ["init", "-b", "main"]);
    runGit(tmpRepo, ["config", "user.name", "Heimdall Test"]);
    runGit(tmpRepo, ["config", "user.email", "test@heimdall.local"]);
    writeText(path.join(tmpRepo, "README.md"), "v1\n");
    writeText(path.join(tmpRepo, ".gitignore"), "infra/uat/.last-green-act\n.uat-stub.*\n");
    runGit(tmpRepo, ["add", "README.md", ".gitignore"]);
    runGit(tmpRepo, ["commit", "-m", "initial"]);

    const commitA = runGit(tmpRepo, ["rev-parse", "HEAD"]);
    const treeA = runGit(tmpRepo, ["rev-parse", `${commitA}^{tree}`]);

    // Create another branch commit B with different commit & tree
    runGit(tmpRepo, ["checkout", "-b", "other-branch"]);
    writeText(path.join(tmpRepo, "README.md"), "v2\n");
    runGit(tmpRepo, ["add", "README.md"]);
    runGit(tmpRepo, ["commit", "-m", "other"]);
    const commitB = runGit(tmpRepo, ["rev-parse", "HEAD"]);

    // Return to main and create amended commit C with identical treeA
    runGit(tmpRepo, ["checkout", "main"]);
    runGit(tmpRepo, ["commit", "--amend", "-m", "initial amended"]);
    const commitC = runGit(tmpRepo, ["rev-parse", "HEAD"]);
    const treeC = runGit(tmpRepo, ["rev-parse", `${commitC}^{tree}`]);
    assert.equal(treeC, treeA);
    assert.notEqual(commitC, commitA);

    // Move main back to commitA and stamp commitA
    runGit(tmpRepo, ["reset", "--hard", commitA]);
    const stampPath = path.join(tmpRepo, "infra/uat/.last-green-act");
    writeText(
      stampPath,
      JSON.stringify({
        commit: commitA,
        tree: treeA,
        target_env: "uat",
        timestamp: "2026-12-17T00:00:00Z",
      })
    );

    const runHook = (stdinLine: string, extraEnv: Record<string, string> = {}) => {
      fs.rmSync(stubLog, { force: true });
      const res = spawnSync("bash", [PRE_PUSH_HOOK], {
        cwd: tmpRepo,
        input: stdinLine,
        encoding: "utf8",
        env: {
          ...process.env,
          REPO_ROOT: tmpRepo,
          UAT_CMD: stubScript,
          ...extraEnv,
        },
      });
      const called = fs.existsSync(stubLog);
      return { res, called };
    };

    // 1. Exact matching local_sha + tree + target_env=uat skips UAT_CMD
    const exact = runHook(`refs/heads/main ${commitA} refs/heads/main ${commitA}\n`);
    assert.equal(exact.res.status, 0, exact.res.stderr);
    assert.equal(exact.called, false);
    assert.match(exact.res.stdout, /Skipping make uat: commit/);

    // 2. Pushing other-branch:main (local_sha=commitB != stamped HEAD=commitA) runs UAT_CMD and warns
    const otherMain = runHook(`refs/heads/other-branch ${commitB} refs/heads/main ${commitA}\n`);
    assert.equal(otherMain.res.status, 0, otherMain.res.stderr);
    assert.equal(otherMain.called, true);
    assert.match(otherMain.res.stderr, /make uat runs against the current working tree/);

    // 3. Amended/rebased commit (same treeA, different commitC) runs UAT_CMD
    const amended = runHook(`refs/heads/main ${commitC} refs/heads/main ${commitA}\n`);
    assert.equal(amended.res.status, 0, amended.res.stderr);
    assert.equal(amended.called, true);

    // 4. FORCE_UAT=1 runs UAT_CMD even when stamped
    const forced = runHook(`refs/heads/main ${commitA} refs/heads/main ${commitA}\n`, { FORCE_UAT: "1" });
    assert.equal(forced.res.status, 0, forced.res.stderr);
    assert.equal(forced.called, true);

    // 5. Feature branch skips UAT_CMD
    const feat = runHook(`refs/heads/feat ${commitB} refs/heads/feat ${commitA}\n`);
    assert.equal(feat.res.status, 0, feat.res.stderr);
    assert.equal(feat.called, false);

    // 6. Delete ref (all zeros) skips UAT_CMD
    const del = runHook(
      `delete 0000000000000000000000000000000000000000 refs/heads/main ${commitA}\n`
    );
    assert.equal(del.res.status, 0, del.res.stderr);
    assert.equal(del.called, false);

    // 7. SKIP_UAT=1 skips UAT_CMD
    const skipped = runHook(`refs/heads/main ${commitA} refs/heads/main ${commitA}\n`, { SKIP_UAT: "1" });
    assert.equal(skipped.res.status, 0, skipped.res.stderr);
    assert.equal(skipped.called, false);

    // 8. Wrong target_env in stamp falls back to running UAT_CMD
    writeText(
      stampPath,
      JSON.stringify({
        commit: commitA,
        tree: treeA,
        target_env: "prod",
        timestamp: "2026-12-17T00:00:00Z",
      })
    );
    const wrongEnv = runHook(`refs/heads/main ${commitA} refs/heads/main ${commitA}\n`);
    assert.equal(wrongEnv.res.status, 0, wrongEnv.res.stderr);
    assert.equal(wrongEnv.called, true);
  });

  it("hydrate-state-from-r2.sh uses allowlisted pre-backup without copying secrets and excludes /backups/**", () => {
    const tmpRoot = makeTempDir("heimdall-hydrate-");
    tempDirs.push(tmpRoot);

    const binDir = path.join(tmpRoot, "bin");
    const fakeR2Dir = path.join(tmpRoot, "fake-r2");
    const dataDir = path.join(tmpRoot, "data");
    const backupTmp = path.join(tmpRoot, "tmp");
    const rcloneLog = path.join(tmpRoot, "rclone.log");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(backupTmp, { recursive: true });

    // Prepare remote uat/ state inside fakeR2Dir
    createSqliteFile(path.join(fakeR2Dir, "uat/system/users.db"), [
      "CREATE TABLE users (id TEXT PRIMARY KEY);",
      "INSERT INTO users VALUES ('u1');",
    ]);
    createSqliteFile(path.join(fakeR2Dir, "uat/system/jobs.db"), [
      "CREATE TABLE jobs (id TEXT PRIMARY KEY);",
    ]);
    writeText(path.join(fakeR2Dir, "uat/system/global_config.json"), '{"mediaStore":{"r2Prefix":"uat"}}');
    createSqliteFile(path.join(fakeR2Dir, "uat/users/alice/db/wardrobe.db"), [
      "CREATE TABLE garments (id TEXT PRIMARY KEY);",
      "CREATE TABLE lookbooks (id TEXT PRIMARY KEY);",
      "CREATE TABLE wear_logs (id TEXT PRIMARY KEY);",
    ]);
    installStubRclone(binDir, fakeR2Dir, rcloneLog);
    installSqlite3ShimIfMissing(binDir);

    // Populate existing local state + secrets + cloudflared before hydration
    createSqliteFile(path.join(dataDir, "system/users.db"), ["CREATE TABLE users (id TEXT PRIMARY KEY);"]);
    writeText(path.join(dataDir, "system/users.db-wal"), "wal-old");
    writeText(path.join(dataDir, "system/users.db-shm"), "shm-old");
    createSqliteFile(path.join(dataDir, "system/jobs.db"), ["CREATE TABLE jobs (id TEXT PRIMARY KEY);"]);
    writeText(path.join(dataDir, "system/global_config.json"), '{"existing":true}');
    writeText(path.join(dataDir, "system/secrets.local.json"), '{"sessionSecret":"KEEP_ME"}', 0o600);
    writeText(path.join(dataDir, "system/cloudflared/credentials.json"), '{"TunnelSecret":"KEEP_ME"}');

    createSqliteFile(path.join(dataDir, "users/alice/wardrobe.db"), [
      "CREATE TABLE garments (id TEXT PRIMARY KEY);",
    ]);
    writeText(path.join(dataDir, "users/alice/secrets.local.json"), '{"geminiApiKey":"KEEP_ME"}');
    const stateFiles = [
      "config.json",
      "seed_catalog.json",
      "bake_queue.json",
      "antigravity_jobs.json",
      "enrichment_jobs.json",
      "triptych_jobs.json",
      "retag_queue.json",
    ];
    for (const sfile of stateFiles) {
      writeText(path.join(dataDir, "users/alice", sfile), `{"file":"${sfile}"}`);
    }

    const res = spawnSync(
      "bash",
      [HYDRATE_SCRIPT, "--prefix", "uat", "--data-dir", dataDir, "--yes"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
          TMPDIR: backupTmp,
        },
      }
    );
    assert.equal(res.status, 0, `hydrate failed:\n${res.stdout}\n${res.stderr}`);

    // Verify --exclude /backups/** passed to rclone copy
    const rcloneCalls = fs.readFileSync(rcloneLog, "utf8");
    assert.match(rcloneCalls, /copy r2:heimdall\/uat .* --exclude \/backups\/\*\*/);

    // Find created pre-backup dir and verify allowlist vs secret exclusion
    const preBackups = fs.readdirSync(backupTmp).filter((n) => n.startsWith("heimdall-pre-hydrate-"));
    assert.equal(preBackups.length, 1);
    const pbDir = path.join(backupTmp, preBackups[0]);
    assert.equal(fs.statSync(pbDir).mode & 0o777, 0o700);

    assert.equal(fs.existsSync(path.join(pbDir, "system/users.db")), true);
    assert.equal(fs.existsSync(path.join(pbDir, "system/users.db-wal")), true);
    assert.equal(fs.existsSync(path.join(pbDir, "system/users.db-shm")), true);
    assert.equal(fs.existsSync(path.join(pbDir, "system/jobs.db")), true);
    assert.equal(fs.existsSync(path.join(pbDir, "system/global_config.json")), true);
    assert.equal(fs.existsSync(path.join(pbDir, "users/alice/wardrobe.db")), true);
    for (const sfile of stateFiles) {
      assert.equal(fs.existsSync(path.join(pbDir, "users/alice", sfile)), true, `missing backup for ${sfile}`);
    }

    // Secrets & tunnel credentials must NEVER enter pre-backup
    assert.equal(fs.existsSync(path.join(pbDir, "system/secrets.local.json")), false);
    assert.equal(fs.existsSync(path.join(pbDir, "system/cloudflared")), false);
    assert.equal(fs.existsSync(path.join(pbDir, "users/alice/secrets.local.json")), false);

    // Live secrets remain untouched
    assert.match(fs.readFileSync(path.join(dataDir, "system/secrets.local.json"), "utf8"), /KEEP_ME/);
    assert.match(fs.readFileSync(path.join(dataDir, "users/alice/secrets.local.json"), "utf8"), /KEEP_ME/);
  });

  it("sync-state-to-r2.sh and hydrate-state-from-r2.sh enforce lockdir contention and recover stale locks", () => {
    const tmpRoot = makeTempDir("heimdall-lock-");
    tempDirs.push(tmpRoot);

    const binDir = path.join(tmpRoot, "bin");
    const fakeR2Dir = path.join(tmpRoot, "fake-r2");
    const dataDir = path.join(tmpRoot, "data");
    const backupTmp = path.join(tmpRoot, "tmp");
    const rcloneLog = path.join(tmpRoot, "rclone.log");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(backupTmp, { recursive: true });

    createSqliteFile(path.join(dataDir, "system/users.db"), [
      "CREATE TABLE users (id TEXT PRIMARY KEY);",
      "INSERT INTO users VALUES ('u1');",
    ]);
    createSqliteFile(path.join(dataDir, "users/alice/wardrobe.db"), [
      "CREATE TABLE garments (id TEXT PRIMARY KEY);",
      "CREATE TABLE lookbooks (id TEXT PRIMARY KEY);",
      "CREATE TABLE wear_logs (id TEXT PRIMARY KEY);",
    ]);
    createSqliteFile(path.join(fakeR2Dir, "uat/system/users.db"), [
      "CREATE TABLE users (id TEXT PRIMARY KEY);",
      "INSERT INTO users VALUES ('u1');",
    ]);
    createSqliteFile(path.join(fakeR2Dir, "uat/users/alice/db/wardrobe.db"), [
      "CREATE TABLE garments (id TEXT PRIMARY KEY);",
    ]);
    installStubRclone(binDir, fakeR2Dir, rcloneLog);
    installSqlite3ShimIfMissing(binDir);

    const lockDir = path.join(dataDir, ".r2-state.lock");
    const lockPidFile = path.join(lockDir, "pid");

    // 1. Live holder PID blocks both sync and hydrate
    writeText(lockPidFile, `${process.pid}\n`);
    const blockedSync = spawnSync("bash", [SYNC_SCRIPT, "--stage-only", "--data-dir", dataDir], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        R2_LOCK_WAIT_SEC: "1",
        TMPDIR: backupTmp,
      },
    });
    assert.notEqual(blockedSync.status, 0);
    assert.match(blockedSync.stderr, /Another R2 state sync\/hydrate is running/);

    const blockedHydrate = spawnSync(
      "bash",
      [HYDRATE_SCRIPT, "--prefix", "uat", "--data-dir", dataDir, "--yes"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
          R2_LOCK_WAIT_SEC: "1",
          TMPDIR: backupTmp,
        },
      }
    );
    assert.notEqual(blockedHydrate.status, 0);
    assert.match(blockedHydrate.stderr, /Another R2 state sync\/hydrate is running/);

    // 2. Stale holder PID is recovered by sync and hydrate, and lockdir is cleaned on exit
    const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.ok(deadChild.pid && deadChild.pid > 0);
    writeText(lockPidFile, `${deadChild.pid}\n`);

    const okSync = spawnSync("bash", [SYNC_SCRIPT, "--stage-only", "--data-dir", dataDir], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        R2_LOCK_WAIT_SEC: "1",
        TMPDIR: backupTmp,
      },
    });
    assert.equal(okSync.status, 0, okSync.stderr);
    assert.match(okSync.stderr, /Removing stale R2 state lock/);
    assert.equal(fs.existsSync(lockDir), false);

    writeText(lockPidFile, `${deadChild.pid}\n`);
    const okHydrate = spawnSync(
      "bash",
      [HYDRATE_SCRIPT, "--prefix", "uat", "--data-dir", dataDir, "--skip-prebackup", "--yes"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
          R2_LOCK_WAIT_SEC: "1",
          TMPDIR: backupTmp,
        },
      }
    );
    assert.equal(okHydrate.status, 0, okHydrate.stderr);
    assert.match(okHydrate.stderr, /Removing stale R2 state lock/);
    assert.equal(fs.existsSync(lockDir), false);
  });

  it("enforces static safety invariants across ci-cd.yml, uat-ctl.sh, Ansible, and OpenTofu", () => {
    const cicd = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci-cd.yml"), "utf8");
    assert.match(cicd, /target_env:\s*\n[\s\S]*?default:\s*"uat"/);
    assert.match(cicd, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);
    assert.match(cicd, /TARGET_ENV\}" == "prod" && "\$\{GITHUB_REF:-\}" != "refs\/heads\/main"/);
    assert.match(cicd, /- name: Build Next\.js production bundle\s*\n\s*if: github\.event_name == 'pull_request'/);
    assert.equal(/cp\s+[^\n]*env\.auto\.tfvars\.json/.test(cicd), false);
    assert.equal(/--build-arg\s+DOCKER_BUILD=1/.test(cicd), false);
    assert.match(cicd, /-var-file="\$\{SHM_DIR\}\/tfvars\.json"/);

    const uatCtl = fs.readFileSync(path.join(REPO_ROOT, "infra/uat/uat-ctl.sh"), "utf8");
    assert.equal(/--reuse\b|--bind\b|--action-offline-mode\b/.test(uatCtl), false);
    assert.equal(/env\.auto\.tfvars\.json/.test(uatCtl), false);
    assert.match(uatCtl, /TF_UAT_DATA_DIR=.*infra\/uat\/\.terraform-uat/);
    assert.match(uatCtl, /REGISTRY_STORAGE_DELETE_ENABLED=true/);

    const rollback = fs.readFileSync(path.join(REPO_ROOT, "infra/ansible/playbooks/rollback.yml"), "utf8");
    assert.match(rollback, /argv:\s*\n[\s\S]*?"--prefix"\s*\n[\s\S]*?r2_state_prefix/);

    const appTasks = fs.readFileSync(path.join(REPO_ROOT, "infra/ansible/roles/heimdall_app/tasks/main.yml"), "utf8");
    const rescueBlock = appTasks.slice(appTasks.indexOf("rescue:"));
    const logsIdx = rescueBlock.indexOf("Capture recent container logs");
    const restoreIdx = rescueBlock.indexOf("Restore previous docker-compose.release.yml");
    assert.ok(logsIdx >= 0 && restoreIdx > logsIdx, "rescue must capture logs before restoring prev compose");
    assert.match(appTasks, /http:\/\/enrichment-worker:8090\/health/);
    assert.equal(/docker image prune -af\b/.test(appTasks), false);
    assert.match(appTasks, /KEEP_FILE/);

    const cfgTasks = fs.readFileSync(path.join(REPO_ROOT, "infra/ansible/roles/heimdall_config/tasks/main.yml"), "utf8");
    assert.match(cfgTasks.trimEnd(), /meta:\s*flush_handlers$/);

    const r2Lifecycle = fs.readFileSync(path.join(REPO_ROOT, "infra/terraform/cloudflare_r2_lifecycle.tf"), "utf8");
    assert.match(r2Lifecycle, /precondition\s*\{[\s\S]*?var\.env_name == "prod"/);

    const rulesets = fs.readFileSync(path.join(REPO_ROOT, "infra/terraform/cloudflare_rulesets.tf"), "utf8");
    const rulesetMatches = rulesets.match(/var\.env_name == "prod"/g) || [];
    assert.equal(rulesetMatches.length, 2);
  });
  it("R2 ops scripts resolve the Heimdall root from both repo scripts/ops and flat deployed scripts layouts", () => {
    const tmp = makeTempDir("heimdall-flat-scripts-");
    tempDirs.push(tmp);
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    installSqlite3ShimIfMissing(binDir);
    const env = { ...process.env, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}` };

    // Ansible deploys scripts/ops/*.sh flat to <root>/scripts/*.sh.
    const deployedRoot = path.join(tmp, "deployed");
    const deployedScript = path.join(deployedRoot, "scripts", "sync-state-to-r2.sh");
    fs.mkdirSync(path.dirname(deployedScript), { recursive: true });
    fs.copyFileSync(SYNC_SCRIPT, deployedScript);
    writeText(path.join(deployedRoot, "docker-compose.yml"), "services: {}\n");
    const deployed = spawnSync("bash", [deployedScript, "--stage-only"], {
      cwd: tmp,
      encoding: "utf8",
      env,
    });
    assert.equal(deployed.status, 1);
    assert.ok(
      deployed.stderr.includes(`'${path.join(deployedRoot, "data", "system", "users.db")}'`),
      deployed.stderr
    );

    // The source checkout keeps scripts/ops/*.sh two levels below the repo root.
    const repoRoot = path.join(tmp, "checkout");
    const repoScript = path.join(repoRoot, "scripts", "ops", "sync-state-to-r2.sh");
    fs.mkdirSync(path.dirname(repoScript), { recursive: true });
    fs.copyFileSync(SYNC_SCRIPT, repoScript);
    writeText(path.join(repoRoot, "package.json"), '{"name":"heimdall-test"}\n');
    const checkout = spawnSync("bash", [repoScript, "--stage-only"], {
      cwd: tmp,
      encoding: "utf8",
      env,
    });
    assert.equal(checkout.status, 1);
    assert.ok(
      checkout.stderr.includes(`'${path.join(repoRoot, "data", "system", "users.db")}'`),
      checkout.stderr
    );
  });

});

#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TEST_DIST_DIR = path.join(REPO_ROOT, ".test-dist");
const COMPILED_TESTS_DIR = path.join(TEST_DIST_DIR, "tests");
const TSC_JS = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const TSCONFIG_TEST = path.join(REPO_ROOT, "tsconfig.test.json");
const REGISTER_CJS = path.join(REPO_ROOT, "tests", "helpers", "register.cjs");

const STANDALONE_VERIFY_SCRIPTS = [
  "scripts/verify/style-packs.mjs",
  "scripts/verify/antigravity-security.mjs",
  "scripts/verify/job-queue.mjs",
];

function parseCliArgs(argv) {
  let all = false;
  let verifyOnly = false;
  let noBuild = false;
  let coverage = false;
  let reporter = "spec";
  let namePattern = null;
  const filters = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--verify-only") {
      verifyOnly = true;
    } else if (arg === "--no-build") {
      noBuild = true;
    } else if (arg === "--coverage") {
      coverage = true;
    } else if (arg === "--name") {
      if (i + 1 >= argv.length) {
        console.error("Missing value for --name");
        process.exit(2);
      }
      namePattern = argv[++i];
    } else if (arg.startsWith("--name=")) {
      namePattern = arg.slice("--name=".length);
    } else if (arg === "--reporter") {
      if (i + 1 >= argv.length) {
        console.error("Missing value for --reporter");
        process.exit(2);
      }
      reporter = argv[++i];
    } else if (arg.startsWith("--reporter=")) {
      reporter = arg.slice("--reporter=".length);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}`);
      process.exit(2);
    } else {
      filters.push(arg);
    }
  }

  return { all, verifyOnly, noBuild, coverage, reporter, namePattern, filters };
}

function collectTestFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".test.js")) {
      out.push(full);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function normalizeFilterToCompiledRel(raw) {
  const slash = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (slash.endsWith(".ts")) {
    return slash.slice(0, -3) + ".js";
  }
  return slash;
}

function selectFiles(allFiles, filters) {
  if (filters.length === 0) return allFiles;
  const normalized = filters.map(normalizeFilterToCompiledRel);
  return allFiles.filter((absPath) => {
    const relFromTestDist = path.relative(TEST_DIST_DIR, absPath).replace(/\\/g, "/");
    return normalized.some((f) => relFromTestDist === f || relFromTestDist.includes(f));
  });
}

function stripAmbientRuntimeVars(env) {
  const keys = [
    "HEIMDALL_R2_ACCESS_KEY_ID",
    "HEIMDALL_R2_SECRET_ACCESS_KEY",
    "HEIMDALL_R2_ENDPOINT",
    "HEIMDALL_R2_BUCKET",
    "HEIMDALL_R2_REGION",
    "HEIMDALL_ENRICHMENT_WORKER_URL",
    "HEIMDALL_VLM_TAGGER_MODEL",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_PROJECT_ID",
    "FORCE_SECURE_COOKIES",
    "DOCKER_CONTAINER",
  ];
  for (const k of keys) {
    delete env[k];
  }
}

function runNodeTests(opts) {
  if (!opts.noBuild) {
    fs.rmSync(TEST_DIST_DIR, { recursive: true, force: true });
    const tscRes = spawnSync(process.execPath, [TSC_JS, "-p", TSCONFIG_TEST], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    if (tscRes.error) {
      console.error("Failed to run tsc:", tscRes.error.message);
      return 1;
    }
    if ((tscRes.status ?? 1) !== 0) {
      return tscRes.status ?? 1;
    }
  } else if (!fs.existsSync(COMPILED_TESTS_DIR)) {
    console.error(`--no-build was passed, but ${COMPILED_TESTS_DIR} does not exist. Run without --no-build first.`);
    return 1;
  }

  const allFiles = collectTestFiles(COMPILED_TESTS_DIR);
  if (allFiles.length === 0) {
    console.error(`No compiled test files found under ${COMPILED_TESTS_DIR}`);
    return 1;
  }

  const selectedFiles = selectFiles(allFiles, opts.filters);
  if (selectedFiles.length === 0) {
    console.error(`No compiled tests matched filter(s): ${opts.filters.join(", ")}`);
    return 1;
  }

  const safetyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "heimdall-test-safety-"));
  const childEnv = { ...process.env };
  stripAmbientRuntimeVars(childEnv);
  childEnv.TZ = "UTC";
  childEnv.HEIMDALL_DISABLE_JOB_WORKER = process.env.HEIMDALL_DISABLE_JOB_WORKER ?? "1";
  childEnv.HEIMDALL_DATA_DIR = safetyDataDir;

  const nodeArgs = [
    "--no-warnings",
    "--enable-source-maps",
    "--require",
    REGISTER_CJS,
    "--test",
    `--test-reporter=${opts.reporter}`,
  ];
  if (opts.coverage) {
    nodeArgs.push("--experimental-test-coverage");
  }
  if (opts.namePattern !== null) {
    nodeArgs.push(`--test-name-pattern=${opts.namePattern}`);
  }
  nodeArgs.push(...selectedFiles);

  try {
    const res = spawnSync(process.execPath, nodeArgs, {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: "inherit",
    });
    if (res.error) {
      console.error("Failed to execute node --test:", res.error.message);
      return 1;
    }
    return res.status ?? 1;
  } finally {
    fs.rmSync(safetyDataDir, { recursive: true, force: true });
  }
}

function runStandaloneVerifyScripts() {
  for (const relScript of STANDALONE_VERIFY_SCRIPTS) {
    const absScript = path.join(REPO_ROOT, relScript);
    console.log(`\n==> Running ${relScript}`);
    const childEnv = { ...process.env };
    stripAmbientRuntimeVars(childEnv);
    delete childEnv.NODE_OPTIONS;
    delete childEnv.HEIMDALL_DATA_DIR;
    delete childEnv.HEIMDALL_DISABLE_JOB_WORKER;
    childEnv.TZ = "UTC";
    childEnv.HEIMDALL_STAT_TTL_MS = process.env.HEIMDALL_STAT_TTL_MS ?? "0";

    const res = spawnSync(process.execPath, ["--no-warnings", absScript], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: "inherit",
    });
    if (res.error) {
      console.error(`Failed to run ${relScript}:`, res.error.message);
      return 1;
    }
    if ((res.status ?? 1) !== 0) {
      return res.status ?? 1;
    }
  }
  return 0;
}

const opts = parseCliArgs(process.argv.slice(2));

if (!opts.verifyOnly) {
  const code = runNodeTests(opts);
  if (code !== 0) {
    process.exit(code);
  }
}

if (opts.all || opts.verifyOnly) {
  const code = runStandaloneVerifyScripts();
  if (code !== 0) {
    process.exit(code);
  }
}

process.exit(0);

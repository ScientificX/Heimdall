import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const TSC_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");

const TSC_FLAGS = [
  "--module",
  "commonjs",
  "--moduleResolution",
  "node",
  "--target",
  "ES2022",
  "--lib",
  "dom,dom.iterable,esnext",
  "--esModuleInterop",
  "--resolveJsonModule",
  "--skipLibCheck",
  "--strict",
];

/**
 * Compile the given TS entry files into `outDir` and return the directory that
 * contains the emitted `lib/`, `shared/` and `types/` folders.
 *
 * Since Stage A these files import `src/shared` and `src/types`, so tsc's
 * inferred common root is `src/` (outputs land in `outDir/lib/...`); the
 * pre-Stage-A layout emitted flat files directly in `outDir`.
 */
export function compileTs(outDir, files) {
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(TSC_BIN, [...TSC_FLAGS, "--outDir", outDir, ...files], {
    cwd: REPO_ROOT,
    stdio: "pipe",
  });
  if (fs.existsSync(path.join(outDir, "lib"))) return outDir;
  if (fs.existsSync(path.join(outDir, "src", "lib"))) return path.join(outDir, "src");
  throw new Error(`Could not locate compiled source root under ${outDir}`);
}

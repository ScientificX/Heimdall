import path from "node:path";

/** Repository root at runtime (compiled tests live in `.test-dist/tests/...`). */
export const REPO_ROOT = path.resolve(__dirname, "../../..");

export function repoPath(...parts: string[]): string {
  return path.join(REPO_ROOT, ...parts);
}

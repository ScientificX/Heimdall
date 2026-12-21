import fs from "node:fs";
import path from "node:path";

/**
 * @module lib/jobs/queue/spool
 * OWNS: Transient filesystem spool helpers under `data/cache/{jobs,uploads}/<jobId>/`, `JOB_ID_RE`, and byte-budget guards.
 * COLLABORATORS: `../core/config`, imported across `src/lib/jobs/*` and upload/enrichment routes
 * INVARIANTS & TRAPS: Never store raw bytes/base64 inside SQLite JSON; `resolveSpoolRelPath()` rejects path traversal.
 * DEBUG TRIAGE: `SPOOL_MISSING` or traversal error -> `resolveSpoolRelPath()` / `findMissingSpoolPaths()`.
 */
import { getJobSpoolRootDir, getRootDataDir, getUploadSpoolRootDir, loadGlobalConfig } from "../../core/config";
import { JobQueueBackpressureError } from "./errors";

export const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

const SPOOL_REL_PATH_RE =
  /^(?:data\/)?cache\/(?:jobs|uploads)\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;

export function getJobSpoolDir(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid job ID '${jobId}'`);
  }
  return path.join(getJobSpoolRootDir(), jobId);
}

export function getUploadSpoolDir(jobId: string): string {
  if (!JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid job ID '${jobId}'`);
  }
  return path.join(getUploadSpoolRootDir(), jobId);
}

export function toSpoolRelPath(absPath: string): string {
  const root = path.resolve(getRootDataDir());
  const cacheRoot = path.resolve(root, "cache");
  const resolved = path.resolve(absPath);
  if (!resolved.startsWith(cacheRoot + path.sep)) {
    throw new Error(`Spool path outside cache root: ${absPath}`);
  }
  return path.relative(root, resolved).replace(/\\/g, "/");
}

export function resolveSpoolRelPath(relPath: string): string {
  let clean = String(relPath || "").trim().replace(/^data\//, "");
  if (!clean || clean.includes("\0") || clean.includes("\\") || clean.startsWith("/")) {
    throw new Error(`Invalid spool path '${relPath}'`);
  }
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.includes(".."))) {
    throw new Error(`Forbidden spool traversal '${relPath}'`);
  }
  clean = parts.join("/");
  const cacheRoot = path.resolve(getRootDataDir(), "cache");
  const abs = path.resolve(getRootDataDir(), ...parts);
  if (!abs.startsWith(cacheRoot + path.sep)) {
    throw new Error(`Spool path escapes cache root: ${relPath}`);
  }
  return abs;
}

function walkDirBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += walkDirBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // ignore stat race
      }
    }
  }
  return total;
}

export function getSpoolUsageBytes(): number {
  return walkDirBytes(getJobSpoolRootDir()) + walkDirBytes(getUploadSpoolRootDir());
}

export function assertSpoolBudget(additionalBytes = 0): void {
  const maxMb = loadGlobalConfig().queue.maxSpoolMb || 1024;
  const capBytes = maxMb * 1024 * 1024;
  const usedBytes = getSpoolUsageBytes();
  if (usedBytes + Math.max(0, additionalBytes) > capBytes) {
    throw new JobQueueBackpressureError(
      `Job spool budget exceeded (${Math.round(usedBytes / (1024 * 1024))} MB / ${maxMb} MB). Wait for active jobs to complete.`,
      "SPOOL_BUDGET_EXCEEDED"
    );
  }
}

export function cleanupSpoolDir(jobId: string, kind: "jobs" | "uploads" = "jobs"): void {
  if (!JOB_ID_RE.test(jobId)) return;
  const target =
    kind === "uploads"
      ? path.join(getUploadSpoolRootDir(), jobId)
      : path.join(getJobSpoolRootDir(), jobId);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}

function collectSpoolStrings(value: unknown, depth: number, visited: Set<unknown>, out: string[]): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (SPOOL_REL_PATH_RE.test(value)) {
      out.push(value);
    }
    return;
  }
  if (typeof value !== "object") return;
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSpoolStrings(item, depth + 1, visited, out);
    }
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectSpoolStrings(v, depth + 1, visited, out);
  }
}

export function findMissingSpoolPaths(
  payload: Record<string, unknown>,
  checkpoint: Record<string, unknown>
): string[] {
  const candidates: string[] = [];
  const visited = new Set<unknown>();
  collectSpoolStrings(payload, 0, visited, candidates);
  collectSpoolStrings(checkpoint, 0, visited, candidates);
  const missing: string[] = [];
  for (const rel of candidates) {
    try {
      const abs = resolveSpoolRelPath(rel);
      if (!fs.existsSync(abs)) {
        missing.push(rel);
      }
    } catch {
      missing.push(rel);
    }
  }
  return missing;
}

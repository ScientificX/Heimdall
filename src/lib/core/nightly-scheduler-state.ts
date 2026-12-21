import fs from "node:fs";
import path from "node:path";
import { getUsersDb } from "./auth";
import { getUserDataDir, isMultiUserInitialized } from "./config";

/**
 * @module lib/core/nightly-scheduler-state
 * OWNS: Atomic per-tenant nightly pre-render claim/finish state in `users.db:nightly_scheduler_state` + legacy JSON import.
 * COLLABORATORS: `./auth` (`getUsersDb`), `./config`, consumed by `../jobs/scheduler.ts`
 * INVARIANTS & TRAPS: Legacy `scheduler_state.json` is imported once and renamed `.migrated`.
 * DEBUG TRIAGE: Nightly render fires twice or skips tenant -> atomic local-date claim in this module.
 */
import type {
  BakeQueuePackSummary,
  DayMode,
  NightlySchedulerModeOutcome,
} from "../../types";

const NIGHTLY_OUTCOME_STATUSES = new Set<NightlySchedulerModeOutcome["status"]>([
  "dispatched",
  "deduplicated",
  "no_candidate",
  "cap_reached",
  "duplicate",
  "failed",
  "skipped",
]);

export interface NightlySchedulerStateRow {
  userId: string;
  lastRunDate: string | null;
  lastRunAt: string | null;
  lastTraceId: string | null;
  lastOutcome: string | null;
  lastDispatched: number;
  lastOutcomes: NightlySchedulerModeOutcome[];
  updatedAt: string;
}

export interface ClaimNightlySchedulerDateInput {
  userId: string;
  localDate: string;
  runAt: string;
  traceId: string;
  force?: boolean;
}

export interface FinishNightlySchedulerRunInput {
  userId: string;
  localDate: string;
  outcome: string;
  dispatched: number;
  outcomes: NightlySchedulerModeOutcome[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidLocalDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function sanitizePackSummary(value: unknown): BakeQueuePackSummary | null {
  if (!isPlainObject(value)) return null;
  if (value.mode !== "packed" && value.mode !== "singles") return null;
  const fields = ["tripletCount", "singleCount", "estimatedCredits", "totalLooks"] as const;
  if (fields.some((field) => typeof value[field] !== "number" || !Number.isFinite(value[field]))) {
    return null;
  }
  return {
    mode: value.mode,
    tripletCount: value.tripletCount as number,
    singleCount: value.singleCount as number,
    estimatedCredits: value.estimatedCredits as number,
    totalLooks: value.totalLooks as number,
    ...(typeof value.fallbackReason === "string" ? { fallbackReason: value.fallbackReason } : {}),
  };
}

function sanitizeOutcome(value: unknown): NightlySchedulerModeOutcome | null {
  if (!isPlainObject(value) || typeof value.mode !== "string" || typeof value.status !== "string") {
    return null;
  }
  if (!NIGHTLY_OUTCOME_STATUSES.has(value.status as NightlySchedulerModeOutcome["status"])) {
    return null;
  }
  const outcome: NightlySchedulerModeOutcome = {
    mode: value.mode as DayMode,
    status: value.status as NightlySchedulerModeOutcome["status"],
  };
  for (const key of ["signatureHash", "engine", "jobId", "reason"] as const) {
    if (typeof value[key] === "string") outcome[key] = value[key];
  }
  if (typeof value.packed === "boolean") outcome.packed = value.packed;
  const packSummary = sanitizePackSummary(value.packSummary);
  if (packSummary) outcome.packSummary = packSummary;
  return outcome;
}

function parseOutcomesJson(raw: unknown): NightlySchedulerModeOutcome[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeOutcome)
      .filter((outcome): outcome is NightlySchedulerModeOutcome => outcome !== null);
  } catch {
    return [];
  }
}

function rowToState(row: Record<string, unknown>): NightlySchedulerStateRow {
  return {
    userId: String(row.user_id),
    lastRunDate: row.last_run_date == null ? null : String(row.last_run_date),
    lastRunAt: row.last_run_at == null ? null : String(row.last_run_at),
    lastTraceId: row.last_trace_id == null ? null : String(row.last_trace_id),
    lastOutcome: row.last_outcome == null ? null : String(row.last_outcome),
    lastDispatched: Number(row.last_dispatched ?? 0),
    lastOutcomes: parseOutcomesJson(row.last_outcomes_json),
    updatedAt: String(row.updated_at ?? ""),
  };
}

function readRawState(userId: string): NightlySchedulerStateRow | null {
  const row = getUsersDb()
    .prepare("SELECT * FROM nightly_scheduler_state WHERE user_id = ?")
    .get(userId) as Record<string, unknown> | undefined;
  return row ? rowToState(row) : null;
}

function sanitizeLegacyState(raw: Record<string, unknown>): NightlySchedulerStateRow | null {
  if (!isValidLocalDate(raw.lastRunDate)) return null;
  const runAt =
    typeof raw.lastRunAt === "string" && !Number.isNaN(Date.parse(raw.lastRunAt))
      ? raw.lastRunAt
      : null;
  const lastDispatchedRaw =
    typeof raw.lastDispatched === "number" && Number.isFinite(raw.lastDispatched)
      ? Math.max(0, Math.floor(raw.lastDispatched))
      : 0;
  const outcomes = Array.isArray(raw.lastOutcomes)
    ? raw.lastOutcomes
        .map(sanitizeOutcome)
        .filter((outcome): outcome is NightlySchedulerModeOutcome => outcome !== null)
    : [];
  return {
    userId: "",
    lastRunDate: raw.lastRunDate,
    lastRunAt: runAt,
    lastTraceId: typeof raw.lastTraceId === "string" ? raw.lastTraceId : null,
    lastOutcome: typeof raw.lastOutcome === "string" ? raw.lastOutcome : null,
    lastDispatched: lastDispatchedRaw,
    lastOutcomes: outcomes,
    updatedAt: runAt ?? new Date().toISOString(),
  };
}

/**
 * Import HD-001's tenant-local JSON claim once, when no DB row exists yet. The legacy file is
 * renamed only after a valid row has been written (or another writer already created one).
 */
export function importLegacyNightlySchedulerState(userId: string): boolean {
  if (!isMultiUserInitialized()) return false;
  const db = getUsersDb();
  if (readRawState(userId)) return false;
  const user = db
    .prepare("SELECT slug FROM users WHERE id = ?")
    .get(userId) as { slug?: unknown } | undefined;
  if (!user?.slug) return false;
  const legacyPath = path.join(getUserDataDir(String(user.slug)), "scheduler_state.json");
  if (!fs.existsSync(legacyPath)) return false;

  let legacy: NightlySchedulerStateRow | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(legacyPath, "utf8")) as unknown;
    if (isPlainObject(raw)) legacy = sanitizeLegacyState(raw);
  } catch {
    legacy = null;
  }
  if (!legacy) return false;

  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO nightly_scheduler_state (
         user_id, last_run_date, last_run_at, last_trace_id, last_outcome,
         last_dispatched, last_outcomes_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      userId,
      legacy.lastRunDate,
      legacy.lastRunAt,
      legacy.lastTraceId,
      legacy.lastOutcome,
      legacy.lastDispatched,
      JSON.stringify(legacy.lastOutcomes),
      legacy.updatedAt
    );

  // A concurrent importer/claim may have won the insert race; either way the valid DB row is now
  // authoritative and the legacy file is superseded.
  if (readRawState(userId)) {
    try {
      fs.renameSync(legacyPath, `${legacyPath}.migrated`);
    } catch {
      // best-effort cleanup; the DB row remains authoritative
    }
  }
  return Number(inserted.changes) === 1;
}

export function readNightlySchedulerState(userId: string): NightlySchedulerStateRow | null {
  if (!isMultiUserInitialized()) return null;
  const existing = readRawState(userId);
  if (existing) return existing;
  importLegacyNightlySchedulerState(userId);
  return readRawState(userId);
}

/**
 * Atomically claim a tenant-local run date. A single conditional UPSERT makes concurrent ticks
 * observe exactly one winner; `force` deliberately bypasses the same-date guard for reruns/tests.
 */
export function claimNightlySchedulerDate(input: ClaimNightlySchedulerDateInput): boolean {
  if (!isMultiUserInitialized()) return false;
  importLegacyNightlySchedulerState(input.userId);
  const result = getUsersDb()
    .prepare(
      `INSERT INTO nightly_scheduler_state (
         user_id, last_run_date, last_run_at, last_trace_id, last_outcome,
         last_dispatched, last_outcomes_json, updated_at
       ) VALUES (?, ?, ?, ?, 'running', 0, '[]', ?)
       ON CONFLICT(user_id) DO UPDATE SET
         last_run_date = excluded.last_run_date,
         last_run_at = excluded.last_run_at,
         last_trace_id = excluded.last_trace_id,
         last_outcome = 'running',
         last_dispatched = 0,
         last_outcomes_json = '[]',
         updated_at = excluded.updated_at
       WHERE ? = 1 OR nightly_scheduler_state.last_run_date IS NOT excluded.last_run_date`
    )
    .run(
      input.userId,
      input.localDate,
      input.runAt,
      input.traceId,
      input.runAt,
      input.force === true ? 1 : 0
    );
  return Number(result.changes) === 1;
}

/** Finish only the run that still owns the claimed local date (guards against a forced rerun). */
export function finishNightlySchedulerRun(input: FinishNightlySchedulerRunInput): boolean {
  if (!isMultiUserInitialized()) return false;
  const result = getUsersDb()
    .prepare(
      `UPDATE nightly_scheduler_state
       SET last_outcome = ?, last_dispatched = ?, last_outcomes_json = ?, updated_at = ?
       WHERE user_id = ? AND last_run_date = ?`
    )
    .run(
      input.outcome,
      Math.max(0, Math.floor(input.dispatched)),
      JSON.stringify(input.outcomes),
      new Date().toISOString(),
      input.userId,
      input.localDate
    );
  return Number(result.changes) === 1;
}

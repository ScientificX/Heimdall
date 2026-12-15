import fs from "node:fs";
import path from "node:path";
import { getBakeQueue, removeBakeQueueItem } from "./bake-queue";
import { getDataDir, isMultiUserInitialized, loadConfig } from "./config";
import { appendLookbookToSeedCatalog, getAllLookbooks, saveLookbookEntry } from "./db";
import { logDebug, logError, logEvent, logInfo, logWarn } from "./logger";
import { getMediaStore, inferContentType } from "./media-store";
import { getCurrentTenant } from "./tenant-context";
import type {
  AntigravityBakeJob,
  AntigravityBridgeStatus,
  BakeQueueItem,
} from "./types";

function getJobsFilePath(): string {
  return path.join(getDataDir(), "antigravity_jobs.json");
}

function getBridgeCredentials(): {
  address: string;
  csrfToken: string;
  projectId: string | undefined;
} | null {
  const address = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  const projectId = (process.env.ANTIGRAVITY_PROJECT_ID || "").trim() || undefined;
  if (!address || !csrfToken) {
    return null;
  }
  return { address, csrfToken, projectId };
}

async function callConversationService(
  method: "ListConversations" | "GetConversation" | "CreateConversation",
  body: Record<string, unknown>,
  timeoutMs = 2500
): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; error?: string }> {
  const creds = getBridgeCredentials();
  if (!creds) {
    return {
      ok: false,
      status: 0,
      json: {},
      error: "Server was not started inside an Antigravity session.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(
      `http://${creds.address}/product.v1.ConversationService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": creds.csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
      }
    );
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg =
        typeof json.message === "string"
          ? json.message
          : typeof json.error === "string"
            ? json.error
            : `HTTP ${res.status} from ConversationService/${method}`;
      return { ok: false, status: res.status, json, error: errMsg };
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      json: {},
      error:
        err instanceof Error
          ? err.name === "AbortError"
            ? "Antigravity bridge request timed out."
            : err.message
          : "Antigravity bridge request failed.",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function loadAntigravityJobs(): AntigravityBakeJob[] {
  const filePath = getJobsFilePath();
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(raw) ? (raw as AntigravityBakeJob[]) : [];
  } catch {
    return [];
  }
}

function saveAntigravityJobs(jobs: AntigravityBakeJob[]): void {
  const filePath = getJobsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(jobs.slice(0, 20), null, 2), "utf8");
}

function singleHashForJob(job: AntigravityBakeJob): string | undefined {
  return job.signatureHashes.length === 1 ? job.signatureHashes[0] : undefined;
}

export function markHashCompletedInJobs(signatureHash: string, traceId?: string): void {
  const jobs = loadAntigravityJobs();
  if (jobs.length === 0) return;
  let changed = false;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const next = jobs.map((job) => {
    if (!job.signatureHashes.includes(signatureHash)) return job;
    const completed = job.completedHashes.includes(signatureHash)
      ? job.completedHashes
      : [...job.completedHashes, signatureHash];
    const allDone = completed.length >= job.signatureHashes.length;
    changed = true;
    return {
      ...job,
      completedHashes: completed,
      status: allDone ? ("completed" as const) : job.status,
      runState: allDone ? "RUN_STATE_IDLE" : job.runState,
      updatedAt: now,
      error: allDone ? undefined : job.error,
    };
  });
  if (changed) {
    saveAntigravityJobs(next);
    for (const nextJob of next) {
      const prev = jobs.find((j) => j.jobId === nextJob.jobId);
      if (!prev) continue;
      const clearedStaleError = Boolean(prev.error && !nextJob.error);
      if (
        prev.status !== nextJob.status ||
        prev.completedHashes.length !== nextJob.completedHashes.length ||
        clearedStaleError
      ) {
        const allDone = nextJob.completedHashes.length >= nextJob.signatureHashes.length;
        const recoveredFromFailure =
          prev.status === "failed" || prev.status === "partial";
        logInfo({
          traceId,
          category: "antigravity.bridge",
          event: "job.state_changed",
          ok: true,
          signatureHash: singleHashForJob(nextJob) || signatureHash,
          durationMs: allDone
            ? Math.max(0, nowMs - (Date.parse(nextJob.createdAt) || nowMs))
            : undefined,
          message: recoveredFromFailure
            ? `Lookbook registered via API; recovered job from ${prev.status} to ${nextJob.status}.`
            : `Lookbook registered via API (${nextJob.completedHashes.length}/${nextJob.signatureHashes.length}).`,
          meta: {
            jobId: nextJob.jobId,
            conversationId: nextJob.conversationId,
            dispatchTraceId: nextJob.dispatchTraceId,
            prevStatus: prev.status,
            status: nextJob.status,
            runState: nextJob.runState,
            completed: nextJob.completedHashes.length,
            total: nextJob.signatureHashes.length,
            ingestSource: "http_api",
            recoveredFromFailure,
            clearedStaleError,
          },
        });
      }
    }
  }
}

function isBridgeAllowedForActiveTenant(): boolean {
  if (!isMultiUserInitialized()) return true;
  const tenant = getCurrentTenant();
  return Boolean(tenant && tenant.role === "admin");
}

export async function getAntigravityBridgeStatus(
  traceId?: string
): Promise<AntigravityBridgeStatus> {
  if (!isBridgeAllowedForActiveTenant()) {
    return {
      connected: false,
      reason: "Antigravity bridge is restricted to admin users.",
    };
  }
  const creds = getBridgeCredentials();
  if (!creds) {
    return {
      connected: false,
      reason: "Server was not started inside an Antigravity session.",
    };
  }
  const probe = await callConversationService(
    "ListConversations",
    { pageSize: 1, includeArchived: false },
    2500
  );
  if (!probe.ok) {
    logWarn({
      traceId,
      category: "antigravity.bridge",
      event: "bridge.offline",
      ok: false,
      error: probe.error,
    });
    return { connected: false, reason: probe.error };
  }
  return { connected: true };
}

const BAKE_EXTENSIONS = [".webp", ".jpg", ".jpeg", ".png"] as const;
const MIN_STARTUP_GRACE_MS = 45_000;
const IDLE_SETTLE_WINDOW_MS = 30_000;
const LATE_FILE_LOOKBACK_MS = 30 * 60 * 1000;
const MIN_VALID_IMAGE_BYTES = 4096;
const MAX_UNVERIFIED_IDLE_MS = 10 * 60 * 1000;

interface JobPollDiagnostics {
  parentRunState?: string;
  childCount?: number;
  runningChildCount?: number;
  runningChildIds?: string[];
  childrenCheckOk?: boolean;
  ageMs?: number;
  idleForMs?: number;
  graceReason?: "startup_grace" | "idle_settle_window" | "children_check_failed";
  httpStatus?: number;
  pollError?: boolean;
}

function findSavedBakeFile(
  signatureHash: string,
  traceId?: string,
  jobId?: string
): { fileName: string; bytes: number } | null {
  const lookbooksDir = path.join(getDataDir(), "lookbooks");
  if (!fs.existsSync(lookbooksDir)) return null;
  for (const ext of BAKE_EXTENSIONS) {
    const fileName = `bake_${signatureHash}${ext}`;
    const full = path.join(lookbooksDir, fileName);
    try {
      if (fs.existsSync(full)) {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > MIN_VALID_IMAGE_BYTES) {
          return { fileName, bytes: st.size };
        }
        if (st.isFile()) {
          logDebug({
            traceId,
            category: "antigravity.bridge",
            event: "ingest.file_incomplete",
            signatureHash,
            message: "Found bake file below minimum valid size; waiting for atomic rename.",
            meta: {
              jobId,
              fileName,
              bytes: st.size,
              minBytes: MIN_VALID_IMAGE_BYTES,
            },
          });
        }
      }
    } catch {
      // ignore stat race
    }
  }
  return null;
}

async function autoIngestCompletedFilesForJob(
  job: AntigravityBakeJob,
  lookbookHashes: Set<string>,
  traceId?: string
): Promise<string[]> {
  const completed = new Set(job.completedHashes);
  let queueItemsCache: BakeQueueItem[] | null = null;
  const slug = getCurrentTenant()?.slug || "__legacy__";
  const store = getMediaStore();
  for (const hash of job.signatureHashes) {
    if (lookbookHashes.has(hash)) {
      completed.add(hash);
      continue;
    }
    const found = findSavedBakeFile(hash, traceId, job.jobId);
    if (!found) continue;

    const itemMeta = job.items?.find((it) => it.signatureHash === hash);
    let queueMeta: BakeQueueItem | undefined;
    if (!itemMeta) {
      if (!queueItemsCache) {
        queueItemsCache = getBakeQueue();
      }
      queueMeta = queueItemsCache.find((q) => q.signatureHash === hash);
    }
    const metadataSource = itemMeta
      ? "job_items"
      : queueMeta
        ? "bake_queue"
        : "fallback";
    const lateRecovery = job.status !== "running";

    const entry = {
      id: `bake_${hash}`,
      signatureHash: hash,
      semanticKey: itemMeta?.semanticKey ?? queueMeta?.semanticKey ?? "",
      filePath: `/api/media/lookbooks/${found.fileName}`,
      title: itemMeta?.title || queueMeta?.title || job.title || `Look #${hash}`,
      garmentIds: itemMeta?.garmentIds || queueMeta?.garmentIds || [],
    };
    try {
      const localAbs = path.join(getDataDir(), "lookbooks", found.fileName);
      if (store.driver === "r2" && fs.existsSync(localAbs)) {
        const buf = fs.readFileSync(localAbs);
        await store.putObject(
          slug,
          `lookbooks/${found.fileName}`,
          buf,
          inferContentType(found.fileName)
        );
      }
      saveLookbookEntry(entry);
      appendLookbookToSeedCatalog(entry);
      removeBakeQueueItem(hash);
      lookbookHashes.add(hash);
      completed.add(hash);

      logInfo({
        traceId,
        category: "antigravity.bridge",
        event: "ingest.auto_detected",
        ok: true,
        signatureHash: hash,
        durationMs: Math.max(0, Date.now() - (Date.parse(job.createdAt) || Date.now())),
        message: lateRecovery
          ? "Late lookbook file detected on disk and auto-ingested."
          : "Lookbook file detected on disk and auto-ingested without HTTP callback.",
        meta: {
          jobId: job.jobId,
          conversationId: job.conversationId,
          dispatchTraceId: job.dispatchTraceId,
          fileName: found.fileName,
          filePath: entry.filePath,
          fileBytes: found.bytes,
          ingestSource: "disk_watcher",
          lateRecovery,
          previousJobStatus: job.status,
          metadataSource,
        },
      });
    } catch (err) {
      logError({
        traceId,
        category: "antigravity.bridge",
        event: "ingest.auto_detect_failed",
        ok: false,
        signatureHash: hash,
        error: err instanceof Error ? err.message : String(err),
        meta: {
          jobId: job.jobId,
          conversationId: job.conversationId,
          dispatchTraceId: job.dispatchTraceId,
          fileName: found.fileName,
          fileBytes: found.bytes,
        },
      });
    }
  }
  return Array.from(completed);
}

export async function syncAntigravityJobs(traceId?: string): Promise<{
  jobs: AntigravityBakeJob[];
  activeHashes: string[];
}> {
  if (!isBridgeAllowedForActiveTenant()) {
    return { jobs: [], activeHashes: [] };
  }
  const jobs = loadAntigravityJobs();
  if (jobs.length === 0) {
    return { jobs: [], activeHashes: [] };
  }

  const lookbookHashes = new Set(
    getAllLookbooks()
      .map((lb) => lb.signatureHash)
      .filter((h): h is string => Boolean(h))
  );
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  let changed = false;
  const pollDiagByJobId = new Map<string, JobPollDiagnostics>();

  const updatedJobs = await Promise.all(
    jobs.map(async (job) => {
      if (job.status === "completed" && job.error) {
        changed = true;
        return {
          ...job,
          error: undefined,
        };
      }

      const updatedMs = Date.parse(job.updatedAt || job.createdAt || "") || nowMs;
      const shouldCheckLateFiles =
        job.status !== "running" &&
        (job.status === "failed" || job.status === "partial") &&
        nowMs - updatedMs < LATE_FILE_LOOKBACK_MS;

      if (job.status !== "running" && !shouldCheckLateFiles) {
        return job;
      }

      const completed = await autoIngestCompletedFilesForJob(job, lookbookHashes, traceId);
      const completedChanged = completed.length !== job.completedHashes.length;
      if (completedChanged) {
        changed = true;
      }

      if (completed.length >= job.signatureHashes.length) {
        changed = true;
        return {
          ...job,
          completedHashes: completed,
          status: "completed" as const,
          runState: "RUN_STATE_IDLE",
          updatedAt: now,
          error: undefined,
        };
      }

      if (job.status !== "running") {
        if (completedChanged) {
          return {
            ...job,
            completedHashes: completed,
            status: completed.length > 0 ? ("partial" as const) : job.status,
            updatedAt: now,
          };
        }
        return job;
      }

      const ageMs = Math.max(0, nowMs - (Date.parse(job.createdAt) || nowMs));
      const [convRes, childrenRes] = await Promise.all([
        callConversationService("GetConversation", { conversationId: job.conversationId }, 2500),
        callConversationService(
          "ListConversations",
          { parentConversationId: job.conversationId, pageSize: 20, includeArchived: true },
          2500
        ),
      ]);

      if (!convRes.ok) {
        if (convRes.status === 404) {
          changed = true;
          pollDiagByJobId.set(job.jobId, { ageMs, httpStatus: 404 });
          return {
            ...job,
            completedHashes: completed,
            status: completed.length > 0 ? ("partial" as const) : ("failed" as const),
            runState: "RUN_STATE_IDLE",
            updatedAt: now,
            error: convRes.error || "Worker conversation no longer exists.",
          };
        }
        pollDiagByJobId.set(job.jobId, {
          ageMs,
          httpStatus: convRes.status,
          pollError: true,
        });
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "job.poll_error",
          ok: false,
          signatureHash: singleHashForJob(job),
          error: convRes.error,
          message: "Transient error polling worker conversation; keeping job active.",
          meta: {
            jobId: job.jobId,
            conversationId: job.conversationId,
            dispatchTraceId: job.dispatchTraceId,
            method: "GetConversation",
            httpStatus: convRes.status,
            ageMs,
          },
        });
        // Transient timeout or network issue — keep running state intact
        if (completedChanged) {
          changed = true;
          return { ...job, completedHashes: completed, updatedAt: now };
        }
        return job;
      }

      const convObj =
        (convRes.json.conversation as Record<string, unknown> | undefined) || convRes.json;
      const parentStateObj = convObj?.state as { runState?: string; updateTime?: string } | undefined;
      const parentRunState = String(parentStateObj?.runState || job.runState || "RUN_STATE_RUNNING");

      const childConvs =
        childrenRes.ok && Array.isArray(childrenRes.json.conversations)
          ? (childrenRes.json.conversations as Array<{
              id?: string;
              state?: { runState?: string; updateTime?: string };
            }>)
          : [];
      const runningChildren = childConvs.filter(
        (c) => c?.state?.runState === "RUN_STATE_RUNNING"
      );
      const anyChildRunning = runningChildren.length > 0;
      const runningChildIds = runningChildren
        .map((c) => c?.id)
        .filter((id): id is string => Boolean(id))
        .slice(0, 5);

      if (!childrenRes.ok) {
        logWarn({
          traceId,
          category: "antigravity.bridge",
          event: "job.poll_error",
          ok: false,
          signatureHash: singleHashForJob(job),
          error: childrenRes.error,
          message: "Failed to query child subagent conversations; deferring idle settlement.",
          meta: {
            jobId: job.jobId,
            conversationId: job.conversationId,
            dispatchTraceId: job.dispatchTraceId,
            method: "ListConversations",
            httpStatus: childrenRes.status,
            parentRunState,
            ageMs,
          },
        });
      }

      let latestActivityMs =
        Date.parse(parentStateObj?.updateTime || "") || Date.parse(job.createdAt) || nowMs;
      for (const ch of childConvs) {
        const chMs = Date.parse(ch?.state?.updateTime || "");
        if (Number.isFinite(chMs) && chMs > latestActivityMs) {
          latestActivityMs = chMs;
        }
      }

      const idleForMs = Math.max(0, nowMs - latestActivityMs);
      const parentIsIdleOrCancelling =
        parentRunState === "RUN_STATE_IDLE" || parentRunState === "RUN_STATE_CANCELLING";

      let effectiveRunState = parentRunState;
      let settledIdle = false;
      let graceReason: JobPollDiagnostics["graceReason"];

      if (anyChildRunning) {
        effectiveRunState = "SUBAGENT_RUNNING";
        settledIdle = false;
      } else if (!childrenRes.ok && parentIsIdleOrCancelling && ageMs < MAX_UNVERIFIED_IDLE_MS) {
        effectiveRunState = "CHILDREN_CHECK_RETRY";
        settledIdle = false;
        graceReason = "children_check_failed";
      } else if (parentIsIdleOrCancelling) {
        settledIdle = ageMs >= MIN_STARTUP_GRACE_MS && idleForMs >= IDLE_SETTLE_WINDOW_MS;
        if (!settledIdle) {
          effectiveRunState = "IDLE_GRACE_WAIT";
          graceReason = ageMs < MIN_STARTUP_GRACE_MS ? "startup_grace" : "idle_settle_window";
        } else {
          effectiveRunState = parentRunState;
        }
      }

      pollDiagByJobId.set(job.jobId, {
        parentRunState,
        childCount: childConvs.length,
        runningChildCount: runningChildren.length,
        runningChildIds,
        childrenCheckOk: childrenRes.ok,
        ageMs,
        idleForMs,
        ...(graceReason ? { graceReason } : {}),
        ...(!childrenRes.ok ? { httpStatus: childrenRes.status } : {}),
      });

      if (settledIdle) {
        const finalCompleted = await autoIngestCompletedFilesForJob(job, lookbookHashes, traceId);
        if (finalCompleted.length >= job.signatureHashes.length) {
          changed = true;
          return {
            ...job,
            completedHashes: finalCompleted,
            status: "completed" as const,
            runState: "RUN_STATE_IDLE",
            updatedAt: now,
            error: undefined,
          };
        }

        changed = true;
        const nextStatus =
          finalCompleted.length > 0 ? ("partial" as const) : ("failed" as const);
        return {
          ...job,
          completedHashes: finalCompleted,
          status: nextStatus,
          runState: parentRunState,
          updatedAt: now,
          error:
            nextStatus === "failed"
              ? "Worker finished without saving a lookbook image."
              : undefined,
        };
      }

      if (effectiveRunState !== job.runState || completedChanged) {
        changed = true;
        return {
          ...job,
          completedHashes: completed,
          runState: effectiveRunState,
          updatedAt: now,
        };
      }

      return job;
    })
  );

  if (changed) {
    saveAntigravityJobs(updatedJobs);
  }

  for (const uj of updatedJobs) {
    const prev = jobs.find((j) => j.jobId === uj.jobId);
    const diag = pollDiagByJobId.get(uj.jobId);
    if (!prev) continue;

    if (prev.status !== uj.status || prev.completedHashes.length !== uj.completedHashes.length) {
      const recoveredFromFailure =
        (prev.status === "failed" || prev.status === "partial") && uj.status === "completed";
      const missingHashes = uj.signatureHashes.filter((h) => !uj.completedHashes.includes(h));
      let message: string;
      if (recoveredFromFailure) {
        message = "Late lookbook image recovered on disk; job marked completed.";
      } else if (uj.status === "completed") {
        message = `All ${uj.signatureHashes.length} lookbook(s) baked and ingested.`;
      } else if (uj.status === "failed" && diag?.httpStatus === 404) {
        message = "Worker conversation no longer exists (404) before saving a lookbook image.";
      } else if (uj.status === "failed") {
        message = "Worker settled idle without saving a lookbook image after grace and settle windows elapsed.";
      } else if (uj.status === "partial") {
        message = `Job finished partially (${uj.completedHashes.length}/${uj.signatureHashes.length} lookbooks saved).`;
      } else {
        message = `Baked ${uj.completedHashes.length}/${uj.signatureHashes.length} lookbook(s); remaining items still running.`;
      }

      logEvent({
        level: uj.status === "failed" ? "error" : uj.status === "partial" ? "warn" : "info",
        traceId,
        category: "antigravity.bridge",
        event: "job.state_changed",
        ok: uj.status !== "failed",
        signatureHash: singleHashForJob(uj),
        durationMs:
          uj.status !== "running"
            ? Math.max(0, nowMs - (Date.parse(uj.createdAt) || nowMs))
            : undefined,
        message,
        error: uj.error,
        meta: {
          jobId: uj.jobId,
          conversationId: uj.conversationId,
          dispatchTraceId: uj.dispatchTraceId,
          prevStatus: prev.status,
          status: uj.status,
          prevRunState: prev.runState,
          runState: uj.runState,
          completed: uj.completedHashes.length,
          total: uj.signatureHashes.length,
          missingHashes,
          recoveredFromFailure,
          ...(diag
            ? {
                parentRunState: diag.parentRunState,
                childCount: diag.childCount,
                runningChildCount: diag.runningChildCount,
                runningChildIds: diag.runningChildIds,
                childrenCheckOk: diag.childrenCheckOk,
                ageMs: diag.ageMs,
                idleForMs: diag.idleForMs,
                minStartupGraceMs: MIN_STARTUP_GRACE_MS,
                idleSettleWindowMs: IDLE_SETTLE_WINDOW_MS,
                httpStatus: diag.httpStatus,
              }
            : {}),
        },
      });
    } else if (
      prev.status === "running" &&
      uj.status === "running" &&
      prev.runState !== uj.runState
    ) {
      let message: string;
      if (uj.runState === "SUBAGENT_RUNNING") {
        message = `Parent conversation is ${diag?.parentRunState || "RUN_STATE_IDLE"} while ${diag?.runningChildCount ?? 1} child subagent(s) are active; keeping job running.`;
      } else if (uj.runState === "IDLE_GRACE_WAIT") {
        message = `Worker idle with no active subagents; holding job during ${diag?.graceReason === "startup_grace" ? "startup grace" : "idle settle"} window before failing.`;
      } else if (uj.runState === "CHILDREN_CHECK_RETRY") {
        message = `Parent conversation is ${diag?.parentRunState || "RUN_STATE_IDLE"} while child subagent status check failed; holding job active.`;
      } else {
        message = `Worker run state changed from ${prev.runState} to ${uj.runState}.`;
      }

      logInfo({
        traceId,
        category: "antigravity.bridge",
        event: "job.run_state_changed",
        ok: true,
        signatureHash: singleHashForJob(uj),
        message,
        meta: {
          jobId: uj.jobId,
          conversationId: uj.conversationId,
          dispatchTraceId: uj.dispatchTraceId,
          prevRunState: prev.runState,
          nextRunState: uj.runState,
          completed: uj.completedHashes.length,
          total: uj.signatureHashes.length,
          ...(diag || {}),
          minStartupGraceMs: MIN_STARTUP_GRACE_MS,
          idleSettleWindowMs: IDLE_SETTLE_WINDOW_MS,
        },
      });
    } else if (prev.status === "completed" && prev.error && !uj.error) {
      logInfo({
        traceId,
        category: "antigravity.bridge",
        event: "job.stale_error_cleared",
        ok: true,
        signatureHash: singleHashForJob(uj),
        message: "Cleared stale failure message on already-completed job.",
        meta: {
          jobId: uj.jobId,
          conversationId: uj.conversationId,
          staleError: prev.error,
        },
      });
    } else if (uj.status === "running") {
      logDebug({
        traceId,
        category: "antigravity.bridge",
        event: "job.poll_heartbeat",
        signatureHash: singleHashForJob(uj),
        meta: {
          jobId: uj.jobId,
          conversationId: uj.conversationId,
          dispatchTraceId: uj.dispatchTraceId,
          runState: uj.runState,
          completed: uj.completedHashes.length,
          total: uj.signatureHashes.length,
          ...(diag || {}),
        },
      });
    }
  }

  const activeSet = new Set<string>();
  for (const job of updatedJobs) {
    if (job.status !== "running") continue;
    for (const h of job.signatureHashes) {
      if (!job.completedHashes.includes(h)) {
        activeSet.add(h);
      }
    }
  }

  return { jobs: updatedJobs, activeHashes: Array.from(activeSet) };
}

function buildAntigravityWorkerPrompt(items: BakeQueueItem[]): string {
  const dataDir = getDataDir();
  const lookbooksDir = path.join(dataDir, "lookbooks");
  const profile = loadConfig().userProfile;
  const stylePackPhrase =
    profile.stylePack === "unisex" ? "tailored fashion" : profile.stylePack;

  const itemBlocks = items
    .map((item, idx) => {
      const baseName = `bake_${item.signatureHash}`;
      const targetWebp = path.join(lookbooksDir, `${baseName}.webp`);
      const targetTmpWebp = path.join(lookbooksDir, `.tmp.${baseName}.webp`);
      return [
        `### Item ${idx + 1}: ${item.title} (#${item.signatureHash})`,
        `- Reference images (pass these to \`image-generator\`): ${item.referencePaths.join(", ")}`,
        `- Portrait prompt: ${item.prompt}`,
        `- Atomic WebP command (replace \`<GENERATED_IMAGE_PATH>\` with the file path returned by \`image-generator\`):`,
        "```bash",
        `mkdir -p "${lookbooksDir}" && { (cwebp -q 84 "<GENERATED_IMAGE_PATH>" -o "${targetTmpWebp}" && mv "${targetTmpWebp}" "${targetWebp}") || (python3 -c 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "WEBP", quality=84)' "<GENERATED_IMAGE_PATH>" "${targetTmpWebp}" && mv "${targetTmpWebp}" "${targetWebp}") || (cp "<GENERATED_IMAGE_PATH>" "${lookbooksDir}/.tmp.${baseName}.jpg" && mv "${lookbooksDir}/.tmp.${baseName}.jpg" "${lookbooksDir}/${baseName}.jpg"); }`,
        "```",
      ].join("\n");
    })
    .join("\n\n");

  return [
    `You are a Heimdall full-body lookbook baker. Generate ${items.length} portrait(s) using the \`image-generator\` subagent (Nano Banana) and save each final image atomically to disk.`,
    "",
    "Rules:",
    `1. For each item below, invoke \`image-generator\`${items.length > 1 ? " (up to 4 subagents in parallel)" : ""} with its exact reference image file paths (profile selfie + garment photos) and its portrait prompt (9:16 vertical full-body ${profile.backdropSetting} ${stylePackPhrase} portrait, head-to-shoe with full footwear visible, zero text/watermarks).`,
    "2. After `image-generator` finishes, run the item's single atomic WebP save command to write `bake_<signatureHash>.webp` (temp file + `mv`) directly into `data/lookbooks/`.",
    "3. **CRITICAL**: Do NOT run `curl`, do NOT connect to `localhost:3000`, and do NOT manually edit `wardrobe.db` or any JSON files — Heimdall automatically detects and ingests the saved file from `data/lookbooks/` as soon as it lands on disk.",
    "",
    itemBlocks,
  ].join("\n");
}

export async function dispatchBakeToAntigravity(
  items: BakeQueueItem[],
  mode: "flush_queue" | "direct_single",
  traceId?: string
): Promise<{
  ok: boolean;
  job?: AntigravityBakeJob;
  skippedHashes?: string[];
  reason?: string;
}> {
  if (!isBridgeAllowedForActiveTenant()) {
    return {
      ok: false,
      reason: "Antigravity Bridge is restricted to admin users.",
    };
  }
  const started = Date.now();
  const creds = getBridgeCredentials();
  if (!creds) {
    const reason =
      "Antigravity bridge is offline. Start Heimdall from Antigravity or use Copy Prompt / CLIProxyAPI.";
    logWarn({
      traceId,
      category: "antigravity.bridge",
      event: "dispatch.failed",
      ok: false,
      durationMs: Date.now() - started,
      error: reason,
      meta: { mode, requestedCount: items.length },
    });
    return {
      ok: false,
      reason,
    };
  }

  const { activeHashes } = await syncAntigravityJobs(traceId);
  const activeSet = new Set(activeHashes);
  const seenEligible = new Set<string>();
  const eligible = items.filter((item) => {
    if (activeSet.has(item.signatureHash) || seenEligible.has(item.signatureHash)) return false;
    seenEligible.add(item.signatureHash);
    return true;
  });
  const skippedHashes = items
    .filter((item) => activeSet.has(item.signatureHash))
    .map((item) => item.signatureHash);

  if (eligible.length === 0) {
    logWarn({
      traceId,
      category: "antigravity.bridge",
      event: "dispatch.skipped",
      ok: false,
      durationMs: Date.now() - started,
      meta: { mode, skippedHashes },
    });
    return {
      ok: false,
      skippedHashes,
      reason: "Selected outfit(s) are already baking in Antigravity.",
    };
  }

  const batch = eligible.slice(0, 10);
  const title =
    mode === "direct_single"
      ? `Heimdall Direct Render: ${batch[0].title}`
      : `Heimdall Bake Queue (${batch.length} look${batch.length === 1 ? "" : "s"})`;

  const reqBody: Record<string, unknown> = {
    title,
    tags: ["heimdall", "lookbook-bake"],
    model: "flash",
    prompt: [{ text: buildAntigravityWorkerPrompt(batch) }],
  };
  if (creds.projectId) {
    reqBody.projectId = creds.projectId;
  }

  logInfo({
    traceId,
    category: "antigravity.bridge",
    event: "dispatch.start",
    signatureHash: batch.length === 1 ? batch[0].signatureHash : undefined,
    meta: { mode, batchCount: batch.length, skippedCount: skippedHashes.length },
  });

  const createRes = await callConversationService("CreateConversation", reqBody, 8000);
  if (!createRes.ok) {
    logWarn({
      traceId,
      category: "antigravity.bridge",
      event: "dispatch.failed",
      ok: false,
      durationMs: Date.now() - started,
      error: createRes.error || "Failed to dispatch bake job to Antigravity.",
      meta: { mode, batchCount: batch.length },
    });
    return {
      ok: false,
      skippedHashes,
      reason: createRes.error || "Failed to dispatch bake job to Antigravity.",
    };
  }

  const convObj =
    (createRes.json.conversation as Record<string, unknown> | undefined) || createRes.json;
  const conversationId = String(convObj?.id || "");
  if (!conversationId) {
    logWarn({
      traceId,
      category: "antigravity.bridge",
      event: "dispatch.failed",
      ok: false,
      durationMs: Date.now() - started,
      error: "Antigravity returned no conversation ID for the bake job.",
    });
    return {
      ok: false,
      skippedHashes,
      reason: "Antigravity returned no conversation ID for the bake job.",
    };
  }

  const now = new Date().toISOString();
  const job: AntigravityBakeJob = {
    jobId: `ag_${Date.now().toString(36)}_${batch[0].signatureHash.slice(0, 6)}`,
    conversationId,
    dispatchTraceId: traceId,
    mode,
    title,
    signatureHashes: batch.map((b) => b.signatureHash),
    completedHashes: [],
    items: batch.map((b) => ({
      signatureHash: b.signatureHash,
      semanticKey: b.semanticKey,
      title: b.title,
      garmentIds: b.garmentIds,
    })),
    status: "running",
    runState: "RUN_STATE_RUNNING",
    createdAt: now,
    updatedAt: now,
  };

  const existingJobs = loadAntigravityJobs();
  saveAntigravityJobs([job, ...existingJobs]);

  logInfo({
    traceId,
    category: "antigravity.bridge",
    event: "dispatch.success",
    ok: true,
    durationMs: Date.now() - started,
    signatureHash: batch.length === 1 ? batch[0].signatureHash : undefined,
    meta: {
      jobId: job.jobId,
      conversationId,
      mode,
      batchCount: batch.length,
      skippedCount: skippedHashes.length,
      ingestMode: "disk_watcher",
      minStartupGraceMs: MIN_STARTUP_GRACE_MS,
      idleSettleWindowMs: IDLE_SETTLE_WINDOW_MS,
    },
  });

  return { ok: true, job, skippedHashes };
}

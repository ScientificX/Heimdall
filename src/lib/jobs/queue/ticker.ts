import { logError } from "../../observability/logger";
import { reconcileOrphanedReservedCreditsOnce, settlePendingRefundsOnce } from "./credit-settlement";
import { closeJobQueue, getJobsDb } from "./db";
import { reconcileDueExternalJobsOnce } from "./external-reconciler";
import { pruneTerminalJobsAndSpools, recoverStaleRunningJobs } from "./recovery-and-prune";
import {
  EXTERNAL_SWEEP_INTERVAL_MS,
  FALLBACK_TICK_MS,
  getQueueState,
  invokeDefaultJobHandlerRegistrar,
  LEASE_SWEEP_INTERVAL_MS,
  registerSchedulerHooks,
  RETENTION_SWEEP_INTERVAL_MS,
} from "./state";
import { drainAllPools } from "./worker-loop";

/**
 * @module lib/jobs/queue/ticker
 *
 * OWNS:
 *   Background scheduler timer lifecycle (`ensureJobSchedulerStarted`,
 *   `wakeScheduler`, `shutdownJobScheduler`), periodic maintenance sweeps
 *   (lease recovery, 5 s external poll, 5 s credit refund, 10 m retention
 *   prune), and graceful SIGTERM/SIGINT shutdown hooks.
 *
 * COLLABORATORS:
 *   - Upstream: `./state`, `./db`, `./credit-settlement`, `./recovery-and-prune`, `./external-reconciler`, `./worker-loop`
 *   - Siblings: registers wake hooks into `./state` at module load; re-exported from `./index.ts`
 *
 * INVARIANTS & TRAPS:
 *   - Skips boot when `NEXT_PHASE === 'phase-production-build'` or `HEIMDALL_DISABLE_JOB_WORKER === '1'`.
 *   - Uses `setInterval(...).unref?.()` so CLI/test processes never hang open.
 *
 * DEBUG TRIAGE (When X breaks -> check Y):
 *   - Pending refunds/external drops stop advancing -> `onFallbackTick()` sweep intervals
 *   - Boot skips stale-lease crash recovery -> `state.recoveredBootDbPath !== state.dbPath`
 */

function registerSignalHandlersOnce(): void {
  const state = getQueueState();
  if (state.signalsRegistered) return;
  state.signalsRegistered = true;

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    const onSignal = () => {
      const onlyUs = process.listenerCount(sig) <= 1;
      void shutdownJobScheduler(10_000).finally(() => {
        if (onlyUs) {
          process.removeListener(sig, onSignal);
          try {
            process.kill(process.pid, sig);
          } catch {
            process.exit(0);
          }
        }
      });
    };
    process.on(sig, onSignal);
  }
}

export function wakeScheduler(): void {
  const state = getQueueState();
  if (!state.started || state.shuttingDown || state.wakeScheduled) return;
  if (process.env.HEIMDALL_DISABLE_JOB_WORKER === "1") return;
  state.wakeScheduled = true;
  setImmediate(() => {
    state.wakeScheduled = false;
    if (!state.started || state.shuttingDown) return;
    drainAllPools();
  });
}

function onFallbackTick(): void {
  const state = getQueueState();
  if (!state.started || state.shuttingDown) return;
  const now = Date.now();
  if (now - state.lastLeaseSweepMs >= LEASE_SWEEP_INTERVAL_MS) {
    state.lastLeaseSweepMs = now;
    try {
      recoverStaleRunningJobs({ isBoot: false });
    } catch (err) {
      logError({
        category: "jobs",
        event: "job.lease_sweep_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (now - state.lastExternalSweepMs >= EXTERNAL_SWEEP_INTERVAL_MS) {
    state.lastExternalSweepMs = now;
    void reconcileDueExternalJobsOnce(now).catch((err) => {
      logError({
        category: "jobs",
        event: "job.external_sweep_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  if (now - state.lastRefundSweepMs >= EXTERNAL_SWEEP_INTERVAL_MS) {
    state.lastRefundSweepMs = now;
    try {
      settlePendingRefundsOnce();
    } catch (err) {
      logError({
        category: "jobs",
        event: "job.credit_refund_sweep_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (now - state.lastRetentionSweepMs >= RETENTION_SWEEP_INTERVAL_MS) {
    state.lastRetentionSweepMs = now;
    try {
      pruneTerminalJobsAndSpools();
    } catch (err) {
      logError({
        category: "jobs",
        event: "job.retention_prune_failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  drainAllPools();
}

export function ensureJobSchedulerStarted(): void {
  const state = getQueueState();
  if (state.shuttingDown) return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.HEIMDALL_DISABLE_JOB_WORKER === "1") return;

  getJobsDb();
  invokeDefaultJobHandlerRegistrar();

  if (state.recoveredBootDbPath !== state.dbPath) {
    recoverStaleRunningJobs({ isBoot: true });
    reconcileOrphanedReservedCreditsOnce();
    settlePendingRefundsOnce();
    pruneTerminalJobsAndSpools();
    state.recoveredBootDbPath = state.dbPath;
  }

  registerSignalHandlersOnce();

  if (!state.started) {
    state.started = true;
    state.tickTimer = setInterval(onFallbackTick, FALLBACK_TICK_MS);
    state.tickTimer.unref?.();
    wakeScheduler();
  }
}

export async function shutdownJobScheduler(timeoutMs = 10_000): Promise<void> {
  const state = getQueueState();
  if (state.shutdownPromise) {
    return state.shutdownPromise;
  }
  state.shuttingDown = true;
  if (state.tickTimer !== null) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }

  state.shutdownPromise = (async () => {
    const activePromises: Promise<unknown>[] = [
      ...[...state.inFlight.values()].map((s) => s.promise),
      ...state.reconciling.values(),
    ];
    if (activePromises.length > 0) {
      await Promise.race([
        Promise.allSettled(activePromises),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.max(0, timeoutMs));
          t.unref?.();
        }),
      ]);
    }
    closeJobQueue();
  })();

  return state.shutdownPromise;
}

registerSchedulerHooks({
  ensureStarted: ensureJobSchedulerStarted,
  wake: wakeScheduler,
});

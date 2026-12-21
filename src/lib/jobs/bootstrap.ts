import { registerDefaultJobHandlers } from "./handlers";
import { ensureJobSchedulerStarted, setDefaultJobHandlerRegistrar } from "./queue";

/**
 * @module lib/jobs/bootstrap
 * OWNS: Node boot entry wiring `handlers -> queue` via `setDefaultJobHandlerRegistrar()` without cyclic imports.
 * COLLABORATORS: `src/instrumentation.ts`, `./handlers/index.ts`, `./queue/index.ts`
 * INVARIANTS & TRAPS: Only module allowed to import both `./handlers` and `./queue` at boot.
 * DEBUG TRIAGE: `NO_HANDLER` after boot -> confirm `ensureJobSystemReady()` ran.
 */

setDefaultJobHandlerRegistrar(registerDefaultJobHandlers);

/**
 * Single entry point for job-triggering routes/tests after Stage A's
 * queue → handlers cycle break.
 */
export function ensureJobSystemReady(): void {
  registerDefaultJobHandlers();
  ensureJobSchedulerStarted();
}

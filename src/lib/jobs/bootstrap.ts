import { registerDefaultJobHandlers } from "./handlers";
import { ensureJobSchedulerStarted, setDefaultJobHandlerRegistrar } from "./queue";

setDefaultJobHandlerRegistrar(registerDefaultJobHandlers);

/**
 * Single entry point for job-triggering routes/tests after Stage A's
 * queue → handlers cycle break.
 */
export function ensureJobSystemReady(): void {
  registerDefaultJobHandlers();
  ensureJobSchedulerStarted();
}

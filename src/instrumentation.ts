export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.HEIMDALL_DISABLE_JOB_WORKER !== "1"
  ) {
    const { registerDefaultJobHandlers } = await import("./lib/job-handlers");
    const { ensureJobSchedulerStarted } = await import("./lib/job-queue");
    registerDefaultJobHandlers();
    ensureJobSchedulerStarted();
  }
}

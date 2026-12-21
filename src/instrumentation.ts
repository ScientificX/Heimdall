export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.HEIMDALL_DISABLE_JOB_WORKER !== "1"
  ) {
    const { ensureJobSystemReady } = await import("@/lib/jobs/bootstrap");
    ensureJobSystemReady();
    const { ensureNightlySchedulerStarted } = await import("@/lib/jobs/scheduler");
    ensureNightlySchedulerStarted();
  }
}

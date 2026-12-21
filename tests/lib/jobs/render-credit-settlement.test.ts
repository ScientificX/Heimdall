import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import {
  createUser,
  getTodayRenderUsage,
  getUsersDb,
  refundRenderCreditByKey,
  reserveRenderCreditByKey,
} from "@/lib/core/auth";
import { runWithTenant } from "@/lib/core/tenant-context";
import { getDb } from "@/lib/db";
import {
  JobConflictError,
  JobWaitTimeoutError,
  confirmJobRenderCredit,
  enqueueJob,
  getJob,
  getJobsDb,
  getJobReservationKey,
  listJobs,
  reconcileOrphanedReservedCreditsOnce,
  recoverStaleRunningJobs,
  reserveJobRenderCredit,
  retryJob,
  settleJobCredit,
  settlePendingRefundsOnce,
  waitForJob,
} from "@/lib/jobs/queue";
import type { AuthUser } from "@/types";

describe("render credit settlement (HD-035)", () => {
  let ws: TestWorkspace;
  let alice: AuthUser;

  beforeEach(() => {
    ws = createTestWorkspace();
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "Password!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  function setRunning(jobId: string, opts?: { staleLease?: boolean }): void {
    getJobsDb()
      .prepare(
        `UPDATE jobs
         SET status = 'running', attempts = 1, max_attempts = 1,
             lease_owner = 'dead-worker', lease_expires_at_ms = ?
         WHERE id = ?`
      )
      .run(opts?.staleLease ? Date.now() - 1_000 : Date.now() + 60_000, jobId);
  }

  it("settles crashed reservations exactly once, keeps commit proofs, and tolerates a missing ledger row", () => {
    const job = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(job.id, { staleLease: true });
    const reserved = reserveJobRenderCredit({
      jobId: job.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(reserved.reserved, true);
    assert.equal(reserved.usedAfter, 1);
    assert.equal(getJob(job.id)?.reservationKey, reserved.reservationKey);
    assert.equal(getJob(job.id)?.refundState, "none");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1);

    const rec = recoverStaleRunningJobs({ isBoot: false });
    assert.equal(rec.failedCount, 1);
    const after = getJob(job.id)!;
    assert.equal(after.status, "failed");
    assert.equal(after.errorCode, "LEASE_EXPIRED");
    assert.equal(after.refundState, "done");
    assert.equal(after.refundOutcome, "refunded");
    assert.equal(after.reservationKey, null);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);
    assert.equal(settleJobCredit(job.id), null);

    // If the ledger already refunded but the terminal settlement write was lost,
    // a second settlement must not decrement usage twice.
    const jobB = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(jobB.id);
    const resB = reserveJobRenderCredit({
      jobId: jobB.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(resB.reserved, true);
    assert.equal(refundRenderCreditByKey(resB.reservationKey!), "refunded");
    getJobsDb()
      .prepare(
        `UPDATE jobs SET status = 'failed', refund_state = 'pending', error_code = 'TEST',
           finished_at_ms = ?, updated_at_ms = ? WHERE id = ?`
      )
      .run(Date.now(), Date.now(), jobB.id);
    const settledB = settleJobCredit(jobB.id);
    assert.equal(settledB?.refundState, "done");
    assert.equal(settledB?.refundOutcome, "refunded");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);

    // A committed proof wins over a refund: the user kept the rendered lookbook.
    const jobC = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(jobC.id);
    const resC = reserveJobRenderCredit({
      jobId: jobC.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(resC.reserved, true);
    runWithTenant(alice, () => {
      getDb()
        .prepare(
          "INSERT OR IGNORE INTO committed_reservations (reservation_key, committed_at_ms) VALUES (?, ?)"
        )
        .run(resC.reservationKey, Date.now());
    });
    getJobsDb()
      .prepare(
        `UPDATE jobs SET status = 'failed', refund_state = 'pending', error_code = 'TEST',
           finished_at_ms = ?, updated_at_ms = ? WHERE id = ?`
      )
      .run(Date.now(), Date.now(), jobC.id);
    const settledC = settleJobCredit(jobC.id);
    assert.equal(settledC?.refundState, "done");
    assert.equal(settledC?.refundOutcome, "confirmed");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1);
    const ledgerC = getUsersDb()
      .prepare("SELECT status FROM render_credit_reservations WHERE reservation_key = ?")
      .get(resC.reservationKey) as { status: string };
    assert.equal(ledgerC.status, "committed");

    // Reservation key written but ledger row never inserted (crash before users.db reserve).
    const jobD = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    getJobsDb()
      .prepare(
        `UPDATE jobs SET status = 'failed', refund_state = 'pending', reservation_key = 'resv:missing:9'
         WHERE id = ?`
      )
      .run(jobD.id);
    const settledD = settleJobCredit(jobD.id);
    assert.equal(settledD?.refundState, "done");
    assert.equal(settledD?.refundOutcome, "noop");
    assert.equal(settledD?.reservationKey, null);
  });

  it("keeps a failed users.db settlement pending, blocks retry, and lets the 5s sweep settle later", async () => {
    const job = enqueueJob({
      user: alice,
      type: "t.credit",
      pool: "io_local",
      idempotencyKey: "credit-key",
    }).job;
    setRunning(job.id, { staleLease: true });
    const reserved = reserveJobRenderCredit({
      jobId: job.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(reserved.reserved, true);

    const renderCreditsModule = require("@/lib/core/auth/render-credits") as Record<string, unknown>;
    const originalRefund = renderCreditsModule.refundRenderCreditByKey as typeof refundRenderCreditByKey;
    renderCreditsModule.refundRenderCreditByKey = () => {
      throw new Error("users.db busy");
    };
    try {
      recoverStaleRunningJobs({ isBoot: false });
      const pending = getJob(job.id)!;
      assert.equal(pending.status, "failed");
      assert.equal(pending.refundState, "pending");
      assert.equal(pending.refundAttempts, 1);
      assert.match(pending.refundError || "", /users\.db busy/);
      assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1);

      await assert.rejects(
        () => waitForJob(job.id, { timeoutMs: 100 }),
        (err: unknown) => err instanceof JobWaitTimeoutError
      );
      assert.throws(
        () => retryJob(job.id, { userSlug: alice.slug }),
        (err: unknown) => err instanceof JobConflictError
      );

      // The active-status API union still exposes the pending settlement for polling.
      const activeWithPending = listJobs({
        userSlug: alice.slug,
        statuses: ["queued", "running", "waiting_external", "paused"],
        includeRefundPending: true,
      });
      assert.equal(activeWithPending.some((j) => j.id === job.id), true);

      // A failed + pending row is not active for the idempotency index: new work is not blocked.
      const fresh = enqueueJob({
        user: alice,
        type: "t.credit",
        pool: "io_local",
        idempotencyKey: "credit-key",
      });
      assert.equal(fresh.deduplicated, false);
      assert.notEqual(fresh.job.id, job.id);
    } finally {
      renderCreditsModule.refundRenderCreditByKey = originalRefund;
    }

    assert.equal(settlePendingRefundsOnce(), 1);
    const settled = getJob(job.id)!;
    assert.equal(settled.refundState, "done");
    assert.equal(settled.refundOutcome, "refunded");
    assert.equal(settled.refundAttempts, 2);
    assert.equal(settled.refundError, null);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);
  });

  it("reconciles orphaned ledger rows and refunds a deleted tenant without recreating its directory", () => {
    const orphan = reserveRenderCreditByKey({
      reservationKey: "resv:orphan:1",
      userId: alice.id,
      userSlug: alice.slug,
      jobId: "job_orphan_missing",
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(orphan.reserved, true);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1);
    assert.equal(reconcileOrphanedReservedCreditsOnce(), 1);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);

    const job = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(job.id);
    const reserved = reserveJobRenderCredit({
      jobId: job.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(reserved.reserved, true);
    getJobsDb()
      .prepare(
        `UPDATE jobs SET status = 'failed', refund_state = 'pending', error_code = 'TEST'
         WHERE id = ?`
      )
      .run(job.id);
    fs.rmSync(path.join(ws.dataDir, "users", "alice"), { recursive: true, force: true });
    const settled = settleJobCredit(job.id);
    assert.equal(settled?.refundState, "done");
    assert.equal(settled?.refundOutcome, "refunded");
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 0);
    assert.equal(fs.existsSync(path.join(ws.dataDir, "users", "alice")), false);
  });

  it("confirms and releases job-scoped reservations through the ledger", () => {
    const job = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(job.id);
    const first = reserveJobRenderCredit({
      jobId: job.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(first.reserved, true);
    assert.equal(getJobReservationKey(job.id), first.reservationKey);
    assert.equal(getJob(job.id)?.reservationSource, "shared");
    assert.equal(confirmJobRenderCredit(job.id), "committed");
    assert.equal(getJobReservationKey(job.id), null);
    assert.equal(getTodayRenderUsage(alice.id).sharedCount, 1);

    const job2 = enqueueJob({ user: alice, type: "t.credit", pool: "io_local" }).job;
    setRunning(job2.id);
    const second = reserveJobRenderCredit({
      jobId: job2.id,
      userId: alice.id,
      userSlug: alice.slug,
      source: "shared",
      effectiveCap: 5,
    });
    assert.equal(second.reserved, true);
    assert.notEqual(second.reservationKey, first.reservationKey);
    assert.match(second.reservationKey || "", /^resv:.*:1$/);
  });
});

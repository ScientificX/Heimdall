import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ACTIVE_JOB_STATUSES,
  describeJobTransitionNotice,
  isJobInFlight,
  isJobSettled,
  isRefundPending,
  jobPhase,
  TERMINAL_JOB_STATUSES,
} from "@/shared/job-status";
import type { JobStatus, PublicJobSummary } from "@/types";

const ALL_STATUSES: JobStatus[] = [
  "queued",
  "running",
  "waiting_external",
  "paused",
  "completed",
  "failed",
  "cancelled",
];

describe("shared job settled/in-flight predicates", () => {
  it("keeps active, terminal and paused semantics distinct while refund_pending extends in-flight", () => {
    assert.deepEqual([...ACTIVE_JOB_STATUSES].sort(), ["queued", "running", "waiting_external"]);
    assert.deepEqual([...TERMINAL_JOB_STATUSES].sort(), ["cancelled", "completed", "failed"]);

    for (const status of ALL_STATUSES) {
      const active = status === "queued" || status === "running" || status === "waiting_external";
      const terminal =
        status === "completed" || status === "failed" || status === "cancelled";
      assert.equal(isJobSettled({ status, refundState: "none" }), terminal);
      assert.equal(isJobInFlight({ status, refundState: "none" }), active);
      assert.equal(jobPhase({ status, refundState: "none" }), active ? "active" : status);

      if (terminal) {
        assert.equal(isJobSettled({ status, refundState: "pending" }), false);
        assert.equal(isJobInFlight({ status, refundState: "pending" }), true);
        assert.equal(jobPhase({ status, refundState: "pending" }), "refund_pending");
        assert.equal(isJobSettled({ status, refundState: "done" }), true);
        assert.equal(isJobInFlight({ status, refundState: "done" }), false);
        assert.equal(jobPhase({ status, refundState: "done" }), status);
      }
    }
    assert.equal(isRefundPending({ refundState: "pending" }), true);
    assert.equal(isRefundPending({ refundState: "done" }), false);
    assert.equal(isRefundPending({}), false);
  });

  it("describes merged and delayed refund notices without claiming confirmed/noop refunds", () => {
    const base = {
      status: "failed",
      refundState: "done",
      refundOutcome: "refunded",
      errorMessage: "Gateway returned HTTP 500",
    } as Pick<
      PublicJobSummary,
      "status" | "refundState" | "refundOutcome" | "errorMessage"
    >;
    assert.deepEqual(describeJobTransitionNotice(base, "active"), {
      message: "Gateway returned HTTP 500 (1 credit refunded)",
      tone: "fault",
      category: "CREDIT",
    });
    assert.deepEqual(describeJobTransitionNotice(base, "refund_pending"), {
      message: "1 render credit refunded",
      tone: "done",
      category: "CREDIT",
    });
    assert.equal(describeJobTransitionNotice(base, "paused"), null);
    assert.equal(
      describeJobTransitionNotice({ ...base, refundState: "pending" }, "active"),
      null
    );
    for (const refundOutcome of ["confirmed", "refunded_stale", "noop"] as const) {
      assert.equal(
        describeJobTransitionNotice({ ...base, refundOutcome }, "refund_pending"),
        null
      );
      assert.equal(
        describeJobTransitionNotice({ ...base, refundOutcome }, "active"),
        null
      );
    }
  });
});

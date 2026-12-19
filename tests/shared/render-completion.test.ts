import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractRenderJobId,
  formatRenderCompletionAction,
  getRenderCompletionSummary,
  isRenderJobType,
} from "@/shared/render-completion";

describe("render-completion shared helpers", () => {
  it("recognizes the four render job types only", () => {
    for (const type of ["lookbook.render", "bake_queue.flush", "triptych.run", "antigravity.bake"]) {
      assert.equal(isRenderJobType(type), true);
    }
    for (const type of ["upload.single", "logs.prune", "", null, undefined, 42]) {
      assert.equal(isRenderJobType(type), false);
    }
  });

  it("derives outcome counts from public job summaries for every render type", () => {
    assert.deepEqual(
      getRenderCompletionSummary({
        type: "lookbook.render",
        status: "completed",
        result: { filePath: "/api/media/lookbooks/live_x.webp" },
        progressDone: 1,
        progressTotal: 1,
      }),
      { renderedCount: 1, requestedCount: 1 }
    );
    assert.deepEqual(
      getRenderCompletionSummary({
        type: "lookbook.render",
        status: "failed",
        result: null,
        progressDone: 0,
        progressTotal: 1,
      }),
      { renderedCount: 0, requestedCount: 1 }
    );

    assert.deepEqual(
      getRenderCompletionSummary({
        type: "bake_queue.flush",
        status: "failed",
        result: { renderedCount: 4, requestedCount: 6, rendered: [{}, {}, {}, {}] },
        progressDone: 4,
        progressTotal: 6,
      }),
      { renderedCount: 4, requestedCount: 6 }
    );
    assert.deepEqual(
      getRenderCompletionSummary({
        type: "bake_queue.flush",
        status: "completed",
        result: { rendered: [{}, {}] },
        progressDone: 2,
        progressTotal: 3,
      }),
      { renderedCount: 2, requestedCount: 3 }
    );

    assert.deepEqual(
      getRenderCompletionSummary({
        type: "triptych.run",
        status: "completed",
        result: { generatedLookbooksCount: 6 },
        progressDone: 2,
        progressTotal: 2,
      }),
      { renderedCount: 6, requestedCount: 6 }
    );
    // Paused triptychs may not have a final result; the completed triplet count
    // (progressDone) still tells us how many lookbooks were rendered.
    assert.deepEqual(
      getRenderCompletionSummary({
        type: "triptych.run",
        status: "paused",
        result: null,
        progressDone: 1,
        progressTotal: 3,
      }),
      { renderedCount: 3, requestedCount: 9 }
    );

    assert.deepEqual(
      getRenderCompletionSummary({
        type: "antigravity.bake",
        status: "completed",
        result: {
          ok: true,
          job: { completedHashes: ["a", "b"], signatureHashes: ["a", "b", "c"] },
        },
        progressDone: 2,
        progressTotal: 3,
      }),
      { renderedCount: 2, requestedCount: 3 }
    );
    assert.deepEqual(
      getRenderCompletionSummary({
        type: "antigravity.bake",
        status: "failed",
        result: null,
        progressDone: 1,
        progressTotal: 3,
      }),
      { renderedCount: 1, requestedCount: 3 }
    );

    assert.equal(
      getRenderCompletionSummary({
        type: "upload.single",
        status: "completed",
        result: {},
        progressDone: 1,
        progressTotal: 1,
      }),
      null
    );
  });

  it("formats action labels and extracts the direct-render job id", () => {
    assert.equal(formatRenderCompletionAction(0), null);
    assert.equal(formatRenderCompletionAction(-1), null);
    assert.equal(formatRenderCompletionAction(Number.NaN), null);
    assert.equal(formatRenderCompletionAction(1), "View rendered");
    assert.equal(formatRenderCompletionAction(6), "View all 6 rendered");

    assert.equal(extractRenderJobId({ jobId: "job_abc_123456" }), "job_abc_123456");
    assert.equal(extractRenderJobId({ job: { id: "job_nested_123456" } }), "job_nested_123456");
    assert.equal(extractRenderJobId({ jobId: "  job_spaced_123456  " }), "job_spaced_123456");
    assert.equal(extractRenderJobId({}), null);
    assert.equal(extractRenderJobId(null), null);
    assert.equal(extractRenderJobId({ jobId: 42 }), null);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildRenderedBatch, extractRenderRefs } from "@/lib/lookbook/render-batch";
import type { LookbookEntry } from "@/lib/db/types";
import type { JobRecord } from "@/types";

const H1 = "11111111111111";
const H2 = "22222222222222";
const H3 = "33333333333333";
const H4 = "44444444444444";
const H5 = "55555555555555";

function makeJob(type: string, overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "job_test_abcdef",
    userId: "user_1",
    userSlug: "alice",
    type,
    pool: "io_local",
    stage: "test",
    priority: 0,
    status: "completed",
    idempotencyKey: null,
    payload: {},
    checkpoint: {},
    result: null,
    progressDone: 0,
    progressTotal: 0,
    progressLabel: "",
    attempts: 1,
    maxAttempts: 1,
    runAfterMs: 0,
    leaseOwner: null,
    leaseExpiresAtMs: null,
    externalRef: null,
    nextPollAtMs: null,
    cancelRequested: false,
    errorCode: null,
    errorMessage: null,
    traceId: "tr_test",
    createdAtMs: 1,
    updatedAtMs: 5,
    startedAtMs: 1,
    finishedAtMs: 5,
    reservationKey: null,
    reservationSource: null,
    refundState: "none",
    refundOutcome: null,
    refundAttempts: 0,
    refundError: null,
    ...overrides,
  };
}

function makeLookbook(hash: string, overrides: Partial<LookbookEntry> = {}): LookbookEntry {
  return {
    id: `live_${hash}`,
    signatureHash: hash,
    semanticKey: "semantic",
    filePath: `/api/media/lookbooks/live_${hash}.webp`,
    title: `Look ${hash.slice(0, 4)}`,
    garmentIds: [],
    createdAt: "2026-12-19T01:00:00.000Z",
    renderMeta: { source: "live" },
    ...overrides,
  };
}

describe("render-batch manifest extraction", () => {
  it("extracts a completed single render, but not a failed one", () => {
    const completed = makeJob("lookbook.render", {
      payload: { signatureHash: H1 },
      result: { filePath: "/api/media/lookbooks/live_11111111111111.webp" },
    });
    assert.deepEqual(extractRenderRefs(completed), {
      refs: [{ signatureHash: H1 }],
      requestedCount: 1,
    });

    const failed = makeJob("lookbook.render", {
      status: "failed",
      payload: { signatureHash: H1 },
    });
    assert.deepEqual(extractRenderRefs(failed), { refs: [], requestedCount: 1 });
  });

  it("unions packed-flush singles and triptych panels, dedupes, and keeps outcome order", () => {
    const job = makeJob("bake_queue.flush", {
      progressTotal: 4,
      result: {
        requestedCount: 4,
        renderedCount: 4,
        rendered: [
          { signatureHash: H1 },
          { signatureHash: H2 },
          { signatureHash: H1 },
        ],
      },
      checkpoint: {
        requestedTotal: 4,
        rendered: [{ signatureHash: H3 }, { signatureHash: H4 }],
      },
    });
    assert.deepEqual(extractRenderRefs(job), {
      refs: [
        { signatureHash: H1 },
        { signatureHash: H2 },
        { signatureHash: H3 },
        { signatureHash: H4 },
      ],
      requestedCount: 4,
    });
  });

  it("uses checkpoint.rendered when a paused flush has no final result", () => {
    const job = makeJob("bake_queue.flush", {
      status: "paused",
      result: null,
      progressTotal: 3,
      checkpoint: {
        requestedTotal: 3,
        rendered: [{ signatureHash: H1 }],
        failed: [],
      },
    });
    assert.deepEqual(extractRenderRefs(job), {
      refs: [{ signatureHash: H1 }],
      requestedCount: 3,
    });
  });

  it("extracts only completed triptych triplets in panel order with titles", () => {
    const job = makeJob("triptych.run", {
      payload: { totalTriplets: 3 },
      progressTotal: 3,
      result: { generatedLookbooksCount: 6 },
      checkpoint: {
        triplets: [
          {
            tripletIndex: 0,
            status: "done",
            panels: [
              { signatureHash: H1, title: "Left" },
              { signatureHash: H2, title: "Center" },
              { signatureHash: H3, title: "Right" },
            ],
          },
          {
            tripletIndex: 1,
            status: "done",
            panels: [
              { signatureHash: H4, title: "Second left" },
              { signatureHash: H5, title: "Second center" },
              { signatureHash: "!!bad!!", title: "Skipped" },
            ],
          },
          { tripletIndex: 2, status: "quota_paused", panels: [] },
        ],
      },
    });
    assert.deepEqual(extractRenderRefs(job), {
      refs: [
        { signatureHash: H1, title: "Left" },
        { signatureHash: H2, title: "Center" },
        { signatureHash: H3, title: "Right" },
        { signatureHash: H4, title: "Second left" },
        { signatureHash: H5, title: "Second center" },
      ],
      requestedCount: 9,
    });
  });

  it("extracts antigravity completed hashes and falls back to checkpoint metadata", () => {
    const fromResult = makeJob("antigravity.bake", {
      progressTotal: 3,
      result: {
        ok: true,
        job: {
          signatureHashes: [H1, H2, H3],
          completedHashes: [H1, H3],
          items: [
            { signatureHash: H1, title: "Baked one" },
            { signatureHash: H2, title: "Not done" },
            { signatureHash: H3, title: "Baked three" },
          ],
        },
      },
    });
    assert.deepEqual(extractRenderRefs(fromResult), {
      refs: [
        { signatureHash: H1, title: "Baked one" },
        { signatureHash: H3, title: "Baked three" },
      ],
      requestedCount: 3,
    });

    const fromCheckpoint = makeJob("antigravity.bake", {
      result: null,
      checkpoint: {
        bakeJob: {
          signatureHashes: [H1, H2],
          completedHashes: [H2],
          items: [{ signatureHash: H2, title: "Checkpoint title" }],
        },
      },
    });
    assert.deepEqual(extractRenderRefs(fromCheckpoint), {
      refs: [{ signatureHash: H2, title: "Checkpoint title" }],
      requestedCount: 2,
    });
  });

  it("builds ordered items, resolves current lookbooks, and marks deleted ones unavailable", () => {
    const job = makeJob("bake_queue.flush", {
      id: "job_batch_123456",
      status: "completed",
      finishedAtMs: 1700000000000,
      result: {
        requestedCount: 3,
        renderedCount: 3,
        rendered: [{ signatureHash: H1 }, { signatureHash: H2 }, { signatureHash: H3 }],
      },
    });
    const batch = buildRenderedBatch(job, [
      makeLookbook(H1, { id: "trip_" + H1, title: "Panel one", renderMeta: { source: "triptych" } }),
      makeLookbook(H2, { id: "live_" + H2, title: "Single two" }),
      // newest-first input duplicates must not replace the first lookup
      makeLookbook(H2, { id: "live_old_" + H2, title: "Older two" }),
    ]);
    assert.ok(batch);
    assert.equal(batch.jobId, "job_batch_123456");
    assert.equal(batch.jobType, "bake_queue.flush");
    assert.equal(batch.status, "completed");
    assert.equal(batch.completedAtMs, 1700000000000);
    assert.equal(batch.renderedCount, 3);
    assert.equal(batch.requestedCount, 3);
    assert.deepEqual(
      batch.items.map((item) => [item.signatureHash, item.title, item.unavailable, item.lookbookId]),
      [
        [H1, "Panel one", false, "trip_" + H1],
        [H2, "Single two", false, "live_" + H2],
        [H3, "Lookbook 333333", true, null],
      ]
    );
    assert.equal(batch.items[0].renderMeta?.source, "triptych");
    assert.equal(batch.items[2].filePath, null);
    assert.equal(batch.items[2].createdAt, null);
    assert.equal(batch.items[2].renderMeta, null);
  });

  it("returns null for non-render jobs", () => {
    assert.equal(buildRenderedBatch(makeJob("upload.single"), []), null);
    assert.deepEqual(extractRenderRefs(makeJob("upload.single")), {
      refs: [],
      requestedCount: 0,
    });
  });
});

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createTestWorkspace,
  extractSessionCookie,
  makeJsonRequest,
  makeRequest,
  type TestWorkspace,
} from "@/../tests/helpers/env";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { GET as renderedGET } from "@/app/api/jobs/[id]/rendered/route";
import { createUser } from "@/lib/core/auth";
import { runWithTenant } from "@/lib/core/tenant-context";
import { saveLookbookEntry } from "@/lib/db";
import { enqueueJob, getJobsDb } from "@/lib/jobs/queue";
import type { AuthUser } from "@/types";

const H1 = "11111111111111";
const H2 = "22222222222222";
const H3 = "33333333333333";

function paramsFor(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

function completeJobRow(id: string, patch: {
  status?: string;
  result?: unknown;
  checkpoint?: unknown;
  progressDone?: number;
  progressTotal?: number;
  finishedAtMs?: number;
}): void {
  const sets = [
    "status = ?",
    "result_json = ?",
    "progress_done = ?",
    "progress_total = ?",
    "finished_at_ms = ?",
  ];
  const values: Array<string | number | null> = [
    patch.status ?? "completed",
    patch.result === undefined ? null : JSON.stringify(patch.result),
    patch.progressDone ?? 0,
    patch.progressTotal ?? 0,
    patch.finishedAtMs ?? 1766090000000,
  ];
  if (patch.checkpoint !== undefined) {
    sets.push("checkpoint_json = ?");
    values.push(JSON.stringify(patch.checkpoint));
  }
  values.push(id);
  getJobsDb().prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
}

describe("GET /api/jobs/[id]/rendered", () => {
  let ws: TestWorkspace;
  let boss: AuthUser;
  let alice: AuthUser;
  let bossCookie: string;
  let aliceCookie: string;

  beforeEach(async () => {
    ws = createTestWorkspace();
    boss = createUser({
      slug: "boss",
      displayName: "Boss",
      password: "BossPassword!2026",
      role: "admin",
      dailyRenderQuota: 10,
    });
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "member",
      dailyRenderQuota: 5,
    });
    bossCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "boss", password: "BossPassword!2026" }))
    )!;
    aliceCookie = extractSessionCookie(
      await loginPOST(makeJsonRequest("/api/auth/login", { username: "alice", password: "AlicePassword!2026" }))
    )!;
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  function seedLookbook(user: AuthUser, hash: string, title: string) {
    runWithTenant(user, () => {
      saveLookbookEntry({
        id: `live_${hash}`,
        signatureHash: hash,
        semanticKey: "semantic",
        filePath: `/api/media/lookbooks/live_${hash}.webp`,
        title,
        garmentIds: [],
        createdAt: "2026-12-19T01:00:00.000Z",
        renderMeta: { source: "live", degraded: false },
      });
    });
  }

  it("requires auth, rejects malformed/unknown/non-render jobs, and returns the batch with resolved lookbooks", async () => {
    assert.equal((await renderedGET(makeRequest("/api/jobs/job_abc_123456/rendered"), paramsFor("job_abc_123456"))).status, 401);

    seedLookbook(alice, H1, "Linen overshirt");
    seedLookbook(alice, H2, "Ecru trousers");

    const flush = enqueueJob({
      user: alice,
      type: "bake_queue.flush",
      pool: "imgen_gateway",
      payload: { signatureHashes: [H1, H2, H3] },
      checkpoint: {
        rendered: [{ signatureHash: H1 }, { signatureHash: H2 }, { signatureHash: H3 }],
        requestedTotal: 3,
      },
      progressTotal: 3,
    }).job;
    completeJobRow(flush.id, {
      result: {
        requestedCount: 3,
        renderedCount: 3,
        failedCount: 0,
        rendered: [{ signatureHash: H1 }, { signatureHash: H2 }, { signatureHash: H3 }],
      },
      progressDone: 3,
      progressTotal: 3,
    });

    assert.equal(
      (await renderedGET(makeRequest("/api/jobs/bad/id/rendered", { cookie: aliceCookie }), paramsFor("bad/id"))).status,
      404
    );
    const res = await renderedGET(
      makeRequest(`/api/jobs/${flush.id}/rendered`, {
        cookie: aliceCookie,
        headers: { "x-heimdall-trace-id": "tr_render_batch" },
      }),
      paramsFor(flush.id)
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-heimdall-trace-id"), "tr_render_batch");

    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.batch.jobId, flush.id);
    assert.equal(body.batch.jobType, "bake_queue.flush");
    assert.equal(body.batch.status, "completed");
    assert.equal(body.batch.renderedCount, 3);
    assert.equal(body.batch.requestedCount, 3);
    assert.deepEqual(
      body.batch.items.map((item: { signatureHash: string; title: string; unavailable: boolean; lookbookId: string | null; filePath: string | null }) => [
        item.signatureHash,
        item.title,
        item.unavailable,
        item.lookbookId,
        item.filePath,
      ]),
      [
        [H1, "Linen overshirt", false, `live_${H1}`, `/api/media/lookbooks/live_${H1}.webp`],
        [H2, "Ecru trousers", false, `live_${H2}`, `/api/media/lookbooks/live_${H2}.webp`],
        [H3, "Lookbook 333333", true, null, null],
      ]
    );
    assert.equal("payload" in body, false);
    assert.equal("checkpoint" in body, false);
    assert.equal("payload" in body.batch, false);
    assert.equal("checkpoint" in body.batch, false);
    assert.equal(JSON.stringify(body).includes("/Users/"), false);
  });

  it("returns 409 while a render is active and 404 for non-render, unknown or cross-tenant jobs", async () => {
    const active = enqueueJob({
      user: alice,
      type: "triptych.run",
      pool: "cv_sidecar",
      payload: { totalTriplets: 1 },
      checkpoint: { triplets: [] },
      progressTotal: 1,
    }).job;

    assert.equal(
      (await renderedGET(makeRequest(`/api/jobs/${active.id}/rendered`, { cookie: aliceCookie }), paramsFor(active.id))).status,
      409
    );

    const otherType = enqueueJob({
      user: alice,
      type: "upload.single",
      pool: "cv_sidecar",
    }).job;
    completeJobRow(otherType.id, { result: {} });
    assert.equal(
      (await renderedGET(makeRequest(`/api/jobs/${otherType.id}/rendered`, { cookie: aliceCookie }), paramsFor(otherType.id))).status,
      404
    );

    const aliceJob = enqueueJob({
      user: alice,
      type: "lookbook.render",
      pool: "imgen_gateway",
      payload: { signatureHash: H1 },
    }).job;
    completeJobRow(aliceJob.id, { result: { filePath: `/api/media/lookbooks/live_${H1}.webp` } });

    // Tenant-strict for everyone, including admins.
    assert.equal(
      (await renderedGET(makeRequest(`/api/jobs/${aliceJob.id}/rendered`, { cookie: bossCookie }), paramsFor(aliceJob.id))).status,
      404
    );
    assert.equal(
      (await renderedGET(makeRequest(`/api/jobs/${aliceJob.id}/rendered`, { cookie: aliceCookie }), paramsFor(aliceJob.id))).status,
      200
    );
    assert.equal(
      (await renderedGET(makeRequest("/api/jobs/job_missing_123456/rendered", { cookie: aliceCookie }), paramsFor("job_missing_123456"))).status,
      404
    );
  });

  it("returns triptych panels in outcome order", async () => {
    seedLookbook(alice, H1, "Left panel");
    seedLookbook(alice, H2, "Center panel");
    seedLookbook(alice, H3, "Right panel");
    const job = enqueueJob({
      user: alice,
      type: "triptych.run",
      pool: "cv_sidecar",
      payload: { totalTriplets: 1 },
      progressTotal: 1,
      checkpoint: {
        triplets: [
          {
            tripletIndex: 0,
            status: "done",
            panels: [
              { signatureHash: H1, title: "Left panel" },
              { signatureHash: H2, title: "Center panel" },
              { signatureHash: H3, title: "Right panel" },
            ],
          },
        ],
      },
    }).job;
    completeJobRow(job.id, {
      result: { generatedLookbooksCount: 3, completedTriplets: 1 },
      progressDone: 1,
      progressTotal: 1,
    });

    const res = await renderedGET(
      makeRequest(`/api/jobs/${job.id}/rendered`, { cookie: aliceCookie }),
      paramsFor(job.id)
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      body.batch.items.map((item: { signatureHash: string; unavailable: boolean }) => [
        item.signatureHash,
        item.unavailable,
      ]),
      [
        [H1, false],
        [H2, false],
        [H3, false],
      ]
    );
    assert.equal(body.batch.requestedCount, 3);
    assert.deepEqual(body.batch.groups, [
      { id: "triptych:0", kind: "triptych", expectedCount: 3, ordinal: 1 },
    ]);
    assert.deepEqual(
      body.batch.items.map((item: { groupId?: string }) => item.groupId),
      ["triptych:0", "triptych:0", "triptych:0"]
    );
  });

  it("returns recorded triptych group provenance for a packed flush", async () => {
    seedLookbook(alice, H1, "Left panel");
    seedLookbook(alice, H2, "Center panel");
    seedLookbook(alice, H3, "Right panel");
    const group = { id: "triptych:0", kind: "triptych", expectedCount: 3 };
    const job = enqueueJob({
      user: alice,
      type: "bake_queue.flush",
      pool: "imgen_gateway",
      payload: { signatureHashes: [H1, H2, H3] },
      progressTotal: 3,
    }).job;
    completeJobRow(job.id, {
      result: {
        requestedCount: 3,
        renderedCount: 3,
        failedCount: 0,
        rendered: [
          { signatureHash: H1, group },
          { signatureHash: H2, group },
          { signatureHash: H3, group },
        ],
      },
      progressDone: 3,
      progressTotal: 3,
    });

    const res = await renderedGET(
      makeRequest(`/api/jobs/${job.id}/rendered`, { cookie: aliceCookie }),
      paramsFor(job.id)
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.batch.groups, [
      { id: "triptych:0", kind: "triptych", expectedCount: 3, ordinal: 1 },
    ]);
    assert.deepEqual(
      body.batch.items.map((item: { groupId?: string }) => item.groupId),
      ["triptych:0", "triptych:0", "triptych:0"]
    );
  });
});

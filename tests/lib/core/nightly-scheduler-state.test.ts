import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { createUser, getUsersDb } from "@/lib/core/auth";
import {
  claimNightlySchedulerDate,
  finishNightlySchedulerRun,
  importLegacyNightlySchedulerState,
  readNightlySchedulerState,
} from "@/lib/core/nightly-scheduler-state";
import type { AuthUser, NightlySchedulerModeOutcome } from "@/types";

describe("nightly scheduler state store", () => {
  let ws: TestWorkspace;
  let alice: AuthUser;
  let bob: AuthUser;

  beforeEach(() => {
    ws = createTestWorkspace();
    alice = createUser({
      slug: "alice",
      displayName: "Alice",
      password: "AlicePassword!2026",
      role: "admin",
    });
    bob = createUser({
      slug: "bob",
      displayName: "Bob",
      password: "BobPassword!2026",
      role: "member",
    });
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("returns null when a user has no scheduler row and keeps rows tenant-isolated", () => {
    assert.equal(readNightlySchedulerState(alice.id), null);
    assert.equal(
      (getUsersDb().prepare("SELECT COUNT(*) AS cnt FROM nightly_scheduler_state").get() as {
        cnt: number;
      }).cnt,
      0
    );

    assert.equal(
      claimNightlySchedulerDate({
        userId: alice.id,
        localDate: "2026-12-19",
        runAt: "2026-12-19T06:00:00.000Z",
        traceId: "tr_alice_1",
      }),
      true
    );
    assert.equal(readNightlySchedulerState(bob.id), null);
    assert.equal(readNightlySchedulerState(alice.id)?.lastTraceId, "tr_alice_1");
  });

  it("claims one local date atomically, resets the running row, and supports forced reruns", async () => {
    const firstRunAt = "2026-12-19T06:00:00.000Z";
    const first = claimNightlySchedulerDate({
      userId: alice.id,
      localDate: "2026-12-19",
      runAt: firstRunAt,
      traceId: "tr_first",
    });
    assert.equal(first, true);
    assert.deepEqual(readNightlySchedulerState(alice.id), {
      userId: alice.id,
      lastRunDate: "2026-12-19",
      lastRunAt: firstRunAt,
      lastTraceId: "tr_first",
      lastOutcome: "running",
      lastDispatched: 0,
      lastOutcomes: [],
      updatedAt: firstRunAt,
    });

    // Sequential and Promise-scheduled attempts both map to single SQLite UPSERTs. Only one can
    // change the row from the same claimed date.
    const sameDate = await Promise.all([
      Promise.resolve().then(() =>
        claimNightlySchedulerDate({
          userId: alice.id,
          localDate: "2026-12-19",
          runAt: "2026-12-19T06:01:00.000Z",
          traceId: "tr_loser_1",
        })
      ),
      Promise.resolve().then(() =>
        claimNightlySchedulerDate({
          userId: alice.id,
          localDate: "2026-12-19",
          runAt: "2026-12-19T06:01:00.000Z",
          traceId: "tr_loser_2",
        })
      ),
    ]);
    assert.deepEqual(sameDate, [false, false]);
    assert.equal(readNightlySchedulerState(alice.id)?.lastTraceId, "tr_first");

    assert.equal(
      claimNightlySchedulerDate({
        userId: alice.id,
        localDate: "2026-12-20",
        runAt: "2026-12-20T06:00:00.000Z",
        traceId: "tr_next",
      }),
      true
    );
    assert.equal(readNightlySchedulerState(alice.id)?.lastRunDate, "2026-12-20");
    assert.equal(readNightlySchedulerState(alice.id)?.lastTraceId, "tr_next");

    assert.equal(
      claimNightlySchedulerDate({
        userId: alice.id,
        localDate: "2026-12-20",
        runAt: "2026-12-20T07:00:00.000Z",
        traceId: "tr_forced",
        force: true,
      }),
      true
    );
    const forced = readNightlySchedulerState(alice.id);
    assert.equal(forced?.lastTraceId, "tr_forced");
    assert.equal(forced?.lastOutcome, "running");
    assert.equal(forced?.lastDispatched, 0);
    assert.deepEqual(forced?.lastOutcomes, []);
  });

  it("finishes only the matching claimed date and round-trips outcomes", () => {
    assert.equal(
      claimNightlySchedulerDate({
        userId: alice.id,
        localDate: "2026-12-19",
        runAt: "2026-12-19T06:00:00.000Z",
        traceId: "tr_finish",
      }),
      true
    );
    const outcomes: NightlySchedulerModeOutcome[] = [
      {
        mode: "office_smart",
        status: "dispatched",
        signatureHash: "abc123def45678",
        engine: "live_gateway",
        jobId: "job_packed_1",
        packed: true,
        packSummary: {
          mode: "packed",
          tripletCount: 1,
          singleCount: 0,
          estimatedCredits: 1,
          totalLooks: 3,
        },
      },
      { mode: "sharp_tailoring", status: "dispatched" },
      { mode: "zero_iron_rush", status: "cap_reached" },
    ];
    assert.equal(
      finishNightlySchedulerRun({
        userId: alice.id,
        localDate: "2026-12-18",
        outcome: "completed",
        dispatched: 3,
        outcomes,
      }),
      false
    );
    assert.equal(readNightlySchedulerState(alice.id)?.lastOutcome, "running");

    assert.equal(
      finishNightlySchedulerRun({
        userId: alice.id,
        localDate: "2026-12-19",
        outcome: "completed",
        dispatched: 2,
        outcomes,
      }),
      true
    );
    const row = readNightlySchedulerState(alice.id);
    assert.equal(row?.lastOutcome, "completed");
    assert.equal(row?.lastDispatched, 2);
    assert.deepEqual(row?.lastOutcomes, outcomes);
    assert.equal(row?.lastTraceId, "tr_finish");
  });

  it("imports a valid HD-001 JSON file once, renames it, and ignores malformed legacy data", () => {
    const tenantDir = path.join(ws.dataDir, "users", alice.slug);
    fs.mkdirSync(tenantDir, { recursive: true });
    const legacyPath = path.join(tenantDir, "scheduler_state.json");
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        lastRunDate: "2026-12-18",
        lastRunAt: "2026-12-18T06:00:00.000Z",
        lastTraceId: "tr_legacy",
        lastOutcome: "completed",
        lastDispatched: 2,
        lastOutcomes: [
          { mode: "office_smart", status: "dispatched", signatureHash: "abc123def45678" },
          { mode: "invalid", status: "not-a-status" },
        ],
        ignored: "value",
      })
    );

    const imported = readNightlySchedulerState(alice.id);
    assert.equal(imported?.lastRunDate, "2026-12-18");
    assert.equal(imported?.lastTraceId, "tr_legacy");
    assert.equal(imported?.lastOutcome, "completed");
    assert.equal(imported?.lastDispatched, 2);
    assert.deepEqual(imported?.lastOutcomes, [
      { mode: "office_smart", status: "dispatched", signatureHash: "abc123def45678" },
    ]);
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(fs.existsSync(`${legacyPath}.migrated`), true);
    assert.equal(
      claimNightlySchedulerDate({
        userId: alice.id,
        localDate: "2026-12-18",
        runAt: "2026-12-18T09:00:00.000Z",
        traceId: "tr_claim",
      }),
      false
    );
    assert.equal(importLegacyNightlySchedulerState(alice.id), false);

    const bobDir = path.join(ws.dataDir, "users", bob.slug);
    fs.mkdirSync(bobDir, { recursive: true });
    const badLegacy = path.join(bobDir, "scheduler_state.json");
    fs.writeFileSync(badLegacy, JSON.stringify({ lastRunDate: "not-a-date" }));
    assert.equal(importLegacyNightlySchedulerState(bob.id), false);
    assert.equal(readNightlySchedulerState(bob.id), null);
    assert.equal(fs.existsSync(badLegacy), true);
  });
});

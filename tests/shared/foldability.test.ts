import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TRIPTYCH_BAKER_UNIT,
  resolveFoldDisposition,
  resolveFoldViewKey,
} from "@/shared/foldability";

describe("view-scoped foldability policy", () => {
  it("derives view keys from route facts and gives the render overlay precedence", () => {
    assert.equal(
      resolveFoldViewKey({ tab: "queues", queueView: "all" }),
      "queues.all"
    );
    assert.equal(
      resolveFoldViewKey({ tab: "queues", queueView: "bake" }),
      "queues.bake"
    );
    assert.equal(
      resolveFoldViewKey({ renderedJob: "job_abcdef123456", tab: "queues", queueView: "bake" }),
      "render"
    );
    assert.equal(resolveFoldViewKey({ onboarding: true }), "closet.onboarding");
    assert.equal(
      resolveFoldViewKey({ tab: "queues", queueView: "archived" }),
      "other"
    );
    assert.equal(resolveFoldViewKey({ tab: "today" }), "other");
  });

  it("uses an allowlist so undeclared view/unit pairs are absent, not silently folded", () => {
    assert.deepEqual(resolveFoldDisposition("closet.onboarding", TRIPTYCH_BAKER_UNIT), {
      presence: "present",
      defaultOpen: true,
    });
    assert.deepEqual(resolveFoldDisposition("queues.bake", TRIPTYCH_BAKER_UNIT), {
      presence: "present",
      defaultOpen: true,
    });
    assert.deepEqual(resolveFoldDisposition("queues.all", TRIPTYCH_BAKER_UNIT), {
      presence: "present",
      defaultOpen: false,
    });
    assert.deepEqual(resolveFoldDisposition("render", TRIPTYCH_BAKER_UNIT), {
      presence: "absent",
      defaultOpen: false,
    });
    assert.deepEqual(resolveFoldDisposition("other", TRIPTYCH_BAKER_UNIT), {
      presence: "absent",
      defaultOpen: false,
    });
    assert.equal(resolveFoldDisposition("bogus.view", TRIPTYCH_BAKER_UNIT).presence, "absent");
    assert.equal(resolveFoldDisposition("queues.bake", "unknown.unit").presence, "absent");
  });

  it("returns fresh dispositions that cannot mutate the policy table", () => {
    const first = resolveFoldDisposition("queues.all", TRIPTYCH_BAKER_UNIT);
    first.presence = "present";
    first.defaultOpen = true;
    assert.deepEqual(resolveFoldDisposition("queues.all", TRIPTYCH_BAKER_UNIT), {
      presence: "present",
      defaultOpen: false,
    });

    const absent = resolveFoldDisposition("render", TRIPTYCH_BAKER_UNIT);
    absent.defaultOpen = true;
    assert.deepEqual(resolveFoldDisposition("render", TRIPTYCH_BAKER_UNIT), {
      presence: "absent",
      defaultOpen: false,
    });
  });
});

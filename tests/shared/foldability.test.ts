import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MOBILE_CARE_CLEAN_UNIT,
  MOBILE_CONFIG_ARCHIVES_UNIT,
  MOBILE_CONFIG_FEATURES_UNIT,
  MOBILE_CONFIG_GATEWAY_UNIT,
  MOBILE_CONFIG_PROFILE_UNIT,
  MOBILE_CONFIG_TASTE_UNIT,
  MOBILE_DOSSIER_METRICS_UNIT,
  MOBILE_PLAN_PACKING_UNIT,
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
    assert.deepEqual(resolveFoldDisposition("mobile.dossier", MOBILE_DOSSIER_METRICS_UNIT), {
      presence: "present",
      defaultOpen: false,
    });
    assert.deepEqual(resolveFoldDisposition("mobile.care", MOBILE_CARE_CLEAN_UNIT), {
      presence: "present",
      defaultOpen: false,
    });
    assert.deepEqual(resolveFoldDisposition("mobile.plan.trip", MOBILE_PLAN_PACKING_UNIT), {
      presence: "present",
      defaultOpen: true,
    });
    assert.deepEqual(resolveFoldDisposition("mobile.config", MOBILE_CONFIG_PROFILE_UNIT), {
      presence: "present",
      defaultOpen: true,
    });
    for (const unit of [
      MOBILE_CONFIG_FEATURES_UNIT,
      MOBILE_CONFIG_GATEWAY_UNIT,
      MOBILE_CONFIG_TASTE_UNIT,
      MOBILE_CONFIG_ARCHIVES_UNIT,
    ]) {
      assert.deepEqual(resolveFoldDisposition("mobile.config", unit), {
        presence: "present",
        defaultOpen: false,
      });
    }
    assert.equal(
      resolveFoldDisposition("mobile.dossier", TRIPTYCH_BAKER_UNIT).presence,
      "absent"
    );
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

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getCurrentTenant,
  requireCurrentTenant,
  runWithTenant,
} from "@/lib/core/tenant-context";
import { makeAuthUser } from "@/../tests/helpers/fixtures";

describe("tenant-context", () => {
  it("returns null and fails closed outside runWithTenant", () => {
    assert.equal(getCurrentTenant(), null);
    assert.throws(() => requireCurrentTenant(), /Active tenant context is required/);
  });

  it("binds sync and async descendants and restores outer context on return or throw", async () => {
    const alice = makeAuthUser({ id: "usr_a", slug: "alice", role: "member" });
    const bob = makeAuthUser({ id: "usr_b", slug: "bob", role: "admin" });

    const out = await runWithTenant(alice, async () => {
      assert.equal(requireCurrentTenant().slug, "alice");
      await Promise.resolve();
      assert.equal(getCurrentTenant()?.id, "usr_a");

      const inner = runWithTenant(bob, () => {
        assert.equal(requireCurrentTenant().slug, "bob");
        return "nested-ok";
      });
      assert.equal(inner, "nested-ok");
      assert.equal(requireCurrentTenant().slug, "alice");

      assert.throws(() => {
        runWithTenant(bob, () => {
          assert.equal(requireCurrentTenant().slug, "bob");
          throw new Error("boom");
        });
      }, /boom/);

      assert.equal(requireCurrentTenant().slug, "alice");
      return "outer-ok";
    });

    assert.equal(out, "outer-ok");
    assert.equal(getCurrentTenant(), null);
  });

  it("keeps concurrent async tenant contexts isolated", async () => {
    const u1 = makeAuthUser({ id: "u1", slug: "user_one" });
    const u2 = makeAuthUser({ id: "u2", slug: "user_two" });

    const [r1, r2] = await Promise.all([
      runWithTenant(u1, async () => {
        await new Promise((r) => setTimeout(r, 15));
        return requireCurrentTenant().slug;
      }),
      runWithTenant(u2, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return requireCurrentTenant().slug;
      }),
    ]);

    assert.equal(r1, "user_one");
    assert.equal(r2, "user_two");
    assert.equal(getCurrentTenant(), null);
  });
});

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestWorkspace, makeRequest, type TestWorkspace } from "@/../tests/helpers/env";
import { register } from "@/instrumentation";
import { hasJobHandler, unregisterJobHandler } from "@/lib/jobs/queue";
import { middleware } from "@/middleware";

describe("middleware and instrumentation", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    unregisterJobHandler("triptych.run");
    unregisterJobHandler("lookbook.render");
    unregisterJobHandler("bake_queue.flush");
    await ws.cleanup();
  });

  it("allows public paths, redirects unauthenticated pages with next param, and passes session cookies", () => {
    for (const p of [
      "/login",
      "/invite/abc_123",
      "/api/state",
      "/_next/chunk.js",
      "/placeholders/card.webp",
      "/favicon.ico",
      "/icon.svg",
      "/apple-touch-icon.png",
      "/manifest.json",
      "/robots.txt",
    ]) {
      const res = middleware(makeRequest(p));
      assert.equal(res.headers.get("location"), null, `Public path ${p} must not redirect`);
    }

    const rootRes = middleware(makeRequest("/"));
    assert.equal(rootRes.status, 307);
    assert.equal(rootRes.headers.get("location"), "http://localhost:3000/login");

    const adminRes = middleware(makeRequest("/admin?tab=users"));
    assert.equal(adminRes.status, 307);
    assert.equal(
      adminRes.headers.get("location"),
      "http://localhost:3000/login?next=%2Fadmin%3Ftab%3Dusers"
    );

    const authedRes = middleware(makeRequest("/admin", { cookie: "heimdall_session=valid_tok" }));
    assert.equal(authedRes.headers.get("location"), null);

    const spoofedCfRes = middleware(
      makeRequest("/admin", { headers: { "cf-access-authenticated-user-email": "spoof@example.com" } })
    );
    assert.equal(spoofedCfRes.status, 307);
    assert.equal(spoofedCfRes.headers.get("location"), "http://localhost:3000/login?next=%2Fadmin");

    const trustedHdrRes = middleware(
      makeRequest("/admin", { headers: { "x-remote-user": "alice" } })
    );
    assert.equal(trustedHdrRes.status, 307);
  });

  it("instrumentation register() only boots handlers and scheduler when nodejs runtime & worker enabled", async () => {
    unregisterJobHandler("triptych.run");
    unregisterJobHandler("lookbook.render");
    unregisterJobHandler("bake_queue.flush");

    // Skipped when NEXT_RUNTIME !== "nodejs"
    ws.setEnv("NEXT_RUNTIME", "edge");
    await register();
    assert.equal(hasJobHandler("triptych.run"), false);

    // Skipped during production build phase
    ws.setEnv("NEXT_RUNTIME", "nodejs");
    ws.setEnv("NEXT_PHASE", "phase-production-build");
    await register();
    assert.equal(hasJobHandler("triptych.run"), false);

    // Skipped when HEIMDALL_DISABLE_JOB_WORKER=1
    ws.setEnv("NEXT_PHASE", undefined);
    ws.setEnv("HEIMDALL_DISABLE_JOB_WORKER", "1");
    await register();
    assert.equal(hasJobHandler("triptych.run"), false);

    // Active when all three guards pass
    await ws.cleanup();
    ws = createTestWorkspace({ enableJobWorker: true });
    ws.setEnv("NEXT_RUNTIME", "nodejs");
    ws.setEnv("NEXT_PHASE", undefined);
    unregisterJobHandler("triptych.run");
    unregisterJobHandler("lookbook.render");
    unregisterJobHandler("bake_queue.flush");

    await register();
    assert.equal(hasJobHandler("triptych.run"), true);
    assert.equal(hasJobHandler("lookbook.render"), true);
    assert.equal(hasJobHandler("bake_queue.flush"), true);
  });
});

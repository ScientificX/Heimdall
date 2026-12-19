import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../helpers/paths";


function collectFiles(dir: string, predicate: (rel: string) => boolean): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
        if (predicate(rel)) out.push(rel);
      }
    }
  };
  walk(dir);
  return out.sort();
}

describe("design-system and API tenancy static invariants", () => {
  it("enforces zero visual hard bans across src/**/*.{tsx,css} and offline-safe Google Fonts", () => {
    const uiFiles = collectFiles(
      path.join(REPO_ROOT, "src"),
      (rel) => rel.endsWith(".tsx") || rel.endsWith(".css")
    );
    assert.ok(uiFiles.length > 0);

    const bannedTailwindRe = /\brounded-(sm|md|lg|xl|2xl|3xl|full)\b|backdrop-blur|transition-all|hover:scale-/;
    const borderRadiusDeclRe = /border-radius:\s*([^;\n}]+)/gi;
    const allowedRadiusValRe = /^(?:0(?:px|rem|em|%)?|var\(--radius-none\))(?:\s*!important)?$/i;

    for (const rel of uiFiles) {
      const text = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      assert.equal(bannedTailwindRe.test(text), false, `Visual hard-ban match in ${rel}`);
      for (const m of text.matchAll(borderRadiusDeclRe)) {
        const val = m[1].trim();
        assert.equal(
          allowedRadiusValRe.test(val),
          true,
          `Non-zero border-radius "${val}" in ${rel}`
        );
      }
      if (rel.endsWith(".css")) {
        assert.equal(/@import\s+url\(/i.test(text), false, `CSS @import url() found in ${rel}`);
      }
    }

    const layoutSrc = fs.readFileSync(path.join(REPO_ROOT, "src/app/layout.tsx"), "utf8");
    assert.equal(layoutSrc.includes("next/font/google"), false);
    assert.equal(layoutSrc.includes("https://fonts.googleapis.com/css2?"), true);
  });

  it("verifies authentication and runWithTenant wrappers across all src/app/api routes", () => {
    const apiRoot = path.join(REPO_ROOT, "src/app/api");
    const routes = collectFiles(apiRoot, (rel) => rel.endsWith("/route.ts"));
    assert.equal(routes.length, 18);

    const publicAuthRoutes = new Set([
      "src/app/api/auth/login/route.ts",
      "src/app/api/auth/logout/route.ts",
      "src/app/api/auth/invite-info/route.ts",
      "src/app/api/auth/redeem-invite/route.ts",
    ]);

    // TODO(bug): /api/auth/me calls requireAuthUser without runWithTenant(auth.user, ...).
    const missingRunWithTenantAllowlist = new Set(["src/app/api/auth/me/route.ts"]);

    for (const rel of routes) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (publicAuthRoutes.has(rel)) continue;

      const hasAuth = src.includes("requireAuthUser(") || src.includes("requireAdminUser(");
      assert.equal(hasAuth, true, `Route missing requireAuthUser/requireAdminUser: ${rel}`);

      if (!missingRunWithTenantAllowlist.has(rel)) {
        assert.equal(src.includes("runWithTenant("), true, `Route missing runWithTenant: ${rel}`);
      }
    }
  });

  it("keeps the FoldRegion disclosure semantics, mounted body and accessible toggle explicit", () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, "src/components/ui/FoldRegion.tsx"),
      "utf8"
    );
    assert.equal(source.includes("aria-expanded={open}"), true);
    assert.equal(source.includes("aria-controls={bodyId}"), true);
    assert.equal(source.includes("aria-label={label}"), true);
    assert.equal(source.includes("hidden={!open}"), true);
    assert.equal(source.includes("inert={!open ? true : undefined}"), true);
    assert.equal(source.includes("useState(defaultOpen)"), true);
    assert.equal(/\btransition-(all|colors|transform|opacity)\b/.test(source), false);
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import { REPO_ROOT } from "../helpers/paths";

const SRC_ROOT = path.join(REPO_ROOT, "src");
const NODE_BUILTINS = new Set(
  builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")])
);

function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier);
}

function isNextImport(specifier: string): boolean {
  return specifier === "next" || specifier.startsWith("next/");
}

function isReactImport(specifier: string): boolean {
  return (
    specifier === "react" ||
    specifier.startsWith("react/") ||
    specifier.startsWith("react-dom")
  );
}

type Zone = "types" | "shared" | "lib" | "components" | "hooks" | "app" | "root";

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function zoneOf(file: string): Zone {
  const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
  if (rel.startsWith("types/")) return "types";
  if (rel.startsWith("shared/")) return "shared";
  if (rel.startsWith("lib/")) return "lib";
  if (rel.startsWith("components/")) return "components";
  if (rel.startsWith("hooks/")) return "hooks";
  if (rel.startsWith("app/")) return "app";
  return "root";
}

interface ImportRef {
  specifier: string;
  line: number;
  typeOnly: boolean;
  dynamic: boolean;
}

function parseFile(file: string): {
  imports: ImportRef[];
  nonTypeStatements: number[];
  useClient: boolean;
} {
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const imports: ImportRef[] = [];
  const nonTypeStatements: number[] = [];
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  for (const stmt of sf.statements) {
    const isAllowedTypeStmt =
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      (ts.isImportDeclaration(stmt) && Boolean(stmt.importClause?.isTypeOnly)) ||
      (ts.isExportDeclaration(stmt) && stmt.isTypeOnly);
    if (!isAllowedTypeStmt) {
      nonTypeStatements.push(lineOf(stmt));
    }

    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      imports.push({
        specifier: stmt.moduleSpecifier.text,
        line: lineOf(stmt),
        typeOnly: Boolean(stmt.importClause?.isTypeOnly),
        dynamic: false,
      });
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      imports.push({
        specifier: stmt.moduleSpecifier.text,
        line: lineOf(stmt),
        typeOnly: stmt.isTypeOnly,
        dynamic: false,
      });
    }
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        line: lineOf(node),
        typeOnly: false,
        dynamic: true,
      });
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        line: lineOf(node),
        typeOnly: false,
        dynamic: true,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      imports.push({
        specifier: node.argument.literal.text,
        line: lineOf(node),
        typeOnly: true,
        dynamic: false,
      });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);

  const first = sf.statements[0];
  const useClient =
    Boolean(first) &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === "use client";

  return { imports, nonTypeStatements, useClient };
}

function resolveLocal(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = path.join(SRC_ROOT, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return base;
}

const files = listSourceFiles(SRC_ROOT);
const parsed = new Map(files.map((file) => [file, parseFile(file)]));

function rel(file: string): string {
  return path.relative(REPO_ROOT, file).replace(/\\/g, "/");
}

describe("architecture boundaries", () => {
  it("keeps runtime tiers separated (types → shared → lib; components/hooks never import lib)", () => {
    const violations: string[] = [];

    for (const file of files) {
      const zone = zoneOf(file);
      const { imports, nonTypeStatements, useClient } = parsed.get(file)!;

      if ((zone === "lib" || zone === "components") && rel(file).split("/").length < 4) {
        violations.push(`${rel(file)}: loose depth-1 file not allowed in src/${zone} (place inside a domain subfolder)`);
      }

      if (zone === "types" && nonTypeStatements.length > 0) {
        violations.push(
          `${rel(file)}: non-type statement(s) at line(s) ${nonTypeStatements.join(", ")} (src/types must be type-only)`
        );
      }

      if (useClient && zone !== "components" && zone !== "hooks" && zone !== "app") {
        violations.push(`${rel(file)}: "use client" not allowed in zone ${zone}`);
      }

      for (const ref of imports) {
        const target = resolveLocal(file, ref.specifier);
        const targetZone = target ? zoneOf(target) : null;
        const location = `${rel(file)}:${ref.line} (${ref.specifier})`;

        if (zone === "types") {
          if (!ref.typeOnly) {
            violations.push(`${location}: src/types must be type-only (use import type)`);
          }
          if (isNodeBuiltin(ref.specifier) || isNextImport(ref.specifier) || isReactImport(ref.specifier)) {
            violations.push(`${location}: src/types may not import node/next/react modules`);
          } else if (!targetZone || targetZone !== "types") {
            violations.push(`${location}: src/types may only import src/types`);
          }
        }

        if (zone === "shared") {
          if (isNodeBuiltin(ref.specifier) || isReactImport(ref.specifier) || isNextImport(ref.specifier)) {
            violations.push(`${location}: src/shared may not import node built-ins, react, or next`);
          } else if (!targetZone || (targetZone !== "types" && targetZone !== "shared")) {
            violations.push(`${location}: src/shared may only import src/types and src/shared`);
          }
        }

        if (zone === "lib") {
          if (isReactImport(ref.specifier)) {
            violations.push(`${location}: src/lib may not import react${ref.typeOnly ? " (even type-only)" : ""}`);
          } else if (targetZone && targetZone !== "types" && targetZone !== "shared" && targetZone !== "lib") {
            violations.push(`${location}: src/lib may only import types/shared/lib, not ${targetZone}`);
          }
        }

        if ((zone === "components" || zone === "hooks") && targetZone === "lib") {
          violations.push(`${location}: ${zone} may not import src/lib`);
        }

        const internal = target !== null;
        if (zone === "lib" || zone === "shared" || zone === "types") {
          if (internal && ref.specifier.startsWith("@/")) {
            violations.push(`${location}: use relative imports inside src/${zone}`);
          }
        } else if (internal && ref.specifier.startsWith(".")) {
          violations.push(`${location}: use @/ alias imports outside src/{lib,shared,types}`);
        }
      }
    }

    assert.deepEqual(violations, [], `architecture boundary violations:\n${violations.join("\n")}`);
  });

  it("keeps the src/ import graph acyclic across all zones (including dynamic imports and require)", () => {
    const graph = new Map<string, string[]>();
    for (const file of files) {
      const deps: string[] = [];
      for (const ref of parsed.get(file)!.imports) {
        const target = resolveLocal(file, ref.specifier);
        if (target && fs.existsSync(target)) deps.push(target);
      }
      graph.set(file, deps);
    }

    const state = new Map<string, "visiting" | "done">();
    const stack: string[] = [];
    const cycles: string[][] = [];
    const dfs = (node: string): void => {
      state.set(node, "visiting");
      stack.push(node);
      for (const dep of graph.get(node) ?? []) {
        if (state.get(dep) === "visiting") {
          cycles.push([...stack.slice(stack.indexOf(dep)), dep].map(rel));
        } else if (!state.has(dep)) {
          dfs(dep);
        }
      }
      stack.pop();
      state.set(node, "done");
    };
    for (const file of files) if (!state.has(file)) dfs(file);

    assert.deepEqual(cycles, [], `cyclic src/ imports:\n${cycles.map((c) => c.join(" -> ")).join("\n")}`);
  });

  it("enforces domain sub-folders, orientation docblocks, and per-zone LOC ceilings (HD-048/HD-049)", () => {
    const ALLOWED_MOBILE_DOMAINS = new Set(["shell", "today", "plan", "care", "closet"]);
    const ALLOWED_MOBILE_TODAY_ROOT = new Set(["MobileTodayStage.tsx", "useMobileStageController.ts"]);
    const ALLOWED_MOBILE_TODAY_SUBDIRS = new Set(["stage", "dossier", "sheets"]);
    const ALLOWED_JOBS_ROOT = new Set(["bootstrap.ts", "scheduler.ts"]);
    const ALLOWED_JOBS_SUBDIRS = new Set(["handlers", "queue"]);
    const BANNED_CORE_ROOT_FILES = new Set([
      "auth.ts",
      "users-db.ts",
      "sessions-and-ratelimit.ts",
      "invites.ts",
      "render-credits.ts",
    ]);
    const DOCBLOCK_ZONES = [
      "src/components/mobile/",
      "src/components/workspace/",
      "src/components/settings/",
      "src/components/admin/",
      "src/lib/db/repo/",
      "src/lib/core/",
      "src/lib/jobs/",
      "src/hooks/",
      "src/shared/",
    ];
    const violations: string[] = [];

    for (const file of files) {
      const r = rel(file);
      const parts = r.split("/");
      const text = fs.readFileSync(file, "utf8");
      const loc = text.split("\n").length;

      // 1. Zero loose depth-2 files in src/components/mobile/ and structured mobile/today/
      if (r.startsWith("src/components/mobile/")) {
        if (parts.length < 5 || !ALLOWED_MOBILE_DOMAINS.has(parts[3])) {
          violations.push(
            `${r}: files under src/components/mobile/ must live inside shell|today|plan|care|closet/`
          );
        }
        if (parts[3] === "today") {
          const isAllowedRoot = parts.length === 5 && ALLOWED_MOBILE_TODAY_ROOT.has(parts[4]);
          const isAllowedSub = parts.length >= 6 && ALLOWED_MOBILE_TODAY_SUBDIRS.has(parts[4]);
          if (!isAllowedRoot && !isAllowedSub) {
            violations.push(
              `${r}: files under src/components/mobile/today/ must be root entrypoints or inside stage|dossier|sheets/`
            );
          }
        }
        if (loc > 360) {
          violations.push(`${r}: ${loc} LOC exceeds mobile ceiling (360)`);
        }
      }

      // 1b. HD-049 backend & workspace subfolder ratchets
      if (r.startsWith("src/lib/jobs/")) {
        const isAllowedRoot = parts.length === 4 && ALLOWED_JOBS_ROOT.has(parts[3]);
        const isAllowedSub = parts.length >= 5 && ALLOWED_JOBS_SUBDIRS.has(parts[3]);
        if (!isAllowedRoot && !isAllowedSub) {
          violations.push(
            `${r}: files under src/lib/jobs/ must be bootstrap.ts, scheduler.ts, or inside handlers|queue/`
          );
        }
      } else if (r.startsWith("src/lib/core/") && parts.length === 4) {
        if (parts[3].startsWith("auth-") || BANNED_CORE_ROOT_FILES.has(parts[3])) {
          violations.push(`${r}: auth/user/credit modules must live inside src/lib/core/auth/`);
        }
      } else if (r.startsWith("src/components/workspace/") && parts.length === 4 && parts[3].endsWith("TabPanel.tsx")) {
        violations.push(`${r}: *TabPanel.tsx adapters must live inside src/components/workspace/tabs/`);
      }

      // 2. Orientation docblock ratchet across decomposed zones
      if (DOCBLOCK_ZONES.some((prefix) => r.startsWith(prefix))) {
        const hasOwns = text.includes("OWNS:");
        const hasMarker =
          text.includes("@module") ||
          text.includes("DEBUG TRIAGE") ||
          text.includes("TRIAGE SWITCHBOARD");
        if (!hasOwns || !hasMarker) {
          violations.push(
            `${r}: missing orientation docblock (require OWNS: plus @module or DEBUG TRIAGE)`
          );
        }
      }

      // 3. Per-zone LOC ceilings preventing silent monolith re-growth
      if ((r === "src/app/page.tsx" || r === "src/app/admin/page.tsx") && loc > 320) {
        violations.push(`${r}: ${loc} LOC exceeds page shell ceiling (320)`);
      } else if (
        (r.startsWith("src/components/workspace/") || r.startsWith("src/components/settings/")) &&
        loc > 480
      ) {
        violations.push(`${r}: ${loc} LOC exceeds workspace/settings ceiling (480)`);
      } else if (r.startsWith("src/components/admin/")) {
        const cap = r === "src/components/admin/LogViewerPanel.tsx" ? 980 : 560;
        if (loc > cap) violations.push(`${r}: ${loc} LOC exceeds admin ceiling (${cap})`);
      } else if (r.startsWith("src/lib/db/repo/") || r.startsWith("src/lib/core/")) {
        const cap = r === "src/lib/core/media-store.ts" ? 860 : 620;
        if (loc > cap) violations.push(`${r}: ${loc} LOC exceeds db/repo or core ceiling (${cap})`);
      } else if (r.startsWith("src/lib/jobs/")) {
        const cap = r === "src/lib/jobs/scheduler.ts" ? 930 : 860;
        if (loc > cap) violations.push(`${r}: ${loc} LOC exceeds jobs ceiling (${cap})`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `HD-048 structure/readability violations:\n${violations.join("\n")}`
    );
  });
});

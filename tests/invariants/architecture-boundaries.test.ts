import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import { REPO_ROOT } from "@/../tests/helpers/paths";

const SRC_ROOT = path.join(REPO_ROOT, "src");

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

function parseFile(file: string): { imports: ImportRef[]; useClient: boolean } {
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const imports: ImportRef[] = [];
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  for (const stmt of sf.statements) {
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

  return { imports, useClient };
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
      const { imports, useClient } = parsed.get(file)!;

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
          if (!targetZone || targetZone !== "types") {
            violations.push(`${location}: src/types may only import src/types`);
          }
        }

        if (zone === "shared") {
          if (ref.specifier.startsWith("node:") || ref.specifier === "react" || ref.specifier.startsWith("react/") || ref.specifier.startsWith("react-dom")) {
            violations.push(`${location}: src/shared may not import node: or react`);
          } else if (!targetZone || (targetZone !== "types" && targetZone !== "shared")) {
            violations.push(`${location}: src/shared may only import src/types and src/shared`);
          }
        }

        if (zone === "lib") {
          if (ref.specifier === "react" || ref.specifier.startsWith("react/") || ref.specifier.startsWith("react-dom")) {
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

  it("keeps the src/lib import graph acyclic (including dynamic imports)", () => {
    const libFiles = files.filter((file) => zoneOf(file) === "lib");
    const graph = new Map<string, string[]>();
    for (const file of libFiles) {
      const deps: string[] = [];
      for (const ref of parsed.get(file)!.imports) {
        const target = resolveLocal(file, ref.specifier);
        if (target && zoneOf(target) === "lib") deps.push(target);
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
    for (const file of libFiles) if (!state.has(file)) dfs(file);

    assert.deepEqual(cycles, [], `cyclic src/lib imports:\n${cycles.map((c) => c.join(" -> ")).join("\n")}`);
  });
});

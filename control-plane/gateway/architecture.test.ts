import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { createGatewayServices } from "./runtime.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";

const SKIP_DIRS = new Set(["node_modules", "dist", "test-helpers"]);
const PROD_SCRIPT_EXTENSIONS = [".ts", ".mts", ".js", ".mjs", ".cjs"];

async function sources(dir: string, extensions: readonly string[] = [".ts"]): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      result.push(...await sources(path, extensions));
    } else if (
      extensions.some((ext) => entry.name.endsWith(ext)) &&
      !/\.(test|integration)\.[cm]?[jt]s$/.test(entry.name)
    ) {
      result.push(path);
    }
  }
  return result;
}

function collectModuleSpecifiers(file: string, sourceText: string): string[] {
  const tree = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const pushIfStringLike = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };
  const walk = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      pushIfStringLike(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      pushIfStringLike(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      pushIfStringLike(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const expr = node.expression;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expr) && expr.text === "require";
      const isRequireResolve =
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "require" &&
        expr.name.text === "resolve";
      if (isDynamicImport || isRequire || isRequireResolve) {
        pushIfStringLike(node.arguments[0]);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(tree);
  return specifiers;
}

test("gateway services have no circular dependencies or imports of the extension entry", async () => {
  const files = await sources(import.meta.dirname); const graph = new Map<string, string[]>();
  for (const file of files) {
    const tree = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
    const imports = tree.statements.flatMap((statement) => {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
      const name = statement.moduleSpecifier.text;
      return name.startsWith(".") ? [resolve(dirname(file), name)] : [];
    });
    assert.equal(imports.some((path) => path.endsWith("/node-gateway.ts")), false, file);
    graph.set(file, imports);
  }
  const visited = new Set<string>();
  function visit(file: string, stack: string[]) {
    assert.equal(stack.includes(file), false, `circular dependency: ${[...stack, file].join(" → ")}`);
    if (visited.has(file)) return;
    for (const dependency of graph.get(file) ?? []) visit(dependency, [...stack, file]);
    visited.add(file);
  }
  for (const file of files) visit(file, []);
});

test("composition registers the 17 Node tools plus session_wait and node_recover without starting services", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-composition-"));
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [] }));
  t.after(async () => { if (old === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = old; await rm(dir, { recursive: true, force: true }); });
  const a = createGatewayServices(); const b = createGatewayServices();
  const registry = new HecatosToolRegistry();
  registerHecatosGatewayTools(registry, a);
  assert.deepEqual(registry.names(), ["node_exec", "node_read", "node_image", "node_video", "node_image_model", "node_video_model", "node_write", "node_edit", "node_session", "node_bg", "node_fs", "node_upload", "node_download", "node_transfer", "node_list", "node_update", "node_status", "session_wait", "node_recover"]);
  assert.notEqual(a.commands, b.commands); assert.notEqual(a.watchers, b.watchers); assert.notEqual(a.onboarding, b.onboarding);
  assert.equal(a.onboarding.isRunning(), false); assert.equal(b.onboarding.isRunning(), false);
  assert.equal(a.watchers.snapshot().bgTimers, 0);
});

test("production control-plane sources never import from test-helpers/", async () => {
  const controlPlaneRoot = resolve(import.meta.dirname, "..");
  const testHelpersDir = join(controlPlaneRoot, "test-helpers");
  const prodFiles = await sources(controlPlaneRoot, PROD_SCRIPT_EXTENSIONS);
  assert.ok(prodFiles.length > 0, "expected production source files under control-plane/");
  assert.ok(
    prodFiles.some((file) => file.endsWith("bin/hecatos.mjs") || file.endsWith("bin\\hecatos.mjs")),
    "expected CLI entrypoint bin/hecatos.mjs to be covered by boundary scan",
  );
  // Regression check: ensure collectModuleSpecifiers catches all import/require/type/template forms.
  assert.deepEqual(
    collectModuleSpecifiers(
      "sample.ts",
      [
        'import { a } from "../test-helpers/a.ts";',
        'export { b } from "../test-helpers/b.ts";',
        'import c = require("../test-helpers/c.ts");',
        'type D = import("../test-helpers/d.ts").WaitOptions;',
        'const e = import(`../test-helpers/e.ts`);',
        'const f = require("../test-helpers/f.ts");',
        'const g = require.resolve("../test-helpers/g.ts");',
      ].join("\n"),
    ),
    [
      "../test-helpers/a.ts",
      "../test-helpers/b.ts",
      "../test-helpers/c.ts",
      "../test-helpers/d.ts",
      "../test-helpers/e.ts",
      "../test-helpers/f.ts",
      "../test-helpers/g.ts",
    ],
  );
  for (const file of prodFiles) {
    for (const specifier of collectModuleSpecifiers(file, await readFile(file, "utf8"))) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      const isHelper = target === testHelpersDir || target.startsWith(`${testHelpersDir}/`) || target.startsWith(`${testHelpersDir}\\`);
      assert.equal(isHelper, false, `production file ${file} must not import test helper ${specifier}`);
    }
  }
});

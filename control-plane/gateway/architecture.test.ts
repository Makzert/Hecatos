import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { createGatewayServices } from "./runtime.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";

async function sources(dir: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await sources(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) result.push(path);
  }
  return result;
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

test("composition registers the 17 Node tools and adds session_wait without starting services", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-composition-"));
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [] }));
  t.after(async () => { if (old === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = old; await rm(dir, { recursive: true, force: true }); });
  const a = createGatewayServices(); const b = createGatewayServices();
  const registry = new HecatosToolRegistry();
  registerHecatosGatewayTools(registry, a);
  assert.deepEqual(registry.names(), ["node_exec", "node_read", "node_image", "node_video", "node_image_model", "node_video_model", "node_write", "node_edit", "node_session", "node_bg", "node_fs", "node_upload", "node_download", "node_transfer", "node_list", "node_update", "node_status", "session_wait"]);
  assert.notEqual(a.commands, b.commands); assert.notEqual(a.watchers, b.watchers); assert.notEqual(a.onboarding, b.onboarding);
  assert.equal(a.onboarding.isRunning(), false); assert.equal(b.onboarding.isRunning(), false);
  assert.equal(a.watchers.snapshot().bgTimers, 0);
});

import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before, after, afterEach } from "node:test";
import { createHecatosToolContext, HecatosToolRegistry } from "../../runtime/tool-contract.ts";
import { MODEL_RESULT_BYTES } from "../result-envelope.ts";
import { registerHecatosGatewayTools } from "../tools/index.ts";

// Import the production singleton only after isolating all its disk paths.
let gateway: typeof import("../../node-gateway.ts");
let root: string;
const oldEnv = { nodes: process.env.PI_NODES_CONFIG };
before(async () => {
  root = await mkdtemp(join(tmpdir(), "hecatos-gateway-watcher-"));
  process.env.PI_NODES_CONFIG = join(root, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [{ name: "test", url: "http://localhost:1", token: "test" }] }));
  gateway = await import("../../node-gateway.ts");
});
afterEach(() => gateway.clearWatcherRuntimeForTest());
after(async () => {
  for (const [key, value] of Object.entries({ PI_NODES_CONFIG: oldEnv.nodes })) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function harness(sessionId: string) {
  const registry = new HecatosToolRegistry();
  registerHecatosGatewayTools(registry, gateway.getSharedGatewayServices());
  const sent: any[] = [];
  let detach = () => {};
  const ctx = createHecatosToolContext({ sessionId, getBranch: () => [] });
  return {
    tools: registry,
    sent,
    ctx,
    start() {
      detach = gateway.attachManagedGatewaySession(sessionId, {
        postEvent: async (message: any) => {
          sent.push(message);
          return { sessionId, deliveryId: message.details.deliveryId, accepted: true };
        },
      });
    },
    stop() {
      detach();
      gateway.purgeSettledGatewaySession(sessionId);
    },
  };
}

test("gateway isolates session watcher teardown across concurrent attached sessions", async () => {
  const a = harness("session-a");
  const b = harness("session-b");
  a.start();
  b.start();
  const nodeCfg = { name: "test", url: "http://localhost:1", token: "test" };
  const bg = gateway.getSharedGatewayServices().watchers.bg;
  bg.register(nodeCfg, { commandId: "cmd-a", commandSessionId: "session-a", executionStreamId: "node:test", commandSeq: 1 }, { bgId: "bg-a", status: "running" }, "sleep 1", undefined, false);
  bg.register(nodeCfg, { commandId: "cmd-b", commandSessionId: "session-b", executionStreamId: "node:test", commandSeq: 2 }, { bgId: "bg-b", status: "running" }, "sleep 1", undefined, false);
  assert.equal(gateway.hasActiveGatewayActivityForSession("session-a"), true);
  assert.equal(gateway.hasActiveGatewayActivityForSession("session-b"), true);
  a.stop();
  assert.equal(gateway.hasActiveGatewayActivityForSession("session-a"), false);
  assert.equal(gateway.hasActiveGatewayActivityForSession("session-b"), true);
  b.stop();
  assert.equal(gateway.hasActiveGatewayActivityForSession("session-b"), false);
});

for (const waitTimeout of [1000, 0]) {
  test(`node_exec watcher integration with waitTimeout=${waitTimeout}`, async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
      const path = new URL(String(url)).pathname; calls.push(path);
      if (path === "/bg/start") assert.equal(JSON.parse(init.body).retention, "manual");
      const response = path === "/health" ? { capabilities: ["command-journal-v1"] }
        : path === "/command/head" ? { nextSeq: 1 }
        : path === "/bg/start" ? { bgId: "integration", status: "running" }
        : path === "/bg/status" ? { bgId: "integration", status: "done", exitCode: 0, stdout: "ok" }
        : undefined;
      assert.notEqual(response, undefined, path);
      return new Response(JSON.stringify(response), { status: 200 });
    });
    const h = harness(`exec-${waitTimeout}`);
    t.after(() => h.stop());
    h.start();
    const result = await h.tools.get("node_exec")!.execute("cmd", { node: "test", command: "echo ok", waitTimeout }, undefined, undefined, h.ctx);
    assert.equal(result.isError, false);
    assert.equal(result.details.backgrounded, waitTimeout === 0);
    assert.equal(calls.filter((path) => path === "/bg/start").length, 1);
    if (waitTimeout === 0) {
      assert.equal(gateway.getWatcherRuntimeSnapshotForTest().bgTimers, 1);
    } else {
      assert.equal(result.details.exitCode, 0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(gateway.getWatcherRuntimeSnapshotForTest().bgTimers, 0);
      assert.deepEqual(h.sent, []);
    }
  });
}

test("node_bg structured starts default to auto and preserve process options; manual is explicit", async (t) => {
  const configFile = process.env.PI_NODES_CONFIG!;
  const originalConfig = await readFile(configFile, "utf8");
  await writeFile(configFile, JSON.stringify({ nodes: [{ name: "test", url: "http://localhost:1", token: "test" }] }));
  t.after(() => writeFile(configFile, originalConfig));
  const starts: any[] = [];
  const health = { journalEpoch: "j", capabilities: ["command-journal-v1", "bg-io-v1", "text-encoding-v1", "exec-argv-v1"] };
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(init.body);
    const value = path === "/health" ? health
      : path === "/command/head" ? { nextSeq: starts.length + 1 }
      : path === "/bg/start" ? (() => { starts.push(body); return { bgId: `structured-${starts.length}`, status: "running", retention: body.retention, ownerId: body.ownerId }; })()
      : undefined;
    assert.notEqual(value, undefined, path);
    return new Response(JSON.stringify(value));
  });
  const h = harness("structured-owner");
  t.after(() => h.stop());
  h.start();
  const run = (id: string, params: any) => h.tools.get("node_bg")!.execute(id, { action: "start", node: "test", ...params }, undefined, undefined, h.ctx);
  const result = await run("structured-auto", { program: "python", args: ["-u", "server.py"], env: { LANG: "zh_CN.UTF-8" }, stdin: true, sourceEncoding: "utf-8" });
  assert.equal(result.isError, false); assert.equal(result.details.retention, "auto");
  assert.deepEqual(starts[0].args, ["-u", "server.py"]); assert.deepEqual(starts[0].env, { LANG: "zh_CN.UTF-8" });
  assert.equal(starts[0].stdin, true); assert.equal(starts[0].sourceEncoding, "utf-8"); assert.equal(starts[0].ownerId, "structured-owner");
  assert.equal(starts[0].command, undefined); assert.equal(starts[0].retention, "auto");
  const manual = await run("manual", { command: "echo ok", retention: "manual", shellProfile: "cmd" });
  assert.equal(manual.isError, false); assert.equal(starts[1].retention, "manual"); assert.equal(starts[1].ownerId, undefined); assert.equal(starts[1].shellProfile, "cmd");
  const invalid = await run("invalid", { program: "python", shellProfile: "cmd" });
  assert.equal(invalid.isError, true); assert.equal(starts.length, 2);
});

test("BG reads budget the complete Go JSON snapshot before the model wrapper", async (t) => {
  const configFile = process.env.PI_NODES_CONFIG!, originalConfig = await readFile(configFile, "utf8");
  await writeFile(configFile, JSON.stringify({ nodes: [{ name: "test", url: "http://localhost:1", token: "test" }] }));
  t.after(() => writeFile(configFile, originalConfig));
  const base = { bgId: "read-budget", status: "running", stdout: "", stderr: "", cursor: { stdout: 0, stderr: 0 }, gap: { stdout: false, stderr: false }, stdoutBytes: MODEL_RESULT_BYTES * 2, stderrBytes: 0,
    taskId: `read:${"t".repeat(18000)}`, ownerId: "&".repeat(200) + '"'.repeat(64), stdin: true, retention: "manual", runningMs: 1000, lastOutputAt: 1000, finalizing: false,
    input: { nextSeq: 1, pendingSeq: 0, lastSeq: 0, status: "ready", writtenBytes: 0, closed: false } };
  // encoding/json escapes HTML characters; limit covers those serialized bytes
  // plus the newline, rather than only stdout/stderr text.
  const goBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value).replaceAll("&", "\\u0026")) + 1;
  const fixedBytes = goBytes(base), budgets: number[] = [];
  assert.ok(fixedBytes > MODEL_RESULT_BYTES / 2 && fixedBytes < MODEL_RESULT_BYTES);
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const path = new URL(String(url)).pathname;
    assert.equal(path, "/bg/read");
    const budget = JSON.parse(init.body).limit ?? MODEL_RESULT_BYTES; budgets.push(budget);
    if (budget < fixedBytes) return new Response('{"errorCode":"bg_read_limit_too_small"}', { status: 413 });
    const value = { ...base, cursor: { stdout: 0, stderr: 0 } };
    let lo = 0, hi = MODEL_RESULT_BYTES;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      value.stdout = '"'.repeat(mid); value.cursor.stdout = mid;
      if (goBytes(value) <= budget) lo = mid;
      else hi = mid - 1;
    }
    value.stdout = '"'.repeat(lo); value.cursor.stdout = lo;
    return new Response(JSON.stringify(value));
  });
  const h = harness("read-budget-owner"); t.after(() => h.stop());
  h.start();
  const result = await h.tools.get("node_bg")!.execute("read-budget", { node: "test", action: "read", bgId: "read-budget" }, undefined, undefined, h.ctx);
  assert.equal(result.isError, false, result.content[0].type === "text" ? result.content[0].text : "");
  assert.equal(budgets[0], MODEL_RESULT_BYTES); assert.ok(budgets.length > 1, "wrapper escaping needs a smaller page");
  assert.ok(budgets.every(budget => budget >= fixedBytes), "a valid metadata snapshot must not be halved below its fixed cost");
  assert.ok(Buffer.byteLength(JSON.stringify(result.content)) <= MODEL_RESULT_BYTES);
  assert.ok(JSON.parse(result.content[0].type === "text" ? result.content[0].text : "{}").cursor.stdout > 0);
});

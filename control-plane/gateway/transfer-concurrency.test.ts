import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createHecatosToolContext, HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";
import { createGatewayServices } from "./runtime.ts";
import { executionStreamId, MAX_PARALLEL_LANES_PER_SESSION } from "./command-lanes.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { registerSessionExecution, setTestStageCoordinator } from "../brain/managed-runtime.ts";
import { uploadLocalFileToNode } from "./transfer.ts";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const args = { sourceNode: "a", targetNode: "b", sourcePath: "/source", targetPath: "/target" };
const caps = ["command-journal-v1", "acl-preserve-v1", "xattr-preserve-v1", "fs-stat-hash-v1", "transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1", "transfer-resume-v1", "transfer-expiry-v1", "persistent-results-v1", "journal-epoch-v1"];
async function harness(t: TestContext, managed = false) {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-transfer-safe-"));
  const oldConfig = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  const source = { name: "a", url: "http://localhost:1", token: "a" };
  const target = { name: "b", url: "http://localhost:2", token: "b" };
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [source, target] }));
  const data = Buffer.from("hello"), hash = sha(data);
  const calls: Array<{ path: string; body: any }> = [];
  let sourceHash = hash, valid = true, mutated = false;
  let afterStart: (() => void) | undefined;
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const u = new URL(url), body = JSON.parse(init.body);
    calls.push({ path: u.pathname, body });
    let result: any;
    switch (u.pathname) {
      case "/health": result = { capabilities: caps, journalEpoch: "db-" + u.port }; break;
      case "/command/head": result = { nextSeq: 1 }; break;
      case "/fs/stat": result = body.path === "/source" ? { exists: true, type: "file", size: data.length, sha256: hash } : { exists: false }; break;
      case "/transfer/download/start":
        result = { downloadId: "down", totalBytes: data.length, sha256: sourceHash };
        afterStart?.(); break;
      case "/transfer/upload/start": result = { uploadId: "up" }; break;
      case "/transfer/upload/status": result = { ranges: [] }; break;
      case "/transfer/download/chunk": result = { data: (mutated ? Buffer.from("wrong") : data).toString("base64") }; break;
      case "/transfer/upload/part": mutated = sha(Buffer.from(body.data, "base64")) !== hash; result = {}; break;
      case "/transfer/upload/commit":
        if (mutated) return Response.json({ error: "sha256 mismatch" }, { status: 422 });
        result = { path: "/target", bytes: data.length }; break;
      default: result = {};
    }
    return Response.json(result);
  });
  const services = createGatewayServices();
  const tools = new HecatosToolRegistry();
  registerHecatosGatewayTools(tools, services);
  let cleanup = () => {};
  if (managed) {
    const store = new MemoryStageStore(); store.setOwner("s", "leader");
    const coordinator = new StageCoordinator(store, "leader"); setTestStageCoordinator(coordinator);
    cleanup = registerSessionExecution("s", { assertReady() { if (!valid) throw new Error("fenced activation"); }, recovering: false });
    await coordinator.commit("s", "main", "tool_call", { toolCallId: "call", toolName: "node_transfer", input: args });
  }
  t.after(async () => {
    cleanup(); setTestStageCoordinator(undefined);
    if (oldConfig === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = oldConfig;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    services, calls, source, target,
    run(params = args, signal?: AbortSignal, call = "call", session = "s") {
      return tools.get("node_transfer")!.execute(call, params, signal, undefined, createHecatosToolContext({ sessionId: session, getBranch: () => [] }));
    },
    changeSource() { sourceHash = "changed"; },
    mutateDuringRead() { mutated = true; },
    fenceAfterStart() { afterStart = () => { valid = false; }; },
  };
}

test("same-node transfer is rejected before any request", async t => {
  const h = await harness(t);
  assert.equal((await h.run({ ...args, targetNode: "a" })).isError, true);
  assert.equal(h.calls.length, 0);
});

test("cancelled target-queued transfer consumes no sequence and starts no upload", async t => {
  const h = await harness(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  for (let slot = 0; slot < MAX_PARALLEL_LANES_PER_SESSION; slot++) {
    void h.services.commands.enqueueNode(h.target, () => gate, undefined, undefined, {
      streamKey: executionStreamId(h.target, "s", slot),
    });
  }
  const abort = new AbortController();
  const result = h.run(args, abort.signal);
  await new Promise(resolve => setTimeout(resolve, 10));
  abort.abort(); release();
  assert.equal((await result).isError, true);
  assert.equal(h.calls.some(call => call.path === "/command/head" || call.path === "/transfer/upload/start"), false);
});

test("managed source change is rejected before target start", async t => {
  const h = await harness(t, true); h.changeSource();
  const result = await h.run();
  assert.equal(result.isError, true); assert.match(result.content[0].type === "text" ? result.content[0].text : "", /source differs/);
  assert.equal(h.calls.some(call => call.path === "/transfer/upload/start"), false);
});

test("source mutation during read cannot publish bytes with a different hash", async t => {
  const h = await harness(t); h.mutateDuringRead();
  assert.equal((await h.run()).isError, true);
  assert.equal(h.calls.some(call => call.path === "/transfer/upload/abort"), true);
});

test("managed takeover after source admission fences the next target effect", async t => {
  const h = await harness(t, true); h.fenceAfterStart();
  assert.equal((await h.run()).isError, true);
  assert.equal(h.calls.some(call => call.path === "/transfer/upload/start"), false);
});

// Primitive transfer tests cannot expose a cross-call cycle in registered
// tools sharing the same command-lane graph across sessions.
test("opposite transfers and later requests on both Nodes complete", async t => {
  const h = await harness(t);
  let completed = 0, probes = 0;
  const transfers = Promise.all([
    h.run(args, undefined, "forward", "first").then((result: any) => { assert.equal(result.isError, false); completed++; }),
    h.run({ ...args, sourceNode: "b", targetNode: "a" }, undefined, "reverse", "second").then((result: any) => { assert.equal(result.isError, false); completed++; }),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([transfers, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("opposite transfers stalled")), 1000); })]);
    await Promise.all([
      h.services.commands.enqueueNode(h.source, async () => { probes++; }),
      h.services.commands.enqueueNode(h.target, async () => { probes++; }),
    ]);
    assert.equal(completed, 2); assert.equal(probes, 2);
  } finally { clearTimeout(timer); }
});

test("lost ACK on chunk [1024, 2048] succeeds when /transfer/upload/status returns merged range [{ start: 0, end: 2048 }]", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-transfer-contain-"));
  const localPath = join(dir, "payload.bin");
  const payload = Buffer.alloc(2048, 0x42);
  await writeFile(localPath, payload);
  t.after(() => rm(dir, { recursive: true, force: true }));

  let statusCalls = 0;
  let partCalls = 0;
  let commitCalls = 0;

  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    const body = JSON.parse(String(init?.body ?? "{}"));
    switch (u.pathname) {
      case "/health":
        return Response.json({ capabilities: caps, journalEpoch: "ep-contain" });
      case "/transfer/upload/start":
        return Response.json({ uploadId: "up-contain" });
      case "/transfer/upload/status":
        statusCalls++;
        if (statusCalls === 1) {
          return Response.json({ ranges: [{ start: 0, end: 1024 }] });
        }
        return Response.json({ ranges: [{ start: 0, end: 2048 }] });
      case "/transfer/upload/part":
        partCalls++;
        assert.equal(body.offset, 1024);
        assert.equal(Buffer.from(body.data, "base64").length, 1024);
        throw new Error("simulated lost ACK after server merged range");
      case "/transfer/upload/commit":
        commitCalls++;
        return Response.json({ path: "/remote/payload.bin", bytes: 2048 });
      default:
        return Response.json({});
    }
  });

  const result = await uploadLocalFileToNode(
    { name: "node-b", url: "http://localhost:19999", token: "tok-b" },
    localPath,
    "/remote/payload.bin",
    payload.length,
    sha(payload),
    undefined,
    { commandId: "cmd-contain", commandSessionId: "sess-contain", executionStreamId: "node:node-b", commandSeq: 1 },
  );

  assert.deepEqual(result, { path: "/remote/payload.bin", bytes: 2048 });
  assert.equal(statusCalls, 2);
  assert.equal(partCalls, 1, "chunk [1024, 2048] contained in merged [0, 2048] must not be retried");
  assert.equal(commitCalls, 1);
});

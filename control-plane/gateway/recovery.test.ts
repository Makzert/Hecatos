import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryStageStore, StageCommitUnavailableError, StageConflictError } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { NodeOutcomeUnknownError, registerSessionExecution, sessionIsRecovering, setTestStageCoordinator, unregisterSessionExecution, withToolStageContext } from "../brain/managed-runtime.ts";
import { createHecatosToolContext, HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";
import { createGatewayServices } from "./runtime.ts";
import { executeRecovery, observeOperation } from "./recovery.ts";
import { createFileTools } from "./tools/files.ts";
import { createCommandLanes } from "./command-lanes.ts";
import { callNodeSerialized, NodeTransportError, withNodeRequestSignal } from "./node-client.ts";
import { MODEL_RESULT_BYTES } from "./result-envelope.ts";

async function setup(
  t: any,
  options: {
    status?: string;
    statusByCmd?: Record<string, string>;
    epoch?: string;
    nextSeq?: number;
    bgInput?: { conflict?: boolean };
    bgStart?: boolean;
    healthOverride?: () => Record<string, unknown>;
    uploadStartErrorStatus?: number;
    statByPath?: Record<string, { exists: boolean; size?: number; sha256?: string }>;
  } = {},
) {
  const calls: Array<{ path: string; body: string; epoch?: string }> = [];
  const directory = await mkdtemp(join(tmpdir(), "hecatos-recovery-tools-"));
  const originalConfig = process.env.PI_NODES_CONFIG;
  const server = createServer(async (request, response) => {
    let raw = ""; for await (const part of request) raw += part;
    calls.push({ path: request.url!, body: raw, epoch: request.headers["x-hecatos-journal-epoch"] as string | undefined });
    const path = request.url;
    response.setHeader("content-type", "application/json");
    if (path === "/bg/read") {
      const value = JSON.stringify({ bgId: "original-bg", retention: "manual", status: "running", cursor: { stdout: 0, stderr: 0 }, input: { nextSeq: 2, pendingSeq: 0, lastSeq: 1, status: "written", closed: false } });
      if (Buffer.byteLength(value) + 1 > (JSON.parse(raw).limit ?? MODEL_RESULT_BYTES)) { response.statusCode = 413; return response.end('{"errorCode":"bg_read_limit_too_small"}'); }
      return response.end(value);
    }
    if (path === "/bg/write") {
      if (options.bgInput?.conflict) { response.statusCode = 409; return response.end('{"errorCode":"bg_input_sequence_conflict"}'); }
      return response.end('{"bgId":"original-bg","inputSeq":1,"status":"written","writtenBytes":9}');
    }
    if (path === "/health") {
      const baseHealth = {
        journalEpoch: options.epoch ?? "original-db",
        binarySha256: "sha-upgraded-v2",
        version: "0.4.1",
        instanceId: "inst-2",
        capabilities: ["command-journal-v1", "persistent-results-v1", "journal-epoch-v1", "job-cancel-v1", "acl-preserve-v1", "xattr-preserve-v1", "bg-io-v1"],
      };
      return response.end(JSON.stringify({ ...baseHealth, ...(options.healthOverride?.() ?? {}) }));
    }
    if (path === "/command/head") return response.end(JSON.stringify({ nextSeq: options.nextSeq ?? 3 }));
    if (path === "/command/status") {
      const parsed = raw ? JSON.parse(raw) : {};
      const cmdStatus = (typeof parsed.commandId === "string" ? options.statusByCmd?.[parsed.commandId] : undefined) ?? options.status;
      if (!cmdStatus) { response.statusCode = 404; return response.end('{"error":"unknown command"}'); }
      return response.end(JSON.stringify({ commandId: parsed.commandId ?? "original-id", status: cmdStatus, result: JSON.stringify(options.bgStart ? { bgId: "accepted-bg", stdout: "actual terminal output", stderr: "", exitCode: 0 } : { path: "/out/a", bytes: 5 }) }));
    }
    if (path === "/write") return response.end(JSON.stringify({ replayed: true, status: "succeeded", result: '{"path":"/out/a","bytes":5}' }));
    if (path === "/edit") return response.end(JSON.stringify({ replayed: true, status: "succeeded", result: '{"path":"/out/a","applied":1}' }));
    if (path === "/job/cancel") {
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed.jobId === "original-bg") return response.end('{"canceled":true,"status":"canceled"}');
      response.statusCode = 404;
      return response.end('{"error":"unknown job"}');
    }
    if (path === "/command/reconcile") {
      const parsed = raw ? JSON.parse(raw) : {};
      return response.end(JSON.stringify({ status: parsed.reconcileStatus ?? "canceled", commandId: parsed.commandId }));
    }
    if (path === "/transfer/upload/start") {
      if (options.uploadStartErrorStatus) {
        response.statusCode = options.uploadStartErrorStatus;
        return response.end('{"error":"node draining","errorCode":"node_draining"}');
      }
      return response.end('{"uploadId":"claimed-upload-1"}');
    }
    if (path === "/transfer/upload/abort") return response.end('{"aborted":true,"status":"canceled"}');
    if (path === "/fs/stat") {
      const parsed = raw ? JSON.parse(raw) : {};
      const custom = typeof parsed.path === "string" ? options.statByPath?.[parsed.path] : undefined;
      if (custom) {
        return response.end(JSON.stringify({ exists: custom.exists, type: "file", path: parsed.path, size: custom.size ?? 0, sha256: custom.sha256 ?? "" }));
      }
      return response.end(JSON.stringify({ exists: true, type: "file", path: "/source/a", size: 4, sha256: "original-source" }));
    }
    if (path === "/result/read") return response.end(JSON.stringify({ resultId: "persistent", section: "stdout", offset: 0, data: "实际结果😀", encoding: "utf8", nextOffset: 16, eof: true, totalBytes: 16, state: "ready", captureComplete: true }));
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("listener unavailable");
  const node = { name: "test", url: `http://127.0.0.1:${address.port}`, token: "test" };
  const path = join(directory, "nodes.json"); await writeFile(path, JSON.stringify({ nodes: [node] })); process.env.PI_NODES_CONFIG = path;
  const store = new MemoryStageStore(); store.setOwner("session", "leader");
  const coordinator = new StageCoordinator(store, "leader"); setTestStageCoordinator(coordinator);
  registerSessionExecution("session", { assertReady() {}, recovering: true });
  await coordinator.commit("session", "main", "tool_call", { toolCallId: "old-call", toolName: "node_write", input: { node: "test", path: "/out/a", content: "hello" } }, undefined, "original-tool");
  const serializedBody = '{ "path":"/out/a", "content":"hello", "commandId":"original-id", "streamId":"node:test", "commandSeq":3 }';
  await coordinator.commit("session", "main", "node_request", { toolCallId: "old-call", node: "test", targetUrl: node.url, pathname: "/write", method: "POST", serializedBody, journalEpoch: "original-db" }, undefined, "original-request");
  t.after(async () => { setTestStageCoordinator(undefined); unregisterSessionExecution("session"); process.env.PI_NODES_CONFIG = originalConfig;
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  return { store, coordinator, node, calls, serializedBody, run: <T>(callback: () => Promise<T>) => withToolStageContext("session", "recovery-tool", callback) };
}

test("observation and original-ID retry bypass a blocked ordinary lane and preserve exact bytes/epoch", async (t) => {
  const h = await setup(t);
  const lanes = createCommandLanes(); let release!: () => void;
  const blocked = lanes.enqueueNode(h.node, () => new Promise<void>((resolve) => { release = resolve; }));
  try {
    await h.run(() => observeOperation("original-request"));
    const value = await h.run(() => executeRecovery("node_write", { recovery: { operationRef: "original-request", action: "retry" } }));
    assert.equal(value.isError, false);
    const sent = h.calls.filter((item) => item.path === "/write"); assert.equal(sent.length, 1);
    assert.equal(sent[0].body, h.serializedBody); assert.equal(sent[0].epoch, "original-db");
    const stages = await h.store.readStages("session", "main");
    assert.equal(stages.filter(({ stage }) => stage.kind === "node_request").length, 1);
    assert(stages.some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "old-call"));
  } finally { release(); await blocked; }
});

test("BG input recovery verifies the original sequence and exact text after a lost ACK", async t => {
  for (const conflict of [false, true]) await t.test(`competing text conflict=${conflict}`, async t => {
    const h = await setup(t, { bgInput: { conflict } });
    await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "bg-old", toolName: "node_bg", input: { node: "test", action: "write", bgId: "original-bg", input: "原文\n" } });
    const original = '{ "bgId":"original-bg", "input":"原文\\n", "inputSeq":1 }';
    await h.coordinator.commit("session", "main", "node_request", { toolCallId: "bg-old", node: "test", targetUrl: h.node.url, pathname: "/bg/write", serializedBody: original, journalEpoch: "original-db", supervisorBootId: "boot", executorGeneration: "executor" }, undefined, "input-request");
    await h.run(() => observeOperation("input-request"));
    const recover = () => h.run(() => executeRecovery("node_bg", { recovery: { operationRef: "input-request", action: "adopt" } }));
    if (conflict) await assert.rejects(recover(), /409/);
    else {
      const result = await recover(); assert.equal(result.isError, false); assert.equal(result.details.inputSeq, 1);
    }
    assert.deepEqual(h.calls.filter(c => c.path === "/bg/write").map(c => c.body), [original]);
    assert.equal(h.calls.some(c => ["/agent/prepare", "/command/head", "/bg/start"].includes(c.path)), false);
    const facts = await h.store.readStages("session", "main");
    assert.equal(facts.some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "bg-old"), !conflict);
  });
});

test("write/edit recovery preserves frozen source encoding and conflict fields byte-for-byte", async t => {
  for (const endpoint of ["write", "edit"] as const) await t.test(endpoint, async t => {
    const h = await setup(t);
    const fields = endpoint === "write" ? '"content":"中文", "encoding":"utf8"' : '"edits":[{"oldText":"旧","newText":"新"}]';
    const original = `{ "path":"/out/a", ${fields}, "sourceEncoding":"gbk", "expectedSha256":"frozen-hash", "commandId":"original-id", "streamId":"node:test", "commandSeq":3 }`;
    const toolName = `node_${endpoint}`;
    await h.coordinator.commit("session", "main", "tool_call", { toolCallId: `encoded-${endpoint}`, toolName, input: { node: "test", path: "/out/a", sourceEncoding: "gbk" } });
    await h.coordinator.commit("session", "main", "node_request", { toolCallId: `encoded-${endpoint}`, node: "test", targetUrl: h.node.url, pathname: `/${endpoint}`, serializedBody: original, journalEpoch: "original-db" }, undefined, `encoded-${endpoint}-request`);
    await h.run(() => observeOperation(`encoded-${endpoint}-request`));
    const result = await h.run(() => executeRecovery(toolName, { recovery: { operationRef: `encoded-${endpoint}-request`, action: "retry" } }));
    assert.equal(result.isError, false);
    assert.deepEqual(h.calls.filter(c => c.path === `/${endpoint}`).map(c => c.body), [original]);
  });
});

test("terminal BG recovery adopts persistent output via /command/status", async t => {
  const h = await setup(t, { status: "succeeded", bgStart: true });
  await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "finished-bg", toolName: "node_bg", input: { node: "test", action: "start", command: "echo actual" } });
  await h.coordinator.commit("session", "main", "node_request", { toolCallId: "finished-bg", node: "test", targetUrl: h.node.url, pathname: "/bg/start", serializedBody: '{"command":"echo actual","commandId":"finished-command","streamId":"node:test","commandSeq":4}', journalEpoch: "original-db" }, undefined, "finished-bg-request");
  await h.run(() => observeOperation("finished-bg-request"));
  const result = await h.run(() => executeRecovery("node_bg", { recovery: { operationRef: "finished-bg-request", action: "adopt" } }));
  assert.equal(result.isError, false); assert.match(result.content[0].text, /actual terminal output/);
  assert.ok(h.calls.some(c => c.path === "/command/status"));
  assert.equal(h.calls.some(c => c.path === "/bg/start"), false);
});

test("a changed journal epoch and consumed sequence both refuse retry before mutation", async (t) => {
  for (const options of [{ epoch: "different-db" }, { nextSeq: 4 }]) {
    await t.test(JSON.stringify(options), async (t) => {
      const h = await setup(t, options); await h.run(() => observeOperation("original-request"));
      await assert.rejects(h.run(() => executeRecovery("node_write", { recovery: { operationRef: "original-request", action: "retry" } })), /epoch|sequence/);
      assert.equal(h.calls.some((item) => item.path === "/write"), false);
    });
  }
});

test("adopt uses a confirmed terminal observation and rejects replacement parameters", async (t) => {
  const h = await setup(t, { status: "succeeded" });
  await h.run(() => observeOperation("original-request"));
  await assert.rejects(h.run(() => executeRecovery("node_write", { path: "/replacement", recovery: { operationRef: "original-request", action: "adopt" } })), /cannot be combined/);
  const result = await h.run(() => executeRecovery("node_write", { recovery: { operationRef: "original-request", action: "adopt" } }));
  assert.match(result.content[0].text, /out\/a/); assert.equal(result.isError, false);
  assert.equal(h.calls.some((item) => item.path === "/write"), false);
});

test("recovery wrapper blocks new business calls but allows real result pages", async (t) => {
  const h = await setup(t);
  const registered = new HecatosToolRegistry(); const services = createGatewayServices();
  registerHecatosGatewayTools(registered, services);
  const ctx = createHecatosToolContext({ sessionId: "session", getBranch: () => [] });
  await assert.rejects(registered.get("node_write")!.execute("new-id", { node: "test", path: "/out/new", content: "new" }, undefined, undefined, ctx), /session recovering/);
  const page = await registered.get("node_read")!.execute("read-page", { resultRef: { node: "test", id: "persistent" }, section: "stdout" }, undefined, undefined, ctx);
  assert.equal(page.content[0].type === "text" ? page.content[0].text : "", "实际结果😀");
  assert.equal(page.details.nextOffset, 16); assert.equal(h.calls.some((item) => item.path === "/write"), false);
  services.watchers.reset();
});

test("node_recover returns tool errors on non-recovering or stale operationRef and resolves call_only cancel cleanly", async (t) => {
  const h = await setup(t);
  const registered = new HecatosToolRegistry();
  const services = createGatewayServices();
  registerHecatosGatewayTools(registered, services);
  const ctx = createHecatosToolContext({ sessionId: "session", getBranch: () => [] });
  const nodeRecover = registered.get("node_recover")!;
  try {
    // 1. Typo'd / unknown operationRef during recovery returns isError toolResult (does not throw barrier)
    const staleRes = await nodeRecover.execute("rec-stale", { operationRef: "nonexistent-op", action: "cancel" }, undefined, undefined, ctx);
    assert.equal(staleRes.isError, true);
    assert.match(staleRes.content[0].type === "text" ? staleRes.content[0].text : "", /not an unfinished confirmed operation/);

    // 2. Pending call_only op can be cancelled via node_recover without passing raw business params
    await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "undisp-1", toolName: "node_exec", input: { node: "test", command: "echo hi" } }, undefined, "undisp-stage");
    const cancelRes = await nodeRecover.execute("rec-cancel", { operationRef: "undisp-stage", action: "cancel" }, undefined, undefined, ctx);
    assert.equal(Boolean(cancelRes.isError), false);
    assert.equal(cancelRes.details?.decision, "cancel");

    // 2b. Recursive retry of a pending node_recover call is rejected as toolErrorResult (cancel remains allowed)
    registerSessionExecution("session", { recovering: true, assertReady() {} });
    await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "rec-self-1", toolName: "node_recover", input: { operationRef: "undisp-stage", action: "cancel" } }, undefined, "rec-self-stage");
    const selfRetryRes = await nodeRecover.execute("rec-self-retry", { operationRef: "rec-self-stage", action: "retry" }, undefined, undefined, ctx);
    assert.equal(selfRetryRes.isError, true);
    assert.match(selfRetryRes.content[0].type === "text" ? selfRetryRes.content[0].text : "", /cannot retry a node_recover call/);
    const selfCancelRes = await nodeRecover.execute("rec-self-cancel", { operationRef: "rec-self-stage", action: "cancel" }, undefined, undefined, ctx);
    assert.equal(Boolean(selfCancelRes.isError), false);

    // 2c. Real Raft StageConflictError during node_recover commit propagates fail-closed as infrastructure barrier
    registerSessionExecution("session", { recovering: true, assertReady() {} });
    await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "raft-409-1", toolName: "node_exec", input: { node: "test", command: "echo 409" } }, undefined, "raft-409-stage");
    const origCommit = h.store.commit.bind(h.store);
    h.store.commit = async (...args) => {
      if (args[0].kind === "context_change" && (args[0].payload as any)?.action === "recovery_decision") {
        throw new StageConflictError("stale ownerToken on 409");
      }
      return origCommit(...args);
    };
    try {
      await assert.rejects(
        nodeRecover.execute("rec-raft-409", { operationRef: "raft-409-stage", action: "cancel" }, undefined, undefined, ctx),
        /stale ownerToken on 409/,
      );
    } finally {
      h.store.commit = origCommit;
    }

    // 3. When session is NOT recovering, node_recover returns isError toolResult without throwing
    registerSessionExecution("session", { recovering: false, assertReady() {} });
    const notRecRes = await nodeRecover.execute("rec-not-recovering", { operationRef: "undisp-stage", action: "cancel" }, undefined, undefined, ctx);
    assert.equal(notRecRes.isError, true);
    assert.match(notRecRes.content[0].type === "text" ? notRecRes.content[0].text : "", /only valid when the session is recovering/);
  } finally {
    services.watchers.reset();
  }
});

test("node_write replay renders actual endpoint result instead of undefined success", async (t) => {
  // The seeded unfinished request owns slot 3; this independent rendering
  // check uses the next slot rather than proposing a conflicting identity.
  const h = await setup(t, { nextSeq: 4 });
  const result = await h.run(() => createFileTools(createCommandLanes()).node_write.execute("direct-call", { node: "test", path: "/out/a", content: "hello" }, undefined as any, undefined, createHecatosToolContext({ sessionId: "session", getBranch: () => [] })));
  assert.equal(result.content[0].text, "Wrote 5 bytes to /out/a on test");
});

test("serialized dispatch validates leadership again after request confirmation", async (t) => {
  const h = await setup(t);
  let open = true;
  registerSessionExecution("session", { recovering: false, assertReady() { if (!open) throw new Error("old leader closed"); } });
  const commit = h.store.commit.bind(h.store);
  h.store.commit = async (...args) => { const receipt = await commit(...args); if (args[0].kind === "node_request") open = false; return receipt; };
  await assert.rejects(() => h.run(() => callNodeSerialized(h.node, "/write", h.serializedBody)), /old leader closed/);
  assert.equal(h.calls.some((item) => item.path === "/write"), false);
});

test("read-only native resources can be explicitly reobserved with original parameters", async (t) => {
  const h = await setup(t);
  await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "read-old", toolName: "node_read", input: { node: "test", path: "/source/a" } });
  await h.coordinator.commit("session", "main", "node_request", { toolCallId: "read-old", node: "test", targetUrl: h.node.url, pathname: "/media/ticket", serializedBody: '{"path":"/source/a"}', journalEpoch: "original-db" }, undefined, "read-resource");
  await h.run(() => observeOperation("read-resource"));
  let called = 0;
  const result = await h.run(() => executeRecovery("node_read", { recovery: { operationRef: "read-resource", action: "retry" } }, async (operation) => {
    called++; assert.equal(operation.toolCallId, "read-old"); assert.deepEqual(operation.input, { node: "test", path: "/source/a" });
    return { content: [{ type: "text", text: "new actual observation" }], details: {}, isError: false };
  }));
  assert.equal(called, 1); assert.equal(result.details.reobserved, true);
  assert.equal(result.details.originalOperationRef, "read-resource");
});

test("a tool labelled read-only cannot reobserve a confirmed business mutation", async (t) => {
  const h = await setup(t);
  await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "read-old", toolName: "node_read", input: { node: "test", path: "/source/a" } });
  await h.coordinator.commit("session", "main", "node_request", { toolCallId: "read-old", node: "test", targetUrl: h.node.url, pathname: "/write", serializedBody: '{"path":"/source/a"}', journalEpoch: "original-db" }, undefined, "unsafe-read");
  await h.run(() => observeOperation("unsafe-read"));
  await assert.rejects(h.run(() => executeRecovery("node_read", { recovery: { operationRef: "unsafe-read", action: "retry" } }, async () => { throw new Error("must not execute"); })), /business mutations/);
});

test("call_only can be cancelled before dispatch without fabricating a Node terminal", async (t) => {
  const h = await setup(t);
  await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "never-sent", toolName: "node_write", input: { node: "test", path: "/new", content: "x" } }, undefined, "call-only");
  const { recoveryOperations } = await import("../brain/recovery-actions.ts");
  assert.equal(recoveryOperations(await h.store.readStages("session", "main"), "session").find((op) => op.operationRef === "call-only")?.phase, "call_only");
  const result = await h.run(() => executeRecovery("node_write", { recovery: { operationRef: "call-only", action: "cancel" } }));
  assert.equal(result.details.dispatchState, "not_dispatched");
  assert.equal(result.details.decision, "cancel");
  assert.equal(h.calls.length, 0);
  const facts = await h.store.readStages("session", "main");
  assert(facts.some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "never-sent"));
  assert(!facts.some(({ stage }) => stage.kind === "node_request" && (stage.payload as any).toolCallId === "never-sent"));
});

test("a confirmed request returning 404 cannot use pre-dispatch cancellation", async (t) => {
  const h = await setup(t); await h.run(() => observeOperation("original-request"));
  await assert.rejects(h.run(() => executeRecovery("node_write", { recovery: { operationRef: "original-request", action: "cancel" } })), /not durable cancellation/);
  const status = h.calls.find((call) => call.path === "/command/status")!;
  assert.deepEqual(JSON.parse(status.body), { commandId: "original-id", streamId: "node:test", commandSeq: 3 });
  assert(!(await h.store.readStages("session", "main")).some(({ stage }) => stage.kind === "tool_result"));
});

test("tracking control confirms its decision and preserves recovery state", async (t) => {
  const h = await setup(t);
  const services = createGatewayServices();
  const row = services.watchers.bg.register(h.node, { commandId: "bg-cmd", commandSessionId: "session", executionStreamId: "node:test", commandSeq: 4 }, { bgId: "tracked" }, "original", undefined, false)!;
  const tools = new HecatosToolRegistry(); registerHecatosGatewayTools(tools, services);
  const ctx = createHecatosToolContext({ sessionId: "session", getBranch: () => [] });
  const target = { kind: "bg", node: "test", bgId: "tracked" };
  const result = await tools.get("node_status")!.execute("tracking-stop", { tracking: { ...target, action: "stop" } }, undefined, undefined, ctx);
  assert.equal(result.isError, false); assert.equal(row.trackingStopped, true);
  const facts = await h.store.readStages("session", "main");
  assert(facts.some(({ stage }) => stage.kind === "context_change" && (stage.payload as any).action === "watcher_tracking" && (stage.payload as any).stopped));
  const { sessionIsRecovering } = await import("../brain/managed-runtime.ts");
  assert.equal(sessionIsRecovering("session"), true);
  services.watchers.reset();
});

test("first dispatch upgrades call_only and confirms its actual result under the original call", async (t) => {
  const h = await setup(t);
  await h.coordinator.commit("session", "main", "tool_call", { toolCallId: "new-first", toolName: "node_write", input: { node: "test", path: "/first", content: "x" } }, undefined, "first-call");
  let dispatches = 0;
  await h.run(() => executeRecovery("node_write", { recovery: { operationRef: "first-call", action: "retry" } }, async (original) => {
    assert.equal(original.phase, "call_only"); dispatches++;
    await h.coordinator.commit("session", "main", "node_request", { toolCallId: original.toolCallId, node: "test", targetUrl: h.node.url, pathname: "/write", serializedBody: '{"path":"/first","content":"x"}' }, undefined, "first-request");
    return { content: [{ type: "text", text: "actual write accepted" }], details: {}, isError: false };
  }));
  assert.equal(dispatches, 1);
  assert((await h.store.readStages("session", "main")).some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "new-first"));
});

test("abort after request confirmation commits node_request_not_dispatched, skips NODE_OUTCOME_UNKNOWN, and reuses commandSeq; 503 release fails closed", async t => {
  await t.test("successful release commits node_request_not_dispatched and reuses commandSeq=4", async (sub) => {
    const h = await setup(sub, { nextSeq: 4 });
    const sid = "n5-release-ok";
    h.store.setOwner(sid, "leader");
    const unknownEvents: unknown[] = [];
    const unreg = registerSessionExecution(sid, {
      assertReady() {},
      recovering: false,
      onOutcomeUnknown: (err) => { unknownEvents.push(err); },
    });
    sub.after(() => unreg());

    const lanes = createCommandLanes();
    const ctx = createHecatosToolContext({ sessionId: sid, getBranch: () => [] });
    const abort = new AbortController();
    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "late-abort", toolName: "node_write" });

    const originalCommit = h.store.commit.bind(h.store);
    h.store.commit = async (...args) => {
      const receipt = await originalCommit(...args);
      if (args[0].kind === "node_request" && (args[0].payload as any).toolCallId === "late-abort") {
        abort.abort(new Error("caller aborted right after commit"));
      }
      return receipt;
    };

    let caught: unknown;
    try {
      await lanes.enqueueNodeCommand(h.node, ctx, "late-abort", (meta) =>
        withToolStageContext(sid, "late-abort", () =>
          withNodeRequestSignal(abort.signal, () =>
            callNodeSerialized(
              h.node,
              "/write",
              JSON.stringify({
                path: "/never-dispatched",
                content: "data",
                commandId: meta.commandId,
                streamId: meta.executionStreamId,
                commandSeq: meta.commandSeq,
              }),
            ),
          ),
        ),
      );
    } catch (e) {
      caught = e;
    }

    assert.ok(caught instanceof NodeTransportError, `expected NodeTransportError, got ${caught}`);
    assert.equal(caught.kind, "caller_aborted");
    assert.equal(caught.dispatched, false);
    assert.equal(caught instanceof NodeOutcomeUnknownError, false);
    assert.equal((caught as any).code, undefined);
    assert.equal(unknownEvents.length, 0);
    assert.equal(sessionIsRecovering(sid), false);
    assert.equal(h.calls.some(call => call.path === "/write"), false);

    const stages = await h.store.readStages(sid, "main");
    const reqRow = stages.find(row => row.stage.kind === "node_request" && (row.stage.payload as any).toolCallId === "late-abort");
    assert.ok(reqRow, "node_request must be recorded");
    const releaseRow = stages.find(
      row => row.stage.kind === "context_change" && (row.stage.payload as any)?.action === "node_request_not_dispatched",
    );
    assert.ok(releaseRow, "node_request_not_dispatched must be committed");
    assert.equal(releaseRow.stage.stageId, `${reqRow.stage.stageId}:not_dispatched`);
    assert.equal((releaseRow.stage.payload as any).operationRef, reqRow.stage.stageId);
    assert.equal((releaseRow.stage.payload as any).dispatchState, "aborted_before_dispatch");
    assert.equal(releaseRow.stage.historyDelta, undefined);

    await h.coordinator.commit(sid, "main", "tool_result", {
      role: "toolResult",
      toolCallId: "late-abort",
      toolName: "node_write",
      content: [{ type: "text", text: "aborted before dispatch" }],
      details: { dispatchState: "not_dispatched" },
      isError: true,
    });
    lanes.restoreConfirmed(sid, await h.store.readStages(sid, "main"));

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "follow-up", toolName: "node_write" });
    const followUp = await lanes.enqueueNodeCommand(h.node, ctx, "follow-up", (meta) =>
      withToolStageContext(sid, "follow-up", () =>
        callNodeSerialized(
          h.node,
          "/write",
          JSON.stringify({
            path: "/reused-seq",
            content: "ok",
            commandId: meta.commandId,
            streamId: meta.executionStreamId,
            commandSeq: meta.commandSeq,
          }),
        ),
      ),
    );
    assert.equal(followUp.meta.commandSeq, 4, "subsequent request must cleanly reuse commandSeq 4");
    assert.equal(h.calls.filter(c => c.path === "/write").length, 1);
  });

  await t.test("releaseUndispatchedNodeRequest 503 failure fails closed via NODE_OUTCOME_UNKNOWN", async (sub) => {
    const h = await setup(sub, { nextSeq: 4 });
    const sid = "n5-release-503";
    h.store.setOwner(sid, "leader");
    const unknownEvents: unknown[] = [];
    const unreg = registerSessionExecution(sid, {
      assertReady() {},
      recovering: false,
      onOutcomeUnknown: (err) => { unknownEvents.push(err); },
    });
    sub.after(() => unreg());

    const lanes = createCommandLanes();
    const ctx = createHecatosToolContext({ sessionId: sid, getBranch: () => [] });
    const abort = new AbortController();
    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "late-abort-503", toolName: "node_write" });

    const originalCommit = h.store.commit.bind(h.store);
    h.store.commit = async (...args) => {
      if (args[0].kind === "context_change" && (args[0].payload as any)?.action === "node_request_not_dispatched") {
        throw new StageCommitUnavailableError("simulated 503", new Error("503 Raft unavailable"));
      }
      const receipt = await originalCommit(...args);
      if (args[0].kind === "node_request" && (args[0].payload as any).toolCallId === "late-abort-503") {
        abort.abort(new Error("caller aborted right after commit"));
      }
      return receipt;
    };

    let caught: unknown;
    try {
      await lanes.enqueueNodeCommand(h.node, ctx, "late-abort-503", (meta) =>
        withToolStageContext(sid, "late-abort-503", () =>
          withNodeRequestSignal(abort.signal, () =>
            callNodeSerialized(
              h.node,
              "/write",
              JSON.stringify({
                path: "/never-dispatched-503",
                content: "data",
                commandId: meta.commandId,
                streamId: meta.executionStreamId,
                commandSeq: meta.commandSeq,
              }),
            ),
          ),
        ),
      );
    } catch (e) {
      caught = e;
    }

    assert.ok(caught instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on 503 release, got ${caught}`);
    assert.equal((caught as any).code, "NODE_OUTCOME_UNKNOWN");
    assert.equal(unknownEvents.length, 1);
    assert.equal(sessionIsRecovering(sid), true);
    assert.equal(h.calls.some(call => call.path === "/write"), false);
    const stages = await h.store.readStages(sid, "main");
    assert.equal(stages.some(row => row.stage.kind === "context_change" && (row.stage.payload as any)?.action === "node_request_not_dispatched"), false);
    await assert.rejects(
      lanes.enqueueNodeCommand(h.node, ctx, "blocked-follow", async () => "must-not-run"),
      /unresolved operation late-abort-503/,
    );
  });

  await t.test("mixed-version capability gate: Old Leader lacking undispatched-release-v1 and HTTP 503 CAPABILITY_NOT_CLUSTER_WIDE both fail closed without poisoning StageCoordinator", async (sub) => {
    const { HttpStageStore } = await import("../brain/http-stage-store.ts");
    // 1) Old Leader + New Host: execution.capabilities() lacks undispatched-release-v1 -> skips commit, falls back to NODE_OUTCOME_UNKNOWN.
    const h = await setup(sub, { nextSeq: 4 });
    const sidOld = "n5-old-leader";
    h.store.setOwner(sidOld, "leader");
    const unknownOld: unknown[] = [];
    const unregOld = registerSessionExecution(sidOld, {
      assertReady() {},
      capabilities: () => ["host-activation-v1", "replica-status-v1"],
      recovering: false,
      onOutcomeUnknown: (err) => { unknownOld.push(err); },
    });
    sub.after(() => unregOld());

    const lanes = createCommandLanes();
    const ctxOld = createHecatosToolContext({ sessionId: sidOld, getBranch: () => [] });
    const abortOld = new AbortController();
    await h.coordinator.commit(sidOld, "main", "tool_call", { toolCallId: "old-leader-abort", toolName: "node_write" });
    const origCommit = h.store.commit.bind(h.store);
    let releaseCommitAttempts = 0;
    h.store.commit = async (...args) => {
      if (args[0].kind === "context_change" && (args[0].payload as any)?.action === "node_request_not_dispatched") {
        releaseCommitAttempts++;
      }
      const receipt = await origCommit(...args);
      if (args[0].kind === "node_request" && (args[0].payload as any).toolCallId === "old-leader-abort") {
        abortOld.abort(new Error("aborted right after commit"));
      }
      return receipt;
    };
    await assert.rejects(
      () =>
        lanes.enqueueNodeCommand(h.node, ctxOld, "old-leader-abort", (meta) =>
          withToolStageContext(sidOld, "old-leader-abort", () =>
            withNodeRequestSignal(abortOld.signal, () =>
              callNodeSerialized(h.node, "/write", JSON.stringify({
                path: "/never-sent",
                content: "x",
                commandId: meta.commandId,
                streamId: meta.executionStreamId,
                commandSeq: meta.commandSeq,
              })),
            ),
          ),
        ),
      (err: any) => err instanceof NodeOutcomeUnknownError,
    );
    assert.equal(releaseCommitAttempts, 0, "must not send node_request_not_dispatched to Old Leader lacking capability");
    assert.equal(unknownOld.length, 1);

    // 2) New Leader + Old Follower over HttpStageStore: HTTP 503 {"code":"CAPABILITY_NOT_CLUSTER_WIDE"} maps to StageConflictError
    //    so StageCoordinator.unresolved is NOT poisoned and subsequent commits on the branch still succeed!
    let head = 0;
    const committedStages: any[] = [];
    const httpStore = new HttpStageStore({
      baseUrl: "http://brain.local",
      fetchImpl: (async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify({ stages: committedStages }), { status: 200, headers: { "content-type": "application/json" } });
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.stage?.kind === "context_change" && body.stage?.payload?.action === "node_request_not_dispatched") {
          return new Response(
            JSON.stringify({ code: "CAPABILITY_NOT_CLUSTER_WIDE", message: "cluster capability \"undispatched-release-v1\" is not supported by all Raft voters" }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        head++;
        const receipt = { stageId: body.stage.stageId, contentHash: body.stage.contentHash, index: head, term: 1, head };
        committedStages.push({ stage: body.stage, receipt });
        return new Response(
          JSON.stringify({ receipt }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const httpCoord = new StageCoordinator(httpStore, "owner-tok");
    let unavailableEvents = 0;
    httpCoord.onUnavailable(() => { unavailableEvents++; });
    const sidHttp = "n5-http-503-cap";
    httpCoord.observeCommittedHead(sidHttp, "main", 0);
    setTestStageCoordinator(httpCoord);
    const unregHttp = registerSessionExecution(sidHttp, {
      assertReady() {},
      recovering: false,
    });
    sub.after(() => {
      unregHttp();
      setTestStageCoordinator(h.coordinator);
    });
    await httpCoord.commit(sidHttp, "main", "tool_call", { toolCallId: "http-cap-call", toolName: "node_write" });
    const abortHttp = new AbortController();
    const origHttpCommit = httpStore.commit.bind(httpStore);
    httpStore.commit = async (...args) => {
      const r = await origHttpCommit(...args);
      if (args[0].kind === "node_request") abortHttp.abort(new Error("abort post-commit"));
      return r;
    };
    await assert.rejects(
      () =>
        withToolStageContext(sidHttp, "http-cap-call", () =>
          withNodeRequestSignal(abortHttp.signal, () =>
            callNodeSerialized(h.node, "/write", JSON.stringify({ path: "/x", content: "y", commandId: "c-http-1", streamId: "node:test", commandSeq: 9 })),
          ),
        ),
      (err: any) => err instanceof NodeOutcomeUnknownError,
    );
    assert.equal(unavailableEvents, 0, "503 CAPABILITY_NOT_CLUSTER_WIDE must NOT trigger onCommitUnavailable or poison StageCoordinator.unresolved");
    // Subsequent recovery commit on the same branch succeeds cleanly:
    const followReceipt = await httpCoord.commit(sidHttp, "main", "context_change", { action: "recovery_observation", operationRef: "op-1", observation: {} });
    assert.equal(followReceipt.head, 3);
  });
});

test("non-upload recovery cancel falls back from /job/cancel 404 to /command/status + /command/reconcile when still running", async (t) => {
  const h = await setup(t, { status: "running" });
  const originalFetch = globalThis.fetch;
  const seenPaths: Array<{ path: string; body: any }> = [];
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    seenPaths.push({ path: u.pathname, body });
    if (u.pathname === "/job/cancel") {
      return new Response(JSON.stringify({ error: "unknown job" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    if (u.pathname === "/command/reconcile") {
      return new Response(JSON.stringify({ ok: true, status: "canceled", commandId: body.commandId }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  await h.run(() => observeOperation("original-request"));
  const res = await h.run(() => executeRecovery("node_write", { recovery: { operationRef: "original-request", action: "cancel" } }));
  assert.equal(res.isError, false);
  assert.equal(seenPaths.filter((p) => p.path === "/job/cancel").length, 1);
  const reconcileCall = seenPaths.find((p) => p.path === "/command/reconcile");
  assert.ok(reconcileCall, "expected /command/reconcile fallback after /job/cancel 404");
  assert.deepEqual(reconcileCall.body, {
    commandId: "original-id",
    reconcileStatus: "canceled",
    expectedStatus: "running",
    reason: "recovery cancel after /job/cancel 404",
  });
});

test("composite node_update and canceled node_transfer recovery exit recovering without wedging", async (t) => {
  const { setOriginalRecoveryCalls, clearOriginalRecoveryCalls } = await import("../brain/recovery-actions.ts");

  await t.test("node_update interrupted after /transfer/upload/commit succeeded before /update adopts with isError:true and exits recovering", async (sub) => {
    const h = await setup(sub, { status: "succeeded" });
    const sid = "upd-pre-update";
    h.store.setOwner(sid, "leader");
    const unreg = registerSessionExecution(sid, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sid, ["tc-upd-1"]);
    sub.after(() => { clearOriginalRecoveryCalls(sid); unreg(); });

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "upd-1", toolName: "node_update" }, undefined, "tc-upd-1");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-1", callInstanceId: "tc-upd-1", node: "test", targetUrl: h.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/bin", totalBytes: 5, sha256: "sha-upgraded-v2", commandId: "original-id", streamId: "node:test", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "upd-1-start");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-1", callInstanceId: "tc-upd-1", node: "test", targetUrl: h.node.url, pathname: "/transfer/upload/commit", method: "POST",
      serializedBody: JSON.stringify({ uploadId: "u1", commandId: "original-id", streamId: "node:test", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "upd-1-commit");

    await withToolStageContext(sid, "rec-upd-1", async () => {
      await observeOperation("upd-1-commit");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-1-commit", action: "adopt" } });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /never dispatched/);
    });
    assert.equal(sessionIsRecovering(sid), false);
  });

  await t.test("node_update interrupted after /update observes health.binarySha256 and exits recovering on adopt", async (sub) => {
    const h = await setup(sub, { status: "succeeded" });
    const sid = "upd-post-update";
    h.store.setOwner(sid, "leader");
    const unreg = registerSessionExecution(sid, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sid, ["tc-upd-2"]);
    sub.after(() => { clearOriginalRecoveryCalls(sid); unreg(); });

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "upd-2", toolName: "node_update" }, undefined, "tc-upd-2");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-2", callInstanceId: "tc-upd-2", node: "test", targetUrl: h.node.url, pathname: "/transfer/upload/commit", method: "POST",
      serializedBody: JSON.stringify({ uploadId: "u2", commandId: "original-id", streamId: "node:test", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "upd-2-commit");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-2", callInstanceId: "tc-upd-2", node: "test", targetUrl: h.node.url, pathname: "/update", method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/bin", sha256: "sha-upgraded-v2" }),
      journalEpoch: "original-db",
    }, undefined, "upd-2-apply");

    await withToolStageContext(sid, "rec-upd-2", async () => {
      const obs = await observeOperation("upd-2-apply");
      assert.equal(obs.details.status, "succeeded");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-2-apply", action: "adopt" } });
      assert.equal(res.isError, false);
    });
    assert.equal(sessionIsRecovering(sid), false);
  });

  await t.test("canceled node_transfer adopts terminal canceled step with isError:true and exits recovering", async (sub) => {
    const h = await setup(sub, { status: "canceled" });
    const sid = "xfer-canceled";
    h.store.setOwner(sid, "leader");
    const unreg = registerSessionExecution(sid, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sid, ["tc-xfer-1"]);
    sub.after(() => { clearOriginalRecoveryCalls(sid); unreg(); });

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "xfer-1", toolName: "node_transfer" }, undefined, "tc-xfer-1");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "xfer-1", callInstanceId: "tc-xfer-1", node: "test", targetUrl: h.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst", totalBytes: 4, sha256: "abc", commandId: "original-id", streamId: "node:test", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "xfer-1-start");

    await withToolStageContext(sid, "rec-xfer-1", async () => {
      await observeOperation("xfer-1-start");
      const res = await executeRecovery("node_transfer", { recovery: { operationRef: "xfer-1-start", action: "adopt" } });
      assert.equal(res.isError, true);
    });
    assert.equal(sessionIsRecovering(sid), false);
  });

  await t.test("node_upload with /transfer/upload/start not_found durably claims & aborts sequence slot on cancel without wedging", async (sub) => {
    const h = await setup(sub, { nextSeq: 3 }); // status undefined -> /command/status returns 404 not_found!
    const sid = "upload-start-not-found";
    h.store.setOwner(sid, "leader");
    const unreg = registerSessionExecution(sid, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sid, ["tc-up-404"]);
    sub.after(() => { clearOriginalRecoveryCalls(sid); unreg(); });

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "up-404", toolName: "node_upload" }, undefined, "tc-up-404");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "up-404", callInstanceId: "tc-up-404", node: "test", targetUrl: h.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst/404", totalBytes: 4, sha256: "abc", commandId: "original-id", streamId: "node:test", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "up-404-start");

    await withToolStageContext(sid, "rec-up-404", async () => {
      const obs = await observeOperation("up-404-start");
      assert.equal(obs.details.status, "not_found");
      const cancelRes = await executeRecovery("node_upload", { recovery: { operationRef: "up-404-start", action: "cancel" } });
      assert.equal(cancelRes.isError, false);
    });
    assert.equal(h.calls.filter((c) => c.path === "/transfer/upload/start").length, 1, "cancel must claim sequence via /transfer/upload/start");
    assert.equal(h.calls.filter((c) => c.path === "/transfer/upload/abort").length, 1, "cancel must immediately abort claimed uploadId");

    // Also verify /update rejects cancel BEFORE committing recovery_decision!
    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "upd-nocancel", toolName: "node_update" }, undefined, "tc-upd-nocancel");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-nocancel", callInstanceId: "tc-upd-nocancel", node: "test", targetUrl: h.node.url, pathname: "/update", method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/bin", sha256: "sha-upgraded-v2" }),
      journalEpoch: "original-db",
    }, undefined, "upd-nocancel-req");
    await withToolStageContext(sid, "rec-upd-nocancel", async () => {
      await observeOperation("upd-nocancel-req");
      await assert.rejects(
        () => executeRecovery("node_update", { recovery: { operationRef: "upd-nocancel-req", action: "cancel" } }),
        /\/update cannot be canceled after dispatch/,
      );
    });
    const stagesAfter = await h.store.readStages(sid, "main");
    assert.equal(
      stagesAfter.some((r) => r.stage.kind === "context_change" && (r.stage.payload as any)?.action === "recovery_decision" && (r.stage.payload as any)?.operationRef === "upd-nocancel-req"),
      false,
      "rejected /update cancel must not commit recovery_decision",
    );
  });

  await t.test("/update observation reports running during EnterDrain/queued window, ignores unrelated queueDepth, and verifies instanceId change on same-SHA reinstall", async (sub) => {
    let healthPhase: "draining" | "queued" | "unrelated_queue_same_instance" | "restarted" = "draining";
    const h = await setup(sub, {
      healthOverride: () => {
        if (healthPhase === "draining") {
          return {
            binarySha256: "sha-old-v1",
            instanceId: "inst-1",
            mutationLane: { busy: true, queueDepth: 0, maxQueueDepth: 32, draining: "node-agent restarting after update" },
          };
        }
        if (healthPhase === "queued") {
          return {
            binarySha256: "sha-old-v1",
            instanceId: "inst-1",
            mutationLane: { busy: true, queueDepth: 1, maxQueueDepth: 32, updateQueued: true },
          };
        }
        if (healthPhase === "unrelated_queue_same_instance") {
          return {
            binarySha256: "sha-target-v2",
            instanceId: "inst-1",
            mutationLane: { busy: true, queueDepth: 1, maxQueueDepth: 32, updateQueued: false },
          };
        }
        return {
          binarySha256: "sha-target-v2",
          instanceId: "inst-2",
          mutationLane: { busy: false, queueDepth: 0, maxQueueDepth: 32 },
        };
      },
    });
    const sid = "upd-drain-window";
    h.store.setOwner(sid, "leader");
    const unreg = registerSessionExecution(sid, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sid, ["tc-upd-drain"]);
    sub.after(() => { clearOriginalRecoveryCalls(sid); unreg(); });

    await h.coordinator.commit(sid, "main", "tool_call", { toolCallId: "upd-drain", toolName: "node_update" }, undefined, "tc-upd-drain");
    await h.coordinator.commit(sid, "main", "context_change", {
      toolCallId: "upd-drain",
      callInstanceId: "tc-upd-drain",
      action: "update_target",
      previousInstanceId: "inst-1",
    }, undefined, "upd-drain-target");
    await h.coordinator.commit(sid, "main", "node_request", {
      toolCallId: "upd-drain",
      callInstanceId: "tc-upd-drain",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/update",
      method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/bin", sha256: "sha-target-v2" }),
      journalEpoch: "original-db",
    }, undefined, "upd-drain-req");

    await withToolStageContext(sid, "rec-upd-drain", async () => {
      // 1. 100ms EnterDrain pre-restart window -> status "running", NOT false "failed"
      const obsDrain = await observeOperation("upd-drain-req");
      assert.equal(obsDrain.details.status, "running");
      await assert.rejects(
        () => executeRecovery("node_update", { recovery: { operationRef: "upd-drain-req", action: "adopt" } }),
        /only a confirmed actual terminal result can be adopted/,
      );

      // 2. Queued update waiter -> status "running"
      healthPhase = "queued";
      const obsQueued = await observeOperation("upd-drain-req");
      assert.equal(obsQueued.details.status, "running");

      // 3. Unrelated queued mutation (updateQueued:false) + un-restarted same-SHA process (instanceId === previousInstanceId) -> "failed"
      healthPhase = "unrelated_queue_same_instance";
      const obsUnrestarted = await observeOperation("upd-drain-req");
      assert.equal(obsUnrestarted.details.status, "failed");

      // 4. After restart into new instanceId with matching binarySha256 -> "succeeded", adopt exits recovering!
      healthPhase = "restarted";
      const obsDone = await observeOperation("upd-drain-req");
      assert.equal(obsDone.details.status, "succeeded");
      const adopted = await executeRecovery("node_update", { recovery: { operationRef: "upd-drain-req", action: "adopt" } });
      assert.equal(adopted.isError, false);
    });
    assert.equal(sessionIsRecovering(sid), false);
  });

  await t.test("multi-file node_transfer exits recovering on both canceled 2nd file and canceled partial 1st-file commit, and preserves 409 on not_found claim failure", async (sub) => {
    // Part A: File 1 /commit succeeded (cmd-f1), File 2 /start canceled (cmd-f2) -> direct adopt(file2Start) exits recovering
    const hA = await setup(sub, {
      statusByCmd: { "cmd-f1": "succeeded", "cmd-f2": "canceled" },
      statByPath: {
        "/dst/f1": { exists: true, size: 4, sha256: "sha-f1" },
        "/dst/f2": { exists: false },
      },
    });
    const sidA = "xfer-multi-file2-canceled";
    hA.store.setOwner(sidA, "leader");
    const unregA = registerSessionExecution(sidA, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidA, ["tc-xm-a"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidA); unregA(); });

    await hA.coordinator.commit(sidA, "main", "tool_call", { toolCallId: "xm-a", toolName: "node_transfer" }, undefined, "tc-xm-a");
    await hA.coordinator.commit(sidA, "main", "context_change", {
      toolCallId: "xm-a",
      callInstanceId: "tc-xm-a",
      action: "transfer_plan",
      sourceNode: "offline-src",
      targetNode: "test",
      directory: false,
      files: [
        { sourcePath: "/src/f1", targetPath: "/dst/f1", totalBytes: 4, sha256: "sha-f1" },
        { sourcePath: "/src/f2", targetPath: "/dst/f2", totalBytes: 4, sha256: "sha-f2" },
      ],
    }, undefined, "xm-a-plan");
    await hA.coordinator.commit(sidA, "main", "node_request", {
      toolCallId: "xm-a", callInstanceId: "tc-xm-a", node: "offline-src", targetUrl: "http://127.0.0.1:9", pathname: "/transfer/download/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/src/f1" }),
    }, undefined, "xm-a-dl1");
    await hA.coordinator.commit(sidA, "main", "node_request", {
      toolCallId: "xm-a", callInstanceId: "tc-xm-a", node: "test", targetUrl: hA.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst/f1", totalBytes: 4, sha256: "sha-f1", commandId: "cmd-f1", streamId: "node:test:session:sidA", commandSeq: 1 }),
      journalEpoch: "original-db",
    }, undefined, "xm-a-f1-start");
    await hA.coordinator.commit(sidA, "main", "node_request", {
      toolCallId: "xm-a", callInstanceId: "tc-xm-a", node: "test", targetUrl: hA.node.url, pathname: "/transfer/upload/commit", method: "POST",
      serializedBody: JSON.stringify({ uploadId: "u1", commandId: "cmd-f1", streamId: "node:test:session:sidA", commandSeq: 2 }),
      journalEpoch: "original-db",
    }, undefined, "xm-a-f1-commit");
    await hA.coordinator.commit(sidA, "main", "node_request", {
      toolCallId: "xm-a", callInstanceId: "tc-xm-a", node: "test", targetUrl: hA.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst/f2", totalBytes: 4, sha256: "sha-f2", commandId: "cmd-f2", streamId: "node:test:session:sidA", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "xm-a-f2-start");

    await withToolStageContext(sidA, "rec-xm-a", async () => {
      const obs = await observeOperation("xm-a-f2-start");
      assert.equal(obs.details.status, "canceled");
      const res = await executeRecovery("node_transfer", { recovery: { operationRef: "xm-a-f2-start", action: "adopt" } });
      assert.equal(res.isError, true);
    });
    assert.equal(sessionIsRecovering(sidA), false);

    // Part B: File 1 /commit succeeded, File 2 never dispatched, source offline -> cancel(f1-start) -> observe(f1-commit) -> adopt(f1-commit) exits recovering
    const sidB = "xfer-multi-partial-committed";
    hA.store.setOwner(sidB, "leader");
    const unregB = registerSessionExecution(sidB, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidB, ["tc-xm-b"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidB); unregB(); });

    await hA.coordinator.commit(sidB, "main", "tool_call", { toolCallId: "xm-b", toolName: "node_transfer" }, undefined, "tc-xm-b");
    await hA.coordinator.commit(sidB, "main", "context_change", {
      toolCallId: "xm-b",
      callInstanceId: "tc-xm-b",
      action: "transfer_plan",
      sourceNode: "offline-src",
      targetNode: "test",
      directory: false,
      files: [
        { sourcePath: "/src/f1", targetPath: "/dst/f1", totalBytes: 4, sha256: "sha-f1" },
        { sourcePath: "/src/f2", targetPath: "/dst/f2", totalBytes: 4, sha256: "sha-f2" },
      ],
    }, undefined, "xm-b-plan");
    await hA.coordinator.commit(sidB, "main", "node_request", {
      toolCallId: "xm-b", callInstanceId: "tc-xm-b", node: "test", targetUrl: hA.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst/f1", totalBytes: 4, sha256: "sha-f1", commandId: "cmd-f1", streamId: "node:test:session:sidB", commandSeq: 1 }),
      journalEpoch: "original-db",
    }, undefined, "xm-b-f1-start");
    await hA.coordinator.commit(sidB, "main", "node_request", {
      toolCallId: "xm-b", callInstanceId: "tc-xm-b", node: "test", targetUrl: hA.node.url, pathname: "/transfer/upload/commit", method: "POST",
      serializedBody: JSON.stringify({ uploadId: "u1", commandId: "cmd-f1", streamId: "node:test:session:sidB", commandSeq: 2 }),
      journalEpoch: "original-db",
    }, undefined, "xm-b-f1-commit");

    await withToolStageContext(sidB, "rec-xm-b", async () => {
      await observeOperation("xm-b-f1-start");
      await executeRecovery("node_transfer", { recovery: { operationRef: "xm-b-f1-start", action: "cancel" } });
      await observeOperation("xm-b-f1-commit");
      const res = await executeRecovery("node_transfer", { recovery: { operationRef: "xm-b-f1-commit", action: "adopt" } });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /Transfer canceled after partial progress/);
    });
    assert.equal(sessionIsRecovering(sidB), false);

    // Part C: not_found upload claim hitting 409 node_draining rethrows 409 instead of masking with /command/status 404
    const hC = await setup(sub, { nextSeq: 3, uploadStartErrorStatus: 409 });
    const sidC = "upload-claim-409";
    hC.store.setOwner(sidC, "leader");
    const unregC = registerSessionExecution(sidC, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidC, ["tc-up-409"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidC); unregC(); });

    await hC.coordinator.commit(sidC, "main", "tool_call", { toolCallId: "up-409", toolName: "node_upload" }, undefined, "tc-up-409");
    await hC.coordinator.commit(sidC, "main", "node_request", {
      toolCallId: "up-409", callInstanceId: "tc-up-409", node: "test", targetUrl: hC.node.url, pathname: "/transfer/upload/start", method: "POST",
      serializedBody: JSON.stringify({ path: "/dst/409", totalBytes: 4, sha256: "abc", commandId: "cmd-409", streamId: "node:test:session:sidC", commandSeq: 3 }),
      journalEpoch: "original-db",
    }, undefined, "up-409-start");

    await withToolStageContext(sidC, "rec-up-409", async () => {
      await observeOperation("up-409-start");
      await assert.rejects(
        () => executeRecovery("node_upload", { recovery: { operationRef: "up-409-start", action: "cancel" } }),
        (err: any) => err?.status === 409,
      );
    });
  });

  await t.test("legacy node_update without op.journalEpoch and historical /command/reconcile stages recover and exit recovering cleanly", async (sub) => {
    let overrideHealth: Record<string, unknown> | undefined;
    const h = await setup(sub, {
      status: "canceled",
      epoch: "newly-minted-post-upgrade-epoch",
      healthOverride: () => overrideHealth ?? {},
    });

    // Case 1: Legacy /update committed without journalEpoch (pre-instanceId node), node restarted with new binarySha256 & newly minted journalEpoch
    const sidLegacyOk = "upd-legacy-no-epoch-ok";
    h.store.setOwner(sidLegacyOk, "leader");
    const unreg1 = registerSessionExecution(sidLegacyOk, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidLegacyOk, ["tc-upd-leg-1"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidLegacyOk); unreg1(); });

    await h.coordinator.commit(sidLegacyOk, "main", "tool_call", { toolCallId: "upd-leg-1", toolName: "node_update" }, undefined, "tc-upd-leg-1");
    await h.coordinator.commit(sidLegacyOk, "main", "context_change", {
      toolCallId: "upd-leg-1",
      callInstanceId: "tc-upd-leg-1",
      action: "update_target",
      previousVersion: "0.2.0",
      previousBinarySha256: "sha-old-v0",
    }, undefined, "upd-leg-1-target");
    await h.coordinator.commit(sidLegacyOk, "main", "node_request", {
      toolCallId: "upd-leg-1",
      callInstanceId: "tc-upd-leg-1",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/update",
      method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/hecatos-node-agent-1", sha256: "sha-upgraded-v2" }),
    }, undefined, "upd-leg-1-apply");

    await withToolStageContext(sidLegacyOk, "rec-upd-leg-1", async () => {
      const obs = await observeOperation("upd-leg-1-apply");
      assert.equal(obs.details.status, "succeeded");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-leg-1-apply", action: "adopt" } });
      assert.equal(res.isError, false);
    });
    assert.equal(sessionIsRecovering(sidLegacyOk), false);

    // Case 1b: Legacy /update without journalEpoch or previousInstanceId where /update FAILED before replacing binary (node still lacks instanceId & has old binarySha256)
    overrideHealth = {
      ok: true,
      version: "0.2.0",
      uptime: 950,
      instanceId: undefined,
      binarySha256: "sha-old-v0",
      journalEpoch: undefined,
      capabilities: [],
    };
    const sidLegacyFail = "upd-legacy-no-epoch-fail";
    h.store.setOwner(sidLegacyFail, "leader");
    const unregFail = registerSessionExecution(sidLegacyFail, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidLegacyFail, ["tc-upd-leg-fail"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidLegacyFail); unregFail(); });

    await h.coordinator.commit(sidLegacyFail, "main", "tool_call", { toolCallId: "upd-leg-fail", toolName: "node_update" }, undefined, "tc-upd-leg-fail");
    await h.coordinator.commit(sidLegacyFail, "main", "context_change", {
      toolCallId: "upd-leg-fail",
      callInstanceId: "tc-upd-leg-fail",
      action: "update_target",
      previousVersion: "0.2.0",
      previousBinarySha256: "sha-old-v0",
    }, undefined, "upd-leg-fail-target");
    await h.coordinator.commit(sidLegacyFail, "main", "node_request", {
      toolCallId: "upd-leg-fail",
      callInstanceId: "tc-upd-leg-fail",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/update",
      method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/hecatos-node-agent-fail", sha256: "sha-upgraded-v2" }),
    }, undefined, "upd-leg-fail-apply");

    await withToolStageContext(sidLegacyFail, "rec-upd-leg-fail", async () => {
      const obs = await observeOperation("upd-leg-fail-apply");
      assert.equal(obs.details.status, "failed");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-leg-fail-apply", action: "adopt" } });
      assert.equal(res.isError, true);
    });
    assert.equal(sessionIsRecovering(sidLegacyFail), false);
    overrideHealth = undefined;

    // Case 2: Historical log containing /command/reconcile followed by succeeded /update adopts /update cleanly
    const sidHistAfter = "upd-hist-reconcile-then-update";
    h.store.setOwner(sidHistAfter, "leader");
    const unreg2 = registerSessionExecution(sidHistAfter, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidHistAfter, ["tc-upd-hist-1"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidHistAfter); unreg2(); });

    await h.coordinator.commit(sidHistAfter, "main", "tool_call", { toolCallId: "upd-hist-1", toolName: "node_update" }, undefined, "tc-upd-hist-1");
    await h.coordinator.commit(sidHistAfter, "main", "node_request", {
      toolCallId: "upd-hist-1",
      callInstanceId: "tc-upd-hist-1",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/command/reconcile",
      method: "POST",
      serializedBody: JSON.stringify({ commandId: "stale-cmd", reconcileStatus: "canceled" }),
      journalEpoch: "newly-minted-post-upgrade-epoch",
    }, undefined, "upd-hist-1-reconcile");
    await h.coordinator.commit(sidHistAfter, "main", "node_request", {
      toolCallId: "upd-hist-1",
      callInstanceId: "tc-upd-hist-1",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/update",
      method: "POST",
      serializedBody: JSON.stringify({ path: "/tmp/hecatos-node-agent-2", sha256: "sha-upgraded-v2" }),
      journalEpoch: "newly-minted-post-upgrade-epoch",
    }, undefined, "upd-hist-1-apply");

    await withToolStageContext(sidHistAfter, "rec-upd-hist-1", async () => {
      const obs = await observeOperation("upd-hist-1-apply");
      assert.equal(obs.details.status, "succeeded");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-hist-1-apply", action: "adopt" } });
      assert.equal(res.isError, false);
    });
    assert.equal(sessionIsRecovering(sidHistAfter), false);

    // Case 3: Historical log interrupted immediately after /command/reconcile (before upload or /update) adopts with isError:true and exits recovering
    const sidHistOnly = "upd-hist-reconcile-only";
    h.store.setOwner(sidHistOnly, "leader");
    const unreg3 = registerSessionExecution(sidHistOnly, { assertReady() {}, recovering: true });
    setOriginalRecoveryCalls(sidHistOnly, ["tc-upd-hist-2"]);
    sub.after(() => { clearOriginalRecoveryCalls(sidHistOnly); unreg3(); });

    await h.coordinator.commit(sidHistOnly, "main", "tool_call", { toolCallId: "upd-hist-2", toolName: "node_update" }, undefined, "tc-upd-hist-2");
    await h.coordinator.commit(sidHistOnly, "main", "node_request", {
      toolCallId: "upd-hist-2",
      callInstanceId: "tc-upd-hist-2",
      node: "test",
      targetUrl: h.node.url,
      pathname: "/command/reconcile",
      method: "POST",
      serializedBody: JSON.stringify({ commandId: "stale-cmd-2", reconcileStatus: "canceled" }),
      journalEpoch: "newly-minted-post-upgrade-epoch",
    }, undefined, "upd-hist-2-reconcile");

    await withToolStageContext(sidHistOnly, "rec-upd-hist-2", async () => {
      const obs = await observeOperation("upd-hist-2-reconcile");
      assert.equal(obs.details.status, "canceled");
      const res = await executeRecovery("node_update", { recovery: { operationRef: "upd-hist-2-reconcile", action: "adopt" } });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /never dispatched/);
    });
    assert.equal(sessionIsRecovering(sidHistOnly), false);
  });
});

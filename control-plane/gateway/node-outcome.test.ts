import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { assertNodeOutcomeKnown, commitToolStage, currentToolStageContext, registerSessionExecution, setTestStageCoordinator, unregisterSessionExecution, withToolStageContext } from "../brain/managed-runtime.ts";
import { recoveryOperations } from "../brain/recovery-actions.ts";
import { callNode, callNodeSerialized, NodeHttpError } from "./node-client.ts";
import { createGatewayServices } from "./runtime.ts";
import { createHecatosToolContext, HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";

async function managedNode(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const directory = await mkdtemp(join(tmpdir(), "hecatos-node-outcome-"));
  const previous = process.env.PI_NODES_CONFIG;
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!); request.resume();
    response.setHeader("content-type", "application/json");
    if (request.url === "/health") return response.end(JSON.stringify({ journalEpoch: "db", capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"] }));
    if (request.url === "/command/head") return response.end('{"nextSeq":1,"journalEpoch":"db"}');
    handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no listener");
  const node = { name: "outcome-test", url: `http://127.0.0.1:${address.port}`, token: "test" };
  const config = join(directory, "nodes.json"); await writeFile(config, JSON.stringify({ nodes: [node] })); process.env.PI_NODES_CONFIG = config;
  const store = new MemoryStageStore(); store.setOwner("outcome-session", "leader");
  const coordinator = new StageCoordinator(store, "leader"); setTestStageCoordinator(coordinator);
  const notifications: unknown[] = [];
  const execution = { recovering: false, assertReady() {}, onOutcomeUnknown(error: unknown) { notifications.push(error); } };
  registerSessionExecution("outcome-session", execution);
  t.after(async () => {
    unregisterSessionExecution("outcome-session"); setTestStageCoordinator(undefined);
    if (previous === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = previous;
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true });
  });
  return { node, paths, store, coordinator, notifications, execution, run: <T>(run: () => Promise<T>) => withToolStageContext("outcome-session", "original-call", run) };
}

const unknownResponses: Array<[string, (req: IncomingMessage, res: ServerResponse) => void]> = [
  ["socket destroyed after request", (req) => req.socket.destroy()],
  ["invalid successful JSON", (_req, res) => res.end("not JSON")],
  ["invalid successful response shape", (_req, res) => res.end("null")],
  ["broken replay payload", (_req, res) => res.end('{"replayed":true,"status":"succeeded","result":"broken"}')],
  ["unverified 502", (_req, res) => { res.statusCode = 502; res.end('{"error":"upstream failed"}'); }],
  ["unbound failure status is not a journal proof", (_req, res) => { res.statusCode = 500; res.end('{"status":"failed","error":"proxy failed"}'); }],
  ["non JSON 502", (_req, res) => { res.statusCode = 502; res.end("bad gateway"); }],
  ["journal completion unknown", (_req, res) => { res.statusCode = 503; res.end('{"status":"unknown","errorCode":"command_journal_unavailable"}'); }],
  ["publication unknown 409", (_req, res) => { res.statusCode = 409; res.end('{"errorCode":"file_publication_unknown"}'); }],
  ["accepted duplicate needs observation", (_req, res) => { res.statusCode = 409; res.end('{"status":"running","errorCode":"command_observation_required"}'); }],
  ["nonterminal HTTP failure needs observation", (_req, res) => { res.statusCode = 409; res.end('{"status":"running"}'); }],
  ["body interrupted", (_req, res) => { res.writeHead(200, { "content-length": "200" }); res.write('{"bytes":'); setTimeout(() => res.destroy(), 5); }],
];
for (const [name, response] of unknownResponses) test(`confirmed mutation outcome stays unresolved: ${name}`, async (t) => {
  const h = await managedNode(t, response);
  await h.coordinator.commit("outcome-session", "main", "tool_call", { toolCallId: "original-call", toolName: "node_write", input: { node: h.node.name, path: "/out", content: "x" } });
  await assert.rejects(h.run(async () => {
    try { await callNode(h.node, "/write", { commandId: "original-call", streamId: "node:outcome-test", commandSeq: 1 }); }
    catch { /* Real tools catch ordinary business errors internally. */ }
    // Composite catch/retry/cleanup paths cannot continue requests in this call.
    await assert.rejects(callNode(h.node, "/write", { commandId: "replacement" }), (error: any) => error.code === "NODE_OUTCOME_UNKNOWN");
    await assert.rejects(callNode(h.node, "/command/status", { commandId: "original-call" }), (error: any) => error.code === "NODE_OUTCOME_UNKNOWN");
    assertNodeOutcomeKnown();
  }), (error: any) => { assert.equal(error.code, "NODE_OUTCOME_UNKNOWN"); assert.equal(error.toolCallId, "original-call"); assert.equal(typeof error.operationRef, "string"); return true; });
  assert.equal(h.execution.recovering, true); assert.equal(h.notifications.length, 1);
  const stages = await h.store.readStages("outcome-session", "main");
  const operations = recoveryOperations(stages, "outcome-session");
  assert.equal(operations.length, 1); assert.equal(operations[0].kind, "node_request");
  assert.equal(h.paths.filter((path) => path === "/write").length, 1);
  // Poison belongs to this tool context, not the coordinator. A later recovery
  // model remains able to confirm observations/decisions.
  await withToolStageContext("outcome-session", "observe-next", () => commitToolStage("context_change", { action: "probe_observation" }));
});

for (const [status, body] of [
  [403, { error: "not allowed" }],
  [409, { errorCode: "journal_epoch_mismatch" }],
  [500, { status: "failed", resultRef: { id: "terminal-result" }, resultState: "ready", captureComplete: true }],
] as const) test(`confirmed rejection/terminal HTTP ${status} stays a business error`, async (t) => {
  const h = await managedNode(t, (_request, response) => { response.statusCode = status; response.end(JSON.stringify(body)); });
  await h.run(async () => {
    await assert.rejects(callNode(h.node, "/write", { commandId: "original-call" }), NodeHttpError);
    assertNodeOutcomeKnown();
    await commitToolStage("context_change", { action: "business_failure" });
  });
  assert.equal(h.execution.recovering, false); assert.equal(h.notifications.length, 0);
});

test("failed observation does not poison the recovery model", async (t) => {
  const h = await managedNode(t, (request) => request.socket.destroy());
  await h.run(async () => {
    await assert.rejects(callNode(h.node, "/command/status", { commandId: "old" }), /was reset|cannot reach/);
    assertNodeOutcomeKnown(); await commitToolStage("context_change", { action: "observation_unavailable" });
  });
  assert.equal(h.execution.recovering, false); assert.equal(h.notifications.length, 0);
  assert.equal((await h.store.readStages("outcome-session", "main")).some(({ stage }) => stage.kind === "node_request"), false);
});

test("recovery retry retains the original operationRef when its ACK is lost", async (t) => {
  const h = await managedNode(t, (request) => request.socket.destroy());
  await assert.rejects(h.run(() => callNodeSerialized(h.node, "/write", '{ "commandId":"old", "commandSeq":7 }', 1000, { confirmedRecovery: true, operationRef: "original-node-request", journalEpoch: "db" })), (error: any) => error.code === "NODE_OUTCOME_UNKNOWN" && error.operationRef === "original-node-request");
  assert.equal((await h.store.readStages("outcome-session", "main")).filter(({ stage }) => stage.kind === "node_request").length, 0);
});

for (const name of ["node_write", "node_exec"]) test(`${name} wrapper cannot swallow an unknown mutation or start its watcher`, async (t) => {
  const h = await managedNode(t, (request) => request.socket.destroy());
  const registered = new HecatosToolRegistry(); const services = createGatewayServices();
  registerHecatosGatewayTools(registered, services);
  const params = name === "node_write" ? { node: h.node.name, path: "/out", content: "x" }
    : { node: h.node.name, command: "echo once", waitTimeout: 0 };
  const ctx = createHecatosToolContext({ sessionId: "outcome-session", getBranch: () => [] });
  try {
    await assert.rejects(registered.get(name)!.execute("original-call", params, undefined, undefined, ctx), (error: any) => error.code === "NODE_OUTCOME_UNKNOWN");
    assert.equal(h.paths.includes("/bg/list"), false);
    assert.equal(services.watchers.snapshot().bgTimers, 0);
    await h.run(async () => {
      // No poisoned context is reused by the next model turn.
      assert.equal(currentToolStageContext()?.toolCallId, "original-call");
      await commitToolStage("context_change", { action: "recovery_can_continue" });
    });
  } finally { services.watchers.bg.clearSession("outcome-session"); services.watchers.reset(); }
});

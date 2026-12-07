import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { registerSessionExecution, setTestStageCoordinator, unregisterSessionExecution, withToolStageContext } from "../brain/managed-runtime.ts";
import { executeRecovery, observeOperation } from "./recovery.ts";
import { createCommandLanes } from "./command-lanes.ts";

async function transferHarness(t: any, sourceChanged = false) {
  const content = Buffer.from("abcd"), sha256 = createHash("sha256").update(content).digest("hex");
  const calls: Array<{ path: string; raw: string; body: any }> = []; let published = false;
  const directory = await mkdtemp(join(tmpdir(), "hecatos-transfer-recovery-")); const oldConfig = process.env.PI_NODES_CONFIG;
  const server = createServer(async (request, response) => {
    let raw = ""; for await (const part of request) raw += part;
    const body = JSON.parse(raw); calls.push({ path: request.url!, raw, body }); response.setHeader("content-type", "application/json");
    const source = request.headers.authorization === "Bearer source";
    const epoch = source ? "source-db" : "target-db";
    const reply = (value: any) => response.end(JSON.stringify(value));
    switch (request.url) {
      case "/health": return reply({ journalEpoch: epoch, capabilities: ["persistent-results-v1", "journal-epoch-v1", "transfer-resume-v1"] });
      case "/fs/stat": return reply({ exists: source || published, type: "file", size: 4, sha256 });
      case "/transfer/download/start": return reply({ downloadId: "source-handle", totalBytes: 4, sha256: sourceChanged ? "changed" : sha256 });
      case "/transfer/download/chunk": return reply({ data: content.subarray(body.offset, body.offset + body.size).toString("base64") });
      case "/transfer/download/close": return reply({ closed: true });
      case "/transfer/upload/start": return reply({ uploadId: "original-upload", resumed: true });
      case "/transfer/upload/status": return reply({ uploadId: "original-upload", ranges: [{ start: 0, end: 2 }], totalBytes: 4, sha256 });
      case "/transfer/upload/part": return reply({ received: 4 });
      case "/transfer/upload/commit": published = true; return reply({ path: "/target/a", bytes: 4 });
      case "/transfer/upload/abort": return reply({ aborted: true });
      default: return reply({});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("listener unavailable");
  const url = `http://127.0.0.1:${address.port}`;
  const configPath = join(directory, "nodes.json"); await writeFile(configPath, JSON.stringify({ nodes: [{ name: "source", url, token: "source" }, { name: "target", url, token: "target" }] })); process.env.PI_NODES_CONFIG = configPath;
  const store = new MemoryStageStore(); store.setOwner("session", "leader"); const coordinator = new StageCoordinator(store, "leader"); setTestStageCoordinator(coordinator);
  registerSessionExecution("session", { assertReady() {}, recovering: true });
  await coordinator.commit("session", "main", "tool_call", { toolCallId: "transfer-call", toolName: "node_transfer", input: { sourceNode: "source", sourcePath: "/source/a", targetNode: "target", targetPath: "/target/a" } });
  await coordinator.commit("session", "main", "context_change", { toolCallId: "transfer-call", action: "transfer_plan", sourceNode: "source", targetNode: "target", directory: false, files: [{ sourcePath: "/source/a", relativePath: "", targetPath: "/target/a", totalBytes: 4, sha256, subId: "transfer-call:file:1" }] });
  const start = `{ "path":"/target/a", "totalBytes":4, "sha256":"${sha256}", "commandId":"original-file", "commandSessionId":"session", "streamId":"node:target", "commandSeq":7 }`;
  for (const [id, pathname, serializedBody] of [["start-ref", "/transfer/upload/start", start], ["part-ref", "/transfer/upload/part", JSON.stringify({ uploadId: "original-upload", offset: 0, data: content.subarray(0, 2).toString("base64") })]]) {
    await coordinator.commit("session", "main", "node_request", { toolCallId: "transfer-call", node: "target", targetUrl: url, pathname, method: "POST", serializedBody, journalEpoch: "target-db" }, undefined, id);
  }
  t.after(async () => { setTestStageCoordinator(undefined); unregisterSessionExecution("session"); process.env.PI_NODES_CONFIG = oldConfig; server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  return { calls, start, store, run: <T>(run: () => Promise<T>) => withToolStageContext("session", "recovery", run), ctx: { sessionId: "session", getBranch: () => [] } };
}

test("confirmed remote transfer resumes original upload and only missing ranges", async (t) => {
  const h = await transferHarness(t);
  await h.run(() => observeOperation("part-ref"));
  const result = await h.run(() => executeRecovery("node_transfer", { recovery: { operationRef: "part-ref", action: "retry" } }, undefined, { commands: createCommandLanes(), ctx: h.ctx }));
  assert.equal(result.isError, false);
  assert.equal(h.calls.find((c) => c.path === "/transfer/upload/start")?.raw, h.start);
  const parts = h.calls.filter((c) => c.path === "/transfer/upload/part");
  assert.equal(parts.length, 1); assert.equal(parts[0].body.offset, 2); assert.equal(Buffer.from(parts[0].body.data, "base64").toString(), "cd");
  assert((await h.store.readStages("session", "main")).some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "transfer-call"));
});

test("accepting a range step does not fabricate the complete transfer result", async (t) => {
  const h = await transferHarness(t);
  await h.run(() => observeOperation("part-ref"));
  const result = await h.run(() => executeRecovery("node_transfer", { recovery: { operationRef: "part-ref", action: "adopt" } }));
  assert.equal(result.details.stepCompleted, true);
  assert.equal((await h.store.readStages("session", "main")).some(({ stage }) => stage.kind === "tool_result"), false);
});

test("changed source content is rejected before restarting the target upload", async (t) => {
  const h = await transferHarness(t, true);
  await h.run(() => observeOperation("part-ref"));
  await assert.rejects(h.run(() => executeRecovery("node_transfer", { recovery: { operationRef: "part-ref", action: "retry" } }, undefined, { commands: createCommandLanes(), ctx: h.ctx })), /source differs/);
  assert.equal(h.calls.some((c) => c.path === "/transfer/upload/start"), false);
});

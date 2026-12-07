import assert from "node:assert/strict";
import test from "node:test";
import { MemoryStageStore } from "../../brain/stage-store.ts";
import { StageCoordinator } from "../../brain/stage-coordinator.ts";
import { NodeHttpError } from "../node-client.ts";
import { createWatchers } from "./index.ts";
import { watcherDeliveryId } from "./delivery.ts";
import { MODEL_RESULT_BYTES } from "../result-envelope.ts";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
async function history() {
  const store = new MemoryStageStore(); store.setOwner("session", "leader");
  return { store, coordinator: new StageCoordinator(store, "leader") };
}
const node = { name: "n", url: "http://localhost:1", token: "test" };

test("BG watcher restores through persistent journal and sends only bounded details/reference", async (t) => {
  const { store, coordinator } = await history();
  await coordinator.commit("session", "main", "node_request", { toolCallId: "old", node: "n", targetUrl: node.url, pathname: "/bg/start", serializedBody: JSON.stringify({ commandId: "cmd", commandSessionId: "session", streamId: "node:n", commandSeq: 1, command: "original" }) });
  await coordinator.commit("session", "main", "tool_result", { toolCallId: "old", details: { backgrounded: true, bgId: "bg" } });
  const requests: string[] = [];
  const watchers = createWatchers({ getNode: () => node, callNode: async (_cfg, path) => {
    requests.push(path);
    if (path === "/job/status" || path === "/bg/status") throw new NodeHttpError("n", 404, {});
    return { commandId: "cmd", status: "succeeded", result: JSON.stringify({ bgId: "bg", status: "done", stdout: "complete output".repeat(3000) }), resultMode: "reference", resultRef: { id: "durable" }, resultBytes: 42000, resultState: "ready", captureComplete: true };
  } });
  t.after(() => { watchers.reset(); });
  const sent: any[] = [];
  watchers.attach("session", { postEvent: async (message: any) => { sent.push(message); return { accepted: true, sessionId: "session", deliveryId: message.details.deliveryId }; } } as any);
  await watchers.restoreConfirmed("session", await store.readStages("session", "main"));
  for (let n = 0; sent.length === 0 && n < 30; n++) await tick();
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].details.resultRef, { node: "n", id: "durable" });
  assert(Buffer.byteLength(JSON.stringify(sent[0].content)) <= MODEL_RESULT_BYTES);
  assert(requests.every((path) => ["/job/status", "/bg/status", "/command/status"].includes(path)));
});

test("confirmed BG tracking stop and progress survive takeover without clearing the original operation", async (t) => {
  const { store, coordinator } = await history();
  const key = "n\0bg";
  await coordinator.commit("session", "main", "node_request", { toolCallId: "old", node: "n", targetUrl: node.url, pathname: "/bg/start", serializedBody: JSON.stringify({ commandId: "cmd", commandSessionId: "session", streamId: "node:n", commandSeq: 1, command: "original" }) });
  await coordinator.commit("session", "main", "tool_result", { toolCallId: "old", details: { backgrounded: true, bgId: "bg" } });
  const deliveryId = watcherDeliveryId("node-bg-progress", "session", key);
  await coordinator.enqueueQueuedMessage("session", "main", "events", { role: "custom", customType: "node-watcher-progress", content: "original progress", details: { node: "n", bgId: "bg", state: "watcher_timeout", deliveryId, deliveryTimestamp: 99, result: { status: "watcher_timeout" } } }, "progress");
  await coordinator.commit("session", "main", "context_change", { action: "watcher_tracking", target: { node: "n", kind: "bg", bgId: "bg", action: "stop" }, stopped: true });
  const watchers = createWatchers({ getNode: () => node, callNode: async () => { throw new Error("partition"); } });
  t.after(() => { watchers.reset(); });
  await watchers.restoreConfirmed("session", await store.readStages("session", "main"));
  const row = watchers.bg.get("n", "bg")!;
  assert.equal(row.trackingStopped, true); assert.equal(row.progress?.notified, true); assert.equal(row.progress?.deliveryTimestamp, 99);
  assert.equal(row.notified, false); assert.equal(watchers.snapshot().bgTimers, 0);
});

test("legacy BG watcher timeout cannot suppress the future actual terminal", async (t) => {
  const { store, coordinator } = await history();
  const key = "n\0bg";
  await coordinator.commit("session", "main", "node_request", { toolCallId: "old", node: "n", targetUrl: node.url, pathname: "/bg/start", serializedBody: JSON.stringify({ commandId: "cmd", commandSessionId: "session", streamId: "node:n", commandSeq: 1, command: "original" }) });
  await coordinator.commit("session", "main", "tool_result", { toolCallId: "old", details: { backgrounded: true, bgId: "bg" } });
  const legacyId = watcherDeliveryId("node-bg-result", "session", key);
  await coordinator.enqueueQueuedMessage("session", "main", "events", { role: "custom", customType: "node-bg-result", content: "old timeout", details: { node: "n", bgId: "bg", deliveryId: legacyId, result: { status: "watcher_timeout" } } }, "legacy-timeout");
  const watchers = createWatchers({ getNode: () => node, callNode: async () => ({ status: "done", stdout: "actual", exitCode: 0 }) });
  t.after(() => { watchers.reset(); });
  const sent: any[] = []; watchers.attach("session", { postEvent: async (message: any) => { sent.push(message); return { accepted: true, sessionId: "session", deliveryId: message.details.deliveryId }; } } as any);
  await watchers.restoreConfirmed("session", await store.readStages("session", "main"));
  for (let i = 0; !sent.length && i < 20; i++) await tick();
  assert.equal(sent.length, 1); assert.notEqual(sent[0].details.deliveryId, legacyId); assert.equal(sent[0].details.result.status, "done");
});

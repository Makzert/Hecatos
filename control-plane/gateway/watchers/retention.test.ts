import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { WatcherEventSink as ExtensionAPI } from "./types.ts";
import { createWatchers } from "./index.ts";
import type { WatcherDependencies } from "./types.ts";

const node = { name: "a", url: "http://localhost:1", token: "test" };
const meta = { commandId: "command", commandSessionId: "origin", executionStreamId: "node:a", commandSeq: 1 };
const output = "completed output ".repeat(2048);
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function setup(t: TestContext, callNode: WatcherDependencies["callNode"] = async () => ({ status: "done", result: { text: output } })) {
  const instances: ReturnType<typeof createWatchers>[] = [];
  const create = () => { const service = createWatchers({ getNode: () => node, callNode }); instances.push(service); return service; };
  t.after(async () => { for (const service of instances) service.reset(); await tick(); });
  return { create };
}

test("BG final delivery preserves its message and identity while releasing acknowledged tails", async t => {
  const h = await setup(t, async () => ({ status: "done", stdout: output, stderr: output, exitCode: 0 }));
  const service = h.create(); const sent: any[] = [];
  service.attach(meta.commandSessionId, { postEvent: async (message: any) => {
    sent.push(message); return { accepted: true, sessionId: meta.commandSessionId, deliveryId: message.details.deliveryId };
  } } as unknown as ExtensionAPI);
  const row = service.bg.register(node, meta, { bgId: "bg", status: "running" }, "command ".repeat(2048), undefined, false)!;
  await service.bg.poll(row, service.bg.epoch());
  for (let i = 0; i < 10 && !row.notified; i++) await tick();
  assert.equal(sent.length, 1); assert.equal(row.notified, true);
  // The transport may budget an oversized legacy payload, but it must not be
  // changed by compaction after admission.
  const admitted = JSON.stringify(sent[0]);
  assert.ok(JSON.stringify(row).length < 2048);
  const id = row.deliveryId;
  service.reset(); service.recover(); service.reset();
  assert.equal(service.bg.get(node.name, "bg")?.deliveryId, id);
  assert.equal(service.bg.get(node.name, "bg")?.notified, true);
  assert.equal(JSON.stringify(sent[0]), admitted);
});

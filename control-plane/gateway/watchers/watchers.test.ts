import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { WatcherEventSink as ExtensionAPI } from "./types.ts";
import { createWatchers } from "./index.ts";
import type { NodeCommandMeta, WatcherDependencies } from "./types.ts";
import { bgStatusToExecResult } from "./background.ts";

const node = { name: "test", url: "http://localhost:1", token: "test-only" };
const meta: NodeCommandMeta = { commandId: "command", commandSessionId: "origin", executionStreamId: "node:test", commandSeq: 1 };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function setup(t: TestContext, callNode: WatcherDependencies["callNode"] = async () => { throw new Error("unexpected HTTP call"); }) {
  const deps = { getNode: () => node, callNode };
  const service = createWatchers(deps);
  t.after(async () => {
    service.reset();
    await tick();
  });
  return { service };
}
function attach(service: ReturnType<typeof createWatchers>, send: (message: any) => void | Promise<void>, sessionId = "origin") {
  const pi = { postEvent: async (message: any) => {
    await send(message);
    return { sessionId, deliveryId: message.details.deliveryId, accepted: true };
  } } as unknown as ExtensionAPI;
  service.attach(sessionId, pi);
  return pi;
}
function bg(service: ReturnType<typeof createWatchers>, id = "bg", sessionId = "origin") {
  return service.bg.register(node, { ...meta, commandSessionId: sessionId }, { bgId: id, status: "running" }, "echo test", "/tmp", false)!;
}

test("sync completion suppresses delivery while a handed-off BG delivers once", async (t) => {
  let polls = 0;
  const { service } = await setup(t, async () => { polls++; return { status: "done", exitCode: 0, stdout: "ok" }; });
  const sent: string[] = []; attach(service, (message) => { sent.push(message.customType); });
  const sync = bg(service, "sync");
  service.bg.neutralize(node.name, sync.bgId, service.bg.epoch(), { status: "done" });
  service.recover(); await tick();
  assert.deepEqual(sent, []); assert.equal(polls, 0);
  const detached = bg(service, "detached");
  assert.equal(service.snapshot().bgTimers, 0);
  await service.bg.poll(detached, service.bg.epoch()); await tick();
  service.recover(); await tick();
  assert.deepEqual(sent, ["node-bg-result"]); assert.equal(polls, 1);
});

test("BG final delivery waits for capture finalization and settled lease expiry stays quiet", async (t) => {
  let status: any = { status: "done", finalizing: true, stdout: "partial" };
  const { service } = await setup(t, async () => status);
  const sent: any[] = []; attach(service, message => { sent.push(message); });
  const record = bg(service, "finalizing");
  await service.bg.poll(record, service.bg.epoch()); await tick();
  assert.equal(record.state, "watching"); assert.equal(sent.length, 0);
  status = { status: "done", finalizing: false, stdout: "complete", exitCode: 0 };
  await service.bg.poll(record, service.bg.epoch()); await tick();
  assert.equal(record.state, "done"); assert.equal(sent.length, 1);
  status = { status: "canceled", finalizing: false, stopReason: "lease_expired" };
  const expired = bg(service, "expired");
  await service.bg.poll(expired, service.bg.epoch()); await tick();
  assert.equal(expired.state, "canceled"); assert.equal(expired.result?.stopReason, "lease_expired");
  assert.equal(expired.deliverySuppressed, true); assert.equal(sent.length, 1);
});

test("persisted lease-expiry summaries stay quiet after live BG records disappear", async t => {
  for (const resultState of ["ready", "expired"]) {
    const summary = { bgId: `archived-${resultState}`, status: "canceled", stopReason: "lease_expired", resultMode: "reference", resultRef: { id: "archived-result" }, resultState, resultBytes: 4096 };
    const { service } = await setup(t, async (_node, path) => { assert.equal(path, "/bg/status"); return summary; });
    const sent: any[] = []; attach(service, message => { sent.push(message); });
    const record = bg(service, summary.bgId);
    await service.bg.poll(record, service.bg.epoch()); await tick();
    assert.equal(record.state, "canceled"); assert.equal(record.result?.stopReason, "lease_expired");
    assert.equal(record.result?.resultState, resultState); assert.equal(record.deliverySuppressed, true);
    assert.equal(record.notified, false); assert.equal(sent.length, 0);
  }
});

test("decoded BG tails compare text bytes independently of raw source encoding", () => {
  assert.equal(bgStatusToExecResult({ stdout: "你好", stdoutBytes: 8, stdoutTextBytes: 6, tailTruncated: false }).tailTruncated, false);
  assert.equal(bgStatusToExecResult({ stdout: "你好", stdoutBytes: 4, stdoutTextBytes: 12 }).tailTruncated, true);
  assert.equal(bgStatusToExecResult({ stdout: "abc", stdoutBytes: 10 }).tailTruncated, true, "legacy UTF-8 Nodes retain their old behavior");
});

test("lost start response is reconciled with the same command ID and never restarted", async (t) => {
  const calls: string[] = [];
  const harness = await setup(t, async (_node, path) => {
    calls.push(path);
    if (path === "/bg/start") {
      throw new Error("response lost");
    }
    assert.equal(path, "/bg/list");
    return { jobs: [{ bgId: "recovered", commandId: meta.commandId, status: "running" }] };
  });
  const start = await harness.service.bg.startDetached(node, meta, "echo test", "/tmp", 120_000);
  assert.equal(start.bgId, "recovered");
  assert.deepEqual(calls, ["/bg/start", "/bg/list"]);
  harness.service.bg.register(node, meta, start, "echo test", "/tmp", false);
  harness.service.bg.forgetPendingStart(node, meta.commandId);
});

test("pending start survives reset and recovers from journal without a second start", async (t) => {
  let starts = 0; let journalReady = false;
  const harness = await setup(t, async (_node, path) => {
    if (path === "/bg/start") { starts++; throw new Error("lost"); }
    if (path === "/bg/list") return { jobs: [] };
    assert.equal(path, "/command/status");
    return journalReady ? { status: "succeeded", result: { bgId: "from-journal", status: "done", stdout: "done" } } : {};
  });
  await assert.rejects(harness.service.bg.startDetached(node, meta, "echo test", undefined, 120_000), /lost/);
  harness.service.reset(); journalReady = true;
  const sent: string[] = [];
  attach(harness.service, (message) => { sent.push(message.customType); }); harness.service.recover();
  for (let n = 0; n < 10 && sent.length === 0; n++) await tick();
  assert.deepEqual(sent, ["node-bg-result"]); assert.equal(starts, 1);
});

test("reset invalidates in-flight BG polls and late synchronous completion", async (t) => {
  const response = deferred<any>();
  const { service } = await setup(t, async () => response.promise);
  const b = bg(service);
  const old = service.snapshot();
  const bp = service.bg.poll(b, old.bgEpoch);
  service.reset(); response.resolve({ status: "done", stdout: "late" });
  await bp;
  service.bg.neutralize(node.name, b.bgId, old.bgEpoch, { status: "done" });
  assert.equal(b.state, "watching"); assert.equal(b.notified, false);
  assert.equal(service.snapshot().bgTimers, 0);
});

test("BG deliveries share their origin session queue across reset without duplicate delivery", async (t) => {
  const release = deferred<void>(); const sent: string[] = [];
  const { service } = await setup(t, async () => ({ status: "done" }));
  attach(service, async (message) => {
    sent.push(message.details.bgId);
    if (message.details.bgId === "first") await release.promise;
  });
  const first = bg(service, "first");
  const second = bg(service, "second");
  await service.bg.poll(first, service.bg.epoch());
  await service.bg.poll(second, service.bg.epoch());
  await tick();
  assert.deepEqual(sent, ["first"]);
  service.reset(); service.recover(); service.reset(); await tick();
  assert.equal(service.snapshot().bgDeliveryQueued, 2);
  release.resolve(); await tick();
  assert.deepEqual(sent, ["first", "second"]);
  service.recover(); service.reset(); await tick();
  assert.equal(sent.length, 2);
});

test("suppression, duplicate detection, missing sessions and independent services survive extraction", async (t) => {
  const a = await setup(t, async () => ({ status: "done" })); const b = await setup(t);
  const row = bg(a.service);
  assert.equal(a.service.bg.findDuplicate(node.name, "origin", " echo test ", " /tmp "), row);
  assert.equal(a.service.bg.findDuplicate(node.name, "other", "echo test", "/tmp"), undefined);
  assert.equal(b.service.bg.get(node.name, row.bgId), undefined);
  a.service.bg.suppressDelivery(node.name, row.bgId); a.service.reset();
  await a.service.bg.poll(row, a.service.bg.epoch()); await tick();
  const messages: string[] = []; attach(a.service, (message) => { messages.push(message.customType); });
  a.service.recover(); await tick(); assert.deepEqual(messages, []);
  assert.equal(row.deliverySuppressed, true); assert.equal(b.service.snapshot().bgTimers, 0);
});

for (const journalStatus of ["succeeded", "failed", "canceled", "timed_out", "unknown", "running"]) {
  test(`BG registry 404 falls back to journal ${journalStatus} without restarting`, async (t) => {
    const { NodeHttpError } = await import("../node-client.ts");
    const calls: string[] = [];
    const { service } = await setup(t, async (_node, path, body: any) => {
      calls.push(path);
      if (path === "/bg/status") throw new NodeHttpError("test", 404, {});
      assert.equal(path, "/command/status"); assert.equal(body.commandId, meta.commandId);
      return { status: journalStatus, exitCode: journalStatus === "failed" ? 2 : 0, result: JSON.stringify({ bgId: "bg", status: "done" }) };
    });
    const record = bg(service); const messages: any[] = []; attach(service, message => { messages.push(message); });
    await service.bg.poll(record, service.bg.epoch()); await tick();
    assert.deepEqual(calls, ["/bg/status", "/command/status"]);
    const state = journalStatus === "running" ? "watching" : journalStatus === "succeeded" || journalStatus === "failed" ? "done" : journalStatus;
    assert.equal(record.state, state);
    assert.equal(messages.length, journalStatus === "running" ? 0 : 1);
    if (journalStatus === "failed") { assert.equal(record.result?.exitCode, 2); assert.match(record.result?.error ?? "", /failed/); }
    if (journalStatus === "unknown") {
      assert.match(messages[0].content, /无法确认|仍待核实/);
      service.reset();
      assert.equal(service.bg.register(node, meta, { bgId: "bg" }, "echo", undefined, false)?.state, "unknown");
    }
  });
}

test("BG journal transient errors keep observation pending", async (t) => {
  const { NodeHttpError } = await import("../node-client.ts");
  const { service } = await setup(t, async (_node, path) => {
    if (path === "/bg/status") throw new NodeHttpError("test", 404, {});
    throw new NodeHttpError("test", 503, {});
  });
  const record = bg(service); await service.bg.poll(record, service.bg.epoch());
  assert.equal(record.state, "watching"); assert.equal(record.failureCount, 1);
});

test("BG journal absence is unknown, not success or lost", async (t) => {
  const { NodeHttpError } = await import("../node-client.ts");
  const { service } = await setup(t, async () => { throw new NodeHttpError("test", 404, {}); });
  const record = bg(service); await service.bg.poll(record, service.bg.epoch());
  assert.equal(record.state, "unknown");
});

test("BG observation timeout keeps polling and does not consume the actual terminal identity", async (t) => {
  let completed = false; const paths: string[] = [];
  const { service } = await setup(t, async (_cfg, path) => { paths.push(path); return completed ? { status: "done", exitCode: 0 } : { status: "running" }; });
  const sent: any[] = []; attach(service, (message) => { sent.push(structuredClone(message)); });
  const row = bg(service); row.deadlineAt = Date.now() - 1;
  await service.bg.poll(row, service.bg.epoch()); await tick();
  assert.equal(sent[0].customType, "node-watcher-progress");
  assert.equal(row.notified, false); assert.equal(service.snapshot().bgTimers, 1);
  completed = true;
  await service.bg.poll(row, service.bg.epoch()); await tick();
  assert.equal(sent[1].customType, "node-bg-result");
  assert.notEqual(sent[0].details.deliveryId, sent[1].details.deliveryId);
  assert.equal(row.notified, true); assert(paths.every((path) => path === "/bg/status"));
});

test("stopped tracking survives reset/recover and manual resume preserves the original job", async (t) => {
  let calls = 0;
  const harness = await setup(t, async () => { calls++; return { status: "running" }; });
  const row = bg(harness.service);
  harness.service.bg.setTracking(node.name, row.bgId, true);
  await harness.service.bg.poll(row, harness.service.bg.epoch());
  assert.equal(calls, 0);
  harness.service.reset(); harness.service.recover(); await tick();
  const same = harness.service.bg.get(node.name, row.bgId)!;
  assert.equal(same.trackingStopped, true); assert.equal(harness.service.snapshot().bgTimers, 0);
  harness.service.bg.setTracking(node.name, row.bgId, false);
  await harness.service.bg.poll(same, harness.service.bg.epoch()); assert.equal(calls, 1);
  assert.equal(same.commandId, row.commandId);
});

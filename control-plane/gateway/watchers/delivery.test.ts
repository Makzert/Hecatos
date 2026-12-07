import assert from "node:assert/strict";
import test from "node:test";
import type { WatcherEventSink as ExtensionAPI } from "./types.ts";
import { createDelivery, watcherDeliveryId, type WatcherDeliveryChannel } from "./delivery.ts";

type Item = { key: string; commandSessionId: string; notified: boolean };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("watcher delivery identity is stable per Node event and distinct per request", () => {
  const first = watcherDeliveryId("node-bg-result", "session-1", "node\u0000bg-1", "event-1");
  assert.equal(first, watcherDeliveryId("node-bg-result", "session-1", "node\u0000bg-1", "event-1"));
  assert.notEqual(first, watcherDeliveryId("node-bg-result", "session-1", "node\u0000bg-1", "event-2"));
});
function channel(): WatcherDeliveryChannel<Item> {
  const queued = new Set<string>();
  return {
    queued, customType: "test", display: true,
    shouldQueue: (item) => !item.notified, shouldSend: (item) => !item.notified,
    buildMessage: (item) => item.key, buildDetails: (item) => ({ deliveryId: item.key, commandSessionId: item.commandSessionId }), claimIds: () => {},
    markSent: (item) => { item.notified = true; }, onSendError: () => {},
    wrapChain: (promise, key) => promise.finally(() => { queued.delete(key); }),
  };
}
function sink(send: (message: any) => void | Promise<void>): ExtensionAPI {
  return { postEvent: async (message: any) => {
    await send(message);
    return { sessionId: message.details.commandSessionId, deliveryId: message.details.deliveryId, accepted: true };
  } } as unknown as ExtensionAPI;
}

test("delivery routes by origin and stale detach preserves a replacement session", async () => {
  const delivery = createDelivery();
  const sent: string[] = [];
  const old = sink(() => { sent.push("old"); });
  const current = sink(() => { sent.push("current"); });
  const other = sink(() => { sent.push("other"); });
  delivery.attach("a", old); delivery.attach("a", current); delivery.attach("b", other);
  delivery.detach("a", old);
  const ch = channel();
  delivery.queue(ch, { key: "one", commandSessionId: "a", notified: false });
  delivery.queue(ch, { key: "two", commandSessionId: "b", notified: false });
  await tick();
  assert.deepEqual(sent, ["current", "other"]);
  delivery.detach("a", current);
  assert.equal(delivery.hasSessions(), true);
  delivery.detach("b", other);
  assert.equal(delivery.hasSessions(), false);
});

test("delivery preserves pending items when absent or failed and retries on recovery", async () => {
  const delivery = createDelivery(); const ch = channel();
  const item = { key: "one", commandSessionId: "a", notified: false };
  delivery.queue(ch, item); await tick();
  assert.equal(item.notified, false); assert.equal(ch.queued.size, 0);
  delivery.attach("a", sink(() => { throw new Error("offline"); }));
  delivery.queue(ch, item); await tick();
  assert.equal(item.notified, false); assert.equal(ch.queued.size, 0);
  let sends = 0;
  delivery.attach("a", sink(() => { sends++; }));
  delivery.queue(ch, item); delivery.queue(ch, item); await tick();
  assert.equal(sends, 1); assert.equal(item.notified, true);
});

test("delivery instances do not share sessions or a blocked tail", async () => {
  const a = createDelivery(); const b = createDelivery();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const first = { key: "one", commandSessionId: "same", notified: false };
  const second = { ...first };
  a.attach("same", sink(() => blocked)); b.attach("same", sink(() => {}));
  a.queue(channel(), first); b.queue(channel(), second);
  await tick();
  assert.equal(first.notified, false); assert.equal(second.notified, true);
  release(); await tick(); assert.equal(first.notified, true);
});

test("a blocked session cannot hold another session's event admission", async () => {
  const delivery = createDelivery(); const ch = channel(); const sent: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  delivery.attach("a", sink(async () => { sent.push("a"); await blocked; }));
  delivery.attach("b", sink(() => { sent.push("b"); }));
  const a = { key: "a1", commandSessionId: "a", notified: false };
  const b = { key: "b1", commandSessionId: "b", notified: false };
  delivery.queue(ch, a); delivery.queue(ch, b); await tick();
  assert.deepEqual(sent, ["a", "b"]); assert.equal(a.notified, false); assert.equal(b.notified, true);
  release(); await tick(); assert.equal(a.notified, true);
});

test("watcher result is not marked delivered before a rejected stage receipt", async () => {
  const delivery = createDelivery();
  const ch = channel();
  const item = { key: "result-1", commandSessionId: "session-1", notified: false };
  let rejectCommit!: (error: Error) => void;
  let reported = 0;
  const waiting = new Promise<void>((_resolve, reject) => { rejectCommit = reject; });
  ch.onSendError = () => { reported++; };
  delivery.attach("session-1", sink(() => waiting));
  delivery.queue(ch, item);
  await tick();
  assert.equal(item.notified, false);
  assert.equal(ch.queued.has(item.key), true);
  rejectCommit(new Error("stage unavailable"));
  await tick();
  assert.equal(item.notified, false);
  assert.equal(ch.queued.has(item.key), false);
  assert.equal(reported, 1);
  delivery.clearRetries();
});

import assert from "node:assert/strict";
import test from "node:test";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore, StageConflictError, eventBatchSize } from "./stage-store.ts";
const message = (id: string, size = 4) => ({ role: "custom", customType: "node-bg-result", content: "x".repeat(size), display: true, details: { deliveryId: id }, timestamp: 1 });
function setup() { const store = new MemoryStageStore(); store.setOwner("s", "owner"); return { store, coordinator: new StageCoordinator(store, "owner") }; }

test("event admission, bounded take and history acceptance share the existing queue transaction", async () => {
  const { store, coordinator } = setup();
  for (let n = 0; n < 20; n++) await coordinator.enqueueQueuedMessage("s", "main", "events", message(String(n)), `event-${n}`, `input-${n}`);
  const queue = await store.readQueue("s", "main");
  assert.equal(eventBatchSize(queue.events), 16);
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "events", ["event-19"], "bad-take"), StageConflictError);
  const receipt = await coordinator.takeQueuedMessages("s", "main", "events", queue.events.slice(0, 16).map((item) => item.itemId), "take");
  assert.equal(receipt.queueEffect?.kind, "take");
  assert.equal((await store.readQueue("s", "main")).events.length, 4);
  assert.equal((await store.readHistory("s", "main")).entries.length, 16);
  assert.deepEqual(await coordinator.lookupQueuedEvent("event-0"), { lane: "events", message: message("0"), admissionInput: "input-0" });
});

test("events have a byte budget and do not bypass accepted user steering input", async () => {
  const { store, coordinator } = setup();
  await coordinator.enqueueQueuedMessage("s", "main", "events", message("a", 20000), "a");
  await coordinator.enqueueQueuedMessage("s", "main", "events", message("b", 20000), "b");
  assert.equal(eventBatchSize((await store.readQueue("s", "main")).events), 1);
  await coordinator.enqueueQueuedMessage("s", "main", "steer", { role: "user", content: "urgent" }, "urgent");
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "events", ["a"], "early"), /steer/);
  await coordinator.clearQueuedUserMessages("s", "main", "clear");
  assert.equal((await store.readQueue("s", "main")).events.length, 2);
  await coordinator.takeQueuedMessages("s", "main", "events", ["a"], "take");
});

test("legacy pending watcher events migrate atomically without touching user follow-ups or history", async () => {
  const { store, coordinator } = setup();
  await coordinator.enqueueQueuedMessage("s", "main", "followUp", message("old"), "old-event");
  await coordinator.enqueueQueuedMessage("s", "main", "followUp", { role: "user", content: "later" }, "user");
  await assert.rejects(coordinator.migrateQueuedEvents("s", "main", ["user"], "bad"), StageConflictError);
  const receipt = await coordinator.migrateQueuedEvents("s", "main", ["old-event"], "migration");
  assert.equal(receipt.queueEffect?.kind, "migrate_events");
  assert.deepEqual((await store.readQueue("s", "main")).events.map((item) => item.itemId), ["old-event"]);
  assert.deepEqual((await store.readQueue("s", "main")).followUp.map((item) => item.itemId), ["user"]);
  assert.deepEqual((await store.readHistory("s", "main")).entries, []);
  assert.deepEqual(await coordinator.migrateQueuedEvents("s", "main", ["old-event"], "migration"), receipt);
});

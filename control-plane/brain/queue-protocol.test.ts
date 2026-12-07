import assert from "node:assert/strict";
import { test } from "node:test";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore, stageHash, StageCommitUnavailableError, StageConflictError, type Stage, type StageStore } from "./stage-store.ts";

function setup() {
  const store = new MemoryStageStore();
  store.setOwner("s", "owner");
  const coordinator = new StageCoordinator(store, "owner");
  return { store, coordinator };
}
const user = (text: string, image?: string) => ({ role: "user", content: [
  { type: "text", text }, ...(image ? [{ type: "image", data: image, mimeType: "image/png" }] : []),
], timestamp: 7 });
const custom = (text: string) => ({ role: "custom", customType: "watcher", content: [{ type: "text", text }], timestamp: 8 });

async function raw(store: MemoryStageStore, kind: Stage["kind"], stageId: string, payload: unknown, expectedHead: number) {
  const body = { schemaVersion: 1 as const, stageId, sessionId: "s", branchId: "main", kind, payload };
  return store.commit({ ...body, contentHash: stageHash(body) }, expectedHead, "owner");
}

test("queue take atomically removes a prefix and appends its exact finalized messages to history", async () => {
  const { store, coordinator } = setup();
  const first = user("same", "image-A");
  const second = user("same", "image-B");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", first, "item-A");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", second, "item-B");
  const head = (await store.readQueue("s", "main")).head;
  await assert.rejects(raw(store, "queue_take", "bad-take", { lane: "steer", itemIds: ["item-B"] }, head), StageConflictError);
  assert.deepEqual((await store.readQueue("s", "main")).steer.map((item) => item.itemId), ["item-A", "item-B"]);
  assert.deepEqual((await store.readHistory("s", "main")).entries, []);
  const receipt = await coordinator.takeQueuedMessages("s", "main", "steer", ["item-A"], "take-A");
  assert.deepEqual(receipt.queueEffect, { kind: "take", items: [{ itemId: "item-A", message: first }] });
  assert.deepEqual((await store.get("take-A"))?.receipt, receipt);
  assert.deepEqual((await store.readQueue("s", "main")).steer.map((item) => item.itemId), ["item-B"]);
  const detached = await store.readQueue("s", "main");
  detached.steer[0].message.content = [];
  assert.deepEqual((await store.readQueue("s", "main")).steer[0].message, second);
  assert.deepEqual((await store.readHistory("s", "main")).entries, [first]);
  assert.deepEqual(await coordinator.takeQueuedMessages("s", "main", "steer", ["item-A"], "take-A"), receipt);
});

test("all mode takes its whole head batch; nextTurn always takes all", async () => {
  const { store, coordinator } = setup();
  await coordinator.setQueueMode("s", "main", "steer", "all", "mode-A");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("a"), "item-A");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("b"), "item-B");
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "steer", ["item-A"], "short"), StageConflictError);
  const receipt = await coordinator.takeQueuedMessages("s", "main", "steer", ["item-A", "item-B"], "both");
  assert.equal(receipt.queueEffect?.kind, "take");
  await coordinator.enqueueQueuedMessage("s", "main", "nextTurn", custom("watch-A"), "next-A");
  await coordinator.enqueueQueuedMessage("s", "main", "nextTurn", custom("watch-B"), "next-B");
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "nextTurn", ["next-A"], "short-next"), StageConflictError);
  await coordinator.takeQueuedMessages("s", "main", "nextTurn", ["next-A", "next-B"], "both-next");
  assert.deepEqual((await store.readHistory("s", "main")).entries.map((message: any) => message.content[0].text), ["a", "b", "watch-A", "watch-B"]);
});

test("clear is ordered against enqueue and take, returns only pending user text, and preserves watcher events", async () => {
  const { store, coordinator } = setup();
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("before"), "before");
  await coordinator.enqueueQueuedMessage("s", "main", "followUp", custom("event"), "event");
  await coordinator.enqueueQueuedMessage("s", "main", "followUp", user("later"), "later");
  const receipt = await coordinator.clearQueuedUserMessages("s", "main", "clear");
  assert.deepEqual(receipt.queueEffect, { kind: "clear", steering: ["before"], followUp: ["later"] });
  assert.deepEqual((await store.get("clear"))?.receipt.queueEffect, receipt.queueEffect);
  assert.deepEqual((await store.readQueue("s", "main")).followUp.map((item) => item.itemId), ["event"]);
  assert.deepEqual((await store.readHistory("s", "main")).entries, []);
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("after"), "after");
  assert.deepEqual((await store.readQueue("s", "main")).steer.map((item) => item.itemId), ["after"]);
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "followUp", ["event"], "early-event"), StageConflictError);
  await coordinator.takeQueuedMessages("s", "main", "steer", ["after"], "take-after");
  await coordinator.takeQueuedMessages("s", "main", "followUp", ["event"], "take-event");
  assert.deepEqual((await store.readHistory("s", "main")).entries, [user("after"), custom("event")]);
});

test("same ID conflict, stale owner, and stale head reject without changing queue", async () => {
  const { store, coordinator } = setup();
  const receipt = await coordinator.enqueueQueuedMessage("s", "main", "steer", user("a"), "item");
  await assert.rejects(coordinator.enqueueQueuedMessage("s", "main", "steer", user("b"), "item"), StageConflictError);
  await assert.rejects(raw(store, "queue_clear", "stale-head", { scope: "pending_user" }, 0), StageConflictError);
  store.setOwner("s", "next-owner");
  await assert.rejects(raw(store, "queued_input", "item", { lane: "steer", message: user("a") }, 0), StageConflictError);
  assert.equal((await store.readQueue("s", "main")).head, receipt.head);
  assert.deepEqual((await store.readQueue("s", "main")).steer.map((item) => item.itemId), ["item"]);
});

test("lost queue-take receipt is resolved by its original ID without a second history append", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("s", "owner");
  let lookupAvailable = false;
  const transport: StageStore = {
    commit: async (stage, head, owner) => {
      const receipt = await backend.commit(stage, head, owner);
      if (stage.kind === "queue_take" && !lookupAvailable) throw new Error("receipt lost");
      return receipt;
    },
    get: (id, owner) => lookupAvailable ? backend.get(id, owner) : Promise.reject(new Error("lookup unavailable")),
    readHistory: (session, branch) => backend.readHistory(session, branch),
    readStages: (session, branch) => backend.readStages(session, branch),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  const coordinator = new StageCoordinator(transport, "owner");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("once"), "item");
  await assert.rejects(coordinator.takeQueuedMessages("s", "main", "steer", ["item"], "take"), StageCommitUnavailableError);
  assert.deepEqual((await backend.readHistory("s", "main")).entries, [user("once")]);
  assert.deepEqual((await backend.readQueue("s", "main")).steer, []);
  await assert.rejects(coordinator.enqueueQueuedMessage("s", "main", "steer", user("blocked"), "other"), StageCommitUnavailableError);
  lookupAvailable = true;
  const receipt = await coordinator.takeQueuedMessages("s", "main", "steer", ["item"], "take");
  assert.deepEqual(receipt.queueEffect, { kind: "take", items: [{ itemId: "item", message: user("once") }] });
  assert.deepEqual((await backend.readHistory("s", "main")).entries, [user("once")]);
  await coordinator.clearQueuedUserMessages("s", "main", "clear");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("new"), "new-item");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("once"), "item");
  assert.deepEqual((await backend.readQueue("s", "main")).steer.map((item) => item.itemId), ["new-item"]);
});

test("concurrent queue operations follow transaction order", async () => {
  const { store, coordinator } = setup();
  const enqueuedBeforeClear = coordinator.enqueueQueuedMessage("s", "main", "steer", user("A"), "A");
  const clearAfterEnqueue = coordinator.clearQueuedUserMessages("s", "main", "clear-A");
  await enqueuedBeforeClear;
  assert.deepEqual((await clearAfterEnqueue).queueEffect, { kind: "clear", steering: ["A"], followUp: [] });
  const clearBeforeEnqueue = coordinator.clearQueuedUserMessages("s", "main", "clear-B");
  const enqueuedAfterClear = coordinator.enqueueQueuedMessage("s", "main", "steer", user("B"), "B");
  assert.deepEqual((await clearBeforeEnqueue).queueEffect, { kind: "clear", steering: [], followUp: [] });
  await enqueuedAfterClear;
  const takenBeforeClear = coordinator.takeQueuedMessages("s", "main", "steer", ["B"], "take-B");
  const clearAfterTake = coordinator.clearQueuedUserMessages("s", "main", "clear-C");
  await takenBeforeClear;
  assert.deepEqual((await clearAfterTake).queueEffect, { kind: "clear", steering: [], followUp: [] });
  assert.deepEqual((await store.readHistory("s", "main")).entries, [user("B")]);
  assert.deepEqual((await store.readQueue("s", "main")).steer, []);
});

test("lost clear receipt returns the original recall text on same-ID retry", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("s", "owner");
  let lookupAvailable = false;
  const transport: StageStore = {
    commit: async (stage, head, owner) => {
      const receipt = await backend.commit(stage, head, owner);
      if (stage.kind === "queue_clear" && !lookupAvailable) throw new Error("receipt lost");
      return receipt;
    },
    get: (id, owner) => lookupAvailable ? backend.get(id, owner) : Promise.reject(new Error("lookup unavailable")),
    readHistory: (session, branch) => backend.readHistory(session, branch),
    readStages: (session, branch) => backend.readStages(session, branch),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  const coordinator = new StageCoordinator(transport, "owner");
  await coordinator.enqueueQueuedMessage("s", "main", "steer", user("recall"), "item");
  await assert.rejects(coordinator.clearQueuedUserMessages("s", "main", "clear"), StageCommitUnavailableError);
  assert.deepEqual((await backend.readQueue("s", "main")).steer, []);
  lookupAvailable = true;
  const receipt = await coordinator.clearQueuedUserMessages("s", "main", "clear");
  assert.deepEqual(receipt.queueEffect, { kind: "clear", steering: ["recall"], followUp: [] });
  assert.equal((await backend.readStages("s", "main")).filter((item) => item.stage.kind === "queue_clear").length, 1);
});

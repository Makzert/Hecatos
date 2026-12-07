import assert from "node:assert/strict";
import test from "node:test";
import { CommittedProjection, committedMessageReceipt, formalMessageId, InMemoryBranchManager } from "./committed-projection.ts";
import { stageHash, type CommittedStage, type Stage } from "./stage-store.ts";

function committed(id: string, index: number, kind: Stage["kind"], payload: any, historyDelta?: any): CommittedStage {
  const value = { schemaVersion: 1 as const, stageId: id, sessionId: "snapshot", branchId: "main", kind, payload,
    ...(historyDelta === undefined ? {} : { historyDelta }) };
  const stage = { ...value, contentHash: stageHash(value) };
  return { stage, receipt: { stageId: id, index, term: 1, head: index, contentHash: stage.contentHash } };
}

test("batch restoration preserves live message identities, configuration and subsequent receipts", () => {
  const config = { model: { provider: "test", id: "model" }, thinkingLevel: "low", tools: [] };
  const user = { role: "user", content: "queued", timestamp: 1 };
  const event = { role: "custom", customType: "node-bg-result", content: "done", display: true, timestamp: 2 };
  const batch = committed("take", 3, "queue_take", {});
  batch.receipt.queueEffect = { kind: "take", items: [{ itemId: "input", message: user }, { itemId: "event", message: event }] };
  const direct = { role: "user", content: "history", timestamp: 4 };
  const stages = [batch, committed("config", 4, "context_change", { action: "set_config", config }),
    committed("history", 8, "user_message", direct, direct),
    committed("thinking", 10, "context_change", { action: "set_thinking_level", thinkingLevel: "high" })];
  const sequential = new CommittedProjection(new InMemoryBranchManager("snapshot"), config);
  for (const stage of stages) sequential.applyCommittedStage(structuredClone(stage));
  const manager = new InMemoryBranchManager("snapshot");
  const restored = new CommittedProjection(manager, config);
  let appends = 0;
  const append = manager.appendMessage.bind(manager);
  manager.appendMessage = ((...args: Parameters<typeof append>) => { appends++; return append(...args); }) as typeof manager.appendMessage;
  restored.installSnapshot([...stages].reverse(), config, 10);
  assert.equal(appends, 2, "a batch replays its formal history only once");
  assert.equal(committedMessageReceipt(user)?.messageId, formalMessageId("take", "input"));
  assert.equal(committedMessageReceipt(event)?.messageId, formalMessageId("take", "event"));
  assert.equal(committedMessageReceipt(direct)?.messageId, formalMessageId("history"));
  const compare = () => {
    assert.deepEqual(restored.history, sequential.history);
    assert.deepEqual(restored.config, sequential.config);
    assert.deepEqual(restored.stages, sequential.stages);
    assert.equal(restored.index, sequential.index);
    assert.deepEqual(manager.getBranch().filter(entry => entry.type === "message").map(entry => entry.message),
      sequential.manager.getBranch().filter(entry => entry.type === "message").map(entry => entry.message));
  };
  compare();
  const message = { role: "user", content: "live", timestamp: 11 };
  const next = committed("later", 11, "user_message", message, message);
  sequential.applyCommittedStage(next); restored.applyCommittedStage(next); compare();
  restored.applyCommittedStage(structuredClone(next)); compare();
});

test("invalid or conflicting snapshots cannot replace a confirmed projection", () => {
  const projection = new CommittedProjection(new InMemoryBranchManager("snapshot"));
  const item = committed("a", 1, "user_message", {}, { role: "user", content: "original", timestamp: 1 });
  projection.installSnapshot([item], {}, 1);
  const before = structuredClone(projection.history);
  const wrongBranch = structuredClone(item);
  wrongBranch.stage.branchId = "another";
  wrongBranch.stage.contentHash = stageHash(wrongBranch.stage);
  wrongBranch.receipt.contentHash = wrongBranch.stage.contentHash;
  const wrongScope = new CommittedProjection(new InMemoryBranchManager("snapshot"));
  assert.throws(() => wrongScope.installSnapshot([wrongBranch], {}, 1), /invalid/);
  assert.deepEqual(projection.history, before);
  const conflict = structuredClone(item); conflict.receipt.index = 2;
  const empty = new CommittedProjection(new InMemoryBranchManager("snapshot"));
  assert.throws(() => empty.installSnapshot([item, conflict], {}, 2), /conflict/);
  assert.deepEqual(empty.history, []);
  projection.installSnapshot([item, structuredClone(item)], {}, 1);
  assert.deepEqual(projection.history, before, "identical duplicate facts remain idempotent");
});

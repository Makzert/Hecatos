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

test("in-order incremental append avoids full rebuilds and matches installSnapshot exactly (including branch metadata)", () => {
  const config = { model: { provider: "anthropic", id: "claude-sonnet" }, thinkingLevel: "medium", tools: [] };
  const incManager = new InMemoryBranchManager("snapshot");
  let newSessionCalls = 0;
  const origNewSession = incManager.newSession.bind(incManager);
  incManager.newSession = ((opts?: { id?: string }) => {
    newSessionCalls++;
    return origNewSession(opts);
  }) as typeof incManager.newSession;

  const incremental = new CommittedProjection(incManager, config);
  const m1 = { role: "user", content: "first", timestamp: 1 };
  const m2 = { role: "assistant", content: [{ type: "text", text: "second" }], timestamp: 2 };
  const m3 = { role: "custom", customType: "node-bg-result", content: "bg done", display: true, timestamp: 3 };
  const m4 = { role: "user", content: "queued-4", timestamp: 4 };
  const s1 = committed("s1", 1, "user_message", m1, m1);
  const s2 = committed("s2", 4, "assistant_message", m2, m2);
  const s3 = committed("s3", 7, "external_event", m3, m3);
  const s4 = committed("s4", 10, "queue_take", {});
  s4.receipt.queueEffect = { kind: "take", items: [{ itemId: "q4", message: m4 }] };

  const stages = [s1, s2, s3, s4];
  for (const s of stages) incremental.applyCommittedStage(s);

  // Only the very first stage initializes manager via rebuild(); subsequent in-order stages append incrementally.
  assert.equal(newSessionCalls, 1, "subsequent in-order stages must use O(1) incremental append without rebuilding");

  const snapManager = new InMemoryBranchManager("snapshot");
  const fromSnapshot = new CommittedProjection(snapManager, config);
  fromSnapshot.installSnapshot(stages, config, 10);

  assert.deepEqual(incremental.history, fromSnapshot.history);
  assert.deepEqual(incremental.config, fromSnapshot.config);
  assert.equal(incremental.index, fromSnapshot.index);
  assert.deepEqual(incManager.getBranch(), snapManager.getBranch(), "full manager branch (including model/thinking headers) must match");
  assert.equal(committedMessageReceipt(incremental.history[0])?.messageId, formalMessageId("s1"));
  assert.equal(committedMessageReceipt(incremental.history[3])?.messageId, formalMessageId("s4", "q4"));
  assert.equal(committedMessageReceipt(m4)?.messageId, formalMessageId("s4", "q4"));
});

test("out-of-order stage arrival falls back to rebuild and preserves canonical order", () => {
  const config = { model: { provider: "anthropic", id: "claude-sonnet" }, thinkingLevel: "low", tools: [] };
  const projection = new CommittedProjection(new InMemoryBranchManager("snapshot"), config);
  const s10 = committed("s10", 10, "user_message", {}, { role: "user", content: "ten", timestamp: 10 });
  const s12 = committed("s12", 12, "assistant_message", {}, { role: "assistant", content: [{ type: "text", text: "twelve" }], timestamp: 12 });
  const s15 = committed("s15", 15, "user_message", {}, { role: "user", content: "fifteen", timestamp: 15 });

  projection.applyCommittedStage(s10);
  projection.applyCommittedStage(s15);
  projection.applyCommittedStage(s12); // out-of-order

  const reference = new CommittedProjection(new InMemoryBranchManager("snapshot"), config);
  reference.installSnapshot([s10, s12, s15], config, 15);

  assert.deepEqual(projection.history, reference.history);
  assert.equal(projection.index, 15);
  assert.deepEqual(projection.manager.getBranch(), reference.manager.getBranch());
});

import assert from "node:assert/strict";
import test from "node:test";
import { AppliedFeed } from "./applied-feed.ts";
import { CommittedProjection, committedMessageReceipt, formalMessageId, InMemoryBranchManager } from "./committed-projection.ts";
import { StageCoordinator, StageHeadConflictError } from "./stage-coordinator.ts";
import { MemoryStageStore } from "./stage-store.ts";
import { stageHash, type CommittedStage, type Stage } from "./stage-store.ts";
function committed(id: string, index: number, historyDelta?: any): CommittedStage {
  const value = { schemaVersion: 1 as const, stageId: id, sessionId: "session", branchId: "main", kind: "user_message" as const, payload: {}, ...(historyDelta ? { historyDelta } : {}) };
  const stage: Stage = { ...value, contentHash: stageHash(value) };
  return { stage, receipt: { stageId: id, index, term: 1, head: index, contentHash: stage.contentHash } };
}
test("applied cursor advances only after complete installation, accepts gaps and rejects conflicting delivery", () => {
  const feed = new AppliedFeed(); const item = committed("a", 12); let applications = 0;
  const fact = { type: "stage" as const, index: 12, stage: item.stage, receipt: item.receipt };
  assert.throws(() => feed.consume(fact, () => { throw new Error("application failed"); })); assert.equal(feed.cursor, 0);
  assert.equal(feed.consume(fact, () => { applications++; }), true); assert.equal(feed.consume(fact, () => { applications++; }), false);
  assert.equal(applications, 1); assert.equal(feed.cursor, 12);
  assert.throws(() => feed.consume({ ...fact, index: 12, type: "activation" }, () => {}), /conflicting/);
  feed.consume({ type: "configuration", index: 20, term: 0, cluster: { configuration: ["a", "b"] } }, () => {});
  assert.deepEqual(feed.cluster, { configuration: ["a", "b"] });
});
test("queue batch messages have separate stable identities despite sharing one stage and index", () => {
  const projection = new CommittedProjection(new InMemoryBranchManager("session"));
  const a = { role: "user", content: "a", timestamp: 1 }, b = { role: "user", content: "b", timestamp: 2 };
  const item = committed("take", 5); item.receipt.queueEffect = { kind: "take", items: [{ itemId: "a", message: a }, { itemId: "b", message: b }] };
  projection.applyCommittedStage(item); projection.applyCommittedStage(structuredClone(item)); assert.equal(projection.history.length, 2);
  assert.equal(committedMessageReceipt(a)?.messageId, formalMessageId("take", "a")); assert.equal(committedMessageReceipt(b)?.messageId, formalMessageId("take", "b"));
  assert.notEqual(committedMessageReceipt(a)?.messageId, committedMessageReceipt(b)?.messageId);
});
test("snapshot installation preserves newer confirmed live receipts without duplicate append", () => {
  const projection = new CommittedProjection(new InMemoryBranchManager("session"));
  const a = committed("a", 10, { role: "user", content: "a", timestamp: 1 }); const b = committed("b", 20, { role: "user", content: "b", timestamp: 2 });
  projection.applyCommittedStage(b); projection.installSnapshot([a], {}, 15);
  assert.deepEqual(projection.history.map((message) => message.content), ["a", "b"]); projection.applyCommittedStage(a); assert.equal(projection.history.length, 2);
});

test("message identities cannot collide with a stage ID shaped like a queue identity",()=>{
 const queue=formalMessageId("take","item");assert.notEqual(formalMessageId(queue),queue);
});


test("a coordinator seeded from a recovery cut cannot silently adopt an unprojected newer head",async()=>{
 const store=new MemoryStageStore();store.setOwner("session","owner");const restored=new StageCoordinator(store,"owner");restored.seedHead("session","main",0);
 const other=new StageCoordinator(store,"owner");await other.commit("session","main","user_message",{text:"new fact"},undefined,"new-fact");
 await assert.rejects(restored.commit("session","main","generation_context",{messages:[]}),StageHeadConflictError);
 assert.deepEqual((await store.readStages("session","main")).map(item=>item.stage.stageId),["new-fact"]);
});

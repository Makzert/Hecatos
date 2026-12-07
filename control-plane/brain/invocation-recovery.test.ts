import assert from "node:assert/strict";
import test from "node:test";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore } from "./stage-store.ts";
import { recoveryOperations } from "./recovery-actions.ts";
import { buildRecoveryContext } from "./recovery-context.ts";
import { invocationId, toolInvocations } from "./tool-invocations.ts";

test("a prior validation error cannot complete a later invocation or its reservation", async () => {
  const store = new MemoryStageStore(); store.setOwner("s", "owner");
  const c = new StageCoordinator(store,"owner");
  const declaration = (name: string) => ({role:"assistant",content:[{type:"toolCall",id:"same",name,arguments:{node:"n"}}]});
  const old = declaration("node_read"), fresh = declaration("node_exec");
  await c.commit("s","main","assistant_message",old,old,"assistant-old");
  const result = {role:"toolResult",toolCallId:"same",isError:true,content:[{type:"text",text:"invalid read"}]};
  await c.commit("s","main","tool_result",result,result);
  await c.commit("s","main","assistant_message",fresh,fresh,"assistant-new");
  const id = invocationId("assistant-new","same");
  await c.commit("s","main","tool_call",{toolCallId:"same",toolName:"node_exec",callInstanceId:id},undefined,"validated-new");
  await c.commit("s","main","node_request",{toolCallId:"same",callInstanceId:id,node:"n",targetUrl:"http://localhost:1",pathname:"/exec",serializedBody:'{"commandId":"new","commandSeq":1}'},undefined,"request-new");
  const stages = await c.readStages("s","main"), pending = recoveryOperations(stages,"s");
  assert.deepEqual(pending.map(op => op.operationRef),["request-new"]);
  const context = buildRecoveryContext((await c.readHistory("s","main")).entries,pending,{ownerToken:"public",index:9},stages);
  assert.equal(context.recovering,true); assert.equal(context.pending[0].callInstanceId,id);
  const {createCommandLanes} = await import("../gateway/command-lanes.ts");
  const lanes = createCommandLanes(async () => ({nextSeq:1}) as any);
  lanes.restoreConfirmed("s",stages);
  await assert.rejects(lanes.enqueueNodeCommand({name:"n",url:"http://localhost:1",token:"t"},{sessionId:"s",getBranch:()=>[]},"same-session",async () => ({})),/reserved|belongs to confirmed/);
  // Independent session "other" has its own stream and is NOT blocked by session "s"'s reservation.
  const other = await lanes.enqueueNodeCommand({name:"n",url:"http://localhost:1",token:"t"},{sessionId:"other",getBranch:()=>[]},"other",async () => ({}));
  assert.equal(other.meta.commandSeq, 1);
});

test("late recovered results stay with their original invocation and provider pairs", async () => {
  const store = new MemoryStageStore(); store.setOwner("s", "owner"); const c = new StageCoordinator(store,"owner");
  const ids = ["first","second"].map(stage => invocationId(stage,"same"));
  for (const name of ["first","second"]) {
    const msg = {role:"assistant",content:[{type:"toolCall",id:"same",name:"node_exec",arguments:{command:name}}]};
    await c.commit("s","main","assistant_message",msg,msg,name);
  }
  const result = {role:"toolResult",toolCallId:"same",callInstanceId:ids[0],content:[{type:"text",text:"first result"}]};
  await c.commit("s","main","tool_result",result,result);
  const stages=await c.readStages("s","main"), calls=toolInvocations(stages);
  assert(calls[0].result); assert.equal(calls[1].result,undefined);
  const pending=recoveryOperations(stages,"s");assert.equal(pending[0].callInstanceId,ids[1]);
  const view=buildRecoveryContext((await c.readHistory("s","main")).entries,pending,{ownerToken:"public",index:9},stages);
  assert.equal((view.messages[0] as any).content[0].id,(view.messages[1] as any).toolCallId);
  assert.equal(view.pending.length,1);
  await assert.rejects(c.commit("s","main","node_request",{toolCallId:"same",callInstanceId:ids[0]}),/already completed/);
});

test("cross-toolCallId explicit callInstanceId cannot complete another invocation or release its slot", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s", "owner");
  const c = new StageCoordinator(store, "owner");
  const msg = { role: "assistant", content: [{ type: "toolCall", id: "call-A", name: "node_exec", arguments: {} }] };
  await c.commit("s", "main", "assistant_message", msg, msg, "asst-A");
  const instA = invocationId("asst-A", "call-A");
  await c.commit("s", "main", "node_request", {
    toolCallId: "call-A",
    callInstanceId: instA,
    node: "n1",
    journalEpoch: "ep1",
    serializedBody: JSON.stringify({ commandId: "cmd-A", streamId: "st", commandSeq: 1 }),
  }, undefined, "req-A");

  // Forged/mismatched tool_result with toolCallId "call-B" targeting call-A's callInstanceId
  await c.commit("s", "main", "tool_result", {
    toolCallId: "call-B",
    callInstanceId: instA,
    content: [{ type: "text", text: "wrong call" }],
  }, undefined, "res-wrong");

  const stages = await c.readStages("s", "main");
  const calls = toolInvocations(stages);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolCallId, "call-A");
  assert.equal(calls[0].result, undefined, "cross-toolCallId result must not complete call-A");

  // Slot conflict must still hold for another command on the same seq
  await assert.rejects(
    c.commit("s", "main", "node_request", {
      toolCallId: "call-B",
      node: "n1",
      journalEpoch: "ep1",
      serializedBody: JSON.stringify({ commandId: "cmd-B", streamId: "st", commandSeq: 1 }),
    }, undefined, "req-conflict"),
    /unfinished confirmed operation/,
  );
});

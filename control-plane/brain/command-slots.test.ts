import assert from "node:assert/strict";
import test from "node:test";
import {MemoryStageStore} from "./stage-store.ts";
import {StageCoordinator} from "./stage-coordinator.ts";

test("unfinished journal slots are exclusive across sessions and terminal results release allocation",async()=>{
 const store=new MemoryStageStore();for(const s of ["A","B"])store.setOwner(s,"owner");const c=new StageCoordinator(store,"owner");
 const request=(commandId:string,epoch="epoch")=>({toolCallId:"tool",node:"node",journalEpoch:epoch,serializedBody:JSON.stringify({commandId,streamId:"stream",commandSeq:1})});
 const first=await c.commit("A","main","node_request",request("native-A"),undefined,"A");
 await assert.rejects(c.commit("B","main","node_request",request("native-B"),undefined,"B"),/another unfinished/);
 assert.equal((await store.readHistory("B","main")).head,0);
 await c.commit("A","main","node_request",request("native-A"),undefined,"substep");
 await c.commit("B","main","node_request",request("native-B","other-epoch"),undefined,"epoch");
 await c.commit("A","main","tool_result",{toolCallId:"tool"},undefined,"done");
 assert.deepEqual(await c.commit("A","main","node_request",request("native-A"),undefined,"A"),first);
 await c.commit("B","main","node_request",request("native-B"),undefined,"B");
});

test("a late result for an earlier reused provider ID cannot release the newer slot",async()=>{
 const store=new MemoryStageStore();store.setOwner("s","o");store.setOwner("b","o");const c=new StageCoordinator(store,"o");
 const declare=(id:string)=>c.commit("s","main","assistant_message",{content:[{type:"toolCall",id:"reused",name:"node_exec"}]},undefined,id);
 const request=(commandId:string,callInstanceId:string)=>({toolCallId:"reused",callInstanceId,node:"n",journalEpoch:"e",serializedBody:JSON.stringify({commandId,streamId:"s",commandSeq:1})});
 const oldId=JSON.stringify(["call","old","reused"]),newId=JSON.stringify(["call","new","reused"]);
 await declare("old");await declare("new");
 await c.commit("s","main","node_request",request("current",newId),undefined,"request");
 await c.commit("s","main","tool_result",{toolCallId:"reused",callInstanceId:oldId},undefined,"late");
 await assert.rejects(c.commit("b","main","node_request",request("different","b"),undefined,"conflict"),/another unfinished/);
});

test("undeclared explicit callInstanceId releases its slot without clobbering latest, and empty toolCallId is rejected", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s", "o");
  store.setOwner("b", "o");
  const c = new StageCoordinator(store, "o");
  await c.commit("s", "main", "assistant_message", { content: [{ type: "toolCall", id: "t1", name: "node_exec" }] }, undefined, "asst-1");
  await c.commit("s", "main", "node_request", {
    toolCallId: "t1",
    node: "n",
    journalEpoch: "e",
    serializedBody: JSON.stringify({ commandId: "declared-cmd", streamId: "st", commandSeq: 1 }),
  }, undefined, "req-declared");

  await assert.rejects(
    c.commit("s", "main", "node_request", {
      toolCallId: "",
      node: "n",
      journalEpoch: "e",
      serializedBody: JSON.stringify({ commandId: "no-call", streamId: "st", commandSeq: 9 }),
    }, undefined, "req-empty-call"),
    /requires toolCallId/,
  );

  const orphanInst = '["call","orphan","t1"]';
  await c.commit("s", "main", "node_request", {
    toolCallId: "t1",
    callInstanceId: orphanInst,
    node: "n",
    journalEpoch: "e",
    serializedBody: JSON.stringify({ commandId: "orphan-cmd", streamId: "st", commandSeq: 2 }),
  }, undefined, "req-orphan");
  await assert.rejects(
    c.commit("b", "main", "node_request", {
      toolCallId: "other",
      node: "n",
      journalEpoch: "e",
      serializedBody: JSON.stringify({ commandId: "contend-2", streamId: "st", commandSeq: 2 }),
    }, undefined, "req-contend-2"),
    /another unfinished/,
  );

  await c.commit("s", "main", "tool_result", { toolCallId: "t1", callInstanceId: orphanInst }, undefined, "res-orphan");
  await c.commit("b", "main", "node_request", {
    toolCallId: "other",
    node: "n",
    journalEpoch: "e",
    serializedBody: JSON.stringify({ commandId: "reuse-2", streamId: "st", commandSeq: 2 }),
  }, undefined, "req-reuse-2");
  await assert.rejects(
    c.commit("b", "main", "node_request", {
      toolCallId: "other2",
      node: "n",
      journalEpoch: "e",
      serializedBody: JSON.stringify({ commandId: "contend-1", streamId: "st", commandSeq: 1 }),
    }, undefined, "req-contend-1"),
    /another unfinished/,
  );
  await c.commit("s", "main", "tool_result", { toolCallId: "t1" }, undefined, "res-declared");
  await c.commit("b", "main", "node_request", {
    toolCallId: "other2",
    node: "n",
    journalEpoch: "e",
    serializedBody: JSON.stringify({ commandId: "reuse-1", streamId: "st", commandSeq: 1 }),
  }, undefined, "req-reuse-1");
});

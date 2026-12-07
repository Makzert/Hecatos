import assert from "node:assert/strict";
import test from "node:test";
import { createCommandLanes, executionStreamId, MAX_IDLE_NODE_LANES } from "./command-lanes.ts";
import { NodeHttpError } from "./node-client.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";

const node = { name: "a", url: "http://localhost:1", token: "test" };
const ctx = (session = "session", seq?: number, streamId?: string) => ({
  sessionId: session,
  getBranch: () => seq === undefined ? [] : [{ message: { role: "toolResult", details: { executionStreamId: streamId ?? executionStreamId(node, session), commandSeq: seq } } }],
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("same-node work serializes across sessions while other nodes keep running", async () => {
  const lanes = createCommandLanes(); const gate = deferred(); const calls: string[] = [];
  const first = lanes.enqueueNode(node, async () => { calls.push("a1"); await gate.promise; calls.push("a1-done"); });
  const second = lanes.enqueueNode(node, async () => { calls.push("a2"); });
  await lanes.enqueueNode({ ...node, name: "b" }, async () => { calls.push("b"); });
  assert.deepEqual(calls, ["a1", "b"]);
  gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(calls, ["a1", "b", "a1-done", "a2"]);
});

test("confirmed unsent request reserves its original sequence for its session while isolating other sessions", async () => {
  const store = new MemoryStageStore(); store.setOwner("old-session", "leader");
  const coordinator = new StageCoordinator(store, "leader");
  await coordinator.commit("old-session", "main", "node_request", { node: "a", toolCallId: "old-tool", serializedBody: JSON.stringify({ commandId: "old-command", commandSeq: 8 }) });
  let nextSeq = 8;
  const lanes = createCommandLanes(async () => ({ nextSeq }));
  lanes.restoreConfirmed("old-session", await store.readStages("old-session", "main"));
  await assert.rejects(lanes.enqueueNodeCommand(node, ctx("old-session"), "same-session-new", async () => "must not run"), /operation old-command/);
  // An unrelated session has its own stream and is NOT blocked by old-session's reservation.
  const otherRes = await lanes.enqueueNodeCommand(node, ctx("new-session"), "new", async () => "ok");
  assert.equal(otherRes.meta.commandSeq, 8);
  assert.equal(otherRes.meta.executionStreamId, executionStreamId(node, "new-session"));
  nextSeq = 9;
  assert.equal((await lanes.enqueueNodeCommand(node, ctx("old-session"), "old-next", async () => "ok")).meta.commandSeq, 9);
});

test("one failed lane operation does not poison subsequent work", async () => {
  const lanes = createCommandLanes();
  const failed = lanes.enqueueNode(node, async () => { throw new Error("failed"); });
  const next = lanes.enqueueNode(node, async () => "next");
  await assert.rejects(failed, /failed/); assert.equal(await next, "next");
});

test("journal sequence is per-session stream, dedupe does not consume it", async () => {
  const seenStreams: string[] = [];
  const lanes = createCommandLanes(async (_node, path, body: any) => {
    assert.equal(path, "/command/head");
    seenStreams.push(body.streamId);
    return { nextSeq: 8 };
  });
  const first = await lanes.enqueueNodeCommand(node, ctx("first"), "one", async () => "ok");
  const duplicate = await lanes.enqueueNodeCommand(node, ctx("first"), "two", async () => ({ __hecatosDeduplicated: true }));
  const real = await lanes.enqueueNodeCommand(node, ctx("first"), "three", async () => "ok");
  const other = await lanes.enqueueNodeCommand(node, ctx("second"), "four", async () => "ok");
  assert.equal(first.meta.commandSeq, 8); assert.equal(first.meta.commandSessionId, "first");
  assert.equal(duplicate.meta.commandSeq, 9); assert.equal(real.meta.commandSeq, 9);
  assert.equal(real.meta.commandSessionId, "first");
  assert.equal(other.meta.commandSeq, 8); assert.equal(other.meta.commandSessionId, "second");
  assert.deepEqual(seenStreams, ["node:a:session:first", "node:a:session:second"]);
});

test("clearing lane cursors refetches journal head and respects branch fallback", async () => {
  let nextSeq = 8; let reads = 0;
  const lanes = createCommandLanes(async () => { reads++; return { nextSeq }; });
  const run = () => lanes.enqueueNodeCommand(node, ctx("same", 10), "one", async () => "ok");
  assert.equal((await run()).meta.commandSeq, 11);
  nextSeq = 20; lanes.clear();
  assert.equal((await run()).meta.commandSeq, 20); assert.equal(reads, 2);
});

for (const status of ["accepted", "running", "unknown"]) {
  test(`blocked ${status} journal prevents execution`, async () => {
    const lanes = createCommandLanes(async () => ({ nextSeq: 2, blockedBy: { status, commandId: "pending" } }));
    let executed = false;
    await assert.rejects(lanes.enqueueNodeCommand(node, ctx(), "new", async () => { executed = true; }), /blocked by command pending/);
    assert.equal(executed, false);
  });
}

test("409 fetches reconciliation history and invalidates the cached sequence", async () => {
  let heads = 0; let history = 0;
  const expectedStream = executionStreamId(node, "session");
  const lanes = createCommandLanes(async (_node, path, body: any) => {
    if (path === "/command/head") return { nextSeq: ++heads === 1 ? 1 : 5 };
    assert.equal(path, "/command/list"); assert.deepEqual(body, { streamId: expectedStream, fromSeq: 1, toSeq: 4 });
    history++; return { commands: ["existing"] };
  });
  await assert.rejects(lanes.enqueueNodeCommand(node, ctx(), "one", async (meta) => {
    throw new NodeHttpError("a", 409, { streamId: meta.executionStreamId, expectedSeq: 5, headSeq: 4 });
  }), /Hand history for reconciliation: \["existing"\]/);
  assert.equal((await lanes.enqueueNodeCommand(node, ctx(), "two", async () => "ok")).meta.commandSeq, 5);
  assert.equal(history, 1); assert.equal(heads, 2);
});

test("separate command services do not share pending queues or sequence cursors", async () => {
  const gate = deferred(); const first = createCommandLanes(async () => ({ nextSeq: 1 }));
  const second = createCommandLanes(async () => ({ nextSeq: 10 }));
  const blocked = first.enqueueNodeCommand(node, ctx(), "first", async () => { await gate.promise; });
  const result = await second.enqueueNodeCommand(node, ctx(), "second", async () => "ok");
  assert.equal(result.meta.commandSeq, 10); gate.resolve(); assert.equal((await blocked).meta.commandSeq, 1);
});

test("conflict diagnostics bound history and skip an empty stream", async () => {
  const expectedStream = executionStreamId(node, "session");
  for (const headSeq of [0, 500]) {
    let history = 0;
    const lanes = createCommandLanes(async (_node, path, body: any) => {
      if (path === "/command/head") return { nextSeq: 1 };
      history++; assert.equal(path, "/command/list");
      assert.deepEqual(body, { streamId: expectedStream, fromSeq: 451, toSeq: 500 });
      return { commands: [] };
    });
    await assert.rejects(lanes.enqueueNodeCommand(node, ctx(), "one", async (meta) => {
      throw new NodeHttpError("a", 409, { streamId: meta.executionStreamId, expectedSeq: headSeq + 1, headSeq });
    }));
    assert.equal(history, headSeq === 0 ? 0 : 1);
  }
});

// The ticket is created by the lane before the request can enter confirmation.
// A timeout must not make a delayed accepted request's slot available again on its stream.
test("uncertain confirmation keeps a tentative slot through same-activation rebuilds", async () => {
  const {currentCommandTicket}=await import("../brain/command-ticket.ts");
  const lanes=createCommandLanes(async()=>({nextSeq:1}));
  await assert.rejects(lanes.enqueueNodeCommand(node,ctx("A"),"A-command",async meta=>{
    const ticket=currentCommandTicket()!;
    ticket.propose("A-request",node.name,node.url,JSON.stringify({commandId:meta.commandId,streamId:meta.executionStreamId,commandSeq:meta.commandSeq}),"epoch");
    ticket.submit("A-request",10);
    throw Error("receipt delayed");
  }),/receipt delayed/);
  const blocked=()=>assert.rejects(lanes.enqueueNodeCommand(node,ctx("A"),"A-follow",async()=>assert.fail("A dispatched")),/operation A-command/);
  await blocked();
  // Unrelated session B is isolated on its own stream.
  assert.equal((await lanes.enqueueNodeCommand(node,ctx("B"),"B-command",async()=>"ok")).meta.commandSeq,1);
  lanes.clearSession("A");lanes.restoreConfirmed("A",[],{complete:true,head:10});await blocked();
  // A complete later branch cut excludes A's stage and fences its original CAS.
  lanes.restoreConfirmed("A",[],{complete:true,head:11});
  assert.equal((await lanes.enqueueNodeCommand(node,ctx("A"),"A-retry",async()=>"ok")).meta.commandSeq,1);
});

test("receipt installation converts the tentative slot into a durable claim",async()=>{
  const {currentCommandTicket}=await import("../brain/command-ticket.ts");
  const store=new MemoryStageStore();store.setOwner("A","leader");
  const coordinator=new StageCoordinator(store,"leader");const lanes=createCommandLanes(async()=>({nextSeq:1}));
  let stages:Awaited<ReturnType<typeof store.readStages>>=[];
  await assert.rejects(lanes.enqueueNodeCommand(node,ctx("A"),"native",async meta=>{
    const body=JSON.stringify({commandId:meta.commandId,streamId:meta.executionStreamId,commandSeq:meta.commandSeq});
    currentCommandTicket()!.propose("request",node.name,node.url,body,"epoch");currentCommandTicket()!.submit("request",0);
    await coordinator.commit("A","main","node_request",{toolCallId:"tool",node:node.name,targetUrl:node.url,serializedBody:body,journalEpoch:"epoch"},undefined,"request");
    stages=await store.readStages("A","main");lanes.restoreConfirmed("A",stages,{complete:true,head:stages.at(-1)!.receipt.head});
    throw Error("transport lost");
  }));
  await assert.rejects(lanes.enqueueNodeCommand(node,ctx("A"),"other",async()=>assert.fail()),/operation native/);
  // Independent session B is not blocked by A's durable claim.
  assert.equal((await lanes.enqueueNodeCommand(node,ctx("B"),"b-other",async()=>"ok")).meta.commandSeq,1);
  await coordinator.commit("A","main","tool_result",{toolCallId:"tool"},undefined,"done");
  lanes.restoreConfirmed("A",await store.readStages("A","main"),{complete:true,head:(await store.readHistory("A","main")).head});
  assert.equal((await lanes.enqueueNodeCommand(node,ctx("A"),"other",async()=>"ok")).meta.commandSeq,1);
});

test("receipt reconciliation retains the first submitted CAS even outside the original tool context",async()=>{
  const store=new MemoryStageStore();store.setOwner("A","owner");const c=new StageCoordinator(store,"owner");
  const readHistory=store.readHistory.bind(store),commit=store.commit.bind(store);
  let canRead=false;const heads:number[]=[];
  store.readHistory=async(...args)=>{if(!canRead)throw Error("read transport lost");return readHistory(...args);};
  store.commit=async(stage,head,owner)=>{
    if(stage.kind==="node_request"){heads.push(head);throw Error("proposal response unknown");}
    return commit(stage,head,owner);
  };
  const lanes=createCommandLanes(async()=>({nextSeq:1}));
  await assert.rejects(lanes.enqueueNodeCommand(node,ctx("A"),"native",async meta=>{
    await c.commit("A","main","node_request",{toolCallId:"call",node:node.name,targetUrl:node.url,journalEpoch:"epoch",serializedBody:JSON.stringify({commandId:meta.commandId,streamId:meta.executionStreamId,commandSeq:meta.commandSeq})},undefined,"request");
  }));
  canRead=true;await assert.rejects(c.retryUnresolved("request"));
  const other=new StageCoordinator(store,"owner");await other.commit("A","main","user_message",{text:"new cut"},undefined,"new-cut");
  await assert.rejects(c.retryUnresolved("request"));assert.deepEqual(heads,[0,0]);
  lanes.restoreConfirmed("A",await store.readStages("A","main"),{complete:true,head:1});
  assert.equal((await lanes.enqueueNodeCommand(node,ctx("A"),"new-native",async()=>"ok")).meta.commandSeq,1);
});

test("aborted queued work never reaches dispatch and does not poison the next task", async () => {
  const lanes = createCommandLanes(); const cfg = { name: "abort-node", url: "http://127.0.0.1", token: "t" };
  let release!: () => void; const first = lanes.enqueueNode(cfg, () => new Promise<void>(resolve => { release = resolve; }));
  await Promise.resolve(); const abort = new AbortController(); let ran = false;
  const canceled = lanes.enqueueNode(cfg, async () => { ran = true; }, abort.signal);
  abort.abort(); release(); await first; await assert.rejects(canceled, /abort/i); assert.equal(ran, false);
  assert.equal(await lanes.enqueueNode(cfg, async () => "next"), "next");
});

test("durable admission releases node lane before completion without regressing its sequence", async () => {
  const { currentCommandTicket } = await import("../brain/command-ticket.ts");
  const lanes = createCommandLanes(async () => ({ nextSeq: 1 }) as any, undefined, { maxParallelLanesPerSession: 1 });
  const entered = deferred(), admit = deferred(), finish = deferred(); let firstDone = false;
  const first = lanes.enqueueNodeCommand(node, ctx("same"), "first", async meta => {
    const ticket = currentCommandTicket()!; entered.resolve(); await admit.promise;
    ticket.admitted!(node.name, node.url, JSON.stringify({ commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq }));
    await finish.promise; firstDone = true; return {};
  });
  await entered.promise;
  const second = lanes.enqueueNodeCommand(node, ctx("same"), "second", async meta => meta.commandSeq);
  admit.resolve(); assert.equal((await second).value, 2); assert.equal(firstDone, false);
  finish.resolve(); await first;
  const third = await lanes.enqueueNodeCommand(node, ctx("same"), "third", async meta => meta.commandSeq);
  assert.equal(third.value, 3);
});

test("session-local queue preserves context completion while other sessions proceed", async () => {
  const lanes = createCommandLanes(); const entered = deferred(), finish = deferred(); const events: string[] = [];
  const first = lanes.enqueueSession(node, "shell", async () => { events.push("first"); entered.resolve(); await finish.promise; events.push("cwd-published"); });
  await entered.promise;
  const same = lanes.enqueueSession(node, "shell", async () => { events.push("same"); });
  const other = lanes.enqueueSession(node, "other-shell", async () => { events.push("other"); });
  await other; assert.deepEqual(events, ["first", "other"]);
  finish.resolve(); await Promise.all([first, same]); assert.deepEqual(events, ["first", "other", "cwd-published", "same"]);
});

test("two sessions run concurrently on the same node with distinct per-session streams", async () => {
  const lanes = createCommandLanes(async () => ({ nextSeq: 1 }));
  const aEntered = deferred(), bEntered = deferred(), gate = deferred();
  const seen: Array<{ who: string; streamId: string; seq: number }> = [];

  const pA = lanes.enqueueNodeCommand(node, ctx("runtime:mcp-exec:a"), "cmd-a", async (meta) => {
    seen.push({ who: "A", streamId: meta.executionStreamId, seq: meta.commandSeq });
    aEntered.resolve();
    await gate.promise;
    return "A";
  });
  const pB = lanes.enqueueNodeCommand(node, ctx("subagent:parent:call:0"), "cmd-b", async (meta) => {
    seen.push({ who: "B", streamId: meta.executionStreamId, seq: meta.commandSeq });
    bEntered.resolve();
    await gate.promise;
    return "B";
  });

  // Both must enter simultaneously before gate resolves (proving true cross-session parallelism).
  await Promise.all([aEntered.promise, bEntered.promise]);
  gate.resolve();
  await Promise.all([pA, pB]);

  assert.equal(seen.length, 2);
  assert.deepEqual(
    seen.map((s) => s.streamId).sort(),
    ["node:a:session:runtime:mcp-exec:a", "node:a:session:subagent:parent:call:0"],
  );
  assert.ok(seen.every((s) => s.seq === 1));
});

test("parallel calls within one session fan out across w0..w3, reuse w0 sequentially, and exclusive pins slot 0", async () => {
  const headCallsByStream = new Map<string, number>();
  const lanes = createCommandLanes(async (_cfg, path, body: any) => {
    assert.equal(path, "/command/head");
    headCallsByStream.set(body.streamId, (headCallsByStream.get(body.streamId) ?? 0) + 1);
    return { nextSeq: 1 };
  });

  const entered = [deferred(), deferred(), deferred(), deferred()];
  const release = deferred();
  const sessionId = "sess-fanout";

  const parallel = [0, 1, 2, 3].map((i) =>
    lanes.enqueueNodeCommand(node, ctx(sessionId), `cmd-${i}`, async (meta) => {
      entered[i].resolve();
      await release.promise;
      return meta.executionStreamId;
    }),
  );

  // All 4 must enter concurrently across w0..w3!
  await Promise.all(entered.map((d) => d.promise));
  release.resolve();
  const results = await Promise.all(parallel);
  assert.deepEqual(
    results.map((r) => r.value),
    [
      "node:a:session:sess-fanout",
      "node:a:session:sess-fanout:w1",
      "node:a:session:sess-fanout:w2",
      "node:a:session:sess-fanout:w3",
    ],
  );

  // Next sequential call reuses slot 0 (w0) with its cached nextSeq=2 (zero extra /command/head)!
  const seqCall = await lanes.enqueueNodeCommand(node, ctx(sessionId), "cmd-seq", async (meta) => meta);
  assert.equal(seqCall.value.executionStreamId, "node:a:session:sess-fanout");
  assert.equal(seqCall.value.commandSeq, 2);
  assert.equal(headCallsByStream.get("node:a:session:sess-fanout"), 1);

  // Exclusive call while slot 0 is busy MUST queue on slot 0 rather than spilling to w1.
  const hold0 = deferred();
  const entered0 = deferred();
  const order: string[] = [];
  const p0 = lanes.enqueueNodeCommand(node, ctx(sessionId), "cmd-hold0", async (meta) => {
    order.push(`hold0:${meta.executionStreamId}`);
    entered0.resolve();
    await hold0.promise;
    return meta.executionStreamId;
  });
  await entered0.promise;
  const pExcl = lanes.enqueueNodeCommand(
    node,
    ctx(sessionId),
    "cmd-excl",
    async (meta) => {
      order.push(`excl:${meta.executionStreamId}`);
      return meta.executionStreamId;
    },
    undefined,
    { exclusive: true },
  );
  await Promise.resolve();
  assert.deepEqual(order, ["hold0:node:a:session:sess-fanout"]);
  hold0.resolve();
  assert.equal((await p0).value, "node:a:session:sess-fanout");
  assert.equal((await pExcl).value, "node:a:session:sess-fanout");
  assert.deepEqual(order, ["hold0:node:a:session:sess-fanout", "excl:node:a:session:sess-fanout"]);
});

test("clearSession deletes idle lanes for colon-containing sessionIds, preserves active lanes, and evicts oldest idle lanes above cap", async () => {
  const headCounts = new Map<string, number>();
  const lanes = createCommandLanes(async (_cfg, _path, body: any) => {
    headCounts.set(body.streamId, (headCounts.get(body.streamId) ?? 0) + 1);
    return { nextSeq: 1 };
  });

  // 1. Colon-containing sessionId with 2 parallel lanes -> clearSession deletes idle lane, resets active lane cursor.
  const colonSid = "runtime:mcp-exec:n1";
  const w0Entered = deferred();
  const w0Release = deferred();
  const p0 = lanes.enqueueNodeCommand(node, ctx(colonSid), "c0", async (meta) => {
    w0Entered.resolve();
    await w0Release.promise;
    return meta;
  });
  await w0Entered.promise;
  const p1 = await lanes.enqueueNodeCommand(node, ctx(colonSid), "c1", async (meta) => meta);
  assert.equal(p1.value.executionStreamId, executionStreamId(node, colonSid, 1));
  assert.equal(headCounts.get(executionStreamId(node, colonSid, 1)), 1);

  // Clear while w0 is active and w1 is idle: w1 must be deleted (next use refetches /command/head),
  // while w0 stays active and finishes cleanly.
  lanes.clearSession(colonSid);
  w0Release.resolve();
  await p0;
  // Now clear again while both are idle -> w0 is deleted too, forcing fresh /command/head.
  lanes.clearSession(colonSid);
  await lanes.enqueueNodeCommand(node, ctx(colonSid), "c0-after", async () => "ok");
  assert.equal(headCounts.get(executionStreamId(node, colonSid, 0)), 2, "clearSession must delete idle lane for colon sessionId");

  // 2. Idle eviction when nodeLanes.size exceeds MAX_IDLE_NODE_LANES.
  const evictHeads = new Map<string, number>();
  const evictLanes = createCommandLanes(async (_cfg, _path, body: any) => {
    evictHeads.set(body.streamId, (evictHeads.get(body.streamId) ?? 0) + 1);
    return { nextSeq: 1 };
  });
  await evictLanes.enqueueNodeCommand(node, ctx("evict-0"), "e-0", async () => "ok");
  assert.equal(evictHeads.get(executionStreamId(node, "evict-0")), 1);
  for (let i = 1; i <= MAX_IDLE_NODE_LANES + 5; i++) {
    await evictLanes.enqueueNodeCommand(node, ctx(`evict-${i}`), `e-${i}`, async () => "ok");
  }
  // Oldest idle lane ("evict-0") was evicted -> must refetch /command/head.
  await evictLanes.enqueueNodeCommand(node, ctx("evict-0"), "e-0-again", async () => "ok");
  assert.equal(evictHeads.get(executionStreamId(node, "evict-0")), 2, "oldest idle lane must be evicted above MAX_IDLE_NODE_LANES");
  // Most recent idle lane ("evict-1029") is still cached -> no extra /command/head.
  const newestSid = `evict-${MAX_IDLE_NODE_LANES + 5}`;
  await evictLanes.enqueueNodeCommand(node, ctx(newestSid), "e-newest-again", async () => "ok");
  assert.equal(evictHeads.get(executionStreamId(node, newestSid)), 1, "recent idle lane must stay cached");
});

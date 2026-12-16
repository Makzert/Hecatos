import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type JsonObject, type Model } from "@earendil-works/pi-ai";
import { InMemoryBranchManager } from "./committed-projection.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { ManagedBrainHost } from "./host.ts";
import { HttpStageStore, type HostActivationRequest, type HostActivation, type BrainLeadership, type BrainRecoveryView, type BrainSessionInfo } from "./http-stage-store.ts";
import { assertManagedExecution, sessionIsRecovering, withToolStageContext } from "./managed-runtime.ts";
import { getOriginalRecoveryCalls, recoveryOperations, assertRecoveryActionAllowed } from "./recovery-actions.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore, StageCommitUnavailableError, stageHash, type CommittedStage, type Stage, type StageReceipt } from "./stage-store.ts";

const model: Model<any> = {
  id: "host-recovery", name: "Host Recovery", api: "openai-completions", provider: "host-recovery",
  baseUrl: "https://invalid.local", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000,
};
type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type ModelContext = { messages: any[]; systemPrompt?: string };

/** Faults live at the StageStore boundary; the normal reducer and Pi SDK still run. */
class HostTestStore extends HttpStageStore {
  readonly backend = new MemoryStageStore();
  readonly info: BrainLeadership = {
    clusterId: `host-recovery-${randomUUID()}`, replicaId: "replica-1", role: "leader", ownerToken: "term-1",
    leaderUrl: "http://127.0.0.1:1", index: 1, term: 1, appliedIndex: 1, protocolVersion: 2, capabilities: ["host-activation-v1"],
  };
  leadershipAvailable = true;
  lostStageId?: string;
  private blockedStageId?: string;
  private loseReceipt?: (stage: Stage) => boolean;
  private readonly configurations = new Map<string, Record<string, any>>();

  constructor() { super({ baseUrl: "http://127.0.0.1:1" }); }
  get receiptBlocked(): boolean { return this.blockedStageId !== undefined; }
  loseNextReceipt(predicate: (stage: Stage) => boolean): void { this.loseReceipt = predicate; }
  restoreReceipts(): void { this.blockedStageId = undefined; }

  override async leadership(): Promise<BrainLeadership> {
    if (!this.leadershipAvailable) throw new Error("temporary leadership transport outage");
    return structuredClone(this.info);
  }
  override async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const current = this.info.activation;
    if (current && !current.retired && current.hostInstanceId !== request.hostInstanceId && request.expectedActivationIndex !== current.activationIndex) throw new Error("another Host is active");
    if (current?.hostInstanceId === request.hostInstanceId && !current.retired) return { ...current, ownerToken: this.info.ownerToken };
    const { bindNonce: _bindNonce, ...binding } = request;
    this.info.activation = { ...binding, activationIndex: (current?.activationIndex ?? 0) + 1 };
    return { ...this.info.activation, ownerToken: this.info.ownerToken };
  }
  override async retireHost(token: string): Promise<void> { if (this.info.activation && token === this.info.ownerToken) this.info.activation.retired = true; }
  override async listSessions(): Promise<BrainSessionInfo[]> {
    return [...this.configurations].map(([sessionId, config]) => ({ sessionId, branchId: "main", config: structuredClone(config) }));
  }
  override async createSession(sessionId: string, config: Record<string, any>, ownerToken: string): Promise<BrainSessionInfo> {
    assert.equal(ownerToken, this.info.ownerToken);
    this.configurations.set(sessionId, structuredClone(config));
    this.backend.setOwner(sessionId, ownerToken);
    return { sessionId, branchId: "main", config: structuredClone(config) };
  }
  override async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    const stages = await this.backend.readStages(sessionId, "main");
    const initial = this.configurations.get(sessionId);
    if (!initial) throw new Error("unknown session");
    let config: Record<string, any> = initial;
    for (const { stage } of stages) {
      const payload = stage.payload as any;
      if (stage.kind === "context_change" && payload?.action === "set_config") config = payload.config;
    }
    return {
      sessionId, branchId: "main", config: structuredClone(config), stages,
      history: await this.backend.readHistory(sessionId, "main"), queue: await this.backend.readQueue(sessionId, "main"),
      index: stages.at(-1)?.receipt.index ?? 0, leadership: await this.leadership(),
    };
  }
  override async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
    if (stage.stageId === this.blockedStageId) throw new Error("accepted stage receipt is still unavailable");
    const receipt = await this.backend.commit(stage, expectedHead, ownerToken);
    const payload = stage.payload as any;
    if (stage.kind === "context_change" && payload?.action === "set_config" && payload.config && typeof payload.config === "object") {
      this.configurations.set(stage.sessionId, structuredClone(payload.config));
    } else if (stage.kind === "context_change" && (payload?.action === "set_model" || payload?.action === "cycle_model")) {
      const current = structuredClone(this.configurations.get(stage.sessionId) ?? {});
      current.model = structuredClone(payload.model);
      if (payload.thinkingLevel !== undefined) current.thinkingLevel = payload.thinkingLevel;
      this.configurations.set(stage.sessionId, current);
    }
    if (this.loseReceipt?.(stage)) {
      this.loseReceipt = undefined;
      this.blockedStageId = this.lostStageId = stage.stageId;
      throw new Error("accepted stage ACK was lost");
    }
    return receipt;
  }
  override async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    if (stageId === this.blockedStageId) throw new Error("accepted stage lookup is temporarily unavailable");
    return this.backend.get(stageId, ownerToken);
  }
  override readHistory(sessionId: string, branchId: string) { return this.backend.readHistory(sessionId, branchId); }
  override readStages(sessionId: string, branchId: string) { return this.backend.readStages(sessionId, branchId); }
  override readQueue(sessionId: string, branchId: string) { return this.backend.readQueue(sessionId, branchId); }
}

async function until(condition: () => boolean | Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${description}`);
}

function answer(toolCall?: ToolCall) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const message: AssistantMessage = {
      role: "assistant", content: toolCall ? [{ type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: toolCall.arguments as JsonObject }] : [{ type: "text", text: "confirmed answer" }],
      api: model.api, provider: model.provider, model: model.id, stopReason: toolCall ? "toolUse" : "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
  });
  return stream;
}

async function harness(choose?: (context: ModelContext, turn: number) => ToolCall | undefined) {
  const directory = await mkdtemp(join(tmpdir(), "hecatos-host-recovery-sdk-"));
  const store = new HostTestStore();
  const contexts: ModelContext[] = [];
  const errors: unknown[] = [];
  const models = createStubLlmProvider([model], () => answer());
  const host = new ManagedBrainHost({ store, cwd: directory, agentDir: directory, llmProvider: models,
    onError: (error) => { errors.push(error); }, configureSession: (session) => {
      session.agent.streamFunction = (_model, context) => {
        const snapshot = JSON.parse(JSON.stringify(context)) as ModelContext;
        contexts.push(snapshot);
        return answer(choose?.(snapshot, contexts.length));
      };
    } });
  return {
    host, store, directory, contexts, errors, models,
    close: async () => { await host.stop(); await rm(directory, { recursive: true, force: true }); },
  };
}

test("Host restores a confirmed history without replaying its prefixes repeatedly", { timeout: 10000 }, async (t) => {
  const h = await harness();
  const id = `batch-restore-${randomUUID()}`;
  try {
    await h.store.createSession(id, { cwd: h.directory, model, tools: [], systemPrompt: "" }, h.store.info.ownerToken!);
    const coordinator = new StageCoordinator(h.store, h.store.info.ownerToken!);
    for (let i = 0; i < 32; i++) {
      const message = { role: "user", content: `restored-input-${i}`, timestamp: i };
      await coordinator.commit(id, "main", "user_message", message, message, `history-${i}`);
    }
    // An already settled history should not start a model while it is restored.
    const boundary = { role: "custom", customType: "checkpoint", content: "settled", display: false, timestamp: 33 };
    await coordinator.commit(id, "main", "external_event", boundary, boundary, "settled-boundary");
    const append = t.mock.method(InMemoryBranchManager.prototype, "appendMessage");
    await h.host.start();
    const restored = h.host.sessions.get(id)!;
    assert.equal(restored.projection.history.length, 33);
    const inputs = append.mock.calls.filter(call => String((call.arguments[0] as any)?.content).startsWith("restored-input-"));
    // Extension binding can rebuild the cache again when restoring settings.
    // Its bounded passes must not replay every growing history prefix.
    assert.ok(inputs.length <= 32 * 4, `restoration appended ${inputs.length} inputs for a 32-message history`);
    assert.equal(h.contexts.length, 0);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("Host.resume processes an accepted follow-up take before any takeover or error message", { timeout: 10000 }, async () => {
  const h = await harness();
  try {
    await h.host.start();
    const id = await h.host.createSession({ model, tools: [], systemPrompt: "" });
    const hosted = h.host.sessions.get(id)!;
    h.store.loseNextReceipt((stage) => stage.kind === "queue_take" && (stage.payload as any)?.lane === "followUp");
    await h.host.admit(id, "original follow-up input", "follow-up-admission", 100, "followUp");
    await until(() => h.store.receiptBlocked && h.errors.length > 0 && !hosted.session.isStreaming, "unknown queue-take receipt");

    assert.equal(h.contexts.length, 0);
    assert.equal((await h.store.readQueue(id, "main")).followUp.length, 0, "the accepted take has already removed the input");
    assert.deepEqual((await h.store.readHistory(id, "main")).entries.map((message: any) => message.role), ["user"]);
    h.store.restoreReceipts();
    await h.host.resume(id);
    await until(() => h.contexts.length === 1 && !hosted.session.isStreaming, "resumed original input");

    const received = h.contexts[0].messages;
    assert.equal(received.filter((message) => JSON.stringify(message.content).includes("original follow-up input")).length, 1);
    assert.doesNotMatch(JSON.stringify(received), /brain-takeover|继续接替|awaits confirmation/);
    const history = await h.store.readHistory(id, "main");
    assert.deepEqual(history.entries.map((message: any) => message.role), ["user", "assistant"]);
    assert.equal((history.entries.at(-1) as AssistantMessage).stopReason, "stop");
    assert.equal((await h.store.readStages(id, "main")).filter(({ stage }) => stage.kind === "queue_take").length, 1);
    assert.equal(hosted.projection.manager.getBranch().filter((entry) => entry.type === "message").length, 2);
    assert.ok(h.errors.every((error) => error instanceof StageCommitUnavailableError), "only the injected confirmation outage should surface");
  } finally { await h.close(); }
});

test("reconciling a recovered result clears only the original takeover obligation and enables new work", { timeout: 15000 }, async () => {
  const ordinaryInput = "ordinary business after recovery";
  const h = await harness((context, turn) => {
    if (turn === 1) return { id: "observe-original", name: "node_status", arguments: { operationRef: "original-request" } };
    if (turn === 2) return { id: "adopt-original", name: "node_write", arguments: { recovery: { operationRef: "original-request", action: "adopt" } } };
    const hasOrdinaryInput = context.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes(ordinaryInput));
    const freshResult = context.messages.some((message) => message.role === "toolResult" && message.toolCallId === "fresh-write");
    return hasOrdinaryInput && !freshResult ? { id: "fresh-write", name: "node_write", arguments: { node: "recovery-node", path: "/fresh", content: "fresh" } } : undefined;
  });
  const oldNodeConfig = process.env.PI_NODES_CONFIG;
  const writes: Array<Record<string, unknown>> = [];
  const paths: string[] = [];
  let nextSeq = 2;
  const node = createServer(async (request, response) => {
    paths.push(request.url!);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    let value: unknown;
    if (request.url === "/health") value = { journalEpoch: "epoch-original", capabilities: [
      "journal-epoch-v1", "persistent-results-v1", "command-journal-v1", "acl-preserve-v1", "xattr-preserve-v1",
    ] };
    else if (request.url === "/command/head") value = { nextSeq, lastSeq: nextSeq - 1, journalEpoch: "epoch-original" };
    else if (request.url === "/command/status") value = { status: "succeeded", commandId: "original-write", journalEpoch: "epoch-original",
      result: JSON.stringify({ path: "/original", bytes: 8, status: "succeeded" }) };
    else if (request.url === "/write") {
      writes.push(body); nextSeq = body.commandSeq + 1;
      value = { path: body.path, bytes: Buffer.byteLength(body.content), status: "succeeded", commandId: body.commandId,
        resultRef: { id: "fresh-result" }, resultMode: "inline", resultState: "ready", captureComplete: true };
    } else { response.statusCode = 500; value = { error: `unexpected route ${request.url}` }; }
    response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value));
  });
  try {
    node.listen(0, "127.0.0.1"); await once(node, "listening");
    const nodeUrl = `http://127.0.0.1:${(node.address() as { port: number }).port}`;
    const configPath = join(h.directory, "nodes.json");
    await writeFile(configPath, JSON.stringify({ nodes: [{ name: "recovery-node", url: nodeUrl, token: "test-node-token" }] }));
    process.env.PI_NODES_CONFIG = configPath;
    const id = randomUUID();
    await h.store.createSession(id, { cwd: h.directory, model, tools: ["node_status", "node_write"], systemPrompt: "",
      sdkVersion: "0.84.2", protocolVersion: 1 }, h.store.info.ownerToken!);
    const coordinator = new StageCoordinator(h.store, h.store.info.ownerToken!);
    const original = { role: "assistant", content: [{ type: "toolCall", id: "original-write", name: "node_write",
      arguments: { node: "recovery-node", path: "/original", content: "original" } }],
      api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 100 };
    await coordinator.commit(id, "main", "assistant_message", original, original, "original-assistant");
    await coordinator.commit(id, "main", "tool_call", { toolCallId: "original-write", toolName: "node_write", input: original.content[0].arguments }, undefined, "original-call");
    await coordinator.commit(id, "main", "node_request", { toolCallId: "original-write", node: "recovery-node", targetUrl: nodeUrl,
      pathname: "/write", method: "POST", journalEpoch: "epoch-original", serializedBody: JSON.stringify({
        commandId: "original-write", commandSessionId: id, streamId: "node:recovery-node", commandSeq: 1, path: "/original", content: "original",
      }) }, undefined, "original-request");
    h.store.loseNextReceipt((stage) => stage.kind === "tool_result" && (stage.payload as any)?.toolCallId === "original-write");

    await h.host.start();
    const hosted = h.host.sessions.get(id)!;
    await until(() => h.store.receiptBlocked && h.errors.length > 0 && !hosted.session.isStreaming, "unknown recovered-result receipt");
    assert.equal(sessionIsRecovering(id), true);
    assert.deepEqual([...getOriginalRecoveryCalls(id)], [JSON.stringify(["call", "original-assistant", "original-write"])]);
    assert.equal(writes.length, 0, "observing and adopting must not repeat the original write");
    assert.ok(paths.includes("/command/status"));
    h.store.restoreReceipts();
    await h.host.resume(id);
    await until(() => h.contexts.length >= 3 && !hosted.session.isStreaming, "reconciled recovery turn");

    assert.equal(sessionIsRecovering(id), false, "the confirmed original result must clear recovering even though the recovery RPC lost its return");
    const reconciled = await h.store.readStages(id, "main");
    assert.deepEqual(recoveryOperations(reconciled, id), [], "the lost recovery RPC receipt must not become another not-dispatched operation");
    const accepted = reconciled.find(({ stage }) => stage.kind === "tool_result" && (stage.payload as any)?.toolCallId === "original-write")!;
    const controlReceipts = reconciled.filter(({ stage }) => stage.kind === "tool_result" && (stage.payload as any)?.toolCallId === "adopt-original");
    assert.equal(controlReceipts.length, 1);
    const controlResult = controlReceipts[0].stage.payload as any;
    assert.deepEqual(JSON.parse(controlResult.content[0].text), { status: "original_result_confirmed", operationRef: "original-request", resultStageId: accepted.stage.stageId });
    assert.equal(controlResult.details.recoveredReceipt, true);
    assert.doesNotMatch(JSON.stringify(h.contexts[2].messages), /not_dispatched/);
    const configured = await h.host.configure(id, { systemPrompt: "recovery completed", tools: ["node_status", "node_write"] });
    assert.equal(configured.systemPrompt, "recovery completed");
    await h.host.admit(id, ordinaryInput, "ordinary-admission", 200);
    await until(() => writes.length === 1 && !hosted.session.isStreaming, "ordinary business after reconciliation");
    const request = (await h.store.readStages(id,"main")).find(({stage}) => stage.kind === "node_request" && (stage.payload as any).toolCallId === "fresh-write")!;
    assert.equal(writes[0].commandId, JSON.parse((request.stage.payload as any).serializedBody).commandId);
    assert.notEqual(writes[0].commandId, "fresh-write");
    assert.equal(writes[0].commandSeq, 2);
    assert.equal((await h.store.readStages(id, "main")).filter(({ stage }) => stage.kind === "tool_result" && (stage.payload as any)?.toolCallId === "original-write").length, 1);
    assert.ok(h.errors.every((error) => error instanceof StageCommitUnavailableError), "recovery must not fabricate a tool or assistant failure");
  } finally {
    await h.close();
    node.closeAllConnections(); await new Promise<void>((resolve) => node.close(() => resolve()));
    if (oldNodeConfig === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = oldNodeConfig;
  }
});

test("same-token host restoration permanently rejects both direct and nested old tool contexts", { timeout: 10000 }, async () => {
  const h = await harness();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  try {
    await h.host.start();
    const id = await h.host.createSession({ model, tools: [], systemPrompt: "" });
    const originalHost = h.host.sessions.get(id)!;
    const token = h.host.runtime.ownerToken;
    let dispatched = 0;
    const direct = withToolStageContext(id, "old-direct", async () => { await waiting; assertManagedExecution(); dispatched++; });
    const nested = withToolStageContext(id, "old-parent", async () => {
      await waiting;
      return withToolStageContext(id, "old-child", async () => { assertManagedExecution(); dispatched++; });
    });
    const checks = [direct, nested].map((attempt) => assert.rejects(attempt, StageCommitUnavailableError));

    h.store.leadershipAvailable = false;
    for (let i = 0; i < 3; i++) await h.host.runtime.check();
    await until(() => !h.host.sessions.has(id), "old activation retirement");
    h.store.leadershipAvailable = true;
    await h.host.runtime.check();
    await until(() => h.host.runtime.executable && h.host.sessions.has(id) && h.host.sessions.get(id) !== originalHost, "same-token restoration");
    assert.equal(h.host.runtime.ownerToken, token);
    await withToolStageContext(id, "new-activation", async () => { assertManagedExecution(); });
    release();
    await Promise.all(checks);
    assert.equal(dispatched, 0, "no old continuation may borrow the restored host's execution capability");
    assert.equal(h.contexts.length, 0);
    assert.deepEqual(h.errors, []);
  } finally { release(); await h.close(); }
});


test("model dispatch rechecks its captured activation after asynchronous authentication", { timeout: 10000 }, async () => {
  const h=await harness();let release!:()=>void;
  const pending=new Promise<void>((resolve)=>{release=resolve;});let authenticating=false;
  try {
    await h.host.start(); const id=await h.host.createSession({ model, tools: [], systemPrompt: "" });
    (h.host.sessions.get(id)!.session.agent as any).getApiKey=async()=>{authenticating=true;await pending;return "test-key";};
    await h.host.admit(id,"guarded generation","dispatch-guard",100);
    await until(()=>authenticating,"provider authentication wait");
    h.host.sessions.get(id)!.retire();release();
    await until(()=>h.errors.length>0,"retired dispatch failure");
    assert.equal(h.contexts.length,0,"provider must not start after its captured execution was retired");
    assert.ok((await h.store.readStages(id,"main")).some(({stage})=>stage.kind==="generation_context"));
  }finally{release();await h.close();}
});


for (const failure of ["listing", "recovery"] as const) test(`same-term Host preparation retries a temporary ${failure} failure`, { timeout: 10000 }, async () => {
 const h=await harness();
 try{
  await h.host.start();const id=await h.host.createSession({model,tools:[],systemPrompt:""});const old=h.host.sessions.get(id);const token=h.host.runtime.ownerToken;
  h.store.leadershipAvailable=false;for(let i=0;i<3;i++)await h.host.runtime.check();await until(()=>!h.host.sessions.has(id),"old session retirement");
  let fail=true;
  if(failure==="listing"){
   const original=h.store.listSessions.bind(h.store);h.store.listSessions=async()=>{if(fail){fail=false;throw new Error("temporary listing failure");}return original();};
  }else{
   const original=h.store.recoveryView.bind(h.store);h.store.recoveryView=async(session)=>{if(fail){fail=false;throw new Error("temporary recovery failure");}return original(session);};
  }
  h.store.leadershipAvailable=true;await h.host.runtime.check();
  await until(()=>h.host.runtime.executable&&h.host.sessions.has(id)&&h.host.sessions.get(id)!==old,"same-term retry readiness");
  assert.equal(h.host.runtime.ownerToken,token);assert.equal(h.host.runtime.leadership?.term,1);assert.ok(h.errors.some(error=>String(error).includes(`temporary ${failure}`)));
 }finally{await h.close();}
});


test("an idle recovering model consumes steer without waiting for another event while followUp stays queued", { timeout: 10000 }, async () => {
 const h=await harness();
 try{
  const id=randomUUID();await h.store.createSession(id,{cwd:h.directory,model,tools:[],sdkVersion:"0.84.2",protocolVersion:1},h.store.info.ownerToken!);
  const coordinator=new StageCoordinator(h.store,h.store.info.ownerToken!);
  const pending={role:"assistant",content:[{type:"toolCall",id:"idle-original",name:"node_exec",arguments:{node:"n",command:"original"}}],api:model.api,provider:model.provider,model:model.id,stopReason:"toolUse",timestamp:10};
  await coordinator.commit(id,"main","assistant_message",pending,pending,"idle-assistant");
  await coordinator.commit(id,"main","tool_call",{toolCallId:"idle-original",toolName:"node_exec",input:pending.content[0].arguments},undefined,"idle-call");
  await h.host.start();await until(()=>h.contexts.length===1&&h.host.sessions.get(id)?.session.isIdle===true,"idle recovery model");
  assert.equal(sessionIsRecovering(id),true);
  await h.host.admit(id,"ordinary queued follow-up","idle-follow",20,"followUp");
  await h.host.admit(id,"please inspect the original operation","idle-steer",21,"steer");
  await until(()=>h.contexts.length===2&&h.host.sessions.get(id)?.session.isIdle===true,"steer reached recovery model");
  assert.match(JSON.stringify(h.contexts[1]),/please inspect the original operation/);
  const queue=await h.store.readQueue(id,"main");assert.equal(queue.steer.length,0);assert.equal(queue.followUp.length,1);assert.equal(sessionIsRecovering(id),true);
  await assert.rejects(withToolStageContext(id,"new-business",async()=>assertRecoveryActionAllowed("execute")),/recovering/);
 }finally{await h.close();}
});

test("a late confirmed fact rejects stale model context and rebuilds from the actual branch", {timeout:10000}, async()=>{
 const h=await harness();let inject=true;
 try{
  await h.host.start();const id=await h.host.createSession({model,tools:[],systemPrompt:""});
  const original=h.store.commit.bind(h.store);
  h.store.commit=async(stage,head,owner)=>{
   if(inject&&stage.kind==="generation_context"){
    inject=false;const message={role:"user",content:"late confirmed fact",timestamp:100};
    const coordinator=new StageCoordinator(h.store,owner);
    await coordinator.commit(id,"main","user_message",message,message,"late-fact");
   }
   return original(stage,head,owner);
  };
  await h.host.admit(id,"initial input","initial-admission",10);
  await until(()=>h.contexts.length===1&&h.host.sessions.get(id)?.session.isIdle===true,"fresh context after CAS conflict");
  assert.match(JSON.stringify(h.contexts[0]),/late confirmed fact/);
  assert.ok(h.errors.some(error=>String(error).includes("confirmed branch head changed")));
 }finally{await h.close();}
});

for (const kind of ["queue_take", "queued_input"] as const) test(`same-activation ${kind} receipt loss resumes automatically with normal applied delivery`, async () => {
  const h = await harness();
  h.store.info.capabilities!.push("applied-stream-v1");
  h.store.applied = async function* (after, signal) {
    let cursor = after;
    if (!cursor) yield {type:"snapshot",index:0,sessions:[]};
    while (!signal?.aborted) {
      for (const session of await this.listSessions()) for (const item of await this.backend.readStages(session.sessionId,"main")) {
        if (item.receipt.index > cursor) {cursor=item.receipt.index;yield {type:"stage",index:cursor,stage:item.stage,receipt:item.receipt};}
      }
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  };
  try {
    await h.host.start();const id=await h.host.createSession({model,tools:[],systemPrompt:""});
    h.store.loseNextReceipt(stage=>stage.kind===kind);
    const admission=h.host.admit(id,"accepted once","receipt-input",100);
    if(kind==="queued_input")await assert.rejects(admission,StageCommitUnavailableError);else await admission;
    await until(()=>h.store.receiptBlocked,"unknown receipt");
    h.store.restoreReceipts();
    await until(()=>h.contexts.length===1 && !h.host.sessions.get(id)!.session.isStreaming,"automatic original queue continuation");
    assert.equal(h.host.runtime.executable,true);
    const history=(await h.store.readHistory(id,"main")).entries as any[];
    assert.equal(history.filter(message=>message.role==="user").length,1);
    await h.host.admit(id,"second input","receipt-input-2",200);
    await until(()=>h.contexts.length===2,"unblocked admission");
  } finally {await h.close();}
});


test("a delayed accepted request receipt fences its own session journal slot while another session runs independently",{timeout:15000},async()=>{
 const h=await harness((_context,turn)=>turn<=2?{id:turn===1?"first":"second",name:"node_exec",arguments:{node:"receipt-node",sessionId:"native",command:turn===1?"A":"B"}}:undefined);
 const oldFetch=globalThis.fetch,oldConfig=process.env.PI_NODES_CONFIG;const requests:any[]=[];
 process.env.PI_NODES_CONFIG=join(h.directory,"nodes.json");
 await writeFile(process.env.PI_NODES_CONFIG,JSON.stringify({nodes:[{name:"receipt-node",url:"http://localhost:1",token:"test"}]}));
 globalThis.fetch=async(input,init)=>{
  const path=new URL(String(input)).pathname;
  if(path==="/health")return Response.json({journalEpoch:"db",capabilities:["journal-epoch-v1","persistent-results-v1","command-journal-v1"]});
  if(path==="/command/head")return Response.json({nextSeq:1,journalEpoch:"db"});
  if(path==="/session/exec"){requests.push(JSON.parse(String(init?.body)));return Response.json({status:"succeeded",stdout:"executed",exitCode:0});}
  throw Error("unexpected "+path);
 };
 try {
  await h.host.start();
  const a=await h.host.createSession({model,tools:["node_exec"],systemPrompt:""});
  const b=await h.host.createSession({model,tools:["node_exec"],systemPrompt:""});
  h.store.loseNextReceipt(stage=>stage.sessionId===a&&stage.kind==="node_request");
  await h.host.admit(a,"A","input-A",100);
  await until(()=>h.store.receiptBlocked&&!h.host.sessions.get(a)!.session.isStreaming,"A unknown confirmation");
  const aRequest=(await h.store.readStages(a,"main")).find(item=>item.stage.kind==="node_request")!;
  assert.ok(aRequest);assert.equal(requests.length,0);
  const aBody=JSON.parse(String((aRequest.stage.payload as any).serializedBody));
  assert.equal(aBody.streamId,`node:receipt-node:session:${a}`);
  // Independent session B uses its own per-session stream and is NOT bricked by A's delayed receipt.
  await h.host.admit(b,"B","input-B",101);
  await until(()=>h.contexts.length>=2&&h.host.sessions.get(b)!.session.isIdle,"B completed on its own stream");
  assert.equal(requests.length,1);
  assert.equal(requests[0].streamId,`node:receipt-node:session:${b}`);
  // A's delayed accepted receipt still fences A's journal slot in Raft: a different commandId cannot reuse (aBody.streamId, seq=1).
  const bHead=(await h.store.readHistory(b,"main")).head;
  const owner=h.host.runtime.ownerToken!;
  const stealPayload={toolCallId:"steal",node:"receipt-node",targetUrl:"http://localhost:1",journalEpoch:"db",serializedBody:JSON.stringify({commandId:"steal-cmd",streamId:aBody.streamId,commandSeq:1})};
  const stealStage:Stage={schemaVersion:1,stageId:`${b}:steal-a-slot`,sessionId:b,branchId:"main",kind:"node_request",contentHash:"",payload:stealPayload};
  stealStage.contentHash=stageHash(stealStage);
  await assert.rejects(
    h.store.commit(stealStage,bHead,owner),
    /unfinished confirmed operation|command sequence/i,
  );
  // Receipt recovery only installs original facts; it never dispatches A itself.
  h.store.restoreReceipts();await h.host.resume(a);
  await until(()=>h.host.sessions.get(a)!.session.isIdle,"original confirmation restored");
  assert.equal(requests.length,1);
  assert.ok(recoveryOperations(await h.store.readStages(a,"main"),a).some(op=>op.operationRef===aRequest.stage.stageId));
 } finally {await h.close();globalThis.fetch=oldFetch;if(oldConfig===undefined)delete process.env.PI_NODES_CONFIG;else process.env.PI_NODES_CONFIG=oldConfig;}
});

test("runtime snapshots use a per-session clock shared with events at unchanged branch head",async()=>{
 const h=await harness();
 try {
  await h.host.start();const id=await h.host.createSession({model,tools:[],systemPrompt:""});
  const first=h.host.captureState(id);const second=h.host.captureState(id);
  assert.equal(first.viewStamp.branchHead,second.viewStamp.branchHead);
  assert.ok(second.viewStamp.runtimeSeq>first.viewStamp.runtimeSeq);
  assert.equal(first.viewStamp.activationId,h.host.runtime.activationId);
  assert.throws(()=>h.host.captureState(id,first.index+1),/projection changed/);
  await h.host.admit(id,"clock test","clock-input",100);
  await until(()=>h.contexts.length===1&&h.host.sessions.get(id)!.session.isIdle,"clock turn");
  const last=h.host.captureState(id);assert.ok(last.viewStamp.runtimeSeq>second.viewStamp.runtimeSeq);
  assert.equal(last.viewStamp.branchHead,(await h.store.readHistory(id,"main")).head);
 } finally {await h.close();}
});

test("default managed main sessions deliver Hecatos context in the model systemPrompt",async()=>{
 const h=await harness();
 try {
  await h.host.start();
  const id=await h.host.createSession({model});
  await h.host.admit(id,"hello managed hecatos","hecatos-ctx-input",100);
  await until(()=>h.contexts.length===1&&h.host.sessions.get(id)!.session.isIdle,"hecatos context turn");
  const deliveredPrompt=String(h.contexts[0]?.systemPrompt??"");
  assert.match(deliveredPrompt,/## Hecatos identity and remote-work rules/);
  assert.match(deliveredPrompt,/session_wait/);
 } finally {await h.close();}
});

test("takeover failure on non-infrastructure error still activates session and drains queued user steer", { timeout: 10000 }, async () => {
 let turnCount = 0;
 const h = await harness((_context, turn) => {
  turnCount = turn;
  if (turn === 1) {
   throw new Error("synthetic non-infrastructure takeover failure");
  }
  return undefined;
 });
 try {
  const id = randomUUID();
  await h.store.createSession(id, { cwd: h.directory, model, tools: [], sdkVersion: "0.84.2", protocolVersion: 1 }, h.store.info.ownerToken!);
  const coordinator = new StageCoordinator(h.store, h.store.info.ownerToken!);
  const pending = { role: "assistant", content: [{ type: "toolCall", id: "tk-orig", name: "node_exec", arguments: { node: "n", command: "shipit" } }], api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 10 };
  await coordinator.commit(id, "main", "assistant_message", pending, pending, "tk-assistant");
  await coordinator.commit(id, "main", "tool_call", { toolCallId: "tk-orig", toolName: "node_exec", input: pending.content[0].arguments }, undefined, "tk-call");

  await h.host.start();
  await until(() => turnCount >= 1 && h.host.sessions.get(id)?.session.isIdle === true && !h.host.sessions.get(id)?.activating, "takeover settled");
  await h.host.admit(id, "please continue after takeover error", "tk-steer-1", 20, "steer");
  await until(() => turnCount >= 2 && h.host.sessions.get(id)?.session.isIdle === true, "steer drained after takeover failure");
  const queue = await h.store.readQueue(id, "main");
  assert.equal(queue.steer.length, 0, "user steer message must be consumed instead of permanently deadlocked");
 } finally {
  await h.close();
 }
});

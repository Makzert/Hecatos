import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { ManagedBrainHost } from "./host.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { HttpStageStore, type HostActivationRequest, type HostActivation, type BrainLeadership, type BrainRecoveryView, type BrainSessionInfo } from "./http-stage-store.ts";
import { MemoryStageStore, type Stage } from "./stage-store.ts";
import { recoveryOperations } from "./recovery-actions.ts";

const model: Model<any> = { id: "node-outcome", name: "Node Outcome", api: "openai-completions", provider: "node-outcome",
  baseUrl: "https://invalid.local", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 };

/** Real stage semantics, with only the host's cluster/session catalog supplied locally. */
class MemoryHostStore extends HttpStageStore {
  readonly backend = new MemoryStageStore();
  private readonly catalog = new Map<string, BrainSessionInfo>();
  readonly info: BrainLeadership = { clusterId: `node-outcome-${randomUUID()}`, replicaId: "replica", role: "leader", ownerToken: "term-1", index: 1, term: 1, appliedIndex: 1, protocolVersion: 2, capabilities: ["host-activation-v1"] };
  constructor() { super({ baseUrl: "https://invalid.local" }); }
  override commit(stage: Stage, head: number, owner: string) { return this.backend.commit(stage, head, owner); }
  override get(id: string, owner?: string) { return this.backend.get(id, owner); }
  override readHistory(session: string, branch: string) { return this.backend.readHistory(session, branch); }
  override readStages(session: string, branch: string) { return this.backend.readStages(session, branch); }
  override readQueue(session: string, branch: string) { return this.backend.readQueue(session, branch); }
  override async leadership() { return structuredClone(this.info); }
  override async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const current = this.info.activation;
    if (current && !current.retired && current.term === request.term && current.hostInstanceId !== request.hostInstanceId && request.expectedActivationIndex !== current.activationIndex) throw new Error("another Host is active");
    if (current?.hostInstanceId === request.hostInstanceId && !current.retired) return { ...current, ownerToken: this.info.ownerToken };
    const { bindNonce: _bindNonce, ...binding } = request;
    this.info.activation = { ...binding, activationIndex: (current?.activationIndex ?? 0) + 1 };
    this.info.ownerToken = `host-${request.hostInstanceId}`;
    for(const id of this.catalog.keys())this.backend.setOwner(id,this.info.ownerToken);
    return { ...this.info.activation, ownerToken: this.info.ownerToken };
  }
  override async retireHost(token: string): Promise<void> { if (this.info.activation && token === this.info.ownerToken) this.info.activation.retired = true; }
  override async listSessions() { return [...this.catalog.values()]; }
  override async createSession(sessionId: string, config: Record<string, any>, owner: string) {
    this.backend.setOwner(sessionId, owner);
    const session = { sessionId, branchId: "main", config };
    this.catalog.set(sessionId, session); return session;
  }
  override async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    const session = this.catalog.get(sessionId); assert.ok(session);
    return { ...session, index: this.info.index, leadership: this.info,
      history: await this.readHistory(sessionId, "main"), stages: await this.readStages(sessionId, "main"), queue: await this.readQueue(sessionId, "main") };
  }
}

async function until(condition: () => Promise<boolean>, diagnostic: () => unknown) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { if (await condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  assert.fail(`Node outcome recovery did not settle: ${JSON.stringify(diagnostic())}`);
}

for (const switchLeader of [false,true]) test(`real SDK preserves a lost Node ACK and observes before adopting (leader changes during transport recovery=${switchLeader})`, { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hecatos-node-outcome-sdk-"));
  const previousConfig = process.env.PI_NODES_CONFIG;
  const store = new MemoryHostStore();
  const paths: string[] = [], requests: any[] = [], contexts: any[] = [], errors: unknown[] = [], events: any[] = [];
  const effects = new Map<string, string>();
  let writes = 0, calls = 0, activations = 0, originalRef: string | undefined;
  const node = createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || "{}"); paths.push(request.url!); requests.push({ path: request.url, body });
    if (request.url === "/write") {
      writes++; effects.set(body.path, body.content);
      // The entire request has arrived and its effect happened; its ACK never does.
      request.socket.destroy(); return;
    }
    const value = request.url === "/health" ? { journalEpoch: "db", capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"] }
      : request.url === "/command/head" ? { nextSeq: writes ? 2 : 1, headSeq: writes, journalEpoch: "db" }
      : { status: "succeeded", commandId: body.commandId, streamId: body.streamId ?? "node:n", commandSeq: 1, journalEpoch: "db", result: JSON.stringify({ bytes: 1, path: "/out" }) };
    response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value));
  });
  let host: ManagedBrainHost | undefined;
  if (switchLeader) {
    const originalRecovery=store.recoveryView.bind(store);let switched=false;
    store.recoveryView=async(id)=>{
      const view=await originalRecovery(id);
      if(writes>0&&!switched){
        switched=true;store.info.role="follower";await host!.runtime.check();
        store.info.role="leader";store.info.term++;store.info.index+=100;await host!.runtime.check();
      }
      return view;
    };
  }
  try {
    await new Promise<void>((resolve) => node.listen(0, "127.0.0.1", resolve));
    const address = node.address(); assert.ok(address && typeof address !== "string");
    const config = join(directory, "nodes.json");
    await writeFile(config, JSON.stringify({ nodes: [{ name: "n", url: `http://127.0.0.1:${address.port}`, token: "test" }] })); process.env.PI_NODES_CONFIG = config;
    const llmProvider = createStubLlmProvider([model], () => createAssistantMessageEventStream());
    host = new ManagedBrainHost({ store, cwd: directory, agentDir: directory, llmProvider, onError: (error) => errors.push(error),
      configureSession(session) {
        activations++;
        session.agent.streamFunction = (_model, context) => {
          calls++; contexts.push(structuredClone(context.messages));
          if (calls === 2) {
            // The simulated model chooses the reference solely from its actual
            // provider context, rather than reading the store/test internals.
            const text = context.messages.flatMap((message: any) => Array.isArray(message.content) ? message.content : [])
              .find((part: any) => part.type === "text" && part.text.startsWith("你正在接替上一任 Brain leader。"))?.text;
            originalRef = text && JSON.parse(text.slice(text.indexOf("\n") + 1)).pending.find((item: any) => item.toolCallId === "original-write")?.operationRef;
          }
          const content: AssistantMessage["content"] = calls === 1 ? [{ type: "toolCall", id: "original-write", name: "node_write", arguments: { node: "n", path: "/out", content: "x" } }]
            : calls === 2 ? [{ type: "toolCall", id: "observe-original", name: "node_status", arguments: { operationRef: originalRef ?? "missing-reference" } }]
            : calls === 3 ? [{ type: "toolCall", id: "adopt-original", name: "node_write", arguments: { recovery: { operationRef: originalRef ?? "missing-reference", action: "adopt" } } }]
            : [{ type: "text", text: "confirmed completion" }];
          const stream = createAssistantMessageEventStream(); const tool = calls <= 3;
          const message: AssistantMessage = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: tool ? "toolUse" : "stop", timestamp: Date.now() };
          queueMicrotask(() => stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message })); return stream;
        };
      } });
    host.onEvent((event) => events.push(event)); await host.start();
    const id = await host.createSession({ model, tools: ["node_write", "node_status"], systemPrompt: "" });
    const initial = host.sessions.get(id); assert.ok(initial);
    await host.admit(id, "write once", "write-input", 100);
    await until(async () => {
      const history = await store.readHistory(id, "main");
      return calls === 4 && host!.sessions.get(id)?.session.isIdle === true
        && (history.entries.at(-1) as any)?.content?.[0]?.text === "confirmed completion";
    }, () => ({ calls, writes, paths, errors: errors.map(String), events: events.map((event) => event.type) }));
    assert.equal(writes, 1, JSON.stringify({calls,paths,requests,contexts,events:events.map((event)=>event.type)})); assert.equal(effects.get("/out"), "x"); assert.equal(activations, 2);
    assert.notEqual(host.sessions.get(id), initial, "unknown outcome must retire the original activation");
    assert.equal(typeof originalRef, "string"); assert.deepEqual(errors, []);
    assert.equal(events.filter((event) => event.type === "operation_unknown").length, 1);
    const stages = await store.readStages(id, "main");
    const nodeRequests = stages.filter(({ stage }) => stage.kind === "node_request");
    assert.equal(nodeRequests.length, 1); assert.equal(nodeRequests[0].stage.stageId, originalRef);
    const confirmedBody = JSON.parse((nodeRequests[0].stage.payload as any).serializedBody);
    assert.equal(confirmedBody.commandId, requests.find(request => request.path === "/write").body.commandId);
    assert.notEqual(confirmedBody.commandId, "original-write");
    assert.deepEqual(recoveryOperations(stages, id), []);
    const observed = requests.findIndex((request) => request.path === "/command/status");
    assert.ok(observed > requests.findIndex((request) => request.path === "/write"));
    assert.deepEqual(requests[observed].body, { commandId: confirmedBody.commandId, streamId: confirmedBody.streamId, commandSeq: 1 });
    assert.equal(confirmedBody.streamId, `node:n:session:${id}`);
    const resultStages = stages.filter(({ stage }) => stage.kind === "tool_result");
    assert.deepEqual(resultStages.map(({ stage }) => (stage.payload as any).toolCallId), ["observe-original", "original-write", "adopt-original"]);
    assert.ok(resultStages.every(({ stage }) => (stage.payload as any).isError === false));
    assert.doesNotMatch(JSON.stringify(resultStages), /cannot reach|fetch failed|NODE_OUTCOME_UNKNOWN/);
    assert.match(JSON.stringify(contexts[1]), /接替上一任 Brain leader/);
    assert.match(JSON.stringify(contexts[2]), /succeeded/);
    const observation = stages.findIndex(({ stage }) => stage.kind === "context_change" && (stage.payload as any).action === "recovery_observation");
    const decision = stages.findIndex(({ stage }) => stage.kind === "context_change" && (stage.payload as any).action === "recovery_decision");
    assert.ok(observation >= 0 && decision > observation, "the stage coordinator must accept observation before adoption");
  } finally {
    await host?.stop(); node.closeAllConnections(); await new Promise<void>((resolve) => node.close(() => resolve()));
    if (previousConfig === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = previousConfig;
    await rm(directory, { recursive: true, force: true });
  }
});

import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { ManagedBrainHost } from "./host.ts";
import { HttpStageStore } from "./http-stage-store.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { StageCoordinator } from "./stage-coordinator.ts";

const model: Model<any> = { id: "integration", name: "Integration", api: "openai-completions", provider: "integration",
  baseUrl: "https://invalid.local", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 };

async function port(): Promise<number> {
  const socket = createServer(); socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const value = (socket.address() as any).port; await new Promise<void>((resolve) => socket.close(() => resolve())); return value;
}
async function until<T>(fn: () => Promise<T | undefined>, timeout = 12000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { try { const value = await fn(); if (value !== undefined) return value; } catch {} await new Promise((r) => setTimeout(r, 30)); }
  throw new Error("integration condition timed out");
}
function answer(context: any, onModel: (context: any) => void, toolCall?: { id: string; name: string; arguments: any }) {
  onModel(context);
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    const message: AssistantMessage = { role: "assistant", content: toolCall ? [{ type: "toolCall", ...toolCall }] : [{ type: "text", text: "confirmed answer" }], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: toolCall ? "toolUse" : "stop", timestamp: Date.now() };
    stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
  }); return stream;
}

test("three Raft replicas drive Pi, preserve admission and recover Node writes after leader death", { timeout: 90000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hecatos-host-integration-"));
  const binary = join(directory, "brain-service");
  const clusterId=randomUUID();
  execFileSync("go", ["build", "-o", binary, "./cmd/brain-service"], { cwd: join(import.meta.dirname, "../../brain-service"), stdio: "pipe" });
  const peers = [];
  for (let i = 0; i < 3; i++) peers.push({ id: `replica-${i}`, raftAddress: `127.0.0.1:${await port()}`, httpUrl: `http://127.0.0.1:${await port()}` });
  for (let i = 0; i < 3; i++) await writeFile(join(directory, `config-${i}.json`), JSON.stringify({ clusterId, replicaId: peers[i].id,
    dataDir: join(directory, `state-${i}`), raftAddress: peers[i].raftAddress, httpAddress: new URL(peers[i].httpUrl).host, peers, bootstrap: i === 0, startupMode: i === 0 ? "bootstrap" : "join" }));
  const services: ChildProcess[] = [];
  let host: ManagedBrainHost | undefined;
  let node: ReturnType<typeof httpServer> | undefined;
  const oldNodeConfig = process.env.PI_NODES_CONFIG;
  const errors: unknown[] = [];
  const contexts: any[] = [];
  try {
    for (let i = 0; i < 3; i++) services.push(spawn(binary, ["-config", join(directory, `config-${i}.json`)], { env: { ...process.env, HECATOS_BRAIN_TOKEN: "test-brain-token" }, stdio: "pipe" }));
    const stores = peers.map((peer) => new HttpStageStore({ baseUrl: peer.httpUrl, bearerToken: "test-brain-token", timeoutMs: 2000 }));
    const findLeader = () => until(async () => {
      const replies = await Promise.allSettled(stores.map(async (store, index) => ({ store, index, info: await store.leadership() })));
      return replies.find((reply) => reply.status === "fulfilled" && reply.value.info.role === "leader" && reply.value.info.ready === true)?.status === "fulfilled"
        ? (replies.find((reply) => reply.status === "fulfilled" && reply.value.info.role === "leader" && reply.value.info.ready === true) as PromiseFulfilledResult<any>).value : undefined;
    });
    let currentLeader = await findLeader();
    let store: HttpStageStore = currentLeader.store;
    const llmProvider = createStubLlmProvider([model], (_m, context) => answer(context, (value) => contexts.push(value)));
    const options = { store, cwd: directory, agentDir: directory, llmProvider, onError: (error: unknown) => { errors.push(error); },
      configureSession: (session: any) => { session.agent.streamFunction = (_model: unknown, context: unknown) => answer(context, (value) => contexts.push(value)); } };
    host = new ManagedBrainHost(options); await host.start(); assert.equal(host.runtime.executable, true);
    const acceptedEvents: any[] = []; host.onEvent((event: any) => { if (event.type === "message_end") acceptedEvents.push(event); });
    const id = await host.createSession({ model, tools: ["node_status"] });
    await host.admit(id, "first input", "input-1", 100);
    await until(async () => { const history = await store.readHistory(id, "main"); return history.entries.length === 2 ? history : undefined; });
    await until(async () => !host!.sessions.get(id)!.session.isStreaming ? true : undefined);
    assert.equal(contexts.length, 1);
    assert.equal(acceptedEvents.length, 2);
    assert.ok(acceptedEvents.every((event) => typeof event.messageId === "string"));
    assert.equal(new Set(acceptedEvents.map((event) => event.messageId)).size, 2);
    await until(async () => host!.appliedFeed.cursor > 0 ? true : undefined);
    assert.deepEqual(host.sessions.get(id)!.session.messages.map((m) => m.role), ["user", "assistant"]);
    assert.equal(host.sessions.get(id)!.projection.manager.getBranch().filter((entry) => entry.type === "message").length, 2);
    await host.stop();
    // Restart only Pi: the durable consensus service is the sole session source.
    host = new ManagedBrainHost(options); await host.start();
    assert.equal(contexts.length, 1, "a completed assistant must not be regenerated on takeover");
    await host.admit(id, "first input", "input-1", 100);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(contexts.length, 1, "retrying the same admitted input must not execute it twice");
    await host.admit(id, "second input", "input-2", 200);
    await until(async () => { const history = await store.readHistory(id, "main"); return history.entries.length === 4 ? history : undefined; });
    assert.equal(contexts.length, 2);
    assert.deepEqual(errors, []);

    // Prepare a genuine committed assistant with an unfinished tool, then restart Pi.
    await until(async () => !host!.sessions.get(id)!.session.isStreaming ? true : undefined);
    await host.stop();
    const leadership = await store.leadership();
    const fixtureActivation = await store.bindHost({ clusterId: leadership.clusterId, replicaId: leadership.replicaId, hostInstanceId: "fixture-first", bindNonce: "first-fixture-private-".repeat(3),
      leadershipIndex: leadership.index, term: leadership.term });
    let coordinator = new StageCoordinator(store, fixtureActivation.ownerToken!);
    const pending = { role: "assistant", content: [{ type: "toolCall", id: "original-B", name: "node_exec", arguments: { node: "n", command: "original command" } }],
      api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: 300 };
    await coordinator.commit(id, "main", "assistant_message", pending, pending, "assistant-pending");
    await store.retireHost(fixtureActivation.ownerToken!);
    host = new ManagedBrainHost(options); await host.start();
    await until(async () => contexts.length === 3 ? true : undefined);
    const received = JSON.stringify(contexts[2]);
    assert.match(received, /original-B/); assert.match(received, /original command/); assert.match(received, /not_dispatched/);
    assert.doesNotMatch(received, /No result provided/);
    assert.deepEqual(errors, []);

    // Node accepted a write before Pi died. The takeover model observes, then adopts;
    // the original business endpoint is never called again.
    await until(async () => !host!.sessions.get(id)!.session.isStreaming ? true : undefined);
    await host.stop();
    const paths: string[] = [];
    node = httpServer(async (request, response) => {
      paths.push(request.url!);
      let value: unknown;
      if (request.url === "/health") value = { journalEpoch: "epoch-original", capabilities: ["journal-epoch-v1", "persistent-results-v1", "command-journal-v1"] };
      else if (request.url === "/command/head") value = { nextSeq: 8, lastSeq: 7, journalEpoch: "epoch-original" };
      else if (request.url === "/command/status") value = { status: "succeeded", commandId: "original-write", journalEpoch: "epoch-original", result: JSON.stringify({ path: "/out", bytes: 8, status: "succeeded" }) };
      else { response.statusCode = 500; value = { error: "unexpected business request" }; }
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify(value));
    });
    node.listen(0, "127.0.0.1"); await once(node, "listening");
    const nodeUrl = `http://127.0.0.1:${(node.address() as any).port}`;
    const configPath = join(directory, "nodes.json");
    await writeFile(configPath, JSON.stringify({ nodes: [{ name: "n", url: nodeUrl, token: "node-test" }] }));
    process.env.PI_NODES_CONFIG = configPath;
    const currentLeadership = await store.leadership();
    const fixtureSecond = await store.bindHost({ clusterId: currentLeadership.clusterId, replicaId: currentLeadership.replicaId, hostInstanceId: "fixture-second", bindNonce: "second-fixture-private-".repeat(3),
      leadershipIndex: currentLeadership.index, term: currentLeadership.term });
    coordinator = new StageCoordinator(store, fixtureSecond.ownerToken!);
    const recoveringId = "12345678-1234-4234-8234-123456789abc";
    await store.createSession(recoveringId, { model, tools: ["node_status", "node_write"], sdkVersion: "0.84.2", protocolVersion: 1 }, fixtureSecond.ownerToken!);
    const original = { ...pending, content: [{ type: "toolCall", id: "original-write", name: "node_write", arguments: { node: "n", path: "/out", content: "original" } }] };
    await coordinator.commit(recoveringId, "main", "assistant_message", original, original, "original-assistant-write");
    await coordinator.commit(recoveringId, "main", "tool_call", { toolCallId: "original-write", toolName: "node_write", input: original.content[0].arguments }, undefined, "original-tool-write");
    await coordinator.commit(recoveringId, "main", "node_request", { toolCallId: "original-write", node: "n", targetUrl: nodeUrl, pathname: "/write", method: "POST", journalEpoch: "epoch-original",
      serializedBody: JSON.stringify({ commandId: "original-write", commandSeq: 7, streamId: "original-stream", path: "/out", content: "original" }) }, undefined, "original-request-write");
    const oldTerm = (await store.leadership()).term;
    const dead = services[currentLeader.index]; const deadExit = once(dead, "exit"); dead.kill("SIGKILL"); await deadExit;
    currentLeader = await findLeader(); store = currentLeader.store;
    assert.ok(currentLeader.info.term > oldTerm, "recovery must use a newly elected Raft term");
    let recoveryTurns = 0;
    host = new ManagedBrainHost({ ...options, store, configureSession: (session) => {
      if (session.sessionId !== recoveringId) { session.agent.streamFunction = (_model: any, context: any) => answer(context, () => {}); return; }
      session.agent.streamFunction = (_model: any, context: any) => {
        recoveryTurns++;
        return answer(context, () => {}, recoveryTurns === 1 ? { id: "observe-old", name: "node_status", arguments: { operationRef: "original-request-write" } }
          : recoveryTurns === 2 ? { id: "adopt-old", name: "node_write", arguments: { recovery: { operationRef: "original-request-write", action: "adopt" } } } : undefined);
      };
    } });
    const takeoverEvents: unknown[]=[];host.onEvent(event=>takeoverEvents.push(event));
    await host.start();
    await until(async () => {
      const stages = await store.readStages(recoveringId, "main");
      return stages.some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any)?.toolCallId === "original-write") ? stages : undefined;
    });
    await until(async () => recoveryTurns >= 3 && !host!.sessions.get(recoveringId)!.session.isStreaming ? true : undefined);
    const publicState = JSON.stringify({ view: await store.recoveryView(recoveringId), leadership: await store.leadership(), events: takeoverEvents, modelContexts: contexts });
    assert.ok(!publicState.includes(host.runtime.ownerToken!), "public history, stages, events and model context must not expose execution credentials");
    assert.equal(paths.filter((path) => path === "/write").length, 0);
    assert.equal(paths.includes("/command/status"), true);
    assert.deepEqual(errors, []);
  } finally {
    await host?.stop();
    for (const service of services) if (service.exitCode === null && service.signalCode === null) { const done = once(service, "exit"); service.kill("SIGTERM"); await done; }
    if (node) { node.closeAllConnections(); await new Promise<void>((resolve) => node!.close(() => resolve())); }
    if (oldNodeConfig === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = oldNodeConfig;
    await rm(directory, { recursive: true, force: true });
  }
});

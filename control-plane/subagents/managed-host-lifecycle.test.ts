import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createStubLlmProvider, type LlmProvider } from "../brain/llm-provider.ts";
import { createBrainHostServer, ManagedBrainHost } from "../brain/host.ts";
import {
  HttpStageStore,
  type BrainLeadership,
  type BrainRecoveryView,
  type BrainSessionInfo,
  type HostActivation,
  type HostActivationRequest,
} from "../brain/http-stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore, StageCommitUnavailableError, type CommittedStage, type Stage, type StageReceipt } from "../brain/stage-store.ts";
import { invocationId, latestToolInvocation } from "../brain/tool-invocations.ts";
import { globalSubagentSemaphore } from "./semaphore.ts";
import { createSubagentToolDefinition } from "./tool.ts";
import { deterministicSubagentSessionId, isSubagentSessionId } from "./types.ts";

const hostModel: Model<any> = {
  id: "managed-model",
  name: "Managed Model",
  api: "openai-completions",
  provider: "managed-prov",
  baseUrl: "https://managed.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64000,
  maxTokens: 2048,
};

type ToolCallPart = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
type TextPart = { type: "text"; text: string };

function streamResponse(parts: Array<ToolCallPart | TextPart>) {
  const stream = createAssistantMessageEventStream();
  const hasTool = parts.some((p) => p.type === "toolCall");
  queueMicrotask(() => {
    const message: AssistantMessage = {
      role: "assistant",
      content: parts as any,
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: hasTool ? "toolUse" : "stop",
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: "done", reason: hasTool ? "toolUse" : "stop", message });
  });
  return stream;
}

class HostTestStore extends HttpStageStore {
  readonly backend = new MemoryStageStore();
  readonly info: BrainLeadership = {
    clusterId: `subagent-host-${randomUUID()}`,
    replicaId: "replica-1",
    role: "leader",
    ownerToken: "term-1",
    leaderUrl: "http://127.0.0.1:1",
    index: 1,
    term: 1,
    appliedIndex: 1,
    protocolVersion: 2,
    capabilities: ["host-activation-v1"],
  };
  readonly recoveryViewCalls: string[] = [];
  private readonly configurations = new Map<string, Record<string, any>>();

  constructor() {
    super({ baseUrl: "http://127.0.0.1:1" });
  }

  advanceTerm(newToken: string, newTerm: number): void {
    this.info.ownerToken = newToken;
    this.info.term = newTerm;
    this.info.index++;
    this.info.activation = undefined;
    for (const id of this.configurations.keys()) {
      this.backend.setOwner(id, newToken);
    }
  }

  override async leadership(): Promise<BrainLeadership> {
    return structuredClone(this.info);
  }

  override async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const current = this.info.activation;
    if (
      current &&
      !current.retired &&
      current.hostInstanceId !== request.hostInstanceId &&
      request.expectedActivationIndex !== current.activationIndex
    ) {
      throw new Error("another Host is active");
    }
    if (current?.hostInstanceId === request.hostInstanceId && !current.retired) {
      return { ...current, ownerToken: this.info.ownerToken };
    }
    const { bindNonce: _bindNonce, ...binding } = request;
    this.info.activation = { ...binding, activationIndex: (current?.activationIndex ?? 0) + 1 };
    return { ...this.info.activation, ownerToken: this.info.ownerToken };
  }

  override async retireHost(token: string): Promise<void> {
    if (this.info.activation && token === this.info.ownerToken) {
      this.info.activation.retired = true;
    }
  }

  override async listSessions(): Promise<BrainSessionInfo[]> {
    return [...this.configurations].map(([sessionId, config]) => ({
      sessionId,
      branchId: "main",
      config: structuredClone(config),
    }));
  }

  override async createSession(
    sessionId: string,
    config: Record<string, any>,
    ownerToken: string,
  ): Promise<BrainSessionInfo> {
    assert.equal(ownerToken, this.info.ownerToken);
    this.configurations.set(sessionId, structuredClone(config));
    this.backend.setOwner(sessionId, ownerToken);
    return { sessionId, branchId: "main", config: structuredClone(config) };
  }

  override async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    this.recoveryViewCalls.push(sessionId);
    const stages = await this.backend.readStages(sessionId, "main");
    const initial = this.configurations.get(sessionId);
    if (!initial) throw new Error(`unknown session ${sessionId}`);
    let config: Record<string, any> = initial;
    for (const { stage } of stages) {
      const payload = stage.payload as any;
      if (stage.kind === "context_change" && payload?.action === "set_config" && payload.config) {
        config = payload.config;
      }
    }
    return {
      sessionId,
      branchId: "main",
      config: structuredClone(config),
      stages,
      history: await this.backend.readHistory(sessionId, "main"),
      queue: await this.backend.readQueue(sessionId, "main"),
      index: stages.at(-1)?.receipt.index ?? 0,
      leadership: await this.leadership(),
    };
  }

  override async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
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
    return receipt;
  }

  override async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    return this.backend.get(stageId, ownerToken);
  }
  override readHistory(sessionId: string, branchId: string) {
    return this.backend.readHistory(sessionId, branchId);
  }
  override readStages(sessionId: string, branchId: string) {
    return this.backend.readStages(sessionId, branchId);
  }
  override readQueue(sessionId: string, branchId: string) {
    return this.backend.readQueue(sessionId, branchId);
  }
}

async function until(condition: () => boolean | Promise<boolean>, description: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${description}`);
}

async function createTestModels(_dir: string): Promise<LlmProvider> {
  return createStubLlmProvider([hostModel], () => createAssistantMessageEventStream());
}

/** Invoke createBrainHostServer handler in-memory without binding any TCP socket. */
async function invokeServer(
  server: ReturnType<typeof createBrainHostServer>,
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const req = Object.assign(Readable.from(payload), {
    method,
    url: urlPath,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });

  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const chunks: Buffer[] = [];
    const res: any = {
      destroyed: false,
      writableLength: 0,
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      setHeader() {},
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: statusCode, body: raw ? JSON.parse(raw) : {} });
        } catch (err) {
          reject(err);
        }
      },
      once() {},
      destroy() {
        res.destroyed = true;
      },
    };
    server.emit("request", req as any, res);
  });
}


test("ManagedBrainHost E2E: deterministic child IDs, SSE suppression, retirement unloading, and O(1) takeover skip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-e2e-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host1: ManagedBrainHost | undefined;
  let host2: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({ nodes: [{ name: "node-m1", url: "http://127.0.0.1:19401", token: "tok" }] }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let seq = 1;
    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: "ep-m1",
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        return new Response(JSON.stringify({ nextSeq: seq, lastSeq: seq - 1, journalEpoch: "ep-m1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/list") {
        return new Response(JSON.stringify({ entries: [{ name: "ready.flag", type: "file", size: 2 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/write") {
        seq = Number(body.commandSeq) + 1;
        return new Response(
          JSON.stringify({
            path: body.path,
            bytes: 2,
            status: "succeeded",
            commandId: body.commandId,
            resultMode: "inline",
            resultState: "ready",
            captureComplete: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const models = await createTestModels(dir);
    const errors: unknown[] = [];
    const childToolSets: string[][] = [];

    host1 = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      onError: (err) => errors.push(err),
      configureSession: (session) => {
        if (isSubagentSessionId(session.sessionId)) {
          childToolSets.push(session.getActiveToolNames());
        }
        session.agent.streamFunction = (_m, context) => {
          const sys = String(context.systemPrompt ?? "");
          const hasToolRes = context.messages.some((m: any) => m.role === "toolResult");
          if (!sys.includes("Hecatos Subagent")) {
            if (!hasToolRes) {
              return streamResponse([
                {
                  type: "toolCall",
                  id: "m-sub-batch",
                  name: "subagent",
                  arguments: {
                    tasks: [
                      { name: "ro-inspector", mode: "readonly", task: "List /srv on node-m1" },
                      { name: "act-deployer", mode: "act", nodes: ["node-m1"], task: "Write /srv/ready.flag" },
                    ],
                  },
                },
              ]);
            }
            return streamResponse([{ type: "text", text: "Parent finished after managed subagents." }]);
          }
          if (sys.includes('"ro-inspector"')) {
            if (!hasToolRes) {
              return streamResponse([
                { type: "toolCall", id: "ro-list", name: "node_list", arguments: { node: "node-m1", path: "/srv" } },
              ]);
            }
            return streamResponse([
              { type: "text", text: `Inspector verified ready.flag.\n${"Inspector evidence line OK.\n".repeat(130)}` },
            ]);
          }
          if (!hasToolRes) {
            return streamResponse([
              {
                type: "toolCall",
                id: "act-write",
                name: "node_write",
                arguments: { node: "node-m1", path: "/srv/ready.flag", content: "ok" },
              },
            ]);
          }
          return streamResponse([
            { type: "text", text: `Deployer wrote /srv/ready.flag.\n${"Deployer verification line OK.\n".repeat(130)}` },
          ]);
        };
      },
    });

    const publishedEvents: any[] = [];
    host1.onEvent((ev) => publishedEvents.push(ev));

    await host1.start();
    const parentId = await host1.createSession({ model: hostModel, systemPrompt: "Main orchestrator" });
    await host1.admit(parentId, "Run parallel inspection and deploy", "op-parent-1", 100);

    await until(async () => {
      const h = await store.readHistory(parentId, "main");
      return h.entries.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("Parent finished"));
    }, "parent completion");

    assert.equal(errors.length, 0);

    // Verify child sessions stripped "subagent" tool
    assert.equal(childToolSets.length, 2);
    for (const tools of childToolSets) {
      assert.equal(tools.includes("subagent"), false);
    }

    // Verify deterministic child IDs, retirement config, unloading from host.sessions, and SSE suppression
    const parentStages = await store.readStages(parentId, "main");
    const subCall = latestToolInvocation(parentStages, "m-sub-batch")!;
    const parentSubRes = (subCall.result?.stage.payload as any);
    assert.ok(parentSubRes);
    assert.equal(parentSubRes.isError, false);
    // Regression check (P0 #1): > 2 KiB Managed Host subagent report (~7 KiB) preserved intact!
    assert.ok(
      Buffer.byteLength(parentSubRes.content[0].text, "utf8") > 6_500,
      `expected > 6.5 KiB preserved managed report, got ${Buffer.byteLength(parentSubRes.content[0].text, "utf8")}B`,
    );
    assert.doesNotMatch(parentSubRes.content[0].text, /result_reference_unavailable/);
    const callInstanceId = subCall.id;
    const child0Id = deterministicSubagentSessionId(parentId, callInstanceId, 0);
    const child1Id = deterministicSubagentSessionId(parentId, callInstanceId, 1);

    assert.equal(host1.sessions.has(child0Id), false, "retired child 0 unloaded from memory");
    assert.equal(host1.sessions.has(child1Id), false, "retired child 1 unloaded from memory");

    const allSessions = await store.listSessions();
    const child0Info = allSessions.find((s) => s.sessionId === child0Id)!;
    const child1Info = allSessions.find((s) => s.sessionId === child1Id)!;
    assert.equal(child0Info.config.subagent.state, "retired");
    assert.equal(child0Info.config.subagent.terminalStatus, "succeeded");
    assert.equal(child1Info.config.subagent.state, "retired");
    assert.equal(child1Info.config.subagent.terminalStatus, "succeeded");

    // SSE events for subagent sessions: ONLY subagent_lifecycle allowed!
    const subEvents = publishedEvents.filter((e) => typeof e?.sessionId === "string" && isSubagentSessionId(e.sessionId));
    assert.ok(subEvents.length >= 4);
    assert.ok(subEvents.every((e) => e.type === "subagent_lifecycle"));

    // Simulate Brain leader takeover -> verify O(1) skip (0 recoveryView calls on retired subagents!)
    await host1.stop();
    host1 = undefined;
    store.advanceTerm("term-2", 2);
    store.recoveryViewCalls.length = 0;

    host2 = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      onError: (err) => errors.push(err),
    });
    await host2.start();

    assert.equal(store.recoveryViewCalls.includes(child0Id), false, "O(1) skip: zero recoveryView on retired child 0");
    assert.equal(store.recoveryViewCalls.includes(child1Id), false, "O(1) skip: zero recoveryView on retired child 1");
    assert.equal(host2.sessions.has(parentId), true);
    assert.equal(host2.sessions.has(child0Id), false);
  } finally {
    await host1?.stop();
    await host2?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBrainHost Race & At-Most-Once: closingSubagents prevents StageHeadConflictError; 404 preserves commandSeq fence while terminal receipt releases slot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-atmostonce-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [
          { name: "node-confirmed", url: "http://127.0.0.1:19402", token: "tok" },
          { name: "node-404", url: "http://127.0.0.1:19403", token: "tok" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let confirmedSeq = 1;
    let unknownSeq = 1;
    let lastConfirmedCommandId = "";

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const isConfirmedNode = url.port === "19402";
      const epoch = isConfirmedNode ? "ep-conf" : "ep-404";

      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: epoch,
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        const nextSeq = isConfirmedNode ? confirmedSeq : unknownSeq;
        return new Response(JSON.stringify({ nextSeq, lastSeq: nextSeq - 1, journalEpoch: epoch }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/write") {
        // Parent follow-up writes on both nodes succeed normally on parent's independent stream
        if (typeof body.path === "string" && body.path.startsWith("/parent-")) {
          if (isConfirmedNode) confirmedSeq = Number(body.commandSeq) + 1;
          else unknownSeq = Number(body.commandSeq) + 1;
          return new Response(
            JSON.stringify({
              path: body.path,
              bytes: 4,
              status: "succeeded",
              commandId: body.commandId,
              resultMode: "inline",
              resultState: "ready",
              captureComplete: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // Subagent writes: hang until near subagent timeout, then fail HTTP to race NodeOutcomeUnknownError with retirement!
        if (isConfirmedNode) {
          lastConfirmedCommandId = body.commandId;
          confirmedSeq = Number(body.commandSeq) + 1;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 300);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        throw new Error("simulated mid-flight TCP reset");
      }
      if (url.pathname === "/command/status") {
        if (isConfirmedNode && body.commandId === lastConfirmedCommandId) {
          return new Response(
            JSON.stringify({
              status: "succeeded",
              commandId: body.commandId,
              journalEpoch: epoch,
              result: JSON.stringify({ path: "/sub-ok.txt", bytes: 2, status: "succeeded" }),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // On node-404, return 404 not_found! At-Most-Once MUST NOT clear the commandSeq slot!
        return new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const models = await createTestModels(dir);
    const errors: unknown[] = [];

    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      onError: (err) => errors.push(err),
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context) => {
          const sys = String(context.systemPrompt ?? "");
          const messagesJson = JSON.stringify(context.messages);
          const toolResults = context.messages.filter((m: any) => m.role === "toolResult");

          if (sys.includes('"sub-confirmed"')) {
            if (toolResults.length === 0) {
              return streamResponse([
                { type: "toolCall", id: "w-conf", name: "node_write", arguments: { node: "node-confirmed", path: "/sub-ok.txt", content: "ok" } },
              ]);
            }
            return streamResponse([{ type: "text", text: "done" }]);
          }
          if (sys.includes('"sub-404"')) {
            if (toolResults.length === 0) {
              return streamResponse([
                { type: "toolCall", id: "w-404", name: "node_write", arguments: { node: "node-404", path: "/sub-404.txt", content: "maybe" } },
              ]);
            }
            return streamResponse([{ type: "text", text: "done" }]);
          }

          // Parent session
          if (messagesJson.includes("STEP_TWO_VERIFY_FENCE")) {
            const step2Results = toolResults.filter((r: any) => r.toolCallId.startsWith("parent-verify-"));
            if (step2Results.length === 0) {
              return streamResponse([
                { type: "toolCall", id: "parent-verify-conf", name: "node_write", arguments: { node: "node-confirmed", path: "/parent-followup.txt", content: "next" } },
                { type: "toolCall", id: "parent-verify-404", name: "node_write", arguments: { node: "node-404", path: "/parent-blocked.txt", content: "bad" } },
              ]);
            }
            return streamResponse([{ type: "text", text: "Fence verification finished." }]);
          }

          if (toolResults.length === 0) {
            return streamResponse([
              {
                type: "toolCall",
                id: "batch-race",
                name: "subagent",
                arguments: {
                  mode: "act",
                  timeoutMs: 5_000,
                  tasks: [
                    { name: "sub-confirmed", nodes: ["node-confirmed"], task: "write ok" },
                    { name: "sub-404", nodes: ["node-404"], task: "write 404" },
                  ],
                },
              },
            ]);
          }
          return streamResponse([{ type: "text", text: "Batch race round finished." }]);
        };
      },
    });

    await host.start();
    const parentId = await host.createSession({ model: hostModel });

    // Invoke host.runSubagentBatch directly with short 90ms timeoutMs to race NodeOutcomeUnknownError vs finalizeAndRetireSubagent!
    const outcomes = await host.runSubagentBatch(parentId, "direct-race-call", [
      {
        index: 0,
        name: "sub-confirmed",
        task: "write ok",
        mode: "act",
        allowedNodes: ["node-confirmed"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 220,
        maxTurns: 3,
      },
      {
        index: 1,
        name: "sub-404",
        task: "write 404",
        mode: "act",
        allowedNodes: ["node-404"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 220,
        maxTurns: 3,
      },
    ]);

    // Zero StageHeadConflictError and Host remains executable!
    assert.equal(host.runtime.executable, true);
    assert.equal(errors.some((e: any) => e?.name === "StageHeadConflictError"), false);

    // Child 0 (node-confirmed): fast-reconciled via /command/status -> retired & slot released!
    assert.equal(outcomes[0].status, "timed_out");
    assert.equal(outcomes[0].unresolvedOperations, undefined);
    const child0Info = (await store.listSessions()).find((s) => s.sessionId === outcomes[0].sessionId)!;
    assert.equal(child0Info.config.subagent.state, "retired");

    // Child 1 (node-404): 404 not_found MUST preserve unresolved fence -> state="unresolved", status="unknown_outcome"!
    assert.equal(outcomes[1].status, "unknown_outcome");
    assert.equal(outcomes[1].unresolvedOperations?.length, 1);
    assert.equal(outcomes[1].unresolvedOperations?.[0].node, "node-404");
    const child1Info = (await store.listSessions()).find((s) => s.sessionId === outcomes[1].sessionId)!;
    assert.equal(child1Info.config.subagent.state, "unresolved");

    // Step 2: Verify sub-404's own stream remains fenced by BOTH local command-lane reservation
    // AND Raft command_slots, while parentId's independent stream is NOT cross-session bricked!
    const { getSharedGatewayServices } = await import("../node-gateway.ts");
    const sub404SessionId = outcomes[1].sessionId;
    const sub404StreamId = `node:node-404:session:${sub404SessionId}`;
    await assert.rejects(
      getSharedGatewayServices().commands.enqueueNodeCommand(
        { name: "node-404", url: "http://127.0.0.1:19403", token: "tok" },
        { sessionId: sub404SessionId, getBranch: () => [] },
        "sub-404-conflict",
        async () => ({ ok: true }),
      ),
      /Node sequence 1 belongs to confirmed or unresolved operation/,
      "sub-404's own stream must remain fenced by local command-lane reservation",
    );
    assert.ok(store.info.ownerToken);
    const sub404Coord = new StageCoordinator(store.backend, store.info.ownerToken);
    await assert.rejects(
      sub404Coord.commit(
        sub404SessionId,
        "main",
        "node_request",
        {
          toolCallId: "sub-404-slot-conflict",
          node: "node-404",
          journalEpoch: "ep-404",
          serializedBody: JSON.stringify({ commandId: "cmd-conflict", streamId: sub404StreamId, commandSeq: 1 }),
        },
        undefined,
        "req-sub-404-conflict",
      ),
      /unfinished confirmed operation/,
      "sub-404's unresolved slot must remain fenced in Raft command_slots",
    );

    // Parent writes to both nodes on its own independent session stream -> both succeed!
    await host.admit(parentId, "STEP_TWO_VERIFY_FENCE", "op-step-2", 200);
    await until(async () => {
      const h = await store.readHistory(parentId, "main");
      return h.entries.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("Fence verification finished"));
    }, "fence verification turn");

    const parentHistory = (await store.readHistory(parentId, "main")).entries as any[];
    const confRes = parentHistory.find((m) => m.role === "toolResult" && m.toolCallId === "parent-verify-conf");
    const parent404Res = parentHistory.find((m) => m.role === "toolResult" && m.toolCallId === "parent-verify-404");
    assert.equal(confRes.isError, false);
    assert.equal(parent404Res.isError, false, "parentId's independent stream must not be cross-session bricked by sub-404");
  } finally {
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBrainHost Same-Term Single-Child recoverTransport: rebuilds recovering child with Gate intact without disturbing sibling", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-sameterm-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [
          { name: "node-rec-a", url: "http://127.0.0.1:19404", token: "tok" },
          { name: "node-rec-b", url: "http://127.0.0.1:19405", token: "tok" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let failFirstWriteA = true;
    let seqA = 1;
    let seqB = 1;
    let firstCommandIdA = "";

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const isNodeA = url.port === "19404";
      const epoch = isNodeA ? "ep-rec-a" : "ep-rec-b";

      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: epoch,
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        const nextSeq = isNodeA ? seqA : seqB;
        return new Response(JSON.stringify({ nextSeq, lastSeq: nextSeq - 1, journalEpoch: epoch }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/write") {
        if (isNodeA) {
          seqA = Number(body.commandSeq) + 1;
          if (failFirstWriteA) {
            failFirstWriteA = false;
            firstCommandIdA = body.commandId;
            throw new Error("transient network glitch after node accepted write");
          }
        } else {
          seqB = Number(body.commandSeq) + 1;
        }
        return new Response(
          JSON.stringify({
            path: body.path,
            bytes: 4,
            status: "succeeded",
            commandId: body.commandId,
            resultMode: "inline",
            resultState: "ready",
            captureComplete: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/status") {
        return new Response(
          JSON.stringify({
            status: "succeeded",
            commandId: firstCommandIdA,
            journalEpoch: "ep-rec-a",
            result: JSON.stringify({ path: "/rec-a.txt", bytes: 4, status: "succeeded" }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const models = await createTestModels(dir);
    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context) => {
          const sys = String(context.systemPrompt ?? "");
          const msgText = JSON.stringify(context.messages);

          if (sys.includes('"child-rec-a"')) {
            // Recovery prompt injected by buildRecoveryContext contains JSON {"operationRef":"..."}
            const match = /operationRef\\?":\\?"([0-9a-f-]{36})/.exec(msgText);
            if (match) {
              const opRef = match[1];
              const observed = context.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "obs-rec-a");
              const adopted = context.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "adopt-rec-a");
              if (!observed) {
                return streamResponse([
                  { type: "toolCall", id: "obs-rec-a", name: "node_status", arguments: { operationRef: opRef } },
                ]);
              }
              if (!adopted) {
                return streamResponse([
                  { type: "toolCall", id: "adopt-rec-a", name: "node_write", arguments: { recovery: { operationRef: opRef, action: "adopt" } } },
                ]);
              }
              // Verify Gate STILL blocks out-of-scope node-rec-b after recoverTransport rebuild!
              const triedIllegal = context.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "illegal-after-rebuild");
              if (!triedIllegal) {
                return streamResponse([
                  { type: "toolCall", id: "illegal-after-rebuild", name: "node_write", arguments: { node: "node-rec-b", path: "/bad", content: "x" } },
                ]);
              }
              return streamResponse([{ type: "text", text: "Child A recovered and adopted original write!" }]);
            }

            return streamResponse([
              { type: "toolCall", id: "write-rec-a", name: "node_write", arguments: { node: "node-rec-a", path: "/rec-a.txt", content: "data" } },
            ]);
          }

          // Sibling child B
          const hasResB = context.messages.some((m: any) => m.role === "toolResult");
          if (!hasResB) {
            return streamResponse([
              { type: "toolCall", id: "write-rec-b", name: "node_write", arguments: { node: "node-rec-b", path: "/rec-b.txt", content: "data" } },
            ]);
          }
          return streamResponse([{ type: "text", text: "Child B completed undisturbed!" }]);
        };
      },
    });

    await host.start();
    const parentId = await host.createSession({ model: hostModel });

    const outcomes = await host.runSubagentBatch(parentId, "rec-batch-1", [
      {
        index: 0,
        name: "child-rec-a",
        task: "write /rec-a.txt",
        mode: "act",
        allowedNodes: ["node-rec-a"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 10_000,
        maxTurns: 6,
      },
      {
        index: 1,
        name: "child-rec-b",
        task: "write /rec-b.txt",
        mode: "act",
        allowedNodes: ["node-rec-b"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 10_000,
        maxTurns: 6,
      },
    ]);

    assert.equal(outcomes[0].status, "succeeded");
    assert.equal(outcomes[0].output, "Child A recovered and adopted original write!");
    assert.equal(outcomes[1].status, "succeeded");
    assert.equal(outcomes[1].output, "Child B completed undisturbed!");
    assert.equal(seqB, 2, "illegal cross-node write after rebuild was blocked before reaching node-rec-b");
  } finally {
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBrainHost Leader Failover & HTTP Server Isolation: finalizeParentSubagentCalls, readonly observation close, and 409/GET routes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-failover-http-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [{ name: "node-fo", url: "http://127.0.0.1:19406", token: "tok" }],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    t.mock.method(globalThis, "fetch", async (input: any) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: "ep-fo",
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/status") {
        return new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const token = store.info.ownerToken!;
    const coord = new StageCoordinator(store, token);

    // 1. Seed parent1 interrupted mid-batch of 4 tasks:
    //    - child 0: already retired (succeeded)
    //    - child 1: crashed mid-readonly observation (/fs/stat with taskId, zero commandSeq) + call_only invocation -> auto-retires!
    //    - child 2: crashed mid-mutating /write (404 on /command/status) -> stays unresolved!
    //    - child 3: never created before failover!
    const parent1Id = "parent-failover-1";
    await store.createSession(parent1Id, { cwd: dir, model: hostModel, tools: ["subagent", "node_write"], systemPrompt: "" }, token);
    const parent1User = { role: "user", content: "run 4 tasks", timestamp: 10 };
    await coord.commit(parent1Id, "main", "user_message", parent1User, parent1User, "p1-u1");
    const subArgs = {
      tasks: [
        { name: "done-child", task: "t0" },
        { name: "obs-child", task: "t1" },
        { name: "mut-child", mode: "act", nodes: ["node-fo"], task: "t2" },
        { name: "uncreated-child", task: "t3" },
      ],
    };
    const parent1Asst = {
      role: "assistant",
      content: [{ type: "toolCall", id: "p1-sub-tc", name: "subagent", arguments: subArgs }],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 20,
    };
    await coord.commit(parent1Id, "main", "assistant_message", parent1Asst, parent1Asst, "p1-a1");
    await coord.commit(parent1Id, "main", "tool_call", { toolCallId: "p1-sub-tc", toolName: "subagent", input: subArgs }, undefined, "p1-call-stage");

    const p1CallInstanceId = invocationId("p1-a1", "p1-sub-tc");
    const child0Id = deterministicSubagentSessionId(parent1Id, p1CallInstanceId, 0);
    const child1Id = deterministicSubagentSessionId(parent1Id, p1CallInstanceId, 1);
    const child2Id = deterministicSubagentSessionId(parent1Id, p1CallInstanceId, 2);
    const child3Id = deterministicSubagentSessionId(parent1Id, p1CallInstanceId, 3);

    // Seed child 0 (retired)
    await store.createSession(
      child0Id,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_list"],
        subagent: {
          parentSessionId: parent1Id,
          parentCallInstanceId: p1CallInstanceId,
          parentToolCallId: "p1-sub-tc",
          index: 0,
          name: "done-child",
          mode: "readonly",
          effectiveTools: ["node_list"],
          maxTurns: 4,
          deadlineAt: 999999,
          createdAt: 25,
          completedAt: 30,
          state: "retired",
          closing: true,
          terminalStatus: "succeeded",
          summary: "Child 0 preserved summary",
          turnsUsed: 1,
        },
      },
      token,
    );
    const c0Asst = {
      role: "assistant",
      content: [{ type: "text", text: "Child 0 preserved full report." }],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "stop",
      timestamp: 29,
    };
    await coord.commit(child0Id, "main", "assistant_message", c0Asst, c0Asst, "c0-a1");

    // Seed child 1 (running with unfinished readonly /fs/stat node_request + call_only invocation)
    await store.createSession(
      child1Id,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_fs", "node_list"],
        subagent: {
          parentSessionId: parent1Id,
          parentCallInstanceId: p1CallInstanceId,
          parentToolCallId: "p1-sub-tc",
          index: 1,
          name: "obs-child",
          mode: "readonly",
          effectiveTools: ["node_fs", "node_list"],
          maxTurns: 4,
          deadlineAt: 999999,
          createdAt: 25,
          state: "running",
        },
      },
      token,
    );
    const c1Asst = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1-stat", name: "node_fs", arguments: { node: "node-fo", action: "stat", path: "/etc" } },
        { type: "toolCall", id: "c1-callonly", name: "node_list", arguments: { node: "node-fo", path: "/var" } },
      ],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 26,
    };
    await coord.commit(child1Id, "main", "assistant_message", c1Asst, c1Asst, "c1-a1");
    await coord.commit(child1Id, "main", "tool_call", { toolCallId: "c1-stat", toolName: "node_fs", input: c1Asst.content[0].arguments }, undefined, "c1-tc-stat");
    await coord.commit(
      child1Id,
      "main",
      "node_request",
      {
        toolCallId: "c1-stat",
        callInstanceId: "c1-tc-stat",
        node: "node-fo",
        targetUrl: "http://127.0.0.1:19406",
        pathname: "/fs/stat",
        method: "POST",
        serializedBody: JSON.stringify({ path: "/etc" }),
        supervisorBootId: "boot-fo",
        executorGeneration: "gen-fo",
        taskId: "task-ro-stat-1",
        readonlyTicket: "ro-ticket-1",
      },
      undefined,
      "c1-req-stat",
    );
    await coord.commit(child1Id, "main", "tool_call", { toolCallId: "c1-callonly", toolName: "node_list", input: c1Asst.content[1].arguments }, undefined, "c1-tc-callonly");

    // Seed child 2 (running with unverified mutating /write commandSeq=1)
    await store.createSession(
      child2Id,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_write"],
        subagent: {
          parentSessionId: parent1Id,
          parentCallInstanceId: p1CallInstanceId,
          parentToolCallId: "p1-sub-tc",
          index: 2,
          name: "mut-child",
          mode: "act",
          allowedNodes: ["node-fo"],
          effectiveTools: ["node_write"],
          maxTurns: 4,
          deadlineAt: 999999,
          createdAt: 25,
          state: "running",
        },
      },
      token,
    );
    const c2Asst = {
      role: "assistant",
      content: [{ type: "toolCall", id: "c2-write", name: "node_write", arguments: { node: "node-fo", path: "/x", content: "y" } }],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 26,
    };
    await coord.commit(child2Id, "main", "assistant_message", c2Asst, c2Asst, "c2-a1");
    await coord.commit(child2Id, "main", "tool_call", { toolCallId: "c2-write", toolName: "node_write", input: c2Asst.content[0].arguments }, undefined, "c2-tc-write");
    await coord.commit(
      child2Id,
      "main",
      "node_request",
      {
        toolCallId: "c2-write",
        callInstanceId: "c2-tc-write",
        node: "node-fo",
        targetUrl: "http://127.0.0.1:19406",
        pathname: "/write",
        method: "POST",
        journalEpoch: "ep-fo",
        serializedBody: JSON.stringify({
          commandId: "c2-write",
          commandSessionId: child2Id,
          streamId: "node:node-fo",
          commandSeq: 1,
          path: "/x",
          content: "y",
        }),
      },
      undefined,
      "c2-req-write",
    );

    // 2. Also seed parent2 interrupted in call_only window (assistant_message committed BEFORE tool_call stage)
    const parent2Id = "parent-callonly-2";
    await store.createSession(parent2Id, { cwd: dir, model: hostModel, tools: ["subagent"], systemPrompt: "" }, token);
    const p2User = { role: "user", content: "quick check", timestamp: 10 };
    await coord.commit(parent2Id, "main", "user_message", p2User, p2User, "p2-u1");
    const p2Asst = {
      role: "assistant",
      content: [{ type: "toolCall", id: "p2-sub-tc", name: "subagent", arguments: { task: "check node" } }],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 15,
    };
    await coord.commit(parent2Id, "main", "assistant_message", p2Asst, p2Asst, "p2-a1");

    // Advance term and start takeover Host!
    store.advanceTerm("term-failover-2", 2);
    store.recoveryViewCalls.length = 0;

    const models = await createTestModels(dir);
    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = () =>
          streamResponse([{ type: "text", text: `Takeover resumed ${session.sessionId} cleanly.` }]);
      },
    });
    await host.start();

    // Uncreated child3Id must NEVER have recoveryView called (zero 404 errors)!
    assert.equal(store.recoveryViewCalls.includes(child3Id), false);
    const sessionsAfter = await store.listSessions();
    assert.equal(sessionsAfter.find((s) => s.sessionId === child1Id)?.config.subagent.state, "retired");
    assert.equal(sessionsAfter.find((s) => s.sessionId === child2Id)?.config.subagent.state, "unresolved");

    // Both parent1 and parent2 received deterministic failover tool_results and resumed cleanly!
    await until(async () => {
      const h1 = await store.readHistory(parent1Id, "main");
      const h2 = await store.readHistory(parent2Id, "main");
      return (
        h1.entries.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes(`Takeover resumed ${parent1Id}`)) &&
        h2.entries.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes(`Takeover resumed ${parent2Id}`))
      );
    }, "takeover completion of parent1 and parent2");

    const p1History = (await store.readHistory(parent1Id, "main")).entries as any[];
    const p1SubToolRes = p1History.find((m) => m.role === "toolResult" && m.toolCallId === "p1-sub-tc");
    assert.equal(p1SubToolRes.isError, true);
    assert.equal(p1SubToolRes.details.status, "unknown_outcome");
    assert.equal(p1SubToolRes.details.recoveredAfterFailover, true);
    assert.match(p1SubToolRes.content[0].text, /Child 0 preserved full report/);
    assert.match(p1SubToolRes.content[0].text, /c2-req-write/);
    assert.match(p1SubToolRes.content[0].text, /not created before Brain leader failover/);

    // 3. Test createBrainHostServer HTTP isolation in-memory (zero TCP listen!)
    const server = createBrainHostServer(host, "secret-host-token");

    // 409 on reserved session namespaces in POST /sessions
    const badRuntime = await invokeServer(
      server,
      "POST",
      "/sessions",
      { sessionId: "runtime:node:alpha", config: {} },
      { authorization: "Bearer secret-host-token" },
    );
    assert.equal(badRuntime.status, 409);

    const badSubCreate = await invokeServer(
      server,
      "POST",
      "/sessions",
      { sessionId: child3Id, config: {} },
      { authorization: "Bearer secret-host-token" },
    );
    assert.equal(badSubCreate.status, 409);

    // 409 on external mutation endpoints for subagent-<32hex>
    for (const action of ["input", "resume", "abort", "config", "clear-queue"]) {
      const res = await invokeServer(
        server,
        "POST",
        `/sessions/${child0Id}/${action}`,
        { text: "hi", operationId: "op-1" },
        { authorization: "Bearer secret-host-token" },
      );
      assert.equal(res.status, 409, `expected 409 on POST /sessions/:subId/${action}`);
    }

    // GET /sessions hides subagents by default
    const defaultList = await invokeServer(server, "GET", "/sessions", undefined, {
      authorization: "Bearer secret-host-token",
    });
    assert.equal(defaultList.status, 200);
    assert.equal(defaultList.body.sessions.some((s: any) => isSubagentSessionId(s.sessionId)), false);
    assert.equal(defaultList.body.sessions.length, 2); // parent1 + parent2

    // GET /sessions?includeSubagents=1 includes unloaded retired/unresolved subagents from config.subagent
    const withSubs = await invokeServer(server, "GET", "/sessions?includeSubagents=1", undefined, {
      authorization: "Bearer secret-host-token",
    });
    assert.equal(withSubs.status, 200);
    const c0Summary = withSubs.body.sessions.find((s: any) => s.sessionId === child0Id);
    assert.ok(c0Summary);
    assert.equal(c0Summary.parentSessionId, parent1Id);
    assert.equal(c0Summary.subagentState, "retired");
    assert.equal(c0Summary.terminalStatus, "succeeded");
    assert.equal(c0Summary.summary.firstMessage, "Child 0 preserved summary");

    // GET /sessions?parentSessionId=<parent1Id> filters strictly to parent1Id's subagents
    const byParent = await invokeServer(
      server,
      "GET",
      `/sessions?parentSessionId=${encodeURIComponent(parent1Id)}`,
      undefined,
      { authorization: "Bearer secret-host-token" },
    );
    assert.equal(byParent.status, 200);
    assert.equal(byParent.body.sessions.length, 3);
    assert.ok(byParent.body.sessions.every((s: any) => s.parentSessionId === parent1Id));
  } finally {
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("tryFastReconcileSubagentOperations reconciles /bg/start (with /job/cancel + backgrounded:false) and composite /transfer/upload/*", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-fastrec-bg-xfer-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [{ name: "node-fast", url: "http://127.0.0.1:19407", token: "tok" }],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    const jobCancels: any[] = [];
    const uploadProbes: any[] = [];

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/health") {
        return new Response(JSON.stringify({ journalEpoch: "ep-fast", capabilities: ["command-journal-v1", "journal-epoch-v1"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/job/cancel") {
        jobCancels.push(body);
        return new Response(JSON.stringify({ status: "canceled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/transfer/upload/status") {
        uploadProbes.push(body);
        return new Response(JSON.stringify({ uploadId: body.uploadId, status: "committed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/command/status") {
        if (body.commandId === "cmd-bg-1") {
          return new Response(
            JSON.stringify({ status: "canceled", commandId: "cmd-bg-1", journalEpoch: "ep-fast", bgId: "bg-fast-9" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.commandId === "cmd-xfer-1") {
          return new Response(
            JSON.stringify({ status: "succeeded", commandId: "cmd-xfer-1", journalEpoch: "ep-fast" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const token = store.info.ownerToken!;
    const coord = new StageCoordinator(store, token);
    const subId = deterministicSubagentSessionId("parent-fast", "call-fast", 0);

    await store.createSession(
      subId,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_exec", "node_transfer"],
        subagent: {
          parentSessionId: "parent-fast",
          parentCallInstanceId: "call-fast",
          parentToolCallId: "tc-fast",
          index: 0,
          name: "fast-reconcile-child",
          mode: "act",
          allowedNodes: ["node-fast"],
          effectiveTools: ["node_exec", "node_transfer"],
          maxTurns: 4,
          deadlineAt: 999999,
          createdAt: 10,
          state: "running",
        },
      },
      token,
    );

    const asst = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "cmd-bg-1", name: "node_exec", arguments: { node: "node-fast", command: "pytest" } },
        {
          type: "toolCall",
          id: "cmd-xfer-1",
          name: "node_transfer",
          arguments: { sourceNode: "node-fast", sourcePath: "/a", targetNode: "node-fast", targetPath: "/b" },
        },
      ],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 15,
    };
    await coord.commit(subId, "main", "assistant_message", asst, asst, "fast-a1");

    // 1. /bg/start request
    await coord.commit(subId, "main", "tool_call", { toolCallId: "cmd-bg-1", toolName: "node_exec", input: asst.content[0].arguments }, undefined, "fast-tc-bg");
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "cmd-bg-1",
        node: "node-fast",
        targetUrl: "http://127.0.0.1:19407",
        pathname: "/bg/start",
        method: "POST",
        journalEpoch: "ep-fast",
        serializedBody: JSON.stringify({
          commandId: "cmd-bg-1",
          commandSessionId: subId,
          streamId: "node:node-fast",
          commandSeq: 1,
          command: "pytest",
        }),
      },
      undefined,
      "fast-req-bg",
    );

    // 2. Composite /transfer/upload/start + /transfer/upload/finish
    await coord.commit(subId, "main", "tool_call", { toolCallId: "cmd-xfer-1", toolName: "node_transfer", input: asst.content[1].arguments }, undefined, "fast-tc-xfer");
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "cmd-xfer-1",
        node: "node-fast",
        targetUrl: "http://127.0.0.1:19407",
        pathname: "/transfer/upload/start",
        method: "POST",
        journalEpoch: "ep-fast",
        serializedBody: JSON.stringify({
          commandId: "cmd-xfer-1",
          commandSessionId: subId,
          streamId: "node:node-fast",
          commandSeq: 2,
          uploadId: "upl-99",
          path: "/b",
        }),
      },
      undefined,
      "fast-req-xfer-start",
    );
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "cmd-xfer-1",
        node: "node-fast",
        targetUrl: "http://127.0.0.1:19407",
        pathname: "/transfer/upload/finish",
        method: "POST",
        journalEpoch: "ep-fast",
        serializedBody: JSON.stringify({
          commandId: "cmd-xfer-1",
          commandSessionId: subId,
          streamId: "node:node-fast",
          commandSeq: 2,
          uploadId: "upl-99",
        }),
      },
      undefined,
      "fast-req-xfer-finish",
    );

    store.advanceTerm("term-fast-2", 2);
    const models = await createTestModels(dir);
    host = new ManagedBrainHost({ store, cwd: dir, agentDir: dir, llmProvider: models });
    await host.start();

    assert.deepEqual(jobCancels, [{ commandId: "cmd-bg-1" }]);
    assert.deepEqual(uploadProbes, [{ uploadId: "upl-99" }]);

    const afterView = await store.recoveryView(subId);
    assert.equal(afterView.config.subagent.state, "retired");
    const bgRes = (afterView.history.entries as any[]).find((m) => m.role === "toolResult" && m.toolCallId === "cmd-bg-1");
    assert.ok(bgRes);
    assert.equal(bgRes.details.backgrounded, false);
    assert.equal(bgRes.details.fastReconciled, true);
    const xferRes = (afterView.history.entries as any[]).find((m) => m.role === "toolResult" && m.toolCallId === "cmd-xfer-1");
    assert.ok(xferRes);
    assert.equal(xferRes.isError, false);
  } finally {
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});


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


test("Audit Regressions (P0 #2): StageCommitUnavailableError aborts sibling subagents, leaks zero semaphore slots, and tool.ts throws barrier error when host missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-sem-barrier-"));
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;
  const keepAlive = setInterval(() => {}, 1_000);

  try {
    const models = await createTestModels(dir);
    let siblingAborted = false;

    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context, options) => {
          const sys = String(context.systemPrompt ?? "");
          if (sys.includes('"slow-sibling"')) {
            const stream = createAssistantMessageEventStream();
            const onAbort = () => {
              siblingAborted = true;
              stream.push({
                type: "error",
                reason: "aborted",
                error: {
                  role: "assistant",
                  content: [{ type: "text", text: "" }],
                  api: hostModel.api,
                  provider: hostModel.provider,
                  model: hostModel.id,
                  stopReason: "aborted",
                  errorMessage: "aborted",
                  timestamp: Date.now(),
                  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                },
              });
            };
            if (options?.signal?.aborted) onAbort();
            else options?.signal?.addEventListener("abort", onAbort, { once: true });
            return stream;
          }
          return streamResponse([{ type: "text", text: "ok" }]);
        };
      },
    });

    await host.start();
    const parentId = await host.createSession({ model: hostModel });

    // Inject StageCommitUnavailableError when child 1 tries to create its session (after child 0 is already streaming)!
    const origCreate = store.createSession.bind(store);
    let injected = false;
    store.createSession = async (sessionId, config, ownerToken) => {
      if (!injected && config?.subagent?.name === "barrier-child") {
        injected = true;
        // Wait 40ms so slow-sibling (index 0) is actively streaming when barrier hits!
        await new Promise((r) => setTimeout(r, 40));
        throw new StageCommitUnavailableError(sessionId, new Error("injected Raft quorum loss"));
      }
      return origCreate(sessionId, config, ownerToken);
    };

    assert.equal(globalSubagentSemaphore.activeCount, 0);
    await assert.rejects(
      () =>
        host!.runSubagentBatch(parentId, "barrier-batch-1", [
          {
            index: 0,
            name: "slow-sibling",
            task: "wait until canceled by batchAbort",
            mode: "readonly",
            effectiveTools: ["node_list"],
            model: hostModel,
            thinkingLevel: "off",
            timeoutMs: 10_000,
            maxTurns: 2,
          },
          {
            index: 1,
            name: "barrier-child",
            task: "fail raft commit",
            mode: "readonly",
            effectiveTools: ["node_list"],
            model: hostModel,
            thinkingLevel: "off",
            timeoutMs: 10_000,
            maxTurns: 2,
          },
        ]),
      (err: any) => {
        assert.equal(err?.code, "STAGE_COMMIT_UNAVAILABLE");
        return true;
      },
    );

    assert.equal(siblingAborted, true, "sibling subagent must be aborted when a peer hits StageCommitUnavailableError");
    assert.equal(globalSubagentSemaphore.activeCount, 0, "globalSubagentSemaphore must have zero leaked slots");

    // Also verify tool.ts throws StageCommitUnavailableError when isManagedBrain() is true but no ManagedBrainHost owns parentId
    const toolDef = createSubagentToolDefinition({
      getThinkingLevel: () => "off",
      getActiveTools: () => ["node_list"],
    } as any);
    const oldManagedEnv = process.env.HECATOS_MANAGED_BRAIN;
    process.env.HECATOS_MANAGED_BRAIN = "1";
    try {
      await assert.rejects(
        () =>
          toolDef.execute(
            "tc-orphan",
            { task: "test" },
            undefined,
            undefined,
            {
              sessionId: "unregistered-managed-parent-id",
              cwd: dir,
              model: hostModel,
              thinkingLevel: "off",
              getBranch: () => [],
              resolveModel: () => hostModel,
            },
          ),
        (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
      );
    } finally {
      if (oldManagedEnv === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
      else process.env.HECATOS_MANAGED_BRAIN = oldManagedEnv;
    }
  } finally {
    clearInterval(keepAlive);
    await host?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Audit Regressions (P0 #3 & #4): v2 multi-request fast reconcile ([/health, /write] + [/bg/start, /bg/status]) and partial multi-file transfer_plan -> isError:true", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-v2-partial-xfer-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;
  const keepAlive = setInterval(() => {}, 1_000);

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [
          { name: "node-v2-a", url: "http://127.0.0.1:19408", token: "tok" },
          { name: "node-v2-b", url: "http://127.0.0.1:19409", token: "tok" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let bgStatusPolls = 0;

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const epoch = url.port === "19408" ? "ep-v2-a" : "ep-v2-b";

      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: epoch,
            capabilities: ["command-journal-v1", "journal-epoch-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/job/cancel") {
        return new Response(JSON.stringify({ status: "canceled" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/transfer/upload/status") {
        return new Response(JSON.stringify({ uploadId: body.uploadId, status: "committed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/command/status") {
        if (body.commandId === "v2-write-cmd") {
          return new Response(
            JSON.stringify({ status: "succeeded", commandId: "v2-write-cmd", journalEpoch: "ep-v2-a" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.commandId === "v2-bg-cmd") {
          bgStatusPolls++;
          // Return "running" for the first 3 polls so the widened 6×60ms window is exercised on poll 4!
          const st = bgStatusPolls < 4 ? "running" : "canceled";
          return new Response(
            JSON.stringify({ status: st, commandId: "v2-bg-cmd", journalEpoch: "ep-v2-a", bgId: "bg-v2-1" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.commandId === "xfer-2file:file:1") {
          return new Response(
            JSON.stringify({ status: "succeeded", commandId: "xfer-2file:file:1", journalEpoch: "ep-v2-b" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const token = store.info.ownerToken!;
    const coord = new StageCoordinator(store, token);
    const subId = deterministicSubagentSessionId("parent-v2", "call-v2", 0);

    await store.createSession(
      subId,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_write", "node_exec", "node_transfer", "node_status"],
        subagent: {
          parentSessionId: "parent-v2",
          parentCallInstanceId: "call-v2",
          parentToolCallId: "tc-v2",
          index: 0,
          name: "v2-fast-child",
          mode: "act",
          allowedNodes: ["node-v2-a", "node-v2-b"],
          effectiveTools: ["node_write", "node_exec", "node_transfer", "node_status"],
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
        { type: "toolCall", id: "v2-write-cmd", name: "node_write", arguments: { node: "node-v2-a", path: "/a", content: "1" } },
        { type: "toolCall", id: "v2-bg-cmd", name: "node_exec", arguments: { node: "node-v2-a", command: "sleep 5" } },
        {
          type: "toolCall",
          id: "xfer-2file",
          name: "node_transfer",
          arguments: { sourceNode: "node-v2-a", sourcePath: "/dir", targetNode: "node-v2-b", targetPath: "/dst", recursive: true },
        },
      ],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 15,
    };
    await coord.commit(subId, "main", "assistant_message", asst, asst, "v2-a1");
    const xferCallId = invocationId("v2-a1", "xfer-2file");

    // Call 1: v2 node_write commits [/health (readonlyTicket), /write (commandSeq=1)]
    await coord.commit(subId, "main", "tool_call", { toolCallId: "v2-write-cmd", toolName: "node_write", input: asst.content[0].arguments }, undefined, "v2-tc-w");
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "v2-write-cmd",
        node: "node-v2-a",
        targetUrl: "http://127.0.0.1:19408",
        pathname: "/health",
        method: "POST",
        serializedBody: "{}",
        supervisorBootId: "boot-v2",
        executorGeneration: "gen-v2",
        taskId: "ro-health-task-1",
        readonlyTicket: "ro-t1",
      },
      undefined,
      "v2-req-health",
    );
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "v2-write-cmd",
        node: "node-v2-a",
        targetUrl: "http://127.0.0.1:19408",
        pathname: "/write",
        method: "POST",
        journalEpoch: "ep-v2-a",
        serializedBody: JSON.stringify({
          commandId: "v2-write-cmd",
          commandSessionId: subId,
          streamId: "node:node-v2-a",
          commandSeq: 1,
          path: "/a",
          content: "1",
        }),
      },
      undefined,
      "v2-req-write",
    );

    // Call 2: v2 node_exec with execution-offer-v1 commits [/bg/start (commandSeq=2), /bg/status (readonlyTicket)]
    await coord.commit(subId, "main", "tool_call", { toolCallId: "v2-bg-cmd", toolName: "node_exec", input: asst.content[1].arguments }, undefined, "v2-tc-bg");
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "v2-bg-cmd",
        node: "node-v2-a",
        targetUrl: "http://127.0.0.1:19408",
        pathname: "/bg/start",
        method: "POST",
        journalEpoch: "ep-v2-a",
        serializedBody: JSON.stringify({
          commandId: "v2-bg-cmd",
          commandSessionId: subId,
          streamId: "node:node-v2-a",
          commandSeq: 2,
          command: "sleep 5",
        }),
      },
      undefined,
      "v2-req-bg-start",
    );
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "v2-bg-cmd",
        node: "node-v2-a",
        targetUrl: "http://127.0.0.1:19408",
        pathname: "/bg/status",
        method: "POST",
        serializedBody: JSON.stringify({ bgId: "bg-v2-1" }),
        supervisorBootId: "boot-v2",
        executorGeneration: "gen-v2",
        taskId: "ro-bgstatus-task-2",
        executionTicket: "ro-t2",
      },
      undefined,
      "v2-req-bg-status",
    );

    // Call 3: Recursive 2-file node_transfer with transfer_plan; file 1 committed succeeded, file 2 never started!
    await coord.commit(subId, "main", "tool_call", { toolCallId: "xfer-2file", toolName: "node_transfer", input: asst.content[2].arguments }, undefined, "v2-tc-xfer");
    await coord.commit(
      subId,
      "main",
      "context_change",
      {
        toolCallId: "xfer-2file",
        callInstanceId: xferCallId,
        action: "transfer_plan",
        sourceNode: "node-v2-a",
        targetNode: "node-v2-b",
        directory: true,
        files: [
          { sourcePath: "/dir/f1", relativePath: "f1", targetPath: "/dst/f1", subId: "xfer-2file:file:1" },
          { sourcePath: "/dir/f2", relativePath: "f2", targetPath: "/dst/f2", subId: "xfer-2file:file:2" },
        ],
      },
      undefined,
      "v2-xfer-plan",
    );
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "xfer-2file",
        node: "node-v2-b",
        targetUrl: "http://127.0.0.1:19409",
        pathname: "/transfer/upload/start",
        method: "POST",
        journalEpoch: "ep-v2-b",
        serializedBody: JSON.stringify({
          commandId: "xfer-2file:file:1",
          commandSessionId: subId,
          streamId: "node:node-v2-b",
          commandSeq: 1,
          uploadId: "upl-f1",
          path: "/dst/f1",
        }),
      },
      undefined,
      "v2-xfer-f1-start",
    );
    await coord.commit(
      subId,
      "main",
      "node_request",
      {
        toolCallId: "xfer-2file",
        node: "node-v2-b",
        targetUrl: "http://127.0.0.1:19409",
        pathname: "/transfer/upload/commit",
        method: "POST",
        journalEpoch: "ep-v2-b",
        serializedBody: JSON.stringify({
          commandId: "xfer-2file:file:1",
          commandSessionId: subId,
          streamId: "node:node-v2-b",
          commandSeq: 1,
          uploadId: "upl-f1",
        }),
      },
      undefined,
      "v2-xfer-f1-commit",
    );

    store.advanceTerm("term-v2-takeover", 2);
    const models = await createTestModels(dir);
    host = new ManagedBrainHost({ store, cwd: dir, agentDir: dir, llmProvider: models });
    await host.start();

    assert.equal(bgStatusPolls, 4, "widened 6×60ms /bg/start poll loop caught settlement on poll 4");

    const afterView = await store.recoveryView(subId);
    assert.equal(afterView.config.subagent.state, "retired");
    const history = afterView.history.entries as any[];

    const writeRes = history.find((m) => m.role === "toolResult" && m.toolCallId === "v2-write-cmd");
    assert.equal(writeRes?.isError, false);
    const bgRes = history.find((m) => m.role === "toolResult" && m.toolCallId === "v2-bg-cmd");
    assert.equal(bgRes?.details?.backgrounded, false);

    // Partial 2-file transfer MUST commit isError: true (never falsely succeeded!)
    const xferRes = history.find((m) => m.role === "toolResult" && m.toolCallId === "xfer-2file");
    assert.ok(xferRes);
    assert.equal(xferRes.isError, true, "partial 2-file transfer_plan must be marked isError:true");
    assert.equal(xferRes.details.partialTransfer, true);
  } finally {
    clearInterval(keepAlive);
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Audit Regressions (P0 #5 & #6): slow recoverTransport (>90ms) succeeds without 40ms break, and reconcile() restores subagent reservations BEFORE runtime.open()", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-slowrec-fencetiming-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host1: ManagedBrainHost | undefined;
  let host2: ManagedBrainHost | undefined;

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [
          { name: "node-slow-rec", url: "http://127.0.0.1:19410", token: "tok" },
          { name: "node-fence-order", url: "http://127.0.0.1:19411", token: "tok" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let failOnce = true;
    let seqSlow = 1;
    let savedCmdId = "";

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: "ep-sr",
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        return new Response(JSON.stringify({ nextSeq: seqSlow, lastSeq: seqSlow - 1, journalEpoch: "ep-sr" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/write") {
        seqSlow = Number(body.commandSeq) + 1;
        if (failOnce) {
          failOnce = false;
          savedCmdId = body.commandId;
          throw new Error("drop HTTP response to trigger recoverTransport");
        }
        return new Response(
          JSON.stringify({ path: body.path, bytes: 2, status: "succeeded", commandId: body.commandId, resultMode: "inline", resultState: "ready", captureComplete: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/status") {
        if (url.port === "19411") {
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({ status: "succeeded", commandId: savedCmdId, journalEpoch: "ep-sr", result: JSON.stringify({ path: "/sr.txt", bytes: 2, status: "succeeded" }) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected path: ${url.pathname}`);
    });

    // Inject 100ms delay in recoveryView during recoverTransport (after sessions.delete!)
    const origRecoveryView = store.recoveryView.bind(store);
    let slowRebuildTriggered = false;
    store.recoveryView = async (sessionId: string) => {
      if (isSubagentSessionId(sessionId) && !failOnce && !slowRebuildTriggered) {
        slowRebuildTriggered = true;
        await new Promise((r) => setTimeout(r, 100)); // > 2x old 40ms missingCount timeout!
      }
      return origRecoveryView(sessionId);
    };

    const models = await createTestModels(dir);
    host1 = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context) => {
          const msgText = JSON.stringify(context.messages);
          const match = /operationRef\\?":\\?"([0-9a-f-]{36})/.exec(msgText);
          if (match) {
            const opRef = match[1];
            const observed = context.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "sr-obs");
            const adopted = context.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "sr-adopt");
            if (!observed) {
              return streamResponse([{ type: "toolCall", id: "sr-obs", name: "node_status", arguments: { operationRef: opRef } }]);
            }
            if (!adopted) {
              return streamResponse([{ type: "toolCall", id: "sr-adopt", name: "node_write", arguments: { recovery: { operationRef: opRef, action: "adopt" } } }]);
            }
            return streamResponse([{ type: "text", text: "Recovered after 100ms rebuild window!" }]);
          }
          return streamResponse([
            { type: "toolCall", id: "sr-w1", name: "node_write", arguments: { node: "node-slow-rec", path: "/sr.txt", content: "hi" } },
          ]);
        };
      },
    });

    await host1.start();
    const parentId = await host1.createSession({ model: hostModel });

    const [slowRecOutcome] = await host1.runSubagentBatch(parentId, "slow-rec-call", [
      {
        index: 0,
        name: "slow-rec-sub",
        task: "write /sr.txt",
        mode: "act",
        allowedNodes: ["node-slow-rec"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 10_000,
        maxTurns: 4,
      },
    ]);

    assert.equal(slowRebuildTriggered, true);
    assert.equal(slowRecOutcome.status, "succeeded");
    assert.equal(slowRecOutcome.output, "Recovered after 100ms rebuild window!");

    await host1.stop();
    host1 = undefined;

    // Part B (P0 #6): Seed a running subagent with an unverified /write (404 on node-fence-order)
    // and verify reconcile() reconciles nonRetiredSubagents BEFORE calling host2.runtime.open(token)!
    const token2 = "term-order-2";
    store.advanceTerm(token2, 2);
    const coord2 = new StageCoordinator(store, token2);
    const fenceSubId = deterministicSubagentSessionId(parentId, "fence-order-call", 0);
    await store.createSession(
      fenceSubId,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_write", "node_status"],
        subagent: {
          parentSessionId: parentId,
          parentCallInstanceId: "fence-order-call",
          parentToolCallId: "tc-fo",
          index: 0,
          name: "fence-order-sub",
          mode: "act",
          allowedNodes: ["node-fence-order"],
          effectiveTools: ["node_write", "node_status"],
          maxTurns: 3,
          deadlineAt: 999999,
          createdAt: 10,
          state: "running",
        },
      },
      token2,
    );
    const foAsst = {
      role: "assistant",
      content: [{ type: "toolCall", id: "fo-w1", name: "node_write", arguments: { node: "node-fence-order", path: "/f", content: "1" } }],
      api: hostModel.api,
      provider: hostModel.provider,
      model: hostModel.id,
      stopReason: "toolUse",
      timestamp: 20,
    };
    await coord2.commit(fenceSubId, "main", "assistant_message", foAsst, foAsst, "fo-a1");
    await coord2.commit(fenceSubId, "main", "tool_call", { toolCallId: "fo-w1", toolName: "node_write", input: foAsst.content[0].arguments }, undefined, "fo-tc1");
    await coord2.commit(
      fenceSubId,
      "main",
      "node_request",
      {
        toolCallId: "fo-w1",
        node: "node-fence-order",
        targetUrl: "http://127.0.0.1:19411",
        pathname: "/write",
        method: "POST",
        journalEpoch: "ep-sr",
        serializedBody: JSON.stringify({
          commandId: "fo-w1",
          commandSessionId: fenceSubId,
          streamId: "node:node-fence-order",
          commandSeq: 1,
          path: "/f",
          content: "1",
        }),
      },
      undefined,
      "fo-req1",
    );

    host2 = new ManagedBrainHost({ store, cwd: dir, agentDir: dir, llmProvider: models });
    let subagentStateWhenRuntimeOpened: string | undefined;
    const origOpen = host2.runtime.open.bind(host2.runtime);
    host2.runtime.open = (tok: string) => {
      // Synchronously inspect the store's committed config at the exact instant runtime.open(token) runs!
      const sessionsAtOpen = (store as any).configurations.get(fenceSubId);
      subagentStateWhenRuntimeOpened = sessionsAtOpen?.subagent?.state;
      return origOpen(tok);
    };

    await host2.start();
    assert.equal(
      subagentStateWhenRuntimeOpened,
      "unresolved",
      "reconcileSubagentOnTakeover + reservation restoration MUST complete BEFORE runtime.open(token)",
    );
  } finally {
    await host1?.stop();
    await host2?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Audit Regressions (P0 #5 activating race & retire receipt recovery): timeout during restored.activating and transient StageCommitUnavailableError during retirement", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-activating-retire-rec-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;
  const keepAlive = setInterval(() => {}, 1_000);

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({ nodes: [{ name: "node-act-race", url: "http://127.0.0.1:19412", token: "tok" }] }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    let failWriteOnce = true;
    let savedCmd = "";
    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ journalEpoch: "ep-ar", capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        return new Response(JSON.stringify({ nextSeq: 1, lastSeq: 0, journalEpoch: "ep-ar" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/write") {
        if (failWriteOnce) {
          failWriteOnce = false;
          savedCmd = body.commandId;
          throw new Error("drop HTTP response");
        }
        return new Response(JSON.stringify({ path: body.path, bytes: 1, status: "succeeded", commandId: body.commandId }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/command/status") {
        return new Response(
          JSON.stringify({ status: "succeeded", commandId: savedCmd, journalEpoch: "ep-ar" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected path: ${url.pathname}`);
    });

    const models = await createTestModels(dir);
    let takeoverTurnStarted = 0;

    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context, options) => {
          const msgText = JSON.stringify(context.messages);
          if (msgText.includes("继续接替当前会话")) {
            takeoverTurnStarted++;
            // Hang inside restored.activating until aborted by timeout convergence loop!
            const stream = createAssistantMessageEventStream();
            const onAbort = () => {
              stream.push({
                type: "error",
                reason: "aborted",
                error: {
                  role: "assistant",
                  content: [{ type: "text", text: "" }],
                  api: hostModel.api,
                  provider: hostModel.provider,
                  model: hostModel.id,
                  stopReason: "aborted",
                  errorMessage: "aborted",
                  timestamp: Date.now(),
                  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                },
              });
            };
            if (options?.signal?.aborted) onAbort();
            else options?.signal?.addEventListener("abort", onAbort, { once: true });
            return stream;
          }
          if (msgText.includes("QUICK_RETIRE_TEST")) {
            return streamResponse([{ type: "text", text: "Quick child done." }]);
          }
          return streamResponse([
            { type: "toolCall", id: "ar-w1", name: "node_write", arguments: { node: "node-act-race", path: "/ar", content: "1" } },
          ]);
        };
      },
    });

    await host.start();
    const parentId = await host.createSession({ model: hostModel });

    // 1. Timeout firing right while restored.activating (takeoverRun) is streaming -> converges & retires cleanly!
    const [actRaceOut] = await host.runSubagentBatch(parentId, "act-race-call", [
      {
        index: 0,
        name: "act-race-sub",
        task: "trigger recoverTransport then hang in activating",
        mode: "act",
        allowedNodes: ["node-act-race"],
        effectiveTools: ["node_write", "node_status"],
        model: hostModel,
        thinkingLevel: "off",
        timeoutMs: 140,
        maxTurns: 3,
      },
    ]);
    assert.ok(takeoverTurnStarted >= 1);
    assert.equal(actRaceOut.status, "timed_out");
    assert.equal(host.sessions.has(actRaceOut.sessionId), false);
    const actRaceView = await store.recoveryView(actRaceOut.sessionId);
    assert.equal(actRaceView.config.subagent.state, "retired");

    // 2. Transient StageCommitUnavailableError on retire-config schedules receipt recovery & finishes retiring (no zombie!)
    const origCommit = store.commit.bind(store);
    let failRetireOnce = true;
    store.commit = async (stage, expectedHead, ownerToken) => {
      if (failRetireOnce && stage.stageId.endsWith(":retire-config")) {
        failRetireOnce = false;
        throw new Error("simulated transient Raft commit timeout on retire-config");
      }
      return origCommit(stage, expectedHead, ownerToken);
    };

    let targetChildId = "";
    await assert.rejects(
      async () => {
        await host!.runSubagentBatch(parentId, "retire-rec-call", [
          {
            index: 0,
            name: "retire-rec-sub",
            task: "QUICK_RETIRE_TEST",
            mode: "readonly",
            effectiveTools: ["node_list"],
            model: hostModel,
            thinkingLevel: "off",
            timeoutMs: 5_000,
            maxTurns: 2,
          },
        ]);
      },
      (err: any) => {
        targetChildId = String(err?.stageId ?? "").split(":retire-config")[0];
        return err?.code === "STAGE_COMMIT_UNAVAILABLE";
      },
    );

    assert.ok(isSubagentSessionId(targetChildId));
    // Wait for background scheduleReceiptRecovery (~250ms) to finish retiring and unload the subagent!
    await until(
      async () => !host!.sessions.has(targetChildId),
      "background receipt recovery unloading closing subagent",
      4_000,
    );
    const finalView = await store.recoveryView(targetChildId);
    assert.equal(finalView.config.subagent.state, "retired");
  } finally {
    clearInterval(keepAlive);
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Audit 2 Regressions (P0-NEW, P1-NEW-2 & GET /events SSE): zero reconciliation deadlock on concurrent resume+retire, admitSubagentPrompt outage ghost prevention, and SSE/GET /sessions/:id isolation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-mhost-audit2-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const store = new HostTestStore();
  let host: ManagedBrainHost | undefined;
  const keepAlive = setInterval(() => {}, 1_000);

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({ nodes: [{ name: "node-sse", url: "http://127.0.0.1:19415", token: "tok" }] }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    t.mock.method(globalThis, "fetch", async (input: any) => {
      const url = new URL(String(input));
      if (url.pathname === "/list") {
        return new Response(JSON.stringify({ entries: [{ name: "ok.txt", type: "file", size: 2 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    let ghostChildModelCalls = 0;
    const models = await createTestModels(dir);
    host = new ManagedBrainHost({
      store,
      cwd: dir,
      agentDir: dir,
      llmProvider: models,
      configureSession: (session) => {
        session.agent.streamFunction = (_m, context) => {
          const sys = String(context.systemPrompt ?? "");
          if (sys.includes('"ghost-admit-sub"')) {
            ghostChildModelCalls++;
            return streamResponse([{ type: "text", text: "MUST NEVER RUN!" }]);
          }
          if (sys.includes('"sse-child"')) {
            const hasRes = context.messages.some((m: any) => m.role === "toolResult");
            if (!hasRes) {
              return streamResponse([
                { type: "toolCall", id: "sse-list-1", name: "node_list", arguments: { node: "node-sse", path: "/var" } },
              ]);
            }
            return streamResponse([{ type: "text", text: "SSE child done." }]);
          }
          const hasParentRes = context.messages.some((m: any) => m.role === "toolResult");
          if (!hasParentRes) {
            return streamResponse([
              {
                type: "toolCall",
                id: "sse-parent-sub",
                name: "subagent",
                arguments: { tasks: [{ name: "sse-child", mode: "readonly", task: "list /var" }] },
              },
            ]);
          }
          return streamResponse([{ type: "text", text: "SSE parent done." }]);
        };
      },
    });

    await host.start();
    const parentId = await host.createSession({ model: hostModel });

    // --- Test A (P0-NEW): Concurrent scheduleReceiptRecovery -> resume(childId) paused inside reconcileUnresolved
    //     while finalizeAndRetireSubagent(childId) fires concurrently -> ZERO deadlock on host.reconciliation! ---
    const raceChildId = deterministicSubagentSessionId(parentId, "race-deadlock-call", 0);
    await host.createSession(
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_list"],
        subagent: {
          parentSessionId: parentId,
          parentCallInstanceId: "race-deadlock-call",
          parentToolCallId: "tc-rd",
          index: 0,
          name: "race-deadlock-sub",
          mode: "readonly",
          effectiveTools: ["node_list"],
          maxTurns: 2,
          deadlineAt: Date.now() + 60_000,
          createdAt: Date.now(),
          state: "running",
        },
      },
      raceChildId,
    );

    const hostedRace = host.sessions.get(raceChildId)!;
    const origCommit = store.commit.bind(store);

    let enteredReconcile!: () => void;
    let releaseReconcile!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredReconcile = r;
    });
    const releasePromise = new Promise<void>((r) => {
      releaseReconcile = r;
    });

    // Fail one stage commit on raceChildId so StageCoordinator marks it unresolved and arms scheduleReceiptRecovery (250ms),
    // then pause inside reconcileUnresolved's retry commit so finalizeAndRetireSubagent races concurrently!
    const lostStageId = `${raceChildId}:test-lost-stage`;
    let failLostOnce = true;
    let pauseCommitOnReconcile = false;
    store.commit = async (stage, expectedHead, ownerToken) => {
      if (failLostOnce && stage.stageId === lostStageId) {
        failLostOnce = false;
        throw new Error("lost stage ACK before closing");
      }
      if (pauseCommitOnReconcile && stage.stageId === lostStageId) {
        pauseCommitOnReconcile = false;
        enteredReconcile();
        await releasePromise;
      }
      return origCommit(stage, expectedHead, ownerToken);
    };

    // Trigger the lost commit -> arms scheduleReceiptRecovery in non-closing mode!
    await assert.rejects(
      () =>
        hostedRace.coordinator.commit(
          raceChildId,
          "main",
          "external_event",
          { role: "custom", customType: "noop", content: "x", display: false, timestamp: 1 },
          undefined,
          lostStageId,
        ),
      (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
    );
    pauseCommitOnReconcile = true;

    // Wait until scheduleReceiptRecovery's timer fires and resume(raceChildId) is paused inside reconcileUnresolved!
    await enteredPromise;

    // Now fire finalizeAndRetireSubagent(raceChildId) concurrently while resume() holds host.reconciliation!
    const retirePromise = host.finalizeAndRetireSubagent(raceChildId, parentId, {
      abortReason: "timed_out",
      startedAt: Date.now() - 100,
      maxTurns: 2,
    });
    // Give microtasks a turn so finalizeAndRetireSubagent finishes quiescing and queues onto host.reconciliation
    await new Promise((r) => setTimeout(r, 15));

    // Release reconcileUnresolved inside resume(raceChildId)!
    releaseReconcile();

    const raceResult = await Promise.race([
      retirePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("DEADLOCK on host.reconciliation!")), 1_500),
      ),
    ]);
    assert.equal(raceResult.status, "timed_out");
    assert.equal(host.sessions.has(raceChildId), false);

    // Prove host.reconciliation lane is completely healthy by creating another session immediately!
    const verifyHealthySessionId = await host.createSession({ model: hostModel });
    assert.equal(host.sessions.has(verifyHealthySessionId), true);

    // --- Test B (P1-NEW-2): admitSubagentPrompt failing with StageCommitUnavailableError after createSubagentSession
    //     retires childId when receipts recover (even if projection config closing flag is overwritten) and NEVER runs LLM! ---
    const ghostChildId = deterministicSubagentSessionId(parentId, "ghost-admit-call", 0);
    let blockGhostCommits = false;
    store.commit = async (stage, expectedHead, ownerToken) => {
      if (blockGhostCommits && stage.sessionId === ghostChildId) {
        throw new Error("transient Raft outage during admitSubagentPrompt and immediate retire");
      }
      if (stage.sessionId === ghostChildId && stage.kind === "queued_input" && !blockGhostCommits) {
        blockGhostCommits = true;
        throw new Error("transient Raft outage on admitSubagentPrompt");
      }
      return origCommit(stage, expectedHead, ownerToken);
    };

    await assert.rejects(
      () =>
        host!.runSubagentBatch(parentId, "ghost-admit-call", [
          {
            index: 0,
            name: "ghost-admit-sub",
            task: "must never run after admit failure",
            mode: "readonly",
            effectiveTools: ["node_list"],
            model: hostModel,
            thinkingLevel: "off",
            timeoutMs: 10_000,
            maxTurns: 2,
          },
        ]),
      (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
    );

    // Simulate appliedFeed projection.rebuild() wiping in-memory closing flag while Raft was unavailable!
    const ghostLive = host.sessions.get(ghostChildId);
    if (ghostLive?.projection.config?.subagent) {
      delete ghostLive.projection.config.subagent.closing;
    }

    // Restore Raft commits -> background scheduleReceiptRecovery (~250ms) must retire ghostChildId with ZERO model calls!
    blockGhostCommits = false;
    store.commit = origCommit;

    await until(
      async () => !host!.sessions.has(ghostChildId),
      "ghost subagent retired after admitSubagentPrompt outage",
      4_000,
    );
    assert.equal(ghostChildModelCalls, 0, "orphaned subagent must NEVER execute an LLM turn");
    const ghostView = await store.recoveryView(ghostChildId);
    assert.equal(ghostView.config.subagent.state, "retired");

    // --- Test C: GET /events SSE stream filtering + GET /sessions/:unresolvedSubId recovering:true ---
    const server = createBrainHostServer(host, "sse-secret");
    const sseFrames: any[] = [];
    let closeSseListener: (() => void) | undefined;
    const sseReq = Object.assign(Readable.from([]), {
      method: "GET",
      url: "/events",
      headers: { authorization: "Bearer sse-secret" },
    });
    const sseRes: any = {
      destroyed: false,
      writableLength: 0,
      writeHead() {
        return sseRes;
      },
      write(chunk: string | Buffer) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        for (const line of text.split("\n")) {
          if (line.startsWith("data: ")) {
            sseFrames.push(JSON.parse(line.slice("data: ".length)));
          }
        }
        return true;
      },
      once(ev: string, fn: () => void) {
        if (ev === "close") closeSseListener = fn;
      },
      destroy() {
        sseRes.destroyed = true;
      },
    };
    server.emit("request", sseReq as any, sseRes);
    assert.equal(sseFrames[0]?.type, "state");

    await host.admit(parentId, "Trigger SSE subagent run", "op-sse-run", 500);
    await until(async () => {
      const h = await store.readHistory(parentId, "main");
      return h.entries.some((m: any) => m.role === "assistant" && JSON.stringify(m.content).includes("SSE parent done."));
    }, "SSE parent run completion");

    closeSseListener?.();

    const parentSseEvents = sseFrames.filter((f) => f.sessionId === parentId);
    const subSseEvents = sseFrames.filter((f) => typeof f.sessionId === "string" && isSubagentSessionId(f.sessionId));
    assert.ok(parentSseEvents.some((f) => f.type === "message_end"), "parent session SSE frames are emitted");
    assert.ok(
      subSseEvents.some((f) => f.type === "subagent_lifecycle" && f.state === "running") &&
        subSseEvents.some((f) => f.type === "subagent_lifecycle" && f.state === "retired"),
      "subagent_lifecycle running & retired SSE frames are emitted",
    );
    assert.ok(
      subSseEvents.every((f) => f.type === "subagent_lifecycle"),
      `non-lifecycle subagent SSE frames leaked: ${JSON.stringify(subSseEvents.filter((f) => f.type !== "subagent_lifecycle"))}`,
    );

    // Seed an unloaded unresolved subagent and verify GET /sessions/:id reports runtime.recovering === true
    const unresSubId = deterministicSubagentSessionId(parentId, "unres-view-call", 0);
    await store.createSession(
      unresSubId,
      {
        cwd: dir,
        model: hostModel,
        tools: ["node_write"],
        subagent: {
          parentSessionId: parentId,
          parentCallInstanceId: "unres-view-call",
          parentToolCallId: "tc-uv",
          index: 0,
          name: "unres-sub",
          mode: "act",
          allowedNodes: ["node-sse"],
          effectiveTools: ["node_write"],
          maxTurns: 2,
          deadlineAt: 1000,
          createdAt: 500,
          state: "unresolved",
          closing: true,
          terminalStatus: "unknown_outcome",
        },
      },
      store.info.ownerToken!,
    );
    const unresGet = await invokeServer(server, "GET", `/sessions/${unresSubId}`, undefined, {
      authorization: "Bearer sse-secret",
    });
    assert.equal(unresGet.status, 200);
    assert.equal(unresGet.body.runtime.recovering, true);
  } finally {
    clearInterval(keepAlive);
    await host?.stop();
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

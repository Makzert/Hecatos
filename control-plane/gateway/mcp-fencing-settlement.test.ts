import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCommandLanes } from "./command-lanes.ts";
import { healthBlock } from "./health.ts";
import {
  createMcpGatewayHandler,
  MAX_MCP_SESSION_TOOL_INFLIGHT,
  MAX_MCP_STATELESS_TOOL_INFLIGHT,
  MAX_MCP_TOOL_INFLIGHT,
} from "./mcp-server.ts";
import {
  callNode,
  callNodeBestEffortCancel,
  callNodeHostReconcileProbe,
  callNodeSerialized,
  FENCED_NODE_PATHS,
  nodeFailureKind,
  NodeHttpError,
  type NodeConfig,
} from "./node-client.ts";
import { setNodesConfigProvider } from "./nodes-config.ts";
import { observeOperation } from "./recovery.ts";
import { createGatewayServices } from "./runtime.ts";
import { buildGatewayTools, buildRawGatewayTools } from "./tools/index.ts";
import { uploadLocalFileToNode } from "./transfer.ts";
import { isDeterministicPreUpdateFailure, requestAndObserveUpdate } from "./update.ts";
import { AppliedFeed } from "../brain/applied-feed.ts";
import {
  currentNodeFenceToken,
  currentToolStageContext,
  exitNodeFenceToken,
  isDirectGatewayExecution,
  isExplicitWaitGatewayExecution,
  registerSessionExecution,
  registerSessionStageCoordinator,
  unregisterSessionExecution,
  unregisterSessionStageCoordinator,
  withDirectGatewayContext,
  withNodeFenceToken,
  withToolStageContext,
} from "../brain/managed-runtime.ts";
import { ReplicaRuntime } from "../brain/replica-runtime.ts";
import { runDetachedSubagentContext } from "../subagents/detached-context.ts";
import { currentCommandTicket } from "../brain/command-ticket.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import { getSharedGatewayServices } from "../node-gateway.ts";
import {
  createClusterMcpFencer,
  isMcpInternalSessionId,
  MCP_CTRL_COMPACTION_CAPABILITY,
  MCP_CTRL_SESSION_PREFIX,
  MCP_EXEC_SESSION_PREFIX,
  mcpNodeFromSessionId,
  reconcileMcpOperationByOperator,
  withMcpNodeLock,
} from "../brain/mcp-fencing.ts";
import { MemoryBrainStageStore } from "../brain/memory-brain-store.ts";
import { stageHash, type Stage } from "../brain/stage-store.ts";

async function startMockNode(
  t: test.TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
): Promise<NodeConfig> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let parsed: any = {};
      try { parsed = raw ? JSON.parse(raw) : {}; } catch {}
      handler(req, res, parsed);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close").catch(() => {});
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return { name: "rel-node", url: `http://127.0.0.1:${addr.port}`, token: "tok" };
}

function makeFakeCtx(sessionId = "sess-1") {
  return {
    sessionId,
    hasUI: false,
    confirm: async () => true,
    notify: () => {},
    getBranch: () => [],
  } as any;
}


test("Wave 1 [P1-1]: transfer early ticket.admitted() error does not wipe lane.nextSeq and /command/head running transfer-upload is exempted only for locally admitted ticket", async (t) => {
  const lanes = createCommandLanes();
  const dir = await fsp.mkdtemp(join(tmpdir(), "hecatos-transfer-admit-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
  const localFile = join(dir, "payload.bin");
  await fsp.writeFile(localFile, Buffer.from("0123456789abcdef"));
  const { sha256File } = await import("./local-files.ts");
  const sha = await sha256File(localFile);

  let headCalls = 0;
  let headSeq = 0;
  let blockedByOverride: any = undefined;
  let releasePartFail!: () => void;
  const partGate = new Promise<void>((r) => { releasePartFail = r; });
  let partEnteredResolve!: () => void;
  const partEntered = new Promise<void>((r) => { partEnteredResolve = r; });
  const observedWriteSeqs: number[] = [];

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", journalEpoch: "ep-t1", capabilities: ["command-journal-v1", "transfer-v2"] }));
      return;
    }
    if (req.url === "/command/head") {
      headCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        streamId: body.streamId,
        headSeq,
        nextSeq: headSeq + 1,
        ...(blockedByOverride ? { blockedBy: blockedByOverride } : {}),
      }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "up-admit-1", path: body.path, totalBytes: body.totalBytes, sha256: body.sha256 }));
      return;
    }
    if (req.url === "/transfer/upload/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "up-admit-1", ranges: [] }));
      return;
    }
    if (req.url === "/transfer/upload/part") {
      partEnteredResolve();
      void partGate.then(() => {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "part checksum mismatch" }));
      });
      return;
    }
    if (req.url === "/transfer/upload/abort") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ aborted: true }));
      return;
    }
    if (req.url === "/write") {
      observedWriteSeqs.push(body.commandSeq);
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: body.path, bytes: 1, sha256: "ok" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const ctx = { sessionId: "sess-t1", getBranch: () => [] };
  // 1. Start upload (cmd-up-1, seq=1). After /start returns 200, ticket.admitted() advances lane.nextSeq=2 and releases lane!
  const uploadPromise = lanes.enqueueNodeCommand(cfg, ctx, "cmd-up-1", (meta) =>
    uploadLocalFileToNode(cfg, localFile, "/remote/payload.bin", 16, sha, undefined, meta),
  );
  await partEntered;

  // 2. While upload is mid-part (locally admitted!), cmd-write-1 runs concurrently on seq=2!
  const w1 = await lanes.enqueueNodeCommand(cfg, ctx, "cmd-write-1", (meta) =>
    callNode(cfg, "/write", { path: "/remote/w1", content: "a", commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq }),
  );
  assert.equal(w1.meta.commandSeq, 2);

  // 3. Even if lane.nextSeq is reset to force /command/head while cmd-up-1 is locally admitted,
  //    blockedBy(kind: "transfer-upload", status: "running", commandId: "cmd-up-1") MUST be exempted!
  blockedByOverride = { commandId: "cmd-up-1", kind: "transfer-upload", status: "running" };
  // Force a /command/head check via a fresh non-admitted error on a different command:
  await assert.rejects(
    () => lanes.enqueueNodeCommand(cfg, ctx, "cmd-fail-before-admit", async () => { throw new Error("pre-admit failure"); }),
    /pre-admit failure/,
  );
  const headBeforeLocalCheck = headCalls;
  const w2 = await lanes.enqueueNodeCommand(cfg, ctx, "cmd-write-2", (meta) =>
    callNode(cfg, "/write", { path: "/remote/w2", content: "b", commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq }),
  );
  assert.ok(headCalls > headBeforeLocalCheck, "must actually consult /command/head");
  assert.equal(w2.meta.commandSeq, 3);

  // 4. Now let cmd-up-1 fail during /part (after admitted === true): it MUST NOT wipe lane.nextSeq!
  blockedByOverride = undefined;
  releasePartFail();
  await assert.rejects(uploadPromise, /part checksum mismatch/);
  const headBeforePostFail = headCalls;
  const w3 = await lanes.enqueueNodeCommand(cfg, ctx, "cmd-write-3", (meta) =>
    callNode(cfg, "/write", { path: "/remote/w3", content: "c", commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq }),
  );
  assert.equal(headCalls, headBeforePostFail, "admitted upload failure must NOT wipe lane.nextSeq to undefined");
  assert.equal(w3.meta.commandSeq, 4);

  // 5. External/orphaned running transfer-upload (NOT in local pendingTickets) MUST STILL block /command/head!
  lanes.clear();
  blockedByOverride = { commandId: "cmd-external-orphan", kind: "transfer-upload", status: "running" };
  await assert.rejects(
    () => lanes.enqueueNodeCommand(cfg, ctx, "cmd-blocked", (meta) =>
      callNode(cfg, "/write", { path: "/remote/w4", content: "d", commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq }),
    ),
    /blocked by command cmd-external-orphan/,
  );
});

test("Wave 1 [P1-11]: real BrainSession + shared command lanes dual-session 409 node_mutation_busy settlement barrier resumes Session B in <500ms", async (t) => {
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { BrainSession } = await import("../brain/brain-session.ts");
  const { CommittedProjection } = await import("../brain/committed-projection.ts");
  const { createStubLlmProvider } = await import("../brain/llm-provider.ts");
  const { registerSessionExecution } = await import("../brain/managed-runtime.ts");
  const { HecatosToolRegistry } = await import("../runtime/tool-contract.ts");

  const services = getSharedGatewayServices();
  services.commands.clear();
  t.after(() => services.commands.clear());

  let writeCalls = 0;
  const writeSeqs: number[] = [];
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        journalEpoch: "ep-bs",
        capabilities: [
          "command-journal-v1",
          "persistent-results-v1",
          "journal-epoch-v1",
          "mutation-queue-v1",
          "acl-preserve-v1",
          "xattr-preserve-v1",
        ],
      }));
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: 0, nextSeq: 1 }));
      return;
    }
    if (req.url === "/write") {
      writeCalls++;
      writeSeqs.push(body.commandSeq);
      if (writeCalls === 1) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy", retryable: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: body.path, bytes: 2, sha256: "ok" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const nodeCfg: NodeConfig = { ...cfg, name: "bs-barrier-node" };
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const model: any = {
    id: "m-bs",
    name: "M",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "http://127.0.0.1:1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  const makeStream = (msg: any) => {
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      s.push({ type: "start", partial: msg });
      s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
    });
    return s;
  };

  const registry = new HecatosToolRegistry();
  for (const tool of buildRawGatewayTools(services)) registry.register(tool);

  const store = new MemoryStageStore();
  store.setOwner("sess-bs-a", "owner-bs");
  store.setOwner("sess-bs-b", "owner-bs");
  const coordA = new StageCoordinator(store, "owner-bs");
  const coordB = new StageCoordinator(store, "owner-bs");
  const origCommitA = coordA.commit.bind(coordA);
  let toolResultCommitAt = 0;
  let sessionAWriteReturnedAt = 0;
  let toolResultGateResolve!: () => void;
  const toolResultEntered = new Promise<void>((r) => { toolResultGateResolve = r; });
  coordA.commit = async (...args: Parameters<StageCoordinator["commit"]>) => {
    if (args[2] === "tool_result") {
      toolResultGateResolve();
      await new Promise((r) => setTimeout(r, 80));
      const res = await origCommitA(...args);
      toolResultCommitAt = Date.now();
      return res;
    }
    return origCommitA(...args);
  };

  const projA = new CommittedProjection("sess-bs-a", { model, tools: ["node_write"], systemPrompt: "SYS" });
  coordA.onCommitted((c) => projA.applyCommittedStage(c));
  const projB = new CommittedProjection("sess-bs-b", { model, tools: ["node_write"], systemPrompt: "SYS" });
  coordB.onCommitted((c) => projB.applyCommittedStage(c));

  const makeLlm = (toolCallId: string, path: string, onDone: (msgs: any[]) => void) => {
    let turn = 0;
    return createStubLlmProvider([model], (_m, ctx) => {
      turn++;
      if (turn === 1) {
        return makeStream({
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
          content: [{ type: "toolCall", id: toolCallId, name: "node_write", arguments: { node: "bs-barrier-node", path, content: "hi", queueWaitMs: 0 } }],
        });
      }
      onDone(ctx.messages ?? []);
      return makeStream({
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
        content: [{ type: "text", text: "done" }],
      });
    });
  };

  let sessionBToolResult: any;
  const sessionA = new BrainSession({
    sessionId: "sess-bs-a",
    cwd: "/tmp",
    projection: projA,
    coordinator: coordA,
    llmProvider: makeLlm("tc-a1", "/tmp/a", () => { sessionAWriteReturnedAt = Date.now(); }),
    toolRegistry: registry,
    activeTools: ["node_write"],
    model,
    systemPrompt: "SYS",
    backend: { assertReady: async () => {}, assertExecution: () => {}, assertDispatchReady: async () => {}, canConsumeQueue: () => true },
  });
  const sessionB = new BrainSession({
    sessionId: "sess-bs-b",
    cwd: "/tmp",
    projection: projB,
    coordinator: coordB,
    llmProvider: makeLlm("tc-b1", "/tmp/b", (msgs) => {
      sessionBToolResult = msgs.find((m: any) => m.role === "toolResult" && m.toolCallId === "tc-b1");
    }),
    toolRegistry: registry,
    activeTools: ["node_write"],
    model,
    systemPrompt: "SYS",
    backend: { assertReady: async () => {}, assertExecution: () => {}, assertDispatchReady: async () => {}, canConsumeQueue: () => true },
  });
  projA.attachSession(sessionA);
  sessionA.activateCommittedSession();
  projB.attachSession(sessionB);
  sessionB.activateCommittedSession();
  registerSessionStageCoordinator("sess-bs-a", coordA);
  registerSessionStageCoordinator("sess-bs-b", coordB);
  const unregA = registerSessionExecution("sess-bs-a", { assertReady: () => {}, recovering: false });
  const unregB = registerSessionExecution("sess-bs-b", { assertReady: () => {}, recovering: false });
  t.after(() => {
    unregisterSessionStageCoordinator("sess-bs-a", coordA);
    unregisterSessionStageCoordinator("sess-bs-b", coordB);
    unregA();
    unregB();
  });

  // Start Session A (will hit 409 node_mutation_busy on slot 0 and wait 80ms before committing tool_result).
  await sessionA.steer("write file a", undefined, { operationId: "op-bs-a1" });
  const runA = sessionA.resumeCommittedQueue();
  await toolResultEntered;

  // 1) Same-session exclusive follower on Session A MUST wait for real BrainSession notifyCommandSlotSettled
  //    and resume in <500ms (not the 5s fallback timer) while safely reusing seq=1!
  let sameSessionFollowAt = 0;
  const sameSessionStart = Date.now();
  const sameSessionFollower = services.commands.enqueueNodeCommand(
    nodeCfg,
    makeFakeCtx("sess-bs-a"),
    "cmd-bs-a-follow",
    async (meta) => {
      sameSessionFollowAt = Date.now();
      return { seq: meta.commandSeq, streamId: meta.executionStreamId };
    },
    undefined,
    { exclusive: true },
  );

  // 2) Separate Session B submits node_write via real BrainSession while Session A is still committing tool_result:
  //    because Session B has its own per-session stream, it succeeds immediately without being stalled by Session A's 409!
  const tBStart = Date.now();
  await sessionB.steer("write file b", undefined, { operationId: "op-bs-b1" });
  await sessionB.resumeCommittedQueue();
  const bElapsedMs = Date.now() - tBStart;

  const followRes = await sameSessionFollower;
  const followElapsedMs = Date.now() - sameSessionStart;
  await runA;

  assert.ok(sessionBToolResult, "Session B must observe its node_write toolResult");
  assert.equal(sessionBToolResult.isError, false, `Session B write must succeed without stalling on Session A's 409, got: ${JSON.stringify(sessionBToolResult)}`);
  assert.deepEqual(writeSeqs, [1, 1], "Session A (409) and Session B (independent stream) both start at seq=1");
  assert.equal(followRes.value.seq, 1, "Same-session exclusive follower must safely reuse seq=1 after Session A's 409 settles");
  assert.ok(toolResultCommitAt > 0 && sessionAWriteReturnedAt > 0);
  assert.ok(sameSessionFollowAt >= toolResultCommitAt - 5, "Same-session follower must wait until tool_result commits and notifies settlement");
  assert.ok(followElapsedMs < 500, `Same-session follower should resume via notifyCommandSlotSettled in <500ms (not 5s fallback), took ${followElapsedMs}ms`);
  assert.ok(bElapsedMs < 500, `Separate Session B must not stall on Session A's 409, took ${bElapsedMs}ms`);
});

test("Wave 1 [P2-1 & P1-10 & P1-4]: decoupled MCP post-lock 3s floor, mid-poll abort, MCP tool concurrency 429/batch -32000, and MemoryBrainStageStore compaction + leadership", async (t) => {
  // 1) Decoupled MCP node_exec:
  //    (a) When lock wait exhausts mcpWaitMs (remainingMs===0), /bg/start STILL succeeds with >=3s floor (never 0ms abort!).
  //    (b) Client abort mid-pollNodeExecBgWait stops polling immediately!
  let headSeq = 0;
  let startDelayMs = 150;
  let statusPolls = 0;
  let firstPollHit!: () => void;
  const pollHitPromise = new Promise<void>((r) => { firstPollHit = r; });
  let lastAbortTimeoutMs: number | undefined;
  let capturedBgStartTimeoutMs: number | undefined;
  const origAbortTimeout = AbortSignal.timeout;
  (AbortSignal as any).timeout = (ms: number) => {
    lastAbortTimeoutMs = ms;
    return origAbortTimeout.call(AbortSignal, ms);
  };
  t.after(() => {
    (AbortSignal as any).timeout = origAbortTimeout;
  });

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", journalEpoch: "ep-w1", capabilities: ["command-journal-v1", "mutation-queue-v1", "persistent-results-v1", "journal-epoch-v1"] }));
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq, nextSeq: headSeq + 1 }));
      return;
    }
    if (req.url === "/bg/start") {
      capturedBgStartTimeoutMs = lastAbortTimeoutMs;
      headSeq = body.commandSeq;
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bgId: `bg-w1-${headSeq}`, status: "running", osPid: 500 + headSeq, command: body.command }));
        }
      }, startDelayMs);
      return;
    }
    if (req.url === "/bg/status") {
      statusPolls++;
      if (statusPolls === 1) firstPollHit();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: body.bgId, status: "running", runningMs: 100, stdout: "", stderr: "" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const nodeCfg: NodeConfig = { ...cfg, name: "w1-mcp-node" };
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  let holdExecuteDelayMs = 0;
  const mcp = createMcpGatewayHandler(
    services,
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async ({ execute }) => {
        if (holdExecuteDelayMs > 0) await new Promise((r) => setTimeout(r, holdExecuteDelayMs));
        return withDirectGatewayContext(
          { allowLocalResources: false, explicitWaitMode: true, bypassRaftFencing: true },
          () => execute(),
        );
      },
    },
  );
  let lastHandleRequestPromise: Promise<void> | undefined;
  let lastHandleRequestDoneAt = 0;
  const srv = http.createServer((req, res) => {
    const p = mcp.handleRequest(req, res, {}).finally(() => {
      lastHandleRequestDoneAt = Date.now();
    });
    lastHandleRequestPromise = p;
    void p;
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const rpc = async (payload: any, sid?: string, signal?: AbortSignal) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) },
      body: JSON.stringify(payload),
      signal,
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const sid = init.sid!;

  // (a) Lock wait 400ms exhausts waitTimeout=300ms -> remainingMs === 0, yet /bg/start takes 150ms and SUCCEEDS (exact 3s floor!).
  holdExecuteDelayMs = 400;
  startDelayMs = 150;
  capturedBgStartTimeoutMs = undefined;
  const floorRes = await rpc(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_exec", arguments: { node: "w1-mcp-node", command: "sleep 5", waitTimeout: 300 } } },
    sid,
  );
  assert.equal(floorRes.status, 200);
  assert.equal(floorRes.json.result.isError, false, "3s floor must let /bg/start finish even when remainingMs===0");
  assert.match(floorRes.json.result.content[0].text, /NODE_EXEC_ACCEPTED_BACKGROUND/);
  assert.ok(
    typeof capturedBgStartTimeoutMs === "number" &&
      capturedBgStartTimeoutMs >= 3_000 &&
      capturedBgStartTimeoutMs <= 3_500,
    `expected /bg/start HTTP timeout to hit 3s floor [3000..3500], got ${String(capturedBgStartTimeoutMs)}`,
  );

  // (b) Client abort mid-pollNodeExecBgWait stops polling cleanly AND settles handleRequest promptly.
  holdExecuteDelayMs = 0;
  startDelayMs = 10;
  statusPolls = 0;
  const abortCtrl = new AbortController();
  const abortCall = rpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_exec", arguments: { node: "w1-mcp-node", command: "sleep 20", waitTimeout: 10_000 } } },
    sid,
    abortCtrl.signal,
  ).catch(() => "aborted");
  await pollHitPromise;
  const pollsAtAbort = statusPolls;
  const abortAt = Date.now();
  abortCtrl.abort();
  assert.equal(await abortCall, "aborted");
  await lastHandleRequestPromise;
  const handleSettleMs = lastHandleRequestDoneAt - abortAt;
  assert.ok(
    handleSettleMs < 750,
    `server mcp.handleRequest must resolve within 750ms of client abort (took ${handleSettleMs}ms)`,
  );
  await new Promise((r) => setTimeout(r, 1_300));
  assert.equal(statusPolls, pollsAtAbort, `polling must stop immediately after client abort (atAbort=${pollsAtAbort}, after=${statusPolls})`);

  // 2) MCP tool concurrency limit: per-session cap = MAX_MCP_SESSION_TOOL_INFLIGHT (16):
  //    17th single request -> HTTP 429; batch item when at cap -> per-item -32000 without dropping completed ping!
  let releaseCalls!: () => void;
  const callsGate = new Promise<void>((r) => { releaseCalls = r; });
  let entered = 0;
  let allEnteredResolve!: () => void;
  const allEntered = new Promise<void>((r) => { allEnteredResolve = r; });
  const capMcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async () => {
        if (++entered === MAX_MCP_SESSION_TOOL_INFLIGHT) allEnteredResolve();
        await callsGate;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    },
  );
  const capSrv = http.createServer((req, res) => { void capMcp.handleRequest(req, res, {}); });
  capSrv.listen(0, "127.0.0.1");
  await once(capSrv, "listening");
  t.after(async () => {
    releaseCalls();
    capMcp.closeAllSessions();
    capSrv.closeAllConnections?.();
    await new Promise<void>((r) => capSrv.close(() => r()));
  });
  const capUrl = `http://127.0.0.1:${(capSrv.address() as any).port}/mcp`;
  const capRpc = async (payload: any, s?: string) => {
    const resp = await fetch(capUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(s ? { "mcp-session-id": s } : {}) },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const capInit = await capRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const capSid = capInit.sid!;
  const inflight = Array.from({ length: MAX_MCP_SESSION_TOOL_INFLIGHT }, (_, i) =>
    capRpc({ jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: { name: "node_list", arguments: { node: "w1-mcp-node" } } }, capSid),
  );
  await allEntered;
  const singleOverflow = await capRpc(
    { jsonrpc: "2.0", id: 900, method: "tools/call", params: { name: "node_list", arguments: { node: "w1-mcp-node" } } },
    capSid,
  );
  assert.equal(singleOverflow.status, 429, "17th concurrent per-session tool call must return HTTP 429");

  // Batch with ping (succeeds) + tool call (rejected with per-item -32000 without dropping ping!).
  const batchOverflow = await capRpc(
    [
      { jsonrpc: "2.0", id: 901, method: "ping" },
      { jsonrpc: "2.0", id: 902, method: "tools/call", params: { name: "node_list", arguments: { node: "w1-mcp-node" } } },
    ],
    capSid,
  );
  assert.equal(batchOverflow.status, 200);
  assert.equal(batchOverflow.json.length, 2);
  assert.deepEqual(batchOverflow.json[0].result, {}, "earlier ping in batch must not be dropped");
  assert.equal(batchOverflow.json[1].error.code, -32000, "overflowed batch tool call must return -32000");
  releaseCalls();
  await Promise.all(inflight);

  // 3) MemoryBrainStageStore [P1-4 & P2-3]:
  //    - buildLeadership() includes stable-message-id-v1 & replica-status-v1
  //    - recoveryView() emits createdIndex
  //    - compactHistory() skips 0-stage runtime:mcp-*, deletes branch stages for completed runtime:mcp-ctrl:*, and reports removedStages > 0!
  const memStore = new MemoryBrainStageStore();
  const lead = await memStore.leadership();
  assert.ok(lead.capabilities?.includes("stable-message-id-v1"), "MemoryBrainStageStore must advertise stable-message-id-v1");
  assert.ok(lead.capabilities?.includes("replica-status-v1"), "MemoryBrainStageStore must advertise replica-status-v1");
  const act = await memStore.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "h-mem",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "n-mem",
  });
  const tok = act.ownerToken!;
  await memStore.createSession("runtime:mcp-exec:empty-node", { kind: "mcp_exec" }, tok);
  const emptyView = await memStore.recoveryView("runtime:mcp-exec:empty-node");
  assert.ok(typeof emptyView.createdIndex === "number" && emptyView.createdIndex > 0, "recoveryView must include createdIndex");

  const ctrlSid = "runtime:mcp-ctrl:node-a";
  await memStore.createSession(ctrlSid, { kind: "mcp_ctrl" }, tok);
  const tcUnsigned: Omit<Stage, "contentHash"> = {
    schemaVersion: 1, stageId: "c-tc-1", sessionId: ctrlSid, branchId: "main", kind: "tool_call",
    payload: { toolCallId: "c1", toolName: "node_bg" },
  };
  const r1 = await memStore.commit({ ...tcUnsigned, contentHash: stageHash(tcUnsigned) }, 0, tok);
  const trUnsigned: Omit<Stage, "contentHash"> = {
    schemaVersion: 1, stageId: "c-tr-1", sessionId: ctrlSid, branchId: "main", kind: "tool_result",
    payload: { toolCallId: "c1", callInstanceId: "c-tc-1", toolName: "node_bg", isError: false, details: {} },
  };
  await memStore.commit({ ...trUnsigned, contentHash: stageHash(trUnsigned) }, r1.head, tok);

  const compactRes = await memStore.compactHistory({ sessionIds: ["runtime:mcp-exec:empty-node", ctrlSid] }, tok);
  assert.deepEqual(compactRes.compactedSessionIds, [ctrlSid], "0-stage runtime:mcp-* must be skipped while completed runtime:mcp-ctrl:* is compacted");
  assert.equal(compactRes.removedStages, 2, "compactHistory must delete branch stages and report accurate removedStages");
  assert.deepEqual(await memStore.readStages(ctrlSid, "main"), [], "deleted branch stages must be removed from inner store");
});

test("A-grade [P1-10]: AsyncLocalStorage.snapshot() isolates caller ALS across queued lane handoffs", async () => {
  const lanes = createCommandLanes();
  const cfg: NodeConfig = { name: "als-node", url: "http://127.0.0.1:1", token: "tok" };
  const storeA = new MemoryStageStore();
  const storeB = new MemoryStageStore();
  const coordA = new StageCoordinator(storeA, "tok-a");
  const coordB = new StageCoordinator(storeB, "tok-b");
  registerSessionStageCoordinator("sess-A", coordA);
  registerSessionStageCoordinator("sess-B", coordB);
  try {
    let enteredA!: () => void;
    const aEntered = new Promise<void>((r) => { enteredA = r; });
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => { releaseA = r; });

    const observedA: Record<string, unknown> = {};
    const observedB: Record<string, unknown> = {};
    const observedC: Record<string, unknown> = {};

    const taskA = withToolStageContext("sess-A", "tc-A", () =>
      withDirectGatewayContext({ allowLocalResources: true, explicitWaitMode: true, bypassRaftFencing: true }, () =>
        lanes.enqueueNode(cfg, async () => {
          observedA.sessionId = currentToolStageContext()?.sessionId;
          observedA.toolCallId = currentToolStageContext()?.toolCallId;
          observedA.direct = isDirectGatewayExecution();
          observedA.explicit = isExplicitWaitGatewayExecution();
          enteredA();
          await aGate;
          return "A";
        }),
      ),
    );
    await aEntered;

    const taskB = withToolStageContext("sess-B", "tc-B", () =>
      withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: false, bypassRaftFencing: false }, () =>
        lanes.enqueueNode(cfg, async () => {
          observedB.sessionId = currentToolStageContext()?.sessionId;
          observedB.toolCallId = currentToolStageContext()?.toolCallId;
          observedB.direct = isDirectGatewayExecution();
          observedB.explicit = isExplicitWaitGatewayExecution();
          return "B";
        }),
      ),
    );

    const taskC = lanes.enqueueNode(cfg, async () => {
      observedC.stageCtx = currentToolStageContext();
      observedC.direct = isDirectGatewayExecution();
      observedC.explicit = isExplicitWaitGatewayExecution();
      return "C";
    });

    releaseA();
    assert.deepEqual(await Promise.all([taskA, taskB, taskC]), ["A", "B", "C"]);
    assert.deepEqual(observedA, { sessionId: "sess-A", toolCallId: "tc-A", direct: true, explicit: true });
    assert.deepEqual(observedB, { sessionId: "sess-B", toolCallId: "tc-B", direct: false, explicit: false });
    assert.deepEqual(observedC, { stageCtx: undefined, direct: false, explicit: false });
  } finally {
    unregisterSessionStageCoordinator("sess-A", coordA);
    unregisterSessionStageCoordinator("sess-B", coordB);
  }
});

test("A-grade [P1-3]: managed restoreConfirmed deleting pendingTickets before /transfer/upload/start returns preserves admittedUploads exemption and lane.nextSeq", async (t) => {
  let headSeq = 0;
  let headCalls = 0;
  let activeUploadId: string | undefined;

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/command/head") {
      headCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          streamId: body.streamId,
          headSeq,
          nextSeq: headSeq + 1,
          ...(activeUploadId
            ? { blockedBy: { commandId: activeUploadId, kind: "transfer-upload", status: "running" } }
            : {}),
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const nodeCfg: NodeConfig = { ...cfg, name: "admitted-upload-node" };
  const lanes = createCommandLanes(undefined, undefined, { maxParallelLanesPerSession: 1 });

  let admittedDone!: () => void;
  const uploadAdmitted = new Promise<void>((r) => { admittedDone = r; });
  let finishUpload!: () => void;
  const uploadGate = new Promise<void>((r) => { finishUpload = r; });

  const makeUploadStages = (streamId: string, seq: number, commandId: string) => {
    const serializedBody = JSON.stringify({ commandId, streamId, commandSeq: seq });
    const tcUnsigned: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: "st-up-tc",
      sessionId: "sess-upload",
      branchId: "main",
      kind: "tool_call",
      payload: { toolCallId: commandId, callInstanceId: "st-up-tc", toolName: "node_transfer" },
    };
    const reqUnsigned: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: "st-up-req",
      sessionId: "sess-upload",
      branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: commandId,
        callInstanceId: "st-up-tc",
        node: nodeCfg.name,
        targetUrl: nodeCfg.url,
        pathname: "/transfer/upload/start",
        serializedBody,
      },
    };
    return {
      serializedBody,
      committed: [
        { stage: { ...tcUnsigned, contentHash: stageHash(tcUnsigned) }, receipt: { stageId: "st-up-tc", index: 1, term: 1, head: 1, contentHash: stageHash(tcUnsigned) } },
        { stage: { ...reqUnsigned, contentHash: stageHash(reqUnsigned) }, receipt: { stageId: "st-up-req", index: 2, term: 1, head: 2, contentHash: stageHash(reqUnsigned) } },
      ],
    };
  };

  let uploadCommittedStages: ReturnType<typeof makeUploadStages>["committed"] = [];
  const uploadPromise = lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-up-managed", async (meta) => {
    const built = makeUploadStages(meta.executionStreamId, meta.commandSeq, meta.commandId);
    uploadCommittedStages = built.committed;
    // 1) Propose stage before Raft commit, then simulate managed restoreConfirmed running BEFORE /start responds!
    currentCommandTicket()!.propose("st-up-req", nodeCfg.name, nodeCfg.url, built.serializedBody);
    lanes.restoreConfirmed("sess-upload", built.committed);
    // 2) Now /transfer/upload/start responds 200 -> ticket.admitted() registers into admittedUploads and releases lane!
    headSeq = meta.commandSeq;
    activeUploadId = meta.commandId;
    currentCommandTicket()!.admitted!(nodeCfg.name, nodeCfg.url, built.serializedBody);
    admittedDone();
    await uploadGate;
    activeUploadId = undefined;
    return { uploaded: true };
  });

  await uploadAdmitted;

  // 3) Another restoreConfirmed while upload is active MUST NOT wipe lane.nextSeq (no extra /command/head round-trip)!
  const headCallsBeforeRestore = headCalls;
  lanes.restoreConfirmed("sess-upload", uploadCommittedStages);
  const fastFollower = await lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-follow-2", async (meta) => {
    headSeq = meta.commandSeq;
    return { seq: meta.commandSeq };
  });
  assert.equal(fastFollower.value.seq, 2);
  assert.equal(headCalls, headCallsBeforeRestore, "restoreConfirmed must preserve lane.nextSeq when all unfinished rows are active admittedUploads");

  // 4) Force lane.nextSeq = undefined via a failed non-admitted command so the next command MUST query /command/head
  //    while pendingTickets no longer holds cmd-up-managed (already deleted by restoreConfirmed in step 1)!
  await assert.rejects(
    () => lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-fail-3", async () => { throw new Error("boom"); }),
    /boom/,
  );
  const headCallsBeforeCheck = headCalls;
  const afterHeadProbe = await lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-follow-4", async (meta) => {
    headSeq = meta.commandSeq;
    return { seq: meta.commandSeq };
  });
  assert.ok(headCalls > headCallsBeforeCheck, "must query /command/head after lane.nextSeq wipe");
  assert.equal(afterHeadProbe.value.seq, 3, "admittedUploads must still exempt locally admitted upload even after pendingTickets deletion");

  // 5) Finish upload (removes from admittedUploads), then verify BOTH the finished upload ID
  //    ("cmd-up-managed", falsifying admittedUploads.delete) AND an orphan running upload block!
  finishUpload();
  await uploadPromise;
  await assert.rejects(
    () => lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-fail-5", async () => { throw new Error("wipe-seq"); }),
    /wipe-seq/,
  );
  activeUploadId = "cmd-up-managed";
  await assert.rejects(
    () => lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-blocked-same-id", async () => ({ ok: true })),
    /blocked by command cmd-up-managed/,
    "finished upload ID must be removed from admittedUploads and block /command/head if still reported running",
  );
  activeUploadId = "cmd-orphan-999";
  await assert.rejects(
    () => lanes.enqueueNodeCommand(nodeCfg, makeFakeCtx("sess-upload"), "cmd-blocked-6", async () => ({ ok: true })),
    /blocked by command cmd-orphan-999/,
    "orphan transfer-upload NOT in admittedUploads must still block /command/head",
  );
});

test("A-grade [Track 1 P2-4 & Track 2 P2-1/P2-6 & P1-11]: MCP sessionId normalization, allowDuplicate removal, lockSignal fail-fast & post-lock immunity, stateless 32 and global 128 caps", async (t) => {
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", journalEpoch: "ep-lock", capabilities: ["command-journal-v1", "mutation-queue-v1", "persistent-results-v1", "journal-epoch-v1"] }));
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: 0, nextSeq: 1 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const nodeCfg: NodeConfig = { ...cfg, name: "mcp-a-node" };
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  // 1) Schema & sessionId="" / "   " normalization (never bypasses decoupled poll or enters sessionId path!)
  let wrapInvocations = 0;
  const schemaMcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async () => {
        wrapInvocations++;
        return { content: [{ type: "text", text: "should-not-run" }], details: {} };
      },
    },
  );
  const schemaSrv = http.createServer((req, res) => { void schemaMcp.handleRequest(req, res, {}); });
  schemaSrv.listen(0, "127.0.0.1");
  await once(schemaSrv, "listening");
  t.after(async () => {
    schemaMcp.closeAllSessions();
    schemaSrv.closeAllConnections?.();
    await new Promise<void>((r) => schemaSrv.close(() => r()));
  });
  const schemaUrl = `http://127.0.0.1:${(schemaSrv.address() as any).port}/mcp`;
  const postMcp = async (url: string, payload: any, sid?: string) => {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const listRes = await postMcp(schemaUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const toolsList = listRes.json.result.tools as Array<{ name: string; description: string; inputSchema: any }>;
  const execTool = toolsList.find((item) => item.name === "node_exec");
  const bgTool = toolsList.find((item) => item.name === "node_bg");
  assert.ok(execTool && bgTool);
  assert.equal("allowDuplicate" in execTool.inputSchema.properties, false, "node_exec over MCP must omit allowDuplicate");
  assert.equal("allowDuplicate" in bgTool.inputSchema.properties, false, "node_bg over MCP must omit allowDuplicate");
  assert.equal(execTool.inputSchema.properties.sessionId.minLength, 1, "node_exec sessionId schema must require minLength: 1");
  assert.deepEqual(bgTool.inputSchema.properties.action.enum, ["status", "read", "write", "kill", "list"]);
  assert.match(bgTool.description, /Launch new jobs with node_exec/i);

  const emptySidRes = await postMcp(schemaUrl, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "node_exec", arguments: { node: "mcp-a-node", command: "echo hi", sessionId: "" } },
  });
  assert.equal(emptySidRes.json.error.code, -32602, "sessionId: '' must be rejected with -32602");
  const blankSidRes = await postMcp(schemaUrl, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "node_exec", arguments: { node: "mcp-a-node", command: "echo hi", sessionId: "   " } },
  });
  assert.equal(blankSidRes.json.error.code, -32602, "whitespace sessionId must be rejected with -32602");
  assert.equal(wrapInvocations, 0, "empty/blank sessionId must never reach wrapToolCall");

  // 2) Cluster fencer lockSignal: fails fast without entering Raft fence when lock held > lockWaitMs,
  //    AND once lock is acquired, lockSignal expiry does NOT abort post-lock execution!
  const fenceStore = new MemoryBrainStageStore();
  const lead = await fenceStore.leadership();
  const act = await fenceStore.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "h-lock",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "n-lock",
  });
  const fakeHost = {
    options: { store: fenceStore },
    runtime: {
      leadership: lead,
      ownerToken: act.ownerToken,
      activationId: `${act.clusterId}:${act.replicaId}:${act.activationIndex}`,
      assertExecution: () => {},
      assertBackendReady: async () => {},
    },
    markMcpSessionUnresolved: () => {},
    clearUnresolvedMcpSession: () => {},
  } as any;
  const fencer = createClusterMcpFencer(fakeHost);
  const lockKey = `${MCP_EXEC_SESSION_PREFIX}mcp-a-node`;

  let lockHeld!: () => void;
  const lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
  let releaseLock!: () => void;
  const lockReleaseGate = new Promise<void>((r) => { releaseLock = r; });
  const holder = withMcpNodeLock(lockKey, async () => {
    lockHeld();
    await lockReleaseGate;
  });
  await lockHeldPromise;

  let fencedExecCalled = false;
  const reqAbort = new AbortController();
  const startedWait = Date.now();
  await assert.rejects(
    () =>
      fencer.wrapToolCall({
        toolName: "node_exec",
        toolCallId: "tc-lock-fail",
        rawArgs: { node: "mcp-a-node", command: "echo blocked" },
        allowLocalResources: false,
        signal: reqAbort.signal,
        lockSignal: AbortSignal.timeout(120),
        execute: async () => {
          fencedExecCalled = true;
          return { content: [{ type: "text", text: "nope" }], details: {} };
        },
      }),
    (err: any) => err?.name === "TimeoutError" || /timed out|aborted/i.test(String(err?.message ?? "")),
  );
  assert.ok(Date.now() - startedWait < 1_000, "lockSignal must fail fast without waiting for holder");
  assert.equal(fencedExecCalled, false, "timed-out lockSignal must not execute tool");
  assert.deepEqual(await fenceStore.readStages(lockKey, "main"), [], "timed-out lockSignal must never commit Raft stages");
  releaseLock();
  await holder;

  // Post-lock immunity: lock acquired immediately, execute runs 150ms (> 60ms lockSignal) while reqAbort stays open -> succeeds!
  const postLockRes = await fencer.wrapToolCall({
    toolName: "node_exec",
    toolCallId: "tc-lock-post",
    rawArgs: { node: "mcp-a-node", command: "echo ok" },
    allowLocalResources: false,
    signal: reqAbort.signal,
    lockSignal: AbortSignal.timeout(60),
    execute: async () => {
      await new Promise((r) => setTimeout(r, 150));
      return { content: [{ type: "text", text: "post-lock-ok" }], details: {} };
    },
  });
  assert.equal(postLockRes.isError, undefined);
  assert.equal((postLockRes.content[0] as any).text, "post-lock-ok");

  // 3) MCP stateless concurrency cap (MAX_MCP_STATELESS_TOOL_INFLIGHT = 32 -> 33rd 429)
  //    AND global concurrency cap (MAX_MCP_TOOL_INFLIGHT = 128 across 8 sessions x 16 -> 9th session's 1st call gets 429)!
  let releaseStateless!: () => void;
  const statelessGate = new Promise<void>((r) => { releaseStateless = r; });
  let statelessEntered = 0;
  let allStatelessResolve!: () => void;
  const allStateless = new Promise<void>((r) => { allStatelessResolve = r; });
  const statelessMcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async () => {
        if (++statelessEntered === MAX_MCP_STATELESS_TOOL_INFLIGHT) allStatelessResolve();
        await statelessGate;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    },
  );
  const statelessSrv = http.createServer((req, res) => { void statelessMcp.handleRequest(req, res, {}); });
  statelessSrv.listen(0, "127.0.0.1");
  await once(statelessSrv, "listening");
  t.after(async () => {
    releaseStateless();
    statelessMcp.closeAllSessions();
    statelessSrv.closeAllConnections?.();
    await new Promise<void>((r) => statelessSrv.close(() => r()));
  });
  const statelessUrl = `http://127.0.0.1:${(statelessSrv.address() as any).port}/mcp`;
  const statelessCalls = Array.from({ length: MAX_MCP_STATELESS_TOOL_INFLIGHT }, (_, i) =>
    postMcp(statelessUrl, { jsonrpc: "2.0", id: 200 + i, method: "tools/call", params: { name: "node_list", arguments: { node: "mcp-a-node" } } }),
  );
  await allStateless;
  const statelessOverflow = await postMcp(statelessUrl, {
    jsonrpc: "2.0", id: 999, method: "tools/call", params: { name: "node_list", arguments: { node: "mcp-a-node" } },
  });
  assert.equal(statelessOverflow.status, 429, "33rd concurrent stateless MCP tool call must return HTTP 429");
  releaseStateless();
  await Promise.all(statelessCalls);

  let releaseGlobal!: () => void;
  const globalGate = new Promise<void>((r) => { releaseGlobal = r; });
  let globalEntered = 0;
  let allGlobalResolve!: () => void;
  const allGlobal = new Promise<void>((r) => { allGlobalResolve = r; });
  const globalMcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async () => {
        if (++globalEntered === MAX_MCP_TOOL_INFLIGHT) allGlobalResolve();
        await globalGate;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    },
  );
  const globalSrv = http.createServer((req, res) => { void globalMcp.handleRequest(req, res, {}); });
  globalSrv.listen(0, "127.0.0.1");
  await once(globalSrv, "listening");
  t.after(async () => {
    releaseGlobal();
    globalMcp.closeAllSessions();
    globalSrv.closeAllConnections?.();
    await new Promise<void>((r) => globalSrv.close(() => r()));
  });
  const globalUrl = `http://127.0.0.1:${(globalSrv.address() as any).port}/mcp`;
  const sessionsNeeded = Math.ceil(MAX_MCP_TOOL_INFLIGHT / MAX_MCP_SESSION_TOOL_INFLIGHT);
  const sids: string[] = [];
  for (let s = 0; s < sessionsNeeded + 1; s++) {
    const init = await postMcp(globalUrl, { jsonrpc: "2.0", id: s + 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    sids.push(init.sid!);
  }
  const globalCalls: Promise<any>[] = [];
  for (let i = 0; i < MAX_MCP_TOOL_INFLIGHT; i++) {
    const sid = sids[Math.floor(i / MAX_MCP_SESSION_TOOL_INFLIGHT)];
    globalCalls.push(
      postMcp(globalUrl, { jsonrpc: "2.0", id: 1000 + i, method: "tools/call", params: { name: "node_list", arguments: { node: "mcp-a-node" } } }, sid),
    );
  }
  await allGlobal;
  const freshSessionSid = sids[sessionsNeeded];
  const globalOverflow = await postMcp(
    globalUrl,
    { jsonrpc: "2.0", id: 9999, method: "tools/call", params: { name: "node_list", arguments: { node: "mcp-a-node" } } },
    freshSessionSid,
  );
  assert.equal(globalOverflow.status, 429, "129th global MCP tool call on a fresh session must return HTTP 429");
  releaseGlobal();
  await Promise.all(globalCalls);
});

test("Pure-A [P1-4 & Track 1 P2-3]: real createMcpGatewayHandler lockSignal e2e (busy 200 isError, client abort, post-execute & non-lockTimeout errors, waitTimeout=0 and sessionId modes)", async (t) => {
  let headSeq = 0;
  let capturedSessionTimeout: number | undefined;
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          os: "linux",
          arch: "amd64",
          journalEpoch: "ep-p14",
          capabilities: ["command-journal-v1", "mutation-queue-v1", "persistent-results-v1", "journal-epoch-v1"],
        }),
      );
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq, nextSeq: headSeq + 1 }));
      return;
    }
    if (req.url === "/bg/start") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: `bg-p14-${headSeq}`, status: "running", osPid: 700 + headSeq, command: body.command }));
      return;
    }
    if (req.url === "/session/exec") {
      headSeq = body.commandSeq;
      capturedSessionTimeout = body.timeout;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "sess-ok\n", stderr: "" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const nodeCfg: NodeConfig = { ...cfg, name: "p14-lock-node" };
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const fenceStore = new MemoryBrainStageStore();
  const lead = await fenceStore.leadership();
  const act = await fenceStore.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "h-p14",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "n-p14",
  });
  const fakeHost = {
    options: { store: fenceStore },
    runtime: {
      leadership: lead,
      ownerToken: act.ownerToken,
      activationId: `${act.clusterId}:${act.replicaId}:${act.activationIndex}`,
      assertExecution: () => {},
      assertBackendReady: async () => {},
    },
    markMcpSessionUnresolved: () => {},
    clearUnresolvedMcpSession: () => {},
  } as any;
  const fencer = createClusterMcpFencer(fakeHost);
  const lockKey = `${MCP_EXEC_SESSION_PREFIX}p14-lock-node`;

  let wrapMode: "fencer" | "post-exec-throw" | "pre-exec-other-err" = "fencer";
  let lastHandlePromise: Promise<void> | undefined;
  let lastWrapErr: unknown;
  let onWrapEntered: (() => void) | undefined;
  const mcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      lockWaitFloorMs: 100,
      wrapToolCall: async (args) => {
        if (onWrapEntered) {
          const notify = onWrapEntered;
          onWrapEntered = undefined;
          notify();
        }
        if (wrapMode === "post-exec-throw") {
          // Enter execute() first, wait until lockSignal aborts, then throw lockSignal.reason -> must NOT be classified as mcp_node_lock_busy!
          await args.execute();
          await new Promise<void>((resolve) => {
            if (args.lockSignal?.aborted) return resolve();
            args.lockSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw args.lockSignal?.reason ?? new Error("post-exec-timeout");
        }
        if (wrapMode === "pre-exec-other-err") {
          // Wait until lockSignal aborts, then throw a DIFFERENT error -> must NOT be classified as mcp_node_lock_busy!
          await new Promise<void>((resolve) => {
            if (args.lockSignal?.aborted) return resolve();
            args.lockSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("raft_backend_down");
        }
        try {
          return await fencer.wrapToolCall(args);
        } catch (err) {
          lastWrapErr = err;
          throw err;
        }
      },
    },
  );

  const srv = http.createServer((req, res) => {
    lastHandlePromise = mcp.handleRequest(req, res, {});
    void lastHandlePromise;
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const rpc = async (payload: any, signal?: AbortSignal) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    return { status: resp.status, json: (await resp.json()) as any };
  };

  // Hold the node execution lock across (a), (b), and (d) lock-busy cases.
  let lockHeld!: () => void;
  const lockHeldPromise = new Promise<void>((r) => { lockHeld = r; });
  let releaseLock!: () => void;
  const lockGate = new Promise<void>((r) => { releaseLock = r; });
  const holder = withMcpNodeLock(lockKey, async () => {
    lockHeld();
    await lockGate;
  });
  t.after(async () => {
    releaseLock();
    await holder.catch(() => {});
  });
  await lockHeldPromise;

  // (a) Blocking node_exec lock wait timeout -> HTTP 200 JSON-RPC + result.isError === true + mcp_node_lock_busy
  const busyBlocking = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", command: "echo hi", waitTimeout: 100 } },
  });
  assert.equal(busyBlocking.status, 200);
  assert.equal(busyBlocking.json.error, undefined);
  assert.equal(busyBlocking.json.result.isError, true);
  assert.match(busyBlocking.json.result.content[0].text, /mcp_node_lock_busy/);
  assert.deepEqual(await fenceStore.readStages(lockKey, "main"), [], "lock timeout must not commit any Raft stages");

  // (b) Real client abort while waiting on lock -> NOT misclassified as mcp_node_lock_busy; server settles promptly!
  lastWrapErr = undefined;
  lastHandlePromise = undefined;
  const wrapEntered = new Promise<void>((r) => { onWrapEntered = r; });
  const clientAbort = new AbortController();
  const abortReq = rpc(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "node_exec", arguments: { node: "p14-lock-node", command: "echo hi", waitTimeout: 5_000 } },
    },
    clientAbort.signal,
  ).catch(() => "client-aborted");
  await wrapEntered;
  assert.ok(lastHandlePromise, "server must have started handling case (b) request before abort");
  clientAbort.abort();
  assert.equal(await abortReq, "client-aborted");
  await lastHandlePromise;
  assert.ok(lastWrapErr, "fencer must reject when client aborts while waiting on lock");
  assert.notEqual((lastWrapErr as any)?.name, "TimeoutError", "client abort must NOT trigger lockTimeoutSignal TimeoutError");

  // (d1) node_exec({ waitTimeout: 0 }) receives lockSignal protection -> returns 200 + isError + mcp_node_lock_busy!
  const busyZeroWait = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", command: "echo bg0", waitTimeout: 0, queueWaitMs: 0 } },
  });
  assert.equal(busyZeroWait.status, 200);
  assert.equal(busyZeroWait.json.result.isError, true);
  assert.match(busyZeroWait.json.result.content[0].text, /mcp_node_lock_busy/);

  // (d2) node_exec({ sessionId }) receives lockSignal protection -> returns 200 + isError + mcp_node_lock_busy!
  const busySess = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", sessionId: "s-p14", command: "echo sess", timeout: 100, queueWaitMs: 0 } },
  });
  assert.equal(busySess.status, 200);
  assert.equal(busySess.json.result.isError, true);
  assert.match(busySess.json.result.content[0].text, /mcp_node_lock_busy/);

  // Release lock and verify (c) post-execute & non-lockTimeout errors, AND (d3) sessionId timeout preservation!
  releaseLock();
  await holder;

  // (c1) enteredExecute === true throwing lockSignal.reason -> NOT misclassified as mcp_node_lock_busy!
  wrapMode = "post-exec-throw";
  const postExecRes = await rpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", command: "echo post", waitTimeout: 100 } },
  });
  assert.equal(postExecRes.status, 200);
  assert.equal(postExecRes.json.result.isError, true);
  assert.doesNotMatch(
    postExecRes.json.result.content[0].text,
    /mcp_node_lock_busy/,
    "post-execute error must NOT be misclassified as mcp_node_lock_busy",
  );

  // (c2) Non-lockTimeoutSignal.reason error thrown even after lockTimeoutSignal aborted -> NOT misclassified as mcp_node_lock_busy!
  wrapMode = "pre-exec-other-err";
  const otherErrRes = await rpc({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", command: "echo other", waitTimeout: 100 } },
  });
  assert.equal(otherErrRes.status, 200);
  assert.equal(otherErrRes.json.result.isError, true);
  assert.match(otherErrRes.json.result.content[0].text, /raft_backend_down/);
  assert.doesNotMatch(
    otherErrRes.json.result.content[0].text,
    /mcp_node_lock_busy/,
    "non-lockTimeout error must NOT be misclassified as mcp_node_lock_busy",
  );

  // (d3) Free lock: sessionId executes normally and preserves its full timeout without subtracting elapsed lock wait!
  wrapMode = "fencer";
  capturedSessionTimeout = undefined;
  const okSess = await rpc({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "node_exec", arguments: { node: "p14-lock-node", sessionId: "s-p14", command: "echo ok", timeout: 12_345, queueWaitMs: 0 } },
  });
  assert.equal(okSess.status, 200);
  assert.equal(okSess.json.result.isError, false);
  assert.equal(capturedSessionTimeout, 12_345, "sessionId execution timeout must NOT be reduced by lock wait logic");
});

test("Pure-A [P1-5]: /mcp short-circuits incomplete mid-read, pre-destroyed, and post-read disconnects with 0 tool calls and zero slot/listener leaks", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  let toolCalls = 0;
  const mcp = createMcpGatewayHandler(
    createGatewayServices(),
    {
      enabled: true,
      allowLocalResources: false,
      isEnabled: () => true,
      setEnabled: () => {},
      bindRuntimeHooks: () => {},
      getStatus: () => ({ enabled: true, allowLocalResources: false }),
    } as any,
    {
      wrapToolCall: async () => {
        toolCalls++;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    },
  );
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/mcp`;
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  // Path 1: Real http.request sends incomplete POST body and calls req.destroy() -> 0 tool calls!
  await new Promise<void>((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "256",
      },
    });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write('{"jsonrpc":"2.0","id":1,"method":"tools/call"');
    setTimeout(() => req.destroy(), 15);
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(toolCalls, 0, "incomplete POST + req.destroy() must result in 0 tool calls");

  // Path 2a: Pre-destroyed response directly exercises mcp-server.ts L1004 short-circuit guard!
  const makeFakeRes = (preDestroyed: boolean) => {
    const res = new EventEmitter() as any;
    res.destroyed = preDestroyed;
    res.writableEnded = false;
    res.writeHead = () => {};
    res.end = () => { res.writableEnded = true; };
    return res;
  };
  for (let i = 0; i < MAX_MCP_STATELESS_TOOL_INFLIGHT + 2; i++) {
    const fakeReq = new PassThrough() as any;
    fakeReq.method = "POST";
    fakeReq.url = "/mcp";
    fakeReq.headers = { "content-type": "application/json" };
    fakeReq.socket = new EventEmitter();
    fakeReq.destroyed = false;
    fakeReq.complete = false;
    const fakeRes = makeFakeRes(true);
    await mcp.handleRequest(fakeReq, fakeRes, {});
    assert.equal(fakeRes.listenerCount("close"), 0, "pre-destroyed /mcp must remove response close listener");
    assert.equal(fakeReq.socket.listenerCount("close"), 0, "pre-destroyed /mcp must remove socket close listener");
  }
  assert.equal(toolCalls, 0, "pre-destroyed /mcp requests must execute 0 tool calls");

  // Path 2b: Complete JSON body followed immediately by disconnect directly exercises mcp-server.ts L1018 guard!
  {
    const fakeReq = new PassThrough() as any;
    fakeReq.method = "POST";
    fakeReq.url = "/mcp";
    fakeReq.headers = { "content-type": "application/json" };
    fakeReq.socket = new EventEmitter();
    fakeReq.destroyed = false;
    fakeReq.complete = false;
    const fakeRes = makeFakeRes(false);
    const p = mcp.handleRequest(fakeReq, fakeRes, {});
    fakeReq.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "node_list", arguments: { node: "any" } },
    }));
    fakeRes.destroyed = true;
    fakeRes.emit("close");
    fakeReq.end();
    await p;
    assert.equal(fakeRes.listenerCount("close"), 0, "post-read disconnect must remove response close listener");
    assert.equal(fakeReq.socket.listenerCount("close"), 0, "post-read disconnect must remove socket close listener");
  }
  assert.equal(toolCalls, 0, "post-read disconnect must execute 0 tool calls");

  // Subsequent normal request succeeds cleanly (proving zero concurrency slot leaks).
  const okResp = await fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: { name: "node_list", arguments: { node: "any" } },
    }),
  });
  assert.equal(okResp.status, 200);
  const okJson = (await okResp.json()) as any;
  assert.equal(okJson.result.isError, false);
  assert.equal(toolCalls, 1);
});


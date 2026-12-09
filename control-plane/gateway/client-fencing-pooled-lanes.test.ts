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


test("Pure-A [P1-3, Track 1 P2-2, Track 2 P2-1/P2-3]: admitted upload 409 cursor guard, tools/index & subagent 409 structured errors without redundant /job/cancel, and sessionId parity", async (t) => {
  // 1) command-lanes.ts:410 falsification: admitted upload /commit 409 MUST NOT resurrect cleared lane.nextSeq = undefined!
  let headSeq = 0;
  let headCalls = 0;
  const laneCfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/command/head") {
      headCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq, nextSeq: headSeq + 1 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const laneNode: NodeConfig = { ...laneCfg, name: "cursor-guard-node" };
  const lanes = createCommandLanes(undefined, undefined, { maxParallelLanesPerSession: 1 });

  let admittedNow!: () => void;
  const uploadAdmitted = new Promise<void>((r) => { admittedNow = r; });
  let releaseCommitFail!: () => void;
  const commitFailGate = new Promise<void>((r) => { releaseCommitFail = r; });

  const uploadTask = lanes.enqueueNodeCommand(laneNode, makeFakeCtx("sess-cg-1"), "cmd-up-cg", async (meta) => {
    const serializedBody = JSON.stringify({ commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq });
    headSeq = meta.commandSeq;
    currentCommandTicket()!.admitted!(laneNode.name, laneNode.url, serializedBody);
    admittedNow();
    await commitFailGate;
    throw new NodeHttpError(laneNode.name, 409, { errorCode: "node_mutation_busy", retryable: true });
  });
  await uploadAdmitted;

  // Same-session follower fails non-admitted -> clears lane.nextSeq = undefined.
  await assert.rejects(
    () => lanes.enqueueNodeCommand(laneNode, makeFakeCtx("sess-cg-1"), "cmd-wipe", async () => { throw new Error("wipe-cursor"); }),
    /wipe-cursor/,
  );

  // Now the admitted upload fails its /commit with 409 node_mutation_busy!
  releaseCommitFail();
  await assert.rejects(() => uploadTask, /node_mutation_busy/);

  // Next same-session command MUST query /command/head (proving lane.nextSeq stayed undefined instead of being resurrected to 2).
  const headCallsBeforeNext = headCalls;
  const afterRes = await lanes.enqueueNodeCommand(laneNode, makeFakeCtx("sess-cg-1"), "cmd-after-cg", async (meta) => {
    headSeq = meta.commandSeq;
    return { seq: meta.commandSeq };
  });
  assert.ok(headCalls > headCallsBeforeNext, "admitted upload /commit 409 must NOT resurrect cleared lane.nextSeq = undefined");
  assert.equal(afterRes.value.seq, 2);

  // 2) tools/index.ts:101 recovery catch & execution.ts:465 subagent 409 structured error + skip redundant /job/cancel!
  let subHeadSeq = 0;
  let jobCancelCalls = 0;
  let bgStartMode: "busy409" | "boom500" = "busy409";
  let healthCallsForWhitespace = 0;
  let sessionExecCallsForWhitespace = 0;
  const errCfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      healthCallsForWhitespace++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          os: "linux",
          arch: "amd64",
          journalEpoch: "ep-p13",
          capabilities: ["command-journal-v1", "mutation-queue-v1", "persistent-results-v1", "journal-epoch-v1"],
        }),
      );
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: subHeadSeq, nextSeq: subHeadSeq + 1 }));
      return;
    }
    if (req.url === "/command/status") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unknown command" }));
      return;
    }
    if (req.url === "/write") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: "mutation busy on recovery retry",
          errorCode: "node_mutation_busy",
          retryable: true,
          waitedMs: 42,
          queueDepth: 3,
          holder: { kind: "exec", commandId: "cmd-h" },
        }),
      );
      return;
    }
    if (req.url === "/job/cancel") {
      jobCancelCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ canceled: true, status: "canceled" }));
      return;
    }
    if (req.url === "/bg/start") {
      if (bgStartMode === "busy409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "node mutation lock busy",
            errorCode: "node_mutation_busy",
            retryable: true,
            waitedMs: 55,
            queueDepth: 2,
            holder: { kind: "write", commandId: "cmd-holder-1" },
          }),
        );
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal failure" }));
      return;
    }
    if (req.url === "/session/exec") {
      sessionExecCallsForWhitespace++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "", stderr: "" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const errNode: NodeConfig = { ...errCfg, name: "p13-err-node" };
  setNodesConfigProvider(() => ({ nodes: [errNode] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const gatewayTools = buildGatewayTools(services);
  const execTool = gatewayTools.find((tool) => tool.name === "node_exec")!;
  const writeTool = gatewayTools.find((tool) => tool.name === "node_write")!;

  // (2a) tools/index.ts:101 recovery catch: real executeRecovery retry hitting 409 on /write MUST preserve structured NodeHttpError fields!
  const recSessId = "sess-rec-409-p13";
  const recStore = new MemoryStageStore();
  recStore.setOwner(recSessId, "leader-rec");
  const recCoord = new StageCoordinator(recStore, "leader-rec");
  registerSessionStageCoordinator(recSessId, recCoord);
  registerSessionExecution(recSessId, { assertReady() {}, recovering: true });
  try {
    await recCoord.commit(
      recSessId,
      "main",
      "tool_call",
      { toolCallId: "old-write-409", toolName: "node_write", input: { node: "p13-err-node", path: "/tmp/x", content: "hi" } },
      undefined,
      "rec-tc-409",
    );
    const frozenBody = JSON.stringify({
      path: "/tmp/x",
      content: "hi",
      commandId: "old-write-409",
      streamId: "node:p13-err-node",
      commandSeq: 1,
    });
    await recCoord.commit(
      recSessId,
      "main",
      "node_request",
      {
        toolCallId: "old-write-409",
        node: "p13-err-node",
        targetUrl: errNode.url,
        pathname: "/write",
        method: "POST",
        serializedBody: frozenBody,
        journalEpoch: "ep-p13",
      },
      undefined,
      "rec-req-409",
    );
    await withToolStageContext(recSessId, "obs-409", () => observeOperation("rec-req-409"));
    const recWriteResult = await writeTool.execute(
      "tc-rec-409",
      { recovery: { operationRef: "rec-req-409", action: "retry" } } as any,
      undefined,
      undefined,
      makeFakeCtx(recSessId),
    );
    assert.equal(recWriteResult.isError, true);
    assert.equal(recWriteResult.details?.errorCode, "node_mutation_busy", "tools/index.ts catch must preserve NodeHttpError errorCode");
    assert.equal(recWriteResult.details?.retryable, true, "tools/index.ts catch must preserve NodeHttpError retryable");
    assert.equal(recWriteResult.details?.waitedMs, 42);
    assert.equal(recWriteResult.details?.queueDepth, 3);
    assert.deepEqual(recWriteResult.details?.holder, { kind: "exec", commandId: "cmd-h" });
  } finally {
    unregisterSessionStageCoordinator(recSessId, recCoord);
    unregisterSessionExecution(recSessId);
  }

  // (2b) execution.ts:465 subagent 409 node_mutation_busy preserves structured metadata AND skips redundant /job/cancel!
  const subSessionId = "subagent-0123456789abcdef0123456789abcdef";
  jobCancelCalls = 0;
  bgStartMode = "busy409";
  const subBusyRes = await execTool.execute(
    "tc-sub-409",
    { node: "p13-err-node", command: "echo hi", queueWaitMs: 0 },
    undefined,
    undefined,
    makeFakeCtx(subSessionId),
  );
  assert.equal(subBusyRes.isError, true);
  assert.equal(jobCancelCalls, 0, "deterministic 409 queue reject before bg launch must NOT send redundant /job/cancel");
  assert.equal(subBusyRes.details?.errorCode, "node_mutation_busy");
  assert.equal(subBusyRes.details?.retryable, true);
  assert.equal(subBusyRes.details?.waitedMs, 55);
  assert.equal(subBusyRes.details?.queueDepth, 2);
  assert.deepEqual(subBusyRes.details?.holder, { kind: "write", commandId: "cmd-holder-1" });
  assert.equal(subBusyRes.details?.commandId, "tc-sub-409");
  assert.equal(subBusyRes.details?.status, "canceled");

  // Contrast: non-queue-reject 500 error in subagent path STILL sends best-effort /job/cancel.
  bgStartMode = "boom500";
  const subBoomRes = await execTool.execute(
    "tc-sub-500",
    { node: "p13-err-node", command: "echo hi", queueWaitMs: 0 },
    undefined,
    undefined,
    makeFakeCtx(subSessionId),
  );
  assert.equal(subBoomRes.isError, true);
  assert.equal(jobCancelCalls, 1, "non-queue-reject error after dispatch must still send best-effort /job/cancel");

  // (3a) execution.ts whitespace / empty sessionId rejected upfront without calling /health or /session/exec!
  healthCallsForWhitespace = 0;
  sessionExecCallsForWhitespace = 0;
  for (const badSessionId of ["", "   "]) {
    const wsRes = await execTool.execute(
      `tc-ws-${badSessionId.length}`,
      { node: "p13-err-node", command: "echo hi", sessionId: badSessionId },
      undefined,
      undefined,
      makeFakeCtx("sess-ws-check"),
    );
    assert.equal(wsRes.isError, true);
    assert.match((wsRes.content[0] as any).text, /sessionId must be a non-empty string/);
  }
  assert.equal(healthCallsForWhitespace, 0, "whitespace sessionId must fail before /health");
  assert.equal(sessionExecCallsForWhitespace, 0, "whitespace sessionId must fail before /session/exec");

  // (3b) MCP validateToolArguments rejects sessionId combined with env/waitTimeout/waitTimeoutMs/sourceEncoding/shellProfile upfront (-32602, 0 wrapToolCall calls)!
  let mcpWrapCalls = 0;
  const valMcp = createMcpGatewayHandler(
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
        mcpWrapCalls++;
        return { content: [{ type: "text", text: "should-not-run" }], details: {} };
      },
    },
  );
  const valSrv = http.createServer((req, res) => { void valMcp.handleRequest(req, res, {}); });
  valSrv.listen(0, "127.0.0.1");
  await once(valSrv, "listening");
  t.after(async () => {
    valMcp.closeAllSessions();
    valSrv.closeAllConnections?.();
    await new Promise<void>((r) => valSrv.close(() => r()));
  });
  const valUrl = `http://127.0.0.1:${(valSrv.address() as any).port}/mcp`;
  const invalidCombos: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: "node_exec", args: { node: "p13-err-node", sessionId: "   ", command: "echo hi" } },
    { name: "node_exec", args: { node: "p13-err-node", command: "echo hi", exclusive: true, concurrent: true } },
    { name: "node_exec", args: { node: "p13-err-node", command: "echo hi", stdin: "x".repeat(262_145) } },
    { name: "node_exec", args: { node: "p13-err-node", sessionId: "s-1", command: "echo hi", shellProfile: "bash" } },
    { name: "node_bg", args: { action: "write", node: "p13-err-node", bgId: "bg-1" } },
  ];
  for (let i = 0; i < invalidCombos.length; i++) {
    const resp = await fetch(valUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 500 + i,
        method: "tools/call",
        params: { name: invalidCombos[i]!.name, arguments: invalidCombos[i]!.args },
      }),
    });
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as any;
    assert.equal(json.error?.code, -32602, `expected -32602 for ${JSON.stringify(invalidCombos[i])}, got ${JSON.stringify(json)}`);
  }
  assert.equal(mcpWrapCalls, 0, "invalid combinations must be rejected before wrapToolCall/locking");
});

test("Runtime hardening §2.1: node-client.ts journalEpoch / observedCapabilities auto-refresh, recovery fail-closed, and 409 self-heal", async (t) => {
  let currentEpoch = "epoch-1";
  let healthCalls = 0;
  let writeCalls = 0;
  const writeEpochs: Array<string | undefined> = [];
  let forceNextWriteEpochMismatch = false;

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") {
        healthCalls++;
        res.writeHead(200);
        res.end(JSON.stringify({
          ok: true,
          journalEpoch: currentEpoch,
          capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1"],
        }));
        return;
      }
      if (req.url === "/command/head") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, journalEpoch: currentEpoch, headSeq: 0 }));
        return;
      }
      if (req.url === "/write") {
        writeCalls++;
        const hdrEpoch = typeof req.headers["x-hecatos-journal-epoch"] === "string"
          ? req.headers["x-hecatos-journal-epoch"]
          : undefined;
        writeEpochs.push(hdrEpoch);
        if (forceNextWriteEpochMismatch) {
          forceNextWriteEpochMismatch = false;
          currentEpoch = "epoch-3";
          res.writeHead(409);
          res.end(JSON.stringify({
            error: "journal epoch mismatch",
            errorCode: "journal_epoch_mismatch",
            journalEpoch: currentEpoch,
          }));
          return;
        }
        if (hdrEpoch !== currentEpoch) {
          res.writeHead(409);
          res.end(JSON.stringify({
            error: "journal epoch mismatch",
            errorCode: "journal_epoch_mismatch",
            journalEpoch: currentEpoch,
          }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, status: "succeeded", journalEpoch: currentEpoch }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const prevManagedEnv = process.env.HECATOS_MANAGED_BRAIN;
  process.env.HECATOS_MANAGED_BRAIN = "1";
  const sessId = "sess-epoch-cache-split";
  const stageStore = new MemoryStageStore();
  stageStore.setOwner(sessId, "owner-epoch");
  const coordinator = new StageCoordinator(stageStore, "owner-epoch");
  const execHandle = { assertReady() {}, assertBackendReady: async () => {}, recovering: false };
  registerSessionStageCoordinator(sessId, coordinator);
  const disposeExec = registerSessionExecution(sessId, execHandle);
  t.after(async () => {
    disposeExec();
    unregisterSessionStageCoordinator(sessId, coordinator);
    if (prevManagedEnv === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManagedEnv;
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  const cfg: NodeConfig = {
    name: "epoch-split-node",
    url: `http://127.0.0.1:${(srv.address() as any).port}`,
    token: "tok-epoch",
  };

  // Seed cache on epoch-1 via an ordinary mutation.
  await withToolStageContext(sessId, "tc-ep-1", () =>
    callNode(cfg, "/write", { path: "/tmp/a.txt", content: "v1" }),
  );
  assert.equal(healthCalls, 1);
  assert.deepEqual(writeEpochs, ["epoch-1"]);

  // Node recreates its journal -> epoch-2, observed first via a non-/health call (/command/head).
  currentEpoch = "epoch-2";
  await withToolStageContext(sessId, "tc-ep-head", () => callNode(cfg, "/command/head", {}));
  assert.equal(healthCalls, 1, "/command/head must update observedEpochs without calling /health");

  // (b) Explicit recovery retry with stale options.journalEpoch: "epoch-1" MUST refresh /health
  // (because observed !== cached.epoch unconditionally) and fail closed BEFORE dispatching any remote write!
  const writesBeforeRecovery = writeCalls;
  await assert.rejects(
    () =>
      withToolStageContext(sessId, "tc-ep-recovery", () =>
        callNodeSerialized(cfg, "/write", JSON.stringify({ path: "/tmp/a.txt", content: "v1" }), 5_000, {
          journalEpoch: "epoch-1",
          confirmedRecovery: true,
          operationRef: "op-ref-1",
        }),
      ),
    /journal epoch differs from the confirmed original request/,
  );
  assert.equal(healthCalls, 2, "explicit recovery retry must re-probe /health when observedEpochs differs from cached epoch");
  assert.equal(writeCalls, writesBeforeRecovery, "explicit recovery retry must fail closed with 0 remote writes");

  // (a) Reset to epoch-2 cached, then switch to epoch-2b observed via /command/head -> ordinary mutation
  // (without options.journalEpoch) auto-refreshes /health and succeeds on epoch-2b!
  currentEpoch = "epoch-2b";
  await withToolStageContext(sessId, "tc-ep-head-2", () => callNode(cfg, "/command/head", {}));
  await withToolStageContext(sessId, "tc-ep-2", () =>
    callNode(cfg, "/write", { path: "/tmp/b.txt", content: "v2" }),
  );
  assert.equal(healthCalls, 3, "ordinary mutation must auto-refresh /health when observedEpochs advances");
  assert.equal(writeEpochs.at(-1), "epoch-2b");

  // (c) 409 journal_epoch_mismatch invalidates observedCapabilities so the next ordinary mutation self-heals on epoch-3!
  forceNextWriteEpochMismatch = true;
  await assert.rejects(
    () =>
      withToolStageContext(sessId, "tc-ep-409", () =>
        callNode(cfg, "/write", { path: "/tmp/c.txt", content: "v3" }),
      ),
    (err: unknown) => err instanceof NodeHttpError && err.status === 409 && err.body?.errorCode === "journal_epoch_mismatch",
  );
  await withToolStageContext(sessId, "tc-ep-heal", () =>
    callNode(cfg, "/write", { path: "/tmp/c.txt", content: "v3-healed" }),
  );
  assert.equal(healthCalls, 4, "409 journal_epoch_mismatch must invalidate capabilities cache so next mutation re-probes /health");
  assert.equal(writeEpochs.at(-1), "epoch-3");
});

test("Runtime hardening §2.3 T2-P2-2: node_exec sessionId conflicts fail before confirm & /health; node_bg start trims command/program", async (t) => {
  let healthCalls = 0;
  const bgStartBodies: any[] = [];

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") {
        healthCalls++;
        res.writeHead(200);
        res.end(JSON.stringify({
          ok: true,
          capabilities: ["command-journal-v1", "bg-io-v1", "exec-argv-v1", "text-encoding-v1", "mutation-queue-v1"],
        }));
        return;
      }
      if (req.url === "/command/head") {
        res.writeHead(200);
        res.end(JSON.stringify({ streamId: body.streamId, headSeq: bgStartBodies.length, nextSeq: bgStartBodies.length + 1 }));
        return;
      }
      if (req.url === "/bg/start") {
        bgStartBodies.push(body);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, bgId: `bg-trim-${bgStartBodies.length}`, command: body.command ?? body.program }));
        return;
      }
      if (req.url === "/bg/status") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, bgId: body.bgId, status: "running" }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const cfg: NodeConfig = {
    name: "t2p22-node",
    url: `http://127.0.0.1:${(srv.address() as any).port}`,
    token: "tok-t2p22",
    approval: true,
  };
  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(async () => {
    setNodesConfigProvider(undefined);
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  const services = createGatewayServices();
  const tools = buildRawGatewayTools(services);
  const execTool = tools.find((tool) => tool.name === "node_exec")!;
  const bgTool = tools.find((tool) => tool.name === "node_bg")!;

  let confirmCalls = 0;
  const makeCtx = (sid: string) => ({
    sessionId: sid,
    hasUI: true,
    confirm: async () => {
      confirmCalls++;
      return true;
    },
    getBranch: () => [],
  } as any);

  // (1) node_exec upfront validation conflicts must reject BEFORE ctx.confirm AND BEFORE /health!
  const invalidPreExecs = [
    { node: "t2p22-node", sessionId: "   ", command: "echo hi" },
    { node: "t2p22-node", command: "echo hi", exclusive: true, concurrent: true },
    { node: "t2p22-node", command: "echo hi", stdin: "x".repeat(262_145) },
    { node: "t2p22-node", command: "echo hi", keepStdin: "yes" as any },
    { node: "t2p22-node", sessionId: "s1", command: "echo hi", shellProfile: "bash" },
  ];
  for (let i = 0; i < invalidPreExecs.length; i++) {
    const res = await execTool.execute(`tc-sess-pre-${i}`, invalidPreExecs[i], undefined, undefined, makeCtx("sess-pre"));
    assert.equal(res.isError, true);
  }
  assert.equal(confirmCalls, 0, "node_exec upfront validation must fail before ctx.ui.confirm");
  assert.equal(healthCalls, 0, "node_exec upfront validation must fail before /health");

  // (2) node_bg start: whitespace-only command rejected upfront; whitespace command + padded program sends ONLY trimmed program!
  const blankCmdRes = await bgTool.execute(
    "tc-bg-blank",
    { action: "start", node: "t2p22-node", command: "   " },
    undefined,
    undefined,
    makeCtx("sess-bg-trim"),
  );
  assert.equal(blankCmdRes.isError, true);
  assert.match((blankCmdRes.content[0] as any).text, /provide exactly one of command or program/i);
  assert.equal(healthCalls, 0, "whitespace-only node_bg start command must fail before /health");

  // Direct-gateway path with { command: "   ", program: "  /bin/echo  ", args: ["hi"] }
  const directRes = await withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: true }, async () =>
    bgTool.execute(
      "tc-bg-direct-trim",
      { action: "start", node: "t2p22-node", command: "   ", program: "  /bin/echo  ", args: ["hi"] },
      undefined,
      undefined,
      makeCtx("sess-bg-trim"),
    ),
  );
  assert.equal(directRes.isError, false, `unexpected error: ${JSON.stringify(directRes.content)}`);
  assert.equal(bgStartBodies.length, 1);
  assert.equal("command" in bgStartBodies[0], false, "whitespace-only command must not be sent alongside program");
  assert.equal(bgStartBodies[0].program, "/bin/echo");

  // Watcher startDetached path with padded command: "  echo padded  "
  const watcherRes = await bgTool.execute(
    "tc-bg-watcher-trim",
    { action: "start", node: "t2p22-node", command: "  echo padded  ", allowDuplicate: true },
    undefined,
    undefined,
    makeCtx("sess-bg-trim"),
  );
  assert.equal(watcherRes.isError, false, `unexpected error: ${JSON.stringify(watcherRes.content)}`);
  assert.equal(bgStartBodies.length, 2);
  assert.equal(bgStartBodies[1].command, "echo padded");
  services.watchers.bg.clearSession("sess-bg-trim");
});

test("node_exec: sends leaseHoldMs equal to waitTimeoutMs when exclusive & waitTimeoutMs > 0, defaults to 5000 when waitTimeout === 0, and omits it when concurrent: true", async (t) => {
  const seenBgStarts: any[] = [];
  let headSeq = 0;

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        mode: "open",
        capabilities: ["command-journal-v1", "mutation-queue-v1"],
      }));
      return;
    }
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq, nextSeq: headSeq + 1 }));
      return;
    }
    if (req.url === "/bg/start") {
      headSeq = body.commandSeq;
      seenBgStarts.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: `bg-lh-${headSeq}`, status: "running", osPid: 321, command: body.command }));
      return;
    }
    if (req.url === "/bg/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: "ok\n", stderr: "", runningMs: 10 }));
      return;
    }
    res.writeHead(404).end();
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  t.after(() => services.watchers.clearForTest());
  const ctx = makeFakeCtx("sess-lease-hold");

  // 1) Default (neither exclusive nor concurrent) + waitTimeout > 0 -> omits mutationLane & leaseHoldMs, still computes queueWaitMs
  const rDefault = await services.execution.node_exec(
    "tc-lh-0",
    { node: "rel-node", command: "echo default-shared", waitTimeout: 7_500 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(rDefault.isError, false);
  assert.equal("mutationLane" in seenBgStarts[0], false, "default node_exec must omit mutationLane");
  assert.equal("leaseHoldMs" in seenBgStarts[0], false, "default node_exec must omit leaseHoldMs");
  assert.equal(typeof seenBgStarts[0].queueWaitMs, "number", "default node_exec must still pass queueWaitMs");

  // 2) Exclusive (exclusive: true) + waitTimeout > 0 -> mutationLane="exclusive" & leaseHoldMs === waitTimeoutMs
  const r1 = await services.execution.node_exec(
    "tc-lh-1",
    { node: "rel-node", command: "echo exclusive-wait", exclusive: true, waitTimeout: 7_500 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r1.isError, false);
  assert.equal(seenBgStarts[1].mutationLane, "exclusive");
  assert.equal(seenBgStarts[1].leaseHoldMs, 7_500);

  // 3) Exclusive (exclusive: true) + waitTimeout === 0 -> bounded default leaseHoldMs === 5_000
  const r2 = await services.execution.node_exec(
    "tc-lh-2",
    { node: "rel-node", command: "echo immediate-bg", exclusive: true, waitTimeout: 0 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r2.isError, false);
  assert.equal(seenBgStarts[2].mutationLane, "exclusive");
  assert.equal(seenBgStarts[2].leaseHoldMs, 5_000, "waitTimeout=0 must send bounded default leaseHoldMs=5000");

  // 4) Backward-compatible concurrent: false -> mutationLane="exclusive" & leaseHoldMs === waitTimeoutMs
  const rCompat = await services.execution.node_exec(
    "tc-lh-compat",
    { node: "rel-node", command: "echo compat-excl", concurrent: false, waitTimeout: 6_000 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(rCompat.isError, false);
  assert.equal(seenBgStarts[3].mutationLane, "exclusive");
  assert.equal(seenBgStarts[3].leaseHoldMs, 6_000);

  // 5) concurrent: true (detached lane) + waitTimeout > 0 -> mutationLane="detached", leaseHoldMs & queueWaitMs omitted
  const r3 = await services.execution.node_exec(
    "tc-lh-3",
    { node: "rel-node", command: "echo detached-wait", concurrent: true, waitTimeout: 7_500 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r3.isError, false);
  assert.equal(seenBgStarts[4].mutationLane, "detached");
  assert.equal("leaseHoldMs" in seenBgStarts[4], false, "concurrent=true (detached) must omit leaseHoldMs");
  assert.equal("queueWaitMs" in seenBgStarts[4], false, "concurrent=true (detached) must omit queueWaitMs");

  // 6) Direct gateway (MCP explicitWaitMode) + exclusive: true -> leaseHoldMs === waitTimeoutMs
  const r4 = await withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: true }, () =>
    services.execution.node_exec(
      "tc-lh-4",
      { node: "rel-node", command: "echo direct-wait", exclusive: true, waitTimeout: 4_000 },
      undefined,
      undefined,
      ctx,
    ),
  );
  assert.equal(r4.isError, false);
  assert.equal(seenBgStarts[5].mutationLane, "exclusive");
  assert.equal(seenBgStarts[5].leaseHoldMs, 4_000);

  // 7) Direct gateway (MCP explicitWaitMode) + default -> omits mutationLane & leaseHoldMs, still passes queueWaitMs
  const r5 = await withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: true }, () =>
    services.execution.node_exec(
      "tc-lh-5",
      { node: "rel-node", command: "echo direct-default", waitTimeout: 4_000 },
      undefined,
      undefined,
      ctx,
    ),
  );
  assert.equal(r5.isError, false);
  assert.equal("mutationLane" in seenBgStarts[6], false);
  assert.equal("leaseHoldMs" in seenBgStarts[6], false);
  assert.equal(typeof seenBgStarts[6].queueWaitMs, "number");

  // 8) Contradictory exclusive: true && concurrent: true rejected up front without hitting node!
  const beforeContradiction = seenBgStarts.length;
  const rBad = await services.execution.node_exec(
    "tc-lh-bad",
    { node: "rel-node", command: "echo nope", exclusive: true, concurrent: true },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(rBad.isError, true);
  assert.match((rBad.content[0] as any).text, /exclusive and concurrent cannot both be true/i);
  assert.equal(seenBgStarts.length, beforeContradiction);
});

test("x-hecatos-fence propagation across fenced vs read-only paths, detached probes, error classification, and /update fail-fast", async (t) => {
  assert.equal(FENCED_NODE_PATHS.size, 20);

  const seenHeaders: Array<{ path: string; fence: string | undefined }> = [];
  let updateRequests = 0;
  let healthRequests = 0;
  const cfg = await startMockNode(t, (req, res, body) => {
    const rawFence = req.headers["x-hecatos-fence"];
    const fence = typeof rawFence === "string" ? rawFence : undefined;
    seenHeaders.push({ path: req.url ?? "", fence });
    if (req.url === "/health") {
      healthRequests++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "1.0.0", uptime: 100, instanceId: "inst-1", journalEpoch: "ep-fence", capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1", "fencing-token-v1"] }));
      return;
    }
    if (req.url === "/update" && fence === "cluster-f:1:1") {
      updateRequests++;
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error: "stale fencing token",
        errorCode: "fencing_token_stale",
        retryable: false,
        clusterId: "cluster-f",
        seenTerm: 2,
        seenActivationIndex: 5,
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, receivedBody: body }));
  });

  // 1. withNodeFenceToken attaches x-hecatos-fence ONLY on FENCED_NODE_PATHS (including direct gateway mode), NOT on read-only paths.
  await withNodeFenceToken("cluster-f:2:5", async () => {
    await withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: true, bypassRaftFencing: true }, async () => {
      await callNode(cfg, "/write", { path: "/tmp/a", content: "ok" });
      await callNode(cfg, "/transfer/upload/part", { uploadId: "u1", partIndex: 0 });
      await callNode(cfg, "/command/reconcile", { commandId: "c1" });
      await callNode(cfg, "/read", { path: "/tmp/a" });
      await callNode(cfg, "/bg/read", { bgId: "bg-1" });
      await callNode(cfg, "/transfer/upload/status", { uploadId: "u1" });
      await callNode(cfg, "/health", {});
    });
    // runDetachedSubagentContext & exitNodeFenceToken clear ALS fence token so child subagents never inherit caller ALS.
    await runDetachedSubagentContext(async () => {
      assert.equal(currentNodeFenceToken(), undefined);
      await callNode(cfg, "/write", { path: "/tmp/detached", content: "no-fence" });
    });
    exitNodeFenceToken(() => {
      assert.equal(currentNodeFenceToken(), undefined);
    });
  });

  // 2. Session-scoped fenceToken via registerSessionExecution + withToolStageContext (multi-host safe, no process global).
  //    Also verifies callNodeBestEffortCancel & callNodeHostReconcileProbe capture fenceToken BEFORE runDetachedGatewayProbe.
  const store = new MemoryStageStore();
  store.setOwner("sess-fence-a", "tok-a");
  store.setOwner("sess-fence-b", "tok-b");
  const coordA = new StageCoordinator(store, "tok-a");
  const coordB = new StageCoordinator(store, "tok-b");
  registerSessionStageCoordinator("sess-fence-a", coordA);
  registerSessionStageCoordinator("sess-fence-b", coordB);
  const unregA = registerSessionExecution("sess-fence-a", {
    assertReady() {},
    recovering: false,
    fenceToken: "cluster-a:3:7",
  });
  const unregB = registerSessionExecution("sess-fence-b", {
    assertReady() {},
    recovering: false,
    fenceToken: "cluster-b:9:12",
  });
  t.after(() => {
    unregA();
    unregB();
    unregisterSessionStageCoordinator("sess-fence-a", coordA);
    unregisterSessionStageCoordinator("sess-fence-b", coordB);
  });

  await Promise.all([
    withToolStageContext("sess-fence-a", "tc-a", async () => {
      assert.equal(currentNodeFenceToken(), "cluster-a:3:7");
      await callNodeBestEffortCancel(cfg, { jobId: "bg-a" });
      await callNodeHostReconcileProbe(cfg, "/job/cancel", { jobId: "bg-a2" });
      await callNodeHostReconcileProbe(cfg, "/command/status", { commandId: "cmd-a" });
    }),
    withToolStageContext("sess-fence-b", "tc-b", async () => {
      assert.equal(currentNodeFenceToken(), "cluster-b:9:12");
      await callNodeBestEffortCancel(cfg, { jobId: "bg-b" });
    }),
  ]);
  unregA();
  unregB();
  unregisterSessionStageCoordinator("sess-fence-a", coordA);
  unregisterSessionStageCoordinator("sess-fence-b", coordB);

  const byPath = (p: string) => seenHeaders.filter((h) => h.path === p).map((h) => h.fence);
  assert.deepEqual(byPath("/write"), ["cluster-f:2:5", undefined]);
  assert.deepEqual(byPath("/transfer/upload/part"), ["cluster-f:2:5"]);
  assert.deepEqual(byPath("/command/reconcile"), ["cluster-f:2:5"]);
  assert.deepEqual(byPath("/read"), [undefined]);
  assert.deepEqual(byPath("/bg/read"), [undefined]);
  assert.deepEqual(byPath("/transfer/upload/status"), [undefined]);
  assert.deepEqual(byPath("/health"), [undefined]);
  assert.deepEqual(byPath("/command/status"), [undefined]);
  const cancelFences = byPath("/job/cancel").sort();
  assert.deepEqual(cancelFences, ["cluster-a:3:7", "cluster-a:3:7", "cluster-b:9:12"]);

  // 3. nodeFailureKind classifies 409 fencing_token_stale, 403 fencing_token_required, and
  //    403 fencing_cluster_mismatch as "fenced" (BEFORE 401/403 -> "unauthorized").
  const staleErr = new NodeHttpError("n1", 409, { errorCode: "fencing_token_stale", error: "stale fencing token" });
  const reqErr = new NodeHttpError("n1", 403, { errorCode: "fencing_token_required", error: "fencing token required" });
  const mismatchErr = new NodeHttpError("n1", 403, { errorCode: "fencing_cluster_mismatch", error: "fencing token cluster mismatch" });
  const authErr = new NodeHttpError("n1", 403, { errorCode: "forbidden", error: "bad token" });
  assert.equal(nodeFailureKind(staleErr), "fenced");
  assert.equal(nodeFailureKind(reqErr), "fenced");
  assert.equal(nodeFailureKind(mismatchErr), "fenced");
  assert.equal(nodeFailureKind(authErr), "unauthorized");

  // 4. update.ts fails fast on fencing errors without waiting for 15s restart polling.
  assert.equal(isDeterministicPreUpdateFailure(staleErr), true);
  assert.equal(isDeterministicPreUpdateFailure(reqErr), true);
  assert.equal(isDeterministicPreUpdateFailure(mismatchErr), true);
  assert.equal(isDeterministicPreUpdateFailure(new NodeHttpError("n1", 409, { errorCode: "other_conflict" })), false);

  const healthBefore = healthRequests;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      withNodeFenceToken("cluster-f:1:1", () =>
        requestAndObserveUpdate(cfg, "/tmp/agent-bin", "deadbeef", { version: "1.0.0", uptime: 100, instanceId: "inst-1" }, 10_000),
      ),
    (err: unknown) => err instanceof NodeHttpError && err.status === 409 && err.body?.errorCode === "fencing_token_stale",
  );
  assert.equal(updateRequests, 1);
  assert.equal(healthRequests, healthBefore, "409 fencing_token_stale must fail fast without polling /health");
  assert.ok(Date.now() - startedAt < 2_000, "409 fencing_token_stale must fail immediately");

  // 5. ReplicaRuntime.fenceToken defensive validation
  const mkRuntimeWithActivation = (activation: unknown) => {
    const rt = new ReplicaRuntime(new MemoryBrainStageStore({ clusterId: "c", replicaId: "r1" }), 3000);
    (rt as any).activation = activation;
    return rt;
  };
  assert.equal(mkRuntimeWithActivation(undefined).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "prod-1", term: 3, activationIndex: 12 }).fenceToken, "prod-1:3:12");
  assert.equal(mkRuntimeWithActivation({ clusterId: "", term: 3, activationIndex: 12 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "bad:colon", term: 3, activationIndex: 12 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "bad space", term: 3, activationIndex: 12 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "a".repeat(129), term: 3, activationIndex: 12 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "prod-1", term: 0, activationIndex: 12 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "prod-1", term: 1, activationIndex: 0 }).fenceToken, undefined);
  assert.equal(mkRuntimeWithActivation({ clusterId: "prod-1", term: Number.MAX_SAFE_INTEGER + 1, activationIndex: 1 }).fenceToken, undefined);
});

test("same-node concurrency: parallel node_write and default node_exec in one session overlap across pooled streams", async (t) => {
  const inFlight: Array<{ path: string; streamId: string; mutationLane?: string; res: any; reply: () => void }> = [];
  let allFourArrived!: () => void;
  const fourArrivedPromise = new Promise<void>((r) => { allFourArrived = r; });
  const headSeqByStream = new Map<string, number>();

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        mode: "open",
        capabilities: ["command-journal-v1", "mutation-queue-v1", "persistent-results-v1", "acl-preserve-v1", "xattr-preserve-v1"],
      }));
      return;
    }
    if (req.url === "/command/head") {
      const h = headSeqByStream.get(body.streamId) ?? 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: h, nextSeq: h + 1 }));
      return;
    }
    if (req.url === "/write") {
      headSeqByStream.set(body.streamId, body.commandSeq);
      inFlight.push({
        path: "/write",
        streamId: body.streamId,
        mutationLane: body.mutationLane,
        res,
        reply: () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ path: body.path, bytes: String(body.content).length, sha256: "abc" }));
        },
      });
      if (inFlight.length === 4) allFourArrived();
      return;
    }
    if (req.url === "/bg/start") {
      headSeqByStream.set(body.streamId, body.commandSeq);
      const bgId = `bg-${inFlight.length + 1}`;
      inFlight.push({
        path: "/bg/start",
        streamId: body.streamId,
        mutationLane: body.mutationLane,
        res,
        reply: () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bgId, status: "running", osPid: 500 + inFlight.length, command: body.command }));
        },
      });
      if (inFlight.length === 4) allFourArrived();
      return;
    }
    if (req.url === "/bg/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: "parallel-ok\n", stderr: "", runningMs: 10 }));
      return;
    }
    res.writeHead(404).end();
  });

  const nodeCfg: NodeConfig = { ...cfg, name: "parallel-node" };
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  t.after(() => services.watchers.clearForTest());
  const tools = Object.fromEntries(buildRawGatewayTools(services).map((tool) => [tool.name, tool]));
  const ctx = makeFakeCtx("sess-parallel-mix");

  // Dispatch 2 node_write + 2 default node_exec simultaneously in the SAME session on the SAME node!
  const calls = Promise.all([
    tools.node_write.execute("par-w1", { node: "parallel-node", path: "/tmp/a.txt", content: "a" }, undefined, undefined, ctx),
    tools.node_write.execute("par-w2", { node: "parallel-node", path: "/tmp/b.txt", content: "b" }, undefined, undefined, ctx),
    tools.node_exec.execute("par-e1", { node: "parallel-node", command: "echo one", waitTimeout: 5_000 }, undefined, undefined, ctx),
    tools.node_exec.execute("par-e2", { node: "parallel-node", command: "echo two", waitTimeout: 5_000 }, undefined, undefined, ctx),
  ]);

  // All 4 MUST arrive in flight simultaneously BEFORE any of them responds!
  await Promise.race([
    fourArrivedPromise,
    new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`only ${inFlight.length}/4 arrived concurrently`)), 3_000)),
  ]);

  assert.equal(inFlight.length, 4);
  const streams = new Set(inFlight.map((item) => item.streamId));
  assert.equal(streams.size, 4, `expected 4 distinct pooled streams, got: ${JSON.stringify([...streams])}`);
  assert.ok(inFlight.every((item) => item.mutationLane === undefined), "default parallel write/exec calls must omit mutationLane");

  for (const item of inFlight) item.reply();
  const results = await calls;
  assert.ok(results.every((r) => !r.isError), `all 4 parallel ops must succeed: ${JSON.stringify(results)}`);
});

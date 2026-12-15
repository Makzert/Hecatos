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
  invalidateNodeHealthCache,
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
    server.closeAllConnections?.();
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


test("command-lanes: express priority jumps ahead of queued normal commands without sequence_gap, preserves cursor on 409 busy, and allows running bg-start", async () => {
  let headSeq = 1;
  let headBlockedBy: any = { commandId: "bg-1", kind: "bg-start", status: "running", seq: 1 };
  const dispatched: Array<{ label: string; seq: number }> = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });

  const mockCallNode: typeof callNode = async (_cfg, pathname, body: any) => {
    if (pathname === "/command/head") {
      return { streamId: "node:rel-node", headSeq, nextSeq: headSeq + 1, blockedBy: headBlockedBy };
    }
    throw new Error(`unexpected ${pathname}`);
  };
  const lanes = createCommandLanes(mockCallNode, undefined, { maxParallelLanesPerSession: 1 });
  const cfg: NodeConfig = { name: "rel-node", url: "http://127.0.0.1:1", token: "tok" };
  const ctx = makeFakeCtx();

  // 1. Live running bg-start in /command/head MUST NOT block nextNodeCommandSeq.
  const p1 = lanes.enqueueNodeCommand(cfg, ctx, "c-first", async (meta) => {
    dispatched.push({ label: "first", seq: meta.commandSeq });
    await firstGate;
    return { ok: true };
  });

  // 2. Enqueue a normal write (gets 409 node_mutation_busy) AND an express concurrent probe.
  const pNormal = lanes.enqueueNodeCommand(cfg, ctx, "c-normal", async (meta) => {
    dispatched.push({ label: "normal", seq: meta.commandSeq });
    throw new NodeHttpError("rel-node", 409, { errorCode: "node_mutation_busy", error: "busy" });
  });
  const pExpress = lanes.enqueueNodeCommand(cfg, ctx, "c-express", async (meta) => {
    dispatched.push({ label: "express", seq: meta.commandSeq });
    return { ok: true };
  }, undefined, { priority: "express" });

  releaseFirst();
  await p1;
  await pExpress;
  await assert.rejects(pNormal, NodeHttpError);

  // Express MUST have executed immediately after first (seq=3) BEFORE normal (seq=4)!
  assert.deepEqual(dispatched, [
    { label: "first", seq: 2 },
    { label: "express", seq: 3 },
    { label: "normal", seq: 4 },
  ]);

  // Because normal failed with 409 node_mutation_busy before consuming seq=4, the next
  // command MUST reuse seq=4 (no sequence_gap and no /command/head reset!).
  let reusedSeq = 0;
  await lanes.enqueueNodeCommand(cfg, ctx, "c-after-busy", async (meta) => {
    reusedSeq = meta.commandSeq;
    return { ok: true };
  });
  assert.equal(reusedSeq, 4);

  // Unknown status in /command/head MUST still block!
  const lanes2 = createCommandLanes(async (_cfg, pathname) => {
    if (pathname === "/command/head") {
      return { streamId: "node:rel-node", headSeq: 2, nextSeq: 3, blockedBy: { commandId: "w-2", kind: "write", status: "unknown", seq: 2 } };
    }
    throw new Error(`unexpected ${pathname}`);
  });
  await assert.rejects(
    lanes2.enqueueNodeCommand(cfg, ctx, "c-blocked", async () => ({ ok: true })),
    /is blocked by command w-2 \(unknown\)/,
  );
});

test("node_exec: Windows pwsh-v1 auto-selects pwsh, argv mode never injects shellProfile, and sessionId uses >60s HTTP timeout", async (t) => {
  const seenBgStarts: any[] = [];
  const seenSessionExecs: any[] = [];
  let headSeq = 0;

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "windows",
        arch: "amd64",
        mode: "open",
        capabilities: ["command-journal-v1", "text-encoding-v1", "exec-argv-v1", "pwsh-v1", "mutation-queue-v1"],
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
      res.end(JSON.stringify({ bgId: `bg-${headSeq}`, status: "running", osPid: 123, command: body.command ?? body.program }));
      return;
    }
    if (req.url === "/bg/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: "ok\n", stderr: "", runningMs: 10 }));
      return;
    }
    if (req.url === "/session/exec") {
      headSeq = body.commandSeq;
      seenSessionExecs.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "session-ok\n", stderr: "", timedOut: false, truncated: false, queuedMs: 42 }));
      return;
    }
    res.writeHead(404).end();
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const execution = services.execution;
  const ctx = makeFakeCtx();

  // 1. Shell mode on Windows node with pwsh-v1 -> auto-selects pwsh, omits mutationLane & leaseHoldMs by default, still passes queueWaitMs.
  const r1 = await execution.node_exec("tc-1", { node: "rel-node", command: "docker compose ps", waitTimeout: 5_000 }, undefined, undefined, ctx);
  assert.equal(r1.isError, false);
  assert.equal(seenBgStarts[0].shellProfile, "pwsh");
  assert.equal("mutationLane" in seenBgStarts[0], false, "default node_exec must omit mutationLane on the wire for rolling-upgrade compatibility");
  assert.equal("leaseHoldMs" in seenBgStarts[0], false, "default node_exec must omit leaseHoldMs");
  assert.equal(typeof seenBgStarts[0].queueWaitMs, "number", "default node_exec must still compute queueWaitMs");

  // 2. Argv mode (program + args) on Windows -> MUST NOT inject shellProfile, and concurrent:true sends detached!
  const r2 = await execution.node_exec(
    "tc-2",
    { node: "rel-node", program: "python", args: ["-c", 'print("hi")'], concurrent: true, waitTimeout: 5_000 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(r2.isError, false);
  assert.equal(seenBgStarts[1].program, "python");
  assert.deepEqual(seenBgStarts[1].args, ["-c", 'print("hi")']);
  assert.equal(seenBgStarts[1].command, undefined);
  assert.equal(seenBgStarts[1].shellProfile, undefined);
  assert.equal(seenBgStarts[1].mutationLane, "detached");

  // 3. Session exec forwards queuedMs in details, omits mutationLane by default, sends exclusive when requested, AND passes >60s HTTP timeout (>= 180_000 + 20_000).
  const observedTimeouts: number[] = [];
  const origAbortTimeout = AbortSignal.timeout;
  (AbortSignal as any).timeout = (ms: number) => {
    observedTimeouts.push(ms);
    return origAbortTimeout.call(AbortSignal, ms);
  };
  let r3: any;
  let r3Excl: any;
  try {
    r3 = await execution.node_exec(
      "tc-3",
      { node: "rel-node", sessionId: "s-1", command: "echo hi", timeout: 180_000, queueWaitMs: 6_000 },
      undefined,
      undefined,
      ctx,
    );
    r3Excl = await execution.node_exec(
      "tc-3-excl",
      { node: "rel-node", sessionId: "s-1", command: "echo excl", exclusive: true, queueWaitMs: 4_000 },
      undefined,
      undefined,
      ctx,
    );
  } finally {
    (AbortSignal as any).timeout = origAbortTimeout;
  }
  assert.equal(r3.isError, false);
  assert.equal(r3.details.queuedMs, 42);
  assert.equal("mutationLane" in seenSessionExecs[0], false, "default sessionId node_exec must omit mutationLane");
  assert.equal(seenSessionExecs[0].queueWaitMs, 6_000);
  assert.equal(r3Excl.isError, false);
  assert.equal(seenSessionExecs[1].mutationLane, "exclusive");
  assert.equal(seenSessionExecs[1].queueWaitMs, 4_000);
  const maxSessionTimeout = Math.max(...observedTimeouts);
  assert.ok(
    maxSessionTimeout >= 180_000 + 20_000,
    `expected sessionId HTTP timeout >= 200000ms, captured ${maxSessionTimeout}ms (${JSON.stringify(observedTimeouts)})`,
  );
});

test("MCP: enforces 55s cap on node_wait/node_exec and never turns node_wait deadline timeout into cannot reach node", async (t) => {
  let bgStatusCalls = 0;
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/bg/status") {
      bgStatusCalls++;
      if (bgStatusCalls === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bgId: body.bgId, status: "running", runningMs: 1000, stdout: "working...\n", stderr: "" }));
        return;
      }
      // Second poll stalls past the short node_wait deadline (simulating deadline abort).
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const mcp = createMcpGatewayHandler(services, {
    enabled: true,
    allowLocalResources: false,
    isEnabled: () => true,
    setEnabled: () => {},
    bindRuntimeHooks: () => {},
    getStatus: () => ({ enabled: true, allowLocalResources: false }),
  } as any);
  const server = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    server.close();
    server.closeAllConnections?.();
    await once(server, "close").catch(() => {});
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const rpc = async (payload: any, sessionId?: string) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.sid!;
  assert(sid);

  // 1. node_wait > 55000ms must be rejected by MCP schema (-32602).
  const badWait = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_wait", arguments: { node: "rel-node", bgId: "b1", timeoutMs: 60_000 } } }, sid);
  assert.equal(badWait.json.error.code, -32602);

  // 2. node_exec.waitTimeout > 55000ms must be rejected by MCP schema (-32602).
  const badExecWait = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "echo hi", waitTimeout: 60_000 } } }, sid);
  assert.equal(badExecWait.json.error.code, -32602);

  // 3. node_wait whose final poll hits deadline timeout after observing running MUST return
  //    isError: false + wait timed out (NEVER cannot reach node!).
  //    timeoutMs: 1400 guarantees poll #1 succeeds at t=0, backoff sleep 1000ms completes, and poll #2 stalls past deadline.
  const waitRes = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_wait", arguments: { node: "rel-node", bgId: "b1", timeoutMs: 1400 } } }, sid);
  assert.equal(bgStatusCalls, 2, "must actually reach and time out on the 2nd /bg/status poll");
  assert.equal(waitRes.json.result.isError, false);
  const text = String(waitRes.json.result.content[0].text);
  assert.match(text, /wait timed out after 1400ms/);
  assert.doesNotMatch(text, /cannot reach node/);

  // 4. Semantic MCP -32602 validation: args without program, program+shellProfile, exclusive+concurrent.
  const badArgs = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "echo hi", args: ["a"] } } }, sid);
  assert.equal(badArgs.json.error.code, -32602);
  const badProfile = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", program: "python", shellProfile: "pwsh" } } }, sid);
  assert.equal(badProfile.json.error.code, -32602);
  const badFlags = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "echo hi", exclusive: true, concurrent: true } } }, sid);
  assert.equal(badFlags.json.error.code, -32602);
});

test("MCP node_wait: NEVER fabricates timedOutWaiting when /bg/status never succeeds, and warns when final poll drops after running", async (t) => {
  let warnHits = 0;
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/bg/status") {
      if (body?.bgId === "b-warn") {
        warnHits++;
        if (warnHits === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ bgId: body.bgId, status: "running", runningMs: 500, stdout: "alive\n", stderr: "" }));
          return;
        }
      }
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const mcp = createMcpGatewayHandler(services, {
    enabled: true,
    allowLocalResources: false,
    isEnabled: () => true,
    setEnabled: () => {},
    bindRuntimeHooks: () => {},
    getStatus: () => ({ enabled: true, allowLocalResources: false }),
  } as any);
  const server = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    server.close();
    server.closeAllConnections?.();
    await once(server, "close").catch(() => {});
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const rpc = async (payload: any, sessionId?: string) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.sid!;

  // Case A: zero successful /bg/status polls -> MUST be isError: true (never fake timedOutWaiting!).
  const failWait = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_wait", arguments: { node: "rel-node", bgId: "b-dead", timeoutMs: 400 } } }, sid);
  assert.equal(failWait.json.result.isError, true);
  assert.doesNotMatch(String(failWait.json.result.content[0].text), /is still RUNNING/);

  // Case B: poll #1 succeeds (running), poll #2 at t=1000ms drops -> timedOutWaiting with explicit warning.
  // Keyed on body.bgId === "b-warn" so any late loopback packet from Case A ("b-dead") cannot steal hit #1.
  const warnWait = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_wait", arguments: { node: "rel-node", bgId: "b-warn", timeoutMs: 1800 } } }, sid);
  assert.ok(warnHits >= 2, `expected at least 2 /bg/status polls for b-warn, got ${warnHits}`);
  assert.equal(warnWait.json.result.isError, false);
  const warnText = String(warnWait.json.result.content[0].text);
  assert.match(warnText, /wait timed out after 1800ms/);
  assert.match(warnText, /warning: final status poll failed/);
});

test("command-lanes: abort-while-queued immediately frees capacity for express calls, and seqConsumed+409 advances nextSeq on transfer commit", async (t) => {
  // Part 1: Abort-while-queued frees capacity immediately.
  const lanes = createCommandLanes();
  const dummyCfg: NodeConfig = { name: "cap-node", url: "http://127.0.0.1:1", token: "tok" };
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>((r) => { releaseBlocker = r; });
  const pBlocker = lanes.enqueueNode(dummyCfg, async () => { await blockerGate; return "blocker"; });

  const controllers: AbortController[] = [];
  const queuedPromises: Array<Promise<unknown>> = [];
  for (let i = 0; i < 63; i++) {
    const ac = new AbortController();
    controllers.push(ac);
    queuedPromises.push(lanes.enqueueNode(dummyCfg, async () => `q-${i}`, ac.signal));
  }
  // Lane is at 64/64; abort 10 queued entries -> they must reject immediately and free slots for express!
  for (let i = 0; i < 10; i++) controllers[i]!.abort(new Error("caller-gone"));
  for (let i = 0; i < 10; i++) {
    await assert.rejects(queuedPromises[i]!, /caller-gone/);
  }
  const expressPromise = lanes.enqueueNode(dummyCfg, async () => "express-ok", undefined, undefined, { priority: "express" });
  releaseBlocker();
  assert.equal(await pBlocker, "blocker");
  assert.equal(await expressPromise, "express-ok");
  for (let i = 10; i < 63; i++) controllers[i]!.abort();
  await Promise.allSettled(queuedPromises.slice(10));

  // Part 2: /transfer/upload/start consumes seq=1 (200 OK), then /commit returns 409 node_mutation_busy ->
  // transfer.ts skips /command/status polling, calls /transfer/upload/abort, AND command-lanes advances nextSeq to 2!
  let commandStatusPolls = 0;
  let uploadAborts = 0;
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: 0, nextSeq: 1 }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "u-1", path: body.path, totalBytes: body.totalBytes, sha256: body.sha256, receivedTotal: 0, nextOffset: 0 }));
      return;
    }
    if (req.url === "/transfer/upload/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "u-1", receivedTotal: 0, nextOffset: 0, ranges: [] }));
      return;
    }
    if (req.url === "/transfer/upload/part") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/transfer/upload/commit") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy" }));
      return;
    }
    if (req.url === "/command/status") {
      commandStatusPolls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "running" }));
      return;
    }
    if (req.url === "/transfer/upload/abort") {
      uploadAborts++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  const tmpFile = join(tmpdir(), `hecatos-upload-busy-${Date.now()}.bin`);
  const content = Buffer.from("hello-upload");
  await fsp.writeFile(tmpFile, content);
  t.after(() => fsp.rm(tmpFile, { force: true }).catch(() => {}));
  const { sha256File } = await import("./local-files.ts");
  const sha = await sha256File(tmpFile);

  const uploadLanes = createCommandLanes();
  const ctx = makeFakeCtx();
  await assert.rejects(
    uploadLanes.enqueueNodeCommand(cfg, ctx, "up-1", (meta) =>
      uploadLocalFileToNode(cfg, tmpFile, "/tmp/dst.bin", content.length, sha, undefined, meta),
    ),
    (err: unknown) => err instanceof NodeHttpError && err.status === 409 && err.body?.errorCode === "node_mutation_busy",
  );
  assert.equal(commandStatusPolls, 0, "transfer.ts must skip /command/status polling on 409 node_mutation_busy");
  assert.equal(uploadAborts, 1, "settleUploadOnExit must cleanly abort remote upload");

  // Because /transfer/upload/start consumed seq=1, the next command MUST get seq=2!
  let nextSeqAfterCommit409 = 0;
  await uploadLanes.enqueueNodeCommand(cfg, ctx, "after-up-2", async (meta) => {
    nextSeqAfterCommit409 = meta.commandSeq;
    return { ok: true };
  });
  assert.equal(nextSeqAfterCommit409, 2);
});

test("watchers/background: 409 node_mutation_busy forgets pendingBgStart without probing /bg/list, and AppliedFeed exempts compacted runtime:mcp-ctrl:*", async (t) => {
  let bgListHits = 0;
  const cfg = await startMockNode(t, (req, res) => {
    if (req.url === "/bg/start") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy" }));
      return;
    }
    if (req.url === "/bg/list") {
      bgListHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jobs: [] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const services = createGatewayServices();
  await assert.rejects(
    services.watchers.bg.startDetached(
      cfg,
      { commandId: "bg-busy-1", commandSessionId: "s-1", executionStreamId: "node:rel-node", commandSeq: 1 },
      "echo hi",
      undefined,
      60_000,
      { mutationLane: "exclusive" },
    ),
    (err: unknown) => err instanceof NodeHttpError && err.status === 409 && err.body?.errorCode === "node_mutation_busy",
  );
  assert.equal(bgListHits, 0, "409 node_mutation_busy must not probe /bg/list or leak pending recovery");

  // AppliedFeed must exempt compacted runtime:mcp-ctrl:* stages on snapshot installation.
  const feed = new AppliedFeed();
  const ctrlSid = `${MCP_CTRL_SESSION_PREFIX}rel-node`;
  const ctrlStage: Stage = {
    schemaVersion: 1,
    stageId: "ctrl-st-1",
    sessionId: ctrlSid,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "k1", toolName: "node_bg" },
    contentHash: "",
  };
  ctrlStage.contentHash = stageHash(ctrlStage);
  feed.consume({
    type: "stage",
    index: 2,
    stage: ctrlStage,
    receipt: { sessionId: ctrlSid, branchId: "main", stageId: "ctrl-st-1", index: 2, term: 1, head: 2, contentHash: ctrlStage.contentHash },
  } as any, () => {});
  // Snapshot at index 5 with compactedIndex 4 omitting ctrlStage must NOT throw StageConflictError.
  feed.consume({ type: "snapshot", index: 5, compactedIndex: 4, sessions: [] } as any, () => {});
  assert.equal(feed.cursor, 5);
});

test("update.ts: requestAndObserveUpdate fails fast on 409 node_mutation_busy without waiting 15s", async (t) => {
  let healthCalls = 0;
  const cfg = await startMockNode(t, (req, res) => {
    if (req.url === "/update") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy" }));
      return;
    }
    healthCalls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const started = Date.now();
  await assert.rejects(
    requestAndObserveUpdate(cfg, "/tmp/bin", "a".repeat(64), { version: "0.4.0", uptime: 10 }, 15_000),
    (err: unknown) => err instanceof NodeHttpError && err.status === 409 && err.body?.errorCode === "node_mutation_busy",
  );
  assert(Date.now() - started < 2_000, "should fail fast without 15s waitForNodeRestart");
  assert.equal(healthCalls, 0);
});

test("Cluster MCP: node_bg(kill) uses runtime:mcp-ctrl:<node> without blocking behind in-flight node_exec, and operator reconcile finds it", async (t) => {
  const cfg = await startMockNode(t, (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, journalEpoch: "ep-1", capabilities: ["command-journal-v1", "persistent-results-v1", "journal-epoch-v1"] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  assert.equal(isMcpInternalSessionId(`${MCP_EXEC_SESSION_PREFIX}rel-node`), true);
  assert.equal(isMcpInternalSessionId(`${MCP_CTRL_SESSION_PREFIX}rel-node`), true);
  assert.equal(mcpNodeFromSessionId(`${MCP_CTRL_SESSION_PREFIX}rel-node`), "rel-node");

  const store = new MemoryBrainStageStore();
  const lead = await store.leadership();
  const binding = await store.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "host-1",
    leadershipIndex: lead.activation?.leadershipIndex ?? 1,
    term: lead.term,
    bindNonce: "nonce-1",
  });
  const ownerToken = binding.ownerToken!;
  assert(ownerToken);
  const host: any = {
    runtime: {
      ownerToken,
      activationId: "act-1",
      leadership: lead,
      assertExecution: () => {},
      assertBackendReady: async () => {},
    },
    options: { store },
    markMcpSessionUnresolved: () => {},
    clearUnresolvedMcpSession: () => {},
  };
  const { wrapToolCall } = createClusterMcpFencer(host);

  let releaseExec!: () => void;
  const execRunning = new Promise<void>((r) => { releaseExec = r; });
  let execEntered!: () => void;
  const execStarted = new Promise<void>((r) => { execEntered = r; });

  const execPromise = wrapToolCall({
    toolName: "node_exec",
    toolCallId: "tc-exec",
    rawArgs: { node: "rel-node", command: "sleep 60" },
    allowLocalResources: false,
    execute: async (sid) => {
      assert.equal(sid, `${MCP_EXEC_SESSION_PREFIX}rel-node`);
      execEntered();
      await execRunning;
      return { content: [{ type: "text", text: "done" }], details: {} };
    },
  });

  await execStarted;

  // While node_exec is actively holding runtime:mcp-exec:rel-node, node_bg(kill) MUST run immediately!
  let killRanSession = "";
  await wrapToolCall({
    toolName: "node_bg",
    toolCallId: "tc-kill",
    rawArgs: { node: "rel-node", action: "kill", bgId: "b1" },
    allowLocalResources: false,
    execute: async (sid) => {
      killRanSession = sid ?? "";
      return { content: [{ type: "text", text: "killed" }], details: {} };
    },
  });
  assert.equal(killRanSession, `${MCP_CTRL_SESSION_PREFIX}rel-node`);

  releaseExec();
  await execPromise;

  // Now simulate an unresolved invocation in runtime:mcp-ctrl:rel-node and prove operator reconcile finds it without sessionId!
  const ctrlSid = `${MCP_CTRL_SESSION_PREFIX}rel-node`;
  const hist = await store.readHistory(ctrlSid, "main");
  const openCall: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "ctrl-open-1",
    sessionId: ctrlSid,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "ctrl-tc-open", toolName: "node_bg", input: { node: "rel-node", action: "kill", bgId: "b2" } },
  };
  await store.commit({ ...openCall, contentHash: stageHash(openCall) }, hist.head, ownerToken);

  const rec = await reconcileMcpOperationByOperator(host, {
    node: "rel-node",
    callInstanceId: "ctrl-open-1",
    decision: "canceled",
  });
  assert.equal(rec.reconciled, true);
  assert.equal(rec.sessionId, ctrlSid);

  // Verify MemoryBrainStageStore.compactHistory compacts idle runtime:mcp-exec:* and runtime:mcp-ctrl:* sessions.
  const compRes = await store.compactHistory({ sessionIds: [`${MCP_EXEC_SESSION_PREFIX}rel-node`, ctrlSid] }, ownerToken);
  assert.deepEqual(compRes.compactedSessionIds.sort(), [ctrlSid, `${MCP_EXEC_SESSION_PREFIX}rel-node`].sort());

  // Verify capability gating: when mcp-ctrl-compaction-v1 is ABSENT, node_bg(kill) falls back to runtime:mcp-exec:<node>.
  const legacyHost: any = {
    ...host,
    runtime: {
      ...host.runtime,
      leadership: {
        ...lead,
        capabilities: (lead.capabilities ?? []).filter((c) => c !== MCP_CTRL_COMPACTION_CAPABILITY),
      },
    },
  };
  const { wrapToolCall: legacyWrap } = createClusterMcpFencer(legacyHost);
  let legacyKillSession = "";
  await legacyWrap({
    toolName: "node_bg",
    toolCallId: "tc-kill-legacy",
    rawArgs: { node: "rel-node", action: "kill", bgId: "b3" },
    allowLocalResources: false,
    execute: async (sid) => {
      legacyKillSession = sid ?? "";
      return { content: [{ type: "text", text: "killed" }], details: {} };
    },
  });
  assert.equal(legacyKillSession, `${MCP_EXEC_SESSION_PREFIX}rel-node`, "must fall back to mcp-exec when mcp-ctrl-compaction-v1 is absent");
});

test("command-lanes: express 4:1 fairness, independent express capacity reserve, transfer admitted() early release, 409 slot settlement barrier, and node_draining cursor reset", async (t) => {
  const dummyCfg: NodeConfig = { name: "fair-node", url: "http://127.0.0.1:1", token: "tok" };

  // 1. Bounded 4:1 fairness: after 4 consecutive express dispatches, 1 normal dispatches.
  {
    const lanes = createCommandLanes();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const order: string[] = [];
    const p0 = lanes.enqueueNode(dummyCfg, async () => {
      order.push("blocker");
      await gate;
    });
    const ps: Promise<unknown>[] = [];
    for (let i = 1; i <= 2; i++) {
      ps.push(lanes.enqueueNode(dummyCfg, async () => { order.push(`N${i}`); }));
    }
    for (let i = 1; i <= 6; i++) {
      ps.push(lanes.enqueueNode(dummyCfg, async () => { order.push(`E${i}`); }, undefined, undefined, { priority: "express" }));
    }
    releaseFirst();
    await Promise.all([p0, ...ps]);
    assert.deepEqual(order, ["blocker", "E1", "E2", "E3", "E4", "N1", "E5", "E6", "N2"]);
  }

  // 2. Independent express capacity reserve: 64 pending normal items (1 active + 63 queued) MUST NOT reject express!
  {
    const lanes = createCommandLanes();
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const p0 = lanes.enqueueNode(dummyCfg, async () => { await gate; });
    const ac = new AbortController();
    const normals: Promise<unknown>[] = [];
    for (let i = 0; i < 63; i++) {
      normals.push(lanes.enqueueNode(dummyCfg, async () => i, ac.signal));
    }
    // 65th normal fails capacity:
    await assert.rejects(lanes.enqueueNode(dummyCfg, async () => "overflow"), /node command lane capacity exhausted/);
    // Express STILL succeeds with its own reserve:
    const pExpress = lanes.enqueueNode(dummyCfg, async () => "express-reserved", undefined, undefined, { priority: "express" });
    releaseFirst();
    assert.equal(await pExpress, "express-reserved");
    ac.abort();
    await Promise.allSettled([p0, ...normals]);
  }

  // 3. Same-session exclusive 409 node_mutation_busy in managed mode waits for notifyCommandSlotSettled before releasing seq,
  //    while a separate session (sess-B) on its own stream is NOT stalled by sess-A's 409!
  {
    let headSeq = 0;
    const lanes = createCommandLanes(async (_cfg, pathname, body: any) => {
      if (pathname === "/command/head") return { streamId: body.streamId, headSeq, nextSeq: headSeq + 1 };
      throw new Error(`unexpected ${pathname}`);
    }, 5_000);
    const events: string[] = [];
    let sameSessionFollowSeq = -1;
    let sessionBSeq = -1;

    const stageStore = new MemoryStageStore();
    stageStore.setOwner("sess-A", "tok-A");
    const coordA = new StageCoordinator(stageStore, "tok-A");
    registerSessionStageCoordinator("sess-A", coordA);
    try {
      const callInstanceA = "call-inst-A";
      const pA = withToolStageContext("sess-A", "tc-A", () =>
        lanes.enqueueNodeCommand(dummyCfg, makeFakeCtx("sess-A"), "cmd-A", async (meta) => {
          const serialized = JSON.stringify({ commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq });
          const ticket = currentCommandTicket()!;
          ticket.propose("stage-req-A", dummyCfg.name, dummyCfg.url, serialized);
          ticket.dispatch?.(dummyCfg.name, dummyCfg.url, serialized);
          ticket.response(dummyCfg.name, dummyCfg.url, serialized);
          events.push(`A-409-seq-${meta.commandSeq}`);
          throw new NodeHttpError(dummyCfg.name, 409, { errorCode: "node_mutation_busy", error: "busy" });
        }, undefined, { exclusive: true }),
        callInstanceA,
      );

      const pA2 = lanes.enqueueNodeCommand(dummyCfg, makeFakeCtx("sess-A"), "cmd-A2", async (meta) => {
        sameSessionFollowSeq = meta.commandSeq;
        events.push(`A2-ran-seq-${meta.commandSeq}`);
        return { ok: true };
      }, undefined, { exclusive: true });

      await assert.rejects(pA, NodeHttpError);
      // Separate session B runs immediately without waiting for sess-A's settlement barrier!
      const pB = lanes.enqueueNodeCommand(dummyCfg, makeFakeCtx("sess-B"), "cmd-B", async (meta) => {
        sessionBSeq = meta.commandSeq;
        events.push(`B-ran-seq-${meta.commandSeq}`);
        return { ok: true };
      });
      await pB;
      assert.equal(sessionBSeq, 1, "Separate session B must run immediately on its own stream");

      // Give microtasks/timers a tick: same-session exclusive follower A2 MUST STILL BE WAITING until notifyCommandSlotSettled(callInstanceA)!
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(events, ["A-409-seq-1", "B-ran-seq-1"], "Same-session exclusive follower must wait for A tool_result slot settlement");

      events.push("A-tool_result-committed");
      lanes.notifyCommandSlotSettled(callInstanceA);
      await pA2;
      assert.equal(sameSessionFollowSeq, 1, "Same-session exclusive follower safely reuses seq=1 after A's tool_result settles");
      assert.deepEqual(events, ["A-409-seq-1", "B-ran-seq-1", "A-tool_result-committed", "A2-ran-seq-1"]);
    } finally {
      unregisterSessionStageCoordinator("sess-A", coordA);
    }
  }

  // 4. 409 node_draining with seqConsumed === true resets lane.nextSeq = undefined (forces /command/head on next call).
  {
    let headCalls = 0;
    const lanes = createCommandLanes(async (_cfg, pathname) => {
      if (pathname === "/command/head") {
        headCalls++;
        return { streamId: "node:fair-node", headSeq: headCalls === 1 ? 0 : 5, nextSeq: headCalls === 1 ? 1 : 6 };
      }
      throw new Error(`unexpected ${pathname}`);
    });
    await assert.rejects(
      lanes.enqueueNodeCommand(dummyCfg, makeFakeCtx("sess-D"), "cmd-drain", async (meta) => {
        const serialized = JSON.stringify({ commandId: meta.commandId, streamId: meta.executionStreamId, commandSeq: meta.commandSeq });
        currentCommandTicket()?.seqConsumed?.(dummyCfg.name, dummyCfg.url, serialized);
        throw new NodeHttpError(dummyCfg.name, 409, { errorCode: "node_draining", error: "draining" });
      }),
      NodeHttpError,
    );
    const next = await lanes.enqueueNodeCommand(dummyCfg, makeFakeCtx("sess-D"), "cmd-after-drain", async (meta) => meta.commandSeq);
    assert.equal(headCalls, 2, "409 node_draining with seqConsumed must reset lane.nextSeq and re-query /command/head");
    assert.equal(next.value, 6);
  }

  // 5. transfer.ts calls ticket.admitted() right after /transfer/upload/start so express work runs DURING chunk upload!
  {
    let partEntered!: () => void;
    const partStarted = new Promise<void>((r) => { partEntered = r; });
    let releasePart!: () => void;
    const partGate = new Promise<void>((r) => { releasePart = r; });
    const cfg = await startMockNode(t, (req, res, body) => {
      if (req.url === "/command/head") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ streamId: body.streamId, headSeq: 0, nextSeq: 1 }));
        return;
      }
      if (req.url === "/transfer/upload/start") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ uploadId: "u-admit", path: body.path, totalBytes: body.totalBytes, sha256: body.sha256 }));
        return;
      }
      if (req.url === "/transfer/upload/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ uploadId: "u-admit", ranges: [] }));
        return;
      }
      if (req.url === "/transfer/upload/part") {
        partEntered();
        void partGate.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (req.url === "/transfer/upload/commit") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: "/tmp/admit.bin", bytes: 11, queuedMs: 17 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const tmpFile = join(tmpdir(), `hecatos-admit-${Date.now()}.bin`);
    await fsp.writeFile(tmpFile, Buffer.from("hello-chunk"));
    t.after(() => fsp.rm(tmpFile, { force: true }).catch(() => {}));
    const { sha256File } = await import("./local-files.ts");
    const sha = await sha256File(tmpFile);
    const lanes = createCommandLanes(undefined, undefined, { maxParallelLanesPerSession: 1 });
    let uploadFinished = false;
    const pUpload = lanes.enqueueNodeCommand(cfg, makeFakeCtx("s-up"), "up-admit-1", async (meta) => {
      const out = await uploadLocalFileToNode(cfg, tmpFile, "/tmp/admit.bin", 11, sha, undefined, meta, { queueWaitMs: 25_000 });
      uploadFinished = true;
      return out;
    });
    await partStarted;
    // While upload is still blocked inside /transfer/upload/part, a same-session express command MUST run immediately with seq=2!
    const concurrentRes = await lanes.enqueueNodeCommand(
      cfg,
      makeFakeCtx("s-up"),
      "probe-1",
      async (meta) => ({ seq: meta.commandSeq, uploadFinished }),
      undefined,
      { priority: "express" },
    );
    assert.equal(concurrentRes.value.seq, 2);
    assert.equal(concurrentRes.value.uploadFinished, false, "ticket.admitted() must release lane before chunk upload finishes");
    releasePart();
    const upRes = await pUpload;
    assert.equal(upRes.value.queuedMs, 17);
  }
});

test("MCP: withMcpNodeLock AbortSignal, decoupled node_exec polling, mcpEnteredAt budget, batch cap > 32, 429 on 128 busy sessions, and 55s sessionId cap", async (t) => {
  // 1. withMcpNodeLock aborts queued caller on AbortSignal without entering fn, preserving order for 3rd caller.
  {
    const lockKey = `runtime:mcp-exec:abort-lock-${Date.now()}`;
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => { release1 = r; });
    const log: string[] = [];
    const p1 = withMcpNodeLock(lockKey, async () => {
      log.push("1-start");
      await gate1;
      log.push("1-end");
      return "one";
    });
    const ac2 = new AbortController();
    const p2 = withMcpNodeLock(
      lockKey,
      async () => {
        log.push("2-should-never-run");
        return "two";
      },
      ac2.signal,
    );
    const p3 = withMcpNodeLock(lockKey, async () => {
      log.push("3-start");
      return "three";
    });
    ac2.abort(new Error("caller-2-disconnected"));
    await assert.rejects(p2, /caller-2-disconnected/);
    // 3 must STILL wait until 1 finishes!
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(log, ["1-start"]);
    release1();
    assert.equal(await p1, "one");
    assert.equal(await p3, "three");
    assert.deepEqual(log, ["1-start", "1-end", "3-start"]);
  }

  // 2. Decoupled node_exec launch/poll under wrapToolCall + mcpEnteredAt budget + batch > 32 + 429 + sessionId 55s cap!
  let headSeq = 0;
  let releaseBgJob!: () => void;
  let bgDone = false;
  const bgGate = new Promise<void>((r) => { releaseBgJob = () => { bgDone = true; r(); }; });
  let firstPollSeen!: () => void;
  const pollingActive = new Promise<void>((r) => { firstPollSeen = r; });
  let pollCount = 0;
  let concurrentExecRanDuringPoll = false;
  let capturedSessionTimeout = 0;
  const capturedBgStarts: any[] = [];
  const capturedSessionBodies: any[] = [];

  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        mode: "open",
        journalEpoch: "ep-mcp",
        capabilities: [
          "command-journal-v1", "persistent-results-v1", "journal-epoch-v1",
          "mutation-queue-v1", "acl-preserve-v1", "xattr-preserve-v1", "write-conflict-v1",
          "exec-argv-v1",
        ],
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
      capturedBgStarts.push(body);
      const isConcurrent = body.mutationLane === "detached";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        bgId: isConcurrent ? "bg-fast" : "bg-slow",
        status: "running",
        osPid: 100 + headSeq,
        command: body.command,
        ...(isConcurrent ? {} : { queuedMs: 23 }),
      }));
      return;
    }
    if (req.url === "/bg/status") {
      if (body.bgId === "bg-fast") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bgId: "bg-fast", status: "done", exitCode: 0, stdout: "fast-ok\n", stderr: "", runningMs: 5 }));
        return;
      }
      pollCount++;
      if (pollCount === 1) firstPollSeen();
      res.writeHead(200, { "content-type": "application/json" });
      if (bgDone) {
        res.end(JSON.stringify({ bgId: "bg-slow", status: "done", exitCode: 0, stdout: "slow-done\n", stderr: "", runningMs: 200 }));
      } else {
        res.end(JSON.stringify({ bgId: "bg-slow", status: "running", runningMs: 50, stdout: "", stderr: "" }));
      }
      return;
    }
    if (req.url === "/write") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy" }));
      return;
    }
    if (req.url === "/session/exec") {
      headSeq = body.commandSeq;
      capturedSessionTimeout = body.timeout;
      capturedSessionBodies.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ exitCode: 0, stdout: "sess-ok\n", stderr: "", timedOut: false, truncated: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const store = new MemoryBrainStageStore();
  const lead = await store.leadership();
  const bind = await store.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "host-mcp",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "nonce-mcp",
  });
  const fakeHost: any = {
    runtime: {
      ownerToken: bind.ownerToken!,
      activationId: "act-mcp",
      leadership: lead,
      assertExecution: () => {},
      assertBackendReady: async () => {},
    },
    options: { store },
    markMcpSessionUnresolved: () => {},
    clearUnresolvedMcpSession: () => {},
  };
  const fencer = createClusterMcpFencer(fakeHost);
  const services = getSharedGatewayServices();
  services.commands.clear();
  t.after(() => services.commands.clear());
  let onWrapToolCallEntered: (() => void) | undefined;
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
      wrapToolCall: (args) => {
        const notify = onWrapToolCallEntered;
        onWrapToolCallEntered = undefined;
        notify?.();
        return fencer.wrapToolCall(args);
      },
    },
  );
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.close();
    srv.closeAllConnections?.();
    await once(srv, "close").catch(() => {});
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;
  const rpc = async (payload: any, sessionId?: string) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.sid!;

  // Start slow node_exec with 10s waitTimeout -> releases withMcpNodeLock right after /bg/start!
  const slowPromise = rpc(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "sleep 10", waitTimeout: 10_000 } } },
    sid,
  );
  await pollingActive;

  // WHILE slowPromise is actively polling /bg/status, BOTH node_exec(concurrent:true) AND node_write(queueWaitMs:0) MUST complete immediately!
  const fastRes = await rpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "echo fast", concurrent: true, waitTimeout: 5_000 } } },
    sid,
  );
  assert.equal(fastRes.json.result.isError, false);
  assert.match(fastRes.json.result.content[0].text, /fast-ok/);
  concurrentExecRanDuringPoll = !bgDone;
  assert.equal(concurrentExecRanDuringPoll, true, "concurrent node_exec must run DURING slow node_exec polling without blocking on withMcpNodeLock");

  const fastBusyWrite = await rpc(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_write", arguments: { node: "rel-node", path: "/tmp/x", content: "hi", queueWaitMs: 0 } } },
    sid,
  );
  assert.equal(fastBusyWrite.json.result.isError, true);
  assert.match(fastBusyWrite.json.result.content[0].text, /node_mutation_busy/);
  assert.equal(bgDone, false, "node_write(queueWaitMs: 0) must fast-fail 409 DURING slow node_exec polling");

  releaseBgJob();
  await bgGate;
  const slowRes = await slowPromise;
  assert.equal(slowRes.json.result.isError, false);
  assert.match(slowRes.json.result.content[0].text, /slow-done/);

  // Verify mcpEnteredAt wall-clock budget (P0-3 falsifiable): waitTimeout=800ms (> 500ms first poll interval!),
  // trigger lock-hold wait strictly AFTER server enters wrapToolCall (after mcpEnteredAt is captured),
  // hold lock for 1_000ms (> 800ms budget) -> zero polling happens, queueWaitMs clamped to 0, postReleaseElapsed < 1500ms.
  {
    let enteredLock!: () => void;
    const lockEntered = new Promise<void>((r) => { enteredLock = r; });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((r) => { releaseHold = r; });
    const lockTask = withMcpNodeLock(`${MCP_EXEC_SESSION_PREFIX}rel-node`, async () => {
      enteredLock();
      await holdGate;
    });
    await lockEntered;
    const pollsBefore = pollCount;
    const startsBefore = capturedBgStarts.length;
    bgDone = false;
    const wrapEntered = new Promise<void>((r) => { onWrapToolCallEntered = r; });
    const budgetedPromise = rpc(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", command: "sleep 10", waitTimeout: 800, queueWaitMs: 5_000 } } },
      sid,
    );
    await wrapEntered;
    await new Promise((r) => setTimeout(r, 1_000));
    const releasedAt = Date.now();
    releaseHold();
    await lockTask;
    const budgetedRes = await budgetedPromise;
    const postReleaseElapsed = Date.now() - releasedAt;
    assert.equal(budgetedRes.json.result.isError, false);
    assert.match(budgetedRes.json.result.content[0].text, /NODE_EXEC_ACCEPTED_BACKGROUND/);
    assert.equal(pollCount, pollsBefore, "must skip polling when lock wait already exhausted mcpEnteredAt + waitTimeout budget");
    assert.equal(capturedBgStarts[startsBefore]?.queueWaitMs, 0, "post-lock exhausted budget must clamp launchArgs.queueWaitMs to 0");
    assert.ok(postReleaseElapsed < 1_500, `post-release budgeted MCP call took too long: ${postReleaseElapsed}ms`);
  }

  // Verify MCP node_exec({ sessionId }) on legacy (!exec-session-stdin-v1) nodes enforces 55s fallback budget:
  // - rejects timeout > 55_000 with exec-session-stdin-v1 upgrade hint
  // - rejects timeout + queueWaitMs > 55_000 with exec-session-stdin-v1 upgrade hint
  // - omitted timeout defaults to 50_000 (leaving 5_000ms default queueWaitMs)
  // - timeout=55_000 with omitted queueWaitMs clamps queueWaitMs to 0
  // - concurrent=true allows timeout=55_000 (mutationLane=detached)
  const badSessTimeout = await rpc(
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", sessionId: "s-1", command: "echo hi", timeout: 60_000 } } },
    sid,
  );
  assert.equal(badSessTimeout.json.result.isError, true);
  assert.match(String(badSessTimeout.json.result.content[0].text), /does not support exec-session-stdin-v1/);
  const badSessCombo = await rpc(
    { jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", sessionId: "s-1", command: "echo hi", timeout: 50_000, queueWaitMs: 10_000 } } },
    sid,
  );
  assert.equal(badSessCombo.json.result.isError, true);
  assert.match(String(badSessCombo.json.result.content[0].text), /does not support exec-session-stdin-v1/);
  const legacySessArgv = await rpc(
    { jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", program: "python", sessionId: "s-1" } } },
    sid,
  );
  assert.equal(legacySessArgv.json.result.isError, true);
  assert.match(String(legacySessArgv.json.result.content[0].text), /does not support exec-session-stdin-v1/);

  const okSessDefault = await rpc(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", sessionId: "s-1", command: "echo hi" } } },
    sid,
  );
  assert.equal(okSessDefault.json.result.isError, false);
  assert.equal(capturedSessionTimeout, 50_000, "omitted timeout on MCP sessionId node_exec must default to 50000ms (total 55s with 5s queueWaitMs)");

  const okSessClampQueue = await rpc(
    { jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", sessionId: "s-1", command: "echo hi", timeout: 55_000 } } },
    sid,
  );
  assert.equal(okSessClampQueue.json.result.isError, false);
  assert.equal(capturedSessionBodies.at(-1)?.timeout, 55_000);
  assert.equal(capturedSessionBodies.at(-1)?.queueWaitMs, 0, "timeout 55_000 with omitted queueWaitMs must clamp queueWaitMs to 0");

  const okSessConcurrent = await rpc(
    { jsonrpc: "2.0", id: 72, method: "tools/call", params: { name: "node_exec", arguments: { node: "rel-node", sessionId: "s-1", command: "echo hi", timeout: 55_000, concurrent: true } } },
    sid,
  );
  assert.equal(okSessConcurrent.json.result.isError, false);
  assert.equal(capturedSessionBodies.at(-1)?.timeout, 55_000);
  assert.equal(capturedSessionBodies.at(-1)?.mutationLane, "detached");

  // Verify JSON-RPC batch > 32 returns HTTP 400 + -32600.
  const bigBatch = Array.from({ length: 33 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
  const batchRes = await rpc(bigBatch, sid);
  assert.equal(batchRes.status, 400);
  assert.equal(batchRes.json.error.code, -32600);

  // Verify 128 active in-flight sessions returns HTTP 429 instead of evicting/aborting an active session!
  let releaseAllBusy!: () => void;
  const busyGate = new Promise<void>((r) => { releaseAllBusy = r; });
  let abortedCount = 0;
  let enteredCount = 0;
  let allEnteredResolve!: () => void;
  const allEntered = new Promise<void>((r) => { allEnteredResolve = r; });
  const busyMcp = createMcpGatewayHandler(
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
      wrapToolCall: async ({ signal }) => {
        signal?.addEventListener("abort", () => { abortedCount++; }, { once: true });
        if (++enteredCount === 128) allEnteredResolve();
        await busyGate;
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    },
  );
  const busySrv = http.createServer((req, res) => { void busyMcp.handleRequest(req, res, {}); });
  busySrv.listen(0, "127.0.0.1");
  await once(busySrv, "listening");
  t.after(async () => {
    releaseAllBusy();
    busyMcp.closeAllSessions();
    busySrv.close();
    busySrv.closeAllConnections?.();
    await once(busySrv, "close").catch(() => {});
  });
  const busyAddr = busySrv.address();
  assert(busyAddr && typeof busyAddr !== "string");
  const busyUrl = `http://127.0.0.1:${busyAddr.port}/mcp`;
  const busyRpc = async (payload: any, sessionId?: string) => {
    const resp = await fetch(busyUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const inFlightCalls: Promise<any>[] = [];
  for (let i = 0; i < 128; i++) {
    const r = await busyRpc({ jsonrpc: "2.0", id: i + 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    assert.equal(r.status, 200);
    inFlightCalls.push(
      busyRpc({ jsonrpc: "2.0", id: 1000 + i, method: "tools/call", params: { name: "node_list", arguments: { node: "rel-node" } } }, r.sid!),
    );
  }
  // Deterministically wait until all 128 calls are active in session.inFlight.
  await allEntered;
  const overflow = await busyRpc({ jsonrpc: "2.0", id: 9999, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(overflow.status, 429, "129th initialize when all 128 sessions are in-flight must return HTTP 429");
  assert.equal(abortedCount, 0, "429 rejection must NOT abort any active in-flight session");
  releaseAllBusy();
  await Promise.all(inFlightCalls);
});

test("mutating tools: queueWaitMs/queuedMs passthrough on write/edit/upload/transfer/session/update, node_bg exec-argv-v1, /health dedup, node_update updateStatus, and healthBlock mutationLane", async (t) => {
  let healthHits = 0;
  let headSeq = 0;
  let updateMode: "ok" | "busy409" | "full429" | "drop" = "ok";
  let onUpdateDrop: (() => void) | undefined;
  let restarted = false;
  let missingExecArgv = false;
  const seenPayloads: Record<string, any[]> = {};

  const cfgA = await startMockNode(t, (req, res, body) => {
    const path = req.url ?? "";
    (seenPayloads[path] ??= []).push(body);
    if (path === "/health") {
      healthHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        mode: "open",
        version: restarted ? "0.9.9" : "0.9.0",
        uptime: restarted ? 1 : 100,
        instanceId: restarted ? "inst-new" : "inst-old",
        ...(restarted ? { binarySha256: lastUpdateSha } : {}),
        capabilities: [
          "command-journal-v1", "bg-io-v1", "text-encoding-v1", "mutation-queue-v1",
          "acl-preserve-v1", "xattr-preserve-v1", "write-conflict-v1", "fs-stat-hash-v1",
          "transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1",
          "transfer-resume-v1", "transfer-expiry-v1",
          ...(missingExecArgv ? [] : ["exec-argv-v1"]),
        ],
      }));
      return;
    }
    if (path === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ streamId: body.streamId, headSeq, nextSeq: headSeq + 1 }));
      return;
    }
    if (path === "/write") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: body.path, bytes: 2, sha256: "s", queuedMs: 11 }));
      return;
    }
    if (path === "/edit") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: body.path, applied: 1, sha256: "s2", queuedMs: 12 }));
      return;
    }
    if (path === "/session/create") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessionId: "sess-x", cwd: "/tmp", queuedMs: 13 }));
      return;
    }
    if (path === "/session/close") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessionId: body.sessionId, queuedMs: 14 }));
      return;
    }
    if (path === "/fs/stat") {
      res.writeHead(200, { "content-type": "application/json" });
      if (body.path === "/src/file.bin") {
        res.end(JSON.stringify({ exists: true, type: "file", size: 5, sha256: srcSha }));
      } else {
        res.end(JSON.stringify({ exists: false }));
      }
      return;
    }
    if (path === "/transfer/download/start") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ downloadId: "dl-1", totalBytes: 5, sha256: srcSha }));
      return;
    }
    if (path === "/transfer/download/chunk") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: Buffer.from("hello").toString("base64") }));
      return;
    }
    if (path === "/transfer/download/close") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === "/transfer/upload/start") {
      headSeq = body.commandSeq;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "up-1", path: body.path, totalBytes: body.totalBytes, sha256: body.sha256 }));
      return;
    }
    if (path === "/transfer/upload/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "up-1", ranges: [] }));
      return;
    }
    if (path === "/transfer/upload/part") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === "/transfer/upload/commit") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: "/dst/file.bin", bytes: 5, queuedMs: 15 }));
      return;
    }
    if (path === "/update") {
      if (updateMode === "busy409") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ errorCode: "node_mutation_busy", error: "busy", retryable: true, waitedMs: 1500, queueDepth: 1 }));
        return;
      }
      if (updateMode === "full429") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ errorCode: "node_mutation_queue_full", error: "full", retryable: true }));
        return;
      }
      if (updateMode === "drop") {
        req.socket.destroy();
        onUpdateDrop?.();
        return;
      }
      restarted = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, queuedMs: 19 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const tmpAgentDir = await fsp.mkdtemp(join(tmpdir(), "hecatos-tools-agent-"));
  t.after(() => fsp.rm(tmpAgentDir, { recursive: true, force: true }).catch(() => {}));
  const nodeA: NodeConfig = { ...cfgA, name: "node-a" };
  const nodeB: NodeConfig = { ...cfgA, name: "node-b" };
  setNodesConfigProvider(() => ({ nodes: [nodeA, nodeB], bootstrap: { agentDir: tmpAgentDir } }));
  t.after(() => setNodesConfigProvider(undefined));

  const tmpFile = join(tmpAgentDir, `hecatos-tools-test-${Date.now()}.bin`);
  await fsp.writeFile(tmpFile, Buffer.from("hello"));
  const { sha256File } = await import("./local-files.ts");
  const srcSha = await sha256File(tmpFile);
  const lastUpdateSha = srcSha;

  const services = createGatewayServices();
  const tools = new Map(buildRawGatewayTools(services).map((tool) => [tool.name, tool]));
  const ctx = makeFakeCtx("s-tools");

  // 1. node_write: queueWaitMs/queuedMs + /health dedup (AT MOST 1 /health call even with expectedSha256 + sourceEncoding!).
  healthHits = 0;
  const wRes = await tools.get("node_write")!.execute("w1", {
    node: "node-a", path: "/tmp/a", content: "ok", sourceEncoding: "utf8", expectedSha256: "abc", queueWaitMs: 3200,
  }, undefined, undefined, ctx);
  assert.equal(wRes.isError, false);
  assert.equal(wRes.details.queuedMs, 11);
  assert.equal(seenPayloads["/write"][0].queueWaitMs, 3200);
  assert.equal(healthHits, 1, "node_write must deduplicate /health to 1 call");

  // 2. node_edit: queueWaitMs/queuedMs + unified /health 60s TTL cache (0 additional /health calls after w1!).
  healthHits = 0;
  const eRes = await tools.get("node_edit")!.execute("e1", {
    node: "node-a", path: "/tmp/a", edits: [{ oldText: "a", newText: "b" }], sourceEncoding: "utf8", queueWaitMs: 4100,
  }, undefined, undefined, ctx);
  assert.equal(eRes.isError, false);
  assert.equal(eRes.details.queuedMs, 12);
  assert.equal(seenPayloads["/edit"][0].queueWaitMs, 4100);
  assert.equal(healthHits, 0, "node_edit must reuse cached /health within 60s TTL");

  // 3. node_session(start & close): queueWaitMs/queuedMs.
  const sStart = await tools.get("node_session")!.execute("s1", { action: "start", node: "node-a", queueWaitMs: 2100 }, undefined, undefined, ctx);
  assert.equal(sStart.isError, false);
  assert.equal(sStart.details.queuedMs, 13);
  assert.equal(seenPayloads["/session/create"][0].queueWaitMs, 2100);
  const sClose = await tools.get("node_session")!.execute("s2", { action: "close", node: "node-a", sessionId: "sess-x", queueWaitMs: 2200 }, undefined, undefined, ctx);
  assert.equal(sClose.isError, false);
  assert.equal(sClose.details.queuedMs, 14);
  assert.equal(seenPayloads["/session/close"][0].queueWaitMs, 2200);

  // 4. node_upload: defaults commit queueWaitMs to 25000 when omitted, respects explicit 0, surfaces queuedMs, and reuses cached /health.
  healthHits = 0;
  const upDefault = await tools.get("node_upload")!.execute("u1", { node: "node-a", localPath: tmpFile, remotePath: "/dst/file.bin" }, undefined, undefined, ctx);
  assert.equal(upDefault.isError, false);
  assert.equal(upDefault.details.queuedMs, 15);
  assert.equal(seenPayloads["/transfer/upload/commit"][0].queueWaitMs, 25_000);
  assert.equal(healthHits, 0, "node_upload must reuse cached /health within 60s TTL");

  const upZero = await tools.get("node_upload")!.execute("u2", { node: "node-a", localPath: tmpFile, remotePath: "/dst/file.bin", queueWaitMs: 0 }, undefined, undefined, ctx);
  assert.equal(upZero.isError, false);
  assert.equal(seenPayloads["/transfer/upload/commit"][1].queueWaitMs, 0);

  // 5. node_transfer: passes default 25000 / explicit queueWaitMs on target commit and surfaces queuedMs.
  const trRes = await tools.get("node_transfer")!.execute("tr1", {
    sourceNode: "node-a", sourcePath: "/src/file.bin", targetNode: "node-b", targetPath: "/dst/file.bin", queueWaitMs: 9000,
  }, undefined, undefined, ctx);
  assert.equal(trRes.isError, false);
  assert.equal(trRes.details.queuedMs, 15);
  assert.equal(seenPayloads["/transfer/upload/commit"][2].queueWaitMs, 9000);

  // 6. node_bg(start, program) enforces exec-argv-v1 and deduplicates /health to 1 call on cold cache.
  missingExecArgv = true;
  invalidateNodeHealthCache(nodeA);
  healthHits = 0;
  const bgNoArgv = await tools.get("node_bg")!.execute("bg1", {
    action: "start", node: "node-a", program: "python", args: ["-V"],
  }, undefined, undefined, ctx);
  assert.equal(bgNoArgv.isError, true);
  assert.match((bgNoArgv.content[0] as { text: string }).text, /does not support exec-argv-v1/);
  assert.equal(healthHits, 1, "node_bg(start) must deduplicate /health to 1 call");
  missingExecArgv = false;
  invalidateNodeHealthCache(nodeA);

  // 7. node_update: updateStatus="not_attempted" + structured 409 fields on 409 & 429, "unknown" via tool execute on transport drop, and queueWaitMs/queuedMs on success!
  updateMode = "busy409";
  const upd409 = await tools.get("node_update")!.execute("upd1", { node: "node-a", binaryPath: tmpFile, queueWaitMs: 1500 }, undefined, undefined, ctx);
  assert.equal(upd409.isError, true);
  assert.equal(upd409.details.updateStatus, "not_attempted");
  assert.equal(upd409.details.errorCode, "node_mutation_busy");
  assert.equal(upd409.details.retryable, true);
  assert.equal(upd409.details.waitedMs, 1500);
  assert.equal(upd409.details.queueDepth, 1);
  assert.equal(seenPayloads["/update"][0].queueWaitMs, 1500);

  updateMode = "full429";
  const upd429 = await tools.get("node_update")!.execute("upd2", { node: "node-a", binaryPath: tmpFile }, undefined, undefined, ctx);
  assert.equal(upd429.isError, true);
  assert.equal(upd429.details.updateStatus, "not_attempted");
  assert.equal(upd429.details.errorCode, "node_mutation_queue_full");
  assert.equal(upd429.details.retryable, true);

  // Transport drop during /update is NOT a deterministic pre-update failure -> tool execute returns details.updateStatus === "unknown"!
  updateMode = "drop";
  const dropAc = new AbortController();
  onUpdateDrop = () => setTimeout(() => dropAc.abort(new Error("stop-observe")), 40);
  const updUnknown = await tools.get("node_update")!.execute("upd-drop", { node: "node-a", binaryPath: tmpFile }, dropAc.signal, undefined, ctx);
  onUpdateDrop = undefined;
  assert.equal(updUnknown.isError, true);
  assert.equal(updUnknown.details.updateStatus, "unknown", "node_update tool must report updateStatus=unknown on /update transport drop");
  assert.match((updUnknown.content[0] as { text: string }).text, /update outcome unknown/);
  await assert.rejects(
    requestAndObserveUpdate(nodeA, "/tmp/bin", srcSha, { version: "0.9.0", uptime: 100, instanceId: "inst-old" }, 200),
    (err: unknown) => {
      assert.equal(isDeterministicPreUpdateFailure(err), false);
      assert.match(err instanceof Error ? err.message : String(err), /update outcome unknown/);
      return true;
    },
  );

  updateMode = "ok";
  const updOk = await tools.get("node_update")!.execute("upd3", { node: "node-a", binaryPath: tmpFile, queueWaitMs: 3000 }, undefined, undefined, ctx);
  assert.equal(updOk.isError, false);
  assert.equal(updOk.details.updateStatus, "verified");
  assert.equal(updOk.details.queuedMs, 15 + 19);

  // 8. healthBlock renders mutationLane (busy holder, queueDepth, runningBgCount) and draining.
  const busyLines = healthBlock(nodeA, {
    hostname: "host-a",
    version: "0.9.9",
    os: "linux",
    arch: "amd64",
    mode: "open",
    uptime: 120,
    capabilities: ["bg-io-v1", "text-encoding-v1", "persistent-results-v1", "mutation-queue-v1"],
    mutationLane: {
      busy: true,
      queueDepth: 3,
      holder: { kind: "bg-start", bgId: "bg-abc123", elapsedMs: 4200, preview: "npm run build" },
    },
    runningBgCount: 2,
  });
  const busyJoined = busyLines.join("\n");
  assert.match(busyJoined, /mutationLane: busy \(bg-start bgId=bg-abc123, 4\.2s "npm run build"\) · queued: 3 · runningBg: 2/);

  const drainLines = healthBlock(nodeA, {
    hostname: "host-a",
    version: "0.9.9",
    os: "linux",
    arch: "amd64",
    mode: "open",
    uptime: 120,
    capabilities: ["bg-io-v1", "text-encoding-v1", "persistent-results-v1", "mutation-queue-v1"],
    mutationLane: { busy: false, draining: "node-agent updating", queueDepth: 0 },
    runningBgCount: 0,
  });
  assert.match(drainLines.join("\n"), /mutationLane: draining \(node-agent updating\) · queued: 0 · runningBg: 0/);
});

test("MCP node_wait: performs a final /bg/status poll inside the reserve window when left <= backoff delay", async (t) => {
  let polls = 0;
  const startedAt = Date.now();
  const cfg = await startMockNode(t, (req, res, body) => {
    if (req.url === "/bg/status") {
      polls++;
      // Poll #1 at t~0 returns running; job completes at t=450ms.
      // With timeoutMs=900ms, poll #1 sees left<1000ms (= backoff delay after poll #1),
      // so without FINAL_POLL_RESERVE_MS it would sleep(left) and break without observing done!
      const elapsed = Date.now() - startedAt;
      if (polls === 1 || elapsed < 450) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bgId: body?.bgId ?? "b-final", status: "running", runningMs: elapsed, stdout: "", stderr: "" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bgId: body?.bgId ?? "b-final", status: "done", exitCode: 0, runningMs: elapsed, stdout: "finished-before-deadline\n", stderr: "" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const mcp = createMcpGatewayHandler(services, {
    enabled: true,
    allowLocalResources: false,
    isEnabled: () => true,
    setEnabled: () => {},
    bindRuntimeHooks: () => {},
    getStatus: () => ({ enabled: true, allowLocalResources: false }),
  } as any);
  const server = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    server.close();
    server.closeAllConnections?.();
    await once(server, "close").catch(() => {});
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/mcp`;

  const rpc = async (payload: any, sessionId?: string) => {
    const resp = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { status: resp.status, sid: resp.headers.get("mcp-session-id"), json: await resp.json() as any };
  };
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.sid!;

  const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_wait", arguments: { node: "rel-node", bgId: "b-final", timeoutMs: 900 } } }, sid);
  assert.ok(polls >= 2, `expected final /bg/status poll before deadline, got ${polls}`);
  assert.equal(res.json.result.isError, false);
  const text = String(res.json.result.content[0].text);
  assert.match(text, /finished-before-deadline/);
  assert.doesNotMatch(text, /is still RUNNING/);
});


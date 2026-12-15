import assert from "node:assert/strict";
import { once } from "node:events";
import * as http from "node:http";
import test from "node:test";
import { writeBgInput } from "./bg-resources.ts";
import { McpToggleController } from "./mcp-config.ts";
import { createMcpGatewayHandler } from "./mcp-server.ts";
import { setNodesConfigProvider } from "./nodes-config.ts";
import { invalidateNodeHealthCache } from "./node-client.ts";
import type { NodeConfig } from "./node-types.ts";
import { MODEL_RESULT_BYTES, modelResultBytes } from "./result-envelope.ts";
import { createGatewayServices } from "./runtime.ts";
import { buildGatewayTools } from "./tools/index.ts";
import { createSubagentGateHandler } from "../subagents/gate.ts";

async function startMockNode(
  t: test.TestContext,
  name: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
): Promise<NodeConfig> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let body: any = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {}
      handler(req, res, body);
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  return {
    name,
    url: `http://127.0.0.1:${(srv.address() as any).port}`,
    token: "tok-v2",
  };
}

test("MCP schema diet: slims node_exec & node_bg, strips repeated Available/queueWaitMs across all 16 tools, and preserves legacy runtime aliases", async (t) => {
  const bgStartBodies: any[] = [];
  const cfg = await startMockNode(t, "node-alpha", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({
        ok: true,
        version: "0.4.0",
        os: "linux",
        arch: "amd64",
        journalEpoch: "ep-1",
        capabilities: [
          "command-journal-v1",
          "bg-io-v1",
          "exec-argv-v1",
          "exec-session-stdin-v1",
          "text-encoding-v1",
          "mutation-queue-v1",
          "persistent-results-v1",
          "journal-epoch-v1",
        ],
      }));
      return;
    }
    if (req.url === "/bg/start") {
      bgStartBodies.push(body);
      res.end(JSON.stringify({ bgId: `bg-${bgStartBodies.length}`, osPid: 1234, status: "running" }));
      return;
    }
    if (req.url === "/bg/status") {
      res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: "ok\n", stderr: "", finalizing: false }));
      return;
    }
    if (req.url === "/job/cancel") {
      res.end(JSON.stringify({ status: "canceled" }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  const extraNodes: NodeConfig[] = Array.from({ length: 9 }, (_, idx) => ({
    name: `worker-${idx + 2}`,
    url: cfg.url,
    token: cfg.token,
  }));
  setNodesConfigProvider(() => ({ nodes: [cfg, ...extraNodes] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  const mcp = createMcpGatewayHandler(services, controller);
  const httpSrv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  httpSrv.listen(0, "127.0.0.1");
  await once(httpSrv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    httpSrv.closeAllConnections?.();
    await new Promise<void>((r) => httpSrv.close(() => r()));
  });
  const mcpUrl = `http://127.0.0.1:${(httpSrv.address() as any).port}/mcp`;

  const rpc = async (payload: unknown, sid?: string) => {
    const resp = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify(payload),
    });
    return {
      status: resp.status,
      sid: resp.headers.get("mcp-session-id") ?? undefined,
      json: (await resp.json()) as any,
    };
  };

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const sid = init.sid!;
  assert.match(init.json.result.instructions, /Configured nodes: node-alpha, worker-2/);

  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
  const tools: any[] = list.json.result.tools;
  assert.equal(tools.length, 16);

  const execTool = tools.find((x) => x.name === "node_exec");
  const bgTool = tools.find((x) => x.name === "node_bg");
  assert.ok(Buffer.byteLength(JSON.stringify(execTool), "utf8") < 1800);
  assert.ok(Buffer.byteLength(JSON.stringify(bgTool), "utf8") < 1050);

  const execProps = Object.keys(execTool.inputSchema.properties);
  assert.ok(execProps.includes("stdin") && execProps.includes("keepStdin") && execProps.includes("sessionId"));
  assert.ok(!execProps.includes("waitTimeoutMs"));
  assert.ok(!execProps.includes("concurrent"));
  assert.ok(!execProps.includes("queueWaitMs"));
  assert.doesNotMatch(JSON.stringify(execTool), /unsupported with sessionId/i);

  const bgProps = Object.keys(bgTool.inputSchema.properties);
  assert.deepEqual(bgTool.inputSchema.properties.action.enum, ["status", "read", "write", "kill", "list"]);
  assert.ok(bgProps.includes("eof"));
  assert.ok(!bgProps.includes("command") && !bgProps.includes("program") && !bgProps.includes("shellProfile"));

  for (const tool of tools) {
    const props = tool.inputSchema.properties ?? {};
    assert.equal("queueWaitMs" in props, false, `${tool.name} still exposes queueWaitMs`);
    for (const k of ["node", "sourceNode", "targetNode"]) {
      if (props[k]?.description) {
        assert.doesNotMatch(props[k].description, /Available:/, `${tool.name}.${k} still repeats Available:`);
      }
    }
  }

  // Runtime backward compatibility: legacy waitTimeoutMs, concurrent, queueWaitMs, node_bg(start) & node_bg(cancel) still execute cleanly!
  const legacyExec = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "node_exec",
      arguments: { node: "node-alpha", command: "echo hi", waitTimeoutMs: 5000, concurrent: true, queueWaitMs: 1000 },
    },
  }, sid);
  assert.equal(legacyExec.json.result.isError, false);
  assert.equal(bgStartBodies.at(-1)?.mutationLane, "detached");

  const legacyBgStart = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "node_bg",
      arguments: { action: "start", node: "node-alpha", command: "sleep 5" },
    },
  }, sid);
  assert.equal(legacyBgStart.json.result.isError, false);

  const legacyBgCancel = await rpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "node_bg",
      arguments: { action: "cancel", node: "node-alpha", bgId: "bg-2" },
    },
  }, sid);
  assert.equal(legacyBgCancel.json.result.isError, false);
});

test("First-class sessionId + stdin over Cluster MCP: supports program/args, 300s timeout, decoupled lock release, same-session pipelining, and rolling-upgrade cwd guard", async (t) => {
  let nodeUpgraded = true;
  const events: string[] = [];
  const bgStarts: any[] = [];
  let lockHeldNow = false;
  let pollObservedWhileLockHeld = false;

  const cfg = await startMockNode(t, "sess-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      const caps = ["command-journal-v1", "bg-io-v1", "exec-argv-v1", "text-encoding-v1", "mutation-queue-v1"];
      if (nodeUpgraded) caps.push("exec-session-stdin-v1");
      res.end(JSON.stringify({ ok: true, version: "0.4.0", os: "windows", arch: "amd64", mode: "open", capabilities: caps }));
      return;
    }
    if (req.url === "/bg/start") {
      bgStarts.push(body);
      const idx = bgStarts.length;
      events.push(`start-${idx}`);
      res.end(JSON.stringify({ bgId: `sbg-${idx}`, osPid: 2000 + idx, status: "running" }));
      return;
    }
    if (req.url === "/bg/status") {
      if (lockHeldNow) pollObservedWhileLockHeld = true;
      events.push(`poll-${body.bgId}`);
      res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: `done-${body.bgId}`, stderr: "", finalizing: false }));
      return;
    }
    if (req.url === "/session/close") {
      events.push(`close-${body.sessionId}`);
      res.end(JSON.stringify({ closed: true, sessionId: body.sessionId }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  const mcp = createMcpGatewayHandler(services, controller, {
    wrapToolCall: async ({ execute }) => {
      lockHeldNow = true;
      try {
        return await execute();
      } finally {
        lockHeldNow = false;
      }
    },
  });
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await r.json()) as any;
  };

  // 1. Upgraded node: sessionId + program/args + stdin + env + 300s timeout + decoupled lock release + pipelined close!
  const [exec1, close1] = await Promise.all([
    callTool(10, "node_exec", {
      node: "sess-node",
      sessionId: "s-win",
      program: "python",
      args: ["-"],
      stdin: "print('hello from stdin')\n",
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      timeout: 300_000,
      waitTimeout: 5_000,
    }),
    callTool(11, "node_session", {
      action: "close",
      node: "sess-node",
      sessionId: "s-win",
    }),
  ]);

  assert.equal(exec1.result.isError, false, JSON.stringify(exec1));
  assert.equal(close1.result.isError, false, JSON.stringify(close1));
  assert.equal(pollObservedWhileLockHeld, false, "pollNodeExecBgWait must run OUTSIDE Cluster MCP per-node lock");
  assert.equal(bgStarts[0]?.sessionId, "s-win");
  assert.equal(bgStarts[0]?.program, "python");
  assert.equal(bgStarts[0]?.stdinData, "print('hello from stdin')\n");
  assert.equal(bgStarts[0]?.timeout, 300_000);
  // Pipelined close MUST wait until exec1 finishes polling in enqueueSession!
  const pollIdx = events.indexOf("poll-sbg-1");
  const closeIdx = events.indexOf("close-s-win");
  assert.ok(pollIdx >= 0 && closeIdx > pollIdx, `close ran before exec finished: ${JSON.stringify(events)}`);

  // 2. Rolling-upgrade guard: legacy node (!exec-session-stdin-v1) rejects sessionId + explicit cwd instead of running in wrong dir!
  nodeUpgraded = false;
  invalidateNodeHealthCache(cfg);
  const legacyCwdAttempt = await callTool(12, "node_exec", {
    node: "sess-node",
    sessionId: "s-old",
    cwd: "C:\\other",
    command: "dir",
  });
  assert.equal(legacyCwdAttempt.result.isError, true);
  assert.match(String(legacyCwdAttempt.result.content[0].text), /does not support exec-session-stdin-v1/);
});

test("BrainSession deduplication, pre-launch 409 session_busy safety, bg-resources >512 eviction + eof, and subagent stdin gate", async (t) => {
  const startedPayloads: any[] = [];
  let rejectBusy = false;

  const cfg = await startMockNode(t, "brain-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({
        ok: true,
        version: "0.4.0",
        os: "linux",
        arch: "amd64",
        capabilities: ["command-journal-v1", "bg-io-v1", "exec-argv-v1", "exec-session-stdin-v1", "mutation-queue-v1"],
      }));
      return;
    }
    if (req.url === "/bg/start") {
      if (rejectBusy) {
        res.writeHead(409);
        res.end(JSON.stringify({
          error: "session s1 is busy",
          errorCode: "session_busy",
          retryable: true,
          holderBgId: "bg-holder-99",
          holder: { kind: "session", bgId: "bg-holder-99" },
        }));
        return;
      }
      startedPayloads.push(body);
      res.end(JSON.stringify({ bgId: `bg-b-${startedPayloads.length}`, osPid: 99, status: "running" }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  t.after(() => services.watchers.bg.clearForTest());
  const gwTools = buildGatewayTools(services);
  const execTool = gwTools.find((x) => x.name === "node_exec")!;
  const ctx = { sessionId: "brain-s1", hasUI: false, getBranch: () => [] } as any;

  // 1. Two python `-` background launches with DIFFERENT stdin scripts must NOT be deduplicated!
  const r1 = await execTool.execute("tc-1", { node: "brain-node", program: "python", args: ["-"], stdin: "print(1)\n", waitTimeout: 0 }, undefined, undefined, ctx);
  const r2 = await execTool.execute("tc-2", { node: "brain-node", program: "python", args: ["-"], stdin: "print(2)\n", waitTimeout: 0 }, undefined, undefined, ctx);
  assert.equal(r1.details.deduplicated, undefined);
  assert.equal(r2.details.deduplicated, undefined);
  assert.equal(startedPayloads.length, 2);

  // 2. 409 session_busy preserves holderBgId and leaves ZERO phantom pendingBgStarts!
  rejectBusy = true;
  services.watchers.bg.clearForTest();
  const busyRes = await execTool.execute("tc-3", { node: "brain-node", sessionId: "s1", command: "pwd", waitTimeout: 0 }, undefined, undefined, ctx);
  assert.equal(busyRes.isError, true);
  assert.equal(busyRes.details.errorCode, "session_busy");
  assert.equal(busyRes.details.holderBgId, "bg-holder-99");
  assert.equal(services.watchers.bg.hasActiveForSession("brain-s1"), false, "409 session_busy must not leak pendingBgStarts");

  // 3. bg-resources 512-slot eviction with HTTP 202 accepted + eof=true never exhausts tracking capacity!
  let lastWriteBody: any;
  for (let i = 0; i < 530; i++) {
    const bgId = `job-cap-${i}`;
    await writeBgInput(
      cfg,
      bgId,
      i % 2 === 0 ? "hello\n" : "",
      async (path, body) => {
        if (path === "/bg/read") {
          return { input: { nextSeq: 1, pendingSeq: 0, lastSeq: 0, status: "ready", closed: false } };
        }
        lastWriteBody = body;
        return { status: "accepted", inputSeq: 1 };
      },
      i % 2 === 1,
    );
  }
  assert.equal(lastWriteBody?.eof, true);

  // 4. Subagent gate allows one-shot stdin, blocks keepStdin: true and >256 KiB stdin.
  const gate = createSubagentGateHandler({
    sessionId: "subagent:test-1",
    mode: "act",
    allowedNodes: ["brain-node"],
    effectiveTools: ["node_exec"],
    maxTurns: 5,
    deadlineAt: Date.now() + 15_000,
    getNodeConfig: () => cfg,
  });
  const subCtx = { sessionId: "subagent:test-1", getBranch: () => [] };
  assert.equal(
    await gate({ toolName: "node_exec", input: { node: "brain-node", program: "python", args: ["-"], stdin: "print(1)\n" } }, subCtx),
    undefined,
  );
  assert.equal(
    (await gate({ toolName: "node_exec", input: { node: "brain-node", command: "sh", keepStdin: true } }, subCtx))?.block,
    true,
  );
  assert.equal(
    (await gate({ toolName: "node_exec", input: { node: "brain-node", command: "sh", stdin: "a".repeat(262_145) } }, subCtx))?.block,
    true,
  );
});

test("node_wait: timeoutMs=0, smart cursor on >100 KiB running job, and ANSI-heavy tailPath under 32 KiB without corrupting terminal resultRef", async (t) => {
  let jobTerminal = false;
  // ANSI-heavy log content (6x JSON escape expansion for \x1b -> \u001b!) with multi-byte UTF-8 boundary
  const ansiChunk = "\x1b[31m错误日志行：训练进度梯度爆炸检查点\x1b[0m\n".repeat(350);
  const fullLogBuf = Buffer.from(ansiChunk, "utf8");

  const cfg = await startMockNode(t, "wait-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/bg/status") {
      if (!jobTerminal) {
        res.end(JSON.stringify({
          bgId: body.bgId,
          status: "running",
          runningMs: 12_300,
          stdout: "live-tail-step-99\n",
          stderr: "",
          stdoutBytes: 204_800,
          stderrBytes: 0,
          stdoutTextBytes: 204_800,
          stderrTextBytes: 0,
        }));
        return;
      }
      res.end(JSON.stringify({
        bgId: body.bgId,
        status: "done",
        exitCode: 0,
        runningMs: 20_000,
        stdout: "\x1b[32mterminal-tail\x1b[0m\n".repeat(400),
        stderr: "",
        stdoutHead: "head-line\n",
        stdoutBytes: 80_000,
        stderrBytes: 0,
        stdoutTextBytes: 80_000,
        stderrTextBytes: 0,
        outputTruncated: true,
        tailTruncated: true,
        finalizing: false,
        resultRef: { id: "cmd-true-terminal-ref" },
        resultMode: "reference",
        resultBytes: 80_000,
        resultState: "ready",
        captureComplete: true,
      }));
      return;
    }
    if (req.url === "/bg/read") {
      // Should NOT be called with offset 0 when cursor is omitted on a 204 KiB running job!
      const cOut = Number(body.cursor?.stdout ?? 0);
      res.end(JSON.stringify({
        bgId: body.bgId,
        status: jobTerminal ? "done" : "running",
        stdout: cOut === 0 ? "STALE_OFFSET_ZERO_OUTPUT\n" : "fresh-incremental-delta\n",
        stderr: "",
        cursor: { stdout: cOut + 24, stderr: 0 },
      }));
      return;
    }
    if (req.url === "/fs/stat") {
      res.end(JSON.stringify({ exists: true, type: "file", size: fullLogBuf.length }));
      return;
    }
    if (req.url === "/read") {
      const off = Number(body.offset ?? 0);
      const lim = Number(body.limit ?? 4096);
      const slice = fullLogBuf.subarray(off, off + lim);
      // Simulate Go publishHTTPResponseObservation returning an observation resultRef + base64 on mid-UTF8 slice!
      res.end(JSON.stringify({
        path: body.path,
        offset: off,
        bytes: slice.length,
        encoding: "base64",
        content: slice.toString("base64"),
        resultRef: { id: "/read:hijack-observation-ref" },
        resultMode: "reference",
        resultState: "ready",
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  const mcp = createMcpGatewayHandler(services, controller);
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;

  const callWait = async (id: number, args: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "node_wait", arguments: args } }),
    });
    return (await r.json()) as any;
  };

  // 1. timeoutMs=0 on 200 KiB running job without cursor: shows live tail (NOT stale offset 0!) and returns up-to-date cursor!
  const check0 = await callWait(1, { node: "wait-node", bgId: "job-1", timeoutMs: 0 });
  assert.equal(check0.result.isError, false);
  const text0 = String(check0.result.content[0].text);
  assert.match(text0, /timeoutMs=0/);
  assert.match(text0, /live-tail-step-99/);
  assert.doesNotMatch(text0, /STALE_OFFSET_ZERO_OUTPUT/);
  assert.match(text0, /"stdout":204800/);

  // 2. Subsequent call WITH cursor reads incremental delta via /bg/read + tails ANSI log within 32 KiB budget!
  const checkInc = await callWait(2, {
    node: "wait-node",
    bgId: "job-1",
    timeoutMs: 0,
    cursor: { stdout: 204_800, stderr: 0 },
    tailPath: "/var/log/train.log",
    tailBytes: 12_288,
  });
  assert.equal(checkInc.result.isError, false, JSON.stringify(checkInc));
  const textInc = String(checkInc.result.content[0].text);
  assert.match(textInc, /fresh-incremental-delta/);
  assert.match(textInc, /--- tail of \/var\/log\/train\.log/);
  assert.match(textInc, /错误日志行/);
  assert.ok(modelResultBytes(checkInc.result) <= MODEL_RESULT_BYTES);

  // 3. Terminal job + 12 KiB ANSI tailPath: must NOT be hijacked by /read's observation resultRef and must stay <= 32 KiB!
  jobTerminal = true;
  const checkTerm = await callWait(3, {
    node: "wait-node",
    bgId: "job-1",
    timeoutMs: 1000,
    tailPath: "/var/log/train.log",
    tailBytes: 12_288,
  });
  assert.equal(checkTerm.result.isError, false, JSON.stringify(checkTerm));
  const textTerm = String(checkTerm.result.content[0].text);
  assert.match(textTerm, /cmd-true-terminal-ref/);
  assert.doesNotMatch(textTerm, /hijack-observation-ref/);
  assert.doesNotMatch(textTerm, /result_reference_unavailable/);
  assert.ok(modelResultBytes(checkTerm.result) <= MODEL_RESULT_BYTES);
});

test("node_wait ANSI terminal budget + footer preservation + 416 live tail + enqueueSession abort + legacy short session timeout", async (t) => {
  // 22 KiB of raw ANSI output expands > 32 KiB in JSON ("\u001b"), testing terminal budget without tailPath!
  const ansiInlineStdout = "\x1b[32mOK\x1b[0m\n".repeat(1_850);
  let mode: "ansi-terminal-no-ref" | "ansi-terminal-with-ref" | "cursor-terminal-ref" | "running-416" = "ansi-terminal-no-ref";
  const legacySessionBodies: any[] = [];

  const cfg = await startMockNode(t, "edge-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      // Legacy node without exec-session-stdin-v1 to verify short timeout /session/exec queueWaitMs behavior
      res.end(JSON.stringify({
        ok: true,
        version: "0.4.0",
        os: "linux",
        arch: "amd64",
        capabilities: ["command-journal-v1", "mutation-queue-v1"],
      }));
      return;
    }
    if (req.url === "/command/head") {
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: 0, nextSeq: 1 }));
      return;
    }
    if (req.url === "/session/exec") {
      legacySessionBodies.push(body);
      res.end(JSON.stringify({ exitCode: 0, stdout: "short-ok\n", stderr: "" }));
      return;
    }
    if (req.url === "/bg/status") {
      if (mode === "ansi-terminal-no-ref") {
        res.end(JSON.stringify({
          bgId: body.bgId,
          status: "done",
          exitCode: 0,
          stdout: ansiInlineStdout,
          stderr: "",
          stdoutTextBytes: Buffer.byteLength(ansiInlineStdout),
          stderrTextBytes: 0,
          outputTruncated: false,
          finalizing: false,
        }));
        return;
      }
      if (mode === "ansi-terminal-with-ref") {
        res.end(JSON.stringify({
          bgId: body.bgId,
          status: "done",
          exitCode: 0,
          stdout: ansiInlineStdout,
          stderr: "",
          stdoutTextBytes: 50_000,
          stderrTextBytes: 0,
          outputTruncated: true,
          finalizing: false,
          resultRef: { id: "cmd-ansi-footer-preserved" },
          resultMode: "reference",
          resultBytes: 50_000,
          resultState: "ready",
        }));
        return;
      }
      if (mode === "cursor-terminal-ref") {
        // Non-truncated UTF-8 text (<=24 KiB) whose raw source capture exceeded 32 KiB (resultMode: "reference")
        res.end(JSON.stringify({
          bgId: body.bgId,
          status: "done",
          exitCode: 0,
          stdout: "final-utf16-decoded\n",
          stderr: "",
          stdoutTextBytes: 21,
          stderrTextBytes: 0,
          outputTruncated: false,
          finalizing: false,
          resultRef: { id: "cmd-utf16-ref" },
          resultMode: "reference",
          resultBytes: 42_000,
          resultState: "ready",
        }));
        return;
      }
      res.end(JSON.stringify({
        bgId: body.bgId,
        status: "running",
        runningMs: 4200,
        stdout: "recovered-live-tail-after-416\n",
        stderr: "",
        stdoutTextBytes: 120,
        stderrTextBytes: 0,
      }));
      return;
    }
    if (req.url === "/bg/read") {
      if (mode === "running-416") {
        res.writeHead(416, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "cursor out of range", errorCode: "invalid_output_cursor" }));
        return;
      }
      res.end(JSON.stringify({
        bgId: body.bgId,
        status: "done",
        stdout: "delta-final-line\n",
        stderr: "",
        cursor: { stdout: 21, stderr: 0 },
        gap: { stdout: true, stderr: false },
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  const mcp = createMcpGatewayHandler(services, controller);
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const rpc = async (id: number, name: string, args: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await r.json()) as any;
  };

  // 1. ANSI terminal without tailPath or resultRef: stays <= 32 KiB and NEVER turns exitCode 0 into result_reference_unavailable!
  const ansiNoRef = await rpc(1, "node_wait", { node: "edge-node", bgId: "b-ansi-1", timeoutMs: 100 });
  assert.equal(ansiNoRef.result.isError, false, JSON.stringify(ansiNoRef));
  assert.doesNotMatch(String(ansiNoRef.result.content[0].text), /result_reference_unavailable/);
  assert.ok(modelResultBytes(ansiNoRef.result) <= MODEL_RESULT_BYTES);

  // 2. ANSI terminal with resultRef: truncates body while preserving the resultRef footer!
  mode = "ansi-terminal-with-ref";
  const ansiWithRef = await rpc(2, "node_wait", { node: "edge-node", bgId: "b-ansi-2", timeoutMs: 100 });
  assert.equal(ansiWithRef.result.isError, false);
  assert.match(String(ansiWithRef.result.content[0].text), /cmd-ansi-footer-preserved/);
  assert.ok(modelResultBytes(ansiWithRef.result) <= MODEL_RESULT_BYTES);

  // 3. Terminal cursor completion with resultMode="reference" & !truncated & page.gap: preserves delta text and surfaces gap note!
  mode = "cursor-terminal-ref";
  const cursorTermRef = await rpc(3, "node_wait", {
    node: "edge-node",
    bgId: "b-cur-ref",
    timeoutMs: 100,
    cursor: { stdout: 4, stderr: 0 },
  });
  assert.equal(cursorTermRef.result.isError, false);
  const cursorTermText = String(cursorTermRef.result.content[0].text);
  assert.match(cursorTermText, /delta-final-line/);
  assert.match(cursorTermText, /ring buffer rolled past previous cursor/);
  assert.match(cursorTermText, /cmd-utf16-ref/);

  // 4. Running job 416 out-of-range cursor fallback: renders live tail from lastStatus instead of blank output!
  mode = "running-416";
  const running416 = await rpc(4, "node_wait", {
    node: "edge-node",
    bgId: "b-416",
    timeoutMs: 0,
    cursor: { stdout: 999_999, stderr: 0 },
  });
  assert.equal(running416.result.isError, false);
  const running416Text = String(running416.result.content[0].text);
  assert.match(running416Text, /cursor out of range; reset to current live tail/);
  assert.match(running416Text, /recovered-live-tail-after-416/);

  // 5. Legacy /session/exec over MCP with short timeout=5000 leaves queueWaitMs omitted (does NOT inflate to 50000)!
  const shortLegacySess = await rpc(5, "node_exec", {
    node: "edge-node",
    sessionId: "s-short",
    command: "echo fast",
    timeout: 5_000,
  });
  assert.equal(shortLegacySess.result.isError, false);
  assert.equal(legacySessionBodies.at(-1)?.timeout, 5_000);
  assert.equal(legacySessionBodies.at(-1)?.queueWaitMs, undefined);

  // 6. enqueueSession abort-while-queued rejects immediately and does not block subsequent tasks!
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  let firstEntered!: () => void;
  const firstReady = new Promise<void>((r) => { firstEntered = r; });
  const task1 = services.commands.enqueueSession(cfg, "s-abort", async () => {
    firstEntered();
    await firstGate;
    return "t1";
  });
  await firstReady;
  const abortCtrl = new AbortController();
  const task2 = services.commands.enqueueSession(cfg, "s-abort", async () => "t2-should-not-run", abortCtrl.signal);
  const task3Order: string[] = [];
  const task3 = services.commands.enqueueSession(cfg, "s-abort", async () => {
    task3Order.push("t3");
    return "t3";
  });
  abortCtrl.abort(new Error("queued-abort-now"));
  await assert.rejects(task2, /queued-abort-now/);
  releaseFirst();
  assert.equal(await task1, "t1");
  assert.equal(await task3, "t3");
  assert.deepEqual(task3Order, ["t3"]);

  // 7. subagents/gate.ts rejects invalid shellProfile and program+shellProfile upfront!
  const gate = createSubagentGateHandler({
    mode: "act",
    allowedNodes: ["edge-node"],
    deadlineAt: Date.now() + 30_000,
  } as any);
  const subCtx = { sessionId: "subagent:test-edge", getBranch: () => [] };
  const badShell = await gate({ toolName: "node_exec", input: { node: "edge-node", command: "dir", shellProfile: "zsh" } } as any, subCtx as any);
  assert.equal(badShell?.block, true);
  const badProgShell = await gate({ toolName: "node_exec", input: { node: "edge-node", program: "python", shellProfile: "pwsh" } } as any, subCtx as any);
  assert.equal(badProgShell?.block, true);
});

test("standalone gateway-only MCP deducts same-sessionId queue wait from node_exec deadline and node_bg kill clears bgInput state", async (t) => {
  let seq = 0;
  const cfg = await startMockNode(t, "standalone-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({
        ok: true,
        version: "0.4.0",
        os: "linux",
        arch: "amd64",
        capabilities: ["command-journal-v1", "bg-io-v1", "exec-argv-v1", "exec-session-stdin-v1", "mutation-queue-v1"],
      }));
      return;
    }
    if (req.url === "/command/head") {
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: seq, nextSeq: seq + 1 }));
      return;
    }
    if (req.url === "/bg/start") {
      seq = body.commandSeq ?? seq + 1;
      res.end(JSON.stringify({ bgId: `bg-sa-${seq}`, osPid: 5000 + seq, status: "running" }));
      return;
    }
    if (req.url === "/bg/status") {
      res.end(JSON.stringify({ bgId: body.bgId, status: "running", runningMs: 500, stdout: "", stderr: "" }));
      return;
    }
    if (req.url === "/bg/read") {
      res.end(JSON.stringify({
        bgId: body.bgId,
        status: "running",
        stdout: "",
        stderr: "",
        cursor: { stdout: 0, stderr: 0 },
        input: { status: "idle", closed: false, nextSeq: 1, lastSeq: 0, pendingSeq: 0 },
      }));
      return;
    }
    if (req.url === "/bg/write") {
      // Simulate pending ("accepted") non-EOF write so state.pending remains populated until forgetBgInputState runs!
      res.end(JSON.stringify({ bgId: body.bgId, status: "accepted", inputSeq: body.inputSeq }));
      return;
    }
    if (req.url === "/job/cancel") {
      res.end(JSON.stringify({ jobId: body.jobId, status: "canceled", canceled: true }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  // Note: NO options.wrapToolCall — exercises standalone gateway-only MCP mode!
  const mcp = createMcpGatewayHandler(services, controller);
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const rpc = async (id: number, name: string, args: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await r.json()) as any;
  };

  // 1. Two concurrent same-sessionId node_exec calls in standalone gateway-only mode:
  //    Call 1 waits ~550ms before backgrounding; Call 2 (waitTimeout: 750ms) MUST deduct the ~550ms spent waiting
  //    in enqueueSession and background around t=~750ms (NOT 550 + 750 = 1300ms+)!
  const t0 = Date.now();
  const [res1, res2] = await Promise.all([
    rpc(1, "node_exec", {
      node: "standalone-node",
      sessionId: "s-wall",
      command: "sleep 30",
      waitTimeout: 550,
    }),
    rpc(2, "node_exec", {
      node: "standalone-node",
      sessionId: "s-wall",
      command: "sleep 30",
      waitTimeout: 750,
    }),
  ]);
  const totalElapsed = Date.now() - t0;
  assert.equal(res1.result.isError, false, JSON.stringify(res1));
  assert.equal(res2.result.isError, false, JSON.stringify(res2));
  assert.match(String(res1.result.content[0].text), /NODE_EXEC_ACCEPTED_BACKGROUND/);
  assert.match(String(res2.result.content[0].text), /NODE_EXEC_ACCEPTED_BACKGROUND/);
  assert.ok(
    totalElapsed < 1_150,
    `standalone gateway-only Call 2 failed to deduct enqueueSession wait time from deadline: took ${totalElapsed}ms (expected ~750ms, <1150ms)`,
  );

  // 2. node_bg(action="kill") calls forgetBgInputState so stale pending bgInput entries are cleared immediately!
  const write1 = await rpc(3, "node_bg", {
    action: "write",
    node: "standalone-node",
    bgId: "bg-kill-clean",
    input: "hello\n",
  });
  assert.equal(write1.result.isError, false);
  const killRes = await rpc(4, "node_bg", {
    action: "kill",
    node: "standalone-node",
    bgId: "bg-kill-clean",
  });
  assert.equal(killRes.result.isError, false);
  // If forgetBgInputState was NOT called on kill, a fresh write with remote nextSeq=1/lastSeq=0 would fail with
  // "previous BG input is still pending"; after forgetBgInputState, state is cleared cleanly!
  const writeAfterKill = await rpc(5, "node_bg", {
    action: "write",
    node: "standalone-node",
    bgId: "bg-kill-clean",
    input: "restarted-same-id\n",
  });
  assert.equal(writeAfterKill.result.isError, false, JSON.stringify(writeAfterKill));
});

test("node_exec detached:true and timeout:0 support unlimited lifetime, MCP decoupled poll forwarding, and fail-closed validation", async (t) => {
  let seq = 0;
  const startedBodies: any[] = [];
  let legacyCaps = false;
  const cfg = await startMockNode(t, "detach-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({
        ok: true,
        version: "0.4.0",
        os: "windows",
        arch: "amd64",
        capabilities: legacyCaps
          ? ["command-journal-v1", "bg-io-v1", "mutation-queue-v1"]
          : ["command-journal-v1", "bg-io-v1", "exec-argv-v1", "exec-session-stdin-v1", "mutation-queue-v1", "text-encoding-v1"],
      }));
      return;
    }
    if (req.url === "/command/head") {
      res.end(JSON.stringify({ streamId: body.streamId, headSeq: seq, nextSeq: seq + 1 }));
      return;
    }
    if (req.url === "/bg/start") {
      seq = body.commandSeq ?? seq + 1;
      startedBodies.push(body);
      const osPid = body.command === "zero-pid-case" ? 0 : 7000 + seq;
      res.end(JSON.stringify({ bgId: `bg-det-${seq}`, osPid, status: "running" }));
      return;
    }
    if (req.url === "/bg/status") {
      res.end(JSON.stringify({ bgId: body.bgId, osPid: 7000 + seq, status: "running", runningMs: 100, stdout: "", stderr: "" }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  // 1. Direct gateway MCP with wrapToolCall (exercises decoupled poll path AND immediate detached path)
  const services = createGatewayServices();
  const controller = new McpToggleController({ initialEnabled: true, mode: "gateway-only", allowLocalResources: true });
  const mcp = createMcpGatewayHandler(services, controller, {
    wrapToolCall: async ({ execute }) => execute("runtime:mcp-exec:detach-node"),
  });
  const srv = http.createServer((req, res) => { void mcp.handleRequest(req, res, {}); });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    mcp.closeAllSessions();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const url = `http://127.0.0.1:${(srv.address() as any).port}/mcp`;
  const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return (await r.json()) as any;
  };

  // tools/list advertises detached on node_exec and clarifies node_list & Windows argv guidance
  const listed = await rpc(1, "tools/list", {});
  const execSchema = listed.result.tools.find((tool: any) => tool.name === "node_exec");
  const listSchema = listed.result.tools.find((tool: any) => tool.name === "node_list");
  assert.ok(execSchema?.inputSchema?.properties?.detached, "node_exec must advertise detached");
  assert.match(String(execSchema.description), /detached:true/);
  assert.match(String(execSchema.description), /argv/);
  assert.match(String(listSchema.description), /node_status/);

  // 1a. detached:true omits timeout on /bg/start, skips 25s poll immediately, and prints osPid + timeout: none
  const t0 = Date.now();
  const detRes = await rpc(2, "tools/call", {
    name: "node_exec",
    arguments: { node: "detach-node", program: "python", args: ["train.py"], detached: true },
  });
  assert.ok(Date.now() - t0 < 2_000, "detached:true must not wait 25s when waitTimeout is omitted");
  assert.equal(detRes.result.isError, false, JSON.stringify(detRes));
  assert.match(String(detRes.result.content[0].text), /osPid: 7001/);
  assert.match(String(detRes.result.content[0].text), /timeout: none \(no auto-kill\)/);
  assert.equal("timeout" in startedBodies[0], false, "detached:true must omit timeout on /bg/start");

  // 1b. Decoupled MCP poll with timeout:0 + waitTimeout:150 MUST preserve timeout: none after polling
  const zeroTimeoutPoll = await rpc(3, "tools/call", {
    name: "node_exec",
    arguments: { node: "detach-node", command: "python server.py", timeout: 0, waitTimeout: 150 },
  });
  assert.equal(zeroTimeoutPoll.result.isError, false, JSON.stringify(zeroTimeoutPoll));
  assert.match(String(zeroTimeoutPoll.result.content[0].text), /timeout: none \(no auto-kill\)/);
  assert.equal("timeout" in startedBodies[1], false, "timeout:0 must omit timeout on /bg/start");

  // 1c. Decoupled MCP poll with normal finite timeout MUST NOT print timeout: none
  const finiteTimeoutPoll = await rpc(4, "tools/call", {
    name: "node_exec",
    arguments: { node: "detach-node", command: "sleep 60", waitTimeout: 150 },
  });
  assert.equal(finiteTimeoutPoll.result.isError, false, JSON.stringify(finiteTimeoutPoll));
  assert.doesNotMatch(String(finiteTimeoutPoll.result.content[0].text), /timeout: none/);
  assert.equal(startedBodies[2].timeout, 120_000);

  // 1d. osPid=0 must not emit "osPid: 0"
  const zeroPidRes = await rpc(5, "tools/call", {
    name: "node_exec",
    arguments: { node: "detach-node", command: "zero-pid-case", detached: true },
  });
  assert.equal(zeroPidRes.result.isError, false);
  assert.doesNotMatch(String(zeroPidRes.result.content[0].text), /osPid:/);

  // 1e. MCP validation rejects invalid detached combinations (sessionId, exclusive, concurrent:false, positive timeout)
  for (const [id, badArgs, pattern] of [
    [6, { node: "detach-node", command: "echo hi", detached: true, sessionId: "s1" }, /sessionId/],
    [7, { node: "detach-node", command: "echo hi", detached: true, exclusive: true }, /exclusive/],
    [8, { node: "detach-node", command: "echo hi", detached: true, concurrent: false }, /exclusive|concurrent/],
    [9, { node: "detach-node", command: "echo hi", detached: true, timeout: 5000 }, /positive timeout/],
  ] as const) {
    const badRes = await rpc(id, "tools/call", { name: "node_exec", arguments: badArgs });
    assert.ok(badRes.error, `expected JSON-RPC validation error for ${JSON.stringify(badArgs)}`);
    assert.match(String(badRes.error.message), pattern);
  }

  // 2. Direct tool-level validation: subagent rejects detached:true, legacy sessionId rejects timeout:0
  const gatewayTools = new Map(buildGatewayTools(services).map((tool) => [tool.name, tool]));
  const subRes = await gatewayTools.get("node_exec")!.execute(
    "sub-det",
    { node: "detach-node", command: "sleep 10", detached: true },
    undefined,
    undefined,
    { sessionId: "subagent-0123456789abcdef0123456789abcdef", hasUI: false, getBranch: () => [] } as any,
  );
  assert.equal(subRes.isError, true);
  assert.match(String((subRes.content[0] as any).text), /not permitted in subagent/);

  // Legacy node without exec-session-stdin-v1 must reject sessionId + timeout:0
  legacyCaps = true;
  invalidateNodeHealthCache(cfg);
  const legacyRes = await gatewayTools.get("node_exec")!.execute(
    "legacy-zero",
    { node: "detach-node", command: "echo hi", sessionId: "s-legacy", timeout: 0 },
    undefined,
    undefined,
    { sessionId: "main-sess", hasUI: false, getBranch: () => [] } as any,
  );
  assert.equal(legacyRes.isError, true);
  assert.match(String((legacyRes.content[0] as any).text), /exec-session-stdin-v1/);
});

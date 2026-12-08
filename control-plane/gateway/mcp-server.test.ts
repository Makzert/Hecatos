import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGatewayServices } from "./runtime.ts";
import { createGatewayServer } from "./gateway-server.ts";

interface MockBgJob {
  bgId: string;
  command: string;
  status: "running" | "done" | "canceled";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  pollsUntilExit: number;
  polls: number;
}

async function startMockNodeAgent() {
  const jobs = new Map<string, MockBgJob>();
  const streamHeads = new Map<string, number>();
  const recordedCommands: Array<{ streamId: string; commandSeq: number; command: string }> = [];
  let nextBg = 1;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.url === "/health") {
      send(200, {
        status: "ok",
        hostname: "mock-node",
        os: "linux",
        arch: "amd64",
        version: "0.9.0",
        mode: "full",
        uptime: 42,
        journalEpoch: "epoch-test-1",
        capabilities: ["command-journal-v1", "bg-io-v1", "journal-epoch-v1", "persistent-results-v1", "text-encoding-v1"],
      });
      return;
    }
    if (req.url === "/capabilities") {
      send(200, {
        capabilities: ["command-journal-v1", "bg-io-v1", "journal-epoch-v1", "persistent-results-v1", "text-encoding-v1"],
      });
      return;
    }
    if (req.url === "/command/head") {
      const streamId = String(body.streamId ?? "");
      const headSeq = streamHeads.get(streamId) ?? 0;
      send(200, { streamId, headSeq, nextSeq: headSeq + 1 });
      return;
    }
    if (req.url === "/bg/start") {
      const streamId = String(body.streamId ?? "");
      const prevHead = streamHeads.get(streamId) ?? 0;
      const commandSeq = Number(body.commandSeq ?? prevHead + 1);
      if (streamId && commandSeq !== prevHead + 1) {
        send(409, {
          error: "sequence_conflict",
          streamId,
          headSeq: prevHead,
          expectedSeq: prevHead + 1,
        });
        return;
      }
      if (streamId) {
        streamHeads.set(streamId, commandSeq);
      }
      const bgId = `bg-${nextBg++}`;
      const cmd = String(body.command ?? "");
      recordedCommands.push({ streamId, commandSeq, command: cmd });
      const pollsUntilExit = cmd.includes("SLOW_FOREVER") ? 999 : cmd.includes("SLOW_FINISH") ? 2 : 0;
      const job: MockBgJob = {
        bgId,
        command: cmd,
        status: pollsUntilExit === 0 ? "done" : "running",
        exitCode: pollsUntilExit === 0 ? 0 : null,
        stdout: pollsUntilExit === 0 ? `ran:${cmd}` : cmd.includes("LOUD_FOREVER") ? "x".repeat(3500) : "working...",
        stderr: "",
        pollsUntilExit,
        polls: 0,
      };
      jobs.set(bgId, job);
      send(200, {
        bgId,
        osPid: 1000 + nextBg,
        command: cmd,
        status: job.status,
      });
      return;
    }
    if (req.url === "/bg/status") {
      const job = jobs.get(body.bgId);
      if (!job) {
        send(404, { error: "unknown bgId" });
        return;
      }
      job.polls++;
      if (job.status === "running" && job.polls >= job.pollsUntilExit) {
        job.status = "done";
        job.exitCode = 0;
        job.stdout = `done:${job.command}`;
      }
      send(200, {
        bgId: job.bgId,
        osPid: 1001,
        command: job.command,
        status: job.status,
        exitCode: job.exitCode,
        stdout: job.stdout,
        stderr: job.stderr,
        runningMs: 120,
        outputTruncated: false,
      });
      return;
    }
    if (req.url === "/job/cancel") {
      const job = jobs.get(body.jobId);
      if (job) {
        job.status = "canceled";
        job.exitCode = 143;
      }
      send(200, { status: "canceled" });
      return;
    }
    send(404, { error: `unhandled mock path: ${req.url}` });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    jobs,
    recordedCommands,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function rpc(baseUrl: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : undefined,
  };
}

test("MCP Streamable HTTP handshake, schema cleanliness, direct execution under HECATOS_MANAGED_BRAIN=1, and node_wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-mcp-test-"));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
  const mockNode = await startMockNodeAgent();
  const nodesFile = join(dir, "nodes.json");
  writeFileSync(
    nodesFile,
    JSON.stringify({
      nodes: [
        {
          name: "alpha",
          url: mockNode.url,
          token: "node-secret",
          allowInsecureHttp: true,
          transport: "legacy-http",
        },
      ],
    }),
  );
  process.env.PI_NODES_CONFIG = nodesFile;
  // Simulate full-mode process environment where Brain sessions set HECATOS_MANAGED_BRAIN=1
  process.env.HECATOS_MANAGED_BRAIN = "1";

  const services = createGatewayServices();
  const gateway = createGatewayServer({
    services,
    allowLocalResources: false,
    mcpEnabled: true,
    persistMcpConfig: false,
  });
  await new Promise<void>((r) => gateway.server.listen(0, "127.0.0.1", r));
  const { port } = gateway.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /mcp returns 405 Method Not Allowed with Allow header
    const getRes = await fetch(`${baseUrl}/mcp`);
    assert.equal(getRes.status, 405);
    assert.match(getRes.headers.get("allow") ?? "", /POST/);
    assert.match(getRes.headers.get("allow") ?? "", /DELETE/);

    // 2. initialize allocates Mcp-Session-Id and negotiates version
    const init = await rpc(baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-client", version: "1.0" } },
    });
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id");
    assert.ok(sid && sid.length > 0);
    assert.equal(init.json.result.protocolVersion, "2025-03-26");
    assert.equal(init.json.result.serverInfo.name, "hecatos-gateway");

    // 3. notifications/initialized returns 202 Accepted with empty body
    const notif = await rpc(
      baseUrl,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "mcp-session-id": sid },
    );
    assert.equal(notif.status, 202);
    assert.equal(notif.json, undefined);

    // 4. ping works
    const ping = await rpc(baseUrl, { jsonrpc: "2.0", id: 2, method: "ping" }, { "mcp-session-id": sid });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.json.result, {});

    // 5. tools/list has clean object inputSchemas, includes node_wait, excludes Brain/UI/local tools
    const list = await rpc(baseUrl, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-session-id": sid });
    assert.equal(list.status, 200);
    const tools: Array<{ name: string; inputSchema: any }> = list.json.result.tools;
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("node_status"));
    assert.ok(names.includes("node_exec"));
    assert.ok(names.includes("node_wait"));
    assert.ok(names.includes("node_bg"));
    assert.ok(names.includes("node_transfer"));
    assert.ok(!names.includes("session_wait"));
    assert.ok(!names.includes("node_image"));
    assert.ok(!names.includes("node_video"));
    // Local resource tools omitted because allowLocalResources=false
    assert.ok(!names.includes("node_upload"));
    assert.ok(!names.includes("node_download"));
    assert.ok(!names.includes("node_update"));
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} inputSchema must be object`);
      assert.equal(tool.inputSchema.anyOf, undefined, `${tool.name} must not expose Raft recovery union`);
    }

    // 6. Disallowed local tool & internal recovery args are rejected cleanly
    const deniedLocal = await rpc(
      baseUrl,
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_upload", arguments: {} } },
      { "mcp-session-id": sid },
    );
    assert.equal(deniedLocal.json.error.code, -32602);

    const deniedRecovery = await rpc(
      baseUrl,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_exec", arguments: { recovery: {} } } },
      { "mcp-session-id": sid },
    );
    assert.equal(deniedRecovery.json.error.code, -32602);

    const deniedTakeoverParam = await rpc(
      baseUrl,
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_status", arguments: { operationRef: "abc" } } },
      { "mcp-session-id": sid },
    );
    assert.equal(deniedTakeoverParam.json.error.code, -32602);

    // 7. node_status works via MCP
    const statusCall = await rpc(
      baseUrl,
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_status", arguments: {} } },
      { "mcp-session-id": sid },
    );
    assert.equal(statusCall.status, 200);
    assert.equal(statusCall.json.result.isError, false);
    assert.match(statusCall.json.result.content[0].text, /1\/1 nodes online/);

    // 8. node_exec synchronous execution works even while HECATOS_MANAGED_BRAIN=1 (no StageStore error!)
    const execSync = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "echo hi" } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(execSync.status, 200);
    assert.equal(execSync.json.result.isError, false);
    assert.match(execSync.json.result.content[0].text, /ran:echo hi/);

    // 9. node_exec backgrounded (waitTimeout=0) rewrites hint to node_wait, then node_wait waits until finished
    const execBg = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "SLOW_FINISH", waitTimeout: 0 } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(execBg.status, 200);
    assert.equal(execBg.json.result.isError, false);
    const bgText: string = execBg.json.result.content[0].text;
    assert.match(bgText, /node_wait\(/);
    assert.doesNotMatch(bgText, /session_wait/);
    const bgMatch = /bgId:\s*(\S+)/.exec(bgText);
    assert.ok(bgMatch?.[1]);

    const waited = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "node_wait", arguments: { node: "alpha", bgId: bgMatch[1], timeoutMs: 5000 } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(waited.status, 200);
    assert.equal(waited.json.result.isError, false);
    assert.match(waited.json.result.content[0].text, /done:SLOW_FINISH/);

    // 10. node_wait timeout with >3KB stdout tail returns isError=false (P2-1) and does not cancel job
    const execForever = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "SLOW_FOREVER LOUD_FOREVER", waitTimeout: 0 } },
      },
      { "mcp-session-id": sid },
    );
    const foreverBgId = /bgId:\s*(\S+)/.exec(execForever.json.result.content[0].text)?.[1];
    assert.ok(foreverBgId);
    const waitTimeout = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "node_wait", arguments: { node: "alpha", bgId: foreverBgId, timeoutMs: 120 } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(waitTimeout.status, 200);
    assert.equal(waitTimeout.json.result.isError, false);
    assert.match(waitTimeout.json.result.content[0].text, /wait timed out/i);
    assert.equal(mockNode.jobs.get(foreverBgId)?.status, "running");

    // 10b. P1-1: MCP background execution never registers watchers or arms watcher timers
    assert.equal(services.watchers.snapshot().bgTimers, 0);
    assert.equal(services.watchers.bg.get("alpha", foreverBgId), undefined);

    // 10c. P1-2: Invalid tool arguments fail TypeBox schema validation with -32602
    const badLimit = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: "bad-limit",
        method: "tools/call",
        params: { name: "node_bg", arguments: { action: "read", node: "alpha", bgId: foreverBgId, limit: "abc" } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(badLimit.status, 200);
    assert.equal(badLimit.json.error.code, -32602);

    const missingCmd = await rpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: "missing-cmd",
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha" } },
      },
      { "mcp-session-id": sid },
    );
    assert.equal(missingCmd.status, 200);
    assert.equal(missingCmd.json.error.code, -32602);

    // 10d. P0-2: CSRF Origin rejection, Content-Type enforcement, and loopback DNS-rebinding Host defense
    const evilOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "o1", method: "ping" }),
    });
    assert.equal(evilOrigin.status, 403);

    const textPlainMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "ct1", method: "ping" }),
    });
    assert.equal(textPlainMcp.status, 415);

    const textPlainToggle = await fetch(`${baseUrl}/mcp/toggle`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(textPlainToggle.status, 415);

    // 11. Error handling: parse error, empty batch, malformed object without id, invalid id, init in batch/re-init (P2-3)
    const badJson = await rpc(baseUrl, "{not-json", { "mcp-session-id": sid });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, -32700);

    const emptyBatch = await rpc(baseUrl, [], { "mcp-session-id": sid });
    assert.equal(emptyBatch.status, 400);
    assert.equal(emptyBatch.json.error.code, -32600);

    const malformedNoId = await rpc(baseUrl, { foo: "bar" }, { "mcp-session-id": sid });
    assert.equal(malformedNoId.status, 200);
    assert.equal(malformedNoId.json.error.code, -32600);

    const objectId = await rpc(baseUrl, { jsonrpc: "2.0", id: { bad: 1 }, method: "ping" }, { "mcp-session-id": sid });
    assert.equal(objectId.status, 200);
    assert.equal(objectId.json.error.code, -32600);

    const initInBatch = await rpc(baseUrl, [{ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }]);
    assert.equal(initInBatch.status, 200);
    assert.equal(initInBatch.json[0].error.code, -32600);

    const reInitOnSession = await rpc(
      baseUrl,
      { jsonrpc: "2.0", id: 100, method: "initialize", params: {} },
      { "mcp-session-id": sid },
    );
    assert.equal(reInitOnSession.status, 200);
    assert.equal(reInitOnSession.json.error.code, -32600);

    const validBatch = await rpc(
      baseUrl,
      [
        { jsonrpc: "2.0", id: "b1", method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: "b2", method: "unknown/method" },
      ],
      { "mcp-session-id": sid },
    );
    assert.equal(validBatch.status, 200);
    assert.equal(validBatch.json.length, 2);
    assert.equal(validBatch.json[0].id, "b1");
    assert.equal(validBatch.json[1].id, "b2");
    assert.equal(validBatch.json[1].error.code, -32601);

    // 12. DELETE /mcp closes session and subsequent request gets 404
    const delRes = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sid } });
    assert.equal(delRes.status, 200);
    assert.equal(gateway.mcpHandler.activeSessionCount(), 0);

    const afterDel = await rpc(baseUrl, { jsonrpc: "2.0", id: 13, method: "ping" }, { "mcp-session-id": sid });
    assert.equal(afterDel.status, 404);
  } finally {
    await gateway.close();
    await mockNode.close();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1 & P1-1: directGateway ALS never leaks through runDetachedSubagentContext or watcher timers, and MCP cannot suppress Brain watchers", async () => {
  const { isDirectGatewayExecution, withDirectGatewayContext } = await import("../brain/managed-runtime.ts");
  const { runDetachedSubagentContext } = await import("../subagents/detached-context.ts");
  const { createWatcherTimerTable } = await import("./watchers/timers.ts");

  await withDirectGatewayContext({ allowLocalResources: true }, async () => {
    assert.equal(isDirectGatewayExecution(), true);

    const leakedInDetached = await runDetachedSubagentContext(async () => isDirectGatewayExecution());
    assert.equal(leakedInDetached, false);

    const keepAlive = setInterval(() => {}, 1_000);
    let leakedInTimer: boolean;
    try {
      leakedInTimer = await new Promise<boolean>((resolveTimer) => {
        const table = createWatcherTimerTable<{ key: string }>({
          timers: new Map(),
          fireEpochs: new Map(),
          currentEpoch: () => 1,
          reject: () => false,
          clampDelay: (_item, ms) => ms,
          fire: () => {
            resolveTimer(isDirectGatewayExecution());
          },
        });
        table.schedule({ key: "t1" }, 5, 1);
      });
    } finally {
      clearInterval(keepAlive);
    }
    assert.equal(leakedInTimer, false);
  });
});

test("MCP lazy session rehydration survives idle TTL expiry, gateway restart, >128 LRU eviction, and mid-batch eviction while enforcing DELETE tombstones", async () => {
  const { randomUUID } = await import("node:crypto");
  const { createMcpGatewayHandler } = await import("./mcp-server.ts");

  const dir = mkdtempSync(join(tmpdir(), "hecatos-mcp-rehydrate-"));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  const mockNode = await startMockNodeAgent();
  const nodesFile = join(dir, "nodes.json");
  writeFileSync(
    nodesFile,
    JSON.stringify({
      nodes: [
        {
          name: "alpha",
          url: mockNode.url,
          token: "node-secret",
          allowInsecureHttp: true,
          transport: "legacy-http",
        },
      ],
    }),
  );
  process.env.PI_NODES_CONFIG = nodesFile;

  let gw1 = createGatewayServer({
    services: createGatewayServices(),
    allowLocalResources: false,
    mcpEnabled: true,
    persistMcpConfig: false,
    mcpSessionIdleTtlMs: 30,
  });
  await new Promise<void>((r) => gw1.server.listen(0, "127.0.0.1", r));
  const baseUrl1 = `http://127.0.0.1:${(gw1.server.address() as AddressInfo).port}`;
  let gw1Closed = false;

  let gw2: ReturnType<typeof createGatewayServer> | undefined;

  try {
    // 1. Initialize session with 2025-06-18 and run command #1 (commandSeq = 1)
    const init = await rpc(baseUrl1, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity", version: "1.0" } },
    });
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id")!;
    assert.ok(sid);
    assert.equal(init.headers.get("mcp-protocol-version"), "2025-06-18");

    const call1 = await rpc(
      baseUrl1,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "echo before-idle" } },
      },
      { "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" },
    );
    assert.equal(call1.status, 200);
    assert.equal(call1.json.result.isError, false);
    assert.equal(mockNode.recordedCommands.length, 1);
    assert.equal(mockNode.recordedCommands[0].commandSeq, 1);

    // 2. Wait past idle TTL -> /health prunes session (activeSessions === 0), then tools/call transparently rehydrates!
    await new Promise((r) => setTimeout(r, 50));
    const healthIdle = await fetch(`${baseUrl1}/health`).then((r) => r.json() as any);
    assert.equal(healthIdle.mcp.activeSessions, 0);

    const callAfterIdle = await rpc(
      baseUrl1,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "echo after-idle" } },
      },
      // Uppercase UUID must normalize to canonical lowercase sid without splitting streams or tainting headers.
      { "mcp-session-id": sid.toUpperCase(), "mcp-protocol-version": "2025-06-18" },
    );
    assert.equal(callAfterIdle.status, 200);
    assert.equal(callAfterIdle.json.result.isError, false);
    assert.match(callAfterIdle.json.result.content[0].text, /ran:echo after-idle/);
    assert.equal(callAfterIdle.headers.get("mcp-session-id"), sid);
    assert.equal(callAfterIdle.headers.get("mcp-protocol-version"), "2025-06-18");
    assert.equal(gw1.mcpHandler.activeSessionCount(), 1);
    assert.equal(mockNode.recordedCommands.length, 2);
    assert.equal(mockNode.recordedCommands[1].streamId, mockNode.recordedCommands[0].streamId);
    assert.equal(mockNode.recordedCommands[1].commandSeq, 2);

    // 2b. Explicit DELETE /mcp AFTER real idle-TTL expiry on gw1 tombstones the UUID against resurrection!
    const initIdleDel = await rpc(baseUrl1, { jsonrpc: "2.0", id: 20, method: "initialize", params: {} });
    const idleDelSid = initIdleDel.headers.get("mcp-session-id")!;
    assert.ok(idleDelSid);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(gw1.mcpHandler.activeSessionCount(), 0);
    const delAfterRealTtl = await fetch(`${baseUrl1}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": idleDelSid.toUpperCase() },
    });
    assert.equal(delAfterRealTtl.status, 404);
    const pingAfterIdleDel = await rpc(
      baseUrl1,
      { jsonrpc: "2.0", id: 21, method: "ping" },
      { "mcp-session-id": idleDelSid },
    );
    assert.equal(pingAfterIdleDel.status, 404);

    // 3. Simulate Gateway process restart: shut down gw1, start fresh gw2 against the same running node-agent.
    await gw1.close();
    gw1Closed = true;

    gw2 = createGatewayServer({
      services: createGatewayServices(),
      allowLocalResources: false,
      mcpEnabled: true,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => gw2!.server.listen(0, "127.0.0.1", r));
    const baseUrl2 = `http://127.0.0.1:${(gw2.server.address() as AddressInfo).port}`;

    // Pre-restart sid works immediately on gw2 without re-initializing and recovers commandSeq = 3 from /command/head!
    const callAfterRestart = await rpc(
      baseUrl2,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "alpha", command: "echo after-restart" } },
      },
      { "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" },
    );
    assert.equal(callAfterRestart.status, 200);
    assert.equal(callAfterRestart.json.result.isError, false);
    assert.match(callAfterRestart.json.result.content[0].text, /ran:echo after-restart/);
    assert.equal(callAfterRestart.headers.get("mcp-session-id"), sid);
    assert.equal(callAfterRestart.headers.get("mcp-protocol-version"), "2025-06-18");
    assert.equal(gw2.mcpHandler.activeSessionCount(), 1);
    assert.equal(mockNode.recordedCommands.length, 3);
    assert.equal(mockNode.recordedCommands[2].commandSeq, 3);

    // 4. >128 idle sessions LRU eviction: create 128 newer sessions so sid is evicted, then verify sid still rehydrates!
    for (let i = 0; i < 128; i++) {
      const r = await rpc(baseUrl2, { jsonrpc: "2.0", id: 100 + i, method: "initialize", params: {} });
      assert.equal(r.status, 200);
    }
    assert.equal(gw2.mcpHandler.activeSessionCount(), 128);
    const afterLruEvict = await rpc(
      baseUrl2,
      { jsonrpc: "2.0", id: 300, method: "ping" },
      { "mcp-session-id": sid, "mcp-protocol-version": "2025-06-18" },
    );
    assert.equal(afterLruEvict.status, 200);
    assert.equal(afterLruEvict.headers.get("mcp-session-id"), sid);
    assert.equal(afterLruEvict.headers.get("mcp-protocol-version"), "2025-06-18");

    // 5. Malformed mcp-session-id headers are always rejected with 404, and invalid JSON-RPC payloads do not allocate sessions.
    for (const badSid of ["not-a-uuid", "mcp:stateless", `${sid}-extra`]) {
      const badRes = await rpc(baseUrl2, { jsonrpc: "2.0", id: 301, method: "ping" }, { "mcp-session-id": badSid });
      assert.equal(badRes.status, 404);
    }
    gw2.mcpHandler.closeAllSessions();
    assert.equal(gw2.mcpHandler.activeSessionCount(), 0);

    const untrackedUuid = randomUUID();
    const malformedPayload = await rpc(baseUrl2, { foo: "bar" }, { "mcp-session-id": untrackedUuid });
    assert.equal(malformedPayload.status, 200);
    assert.equal(malformedPayload.json.error.code, -32600);
    assert.equal(gw2.mcpHandler.activeSessionCount(), 0, "invalid JSON-RPC object must not allocate an MCP session");

    const badIdPayload = await rpc(
      baseUrl2,
      { jsonrpc: "2.0", id: { bad: true }, method: "ping" },
      { "mcp-session-id": untrackedUuid },
    );
    assert.equal(badIdPayload.status, 200);
    assert.equal(badIdPayload.json.error.code, -32600);
    assert.equal(gw2.mcpHandler.activeSessionCount(), 0, "invalid JSON-RPC id must not allocate an MCP session");

    // 6. Explicit DELETE /mcp even AFTER idle TTL expiry tombstones the UUID (case-insensitively) against resurrection,
    //    cannot be bypassed by initialize notifications or invalid-id initialize, while a valid fresh initialize mints a new session.
    const delAfterIdle = await fetch(`${baseUrl2}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": sid.toUpperCase() },
    });
    assert.equal(delAfterIdle.status, 404);

    const pingTombstoned = await rpc(baseUrl2, { jsonrpc: "2.0", id: 400, method: "ping" }, { "mcp-session-id": sid });
    assert.equal(pingTombstoned.status, 404);

    const notifInitTombstoned = await rpc(
      baseUrl2,
      { jsonrpc: "2.0", method: "initialize" },
      { "mcp-session-id": sid },
    );
    assert.equal(notifInitTombstoned.status, 404, "initialize notification without id must not bypass closedSessions 404");

    const badIdInitTombstoned = await rpc(
      baseUrl2,
      { jsonrpc: "2.0", id: { bad: 1 }, method: "initialize" },
      { "mcp-session-id": sid },
    );
    assert.equal(badIdInitTombstoned.status, 404, "initialize with invalid id must not bypass closedSessions 404");

    const freshInitWithStaleHeader = await rpc(
      baseUrl2,
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { "mcp-session-id": sid },
    );
    assert.equal(freshInitWithStaleHeader.status, 200);
    const freshSid = freshInitWithStaleHeader.headers.get("mcp-session-id");
    assert.ok(freshSid && freshSid !== sid, "valid initialize carrying closed session header must mint a brand-new session ID");

    // 7. Mid-batch activeRequests protection + 128 busy sessions 429 backpressure on untracked UUID rehydration:
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((r) => {
      releaseBusy = r;
    });
    let entered = 0;
    let allBusyReady!: () => void;
    const busyReady = new Promise<void>((r) => {
      allBusyReady = r;
    });
    let aborted = 0;
    const busyHandler = createMcpGatewayHandler(
      createGatewayServices(),
      {
        isEnabled: () => true,
        allowLocalResources: false,
        bindRuntimeHooks: () => {},
      } as any,
      {
        wrapToolCall: async ({ signal }) => {
          signal?.addEventListener("abort", () => {
            aborted++;
          }, { once: true });
          if (++entered === 128) allBusyReady();
          await busyGate;
          return { content: [{ type: "text", text: "ok" }], details: {} };
        },
      },
    );
    const busySrv = createServer((req, res) => {
      void busyHandler.handleRequest(req, res, {});
    });
    await new Promise<void>((r) => busySrv.listen(0, "127.0.0.1", r));
    const busyUrl = `http://127.0.0.1:${(busySrv.address() as AddressInfo).port}`;
    try {
      const pendingCalls: Promise<any>[] = [];
      // Slot #0 runs a multi-item batch [ping, tools/call] on a rehydrated UUID; slots #1..#127 run single tools/call on rehydrated UUIDs.
      pendingCalls.push(
        rpc(
          busyUrl,
          [
            { jsonrpc: "2.0", id: "b-ping", method: "ping" },
            { jsonrpc: "2.0", id: "b-tool", method: "tools/call", params: { name: "node_status", arguments: {} } },
          ],
          { "mcp-session-id": randomUUID() },
        ),
      );
      for (let i = 1; i < 128; i++) {
        pendingCalls.push(
          rpc(
            busyUrl,
            { jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "node_status", arguments: {} } },
            { "mcp-session-id": randomUUID() },
          ),
        );
      }
      await busyReady;

      // 129th untracked UUID single request with id: 0 -> 429 preserving rpcId === 0, zero aborts!
      const overflowSingle = await rpc(
        busyUrl,
        { jsonrpc: "2.0", id: 0, method: "ping" },
        { "mcp-session-id": randomUUID() },
      );
      assert.equal(overflowSingle.status, 429);
      assert.equal(overflowSingle.json.id, 0);
      assert.equal(overflowSingle.json.error.code, -32000);

      // 129th untracked UUID batch -> 429 with rpcId === null!
      const overflowBatch = await rpc(
        busyUrl,
        [{ jsonrpc: "2.0", id: 9, method: "ping" }],
        { "mcp-session-id": randomUUID() },
      );
      assert.equal(overflowBatch.status, 429);
      assert.equal(overflowBatch.json.id, null);
      assert.equal(aborted, 0);

      releaseBusy();
      const settled = await Promise.all(pendingCalls);
      assert.equal(settled[0].status, 200);
      assert.equal(settled[0].json.length, 2);
    } finally {
      releaseBusy();
      busyHandler.closeAllSessions();
      busySrv.closeAllConnections();
      await new Promise<void>((r) => busySrv.close(() => r()));
    }
  } finally {
    if (!gw1Closed) await gw1.close();
    if (gw2) await gw2.close();
    await mockNode.close();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

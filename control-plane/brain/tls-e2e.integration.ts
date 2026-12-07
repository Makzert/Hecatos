import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { BrainClient } from "./client.ts";
import { ManagedBrainHost } from "./host.ts";
import { createBrainHostServer } from "./host-server.ts";
import { HttpStageStore } from "./http-stage-store.ts";
import type { LlmProvider } from "./llm-provider.ts";
import { MCP_CTRL_SESSION_PREFIX, MCP_EXEC_SESSION_PREFIX } from "./mcp-fencing.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import { createHecatosFetch } from "./tls-fetch.ts";

async function freePort(): Promise<number> {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = (socket.address() as any).port;
  await new Promise<void>((r) => socket.close(() => r()));
  return port;
}

function generatePKI(dir: string): {
  caCert: string;
  srvCert: string;
  srvKey: string;
  cliCert: string;
  cliKey: string;
} {
  const caKey = join(dir, "ca-key.pem");
  const caCert = join(dir, "ca.pem");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", caKey, "-out", caCert, "-days", "1", "-nodes",
      "-subj", "/CN=hecatos-e2e-ca",
    ],
    { stdio: "ignore" },
  );

  const issueLeaf = (name: string) => {
    const key = join(dir, `${name}-key.pem`);
    const csr = join(dir, `${name}.csr`);
    const cert = join(dir, `${name}-cert.pem`);
    const ext = join(dir, `${name}.ext`);
    writeFileSync(ext, "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth,clientAuth\n");
    execFileSync(
      "openssl",
      [
        "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-keyout", key, "-out", csr, "-nodes", "-subj", `/CN=127.0.0.1`,
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "openssl",
      [
        "x509", "-req", "-in", csr, "-CA", caCert, "-CAkey", caKey,
        "-CAcreateserial", "-out", cert, "-days", "1", "-extfile", ext,
      ],
      { stdio: "ignore" },
    );
    return { cert, key };
  };

  const srv = issueLeaf("server");
  const cli = issueLeaf("client");
  return { caCert, srvCert: srv.cert, srvKey: srv.key, cliCert: cli.cert, cliKey: cli.key };
}

async function waitForLine(child: ChildProcess, regex: RegExp, label: string, timeoutMs = 15_000): Promise<string> {
  let stdout = "";
  let stderr = "";
  return new Promise<string>((resolveMatch, rejectMatch) => {
    const timer = setTimeout(() => {
      rejectMatch(new Error(`${label} startup timeout\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
      const m = regex.exec(stdout);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveMatch(m[1]);
      }
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectMatch(new Error(`${label} exited (${code})\nstdout=${stdout}\nstderr=${stderr}`));
    });
  });
}

test(
  "end-to-end zero-plaintext TLS/mTLS: Go brain-service (raftTls+httpTls mTLS) <-> TS HttpStageStore <-> HTTPS BrainHostServer <-> HTTPS BrainClient & Go node-agent",
  { timeout: 90_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hecatos-tls-e2e-"));
    let pki: ReturnType<typeof generatePKI>;
    try {
      pki = generatePKI(dir);
    } catch {
      rmSync(dir, { recursive: true, force: true });
      t.skip("openssl not available");
      return;
    }

    const brainBin = join(dir, process.platform === "win32" ? "brain-service.exe" : "brain-service");
    const nodeBin = join(dir, process.platform === "win32" ? "node-agent.exe" : "node-agent");
    execFileSync("go", ["build", "-o", brainBin, "./cmd/brain-service"], {
      cwd: join(import.meta.dirname, "..", "..", "brain-service"),
      stdio: "inherit",
    });
    execFileSync("go", ["build", "-o", nodeBin, "."], {
      cwd: join(import.meta.dirname, "..", "..", "node-agent"),
      stdio: "inherit",
    });

    const brainHttpPort = await freePort();
    const brainRaftPort = await freePort();
    const brainDataDir = join(dir, "brain-data");
    const brainCfgPath = join(dir, "brain.json");
    const brainToken = "e2e-brain-mtls-token";
    writeFileSync(
      brainCfgPath,
      JSON.stringify(
        {
          clusterId: "tls-e2e-cluster",
          replicaId: "tls-r1",
          dataDir: brainDataDir,
          httpAddress: `127.0.0.1:${brainHttpPort}`,
          raftAddress: `127.0.0.1:${brainRaftPort}`,
          startupMode: "bootstrap",
          allowSingleNode: true,
          peers: [
            {
              id: "tls-r1",
              raftAddress: `127.0.0.1:${brainRaftPort}`,
              httpUrl: `https://127.0.0.1:${brainHttpPort}`,
            },
          ],
          raftTls: {
            certFile: pki.srvCert,
            keyFile: pki.srvKey,
            caFile: pki.caCert,
            serverName: "127.0.0.1",
          },
          httpTls: {
            certFile: pki.srvCert,
            keyFile: pki.srvKey,
            clientCaFile: pki.caCert,
          },
        },
        null,
        2,
      ),
    );

    const children: ChildProcess[] = [];
    const prevCaEnv = process.env.HECATOS_BRAIN_CA_FILE;
    const prevClientCertEnv = process.env.HECATOS_BRAIN_CLIENT_CERT;
    const prevClientKeyEnv = process.env.HECATOS_BRAIN_CLIENT_KEY;
    const prevManagedEnv = process.env.HECATOS_MANAGED_BRAIN;
    delete process.env.HECATOS_BRAIN_CLIENT_CERT;
    delete process.env.HECATOS_BRAIN_CLIENT_KEY;

    const killAll = () => {
      for (const c of children) {
        if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
      }
    };

    let host: ManagedBrainHost | undefined;
    let hostServer: ReturnType<typeof createBrainHostServer> | undefined;
    t.after(async () => {
      if (prevCaEnv === undefined) delete process.env.HECATOS_BRAIN_CA_FILE;
      else process.env.HECATOS_BRAIN_CA_FILE = prevCaEnv;
      if (prevClientCertEnv === undefined) delete process.env.HECATOS_BRAIN_CLIENT_CERT;
      else process.env.HECATOS_BRAIN_CLIENT_CERT = prevClientCertEnv;
      if (prevClientKeyEnv === undefined) delete process.env.HECATOS_BRAIN_CLIENT_KEY;
      else process.env.HECATOS_BRAIN_CLIENT_KEY = prevClientKeyEnv;
      if (prevManagedEnv === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
      else process.env.HECATOS_MANAGED_BRAIN = prevManagedEnv;
      if (hostServer) {
        hostServer.closeAllConnections();
        await new Promise<void>((r) => hostServer!.close(() => r()));
      }
      if (host) await host.stop().catch(() => {});
      killAll();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Spawn real Go brain-service with Raft mTLS + HTTP mTLS
    const brainChild = spawn(brainBin, ["-config", brainCfgPath], {
      env: { ...process.env, HECATOS_BRAIN_TOKEN: brainToken },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(brainChild);
    const brainHttpUrl = await waitForLine(brainChild, /"httpUrl":"(https:\/\/[^"]+)"/, "brain-service");
    assert.ok(brainHttpUrl.startsWith("https://"), `expected https:// ready URL, got ${brainHttpUrl}`);

    // 2. Spawn real Go node-agent with HTTPS (--tls-cert / --tls-key)
    const nodeToken = "e2e-node-https-token";
    const nodeStateDir = join(dir, "node-state");
    const nodeChild = spawn(
      nodeBin,
      [
        "--host", "127.0.0.1",
        "--port", "0",
        "--state-dir", nodeStateDir,
        "--token", nodeToken,
        "--tls-cert", pki.srvCert,
        "--tls-key", pki.srvKey,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(nodeChild);
    const nodeHttpsUrl = await waitForLine(nodeChild, /listening on (https:\/\/127\.0\.0\.1:\d+)/, "node-agent");

    // 3. Negative check: HttpStageStore WITHOUT client cert MUST fail against Go brain-service HTTP mTLS!
    const noClientCertStore = new HttpStageStore({
      baseUrl: brainHttpUrl,
      bearerToken: brainToken,
      caFile: pki.caCert,
      timeoutMs: 3_000,
    });
    await assert.rejects(() => noClientCertStore.leadership());

    // 4. Positive chain: HttpStageStore WITH mTLS client cert -> ManagedBrainHost -> native HTTPS BrainHostServer
    process.env.HECATOS_BRAIN_CA_FILE = pki.caCert;
    process.env.HECATOS_MANAGED_BRAIN = "1";
    const mtlsStore = new HttpStageStore({
      baseUrl: brainHttpUrl,
      bearerToken: brainToken,
      caFile: pki.caCert,
      clientCertFile: pki.cliCert,
      clientKeyFile: pki.cliKey,
      timeoutMs: 10_000,
    });
    // Wait until single-node brain-service elects leader over Raft mTLS
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const lv = await mtlsStore.leadership();
        if (lv.role === "leader" && lv.ready) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const agentDir = join(dir, "agent-dir");
    host = new ManagedBrainHost({
      store: mtlsStore,
      agentDir,
      compactionIntervalMs: 0,
    });
    await host.start();
    assert.ok(host.runtime.executable && host.runtime.ownerToken, "ManagedBrainHost must bind over HTTP mTLS");

    // Register HTTPS node-agent into Raft replicated nodes registry
    await mtlsStore.upsertNode!(
      { name: "tls-node", url: nodeHttpsUrl, token: nodeToken, transport: "https" },
      host.runtime.ownerToken!,
    );

    // Start BrainHostServer over native HTTPS
    const hostToken = "e2e-host-https-token";
    hostServer = createBrainHostServer(host, hostToken, brainToken, {
      mcpEnabled: true,
      persistMcpConfig: false,
      caFile: pki.caCert,
      clientCertFile: pki.cliCert,
      clientKeyFile: pki.cliKey,
      tlsCertFile: pki.srvCert,
      tlsKeyFile: pki.srvKey,
    });
    hostServer.listen(0, "127.0.0.1");
    await once(hostServer, "listening");
    const hostHttpsUrl = `https://127.0.0.1:${(hostServer.address() as any).port}`;

    // 5. BrainClient connects over HTTPS using private CA (and validates trustedOrigins)
    const client = new BrainClient(hostHttpsUrl, hostToken, [], { caFile: pki.caCert });
    const located = await client.locate();
    assert.equal(located.executable, true);

    // 6. Execute real MCP node_write across HTTPS BrainHostServer -> Raft mTLS -> HTTPS Go node-agent!
    const caFetch = createHecatosFetch({ caFile: pki.caCert });
    const initResp = await caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tls-e2e", version: "1" } },
      }),
    });
    assert.equal(initResp.status, 200);
    const mcpSid = initResp.headers.get("mcp-session-id")!;

    const targetFile = join(dir, "written-over-tls.txt");
    const callResp = await caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostToken}`,
        "content-type": "application/json",
        "mcp-session-id": mcpSid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "node_write",
          arguments: { node: "tls-node", path: targetFile, content: "zero-plaintext-ok" },
        },
      }),
    });
    assert.equal(callResp.status, 200);
    const callJson = (await callResp.json()) as any;
    assert.equal(callJson.result.isError, false, JSON.stringify(callJson.result));
    assert.equal(readFileSync(targetFile, "utf8"), "zero-plaintext-ok");

    // Verify Raft persisted the fenced MCP stages over mTLS!
    const stages = await mtlsStore.readStages(`${MCP_EXEC_SESSION_PREFIX}tls-node`, "main");
    const kinds = stages.map((s) => s.stage.kind);
    assert.ok(kinds.includes("tool_call") && kinds.includes("node_request") && kinds.includes("tool_result"));

    // 7. Real Go brain-service HTTP contract across all Phase 2/3 routes via HttpStageStore over mTLS:
    //    renewHost, getNodesRegistry, replaceNodesRegistry (CAS + stale 409), compactHistory (idle MCP session!),
    //    plus compaction-race retry on next /mcp call and concurrent /mcp per-node fencing!
    const renewed = await mtlsStore.renewHost!(host.runtime.ownerToken!, 12_000);
    assert.ok(renewed.leaseExpiresUnixMs && renewed.leaseExpiresUnixMs > 0);

    const regBefore = await mtlsStore.getNodesRegistry!();
    assert.ok((regBefore.nodesVersion ?? 0) >= 1);
    const replaced = await mtlsStore.replaceNodesRegistry!(
      {
        expectedNodesVersion: regBefore.nodesVersion ?? 0,
        nodes: regBefore.nodes,
        bootstrapInvites: ["e2e-inv"],
        bootstrapPort: 9444,
      },
      host.runtime.ownerToken!,
    );
    assert.equal(replaced.bootstrapPort, 9444);
    assert.equal(replaced.nodesVersion, (regBefore.nodesVersion ?? 0) + 1);
    await assert.rejects(
      () =>
        mtlsStore.replaceNodesRegistry!(
          {
            expectedNodesVersion: regBefore.nodesVersion ?? 0,
            nodes: regBefore.nodes,
            bootstrapInvites: [],
          },
          host.runtime.ownerToken!,
        ),
      /nodes registry version conflict/i,
    );

    // Compact idle runtime:mcp-exec:tls-node via real Go POST /v1/compaction, then fire 2 concurrent /mcp writes!
    const comp = await mtlsStore.compactHistory!(
      { sessionIds: [`${MCP_EXEC_SESSION_PREFIX}tls-node`] },
      host.runtime.ownerToken!,
    );
    assert.deepEqual(comp.compactedSessionIds, [`${MCP_EXEC_SESSION_PREFIX}tls-node`]);

    const fileA = join(dir, "concurrent-a.txt");
    const fileB = join(dir, "concurrent-b.txt");
    const [respA, respB] = await Promise.all([
      caFetch(`${hostHttpsUrl}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "mcp-session-id": mcpSid },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "node_write", arguments: { node: "tls-node", path: fileA, content: "AAA" } },
        }),
      }),
      caFetch(`${hostHttpsUrl}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "mcp-session-id": mcpSid },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "node_write", arguments: { node: "tls-node", path: fileB, content: "BBB" } },
        }),
      }),
    ]);
    assert.equal(respA.status, 200);
    assert.equal(respB.status, 200);
    assert.equal(((await respA.json()) as any).result.isError, false);
    assert.equal(((await respB.json()) as any).result.isError, false);
    assert.equal(readFileSync(fileA, "utf8"), "AAA");
    assert.equal(readFileSync(fileB, "utf8"), "BBB");

    // 7b. Real cluster /mcp decoupled node_exec polling + concurrent node_bg(kill) on runtime:mcp-ctrl:tls-node
    //     + real Go mcp-ctrl-compaction-v1 compaction!
    assert.ok(
      host.runtime.leadership?.capabilities?.includes("mcp-ctrl-compaction-v1"),
      `expected mcp-ctrl-compaction-v1 in leadership capabilities: ${JSON.stringify(host.runtime.leadership?.capabilities)}`,
    );
    const slowStartAt = Date.now();
    const slowExecPromise = caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "mcp-session-id": mcpSid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "tls-node", command: "sleep 30", waitTimeout: 15_000 } },
      }),
    });
    let liveBgId = "";
    for (let i = 0; i < 60; i++) {
      const healthRes = await caFetch(`${nodeHttpsUrl}/health`, {
        method: "POST",
        headers: { authorization: `Bearer ${nodeToken}`, "content-type": "application/json" },
        body: "{}",
      });
      if (healthRes.ok) {
        const h = (await healthRes.json()) as any;
        const found = Array.isArray(h.runningBgJobs) ? h.runningBgJobs.find((j: any) => typeof j?.bgId === "string") : undefined;
        if (found?.bgId) {
          liveBgId = found.bgId;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(liveBgId.length > 0, "expected slow node_exec to launch a real bg job on HTTPS node-agent");

    // While slowExecPromise is STILL polling in-flight, concurrent: true MUST bypass withMcpNodeLock immediately!
    const bypassStart = Date.now();
    const bypassResp = await caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "mcp-session-id": mcpSid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "tls-node", command: "echo decoupled-cluster-ok", concurrent: true, waitTimeout: 5_000 } },
      }),
    });
    assert.equal(bypassResp.status, 200);
    const bypassJson = (await bypassResp.json()) as any;
    assert.equal(bypassJson.result.isError, false, JSON.stringify(bypassJson.result));
    assert.match(bypassJson.result.content[0].text, /decoupled-cluster-ok/);
    assert.ok(Date.now() - bypassStart < 4_500, "concurrent: true must not block behind decoupled 15s node_exec poll");

    // Kill the slow job via node_bg(kill) -> routes to runtime:mcp-ctrl:tls-node!
    const killResp = await caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json", "mcp-session-id": mcpSid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "node_bg", arguments: { action: "kill", node: "tls-node", bgId: liveBgId } },
      }),
    });
    assert.equal(killResp.status, 200);
    assert.equal(((await killResp.json()) as any).result.isError, false);

    // Original slow node_exec returns promptly once its bg job is killed (well before 15s waitTimeout)!
    const slowResp = await slowExecPromise;
    assert.equal(slowResp.status, 200);
    const slowJson = (await slowResp.json()) as any;
    assert.equal(slowJson.jsonrpc, "2.0");
    assert.equal(slowJson.error, undefined, `killed slow node_exec must not return JSON-RPC error: ${JSON.stringify(slowJson)}`);
    const slowText = String(slowJson.result?.content?.[0]?.text ?? "");
    assert.ok(
      slowText.length > 0 && !slowText.includes("NODE_EXEC_ACCEPTED_BACKGROUND"),
      `killed slow node_exec must return non-empty terminal result, not backgrounded handle: ${JSON.stringify(slowJson)}`,
    );
    assert.ok(Date.now() - slowStartAt < 8_000, "slow node_exec must wake promptly after concurrent node_bg(kill)");

    // Verify runtime:mcp-ctrl:tls-node stages exist in Go Raft and compact cleanly via mcp-ctrl-compaction-v1!
    const ctrlSid = `${MCP_CTRL_SESSION_PREFIX}tls-node`;
    const ctrlStages = await mtlsStore.readStages(ctrlSid, "main");
    assert.ok(ctrlStages.length >= 3, `expected runtime:mcp-ctrl stages in Raft, got ${ctrlStages.length}`);
    const ctrlComp = await mtlsStore.compactHistory!(
      { sessionIds: [ctrlSid] },
      host.runtime.ownerToken!,
    );
    assert.deepEqual(ctrlComp.compactedSessionIds, [ctrlSid]);

    // 8. Verify BrainClient.getUnresolvedMcp() over HTTPS returns empty unresolved list!
    const unres = await client.getUnresolvedMcp();
    assert.deepEqual(unres.unresolved, []);

    // 9. Cross-session Go command_slots.go collision test: an unfinished journaled node_request in a normal
    //    chat session MUST block a colliding slot commit in runtime:mcp-exec:tls-node until released!
    const { stageHash } = await import("./stage-store.ts");
    const chatSid = "chat-slot-collision";
    await mtlsStore.createSession(chatSid, {}, host.runtime.ownerToken!);
    const chatTc = {
      schemaVersion: 1 as const, stageId: "chat-col-tc", sessionId: chatSid, branchId: "main",
      kind: "tool_call" as const, payload: { toolCallId: "chat-col-1", toolName: "node_write" },
    };
    const rChat1 = await mtlsStore.commit({ ...chatTc, contentHash: stageHash(chatTc) }, 0, host.runtime.ownerToken!);
    const chatReq = {
      schemaVersion: 1 as const, stageId: "chat-col-req", sessionId: chatSid, branchId: "main",
      kind: "node_request" as const,
      payload: {
        toolCallId: "chat-col-1", callInstanceId: "chat-col-tc", node: "tls-node",
        pathname: "/write", journalEpoch: "ep-col",
        serializedBody: JSON.stringify({ commandId: "cmd-chat-owner", streamId: "stream-col", commandSeq: 777 }),
      },
    };
    const rChat2 = await mtlsStore.commit({ ...chatReq, contentHash: stageHash(chatReq) }, rChat1.head, host.runtime.ownerToken!);

    const mcpExecSid = `${MCP_EXEC_SESSION_PREFIX}tls-node`;
    const mcpHist = await mtlsStore.readHistory(mcpExecSid, "main");
    const mcpTc = {
      schemaVersion: 1 as const, stageId: "mcp-col-tc", sessionId: mcpExecSid, branchId: "main",
      kind: "tool_call" as const, payload: { toolCallId: "mcp-col-1", toolName: "node_write" },
    };
    const rMcp1 = await mtlsStore.commit({ ...mcpTc, contentHash: stageHash(mcpTc) }, mcpHist.head, host.runtime.ownerToken!);
    const mcpColReq = {
      schemaVersion: 1 as const, stageId: "mcp-col-req", sessionId: mcpExecSid, branchId: "main",
      kind: "node_request" as const,
      payload: {
        toolCallId: "mcp-col-1", callInstanceId: "mcp-col-tc", node: "tls-node",
        pathname: "/write", journalEpoch: "ep-col",
        serializedBody: JSON.stringify({ commandId: "cmd-mcp-collider", streamId: "stream-col", commandSeq: 777 }),
      },
    };
    await assert.rejects(
      () => mtlsStore.commit({ ...mcpColReq, contentHash: stageHash(mcpColReq) }, rMcp1.head, host.runtime.ownerToken!),
      /another unfinished confirmed operation/i,
    );

    // Release chat session slot via tool_result -> Go command_slots.go MUST now allow MCP session to acquire slot!
    const chatRes = {
      schemaVersion: 1 as const, stageId: "chat-col-res", sessionId: chatSid, branchId: "main",
      kind: "tool_result" as const, payload: { toolCallId: "chat-col-1", callInstanceId: "chat-col-tc", isError: false },
    };
    await mtlsStore.commit({ ...chatRes, contentHash: stageHash(chatRes) }, rChat2.head, host.runtime.ownerToken!);
    const rMcp2 = await mtlsStore.commit({ ...mcpColReq, contentHash: stageHash(mcpColReq) }, rMcp1.head, host.runtime.ownerToken!);
    assert.ok(rMcp2.index > rMcp1.index);

    // 10. Pillar 5 Item 11: TS<->Go HttpStageStore contract tests for importNodesIfEmpty, setBootstrapInvites, deleteNode
    //     + real compact_history race retry!
    const tok = host.runtime.ownerToken!;
    const afterImport = await mtlsStore.importNodesIfEmpty(
      [{ name: "imp-ignored", url: "https://ignored:1", token: "ti" }],
      ["ign"],
      tok,
    );
    assert.equal(afterImport.nodesMigrated, true);
    const afterInvites = await mtlsStore.setBootstrapInvites(["e2e-inv-a", "e2e-inv-b"], tok);
    assert.deepEqual(afterInvites.bootstrapInvites, ["e2e-inv-a", "e2e-inv-b"]);
    await mtlsStore.upsertNode({ name: "temp-del-node", url: "https://del:18789", token: "td" }, tok);
    const afterDelete = await mtlsStore.deleteNode("temp-del-node", tok);
    assert.equal(afterDelete.nodes.some((n) => n.name === "temp-del-node"), false, "deleteNode must remove target node via Go HTTP route");

    // Trigger a REAL mid-flight compaction race: close mcpColReq, then intercept the next MCP tool_call commit
    // to run real Go compact_history right BEFORE the first attempt commits — forcing mcp-fencing.ts to hit
    // the compaction-race retry branch and succeed cleanly!
    const mcpColRes = {
      schemaVersion: 1 as const, stageId: "mcp-col-res", sessionId: mcpExecSid, branchId: "main",
      kind: "tool_result" as const, payload: { toolCallId: "mcp-col-1", callInstanceId: "mcp-col-tc", isError: false },
    };
    await mtlsStore.commit({ ...mcpColRes, contentHash: stageHash(mcpColRes) }, rMcp2.head, tok);
    const origMtlsCommit = mtlsStore.commit.bind(mtlsStore);
    let injectedRaceCompact = false;
    let sawCompactRaceError = false;
    mtlsStore.commit = async (stage, expectedHead, ownerToken) => {
      if (!injectedRaceCompact && stage.sessionId === mcpExecSid && stage.kind === "tool_call") {
        injectedRaceCompact = true;
        const compactRes = await mtlsStore.compactHistory({ sessionIds: [mcpExecSid] }, tok);
        assert.ok(compactRes.removedStages >= 1, `expected real Go compaction to prune stages, got ${JSON.stringify(compactRes)}`);
        try {
          return await origMtlsCommit(stage, expectedHead, ownerToken);
        } catch (err) {
          sawCompactRaceError = true;
          throw err;
        }
      }
      return origMtlsCommit(stage, expectedHead, ownerToken);
    };
    const fileAfterCompact = join(dir, "after-compact.txt");
    const postCompactMcp = await caFetch(`${hostHttpsUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostToken}`,
        "content-type": "application/json",
        "mcp-session-id": mcpSid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "node_write", arguments: { node: "tls-node", path: fileAfterCompact, content: "POST-COMPACT" } },
      }),
    });
    mtlsStore.commit = origMtlsCommit;
    assert.equal(injectedRaceCompact, true, "compaction race hook must have fired");
    assert.equal(sawCompactRaceError, true, "first tool_call commit must have collided with mid-flight Go compaction and retried");
    assert.equal(postCompactMcp.status, 200);
    assert.equal(((await postCompactMcp.json()) as any).result.isError, false);
    assert.equal(readFileSync(fileAfterCompact, "utf8"), "POST-COMPACT");
  },
);

test(
  "3-node real Raft mTLS cluster end-to-end: peer-to-peer mTLS election, untrusted-CA rejection, and replicated writes over HTTPS mTLS",
  { timeout: 60_000 },
  async (t) => {
    const repoRoot = join(import.meta.dirname, "..", "..");
    const dir = mkdtempSync(join(tmpdir(), "hecatos-3node-mtls-e2e-"));
    const pki = generatePKI(dir);
    const rogueDir = mkdtempSync(join(tmpdir(), "hecatos-3node-rogue-"));
    const roguePki = generatePKI(rogueDir);
    const brainBin = join(dir, "brain-service");
    const children: ChildProcess[] = [];

    t.after(() => {
      for (const child of children) {
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(rogueDir, { recursive: true, force: true });
    });

    execFileSync("go", ["build", "-o", brainBin, "./cmd/brain-service"], {
      cwd: join(repoRoot, "brain-service"),
      stdio: "pipe",
    });

    const raftPorts = [await freePort(), await freePort(), await freePort()];
    const httpPorts = [await freePort(), await freePort(), await freePort()];
    const peers = [0, 1, 2].map((i) => ({
      id: `r${i + 1}`,
      raftAddress: `127.0.0.1:${raftPorts[i]}`,
      httpUrl: `https://127.0.0.1:${httpPorts[i]}`,
    }));
    const token = "three-node-mtls-token";

    for (let i = 0; i < 3; i++) {
      const cfgPath = join(dir, `brain-${i + 1}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          clusterId: "cluster-3node-mtls",
          replicaId: peers[i].id,
          dataDir: join(dir, `data-${i + 1}`),
          raftAddress: peers[i].raftAddress,
          httpAddress: `127.0.0.1:${httpPorts[i]}`,
          startupMode: i === 0 ? "bootstrap" : "join",
          peers,
          raftTls: { certFile: pki.srvCert, keyFile: pki.srvKey, caFile: pki.caCert, serverName: "127.0.0.1" },
          httpTls: { certFile: pki.srvCert, keyFile: pki.srvKey, clientCaFile: pki.caCert },
        }),
      );
      const child = spawn(brainBin, ["-config", cfgPath], {
        env: { ...process.env, HECATOS_BRAIN_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      await waitForLine(child, /"httpUrl":"(https:\/\/[^"]+)"/, `brain-r${i + 1}`);
    }

    const stores = peers.map(
      (p) =>
        new HttpStageStore({
          baseUrl: p.httpUrl,
          bearerToken: token,
          caFile: pki.caCert,
          clientCertFile: pki.cliCert,
          clientKeyFile: pki.cliKey,
          timeoutMs: 5_000,
        }),
    );

    // Wait for 3-node Raft mTLS quorum election.
    let leaderStore: HttpStageStore | undefined;
    let lv: any;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !leaderStore) {
      for (const s of stores) {
        try {
          const cur = await s.leadership();
          if (cur.role === "leader" && cur.ready) {
            leaderStore = s;
            lv = cur;
            break;
          }
        } catch { /* retrying */ }
      }
      if (!leaderStore) await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(leaderStore && lv, "3-node Raft mTLS cluster failed to elect a leader");

    // Untrusted-CA client cert MUST be rejected by Go HTTP mTLS!
    const rogueStore = new HttpStageStore({
      baseUrl: lv.leaderUrl || peers[0].httpUrl,
      bearerToken: token,
      caFile: pki.caCert,
      clientCertFile: roguePki.cliCert,
      clientKeyFile: roguePki.cliKey,
      timeoutMs: 3_000,
    });
    await assert.rejects(() => rogueStore.leadership(), "untrusted CA client cert must be rejected by HTTP mTLS");

    // Bind host and commit replicated nodes registry update across all 3 mTLS Raft peers!
    const act = await leaderStore.bindHost({
      clusterId: lv.clusterId,
      replicaId: lv.replicaId,
      hostInstanceId: "e2e-3node-host",
      leadershipIndex: lv.index,
      term: lv.term,
      bindNonce: "n".repeat(40),
      leaseTtlMs: 15_000,
    });
    const rep = await leaderStore.replaceNodesRegistry(
      {
        expectedNodesVersion: 0,
        nodes: [{ name: "mtls-replicated-node", url: "https://rep:18789", token: "tok-rep" }],
        bootstrapInvites: ["inv-3node"],
        bootstrapPort: 9321,
      },
      act.ownerToken!,
    );
    assert.equal(rep.nodesVersion, 1);
    assert.equal(rep.bootstrapPort, 9321);
    assert.equal(rep.nodes[0]?.name, "mtls-replicated-node");
  },
);

test(
  "end-to-end 3-node Go Raft A- closure: AES-256-GCM OAuth failover (zero plaintext in Raft/BoltDB) and real compaction_checkpoint physical pruning",
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hecatos-3node-aminus-e2e-"));
    const children: ChildProcess[] = [];
    const hosts: ManagedBrainHost[] = [];
    t.after(async () => {
      for (const h of hosts) {
        await h.stop().catch(() => {});
      }
      for (const c of children) {
        try { c.kill("SIGKILL"); } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const brainBin = join(dir, process.platform === "win32" ? "brain-service.exe" : "brain-service");
    execFileSync("go", ["build", "-o", brainBin, "./cmd/brain-service"], {
      cwd: join(import.meta.dirname, "..", "..", "brain-service"),
      stdio: "inherit",
    });

    const token = "e2e-aminus-token";
    const masterKeyHex = randomBytes(32).toString("hex");
    const raftPorts = [await freePort(), await freePort(), await freePort()];
    const httpPorts = [await freePort(), await freePort(), await freePort()];
    const peers = [0, 1, 2].map((i) => ({
      id: `a${i + 1}`,
      raftAddress: `127.0.0.1:${raftPorts[i]}`,
      httpUrl: `http://127.0.0.1:${httpPorts[i]}`,
    }));

    for (let i = 0; i < 3; i++) {
      const cfgPath = join(dir, `brain-${i + 1}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          clusterId: "cluster-aminus-e2e",
          replicaId: peers[i].id,
          dataDir: join(dir, `data-${i + 1}`),
          raftAddress: peers[i].raftAddress,
          httpAddress: `127.0.0.1:${httpPorts[i]}`,
          startupMode: i === 0 ? "bootstrap" : "join",
          peers,
        }),
      );
      const child = spawn(brainBin, ["-config", cfgPath], {
        env: { ...process.env, HECATOS_BRAIN_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      await waitForLine(child, /"httpUrl":"(http:\/\/[^"]+)"/, `brain-a${i + 1}`);
    }

    const stores = peers.map(
      (p) => new HttpStageStore({ baseUrl: p.httpUrl, bearerToken: token, timeoutMs: 5_000 }),
    );

    const findLeader = async (excludeIdx = -1): Promise<{ idx: number; store: HttpStageStore }> => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        for (let i = 0; i < stores.length; i++) {
          if (i === excludeIdx) continue;
          try {
            const cur = await stores[i].leadership();
            if (cur.role === "leader" && cur.ready) {
              assert.equal(cur.clusterSize, 3);
              return { idx: i, store: stores[i] };
            }
          } catch { /* retrying */ }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("timed out waiting for 3-node leader");
    };

    // 1) Start Leader Host A with local auth.json containing an expiring OAuth credential + HECATOS_CREDENTIALS_KEY.
    const leaderA = await findLeader();
    const agentDirA = join(dir, "agent-a");
    mkdirSync(agentDirA, { recursive: true });
    writeFileSync(
      join(agentDirA, "auth.json"),
      JSON.stringify({
        anthropic: { type: "oauth", access: "ACCESS-SECRET-V1", refresh: "REFRESH-SECRET-V1", expires: 1000 },
      }),
      { mode: 0o600 },
    );

    const hostA = new ManagedBrainHost({
      store: leaderA.store,
      agentDir: agentDirA,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    hosts.push(hostA);
    await hostA.start();

    const credStoreA = hostA.getRaftCredentialStore();
    assert.ok(credStoreA, "Host A must mount RaftCredentialStore");

    // Rotate OAuth token via Leader A (Red Line 2).
    const rotated = await credStoreA.modify("anthropic", async (cur) => {
      assert.equal(cur?.type === "oauth" ? cur.refresh : "", "REFRESH-SECRET-V1");
      return {
        type: "oauth",
        access: "ACCESS-SECRET-V2",
        refresh: "REFRESH-SECRET-V2",
        expires: Date.now() + 3_600_000,
      };
    });
    assert.equal(rotated?.type === "oauth" ? rotated.refresh : "", "REFRESH-SECRET-V2");

    // Red Line 1 verification: raw HTTP GET /v1/credentials-registry AND on-disk Raft BoltDB contain ZERO plaintext!
    const rawReg = await leaderA.store.getCredentialsRegistry();
    const rawRegJson = JSON.stringify(rawReg);
    assert.equal(rawReg.credentials.length, 1);
    assert.equal(rawReg.credentials[0].recordVersion, 2);
    for (const secret of ["ACCESS-SECRET-V1", "REFRESH-SECRET-V1", "ACCESS-SECRET-V2", "REFRESH-SECRET-V2"]) {
      assert.equal(rawRegJson.includes(secret), false, `HTTP credentials registry leaked plaintext ${secret}`);
    }
    for (let i = 0; i < 3; i++) {
      const dataDir = join(dir, `data-${i + 1}`);
      for (const entry of readdirSync(dataDir)) {
        if (!entry.endsWith(".db")) continue;
        const rawBytes = readFileSync(join(dataDir, entry));
        for (const secret of ["ACCESS-SECRET-V1", "REFRESH-SECRET-V1", "ACCESS-SECRET-V2", "REFRESH-SECRET-V2"]) {
          assert.equal(rawBytes.includes(Buffer.from(secret, "utf8")), false, `BoltDB ${entry} leaked plaintext ${secret}`);
        }
      }
    }

    // 2) Failover: stop Host A & kill Leader A's Go brain-service -> remaining 2 nodes elect Leader B!
    await hostA.stop();
    children[leaderA.idx].kill("SIGKILL");
    const leaderB = await findLeader(leaderA.idx);

    // Host B starts with EMPTY agentDir (NO local auth.json!) and same HECATOS_CREDENTIALS_KEY -> decrypts rotated OAuth token!
    const agentDirB = join(dir, "agent-b-empty");
    mkdirSync(agentDirB, { recursive: true });
    const hostB = new ManagedBrainHost({
      store: leaderB.store,
      agentDir: agentDirB,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    hosts.push(hostB);
    await hostB.start();
    const credStoreB = hostB.getRaftCredentialStore();
    assert.ok(credStoreB, "Host B must mount RaftCredentialStore after failover");
    const decryptedAfterFailover = await credStoreB.read("anthropic");
    assert.equal(decryptedAfterFailover?.type, "oauth");
    assert.equal(decryptedAfterFailover?.type === "oauth" ? decryptedAfterFailover.access : "", "ACCESS-SECRET-V2");
    assert.equal(decryptedAfterFailover?.type === "oauth" ? decryptedAfterFailover.refresh : "", "REFRESH-SECRET-V2");
    await hostB.stop();

    // 3) Real Go Raft long-session compaction_checkpoint E2E: physically prunes old stages in Go Raft & survives host restart!
    const testModel: Model<Api> = {
      id: "e2e-model",
      name: "E2E Model",
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };
    let turnReplies = 0;
    const fakeLlm: LlmProvider = {
      getModel: (p, id) => (p === "anthropic" && id === "e2e-model" ? testModel : undefined),
      listModels: () => [testModel],
      listAvailableModels: async () => [testModel],
      checkAuth: async () => true,
      getAuth: async () => undefined,
      getSupportedThinkingLevels: () => ["off", "high"],
      stream: (_m, ctx) => {
        const s = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const isSummary = String(ctx.systemPrompt ?? "").includes("Summarize the following earlier conversation turns");
          const text = isSummary ? "E2E Raft Compacted Summary" : `e2e-reply-${++turnReplies}`;
          const msg: AssistantMessage = {
            role: "assistant",
            content: [{ type: "text", text }],
            api: testModel.api,
            provider: testModel.provider,
            model: testModel.id,
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          };
          s.push({ type: "start", partial: msg });
          s.push({ type: "done", reason: "stop", message: msg });
        });
        return s;
      },
    };

    const hostComp = new ManagedBrainHost({
      store: leaderB.store,
      agentDir: agentDirB,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      maxHotMessages: 8,
      llmProvider: fakeLlm,
    });
    hosts.push(hostComp);
    await hostComp.start();
    const sid = await hostComp.createSession({ model: testModel, thinkingLevel: "high" }, "e2e-compact-session");
    const firstTurnOpId = "e2e-turn-1";
    for (let turn = 1; turn <= 6; turn++) {
      await hostComp.admit(sid, `e2e prompt ${turn}`, turn === 1 ? firstTurnOpId : `e2e-turn-${turn}`, 1000 + turn);
      const deadlineTurn = Date.now() + 10_000;
      while (Date.now() < deadlineTurn && (turnReplies < turn || hostComp.sessions.get(sid)?.session.isStreaming)) {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    const view = await leaderB.store.recoveryView(sid);
    assert.ok((view.compactedBeforeIndex ?? 0) > 0, "real Go Raft must record compactedBeforeIndex > 0");
    assert.equal((view.history.entries[0] as any)?.customType, "context-compaction");
    assert.equal((view.history.entries[0] as any)?.content, "E2E Raft Compacted Summary");
    assert.equal(view.compactedBaseConfig?.thinkingLevel, "high");
    // Physically deleted prefix stage returns undefined (HTTP 404) from Go brain-service!
    assert.equal(await leaderB.store.get(firstTurnOpId), undefined, "pruned stage must be physically deleted from Go Raft");

    // Restart Host on same Leader B -> cold idle session stays cold on reconcile and preserves compacted history on load!
    await hostComp.stop();
    const hostReload = new ManagedBrainHost({
      store: leaderB.store,
      agentDir: agentDirB,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      llmProvider: fakeLlm,
    });
    hosts.push(hostReload);
    await hostReload.start();
    assert.equal(hostReload.sessions.has(sid), false, "idle compacted session must remain cold after restart");
    const loaded = await hostReload.ensureSessionLoaded(sid);
    assert.equal(loaded.projection.history[0]?.content, "E2E Raft Compacted Summary");
    assert.equal(loaded.projection.config.thinkingLevel, "high");
  },
);

test(
  "end-to-end 3-node Go Raft #11 OAuth refresh durability: outage recovery journal (zero plaintext), Host A restart flush, and Host B failover decrypt (zero BoltDB plaintext)",
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hecatos-3node-oauth-dur-e2e-"));
    const children: ChildProcess[] = [];
    const hosts: ManagedBrainHost[] = [];
    t.after(async () => {
      for (const h of hosts) {
        await h.stop().catch(() => {});
      }
      for (const c of children) {
        try { c.kill("SIGKILL"); } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const brainBin = join(dir, process.platform === "win32" ? "brain-service.exe" : "brain-service");
    execFileSync("go", ["build", "-o", brainBin, "./cmd/brain-service"], {
      cwd: join(import.meta.dirname, "..", "..", "brain-service"),
      stdio: "inherit",
    });

    const token = "e2e-oauth-dur-token";
    const masterKeyHex = randomBytes(32).toString("hex");
    const raftPorts = [await freePort(), await freePort(), await freePort()];
    const httpPorts = [await freePort(), await freePort(), await freePort()];
    const peers = [0, 1, 2].map((i) => ({
      id: `d${i + 1}`,
      raftAddress: `127.0.0.1:${raftPorts[i]}`,
      httpUrl: `http://127.0.0.1:${httpPorts[i]}`,
    }));

    for (let i = 0; i < 3; i++) {
      const cfgPath = join(dir, `brain-${i + 1}.json`);
      writeFileSync(
        cfgPath,
        JSON.stringify({
          clusterId: "cluster-oauth-dur-e2e",
          replicaId: peers[i].id,
          dataDir: join(dir, `data-${i + 1}`),
          raftAddress: peers[i].raftAddress,
          httpAddress: `127.0.0.1:${httpPorts[i]}`,
          startupMode: i === 0 ? "bootstrap" : "join",
          peers,
        }),
      );
      const child = spawn(brainBin, ["-config", cfgPath], {
        env: { ...process.env, HECATOS_BRAIN_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      await waitForLine(child, /"httpUrl":"(http:\/\/[^"]+)"/, `brain-d${i + 1}`);
    }

    const stores = peers.map(
      (p) => new HttpStageStore({ baseUrl: p.httpUrl, bearerToken: token, timeoutMs: 5_000 }),
    );
    const findLeader = async (excludeIdx = -1): Promise<{ idx: number; store: HttpStageStore }> => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        for (let i = 0; i < stores.length; i++) {
          if (i === excludeIdx) continue;
          try {
            const cur = await stores[i].leadership();
            if (cur.role === "leader" && cur.ready) {
              assert.equal(cur.clusterSize, 3);
              return { idx: i, store: stores[i] };
            }
          } catch { /* retrying */ }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("timed out waiting for 3-node leader");
    };

    const leaderA = await findLeader();
    const agentDirA = join(dir, "agent-a");
    mkdirSync(agentDirA, { recursive: true });
    writeFileSync(
      join(agentDirA, "auth.json"),
      JSON.stringify({
        anthropic: { type: "oauth", access: "ACCESS-DUR-V1", refresh: "REFRESH-DUR-V1", expires: 1000 },
      }),
      { mode: 0o600 },
    );

    const hostA1 = new ManagedBrainHost({
      store: leaderA.store,
      agentDir: agentDirA,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    hosts.push(hostA1);
    await hostA1.start();

    const credStoreA1 = hostA1.getRaftCredentialStore()!;
    assert.ok(credStoreA1, "Host A1 must mount RaftCredentialStore");
    assert.equal((await leaderA.store.getCredentialsRegistry()).credentials[0]?.recordVersion, 1);

    // 1) Simulate transient Raft outage during OAuth refresh -> writes encrypted journal, overlays read(), throws StageCommitUnavailableError!
    const origUpsert = leaderA.store.upsertCredential.bind(leaderA.store);
    leaderA.store.upsertCredential = async () => {
      throw new Error("stage service HTTP 503: simulated Go Raft outage");
    };
    await assert.rejects(
      () =>
        credStoreA1.modify("anthropic", async (cur) => {
          assert.equal(cur?.type === "oauth" ? cur.refresh : "", "REFRESH-DUR-V1");
          return {
            type: "oauth",
            access: "ACCESS-DUR-V2",
            refresh: "REFRESH-DUR-V2",
            expires: Date.now() + 3_600_000,
          };
        }),
      StageCommitUnavailableError,
    );

    const journalPath = join(agentDirA, "auth.json.refresh-journal.json");
    assert.equal(existsSync(journalPath), true, "encrypted recovery journal must exist after Raft write outage");
    if (process.platform !== "win32") {
      assert.equal(statSync(journalPath).mode & 0o777, 0o600, "recovery journal must have 0600 permissions");
    }
    const journalText = readFileSync(journalPath, "utf8");
    for (const secret of ["ACCESS-DUR-V1", "REFRESH-DUR-V1", "ACCESS-DUR-V2", "REFRESH-DUR-V2"]) {
      assert.equal(journalText.includes(secret), false, `recovery journal leaked plaintext ${secret}`);
    }
    const overlayRead = await credStoreA1.read("anthropic");
    assert.equal(overlayRead?.type === "oauth" ? overlayRead.refresh : "", "REFRESH-DUR-V2");

    // 2) Stop Host A1 (crash/restart simulation while Go Raft still has V1), heal Raft outage, and start Host A2 on SAME agentDirA!
    await hostA1.stop();
    leaderA.store.upsertCredential = origUpsert;
    assert.equal((await leaderA.store.getCredentialsRegistry()).credentials[0]?.recordVersion, 1);

    const hostA2 = new ManagedBrainHost({
      store: leaderA.store,
      agentDir: agentDirA,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    hosts.push(hostA2);
    await hostA2.start();
    assert.equal(existsSync(journalPath), false, "Host A2 restart must flush recovery journal to Go Raft and unlink journal file");
    const regAfterFlush = await leaderA.store.getCredentialsRegistry();
    assert.equal(regAfterFlush.credentials[0]?.recordVersion, 2);

    // 3) Failover: stop Host A2, kill Leader A's Go brain-service, elect Leader B, start Host B with EMPTY agentDirB!
    await hostA2.stop();
    children[leaderA.idx].kill("SIGKILL");
    const leaderB = await findLeader(leaderA.idx);

    const agentDirB = join(dir, "agent-b-empty");
    mkdirSync(agentDirB, { recursive: true });
    const hostB = new ManagedBrainHost({
      store: leaderB.store,
      agentDir: agentDirB,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    hosts.push(hostB);
    await hostB.start();

    const decryptedB = await hostB.getRaftCredentialStore()!.read("anthropic");
    assert.equal(decryptedB?.type, "oauth");
    assert.equal(decryptedB?.type === "oauth" ? decryptedB.access : "", "ACCESS-DUR-V2");
    assert.equal(decryptedB?.type === "oauth" ? decryptedB.refresh : "", "REFRESH-DUR-V2");

    // Verify ZERO plaintext across all 3 Go Raft BoltDB files on disk!
    for (let i = 0; i < 3; i++) {
      const dataDir = join(dir, `data-${i + 1}`);
      for (const entry of readdirSync(dataDir)) {
        if (!entry.endsWith(".db")) continue;
        const rawBytes = readFileSync(join(dataDir, entry));
        for (const secret of ["ACCESS-DUR-V1", "REFRESH-DUR-V1", "ACCESS-DUR-V2", "REFRESH-DUR-V2"]) {
          assert.equal(rawBytes.includes(Buffer.from(secret, "utf8")), false, `BoltDB ${entry} leaked plaintext ${secret}`);
        }
      }
    }
  },
);

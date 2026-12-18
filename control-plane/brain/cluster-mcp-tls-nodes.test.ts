import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getNode, getNodesConfigProvider, loadConfig } from "../gateway/nodes-config.ts";
import { getBootstrapConfig, mutateConfig } from "../gateway/onboarding/config.ts";
import { MAX_BOOTSTRAP_INVITES } from "../gateway/onboarding/server.ts";
import { startEmbeddedBrain } from "./embedded-brain.ts";
import { ManagedBrainHost, parseHostArgs } from "./host.ts";
import { createBrainHostServer } from "./host-server.ts";
import {
  isDirectGatewayExecution,
  isExplicitWaitGatewayExecution,
  withDirectGatewayContext,
} from "./managed-runtime.ts";
import {
  MCP_CTRL_SESSION_PREFIX,
  MCP_EXEC_SESSION_PREFIX,
  reconcileMcpExecSession,
  resolveMcpMutationTargetNode,
} from "./mcp-fencing.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { stageHash, type Stage } from "./stage-store.ts";
import { createCaAwareFetch, createEnvHecatosFetch, createHecatosFetch } from "./tls-fetch.ts";

const stubLlmProvider = {
  getModel: () =>
    ({
      id: "m1",
      name: "m1",
      provider: "p1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    }) as any,
  listModels: () => [],
  listAvailableModels: async () => [],
  checkAuth: async () => true,
  getAuth: async () => undefined,
  getSupportedThinkingLevels: () => ["off"] as const,
  stream: () => {
    throw new Error("unused");
  },
};


test("ManagedBrainHost hydrates Raft nodes registry before open, migrates once without resurrection, and routes mutateConfig to Raft", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-nodes-"));
  const oldCfg = process.env.PI_NODES_CONFIG;
  const localFile = join(dir, "nodes.json");
  await writeFile(
    localFile,
    JSON.stringify({
      nodes: [
        { name: "local-seed", url: "http://127.0.0.1:18789", token: "tok-seed", allowInsecureHttp: true, transport: "legacy-http" },
      ],
      bootstrap: { invites: ["INV-LOCAL"] },
    }),
  );
  process.env.PI_NODES_CONFIG = localFile;
  t.after(async () => {
    if (oldCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldCfg;
    await rm(dir, { recursive: true, force: true });
  });

  const store = new MemoryBrainStageStore();
  const host1 = new ManagedBrainHost({ store, compactionIntervalMs: 0, llmProvider: stubLlmProvider });
  await host1.start();
  try {
    assert.ok(getNodesConfigProvider(), "expected sync nodes-config provider to be mounted");
    assert.equal(getNode("local-seed")?.token, "tok-seed");
    assert.deepEqual(getBootstrapConfig(loadConfig()).invites, ["INV-LOCAL"]);

    // Mutate via onboarding mutateConfig -> commits to Raft, updates sync projection immediately
    await mutateConfig((cfg) => {
      cfg.nodes = [
        ...cfg.nodes,
        { name: "raft-added", url: "http://127.0.0.1:18790", token: "tok-new", allowInsecureHttp: true, transport: "legacy-http" },
      ];
      (cfg as any).bootstrap = { ...(cfg as any).bootstrap, invites: ["INV-RAFT"] };
    });
    assert.equal(getNode("raft-added")?.token, "tok-new");
    assert.deepEqual(getBootstrapConfig(loadConfig()).invites, ["INV-RAFT"]);

    // Toggle approval on an existing node via mutateConfig -> must NOT silently revert!
    await mutateConfig((cfg) => {
      cfg.nodes = cfg.nodes.map((n) => (n.name === "raft-added" ? { ...n, approval: true } : n));
    });
    assert.equal(getNode("raft-added")?.approval, true, "admin approval toggle must persist in Raft");

    // Delete ALL nodes in Raft
    await mutateConfig((cfg) => {
      cfg.nodes = [];
    });
    assert.equal(loadConfig().nodes.length, 0);
  } finally {
    await host1.stop();
  }
  assert.equal(getNodesConfigProvider(), undefined, "provider must unmount cleanly on stop()");

  // New host instance starting against the same Raft store MUST NOT resurrect deleted nodes from local nodes.json!
  const host2 = new ManagedBrainHost({ store, compactionIntervalMs: 0, llmProvider: stubLlmProvider });
  await host2.start();
  try {
    assert.equal(loadConfig().nodes.length, 0, "deleted nodes must never resurrect from local nodes.json");
    assert.deepEqual(getBootstrapConfig(loadConfig()).invites, ["INV-RAFT"]);
  } finally {
    await host2.stop();
  }
});

test("split direct gateway flags decouple explicitWaitMode from bypassRaftFencing", () => {
  withDirectGatewayContext({ allowLocalResources: false, explicitWaitMode: true, bypassRaftFencing: false }, () => {
    assert.equal(isExplicitWaitGatewayExecution(), true);
    assert.equal(isDirectGatewayExecution(), false);
  });
  withDirectGatewayContext({ allowLocalResources: true }, () => {
    assert.equal(isExplicitWaitGatewayExecution(), true);
    assert.equal(isDirectGatewayExecution(), true);
  });
  assert.equal(resolveMcpMutationTargetNode("node_transfer", { sourceNode: "a", targetNode: "b" }), "b");
  assert.equal(resolveMcpMutationTargetNode("node_write", { node: "node-a" }), "node-a");
  assert.equal(resolveMcpMutationTargetNode("node_status", { node: "node-a" }), undefined);
  assert.equal(resolveMcpMutationTargetNode("node_fs", { node: "node-a", action: "stat" }), undefined);
  assert.equal(resolveMcpMutationTargetNode("node_fs", { node: "node-a", action: "rm" }), "node-a");
  assert.equal(resolveMcpMutationTargetNode("node_session", { node: "node-a", action: "start" }), "node-a");
  assert.equal(resolveMcpMutationTargetNode("node_session", { node: "node-a", action: "close" }), "node-a");
  assert.equal(resolveMcpMutationTargetNode("node_session", { node: "node-a", action: "state" }), undefined);
  assert.equal(resolveMcpMutationTargetNode("node_bg", { node: "node-a", action: "cancel" }), "node-a");
  assert.equal(resolveMcpMutationTargetNode("node_bg", { node: "node-a", action: "status" }), undefined);
});

test("cluster /mcp fences mutations through runtime:mcp-exec:<node> in Raft, hides from GET /sessions, and reconciles open slots", async (t) => {
  let writeHits = 0;
  let statusProbeHits = 0;
  let reconcileHits = 0;
  let cancelHits = 0;
  let commandStatusCode = 200;
  let commandStatusToReturn = "running";
  let healthJournalEpoch: string | undefined = "ep-1";
  const fakeNode = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/command/status") {
        statusProbeHits++;
        res.writeHead(commandStatusCode, { "content-type": "application/json" });
        res.end(
          commandStatusCode === 404
            ? JSON.stringify({ error: "command_not_found" })
            : JSON.stringify({ commandId: body.commandId, status: commandStatusToReturn }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/health") {
        res.end(JSON.stringify({
          ok: true,
          os: "linux",
          mode: "open",
          ...(healthJournalEpoch !== undefined ? { journalEpoch: healthJournalEpoch } : {}),
          capabilities: ["command-journal-v1", "acl-preserve-v1", "xattr-preserve-v1", "persistent-results-v1", "journal-epoch-v1"],
        }));
        return;
      }
      if (req.url === "/command/head") {
        res.end(JSON.stringify({ nextSeq: 1, journalEpoch: "ep-1" }));
        return;
      }
      if (req.url === "/write") {
        writeHits++;
        res.end(JSON.stringify({ path: body.path, bytes: String(body.content ?? "").length, sha256: "abc" }));
        return;
      }
      if (req.url === "/command/reconcile") {
        reconcileHits++;
        res.end(JSON.stringify({ ok: true, status: body.reconcileStatus }));
        return;
      }
      if (req.url === "/job/cancel") {
        cancelHits++;
        commandStatusToReturn = "canceled";
        res.end(JSON.stringify({ ok: true, status: "canceled" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  fakeNode.listen(0, "127.0.0.1");
  await once(fakeNode, "listening");
  const nodeUrl = `http://127.0.0.1:${(fakeNode.address() as any).port}`;

  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, llmProvider: stubLlmProvider });
  await host.start();
  await store.upsertNode(
    { name: "fenced-node", url: nodeUrl, token: "node-tok", allowInsecureHttp: true, transport: "legacy-http" },
    host.runtime.ownerToken!,
  );
  // Sync local host view via mutateConfig so sync getNode sees fenced-node
  await mutateConfig((cfg) => {
    cfg.nodes = [{ name: "fenced-node", url: nodeUrl, token: "node-tok", allowInsecureHttp: true, transport: "legacy-http" }];
  });

  const server = createBrainHostServer(host, "host-tok", undefined, { mcpEnabled: true, persistMcpConfig: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const hostUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections();
    fakeNode.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => server.close(() => r())),
      new Promise<void>((r) => fakeNode.close(() => r())),
    ]);
    await host.stop();
  });

  // 1. Call MCP initialize + tools/call node_write -> must fence through runtime:mcp-exec:fenced-node
  const initResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }),
  });
  assert.equal(initResp.status, 200);
  const mcpSid = initResp.headers.get("mcp-session-id")!;

  const callResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer host-tok",
      "content-type": "application/json",
      "mcp-session-id": mcpSid,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "node_write", arguments: { node: "fenced-node", path: "/tmp/fenced.txt", content: "hello" } },
    }),
  });
  assert.equal(callResp.status, 200);
  const callBody = (await callResp.json()) as any;
  assert.equal(callBody.result.isError, false, JSON.stringify(callBody.result));
  assert.equal(writeHits, 1);

  const mcpExecId = `${MCP_EXEC_SESSION_PREFIX}fenced-node`;
  const stages = await store.readStages(mcpExecId, "main");
  const kinds = stages.map((s) => s.stage.kind);
  assert.ok(kinds.includes("tool_call"), `expected tool_call in ${JSON.stringify(kinds)}`);
  assert.ok(kinds.includes("node_request"), `expected node_request in ${JSON.stringify(kinds)}`);
  assert.ok(kinds.includes("tool_result"), `expected tool_result in ${JSON.stringify(kinds)}`);

  // runtime:mcp-exec:* must remain hidden from GET /sessions
  const sessResp = await fetch(`${hostUrl}/sessions`, { headers: { authorization: "Bearer host-tok" } });
  const sessJson = (await sessResp.json()) as any;
  assert.equal(sessJson.sessions.some((s: any) => s.sessionId.startsWith("runtime:")), false);

  // 2. Automatic slot reconciler: inject an unclosed node_request.
  //    (a) While status === "running", reconciler MUST NOT release the slot and MCP call returns JSON-RPC error!
  const hist = await store.readHistory(mcpExecId, "main");
  const openTc: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "open-mcp-tc",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "stuck-1", toolName: "node_write" },
  };
  const r1 = await store.commit({ ...openTc, contentHash: stageHash(openTc) }, hist.head, host.runtime.ownerToken!);
  const openReq: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "open-mcp-req",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "node_request",
    payload: {
      toolCallId: "stuck-1",
      callInstanceId: "open-mcp-tc",
      node: "fenced-node",
      pathname: "/write",
      journalEpoch: "ep-1",
      serializedBody: JSON.stringify({ commandId: "cmd-stuck-1", streamId: "str-1", commandSeq: 99 }),
    },
  };
  await store.commit({ ...openReq, contentHash: stageHash(openReq) }, r1.head, host.runtime.ownerToken!);

  commandStatusToReturn = "running";
  const runningRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(runningRec.reconciled, 0);
  assert.equal(runningRec.unresolved, 1, "running command must stay fenced");

  // Calling MCP while prior command is still running must return valid JSON-RPC 2.0 response with isError: true (NOT raw HTTP 409!)
  const blockedResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json", "mcp-session-id": mcpSid },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "node_write", arguments: { node: "fenced-node", path: "/tmp/collide.txt", content: "x" } },
    }),
  });
  assert.equal(blockedResp.status, 200);
  const blockedJson = (await blockedResp.json()) as any;
  assert.equal(blockedJson.jsonrpc, "2.0");
  assert.equal(blockedJson.id, 3);
  assert.equal(blockedJson.result.isError, true);
  assert.match(blockedJson.result.content[0].text, /still running or unresolved/);

  //    (b) Once real node-agent status reaches "succeeded", reconciler releases the slot with isError: false!
  commandStatusToReturn = "succeeded";
  const doneRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(doneRec.reconciled, 1);
  assert.equal(doneRec.unresolved, 0);
  assert.ok(statusProbeHits >= 2);
  const afterStages = await store.readStages(mcpExecId, "main");
  const recResult = afterStages.find(
    (s) => s.stage.kind === "tool_result" && (s.stage.payload as any)?.callInstanceId === "open-mcp-tc",
  );
  assert.ok(recResult, "reconciler must commit terminal tool_result releasing the command slot");
  assert.equal((recResult!.stage.payload as any).isError, false, '"succeeded" must map to isError: false');

  //    (c) Strictly preserve I1/I5/I7: automatic reconciler MUST keep "unknown" unresolved (0 /command/reconcile calls!),
  //        expose it via GET /mcp/unresolved, and unlock ONLY via explicit operator POST /mcp/reconcile!
  const hist2 = await store.readHistory(mcpExecId, "main");
  const unkTc: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "unk-mcp-tc",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "unk-1", toolName: "node_write" },
  };
  const r2 = await store.commit({ ...unkTc, contentHash: stageHash(unkTc) }, hist2.head, host.runtime.ownerToken!);
  const unkReq: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "unk-mcp-req",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "node_request",
    payload: {
      toolCallId: "unk-1",
      callInstanceId: "unk-mcp-tc",
      node: "fenced-node",
      pathname: "/write",
      journalEpoch: "ep-1",
      serializedBody: JSON.stringify({ commandId: "cmd-unk-1", streamId: "str-1", commandSeq: 100 }),
    },
  };
  await store.commit({ ...unkReq, contentHash: stageHash(unkReq) }, r2.head, host.runtime.ownerToken!);
  commandStatusToReturn = "unknown";
  const unkRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(unkRec.reconciled, 0, "I5: auto reconciler must NEVER fabricate failed for unknown");
  assert.equal(unkRec.unresolved, 1);
  assert.equal(reconcileHits, 0, "I1/I5/I7: auto reconciler must NEVER call /command/reconcile");

  // Operator inspects GET /mcp/unresolved
  const unresResp = await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } });
  assert.equal(unresResp.status, 200);
  const unresJson = (await unresResp.json()) as any;
  assert.equal(unresJson.unresolved.length, 1);
  assert.equal(unresJson.unresolved[0].callInstanceId, "unk-mcp-tc");
  assert.equal(unresJson.unresolved[0].observedStatus, "unknown");

  // Operator explicitly reconciles via POST /mcp/reconcile (commits node_request + calls /command/reconcile + commits tool_result)
  const opRecResp = await fetch(`${hostUrl}/mcp/reconcile`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json" },
    body: JSON.stringify({ node: "fenced-node", callInstanceId: "unk-mcp-tc", decision: "failed", reason: "operator verified crash" }),
  });
  assert.equal(opRecResp.status, 200);
  const opRecJson = (await opRecResp.json()) as any;
  assert.equal(opRecJson.reconciled, true);
  assert.equal(reconcileHits, 1, "operator POST /mcp/reconcile must explicitly call /command/reconcile");
  // Pillar 5 Item (8): Assert I1/I7 audited node_request was actually committed to Raft BEFORE /command/reconcile!
  const stagesAfterUnknownOp = await store.readStages(mcpExecId, "main");
  const auditedUnknownReq = stagesAfterUnknownOp.find(
    (s) =>
      s.stage.kind === "node_request" &&
      (s.stage.payload as any)?.callInstanceId === "unk-mcp-tc" &&
      (s.stage.payload as any)?.pathname === "/command/reconcile" &&
      (s.stage.payload as any)?.operatorReconcile === true,
  );
  assert.ok(auditedUnknownReq, "I1/I7: operator POST /mcp/reconcile (unknown) MUST commit audited node_request");
  const unresAfter = await (await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } })).json() as any;
  assert.equal(unresAfter.unresolved.length, 0);

  //    (c2) M-2 regression: unknown targetNode and unknown sourceNode (node_transfer) create ZERO Raft sessions!
  const beforeSessions = (await store.listSessions()).map((s) => s.sessionId);
  const badNodeResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json", "mcp-session-id": mcpSid },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "node_write", arguments: { node: "ghost-attacker-node", path: "/tmp/x", content: "y" } },
    }),
  });
  assert.equal(badNodeResp.status, 200);
  const badNodeJson = (await badNodeResp.json()) as any;
  assert.equal(badNodeJson.result.isError, true);
  const badSrcResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json", "mcp-session-id": mcpSid },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "node_transfer", arguments: { sourceNode: "ghost-src", targetNode: "fenced-node", sourcePath: "/a", targetPath: "/b" } },
    }),
  });
  assert.equal(badSrcResp.status, 200);
  assert.equal(((await badSrcResp.json()) as any).result.isError, true);
  const afterSessions = (await store.listSessions()).map((s) => s.sessionId);
  assert.deepEqual(afterSessions, beforeSessions, "invalid targetNode/sourceNode must NOT create Raft sessions");

  //    (c3) M-5 & H-6 regression: aborted client AbortSignal does NOT cancel reconcile probes,
  //         and background reconcileUnresolvedMcpSessions() unlocks slot once node reaches terminal status!
  const histBg = await store.readHistory(mcpExecId, "main");
  const bgTc: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "bg-rec-tc",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "bg-rec-1", toolName: "node_write" },
  };
  const rBg = await store.commit({ ...bgTc, contentHash: stageHash(bgTc) }, histBg.head, host.runtime.ownerToken!);
  const bgReq: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "bg-rec-req",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "node_request",
    payload: {
      toolCallId: "bg-rec-1",
      callInstanceId: "bg-rec-tc",
      node: "fenced-node",
      pathname: "/write",
      journalEpoch: "ep-1",
      serializedBody: JSON.stringify({ commandId: "cmd-bg-1", streamId: "str-1", commandSeq: 105 }),
    },
  };
  await store.commit({ ...bgReq, contentHash: stageHash(bgReq) }, rBg.head, host.runtime.ownerToken!);
  commandStatusToReturn = "running";
  host.markMcpSessionUnresolved(mcpExecId);
  await host.reconcileUnresolvedMcpSessions();
  // Still running -> still unresolved
  const stillUnres = await (await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } })).json() as any;
  assert.equal(stillUnres.unresolved.length, 1);
  // Node finishes -> background reconciler unlocks it even under an aborted caller AbortSignal!
  commandStatusToReturn = "succeeded";
  const { withNodeRequestSignal } = await import("../gateway/node-client.ts");
  const deadSignal = AbortSignal.abort(new Error("client-disconnected"));
  await withNodeRequestSignal(deadSignal, () => host.reconcileUnresolvedMcpSessions());
  const unlockedAfter = await (await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } })).json() as any;
  assert.equal(unlockedAfter.unresolved.length, 0, "background reconciler must unlock slot once node reaches terminal status");

  //    (c4) Secondary operator POST /mcp/reconcile branches:
  //         - 404 (not_found) requires acknowledgeUnreached: true
  //         - epoch_mismatch requires acknowledgeEpochReset: true
  //         - running rejects decision="failed", succeeds with decision="canceled" (calls /job/cancel)
  const injectOpen = async (tag: string, cmdSeq: number, epoch = "ep-1") => {
    const h = await store.readHistory(mcpExecId, "main");
    const tc: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: `${tag}-tc`, sessionId: mcpExecId, branchId: "main",
      kind: "tool_call", payload: { toolCallId: `${tag}-id`, toolName: "node_write" },
    };
    const r = await store.commit({ ...tc, contentHash: stageHash(tc) }, h.head, host.runtime.ownerToken!);
    const req: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: `${tag}-req`, sessionId: mcpExecId, branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: `${tag}-id`, callInstanceId: `${tag}-tc`, node: "fenced-node",
        pathname: "/write", journalEpoch: epoch,
        serializedBody: JSON.stringify({ commandId: `cmd-${tag}`, streamId: "str-1", commandSeq: cmdSeq }),
      },
    };
    await store.commit({ ...req, contentHash: stageHash(req) }, r.head, host.runtime.ownerToken!);
  };
  const postOpReconcile = (body: Record<string, unknown>) =>
    fetch(`${hostUrl}/mcp/reconcile`, {
      method: "POST",
      headers: { authorization: "Bearer host-tok", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // 404 not_found
  await injectOpen("nf", 110);
  commandStatusCode = 404;
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "nf-tc", decision: "failed" })).status, 409);
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "nf-tc", decision: "failed", acknowledgeUnreached: true })).status, 200);
  commandStatusCode = 200;

  // epoch_mismatch
  await injectOpen("em", 111, "old-ep-0");
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "em-tc", decision: "failed" })).status, 409);
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "em-tc", decision: "failed", acknowledgeEpochReset: true })).status, 200);

  // running + canceled (regular command -> audited /job/cancel + backoff polling)
  await injectOpen("run", 112);
  commandStatusToReturn = "running";
  // Malformed operator input -> 400 (L-NEW-2), state conflicts -> 409!
  assert.equal((await postOpReconcile({ node: "", callInstanceId: "run-tc", decision: "canceled" })).status, 400);
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "run-tc", decision: "bogus" })).status, 400);
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "run-tc", decision: "failed" })).status, 409);
  assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "run-tc", decision: "canceled" })).status, 200);
  assert.equal(cancelHits, 1, "operator decision=canceled on running command must invoke /job/cancel");
  const stagesAfterRunCancel = await store.readStages(mcpExecId, "main");
  const auditedCancelReq = stagesAfterRunCancel.find(
    (s) =>
      s.stage.kind === "node_request" &&
      (s.stage.payload as any)?.callInstanceId === "run-tc" &&
      (s.stage.payload as any)?.pathname === "/job/cancel" &&
      (s.stage.payload as any)?.operatorReconcile === true,
  );
  assert.ok(auditedCancelReq, "I1/I7: operator POST /mcp/reconcile (running) MUST commit audited /job/cancel node_request");

  // M-NEW-2: running /transfer/upload/start MUST invoke /command/reconcile (NOT /job/cancel!) and commit audited node_request!
  {
    const hUp = await store.readHistory(mcpExecId, "main");
    const upTc: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "up-run-tc", sessionId: mcpExecId, branchId: "main",
      kind: "tool_call", payload: { toolCallId: "up-run-id", toolName: "node_upload" },
    };
    const rUp = await store.commit({ ...upTc, contentHash: stageHash(upTc) }, hUp.head, host.runtime.ownerToken!);
    const upReq: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "up-run-req", sessionId: mcpExecId, branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: "up-run-id", callInstanceId: "up-run-tc", node: "fenced-node",
        pathname: "/transfer/upload/start", journalEpoch: "ep-1",
        serializedBody: JSON.stringify({ commandId: "cmd-up-run", streamId: "str-1", commandSeq: 113 }),
      },
    };
    await store.commit({ ...upReq, contentHash: stageHash(upReq) }, rUp.head, host.runtime.ownerToken!);
    const recHitsBefore = reconcileHits;
    const cancelHitsBefore = cancelHits;
    commandStatusToReturn = "running";
    assert.equal((await postOpReconcile({ node: "fenced-node", callInstanceId: "up-run-tc", decision: "canceled" })).status, 200);
    assert.equal(reconcileHits, recHitsBefore + 1, "running upload must reconcile via /command/reconcile");
    assert.equal(cancelHits, cancelHitsBefore, "running upload must NOT call /job/cancel");
  }

  // L-NEW-2: permanently removed node (node_missing) requires acknowledgeNodeRemoved: true!
  {
    const missingSid = `${MCP_EXEC_SESSION_PREFIX}removed-node`;
    await store.createSession(missingSid, { mcpExec: true }, host.runtime.ownerToken!);
    const mTc: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "rm-tc", sessionId: missingSid, branchId: "main",
      kind: "tool_call", payload: { toolCallId: "rm-id", toolName: "node_write" },
    };
    const rM = await store.commit({ ...mTc, contentHash: stageHash(mTc) }, 0, host.runtime.ownerToken!);
    const mReq: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "rm-req", sessionId: missingSid, branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: "rm-id", callInstanceId: "rm-tc", node: "removed-node",
        pathname: "/write", journalEpoch: "ep-rm",
        serializedBody: JSON.stringify({ commandId: "cmd-rm", streamId: "str-rm", commandSeq: 1 }),
      },
    };
    await store.commit({ ...mReq, contentHash: stageHash(mReq) }, rM.head, host.runtime.ownerToken!);
    assert.equal((await postOpReconcile({ node: "removed-node", callInstanceId: "rm-tc", decision: "failed" })).status, 409);
    assert.equal(
      (await postOpReconcile({ node: "removed-node", callInstanceId: "rm-tc", decision: "failed", acknowledgeNodeRemoved: true })).status,
      200,
    );
  }
  // P0-1 / P2-1: Non-reflexive probing — an open invocation with an already-committed operatorReconcile=true
  // audit node_request (e.g. crash/timeout before tool_result) MUST be skipped by listUnresolved, auto-reconcile,
  // and operator retry rather than deadlocking as "malformed" or probing the audit stage!
  {
    const hAud = await store.readHistory(mcpExecId, "main");
    const audTc: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "aud-skip-tc", sessionId: mcpExecId, branchId: "main",
      kind: "tool_call", payload: { toolCallId: "aud-skip-id", toolName: "node_write" },
    };
    const rAud1 = await store.commit({ ...audTc, contentHash: stageHash(audTc) }, hAud.head, host.runtime.ownerToken!);
    const audPrimaryReq: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "aud-skip-req-1", sessionId: mcpExecId, branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: "aud-skip-id", callInstanceId: "aud-skip-tc", node: "fenced-node",
        pathname: "/write", journalEpoch: "ep-1",
        serializedBody: JSON.stringify({ commandId: "cmd-aud-skip", streamId: "str-1", commandSeq: 114 }),
      },
    };
    const rAud2 = await store.commit({ ...audPrimaryReq, contentHash: stageHash(audPrimaryReq) }, rAud1.head, host.runtime.ownerToken!);
    // Inject a prior operatorReconcile audit record with NO commandId (would hit observedStatus="malformed" if NOT skipped!).
    const audOpReq: Omit<Stage, "contentHash"> = {
      schemaVersion: 1, stageId: "aud-skip-op-1", sessionId: mcpExecId, branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: "aud-skip-id", callInstanceId: "aud-skip-tc", node: "fenced-node",
        pathname: "/command/reconcile", serializedBody: JSON.stringify({ reason: "prior interrupted attempt" }),
        operatorReconcile: true,
      },
    };
    await store.commit({ ...audOpReq, contentHash: stageHash(audOpReq) }, rAud2.head, host.runtime.ownerToken!);
    commandStatusToReturn = "unknown";
    const listAud = await (await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } })).json() as any;
    const audEntry = listAud.unresolved.find((e: any) => e.callInstanceId === "aud-skip-tc");
    assert.equal(audEntry?.observedStatus, "unknown", "operatorReconcile audit stage must NOT override primary status or become malformed");
    const retryAudResp = await postOpReconcile({ node: "fenced-node", callInstanceId: "aud-skip-tc", decision: "failed" });
    assert.equal(retryAudResp.status, 200, "retrying POST /mcp/reconcile must ignore prior operatorReconcile audit stage");

    // Verify StageCommitUnavailableError on the 2nd dual-session candidate maps cleanly to HTTP 503 on host-server!
    // Candidate 1 (runtime:mcp-exec:...) returns unknown session; ONLY candidate 2 (runtime:mcp-ctrl:...) throws StageCommitUnavailableError.
    const { StageCommitUnavailableError } = await import("./stage-store.ts");
    const origRecView = store.recoveryView.bind(store);
    const probedCandidates: string[] = [];
    store.recoveryView = async (sid: string) => {
      probedCandidates.push(sid);
      if (sid === `${MCP_EXEC_SESSION_PREFIX}fenced-node`) {
        throw new Error(`unknown session: ${sid}`);
      }
      if (sid === `${MCP_CTRL_SESSION_PREFIX}fenced-node`) {
        throw new StageCommitUnavailableError("test-outage-ctrl", new Error("raft down on ctrl probe"));
      }
      return origRecView(sid);
    };
    try {
      const unavailResp = await postOpReconcile({ node: "fenced-node", callInstanceId: "aud-skip-tc", decision: "failed" });
      assert.equal(unavailResp.status, 503, "StageCommitUnavailableError on 2nd candidate must map to HTTP 503");
      assert.deepEqual(
        probedCandidates,
        [`${MCP_EXEC_SESSION_PREFIX}fenced-node`, `${MCP_CTRL_SESSION_PREFIX}fenced-node`],
        "must probe candidate 1, fall through on not-found, and rethrow StageCommitUnavailableError from candidate 2",
      );
    } finally {
      store.recoveryView = origRecView;
    }

    // Seed REAL internal mcp:* and runtime:mcp-ctrl:* sessions in the store BEFORE probing
    // so 404 / exclusion genuinely falsifies the prefix guard (not merely missing sessions)!
    await store.createSession("mcp:test-session", { kind: "mcp_client" }, host.runtime.ownerToken!);
    await store.createSession("runtime:mcp-ctrl:fenced-node", { kind: "mcp_ctrl", node: "fenced-node" }, host.runtime.ownerToken!);

    // Verify GET /sessions?includeSubagents=true excludes BOTH runtime:* and mcp:*!
    const listSubResp = await fetch(`${hostUrl}/sessions?includeSubagents=true`, {
      headers: { authorization: "Bearer host-tok" },
    });
    assert.equal(listSubResp.status, 200);
    const listSubJson = (await listSubResp.json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(listSubJson.sessions.some((s) => s.sessionId === "mcp:test-session"), false, "GET /sessions?includeSubagents=true must exclude mcp:*");
    assert.equal(listSubJson.sessions.some((s) => s.sessionId === "runtime:mcp-ctrl:fenced-node"), false, "GET /sessions?includeSubagents=true must exclude runtime:*");

    // Verify internal runtime:* and mcp:* sessions are hidden (404) on REST /sessions/:id, /state, and /events!
    for (const internalPath of [
      `/sessions/${encodeURIComponent(mcpExecId)}`,
      `/sessions/${encodeURIComponent(mcpExecId)}/events`,
      `/sessions/${encodeURIComponent("mcp:test-session")}`,
      `/sessions/${encodeURIComponent("mcp:test-session")}/events`,
      `/sessions/${encodeURIComponent("mcp:test-session")}/state`,
      `/sessions/${encodeURIComponent("runtime:mcp-ctrl:fenced-node")}/state`,
    ]) {
      const hiddenResp = await fetch(`${hostUrl}${internalPath}`, {
        headers: { authorization: "Bearer host-tok" },
      });
      assert.equal(hiddenResp.status, 404, `internal session path ${internalPath} must return 404`);
    }
  }
  commandStatusToReturn = "succeeded";
  //         NEVER even ATTEMPT to commit dispatchState="not_dispatched" (deleting executeCompleted fails immediately!).
  const origCommit = store.commit.bind(store);
  let failToolResultOnce = true;
  let notDispatchedCommitAttempts = 0;
  store.commit = async (stage, expectedHead, ownerToken) => {
    if (
      stage.kind === "tool_result" &&
      stage.sessionId === mcpExecId &&
      (stage.payload as any)?.details?.dispatchState === "not_dispatched"
    ) {
      notDispatchedCommitAttempts++;
    }
    if (failToolResultOnce && stage.kind === "tool_result" && stage.sessionId === mcpExecId) {
      failToolResultOnce = false;
      throw new Error("simulated transient store error on tool_result");
    }
    return origCommit(stage, expectedHead, ownerToken);
  };
  commandStatusToReturn = "running";
  const postDispatchFailResp = await fetch(`${hostUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer host-tok", "content-type": "application/json", "mcp-session-id": mcpSid },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "node_write", arguments: { node: "fenced-node", path: "/tmp/post-dispatch.txt", content: "ok" } },
    }),
  });
  store.commit = origCommit;
  assert.equal(postDispatchFailResp.status, 200);
  assert.equal(((await postDispatchFailResp.json()) as any).result.isError, true);
  assert.equal(notDispatchedCommitAttempts, 0, "executeCompleted guard MUST prevent even attempting a not_dispatched commit");
  const stagesAfterPostDispatchFail = await store.readStages(mcpExecId, "main");
  const fabricatedNotDispatched = stagesAfterPostDispatchFail.find(
    (s) => s.stage.kind === "tool_result" && (s.stage.payload as any)?.details?.dispatchState === "not_dispatched",
  );
  assert.equal(fabricatedNotDispatched, undefined, "post-dispatch tool_result error must NEVER commit not_dispatched");
  // Now resolve that open invocation once node reaches succeeded
  commandStatusToReturn = "succeeded";
  await host.reconcileUnresolvedMcpSessions();
  assert.equal(((await (await fetch(`${hostUrl}/mcp/unresolved`, { headers: { authorization: "Bearer host-tok" } })).json()) as any).unresolved.length, 0);

  //    (d) Missing journalEpoch in /health must fail closed when expectedEpoch is set!
  const hist3 = await store.readHistory(mcpExecId, "main");
  const epTc: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "ep-mcp-tc",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "ep-1", toolName: "node_write" },
  };
  const r3 = await store.commit({ ...epTc, contentHash: stageHash(epTc) }, hist3.head, host.runtime.ownerToken!);
  const epReq: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "ep-mcp-req",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "node_request",
    payload: {
      toolCallId: "ep-1",
      callInstanceId: "ep-mcp-tc",
      node: "fenced-node",
      pathname: "/write",
      journalEpoch: "ep-1",
      serializedBody: JSON.stringify({ commandId: "cmd-ep-1", streamId: "str-1", commandSeq: 101 }),
    },
  };
  await store.commit({ ...epReq, contentHash: stageHash(epReq) }, r3.head, host.runtime.ownerToken!);
  healthJournalEpoch = undefined;
  commandStatusToReturn = "succeeded";
  const missingEpochRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(missingEpochRec.reconciled, 0, "missing /health journalEpoch must fail closed");
  assert.equal(missingEpochRec.unresolved, 1);
  healthJournalEpoch = "ep-1";
  const restoredEpochRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(restoredEpochRec.reconciled, 1);
  assert.equal(restoredEpochRec.unresolved, 0);

  //    (e) Non-journaled mutations (/job/cancel, /bg/write, /update) interrupted mid-flight must NOT deadlock the node!
  for (const [idx, [path, body]] of ([
    ["/job/cancel", { jobId: "bg-1" }],
    ["/bg/write", { bgId: "bg-1", input: "hi\n", inputSeq: 1 }],
    ["/update", { path: "/tmp/node-agent", sha256: "deadbeef" }],
  ] as const).entries()) {
    const h = await store.readHistory(mcpExecId, "main");
    const tcId = `nj-tc-${idx}`;
    const tc: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: tcId,
      sessionId: mcpExecId,
      branchId: "main",
      kind: "tool_call",
      payload: { toolCallId: `nj-${idx}`, toolName: "node_bg" },
    };
    const committedTc = await store.commit({ ...tc, contentHash: stageHash(tc) }, h.head, host.runtime.ownerToken!);
    const reqStage: Omit<Stage, "contentHash"> = {
      schemaVersion: 1,
      stageId: `nj-req-${idx}`,
      sessionId: mcpExecId,
      branchId: "main",
      kind: "node_request",
      payload: {
        toolCallId: `nj-${idx}`,
        callInstanceId: tcId,
        node: "fenced-node",
        pathname: path,
        serializedBody: JSON.stringify(body),
      },
    };
    await store.commit({ ...reqStage, contentHash: stageHash(reqStage) }, committedTc.head, host.runtime.ownerToken!);
    const rec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
    assert.equal(rec.reconciled, 1, `interrupted ${path} must reconcile cleanly`);
    assert.equal(rec.unresolved, 0, `interrupted ${path} must not permanently deadlock node`);
  }

  //    (f) Malformed JSON on a non-journaled path still stays fenced fail-closed.
  const hBad = await store.readHistory(mcpExecId, "main");
  const badTc: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "bad-nj-tc",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "tool_call",
    payload: { toolCallId: "bad-nj", toolName: "node_bg" },
  };
  const rBad = await store.commit({ ...badTc, contentHash: stageHash(badTc) }, hBad.head, host.runtime.ownerToken!);
  const badReq: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId: "bad-nj-req",
    sessionId: mcpExecId,
    branchId: "main",
    kind: "node_request",
    payload: {
      toolCallId: "bad-nj",
      callInstanceId: "bad-nj-tc",
      node: "fenced-node",
      pathname: "/job/cancel",
      serializedBody: "{not-json",
    },
  };
  await store.commit({ ...badReq, contentHash: stageHash(badReq) }, rBad.head, host.runtime.ownerToken!);
  const badRec = await reconcileMcpExecSession(mcpExecId, store, host.runtime.ownerToken!);
  assert.equal(badRec.reconciled, 0);
  assert.equal(badRec.unresolved, 1, "malformed serializedBody must remain fenced");
});

test("createHecatosFetch enforces CA verification, mTLS client certs, POST/AbortSignal, redirect:error, and BrainHostServer native HTTPS", async (t) => {
  // Half-configured mTLS client config must fail closed!
  assert.throws(() => createHecatosFetch({ clientCertFile: "/tmp/cert.pem" }), /requires both clientCertFile and clientKeyFile/);
  assert.throws(() => createHecatosFetch({ clientKeyFile: "/tmp/key.pem" }), /requires both clientCertFile and clientKeyFile/);

  const dir = await mkdtemp(join(tmpdir(), "hecatos-tls-fetch-"));
  const genSelfSigned = (prefix: string, cn: string, san: string) => {
    const keyPath = join(dir, `${prefix}-key.pem`);
    const certPath = join(dir, `${prefix}-cert.pem`);
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
      "-subj", `/CN=${cn}`, "-addext", `subjectAltName=${san}`,
    ], { stdio: "ignore" });
    return { keyPath, certPath };
  };
  let srvCreds: { keyPath: string; certPath: string };
  let rogueCreds: { keyPath: string; certPath: string };
  let wrongSanCreds: { keyPath: string; certPath: string };
  try {
    srvCreds = genSelfSigned("srv", "127.0.0.1", "IP:127.0.0.1");
    rogueCreds = genSelfSigned("rogue", "127.0.0.1", "IP:127.0.0.1");
    wrongSanCreds = genSelfSigned("wrong-san", "other.local", "DNS:other.local");
  } catch {
    await rm(dir, { recursive: true, force: true });
    t.skip("openssl not available");
    return;
  }

  const { readFileSync } = await import("node:fs");
  // 1. Standard HTTPS server + negative CA & SAN checks + POST + AbortSignal + 204 + 302
  const tlsSrv = https.createServer(
    { key: readFileSync(srvCreds.keyPath), cert: readFileSync(srvCreds.certPath) },
    (req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://127.0.0.1/other" });
        res.end();
        return;
      }
      if (req.url === "/no-content") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/slow") {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end("late");
          }
        }, 5_000).unref();
        return;
      }
      if (req.url === "/echo" && req.method === "POST") {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ body: JSON.parse(raw), xTest: req.headers["x-test"] }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tls: true }));
    },
  );
  // 2. Wrong-SAN HTTPS server
  const wrongSanSrv = https.createServer(
    { key: readFileSync(wrongSanCreds.keyPath), cert: readFileSync(wrongSanCreds.certPath) },
    (_req, res) => { res.writeHead(200); res.end("should-not-connect"); },
  );
  // 3. mTLS server requiring valid client cert signed by srvCreds.certPath
  const mtlsSrv = https.createServer(
    {
      key: readFileSync(srvCreds.keyPath),
      cert: readFileSync(srvCreds.certPath),
      ca: readFileSync(srvCreds.certPath),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ mtls: true }));
    },
  );

  for (const s of [tlsSrv, wrongSanSrv, mtlsSrv]) {
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
  }
  const port = (tlsSrv.address() as any).port;
  const wrongSanPort = (wrongSanSrv.address() as any).port;
  const mtlsPort = (mtlsSrv.address() as any).port;

  // 4. Native HTTPS BrainHostServer + fail-closed half-config
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, llmProvider: stubLlmProvider });
  await host.start();
  assert.throws(
    () => createBrainHostServer(host, "host-tok", undefined, { tlsCertFile: srvCreds.certPath }),
    /requires both tlsCertFile and tlsKeyFile/,
  );
  const hostHttpsSrv = createBrainHostServer(host, "host-tok", undefined, {
    tlsCertFile: srvCreds.certPath,
    tlsKeyFile: srvCreds.keyPath,
    persistMcpConfig: false,
  });
  hostHttpsSrv.listen(0, "127.0.0.1");
  await once(hostHttpsSrv, "listening");
  const hostHttpsPort = (hostHttpsSrv.address() as any).port;

  t.after(async () => {
    for (const s of [tlsSrv, wrongSanSrv, mtlsSrv, hostHttpsSrv]) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
    await host.stop();
    await rm(dir, { recursive: true, force: true });
  });

  // Positive: trusted CA
  const caFetch = createCaAwareFetch(srvCreds.certPath);
  const res = await caFetch(`https://127.0.0.1:${port}/health`, { redirect: "error" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, tls: true });
  // POST + case-insensitive header merge
  const echoRes = await caFetch(new Request(`https://127.0.0.1:${port}/echo`, { headers: { "X-Test": "old" } }), {
    method: "POST",
    headers: { "x-test": "new", "Content-Type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  assert.equal(echoRes.status, 200);
  assert.deepEqual(await echoRes.json(), { body: { hello: "world" }, xTest: "new" });
  // 204 & 302
  const nc = await caFetch(`https://127.0.0.1:${port}/no-content`, { redirect: "error" });
  assert.equal(nc.status, 204);
  assert.equal(nc.body, null);
  await assert.rejects(() => caFetch(`https://127.0.0.1:${port}/redirect`, { redirect: "error" }), /redirect disallowed/);
  // AbortSignal cancellation
  const abortCtrl = new AbortController();
  setTimeout(() => abortCtrl.abort(new Error("cancelled-by-test")), 40);
  await assert.rejects(() => caFetch(`https://127.0.0.1:${port}/slow`, { signal: abortCtrl.signal }), /cancelled-by-test|abort/i);

  // Negative 1: UNTRUSTED CA MUST reject!
  const rogueFetch = createCaAwareFetch(rogueCreds.certPath);
  await assert.rejects(() => rogueFetch(`https://127.0.0.1:${port}/health`), /self-signed|unable to verify|certificate/i);
  // Negative 2: WRONG SAN MUST reject even when CA matches!
  const wrongSanFetch = createCaAwareFetch(wrongSanCreds.certPath);
  await assert.rejects(() => wrongSanFetch(`https://127.0.0.1:${wrongSanPort}/health`), /IP|hostname|altname|ERR_TLS_CERT_ALTNAME_INVALID/i);
  // Negative 3: mTLS server MUST reject client without client cert, and accept valid client cert!
  await assert.rejects(() => caFetch(`https://127.0.0.1:${mtlsPort}/health`));
  const mtlsFetch = createHecatosFetch({
    caFile: srvCreds.certPath,
    clientCertFile: srvCreds.certPath,
    clientKeyFile: srvCreds.keyPath,
  });
  const mtlsRes = await mtlsFetch(`https://127.0.0.1:${mtlsPort}/health`);
  assert.equal(mtlsRes.status, 200);
  assert.deepEqual(await mtlsRes.json(), { mtls: true });

  // Positive 4: Native HTTPS BrainHostServer responds over HTTPS with private CA!
  const hostHealth = await caFetch(`https://127.0.0.1:${hostHttpsPort}/health`, {
    headers: { authorization: "Bearer host-tok" },
  });
  assert.equal(hostHealth.status, 200);
  const hostHealthJson = (await hostHealth.json()) as any;
  assert.equal(hostHealthJson.executable, true);

  // Negative 4: createEnvHecatosFetch({ includeClientCert: false }) MUST NOT leak HECATOS_BRAIN_CLIENT_CERT/KEY to mTLS server!
  const prevCa = process.env.HECATOS_BRAIN_CA_FILE;
  const prevCert = process.env.HECATOS_BRAIN_CLIENT_CERT;
  const prevKey = process.env.HECATOS_BRAIN_CLIENT_KEY;
  process.env.HECATOS_BRAIN_CA_FILE = srvCreds.certPath;
  process.env.HECATOS_BRAIN_CLIENT_CERT = srvCreds.certPath;
  process.env.HECATOS_BRAIN_CLIENT_KEY = srvCreds.keyPath;
  try {
    const noLeakFetch = createEnvHecatosFetch({ includeClientCert: false });
    await assert.rejects(() => noLeakFetch(`https://127.0.0.1:${mtlsPort}/health`));
    const withCertFetch = createEnvHecatosFetch({ includeClientCert: true });
    const okMtls = await withCertFetch(`https://127.0.0.1:${mtlsPort}/health`);
    assert.equal(okMtls.status, 200);
  } finally {
    if (prevCa === undefined) delete process.env.HECATOS_BRAIN_CA_FILE;
    else process.env.HECATOS_BRAIN_CA_FILE = prevCa;
    if (prevCert === undefined) delete process.env.HECATOS_BRAIN_CLIENT_CERT;
    else process.env.HECATOS_BRAIN_CLIENT_CERT = prevCert;
    if (prevKey === undefined) delete process.env.HECATOS_BRAIN_CLIENT_KEY;
    else process.env.HECATOS_BRAIN_CLIENT_KEY = prevKey;
  }

  // Negative 5: parseHostArgs fails closed on half-configured TLS and --gateway-only + TLS!
  assert.throws(() => parseHostArgs(["--tls-cert", srvCreds.certPath], {}), /requires both --tls-cert/);
  assert.throws(
    () => parseHostArgs(["--gateway-only", "--tls-cert", srvCreds.certPath, "--tls-key", srvCreds.keyPath], {}),
    /not supported with --gateway-only/,
  );
});

test("H-5, P0-2, P0-5, M-3: atomic replaceNodesRegistry CAS retry, bootstrapPort persistence, and ownership-safe onboarding stop", async (t) => {
  const { getSharedGatewayServices } = await import("../node-gateway.ts");
  const services = getSharedGatewayServices();
  const store = new MemoryBrainStageStore();
  const leaderHost = new ManagedBrainHost({ store, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await leaderHost.start();
  await services.onboarding.start(0);
  assert.equal(services.onboarding.isRunning(), true);

  // Follower host in the same process MUST NOT kill leaderHost's running onboarding server (P0-5)!
  const followerStore = new MemoryBrainStageStore();
  const origFollowerLead = followerStore.leadership.bind(followerStore);
  followerStore.leadership = async () => ({ ...(await origFollowerLead()), role: "follower", ready: false });
  const followerHost = new ManagedBrainHost({ store: followerStore, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await followerHost.start();
  assert.equal(services.onboarding.isRunning(), true, "follower reconcile must not stop leader's onboarding server");
  await followerHost.stop();
  assert.equal(services.onboarding.isRunning(), true, "follower stop must not stop leader's onboarding server");

  t.after(async () => {
    services.onboarding.stop();
    await leaderHost.stop();
  });

  // Atomic replaceNodesRegistry persists bootstrapPort AND retries once on version conflict (P0-2 + M-3)!
  let injectedConflict = false;
  const origReplace = store.replaceNodesRegistry.bind(store);
  store.replaceNodesRegistry = async (req, tok) => {
    if (!injectedConflict) {
      injectedConflict = true;
      await store.setBootstrapInvites(["concurrent-inv"], tok);
    }
    return origReplace(req, tok);
  };
  await mutateConfig((cfg) => {
    cfg.nodes.push({ name: "cas-node", url: "https://cas:18789", token: "tok-cas" });
    const b = ((cfg as any).bootstrap ??= {});
    b.port = 9444;
    b.invites = [...(b.invites ?? []), "my-inv"];
  });
  assert.equal(injectedConflict, true);
  const reg = await store.getNodesRegistry();
  assert.equal(reg.bootstrapPort, 9444, "bootstrapPort must replicate atomically via replaceNodesRegistry");
  assert.ok(reg.bootstrapInvites.includes("concurrent-inv") && reg.bootstrapInvites.includes("my-inv"), "CAS retry must preserve concurrent invite");
  assert.equal(getNode("cas-node")?.url, "https://cas:18789");

  // Business error thrown inside mutate(draft) must propagate immediately without retrying!
  let mutateCalls = 0;
  await assert.rejects(
    () =>
      mutateConfig(() => {
        mutateCalls++;
        throw new Error("invite revoked");
      }),
    /invite revoked/,
  );
  assert.equal(mutateCalls, 1);

  // Stopping the owning leaderHost MUST stop its owned onboarding server (H-5)!
  await leaderHost.stop();
  assert.equal(services.onboarding.isRunning(), false, "stopping owning leader must stop shared onboarding server");
});

test("M-NEW-1 (Pillar 3 & Pillar 5 Item 9): LIVE leader->follower demotion cuts keep-alive onboarding socket and fails closed without writing local nodes.json", async (t) => {
  const { getSharedGatewayServices } = await import("../node-gateway.ts");
  const { NodesRegistryReadOnlyError } = await import("../gateway/onboarding/config.ts");
  const services = getSharedGatewayServices();
  const dir = await mkdtemp(join(tmpdir(), "hecatos-demote-onboard-"));
  const localNodesPath = join(dir, "nodes.json");
  const prevNodesEnv = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = localNodesPath;

  let role: "leader" | "follower" = "leader";
  const store = new MemoryBrainStageStore();
  const origLead = store.leadership.bind(store);
  store.leadership = async () => {
    const base = await origLead();
    return role === "leader" ? base : { ...base, role: "follower", ready: false };
  };
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false });

  t.after(async () => {
    keepAliveAgent.destroy();
    services.onboarding.stop();
    await host.stop();
    if (prevNodesEnv === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesEnv;
    await rm(dir, { recursive: true, force: true });
  });

  await host.start();
  await mutateConfig((cfg) => {
    ((cfg as any).bootstrap ??= {}).invites = ["demote-inv-1"];
  });
  await services.onboarding.start(0);
  const port = services.onboarding.activePort();
  assert.ok(port && port > 0);
  assert.equal(services.onboarding.tlsInfo()?.scheme, "https");

  // Establish an active HTTPS/1.1 keep-alive connection to onboarding :port while leader.
  const healthStatus = await new Promise<number>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: "/health", method: "GET", agent: keepAliveAgent }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(healthStatus, 200);

  // Trigger LIVE leader -> follower demotion via runtime polling / reconcile() (NOT host.stop()!).
  role = "follower";
  await (host.runtime as any).checkNow();
  await (host as any).reconciliation;
  assert.equal(services.onboarding.isRunning(), false, "live demotion must stop owned onboarding server");
  assert.equal(services.onboarding.tlsInfo(), null);

  // Reusing the keep-alive agent for POST /register MUST either fail (socket closed) or return 503.
  let registerResult: { status?: number; err?: unknown } = {};
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ invite: "demote-inv-1", name: "split-node", token: "tok-split", url: "https://split:18789" });
      const req = https.request(
        {
          host: "127.0.0.1",
          port,
          path: "/register",
          method: "POST",
          agent: keepAliveAgent,
          headers: { "content-type": "application/json", "x-onboard-invite": "demote-inv-1", "content-length": Buffer.byteLength(body) },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    registerResult.status = status;
  } catch (err) {
    registerResult.err = err;
  }
  assert.ok(
    registerResult.err !== undefined || registerResult.status === 503,
    `demoted onboarding server must cut keep-alive or return 503, got ${JSON.stringify(registerResult)}`,
  );

  // Even a direct mutateConfig() call while demoted in cluster mode MUST fail closed with NodesRegistryReadOnlyError
  // and MUST NOT create/write local nodes.json!
  await assert.rejects(
    () =>
      mutateConfig((cfg) => {
        cfg.nodes.push({ name: "forbidden-local", url: "https://x:1", token: "t" });
      }),
    NodesRegistryReadOnlyError,
  );
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(localNodesPath), false, "demoted clustered host must NEVER fall back to writing local nodes.json");

  // P1-2 regression: a COLD-START Follower (never having been leader, so reconcile() never ran via onChange)
  // MUST ALSO fail closed with NodesRegistryReadOnlyError and write zero bytes to local nodes.json!
  await host.stop();
  const coldFollowerStore = new MemoryBrainStageStore();
  const origColdLead = coldFollowerStore.leadership.bind(coldFollowerStore);
  coldFollowerStore.leadership = async () => ({ ...(await origColdLead()), role: "follower", ready: false });
  const coldFollowerHost = new ManagedBrainHost({ store: coldFollowerStore, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  t.after(async () => { await coldFollowerHost.stop(); });
  await coldFollowerHost.start();
  await assert.rejects(
    () =>
      mutateConfig((cfg) => {
        cfg.nodes.push({ name: "cold-follower-forbidden", url: "https://cold:1", token: "t" });
      }),
    NodesRegistryReadOnlyError,
    "cold-start clustered follower must fail closed without writing local nodes.json",
  );
  assert.equal(existsSync(localNodesPath), false, "cold-start follower must NEVER create local nodes.json");
});


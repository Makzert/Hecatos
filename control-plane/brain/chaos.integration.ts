import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { callNode } from "../gateway/node-client.ts";
import { startEmbeddedBrain } from "./embedded-brain.ts";
import { ManagedBrainHost } from "./host.ts";
import { HttpStageStore } from "./http-stage-store.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { stageHash, type Stage } from "./stage-store.ts";

const model: Model<any> = {
  id: "chaos-model",
  name: "Chaos",
  api: "openai-completions",
  provider: "chaos",
  baseUrl: "https://invalid.local",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32000,
  maxTokens: 1000,
};

async function freePort(): Promise<number> {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const value = (socket.address() as any).port;
  await new Promise<void>((r) => socket.close(() => r()));
  return value;
}

async function until<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch {
      // Retry until deadline
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("chaos integration condition timed out");
}

async function spawnNodeAgent(binary: string, dataDir: string, token: string): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(binary, ["--host", "127.0.0.1", "--port", "0", "--state-dir", dataDir, "--token", token], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      rejectUrl(new Error(`node-agent startup timeout\n${stdout}\n${stderr}`));
    }, 10_000);
    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`node-agent exited (${code})\n${stdout}\n${stderr}`));
    });
  });
  return { child, url };
}

test("multi-process chaos: 3-replica brain-service leader SIGKILL + real node-agent SIGKILL + embedded 1-node brain-service crash recovery", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-chaos-integration-"));
  const brainBin = join(dir, process.platform === "win32" ? "brain-service.exe" : "brain-service");
  const nodeBin = join(dir, process.platform === "win32" ? "node-agent.exe" : "node-agent");
  execFileSync("go", ["build", "-o", brainBin, "./cmd/brain-service"], {
    cwd: join(import.meta.dirname, "../../brain-service"),
    stdio: "pipe",
  });
  execFileSync("go", ["build", "-o", nodeBin, "."], {
    cwd: join(import.meta.dirname, "../../node-agent"),
    stdio: "pipe",
  });

  const brainServices: ChildProcess[] = [];
  let nodeProc: { child: ChildProcess; url: string } | undefined;
  let holderPid: number | undefined;
  let host: ManagedBrainHost | undefined;
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;

  try {
    // --- Scenario 1: 3-replica Go brain-service + real node-agent + leader SIGKILL failover ---
    const nodeDataDir = join(dir, "node-db");
    nodeProc = await spawnNodeAgent(nodeBin, nodeDataDir, "chaos-node-tok");
    const nodesFile = join(dir, "nodes.json");
    writeFileSync(
      nodesFile,
      JSON.stringify({
        nodes: [
          {
            name: "chaos-node",
            url: nodeProc.url,
            token: "chaos-node-tok",
            allowInsecureHttp: true,
            transport: "legacy-http",
          },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesFile;
    process.env.HECATOS_MANAGED_BRAIN = "1";

    const clusterId = randomUUID();
    const peers = [];
    for (let i = 0; i < 3; i++) {
      peers.push({
        id: `replica-${i}`,
        raftAddress: `127.0.0.1:${await freePort()}`,
        httpUrl: `http://127.0.0.1:${await freePort()}`,
      });
    }
    for (let i = 0; i < 3; i++) {
      writeFileSync(
        join(dir, `brain-${i}.json`),
        JSON.stringify({
          clusterId,
          replicaId: peers[i].id,
          dataDir: join(dir, `brain-state-${i}`),
          raftAddress: peers[i].raftAddress,
          httpAddress: new URL(peers[i].httpUrl).host,
          peers,
          bootstrap: i === 0,
          startupMode: i === 0 ? "bootstrap" : "join",
        }),
      );
      const brainChild = spawn(brainBin, ["-config", join(dir, `brain-${i}.json`)], {
        env: { ...process.env, HECATOS_BRAIN_TOKEN: "chaos-brain-tok" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      brainChild.stderr?.on("data", () => {});
      brainServices.push(brainChild);
    }

    const stores = peers.map(
      (p) => new HttpStageStore({ baseUrl: p.httpUrl, bearerToken: "chaos-brain-tok", timeoutMs: 2000 }),
    );
    const findLeader = (excludeIndex = -1) =>
      until(async () => {
        const checks = await Promise.allSettled(
          stores.map(async (store, index) => {
            if (index === excludeIndex) throw new Error("excluded");
            return { store, index, info: await store.leadership() };
          }),
        );
        for (const r of checks) {
          if (r.status === "fulfilled" && r.value.info.role === "leader" && r.value.info.ready === true) {
            return r.value;
          }
        }
        return undefined;
      });

    const firstLeader = await findLeader();
    let llmTurns = 0;
    const makeProvider = () =>
      createStubLlmProvider([model], () => {
        llmTurns++;
        const turn = llmTurns;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg: AssistantMessage =
            turn === 1
              ? {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: "call-chaos-1",
                      name: "node_exec",
                      arguments: { node: "chaos-node", command: "echo chaos-ok-1" },
                    },
                  ],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "toolUse",
                  timestamp: Date.now(),
                }
              : {
                  role: "assistant",
                  content: [{ type: "text", text: `turn-${turn}-complete` }],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: "stop",
                  timestamp: Date.now(),
                };
          stream.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
        });
        return stream;
      });

    host = new ManagedBrainHost({
      store: firstLeader.store,
      cwd: dir,
      agentDir: dir,
      llmProvider: makeProvider(),
    });
    await host.start();
    const sessionId = await host.createSession({ model, tools: ["node_exec", "node_status"] });
    await host.admit(sessionId, "run command", "op-1", Date.now());
    await until(async () => {
      const hist = await firstLeader.store.readHistory(sessionId, "main");
      return hist.entries.length >= 4 ? hist : undefined;
    });
    await until(async () => (!host!.sessions.get(sessionId)?.session.isStreaming ? true : undefined));

    // SIGKILL leader brain-service + stop old host, elect new leader, verify hot takeover & continuity
    brainServices[firstLeader.index].kill("SIGKILL");
    await host.stop();
    host = undefined;

    const newLeader = await findLeader(firstLeader.index);
    host = new ManagedBrainHost({
      store: newLeader.store,
      cwd: dir,
      agentDir: dir,
      llmProvider: makeProvider(),
    });
    await host.start();
    const afterTakeover = await newLeader.store.readHistory(sessionId, "main");
    assert.equal(afterTakeover.entries.length, 4);
    await host.admit(sessionId, "after failover", "op-2", Date.now());
    await until(async () => {
      const hist = await newLeader.store.readHistory(sessionId, "main");
      return hist.entries.length >= 6 ? hist : undefined;
    });
    await host.stop();
    host = undefined;

    // --- Scenario 2: Real node-agent SIGKILL mid-background job + restart + reconcile ---
    delete process.env.HECATOS_MANAGED_BRAIN;
    const nodeCfg = {
      name: "chaos-node",
      url: nodeProc.url,
      token: "chaos-node-tok",
      allowInsecureHttp: true,
      transport: "legacy-http" as const,
    };
    const headBefore = await callNode(nodeCfg, "/command/head", { streamId: "node:chaos-node" });
    const crashSeq = Number(headBefore.nextSeq);
    const crashCmdId = `crash-cmd-${randomUUID()}`;
    await callNode(nodeCfg, "/bg/start", {
      commandId: crashCmdId,
      commandSessionId: "chaos-manual",
      streamId: "node:chaos-node",
      commandSeq: crashSeq,
      command: "sleep 30",
    });

    // SIGKILL node-agent while background job is running, then restart on same SQLite DB
    nodeProc.child.kill("SIGKILL");
    await new Promise<void>((r) => nodeProc!.child.once("exit", () => r()));
    nodeProc = await spawnNodeAgent(nodeBin, nodeDataDir, "chaos-node-tok");
    const restartedCfg = { ...nodeCfg, url: nodeProc.url };

    const blockedHead = await callNode(restartedCfg, "/command/head", { streamId: "node:chaos-node" });
    assert.equal(blockedHead.blockedBy?.commandId, crashCmdId);
    assert.equal(blockedHead.blockedBy?.status, "unknown");

    await callNode(restartedCfg, "/command/reconcile", {
      commandId: crashCmdId,
      expectedStatus: "unknown",
      reconcileStatus: "canceled",
      reason: "chaos-test-recovery",
    });
    const unblockedHead = await callNode(restartedCfg, "/command/head", { streamId: "node:chaos-node" });
    assert.equal(unblockedHead.blockedBy, undefined);

    // --- Scenario 3: Embedded 1-node Go brain-service SIGKILL + restart recovery ---
    const localDir = join(dir, "embedded-brain-chaos");
    const firstEmbedded = await startEmbeddedBrain({ stateDir: localDir, binaryPath: brainBin });
    holderPid = firstEmbedded.pid;
    try {
      const l1 = await firstEmbedded.store.leadership();
      const act1 = await firstEmbedded.store.bindHost({
        clusterId: l1.clusterId,
        replicaId: l1.replicaId,
        hostInstanceId: "holder-1",
        leadershipIndex: l1.index,
        term: l1.term,
        bindNonce: randomUUID(),
      });
      await firstEmbedded.store.createSession("s-chaos", { cwd: "/tmp" }, act1.ownerToken!);

      // SIGKILL the embedded brain-service process directly (abrupt crash without retireHost)
      assert.ok(firstEmbedded.pid !== undefined, "embedded brain must have a child PID");
      process.kill(firstEmbedded.pid, "SIGKILL");
      await firstEmbedded.close();
      holderPid = undefined;
    } catch (error) {
      await firstEmbedded.close().catch(() => {});
      throw error;
    }

    // Restart embedded 1-node brain-service on the same stateDir (new ephemeral ports)
    const recovered = await startEmbeddedBrain({ stateDir: localDir, binaryPath: brainBin });
    try {
      const l = await recovered.store.leadership();
      assert.equal(l.role, "leader");
      assert.equal(l.ready, true);
      const act = await recovered.store.bindHost({
        clusterId: l.clusterId,
        replicaId: l.replicaId,
        hostInstanceId: "holder-2",
        leadershipIndex: l.index,
        term: l.term,
        bindNonce: randomUUID(),
      });
      const sessions = await recovered.store.listSessions();
      assert.ok(sessions.some((s) => s.sessionId === "s-chaos"));
      const unsigned: Omit<Stage, "contentHash"> = {
        schemaVersion: 1,
        stageId: "st-after-crash",
        sessionId: "s-chaos",
        branchId: "main",
        kind: "user_message",
        payload: { text: "recovered" },
        historyDelta: { role: "user", content: "recovered", timestamp: Date.now() },
      };
      await recovered.store.commit({ ...unsigned, contentHash: stageHash(unsigned) }, 0, act.ownerToken!);
      const hist = await recovered.store.readHistory("s-chaos", "main");
      assert.equal(hist.entries.length, 1);
    } finally {
      await recovered.close();
    }
  } finally {
    if (host) await host.stop().catch(() => {});
    const awaitExit = (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      child.kill("SIGKILL");
      return Promise.race([
        once(child, "exit").then(() => undefined),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    };
    await Promise.all([
      ...brainServices.map(awaitExit),
      ...(nodeProc ? [awaitExit(nodeProc.child)] : []),
    ]);
    if (holderPid !== undefined) {
      try {
        process.kill(holderPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    rmSync(dir, { recursive: true, force: true });
  }
});

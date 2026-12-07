import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { StageCoordinator } from "./stage-coordinator.ts";
import {
  isNodeEffectPath,
  JOURNALED_MUTATION_PATHS,
  READONLY_OBSERVATION_PATHS,
  RECONCILE_PROBE_PATHS,
  registerSessionExecution,
  setTestStageCoordinator,
  unregisterSessionExecution,
  withToolStageContext,
} from "./managed-runtime.ts";
import { MemoryStageStore, StageCommitUnavailableError, type StageStore } from "./stage-store.ts";
import { callNode, callNodeHostReconcileProbe, callNodeSerialized } from "../gateway/node-client.ts";
import { isReadonlyObservationRequest } from "../subagents/managed-reconcile.ts";

async function endpoint(): Promise<{ url: string; requests(): number; close(): Promise<void> }> {
  let count = 0;
  const server = createServer((request, response) => {
    count++;
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("unexpected listener address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests: () => count,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test("Node effect waits for its committed request stage before HTTP", async () => {
  const node = await endpoint();
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  let release: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const store: StageStore = {
    commit: async (stage, head, owner) => { await waiting; return backend.commit(stage, head, owner); },
    get: (id, owner) => backend.get(id, owner),
    readHistory: (session, branch) => backend.readHistory(session, branch),
    readStages: (session, branch) => backend.readStages(session, branch),
    readQueue: (session, branch) => backend.readQueue(session, branch),
  };
  setTestStageCoordinator(new StageCoordinator(store, "owner-1"));
  try {
    const request = withToolStageContext("session-1", "tool-1", () =>
      callNode({ name: "test", url: node.url, token: "test" }, "/write", { path: "/tmp/a", content: "x" }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(node.requests(), 0);
    release!();
    await request;
    assert.equal(node.requests(), 1);
    const committed = (await backend.readStages("session-1", "main"))[0].stage;
    assert.equal(committed.kind, "node_request");
    assert.deepEqual(committed.payload, {
      toolCallId: "tool-1", node: "test", targetUrl: node.url,
      pathname: "/write", method: "POST",
      serializedBody: '{"path":"/tmp/a","content":"x"}',
    });
  } finally { setTestStageCoordinator(undefined); await node.close(); }
});

test("a tool cannot turn an unresolved commit into an ordinary tool result", async () => {
  const node = await endpoint();
  const store: StageStore = {
    commit: async () => { throw new Error("timeout"); },
    get: async () => undefined,
    readHistory: async () => ({ head: 0, entries: [] }),
    readStages: async () => [],
    readQueue: async () => new MemoryStageStore().readQueue("session-1", "main"),
  };
  setTestStageCoordinator(new StageCoordinator(store, "owner-1"));
  try {
    await assert.rejects(withToolStageContext("session-1", "tool-1", async () => {
      try {
        await callNode({ name: "test", url: node.url, token: "test" }, "/write", { path: "/tmp/a", content: "x" });
      } catch { return { isError: true }; }
    }), StageCommitUnavailableError);
    assert.equal(node.requests(), 0);
    await callNode({ name: "test", url: node.url, token: "test" }, "/bg/status", {});
    assert.equal(node.requests(), 1);
  } finally { setTestStageCoordinator(undefined); await node.close(); }
});

test("C4: confirmedRecovery mutation invokes assertDispatchReady() before fetch and aborts if leadership is lost", async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/health") {
      response.end(JSON.stringify({
        journalEpoch: "ep-1",
        capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1"],
      }));
      return;
    }
    response.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("unexpected listener address");
  const nodeUrl = `http://127.0.0.1:${address.port}`;

  const backend = new MemoryStageStore();
  backend.setOwner("session-c4", "owner-1");
  setTestStageCoordinator(new StageCoordinator(backend, "owner-1"));

  let dispatchChecks = 0;
  let liveReady = false;
  let outcomeUnknownCalls = 0;
  registerSessionExecution("session-c4", {
    recovering: true,
    assertReady() {
      // Simulates unexpired local validityMs=3000 cache while live consensus is lost.
    },
    async assertDispatchReady() {
      dispatchChecks++;
      if (!liveReady) {
        throw new StageCommitUnavailableError("leadership", new Error("live consensus lost"));
      }
    },
    onOutcomeUnknown() {
      outcomeUnknownCalls++;
    },
  });

  try {
    // 1. Leadership lost -> confirmedRecovery mutation invokes assertDispatchReady() and aborts before /write fetch.
    await assert.rejects(
      withToolStageContext("session-c4", "recover-call-1", () =>
        callNodeSerialized(
          { name: "test-c4", url: nodeUrl, token: "test" },
          "/write",
          '{"commandId":"orig-1","commandSeq":1}',
          5_000,
          { confirmedRecovery: true, operationRef: "orig-ref-1", journalEpoch: "ep-1" },
        ),
      ),
      (err: unknown) =>
        err instanceof StageCommitUnavailableError
        && /live consensus lost/.test(String((err.cause as Error | undefined)?.message)),
    );
    assert.equal(dispatchChecks, 1, "confirmedRecovery mutation must invoke assertDispatchReady() before fetch");
    assert.equal(paths.filter((p) => p === "/write").length, 0, "must abort before HTTP /write when assertDispatchReady() rejects");
    assert.equal(outcomeUnknownCalls, 0, "pre-dispatch leadership loss must not mark node outcome unknown");

    // 2. Observation path with confirmedRecovery does NOT invoke assertDispatchReady().
    const obsRes = await withToolStageContext("session-c4", "observe-call-2", () =>
      callNodeSerialized(
        { name: "test-c4", url: nodeUrl, token: "test" },
        "/command/status",
        '{"commandId":"orig-1"}',
        5_000,
        { confirmedRecovery: true, operationRef: "orig-ref-1", journalEpoch: "ep-1" },
      ),
    );
    assert.deepEqual(obsRes, { ok: true });
    assert.equal(dispatchChecks, 1, "observation requests must not call assertDispatchReady()");

    // 3. When live assertDispatchReady() succeeds, confirmedRecovery /write proceeds to fetch.
    liveReady = true;
    const writeRes = await withToolStageContext("session-c4", "recover-call-3", () =>
      callNodeSerialized(
        { name: "test-c4", url: nodeUrl, token: "test" },
        "/write",
        '{"commandId":"orig-1","commandSeq":1}',
        5_000,
        { confirmedRecovery: true, operationRef: "orig-ref-1", journalEpoch: "ep-1" },
      ),
    );
    assert.deepEqual(writeRes, { ok: true });
    assert.equal(dispatchChecks, 2, "confirmedRecovery mutation must invoke assertDispatchReady() on dispatch");
    assert.equal(paths.filter((p) => p === "/write").length, 1);

    // 4. Normal (non-confirmedRecovery) mutation uses commitNodeRequest + synchronous assertManagedExecution (not assertDispatchReady).
    const normalRes = await withToolStageContext("session-c4", "normal-call-4", () =>
      callNode({ name: "test-c4", url: nodeUrl, token: "test" }, "/write", { commandId: "norm-4", commandSeq: 2 }),
    );
    assert.deepEqual(normalRes, { ok: true });
    assert.equal(dispatchChecks, 2, "normal mutation after commitNodeRequest keeps synchronous assertManagedExecution");
    assert.equal(paths.filter((p) => p === "/write").length, 2);
  } finally {
    unregisterSessionExecution("session-c4");
    setTestStageCoordinator(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Cut 4: dual positive allowlists journal exactly the 16 mutations, skip /transfer/upload/part & /bg/read, and fail closed on unknown/mutating paths", async () => {
  const node = await endpoint();
  const backend = new MemoryStageStore();
  backend.setOwner("session-allow", "owner-1");
  setTestStageCoordinator(new StageCoordinator(backend, "owner-1"));
  const cfg = { name: "allow-node", url: node.url, token: "test" };
  try {
    assert.equal(JOURNALED_MUTATION_PATHS.size, 16);
    // /transfer/upload/part, /transfer/upload/abort, /transfer/download/*, /media/ticket, and /bg/read must NOT commit node_request stages
    for (const skipped of ["/transfer/upload/part", "/transfer/upload/abort", "/transfer/download/start", "/transfer/download/chunk", "/transfer/download/close", "/media/ticket", "/bg/read"]) {
      assert.equal(isNodeEffectPath(skipped), false, `${skipped} should not be a journaled effect path`);
      await withToolStageContext("session-allow", `skip-${skipped}`, () => callNode(cfg, skipped, { ok: true }));
    }
    assert.equal((await backend.readStages("session-allow", "main")).length, 0);

    // Every one of the 16 JOURNALED_MUTATION_PATHS commits a node_request stage
    for (const mutPath of JOURNALED_MUTATION_PATHS) {
      assert.equal(isNodeEffectPath(mutPath), true, `${mutPath} must be a journaled effect path`);
      await withToolStageContext("session-allow", `mut-${mutPath}`, () => callNode(cfg, mutPath, { ok: true }));
    }
    const committedPaths = (await backend.readStages("session-allow", "main")).map((s) => (s.stage.payload as any).pathname);
    assert.deepEqual(new Set(committedPaths), JOURNALED_MUTATION_PATHS);

    // Fail-closed checks in isReadonlyObservationRequest and callNodeHostReconcileProbe
    for (const unsafe of ["/bg/kill", "/uninstall", "/exec", "/bg/write", "/transfer/upload/part", "/transfer/upload/start", "/unknown/path"]) {
      assert.equal(isReadonlyObservationRequest({ pathname: unsafe }, {}), false, `${unsafe} must fail closed`);
      assert.equal(RECONCILE_PROBE_PATHS.has(unsafe), false, `${unsafe} must not be in RECONCILE_PROBE_PATHS`);
      assert.throws(() => callNodeHostReconcileProbe(cfg, unsafe, {}), /only allows observation or cancel paths/);
    }
    // Positive readonly paths pass (unless carrying commandSeq)
    for (const ro of READONLY_OBSERVATION_PATHS) {
      assert.equal(isReadonlyObservationRequest({ pathname: ro }, {}), true, `${ro} should be allowed as readonly`);
      assert.equal(isReadonlyObservationRequest({ pathname: ro }, { commandSeq: 1 }), false, `${ro} with commandSeq must fail closed`);
    }
    // /job/cancel is allowed in callNodeHostReconcileProbe but NOT in isReadonlyObservationRequest
    assert.equal(isReadonlyObservationRequest({ pathname: "/job/cancel" }, {}), false);
    assert.equal(RECONCILE_PROBE_PATHS.has("/job/cancel"), true);
    await callNodeHostReconcileProbe(cfg, "/job/cancel", { jobId: "j1" });
  } finally {
    setTestStageCoordinator(undefined);
    await node.close();
  }
});

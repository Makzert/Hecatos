import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandLanes } from "../gateway/command-lanes.ts";
import { createExecution } from "../gateway/execution.ts";
import { sleep } from "../gateway/execution-policy.ts";
import { callNode, callNodeBestEffortCancel, callNodeHostReconcileProbe, withNodeRequestSignal } from "../gateway/node-client.ts";
import { withNodeVerification } from "../gateway/node-verification.ts";
import { boundedToolResult, rememberNodeResult, withNodeResultContext } from "../gateway/result-envelope.ts";
import { getNode } from "../gateway/nodes-config.ts";
import { createWatchers } from "../gateway/watchers/index.ts";
import {
  clearWatcherRuntimeForTest,
  deactivateManagedGatewaySession,
  getSharedGatewayServices,
  hasActiveGatewayActivityForSession,
  purgeSettledGatewaySession,
} from "../node-gateway.ts";
import { createHecatosToolContext } from "../runtime/tool-contract.ts";
import { randomSubagentSessionId } from "./types.ts";

test("managed gateway session teardown isolates subagent-<32hex> sessions from parent sessions", async () => {
  const parentId = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
  const subId = randomSubagentSessionId();
  const nodeCfg = { name: "n", url: "http://127.0.0.1:1", token: "tok" };
  try {
    const bg = getSharedGatewayServices().watchers.bg;
    bg.register(nodeCfg, { commandId: "cmd-p", commandSessionId: parentId, executionStreamId: "node:n", commandSeq: 1 }, { bgId: "bg-parent", status: "running" }, "sleep 10", undefined, false);
    bg.register(nodeCfg, { commandId: "cmd-s", commandSessionId: subId, executionStreamId: `node:n:session:${subId}`, commandSeq: 1 }, { bgId: "bg-sub", status: "running" }, "sleep 1", undefined, false);
    assert.equal(hasActiveGatewayActivityForSession(parentId), true);
    assert.equal(hasActiveGatewayActivityForSession(subId), true);

    deactivateManagedGatewaySession(subId);
    assert.equal(hasActiveGatewayActivityForSession(subId), false);
    assert.equal(hasActiveGatewayActivityForSession(parentId), true);
  } finally {
    purgeSettledGatewaySession(subId);
    purgeSettledGatewaySession(parentId);
    clearWatcherRuntimeForTest();
  }
});

test("cross-session readonly node_bg(read) works from subagent session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-gw-bgread-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  const subagentId = randomSubagentSessionId();

  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [{ name: "n-bg", url: "http://127.0.0.1:19201", token: "tok" }],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;

    t.mock.method(globalThis, "fetch", async (input: any) => {
      const url = new URL(String(input));
      if (url.pathname === "/bg/read") {
        return new Response(
          JSON.stringify({
            bgId: "bg-auto-1",
            status: "done",
            finalizing: false,
            cursor: 42,
            gap: false,
            output: "service healthy\n",
            retention: "manual",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    const commands = createCommandLanes();
    const watchers = createWatchers({ getNode, callNode });
    const execution = createExecution(commands, watchers);

    const subCtx = createHecatosToolContext({
      sessionId: subagentId,
      hasUI: false,
    });
    const readRes: any = await execution.node_bg("tc-read", { node: "n-bg", action: "read", bgId: "bg-auto-1" }, undefined, undefined, subCtx);
    assert.equal(readRes.isError, false);
    assert.match(readRes.content[0].text, /service healthy/);
  } finally {
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("subagent node_exec runs synchronously, cancels remote job on timeout/abort even when caller signal is aborted, and leaves zero bg-watchers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-gw-subexec-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(
      nodesPath,
      JSON.stringify({
        nodes: [{ name: "n-exec", url: "http://127.0.0.1:19202", token: "tok" }],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesPath;
    const cfg = getNode("n-exec")!;

    let mode: "fast" | "slow" = "fast";
    const cancelPayloads: any[] = [];
    let seq = 1;

    t.mock.method(globalThis, "fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            journalEpoch: "ep-exec",
            capabilities: ["command-journal-v1", "journal-epoch-v1", "persistent-results-v1"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/command/head") {
        return new Response(JSON.stringify({ nextSeq: seq, lastSeq: seq - 1, journalEpoch: "ep-exec" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/bg/start") {
        seq = Number(body.commandSeq) + 1;
        return new Response(
          JSON.stringify({
            bgId: mode === "fast" ? "bg-fast-1" : "bg-slow-2",
            osPid: 4321,
            status: "running",
            commandId: body.commandId,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/bg/status") {
        if (mode === "fast") {
          return new Response(
            JSON.stringify({
              bgId: body.bgId,
              status: "done",
              exitCode: 0,
              stdout: "fast-subagent-ok\n",
              stderr: "",
              runningMs: 12,
              osPid: 4321,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            bgId: body.bgId,
            status: "running",
            exitCode: null,
            stdout: "still working...",
            stderr: "",
            runningMs: 100,
            osPid: 4321,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/job/cancel") {
        // Verify signal passed to /job/cancel is NOT already aborted!
        assert.equal(init?.signal?.aborted ?? false, false);
        cancelPayloads.push(body);
        return new Response(JSON.stringify({ status: "canceled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    // Verify callNodeBestEffortCancel exits already-aborted withNodeRequestSignal
    const preAborted = new AbortController();
    preAborted.abort(new Error("caller timed out"));
    await withNodeRequestSignal(preAborted.signal, async () => {
      const res = await callNodeBestEffortCancel(cfg, { jobId: "bg-direct", commandId: "cmd-direct" }, 2_000);
      assert.equal(res.status, "canceled");
    });
    assert.equal(cancelPayloads.length, 1);

    const commands = createCommandLanes();
    const watchers = createWatchers({ getNode, callNode });
    const execution = createExecution(commands, watchers);

    const subSessionId = randomSubagentSessionId();
    const subCtx = createHecatosToolContext({
      sessionId: subSessionId,
      hasUI: false,
    });

    // Case A: Fast synchronous finish -> backgrounded: false, zero watcher records
    const fastRes: any = await execution.node_exec(
      "tc-fast",
      { node: "n-exec", command: "echo fast-subagent-ok", timeout: 5_000 },
      undefined,
      undefined,
      subCtx,
    );
    assert.equal(fastRes.isError, false);
    assert.match(fastRes.content[0].text, /fast-subagent-ok/);
    assert.equal(fastRes.details.backgrounded, false);
    assert.equal(watchers.bg.get("n-exec", "bg-fast-1"), undefined);

    // Case B: Slow command aborted via _signal -> sends /job/cancel, returns status="canceled", backgrounded=false, zero watchers!
    mode = "slow";
    const execAbort = new AbortController();
    setTimeout(() => execAbort.abort(new Error("subagent budget expired")), 40);

    const slowRes: any = await execution.node_exec(
      "tc-slow",
      { node: "n-exec", command: "sleep 60", timeout: 10_000, waitTimeoutMs: 10_000 },
      execAbort.signal,
      undefined,
      subCtx,
    );
    assert.equal(slowRes.isError, true);
    assert.equal(slowRes.details.status, "canceled");
    assert.equal(slowRes.details.canceled, true);
    assert.equal(slowRes.details.backgrounded, false);
    assert.equal(watchers.bg.get("n-exec", "bg-slow-2"), undefined);
    assert.ok(cancelPayloads.some((p) => p.jobId === "bg-slow-2"));

    watchers.reset();
  } finally {
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

test("recoverBgWatchers purges leftover in-memory subagent-* and mcp:* watcher records while preserving parent records", () => {
  const staleSubId = randomSubagentSessionId();
  const cfg = { name: "n1", url: "http://127.0.0.1:19203", token: "tok" };
  const watchers = createWatchers({
    getNode: () => undefined,
    callNode: async () => ({}),
  });

  watchers.bg.register(
    cfg,
    { commandId: "cmd-sub", commandSessionId: staleSubId, executionStreamId: "node:n1", commandSeq: 1 },
    { bgId: "bg-stale-sub", status: "running" },
    "pytest",
    undefined,
    false,
  );
  watchers.bg.register(
    cfg,
    { commandId: "cmd-mcp", commandSessionId: "mcp:sess-1", executionStreamId: "node:n1", commandSeq: 2 },
    { bgId: "bg-stale-mcp", status: "running" },
    "sleep 10",
    undefined,
    false,
  );
  watchers.bg.register(
    cfg,
    { commandId: "cmd-parent", commandSessionId: "parent-uuid-1234", executionStreamId: "node:n1", commandSeq: 3 },
    { bgId: "bg-keep-parent", status: "running" },
    "make build",
    undefined,
    false,
  );

  watchers.bg.recover();

  assert.equal(watchers.bg.get("n1", "bg-stale-sub"), undefined);
  assert.equal(watchers.bg.get("n1", "bg-stale-mcp"), undefined);
  assert.notEqual(watchers.bg.get("n1", "bg-keep-parent"), undefined);

  watchers.reset();
});

test("sleep(ms, signal) resolves early on abort without leaking timers", async () => {
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 15);
  await sleep(10_000, ac.signal);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `expected early abort resolution, took ${elapsed}ms`);
});

test("bg clearSession clears in-memory records, and cancel/reconcile probes exit NodeResult & NodeVerification ALS", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-gw-noop-als-"));
  const oldNodesCfg = process.env.PI_NODES_CONFIG;
  try {
    const nodesPath = join(dir, "nodes.json");
    await writeFile(nodesPath, JSON.stringify({ nodes: [{ name: "n-als", url: "http://127.0.0.1:19209", token: "tok" }] }));
    process.env.PI_NODES_CONFIG = nodesPath;
    const cfg = getNode("n-als")!;

    const watchers = createWatchers({ getNode, callNode });
    const unusedSubId = randomSubagentSessionId();
    watchers.bg.clearSession(unusedSubId);

    // ALS isolation: callNodeBestEffortCancel & callNodeHostReconcileProbe must NOT trip NodeVerification
    // (/job/cancel is not in NODE_VERIFICATION_PATHS) and must NOT clear caller's NodeResult!
    t.mock.method(globalThis, "fetch", async (input: any) => {
      const url = new URL(String(input));
      if (url.pathname === "/job/cancel") {
        return new Response(JSON.stringify({ status: "canceled" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/command/status") {
        return new Response(JSON.stringify({ status: "succeeded", resultRef: { id: "probe-ref-must-not-leak" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected path: ${url.pathname}`);
    });

    await withNodeResultContext(async () => {
      rememberNodeResult("parent-node", { resultRef: { id: "caller-preserved-ref" } });
      await withNodeVerification({ kind: "operation", ref: "op-verify-1", nodeName: "other-node" }, async () => {
        await callNodeBestEffortCancel(cfg, { commandId: "c1" }, 2_000);
        await callNodeHostReconcileProbe(cfg, "/command/status", { commandId: "c1" }, 2_000);
      });
      const env = boundedToolResult("ok", { node: "parent-node" });
      assert.deepEqual((env.details as any).resultRef, { node: "parent-node", id: "caller-preserved-ref" });
    });

    watchers.reset();
  } finally {
    if (oldNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldNodesCfg;
    await rm(dir, { recursive: true, force: true });
  }
});

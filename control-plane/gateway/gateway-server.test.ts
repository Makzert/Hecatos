import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ManagedBrainHost, parseHostArgs } from "../brain/host.ts";
import { createBrainHostServer } from "../brain/host-server.ts";
import { MemoryBrainStageStore } from "../brain/memory-brain-store.ts";
import { createGatewayServer } from "./gateway-server.ts";
import { isHostAllowedForRequest } from "./http-routes.ts";
import { McpToggleController, resolveInitialMcpEnabled } from "./mcp-config.ts";
import { createGatewayServices } from "./runtime.ts";

test("parseHostArgs supports --gateway-only, --local, --mcp/--no-mcp, and rejects conflicts", () => {
  const gw = parseHostArgs(["--gateway-only", "--port", "9100", "--bind", "0.0.0.0", "--no-mcp"], {});
  assert.equal(gw.gatewayOnly, true);
  assert.equal(gw.localMode, false);
  assert.equal(gw.port, 9100);
  assert.equal(gw.bind, "0.0.0.0");
  assert.equal(gw.mcpEnabled, false);

  const local = parseHostArgs(["--local", "--mcp"], {});
  assert.equal(local.localMode, true);
  assert.equal(local.mcpEnabled, true);

  assert.throws(() => parseHostArgs(["--gateway-only", "--local"], {}), /Cannot combine/);
  assert.throws(() => parseHostArgs(["--mcp", "--no-mcp"], {}), /Cannot combine/);
  assert.throws(() => parseHostArgs(["--port", "70000"], {}), /Invalid --port/);
  assert.throws(() => parseHostArgs(["--gateway-only", "--port"], {}), /Missing value for --port/);
  assert.throws(() => parseHostArgs(["--gateway-only", "--bind", "--no-mcp"], {}), /Invalid value for --bind/);
  assert.throws(() => parseHostArgs(["--gateway-only", "--bind", "[]"], {}), /Invalid value for --bind/);
  assert.throws(() => parseHostArgs(["--gateway-only", "--token", ""], {}), /Invalid value for --token/);
});

test("isHostAllowedForRequest blocks DNS rebinding and userinfo Host even when corsOrigin is localhost (R2 P2-4/P3-1)", () => {
  const mkReq = (host: string) =>
    ({ headers: { host }, socket: { localAddress: "127.0.0.1" } }) as any;
  assert.equal(isHostAllowedForRequest(mkReq("127.0.0.1:9080"), { hasBearerToken: false, configuredOrigin: "http://localhost:5173" }), true);
  assert.equal(isHostAllowedForRequest(mkReq("rebind.evil.example:9080"), { hasBearerToken: false, configuredOrigin: "http://localhost:5173" }), false);
  assert.equal(isHostAllowedForRequest(mkReq("evil.com@127.0.0.1:9080"), { hasBearerToken: false }), false);
  assert.equal(isHostAllowedForRequest(mkReq("rebind.evil.example:9080"), { hasBearerToken: true }), true);
});

test("resolveInitialMcpEnabled honors explicit > env > mode/config defaults", () => {
  assert.equal(resolveInitialMcpEnabled({ mode: "gateway-only", config: { nodes: [] } }), true);
  assert.equal(resolveInitialMcpEnabled({ mode: "full", config: { nodes: [] } }), false);
  assert.equal(resolveInitialMcpEnabled({ mode: "full", config: { nodes: [], mcp: { enabled: true } } }), true);
  assert.equal(resolveInitialMcpEnabled({ mode: "full", envValue: "1", config: { nodes: [], mcp: { enabled: false } } }), true);
  assert.equal(resolveInitialMcpEnabled({ mode: "gateway-only", envValue: "0", config: { nodes: [] } }), false);
  assert.equal(resolveInitialMcpEnabled({ mode: "full", explicit: true, envValue: "0", config: { nodes: [] } }), true);
});

test("createGatewayServer (--gateway-only) serves MCP + hot toggle with persistence and blocks Brain endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-gw-server-test-"));
  const nodesFile = join(dir, "nodes.json");
  writeFileSync(nodesFile, JSON.stringify({ nodes: [] }));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = nodesFile;

  const services = createGatewayServices();
  const gw = createGatewayServer({
    services,
    bearerToken: "gw-secret",
    allowLocalResources: true,
    persistMcpConfig: true,
  });
  await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
  const { port } = gw.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const auth = { authorization: "Bearer gw-secret" };

  try {
    // Auth required
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // Health reports gateway-only mode and MCP enabled by default
    const health = await fetch(`${baseUrl}/health`, { headers: auth }).then((r) => r.json() as any);
    assert.equal(health.ok, true);
    assert.equal(health.mode, "gateway-only");
    assert.equal(health.mcp.enabled, true);

    // Brain endpoints return 503 gateway_only_mode
    const sessionsRes = await fetch(`${baseUrl}/sessions`, { headers: auth });
    assert.equal(sessionsRes.status, 503);
    assert.equal(((await sessionsRes.json()) as any).error, "gateway_only_mode");

    const modelsRes = await fetch(`${baseUrl}/models`, { headers: auth });
    assert.equal(modelsRes.status, 503);

    // MCP initialize succeeds and creates an active session
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid);

    const statusOn = await fetch(`${baseUrl}/mcp/status`, { headers: auth }).then((r) => r.json() as any);
    assert.equal(statusOn.enabled, true);
    assert.equal(statusOn.activeSessions, 1);
    assert.ok(statusOn.tools.includes("node_upload"));

    // Hot toggle OFF closes active sessions, persists to nodes.json, and rejects /mcp with 503
    const toggleOff = await fetch(`${baseUrl}/mcp/toggle`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleOff.status, 200);
    const offBody = (await toggleOff.json()) as any;
    assert.equal(offBody.enabled, false);
    assert.equal(offBody.activeSessions, 0);
    assert.equal(JSON.parse(readFileSync(nodesFile, "utf8")).mcp.enabled, false);

    const disabledMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(disabledMcp.status, 503);
    assert.equal(((await disabledMcp.json()) as any).error, "mcp_disabled");

    // Hot toggle ON restores /mcp immediately with zero restart, and old session is gone (404)
    const toggleOn = await fetch(`${baseUrl}/mcp/toggle`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(toggleOn.status, 200);
    assert.equal(JSON.parse(readFileSync(nodesFile, "utf8")).mcp.enabled, true);

    const staleSession = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    assert.equal(staleSession.status, 404);

    const freshPing = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });
    assert.equal(freshPing.status, 200);
  } finally {
    await gw.close();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BrainHostServer (full mode) supports MCP hot toggle and follower-to-leader MCP forwarding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-full-mcp-test-"));
  const nodesFile = join(dir, "nodes.json");
  writeFileSync(nodesFile, JSON.stringify({ nodes: [] }));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = nodesFile;

  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, agentDir: dir, allowLocalResources: false });
  await host.start();
  const leaderServer = createBrainHostServer(host, "host-tok", undefined, {
    persistMcpConfig: false,
  });
  await new Promise<void>((r) => leaderServer.listen(0, "127.0.0.1", r));
  const leaderPort = (leaderServer.address() as AddressInfo).port;
  const leaderUrl = `http://127.0.0.1:${leaderPort}`;

  // Simulated follower pointing to leaderUrl
  const fakeFollowerHost = {
    options: { allowLocalResources: false, peerHosts: {} },
    runtime: {
      executable: false,
      activationId: undefined,
      leadership: { role: "follower", leaderHostUrl: leaderUrl },
      onChange: () => () => {},
    },
    onEvent: () => () => {},
  } as unknown as ManagedBrainHost;
  const followerServer = createBrainHostServer(fakeFollowerHost, "host-tok", undefined, {
    persistMcpConfig: false,
  });
  await new Promise<void>((r) => followerServer.listen(0, "127.0.0.1", r));
  const followerPort = (followerServer.address() as AddressInfo).port;
  const followerUrl = `http://127.0.0.1:${followerPort}`;
  const auth = { authorization: "Bearer host-tok" };

  try {
    // Full mode starts with MCP disabled by default
    const h = await fetch(`${leaderUrl}/health`, { headers: auth }).then((r) => r.json() as any);
    assert.equal(h.mode, "full");
    assert.equal(h.mcp.enabled, false);
    assert.equal(h.mcp.authoritative, true);

    // Non-executable follower /health does not report stale authoritative mcp.enabled (P1-3)
    const fh = await fetch(`${followerUrl}/health`, { headers: auth }).then((r) => r.json() as any);
    assert.equal(fh.mcp.authoritative, false);
    assert.equal(fh.mcp.enabled, null);

    // P2-7: mcp: session ID namespace is reserved in POST /sessions
    const reserved = await fetch(`${leaderUrl}/sessions`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "mcp:stateless", config: {} }),
    });
    assert.equal(reserved.status, 409);

    // Follower forwards POST /mcp/toggle -> Leader (and replicates to runtime:mcp in StageStore)
    const toggled = await fetch(`${followerUrl}/mcp/toggle`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(toggled.status, 200);
    const toggledJson = (await toggled.json()) as any;
    assert.equal(toggledJson.enabled, true);
    assert.equal(toggledJson.persisted, true);

    // Follower forwards POST /mcp initialize and returns Mcp-Session-Id header from Leader
    const init = await fetch(`${followerUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id");
    assert.ok(sid);

    // Follower forwards tools/list using the Leader's Mcp-Session-Id
    const toolsList = await fetch(`${followerUrl}/mcp`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }).then((r) => r.json() as any);
    assert.ok(toolsList.result.tools.some((t: any) => t.name === "node_exec"));
    assert.ok(!toolsList.result.tools.some((t: any) => t.name === "node_upload"));

    // Follower forwards DELETE /mcp to close session on Leader
    const del = await fetch(`${followerUrl}/mcp`, {
      method: "DELETE",
      headers: { ...auth, "mcp-session-id": sid },
    });
    assert.equal(del.status, 200);

    // R2 P2-3: Follower does NOT synthesize content-type: application/json for /mcp
    const missingCtRes = await fetch(`${followerUrl}/mcp`, {
      method: "POST",
      headers: { ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
    });
    assert.equal(missingCtRes.status, 415);

    // P1-3 failover check: a new Leader server on the SAME replicated store syncs mcp.enabled=true
    // even when local nodes.json has no mcp.enabled=true.
    const takeoverServer = createBrainHostServer(host, "host-tok", undefined, {
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => takeoverServer.listen(0, "127.0.0.1", r));
    try {
      const takeoverPort = (takeoverServer.address() as AddressInfo).port;
      const takeoverStatus = await fetch(`http://127.0.0.1:${takeoverPort}/mcp/status`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(takeoverStatus.enabled, true);
    } finally {
      takeoverServer.closeAllConnections();
      await new Promise<void>((r) => takeoverServer.close(() => r()));
    }

    // R3 P1-1: A follower booted with mcpEnabled: false (--no-mcp) while observing a remote leader
    // must NOT clobber Raft-committed runtime:mcp=true when leadership fails over to it.
    let followerListener: (() => void) | undefined;
    const promotedHost: any = {
      options: { store, allowLocalResources: false, peerHosts: {} },
      runtime: {
        executable: false,
        activationId: undefined as string | undefined,
        ownerToken: host.runtime.ownerToken,
        leadership: { role: "follower", leaderHostUrl: leaderUrl },
        onChange: (fn: () => void) => {
          followerListener = fn;
          return () => {
            followerListener = undefined;
          };
        },
      },
      onEvent: () => () => {},
    };
    const promotedServer = createBrainHostServer(promotedHost as ManagedBrainHost, "host-tok", undefined, {
      mcpEnabled: false,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => promotedServer.listen(0, "127.0.0.1", r));
    try {
      // Simulate failover: promotedHost becomes Leader with a new activationId
      promotedHost.runtime.executable = true;
      promotedHost.runtime.activationId = "failover-act-2";
      promotedHost.runtime.leadership = { role: "leader" };
      followerListener?.();

      const promotedPort = (promotedServer.address() as AddressInfo).port;
      const promotedStatus = await fetch(`http://127.0.0.1:${promotedPort}/mcp/status`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(promotedStatus.enabled, true);
    } finally {
      promotedServer.closeAllConnections();
      await new Promise<void>((r) => promotedServer.close(() => r()));
    }

    // R4 P1-2: Cold-booted follower with mcpEnabled: false that later observes a remote leader
    // via ReplicaRuntime.observedRemoteLeader (without firing onChange) must NOT clobber runtime:mcp=true on failover.
    let coldFollowerEvent: ((ev: any) => void) | undefined;
    const coldFollowerHost: any = {
      options: { store, allowLocalResources: false, peerHosts: {} },
      runtime: {
        executable: false,
        observedRemoteLeader: false,
        activationId: undefined as string | undefined,
        ownerToken: host.runtime.ownerToken,
        leadership: { role: "follower", leaderUrl: "", leaderHostUrl: "" },
        onChange: () => () => {},
      },
      onEvent: (fn: (ev: any) => void) => {
        coldFollowerEvent = fn;
        return () => {
          coldFollowerEvent = undefined;
        };
      },
    };
    const coldFollowerServer = createBrainHostServer(coldFollowerHost as ManagedBrainHost, "host-tok", undefined, {
      mcpEnabled: false,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => coldFollowerServer.listen(0, "127.0.0.1", r));
    try {
      // ReplicaRuntime.checkNow observes remote leader silently (no onChange notification)
      coldFollowerHost.runtime.observedRemoteLeader = true;
      coldFollowerHost.runtime.leadership = { role: "follower", leaderUrl: "http://nodeA:7101", leaderHostUrl: leaderUrl };
      // Later promoted to leader
      coldFollowerHost.runtime.executable = true;
      coldFollowerHost.runtime.activationId = "cold-failover-act-3";
      coldFollowerHost.runtime.leadership = { role: "leader", leaderUrl: "http://nodeB:7101", leaderHostUrl: "http://nodeB:9080" };
      coldFollowerEvent?.({ type: "leader_ready" });

      const coldPort = (coldFollowerServer.address() as AddressInfo).port;
      const coldStatus = await fetch(`http://127.0.0.1:${coldPort}/mcp/status`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(coldStatus.enabled, true);
    } finally {
      coldFollowerServer.closeAllConnections();
      await new Promise<void>((r) => coldFollowerServer.close(() => r()));
    }

    // R4 P1-1: Newly elected initial leader whose onChange fires with executable=false and
    // leadership={role:"leader", leaderUrl:"<self>"} BEFORE becoming executable=true MUST still honor --no-mcp.
    let electingListener: (() => void) | undefined;
    const electingHost: any = {
      options: { store, allowLocalResources: false, peerHosts: {} },
      runtime: {
        executable: false,
        observedRemoteLeader: false,
        activationId: undefined as string | undefined,
        ownerToken: host.runtime.ownerToken,
        leadership: { role: "follower", leaderUrl: "", leaderHostUrl: "" },
        onChange: (fn: () => void) => {
          electingListener = fn;
          return () => {
            electingListener = undefined;
          };
        },
      },
      onEvent: () => () => {},
    };
    const electingServer = createBrainHostServer(electingHost as ManagedBrainHost, "host-tok", undefined, {
      mcpEnabled: false,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => electingServer.listen(0, "127.0.0.1", r));
    try {
      // Simulate ReplicaRuntime.checkNow(): role="leader" with self URLs, executable still false, notify fires first
      electingHost.runtime.leadership = { role: "leader", leaderUrl: "http://self:7101", leaderHostUrl: "http://self:9080" };
      electingHost.runtime.executable = false;
      electingListener?.();
      // Then reconcile opens execution gate
      electingHost.runtime.activationId = "self-elect-act-4";
      electingHost.runtime.executable = true;

      const electPort = (electingServer.address() as AddressInfo).port;
      const electHealth = await fetch(`http://127.0.0.1:${electPort}/health`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(electHealth.mcp.authoritative, true);
      assert.equal(electHealth.mcp.enabled, false);
    } finally {
      electingServer.closeAllConnections();
      await new Promise<void>((r) => electingServer.close(() => r()));
    }

    // R4 P2-1: GET /health reports mcp.authoritative=false and enabled=null when ensureMcpSynced fails transiently.
    const failingStoreHost: any = {
      options: {
        store: {
          listSessions: async () => {
            throw new Error("transient raft timeout");
          },
          createSession: async () => ({}),
          readStages: async () => [],
          readHistory: async () => ({ head: 0, entries: [] }),
          commit: async () => ({}),
        },
        allowLocalResources: false,
        peerHosts: {},
      },
      runtime: {
        executable: true,
        activationId: "failing-sync-act-5",
        ownerToken: "tok",
        leadership: { role: "leader" },
        onChange: () => () => {},
      },
      onEvent: () => () => {},
    };
    const failingSyncServer = createBrainHostServer(failingStoreHost as ManagedBrainHost, "host-tok", undefined, {
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => failingSyncServer.listen(0, "127.0.0.1", r));
    try {
      const failPort = (failingSyncServer.address() as AddressInfo).port;
      const failHealth = await fetch(`http://127.0.0.1:${failPort}/health`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(failHealth.mcp.authoritative, false);
      assert.equal(failHealth.mcp.enabled, null);
    } finally {
      failingSyncServer.closeAllConnections();
      await new Promise<void>((r) => failingSyncServer.close(() => r()));
    }

    // R2 P1-1: Explicit mcpEnabled: false (--no-mcp) overrides historical runtime:mcp=true on boot
    const overrideOffServer = createBrainHostServer(host, "host-tok", undefined, {
      mcpEnabled: false,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => overrideOffServer.listen(0, "127.0.0.1", r));
    try {
      const offPort = (overrideOffServer.address() as AddressInfo).port;
      const offHealth = await fetch(`http://127.0.0.1:${offPort}/health`, {
        headers: auth,
      }).then((r) => r.json() as any);
      assert.equal(offHealth.mcp.enabled, false);
    } finally {
      overrideOffServer.closeAllConnections();
      await new Promise<void>((r) => overrideOffServer.close(() => r()));
    }
  } finally {
    followerServer.closeAllConnections();
    await new Promise<void>((r) => followerServer.close(() => r()));
    leaderServer.closeAllConnections();
    await new Promise<void>((r) => leaderServer.close(() => r()));
    await host.stop();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3 P2-1: McpToggleController applies authoritative commit immediately and ignores stale toggle after applyAuthoritativeState", async () => {
  let disabledCalls = 0;
  let releaseSave!: () => void;
  let markSaveStarted!: () => void;
  const started = new Promise<void>((r) => {
    markSaveStarted = r;
  });

  const ctrl = new McpToggleController({
    mode: "full",
    initialEnabled: true,
    allowLocalResources: false,
    persistConfig: false,
    persistenceAdapter: {
      async save() {
        markSaveStarted();
        await new Promise<void>((r) => {
          releaseSave = r;
        });
      },
    },
    onDisable: () => {
      disabledCalls++;
    },
  });

  const pendingToggle = ctrl.setEnabled(false);
  await started;
  // Simulate a newer authoritative Raft resync arriving before the old toggle resolves
  ctrl.applyAuthoritativeState(true);
  releaseSave();
  await pendingToggle;

  assert.equal(ctrl.isEnabled(), true);
  assert.equal(disabledCalls, 0);

  // Normal disable applies immediately and fires onDisable once
  const fastCtrl = new McpToggleController({
    mode: "full",
    initialEnabled: true,
    allowLocalResources: false,
    persistConfig: false,
    persistenceAdapter: { async save() {} },
    onDisable: () => {
      disabledCalls++;
    },
  });
  await fastCtrl.setEnabled(false);
  assert.equal(fastCtrl.isEnabled(), false);
  assert.equal(disabledCalls, 1);
});

test("R5 P1-1: step-down mid-ensureMcpSynced rejects /mcp and /mcp/status with 503 leader_not_ready (both retained and cleared activationId)", async () => {
  for (const retainActivationId of [true, false]) {
    let releaseList!: () => void;
    let markListStarted!: () => void;
    const listStarted = new Promise<void>((r) => {
      markListStarted = r;
    });
    let roleListener: (() => void) | undefined;
    let listCalls = 0;

    const steppingDownHost: any = {
      options: {
        store: {
          listSessions: async () => {
            listCalls++;
            if (listCalls === 1) {
              // Initial eager sync: delay until test triggers step-down
              markListStarted();
              await new Promise<void>((r) => {
                releaseList = r;
              });
            }
            return [{ sessionId: "runtime:mcp", branchId: "main", config: {} }];
          },
          createSession: async () => ({}),
          readStages: async () => [
            {
              stage: {
                schemaVersion: 1,
                stageId: "st-1",
                sessionId: "runtime:mcp",
                branchId: "main",
                kind: "context_change",
                contentHash: "h",
                payload: { action: "mcp_toggle", enabled: true },
              },
              receipt: { stageId: "st-1", index: 1, term: 1, head: 1, contentHash: "h" },
            },
          ],
          readHistory: async () => ({ head: 1, entries: [] }),
          commit: async () => ({}),
        },
        allowLocalResources: false,
        peerHosts: {},
      },
      runtime: {
        executable: true,
        activationId: "c:r:1" as string | undefined,
        ownerToken: "tok",
        leadership: { role: "leader" },
        onChange: (fn: () => void) => {
          roleListener = fn;
          return () => {
            roleListener = undefined;
          };
        },
      },
      onEvent: () => () => {},
    };

    // Start with local enabled=true to prove stale local state cannot be served after step-down
    const server = createBrainHostServer(steppingDownHost as ManagedBrainHost, "tok", undefined, {
      mcpEnabled: true,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: "Bearer tok", "content-type": "application/json" };

    try {
      await listStarted;
      // Fire POST /mcp and GET /mcp/status while eager sync is awaiting listSessions
      const mcpReq = fetch(`${base}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const statusReq = fetch(`${base}/mcp/status`, { headers: { authorization: "Bearer tok" } });
      await new Promise((r) => setTimeout(r, 20));

      // Step down while listSessions is in-flight
      steppingDownHost.runtime.executable = false;
      if (!retainActivationId) steppingDownHost.runtime.activationId = undefined;
      steppingDownHost.runtime.leadership = { role: "follower" };
      roleListener?.();
      releaseList();

      const [mcpRes, statusRes] = await Promise.all([mcpReq, statusReq]);
      assert.equal(mcpRes.status, 503);
      assert.equal(((await mcpRes.json()) as any).error, "leader_not_ready");
      assert.equal(statusRes.status, 503);
      assert.equal(((await statusRes.json()) as any).error, "leader_not_ready");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, ModelsError } from "@earendil-works/pi-ai";
import type { NodeConfig } from "../gateway/node-client.ts";
import { setNodesConfigProvider } from "../gateway/nodes-config.ts";
import { bgRetentionHoldId } from "../gateway/watchers/bg-format.ts";
import {
  assembleHecatosSystemPrompt,
  SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE,
  UNTRUSTED_REMOTE_EVENT_RULE,
} from "../hecatos-context.ts";
import { getSharedGatewayServices } from "../node-gateway.ts";
import { waitForCondition } from "../test-helpers/async.ts";
import {
  makeAssistantReply,
  makeFakeLlmProvider,
  TEST_MODEL,
} from "../test-helpers/brain-fixtures.ts";
import { ManagedBrainHost } from "./host.ts";
import { decryptCredentialRecord, type LlmProvider } from "./llm-provider.ts";
import { withToolStageContext } from "./managed-runtime.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { StageCommitUnavailableError, StageConflictError } from "./stage-store.ts";

const waitFor = (predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) =>
  waitForCondition(predicate, { timeoutMs, intervalMs: 20 });


test("Pure-A [Track 3 P2-6]: overlapping new-incarnation deleteSession finally epoch guard and readResult/hasConfirmedMedia withSessionPin eviction protection", async (t) => {
  // 1) Overlapping new-incarnation deleteSession: stale epoch finally MUST NOT clear new epoch's deletingSessions lock!
  const store = new MemoryBrainStageStore();
  let termOffset = 0;
  let lastOwnerToken: string | undefined;
  const origLead = store.leadership.bind(store);
  const origBind = store.bindHost.bind(store);
  const origRetire = store.retireHost.bind(store);
  const origDelete = store.deleteSession.bind(store);
  let baseLeadIndex = 0;
  let baseTerm = 1;

  store.leadership = async () => {
    const info = await origLead();
    baseLeadIndex = info.index;
    baseTerm = info.term;
    return {
      ...info,
      term: info.term + termOffset,
      index: info.index + termOffset * 1000,
    };
  };
  store.bindHost = async (req) => {
    if (lastOwnerToken && termOffset > 0) {
      await origRetire(lastOwnerToken);
    }
    const bound = await origBind({ ...req, term: baseTerm, leadershipIndex: baseLeadIndex });
    lastOwnerToken = bound.ownerToken;
    return { ...bound, term: req.term, leadershipIndex: req.leadershipIndex };
  };

  let deleteCallCount = 0;
  let entered1!: () => void;
  const del1Entered = new Promise<void>((r) => { entered1 = r; });
  let release1!: () => void;
  const del1Gate = new Promise<void>((r) => { release1 = r; });
  let entered2!: () => void;
  const del2Entered = new Promise<void>((r) => { entered2 = r; });
  let release2!: () => void;
  const del2Gate = new Promise<void>((r) => { release2 = r; });

  store.deleteSession = async (sessionId, ownerToken, branchId) => {
    deleteCallCount++;
    if (deleteCallCount === 1) {
      const res = await origDelete(sessionId, ownerToken, branchId);
      entered1();
      await del1Gate;
      return res;
    }
    if (deleteCallCount === 2) {
      entered2();
      await del2Gate;
      return origDelete(sessionId, ownerToken, branchId);
    }
    return origDelete(sessionId, ownerToken, branchId);
  };

  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  t.after(async () => {
    release1();
    release2();
    await host.stop();
  });

  await host.createSession({}, "overlap-del-1");
  const staleDel1 = host.deleteSession("overlap-del-1");
  await del1Entered;
  const token1 = host.runtime.ownerToken;

  // Flap leadership to incarnation 2 -> reconcile clears deletingSessions & bumps incarnationEpoch.
  termOffset = 1;
  await host.runtime.check(true);
  await waitFor(() => host.runtime.executable && host.runtime.ownerToken !== token1);

  // Incarnation 2 recreates "overlap-del-1" and starts a NEW deleteSession("overlap-del-1") that pauses mid-flight.
  await host.createSession({}, "overlap-del-1");
  const activeDel2 = host.deleteSession("overlap-del-1");
  await del2Entered;

  // Now incarnation 1's stale deleteSession resolves and executes its finally block!
  release1();
  await staleDel1;

  // Stale finally MUST NOT have cleared incarnation 2's deletingSessions lock!
  await assert.rejects(
    () => host.createSession({}, "overlap-del-1"),
    (err: unknown) => err instanceof StageConflictError && /is being deleted/i.test(err.message),
    "stale epoch deleteSession finally must NOT clear new epoch deletingSessions lock",
  );
  await assert.rejects(
    () => host.deleteSession("overlap-del-1"),
    (err: unknown) => err instanceof StageConflictError && /already being deleted/i.test(err.message),
    "concurrent second deleteSession in new epoch must still be blocked while activeDel2 is in flight",
  );

  release2();
  const res2 = await activeDel2;
  assert.equal(res2.deleted, true);

  // 2) readResult & hasConfirmedMedia withSessionPin eviction protection
  let resultReadEntered!: () => void;
  const resultReadEnteredPromise = new Promise<void>((r) => { resultReadEntered = r; });
  let releaseResultRead!: () => void;
  const resultReadGate = new Promise<void>((r) => { releaseResultRead = r; });

  const mockNodeSrv = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/result/read") {
      resultReadEntered();
      void resultReadGate.then(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: "pinned-result-payload", eof: true }));
        }
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  mockNodeSrv.listen(0, "127.0.0.1");
  await once(mockNodeSrv, "listening");
  const mockNodeCfg: NodeConfig = {
    name: "pin-node",
    url: `http://127.0.0.1:${(mockNodeSrv.address() as any).port}`,
    token: "tok-pin",
  };
  setNodesConfigProvider(() => ({ nodes: [mockNodeCfg] }));
  t.after(async () => {
    releaseResultRead();
    setNodesConfigProvider(undefined);
    mockNodeSrv.closeAllConnections?.();
    await new Promise<void>((r) => mockNodeSrv.close(() => r()));
  });

  const pinStore = new MemoryBrainStageStore();
  let pauseRecoveryViewForMedia = false;
  let mediaViewEntered!: () => void;
  const mediaViewEnteredPromise = new Promise<void>((r) => { mediaViewEntered = r; });
  let releaseMediaView!: () => void;
  const mediaViewGate = new Promise<void>((r) => { releaseMediaView = r; });
  const origRecoveryView = pinStore.recoveryView.bind(pinStore);
  pinStore.recoveryView = async (sid: string) => {
    const view = await origRecoveryView(sid);
    if (pauseRecoveryViewForMedia && sid === "pin-media-sess") {
      pauseRecoveryViewForMedia = false;
      mediaViewEntered();
      await mediaViewGate;
    }
    return view;
  };

  const pinHost = new ManagedBrainHost({
    store: pinStore,
    maxHotSessions: 1,
    idleSessionUnloadMs: 1,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await pinHost.start();
  setNodesConfigProvider(() => ({ nodes: [mockNodeCfg] }));
  t.after(async () => {
    releaseMediaView();
    await pinHost.stop();
  });

  // (a) readResult: hot session pinned by activeSessionOps must NOT be evicted or deleted while /result/read is in flight!
  await pinHost.createSession({ model: TEST_MODEL }, "pin-result-sess");
  const resHosted = pinHost.sessions.get("pin-result-sess")!;
  await resHosted.coordinator.commit(
    "pin-result-sess",
    "main",
    "tool_result",
    {
      role: "toolResult",
      toolCallId: "tc-res-1",
      toolName: "node_exec",
      isError: false,
      content: [{ type: "text", text: "see result" }],
      details: { resultRef: { id: "res-pin-1", node: "pin-node" } },
    },
    undefined,
    "st-pin-res-1",
  );
  await new Promise((r) => setTimeout(r, 15));
  const readPromise = pinHost.readResult("pin-result-sess", { node: "pin-node", resultId: "res-pin-1" });
  await resultReadEnteredPromise;
  const evictedDuringRead = await pinHost.evictIdleHotSessions();
  assert.deepEqual(evictedDuringRead, [], "readResult withSessionPin must protect hot session from idle LRU eviction");
  assert.equal(pinHost.sessions.has("pin-result-sess"), true);
  await assert.rejects(
    () => pinHost.deleteSession("pin-result-sess"),
    (err: unknown) => err instanceof StageConflictError && /cannot delete active/i.test(err.message),
    "readResult withSessionPin must block deleteSession while in flight",
  );
  releaseResultRead();
  const readVal = (await readPromise) as any;
  assert.equal(readVal.data, "pinned-result-payload");
  await new Promise((r) => setTimeout(r, 15));
  const evictedAfterRead = await pinHost.evictIdleHotSessions();
  assert.deepEqual(evictedAfterRead, ["pin-result-sess"], "session must become evictable once readResult releases pin");

  // (b) hasConfirmedMedia: withSessionPin protects session during cold-load & check, then cleanly releases pin!
  await pinHost.createSession({ model: TEST_MODEL }, "pin-media-sess");
  const mediaHosted = pinHost.sessions.get("pin-media-sess")!;
  await mediaHosted.coordinator.commit(
    "pin-media-sess",
    "main",
    "tool_result",
    {
      role: "toolResult",
      toolCallId: "tc-img-1",
      toolName: "node_image",
      isError: false,
      content: [{ type: "text", text: "preview" }],
      details: { node: "pin-node", path: "/tmp/a.png", mediaType: "image" },
    },
    undefined,
    "st-pin-img-1",
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(await pinHost.evictIdleHotSessions(), ["pin-media-sess"]);
  assert.equal(pinHost.sessions.has("pin-media-sess"), false);

  pauseRecoveryViewForMedia = true;
  const mediaCheckPromise = pinHost.hasConfirmedMedia("pin-media-sess", "pin-node", "/tmp/a.png");
  await mediaViewEnteredPromise;
  assert.equal(
    (pinHost as any).activeSessionOps.get("pin-media-sess"),
    1,
    "hasConfirmedMedia must directly hold activeSessionOps pin === 1 while in flight",
  );
  assert.deepEqual(await pinHost.evictIdleHotSessions(), [], "evictIdleHotSessions must skip session pinned by hasConfirmedMedia");
  await assert.rejects(
    () => pinHost.deleteSession("pin-media-sess"),
    (err: unknown) => err instanceof StageConflictError && /cannot delete active/i.test(err.message),
    "hasConfirmedMedia withSessionPin must block deleteSession while active",
  );
  releaseMediaView();
  assert.equal(await mediaCheckPromise, true, "hasConfirmedMedia must confirm committed node_image path");
  assert.equal(
    (pinHost as any).activeSessionOps.get("pin-media-sess") ?? 0,
    0,
    "hasConfirmedMedia must release activeSessionOps pin after completion",
  );
  assert.equal(await pinHost.hasConfirmedMedia("pin-media-sess", "pin-node", "/tmp/other.png"), false);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(await pinHost.evictIdleHotSessions(), ["pin-media-sess"], "hasConfirmedMedia must release pin so session can be evicted later");

  // (c) Hot session: withSessionPin refreshes sessionLastActive so evictIdleHotSessions() spares a recently-used hot session.
  const hotPinStore = new MemoryBrainStageStore();
  const hotPinHost = new ManagedBrainHost({
    store: hotPinStore,
    maxHotSessions: 2,
    idleSessionUnloadMs: 250,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await hotPinHost.start();
  t.after(async () => { await hotPinHost.stop(); });
  await hotPinHost.createSession({ model: TEST_MODEL }, "hot-media-sess");
  const hotMediaHosted = hotPinHost.sessions.get("hot-media-sess")!;
  await hotMediaHosted.coordinator.commit(
    "hot-media-sess",
    "main",
    "tool_result",
    {
      role: "toolResult",
      toolCallId: "tc-hot-img-1",
      toolName: "node_image",
      isError: false,
      content: [{ type: "text", text: "hot preview" }],
      details: { node: "pin-node", path: "/tmp/hot.png", mediaType: "image" },
    },
    undefined,
    "st-hot-img-1",
  );
  // Age the hot session well past idleSessionUnloadMs so eviction would happen unless withSessionPin refreshes sessionLastActive.
  (hotPinHost as any).sessionLastActive.set("hot-media-sess", Date.now() - 10_000);
  const confirmedHot = await hotPinHost.hasConfirmedMedia("hot-media-sess", "pin-node", "/tmp/hot.png");
  assert.equal(confirmedHot, true);
  assert.equal((hotPinHost as any).activeSessionOps.get("hot-media-sess") ?? 0, 0);
  assert.deepEqual(
    await hotPinHost.evictIdleHotSessions(),
    [],
    "withSessionPin must refresh sessionLastActive on hot session so immediate evictIdleHotSessions() spares it",
  );
  assert.equal(hotPinHost.sessions.has("hot-media-sess"), true);
});

test("Pure-A [Track 1 P2-1 & Track 4 P2-3]: handleCapabilitiesChanged transient failure auto-retries to convergence, compactEligibleHistory catches up without compactHistory, and stale-epoch resolveLlmProvider never overwrites new incarnation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-cap-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-retry-key" } }),
    "utf8",
  );
  const masterKeyHex = randomBytes(32).toString("hex");

  // 1) Single transient failure in handleCapabilitiesChanged -> bounded exponential retry converges automatically!
  const store1 = new MemoryBrainStageStore();
  let upgraded1 = false;
  const origLead1 = store1.leadership.bind(store1);
  store1.leadership = async () => {
    const info = await origLead1();
    return {
      ...info,
      clusterSize: 3,
      capabilities: upgraded1
        ? ["host-activation-v1", "host-lease-v1", "nodes-registry-v1", "applied-stream-v1", "credentials-registry-v1"]
        : ["host-activation-v1", "host-lease-v1", "nodes-registry-v1", "applied-stream-v1"],
    };
  };
  let credCalls1 = 0;
  const origGetCreds1 = store1.getCredentialsRegistry.bind(store1);
  store1.getCredentialsRegistry = async () => {
    credCalls1++;
    if (credCalls1 === 1) {
      throw new Error("transient raft credentials timeout");
    }
    return origGetCreds1();
  };

  const reportedErrors: unknown[] = [];
  const host1 = new ManagedBrainHost({
    store: store1,
    agentDir: dir,
    credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    capabilitiesRetryBaseMs: 25,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    onError: (err) => reportedErrors.push(err),
  });
  await host1.start();
  t.after(() => host1.stop());

  assert.equal(host1.getCredentialMode(), "readonly-cluster");
  await host1.createSession({ model: TEST_MODEL }, "cap-retry-sess");
  const hot1 = host1.sessions.get("cap-retry-sess")!;
  const providerBeforeRetry = hot1.session.llmProvider;

  // Trigger capability upgrade ONCE; first hydration fails transiently, retry timer converges without another check().
  upgraded1 = true;
  await host1.runtime.check(true);
  await waitFor(() => host1.getCredentialMode() === "raft", 2_000);
  assert.ok(credCalls1 >= 2, `expected transient fail + retry (>=2 calls), got ${credCalls1}`);
  assert.ok(
    reportedErrors.some((e) => /transient raft credentials timeout/i.test(e instanceof Error ? e.message : String(e))),
    "first transient failure should be reported cleanly without unhandled rejection",
  );
  assert.notEqual(hot1.session.llmProvider, providerBeforeRetry, "retry convergence must hot-swap session llmProvider");
  const reg1 = await store1.getCredentialsRegistry();
  assert.ok(reg1.credentials.some((c) => c.providerId === "anthropic"));

  // 2) compactEligibleHistory catch-up runs BEFORE !store.compactHistory early return!
  const storeNoCompact = new MemoryBrainStageStore();
  let upgradedNoCompact = false;
  const origLeadNC = storeNoCompact.leadership.bind(storeNoCompact);
  storeNoCompact.leadership = async () => {
    const info = await origLeadNC();
    return {
      ...info,
      clusterSize: 3,
      capabilities: upgradedNoCompact
        ? ["host-activation-v1", "credentials-registry-v1"]
        : ["host-activation-v1"],
    };
  };
  (storeNoCompact as any).compactHistory = undefined;
  const hostNC = new ManagedBrainHost({
    store: storeNoCompact,
    agentDir: dir,
    credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
  });
  await hostNC.start();
  t.after(() => hostNC.stop());
  assert.equal(hostNC.getCredentialMode(), "readonly-cluster");
  // Update leadership object directly so capabilities include credentials-registry-v1 without onCapabilitiesChanged firing,
  // proving compactEligibleHistory() catches up even when store.compactHistory is undefined!
  upgradedNoCompact = true;
  (hostNC.runtime.leadership as any).capabilities = ["host-activation-v1", "credentials-registry-v1"];
  await hostNC.compactEligibleHistory();
  await waitFor(() => hostNC.getCredentialMode() === "raft", 2_000);
  assert.equal(hostNC.getCredentialMode(), "raft");

  // 3) Stale-epoch resolveLlmProvider MUST NOT overwrite new incarnation's llmProvider/llmProviderMode or hot sessions!
  const storeEpoch = new MemoryBrainStageStore();
  let epochTermOffset = 0;
  let epochHasRaftCreds = false;
  let epochLastOwner: string | undefined;
  let epochBaseIdx = 0;
  let epochBaseTerm = 1;
  const origLeadEp = storeEpoch.leadership.bind(storeEpoch);
  const origBindEp = storeEpoch.bindHost.bind(storeEpoch);
  const origRetireEp = storeEpoch.retireHost.bind(storeEpoch);
  const origGetCredsEp = storeEpoch.getCredentialsRegistry.bind(storeEpoch);
  storeEpoch.leadership = async () => {
    const info = await origLeadEp();
    epochBaseIdx = info.index;
    epochBaseTerm = info.term;
    return {
      ...info,
      clusterSize: 3,
      term: info.term + epochTermOffset,
      index: info.index + epochTermOffset * 1000,
      capabilities: epochHasRaftCreds
        ? ["host-activation-v1", "host-lease-v1", "nodes-registry-v1", "applied-stream-v1", "credentials-registry-v1"]
        : ["host-activation-v1", "host-lease-v1", "nodes-registry-v1", "applied-stream-v1"],
    };
  };
  storeEpoch.bindHost = async (req) => {
    if (epochLastOwner && epochTermOffset > 0) {
      await origRetireEp(epochLastOwner);
    }
    const bound = await origBindEp({ ...req, term: epochBaseTerm, leadershipIndex: epochBaseIdx });
    epochLastOwner = bound.ownerToken;
    return { ...bound, term: req.term, leadershipIndex: req.leadershipIndex };
  };

  let enteredStaleHydrate!: () => void;
  const staleHydrateEntered = new Promise<void>((r) => { enteredStaleHydrate = r; });
  let releaseStaleHydrate!: () => void;
  const staleHydrateGate = new Promise<void>((r) => { releaseStaleHydrate = r; });
  let pauseFirstHydrate = true;
  storeEpoch.getCredentialsRegistry = async () => {
    if (pauseFirstHydrate) {
      pauseFirstHydrate = false;
      enteredStaleHydrate();
      await staleHydrateGate;
    }
    return origGetCredsEp();
  };

  const hostEpoch = new ManagedBrainHost({
    store: storeEpoch,
    agentDir: dir,
    credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    capabilitiesRetryBaseMs: 25,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
  });
  await hostEpoch.start();
  t.after(async () => {
    releaseStaleHydrate();
    await hostEpoch.stop();
  });

  assert.equal(hostEpoch.getCredentialMode(), "readonly-cluster");
  const tokenBefore = hostEpoch.runtime.ownerToken;

  // Trigger capability upgrade in incarnation 1 -> pauses inside resolveLlmProvider's hydrateRaftCredentialsOnce().
  epochHasRaftCreds = true;
  await hostEpoch.runtime.check(true);
  await staleHydrateEntered;

  // Leadership flaps to incarnation 2 WITHOUT credentials-registry-v1 -> settles in readonly-cluster.
  epochHasRaftCreds = false;
  epochTermOffset = 1;
  await hostEpoch.runtime.check(true);
  await waitFor(() => hostEpoch.runtime.executable && hostEpoch.runtime.ownerToken !== tokenBefore);
  assert.equal(hostEpoch.getCredentialMode(), "readonly-cluster");

  await hostEpoch.createSession({ model: TEST_MODEL }, "epoch-fresh-sess");
  const freshHosted = hostEpoch.sessions.get("epoch-fresh-sess")!;
  const freshProvider = freshHosted.session.llmProvider;

  // Release incarnation 1's paused hydration -> stale resolveLlmProvider finishes.
  releaseStaleHydrate();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(
    hostEpoch.getCredentialMode(),
    "readonly-cluster",
    "stale-epoch resolveLlmProvider must NOT overwrite new incarnation's llmProviderMode",
  );
  assert.equal(
    freshHosted.session.llmProvider,
    freshProvider,
    "stale-epoch resolveLlmProvider must NOT overwrite new incarnation's hot session llmProvider",
  );
});

test("ReplicaRuntime transient poll grace keeps ManagedBrainHost hot sessions intact across 1-2 poll failures and fails closed on 3rd", async (t) => {
  const store = new MemoryBrainStageStore();
  let failLeadership = false;
  const origLead = store.leadership.bind(store);
  store.leadership = async () => {
    if (failLeadership) throw new Error("ECONNRESET transient jitter");
    const info = await origLead();
    return { ...info, hostLeaseRemainingMs: 12_000 };
  };

  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  t.after(async () => { await host.stop(); });

  await host.createSession({ model: TEST_MODEL }, "warm-jitter-sess");
  const originalHosted = host.sessions.get("warm-jitter-sess");
  assert.ok(originalHosted);

  let changeEvents = 0;
  const unsub = host.runtime.onChange(() => { changeEvents++; });
  t.after(unsub);

  // 1-2 transient poll failures must NOT tear down hot sessions or fire onChange.
  failLeadership = true;
  await host.runtime.check();
  assert.equal(changeEvents, 0);
  assert.equal(host.sessions.get("warm-jitter-sess"), originalHosted, "hot session must survive 1st transient poll failure");
  await host.runtime.check();
  assert.equal(changeEvents, 0);
  assert.equal(host.sessions.get("warm-jitter-sess"), originalHosted, "hot session must survive 2nd transient poll failure");

  // Recovery resets the failure counter so a subsequent pair of transient failures also spares hot sessions.
  failLeadership = false;
  await host.runtime.check(true);
  assert.equal(host.runtime.executable, true);
  assert.equal(host.sessions.get("warm-jitter-sess"), originalHosted);

  failLeadership = true;
  await host.runtime.check();
  await host.runtime.check();
  assert.equal(changeEvents, 0);
  assert.equal(host.sessions.get("warm-jitter-sess"), originalHosted, "reset counter must allow 2 more transient failures after recovery");

  // 3rd consecutive failure trips fail-closed and tears down hot sessions.
  await host.runtime.check();
  await waitFor(() => !host.sessions.has("warm-jitter-sess"));
  assert.equal(host.runtime.executable, false);
  assert.equal(changeEvents, 1);
});

test("Pillar 1: retention_hold lifecycle (MemoryBrainStageStore gates, gateway activate/cancel/terminal-delivery release, and takeover crash-gap reconciliation)", async (t) => {
  // 1) MemoryBrainStageStore validation & compaction/delete gates
  {
    const store = new MemoryBrainStageStore();
    const lead = await store.leadership();
    const act = await store.bindHost({
      clusterId: lead.clusterId,
      replicaId: lead.replicaId,
      hostInstanceId: "h-gate",
      leadershipIndex: lead.index,
      term: lead.term,
      bindNonce: "n-gate",
    });
    const tok = act.ownerToken!;
    await store.createSession("gate-sess", {}, tok);
    const coord = new StageCoordinator(store, tok);
    const rU1 = await coord.commit("gate-sess", "main", "user_message", { text: "hi" }, { role: "user", content: "hi", timestamp: 1 });
    await coord.commit("gate-sess", "main", "assistant_message", { text: "ok" }, { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 });

    // Malformed retention_hold payloads must reject with StageConflictError.
    await assert.rejects(
      () => coord.commit("gate-sess", "main", "context_change", { action: "retention_hold", holdId: "  ", active: true }),
      StageConflictError,
    );
    await assert.rejects(
      () => coord.commit("gate-sess", "main", "context_change", { action: "retention_hold", holdId: "custom:1", active: "yes" }),
      StageConflictError,
    );

    // Activate hold -> blocks deleteSession & blocks compactContext at or past acquiredIndex, allows pruning strictly before it.
    const rHold = await coord.commit("gate-sess", "main", "context_change", { action: "retention_hold", holdId: "custom:1", active: true });
    const list1 = await store.listSessions();
    const s1 = list1.find((s) => s.sessionId === "gate-sess")!;
    assert.equal(s1.summary?.hasActiveHold, true);
    assert.equal(s1.summary?.hasActiveBgWatcher, true);
    await assert.rejects(() => store.deleteSession("gate-sess", tok), StageConflictError);
    await assert.rejects(
      () => coord.compactContext("gate-sess", "main", rHold.index, { role: "custom", customType: "context-compaction", content: "sum", display: true }),
      /active retention hold/,
    );
    // Pruning strictly BEFORE acquiredIndex succeeds.
    await coord.compactContext("gate-sess", "main", rU1.index, { role: "custom", customType: "context-compaction", content: "early-sum", display: true });

    // Release hold -> unblocks deleteSession!
    await coord.commit("gate-sess", "main", "context_change", { action: "retention_hold", holdId: "custom:1", active: false });
    const list2 = await store.listSessions();
    const s2 = list2.find((s) => s.sessionId === "gate-sess")!;
    assert.equal(s2.summary?.hasActiveHold, false);
    assert.equal(s2.summary?.hasActiveBgWatcher, false);
    const del = await store.deleteSession("gate-sess", tok);
    assert.equal(del.deleted, true);
  }

  // 2) Full gateway lifecycle (node_bg start + cancel release, node_exec background + terminal delivery release)
  //    AND takeover crash-gap reconciliation (acquire gap & release gap).
  let nextBgNum = 0;
  const bgStatuses = new Map<string, any>();
  const fakeNode = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/health") {
        res.end(JSON.stringify({
          ok: true, os: "linux", arch: "amd64", mode: "open", journalEpoch: "ep-hold",
          capabilities: ["command-journal-v1", "bg-io-v1", "mutation-queue-v1", "persistent-results-v1", "journal-epoch-v1"],
        }));
        return;
      }
      if (req.url === "/command/head") {
        res.end(JSON.stringify({ streamId: body.streamId, headSeq: nextBgNum, nextSeq: nextBgNum + 1, journalEpoch: "ep-hold" }));
        return;
      }
      if (req.url === "/bg/start") {
        nextBgNum++;
        const bgId = `bg-hold-${nextBgNum}`;
        bgStatuses.set(bgId, { bgId, status: "running", osPid: 100 + nextBgNum, runningMs: 10, stdout: "", stderr: "" });
        res.end(JSON.stringify({ bgId, status: "running", osPid: 100 + nextBgNum, command: body.command }));
        return;
      }
      if (req.url === "/bg/status") {
        const st = bgStatuses.get(body.bgId) ?? { bgId: body.bgId, status: "running", runningMs: 50, stdout: "", stderr: "" };
        res.end(JSON.stringify(st));
        return;
      }
      if (req.url === "/job/cancel") {
        const prev = bgStatuses.get(body.jobId) ?? { bgId: body.jobId };
        bgStatuses.set(body.jobId, { ...prev, status: "canceled", exitCode: -1, runningMs: 20, stdout: "", stderr: "" });
        res.end(JSON.stringify({ ok: true, status: "canceled" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  fakeNode.listen(0, "127.0.0.1");
  await once(fakeNode, "listening");
  const nodeCfg: NodeConfig = {
    name: "hold-node",
    url: `http://127.0.0.1:${(fakeNode.address() as any).port}`,
    token: "hold-tok",
    allowInsecureHttp: true,
    transport: "legacy-http",
  };

  const store = new MemoryBrainStageStore();
  const host1 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host1.start();
  await store.upsertNode(nodeCfg, host1.runtime.ownerToken!);
  setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));

  let host2: ManagedBrainHost | undefined;
  t.after(async () => {
    setNodesConfigProvider(undefined);
    getSharedGatewayServices().watchers.bg.clearForTest();
    if (host2) await host2.stop();
    await host1.stop();
    fakeNode.closeAllConnections?.();
    await new Promise<void>((r) => fakeNode.close(() => r()));
  });

  const sid = "hold-lifecycle-sess";
  await host1.createSession({ model: TEST_MODEL }, sid);
  const hosted1 = host1.sessions.get(sid)!;
  const gw = getSharedGatewayServices();
  const fakeToolCtx = {
    sessionId: sid,
    hasUI: false,
    confirm: async () => true,
    notify: () => {},
    getBranch: () => [],
  } as any;

  // 2a) node_bg start activates retention_hold, node_bg cancel releases it.
  await hosted1.coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-bg-start", toolName: "node_bg", input: { action: "start", node: "hold-node", command: "sleep 60" } }, undefined, "call-bg-start");
  const startRes = await withToolStageContext(sid, "tc-bg-start", () =>
    gw.execution.node_bg("tc-bg-start", { action: "start", node: "hold-node", command: "sleep 60" }, undefined, undefined, fakeToolCtx),
    "call-bg-start",
  );
  assert.equal(startRes.isError, false, JSON.stringify(startRes.content));
  const bgId1 = (startRes.details as any).bgId as string;
  await hosted1.coordinator.commit(sid, "main", "tool_result", { toolCallId: "tc-bg-start", callInstanceId: "call-bg-start", details: startRes.details });

  let sum = (await store.listSessions()).find((s) => s.sessionId === sid)!.summary!;
  assert.equal(sum.hasActiveHold, true, "node_bg start must activate retention_hold");
  await assert.rejects(() => store.deleteSession(sid, host1.runtime.ownerToken!), StageConflictError);

  await hosted1.coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-bg-cancel", toolName: "node_bg", input: { action: "cancel", node: "hold-node", bgId: bgId1 } }, undefined, "call-bg-cancel");
  const cancelRes = await withToolStageContext(sid, "tc-bg-cancel", () =>
    gw.execution.node_bg("tc-bg-cancel", { action: "cancel", node: "hold-node", bgId: bgId1 }, undefined, undefined, fakeToolCtx),
    "call-bg-cancel",
  );
  assert.equal(cancelRes.isError, false);
  await hosted1.coordinator.commit(sid, "main", "tool_result", { toolCallId: "tc-bg-cancel", callInstanceId: "call-bg-cancel", details: cancelRes.details });

  sum = (await store.listSessions()).find((s) => s.sessionId === sid)!.summary!;
  assert.equal(sum.hasActiveHold, false, "node_bg cancel must release retention_hold");

  // 2b) node_exec background handoff activates retention_hold, terminal delivery afterSent releases it.
  await hosted1.coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-exec-bg", toolName: "node_exec", input: { node: "hold-node", command: "sleep 30", waitTimeout: 0 } }, undefined, "call-exec-bg");
  const execRes = await withToolStageContext(sid, "tc-exec-bg", () =>
    gw.execution.node_exec("tc-exec-bg", { node: "hold-node", command: "sleep 30", waitTimeout: 0 }, undefined, undefined, fakeToolCtx),
    "call-exec-bg",
  );
  assert.equal(execRes.isError, false);
  const bgId2 = (execRes.details as any).bgId as string;
  await hosted1.coordinator.commit(sid, "main", "tool_result", { toolCallId: "tc-exec-bg", callInstanceId: "call-exec-bg", details: execRes.details });

  sum = (await store.listSessions()).find((s) => s.sessionId === sid)!.summary!;
  assert.equal(sum.hasActiveHold, true, "node_exec background handoff must activate retention_hold");

  // Complete bgId2 on mock node and wake watcher -> terminal delivery afterSent must release retention_hold!
  bgStatuses.set(bgId2, { bgId: bgId2, status: "done", exitCode: 0, runningMs: 120, stdout: "all done\n", stderr: "" });
  gw.watchers.bg.wake("hold-node", bgId2);
  await waitFor(async () => {
    const info = (await store.listSessions()).find((s) => s.sessionId === sid);
    return info?.summary?.hasActiveHold === false;
  });
  const stagesAfterDeliver = await store.readStages(sid, "main");
  assert.ok(
    stagesAfterDeliver.some(
      (s) =>
        s.stage.kind === "context_change" &&
        (s.stage.payload as any)?.action === "retention_hold" &&
        (s.stage.payload as any)?.holdId === bgRetentionHoldId("hold-node", bgId2) &&
        (s.stage.payload as any)?.active === false,
    ),
    "terminal delivery afterSent must commit retention_hold active=false",
  );

  // 3) Takeover crash-gap reconciliation:
  //    (a) Acquire crash gap: /bg/start + tool_result(backgrounded:true) committed, NO retention_hold yet.
  await host1.createSession({ model: TEST_MODEL }, "gap-acquire");
  const hAcq = host1.sessions.get("gap-acquire")!;
  await hAcq.coordinator.commit("gap-acquire", "main", "tool_call", { toolCallId: "t-acq", toolName: "node_bg", input: { action: "start", node: "hold-node", command: "long-job" } }, undefined, "call-acq");
  await hAcq.coordinator.commit("gap-acquire", "main", "node_request", {
    toolCallId: "t-acq",
    callInstanceId: "call-acq",
    node: "hold-node",
    targetUrl: nodeCfg.url,
    pathname: "/bg/start",
    journalEpoch: "ep-hold",
    serializedBody: JSON.stringify({ commandId: "cmd-acq", commandSessionId: "gap-acquire", streamId: "node:hold-node", commandSeq: 50, command: "long-job" }),
  });
  await hAcq.coordinator.commit("gap-acquire", "main", "tool_result", {
    toolCallId: "t-acq",
    callInstanceId: "call-acq",
    details: { node: "hold-node", bgId: "bg-gap-acq", backgrounded: true },
  });
  bgStatuses.set("bg-gap-acq", { bgId: "bg-gap-acq", status: "running", runningMs: 100, stdout: "", stderr: "" });
  assert.equal((await store.listSessions()).find((s) => s.sessionId === "gap-acquire")?.summary?.hasActiveHold, false);

  //    (b) Release crash gap: /bg/start + retention_hold(active:true) + /job/cancel committed, NO retention_hold(active:false) yet.
  await host1.createSession({ model: TEST_MODEL }, "gap-release");
  const hRel = host1.sessions.get("gap-release")!;
  await hRel.coordinator.commit("gap-release", "main", "tool_call", { toolCallId: "t-rel", toolName: "node_bg", input: { action: "start", node: "hold-node", command: "canceled-job" } }, undefined, "call-rel");
  await hRel.coordinator.commit("gap-release", "main", "node_request", {
    toolCallId: "t-rel",
    callInstanceId: "call-rel",
    node: "hold-node",
    targetUrl: nodeCfg.url,
    pathname: "/bg/start",
    journalEpoch: "ep-hold",
    serializedBody: JSON.stringify({ commandId: "cmd-rel", commandSessionId: "gap-release", streamId: "node:hold-node", commandSeq: 51, command: "canceled-job" }),
  });
  await hRel.coordinator.commit("gap-release", "main", "context_change", {
    action: "retention_hold",
    holdId: bgRetentionHoldId("hold-node", "bg-gap-rel"),
    active: true,
  });
  await hRel.coordinator.commit("gap-release", "main", "tool_result", {
    toolCallId: "t-rel",
    callInstanceId: "call-rel",
    details: { node: "hold-node", bgId: "bg-gap-rel", backgrounded: true },
  });
  await hRel.coordinator.commit("gap-release", "main", "tool_call", { toolCallId: "t-rel-c", toolName: "node_bg", input: { action: "cancel", node: "hold-node", bgId: "bg-gap-rel" } }, undefined, "call-rel-c");
  await hRel.coordinator.commit("gap-release", "main", "node_request", {
    toolCallId: "t-rel-c",
    callInstanceId: "call-rel-c",
    node: "hold-node",
    targetUrl: nodeCfg.url,
    pathname: "/job/cancel",
    serializedBody: JSON.stringify({ jobId: "bg-gap-rel" }),
  });
  await hRel.coordinator.commit("gap-release", "main", "tool_result", {
    toolCallId: "t-rel-c",
    callInstanceId: "call-rel-c",
    details: { node: "hold-node", bgId: "bg-gap-rel", canceled: true, deliverySuppressed: true },
  });
  assert.equal((await store.listSessions()).find((s) => s.sessionId === "gap-release")?.summary?.hasActiveHold, true);

  await host1.stop();

  // Host 2 takes over:
  // - gap-release MUST warm eagerly (hasActiveHold=true) and reconcile stale bg:* hold -> active:false!
  // - gap-acquire loaded via ensureSessionLoaded MUST reconcile missing hold -> active:true!
  host2 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host2.start();
  await host2.ensureSessionLoaded("gap-acquire");

  const afterTakeover = await store.listSessions();
  assert.equal(
    afterTakeover.find((s) => s.sessionId === "gap-acquire")?.summary?.hasActiveHold,
    true,
    "takeover reconciliation must restore missing retention_hold for active bg watcher",
  );
  assert.equal(
    afterTakeover.find((s) => s.sessionId === "gap-release")?.summary?.hasActiveHold,
    false,
    "takeover reconciliation must release stale retention_hold for settled/canceled bg watcher",
  );
  // gap-release is now clean and deletable!
  const delRel = await host2.deleteSession("gap-release");
  assert.equal(delRel.deleted, true);
});

test("#11 Host & BrainSession: ModelsError wrapping StageCommitUnavailableError triggers Host recovery (without permanent error turn) + Host restart flushes recovery journal before runtime.open()", async (t) => {
  // 1) ModelsError("auth", { cause: StageCommitUnavailableError }) propagates as infrastructure barrier to Host recovery!
  {
    const store = new MemoryBrainStageStore();
    let authCalls = 0;
    let streamCalls = 0;
    const baseProvider = makeFakeLlmProvider(() => {
      streamCalls++;
      return "recovered after auth barrier";
    });
    const barrierProvider: LlmProvider = {
      ...baseProvider,
      getAuth: async () => {
        authCalls++;
        if (authCalls === 1) {
          throw new ModelsError("auth", "Credential store modify failed for anthropic", {
            cause: new StageCommitUnavailableError("credentials-modify", new Error("transient raft outage")),
          });
        }
        if (authCalls === 2) {
          // Verify 2-hop cause inspection too!
          throw new ModelsError("auth", "Outer auth wrapper", {
            cause: new ModelsError("oauth", "Inner oauth wrapper", {
              cause: new StageCommitUnavailableError("credentials-modify", new Error("2-hop transient outage")),
            }),
          });
        }
        return { auth: { apiKey: "recovered-ok" }, source: "OAuth" };
      },
    };

    const reported: unknown[] = [];
    const host = new ManagedBrainHost({
      store,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      llmProvider: barrierProvider,
      onError: (err) => reported.push(err),
    });
    await host.start();
    t.after(() => host.stop());

    const sid = await host.createSession({ model: TEST_MODEL }, "auth-barrier-sess");
    await host.admit(sid, "hello during auth outage", "op-auth-barrier-1");

    // Wait until Host receipt recovery converges and completes the turn!
    await waitFor(() => streamCalls >= 1 && !host.sessions.get(sid)?.session.isStreaming, 4_000);

    const view = await store.recoveryView(sid);
    const assistants = view.history.entries.filter((m: any) => m?.role === "assistant") as AssistantMessage[];
    assert.equal(assistants.length, 1, "must not commit permanent stopReason=error assistant turn on infrastructure barrier");
    assert.equal(assistants[0]?.stopReason, "stop");
    assert.equal((assistants[0]?.content?.[0] as any)?.text, "recovered after auth barrier");
    assert.ok(authCalls >= 3, "Host receipt recovery must retry getAuth() after ModelsError barrier");
    assert.ok(
      reported.some((e) => e instanceof ModelsError && (e as any).cause instanceof StageCommitUnavailableError),
      "Host onError must observe propagated ModelsError barrier",
    );

    // Non-barrier 403 OAuth error STILL commits a permanent stopReason=error assistant turn!
    const permProvider: LlmProvider = {
      ...baseProvider,
      getAuth: async () => {
        throw new ModelsError("oauth", "OAuth refresh failed (403)");
      },
    };
    host.sessions.get(sid)!.session.setLlmProvider(permProvider);
    await host.admit(sid, "hello with permanent 403", "op-auth-perm-403");
    await waitFor(
      () =>
        !host.sessions.get(sid)?.session.isStreaming &&
        host.sessions.get(sid)!.projection.history.some((m: any) => m?.role === "assistant" && m?.stopReason === "error"),
      3_000,
    );
    const errTurn = host.sessions.get(sid)!.projection.history.at(-1) as AssistantMessage;
    assert.equal(errTurn.stopReason, "error");
    assert.match(String(errTurn.errorMessage ?? ""), /403/);
  }

  // 2) Host restart flushes encrypted recovery journal BEFORE runtime.open(), plus reusable stop() across resetForReconcile()!
  {
    const dir = await mkdtemp(join(tmpdir(), "hecatos-host-cred-restart-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const authPath = join(dir, "auth.json");
    const journalPath = `${authPath}.refresh-journal.json`;
    const masterKeyHex = randomBytes(32).toString("hex");
    await writeFile(
      authPath,
      JSON.stringify({
        anthropic: { type: "oauth", access: "HOST-ACC-V1", refresh: "HOST-REF-V1", expires: 100 },
      }),
      { mode: 0o600 },
    );

    const store = new MemoryBrainStageStore();
    let termOffset = 0;
    let lastOwnerToken: string | undefined;
    const origLead = store.leadership.bind(store);
    const origBind = store.bindHost.bind(store);
    const origRetire = store.retireHost.bind(store);
    let baseLeadIdx = 0;
    let baseTerm = 1;
    store.leadership = async () => {
      const info = await origLead();
      baseLeadIdx = info.index;
      baseTerm = info.term;
      return {
        ...info,
        clusterSize: 3,
        term: info.term + termOffset,
        index: info.index + termOffset * 1000,
      };
    };
    store.bindHost = async (req) => {
      if (lastOwnerToken && termOffset > 0) {
        await origRetire(lastOwnerToken);
      }
      const bound = await origBind({ ...req, term: baseTerm, leadershipIndex: baseLeadIdx });
      lastOwnerToken = bound.ownerToken;
      return { ...bound, term: req.term, leadershipIndex: req.leadershipIndex };
    };

    const origUpsert = store.upsertCredential.bind(store);
    let outage = false;
    store.upsertCredential = async (req, tok) => {
      if (outage) throw new Error("stage service HTTP 503: simulated outage");
      return origUpsert(req, tok);
    };

    const host1 = new ManagedBrainHost({
      store,
      agentDir: dir,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    await host1.start();

    const credStore1 = host1.getRaftCredentialStore()!;
    assert.ok(credStore1);

    // Trigger OAuth rotation during Raft write outage -> persists encrypted journal, throws StageCommitUnavailableError!
    outage = true;
    await assert.rejects(
      () =>
        credStore1.modify("anthropic", async (cur) => {
          assert.equal(cur?.type === "oauth" ? cur.refresh : "", "HOST-REF-V1");
          return {
            type: "oauth",
            access: "HOST-ACC-V2",
            refresh: "HOST-REF-V2",
            expires: Date.now() + 3_600_000,
          };
        }),
      StageCommitUnavailableError,
    );
    assert.equal(existsSync(journalPath), true, "encrypted journal must exist after outage modify");
    const rawJournal = await readFile(journalPath, "utf8");
    assert.equal(rawJournal.includes("HOST-REF-V2"), false, "journal must never store plaintext secret");
    if (process.platform !== "win32") {
      assert.equal((await stat(journalPath)).mode & 0o777, 0o600);
    }

    // Stop host1 (simulating crash/restart while Raft still holds HOST-REF-V1).
    await host1.stop();
    const regBeforeRestart = await store.getCredentialsRegistry();
    assert.equal(regBeforeRestart.credentials[0]?.recordVersion, 1);

    // Clear outage and start host2 on SAME agentDir -> journal MUST flush BEFORE host2.runtime.open()!
    outage = false;
    const host2 = new ManagedBrainHost({
      store,
      agentDir: dir,
      compactionIntervalMs: 0,
      mcpReconcileIntervalMs: 0,
      credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    });
    t.after(() => host2.stop());

    let raftVersionAtOpen = -1;
    let journalExistedAtOpen = true;
    const origOpen = host2.runtime.open.bind(host2.runtime);
    host2.runtime.open = (tok: string) => {
      // Inspect journal existence synchronously at the exact moment runtime.open() is called.
      journalExistedAtOpen = existsSync(journalPath);
      return origOpen(tok);
    };
    const origGetCreds = store.getCredentialsRegistry.bind(store);
    let sawVersion2BeforeOpen = false;
    store.upsertCredential = async (req, tok) => {
      if (outage) throw new Error("stage service HTTP 503: simulated outage");
      const res = await origUpsert(req, tok);
      if (host2.runtime.executable === false) {
        raftVersionAtOpen = res.credentials[0]?.recordVersion ?? 0;
        sawVersion2BeforeOpen = raftVersionAtOpen >= 2;
      }
      return res;
    };

    await host2.start();
    assert.equal(sawVersion2BeforeOpen, true, "hydrate() must flush pending recovery journal BEFORE runtime.open()");
    assert.equal(journalExistedAtOpen, false, "recovery journal must be unlinked BEFORE runtime.open()");
    const regAfterRestart = await origGetCreds();
    assert.equal(regAfterRestart.credentials[0]?.recordVersion, 2);

    const credStore2 = host2.getRaftCredentialStore()!;
    const afterRead = await credStore2.read("anthropic");
    assert.equal(afterRead?.type === "oauth" ? afterRead.refresh : "", "HOST-REF-V2");

    // Verify resetForReconcile() across term change keeps RaftCredentialStore reusable for subsequent flush!
    const prevTok = host2.runtime.ownerToken;
    termOffset = 1;
    await host2.runtime.check(true);
    await waitFor(() => host2.runtime.executable && host2.runtime.ownerToken !== prevTok);
    assert.equal(host2.getRaftCredentialStore(), credStore2, "HostCredentialsController reuses RaftCredentialStore across failover");

    outage = true;
    await assert.rejects(
      () =>
        credStore2.modify("anthropic", async () => ({
          type: "oauth",
          access: "HOST-ACC-V3",
          refresh: "HOST-REF-V3",
          expires: Date.now() + 3_600_000,
        })),
      StageCommitUnavailableError,
    );
    outage = false;
    await waitFor(async () => {
      const cur = await credStore2.read("anthropic");
      return cur?.type === "oauth" && cur.refresh === "HOST-REF-V3" && !existsSync(journalPath);
    }, 3_000);
    const decryptedFinal = decryptCredentialRecord(
      (await origGetCreds()).credentials[0]!,
      (credStore2 as any).deps.masterKey,
      (await store.leadership()).clusterId,
    );
    assert.equal(decryptedFinal.type === "oauth" ? decryptedFinal.refresh : "", "HOST-REF-V3");
  }
});

test("N6 ManagedBrainHost delivers UNTRUSTED_REMOTE_EVENT_RULE on custom, empty, and subagent prompts while keeping Raft config.systemPrompt raw, and delivers brain-takeover unwrapped", async (t) => {
  const store = new MemoryBrainStageStore();
  const seenTurns: Array<{ sessionId: string; systemPrompt: string; messages: any[] }> = [];
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: {
      getModel: (provider, id) => (provider === TEST_MODEL.provider && id === TEST_MODEL.id ? TEST_MODEL : undefined),
      listModels: () => [TEST_MODEL],
      listAvailableModels: async () => [TEST_MODEL],
      checkAuth: async () => true,
      getAuth: async () => undefined,
      getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
      stream: (_model, context, options) => {
        seenTurns.push({
          sessionId: String(options?.sessionId ?? ""),
          systemPrompt: String(context.systemPrompt ?? ""),
          messages: structuredClone(context.messages),
        });
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistantReply("ok");
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        });
        return stream;
      },
    },
  });
  await host.start();
  t.after(() => host.stop());

  // 1) Custom systemPrompt -> live prompt includes orchestrator platform rules (tailored to tools: []) + UNTRUSTED_REMOTE_EVENT_RULE, while Raft config stays raw.
  const customSid = await host.createSession({ model: TEST_MODEL, tools: [], systemPrompt: "Custom analyst prompt." }, "n6-custom");
  await host.admit(customSid, "hi custom", "op-n6-custom", 10);
  await waitFor(() => seenTurns.some((x) => x.sessionId === customSid) && !host.sessions.get(customSid)?.session.isStreaming);
  const customView = await store.recoveryView(customSid);
  assert.equal(customView.config.systemPrompt, "Custom analyst prompt.");
  assert.equal(
    seenTurns.find((x) => x.sessionId === customSid)?.systemPrompt,
    assembleHecatosSystemPrompt({ basePrompt: "Custom analyst prompt.", role: "orchestrator", activeTools: [] }),
  );

  // configure() updates Raft raw and updates live formatted prompt (including tool-tailored platform rules)!
  const configured = await host.configure(customSid, {
    systemPrompt: "Reconfigured prompt.",
    tools: ["node_exec", "session_wait"],
  });
  assert.equal(configured.systemPrompt, "Reconfigured prompt.");
  await host.admit(customSid, "hi reconfigured", "op-n6-reconf", 20);
  await waitFor(() => seenTurns.filter((x) => x.sessionId === customSid).length >= 2 && !host.sessions.get(customSid)?.session.isStreaming);
  const reconfiguredDelivered = seenTurns.filter((x) => x.sessionId === customSid)[1]?.systemPrompt ?? "";
  assert.equal(
    reconfiguredDelivered,
    assembleHecatosSystemPrompt({
      basePrompt: "Reconfigured prompt.",
      role: "orchestrator",
      activeTools: ["node_exec", "session_wait"],
    }),
  );
  assert.match(reconfiguredDelivered, /use `node_\*` tools/);
  assert.match(reconfiguredDelivered, /session_wait/);

  // 2) Empty systemPrompt -> live prompt delivers orchestrator platform rules + UNTRUSTED_REMOTE_EVENT_RULE, Raft config stays "".
  const emptySid = await host.createSession({ model: TEST_MODEL, tools: [], systemPrompt: "" }, "n6-empty");
  await host.admit(emptySid, "hi empty", "op-n6-empty", 30);
  await waitFor(() => seenTurns.some((x) => x.sessionId === emptySid) && !host.sessions.get(emptySid)?.session.isStreaming);
  assert.equal((await store.recoveryView(emptySid)).config.systemPrompt, "");
  assert.equal(
    seenTurns.find((x) => x.sessionId === emptySid)?.systemPrompt,
    assembleHecatosSystemPrompt({ basePrompt: "", role: "orchestrator", activeTools: [] }),
  );

  // 2b) Default session dynamically re-tailors tool guidance when configure({ tools }) shrinks/expands tools.
  const defaultSid = await host.createSession({ model: TEST_MODEL }, "n6-default-tools");
  assert.match(host.sessions.get(defaultSid)!.session.systemPrompt, /session_wait/);
  await host.configure(defaultSid, { tools: ["node_status"] });
  assert.match(host.sessions.get(defaultSid)!.session.systemPrompt, /use `node_\*` tools/);
  assert.doesNotMatch(host.sessions.get(defaultSid)!.session.systemPrompt, /session_wait|node_bg action=cancel|`subagent`/);

  // 3) Subagent session delivers SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE without orchestrator platform rules, and configure() rejects subagents.
  const subSid = `subagent-${"a".repeat(32)}`;
  await host.createSession({ model: TEST_MODEL, tools: [] }, subSid);
  const subView = await store.recoveryView(subSid);
  assert.ok(String(subView.config.systemPrompt ?? "").includes(SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE));
  await assert.rejects(
    () => host.configure(subSid, { systemPrompt: "Tampered subagent prompt" }),
    /subagent session configuration is immutable/,
  );
  await host.admit(subSid, "inspect node", "op-n6-sub", 40);
  await waitFor(() => seenTurns.some((x) => x.sessionId === subSid) && !host.sessions.get(subSid)?.session.isStreaming);
  const deliveredSubPrompt = seenTurns.find((x) => x.sessionId === subSid)?.systemPrompt ?? "";
  assert.ok(deliveredSubPrompt.includes(SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE));
  assert.ok(!deliveredSubPrompt.includes(UNTRUSTED_REMOTE_EVENT_RULE));
  assert.doesNotMatch(deliveredSubPrompt, /## Hecatos identity and remote-work rules/);

  // 3b) Pre-existing persisted session with legacy "current Pi main Agent" built-in identity upgrades live prompt to Hecatos while keeping Raft config raw.
  const legacyPromptRaw = [
    "Use the remote Node tools to carry out the user's task.",
    "",
    "## Hecatos identity and remote-work rules",
    "",
    "You are the Orchestrator (the current Pi main Agent). Keep these layers distinct:",
    "- `orchestratorSessionId`: this original Pi conversation, which receives final callbacks.",
  ].join("\n");
  const legacySid = "n6-legacy-pi-identity";
  await store.createSession(legacySid, { cwd: process.cwd(), model: TEST_MODEL, tools: [], systemPrompt: legacyPromptRaw }, host.runtime.ownerToken!);
  await host.admit(legacySid, "who are you?", "op-n6-legacy", 45);
  await waitFor(() => seenTurns.some((x) => x.sessionId === legacySid) && !host.sessions.get(legacySid)?.session.isStreaming);
  assert.equal((await store.recoveryView(legacySid)).config.systemPrompt, legacyPromptRaw);
  const deliveredLegacyPrompt = seenTurns.find((x) => x.sessionId === legacySid)?.systemPrompt ?? "";
  assert.match(deliveredLegacyPrompt, /You are Hecatos \(the main Hecatos Orchestrator Agent\)\./);
  assert.match(deliveredLegacyPrompt, /this main Hecatos conversation/);
  assert.doesNotMatch(deliveredLegacyPrompt, /current Pi main Agent|original Pi conversation/);
  assert.ok(deliveredLegacyPrompt.includes(UNTRUSTED_REMOTE_EVENT_RULE));

  // 4) Host takeover commits brain-takeover and delivers it unwrapped (not wrapped in <untrusted_remote_event>).
  const takeoverSid = "n6-takeover-sess";
  await store.createSession(takeoverSid, { cwd: process.cwd(), model: TEST_MODEL, tools: [], systemPrompt: "Takeover custom" }, host.runtime.ownerToken!);
  const coord = new StageCoordinator(store, host.runtime.ownerToken!);
  await coord.commit(takeoverSid, "main", "user_message", { text: "unfinished user ask" }, { role: "user", content: "unfinished user ask", timestamp: 50 });
  await host.stop();

  const host2 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: {
      getModel: (provider, id) => (provider === TEST_MODEL.provider && id === TEST_MODEL.id ? TEST_MODEL : undefined),
      listModels: () => [TEST_MODEL],
      listAvailableModels: async () => [TEST_MODEL],
      checkAuth: async () => true,
      getAuth: async () => undefined,
      getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
      stream: (_model, context, options) => {
        seenTurns.push({
          sessionId: String(options?.sessionId ?? ""),
          systemPrompt: String(context.systemPrompt ?? ""),
          messages: structuredClone(context.messages),
        });
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const msg = makeAssistantReply("takeover done");
          stream.push({ type: "start", partial: msg });
          stream.push({ type: "done", reason: "stop", message: msg });
        });
        return stream;
      },
    },
  });
  await host2.start();
  t.after(() => host2.stop());

  await waitFor(() => seenTurns.some((x) => x.sessionId === takeoverSid) && !host2.sessions.get(takeoverSid)?.session.isStreaming);
  const takeoverTurn = seenTurns.find((x) => x.sessionId === takeoverSid)!;
  assert.equal(
    takeoverTurn.systemPrompt,
    assembleHecatosSystemPrompt({ basePrompt: "Takeover custom", role: "orchestrator", activeTools: [] }),
  );
  const serializedMsgs = JSON.stringify(takeoverTurn.messages);
  assert.match(serializedMsgs, /继续接替当前会话/);
  assert.doesNotMatch(serializedMsgs, /<untrusted_remote_event[^>]*>.*继续接替当前会话/);
});

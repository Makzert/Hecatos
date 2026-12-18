import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { AppliedFeed, type AppliedFact } from "./applied-feed.ts";
import { ManagedBrainHost } from "./host.ts";
import type { BrainLeadership, BrainStageStore, HostActivation, HostActivationRequest } from "./http-stage-store.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { ReplicaRuntime } from "./replica-runtime.ts";
import { MemoryStageStore, StageConflictError, stageHash, type CommittedStage, type Stage } from "./stage-store.ts";

function makeCommittedStage(sessionId: string, stageId: string, index: number): CommittedStage {
  const base: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId,
    sessionId,
    branchId: "main",
    kind: "user_message",
    payload: { role: "user", content: `msg-${stageId}` },
  };
  const stage: Stage = { ...base, contentHash: stageHash(base) };
  return {
    stage,
    receipt: { stageId, index, term: 1, head: index, contentHash: stage.contentHash },
  };
}

test("AppliedFeed handles compaction events and exempts compacted subagents on snapshot while still rejecting missing user facts", () => {
  const feed = new AppliedFeed();
  const userStage = makeCommittedStage("user-s1", "u-1", 1);
  const subStage = makeCommittedStage("subagent-0123456789abcdef0123456789abcdef", "sub-1", 2);
  const appliedTypes: string[] = [];

  feed.consume({
    type: "session",
    index: 1,
    session: { sessionId: "user-s1", branchId: "main", config: {} },
    stage: userStage.stage,
    receipt: userStage.receipt,
  }, (f) => appliedTypes.push(f.type));

  feed.consume({
    type: "stage",
    index: 2,
    session: { sessionId: subStage.stage.sessionId, branchId: "main", config: { subagent: { state: "retired" } } },
    stage: subStage.stage,
    receipt: subStage.receipt,
  }, (f) => appliedTypes.push(f.type));

  assert.equal(feed.catalog.has(subStage.stage.sessionId), true);

  // 1. Live compaction event clears subagent from catalog & stages
  feed.consume({
    type: "compaction",
    index: 3,
    compactedSessionIds: [subStage.stage.sessionId],
    compactedIndex: 3,
  }, (f) => appliedTypes.push(f.type));

  assert.equal(feed.catalog.has(subStage.stage.sessionId), false);
  assert.equal(feed.compactedIndex, 3);
  assert.deepEqual(appliedTypes, ["session", "stage", "compaction"]);

  // 2. Subsequent snapshot without the compacted subagent succeeds
  feed.consume({
    type: "snapshot",
    index: 4,
    compactedIndex: 3,
    sessions: [
      {
        sessionId: "user-s1",
        branchId: "main",
        config: {},
        index: 4,
        history: { head: 1, entries: [] },
        stages: [userStage],
        queue: { head: 1, steer: [], followUp: [], nextTurn: [], events: [], modes: { steer: "one-at-a-time", followUp: "one-at-a-time" }, modesInitialized: { steer: false, followUp: false } },
        leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 4, protocolVersion: 2 },
      },
    ],
  }, () => {});

  // 3. Disconnected feed receiving snapshot with compactedIndex exempts compacted subagents & deleted user sessions <= compactedIndex,
  //    but STILL rejects omitting a user stage above compactedIndex!
  const disconnectedFeed = new AppliedFeed();
  const userStageAfterCompaction = makeCommittedStage("user-s2", "u-5", 5);
  disconnectedFeed.consume({
    type: "stage",
    index: 1,
    stage: userStage.stage,
    receipt: userStage.receipt,
  }, () => {});
  disconnectedFeed.consume({
    type: "stage",
    index: 2,
    stage: subStage.stage,
    receipt: subStage.receipt,
  }, () => {});
  disconnectedFeed.consume({
    type: "stage",
    index: 5,
    stage: userStageAfterCompaction.stage,
    receipt: userStageAfterCompaction.receipt,
  }, () => {});

  // Omitting user-s2 (receipt.index 5 > compactedIndex 4) must STILL throw StageConflictError!
  assert.throws(() => {
    disconnectedFeed.consume({
      type: "snapshot",
      index: 6,
      compactedIndex: 4,
      sessions: [],
    }, () => {});
  }, /snapshot omitted confirmed fact/);

  // Keeping user-s1 & user-s2 while omitting compacted subagent (receipt.index 2 <= compactedIndex 4) succeeds!
  disconnectedFeed.consume({
    type: "snapshot",
    index: 6,
    compactedIndex: 4,
    sessions: [
      {
        sessionId: "user-s1",
        branchId: "main",
        config: {},
        index: 6,
        history: { head: 1, entries: [] },
        stages: [userStage],
        queue: { head: 1, steer: [], followUp: [], nextTurn: [], events: [], modes: { steer: "one-at-a-time", followUp: "one-at-a-time" }, modesInitialized: { steer: false, followUp: false } },
        leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 6, protocolVersion: 2 },
      },
      {
        sessionId: "user-s2",
        branchId: "main",
        config: {},
        index: 6,
        history: { head: 5, entries: [] },
        stages: [userStageAfterCompaction],
        queue: { head: 5, steer: [], followUp: [], nextTurn: [], events: [], modes: { steer: "one-at-a-time", followUp: "one-at-a-time" }, modesInitialized: { steer: false, followUp: false } },
        leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 6, protocolVersion: 2 },
      },
    ],
  }, () => {});
  assert.equal(disconnectedFeed.cursor, 6);
});

class LeaseMockStore extends MemoryStageStore implements BrainStageStore {
  nowMs = 1_700_000_000_000;
  info: BrainLeadership;
  ownerToken = "tok-incumbent";
  renewCalls = 0;
  failNextRenewWith409 = false;
  autoAdvanceIncumbentLease = false;
  bindRequests: HostActivationRequest[] = [];

  constructor() {
    super();
    this.info = {
      clusterId: randomUUID(),
      replicaId: "r1",
      role: "leader",
      ready: true,
      index: 1,
      term: 1,
      appliedIndex: 2,
      protocolVersion: 2,
      capabilities: ["host-activation-v1", "host-lease-v1"],
      serverNowUnixMs: this.nowMs,
      activation: {
        clusterId: "",
        replicaId: "r1",
        hostInstanceId: "incumbent-host",
        leadershipIndex: 1,
        term: 1,
        activationIndex: 2,
        leaseExpiresUnixMs: this.nowMs + 500,
      },
    };
    this.info.activation!.clusterId = this.info.clusterId;
  }

  async leadership(): Promise<BrainLeadership> {
    if (this.autoAdvanceIncumbentLease && this.info.activation) {
      this.info.activation.leaseExpiresUnixMs = (this.info.activation.leaseExpiresUnixMs ?? this.nowMs) + 4_000;
    }
    return structuredClone({ ...this.info, serverNowUnixMs: this.nowMs });
  }

  async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    this.bindRequests.push(structuredClone(request));
    const cur = this.info.activation;
    // Mirror brain-service/activation.go:147-153 idempotent lost-ACK retry for same active hostInstanceId.
    if (
      cur &&
      !cur.retired &&
      cur.hostInstanceId === request.hostInstanceId &&
      cur.term === request.term &&
      cur.leadershipIndex === request.leadershipIndex
    ) {
      return structuredClone({ ...cur, ownerToken: this.ownerToken });
    }
    if (cur && !cur.retired && request.expectedActivationIndex === undefined) {
      throw new StageConflictError("another host is bound; explicit replacement required");
    }
    if (request.expectedActivationIndex !== undefined) {
      if (!cur || cur.activationIndex !== request.expectedActivationIndex) {
        throw new StageConflictError("activation CAS conflict");
      }
      if (request.allowExpiredTakeover && !cur.retired && this.nowMs <= (cur.leaseExpiresUnixMs ?? 0)) {
        throw new StageConflictError("active host lease has not expired");
      }
    }
    const nextIdx = (cur?.activationIndex ?? 1) + 1;
    this.ownerToken = `tok-${nextIdx}`;
    const act: HostActivation = {
      clusterId: request.clusterId,
      replicaId: request.replicaId,
      hostInstanceId: request.hostInstanceId,
      leadershipIndex: request.leadershipIndex,
      term: request.term,
      activationIndex: nextIdx,
      ownerToken: this.ownerToken,
      leaseExpiresUnixMs: this.nowMs + (request.leaseTtlMs ?? 15_000),
    };
    this.info.activation = { ...act, ownerToken: undefined };
    return act;
  }

  async renewHost(ownerToken: string, leaseTtlMs?: number): Promise<HostActivation> {
    this.renewCalls++;
    if (this.failNextRenewWith409 || ownerToken !== this.ownerToken || !this.info.activation || this.info.activation.retired) {
      throw new StageConflictError("stale execution token");
    }
    this.info.activation.leaseExpiresUnixMs = this.nowMs + (leaseTtlMs ?? 15_000);
    return structuredClone(this.info.activation);
  }

  async retireHost(ownerToken: string): Promise<void> {
    if (ownerToken === this.ownerToken && this.info.activation) this.info.activation.retired = true;
  }
  async listSessions(): Promise<any[]> { return []; }
  async createSession(): Promise<any> { throw new Error("unused"); }
  async recoveryView(): Promise<any> { throw new Error("unused"); }
  async *applied() { return; }
}

test("ReplicaRuntime fails fast when incumbent lease is actively advancing", async () => {
  const store = new LeaseMockStore();
  // First leadership() returns initial lease; second poll advances leaseExpiresUnixMs -> proves incumbent alive
  let polls = 0;
  const origLeadership = store.leadership.bind(store);
  store.leadership = async () => {
    polls++;
    if (polls >= 2) store.autoAdvanceIncumbentLease = true;
    return origLeadership();
  };

  const runtime = new ReplicaRuntime(store, 3000, { takeoverPollIntervalMs: 25, leaseTtlMs: 2_000 });
  const startedAt = Date.now();
  await assert.rejects(() => runtime.start(500), /active host is alive and renewing its lease/);
  assert.ok(Date.now() - startedAt < 1000, "should fail fast as soon as incumbent lease advances");
  assert.equal(store.bindRequests.length, 1, "must NOT attempt allowExpiredTakeover against live incumbent");
});

test("ReplicaRuntime automatically takes over expired same-term lease, renews periodically, and retires immediately on renew 409", async () => {
  const store = new LeaseMockStore();
  // Advance server clock past incumbent lease on 2nd leadership() poll (simulating crashed incumbent)
  let polls = 0;
  const origLeadership = store.leadership.bind(store);
  store.leadership = async () => {
    polls++;
    if (polls >= 2) store.nowMs += 600;
    return origLeadership();
  };

  const runtime = new ReplicaRuntime(store, 3000, {
    takeoverPollIntervalMs: 25,
    leaseTtlMs: 5_000,
    leaseRenewIntervalMs: 60,
  });
  await runtime.start(500);
  try {
    assert.ok(runtime.ownerToken, "takeover should bind and yield ownerToken");
    assert.equal(store.bindRequests.length, 2);
    assert.equal(store.bindRequests[1].expectedActivationIndex, 2);
    assert.equal(store.bindRequests[1].allowExpiredTakeover, true);

    runtime.open(runtime.ownerToken!);
    assert.equal(runtime.executable, true);

    // Wait > leaseRenewIntervalMs and trigger check -> must renewHost
    await new Promise((r) => setTimeout(r, 80));
    await runtime.check(true);
    assert.ok(store.renewCalls >= 1, "expected periodic renewHost call");
    assert.equal(runtime.executable, true);

    // Simulate renew 409 (e.g. operator CAS replaced us) -> must close, emit single notify, and permanently retire!
    let notifyCount = 0;
    const off = runtime.onChange(() => { notifyCount++; });
    store.failNextRenewWith409 = true;
    await new Promise((r) => setTimeout(r, 80));
    await assert.rejects(() => runtime.check(true), StageConflictError);
    off();
    assert.equal(notifyCount, 1, "renew 409 must fire exactly one onChange notification");
    assert.equal(runtime.executable, false);
    assert.equal(runtime.ownerToken, undefined);
    await assert.rejects(() => runtime.start(500), /retired Host runtime cannot restart/);
  } finally {
    await runtime.stop().catch(() => {});
  }
});

test("ReplicaRuntime skips renewHost without host-lease-v1 capability and handles stale pre-bind race via leadership re-fetch", async () => {
  // 1. Older brain-service without host-lease-v1 must NOT call renewHost
  const legacyStore = new LeaseMockStore();
  legacyStore.info.capabilities = ["host-activation-v1"];
  legacyStore.info.activation = undefined;
  const legacyRuntime = new ReplicaRuntime(legacyStore, 3000, { leaseRenewIntervalMs: 50 });
  await legacyRuntime.start(500);
  try {
    await new Promise((r) => setTimeout(r, 70));
    await legacyRuntime.check(true);
    assert.equal(legacyStore.renewCalls, 0, "must not call renewHost when host-lease-v1 is absent");
  } finally {
    await legacyRuntime.stop().catch(() => {});
  }

  // 2. Stale pre-bind info (no activation initially, then incumbent binds & expires before bindHost) re-fetches leadership and takes over
  const raceStore = new LeaseMockStore();
  const realActivation = structuredClone(raceStore.info.activation!);
  let leadershipCalls = 0;
  const origLeadership = raceStore.leadership.bind(raceStore);
  raceStore.leadership = async () => {
    leadershipCalls++;
    if (leadershipCalls === 1) {
      return structuredClone({ ...raceStore.info, activation: undefined, serverNowUnixMs: raceStore.nowMs });
    }
    // Incumbent already expired by 2nd poll
    raceStore.info.activation = realActivation;
    raceStore.nowMs = (realActivation.leaseExpiresUnixMs ?? raceStore.nowMs) + 100;
    return origLeadership();
  };
  const raceRuntime = new ReplicaRuntime(raceStore, 3000, { takeoverPollIntervalMs: 25 });
  await raceRuntime.start(500);
  try {
    assert.ok(raceRuntime.ownerToken, "takeover should succeed after re-fetching leadership on stale pre-bind race");
    assert.equal(raceStore.bindRequests.length, 2);
    assert.equal(raceStore.bindRequests[1].allowExpiredTakeover, true);
  } finally {
    await raceRuntime.stop().catch(() => {});
  }

  // 3. P0-3 regression: hostLeaseRemainingMs === 0 triggers takeover, and a boundary 409 ("lease has not expired") retries instead of aborting start()!
  const boundaryStore = new LeaseMockStore();
  let boundaryPolls = 0;
  let injectedBoundary409 = false;
  const origBoundaryLeadership = boundaryStore.leadership.bind(boundaryStore);
  boundaryStore.leadership = async () => {
    boundaryPolls++;
    const base = await origBoundaryLeadership();
    // Simulate monotonic relative hostLeaseRemainingMs: >0 on poll 1, 0 from poll 2 onward
    return { ...base, hostLeaseRemainingMs: boundaryPolls < 2 ? 40 : 0 };
  };
  const origBoundaryBind = boundaryStore.bindHost.bind(boundaryStore);
  boundaryStore.bindHost = async (req) => {
    if (req.allowExpiredTakeover && !injectedBoundary409) {
      injectedBoundary409 = true;
      throw new StageConflictError(JSON.stringify({ error: "active host lease has not expired" }));
    }
    if (req.allowExpiredTakeover) {
      boundaryStore.nowMs = (boundaryStore.info.activation?.leaseExpiresUnixMs ?? boundaryStore.nowMs) + 10;
    }
    return origBoundaryBind(req);
  };
  const boundaryRuntime = new ReplicaRuntime(boundaryStore, 3000, { takeoverPollIntervalMs: 20 });
  await boundaryRuntime.start(500);
  try {
    assert.equal(injectedBoundary409, true);
    assert.ok(boundaryRuntime.ownerToken, "boundary 409 must retry and succeed instead of aborting start()");
  } finally {
    await boundaryRuntime.stop().catch(() => {});
  }
});

test("AppliedFeed snapshot exempts pre-compaction stages of lazily recreated runtime:mcp-exec sessions", () => {
  const feed = new AppliedFeed();
  const oldMcp = makeCommittedStage("runtime:mcp-exec:node-a", "mcp-old-1", 2);
  const newMcp = makeCommittedStage("runtime:mcp-exec:node-a", "mcp-new-1", 6);
  feed.consume({ type: "stage", index: 2, stage: oldMcp.stage, receipt: oldMcp.receipt }, () => {});
  // Stream reconnects after compaction at index 4 and lazy recreation at index 6
  feed.consume({
    type: "snapshot",
    index: 6,
    compactedIndex: 4,
    sessions: [
      {
        sessionId: "runtime:mcp-exec:node-a",
        branchId: "main",
        config: {},
        createdIndex: 5,
        index: 6,
        history: { head: 6, entries: [] },
        stages: [newMcp],
        queue: { head: 6, steer: [], followUp: [], nextTurn: [], events: [], modes: { steer: "one-at-a-time", followUp: "one-at-a-time" }, modesInitialized: { steer: false, followUp: false } },
        leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 6, protocolVersion: 2 },
      },
    ],
  }, () => {});
  assert.equal(feed.cursor, 6);
});

test("Pure-A [P1-6]: AppliedFeed rejects snapshot omitting confirmed stage for same-incarnation runtime:mcp-exec and runtime:mcp-ctrl", () => {
  for (const sid of ["runtime:mcp-exec:node-a", "runtime:mcp-ctrl:node-a"]) {
    const feed = new AppliedFeed();
    const confirmed = makeCommittedStage(sid, `${sid}-st-2`, 2);
    feed.consume({ type: "stage", index: 2, stage: confirmed.stage, receipt: confirmed.receipt }, () => {});
    assert.throws(
      () => {
        feed.consume(
          {
            type: "snapshot",
            index: 6,
            compactedIndex: 4,
            sessions: [
              {
                sessionId: sid,
                branchId: "main",
                config: {},
                createdIndex: 1,
                index: 6,
                history: { head: 2, entries: [] },
                stages: [],
                queue: {
                  head: 2,
                  steer: [],
                  followUp: [],
                  nextTurn: [],
                  events: [],
                  modes: { steer: "one-at-a-time", followUp: "one-at-a-time" },
                  modesInitialized: { steer: false, followUp: false },
                },
                leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 6, protocolVersion: 2 },
              },
            ],
          },
          () => {},
        );
      },
      /snapshot omitted confirmed fact/,
      `same-incarnation ${sid} (createdIndex: 1 <= receipt.index: 2) must reject missing confirmed stage`,
    );
  }
});

test("ManagedBrainHost.compactEligibleHistory invokes compactHistory for retired subagents and skips no-op passes", async () => {
  const store = new MemoryBrainStageStore();
  let compactCalls: Array<{ sessionIds?: string[]; minRetainedTerm?: number }> = [];
  const origCompact = store.compactHistory.bind(store);
  store.compactHistory = async (req, token) => {
    compactCalls.push(structuredClone(req));
    return origCompact(req, token);
  };
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    llmProvider: {
      getModel: () => ({ id: "m1", name: "m1", provider: "p1", api: "openai-completions", baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 } as any),
      listModels: () => [],
      listAvailableModels: async () => [],
      checkAuth: async () => true,
      getAuth: async () => undefined,
      getSupportedThinkingLevels: () => ["off"],
      stream: () => { throw new Error("unused"); },
    },
  });
  await host.start();
  try {
    // Post-reconcile compaction should have run once for term=1 pruning
    await host.compactEligibleHistory();
    assert.ok(compactCalls.length >= 1);
    const beforeNoop = compactCalls.length;
    // Second call with no retired subagents and same term must be a no-op
    await host.compactEligibleHistory();
    assert.equal(compactCalls.length, beforeNoop, "expected no-op compaction call to be skipped");

    // Seed a retired subagent and trigger compaction
    const subId = "subagent-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await store.createSession(subId, { subagent: { state: "retired" } }, host.runtime.ownerToken!);
    await host.compactEligibleHistory();
    assert.equal(compactCalls.length, beforeNoop + 1);
    assert.deepEqual(compactCalls.at(-1)?.sessionIds, [subId]);
    const remaining = await store.listSessions();
    assert.equal(remaining.some((s) => s.sessionId === subId), false);
  } finally {
    await host.stop();
  }
});

test("ReplicaRuntime autoRebindOnLeaseExpiry cleanly re-incarnates on lease expiry, handles lost-ACK idempotently, and retires with notification on takeover/conflict", async () => {
  // 1. Happy path + immediate renew when server reports hostLeaseRemainingMs === 0
  const store = new LeaseMockStore();
  store.info.activation = undefined;
  let expireNextRenew = false;
  let forceZeroRemaining = false;
  const origLeadership = store.leadership.bind(store);
  store.leadership = async () => {
    const base = await origLeadership();
    return forceZeroRemaining ? { ...base, hostLeaseRemainingMs: 0 } : base;
  };
  const origRenew = store.renewHost.bind(store);
  store.renewHost = async (token, ttl) => {
    if (expireNextRenew) {
      expireNextRenew = false;
      throw new StageConflictError(JSON.stringify({ code: "STAGE_COMMIT_CONFLICT", message: "host activation lease has expired" }));
    }
    return origRenew(token, ttl);
  };

  const runtime = new ReplicaRuntime(store, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    autoRebindOnLeaseExpiry: true,
  });
  await runtime.start(500);
  try {
    const firstToken = runtime.ownerToken!;
    const firstFence = runtime.fenceToken!;
    const firstInstance = runtime.hostInstanceId;
    runtime.open(firstToken);
    assert.equal(runtime.executable, true);

    // Server signals hostLeaseRemainingMs === 0 BEFORE 20s renew interval -> must immediately renew & hit expired 409!
    let changes = 0;
    const off = runtime.onChange(() => { changes++; });
    forceZeroRemaining = true;
    expireNextRenew = true;
    await assert.rejects(() => runtime.check(true), /host activation lease has expired/);
    assert.equal(runtime.executable, false);
    assert.equal(runtime.isRetired, false, "lease expiry with autoRebindOnLeaseExpiry must not permanently retire");
    assert.equal(runtime.ownerToken, undefined);
    assert.notEqual(runtime.hostInstanceId, firstInstance, "must rotate hostInstanceId before rebind");
    assert.equal(changes, 1, "expiry must fire onChange so ManagedBrainHost tears down old incarnation");

    // Next check re-binds via expectedActivationIndex + allowExpiredTakeover
    store.nowMs = ((store.info.activation as any)?.leaseExpiresUnixMs ?? store.nowMs) + 10;
    forceZeroRemaining = false;
    await runtime.check(true);
    off();
    assert.equal(runtime.isRetired, false);
    assert.ok(runtime.ownerToken && runtime.ownerToken !== firstToken);
    assert.notEqual(runtime.fenceToken, firstFence, "new incarnation must strictly advance fenceToken");
    assert.equal(changes, 2, "successful rebind must fire onChange for reconciliation");
    const lastBind = store.bindRequests.at(-1)!;
    assert.equal(lastBind.allowExpiredTakeover, true);
    assert.equal(lastBind.expectedActivationIndex, 2);
  } finally {
    await runtime.stop().catch(() => {});
  }

  // 2. Lost-ACK during rebind reconciles idempotently without falsely retiring
  const lostAckStore = new LeaseMockStore();
  lostAckStore.info.activation = undefined;
  let expireLostAck = false;
  let dropRebindAck = false;
  let lostAckZeroRem = false;
  const origLostLead = lostAckStore.leadership.bind(lostAckStore);
  lostAckStore.leadership = async () => {
    const base = await origLostLead();
    return lostAckZeroRem ? { ...base, hostLeaseRemainingMs: 0 } : base;
  };
  const origLostRenew = lostAckStore.renewHost.bind(lostAckStore);
  lostAckStore.renewHost = async (token, ttl) => {
    if (expireLostAck) {
      expireLostAck = false;
      throw new StageConflictError("host activation lease has expired");
    }
    return origLostRenew(token, ttl);
  };
  const origLostBind = lostAckStore.bindHost.bind(lostAckStore);
  lostAckStore.bindHost = async (req) => {
    const res = await origLostBind(req);
    if (dropRebindAck && req.allowExpiredTakeover) {
      dropRebindAck = false;
      throw new Error("simulated lost HTTP ACK after commit");
    }
    return res;
  };
  const lostAckRuntime = new ReplicaRuntime(lostAckStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    autoRebindOnLeaseExpiry: true,
  });
  await lostAckRuntime.start(500);
  try {
    lostAckRuntime.open(lostAckRuntime.ownerToken!);
    lostAckZeroRem = true;
    expireLostAck = true;
    await assert.rejects(() => lostAckRuntime.check(true), /host activation lease has expired/);
    lostAckZeroRem = false;
    lostAckStore.nowMs = ((lostAckStore.info.activation as any)?.leaseExpiresUnixMs ?? lostAckStore.nowMs) + 10;
    dropRebindAck = true;
    await assert.rejects(() => lostAckRuntime.check(true), /simulated lost HTTP ACK/);
    assert.equal(lostAckRuntime.isRetired, false);
    // Next tick sees server activation with our own pendingBinding.hostInstanceId -> must reconcile idempotently!
    await lostAckRuntime.check(true);
    assert.equal(lostAckRuntime.isRetired, false);
    assert.ok(lostAckRuntime.ownerToken);
  } finally {
    await lostAckRuntime.stop().catch(() => {});
  }

  // 3. Another host replaces expired activation before Tick 2 -> must retire AND notify even though before === undefined!
  const stolenStore = new LeaseMockStore();
  stolenStore.info.activation = undefined;
  let expireStolen = false;
  let stolenZeroRem = false;
  const origStolenLead = stolenStore.leadership.bind(stolenStore);
  stolenStore.leadership = async () => {
    const base = await origStolenLead();
    return stolenZeroRem ? { ...base, hostLeaseRemainingMs: 0 } : base;
  };
  const origStolenRenew = stolenStore.renewHost.bind(stolenStore);
  stolenStore.renewHost = async (token, ttl) => {
    if (expireStolen) {
      expireStolen = false;
      throw new StageConflictError("host activation lease has expired");
    }
    return origStolenRenew(token, ttl);
  };
  const stolenRuntime = new ReplicaRuntime(stolenStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    autoRebindOnLeaseExpiry: true,
  });
  await stolenRuntime.start(500);
  try {
    stolenRuntime.open(stolenRuntime.ownerToken!);
    const retiredEvents: boolean[] = [];
    const off = stolenRuntime.onChange(() => { retiredEvents.push(stolenRuntime.isRetired); });
    stolenZeroRem = true;
    expireStolen = true;
    await assert.rejects(() => stolenRuntime.check(true), /host activation lease has expired/);
    assert.deepEqual(retiredEvents, [false]);
    // Another host takes over activationIndex 2 -> 99
    stolenZeroRem = false;
    stolenStore.info.activation = {
      ...stolenStore.info.activation!,
      hostInstanceId: "other-host",
      activationIndex: 99,
      leaseExpiresUnixMs: stolenStore.nowMs + 60_000,
    };
    await assert.rejects(() => stolenRuntime.check(true), /another host replaced expired activation/);
    off();
    assert.equal(stolenRuntime.isRetired, true);
    assert.deepEqual(retiredEvents, [false, true], "retirement on Tick 2 must emit onChange even when before token is undefined");
  } finally {
    await stolenRuntime.stop().catch(() => {});
  }

  // 4. "stale execution token" STILL permanently retires immediately even when autoRebindOnLeaseExpiry === true
  const staleStore = new LeaseMockStore();
  staleStore.info.activation = undefined;
  const staleRuntime = new ReplicaRuntime(staleStore, 3000, {
    leaseTtlMs: 5_000,
    leaseRenewIntervalMs: 50,
    autoRebindOnLeaseExpiry: true,
  });
  await staleRuntime.start(500);
  try {
    staleRuntime.open(staleRuntime.ownerToken!);
    staleStore.failNextRenewWith409 = true;
    await new Promise((r) => setTimeout(r, 70));
    await assert.rejects(() => staleRuntime.check(true), /stale execution token/);
    assert.equal(staleRuntime.isRetired, true);
  } finally {
    await staleRuntime.stop().catch(() => {});
  }

  // 5. Leadership (term, index) change before Tick 2 clears expiredLeaseRebind and performs normal new-term bind
  const newTermStore = new LeaseMockStore();
  newTermStore.info.activation = undefined;
  let expireNewTerm = false;
  let newTermZeroRem = false;
  const origNewTermLead = newTermStore.leadership.bind(newTermStore);
  newTermStore.leadership = async () => {
    const base = await origNewTermLead();
    return newTermZeroRem ? { ...base, hostLeaseRemainingMs: 0 } : base;
  };
  const origNewTermRenew = newTermStore.renewHost.bind(newTermStore);
  newTermStore.renewHost = async (token, ttl) => {
    if (expireNewTerm) {
      expireNewTerm = false;
      throw new StageConflictError("host activation lease has expired");
    }
    return origNewTermRenew(token, ttl);
  };
  const newTermRuntime = new ReplicaRuntime(newTermStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    autoRebindOnLeaseExpiry: true,
  });
  await newTermRuntime.start(500);
  try {
    newTermRuntime.open(newTermRuntime.ownerToken!);
    newTermZeroRem = true;
    expireNewTerm = true;
    await assert.rejects(() => newTermRuntime.check(true), /host activation lease has expired/);
    // Simulate new Raft term where old activation is retired
    newTermZeroRem = false;
    newTermStore.info.term = 2;
    newTermStore.info.index = 50;
    newTermStore.info.activation = {
      ...newTermStore.info.activation!,
      activationIndex: 49,
      retired: true,
    };
    await newTermRuntime.check(true);
    assert.equal(newTermRuntime.isRetired, false);
    assert.ok(newTermRuntime.ownerToken);
    const bindReq = newTermStore.bindRequests.at(-1)!;
    assert.equal(bindReq.term, 2);
    assert.equal(bindReq.expectedActivationIndex, undefined, "new term must not send stale expectedActivationIndex");
    assert.equal(bindReq.allowExpiredTakeover, undefined);
  } finally {
    await newTermRuntime.stop().catch(() => {});
  }

  // 6. Another host replaces expired activation AND retires before Tick 2 -> must still permanently retire
  const retiredTakeoverStore = new LeaseMockStore();
  retiredTakeoverStore.info.activation = undefined;
  let expireRetiredTakeover = false;
  let retiredTakeoverZeroRem = false;
  const origRetiredLead = retiredTakeoverStore.leadership.bind(retiredTakeoverStore);
  retiredTakeoverStore.leadership = async () => {
    const base = await origRetiredLead();
    return retiredTakeoverZeroRem ? { ...base, hostLeaseRemainingMs: 0 } : base;
  };
  const origRetiredRenew = retiredTakeoverStore.renewHost.bind(retiredTakeoverStore);
  retiredTakeoverStore.renewHost = async (token, ttl) => {
    if (expireRetiredTakeover) {
      expireRetiredTakeover = false;
      throw new StageConflictError("host activation lease has expired");
    }
    return origRetiredRenew(token, ttl);
  };
  const retiredTakeoverRuntime = new ReplicaRuntime(retiredTakeoverStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    autoRebindOnLeaseExpiry: true,
  });
  await retiredTakeoverRuntime.start(500);
  try {
    retiredTakeoverRuntime.open(retiredTakeoverRuntime.ownerToken!);
    const bindsBefore = retiredTakeoverStore.bindRequests.length;
    retiredTakeoverZeroRem = true;
    expireRetiredTakeover = true;
    await assert.rejects(() => retiredTakeoverRuntime.check(true), /host activation lease has expired/);
    // Host B takes over (2 -> 5) and exits cleanly (retired: true) in the same (term, leadershipIndex)
    retiredTakeoverZeroRem = false;
    retiredTakeoverStore.info.activation = {
      ...retiredTakeoverStore.info.activation!,
      hostInstanceId: "host-B",
      activationIndex: 5,
      retired: true,
    };
    await assert.rejects(() => retiredTakeoverRuntime.check(true), /another host replaced expired activation/);
    assert.equal(retiredTakeoverRuntime.isRetired, true);
    assert.equal(
      retiredTakeoverStore.bindRequests.length,
      bindsBefore,
      "must not issue an unguarded bindHost after another host took over and retired",
    );
  } finally {
    await retiredTakeoverRuntime.stop().catch(() => {});
  }
});

test("ReplicaRuntime refreshes leaseDeadlineMonoMs from leadership BEFORE shouldRenew and transient grace", async () => {
  // Expired lease fail-closed: server confirms hostLeaseRemainingMs === 0 and renewHost fails transiently -> must fail closed immediately
  const failClosedStore = new LeaseMockStore();
  failClosedStore.info.activation = undefined;
  let remainingOverride: number | undefined;
  let failNextRenewTransient = false;
  const origLead = failClosedStore.leadership.bind(failClosedStore);
  failClosedStore.leadership = async () => {
    const base = await origLead();
    return remainingOverride !== undefined ? { ...base, hostLeaseRemainingMs: remainingOverride } : base;
  };
  const origRenew = failClosedStore.renewHost.bind(failClosedStore);
  failClosedStore.renewHost = async (token, ttl) => {
    if (failNextRenewTransient) {
      failNextRenewTransient = false;
      throw new Error("HTTP 503 transient outage");
    }
    return origRenew(token, ttl);
  };
  const runtimeA = new ReplicaRuntime(failClosedStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
    transientPollFailureLimit: 3,
    autoRebindOnLeaseExpiry: true,
  });
  await runtimeA.start(500);
  try {
    runtimeA.open(runtimeA.ownerToken!);
    assert.equal(runtimeA.executable, true);
    remainingOverride = 0;
    failNextRenewTransient = true;
    await assert.rejects(() => runtimeA.check(true), /HTTP 503 transient outage/);
    assert.equal(
      runtimeA.executable,
      false,
      "server-confirmed expired lease (hostLeaseRemainingMs=0) + failed renew MUST fail closed without transient grace",
    );
  } finally {
    await runtimeA.stop().catch(() => {});
  }

  // Proactive renewal: server reports hostLeaseRemainingMs within safetyMarginMs (400ms <= 1000ms) -> must renew on the same tick
  const proactiveStore = new LeaseMockStore();
  proactiveStore.info.activation = undefined;
  let nearExpiryRemaining: number | undefined;
  const origProactiveLead = proactiveStore.leadership.bind(proactiveStore);
  proactiveStore.leadership = async () => {
    const base = await origProactiveLead();
    return nearExpiryRemaining !== undefined ? { ...base, hostLeaseRemainingMs: nearExpiryRemaining } : base;
  };
  const runtimeB = new ReplicaRuntime(proactiveStore, 3000, {
    leaseTtlMs: 60_000,
    leaseRenewIntervalMs: 20_000,
  });
  await runtimeB.start(500);
  try {
    runtimeB.open(runtimeB.ownerToken!);
    const renewsBefore = proactiveStore.renewCalls;
    nearExpiryRemaining = 400;
    await runtimeB.check(true);
    assert.equal(
      proactiveStore.renewCalls,
      renewsBefore + 1,
      "must proactively renew on the same tick when server reports hostLeaseRemainingMs <= safetyMarginMs",
    );
    assert.equal(runtimeB.executable, true);
  } finally {
    await runtimeB.stop().catch(() => {});
  }
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, ModelsError } from "@earendil-works/pi-ai";
import type { NodeConfig } from "../gateway/node-client.ts";
import { setNodesConfigProvider } from "../gateway/nodes-config.ts";
import { AppliedFeed } from "./applied-feed.ts";
import { convertHistoryToLlmMessages } from "./brain-session.ts";
import { appendUntrustedRemoteEventRule, UNTRUSTED_REMOTE_EVENT_RULE } from "../hecatos-context.ts";
import { CommittedProjection, committedMessageReceipt, formalMessageId } from "./committed-projection.ts";
import { createBrainHostServer, ManagedBrainHost } from "./host.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { decryptCredentialRecord } from "./llm-provider.ts";
import type { LlmProvider } from "./llm-provider.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { MemoryStageStore, StageCommitUnavailableError, StageConflictError, stageHash, type CommittedStage, type Stage } from "./stage-store.ts";
import { getSharedGatewayServices } from "../node-gateway.ts";
import { withToolStageContext } from "./managed-runtime.ts";
import { bgRetentionHoldId } from "../gateway/watchers/bg-format.ts";

const TEST_MODEL: Model<Api> = {
  id: "claude-test",
  name: "Claude Test",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "http://127.0.0.1:1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};

function makeAssistantReply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeFakeLlmProvider(onStream?: (context: any) => string): LlmProvider {
  return {
    getModel: (provider, id) => (provider === TEST_MODEL.provider && id === TEST_MODEL.id ? TEST_MODEL : undefined),
    listModels: () => [TEST_MODEL],
    listAvailableModels: async () => [TEST_MODEL],
    checkAuth: async () => true,
    getAuth: async () => undefined,
    getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
    stream: (_model, context) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const text = onStream ? onStream(context) : "ok";
        const msg = makeAssistantReply(text);
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: "stop", message: msg });
      });
      return stream;
    },
  };
}

function makeStage(
  sessionId: string,
  stageId: string,
  kind: Stage["kind"],
  payload: unknown,
  historyDelta?: unknown,
): Stage {
  const base: Omit<Stage, "contentHash"> = {
    schemaVersion: 1,
    stageId,
    sessionId,
    branchId: "main",
    kind,
    payload,
    ...(historyDelta !== undefined ? { historyDelta } : {}),
  };
  return { ...base, contentHash: stageHash(base) };
}

function makeCommitted(stage: Stage, index: number): CommittedStage {
  return {
    stage,
    receipt: { stageId: stage.stageId, index, term: 1, head: index, contentHash: stage.contentHash },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for condition");
}


test("P0-1 & P0-5: CommittedProjection places summaryMessage at history[0], preserves CompactedBaseConfig, and exempts superseded checkpoints", () => {
  const proj = new CommittedProjection("s1", { model: { provider: "openai", id: "gpt-4o" } });
  const c1 = makeCommitted(makeStage("s1", "cfg-1", "context_change", { action: "set_model", model: { provider: "anthropic", id: "claude-sonnet" } }), 1);
  const c2 = makeCommitted(makeStage("s1", "cfg-2", "context_change", { action: "set_thinking_level", thinkingLevel: "high" }), 2);
  const u1 = makeCommitted(makeStage("s1", "u1", "user_message", { text: "t1" }, { role: "user", content: "t1", timestamp: 10 }), 3);
  const a1 = makeCommitted(makeStage("s1", "a1", "assistant_message", { text: "r1" }, { role: "assistant", content: [{ type: "text", text: "r1" }], timestamp: 11 }), 4);
  const u2 = makeCommitted(makeStage("s1", "u2", "user_message", { text: "t2" }, { role: "user", content: "t2", timestamp: 20 }), 5);
  const a2 = makeCommitted(makeStage("s1", "a2", "assistant_message", { text: "r2" }, { role: "assistant", content: [{ type: "text", text: "r2" }], timestamp: 21 }), 6);

  for (const s of [c1, c2, u1, a1, u2, a2]) proj.applyCommittedStage(s);
  assert.equal(proj.config.thinkingLevel, "high");
  assert.equal(proj.history.length, 4);

  const summary1 = { role: "custom", customType: "context-compaction", content: "Summary 1", display: true, timestamp: 30 };
  const cp1 = makeCommitted(makeStage("s1", "cp-1", "compaction_checkpoint", { pruneUpToIndex: 4, summaryMessage: summary1 }), 7);
  proj.applyCompaction(cp1, 4);

  assert.equal(proj.index, 7);
  assert.equal(proj.compactedBeforeIndex, 4);
  assert.equal(proj.history.length, 3);
  assert.equal(proj.history[0].customType, "context-compaction");
  assert.equal(proj.history[0].content, "Summary 1");
  assert.equal(committedMessageReceipt(proj.history[0])?.messageId, formalMessageId("cp-1"));
  assert.equal(proj.history[1].content, "t2");
  assert.equal(proj.config.thinkingLevel, "high");
  assert.equal(proj.config.model.id, "claude-sonnet");

  // Second compaction via installSnapshot where cp-1 (index 7 > cut2=6) was superseded by cp-2 (index 9).
  const u3 = makeCommitted(makeStage("s1", "u3", "user_message", { text: "t3" }, { role: "user", content: "t3", timestamp: 40 }), 8);
  const summary2 = { role: "custom", customType: "context-compaction", content: "Summary 2", display: true, timestamp: 50 };
  const cp2 = makeCommitted(makeStage("s1", "cp-2", "compaction_checkpoint", { pruneUpToIndex: 6, summaryMessage: summary2 }), 9);
  proj.installSnapshot([u3, cp2], { model: { provider: "anthropic", id: "claude-sonnet" }, thinkingLevel: "high" }, 9, 6, {
    model: { provider: "anthropic", id: "claude-sonnet" },
    thinkingLevel: "high",
  });
  assert.equal(proj.history.length, 2);
  assert.equal(proj.history[0].content, "Summary 2");
  assert.equal(proj.history[1].content, "t3");
  assert.equal(proj.config.thinkingLevel, "high");

  // Omitting retained u3 (index 8 > compactedBeforeIndex 6) MUST still throw!
  assert.throws(() => {
    proj.installSnapshot([cp2], { model: { provider: "anthropic", id: "claude-sonnet" }, thinkingLevel: "high" }, 9, 6);
  }, /snapshot omitted confirmed stage/);
});

test("P0-2: AppliedFeed handles session_compacted, session_deleted, credentials, and snapshot exemptions", () => {
  const feed = new AppliedFeed();
  const u1 = makeCommitted(makeStage("s1", "u1", "user_message", { text: "m1" }, { role: "user", content: "m1" }), 1);
  const u2 = makeCommitted(makeStage("s1", "u2", "user_message", { text: "m2" }, { role: "user", content: "m2" }), 2);
  feed.consume({ type: "stage", index: 1, stage: u1.stage, receipt: u1.receipt }, () => {});
  feed.consume({ type: "stage", index: 2, stage: u2.stage, receipt: u2.receipt }, () => {});

  const cp1 = makeCommitted(
    makeStage("s1", "cp-1", "compaction_checkpoint", { pruneUpToIndex: 1, summaryMessage: { role: "custom", customType: "context-compaction", content: "S1", display: true } }),
    3,
  );
  feed.consume({
    type: "session_compacted",
    index: 3,
    sessionId: "s1",
    stage: cp1.stage,
    receipt: cp1.receipt,
    compactedBeforeIndex: 1,
  }, () => {});
  assert.equal(feed.compactedBeforeBySession.get("s1"), 1);

  // Snapshot after a second compaction superseding cp-1 (index 3 > pruneUpTo=2) with cp-2 (index 5) succeeds cleanly!
  const u3 = makeCommitted(makeStage("s1", "u3", "user_message", { text: "m3" }, { role: "user", content: "m3" }), 4);
  const cp2 = makeCommitted(
    makeStage("s1", "cp-2", "compaction_checkpoint", { pruneUpToIndex: 2, summaryMessage: { role: "custom", customType: "context-compaction", content: "S2", display: true } }),
    5,
  );
  feed.consume({
    type: "snapshot",
    index: 5,
    sessions: [
      {
        sessionId: "s1",
        branchId: "main",
        config: {},
        compactedBeforeIndex: 2,
        index: 5,
        history: { head: 5, entries: [] },
        stages: [u3, cp2],
        queue: { head: 5, steer: [], followUp: [], nextTurn: [], events: [], modes: { steer: "one-at-a-time", followUp: "one-at-a-time" }, modesInitialized: { steer: false, followUp: false } },
        leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 5, protocolVersion: 2 },
      },
    ],
  }, () => {});
  assert.equal(feed.cursor, 5);

  // Credentials event updates credentialsRegistry without throwing.
  feed.consume({
    type: "credentials",
    index: 6,
    credentialsRegistry: { credentialsVersion: 1, credentialsMigrated: true, credentials: [] },
  }, () => {});
  assert.equal((feed.credentialsRegistry as any).credentialsVersion, 1);

  // Live session_deleted clears s1 so subsequent empty snapshot succeeds!
  feed.consume({ type: "session_deleted", index: 7, sessionId: "s1", compactedIndex: 7 }, () => {});
  assert.equal(feed.catalog.has("s1"), false);
  feed.consume({ type: "snapshot", index: 8, compactedIndex: 7, sessions: [] }, () => {});
  assert.equal(feed.cursor, 8);
});

test("P1-1: convertHistoryToLlmMessages merges trusted compaction/user turns while separating user from non-compaction custom events via synthetic assistant boundary", () => {
  const converted = convertHistoryToLlmMessages([
    { role: "custom", customType: "context-compaction", content: "Earlier summary", timestamp: 10 },
    { role: "user", content: [{ type: "text", text: "Follow-up question" }], timestamp: 20 },
    { role: "assistant", content: [{ type: "text", text: "Answer" }], timestamp: 30 },
    { role: "user", content: "Next turn", timestamp: 40 },
    { role: "custom", customType: "note", content: "Extra note", timestamp: 50 },
  ]);
  assert.equal(converted.length, 5);
  assert.equal(converted[0].role, "user");
  assert.equal(Array.isArray(converted[0].content), true);
  assert.equal((converted[0].content as any[]).length, 2);
  assert.equal((converted[0].content as any[])[0].text, "Earlier summary");
  assert.equal((converted[0].content as any[])[1].text, "Follow-up question");
  assert.equal(converted[1].role, "assistant");
  assert.equal(converted[2].role, "user");
  assert.equal(converted[2].content, "Next turn");
  assert.equal(converted[3].role, "assistant");
  assert.equal((converted[3] as any).api, "hecatos-synthetic");
  assert.equal((converted[3] as any).provider, "hecatos");
  assert.equal((converted[3] as any).model, "remote-event-boundary");
  assert.equal((converted[3] as any).stopReason, "stop");
  assert.equal(converted[3].timestamp, 50);
  assert.deepEqual(converted[3].content, [{ type: "text", text: "[External event boundary — the user's request has not been answered yet]" }]);
  assert.equal(converted[4].role, "user");
  assert.equal((converted[4].content as any[]).length, 1);
  assert.match((converted[4].content as any[])[0].text, /<untrusted_remote_event type="note">\nExtra note\n<\/untrusted_remote_event>/);
});

test("P0-7: StageCoordinator.compactContext serializes on branch lane and synchronously advances heads", async () => {
  const store = new MemoryStageStore();
  store.setOwner("s1", "tok");
  const coordinator = new StageCoordinator(store, "tok");
  const r1 = await coordinator.commit("s1", "main", "user_message", { text: "u1" }, { role: "user", content: "u1" });
  await coordinator.commit("s1", "main", "assistant_message", { text: "a1" }, { role: "assistant", content: [{ type: "text", text: "a1" }] });
  let compactedEvents = 0;
  coordinator.onCompacted(() => { compactedEvents++; });
  const cpRes = await coordinator.compactContext(
    "s1",
    "main",
    r1.index,
    { role: "custom", customType: "context-compaction", content: "Digest", display: true },
  );
  assert.equal(compactedEvents, 1);
  assert.equal(cpRes.removedStages, 1);
  // Next commit MUST succeed immediately without branch head mismatch!
  const rNext = await coordinator.commit("s1", "main", "user_message", { text: "u2" }, { role: "user", content: "u2" });
  assert.ok(rNext.head > cpRes.receipt.head);
});

test("P1-4: BrainSession auto-triggers compaction_checkpoint, prunes old stages, avoids looping, and pushes AG-UI STATE_SNAPSHOT over SSE", async () => {
  const store = new MemoryBrainStageStore();
  let llmCalls = 0;
  let summaryCalls = 0;
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    maxHotMessages: 8,
    llmProvider: makeFakeLlmProvider((ctx) => {
      if (String(ctx.systemPrompt ?? "").includes("Summarize the following earlier conversation turns")) {
        summaryCalls++;
        return "LLM generated summary of turns 1..4";
      }
      llmCalls++;
      return `reply-${llmCalls}`;
    }),
  });
  await host.start();
  const server = createBrainHostServer(host, "sec");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const sseAbort = new AbortController();
  const sseSnapshots: any[] = [];
  let sseTask: Promise<void> | undefined;

  try {
    const sid = await host.createSession({ model: TEST_MODEL });
    // Connect AG-UI SSE client to verify live STATE_SNAPSHOT push upon compaction.
    const sseResp = await fetch(`${baseUrl}/sessions/${sid}/events`, {
      headers: { authorization: "Bearer sec" },
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    sseTask = (async () => {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (dataLine) {
              const ev = JSON.parse(dataLine.slice(6));
              if (ev.type === "STATE_SNAPSHOT") sseSnapshots.push(ev);
            }
          }
        }
      } catch { /* aborted */ }
    })();

    await waitFor(() => sseSnapshots.length >= 1);

    // Run 6 user turns -> >8 messages -> turn 6 triggers auto compaction_checkpoint!
    for (let turn = 1; turn <= 6; turn++) {
      const targetCalls = turn;
      await host.admit(sid, `prompt turn ${turn}`, `op-turn-${turn}`, 1000 + turn * 10);
      await waitFor(() => llmCalls >= targetCalls && !host.sessions.get(sid)?.session.isStreaming);
    }

    assert.ok(summaryCalls >= 1, "expected LLM summary call during auto compaction");
    const view = await store.recoveryView(sid);
    assert.ok((view.compactedBeforeIndex ?? 0) > 0, "expected compactedBeforeIndex > 0");
    assert.equal((view.history.entries[0] as any)?.customType, "context-compaction");
    assert.equal((view.history.entries[0] as any)?.content, "LLM generated summary of turns 1..4");
    assert.ok(view.stages.some((s) => s.stage.kind === "compaction_checkpoint"));
    await waitFor(() => sseSnapshots.some((snap) => snap.snapshot?.history?.entries?.[0]?.customType === "context-compaction"));
  } finally {
    sseAbort.abort();
    await sseTask?.catch(() => {});
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await host.stop();
  }
});

test("P0-3, P1-2, P1-3: Cold/hot lazy load on reconcile, safe LRU eviction, DELETE /sessions/:id, and maxUserSessions auto-prune", async () => {
  const store = new MemoryBrainStageStore();
  // Host 1 creates 3 sessions: idle-1, idle-2, and active-cont (ends with user message -> needsContinuation=true).
  const host1 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host1.start();
  const tok1 = host1.runtime.ownerToken!;
  await host1.createSession({ model: TEST_MODEL }, "idle-1");
  await host1.createSession({ model: TEST_MODEL }, "idle-2");
  await host1.createSession({ model: TEST_MODEL }, "active-cont");

  // Seed completed turn on idle-1 & idle-2, and an unanswered user message on active-cont.
  const seedTurn = async (sid: string, text: string, complete: boolean, ts: number) => {
    const h = host1.sessions.get(sid)!;
    await h.coordinator.commit(sid, "main", "user_message", { text }, { role: "user", content: text, timestamp: ts });
    if (complete) {
      await h.coordinator.commit(sid, "main", "assistant_message", { text: "done" }, { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: ts + 1 });
    }
  };
  await seedTurn("idle-1", "hello idle one", true, 1000);
  await seedTurn("idle-2", "hello idle two", true, 2000);
  await seedTurn("active-cont", "needs continuation", false, 3000);
  await host1.stop();
  assert.ok(tok1);

  // Host 2 takes over: idle-1 & idle-2 MUST stay cold, active-cont MUST warm eagerly!
  const host2 = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    maxHotSessions: 1,
    idleSessionUnloadMs: 60_000,
    maxUserSessions: 3,
    llmProvider: makeFakeLlmProvider(),
  });
  await host2.start();
  const server = createBrainHostServer(host2, "sec");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    assert.equal(host2.sessions.has("idle-1"), false, "idle-1 must remain cold on reconcile");
    assert.equal(host2.sessions.has("idle-2"), false, "idle-2 must remain cold on reconcile");
    assert.equal(host2.sessions.has("active-cont"), true, "active-cont must warm eagerly on reconcile");
    await waitFor(() => !host2.sessions.get("active-cont")?.session.isStreaming);

    // GET /sessions still exposes cold session summaries accurately (P1-2)!
    const listResp = await fetch(`${baseUrl}/sessions`, { headers: { authorization: "Bearer sec" } });
    assert.equal(listResp.status, 200);
    const listData = (await listResp.json()) as any;
    const idle1Meta = listData.sessions.find((s: any) => s.sessionId === "idle-1");
    assert.equal(idle1Meta?.summary?.firstMessage, "hello idle one");
    assert.equal(idle1Meta?.summary?.messageCount, 2);

    // Cold session POST /abort returns { stopped: true } without loading!
    const abortResp = await fetch(`${baseUrl}/sessions/idle-1/abort`, { method: "POST", headers: { authorization: "Bearer sec" } });
    assert.equal(abortResp.status, 200);
    assert.equal(host2.sessions.has("idle-1"), false);

    // Cold session GET /state lazily loads idle-1!
    const stateResp = await fetch(`${baseUrl}/sessions/idle-1/state`, { headers: { authorization: "Bearer sec" } });
    assert.equal(stateResp.status, 200);
    assert.equal(host2.sessions.has("idle-1"), true);

    // Duplicate createSession on cold idle-2 is rejected (P1-2)!
    await assert.rejects(() => host2.createSession({ model: TEST_MODEL }, "idle-2"), /session already exists/);

    // Protect idle-1 with a subscriber + bg watcher -> evictIdleHotSessions MUST spare it!
    const releaseSub = host2.acquireSessionSubscriber("idle-1");
    await host2.ensureSessionLoaded("idle-2");
    const evicted1 = await host2.evictIdleHotSessions();
    assert.equal(evicted1.includes("idle-1"), false, "subscribed session must not be evicted");
    releaseSub();

    // Seed an active bg watcher on idle-1 -> evictIdleHotSessions MUST still spare it (P0-3)!
    const gw = getSharedGatewayServices();
    gw.watchers.bg.seedForTest({
      key: "mac:bg-1",
      node: "mac",
      bgId: "bg-1",
      command: "sleep 10",
      cwd: "/tmp",
      commandSessionId: "idle-1",
      startedAt: Date.now(),
      state: "running",
      notified: false,
    } as any);
    const evictedBg = await host2.evictIdleHotSessions();
    assert.equal(evictedBg.includes("idle-1"), false, "session with active bg watcher must not be evicted");
    // DELETE /sessions/idle-1 MUST also reject 409 while bg watcher is active (P1-3)!
    const delBgResp = await fetch(`${baseUrl}/sessions/idle-1`, { method: "DELETE", headers: { authorization: "Bearer sec" } });
    assert.equal(delBgResp.status, 409);
    gw.watchers.bg.clearForTest();

    // DELETE internal/subagent sessions rejected 409!
    const delSubResp = await fetch(`${baseUrl}/sessions/subagent-0123456789abcdef0123456789abcdef`, { method: "DELETE", headers: { authorization: "Bearer sec" } });
    assert.equal(delSubResp.status, 409);

    // Creating a 4th session exceeds maxUserSessions=3; compactEligibleHistory() auto-prunes oldest idle-1!
    await host2.createSession({ model: TEST_MODEL }, "extra-4");
    await host2.compactEligibleHistory();
    const afterCap = await store.listSessions();
    assert.equal(afterCap.length, 3, "maxUserSessions=3 must prune oldest idle user session");
    assert.equal(afterCap.some((s) => s.sessionId === "idle-1"), false);

    // Explicit DELETE /sessions/idle-2 removes idle-2 cleanly!
    const delResp = await fetch(`${baseUrl}/sessions/idle-2`, { method: "DELETE", headers: { authorization: "Bearer sec" } });
    assert.equal(delResp.status, 200);
    const delJson = (await delResp.json()) as any;
    assert.equal(delJson.deleted, true);
    assert.equal(host2.hasKnownSession("idle-2"), false);

    // P0-2 regression: snapshot fallback after deleteSession (omitting deleted idle-1 & idle-2 while keeping live sessions) MUST NOT crash AppliedFeed!
    const liveViews = await Promise.all([store.recoveryView("active-cont"), store.recoveryView("extra-4")]);
    host2.appliedFeed.consume(
      {
        type: "snapshot",
        index: host2.appliedFeed.cursor + 10,
        compactedIndex: host2.appliedFeed.cursor + 10,
        sessions: liveViews,
      },
      () => {},
    );

    // P1-5 regression: AppliedFeed snapshot fallback when a user session was deleted without this process
    // seeing the incremental session_deleted event (index <= compactedWatermark -> allowed; index > compactedWatermark -> throws StageConflictError).
    {
      const freshFeed = new AppliedFeed();
      const sDel = makeStage("user-deleted-unseen", "u-del-1", "user_message", { text: "bye" }, { role: "user", content: "bye" });
      freshFeed.consume(
        {
          type: "stage",
          index: 10,
          stage: sDel,
          receipt: { sessionId: "user-deleted-unseen", branchId: "main", stageId: "u-del-1", index: 10, term: 1, head: 10, contentHash: sDel.contentHash },
        } as any,
        () => {},
      );
      // Case 1: snapshot omits user-deleted-unseen with compactedIndex < 10 -> MUST throw StageConflictError!
      assert.throws(
        () => freshFeed.consume({ type: "snapshot", index: 20, compactedIndex: 9, sessions: [] } as any, () => {}),
        /snapshot omitted confirmed fact/,
        "user session omitted above compactedWatermark must still throw StageConflictError",
      );
      // Case 2: snapshot omits user-deleted-unseen with compactedIndex >= 10 -> MUST succeed cleanly!
      freshFeed.consume({ type: "snapshot", index: 20, compactedIndex: 15, sessions: [] } as any, () => {});
      assert.equal(freshFeed.cursor, 20);
    }

    // P1-4 regression: evictIdleHotSessions MUST NOT evict a session while admit() is in-flight,
    // must recheck idleExpired after await readQueue(), and admit() must reload if evicted before drain!
    {
      const raceSid = "evict-admit-race";
      await host2.createSession({ model: TEST_MODEL }, raceSid);
      const hosted = host2.sessions.get(raceSid)!;
      assert.ok(hosted);
      // Make session appear idle-expired.
      (host2 as any).sessionLastActive.set(raceSid, Date.now() - 10 * 60_000);

      let enterReadQueue!: () => void;
      const readQueueEntered = new Promise<void>((r) => { enterReadQueue = r; });
      let resumeReadQueue!: () => void;
      const readQueueGate = new Promise<void>((r) => { resumeReadQueue = r; });
      const origReadQueue = hosted.coordinator.readQueue.bind(hosted.coordinator);
      hosted.coordinator.readQueue = async (sid: string, branchId: string) => {
        if (sid === raceSid) {
          enterReadQueue();
          await readQueueGate;
        }
        return origReadQueue(sid, branchId);
      };

      let enterSteer!: () => void;
      const steerEntered = new Promise<void>((r) => { enterSteer = r; });
      let resumeSteer!: () => void;
      const steerGate = new Promise<void>((r) => { resumeSteer = r; });
      const origSteer = hosted.session.steer.bind(hosted.session);
      hosted.session.steer = async (...args: any[]) => {
        enterSteer();
        await steerGate;
        return (origSteer as any)(...args);
      };

      // Start eviction first (it suspends inside readQueue while session looks idle).
      const evictPromise = host2.evictIdleHotSessions();
      await readQueueEntered;

      // While eviction is suspended in readQueue, REST admit() arrives and suspends inside steer().
      const admitPromise = host2.admit(raceSid, "hello during eviction", "op-race-1");
      await steerEntered;

      // Resume eviction now: activeSessionOps pin + refreshed sessionLastActive MUST prevent eviction!
      resumeReadQueue();
      const evictedDuringAdmit = await evictPromise;
      assert.equal(evictedDuringAdmit.includes(raceSid), false, "evictIdleHotSessions must not evict session with in-flight admit()");
      assert.equal(host2.sessions.get(raceSid), hosted, "hosted session must remain mounted while admit() is in-flight");

      resumeSteer();
      await admitPromise;
      hosted.coordinator.readQueue = origReadQueue;
      hosted.session.steer = origSteer;
    }
  } finally {
    getSharedGatewayServices().watchers.bg.clearForTest();
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await host2.stop();
  }
});

test("Review regressions: P0-1 stale snapshot after local compaction, P1-4 lost ACK & retryUnresolved, P1-5 503 classification, P2-10 cold captureState", async () => {
  // 1) P0-1: Older snapshot arriving AFTER local applyCompaction must NOT resurrect pruned stages or clobber folded initialConfig.
  const proj = new CommittedProjection("s1", { model: { provider: "openai", id: "gpt-4o" } });
  const c1 = makeCommitted(makeStage("s1", "cfg-think", "context_change", { action: "set_thinking_level", thinkingLevel: "high" }), 1);
  const u1 = makeCommitted(makeStage("s1", "u1", "user_message", { text: "t1" }, { role: "user", content: "t1" }), 2);
  const u2 = makeCommitted(makeStage("s1", "u2", "user_message", { text: "t2" }, { role: "user", content: "t2" }), 3);
  for (const s of [c1, u1, u2]) proj.applyCommittedStage(s);
  const cp1 = makeCommitted(
    makeStage("s1", "cp1", "compaction_checkpoint", { pruneUpToIndex: 2, summaryMessage: { role: "custom", customType: "context-compaction", content: "Sum", display: true } }),
    4,
  );
  proj.applyCompaction(cp1, 2);
  // Stale snapshot from index=3 (pre-compaction, compactedBeforeIndex=0, initial config without thinkingLevel) arrives!
  proj.installSnapshot([c1, u1, u2], { model: { provider: "openai", id: "gpt-4o" } }, 3, 0, undefined);
  assert.equal(proj.history.length, 2, "pruned u1 must NOT be resurrected by stale snapshot");
  assert.equal(proj.history[0].content, "Sum");
  assert.equal(proj.history[1].content, "t2");
  assert.equal(proj.config.thinkingLevel, "high", "folded thinkingLevel must NOT be clobbered by stale snapshot");

  // 2) P1-4: StageCoordinator.compactContext recovers lost HTTP ACK via store.get and handles retryUnresolved on transport outage.
  const store = new MemoryStageStore();
  store.setOwner("s1", "tok");
  let dropAckOnce = true;
  const origCompact = store.compactContext.bind(store);
  store.compactContext = async (...args) => {
    const res = await origCompact(...args);
    if (dropAckOnce) {
      dropAckOnce = false;
      throw new Error("simulated lost HTTP ACK after Raft commit");
    }
    return res;
  };
  const coord = new StageCoordinator(store, "tok");
  const r1 = await coord.commit("s1", "main", "user_message", { text: "u1" }, { role: "user", content: "u1" });
  await coord.commit("s1", "main", "assistant_message", { text: "a1" }, { role: "assistant", content: [{ type: "text", text: "a1" }] });
  const recovered = await coord.compactContext("s1", "main", r1.index, { role: "custom", customType: "context-compaction", content: "Recovered", display: true });
  assert.ok(recovered.receipt.head > r1.head);
  // Next commit succeeds without StageHeadConflictError!
  const r3 = await coord.commit("s1", "main", "user_message", { text: "u2" }, { role: "user", content: "u2" });
  assert.ok(r3.head > recovered.receipt.head);

  // Also verify transient pre-commit failure notifies unavailableListeners & resolves via retryUnresolved().
  let failOnce = true;
  store.compactContext = async (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("ECONNRESET");
    }
    return origCompact(...args);
  };
  let unavailableCount = 0;
  coord.onUnavailable(() => { unavailableCount++; });
  await assert.rejects(
    () => coord.compactContext("s1", "main", r3.index - 1, { role: "custom", customType: "context-compaction", content: "RetrySum", display: true }),
    (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
  );
  assert.equal(unavailableCount, 1);
  await coord.reconcileUnresolved();
  const r4 = await coord.commit("s1", "main", "user_message", { text: "u3" }, { role: "user", content: "u3" });
  assert.ok(r4.head > r3.head);

  // 3) P1-5 & P2-10: Cold captureState populates runtime model/thinkingLevel/tools, and transient 503 outage in recoveryView maps to 503 (not 404).
  const bStore = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store: bStore, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: makeFakeLlmProvider() });
  await host.start();
  try {
    const coldState = host.captureState("cold-id", 5, { model: TEST_MODEL, thinkingLevel: "medium", tools: ["node_exec"] });
    assert.equal(coldState.runtime.model?.id, TEST_MODEL.id);
    assert.equal(coldState.runtime.thinkingLevel, "medium");
    assert.deepEqual(coldState.runtime.activeTools, ["node_exec"]);

    const origRecovery = bStore.recoveryView.bind(bStore);
    bStore.recoveryView = async () => { throw new Error("stage service HTTP 503: unavailable"); };
    await assert.rejects(
      () => host.ensureSessionLoaded("transient-503-session"),
      (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
    );
    bStore.recoveryView = origRecovery;
  } finally {
    await host.stop();
  }
});

test("Wave 1 regressions: stillIdleExpired recheck (maxHotSessions=10), admit reload-if-evicted, deleteSession activeSessionOps pin, createSession whitespace/ctrl reject, and AppliedFeed unknown type + same-ID recreate createdIndex", async () => {
  // 1) maxHotSessions=10: falsifies stillIdleExpired recheck after await readQueue() without activeSessionOps pin!
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    maxHotSessions: 10,
    idleSessionUnloadMs: 1_000,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  try {
    // Whitespace / control-char sessionId rejected by createSession().
    await assert.rejects(() => host.createSession({ model: TEST_MODEL }, " padded-id"), /invalid sessionId/i);
    await assert.rejects(() => host.createSession({ model: TEST_MODEL }, "padded-id "), /invalid sessionId/i);
    await assert.rejects(() => host.createSession({ model: TEST_MODEL }, "bad\nid"), /invalid sessionId/i);
    await assert.rejects(() => host.createSession({ model: TEST_MODEL }, "bad\x00id"), /invalid sessionId/i);

    const sid = "idle-recheck-sess";
    await host.createSession({ model: TEST_MODEL }, sid);
    const hosted = host.sessions.get(sid)!;
    assert.ok(hosted);
    (host as any).sessionLastActive.set(sid, Date.now() - 60_000);

    let enteredReadQueue!: () => void;
    const readQueueEntered = new Promise<void>((r) => { enteredReadQueue = r; });
    let releaseReadQueue!: () => void;
    const readQueueGate = new Promise<void>((r) => { releaseReadQueue = r; });
    const origReadQueue = hosted.coordinator.readQueue.bind(hosted.coordinator);
    hosted.coordinator.readQueue = async (s: string, b: string) => {
      if (s === sid) {
        enteredReadQueue();
        await readQueueGate;
      }
      return origReadQueue(s, b);
    };

    const evictPromise = host.evictIdleHotSessions();
    await readQueueEntered;
    // Refresh sessionLastActive while suspended in readQueue (zero activeSessionOps pin!).
    (host as any).sessionLastActive.set(sid, Date.now());
    releaseReadQueue();
    const evicted1 = await evictPromise;
    assert.equal(evicted1.includes(sid), false, "stillIdleExpired recheck must prevent eviction after lastActive refreshed");
    assert.equal(host.sessions.get(sid), hosted);

    // Positive control: once truly idle again, eviction succeeds.
    hosted.coordinator.readQueue = origReadQueue;
    (host as any).sessionLastActive.set(sid, Date.now() - 60_000);
    const evicted2 = await host.evictIdleHotSessions();
    assert.equal(evicted2.includes(sid), true, "idle session must be evicted when stillIdleExpired remains true");
    assert.equal(host.sessions.has(sid), false);

    // 2) deleteSession() MUST reject while admit() holds activeSessionOps pin, AND admit() reloads if evicted before drain!
    const pinSid = "pin-and-reload-sess";
    await host.createSession({ model: TEST_MODEL }, pinSid);
    const pinHosted = host.sessions.get(pinSid)!;
    let steerEnteredResolve!: () => void;
    const steerEntered = new Promise<void>((r) => { steerEnteredResolve = r; });
    let releaseSteer!: () => void;
    const steerGate = new Promise<void>((r) => { releaseSteer = r; });
    const origSteer = pinHosted.session.steer.bind(pinHosted.session);
    pinHosted.session.steer = async (...args: any[]) => {
      steerEnteredResolve();
      await steerGate;
      const out = await (origSteer as any)(...args);
      // Simulate concurrent disposal right before admit() proceeds to drain (host.ts:1684-1686).
      host.sessions.delete(pinSid);
      return out;
    };

    const admitPromise = host.admit(pinSid, "hello pinned", "op-pin-1");
    await steerEntered;
    // While admit() holds activeSessionOps pin, deleteSession() MUST reject with StageConflictError!
    await assert.rejects(
      () => host.deleteSession(pinSid),
      /cannot delete active, loading, or recovering session/,
      "deleteSession must reject while admit() holds activeSessionOps pin",
    );

    releaseSteer();
    await admitPromise;
    // admit() detected host.sessions.get(pinSid) !== pinHosted and reloaded a fresh instance!
    const reloaded = host.sessions.get(pinSid);
    assert.ok(reloaded, "admit() must reload session if evicted before drain");
    assert.notEqual(reloaded, pinHosted, "reloaded session must be a fresh HostedSession instance");
  } finally {
    await host.stop();
  }

  // 3) AppliedFeed: unknown fact.type advances cursor without throwing StageConflictError.
  {
    const feed = new AppliedFeed();
    let applied = 0;
    const consumed = feed.consume({ type: "future_v3_event" as any, index: 7, term: 1 } as any, () => { applied++; });
    assert.equal(consumed, false);
    assert.equal(applied, 0);
    assert.equal(feed.cursor, 7, "unknown fact.type with valid monotonic index must advance cursor");
    // Re-delivering exact same unknown fact at cursor is idempotent (false), conflicting payload at same cursor throws.
    assert.equal(feed.consume({ type: "future_v3_event" as any, index: 7, term: 1 } as any, () => {}), false);
    assert.throws(
      () => feed.consume({ type: "future_v3_event" as any, index: 7, term: 2 } as any, () => {}),
      /conflicting applied fact at cursor/,
    );
  }

  // 4) AppliedFeed: same-ID delete + recreate with createdIndex exempts pre-delete stages,
  //    while STILL throwing on post-recreate omissions or stages above compactedWatermark!
  {
    const feed = new AppliedFeed();
    const oldStage = makeStage("reused-sid", "old-1", "user_message", { text: "before delete" }, { role: "user", content: "before delete" });
    feed.consume(
      {
        type: "stage",
        index: 5,
        stage: oldStage,
        receipt: { stageId: "old-1", index: 5, term: 1, head: 5, contentHash: oldStage.contentHash },
      } as any,
      () => {},
    );
    // Case A: Snapshot has recreated "reused-sid" with createdIndex=12 and compactedIndex=10 -> oldStage (index 5 <= 10 && 5 < 12) is exempted!
    const newStage = makeStage("reused-sid", "new-1", "user_message", { text: "after recreate" }, { role: "user", content: "after recreate" });
    const newCommitted = { stage: newStage, receipt: { stageId: "new-1", index: 13, term: 1, head: 13, contentHash: newStage.contentHash } };
    feed.consume(
      {
        type: "snapshot",
        index: 15,
        compactedIndex: 10,
        sessions: [
          {
            sessionId: "reused-sid",
            branchId: "main",
            config: {},
            createdIndex: 12,
            index: 15,
            history: { head: 13, entries: [{ role: "user", content: "after recreate" }] },
            stages: [newCommitted],
            queue: { head: 13, steer: [], followUp: [], nextTurn: [], events: [] },
            leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 15, protocolVersion: 2 },
          },
        ],
      } as any,
      () => {},
    );
    assert.equal(feed.cursor, 15);

    // Case B: Omitting newStage (index 13 >= createdIndex 12) in a later snapshot MUST STILL throw StageConflictError!
    assert.throws(
      () =>
        feed.consume(
          {
            type: "snapshot",
            index: 20,
            compactedIndex: 18,
            sessions: [
              {
                sessionId: "reused-sid",
                branchId: "main",
                config: {},
                createdIndex: 12,
                index: 20,
                history: { head: 12, entries: [] },
                stages: [],
                queue: { head: 12, steer: [], followUp: [], nextTurn: [], events: [] },
                leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 20, protocolVersion: 2 },
              },
            ],
          } as any,
          () => {},
        ),
      /snapshot omitted confirmed fact/,
      "omitting a stage at index >= createdIndex must still throw StageConflictError",
    );

    // Case C: Stage above compactedWatermark (stage.index > compactedIndex, even if < createdIndex) MUST STILL throw!
    assert.throws(
      () =>
        feed.consume(
          {
            type: "snapshot",
            index: 20,
            compactedIndex: 12,
            sessions: [
              {
                sessionId: "reused-sid",
                branchId: "main",
                config: {},
                createdIndex: 14,
                index: 20,
                history: { head: 14, entries: [] },
                stages: [],
                queue: { head: 14, steer: [], followUp: [], nextTurn: [], events: [] },
                leadership: { clusterId: "c", replicaId: "r", role: "leader", index: 1, term: 1, appliedIndex: 20, protocolVersion: 2 },
              },
            ],
          } as any,
          () => {},
        ),
      /snapshot omitted confirmed fact/,
      "omitting a stage above compactedWatermark must still throw StageConflictError",
    );
  }
});

test("A-grade [P1-4]: deleteSession blocks concurrent createSessionNow and stale post-failover deleteSession does not dispose recreated session", async (t) => {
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
    const bound = await origBind({
      ...req,
      term: baseTerm,
      leadershipIndex: baseLeadIndex,
    });
    lastOwnerToken = bound.ownerToken;
    return {
      ...bound,
      term: req.term,
      leadershipIndex: req.leadershipIndex,
    };
  };

  let deleteEntered!: () => void;
  let deleteEnteredPromise = new Promise<void>((r) => { deleteEntered = r; });
  let releaseDelete!: () => void;
  let deleteGate = new Promise<void>((r) => { releaseDelete = r; });
  let pauseDeleteBeforeCommit = false;
  let pauseDeleteAfterCommit = false;

  store.deleteSession = async (sessionId, ownerToken, branchId) => {
    if (pauseDeleteBeforeCommit) {
      deleteEntered();
      await deleteGate;
      return origDelete(sessionId, ownerToken, branchId);
    }
    if (pauseDeleteAfterCommit) {
      const res = await origDelete(sessionId, ownerToken, branchId);
      deleteEntered();
      await deleteGate;
      return res;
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
    releaseDelete();
    await host.stop();
  });

  // 1) Concurrent createSessionNow while deleteSession is in flight MUST fail with StageConflictError
  await host.createSession({}, "race-del-1");
  pauseDeleteBeforeCommit = true;
  const del1 = host.deleteSession("race-del-1");
  await deleteEnteredPromise;
  await assert.rejects(
    () => host.createSession({}, "race-del-1"),
    (err: unknown) => err instanceof StageConflictError && /is being deleted/i.test(err.message),
    "createSessionNow must reject sessionId currently in deletingSessions",
  );
  releaseDelete();
  const res1 = await del1;
  assert.equal(res1.deleted, true);
  assert.equal(host.sessions.has("race-del-1"), false);
  pauseDeleteBeforeCommit = false;

  // 2) Stale post-failover deleteSession response MUST NOT dispose a session recreated under a new incarnation!
  await host.createSession({}, "race-flap-1");
  deleteEnteredPromise = new Promise<void>((r) => { deleteEntered = r; });
  deleteGate = new Promise<void>((r) => { releaseDelete = r; });
  pauseDeleteAfterCommit = true;

  const staleDelPromise = host.deleteSession("race-flap-1");
  await deleteEnteredPromise;
  const tokenBeforeFlap = host.runtime.ownerToken;

  // Leadership flaps to a new term -> reconcile() creates a fresh incarnationEpoch and new ownerToken.
  termOffset = 1;
  await host.runtime.check(true);
  await waitFor(() => host.runtime.executable && host.runtime.ownerToken !== tokenBeforeFlap);

  // New incarnation recreates "race-flap-1" cleanly!
  await host.createSession({}, "race-flap-1");
  const recreatedHosted = host.sessions.get("race-flap-1");
  assert.ok(recreatedHosted, "new incarnation must recreate race-flap-1");

  // Delayed old deleteSession response finally resolves.
  releaseDelete();
  const staleRes = await staleDelPromise;
  assert.equal(staleRes.deleted, true);

  assert.equal(
    host.sessions.get("race-flap-1"),
    recreatedHosted,
    "stale post-failover deleteSession must NOT dispose the recreated session",
  );
  assert.equal(
    host.sessionCatalog.has("race-flap-1"),
    true,
    "stale post-failover deleteSession must NOT remove the recreated session from sessionCatalog",
  );
});

test("A-grade [P1-5]: staggered-boot capability convergence hydrates Raft credentials, hot-swaps hot session llmProvider, enables dynamic compaction, and unlocks pruneExcessUserSessions without tearing down hot sessions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-staggered-caps-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "sk-staggered-key" } }),
    "utf8",
  );
  const masterKeyHex = randomBytes(32).toString("hex");

  const store = new MemoryBrainStageStore();
  let upgraded = false;
  const origLead = store.leadership.bind(store);
  store.leadership = async () => {
    const info = await origLead();
    const caps = upgraded
      ? [
          "host-activation-v1",
          "host-lease-v1",
          "nodes-registry-v1",
          "applied-stream-v1",
          "stable-message-id-v1",
          "replica-status-v1",
          "credentials-registry-v1",
          "context-compaction-v1",
        ]
      : [
          "host-activation-v1",
          "host-lease-v1",
          "nodes-registry-v1",
          "applied-stream-v1",
          "stable-message-id-v1",
          "replica-status-v1",
        ];
    return {
      ...info,
      clusterSize: 3,
      capabilities: caps,
    };
  };

  let compactContextCalls = 0;
  const origCompactContext = store.compactContext.bind(store);
  store.compactContext = async (...args) => {
    compactContextCalls++;
    return origCompactContext(...args);
  };

  const host = new ManagedBrainHost({
    store,
    agentDir: dir,
    credentialsEnv: { HECATOS_CREDENTIALS_KEY: masterKeyHex },
    maxUserSessions: 1,
    maxHotMessages: 4,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
  });
  await host.start();
  t.after(() => host.stop());

  // 1) Before capability convergence: multi-node fails closed to readonly-cluster (no Raft credentials yet).
  assert.equal(host.getCredentialMode(), "readonly-cluster");
  assert.equal(host.getRaftCredentialStore(), undefined);

  await host.createSession({ model: TEST_MODEL }, "stag-hot-1");
  await host.createSession({ model: TEST_MODEL }, "stag-hot-2");
  const hostedBefore = host.sessions.get("stag-hot-1")!;
  assert.ok(hostedBefore);
  const providerBefore = hostedBefore.session.llmProvider;

  // Hook fake stream on stag-hot-1 so turns run offline without real LLM API calls.
  let turnCounter = 0;
  hostedBefore.session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const reply = makeAssistantReply(`reply-${++turnCounter}`);
    queueMicrotask(() => {
      stream.push({ type: "start", partial: reply });
      stream.push({ type: "done", reason: "stop", message: reply });
    });
    return stream;
  };

  // Run 5 user+assistant turns (= 10 messages >= keepRecentMessages(6) + 4 and > maxHotMessages=4)
  // BEFORE context-compaction-v1 is advertised.
  for (let i = 1; i <= 5; i++) {
    await host.admit("stag-hot-1", `turn-${i}`, `op-before-${i}`);
    await waitFor(() => !hostedBefore.session.isStreaming && hostedBefore.projection.history.length >= i * 2);
  }
  assert.equal(compactContextCalls, 0, "compaction must stay disabled before context-compaction-v1 converges");
  assert.equal(hostedBefore.projection.compactedBeforeIndex, 0);

  // pruneExcessUserSessions MUST be gated on context-compaction-v1 -> both sessions survive before upgrade!
  await host.compactEligibleHistory();
  assert.equal(host.sessionCatalog.has("stag-hot-1"), true);
  assert.equal(host.sessionCatalog.has("stag-hot-2"), true, "pruneExcessUserSessions must stay gated before context-compaction-v1");

  // 2) Rolling upgrade converges capabilities -> onCapabilitiesChanged fires WITHOUT tearing down hot sessions!
  upgraded = true;
  await host.runtime.check(true);
  await waitFor(() => host.getCredentialMode() === "raft");

  assert.equal(host.sessions.get("stag-hot-1"), hostedBefore, "capability convergence must NOT dispose or recreate hot session");
  assert.notEqual(hostedBefore.session.llmProvider, providerBefore, "hot session llmProvider must be swapped to Raft provider");
  assert.ok(host.getRaftCredentialStore(), "RaftCredentialStore must be created on convergence");
  const credsReg = await store.getCredentialsRegistry();
  assert.ok(
    credsReg.credentials.some((c) => c.providerId === "anthropic"),
    "RaftCredentialStore must auto-hydrate local auth.json into Raft on convergence",
  );

  // 3) Dynamic compaction.enabled callback now evaluates true on the SAME hot session!
  const beforeLen = hostedBefore.projection.history.length;
  await host.admit("stag-hot-1", "turn-after-upgrade", "op-after-1");
  await waitFor(() => !hostedBefore.session.isStreaming && compactContextCalls > 0);
  assert.ok(compactContextCalls >= 1, "dynamic compaction must trigger on existing hot session after context-compaction-v1 converges");
  assert.ok(hostedBefore.projection.compactedBeforeIndex > 0);
  assert.ok(beforeLen > 4);

  // 4) pruneExcessUserSessions is now unlocked -> prunes down to maxUserSessions=1!
  await host.compactEligibleHistory();
  const remainingUserSessions = (await store.listSessions()).filter((s) => !s.sessionId.startsWith("runtime:") && !s.sessionId.startsWith("subagent-"));
  assert.equal(remainingUserSessions.length, 1, "pruneExcessUserSessions must enforce maxUserSessions=1 after context-compaction-v1 converges");
});


import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createBrainHostServer, ManagedBrainHost } from "./host.ts";
import { translateCrossSessionEvent } from "./ag-ui.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { StageConflictError } from "./stage-store.ts";
import { makeFakeLlmProvider, makeStage, TEST_MODEL } from "../test-helpers/brain-fixtures.ts";

async function startServer(host: ManagedBrainHost, token = "watch-token") {
  const server = createBrainHostServer(host, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    headers: { Authorization: `Bearer ${token}` },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function openSseReader(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const events: any[] = [];

  async function nextEvent(timeoutMs = 3000): Promise<any | null> {
    if (events.length > 0) return events.shift()!;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const readResult = await Promise.race([
        reader.read(),
        new Promise<{ timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
      ]);
      if ("timeout" in readResult) {
        throw new Error(`Timed out waiting for SSE event; buffered=${pending}`);
      }
      const { value, done } = readResult;
      if (value) pending += decoder.decode(value, { stream: !done });
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (line.startsWith("data: ")) {
          events.push(JSON.parse(line.slice(6)));
        }
      }
      if (events.length > 0) return events.shift()!;
      if (done) return null;
    }
    throw new Error("Timed out waiting for SSE event");
  }

  return {
    res,
    nextEvent,
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

test("translateCrossSessionEvent enforces strict allowlist, messageId requirement, codepoint slicing, and no fabricated modified", () => {
  // Disallowed noisy events return null
  assert.equal(translateCrossSessionEvent({ type: "message_update", sessionId: "s1", delta: "hi" }, "act-1"), null);
  assert.equal(translateCrossSessionEvent({ type: "message_start", sessionId: "s1" }, "act-1"), null);
  assert.equal(translateCrossSessionEvent({ type: "tool_execution_update", sessionId: "s1", partialResult: {} }, "act-1"), null);
  assert.equal(translateCrossSessionEvent({ type: "agent_settled", sessionId: "s1" }, "act-1"), null);

  // Uncommitted message_end (missing messageId) must be ignored
  assert.equal(
    translateCrossSessionEvent({ type: "message_end", sessionId: "s1", message: { role: "user", content: "aborted", timestamp: 100 } }, "act-1"),
    null,
  );

  // Committed user message_end extracts text-only firstMessage <= 120 codepoints + timestamp
  const longEmoji = "🚀".repeat(130);
  const userFrame = translateCrossSessionEvent(
    {
      type: "message_end",
      sessionId: "s1",
      messageId: '["stage","st-1"]',
      message: {
        role: "user",
        timestamp: 1700000001000,
        content: [
          { type: "text", text: `  ${longEmoji}  ` },
          { type: "image", mimeType: "image/png", data: "BASE64_SHOULD_NOT_APPEAR" },
        ],
      },
    },
    "act-1",
  );
  assert.ok(userFrame);
  assert.equal(userFrame.name, "session_summary_changed");
  assert.equal(userFrame.sessionId, "s1");
  assert.equal(userFrame.activationId, "act-1");
  const userVal = userFrame.value as any;
  assert.equal(userVal.sessionId, "s1");
  assert.equal(userVal.reason, "message");
  assert.equal(userVal.messageDelta, 1);
  assert.equal(userVal.modified, 1700000001000);
  assert.equal(Array.from(userVal.firstMessage).length, 120);
  assert.equal(userVal.firstMessage.includes("BASE64"), false);

  // Assistant / toolResult message_end never sets firstMessage
  const toolFrame = translateCrossSessionEvent(
    {
      type: "message_end",
      sessionId: "s1",
      messageId: '["stage","st-2"]',
      message: { role: "toolResult", timestamp: 1700000002000, content: [{ type: "text", text: "secret remote output" }] },
    },
    "act-1",
  );
  assert.ok(toolFrame);
  assert.equal((toolFrame.value as any).firstMessage, undefined);
  assert.equal((toolFrame.value as any).modified, 1700000002000);

  // Lifecycle / config / run events never fabricate modified
  const created = translateCrossSessionEvent({ type: "session_created", sessionId: "s2", config: { title: "  Alpha  " } }, "act-1");
  assert.deepEqual(created?.value, { sessionId: "s2", reason: "created", title: "Alpha" });

  const cfgNull = translateCrossSessionEvent({ type: "session_config_changed", sessionId: "s2", title: null }, "act-1");
  assert.deepEqual(cfgNull?.value, { sessionId: "s2", reason: "config", title: null });

  const cfgControl = translateCrossSessionEvent({ type: "session_config_changed", sessionId: "s2", title: "bad\ntitle" }, "act-1");
  assert.deepEqual(cfgControl?.value, { sessionId: "s2", reason: "config", title: null });

  const runStart = translateCrossSessionEvent({ type: "agent_start", sessionId: "s2" }, "act-1");
  assert.deepEqual(runStart?.value, { sessionId: "s2", reason: "run_started", isStreaming: true });

  const runEnd = translateCrossSessionEvent({ type: "agent_end", sessionId: "s2", recovering: false }, "act-1");
  assert.deepEqual(runEnd?.value, { sessionId: "s2", reason: "run_finished", isStreaming: false, recovering: false });

  // Queue events: enqueue=true, clear=false, take omits hasPendingQueue
  assert.deepEqual(
    translateCrossSessionEvent({ type: "user_queue_changed", sessionId: "s2", change: { action: "enqueue" } }, "act-1")?.value,
    { sessionId: "s2", reason: "queue", hasPendingQueue: true },
  );
  assert.deepEqual(
    translateCrossSessionEvent({ type: "user_queue_changed", sessionId: "s2", change: { action: "clear" } }, "act-1")?.value,
    { sessionId: "s2", reason: "queue", hasPendingQueue: false },
  );
  assert.deepEqual(
    translateCrossSessionEvent({ type: "user_queue_changed", sessionId: "s2", change: { action: "take" } }, "act-1")?.value,
    { sessionId: "s2", reason: "queue" },
  );

  // Recovery events & large prompt bounded prefix slicing
  assert.deepEqual(
    translateCrossSessionEvent({ type: "recovery_state_changed", sessionId: "s2", recovering: false }, "act-1")?.value,
    { sessionId: "s2", reason: "recovering", recovering: false },
  );
  assert.deepEqual(
    translateCrossSessionEvent({ type: "operation_unknown", sessionId: "s2" }, "act-1")?.value,
    { sessionId: "s2", reason: "recovering", recovering: true },
  );
  const hugePrompt = `   ${"A".repeat(200_000)}`;
  const hugeFrame = translateCrossSessionEvent(
    {
      type: "message_end",
      sessionId: "s1",
      messageId: '["stage","st-huge"]',
      message: { role: "user", timestamp: 1700000003000, content: hugePrompt },
    },
    "act-1",
  );
  assert.equal((hugeFrame?.value as any)?.firstMessage, "A".repeat(120));
});

test("host-sse maps unknown session to 404, conflict to 409, and transient store errors to 503", async () => {
  const makeStubHost = (err: Error) =>
    ({
      runtime: { executable: true, activationId: "c:r:1", leadership: { clusterId: "c", replicaId: "r", term: 1, index: 1 } },
      options: {
        store: {
          async recoveryView() {
            throw err;
          },
        },
      },
      sessions: new Map(),
      onEvent() { return () => {}; },
      acquireSessionSubscriber() { return () => {}; },
      captureState() { return { config: {}, viewStamp: { runtimeSeq: 0 }, runtime: {} }; },
    }) as unknown as ManagedBrainHost;

  for (const [err, expectedStatus] of [
    [new Error("unknown session"), 404],
    [new Error("unknown session: s-missing"), 404],
    [new Error("session projection changed during snapshot; retry the view"), 409],
    [new StageConflictError("branch head mismatch"), 409],
    [new Error("stage service HTTP 503: leader unavailable"), 503],
    [new Error("fetch failed: ECONNREFUSED"), 503],
  ] as const) {
    const srv = await startServer(makeStubHost(err));
    try {
      const res = await fetch(`${srv.baseUrl}/sessions/s-any/events`, { headers: srv.headers });
      assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for "${err.message}", got ${res.status}`);
    } finally {
      await srv.close();
    }
  }
});

test("formatSessionListItem preserves cold/hot summary flags and enforces authoritative recovering parity", async () => {
  const coldItem = {
    sessionId: "cold-recover",
    branchId: "main",
    config: {},
    summary: {
      hasPendingQueue: true,
      hasOpenToolCall: true,
      needsContinuation: false,
      hasActiveBgWatcher: true,
      hasActiveHold: false,
      stageCount: 4,
      head: 4,
      messageCount: 2,
      firstMessage: "deploy app",
      createdAt: 1000,
      updatedAt: 2000,
    },
  };
  const hotStreamingItem = {
    sessionId: "hot-live",
    branchId: "main",
    config: {},
    summary: {
      hasPendingQueue: false,
      hasOpenToolCall: true, // normal in-flight tool call on healthy hot streaming session!
      needsContinuation: false,
      hasActiveBgWatcher: false,
      hasActiveHold: false,
      stageCount: 3,
      head: 3,
      messageCount: 0,
      firstMessage: "",
      createdAt: 5000,
      updatedAt: 5000,
    },
  };
  const minimalHotItem = {
    sessionId: "hot-minimal",
    branchId: "main",
    config: {},
  };

  const stubHost = {
    runtime: { executable: true, activationId: "c:r:1", leadership: { clusterId: "c", replicaId: "r", term: 1, index: 1 } },
    options: {
      store: {
        async listSessions() {
          return [coldItem, hotStreamingItem, minimalHotItem];
        },
      },
    },
    sessions: new Map([
      ["hot-live", { session: { isStreaming: true, async abort() {} }, projection: { history: [] } }],
      ["hot-minimal", { session: { isStreaming: false, async abort() {} }, projection: { history: [] } }],
    ]),
    onEvent() { return () => {}; },
    acquireSessionSubscriber() { return () => {}; },
  } as unknown as ManagedBrainHost;

  const srv = await startServer(stubHost);
  try {
    const res = await fetch(`${srv.baseUrl}/sessions`, { headers: srv.headers });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { sessions: any[] };
    const byId = new Map(body.sessions.map((s) => [s.sessionId, s]));

    // Cold session with open tool call -> recovering=true + flags preserved
    assert.equal(byId.get("cold-recover").runtime.recovering, true);
    assert.equal(byId.get("cold-recover").summary.hasPendingQueue, true);
    assert.equal(byId.get("cold-recover").summary.hasOpenToolCall, true);
    assert.equal(byId.get("cold-recover").summary.hasActiveBgWatcher, true);

    // Hot streaming session with open tool call -> recovering MUST remain false!
    assert.equal(byId.get("hot-live").runtime.isStreaming, true);
    assert.equal(byId.get("hot-live").runtime.recovering, false);
    assert.equal(byId.get("hot-live").summary.created, 5000);
    assert.equal(byId.get("hot-live").summary.modified, 5000);
    assert.equal(byId.get("hot-live").summary.hasOpenToolCall, true);

    // Minimal store without item.summary -> optional flags omitted rather than fabricated
    assert.equal(Object.hasOwn(byId.get("hot-minimal").summary, "hasPendingQueue"), false);
    assert.equal(Object.hasOwn(byId.get("hot-minimal").summary, "hasOpenToolCall"), false);
  } finally {
    await srv.close();
  }
});

test("GET /sessions/:id/events?watchSessions=1 forwards allowlisted cross-session events, multi-tab active rename, and active deletion cleanly", async () => {
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  const srv = await startServer(host);
  try {
    // createSession validates title
    await assert.rejects(() => host.createSession({ title: "bad\ntitle" }), /control characters/i);

    const s1 = await host.createSession({ title: "Primary" });
    const watchStream = await openSseReader(`${srv.baseUrl}/sessions/${s1}/events?watchSessions=1`, srv.headers);
    const defaultStream = await openSseReader(`${srv.baseUrl}/sessions/${s1}/events`, srv.headers);

    try {
      const snapWatch = await watchStream.nextEvent();
      const snapDefault = await defaultStream.nextEvent();
      assert.equal(snapWatch.type, "STATE_SNAPSHOT");
      assert.equal(snapDefault.type, "STATE_SNAPSHOT");

      // Create second session -> watchStream receives session_summary_changed(created)
      const s2 = await host.createSession({ title: "Worker" });
      const createdEv = await watchStream.nextEvent();
      assert.equal(createdEv.type, "CUSTOM");
      assert.equal(createdEv.name, "session_summary_changed");
      assert.deepEqual(createdEv.value, { sessionId: s2, reason: "created", title: "Worker" });

      // Rename second session -> watchStream receives config change
      await host.configure(s2, { title: "Worker Renamed" });
      const cfg2Ev = await watchStream.nextEvent();
      assert.equal(cfg2Ev.type, "CUSTOM");
      assert.equal(cfg2Ev.name, "session_summary_changed");
      assert.deepEqual(cfg2Ev.value, { sessionId: s2, reason: "config", title: "Worker Renamed" });

      // Multi-tab rename of ACTIVE session s1 -> watchStream receives config change, defaultStream ignores it
      await host.configure(s1, { title: "Primary Renamed" });
      const cfg1Ev = await watchStream.nextEvent();
      assert.equal(cfg1Ev.type, "CUSTOM");
      assert.equal(cfg1Ev.name, "session_summary_changed");
      assert.deepEqual(cfg1Ev.value, { sessionId: s1, reason: "config", title: "Primary Renamed" });

      // Delete second session -> exactly one session_summary_changed(deleted)
      await host.deleteSession(s2);
      const del2Ev = await watchStream.nextEvent();
      assert.equal(del2Ev.type, "CUSTOM");
      assert.equal(del2Ev.name, "session_summary_changed");
      assert.deepEqual(del2Ev.value, { sessionId: s2, reason: "deleted", deleted: true });

      // Delete ACTIVE session s1 -> BOTH ag-ui streams emit CUSTOM session_deleted and close cleanly
      await host.deleteSession(s1);
      const del1Watch = await watchStream.nextEvent();
      assert.equal(del1Watch.type, "CUSTOM");
      assert.equal(del1Watch.name, "session_deleted");
      assert.equal(del1Watch.sessionId, s1);
      assert.equal(await watchStream.nextEvent(), null);

      // Default stream must NOT have received any of s2's or s1's session_summary_changed events — first event is session_deleted
      const del1Default = await defaultStream.nextEvent();
      assert.equal(del1Default.type, "CUSTOM");
      assert.equal(del1Default.name, "session_deleted");
      assert.equal(del1Default.sessionId, s1);
      assert.equal(await defaultStream.nextEvent(), null);
    } finally {
      await watchStream.close();
      await defaultStream.close();
    }
  } finally {
    await srv.close();
    await host.stop();
  }
});

test("?watchSessions=1 isolates active-session !ready buffer and sequence clock from background traffic", async () => {
  const listeners = new Set<(event: any) => void>();
  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  const leadership = { clusterId: "iso", replicaId: "r", term: 1, index: 1 };
  const host = {
    runtime: { executable: true, activationId: "iso:r:1", leadership },
    options: {
      store: {
        async recoveryView() {
          await snapshotGate;
          return {
            sessionId: "active",
            branchId: "main",
            index: 1,
            config: {},
            stages: [],
            history: { head: 1, entries: [] },
            queue: { head: 1, steer: [], followUp: [], nextTurn: [], events: [] },
            leadership,
          };
        },
      },
    },
    sessions: new Map(),
    onEvent(fn: (ev: any) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    acquireSessionSubscriber() { return () => {}; },
    captureState() {
      return {
        config: {},
        viewStamp: { sessionId: "active", activationId: "iso:r:1", branchHead: 1, runtimeSeq: 5 },
        runtime: { isStreaming: false, recovering: false },
      };
    },
  } as unknown as ManagedBrainHost;

  const srv = await startServer(host);
  try {
    const ssePromise = openSseReader(`${srv.baseUrl}/sessions/active/events?watchSessions=1`, srv.headers);
    // Wait until listener registers
    while (listeners.size === 0) await new Promise((r) => setTimeout(r, 5));

    // Emit an active event (seq=6) and flood 5000 background events while !ready
    const emit = (ev: any) => { for (const fn of [...listeners]) fn(ev); };
    emit({ type: "agent_start", sessionId: "active", leadership: "iso:r:1", sequence: 6 });
    for (let i = 0; i < 4500; i++) {
      emit({ type: "agent_start", sessionId: "bg-other", leadership: "iso:r:1", sequence: 100 + i });
    }
    releaseSnapshot();

    const stream = await ssePromise;
    try {
      const snap = await stream.nextEvent();
      assert.equal(snap.type, "STATE_SNAPSHOT");
      // Active event seq=6 must survive the 4500 background events untouched!
      const runStarted = await stream.nextEvent();
      assert.equal(runStarted.type, "RUN_STARTED");

      // Background event with huge sequence=99999 must NOT advance active session's lastSequence!
      emit({ type: "agent_start", sessionId: "bg-other", leadership: "iso:r:1", sequence: 99999 });
      const bgFrame = await stream.nextEvent();
      assert.equal(bgFrame.name, "session_summary_changed");
      assert.equal(bgFrame.sessionId, "bg-other");

      // Internal / subagent events must NEVER be forwarded
      emit({ type: "agent_start", sessionId: "runtime:settings", leadership: "iso:r:1", sequence: 100000 });
      emit({ type: "agent_start", sessionId: "mcp:exec-1", leadership: "iso:r:1", sequence: 100001 });
      emit({ type: "agent_start", sessionId: "subagent-abc", leadership: "iso:r:1", sequence: 100002 });

      // Active event seq=7 MUST still be delivered (proving lastSequence wasn't bumped to 99999)
      emit({ type: "agent_end", sessionId: "active", leadership: "iso:r:1", sequence: 7, recovering: false });
      const runFinished = await stream.nextEvent();
      assert.equal(runFinished.type, "RUN_FINISHED");
    } finally {
      await stream.close();
    }
  } finally {
    await srv.close();
  }
});

test("host-sse returns 404 when session_deleted arrives during !ready window between recoveryView and captureState", async () => {
  const listeners = new Set<(event: any) => void>();
  let releaseSnapshot!: () => void;
  const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
  const leadership = { clusterId: "delwin", replicaId: "r", term: 1, index: 1 };
  let seq = 5;
  const host = {
    runtime: { executable: true, activationId: "delwin:r:1", leadership },
    options: {
      store: {
        async recoveryView() {
          await snapshotGate;
          return {
            sessionId: "doomed",
            branchId: "main",
            index: 1,
            config: {},
            stages: [],
            history: { head: 1, entries: [] },
            queue: { head: 1, steer: [], followUp: [], nextTurn: [], events: [] },
            leadership,
          };
        },
      },
    },
    sessions: new Map(),
    onEvent(fn: (ev: any) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    acquireSessionSubscriber() { return () => {}; },
    captureState() {
      // Simulates runtimeSeq advancing AFTER deleteHostSession emitted seq=6
      seq += 1;
      return {
        config: {},
        viewStamp: { sessionId: "doomed", activationId: "delwin:r:1", branchHead: 1, runtimeSeq: seq },
        runtime: { isStreaming: false, recovering: false },
      };
    },
  } as unknown as ManagedBrainHost;

  const srv = await startServer(host);
  try {
    const fetchPromise = fetch(`${srv.baseUrl}/sessions/doomed/events?watchSessions=1`, { headers: srv.headers });
    while (listeners.size === 0) await new Promise((r) => setTimeout(r, 5));

    // Delete arrives while !ready with seq=6 (lower than captureState's runtimeSeq=7)
    seq += 1;
    for (const fn of [...listeners]) {
      fn({ type: "session_deleted", sessionId: "doomed", leadership: "delwin:r:1", sequence: seq });
    }
    releaseSnapshot();

    const res = await fetchPromise;
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error?: string };
    assert.match(String(body.error), /^unknown session: doomed$/);
  } finally {
    await srv.close();
  }
});

test("deleteHostSession emits session_deleted strictly once across applied snapshot fallback and applied session_deleted races", async () => {
  // Case A: applied snapshot fallback clears sessionCatalog while store.deleteSession is in flight -> still publishes once
  const storeA = new MemoryBrainStageStore();
  let releaseDeleteA!: () => void;
  const deleteGateA = new Promise<void>((resolve) => { releaseDeleteA = resolve; });
  const origDeleteA = storeA.deleteSession.bind(storeA);
  let onDeleteStartedA!: () => void;
  const deleteStartedA = new Promise<void>((resolve) => { onDeleteStartedA = resolve; });
  storeA.deleteSession = async (sid, ownerToken, branchId) => {
    onDeleteStartedA();
    await deleteGateA;
    return origDeleteA(sid, ownerToken, branchId);
  };

  const hostA = new ManagedBrainHost({
    store: storeA,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await hostA.start();
  const deletedEventsA: any[] = [];
  const offA = hostA.onEvent((ev: any) => {
    if (ev?.type === "session_deleted") deletedEventsA.push(ev);
  });
  try {
    const sid = await hostA.createSession({ title: "SnapRace" });
    const delPromise = hostA.deleteSession(sid);
    await deleteStartedA;
    // Simulate applied snapshot fallback evicting sid from sessionCatalog before deleteSession resolves
    hostA.sessionCatalog.delete(sid);
    releaseDeleteA();
    const res = await delPromise;
    assert.equal(res.deleted, true);
    assert.equal(deletedEventsA.filter((e) => e.sessionId === sid).length, 1);
  } finally {
    offA();
    await hostA.stop();
  }

  // Case B: applyHostFact("session_deleted") races ahead of deleteHostSession -> still strictly once
  const storeB = new MemoryBrainStageStore();
  const hostB = new ManagedBrainHost({
    store: storeB,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await hostB.start();
  const deletedEventsB: any[] = [];
  const offB = hostB.onEvent((ev: any) => {
    if (ev?.type === "session_deleted") deletedEventsB.push(ev);
  });
  try {
    const sid = await hostB.createSession({ title: "AppliedRace" });
    await hostB.deleteSession(sid);
    // Wait briefly for applied stream delivery
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(deletedEventsB.filter((e) => e.sessionId === sid).length, 1);
  } finally {
    offB();
    await hostB.stop();
  }
});

test("dismissRecovery failing after incarnation replacement does not leak stale recovery_state_changed", async () => {
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(),
  });
  await host.start();
  const recoveryEvents: any[] = [];
  const off = host.onEvent((ev: any) => {
    if (ev?.type === "recovery_state_changed") recoveryEvents.push(ev);
  });
  try {
    const sid = await host.createSession({ title: "DismissRace" });
    const hosted = host.sessions.get(sid)!;
    // Seed an unresolved tool_call + node_request stage so dismissRecovery commits a tool_result
    const callId = "tc-1";
    const callInstanceId = "st-asst:tc-1";
    await hosted.coordinator.commit(sid, "main", "tool_call", { callInstanceId, toolCallId: callId, toolName: "node_exec", input: { node: "n1", command: "uptime" } });
    await hosted.coordinator.commit(sid, "main", "node_request", {
      callInstanceId,
      toolCallId: callId,
      toolName: "node_exec",
      node: "n1",
      targetUrl: "http://127.0.0.1:9999/exec",
      pathname: "/exec",
      serializedBody: JSON.stringify({ command: "uptime", commandId: "cmd-1", commandSeq: 1 }),
    });
    // Force recovering=true and replace coordinator.commit to simulate incarnation takeover mid-dismiss
    const { setSessionRecovering } = await import("./managed-runtime.ts");
    setSessionRecovering(sid, true);
    const origCommit = hosted.coordinator.commit.bind(hosted.coordinator);
    hosted.coordinator.commit = async (...args) => {
      const receipt = await origCommit(...args);
      // Simulate session being disposed/replaced by a newer incarnation before dismissRecovery finishes
      setSessionRecovering(sid, false);
      (host as any).incarnationEpoch += 1;
      host.sessions.delete(sid);
      return receipt;
    };
    recoveryEvents.length = 0;
    await assert.rejects(
      () => host.dismissRecovery(sid),
      (err: any) =>
        err?.code === "STAGE_COMMIT_UNAVAILABLE" &&
        /Host changed while dismissing recovery/i.test(String(err?.cause?.message ?? "")),
    );
    assert.deepEqual(recoveryEvents, []);
  } finally {
    off();
    await host.stop();
  }
});

test("cold empty and newly created sessions accept first-attempt configure() without spurious draining 409, while non-empty queues stay fail-closed", async () => {
  const altModel = { ...TEST_MODEL, id: "claude-alt", name: "Claude Alt" };
  const baseProvider = makeFakeLlmProvider();
  const multiModelProvider = {
    ...baseProvider,
    getModel: (provider: string, id: string) =>
      provider === TEST_MODEL.provider && id === TEST_MODEL.id
        ? TEST_MODEL
        : provider === altModel.provider && id === altModel.id
          ? altModel
          : undefined,
    listModels: () => [TEST_MODEL, altModel],
    listAvailableModels: async () => [TEST_MODEL, altModel],
  };

  // Introduce realistic async latency on readQueue (matching HTTP brain-service) so any spurious drain() would stay pending
  class SlowQueueStore extends MemoryBrainStageStore {
    readQueueCalls = 0;
    override async readQueue(sessionId: string, branchId: string) {
      this.readQueueCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return super.readQueue(sessionId, branchId);
    }
  }

  const store = new SlowQueueStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: multiModelProvider,
  });
  await host.start();
  try {
    // 1) Brand-new session -> immediate configure() succeeds on first attempt without invoking readQueue
    const sNew = await host.createSession({ title: "Fresh" });
    assert.equal(host.sessions.get(sNew)?.draining, undefined);
    const afterThink = await host.configure(sNew, { thinkingLevel: "high" });
    assert.equal(afterThink.thinkingLevel, "high");
    const afterModel = await host.configure(sNew, { modelRef: { provider: altModel.provider, id: altModel.id } });
    assert.equal(afterModel.model.id, altModel.id);
    assert.equal(store.readQueueCalls, 0);

    // 2) Cold idle/empty session (unloaded from host RAM) -> first configure() loads & succeeds immediately
    const existingHosted = host.sessions.get(sNew)!;
    host.sessions.delete(sNew);
    existingHosted.retire();
    existingHosted.unsubscribe();
    existingHosted.session.dispose();
    existingHosted.cleanupRegistrations();

    const afterColdConfigure = await host.configure(sNew, { thinkingLevel: "medium" });
    assert.equal(afterColdConfigure.thinkingLevel, "medium");
    assert.equal(host.sessions.get(sNew)?.draining, undefined);
    assert.equal(store.readQueueCalls, 0);

    // 3) Cold session WITH a pending queued user message -> still starts drain() and rejects concurrent configure() fail-closed
    const sQueued = await host.createSession({ title: "QueuedCold" });
    const token = host.runtime.ownerToken!;
    const qStage = makeStage(sQueued, "op-queued-1", "queued_input", {
      lane: "steer",
      message: { role: "user", content: [{ type: "text", text: "run later" }], timestamp: Date.now() },
    });
    await store.commit(qStage, 0, token);
    const queuedHosted = host.sessions.get(sQueued)!;
    host.sessions.delete(sQueued);
    queuedHosted.retire();
    queuedHosted.unsubscribe();
    queuedHosted.session.dispose();
    queuedHosted.cleanupRegistrations();

    await assert.rejects(
      () => host.configure(sQueued, { thinkingLevel: "low" }),
      /wait for this session's active turn before changing its configuration/i,
    );
    assert.ok(store.readQueueCalls >= 1);
  } finally {
    await host.stop();
  }
});

test("concurrent configure() during suspended activate() serializes cleanly on loadingSessions without 409, and postEvent during activate() still drains", async () => {
  let streamedPrompts = 0;
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(() => {
      streamedPrompts += 1;
      return `reply-${streamedPrompts}`;
    }),
  });
  await host.start();
  try {
    const unload = (id: string) => {
      const hosted = host.sessions.get(id)!;
      host.sessions.delete(id);
      hosted.retire();
      hosted.unsubscribe();
      hosted.session.dispose();
      hosted.cleanupRegistrations();
    };

    // Case A: concurrent configure() while cold load is suspended inside activate() waits on loadingSessions and succeeds on 1st attempt
    const sidCfg = await host.createSession({ title: "ConcurrentConfigure" });
    unload(sidCfg);
    const sidEvt = await host.createSession({ title: "ConcurrentPostEvent" });
    unload(sidEvt);

    let releaseCfgActivate!: () => void;
    let enteredCfgActivate!: () => void;
    const cfgActivateEntered = new Promise<void>((r) => { enteredCfgActivate = r; });
    const cfgActivateGate = new Promise<void>((r) => { releaseCfgActivate = r; });
    const origActivate = (host as any).activate.bind(host);
    let interceptedCfg = false;
    let interceptedEvt = false;
    let releaseEvtActivate!: () => void;
    let enteredEvtActivate!: () => void;
    const evtActivateEntered = new Promise<void>((r) => { enteredEvtActivate = r; });
    const evtActivateGate = new Promise<void>((r) => { releaseEvtActivate = r; });

    (host as any).activate = async (hosted: any, takeover: boolean, options?: any) => {
      if (!interceptedCfg && hosted.session.sessionId === sidCfg) {
        interceptedCfg = true;
        hosted.activating = cfgActivateGate;
        enteredCfgActivate();
        await cfgActivateGate;
        hosted.activating = undefined;
      } else if (!interceptedEvt && hosted.session.sessionId === sidEvt) {
        interceptedEvt = true;
        hosted.activating = evtActivateGate;
        enteredEvtActivate();
        await evtActivateGate;
        hosted.activating = undefined;
      }
      return origActivate(hosted, takeover, options);
    };

    const loadCfg = host.ensureSessionLoaded(sidCfg);
    await cfgActivateEntered;
    assert.ok(host.sessions.has(sidCfg));
    const cfgPromise = host.configure(sidCfg, { thinkingLevel: "high" });
    releaseCfgActivate();
    await loadCfg;
    const cfgRes = await cfgPromise;
    assert.equal(cfgRes.thinkingLevel, "high");

    // Case B: postEvent + drain() arriving during suspended activate() never creates a dead hosted.draining promise and still drains once activated
    const loadEvt = host.ensureSessionLoaded(sidEvt);
    await evtActivateEntered;
    const activeHosted = host.sessions.get(sidEvt)!;
    await activeHosted.session.postEvent({
      customType: "node-bg-result",
      content: "bg done",
      display: true,
      timestamp: Date.now(),
    });
    const drainDuringActivate = (host as any).drain(activeHosted);
    assert.equal(activeHosted.draining, undefined, "drain() must not assign dead promise while activating");
    assert.equal(activeHosted.drainRequested, true);
    await drainDuringActivate;

    releaseEvtActivate();
    await loadEvt;

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && streamedPrompts === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(streamedPrompts >= 1, "postEvent during activate() must trigger drain once activated");
  } finally {
    await host.stop();
  }
});

test("GET /events?watchSessions=1 enforces executable readiness, emits sessions_watch_ready + filtered summaries, and preserves raw GET /events", async () => {
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: makeFakeLlmProvider(() => "Global watch reply"),
  });
  await host.start();
  const srv = await startServer(host);
  try {
    // 1. Raw GET /events (no watchSessions) stays 100% raw-compatible
    const rawStream = await openSseReader(`${srv.baseUrl}/events`, srv.headers);
    try {
      const initial = await rawStream.nextEvent();
      assert.equal(initial?.type, "state");
    } finally {
      await rawStream.close();
    }

    // 2. GET /events?watchSessions=1 returns sessions_watch_ready + keep-alive and streams only lightweight user session summaries
    const watchStream = await openSseReader(`${srv.baseUrl}/events?watchSessions=1`, srv.headers);
    try {
      assert.equal(watchStream.res.headers.get("connection")?.toLowerCase(), "keep-alive");
      const readyFrame = await watchStream.nextEvent();
      assert.equal(readyFrame?.type, "CUSTOM");
      assert.equal(readyFrame?.name, "sessions_watch_ready");
      assert.equal(readyFrame?.sessionId, "");
      assert.equal(readyFrame?.activationId, host.runtime.activationId);

      // Emit disallowed / stale / internal events directly through host publish pipeline and verify they are ignored
      const publish = (host as any).publish.bind(host);
      const activeActivation = host.runtime.activationId;
      publish(null);
      publish({ type: "message_update", sessionId: "user-s1", leadership: activeActivation, delta: "SECRET_DELTA" });
      publish({ type: "session_created", sessionId: "runtime:internal", leadership: activeActivation });
      publish({ type: "session_created", sessionId: "user-stale", leadership: "stale-activation" });

      // Create and run a real user session; watch stream receives session_summary_changed with zero assistant/tool body leak
      const createdId = await host.createSession({ title: "Draft Watch Target" });
      const received: any[] = [];
      const createdEv = await watchStream.nextEvent();
      received.push(createdEv);
      assert.equal(createdEv?.type, "CUSTOM");
      assert.equal(createdEv?.name, "session_summary_changed");
      assert.equal(createdEv?.sessionId, createdId);
      assert.equal(createdEv?.value?.reason, "created");

      const inputRes = await fetch(`${srv.baseUrl}/sessions/${encodeURIComponent(createdId)}/input`, {
        method: "POST",
        headers: { ...srv.headers, "content-type": "application/json" },
        body: JSON.stringify({ text: "hello global watch", lane: "steer", operationId: "op-watch-1" }),
      });
      assert.equal(inputRes.status, 202);
      let sawUserMessage = false;
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !sawUserMessage) {
        const ev = await watchStream.nextEvent(1500);
        if (!ev) break;
        received.push(ev);
        assert.equal(ev.type, "CUSTOM");
        assert.equal(ev.name, "session_summary_changed");
        if (ev.value?.reason === "message" && ev.value?.firstMessage === "hello global watch") {
          sawUserMessage = true;
        }
      }
      assert.equal(sawUserMessage, true, "expected session_summary_changed for user message");
      const serialized = JSON.stringify(received);
      assert.equal(serialized.includes("SECRET_DELTA"), false);
      assert.equal(serialized.includes("runtime:internal"), false);
      assert.equal(serialized.includes("user-stale"), false);
      assert.equal(serialized.includes("Global watch reply"), false, "assistant response text must not leak in summary stream");
    } finally {
      await watchStream.close();
    }

    // 3. Non-executable runtime (e.g., retiring / expired lease while activationId still set) fails closed with 503
    const origRuntime = host.runtime;
    Object.defineProperty(host, "runtime", {
      configurable: true,
      get: () => ({ ...origRuntime, executable: false, activationId: "act-retiring" }),
    });
    try {
      const resNotExec = await fetch(`${srv.baseUrl}/events?watchSessions=1`, { headers: srv.headers });
      assert.equal(resNotExec.status, 503);
      assert.equal((await resNotExec.json() as any).error, "leader_not_ready");
    } finally {
      Object.defineProperty(host, "runtime", {
        configurable: true,
        value: origRuntime,
        writable: true,
      });
    }

    // 4. Missing activationId fails closed with 503
    Object.defineProperty(host, "runtime", {
      configurable: true,
      get: () => ({ ...origRuntime, executable: true, activationId: undefined }),
    });
    try {
      const resNoAct = await fetch(`${srv.baseUrl}/events?watchSessions=true`, { headers: srv.headers });
      assert.equal(resNoAct.status, 503);
      assert.equal((await resNoAct.json() as any).error, "leader_not_ready");
    } finally {
      Object.defineProperty(host, "runtime", {
        configurable: true,
        value: origRuntime,
        writable: true,
      });
    }
  } finally {
    await srv.close();
    await host.stop();
  }
});

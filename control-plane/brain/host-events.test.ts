import assert from "node:assert/strict";
import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import test from "node:test";
import { BrainClient } from "./client.ts";
import { createBrainHostServer, type ManagedBrainHost } from "./host.ts";

const MAX_PENDING_BYTES = 1 << 20;

function eventHost() {
  const listeners = new Set<(event: any) => void>();
  let sequence = 0;
  const leadership = { clusterId: "events", replicaId: "r", term: 1, index: 1,
    protocolVersion: 2, capabilities: ["host-activation-v1"],
    activation: { clusterId: "events", replicaId: "r", activationIndex: 1 } };
  const view: any = { sessionId: "s", branchId: "main", index: 0, config: {}, stages: [],
    history: { head: 0, entries: [] }, leadership };
  const host = {
    runtime: { executable: true, activationId: "events:r:1", leadership },
    options: { store: { async recoveryView() { return structuredClone(view); } } }, sessions: new Map(),
    captureState() { return { config: view.config, runtime: { isStreaming: false, recovering: false },
      viewStamp: { sessionId: "s", activationId: "events:r:1", branchHead: view.history.head, runtimeSeq: sequence } }; },
    acquireSessionSubscriber() { return () => {}; },
    onEvent(listener: (event: any) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as unknown as ManagedBrainHost;
  const publish = (event: any) => {
    for (const listener of [...listeners]) listener({ ...event, sessionId: "s", leadership: "events:r:1", sequence: ++sequence });
  };
  const commit = (id: string) => {
    const message = { role: "user", content: id, timestamp: ++sequence };
    view.index++; view.history.head = view.index; view.history.entries.push(message);
    view.stages.push({ stage: { stageId: id, historyDelta: message }, receipt: { index: view.index } });
    return { type: "message_end", index: view.index, messageId: JSON.stringify(["stage", id]), message };
  };
  return { host, listeners, publish, commit };
}

class StalledSocket extends Duplex {
  override _read() {}
  override _write(_chunk: any, _encoding: any, _callback: any) {}
}

test("a stalled SSE subscriber is bounded and cannot retain its subscription after overflow", async () => {
  const h = eventHost();
  const socket = new StalledSocket();
  const request = new IncomingMessage(socket as any);
  request.method = "GET"; request.url = "/events"; request.headers = { authorization: "Bearer test" };
  const response = new ServerResponse(request); response.assignSocket(socket as any);
  const server = createBrainHostServer(h.host, "test");
  try {
    server.emit("request", request, response);
    assert.equal(h.listeners.size, 1);
    // The transport high-water mark is below this burst's size. It is not
    // itself a reason to disconnect a healthy short-lived producer burst.
    h.publish({ type: "message_update", text: "x".repeat(128 << 10) });
    assert.equal(response.destroyed, false);
    for (let i = 0; i < 100; i++) h.publish({ type: "message_update", text: "x".repeat(32 << 10) });
    assert.ok(response.writableLength <= MAX_PENDING_BYTES, `buffer grew to ${response.writableLength}`);
    assert.equal(response.destroyed, true);
    assert.equal(h.listeners.size, 0, "overflow must release the producer subscription immediately");
  } finally { response.destroy(); socket.destroy(); server.close(); }
});

test("one oversized SSE frame closes only its subscriber without buffering the frame", () => {
  const h = eventHost(); const socket = new StalledSocket();
  const request = new IncomingMessage(socket as any);
  request.method = "GET"; request.url = "/events"; request.headers = { authorization: "Bearer test" };
  const response = new ServerResponse(request); response.assignSocket(socket as any);
  const server = createBrainHostServer(h.host, "test");
  try {
    server.emit("request", request, response);
    h.publish({ type: "message_update", text: "x".repeat(MAX_PENDING_BYTES + 1) });
    assert.equal(response.destroyed, true);
    assert.ok(response.writableLength <= MAX_PENDING_BYTES);
    assert.equal(h.listeners.size, 0);
    assert.equal(h.host.runtime.executable, true);
  } finally { response.destroy(); socket.destroy(); server.close(); }
});

test("CLI reconnects after SSE overflow and recovers committed results exactly once", { timeout: 10000 }, async () => {
  const h = eventHost(); const abort = new AbortController();
  const server = createBrainHostServer(h.host, "test");
  let connections = 0, maxBuffered = 0;
  const closed: Promise<unknown>[] = [];
  server.prependListener("request", (request, response) => {
    if (request.url !== "/events") return;
    connections++;
    closed.push(once(response, "close"));
    const write = response.write.bind(response);
    response.write = ((...args: any[]) => {
      const value = (write as any)(...args);
      maxBuffered = Math.max(maxBuffered, response.writableLength);
      return value;
    }) as typeof response.write;
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const client = new BrainClient(`http://127.0.0.1:${(server.address() as any).port}`, "test");
  let resets = 0, formalEvents = 0;
  const installed = new Map<string, number>(); let a: any, b: any;
  const timeout = setTimeout(() => abort.abort(), 8000);
  try {
    for await (const event of client.events("s", abort.signal)) {
      if (event.type === "brain_reset") {
        resets++; installed.clear();
        for (const message of event.view.history.entries) installed.set(message.content, (installed.get(message.content) ?? 0) + 1);
        if (resets === 1) {
          // A producer outruns the socket during one event-loop turn. Finals
          // committed after the feed closes must arrive via its next snapshot.
          for (let i = 0; i < 160; i++) h.publish({ type: "message_update", text: "x".repeat(32 << 10) });
          a = h.commit("a"); b = h.commit("b"); h.publish(a); h.publish(b);
        } else {
          assert.equal(resets, 2);
          assert.deepEqual([...installed], [["a", 1], ["b", 1]]);
          h.publish(a); h.publish(b); h.publish(h.commit("c"));
        }
      } else if (event.type === "message_end") {
        formalEvents++;
        installed.set(event.message.content, (installed.get(event.message.content) ?? 0) + 1);
        if (event.message.content === "c") { abort.abort(); break; }
      }
    }
    assert.equal(connections, 2); assert.equal(resets, 2); assert.equal(formalEvents, 1);
    assert.deepEqual([...installed], [["a", 1], ["b", 1], ["c", 1]]);
    assert.ok(maxBuffered <= MAX_PENDING_BYTES);
  } finally {
    clearTimeout(timeout); abort.abort(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(closed);
  }
  assert.equal(h.listeners.size, 0);
});

test("session SSE delivers >1MiB STATE_SNAPSHOT and raw brain_reset cleanly, then streams live deltas", { timeout: 10000 }, async () => {
  const h = eventHost();
  const largeText = "A".repeat(1_300_000);
  const msg = { role: "toolResult", toolCallId: "tc-1", toolName: "node_read", content: [{ type: "text", text: largeText }], timestamp: 1 };
  // Populate view with >1MiB history and stages (reproducing live >1MiB session socket hang up).
  const storeView = await h.host.options.store.recoveryView("s");
  storeView.index = 10;
  storeView.history.head = 10;
  storeView.history.entries.push(msg);
  storeView.stages.push({ stage: { stageId: "st-large", sessionId: "s", branchId: "main", kind: "tool_result", historyDelta: msg } as any, receipt: { index: 10, head: 10, term: 1, stageId: "st-large", contentHash: "h" } as any });
  (h.host.options.store as any).recoveryView = async () => structuredClone(storeView);

  const server = createBrainHostServer(h.host, "test");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    // 1. Default AG-UI SSE stream (>1.25 MiB STATE_SNAPSHOT) + subsequent live delta
    const ac1 = new AbortController();
    const res1 = await fetch(`${baseUrl}/sessions/s/events?watchSessions=1`, {
      headers: { authorization: "Bearer test" },
      signal: ac1.signal,
    });
    assert.equal(res1.status, 200);
    const reader1 = res1.body!.getReader();
    const dec1 = new TextDecoder();
    let buf1 = "";
    const frames1: any[] = [];
    const readUntil = async (count: number) => {
      while (frames1.length < count) {
        const { value, done } = await reader1.read();
        if (value) buf1 += dec1.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf1.indexOf("\n")) >= 0) {
          const line = buf1.slice(0, nl);
          buf1 = buf1.slice(nl + 1);
          if (line.startsWith("data: ")) frames1.push(JSON.parse(line.slice(6)));
        }
        if (done) break;
      }
    };
    await readUntil(1);
    assert.equal(frames1[0].type, "STATE_SNAPSHOT");
    assert.equal(frames1[0].snapshot.history.entries[0].content[0].text.length, largeText.length);
    // Live delta after >1MiB snapshot must succeed without tripping backpressure eviction.
    h.publish({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hello-after-large-snapshot" },
    });
    await readUntil(3); // TEXT_MESSAGE_START + TEXT_MESSAGE_CONTENT
    assert.ok(frames1.some((f) => f.type === "TEXT_MESSAGE_CONTENT" && f.delta === "hello-after-large-snapshot"));
    // Post-compaction refresh with >1MiB STATE_SNAPSHOT must also succeed and flush subsequent live deltas.
    storeView.index = 11;
    storeView.history.head = 11;
    h.publish({ type: "session_compacted", compactedBeforeIndex: 5, index: 11 });
    await readUntil(4);
    assert.equal(frames1[3].type, "STATE_SNAPSHOT");
    assert.equal(frames1[3].index, 11);
    h.publish({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hello-after-compacted-large-snapshot" },
    });
    await readUntil(5);
    assert.ok(frames1.some((f) => f.type === "TEXT_MESSAGE_CONTENT" && f.delta === "hello-after-compacted-large-snapshot"));
    ac1.abort();
    await reader1.cancel().catch(() => {});

    // 2. Raw SSE stream (?format=raw -> >2.6 MiB brain_reset with stages + history)
    const ac2 = new AbortController();
    const res2 = await fetch(`${baseUrl}/sessions/s/events?format=raw`, {
      headers: { authorization: "Bearer test" },
      signal: ac2.signal,
    });
    assert.equal(res2.status, 200);
    const reader2 = res2.body!.getReader();
    const dec2 = new TextDecoder();
    let buf2 = "";
    let rawFrame: any;
    while (!rawFrame) {
      const { value, done } = await reader2.read();
      if (value) buf2 += dec2.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf2.indexOf("\n")) >= 0) {
        const line = buf2.slice(0, nl);
        buf2 = buf2.slice(nl + 1);
        if (line.startsWith("data: ")) {
          rawFrame = JSON.parse(line.slice(6));
          break;
        }
      }
      if (done) break;
    }
    assert.equal(rawFrame.type, "brain_reset");
    assert.equal(rawFrame.view.stages.length, 1);
    ac2.abort();
    await reader2.cancel().catch(() => {});
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("session SSE enforces hard snapshot size cap with 413 JSON, bounds stalled snapshot drain & aggregate budget, and survives duplicate socket errors", async () => {
  const h = eventHost();
  const errors: unknown[] = [];
  (h.host.options as any).onError = (err: unknown) => errors.push(err);
  const payload = "B".repeat(64 << 10);
  const view = await h.host.options.store.recoveryView("s");
  view.history.entries.push({ role: "user", content: payload, timestamp: 1 });
  (h.host.options.store as any).recoveryView = async () => structuredClone(view);

  // 1. Snapshot exceeding maxSnapshotFrameBytes returns HTTP 413 JSON cleanly (never silent socket hang up)
  const capServer = createBrainHostServer(h.host, "test", undefined, { maxSnapshotFrameBytes: 16 << 10 });
  capServer.listen(0, "127.0.0.1");
  await once(capServer, "listening");
  try {
    const res = await fetch(`http://127.0.0.1:${(capServer.address() as any).port}/sessions/s/events`, {
      headers: { authorization: "Bearer test" },
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as any;
    assert.equal(body.error, "session_snapshot_too_large");
    assert.equal(errors.length, 1);
    assert.equal(h.listeners.size, 0);
  } finally {
    capServer.closeAllConnections();
    await new Promise<void>((resolve) => capServer.close(() => resolve()));
  }

  // 2. Stalled snapshot drain times out cleanly, releases subscriber & aggregate budget, and rejects concurrent over-budget subscriber with 503
  const drainServer = createBrainHostServer(h.host, "test", undefined, {
    maxSnapshotFrameBytes: 256 << 10,
    maxTotalSnapshotInflightBytes: 80 << 10,
    snapshotDrainTimeoutMs: 120,
  });
  const stalledSock1 = new StalledSocket();
  const req1 = new IncomingMessage(stalledSock1 as any);
  req1.method = "GET";
  req1.url = "/sessions/s/events";
  req1.headers = { authorization: "Bearer test" };
  const res1 = new ServerResponse(req1);
  res1.assignSocket(stalledSock1 as any);
  drainServer.emit("request", req1, res1);
  // Wait a tick for recoveryView() + response.write() to enter draining state
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(res1.destroyed, false);

  // Second concurrent subscriber must hit 503 snapshot_memory_budget_exceeded while first is draining
  drainServer.listen(0, "127.0.0.1");
  await once(drainServer, "listening");
  try {
    const overBudget = await fetch(`http://127.0.0.1:${(drainServer.address() as any).port}/sessions/s/events`, {
      headers: { authorization: "Bearer test" },
    });
    assert.equal(overBudget.status, 503);
    const body = (await overBudget.json()) as any;
    assert.equal(body.error, "snapshot_memory_budget_exceeded");

    // Wait for stalled subscriber 1 to hit snapshotDrainTimeoutMs and release budget
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(res1.destroyed, true);
    assert.equal(h.listeners.size, 0);

    // Duplicate error events on ServerResponse must never crash Node with ERR_UNHANDLED_ERROR
    assert.doesNotThrow(() => {
      res1.emit("error", new Error("first EPIPE"));
      res1.emit("error", new Error("second ECONNRESET"));
    });

    // After stalled subscriber released budget, a healthy subscriber succeeds immediately
    const ac = new AbortController();
    const okRes = await fetch(`http://127.0.0.1:${(drainServer.address() as any).port}/sessions/s/events`, {
      headers: { authorization: "Bearer test" },
      signal: ac.signal,
    });
    assert.equal(okRes.status, 200);
    ac.abort();
    await okRes.body?.cancel().catch(() => {});
  } finally {
    res1.destroy();
    stalledSock1.destroy();
    drainServer.closeAllConnections();
    await new Promise<void>((resolve) => drainServer.close(() => resolve()));
  }
});

test("session SSE disconnects instead of silently dropping events on >4096 pre-ready buffer overflow", async () => {
  const h = eventHost();
  let releaseView!: () => void;
  const gate = new Promise<void>((r) => { releaseView = r; });
  const baseRecovery = h.host.options.store.recoveryView.bind(h.host.options.store);
  (h.host.options.store as any).recoveryView = async (id: string) => {
    await gate;
    return baseRecovery(id);
  };
  const sock = new StalledSocket();
  const req = new IncomingMessage(sock as any);
  req.method = "GET";
  req.url = "/sessions/s/events";
  req.headers = { authorization: "Bearer test" };
  const res = new ServerResponse(req);
  res.assignSocket(sock as any);
  const server = createBrainHostServer(h.host, "test");
  try {
    server.emit("request", req, res);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.listeners.size, 1);
    for (let i = 0; i < 4097; i++) {
      h.publish({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    }
    assert.equal(res.destroyed, true);
    assert.equal(h.listeners.size, 0);
  } finally {
    releaseView();
    res.destroy();
    sock.destroy();
    server.close();
  }
});

test("createBrainHostServer guards post-header exceptions without unhandledRejection or hung socket", async () => {
  const h = eventHost();
  const reported: unknown[] = [];
  (h.host.options as any).onError = (err: unknown) => reported.push(err);
  (h.host as any).captureState = () => {
    throw new Error("boom after headers");
  };
  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.on("unhandledRejection", onUnhandled);
  const server = createBrainHostServer(h.host, "test");
  // Inject a pre-written header on /sessions/s/state to simulate a route throwing after headersSent
  server.prependListener("request", (req, res) => {
    if (req.url === "/sessions/s/state") {
      res.writeHead(200, { "content-type": "text/plain" });
    }
  });
  (h.host as any).ensureSessionLoaded = async () => {};
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await assert.rejects(
      fetch(`http://127.0.0.1:${(server.address() as any).port}/sessions/s/state`, {
        headers: { authorization: "Bearer test" },
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(unhandled, false, "post-header exception must not produce unhandledRejection");
    assert.ok(reported.some((e) => e instanceof Error && e.message === "boom after headers"));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

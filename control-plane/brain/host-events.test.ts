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
    captureState() { return { runtime: { isStreaming: false, recovering: false },
      viewStamp: { sessionId: "s", activationId: "events:r:1", branchHead: view.history.head, runtimeSeq: sequence } }; },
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

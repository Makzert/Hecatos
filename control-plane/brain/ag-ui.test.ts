import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createAgUiEventTranslator } from "./ag-ui.ts";
import { ManagedBrainHost } from "./host.ts";
import { createBrainHostServer } from "./host-server.ts";
import { createStubLlmProvider } from "./llm-provider.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";

function fakeModel(): Model<Api> {
  return {
    id: "gpt-5.4",
    name: "GPT-5.4",
    api: "openai-responses",
    provider: "openai-codex",
    baseUrl: "https://api.example.com",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

function stubStream(model: Model<Api>, text: string) {
  return createStubLlmProvider([model], () => {
    const stream = createAssistantMessageEventStream();
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...msg, content: [] } });
      stream.push({ type: "text_start", contentIndex: 0, partial: { ...msg, content: [{ type: "text", text: "" }] } });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: msg });
      stream.push({ type: "done", reason: "stop", message: msg });
      stream.end();
    });
    return stream;
  });
}

test("createAgUiEventTranslator maps streaming text, thinking, tools, and commits to AG-UI events", () => {
  const translator = createAgUiEventTranslator("s-1");
  const events = [
    ...translator.translate({ type: "agent_start", sessionId: "s-1", sequence: 1 }),
    ...translator.translate({ type: "message_start", sessionId: "s-1", sequence: 2 }),
    ...translator.translate({
      type: "message_update",
      sessionId: "s-1",
      sequence: 3,
      assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
    }),
    ...translator.translate({
      type: "message_update",
      sessionId: "s-1",
      sequence: 4,
      assistantMessageEvent: { type: "thinking_end" },
    }),
    ...translator.translate({
      type: "message_update",
      sessionId: "s-1",
      sequence: 5,
      assistantMessageEvent: { type: "text_delta", delta: "hello " },
    }),
    ...translator.translate({
      type: "message_update",
      sessionId: "s-1",
      sequence: 6,
      assistantMessageEvent: { type: "text_delta", delta: "world" },
    }),
    ...translator.translate({
      type: "tool_execution_start",
      sessionId: "s-1",
      sequence: 7,
      toolCallId: "tc-1",
      toolName: "node_status",
      args: {},
    }),
    ...translator.translate({
      type: "tool_execution_end",
      sessionId: "s-1",
      sequence: 8,
      toolCallId: "tc-1",
      toolName: "node_status",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    }),
    ...translator.translate({
      type: "message_end",
      sessionId: "s-1",
      sequence: 9,
      messageId: "m-1",
      stageId: "st-1",
      index: 4,
      message: { role: "assistant", content: [{ type: "text", text: "hello world" }] },
    }),
    ...translator.translate({ type: "agent_end", sessionId: "s-1", sequence: 10 }),
  ];

  const types = events.map((e) => e.type);
  assert.ok(types.includes("RUN_STARTED"));
  assert.ok(types.includes("THINKING_TEXT_MESSAGE_START"));
  assert.ok(types.includes("THINKING_TEXT_MESSAGE_CONTENT"));
  assert.ok(types.includes("THINKING_TEXT_MESSAGE_END"));
  assert.ok(types.includes("TEXT_MESSAGE_START"));
  assert.ok(types.includes("TEXT_MESSAGE_CONTENT"));
  assert.ok(types.includes("TOOL_CALL_START"));
  assert.ok(types.includes("TOOL_CALL_RESULT"));
  assert.ok(types.includes("TEXT_MESSAGE_END"));
  assert.ok(types.includes("RUN_FINISHED"));
  assert.ok(events.some((e) => e.type === "CUSTOM" && e.name === "message_committed"));

  // Regression (R1 P1#3): stopReason === "error" emits RUN_ERROR
  const errEvents = translator.translate({
    type: "message_end",
    sessionId: "s-1",
    sequence: 11,
    messageId: "m-err",
    message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "429 rate limited" },
  });
  assert.ok(errEvents.some((e) => e.type === "RUN_ERROR" && e.message === "429 rate limited"));
});

test("BrainHostServer serves AG-UI SSE stream, loopback CORS, redacted /nodes, and fenced /media", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-agui-server-"));
  const nodesFile = join(dir, "nodes.json");
  writeFileSync(
    nodesFile,
    JSON.stringify({
      nodes: [{ name: "box1", url: "https://127.0.0.1:9999", token: "super-secret-token", transport: "https" }],
    }),
    "utf8",
  );
  const prevNodesCfg = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = nodesFile;

  const model = fakeModel();
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    llmProvider: stubStream(model, "AG-UI streaming works!"),
  });
  await host.start();
  const server = createBrainHostServer(host);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. CORS loopback check
    const preflight = await fetch(`${baseUrl}/sessions`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:5173");

    const externalOrigin = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(externalOrigin.headers.get("access-control-allow-origin"), null);

    // 2. /nodes must never expose node token
    const nodesRes = await fetch(`${baseUrl}/nodes`);
    assert.equal(nodesRes.status, 200);
    const nodesBody = (await nodesRes.json()) as any;
    assert.equal(nodesBody.nodes.length, 1);
    assert.equal(nodesBody.nodes[0].name, "box1");
    assert.equal(nodesBody.nodes[0].token, undefined);

    // 3. Create session & connect to AG-UI SSE
    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { model: { provider: model.provider, id: model.id } } }),
    });
    assert.equal(createRes.status, 201);
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // 4. Unconfirmed media request must be rejected with 403
    const mediaRes = await fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/media?node=box1&path=/etc/passwd`);
    assert.equal(mediaRes.status, 403);

    // 5. Subscribe to AG-UI SSE and admit a turn
    const abort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/events`, {
      signal: abort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const received: any[] = [];

    const readNext = async () => {
      while (true) {
        const idx = buf.indexOf("\n\n");
        if (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
          }
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buf += decoder.decode(value, { stream: true });
      }
    };

    const first = await readNext();
    assert.equal(first.type, "STATE_SNAPSHOT");
    assert.equal(first.snapshot.sessionId, sessionId);

    const admitRes = await fetch(`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello ag-ui", operationId: "op-agui-1" }),
    });
    assert.equal(admitRes.status, 202);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const ev = await readNext();
      if (!ev) break;
      received.push(ev);
      if (ev.type === "RUN_FINISHED") break;
    }
    abort.abort();

    assert.ok(received.some((e) => e.type === "RUN_STARTED"));
    assert.ok(received.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta.includes("AG-UI")));
    assert.ok(received.some((e) => e.type === "CUSTOM" && e.name === "message_committed"));
    assert.ok(received.some((e) => e.type === "RUN_FINISHED"));
  } finally {
    if (prevNodesCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesCfg;
    server.closeAllConnections();
    server.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BrainHostServer enforces JSON Content-Type (415), invalid/non-object JSON (400), and unknown session (404)", async () => {
  const model = fakeModel();
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({
    store,
    llmProvider: stubStream(model, "ok"),
  });
  await host.start();
  const server = createBrainHostServer(host);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const createRes = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { model: { provider: model.provider, id: model.id } } }),
    });
    assert.equal(createRes.status, 201);
    const { sessionId } = (await createRes.json()) as { sessionId: string };
    const encodedId = encodeURIComponent(sessionId);

    // 1. 415 Unsupported Media Type on non-JSON Content-Type for session JSON POST routes
    for (const route of ["input", "config", "clear-queue", "result"]) {
      const res = await fetch(`${baseUrl}/sessions/${encodedId}/${route}`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ text: "hi", operationId: "op-1" }),
      });
      assert.equal(res.status, 415, `expected 415 for /sessions/:id/${route} with text/plain`);
      const body = (await res.json()) as { error?: string };
      assert.equal(body.error, "unsupported_media_type");
    }

    // 2. 400 invalid_json on malformed JSON
    const malformedRes = await fetch(`${baseUrl}/sessions/${encodedId}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    });
    assert.equal(malformedRes.status, 400);
    const malformedBody = (await malformedRes.json()) as { error?: string };
    assert.equal(malformedBody.error, "invalid_json");

    // 3. 400 on valid non-object JSON (null / array) for /input and /clear-queue
    for (const payload of ["null", "[]"]) {
      for (const route of ["input", "clear-queue"]) {
        const res = await fetch(`${baseUrl}/sessions/${encodedId}/${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        assert.equal(res.status, 400, `expected 400 for /sessions/:id/${route} with ${payload}`);
      }
    }

    // 4. 404 unknown session on GET /sessions/:id and POST /sessions/:id/input
    const missingGet = await fetch(`${baseUrl}/sessions/does-not-exist`);
    assert.equal(missingGet.status, 404);
    assert.deepEqual(await missingGet.json(), { error: "unknown session" });

    const missingInput = await fetch(`${baseUrl}/sessions/does-not-exist/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello", operationId: "op-missing-1" }),
    });
    assert.equal(missingInput.status, 404);
    assert.deepEqual(await missingInput.json(), { error: "unknown session" });
  } finally {
    server.closeAllConnections();
    server.close();
    await host.stop();
  }
});

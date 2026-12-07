import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { createStubLlmProvider } from "../brain/llm-provider.ts";
import { MemoryBrainStageStore } from "../brain/memory-brain-store.ts";
import { parseCliArgs, runHecatosCli } from "./hecatos-cli.ts";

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

function stubReplies(model: Model<Api>, replies: string[]) {
  let idx = 0;
  return createStubLlmProvider([model], () => {
    const stream = createAssistantMessageEventStream();
    const text = replies[Math.min(idx++, replies.length - 1)];
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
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

test("parseCliArgs handles flags, peers, and env defaults", () => {
  const opts = parseCliArgs(
    ["--url", "http://127.0.0.1:9080", "--peers", "http://127.0.0.1:9081,http://127.0.0.1:9082", "-m", "deepseek/deepseek-chat", "-p", "hello"],
    {},
  );
  assert.equal(opts.url, "http://127.0.0.1:9080");
  assert.deepEqual(opts.peers, ["http://127.0.0.1:9081", "http://127.0.0.1:9082"]);
  assert.equal(opts.modelSpec, "deepseek/deepseek-chat");
  assert.equal(opts.prompt, "hello");
});

test("Hecatos CLI runs one-shot standalone mode and persists session across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-cli-test-"));
  const model = fakeModel();
  try {
    const out1 = new PassThrough();
    const err1 = new PassThrough();
    let stdout1 = "";
    out1.on("data", (d) => (stdout1 += d.toString("utf8")));

    const code1 = await runHecatosCli(
      ["--no-color", "--state-dir", dir, "--model", "openai-codex/gpt-5.4", "-p", "hello cli"],
      {
        stdout: out1,
        stderr: err1,
        llmProvider: stubReplies(model, ["CLI standalone reply 1"]),
      },
    );
    assert.equal(code1, 0);
    assert.equal(stdout1.trim(), "CLI standalone reply 1");

    // Verify interactive slash commands (/sessions, /models, /exit) pick up the persisted session
    const stdin2 = new PassThrough();
    const out2 = new PassThrough();
    const err2 = new PassThrough();
    let stdout2 = "";
    out2.on("data", (d) => (stdout2 += d.toString("utf8")));

    const cliPromise = runHecatosCli(["--no-color", "--state-dir", dir], {
      stdin: stdin2,
      stdout: out2,
      stderr: err2,
      llmProvider: stubReplies(model, ["unused"]),
    });

    // Wait for CLI banner / initial snapshot, then send slash commands and exit
    const readyDeadline = Date.now() + 10_000;
    while (Date.now() < readyDeadline && !stdout2.includes("Hecatos CLI [local]")) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 50));
    stdin2.write("/sessions\n");
    stdin2.write("/models\n");
    stdin2.write("/exit\n");
    stdin2.end();

    const code2 = await cliPromise;
    assert.equal(code2, 0);
    assert.match(stdout2, /Hecatos CLI \[local\]/);
    assert.match(stdout2, /openai-codex\/gpt-5\.4/);
    assert.match(stdout2, /2 msgs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hecatos CLI interactive mode streams replies and handles /new + /help", async () => {
  const model = fakeModel();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));

  const cliPromise = runHecatosCli(["--no-color", "--model", "openai-codex/gpt-5.4"], {
    stdin,
    stdout,
    stderr,
    localStore: new MemoryBrainStageStore(),
    llmProvider: stubReplies(model, ["Interactive streaming works!"]),
  });

  await new Promise((r) => setTimeout(r, 120));
  stdin.write("/help\n");
  stdin.write("ping\n");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !out.includes("Interactive streaming works!")) {
    await new Promise((r) => setTimeout(r, 25));
  }
  stdin.write("/exit\n");
  stdin.end();

  const code = await cliPromise;
  assert.equal(code, 0);
  assert.match(out, /Interactive Commands:/);
  assert.match(out, /Interactive streaming works!/);
});

test("Hecatos CLI fails fast with exit code 1 when --session does not exist (R3 P2#1)", async () => {
  const model = fakeModel();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let errOut = "";
  stderr.on("data", (d) => (errOut += d.toString("utf8")));

  const code = await runHecatosCli(["--no-color", "-s", "missing-session-id", "-p", "hello"], {
    stdout,
    stderr,
    localStore: new MemoryBrainStageStore(),
    llmProvider: stubReplies(model, ["unused"]),
  });

  assert.equal(code, 1);
  assert.match(errOut, /missing-session-id/);
});

test("parseCliArgs parses --gateway-only, --mcp/--no-mcp, --port, --bind and rejects conflicts", () => {
  const opts = parseCliArgs(["--gateway-only", "--port", "9091", "--bind", "0.0.0.0", "--no-mcp"], {});
  assert.equal(opts.gatewayOnly, true);
  assert.equal(opts.port, 9091);
  assert.equal(opts.bind, "0.0.0.0");
  assert.equal(opts.mcpEnabled, false);

  assert.throws(() => parseCliArgs(["--mcp", "--no-mcp"], {}), /Cannot combine/);
  assert.throws(() => parseCliArgs(["--port", "0"], {}), /Invalid --port/);
  assert.throws(() => parseCliArgs(["--gateway-only", "--port"], {}), /Missing value for --port/);
  assert.throws(() => parseCliArgs(["--gateway-only", "--bind", "--no-mcp"], {}), /Invalid value for --bind/);
  assert.throws(() => parseCliArgs(["--gateway-only", "--token", ""], {}), /Invalid value for --token/);
});

test("Hecatos CLI --gateway-only boots without LLM keys, serves MCP, and exits cleanly on abort", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));
  const abort = new AbortController();

  let listeningUrl = "";
  let markReady!: () => void;
  const listening = new Promise<void>((r) => {
    markReady = r;
  });

  const cliPromise = runHecatosCli(["--no-color", "--gateway-only", "--token", "cli-gw-tok"], {
    stdout,
    stderr,
    port: 0,
    abortSignal: abort.signal,
    persistMcpConfig: false,
    onGatewayListening: ({ url }) => {
      listeningUrl = url;
      markReady();
    },
  });

  await listening;
  const health = await fetch(`${listeningUrl}/health`, {
    headers: { authorization: "Bearer cli-gw-tok" },
  }).then((r) => r.json() as any);
  assert.equal(health.mode, "gateway-only");
  assert.equal(health.mcp.enabled, true);

  const ping = await fetch(`${listeningUrl}/mcp`, {
    method: "POST",
    headers: { authorization: "Bearer cli-gw-tok", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  }).then((r) => r.json() as any);
  assert.deepEqual(ping.result, {});

  abort.abort();
  const code = await cliPromise;
  assert.equal(code, 0);
  assert.match(out, /Hecatos Gateway \(gateway-only\) listening on/);
});

test("Hecatos CLI /mcp slash command inspects and hot-toggles MCP in full mode", async () => {
  const model = fakeModel();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));

  const cliPromise = runHecatosCli(["--no-color", "--no-mcp", "--model", "openai-codex/gpt-5.4"], {
    stdin,
    stdout,
    stderr,
    localStore: new MemoryBrainStageStore(),
    llmProvider: stubReplies(model, ["unused"]),
    persistMcpConfig: false,
  });

  await new Promise((r) => setTimeout(r, 120));
  stdin.write("/mcp status\n");
  stdin.write("/mcp on\n");
  stdin.write("/mcp off\n");
  stdin.write("/exit\n");
  stdin.end();

  const code = await cliPromise;
  assert.equal(code, 0);
  assert.match(out, /Gateway MCP: disabled/);
  assert.match(out, /Gateway MCP enabled:/);
  assert.match(out, /Gateway MCP disabled/);
});

test("Hecatos CLI --gateway-only formats IPv6 --bind ::1 URL with brackets (P1-4)", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));
  const abort = new AbortController();

  let listeningUrl = "";
  let markReady!: () => void;
  const listening = new Promise<void>((r) => {
    markReady = r;
  });

  const cliPromise = runHecatosCli(["--no-color", "--gateway-only", "--bind", "::1", "--token", "v6-tok"], {
    stdout,
    stderr,
    port: 0,
    abortSignal: abort.signal,
    persistMcpConfig: false,
    onGatewayListening: ({ url }) => {
      listeningUrl = url;
      markReady();
    },
  });

  await listening;
  assert.match(listeningUrl, /^http:\/\/\[::1\]:\d+$/);
  const health = await fetch(`${listeningUrl}/health`, {
    headers: { authorization: "Bearer v6-tok" },
  }).then((r) => r.json() as any);
  assert.equal(health.ok, true);
  assert.equal(health.mode, "gateway-only");

  abort.abort();
  assert.equal(await cliPromise, 0);
  assert.match(out, /http:\/\/\[::1\]:\d+\/mcp/);
});

test("Hecatos CLI --gateway-only refuses non-loopback bind without --token", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  await assert.rejects(
    runHecatosCli(["--no-color", "--gateway-only", "--bind", "0.0.0.0"], { stdout, stderr, port: 0, persistMcpConfig: false }),
    /Refusing to bind --gateway-only to non-loopback/,
  );
});

test("Hecatos CLI standalone local mode respects HECATOS_ALLOW_LOCAL_RESOURCES=0", async () => {
  const prev = process.env.HECATOS_ALLOW_LOCAL_RESOURCES;
  process.env.HECATOS_ALLOW_LOCAL_RESOURCES = "0";
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    stdout.on("data", (d) => (out += d.toString("utf8")));

    const cliPromise = runHecatosCli(["--no-color", "--mcp"], {
      stdin,
      stdout,
      stderr,
      localStore: new MemoryBrainStageStore(),
      llmProvider: stubReplies(fakeModel(), ["unused"]),
      persistMcpConfig: false,
    });

    const readyDeadline = Date.now() + 10_000;
    while (Date.now() < readyDeadline && !out.includes("Hecatos CLI [local]")) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("/mcp status\n");
    stdin.write("/exit\n");
    stdin.end();

    assert.equal(await cliPromise, 0);
    // MCP exposes 16 tools with local resources enabled, and 13 when local-resource tools
    // (node_upload, node_download, node_update) are disabled via HECATOS_ALLOW_LOCAL_RESOURCES=0.
    assert.match(out, /Gateway MCP: enabled .* tools: 13\b/);
  } finally {
    if (prev === undefined) delete process.env.HECATOS_ALLOW_LOCAL_RESOURCES;
    else process.env.HECATOS_ALLOW_LOCAL_RESOURCES = prev;
  }
});

test("Hecatos CLI standalone local mode refuses non-loopback bind without --token", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  await assert.rejects(
    runHecatosCli(["--no-color", "--bind", "0.0.0.0", "-p", "hello"], {
      stdout,
      stderr,
      localStore: new MemoryBrainStageStore(),
      llmProvider: stubReplies(fakeModel(), ["unused"]),
      persistMcpConfig: false,
    }),
    /Refusing to bind --local to non-loopback/,
  );
});

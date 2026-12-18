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
import { handleSlashCommand } from "./cli-commands.ts";
import { makeStyle } from "./cli-args.ts";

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

test("bin/hecatos.mjs executes in-process, survives symlinks & poisoned caller tsconfig/TSX_TSCONFIG_PATH, and reports missing dependencies cleanly", async () => {
  const { execFile } = await import("node:child_process");
  const { copyFileSync, mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);

  const binPath = resolve(import.meta.dirname, "..", "bin", "hecatos.mjs");
  const dir = mkdtempSync(join(tmpdir(), "hecatos-bin-test-"));

  const runBin = async (
    script: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    nodeArgs: string[] = [],
  ) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [...nodeArgs, script, ...args], {
        cwd,
        env,
        timeout: 15_000,
      });
      return { code: 0, stdout, stderr };
    } catch (err: any) {
      return {
        code: typeof err.code === "number" ? err.code : 1,
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? ""),
      };
    }
  };

  try {
    // 1. Direct execution: --help exits 0; unknown flag exits 2; Node < 22 exits 1 with friendly version message
    const oldNodePreload =
      "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'20.10.0'})";
    const oldNodeRes = await runBin(binPath, ["--help"], dir, process.env, ["--import", oldNodePreload]);
    assert.equal(oldNodeRes.code, 1);
    assert.match(oldNodeRes.stderr, /Hecatos requires Node\.js 22\+ \(detected v20\.10\.0\)/);

    const helpRes = await runBin(binPath, ["--help"], dir, process.env);
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage:\n\s+hecatos \[options\]/);

    const badFlagRes = await runBin(binPath, ["--definitely-unknown-flag"], dir, process.env);
    assert.equal(badFlagRes.code, 2);
    assert.match(badFlagRes.stderr, /Unknown option/);

    // 2. Poisoned caller cwd tsconfig.json + broken ambient TSX_TSCONFIG_PATH + symlink with NODE_PRESERVE_SYMLINKS=1
    const projectDir = join(dir, "foreign-ts-project");
    mkdirSync(join(projectDir, "poison"), { recursive: true });
    writeFileSync(join(projectDir, "poison", "typebox.ts"), "throw new Error('hijacked typebox');\n");
    writeFileSync(
      join(projectDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "*": ["./poison/*"],
            typebox: ["./poison/typebox.ts"],
          },
        },
      }),
    );

    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_PRESERVE_SYMLINKS: "1",
      TSX_TSCONFIG_PATH: "./nonexistent-tsconfig.json",
    };

    const poisonedDirect = await runBin(binPath, ["--help"], projectDir, poisonedEnv);
    assert.equal(poisonedDirect.code, 0, poisonedDirect.stderr);
    assert.match(poisonedDirect.stdout, /Hecatos Terminal CLI/);

    // Directory junction works unprivileged on Windows as well as macOS/Linux, and --preserve-symlinks-main
    // keeps import.meta.url uncanonicalized on entry so realpathSync in bin/hecatos.mjs is genuinely exercised.
    const junctionBinDir = join(dir, "junction-bin");
    symlinkSync(resolve(binPath, ".."), junctionBinDir, "junction");
    const junctionRes = await runBin(
      join(junctionBinDir, "hecatos.mjs"),
      ["--help"],
      projectDir,
      poisonedEnv,
      ["--preserve-symlinks-main"],
    );
    assert.equal(junctionRes.code, 0, junctionRes.stderr);
    assert.match(junctionRes.stdout, /Hecatos Terminal CLI/);

    const symlinkDir = join(dir, "linked-bin");
    mkdirSync(symlinkDir, { recursive: true });
    const linkedScript = join(symlinkDir, "hecatos");
    let symlinkCreated = false;
    try {
      symlinkSync(binPath, linkedScript);
      symlinkCreated = true;
    } catch (err: any) {
      if (!(process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES"))) {
        throw err;
      }
    }
    if (symlinkCreated) {
      const linkedRes = await runBin(linkedScript, ["--help"], projectDir, poisonedEnv, ["--preserve-symlinks-main"]);
      assert.equal(linkedRes.code, 0, linkedRes.stderr);
      assert.match(linkedRes.stdout, /Hecatos Terminal CLI/);
    }

    // 3. Isolated copy without node_modules reports clean install instruction and exits 1;
    //    isolated copy with fake node_modules but missing tsconfig.json fails closed (never reads caller cwd tsconfig).
    const isolatedPkgDir = join(dir, "isolated-no-deps");
    const isolatedDir = join(isolatedPkgDir, "bin");
    const isolatedHome = join(dir, "isolated-home");
    mkdirSync(isolatedDir, { recursive: true });
    mkdirSync(isolatedHome, { recursive: true });
    const isolatedBin = join(isolatedDir, "hecatos.mjs");
    copyFileSync(binPath, isolatedBin);

    const missingDeps = await runBin(isolatedBin, ["--help"], isolatedHome, {
      ...process.env,
      NODE_PATH: "",
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
    });
    assert.equal(missingDeps.code, 1);
    assert.match(missingDeps.stderr, /Install dependencies first: \(cd control-plane && npm ci\)/);
    assert.doesNotMatch(missingDeps.stderr, /ERR_MODULE_NOT_FOUND/);

    for (const dep of ["@earendil-works/pi-ai", "typebox"]) {
      const depDir = join(isolatedPkgDir, "node_modules", dep);
      mkdirSync(depDir, { recursive: true });
      writeFileSync(join(depDir, "package.json"), JSON.stringify({ name: dep, version: "0.0.0" }));
    }
    symlinkSync(
      resolve(import.meta.dirname, "..", "node_modules", "tsx"),
      join(isolatedPkgDir, "node_modules", "tsx"),
      "junction",
    );
    const missingTsconfig = await runBin(isolatedBin, ["--help"], projectDir, poisonedEnv);
    assert.equal(missingTsconfig.code, 1);
    assert.match(missingTsconfig.stderr, /Missing control-plane tsconfig\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hecatos CLI exits cleanly with code 1 and zero lingering SSE reconnect loops when embedded brain exits unexpectedly", async () => {
  const model = fakeModel();

  // Case 1: Embedded brain exits during initial /sessions lookup (after client.locate() succeeds, before REPL starts)
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let errOut = "";
    stdout.on("data", (d) => (out += d.toString("utf8")));
    stderr.on("data", (d) => (errOut += d.toString("utf8")));

    const store = new MemoryBrainStageStore();
    let triggerExit: ((info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void) | undefined;
    let fired = false;
    const origListSessions = store.listSessions.bind(store);
    store.listSessions = async () => {
      const res = await origListSessions();
      if (!fired) {
        fired = true;
        triggerExit?.({ code: 1, signal: null, stderr: "boom during startup" });
      }
      return res;
    };

    const code = await runHecatosCli(["--no-color", "--no-mcp", "--model", "openai-codex/gpt-5.4"], {
      stdin,
      stdout,
      stderr,
      llmProvider: stubReplies(model, ["unused"]),
      persistMcpConfig: false,
      startEmbeddedBrainImpl: async (opts) => {
        triggerExit = opts.onUnexpectedExit;
        return {
          store: store as any,
          httpUrl: "http://127.0.0.1:0",
          raftAddress: "127.0.0.1:0",
          pid: 12345,
          close: async () => {},
        };
      },
    });

    assert.equal(code, 1);
    assert.match(errOut, /\[brain fatal\][\s\S]*boom during startup/);
    // Confirm no lingering agUiEvents background reconnect loop survived after return
    const outAfterReturn = out;
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(out, outAfterReturn, "no background SSE reconnect spam may occur after fatal exit");
    assert.doesNotMatch(out, /reconnecting/);
  }

  // Case 2: Embedded brain exits while interactive REPL is active -> prompt exit code 1 + immediate stream abort
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let errOut = "";
    stdout.on("data", (d) => (out += d.toString("utf8")));
    stderr.on("data", (d) => (errOut += d.toString("utf8")));

    const store = new MemoryBrainStageStore();
    let triggerExit: ((info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void) | undefined;

    const cliPromise = runHecatosCli(["--no-color", "--no-mcp", "--model", "openai-codex/gpt-5.4"], {
      stdin,
      stdout,
      stderr,
      llmProvider: stubReplies(model, ["unused"]),
      persistMcpConfig: false,
      startEmbeddedBrainImpl: async (opts) => {
        triggerExit = opts.onUnexpectedExit;
        return {
          store: store as any,
          httpUrl: "http://127.0.0.1:0",
          raftAddress: "127.0.0.1:0",
          pid: 12346,
          close: async () => {},
        };
      },
    });

    const readyDeadline = Date.now() + 5_000;
    while (Date.now() < readyDeadline && !out.includes("Hecatos CLI [local]")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.match(out, /Hecatos CLI \[local\]/);

    const exitStarted = Date.now();
    triggerExit?.({ code: null, signal: "SIGKILL", stderr: "killed while active" });
    const code = await cliPromise;
    assert.equal(code, 1);
    assert.ok(Date.now() - exitStarted < 3_000, "REPL must exit promptly on embedded brain death");
    assert.match(errOut, /\[brain fatal\][\s\S]*SIGKILL/);

    const outAfterReturn = out;
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(out, outAfterReturn, "stream loop must stay aborted after REPL fatal teardown");
  }

  // Case 3: Embedded brain exits while client.locate() is in flight -> locate() aborts and CLI returns 1 cleanly (no rejection)
  {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let errOut = "";
    stderr.on("data", (d) => (errOut += d.toString("utf8")));

    const store = new MemoryBrainStageStore();
    let triggerExit: ((info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void) | undefined;
    let locateAborted = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((input: any, init?: any) => {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      if (url.endsWith("/health") && triggerExit && !locateAborted) {
        locateAborted = true;
        return new Promise((_resolve, reject) => {
          const sig: AbortSignal | undefined = init?.signal;
          const onAbort = () => reject(sig?.reason ?? new DOMException("Aborted", "AbortError"));
          sig?.addEventListener("abort", onAbort, { once: true });
          triggerExit!({ code: 1, signal: null, stderr: "died during locate" });
          if (sig?.aborted) onAbort();
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const code = await runHecatosCli(["--no-color", "--no-mcp", "--model", "openai-codex/gpt-5.4"], {
        stdin,
        stdout,
        stderr,
        llmProvider: stubReplies(model, ["unused"]),
        persistMcpConfig: false,
        startEmbeddedBrainImpl: async (opts) => {
          triggerExit = opts.onUnexpectedExit;
          return {
            store: store as any,
            httpUrl: "http://127.0.0.1:0",
            raftAddress: "127.0.0.1:0",
            pid: 12347,
            close: async () => {},
          };
        },
      });
      assert.equal(locateAborted, true, "must have intercepted client.locate() /health request");
      assert.equal(code, 1);
      assert.match(errOut, /\[brain fatal\][\s\S]*died during locate/);
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test("handleSlashCommand /nodes renders active node activity and omits idle activity; /sessions renders empty state", async () => {
  const outNodes = new PassThrough();
  let nodesText = "";
  outNodes.on("data", (d) => (nodesText += d.toString("utf8")));

  const fakeClient = {
    currentBaseUrl: "http://127.0.0.1:9080",
    async request(path: string) {
      if (path === "/nodes?probe=1") {
        return {
          nodes: [
            {
              name: "busy-box",
              url: "https://busy:9100",
              online: true,
              health: {
                hostname: "busy-host",
                os: "linux",
                arch: "amd64",
                version: "0.2.0",
                mutationLane: { busy: true, queueDepth: 1, holder: { kind: "bg-start", bgId: "bg-1", elapsedMs: 2500 } },
                runningBgCount: 2,
              },
            },
            {
              name: "idle-box",
              url: "https://idle:9100",
              online: true,
              health: {
                hostname: "idle-host",
                os: "linux",
                arch: "amd64",
                version: "0.2.0",
                mutationLane: { busy: false, queueDepth: 0 },
                runningBgCount: 0,
              },
            },
          ],
        };
      }
      if (path === "/sessions") {
        return { sessions: [] };
      }
      throw new Error(`unexpected request: ${path}`);
    },
  } as any;

  await handleSlashCommand("/nodes", {
    client: fakeClient,
    getSessionId: () => "s1",
    switchSession: () => {},
    close: () => {},
    stdout: outNodes,
    s: makeStyle(false),
  });
  assert.match(nodesText, /busy-box/);
  assert.match(nodesText, /activity: busy \(bg-start bgId=bg-1, 2\.5s\) · queued: 1 · runningBg: 2/);
  assert.equal(nodesText.split("activity:").length - 1, 1);

  const outSessions = new PassThrough();
  let sessionsText = "";
  outSessions.on("data", (d) => (sessionsText += d.toString("utf8")));
  await handleSlashCommand("/sessions", {
    client: fakeClient,
    getSessionId: () => "s1",
    switchSession: () => {},
    close: () => {},
    stdout: outSessions,
    s: makeStyle(false),
  });
  assert.match(sessionsText, /No sessions yet\./);
});

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withNodeFenceToken } from "../brain/managed-runtime.ts";
import { createGatewayServer } from "./gateway-server.ts";
import { callNode, callNodeBestEffortCancel, nodeFailureKind, NodeHttpError } from "./node-client.ts";
import { createGatewayServices } from "./runtime.ts";

interface RunningNodeAgent {
  child: ChildProcess;
  url: string;
  token: string;
  getStderr(): string;
  stop(): Promise<void>;
}

async function spawnRealNodeAgent(binary: string, args: string[], token: string): Promise<RunningNodeAgent> {
  const child = spawn(binary, ["--host", "127.0.0.1", "--port", "0", "--token", token, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      rejectUrl(new Error(`node-agent startup timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 10_000);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`node-agent exited early (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  return {
    child,
    url,
    token,
    getStderr() {
      return stderr;
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await Promise.race([
        once(child, "exit").then(() => undefined),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

async function mcpRpc(baseUrl: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

test("real HTTP contract: TS gateway + /mcp <-> real Go node-agent (tools, --allowlist, --root, copyDir)", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-http-contract-"));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  let restricted: RunningNodeAgent | undefined;
  let openNode: RunningNodeAgent | undefined;
  let gateway: ReturnType<typeof createGatewayServer> | undefined;

  try {
    const binary = join(dir, process.platform === "win32" ? "node-agent.exe" : "node-agent");
    execFileSync("go", ["build", "-o", binary, "."], {
      cwd: join(import.meta.dirname, "../../node-agent"),
      stdio: "pipe",
    });

    const sandboxDir = join(dir, "sandbox");
    const outsideDir = join(dir, "outside");
    const openDir = join(dir, "open-data");
    mkdirSync(sandboxDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(openDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret");
    symlinkSync(join(outsideDir, "secret.txt"), join(sandboxDir, "escape-link.txt"));

    restricted = await spawnRealNodeAgent(
      binary,
      [
        "--state-dir", join(dir, "restricted-db"),
        "--root", sandboxDir,
        "--allowlist", "echo,pwd,ls",
        "--allowlist-allow-shell",
      ],
      "restricted-tok",
    );
    openNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "open-db")],
      "open-tok",
    );

    const nodesFile = join(dir, "nodes.json");
    writeFileSync(
      nodesFile,
      JSON.stringify({
        nodes: [
          { name: "sandboxed", url: restricted.url, token: restricted.token, allowInsecureHttp: true, transport: "legacy-http" },
          { name: "open", url: openNode.url, token: openNode.token, allowInsecureHttp: true, transport: "legacy-http" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesFile;

    const services = createGatewayServices();
    gateway = createGatewayServer({
      services,
      bearerToken: "gw-contract-tok",
      allowLocalResources: false,
      mcpEnabled: true,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => gateway!.server.listen(0, "127.0.0.1", r));
    const { port } = gateway.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: "Bearer gw-contract-tok" };

    // 1. Initialize MCP session
    const init = await mcpRpc(baseUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, authHeaders);
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id")!;
    assert.ok(sid);
    const callHeaders = { ...authHeaders, "mcp-session-id": sid };

    // 2. node_status sees both live Go node-agents online
    const st = await mcpRpc(baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_status", arguments: {} } }, callHeaders);
    assert.equal(st.json.result.isError, false);
    assert.match(st.json.result.content[0].text, /2\/2 nodes online/);

    // 3. Allowed command on sandboxed node succeeds & defaults cwd into sandboxDir
    const okExec = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_exec", arguments: { node: "sandboxed", command: "echo hello-contract" } } },
      callHeaders,
    );
    assert.equal(okExec.json.result.isError, false);
    assert.match(okExec.json.result.content[0].text, /hello-contract/);

    // 4. Shell allowlist injection is blocked (403 -> isError: true)
    const injected = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_exec", arguments: { node: "sandboxed", command: "echo ok ; id" } } },
      callHeaders,
    );
    assert.equal(injected.json.result.isError, true);
    assert.match(injected.json.result.content[0].text, /403|not allowed|metacharacter|allowlist/i);

    // 5. Dangerous env override on /session/create is blocked under --allowlist
    const badSession = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_session", arguments: { action: "start", node: "sandboxed", env: { LD_PRELOAD: "/tmp/evil.so" } } } },
      callHeaders,
    );
    assert.equal(badSession.json.result.isError, true);
    assert.match(badSession.json.result.content[0].text, /403|env|not allowed|forbidden/i);

    // 6. --root blocks outside read AND symlink escape
    const outsideRead = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_read", arguments: { node: "sandboxed", path: join(outsideDir, "secret.txt") } } },
      callHeaders,
    );
    assert.equal(outsideRead.json.result.isError, true);
    assert.match(outsideRead.json.result.content[0].text, /403|outside allowed roots/i);

    const symlinkRead = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_read", arguments: { node: "sandboxed", path: join(sandboxDir, "escape-link.txt") } } },
      callHeaders,
    );
    assert.equal(symlinkRead.json.result.isError, true);
    assert.match(symlinkRead.json.result.content[0].text, /403|symlinks are not permitted|outside allowed roots/i);

    // 7. Write, edit, read, list, transfer between sandboxed <-> open nodes
    const sandboxFile = join(sandboxDir, "demo.txt");
    const openFile = join(openDir, "copied.txt");
    const wr = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "node_write", arguments: { node: "sandboxed", path: sandboxFile, content: "line1\nline2\n" } } },
      callHeaders,
    );
    assert.equal(wr.json.result.isError, false);

    const ed = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "node_edit",
          arguments: { node: "sandboxed", path: sandboxFile, edits: [{ oldText: "line2", newText: "line2-edited" }] },
        },
      },
      callHeaders,
    );
    assert.equal(ed.json.result.isError, false);

    const xfer = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "node_transfer", arguments: { sourceNode: "sandboxed", sourcePath: sandboxFile, targetNode: "open", targetPath: openFile } } },
      callHeaders,
    );
    assert.equal(xfer.json.result.isError, false);

    const rd = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "node_read", arguments: { node: "open", path: openFile } } },
      callHeaders,
    );
    assert.equal(rd.json.result.isError, false);
    assert.match(rd.json.result.content[0].text, /line2-edited/);

    // 8. copyDir self-recursion returns 400 Bad Request cleanly
    const subDir = join(sandboxDir, "self-copy-src");
    mkdirSync(subDir, { recursive: true });
    const badCopy = await mcpRpc(
      baseUrl,
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "node_fs", arguments: { action: "cp", node: "sandboxed", src: subDir, dst: join(subDir, "nested"), recursive: true } } },
      callHeaders,
    );
    assert.equal(badCopy.json.result.isError, true);
    assert.match(badCopy.json.result.content[0].text, /400|cannot copy directory into itself/i);

    // 9. Direct callNode verifies real /health contract fields
    const health = await callNode(
      { name: "sandboxed", url: restricted.url, token: restricted.token, allowInsecureHttp: true, transport: "legacy-http" },
      "/health",
      {},
    );
    assert.equal(health.ok, true);
    assert.ok(typeof health.journalEpoch === "string" && health.journalEpoch.length > 0);
    assert.ok(Array.isArray(health.capabilities));
    assert.ok(health.capabilities.includes("command-journal-v1"));
    assert.ok(health.capabilities.includes("mutation-queue-v1"));
    assert.ok(health.capabilities.includes("exec-argv-v1"));
    assert.equal(typeof health.mutationLane, "object");
    assert.equal(typeof health.runningBgCount, "number");
    assert.ok(Array.isArray(health.runningBgJobs));
  } finally {
    if (gateway) await gateway.close();
    if (restricted) await restricted.stop();
    if (openNode) await openNode.stop();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real Go node-agent <-> TS gateway/MCP: mutation queue, seq reuse, concurrent bypass, argv mode, and --allowlist fail-closed env", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-mutation-e2e-"));
  const prevNodesConfig = process.env.PI_NODES_CONFIG;
  let restricted: RunningNodeAgent | undefined;
  let allowEnvNode: RunningNodeAgent | undefined;
  let openNode: RunningNodeAgent | undefined;
  let gateway: ReturnType<typeof createGatewayServer> | undefined;

  try {
    const binary = join(dir, process.platform === "win32" ? "node-agent.exe" : "node-agent");
    execFileSync("go", ["build", "-o", binary, "."], {
      cwd: join(import.meta.dirname, "../../node-agent"),
      stdio: "pipe",
    });

    const openDir = join(dir, "open-data");
    mkdirSync(openDir, { recursive: true });

    // 0. N3: --root / fails closed at startup with non-zero exit code; unrooted --allowlist
    //    starts cleanly with WARNING on stderr and blocks /write with HTTP 403 without writing to disk.
    const rootSlashFail = spawnSync(
      binary,
      ["--state-dir", join(dir, "root-slash-fail-db"), "--host", "127.0.0.1", "--port", "0", "--token", "fail-tok", "--root", "/"],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.ok(
      rootSlashFail.status !== null && rootSlashFail.status !== 0,
      `expected non-zero exit code for --root /, got ${String(rootSlashFail.status)}; stderr=${rootSlashFail.stderr ?? ""}`,
    );
    assert.match(rootSlashFail.stderr ?? "", /--root|root/i);

    const unrootedWarnNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "unrooted-warn-db"), "--allowlist", "echo"],
      "warn-tok",
    );
    try {
      const warnDeadline = Date.now() + 2_000;
      while (!/WARNING/.test(unrootedWarnNode.getStderr()) && Date.now() < warnDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.match(
        unrootedWarnNode.getStderr(),
        /WARNING/,
        `expected WARNING on stderr when --allowlist lacks --root, got: ${unrootedWarnNode.getStderr()}`,
      );
      const warnCfg = {
        name: "unrooted-warn",
        url: unrootedWarnNode.url,
        token: unrootedWarnNode.token,
        allowInsecureHttp: true,
        transport: "legacy-http" as const,
      };
      const warnBlockedTarget = join(openDir, "blocked-unrooted-warn-write.txt");
      await assert.rejects(
        () =>
          callNode(warnCfg, "/write", {
            commandId: "cmd-blocked-unrooted-warn-write-1",
            streamId: "stream-warn-unrooted-write",
            commandSeq: 1,
            path: warnBlockedTarget,
            content: "must-reject",
          }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError, `expected NodeHttpError 403 on unrooted allowlist /write, got ${String(err)}`);
          assert.equal(err.status, 403);
          assert.match(err.message, /file writes require --root/i);
          return true;
        },
      );
      assert.equal(existsSync(warnBlockedTarget), false, "rejected /write must not create file on disk");
    } finally {
      await unrootedWarnNode.stop();
    }

    restricted = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "restricted-db"), "--allowlist", "echo,pwd", "--allowlist-allow-shell", "--allow-unrooted-allowlist"],
      "restricted-tok",
    );
    allowEnvNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "allowenv-db"), "--allowlist", "echo,env", "--allow-env", "SAFE_VAR", "--allow-unrooted-allowlist"],
      "allowenv-tok",
    );
    openNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "open-db")],
      "open-tok",
    );

    const nodesFile = join(dir, "nodes.json");
    writeFileSync(
      nodesFile,
      JSON.stringify({
        nodes: [
          { name: "restricted", url: restricted.url, token: restricted.token, allowInsecureHttp: true, transport: "legacy-http" },
          { name: "allowenv", url: allowEnvNode.url, token: allowEnvNode.token, allowInsecureHttp: true, transport: "legacy-http" },
          { name: "open", url: openNode.url, token: openNode.token, allowInsecureHttp: true, transport: "legacy-http" },
        ],
      }),
    );
    process.env.PI_NODES_CONFIG = nodesFile;

    const services = createGatewayServices();
    gateway = createGatewayServer({
      services,
      bearerToken: "gw-mutation-tok",
      allowLocalResources: false,
      mcpEnabled: true,
      persistMcpConfig: false,
    });
    await new Promise<void>((r) => gateway!.server.listen(0, "127.0.0.1", r));
    const { port } = gateway.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: "Bearer gw-mutation-tok" };

    const init = await mcpRpc(baseUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, authHeaders);
    assert.equal(init.status, 200);
    const sid = init.headers.get("mcp-session-id")!;
    const callHeaders = { ...authHeaders, "mcp-session-id": sid };

    // 1. P0-1: --allowlist fail-closed env RCE protection over real HTTP
    const markerFile = join(dir, "rce-marker");
    const ps4Attack = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: {
            node: "restricted",
            command: "echo ok",
            env: { SHELLOPTS: "xtrace", PS4: `$(touch ${markerFile})` },
          },
        },
      },
      callHeaders,
    );
    assert.equal(ps4Attack.json.result.isError, true);
    assert.match(ps4Attack.json.result.content[0].text, /403|env|allow-env|not allowed/i);
    assert.equal(existsSync(markerFile), false, "PS4 command substitution must never execute under --allowlist");

    const bashFuncAttack = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: {
            node: "open",
            command: "echo ok",
            env: { "BASH_FUNC_echo%%": "() { echo pwned; }" },
          },
        },
      },
      callHeaders,
    );
    assert.equal(bashFuncAttack.json.result.isError, true);
    assert.match(bashFuncAttack.json.result.content[0].text, /400|403|invalid env|env/i);

    const unallowedEnv = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "restricted", command: "echo ok", env: { FOO: "bar" } },
        },
      },
      callHeaders,
    );
    assert.equal(unallowedEnv.json.result.isError, true);
    assert.match(unallowedEnv.json.result.content[0].text, /403|allow-env|not allowed/i);

    const allowedEnvOk = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "allowenv", program: "echo", args: ["env-ok"], env: { SAFE_VAR: "1" } },
        },
      },
      callHeaders,
    );
    assert.equal(allowedEnvOk.json.result.isError, false);
    assert.match(allowedEnvOk.json.result.content[0].text, /env-ok/);

    // 1b. Default --allowlist (without --allowlist-allow-shell) blocks shell command & /session/create with 403 while permitting argv
    const defaultAllowlistShellBlocked = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 501,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "allowenv", command: "echo shell-should-be-blocked" },
        },
      },
      callHeaders,
    );
    assert.equal(defaultAllowlistShellBlocked.json.result.isError, true);
    assert.match(defaultAllowlistShellBlocked.json.result.content[0].text, /403|shell command mode|allowlist-allow-shell|argv/i);

    const defaultAllowlistSessionBlocked = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 502,
        method: "tools/call",
        params: {
          name: "node_session",
          arguments: { action: "start", node: "allowenv" },
        },
      },
      callHeaders,
    );
    assert.equal(defaultAllowlistSessionBlocked.json.result.isError, true);
    assert.match(defaultAllowlistSessionBlocked.json.result.content[0].text, /403|sessions are not permitted|allowlist-allow-shell|argv/i);

    // 1c. --allow-unrooted-allowlist rejects file-mutating /write with HTTP 403
    const restrictedCfg = {
      name: "restricted",
      url: restricted.url,
      token: restricted.token,
      allowInsecureHttp: true,
      transport: "legacy-http" as const,
    };
    const blockedWriteTarget = join(openDir, "blocked-unrooted-write.txt");
    await assert.rejects(
      () =>
        callNode(restrictedCfg, "/write", {
          commandId: "cmd-blocked-unrooted-write-1",
          streamId: "stream-restricted-unrooted-write",
          commandSeq: 1,
          path: blockedWriteTarget,
          content: "must-reject",
        }),
      (err: unknown) => {
        assert.ok(err instanceof NodeHttpError, `expected NodeHttpError 403 on unrooted allowlist /write, got ${String(err)}`);
        assert.equal(err.status, 403);
        assert.match(err.message, /file writes require --root/i);
        return true;
      },
    );
    assert.equal(existsSync(blockedWriteTarget), false, "rejected /write must not create file on disk");

    // 2. exec-argv-v1 preserves literal metacharacters & quotes without shell parsing
    const argvLiteral = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "open", program: "echo", args: ['argv-$HOME-"quoted"'] },
        },
      },
      callHeaders,
    );
    assert.equal(argvLiteral.json.result.isError, false);
    assert.match(argvLiteral.json.result.content[0].text, /argv-\$HOME-"quoted"/);

    // 3. Real Go<->TS mutation queue: exclusive holder -> 409 busy + seq reuse + concurrent bypass + kill -> follow-up succeeds
    const startHolder = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "open", command: "sleep 30", waitTimeout: 0, exclusive: true },
        },
      },
      callHeaders,
    );
    assert.equal(startHolder.json.result.isError, false);
    const holderText: string = startHolder.json.result.content[0].text;
    const bgIdMatch = /bgId:\s*(\S+)/i.exec(holderText) ?? /bg-[a-zA-Z0-9_-]+/.exec(holderText);
    assert.ok(bgIdMatch, `expected bgId in launch output, got: ${holderText}`);
    const holderBgId = bgIdMatch[1] ?? bgIdMatch[0];

    const openCfg = { name: "open", url: openNode.url, token: openNode.token, allowInsecureHttp: true, transport: "legacy-http" as const };
    const busyHealth = await callNode(openCfg, "/health", {});
    assert.equal(busyHealth.mutationLane?.busy, true);
    assert.equal(busyHealth.mutationLane?.holder?.bgId, holderBgId);
    assert.ok(busyHealth.runningBgCount >= 1);
    assert.ok(busyHealth.runningBgJobs.some((j: any) => j.bgId === holderBgId));

    // Competing write with queueWaitMs=0 fails fast with 409 node_mutation_busy (and does NOT burn commandSeq)
    const targetFile = join(openDir, "after-kill.txt");
    const busyWrite = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "node_write",
          arguments: { node: "open", path: targetFile, content: "should-not-write", queueWaitMs: 0 },
        },
      },
      callHeaders,
    );
    assert.equal(busyWrite.json.result.isError, true);
    assert.match(busyWrite.json.result.content[0].text, /409|node_mutation_busy|busy/i);
    assert.ok(busyWrite.json.result.content[0].text.includes(holderBgId));

    // concurrent: true bypasses exclusive holder immediately
    const expressBypass = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "open", command: "echo express-ok", concurrent: true, waitTimeout: 5000 },
        },
      },
      callHeaders,
    );
    assert.equal(expressBypass.json.result.isError, false);
    assert.match(expressBypass.json.result.content[0].text, /express-ok/);

    // Kill holder via node_bg -> releases mutation lease
    const killRes = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "node_bg", arguments: { action: "kill", node: "open", bgId: holderBgId } },
      },
      callHeaders,
    );
    assert.equal(killRes.json.result.isError, false);

    // Wait briefly via node_wait until holder finishes & releases lease
    await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "node_wait", arguments: { node: "open", bgId: holderBgId, timeoutMs: 5000 } },
      },
      callHeaders,
    );

    // Follow-up write immediately succeeds with queueWaitMs=0 and ZERO sequence_gap 409 (proving seq reuse)
    const writeAfterKill = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "node_write",
          arguments: { node: "open", path: targetFile, content: "written-after-kill", queueWaitMs: 0 },
        },
      },
      callHeaders,
    );
    assert.equal(writeAfterKill.json.result.isError, false, `write after kill failed: ${writeAfterKill.json.result.content[0].text}`);

    const readBack = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "node_read", arguments: { node: "open", path: targetFile } },
      },
      callHeaders,
    );
    assert.equal(readBack.json.result.isError, false);
    assert.match(readBack.json.result.content[0].text, /written-after-kill/);

    // 4. Real FIFO queueWaitMs handoff: short exclusive holder (~500ms) -> queued write succeeds after handoff
    const shortHolder = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "node_exec", arguments: { node: "open", command: "sleep 0.5", waitTimeout: 0, exclusive: true } },
      },
      callHeaders,
    );
    assert.equal(shortHolder.json.result.isError, false);

    const handoffFile = join(openDir, "handoff.txt");
    const handoffStart = Date.now();
    const queuedWrite = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "node_write",
          arguments: { node: "open", path: handoffFile, content: "handoff-ok", queueWaitMs: 5000 },
        },
      },
      callHeaders,
    );
    const handoffElapsedMs = Date.now() - handoffStart;
    assert.equal(queuedWrite.json.result.isError, false, `queued write failed: ${queuedWrite.json.result.content[0].text}`);
    assert.equal(readFileSync(handoffFile, "utf8"), "handoff-ok");
    assert.ok(handoffElapsedMs >= 250, `expected queued write to wait behind 500ms holder, elapsed=${handoffElapsedMs}ms`);

    // 4b. Direct real Go node-agent queued /write verifies real queuedMs > 0 on the wire!
    const directHolder = await callNode(openCfg, "/bg/start", {
      command: "sleep 0.35",
      mutationLane: "exclusive",
      queueWaitMs: 5000,
      commandId: "e2e-direct-holder-1",
      streamId: "e2e-direct-stream",
      commandSeq: 1,
    });
    assert.ok(typeof directHolder.bgId === "string" && directHolder.bgId.length > 0);
    const directQueuedFile = join(openDir, "direct-queued.txt");
    const directQueuedRes = await callNode(openCfg, "/write", {
      path: directQueuedFile,
      content: "direct-queued-ok",
      queueWaitMs: 5000,
      commandId: "e2e-direct-write-2",
      streamId: "e2e-direct-stream",
      commandSeq: 2,
    });
    assert.equal(readFileSync(directQueuedFile, "utf8"), "direct-queued-ok");
    assert.ok(
      typeof directQueuedRes.queuedMs === "number" && directQueuedRes.queuedMs > 0,
      `expected real Go node-agent queuedMs > 0, got ${JSON.stringify(directQueuedRes)}`,
    );

    const idleHealth = await callNode(openCfg, "/health", {});
    assert.equal(idleHealth.mutationLane?.busy, false);
    assert.equal(idleHealth.runningBgCount, 0);

    // 4c. Real Go<->TS same-node concurrency E2E: 4 parallel node_write (distinct files, queueWaitMs: 0)
    //     + 2 parallel default node_exec (sleep 0.4) run concurrently with ZERO 409 node_mutation_busy,
    //     while explicit exclusive: true still blocks competing writes with 409 and wakes queued writes cleanly!
    const parFiles = [0, 1, 2, 3].map((i) => join(openDir, `parallel-${i}.txt`));
    const parResults = await Promise.all([
      ...parFiles.map((filePath, i) =>
        mcpRpc(
          baseUrl,
          {
            jsonrpc: "2.0",
            id: 100 + i,
            method: "tools/call",
            params: {
              name: "node_write",
              arguments: { node: "open", path: filePath, content: `parallel-content-${i}`, queueWaitMs: 0 },
            },
          },
          callHeaders,
        ),
      ),
      mcpRpc(
        baseUrl,
        {
          jsonrpc: "2.0",
          id: 110,
          method: "tools/call",
          params: {
            name: "node_exec",
            arguments: { node: "open", command: "sleep 0.4 && echo par-exec-1", waitTimeout: 5000, queueWaitMs: 0 },
          },
        },
        callHeaders,
      ),
      mcpRpc(
        baseUrl,
        {
          jsonrpc: "2.0",
          id: 111,
          method: "tools/call",
          params: {
            name: "node_exec",
            arguments: { node: "open", command: "sleep 0.4 && echo par-exec-2", waitTimeout: 5000, queueWaitMs: 0 },
          },
        },
        callHeaders,
      ),
    ]);
    for (const [idx, res] of parResults.entries()) {
      assert.equal(
        res.json.result.isError,
        false,
        `parallel op #${idx} failed unexpectedly: ${JSON.stringify(res.json.result)}`,
      );
      assert.doesNotMatch(res.json.result.content[0].text, /node_mutation_busy/i);
    }
    for (let i = 0; i < parFiles.length; i++) {
      assert.equal(readFileSync(parFiles[i], "utf8"), `parallel-content-${i}`);
    }
    assert.match(parResults[4].json.result.content[0].text, /par-exec-1/);
    assert.match(parResults[5].json.result.content[0].text, /par-exec-2/);

    // Explicit exclusive: true still blocks a queueWaitMs=0 write with 409 node_mutation_busy
    // and wakes a queued write cleanly upon release!
    const exclBlockHolder = await mcpRpc(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 112,
        method: "tools/call",
        params: {
          name: "node_exec",
          arguments: { node: "open", command: "sleep 0.4", waitTimeout: 0, exclusive: true },
        },
      },
      callHeaders,
    );
    assert.equal(exclBlockHolder.json.result.isError, false);
    const exclBlockedFile = join(openDir, "excl-blocked.txt");
    const exclWokenFile = join(openDir, "excl-woken.txt");
    const [fastReject, queuedWake] = await Promise.all([
      mcpRpc(
        baseUrl,
        {
          jsonrpc: "2.0",
          id: 113,
          method: "tools/call",
          params: {
            name: "node_write",
            arguments: { node: "open", path: exclBlockedFile, content: "must-reject", queueWaitMs: 0 },
          },
        },
        callHeaders,
      ),
      mcpRpc(
        baseUrl,
        {
          jsonrpc: "2.0",
          id: 114,
          method: "tools/call",
          params: {
            name: "node_write",
            arguments: { node: "open", path: exclWokenFile, content: "woken-after-exclusive", queueWaitMs: 5000 },
          },
        },
        callHeaders,
      ),
    ]);
    assert.equal(fastReject.json.result.isError, true);
    assert.match(fastReject.json.result.content[0].text, /409|node_mutation_busy/i);
    assert.equal(existsSync(exclBlockedFile), false);
    assert.equal(queuedWake.json.result.isError, false, `queued write should wake cleanly: ${queuedWake.json.result.content[0].text}`);
    assert.equal(readFileSync(exclWokenFile, "utf8"), "woken-after-exclusive");

    // 5. Real SIGTERM gracefulStop() drain E2E: queued write immediately receives 409 node_draining
    const drainNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "drain-db")],
      "drain-tok",
    );
    try {
      const drainCfg = { name: "drain-node", url: drainNode.url, token: drainNode.token, allowInsecureHttp: true, transport: "legacy-http" as const };
      const drainHolder = await callNode(drainCfg, "/bg/start", {
        command: "sleep 15",
        mutationLane: "exclusive",
        queueWaitMs: 5000,
        commandId: "e2e-drain-holder-1",
        streamId: "e2e-drain-stream",
        commandSeq: 1,
      });
      assert.ok(drainHolder.bgId);
      const drainTarget = join(openDir, "must-not-write-during-drain.txt");
      const queuedDuringDrain = callNode(
        drainCfg,
        "/write",
        {
          path: drainTarget,
          content: "should-abort",
          queueWaitMs: 10_000,
          commandId: "e2e-drain-write-2",
          streamId: "e2e-drain-stream",
          commandSeq: 2,
        },
        15_000,
      );
      // Wait until the queued write actually enters node-agent's mutationQueue
      let enteredQueue = false;
      for (let i = 0; i < 40; i++) {
        const h = await callNode(drainCfg, "/health", {});
        if ((h.mutationLane?.queueDepth ?? 0) >= 1) {
          enteredQueue = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(enteredQueue, true, "queued write must enter node-agent mutationQueue before SIGTERM");
      const drainExit = once(drainNode.child, "exit");
      drainNode.child.kill("SIGTERM");
      await assert.rejects(
        () => queuedDuringDrain,
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError, `expected NodeHttpError 409 node_draining, got ${String(err)}`);
          assert.equal(err.status, 409);
          assert.equal(err.body?.errorCode, "node_draining");
          return true;
        },
      );
      assert.equal(existsSync(drainTarget), false, "queued write must not execute after SIGTERM drain");
      const [exitCode] = await Promise.race([
        drainExit,
        new Promise<[number]>((_, rej) => setTimeout(() => rej(new Error("drainNode did not exit after SIGTERM")), 8_000)),
      ]);
      assert.equal(exitCode, 0, "node-agent must exit cleanly with code 0 on SIGTERM");
    } finally {
      await drainNode.stop();
    }
  } finally {
    if (gateway) await gateway.close();
    if (restricted) await restricted.stop();
    if (allowEnvNode) await allowEnvNode.stop();
    if (openNode) await openNode.stop();
    if (prevNodesConfig === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevNodesConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real Go node-agent (--fence-cluster-id) <-> TS end-to-end x-hecatos-fence isolation", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-fence-e2e-"));
  let fencedNode: RunningNodeAgent | undefined;

  try {
    const binary = join(dir, process.platform === "win32" ? "node-agent.exe" : "node-agent");
    execFileSync("go", ["build", "-o", binary, "."], {
      cwd: join(import.meta.dirname, "../../node-agent"),
      stdio: "pipe",
    });

    // 0. Invalid empty --fence-cluster-id fails fast at startup with exit code 2.
    const invalidCluster = spawnSync(
      binary,
      ["--host", "127.0.0.1", "--port", "0", "--token", "fenced-tok", "--fence-cluster-id", ""],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(
      invalidCluster.status,
      2,
      `expected exit code 2 for empty --fence-cluster-id, got ${String(invalidCluster.status)}; stderr=${invalidCluster.stderr ?? ""}`,
    );
    assert.match(invalidCluster.stderr ?? "", /invalid --fence-cluster-id/);

    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });

    // Intentionally omit --require-fence to verify --fence-cluster-id implies enforcement end-to-end.
    fencedNode = await spawnRealNodeAgent(
      binary,
      ["--state-dir", join(dir, "fenced-db"), "--fence-cluster-id", "cluster-e2e"],
      "fenced-tok",
    );
    const cfg = {
      name: "fenced-e2e",
      url: fencedNode.url,
      token: fencedNode.token,
      allowInsecureHttp: true,
      transport: "legacy-http" as const,
    };

    // 1. Read-only /health works without fence header and advertises fencing-token-v1.
    const health = await callNode(cfg, "/health", {});
    assert.equal(health.ok, true);
    assert.ok(Array.isArray(health.capabilities) && health.capabilities.includes("fencing-token-v1"));

    // 2. Missing x-hecatos-fence header on /write returns 403 fencing_token_required -> nodeFailureKind === "fenced".
    const targetFile = join(dataDir, "fenced.txt");
    await assert.rejects(
      () => callNode(cfg, "/write", { path: targetFile, content: "no-fence" }),
      (err: unknown) => {
        assert.ok(err instanceof NodeHttpError, `expected NodeHttpError, got ${String(err)}`);
        assert.equal(err.status, 403);
        assert.equal(err.body?.errorCode, "fencing_token_required");
        assert.equal(nodeFailureKind(err), "fenced");
        return true;
      },
    );
    assert.equal(existsSync(targetFile), false, "missing fence header must not write to disk");

    // 3. New activation (term=2, act=2) succeeds on /write and advances persistent watermark,
    //    and starts a background job that stale activation must not be able to cancel.
    await withNodeFenceToken("cluster-e2e:2:2", async () => {
      const wr = await callNode(cfg, "/write", {
        path: targetFile,
        content: "from-new-host",
        commandId: "fence-e2e-write-1",
        streamId: "fence-e2e-stream",
        commandSeq: 1,
      });
      assert.equal(wr.ok ?? true, true);
    });
    assert.equal(readFileSync(targetFile, "utf8"), "from-new-host");

    const startedBg = await withNodeFenceToken("cluster-e2e:2:2", () =>
      callNode(cfg, "/bg/start", {
        command: "sleep 30",
        mutationLane: "detached",
        commandId: "fence-e2e-bg-2",
        streamId: "fence-e2e-stream",
        commandSeq: 2,
      }),
    );
    const bgId = String(startedBg.bgId ?? "");
    assert.ok(bgId.length > 0, "expected bgId from /bg/start");

    // 4. Stale activation (term=1, act=1): /write, /transfer/upload/start, and callNodeBestEffortCancel (/job/cancel)
    //    all fail with 409 fencing_token_stale without modifying disk or killing the running job.
    await withNodeFenceToken("cluster-e2e:1:1", async () => {
      await assert.rejects(
        () => callNode(cfg, "/write", { path: targetFile, content: "stale-overwrite" }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError);
          assert.equal(err.status, 409);
          assert.equal(err.body?.errorCode, "fencing_token_stale");
          assert.equal(err.body?.seenTerm, 2);
          assert.equal(err.body?.seenActivationIndex, 2);
          assert.equal(nodeFailureKind(err), "fenced");
          return true;
        },
      );

      await assert.rejects(
        () =>
          callNode(cfg, "/transfer/upload/start", {
            path: join(dataDir, "stale-upload.bin"),
            totalBytes: 4,
            sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
          }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError);
          assert.equal(err.status, 409);
          assert.equal(err.body?.errorCode, "fencing_token_stale");
          return true;
        },
      );

      await assert.rejects(
        () => callNodeBestEffortCancel(cfg, { jobId: bgId }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError);
          assert.equal(err.status, 409);
          assert.equal(err.body?.errorCode, "fencing_token_stale");
          return true;
        },
      );
    });

    assert.equal(readFileSync(targetFile, "utf8"), "from-new-host", "stale /write must not overwrite disk");
    const bgStatus = await callNode(cfg, "/bg/status", { bgId });
    assert.equal(bgStatus.status, "running", "stale /job/cancel must not kill the active job");

    // 5. Foreign cluster (other-cluster:99:99): /write and callNodeBestEffortCancel (/job/cancel)
    //    fail with 403 fencing_cluster_mismatch (retryable: false, nodeFailureKind === "fenced")
    //    without leaking the configured clusterId, modifying disk, or killing the running job.
    await withNodeFenceToken("other-cluster:99:99", async () => {
      await assert.rejects(
        () => callNode(cfg, "/write", { path: targetFile, content: "foreign-cluster-overwrite" }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError, `expected NodeHttpError, got ${String(err)}`);
          assert.equal(err.status, 403);
          assert.equal(err.body?.errorCode, "fencing_cluster_mismatch");
          assert.equal(err.body?.retryable, false);
          assert.equal(nodeFailureKind(err), "fenced");
          assert.equal(
            JSON.stringify(err.body ?? {}).includes("cluster-e2e"),
            false,
            "403 fencing_cluster_mismatch must not leak configured clusterId",
          );
          return true;
        },
      );

      await assert.rejects(
        () => callNodeBestEffortCancel(cfg, { jobId: bgId }),
        (err: unknown) => {
          assert.ok(err instanceof NodeHttpError, `expected NodeHttpError, got ${String(err)}`);
          assert.equal(err.status, 403);
          assert.equal(err.body?.errorCode, "fencing_cluster_mismatch");
          assert.equal(err.body?.retryable, false);
          assert.equal(nodeFailureKind(err), "fenced");
          assert.equal(
            JSON.stringify(err.body ?? {}).includes("cluster-e2e"),
            false,
            "403 fencing_cluster_mismatch must not leak configured clusterId",
          );
          return true;
        },
      );
    });

    assert.equal(readFileSync(targetFile, "utf8"), "from-new-host", "foreign cluster /write must not overwrite disk");
    const bgStatusAfterForeign = await callNode(cfg, "/bg/status", { bgId });
    assert.equal(bgStatusAfterForeign.status, "running", "foreign cluster /job/cancel must not kill the active job");

    // Clean up background job using current activation token.
    await withNodeFenceToken("cluster-e2e:2:2", () => callNodeBestEffortCancel(cfg, { jobId: bgId }));
  } finally {
    if (fencedNode) await fencedNode.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

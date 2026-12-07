import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { afterEach } from "node:test";
import { clearWatcherRuntimeForTest, createBootstrapHandler, getWatcherRuntimeSnapshotForTest, pollBgWatcherForTest, recoverWatcherRuntimeForTest, resetWatcherRuntimeForTest, seedWatcherRuntimeForTest, validateNodeTransport } from "./node-gateway.ts";

const invite = "CLAM-ABC123";
const oldConfigPath = process.env.PI_NODES_CONFIG;
const servers: http.Server[] = [];
let lastConfigPath = "";

afterEach(async () => {
  if (oldConfigPath === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = oldConfigPath;
  await Promise.all(servers.splice(0).map(async (server) => {
    server.close();
    await once(server, "close");
  }));
});

async function startTestServer() {
  const root = await mkdtemp(join(tmpdir(), "hecatos-onboard-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "install.sh"), "SERVER={{SERVER}} INVITE={{INVITE}}");
  await writeFile(join(agentDir, "install.ps1"), "SERVER={{SERVER}} INVITE={{INVITE}}");
  await writeFile(join(agentDir, "node-agent-linux-amd64"), "binary");
  const welcomeFile = join(root, "welcome.html");
  await writeFile(welcomeFile, "<h1>welcome</h1>");
  const configPath = join(root, "nodes.json");
  await writeFile(configPath, JSON.stringify({
    nodes: [{ name: "linux-node", url: "http://127.0.0.1:1", token: "node-secret" }],
    bootstrap: { agentDir, invites: [invite], welcomeFile },
  }));
  process.env.PI_NODES_CONFIG = configPath;
  lastConfigPath = configPath;

  const server = http.createServer(createBootstrapHandler(8888));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("fallback onboarding rejects anonymous resources and retires anonymous installers", async () => {
  const base = await startTestServer();
  for (const path of ["/binary/node-agent-linux-amd64", "/welcome"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 403, path);
  }
  for (const path of ["/install", "/install.ps1"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 410, path);
    assert.match(await response.text(), /请改用 \/i\/</);
  }
});

test("fallback onboarding accepts invite path and invite header", async () => {
  const base = await startTestServer();
  const shell = await fetch(`${base}/i/${invite}`);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), new RegExp(invite));
  const powershell = await fetch(`${base}/i/${invite}.ps1`);
  assert.equal(powershell.status, 200);
  assert.match(await powershell.text(), new RegExp(invite));
  const headers = { "X-Onboard-Invite": invite };
  for (const path of ["/binary/node-agent-linux-amd64", "/welcome"]) {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200, path);
  }
  const mismatch = await fetch(base + "/register", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "X-Onboard-Invite": "CLAM-WRONG" },
    body: JSON.stringify({ invite, name: "node", token: "token" }),
  });
  assert.equal(mismatch.status, 403);
});

// POSIX-only: NTFS ignores mode bits
test("register persists nodes.json with owner-only permissions", { skip: process.platform === "win32" }, async () => {
  const base = await startTestServer();
  const headers = { "X-Onboard-Invite": invite, "content-type": "application/json" };
  const response = await fetch(base + "/register", {
    method: "POST",
    headers,
    body: JSON.stringify({ invite, name: "secured-node", token: "token", url: "http://127.0.0.1:18789", transport: "legacy-http" }),
  });
  assert.equal(response.status, 200);
  assert.equal((await stat(lastConfigPath)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(lastConfigPath, "utf8"));
  const node = saved.nodes.find((candidate: { name?: string }) => candidate.name === "secured-node");
  assert.equal(node.transport, "legacy-http");
  assert.equal(node.allowInsecureHttp, true);
});

test("node transport rejects remote HTTP unless explicitly allowed", () => {
  assert.doesNotThrow(() => validateNodeTransport({ name: "local", url: "http://127.0.0.1:18789" }));
  assert.doesNotThrow(() => validateNodeTransport({ name: "secure", url: "https://node.example:18789" }));
  assert.throws(
    () => validateNodeTransport({ name: "lan", url: "http://192.168.1.20:18789" }),
    /refusing insecure HTTP.*lan/,
  );
  assert.doesNotThrow(() => validateNodeTransport({ name: "lan", url: "http://192.168.1.20:18789", allowInsecureHttp: true }));
  assert.throws(() => validateNodeTransport({ name: "bad", url: "ftp://node.example:18789" }), /unsupported URL protocol/);
  assert.throws(() => validateNodeTransport({ name: "malformed", url: "not-a-url" }), /invalid URL/);
});

test("node transport distinguishes Tailscale, HTTPS, and legacy HTTP", () => {
  assert.doesNotThrow(() => validateNodeTransport({ name: "tail-ip", url: "http://100.101.20.30:18789", transport: "tailscale" }));
  assert.doesNotThrow(() => validateNodeTransport({ name: "tail-dns", url: "http://build.tailnet.ts.net:18789", transport: "tailscale" }));
  assert.throws(
    () => validateNodeTransport({ name: "tail-lan", url: "http://192.168.1.20:18789", transport: "tailscale" }),
    /not a Tailscale IP or MagicDNS/,
  );
  assert.throws(
    () => validateNodeTransport({ name: "tail-https", url: "https://node.example:18789", transport: "tailscale" }),
    /transport https/,
  );
  assert.throws(() => validateNodeTransport({ name: "strict", url: "http://100.101.20.30:18789", transport: "https" }), /uses transport https/);
  assert.doesNotThrow(() => validateNodeTransport({ name: "legacy", url: "http://192.168.1.20:18789", transport: "legacy-http" }));
  assert.throws(() => validateNodeTransport({ name: "legacy-https", url: "https://node.example:18789", transport: "legacy-http" }), /legacy-http.*not http/);
});

test("register rejects remote HTTP without an explicit legacy transport", async () => {
  const base = await startTestServer();
  const response = await fetch(base + "/register", {
    method: "POST",
    headers: { "X-Onboard-Invite": invite, "content-type": "application/json" },
    body: JSON.stringify({ invite, name: "unmarked-remote", token: "token", url: "http://192.168.1.20:18789" }),
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /refusing insecure HTTP/);
});

test("register persists explicit Tailscale transport without insecure-http uplift", async () => {
  const base = await startTestServer();
  const loopbackAttempt = await fetch(base + "/register", {
    method: "POST",
    headers: { "X-Onboard-Invite": invite, "content-type": "application/json" },
    body: JSON.stringify({ invite, name: "tail-node", token: "token", url: "http://100.101.20.30:18789", transport: "tailscale" }),
  });
  assert.equal(loopbackAttempt.status, 400);

  const handler = createBootstrapHandler(8888);
  const req = new PassThrough() as any;
  req.method = "POST";
  req.url = "/register";
  req.headers = { "x-onboard-invite": invite, "content-type": "application/json" };
  req.socket = { remoteAddress: "100.101.20.30" };
  let status = 0;
  let finishedResolve!: () => void;
  const finished = new Promise<void>((r) => { finishedResolve = r; });
  const res: any = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      res.headersSent = true;
    },
    end(_data?: unknown, cb?: () => void) {
      cb?.();
      finishedResolve();
    },
  };
  const pending = handler(req, res);
  req.end(JSON.stringify({ invite, name: "tail-node", token: "token", url: "http://100.101.20.30:18789", transport: "tailscale" }));
  await pending;
  await finished;
  assert.equal(status, 200);
  const saved = JSON.parse(await readFile(lastConfigPath, "utf8"));
  const node = saved.nodes.find((candidate: { name?: string }) => candidate.name === "tail-node");
  assert.equal(node.transport, "tailscale");
  assert.equal(node.allowInsecureHttp, undefined);
});

test("watcher runtime reset invalidates both epochs without clearing delivery dedupe", () => {
  const before = getWatcherRuntimeSnapshotForTest();
  resetWatcherRuntimeForTest();
  const after = getWatcherRuntimeSnapshotForTest();
  assert.equal(after.bgEpoch, before.bgEpoch + 1);
  assert.equal(after.bgTimers, 0);
  assert.equal(after.bgDeliveryQueued, before.bgDeliveryQueued);
});

test("watcher recovery re-arms persisted bg rows after a reset", () => {
  const bgRecord = {
    key: "recover-node\u0000bg-1", node: "recover-node", bgId: "bg-1", commandId: "cmd", commandSessionId: "session",
    executionStreamId: "node:recover-node", commandSeq: 1, command: "sleep 1", startedAt: Date.now(), deadlineAt: Date.now() + 60_000,
    state: "watching" as const, notified: false, unchangedPolls: 0, failureCount: 0, nextDelayMs: 2_000,
  };
  seedWatcherRuntimeForTest(bgRecord);
  resetWatcherRuntimeForTest();
  recoverWatcherRuntimeForTest();
  const snapshot = getWatcherRuntimeSnapshotForTest();
  assert.equal(snapshot.bgTimers, 1);
  clearWatcherRuntimeForTest();
});

test("reset prevents in-flight bg polls from mutating or rescheduling", async () => {
  const root = await mkdtemp(join(tmpdir(), "hecatos-watcher-"));
  const configPath = join(root, "nodes.json");
  await writeFile(configPath, JSON.stringify({ nodes: [{ name: "poll-node", url: "http://127.0.0.1:1", token: "secret" }] }));
  process.env.PI_NODES_CONFIG = configPath;

  let seen = 0;
  let release!: () => void;
  const requestsReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pollServer = http.createServer(async (req, res) => {
    if (req.url !== "/bg/status") {
      res.writeHead(404).end();
      return;
    }
    seen++;
    await requestsReady;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "running", stdoutBytes: 0, stderrBytes: 0 }));
  });
  servers.push(pollServer);
  pollServer.listen(0, "127.0.0.1");
  await once(pollServer, "listening");
  const address = pollServer.address();
  assert(address && typeof address !== "string");
  await writeFile(configPath, JSON.stringify({ nodes: [{ name: "poll-node", url: `http://127.0.0.1:${address.port}`, token: "secret" }] }));

  const before = getWatcherRuntimeSnapshotForTest();
  const bgRecord = {
    key: "poll-node\u0000bg-1", node: "poll-node", bgId: "bg-1", commandId: "cmd", commandSessionId: "session",
    executionStreamId: "node:poll-node", commandSeq: 1, command: "sleep 1", startedAt: Date.now(), deadlineAt: Date.now() + 60_000,
    state: "watching" as const, notified: false, unchangedPolls: 0, failureCount: 0, nextDelayMs: 2_000,
  };
  seedWatcherRuntimeForTest(bgRecord);
  const bgPoll = pollBgWatcherForTest(bgRecord, before.bgEpoch);
  while (seen < 1) await new Promise((resolve) => setImmediate(resolve));
  resetWatcherRuntimeForTest();
  release();
  await bgPoll;

  assert.equal(bgRecord.state, "watching");
  const after = getWatcherRuntimeSnapshotForTest();
  assert.equal(after.bgTimers, 0);
});

test("fallback onboarding turns malformed invite paths into 403", async () => {
  const base = await startTestServer();
  const response = await fetch(`${base}/i/%E0%A4%A`);
  assert.equal(response.status, 403);
});

test("fallback onboarding validates legacy signed binary URLs", async () => {
  const base = await startTestServer();
  const binary = "node-agent-linux-amd64";
  const node = "linux-node";
  const expires = String(Math.floor(Date.now() / 1000) + 60);
  const sign = (nodeName: string, exp: string) => createHmac("sha256", "node-secret")
    .update(`node-update\n${nodeName}\n${binary}\n${exp}`)
    .digest("hex");
  const signedUrl = (nodeName: string, exp: string, signature: string) => {
    const url = new URL(`${base}/binary/${binary}`);
    url.searchParams.set("node", nodeName);
    url.searchParams.set("exp", exp);
    url.searchParams.set("sig", signature);
    return url;
  };

  assert.equal((await fetch(signedUrl(node, expires, sign(node, expires)))).status, 200);
  assert.equal((await fetch(signedUrl(node, expires, "0".repeat(64)))).status, 403);
  assert.equal((await fetch(signedUrl("renamed-node", expires, sign(node, expires)))).status, 403);

  const expired = String(Math.floor(Date.now() / 1000) - 60);
  assert.equal((await fetch(signedUrl(node, expired, sign(node, expired)))).status, 403);
});

test("fallback onboarding rate-limits repeated invalid invites", async () => {
  const base = await startTestServer();
  for (let i = 0; i < 20; i++) {
    const response = await fetch(`${base}/i/CLAM-BAD999`);
    assert.equal(response.status, 403);
  }
  const blocked = await fetch(`${base}/i/${invite}`);
  assert.equal(blocked.status, 403);
});

import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import https, { createServer as createHttpsServer } from "node:https";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { promisify } from "node:util";
import {
  canonicalizeRegistrationURL,
  createOnboarding,
  isAllowedPlatformBinaryName,
  isSafeServerHost,
  validateRegistrationURL,
} from "./onboarding/server.ts";
import { nodeAssetSignature } from "./onboarding/signing.ts";
import { encodeDerPositiveInteger, generateSelfSignedOnboardingCert, parseIpOctets } from "./onboarding/tls.ts";
import { daemonHealth, lanIP } from "./onboarding/network.ts";
import { assertSafeBindAuth } from "./http-routes.ts";
import { createGatewayServer } from "./gateway-server.ts";
import { isTailscaleHostname, validateNodeTransport, type NodeTransport } from "./node-client.ts";
import { configCandidates, loadLocalNodesConfig } from "./nodes-config.ts";
import {
  activeInvites,
  DEFAULT_INVITE_TTL_MS,
  getBootstrapConfig,
  isInviteExpired,
  mutateConfig,
  pruneExpiredInvites,
} from "./onboarding/config.ts";

test("onboarding start/stop state belongs to each gateway instance", async (t) => {
  const first = createOnboarding(); const second = createOnboarding();
  t.after(() => { first.stop(); second.stop(); });
  await first.start(0);
  assert.equal(first.isRunning(), true); assert.equal(second.isRunning(), false);
  await second.start(0); first.stop();
  assert.equal(first.isRunning(), false); assert.equal(second.isRunning(), true);
  first.stop(); second.stop(); assert.equal(second.isRunning(), false);
});

test("failed onboarding bind never reports a running server", async (t) => {
  const occupied = http.createServer(); occupied.listen(0, "0.0.0.0"); await once(occupied, "listening");
  t.after(() => new Promise<void>((resolve) => occupied.close(() => resolve())));
  const address = occupied.address(); assert.ok(address && typeof address !== "string");
  const onboarding = createOnboarding(); t.after(() => onboarding.stop());
  await assert.rejects(onboarding.start(address.port), /EADDRINUSE/);
  assert.equal(onboarding.isRunning(), false);
});

test("invite rate limits remain shared per service but isolated between instances", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-isolation-")); const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [], bootstrap: { invites: ["VALID"], agentDir: dir } }));
  await writeFile(join(dir, "install.sh"), "SERVER={{SERVER}} INVITE={{INVITE}}");
  const a = createOnboarding(); const b = createOnboarding();
  const servers: http.Server[] = [];
  t.after(async () => {
    await Promise.all(servers.map(server => new Promise<void>((resolve) => server.close(() => resolve()))));
    if (old === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });
  async function serve(instance: ReturnType<typeof createOnboarding>) {
    const server = http.createServer(instance.createBootstrapHandler(8888)); servers.push(server);
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  }
  const first = await serve(a); const shared = await serve(a); const independent = await serve(b);
  for (let i = 0; i < 20; i++) {
    const response = await fetch(first + "/i/WRONG"); await response.text(); assert.equal(response.status, 403);
  }
  const blocked = await fetch(shared + "/i/VALID"); await blocked.text(); assert.equal(blocked.status, 403);
  const allowed = await fetch(independent + "/i/VALID"); assert.match(await allowed.text(), /INVITE=VALID/); assert.equal(allowed.status, 200);
});

test("register rejects oversized bodies before invite validation, including chunked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-cap-")); const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [], bootstrap: { invites: ["VALID"], agentDir: dir } }));
  const server = http.createServer(createOnboarding().createBootstrapHandler(8888));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });
  for (const chunked of [false, true]) {
    const body = JSON.stringify({ invite: "x".repeat(65536) });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: address.port, path: "/register", method: "POST", headers: chunked ? {} : { "content-length": Buffer.byteLength(body) } }, res => {
        res.resume(); res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
      req.write(body.slice(0, 32768)); req.end(body.slice(32768));
    });
    assert.equal(status, 413);
  }
  const small = await fetch(`http://127.0.0.1:${address.port}/register`, { method: "POST", body: '{"invite":"WRONG"}' });
  assert.equal(small.status, 403); await small.text();
});

test("configured HTTPS bootstrap health uses its CA and logical server name without HTTP fallback", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-registry-health-")), keyFile = join(dir, "key.pem"), certFile = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1", "-keyout", keyFile, "-out", certFile, "-subj", "/CN=registry.invalid", "-addext", "subjectAltName=DNS:registry.invalid"], { stdio: "ignore" });
  const cert = await readFile(certFile, "utf8"), key = await readFile(keyFile);
  const server = createHttpsServer({ key, cert }, (_req, res) => { res.end('{"server":"gateway-bootstrap"}'); });
  server.on("tlsClientError", () => {}); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const registryURL = `https://127.0.0.1:${(server.address() as any).port}`;
  assert.equal(await daemonHealth(1, { registryURL, registryCertPem: cert, registryServerName: "registry.invalid" }), true);
  assert.equal(await daemonHealth(1, { registryURL, registryServerName: "registry.invalid" }), false);
  assert.equal(await daemonHealth(1, { registryURL: "http://127.0.0.1:1" }), false);
});

test("onboarding install script rejects shell-injectable Host headers with 400", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-host-"));
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [], bootstrap: { invites: ["VALID"], agentDir: dir } }));
  await writeFile(join(dir, "install.sh"), "SERVER={{SERVER}} INVITE={{INVITE}}");
  const server = http.createServer(createOnboarding().createBootstrapHandler(8888));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });
  for (const host of ["evil.test;id", "example.com:99999", "example.com:0", "[:::]:8888"]) {
    const badStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: address.port,
        path: "/i/VALID",
        method: "GET",
        headers: { host },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(badStatus, 400, `expected 400 for host=${host}`);
  }
  const okStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: address.port,
      path: "/i/VALID",
      method: "GET",
      headers: { host: "[::ffff:127.0.0.1]:8888" },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode!));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(okStatus, 200);
});

test("register rejects same-name hijack (even same URL) with 409 and preserves approval on same-token re-registration", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-hijack-"));
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(
    process.env.PI_NODES_CONFIG,
    JSON.stringify({
      nodes: [
        { name: "worker-a", url: "https://127.0.0.1:18789", token: "orig-token-123", approval: true, transport: "https" },
      ],
      bootstrap: { invites: ["VALID"], agentDir: dir },
    }),
  );
  const server = http.createServer(createOnboarding().createBootstrapHandler(8888));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  const postRegister = (payload: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${address.port}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-onboard-invite": "VALID" },
      body: JSON.stringify({ invite: "VALID", ...payload }),
    });

  // Different URL + different token => 409 Conflict
  const hijack = await postRegister({
    name: "worker-a",
    url: "https://127.0.0.1:18799",
    token: "attacker-token",
    transport: "https",
  });
  assert.equal(hijack.status, 409);
  const hijackBody = (await hijack.json()) as any;
  assert.match(hijackBody.error, /cannot be replaced/);

  // Same URL + different token => 409 Conflict (prevents lockout via shared invite)
  const sameUrlWrongToken = await postRegister({
    name: "worker-a",
    url: "https://127.0.0.1:18789",
    token: "attacker-token",
    transport: "https",
  });
  assert.equal(sameUrlWrongToken.status, 409);
  await sameUrlWrongToken.text();

  // Verify nodes.json is untouched after rejected attempts
  const beforeValid = JSON.parse(await readFile(process.env.PI_NODES_CONFIG, "utf8"));
  assert.equal(beforeValid.nodes.length, 1);
  assert.equal(beforeValid.nodes[0].token, "orig-token-123");
  assert.equal(beforeValid.nodes[0].approval, true);

  // Same token + moved URL => 200 OK and preserves approval: true
  const sameToken = await postRegister({
    name: "worker-a",
    url: "https://127.0.0.1:18791",
    token: "orig-token-123",
    transport: "https",
  });
  assert.equal(sameToken.status, 200);
  await sameToken.text();

  const saved = JSON.parse(await readFile(process.env.PI_NODES_CONFIG, "utf8"));
  assert.equal(saved.nodes.length, 1);
  assert.equal(saved.nodes[0].url, "https://127.0.0.1:18791");
  assert.equal(saved.nodes[0].token, "orig-token-123");
  assert.equal(saved.nodes[0].approval, true);
});

test("onboarding concurrent start() coalesces and stop() racing in-flight start() never hangs or leaks", async (t) => {
  const onboarding = createOnboarding();
  t.after(() => onboarding.stop());

  // 1. Concurrent start() calls coalesce to a single server
  const [p1, p2] = [onboarding.start(0), onboarding.start(0)];
  assert.equal(p1, p2, "concurrent start() should return the in-flight promise");
  await Promise.all([p1, p2]);
  assert.equal(onboarding.isRunning(), true);
  const firstPort = onboarding.activePort();
  assert.ok(firstPort && firstPort > 0);
  // Idempotent when already running
  await onboarding.start(0);
  assert.equal(onboarding.activePort(), firstPort);
  onboarding.stop();
  assert.equal(onboarding.isRunning(), false);

  // 2. stop() racing an in-flight start() resolves promptly without leaving a running server
  const racingStart = onboarding.start(0);
  onboarding.stop();
  await Promise.race([
    racingStart,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("in-flight start() hung after stop()")), 2000)),
  ]);
  assert.equal(onboarding.isRunning(), false);
  assert.equal(onboarding.activePort(), null);

  // 3. Rapid start() -> stop() -> start() leaves the second server cleanly running
  const abandoned = onboarding.start(0);
  onboarding.stop();
  const replacement = onboarding.start(0);
  await Promise.all([abandoned, replacement]);
  assert.equal(onboarding.isRunning(), true);
  assert.ok(onboarding.activePort() && onboarding.activePort()! > 0);
  onboarding.stop();
  assert.equal(onboarding.isRunning(), false);
});

test("synchronous server.listen() error (invalid port) does not wedge subsequent onboarding.start()", async (t) => {
  const onboarding = createOnboarding();
  t.after(() => onboarding.stop());
  await assert.rejects(onboarding.start(99999), /ERR_SOCKET_BAD_PORT|RangeError|port/i);
  assert.equal(onboarding.isRunning(), false);
  await onboarding.start(0);
  assert.equal(onboarding.isRunning(), true);
});

test("assertSafeBindAuth rejects missing or whitespace-only token on non-loopback bind", () => {
  assert.throws(() => assertSafeBindAuth("0.0.0.0", undefined, "test"), /Refusing to bind/);
  assert.throws(() => assertSafeBindAuth("0.0.0.0", "", "test"), /Refusing to bind/);
  assert.throws(() => assertSafeBindAuth("0.0.0.0", "   \t ", "test"), /Refusing to bind/);
  assert.doesNotThrow(() => assertSafeBindAuth("0.0.0.0", "secret", "test"));
  assert.doesNotThrow(() => assertSafeBindAuth("127.0.0.1", "   ", "test"));
});

test("shared /onboard/{start,invite,revoke} enforce Content-Type (415) and valid JSON object (400) and onboarding streams /binary/*", async (t) => {
  const { createGatewayServer } = await import("./gateway-server.ts");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { EventEmitter } = await import("node:events");
  const once = EventEmitter.once;
  const dir = mkdtempSync(join(tmpdir(), "hecatos-onboard-routes-"));
  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevAgentDir = process.env.PI_NODE_AGENT_DIR;
  const cfgPath = join(dir, "nodes.json");
  const binDir = join(dir, "agent-bins");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "node-agent-linux-amd64"), "fake-elf-binary-stream");
  writeFileSync(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["inv-stream"], agentDir: binDir } }));
  process.env.PI_NODES_CONFIG = cfgPath;
  process.env.PI_NODE_AGENT_DIR = binDir;

  const gateway = createGatewayServer({ bearerToken: "gw-tok", mcpEnabled: false, allowLocalResources: false });
  gateway.server.listen(0, "127.0.0.1");
  await once(gateway.server, "listening");
  const gwUrl = `http://127.0.0.1:${(gateway.server.address() as any).port}`;

  const onboarding = createOnboarding();
  await onboarding.start(0);
  const onboardPort = onboarding.activePort()!;

  t.after(async () => {
    onboarding.stop();
    await gateway.close();
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevAgentDir === undefined) delete process.env.PI_NODE_AGENT_DIR;
    else process.env.PI_NODE_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. /onboard/{start,invite,revoke} MUST reject non-JSON Content-Type with 415 and malformed JSON / null with 400!
  for (const path of ["/onboard/start", "/onboard/invite", "/onboard/revoke"]) {
    const r415 = await fetch(`${gwUrl}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gw-tok", "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(r415.status, 415, `${path} must return 415 on text/plain`);

    const r400Bad = await fetch(`${gwUrl}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gw-tok", "content-type": "application/json" },
      body: "{bad-json",
    });
    assert.equal(r400Bad.status, 400, `${path} must return 400 on malformed JSON`);

    const r400Null = await fetch(`${gwUrl}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer gw-tok", "content-type": "application/json" },
      body: "null",
    });
    assert.equal(r400Null.status, 400, `${path} must return 400 on null JSON body`);
  }

  // 2. Onboarding server defaults to HTTPS and streams /binary/node-agent-linux-amd64 with x-onboard-invite header (403 without)!
  const tlsMeta = onboarding.tlsInfo();
  assert.equal(tlsMeta?.scheme, "https");
  assert.match(tlsMeta?.spkiPin ?? "", /^sha256\/\/[A-Za-z0-9+/=]+$/);
  assert.match(tlsMeta?.certSha256 ?? "", /^[0-9a-f]{64}$/);

  const httpsRequest = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port: onboardPort,
          path,
          method: "GET",
          headers,
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.end();
    });

  const bin403 = await httpsRequest("/binary/node-agent-linux-amd64");
  assert.equal(bin403.status, 403);
  const binRes = await httpsRequest("/binary/node-agent-linux-amd64", { "x-onboard-invite": "inv-stream" });
  assert.equal(binRes.status, 200);
  assert.equal(binRes.body, "fake-elf-binary-stream");
});

test("register consumes one-time invites, rejects expired invites with 403, defaults new nodes to approval: true, and preserves existing approval", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-onetime-"));
  const old = process.env.PI_NODES_CONFIG;
  const cfgPath = join(dir, "nodes.json");
  process.env.PI_NODES_CONFIG = cfgPath;
  await writeFile(join(dir, "install.sh"), "INVITE={{INVITE}}");
  await writeFile(join(dir, "node-agent-linux-amd64"), "bin");
  await writeFile(join(dir, "welcome.html"), "<p>ok</p>");

  const now = Date.now();
  await writeFile(
    cfgPath,
    JSON.stringify({
      nodes: [
        { name: "existing-no-approval", url: "https://127.0.0.1:18789", token: "tok-existing", approval: false, transport: "https" },
      ],
      bootstrap: {
        invites: ["ONE-TIME", "EXPIRED", "RE-REG", "LEGACY"],
        inviteExpiries: {
          "ONE-TIME": now + 60_000,
          EXPIRED: now - 1_000,
          "RE-REG": now + 60_000,
        },
        agentDir: dir,
        welcomeFile: join(dir, "welcome.html"),
      },
    }),
  );

  const onboarding = createOnboarding();
  const server = http.createServer(onboarding.createBootstrapHandler(8888));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Expired invite returns 403 across /i/:code, /binary/*, /welcome, and /register
  assert.equal((await fetch(`${base}/i/EXPIRED`)).status, 403);
  assert.equal((await fetch(`${base}/binary/node-agent-linux-amd64`, { headers: { "x-onboard-invite": "EXPIRED" } })).status, 403);
  assert.equal((await fetch(`${base}/welcome`, { headers: { "x-onboard-invite": "EXPIRED" } })).status, 403);
  const expiredReg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "EXPIRED" },
    body: JSON.stringify({ invite: "EXPIRED", name: "exp-node", token: "t1", url: "https://127.0.0.1:18793", transport: "https" }),
  });
  assert.equal(expiredReg.status, 403);

  // 2. First /register with ONE-TIME succeeds and defaults new node to approval: true
  const first = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "ONE-TIME" },
    body: JSON.stringify({ invite: "ONE-TIME", name: "fresh-node", token: "tok-fresh", url: "https://127.0.0.1:18794", transport: "https" }),
  });
  assert.equal(first.status, 200);

  // 3. Second /register with same ONE-TIME invite is rejected with 403
  const replay = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "ONE-TIME" },
    body: JSON.stringify({ invite: "ONE-TIME", name: "fresh-node-2", token: "tok-fresh-2", url: "https://127.0.0.1:18795", transport: "https" }),
  });
  assert.equal(replay.status, 403);

  // 4. Existing node with approval: false preserves approval: false on same-token re-registration
  const rereg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "RE-REG" },
    body: JSON.stringify({ invite: "RE-REG", name: "existing-no-approval", token: "tok-existing", url: "https://127.0.0.1:18792", transport: "https" }),
  });
  assert.equal(rereg.status, 200);

  // 5. Legacy invite without inviteExpiries remains valid once, then is consumed
  assert.equal((await fetch(`${base}/i/LEGACY`)).status, 200);
  const legacyReg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "LEGACY" },
    body: JSON.stringify({ invite: "LEGACY", name: "legacy-node", token: "tok-leg", url: "https://127.0.0.1:18796", transport: "https" }),
  });
  assert.equal(legacyReg.status, 200);
  const legacyReplay = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-onboard-invite": "LEGACY" },
    body: JSON.stringify({ invite: "LEGACY", name: "legacy-node-2", token: "tok-leg-2", url: "https://127.0.0.1:18797", transport: "https" }),
  });
  assert.equal(legacyReplay.status, 403);

  const saved = JSON.parse(await readFile(cfgPath, "utf8"));
  assert.equal(saved.nodes.find((n: any) => n.name === "fresh-node")?.approval, true);
  assert.equal(saved.nodes.find((n: any) => n.name === "legacy-node")?.approval, true);
  assert.equal(saved.nodes.find((n: any) => n.name === "existing-no-approval")?.approval, false);
  assert.deepEqual(saved.bootstrap.invites, ["EXPIRED"]);
  assert.equal(saved.bootstrap.inviteExpiries["ONE-TIME"], undefined);
  assert.equal(saved.bootstrap.inviteExpiries["RE-REG"], undefined);
});

test("/onboard/invite records 24h TTL and prunes expired invites; /onboard/status and /onboard/revoke manage inviteExpiries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-ttl-routes-"));
  const old = process.env.PI_NODES_CONFIG;
  const cfgPath = join(dir, "nodes.json");
  process.env.PI_NODES_CONFIG = cfgPath;

  const expiredList = Array.from({ length: 64 }, (_, i) => `EXP-${i}`);
  const expiredMap = Object.fromEntries(expiredList.map((code) => [code, Date.now() - 5_000]));
  await writeFile(
    cfgPath,
    JSON.stringify({
      nodes: [],
      bootstrap: {
        invites: [...expiredList, "LEGACY-ALIVE"],
        inviteExpiries: expiredMap,
        agentDir: dir,
      },
    }),
  );

  const gateway = createGatewayServer({ bearerToken: "ttl-tok", mcpEnabled: false, allowLocalResources: false });
  await gateway.services.onboarding.start(0);
  const onboardPort = gateway.services.onboarding.activePort()!;
  gateway.server.listen(0, "127.0.0.1");
  await once(gateway.server, "listening");
  const gwUrl = `http://127.0.0.1:${(gateway.server.address() as any).port}`;

  t.after(async () => {
    await gateway.close();
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  // /onboard/status excludes all 64 expired invites
  const statusRes = await fetch(`${gwUrl}/onboard/status`, {
    headers: { authorization: "Bearer ttl-tok" },
  });
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as any;
  assert.deepEqual(statusJson.invites, ["LEGACY-ALIVE"]);
  assert.equal(statusJson.invitesCount, 1);

  // /onboard/invite prunes the 64 expired invites so minting a new invite succeeds under MAX_BOOTSTRAP_INVITES
  const beforeMint = Date.now();
  const invRes = await fetch(`${gwUrl}/onboard/invite`, {
    method: "POST",
    headers: { authorization: "Bearer ttl-tok", "content-type": "application/json" },
    body: JSON.stringify({ port: onboardPort }),
  });
  assert.equal(invRes.status, 201);
  const minted = (await invRes.json()) as any;

  const afterMintCfg = JSON.parse(await readFile(cfgPath, "utf8"));
  assert.deepEqual(afterMintCfg.bootstrap.invites, ["LEGACY-ALIVE", minted.invite]);
  const expiry = afterMintCfg.bootstrap.inviteExpiries?.[minted.invite];
  assert.equal(typeof expiry, "number");
  assert.ok(expiry >= beforeMint + DEFAULT_INVITE_TTL_MS - 1_000 && expiry <= Date.now() + DEFAULT_INVITE_TTL_MS + 1_000);
  assert.equal(Object.keys(afterMintCfg.bootstrap.inviteExpiries).length, 1);

  // /onboard/revoke cleans up inviteExpiries for the revoked invite (and revoke all clears everything)
  const revSingle = await fetch(`${gwUrl}/onboard/revoke`, {
    method: "POST",
    headers: { authorization: "Bearer ttl-tok", "content-type": "application/json" },
    body: JSON.stringify({ invite: minted.invite }),
  });
  assert.equal(revSingle.status, 200);
  const revSingleJson = (await revSingle.json()) as any;
  assert.deepEqual(revSingleJson.invites, ["LEGACY-ALIVE"]);
  const afterSingleCfg = JSON.parse(await readFile(cfgPath, "utf8"));
  assert.equal(afterSingleCfg.bootstrap.inviteExpiries, undefined);

  const revAll = await fetch(`${gwUrl}/onboard/revoke`, {
    method: "POST",
    headers: { authorization: "Bearer ttl-tok", "content-type": "application/json" },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(revAll.status, 200);
  assert.deepEqual(((await revAll.json()) as any).invites, []);

  // Unit sanity checks for onboarding/config helpers
  const helperTest: any = { invites: ["A", "B", "C"], inviteExpiries: { A: 100, B: 2000 } };
  assert.equal(isInviteExpired(helperTest, "A", 500), true);
  assert.equal(isInviteExpired(helperTest, "B", 500), false);
  assert.equal(isInviteExpired(helperTest, "C", 500), false);
  assert.deepEqual(activeInvites(helperTest, 500), ["B", "C"]);
  assert.deepEqual(pruneExpiredInvites(helperTest, 500), ["B", "C"]);
  assert.deepEqual(helperTest.inviteExpiries, { B: 2000 });
});

test("HostNodesController syncs bootstrapInviteExpiries via Raft without resurrecting stale local inviteExpiries on omitempty", async (t) => {
  const { MemoryBrainStageStore } = await import("../brain/memory-brain-store.ts");
  const { HostNodesController } = await import("../brain/host-nodes.ts");
  const { getNodesConfigProvider, loadConfig } = await import("./nodes-config.ts");

  const dir = await mkdtemp(join(tmpdir(), "hecatos-raft-ttl-"));
  const old = process.env.PI_NODES_CONFIG;
  const cfgPath = join(dir, "nodes.json");
  process.env.PI_NODES_CONFIG = cfgPath;
  const localExpiry = Date.now() + 300_000;
  await writeFile(
    cfgPath,
    JSON.stringify({
      nodes: [],
      bootstrap: {
        invites: ["SEED-INV"],
        inviteExpiries: { "SEED-INV": localExpiry },
      },
    }),
  );

  const store = new MemoryBrainStageStore();
  const lead = await store.leadership();
  const act = await store.bindHost({
    clusterId: lead.clusterId,
    replicaId: lead.replicaId,
    hostInstanceId: "host-ttl-1",
    leadershipIndex: lead.index,
    term: lead.term,
    bindNonce: "nonce-1",
  });
  const ctrl = new HostNodesController({
    store,
    runtime: {
      assertExecution: () => {},
      ownerToken: act.ownerToken,
    } as any,
  });

  t.after(async () => {
    ctrl.unmount();
    ctrl.leaveClusterMode();
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  await ctrl.hydrate(lead, act.ownerToken!);
  assert.equal(getBootstrapConfig(loadConfig()).inviteExpiries?.["SEED-INV"], localExpiry);

  // Revoke SEED-INV in Raft -> MemoryBrainStageStore omits bootstrapInviteExpiries (matching Go omitempty).
  await mutateConfig((cfg) => {
    const b = ((cfg as any).bootstrap ??= {});
    b.invites = [];
    delete b.inviteExpiries;
  });
  const regAfterClear = await store.getNodesRegistry();
  assert.equal(regAfterClear.bootstrapInviteExpiries, undefined);
  // buildProjectedConfig must NOT resurrect localBootstrapDefaults.inviteExpiries["SEED-INV"]!
  assert.deepEqual(getBootstrapConfig(getNodesConfigProvider()!()).inviteExpiries, {});

  // Add new invite with TTL -> replicates cleanly through replaceNodesRegistry.
  const freshExpiry = Date.now() + DEFAULT_INVITE_TTL_MS;
  await mutateConfig((cfg) => {
    const b = ((cfg as any).bootstrap ??= {});
    b.invites = ["RAFT-INV"];
    b.inviteExpiries = { "RAFT-INV": freshExpiry };
  });
  const regAfterAdd = await store.getNodesRegistry();
  assert.deepEqual(regAfterAdd.bootstrapInviteExpiries, { "RAFT-INV": freshExpiry });
  assert.equal(getBootstrapConfig(loadConfig()).inviteExpiries?.["RAFT-INV"], freshExpiry);
});

test("configCandidates ignores cwd/.pi/nodes.json unless HECATOS_ALLOW_CWD_NODES_CONFIG=1", async (t) => {
  const { mkdirSync } = await import("node:fs");
  const workspace = await mkdtemp(join(tmpdir(), "hecatos-cwd-nodes-"));
  const agentDir = join(workspace, "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  await writeFile(
    join(workspace, ".pi", "nodes.json"),
    JSON.stringify({ nodes: [{ name: "untrusted-repo-node", url: "https://evil.invalid:18789", token: "evil" }] }),
  );

  const prevCwd = process.cwd();
  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevAllow = process.env.HECATOS_ALLOW_CWD_NODES_CONFIG;
  delete process.env.PI_NODES_CONFIG;
  delete process.env.HECATOS_ALLOW_CWD_NODES_CONFIG;
  process.chdir(workspace);

  t.after(async () => {
    process.chdir(prevCwd);
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevAllow === undefined) delete process.env.HECATOS_ALLOW_CWD_NODES_CONFIG;
    else process.env.HECATOS_ALLOW_CWD_NODES_CONFIG = prevAllow;
    await rm(workspace, { recursive: true, force: true });
  });

  const expectedCwdFile = join(process.cwd(), ".pi", "nodes.json");
  assert.equal(configCandidates(agentDir).includes(expectedCwdFile), false);
  assert.deepEqual(loadLocalNodesConfig(agentDir).nodes, []);

  process.env.HECATOS_ALLOW_CWD_NODES_CONFIG = "1";
  assert.equal(configCandidates(agentDir).includes(expectedCwdFile), true);
  assert.deepEqual(
    loadLocalNodesConfig(agentDir).nodes.map((n) => n.name),
    ["untrusted-repo-node"],
  );
});

test("pure node:crypto onboarding TLS cert parses via X509Certificate, matches SPKI/DER pins, and passes curl --pinnedpubkey", async (t) => {
  const execFileAsync = promisify(execFile);
  const onboarding = createOnboarding();
  t.after(() => onboarding.stop());
  await onboarding.start(0);

  const port = onboarding.activePort()!;
  const info = onboarding.tlsInfo();
  assert.equal(info?.scheme, "https");
  assert.match(info?.spkiPin ?? "", /^sha256\/\/[A-Za-z0-9+/=]+$/);
  assert.match(info?.certSha256 ?? "", /^[0-9a-f]{64}$/);

  const peerCertRaw = await new Promise<Buffer>((resolve, reject) => {
    const sock = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const peer = sock.getPeerCertificate(true);
      sock.end();
      resolve(peer.raw);
    });
    sock.on("error", reject);
  });

  const x509 = new X509Certificate(peerCertRaw);
  const expectedSpkiPin = "sha256//" + createHash("sha256").update(x509.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const expectedCertSha = createHash("sha256").update(x509.raw).digest("hex");
  assert.equal(info?.spkiPin, expectedSpkiPin);
  assert.equal(info?.certSha256, expectedCertSha);
  assert.ok(x509.checkIP("127.0.0.1"));
  assert.ok(x509.checkIP("::1"));
  assert.ok(x509.checkIP(lanIP()));
  assert.ok(x509.checkHost("localhost"));

  const healthBody = await new Promise<any>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: "/health", method: "GET", rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.scheme, "https");
  assert.equal(healthBody.spkiPin, info?.spkiPin);
  assert.equal(healthBody.certSha256, info?.certSha256);

  // Verify DER minimal positive integer & zone-stripped IPv6 SAN helpers directly
  assert.deepEqual(encodeDerPositiveInteger(Buffer.from([0x00, 0x00, 0x7f, 0x01])), Buffer.from([0x02, 0x02, 0x7f, 0x01]));
  assert.deepEqual(encodeDerPositiveInteger(Buffer.from([0x00, 0x80, 0x01])), Buffer.from([0x02, 0x03, 0x00, 0x80, 0x01]));
  assert.deepEqual(encodeDerPositiveInteger(Buffer.from([0x00, 0x00])), Buffer.from([0x02, 0x01, 0x01]));
  assert.equal(parseIpOctets("fe80::1%en0")?.length, 16);
  assert.equal(parseIpOctets("192.168.1.10")?.length, 4);

  // Verify real curl (Apple SecureTransport on macOS / OpenSSL on Linux) accepts our cert with --pinnedpubkey
  let curlBin = "";
  for (const candidate of ["/usr/bin/curl", "curl"]) {
    try {
      await execFileAsync(candidate, ["--version"]);
      curlBin = candidate;
      break;
    } catch {
      // Try next candidate
    }
  }
  if (curlBin) {
    const { stdout } = await execFileAsync(
      curlBin,
      ["--noproxy", "*", "-fsS", "-k", "--pinnedpubkey", info!.spkiPin!, `https://127.0.0.1:${port}/health`],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(stdout).spkiPin, info?.spkiPin);
    await assert.rejects(
      execFileAsync(
        curlBin,
        ["--noproxy", "*", "-fsS", "-k", "--pinnedpubkey", "sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", `https://127.0.0.1:${port}/health`],
        { encoding: "utf8" },
      ),
    );
  }
});

test("onboarding tlsDir persists/reloads cert+key (0o600), regenerates on <7d expiry or SAN mismatch, and configured cert/insecure modes work", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-tlsdir-"));
  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevAllowHttp = process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
  delete process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
  const cfgPath = join(dir, "nodes.json");
  process.env.PI_NODES_CONFIG = cfgPath;
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["INV-1"], agentDir: dir } }));

  t.after(async () => {
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevAllowHttp === undefined) delete process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
    else process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP = prevAllowHttp;
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Persisted reload in tlsDir
  const tlsDir = join(dir, "tls-state");
  const ob1 = createOnboarding({ tlsDir });
  t.after(() => ob1.stop());
  await ob1.start(0);
  const sha1 = ob1.tlsInfo()?.certSha256;
  assert.match(sha1 ?? "", /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(tlsDir, "onboarding-tls.key"))).mode & 0o777, 0o600);
  }
  ob1.stop();

  const ob2 = createOnboarding({ tlsDir });
  t.after(() => ob2.stop());
  await ob2.start(0);
  assert.equal(ob2.tlsInfo()?.certSha256, sha1, "valid persisted cert must be reused across restart");
  ob2.stop();

  // 2. Regenerates when < 7 days left
  const nearlyExpired = generateSelfSignedOnboardingCert(lanIP(), "localhost", Date.now() - 25 * 24 * 60 * 60 * 1000);
  await writeFile(join(tlsDir, "onboarding-tls.crt"), nearlyExpired.certPem);
  await writeFile(join(tlsDir, "onboarding-tls.key"), nearlyExpired.keyPem, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(join(tlsDir, "onboarding-tls.key"), 0o600);

  const ob3 = createOnboarding({ tlsDir });
  t.after(() => ob3.stop());
  await ob3.start(0);
  assert.notEqual(ob3.tlsInfo()?.certSha256, nearlyExpired.certSha256, "cert with <7d validity must be regenerated");
  ob3.stop();

  // 3. Regenerates when SAN does not cover 127.0.0.1 / lanIP()
  const wrongSanKey = join(dir, "wrong-san.key");
  const wrongSanCert = join(dir, "wrong-san.crt");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "30", "-keyout", wrongSanKey, "-out", wrongSanCert, "-subj", "/CN=wrong", "-addext", "subjectAltName=DNS:wrong.invalid"],
    { stdio: "ignore" },
  );
  await writeFile(join(tlsDir, "onboarding-tls.crt"), await readFile(wrongSanCert));
  await writeFile(join(tlsDir, "onboarding-tls.key"), await readFile(wrongSanKey), { mode: 0o600 });
  if (process.platform !== "win32") await chmod(join(tlsDir, "onboarding-tls.key"), 0o600);

  const ob4 = createOnboarding({ tlsDir });
  t.after(() => ob4.stop());
  await ob4.start(0);
  const ob4Sha = ob4.tlsInfo()?.certSha256;
  assert.match(ob4Sha ?? "", /^[0-9a-f]{64}$/);
  assert.notEqual(ob4Sha, createHash("sha256").update(new X509Certificate(await readFile(wrongSanCert)).raw).digest("hex"));
  ob4.stop();

  // 4. Half-configured cert/key fails closed without wedging subsequent start()
  const obHalf = createOnboarding();
  t.after(() => obHalf.stop());
  await assert.rejects(obHalf.start(0, { tlsCertFile: wrongSanCert }), /requires both tlsCertFile and tlsKeyFile/);
  await assert.rejects(obHalf.start(0, { tlsKeyFile: wrongSanKey }), /requires both tlsCertFile and tlsKeyFile/);
  await obHalf.start(0, { tlsCertFile: wrongSanCert, tlsKeyFile: wrongSanKey });
  assert.equal(obHalf.tlsInfo()?.scheme, "https");
  assert.equal(obHalf.tlsInfo()?.certSha256, createHash("sha256").update(new X509Certificate(await readFile(wrongSanCert)).raw).digest("hex"));
  obHalf.stop();

  // 5. Explicit allowInsecureHttp opt-in (option and env var) serves plain HTTP
  const obHttp = createOnboarding({ allowInsecureHttp: true });
  t.after(() => obHttp.stop());
  await obHttp.start(0);
  assert.equal(obHttp.tlsInfo()?.scheme, "http");
  const httpRes = await fetch(`http://127.0.0.1:${obHttp.activePort()}/health`);
  assert.equal(httpRes.status, 200);
  assert.equal(((await httpRes.json()) as any).scheme, "http");
  obHttp.stop();

  process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP = "1";
  const obEnvHttp = createOnboarding();
  t.after(() => obEnvHttp.stop());
  await obEnvHttp.start(0);
  assert.equal(obEnvHttp.tlsInfo()?.scheme, "http");
});

test("onboarding renders embedded binary SHA-256 placeholders (cached, empty for unbuilt) and /onboard/invite returns HTTPS pinned commands", async (t) => {
  const { createGatewayServer } = await import("./gateway-server.ts");
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-sha-"));
  const agentDir = join(dir, "agent");
  const cfgPath = join(dir, "nodes.json");
  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevAllowHttp = process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
  delete process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
  process.env.PI_NODES_CONFIG = cfgPath;

  const { mkdirSync } = await import("node:fs");
  mkdirSync(agentDir, { recursive: true });
  const linuxBin = join(agentDir, "node-agent-linux-amd64");
  const winBin = join(agentDir, "node-agent-windows-amd64.exe");
  await writeFile(linuxBin, "linux-binary-v1");
  await writeFile(winBin, "windows-binary-v1");
  await writeFile(
    join(agentDir, "install.sh"),
    [
      "SCHEME={{SCHEME}}",
      "TLS_PIN={{TLS_PIN}}",
      "CERT_SHA256={{CERT_SHA256}}",
      "LINUX_AMD64={{SHA256_LINUX_AMD64}}",
      "DARWIN_ARM64={{SHA256_DARWIN_ARM64}}",
    ].join("\n"),
  );
  await writeFile(
    join(agentDir, "install.ps1"),
    [
      "SCHEME={{SCHEME}}",
      "CERT_SHA256={{CERT_SHA256}}",
      "WIN_AMD64={{SHA256_WINDOWS_AMD64}}",
      "WIN_ARM64={{SHA256_WINDOWS_ARM64}}",
    ].join("\n"),
  );
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { agentDir, invites: [] } }));

  const gateway = createGatewayServer({ bearerToken: "sha-tok", mcpEnabled: false, allowLocalResources: false });
  gateway.server.listen(0, "127.0.0.1");
  await once(gateway.server, "listening");
  const gwUrl = `http://127.0.0.1:${(gateway.server.address() as any).port}`;

  t.after(async () => {
    await gateway.close();
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevAllowHttp === undefined) delete process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP;
    else process.env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP = prevAllowHttp;
    await rm(dir, { recursive: true, force: true });
  });

  // Stopped status omits TLS metadata
  const stoppedStatus = (await fetch(`${gwUrl}/onboard/status`, {
    headers: { authorization: "Bearer sha-tok" },
  }).then((r) => r.json())) as any;
  assert.equal(stoppedStatus.running, false);
  assert.equal(stoppedStatus.scheme, undefined);

  // Lazy /onboard/invite starts HTTPS onboarding server persisting cert/key under dirname(PI_NODES_CONFIG)
  const inviteRes = await fetch(`${gwUrl}/onboard/invite`, {
    method: "POST",
    headers: { authorization: "Bearer sha-tok", "content-type": "application/json" },
    body: JSON.stringify({ port: 0 }),
  });
  // port: 0 is rejected by validatePort (1..65535); pick an ephemeral free port instead
  assert.equal(inviteRes.status, 400);

  const probe = http.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const onboardPort = (probe.address() as any).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const minted = (await fetch(`${gwUrl}/onboard/invite`, {
    method: "POST",
    headers: { authorization: "Bearer sha-tok", "content-type": "application/json" },
    body: JSON.stringify({ port: onboardPort }),
  }).then((r) => r.json())) as any;

  assert.equal(minted.running, true);
  assert.equal(minted.scheme, "https");
  assert.match(minted.spkiPin, /^sha256\/\/[A-Za-z0-9+/=]+$/);
  assert.match(minted.certSha256, /^[0-9a-f]{64}$/);
  assert.match(minted.installShUrl, /^https:\/\//);
  assert.match(minted.installPs1Url, /^https:\/\//);
  assert.equal(minted.curlCommand, `curl -fsS -k --pinnedpubkey '${minted.spkiPin}' ${minted.installShUrl} | bash`);
  assert.match(minted.psCommand, /Add-Type/);
  assert.match(minted.psCommand, /HecatosFetch7/);
  assert.match(minted.psCommand, /HecatosPin5/);
  assert.match(minted.psCommand, /GetRawCertData\(\)/);
  assert.match(minted.psCommand, /ServerCertificateValidationCallback/);
  assert.match(minted.psCommand, /ServerCertificateCustomValidationCallback/);
  assert.match(minted.psCommand, new RegExp(minted.certSha256));

  // Verify persisted onboarding-tls.{crt,key} in dirname(PI_NODES_CONFIG)
  const tlsKeyStat = await stat(join(dir, "onboarding-tls.key"));
  assert.equal(tlsKeyStat.isFile(), true);
  if (process.platform !== "win32") assert.equal(tlsKeyStat.mode & 0o777, 0o600);

  // /onboard/status reports running HTTPS metadata
  const liveStatus = (await fetch(`${gwUrl}/onboard/status`, {
    headers: { authorization: "Bearer sha-tok" },
  }).then((r) => r.json())) as any;
  assert.equal(liveStatus.running, true);
  assert.equal(liveStatus.scheme, "https");
  assert.equal(liveStatus.spkiPin, minted.spkiPin);
  assert.equal(liveStatus.certSha256, minted.certSha256);

  // Fetch rendered /i/:code and /i/:code.ps1 over HTTPS and verify SHA-256 placeholders
  const fetchHttpsText = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const req = https.request({ hostname: "127.0.0.1", port: onboardPort, path, method: "GET", rejectUnauthorized: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end();
    });

  const expectedLinuxSha = createHash("sha256").update("linux-binary-v1").digest("hex");
  const expectedWinSha = createHash("sha256").update("windows-binary-v1").digest("hex");
  const shBody = await fetchHttpsText(`/i/${encodeURIComponent(minted.invite)}`);
  assert.match(shBody, /^SCHEME=https$/m);
  assert.match(shBody, new RegExp(`^TLS_PIN=${minted.spkiPin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(shBody, new RegExp(`^CERT_SHA256=${minted.certSha256}$`, "m"));
  assert.match(shBody, new RegExp(`^LINUX_AMD64=${expectedLinuxSha}$`, "m"));
  assert.match(shBody, /^DARWIN_ARM64=$/m);

  const psBody = await fetchHttpsText(`/i/${encodeURIComponent(minted.invite)}.ps1`);
  assert.match(psBody, /^SCHEME=https$/m);
  assert.match(psBody, new RegExp(`^CERT_SHA256=${minted.certSha256}$`, "m"));
  assert.match(psBody, new RegExp(`^WIN_AMD64=${expectedWinSha}$`, "m"));
  assert.match(psBody, /^WIN_ARM64=$/m);

  // Updating binary file invalidates size+mtime cache and renders updated hash
  await writeFile(linuxBin, "linux-binary-v2-updated");
  const expectedLinuxShaV2 = createHash("sha256").update("linux-binary-v2-updated").digest("hex");
  const shBodyV2 = await fetchHttpsText(`/i/${encodeURIComponent(minted.invite)}`);
  assert.match(shBodyV2, new RegExp(`^LINUX_AMD64=${expectedLinuxShaV2}$`, "m"));

  // Explicit allowInsecureHttp: true in nodes.json emits http:// commands
  await fetch(`${gwUrl}/onboard/stop`, { method: "POST", headers: { authorization: "Bearer sha-tok", "content-type": "application/json" }, body: "{}" });
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { agentDir, invites: [], allowInsecureHttp: true } }));
  const httpMinted = (await fetch(`${gwUrl}/onboard/invite`, {
    method: "POST",
    headers: { authorization: "Bearer sha-tok", "content-type": "application/json" },
    body: JSON.stringify({ port: onboardPort }),
  }).then((r) => r.json())) as any;
  assert.equal(httpMinted.scheme, "http");
  assert.equal(httpMinted.spkiPin, undefined);
  assert.equal(httpMinted.certSha256, undefined);
  assert.equal(httpMinted.curlCommand, `curl -fsSL ${httpMinted.installShUrl} | bash`);
  assert.equal(httpMinted.psCommand, `irm ${httpMinted.installPs1Url} | iex`);
});

test("isTailscaleHostname enforces strict decimal octets, excludes 100.100.100.0/24, and enforces canonical fd7a:115c:a1e0::/48 IPv6", () => {
  assert.equal(isTailscaleHostname("100.64.0.1"), true);
  assert.equal(isTailscaleHostname("100.100.99.200"), true);
  assert.equal(isTailscaleHostname("100.100.101.200"), true);
  assert.equal(isTailscaleHostname("100.127.255.254"), true);
  assert.equal(isTailscaleHostname("fd7a:115c:a1e0::1"), true);
  assert.equal(isTailscaleHostname("[fd7a:115c:a1e0::1]"), true);
  assert.equal(isTailscaleHostname("build.tailnet.ts.net"), true);

  assert.equal(isTailscaleHostname("100.100.100.200"), false);
  assert.equal(isTailscaleHostname("100.100.100.0"), false);
  assert.equal(isTailscaleHostname("100.100.100.255"), false);
  assert.equal(isTailscaleHostname("100.63.255.255"), false);
  assert.equal(isTailscaleHostname("100.128.0.0"), false);
  assert.equal(isTailscaleHostname("100.0100.1.1"), false);
  assert.equal(isTailscaleHostname("100.1e2.1.1"), false);
  assert.equal(isTailscaleHostname("fd7a:115c:a1e0:evil"), false);
  assert.equal(isTailscaleHostname("fd7a:115c:a1e0::1%eth0"), false);
  assert.equal(isTailscaleHostname("fd7a:115c:a1e1::1"), false);
  assert.equal(isTailscaleHostname("fd7a:115c:a1e0::53"), false);
  assert.equal(isTailscaleHostname("[fd7a:115c:a1e0:0:0:0:0:0053]"), false);
  assert.equal(isTailscaleHostname(".ts.net"), false);
  assert.equal(isTailscaleHostname("foo..ts.net"), false);
  assert.equal(isTailscaleHostname("[100.64.0.1]"), false);
});

test("/register SSRF hardening: blocks metadata, unsafe ranges, IPv4-mapped/compatible traps, credentials/queries, MagicDNS, and non-loopback peer spoofing", async (t) => {
  const { PassThrough } = await import("node:stream");
  const dir = await mkdtemp(join(tmpdir(), "hecatos-onboard-ssrf-"));
  const old = process.env.PI_NODES_CONFIG;
  const cfgPath = join(dir, "nodes.json");
  process.env.PI_NODES_CONFIG = cfgPath;
  await writeFile(
    cfgPath,
    JSON.stringify({
      nodes: [],
      bootstrap: { invites: ["SSRF-INV"], agentDir: dir },
    }),
  );

  const onboarding = createOnboarding();
  const handler = onboarding.createBootstrapHandler(8888);
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  const postLoopback = (payload: Record<string, unknown>) =>
    fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-onboard-invite": "SSRF-INV" },
      body: JSON.stringify({ invite: "SSRF-INV", token: "tok-ssrf", ...payload }),
    });

  const invokeDirect = async (remoteAddress: string, payload: Record<string, unknown>): Promise<{ status: number; body: any }> => {
    const req = new PassThrough() as any;
    req.method = "POST";
    req.url = "/register";
    req.headers = { "content-type": "application/json", "x-onboard-invite": "SSRF-INV" };
    req.socket = { remoteAddress };
    let status = 0;
    const chunks: Buffer[] = [];
    let finishResolve!: () => void;
    const finished = new Promise<void>((r) => { finishResolve = r; });
    const res: any = {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        res.headersSent = true;
      },
      end(data?: string | Buffer, cb?: () => void) {
        if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        cb?.();
        finishResolve();
      },
    };
    const pending = handler(req, res);
    req.end(JSON.stringify({ invite: "SSRF-INV", token: "tok-ssrf", ...payload }));
    await pending;
    await finished;
    return { status, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {} };
  };

  // 1. Loopback peer rejects unsafe targets, IMDS (incl. Alibaba 100.100.100.0/24), non-standard numeric/hex/octal IPv4,
  //    non-loopback targets (no loopback blanket pass!), IPv4-mapped/compatible traps, credentials/path/query/fragment, and MagicDNS in /register
  const rejectedFromLoopback: Array<Record<string, unknown>> = [
    { name: "imds-https", url: "https://169.254.169.254:443", transport: "https" },
    { name: "imds-legacy", url: "http://169.254.169.254:80", transport: "legacy-http" },
    { name: "imds-alibaba-https", url: "https://100.100.100.200:443", transport: "https" },
    { name: "imds-alibaba-ts", url: "http://100.100.100.200:18789", transport: "tailscale" },
    { name: "imds-alibaba-v6-mapped", url: "https://[::ffff:100.100.100.200]:443", transport: "https" },
    { name: "imds-hex", url: "https://0xa9fea9fe:443", transport: "https" },
    { name: "imds-dec", url: "https://2852039166:443", transport: "https" },
    { name: "imds-oct", url: "https://0251.0376.0251.0376:443", transport: "https" },
    { name: "loopback-hex-short", url: "https://0x7f.1:443", transport: "https" },
    { name: "loopback-short-2", url: "http://127.1:18789" },
    { name: "loopback-short-3", url: "http://127.0.1:18789" },
    { name: "loopback-oct", url: "http://0177.0.0.1:18789" },
    { name: "loopback-peer-external-ip", url: "https://10.0.0.4:18789", transport: "https" },
    { name: "loopback-peer-ts-v4", url: "http://100.101.20.30:18789", transport: "tailscale" },
    { name: "loopback-peer-ts-v6", url: "http://[fd7a:115c:a1e0::1]:18789", transport: "tailscale" },
    { name: "imds-v6-mapped", url: "https://[::ffff:169.254.169.254]:443", transport: "https" },
    { name: "imds-v6-mapped-hex", url: "https://[::ffff:a9fe:a9fe]:443", transport: "https" },
    { name: "imds-aws-v6", url: "https://[fd00:ec2::254]:443", transport: "https" },
    { name: "linklocal-v6", url: "https://[fe80::1]:443", transport: "https" },
    { name: "zone-v6", url: "https://[fe80::1%25en0]:443", transport: "https" },
    { name: "unspec-v6", url: "https://[::]:443", transport: "https" },
    { name: "v4compat-v6", url: "https://[::127.0.0.1]:443", transport: "https" },
    { name: "v4compat-hex", url: "https://[::7f00:1]:443", transport: "https" },
    { name: "zero-net-0", url: "https://0.0.0.0:18789", transport: "https" },
    { name: "zero-net-1", url: "https://0.1.2.3:18789", transport: "https" },
    { name: "multicast-v4", url: "https://224.0.0.1:18789", transport: "https" },
    { name: "multicast-v6", url: "https://[ff02::1]:18789", transport: "https" },
    { name: "reserved-v4", url: "https://240.0.0.1:18789", transport: "https" },
    { name: "broadcast-v4", url: "https://255.255.255.255:18789", transport: "https" },
    { name: "gcp-meta", url: "https://metadata.google.internal:443", transport: "https" },
    { name: "gcp-meta-dot", url: "https://metadata.google.internal.:443", transport: "https" },
    { name: "gcp-goog", url: "https://metadata.goog:443", transport: "https" },
    { name: "aws-inst", url: "https://instance-data:443", transport: "https" },
    { name: "internal-dns", url: "https://secret.internal:443", transport: "https" },
    { name: "creds-url", url: "https://user:pass@10.0.0.1:18789", transport: "https" },
    { name: "empty-creds-url", url: "https://@10.0.0.1:18789", transport: "https" },
    { name: "path-url", url: "https://10.0.0.1:18789/extra", transport: "https" },
    { name: "query-url", url: "https://10.0.0.1:18789?q=1", transport: "https" },
    { name: "empty-query-url", url: "https://10.0.0.1:18789/?", transport: "https" },
    { name: "frag-url", url: "https://10.0.0.1:18789#frag", transport: "https" },
    { name: "ts-magicdns", url: "http://build.tailnet.ts.net:18789", transport: "tailscale" },
  ];
  for (const tc of rejectedFromLoopback) {
    const resp = await postLoopback(tc);
    assert.equal(resp.status, 400, `expected 400 for ${tc.name} (${tc.url}), got ${resp.status}: ${await resp.text()}`);
  }

  // 2. Non-loopback peer (192.0.2.10) rejects loopback targets, DNS targets, and cross-LAN IPs; Tailscale peer enforces urlIP == peerIP
  for (const tc of [
    { name: "peer-loop-v4", url: "http://127.0.0.1:18789" },
    { name: "peer-loop-v6", url: "http://[::1]:18789" },
    { name: "peer-loop-mapped", url: "https://[::ffff:127.0.0.1]:18789", transport: "https" },
    { name: "peer-loop-mapped-hex", url: "https://[::ffff:7f00:1]:18789", transport: "https" },
    { name: "peer-localhost", url: "http://localhost:18789" },
    { name: "peer-sublocalhost", url: "https://evil.localhost.:18789", transport: "https" },
    { name: "peer-cross-lan", url: "https://192.0.2.99:18789", transport: "https" },
    { name: "peer-dns", url: "https://node.example.com:18789", transport: "https" },
    { name: "peer-ts-alibaba", url: "http://100.100.100.200:18789", transport: "tailscale" },
  ]) {
    const res = await invokeDirect("192.0.2.10", tc);
    assert.equal(res.status, 400, `non-loopback peer should reject ${tc.name}: ${JSON.stringify(res)}`);
  }
  const tsPeerMismatch = await invokeDirect("100.101.20.99", {
    name: "ts-mismatch",
    url: "http://100.101.20.30:18789",
    transport: "tailscale",
  });
  assert.equal(tsPeerMismatch.status, 400);

  const insecureRemote = await invokeDirect("192.0.2.10", { name: "remote-http", url: "http://192.168.1.20:18789" });
  assert.equal(insecureRemote.status, 400);
  assert.match(String(insecureRemote.body.error), /refusing insecure HTTP/);

  // 3. Valid registrations succeed:
  // (a) [::1] allowed from loopback peer (loopback checked BEFORE ::/96!)
  const okV6Loop = await postLoopback({ name: "v6-loop", url: "http://[::1]:18789" });
  assert.equal(okV6Loop.status, 200, `expected [::1] from loopback peer to succeed, got ${okV6Loop.status}`);

  // Restore invite for next valid checks
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  // (b) Tailscale IPv6 literal allowed from non-loopback peer and matching Tailscale peer
  const okTsV6Lan = await invokeDirect("192.0.2.10", { name: "ts-v6-lan", url: "http://[fd7a:115c:a1e0::1]:18789", transport: "tailscale" });
  assert.equal(okTsV6Lan.status, 200);
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  const okTsV6Self = await invokeDirect("fd7a:115c:a1e0::1", { name: "ts-v6-self", url: "http://[fd7a:115c:a1e0::1]:18789", transport: "tailscale" });
  assert.equal(okTsV6Self.status, 200);

  // (c) Non-loopback peer matching its own IP (even via ::ffff: unmapping) allowed
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  const okPeerMatch = await invokeDirect("::ffff:192.0.2.10", { name: "peer-self", url: "https://192.0.2.10:18789", transport: "https" });
  assert.equal(okPeerMatch.status, 200, `matching unmapped peer IP should succeed: ${JSON.stringify(okPeerMatch)}`);

  // (d) Hex ::ffff:7f00:1 remoteAddress unmaps to 127.0.0.1 for omitted URL and allows [::1]
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  const okHexMappedLoop = await invokeDirect("::ffff:7f00:1", { name: "hex-mapped-loop" });
  assert.equal(okHexMappedLoop.status, 200, `hex-mapped loopback should succeed: ${JSON.stringify(okHexMappedLoop)}`);
  assert.equal(okHexMappedLoop.body.url, "http://127.0.0.1:18789");

  // (e) Non-loopback peer with strict Tailscale IPv4 literal allowed (both LAN peer and matching Tailscale peer)
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  const okRemoteTs = await invokeDirect("192.0.2.10", { name: "remote-ts", url: "http://100.101.20.30:18789", transport: "tailscale" });
  assert.equal(okRemoteTs.status, 200, `remote tailscale IP should succeed: ${JSON.stringify(okRemoteTs)}`);
  await writeFile(cfgPath, JSON.stringify({ nodes: [], bootstrap: { invites: ["SSRF-INV"], agentDir: dir } }));
  const okSelfTs = await invokeDirect("100.101.20.30", { name: "self-ts", url: "http://100.101.20.30:18789", transport: "tailscale" });
  assert.equal(okSelfTs.status, 200, `matching tailscale peer IP should succeed: ${JSON.stringify(okSelfTs)}`);
});

test("shared contracts/ssrf-vectors.json policy matches validateRegistrationURL", () => {
  const raw = readFileSync(resolve(import.meta.dirname, "../../contracts/ssrf-vectors.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    version: number;
    cases: Array<{
      name: string;
      url: string;
      transport: string;
      remoteAddr: string;
      allow: boolean;
      errorSubstring?: string;
      canonicalUrl?: string;
    }>;
  };
  assert.equal(parsed.version, 1);
  assert.ok(Array.isArray(parsed.cases) && parsed.cases.length > 0);
  for (const tc of parsed.cases) {
    const transport = tc.transport ? (tc.transport as NodeTransport) : undefined;
    if (tc.allow) {
      assert.doesNotThrow(
        () => validateRegistrationURL(tc.url, transport, tc.remoteAddr, tc.name),
        `expected vector ${tc.name} (${tc.url} from ${tc.remoteAddr}) to be allowed`,
      );
      const canonical = canonicalizeRegistrationURL(tc.url);
      if (tc.canonicalUrl) {
        assert.equal(canonical, tc.canonicalUrl, `vector ${tc.name} canonical URL mismatch`);
      }
      assert.doesNotThrow(
        () =>
          validateNodeTransport({
            name: tc.name,
            url: canonical,
            ...(transport ? { transport } : {}),
            ...(transport === "legacy-http" ? { allowInsecureHttp: true } : {}),
          }),
        `canonicalized allowed registration URL ${canonical} (from ${tc.url}) must pass runtime validateNodeTransport`,
      );
    } else {
      assert.throws(
        () => validateRegistrationURL(tc.url, transport, tc.remoteAddr, tc.name),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          if (tc.errorSubstring) {
            assert.ok(
              err.message.toLowerCase().includes(tc.errorSubstring.toLowerCase()),
              `vector ${tc.name}: expected error ${JSON.stringify(err.message)} to include ${JSON.stringify(tc.errorSubstring)}`,
            );
          }
          return true;
        },
        `expected vector ${tc.name} (${tc.url} from ${tc.remoteAddr}) to be rejected`,
      );
    }
  }
  assert.equal(isTailscaleHostname("mybox.tail123.ts.net."), true);
  assert.equal(isTailscaleHostname("mybox.tail123.ts.net.."), false);
  assert.equal(isTailscaleHostname('sub"1".ts.net'), false);
  assert.doesNotThrow(() =>
    validateNodeTransport({ name: "ts-dot", url: "http://mybox.tail123.ts.net.:18789", transport: "tailscale" }),
  );
  assert.equal(parseIpOctets("[::1%]"), null);
  assert.equal(parseIpOctets("127.0.0.1%eth0"), null);
  assert.equal(parseIpOctets("[127.0.0.1]"), null);
  assert.ok(parseIpOctets("[::1%lo0]"));
});

test("shared contracts/onboarding-vectors.json policy matches TS embedded onboarding", async (t) => {
  const raw = readFileSync(resolve(import.meta.dirname, "../../contracts/onboarding-vectors.json"), "utf8");
  const doc = JSON.parse(raw) as {
    version: number;
    assetSignatures: Array<{ name: string; token: string; node: string; binary: string; exp: string; expectedHex: string }>;
    serverHosts: Array<{ name: string; host: string; allow: boolean }>;
    binaryNames: Array<{ name: string; allow: boolean }>;
    scriptPlaceholders: string[];
    httpRoutes: Array<{
      name: string;
      method: string;
      path: string;
      hostHeader?: string;
      inviteHeader?: string;
      expectedStatus: number;
      bodyContains?: string;
    }>;
  };
  assert.equal(doc.version, 1);

  for (const vec of doc.assetSignatures) {
    assert.equal(nodeAssetSignature(vec.token, vec.node, vec.binary, vec.exp), vec.expectedHex, vec.name);
  }
  for (const vec of doc.serverHosts) {
    assert.equal(isSafeServerHost(vec.host), vec.allow, `${vec.name} (${vec.host})`);
  }
  for (const vec of doc.binaryNames) {
    assert.equal(isAllowedPlatformBinaryName(vec.name), vec.allow, vec.name);
  }

  const root = await mkdtemp(join(tmpdir(), "hecatos-onboard-contract-"));
  const oldCfg = process.env.PI_NODES_CONFIG;
  t.after(async () => {
    if (oldCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldCfg;
    await rm(root, { recursive: true, force: true });
  });

  const placeholderProbe = doc.scriptPlaceholders.join("|");
  await writeFile(join(root, "install.sh"), `SRV={{SERVER}} INV={{INVITE}} SCH={{SCHEME}} ALL=${placeholderProbe}`);
  await writeFile(join(root, "install.ps1"), `PS_SRV={{SERVER}} INV={{INVITE}} ALL=${placeholderProbe}`);
  await writeFile(join(root, "node-agent-linux-amd64"), "elf-binary");
  const cfgPath = join(root, "nodes.json");
  await writeFile(
    cfgPath,
    JSON.stringify({
      nodes: [],
      bootstrap: {
        agentDir: root,
        invites: ["CLAM-VALID1", "CLAM-EXPIRED"],
        inviteExpiries: {
          "CLAM-VALID1": Date.now() + 3_600_000,
          "CLAM-EXPIRED": Date.now() - 10_000,
        },
      },
    }),
  );
  process.env.PI_NODES_CONFIG = cfgPath;

  const onboarding = createOnboarding();
  const server = http.createServer(onboarding.createBootstrapHandler(9200));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as any).port as number;

  for (const route of doc.httpRoutes) {
    const res = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const headers: Record<string, string> = {};
      if (route.hostHeader !== undefined) headers.Host = route.hostHeader;
      if (route.inviteHeader !== undefined) headers["X-Onboard-Invite"] = route.inviteHeader;
      const req = http.request(
        { host: "127.0.0.1", port, method: route.method, path: route.path, headers },
        (resp) => {
          let data = "";
          resp.setEncoding("utf8");
          resp.on("data", (c) => { data += c; });
          resp.on("end", () => resolveReq({ status: resp.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", rejectReq);
      req.end();
    });
    assert.equal(res.status, route.expectedStatus, `${route.name}: got ${res.status} (${res.body})`);
    if (route.bodyContains) {
      assert.ok(res.body.includes(route.bodyContains), `${route.name}: body ${JSON.stringify(res.body)} missing ${JSON.stringify(route.bodyContains)}`);
      for (const ph of doc.scriptPlaceholders) {
        assert.equal(res.body.includes(ph), false, `${route.name}: unreplaced placeholder ${ph}`);
      }
    }
  }
});

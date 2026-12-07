import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import * as fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { callNode, callNodeSerialized, classifyTransportError, NodeHttpError, NodeTransportError, nodeFailureKind, withNodeRequestSignal } from "./gateway/node-client.ts";
import { boundedToolResult, withNodeResultContext } from "./gateway/result-envelope.ts";
import type { NodeConfig } from "./gateway/node-client.ts";

async function startNode(context: TestContext, handler: http.RequestListener): Promise<NodeConfig> {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return { name: "test-node", url: `http://127.0.0.1:${address.port}`, token: "test-token" };
}

test("node client preserves POST, bearer token and JSON payload", async (context) => {
  const node = await startNode(context, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      body: JSON.parse(body),
    }));
  });
  const body = { commandId: "command-1", program: "echo", args: ["hello"] };
  assert.deepEqual(await callNode(node, "/exec", body), {
    method: "POST",
    path: "/exec",
    authorization: "Bearer test-token",
    contentType: "application/json",
    body,
  });
  const emptyResult = await callNode(node, "/health", undefined);
  assert.deepEqual(emptyResult.body, {});
});

test("node client preserves structured HTTP conflict details", async (context) => {
  const conflict = { error: "sequence conflict", streamId: "stream-1", expectedSeq: 2 };
  const node = await startNode(context, (_request, response) => {
    response.writeHead(409, { "content-type": "application/json" });
    response.end(JSON.stringify(conflict));
  });
  await assert.rejects(callNode(node, "/exec", {}), (error: unknown) => {
    assert(error instanceof NodeHttpError);
    assert.equal(error.node, node.name);
    assert.equal(error.status, 409);
    assert.deepEqual(error.body, conflict);
    return true;
  });
});

test("node client bounds non-JSON error text", async (context) => {
  const node = await startNode(context, (_request, response) => {
    response.writeHead(502, { "content-type": "text/plain" });
    response.end("x".repeat(600));
  });
  await assert.rejects(callNode(node, "/health", {}), (error: unknown) => {
    assert(error instanceof NodeHttpError);
    assert.equal(error.status, 502);
    assert.deepEqual(error.body, { raw: "x".repeat(500) });
    return true;
  });
});

test("node client rejects insecure transport before sending", async (context) => {
  let requests = 0;
  const node = await startNode(context, (_request, response) => {
    requests++;
    response.end("{}");
  });
  await assert.rejects(
    callNode({ ...node, transport: "https" }, "/health", {}),
    /uses transport https but URL is not https/,
  );
  assert.equal(requests, 0);
});

test("node client keeps timeout failures distinct from HTTP errors and does not misreport unreachable", async (context) => {
  const node = await startNode(context, () => {});
  await assert.rejects(callNode(node, "/health", {}, 30), (error: unknown) => {
    assert(error instanceof NodeTransportError);
    assert(!(error instanceof NodeHttpError));
    assert.equal(error.kind, "request_timeout");
    assert.equal(nodeFailureKind(error), "timeout");
    assert.match(error.message, /timed out after 30ms/);
    assert.doesNotMatch(error.message, /cannot reach node/);
    return true;
  });
});

test("node client wraps connection reset failures with node context and retries idempotent reads within budget", async (context) => {
  let attempts = 0;
  const node = await startNode(context, (request) => {
    attempts++;
    request.socket.destroy();
  });
  await assert.rejects(callNode(node, "/health", {}, 2_000), (error: unknown) => {
    assert(error instanceof NodeTransportError);
    assert(!(error instanceof NodeHttpError));
    assert.equal(error.kind, "connection_reset");
    assert.equal(nodeFailureKind(error), "connection_reset");
    assert.equal(error.attempts, 3);
    assert.match(error.message, /node "test-node".*was reset/);
    return true;
  });
  assert.equal(attempts, 3);
});

test("node client retries transient readonly drop and recovers, while NEVER retrying mutations", async (context) => {
  let readAttempts = 0;
  let writeAttempts = 0;
  const node = await startNode(context, (request, response) => {
    if (request.url === "/read") {
      readAttempts++;
      if (readAttempts < 2) {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ path: "/tmp/a", content: "ok" }));
      return;
    }
    if (request.url === "/write") {
      writeAttempts++;
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  const readRes = await callNode(node, "/read", { path: "/tmp/a" }, 3_000);
  assert.equal(readRes.content, "ok");
  assert.equal(readAttempts, 2);

  await assert.rejects(callNode(node, "/write", { path: "/tmp/a", content: "x" }, 3_000), (error: unknown) => {
    assert(error instanceof NodeTransportError);
    assert.equal(error.kind, "connection_reset");
    assert.equal(error.attempts, 1);
    assert.equal(error.dispatched, true);
    return true;
  });
  assert.equal(writeAttempts, 1);
});

test("node client never retries HTTP 500 on readonly paths and surfaces caller_aborted during pre-dispatch or retry sleep", async (context) => {
  let read500Hits = 0;
  let resetHits = 0;
  let onFirstReset: (() => void) | undefined;
  const node = await startNode(context, (request, response) => {
    if (request.url === "/read") {
      read500Hits++;
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "disk io error" }));
      return;
    }
    resetHits++;
    request.socket.destroy();
    if (resetHits === 1 && onFirstReset) {
      const cb = onFirstReset;
      onFirstReset = undefined;
      setTimeout(cb, 25);
    }
  });

  // 1. HTTP 500 on /read must NOT retry.
  await assert.rejects(callNode(node, "/read", { path: "/tmp/x" }, 3_000), (err: unknown) =>
    err instanceof NodeHttpError && err.status === 500,
  );
  assert.equal(read500Hits, 1);

  // 2. Pre-aborted signal -> caller_aborted with dispatched=false, 0 server hits.
  const preAborted = new AbortController();
  preAborted.abort(new Error("stop-early"));
  await assert.rejects(
    withNodeRequestSignal(preAborted.signal, () => callNode(node, "/health", {}, 3_000)),
    (err: unknown) => err instanceof NodeTransportError && err.kind === "caller_aborted" && err.dispatched === false,
  );
  assert.equal(resetHits, 0);

  // 3. Aborting during readonly retry backoff sleep -> caller_aborted (not stale connection_reset).
  const midAbort = new AbortController();
  onFirstReset = () => midAbort.abort(new Error("user-cancel"));
  await assert.rejects(
    withNodeRequestSignal(midAbort.signal, () => callNode(node, "/health", {}, 3_000)),
    (err: unknown) => err instanceof NodeTransportError && err.kind === "caller_aborted",
  );
  assert.equal(resetHits, 1);
});

test("serialized recovery transport preserves bytes and the expected journal header", async (context) => {
  const node = await startNode(context, async (request, response) => {
    let body = ""; for await (const part of request) body += part;
    response.end(JSON.stringify({ body, epoch: request.headers["x-hecatos-journal-epoch"] }));
  });
  const raw = '{ "commandId":"old-id", "commandSeq":7, "content":"line\\nvalue" }';
  const value = await callNodeSerialized(node, "/write", raw, 1000, { journalEpoch: "same-database", confirmedRecovery: true });
  assert.equal(value.body, raw); assert.equal(value.epoch, "same-database");
});

for (const persistentError of [false, true]) {
  test(`oversized business error never borrows a health result reference (error reference=${persistentError})`, async (context) => {
    const node = await startNode(context, (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/health") return response.end(JSON.stringify({ resultRef: { id: "health-only" } }));
      response.statusCode = 500;
      response.end(JSON.stringify({ error: "failure".repeat(6000), ...(persistentError ? { resultRef: { id: "actual-error" }, resultMode: "reference", resultState: "ready" } : {}) }));
    });
    const result = await withNodeResultContext(async () => {
      await callNode(node, "/health", {});
      try { await callNode(node, "/write", {}); throw new Error("unexpected success"); }
      catch (error) { return boundedToolResult(String(error), {}, true); }
    });
    assert.equal((result.details.resultRef as any)?.id, persistentError ? "actual-error" : undefined);
  });
}

test("node client never retries tls_error on readonly paths, unwraps AggregateError, classifies UND_ERR_*_TIMEOUT as request_timeout, and maps nodeFailureKind", async (context) => {
  // 1. Real HTTPS server with untrusted self-signed cert -> tls_error with attempts === 1 (zero retry).
  await context.test("never retries tls_error on readonly paths", async (sub) => {
    const dir = await fsp.mkdtemp(join(tmpdir(), "hecatos-node-tls-"));
    sub.after(() => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}));
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");
    try {
      execFileSync(
        "openssl",
        [
          "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1",
          "-keyout", keyFile, "-out", certFile,
          "-subj", "/CN=127.0.0.1",
          "-addext", "subjectAltName=IP:127.0.0.1",
        ],
        { stdio: "ignore" },
      );
    } catch {
      sub.skip("openssl unavailable");
      return;
    }

    let tlsConnections = 0;
    const srv = https.createServer(
      { key: await fsp.readFile(keyFile), cert: await fsp.readFile(certFile) },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      },
    );
    srv.on("connection", () => { tlsConnections++; });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    sub.after(async () => {
      srv.close();
      srv.closeAllConnections?.();
      await once(srv, "close").catch(() => {});
    });
    const addr = srv.address();
    assert(addr && typeof addr !== "string");
    const tlsNode: NodeConfig = { name: "tls-node", url: `https://127.0.0.1:${addr.port}`, token: "tok", transport: "https" };
    await assert.rejects(callNode(tlsNode, "/health", {}, 5_000), (err: unknown) => {
      assert(err instanceof NodeTransportError);
      assert.equal(err.kind, "tls_error");
      assert.equal(err.retryable, false);
      assert.equal(err.attempts, 1);
      assert.equal(nodeFailureKind(err), "tls_error");
      return true;
    });
    assert.equal(tlsConnections, 1, "readonly /health must NEVER retry on tls_error");
  });

  const dummyCfg: NodeConfig = { name: "cls-node", url: "https://127.0.0.1:1", token: "tok" };

  // 2. AggregateError unwrapping (ECONNREFUSED / ETIMEDOUT) preserves inner error details.
  const agg = new AggregateError(
    [
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9999"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ETIMEDOUT ::1:9999"), { code: "ETIMEDOUT" }),
    ],
    "",
  );
  const aggWrapped = new TypeError("fetch failed", { cause: agg });
  const aggClassified = classifyTransportError({
    error: aggWrapped,
    cfg: dummyCfg,
    pathname: "/health",
    timeoutMs: 3_000,
    attempts: 1,
    dispatched: true,
  });
  assert.equal(aggClassified.kind, "connect_failed");
  assert.match(aggClassified.message, /ETIMEDOUT|ECONNREFUSED/);

  // 3. UND_ERR_HEADERS_TIMEOUT and UND_ERR_BODY_TIMEOUT classify as request_timeout (NOT connection_reset).
  for (const code of ["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error(`${code} occurred`), { code }) });
    const classified = classifyTransportError({
      error: err,
      cfg: dummyCfg,
      pathname: "/read",
      timeoutMs: 5_000,
      attempts: 1,
      dispatched: true,
    });
    assert.equal(classified.kind, "request_timeout", `${code} must classify as request_timeout`);
    assert.equal(nodeFailureKind(classified), "timeout");
  }

  // 4. nodeFailureKind mapping for busy / tls_error / aborted.
  assert.equal(nodeFailureKind(new NodeHttpError("n", 409, { errorCode: "node_mutation_busy" })), "busy");
  assert.equal(nodeFailureKind(new NodeHttpError("n", 409, { errorCode: "node_draining" })), "busy");
  assert.equal(nodeFailureKind(new NodeHttpError("n", 429, { errorCode: "node_mutation_queue_full" })), "busy");
  assert.equal(
    nodeFailureKind(new NodeTransportError({ node: "n", url: "https://n", pathname: "/health", kind: "tls_error", retryable: false, message: "tls", attempts: 1, dispatched: true })),
    "tls_error",
  );
  assert.equal(
    nodeFailureKind(new NodeTransportError({ node: "n", url: "https://n", pathname: "/health", kind: "caller_aborted", retryable: false, message: "abort", attempts: 0, dispatched: false })),
    "aborted",
  );
});

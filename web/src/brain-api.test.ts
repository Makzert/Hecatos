import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { type ConnStatus, normalizeInitialBase, normalizePeerOrigin, WebBrainAuthError, WebBrainClient, WebBrainHttpError } from "./brain-api.ts";

test("normalizeInitialBase preserves safe relative paths like /api and rejects malformed bases", () => {
  assert.equal(normalizeInitialBase("/api"), "/api");
  assert.equal(normalizeInitialBase("/api/"), "/api");
  assert.equal(normalizeInitialBase("/"), "");
  assert.equal(normalizeInitialBase("https://brain.example.com:9080/"), "https://brain.example.com:9080");
  assert.equal(normalizeInitialBase("//evil.example.com"), "/api");
  assert.equal(normalizeInitialBase("/\\evil.example.com"), "/api");
  assert.equal(normalizeInitialBase("file:///etc/passwd"), "/api");
});

test("normalizePeerOrigin rejects HTTPS downgrade, credentials, paths, and relative URLs", () => {
  assert.equal(normalizePeerOrigin("https://brain-1.example.com:9080/", true), "https://brain-1.example.com:9080");
  assert.equal(normalizePeerOrigin("http://brain-2.example.com:9080", true), undefined);
  assert.equal(normalizePeerOrigin("https://user:pass@brain.example.com:9080", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080/steal", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080?x=1", true), undefined);
  assert.equal(normalizePeerOrigin("/api", false), undefined);
});

test("WebBrainClient.locate enforces peer origin validation, 16-peer cap, and HTTP 302 redirect rejection", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. HTTPS seed refuses HTTP downgrade and malicious peer URLs
    const visited: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      visited.push(url);
      if (url === "https://seed.example.test/health") {
        return new Response(
          JSON.stringify({
            executable: false,
            leaderHostUrl: "http://downgrade.example.test:9080",
            peerHostUrls: [
              "https://user:pass@cred.example.test:9080",
              "https://evil.example.test:9080/path",
              "https://good-leader.example.test:9080/",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://good-leader.example.test:9080/health") {
        return new Response(
          JSON.stringify({ executable: true, activationId: "c:r:1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const client = new WebBrainClient({
      baseUrl: "https://seed.example.test",
      token: "tok",
      allowedPeerOrigins: ["https://good-leader.example.test:9080"],
    });
    const health = await client.locate();
    assert.equal(health.activationId, "c:r:1");
    assert.deepEqual(visited, [
      "https://seed.example.test/health",
      "https://good-leader.example.test:9080/health",
    ]);

    // 1b. Untrusted peer origin is never contacted and never receives Bearer token
    const leakedAuthTargets: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("untrusted.example.test") && (init?.headers as Record<string, string>)?.Authorization) {
        leakedAuthTargets.push(url);
      }
      if (url === "https://seed.example.test/health") {
        return new Response(
          JSON.stringify({
            executable: false,
            leaderHostUrl: "https://untrusted.example.test:9080",
            peerHostUrls: ["https://untrusted.example.test:9081"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;
    const strictClient = new WebBrainClient({ baseUrl: "https://seed.example.test", token: "secret-tok" });
    await assert.rejects(() => strictClient.locate(), /unavailable/);
    assert.deepEqual(leakedAuthTargets, []);

    // 2. Peer flooding capped at 16 visited peers even when all peers are in allowedPeerOrigins
    const dosVisited: string[] = [];
    const flood = Array.from({ length: 80 }, (_, i) => `http://peer-${i}.example.test:9080`);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      dosVisited.push(url);
      return new Response(JSON.stringify({ executable: false, peerHostUrls: flood }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const dosClient = new WebBrainClient({
      baseUrl: "http://seed.example.test:9080",
      token: "tok",
      allowedPeerOrigins: flood,
    });
    await assert.rejects(() => dosClient.locate(), /unavailable/);
    assert.equal(dosVisited.length, 16);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Real HTTP 302 redirect is rejected without forwarding Bearer token
  let targetHits = 0;
  const target = createServer((_req, res) => {
    targetHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ executable: true, activationId: "stolen" }));
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetPort = (target.address() as any).port;

  const redirector = createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}${req.url ?? "/"}` });
    res.end();
  });
  redirector.listen(0, "127.0.0.1");
  await once(redirector, "listening");
  const redirectorUrl = `http://127.0.0.1:${(redirector.address() as any).port}`;

  try {
    const client = new WebBrainClient({ baseUrl: redirectorUrl, token: "secret-bearer" });
    await assert.rejects(() => client.locate(), /unavailable/);
    assert.equal(targetHits, 0);
  } finally {
    redirector.closeAllConnections();
    target.closeAllConnections();
    await new Promise<void>((r) => redirector.close(() => r()));
    await new Promise<void>((r) => target.close(() => r()));
  }
});

test("WebBrainClient.subscribeSession applies exponential backoff on transient failures", async () => {
  const timestamps: number[] = [];
  const server = createServer((_req, res) => {
    timestamps.push(Date.now());
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unavailable" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const client = new WebBrainClient({ baseUrl: url });
    await new Promise<void>((resolve) => {
      let offlines = 0;
      const stop = client.subscribeSession("s1", {
        onStatus: (status) => {
          if (status === "offline") {
            offlines++;
            if (offlines >= 3) {
              stop();
              resolve();
            }
          }
        },
        onEvent: () => {},
      });
    });
    assert.ok(timestamps.length >= 3);
    const gap1 = timestamps[1] - timestamps[0];
    const gap2 = timestamps[2] - timestamps[1];
    assert.ok(gap1 >= 200, `expected first backoff >= 200ms, got ${gap1}ms`);
    assert.ok(gap2 >= 400, `expected second doubled backoff >= 400ms, got ${gap2}ms`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("WebBrainClient.subscribeSession parses SSE data frames, resets backoff, and reconnects on activationId change", async () => {
  let activationId = "c:r:1";
  let sseAttempts = 0;
  let sseConnections = 0;
  let healthCallsAfterFirstSse = 0;
  let activationChangedAt = 0;
  let secondSseConnectedAt = 0;
  const openStreams: Array<import("node:http").ServerResponse> = [];
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      if (sseConnections >= 1) {
        healthCallsAfterFirstSse++;
        if (healthCallsAfterFirstSse === 1) {
          activationId = "c:r:2";
          activationChangedAt = Date.now();
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ executable: true, activationId }));
      return;
    }
    if (req.url?.startsWith("/sessions/s1/events")) {
      sseAttempts++;
      // Fail first 3 SSE attempts so backoffMs escalates: 250 -> 500 -> 1000 -> 2000ms.
      if (sseAttempts <= 3) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "transient sse failure" }));
        return;
      }
      sseConnections++;
      if (sseConnections === 2) secondSseConnectedAt = Date.now();
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      openStreams.push(res);
      res.write(`data: ${JSON.stringify({ type: "STATE_SNAPSHOT", conn: sseConnections, activationId })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const client = new WebBrainClient({ baseUrl: url });
    const received: any[] = [];
    const statuses: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        stop();
        reject(new Error(`timed out waiting for SSE reconnect (received=${JSON.stringify(received)})`));
      }, 10_000);
      const stop = client.subscribeSession("s1", {
        onStatus: (status) => { statuses.push(status); },
        onEvent: (event) => {
          received.push(event);
          if (received.length >= 2) {
            clearTimeout(timeout);
            stop();
            resolve();
          }
        },
      });
    });
    assert.equal(received[0].conn, 1);
    assert.equal(received[0].activationId, "c:r:1");
    assert.equal(received[1].conn, 2);
    assert.equal(received[1].activationId, "c:r:2");
    assert.ok(statuses.includes("connected"));
    const reconnectDelayMs = secondSseConnectedAt - activationChangedAt;
    assert.ok(
      reconnectDelayMs >= 150 && reconnectDelayMs < 900,
      `expected backoff reset (~250ms, well under escalated 2000ms), got ${reconnectDelayMs}ms`,
    );
  } finally {
    for (const s of openStreams) s.end();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("WebBrainClient.subscribeSession health monitor tolerates 2 transient failures, resets on healthy poll or SSE frame, and aborts on 3rd failure, non-JSON 503, or activationId change", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;

  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };

  const encoder = new TextEncoder();

  async function runScenario(
    fn: (ctx: {
      setHealthResponder: (responder: () => Promise<Response>) => void;
      triggerHealthPoll: () => Promise<void>;
      pushSseFrame: (event: unknown) => Promise<void>;
      getCurrentSignal: () => AbortSignal | undefined;
      getEvents: () => any[];
    }) => Promise<void>,
  ) {
    let fakeTimerId = 900000;
    const monitorCallbacks = new Map<number, () => void>();
    let currentMonitorId: number | undefined;
    let currentController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let currentSignal: AbortSignal | undefined;
    let sseOpenCount = 0;
    const events: any[] = [];

    let healthResponder: () => Promise<Response> = async () =>
      new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    globalThis.setInterval = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      if (ms === 1500) {
        const id = ++fakeTimerId;
        monitorCallbacks.set(id, () => cb(...args));
        currentMonitorId = id;
        return id as unknown as ReturnType<typeof globalThis.setInterval>;
      }
      return originalSetInterval(cb, ms, ...args);
    }) as typeof globalThis.setInterval;

    globalThis.clearInterval = ((id: ReturnType<typeof globalThis.setInterval>) => {
      const numId = id as unknown as number;
      if (monitorCallbacks.has(numId)) {
        monitorCallbacks.delete(numId);
        if (currentMonitorId === numId) currentMonitorId = undefined;
        return;
      }
      originalClearInterval(id);
    }) as typeof globalThis.clearInterval;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        if (sseOpenCount === 0) {
          return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return healthResponder();
      }
      if (url.includes("/sessions/s1/events")) {
        sseOpenCount++;
        currentSignal = init?.signal ?? undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            currentController = controller;
            init?.signal?.addEventListener(
              "abort",
              () => {
                try {
                  controller.error(new DOMException("Aborted", "AbortError"));
                } catch {
                  // Stream already closed
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080" });
    const stop = client.subscribeSession("s1", {
      onStatus: () => {},
      onEvent: (ev) => events.push(ev),
    });

    try {
      await flush();
      assert.ok(currentMonitorId !== undefined, "expected health monitor to be registered");
      assert.ok(currentSignal && !currentSignal.aborted, "expected live SSE stream");

      await fn({
        setHealthResponder: (r) => {
          healthResponder = r;
        },
        triggerHealthPoll: async () => {
          const cb = currentMonitorId !== undefined ? monitorCallbacks.get(currentMonitorId) : undefined;
          assert.ok(cb, "expected active health monitor callback");
          cb();
          await flush();
        },
        pushSseFrame: async (event: unknown) => {
          assert.ok(currentController, "expected active SSE stream controller");
          currentController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          await flush();
        },
        getCurrentSignal: () => currentSignal,
        getEvents: () => events,
      });
    } finally {
      stop();
      await flush();
      globalThis.fetch = originalFetch;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  }

  // 1. Survives 2 transient rejections -> healthy poll resets counter -> survives 2 more -> SSE frame resets counter -> aborts on 3rd consecutive failure
  await runScenario(async ({ setHealthResponder, triggerHealthPoll, pushSseFrame, getCurrentSignal, getEvents }) => {
    setHealthResponder(() => Promise.reject(new Error("timeout")));
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false, "1st transient failure must not abort SSE");
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false, "2nd transient failure must not abort SSE");

    // Healthy poll resets consecutiveHealthFailures to 0
    setHealthResponder(async () =>
      new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false);

    // 2 more failures (1 rejection + 1 transient HTTP 502) still do not abort
    setHealthResponder(() => Promise.reject(new Error("network blip")));
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false);
    setHealthResponder(async () => new Response("Bad Gateway", { status: 502 }));
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false, "2nd failure after healthy reset must not abort SSE");

    // Valid SSE frame resets consecutiveHealthFailures to 0
    await pushSseFrame({ type: "RUN_STARTED", activationId: "act-1" });
    assert.equal(getEvents().length, 1);

    // 2 more failures after SSE frame still survive, 3rd aborts
    setHealthResponder(() => Promise.reject(new Error("timeout 1")));
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false, "1st failure after SSE frame must not abort");
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, false, "2nd failure after SSE frame must not abort");
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, true, "3rd consecutive failure must abort SSE");
  });

  // 2. Non-JSON 503 aborts immediately on the first poll (before r.json())
  await runScenario(async ({ setHealthResponder, triggerHealthPoll, getCurrentSignal }) => {
    setHealthResponder(async () =>
      new Response("<html><body>503 Service Unavailable</body></html>", {
        status: 503,
        headers: { "content-type": "text/html" },
      }),
    );
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, true, "non-JSON 503 must abort SSE immediately");
  });

  // 3. activationId change aborts immediately on the first poll
  await runScenario(async ({ setHealthResponder, triggerHealthPoll, getCurrentSignal }) => {
    setHealthResponder(async () =>
      new Response(JSON.stringify({ executable: true, activationId: "act-2" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await triggerHealthPoll();
    assert.equal(getCurrentSignal()?.aborted, true, "activationId change must abort SSE immediately");
  });
});

test("WebBrainClient.locate throws WebBrainAuthError on 401/403 unless another peer succeeds", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const status of [401, 403]) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const client = new WebBrainClient({ baseUrl: "https://brain.example.test", token: "bad-tok" });
      await assert.rejects(
        () => client.locate(),
        (err: unknown) => err instanceof WebBrainAuthError && err.status === status,
      );
    }

    // Seed discovery + failover: if primary returns 401 but remembered peer succeeds, locate() resolves;
    // if remembered peer returns 503 while primary returns 401, locate() surfaces WebBrainAuthError(401).
    let phase: "discover" | "failover-ok" | "failover-fail" = "discover";
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://peer-1.example.test/health") {
        if (phase === "discover") {
          return new Response(
            JSON.stringify({
              executable: true,
              activationId: "c:r:1",
              peerHostUrls: ["https://peer-2.example.test"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unauthorized", { status: 401 });
      }
      if (url === "https://peer-2.example.test/health") {
        if (phase === "failover-ok") {
          return new Response(JSON.stringify({ executable: true, activationId: "c:r:2" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Unavailable", { status: 503 });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const client = new WebBrainClient({
      baseUrl: "https://peer-1.example.test",
      token: "tok",
      allowedPeerOrigins: ["https://peer-2.example.test"],
    });
    assert.equal((await client.locate()).activationId, "c:r:1");

    phase = "failover-ok";
    assert.equal((await client.locate()).activationId, "c:r:2");

    phase = "failover-fail";
    await assert.rejects(
      () => client.locate(),
      (err: unknown) => err instanceof WebBrainAuthError && err.status === 401,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WebBrainClient.subscribeSession stops reconnecting on 401/403 from locate() or /events and retries transient errors", async () => {
  async function runHttpCase(opts: {
    healthHandler: (call: number, res: import("node:http").ServerResponse) => void;
    eventsHandler: (call: number, res: import("node:http").ServerResponse) => void;
  }) {
    let healthCalls = 0;
    let eventsCalls = 0;
    const openStreams: Array<import("node:http").ServerResponse> = [];
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        healthCalls++;
        opts.healthHandler(healthCalls, res);
        return;
      }
      if (req.url?.startsWith("/sessions/s1/events")) {
        eventsCalls++;
        if (req.method === "GET") {
          openStreams.push(res);
        }
        opts.eventsHandler(eventsCalls, res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;

    const client = new WebBrainClient({ baseUrl: url, token: "tok" });
    const statuses: ConnStatus[] = [];
    const authErrors: WebBrainAuthError[] = [];
    const events: any[] = [];
    let stop: (() => void) | undefined;
    try {
      const terminal = new Promise<ConnStatus>((resolve) => {
        stop = client.subscribeSession("s1", {
          onStatus: (status) => {
            statuses.push(status);
            if (status === "offline" || status === "unauthorized") resolve(status);
          },
          onAuthError: (err) => {
            authErrors.push(err);
          },
          onEvent: (ev) => events.push(ev),
        });
      });
      return {
        waitTerminal: () => terminal,
        getCounts: () => ({
          healthCalls,
          eventsCalls,
          statuses: [...statuses],
          authErrors: [...authErrors],
          events: [...events],
        }),
        stop: () => stop?.(),
        close: async () => {
          stop?.();
          for (const s of openStreams) s.end();
          server.closeAllConnections();
          await new Promise<void>((r) => server.close(() => r()));
        },
      };
    } catch (err) {
      stop?.();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      throw err;
    }
  }

  for (const authStatus of [401, 403]) {
    // 1. Auth error on /events stops immediately after 1 attempt
    const eventsCase = await runHttpCase({
      healthHandler: (_call, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ executable: true, activationId: "act-1" }));
      },
      eventsHandler: (_call, res) => {
        res.writeHead(authStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "auth denied" }));
      },
    });
    try {
      const terminalStatus = await eventsCase.waitTerminal();
      await new Promise((r) => setTimeout(r, 350));
      const snap = eventsCase.getCounts();
      assert.equal(terminalStatus, "unauthorized");
      assert.equal(snap.eventsCalls, 1, `/events ${authStatus} must not reconnect`);
      assert.deepEqual(snap.statuses, ["reconnecting", "unauthorized"]);
      assert.equal(snap.authErrors.length, 1);
      assert.ok(snap.authErrors[0] instanceof WebBrainAuthError);
      assert.equal(snap.authErrors[0].status, authStatus);
    } finally {
      await eventsCase.close();
    }

    // 2. Auth error on locate() (/health) stops immediately after 1 attempt
    const locateCase = await runHttpCase({
      healthHandler: (_call, res) => {
        res.writeHead(authStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "auth denied" }));
      },
      eventsHandler: (_call, res) => {
        res.writeHead(500);
        res.end();
      },
    });
    try {
      const terminalStatus = await locateCase.waitTerminal();
      await new Promise((r) => setTimeout(r, 350));
      const snap = locateCase.getCounts();
      assert.equal(terminalStatus, "unauthorized");
      assert.equal(snap.healthCalls, 1, `locate() ${authStatus} must not reconnect`);
      assert.equal(snap.eventsCalls, 0);
      assert.deepEqual(snap.statuses, ["reconnecting", "unauthorized"]);
      assert.equal(snap.authErrors.length, 1);
      assert.ok(snap.authErrors[0] instanceof WebBrainAuthError);
      assert.equal(snap.authErrors[0].status, authStatus);
    } finally {
      await locateCase.close();
    }
  }

  // 3. Contrast: transient 503 on locate() and /events still retries and recovers
  const transientCase = await runHttpCase({
    healthHandler: (call, res) => {
      if (call === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "booting" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ executable: true, activationId: "act-1" }));
    },
    eventsHandler: (call, res) => {
      if (call === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "reloading" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "STATE_SNAPSHOT" })}\n\n`);
    },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for transient recovery")), 5000);
      const timer = setInterval(() => {
        const snap = transientCase.getCounts();
        if (snap.events.length >= 1 && snap.statuses.includes("connected")) {
          clearInterval(timer);
          clearTimeout(deadline);
          resolve();
        }
      }, 25);
    });
    const snap = transientCase.getCounts();
    assert.ok(snap.healthCalls >= 2);
    assert.ok(snap.eventsCalls >= 2);
    assert.equal(snap.authErrors.length, 0);
    assert.ok(!snap.statuses.includes("unauthorized"));
    assert.ok(snap.statuses.includes("offline"));
  } finally {
    await transientCase.close();
  }
});

test("WebBrainClient.subscribeSession stops reconnecting on 401/403 from /health monitor", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;

  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };

  async function runMonitorAuthCase(opts: { status: 401 | 403; closeStreamCleanly: boolean }) {
    let fakeTimerId = 950000;
    const monitorCallbacks = new Map<number, () => void>();
    let currentMonitorId: number | undefined;
    let currentController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let sseOpenCount = 0;
    let locateHealthCount = 0;
    const statuses: ConnStatus[] = [];
    const authErrors: WebBrainAuthError[] = [];

    globalThis.setInterval = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      if (ms === 1500) {
        const id = ++fakeTimerId;
        monitorCallbacks.set(id, () => cb(...args));
        currentMonitorId = id;
        return id as unknown as ReturnType<typeof globalThis.setInterval>;
      }
      return originalSetInterval(cb, ms, ...args);
    }) as typeof globalThis.setInterval;

    globalThis.clearInterval = ((id: ReturnType<typeof globalThis.setInterval>) => {
      const numId = id as unknown as number;
      if (monitorCallbacks.has(numId)) {
        monitorCallbacks.delete(numId);
        if (currentMonitorId === numId) currentMonitorId = undefined;
        return;
      }
      originalClearInterval(id);
    }) as typeof globalThis.clearInterval;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        if (sseOpenCount === 0) {
          locateHealthCount++;
          return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "forbidden" }), {
          status: opts.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/sessions/s1/events")) {
        sseOpenCount++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            currentController = controller;
            init?.signal?.addEventListener(
              "abort",
              () => {
                try {
                  if (opts.closeStreamCleanly) {
                    controller.close();
                  } else {
                    controller.error(new DOMException("Aborted", "AbortError"));
                  }
                } catch {
                  // Stream already closed
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "tok" });
    const stop = client.subscribeSession("s1", {
      onStatus: (status) => statuses.push(status),
      onAuthError: (err) => authErrors.push(err),
      onEvent: () => {},
    });

    try {
      await flush();
      assert.equal(sseOpenCount, 1);
      assert.ok(currentController);
      const cb = currentMonitorId !== undefined ? monitorCallbacks.get(currentMonitorId) : undefined;
      assert.ok(cb, "expected active health monitor callback");
      cb();
      await flush();
      // Wait past initial 250ms SSE backoff to confirm no reconnect happens.
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(sseOpenCount, 1, `monitor ${opts.status} must not reopen SSE`);
      assert.equal(locateHealthCount, 1, `monitor ${opts.status} must not re-run locate()`);
      assert.deepEqual(statuses, ["reconnecting", "connected", "unauthorized"]);
      assert.equal(authErrors.length, 1);
      assert.ok(authErrors[0] instanceof WebBrainAuthError);
      assert.equal(authErrors[0].status, opts.status);
    } finally {
      stop();
      await flush();
      globalThis.fetch = originalFetch;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  }

  await runMonitorAuthCase({ status: 401, closeStreamCleanly: false });
  await runMonitorAuthCase({ status: 403, closeStreamCleanly: true });
});

test("WebBrainClient jsonRequest throws WebBrainAuthError on 401/403 after locate() succeeds", async () => {
  let apiStatus = 401;
  let apiBody = JSON.stringify({ error: "token expired" });
  const server = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ executable: true, activationId: "act-1" }));
      return;
    }
    res.writeHead(apiStatus, { "content-type": "application/json" });
    res.end(apiBody);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const client = new WebBrainClient({ baseUrl: url, token: "bad-tok" });

    apiStatus = 401;
    apiBody = JSON.stringify({ error: "token expired" });
    await assert.rejects(
      () => client.listSessions(),
      (err: unknown) => err instanceof WebBrainAuthError && err.status === 401 && err.message === "token expired",
    );

    apiStatus = 403;
    apiBody = "Forbidden";
    await assert.rejects(
      () => client.createSession({}),
      (err: unknown) =>
        err instanceof WebBrainAuthError &&
        err.status === 403 &&
        err.message === "Brain authentication failed (HTTP 403)",
    );

    apiStatus = 500;
    apiBody = JSON.stringify({ error: "internal failure" });
    await assert.rejects(
      () => client.configureSession("s1", { thinkingLevel: "high" }),
      (err: unknown) =>
        err instanceof Error && !(err instanceof WebBrainAuthError) && err.message === "internal failure",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("WebBrainAuthError preserves code and server message across locate, jsonRequest, /events, and /health monitor with non-JSON 403 fallback", async () => {
  // 1. Direct constructor fallback when message is omitted or empty
  const omittedMsg = new WebBrainAuthError(403, undefined, "forbidden_origin");
  assert.equal(omittedMsg.status, 403);
  assert.equal(omittedMsg.code, "forbidden_origin");
  assert.equal(omittedMsg.message, "Brain authentication failed (HTTP 403)");

  const emptyMsg = new WebBrainAuthError(403, "   ", "forbidden_host");
  assert.equal(emptyMsg.status, 403);
  assert.equal(emptyMsg.code, "forbidden_host");
  assert.equal(emptyMsg.message, "Brain authentication failed (HTTP 403)");

  const cases = [
    {
      label: "forbidden_origin JSON",
      status: 403 as const,
      contentType: "application/json",
      body: JSON.stringify({ error: "forbidden_origin", message: "Origin header is not allowed" }),
      expectedCode: "forbidden_origin",
      expectedMessage: "Origin header is not allowed",
    },
    {
      label: "forbidden_host JSON",
      status: 403 as const,
      contentType: "application/json",
      body: JSON.stringify({
        error: "forbidden_host",
        message: "Host header is not allowed for loopback listener",
      }),
      expectedCode: "forbidden_host",
      expectedMessage: "Host header is not allowed for loopback listener",
    },
    {
      label: "non-JSON 403 fallback",
      status: 403 as const,
      contentType: "text/plain",
      body: "Forbidden",
      expectedCode: undefined,
      expectedMessage: "Brain authentication failed (HTTP 403)",
    },
    {
      label: "empty 403 fallback",
      status: 403 as const,
      contentType: "application/json",
      body: "",
      expectedCode: undefined,
      expectedMessage: "Brain authentication failed (HTTP 403)",
    },
    {
      label: "401 unauthorized JSON without message field",
      status: 401 as const,
      contentType: "application/json",
      body: JSON.stringify({ error: "unauthorized" }),
      expectedCode: "unauthorized",
      expectedMessage: "unauthorized",
    },
  ];

  // 2. locate() & jsonRequest() & subscribeSession(/events) over real HTTP server
  let mode: "health" | "api" | "events" = "health";
  let currentCase = cases[0];
  const openStreams: Array<import("node:http").ServerResponse> = [];

  const server = createServer((req, res) => {
    if (req.url === "/health") {
      if (mode === "health") {
        res.writeHead(currentCase.status, { "content-type": currentCase.contentType });
        res.end(currentCase.body);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ executable: true, activationId: "act-1" }));
      return;
    }
    if (req.url?.startsWith("/sessions/s1/events")) {
      if (mode === "events") {
        res.writeHead(currentCase.status, { "content-type": currentCase.contentType });
        res.end(currentCase.body);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      openStreams.push(res);
      res.write(`data: ${JSON.stringify({ type: "STATE_SNAPSHOT" })}\n\n`);
      return;
    }
    if (mode === "api") {
      res.writeHead(currentCase.status, { "content-type": currentCase.contentType });
      res.end(currentCase.body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const client = new WebBrainClient({ baseUrl: url, token: "tok" });
    const matchesCase = (err: unknown, c: (typeof cases)[number]) =>
      err instanceof WebBrainAuthError &&
      err.status === c.status &&
      err.code === c.expectedCode &&
      err.message === c.expectedMessage;

    for (const c of cases) {
      currentCase = c;

      mode = "health";
      await assert.rejects(() => client.locate(), (err: unknown) => matchesCase(err, c), `locate: ${c.label}`);

      mode = "api";
      await assert.rejects(() => client.listSessions(), (err: unknown) => matchesCase(err, c), `jsonRequest: ${c.label}`);

      mode = "events";
      const statuses: ConnStatus[] = [];
      const authErrors: WebBrainAuthError[] = [];
      let stop: (() => void) | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error(`/events timed out for ${c.label}`)), 3000);
          stop = client.subscribeSession("s1", {
            onStatus: (status) => {
              statuses.push(status);
              if (status === "unauthorized") {
                queueMicrotask(() => {
                  clearTimeout(timeout);
                  resolve();
                });
              }
            },
            onAuthError: (err) => authErrors.push(err),
            onEvent: () => {},
          });
        });
        assert.deepEqual(statuses, ["reconnecting", "unauthorized"], `/events statuses: ${c.label}`);
        assert.equal(authErrors.length, 1, `/events authErrors length: ${c.label}`);
        assert.ok(matchesCase(authErrors[0], c), `/events error match: ${c.label}`);
      } finally {
        stop?.();
      }
    }
  } finally {
    for (const s of openStreams) s.end();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }

  // 3. /health monitor inside subscribeSession()
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };

  for (const c of cases) {
    let fakeTimerId = 980000;
    const monitorCallbacks = new Map<number, () => void>();
    let currentMonitorId: number | undefined;
    let sseOpenCount = 0;
    const statuses: ConnStatus[] = [];
    const authErrors: WebBrainAuthError[] = [];

    globalThis.setInterval = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      if (ms === 1500) {
        const id = ++fakeTimerId;
        monitorCallbacks.set(id, () => cb(...args));
        currentMonitorId = id;
        return id as unknown as ReturnType<typeof globalThis.setInterval>;
      }
      return originalSetInterval(cb, ms, ...args);
    }) as typeof globalThis.setInterval;

    globalThis.clearInterval = ((id: ReturnType<typeof globalThis.setInterval>) => {
      const numId = id as unknown as number;
      if (monitorCallbacks.has(numId)) {
        monitorCallbacks.delete(numId);
        if (currentMonitorId === numId) currentMonitorId = undefined;
        return;
      }
      originalClearInterval(id);
    }) as typeof globalThis.clearInterval;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (reqUrl.endsWith("/health")) {
        if (sseOpenCount === 0) {
          return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(c.body, {
          status: c.status,
          headers: { "content-type": c.contentType },
        });
      }
      if (reqUrl.includes("/sessions/s1/events")) {
        sseOpenCount++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => {
                try {
                  controller.error(new DOMException("Aborted", "AbortError"));
                } catch {
                  // Stream already closed
                }
              },
              { once: true },
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected fetch to ${reqUrl}`);
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "tok" });
    const stop = client.subscribeSession("s1", {
      onStatus: (status) => statuses.push(status),
      onAuthError: (err) => authErrors.push(err),
      onEvent: () => {},
    });

    try {
      await flush();
      const cb = currentMonitorId !== undefined ? monitorCallbacks.get(currentMonitorId) : undefined;
      assert.ok(cb, `expected active health monitor for ${c.label}`);
      cb();
      await flush();
      assert.deepEqual(statuses, ["reconnecting", "connected", "unauthorized"], `monitor statuses: ${c.label}`);
      assert.equal(authErrors.length, 1, `monitor authErrors length: ${c.label}`);
      assert.ok(authErrors[0] instanceof WebBrainAuthError);
      assert.equal(authErrors[0].status, c.status, `monitor status: ${c.label}`);
      assert.equal(authErrors[0].code, c.expectedCode, `monitor code: ${c.label}`);
      assert.equal(authErrors[0].message, c.expectedMessage, `monitor message: ${c.label}`);
    } finally {
      stop();
      await flush();
      globalThis.fetch = originalFetch;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  }
});

test("WebBrainClient.locate distinguishes cross-origin CORS TypeError from same-origin relative /api unavailability", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as any).window;
  (globalThis as any).window = { location: { origin: "http://localhost:5173" } };
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  try {
    const sameOriginClient = new WebBrainClient({ baseUrl: "/api" });
    await assert.rejects(() => sameOriginClient.locate(), /^Error: Brain leader is unavailable or recovering$/);

    const crossOriginClient = new WebBrainClient({ baseUrl: "http://10.0.0.5:7788" });
    await assert.rejects(() => crossOriginClient.locate(), /blocked by browser CORS policy/);

    // Also verify jsonRequest (e.g. listSessions after locate succeeded) wraps cross-origin TypeError into structured WebBrainConnectError
    let callIdx = 0;
    globalThis.fetch = (async () => {
      callIdx++;
      if (callIdx === 1) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), { status: 200 });
      }
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    await assert.rejects(
      () => crossOriginClient.listSessions(),
      (err: any) => err?.needsSettings === true && /blocked by browser CORS policy/.test(String(err?.message)),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
});

test("WebBrainClient exposes Provider routes with caller cancellation and acknowledgments", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body?: any; signal?: AbortSignal }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body, signal: init?.signal ?? undefined });
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ executable: true, activationId: "test-activation" }), { status: 200 });
    }
    if (url.endsWith("/providers")) {
      return new Response(JSON.stringify({ credentialMode: "local-file", writable: true, providers: [] }), { status: 200 });
    }
    if (url.endsWith("/providers/set") || url.endsWith("/providers/delete")) {
      return new Response(JSON.stringify({
        provider: {
          providerId: body.providerId,
          credentialType: body.confirmed ? null : "api_key",
          configured: !body.confirmed,
          writable: true,
          modelCount: 1,
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  try {
    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "fake-token" });
    const controller = new AbortController();
    const listing = await client.fetchProviders(controller.signal);
    assert.equal(listing.credentialMode, "local-file");
    assert.deepEqual(listing.providers, []);

    const saved = await client.setProviderApiKey("openai", "fake-api-key", controller.signal);
    assert.equal(saved.configured, true);
    const deleted = await client.deleteProviderCredential("openai", true, controller.signal);
    assert.equal(deleted.configured, false);

    assert.deepEqual(requests.filter((request) => request.url.includes("/providers/")).map(({ url, method, body }) => ({
      path: new URL(url).pathname,
      method,
      body,
    })), [
      { path: "/providers/set", method: "POST", body: { providerId: "openai", apiKey: "fake-api-key" } },
      { path: "/providers/delete", method: "POST", body: { providerId: "openai", confirmed: true } },
    ]);
    assert.ok(requests.some((request) => request.url.endsWith("/providers") && request.signal !== undefined));

    const aborted = new AbortController();
    aborted.abort();
    const beforeAbortedRequest = requests.length;
    await assert.rejects(() => client.fetchProviders(aborted.signal), { name: "AbortError" });
    assert.equal(requests.length, beforeAbortedRequest);

    // Aborting while /health is in-flight must propagate AbortError instead of WebBrainConnectError
    const inFlightAbort = new AbortController();
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        }, { once: true });
      })) as typeof fetch;
    const pending = client.fetchProviders(inFlightAbort.signal);
    inFlightAbort.abort();
    await assert.rejects(() => pending, { name: "AbortError" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WebBrainClient.deleteSession sends bodyless DELETE and configureSession supports title", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: init?.body,
    });
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ executable: true, activationId: "act-del" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/sessions/s%2F1") && init?.method === "DELETE") {
      return new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/sessions/s1/config") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body ?? "{}"));
      return new Response(JSON.stringify(parsed.title === null ? {} : { title: parsed.title }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  }) as typeof fetch;

  try {
    const client = new WebBrainClient({ baseUrl: "http://127.0.0.1:9080", token: "tok" });
    const delRes = await client.deleteSession("s/1");
    assert.deepEqual(delRes, { deleted: true });

    const delReq = requests.find((r) => r.method === "DELETE");
    assert.ok(delReq);
    assert.equal(new URL(delReq.url).pathname, "/sessions/s%2F1");
    assert.equal(delReq.body, undefined);
    assert.equal(delReq.headers.has("content-type"), false);

    const renamed = await client.configureSession("s1", { title: "My Session" });
    assert.deepEqual(renamed, { title: "My Session" });

    const cleared = await client.configureSession("s1", { title: null });
    assert.deepEqual(cleared, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WebBrainClient.upgradeNodes posts to /nodes/upgrade and treats 403 managed_local_resource_unsupported as WebBrainHttpError (not auth lockout)", async () => {
  const originalFetch = globalThis.fetch;
  let mode: "ok" | "local_disabled" | "forbidden_origin" = "ok";
  const seenRequests: Array<{ url: string; method?: string; body?: string }> = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ executable: true, activationId: "act-up" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/nodes/upgrade")) {
      seenRequests.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      if (mode === "local_disabled") {
        return new Response(
          JSON.stringify({
            error: "managed_local_resource_unsupported",
            message: "Local host resources (node_update / /nodes/upgrade) are not enabled on this host.",
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      if (mode === "forbidden_origin") {
        return new Response(JSON.stringify({ error: "forbidden_origin", message: "Origin blocked" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          dryRun: false,
          summary: { total: 1, upgraded: 1, upToDate: 0, skipped: 0, failed: 0 },
          results: [{ node: "test-node", status: "upgraded", previousVersion: "0.4.0-old", version: "0.4.1" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  }) as typeof fetch;

  try {
    const client = new WebBrainClient({ baseUrl: "http://127.0.0.1:9080", token: "tok" });
    const okRes = await client.upgradeNodes({ nodes: ["test-node"] });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.summary.upgraded, 1);
    assert.equal(seenRequests[0].method, "POST");
    assert.deepEqual(JSON.parse(seenRequests[0].body ?? "{}"), { nodes: ["test-node"] });

    mode = "local_disabled";
    await assert.rejects(
      () => client.upgradeNodes({ nodes: ["test-node"] }),
      (err: unknown) =>
        err instanceof WebBrainHttpError &&
        !(err instanceof WebBrainAuthError) &&
        err.status === 403 &&
        err.code === "managed_local_resource_unsupported",
    );

    mode = "forbidden_origin";
    await assert.rejects(
      () => client.upgradeNodes({ nodes: ["test-node"] }),
      (err: unknown) => err instanceof WebBrainAuthError && err.status === 403 && err.code === "forbidden_origin",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WebBrainClient.setDefaultModel posts to /models/default and enforces strict acknowledgment validation", async () => {
  const originalFetch = globalThis.fetch;
  let responder: (body: string | undefined) => Response = () =>
    new Response(JSON.stringify({ defaultModel: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const seen: Array<{ method?: string; body?: string }> = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ executable: true, activationId: "act-dm" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/models/default")) {
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      seen.push({ method: init?.method, body: bodyStr });
      return responder(bodyStr);
    }
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  }) as typeof fetch;

  try {
    const client = new WebBrainClient({ baseUrl: "http://127.0.0.1:9080", token: "tok" });

    // Valid non-null acknowledgment (trimmed provider/id match)
    responder = () =>
      new Response(
        JSON.stringify({
          defaultModel: { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const saved = await client.setDefaultModel({ provider: " anthropic ", id: " claude-sonnet-4 " });
    assert.deepEqual(saved, { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" });
    assert.equal(seen[0].method, "POST");
    assert.deepEqual(JSON.parse(seen[0].body ?? "{}"), {
      modelRef: { provider: " anthropic ", id: " claude-sonnet-4 " },
    });

    // Valid null reset acknowledgment
    responder = () =>
      new Response(JSON.stringify({ defaultModel: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    assert.equal(await client.setDefaultModel(null), null);

    // Rejects missing defaultModel key, mismatched provider/id, missing name, or non-null ack on null reset
    const badPayloads: Array<{ ref: { provider: string; id: string } | null; body: unknown }> = [
      { ref: null, body: {} },
      { ref: null, body: { defaultModel: { provider: "anthropic", id: "claude-sonnet-4", name: "Claude" } } },
      { ref: { provider: "anthropic", id: "claude-sonnet-4" }, body: {} },
      { ref: { provider: "anthropic", id: "claude-sonnet-4" }, body: { defaultModel: null } },
      {
        ref: { provider: "anthropic", id: "claude-sonnet-4" },
        body: { defaultModel: { provider: "openai", id: "claude-sonnet-4", name: "Wrong Provider" } },
      },
      {
        ref: { provider: "anthropic", id: "claude-sonnet-4" },
        body: { defaultModel: { provider: "anthropic", id: "other", name: "Wrong Id" } },
      },
      {
        ref: { provider: "anthropic", id: "claude-sonnet-4" },
        body: { defaultModel: { provider: "anthropic", id: "claude-sonnet-4" } },
      },
    ];
    for (const tc of badPayloads) {
      responder = () =>
        new Response(JSON.stringify(tc.body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      await assert.rejects(() => client.setDefaultModel(tc.ref), /acknowledgment is missing/i);
    }

    // Auth 401 -> WebBrainAuthError
    responder = () =>
      new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    await assert.rejects(
      () => client.setDefaultModel(null),
      (err: unknown) => err instanceof WebBrainAuthError && err.status === 401,
    );

    // Legacy 404 / 501 -> WebBrainHttpError
    for (const [status, code] of [
      [404, "not_found"],
      [501, "default_model_unsupported"],
    ] as const) {
      responder = () =>
        new Response(JSON.stringify({ error: code }), {
          status,
          headers: { "content-type": "application/json" },
        });
      await assert.rejects(
        () => client.setDefaultModel(null),
        (err: unknown) => err instanceof WebBrainHttpError && err.status === status && err.code === code,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WebBrainClient.subscribeSession cancels stalled SSE reader on activationId change even if fetch ignores AbortSignal", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;

  let fakeTimerId = 980000;
  let monitorCb: (() => void) | undefined;
  let activationId = "act-1";
  let sseConnections = 0;
  let canceledCount = 0;
  const received: any[] = [];

  globalThis.setInterval = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms === 1500) {
      const id = ++fakeTimerId;
      monitorCb = () => cb(...args);
      return id as unknown as ReturnType<typeof globalThis.setInterval>;
    }
    return originalSetInterval(cb, ms, ...args);
  }) as typeof globalThis.setInterval;

  globalThis.clearInterval = ((id: ReturnType<typeof globalThis.setInterval>) => {
    if ((id as unknown as number) >= 980000) {
      monitorCb = undefined;
      return;
    }
    originalClearInterval(id);
  }) as typeof globalThis.clearInterval;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ executable: true, activationId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/sessions/s1/events")) {
      const connNo = ++sseConnections;
      const curAct = activationId;
      // Intentionally ignore init.signal to reproduce undici/WebKit streams that do not wake reader.read() on abort.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ type: "STATE_SNAPSHOT", conn: connNo, activationId: curAct })}\n\n`,
            ),
          );
        },
        cancel() {
          canceledCount += 1;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;

  let stop: (() => void) | undefined;
  try {
    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "tok" });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        stop?.();
        reject(new Error(`timed out waiting for reconnect (received=${JSON.stringify(received)})`));
      }, 3000);
      stop = client.subscribeSession("s1", {
        onStatus: () => {},
        onEvent: (ev) => {
          received.push(ev);
          if (received.length === 1) {
            activationId = "act-2";
            queueMicrotask(() => monitorCb?.());
          } else if (received.length >= 2) {
            clearTimeout(timeout);
            stop?.();
            resolve();
          }
        },
      });
    });

    assert.equal(received[0].activationId, "act-1");
    assert.equal(received[1].activationId, "act-2");
    assert.ok(canceledCount >= 1, "expected reader.cancel() to wake the stalled SSE stream");
  } finally {
    stop?.();
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("WebBrainClient.subscribeSession appends ?watchSessions=1, stops on confirmed 404 unknown session, retries non-unknown 404, and exits cleanly on CUSTOM session_deleted", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (() => 1) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;

  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10));
  };

  try {
    // 1. Confirmed 404 unknown session -> stops reconnecting and fires onSessionNotFound(id, "not_found") once
    const requestedUrls: string[] = [];
    const notFoundCalls: Array<{ id: string; reason: string }> = [];
    const statuses: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "unknown session" }), { status: 404 });
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "tok" });
    const stop1 = client.subscribeSession("s-gone", {
      onStatus: (s) => statuses.push(s),
      onEvent: () => {},
      onSessionNotFound: (id, reason) => notFoundCalls.push({ id, reason }),
    });
    await flush();
    stop1();
    assert.ok(requestedUrls.some((u) => u.endsWith("/sessions/s-gone/events?watchSessions=1")));
    assert.deepEqual(notFoundCalls, [{ id: "s-gone", reason: "not_found" }]);
    assert.equal(statuses.includes("offline"), false);
    assert.equal(requestedUrls.filter((u) => u.includes("/events")).length, 1);

    // 2. Legacy/proxy 404 without "unknown session" error code -> must NOT trigger onSessionNotFound; retries instead
    const legacyNotFound: string[] = [];
    let legacyEventFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), { status: 200 });
      }
      legacyEventFetches += 1;
      return new Response(JSON.stringify({ error: "stage service HTTP 503: leader unavailable" }), { status: 404 });
    }) as typeof fetch;

    const stop2 = client.subscribeSession("s-transient", {
      onStatus: () => {},
      onEvent: () => {},
      onSessionNotFound: (id) => legacyNotFound.push(id),
    });
    await new Promise((r) => setTimeout(r, 400));
    stop2();
    assert.deepEqual(legacyNotFound, []);
    assert.ok(legacyEventFetches >= 2, `expected retry on non-unknown 404, got ${legacyEventFetches}`);

    // 3. CUSTOM session_deleted frame -> skips onEvent, aborts stream, stops reconnect loop, fires onSessionNotFound(id, "deleted") once
    const deletedNotFound: Array<{ id: string; reason: string }> = [];
    const forwardedEvents: any[] = [];
    let deletedEventFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), { status: 200 });
      }
      deletedEventFetches += 1;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "CUSTOM", name: "session_deleted", sessionId: "s-del", value: { sessionId: "s-del" } })}\n\n`,
            ),
          );
          // Keep stream open intentionally to prove reader abort exits nested loops without waiting for server EOF
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const stop3 = client.subscribeSession("s-del", {
      onStatus: () => {},
      onEvent: (ev) => forwardedEvents.push(ev),
      onSessionNotFound: (id, reason) => deletedNotFound.push({ id, reason }),
    });
    await new Promise((r) => setTimeout(r, 400));
    stop3();
    assert.deepEqual(deletedNotFound, [{ id: "s-del", reason: "deleted" }]);
    assert.deepEqual(forwardedEvents, []);
    assert.equal(deletedEventFetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("subscribeGlobalSessions connects to /events?watchSessions=1, handles summary/legacy frames, retries 404/deleted/activation failover, and stops on 401", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const flush = () => new Promise((r) => setTimeout(r, 80));

  try {
    globalThis.setInterval = (() => 0 as any) as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;

    // 1. Streams /events?watchSessions=1, forwards sessions_watch_ready + session_summary_changed + legacy {type:"state"},
    //    and does NOT terminate loop on a stray CUSTOM session_deleted frame (global stream has no single target session)
    const requestedUrls: string[] = [];
    const received: any[] = [];
    const statuses: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-g1" }), { status: 200 });
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "CUSTOM", name: "sessions_watch_ready", sessionId: "", activationId: "act-g1", value: {} })}\n\n` +
                `data: ${JSON.stringify({ type: "CUSTOM", name: "session_deleted", sessionId: "s-other", value: { sessionId: "s-other" } })}\n\n` +
                `data: ${JSON.stringify({ type: "CUSTOM", name: "session_summary_changed", sessionId: "s1", activationId: "act-g1", value: { sessionId: "s1", reason: "created" } })}\n\n` +
                `data: ${JSON.stringify({ type: "state", leadership: {} })}\n\n`,
            ),
          );
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://127.0.0.1:9080", token: "tok" });
    const stop1 = client.subscribeGlobalSessions({
      onStatus: (s) => statuses.push(s),
      onEvent: (ev) => received.push(ev),
    });
    await flush();
    stop1();

    assert.ok(requestedUrls.some((u) => u.endsWith("/events?watchSessions=1")));
    assert.ok(statuses.includes("connected"));
    assert.equal(received.length, 4);
    assert.equal(received[0].name, "sessions_watch_ready");
    assert.equal(received[2].name, "session_summary_changed");
    assert.equal(received[3].type, "state");

    // 2. HTTP 404 with "unknown session" payload must NOT terminate global watch loop (retries and connects on attempt 2)
    let retryEventsCalls = 0;
    const retryEvents: any[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-g1" }), { status: 200 });
      }
      retryEventsCalls += 1;
      if (retryEventsCalls === 1) {
        return new Response(JSON.stringify({ error: "unknown session: foo" }), { status: 404 });
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "CUSTOM", name: "sessions_watch_ready", sessionId: "", activationId: "act-g1", value: {} })}\n\n`,
            ),
          );
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const stop404 = client.subscribeGlobalSessions({
      onStatus: () => {},
      onEvent: (ev) => retryEvents.push(ev),
    });
    await new Promise((r) => setTimeout(r, 450));
    stop404();
    assert.ok(retryEventsCalls >= 2, `expected retry after HTTP 404 in global mode, got ${retryEventsCalls}`);
    assert.equal(retryEvents[0]?.name, "sessions_watch_ready");

    // 3. /health activationId change aborts current global stream and reconnects to the new activation
    const monitorCallbacks: Array<() => void> = [];
    globalThis.setInterval = ((fn: () => void) => {
      monitorCallbacks.push(fn);
      return monitorCallbacks.length as any;
    }) as typeof setInterval;
    let currentActivation = "act-g1";
    const connectedActivations: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: currentActivation }), { status: 200 });
      }
      const act = currentActivation;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "CUSTOM", name: "sessions_watch_ready", sessionId: "", activationId: act, value: {} })}\n\n`,
            ),
          );
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const stopFailover = client.subscribeGlobalSessions({
      onStatus: (s, h) => {
        if (s === "connected" && h?.activationId) connectedActivations.push(h.activationId);
      },
      onEvent: () => {},
    });
    await flush();
    assert.deepEqual(connectedActivations, ["act-g1"]);
    currentActivation = "act-g2";
    monitorCallbacks.at(-1)?.();
    await new Promise((r) => setTimeout(r, 450));
    stopFailover();
    assert.ok(
      connectedActivations.includes("act-g2"),
      `expected reconnect to act-g2 after health activationId change, got ${JSON.stringify(connectedActivations)}`,
    );

    // 4. 401 unauthorized stops reconnect loop immediately and fires onAuthError once
    globalThis.setInterval = (() => 0 as any) as typeof setInterval;
    let authErrors = 0;
    let eventFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-g1" }), { status: 200 });
      }
      eventFetches += 1;
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    }) as typeof fetch;

    const stop2 = client.subscribeGlobalSessions({
      onStatus: () => {},
      onEvent: () => {},
      onAuthError: () => {
        authErrors += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    stop2();
    assert.equal(authErrors, 1);
    assert.equal(eventFetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("WebBrainClient.compactSession posts optional instructions and validates compacted boolean acknowledgment", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method?: string; body?: string }> = [];
  try {
    let responsePayload: unknown = { compacted: true, prunedMessages: 6, removedStages: 12, compactedBeforeIndex: 14 };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ executable: true, activationId: "act-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      requests.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      return new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const client = new WebBrainClient({ baseUrl: "http://brain.local:9080", token: "tok" });
    const res1 = await client.compactSession("sess-1", "  keep nginx config  ");
    assert.equal(res1.compacted, true);
    assert.equal(res1.prunedMessages, 6);
    assert.equal(requests[0]?.url, "http://brain.local:9080/sessions/sess-1/compact");
    assert.equal(requests[0]?.body, JSON.stringify({ instructions: "keep nginx config" }));

    const res2 = await client.compactSession("sess-1", "   ");
    assert.equal(res2.compacted, true);
    assert.equal(requests[1]?.body, "{}");

    responsePayload = { ok: true };
    await assert.rejects(() => client.compactSession("sess-1"), /Compaction acknowledgment is missing/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

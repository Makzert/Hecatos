import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { BrainAuthError, BrainClient, normalizePeerOrigin } from "./client.ts";

test("user admission follows the leader and survives loss of its original seed without replaying POST", async () => {
  const received: string[] = [];
  let leader = 1;
  const urls: string[] = [];
  const peers: Server[] = [];
  try {
    for (let index = 0; index < 2; index++) {
      const server = createServer(async (request, response) => {
        assert.equal(request.headers.authorization, "Bearer client-token");
        response.setHeader("content-type", "application/json");
        if (request.url === "/health") {
          response.end(JSON.stringify({ executable: leader === index, activationId: `c:r:${index}`, leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] }, leaderHostUrl: urls[leader], peerHostUrls: urls })); return;
        }
        assert.equal(leader, index, "user requests must go to the current leader");
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        received.push(input.operationId);
        response.end(JSON.stringify({ accepted: true, operationId: input.operationId }));
      });
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      peers.push(server); urls.push(`http://127.0.0.1:${(server.address() as any).port}`);
    }
    const client = new BrainClient(urls[0], "client-token", urls);
    await client.request("/sessions/s/input", { text: "one", operationId: "input-one" });
    peers[1].closeAllConnections(); await new Promise<void>((resolve) => peers[1].close(() => resolve()));
    leader = 0;
    await client.request("/sessions/s/input", { text: "two", operationId: "input-two" });
    assert.deepEqual(received, ["input-one", "input-two"]);
  } finally {
    for (const peer of peers) { peer.closeAllConnections(); await new Promise<void>((resolve) => peer.close(() => resolve())); }
  }
});

test("CLI subscribes before its snapshot and keeps both messages in one committed batch",async()=>{
 const routes:string[]=[];const server=createServer((request,response)=>{
  routes.push(request.url!);
  if(request.url==="/health"){response.setHeader("content-type","application/json");response.end(JSON.stringify({executable:true,activationId:"c:r:1",leadership:{protocolVersion:2,capabilities:["host-activation-v1"]}}));return;}
  if(request.url==="/events"){
   response.writeHead(200,{"content-type":"text/event-stream"});
   for(const [sequence,id,index] of [[1,"old",10],[2,"a",11],[3,"a",11],[4,"b",11]] as const)response.write(`data: ${JSON.stringify({type:"message_end",sessionId:"s",leadership:"c:r:1",sequence,index,messageId:id,message:{role:"user",content:id}})}\n\n`);
   return;
  }
  assert.equal(request.url,"/sessions/s");response.setHeader("content-type","application/json");response.end(JSON.stringify({index:10,leadership:{activation:{clusterId:"c",replicaId:"r",activationIndex:1}},stages:[{stage:{stageId:"old",historyDelta:{}},receipt:{index:10}}]}));
 });
 server.listen(0,"127.0.0.1");await once(server,"listening");const abort=new AbortController();
 try{
  const client=new BrainClient(`http://127.0.0.1:${(server.address() as any).port}`);const events=[];
  for await(const event of client.events("s",abort.signal)){events.push(event);if(events.length===3){abort.abort();break;}}
  assert.deepEqual(events.map(event=>event.type),["brain_reset","message_end","message_end"]);
  assert.deepEqual(events.slice(1).map(event=>event.message.content),["a","b"]);
  assert.ok(routes.indexOf("/events")<routes.indexOf("/sessions/s"));
 }finally{abort.abort();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test("Fix 10: BrainClient throws BrainAuthError immediately on 401/403 (even non-JSON) in locate, agUiEvents, and events", async () => {
  for (const status of [401, 403]) {
    let hits = 0;
    const server = createServer((request, response) => {
      hits++;
      if (request.url === "/health") {
        response.writeHead(status, { "content-type": "text/plain" });
        response.end("Forbidden plain text");
        return;
      }
      response.writeHead(status, { "content-type": "text/plain" });
      response.end("Denied");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const client = new BrainClient(url, "bad-token");
      await assert.rejects(() => client.locate(), (err: unknown) => err instanceof BrainAuthError && err.status === status);
      assert.equal(hits, 1, "locate must fail immediately without extra retries on auth error");

      const agEvents: any[] = [];
      await assert.rejects(async () => {
        for await (const ev of client.agUiEvents("s1")) agEvents.push(ev);
      }, (err: unknown) => err instanceof BrainAuthError && err.status === status);
      assert.equal(agEvents.length, 0, "agUiEvents must not emit brain_disconnect or retry on auth error");

      const rawEvents: any[] = [];
      await assert.rejects(async () => {
        for await (const ev of client.events("s1")) rawEvents.push(ev);
      }, (err: unknown) => err instanceof BrainAuthError && err.status === status);
      assert.equal(rawEvents.length, 0, "events must not emit brain_disconnect or retry on auth error");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
});

test("Fix 10: BrainClient rethrows BrainAuthError when /events or /sessions/:id/events returns 401/403 after healthy /health", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/health") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ executable: true, activationId: "c:r:1", leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] } }));
      return;
    }
    response.writeHead(403, { "content-type": "text/plain" });
    response.end("Forbidden stream");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const client = new BrainClient(url, "wrong");
    await assert.rejects(async () => {
      for await (const _ev of client.agUiEvents("s1")) { /* empty */ }
    }, (err: unknown) => err instanceof BrainAuthError && err.status === 403);
    await assert.rejects(async () => {
      for await (const _ev of client.events("s1")) { /* empty */ }
    }, (err: unknown) => err instanceof BrainAuthError && err.status === 403);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Fix 10: BrainClient applies exponential backoff on transient stream errors", async () => {
  const timestamps: number[] = [];
  const server = createServer((_request, response) => {
    timestamps.push(Date.now());
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "unavailable" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const abort = new AbortController();
  try {
    const client = new BrainClient(url);
    const disconnects: any[] = [];
    for await (const ev of client.agUiEvents("s1", abort.signal)) {
      disconnects.push(ev);
      if (disconnects.length >= 3) {
        abort.abort();
        break;
      }
    }
    assert.equal(timestamps.length, 3);
    const gap1 = timestamps[1] - timestamps[0];
    const gap2 = timestamps[2] - timestamps[1];
    assert.ok(gap1 >= 200, `expected first backoff >= 200ms, got ${gap1}ms`);
    assert.ok(gap2 >= 400, `expected second doubled backoff >= 400ms, got ${gap2}ms`);
  } finally {
    abort.abort();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("normalizePeerOrigin enforces scheme, rejects HTTPS->HTTP downgrade, credentials, and paths", () => {
  assert.equal(normalizePeerOrigin("https://brain-1.example.com:9080/", true), "https://brain-1.example.com:9080");
  assert.equal(normalizePeerOrigin("http://127.0.0.1:9080", false), "http://127.0.0.1:9080");
  assert.equal(normalizePeerOrigin("http://127.0.0.1:9080/", false), "http://127.0.0.1:9080");
  // HTTPS downgrade rejected
  assert.equal(normalizePeerOrigin("http://brain-2.example.com:9080", true), undefined);
  // Credentials rejected
  assert.equal(normalizePeerOrigin("https://user:pass@brain.example.com:9080", true), undefined);
  assert.equal(normalizePeerOrigin("https://user@brain.example.com:9080", true), undefined);
  assert.equal(normalizePeerOrigin("https://@brain.example.com:9080", true), undefined);
  // Paths, queries, fragments, non-HTTP schemes rejected
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080/api", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080//", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080?x=1", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080?", true), undefined);
  assert.equal(normalizePeerOrigin("https://brain.example.com:9080#frag", true), undefined);
  assert.equal(normalizePeerOrigin("file:///etc/passwd", false), undefined);
  assert.equal(normalizePeerOrigin("not-a-url", false), undefined);
});

test("BrainClient.locate rejects HTTPS->HTTP downgrade, credential/path URLs, and caps fan-out at 16 peers", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. HTTPS seed must never downgrade to http:// or visit credentialed/path peers
    const visitedHttps: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      visitedHttps.push(url);
      if (url === "https://seed.example.test/health") {
        return new Response(
          JSON.stringify({
            executable: false,
            leaderHostUrl: "http://evil-downgrade.example.test:9080",
            peerHostUrls: [
              "http://plain-peer.example.test:9080",
              "https://user:secret@cred-peer.example.test:9080",
              "https://path-peer.example.test:9080/steal",
              "https://query-peer.example.test:9080?a=1",
              "https://good-leader.example.test:9080/",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://good-leader.example.test:9080/health") {
        return new Response(
          JSON.stringify({
            executable: true,
            activationId: "c:r:1",
            leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;

    const httpsClient = new BrainClient("https://seed.example.test", "secret-token", [
      "https://good-leader.example.test:9080",
    ]);
    const health = await httpsClient.locate();
    assert.equal(health.activationId, "c:r:1");
    assert.equal(httpsClient.currentBaseUrl, "https://good-leader.example.test:9080");
    assert.deepEqual(visitedHttps, [
      "https://seed.example.test/health",
      "https://good-leader.example.test:9080/health",
    ]);

    // 1b. H-3 regression: untrusted third-party leaderHostUrl / peerHostUrls MUST NOT receive Bearer token!
    const evilHits: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      evilHits.push(url);
      if (url === "https://seed.example.test/health") {
        return new Response(
          JSON.stringify({
            executable: false,
            leaderHostUrl: "https://attacker.example.test",
            peerHostUrls: ["https://attacker2.example.test:9080"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Bearer token leaked to untrusted origin: ${url}`);
    }) as typeof fetch;
    const strictClient = new BrainClient("https://seed.example.test", "super-secret-token");
    await assert.rejects(() => strictClient.locate(), /Brain leader is unavailable/);
    assert.deepEqual(evilHits, ["https://seed.example.test/health"]);

    // 2. Trusted peer list exceeding 16 entries must be capped at 16 visited peers and 16 seeds
    const visitedDos: string[] = [];
    const floodPeers = Array.from({ length: 100 }, (_, i) => `http://peer-${i}.example.test:9080`);
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      visitedDos.push(url);
      return new Response(
        JSON.stringify({
          executable: false,
          peerHostUrls: floodPeers,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const dosClient = new BrainClient("http://seed-0.example.test:9080", "tok", floodPeers);
    await assert.rejects(() => dosClient.locate(), /Brain leader is unavailable/);
    assert.equal(visitedDos.length, 16, `expected locate() to cap visited peers at 16, got ${visitedDos.length}`);
    assert.ok((dosClient as any).seeds.size <= 16, `expected seeds capped at 16, got ${(dosClient as any).seeds.size}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("BrainClient refuses HTTP 302 redirects and never forwards Bearer token to redirect target", async () => {
  let targetHits = 0;
  const target = createServer((_req, res) => {
    targetHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetPort = (target.address() as any).port;

  let healthRedirect = true;
  const redirector = createServer((req, res) => {
    if (req.url === "/health" && !healthRedirect) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        executable: true,
        activationId: "c:r:1",
        leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] },
      }));
      return;
    }
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}${req.url ?? "/"}` });
    res.end();
  });
  redirector.listen(0, "127.0.0.1");
  await once(redirector, "listening");
  const redirectorUrl = `http://127.0.0.1:${(redirector.address() as any).port}`;

  try {
    const client = new BrainClient(redirectorUrl, "super-secret-bearer");
    // 1. locate() must reject /health 302 redirect
    await assert.rejects(() => client.locate(), /Brain leader is unavailable/);
    assert.equal(targetHits, 0, "locate() must not follow 302 redirect");

    // 2. request() must reject 302 redirect on API calls after locate() succeeds
    healthRedirect = false;
    await assert.rejects(() => client.request("/sessions"));
    assert.equal(targetHits, 0, "request() must not follow 302 redirect");
  } finally {
    redirector.closeAllConnections();
    target.closeAllConnections();
    await new Promise<void>((r) => redirector.close(() => r()));
    await new Promise<void>((r) => target.close(() => r()));
  }
});

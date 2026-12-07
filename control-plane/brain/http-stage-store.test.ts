import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { HttpStageStore } from "./http-stage-store.ts";
import { confirmStage, MemoryStageStore, stageHash, StageConflictError, type Stage } from "./stage-store.ts";

test("HTTP stage contract returns a verified receipt and history view", async () => {
  const backend = new MemoryStageStore();
  backend.setOwner("session-1", "owner-1");
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      let result: unknown;
      if (request.method === "POST" && url.pathname === "/v1/stages") {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
        result = { receipt: await backend.commit(input.stage, input.expectedHead, input.ownerToken) };
      } else if (url.pathname === "/v1/stages/stage-1") {
        result = await backend.get("stage-1", request.headers["x-stage-owner-token"] as string | undefined);
      } else if (url.pathname.endsWith("/history")) {
        result = await backend.readHistory("session-1", "main");
      } else if (url.pathname.endsWith("/queue")) {
        result = await backend.readQueue("session-1", "main");
      } else if (url.pathname.endsWith("/stages")) {
        result = { stages: await backend.readStages("session-1", "main") };
      }
      response.writeHead(result ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(result ?? { error: "not found" }));
    } catch (error) {
      response.writeHead(error instanceof StageConflictError ? 409 : 500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("unexpected address");
    const client = new HttpStageStore({ baseUrl: `http://127.0.0.1:${address.port}` });
    const content = { schemaVersion: 1 as const, stageId: "stage-1", sessionId: "session-1", branchId: "main", kind: "user_message" as const, payload: { text: "hi" }, historyDelta: { role: "user", text: "hi" } };
    const stage: Stage = { ...content, contentHash: stageHash(content) };
    const receipt = await confirmStage(client, stage, 0, "owner-1");
    assert.equal(receipt.index, 1);
    assert.deepEqual(await client.readHistory("session-1", "main"), { head: 1, entries: [{ role: "user", text: "hi" }] });
    assert.deepEqual(await client.readQueue("session-1", "main"), {
      head: 1, steer: [], followUp: [], nextTurn: [], events: [],
      modes: { steer: "one-at-a-time", followUp: "one-at-a-time" },
      modesInitialized: { steer: false, followUp: false },
    });
    assert.equal((await client.readStages("session-1", "main"))[0].receipt.stageId, "stage-1");
    assert.equal((await client.get("stage-1", "owner-1"))?.receipt.stageId, "stage-1");
    backend.setOwner("session-1", "owner-2");
    await assert.rejects(client.get("stage-1", "owner-1"), StageConflictError);
    await assert.rejects(client.commit({ ...stage, payload: { text: "changed" } }, 0, "owner-1"), StageConflictError);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("HttpStageStore forbids 3xx redirects on both request() and applied() without leaking bearer tokens", async () => {
  let targetHits = 0;
  let leakedAuth: string | undefined;
  const target = createServer((req, res) => {
    targetHits++;
    leakedAuth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = (target.address() as { port: number }).port;

  const redirector = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/stolen` });
    res.end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  const redirectorPort = (redirector.address() as { port: number }).port;

  try {
    const store = new HttpStageStore({
      baseUrl: `http://127.0.0.1:${redirectorPort}`,
      bearerToken: "secret-stage-bearer",
    });
    await assert.rejects(() => store.leadership(), /redirect|fetch failed/i);
    await assert.rejects(async () => {
      for await (const _item of store.applied(0)) {
        // should not yield
      }
    }, /redirect|fetch failed/i);
    assert.equal(targetHits, 0, "302 redirect target must never be contacted");
    assert.equal(leakedAuth, undefined, "bearer token must never be forwarded across redirect");

    // Also verify redirect: "error" is explicitly passed to fetchImpl on both request() and applied()
    const observedRedirects: Array<string | undefined> = [];
    const spyStore = new HttpStageStore({
      baseUrl: "http://127.0.0.1:1",
      bearerToken: "tok",
      fetchImpl: (async (_input: any, init?: RequestInit) => {
        observedRedirects.push(init?.redirect);
        return new Response(JSON.stringify({ ok: true }), { status: 404 });
      }) as typeof fetch,
    });
    await spyStore.get("missing-stage");
    await assert.rejects(async () => {
      for await (const _item of spyStore.applied(0)) {
        // 404 throws
      }
    }, /HTTP 404/);
    assert.deepEqual(observedRedirects, ["error", "error"]);
  } finally {
    await new Promise<void>((resolve) => redirector.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

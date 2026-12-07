import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { withNodeVerification } from "./node-verification.ts";
import { callNode } from "./node-client.ts";

test("withNodeVerification authorizes only readonly queries for the scoped node", async (t) => {
  const calls: string[] = [];
  const refs: unknown[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url!);
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/fs/stat") {
        refs.push(JSON.parse(Buffer.from(String(req.headers["x-hecatos-verification-ref"]), "base64url").toString()));
        res.end('{"exists":true,"sha256":"confirmed-file-hash"}');
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`;
  const cfg = { name: "node-a", url: endpoint, token: "secret" };
  const other = { name: "node-b", url: endpoint, token: "secret" };

  const stat = await withNodeVerification({ kind: "operation", ref: "op-1", nodeName: "node-a" }, () =>
    callNode(cfg, "/fs/stat", { path: "/output", hash: true }),
  );
  assert.equal(stat.sha256, "confirmed-file-hash");
  assert.deepEqual(calls, ["/fs/stat"]);
  assert.deepEqual(refs[0], { kind: "operation", ref: "op-1", nodeName: "node-a" });

  const before = calls.length;
  for (const path of ["/exec", "/write", "/job/cancel"]) {
    await assert.rejects(
      withNodeVerification({ kind: "operation", ref: "op-1", nodeName: "node-a" }, () => callNode(cfg, path, {})),
      /readonly queries only/,
    );
  }
  await assert.rejects(
    withNodeVerification({ kind: "operation", ref: "op-1", nodeName: "node-a" }, () => callNode(other, "/fs/stat", { path: "/output" })),
    /belongs to another node/,
  );
  assert.equal(calls.length, before);
});

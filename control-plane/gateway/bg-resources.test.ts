import test from "node:test";
import assert from "node:assert/strict";
import { writeBgInput, rememberBgInputRecovery } from "./bg-resources.ts";
import { callNode } from "./node-client.ts";
import { MODEL_RESULT_BYTES } from "./result-envelope.ts";

const cfg = { name: "bg-resource-tests", url: "http://127.0.0.1:28888", token: "secret" };

test("BG input permits one pending sequence and never substitutes a new sequence after unknown delivery", async () => {
  let remote: any = { nextSeq: 1, pendingSeq: 0, lastSeq: 0, status: "ready", closed: false };
  const writes: any[] = [];
  const call = async (path: string, body: any) => {
    if (path === "/bg/read") {
      const value = { input: remote };
      if (Buffer.byteLength(JSON.stringify(value)) + 1 > (body.limit ?? MODEL_RESULT_BYTES)) throw new Error("bg_read_limit_too_small");
      return value;
    }
    writes.push(body);
    remote = { ...remote, nextSeq: 2, pendingSeq: 1, status: "accepted" };
    return { status: "accepted", inputSeq: 1 };
  };
  await writeBgInput(cfg, "single-pending", "hello\n", call);
  await assert.rejects(writeBgInput(cfg, "single-pending", "another\n", call), /pending|busy/);
  assert.equal(writes.length, 1);
  remote = { nextSeq: 2, pendingSeq: 0, lastSeq: 1, status: "written", closed: false };
  await writeBgInput(cfg, "single-pending", "another\n", call);
  assert.equal(writes[1].inputSeq, 2);
  let dispatched = 0;
  const uncertain = async (path: string, _body: any) => {
    if (path === "/bg/read") return { input: { nextSeq: 2, pendingSeq: 0, lastSeq: 1, status: "written", closed: false } };
    dispatched++;
    throw new Error("ACK lost");
  };
  await assert.rejects(writeBgInput(cfg, "unknown-input", "original", uncertain), /ACK lost/);
  await assert.rejects(writeBgInput(cfg, "unknown-input", "replacement", uncertain), /unknown/);
  assert.equal(dispatched, 1);
  rememberBgInputRecovery(cfg, "unknown-input", 2, "written");
});

test("read/write resource requests skip ordinary journal sequences", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ path: string; body: any; headers: any }> = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: JSON.parse(init.body), headers: init.headers });
    return new Response(
      JSON.stringify(
        path === "/bg/read"
          ? { bgId: "wire", retention: "manual", input: { nextSeq: 1 } }
          : { status: "accepted", inputSeq: 1 },
      ),
    );
  }) as any;
  try {
    await callNode(cfg, "/bg/read", { bgId: "wire", cursor: { stdout: 0, stderr: 0 } });
    await callNode(cfg, "/bg/write", { bgId: "wire", input: "text", inputSeq: 1 });
    assert.deepEqual(
      requests.map((r) => r.path),
      ["/bg/read", "/bg/write"],
    );
    assert.equal(requests[1].body.commandSeq, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

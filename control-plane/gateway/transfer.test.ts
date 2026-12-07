import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { downloadTransferToLocal, uploadLocalFileToNode, transferNodeFile, TRANSFER_CHUNK } from "./transfer.ts";

const node = { name: "a", url: "http://localhost:1", token: "test" };
const target = { ...node, name: "b", url: "http://localhost:2" };
const meta = { commandId: "cmd", commandSessionId: "session", executionStreamId: "node:a", commandSeq: 1 };
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
async function folder(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "hecatos-transfer-"));
  t.after(() => rm(path, { recursive: true, force: true })); return path;
}
function transport(t: TestContext, handler: (path: string, body: any, port: string) => any) {
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const parsed = new URL(String(url));
    return new Response(JSON.stringify(await handler(parsed.pathname, JSON.parse(init.body), parsed.port)), { status: 200 });
  });
}

test("upload resumes known ranges and recovers lost part and commit acknowledgements", async (t) => {
  const root = await folder(t); const local = join(root, "source");
  const data = Buffer.alloc(TRANSFER_CHUNK + 19, 37); await writeFile(local, data);
  const calls: string[] = []; let accepted = false; let partCount = 0;
  transport(t, (path, body) => {
    calls.push(path);
    if (path === "/transfer/upload/start") { assert.equal(body.commandId, meta.commandId); return { uploadId: "upload" }; }
    if (path === "/transfer/upload/status") return { ranges: [{ start: 0, end: TRANSFER_CHUNK }, ...(accepted ? [{ start: TRANSFER_CHUNK, end: data.length }] : [])] };
    if (path === "/transfer/upload/part") {
      partCount++; assert.equal(body.offset, TRANSFER_CHUNK); assert.deepEqual(Buffer.from(body.data, "base64"), data.subarray(TRANSFER_CHUNK));
      accepted = true; throw new Error("part accepted but acknowledgement lost");
    }
    if (path === "/transfer/upload/commit") throw new Error("commit accepted but acknowledgement lost");
    assert.equal(path, "/command/status"); assert.equal(body.commandId, "cmd");
    return { status: "succeeded", result: JSON.stringify({ path: "/remote", bytes: data.length }) };
  });
  assert.deepEqual(await uploadLocalFileToNode(node, local, "/remote", data.length, sha(data), undefined, meta), { path: "/remote", bytes: data.length });
  assert.equal(partCount, 1); assert.equal(calls.includes("/transfer/upload/abort"), false);
});

test("failed upload aborts its existing session instead of starting another", async (t) => {
  const root = await folder(t); const file = join(root, "source"); await writeFile(file, "short");
  const calls: string[] = [];
  transport(t, (path) => {
    calls.push(path);
    if (path === "/transfer/upload/start") return { uploadId: "upload" };
    if (path === "/transfer/upload/status") return { ranges: [] };
    assert.equal(path, "/transfer/upload/abort"); return {};
  });
  await assert.rejects(uploadLocalFileToNode(node, file, "/remote", 100, "unused", undefined, meta), /unexpected EOF/);
  assert.deepEqual(calls, ["/transfer/upload/start", "/transfer/upload/status", "/transfer/upload/abort"]);
});

test("download resumes a partial file, verifies SHA and skips an identical destination", async (t) => {
  const root = await folder(t); const file = join(root, "target"); const data = Buffer.from("complete-file");
  await writeFile(file + ".node-transfer-part", data.subarray(0, 4));
  const offsets: number[] = []; let closes = 0;
  transport(t, (path, body) => {
    if (path === "/transfer/download/start") return { downloadId: "download", totalBytes: data.length, sha256: sha(data) };
    if (path === "/transfer/download/chunk") { offsets.push(body.offset); return { data: data.subarray(body.offset, body.offset + body.size).toString("base64") }; }
    assert.equal(path, "/transfer/download/close"); closes++; return {};
  });
  assert.deepEqual(await downloadTransferToLocal(node, "/remote", file, undefined), { bytes: data.length, skipped: false });
  assert.deepEqual(await readFile(file), data); assert.deepEqual(offsets, [4]);
  await assert.rejects(access(file + ".node-transfer-part"));
  assert.equal((await downloadTransferToLocal(node, "/remote", file, undefined)).skipped, true);
  assert.deepEqual(offsets, [4]); assert.equal(closes, 2);
});

test("download hash failure retries once and leaves the original destination intact", async (t) => {
  const root = await folder(t); const file = join(root, "target"); await writeFile(file, "original");
  const data = Buffer.from("invalid"); let chunks = 0; let closes = 0;
  transport(t, (path) => {
    if (path === "/transfer/download/start") return { downloadId: "download", totalBytes: data.length, sha256: "wrong" };
    if (path === "/transfer/download/chunk") { chunks++; return { data: data.toString("base64") }; }
    assert.equal(path, "/transfer/download/close"); closes++; return {};
  });
  await assert.rejects(downloadTransferToLocal(node, "/remote", file, undefined), /SHA256 mismatch/);
  assert.equal(chunks, 2); assert.equal(closes, 1); assert.equal(await readFile(file, "utf8"), "original");
});

test("node transfer routes chunks to target and closes source after commit", async (t) => {
  const data = Buffer.from("node-to-node"); const calls: string[] = [];
  transport(t, (path, body, port) => {
    calls.push(path);
    if (path.startsWith("/transfer/download")) assert.equal(port, "1"); else assert.equal(port, "2");
    if (path === "/transfer/download/start") return { downloadId: "source", totalBytes: data.length, sha256: sha(data) };
    if (path === "/transfer/upload/start") return { uploadId: "target" };
    if (path === "/fs/stat") return { exists: false };
    if (path === "/transfer/upload/status") return { ranges: [] };
    if (path === "/transfer/download/chunk") return { data: data.toString("base64") };
    if (path === "/transfer/upload/part") { assert.deepEqual(Buffer.from(body.data, "base64"), data); return {}; }
    if (path === "/transfer/upload/commit") return { path: "/target", bytes: data.length };
    assert.equal(path, "/transfer/download/close"); return {};
  });
  assert.deepEqual(await transferNodeFile(node, target, "/source", "/target", undefined, meta), { path: "/target", bytes: data.length, skipped: false });
  assert.equal(calls.at(-1), "/transfer/download/close"); assert.equal(calls.includes("/transfer/upload/abort"), false);
});

test("unchanged node transfer aborts the unused upload without downloading chunks", async (t) => {
  const calls: string[] = [];
  transport(t, (path) => {
    calls.push(path);
    if (path === "/transfer/download/start") return { downloadId: "source", totalBytes: 4, sha256: "same" };
    if (path === "/transfer/upload/start") return { uploadId: "target" };
    if (path === "/fs/stat") return { exists: true, type: "file", size: 4, sha256: "same" };
    assert.ok(["/transfer/upload/abort", "/transfer/download/close"].includes(path)); return {};
  });
  assert.equal((await transferNodeFile(node, target, "/source", "/target", undefined, meta)).skipped, true);
  assert.deepEqual(calls, ["/transfer/download/start", "/transfer/upload/start", "/fs/stat", "/transfer/upload/abort", "/transfer/download/close"]);
});

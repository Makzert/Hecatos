import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createCommandLanes } from "./command-lanes.ts";
import { createFileTools } from "./tools/files.ts";
import { withNodeResultContext } from "./result-envelope.ts";

async function setup(t: TestContext, options: { textCapable?: boolean; reference?: boolean; resultGrep?: boolean; oversizedRead?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hecatos-file-text-tools-"));
  const previousConfig = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(directory, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [{ name: "files", url: "http://127.0.0.1:28765", token: "test" }] }));
  const requests: Array<{ path: string; body: any }> = [];
  const caps = ["command-journal-v1", "persistent-results-v1", ...(options.resultGrep === false ? [] : ["result-grep-v1"]), "journal-epoch-v1", "acl-preserve-v1", "xattr-preserve-v1", "write-conflict-v1", "read-hash-v1", "read-lines-grep-v1", "read-completeness-v1", ...(options.textCapable === false ? [] : ["text-encoding-v1"])];
  const health = { journalEpoch: "db", capabilities: caps, os: "linux" };
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const path = new URL(String(url)).pathname, body = JSON.parse(init.body);
    requests.push({ path, body });
    let value: any;
    switch (path) {
      case "/health": value = health; break;
      case "/command/head": value = { nextSeq: 1 }; break;
      case "/read": value = options.reference && !body.hash ? { resultRef: { id: "whole-text" }, resultMode: "reference", resultState: "ready", captureComplete: true }
        : body.maxBytes !== undefined ? { path: body.path, content: options.oversizedRead ? "x".repeat(50_000) : "中文😀", bytes: options.oversizedRead ? 50_000 : 10, textBytes: options.oversizedRead ? 50_000 : 10, offset: 0, encoding: "utf8", sourceEncoding: body.sourceEncoding ?? "utf16le", bom: true, truncated: false, ...(body.hash ? { sha256: "whole-file-hash" } : {}) }
        : body.text === true ? { path: body.path, content: "中文😀", bytes: 10, textBytes: 10, offset: 0, encoding: "utf8", sourceEncoding: body.sourceEncoding ?? "utf16le", bom: true, truncated: false }
        : { path: body.path, content: "AAD/", bytes: body.limit ?? 3, offset: body.offset ?? 0, encoding: "base64", truncated: true }; break;
      case "/write": value = { path: body.path, bytes: 6, sha256: "written" }; break;
      case "/edit": value = { path: body.path, applied: body.edits.length, sha256: "edited" }; break;
      case "/result/read": value = body.grep
        ? { section: body.section, grep: body.grep, matches: 1, content: "2: needle", complete: true, truncated: false, state: "ready", captureComplete: true, totalBytes: 10 }
        : { section: body.section, offset: body.offset, nextOffset: 10, totalBytes: 10, data: "中文😀", encoding: "utf8", state: "ready", captureComplete: true, eof: true }; break;
      default: throw new Error(`unexpected request ${path}`);
    }
    return new Response(JSON.stringify(value));
  });
  t.after(async () => {
    if (previousConfig === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = previousConfig;
    await rm(directory, { recursive: true, force: true });
  });
  const tools = createFileTools(createCommandLanes());
  const ctx = { sessionId: "file-tools", getBranch: () => [] } as any;
  const run = (name: "node_read" | "node_write" | "node_edit", params: any) => withNodeResultContext(async () => {
    const result = await tools[name].execute(`call-${requests.length}`, params, undefined as any, undefined, ctx);
    if (result.content.some((block) => block.type !== "text")) throw new Error("these file tests require text results");
    return { ...result, content: result.content as Array<{ type: "text"; text: string }>, isError: "isError" in result ? result.isError : false };
  });
  return { requests, run };
}

test("capable whole-file reads request decoded text and preserve the returned encoding metadata", async t => {
  const h = await setup(t);
  const result = await h.run("node_read", { node: "files", path: "/tmp/utf16.txt" });
  assert.equal(result.isError, false);
  assert.deepEqual(h.requests.find(r => r.path === "/read")?.body, { path: "/tmp/utf16.txt", maxBytes: 24_576 });
  assert.match(result.content[0].text, /中文😀/);
  assert.equal(result.details.encoding, "utf8"); assert.equal(result.details.sourceEncoding, "utf16le"); assert.equal(result.details.bom, true);
});

test("explicit byte ranges and text:false preserve raw bytes rather than requesting a text view", async t => {
  const h = await setup(t);
  for (const range of [{ offset: 2, limit: 3 }, { offset: 0 }, { limit: 3 }, { text: false }]) {
    const result = await h.run("node_read", { node: "files", path: "/tmp/data.bin", ...range });
    const request = h.requests.filter(r => r.path === "/read").at(-1)!;
    assert.equal(result.isError, false); assert.notEqual(request.body.text, true);
    assert.deepEqual(request.body, { path: "/tmp/data.bin", ...range });
    assert.equal(result.details.encoding, "base64"); assert.match(result.content[0].text, /AAD\//);
    assert.match(result.content[0].text, new RegExp(`offset ${"offset" in range ? range.offset : 0}`));
  }
});

test("older Nodes keep raw whole reads and reject requested encoding before file effects", async t => {
  const h = await setup(t, { textCapable: false });
  const legacy = await h.run("node_read", { node: "files", path: "/tmp/data" });
  assert.equal(legacy.isError, false); assert.equal(h.requests.find(r => r.path === "/read")?.body.text, false);
  const before = h.requests.length;
  for (const [name, params] of [
    ["node_read", { text: true }],
    ["node_read", { sourceEncoding: "gbk" }],
    ["node_write", { content: "中文", sourceEncoding: "gbk" }],
    ["node_edit", { edits: [{ oldText: "旧", newText: "新" }], sourceEncoding: "gbk" }],
  ] as const) {
    const result = await h.run(name, { node: "files", path: "/tmp/data", ...params });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /text-encoding-v1/);
  }
  assert.equal(h.requests.slice(before).some(r => ["/read", "/write", "/edit", "/command/head"].includes(r.path)), false);
});

test("read/write/edit send sourceEncoding independently of transport encoding and conflict checks", async t => {
  const h = await setup(t);
  const read = await h.run("node_read", { node: "files", path: "/tmp/gbk.txt", sourceEncoding: "gbk" });
  assert.equal(read.isError, false);
  assert.deepEqual(h.requests.find(r => r.path === "/read")?.body, { path: "/tmp/gbk.txt", maxBytes: 24_576, sourceEncoding: "gbk" });
  const write = await h.run("node_write", { node: "files", path: "/tmp/gbk.txt", content: "旧中文", encoding: "utf8", sourceEncoding: "gbk", expectedSha256: "before-write" });
  assert.equal(write.isError, false);
  const written = h.requests.find(r => r.path === "/write")!.body;
  assert.equal(written.content, "旧中文"); assert.equal(written.encoding, "utf8"); assert.equal(written.sourceEncoding, "gbk"); assert.equal(written.expectedSha256, "before-write");
  const edits = [{ oldText: "旧中文", newText: "新中文" }];
  const edit = await h.run("node_edit", { node: "files", path: "/tmp/gbk.txt", edits, sourceEncoding: "gbk", expectedSha256: "before-edit" });
  assert.equal(edit.isError, false);
  const edited = h.requests.find(r => r.path === "/edit")!.body;
  assert.deepEqual(edited.edits, edits); assert.equal(edited.sourceEncoding, "gbk"); assert.equal(edited.expectedSha256, "before-edit");
  assert.equal(typeof written.commandId, "string"); assert.equal(typeof edited.commandSeq, "number");
});

test("reference-mode whole text reads return a usable page reference without rendering undefined", async t => {
  const h = await setup(t, { reference: true });
  const result = await h.run("node_read", { node: "files", path: "/tmp/large.txt" });
  assert.equal(result.isError, false); assert.doesNotMatch(result.content[0].text, /undefined/);
  assert.deepEqual(result.details.resultRef, { node: "files", id: "whole-text" });
  const page = await h.run("node_read", { resultRef: result.details.resultRef, section: "payload", offset: 0, limit: 64 });
  assert.equal(page.isError, false); assert.equal(page.content[0].text, "中文😀");
  assert.equal(page.details.nextOffset, 10); assert.equal(page.details.eof, true);
  assert.match(page.content[1].text, /"nextOffset":10/);
  const large = await h.run("node_read", { node: "files", path: "/tmp/large.txt", text: true, hash: true });
  assert.equal(h.requests.find(request => request.path === "/read" && request.body.hash)?.body.hash, true);
  assert.equal(large.details.sha256, "whole-file-hash");
  const searched = await h.run("node_read", { resultRef: result.details.resultRef, section: "stdout", grep: "needle" });
  assert.equal(searched.isError, false);
  assert.match(searched.content[0].text, /result grep in stdout/);
  const searchRequest = h.requests.find(request => request.path === "/result/read" && request.body.section === "stdout");
  assert.deepEqual(searchRequest?.body, { resultId: "whole-text", section: "stdout", grep: "needle", maxBytes: 24_576 }, JSON.stringify(h.requests.slice(-3)));
  assert.match(searched.content[0].text, /2: needle/);
  assert.match(searched.content[1].text, /"completeness":"complete"/);
});

test("older result stores receive a paging hint when resultRef grep is unavailable", async t => {
  const h = await setup(t, { resultGrep: false });
  const result = await h.run("node_read", { resultRef: { node: "files", id: "old-result" }, section: "stdout", grep: "needle" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not support resultRef grep/);
  assert.equal(h.requests.some(request => request.path === "/result/read" && request.body.grep), false);
});

test("unreferenced readonly reads stay bounded when a disk-full observation exceeds its requested page", async t => {
  const h = await setup(t, { oversizedRead: true });
  const result = await h.run("node_read", { node: "files", path: "/tmp/large.log" });
  assert.equal(result.isError, false);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 32_768);
  assert.equal(result.details.truncated, true);
  assert.equal(result.details.truncationReason, "model_result_budget");
  assert.match(result.content[0].text, /output trimmed/);
});

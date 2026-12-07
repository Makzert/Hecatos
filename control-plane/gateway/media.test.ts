import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HecatosToolContext as ExtensionContext } from "../runtime/tool-contract.ts";
import { createMedia } from "./media.ts";
import { createCommandLanes } from "./command-lanes.ts";
import { createMediaTools } from "./tools/media.ts";
import { createFileTools } from "./tools/files.ts";

const node = { name: "a", url: "http://localhost:1", token: "test" };
const context = {} as ExtensionContext;
async function configure(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "hecatos-media-test-")); const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(root, "nodes.json");
  await writeFile(process.env.PI_NODES_CONFIG, JSON.stringify({ nodes: [node] }));
  t.after(async () => { if (old === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = old; await rm(root, { recursive: true, force: true }); });
}
function transport(t: TestContext, run: (path: string, body: any) => any) {
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => new Response(JSON.stringify(await run(new URL(String(url)).pathname, JSON.parse(init.body))), { status: 200 }));
}

test("media tickets keep unique valid node addresses ahead of the proxy fallback", async (t) => {
  transport(t, () => ({ ticket: "a b", addresses: ["https://node/", "https://node", "file:///tmp/a", 3, "http://other/"] }));
  const result = await createMedia(createCommandLanes()).resolveMediaUrls(node, "/a b.png");
  assert.deepEqual(result.mediaCandidates, ["https://node/media?ticket=a%20b", "http://other/media?ticket=a%20b", "/api/node-media?node=a&path=%2Fa%20b.png"]);
  assert.equal(result.mediaUrl, result.mediaCandidates[0]);
});

test("ticket failure preserves proxy playback for older nodes", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unsupported"); });
  const result = await createMedia(createCommandLanes()).resolveMediaUrls(node, "/movie.mp4");
  assert.deepEqual(result.mediaCandidates, [result.proxyMediaUrl]); assert.equal(result.mediaUrl, result.proxyMediaUrl);
});

test("user image/video tools return display references while model video stays metadata only", async (t) => {
  await configure(t);
  transport(t, (path) => {
    if (path === "/fs/stat") return { exists: true, type: "file", size: 12 };
    assert.equal(path, "/media/ticket"); return { ticket: "ticket", addresses: ["http://node"] };
  });
  const commands = createCommandLanes(); const tools = createMediaTools(commands, createMedia(commands));
  const image = await tools.node_image.execute("id", { node: "a", path: "/image.png" }, undefined, undefined, context);
  const video = await tools.node_video.execute("id", { node: "a", path: "/movie.mp4" }, undefined, undefined, context);
  const model = await tools.node_video_model.execute("id", { node: "a", path: "/movie.mp4" }, undefined, undefined, context);
  assert.equal(image.details.mediaType, "image"); assert.equal(video.details.mediaType, "video");
  assert.ok(image.content.every((item) => item.type === "text")); assert.ok(video.content.every((item) => item.type === "text"));
  assert.equal(model.details.encoding, "video"); assert.equal("mediaUrl" in model.details, false);
});

test("model image and node_read still return Pi image blocks after verified transfer", async (t) => {
  await configure(t);
  const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const sha = createHash("sha256").update(data).digest("hex"); let closes = 0;
  transport(t, (path) => {
    if (path === "/health") return { os: "linux", capabilities: ["command-journal-v1", "acl-preserve-v1", "xattr-preserve-v1", "fs-stat-hash-v1", "transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1", "transfer-resume-v1", "transfer-expiry-v1"] };
    if (path === "/fs/stat") return { exists: true, type: "file", size: data.length, sha256: sha };
    if (path === "/transfer/download/start") return { downloadId: "download", totalBytes: data.length, sha256: sha };
    if (path === "/transfer/download/chunk") return { data: data.toString("base64") };
    assert.equal(path, "/transfer/download/close"); closes++; return {};
  });
  const commands = createCommandLanes(); const tools = createMediaTools(commands, createMedia(commands));
  const model = await tools.node_image_model.execute("id", { node: "a", path: "/image.png" }, undefined, undefined, context);
  const read = await createFileTools(commands).node_read.execute("id", { node: "a", path: "/image.png" }, undefined, undefined, context);
  for (const result of [model, read]) {
    const image = result.content.find((item) => item.type === "image");
    assert.deepEqual(image, { type: "image", data: data.toString("base64"), mimeType: "image/png" });
  }
  assert.equal(closes, 2);
});

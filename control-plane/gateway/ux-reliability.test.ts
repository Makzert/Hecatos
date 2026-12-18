import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CURRENT_NODE_CAPABILITIES } from "./agent-release.ts";
import { formatMcpToolResult } from "./mcp-protocol.ts";
import { createCommandLanes } from "./command-lanes.ts";
import { createExecution } from "./execution.ts";
import { callNode } from "./node-client.ts";
import { boundedToolResult, fitUnreferencedToolText, MODEL_RESULT_BYTES, rememberNodeResult, withNodeResultContext } from "./result-envelope.ts";
import { createOperationsTools } from "./tools/operations.ts";
import { assertSafeEntryName, downloadTransferToLocal, listRemoteTransferFiles, MAX_TRANSFER_DIR_DEPTH, remoteJoin } from "./transfer.ts";
import { nodeAgentUpdatePath } from "./update.ts";
import { collapseCarriageReturns, formatBgWatcherMessage, formatCombinedStreams, formatTerminalExecResult, formatTruncationFooter } from "./watchers/bg-format.ts";
import { createWatchers } from "./watchers/index.ts";
import { createSubagentGateHandler } from "../subagents/gate.ts";

test("collapseCarriageReturns folds progress-bar overwrites while preserving CRLF and trailing CR", () => {
  assert.equal(collapseCarriageReturns("10%\r50%\r100%\nnext"), "100%\nnext");
  assert.equal(collapseCarriageReturns("line1\r\nline2\r\n"), "line1\r\nline2\r\n");
  assert.equal(collapseCarriageReturns("Downloading 50%\r"), "Downloading 50%");
  assert.equal(collapseCarriageReturns("\r\r"), "");
  assert.equal(collapseCarriageReturns("a\rb\r\nc\rd\r"), "b\r\nd");
});

test("formatTerminalExecResult separates stdout/stderr, renders disjoint head+tail, and surfaces resultRef or legacy hint", () => {
  // Modern node with head+tail + resultRef
  const modern = formatTerminalExecResult("node-a", {
    status: "done",
    exitCode: 0,
    stdoutHead: "HEAD-ROW-1\n",
    stdout: "progress 10%\rprogress 100%\nTAIL-ROW-N\n",
    stderr: "warn: minor\n",
    stdoutTextBytes: 50_000,
    stderrTextBytes: 12,
    tailTruncated: true,
    outputTruncated: false,
    resultRef: { id: "res-123" },
    resultBytes: 50_012,
  });
  assert.equal(modern.previewIncludesRef, true);
  assert.ok(modern.text.includes("[stdout]"));
  assert.ok(modern.text.includes("[stderr]"));
  assert.ok(modern.text.includes("HEAD-ROW-1"));
  assert.ok(modern.text.includes("progress 100%"));
  assert.ok(!modern.text.includes("progress 10%"));
  assert.ok(modern.text.includes("... [omitted "));
  assert.ok(modern.text.includes('resultRef={"node":"node-a","id":"res-123"}'));

  // Null resultBytes / stdoutTextBytes must not coerce to 0
  const nullFields = formatTerminalExecResult("node-a", {
    status: "done",
    exitCode: 0,
    stdoutHead: "H\n",
    stdout: "T\n",
    stderr: "",
    stdoutTextBytes: null,
    stdoutBytes: 10_000,
    resultBytes: null,
    tailTruncated: true,
    outputTruncated: false,
    resultRef: { id: "res-null" },
  });
  assert.ok(!nullFields.text.includes("(0 B)"), "null resultBytes must not render (0 B)");
  assert.ok(nullFields.text.includes("... [omitted 9996 bytes] ..."), "null stdoutTextBytes must fall back to stdoutBytes");

  // Legacy node without resultRef shows upgrade hint
  const legacy = formatTerminalExecResult("OldWin", {
    status: "done",
    exitCode: 0,
    stdout: "tail only",
    stderr: "",
    stdoutBytes: 20_000,
    tailTruncated: true,
    outputTruncated: true,
  });
  assert.equal(legacy.previewIncludesRef, false);
  assert.match(legacy.text, /node_update\(\{ node: "OldWin" \}\)/);
});

test("boundedToolResult preserves previewIncludesRef on reference mode and strips internal flag from details", async () => {
  await withNodeResultContext(async () => {
    rememberNodeResult("node-a", {
      resultRef: { id: "big-1" },
      resultMode: "reference",
      resultBytes: 60_000,
      resultState: "ready",
      captureComplete: true,
    });
    const out = boundedToolResult("HEAD\n...omitted...\nTAIL\n[full output stored: resultRef={\"node\":\"node-a\",\"id\":\"big-1\"}]", {
      node: "node-a",
      bgId: "bg-1",
      previewIncludesRef: true,
    });
    assert.equal(out.isError, false);
    assert.ok(out.content[0].text.includes("HEAD"));
    assert.ok(out.content[0].text.includes("big-1"));
    assert.equal("previewIncludesRef" in out.details, false, "internal flag must not leak into details");
    assert.deepEqual((out.details as any).resultRef, { node: "node-a", id: "big-1" });

    // Oversized preview still fails closed to metadata JSON
    const huge = boundedToolResult("x".repeat(MODEL_RESULT_BYTES + 100), {
      node: "node-a",
      previewIncludesRef: true,
    });
    assert.equal(huge.isError, false);
    const parsed = JSON.parse(huge.content[0].text);
    assert.deepEqual(parsed.resultRef, { node: "node-a", id: "big-1" });
  });
});

test("node_status supports single-node filter, concurrent probing, capabilities display, and subagent gate check", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-status-ux-"));
  const oldCfg = process.env.PI_NODES_CONFIG;
  let fullCaps: string[] | undefined;
  let fastHits = 0;
  let slowHits = 0;
  const fast = http.createServer((_req, res) => {
    fastHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      hostname: "node-a-host",
      version: "0.9.0",
      os: "windows",
      arch: "amd64",
      mode: "open",
      uptime: 120,
      capabilities: fullCaps ?? [
        "command-journal-v1",
        "bg-io-v1",
        "text-encoding-v1",
        "persistent-results-v1",
        "mutation-queue-v1",
        "exec-argv-v1",
        "journal-epoch-v1",
      ],
    }));
  });
  const slow = http.createServer((_req, res) => {
    slowHits++;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        hostname: "legacy-host",
        version: "0.1.0",
        os: "linux",
        arch: "amd64",
        mode: "open",
        uptime: 60,
        capabilities: ["command-journal-v1"],
      }));
    }, 120);
  });
  fast.listen(0, "127.0.0.1");
  slow.listen(0, "127.0.0.1");
  await Promise.all([once(fast, "listening"), once(slow, "listening")]);
  const fastPort = (fast.address() as any).port;
  const slowPort = (slow.address() as any).port;
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(
    process.env.PI_NODES_CONFIG,
    JSON.stringify({
      nodes: [
        { name: "slow-node", url: `http://127.0.0.1:${slowPort}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
        { name: "fast-node", url: `http://127.0.0.1:${fastPort}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
      ],
    }),
  );
  t.after(async () => {
    fast.closeAllConnections();
    slow.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => fast.close(() => r())),
      new Promise<void>((r) => slow.close(() => r())),
    ]);
    if (oldCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldCfg;
    await rm(dir, { recursive: true, force: true });
  });

  const ops = createOperationsTools(createCommandLanes());
  const ctx = { sessionId: "s1", hasUI: false, getBranch: () => [] } as any;

  // 1. Single-node query probes ONLY fast-node and never touches slow-node
  const single = await ops.node_status.execute("c1", { node: "fast-node" });
  assert.equal(single.isError, false);
  assert.equal(fastHits, 1);
  assert.equal(slowHits, 0);
  assert.ok(single.content[0].text.includes("capabilities(7):"));
  assert.deepEqual((single.details as any).nodes["fast-node"].capabilities, [
    "command-journal-v1",
    "bg-io-v1",
    "text-encoding-v1",
    "persistent-results-v1",
    "mutation-queue-v1",
    "exec-argv-v1",
    "journal-epoch-v1",
  ]);

  // 1b. Empty/whitespace node filter must fail instead of probing all nodes
  const emptyNode = await ops.node_status.execute("c1b", { node: "   " });
  assert.equal(emptyNode.isError, true);
  assert.equal(slowHits, 0);

  // 2. Full query preserves nodes.json order (slow-node first, fast-node second) and warns missing v1 capabilities
  const all = await ops.node_status.execute("c2", {});
  assert.equal(all.isError, false);
  const text = all.content[0].text;
  assert.ok(text.indexOf("slow-node") < text.indexOf("fast-node"), "output must preserve nodes.json ordering");
  assert.match(text, /missing capabilities: bg-io-v1, text-encoding-v1, persistent-results-v1/);

  // A text-only MCP client can discover the complete list with a targeted follow-up.
  fullCaps = [...CURRENT_NODE_CAPABILITIES, "xattr-preserve-v1"];
  const fleet = await ops.node_status.execute("fleet", {});
  const overview = formatMcpToolResult("node_status", fleet).content[0];
  assert.ok(overview.type === "text" && overview.text);
  assert.ok(overview.text.includes(`all ${CURRENT_NODE_CAPABILITIES.length} standard + xattr-preserve-v1`));
  assert.ok(overview.text.includes("node_status({ node:"));
  assert.deepEqual((fleet.details as any).nodes["fast-node"].capabilities, fullCaps);
  const targeted = await ops.node_status.execute("targeted", { node: "fast-node" });
  const detail = formatMcpToolResult("node_status", targeted).content[0];
  assert.ok(detail.type === "text" && detail.text);
  assert.ok(detail.text.includes(`capabilities(${fullCaps.length}): ${fullCaps.join(", ")}`));
  assert.doesNotMatch(detail.text, /missing capabilities|all \d+ standard/);

  // 2b. Offline/unreachable nodes are valid status observations (isError stays false for both partial and 0/N online)
  await writeFile(
    process.env.PI_NODES_CONFIG!,
    JSON.stringify({
      nodes: [
        { name: "offline-node", url: "http://127.0.0.1:1", token: "t", allowInsecureHttp: true, transport: "legacy-http" },
        { name: "fast-node", url: `http://127.0.0.1:${fastPort}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
      ],
    }),
  );
  const partialOffline = await ops.node_status.execute("c2b", {});
  assert.equal(partialOffline.isError, false, "partial offline probe must still succeed as a status report");
  assert.match(partialOffline.content[0].text, /^1\/2 nodes online/);
  assert.equal((partialOffline.details as any).nodes["offline-node"].ok, false);
  assert.equal((partialOffline.details as any).nodes["fast-node"].ok, true);

  const allOffline = await ops.node_status.execute("c2c", { node: "offline-node" });
  assert.equal(allOffline.isError, false, "0/N online probe is still a successful status observation");
  assert.match(allOffline.content[0].text, /^0\/1 nodes online/);
  assert.equal((allOffline.details as any).nodes["offline-node"].ok, false);

  await writeFile(
    process.env.PI_NODES_CONFIG!,
    JSON.stringify({
      nodes: [
        { name: "slow-node", url: `http://127.0.0.1:${slowPort}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
        { name: "fast-node", url: `http://127.0.0.1:${fastPort}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
      ],
    }),
  );

  // 3. Subagent gate enforces allowedNodes on node_status({ node })
  const gateHandler = createSubagentGateHandler({
    sessionId: "subagent-0123456789abcdef0123456789abcdef",
    mode: "readonly",
    allowedNodes: ["fast-node"],
    effectiveTools: ["node_status"],
    maxTurns: 3,
    deadlineAt: Date.now() + 60_000,
  });
  const blocked = await gateHandler({ toolName: "node_status", input: { node: "slow-node" } }, ctx);
  assert.equal(blocked?.block, true);
  const allowed = await gateHandler({ toolName: "node_status", input: { node: "fast-node" } }, ctx);
  assert.equal(allowed, undefined);
});

test("node_exec auto-selects UTF-8 powershell on open Windows nodes with text-encoding-v1, and skips on allowlist/legacy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-win-ps-"));
  const oldCfg = process.env.PI_NODES_CONFIG;
  const seenStarts: Array<{ node: string; body: any }> = [];
  const makeServer = (node: string, health: any) =>
    http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/health") { res.end(JSON.stringify(health)); return; }
        if (req.url === "/command/head") { res.end(JSON.stringify({ nextSeq: 1 })); return; }
        if (req.url === "/bg/start") {
          seenStarts.push({ node, body });
          res.end(JSON.stringify({ bgId: `bg-${node}`, status: "running" }));
          return;
        }
        if (req.url === "/bg/status") {
          res.end(JSON.stringify({ bgId: body.bgId, status: "done", exitCode: 0, stdout: "ok", stderr: "", done: true, finalizing: false }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });

  const winOpen = makeServer("win-open", { os: "windows", mode: "open", capabilities: ["command-journal-v1", "bg-io-v1", "text-encoding-v1", "exec-argv-v1"] });
  const winAllow = makeServer("win-allow", { os: "windows", mode: "allowlist", capabilities: ["command-journal-v1", "bg-io-v1", "text-encoding-v1"] });
  const winLegacy = makeServer("win-legacy", { os: "windows", mode: "open", capabilities: ["command-journal-v1", "bg-io-v1"] });
  for (const s of [winOpen, winAllow, winLegacy]) s.listen(0, "127.0.0.1");
  await Promise.all([once(winOpen, "listening"), once(winAllow, "listening"), once(winLegacy, "listening")]);
  process.env.PI_NODES_CONFIG = join(dir, "nodes.json");
  await writeFile(
    process.env.PI_NODES_CONFIG,
    JSON.stringify({
      nodes: [
        { name: "win-open", url: `http://127.0.0.1:${(winOpen.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
        { name: "win-allow", url: `http://127.0.0.1:${(winAllow.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
        { name: "win-legacy", url: `http://127.0.0.1:${(winLegacy.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" },
      ],
    }),
  );
  t.after(async () => {
    for (const s of [winOpen, winAllow, winLegacy]) s.closeAllConnections();
    await Promise.all([winOpen, winAllow, winLegacy].map((s) => new Promise<void>((r) => s.close(() => r()))));
    if (oldCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldCfg;
    await rm(dir, { recursive: true, force: true });
  });

  const lanes = createCommandLanes();
  const watchers = createWatchers({ callNode, getNode: () => undefined });
  const exec = createExecution(lanes, watchers);
  const ctx = { sessionId: "s-win", hasUI: false, getBranch: () => [] } as any;

  await exec.node_exec("c1", { node: "win-open", command: "Get-Date" }, undefined, undefined, ctx);
  await exec.node_exec("c2", { node: "win-allow", command: "echo hi" }, undefined, undefined, ctx);
  await exec.node_exec("c3", { node: "win-legacy", command: "echo hi" }, undefined, undefined, ctx);
  await exec.node_exec("c4", { node: "win-open", command: "dir", shellProfile: "cmd" }, undefined, undefined, ctx);
  await exec.node_bg("c5", { node: "win-open", action: "start", command: "Get-Process" }, undefined, undefined, ctx);
  await exec.node_bg("c6", { node: "win-open", action: "start", program: "python.exe", args: ["-V"] }, undefined, undefined, ctx);

  assert.equal(seenStarts[0].body.shellProfile, "powershell");
  assert.equal(seenStarts[1].body.shellProfile, undefined);
  assert.equal(seenStarts[2].body.shellProfile, undefined);
  assert.equal(seenStarts[3].body.shellProfile, "cmd");
  assert.equal(seenStarts[4].body.shellProfile, "powershell");
  assert.equal(seenStarts[5].body.shellProfile, undefined);
});

test("formatBgWatcherMessage renders headPreview even when stdout/stderr tail is empty", () => {
  const msg = formatBgWatcherMessage({
    node: "node-a",
    bgId: "bg-head-only",
    command: "big-cmd",
    sessionId: "s1",
    startedAt: Date.now(),
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      stdout: "",
      stdoutHead: "HEAD-ONLY-STDOUT\n",
      stderr: "",
      stderrHead: "HEAD-ONLY-STDERR\n",
      stdoutTextBytes: 10_000,
      stderrTextBytes: 5_000,
      tailTruncated: true,
      outputTruncated: true,
    },
  } as any);
  assert.ok(msg.includes("HEAD-ONLY-STDOUT"), `missing stdoutHead in:\n${msg}`);
  assert.ok(msg.includes("HEAD-ONLY-STDERR"), `missing stderrHead in:\n${msg}`);
});

test("listRemoteTransferFiles rejects traversal names and excessive directory depth", async (t) => {
  for (const bad of ["", ".", "..", "a/b", "a\\b", "foo\0bar", "line\nbreak", "C:evil.txt"]) {
    assert.throws(() => assertSafeEntryName(bad), /unsafe|invalid/i);
  }
  assert.equal(assertSafeEntryName("safe-file_1.txt"), "safe-file_1.txt");

  let mode: "traversal" | "deep" = "traversal";
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "traversal") {
        res.end(JSON.stringify({ entries: [{ name: "../escape.txt", type: "file" }] }));
      } else {
        res.end(JSON.stringify({ entries: [{ name: "nested", type: "dir" }] }));
      }
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const cfg = { name: "bad", url: `http://127.0.0.1:${(srv.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" as const };
  await assert.rejects(() => listRemoteTransferFiles(cfg, "/root"), /unsafe remote directory entry/);
  mode = "deep";
  await assert.rejects(() => listRemoteTransferFiles(cfg, "/root"), new RegExp(`maximum recursion depth \\(${MAX_TRANSFER_DIR_DEPTH}\\)`));
});

test("remoteJoin, nodeAgentUpdatePath, and 10MiB downloadTransferToLocal backpressure, abort wakeup, and contiguous resume work end-to-end", async (t) => {
  assert.equal(remoteJoin("C:\\Users\\Admin", "sub/file.txt"), "C:\\Users\\Admin\\sub\\file.txt");
  assert.equal(remoteJoin("/srv/data/", "a/b.txt"), "/srv/data/a/b.txt");
  const winUpdate = nodeAgentUpdatePath({ os: "windows" });
  assert.ok(winUpdate.startsWith("C:\\Windows\\Temp\\hecatos-node-agent-"));
  assert.ok(!winUpdate.includes("\\\\"), `unexpected doubled backslash in ${winUpdate}`);

  // 10 MiB payload = 5 chunks (5 * 2MiB > 8MiB maxWindowBytes) to exercise REAL waitForWindow + wakeWaiters()!
  const dir = await mkdtemp(join(tmpdir(), "hecatos-dl-resume-"));
  const totalBytes = 10 * 1024 * 1024;
  const payload = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 4096) payload[i] = (i / 4096) & 0xff;
  const sha256 = createHash("sha256").update(payload).digest("hex");

  let phase: "pin-unblock" | "pin-and-fail" | "fail-at-4m" | "resume" = "pin-unblock";
  let releaseChunk0!: () => void;
  const chunk0Pinned = new Promise<void>((r) => { releaseChunk0 = r; });
  let chunk0Arrived!: () => void;
  const chunk0Ready = new Promise<void>((r) => { chunk0Arrived = r; });
  let releasePinFailChunk0!: () => void;
  const pinFailChunk0Pinned = new Promise<void>((r) => { releasePinFailChunk0 = r; });
  let pinFailChunk0Arrived!: () => void;
  const pinFailChunk0Ready = new Promise<void>((r) => { pinFailChunk0Arrived = r; });
  let pinFailChunk1Done = false;
  let pinFailChunk3Done = false;
  let pinFailChunk4Hits = 0;
  let chunk1Done = false;
  let chunk2Done = false;
  let chunk3Done = false;
  let chunk4HitsInPinPhase = 0;
  const resumedOffsets: number[] = [];

  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/transfer/download/start") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ downloadId: "dl-10m", totalBytes, sha256 }));
        return;
      }
      if (req.url === "/transfer/download/chunk") {
        if (phase === "resume") resumedOffsets.push(body.offset);
        if (phase === "pin-unblock") {
          if (body.offset === 8 * 1024 * 1024) chunk4HitsInPinPhase++;
          if (body.offset === 0) {
            chunk0Arrived();
            void chunk0Pinned.then(() => {
              if (res.destroyed) return;
              const slice = payload.subarray(0, body.size);
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ data: slice.toString("base64") }));
            });
            return;
          }
          const slice = payload.subarray(body.offset, body.offset + body.size);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: slice.toString("base64") }));
          if (body.offset === 2 * 1024 * 1024) chunk1Done = true;
          if (body.offset === 4 * 1024 * 1024) chunk2Done = true;
          if (body.offset === 6 * 1024 * 1024) chunk3Done = true;
          return;
        }
        if (phase === "pin-and-fail") {
          if (body.offset === 8 * 1024 * 1024) pinFailChunk4Hits++;
          if (body.offset === 0) {
            pinFailChunk0Arrived();
            void pinFailChunk0Pinned.then(() => {
              if (res.destroyed) return;
              const slice = payload.subarray(0, body.size);
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ data: slice.toString("base64") }));
            });
            return;
          }
          if (body.offset === 4 * 1024 * 1024) {
            setTimeout(() => {
              if (res.destroyed) return;
              res.writeHead(400, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "injected pin-and-fail on chunk 2" }));
            }, 80);
            return;
          }
          const slice = payload.subarray(body.offset, body.offset + body.size);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: slice.toString("base64") }));
          if (body.offset === 2 * 1024 * 1024) pinFailChunk1Done = true;
          if (body.offset === 6 * 1024 * 1024) pinFailChunk3Done = true;
          return;
        }
        if (phase === "fail-at-4m" && body.offset === 4 * 1024 * 1024) {
          // Delay 60ms so chunks 0 & 1 flush to disk cleanly before chunk 2 fails
          setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "injected mid-download failure" }));
          }, 60);
          return;
        }
        const slice = payload.subarray(body.offset, body.offset + body.size);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: slice.toString("base64") }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    releaseChunk0();
    releasePinFailChunk0();
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });

  const cfg = { name: "dl", url: `http://127.0.0.1:${(srv.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" as const };

  // 1. Falsifiable waitForWindow + flushContiguous wakeWaiters() test:
  //    While chunk 0 is pinned, chunks 1, 2, 3 complete and chunk 4 (8MiB) MUST block (0 requests).
  //    Releasing chunk 0 flushes 0..8MiB and MUST wake chunk 4 via wakeWaiters() to complete all 10MiB!
  const unblockPath = join(dir, "unblock.bin");
  const unblockPromise = downloadTransferToLocal(cfg, "/remote/unblock.bin", unblockPath, undefined);
  await chunk0Ready;
  const waitDeadline = Date.now() + 3000;
  while ((!chunk1Done || !chunk2Done || !chunk3Done) && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(chunk1Done && chunk2Done && chunk3Done, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(chunk4HitsInPinPhase, 0, "waitForWindow MUST block chunk 4 (offset 8MiB) while offset 0 is un-flushed");
  releaseChunk0();
  const unblockRes = await Promise.race([
    unblockPromise,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("flushContiguous wakeWaiters() deadlocked chunk 4")), 4000)),
  ]);
  assert.equal(chunk4HitsInPinPhase, 1, "releasing chunk 0 must wake chunk 4 via wakeWaiters()");
  assert.equal(unblockRes.bytes, totalBytes);
  assert.equal(Buffer.compare(await readFile(unblockPath), payload), 0);

  // 1b. Falsifiable abort wakeWaiters() test (Pillar 5 Item 10):
  //     Pin chunk 0 so worker for chunk 4 (8MiB) is actively parked in waitForWindow while chunk 2 fails.
  //     Because downloadTransferToLocal awaits Promise.allSettled(workerPromises), deleting abort wakeWaiters()
  //     will deadlock this call indefinitely instead of rejecting promptly!
  phase = "pin-and-fail";
  const pinFailPath = join(dir, "pin-fail.bin");
  const pinFailStart = Date.now();
  const pinFailPromise = downloadTransferToLocal(cfg, "/remote/pin-fail.bin", pinFailPath, undefined);
  await pinFailChunk0Ready;
  await assert.rejects(
    () =>
      Promise.race([
        pinFailPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("abort wakeWaiters() deadlocked parked worker!")), 2500)),
      ]),
    /injected pin-and-fail on chunk 2|download aborted/,
  );
  assert.ok(pinFailChunk1Done && pinFailChunk3Done, "chunks 1 & 3 must have completed so chunk 4 entered waitForWindow");
  assert.equal(pinFailChunk4Hits, 0, "chunk 4 must have stayed blocked in waitForWindow and woken on abort");
  assert.ok(Date.now() - pinFailStart < 2500, "abort wakeWaiters() must reject promptly without leaking workers");
  releasePinFailChunk0();

  // 2. Real mid-download failure leaves a genuine contiguous .node-transfer-part prefix on disk and preserves localPath
  phase = "fail-at-4m";
  const localPath = join(dir, "out.bin");
  await writeFile(localPath, "old-content");
  await assert.rejects(() => downloadTransferToLocal(cfg, "/remote/out.bin", localPath, undefined), /injected mid-download failure|download aborted/);
  assert.equal(await readFile(localPath, "utf8"), "old-content");
  const partialPath = `${localPath}.node-transfer-part`;
  const partialStat = await stat(partialPath);
  assert.ok(partialStat.size > 0 && partialStat.size <= 4 * 1024 * 1024, `expected real contiguous prefix in (0, 4MiB], got ${partialStat.size}`);
  assert.equal(Buffer.compare(await readFile(partialPath), payload.subarray(0, partialStat.size)), 0);

  // 3. Resume from real persisted contiguous prefix and complete all 10MiB cleanly
  phase = "resume";
  const result = await downloadTransferToLocal(cfg, "/remote/out.bin", localPath, undefined);
  assert.equal(result.bytes, totalBytes);
  assert.equal(result.skipped, false);
  assert.ok(resumedOffsets.every((off) => off >= partialStat.size), `resume re-fetched already persisted prefix: ${JSON.stringify(resumedOffsets)}`);
  const written = await readFile(localPath);
  assert.equal(Buffer.compare(written, payload), 0);
});

test("stream formatting, suffix-safe 32 KiB trimming, reference-only bg results, and node_bg status metadata", async (t) => {
  // 1. formatCombinedStreams preserves [stderr] label when stdout is empty.
  assert.equal(formatCombinedStreams("", "permission denied\n"), "[stderr]\npermission denied");
  assert.equal(formatCombinedStreams("ok\n", ""), "ok");
  assert.equal(formatCombinedStreams("", ""), "(no output)");

  // 2. formatBgWatcherMessage marks empty stdout when stderr is present and uses stderr section / expired notice.
  const pushMsg = formatBgWatcherMessage({
    key: "test-node\u0000bg-err",
    node: "test-node",
    bgId: "bg-err",
    commandId: "cmd-err",
    commandSessionId: "s-err",
    executionStreamId: "node:test-node",
    commandSeq: 1,
    command: "agy --mode plan",
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      runningMs: 1200,
      stdout: "",
      stderr: "auto-denied command permission",
      stderrTextBytes: 50_000,
      outputTruncated: true,
      resultRef: { id: "res-err" },
      resultBytes: 50_000,
    },
  } as any);
  assert.match(pushMsg, /stdout: \(empty\)\nstderr:\nauto-denied command permission/);
  assert.match(pushMsg, /section: "stderr"/);
  assert.match(
    formatTruncationFooter("test-node", true, { id: "res-exp" }, 1024, "stdout", "expired"),
    /full output expired.*res-exp/,
  );

  // 2b. formatBgWatcherMessage enforces 32 KiB JSON budget (both with and without resultRef, verified through boundedToolResult)
  //     and preserves resultRef + preview notices on reference-only journal-recovered results (ready and expired).
  const watcherAnsiWithRef = formatBgWatcherMessage({
    node: "node-a",
    bgId: "bg-ansi-ref",
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      runningMs: 500,
      stdout: "\x1b[31mA\x1b[0m".repeat(2_000), // JSON-escaped > 40 KiB
      stderr: "",
      outputTruncated: false,
      tailTruncated: false,
      resultRef: { id: "res-push-ansi" },
      resultBytes: 20_000,
      resultState: "ready",
    },
  } as any);
  assert.ok(Buffer.byteLength(JSON.stringify([{ type: "text", text: watcherAnsiWithRef }]), "utf8") <= MODEL_RESULT_BYTES);
  assert.match(watcherAnsiWithRef, /【NODE_BG_FINAL_RESULT】/);
  assert.match(watcherAnsiWithRef, /res-push-ansi/);
  const deliveredWithRef = boundedToolResult(watcherAnsiWithRef, {
    node: "node-a",
    bgId: "bg-ansi-ref",
    resultMode: "reference",
    resultRef: { node: "node-a", id: "res-push-ansi" },
    previewIncludesRef: true,
    result: { stdout: "\x1b[31mA\x1b[0m".repeat(2_000) },
  });
  assert.equal(deliveredWithRef.isError, false);
  assert.equal(deliveredWithRef.content[0].text, watcherAnsiWithRef);

  const watcherAnsiNoRef = formatBgWatcherMessage({
    node: "node-a",
    bgId: "bg-ansi-noref",
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      runningMs: 500,
      stdout: "\x1b[31mB\x1b[0m".repeat(2_000),
      stderr: "",
      outputTruncated: false,
      tailTruncated: false,
    },
  } as any);
  assert.ok(Buffer.byteLength(JSON.stringify([{ type: "text", text: watcherAnsiNoRef }]), "utf8") <= MODEL_RESULT_BYTES);
  assert.match(watcherAnsiNoRef, /【NODE_BG_FINAL_RESULT】/);
  assert.match(watcherAnsiNoRef, /outputTruncated: true/);
  const deliveredNoRef = boundedToolResult(watcherAnsiNoRef, {
    node: "node-a",
    bgId: "bg-ansi-noref",
    result: { stdout: "\x1b[31mB\x1b[0m".repeat(2_000) },
  });
  assert.equal(deliveredNoRef.isError, false);
  assert.equal(deliveredNoRef.content[0].text, watcherAnsiNoRef);

  const watcherRefReady = formatBgWatcherMessage({
    node: "node-a",
    bgId: "bg-rec-ready",
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      resultMode: "reference",
      resultRef: { node: "node-a", id: "res-rec-ready" },
      resultBytes: 80_000,
      resultState: "ready",
    },
  } as any);
  assert.match(watcherRefReady, /output stored in resultRef; no inline preview/);
  assert.match(watcherRefReady, /outputTruncated: true/);
  assert.match(watcherRefReady, /res-rec-ready/);

  const watcherRefExpired = formatBgWatcherMessage({
    node: "node-a",
    bgId: "bg-rec-exp",
    state: "done",
    result: {
      status: "done",
      exitCode: 0,
      resultMode: "reference",
      resultRef: { node: "node-a", id: "res-rec-exp" },
      resultBytes: 80_000,
      resultState: "expired",
    },
  } as any);
  assert.match(watcherRefExpired, /output expired; no inline preview/);
  assert.match(watcherRefExpired, /full output expired.*res-rec-exp/);

  // 3. fitUnreferencedToolText NEVER drops suffix even in the boundary window where header+body <= 32256 < header+body+suffix!
  const boundaryBody = "a".repeat(31_900);
  const mandatorySuffix = `[full output stored: resultRef={"node":"node-a","id":"res-bound"} — ${"x".repeat(500)}]`;
  const fitted = fitUnreferencedToolText("[node-a] status: done, exit code: 0", boundaryBody, "... [trimmed]", mandatorySuffix);
  assert.ok(fitted.endsWith(mandatorySuffix), "mandatory suffix must never be silently dropped in boundary window");
  assert.ok(Buffer.byteLength(JSON.stringify([{ type: "text", text: fitted }]), "utf8") <= MODEL_RESULT_BYTES);

  // 4. Reference-only post-eviction terminal envelope never prints "(no output)" without resultRef.
  const refOnly = formatTerminalExecResult("node-a", {
    status: "done",
    exitCode: 0,
    resultMode: "reference",
    resultRef: { id: "res-evicted" },
    resultBytes: 80_000,
    resultState: "ready",
  });
  assert.equal(refOnly.result.truncated, true);
  assert.match(refOnly.text, /output stored in resultRef; no inline preview/);
  assert.match(refOnly.text, /res-evicted/);

  // 5. Heavy ANSI output with resultRef (non-truncated originally) stays <= 32 KiB and preserves resultRef footer!
  const ansiHeavy = formatTerminalExecResult("node-a", {
    status: "done",
    exitCode: 0,
    stdout: "\x1b[31mA\x1b[0m".repeat(2_000), // JSON-escaped > 32 KiB
    stderr: "",
    outputTruncated: false,
    tailTruncated: false,
    resultRef: { id: "res-ansi" },
    resultBytes: 20_000,
    resultState: "ready",
  });
  assert.ok(Buffer.byteLength(JSON.stringify([{ type: "text", text: ansiHeavy.text }]), "utf8") <= MODEL_RESULT_BYTES);
  assert.match(ansiHeavy.text, /res-ansi/);

  // 6. node_bg action=status surfaces full terminal metadata + resultRef and guards finalizing / oversized live responses.
  let bgResponse: any = {};
  const srv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/bg/status") {
      res.end(JSON.stringify(bgResponse));
      return;
    }
    res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => srv.close(() => r())));
  const port = (srv.address() as any).port;
  const dir = await mkdtemp(join(tmpdir(), "hecatos-bg-status-ux-"));
  const oldCfg = process.env.PI_NODES_CONFIG;
  const cfgPath = join(dir, "nodes.json");
  await writeFile(cfgPath, JSON.stringify({ nodes: [{ name: "test-node", url: `http://127.0.0.1:${port}`, token: "tok", allowInsecureHttp: true, transport: "legacy-http" }] }));
  process.env.PI_NODES_CONFIG = cfgPath;
  t.after(async () => {
    if (oldCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = oldCfg;
    await rm(dir, { recursive: true, force: true });
  });

  const lanes = createCommandLanes();
  const watchers = createWatchers({ callNode, getNode: () => undefined });
  t.after(() => watchers.reset());
  const exec = createExecution(lanes, watchers);
  const ctx: any = { sessionId: "s-bg-status", getBranch: () => [] };

  bgResponse = {
    bgId: "bg-full-id-12345678",
    osPid: 4242,
    status: "done",
    exitCode: 0,
    runningMs: 8700,
    stdout: "tick 1\ntick 2\n",
    stderr: "",
    finalizing: false,
    resultRef: { id: "res-small" },
    resultMode: "inline",
  };
  const termRes = await withNodeResultContext(() => exec.node_bg("bg-st-1", { action: "status", node: "test-node", bgId: "bg-full-id-12345678" }, undefined, undefined, ctx));
  const termText = (termRes.content[0] as any).text;
  assert.match(termText, /\[test-node\] status: done, exit code: 0 \(8\.7s, pid 4242, bgId bg-full-id-12345678\)/);
  assert.match(termText, /res-small/);
  assert.equal((termRes.details as any).runningMs, 8700);
  assert.equal((termRes.details as any).osPid, 4242);
  assert.deepEqual((termRes.details as any).resultRef, { node: "test-node", id: "res-small" });

  bgResponse = {
    bgId: "bg-fin-12345678",
    status: "done",
    exitCode: 0,
    finalizing: true,
    journalPending: true,
    stdout: "\x1b[32mX\x1b[0m".repeat(2_000),
    stderr: "",
    resultRef: { id: "res-fin" },
    resultMode: "reference",
  };
  const finRes = await withNodeResultContext(() => exec.node_bg("bg-st-2", { action: "status", node: "test-node", bgId: "bg-fin-12345678" }, undefined, undefined, ctx));
  const finText = (finRes.content[0] as any).text;
  assert.match(finText, /Job bg-fin-1: DONE \(\?s\), exit 0 \[finalizing\] \[journal pending\]/);
  assert.match(finText, /res-fin/);
  assert.doesNotMatch(finText, /NaN|undefined/);
  assert.ok(Buffer.byteLength(JSON.stringify(finRes.content), "utf8") <= MODEL_RESULT_BYTES);
});

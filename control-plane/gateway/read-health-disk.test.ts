import assert from "node:assert/strict";
import { once } from "node:events";
import * as http from "node:http";
import test from "node:test";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { MemoryStageStore } from "../brain/stage-store.ts";
import {
  registerSessionExecution,
  sessionIsRecovering,
  setTestStageCoordinator,
  unregisterSessionExecution,
  withToolStageContext,
} from "../brain/managed-runtime.ts";
import { createHecatosToolContext } from "../runtime/tool-contract.ts";
import { createSubagentGateHandler } from "../subagents/gate.ts";
import { getNodeHealth } from "./capabilities.ts";
import { createCommandLanes } from "./command-lanes.ts";
import { formatMcpToolResult, validateToolArguments } from "./mcp-protocol.ts";
import {
  callAgentStatus,
  callNode,
  callNodeSerialized,
  invalidateNodeHealthCache,
  NodeTransportError,
  withNodeRequestSignal,
} from "./node-client.ts";
import type { NodeConfig } from "./node-types.ts";
import { withNodeVerification } from "./node-verification.ts";
import { setNodesConfigProvider } from "./nodes-config.ts";
import { executeRecovery, observeOperation } from "./recovery.ts";
import { MODEL_RESULT_BYTES, modelResultBytes, withNodeResultContext } from "./result-envelope.ts";
import { createGatewayServices } from "./runtime.ts";
import { createFileTools } from "./tools/files.ts";
import { buildRawGatewayTools } from "./tools/index.ts";

async function startMockNodeServer(
  t: test.TestContext,
  name: string,
  onRequest: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
): Promise<NodeConfig> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let body: any = {};
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      onRequest(req, res, body);
    });
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address() as { port: number };
  const cfg: NodeConfig = {
    name,
    url: `http://127.0.0.1:${addr.port}`,
    token: `tok-${name}`,
  };
  t.after(async () => {
    invalidateNodeHealthCache(cfg);
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  return cfg;
}

test("unified /health cache deduplicates singleflight with ALS isolation, stale-while-busy cooldown, and fail-closed recovery", async (t) => {
  let healthHits = 0;
  let healthDelayMs = 60;
  let currentEpoch = "epoch-1";
  let hangHealth = false;

  const cfg = await startMockNodeServer(t, "health-node", (req, res) => {
    if (req.url === "/health") {
      healthHits++;
      if (hangHealth) {
        return; // simulate overloaded node letting /health time out
      }
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              version: "0.4.2",
              os: "linux",
              arch: "amd64",
              journalEpoch: currentEpoch,
              capabilities: [
                "command-journal-v1",
                "persistent-results-v1",
                "journal-epoch-v1",
                "read-lines-grep-v1",
              ],
            }),
          );
        }
      }, healthDelayMs);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, journalEpoch: currentEpoch }));
  });

  // 1. ALS-isolated singleflight: Caller A aborts mid-flight while Caller B + C share the same detached /health probe!
  const abortA = new AbortController();
  setTimeout(() => abortA.abort(new Error("caller A canceled")), 15);

  const pA = withNodeRequestSignal(abortA.signal, () => getNodeHealth(cfg));
  const pB = getNodeHealth(cfg);
  const pC = getNodeHealth(cfg);

  // Wrong-node verification context must fail closed BEFORE joining inFlightHealth!
  await assert.rejects(
    () => withNodeVerification({ kind: "operation", ref: "op-verify", nodeName: "other-node" }, () => getNodeHealth(cfg)),
    /verification reference belongs to another node/,
  );

  await assert.rejects(
    pA,
    (err: unknown) => err instanceof NodeTransportError && err.kind === "caller_aborted",
  );
  const [hB, hC] = await Promise.all([pB, pC]);
  assert.equal(healthHits, 1, "concurrent callers must share 1 singleflight /health probe");
  assert.equal(hB.journalEpoch, "epoch-1");
  assert.equal(hC.journalEpoch, "epoch-1");

  // Mutating returned object must NOT poison cached entry (structuredClone isolation).
  hB.capabilities.push("mutated-by-caller");
  const hCached = await getNodeHealth(cfg);
  assert.equal(healthHits, 1, "subsequent call within 60s TTL must hit cache");
  assert.equal(hCached.capabilities.includes("mutated-by-caller"), false);

  // 2. Stale-while-busy fallback + 10s cooldown on request_timeout, vs fail-closed on epoch mismatch / confirmed recovery!
  const origNow = Date.now;
  let fakeNow = origNow();
  t.mock.method(Date, "now", () => fakeNow);
  try {
    // Advance virtual clock past 60s TTL (to +65s, still < 5m stale limit).
    fakeNow += 65_000;
    hangHealth = true;

    // Speed up timeout check using callNodeSerialized managed precheck with short timeoutMs (600ms)
    const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
    process.env.HECATOS_MANAGED_BRAIN = "1";
    try {
      const store = new MemoryStageStore();
      store.setOwner("s-stale", "leader");
      const coordinator = new StageCoordinator(store, "leader");
      setTestStageCoordinator(coordinator);
      registerSessionExecution("s-stale", { recovering: false, assertReady() {} });
      t.after(() => {
        unregisterSessionExecution("s-stale");
        setTestStageCoordinator(undefined);
      });

      await coordinator.commit("s-stale", "main", "tool_call", {
        toolCallId: "tc-1",
        toolName: "node_write",
        input: { node: cfg.name, path: "/a", content: "x" },
      });
      // Ordinary mutation precheck falls back to stale-while-busy on request_timeout and sets 10s cooldown!
      const hitsBeforeBusy = healthHits;
      await withToolStageContext("s-stale", "tc-1", () =>
        callNodeSerialized(
          cfg,
          "/write",
          JSON.stringify({ path: "/a", content: "x", commandId: "tc-1", streamId: "st", commandSeq: 1 }),
          400,
        ),
      );
      assert.equal(healthHits, hitsBeforeBusy + 1);

      // Immediate follow-up getNodeHealth within 10s cooldown returns cached health WITHOUT stalling another /health probe!
      const hitsDuringCooldown = healthHits;
      const cooled = await getNodeHealth(cfg);
      assert.equal(cooled.journalEpoch, "epoch-1");
      assert.equal(healthHits, hitsDuringCooldown, "10s staleCooldownUntil must suppress repeat timeout probes");

      // Confirmed recovery retry (options.journalEpoch !== undefined) MUST ignore staleCooldownUntil and fail closed!
      await assert.rejects(
        () =>
          callNodeSerialized(
            cfg,
            "/write",
            JSON.stringify({ path: "/a", content: "x", commandId: "tc-1", streamId: "st", commandSeq: 1 }),
            350,
            { journalEpoch: "epoch-1", confirmedRecovery: true, operationRef: "op-1" },
          ),
        (err: unknown) => err instanceof NodeTransportError && err.kind === "request_timeout",
      );

      // Observed journalEpoch advance (e.g. node restarted to epoch-2) invalidates stale fallback and fails closed while /health hangs!
      currentEpoch = "epoch-2";
      await callNode(cfg, "/list", { path: "/" }); // updates observedEpochs to "epoch-2"
      await assert.rejects(
        () =>
          withToolStageContext("s-stale", "tc-1", () =>
            callNodeSerialized(
              cfg,
              "/write",
              JSON.stringify({ path: "/a", content: "x", commandId: "tc-2", streamId: "st", commandSeq: 2 }),
              350,
            ),
          ),
        (err: unknown) => err instanceof NodeTransportError && err.kind === "request_timeout",
      );
    } finally {
      if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
      else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    }
  } finally {
    t.mock.restoreAll();
  }
});

test("probe-scoped readonly timeout split rescues transient /health hang without halving >15s bulk reads", async (t) => {
  let healthAttempt = 0;
  let bulkReadAttempt = 0;

  const cfg = await startMockNodeServer(t, "retry-split-node", (req, res) => {
    if (req.url === "/health") {
      healthAttempt++;
      if (healthAttempt === 1) {
        // Hang past 1.4s per-attempt cap (when timeoutMs = 3_000 -> cap = floor((3000-200)/2) = 1400ms)
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "0.4.2", capabilities: [] }));
      return;
    }
    if (req.url === "/read") {
      bulkReadAttempt++;
      // Takes 350ms on a 20_000ms (> 15_000ms) budget -> single attempt, no split
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: "/big.log", content: "ok", bytes: 2, offset: 0, encoding: "utf8" }));
      }, 120);
      return;
    }
  });

  // 1. Short probe budget (3_000ms in [2_500, 15_000]) splits attempt 1 to ~1,400ms, retries after 200ms, and succeeds on attempt 2!
  const health = await callAgentStatus(cfg, 3_000);
  assert.equal(health.ok, true);
  assert.equal(healthAttempt, 2, "attempt 1 must time out at perAttemptCapMs and succeed on attempt 2");

  // 2. Bulk readonly budget (20_000ms > 15_000ms) executes cleanly in 1 attempt.
  const readRes = await callNode(cfg, "/read", { path: "/big.log" }, 20_000);
  assert.equal(readRes.content, "ok");
  assert.equal(bulkReadAttempt, 1);
});

test("node_read streaming head, lines, tailLines, grep, UTF-8 byte range, 24 KiB resultRef, strict validation, and subagent image gate", async (t) => {
  const seenReads: any[] = [];
  const seenResultReads: any[] = [];
  let capabilities = [
    "command-journal-v1",
    "persistent-results-v1",
    "journal-epoch-v1",
    "text-encoding-v1",
    "read-hash-v1",
    "read-lines-grep-v1",
  ];

  const cfg = await startMockNodeServer(t, "read-node", (req, res, body) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", journalEpoch: "ep-r", capabilities }));
      return;
    }
    if (req.url === "/result/read") {
      seenResultReads.push(body);
      res.end(
        JSON.stringify({
          section: body.section,
          offset: body.offset,
          nextOffset: 12,
          totalBytes: 12,
          data: "paged-result",
          encoding: "utf8",
          state: "ready",
          captureComplete: true,
          eof: true,
        }),
      );
      return;
    }
    if (req.url === "/read") {
      seenReads.push(body);
      if (body.grep !== undefined) {
        res.end(
          JSON.stringify({
            path: body.path,
            grep: body.grep,
            matches: 2,
            filesScanned: 5,
            truncated: false,
            encoding: "utf8",
            content: "src/a.ts:10: match one\nsrc/b.ts:42: match two",
          }),
        );
        return;
      }
      if (body.tailLines !== undefined) {
        if (body.path.endsWith("huge.log")) {
          res.end(
            JSON.stringify({
              path: body.path,
              bytes: 25_000_000,
              encoding: "utf8",
              sourceEncoding: "utf8",
              bom: false,
              lineNumbered: false,
              tailWindowOffset: 24_999_100,
              truncated: true,
              content: "tail-1\ntail-2",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            path: body.path,
            bytes: 120,
            encoding: "utf8",
            sourceEncoding: "utf8",
            bom: false,
            lineNumbered: true,
            startLine: 9,
            endLine: 10,
            totalLines: 10,
            truncated: true,
            content: "9: ninth\n10: tenth",
          }),
        );
        return;
      }
      if (body.startLine !== undefined || body.endLine !== undefined) {
        res.end(
          JSON.stringify({
            path: body.path,
            bytes: 4096,
            encoding: "utf8",
            sourceEncoding: "utf8",
            bom: false,
            lineNumbered: true,
            startLine: body.startLine ?? 1,
            endLine: body.endLine ?? 50,
            totalLines: 200,
            hasMore: true,
            truncated: true,
            nextLine: (body.endLine ?? 50) + 1,
            content: "1: first\n2: second",
          }),
        );
        return;
      }
      if (body.maxBytes !== undefined) {
        res.end(
          JSON.stringify({
            path: body.path,
            offset: 0,
            bytes: 60_000,
            textBytes: 24_000,
            encoding: "utf8",
            sourceEncoding: "utf8",
            bom: false,
            startLine: 1,
            endLine: 320,
            totalLines: 800,
            hasMore: true,
            truncated: true,
            nextLine: 321,
            lineNumbered: false,
            content: "first page exact text\n",
          }),
        );
        return;
      }
      if (body.text === true && (body.offset !== undefined || body.limit !== undefined)) {
        res.end(
          JSON.stringify({
            path: body.path,
            offset: body.offset ?? 0,
            bytes: 6,
            fileBytes: 30,
            nextOffset: (body.offset ?? 0) + 6,
            eof: false,
            truncated: true,
            encoding: "utf8",
            sourceEncoding: "utf8",
            bom: false,
            content: "你好",
          }),
        );
        return;
      }
      res.end(JSON.stringify({ path: body.path, offset: 0, bytes: 3, encoding: "base64", content: "YWJj" }));
    }
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  t.after(() => services.watchers.reset());
  const rawTools = new Map(buildRawGatewayTools(services).map((tool) => [tool.name, tool]));
  const nodeRead = rawTools.get("node_read")!;
  const ctx = createHecatosToolContext({ sessionId: "s-read", getBranch: () => [] });

  // 1. Default whole-file read on read-lines-grep-v1 node requests maxBytes=24576 and returns inline first page + nextLine hint!
  const headRes = await withNodeResultContext(() =>
    nodeRead.execute("r-head", { node: cfg.name, path: "/var/log/app.log" }, undefined, undefined, ctx),
  );
  assert.equal(headRes.isError, false);
  assert.equal(seenReads.at(-1)?.maxBytes, 24_576);
  const headText = (headRes.content[0] as { text: string }).text;
  assert.match(headText, /lines 1-320 of 800/);
  assert.match(headText, /continue with startLine: 321/);
  assert.match(headText, /first page exact text/);

  // 2. startLine/endLine, tailLines (<=16 MiB and >16 MiB), grep, and text+offset/limit never render "undefined".
  const lineRes = await nodeRead.execute("r-lines", { node: cfg.name, path: "/src/main.ts", endLine: 2 }, undefined, undefined, ctx);
  assert.equal(lineRes.isError, false);
  assert.match((lineRes.content[0] as { text: string }).text, /lines 1-2 of 200.*next: startLine: 3/);
  assert.doesNotMatch((lineRes.content[0] as { text: string }).text, /undefined/);

  const tailSmall = await nodeRead.execute("r-tail1", { node: cfg.name, path: "/var/log/small.log", tailLines: 2 }, undefined, undefined, ctx);
  assert.equal(tailSmall.isError, false);
  assert.match((tailSmall.content[0] as { text: string }).text, /lines 9-10 of 10/);
  assert.doesNotMatch((tailSmall.content[0] as { text: string }).text, /undefined/);

  const tailHuge = await nodeRead.execute("r-tail2", { node: cfg.name, path: "/var/log/huge.log", tailLines: 2 }, undefined, undefined, ctx);
  assert.equal(tailHuge.isError, false);
  assert.match((tailHuge.content[0] as { text: string }).text, /tail 2 lines from byte offset 24999100 of 25000000 bytes/);
  assert.doesNotMatch((tailHuge.content[0] as { text: string }).text, /undefined/);

  const grepRes = await nodeRead.execute("r-grep", { node: cfg.name, path: "/src", grep: "match", contextLines: 1 }, undefined, undefined, ctx);
  assert.equal(grepRes.isError, false);
  assert.match((grepRes.content[0] as { text: string }).text, /2 matches, 5 files scanned/);

  const sliceRes = await nodeRead.execute("r-slice", { node: cfg.name, path: "/src/utf8.txt", text: true, offset: 3, limit: 8 }, undefined, undefined, ctx);
  assert.equal(sliceRes.isError, false);
  assert.match((sliceRes.content[0] as { text: string }).text, /6 bytes at offset 3 of 30.*next: offset: 9, text: true/);

  // 3. resultRef default page size upgraded from 1024 -> 24_576!
  const refRes = await nodeRead.execute("r-ref", { resultRef: { node: cfg.name, id: "obs:1" } }, undefined, undefined, ctx);
  assert.equal(refRes.isError, false);
  assert.equal(seenResultReads.at(-1)?.limit, 24_576);

  // 4. Strict schema & mutual-exclusion validation in validateToolArguments (-32602).
  for (const invalidArgs of [
    { node: cfg.name, path: "/a", unknownTypo: 1 },
    { node: cfg.name, path: "/a", section: "stdout" },
    { node: cfg.name, path: "/a", contextLines: 2 },
    { node: cfg.name, path: "/a", grep: "foo", offset: 0 },
    { node: cfg.name, path: "/a", grep: "foo", text: false },
    { node: cfg.name, path: "/a", text: false, sourceEncoding: "gbk" },
    { node: cfg.name, path: "/a", text: false, sourceEncoding: "utf8", offset: 0, limit: 32 },
    { node: cfg.name, path: "/a", tailLines: 10, startLine: 1 },
    { node: cfg.name, path: "/a", startLine: 10, endLine: 5 },
    { node: cfg.name, path: "/a", offset: 1.5 },
    { resultRef: { node: cfg.name, id: "obs:1" }, grep: "foo", text: true },
  ]) {
    const err = validateToolArguments(nodeRead, invalidArgs);
    assert.ok(typeof err === "string" && err.length > 0, `expected validation failure for ${JSON.stringify(invalidArgs)}`);
  }

  // 5. Subagent image gate shares isWholeFileImageRead: blocks whole-file .png without node_image_model, permits grep on .png path!
  const gate = createSubagentGateHandler({
    sessionId: "subagent-0123456789abcdef0123456789abcdef",
    mode: "readonly",
    allowedNodes: [cfg.name],
    effectiveTools: ["node_read"],
    maxTurns: 4,
    deadlineAt: Date.now() + 60_000,
  });
  const textOnlyCtx = {
    sessionId: "subagent-0123456789abcdef0123456789abcdef",
    model: { input: ["text"] },
    getBranch: () => [],
  } as any;
  const blockedWholePng = await gate({ toolName: "node_read", input: { node: cfg.name, path: "/img/logo.png" } } as any, textOnlyCtx);
  assert.equal(blockedWholePng?.block, true);
  const allowedGrepOnPngName = await gate({ toolName: "node_read", input: { node: cfg.name, path: "/img/logo.png", grep: " tEXt" } } as any, textOnlyCtx);
  assert.equal(allowedGrepOnPngName, undefined);

  // 6. Legacy node without read-lines-grep-v1 rejects new parameters with node_update guidance.
  capabilities = ["command-journal-v1", "persistent-results-v1", "journal-epoch-v1", "text-encoding-v1"];
  invalidateNodeHealthCache(cfg);
  for (const legacyBlocked of [
    { node: cfg.name, path: "/a", startLine: 1 },
    { node: cfg.name, path: "/a", tailLines: 20 },
    { node: cfg.name, path: "/a", grep: "ERR" },
    { node: cfg.name, path: "/a", text: true, offset: 10, limit: 100 },
  ]) {
    const res = await nodeRead.execute("r-legacy", legacyBlocked, undefined, undefined, ctx);
    assert.equal(res.isError, true);
    assert.match((res.content[0] as { text: string }).text, /does not support read-lines-grep-v1/);
  }
});

test("fitUnreferencedToolText keeps fail-opened >32 KiB node_list, node_read, and node_bg(status) operational", async (t) => {
  const hugeEntries = Array.from({ length: 1_200 }, (_, i) => ({
    name: `artifact-${String(i).padStart(4, "0")}-${"x".repeat(40)}.log`,
    type: "file",
    size: 1024,
  }));
  const hugeAnsi = "\x1b[31mERROR\x1b[0m ".repeat(4_000);

  const cfg = await startMockNodeServer(t, "failopen-node", (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/health") {
      res.end(
        JSON.stringify({
          ok: true,
          os: "linux",
          arch: "amd64",
          capabilities: ["command-journal-v1", "read-lines-grep-v1", "text-encoding-v1"],
        }),
      );
      return;
    }
    if (req.url === "/list") {
      // Simulates publishObservation fail-open on SQLITE_FULL: full in-memory entries, NO resultRef!
      res.end(JSON.stringify({ path: "/var/artifacts", entries: hugeEntries }));
      return;
    }
    if (req.url === "/read") {
      res.end(JSON.stringify({ path: "/var/ansi.log", offset: 0, bytes: 99_000, encoding: "utf8", content: hugeAnsi }));
      return;
    }
    if (req.url === "/bg/status") {
      res.end(
        JSON.stringify({
          bgId: "bg-full-12345678",
          status: "done",
          exitCode: 0,
          stdout: "S".repeat(45_000),
          stderr: "",
          outputTruncated: true,
        }),
      );
      return;
    }
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const services = createGatewayServices();
  t.after(() => services.watchers.reset());
  const tools = new Map(buildRawGatewayTools(services).map((tool) => [tool.name, tool]));
  const ctx = createHecatosToolContext({ sessionId: "s-fit", getBranch: () => [] });

  const listRes = await withNodeResultContext(() =>
    tools.get("node_list")!.execute("l-1", { node: cfg.name, path: "/var/artifacts" }, undefined, undefined, ctx),
  );
  assert.equal(listRes.isError, false);
  assert.ok(modelResultBytes(listRes) <= MODEL_RESULT_BYTES);
  assert.match((listRes.content[0] as { text: string }).text, /artifact-0000/);

  const readRes = await withNodeResultContext(() =>
    tools.get("node_read")!.execute("r-1", { node: cfg.name, path: "/var/ansi.log" }, undefined, undefined, ctx),
  );
  assert.equal(Boolean(readRes.isError), false);
  assert.ok(modelResultBytes(readRes) <= MODEL_RESULT_BYTES);

  const bgRes = await withNodeResultContext(() =>
    tools.get("node_bg")!.execute("b-1", { action: "status", node: cfg.name, bgId: "bg-full-12345678" }, undefined, undefined, ctx),
  );
  assert.equal(bgRes.isError, false);
  assert.ok(modelResultBytes(bgRes) <= MODEL_RESULT_BYTES);
});

test("managed Raft commandSlotIndex release barrier, branchCommandSeq omission, and 404/400 retry closure on journalBypassed=disk_full", async (t) => {
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
  process.env.HECATOS_MANAGED_BRAIN = "1";
  t.after(() => {
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
  });

  const seenMutations: Array<{ path: string; seq: number; commandId: string; streamId: string }> = [];
  let headNextSeq = 1;
  let diskFullForRm = true;
  let rmErrorStatus: 0 | 400 | 404 = 0;
  let rmSettledBeforeWrite = false;
  let rmSettled = false;

  const cfg = await startMockNodeServer(t, "diskfull-node", (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(
        JSON.stringify({
          ok: true,
          os: "linux",
          arch: "amd64",
          journalEpoch: "ep-df",
          capabilities: [
            "command-journal-v1",
            "persistent-results-v1",
            "journal-epoch-v1",
            "mutation-queue-v1",
            "acl-preserve-v1",
            "xattr-preserve-v1",
            "write-conflict-v1",
          ],
        }),
      );
      return;
    }
    if (req.url === "/command/head") {
      res.end(JSON.stringify({ headSeq: headNextSeq - 1, nextSeq: headNextSeq }));
      return;
    }
    if (req.url === "/command/status") {
      res.statusCode = 404;
      res.end(JSON.stringify({ errorCode: "command_not_found", journalEpoch: "ep-df" }));
      return;
    }
    if (req.url === "/fs/rm") {
      seenMutations.push({ path: "/fs/rm", seq: body.commandSeq, commandId: body.commandId, streamId: body.streamId });
      if (rmErrorStatus === 404) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "no such file", journalBypassed: "disk_full" }));
        return;
      }
      if (rmErrorStatus === 400) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "target is a directory; pass recursive:true", journalBypassed: "disk_full" }));
        return;
      }
      if (diskFullForRm) {
        res.end(JSON.stringify({ path: body.path, removed: true, journalBypassed: "disk_full" }));
        return;
      }
      headNextSeq = body.commandSeq + 1;
      res.end(JSON.stringify({ path: body.path, removed: true }));
      return;
    }
    if (req.url === "/write") {
      rmSettledBeforeWrite = rmSettled;
      seenMutations.push({ path: "/write", seq: body.commandSeq, commandId: body.commandId, streamId: body.streamId });
      headNextSeq = body.commandSeq + 1;
      res.end(JSON.stringify({ path: body.path, bytes: 2, sha256: "ok" }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));

  const store = new MemoryStageStore();
  store.setOwner("s-df", "leader");
  const coordinator = new StageCoordinator(store, "leader");
  setTestStageCoordinator(coordinator);
  const execState = { recovering: false, assertReady() {} };
  registerSessionExecution("s-df", execState);
  t.after(() => {
    unregisterSessionExecution("s-df");
    setTestStageCoordinator(undefined);
  });

  // Force maxParallelLanesPerSession: 1 so pWrite contends on the EXACT same streamId & releaseBarrier!
  const commands = createCommandLanes(undefined, undefined, { maxParallelLanesPerSession: 1 });
  const fileTools = createFileTools(commands);
  const branchHistory: any[] = [];
  const ctx = createHecatosToolContext({ sessionId: "s-df", getBranch: () => branchHistory });

  // 1. Concurrent queued mutation on the same lane waits for commandSlotIndex settlement barrier
  // when /fs/rm returns journalBypassed:"disk_full", and cleanly reuses commandSeq=1 without 409 StageConflictError!
  const call1Stage = await coordinator.commit("s-df", "main", "tool_call", {
    toolCallId: "rm-1",
    toolName: "node_fs",
    input: { action: "rm", node: cfg.name, path: "/mnt/other/junk.bin" },
  });
  const call2Stage = await coordinator.commit("s-df", "main", "tool_call", {
    toolCallId: "wr-2",
    toolName: "node_write",
    input: { node: cfg.name, path: "/healthy.txt", content: "ok" },
  });

  const pRm = withToolStageContext(
    "s-df",
    "rm-1",
    () => fileTools.node_fs.execute("rm-1", { action: "rm", node: cfg.name, path: "/mnt/other/junk.bin" }, undefined, undefined, ctx),
    call1Stage.stageId,
  ).then(async (rmResult) => {
    // Verify details omit unconsumed commandSeq/executionStreamId so branchCommandSeq won't jump to 2!
    assert.equal(rmResult.isError, false);
    assert.equal(rmResult.details.journalBypassed, "disk_full");
    assert.equal(rmResult.details.commandSeq, undefined);
    assert.equal(rmResult.details.executionStreamId, undefined);
    branchHistory.push({ message: { role: "toolResult", details: rmResult.details } });

    // Delay tool_result commit slightly to prove pWrite stays gated behind releaseBarrier!
    await new Promise((resolve) => setTimeout(resolve, 35));
    await coordinator.commit("s-df", "main", "tool_result", {
      toolCallId: "rm-1",
      callInstanceId: call1Stage.stageId,
      toolName: "node_fs",
      isError: false,
      result: rmResult,
    });
    rmSettled = true;
    commands.notifyCommandSlotSettled(call1Stage.stageId);
    return rmResult;
  });

  const pWrite = withToolStageContext(
    "s-df",
    "wr-2",
    () => fileTools.node_write.execute("wr-2", { node: cfg.name, path: "/healthy.txt", content: "ok" }, undefined, undefined, ctx),
    call2Stage.stageId,
  ).then(async (wrResult) => {
    assert.equal(wrResult.isError, false, JSON.stringify(wrResult));
    await coordinator.commit("s-df", "main", "tool_result", {
      toolCallId: "wr-2",
      callInstanceId: call2Stage.stageId,
      toolName: "node_write",
      isError: false,
      result: wrResult,
    });
    commands.notifyCommandSlotSettled(call2Stage.stageId);
    return wrResult;
  });

  await Promise.all([pRm, pWrite]);
  assert.equal(rmSettledBeforeWrite, true, "pWrite must wait for releaseBarrier / notifyCommandSlotSettled on same stream");
  assert.equal(seenMutations[0]?.streamId, seenMutations[1]?.streamId, "both commands must contend on the exact same streamId");
  assert.deepEqual(
    seenMutations.map(({ path, seq, commandId }) => ({ path, seq, commandId })),
    [
      { path: "/fs/rm", seq: 1, commandId: "rm-1" },
      { path: "/write", seq: 1, commandId: "wr-2" },
    ],
  );

  // 2. Lost-response recovery retry on /fs/rm (now seq=2) when file was already removed during disk-full bypass (404 + journalBypassed:"disk_full"):
  await coordinator.commit("s-df", "main", "tool_call", {
    toolCallId: "rm-lost",
    toolName: "node_fs",
    input: { action: "rm", node: cfg.name, path: "/mnt/other/already-gone.bin" },
  }, undefined, "call-rm-lost");
  const opBody = JSON.stringify({
    path: "/mnt/other/already-gone.bin",
    commandId: "rm-lost",
    commandSessionId: "s-df",
    streamId: `node:${cfg.name}:session:s-df`,
    commandSeq: 2,
  });
  const lostOpRef = "op-rm-diskfull-404";
  await coordinator.commit(
    "s-df",
    "main",
    "node_request",
    {
      toolCallId: "rm-lost",
      node: cfg.name,
      targetUrl: cfg.url,
      pathname: "/fs/rm",
      method: "POST",
      serializedBody: opBody,
      journalEpoch: "ep-df",
    },
    undefined,
    lostOpRef,
  );
  execState.recovering = true;
  assert.equal(sessionIsRecovering("s-df"), true);

  rmErrorStatus = 404;
  await withToolStageContext("s-df", "recovery-turn", async () => {
    const obs = await observeOperation(lostOpRef);
    assert.equal(obs.isError, false);
    const recovered = await executeRecovery("node_fs", { recovery: { operationRef: lostOpRef, action: "retry" } });
    assert.equal(recovered.isError, false);
    assert.equal(recovered.details.journalBypassed, "disk_full");
  });
  assert.equal(sessionIsRecovering("s-df"), false, "404 disk_full retry must clear session recovering flag");

  // 3. Lost-response recovery retry on /fs/rm hitting deterministic 400 (e.g. non-recursive dir rm) with journalBypassed:"disk_full"
  // must settle tool_result with isError:true and exit recovering so the agent can retry with recursive:true!
  await coordinator.commit("s-df", "main", "tool_call", {
    toolCallId: "rm-dir-400",
    toolName: "node_fs",
    input: { action: "rm", node: cfg.name, path: "/var/log/dir-no-recursive" },
  }, undefined, "call-rm-dir-400");
  const opBody400 = JSON.stringify({
    path: "/var/log/dir-no-recursive",
    commandId: "rm-dir-400",
    commandSessionId: "s-df",
    streamId: `node:${cfg.name}:session:s-df`,
    commandSeq: 2,
  });
  const lostOpRef400 = "op-rm-diskfull-400";
  await coordinator.commit(
    "s-df",
    "main",
    "node_request",
    {
      toolCallId: "rm-dir-400",
      node: cfg.name,
      targetUrl: cfg.url,
      pathname: "/fs/rm",
      method: "POST",
      serializedBody: opBody400,
      journalEpoch: "ep-df",
    },
    undefined,
    lostOpRef400,
  );
  execState.recovering = true;
  rmErrorStatus = 400;
  await withToolStageContext("s-df", "recovery-turn-2", async () => {
    const obs = await observeOperation(lostOpRef400);
    assert.equal(obs.isError, false);
    const recovered400 = await executeRecovery("node_fs", { recovery: { operationRef: lostOpRef400, action: "retry" } });
    assert.equal(recovered400.isError, true);
    assert.equal(recovered400.details.journalBypassed, "disk_full");
    assert.equal(recovered400.details.commandSeq, undefined);
  });
  assert.equal(sessionIsRecovering("s-df"), false, "400 disk_full retry must settle as error and clear recovering flag");
  const stagesAfter = await store.readStages("s-df", "main");
  assert.ok(
    stagesAfter.some(({ stage }) => stage.kind === "tool_result" && (stage.payload as any).toolCallId === "rm-lost"),
    "404 disk_full retry must commit terminal tool_result for rm-lost",
  );
});

test("node_read grep pagination gating, header clarity, budget retry, and legacy tailLines truncation guard", async (t) => {
  let caps = [
    "command-journal-v1",
    "persistent-results-v1",
    "result-grep-v1",
    "read-lines-grep-v1",
    "read-completeness-v1",
    "grep-pagination-v1",
    "text-encoding-v1",
  ];
  const seenBodies: any[] = [];
  let grepResponder: (body: any) => any = () => ({});

  const cfg = await startMockNodeServer(t, "grep-page-node", (req, res, body) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", version: "0.4.1", capabilities: caps }));
      return;
    }
    if (req.url === "/read" || req.url === "/result/read") {
      seenBodies.push({ url: req.url, body });
      res.end(JSON.stringify(grepResponder(body)));
      return;
    }
    res.end("{}");
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));
  const services = createGatewayServices();
  t.after(() => services.watchers.reset());
  const nodeRead = new Map(buildRawGatewayTools(services).map((tool) => [tool.name, tool])).get("node_read")!;
  const ctx = createHecatosToolContext({ sessionId: "s-grep-page", getBranch: () => [] });

  // 1. Grep page 1 + page 2 (final page retains from match #200) + partialReasons preserved alongside hasMore.
  grepResponder = (body) => {
    if ((body.matchOffset ?? 0) === 0) {
      return {
        path: body.path,
        matches: 200,
        filesScanned: 3,
        truncated: true,
        complete: false,
        hasMore: true,
        nextMatchOffset: 200,
        truncationReason: "max_matches",
        partialReasons: ["skipped_oversized_file", "max_matches"],
        encoding: "utf8",
        content: "1: hit-1",
      };
    }
    return {
      path: body.path,
      matches: 15,
      filesScanned: 3,
      matchOffset: 200,
      truncated: false,
      complete: true,
      hasMore: false,
      encoding: "utf8",
      content: "201: hit-201",
    };
  };
  const p1 = await nodeRead.execute("gp1", { node: cfg.name, path: "/logs", grep: "hit-" }, undefined, undefined, ctx);
  assert.equal(p1.isError, false);
  assert.equal("matchOffset" in seenBodies.at(-1).body, false, "matchOffset=0 must be omitted on wire");
  assert.match((p1.content[0] as any).text, /200 matches shown, 3 files scanned.*continue with matchOffset: 200/);
  assert.match((p1.content[0] as any).text, /skipped_oversized_file/);

  const p2 = await nodeRead.execute("gp2", { node: cfg.name, path: "/logs", grep: "hit-", matchOffset: 200 }, undefined, undefined, ctx);
  assert.equal(p2.isError, false);
  assert.equal(seenBodies.at(-1).body.matchOffset, 200);
  assert.match((p2.content[0] as any).text, /15 matches, from match #200, 3 files scanned\) — complete/);

  // 2. Zero-progress hasMore (nextMatchOffset <= reqOffset) must NEVER print a looping continue hint.
  grepResponder = (body) => ({
    path: body.path,
    matches: 0,
    filesScanned: 1,
    truncated: true,
    complete: false,
    hasMore: true,
    truncationReason: "output_budget",
    partialReasons: ["output_budget"],
    encoding: "utf8",
    content: "",
  });
  const zeroProgress = await nodeRead.execute("gp-zero", { node: cfg.name, path: "/logs/a.log", grep: "hit-" }, undefined, undefined, ctx);
  assert.doesNotMatch((zeroProgress.content[0] as any).text, /continue with matchOffset/);
  assert.match((zeroProgress.content[0] as any).text, /output budget too small/);

  // 2b. Non-hasMore partial grep preserves output_budget alongside earlier soft reasons (e.g. skipped_oversized_file),
  //     and max_match_offset ceiling renders a non-looping narrow-scope hint.
  grepResponder = (body) => ({
    path: body.path,
    matches: 1,
    filesScanned: 2,
    truncated: true,
    complete: false,
    hasMore: false,
    truncationReason: "skipped_oversized_file",
    partialReasons: ["skipped_oversized_file", "output_budget"],
    encoding: "utf8",
    content: "3: hit-1",
  });
  const softPartial = await nodeRead.execute("gp-soft-partial", { node: cfg.name, path: "/logs", grep: "hit-" }, undefined, undefined, ctx);
  assert.match((softPartial.content[0] as any).text, /partial \(skipped_oversized_file, output_budget\)/);

  grepResponder = (body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 1,
    matchOffset: 100_000,
    truncated: true,
    complete: false,
    hasMore: true,
    truncationReason: "max_match_offset",
    partialReasons: ["max_match_offset"],
    encoding: "utf8",
    content: "100001: hit",
  });
  const ceilingHit = await nodeRead.execute("gp-ceil", { node: cfg.name, path: "/logs/big.log", grep: "hit", matchOffset: 100_000 }, undefined, undefined, ctx);
  assert.match((ceilingHit.content[0] as any).text, /matchOffset ceiling reached — narrow path\/pattern/);
  assert.doesNotMatch((ceilingHit.content[0] as any).text, /continue with matchOffset/);

  // 2c. resultRef grep pagination capability ordering: missing result-grep-v1 reports result-grep-v1 first,
  //     whereas having result-grep-v1 without grep-pagination-v1 reports grep-pagination-v1.
  caps = ["command-journal-v1", "persistent-results-v1", "read-lines-grep-v1", "read-completeness-v1", "text-encoding-v1"];
  invalidateNodeHealthCache(cfg);
  const missingResultGrep = await nodeRead.execute("gp-res-nogrep", { resultRef: { node: cfg.name, id: "r1" }, grep: "hit", matchOffset: 50 }, undefined, undefined, ctx);
  assert.equal(missingResultGrep.isError, true);
  assert.match((missingResultGrep.content[0] as any).text, /does not support resultRef grep/);
  assert.doesNotMatch((missingResultGrep.content[0] as any).text, /grep-pagination-v1/);

  caps = ["command-journal-v1", "persistent-results-v1", "result-grep-v1", "read-lines-grep-v1", "read-completeness-v1", "text-encoding-v1"];
  invalidateNodeHealthCache(cfg);
  const missingResultPage = await nodeRead.execute("gp-res-nopage", { resultRef: { node: cfg.name, id: "r1" }, grep: "hit", matchOffset: 50 }, undefined, undefined, ctx);
  assert.equal(missingResultPage.isError, true);
  assert.match((missingResultPage.content[0] as any).text, /grep-pagination-v1/);

  caps = [
    "command-journal-v1",
    "persistent-results-v1",
    "result-grep-v1",
    "read-lines-grep-v1",
    "read-completeness-v1",
    "grep-pagination-v1",
    "text-encoding-v1",
  ];
  invalidateNodeHealthCache(cfg);
  grepResponder = (body) => ({
    section: "stdout",
    matches: 5,
    matchOffset: 50,
    truncated: false,
    complete: true,
    hasMore: false,
    encoding: "utf8",
    content: "51: hit-51",
  });
  const resPage = await nodeRead.execute("gp-res-ok", { resultRef: { node: cfg.name, id: "r1" }, grep: "hit", matchOffset: 50 }, undefined, undefined, ctx);
  assert.equal(resPage.isError, false);
  assert.equal(seenBodies.at(-1).url, "/result/read");
  assert.equal(seenBodies.at(-1).body.matchOffset, 50);
  assert.match((resPage.content[0] as any).text, /5 matches, from match #50\) — complete/);

  // 3. Oversized grep response retries via fitReadPage (halving maxBytes) instead of emitting stale "— complete" header!
  const requestedMaxBytes: number[] = [];
  grepResponder = (body) => {
    requestedMaxBytes.push(body.maxBytes);
    if (body.maxBytes > 12_288) {
      return {
        path: body.path,
        matches: 10,
        filesScanned: 1,
        truncated: false,
        complete: true,
        hasMore: false,
        encoding: "utf8",
        content: '"'.repeat(20_000), // JSON-escaped > 40 KiB!
      };
    }
    return {
      path: body.path,
      matches: 4,
      filesScanned: 1,
      truncated: true,
      complete: false,
      hasMore: true,
      nextMatchOffset: 4,
      truncationReason: "output_budget",
      partialReasons: ["output_budget"],
      encoding: "utf8",
      content: "1: short",
    };
  };
  const retried = await nodeRead.execute("gp-retry", { node: cfg.name, path: "/logs/q.log", grep: "q" }, undefined, undefined, ctx);
  assert.equal(retried.isError, false);
  assert.ok(requestedMaxBytes.length >= 2 && requestedMaxBytes[1] < requestedMaxBytes[0], `expected fitReadPage to halve maxBytes, got ${requestedMaxBytes}`);
  assert.match((retried.content[0] as any).text, /4 matches shown.*continue with matchOffset: 4/);

  // 4. Legacy node lacking grep-pagination-v1 fails closed on matchOffset > 0, and suppresses spurious tailLines "— truncated"
  //    ONLY when no single-line truncation occurred!
  caps = ["command-journal-v1", "persistent-results-v1", "result-grep-v1", "read-lines-grep-v1", "read-completeness-v1", "text-encoding-v1"];
  invalidateNodeHealthCache(cfg);
  const legacyDenied = await nodeRead.execute("gp-legacy", { node: cfg.name, path: "/logs", grep: "hit-", matchOffset: 200 }, undefined, undefined, ctx);
  assert.equal(legacyDenied.isError, true);
  assert.match((legacyDenied.content[0] as any).text, /grep-pagination-v1/);

  grepResponder = (body) => ({
    path: body.path,
    bytes: 500,
    encoding: "utf8",
    sourceEncoding: "utf8",
    bom: false,
    lineNumbered: true,
    startLine: 41,
    endLine: 50,
    totalLines: 50,
    truncated: true,
    content: "41: a\n50: b",
  });
  const legacyCleanTail = await nodeRead.execute("tail-leg-clean", { node: cfg.name, path: "/logs/a.log", tailLines: 10 }, undefined, undefined, ctx);
  assert.doesNotMatch((legacyCleanTail.content[0] as any).text, /— truncated/);

  grepResponder = (body) => ({
    path: body.path,
    bytes: 50000,
    encoding: "utf8",
    sourceEncoding: "utf8",
    bom: false,
    lineNumbered: true,
    startLine: 10,
    endLine: 10,
    totalLines: 10,
    truncated: true,
    content: "10: xxxxx ... [line truncated]",
  });
  const legacyClippedTail = await nodeRead.execute("tail-leg-clip", { node: cfg.name, path: "/logs/mega.log", tailLines: 1 }, undefined, undefined, ctx);
  assert.match((legacyClippedTail.content[0] as any).text, /— truncated/);

  // 5. Validation guards on flattened node_read.parameters (both MCP and execute).
  for (const invalid of [
    {},
    { node: "n" },
    { path: "/a" },
    { resultRef: { node: "", id: "r1" } },
    { resultRef: { node: "n", id: "r1" }, node: "n" },
    { resultRef: { node: "n", id: "r1" }, limit: 65536 },
    { node: "n", path: "/a", matchOffset: 10 },
    { node: "n", path: "/a", grep: "x", matchOffset: 100_001 },
  ]) {
    const err = validateToolArguments(nodeRead, invalid);
    assert.ok(typeof err === "string" && err.length > 0, `expected error for ${JSON.stringify(invalid)}`);
    assert.doesNotMatch(err, /recovery/);
  }
});

test("node_read directory grep surfaces actionable sourceEncoding hints for file_decode_failed without altering metadata", async (t) => {
  let caps = [
    "command-journal-v1",
    "persistent-results-v1",
    "result-grep-v1",
    "read-lines-grep-v1",
    "read-completeness-v1",
    "grep-pagination-v1",
    "text-encoding-v1",
  ];
  let responder: (url: string, body: any) => any = () => ({});

  const cfg = await startMockNodeServer(t, "grep-decode-hint", (req, res, body) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, hostname: "h", os: "darwin", arch: "arm64", version: "0.4.0", capabilities: caps }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responder(req.url ?? "", body)));
  });

  setNodesConfigProvider(() => ({ nodes: [cfg] }));
  t.after(() => setNodesConfigProvider(undefined));
  invalidateNodeHealthCache(cfg);

  const lanes = createCommandLanes();
  const nodeRead: any = createFileTools(lanes).node_read;
  const ctx = createHecatosToolContext({ sessionId: "s-grep-decode-hint" });

  // 1. Default/auto sourceEncoding normalization matrix (omitted, "", "  ", "auto", " AUTO ", "_AUTO_") + metadata/MCP/budget parity.
  responder = (_url, body) => ({
    path: body.path,
    matches: 2,
    filesScanned: 3,
    truncated: true,
    complete: false,
    hasMore: false,
    truncationReason: "file_decode_failed",
    partialReasons: ["file_decode_failed"],
    encoding: "utf8",
    content: "good.txt:2: needle",
  });
  for (const sourceEncoding of [undefined, "", "  ", "auto", " AUTO ", "_AUTO_", "-auto-", 123]) {
    const params: Record<string, unknown> = { node: cfg.name, path: "/logs", grep: "needle" };
    if (sourceEncoding !== undefined) params.sourceEncoding = sourceEncoding;
    const res = await nodeRead.execute("gd-auto", params, undefined, undefined, ctx);
    assert.equal(res.isError, false);
    const text = (res.content[0] as any).text as string;
    assert.match(text, /\) — partial \(file_decode_failed; try sourceEncoding e\.g\. gbk\/utf16le\)\n/);
    const metaText = (res.content[1] as any).text as string;
    assert.equal(
      metaText,
      '[node_read metadata] {"path":"/logs","encoding":"utf8","hasMore":false,"truncated":true,"truncationReason":"file_decode_failed","completeness":"partial","matches":2,"filesScanned":3,"partialReasons":["file_decode_failed"]}',
    );
    assert.deepEqual((res.details as any).partialReasons, ["file_decode_failed"]);
    assert.equal((res.details as any).truncationReason, "file_decode_failed");
    assert.ok(modelResultBytes(res.content) <= MODEL_RESULT_BYTES);
    const mcpRes = formatMcpToolResult("node_read", res);
    assert.equal((mcpRes.content[0] as any).text, text);
  }

  // 2. Explicit non-auto sourceEncoding (including explicit "utf8"/"UTF-8" and "gbk") suggests trying another encoding or narrowing path,
  //    and never interpolates the caller's raw value.
  for (const sourceEncoding of ["gbk", "utf8", "UTF-8", "utf16le", "latin-1\nINJECT"]) {
    const res = await nodeRead.execute("gd-explicit", { node: cfg.name, path: "/logs", grep: "needle", sourceEncoding }, undefined, undefined, ctx);
    assert.equal(res.isError, false);
    const header = ((res.content[0] as any).text as string).split("\n")[0];
    assert.match(header, /\) — partial \(file_decode_failed; try another sourceEncoding or narrow path\)$/);
    assert.doesNotMatch(header, /gbk\/utf16le/);
    assert.doesNotMatch(header, /INJECT/);
  }

  // 3. Multi-reason attribution and deduplication (including duplicate entries in partialReasons).
  responder = (_url, body) => ({
    path: body.path,
    matches: 1,
    filesScanned: 5,
    truncated: true,
    complete: false,
    hasMore: false,
    truncationReason: "skipped_oversized_file",
    partialReasons: ["skipped_oversized_file", "file_decode_failed", "file_decode_failed"],
    encoding: "utf8",
    content: "a.txt:1: needle",
  });
  const multiReason = await nodeRead.execute("gd-multi", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.match(
    ((multiReason.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(skipped_oversized_file, file_decode_failed; for file_decode_failed, try sourceEncoding e\.g\. gbk\/utf16le\)$/,
  );

  // 4. hasMore: true combinations (nextMatchOffset, max_match_offset, output_budget, multi-extra, and truncationReason-only).
  responder = (_url, body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 4,
    truncated: true,
    complete: false,
    hasMore: true,
    nextMatchOffset: 200,
    truncationReason: "max_matches",
    partialReasons: ["file_decode_failed", "max_matches"],
    encoding: "utf8",
    content: "a.txt:1: needle",
  });
  const hasMoreSingle = await nodeRead.execute("gd-more-single", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.match(
    ((hasMoreSingle.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(more available — continue with matchOffset: 200; also partial: file_decode_failed; try sourceEncoding e\.g\. gbk\/utf16le separately\)$/,
  );

  responder = (_url, body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 4,
    truncated: true,
    complete: false,
    hasMore: true,
    nextMatchOffset: 200,
    truncationReason: "max_matches",
    partialReasons: ["skipped_oversized_file", "file_decode_failed", "max_matches"],
    encoding: "utf8",
    content: "a.txt:1: needle",
  });
  const hasMoreMulti = await nodeRead.execute("gd-more-multi", { node: cfg.name, path: "/logs", grep: "needle", sourceEncoding: "gbk" }, undefined, undefined, ctx);
  assert.match(
    ((hasMoreMulti.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(more available — continue with matchOffset: 200; also partial: skipped_oversized_file, file_decode_failed; for file_decode_failed, try another sourceEncoding or narrow path separately\)$/,
  );

  responder = (_url, body) => ({
    path: body.path,
    matches: 0,
    filesScanned: 2,
    truncated: true,
    complete: false,
    hasMore: true,
    truncationReason: "file_decode_failed",
    encoding: "utf8",
    content: "",
  });
  const hasMoreReasonOnly = await nodeRead.execute("gd-more-reason-only", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.match(
    ((hasMoreReasonOnly.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(output budget too small for next match — reduce contextLines or narrow path\/pattern; also partial: file_decode_failed; try sourceEncoding e\.g\. gbk\/utf16le separately\)$/,
  );

  responder = (_url, body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 2,
    matchOffset: 100_000,
    truncated: true,
    complete: false,
    hasMore: true,
    truncationReason: "max_match_offset",
    encoding: "utf8",
    content: "100001: needle",
  });
  const ceilingReasonOnly = await nodeRead.execute("gd-ceil-reason-only", { node: cfg.name, path: "/logs", grep: "needle", matchOffset: 100_000 }, undefined, undefined, ctx);
  assert.match(
    ((ceilingReasonOnly.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(matchOffset ceiling reached — narrow path\/pattern\)$/,
  );

  responder = (_url, body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 2,
    matchOffset: 100_000,
    truncated: true,
    complete: false,
    hasMore: true,
    truncationReason: "max_match_offset",
    partialReasons: ["file_decode_failed", "max_match_offset"],
    encoding: "utf8",
    content: "100001: needle",
  });
  const ceilingWithDecode = await nodeRead.execute("gd-ceil-decode", { node: cfg.name, path: "/logs", grep: "needle", matchOffset: 100_000 }, undefined, undefined, ctx);
  assert.match(
    ((ceilingWithDecode.content[0] as any).text as string).split("\n")[0],
    /\) — partial \(matchOffset ceiling reached — narrow path\/pattern; also partial: file_decode_failed; try sourceEncoding e\.g\. gbk\/utf16le separately\)$/,
  );

  // 5. Negative guards: resultRef grep never emits sourceEncoding hint; complete responses never emit hint;
  //    nodes lacking text-encoding-v1 never emit sourceEncoding hint.
  responder = () => ({
    section: "stdout",
    matches: 1,
    truncated: true,
    complete: false,
    hasMore: false,
    truncationReason: "file_decode_failed",
    partialReasons: ["file_decode_failed"],
    encoding: "utf8",
    content: "1: needle",
  });
  const resRefGrep = await nodeRead.execute("gd-resref", { resultRef: { node: cfg.name, id: "r1" }, grep: "needle" }, undefined, undefined, ctx);
  assert.equal(resRefGrep.isError, false);
  const resRefHeader = ((resRefGrep.content[0] as any).text as string).split("\n")[0];
  assert.match(resRefHeader, /\) — partial \(file_decode_failed\)$/);
  assert.doesNotMatch(resRefHeader, /sourceEncoding/);

  responder = (_url, body) => ({
    path: body.path,
    matches: 1,
    filesScanned: 1,
    truncated: false,
    complete: true,
    hasMore: false,
    truncationReason: "file_decode_failed",
    encoding: "utf8",
    content: "1: needle",
  });
  const completeGrep = await nodeRead.execute("gd-complete", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.match(((completeGrep.content[0] as any).text as string).split("\n")[0], /\) — complete$/);

  caps = ["command-journal-v1", "read-lines-grep-v1", "read-completeness-v1"];
  invalidateNodeHealthCache(cfg);
  responder = (_url, body) => ({
    path: body.path,
    matches: 1,
    filesScanned: 2,
    truncated: true,
    complete: false,
    hasMore: false,
    truncationReason: "file_decode_failed",
    partialReasons: ["file_decode_failed"],
    encoding: "utf8",
    content: "a.txt:1: needle",
  });
  const noTextEncodingCap = await nodeRead.execute("gd-no-cap", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.equal(noTextEncodingCap.isError, false);
  const noCapHeader = ((noTextEncodingCap.content[0] as any).text as string).split("\n")[0];
  assert.match(noCapHeader, /\) — partial \(file_decode_failed\)$/);
  assert.doesNotMatch(noCapHeader, /sourceEncoding/);

  responder = (_url, body) => ({
    path: body.path,
    matches: 200,
    filesScanned: 4,
    truncated: true,
    complete: false,
    hasMore: true,
    nextMatchOffset: 200,
    truncationReason: "max_matches",
    partialReasons: ["file_decode_failed", "max_matches"],
    encoding: "utf8",
    content: "a.txt:1: needle",
  });
  const noCapHasMore = await nodeRead.execute("gd-no-cap-more", { node: cfg.name, path: "/logs", grep: "needle" }, undefined, undefined, ctx);
  assert.equal(noCapHasMore.isError, false);
  const noCapMoreHeader = ((noCapHasMore.content[0] as any).text as string).split("\n")[0];
  assert.match(noCapMoreHeader, /\) — partial \(more available — continue with matchOffset: 200; also partial: file_decode_failed\)$/);
  assert.doesNotMatch(noCapMoreHeader, /sourceEncoding/);
});

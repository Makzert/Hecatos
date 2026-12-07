import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getNode, getNodesConfigProvider, loadConfig } from "../gateway/nodes-config.ts";
import { getBootstrapConfig, mutateConfig } from "../gateway/onboarding/config.ts";
import { MAX_BOOTSTRAP_INVITES } from "../gateway/onboarding/server.ts";
import { startEmbeddedBrain } from "./embedded-brain.ts";
import { ManagedBrainHost, parseHostArgs } from "./host.ts";
import { createBrainHostServer } from "./host-server.ts";
import {
  isDirectGatewayExecution,
  isExplicitWaitGatewayExecution,
  withDirectGatewayContext,
} from "./managed-runtime.ts";
import {
  MCP_CTRL_SESSION_PREFIX,
  MCP_EXEC_SESSION_PREFIX,
  reconcileMcpExecSession,
  resolveMcpMutationTargetNode,
} from "./mcp-fencing.ts";
import { MemoryBrainStageStore } from "./memory-brain-store.ts";
import { stageHash, type Stage } from "./stage-store.ts";
import { createCaAwareFetch, createEnvHecatosFetch, createHecatosFetch } from "./tls-fetch.ts";

const stubLlmProvider = {
  getModel: () =>
    ({
      id: "m1",
      name: "m1",
      provider: "p1",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    }) as any,
  listModels: () => [],
  listAvailableModels: async () => [],
  checkAuth: async () => true,
  getAuth: async () => undefined,
  getSupportedThinkingLevels: () => ["off"] as const,
  stream: () => {
    throw new Error("unused");
  },
};


test("H-6 & P0-6: transfer upload part+abort double failure triggers NodeOutcomeUnknownError without overwriting /commit error", async (t) => {
  const { uploadLocalFileToNode } = await import("../gateway/transfer.ts");
  const { StageCoordinator } = await import("./stage-coordinator.ts");
  const {
    NodeOutcomeUnknownError,
    registerSessionExecution,
    registerSessionStageCoordinator,
    unregisterSessionStageCoordinator,
    withToolStageContext,
  } = await import("./managed-runtime.ts");

  const dir = await mkdtemp(join(tmpdir(), "hecatos-transfer-abort-"));
  const filePath = join(dir, "sample.bin");
  const payload = Buffer.from("hello-upload-fence");
  await writeFile(filePath, payload);
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(payload).digest("hex");

  let mode: "part-abort-fail" | "commit-unknown" = "part-abort-fail";
  let abortHits = 0;
  const fakeNode = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, journalEpoch: "ep-t", capabilities: ["journal-epoch-v1", "persistent-results-v1"] }));
        return;
      }
      if (req.url === "/transfer/upload/start") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ uploadId: "up-1" }));
        return;
      }
      if (req.url === "/transfer/upload/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ranges: [] }));
        return;
      }
      if (req.url === "/transfer/upload/part") {
        if (mode === "part-abort-fail") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "part failed" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/transfer/upload/commit") {
        // Return 500 without terminal journal result -> triggers markNodeOutcomeUnknown on /commit!
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "commit lost ack" }));
        return;
      }
      if (req.url === "/transfer/upload/abort") {
        abortHits++;
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "abort failed" }));
        return;
      }
      res.writeHead(200);
      res.end("{}");
    });
  });
  fakeNode.listen(0, "127.0.0.1");
  await once(fakeNode, "listening");
  const nodeCfg = { name: "up-node", url: `http://127.0.0.1:${(fakeNode.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" as const };

  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await host.start();
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
  process.env.HECATOS_MANAGED_BRAIN = "1";

  t.after(async () => {
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    fakeNode.closeAllConnections();
    await new Promise<void>((r) => fakeNode.close(() => r()));
    await host.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const sid = "sess-upload-fence";
  await store.createSession(sid, {}, host.runtime.ownerToken!);
  const coord = new StageCoordinator(store, host.runtime.ownerToken!);
  coord.observeCommittedHead(sid, "main", 0);
  registerSessionStageCoordinator(sid, coord);
  const unregExec = registerSessionExecution(sid, { assertReady: host.runtime.assertExecution, recovering: false });

  try {
    // 1. Part fails + Abort fails -> MUST throw NodeOutcomeUnknownError carrying startOperationRef!
    mode = "part-abort-fail";
    const call1 = "tc-up-1";
    await coord.commit(sid, "main", "tool_call", { toolCallId: "up1", toolName: "node_upload" }, undefined, call1);
    let caught1: any;
    try {
      await withToolStageContext(sid, "up1", () => uploadLocalFileToNode(nodeCfg, filePath, "/remote/a", payload.length, sha, undefined, { commandId: "c-up-1", commandSessionId: sid, executionStreamId: "st-up", commandSeq: 1 }), call1);
    } catch (e) {
      caught1 = e;
    }
    assert.ok(caught1 instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on part+abort double failure, got ${caught1}`);
    assert.ok(caught1.operationRef, "part+abort failure must preserve startOperationRef");
    assert.equal(abortHits, 1);

    // 2. /commit triggers NodeOutcomeUnknownError -> finally MUST NOT call /abort or overwrite commit's operationRef!
    mode = "commit-unknown";
    abortHits = 0;
    const call2 = "tc-up-2";
    await coord.commit(sid, "main", "tool_call", { toolCallId: "up2", toolName: "node_upload" }, undefined, call2);
    let caught2: any;
    try {
      await withToolStageContext(sid, "up2", () => uploadLocalFileToNode(nodeCfg, filePath, "/remote/b", payload.length, sha, undefined, { commandId: "c-up-2", commandSessionId: sid, executionStreamId: "st-up", commandSeq: 2 }), call2);
    } catch (e) {
      caught2 = e;
    }
    assert.ok(caught2 instanceof NodeOutcomeUnknownError);
    assert.equal(abortHits, 0, "finally must NOT call /abort when /commit already marked outcome unknown");
    const commitReqStage = (await store.readStages(sid, "main")).find(
      (s) => s.stage.kind === "node_request" && (s.stage.payload as any)?.pathname === "/transfer/upload/commit",
    );
    assert.equal(caught2.operationRef, commitReqStage?.stage.stageId, "commit operationRef must NOT be overwritten");
  } finally {
    unregisterSessionStageCoordinator(sid, coord);
    unregExec();
  }
});

test("H-NEW-1 (Pillar 1): transfer upload/download lifecycle preserves deterministic 4xx, handles 409 conflict, isolates AbortSignal cleanup, and verifies 404 via /command/status + epoch", async (t) => {
  const { uploadLocalFileToNode, downloadTransferToLocal } = await import("../gateway/transfer.ts");
  const { NodeHttpError, NodeTransportError, withNodeRequestSignal } = await import("../gateway/node-client.ts");
  const { getNodesConfigProvider, setNodesConfigProvider } = await import("../gateway/nodes-config.ts");
  const { executeRecovery, observeOperation } = await import("../gateway/recovery.ts");
  const { recoveryOperations, setOriginalRecoveryCalls, clearOriginalRecoveryCalls } = await import("./recovery-actions.ts");
  const { StageCoordinator } = await import("./stage-coordinator.ts");
  const {
    NodeOutcomeUnknownError,
    registerSessionExecution,
    registerSessionStageCoordinator,
    sessionIsRecovering,
    unregisterSessionStageCoordinator,
    withToolStageContext,
  } = await import("./managed-runtime.ts");

  const dir = await mkdtemp(join(tmpdir(), "hecatos-h-new-1-"));
  const filePath = join(dir, "payload.bin");
  const payload = Buffer.from("pillar-1-transfer-lifecycle-payload");
  await writeFile(filePath, payload);
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(payload).digest("hex");

  type CaseMode =
    | "commit-422"
    | "commit-409-conflict"
    | "commit-404-status-unknown"
    | "caller-abort-upload-start"
    | "caller-abort-upload"
    | "abort-404-status-unknown"
    | "abort-404-epoch-mismatch"
    | "abort-404-status-failed"
    | "caller-abort-download";

  let mode: CaseMode = "commit-422";
  let uploadStartHits = 0;
  let abortHits = 0;
  let jobCancelHits = 0;
  let commandStatusHits = 0;
  let commandReconcileHits = 0;
  let downloadCloseHits = 0;
  let commitStatusCode = 422;
  let liveStartAbortUploadId: string | undefined;
  let commandStatusStartAbort = "running";
  let startAbortCommandStatus404 = false;
  let onUploadStartEntered: (() => void) | undefined;
  let onUploadPartEntered: (() => void) | undefined;
  let onDownloadChunkEntered: (() => void) | undefined;
  const fakeNode = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, journalEpoch: "ep-v1", capabilities: ["journal-epoch-v1", "persistent-results-v1"] }));
        return;
      }
      if (req.url === "/transfer/upload/start") {
        uploadStartHits++;
        if (mode === "caller-abort-upload-start") {
          liveStartAbortUploadId = "up-h1";
          commandStatusStartAbort = "running";
          const timer = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ uploadId: "up-h1" }));
            }
          }, 5_000);
          timer.unref?.();
          res.once("close", () => clearTimeout(timer));
          const triggerAbort = onUploadStartEntered;
          onUploadStartEntered = undefined;
          triggerAbort?.();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ uploadId: "up-h1" }));
        return;
      }
      if (req.url === "/transfer/upload/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ranges: [] }));
        return;
      }
      if (req.url === "/transfer/upload/part") {
        if (mode === "caller-abort-upload") {
          const timer = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          }, 5_000);
          timer.unref?.();
          res.once("close", () => clearTimeout(timer));
          const triggerAbort = onUploadPartEntered;
          onUploadPartEntered = undefined;
          triggerAbort?.();
          return;
        }
        if (mode === "abort-404-status-unknown" || mode === "abort-404-epoch-mismatch" || mode === "abort-404-status-failed") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "part rejected" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/transfer/upload/commit") {
        if (mode === "commit-422") {
          res.writeHead(commitStatusCode, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sha256 mismatch", status: "failed" }));
          return;
        }
        if (mode === "commit-409-conflict") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "journal terminal conflict", errorCode: "command_journal_conflict", status: "canceled" }));
          return;
        }
        if (mode === "commit-404-status-unknown") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown upload after restart" }));
          return;
        }
      }
      if (req.url === "/transfer/upload/abort") {
        abortHits++;
        if (mode === "abort-404-status-unknown" || mode === "abort-404-epoch-mismatch" || mode === "abort-404-status-failed") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown upload" }));
          return;
        }
        if (body.uploadId === liveStartAbortUploadId) {
          liveStartAbortUploadId = undefined;
          commandStatusStartAbort = "canceled";
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ aborted: true }));
        return;
      }
      if (req.url === "/command/status") {
        commandStatusHits++;
        if (mode === "caller-abort-upload-start" && startAbortCommandStatus404) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unknown command" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        if (mode === "abort-404-status-unknown" || mode === "commit-404-status-unknown") {
          res.end(JSON.stringify({ status: "unknown", journalEpoch: "ep-v1" }));
        } else if (mode === "abort-404-epoch-mismatch") {
          res.end(JSON.stringify({ status: "failed", journalEpoch: "ep-restarted-v2" }));
        } else if (mode === "caller-abort-upload-start") {
          res.end(JSON.stringify({
            status: commandStatusStartAbort,
            journalEpoch: "ep-v1",
            ...(liveStartAbortUploadId ? { uploadId: liveStartAbortUploadId, native: { uploadId: liveStartAbortUploadId } } : {}),
          }));
        } else {
          res.end(JSON.stringify({ status: "failed", journalEpoch: "ep-v1" }));
        }
        return;
      }
      if (req.url === "/command/reconcile") {
        commandReconcileHits++;
        liveStartAbortUploadId = undefined;
        commandStatusStartAbort = String(body.reconcileStatus ?? "canceled");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: commandStatusStartAbort, commandId: body.commandId }));
        return;
      }
      if (req.url === "/job/cancel") {
        jobCancelHits++;
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown job" }));
        return;
      }
      if (req.url === "/transfer/download/start") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ downloadId: "dl-abort-1", totalBytes: payload.length, sha256: sha }));
        return;
      }
      if (req.url === "/transfer/download/chunk") {
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: payload.toString("base64") }));
          }
        }, 5_000);
        timer.unref?.();
        res.once("close", () => clearTimeout(timer));
        const triggerAbort = onDownloadChunkEntered;
        onDownloadChunkEntered = undefined;
        triggerAbort?.();
        return;
      }
      if (req.url === "/transfer/download/close") {
        downloadCloseHits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ closed: true }));
        return;
      }
      res.writeHead(200);
      res.end("{}");
    });
  });
  fakeNode.listen(0, "127.0.0.1");
  await once(fakeNode, "listening");
  const nodeCfg = { name: "h1-node", url: `http://127.0.0.1:${(fakeNode.address() as any).port}`, token: "t", allowInsecureHttp: true, transport: "legacy-http" as const };

  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await host.start();
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
  process.env.HECATOS_MANAGED_BRAIN = "1";

  t.after(async () => {
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    fakeNode.closeAllConnections();
    await new Promise<void>((r) => fakeNode.close(() => r()));
    await host.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const sid = "sess-h-new-1";
  await store.createSession(sid, {}, host.runtime.ownerToken!);
  const coord = new StageCoordinator(store, host.runtime.ownerToken!);
  coord.observeCommittedHead(sid, "main", 0);
  registerSessionStageCoordinator(sid, coord);
  const unregExec = registerSessionExecution(sid, { assertReady: host.runtime.assertExecution, recovering: false });

  try {
    let seq = 1;
    const runUploadCase = async (tag: string, signal?: AbortSignal, cfgOverride = nodeCfg) => {
      const tcId = `tc-${tag}`;
      await coord.commit(sid, "main", "tool_call", { toolCallId: tag, toolName: "node_upload" }, undefined, tcId);
      const run = () =>
        withToolStageContext(
          sid,
          tag,
          () =>
            uploadLocalFileToNode(cfgOverride, filePath, `/remote/${tag}`, payload.length, sha, undefined, {
              commandId: `cmd-${tag}`,
              commandSessionId: sid,
              executionStreamId: "st-h1",
              commandSeq: seq++,
            }),
          tcId,
        );
      return signal ? withNodeRequestSignal(signal, run) : run();
    };

    // 1. Deterministic 422 on /commit MUST preserve NodeHttpError(422), skip /abort, and NOT poison session!
    mode = "commit-422";
    abortHits = 0;
    let err422: unknown;
    try { await runUploadCase("422"); } catch (e) { err422 = e; }
    assert.ok(err422 instanceof NodeHttpError && err422.status === 422, `expected NodeHttpError(422), got ${err422}`);
    assert.equal(abortHits, 0, "deterministic /commit failure must NOT invoke /abort");

    // 1b. N5 Pre-dispatch abort (MUST run BEFORE Case 2 sets recovering = true!):
    //     Aborting before commitNodeRequest throws NodeTransportError(dispatched === false) without marking NODE_OUTCOME_UNKNOWN / recovering!
    assert.equal(sessionIsRecovering(sid), false);
    uploadStartHits = 0;
    const preAbortAc = new AbortController();
    preAbortAc.abort(new Error("user-aborted-pre-dispatch"));
    let errPreAbort: unknown;
    try { await runUploadCase("pre-abort", preAbortAc.signal); } catch (e) { errPreAbort = e; }
    assert.ok(errPreAbort instanceof NodeTransportError, `expected NodeTransportError on pre-dispatch abort, got ${errPreAbort}`);
    assert.equal(errPreAbort.kind, "caller_aborted");
    assert.equal(errPreAbort.dispatched, false);
    assert.equal(errPreAbort instanceof NodeOutcomeUnknownError, false);
    assert.equal(uploadStartHits, 0, "pre-dispatch abort must not send /transfer/upload/start");
    assert.equal(sessionIsRecovering(sid), false, "pre-dispatch abort must not mark session recovering");
    const preAbortStages = await store.readStages(sid, "main");
    assert.equal(
      preAbortStages.some((s) => s.stage.kind === "node_request" && (s.stage.payload as any)?.callInstanceId === "tc-pre-abort"),
      false,
      "pre-dispatch abort must not commit node_request",
    );

    // 2. 409 command_journal_conflict on /commit MUST mark outcome unknown!
    mode = "commit-409-conflict";
    abortHits = 0;
    let err409: unknown;
    try { await runUploadCase("409"); } catch (e) { err409 = e; }
    assert.ok(err409 instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on command_journal_conflict, got ${err409}`);
    assert.equal(abortHits, 0);

    // 2b. P1-1 regression: /commit 404 + /command/status "unknown" MUST promptly throw NodeOutcomeUnknownError (NOT swallow & sleep 1.5s)!
    mode = "commit-404-status-unknown";
    abortHits = 0;
    commandStatusHits = 0;
    const t404Start = Date.now();
    let errCommit404Unk: unknown;
    try { await runUploadCase("commit-404-unk"); } catch (e) { errCommit404Unk = e; }
    assert.ok(errCommit404Unk instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on /commit 404 + status=unknown, got ${errCommit404Unk}`);
    assert.equal(commandStatusHits, 1, "must stop polling immediately once /command/status reports unknown");
    assert.ok(Date.now() - t404Start < 1000, "must not waste 1.5s retrying after status=unknown");

    // 3. Caller AbortSignal canceling mid-upload MUST STILL deliver /transfer/upload/abort via exitNodeRequestSignal!
    mode = "caller-abort-upload";
    abortHits = 0;
    const ac = new AbortController();
    onUploadPartEntered = () => ac.abort(new Error("user-canceled-upload"));
    let errAbort: unknown;
    try { await runUploadCase("abort", ac.signal); } catch (e) { errAbort = e; } finally { onUploadPartEntered = undefined; }
    assert.ok(!(errAbort instanceof NodeOutcomeUnknownError), `cleanly aborted upload must not poison session, got ${errAbort}`);
    assert.equal(abortHits, 1, "caller abort MUST still send /transfer/upload/abort via exitNodeRequestSignal");

    // 4. /abort 404 + /command/status "unknown" -> MUST trigger NodeOutcomeUnknownError!
    mode = "abort-404-status-unknown";
    abortHits = 0;
    commandStatusHits = 0;
    let err404Unk: unknown;
    try { await runUploadCase("404-unk"); } catch (e) { err404Unk = e; }
    assert.ok(err404Unk instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on 404+unknown, got ${err404Unk}`);
    assert.equal(abortHits, 1);
    assert.equal(commandStatusHits, 1);

    // 5. P1-3 fix: /abort 404 + matching epoch + deterministic status="failed" MUST hit /abort AND /command/status
    //    and preserve the original part failure without poisoning! (Run before epoch-mismatch case so observedEpochs stays clean.)
    mode = "abort-404-status-failed";
    abortHits = 0;
    commandStatusHits = 0;
    let err404Failed: unknown;
    try { await runUploadCase("404-failed"); } catch (e) { err404Failed = e; }
    assert.ok(!(err404Failed instanceof NodeOutcomeUnknownError), `verified terminal failed journal must NOT poison session, got ${err404Failed}`);
    assert.equal(abortHits, 1, "case 5 must actually reach /transfer/upload/abort 404");
    assert.equal(commandStatusHits, 1, "case 5 must actually probe /command/status and observe failed");
    assert.match(String(err404Failed), /part rejected/, "original part error must propagate intact");

    // 6. /abort 404 + epoch mismatch on /command/status -> MUST trigger NodeOutcomeUnknownError (isolated node name)!
    mode = "abort-404-epoch-mismatch";
    abortHits = 0;
    commandStatusHits = 0;
    const epochNodeCfg = { ...nodeCfg, name: "h1-epoch-node" };
    let err404Ep: unknown;
    try { await runUploadCase("404-ep", undefined, epochNodeCfg); } catch (e) { err404Ep = e; }
    assert.ok(err404Ep instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on 404+epoch mismatch, got ${err404Ep}`);
    assert.equal(abortHits, 1);
    assert.equal(commandStatusHits, 1);

    // 7. Caller AbortSignal canceling mid-download MUST STILL deliver /transfer/download/close!
    mode = "caller-abort-download";
    downloadCloseHits = 0;
    const dlAc = new AbortController();
    onDownloadChunkEntered = () => dlAc.abort(new Error("user-canceled-download"));
    try {
      await assert.rejects(() =>
        withNodeRequestSignal(dlAc.signal, () =>
          downloadTransferToLocal(nodeCfg, "/remote/dl.bin", join(dir, "dl.bin"), undefined),
        ),
      );
    } finally {
      onDownloadChunkEntered = undefined;
    }
    assert.equal(downloadCloseHits, 1, "caller abort during download MUST still send /transfer/download/close");

    // 8. N5 Mid-/transfer/upload/start abort (fresh execution registration):
    //    Deterministic abort inside /transfer/upload/start MUST throw NodeOutcomeUnknownError and trigger clean recovery!
    const sidStartAbort = "sess-h-new-1-start-abort";
    await store.createSession(sidStartAbort, {}, host.runtime.ownerToken!);
    coord.observeCommittedHead(sidStartAbort, "main", 0);
    registerSessionStageCoordinator(sidStartAbort, coord);
    const startUnknownEvents: unknown[] = [];
    const unregStartExec = registerSessionExecution(sidStartAbort, {
      assertReady: host.runtime.assertExecution,
      recovering: false,
      onOutcomeUnknown: (err) => {
        startUnknownEvents.push(err);
        setOriginalRecoveryCalls(sidStartAbort, ["tc-start-abort"]);
      },
    });
    const prevNodesProvider = getNodesConfigProvider();
    setNodesConfigProvider(() => ({ nodes: [nodeCfg] }));
    try {
      mode = "caller-abort-upload-start";
      uploadStartHits = 0;
      abortHits = 0;
      jobCancelHits = 0;
      const startAc = new AbortController();
      onUploadStartEntered = () => startAc.abort(new Error("user-canceled-upload-start"));
      await coord.commit(sidStartAbort, "main", "tool_call", { toolCallId: "start-abort", toolName: "node_upload" }, undefined, "tc-start-abort");
      let errStartAbort: unknown;
      try {
        await withNodeRequestSignal(startAc.signal, () =>
          withToolStageContext(
            sidStartAbort,
            "start-abort",
            () =>
              uploadLocalFileToNode(nodeCfg, filePath, "/remote/start-abort", payload.length, sha, undefined, {
                commandId: "cmd-start-abort",
                commandSessionId: sidStartAbort,
                executionStreamId: "st-h1-start",
                commandSeq: 1,
              }),
            "tc-start-abort",
          ),
        );
      } catch (e) {
        errStartAbort = e;
      } finally {
        onUploadStartEntered = undefined;
      }
      assert.ok(errStartAbort instanceof NodeOutcomeUnknownError, `expected NodeOutcomeUnknownError on mid-/transfer/upload/start abort, got ${errStartAbort}`);
      assert.ok(errStartAbort.cause instanceof NodeTransportError && errStartAbort.cause.kind === "caller_aborted" && errStartAbort.cause.dispatched === true);
      assert.ok(typeof errStartAbort.operationRef === "string" && errStartAbort.operationRef.length > 0);
      assert.equal(uploadStartHits, 1);
      assert.equal(abortHits, 1, "managed mid-/start abort finally must clean up live upload via detached fenced /transfer/upload/abort");
      assert.equal(sessionIsRecovering(sidStartAbort), true);
      assert.equal(startUnknownEvents.length, 1);
      const ops = recoveryOperations(await store.readStages(sidStartAbort, "main"), sidStartAbort);
      assert.equal(ops.length, 1);
      assert.equal(ops[0].operationRef, errStartAbort.operationRef);
      assert.equal(ops[0].pathname, "/transfer/upload/start");

      // 8a. Because detached cleanup already aborted the uncommitted upload, recovery observe sees terminal "canceled"
      //     and adopt completes the original node_upload tool_result (isError:true) and exits sessionIsRecovering!
      commandReconcileHits = 0;
      await withToolStageContext(sidStartAbort, "recover-start-abort", async () => {
        const obs = await observeOperation(errStartAbort.operationRef!);
        assert.equal(obs.details.operationRef, errStartAbort.operationRef);
        assert.equal(obs.details.status, "canceled");
        const adoptRes = await executeRecovery("node_upload", {
          recovery: { operationRef: errStartAbort.operationRef!, action: "adopt" },
        });
        assert.equal(adoptRes.isError, true, "adopting a canceled node_upload step must close tool_result with isError:true");
      });
      assert.equal(sessionIsRecovering(sidStartAbort), false, "node_upload recovery adopt of canceled upload must exit recovering");
      assert.equal(recoveryOperations(await store.readStages(sidStartAbort, "main"), sidStartAbort).length, 0);
      assert.equal(jobCancelHits, 0, "upload recovery must NEVER invoke /job/cancel");
      clearOriginalRecoveryCalls(sidStartAbort);

      // 8b. Crash takeover where an upload remained running (with live uploadId, then without live uploadId):
      //     cancel -> observe -> adopt exits recovering in BOTH cases!
      for (const withLiveHandle of [true, false]) {
        const sidCrash = `sess-h-new-1-crash-${withLiveHandle ? "handle" : "reconcile"}`;
        await store.createSession(sidCrash, {}, host.runtime.ownerToken!);
        coord.observeCommittedHead(sidCrash, "main", 0);
        registerSessionStageCoordinator(sidCrash, coord);
        const crashExec = registerSessionExecution(sidCrash, {
          assertReady: host.runtime.assertExecution,
          recovering: true,
        });
        const tcCrash = `tc-crash-${withLiveHandle}`;
        const opCrash = `op-crash-${withLiveHandle}`;
        setOriginalRecoveryCalls(sidCrash, [tcCrash]);
        try {
          abortHits = 0;
          commandReconcileHits = 0;
          jobCancelHits = 0;
          commandStatusStartAbort = "running";
          liveStartAbortUploadId = withLiveHandle ? `up-live-${withLiveHandle}` : undefined;
          await coord.commit(sidCrash, "main", "tool_call", { toolCallId: `call-${withLiveHandle}`, toolName: "node_upload" }, undefined, tcCrash);
          await coord.commit(sidCrash, "main", "node_request", {
            toolCallId: `call-${withLiveHandle}`,
            callInstanceId: tcCrash,
            node: nodeCfg.name,
            targetUrl: nodeCfg.url,
            pathname: "/transfer/upload/start",
            method: "POST",
            serializedBody: JSON.stringify({ path: "/remote/crash", totalBytes: 4, sha256: sha, commandId: `cmd-${withLiveHandle}`, streamId: "st-crash", commandSeq: 1 }),
            journalEpoch: "ep-v1",
          }, undefined, opCrash);

          await withToolStageContext(sidCrash, "recover-crash", async () => {
            await observeOperation(opCrash);
            const cancelRes = await executeRecovery("node_upload", { recovery: { operationRef: opCrash, action: "cancel" } });
            assert.equal(cancelRes.isError, false);
            await observeOperation(opCrash);
            const adoptRes = await executeRecovery("node_upload", { recovery: { operationRef: opCrash, action: "adopt" } });
            assert.equal(adoptRes.isError, true);
          });
          if (withLiveHandle) {
            assert.equal(abortHits, 1, "upload recovery cancel with live uploadId must invoke /transfer/upload/abort");
            assert.equal(commandReconcileHits, 0);
          } else {
            assert.equal(commandReconcileHits, 1, "upload recovery cancel without live uploadId must invoke /command/reconcile");
          }
          assert.equal(jobCancelHits, 0);
          assert.equal(sessionIsRecovering(sidCrash), false, "cancel -> observe -> adopt must exit recovering");
        } finally {
          clearOriginalRecoveryCalls(sidCrash);
          unregisterSessionStageCoordinator(sidCrash, coord);
          crashExec();
        }
      }

      // 9. Direct-mode mid-/transfer/upload/start abort: try/finally probes /command/status and invokes /transfer/upload/abort via exitNodeRequestSignal;
      //    404 from /command/status returns cleanly without poisoning!
      abortHits = 0;
      commandStatusHits = 0;
      commandReconcileHits = 0;
      jobCancelHits = 0;
      startAbortCommandStatus404 = false;
      const directAc = new AbortController();
      onUploadStartEntered = () => directAc.abort(new Error("direct-mode-start-abort"));
      let errDirectAbort: unknown;
      try {
        await withDirectGatewayContext({ allowLocalResources: true }, () =>
          withNodeRequestSignal(directAc.signal, () =>
            uploadLocalFileToNode(nodeCfg, filePath, "/remote/direct-start-abort", payload.length, sha, undefined, {
              commandId: "cmd-direct-start-abort",
              commandSessionId: "direct-sess",
              executionStreamId: "st-direct-start",
              commandSeq: 1,
            }),
          ),
        );
      } catch (e) {
        errDirectAbort = e;
      } finally {
        onUploadStartEntered = undefined;
      }
      assert.ok(errDirectAbort instanceof NodeTransportError && errDirectAbort.kind === "caller_aborted" && errDirectAbort.dispatched === true);
      assert.equal(errDirectAbort instanceof NodeOutcomeUnknownError, false);
      assert.equal(commandStatusHits, 1, "direct-mode mid-/start abort must probe /command/status in finally");
      assert.equal(abortHits, 1, "direct-mode mid-/start abort must cancel live uploadId via /transfer/upload/abort");
      assert.equal(jobCancelHits, 0);

      // Direct-mode mid-/start abort with 404 from /command/status returns cleanly without poisoning
      abortHits = 0;
      commandStatusHits = 0;
      startAbortCommandStatus404 = true;
      const directAc404 = new AbortController();
      onUploadStartEntered = () => directAc404.abort(new Error("direct-mode-start-abort-404"));
      let errDirect404: unknown;
      try {
        await withDirectGatewayContext({ allowLocalResources: true }, () =>
          withNodeRequestSignal(directAc404.signal, () =>
            uploadLocalFileToNode(nodeCfg, filePath, "/remote/direct-start-abort-404", payload.length, sha, undefined, {
              commandId: "cmd-direct-start-abort-404",
              commandSessionId: "direct-sess",
              executionStreamId: "st-direct-start",
              commandSeq: 2,
            }),
          ),
        );
      } catch (e) {
        errDirect404 = e;
      } finally {
        onUploadStartEntered = undefined;
        startAbortCommandStatus404 = false;
      }
      assert.ok(errDirect404 instanceof NodeTransportError && errDirect404.kind === "caller_aborted" && errDirect404.dispatched === true);
      assert.equal(errDirect404 instanceof NodeOutcomeUnknownError, false);
      assert.equal(commandStatusHits, 1);
      assert.equal(abortHits, 0);
    } finally {
      setNodesConfigProvider(prevNodesProvider);
      unregisterSessionStageCoordinator(sidStartAbort, coord);
      unregStartExec();
    }
  } finally {
    unregisterSessionStageCoordinator(sid, coord);
    unregExec();
  }
});

test("Wave 1 HostServer hardening: whitespace/ctrl sessionId 400, Follower forward concurrency 429, and SSE per-session + global subscriber 429", async (t) => {
  const { MAX_FORWARD_INFLIGHT, MAX_SESSION_SSE_SUBSCRIBERS, MAX_SSE_SUBSCRIBERS } = await import("./host-server.ts");

  // 1) Leader HostServer: POST /sessions rejects whitespace/control-char sessionId with 400,
  //    and enforces MAX_SESSION_SSE_SUBSCRIBERS (8) + MAX_SSE_SUBSCRIBERS (64) across /events & /sessions/:id/events.
  const store = new MemoryBrainStageStore();
  const host = new ManagedBrainHost({ store, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await host.start();
  const server = createBrainHostServer(host, "host-tok", undefined, { persistMcpConfig: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await host.stop();
  });

  // POST /sessions rejects leading/trailing whitespace, empty, and control characters with HTTP 400.
  for (const badId of ["", " leading", "trailing ", "mid\nctrl", "mid\x00nul"]) {
    const resp = await fetch(`${baseUrl}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer host-tok" },
      body: JSON.stringify({ sessionId: badId }),
    });
    assert.equal(resp.status, 400, `POST /sessions with sessionId=${JSON.stringify(badId)} must return 400`);
  }

  // Create one real session for SSE per-session limit testing.
  await host.createSession({ model: stubLlmProvider.getModel() }, "sse-cap-sess");

  const openSse = (path: string): Promise<{ status: number; close: () => void }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        `${baseUrl}${path}`,
        { method: "GET", agent: false, headers: { authorization: "Bearer host-tok" } },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            res.resume();
            res.on("end", () => resolve({ status, close: () => {} }));
            return;
          }
          // Wait for first SSE chunk so server has fully subscribed.
          res.once("data", () => {
            resolve({
              status,
              close: () => {
                req.destroy();
                res.destroy();
              },
            });
          });
        },
      );
      req.on("error", reject);
      req.end();
    });

  // Per-session SSE limit (8): 8 connections succeed, 9th returns 429!
  const sessConns: Array<{ close: () => void }> = [];
  for (let i = 0; i < MAX_SESSION_SSE_SUBSCRIBERS; i++) {
    const conn = await openSse("/sessions/sse-cap-sess/events");
    assert.equal(conn.status, 200, `session SSE #${i + 1} should succeed`);
    sessConns.push(conn);
  }
  const sessOverflow = await openSse("/sessions/sse-cap-sess/events");
  assert.equal(sessOverflow.status, 429, "9th SSE subscriber on same session must return 429");

  // Global SSE limit (64) shared across /sessions/:id/events (8 open) + /events (56 more = 64 total)!
  const globalConns: Array<{ close: () => void }> = [];
  const remainingGlobal = MAX_SSE_SUBSCRIBERS - MAX_SESSION_SSE_SUBSCRIBERS;
  for (let i = 0; i < remainingGlobal; i++) {
    const conn = await openSse("/events");
    assert.equal(conn.status, 200, `global SSE #${i + 1} should succeed`);
    globalConns.push(conn);
  }
  const globalOverflow = await openSse("/events");
  assert.equal(globalOverflow.status, 429, "65th global SSE subscriber must return 429");

  // Closing subscribers frees slots cleanly (no leak / no double-decrement)!
  for (const c of [...sessConns, ...globalConns]) c.close();
  let reopened: { status: number; close: () => void } = { status: 0, close: () => {} };
  for (let attempt = 0; attempt < 20; attempt++) {
    reopened = await openSse("/sessions/sse-cap-sess/events");
    if (reopened.status === 200) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(reopened.status, 200, "closing SSE subscribers must release slots");
  reopened.close();
  await new Promise((r) => setTimeout(r, 20));

  // 2) Follower -> Leader forwarding concurrency cap (MAX_FORWARD_INFLIGHT = 64 -> 65th gets 429).
  let releaseUpstream!: () => void;
  const upstreamGate = new Promise<void>((r) => { releaseUpstream = r; });
  let upstreamInflight = 0;
  let allReachedResolve!: () => void;
  const allReached = new Promise<void>((r) => { allReachedResolve = r; });
  const fakeLeader = http.createServer((_req, res) => {
    upstreamInflight++;
    if (upstreamInflight === MAX_FORWARD_INFLIGHT) allReachedResolve();
    void upstreamGate.then(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [] }));
      }
    });
  });
  fakeLeader.listen(0, "127.0.0.1");
  await once(fakeLeader, "listening");
  const fakeLeaderUrl = `http://127.0.0.1:${(fakeLeader.address() as any).port}`;

  const followerStore = new MemoryBrainStageStore();
  const origFollowerLead = followerStore.leadership.bind(followerStore);
  followerStore.leadership = async () => ({
    ...(await origFollowerLead()),
    role: "follower",
    ready: false,
    leaderUrl: "http://leader-raft.local:1",
    leaderHostUrl: fakeLeaderUrl,
  });
  const followerHost = new ManagedBrainHost({ store: followerStore, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await followerHost.start();
  const followerSrv = createBrainHostServer(followerHost, "host-tok", undefined, { persistMcpConfig: false });
  followerSrv.listen(0, "127.0.0.1");
  await once(followerSrv, "listening");
  const followerUrl = `http://127.0.0.1:${(followerSrv.address() as any).port}`;
  t.after(async () => {
    releaseUpstream();
    followerSrv.closeAllConnections?.();
    fakeLeader.closeAllConnections?.();
    await new Promise<void>((r) => followerSrv.close(() => r()));
    await new Promise<void>((r) => fakeLeader.close(() => r()));
    await followerHost.stop();
  });

  const pendingForwards = Array.from({ length: MAX_FORWARD_INFLIGHT }, () =>
    fetch(`${followerUrl}/models`, { headers: { authorization: "Bearer host-tok" } }),
  );
  await allReached;
  const forwardOverflow = await fetch(`${followerUrl}/models`, { headers: { authorization: "Bearer host-tok" } });
  assert.equal(forwardOverflow.status, 429, "65th concurrent follower->leader forward must return HTTP 429");
  releaseUpstream();
  const completed = await Promise.all(pendingForwards);
  assert.ok(completed.every((r) => r.status === 200), "all 64 allowed forwarded requests should complete with 200");
});

test("A-grade [P1-11]: MAX_FORWARD_RESPONSE_BYTES (16 MiB), MAX_BOOTSTRAP_INVITES (64 -> 409), and startEmbeddedBrain env stripping", async (t) => {
  // 1) MAX_FORWARD_RESPONSE_BYTES (16 MiB): both oversized Content-Length and chunked stream > 16 MiB -> Follower returns 502!
  const oversizedLeader = http.createServer((req, res) => {
    if (req.url === "/models?case=content-length") {
      res.writeHead(200, { "content-type": "application/json", "content-length": "17000000" });
      res.end("x".repeat(1024));
      return;
    }
    if (req.url === "/models?case=chunked") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 17; i++) {
        if (res.destroyed) break;
        res.write(chunk);
      }
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  oversizedLeader.listen(0, "127.0.0.1");
  await once(oversizedLeader, "listening");
  const oversizedLeaderUrl = `http://127.0.0.1:${(oversizedLeader.address() as any).port}`;

  const fStore = new MemoryBrainStageStore();
  const origFLead = fStore.leadership.bind(fStore);
  fStore.leadership = async () => ({
    ...(await origFLead()),
    role: "follower",
    ready: false,
    leaderUrl: "http://leader-raft.local:1",
    leaderHostUrl: oversizedLeaderUrl,
  });
  const fHost = new ManagedBrainHost({ store: fStore, compactionIntervalMs: 0, mcpReconcileIntervalMs: 0, llmProvider: stubLlmProvider });
  await fHost.start();
  const fSrv = createBrainHostServer(fHost, "fwd-tok", undefined, { persistMcpConfig: false });
  fSrv.listen(0, "127.0.0.1");
  await once(fSrv, "listening");
  const fUrl = `http://127.0.0.1:${(fSrv.address() as any).port}`;
  t.after(async () => {
    fSrv.closeAllConnections?.();
    oversizedLeader.closeAllConnections?.();
    await new Promise<void>((r) => fSrv.close(() => r()));
    await new Promise<void>((r) => oversizedLeader.close(() => r()));
    await fHost.stop();
  });

  const clResp = await fetch(`${fUrl}/models?case=content-length`, {
    headers: { authorization: "Bearer fwd-tok" },
  });
  assert.equal(clResp.status, 502, "oversized Content-Length > 16 MiB must fail with 502");
  const clJson = (await clResp.json()) as any;
  assert.equal(clJson.error, "leader_forward_failed");
  assert.match(String(clJson.message ?? ""), /exceeded \d+ bytes/i, "Content-Length reject must come from readBoundedResponseBuffer");

  const chunkedResp = await fetch(`${fUrl}/models?case=chunked`, {
    headers: { authorization: "Bearer fwd-tok" },
  });
  assert.equal(chunkedResp.status, 502, "oversized chunked stream > 16 MiB must fail with 502");
  const chunkedJson = (await chunkedResp.json()) as any;
  assert.equal(chunkedJson.error, "leader_forward_failed");
  assert.match(String(chunkedJson.message ?? ""), /exceeded \d+ bytes/i, "chunked overflow reject must come from readBoundedResponseBuffer");

  // 2) MAX_BOOTSTRAP_INVITES (64): 65th POST /onboard/invite returns 409 too_many_bootstrap_invites!
  const invDir = await mkdtemp(join(tmpdir(), "hecatos-invite-cap-"));
  const savedNodesCfgEnv = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = join(invDir, "nodes.json");
  t.after(async () => {
    if (savedNodesCfgEnv === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = savedNodesCfgEnv;
    await rm(invDir, { recursive: true, force: true });
  });

  const probeSrv = http.createServer();
  probeSrv.listen(0, "127.0.0.1");
  await once(probeSrv, "listening");
  const freeOnboardPort = (probeSrv.address() as any).port;
  await new Promise<void>((r) => probeSrv.close(() => r()));

  const inviteStore = new MemoryBrainStageStore();
  const inviteHost = new ManagedBrainHost({
    store: inviteStore,
    agentDir: invDir,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: stubLlmProvider,
  });
  await inviteHost.start();
  const inviteSrv = createBrainHostServer(inviteHost, "inv-tok", undefined, { persistMcpConfig: false });
  inviteSrv.listen(0, "127.0.0.1");
  await once(inviteSrv, "listening");
  const inviteUrl = `http://127.0.0.1:${(inviteSrv.address() as any).port}`;
  t.after(async () => {
    await fetch(`${inviteUrl}/onboard/stop`, {
      method: "POST",
      headers: { authorization: "Bearer inv-tok", "content-type": "application/json" },
      body: "{}",
    }).catch(() => {});
    inviteSrv.closeAllConnections?.();
    await new Promise<void>((r) => inviteSrv.close(() => r()));
    await inviteHost.stop();
  });

  for (let i = 0; i < MAX_BOOTSTRAP_INVITES; i++) {
    const resp = await fetch(`${inviteUrl}/onboard/invite`, {
      method: "POST",
      headers: { authorization: "Bearer inv-tok", "content-type": "application/json" },
      body: JSON.stringify({ port: freeOnboardPort }),
    });
    assert.equal(resp.status, 201, `invite #${i + 1} should succeed with 201`);
  }
  const overflowInvite = await fetch(`${inviteUrl}/onboard/invite`, {
    method: "POST",
    headers: { authorization: "Bearer inv-tok", "content-type": "application/json" },
    body: JSON.stringify({ port: freeOnboardPort }),
  });
  assert.equal(overflowInvite.status, 409, "65th POST /onboard/invite must return 409");
  const overflowJson = (await overflowInvite.json()) as any;
  assert.equal(overflowJson.error, "too_many_bootstrap_invites");

  // 3) startEmbeddedBrain real subprocess env-dump shim verifying all sensitive env vars are stripped!
  const shimDir = await mkdtemp(join(tmpdir(), "hecatos-embed-env-"));
  const stateDir = join(shimDir, "state");
  const dumpFile = join(shimDir, "child-env.json");
  const shimPath = join(shimDir, "fake-brain-service.mjs");
  const shimScript = [
    `#!${process.execPath}`,
    `import { writeFileSync } from "node:fs";`,
    `import http from "node:http";`,
    `writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.env));`,
    `const srv = http.createServer((req, res) => {`,
    `  res.writeHead(200, { "content-type": "application/json" });`,
    `  res.end(JSON.stringify({ clusterId: "hecatos-local", replicaId: "local-1", role: "leader", ready: true, index: 1, term: 1, appliedIndex: 1, protocolVersion: 2, capabilities: ["host-activation-v1"] }));`,
    `});`,
    `srv.listen(0, "127.0.0.1", () => {`,
    `  const port = srv.address().port;`,
    `  process.stdout.write(JSON.stringify({ httpUrl: \`http://127.0.0.1:\${port}\`, raftAddress: "127.0.0.1:0" }) + "\\n");`,
    `});`,
    `const shutdown = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 200).unref(); };`,
    `process.on("SIGTERM", shutdown);`,
    `process.stdin.resume();`,
    `process.stdin.on("end", shutdown);`,
    ``,
  ].join("\n");
  await writeFile(shimPath, shimScript, "utf8");
  await chmod(shimPath, 0o755);

  const sensitiveVars: Record<string, string> = {
    HECATOS_CREDENTIALS_KEY: "00".repeat(32),
    HECATOS_CREDENTIALS_KEY_FILE: "/tmp/secret-key.file",
    BRAIN_HOST_TOKEN: "secret-host-tok",
    NODE_AGENT_TOKEN: "secret-node-tok",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    AWS_SESSION_TOKEN: "aws-sess-secret",
    AZURE_OPENAI_API_KEY: "azure-key-secret",
  };
  const savedEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(sensitiveVars)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(async () => {
    for (const [k, prev] of Object.entries(savedEnv)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    await rm(shimDir, { recursive: true, force: true });
  });

  const embedded = await startEmbeddedBrain({ stateDir, binaryPath: shimPath, startupTimeoutMs: 5_000 });
  try {
    const dumped = JSON.parse(await readFile(dumpFile, "utf8")) as Record<string, string | undefined>;
    assert.ok(typeof dumped.HECATOS_BRAIN_TOKEN === "string" && dumped.HECATOS_BRAIN_TOKEN.length >= 32, "ephemeral HECATOS_BRAIN_TOKEN must be injected");
    for (const key of Object.keys(sensitiveVars)) {
      assert.equal(dumped[key], undefined, `embedded brain child env must strip ${key}`);
    }
  } finally {
    await embedded.close();
  }
});

test("Pure-A [P1-5]: Follower leader-forwarding short-circuits pre-read, mid-read, and post-read client disconnects with zero forwards and zero slot leaks", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { MAX_FORWARD_INFLIGHT } = await import("./host-server.ts");

  let leaderForwardHits = 0;
  const fakeLeader = http.createServer((_req, res) => {
    leaderForwardHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, hits: leaderForwardHits }));
  });
  fakeLeader.listen(0, "127.0.0.1");
  await once(fakeLeader, "listening");
  const fakeLeaderUrl = `http://127.0.0.1:${(fakeLeader.address() as any).port}`;

  const followerStore = new MemoryBrainStageStore();
  const origLead = followerStore.leadership.bind(followerStore);
  followerStore.leadership = async () => ({
    ...(await origLead()),
    role: "follower",
    ready: false,
    leaderUrl: "http://leader-raft.local:1",
    leaderHostUrl: fakeLeaderUrl,
  });
  const followerHost = new ManagedBrainHost({
    store: followerStore,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: stubLlmProvider,
  });
  await followerHost.start();
  const followerSrv = createBrainHostServer(followerHost, "fwd-disc-tok", undefined, { persistMcpConfig: false });
  followerSrv.listen(0, "127.0.0.1");
  await once(followerSrv, "listening");
  const followerPort = (followerSrv.address() as any).port;
  const followerUrl = `http://127.0.0.1:${followerPort}`;
  t.after(async () => {
    followerSrv.closeAllConnections?.();
    fakeLeader.closeAllConnections?.();
    await new Promise<void>((r) => followerSrv.close(() => r()));
    await new Promise<void>((r) => fakeLeader.close(() => r()));
    await followerHost.stop();
  });

  // Path 1: Real http.request sends an incomplete POST body and destroys socket mid-upload.
  await new Promise<void>((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port: followerPort,
      path: "/sessions",
      method: "POST",
      headers: {
        authorization: "Bearer fwd-disc-tok",
        "content-type": "application/json",
        "content-length": "128",
      },
    });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write('{"sessionId":"incomplete');
    setTimeout(() => req.destroy(), 15);
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(leaderForwardHits, 0, "incomplete POST + req.destroy() must never forward to leader");

  // Path 2a: Pre-aborted / destroyed response before readRawForwardBody (directly exercises L489 guard).
  const makeFakeRes = (preDestroyed: boolean) => {
    const res = new EventEmitter() as any;
    res.destroyed = preDestroyed;
    res.writableEnded = false;
    res.writeHeadCalls = 0;
    res.writeHead = () => { res.writeHeadCalls++; };
    res.end = () => { res.writableEnded = true; };
    return res;
  };
  for (let i = 0; i < MAX_FORWARD_INFLIGHT + 2; i++) {
    const fakeReq = new PassThrough() as any;
    fakeReq.method = "POST";
    fakeReq.url = "/sessions";
    fakeReq.headers = {
      authorization: "Bearer fwd-disc-tok",
      "content-type": "application/json",
      host: `127.0.0.1:${followerPort}`,
    };
    fakeReq.socket = new EventEmitter();
    fakeReq.destroyed = false;
    fakeReq.complete = false;
    const fakeRes = makeFakeRes(true);
    followerSrv.emit("request", fakeReq, fakeRes);
    await new Promise((r) => setImmediate(r));
    assert.equal(fakeRes.listenerCount("close"), 0, "response close listener must be cleaned up");
    assert.equal(fakeReq.socket.listenerCount("close"), 0, "socket close listener must be cleaned up");
  }
  assert.equal(leaderForwardHits, 0, "pre-destroyed response must short-circuit with 0 leader forwards");

  // Path 2b (i): Post-read disconnect with ONLY fakeRes.destroyed = true (no "close" event).
  // Strictly falsifies the `|| response.destroyed` branch at host-server.ts:508 (deleting it hits leader).
  {
    const fakeReq = new PassThrough() as any;
    fakeReq.method = "POST";
    fakeReq.url = "/sessions";
    fakeReq.headers = {
      authorization: "Bearer fwd-disc-tok",
      "content-type": "application/json",
      host: `127.0.0.1:${followerPort}`,
    };
    fakeReq.socket = new EventEmitter();
    fakeReq.destroyed = false;
    fakeReq.complete = false;
    const fakeRes = makeFakeRes(false);
    followerSrv.emit("request", fakeReq, fakeRes);
    fakeReq.write(JSON.stringify({ sessionId: "post-read-destroyed-only" }));
    fakeRes.destroyed = true;
    fakeReq.end();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fakeRes.listenerCount("close"), 0, "post-read destroyed disconnect must remove response close listener");
    assert.equal(fakeReq.socket.listenerCount("close"), 0, "post-read destroyed disconnect must remove socket close listener");
    assert.equal(fakeRes.writeHeadCalls, 0, "post-read destroyed disconnect must not write response headers");
  }
  assert.equal(leaderForwardHits, 0, "post-read response.destroyed without close event must short-circuit with 0 leader forwards");

  // Path 2b (ii): Post-read disconnect emitting ONLY "close" while fakeRes.destroyed remains false.
  // Strictly falsifies the `forwardAbort.signal.aborted` branch at host-server.ts:508 (deleting it enters catch and calls writeHead(502)).
  {
    const fakeReq = new PassThrough() as any;
    fakeReq.method = "POST";
    fakeReq.url = "/sessions";
    fakeReq.headers = {
      authorization: "Bearer fwd-disc-tok",
      "content-type": "application/json",
      host: `127.0.0.1:${followerPort}`,
    };
    fakeReq.socket = new EventEmitter();
    fakeReq.destroyed = false;
    fakeReq.complete = false;
    const fakeRes = makeFakeRes(false);
    followerSrv.emit("request", fakeReq, fakeRes);
    fakeReq.write(JSON.stringify({ sessionId: "post-read-close-only" }));
    fakeRes.emit("close");
    fakeReq.end();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fakeRes.listenerCount("close"), 0, "post-read close disconnect must remove response close listener");
    assert.equal(fakeReq.socket.listenerCount("close"), 0, "post-read close disconnect must remove socket close listener");
    assert.equal(fakeRes.writeHeadCalls, 0, "post-read forwardAbort disconnect must short-circuit before upstream fetch and never write 502");
  }
  assert.equal(leaderForwardHits, 0, "post-read close event must short-circuit with 0 leader forwards");

  // Concurrency slots must be completely intact (0 leaks even after > MAX_FORWARD_INFLIGHT disconnects).
  const normalResp = await fetch(`${followerUrl}/models`, {
    headers: { authorization: "Bearer fwd-disc-tok" },
  });
  assert.equal(normalResp.status, 200, "subsequent normal forwarded request must succeed with zero leaked slots");
  assert.equal(leaderForwardHits, 1);
});

test("host-server /health reports mcpSyncError & authoritative=false when ensureMcpSynced fails, and live compaction refresh failure closes SSE stream instead of emitting on stale snapshot", async (t) => {
  const store = new MemoryBrainStageStore();
  const reportedErrors: unknown[] = [];
  const host = new ManagedBrainHost({
    store,
    compactionIntervalMs: 0,
    mcpReconcileIntervalMs: 0,
    llmProvider: stubLlmProvider,
    onError: (err) => {
      reportedErrors.push(err);
    },
  });
  await host.start();
  // Fail listSessions BEFORE createBrainHostServer so initial eager ensureMcpSynced() cannot pre-populate syncedActivationId.
  const origListSessions = store.listSessions.bind(store);
  store.listSessions = async () => {
    throw new Error("simulated mcp sync outage");
  };
  const server = createBrainHostServer(host, "sec-tok", undefined, { persistMcpConfig: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    store.listSessions = origListSessions;
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await host.stop();
  });

  // 1) /health: when ensureMcpSynced() throws, must invoke onError AND return authoritative:false + syncError.
  try {
    const healthFailResp = await fetch(`${baseUrl}/health`, {
      headers: { authorization: "Bearer sec-tok" },
    });
    assert.equal(healthFailResp.status, 200);
    const healthFail = (await healthFailResp.json()) as any;
    assert.equal(healthFail.mcp.authoritative, false, "failed ensureMcpSynced must report authoritative=false");
    assert.equal(healthFail.mcp.enabled, null);
    assert.equal(healthFail.mcp.syncError, "simulated mcp sync outage");
    assert.ok(
      reportedErrors.some((e) => e instanceof Error && e.message.includes("simulated mcp sync outage")),
      "failed ensureMcpSynced must report error via host.options.onError",
    );
  } finally {
    store.listSessions = origListSessions;
  }

  // Positive control: once listSessions recovers, /health returns authoritative=true without syncError.
  const healthOkResp = await fetch(`${baseUrl}/health`, {
    headers: { authorization: "Bearer sec-tok" },
  });
  assert.equal(healthOkResp.status, 200);
  const healthOk = (await healthOkResp.json()) as any;
  assert.equal(healthOk.mcp.authoritative, true);
  assert.equal(healthOk.mcp.syncError, undefined);

  // 2) Live compaction SSE snapshot refresh error: must call onError, close SSE stream, and NEVER emit buffered live events on stale snapshot!
  const sid = "sse-compact-err-sess";
  await host.createSession({ model: stubLlmProvider.getModel() }, sid);
  const sseResp = await fetch(`${baseUrl}/sessions/${sid}/events?format=raw`, {
    headers: { authorization: "Bearer sec-tok" },
  });
  assert.equal(sseResp.status, 200);
  const reader = sseResp.body!.getReader();
  const decoder = new TextDecoder();

  const receivedFrames: any[] = [];
  let buf = "";
  const readUntil = async (pred: () => boolean, timeoutMs = 3_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        new Promise<{ value?: undefined; done: boolean; timedOut: true }>((r) =>
          setTimeout(() => r({ done: false, timedOut: true }), Math.max(10, deadline - Date.now())),
        ),
      ]);
      if ((result as any).timedOut) return false;
      if (result.done) return true;
      buf += decoder.decode(result.value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line) receivedFrames.push(JSON.parse(line.slice(6)));
      }
    }
    return false;
  };

  // Wait for initial snapshot frame.
  await readUntil(() => receivedFrames.length >= 1);
  assert.equal(receivedFrames[0]?.type, "brain_reset");

  // Make recoveryView fail during live compaction refresh.
  const origRecoveryView = store.recoveryView.bind(store);
  store.recoveryView = async () => {
    throw new Error("simulated compaction snapshot failure");
  };
  try {
    const actId = host.runtime.activationId!;
    // Trigger session_compacted, immediately followed by a live event that would buffer while ready=false.
    (host as any).publish({
      type: "session_compacted",
      sessionId: sid,
      leadership: actId,
      sequence: 9001,
      compactedBeforeIndex: 5,
      index: 6,
    });
    (host as any).publish({
      type: "stale_live_event",
      sessionId: sid,
      leadership: actId,
      sequence: 9002,
      text: "must-never-leak-on-stale-snapshot",
    });

    const streamEnded = await readUntil(() => false, 2_000);
    assert.equal(streamEnded, true, "SSE stream must close cleanly when live compaction snapshot refresh fails");
    assert.equal(
      receivedFrames.some((f) => f.type === "stale_live_event"),
      false,
      "buffered live events must NEVER be emitted on a stale snapshot after failed compaction refresh",
    );
    assert.ok(
      reportedErrors.some((e) => e instanceof Error && e.message.includes("simulated compaction snapshot failure")),
      "failed live compaction refresh must report error via host.options.onError",
    );
  } finally {
    store.recoveryView = origRecoveryView;
    await reader.cancel().catch(() => {});
  }
});

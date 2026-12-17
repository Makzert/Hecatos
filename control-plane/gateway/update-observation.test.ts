import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandLanes } from "./command-lanes.ts";
import { MemoryStageStore, StageCommitUnavailableError } from "../brain/stage-store.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { registerSessionExecution, registerSessionStageCoordinator, sessionIsRecovering, unregisterSessionStageCoordinator, withNodeFenceToken } from "../brain/managed-runtime.ts";
import { createHecatosToolContext, HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { createGatewayServices } from "./runtime.ts";
import { registerHecatosGatewayTools } from "./tools/index.ts";
import { configCandidates } from "./nodes-config.ts";
import { BUNDLED_NODE_AGENT_DIR, configFilePath, resolveBootstrapAgentDir } from "./onboarding/config.ts";
import { createOperationsTools } from "./tools/operations.ts";
import { createTransferTools, hasWindowsNtfsStreamSyntax, isWindowsAbsolutePathSyntax, validateDownloadLocalPath } from "./tools/transfer.ts";
import * as updateModule from "./update.ts";
import {
  isValidUpdateTargetVersion,
  NODE_UPDATE_SIGNATURE_PREFIX,
  requestAndObserveUpdate,
  resolveNodeUpdateSignature,
} from "./update.ts";

const cfg = { name: "node", url: "http://localhost:1", token: "t" };
const before = { version: "same", uptime: 100, instanceId: "old" };
const sha = "a".repeat(64);

for (const scenario of ["lost-ack", "same-process", "wrong-binary", "missing-identity"] as const) {
  test(`update observation: ${scenario}`, async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let updates = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith("/update")) {
        updates++;
        assert.deepEqual(JSON.parse(String(init?.body)), { path: "/tmp/update", sha256: sha });
        throw new Error("ACK lost");
      }
      return new Response(JSON.stringify({
        version: "same",
        uptime: 0,
        instanceId: scenario === "same-process" ? "old" : scenario === "missing-identity" ? undefined : "new",
        binarySha256: scenario === "wrong-binary" ? "b".repeat(64) : sha,
      }), { status: 200 });
    };
    if (scenario === "lost-ack") {
      assert.equal((await requestAndObserveUpdate(cfg, "/tmp/update", sha, before, 150)).instanceId, "new");
    } else {
      await assert.rejects(requestAndObserveUpdate(cfg, "/tmp/update", sha, before, 150), /update outcome unknown/);
    }
    assert.equal(updates, 1);
  });
}

test("requestAndObserveUpdate forwards signature, targetVersion, and targetBuildSeq only when defined", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const payloads: any[] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/update")) {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, version: "next" }), { status: 200 });
    }
    return new Response(JSON.stringify({ version: "next", uptime: 1, instanceId: "new", binarySha256: sha }), { status: 200 });
  };

  await requestAndObserveUpdate(cfg, "/tmp/update", sha, before, 150, { signature: "sig-abc" });
  assert.deepEqual(payloads[0], { path: "/tmp/update", sha256: sha, signature: "sig-abc" });
  assert.equal(Object.prototype.hasOwnProperty.call(payloads[0], "targetVersion"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payloads[0], "targetBuildSeq"), false);

  await requestAndObserveUpdate(cfg, "/tmp/update", sha, before, 150, {
    signature: "sig-xyz",
    targetVersion: " 0.5.0 ",
    targetBuildSeq: 42,
  });
  assert.deepEqual(payloads[1], {
    path: "/tmp/update",
    sha256: sha,
    signature: "sig-xyz",
    targetVersion: "0.5.0",
    targetBuildSeq: 42,
  });
});

test("update.ts deletes online signing oracle and uses v3 signature domain", () => {
  assert.equal(NODE_UPDATE_SIGNATURE_PREFIX, "hecatos-node-agent-update-v3\n");
  for (const removed of [
    "loadUpdateSigningKeyFromEnv",
    "signNodeAgentUpdate",
    "assertTrustedAutoSignBinaryPath",
    "parseEd25519SigningKey",
  ]) {
    assert.equal((updateModule as Record<string, unknown>)[removed], undefined, `${removed} must be deleted`);
  }
  assert.equal(isValidUpdateTargetVersion("0.4.1-rc.1"), true);
  assert.equal(isValidUpdateTargetVersion("0.4.1+build_2"), true);
  for (const badVer of ["", "   ", "v0.4.0", "01.0.0", "0.4", "dev", "0.4.0\nevil"]) {
    assert.equal(isValidUpdateTargetVersion(badVer), false);
  }
});

test("resolveNodeUpdateSignature validates offline .sig JSON envelopes, v1/v2/v3 negotiation, and fails closed on HECATOS_UPDATE_SIGNING_KEY*", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-update-offline-sig-"));
  const prevKey = process.env.HECATOS_UPDATE_SIGNING_KEY;
  const prevKeyFile = process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;
  t.after(async () => {
    if (prevKey === undefined) delete process.env.HECATOS_UPDATE_SIGNING_KEY;
    else process.env.HECATOS_UPDATE_SIGNING_KEY = prevKey;
    if (prevKeyFile === undefined) delete process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;
    else process.env.HECATOS_UPDATE_SIGNING_KEY_FILE = prevKeyFile;
    await rm(dir, { recursive: true, force: true });
  });

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  const seedB64 = der.subarray(der.length - 32).toString("base64");
  const binPath = join(dir, "node-agent-linux-amd64");
  const sigPath = `${binPath}.sig`;
  const binBytes = Buffer.from("offline-signed-node-agent-payload");
  const binSha = createHash("sha256").update(binBytes).digest("hex");
  await writeFile(binPath, binBytes);

  const buildSeq = 1733500001;
  const version = "0.4.0-abc1234";
  const canonicalPayload = Buffer.from(
    `${NODE_UPDATE_SIGNATURE_PREFIX}${binSha}\nlinux/amd64\n${version}\n${buildSeq}`,
    "utf8",
  );
  const offlineSig = sign(null, canonicalPayload, privateKey).toString("base64");
  assert.equal(verify(null, canonicalPayload, publicKey, Buffer.from(offlineSig, "base64")), true);

  // When HECATOS_UPDATE_SIGNING_KEY* is set in env, gateway fails closed with an explicit error!
  process.env.HECATOS_UPDATE_SIGNING_KEY = seedB64;
  process.env.HECATOS_UPDATE_SIGNING_KEY_FILE = join(dir, "unused.key");
  await assert.rejects(
    () => resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64", targetVersion: "0.3.0" }),
    /Online gateway update signing has been removed/,
  );
  delete process.env.HECATOS_UPDATE_SIGNING_KEY;
  delete process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;
  assert.equal(
    await resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64", targetVersion: "0.3.0" }),
    undefined,
  );

  // Target node advertising update-signature-v3 without .sig fails closed before upload
  await assert.rejects(
    () => resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64", capabilities: ["update-signature-v3"] }),
    /requires signed updates \(update-signature-v3\)/,
  );

  // Valid offline .sig JSON envelope resolves signature, targetVersion, and targetBuildSeq
  await writeFile(sigPath, JSON.stringify({
    version,
    buildSeq,
    os: "linux",
    arch: "amd64",
    sha256: binSha.toUpperCase(),
    signature: offlineSig,
  }));
  const resolved = await resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64", targetVersion: "0.3.0" });
  assert.deepEqual(resolved, {
    signature: offlineSig,
    targetVersion: version,
    targetBuildSeq: buildSeq,
  });

  // Minimal envelope (omitting optional os/arch/sha256) also resolves cleanly
  await writeFile(sigPath, JSON.stringify({ version, buildSeq, signature: offlineSig }));
  assert.deepEqual(
    await resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }),
    { signature: offlineSig, targetVersion: version, targetBuildSeq: buildSeq },
  );

  // Explicit params take precedence over .sig sidecar and validate empty/invalid values
  assert.deepEqual(
    await resolveNodeUpdateSignature(
      binPath,
      binSha,
      { os: "linux", arch: "amd64", targetVersion: "0.3.0" },
      { signature: " explicit-sig ", targetVersion: " 1.2.3-rc.1+build.2 ", targetBuildSeq: 99 },
    ),
    { signature: "explicit-sig", targetVersion: "1.2.3-rc.1+build.2", targetBuildSeq: 99 },
  );
  // Explicit signature without targetVersion must NEVER fall back to old running node targetMeta.targetVersion,
  // and instead populates missing metadata from a matching .sig sidecar (or fails fast on v2/v3 when .sig is absent).
  assert.deepEqual(
    await resolveNodeUpdateSignature(
      binPath,
      binSha,
      { os: "linux", arch: "amd64", targetVersion: "0.1.0-old", capabilities: ["update-signature-v3"] },
      { signature: "explicit-v3-sig" },
    ),
    { signature: "explicit-v3-sig", targetVersion: version, targetBuildSeq: buildSeq },
  );
  // Contradicted sidecar version/buildSeq must throw instead of grafting mismatched Chimera metadata
  await assert.rejects(
    resolveNodeUpdateSignature(
      binPath,
      binSha,
      { os: "linux", arch: "amd64", capabilities: ["update-signature-v3"] },
      { signature: "explicit-v3-sig", targetVersion: "9.9.9" },
    ),
    /does not match sidecar version/,
  );
  await assert.rejects(
    resolveNodeUpdateSignature(
      binPath,
      binSha,
      { os: "linux", arch: "amd64" },
      { signature: "sig", targetVersion: "999999999999.0.0" },
    ),
    /Invalid targetVersion/,
  );
  await rm(sigPath);
  await assert.rejects(
    resolveNodeUpdateSignature(
      binPath,
      binSha,
      { os: "linux", arch: "amd64", targetVersion: "0.1.0-old", capabilities: ["update-signature-v3"] },
      { signature: "explicit-v3-sig" },
    ),
    /requires targetVersion and targetBuildSeq/,
  );
  await assert.rejects(
    resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }, { signature: "   " }),
    /cannot be empty/,
  );
  await assert.rejects(
    resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }, { signature: "sig", targetVersion: "bad" }),
    /Invalid targetVersion/,
  );
  await assert.rejects(
    resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }, { signature: "sig", targetBuildSeq: 0 }),
    /Invalid targetBuildSeq/,
  );

  // Reject malformed / mismatched / symlink .sig envelopes
  await writeFile(sigPath, "not-json-plain-text\n");
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /Invalid update signature sidecar JSON/);

  await writeFile(sigPath, JSON.stringify({ version: "bad", buildSeq: 1, signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /Invalid sidecar version/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq: 0, signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /Invalid sidecar buildSeq/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq: 1.5, signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /Invalid sidecar buildSeq/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq, signature: "  " }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /missing non-empty signature/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq, os: "darwin", arch: "amd64", sha256: binSha, signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /os mismatch/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq, os: "linux", arch: "arm64", sha256: binSha, signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /arch mismatch/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq, os: "linux", arch: "amd64", sha256: "f".repeat(64), signature: offlineSig }));
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /sha256 mismatch/);

  await writeFile(sigPath, JSON.stringify({ version, buildSeq, signature: offlineSig }));
  await assert.rejects(
    resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }, { targetVersion: "9.9.9" }),
    /does not match sidecar version/,
  );
  await assert.rejects(
    resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }, { targetBuildSeq: 999 }),
    /does not match sidecar buildSeq/,
  );

  const realTargetSig = join(dir, "real.sig");
  await writeFile(realTargetSig, JSON.stringify({ version, buildSeq, signature: offlineSig }));
  await rm(sigPath);
  await symlink(realTargetSig, sigPath);
  await assert.rejects(resolveNodeUpdateSignature(binPath, binSha, { os: "linux", arch: "amd64" }), /not a regular file/);
});

test("node_update tool forwards offline .sig v3 envelope, respects explicit params, and fails closed on HECATOS_UPDATE_SIGNING_KEY* or external binaryPath", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-update-tool-v3-"));
  const agentDir = join(dir, "trusted-agent");
  await mkdir(agentDir, { recursive: true });
  const binPath = join(agentDir, "node-agent-linux-amd64");
  const sigPath = `${binPath}.sig`;
  const nodesPath = join(dir, "nodes.json");
  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevAgentDir = process.env.PI_NODE_AGENT_DIR;
  const prevKey = process.env.HECATOS_UPDATE_SIGNING_KEY;
  const prevKeyFile = process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;

  const { privateKey } = generateKeyPairSync("ed25519");
  const seedB64 = privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("base64");
  const binBytes = Buffer.from("fake-node-agent-payload-v3");
  const binSha = createHash("sha256").update(binBytes).digest("hex");
  await writeFile(binPath, binBytes);

  const updatePayloads: any[] = [];
  let healthStep = 0;
  let versionCounter = 1;
  let installedSha = "0".repeat(64);
  let nextSeq = 1;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.url === "/command/head") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ nextSeq: nextSeq++ }));
      return;
    }
    if (req.url === "/health") {
      healthStep++;
      const curVer = `${versionCounter}.0.0`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        os: "linux",
        arch: "amd64",
        version: curVer,
        uptime: healthStep,
        instanceId: `inst-${versionCounter}`,
        binarySha256: installedSha,
        capabilities: [],
      }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uploadId: "u1" }));
      return;
    }
    if (req.url === "/transfer/upload/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ranges: [] }));
      return;
    }
    if (req.url === "/transfer/upload/part") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/transfer/upload/commit") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: "/tmp/update", bytes: binBytes.length }));
      return;
    }
    if (req.url === "/update") {
      updatePayloads.push(body);
      if (typeof body.sha256 === "string") installedSha = body.sha256;
      versionCounter++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: `${versionCounter}.0.0` }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  await writeFile(nodesPath, JSON.stringify({ nodes: [{ name: "n1", url: `http://127.0.0.1:${port}`, token: "tok" }], bootstrap: { agentDir } }));
  process.env.PI_NODES_CONFIG = nodesPath;
  process.env.PI_NODE_AGENT_DIR = agentDir;
  process.env.HECATOS_UPDATE_SIGNING_KEY = seedB64;
  delete process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;

  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevAgentDir === undefined) delete process.env.PI_NODE_AGENT_DIR;
    else process.env.PI_NODE_AGENT_DIR = prevAgentDir;
    if (prevKey === undefined) delete process.env.HECATOS_UPDATE_SIGNING_KEY;
    else process.env.HECATOS_UPDATE_SIGNING_KEY = prevKey;
    if (prevKeyFile === undefined) delete process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;
    else process.env.HECATOS_UPDATE_SIGNING_KEY_FILE = prevKeyFile;
    await rm(dir, { recursive: true, force: true });
  });

  const tools = createOperationsTools(createCommandLanes());
  const ctx: any = { sessionId: "sess-1", getBranch: () => [] };

  // 1a. With HECATOS_UPDATE_SIGNING_KEY set in env, node_update fails closed before upload!
  const resBlockedKey = await tools.node_update.execute("tc-upd-key-err", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(resBlockedKey.isError, true);
  assert.match(String((resBlockedKey.content[0] as any)?.text ?? ""), /Online gateway update signing has been removed/);
  delete process.env.HECATOS_UPDATE_SIGNING_KEY;
  delete process.env.HECATOS_UPDATE_SIGNING_KEY_FILE;

  // 1b. Without HECATOS_UPDATE_SIGNING_KEY and without .sig, unsigned target node updates cleanly without v3 fields!
  const resUnsigned = await tools.node_update.execute("tc-upd-1", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(resUnsigned.isError, false, JSON.stringify(resUnsigned.content));
  assert.deepEqual(updatePayloads[0], { path: updatePayloads[0].path, sha256: binSha });

  // 1c. Idempotent SHA-256 short-circuit: repeating node_update with the already-installed binary skips upload & /update,
  //     HECATOS_UPDATE_SIGNING_KEY still fails closed BEFORE short-circuit, and force: true overrides short-circuit.
  const payloadsAfterFirst = updatePayloads.length;
  process.env.HECATOS_UPDATE_SIGNING_KEY = seedB64;
  const blockedOnSameSha = await tools.node_update.execute("tc-upd-key-same-sha", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(blockedOnSameSha.isError, true);
  assert.match(String((blockedOnSameSha.content[0] as any)?.text ?? ""), /Online gateway update signing has been removed/);
  delete process.env.HECATOS_UPDATE_SIGNING_KEY;

  const skippedRes = await tools.node_update.execute("tc-upd-noop", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(skippedRes.isError, false, JSON.stringify(skippedRes.content));
  assert.equal(skippedRes.details.updateStatus, "up_to_date");
  assert.equal(skippedRes.details.skipped, true);
  assert.equal(updatePayloads.length, payloadsAfterFirst, "up_to_date short-circuit must not call /update");

  const forcedRes = await tools.node_update.execute("tc-upd-force", { node: "n1", force: true }, undefined, undefined, ctx);
  assert.equal(forcedRes.isError, false, JSON.stringify(forcedRes.content));
  assert.equal(forcedRes.details.updateStatus, "verified");
  assert.equal(updatePayloads.length, payloadsAfterFirst + 1, "force: true must reinstall even when binarySha256 matches");

  // 2. Offline .sig JSON envelope is picked up and forwards signature + version + buildSeq (new payload bytes)
  const sidecarBinBytes = Buffer.from("fake-node-agent-payload-v3-sidecar");
  const sidecarBinSha = createHash("sha256").update(sidecarBinBytes).digest("hex");
  await writeFile(binPath, sidecarBinBytes);
  const buildSeq = 1733500010;
  const targetVer = "2.1.0";
  const sidecarSig = sign(
    null,
    Buffer.from(`${NODE_UPDATE_SIGNATURE_PREFIX}${sidecarBinSha}\nlinux/amd64\n${targetVer}\n${buildSeq}`, "utf8"),
    privateKey,
  ).toString("base64");
  await writeFile(sigPath, JSON.stringify({
    version: targetVer,
    buildSeq,
    os: "linux",
    arch: "amd64",
    sha256: sidecarBinSha,
    signature: sidecarSig,
  }));
  const resSidecar = await tools.node_update.execute("tc-upd-2", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(resSidecar.isError, false, JSON.stringify(resSidecar.content));
  const sidecarPayload = updatePayloads.at(-1);
  assert.equal(sidecarPayload.signature, sidecarSig);
  assert.equal(sidecarPayload.targetVersion, targetVer);
  assert.equal(sidecarPayload.targetBuildSeq, buildSeq);

  // 3. Explicit params override .sig sidecar (new payload bytes)
  const explicitBinBytes = Buffer.from("fake-node-agent-payload-v3-explicit");
  await writeFile(binPath, explicitBinBytes);
  const resExplicit = await tools.node_update.execute(
    "tc-upd-3",
    { node: "n1", binaryPath: binPath, signature: "param-sig-override", targetVersion: " 3.5.0-rc1 ", targetBuildSeq: 777 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(resExplicit.isError, false, JSON.stringify(resExplicit.content));
  const explicitPayload = updatePayloads.at(-1);
  assert.equal(explicitPayload.signature, "param-sig-override");
  assert.equal(explicitPayload.targetVersion, "3.5.0-rc1");
  assert.equal(explicitPayload.targetBuildSeq, 777);

  // 4. Negative parameter / symlink checks fail before /update
  const payloadsBeforeNeg = updatePayloads.length;
  const linkBin = join(agentDir, "node-agent-symlink");
  await symlink(binPath, linkBin);
  const badSym = await tools.node_update.execute("tc-upd-sym", { node: "n1", binaryPath: linkBin }, undefined, undefined, ctx);
  assert.equal(badSym.isError, true);
  assert.equal(badSym.details.updateStatus, "not_attempted");

  const badVer = await tools.node_update.execute("tc-upd-bad-ver", { node: "n1", binaryPath: binPath, targetVersion: "v2.0.0" }, undefined, undefined, ctx);
  assert.equal(badVer.isError, true);
  assert.equal(badVer.details.updateStatus, "not_attempted");

  const badSeq = await tools.node_update.execute("tc-upd-bad-seq", { node: "n1", binaryPath: binPath, targetBuildSeq: 0 }, undefined, undefined, ctx);
  assert.equal(badSeq.isError, true);
  assert.equal(badSeq.details.updateStatus, "not_attempted");

  const outsideBin = join(dir, "outside-agent-dir.bin");
  await writeFile(outsideBin, "outside-binary");
  const badOutside = await tools.node_update.execute("tc-upd-outside", { node: "n1", binaryPath: outsideBin }, undefined, undefined, ctx);
  assert.equal(badOutside.isError, true);
  assert.equal(badOutside.details.updateStatus, "not_attempted");
  assert.match(String((badOutside.content[0] as any)?.text ?? ""), /outside configured agentDir/);

  assert.equal(updatePayloads.length, payloadsBeforeNeg);
});

test("node_download guard rejects symlinks, relative/NUL paths, and protected agent/config directories", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-download-guard-"));
  const agentDir = join(dir, "agent-dir");
  const cfgDir = join(dir, "cfg-dir");
  const brainDir = join(dir, "brain-dir");
  const safeDir = join(dir, "safe-downloads");
  const siblingDir = join(dir, "agent-dir-backup");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cfgDir, { recursive: true });
  await mkdir(brainDir, { recursive: true });
  await mkdir(safeDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });

  const cfgPath = join(cfgDir, "nodes.json");
  await writeFile(cfgPath, JSON.stringify({
    nodes: [{ name: "n1", url: "http://127.0.0.1:1", token: "tok" }],
    bootstrap: { agentDir },
  }));

  const prevCfg = process.env.PI_NODES_CONFIG;
  const prevBrainDir = process.env.BRAIN_AGENT_DIR;
  process.env.PI_NODES_CONFIG = cfgPath;
  process.env.BRAIN_AGENT_DIR = brainDir;

  t.after(async () => {
    if (prevCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevCfg;
    if (prevBrainDir === undefined) delete process.env.BRAIN_AGENT_DIR;
    else process.env.BRAIN_AGENT_DIR = prevBrainDir;
    await rm(dir, { recursive: true, force: true });
  });

  // Relative, empty, and NUL-byte paths rejected
  assert.throws(() => validateDownloadLocalPath(""), /non-empty/);
  assert.throws(() => validateDownloadLocalPath("relative/out.bin"), /must be absolute/);
  assert.throws(() => validateDownloadLocalPath("~/out.bin"), /must be absolute/);
  assert.throws(() => validateDownloadLocalPath(join(safeDir, "bad\0name")), /NUL/);

  // Protected directories (existing and non-existent subdirectories) rejected
  assert.throws(() => validateDownloadLocalPath(join(agentDir, "node-agent-linux-amd64")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(agentDir, "nested", "new", "bin")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(cfgDir, "nodes.json")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(brainDir, "state", "sub.bin")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(homedir(), ".pi", "agent", "auth.json")), /protected/);
  assert.throws(() => validateDownloadLocalPath(agentDir), /protected/);

  // Symlink target, symlink .node-transfer-part, symlinked subdir escape, and dangling symlink rejected
  const targetSym = join(safeDir, "target-link");
  await symlink(join(safeDir, "real.bin"), targetSym);
  assert.throws(() => validateDownloadLocalPath(targetSym), /symlink/);

  const partSymTarget = join(safeDir, "part-victim.bin");
  await symlink(join(cfgDir, "nodes.json"), `${partSymTarget}.node-transfer-part`);
  assert.throws(() => validateDownloadLocalPath(partSymTarget), /symlink/);

  const escapeDir = join(safeDir, "escape-to-agent");
  await symlink(agentDir, escapeDir);
  assert.throws(() => validateDownloadLocalPath(join(escapeDir, "sub", "node-agent")), /protected/);

  const danglingDir = join(safeDir, "dangling-dir");
  await symlink(join(dir, "nonexistent-target"), danglingDir);
  assert.throws(() => validateDownloadLocalPath(join(danglingDir, "out.bin")), /dangling symlink/);

  // Safe paths outside protected dirs (including shared-prefix sibling) succeed
  assert.equal(validateDownloadLocalPath(join(safeDir, "artifact.tar.gz")), join(safeDir, "artifact.tar.gz"));
  assert.equal(validateDownloadLocalPath(join(siblingDir, "backup.bin")), join(siblingDir, "backup.bin"));

  // Tool-level node_download rejects protected localPath BEFORE contacting node
  let nodeCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    nodeCalled = true;
    throw new Error("should not reach node");
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const tools = createTransferTools(createCommandLanes());
  const res = await tools.node_download.execute(
    "tc-dl-guard",
    { node: "n1", remotePath: "/tmp/remote.bin", localPath: join(agentDir, "node-agent-linux-amd64") },
    undefined,
    undefined,
    {} as any,
  );
  assert.equal(res.isError, true);
  assert.match(String(res.content[0].text), /protected/);
  assert.equal(nodeCalled, false);
});

test("resolveBootstrapAgentDir precedence, dangling-symlink download guard, and actionable node_update ENOENT diagnostics", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-agentdir-guard-"));
  const cfgDir = join(dir, "cfg");
  const safeDir = join(dir, "safe");
  const customEnvDir = join(dir, "hecatos-env-agent");
  const cfgAgentDir = join(dir, "cfg-agent");
  const piEnvDir = join(dir, "pi-env-agent");
  await mkdir(cfgDir, { recursive: true });
  await mkdir(safeDir, { recursive: true });
  await mkdir(cfgAgentDir, { recursive: true });

  const prevHecatosCfg = process.env.HECATOS_NODES_CONFIG;
  const prevPiCfg = process.env.PI_NODES_CONFIG;
  const prevHecatosDir = process.env.HECATOS_NODE_AGENT_DIR;
  const prevPiDir = process.env.PI_NODE_AGENT_DIR;

  t.after(async () => {
    if (prevHecatosCfg === undefined) delete process.env.HECATOS_NODES_CONFIG;
    else process.env.HECATOS_NODES_CONFIG = prevHecatosCfg;
    if (prevPiCfg === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = prevPiCfg;
    if (prevHecatosDir === undefined) delete process.env.HECATOS_NODE_AGENT_DIR;
    else process.env.HECATOS_NODE_AGENT_DIR = prevHecatosDir;
    if (prevPiDir === undefined) delete process.env.PI_NODE_AGENT_DIR;
    else process.env.PI_NODE_AGENT_DIR = prevPiDir;
    await rm(dir, { recursive: true, force: true });
  });

  // 1. HECATOS_NODES_CONFIG trims and wins over PI_NODES_CONFIG
  const cfgFileA = join(cfgDir, "hecatos-nodes.json");
  const cfgFileB = join(cfgDir, "pi-nodes.json");
  process.env.HECATOS_NODES_CONFIG = `  ${cfgFileA}  `;
  process.env.PI_NODES_CONFIG = cfgFileB;
  assert.equal(configFilePath(), cfgFileA);
  assert.equal(configCandidates()[0], cfgFileA);

  // 2. Precedence: HECATOS_NODE_AGENT_DIR > bootstrap.agentDir (fail-closed) > PI_NODE_AGENT_DIR > BUNDLED_NODE_AGENT_DIR
  delete process.env.HECATOS_NODE_AGENT_DIR;
  delete process.env.PI_NODE_AGENT_DIR;
  assert.deepEqual(resolveBootstrapAgentDir({ nodes: [] }), {
    dir: BUNDLED_NODE_AGENT_DIR,
    source: "bundled",
  });

  process.env.PI_NODE_AGENT_DIR = piEnvDir;
  assert.deepEqual(resolveBootstrapAgentDir({ nodes: [] }), {
    dir: piEnvDir,
    source: "pi_env",
  });

  // Explicit bootstrap.agentDir stays fail-closed even when missing on disk
  const missingConfigured = join(dir, "unmounted-signed-dir");
  assert.deepEqual(
    resolveBootstrapAgentDir({ nodes: [], bootstrap: { agentDir: missingConfigured } } as any),
    { dir: missingConfigured, source: "config" },
  );

  // Tilde expansion works consistently
  assert.deepEqual(
    resolveBootstrapAgentDir({ nodes: [], bootstrap: { agentDir: "~/custom-hecatos-agents" } } as any),
    { dir: join(homedir(), "custom-hecatos-agents"), source: "config" },
  );

  process.env.HECATOS_NODE_AGENT_DIR = customEnvDir;
  assert.deepEqual(
    resolveBootstrapAgentDir({ nodes: [], bootstrap: { agentDir: cfgAgentDir } } as any),
    { dir: customEnvDir, source: "hecatos_env" },
  );

  // 3. Dangling symlink in agentDir does NOT DoS safe node_download, while blocking BOTH symlink & symlink target AND ~/node-agent
  const danglingAgentLink = join(dir, "current-agent-link");
  const uncreatedReleaseTarget = join(dir, "releases", "v2", "node-agent");
  await symlink(uncreatedReleaseTarget, danglingAgentLink);
  process.env.HECATOS_NODE_AGENT_DIR = danglingAgentLink;
  await writeFile(cfgFileA, JSON.stringify({
    nodes: [],
    bootstrap: { agentDir: danglingAgentLink },
  }));

  assert.equal(validateDownloadLocalPath(join(safeDir, "safe.bin")), join(safeDir, "safe.bin"));
  assert.throws(() => validateDownloadLocalPath(join(danglingAgentLink, "node-agent-linux-amd64")), /protected|dangling symlink/);
  assert.throws(() => validateDownloadLocalPath(join(uncreatedReleaseTarget, "node-agent-linux-amd64")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(homedir(), "node-agent", "node-agent-linux-amd64")), /protected/);
  assert.throws(() => validateDownloadLocalPath(join(BUNDLED_NODE_AGENT_DIR, "node-agent-linux-amd64")), /protected/);

  // 3b. Symlinked ancestor at depth N -> physical dir at depth M != N containing dangling relative symlink ../shared-bins
  const optDir = join(dir, "opt");
  const srvV2Dir = join(dir, "srv", "deployments", "v2");
  const realSharedBinsTarget = join(dir, "srv", "deployments", "shared-bins");
  await mkdir(optDir, { recursive: true });
  await mkdir(srvV2Dir, { recursive: true });
  await symlink(srvV2Dir, join(optDir, "hecatos"));
  await symlink("../shared-bins", join(srvV2Dir, "current-agent"));
  process.env.HECATOS_NODE_AGENT_DIR = join(optDir, "hecatos", "current-agent");
  assert.throws(
    () => validateDownloadLocalPath(join(realSharedBinsTarget, "node-agent-linux-amd64")),
    /protected/,
    "relative symlink inside symlinked parent must protect physical canonicalParent target",
  );

  // 3c. Windows NTFS stream syntax detector, Windows-path-on-POSIX diagnostics, & tilde-prefixed HECATOS_NODES_CONFIG
  assert.equal(hasWindowsNtfsStreamSyntax("C:\\Users\\Admin\\node-agent::$INDEX_ALLOCATION\\bin"), true);
  assert.equal(hasWindowsNtfsStreamSyntax("C:\\dir\\file:ads"), true);
  assert.equal(hasWindowsNtfsStreamSyntax("\\\\?\\C:\\dir\\file:$DATA"), true);
  assert.equal(hasWindowsNtfsStreamSyntax("C:\\Users\\Admin\\safe\\file.bin"), false);
  assert.equal(hasWindowsNtfsStreamSyntax("\\\\server\\share\\safe\\file.bin"), false);

  assert.equal(isWindowsAbsolutePathSyntax("C:\\Users\\Admin\\out.png"), true);
  assert.equal(isWindowsAbsolutePathSyntax("C:/Users/Admin/out.png"), true);
  assert.equal(isWindowsAbsolutePathSyntax("\\\\server\\share\\out.png"), true);
  assert.equal(isWindowsAbsolutePathSyntax("\\\\?\\C:\\Users\\Admin\\out.png"), true);
  assert.equal(isWindowsAbsolutePathSyntax("\\\\.\\C:\\Users\\Admin\\out.png"), true);
  assert.equal(isWindowsAbsolutePathSyntax("C:relative.png"), false);
  assert.equal(isWindowsAbsolutePathSyntax("/tmp/out.png"), false);
  assert.equal(isWindowsAbsolutePathSyntax("//server/share/out.png"), false);

  if (process.platform !== "win32") {
    assert.throws(
      () => validateDownloadLocalPath("C:\\Users\\Admin\\out.png"),
      /gateway host.*POSIX absolute path.*node_transfer/i,
    );
    assert.throws(
      () => validateDownloadLocalPath("C:/Users/Admin/out.png"),
      /gateway host.*POSIX absolute path.*node_transfer/i,
    );
  }

  process.env.HECATOS_NODES_CONFIG = "~/hecatos-test-tilde-cfg/nodes.json";
  assert.equal(validateDownloadLocalPath(join(homedir(), "hecatos-safe-sibling-download.bin")), join(homedir(), "hecatos-safe-sibling-download.bin"));
  assert.throws(() => validateDownloadLocalPath(join(homedir(), "hecatos-test-tilde-cfg", "nodes.json")), /protected/);
  process.env.HECATOS_NODES_CONFIG = cfgFileA;

  // 4. Actionable ENOENT diagnostic flags stale bootstrap.agentDir vs bundled node-agent/ and pre-lstat rejects outside binaryPath
  delete process.env.HECATOS_NODE_AGENT_DIR;
  delete process.env.PI_NODE_AGENT_DIR;
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, os: "linux", arch: "amd64", version: "0.3.0", uptime: 12, capabilities: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const port = (srv.address() as any).port;
  await writeFile(cfgFileA, JSON.stringify({
    nodes: [{ name: "test-linux", url: `http://127.0.0.1:${port}`, token: "tok" }],
    bootstrap: { agentDir: cfgAgentDir },
  }));

  const tools = createOperationsTools(createCommandLanes());
  const ctx: any = { sessionId: "sess-diag", getBranch: () => [] };
  const missingRes = await tools.node_update.execute("tc-enoent", { node: "test-linux" }, undefined, undefined, ctx);
  assert.equal(missingRes.isError, true);
  assert.equal((missingRes.details as any).updateStatus, "not_attempted");
  assert.equal((missingRes.details as any).agentDirSource, "config");
  const diagText = String((missingRes.content[0] as any).text);
  assert.match(diagText, /Missing controller node-agent binary for linux\/amd64/);
  assert.ok(diagText.includes(cfgAgentDir));
  assert.ok(diagText.includes(`bash "${join(BUNDLED_NODE_AGENT_DIR, "build-all.sh")}"`), diagText);
  assert.ok(diagText.includes(`copy the built binary to "${cfgAgentDir}"`), diagText);

  // Empty, relative, and nonexistent-outside binaryPath all fail closed before lstat oracle
  for (const badPath of ["", "relative/bin", join(dir, "nonexistent-outside", "node-agent-linux-amd64")]) {
    const badRes = await tools.node_update.execute("tc-bad-bin", { node: "test-linux", binaryPath: badPath }, undefined, undefined, ctx);
    assert.equal(badRes.isError, true);
    assert.equal((badRes.details as any).updateStatus, "not_attempted");
    assert.doesNotMatch(String((badRes.content[0] as any).text), /ENOENT/);
  }

  // On POSIX gateway hosts, node_upload rejects Windows paths BEFORE contacting the remote node
  if (process.platform !== "win32") {
    const transferTools = createTransferTools(createCommandLanes());
    const uploadWinPathRes = await transferTools.node_upload.execute(
      "tc-win-upload",
      { node: "test-linux", localPath: "C:\\Users\\Admin\\in.bin", remotePath: "/tmp/in.bin" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(uploadWinPathRes.isError, true);
    assert.match(String((uploadWinPathRes.content[0] as any).text), /gateway host.*POSIX absolute path.*node_transfer/i);
  }
});

test("Managed Brain node_update bootstraps legacy Generation A (pre-journal) and Generation B (genB) nodes while keeping business mutations fail-closed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-managed-legacy-upd-"));
  const agentDir = join(dir, "agent-bins");
  await mkdir(agentDir, { recursive: true });
  const winBin = join(agentDir, "node-agent-windows-amd64.exe");
  const linuxBin = join(agentDir, "node-agent-linux-amd64");
  const winBytes = Buffer.from("hecatos-new-win-binary-0.4.0");
  const linuxBytes = Buffer.from("hecatos-new-linux-binary-0.4.0");
  const winSha = createHash("sha256").update(winBytes).digest("hex");
  const linuxSha = createHash("sha256").update(linuxBytes).digest("hex");
  await writeFile(winBin, winBytes);
  await writeFile(linuxBin, linuxBytes);

  // Generation A server: no command-journal-v1 (/command/head -> 501), no instanceId, no journalEpoch before update
  let genAUpgraded = false;
  let genAFailCommit = false;
  const genACalls: Array<{ url: string; body: any; fence?: string; epoch?: string }> = [];
  const srvGenA = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    genACalls.push({
      url: req.url ?? "",
      body,
      fence: req.headers["x-hecatos-fence"] as string | undefined,
      epoch: req.headers["x-hecatos-journal-epoch"] as string | undefined,
    });
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify(
        genAUpgraded
          ? {
              ok: true,
              os: "linux",
              arch: "amd64",
              version: "0.4.0-new",
              uptime: 1,
              instanceId: "inst-genA-new",
              binarySha256: linuxSha,
              journalEpoch: "epoch-genA-minted",
              capabilities: ["transfer-v2", "command-journal-v1", "persistent-results-v1", "journal-epoch-v1", "acl-preserve-v1", "xattr-preserve-v1"],
            }
          : {
              ok: true,
              os: "linux",
              arch: "amd64",
              version: "0.2.0-ancient",
              uptime: 900,
              capabilities: [],
            },
      ));
      return;
    }
    if (req.url?.startsWith("/command/")) {
      if (!genAUpgraded) {
        res.statusCode = 501;
        res.end(JSON.stringify({ error: "command journal is disabled" }));
        return;
      }
      res.end(JSON.stringify({ headSeq: 0, nextSeq: 1 }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      assert.equal(body.commandId, undefined, "Gen A must not receive commandId");
      res.end(JSON.stringify({ uploadId: "up-genA" }));
      return;
    }
    if (req.url === "/transfer/upload/status") {
      res.end(JSON.stringify({ ranges: [] }));
      return;
    }
    if (req.url === "/transfer/upload/part") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/transfer/upload/commit") {
      if (genAFailCommit) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "disk io error" }));
        return;
      }
      res.end(JSON.stringify({ path: body.path ?? "/tmp/staged", bytes: linuxBytes.length }));
      return;
    }
    if (req.url === "/transfer/upload/abort") {
      if (genAFailCommit) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "abort failed too" }));
        return;
      }
      res.end(JSON.stringify({ aborted: true }));
      return;
    }
    if (req.url === "/update") {
      genAUpgraded = true;
      res.end(JSON.stringify({ ok: true, version: "0.4.0-new" }));
      return;
    }
    if (req.url === "/write") {
      res.end(JSON.stringify({ ok: true, path: body.path, bytes: 2 }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  // Generation B ("genB") server: has command-journal-v1 + ephemeral journalEpoch, lacks persistent-results-v1,
  // has a stale >60s upload blocking the session stream while global stream has unrelated activity!
  let genBUpgraded = false;
  let genBSessionReconciled = false;
  let genBReturnHtmlOnStart = false;
  let deposeBeforeBootstrapStaging = false;
  let genBSeq = 5;
  const genBCalls: Array<{ url: string; body: any; fence?: string; epoch?: string }> = [];
  const srvGenB = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    genBCalls.push({
      url: req.url ?? "",
      body,
      fence: req.headers["x-hecatos-fence"] as string | undefined,
      epoch: req.headers["x-hecatos-journal-epoch"] as string | undefined,
    });
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify(
        genBUpgraded
          ? {
              ok: true,
              os: "windows",
              arch: "amd64",
              version: "0.4.0-new",
              uptime: 1,
              instanceId: "inst-genB-new",
              binarySha256: winSha,
              journalEpoch: "durable-genB-epoch-v2",
              capabilities: ["transfer-v2", "command-journal-v1", "persistent-results-v1", "journal-epoch-v1", "mutation-queue-v1", "acl-preserve-v1", "ads-preserve-v1"],
            }
          : {
              ok: true,
              os: "windows",
              arch: "amd64",
              version: "0.4.0-bfe3948",
              uptime: 500,
              instanceId: "inst-genB-old",
              binarySha256: "f".repeat(64),
              journalEpoch: "ephemeral-genB-epoch-v1",
              capabilities: ["transfer-v2", "command-journal-v1", "journal-epoch-v1", "acl-preserve-v1", "ads-preserve-v1"],
            },
      ));
      return;
    }
    if (req.url === "/command/head") {
      if (body.streamId === "node:genB") {
        // Unrelated global stream has an active exec that would throw if probed!
        res.end(JSON.stringify({
          headSeq: 9,
          nextSeq: 10,
          blockedBy: { commandId: "global-exec-1", kind: "exec", status: "running" },
        }));
        return;
      }
      if (body.streamId === "node:genB:session:sess-biz") {
        res.end(JSON.stringify({ headSeq: 0, nextSeq: 1 }));
        return;
      }
      assert.equal(body.streamId, "node:genB:session:sess-managed");
      res.end(JSON.stringify({
        headSeq: genBSeq - 1,
        nextSeq: genBSeq,
        ...(genBSessionReconciled
          ? {}
          : {
              blockedBy: {
                commandId: "stale-up-0",
                kind: "transfer-upload",
                status: "running",
                preview: "C:\\Windows\\Temp\\old-up.exe",
                updatedAt: new Date(Date.now() - 120_000).toISOString(),
              },
            }),
      }));
      return;
    }
    if (req.url === "/fs/stat") {
      if (deposeBeforeBootstrapStaging) {
        leaderAlive = false;
      }
      res.end(JSON.stringify({ exists: false }));
      return;
    }
    if (req.url === "/command/reconcile") {
      assert.equal(body.commandId, "stale-up-0");
      genBSessionReconciled = true;
      res.end(JSON.stringify({ commandId: "stale-up-0", status: "canceled" }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      if (genBReturnHtmlOnStart) {
        res.setHeader("content-type", "text/html");
        res.end("<html>proxy ok</html>");
        return;
      }
      if (!body.commandId || !body.streamId || !body.commandSeq) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: "commandId is required" }));
        return;
      }
      assert.equal(body.streamId, "node:genB:session:sess-managed");
      assert.equal(body.commandSeq, genBSeq);
      genBSeq++;
      res.end(JSON.stringify({ uploadId: "up-genB-1" }));
      return;
    }
    if (req.url === "/transfer/upload/status") {
      res.end(JSON.stringify({ ranges: [] }));
      return;
    }
    if (req.url === "/transfer/upload/part") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/transfer/upload/commit") {
      res.end(JSON.stringify({ path: "C:\\Windows\\Temp\\staged.exe", bytes: winBytes.length }));
      return;
    }
    if (req.url === "/update") {
      assert.equal(req.headers["x-hecatos-journal-epoch"], undefined, "legacy bootstrap /update must omit old epoch header");
      genBUpgraded = true;
      res.end(JSON.stringify({ ok: true, version: "0.4.0-new" }));
      return;
    }
    if (req.url === "/write") {
      assert.equal(body.streamId, "node:genB:session:sess-managed");
      assert.equal(body.commandSeq, genBSeq);
      assert.equal(req.headers["x-hecatos-journal-epoch"], "durable-genB-epoch-v2");
      genBSeq++;
      res.end(JSON.stringify({ ok: true, path: body.path, bytes: 2, journalEpoch: "durable-genB-epoch-v2" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await Promise.all([
    new Promise<void>((r) => srvGenA.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => srvGenB.listen(0, "127.0.0.1", r)),
  ]);
  const cfgPath = join(dir, "nodes.json");
  await writeFile(cfgPath, JSON.stringify({
    nodes: [
      { name: "genA", url: `http://127.0.0.1:${(srvGenA.address() as any).port}`, token: "tok" },
      { name: "genB", url: `http://127.0.0.1:${(srvGenB.address() as any).port}`, token: "tok" },
    ],
    bootstrap: { agentDir },
  }));

  const prevCfg = process.env.HECATOS_NODES_CONFIG;
  const prevManaged = process.env.HECATOS_MANAGED_BRAIN;
  process.env.HECATOS_NODES_CONFIG = cfgPath;
  process.env.HECATOS_MANAGED_BRAIN = "1";

  const sid = "sess-managed";
  const bizSid = "sess-biz";
  const store = new MemoryStageStore();
  store.setOwner(sid, "leader-tok");
  store.setOwner(bizSid, "leader-tok");
  const coordinator = new StageCoordinator(store, "leader-tok");
  registerSessionStageCoordinator(sid, coordinator);
  registerSessionStageCoordinator(bizSid, coordinator);
  let leaderAlive = true;
  const unregExec = registerSessionExecution(sid, {
    assertReady() {
      if (!leaderAlive) {
        throw new StageCommitUnavailableError("leadership-lost", new Error("leader deposed"));
      }
    },
    recovering: false,
    allowLocalResources: true,
    fenceToken: "clusterA:3:9",
  });
  const unregBizExec = registerSessionExecution(bizSid, {
    assertReady() {},
    recovering: false,
    allowLocalResources: true,
    fenceToken: "clusterA:3:9",
  });

  t.after(async () => {
    unregBizExec();
    unregisterSessionStageCoordinator(bizSid, coordinator);
    unregExec();
    unregisterSessionStageCoordinator(sid, coordinator);
    srvGenA.closeAllConnections?.();
    srvGenB.closeAllConnections?.();
    await Promise.all([
      new Promise<void>((r) => srvGenA.close(() => r())),
      new Promise<void>((r) => srvGenB.close(() => r())),
    ]);
    if (prevCfg === undefined) delete process.env.HECATOS_NODES_CONFIG;
    else process.env.HECATOS_NODES_CONFIG = prevCfg;
    if (prevManaged === undefined) delete process.env.HECATOS_MANAGED_BRAIN;
    else process.env.HECATOS_MANAGED_BRAIN = prevManaged;
    await rm(dir, { recursive: true, force: true });
  });

  const registry = new HecatosToolRegistry();
  registerHecatosGatewayTools(registry, createGatewayServices());
  const ctx = createHecatosToolContext({ sessionId: sid });
  const bizCtx = createHecatosToolContext({ sessionId: bizSid });

  // 1. Business mutation (node_write) on genB BEFORE upgrade still fails closed!
  await coordinator.commit(bizSid, "main", "tool_call", { toolCallId: "tc-w-pre", toolName: "node_write" }, undefined, "ci-w-pre");
  const preWrite = await registry.get("node_write")!.execute("tc-w-pre", { node: "genB", path: "C:\\temp\\a.txt", content: "hi" }, undefined, undefined, bizCtx);
  assert.equal(preWrite.isError, true);
  assert.match(String((preWrite.content[0] as any)?.text), /lacks persistent-results-v1\/journal-epoch-v1 required for managed execution/);

  // 1b. Lost leadership mid-node_update right before callNodeBootstrapStaging propagates StageCommitUnavailableError (never swallowed into toolErrorResult)!
  deposeBeforeBootstrapStaging = true;
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-upd-deposed", toolName: "node_update" }, undefined, "ci-upd-deposed");
  await assert.rejects(
    () => registry.get("node_update")!.execute("tc-upd-deposed", { node: "genB" }, undefined, undefined, ctx),
    (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
  );
  assert.equal(genBSessionReconciled, false, "deposed leader must fail closed before /command/reconcile dispatches");
  deposeBeforeBootstrapStaging = false;
  leaderAlive = true;

  // 1c. Non-JSON HTTP 200 HTML response during bootstrapStaging fails cleanly without advancing lane.nextSeq!
  genBReturnHtmlOnStart = true;
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-upd-genB-html", toolName: "node_update" }, undefined, "ci-upd-genB-html");
  const htmlFailRes = await registry.get("node_update")!.execute("tc-upd-genB-html", { node: "genB" }, undefined, undefined, ctx);
  assert.equal(htmlFailRes.isError, true);
  assert.equal(genBSeq, 5, "non-JSON 200 on bootstrapStaging /start must not consume sequence");
  genBReturnHtmlOnStart = false;

  // 2. Generation B ("genB") node_update reconciles session stream, uploads with commandSeq, commits ONLY /update stage (epoch undefined), and upgrades!
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-upd-genB", toolName: "node_update" }, undefined, "ci-upd-genB");
  const genBRes = await withNodeFenceToken("clusterA:3:9", () =>
    registry.get("node_update")!.execute("tc-upd-genB", { node: "genB" }, undefined, undefined, ctx),
  );
  assert.equal(genBRes.isError, false, JSON.stringify(genBRes.content));
  assert.equal((genBRes.details as any).updateStatus, "verified");
  assert.equal(genBSessionReconciled, true);
  // Every mutating bootstrap request carried x-hecatos-fence
  for (const c of genBCalls.filter((x) => ["/command/reconcile", "/transfer/upload/start", "/transfer/upload/commit", "/update"].includes(x.url))) {
    assert.equal(c.fence, "clusterA:3:9", `missing fence on ${c.url}`);
  }
  const genBStages = (await coordinator.readStages(sid, "main")).filter(
    ({ stage }) => stage.kind === "node_request" && (stage.payload as any)?.callInstanceId === "ci-upd-genB",
  );
  assert.equal(genBStages.length, 1, "only /update must commit a node_request stage on legacy bootstrap");
  assert.equal((genBStages[0]!.stage.payload as any).pathname, "/update");
  assert.equal((genBStages[0]!.stage.payload as any).journalEpoch, undefined);

  // 2b. Post-upgrade node_write on genB in the SAME session sid preserves lane.nextSeq continuity (seq 6) and refreshes to durable-genB-epoch-v2!
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-w-genB-post", toolName: "node_write" }, undefined, "ci-w-genB-post");
  const genBPostWrite = await registry.get("node_write")!.execute(
    "tc-w-genB-post",
    { node: "genB", path: "C:\\temp\\post.txt", content: "ok" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(genBPostWrite.isError, false, JSON.stringify(genBPostWrite.content));

  // 3. Generation A: staging commit + abort 500 failure before /update does NOT poison recovering = true!
  genAFailCommit = true;
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-upd-genA-fail", toolName: "node_update" }, undefined, "ci-upd-genA-fail");
  const genAFailRes = await registry.get("node_update")!.execute("tc-upd-genA-fail", { node: "genA" }, undefined, undefined, ctx);
  assert.equal(genAFailRes.isError, true);
  assert.equal(sessionIsRecovering(sid), false, "failed bootstrap staging must never wedge session in recovering");
  assert.equal(genACalls.some((c) => c.url.startsWith("/command/")), false, "Gen A must never call /command/*");

  // 4. Generation A: node_update succeeds without /command/head, invalidates health cache, and unlocks managed node_write!
  genAFailCommit = false;
  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-upd-genA-ok", toolName: "node_update" }, undefined, "ci-upd-genA-ok");
  const genAOkRes = await registry.get("node_update")!.execute("tc-upd-genA-ok", { node: "genA" }, undefined, undefined, ctx);
  assert.equal(genAOkRes.isError, false, JSON.stringify(genAOkRes.content));
  assert.equal((genAOkRes.details as any).updateStatus, "verified");

  await coordinator.commit(sid, "main", "tool_call", { toolCallId: "tc-w-post", toolName: "node_write" }, undefined, "ci-w-post");
  const postWrite = await registry.get("node_write")!.execute("tc-w-post", { node: "genA", path: "/tmp/a.txt", content: "hi" }, undefined, undefined, ctx);
  assert.equal(postWrite.isError, false, JSON.stringify(postWrite.content));
});

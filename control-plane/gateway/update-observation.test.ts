import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandLanes } from "./command-lanes.ts";
import { createOperationsTools } from "./tools/operations.ts";
import { createTransferTools, validateDownloadLocalPath } from "./tools/transfer.ts";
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
        binarySha256: versionCounter > 1 ? binSha : "0".repeat(64),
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

  // 2. Offline .sig JSON envelope is picked up and forwards signature + version + buildSeq
  const buildSeq = 1733500010;
  const targetVer = "2.1.0";
  const sidecarSig = sign(
    null,
    Buffer.from(`${NODE_UPDATE_SIGNATURE_PREFIX}${binSha}\nlinux/amd64\n${targetVer}\n${buildSeq}`, "utf8"),
    privateKey,
  ).toString("base64");
  await writeFile(sigPath, JSON.stringify({
    version: targetVer,
    buildSeq,
    os: "linux",
    arch: "amd64",
    sha256: binSha,
    signature: sidecarSig,
  }));
  const resSidecar = await tools.node_update.execute("tc-upd-2", { node: "n1" }, undefined, undefined, ctx);
  assert.equal(resSidecar.isError, false, JSON.stringify(resSidecar.content));
  assert.equal(updatePayloads[1].signature, sidecarSig);
  assert.equal(updatePayloads[1].targetVersion, targetVer);
  assert.equal(updatePayloads[1].targetBuildSeq, buildSeq);

  // 3. Explicit params override .sig sidecar
  const resExplicit = await tools.node_update.execute(
    "tc-upd-3",
    { node: "n1", binaryPath: binPath, signature: "param-sig-override", targetVersion: " 3.5.0-rc1 ", targetBuildSeq: 777 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(resExplicit.isError, false, JSON.stringify(resExplicit.content));
  assert.equal(updatePayloads[2].signature, "param-sig-override");
  assert.equal(updatePayloads[2].targetVersion, "3.5.0-rc1");
  assert.equal(updatePayloads[2].targetBuildSeq, 777);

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

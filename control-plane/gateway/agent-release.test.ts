import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { BrainAuthError, BrainClient } from "../brain/client.ts";
import { createHostLeaderProxy } from "../brain/host-leader-proxy.ts";
import { StageCommitUnavailableError } from "../brain/stage-store.ts";
import { handleSlashCommand } from "../cli/cli-commands.ts";
import {
  compareNodeVsTarget,
  CURRENT_NODE_CAPABILITIES,
  evaluateNodeVersionStatus,
  inspectControllerAgentRelease,
  serializeControllerRelease,
} from "./agent-release.ts";
import { createGatewayServer } from "./gateway-server.ts";
import { healthBlock } from "./health.ts";
import { cachedSha256File, clearCachedSha256 } from "./local-files.ts";
import { McpToggleController } from "./mcp-config.ts";
import { createMcpGatewayHandler } from "./mcp-server.ts";
import type { NodeConfig } from "./node-client.ts";
import { setNodesConfigProvider } from "./nodes-config.ts";
import { createGatewayServices } from "./runtime.ts";

function shaHex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function startFakeNode(
  t: test.TestContext,
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void,
): Promise<{ url: string; port: number }> {
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    let body: any = {};
    try {
      body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    } catch {
      body = {};
    }
    handler(req, res, body);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  });
  const port = (srv.address() as any).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

test("cachedSha256File caches hits, invalidates on mutation, and fails closed on symlinks", async (t) => {
  clearCachedSha256();
  const dir = await mkdtemp(join(tmpdir(), "hecatos-sha-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binPath = join(dir, "node-agent-linux-amd64");
  await writeFile(binPath, "binary-v1");
  const first = await cachedSha256File(binPath);
  assert.ok(first);
  assert.equal(first.sha256, shaHex("binary-v1"));
  assert.equal(first.size, 9);

  // Cache hit returns identical digest.
  const second = await cachedSha256File(binPath);
  assert.equal(second?.sha256, first.sha256);

  // Mutation invalidates cache cleanly.
  await writeFile(binPath, "binary-v2-updated");
  const third = await cachedSha256File(binPath);
  assert.equal(third?.sha256, shaHex("binary-v2-updated"));
  assert.equal(third?.size, 17);

  // Symlink is rejected fail-closed by default.
  const linkPath = join(dir, "node-agent-link");
  await symlink(binPath, linkPath);
  assert.equal(await cachedSha256File(linkPath), null);
  assert.equal(await cachedSha256File(join(dir, "nonexistent")), null);
});

test("inspectControllerAgentRelease & evaluateNodeVersionStatus cover manifest states, source staleness, signature sidecars, and all drift states", async (t) => {
  clearCachedSha256();
  const dir = await mkdtemp(join(tmpdir(), "hecatos-release-inspect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const linuxBytes = Buffer.from("linux-amd64-binary-payload");
  const darwinBytes = Buffer.from("darwin-arm64-binary-payload");
  const linuxSha = shaHex(linuxBytes);
  const darwinSha = shaHex(darwinBytes);
  const linuxBin = join(dir, "node-agent-linux-amd64");
  const darwinBin = join(dir, "node-agent-darwin-arm64");
  await writeFile(linuxBin, linuxBytes);
  await writeFile(darwinBin, darwinBytes);
  await writeFile(join(dir, "VERSION"), "0.4.0\n");

  const cfg: any = { nodes: [], bootstrap: { agentDir: dir } };

  // 1. Missing manifest -> manifestStatus: "missing", binaries still hashed from disk.
  const missingRel = await inspectControllerAgentRelease(cfg);
  assert.equal(missingRel.manifestStatus, "missing");
  assert.equal(missingRel.sourceVersion, "0.4.0");
  assert.equal(missingRel.artifacts["linux/amd64"].exists, true);
  assert.equal(missingRel.artifacts["linux/amd64"].sha256, linuxSha);
  assert.equal(missingRel.artifacts["linux/amd64"].manifestMatchesDisk, false);

  // 2. Invalid manifests: empty artifacts, bad sigFile traversal, symlink manifest.
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, version: "0.4.0-abc", buildSeq: 100, artifacts: {} }),
  );
  assert.equal((await inspectControllerAgentRelease(cfg)).manifestStatus, "invalid");

  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      version: "0.4.0-abc",
      buildSeq: 100,
      artifacts: {
        "linux/amd64": { file: "node-agent-linux-amd64", sha256: linuxSha, size: linuxBytes.length, sigFile: "../evil.sig" },
      },
    }),
  );
  assert.equal((await inspectControllerAgentRelease(cfg)).manifestStatus, "invalid");

  // Symlink manifest MUST be rejected fail-closed without leaking host path.
  const outsideManifest = join(dir, "real-manifest.json");
  await writeFile(outsideManifest, "{}");
  await rm(join(dir, "manifest.json"), { force: true });
  await symlink(outsideManifest, join(dir, "manifest.json"));
  const symManifestRel = await inspectControllerAgentRelease(cfg);
  assert.equal(symManifestRel.manifestStatus, "invalid");
  assert.equal(symManifestRel.manifestError, "symlink is not permitted");
  await rm(join(dir, "manifest.json"), { force: true });

  // 3. Valid manifest matching both on-disk binaries + valid .sig on linux, corrupt .sig on darwin.
  const validManifest = {
    schemaVersion: 1,
    version: "0.4.0-abc1234",
    baseVersion: "0.4.0",
    buildSeq: 200,
    gitCommit: "abc1234",
    gitDirty: false,
    builtAt: "2026-12-17T06:00:00Z",
    signed: true,
    artifacts: {
      "linux/amd64": { file: "node-agent-linux-amd64", sha256: linuxSha, size: linuxBytes.length, sigFile: "node-agent-linux-amd64.sig" },
      "darwin/arm64": { file: "node-agent-darwin-arm64", sha256: darwinSha, size: darwinBytes.length },
    },
  };
  await writeFile(join(dir, "manifest.json"), JSON.stringify(validManifest));
  await writeFile(
    `${linuxBin}.sig`,
    JSON.stringify({ version: "0.4.0-abc1234", buildSeq: 200, os: "linux", arch: "amd64", sha256: linuxSha, signature: "c2ln" }),
  );
  // Corrupt/wrong-SHA .sig on darwin MUST evaluate as signed: false!
  await writeFile(
    `${darwinBin}.sig`,
    JSON.stringify({ version: "0.4.0-abc1234", buildSeq: 200, os: "darwin", arch: "arm64", sha256: "f".repeat(64), signature: "c2ln" }),
  );

  const validRel = await inspectControllerAgentRelease(cfg);
  assert.equal(validRel.manifestStatus, "valid");
  assert.equal(validRel.artifacts["linux/amd64"].manifestMatchesDisk, true);
  assert.equal(validRel.artifacts["linux/amd64"].signed, true);
  assert.equal(validRel.artifacts["darwin/arm64"].signed, false);
  // allowLocalResources=false redacts host agentDir path in serialized output.
  assert.equal("agentDir" in serializeControllerRelease(validRel, false), false);
  assert.equal(serializeControllerRelease(validRel, true).agentDir, dir);

  // 4. compareNodeVsTarget edge cases.
  assert.equal(compareNodeVsTarget("0.4.0-abc", 0, "0.4.0-def", 200), null);
  assert.equal(compareNodeVsTarget("0.5.0", 0, "0.4.0-abc", 200), 1);
  assert.equal(compareNodeVsTarget("0.3.9", undefined, "0.4.0-abc", 200), -1);
  assert.equal(compareNodeVsTarget("0.4.0-abc", 250, "0.4.0-def", 200), 1);

  const fullCaps = [...CURRENT_NODE_CAPABILITIES];

  // 5. Evaluate all 6 NodeUpdateState branches + upgradeBlockedReason + __proto__ safety.
  assert.equal(
    evaluateNodeVersionStatus(
      { os: "linux", arch: "amd64", version: "0.4.0-abc1234", buildSeq: 200, binarySha256: linuxSha, capabilities: fullCaps, mode: "open" },
      validRel,
    ).state,
    "up_to_date",
  );

  const outdatedSigned = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-old", buildSeq: 100, binarySha256: "1".repeat(64), capabilities: [...fullCaps, "update-signature-v3"], mode: "open" },
    validRel,
  );
  assert.equal(outdatedSigned.state, "outdated");
  assert.equal(outdatedSigned.canUpgrade, true);

  const missingSig = evaluateNodeVersionStatus(
    { os: "darwin", arch: "arm64", version: "0.4.0-old", buildSeq: 100, binarySha256: "1".repeat(64), capabilities: [...fullCaps, "update-signature-v3"], mode: "open" },
    validRel,
  );
  assert.equal(missingSig.state, "outdated");
  assert.equal(missingSig.canUpgrade, false);
  assert.equal(missingSig.upgradeBlockedReason, "missing_update_signature");

  const allowlistBlocked = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-old", buildSeq: 100, binarySha256: "1".repeat(64), capabilities: fullCaps, mode: "allowlist" },
    validRel,
  );
  assert.equal(allowlistBlocked.canUpgrade, false);
  assert.equal(allowlistBlocked.upgradeBlockedReason, "node_allowlist_mode");

  const localDisabled = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-old", buildSeq: 100, binarySha256: "1".repeat(64), capabilities: fullCaps, mode: "open" },
    validRel,
    { allowLocalResources: false },
  );
  assert.equal(localDisabled.canUpgrade, false);
  assert.equal(localDisabled.upgradeBlockedReason, "local_resources_disabled");

  const rebuildMissingCaps = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-abc1234", buildSeq: 200, binarySha256: linuxSha, capabilities: ["bg-io-v1"], mode: "open" },
    validRel,
  );
  assert.equal(rebuildMissingCaps.state, "rebuild_required");
  assert.equal(rebuildMissingCaps.canUpgrade, false);

  const ahead = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-canary", buildSeq: 300, binarySha256: "2".repeat(64), capabilities: fullCaps, mode: "open" },
    validRel,
  );
  assert.equal(ahead.state, "ahead_of_controller");
  assert.equal(ahead.canUpgrade, false);

  const noBin = evaluateNodeVersionStatus(
    { os: "windows", arch: "amd64", version: "0.4.0", binarySha256: "3".repeat(64), capabilities: fullCaps, mode: "open" },
    validRel,
  );
  assert.equal(noBin.state, "no_local_binary");

  const unknownNoSha = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-custom", binarySha256: "", capabilities: fullCaps, mode: "open" },
    validRel,
  );
  assert.equal(unknownNoSha.state, "unknown");

  // Even without binarySha256, strictly older semver is detected as outdated!
  const olderNoSha = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.3.0", binarySha256: "", capabilities: fullCaps, mode: "open" },
    validRel,
  );
  assert.equal(olderNoSha.state, "outdated");

  // Same version string with older buildSeq renders buildSeq delta (not vX -> vX).
  const sameVerOlderSeq = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-abc1234", buildSeq: 150, binarySha256: "8".repeat(64), capabilities: fullCaps, mode: "open" },
    validRel,
  );
  assert.equal(sameVerOlderSeq.state, "outdated");
  assert.match(sameVerOlderSeq.reason, /#150 → #200/);

  const protoUnsafe = evaluateNodeVersionStatus(
    { os: "__proto__", arch: "constructor", version: "0.4.0", capabilities: fullCaps },
    validRel,
  );
  assert.equal(protoUnsafe.state, "unknown");
  assert.equal(protoUnsafe.unsupportedPlatform, true);
  const bsdHealth = { hostname: "bsd", os: "freebsd", arch: "amd64", version: "0.4.0", mode: "open", uptime: 10, capabilities: [] };
  const bsdStatus = evaluateNodeVersionStatus(bsdHealth, validRel);
  const unsupportedBlock = healthBlock(
    { name: "node-bsd", url: "http://127.0.0.1:18789", token: "tok" },
    bsdHealth,
    bsdStatus,
  ).join("\n");
  assert.doesNotMatch(unsupportedBlock, /run node_update/);
  assert.match(unsupportedBlock, /missing capabilities:.*unsupported platform freebsd\/amd64/);

  // 6. Source staleness check with go.mod: newer *_test.go does NOT trigger stale, newer main.go DOES!
  const oldTime = new Date(Date.now() - 120_000);
  const newTime = new Date(Date.now() - 5_000);
  await writeFile(join(dir, "go.mod"), "module node-agent\n");
  await utimes(join(dir, "go.mod"), oldTime, oldTime);
  await utimes(join(dir, "VERSION"), oldTime, oldTime);
  await utimes(linuxBin, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await writeFile(join(dir, "foo_test.go"), "package main\n");
  await utimes(join(dir, "foo_test.go"), newTime, newTime);
  assert.equal((await inspectControllerAgentRelease(cfg)).artifacts["linux/amd64"].localBuildStale, false);

  await writeFile(join(dir, "main.go"), "package main\n");
  await utimes(join(dir, "main.go"), newTime, newTime);
  const staleSrcRel = await inspectControllerAgentRelease(cfg);
  assert.equal(staleSrcRel.localBuildStale, true);
  assert.equal(staleSrcRel.artifacts["linux/amd64"].localBuildStale, true);

  // 7. Rewriting linux binary without updating manifest -> manifestStatus: "stale" & targetVersion omitted.
  await writeFile(linuxBin, "rebuilt-linux-binary");
  const staleManifestRel = await inspectControllerAgentRelease(cfg);
  assert.equal(staleManifestRel.manifestStatus, "stale");
  const vsStale = evaluateNodeVersionStatus(
    { os: "linux", arch: "amd64", version: "0.4.0-old", binarySha256: "9".repeat(64), capabilities: fullCaps, mode: "open" },
    staleManifestRel,
  );
  assert.equal(vsStale.targetVersion, undefined, "mismatched manifest version must not be reported for disk binary");

  // 8. healthBlock renders buildSeq, preserves capabilities(N): ..., includes drift line, and summarizes full standard capability sets.
  const block = healthBlock(
    { name: "node-1", url: "http://127.0.0.1:18789", token: "tok" },
    { hostname: "h1", os: "linux", arch: "amd64", version: "0.4.0-old", buildSeq: 100, mode: "open", uptime: 90, capabilities: ["bg-io-v1"] },
    outdatedSigned,
  ).join("\n");
  assert.match(block, /v0\.4\.0-old #100/);
  assert.match(block, /capabilities\(1\): bg-io-v1/);
  assert.match(block, /version: update available: v0\.4\.0-old → v0\.4\.0-abc1234/);

  const fullBlock = healthBlock(
    { name: "node-full", url: "http://127.0.0.1:18789", token: "tok" },
    {
      hostname: "h-full",
      os: "darwin",
      arch: "arm64",
      version: "0.4.0-abc1234",
      buildSeq: 200,
      mode: "open",
      uptime: 90,
      capabilities: [...CURRENT_NODE_CAPABILITIES, "xattr-preserve-v1"],
    },
    undefined,
    "summary",
  ).join("\n");
  assert.match(fullBlock, new RegExp(`capabilities\\(${CURRENT_NODE_CAPABILITIES.length + 1}\\): all ${CURRENT_NODE_CAPABILITIES.length} standard \\+ xattr-preserve-v1`));
  assert.doesNotMatch(fullBlock, /missing capabilities/);
});

test("GET /nodes?probe=1, POST /nodes/upgrade matrix, --gateway-only lock serialization, 403 non-auth handling, proxy forwarding, and CLI /nodes upgrade", async (t) => {
  clearCachedSha256();
  const dir = await mkdtemp(join(tmpdir(), "hecatos-fleet-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const linuxBytes = Buffer.from("fleet-linux-v0.4.1-binary");
  const linuxSha = shaHex(linuxBytes);
  const darwinBytes = Buffer.from("fleet-darwin-v0.4.1-binary");
  const darwinSha = shaHex(darwinBytes);
  await writeFile(join(dir, "node-agent-linux-amd64"), linuxBytes);
  await writeFile(join(dir, "node-agent-darwin-arm64"), darwinBytes);
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      version: "0.4.1-abc1234",
      baseVersion: "0.4.1",
      buildSeq: 500,
      artifacts: {
        "linux/amd64": { file: "node-agent-linux-amd64", sha256: linuxSha, size: linuxBytes.length },
        "darwin/arm64": { file: "node-agent-darwin-arm64", sha256: darwinSha, size: darwinBytes.length },
      },
    }),
  );

  const fullCaps = [...CURRENT_NODE_CAPABILITIES];

  // Stateful mock node A: starts outdated, upgrades once, tracks /update hits.
  let nodeAInst = 1;
  let nodeASha = "1".repeat(64);
  let nodeAVer = "0.4.0-old";
  let nodeABuildSeq = 100;
  let nodeAUpdates = 0;
  const nodeASrv = await startFakeNode(t, (req, res, body) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(
        JSON.stringify({
          ok: true,
          hostname: "host-a",
          os: "linux",
          arch: "amd64",
          version: nodeAVer,
          buildSeq: nodeABuildSeq,
          instanceId: `inst-a-${nodeAInst}`,
          binarySha256: nodeASha,
          mode: "open",
          uptime: 50,
          capabilities: fullCaps,
        }),
      );
      return;
    }
    if (req.url === "/command/head") {
      res.end(JSON.stringify({ nextSeq: 1 }));
      return;
    }
    if (req.url === "/transfer/upload/start") {
      res.end(JSON.stringify({ uploadId: "u-a" }));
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
      res.end(JSON.stringify({ path: "/tmp/up", bytes: linuxBytes.length }));
      return;
    }
    if (req.url === "/update") {
      nodeAUpdates++;
      setTimeout(() => {
        nodeAInst++;
        nodeASha = body.sha256;
        nodeAVer = "0.4.1-abc1234";
        nodeABuildSeq = 500;
        res.end(JSON.stringify({ ok: true, version: nodeAVer }));
      }, 60);
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
  });

  // Mock node B: up-to-date.
  const nodeBSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-b",
        os: "linux",
        arch: "amd64",
        version: "0.4.1-abc1234",
        buildSeq: 500,
        instanceId: "inst-b-1",
        binarySha256: linuxSha,
        mode: "open",
        uptime: 100,
        capabilities: fullCaps,
      }),
    );
  });

  // Mock node C: allowlist mode (blocked).
  const nodeCSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-c",
        os: "linux",
        arch: "amd64",
        version: "0.4.0-old",
        buildSeq: 100,
        instanceId: "inst-c-1",
        binarySha256: "2".repeat(64),
        mode: "allowlist",
        uptime: 100,
        capabilities: fullCaps,
      }),
    );
  });

  // Mock node D: requires update-signature-v3 without .sig sidecar.
  const nodeDSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-d",
        os: "darwin",
        arch: "arm64",
        version: "0.4.0-old",
        buildSeq: 100,
        instanceId: "inst-d-1",
        binarySha256: "3".repeat(64),
        mode: "open",
        uptime: 100,
        capabilities: [...fullCaps, "update-signature-v3"],
      }),
    );
  });

  // Mock node E: ahead of controller.
  const nodeESrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-e",
        os: "linux",
        arch: "amd64",
        version: "0.4.1-canary",
        buildSeq: 900,
        instanceId: "inst-e-1",
        binarySha256: "4".repeat(64),
        mode: "open",
        uptime: 100,
        capabilities: fullCaps,
      }),
    );
  });

  // Mock node F: unknown (no binarySha256, full caps, same base version, buildSeq=0).
  const nodeFSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-f",
        os: "linux",
        arch: "amd64",
        version: "0.4.1-dev",
        buildSeq: 0,
        instanceId: "inst-f-1",
        binarySha256: "",
        mode: "open",
        uptime: 100,
        capabilities: fullCaps,
      }),
    );
  });

  // Mock node G: ALREADY up-to-date --allowlist node (must report up_to_date in --all, NOT blocked_allowlist/failed!).
  const nodeGSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-g",
        os: "linux",
        arch: "amd64",
        version: "0.4.1-abc1234",
        buildSeq: 500,
        instanceId: "inst-g-1",
        binarySha256: linuxSha,
        mode: "allowlist",
        uptime: 100,
        capabilities: fullCaps,
      }),
    );
  });

  // Mock node H: ALREADY up-to-date unsigned update-signature-v3 node (force: true must report blocked_missing_signature!).
  const nodeHSrv = await startFakeNode(t, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        hostname: "host-h",
        os: "darwin",
        arch: "arm64",
        version: "0.4.1-abc1234",
        buildSeq: 500,
        instanceId: "inst-h-1",
        binarySha256: darwinSha,
        mode: "open",
        uptime: 100,
        capabilities: [...fullCaps, "update-signature-v3"],
      }),
    );
  });

  const nodesCfg: NodeConfig[] = [
    { name: "node-a", url: nodeASrv.url, token: "t" },
    { name: "node-b", url: nodeBSrv.url, token: "t" },
    { name: "node-c", url: nodeCSrv.url, token: "t" },
    { name: "node-d", url: nodeDSrv.url, token: "t" },
    { name: "node-e", url: nodeESrv.url, token: "t" },
    { name: "node-f", url: nodeFSrv.url, token: "t" },
    { name: "node-g", url: nodeGSrv.url, token: "t" },
    { name: "node-h", url: nodeHSrv.url, token: "t" },
  ];
  setNodesConfigProvider(() => ({ nodes: nodesCfg, bootstrap: { agentDir: dir } } as any));
  t.after(() => setNodesConfigProvider(undefined));

  // 1. Gateway with allowLocalResources=false -> GET /nodes sets canUpgrade=false & omits agentDir, POST /nodes/upgrade returns 403,
  //    and BrainClient does NOT throw BrainAuthError on 403 managed_local_resource_unsupported (while generic 403 still throws BrainAuthError)!
  const lockedGw = createGatewayServer({ allowLocalResources: false, mcpEnabled: false, bearerToken: "sec" });
  lockedGw.server.listen(0, "127.0.0.1");
  await once(lockedGw.server, "listening");
  t.after(() => lockedGw.close());
  const lockedUrl = `http://127.0.0.1:${(lockedGw.server.address() as any).port}`;

  const makeBrainFetchForGateway = (targetOrigin: string): typeof fetch =>
    async (input, init) => {
      const u = new URL(String(input));
      if (u.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            executable: true,
            activationId: "act-test",
            leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return fetch(`${targetOrigin}${u.pathname}${u.search}`, init);
    };

  const lockedClient = new BrainClient(lockedUrl, "sec", [], { fetchImpl: makeBrainFetchForGateway(lockedUrl) });
  const lockedNodes = await lockedClient.request("/nodes?probe=1");
  assert.equal("agentDir" in lockedNodes.controllerRelease, false);
  const lockedNodeA = lockedNodes.nodes.find((n: any) => n.name === "node-a");
  assert.equal(lockedNodeA.versionStatus.state, "outdated");
  assert.equal(lockedNodeA.versionStatus.canUpgrade, false);
  assert.equal(lockedNodeA.versionStatus.upgradeBlockedReason, "local_resources_disabled");

  await assert.rejects(
    () => lockedClient.request("/nodes/upgrade", { all: true }),
    (err: unknown) => !(err instanceof BrainAuthError) && /Local host resources/.test(String(err)),
  );

  // Generic 403 (e.g., forbidden_origin) MUST still throw BrainAuthError.
  const badAuthClient = new BrainClient(lockedUrl, "sec", [], {
    fetchImpl: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            executable: true,
            activationId: "act-test",
            leadership: { protocolVersion: 2, capabilities: ["host-activation-v1"] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "forbidden_origin" }), { status: 403 });
    },
  });
  await assert.rejects(() => badAuthClient.request("/nodes/upgrade", { all: true }), BrainAuthError);

  // 2. Gateway with allowLocalResources=true and mcpEnabled=false (upgrade works even when /mcp is OFF!).
  const gw = createGatewayServer({ allowLocalResources: true, mcpEnabled: false, bearerToken: "sec" });
  gw.server.listen(0, "127.0.0.1");
  await once(gw.server, "listening");
  t.after(() => gw.close());
  const gwUrl = `http://127.0.0.1:${(gw.server.address() as any).port}`;
  const client = new BrainClient(gwUrl, "sec", [], { fetchImpl: makeBrainFetchForGateway(gwUrl) });

  // Dry-run covers the entire state matrix without mutating node-a.
  const dry = await client.request("/nodes/upgrade", { all: true, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.summary.total, 8);
  assert.equal(dry.summary.wouldUpgrade, 1);
  assert.equal(dry.summary.upToDate, 3); // node-b, node-g (up-to-date allowlist!), node-h (up-to-date signed!)
  assert.equal(dry.summary.skipped, 4); // node-c allowlist, node-d missing_sig, node-e ahead, node-f unknown
  assert.equal(dry.summary.failed, 0);
  assert.equal(nodeAUpdates, 0);
  const byName = new Map(dry.results.map((r: any) => [r.node, r.status]));
  assert.equal(byName.get("node-a"), "would_upgrade");
  assert.equal(byName.get("node-b"), "up_to_date");
  assert.equal(byName.get("node-c"), "blocked_allowlist");
  assert.equal(byName.get("node-d"), "blocked_missing_signature");
  assert.equal(byName.get("node-e"), "skipped_ahead");
  assert.equal(byName.get("node-f"), "skipped_unknown");
  assert.equal(byName.get("node-g"), "up_to_date");
  assert.equal(byName.get("node-h"), "up_to_date");

  // force: true on up-to-date unsigned update-signature-v3 node-h MUST classify as blocked_missing_signature in BOTH dryRun and live!
  const forceSigDry = await client.request("/nodes/upgrade", { nodes: ["node-h"], force: true, dryRun: true });
  assert.equal(forceSigDry.results[0].status, "blocked_missing_signature");
  assert.equal(forceSigDry.summary.wouldUpgrade, 0);
  const forceSigLive = await client.request("/nodes/upgrade", { nodes: ["node-h"], force: true });
  assert.equal(forceSigLive.ok, false);
  assert.equal(forceSigLive.results[0].status, "blocked_missing_signature");

  // Up-to-date --allowlist node-g succeeds as up_to_date in live execution (does NOT fail fleet upgrade!).
  const allowlistUpToDate = await client.request("/nodes/upgrade", { nodes: ["node-g"] });
  assert.equal(allowlistUpToDate.ok, true);
  assert.equal(allowlistUpToDate.results[0].status, "up_to_date");

  // Concurrent POST /nodes/upgrade on node-a serializes via internalNodeLocks -> node-a upgrades ONCE, second sees up_to_date!
  const [up1, up2] = await Promise.all([
    client.request("/nodes/upgrade", { nodes: ["node-a"] }),
    client.request("/nodes/upgrade", { nodes: ["node-a"] }),
  ]);
  assert.equal(nodeAUpdates, 1, "concurrent /nodes/upgrade against same node must serialize and upgrade only once");
  const statuses = [up1.results[0].status, up2.results[0].status].sort();
  assert.deepEqual(statuses, ["up_to_date", "upgraded"]);

  // stopOnError halts after blocked_allowlist failure without touching subsequent nodes.
  const stopped = await client.request("/nodes/upgrade", { nodes: ["node-c", "node-b"], stopOnError: true });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.results[0].status, "blocked_allowlist");
  assert.equal(stopped.results[1].status, "skipped_stopped");

  // 3. CLI /nodes (including trailing space) and /nodes upgrade --dry-run --all.
  const out = new PassThrough();
  let captured = "";
  out.on("data", (c) => { captured += c.toString("utf8"); });
  const plainStyle: any = { green: (x: string) => x, red: (x: string) => x, yellow: (x: string) => x, cyan: (x: string) => x, bold: (x: string) => x, dim: (x: string) => x };
  const cliCtx = { client, getSessionId: () => "s1", switchSession: () => {}, close: () => {}, stdout: out, s: plainStyle };

  await handleSlashCommand("/nodes   ", cliCtx);
  assert.match(captured, /Controller release: v0\.4\.1-abc1234 #500/);
  assert.match(captured, /node-a.*\[up-to-date\]/);
  assert.match(captured, /node-e.*\[ahead\]/);

  captured = "";
  await handleSlashCommand("/nodes upgrade --dry-run --all", cliCtx);
  assert.match(captured, /Dry-run summary: 0 would upgrade, 4 up-to-date, 4 skipped, 0 failed/);

  // CLI /nodes with missing manifest must not duplicate "(manifest missing)".
  await rm(join(dir, "manifest.json"), { force: true });
  captured = "";
  await handleSlashCommand("/nodes", cliCtx);
  assert.match(captured, /Controller release: manifest missing/);
  assert.doesNotMatch(captured, /manifest missing \(manifest missing\)/);

  // 4. Follower host-leader-proxy forwards POST /nodes/upgrade to leader.
  const proxy = createHostLeaderProxy({
    options: { peerHosts: {} },
    runtime: { executable: false, leadership: { leaderHostUrl: gwUrl } },
  } as any);
  const proxySrv = http.createServer(async (req, res) => {
    const send = (status: number, val: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(val));
    };
    const handled = await proxy.handleFollowerForwarding({
      request: req,
      response: res,
      url: new URL(req.url!, "http://127.0.0.1"),
      corsHeaders: {},
      send,
    });
    if (!handled) send(404, { error: "not_forwarded" });
  });
  proxySrv.listen(0, "127.0.0.1");
  await once(proxySrv, "listening");
  t.after(async () => {
    proxySrv.closeAllConnections?.();
    await new Promise<void>((r) => proxySrv.close(() => r()));
  });
  const proxyUrl = `http://127.0.0.1:${(proxySrv.address() as any).port}`;
  const fwdRes = await fetch(`${proxyUrl}/nodes/upgrade`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sec" },
    body: JSON.stringify({ nodes: ["node-a"], dryRun: true }),
  });
  assert.equal(fwdRes.status, 200);
  const fwdJson: any = await fwdRes.json();
  assert.equal(fwdJson.results[0].status, "up_to_date");
});

test("executeInternalTool propagates STAGE_COMMIT_UNAVAILABLE, survives /mcp off (onDisable), and aborts on closeAllSessions", async (t) => {
  const services = createGatewayServices();
  t.after(() => services.watchers.reset());
  const controller = new McpToggleController({
    mode: "full",
    initialEnabled: true,
    allowLocalResources: true,
    persistConfig: false,
  });

  // 1. wrapToolCall throwing STAGE_COMMIT_UNAVAILABLE MUST propagate (never swallowed).
  const handlerDemoted = createMcpGatewayHandler(services, controller, {
    wrapToolCall: async () => {
      throw new StageCommitUnavailableError("s-mcp", new Error("not leader"));
    },
  });
  await assert.rejects(
    () => handlerDemoted.executeInternalTool("node_update", { node: "n1" }),
    (err: any) => err?.code === "STAGE_COMMIT_UNAVAILABLE",
  );

  // 2. /mcp off (onDisable) MUST NOT abort internalInFlight, while closeAllSessions() MUST abort it!
  let observedSignal: AbortSignal | undefined;
  let releaseTool!: () => void;
  const toolWait = new Promise<void>((r) => { releaseTool = r; });
  const handlerAbort = createMcpGatewayHandler(services, controller, {
    wrapToolCall: async ({ signal }) => {
      observedSignal = signal;
      await toolWait;
      return { content: [{ type: "text", text: "done" }], details: {} };
    },
  });
  const pending = handlerAbort.executeInternalTool("node_update", { node: "n1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);

  await controller.setEnabled(false);
  assert.equal(observedSignal.aborted, false, "/mcp off must not abort /nodes/upgrade");

  handlerAbort.closeAllSessions();
  assert.equal(observedSignal.aborted, true, "closeAllSessions (demotion/shutdown) must abort /nodes/upgrade");
  releaseTool();
  await pending;

  // 3. Leader demotion abort (closeAllSessions while wrapToolCall throws plain AbortError) MUST invoke ensureReady -> LEADER_NOT_READY (503)!
  let demoteSignal: AbortSignal | undefined;
  let demoteReject!: (err: unknown) => void;
  const demoteWait = new Promise<never>((_res, rej) => { demoteReject = rej; });
  const handlerDemoteAbort = createMcpGatewayHandler(services, controller, {
    ensureReady: async () => {
      const err: any = new Error("leader stepped down");
      err.code = "LEADER_NOT_READY";
      throw err;
    },
    wrapToolCall: async ({ signal }) => {
      demoteSignal = signal;
      signal?.addEventListener("abort", () => {
        demoteReject(new DOMException("This operation was aborted", "AbortError"));
      }, { once: true });
      return await demoteWait;
    },
  });
  const demotePromise = handlerDemoteAbort.executeInternalTool("node_update", { node: "n1" });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(demoteSignal && !demoteSignal.aborted);
  handlerDemoteAbort.closeAllSessions();
  await assert.rejects(
    () => demotePromise,
    (err: any) => err?.code === "LEADER_NOT_READY",
  );
});

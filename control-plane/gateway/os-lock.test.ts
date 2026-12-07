import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireOsLock,
  createOsLockProbeState,
  darwinLockFilePath,
  isAllowedDarwinProbeSock,
  linuxAbstractLockAddr,
  NODES_CONFIG_LOCK_SCOPE,
  osLockDigestHex,
  OsLockBusyError,
  selectDarwinProbeSockPath,
  tryAcquireOsLock,
  windowsPipeLockName,
} from "./os-lock.ts";

test("os-lock path normalization and digests match Go golden values across platforms", () => {
  assert.equal(osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/tmp/nodes.json", "linux"), "fcfd7684069c41d3eb05e44a8a4f79aa");
  assert.equal(osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/Users/İpek/Σ/nodes.json", "darwin"), "0cadd3e96ae83bf2e7c4c26f9b379f63");
  assert.equal(osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "C:\\Users\\Admin\\nodes.json", "win32"), "4efe33d2bfb1bb6392dc894f7bb75e20");
  assert.equal(
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "C:\\User\\Nodes.JSON", "win32"),
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "c:/user/nodes.json", "win32"),
  );
  assert.equal(
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/User/Nodes.JSON", "darwin"),
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/user/nodes.json", "darwin"),
  );
  assert.notEqual(
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/User/Nodes.JSON", "linux"),
    osLockDigestHex(NODES_CONFIG_LOCK_SCOPE, "/user/nodes.json", "linux"),
  );
  assert.equal(
    linuxAbstractLockAddr(NODES_CONFIG_LOCK_SCOPE, "/tmp/nodes.json"),
    "\0hecatos-lock-v3-fcfd7684069c41d3eb05e44a8a4f79aa",
  );
  assert.equal(
    windowsPipeLockName(NODES_CONFIG_LOCK_SCOPE, "C:\\Users\\Admin\\nodes.json"),
    "\\\\.\\pipe\\hecatos-lock-v3-4efe33d2bfb1bb6392dc894f7bb75e20",
  );
});

test("darwin probe sock selection and allowlist validation", () => {
  const shortDir = "/private/tmp/hecatos-short";
  const shortSock = selectDarwinProbeSockPath(shortDir, "deadbeef");
  assert.equal(shortSock, "/private/tmp/hecatos-short/.ul-deadbeef.sock");

  const longDir = "/private/tmp/" + "a".repeat(95);
  const longSock = selectDarwinProbeSockPath(longDir, "deadbeef");
  assert.equal(longSock, "/tmp/.ul-deadbeef.sock");

  assert.equal(isAllowedDarwinProbeSock(shortSock, shortDir), true);
  assert.equal(isAllowedDarwinProbeSock("/tmp/.ul-deadbeef.sock", longDir), true);
  assert.equal(isAllowedDarwinProbeSock("/private/tmp/.ul-deadbeef.sock", longDir), true);

  for (const bad of [
    "",
    "/etc/passwd",
    "/var/run/docker.sock",
    join(shortDir, "evil.sock"),
    join(shortDir, ".ul-DEADBEEF.sock"),
    join(shortDir, ".ul-1234567.sock"),
    `${shortDir}/../.ul-deadbeef.sock`,
    "/tmp/.ul-deadbeef.sock/extra",
  ]) {
    assert.equal(isAllowedDarwinProbeSock(bad, shortDir), false, `expected reject: ${bad}`);
  }
});

test("os-lock failFast rejects alive holder immediately and reaps SIGKILL holder in one retry", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-os-lock-ff-"));
  const canonicalDir = realpathSync(dir);
  const target = join(canonicalDir, "resource.json");
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const osLockUrl = new URL("./os-lock.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { acquireOsLock } from ${JSON.stringify(osLockUrl)};
       await acquireOsLock({ scope: "test.scope.v3", canonicalTarget: ${JSON.stringify(target)}, lockBase: ${JSON.stringify(target)}, failFast: true });
       process.stdout.write("LOCKED\\n");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });

  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child timeout: " + stderr)), 10_000);
    child.stdout.once("data", (chunk) => {
      clearTimeout(timer);
      assert.match(String(chunk), /LOCKED/);
      resolve();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited ${code}: ${stderr}`));
    });
  });

  // Alive holder: failFast must throw OsLockBusyError promptly (without waiting 5s)
  const started = Date.now();
  await assert.rejects(
    () =>
      acquireOsLock({
        scope: "test.scope.v3",
        canonicalTarget: target,
        lockBase: target,
        failFast: true,
      }),
    OsLockBusyError,
  );
  assert.ok(Date.now() - started < 1500, "failFast waited too long against live holder");

  // Poll 150 times against an Atomics.wait-blocked holder to prove somaxconn=128 is never exhausted
  const probeState = createOsLockProbeState();
  for (let i = 0; i < 150; i++) {
    const got = await tryAcquireOsLock({
      scope: "test.scope.v3",
      canonicalTarget: target,
      lockBase: target,
      probeState,
    });
    assert.equal(got, undefined, `tick ${i} unexpectedly acquired lock held by Atomics.wait child`);
  }

  // SIGKILL the holder -> failFast must detect dead holder, reap it, and acquire on single retry
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;

  const acquired = await acquireOsLock({
    scope: "test.scope.v3",
    canonicalTarget: target,
    lockBase: target,
    failFast: true,
  });
  await acquired.release();

  const leftover = (await readdir(canonicalDir)).filter(
    (name) => name.endsWith(".lock.v3") || name.includes(".reap.") || name.startsWith(".ul-"),
  );
  assert.deepEqual(leftover, []);
});

test("darwin recursive dead-reaper recovery and single-connect caching", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-darwin-reap-"));
  const canonicalDir = realpathSync(dir);
  const target = join(canonicalDir, "nodes.json");
  const lockFile = darwinLockFilePath(target);
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 1) Verify probe connect caching: live socket counts accepts across 160 ticks
  let acceptCount = 0;
  const liveSock = selectDarwinProbeSockPath(canonicalDir, randomBytes(4).toString("hex"));
  const server = createServer((s) => {
    acceptCount++;
    s.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(liveSock, () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await writeFile(
    lockFile,
    JSON.stringify({ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", pid: process.pid, sock: liveSock }) + "\n",
  );
  const probeState = createOsLockProbeState();
  for (let i = 0; i < 160; i++) {
    const got = await tryAcquireOsLock({
      scope: NODES_CONFIG_LOCK_SCOPE,
      canonicalTarget: target,
      lockBase: target,
      probeState,
    });
    assert.equal(got, undefined);
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(acceptCount, 1, "expected at most 1 connect per observed lock id across 160 ticks");
  await new Promise<void>((resolve) => server.close(() => resolve()));

  // 2) Dead holder + dead reaper (both with current PID so probe gets ENOENT -> dead!)
  const deadHolderId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const deadReaperId = "cccccccccccccccccccccccccccccccc";
  await writeFile(
    lockFile,
    JSON.stringify({
      id: deadHolderId,
      pid: process.pid,
      sock: selectDarwinProbeSockPath(canonicalDir, "dead0001"),
    }) + "\n",
  );
  await writeFile(
    `${target}.reap.${deadHolderId}`,
    JSON.stringify({
      id: deadReaperId,
      pid: process.pid,
      sock: selectDarwinProbeSockPath(canonicalDir, "dead0002"),
    }) + "\n",
  );

  const handle = await acquireOsLock({
    scope: NODES_CONFIG_LOCK_SCOPE,
    canonicalTarget: target,
    lockBase: target,
    failFast: true,
  });
  await handle.release();

  const leftover = (await readdir(canonicalDir)).filter(
    (name) => name.endsWith(".lock.v3") || name.includes(".reap.") || name.startsWith(".ul-"),
  );
  assert.deepEqual(leftover, []);

  // Case-insensitive APFS directory match in isAllowedDarwinProbeSock
  assert.equal(
    isAllowedDarwinProbeSock("/Users/Admin/.pi/agent/.ul-1234abcd.sock", "/users/admin/.pi/agent"),
    true,
  );
  assert.equal(
    isAllowedDarwinProbeSock("/Users/Admin/.pi/other/.ul-1234abcd.sock", "/users/admin/.pi/agent"),
    false,
  );
  for (const forged of [
    "\\tmp/.ul-deadbeef.sock",
    "\\private\\tmp/.ul-deadbeef.sock",
    "/Users/Admin/a\\b/.ul-deadbeef.sock",
  ]) {
    assert.equal(isAllowedDarwinProbeSock(forged, "/Users/Admin/a/b"), false, `must reject ${forged}`);
  }
});

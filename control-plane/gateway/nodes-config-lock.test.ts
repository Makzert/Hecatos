import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mutateConfig, nodesConfigLockDescriptor } from "./onboarding/config.ts";
import {
  linuxAbstractLockAddr,
  NODES_CONFIG_LOCK_SCOPE,
  osLockDigestHex,
  windowsPipeLockName,
} from "./os-lock.ts";

test("nodes config OS lock normalizes platform paths consistently", () => {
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
  assert.equal(linuxAbstractLockAddr(NODES_CONFIG_LOCK_SCOPE, "/tmp/nodes.json"), "\0hecatos-lock-v3-fcfd7684069c41d3eb05e44a8a4f79aa");
  assert.equal(windowsPipeLockName(NODES_CONFIG_LOCK_SCOPE, "C:\\Users\\Admin\\nodes.json"), "\\\\.\\pipe\\hecatos-lock-v3-4efe33d2bfb1bb6392dc894f7bb75e20");
  assert.equal(nodesConfigLockDescriptor("/tmp/nodes.json", "darwin"), "/tmp/nodes.json.lock.v3");
});

test("SIGKILL of a config writer releases its OS lock for the next writer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-config-lease-"));
  const file = join(dir, "nodes.json");
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = file;
  await writeFile(file, '{"nodes":[]}');
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { mutateConfig } from ${JSON.stringify(new URL("./onboarding/config.ts", import.meta.url).href)}; await mutateConfig(() => { process.stdout.write('locked\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); });`,
    ],
    { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });
  let diagnostic = "";
  child.stderr.on("data", (chunk) => {
    diagnostic += chunk;
  });
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("config lease child timed out: " + diagnostic)), 10_000);
    child.stdout.once("data", (chunk) => {
      clearTimeout(timer);
      assert.match(String(chunk), /locked/);
      resolveReady();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited ${code}: ${diagnostic}`));
    });
  });
  const dead = once(child, "exit");
  child.kill("SIGKILL");
  await dead;
  await mutateConfig((cfg) => {
    cfg.nodes.push({ name: "after-kill", url: "http://127.0.0.1", token: "token" });
  });
  assert.equal(JSON.parse(await readFile(file, "utf8")).nodes[0].name, "after-kill");
});

test("Go and Node.js share mutual exclusion and recover from SIGKILL in both directions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-go-node-lock-"));
  const file = join(dir, "nodes.json");
  const goTestBin = join(dir, process.platform === "win32" ? "bootstrap-lock-test.exe" : "bootstrap-lock-test");
  const goPkgDir = resolve(import.meta.dirname, "../../node-agent/gateway-bootstrap");
  const old = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = file;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_NODES_CONFIG;
    else process.env.PI_NODES_CONFIG = old;
    await rm(dir, { recursive: true, force: true });
  });

  execFileSync("go", ["test", "-c", "-o", goTestBin, "."], { cwd: goPkgDir, stdio: "pipe" });
  await writeFile(file, '{"nodes":[]}\n');

  // Direction 1: Go holds lock -> Node waits -> Go receives SIGKILL -> Node reaps & writes
  const goHolder = spawn(goTestBin, ["-test.run=^TestNodesConfigOSLockChild$"], {
    env: { ...process.env, HECATOS_CONFIG_LOCK_CHILD: file },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (goHolder.exitCode === null) goHolder.kill("SIGKILL");
  });
  let goStderr = "";
  goHolder.stderr.on("data", (d) => {
    goStderr += d;
  });
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("go holder timeout: " + goStderr)), 10_000);
    goHolder.stdout.once("data", (chunk) => {
      clearTimeout(timer);
      assert.match(String(chunk), /LOCKED/);
      resolveReady();
    });
    goHolder.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`go holder exited ${code}: ${goStderr}`));
    });
  });

  let nodeEnteredCriticalSection = false;
  const nodeWriter = mutateConfig((cfg) => {
    nodeEnteredCriticalSection = true;
    cfg.nodes.push({ name: "node-after-go-kill", url: "http://127.0.0.1", token: "t1" });
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(nodeEnteredCriticalSection, false, "Node entered critical section while Go held lock");

  const goDead = once(goHolder, "exit");
  goHolder.kill("SIGKILL");
  await goDead;
  await nodeWriter;
  assert.equal(nodeEnteredCriticalSection, true);
  assert.deepEqual(
    JSON.parse(await readFile(file, "utf8")).nodes.map((n: any) => n.name),
    ["node-after-go-kill"],
  );

  // Direction 2: Node holds lock (blocked in Atomics.wait) -> Go waits -> Node receives SIGKILL -> Go reaps & writes
  const nodeHolder = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { mutateConfig } from ${JSON.stringify(new URL("./onboarding/config.ts", import.meta.url).href)}; await mutateConfig(() => { process.stdout.write('locked\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); });`,
    ],
    { env: { ...process.env, PI_NODES_CONFIG: file }, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    if (nodeHolder.exitCode === null) nodeHolder.kill("SIGKILL");
  });
  let nodeStderr = "";
  nodeHolder.stderr.on("data", (d) => {
    nodeStderr += d;
  });
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("node holder timeout: " + nodeStderr)), 10_000);
    nodeHolder.stdout.once("data", (chunk) => {
      clearTimeout(timer);
      assert.match(String(chunk), /locked/);
      resolveReady();
    });
    nodeHolder.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`node holder exited ${code}: ${nodeStderr}`));
    });
  });

  const goWriter = spawn(goTestBin, ["-test.run=^TestNodesConfigOSLockChildWrite$"], {
    env: {
      ...process.env,
      HECATOS_CONFIG_LOCK_CHILD_WRITE: file,
      HECATOS_CONFIG_LOCK_NODE_NAME: "go-after-node-kill",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (goWriter.exitCode === null) goWriter.kill("SIGKILL");
  });
  let goWriterDone = false;
  let goWriterOut = "";
  let goWriterErr = "";
  goWriter.stdout.on("data", (d) => {
    goWriterOut += d;
  });
  goWriter.stderr.on("data", (d) => {
    goWriterErr += d;
  });
  const goWriterExit = once(goWriter, "exit").then(([code]) => {
    goWriterDone = true;
    return code;
  });

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(goWriterDone, false, "Go writer finished while Node still held lock");

  const nodeDead = once(nodeHolder, "exit");
  nodeHolder.kill("SIGKILL");
  await nodeDead;

  const exitCode = await goWriterExit;
  assert.equal(exitCode, 0, `go writer failed: ${goWriterOut} ${goWriterErr}`);
  assert.match(goWriterOut, /WRITTEN/);
  assert.deepEqual(
    JSON.parse(await readFile(file, "utf8")).nodes.map((n: any) => n.name),
    ["node-after-go-kill", "go-after-node-kill"],
  );
});

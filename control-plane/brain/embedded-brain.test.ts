import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveBrainServiceBinary, startEmbeddedBrain } from "./embedded-brain.ts";

test("resolveBrainServiceBinary fails fast when explicit override path does not exist", () => {
  assert.throws(
    () => resolveBrainServiceBinary(join(tmpdir(), "definitely-missing-brain-service-binary")),
    /does not exist/,
  );
});

test("startEmbeddedBrain fails fast on spawn error without hanging or leaking exit listeners", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hecatos-embedded-spawn-"));
  const badBin = join(dir, "not-executable");
  writeFileSync(badBin, "not a binary", { mode: 0o600 });
  const beforeListeners = process.listenerCount("exit");
  const startedAt = Date.now();
  try {
    await assert.rejects(
      startEmbeddedBrain({ stateDir: join(dir, "state"), binaryPath: badBin, startupTimeoutMs: 5_000 }),
      /spawn error/,
    );
    assert.ok(Date.now() - startedAt < 2_000, "spawn error should reject immediately without waiting 5s");
    assert.equal(process.listenerCount("exit"), beforeListeners);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startEmbeddedBrain caps pre-ready stdout buffer at 64KiB and terminates noisy child", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "hecatos-embedded-noisy-"));
  const noisyBin = join(dir, "noisy-brain.sh");
  writeFileSync(noisyBin, "#!/bin/sh\nhead -c 70000 /dev/zero | tr '\\0' 'x'\nsleep 30\n");
  chmodSync(noisyBin, 0o700);
  const beforeListeners = process.listenerCount("exit");
  try {
    await assert.rejects(
      startEmbeddedBrain({ stateDir: join(dir, "state"), binaryPath: noisyBin, startupTimeoutMs: 5_000 }),
      /exceeded 64KiB/,
    );
    assert.equal(process.listenerCount("exit"), beforeListeners);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startEmbeddedBrain child exits and releases bbolt lock when parent is SIGKILLed", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "hecatos-embedded-parent-kill-"));
  const stateDir = join(dir, "state");
  const bin = resolveBrainServiceBinary();
  const helperScript = `
    import { startEmbeddedBrain } from ${JSON.stringify(join(import.meta.dirname, "embedded-brain.ts"))};
    const h = await startEmbeddedBrain({ stateDir: ${JSON.stringify(stateDir)}, binaryPath: ${JSON.stringify(bin)} });
    process.stdout.write(JSON.stringify({ brainPid: h.pid }) + "\\n");
    setInterval(() => {}, 60000);
  `;
  const parent = spawn(process.execPath, ["--import", "tsx", "-e", helperScript], {
    cwd: join(import.meta.dirname, ".."),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let brainPid: number | undefined;
  let reopened: Awaited<ReturnType<typeof startEmbeddedBrain>> | undefined;
  try {
    brainPid = await new Promise<number>((resolvePid, rejectPid) => {
      let buf = "";
      let errBuf = "";
      const timer = setTimeout(() => rejectPid(new Error(`helper timed out: ${errBuf}`)), 10_000);
      parent.stderr.on("data", (c: Buffer) => { errBuf += c.toString("utf8"); });
      parent.once("exit", (code) => { clearTimeout(timer); rejectPid(new Error(`helper exited (${code}): ${errBuf}`)); });
      parent.stdout.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const parsed = JSON.parse(buf.slice(0, nl)) as { brainPid?: number };
          if (typeof parsed.brainPid === "number") {
            clearTimeout(timer);
            resolvePid(parsed.brainPid);
          }
        }
      });
    });

    // Abruptly SIGKILL the parent Node process; kernel closes stdin pipe -> brain-service exits cleanly.
    parent.kill("SIGKILL");
    await new Promise<void>((r) => parent.once("exit", () => r()));

    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(brainPid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(alive, false, "embedded brain-service should exit on parent SIGKILL via stdin EOF");

    // Verify bbolt lock on stateDir was released and a fresh embedded brain opens immediately.
    reopened = await startEmbeddedBrain({ stateDir, binaryPath: bin, startupTimeoutMs: 5_000 });
    const info = await reopened.store.leadership();
    assert.equal(info.ready, true);
  } finally {
    await reopened?.close().catch(() => {});
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
    if (brainPid !== undefined) {
      try { process.kill(brainPid, "SIGKILL"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startEmbeddedBrain invokes onUnexpectedExit on crash but suppresses it on explicit close()", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "hecatos-embedded-unexpected-exit-"));
  const bin = resolveBrainServiceBinary();
  try {
    // 1. Unexpected SIGKILL after startup must invoke onUnexpectedExit
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null; stderr: string } | undefined;
    let resolveExit!: () => void;
    const exitSeen = new Promise<void>((r) => { resolveExit = r; });
    const h1 = await startEmbeddedBrain({
      stateDir: join(dir, "state-crash"),
      binaryPath: bin,
      startupTimeoutMs: 5_000,
      onUnexpectedExit: (info) => {
        exitInfo = info;
        resolveExit();
      },
    });
    try {
      assert.ok(h1.pid, "expected embedded brain pid");
      process.kill(h1.pid!, "SIGKILL");
      await Promise.race([
        exitSeen,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for onUnexpectedExit")), 3_000)),
      ]);
      assert.equal(exitInfo?.signal, "SIGKILL");
    } finally {
      await h1.close().catch(() => {});
    }

    // 2. Clean close() must NOT invoke onUnexpectedExit
    let unexpectedCalled = false;
    const h2 = await startEmbeddedBrain({
      stateDir: join(dir, "state-clean"),
      binaryPath: bin,
      startupTimeoutMs: 5_000,
      onUnexpectedExit: () => {
        unexpectedCalled = true;
      },
    });
    await h2.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(unexpectedCalled, false, "expected clean close() not to trigger onUnexpectedExit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

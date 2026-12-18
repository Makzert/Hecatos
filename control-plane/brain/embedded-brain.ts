import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { HttpStageStore } from "./http-stage-store.ts";

export interface EmbeddedBrainExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface EmbeddedBrainOptions {
  stateDir: string;
  startupTimeoutMs?: number;
  binaryPath?: string;
  /** Invoked if the embedded brain-service process exits unexpectedly after startup. */
  onUnexpectedExit?: (info: EmbeddedBrainExitInfo) => void;
}

export interface EmbeddedBrainHandle {
  store: HttpStageStore;
  httpUrl: string;
  raftAddress: string;
  readonly pid: number | undefined;
  close(): Promise<void>;
}

function fileMtimeMs(path: string): number | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

function isFile(path: string): boolean {
  return fileMtimeMs(path) !== undefined;
}

function newestGoSourceMtimeMs(brainServiceDir: string): number {
  let newest = 0;
  const scan = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && (entry.name.endsWith(".go") || entry.name === "go.mod" || entry.name === "go.sum")) {
        const mtime = statSync(join(dir, entry.name)).mtimeMs;
        if (mtime > newest) newest = mtime;
      }
    }
  };
  scan(brainServiceDir);
  try { scan(join(brainServiceDir, "cmd", "brain-service")); } catch {}
  return newest;
}

export function resolveBrainServiceBinary(overridePath?: string): string {
  const binName = process.platform === "win32" ? "brain-service.exe" : "brain-service";
  for (const explicit of [overridePath, process.env.HECATOS_BRAIN_SERVICE_BIN]) {
    if (explicit !== undefined && explicit.trim() !== "") {
      if (!isFile(explicit)) {
        throw new Error(`configured brain-service binary does not exist: ${explicit}`);
      }
      return explicit;
    }
  }
  const repoRoot = resolve(import.meta.dirname, "..", "..");
  const brainServiceDir = join(repoRoot, "brain-service");
  for (const candidate of [join(brainServiceDir, binName), join(repoRoot, "bin", binName)]) {
    if (isFile(candidate)) return candidate;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binName);
    if (isFile(candidate)) return candidate;
  }
  if (!isFile(join(brainServiceDir, "go.mod"))) {
    throw new Error(`brain-service binary not found on PATH; set HECATOS_BRAIN_SERVICE_BIN or build ${binName}`);
  }
  const cacheDir = join(homedir(), ".cache", "hecatos-brain");
  const key = createHash("sha256").update(brainServiceDir).digest("hex").slice(0, 8);
  const cacheBin = join(cacheDir, `${process.platform}-${process.arch}-${key}-${binName}`);
  const latestSrc = newestGoSourceMtimeMs(brainServiceDir);
  const cachedMtime = fileMtimeMs(cacheBin);
  if (cachedMtime !== undefined && cachedMtime >= latestSrc) return cacheBin;
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  try { chmodSync(cacheDir, 0o700); } catch {}
  const tmpBin = join(cacheDir, `.${binName}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    execFileSync("go", ["build", "-o", tmpBin, "./cmd/brain-service"], { cwd: brainServiceDir, stdio: "pipe" });
    renameSync(tmpBin, cacheBin);
    return cacheBin;
  } catch (error) {
    try { unlinkSync(tmpBin); } catch {}
    const racedMtime = fileMtimeMs(cacheBin);
    if (racedMtime !== undefined && racedMtime >= latestSrc) return cacheBin;
    throw new Error(
      `brain-service binary not found and on-demand "go build" failed (${error instanceof Error ? error.message : String(error)}); install Go or set HECATOS_BRAIN_SERVICE_BIN`,
      { cause: error },
    );
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

/** Spawn an embedded 1-node Go brain-service for --local mode and wait until leader is ready. */
export async function startEmbeddedBrain(options: EmbeddedBrainOptions): Promise<EmbeddedBrainHandle> {
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const deadline = Date.now() + startupTimeoutMs;
  const bin = resolveBrainServiceBinary(options.binaryPath);
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });

  const configPath = join(options.stateDir, "embedded-config.json");
  const tmpConfig = `${configPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(
    tmpConfig,
    JSON.stringify({
      clusterId: "hecatos-local",
      replicaId: "local-1",
      dataDir: options.stateDir,
      httpAddress: "127.0.0.1:0",
      raftAddress: "127.0.0.1:0",
      startupMode: "bootstrap",
      allowSingleNode: true,
      peers: [{ id: "local-1", raftAddress: "127.0.0.1:0", httpUrl: "http://127.0.0.1:0" }],
    }) + "\n",
    { mode: 0o600 },
  );
  try { chmodSync(tmpConfig, 0o600); } catch {}
  renameSync(tmpConfig, configPath);

  const token = randomBytes(32).toString("hex");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HECATOS_BRAIN_TOKEN: token };
  for (const key of [
    "HECATOS_CREDENTIALS_KEY",
    "HECATOS_CREDENTIALS_KEY_FILE",
    "BRAIN_HOST_TOKEN",
    "NODE_AGENT_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "XAI_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
  ]) {
    delete childEnv[key];
  }
  const child = spawn(bin, ["-config", configPath, "-exit-on-stdin-eof"], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin?.on("error", () => {});

  const onParentExit = () => {
    try { child.stdin?.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
    }
  };
  process.once("exit", onParentExit);
  child.once("exit", () => process.off("exit", onParentExit));

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf = (stderrBuf + chunk.toString("utf8")).slice(-8192);
  });

  let closing = false;
  let onChildExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing = true;
    if (onChildExit) {
      child.off("exit", onChildExit);
      onChildExit = undefined;
    }
    if (closePromise) return closePromise;
    closePromise = (async () => {
      process.off("exit", onParentExit);
      try { child.stdin?.end(); } catch {}
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
      try { child.kill("SIGTERM"); } catch {}
      if (!(await waitForExit(child, 3_000))) {
        try { child.kill("SIGKILL"); } catch {}
        await waitForExit(child, 2_000);
      }
    })();
    return closePromise;
  };

  try {
    const ready = await new Promise<{ httpUrl: string; raftAddress: string }>((resolveReady, rejectReady) => {
      let stdoutBuf = "";
      let settled = false;
      const done = (err?: Error, value?: { httpUrl: string; raftAddress: string }) => {
        if (settled) return;
        settled = true;
        stdoutBuf = "";
        clearTimeout(timer);
        child.off("exit", onExit);
        child.off("error", onError);
        if (err) rejectReady(err);
        else resolveReady(value!);
      };
      const onError = (err: Error) => done(new Error(`embedded brain-service spawn error: ${err.message}`, { cause: err }));
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        done(new Error(`embedded brain-service exited early (code=${code}, signal=${signal})${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`));
      const timer = setTimeout(
        () => done(new Error(`embedded brain-service startup timed out after ${startupTimeoutMs}ms${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`)),
        Math.max(100, deadline - Date.now()),
      );
      child.once("error", onError);
      child.once("exit", onExit);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBuf += chunk.toString("utf8");
        if (stdoutBuf.length > 65_536) {
          done(new Error("embedded brain-service stdout exceeded 64KiB before ready JSON"));
          return;
        }
        let nl: number;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { httpUrl?: unknown; raftAddress?: unknown };
            if (typeof parsed.httpUrl === "string" && typeof parsed.raftAddress === "string") {
              done(undefined, { httpUrl: parsed.httpUrl, raftAddress: parsed.raftAddress });
              return;
            }
          } catch {
            // Ignore non-JSON lines if any.
          }
        }
      });
    });

    const store = new HttpStageStore({ baseUrl: ready.httpUrl, bearerToken: token, timeoutMs: 10_000 });
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `embedded brain-service exited before leader ready (code=${child.exitCode}, signal=${child.signalCode})${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`,
        );
      }
      let info: Awaited<ReturnType<HttpStageStore["leadership"]>> | undefined;
      try {
        info = await store.leadership();
      } catch (err) {
        if (child.exitCode !== null || child.signalCode !== null) {
          const detail = err instanceof Error ? `: ${err.message}` : "";
          throw new Error(
            `embedded brain-service exited before leader ready (code=${child.exitCode}, signal=${child.signalCode})${detail}${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`,
          );
        }
        // Retry until deadline.
      }
      if (info && info.role === "leader" && info.ready === true) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `embedded brain-service exited during startup readiness check (code=${child.exitCode}, signal=${child.signalCode})${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`,
          );
        }
        onChildExit = (code, signal) => {
          if (closing) return;
          options.onUnexpectedExit?.({ code, signal, stderr: stderrBuf.trim() });
        };
        child.once("exit", onChildExit);
        return { store, httpUrl: ready.httpUrl, raftAddress: ready.raftAddress, pid: child.pid, close };
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`embedded brain-service did not become ready leader within ${startupTimeoutMs}ms${stderrBuf ? `\n${stderrBuf.trim()}` : ""}`);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

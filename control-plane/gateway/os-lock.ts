import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { basename, dirname, join } from "node:path";

export const NODES_CONFIG_LOCK_SCOPE = "hecatos.nodes-config-lock.v3";

const DARWIN_MAX_PROBE_SOCK_BYTES = 100;
const DARWIN_MAX_REAP_DEPTH = 8;
const DARWIN_PROBE_TIMEOUT_MS = 500;
const VALID_LOCK_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const PROBE_SOCK_BASENAME_RE = /^\.ul-[0-9a-f]{8}\.sock$/;

export class OsLockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OsLockBusyError";
  }
}

export interface OsLockHandle {
  release(): Promise<void>;
}

export interface OsLockProbeState {
  verifiedAlive: Map<string, string>;
}

export function createOsLockProbeState(): OsLockProbeState {
  return { verifiedAlive: new Map() };
}

export function normalizeLockPath(canonicalPath: string, platform: string = process.platform): string {
  let normalized = canonicalPath.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (platform === "darwin" || platform === "win32" || platform === "windows") {
    normalized = normalized.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  }
  return normalized;
}

export function osLockDigestHex(scope: string, canonicalPath: string, platform: string = process.platform): string {
  const normalized = normalizeLockPath(canonicalPath, platform);
  return createHash("sha256")
    .update(scope + "\0" + normalized)
    .digest("hex")
    .slice(0, 32);
}

export function linuxAbstractLockAddr(scope: string, canonicalPath: string): string {
  return "\0hecatos-lock-v3-" + osLockDigestHex(scope, canonicalPath, "linux");
}

export function windowsPipeLockName(scope: string, canonicalPath: string): string {
  return `\\\\.\\pipe\\hecatos-lock-v3-${osLockDigestHex(scope, canonicalPath, "win32")}`;
}

export function darwinLockFilePath(lockBase: string): string {
  return `${lockBase}.lock.v3`;
}

export function osLockDescriptor(scope: string, canonicalPath: string, platform: string = process.platform): string {
  if (platform === "linux") {
    return "@hecatos-lock-v3-" + osLockDigestHex(scope, canonicalPath, "linux");
  }
  if (platform === "win32" || platform === "windows") {
    return windowsPipeLockName(scope, canonicalPath);
  }
  return darwinLockFilePath(canonicalPath);
}

export function selectDarwinProbeSockPath(canonicalTargetDir: string, hex8: string): string {
  const candidate = join(canonicalTargetDir, `.ul-${hex8}.sock`);
  if (Buffer.byteLength(candidate, "utf8") <= DARWIN_MAX_PROBE_SOCK_BYTES) {
    return candidate;
  }
  return `/tmp/.ul-${hex8}.sock`;
}

function asciiLowerDarwinDir(p: string): string {
  let trimmed = p;
  while (trimmed.length > 1 && trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function isAllowedDarwinProbeSock(sockPath: string, canonicalTargetDir: string): boolean {
  if (!sockPath || !sockPath.startsWith("/") || sockPath.includes("\0")) return false;
  const dir = dirname(sockPath);
  const base = basename(sockPath);
  if (!PROBE_SOCK_BASENAME_RE.test(base)) return false;
  if (join(dir, base) !== sockPath) return false;
  const lowerDir = asciiLowerDarwinDir(dir);
  return lowerDir === asciiLowerDarwinDir(canonicalTargetDir) || lowerDir === "/tmp" || lowerDir === "/private/tmp";
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function listenPath(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

async function tryAcquireKernelPathLock(path: string): Promise<OsLockHandle | undefined> {
  const server = createServer((socket) => socket.destroy());
  try {
    await listenPath(server, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    await closeServer(server);
    if (code === "EADDRINUSE") {
      return undefined;
    }
    throw err;
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      await closeServer(server);
    },
  };
}

interface DarwinLockRecord {
  id: string;
  pid: number;
  sock: string;
}

function isValidLockId(id: unknown): id is string {
  return typeof id === "string" && VALID_LOCK_ID_RE.test(id);
}

async function startDarwinProbeListener(canonicalTargetDir: string): Promise<{ server: Server; sockPath: string }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const hex8 = randomBytes(4).toString("hex");
    const sockPath = selectDarwinProbeSockPath(canonicalTargetDir, hex8);
    const server = createServer((socket) => socket.destroy());
    try {
      await listenPath(server, sockPath);
      try {
        chmodSync(sockPath, 0o600);
      } catch {
        // ignore chmod race
      }
      return { server, sockPath };
    } catch (err) {
      lastErr = err;
      await closeServer(server);
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function tryAcquireDarwinFileLock(
  destPath: string,
  canonicalTargetDir: string,
): Promise<{ handle?: OsLockHandle; existed: boolean }> {
  const id = randomBytes(16).toString("hex");
  const { server, sockPath } = await startDarwinProbeListener(canonicalTargetDir);
  const cleanupSock = async () => {
    await closeServer(server);
    try {
      unlinkSync(sockPath);
    } catch {
      // ignore ENOENT
    }
  };

  const payload = JSON.stringify({ id, pid: process.pid, sock: sockPath }) + "\n";
  const tmpPath = join(canonicalTargetDir, `.ul-tmp-${id}`);

  let fd: number;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
  } catch (err) {
    await cleanupSock();
    throw err;
  }

  try {
    writeSync(fd, payload, undefined, "utf8");
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    await cleanupSock();
    throw err;
  }

  try {
    closeSync(fd);
    chmodSync(tmpPath, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    await cleanupSock();
    throw err;
  }

  try {
    linkSync(tmpPath, destPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    await cleanupSock();
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return { existed: true };
    }
    throw err;
  }

  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore
  }

  let released = false;
  return {
    existed: false,
    handle: {
      async release() {
        if (released) return;
        released = true;
        // ALWAYS unlink lock file BEFORE closing/removing own probe socket.
        try {
          unlinkSync(destPath);
        } catch {
          // ignore ENOENT
        }
        await closeServer(server);
        try {
          unlinkSync(sockPath);
        } catch {
          // ignore ENOENT
        }
      },
    },
  };
}

function readDarwinLockRecord(path: string): { exists: false } | { exists: true; record: DarwinLockRecord } {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid lock metadata in ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid lock metadata in ${path}`);
  }
  const rec = parsed as Record<string, unknown>;
  if (!isValidLockId(rec.id) || typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.sock !== "string" || !rec.sock) {
    throw new Error(`invalid lock record fields in ${path}`);
  }
  return {
    exists: true,
    record: { id: rec.id, pid: rec.pid, sock: rec.sock },
  };
}

function probeUnixSocket(sockPath: string, timeoutMs = DARWIN_PROBE_TIMEOUT_MS): Promise<"alive" | "dead" | "uncertain"> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ path: sockPath });
    const finish = (result: "alive" | "dead" | "uncertain") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("uncertain"), timeoutMs);
    socket.once("connect", () => finish("alive"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
        finish("dead");
      } else {
        finish("uncertain");
      }
    });
  });
}

type InspectResult =
  | { status: "missing" }
  | { status: "alive"; record: DarwinLockRecord }
  | { status: "dead"; record: DarwinLockRecord };

async function inspectDarwinLock(
  lockPath: string,
  canonicalTargetDir: string,
  probeState?: OsLockProbeState,
): Promise<InspectResult> {
  const read = readDarwinLockRecord(lockPath);
  if (!read.exists) {
    probeState?.verifiedAlive.delete(lockPath);
    return { status: "missing" };
  }
  const rec = read.record;

  // Step 1: check kill(pid, 0) first.
  let pidAlive = true;
  try {
    process.kill(rec.pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      pidAlive = false;
    } else if (code !== "EPERM") {
      pidAlive = true;
    }
  }
  if (!pidAlive) {
    probeState?.verifiedAlive.delete(lockPath);
    return { status: "dead", record: rec };
  }

  // Step 2: if already verified alive for this lock id, do NOT re-probe socket.
  if (probeState?.verifiedAlive.get(lockPath) === rec.id) {
    return { status: "alive", record: rec };
  }

  // Step 3: validate probe socket path before dialing.
  if (!isAllowedDarwinProbeSock(rec.sock, canonicalTargetDir)) {
    throw new Error(`refusing untrusted probe socket path "${rec.sock}" in ${lockPath}`);
  }

  // Step 4: probe connect(sock) at most once per observed lock id.
  const probe = await probeUnixSocket(rec.sock);
  if (probe === "alive") {
    probeState?.verifiedAlive.set(lockPath, rec.id);
    return { status: "alive", record: rec };
  }
  if (probe === "dead") {
    probeState?.verifiedAlive.delete(lockPath);
    return { status: "dead", record: rec };
  }

  // Never reap on connect timeout or uncertain errors.
  return { status: "alive", record: rec };
}

function removeValidatedProbeSock(sockPath: string, canonicalTargetDir: string): void {
  if (!isAllowedDarwinProbeSock(sockPath, canonicalTargetDir)) return;
  try {
    const st = lstatSync(sockPath);
    if (!st.isSocket()) return;
    unlinkSync(sockPath);
  } catch {
    // ignore ENOENT / races
  }
}

async function reapDarwinDeadLock(
  targetLockPath: string,
  deadRec: DarwinLockRecord,
  lockBase: string,
  canonicalTargetDir: string,
  probeState: OsLockProbeState | undefined,
  depth: number,
): Promise<boolean> {
  if (depth >= DARWIN_MAX_REAP_DEPTH || !isValidLockId(deadRec.id)) {
    return false;
  }
  const reapPath = `${lockBase}.reap.${deadRec.id}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const claim = await tryAcquireDarwinFileLock(reapPath, canonicalTargetDir);
    if (!claim.existed && claim.handle) {
      try {
        const cur = readDarwinLockRecord(targetLockPath);
        if (!cur.exists || cur.record.id !== deadRec.id) {
          return true;
        }
        try {
          unlinkSync(targetLockPath);
        } catch {
          // ignore ENOENT
        }
        removeValidatedProbeSock(cur.record.sock, canonicalTargetDir);
        return true;
      } finally {
        await claim.handle.release();
      }
    }

    const insp = await inspectDarwinLock(reapPath, canonicalTargetDir, probeState);
    if (insp.status === "missing") {
      continue;
    }
    if (insp.status === "alive") {
      return false;
    }
    const reaped = await reapDarwinDeadLock(reapPath, insp.record, lockBase, canonicalTargetDir, probeState, depth + 1);
    if (reaped) {
      continue;
    }
    return false;
  }
  return false;
}

export interface TryAcquireOsLockOptions {
  scope: string;
  canonicalTarget: string;
  lockBase?: string;
  probeState?: OsLockProbeState;
}

export async function tryAcquireOsLock(options: TryAcquireOsLockOptions): Promise<OsLockHandle | undefined> {
  const { scope, canonicalTarget, probeState } = options;
  if (process.platform === "linux") {
    return tryAcquireKernelPathLock(linuxAbstractLockAddr(scope, canonicalTarget));
  }
  if (process.platform === "win32") {
    return tryAcquireKernelPathLock(windowsPipeLockName(scope, canonicalTarget));
  }

  const rawLockBase = options.lockBase ?? canonicalTarget;
  const canonicalTargetDir = realpathSync(dirname(rawLockBase));
  const lockBase = join(canonicalTargetDir, basename(rawLockBase));
  const lockFile = darwinLockFilePath(lockBase);

  // Fast path when uncontended: only bind a probe socket + create a temp file
  // if lockFile does not already exist. Contended waiters inspect first, avoiding
  // per-tick socket/temp churn and waiter SIGKILL orphan files.
  if (!existsSync(lockFile)) {
    const first = await tryAcquireDarwinFileLock(lockFile, canonicalTargetDir);
    if (!first.existed && first.handle) {
      return first.handle;
    }
  }

  const insp = await inspectDarwinLock(lockFile, canonicalTargetDir, probeState);
  if (insp.status === "missing") {
    const retry = await tryAcquireDarwinFileLock(lockFile, canonicalTargetDir);
    return !retry.existed ? retry.handle : undefined;
  }
  if (insp.status === "dead") {
    const reaped = await reapDarwinDeadLock(lockFile, insp.record, lockBase, canonicalTargetDir, probeState, 0);
    if (reaped) {
      const retry = await tryAcquireDarwinFileLock(lockFile, canonicalTargetDir);
      return !retry.existed ? retry.handle : undefined;
    }
  }
  return undefined;
}

export interface AcquireOsLockOptions extends TryAcquireOsLockOptions {
  failFast?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  legacyMarkerPath?: string;
  busyMessage?: string;
  signal?: AbortSignal;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function acquireOsLock(options: AcquireOsLockOptions): Promise<OsLockHandle> {
  options.signal?.throwIfAborted();
  const probeState = options.probeState ?? createOsLockProbeState();
  const busyMessage =
    options.busyMessage ?? `resource locked: ${osLockDescriptor(options.scope, options.canonicalTarget)}`;

  if (options.failFast) {
    const handle = await tryAcquireOsLock({ ...options, probeState });
    if (!handle) {
      throw new OsLockBusyError(busyMessage);
    }
    if (options.signal?.aborted) {
      await handle.release();
      options.signal.throwIfAborted();
    }
    return handle;
  }

  const timeoutMs = options.timeoutMs ?? 5000;
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    options.signal?.throwIfAborted();
    if (!options.legacyMarkerPath || !existsSync(options.legacyMarkerPath)) {
      const handle = await tryAcquireOsLock({ ...options, probeState });
      if (handle) {
        if (options.signal?.aborted) {
          await handle.release();
          options.signal.throwIfAborted();
        }
        if (!options.legacyMarkerPath || !existsSync(options.legacyMarkerPath)) {
          return handle;
        }
        await handle.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new OsLockBusyError(busyMessage);
    }
    await sleepAbortable(pollIntervalMs, options.signal);
  }
}

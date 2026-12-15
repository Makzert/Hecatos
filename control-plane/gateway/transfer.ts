import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { currentCommandTicket } from "../brain/command-ticket.ts";
import { commandMetadata, type NodeCommandMeta } from "./command-types.ts";
import { sha256File } from "./local-files.ts";
import {
  callNode,
  callNodeBootstrapStaging,
  callNodeSerialized,
  callNodeUploadCleanup,
  currentNodeRequestSignal,
  exitNodeRequestSignal,
  isDeterministicQueueReject,
  NodeHttpError,
  nodeJournalEpoch,
  NodeTransportError,
  withNodeRequestSignal,
  type NodeConfig,
} from "./node-client.ts";
import {
  assertNodeOutcomeKnown,
  currentLastOperationRef,
  currentToolStageContext,
  isDirectGatewayExecution,
  isNodeOutcomeAlreadyUnknown,
  markNodeOutcomeUnknown,
} from "../brain/managed-runtime.ts";

export const TRANSFER_CHUNK = 2 * 1024 * 1024;

const TRANSFER_CONCURRENCY = 4;

const TRANSFER_RETRY_ATTEMPTS = 3;

export const MAX_TRANSFER_DIR_DEPTH = 64;

const localDownloadLocks = new Map<string, Promise<void>>();

async function withLocalDownloadLock<T>(localPath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? resolve(localPath).toLowerCase() : resolve(localPath);
  const prev = localDownloadLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const chained = prev.catch(() => {}).then(() => next);
  localDownloadLocks.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (localDownloadLocks.get(key) === chained) localDownloadLocks.delete(key);
  }
}

async function writeBufferFull(fh: fsp.FileHandle, buf: Buffer, offset: number): Promise<void> {
  let written = 0;
  while (written < buf.length) {
    const { bytesWritten } = await fh.write(buf, written, buf.length - written, offset + written);
    if (bytesWritten <= 0) {
      throw new Error(`short write at offset ${offset + written} (${written}/${buf.length} bytes written)`);
    }
    written += bytesWritten;
  }
}

export function assertSafeEntryName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("invalid remote directory entry name: empty");
  }
  if (name === "." || name === "..") {
    throw new Error(`unsafe remote directory entry name: ${JSON.stringify(name)}`);
  }
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new Error(`unsafe remote directory entry name containing path separator or NUL: ${JSON.stringify(name)}`);
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`unsafe remote directory entry name containing control characters: ${JSON.stringify(name)}`);
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new Error(`unsafe remote directory entry name with drive prefix: ${JSON.stringify(name)}`);
  }
  return name;
}

type TransferPart = { offset: number; size: number };

function transferParts(total: number, ranges: any[] = []): TransferPart[] {
  const normalized = ranges
    .map((r) => ({ start: Number(r.start), end: Number(r.end) }))
    .filter((r) => Number.isInteger(r.start) && Number.isInteger(r.end) && r.start >= 0 && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const parts: TransferPart[] = [];
  let cursor = 0;
  const addGap = (start: number, end: number) => {
    for (let offset = start; offset < end; offset += TRANSFER_CHUNK) {
      parts.push({ offset, size: Math.min(TRANSFER_CHUNK, end - offset) });
    }
  };
  for (const range of normalized) {
    if (range.start > cursor) addGap(cursor, Math.min(range.start, total));
    cursor = Math.max(cursor, range.end);
    if (cursor >= total) break;
  }
  if (cursor < total) addGap(cursor, total);
  return parts;
}

async function runTransferParts(
  parts: TransferPart[],
  worker: (part: TransferPart) => Promise<void>,
  onProgress?: (completed: number, total: number) => void,
  onWorkers?: (workers: Promise<void>[]) => void,
): Promise<void> {
  let next = 0;
  let completed = 0;
  const concurrency = Math.min(TRANSFER_CONCURRENCY, parts.length || 1);
  const run = async () => {
    for (; ;) {
      const index = next++;
      if (index >= parts.length) return;
      const part = parts[index];
      await worker(part);
      completed += part.size;
      onProgress?.(completed, parts.reduce((sum, item) => sum + item.size, 0));
    }
  };
  const workers = Array.from({ length: concurrency }, () => run());
  onWorkers?.(workers);
  await Promise.all(workers);
}

async function retryTransferCall<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TRANSFER_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      assertNodeOutcomeKnown();
      if (currentNodeRequestSignal()?.aborted) throw error;
      lastError = error;
      if (attempt < TRANSFER_RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw new Error(`${label} failed after ${TRANSFER_RETRY_ATTEMPTS} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function remoteFileMatches(cfg: NodeConfig, path: string, size: number, sha256: string): Promise<boolean> {
  const stat = await callNode(cfg, "/fs/stat", { path, hash: true });
  return Boolean(stat.exists && stat.type === "file" && Number(stat.size) === size && stat.sha256 === sha256);
}

async function uploadTransferPart(cfg: NodeConfig, uploadId: string, part: TransferPart, data: Buffer): Promise<void> {
  await retryTransferCall(`upload part ${part.offset}`, async () => {
    try {
      await callNode(cfg, "/transfer/upload/part", {
        uploadId,
        offset: part.offset,
        data: data.toString("base64"),
      }, 120_000);
    } catch (error) {
      assertNodeOutcomeKnown();
      // A lost response can mean the node already committed the part. Query
      // the durable in-memory transfer state before sending it again.
      try {
        const status = await callNode(cfg, "/transfer/upload/status", { uploadId }, 30_000);
        if (
          (status.ranges ?? []).some(
            (r: any) =>
              r != null &&
              r.start !== null &&
              r.end !== null &&
              Number.isFinite(Number(r.start)) &&
              Number.isFinite(Number(r.end)) &&
              Number(r.start) <= part.offset &&
              Number(r.end) >= part.offset + data.length,
          )
        ) {
          return;
        }
      } catch { /* retry the part */ }
      throw error;
    }
  });
}

type UploadLifecycle = "open" | "committed" | "terminal_failed" | "unknown";

const DETERMINISTIC_NON_SUCCESS_JOURNAL_STATUSES = new Set(["failed", "canceled", "timed_out"]);

function extractNodeErrorMeta(err: unknown): { status: number; journalStatus: string; errorCode: string } | undefined {
  if (!(err instanceof NodeHttpError)) return undefined;
  const body = err.body && typeof err.body === "object" ? (err.body as Record<string, unknown>) : undefined;
  return {
    status: err.status,
    journalStatus: typeof body?.status === "string" ? body.status : "",
    errorCode: typeof body?.errorCode === "string" ? body.errorCode : "",
  };
}

function isDeterministicUploadCommitFailure(err: unknown): boolean {
  const info = extractNodeErrorMeta(err);
  if (!info) return false;
  if (
    info.journalStatus === "unknown" ||
    info.errorCode === "transfer_journal_unavailable" ||
    info.errorCode === "command_journal_conflict"
  ) {
    return false;
  }
  // 400 size mismatch keeps upload open; 404/410 mean upload vanished (needs /command/status verification).
  if (info.status === 400 || info.status === 404 || info.status === 408 || info.status === 410 || info.status === 429) {
    return false;
  }
  // Only skip /abort when the server explicitly confirms the journal row reached a deterministic
  // non-success terminal status (which node-agent's settleTransferUpload always attaches on >= 400).
  // Legacy/mock servers that omit `status` still receive a safe /abort + /command/status fallback.
  return DETERMINISTIC_NON_SUCCESS_JOURNAL_STATUSES.has(info.journalStatus);
}

function isManagedTransferContext(): boolean {
  return !isDirectGatewayExecution() && Boolean(currentToolStageContext());
}

function isConfirmedNoUploadCreated(err: unknown): boolean {
  return (
    (err instanceof NodeTransportError && !err.dispatched) ||
    isDeterministicQueueReject(err) ||
    (err instanceof NodeHttpError && [400, 401, 403, 422].includes(err.status))
  );
}

async function settleUploadOnExit(
  cfg: NodeConfig,
  uploadId: string | undefined,
  meta: NodeCommandMeta | undefined,
  startOperationRef: string | undefined,
  startEpoch: string | undefined,
  lifecycle: UploadLifecycle,
  startMayHaveCreatedUpload = false,
  options?: TransferCommitOptions,
): Promise<void> {
  const hadConfirmedUploadId = uploadId !== undefined;
  const managedTransfer = !options?.bootstrapStaging && isManagedTransferContext();
  if (lifecycle !== "open" || (hadConfirmedUploadId && isNodeOutcomeAlreadyUnknown())) return;
  let activeUploadId = uploadId;
  if (!activeUploadId) {
    if (!startMayHaveCreatedUpload || !meta?.commandId) return;
    try {
      const journal = await callNodeUploadCleanup(cfg, "/command/status", {
        commandId: meta.commandId,
        ...(meta.executionStreamId ? { streamId: meta.executionStreamId } : {}),
        ...(meta.commandSeq ? { commandSeq: meta.commandSeq } : {}),
      }, 5_000);
      const liveEpoch = typeof journal?.journalEpoch === "string" && journal.journalEpoch ? journal.journalEpoch : undefined;
      if (startEpoch && liveEpoch && liveEpoch !== startEpoch) return;
      activeUploadId =
        typeof journal?.uploadId === "string" && journal.uploadId
          ? journal.uploadId
          : typeof journal?.native?.uploadId === "string" && journal.native.uploadId
            ? journal.native.uploadId
            : undefined;
    } catch {
      return;
    }
    if (!activeUploadId) return;
  }

  try {
    await callNodeUploadCleanup(cfg, "/transfer/upload/abort", { uploadId: activeUploadId }, 10_000);
  } catch (abortErr) {
    if (!hadConfirmedUploadId || !managedTransfer || isNodeOutcomeAlreadyUnknown()) {
      return;
    }
    const errInfo = extractNodeErrorMeta(abortErr);
    // 404/410 means the upload is no longer in node-agent RAM (expired, already finalized, or node restarted).
    // Query the SQLite command journal as the authoritative source of truth instead of guessing.
    if (errInfo && (errInfo.status === 404 || errInfo.status === 410) && meta?.commandId) {
      try {
        const journal = await callNodeUploadCleanup(cfg, "/command/status", { commandId: meta.commandId }, 5_000);
        const liveEpoch = typeof journal?.journalEpoch === "string" && journal.journalEpoch ? journal.journalEpoch : undefined;
        const epochChanged = Boolean(startEpoch && liveEpoch && liveEpoch !== startEpoch);
        const journalStatus = typeof journal?.status === "string" ? journal.status : "";
        if (!epochChanged && DETERMINISTIC_NON_SUCCESS_JOURNAL_STATUSES.has(journalStatus)) {
          return;
        }
      } catch {
        // Probe failed -> fall through to markNodeOutcomeUnknown below.
      }
    }
    markNodeOutcomeUnknown(abortErr, startOperationRef);
  }
}

export class TransferCommitOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super(`Transfer commit outcome is unknown: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "TransferCommitOutcomeUnknownError";
  }
}

export interface TransferCommitOptions {
  queueWaitMs?: number;
  bootstrapStaging?: boolean;
}

async function commitTransferUpload(
  cfg: NodeConfig,
  uploadId: string,
  meta: NodeCommandMeta | undefined,
  startOperationRef: string | undefined,
  onLifecycle: (next: UploadLifecycle) => void,
  options?: TransferCommitOptions,
): Promise<any> {
  const managedTransfer = !options?.bootstrapStaging && isManagedTransferContext();
  try {
    const queueWaitMs = options?.queueWaitMs;
    const commitTimeoutMs = Math.max(45_000, (queueWaitMs ?? 0) + 20_000);
    const commitBody = {
      uploadId,
      ...commandMetadata(meta),
      ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
    };
    const result = options?.bootstrapStaging
      ? await callNodeBootstrapStaging(cfg, "/transfer/upload/commit", JSON.stringify(commitBody), commitTimeoutMs)
      : await callNode(cfg, "/transfer/upload/commit", commitBody, commitTimeoutMs);
    onLifecycle("committed");
    return result;
  } catch (originalError) {
    assertNodeOutcomeKnown();
    if (isDeterministicQueueReject(originalError)) {
      throw originalError;
    }
    const errInfo = extractNodeErrorMeta(originalError);
    if (errInfo?.errorCode === "command_journal_conflict") {
      onLifecycle("unknown");
      if (managedTransfer) {
        markNodeOutcomeUnknown(originalError, currentLastOperationRef() ?? startOperationRef);
      }
      throw new TransferCommitOutcomeUnknownError(originalError);
    }
    if (isDeterministicUploadCommitFailure(originalError)) {
      onLifecycle("terminal_failed");
      throw originalError;
    }
    // 400 size mismatch leaves the upload open in RAM/SQLite — skip pointless /command/status polling
    // and let settleUploadOnExit cleanly abort the remote upload.
    if (errInfo?.status === 400 || (originalError instanceof NodeTransportError && !originalError.dispatched)) {
      throw originalError;
    }
    if (currentNodeRequestSignal()?.aborted) {
      onLifecycle("unknown");
      if (managedTransfer) {
        markNodeOutcomeUnknown(originalError, currentLastOperationRef() ?? startOperationRef);
      }
      throw new TransferCommitOutcomeUnknownError(originalError);
    }
    // A commit can reach the node while its HTTP response is lost. The
    // command journal is the recovery source; do not retry by blindly
    // starting another upload or report a false failure after an atomic commit.
    if (meta?.commandId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        let observedUnknown = false;
        try {
          const status = await callNode(cfg, "/command/status", { commandId: meta.commandId }, 30_000);
          if (status.status === "succeeded" && status.result) {
            onLifecycle("committed");
            return typeof status.result === "string" ? JSON.parse(status.result) : status.result;
          }
          if (DETERMINISTIC_NON_SUCCESS_JOURNAL_STATUSES.has(String(status.status))) {
            onLifecycle("terminal_failed");
            throw originalError;
          }
          if (String(status.status) === "unknown") {
            onLifecycle("unknown");
            observedUnknown = true;
          }
        } catch (error) {
          assertNodeOutcomeKnown();
          if (error === originalError) throw originalError;
          /* the original error remains authoritative */
        }
        if (observedUnknown) {
          if (managedTransfer) {
            markNodeOutcomeUnknown(originalError, currentLastOperationRef() ?? startOperationRef);
          }
          break;
        }
        if (currentNodeRequestSignal()?.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    if (managedTransfer) {
      markNodeOutcomeUnknown(originalError, currentLastOperationRef() ?? startOperationRef);
    }
    throw new TransferCommitOutcomeUnknownError(originalError);
  }
}

export async function uploadLocalFileToNode(
  cfg: NodeConfig,
  localPath: string,
  remotePath: string,
  totalBytes: number,
  sha256: string,
  onUpdate: ((update: any) => void) | undefined,
  meta: NodeCommandMeta | undefined,
  options?: TransferCommitOptions,
): Promise<{ path: string; bytes: number; queuedMs?: number }> {
  let uploadId: string | undefined;
  let startOperationRef = currentLastOperationRef();
  let startEpoch = nodeJournalEpoch(cfg);
  let lifecycle: UploadLifecycle = "open";
  let startMayHaveCreatedUpload = false;
  try {
    let start: any;
    const startSerialized = JSON.stringify({
      path: remotePath,
      totalBytes,
      sha256,
      ...commandMetadata(meta),
    });
    const startDispatchOpts = {
      onDispatch: () => {
        startMayHaveCreatedUpload = true;
      },
    };
    try {
      start = options?.bootstrapStaging
        ? await callNodeBootstrapStaging(cfg, "/transfer/upload/start", startSerialized, 30_000, startDispatchOpts)
        : await callNodeSerialized(cfg, "/transfer/upload/start", startSerialized, 30_000, startDispatchOpts);
    } catch (err) {
      startOperationRef = currentLastOperationRef() ?? startOperationRef;
      startEpoch = nodeJournalEpoch(cfg) ?? startEpoch;
      if (isConfirmedNoUploadCreated(err)) {
        startMayHaveCreatedUpload = false;
      }
      throw err;
    }
    if (typeof start?.uploadId !== "string" || !start.uploadId) {
      throw new Error(`node "${cfg.name}" returned an invalid upload start response without uploadId`);
    }
    // /transfer/upload/start durably admitted commandSeq in commands.sqlite3;
    // release the per-node admission lane before multi-chunk streaming so express
    // and concurrent calls are not head-of-line blocked during large uploads.
    if (meta) {
      currentCommandTicket()?.admitted?.(cfg.name, cfg.url, JSON.stringify(commandMetadata(meta)));
    }
    uploadId = start.uploadId;
    startOperationRef = currentLastOperationRef();
    startEpoch = nodeJournalEpoch(cfg);
    const status = await callNode(cfg, "/transfer/upload/status", { uploadId }, 30_000);
    const parts = transferParts(totalBytes, status.ranges);
    const fh = await fsp.open(localPath, "r");
    try {
      await runTransferParts(parts, async (part) => {
        const buf = Buffer.alloc(part.size);
        const { bytesRead } = await fh.read(buf, 0, part.size, part.offset);
        if (bytesRead !== part.size) throw new Error(`unexpected EOF while uploading ${localPath}`);
        await uploadTransferPart(cfg, uploadId!, part, buf);
      }, (completed, total) => onUpdate?.({ content: [{ type: "text", text: `Uploading ${localPath}: ${completed}/${total} bytes` }], details: {} }));
    } finally {
      await fh.close();
    }
    const commit = await commitTransferUpload(
      cfg,
      uploadId!,
      meta,
      startOperationRef,
      (next) => {
        lifecycle = next;
      },
      options,
    );
    const queuedMs = typeof commit?.queuedMs === "number" && commit.queuedMs > 0 ? commit.queuedMs : undefined;
    return { path: commit.path, bytes: commit.bytes, ...(queuedMs ? { queuedMs } : {}) };
  } finally {
    await settleUploadOnExit(cfg, uploadId, meta, startOperationRef, startEpoch, lifecycle, startMayHaveCreatedUpload, options);
  }
}

export async function downloadTransferToLocal(
  cfg: NodeConfig,
  remotePath: string,
  localPath: string,
  onUpdate: ((update: any) => void) | undefined,
): Promise<{ bytes: number; skipped: boolean }> {
  return withLocalDownloadLock(localPath, async () => {
    const start = await callNode(cfg, "/transfer/download/start", { path: remotePath }, 120_000);
    let closed = false;
    const closeRemote = async () => {
      if (closed) return;
      closed = true;
      try {
        await exitNodeRequestSignal(() =>
          callNode(cfg, "/transfer/download/close", { downloadId: start.downloadId }, 30_000),
        );
      } catch { /* best effort */ }
    };
    try {
      await fsp.mkdir(dirname(localPath), { recursive: true });
      try {
        const existing = await fsp.stat(localPath);
        if (existing.isFile() && existing.size === start.totalBytes && await sha256File(localPath) === start.sha256) {
          await closeRemote();
          return { bytes: start.totalBytes, skipped: true };
        }
      } catch { /* destination does not exist */ }

      const partialPath = `${localPath}.node-transfer-part`;
      let partialSize = 0;
      try {
        const partial = await fsp.stat(partialPath);
        if (partial.isFile() && partial.size <= start.totalBytes) partialSize = partial.size;
        else await fsp.rm(partialPath, { force: true });
      } catch { /* no partial transfer */ }

      for (let attempt = 0; attempt < 2; attempt++) {
        let fh: fsp.FileHandle | null = null;
        let aborted = false;
        const callerSignal = currentNodeRequestSignal();
        const downloadAbort = new AbortController();
        const workerSignal = callerSignal
          ? AbortSignal.any([callerSignal, downloadAbort.signal])
          : downloadAbort.signal;
        let workerPromises: Promise<void>[] = [];
        const waiters: Array<() => void> = [];
        const wakeWaiters = () => {
          while (waiters.length > 0) waiters.shift()!();
        };
        let drainChain: Promise<void> = Promise.resolve();
        try {
          fh = await fsp.open(partialPath, partialSize > 0 ? "r+" : "w");
          const parts = transferParts(start.totalBytes, partialSize ? [{ start: 0, end: partialSize }] : []);
          // Buffer out-of-order concurrent chunks in memory with strict backpressure
          // (at most TRANSFER_CONCURRENCY chunks ahead of nextWriteOffset) and flush
          // strictly in contiguous offset order so partialPath.size is always a
          // verified contiguous prefix on interruption (no sparse zero holes).
          let nextWriteOffset = partialSize;
          const maxWindowBytes = TRANSFER_CONCURRENCY * TRANSFER_CHUNK;
          const ready = new Map<number, Buffer>();
          const waitForWindow = async (offset: number) => {
            while (!aborted && offset >= nextWriteOffset + maxWindowBytes) {
              await new Promise<void>((resolveWait) => waiters.push(resolveWait));
            }
            if (aborted) throw new Error("download aborted");
          };
          const flushContiguous = (): Promise<void> => {
            drainChain = drainChain.then(async () => {
              while (!aborted && ready.has(nextWriteOffset)) {
                const offset = nextWriteOffset;
                const buf = ready.get(offset)!;
                ready.delete(offset);
                await writeBufferFull(fh!, buf, offset);
                nextWriteOffset = offset + buf.length;
                wakeWaiters();
              }
            });
            return drainChain;
          };
          try {
            await withNodeRequestSignal(workerSignal, () =>
              runTransferParts(
                parts,
                async (part) => {
                  await waitForWindow(part.offset);
                  const chunk = await retryTransferCall(`download chunk ${part.offset}`, async () => {
                    if (aborted) throw new Error("download aborted");
                    const response = await callNode(cfg, "/transfer/download/chunk", {
                      downloadId: start.downloadId,
                      offset: part.offset,
                      size: part.size,
                    }, 120_000);
                    const data = Buffer.from(response.data, "base64");
                    if (data.length !== part.size) throw new Error(`short chunk at ${part.offset}: ${data.length}/${part.size}`);
                    return data;
                  });
                  if (aborted) return;
                  ready.set(part.offset, chunk);
                  await flushContiguous();
                },
                (completed, total) => onUpdate?.({ content: [{ type: "text", text: `Downloading ${remotePath}: ${completed}/${total} bytes` }], details: {} }),
                (workers) => {
                  workerPromises = workers;
                },
              ),
            );
            await flushContiguous();
          } catch (err) {
            aborted = true;
            downloadAbort.abort();
            wakeWaiters();
            throw err;
          }
          await fh.sync();
          await fh.close();
          fh = null;
          const localSha = await sha256File(partialPath);
          if (localSha !== start.sha256) {
            if (attempt === 0) {
              partialSize = 0;
              await fsp.truncate(partialPath, 0);
              continue;
            }
            throw new Error(`SHA256 mismatch (local ${localSha} vs remote ${start.sha256})`);
          }
          try {
            await fsp.rename(partialPath, localPath);
          } catch (err: any) {
            if (process.platform === "win32" && ["EEXIST", "EPERM", "EACCES"].includes(err?.code)) {
              const backupPath = `${localPath}.node-transfer-bak-${randomBytes(6).toString("hex")}`;
              let backedUp = false;
              try {
                await fsp.rename(localPath, backupPath);
                backedUp = true;
              } catch (bakErr: any) {
                if (bakErr?.code !== "ENOENT") throw err;
              }
              try {
                await fsp.rename(partialPath, localPath);
              } catch (replaceErr) {
                if (backedUp) {
                  await fsp.rename(backupPath, localPath).catch(() => {});
                }
                throw replaceErr;
              }
              if (backedUp) {
                await fsp.rm(backupPath, { force: true }).catch(() => {});
              }
            } else {
              throw err;
            }
          }
          await closeRemote();
          return { bytes: start.totalBytes, skipped: false };
        } finally {
          aborted = true;
          downloadAbort.abort();
          wakeWaiters();
          if (workerPromises.length > 0) {
            await Promise.allSettled(workerPromises);
          }
          await drainChain.catch(() => null);
          if (fh) await fh.close().catch(() => null);
        }
      }
      throw new Error(`download failed: ${remotePath}`);
    } finally {
      await closeRemote();
    }
  });
}

interface RemoteTransferFile {
  sourcePath: string;
  relativePath: string;
}

export function remoteJoin(parent: string, name: string): string {
  const separator = parent.includes("\\") ? "\\" : "/";
  const child = name.replace(/[\\/]+/g, separator);
  return parent.replace(/[\\/]+$/, "") + separator + child;
}

export async function listRemoteTransferFiles(
  cfg: NodeConfig,
  root: string,
  relative = "",
  result: RemoteTransferFile[] = [],
  depth = 0,
): Promise<RemoteTransferFile[]> {
  if (depth > MAX_TRANSFER_DIR_DEPTH) {
    throw new Error(`source directory exceeds maximum recursion depth (${MAX_TRANSFER_DIR_DEPTH})`);
  }
  if (result.length > 100_000) throw new Error(`source directory contains too many files (limit 100000)`);
  const listing = await callNode(cfg, "/list", { path: root }, 60_000);
  for (const entry of listing.entries ?? []) {
    const safeName = assertSafeEntryName(entry?.name);
    const sourcePath = remoteJoin(root, safeName);
    const relativePath = relative ? remoteJoin(relative, safeName) : safeName;
    if (entry.type === "dir") {
      await listRemoteTransferFiles(cfg, sourcePath, relativePath, result, depth + 1);
    } else if (entry.type === "file") {
      result.push({ sourcePath, relativePath });
    }
  }
  return result;
}

export async function transferNodeFile(
  source: NodeConfig,
  target: NodeConfig,
  sourcePath: string,
  targetPath: string,
  onUpdate: ((update: any) => void) | undefined,
  meta: NodeCommandMeta,
  expected?: { sha256: string; totalBytes: number },
  recoveryStart?: { serializedBody: string; journalEpoch?: string; operationRef: string; supervisorBootId?: string; executorGeneration?: string; taskId?: string; readonlyTicket?: string; executionTicket?: string },
  options?: TransferCommitOptions,
): Promise<{ path: string; bytes: number; skipped: boolean; queuedMs?: number }> {
  const start = await callNode(source, "/transfer/download/start", { path: sourcePath }, 120_000);
  let uploadId: string | undefined;
  let startOperationRef: string | undefined = recoveryStart?.operationRef;
  let startEpoch: string | undefined = recoveryStart?.journalEpoch;
  let sourceClosed = false;
  let lifecycle: UploadLifecycle = "open";
  let startMayHaveCreatedUpload = false;
  const closeSource = async () => {
    if (sourceClosed) return;
    sourceClosed = true;
    try {
      await exitNodeRequestSignal(() =>
        callNode(source, "/transfer/download/close", { downloadId: start.downloadId }, 30_000),
      );
    } catch { /* best effort */ }
  };
  try {
    if (expected && (start.sha256 !== expected.sha256 || start.totalBytes !== expected.totalBytes)) throw new Error("transfer source differs from its confirmed hash/size; do not publish changed content");
    let upload: any;
    try {
      upload = recoveryStart
        ? await callNodeSerialized(target, "/transfer/upload/start", recoveryStart.serializedBody, 30_000, {
            ...recoveryStart,
            confirmedRecovery: true,
            onDispatch: () => {
              startMayHaveCreatedUpload = true;
            },
          })
        : await callNodeSerialized(target, "/transfer/upload/start", JSON.stringify({
            path: targetPath,
            totalBytes: start.totalBytes,
            sha256: start.sha256,
            ...commandMetadata(meta),
          }), 30_000, {
            onDispatch: () => {
              startMayHaveCreatedUpload = true;
            },
          });
    } catch (err) {
      startOperationRef ??= currentLastOperationRef();
      startEpoch ??= nodeJournalEpoch(target);
      if (isConfirmedNoUploadCreated(err)) {
        startMayHaveCreatedUpload = false;
      }
      throw err;
    }
    currentCommandTicket()?.admitted?.(
      target.name,
      target.url,
      recoveryStart ? recoveryStart.serializedBody : JSON.stringify(commandMetadata(meta)),
    );
    uploadId = upload.uploadId;
    startOperationRef ??= currentLastOperationRef();
    startEpoch ??= nodeJournalEpoch(target);
    if (await remoteFileMatches(target, targetPath, start.totalBytes, start.sha256)) {
      await exitNodeRequestSignal(() =>
        callNode(target, "/transfer/upload/abort", { uploadId }, 10_000),
      );
      startMayHaveCreatedUpload = false;
      uploadId = undefined;
      await closeSource();
      return { path: targetPath, bytes: start.totalBytes, skipped: true };
    }
    const status = await callNode(target, "/transfer/upload/status", { uploadId }, 30_000);
    const parts = transferParts(start.totalBytes, status.ranges);
    await runTransferParts(parts, async (part) => {
      const chunk = await retryTransferCall(`node download chunk ${part.offset}`, async () => {
        const response = await callNode(source, "/transfer/download/chunk", {
          downloadId: start.downloadId,
          offset: part.offset,
          size: part.size,
        }, 120_000);
        const data = Buffer.from(response.data, "base64");
        if (data.length !== part.size) throw new Error(`short chunk at ${part.offset}: ${data.length}/${part.size}`);
        return data;
      });
      await uploadTransferPart(target, uploadId!, part, chunk);
    }, (completed, total) => onUpdate?.({ content: [{ type: "text", text: `Transferring ${sourcePath} → ${targetPath}: ${completed}/${total} bytes` }], details: {} }));
    const commit = await commitTransferUpload(
      target,
      uploadId!,
      meta,
      startOperationRef,
      (next) => {
        lifecycle = next;
      },
      options,
    );
    await closeSource();
    const queuedMs = typeof commit?.queuedMs === "number" && commit.queuedMs > 0 ? commit.queuedMs : undefined;
    return { path: commit.path, bytes: commit.bytes, skipped: false, ...(queuedMs ? { queuedMs } : {}) };
  } finally {
    await closeSource();
    await settleUploadOnExit(target, uploadId, meta, startOperationRef, startEpoch, lifecycle, startMayHaveCreatedUpload);
  }
}

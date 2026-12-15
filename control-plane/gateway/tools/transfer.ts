import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import { requireTransferCapabilities } from "../capabilities.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { commandDetails, type NodeCommandMeta } from "../command-types.ts";
import { normalizeQueueWaitMs } from "../execution-policy.ts";
import { sha256File } from "../local-files.ts";
import { callNode, NodeHttpError } from "../node-client.ts";
import {
  assertNodeOutcomeKnown,
  commitToolStage,
  isDirectGatewayExecution,
  isNodeOutcomeAlreadyUnknown,
  isProductionManagedExecution,
  NodeOutcomeUnknownError,
} from "../../brain/managed-runtime.ts";
import { configCandidates, getNode, loadConfig, nodeNames } from "../nodes-config.ts";
import {
  BUNDLED_NODE_AGENT_DIR,
  bootstrapAgentDir,
  configFilePath,
  getBootstrapConfig,
  normalizeAgentDirPath,
} from "../onboarding/config.ts";
import { fitUnreferencedToolText } from "../result-envelope.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { downloadTransferToLocal, listRemoteTransferFiles, remoteFileMatches, remoteJoin, TransferCommitOutcomeUnknownError, transferNodeFile, uploadLocalFileToNode } from "../transfer.ts";

function assertNotSymlinkIfExists(candidatePath: string, label: string): void {
  try {
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing node_download to symlink ${label}: ${candidatePath}`);
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

function normalizePathSegmentForContainment(segment: string, platform = process.platform): string {
  // Windows silently strips trailing dots/spaces and treats :stream / ::$INDEX_ALLOCATION as the base object.
  let cleaned = segment;
  if (platform === "win32") {
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx > 0) cleaned = cleaned.slice(0, colonIdx);
  }
  const trimmed = cleaned.replace(/[. ]+$/, "");
  return trimmed || cleaned || segment;
}

export function hasWindowsNtfsStreamSyntax(rawPath: string): boolean {
  let rest = rawPath;
  const uncExtended = /^\\\\\?\\UNC\\[^\\/]+\\[^\\/]+/i.exec(rest);
  if (uncExtended) {
    rest = rest.slice(uncExtended[0].length);
  } else {
    const driveExtended = /^(?:\\\\[?.]\\)?[A-Za-z]:/.exec(rest);
    if (driveExtended) {
      rest = rest.slice(driveExtended[0].length);
    } else {
      const uncPlain = /^\\\\[^\\/]+\\[^\\/]+/.exec(rest);
      if (uncPlain) rest = rest.slice(uncPlain[0].length);
    }
  }
  return rest.includes(":");
}

function resolveWithCanonicalAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const missing: string[] = [];
  let probe = abs;
  while (true) {
    try {
      const canonical = realpathSync(probe);
      return missing.length > 0 ? join(canonical, ...missing.reverse()) : canonical;
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
      try {
        const lst = lstatSync(probe);
        if (lst.isSymbolicLink()) {
          throw new Error(`Refusing node_download path containing dangling symlink: ${probe}`);
        }
      } catch (lstatErr: any) {
        if (lstatErr?.code !== "ENOENT") throw lstatErr;
      }
      const parent = dirname(probe);
      if (parent === probe) return abs;
      missing.push(normalizePathSegmentForContainment(basename(probe)));
      probe = parent;
    }
  }
}

function isWithinOrSamePath(targetPath: string, rootDir: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const a = fold ? rootDir.toLowerCase() : rootDir;
  const b = fold ? targetPath.toLowerCase() : targetPath;
  const rel = relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function collectProtectedRoots(rawDir: unknown): string[] {
  const initial = normalizeAgentDirPath(rawDir);
  if (!initial) return [];
  const roots = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [initial];
  let hops = 0;

  while (queue.length > 0 && hops < 16) {
    const currentPath = queue.shift()!;
    const visitKey = process.platform === "win32" || process.platform === "darwin"
      ? currentPath.toLowerCase()
      : currentPath;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    hops++;

    const missing: string[] = [];
    let probe = currentPath;
    while (true) {
      try {
        const lst = lstatSync(probe);
        if (lst.isSymbolicLink()) {
          const parent = dirname(probe);
          let canonicalParent = parent;
          try {
            canonicalParent = realpathSync(parent);
          } catch {
            // Keep lexical parent when parent cannot be canonicalized.
          }
          const suffix = [...missing].reverse();
          roots.add(join(canonicalParent, normalizePathSegmentForContainment(basename(probe)), ...suffix));
          try {
            const linkTarget = readlinkSync(probe);
            // POSIX and NTFS resolve relative symlinks relative to the physical directory holding the symlink (canonicalParent).
            queue.push(join(resolve(canonicalParent, linkTarget), ...suffix));
            if (canonicalParent !== parent) {
              queue.push(join(resolve(parent, linkTarget), ...suffix));
            }
          } catch {
            // Unreadable symlink target; lexical symlink path is already protected.
          }
          break;
        }
        let canonical = probe;
        try {
          canonical = realpathSync(probe);
        } catch {
          // Keep probe path conservatively on EACCES/ELOOP.
        }
        const suffix = [...missing].reverse();
        roots.add(suffix.length > 0 ? join(canonical, ...suffix) : canonical);
        break;
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          const suffix = [...missing].reverse();
          roots.add(suffix.length > 0 ? join(probe, ...suffix) : probe);
          break;
        }
        const parent = dirname(probe);
        if (parent === probe) {
          roots.add(currentPath);
          break;
        }
        missing.push(normalizePathSegmentForContainment(basename(probe)));
        probe = parent;
      }
    }
  }
  return [...roots];
}

export function isWindowsAbsolutePathSyntax(rawPath: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/.test(rawPath);
}

export function validateDownloadLocalPath(rawLocalPath: unknown, platform = process.platform): string {
  if (typeof rawLocalPath !== "string" || rawLocalPath.length === 0) {
    throw new Error("node_download localPath must be a non-empty absolute path");
  }
  if (rawLocalPath.includes("\0")) {
    throw new Error("node_download localPath must not contain NUL bytes");
  }
  if (!isAbsolute(rawLocalPath)) {
    if (platform !== "win32" && isWindowsAbsolutePathSyntax(rawLocalPath)) {
      throw new Error(
        `node_download localPath targets the Hecatos gateway host (${platform}), which requires a POSIX absolute path (e.g. /tmp/...), not a Windows path: ${rawLocalPath}. To copy files between nodes, use node_transfer.`,
      );
    }
    throw new Error(`node_download localPath must be absolute: ${rawLocalPath}`);
  }
  if (platform === "win32" && hasWindowsNtfsStreamSyntax(rawLocalPath)) {
    throw new Error(`Refusing node_download localPath containing NTFS stream syntax: ${rawLocalPath}`);
  }
  const resolved = resolve(rawLocalPath);
  assertNotSymlinkIfExists(resolved, "target");
  assertNotSymlinkIfExists(`${resolved}.node-transfer-part`, "staging file");

  const canonicalTarget = resolveWithCanonicalAncestor(resolved);
  const cfg = loadConfig();
  const protectedCandidates = [
    bootstrapAgentDir(cfg),
    normalizeAgentDirPath(getBootstrapConfig(cfg).agentDir),
    BUNDLED_NODE_AGENT_DIR,
    normalizeAgentDirPath(process.env.HECATOS_NODE_AGENT_DIR),
    normalizeAgentDirPath(process.env.PI_NODE_AGENT_DIR),
    join(homedir(), "node-agent"),
    join(homedir(), ".pi", "agent"),
    join(homedir(), ".cache", "hecatos-brain"),
    normalizeAgentDirPath(process.env.BRAIN_AGENT_DIR),
    dirname(resolve(configFilePath())),
    ...configCandidates().map((f) => dirname(resolve(f))),
  ].filter((dir): dir is string => Boolean(dir && dir.trim()));

  for (const dir of protectedCandidates) {
    for (const canonicalProtected of collectProtectedRoots(dir)) {
      if (isWithinOrSamePath(canonicalTarget, canonicalProtected)) {
        throw new Error(`Refusing node_download into protected agent/config directory: ${rawLocalPath}`);
      }
    }
  }
  return resolved;
}

const TRANSFER_RECEIPT_LIMIT = 12;
type TransferFileOutcome = {
  value: Awaited<ReturnType<typeof transferNodeFile>>;
  meta: NodeCommandMeta;
  targetPath: string;
};
type TransferFailure = {
  error: unknown;
  targetPath: string;
  meta?: NodeCommandMeta;
  unknown: boolean;
  status?: "failed" | "not_attempted";
};

function receiptPath(value: string): string {
  return value.length > 500 ? `${value.slice(0, 500)}… [path shortened]` : value;
}

function transferReceipt(
  sourceNode: string, sourcePath: string, targetNode: string, targetPath: string,
  directory: boolean, planned: number, outcomes: TransferFileOutcome[],
  failure?: TransferFailure,
) {
  const bytes = outcomes.reduce((sum, row) => sum + row.value.bytes, 0);
  const skipped = outcomes.filter((row) => row.value.skipped).length;
  const transferred = outcomes.length - skipped;
  const failed = Number(Boolean(failure) && !failure?.unknown && (failure?.meta !== undefined || failure?.status === "failed"));
  const unknown = Number(Boolean(failure?.unknown));
  const notAttempted = planned - outcomes.length - failed - unknown;
  const queuedMs = outcomes.reduce((sum, row) => sum + (row.value.queuedMs ?? 0), 0);
  const kind = directory ? "directory" : "file";
  const verb = failure ? "Transfer stopped for" : planned === 0 ? "No regular files to transfer in" : transferred === 0 ? "Skipped" : "Transferred";
  const header = `${verb} ${kind} ${sourceNode}:${receiptPath(sourcePath)} → ${targetNode}:${receiptPath(targetPath)}: ${transferred} committed, ${skipped} skipped (matching SHA-256), ${failed} failed, ${unknown} unknown, ${notAttempted} not attempted. ${bytes} content bytes verified (committed and skipped).`;
  const commands = outcomes.slice(0, TRANSFER_RECEIPT_LIMIT).map((row) => ({
    ...commandDetails(row.meta), commandId: row.meta.commandId, targetPath: receiptPath(row.targetPath), bytes: row.value.bytes,
    skipped: row.value.skipped, status: row.value.skipped ? "skipped" : "committed",
    ...(row.value.queuedMs ? { queuedMs: row.value.queuedMs } : {}),
  }));
  const commandsOmitted = outcomes.length - commands.length;
  const failureText = failure ? `Stopped at ${JSON.stringify(receiptPath(failure.targetPath))}: ${failure.error instanceof Error ? failure.error.message.slice(0, 2000) : String(failure.error).slice(0, 2000)}` : "";
  const lines = [
    ...(failure ? [failureText] : []),
    ...commands.map((row) => `${row.status}: ${JSON.stringify(row.targetPath)} (commandId=${JSON.stringify(row.commandId ?? null)})`),
    ...(commandsOmitted ? [`${commandsOmitted} verified file receipts omitted.`] : []),
    ...(directory ? ["Each file commits independently. Previously committed files remain in place. Directory metadata, file permissions, links and empty directories are outside the content verification."] : ["Verification covers file content."]),
  ];
  const text = fitUnreferencedToolText(header, lines.join("\n"), "Further file receipts omitted.");
  const details = {
    sourceNode, sourcePath, targetNode, targetPath, kind, files: outcomes.length,
    planned, transferred, skipped, failed, unknown, notAttempted, bytes, verified: !failure && outcomes.length > 0,
    ...(queuedMs > 0 ? { queuedMs } : {}),
    commands, commandsOmitted,
    ...(failure ? { failedFile: {
      ...(failure.meta ? commandDetails(failure.meta) : {}),
      targetPath: receiptPath(failure.targetPath),
      status: failure.unknown ? "unknown" : failure.status ?? (failure.meta ? "failed" : "not_attempted"),
      ...(failure.error instanceof NodeHttpError && typeof failure.error.body?.errorCode === "string"
        ? { errorCode: failure.error.body.errorCode } : {}),
    } } : {}),
  };
  return toolResult(text, details, Boolean(failure));
}

export function createTransferTools(commands: CommandLanes) {
  const { enqueueNodeCommand } = commands;
  return {
    node_upload: {
      name: "node_upload",
      label: "Node Upload",
      description: "Upload a local file from the Hecatos gateway host to a remote node machine (chunked, sha256 verified).",
      promptSnippet: "Upload a local file to a remote node machine",
      promptGuidelines: ["Use node_upload to move files from this machine to a node (e.g. build artifacts, tarballs). sha256 is verified on the node."],
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        localPath: Type.String({ description: "Absolute path of the local file on the Hecatos gateway host" }),
        remotePath: Type.String({ description: "Absolute destination path on the node" }),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue during upload commit (default 25000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          if (typeof params.localPath === "string" && process.platform !== "win32" && !isAbsolute(params.localPath) && isWindowsAbsolutePathSyntax(params.localPath)) {
            throw new Error(
              `node_upload localPath targets the Hecatos gateway host (${process.platform}), which requires a POSIX absolute path (e.g. /tmp/...), not a Windows path: ${params.localPath}. To copy files between nodes, use node_transfer.`,
            );
          }
          const requestedQueueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const health = await requireTransferCapabilities(cfg);
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          const commitQueueWaitMs = hasMutationQueue ? (requestedQueueWaitMs ?? 25_000) : undefined;
          const st = await fsp.stat(params.localPath);
          const sha = await sha256File(params.localPath);
          if (await remoteFileMatches(cfg, params.remotePath, st.size, sha)) {
            return toolResult(`Skipped ${params.localPath} → ${params.remotePath} on ${cfg.name} (already matches, sha256 verified)`, {
              node: cfg.name,
              localPath: params.localPath,
              remotePath: params.remotePath,
              bytes: st.size,
              sha256: sha,
              skipped: true,
            });
          }
          const { value: outcome, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, (commandMeta) =>
            uploadLocalFileToNode(
              cfg,
              params.localPath,
              params.remotePath,
              st.size,
              sha,
              onUpdate,
              commandMeta,
              commitQueueWaitMs !== undefined ? { queueWaitMs: commitQueueWaitMs } : undefined,
            ), _signal);
          return toolResult(`Uploaded ${params.localPath} → ${outcome.path} on ${cfg.name} (${outcome.bytes} bytes, sha256 verified)`, commandDetails(meta, {
            node: cfg.name,
            localPath: params.localPath,
            remotePath: outcome.path,
            bytes: outcome.bytes,
            ...(outcome.queuedMs ? { queuedMs: outcome.queuedMs } : {}),
          }));
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_download: {
      name: "node_download",
      label: "Node Download",
      description: "Download a file from a remote node machine to a local path on the Hecatos gateway host (chunked, sha256 verified).",
      promptSnippet: "Download a file from a remote node machine to this machine",
      promptGuidelines: ["Use node_download to fetch files from a node to this machine. sha256 is verified locally after transfer."],
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        remotePath: Type.String({ description: "Absolute path of the file on the node" }),
        localPath: Type.String({ description: "Absolute destination path on the Hecatos gateway host" }),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, _ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const safeLocalPath = validateDownloadLocalPath(params.localPath);
          await requireTransferCapabilities(cfg);
          const outcome = await downloadTransferToLocal(cfg, params.remotePath, safeLocalPath, onUpdate);
          return toolResult(
            `${outcome.skipped ? "Skipped" : "Downloaded"} ${params.remotePath} → ${safeLocalPath} on ${cfg.name} (${outcome.bytes} bytes, sha256 verified)`,
            { node: cfg.name, remotePath: params.remotePath, localPath: safeLocalPath, bytes: outcome.bytes, verified: true, skipped: outcome.skipped },
          );
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_transfer: {
      name: "node_transfer",
      label: "Node Transfer",
      description: "Transfer regular files between remote nodes. Directory copies commit each file independently and can leave committed files in place after a failure. SHA-256 verifies file content.",
      promptSnippet: "Transfer files directly between two remote node machines",
      promptGuidelines: [
        "Use node_transfer for node-to-node copies; the control plane only holds bounded in-memory chunks and never writes a local staging file.",
        "For directories set recursive=true; unchanged files are skipped by size and SHA-256, while changed files transfer independently.",
        "Transient failures retry individual chunks; the node-side transfer state supports out-of-order parts and resume within its expiry window.",
      ],
      parameters: Type.Object({
        sourceNode: Type.String({ description: "Source node name (call node_status to list configured nodes)." }),
        sourcePath: Type.String({ description: "Absolute source path on the source node" }),
        targetNode: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        targetPath: Type.String({ description: "Absolute destination path on the target node" }),
        recursive: Type.Optional(Type.Boolean({ description: "Transfer directory contents recursively" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the target node's mutation queue during file commit (default 25000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, ctx) {
        const source = getNode(params.sourceNode);
        const target = getNode(params.targetNode);
        if (!source) return toolResult(`Unknown source node "${params.sourceNode}". Configured nodes: ${nodeNames()}`, {}, true);
        if (!target) return toolResult(`Unknown target node "${params.targetNode}". Configured nodes: ${nodeNames()}`, {}, true);
        if (source.name === target.name) return toolResult("sourceNode and targetNode must differ; use node_fs cp for same-node copies", {}, true);
        try {
          const requestedQueueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const [, targetHealth] = await Promise.all([requireTransferCapabilities(source), requireTransferCapabilities(target)]);
          const hasTargetMutationQueue = Array.isArray(targetHealth?.capabilities) && targetHealth.capabilities.includes("mutation-queue-v1");
          const commitQueueWaitMs = hasTargetMutationQueue ? (requestedQueueWaitMs ?? 25_000) : undefined;
          const stat = await callNode(source, "/fs/stat", { path: params.sourcePath });
          let plan: { directory: boolean; files: Array<{ sourcePath: string; relativePath: string }> };
          if (!stat.exists) throw new Error(`source does not exist: ${params.sourcePath}`);
          if (stat.type === "dir") {
            if (!params.recursive) throw new Error("source is a directory; set recursive=true");
            const files = await listRemoteTransferFiles(source, params.sourcePath);
            plan = { directory: true, files };
          } else {
            if (stat.type !== "file") throw new Error(`source is not a regular file: ${params.sourcePath}`);
            plan = { directory: false, files: [{ sourcePath: params.sourcePath, relativePath: "" }] };
          }
          const files: Array<{ sourcePath: string; relativePath: string; targetPath: string; subId: string; sha256?: string; totalBytes?: number }> = [];
          for (let index = 0; index < plan.files.length; index++) {
            const file = plan.files[index];
            const targetPath = plan.directory ? remoteJoin(params.targetPath, file.relativePath) : params.targetPath;
            let verified: { sha256?: string; totalBytes?: number } = {};
            if (!isDirectGatewayExecution() && (isProductionManagedExecution() || process.env.HECATOS_MANAGED_BRAIN === "1")) {
              const stat = await callNode(source, "/fs/stat", { path: file.sourcePath, hash: true });
              if (!stat.exists || stat.type !== "file" || typeof stat.sha256 !== "string") throw new Error("source file cannot be frozen into a recoverable transfer plan");
              verified = { sha256: stat.sha256, totalBytes: stat.size };
            }
            files.push({ ...file, targetPath, subId: `${_toolCallId}:file:${index + 1}`, ...verified });
          }
          const outcomes: TransferFileOutcome[] = [];
          const receipt = (failure?: TransferFailure) =>
            transferReceipt(source.name, params.sourcePath, target.name, params.targetPath, plan.directory, files.length, outcomes, failure);
          if (plan.directory && files.length > 0) {
            // Only existing regular-file and directory type conflicts detected
            // by safe read-only stat are authoritative enough for preflight.
            // Commit still rechecks the real destination.
            const parents = new Set<string>();
            for (const file of files) {
              let current = params.targetPath;
              let probing = current;
              try {
                for (const segment of file.relativePath.split("/")) {
                  probing = current;
                  if (!parents.has(current)) {
                    const parent = await callNode(target, "/fs/stat", { path: current });
                    if (parent.exists && parent.type === "file") throw new Error("destination parent is a regular file");
                    parents.add(current);
                  }
                  current = remoteJoin(current, segment);
                }
                probing = file.targetPath;
                const destination = await callNode(target, "/fs/stat", { path: file.targetPath });
                if (destination.exists && destination.type === "dir") throw new Error("destination file path is a directory");
              } catch (error) {
                return receipt({ error, targetPath: probing, unknown: false, status: "failed" });
              }
            }
          }
          if (!isDirectGatewayExecution() && (isProductionManagedExecution() || process.env.HECATOS_MANAGED_BRAIN === "1")) await commitToolStage("context_change", {
            action: "transfer_plan", sourceNode: source.name, targetNode: target.name, directory: plan.directory, files,
          }, `${String(ctx.sessionId ?? "")}:transfer-plan:${_toolCallId}`);
          // Source reads already have hash/size validation. Holding its lane
          // while acquiring the target lane makes opposite transfers deadlock.
          for (const file of files) {
            const destination = file.targetPath;
            const subId = file.subId;
            let meta: NodeCommandMeta | undefined;
            try {
              _signal?.throwIfAborted();
              const result = await enqueueNodeCommand(target, ctx, subId, async (commandMeta) => {
                await commitToolStage("transfer_file", {
                  sourceNode: source.name, sourcePath: file.sourcePath,
                  targetNode: target.name, targetPath: destination,
                  commandMeta,
                }, `${String(ctx.sessionId ?? "")}:transfer:${subId}`);
                meta = commandMeta;
                return transferNodeFile(
                  source, target, file.sourcePath, destination, onUpdate, commandMeta,
                  file.sha256 && file.totalBytes !== undefined ? { sha256: file.sha256, totalBytes: file.totalBytes } : undefined,
                  undefined, commitQueueWaitMs !== undefined ? { queueWaitMs: commitQueueWaitMs } : undefined,
                );
              }, _signal);
              outcomes.push({ ...result, targetPath: destination });
            } catch (error) {
              const unknown = error instanceof NodeOutcomeUnknownError || error instanceof TransferCommitOutcomeUnknownError;
              const result = receipt({ error, targetPath: destination, meta, unknown });
              if (error instanceof NodeOutcomeUnknownError) {
                error.message = result.content[0].text;
                onUpdate?.(result);
                throw error;
              }
              if (isNodeOutcomeAlreadyUnknown()) {
                try {
                  assertNodeOutcomeKnown();
                } catch (unknownErr) {
                  if (unknownErr instanceof NodeOutcomeUnknownError) {
                    unknownErr.message = result.content[0].text;
                    onUpdate?.(result);
                  }
                  throw unknownErr;
                }
              }
              if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT"].includes((error as any)?.code)) throw error;
              return result;
            }
          }
          return receipt();
        } catch (e) {
          if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes((e as any)?.code)) throw e;
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
  };
}

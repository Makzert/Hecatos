import { lstatSync, realpathSync } from "node:fs";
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
import { callNode } from "../node-client.ts";
import { commitToolStage, isDirectGatewayExecution, isProductionManagedExecution } from "../../brain/managed-runtime.ts";
import { configCandidates, getNode, loadConfig, nodeNames } from "../nodes-config.ts";
import { bootstrapAgentDir, configFilePath } from "../onboarding/config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { downloadTransferToLocal, listRemoteTransferFiles, remoteFileMatches, remoteJoin, transferNodeFile, uploadLocalFileToNode } from "../transfer.ts";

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

function normalizePathSegmentForContainment(segment: string): string {
  // Windows silently strips trailing dots and spaces when opening/creating directories.
  const trimmed = segment.replace(/[. ]+$/, "");
  return trimmed || segment;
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

export function validateDownloadLocalPath(rawLocalPath: unknown): string {
  if (typeof rawLocalPath !== "string" || rawLocalPath.length === 0) {
    throw new Error("node_download localPath must be a non-empty absolute path");
  }
  if (rawLocalPath.includes("\0")) {
    throw new Error("node_download localPath must not contain NUL bytes");
  }
  if (!isAbsolute(rawLocalPath)) {
    throw new Error(`node_download localPath must be absolute: ${rawLocalPath}`);
  }
  const resolved = resolve(rawLocalPath);
  assertNotSymlinkIfExists(resolved, "target");
  assertNotSymlinkIfExists(`${resolved}.node-transfer-part`, "staging file");

  const canonicalTarget = resolveWithCanonicalAncestor(resolved);
  const protectedCandidates = [
    bootstrapAgentDir(loadConfig()),
    join(homedir(), ".pi", "agent"),
    join(homedir(), ".cache", "hecatos-brain"),
    process.env.BRAIN_AGENT_DIR?.trim(),
    dirname(configFilePath()),
    ...configCandidates().map((f) => dirname(f)),
  ].filter((dir): dir is string => Boolean(dir && dir.trim()));

  for (const dir of protectedCandidates) {
    const canonicalProtected = resolveWithCanonicalAncestor(dir);
    if (isWithinOrSamePath(canonicalTarget, canonicalProtected)) {
      throw new Error(`Refusing node_download into protected agent/config directory: ${rawLocalPath}`);
    }
  }
  return resolved;
}

export function createTransferTools(commands: CommandLanes) {
  const { enqueueNodeCommand } = commands;
  return {
    node_upload: {
      name: "node_upload",
      label: "Node Upload",
      description: "Upload a local file to a remote node machine (chunked, sha256 verified).",
      promptSnippet: "Upload a local file to a remote node machine",
      promptGuidelines: ["Use node_upload to move files from this machine to a node (e.g. build artifacts, tarballs). sha256 is verified on the node."],
      parameters: Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        localPath: Type.String({ description: "Absolute path of the local file to upload" }),
        remotePath: Type.String({ description: "Absolute destination path on the node" }),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue during upload commit (default 25000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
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
      description: "Download a file from a remote node machine to a local path (chunked, sha256 verified).",
      promptSnippet: "Download a file from a remote node machine to this machine",
      promptGuidelines: ["Use node_download to fetch files from a node to this machine. sha256 is verified locally after transfer."],
      parameters: Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        remotePath: Type.String({ description: "Absolute path of the file on the node" }),
        localPath: Type.String({ description: "Absolute destination path on this machine" }),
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
      description: "Transfer a file or directory between two remote nodes without writing it to the control plane; resumable, parallel, hash-verified, and incremental.",
      promptSnippet: "Transfer files directly between two remote node machines",
      promptGuidelines: [
        "Use node_transfer for node-to-node copies; the control plane only holds bounded in-memory chunks and never writes a local staging file.",
        "For directories set recursive=true; unchanged files are skipped by size and SHA-256, while changed files transfer independently.",
        "Transient failures retry individual chunks; the node-side transfer state supports out-of-order parts and resume within its expiry window.",
      ],
      parameters: Type.Object({
        sourceNode: Type.String({ description: `Source node name from nodes.json. Available: ${nodeNames()}` }),
        sourcePath: Type.String({ description: "Absolute source path on the source node" }),
        targetNode: Type.String({ description: `Target node name from nodes.json. Available: ${nodeNames()}` }),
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
          if (!isDirectGatewayExecution() && (isProductionManagedExecution() || process.env.HECATOS_MANAGED_BRAIN === "1")) await commitToolStage("context_change", {
            action: "transfer_plan", sourceNode: source.name, targetNode: target.name, directory: plan.directory, files,
          }, `${String(ctx.sessionId ?? "")}:transfer-plan:${_toolCallId}`);
          // Source reads already have hash/size validation. Holding its lane
          // while acquiring the target lane makes opposite transfers deadlock.
          const outcomes: Array<{ value: any; meta: NodeCommandMeta; targetPath: string }> = [];
          for (const file of files) {
            const destination = file.targetPath;
            const subId = file.subId;
            const result = await enqueueNodeCommand(target, ctx, subId, async (commandMeta) => {
              await commitToolStage("transfer_file", {
                sourceNode: source.name, sourcePath: file.sourcePath,
                targetNode: target.name, targetPath: destination,
                commandMeta,
              }, `${String(ctx.sessionId ?? "")}:transfer:${subId}`);
              return transferNodeFile(
                source,
                target,
                file.sourcePath,
                destination,
                onUpdate,
                commandMeta,
                file.sha256 && file.totalBytes !== undefined ? { sha256: file.sha256, totalBytes: file.totalBytes } : undefined,
                undefined,
                commitQueueWaitMs !== undefined ? { queueWaitMs: commitQueueWaitMs } : undefined,
              );
            }, _signal);
            outcomes.push({ ...result, targetPath: destination });
          }
          const bytes = outcomes.reduce((sum, row) => sum + Number(row.value.bytes ?? 0), 0);
          const skipped = outcomes.filter((row) => row.value.skipped).length;
          const transferred = outcomes.length - skipped;
          const totalQueuedMs = outcomes.reduce((sum, row) => sum + (typeof row.value.queuedMs === "number" ? row.value.queuedMs : 0), 0);
          const kind = plan.directory ? "directory" : "file";
          const details = {
            sourceNode: source.name,
            sourcePath: params.sourcePath,
            targetNode: target.name,
            targetPath: params.targetPath,
            kind,
            files: outcomes.length,
            transferred,
            skipped,
            bytes,
            verified: true,
            ...(totalQueuedMs > 0 ? { queuedMs: totalQueuedMs } : {}),
            commands: outcomes.map((row) => commandDetails(row.meta, {
              targetPath: row.targetPath,
              bytes: row.value.bytes,
              skipped: row.value.skipped,
              ...(typeof row.value.queuedMs === "number" && row.value.queuedMs > 0 ? { queuedMs: row.value.queuedMs } : {}),
            })),
          };
          return toolResult(
            `${plan.directory ? "Transferred" : (outcomes[0]?.value.skipped ? "Skipped" : "Transferred")} ${kind} ${params.sourceNode}:${params.sourcePath} → ${params.targetNode}:${params.targetPath} (${outcomes.length} file${outcomes.length === 1 ? "" : "s"}, ${bytes} bytes; ${skipped} skipped)`,
            details,
          );
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
  };
}

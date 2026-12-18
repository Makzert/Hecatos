import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { stringEnum, type HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import {
  evaluateNodeVersionStatus,
  inspectControllerAgentRelease,
  serializeControllerRelease,
} from "../agent-release.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { commandDetails, type NodeCommandMeta } from "../command-types.ts";
import { normalizeQueueWaitMs } from "../execution-policy.ts";
import { healthBlock } from "../health.ts";
import { sha256File } from "../local-files.ts";
import { callAgentStatus, invalidateNodeHealthCache, nodeFailureKind } from "../node-client.ts";
import { getNode, loadConfig, nodeNames } from "../nodes-config.ts";
import {
  BUNDLED_NODE_AGENT_DIR,
  configFilePath,
  isExistingDirectory,
  resolveBootstrapAgentDir,
  type ResolvedBootstrapAgentDir,
} from "../onboarding/config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { observeOperation } from "../recovery.ts";
import {
  allowsLocalResources,
  commitToolStage,
  currentToolStageContext,
  isDirectGatewayExecution,
  isExplicitWaitGatewayExecution,
  isProductionManagedExecution,
} from "../../brain/managed-runtime.ts";
import type { createWatchers } from "../watchers/index.ts";
import { bgRetentionHoldId } from "../watchers/bg-format.ts";
import {
  assertOnlineUpdateSigningDisabled,
  isDeterministicPreUpdateFailure,
  isValidUpdateTargetVersion,
  nodeAgentBinaryPath,
  nodeAgentUpdatePath,
  reconcileStaleUpload,
  requestAndObserveUpdate,
  resolveNodeUpdateSignature,
  uploadNodeAgent,
} from "../update.ts";

function isStrictlyInsideDir(candidatePath: string, rootDir: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const a = fold ? rootDir.toLowerCase() : rootDir;
  const b = fold ? candidatePath.toLowerCase() : candidatePath;
  const rel = relative(a, b);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function resolveParentCanonicalTarget(filePath: string): Promise<string | null> {
  const abs = resolve(filePath);
  const missing: string[] = [basename(abs)];
  let probe = dirname(abs);
  while (true) {
    try {
      const canonical = await fsp.realpath(probe);
      return join(canonical, ...missing.reverse());
    } catch (err: any) {
      if (err?.code !== "ENOENT") return null;
      const parent = dirname(probe);
      if (parent === probe) return null;
      missing.push(basename(probe));
      probe = parent;
    }
  }
}

function describeAgentDirSource(resolved: ResolvedBootstrapAgentDir): string {
  switch (resolved.source) {
    case "hecatos_env":
      return "HECATOS_NODE_AGENT_DIR environment variable";
    case "config":
      return `bootstrap.agentDir in ${configFilePath()}`;
    case "pi_env":
      return "PI_NODE_AGENT_DIR environment variable";
    case "bundled":
      return "bundled Hecatos node-agent directory";
    case "default":
      return "default ~/node-agent fallback";
  }
}

function formatMissingBinaryDiagnostic(
  localPath: string,
  osName: string,
  archName: string,
  resolvedAgent: ResolvedBootstrapAgentDir,
): string {
  const dirExists = isExistingDirectory(resolvedAgent.dir);
  const sourceDesc = describeAgentDirSource(resolvedAgent);
  const parts = [
    `Missing controller node-agent binary for ${osName}/${archName}: ${localPath}.`,
    `Searched controller agentDir "${resolvedAgent.dir}" (from ${sourceDesc}${dirExists ? "" : "; directory does not exist"}).`,
  ];
  const bundledExists = isExistingDirectory(BUNDLED_NODE_AGENT_DIR);
  const fold = process.platform === "win32" || process.platform === "darwin";
  let canonicalResolved = resolvedAgent.dir;
  let canonicalBundled = BUNDLED_NODE_AGENT_DIR;
  if (dirExists) {
    try { canonicalResolved = realpathSync(resolvedAgent.dir); } catch { /* keep lexical */ }
  }
  if (bundledExists) {
    try { canonicalBundled = realpathSync(BUNDLED_NODE_AGENT_DIR); } catch { /* keep lexical */ }
  }
  const sameAsBundled = fold
    ? canonicalResolved.toLowerCase() === canonicalBundled.toLowerCase()
    : canonicalResolved === canonicalBundled;
  if (resolvedAgent.source === "config" && bundledExists && !sameAsBundled) {
    parts.push(
      `Note: bootstrap.agentDir in ${configFilePath()} points to "${resolvedAgent.dir}" rather than this Hecatos checkout's "${BUNDLED_NODE_AGENT_DIR}". Remove or update bootstrap.agentDir if it points to an old checkout.`,
    );
  }
  const resolvedBuildScript = join(resolvedAgent.dir, "build-all.sh");
  const bundledBuildScript = join(BUNDLED_NODE_AGENT_DIR, "build-all.sh");
  if (existsSync(resolvedBuildScript)) {
    parts.push(`Build platform binaries on the controller with: bash "${resolvedBuildScript}"`);
  } else if (existsSync(bundledBuildScript)) {
    parts.push(
      sameAsBundled
        ? `Build platform binaries on the controller with: bash "${bundledBuildScript}"`
        : `Build platform binaries on the controller with: bash "${bundledBuildScript}" (then copy the built binary to "${resolvedAgent.dir}" or point agentDir to "${BUNDLED_NODE_AGENT_DIR}")`,
    );
  } else {
    parts.push(`Build platform binaries on the controller with: bash "${resolvedBuildScript}"`);
  }
  return parts.join(" ");
}

export function createOperationsTools(commands: CommandLanes, watchers?: ReturnType<typeof createWatchers>) {
  const { enqueueNode, enqueueNodeCommand } = commands;
  return {
    node_update: {
      name: "node_update",
      label: "Node Agent Update",
      description:
        "Upgrade a remote node-agent from the controller's trusted local build directory (HECATOS_NODE_AGENT_DIR, nodes.json bootstrap.agentDir, or bundled node-agent/); works with legacy nodes before command-journal-v1 and persistent-results-v1.",
      promptSnippet: "Upgrade the node-agent safely from the trusted local build",
      promptGuidelines: [
        "Use node_update only for the node-agent itself, not arbitrary files.",
        "The source binary (node-agent-<os>-<arch>[.exe]) is loaded on the Hecatos controller from HECATOS_NODE_AGENT_DIR, nodes.json bootstrap.agentDir, or the bundled node-agent/ directory, uploaded to a temporary staging path on the target node, and verified by SHA-256 before /update.",
        "This bootstrap operation works on legacy node-agents lacking command-journal-v1, persistent-results-v1, or journal-epoch-v1.",
      ],
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        binaryPath: Type.Optional(Type.String({ description: "Optional absolute path to a trusted local node-agent binary inside the controller's configured agentDir; omit to auto-select node-agent-<os>-<arch>[.exe]" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue before failing fast with 409 node_mutation_busy (default 5000, max 25000, 0 = fail immediately if busy)" })),
        signature: Type.Optional(Type.String({ description: "Optional Ed25519 signature (base64 or hex) over 'hecatos-node-agent-update-v3\\n<sha256>\\n<os>/<arch>\\n<targetVersion>\\n<targetBuildSeq>' when the node enforces --update-pubkey" })),
        targetVersion: Type.Optional(Type.String({ description: "Optional target agent semver (X.Y.Z[-prerelease][+build]) bound into v3 update signatures and anti-downgrade verification (defaults to the offline .sig sidecar version)" })),
        targetBuildSeq: Type.Optional(Type.Integer({ minimum: 1, description: "Optional positive integer build sequence bound into v3 update signatures and monotonic anti-downgrade watermarks" })),
        force: Type.Optional(Type.Boolean({ description: "Force reinstall even when the node's running binarySha256 already matches the local binary (default false)" })),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, ctx) {
        const cfgSnapshot = loadConfig();
        const cfg = cfgSnapshot.nodes.find((n) => n.name === params.node) ?? getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        const resolvedAgent = resolveBootstrapAgentDir(cfgSnapshot);
        let updateAttempted = false;
        let uploadMeta: NodeCommandMeta | undefined;
        try {
          const requestedQueueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const health = await callAgentStatus(cfg);
          const caps = Array.isArray(health.capabilities) ? health.capabilities : [];
          const hasMutationQueue = caps.includes("mutation-queue-v1");
          const hasCommandJournal = caps.includes("command-journal-v1");
          const hasManagedEpoch =
            hasCommandJournal &&
            caps.includes("persistent-results-v1") &&
            caps.includes("journal-epoch-v1") &&
            typeof health.journalEpoch === "string" &&
            health.journalEpoch.length > 0;
          if (!["linux", "darwin", "windows"].includes(health.os) || !["amd64", "arm64"].includes(health.arch)) {
            return toolResult(`Unsupported target platform: ${health.os}/${health.arch}`, {}, true);
          }
          let localPath: string;
          let trustedAgentDir: string | null = null;
          if (params.binaryPath !== undefined) {
            if (typeof params.binaryPath !== "string" || !params.binaryPath.trim() || params.binaryPath.includes("\0") || !isAbsolute(params.binaryPath.trim())) {
              return toolResult(`Invalid node_update binaryPath: expected non-empty absolute path inside configured agentDir`, { updateStatus: "not_attempted" }, true);
            }
            localPath = resolve(params.binaryPath.trim());
            trustedAgentDir = await fsp.realpath(resolvedAgent.dir).catch(() => null);
            const preCheckTarget = trustedAgentDir ? await resolveParentCanonicalTarget(localPath) : null;
            if (!trustedAgentDir || !preCheckTarget || !isStrictlyInsideDir(preCheckTarget, trustedAgentDir)) {
              return toolResult(`Refusing node_update binaryPath outside configured agentDir: ${params.binaryPath}`, { updateStatus: "not_attempted" }, true);
            }
          } else {
            localPath = nodeAgentBinaryPath(health, resolvedAgent.dir);
          }
          let st: Awaited<ReturnType<typeof fsp.lstat>>;
          try {
            st = await fsp.lstat(localPath);
          } catch (statErr: any) {
            if (statErr?.code === "ENOENT" || statErr?.code === "ENOTDIR") {
              return toolResult(
                formatMissingBinaryDiagnostic(localPath, health.os, health.arch, resolvedAgent),
                { updateStatus: "not_attempted", agentDir: resolvedAgent.dir, agentDirSource: resolvedAgent.source },
                true,
              );
            }
            throw statErr;
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            return toolResult(`Update source is not a regular non-symlink file: ${localPath}`, { updateStatus: "not_attempted" }, true);
          }
          if (params.binaryPath !== undefined) {
            const canonicalSource = await fsp.realpath(localPath);
            if (!trustedAgentDir || !isStrictlyInsideDir(canonicalSource, trustedAgentDir)) {
              return toolResult(`Refusing node_update binaryPath outside configured agentDir: ${params.binaryPath}`, { updateStatus: "not_attempted" }, true);
            }
          }
          const explicitTargetVersion = params.targetVersion !== undefined ? String(params.targetVersion).trim() : undefined;
          if (explicitTargetVersion !== undefined && !isValidUpdateTargetVersion(explicitTargetVersion)) {
            return toolResult(`Invalid targetVersion "${params.targetVersion}": expected X.Y.Z semver`, { updateStatus: "not_attempted" }, true);
          }
          const explicitTargetBuildSeq = params.targetBuildSeq !== undefined ? Number(params.targetBuildSeq) : undefined;
          if (explicitTargetBuildSeq !== undefined && (!Number.isSafeInteger(explicitTargetBuildSeq) || explicitTargetBuildSeq < 1)) {
            return toolResult(`Invalid targetBuildSeq "${params.targetBuildSeq}": expected integer >= 1`, { updateStatus: "not_attempted" }, true);
          }
          if (params.signature !== undefined && !String(params.signature).trim()) {
            return toolResult("signature cannot be empty when provided", { updateStatus: "not_attempted" }, true);
          }
          assertOnlineUpdateSigningDisabled();
          const sha256 = await sha256File(localPath);
          const runningSha = typeof health.binarySha256 === "string" ? health.binarySha256.trim().toLowerCase() : "";
          if (params.force !== true && /^[0-9a-f]{64}$/.test(runningSha) && runningSha === sha256) {
            return toolResult(
              `Node ${cfg.name} is already running this node-agent binary (${health.version ?? "unknown"}, ${health.os}/${health.arch}, sha256 ${sha256}); skipped update (pass force: true to reinstall).`,
              {
                node: cfg.name,
                source: localPath,
                previousVersion: health.version,
                version: health.version,
                sha256,
                updateStatus: "up_to_date",
                skipped: true,
                ...(typeof health.instanceId === "string" ? { instanceId: health.instanceId } : {}),
              },
              false,
            );
          }
          if (hasCommandJournal) {
            await reconcileStaleUpload(cfg, ctx?.sessionId);
          }
          const resolvedSignature = await resolveNodeUpdateSignature(
            localPath,
            sha256,
            {
              os: health.os,
              arch: health.arch,
              ...(Array.isArray(health.capabilities) ? { capabilities: health.capabilities } : {}),
            },
            {
              ...(params.signature !== undefined ? { signature: String(params.signature) } : {}),
              ...(explicitTargetVersion !== undefined ? { targetVersion: explicitTargetVersion } : {}),
              ...(explicitTargetBuildSeq !== undefined ? { targetBuildSeq: explicitTargetBuildSeq } : {}),
            },
          );
          const forwardSignature = resolvedSignature?.signature;
          const forwardTargetVersion = resolvedSignature?.targetVersion;
          const forwardTargetBuildSeq = resolvedSignature?.targetBuildSeq;
          const remotePath = nodeAgentUpdatePath(health);
          const uploadQueueWaitMs = hasMutationQueue ? (requestedQueueWaitMs ?? 25_000) : undefined;
          const uploadOptions = {
            ...(uploadQueueWaitMs !== undefined ? { queueWaitMs: uploadQueueWaitMs } : {}),
            ...(!hasManagedEpoch ? { bootstrapStaging: true } : {}),
          };
          let uploadQueuedMs = 0;
          if (hasCommandJournal) {
            const uploadCommandId = !hasManagedEpoch
              ? `${_toolCallId}:stage:${randomBytes(4).toString("hex")}`
              : _toolCallId;
            const result = await enqueueNodeCommand(
              cfg,
              ctx,
              uploadCommandId,
              (meta) =>
                uploadNodeAgent(
                  cfg,
                  localPath,
                  remotePath,
                  st.size,
                  sha256,
                  onUpdate,
                  meta,
                  Object.keys(uploadOptions).length > 0 ? uploadOptions : undefined,
                ),
              _signal,
              { exclusive: true },
            );
            uploadMeta = result.meta;
            uploadQueuedMs = result.value?.queuedMs ?? 0;
          } else {
            const uploadVal = await enqueueNode(
              cfg,
              () =>
                uploadNodeAgent(
                  cfg,
                  localPath,
                  remotePath,
                  st.size,
                  sha256,
                  onUpdate,
                  undefined,
                  uploadOptions,
                ),
              _signal,
            );
            uploadQueuedMs = uploadVal?.queuedMs ?? 0;
          }
          const after = await enqueueNode(cfg, async () => {
            if (currentToolStageContext()) {
              const previousInstanceId = typeof health.instanceId === "string" && health.instanceId.length > 0 ? health.instanceId : undefined;
              const previousVersion = typeof health.version === "string" && health.version.length > 0 ? health.version : undefined;
              const previousBinarySha256 = typeof health.binarySha256 === "string" && health.binarySha256.length > 0 ? health.binarySha256 : undefined;
              if (previousInstanceId || previousVersion || previousBinarySha256) {
                await commitToolStage("context_change", {
                  action: "update_target",
                  ...(previousInstanceId ? { previousInstanceId } : {}),
                  ...(previousVersion ? { previousVersion } : {}),
                  ...(previousBinarySha256 ? { previousBinarySha256 } : {}),
                });
              }
            }
            updateAttempted = true;
            try {
              return await requestAndObserveUpdate(
                cfg,
                remotePath,
                sha256,
                health,
                15_000,
                {
                  ...(hasMutationQueue && requestedQueueWaitMs !== undefined ? { queueWaitMs: requestedQueueWaitMs } : {}),
                  ...(forwardSignature !== undefined ? { signature: forwardSignature } : {}),
                  ...(forwardTargetVersion !== undefined ? { targetVersion: forwardTargetVersion } : {}),
                  ...(forwardTargetBuildSeq !== undefined ? { targetBuildSeq: forwardTargetBuildSeq } : {}),
                  ...(!hasManagedEpoch ? { allowLegacyBootstrapUpdate: true } : {}),
                  ...(_signal ? { signal: _signal } : {}),
                },
              );
            } catch (err) {
              if (isDeterministicPreUpdateFailure(err)) {
                updateAttempted = false;
              }
              throw err;
            }
          }, _signal);
          const totalQueuedMs = uploadQueuedMs + (typeof after?.queuedMs === "number" ? after.queuedMs : 0);
          const details = {
            node: cfg.name,
            source: localPath,
            target: remotePath,
            previousVersion: health.version,
            version: after.version,
            sha256,
            ...(totalQueuedMs > 0 ? { queuedMs: totalQueuedMs } : {}),
          };
          return toolResult(
            `Updated node-agent on ${cfg.name}: ${health.version ?? "unknown"} → ${after.version} (${health.os}/${health.arch}, sha256 ${sha256})`,
            { ...details, updateStatus: "verified", instanceId: after.instanceId, ...(uploadMeta ? { uploadCommand: commandDetails(uploadMeta, {}) } : {}) },
          );
        } catch (e) {
          if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes((e as any)?.code)) {
            throw e;
          }
          return toolErrorResult(e, { updateStatus: updateAttempted ? "unknown" : "not_attempted", ...(uploadMeta ? { uploadCommand: commandDetails(uploadMeta, {}) } : {}) });
        } finally {
          if (updateAttempted) {
            invalidateNodeHealthCache(cfg);
          }
        }
      },
    } satisfies HecatosToolDefinition,
    node_status: {
      name: "node_status",
      label: "Node Status",
      description: "Check health and capabilities of all configured node machines (or a single node when node is specified).",
      promptSnippet: "Check health and capabilities of configured node machines (optionally a single node)",
      parameters: Type.Object({
        node: Type.Optional(Type.String({ description: "Optional single node name to inspect without probing all nodes (mutually exclusive with operationRef/tracking)" })),
        operationRef: Type.Optional(Type.String({ minLength: 1, description: "Confirmed original-operation reference from the takeover context; query it without starting another command (mutually exclusive with node/tracking)" })),
        tracking: Type.Optional(Type.Object({
          action: stringEnum(["stop", "resume"] as const, { description: "Stop or resume automatic background job watcher notifications" }),
          node: Type.String({ minLength: 1, description: "Node owning the tracked background job" }),
          kind: Type.Literal("bg"),
          bgId: Type.String({ minLength: 1, description: "Background job id tracked by this session" }),
        }, { additionalProperties: false, description: "Stop or resume automatic background job watcher tracking without changing remote process state (mutually exclusive with node/operationRef)" })),
      }, { additionalProperties: false }),
      async execute(_toolCallId, params: any) {
        if (params.operationRef !== undefined && params.tracking !== undefined) throw new Error("query and tracking control cannot be combined");
        if (params.node !== undefined && (params.operationRef !== undefined || params.tracking !== undefined)) {
          throw new Error("node filter cannot be combined with operationRef or tracking");
        }
        if (params.operationRef) return observeOperation(params.operationRef);
        if (params.tracking) {
          const context = currentToolStageContext();
          if (!context || !watchers) throw new Error("tracking control requires the confirmed session and its original watcher");
          const target = params.tracking;
          const row = watchers.bg.get(target.node, target.bgId);
          if (!row || row.commandSessionId !== context.sessionId) throw new Error("tracking target is not an original watcher of this session");
          if (!["stop", "resume"].includes(target.action)) throw new Error("invalid tracking action");
          const stopped = target.action === "stop";
          await commitToolStage("context_change", { action: "watcher_tracking", target: structuredClone(target), stopped });
          if (target.kind === "bg" && target.node && target.bgId) {
            const holdActive = !stopped && !row.notified && !row.deliverySuppressed;
            await commitToolStage("context_change", {
              action: "retention_hold",
              holdId: bgRetentionHoldId(target.node, target.bgId),
              active: holdActive,
            });
            row.retentionHoldReleased = !holdActive;
          }
          watchers.bg.setTracking(target.node, target.bgId, stopped);
          return toolResult(`Automatic tracking ${stopped ? "stopped" : "resumed"}; original execution state is unchanged.`, { ...target, trackingStopped: stopped });
        }
        const cfgSnapshot = loadConfig();
        const allNodes = cfgSnapshot.nodes;
        if (allNodes.length === 0) {
          return toolResult("No nodes configured. Create nodes.json first.", {}, true);
        }
        let targetNodes = allNodes;
        if (params.node !== undefined) {
          if (typeof params.node !== "string" || params.node.trim().length === 0) {
            return toolResult(`Invalid empty "node" parameter. Configured nodes: ${nodeNames()}`, {}, true);
          }
          const requested = params.node.trim();
          const matched = allNodes.find((n) => n.name === requested);
          if (!matched) {
            return toolResult(`Unknown node "${requested}". Configured nodes: ${nodeNames()}`, {}, true);
          }
          targetNodes = [matched];
        }
        const allowLocal =
          isExplicitWaitGatewayExecution() ||
          isDirectGatewayExecution() ||
          isProductionManagedExecution() ||
          process.env.HECATOS_MANAGED_BRAIN === "1"
            ? allowsLocalResources()
            : true;
        const release = await inspectControllerAgentRelease(cfgSnapshot, { allowLocalResources: allowLocal });
        const probes = await Promise.all(
          targetNodes.map(async (n) => {
            try {
              const h = await callAgentStatus(n);
              const capabilities = Array.isArray(h.capabilities) ? h.capabilities.map((c: unknown) => String(c)) : [];
              const versionStatus = evaluateNodeVersionStatus(h, release, { allowLocalResources: allowLocal });
              return {
                name: n.name,
                ok: true as const,
                lines: healthBlock(n, h, versionStatus, params.node === undefined ? "summary" : "full"),
                detail: {
                  ok: true,
                  hostname: h.hostname,
                  version: h.version,
                  ...(typeof h.buildSeq === "number" && Number.isSafeInteger(h.buildSeq) && h.buildSeq > 0 ? { buildSeq: h.buildSeq } : {}),
                  os: h.os,
                  arch: h.arch,
                  mode: h.mode,
                  allowlistCount: h.allowlistCount,
                  uptime: h.uptime,
                  url: n.url,
                  transport: n.transport,
                  capabilities,
                  versionStatus,
                  ...(h.mutationLane && typeof h.mutationLane === "object" ? { mutationLane: h.mutationLane } : {}),
                  ...(typeof h.runningBgCount === "number" ? { runningBgCount: h.runningBgCount } : {}),
                  ...(Array.isArray(h.runningBgJobs) ? { runningBgJobs: h.runningBgJobs } : {}),
                  ...(n.transport === "legacy-http" || (n.allowInsecureHttp === true && n.transport !== "tailscale") ? { securityWarning: "legacy 明文 HTTP" } : {}),
                },
              };
            } catch (e) {
              const msg = String(e instanceof Error ? e.message : e);
              const hint = /401|unauthorized/i.test(msg) ? " ← token 不匹配：在该节点重跑 install 脚本（会自动复用当前 token 并验证）" : "";
              const state = nodeFailureKind(e);
              return {
                name: n.name,
                ok: false as const,
                lines: [`❌ ${n.name} — ${state.toUpperCase()} (${n.url})`, `   ${msg}${hint}`],
                detail: { ok: false, state, url: n.url },
              };
            }
          }),
        );
        const lines: string[] = [];
        const details: Record<string, unknown> = {};
        let ok = 0;
        for (const probe of probes) {
          lines.push(...probe.lines);
          details[probe.name] = probe.detail;
          if (probe.ok) ok++;
        }
        const releaseWarnings: string[] = [];
        if (release.manifestStatus === "invalid") {
          releaseWarnings.push(`manifest.json invalid (${release.manifestError ?? "parse error"})`);
        } else if (release.manifestStatus === "stale") {
          releaseWarnings.push("manifest.json out of sync with on-disk binaries");
        }
        if (release.localBuildStale) {
          releaseWarnings.push("local Go source is newer than compiled binaries — run bash node-agent/build-all.sh");
        }
        const header = `${ok}/${targetNodes.length} nodes online${releaseWarnings.length > 0 ? `\n⚠️ Controller release: ${releaseWarnings.join("; ")}` : ""}`;
        return toolResult(
          `${header}\n\n${lines.join("\n")}`,
          { nodes: details, controllerRelease: serializeControllerRelease(release, allowLocal) },
          false,
        );
      },
    } satisfies HecatosToolDefinition,
  };
}

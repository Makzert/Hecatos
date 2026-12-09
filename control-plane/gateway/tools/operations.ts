import * as fsp from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { commandDetails, type NodeCommandMeta } from "../command-types.ts";
import { normalizeQueueWaitMs } from "../execution-policy.ts";
import { healthBlock } from "../health.ts";
import { sha256File } from "../local-files.ts";
import { callAgentStatus, invalidateNodeHealthCache, nodeFailureKind } from "../node-client.ts";
import { getNode, loadConfig, nodeNames } from "../nodes-config.ts";
import { bootstrapAgentDir } from "../onboarding/config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { observeOperation } from "../recovery.ts";
import { commitToolStage, currentToolStageContext } from "../../brain/managed-runtime.ts";
import type { createWatchers } from "../watchers/index.ts";
import { bgRetentionHoldId } from "../watchers/bg-format.ts";
import { isDeterministicPreUpdateFailure, isValidUpdateTargetVersion, nodeAgentBinaryPath, nodeAgentUpdatePath, reconcileStaleUpload, requestAndObserveUpdate, resolveNodeUpdateSignature, uploadNodeAgent } from "../update.ts";

export function createOperationsTools(commands: CommandLanes, watchers?: ReturnType<typeof createWatchers>) {
  const { enqueueNode, enqueueNodeCommand } = commands;
  return {
    node_update: {
      name: "node_update",
      label: "Node Agent Update",
      description: "Upgrade a node-agent from the trusted local build; works with legacy nodes before command-journal-v1.",
      promptSnippet: "Upgrade the node-agent safely from the trusted local build",
      promptGuidelines: [
        "Use node_update only for the node-agent itself, not arbitrary files.",
        "The source binary is selected from the configured node-agent build directory and verified by SHA-256 before /update.",
        "This bootstrap operation intentionally does not require command-journal-v1 so legacy agents can recover.",
      ],
      parameters: Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        binaryPath: Type.Optional(Type.String({ description: "Optional trusted local node-agent binary path; normally selected automatically by target OS/arch" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue before failing fast with 409 node_mutation_busy (default 5000, max 25000, 0 = fail immediately if busy)" })),
        signature: Type.Optional(Type.String({ description: "Optional Ed25519 signature (base64 or hex) over 'hecatos-node-agent-update-v3\\n<sha256>\\n<os>/<arch>\\n<targetVersion>\\n<targetBuildSeq>' when the node enforces --update-pubkey" })),
        targetVersion: Type.Optional(Type.String({ description: "Optional target agent semver (X.Y.Z[-prerelease][+build]) bound into v3 update signatures and anti-downgrade verification (defaults to the offline .sig sidecar version)" })),
        targetBuildSeq: Type.Optional(Type.Integer({ minimum: 1, description: "Optional positive integer build sequence bound into v3 update signatures and monotonic anti-downgrade watermarks" })),
      }),
      async execute(_toolCallId, params: any, _signal, onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        let updateAttempted = false;
        let uploadMeta: NodeCommandMeta | undefined;
        try {
          const requestedQueueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const health = await callAgentStatus(cfg);
          const hasMutationQueue = Array.isArray(health.capabilities) && health.capabilities.includes("mutation-queue-v1");
          if (Array.isArray(health.capabilities) && health.capabilities.includes("command-journal-v1")) {
            await reconcileStaleUpload(cfg);
          }
          if (!["linux", "darwin", "windows"].includes(health.os) || !["amd64", "arm64"].includes(health.arch)) {
            return toolResult(`Unsupported target platform: ${health.os}/${health.arch}`, {}, true);
          }
          const localPath = params.binaryPath || nodeAgentBinaryPath(health);
          const st = await fsp.lstat(localPath);
          if (st.isSymbolicLink() || !st.isFile()) return toolResult(`Update source is not a regular non-symlink file: ${localPath}`, { updateStatus: "not_attempted" }, true);
          if (params.binaryPath !== undefined) {
            const trustedAgentDir = await fsp.realpath(bootstrapAgentDir(loadConfig())).catch(() => null);
            const canonicalSource = await fsp.realpath(localPath);
            const fold = process.platform === "win32" || process.platform === "darwin";
            const rel = trustedAgentDir
              ? relative(fold ? trustedAgentDir.toLowerCase() : trustedAgentDir, fold ? canonicalSource.toLowerCase() : canonicalSource)
              : "..";
            if (!trustedAgentDir || !rel || rel.startsWith("..") || isAbsolute(rel)) {
              return toolResult(`Refusing node_update binaryPath outside configured agentDir: ${localPath}`, { updateStatus: "not_attempted" }, true);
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
          const sha256 = await sha256File(localPath);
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
          const result = await enqueueNodeCommand(cfg, ctx, _toolCallId, (meta) =>
            uploadNodeAgent(
              cfg,
              localPath,
              remotePath,
              st.size,
              sha256,
              onUpdate,
              meta,
              uploadQueueWaitMs !== undefined ? { queueWaitMs: uploadQueueWaitMs } : undefined,
            ));
          uploadMeta = result.meta;
          const after = await enqueueNode(cfg, async () => {
            if (currentToolStageContext() && typeof health.instanceId === "string" && health.instanceId.length > 0) {
              await commitToolStage("context_change", {
                action: "update_target",
                previousInstanceId: health.instanceId,
              });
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
                  ...(_signal ? { signal: _signal } : {}),
                },
              );
            } catch (err) {
              if (isDeterministicPreUpdateFailure(err)) {
                updateAttempted = false;
              }
              throw err;
            }
          });
          const totalQueuedMs = (result.value?.queuedMs ?? 0) + (typeof after?.queuedMs === "number" ? after.queuedMs : 0);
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
        node: Type.Optional(Type.String({ description: "Optional single node name to inspect without probing all nodes" })),
        operationRef: Type.Optional(Type.String({ description: "Confirmed original-operation reference from the takeover context; query it without starting another command" })),
        tracking: Type.Optional(Type.Object({
          action: Type.Union([Type.Literal("stop"), Type.Literal("resume")]), node: Type.String(),
          kind: Type.Literal("bg"),
          bgId: Type.String(),
        }, { additionalProperties: false })),
      }, { additionalProperties: false }),
      async execute(_toolCallId, params: any) {
        if (params.operationRef && params.tracking) throw new Error("query and tracking control cannot be combined");
        if (params.node !== undefined && (params.operationRef || params.tracking)) {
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
        const allNodes = loadConfig().nodes;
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
        const probes = await Promise.all(
          targetNodes.map(async (n) => {
            try {
              const h = await callAgentStatus(n);
              const capabilities = Array.isArray(h.capabilities) ? h.capabilities.map((c: unknown) => String(c)) : [];
              return {
                name: n.name,
                ok: true as const,
                lines: healthBlock(n, h),
                detail: {
                  ok: true,
                  hostname: h.hostname,
                  version: h.version,
                  os: h.os,
                  arch: h.arch,
                  mode: h.mode,
                  allowlistCount: h.allowlistCount,
                  uptime: h.uptime,
                  url: n.url,
                  transport: n.transport,
                  capabilities,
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
        return toolResult(`${ok}/${targetNodes.length} nodes online\n\n` + lines.join("\n"), { nodes: details }, ok < targetNodes.length);
      },
    } satisfies HecatosToolDefinition,
  };
}

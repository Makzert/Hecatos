import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { commitToolStage, isExplicitWaitGatewayExecution, NodeOutcomeUnknownError } from "../brain/managed-runtime.ts";
import type { HecatosToolDefinition, HecatosToolResult } from "../runtime/tool-contract.ts";
import { requireNodeCapability } from "./capabilities.ts";
import type { CommandLanes } from "./command-lanes.ts";
import { commandDetails, type NodeCommandMeta } from "./command-types.ts";
import {
  MCP_EXEC_WAIT_MAX_MS,
  NODE_EXEC_POLL_BASE_MS,
  NODE_EXEC_POLL_MAX_MS,
  normalizeQueueWaitMs,
  resolveExecTimeoutMs,
  resolveWaitTimeoutMs,
  sleep,
} from "./execution-policy.ts";
import { callNode, callNodeBestEffortCancel, NodeHttpError, NodeTransportError, withNodeRequestSignal, type NodeConfig } from "./node-client.ts";
import { getNode, nodeNames } from "./nodes-config.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { BG_WATCHER_REQUEST_TIMEOUT_MS, bgRetentionHoldId, isTerminalBgStatus } from "./watchers/background.ts";
import { formatCombinedStreams, formatTerminalExecResult } from "./watchers/bg-format.ts";
import type { createWatchers } from "./watchers/index.ts";
import type { BgWatcherRecord } from "./watchers/types.ts";
import { forgetBgInputState, writeBgInput } from "./bg-resources.ts";
import { fitUnreferencedToolText, MODEL_RESULT_BYTES, modelResultBytes, resultMetadata } from "./result-envelope.ts";
import { isSubagentSessionId, SUBAGENT_TIMEOUT_DEFAULT_MS } from "../subagents/types.ts";

export const MAX_ONE_SHOT_STDIN_BYTES = 256 * 1024;
const VALID_SHELL_PROFILES = new Set(["cmd", "powershell", "pwsh"]);
const MCP_LEGACY_SESSION_DEFAULT_TIMEOUT_MS = 50_000;

export interface McpExecLaunchContext {
  decoupled: boolean;
  mcpEnteredAt: number;
  remainingWaitMs: number;
}

const mcpLaunchBudgetStorage = new AsyncLocalStorage<McpExecLaunchContext>();
const DEFAULT_FIRE_AND_FORGET_LEASE_HOLD_MS = 5_000;

/**
 * Internal AsyncLocalStorage budget carrier for decoupled MCP node_exec launches:
 * passes the remaining post-lock sync wait budget into /bg/start HTTP timeout capping
 * without mutating caller params (so legacy /session/exec fallback sees truthful wait flags).
 */
export function withMcpLaunchBudget<T>(budgetOrCtx: number | McpExecLaunchContext, run: () => T): T {
  const ctx: McpExecLaunchContext = typeof budgetOrCtx === "number"
    ? { decoupled: true, mcpEnteredAt: Date.now(), remainingWaitMs: Math.max(0, Math.floor(budgetOrCtx)) }
    : {
      decoupled: budgetOrCtx.decoupled,
      mcpEnteredAt: budgetOrCtx.mcpEnteredAt,
      remainingWaitMs: Math.max(0, Math.floor(budgetOrCtx.remainingWaitMs)),
    };
  return mcpLaunchBudgetStorage.run(ctx, run);
}

function resolveAutoShellProfile(explicitProfile: unknown, health: any, isProgramMode = false): string | undefined {
  if (isProgramMode) return undefined;
  if (typeof explicitProfile === "string" && explicitProfile.length > 0) return explicitProfile;
  const caps = Array.isArray(health?.capabilities) ? health.capabilities : [];
  const autoWindowsShell =
    explicitProfile === undefined &&
    health?.os === "windows" &&
    health?.mode !== "allowlist" &&
    caps.includes("text-encoding-v1");
  if (!autoWindowsShell) return undefined;
  return caps.includes("pwsh-v1") ? "pwsh" : "powershell";
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function bgLaunchSignature(command: string | undefined, options: any): string {
  return JSON.stringify({
    command,
    program: options.program,
    args: options.args,
    env: options.env ? Object.fromEntries(Object.entries(options.env).sort(([a], [b]) => a.localeCompare(b))) : undefined,
    stdin: options.stdin ?? false,
    stdinHash: typeof options.stdinData === "string" ? sha256Hex(options.stdinData) : undefined,
    sessionId: options.sessionId,
    retention: options.retention ?? "manual",
    ownerId: options.ownerId,
    sourceEncoding: options.sourceEncoding,
    shellProfile: options.shellProfile,
  });
}

function backgroundNextStep(node: string, bgId: string, directGateway: boolean, activeTools?: readonly string[]): string {
  const target = `node: ${JSON.stringify(node)}, bgId: ${JSON.stringify(bgId)}`;
  const independent = "可先继续独立工作。不要重复启动。";
  if (directGateway) {
    return `${independent} 要等终态可调用 node_wait({ ${target}, timeoutMs: 25000 })，或用 node_bg 查询状态或读取输出。`;
  }
  if (activeTools?.includes("session_wait")) {
    return `${independent} 无独立工作且仍需结果时，单独调用 session_wait({timeoutMs: ...}) 等待回执。`;
  }
  if (activeTools?.includes("node_bg")) {
    return `${independent} 可在需要时用 node_bg({ action: "status", ${target} }) 核实当前状态。`;
  }
  return `${independent} 当前回执只确认作业已启动。`;
}

export function formatNodeExecBackgroundedResult(
  cfg: NodeConfig,
  meta: NodeCommandMeta,
  start: any,
  command: string,
  waitTimeoutMs: number,
  directGateway = false,
  queuedMs?: number,
  nodeSessionId?: string,
  unlimitedTimeout = false,
  activeTools?: readonly string[],
): HecatosToolResult {
  const bgId = String(start?.bgId ?? "").trim();
  const osPid = typeof start?.osPid === "number" && Number.isInteger(start.osPid) && start.osPid > 0 ? start.osPid : undefined;
  const statusName = String(start?.status ?? "running");
  const lines = [
    `【NODE_EXEC_ACCEPTED_BACKGROUND】已转后台（勿重复启动）`,
    `node: ${cfg.name}`,
    `bgId: ${bgId}`,
    ...(osPid !== undefined ? [`osPid: ${osPid}`] : []),
    `status: ${statusName}`,
    ...(unlimitedTimeout ? [`timeout: none (no auto-kill)`] : []),
    backgroundNextStep(cfg.name, bgId, directGateway, activeTools),
  ];
  const details = commandDetails(meta, {
    node: cfg.name,
    bgId,
    osPid,
    command,
    status: statusName,
    backgrounded: true,
    accepted: true,
    retryable: false,
    waitTimeoutMs,
    watcher: directGateway ? "none" : "gateway",
    ...(unlimitedTimeout ? { unlimitedTimeout: true } : {}),
    ...(nodeSessionId ? { nodeSessionId } : {}),
    ...(typeof queuedMs === "number" && queuedMs > 0 ? { queuedMs } : {}),
  });
  return toolResult(lines.join("\n"), details, false);
}

export interface PollNodeExecBgWaitParams {
  cfg: NodeConfig;
  meta: NodeCommandMeta;
  start: any;
  deadline: number;
  signal?: AbortSignal;
  queuedMs?: number;
  nodeSessionId?: string;
  onTerminal?: (status: any) => void;
}

export async function pollNodeExecBgWait(
  params: PollNodeExecBgWaitParams,
): Promise<
  | { completed: true; result: HecatosToolResult }
  | { completed: false; lastStatus: any; pollCount: number }
> {
  const { cfg, meta, start, deadline, signal, queuedMs, nodeSessionId, onTerminal } = params;
  const bgId = String(start?.bgId ?? "").trim();
  let delay = NODE_EXEC_POLL_BASE_MS;
  let pollCount = 0;
  let lastStatus: any = start;
  for (; ;) {
    pollCount++;
    if (signal?.aborted) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(delay, remaining), signal);
    if (signal?.aborted) break;
    const pollRemaining = deadline - Date.now();
    if (pollRemaining <= 0) break;
    let status: any;
    try {
      const statusTimeoutMs = Math.min(BG_WATCHER_REQUEST_TIMEOUT_MS, Math.max(1, pollRemaining));
      status = signal
        ? await withNodeRequestSignal(signal, () => callNode(cfg, "/bg/status", { bgId }, statusTimeoutMs))
        : await callNode(cfg, "/bg/status", { bgId }, statusTimeoutMs);
    } catch {
      delay = Math.min(NODE_EXEC_POLL_MAX_MS, delay * 2);
      if (signal?.aborted || Date.now() >= deadline) break;
      continue;
    }
    if (!status) {
      delay = Math.min(NODE_EXEC_POLL_MAX_MS, delay * 2);
      continue;
    }
    lastStatus = status;
    const statusName = String(status.status ?? "unknown");
    if (isTerminalBgStatus(statusName) && status.finalizing !== true && status.journalPending !== true) {
      onTerminal?.(status);
      const formatted = formatTerminalExecResult(cfg.name, status);
      const r = formatted.result;
      return {
        completed: true,
        result: toolResult(formatted.text, commandDetails(meta, {
          node: cfg.name,
          bgId,
          ...(nodeSessionId ? { nodeSessionId } : {}),
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          truncated: r.truncated,
          tailTruncated: r.tailTruncated,
          status: r.reason,
          backgrounded: false,
          ...(queuedMs ? { queuedMs } : {}),
          ...(formatted.previewIncludesRef ? { previewIncludesRef: true } : {}),
        }), r.exitCode !== 0),
      };
    }
    delay = Math.min(NODE_EXEC_POLL_MAX_MS, NODE_EXEC_POLL_BASE_MS * 2 ** Math.min(pollCount, 3));
  }
  return { completed: false, lastStatus, pollCount };
}

function duplicateBackgroundResult(record: BgWatcherRecord, directGateway: boolean, activeTools?: readonly string[]) {
  const lines = [
    `【NODE_EXEC_DEDUPLICATED】已跳过重复启动`,
    `node: ${record.node}`,
    `bgId: ${record.bgId}`,
    `status: ${record.lastStatus ?? record.state}`,
    backgroundNextStep(record.node, record.bgId, directGateway, activeTools),
  ];
  return toolResult(lines.join("\n"), {
    node: record.node,
    bgId: record.bgId,
    commandId: record.commandId,
    commandSessionId: record.commandSessionId,
    executionStreamId: record.executionStreamId,
    commandSeq: record.commandSeq,
    command: record.command,
    backgrounded: true,
    accepted: true,
    retryable: false,
    deduplicated: true,
    alreadyRunning: true,
    watcher: "gateway",
  }, false);
}

export function createExecution(commands: CommandLanes, watchers: ReturnType<typeof createWatchers>) {
  const { enqueueNodeCommand, enqueueSession } = commands;

  const node_exec: HecatosToolDefinition["execute"] = async (_toolCallId, params: any, _signal, _onUpdate, ctx) => {
    const toolEnteredAt = Date.now();
    const cfg = getNode(params.node);
    if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);

    const trimmedCommand = typeof params.command === "string" && params.command.trim().length > 0 ? params.command.trim() : undefined;
    const trimmedProgram = typeof params.program === "string" && params.program.trim().length > 0 ? params.program.trim() : undefined;
    const hasCommand = trimmedCommand !== undefined;
    const hasProgram = trimmedProgram !== undefined;
    if (hasCommand === hasProgram) {
      return toolResult("provide exactly one of command or program", {}, true);
    }
    if (params.args !== undefined && !hasProgram) {
      return toolResult("args requires program", {}, true);
    }
    if (params.shellProfile !== undefined) {
      if (typeof params.shellProfile !== "string" || !VALID_SHELL_PROFILES.has(params.shellProfile)) {
        return toolResult("shellProfile must be one of cmd, powershell, or pwsh", {}, true);
      }
      if (hasProgram) {
        return toolResult("shellProfile requires command mode; argv mode bypasses the shell", {}, true);
      }
    }
    if (params.sessionId !== undefined && (typeof params.sessionId !== "string" || params.sessionId.trim().length === 0)) {
      return toolResult("sessionId must be a non-empty string", {}, true);
    }
    const trimmedSessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : undefined;
    if (params.stdin !== undefined) {
      if (typeof params.stdin !== "string") {
        return toolResult("stdin must be a string", {}, true);
      }
      if (Buffer.byteLength(params.stdin, "utf8") > MAX_ONE_SHOT_STDIN_BYTES) {
        return toolResult(`stdin exceeds ${MAX_ONE_SHOT_STDIN_BYTES} bytes (256 KiB); use node_write or node_upload for large payloads`, {}, true);
      }
    }
    if (params.keepStdin !== undefined && typeof params.keepStdin !== "boolean") {
      return toolResult("keepStdin must be a boolean", {}, true);
    }
    if (params.detached !== undefined && typeof params.detached !== "boolean") {
      return toolResult("detached must be a boolean", {}, true);
    }
    const detachedProcess = params.detached === true;
    if (params.exclusive === true && params.concurrent === true) {
      return toolResult("exclusive and concurrent cannot both be true", {}, true);
    }
    if (detachedProcess && trimmedSessionId) {
      return toolResult("detached:true cannot be combined with sessionId; pass cwd and env directly", {}, true);
    }
    if (detachedProcess && (params.exclusive === true || params.concurrent === false)) {
      return toolResult("detached:true cannot be combined with exclusive:true (or concurrent:false)", {}, true);
    }
    if (detachedProcess && params.timeout !== undefined && params.timeout !== 0) {
      return toolResult("detached:true cannot be combined with a positive timeout; omit timeout (or pass 0) for unlimited lifetime", {}, true);
    }

    const sessionId = String(ctx.sessionId ?? "");
    const subagent = isSubagentSessionId(sessionId);
    if (subagent && detachedProcess) {
      return toolResult("detached:true (persistent background process) is not permitted in subagent sessions", {}, true);
    }
    if (subagent && params.keepStdin === true) {
      return toolResult("keepStdin:true (interactive background pipe) is not permitted in subagent sessions", {}, true);
    }
    if (subagent && trimmedSessionId) {
      return toolResult("sessionId is not permitted in subagent sessions", {}, true);
    }

    const isExclusive = params.exclusive === true || params.concurrent === false;
    const isDetached = params.concurrent === true;
    const keepStdin = params.keepStdin === true;
    const hasStdin = params.stdin !== undefined;
    const hasExplicitCwd = typeof params.cwd === "string" && params.cwd.trim().length > 0;
    const rawWaitProvided = params.waitTimeout !== undefined || params.waitTimeoutMs !== undefined;
    const commandDisplay = trimmedCommand ?? [trimmedProgram!, ...(Array.isArray(params.args) ? params.args : [])].join(" ");

    if (cfg.approval && ctx.hasUI) {
      const ok = ctx.confirm ? await ctx.confirm(`Run on node ${cfg.name}?`, commandDisplay) : false;
      if (!ok) return toolResult("Execution cancelled by user.", {}, true);
    }

    const mcpLaunchCtx = mcpLaunchBudgetStorage.getStore();
    const directGateway = isExplicitWaitGatewayExecution() || Boolean(mcpLaunchCtx);

    const runCore = async (): Promise<HecatosToolResult> => {
      let dispatchedMeta: NodeCommandMeta | undefined;
      let launchedBgId = "";
      let bgStartResponseReceived = false;
      let outcomeUnknown = false;
      try {
        const requestedQueueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
        _signal?.throwIfAborted();
        const health = await requireNodeCapability(cfg, "command-journal-v1");
        _signal?.throwIfAborted();
        const caps: string[] = Array.isArray(health?.capabilities) ? health.capabilities : [];
        const hasMutationQueue = caps.includes("mutation-queue-v1");
        const hasUnifiedSessionStdin = caps.includes("exec-session-stdin-v1");

        if (hasProgram) await requireNodeCapability(cfg, "exec-argv-v1", health);
        if (params.sourceEncoding !== undefined || params.shellProfile !== undefined) await requireNodeCapability(cfg, "text-encoding-v1", health);
        if (hasStdin) await requireNodeCapability(cfg, "exec-session-stdin-v1", health);
        if (keepStdin) await requireNodeCapability(cfg, "bg-io-v1", health);

        // Legacy fallback when targeting an un-upgraded node without exec-session-stdin-v1.
        if (trimmedSessionId && !hasUnifiedSessionStdin) {
          if (
            hasProgram ||
            hasExplicitCwd ||
            hasStdin ||
            keepStdin ||
            rawWaitProvided ||
            params.timeout === 0 ||
            params.env !== undefined ||
            params.sourceEncoding !== undefined ||
            params.shellProfile !== undefined
          ) {
            await requireNodeCapability(cfg, "exec-session-stdin-v1", health);
          }
          const hasExplicitTimeout = typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0;
          const rawTimeoutMs = hasExplicitTimeout ? Math.floor(params.timeout) : undefined;
          if (directGateway && rawTimeoutMs !== undefined && rawTimeoutMs > MCP_EXEC_WAIT_MAX_MS) {
            await requireNodeCapability(cfg, "exec-session-stdin-v1", health);
          }
          let effectiveLegacyTimeoutMs = directGateway
            ? (rawTimeoutMs ?? (isDetached ? MCP_EXEC_WAIT_MAX_MS : MCP_LEGACY_SESSION_DEFAULT_TIMEOUT_MS))
            : (rawTimeoutMs !== undefined ? Math.min(rawTimeoutMs, 600_000) : 120_000);
          if (
            directGateway &&
            !isDetached &&
            requestedQueueWaitMs !== undefined &&
            effectiveLegacyTimeoutMs + requestedQueueWaitMs > MCP_EXEC_WAIT_MAX_MS
          ) {
            await requireNodeCapability(cfg, "exec-session-stdin-v1", health);
          }
          let effectiveLegacyQueueWaitMs = requestedQueueWaitMs;
          if (
            directGateway &&
            !isDetached &&
            effectiveLegacyQueueWaitMs === undefined &&
            effectiveLegacyTimeoutMs > MCP_LEGACY_SESSION_DEFAULT_TIMEOUT_MS
          ) {
            effectiveLegacyQueueWaitMs = Math.max(0, MCP_EXEC_WAIT_MAX_MS - effectiveLegacyTimeoutMs);
          }
          if (directGateway && mcpLaunchCtx) {
            const elapsedBeforeDispatch = Date.now() - mcpLaunchCtx.mcpEnteredAt;
            if (elapsedBeforeDispatch >= 1_000) {
              const wallRemaining = Math.max(1_000, mcpLaunchCtx.mcpEnteredAt + MCP_EXEC_WAIT_MAX_MS - Date.now());
              effectiveLegacyTimeoutMs = Math.min(effectiveLegacyTimeoutMs, wallRemaining);
              if (!isDetached) {
                const maxRemainingQueueWait = Math.max(0, wallRemaining - effectiveLegacyTimeoutMs);
                if (effectiveLegacyQueueWaitMs !== undefined) {
                  effectiveLegacyQueueWaitMs = Math.min(effectiveLegacyQueueWaitMs, maxRemainingQueueWait);
                } else if (maxRemainingQueueWait < 5_000) {
                  effectiveLegacyQueueWaitMs = maxRemainingQueueWait;
                }
              }
            }
          }
          const queueWaitBudgetMs = isDetached ? 0 : (effectiveLegacyQueueWaitMs ?? 5_000);
          const wallHttpCapMs = directGateway && mcpLaunchCtx
            ? Math.max(3_000, mcpLaunchCtx.mcpEnteredAt + 60_000 - Date.now())
            : 60_000;
          const sessionHttpTimeoutMs = directGateway
            ? Math.min(wallHttpCapMs, effectiveLegacyTimeoutMs + queueWaitBudgetMs + 5_000)
            : Math.max(60_000, effectiveLegacyTimeoutMs + queueWaitBudgetMs + 15_000);
          const sessionQueueWireOptions = hasMutationQueue
            ? {
              ...(isExclusive ? { mutationLane: "exclusive" } : isDetached ? { mutationLane: "detached" } : {}),
              ...(!isDetached && effectiveLegacyQueueWaitMs !== undefined ? { queueWaitMs: effectiveLegacyQueueWaitMs } : {}),
            }
            : {};
          const wireTimeout = directGateway ? effectiveLegacyTimeoutMs : params.timeout;
          const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, (commandMeta) => callNode(cfg, "/session/exec", {
            sessionId: trimmedSessionId,
            commandId: commandMeta.commandId,
            commandSessionId: commandMeta.commandSessionId,
            streamId: commandMeta.executionStreamId,
            commandSeq: commandMeta.commandSeq,
            command: trimmedCommand,
            timeout: wireTimeout,
            ...sessionQueueWireOptions,
          }, sessionHttpTimeoutMs), _signal, {
            priority: isDetached ? "express" : "normal",
            ...(isExclusive ? { exclusive: true } : {}),
          });
          const text = formatCombinedStreams(typeof r.stdout === "string" ? r.stdout : "", typeof r.stderr === "string" ? r.stderr : "");
          const header = `[${cfg.name}] exit code: ${r.exitCode}${r.timedOut ? " (timed out, killed)" : ""}${r.truncated ? " (output truncated)" : ""}`;
          return toolResult(`${header}\n${text}`, commandDetails(meta, {
            node: cfg.name,
            nodeSessionId: trimmedSessionId,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            truncated: r.truncated,
            ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
          }), r.exitCode !== 0);
        }

        // Unified /bg/start path (covers all non-session commands AND upgraded sessionId commands).
        const effectiveShellProfile = resolveAutoShellProfile(params.shellProfile, health, hasProgram);
        const launchOptions = {
          retention: "manual",
          ...(trimmedSessionId ? { sessionId: trimmedSessionId } : {}),
          ...(hasProgram ? { program: trimmedProgram, args: Array.isArray(params.args) ? params.args : [] } : {}),
          ...(params.env ? { env: params.env } : {}),
          ...(hasStdin ? { stdinData: params.stdin } : {}),
          ...(keepStdin ? { stdin: true } : {}),
          ...(params.sourceEncoding ? { sourceEncoding: params.sourceEncoding } : {}),
          ...(effectiveShellProfile ? { shellProfile: effectiveShellProfile } : {}),
        };
        const signature = bgLaunchSignature(trimmedCommand, launchOptions);
        const legacyCompatible =
          !hasProgram &&
          !trimmedSessionId &&
          !hasStdin &&
          !keepStdin &&
          params.env === undefined &&
          params.sourceEncoding === undefined &&
          effectiveShellProfile === undefined;
        const existingDuplicate = directGateway || params.allowDuplicate === true
          ? undefined
          : watchers.bg.findDuplicate(cfg.name, sessionId, commandDisplay, params.cwd, signature, legacyCompatible);
        if (existingDuplicate) return duplicateBackgroundResult(existingDuplicate, directGateway, ctx.activeTools);

        let timeoutMs: number | undefined;
        let userWaitTimeoutMs: number;
        if (subagent) {
          const rawWait = params.waitTimeout ?? params.waitTimeoutMs;
          if (rawWait !== undefined && (typeof rawWait !== "number" || !Number.isFinite(rawWait) || rawWait < 1)) {
            return toolResult("waitTimeout<1 (detached background execution) is not permitted in subagent sessions", {}, true);
          }
          if (
            params.timeout !== undefined &&
            (typeof params.timeout !== "number" || !Number.isFinite(params.timeout) || params.timeout < 1)
          ) {
            return toolResult("timeout must be a finite number >= 1ms in subagent sessions", {}, true);
          }
          if (params.timeout !== undefined) {
            timeoutMs = Math.min(Math.max(1, Math.floor(params.timeout)), 600_000);
          } else {
            timeoutMs = resolveExecTimeoutMs(params);
          }
          userWaitTimeoutMs = rawWait !== undefined
            ? Math.max(1, Math.floor(rawWait))
            : (timeoutMs ?? SUBAGENT_TIMEOUT_DEFAULT_MS);
        } else {
          userWaitTimeoutMs = resolveWaitTimeoutMs(params, directGateway);
          if (trimmedSessionId && typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0) {
            timeoutMs = Math.min(Math.max(1, Math.floor(params.timeout)), 600_000);
          } else {
            timeoutMs = resolveExecTimeoutMs(params);
          }
        }

        const waitTimeoutMs = mcpLaunchCtx?.decoupled ? 0 : userWaitTimeoutMs;
        const enteredAt = mcpLaunchCtx ? mcpLaunchCtx.mcpEnteredAt : toolEnteredAt;
        const deadline = enteredAt + waitTimeoutMs;

        const { value: start, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
          const rem = waitTimeoutMs > 0 ? Math.max(0, deadline - Date.now()) : undefined;
          const mcpWallRem = mcpLaunchCtx
            ? Math.max(0, mcpLaunchCtx.mcpEnteredAt + MCP_EXEC_WAIT_MAX_MS - Date.now())
            : undefined;
          let effectiveQueueWaitMs: number | undefined;
          if (hasMutationQueue && !isDetached) {
            const baseWait = requestedQueueWaitMs ?? 5_000;
            if (mcpLaunchCtx?.decoupled) {
              const mcpRem = mcpLaunchCtx.remainingWaitMs;
              if (mcpRem <= 0) {
                effectiveQueueWaitMs = 0;
              } else {
                const maxLaunchQueueWaitMs = Math.max(0, mcpRem - 1_000);
                if (requestedQueueWaitMs !== undefined) {
                  effectiveQueueWaitMs = Math.min(requestedQueueWaitMs, maxLaunchQueueWaitMs);
                } else if (mcpRem < 10_000) {
                  effectiveQueueWaitMs = mcpRem < 4_000
                    ? Math.max(0, mcpRem - 2_000)
                    : Math.min(5_000, Math.max(1_000, Math.floor(mcpRem * 0.5)));
                } else {
                  effectiveQueueWaitMs = baseWait;
                }
              }
            } else if (rem !== undefined) {
              effectiveQueueWaitMs = directGateway && rem < 4_000
                ? Math.min(baseWait, Math.max(0, rem - 2_000))
                : Math.min(baseWait, Math.max(1_000, Math.floor(rem * 0.5)));
            } else if (mcpWallRem !== undefined && mcpWallRem < 10_000) {
              effectiveQueueWaitMs = Math.min(baseWait, Math.max(0, mcpWallRem - 1_000));
            } else {
              effectiveQueueWaitMs = baseWait;
            }
          }
          const uncappedStartTimeoutMs = Math.max(20_000, (effectiveQueueWaitMs ?? 0) + 15_000);
          const launchBudgetForHttp = rem !== undefined
            ? rem
            : (mcpLaunchCtx?.decoupled ? mcpLaunchCtx.remainingWaitMs : undefined);
          const mcpWallHttpCapMs = mcpLaunchCtx
            ? Math.max(3_000, mcpLaunchCtx.mcpEnteredAt + 60_000 - Date.now())
            : undefined;
          let startHttpTimeoutMs = directGateway && launchBudgetForHttp !== undefined
            ? Math.min(uncappedStartTimeoutMs, Math.max((effectiveQueueWaitMs ?? 0) + 3_000, launchBudgetForHttp))
            : uncappedStartTimeoutMs;
          if (mcpWallHttpCapMs !== undefined) {
            startHttpTimeoutMs = Math.min(startHttpTimeoutMs, mcpWallHttpCapMs);
          }
          const leaseHoldBudgetMs = userWaitTimeoutMs > 0 ? userWaitTimeoutMs : DEFAULT_FIRE_AND_FORGET_LEASE_HOLD_MS;
          const queueWireOptions = hasMutationQueue
            ? {
              ...(isExclusive ? { mutationLane: "exclusive" } : isDetached ? { mutationLane: "detached" } : {}),
              ...(effectiveQueueWaitMs !== undefined ? { queueWaitMs: effectiveQueueWaitMs } : {}),
              ...(isExclusive ? { leaseHoldMs: leaseHoldBudgetMs } : {}),
            }
            : {};

          if (directGateway) {
            dispatchedMeta = commandMeta;
            const started = await callNode(cfg, "/bg/start", {
              commandId: commandMeta.commandId,
              commandSessionId: commandMeta.commandSessionId,
              streamId: commandMeta.executionStreamId,
              commandSeq: commandMeta.commandSeq,
              ...(hasCommand ? { command: trimmedCommand } : {}),
              cwd: params.cwd,
              ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
              ...launchOptions,
              ...queueWireOptions,
            }, startHttpTimeoutMs);
            bgStartResponseReceived = true;
            if (started?.error) throw new Error(String(started.error));
            if (!String(started?.bgId ?? "").trim()) throw new Error(`/bg/start on "${cfg.name}" did not return a bgId`);
            return started;
          }
          const queuedDuplicate = params.allowDuplicate === true
            ? undefined
            : watchers.bg.findDuplicate(cfg.name, commandMeta.commandSessionId, commandDisplay, params.cwd, signature, legacyCompatible);
          if (queuedDuplicate) return { __hecatosDeduplicated: true, record: queuedDuplicate };
          dispatchedMeta = commandMeta;
          const startedDetached = await watchers.bg.startDetached(cfg, commandMeta, trimmedCommand, params.cwd, timeoutMs, {
            ...launchOptions,
            ...queueWireOptions,
            httpTimeoutMs: startHttpTimeoutMs,
          });
          bgStartResponseReceived = true;
          return startedDetached;
        }, _signal, {
          priority: isDetached ? "express" : "normal",
          ...(isExclusive ? { exclusive: true } : {}),
        });
        if (start?.__hecatosDeduplicated) return duplicateBackgroundResult(start.record as BgWatcherRecord, directGateway, ctx.activeTools);
        const bgId = String(start?.bgId ?? "").trim();
        const queuedMs = typeof start?.queuedMs === "number" && start.queuedMs > 0 ? start.queuedMs : undefined;
        launchedBgId = bgId;
        if (!subagent && !directGateway) {
          watchers.bg.register(cfg, meta, { ...start, launchSignature: signature }, commandDisplay, params.cwd, false);
        }
        if (!directGateway) {
          watchers.bg.forgetPendingStart(cfg, meta.commandId);
        }
        const watcherEpoch = watchers.bg.epoch();

        if (!subagent && waitTimeoutMs <= 0) {
          if (!directGateway) {
            await commitToolStage("context_change", {
              action: "retention_hold",
              holdId: bgRetentionHoldId(cfg.name, bgId),
              active: true,
            });
            const bgRecord = watchers.bg.get(cfg.name, bgId);
            if (bgRecord) watchers.bg.schedule(bgRecord);
          }
          return formatNodeExecBackgroundedResult(cfg, meta, start, commandDisplay, waitTimeoutMs, directGateway, queuedMs, trimmedSessionId, timeoutMs === undefined, ctx.activeTools);
        }

        let polled: Awaited<ReturnType<typeof pollNodeExecBgWait>>;
        if (!subagent && !directGateway && typeof ctx.onSteer === "function") {
          const pollAbort = new AbortController();
          const onParentAbort = () => pollAbort.abort();
          if (_signal?.aborted) {
            pollAbort.abort();
          } else {
            _signal?.addEventListener("abort", onParentAbort, { once: true });
          }
          const offSteer = ctx.onSteer(() => pollAbort.abort());
          try {
            if (!pollAbort.signal.aborted && typeof ctx.hasQueuedSteer === "function") {
              try {
                if (await ctx.hasQueuedSteer()) pollAbort.abort();
              } catch {
                // Ignore transient queue read errors; continue polling until deadline or steer wake.
              }
            }
            polled = await pollNodeExecBgWait({
              cfg,
              meta,
              start,
              deadline,
              signal: pollAbort.signal,
              queuedMs,
              nodeSessionId: trimmedSessionId,
              onTerminal: (status) => {
                watchers.bg.neutralize(cfg.name, bgId, watcherEpoch, status);
              },
            });
          } finally {
            offSteer();
            _signal?.removeEventListener("abort", onParentAbort);
          }
        } else {
          polled = await pollNodeExecBgWait({
            cfg,
            meta,
            start,
            deadline,
            signal: _signal,
            queuedMs,
            nodeSessionId: trimmedSessionId,
            onTerminal: (status) => {
              if (subagent) {
                watchers.bg.clearSession(sessionId);
              } else if (!directGateway) {
                watchers.bg.neutralize(cfg.name, bgId, watcherEpoch, status);
              }
            },
          });
        }
        if (polled.completed) {
          return polled.result;
        }
        const { lastStatus } = polled;
        if (subagent) {
          await callNodeBestEffortCancel(cfg, { ...(bgId ? { jobId: bgId } : {}), commandId: meta.commandId }, 3_000).catch(() => {});
          watchers.bg.clearSession(sessionId);
          const reasonText = _signal?.aborted
            ? `[${cfg.name}] status: canceled (subagent aborted; remote job termination requested)`
            : `[${cfg.name}] status: canceled (subagent wait budget ${waitTimeoutMs}ms exhausted; remote job termination requested)`;
          return toolResult(reasonText, commandDetails(meta, {
            node: cfg.name,
            bgId,
            status: "canceled",
            canceled: true,
            backgrounded: false,
          }), true);
        }
        if (!directGateway) {
          await commitToolStage("context_change", {
            action: "retention_hold",
            holdId: bgRetentionHoldId(cfg.name, bgId),
            active: true,
          });
          const bgRecord = watchers.bg.get(cfg.name, bgId);
          if (bgRecord) watchers.bg.schedule(bgRecord);
        }
        return formatNodeExecBackgroundedResult(cfg, meta, lastStatus ?? start, commandDisplay, waitTimeoutMs, directGateway, queuedMs, trimmedSessionId, timeoutMs === undefined, ctx.activeTools);
      } catch (e) {
        const code = (e as any)?.code;
        outcomeUnknown = code === "NODE_OUTCOME_UNKNOWN";
        const isStageBarrierError = ["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes(code);
        const rootCause = e instanceof NodeOutcomeUnknownError ? e.cause : e;
        const startMayHaveDispatched =
          Boolean(launchedBgId) ||
          bgStartResponseReceived ||
          (rootCause instanceof NodeTransportError && rootCause.dispatched && rootCause.pathname === "/bg/start") ||
          (rootCause instanceof NodeHttpError && rootCause.status >= 500 && rootCause.body?.errorCode !== "bg_journal_unavailable");
        if (subagent && dispatchedMeta) {
          if (startMayHaveDispatched) {
            await callNodeBestEffortCancel(cfg, {
              ...(launchedBgId ? { jobId: launchedBgId } : {}),
              commandId: dispatchedMeta.commandId,
            }, 3_000).catch(() => {});
          }
          if (!outcomeUnknown) {
            watchers.bg.clearSession(sessionId);
          }
          if (isStageBarrierError) throw e;
          const baseDetails = {
            node: cfg.name,
            ...(launchedBgId ? { bgId: launchedBgId } : {}),
            status: "canceled",
            canceled: true,
            backgrounded: false,
          };
          return toolErrorResult(
            e,
            startMayHaveDispatched
              ? commandDetails(dispatchedMeta, baseDetails)
              : { ...baseDetails, commandId: dispatchedMeta.commandId, commandSessionId: dispatchedMeta.commandSessionId },
          );
        }
        if (isStageBarrierError) throw e;
        return toolErrorResult(e);
      } finally {
        if (subagent && !outcomeUnknown) {
          watchers.bg.clearSession(sessionId);
        }
      }
    };

    if (trimmedSessionId) {
      return enqueueSession(cfg, trimmedSessionId, runCore, _signal);
    }
    return runCore();
  };

  const node_bg: HecatosToolDefinition["execute"] = async (_toolCallId, params: any, _signal, _onUpdate, ctx) => {
    const cfg = getNode(params.node);
    if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
    const directGateway = isExplicitWaitGatewayExecution();
    const callerSessionId = String(ctx.sessionId ?? "");
    try {
      switch (params.action) {
        case "start": {
          const trimmedCommand = typeof params.command === "string" && params.command.trim().length > 0 ? params.command.trim() : undefined;
          const trimmedProgram = typeof params.program === "string" && params.program.trim().length > 0 ? params.program.trim() : undefined;
          const hasCommand = trimmedCommand !== undefined;
          const hasProgram = trimmedProgram !== undefined;
          if (hasCommand === hasProgram) return toolResult("provide exactly one of command or program for start", {}, true);
          if (params.args !== undefined && !hasProgram) return toolResult("args requires program", {}, true);
          if (hasProgram && params.shellProfile !== undefined) return toolResult("shellProfile requires command mode", {}, true);
          const health = await requireNodeCapability(cfg, "command-journal-v1");
          await requireNodeCapability(cfg, "bg-io-v1", health);
          if (hasProgram) await requireNodeCapability(cfg, "exec-argv-v1", health);
          if (params.sourceEncoding !== undefined || params.shellProfile !== undefined) await requireNodeCapability(cfg, "text-encoding-v1", health);
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          const ownerId = callerSessionId;
          const effectiveShellProfile = resolveAutoShellProfile(params.shellProfile, health, hasProgram);
          const options = {
            ...(hasProgram ? { program: trimmedProgram, args: params.args ?? [] } : {}),
            ...(params.env ? { env: params.env } : {}),
            stdin: params.stdin === true,
            retention: params.retention ?? "auto",
            ...(params.retention !== "manual" ? { ownerId } : {}),
            ...(params.sourceEncoding ? { sourceEncoding: params.sourceEncoding } : {}),
            ...(effectiveShellProfile ? { shellProfile: effectiveShellProfile } : {}),
          };
          const command = trimmedCommand ?? [trimmedProgram!, ...(params.args ?? [])].join(" ");
          const signature = bgLaunchSignature(trimmedCommand, options);
          const existingDuplicate = directGateway || params.allowDuplicate === true ? undefined : watchers.bg.findDuplicate(cfg.name, ownerId, command, params.cwd, signature);
          if (existingDuplicate) return duplicateBackgroundResult(existingDuplicate, directGateway, ctx.activeTools);
          const queueWireOptions = hasMutationQueue ? { mutationLane: "detached" } : {};
          const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
            if (directGateway) {
              const started = await callNode(cfg, "/bg/start", {
                commandId: commandMeta.commandId,
                commandSessionId: commandMeta.commandSessionId,
                streamId: commandMeta.executionStreamId,
                commandSeq: commandMeta.commandSeq,
                ...(hasCommand ? { command: trimmedCommand } : {}),
                cwd: params.cwd,
                timeout: params.timeout,
                ...options,
                ...queueWireOptions,
              });
              if (started?.error) throw new Error(String(started.error));
              if (!String(started?.bgId ?? "").trim()) throw new Error(`/bg/start on "${cfg.name}" did not return a bgId`);
              return started;
            }
            const queuedDuplicate = params.allowDuplicate === true ? undefined : watchers.bg.findDuplicate(cfg.name, commandMeta.commandSessionId, command, params.cwd, signature);
            if (queuedDuplicate) return { __hecatosDeduplicated: true, record: queuedDuplicate };
            return watchers.bg.startDetached(cfg, commandMeta, trimmedCommand, params.cwd, params.timeout, { ...options, ...queueWireOptions });
          }, _signal, { priority: "express" });
          if (r?.__hecatosDeduplicated) return duplicateBackgroundResult(r.record as BgWatcherRecord, directGateway, ctx.activeTools);
          if (!directGateway) {
            watchers.bg.register(cfg, meta, { ...r, launchSignature: signature }, command, params.cwd, false);
            watchers.bg.forgetPendingStart(cfg, meta.commandId);
            await commitToolStage("context_change", {
              action: "retention_hold",
              holdId: bgRetentionHoldId(cfg.name, String(r.bgId)),
              active: true,
            });
            const bgRecord = watchers.bg.get(cfg.name, String(r.bgId));
            if (bgRecord) watchers.bg.schedule(bgRecord);
          }
          const bgStartText = `【NODE_BG_ACCEPTED】已启动 bgId=${r.bgId}\n${backgroundNextStep(cfg.name, r.bgId, directGateway, ctx.activeTools)}`;
          return toolResult(bgStartText, commandDetails(meta, {
            node: cfg.name,
            bgId: r.bgId,
            osPid: r.osPid,
            command: r.command,
            backgrounded: true,
            accepted: true,
            retryable: false,
            watcher: directGateway ? "none" : "gateway",
            commandSessionId: meta.commandSessionId,
            stdin: options.stdin,
            retention: options.retention,
          }));
        }
        case "read": {
          if (!params.bgId) return toolResult("bgId is required for read", {}, true);
          if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
            return toolResult("limit must be a positive integer", {}, true);
          }
          let limit = params.limit ?? MODEL_RESULT_BYTES;
          let r: any;
          for (;;) {
            r = await callNode(cfg, "/bg/read", { bgId: params.bgId, ...(params.cursor ? { cursor: params.cursor } : {}), limit }, 5_000);
            const visibleBytes = modelResultBytes({ content: [{ type: "text", text: JSON.stringify(r) }] });
            if (visibleBytes <= MODEL_RESULT_BYTES) break;
            if (limit <= 1) throw new Error("BG read metadata exceeds model page budget");
            limit = Math.max(1, limit - (visibleBytes - MODEL_RESULT_BYTES));
          }
          return toolResult(JSON.stringify(r), { node: cfg.name, bgId: params.bgId, status: r.status, cursor: r.cursor, gap: r.gap, finalizing: r.finalizing });
        }
        case "write": {
          const eof = params.eof === true;
          const input = eof && params.input === undefined ? "" : params.input;
          if (!params.bgId || typeof input !== "string") {
            return toolResult("bgId and input text (or eof: true) are required for write", {}, true);
          }
          if (Buffer.byteLength(input, "utf8") > 16 * 1024) {
            return toolResult("BG input must be text of at most 16 KiB", {}, true);
          }
          if (eof) {
            await requireNodeCapability(cfg, "exec-session-stdin-v1");
          }
          const r = await writeBgInput(cfg, params.bgId, input, (path, body) => callNode(cfg, path, body, 5_000), eof);
          return toolResult(JSON.stringify(r), { node: cfg.name, bgId: params.bgId, ...r }, r.status === "failed");
        }
        case "status": {
          if (!params.bgId) return toolResult("bgId is required for status", {}, true);
          const r = await callNode(cfg, "/bg/status", { bgId: params.bgId });
          const runningMs = typeof r.runningMs === "number" && Number.isFinite(r.runningMs) && r.runningMs >= 0 ? r.runningMs : undefined;
          const osPid = typeof r.osPid === "number" && Number.isInteger(r.osPid) && r.osPid > 0 ? r.osPid : undefined;
          if (isTerminalBgStatus(r?.status) && r.finalizing !== true && r.journalPending !== true) {
            const formatted = formatTerminalExecResult(cfg.name, r, {
              bgId: String(r.bgId ?? params.bgId),
              runningMs,
              osPid,
              includeResultRef: true,
            });
            const execRes = formatted.result;
            return toolResult(formatted.text, {
              ...resultMetadata(r, cfg.name),
              node: cfg.name,
              bgId: params.bgId,
              status: r.status,
              exitCode: execRes.exitCode,
              ...(runningMs !== undefined ? { runningMs } : {}),
              ...(osPid !== undefined ? { osPid } : {}),
              outputTruncated: execRes.truncated,
              tailTruncated: execRes.tailTruncated,
              commandId: r.commandId,
              commandSessionId: r.commandSessionId,
              ...(formatted.previewIncludesRef ? { previewIncludesRef: true } : {}),
            });
          }
          const secs = runningMs !== undefined ? `${(runningMs / 1000).toFixed(1)}s` : "?s";
          const statusLabel = String(r?.status ?? "unknown").toUpperCase();
          const pidPart = osPid !== undefined ? `, pid ${osPid}` : "";
          const stateTags = `${r.finalizing === true ? " [finalizing]" : ""}${r.journalPending === true ? " [journal pending]" : ""}`;
          const text = formatCombinedStreams(typeof r.stdout === "string" ? r.stdout : "", typeof r.stderr === "string" ? r.stderr : "");
          const statusLine = `Job ${String(r.bgId ?? params.bgId).slice(0, 8)}: ${statusLabel} (${secs}${pidPart})${r.exitCode != null ? `, exit ${r.exitCode}` : ""}${stateTags}`;
          const outBytesLabel = typeof r.stdoutBytes === "number" && Number.isFinite(r.stdoutBytes) ? `${r.stdoutBytes}B` : "?B";
          const errBytesLabel = typeof r.stderrBytes === "number" && Number.isFinite(r.stderrBytes) ? `${r.stderrBytes}B` : "?B";
          const more = r.outputTruncated ? ` (buffer capped, stdout ${outBytesLabel}, stderr ${errBytesLabel})` : "";
          const nonTerminalHeader = `${statusLine}${more}`;
          const nonTerminalBody = text && text !== "(no output)" ? text : "";
          const refSuffix = typeof r.resultRef?.id === "string"
            ? `[resultRef=${JSON.stringify({ node: r.resultRef.node ?? cfg.name, id: r.resultRef.id })}]`
            : "";
          const formattedStatusText = fitUnreferencedToolText(
            nonTerminalHeader,
            nonTerminalBody,
            "... [live output trimmed to fit 32 KiB model budget]",
            refSuffix,
          );
          return toolResult(formattedStatusText, {
            ...resultMetadata(r, cfg.name),
            node: cfg.name,
            bgId: params.bgId,
            status: r.status,
            exitCode: r.exitCode,
            ...(runningMs !== undefined ? { runningMs } : {}),
            ...(osPid !== undefined ? { osPid } : {}),
            ...(r.finalizing === true ? { finalizing: true } : {}),
            ...(r.journalPending === true ? { journalPending: true } : {}),
            outputTruncated: r.outputTruncated,
            commandId: r.commandId,
            commandSessionId: r.commandSessionId,
            ...(refSuffix ? { previewIncludesRef: true } : {}),
          });
        }
        case "kill": {
          if (!params.bgId) return toolResult("bgId is required for kill", {}, true);
          const r = await callNode(cfg, "/job/cancel", { jobId: params.bgId });
          forgetBgInputState(cfg, params.bgId);
          const watcher = directGateway ? undefined : watchers.bg.get(cfg.name, params.bgId);
          const watching = watcher?.commandSessionId === callerSessionId && !watcher.notified
            && !watcher.deliverySuppressed && !watcher.trackingStopped;
          if (watching) {
            watchers.bg.wake(cfg.name, params.bgId);
          }
          return toolResult(
            `Job ${params.bgId.slice(0, 8)} cancel requested (status: ${r.status}).${watching ? " Active watcher will deliver final status." : ""}`,
            { node: cfg.name, bgId: params.bgId, status: r.status },
          );
        }
        case "cancel": {
          if (!params.bgId) return toolResult("bgId is required for cancel", {}, true);
          if (directGateway) {
            const r = await callNode(cfg, "/job/cancel", { jobId: params.bgId });
            forgetBgInputState(cfg, params.bgId);
            return toolResult(`【NODE_BG_CANCELED】已请求停止 bgId=${params.bgId.slice(0, 8)}`, {
              node: cfg.name,
              bgId: params.bgId,
              status: r.status,
              canceled: true,
            });
          }
          const existing = watchers.bg.get(cfg.name, params.bgId);
          if (!existing || existing.commandSessionId !== callerSessionId) {
            return toolResult(`Unknown background job ${params.bgId}`, { node: cfg.name, bgId: params.bgId }, true);
          }
          const record = watchers.bg.suppressDelivery(cfg.name, params.bgId);
          if (!record) return toolResult(`Unknown background job ${params.bgId}`, { node: cfg.name, bgId: params.bgId }, true);
          if (record.notified) {
            return toolResult(`Job ${params.bgId.slice(0, 8)} already delivered; cannot cancel its callback`, commandDetails({
              commandId: record.commandId,
              commandSessionId: record.commandSessionId,
              executionStreamId: record.executionStreamId,
              commandSeq: record.commandSeq,
            }, { node: cfg.name, bgId: params.bgId, canceled: false, alreadyNotified: true }));
          }
          const r = await callNode(cfg, "/job/cancel", { jobId: params.bgId });
          forgetBgInputState(cfg, params.bgId);
          await commitToolStage("context_change", {
            action: "retention_hold",
            holdId: bgRetentionHoldId(cfg.name, params.bgId),
            active: false,
          });
          record.retentionHoldReleased = true;
          watchers.bg.wake(cfg.name, params.bgId);
          return toolResult(`【NODE_BG_CANCELED】已请求停止 bgId=${params.bgId.slice(0, 8)}，不会发送最终回执`, {
            node: cfg.name,
            bgId: params.bgId,
            status: r.status,
            canceled: true,
            deliverySuppressed: true,
          });
        }
        case "list": {
          const r = await callNode(cfg, "/bg/list", {});
          const lines = (r.jobs ?? []).map((j: any) => `${j.bgId.slice(0, 8)} ${j.status.padEnd(7)} ${j.command.slice(0, 50)}`);
          return toolResult(lines.length ? `Background jobs on ${cfg.name}:\n${lines.join("\n")}` : `No background jobs on ${cfg.name}`, {
            node: cfg.name,
            count: r.jobs?.length ?? 0,
          });
        }
        default:
          return toolResult(`Unknown action "${params.action}"`, {}, true);
      }
    } catch (e) {
      const code = (e as any)?.code;
      if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes(code)) throw e;
      return toolErrorResult(e);
    }
  };

  const node_session: HecatosToolDefinition["execute"] = async (_toolCallId, params: any, _signal, _onUpdate, ctx) => {
    const cfg = getNode(params.node);
    if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
    try {
      const queueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
      const httpTimeoutMs = Math.max(60_000, (queueWaitMs ?? 5_000) + 15_000);
      switch (params.action) {
        case "start": {
          const health = await requireNodeCapability(cfg, "command-journal-v1");
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, (commandMeta) => callNode(cfg, "/session/create", {
            cwd: params.cwd,
            env: params.env,
            ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
            commandId: commandMeta.commandId,
            commandSessionId: commandMeta.commandSessionId,
            streamId: commandMeta.executionStreamId,
            commandSeq: commandMeta.commandSeq,
          }, httpTimeoutMs), _signal);
          return toolResult(`Session created: ${r.sessionId} (cwd: ${r.cwd})`, commandDetails(meta, {
            node: cfg.name,
            sessionId: r.sessionId,
            cwd: r.cwd,
            ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
          }));
        }
        case "state": {
          if (!params.sessionId) return toolResult("sessionId is required for state", {}, true);
          const r = await callNode(cfg, "/session/state", { sessionId: params.sessionId });
          return toolResult(`Session ${r.sessionId}: cwd=${r.cwd}, env=${JSON.stringify(r.env)}`, { node: cfg.name, sessionId: r.sessionId, cwd: r.cwd, env: r.env });
        }
        case "close": {
          if (!params.sessionId) return toolResult("sessionId is required for close", {}, true);
          const health = await requireNodeCapability(cfg, "command-journal-v1");
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          const { value: r, meta } = await enqueueSession(cfg, params.sessionId, () => enqueueNodeCommand(cfg, ctx, _toolCallId, (commandMeta) => callNode(cfg, "/session/close", {
            sessionId: params.sessionId,
            ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
            commandId: commandMeta.commandId,
            commandSessionId: commandMeta.commandSessionId,
            streamId: commandMeta.executionStreamId,
            commandSeq: commandMeta.commandSeq,
          }, httpTimeoutMs), _signal), _signal);
          return toolResult(`Session ${r.sessionId} closed`, commandDetails(meta, {
            node: cfg.name,
            sessionId: r.sessionId,
            ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
          }));
        }
        case "list": {
          const r = await callNode(cfg, "/session/list", {});
          const lines = (r.sessions ?? []).map((s: any) => `${s.sessionId.slice(0, 8)}… cwd=${s.cwd}`);
          return toolResult(lines.length ? `Sessions on ${cfg.name}:\n${lines.join("\n")}` : `No sessions on ${cfg.name}`, {
            node: cfg.name,
            count: r.sessions?.length ?? 0,
          });
        }
        default:
          return toolResult(`Unknown action "${params.action}"`, {}, true);
      }
    } catch (e) {
      const code = (e as any)?.code;
      if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes(code)) throw e;
      return toolErrorResult(e);
    }
  };
  return { node_exec, node_bg, node_session };
}

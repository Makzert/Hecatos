import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { withDirectGatewayContext } from "../brain/managed-runtime.ts";
import type { HecatosToolResult } from "../runtime/tool-contract.ts";
import type { NodeCommandMeta } from "./command-types.ts";
import { formatNodeExecBackgroundedResult, pollNodeExecBgWait, withMcpLaunchBudget } from "./execution.ts";
import { isJsonContentType } from "./http-json.ts";
import type { McpToggleController } from "./mcp-config.ts";
import {
  buildDirectToolContext,
  buildMcpToolList,
  DEFAULT_PROTOCOL_VERSION,
  formatMcpToolResult,
  hasNonEmptySessionId,
  headerValue,
  isPlainObject,
  isValidJsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  jsonRpcError,
  jsonRpcResult,
  MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS,
  MCP_NODE_EXEC_WAIT_DEFAULT_MS,
  MCP_NODE_EXEC_WAIT_MAX_MS,
  readRawBody,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  toMcpAdvertisedSchema,
  validateToolArguments,
} from "./mcp-protocol.ts";
import { withNodeRequestSignal } from "./node-client.ts";
import { getNode, nodeNames } from "./nodes-config.ts";
import { withNodeResultContext } from "./result-envelope.ts";
import type { GatewayServices } from "./runtime.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { UNBUDGETED_RESULT_TOOL_NAMES } from "./tools/index.ts";

const MAX_MCP_SESSIONS = 128;
export const MAX_MCP_TOOL_INFLIGHT = 128;
export const MAX_MCP_SESSION_TOOL_INFLIGHT = 16;
export const MAX_MCP_STATELESS_TOOL_INFLIGHT = 32;
const MAX_JSONRPC_BATCH_SIZE = 32;
const MCP_SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CLOSED_MCP_TOMBSTONES = 4096;
const UUID_MCP_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidMcpSessionId(value: string): boolean {
  return UUID_MCP_SESSION_ID_RE.test(value);
}

function hasOwnRpcId(msg: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
}

function extractSingleRpcId(parsed: unknown): string | number | null {
  if (!isPlainObject(parsed) || !hasOwnRpcId(parsed)) return null;
  return isValidJsonRpcId(parsed.id) ? parsed.id : null;
}

function isSingleInitializeRequest(parsed: unknown): boolean {
  return (
    isPlainObject(parsed) &&
    parsed.jsonrpc === "2.0" &&
    parsed.method === "initialize" &&
    hasOwnRpcId(parsed) &&
    isValidJsonRpcId(parsed.id)
  );
}

function isRehydratableRpcItem(item: unknown): boolean {
  if (!isPlainObject(item)) return false;
  if (item.jsonrpc !== "2.0" || typeof item.method !== "string" || !item.method) return false;
  if (item.method === "initialize") return false;
  return !hasOwnRpcId(item) || isValidJsonRpcId(item.id);
}

function canRehydrateForPayload(parsed: unknown): boolean {
  return Array.isArray(parsed) ? parsed.some(isRehydratableRpcItem) : isRehydratableRpcItem(parsed);
}

function isNonErrorRpcResponse(res: JsonRpcResponse | undefined): boolean {
  if (!res || res.error !== undefined) return false;
  if (isPlainObject(res.result) && res.result.isError === true) return false;
  return true;
}

class McpTooManySessionsError extends Error {
  constructor(readonly rpcId: string | number | null) {
    super("Too many active MCP sessions; all session slots are currently in flight");
    this.name = "McpTooManySessionsError";
  }
}

class McpTooManyToolCallsError extends Error {
  constructor(readonly rpcId: string | number | null) {
    super("Too many concurrent tool calls");
    this.name = "McpTooManyToolCallsError";
  }
}

interface McpSessionRecord {
  id: string;
  protocolVersion: string;
  createdAt: number;
  lastSeenAt: number;
  activeRequests: Set<AbortController>;
  inFlight: Set<AbortController>;
}

export interface McpGatewayHandler {
  handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void>;
  /**
   * Execute an allowlisted internal operator tool (`node_update`) using the host's
   * exact Raft fencing / direct gateway execution context without requiring `/mcp` to be toggled on.
   */
  executeInternalTool(
    toolName: "node_update",
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<HecatosToolResult>;
  activeSessionCount(): number;
  toolNames(): string[];
  closeAllSessions(): void;
}

export interface McpGatewayHandlerOptions {
  /** Optional wrapper around tools/call execution (used by cluster BrainHostServer for Raft slot fencing). */
  wrapToolCall?: (args: {
    toolName: string;
    toolCallId: string;
    rawArgs: Record<string, unknown>;
    allowLocalResources: boolean;
    signal?: AbortSignal;
    lockSignal?: AbortSignal;
    execute: (overrideSessionId?: string) => Promise<HecatosToolResult>;
  }) => Promise<HecatosToolResult>;
  /** Minimum lock wait floor in ms for node_exec cluster lock contention (default 3000). */
  lockWaitFloorMs?: number;
  /** Idle session cache TTL in ms before pruning inactive session records (default 2 hours; lazy rehydration transparently restores evicted UUID sessions). */
  sessionIdleTtlMs?: number;
  /** Optional post-body readiness/leadership check (used by BrainHostServer to close Raft step-down races during body upload). */
  ensureReady?: () => Promise<void>;
}

export function createMcpGatewayHandler(
  services: GatewayServices,
  controller: McpToggleController,
  options: McpGatewayHandlerOptions = {},
): McpGatewayHandler {
  const lockWaitFloorMs =
    typeof options.lockWaitFloorMs === "number" && Number.isFinite(options.lockWaitFloorMs) && options.lockWaitFloorMs > 0
      ? Math.floor(options.lockWaitFloorMs)
      : 3_000;
  const sessionIdleTtlMs =
    typeof options.sessionIdleTtlMs === "number" && Number.isFinite(options.sessionIdleTtlMs) && options.sessionIdleTtlMs > 0
      ? Math.floor(options.sessionIdleTtlMs)
      : MCP_SESSION_IDLE_TTL_MS;
  const sessions = new Map<string, McpSessionRecord>();
  // Best-effort process-local tombstones for explicitly closed/revoked sessions (DELETE /mcp or onDisable).
  const closedSessions = new Set<string>();
  const statelessActiveRequests = new Set<AbortController>();
  const statelessInFlight = new Set<AbortController>();
  const internalInFlight = new Set<AbortController>();
  const internalNodeLocks = new Map<string, Promise<void>>();
  let globalToolInFlight = 0;
  // Pre-build tool lookup map once for execution; tools/list rebuilds descriptions to reflect live nodes.json.
  const cachedExecTools = new Map(
    buildMcpToolList(services, controller.allowLocalResources).map((tool) => [tool.name, tool] as const),
  );

  function rememberClosedSession(canonicalSid: string): void {
    closedSessions.delete(canonicalSid);
    closedSessions.add(canonicalSid);
    while (closedSessions.size > MAX_CLOSED_MCP_TOMBSTONES) {
      const oldest = closedSessions.values().next().value;
      if (oldest === undefined) break;
      closedSessions.delete(oldest);
    }
  }

  function isSessionIdle(record: McpSessionRecord): boolean {
    return record.activeRequests.size === 0 && record.inFlight.size === 0;
  }

  function cleanupSessionState(mcpSessionId: string, record?: McpSessionRecord): void {
    if (record) {
      for (const ac of record.activeRequests) ac.abort();
      record.activeRequests.clear();
      for (const ac of record.inFlight) ac.abort();
      record.inFlight.clear();
    }
    const gatewaySessionId = `mcp:${mcpSessionId}`;
    services.commands.clearSession(gatewaySessionId);
  }

  function pruneExpiredSessions(now = Date.now()): void {
    for (const [id, record] of sessions) {
      if (isSessionIdle(record) && now - record.lastSeenAt > sessionIdleTtlMs) {
        sessions.delete(id);
        cleanupSessionState(id, record);
      }
    }
  }

  function evictOldestIdleIfNeeded(): boolean {
    pruneExpiredSessions();
    while (sessions.size >= MAX_MCP_SESSIONS) {
      let oldestId: string | undefined;
      let oldestSeen = Infinity;
      for (const [id, record] of sessions) {
        if (isSessionIdle(record) && record.lastSeenAt < oldestSeen) {
          oldestSeen = record.lastSeenAt;
          oldestId = id;
        }
      }
      if (!oldestId) {
        return false;
      }
      const record = sessions.get(oldestId);
      sessions.delete(oldestId);
      cleanupSessionState(oldestId, record);
    }
    return true;
  }

  function clearActiveSessions(clearOptions: { tombstone: boolean }): void {
    for (const ac of statelessActiveRequests) ac.abort();
    statelessActiveRequests.clear();
    for (const ac of statelessInFlight) ac.abort();
    statelessInFlight.clear();
    services.commands.clearSession("mcp:stateless");
    for (const [id, record] of sessions) {
      sessions.delete(id);
      if (clearOptions.tombstone) {
        rememberClosedSession(id);
      }
      cleanupSessionState(id, record);
    }
  }

  function closeAllSessions(): void {
    for (const ac of internalInFlight) ac.abort();
    internalInFlight.clear();
    clearActiveSessions({ tombstone: false });
  }

  async function withInternalNodeLock<T>(
    nodeKey: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Upgrade request aborted");
      }
      const prev = internalNodeLocks.get(nodeKey);
      if (!prev) break;
      await new Promise<void>((resolveWait, rejectWait) => {
        const onAbort = () => {
          rejectWait(signal.reason instanceof Error ? signal.reason : new Error("Upgrade request aborted"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        prev.finally(() => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        });
      });
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Upgrade request aborted");
    }
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    internalNodeLocks.set(nodeKey, current);
    try {
      return await fn();
    } finally {
      if (internalNodeLocks.get(nodeKey) === current) {
        internalNodeLocks.delete(nodeKey);
      }
      release();
    }
  }

  async function executeInternalTool(
    toolName: "node_update",
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<HecatosToolResult> {
    if (toolName !== "node_update") {
      return toolResult(`Tool "${String(toolName)}" is not permitted for internal operator execution`, {}, true);
    }
    if (!controller.allowLocalResources) {
      return toolResult(
        "Local host resources (node_update) are not enabled on this host.",
        { errorCode: "managed_local_resource_unsupported" },
        true,
      );
    }
    const tool = cachedExecTools.get("node_update");
    if (!tool) {
      return toolResult("node_update tool is unavailable on this host.", {}, true);
    }
    const validationError = validateToolArguments(tool, rawArgs);
    if (validationError) {
      return toolResult(validationError, { updateStatus: "not_attempted" }, true);
    }

    const opAbort = new AbortController();
    const onCallerAbort = () => opAbort.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        opAbort.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    internalInFlight.add(opAbort);
    const toolCallId = `op-${randomUUID()}`;
    const runTool = async (overrideSessionId?: string): Promise<HecatosToolResult> => {
      const ctx = buildDirectToolContext(overrideSessionId ?? "operator:nodes-upgrade");
      return await withNodeRequestSignal(opAbort.signal, () =>
        withNodeResultContext(
          () => tool.execute(toolCallId, rawArgs, opAbort.signal, undefined, ctx),
          !UNBUDGETED_RESULT_TOOL_NAMES.has(tool.name),
        ),
      );
    };

    try {
      let result: HecatosToolResult;
      if (options.wrapToolCall) {
        result = await options.wrapToolCall({
          toolName: tool.name,
          toolCallId,
          rawArgs,
          allowLocalResources: controller.allowLocalResources,
          signal: opAbort.signal,
          execute: (overrideSessionId) => runTool(overrideSessionId),
        });
      } else {
        const nodeKey = typeof rawArgs.node === "string" && rawArgs.node.trim() ? rawArgs.node.trim() : "__default__";
        result = await withInternalNodeLock(nodeKey, opAbort.signal, () =>
          withDirectGatewayContext(
            { allowLocalResources: controller.allowLocalResources, explicitWaitMode: true, bypassRaftFencing: true },
            () => runTool(),
          ),
        );
      }
      if (result.isError && opAbort.signal.aborted && !signal?.aborted && options.ensureReady) {
        await options.ensureReady();
      }
      return result;
    } catch (error) {
      if (opAbort.signal.aborted && !signal?.aborted && options.ensureReady) {
        await options.ensureReady();
      }
      throw error;
    } finally {
      internalInFlight.delete(opAbort);
      if (signal) {
        signal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  controller.bindRuntimeHooks({
    onDisable: () => clearActiveSessions({ tombstone: true }),
    getActiveSessions: () => {
      pruneExpiredSessions();
      return sessions.size;
    },
    getToolNames: () => [...cachedExecTools.keys()],
  });

  async function dispatchMessage(
    msg: unknown,
    sessionRecord: McpSessionRecord | undefined,
    assignedHeaders: Record<string, string>,
    requestAbort: AbortController,
    isBatch: boolean,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isPlainObject(msg)) {
      return jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC object");
    }
    const hasId = hasOwnRpcId(msg);
    if (hasId && !isValidJsonRpcId(msg.id)) {
      return jsonRpcError(null, -32600, "Invalid Request: id must be a string, finite number, or null");
    }
    const id: string | number | null = hasId ? (msg.id as string | number | null) : null;
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method) {
      return jsonRpcError(id, -32600, "Invalid Request: jsonrpc 2.0 and method are required");
    }

    const req = msg as unknown as JsonRpcRequest;
    const method = req.method;
    const params = req.params === undefined ? {} : req.params;

    // Notifications (no id) require no response body.
    if (!hasId) {
      return undefined;
    }

    if (!controller.isEnabled()) {
      return jsonRpcError(id, -32000, "Gateway MCP endpoint was disabled");
    }

    if (method === "initialize") {
      if (isBatch) {
        return jsonRpcError(id, -32600, "Invalid Request: initialize cannot be sent in a batch");
      }
      if (sessionRecord) {
        return jsonRpcError(id, -32600, "Invalid Request: session is already initialized");
      }
      if (!isPlainObject(params)) {
        return jsonRpcError(id, -32602, "Invalid params: expected object");
      }
      const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
      const protocolVersion =
        requestedVersion && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
      if (!controller.isEnabled()) {
        return jsonRpcError(id, -32000, "Gateway MCP endpoint was disabled");
      }
      if (!evictOldestIdleIfNeeded()) {
        throw new McpTooManySessionsError(id);
      }
      const newSessionId = randomUUID().toLowerCase();
      closedSessions.delete(newSessionId);
      const now = Date.now();
      sessions.set(newSessionId, {
        id: newSessionId,
        protocolVersion,
        createdAt: now,
        lastSeenAt: now,
        activeRequests: new Set(),
        inFlight: new Set(),
      });
      assignedHeaders["mcp-session-id"] = newSessionId;
      assignedHeaders["mcp-protocol-version"] = protocolVersion;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions:
          `Hecatos multi-machine Node gateway. Configured nodes: ${nodeNames()}. Use node_exec for commands or argv+stdin scripts (if backgrounded, wait/tail with node_wait or manage with node_bg). Call node_status to check node health. Use node_read/node_write/node_edit/node_list/node_fs/node_transfer for remote files.`,
      });
    }

    if (method === "ping") {
      return jsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      const tools = buildMcpToolList(services, controller.allowLocalResources).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: toMcpAdvertisedSchema(tool),
      }));
      return jsonRpcResult(id, { tools });
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name) {
        return jsonRpcError(id, -32602, "Invalid params: tools/call requires string name");
      }
      const toolName = params.name;
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        return jsonRpcError(id, -32602, "Invalid params: arguments must be an object");
      }
      if (Object.prototype.hasOwnProperty.call(rawArgs, "recovery")) {
        return jsonRpcError(id, -32602, "Invalid params: internal recovery parameter is not supported via MCP");
      }
      if (
        toolName === "node_status" &&
        (Object.prototype.hasOwnProperty.call(rawArgs, "operationRef") ||
          Object.prototype.hasOwnProperty.call(rawArgs, "tracking"))
      ) {
        return jsonRpcError(id, -32602, "Invalid params: internal takeover parameters are not supported via MCP");
      }

      const tool = cachedExecTools.get(toolName);
      if (!tool) {
        return jsonRpcError(id, -32602, `Unknown or disabled tool: ${toolName}`);
      }
      const validationError = validateToolArguments(tool, rawArgs);
      if (validationError) {
        return jsonRpcError(id, -32602, `Invalid arguments for ${toolName}: ${validationError}`);
      }

      const gatewaySessionId = sessionRecord ? `mcp:${sessionRecord.id}` : "mcp:stateless";
      const toolCallId = `mcp-call-${randomUUID()}`;
      const ctx = buildDirectToolContext(gatewaySessionId);
      const flightSet = sessionRecord ? sessionRecord.inFlight : statelessInFlight;
      const perScopeLimit = sessionRecord ? MAX_MCP_SESSION_TOOL_INFLIGHT : MAX_MCP_STATELESS_TOOL_INFLIGHT;
      if (globalToolInFlight >= MAX_MCP_TOOL_INFLIGHT || flightSet.size >= perScopeLimit) {
        if (isBatch) {
          return jsonRpcError(id, -32000, "Too many concurrent tool calls");
        }
        throw new McpTooManyToolCallsError(id);
      }
      globalToolInFlight++;
      flightSet.add(requestAbort);
      try {
        const mcpEnteredAt = Date.now();
        const runTool = (overrideSessionId?: string, effectiveArgs: Record<string, unknown> = rawArgs) => {
          const effectiveCtx = overrideSessionId ? buildDirectToolContext(overrideSessionId) : ctx;
          return withNodeRequestSignal(requestAbort.signal, () =>
            withNodeResultContext(async () => {
              try {
                return await tool.execute(toolCallId, effectiveArgs, requestAbort.signal, undefined, effectiveCtx);
              } catch (error) {
                return toolErrorResult(error);
              }
            }, !UNBUDGETED_RESULT_TOOL_NAMES.has(tool.name)),
          );
        };
        const hasSessionArg = hasNonEmptySessionId(rawArgs.sessionId);
        const isNodeExec = tool.name === "node_exec";
        const shouldDecoupleExecPoll = Boolean(options.wrapToolCall) && isNodeExec;
        const rawWait = rawArgs.waitTimeout ?? rawArgs.waitTimeoutMs;
        const mcpWaitMs = isNodeExec
          ? (typeof rawWait === "number" && Number.isFinite(rawWait)
            ? Math.min(Math.max(0, Math.floor(rawWait)), MCP_NODE_EXEC_WAIT_MAX_MS)
            : (rawArgs.detached === true ? 0 : MCP_NODE_EXEC_WAIT_DEFAULT_MS))
          : 0;
        const runWrappedWithLockBudget = async (
          lockWaitMs: number,
          wrapArgs: Record<string, unknown>,
          executeFn: (overrideSessionId?: string) => Promise<HecatosToolResult>,
        ): Promise<HecatosToolResult> => {
          const lockTimeoutSignal = AbortSignal.timeout(lockWaitMs);
          const lockSignal = AbortSignal.any([requestAbort.signal, lockTimeoutSignal]);
          let enteredExecute = false;
          try {
            return await options.wrapToolCall!({
              toolName: tool.name,
              toolCallId,
              rawArgs: wrapArgs,
              allowLocalResources: controller.allowLocalResources,
              signal: requestAbort.signal,
              lockSignal,
              execute: (overrideSessionId) => {
                enteredExecute = true;
                return executeFn(overrideSessionId);
              },
            });
          } catch (lockErr) {
            if (
              !enteredExecute &&
              lockTimeoutSignal.aborted &&
              !requestAbort.signal.aborted &&
              lockErr === lockTimeoutSignal.reason
            ) {
              return toolResult(
                `Node "${String(rawArgs.node ?? "")}" MCP execution lock is busy (mcp_node_lock_busy, waited ${lockWaitMs}ms); retry shortly or inspect running jobs with node_bg.`,
                { errorCode: "mcp_node_lock_busy", retryable: true, waitedMs: lockWaitMs },
                true,
              );
            }
            throw lockErr;
          }
        };
        const executeMcpCall = async (): Promise<HecatosToolResult> => {
          const elapsedMcpMs = Math.max(0, Date.now() - mcpEnteredAt);
          const remainingLockCeilingMs = Math.max(
            Math.min(lockWaitFloorMs, 1_000),
            MCP_NODE_EXEC_WAIT_MAX_MS - 5_000 - elapsedMcpMs,
          );
          if (options.wrapToolCall && shouldDecoupleExecPoll && mcpWaitMs > 0) {
            const rawExecTimeout =
              typeof rawArgs.timeout === "number" && Number.isFinite(rawArgs.timeout) && rawArgs.timeout > 0
                ? Math.floor(rawArgs.timeout)
                : undefined;
            const rawExecQueueWait =
              typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)
                ? Math.max(0, Math.floor(rawArgs.queueWaitMs))
                : undefined;
            const requestedLockBudgetMs = hasSessionArg && rawWait === undefined
              ? (rawExecTimeout !== undefined
                ? rawExecTimeout + (rawExecQueueWait ?? 5_000)
                : MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS)
              : mcpWaitMs;
            const lockWaitMs = Math.min(
              remainingLockCeilingMs,
              Math.max(lockWaitFloorMs, requestedLockBudgetMs),
            );
            const launchResult = await runWrappedWithLockBudget(lockWaitMs, rawArgs, (overrideSessionId) => {
              const remainingMs = Math.max(0, mcpEnteredAt + mcpWaitMs - Date.now());
              return withMcpLaunchBudget(
                { decoupled: true, mcpEnteredAt, remainingWaitMs: remainingMs },
                () => runTool(overrideSessionId, rawArgs),
              );
            });
            const details = (launchResult.details ?? {}) as Record<string, unknown>;
            if (
              !launchResult.isError &&
              details.backgrounded === true &&
              typeof details.bgId === "string" &&
              details.bgId.trim().length > 0
            ) {
              const deadline = mcpEnteredAt + mcpWaitMs;
              const remainingMs = deadline - Date.now();
              const targetNodeName = typeof details.node === "string" ? details.node : String(rawArgs.node ?? "");
              const cfg = getNode(targetNodeName);
              const meta: NodeCommandMeta = {
                commandId: typeof details.commandId === "string" ? details.commandId : toolCallId,
                commandSessionId: typeof details.commandSessionId === "string" ? details.commandSessionId : gatewaySessionId,
                executionStreamId: typeof details.executionStreamId === "string" ? details.executionStreamId : `node:${targetNodeName}`,
                commandSeq: typeof details.commandSeq === "number" ? details.commandSeq : 0,
              };
              const commandDisplay = typeof details.command === "string" ? details.command : "";
              const queuedMs = typeof details.queuedMs === "number" && details.queuedMs > 0 ? details.queuedMs : undefined;
              const nodeSessionId = typeof details.nodeSessionId === "string" ? details.nodeSessionId : undefined;
              const unlimitedTimeout = details.unlimitedTimeout === true;
              const startSnapshot = {
                bgId: details.bgId,
                osPid: details.osPid,
                status: details.status ?? "running",
              };
              if (cfg && remainingMs > 0 && !requestAbort.signal.aborted) {
                return await withDirectGatewayContext(
                  { allowLocalResources: controller.allowLocalResources, explicitWaitMode: true, bypassRaftFencing: true },
                  () =>
                    withNodeRequestSignal(requestAbort.signal, () =>
                      withNodeResultContext(async () => {
                        const polled = await pollNodeExecBgWait({
                          cfg,
                          meta,
                          start: startSnapshot,
                          deadline,
                          signal: requestAbort.signal,
                          queuedMs,
                          nodeSessionId,
                        });
                        if (polled.completed) return polled.result;
                        return formatNodeExecBackgroundedResult(
                          cfg,
                          meta,
                          polled.lastStatus ?? startSnapshot,
                          commandDisplay,
                          mcpWaitMs,
                          true,
                          queuedMs,
                          nodeSessionId,
                          unlimitedTimeout,
                        );
                      }, !UNBUDGETED_RESULT_TOOL_NAMES.has(tool.name)),
                    ),
                );
              }
              return cfg
                ? formatNodeExecBackgroundedResult(cfg, meta, startSnapshot, commandDisplay, mcpWaitMs, true, queuedMs, nodeSessionId, unlimitedTimeout)
                : launchResult;
            }
            return launchResult;
          }
          if (options.wrapToolCall && shouldDecoupleExecPoll) {
            const rawQueueWaitMs =
              typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)
                ? Math.max(0, Math.floor(rawArgs.queueWaitMs))
                : undefined;
            const lockWaitMs = Math.min(remainingLockCeilingMs, Math.max(lockWaitFloorMs, rawQueueWaitMs ?? 5_000));
            return await runWrappedWithLockBudget(lockWaitMs, rawArgs, (overrideSessionId) =>
              withMcpLaunchBudget(
                { decoupled: false, mcpEnteredAt, remainingWaitMs: 0 },
                () => runTool(overrideSessionId),
              ),
            );
          }
          if (options.wrapToolCall) {
            return await options.wrapToolCall({
              toolName: tool.name,
              toolCallId,
              rawArgs,
              allowLocalResources: controller.allowLocalResources,
              signal: requestAbort.signal,
              execute: (overrideSessionId) => runTool(overrideSessionId),
            });
          }
          return await withDirectGatewayContext(
            { allowLocalResources: controller.allowLocalResources, explicitWaitMode: true, bypassRaftFencing: true },
            () =>
              isNodeExec
                ? withMcpLaunchBudget(
                    {
                      decoupled: false,
                      mcpEnteredAt,
                      remainingWaitMs: Math.max(0, mcpEnteredAt + mcpWaitMs - Date.now()),
                    },
                    () => runTool(),
                  )
                : runTool(),
          );
        };
        let result: HecatosToolResult;
        try {
          const sessionLockNode =
            hasSessionArg &&
            (tool.name === "node_exec" || (tool.name === "node_session" && rawArgs.action === "close")) &&
            typeof rawArgs.node === "string"
              ? getNode(rawArgs.node)
              : undefined;
          if (sessionLockNode && typeof rawArgs.sessionId === "string") {
            const trimmedSid = rawArgs.sessionId.trim();
            const rawSessionQueueWait =
              typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)
                ? Math.max(0, Math.floor(rawArgs.queueWaitMs))
                : undefined;
            const rawExecTimeout =
              typeof rawArgs.timeout === "number" && Number.isFinite(rawArgs.timeout) && rawArgs.timeout > 0
                ? Math.floor(rawArgs.timeout)
                : undefined;
            const standaloneExecWaitMs =
              typeof rawWait === "number" && Number.isFinite(rawWait)
                ? Math.min(Math.max(0, Math.floor(rawWait)), MCP_NODE_EXEC_WAIT_MAX_MS)
                : (rawExecTimeout !== undefined
                  ? rawExecTimeout + (rawSessionQueueWait ?? 5_000)
                  : MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS);
            const sessionWaitCapMs = tool.name === "node_exec"
              ? Math.min(
                MCP_NODE_EXEC_WAIT_MAX_MS - 5_000,
                Math.max(lockWaitFloorMs, standaloneExecWaitMs, rawSessionQueueWait ?? 0),
              )
              : Math.min(MCP_NODE_EXEC_WAIT_MAX_MS - 5_000, Math.max(lockWaitFloorMs, rawSessionQueueWait ?? 5_000));
            const sessionLockTimeoutSignal = AbortSignal.timeout(sessionWaitCapMs);
            const sessionQueueSignal = AbortSignal.any([requestAbort.signal, sessionLockTimeoutSignal]);
            try {
              result = await services.commands.enqueueSession(
                sessionLockNode,
                trimmedSid,
                executeMcpCall,
                sessionQueueSignal,
              );
            } catch (sessErr) {
              if (
                sessionLockTimeoutSignal.aborted &&
                !requestAbort.signal.aborted &&
                sessErr === sessionLockTimeoutSignal.reason
              ) {
                result = toolResult(
                  `Session "${trimmedSid}" on node "${sessionLockNode.name}" is busy (session_busy, waited ${sessionWaitCapMs}ms); retry after the in-flight session command settles.`,
                  { errorCode: "session_busy", retryable: true, waitedMs: sessionWaitCapMs },
                  true,
                );
              } else {
                throw sessErr;
              }
            }
          } else {
            result = await executeMcpCall();
          }
        } catch (error) {
          result = toolErrorResult(error);
        }
        return jsonRpcResult(id, formatMcpToolResult(tool.name, result));
      } finally {
        globalToolInFlight = Math.max(0, globalToolInFlight - 1);
        flightSet.delete(requestAbort);
        if (sessionRecord) sessionRecord.lastSeenAt = Date.now();
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void> {
    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, {
        "content-type": "application/json",
        ...corsHeaders,
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    if (!controller.isEnabled()) {
      sendJson(503, {
        error: "mcp_disabled",
        message: "Gateway MCP endpoint is currently disabled. Enable it via POST /mcp/toggle or /mcp on.",
      });
      return;
    }

    const method = request.method ?? "GET";
    if (method === "GET") {
      response.writeHead(405, {
        allow: "POST, DELETE, OPTIONS",
        "content-type": "application/json",
        ...corsHeaders,
      });
      response.end(JSON.stringify({ error: "method_not_allowed", message: "Use POST for MCP JSON-RPC or DELETE to close a session." }));
      return;
    }

    if (method === "DELETE") {
      const sid = headerValue(request, "mcp-session-id");
      if (!sid) {
        sendJson(400, { error: "missing_mcp_session_id" });
        return;
      }
      if (!isValidMcpSessionId(sid)) {
        sendJson(404, { error: "mcp_session_not_found" });
        return;
      }
      const canonicalSid = sid.toLowerCase();
      const record = sessions.get(canonicalSid);
      rememberClosedSession(canonicalSid);
      if (!record) {
        sendJson(404, { error: "mcp_session_not_found" });
        return;
      }
      sessions.delete(canonicalSid);
      cleanupSessionState(canonicalSid, record);
      sendJson(200, { closed: true, sessionId: record.id });
      return;
    }

    if (method !== "POST") {
      response.writeHead(405, {
        allow: "POST, DELETE, OPTIONS",
        "content-type": "application/json",
        ...corsHeaders,
      });
      response.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    if (!isJsonContentType(request.headers["content-type"])) {
      sendJson(415, {
        error: "unsupported_media_type",
        message: "Content-Type must be application/json",
      });
      return;
    }

    pruneExpiredSessions();
    const requestAbort = new AbortController();
    let trackedSessionRecord: McpSessionRecord | undefined;
    const socket = request.socket;
    const onClose = () => {
      if (!response.writableEnded) requestAbort.abort();
    };
    response.once("close", onClose);
    request.once("aborted", onClose);
    socket?.once("close", onClose);

    try {
      if (response.destroyed || (request.destroyed && !request.complete)) {
        requestAbort.abort();
        return;
      }

      let rawText: string;
      try {
        rawText = await readRawBody(request);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(msg === "request too large" ? 413 : 400, jsonRpcError(null, -32700, msg));
        return;
      }

      if (requestAbort.signal.aborted || response.destroyed) {
        return;
      }

      if (options.ensureReady) {
        await options.ensureReady();
        if (requestAbort.signal.aborted || response.destroyed) {
          return;
        }
      }

      // Re-check after awaiting request body in case MCP was hot-toggled off mid-upload.
      if (!controller.isEnabled()) {
        sendJson(503, {
          error: "mcp_disabled",
          message: "Gateway MCP endpoint is currently disabled. Enable it via POST /mcp/toggle or /mcp on.",
        });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        sendJson(400, jsonRpcError(null, -32700, "Parse error: invalid JSON"));
        return;
      }

      const incomingSid = headerValue(request, "mcp-session-id");
      let sessionRecord: McpSessionRecord | undefined;
      if (incomingSid) {
        if (!isValidMcpSessionId(incomingSid)) {
          sendJson(404, jsonRpcError(null, -32001, "MCP session not found or expired; please re-initialize"));
          return;
        }
        const canonicalSid = incomingSid.toLowerCase();
        sessionRecord = sessions.get(canonicalSid);
        if (sessionRecord) {
          sessionRecord.lastSeenAt = Date.now();
        } else if (!isSingleInitializeRequest(parsed) && closedSessions.has(canonicalSid)) {
          sendJson(404, jsonRpcError(null, -32001, "MCP session not found or expired; please re-initialize"));
          return;
        }
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          sendJson(400, jsonRpcError(null, -32600, "Invalid Request: empty batch"));
          return;
        }
        if (parsed.length > MAX_JSONRPC_BATCH_SIZE) {
          sendJson(
            400,
            jsonRpcError(null, -32600, `Invalid Request: batch size ${parsed.length} exceeds limit of ${MAX_JSONRPC_BATCH_SIZE}`),
          );
          return;
        }
      }

      if (incomingSid && !sessionRecord && canRehydrateForPayload(parsed)) {
        if (!evictOldestIdleIfNeeded()) {
          throw new McpTooManySessionsError(extractSingleRpcId(parsed));
        }
        const requestedProto = headerValue(request, "mcp-protocol-version");
        const protocolVersion =
          requestedProto && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedProto)
            ? requestedProto
            : DEFAULT_PROTOCOL_VERSION;
        const now = Date.now();
        const canonicalSid = incomingSid.toLowerCase();
        sessionRecord = {
          id: canonicalSid,
          protocolVersion,
          createdAt: now,
          lastSeenAt: now,
          activeRequests: new Set(),
          inFlight: new Set(),
        };
        sessions.set(canonicalSid, sessionRecord);
      }

      if (sessionRecord) {
        trackedSessionRecord = sessionRecord;
        sessionRecord.activeRequests.add(requestAbort);
      } else {
        statelessActiveRequests.add(requestAbort);
      }

      const extraHeaders: Record<string, string> = {};
      if (sessionRecord) {
        extraHeaders["mcp-session-id"] = sessionRecord.id;
        extraHeaders["mcp-protocol-version"] = sessionRecord.protocolVersion;
      }

      const checkServerAbort503 = async (): Promise<boolean> => {
        if (
          !requestAbort.signal.aborted ||
          response.destroyed ||
          request.aborted ||
          (request.destroyed && !request.complete) ||
          Boolean(socket?.destroyed)
        ) {
          return false;
        }
        if (!controller.isEnabled()) {
          sendJson(503, {
            error: "mcp_disabled",
            message: "Gateway MCP endpoint is currently disabled. Enable it via POST /mcp/toggle or /mcp on.",
          });
          return true;
        }
        if (options.ensureReady) {
          await options.ensureReady();
        }
        return false;
      };

      if (Array.isArray(parsed)) {
        const responses: JsonRpcResponse[] = [];
        let abortedMidBatch = false;
        for (const item of parsed) {
          if (requestAbort.signal.aborted) {
            abortedMidBatch = true;
            break;
          }
          const res = await dispatchMessage(item, sessionRecord, extraHeaders, requestAbort, true);
          if (res !== undefined) responses.push(res);
        }
        if (abortedMidBatch || !responses.some(isNonErrorRpcResponse)) {
          if (await checkServerAbort503()) return;
        }
        if (responses.length === 0) {
          if (!response.destroyed && !response.writableEnded) {
            response.writeHead(202, { ...corsHeaders, ...extraHeaders });
            response.end();
          }
          return;
        }
        sendJson(200, responses, extraHeaders);
        return;
      }

      const res = await dispatchMessage(parsed, sessionRecord, extraHeaders, requestAbort, false);
      if (!isNonErrorRpcResponse(res)) {
        if (await checkServerAbort503()) return;
      }
      if (res === undefined) {
        if (!response.destroyed && !response.writableEnded) {
          response.writeHead(202, { ...corsHeaders, ...extraHeaders });
          response.end();
        }
        return;
      }
      sendJson(200, res, extraHeaders);
    } catch (error) {
      if (error instanceof McpTooManySessionsError || error instanceof McpTooManyToolCallsError) {
        sendJson(429, jsonRpcError(error.rpcId, -32000, error.message));
        return;
      }
      throw error;
    } finally {
      statelessActiveRequests.delete(requestAbort);
      if (trackedSessionRecord) {
        trackedSessionRecord.activeRequests.delete(requestAbort);
        if (sessions.get(trackedSessionRecord.id) === trackedSessionRecord) {
          trackedSessionRecord.lastSeenAt = Date.now();
        }
      }
      response.off("close", onClose);
      request.off("aborted", onClose);
      socket?.off("close", onClose);
    }
  }

  return {
    handleRequest,
    executeInternalTool,
    activeSessionCount: () => {
      pruneExpiredSessions();
      return sessions.size;
    },
    toolNames: () => [...cachedExecTools.keys()],
    closeAllSessions,
  };
}

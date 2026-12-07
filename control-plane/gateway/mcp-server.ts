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
  toJsonSchema,
  validateToolArguments,
} from "./mcp-protocol.ts";
import { withNodeRequestSignal } from "./node-client.ts";
import { getNode } from "./nodes-config.ts";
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
  inFlight: Set<AbortController>;
}

export interface McpGatewayHandler {
  handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<void>;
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
  const sessions = new Map<string, McpSessionRecord>();
  const statelessInFlight = new Set<AbortController>();
  let globalToolInFlight = 0;
  // Pre-build tool lookup map once for execution; tools/list rebuilds descriptions to reflect live nodes.json.
  const cachedExecTools = new Map(
    buildMcpToolList(services, controller.allowLocalResources).map((tool) => [tool.name, tool] as const),
  );

  function cleanupSessionState(mcpSessionId: string, record?: McpSessionRecord): void {
    if (record) {
      for (const ac of record.inFlight) ac.abort();
      record.inFlight.clear();
    }
    const gatewaySessionId = `mcp:${mcpSessionId}`;
    services.commands.clearSession(gatewaySessionId);
  }

  function pruneExpiredSessions(now = Date.now()): void {
    for (const [id, record] of sessions) {
      if (record.inFlight.size === 0 && now - record.lastSeenAt > MCP_SESSION_IDLE_TTL_MS) {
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
        if (record.inFlight.size === 0 && record.lastSeenAt < oldestSeen) {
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

  function closeAllSessions(): void {
    for (const ac of statelessInFlight) ac.abort();
    statelessInFlight.clear();
    services.commands.clearSession("mcp:stateless");
    for (const [id, record] of sessions) {
      sessions.delete(id);
      cleanupSessionState(id, record);
    }
  }

  controller.bindRuntimeHooks({
    onDisable: closeAllSessions,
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
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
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
      const newSessionId = randomUUID();
      const now = Date.now();
      sessions.set(newSessionId, {
        id: newSessionId,
        protocolVersion,
        createdAt: now,
        lastSeenAt: now,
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
          "Hecatos multi-machine Node gateway. Call node_status to list and check online nodes. Use node_exec for commands (if backgrounded, wait with node_wait or inspect with node_bg). Use node_read/node_write/node_edit/node_list/node_fs/node_transfer for remote files.",
      });
    }

    if (method === "ping") {
      return jsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      const tools = buildMcpToolList(services, controller.allowLocalResources).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: toJsonSchema(tool.parameters),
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
        const shouldDecoupleExecPoll =
          Boolean(options.wrapToolCall) &&
          tool.name === "node_exec" &&
          !hasNonEmptySessionId(rawArgs.sessionId);
        let mcpWaitMs = 0;
        if (shouldDecoupleExecPoll) {
          const rawWait = rawArgs.waitTimeout ?? rawArgs.waitTimeoutMs;
          mcpWaitMs =
            typeof rawWait === "number" && Number.isFinite(rawWait)
              ? Math.min(Math.max(0, Math.floor(rawWait)), MCP_NODE_EXEC_WAIT_MAX_MS)
              : MCP_NODE_EXEC_WAIT_DEFAULT_MS;
        }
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
        let result: HecatosToolResult;
        try {
          if (options.wrapToolCall && shouldDecoupleExecPoll && mcpWaitMs > 0) {
            const baseLaunchArgs: Record<string, unknown> = { ...rawArgs, waitTimeout: 0 };
            delete baseLaunchArgs.waitTimeoutMs;
            const lockWaitMs = Math.min(MCP_NODE_EXEC_WAIT_MAX_MS - 5_000, Math.max(lockWaitFloorMs, mcpWaitMs));
            const launchResult = await runWrappedWithLockBudget(lockWaitMs, baseLaunchArgs, (overrideSessionId) => {
              // Recompute launch queueWaitMs AFTER acquiring withMcpNodeLock so lock wait
              // is deducted from mcpWaitMs (P2-1), while keeping a 3s+ HTTP start floor.
              const remainingMs = Math.max(0, mcpEnteredAt + mcpWaitMs - Date.now());
              const effectiveLaunchArgs: Record<string, unknown> = { ...baseLaunchArgs };
              if (remainingMs === 0) {
                effectiveLaunchArgs.queueWaitMs = 0;
              } else {
                const maxLaunchQueueWaitMs = Math.max(0, remainingMs - 1_000);
                if (typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)) {
                  effectiveLaunchArgs.queueWaitMs = Math.min(Math.max(0, Math.floor(rawArgs.queueWaitMs)), maxLaunchQueueWaitMs);
                } else if (remainingMs < 10_000) {
                  effectiveLaunchArgs.queueWaitMs = remainingMs < 4_000
                    ? Math.max(0, remainingMs - 2_000)
                    : Math.min(5_000, Math.max(1_000, Math.floor(remainingMs * 0.5)));
                }
              }
              return withMcpLaunchBudget(remainingMs, () => runTool(overrideSessionId, effectiveLaunchArgs));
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
              const startSnapshot = {
                bgId: details.bgId,
                osPid: details.osPid,
                status: details.status ?? "running",
              };
              if (cfg && remainingMs > 0 && !requestAbort.signal.aborted) {
                result = await withDirectGatewayContext(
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
                        );
                      }, !UNBUDGETED_RESULT_TOOL_NAMES.has(tool.name)),
                    ),
                );
              } else {
                result = cfg
                  ? formatNodeExecBackgroundedResult(cfg, meta, startSnapshot, commandDisplay, mcpWaitMs, true, queuedMs)
                  : launchResult;
              }
            } else {
              result = launchResult;
            }
          } else if (options.wrapToolCall && shouldDecoupleExecPoll) {
            const rawQueueWaitMs =
              typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)
                ? Math.max(0, Math.floor(rawArgs.queueWaitMs))
                : undefined;
            const lockWaitMs = Math.min(MCP_NODE_EXEC_WAIT_MAX_MS - 5_000, Math.max(lockWaitFloorMs, rawQueueWaitMs ?? 5_000));
            result = await runWrappedWithLockBudget(lockWaitMs, rawArgs, (overrideSessionId) => runTool(overrideSessionId));
          } else if (options.wrapToolCall && tool.name === "node_exec" && hasNonEmptySessionId(rawArgs.sessionId)) {
            const isConcurrent = rawArgs.concurrent === true;
            const hasTimeout = typeof rawArgs.timeout === "number" && Number.isFinite(rawArgs.timeout) && rawArgs.timeout > 0;
            const effectiveTimeout = hasTimeout
              ? Math.min(Math.floor(rawArgs.timeout as number), MCP_NODE_EXEC_WAIT_MAX_MS)
              : (isConcurrent ? MCP_NODE_EXEC_WAIT_MAX_MS : MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS);
            const rawQueueWait =
              typeof rawArgs.queueWaitMs === "number" && Number.isFinite(rawArgs.queueWaitMs)
                ? Math.max(0, Math.floor(rawArgs.queueWaitMs))
                : (isConcurrent ? 0 : Math.min(5_000, Math.max(0, MCP_NODE_EXEC_WAIT_MAX_MS - effectiveTimeout)));
            const sessionBudgetMs = effectiveTimeout + rawQueueWait;
            const lockWaitMs = Math.min(MCP_NODE_EXEC_WAIT_MAX_MS - 5_000, Math.max(lockWaitFloorMs, sessionBudgetMs));
            result = await runWrappedWithLockBudget(lockWaitMs, rawArgs, (overrideSessionId) => runTool(overrideSessionId));
          } else if (options.wrapToolCall) {
            result = await options.wrapToolCall({
              toolName: tool.name,
              toolCallId,
              rawArgs,
              allowLocalResources: controller.allowLocalResources,
              signal: requestAbort.signal,
              execute: (overrideSessionId) => runTool(overrideSessionId),
            });
          } else {
            result = await withDirectGatewayContext(
              { allowLocalResources: controller.allowLocalResources, explicitWaitMode: true, bypassRaftFencing: true },
              () => runTool(),
            );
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
      const record = sessions.get(sid);
      if (!record) {
        sendJson(404, { error: "mcp_session_not_found" });
        return;
      }
      sessions.delete(sid);
      cleanupSessionState(sid, record);
      sendJson(200, { closed: true, sessionId: sid });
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
        sessionRecord = sessions.get(incomingSid);
        if (!sessionRecord) {
          sendJson(404, jsonRpcError(null, -32001, "MCP session not found or expired; please re-initialize"));
          return;
        }
        sessionRecord.lastSeenAt = Date.now();
      }

      const extraHeaders: Record<string, string> = {};
      if (sessionRecord) {
        extraHeaders["mcp-session-id"] = sessionRecord.id;
        extraHeaders["mcp-protocol-version"] = sessionRecord.protocolVersion;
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
        const responses: JsonRpcResponse[] = [];
        for (const item of parsed) {
          if (requestAbort.signal.aborted) break;
          const res = await dispatchMessage(item, sessionRecord, extraHeaders, requestAbort, true);
          if (res !== undefined) responses.push(res);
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
      response.off("close", onClose);
      request.off("aborted", onClose);
      socket?.off("close", onClose);
    }
  }

  return {
    handleRequest,
    activeSessionCount: () => {
      pruneExpiredSessions();
      return sessions.size;
    },
    toolNames: () => [...cachedExecTools.keys()],
    closeAllSessions,
  };
}

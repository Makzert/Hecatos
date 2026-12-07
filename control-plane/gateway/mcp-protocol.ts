import type { IncomingMessage } from "node:http";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createHecatosToolContext, type HecatosToolContext, type HecatosToolDefinition, type HecatosToolResult } from "../runtime/tool-contract.ts";
import { isJsonContentType } from "./http-json.ts";
import { createNodeWaitTool, NODE_WAIT_DEFAULT_MS } from "./mcp-wait-tool.ts";
import type { GatewayServices } from "./runtime.ts";
import { buildRawGatewayTools, LOCAL_RESOURCE_TOOL_NAMES } from "./tools/index.ts";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const SERVER_INFO = { name: "hecatos-gateway", version: "0.2.0" };
export const MCP_NODE_EXEC_WAIT_DEFAULT_MS = 25_000;
export const MCP_NODE_EXEC_WAIT_MAX_MS = 55_000;
export const MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS = 50_000;
const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Tools that belong exclusively to Hecatos's managed BrainSession or Web preview UI. */
const MCP_EXCLUDED_TOOLS = new Set(["session_wait", "node_image", "node_video"]);

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpCallToolResult {
  content: McpToolContentBlock[];
  isError: boolean;
}

export { isJsonContentType };

export function hasNonEmptySessionId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function adaptToolForMcp(tool: HecatosToolDefinition): HecatosToolDefinition {
  if (tool.name === "node_exec") {
    const { allowDuplicate: _omittedAllowDuplicate, ...baseProps } = ((tool.parameters as any)?.properties ?? {}) as Record<string, any>;
    const adaptedParams = Type.Object({
      ...baseProps,
      timeout: Type.Optional(Type.Number({
        description: `Optional command timeout in ms (default 120000, clamped to 120000..600000 for non-session commands). When sessionId is set over MCP, total wait (timeout + queueWaitMs when non-concurrent) is capped at ${MCP_NODE_EXEC_WAIT_MAX_MS}ms (default timeout ${MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS}ms + 5000ms queueWaitMs); use node_bg for longer commands.`,
      })),
      waitTimeout: Type.Optional(Type.Number({
        minimum: 0,
        maximum: MCP_NODE_EXEC_WAIT_MAX_MS,
        description: `Synchronous wait budget in ms before returning a background handle (MCP default ${MCP_NODE_EXEC_WAIT_DEFAULT_MS}, max ${MCP_NODE_EXEC_WAIT_MAX_MS}). 0 = start directly in background; continue waiting with node_wait.`,
      })),
      waitTimeoutMs: Type.Optional(Type.Number({
        minimum: 0,
        maximum: MCP_NODE_EXEC_WAIT_MAX_MS,
        description: `Alias of waitTimeout (MCP default ${MCP_NODE_EXEC_WAIT_MAX_MS}, max ${MCP_NODE_EXEC_WAIT_MAX_MS}).`,
      })),
    });
    return {
      ...tool,
      description:
        `Run a shell command on a remote node. Starts the command once, waits synchronously up to waitTimeout (default ${MCP_NODE_EXEC_WAIT_DEFAULT_MS}ms, max ${MCP_NODE_EXEC_WAIT_MAX_MS}ms), and returns a background handle (bgId) if still running; continue waiting with node_wait or inspect with node_bg. Background acceptance is success, not a retryable error.`,
      parameters: adaptedParams,
      execute(toolCallId, params: any, signal, onUpdate, ctx) {
        if (hasNonEmptySessionId(params?.sessionId)) {
          const isConcurrent = params.concurrent === true;
          const hasTimeout = typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0;
          const effectiveTimeout = hasTimeout
            ? Math.min(Math.floor(params.timeout), MCP_NODE_EXEC_WAIT_MAX_MS)
            : (isConcurrent ? MCP_NODE_EXEC_WAIT_MAX_MS : MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS);
          const nextParams: Record<string, unknown> = { ...params, timeout: effectiveTimeout };
          if (!isConcurrent && params.queueWaitMs === undefined && effectiveTimeout > MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS) {
            nextParams.queueWaitMs = Math.max(0, MCP_NODE_EXEC_WAIT_MAX_MS - effectiveTimeout);
          }
          return tool.execute(toolCallId, nextParams, signal, onUpdate, ctx);
        }
        const hasExplicitWait = params?.waitTimeout !== undefined || params?.waitTimeoutMs !== undefined;
        const effectiveParams = !hasExplicitWait
          ? { ...params, waitTimeout: MCP_NODE_EXEC_WAIT_DEFAULT_MS }
          : params;
        return tool.execute(toolCallId, effectiveParams, signal, onUpdate, ctx);
      },
    };
  }
  if (tool.name === "node_bg") {
    const { allowDuplicate: _omittedAllowDuplicate, ...baseProps } = ((tool.parameters as any)?.properties ?? {}) as Record<string, any>;
    return {
      ...tool,
      description:
        "Start and inspect a background process, or keep stdin open for a persistent shell/program and use write/read on the same bgId. Background jobs run until they exit, hit an explicit timeout, or are stopped with action=kill or action=cancel (over MCP, cancel is equivalent to kill).",
      parameters: Type.Object({
        ...baseProps,
      }),
    };
  }
  if (tool.name === "node_status") {
    // Strip internal Raft takeover parameters (operationRef/tracking) from MCP schema,
    // while exposing optional single-node inspection.
    return {
      ...tool,
      parameters: Type.Object({
        node: Type.Optional(Type.String({ description: "Optional single node name to inspect without probing all nodes" })),
      }, { additionalProperties: false }),
    };
  }
  if (tool.name === "node_image_model") {
    return {
      ...tool,
      description: "Read an image from a remote node and return it as an inline MCP image attachment.",
    };
  }
  if (tool.name === "node_video_model") {
    return {
      ...tool,
      description: "Inspect a remote video file and return its metadata (path, size, mimeType).",
    };
  }
  return tool;
}

export function buildMcpToolList(services: GatewayServices, allowLocalResources: boolean): HecatosToolDefinition[] {
  const rawTools = buildRawGatewayTools(services);
  const filtered: HecatosToolDefinition[] = [];
  for (const tool of rawTools) {
    if (MCP_EXCLUDED_TOOLS.has(tool.name)) continue;
    if (!allowLocalResources && LOCAL_RESOURCE_TOOL_NAMES.has(tool.name)) continue;
    filtered.push(adaptToolForMcp(tool));
    if (tool.name === "node_exec") {
      filtered.push(createNodeWaitTool());
    }
  }
  return filtered;
}

export function toJsonSchema(schema: unknown): Record<string, unknown> {
  const plain = JSON.parse(JSON.stringify(schema ?? { type: "object", properties: {} })) as Record<string, unknown>;
  // Flatten top-level object unions (e.g. node_read file-mode | resultRef-mode) into a single
  // MCP-compatible object schema because major MCP clients reject top-level anyOf/oneOf.
  const branches = Array.isArray(plain.anyOf)
    ? plain.anyOf
    : Array.isArray(plain.oneOf)
      ? plain.oneOf
      : undefined;
  if (branches && branches.length > 0 && branches.every((b) => isPlainObject(b) && b.type === "object")) {
    const mergedProps: Record<string, unknown> = {};
    for (const branch of branches as Array<Record<string, unknown>>) {
      const props = isPlainObject(branch.properties) ? branch.properties : {};
      for (const [key, val] of Object.entries(props)) {
        if (!(key in mergedProps)) {
          mergedProps[key] = val;
        }
      }
    }
    return {
      type: "object",
      properties: mergedProps,
    };
  }
  if (!plain.type) plain.type = "object";
  if (plain.type === "object" && !plain.properties) plain.properties = {};
  return plain;
}

export function validateToolArguments(tool: HecatosToolDefinition, args: Record<string, unknown>): string | undefined {
  if (!tool.parameters) return undefined;
  if (!Value.Check(tool.parameters as any, args)) {
    const errors: string[] = [];
    for (const err of Value.Errors(tool.parameters as any, args)) {
      const rawPath = (err as { instancePath?: string; path?: string }).instancePath ?? (err as { path?: string }).path ?? "";
      const loc = rawPath ? `${rawPath}: ` : "";
      errors.push(`${loc}${err.message}`);
      if (errors.length >= 4) break;
    }
    return errors.length > 0 ? errors.join("; ") : "arguments failed schema validation";
  }
  if (tool.name === "node_exec") {
    const hasCommand = typeof args.command === "string" && args.command.trim().length > 0;
    const hasProgram = typeof args.program === "string" && args.program.trim().length > 0;
    if (hasCommand === hasProgram) {
      return "provide exactly one of command or program";
    }
    if (args.args !== undefined && !hasProgram) {
      return "args requires program";
    }
    if (hasProgram && args.shellProfile !== undefined) {
      return "shellProfile requires command mode; argv mode bypasses the shell";
    }
    if (args.sessionId !== undefined && !hasNonEmptySessionId(args.sessionId)) {
      return "sessionId must be a non-empty string";
    }
    if (hasProgram && hasNonEmptySessionId(args.sessionId)) {
      return "program/args are not supported with sessionId; use command mode or node_bg";
    }
    if (hasNonEmptySessionId(args.sessionId)) {
      if (args.waitTimeout !== undefined || args.waitTimeoutMs !== undefined) {
        return "waitTimeout/waitTimeoutMs is not supported with sessionId; use node_bg for a detached session command";
      }
      if (args.env !== undefined || args.sourceEncoding !== undefined || args.shellProfile !== undefined) {
        return "env/sourceEncoding/shellProfile are not supported with sessionId; use node_bg for a configured process";
      }
      const isConcurrent = args.concurrent === true;
      const hasTimeout = typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0;
      const effectiveTimeout = hasTimeout
        ? Math.floor(args.timeout as number)
        : (isConcurrent ? MCP_NODE_EXEC_WAIT_MAX_MS : MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS);
      if (effectiveTimeout > MCP_NODE_EXEC_WAIT_MAX_MS) {
        return `timeout with sessionId over MCP must be <= ${MCP_NODE_EXEC_WAIT_MAX_MS}ms; use node_bg for longer commands`;
      }
      if (!isConcurrent && typeof args.queueWaitMs === "number" && Number.isFinite(args.queueWaitMs)) {
        const effectiveQueueWait = Math.max(0, Math.floor(args.queueWaitMs));
        if (effectiveTimeout + effectiveQueueWait > MCP_NODE_EXEC_WAIT_MAX_MS) {
          return `timeout (${effectiveTimeout}ms) + queueWaitMs (${effectiveQueueWait}ms) with sessionId over MCP must be <= ${MCP_NODE_EXEC_WAIT_MAX_MS}ms; lower timeout/queueWaitMs or set concurrent: true`;
        }
      }
    }
  }
  return undefined;
}

export function formatMcpToolResult(toolName: string, result: HecatosToolResult): McpCallToolResult {
  const blocks: McpToolContentBlock[] = [];
  for (const part of result.content ?? []) {
    if (part.type === "text" && typeof part.text === "string") {
      let text = part.text;
      if ((toolName === "node_exec" || toolName === "node_bg") && result.details?.backgrounded && result.details?.bgId) {
        const node = String(result.details.node ?? "");
        const bgId = String(result.details.bgId ?? "");
        text = text.replace(
          /调用 session_wait\([^)]*\)/g,
          () => `调用 node_wait({ node: ${JSON.stringify(node)}, bgId: ${JSON.stringify(bgId)}, timeoutMs: ${NODE_WAIT_DEFAULT_MS} })`,
        );
        text = text.replace(
          /调用 session_wait 等待(回执|结果)/g,
          (_match, suffix: string) =>
            `调用 node_wait({ node: ${JSON.stringify(node)}, bgId: ${JSON.stringify(bgId)}, timeoutMs: ${NODE_WAIT_DEFAULT_MS} }) 等待${suffix}`,
        );
      }
      blocks.push({ type: "text", text });
    } else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return {
    content: blocks,
    isError: Boolean(result.isError),
  };
}

export function buildDirectToolContext(sessionId: string): HecatosToolContext {
  return createHecatosToolContext({
    sessionId,
    getBranch: () => [],
    hasUI: false,
    confirm: async () => true,
  });
}

export function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function isValidJsonRpcId(value: unknown): value is string | number | null {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function headerValue(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name.toLowerCase()];
  if (typeof raw === "string") return raw.trim() || undefined;
  if (Array.isArray(raw) && raw.length > 0) return raw[0]?.trim() || undefined;
  return undefined;
}

export async function readRawBody(request: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    size += buf.length;
    if (size > MCP_MAX_BODY_BYTES) throw new Error("request too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

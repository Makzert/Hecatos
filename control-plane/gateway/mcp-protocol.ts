import type { IncomingMessage } from "node:http";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createHecatosToolContext, type HecatosToolContext, type HecatosToolDefinition, type HecatosToolResult } from "../runtime/tool-contract.ts";
import { MAX_ONE_SHOT_STDIN_BYTES } from "./execution.ts";
import { MCP_EXEC_WAIT_DEFAULT_MS, MCP_EXEC_WAIT_MAX_MS } from "./execution-policy.ts";
import { isJsonContentType } from "./http-json.ts";
import { createNodeWaitTool, NODE_WAIT_DEFAULT_MS } from "./mcp-wait-tool.ts";
import { nodeNames } from "./nodes-config.ts";
import { MODEL_RESULT_BYTES } from "./result-envelope.ts";
import type { GatewayServices } from "./runtime.ts";
import { buildRawGatewayTools, LOCAL_RESOURCE_TOOL_NAMES } from "./tools/index.ts";
import { validateNodeReadArguments } from "./tools/files.ts";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const SERVER_INFO = { name: "hecatos-gateway", version: "0.2.0" };
export const MCP_NODE_EXEC_WAIT_DEFAULT_MS = MCP_EXEC_WAIT_DEFAULT_MS;
export const MCP_NODE_EXEC_WAIT_MAX_MS = MCP_EXEC_WAIT_MAX_MS;
export const MCP_NODE_EXEC_SESSION_DEFAULT_TIMEOUT_MS = 50_000;
const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;
const VALID_SHELL_PROFILES = new Set(["cmd", "powershell", "pwsh"]);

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

const MCP_NODE_EXEC_ADVERTISED_SCHEMA = Type.Object({
  node: Type.String({ description: "Target node name" }),
  command: Type.Optional(Type.String({ description: "Shell command (mutually exclusive with program)" })),
  program: Type.Optional(Type.String({ description: "Executable for argv mode without shell" })),
  args: Type.Optional(Type.Array(Type.String(), { description: "Arguments for program" })),
  stdin: Type.Optional(Type.String({ description: "Stdin text up to 256 KiB (EOF unless keepStdin=true)" })),
  keepStdin: Type.Optional(Type.Boolean({ description: "Keep stdin open for node_bg write" })),
  cwd: Type.Optional(Type.String({ description: "Working dir (absolute, or relative to sessionId)" })),
  env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Environment overrides" })),
  sessionId: Type.Optional(Type.String({ minLength: 1, description: "Session id from node_session" })),
  shellProfile: Type.Optional(StringEnum(["cmd", "powershell", "pwsh"] as const, { description: "Windows shell" })),
  timeout: Type.Optional(Type.Number({ description: "Lifetime ms (default 120000, max 600000; 0=unlimited)" })),
  detached: Type.Optional(Type.Boolean({ description: "Long-lived bg job with no timeout (implies timeout=0, waitTimeout=0)" })),
  waitTimeout: Type.Optional(Type.Number({
    minimum: 0,
    maximum: MCP_NODE_EXEC_WAIT_MAX_MS,
    description: `Sync wait ms before bgId (default ${MCP_NODE_EXEC_WAIT_DEFAULT_MS}, max ${MCP_NODE_EXEC_WAIT_MAX_MS}; 0=immediate)`,
  })),
  exclusive: Type.Optional(Type.Boolean({ description: "Node-wide exclusive lock (default false)" })),
});

const MCP_NODE_BG_ADVERTISED_SCHEMA = Type.Object({
  action: StringEnum(["status", "read", "write", "kill", "list"] as const, {
    description: "kill requests termination. Use node_wait or status to verify the job reached a terminal state.",
  }),
  node: Type.String({ description: "Target node name" }),
  bgId: Type.Optional(Type.String({ description: "Background job id (required for status/read/write/kill)" })),
  input: Type.Optional(Type.String({ description: "Text for action=write (up to 16 KiB; optional when eof=true)" })),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin (send EOF) after writing input in action=write" })),
  cursor: Type.Optional(Type.Object({ stdout: Type.Integer({ minimum: 0 }), stderr: Type.Integer({ minimum: 0 }) })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES, description: `Max read bytes (default ${MODEL_RESULT_BYTES})` })),
});

const MCP_NODE_SESSION_ADVERTISED_SCHEMA = Type.Object({
  action: StringEnum(["start", "state", "close", "list"] as const),
  node: Type.String({ description: "Target node name" }),
  sessionId: Type.Optional(Type.String({ description: "Session id (required for state/close)" })),
  cwd: Type.Optional(Type.String({ description: "Initial working directory for start" })),
  env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Persistent environment variables for start" })),
});

export function adaptToolForMcp(tool: HecatosToolDefinition): HecatosToolDefinition {
  if (tool.name === "node_exec") {
    const { allowDuplicate: _omittedAllowDuplicate, ...baseProps } = ((tool.parameters as any)?.properties ?? {}) as Record<string, any>;
    // Runtime validation schema retains legacy aliases (waitTimeoutMs, concurrent, queueWaitMs, sourceEncoding)
    // while tools/list advertises the clean MCP_NODE_EXEC_ADVERTISED_SCHEMA.
    const runtimeParams = Type.Object({
      ...baseProps,
      waitTimeout: Type.Optional(Type.Number({
        minimum: 0,
        maximum: MCP_NODE_EXEC_WAIT_MAX_MS,
      })),
      waitTimeoutMs: Type.Optional(Type.Number({
        minimum: 0,
        maximum: MCP_NODE_EXEC_WAIT_MAX_MS,
      })),
    });
    return {
      ...tool,
      description:
        `Run a command or program on a remote node. Waits up to waitTimeout (default ${MCP_NODE_EXEC_WAIT_DEFAULT_MS}ms, max ${MCP_NODE_EXEC_WAIT_MAX_MS}ms) and returns bgId if still running; follow up with node_wait/node_bg. Use detached:true or timeout:0 for long-lived jobs; prefer argv ({program,args,stdin}) on Windows.`,
      parameters: runtimeParams,
      mcpInputSchema: MCP_NODE_EXEC_ADVERTISED_SCHEMA,
      execute(toolCallId, params: any, signal, onUpdate, ctx) {
        return tool.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    };
  }
  if (tool.name === "node_bg") {
    const { allowDuplicate: _omittedAllowDuplicate, ...baseProps } = ((tool.parameters as any)?.properties ?? {}) as Record<string, any>;
    return {
      ...tool,
      description:
        "Inspect, read/write interactive stdin (including eof=true), or kill background jobs on a remote node. Launch new jobs with node_exec.",
      parameters: Type.Object({
        ...baseProps,
      }),
      mcpInputSchema: MCP_NODE_BG_ADVERTISED_SCHEMA,
    };
  }
  if (tool.name === "node_session") {
    return {
      ...tool,
      mcpInputSchema: MCP_NODE_SESSION_ADVERTISED_SCHEMA,
    };
  }
  if (tool.name === "node_status") {
    return {
      ...tool,
      description: `Check online status, OS/arch, and queue state of configured nodes (${nodeNames()}).`,
      parameters: Type.Object({
        node: Type.Optional(Type.String({ description: "Optional single node name to inspect" })),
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

/**
 * Produce the concise schema advertised in MCP `tools/list`:
 * runs `toJsonSchema` union-flattening first, then omits internal `queueWaitMs`
 * and strips repeated `. Available: ...` node enumerations across all tools.
 */
export function toMcpAdvertisedSchema(tool: HecatosToolDefinition): Record<string, unknown> {
  const flat = toJsonSchema(tool.mcpInputSchema ?? tool.parameters);
  if (isPlainObject(flat.properties)) {
    delete flat.properties.queueWaitMs;
    for (const key of ["node", "sourceNode", "targetNode"]) {
      const prop = flat.properties[key];
      if (isPlainObject(prop) && typeof prop.description === "string") {
        prop.description = prop.description.replace(/\.?\s*Available:\s*.*$/s, "").trim();
      }
    }
  }
  return flat;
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
    if (args.shellProfile !== undefined) {
      if (typeof args.shellProfile !== "string" || !VALID_SHELL_PROFILES.has(args.shellProfile)) {
        return "shellProfile must be one of cmd, powershell, or pwsh";
      }
      if (hasProgram) {
        return "shellProfile requires command mode; argv mode bypasses the shell";
      }
    }
    if (args.sessionId !== undefined && !hasNonEmptySessionId(args.sessionId)) {
      return "sessionId must be a non-empty string";
    }
    if (args.stdin !== undefined) {
      if (typeof args.stdin !== "string") {
        return "stdin must be a string";
      }
      if (Buffer.byteLength(args.stdin, "utf8") > MAX_ONE_SHOT_STDIN_BYTES) {
        return `stdin exceeds ${MAX_ONE_SHOT_STDIN_BYTES} bytes (256 KiB)`;
      }
    }
    if (args.keepStdin !== undefined && typeof args.keepStdin !== "boolean") {
      return "keepStdin must be a boolean";
    }
    if (args.detached !== undefined && typeof args.detached !== "boolean") {
      return "detached must be a boolean";
    }
    if (args.exclusive === true && args.concurrent === true) {
      return "exclusive and concurrent cannot both be true";
    }
    if (args.detached === true) {
      if (hasNonEmptySessionId(args.sessionId)) {
        return "detached:true cannot be combined with sessionId; pass cwd and env directly";
      }
      if (args.exclusive === true || args.concurrent === false) {
        return "detached:true cannot be combined with exclusive:true (or concurrent:false)";
      }
      if (args.timeout !== undefined && args.timeout !== 0) {
        return "detached:true cannot be combined with a positive timeout; omit timeout (or pass 0) for unlimited lifetime";
      }
    }
  }
  if (tool.name === "node_bg" && args.action === "write") {
    if (typeof args.bgId !== "string" || args.bgId.trim().length === 0) {
      return "bgId is required for write";
    }
    const eof = args.eof === true;
    if (args.input === undefined && !eof) {
      return "input text (or eof: true) is required for write";
    }
    if (args.input !== undefined) {
      if (typeof args.input !== "string") {
        return "input must be a string";
      }
      if (Buffer.byteLength(args.input, "utf8") > 16 * 1024) {
        return "input exceeds 16 KiB limit";
      }
    }
  }
  if (tool.name === "node_read") {
    return validateNodeReadArguments(args);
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

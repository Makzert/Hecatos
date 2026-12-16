import { sessionIsRecovering } from "../brain/managed-runtime.ts";
import { isWholeFileImageRead } from "../gateway/media.ts";
import type { NodeConfig } from "../gateway/node-types.ts";
import { getNode } from "../gateway/nodes-config.ts";
import { isSubagentCandidateTool, type SubagentMode } from "./types.ts";

function isPlainObject(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unwrapEntryMessage(entryOrMessage: unknown): Record<string, any> | undefined {
  if (!entryOrMessage || typeof entryOrMessage !== "object") return undefined;
  const obj = entryOrMessage as Record<string, any>;
  if (obj.type === "message" && obj.message && typeof obj.message === "object") {
    return obj.message as Record<string, any>;
  }
  if (typeof obj.role === "string") {
    return obj;
  }
  return undefined;
}

function isPureRecoveryToolCallPart(part: any): boolean {
  if (!part || typeof part !== "object" || part.type !== "toolCall") return false;
  if (part.name === "node_recover") return true;
  const args = part.arguments;
  if (!isPlainObject(args)) return false;
  if (Object.hasOwn(args, "recovery")) return true;
  if (part.name === "node_status" && Object.hasOwn(args, "operationRef")) return true;
  return false;
}

/**
 * Pure stateless turn counter: counts assistant messages that contain at least one non-recovery toolCall block.
 * Recovery observation/control turns do not consume the subagent's business maxTurns budget.
 * Accepts either AgentMessage[] or SessionEntry[] (from sessionManager.getBranch()).
 */
export function countUsedToolTurns(items: readonly unknown[]): number {
  let count = 0;
  for (const item of items) {
    const msg = unwrapEntryMessage(item);
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (
      msg.content.some(
        (part: any) => part && typeof part === "object" && part.type === "toolCall" && !isPureRecoveryToolCallPart(part),
      )
    ) {
      count++;
    }
  }
  return count;
}

export function countTotalAssistantToolTurns(items: readonly unknown[]): number {
  let count = 0;
  for (const item of items) {
    const msg = unwrapEntryMessage(item);
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    if (msg.content.some((part: any) => part && typeof part === "object" && part.type === "toolCall")) {
      count++;
    }
  }
  return count;
}

export function countExecutedToolTurns(items: readonly unknown[], maxTurns?: number): number {
  const used = countUsedToolTurns(items);
  return maxTurns !== undefined ? Math.min(used, maxTurns) : used;
}

/**
 * Reverse-scan messages to extract the last assistant message with non-whitespace text,
 * skipping empty aborted blocks (e.g. content: [{ type: "text", text: "" }]) or pure toolCall turns.
 */
export function extractSubagentOutput(items: readonly unknown[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const msg = unwrapEntryMessage(items[i]);
    if (!msg || msg.role !== "assistant") continue;
    if (typeof msg.content === "string") {
      if (msg.content.trim().length > 0) return msg.content.trim();
      continue;
    }
    if (Array.isArray(msg.content)) {
      const textParts = msg.content
        .filter((part: any) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text as string);
      const joined = textParts.join("\n").trim();
      if (joined.length > 0) return joined;
    }
  }
  return "";
}

export interface SubagentGateOptions {
  sessionId: string;
  mode: SubagentMode;
  allowedNodes?: readonly string[];
  effectiveTools: readonly string[];
  maxTurns: number;
  deadlineAt: number;
  getNodeConfig?: (name: string) => NodeConfig | undefined;
}

export type SubagentGateHandler = (
  event: { toolCallId?: string; toolName: string; input: any },
  ctx: { sessionId: string; getBranch(): readonly any[]; model?: any },
) => Promise<{ block: true; reason: string; terminate?: boolean } | undefined>;

/**
 * Pure fail-closed tool gate handler for subagent sessions.
 * Runs BEFORE tool_call stage commit so any blocked call leaves zero Raft writes.
 */
export function createSubagentGateHandler(options: SubagentGateOptions): SubagentGateHandler {
  const effectiveTools = new Set<string>(options.effectiveTools);
  const allowedNodes = options.allowedNodes ? new Set<string>(options.allowedNodes) : undefined;
  const resolveNodeCfg = options.getNodeConfig ?? getNode;

  const checkAllowedNode = (nodeName: unknown, fieldLabel = "node"): string | undefined => {
    if (typeof nodeName !== "string" || !nodeName.trim()) {
      return `Missing required "${fieldLabel}" parameter.`;
    }
    if (allowedNodes && !allowedNodes.has(nodeName)) {
      return `Node "${nodeName}" (${fieldLabel}) is outside this subagent's allowed nodes [${[...allowedNodes].join(", ")}].`;
    }
    return undefined;
  };

  const checkNoApproval = (nodeName: string): string | undefined => {
    const cfg = resolveNodeCfg(nodeName);
    if (!cfg) return `Unknown node "${nodeName}".`;
    if (cfg.approval === true) {
      return `Node "${nodeName}" has approval=true and cannot be mutated by a non-interactive subagent.`;
    }
    return undefined;
  };

  return async (event, ctx) => {
    const sessionId = options.sessionId || String(ctx.sessionId ?? "");
    if (event.input !== undefined && !isPlainObject(event.input)) {
      return { block: true, reason: "Tool input must be a plain JSON object." };
    }
    const input: Record<string, any> = event.input ?? {};
      const recovering = sessionIsRecovering(sessionId);

      // 1. Recovery parameter & recovery observation handling (top priority)
      if (recovering) {
        const totalToolTurns = countTotalAssistantToolTurns(ctx.getBranch());
        if (totalToolTurns >= options.maxTurns + 8) {
          return { block: true, terminate: true, reason: "Recovery turn safety ceiling reached." };
        }
        if (event.toolName === "node_recover") {
          const keys = Object.keys(input);
          if (
            keys.length !== 2 ||
            keys.some((k) => k !== "operationRef" && k !== "action") ||
            typeof input.operationRef !== "string" ||
            input.operationRef.trim().length === 0 ||
            !["retry", "adopt", "cancel"].includes(input.action)
          ) {
            return { block: true, reason: "invalid recovery parameters" };
          }
          return undefined;
        }
        if (Object.hasOwn(input, "recovery")) {
          const rec = input.recovery;
          if (
            Object.keys(input).length !== 1 ||
            !isSubagentCandidateTool(event.toolName) ||
            !effectiveTools.has(event.toolName) ||
            event.toolName === "node_status" ||
            !isPlainObject(rec) ||
            Object.keys(rec).some((k) => k !== "operationRef" && k !== "action") ||
            typeof rec.operationRef !== "string" ||
            rec.operationRef.trim().length === 0 ||
            !["retry", "adopt", "cancel"].includes(rec.action)
          ) {
            return { block: true, reason: "invalid recovery parameters" };
          }
          return undefined;
        }
        if (event.toolName === "node_status" && Object.hasOwn(input, "operationRef")) {
          if (
            !effectiveTools.has("node_status") ||
            Object.keys(input).length !== 1 ||
            typeof input.operationRef !== "string" ||
            input.operationRef.trim().length === 0
          ) {
            return { block: true, reason: "invalid recovery observation parameters" };
          }
          return undefined;
        }
        const action = String(input.action ?? "");
        const observingInRecovery =
          ["node_status", "node_read", "node_list"].includes(event.toolName) ||
          (event.toolName === "node_fs" && action === "stat") ||
          (event.toolName === "node_bg" && ["status", "list", "read"].includes(action)) ||
          (event.toolName === "node_session" && ["state", "list"].includes(action));
        if (!observingInRecovery) {
          return {
            block: true,
            reason: "Session is recovering an unverified operation: observe or resolve the original operation before new mutations.",
          };
        }
      } else {
        // 2. Stateless turn horizon (evaluated before field validation so batch calls always agree on terminate)
        const usedToolTurns = countUsedToolTurns(ctx.getBranch());
        if (usedToolTurns >= options.maxTurns + 2) {
          return { block: true, terminate: true, reason: "Hard turn ceiling reached." };
        }
        if (usedToolTurns === options.maxTurns + 1) {
          return {
            block: true,
            reason: "Tool budget exhausted. Write your final text summary now without calling tools.",
          };
        }
        if (event.toolName === "node_recover") {
          return { block: true, reason: "node_recover is only valid when recovering an unverified operation" };
        }
        if (Object.hasOwn(input, "recovery")) {
          return { block: true, reason: "recovery action is only valid when recovering an unverified operation" };
        }
        if (event.toolName === "node_status" && Object.hasOwn(input, "operationRef")) {
          return {
            block: true,
            reason: "node_status({ operationRef }) is only valid when recovering an unverified operation",
          };
        }
      }

      // 3. Candidate & effective tool allowlist
      if (!isSubagentCandidateTool(event.toolName) || !effectiveTools.has(event.toolName)) {
        return { block: true, reason: `Tool "${event.toolName}" is not permitted in this subagent.` };
      }

      // 4. Deadline guard
      const remainingMs = Math.floor(options.deadlineAt - Date.now());
      if (remainingMs <= 0 && !recovering) {
        return { block: true, reason: "Subagent time budget has expired." };
      }

      // 5. Tool-specific action, node, approval, media, and budget rules
      switch (event.toolName) {
        case "node_status": {
          if (input.tracking !== undefined) {
            return { block: true, reason: "node_status tracking control is forbidden in subagents." };
          }
          if (input.node !== undefined) {
            const err = checkAllowedNode(input.node, "node");
            if (err) return { block: true, reason: err };
          } else if (allowedNodes && input.operationRef === undefined) {
            return {
              block: true,
              reason: `node_status without node is not permitted when allowedNodes is restricted; specify node (${[...allowedNodes].join(", ")}).`,
            };
          }
          return undefined;
        }

        case "node_read": {
          const hasNode = input.node !== undefined;
          const hasResultRef = input.resultRef !== undefined;
          if (hasNode && hasResultRef) {
            return { block: true, reason: "node_read cannot specify both node and resultRef." };
          }
          if (hasResultRef && input.path !== undefined) {
            return { block: true, reason: "node_read cannot specify both path and resultRef." };
          }
          const targetNode = hasResultRef ? input.resultRef?.node : input.node;
          if (typeof targetNode !== "string" || !targetNode.trim()) {
            return { block: true, reason: "node_read requires either node or resultRef.node." };
          }
          const err = checkAllowedNode(targetNode, hasResultRef ? "resultRef.node" : "node");
          if (err) return { block: true, reason: err };

          if (isWholeFileImageRead(input)) {
            const modelSupportsImage = Array.isArray(ctx.model?.input) && ctx.model.input.includes("image");
            if (!effectiveTools.has("node_image_model") || !modelSupportsImage) {
              return {
                block: true,
                reason:
                  "Whole-file image reads via node_read require node_image_model to be enabled and an image-capable model.",
              };
            }
          }
          return undefined;
        }

        case "node_image_model": {
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const modelSupportsImage = Array.isArray(ctx.model?.input) && ctx.model.input.includes("image");
          if (!modelSupportsImage) {
            return { block: true, reason: "node_image_model requires an image-capable model." };
          }
          return undefined;
        }

        case "node_list":
        case "node_video_model": {
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          return undefined;
        }

        case "node_fs": {
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const action = String(input.action ?? "");
          if (options.mode === "readonly") {
            if (action !== "stat") {
              return { block: true, reason: 'mode="readonly" subagents only allow node_fs action="stat".' };
            }
            return undefined;
          }
          if (!["stat", "rm", "mv", "cp"].includes(action)) {
            return { block: true, reason: `Unsupported node_fs action "${action}".` };
          }
          if (action !== "stat") {
            const appErr = checkNoApproval(input.node);
            if (appErr) return { block: true, reason: appErr };
          }
          return undefined;
        }

        case "node_bg": {
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const action = String(input.action ?? "");
          if (!["status", "list", "read"].includes(action)) {
            return {
              block: true,
              reason: `Subagents forbid node_bg action="${action}"; only status, list, and read are allowed.`,
            };
          }
          return undefined;
        }

        case "node_session": {
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const action = String(input.action ?? "");
          if (!["state", "list"].includes(action)) {
            return {
              block: true,
              reason: `Subagents forbid node_session action="${action}"; only state and list are allowed.`,
            };
          }
          return undefined;
        }

        case "node_exec": {
          if (options.mode !== "act") {
            return { block: true, reason: 'node_exec is forbidden in mode="readonly" subagents.' };
          }
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const appErr = checkNoApproval(input.node);
          if (appErr) return { block: true, reason: appErr };
          if (input.sessionId !== undefined) {
            return { block: true, reason: "node_exec with sessionId is forbidden in subagents." };
          }
          if (input.detached === true) {
            return { block: true, reason: "node_exec detached:true (persistent background process) is forbidden in subagents." };
          }
          if (input.detached !== undefined && typeof input.detached !== "boolean") {
            return { block: true, reason: "node_exec detached must be a boolean." };
          }
          if (input.keepStdin === true) {
            return { block: true, reason: "node_exec keepStdin:true (background stdin pipe) is forbidden in subagents." };
          }
          if (input.keepStdin !== undefined && typeof input.keepStdin !== "boolean") {
            return { block: true, reason: "node_exec keepStdin must be a boolean." };
          }
          if (input.stdin !== undefined) {
            if (typeof input.stdin !== "string") {
              return { block: true, reason: "node_exec stdin must be a string." };
            }
            if (Buffer.byteLength(input.stdin, "utf8") > 262_144) {
              return { block: true, reason: "node_exec stdin exceeds 256 KiB limit." };
            }
          }
          if (input.exclusive === true && input.concurrent === true) {
            return { block: true, reason: "node_exec exclusive and concurrent cannot both be true." };
          }
          if (input.shellProfile !== undefined) {
            if (
              typeof input.shellProfile !== "string" ||
              (input.shellProfile !== "cmd" && input.shellProfile !== "powershell" && input.shellProfile !== "pwsh")
            ) {
              return { block: true, reason: "node_exec shellProfile must be one of cmd, powershell, or pwsh." };
            }
            const hasProgramArg = typeof input.program === "string" && input.program.trim().length > 0;
            if (hasProgramArg) {
              return { block: true, reason: "node_exec shellProfile requires command mode; argv mode bypasses the shell." };
            }
          }
          if (
            input.timeout !== undefined &&
            (typeof input.timeout !== "number" || !Number.isFinite(input.timeout) || input.timeout < 1)
          ) {
            return { block: true, reason: "node_exec timeout must be a finite number >= 1ms in subagents." };
          }
          if (
            input.waitTimeout !== undefined &&
            (typeof input.waitTimeout !== "number" || !Number.isFinite(input.waitTimeout) || input.waitTimeout < 1)
          ) {
            return { block: true, reason: "node_exec waitTimeout<1 (backgrounding) is forbidden in subagents." };
          }
          if (
            input.waitTimeoutMs !== undefined &&
            (typeof input.waitTimeoutMs !== "number" || !Number.isFinite(input.waitTimeoutMs) || input.waitTimeoutMs < 1)
          ) {
            return { block: true, reason: "node_exec waitTimeoutMs<1 (backgrounding) is forbidden in subagents." };
          }
          const budget = Math.max(1, remainingMs);
          if (input.timeout !== undefined) {
            input.timeout = Math.max(1, Math.min(Math.floor(input.timeout), budget));
          } else {
            input.timeout = budget;
          }
          if (input.waitTimeout !== undefined) {
            input.waitTimeout = Math.max(1, Math.min(Math.floor(input.waitTimeout), budget));
          }
          if (input.waitTimeoutMs !== undefined) {
            input.waitTimeoutMs = Math.max(1, Math.min(Math.floor(input.waitTimeoutMs), budget));
          }
          return undefined;
        }

        case "node_write":
        case "node_edit": {
          if (options.mode !== "act") {
            return { block: true, reason: `${event.toolName} is forbidden in mode="readonly" subagents.` };
          }
          const err = checkAllowedNode(input.node);
          if (err) return { block: true, reason: err };
          const appErr = checkNoApproval(input.node);
          if (appErr) return { block: true, reason: appErr };
          return undefined;
        }

        case "node_transfer": {
          if (options.mode !== "act") {
            return { block: true, reason: 'node_transfer is forbidden in mode="readonly" subagents.' };
          }
          const srcErr = checkAllowedNode(input.sourceNode, "sourceNode");
          if (srcErr) return { block: true, reason: srcErr };
          const dstErr = checkAllowedNode(input.targetNode, "targetNode");
          if (dstErr) return { block: true, reason: dstErr };
          const srcAppErr = checkNoApproval(input.sourceNode);
          if (srcAppErr) return { block: true, reason: srcAppErr };
          const dstAppErr = checkNoApproval(input.targetNode);
          if (dstAppErr) return { block: true, reason: dstAppErr };
          return undefined;
        }

        default:
          return { block: true, reason: `Tool "${event.toolName}" is not permitted in subagents.` };
      }
  };
}

export interface SubagentTurnOptions {
  sessionId: string;
  maxTurns: number;
}

export function createSubagentTurnTransform(options: SubagentTurnOptions): (messages: any[], sessionId?: string) => any[] {
  return (messages, fallbackSessionId) => {
    const sessionId = options.sessionId || fallbackSessionId || "";
    if (sessionIsRecovering(sessionId)) return messages;
    if (countUsedToolTurns(messages) < options.maxTurns) return messages;
    const notice = {
      role: "user" as const,
      content: [
        {
          type: "text" as const,
          text: `[Subagent Budget Notice] Tool call budget (${options.maxTurns}/${options.maxTurns}) is exhausted. Do NOT call any tools; synthesize your final concise report now based on the evidence already gathered.`,
        },
      ],
      timestamp: Date.now(),
    };
    return [...messages, notice];
  };
}

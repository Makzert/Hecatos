import { createHash, randomBytes } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";

export const MAX_TASKS_PER_CALL = 4;
export const MAX_ACTIVE_SUBAGENTS = 4;
export const MAX_TASK_PROMPT_BYTES = 16_384;
export const SUBAGENT_TIMEOUT_MIN_MS = 5_000;
export const SUBAGENT_TIMEOUT_MAX_MS = 900_000;
export const SUBAGENT_TIMEOUT_DEFAULT_MS = 180_000;
export const SUBAGENT_MAX_TURNS_MIN = 1;
export const SUBAGENT_MAX_TURNS_MAX = 24;
export const SUBAGENT_MAX_TURNS_DEFAULT = 12;
export const SUBAGENT_ITEM_OUTPUT_MAX_BYTES = 4_096;
export const SUBAGENT_BATCH_OUTPUT_MAX_BYTES = 12_288;
export const SUBAGENT_DETAILS_MAX_BYTES = 4_096;

export type SubagentMode = "readonly" | "act";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export const SUBAGENT_THINKING_LEVELS: readonly SubagentThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export const SUBAGENT_CANDIDATE_TOOLS = [
  "node_status",
  "node_read",
  "node_list",
  "node_image_model",
  "node_video_model",
  "node_fs",
  "node_bg",
  "node_session",
  "node_exec",
  "node_write",
  "node_edit",
  "node_transfer",
] as const;

export type SubagentCandidateTool = (typeof SUBAGENT_CANDIDATE_TOOLS)[number];

export const SUBAGENT_READONLY_TOOLS: readonly SubagentCandidateTool[] = [
  "node_status",
  "node_read",
  "node_list",
  "node_image_model",
  "node_video_model",
  "node_fs",
  "node_bg",
  "node_session",
];

export const SUBAGENT_ACT_TOOLS: readonly SubagentCandidateTool[] = SUBAGENT_CANDIDATE_TOOLS;

const candidateToolSet = new Set<string>(SUBAGENT_CANDIDATE_TOOLS);

export function isSubagentCandidateTool(name: string): name is SubagentCandidateTool {
  return candidateToolSet.has(name);
}

export function modeAllowedTools(mode: SubagentMode): readonly SubagentCandidateTool[] {
  return mode === "act" ? SUBAGENT_ACT_TOOLS : SUBAGENT_READONLY_TOOLS;
}

const SUBAGENT_SESSION_ID_RE = /^subagent-[0-9a-f]{32}$/;

export function isSubagentSessionId(id: string): boolean {
  return typeof id === "string" && SUBAGENT_SESSION_ID_RE.test(id);
}

export function isInternalSessionId(id: string): boolean {
  return typeof id === "string" && (id.startsWith("runtime:") || id.startsWith("mcp:") || isSubagentSessionId(id));
}

export function deterministicSubagentSessionId(
  parentSessionId: string,
  parentCallInstanceId: string,
  index: number,
): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([parentSessionId, parentCallInstanceId, index]))
    .digest("hex")
    .slice(0, 32);
  return `subagent-${hex}`;
}

export function randomSubagentSessionId(): string {
  return `subagent-${randomBytes(16).toString("hex")}`;
}

export interface SubagentModelSpec {
  provider: string;
  id: string;
}

export interface SubagentTaskInput {
  /** Optional short label (1..64 chars) used in progress and report headers */
  name?: string;
  /** Concrete delegated task description (non-empty after trim, UTF-8 <= 16_384 bytes) */
  task: string;
  /** Permission mode; defaults to batch mode or "readonly" */
  mode?: SubagentMode;
  /** Allowed target node names; required and non-empty when mode="act" */
  nodes?: string[];
  /** Optional narrowed subset of tools (must be within parent active tools and mode allowlist) */
  tools?: string[];
  /** Optional model override ("provider/id" or { provider, id }); inherits parent model if omitted */
  model?: string | SubagentModelSpec;
  /** Optional thinking level override; inherits parent if omitted (clamped to "off" if !model.reasoning) */
  thinkingLevel?: SubagentThinkingLevel;
  /** Single task timeout in ms (5_000..900_000, default 180_000) */
  timeoutMs?: number;
  /** Max tool-call turns (1..24, default 12; allows up to 1 extra tool-free synthesis turn) */
  maxTurns?: number;
}

export interface SubagentParams {
  task?: string;
  tasks?: Array<string | SubagentTaskInput>;
  mode?: SubagentMode;
  nodes?: string[];
  tools?: string[];
  model?: string | SubagentModelSpec;
  thinkingLevel?: SubagentThinkingLevel;
  timeoutMs?: number;
  maxTurns?: number;
  allowSharedActNodes?: boolean;
}

export type SubagentTerminalStatus =
  | "succeeded"
  | "failed"
  | "timed_out"
  | "canceled"
  | "unknown_outcome"
  | "interrupted";

export interface ValidatedSubagentTask {
  index: number;
  name: string;
  task: string;
  mode: SubagentMode;
  allowedNodes?: string[];
  effectiveTools: string[];
  model: Model<any>;
  thinkingLevel: SubagentThinkingLevel;
  timeoutMs: number;
  maxTurns: number;
}

export interface SubagentUnresolvedOperationSummary {
  operationRef: string;
  node: string;
  pathname: string;
  toolName?: string;
}

export interface SubagentTaskOutcome {
  index: number;
  name: string;
  sessionId: string;
  status: SubagentTerminalStatus;
  mode: SubagentMode;
  nodes: string[];
  model: string;
  thinkingLevel: SubagentThinkingLevel;
  durationMs: number;
  turnsUsed: number;
  output: string;
  error?: string;
  unresolvedOperations?: SubagentUnresolvedOperationSummary[];
}

export interface ManagedSubagentConfigMeta {
  parentSessionId: string;
  parentCallInstanceId: string;
  parentToolCallId: string;
  index: number;
  name: string;
  mode: SubagentMode;
  allowedNodes?: string[];
  effectiveTools: string[];
  maxTurns: number;
  deadlineAt: number;
  createdAt: number;
  state: "running" | "retired" | "unresolved";
  closing?: boolean;
  terminalStatus?: SubagentTerminalStatus;
  summary?: string;
  completedAt?: number;
  turnsUsed?: number;
  durationMs?: number;
  unresolvedOperations?: SubagentUnresolvedOperationSummary[];
}

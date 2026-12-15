import type { Model } from "@earendil-works/pi-ai";
import { isManagedBrain } from "../brain/managed-runtime.ts";
import { assertRecoveryActionAllowedForSession } from "../brain/recovery-actions.ts";
import type { NodeConfig } from "../gateway/node-types.ts";
import { loadConfig } from "../gateway/nodes-config.ts";
import { assembleHecatosSystemPrompt } from "../hecatos-context.ts";
import {
  isSubagentCandidateTool,
  MAX_TASK_PROMPT_BYTES,
  MAX_TASKS_PER_CALL,
  modeAllowedTools,
  SUBAGENT_MAX_TURNS_DEFAULT,
  SUBAGENT_MAX_TURNS_MAX,
  SUBAGENT_MAX_TURNS_MIN,
  SUBAGENT_THINKING_LEVELS,
  SUBAGENT_TIMEOUT_DEFAULT_MS,
  SUBAGENT_TIMEOUT_MAX_MS,
  SUBAGENT_TIMEOUT_MIN_MS,
  type SubagentMode,
  type SubagentModelSpec,
  type SubagentParams,
  type SubagentTaskInput,
  type SubagentThinkingLevel,
  type ValidatedSubagentTask,
} from "./types.ts";

export {
  countExecutedToolTurns,
  countTotalAssistantToolTurns,
  countUsedToolTurns,
  createSubagentGateHandler,
  createSubagentTurnTransform,
  extractSubagentOutput,
  type SubagentGateHandler,
  type SubagentGateOptions,
  type SubagentTurnOptions,
} from "./gate.ts";

export interface ValidateSubagentBatchOptions {
  parentSessionId: string;
  parentModel: Model<any> | undefined;
  parentThinkingLevel: string | undefined;
  parentActiveTools: readonly string[];
  resolveModel: (provider: string, id: string) => Model<any> | undefined;
  configuredNodes?: readonly NodeConfig[];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeThinkingLevel(raw: unknown): SubagentThinkingLevel | undefined {
  if (raw === undefined) return undefined;
  if (raw === "max") return "xhigh";
  if (typeof raw === "string" && (SUBAGENT_THINKING_LEVELS as readonly string[]).includes(raw)) {
    return raw as SubagentThinkingLevel;
  }
  return undefined;
}

function parseModelSpec(spec: string | SubagentModelSpec): SubagentModelSpec {
  if (typeof spec === "string") {
    const trimmed = spec.trim();
    const slash = trimmed.indexOf("/");
    if (slash <= 0 || slash >= trimmed.length - 1) {
      throw new Error(`Invalid subagent model "${spec}"; expected "provider/id" or { provider, id }`);
    }
    return {
      provider: trimmed.slice(0, slash).trim(),
      id: trimmed.slice(slash + 1).trim(),
    };
  }
  if (spec && typeof spec === "object" && typeof spec.provider === "string" && typeof spec.id === "string") {
    const provider = spec.provider.trim();
    const id = spec.id.trim();
    if (!provider || !id) {
      throw new Error("Subagent model { provider, id } must have non-empty provider and id");
    }
    return { provider, id };
  }
  throw new Error("Invalid subagent model specification");
}

/**
 * Fail-fast static batch admission validation before any session, semaphore, or Raft side effect.
 */
export function validateSubagentBatch(
  params: SubagentParams,
  options: ValidateSubagentBatchOptions,
): ValidatedSubagentTask[] {
  assertRecoveryActionAllowedForSession(options.parentSessionId, "execute");

  if (!isPlainObject(params)) {
    throw new Error("Subagent parameters must be a plain object");
  }

  const hasSingle = params.task !== undefined;
  const hasMulti = params.tasks !== undefined;
  if (hasSingle === hasMulti) {
    throw new Error("Provide exactly one of 'task' or 'tasks'");
  }

  const rawList: Array<string | SubagentTaskInput> = hasSingle ? [params.task!] : params.tasks!;
  if (!Array.isArray(rawList) || rawList.length < 1 || rawList.length > MAX_TASKS_PER_CALL) {
    throw new Error(`Subagent tasks count must be between 1 and ${MAX_TASKS_PER_CALL}`);
  }

  const configuredNodes = options.configuredNodes ?? loadConfig().nodes;
  const knownNodes = new Map<string, NodeConfig>();
  for (const node of configuredNodes) {
    knownNodes.set(node.name, node);
  }

  const parentRemoteTools = new Set<string>(options.parentActiveTools.filter(isSubagentCandidateTool));
  const validated: ValidatedSubagentTask[] = [];
  const seenActNodes = new Map<string, number>();

  for (let index = 0; index < rawList.length; index++) {
    const rawItem = rawList[index];
    const item: SubagentTaskInput = typeof rawItem === "string"
      ? { task: rawItem }
      : (rawItem as SubagentTaskInput);

    if (!isPlainObject(item)) {
      throw new Error(`Task #${index + 1} must be a string or plain task object`);
    }

    let name = `subagent-${index + 1}`;
    if (item.name !== undefined) {
      if (typeof item.name !== "string") {
        throw new Error(`Task #${index + 1} name must be a string`);
      }
      const trimmedName = item.name.trim();
      if (trimmedName.length < 1 || trimmedName.length > 64) {
        throw new Error(`Task #${index + 1} name must be 1..64 characters`);
      }
      name = trimmedName;
    }

    if (typeof item.task !== "string" || item.task.trim().length === 0) {
      throw new Error(`Task #${index + 1} (${name}) prompt must be non-empty text`);
    }
    if (Buffer.byteLength(item.task, "utf8") > MAX_TASK_PROMPT_BYTES) {
      throw new Error(`Task #${index + 1} (${name}) prompt exceeds ${MAX_TASK_PROMPT_BYTES} UTF-8 bytes`);
    }

    const modeRaw = item.mode ?? params.mode ?? "readonly";
    if (modeRaw !== "readonly" && modeRaw !== "act") {
      throw new Error(`Task #${index + 1} (${name}) has invalid mode "${String(modeRaw)}"; expected "readonly" or "act"`);
    }
    const mode: SubagentMode = modeRaw;

    const rawTimeout = item.timeoutMs !== undefined ? item.timeoutMs : params.timeoutMs !== undefined ? params.timeoutMs : SUBAGENT_TIMEOUT_DEFAULT_MS;
    if (
      typeof rawTimeout !== "number" ||
      !Number.isFinite(rawTimeout) ||
      rawTimeout < SUBAGENT_TIMEOUT_MIN_MS ||
      rawTimeout > SUBAGENT_TIMEOUT_MAX_MS
    ) {
      throw new Error(
        `Task #${index + 1} (${name}) timeoutMs must be a number between ${SUBAGENT_TIMEOUT_MIN_MS} and ${SUBAGENT_TIMEOUT_MAX_MS}`,
      );
    }
    const timeoutMs = Math.floor(rawTimeout);

    const rawMaxTurns = item.maxTurns !== undefined ? item.maxTurns : params.maxTurns !== undefined ? params.maxTurns : SUBAGENT_MAX_TURNS_DEFAULT;
    if (
      typeof rawMaxTurns !== "number" ||
      !Number.isInteger(rawMaxTurns) ||
      rawMaxTurns < SUBAGENT_MAX_TURNS_MIN ||
      rawMaxTurns > SUBAGENT_MAX_TURNS_MAX
    ) {
      throw new Error(
        `Task #${index + 1} (${name}) maxTurns must be an integer number between ${SUBAGENT_MAX_TURNS_MIN} and ${SUBAGENT_MAX_TURNS_MAX}`,
      );
    }
    const maxTurns = rawMaxTurns;

    const rawNodes = item.nodes ?? params.nodes;
    let allowedNodes: string[] | undefined;
    if (rawNodes !== undefined) {
      if (!Array.isArray(rawNodes)) {
        throw new Error(`Task #${index + 1} (${name}) nodes must be an array of node names`);
      }
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const n of rawNodes) {
        if (typeof n !== "string" || !n.trim()) {
          throw new Error(`Task #${index + 1} (${name}) nodes contains an invalid empty node name`);
        }
        const trimmed = n.trim();
        if (!knownNodes.has(trimmed)) {
          throw new Error(`Task #${index + 1} (${name}) references unknown node "${trimmed}"`);
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          deduped.push(trimmed);
        }
      }
      if (deduped.length === 0) {
        throw new Error(`Task #${index + 1} (${name}) nodes list cannot be empty when specified`);
      }
      allowedNodes = deduped;
    }

    if (mode === "act") {
      if (!allowedNodes || allowedNodes.length === 0) {
        throw new Error(`Task #${index + 1} (${name}) uses mode="act" and requires an explicit non-empty nodes allowlist`);
      }
      if (params.allowSharedActNodes === false) {
        for (const nodeName of allowedNodes) {
          const priorIdx = seenActNodes.get(nodeName);
          if (priorIdx !== undefined) {
            throw new Error(
              `Conflicting mode="act" node "${nodeName}" between task #${priorIdx + 1} and task #${index + 1}; disjoint nodes were enforced via allowSharedActNodes: false`,
            );
          }
          seenActNodes.set(nodeName, index);
        }
      }
    }

    const modelSpecRaw = item.model ?? params.model;
    let selectedModel: Model<any> | undefined;
    if (modelSpecRaw === undefined) {
      selectedModel = options.parentModel;
      if (!selectedModel) {
        throw new Error(`Task #${index + 1} (${name}) has no model: parent session has no active model and none was specified`);
      }
    } else {
      const spec = parseModelSpec(modelSpecRaw);
      selectedModel = options.resolveModel(spec.provider, spec.id);
      if (!selectedModel) {
        throw new Error(`Task #${index + 1} (${name}) requested unavailable model "${spec.provider}/${spec.id}"`);
      }
    }

    const explicitThinking = item.thinkingLevel ?? params.thinkingLevel;
    let thinkingLevel: SubagentThinkingLevel;
    if (explicitThinking !== undefined) {
      if (!(SUBAGENT_THINKING_LEVELS as readonly string[]).includes(explicitThinking)) {
        throw new Error(`Task #${index + 1} (${name}) has invalid thinkingLevel "${String(explicitThinking)}"`);
      }
      thinkingLevel = explicitThinking;
    } else {
      thinkingLevel = normalizeThinkingLevel(options.parentThinkingLevel) ?? "medium";
    }
    if (!selectedModel.reasoning) {
      thinkingLevel = "off";
    }

    const modeAllowSet = new Set<string>(modeAllowedTools(mode));
    const rawTools = item.tools ?? params.tools;
    let effectiveTools: string[];
    if (rawTools !== undefined) {
      if (!Array.isArray(rawTools)) {
        throw new Error(`Task #${index + 1} (${name}) tools must be an array of tool names`);
      }
      const dedupedTools: string[] = [];
      const seenTools = new Set<string>();
      for (const toolName of rawTools) {
        if (typeof toolName !== "string" || !isSubagentCandidateTool(toolName)) {
          throw new Error(`Task #${index + 1} (${name}) requested disallowed or unknown subagent tool "${String(toolName)}"`);
        }
        if (!modeAllowSet.has(toolName)) {
          throw new Error(`Task #${index + 1} (${name}) requested tool "${toolName}" which is forbidden in mode="${mode}"`);
        }
        if (!parentRemoteTools.has(toolName)) {
          throw new Error(`Task #${index + 1} (${name}) requested tool "${toolName}" which is not active in the parent session`);
        }
        if (!seenTools.has(toolName)) {
          seenTools.add(toolName);
          dedupedTools.push(toolName);
        }
      }
      if (dedupedTools.length === 0) {
        throw new Error(`Task #${index + 1} (${name}) effective tool set cannot be empty`);
      }
      effectiveTools = dedupedTools;
    } else {
      effectiveTools = [...parentRemoteTools].filter((t) => modeAllowSet.has(t));
      if (effectiveTools.length === 0) {
        throw new Error(
          `Task #${index + 1} (${name}) has zero usable remote node tools active in parent session for mode="${mode}"`,
        );
      }
    }

    if (mode === "act") {
      if (isManagedBrain() && !parentRemoteTools.has("node_status")) {
        throw new Error(
          `Task #${index + 1} (${name}) uses mode="act" in Managed Brain, which requires "node_status" to be active in the parent session for recovery observation`,
        );
      }
      if (parentRemoteTools.has("node_status") && !effectiveTools.includes("node_status")) {
        effectiveTools.push("node_status");
      }
    }

    validated.push({
      index,
      name,
      task: item.task,
      mode,
      allowedNodes,
      effectiveTools,
      model: selectedModel,
      thinkingLevel,
      timeoutMs,
      maxTurns,
    });
  }

  return validated;
}

export function buildSubagentSystemPrompt(task: {
  name: string;
  mode: SubagentMode;
  allowedNodes?: readonly string[];
  effectiveTools?: readonly string[];
  maxTurns: number;
  timeoutMs: number;
}): string {
  const scopeLine = task.allowedNodes?.length
    ? `Allowed target nodes: ${task.allowedNodes.join(", ")}. Never access any other node.`
    : "Allowed target nodes: all configured nodes (read-only).";
  const roleLine = task.mode === "act"
    ? "Role: Bounded execution subagent (mode=act). Execute only the delegated single-task operations synchronously, verify results, and never launch long-lived daemons or detached background jobs."
    : "Role: Read-only investigation/review subagent (mode=readonly). Gather concrete evidence without mutating any remote machine.";
  return assembleHecatosSystemPrompt({
    basePrompt: [
      `You are Hecatos Subagent "${task.name}" running in an isolated context.`,
      roleLine,
      scopeLine,
      `Budget: at most ${task.maxTurns} tool-call turn(s) and ${Math.round(task.timeoutMs / 1000)}s total wall-clock time.`,
      "Return a concise, factual, self-contained summary answering the delegated task so the parent orchestrator can act on your findings directly.",
    ].join("\n"),
    role: "subagent",
    activeTools: task.effectiveTools ?? [],
  });
}

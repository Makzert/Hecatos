import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { withToolStageContext } from "../brain/managed-runtime.ts";
import { StageCommitUnavailableError } from "../brain/stage-store.ts";
import type { HecatosToolDefinition } from "../runtime/tool-contract.ts";
import { findManagedSubagentHost } from "./managed-runner.ts";
import { validateSubagentBatch } from "./policy.ts";
import {
  isSubagentSessionId,
  MAX_TASKS_PER_CALL,
  SUBAGENT_MAX_TURNS_DEFAULT,
  SUBAGENT_MAX_TURNS_MAX,
  SUBAGENT_TIMEOUT_DEFAULT_MS,
  type SubagentParams,
} from "./types.ts";
import { formatSubagentBatchEnvelope } from "./utf8.ts";

const modelSpecSchema = Type.Union([
  Type.String({ description: 'Model identifier in "provider/id" format' }),
  Type.Object(
    {
      provider: Type.String({ description: "Model provider id" }),
      id: Type.String({ description: "Model id" }),
    },
    { additionalProperties: false },
  ),
]);

const modeSchema = StringEnum(["readonly", "act"] as const, {
  description: 'Permission mode: "readonly" (default) or "act" (requires explicit non-empty nodes)',
});

const thinkingLevelSchema = StringEnum(
  ["off", "minimal", "low", "medium", "high", "xhigh"] as const,
  { description: "Optional reasoning level override (clamped to off if model lacks reasoning)" },
);

const subagentTaskObjectSchema = Type.Object(
  {
    name: Type.Optional(Type.String({ description: "Optional short label (1..64 chars)" })),
    task: Type.String({ description: "Concrete delegated task prompt (<= 16 KiB UTF-8)" }),
    mode: Type.Optional(modeSchema),
    nodes: Type.Optional(Type.Array(Type.String(), { description: "Allowed node names (required when mode=act)" })),
    tools: Type.Optional(Type.Array(Type.String(), { description: "Optional narrowed subset of remote node tools" })),
    model: Type.Optional(modelSpecSchema),
    thinkingLevel: Type.Optional(thinkingLevelSchema),
    timeoutMs: Type.Optional(
      Type.Number({
        description: `Per-task wall-clock timeout in ms (5000..900000, default ${SUBAGENT_TIMEOUT_DEFAULT_MS})`,
      }),
    ),
    maxTurns: Type.Optional(
      Type.Number({
        description: `Max tool-call turns (1..${SUBAGENT_MAX_TURNS_MAX}, default ${SUBAGENT_MAX_TURNS_DEFAULT})`,
      }),
    ),
  },
  { additionalProperties: false },
);

export const subagentParametersSchema = Type.Object(
  {
    task: Type.Optional(
      Type.String({ description: "Single delegated task prompt (mutually exclusive with tasks)" }),
    ),
    tasks: Type.Optional(
      Type.Array(Type.Union([Type.String(), subagentTaskObjectSchema]), {
        description: `Batch of 1..${MAX_TASKS_PER_CALL} parallel delegated tasks (mutually exclusive with task)`,
      }),
    ),
    mode: Type.Optional(modeSchema),
    nodes: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Default allowed nodes for tasks in this call (required when mode="act")',
      }),
    ),
    tools: Type.Optional(
      Type.Array(Type.String(), {
        description: "Optional narrowed subset of remote node_* tools (cannot exceed parent active tools or mode allowlist)",
      }),
    ),
    model: Type.Optional(modelSpecSchema),
    thinkingLevel: Type.Optional(thinkingLevelSchema),
    timeoutMs: Type.Optional(
      Type.Number({
        description: `Default per-task timeout in ms (5000..900000, default ${SUBAGENT_TIMEOUT_DEFAULT_MS})`,
      }),
    ),
    maxTurns: Type.Optional(
      Type.Number({
        description: `Default max tool-call turns (1..${SUBAGENT_MAX_TURNS_MAX}, default ${SUBAGENT_MAX_TURNS_DEFAULT})`,
      }),
    ),
    allowSharedActNodes: Type.Optional(
      Type.Boolean({
        description:
          "Allow multiple mode=act tasks in the same batch to share target nodes (default true; set false to enforce disjoint target nodes across parallel act tasks)",
      }),
    ),
  },
  { additionalProperties: false },
);

export interface SubagentToolHostBridge {
  getActiveTools(): string[];
  getThinkingLevel(): string;
}

const compactModelSchema = Type.Optional(Type.String({ description: '"provider/id"' }));
const compactModeSchema = Type.Optional(StringEnum(["readonly", "act"] as const, { description: "readonly (default) or act (needs nodes)" }));
const compactThinkingSchema = Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const, { description: "Reasoning level override" }));

const compactSubagentTaskSchema = Type.Object(
  {
    name: Type.Optional(Type.String({ description: "Short label (1..64)" })),
    task: Type.String({ description: "Task prompt (<=16 KiB)" }),
    mode: compactModeSchema,
    nodes: Type.Optional(Type.Array(Type.String(), { description: "Allowed nodes (req for act)" })),
    tools: Type.Optional(Type.Array(Type.String(), { description: "Tool subset" })),
    model: compactModelSchema,
    thinkingLevel: compactThinkingSchema,
    timeoutMs: Type.Optional(Type.Number({ description: `Timeout ms (5000..900000, def ${SUBAGENT_TIMEOUT_DEFAULT_MS})` })),
    maxTurns: Type.Optional(Type.Number({ description: `Max turns (1..${SUBAGENT_MAX_TURNS_MAX}, def ${SUBAGENT_MAX_TURNS_DEFAULT})` })),
  },
  { additionalProperties: false },
);

const compactSubagentModelParameters = Type.Object(
  {
    task: Type.Optional(Type.String({ description: "Single task prompt (exclusive with tasks)" })),
    tasks: Type.Optional(
      Type.Array(Type.Union([Type.String(), compactSubagentTaskSchema]), {
        description: `1..${MAX_TASKS_PER_CALL} parallel tasks (exclusive with task)`,
      }),
    ),
    mode: compactModeSchema,
    nodes: Type.Optional(Type.Array(Type.String(), { description: "Default allowed nodes (req for act)" })),
    tools: Type.Optional(Type.Array(Type.String(), { description: "Default tool subset" })),
    model: compactModelSchema,
    thinkingLevel: compactThinkingSchema,
    timeoutMs: Type.Optional(Type.Number({ description: `Default timeout ms (5000..900000, def ${SUBAGENT_TIMEOUT_DEFAULT_MS})` })),
    maxTurns: Type.Optional(Type.Number({ description: `Default max turns (1..${SUBAGENT_MAX_TURNS_MAX}, def ${SUBAGENT_MAX_TURNS_DEFAULT})` })),
    allowSharedActNodes: Type.Optional(Type.Boolean({ description: "Allow parallel act tasks to share nodes (def true)" })),
  },
  { additionalProperties: false },
);

export function createSubagentToolDefinition(
  pi: SubagentToolHostBridge,
): HecatosToolDefinition {

  return {
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate 1..4 bounded investigation, independent review, or node-isolated execution tasks to isolated subagent sessions and receive concise structured reports.",
    promptSnippet:
      "Delegate 1..4 isolated readonly or node-scoped act subagent tasks in parallel",
    promptGuidelines: [
      'Use subagent(mode="readonly") for unbiased code/design review, multi-node log forensics, or parallel research without polluting the main session context.',
      'Use subagent(mode="act", nodes=[...]) for bounded, synchronous per-node work; parallel act tasks may share target nodes by default (set allowSharedActNodes: false to enforce disjoint nodes).',
      "Subagents never create persistent background jobs; use node_bg directly in the main session for long-lived tasks.",
    ],
    modelView: () => ({
      description: "Delegate 1..4 isolated readonly or node-scoped act tasks in parallel and receive structured reports.",
      parameters: compactSubagentModelParameters,
    }),
    parameters: subagentParametersSchema,
    async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
      const parentSessionId = String(ctx.sessionId ?? "");
      if (isSubagentSessionId(parentSessionId)) {
        return { content: [{ type: "text", text: "Nested subagent invocation is forbidden." }], details: { errorCode: "nested_subagent_forbidden" }, isError: true };
      }

      return withToolStageContext(parentSessionId, toolCallId, async () => {
        try {
          const params = (rawParams ?? {}) as SubagentParams;
          const validatedTasks = validateSubagentBatch(params, {
            parentSessionId,
            parentModel: ctx.model,
            parentThinkingLevel: ctx.thinkingLevel ?? pi.getThinkingLevel(),
            parentActiveTools: pi.getActiveTools(),
            resolveModel: (provider, id) => ctx.resolveModel?.(provider, id),
          });

          const managedHost = findManagedSubagentHost(parentSessionId);
          if (!managedHost) {
            throw new StageCommitUnavailableError(
              parentSessionId,
              new Error("Subagents require an active ManagedBrainHost"),
            );
          }
          const outcomes = await managedHost.runSubagentBatch(
            parentSessionId,
            toolCallId,
            validatedTasks,
            signal,
            onUpdate,
          );

          const envelope = formatSubagentBatchEnvelope(outcomes);
          return {
            content: [{ type: "text" as const, text: envelope.text }],
            details: envelope.details,
            isError: envelope.isError,
          };
        } catch (error) {
          if (
            ["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes(
              (error as any)?.code,
            )
          ) {
            throw error;
          }
          return {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            details: { errorCode: "subagent_validation_or_execution_error" },
            isError: true,
          };
        }
      });
    },
  };
}

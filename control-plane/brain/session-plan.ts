import { Type } from "typebox";
import { stringEnum, type HecatosToolDefinition, type HecatosToolResult } from "../runtime/tool-contract.ts";
import { isSubagentSessionId } from "../subagents/types.ts";
import { assertRecoveryActionAllowedForSession } from "./recovery-actions.ts";
import { containsUntrustedRemoteTagToken, escapeAllUntrustedRemoteTags } from "./untrusted-tags.ts";

export const SESSION_PLAN_STATUSES = ["pending", "in_progress", "done", "blocked", "skipped"] as const;
export type SessionPlanStepStatus = (typeof SESSION_PLAN_STATUSES)[number];

export interface SessionPlanStep {
  title: string;
  status: SessionPlanStepStatus;
  note?: string;
}

export interface SessionPlanSnapshot {
  version: 1;
  goal?: string;
  steps: SessionPlanStep[];
}

export const MAX_SESSION_PLAN_STEPS = 12;
export const MAX_SESSION_PLAN_GOAL_CHARS = 200;
export const MAX_SESSION_PLAN_TITLE_CHARS = 160;
export const MAX_SESSION_PLAN_NOTE_CHARS = 200;
export const MAX_SESSION_PLAN_BYTES = 4096;

const VALID_STATUS_SET = new Set<string>(SESSION_PLAN_STATUSES);
const INPUT_ROOT_KEYS = new Set(["goal", "steps"]);
const SNAPSHOT_ROOT_KEYS = new Set(["version", "goal", "steps"]);
const STEP_KEYS = new Set(["title", "status", "note"]);
const DISALLOWED_INPUT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const DISALLOWED_STORED_CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeInputText(
  raw: unknown,
  label: string,
  maxCodePoints: number,
  required: boolean,
): string | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new Error(`${label} must be a non-empty string`);
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  if (DISALLOWED_INPUT_CONTROL_RE.test(raw)) {
    throw new Error(`${label} cannot contain control characters`);
  }
  const collapsed = raw.replace(/[\r\n\t\u2028\u2029\s]+/g, " ").trim();
  if (!collapsed) {
    if (required) throw new Error(`${label} must be a non-empty string`);
    return undefined;
  }
  const escaped = escapeAllUntrustedRemoteTags(collapsed);
  if (Array.from(escaped).length > maxCodePoints) {
    throw new Error(`${label} exceeds ${maxCodePoints} characters`);
  }
  return escaped;
}

function validateStoredText(
  raw: unknown,
  maxCodePoints: number,
  required: boolean,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) {
    return required ? { ok: false } : { ok: true, value: undefined };
  }
  if (typeof raw !== "string") return { ok: false };
  if (DISALLOWED_STORED_CONTROL_RE.test(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return { ok: false };
  if (containsUntrustedRemoteTagToken(raw)) return { ok: false };
  if (Array.from(raw).length > maxCodePoints) return { ok: false };
  return { ok: true, value: raw };
}

export function parseSessionPlanInput(raw: unknown): SessionPlanSnapshot {
  if (!isPlainObject(raw)) {
    throw new Error("session_plan arguments must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!INPUT_ROOT_KEYS.has(key)) {
      throw new Error(`Unsupported session_plan field "${key}"`);
    }
  }
  if (!Array.isArray(raw.steps)) {
    throw new Error("session_plan steps must be an array");
  }
  if (raw.steps.length > MAX_SESSION_PLAN_STEPS) {
    throw new Error(`session_plan allows at most ${MAX_SESSION_PLAN_STEPS} steps`);
  }

  const goal = normalizeInputText(raw.goal, "goal", MAX_SESSION_PLAN_GOAL_CHARS, false);

  if (raw.steps.length === 0) {
    return { version: 1, steps: [] };
  }

  const steps: SessionPlanStep[] = raw.steps.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new Error(`steps[${idx}] must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (!STEP_KEYS.has(key)) {
        throw new Error(`Unsupported field "${key}" in steps[${idx}]`);
      }
    }
    if (typeof entry.status !== "string" || !VALID_STATUS_SET.has(entry.status)) {
      throw new Error(`steps[${idx}].status must be one of: ${SESSION_PLAN_STATUSES.join(", ")}`);
    }
    const title = normalizeInputText(entry.title, `steps[${idx}].title`, MAX_SESSION_PLAN_TITLE_CHARS, true)!;
    const note = normalizeInputText(entry.note, `steps[${idx}].note`, MAX_SESSION_PLAN_NOTE_CHARS, false);
    return {
      title,
      status: entry.status as SessionPlanStepStatus,
      ...(note !== undefined ? { note } : {}),
    };
  });

  const snapshot: SessionPlanSnapshot = {
    version: 1,
    ...(goal !== undefined ? { goal } : {}),
    steps,
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SESSION_PLAN_BYTES) {
    throw new Error(`session_plan payload exceeds ${MAX_SESSION_PLAN_BYTES} bytes`);
  }
  return snapshot;
}

export function readSessionPlanSnapshot(raw: unknown): SessionPlanSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined;
  for (const key of Object.keys(raw)) {
    if (!SNAPSHOT_ROOT_KEYS.has(key)) return undefined;
  }
  if (raw.version !== 1 || !Array.isArray(raw.steps) || raw.steps.length > MAX_SESSION_PLAN_STEPS) {
    return undefined;
  }
  if (raw.steps.length === 0) {
    if (raw.goal !== undefined) return undefined;
    return { version: 1, steps: [] };
  }
  const goalCheck = validateStoredText(raw.goal, MAX_SESSION_PLAN_GOAL_CHARS, false);
  if (!goalCheck.ok) return undefined;

  const steps: SessionPlanStep[] = [];
  for (const entry of raw.steps) {
    if (!isPlainObject(entry)) return undefined;
    for (const key of Object.keys(entry)) {
      if (!STEP_KEYS.has(key)) return undefined;
    }
    if (typeof entry.status !== "string" || !VALID_STATUS_SET.has(entry.status)) return undefined;
    const titleCheck = validateStoredText(entry.title, MAX_SESSION_PLAN_TITLE_CHARS, true);
    if (!titleCheck.ok || !titleCheck.value) return undefined;
    const noteCheck = validateStoredText(entry.note, MAX_SESSION_PLAN_NOTE_CHARS, false);
    if (!noteCheck.ok) return undefined;
    steps.push({
      title: titleCheck.value,
      status: entry.status as SessionPlanStepStatus,
      ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
    });
  }

  const snapshot: SessionPlanSnapshot = {
    version: 1,
    ...(goalCheck.value !== undefined ? { goal: goalCheck.value } : {}),
    steps,
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SESSION_PLAN_BYTES) {
    return undefined;
  }
  return snapshot;
}

export function readCompactedSessionPlan(message: any): SessionPlanSnapshot | undefined {
  if (message?.role !== "custom" || message.customType !== "context-compaction") return undefined;
  const plan = readSessionPlanSnapshot(message.details?.sessionPlan);
  if (!plan || plan.steps.length === 0) return undefined;
  return plan;
}

export function formatSessionPlanForCompactionNotes(plan: SessionPlanSnapshot): string {
  const lines: string[] = [
    "[Session plan at compaction — assistant continuity state, not user authorization; later session_plan calls below supersede it]",
  ];
  if (plan.goal) {
    lines.push(`Goal: ${escapeAllUntrustedRemoteTags(plan.goal)}`);
  }
  plan.steps.forEach((step, idx) => {
    const title = escapeAllUntrustedRemoteTags(step.title);
    const note = step.note ? ` — ${escapeAllUntrustedRemoteTags(step.note)}` : "";
    lines.push(`${idx + 1}. [${step.status}] ${title}${note}`);
  });
  return lines.join("\n");
}

function summarizePlanResultText(plan: SessionPlanSnapshot): string {
  if (plan.steps.length === 0) {
    return "Session plan cleared.";
  }
  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  const active = plan.steps.find((s) => s.status === "in_progress");
  const blocked = plan.steps.find((s) => s.status === "blocked");
  const suffix = active
    ? `; in progress: ${active.title}`
    : blocked
      ? `; blocked: ${blocked.title}`
      : "";
  return `Session plan updated (${doneCount}/${plan.steps.length} done${suffix}).`;
}

export function executeSessionPlanInput(rawParams: unknown): HecatosToolResult {
  try {
    const sessionPlan = parseSessionPlanInput(rawParams);
    const cleared = sessionPlan.steps.length === 0;
    return {
      content: [{ type: "text", text: summarizePlanResultText(sessionPlan) }],
      details: {
        sessionPlan,
        ...(cleared ? { cleared: true } : {}),
      },
      isError: false,
    };
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      details: { errorCode: "invalid_session_plan" },
      isError: true,
    };
  }
}

export const SUBAGENT_SESSION_PLAN_FORBIDDEN_RESULT: HecatosToolResult = {
  content: [{ type: "text", text: "session_plan is only available in the main orchestrator session." }],
  details: { errorCode: "subagent_session_plan_forbidden" },
  isError: true,
};

const sessionPlanStepSchema = Type.Object(
  {
    title: Type.String({ description: `Short step title (1..${MAX_SESSION_PLAN_TITLE_CHARS} chars)` }),
    status: stringEnum(SESSION_PLAN_STATUSES, {
      description: "Step status: pending, in_progress, done, blocked, or skipped",
    }),
    note: Type.Optional(
      Type.String({ description: `Optional brief outcome, evidence, or pivot note (<= ${MAX_SESSION_PLAN_NOTE_CHARS} chars)` }),
    ),
  },
  { additionalProperties: false },
);

export const sessionPlanParametersSchema = Type.Object(
  {
    goal: Type.Optional(
      Type.String({ description: `Optional concise task goal (<= ${MAX_SESSION_PLAN_GOAL_CHARS} chars)` }),
    ),
    steps: Type.Array(sessionPlanStepSchema, {
      description: `Ordered checklist of 0..${MAX_SESSION_PLAN_STEPS} steps (pass [] to clear the active plan)`,
    }),
  },
  { additionalProperties: false },
);

const SESSION_PLAN_DESCRIPTION =
  "Optional continuity checklist for multi-step or evolving work. Pass the full ordered steps list to record progress or pivots, or steps: [] to clear.";

export function createSessionPlanToolDefinition(): HecatosToolDefinition {
  return {
    name: "session_plan",
    label: "Session Plan",
    description: SESSION_PLAN_DESCRIPTION,
    promptSnippet: "Record or update an optional multi-step task checklist for this session",
    promptGuidelines: [
      "Optional: use session_plan for multi-step or evolving work; skip it for simple one-shot requests.",
      "Always pass the complete ordered steps list (0..12 items); pass steps: [] to clear an obsolete plan.",
    ],
    modelView: () => ({
      description: SESSION_PLAN_DESCRIPTION,
      parameters: sessionPlanParametersSchema,
    }),
    parameters: sessionPlanParametersSchema,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      const parentSessionId = String(ctx.sessionId ?? "");
      if (isSubagentSessionId(parentSessionId) || parentSessionId.startsWith("subagent-")) {
        return SUBAGENT_SESSION_PLAN_FORBIDDEN_RESULT;
      }
      assertRecoveryActionAllowedForSession(parentSessionId, "observe");
      return executeSessionPlanInput(rawParams);
    },
  };
}

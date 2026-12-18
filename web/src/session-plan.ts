export type SessionPlanStepStatus = "pending" | "in_progress" | "done" | "blocked" | "skipped";

export interface SessionPlanStep {
  title: string;
  status: SessionPlanStepStatus;
  note?: string;
}

export interface SessionPlanCounts {
  total: number;
  done: number;
  inProgress: number;
  blocked: number;
  skipped: number;
  pending: number;
}

export interface SessionPlanView {
  goal?: string;
  steps: readonly SessionPlanStep[];
  counts: SessionPlanCounts;
  summaryText: string;
  hasBlocked: boolean;
}

interface ParsedPlanSnapshot {
  goal?: string;
  steps: SessionPlanStep[];
}

const VALID_STATUSES = new Set<string>(["pending", "in_progress", "done", "blocked", "skipped"]);
const MAX_SESSION_PLAN_STEPS = 12;

function compactLine(raw: string, maxChars = 120): string | undefined {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function parseCommittedPlanSnapshot(raw: unknown): ParsedPlanSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1 || !Array.isArray(rec.steps) || rec.steps.length > MAX_SESSION_PLAN_STEPS) {
    return undefined;
  }
  if (rec.steps.length === 0) {
    if (rec.goal !== undefined) return undefined;
    return { steps: [] };
  }
  let goal: string | undefined;
  if (rec.goal !== undefined) {
    if (typeof rec.goal !== "string") return undefined;
    const trimmed = rec.goal.trim();
    if (trimmed) goal = trimmed;
  }
  const steps: SessionPlanStep[] = [];
  for (const item of rec.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const stepRec = item as Record<string, unknown>;
    if (typeof stepRec.title !== "string" || !stepRec.title.trim()) return undefined;
    if (typeof stepRec.status !== "string" || !VALID_STATUSES.has(stepRec.status)) return undefined;
    let note: string | undefined;
    if (stepRec.note !== undefined) {
      if (typeof stepRec.note !== "string") return undefined;
      const trimmedNote = stepRec.note.trim();
      if (trimmedNote) note = trimmedNote;
    }
    steps.push({
      title: stepRec.title.trim(),
      status: stepRec.status as SessionPlanStepStatus,
      ...(note !== undefined ? { note } : {}),
    });
  }
  return { ...(goal !== undefined ? { goal } : {}), steps };
}

function buildPlanView(snapshot: ParsedPlanSnapshot): SessionPlanView | null {
  if (snapshot.steps.length === 0) return null;
  const counts: SessionPlanCounts = {
    total: snapshot.steps.length,
    done: 0,
    inProgress: 0,
    blocked: 0,
    skipped: 0,
    pending: 0,
  };
  let firstInProgress: string | undefined;
  let firstBlocked: string | undefined;
  let firstPending: string | undefined;

  for (const step of snapshot.steps) {
    if (step.status === "done") counts.done += 1;
    else if (step.status === "in_progress") {
      counts.inProgress += 1;
      if (firstInProgress === undefined) firstInProgress = step.title;
    } else if (step.status === "blocked") {
      counts.blocked += 1;
      if (firstBlocked === undefined) firstBlocked = step.title;
    } else if (step.status === "skipped") {
      counts.skipped += 1;
    } else {
      counts.pending += 1;
      if (firstPending === undefined) firstPending = step.title;
    }
  }

  const summaryText =
    firstInProgress ??
    firstBlocked ??
    (counts.done + counts.skipped === counts.total ? "All steps done" : undefined) ??
    snapshot.goal ??
    firstPending ??
    snapshot.steps[0].title;

  return {
    ...(snapshot.goal !== undefined ? { goal: snapshot.goal } : {}),
    steps: snapshot.steps,
    counts,
    summaryText,
    hasBlocked: counts.blocked > 0,
  };
}

/**
 * Derive the latest committed session plan directly from Raft-committed history entries
 * (`context-compaction` checkpoints and non-error `session_plan` tool results).
 */
export function extractLatestSessionPlan(committed: readonly unknown[]): SessionPlanView | null {
  if (!Array.isArray(committed) || committed.length === 0) return null;
  let latest: ParsedPlanSnapshot | null = null;

  for (const entry of committed) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, any>;
    if (raw.role === "custom" && raw.customType === "context-compaction") {
      const parsed = parseCommittedPlanSnapshot(raw.details?.sessionPlan);
      if (parsed && parsed.steps.length > 0) {
        latest = parsed;
      }
      continue;
    }
    if (raw.role === "toolResult" && raw.toolName === "session_plan" && !raw.isError) {
      const parsed = parseCommittedPlanSnapshot(raw.details?.sessionPlan);
      if (!parsed) continue;
      latest = parsed.steps.length === 0 ? null : parsed;
    }
  }

  return latest ? buildPlanView(latest) : null;
}

/**
 * Shared concise preview formatter for `session_plan` tool calls (used by both
 * `ProcessGroup` and `HecatosToolCard`). Defensive against partial streaming JSON.
 */
export function formatSessionPlanPreview(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  if (!Array.isArray(rec.steps)) return undefined;
  if (rec.steps.length === 0) return "Clear plan";

  let total = 0;
  let done = 0;
  let activeTitle: string | undefined;
  let blockedTitle: string | undefined;
  for (const item of rec.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const step = item as Record<string, unknown>;
    total += 1;
    const status = typeof step.status === "string" ? step.status : undefined;
    const title = typeof step.title === "string" ? compactLine(step.title, 80) : undefined;
    if (status === "done") {
      done += 1;
    } else if (status === "in_progress" && activeTitle === undefined && title) {
      activeTitle = title;
    } else if (status === "blocked" && blockedTitle === undefined && title) {
      blockedTitle = title;
    }
  }

  if (total === 0) return undefined;
  const focus = activeTitle ?? blockedTitle;
  if (focus) {
    return compactLine(`${done}/${total} done · ${focus}`);
  }
  if (done > 0) {
    return `${done}/${total} done`;
  }
  return total === 1 ? "1 step" : `${total} steps`;
}

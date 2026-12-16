export interface ToolGroupSummary {
  total: number;
  runningCount: number;
  errorCount: number;
  completedCount: number;
  hasMedia: boolean;
  nodes: string[];
  extraNodeCount: number;
  shouldAutoExpand: boolean;
}

export interface SubagentTaskDisplay {
  index: number;
  name: string;
  sessionId?: string;
  status: "running" | "succeeded" | "failed" | "timed_out" | "canceled" | "interrupted" | "unknown_outcome";
  mode: "readonly" | "act";
  nodes: string[];
  model?: string;
  durationMs?: number;
  turnsUsed?: number;
  error?: string;
  output?: string;
  taskPrompt?: string;
  unresolvedCount?: number;
}

export interface SubagentBatchDisplay {
  status: string;
  total: number;
  succeeded: number;
  failed: number;
  running: number;
  tasks: SubagentTaskDisplay[];
}

const VALID_SUBAGENT_STATUSES = new Set<SubagentTaskDisplay["status"]>([
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "canceled",
  "interrupted",
  "unknown_outcome",
]);

const SECTION_HEADER_RE =
  /^### \[(\d+)\/(\d+)\] (.+) — (SUCCEEDED|FAILED|TIMED_OUT|CANCELED|INTERRUPTED|UNKNOWN_OUTCOME)$/;
const SECTION_META_RE =
  /^session: (\S+) \| mode: (readonly|act) \| model: (.+) \| turns: (\d+) \| duration: (\d+)ms(?: \| nodes: (.+))?$/;

export function extractToolResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object" && Array.isArray((result as any).content)) {
    return (result as any).content
      .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n");
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function formatDurationMs(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSecs = Math.round(ms / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${secs}s`;
}

function collectSafeNodes(raw: unknown, out: Set<string>): void {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) out.add(trimmed);
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed) out.add(trimmed);
      }
    }
  }
}

function hasSubagentFailure(part: any): boolean {
  if (part?.toolName !== "subagent") return false;
  const details = part?.result && typeof part.result === "object" ? part.result.details : undefined;
  return Boolean(details && typeof details === "object" && typeof details.failed === "number" && details.failed > 0);
}

export function summarizeToolGroup(
  parts: readonly any[],
  startIndex: number,
  endIndex: number,
): ToolGroupSummary {
  if (
    !Array.isArray(parts) ||
    parts.length === 0 ||
    !Number.isFinite(startIndex) ||
    !Number.isFinite(endIndex) ||
    endIndex < startIndex ||
    endIndex < 0 ||
    startIndex >= parts.length
  ) {
    return {
      total: 0,
      runningCount: 0,
      errorCount: 0,
      completedCount: 0,
      hasMedia: false,
      nodes: [],
      extraNodeCount: 0,
      shouldAutoExpand: false,
    };
  }

  const from = Math.max(0, Math.floor(startIndex));
  const to = Math.min(parts.length - 1, Math.floor(endIndex));
  let total = 0;
  let runningCount = 0;
  let errorCount = 0;
  let completedCount = 0;
  let hasMedia = false;
  const nodeSet = new Set<string>();

  for (let i = from; i <= to; i += 1) {
    const part = parts[i];
    if (!part || part.type !== "tool-call") continue;
    total += 1;

    const isRunning = part?.status?.type === "running" || part.result === undefined;
    if (isRunning) {
      runningCount += 1;
    } else if (Boolean(part.isError) || hasSubagentFailure(part)) {
      errorCount += 1;
    } else {
      completedCount += 1;
    }

    if (part.toolName === "node_image" || part.toolName === "node_video") {
      hasMedia = true;
    }

    const args = part.args && typeof part.args === "object" && !Array.isArray(part.args) ? part.args : undefined;
    if (args) {
      collectSafeNodes(args.node, nodeSet);
      collectSafeNodes(args.nodes, nodeSet);
      collectSafeNodes(args.sourceNode, nodeSet);
      collectSafeNodes(args.targetNode, nodeSet);
      if (Array.isArray(args.tasks)) {
        for (const task of args.tasks) {
          if (task && typeof task === "object" && !Array.isArray(task)) {
            collectSafeNodes((task as Record<string, unknown>).nodes, nodeSet);
          }
        }
      }
    }
  }

  const allNodes = Array.from(nodeSet);
  const nodes = allNodes.slice(0, 3);
  const extraNodeCount = Math.max(0, allNodes.length - nodes.length);

  return {
    total,
    runningCount,
    errorCount,
    completedCount,
    hasMedia,
    nodes,
    extraNodeCount,
    shouldAutoExpand: runningCount > 0 || errorCount > 0 || hasMedia,
  };
}

interface ParsedArgTask {
  index: number;
  name: string;
  mode: "readonly" | "act";
  nodes: string[];
  taskPrompt?: string;
}

function parseArgsTasks(args: Record<string, unknown> | undefined): ParsedArgTask[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const defaultMode: "readonly" | "act" = args.mode === "act" ? "act" : "readonly";
  const defaultNodesSet = new Set<string>();
  collectSafeNodes(args.nodes, defaultNodesSet);
  const defaultNodes = Array.from(defaultNodesSet);

  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    const out: ParsedArgTask[] = [];
    for (let i = 0; i < args.tasks.length; i += 1) {
      const entry = args.tasks[i];
      if (typeof entry === "string") {
        const prompt = entry.trim();
        out.push({
          index: i,
          name: `Task ${i + 1}`,
          mode: defaultMode,
          nodes: [...defaultNodes],
          ...(prompt ? { taskPrompt: prompt } : {}),
        });
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
        const rawPrompt = typeof rec.task === "string" ? rec.task.trim() : "";
        const mode: "readonly" | "act" = rec.mode === "act" ? "act" : rec.mode === "readonly" ? "readonly" : defaultMode;
        const itemNodes = new Set<string>();
        if (rec.nodes !== undefined) {
          collectSafeNodes(rec.nodes, itemNodes);
        } else {
          for (const n of defaultNodes) itemNodes.add(n);
        }
        out.push({
          index: i,
          name: rawName || `Task ${i + 1}`,
          mode,
          nodes: Array.from(itemNodes),
          ...(rawPrompt ? { taskPrompt: rawPrompt } : {}),
        });
      }
    }
    return out;
  }

  if (typeof args.task === "string" && args.task.trim()) {
    const rawName = typeof args.name === "string" ? args.name.trim() : "";
    return [
      {
        index: 0,
        name: rawName || "Task 1",
        mode: defaultMode,
        nodes: defaultNodes,
        taskPrompt: args.task.trim(),
      },
    ];
  }

  return [];
}

interface ParsedEnvelopeSection {
  index: number;
  name: string;
  status: SubagentTaskDisplay["status"];
  sessionId: string;
  mode: "readonly" | "act";
  model: string;
  turnsUsed: number;
  durationMs: number;
  nodes: string[];
  error?: string;
  body: string;
}

function parseSubagentEnvelopeSections(
  resultText: string,
  expectedTotal: number,
  expectedSessionIds?: Map<number, string>,
): Map<number, ParsedEnvelopeSection> {
  const sections = new Map<number, ParsedEnvelopeSection>();
  if (!resultText || expectedTotal <= 0) return sections;

  const lines = resultText.replace(/\r\n/g, "\n").split("\n");
  interface MatchedBoundary {
    lineIdx: number;
    index: number;
    name: string;
    status: SubagentTaskDisplay["status"];
    sessionId: string;
    mode: "readonly" | "act";
    model: string;
    turnsUsed: number;
    durationMs: number;
    nodes: string[];
  }

  const boundaries: MatchedBoundary[] = [];
  let lastMatchedK = 0;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const headerMatch = SECTION_HEADER_RE.exec(lines[i]);
    if (!headerMatch) continue;
    const k = Number.parseInt(headerMatch[1], 10);
    const total = Number.parseInt(headerMatch[2], 10);
    if (total !== expectedTotal || k <= lastMatchedK || k > expectedTotal) continue;

    const metaMatch = SECTION_META_RE.exec(lines[i + 1]);
    if (!metaMatch) continue;

    const taskIndex = k - 1;
    const sessionId = metaMatch[1];
    const expectedSid = expectedSessionIds?.get(taskIndex);
    if (expectedSid && expectedSid.length > 0) {
      const sidMatches = sessionId === expectedSid || sessionId.startsWith(expectedSid);
      if (!sidMatches) continue;
    }

    const statusLower = headerMatch[4].toLowerCase() as SubagentTaskDisplay["status"];
    const nodes = metaMatch[6]
      ? metaMatch[6]
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean)
      : [];

    boundaries.push({
      lineIdx: i,
      index: taskIndex,
      name: headerMatch[3].trim(),
      status: VALID_SUBAGENT_STATUSES.has(statusLower) ? statusLower : "failed",
      sessionId,
      mode: metaMatch[2] === "act" ? "act" : "readonly",
      model: metaMatch[3].trim(),
      turnsUsed: Number.parseInt(metaMatch[4], 10),
      durationMs: Number.parseInt(metaMatch[5], 10),
      nodes,
    });
    lastMatchedK = k;
    i += 1; // skip meta line
  }

  for (let b = 0; b < boundaries.length; b += 1) {
    const cur = boundaries[b];
    const endLine = b + 1 < boundaries.length ? boundaries[b + 1].lineIdx : lines.length;
    let bodyStart = cur.lineIdx + 2; // immediately after `session: ...`
    let error: string | undefined;

    if (bodyStart < endLine && lines[bodyStart].startsWith("error: ")) {
      error = lines[bodyStart].slice("error: ".length).trim();
      bodyStart += 1;
    }
    if (bodyStart < endLine && lines[bodyStart].startsWith("unresolved: ")) {
      bodyStart += 1;
    }

    const body = lines.slice(bodyStart, endLine).join("\n").trim();
    sections.set(cur.index, {
      index: cur.index,
      name: cur.name,
      status: cur.status,
      sessionId: cur.sessionId,
      mode: cur.mode,
      model: cur.model,
      turnsUsed: cur.turnsUsed,
      durationMs: cur.durationMs,
      nodes: cur.nodes,
      ...(error ? { error } : {}),
      body,
    });
  }

  return sections;
}

export function parseSubagentBatchDisplay(
  args: Record<string, unknown> | undefined,
  result: unknown,
  isRunning: boolean,
): SubagentBatchDisplay | null {
  const argTasks = parseArgsTasks(args);
  const argByIndex = new Map<number, ParsedArgTask>();
  for (const t of argTasks) argByIndex.set(t.index, t);

  const details =
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    (result as any).details !== null &&
    typeof (result as any).details === "object" &&
    !Array.isArray((result as any).details)
      ? ((result as any).details as Record<string, unknown>)
      : undefined;

  if (!isRunning && details && Array.isArray(details.tasks) && details.tasks.length > 0) {
    const expectedTotal =
      typeof details.total === "number" && Number.isInteger(details.total) && details.total > 0
        ? details.total
        : details.tasks.length;
    const expectedSessionIds = new Map<number, string>();
    for (let i = 0; i < details.tasks.length; i += 1) {
      const raw = details.tasks[i] as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object") continue;
      const idx =
        typeof raw.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : i;
      if (typeof raw.sessionId === "string" && raw.sessionId.trim()) {
        expectedSessionIds.set(idx, raw.sessionId.trim());
      }
    }

    const resultText = extractToolResultText(result);
    const sections = parseSubagentEnvelopeSections(resultText, expectedTotal, expectedSessionIds);

    const tasks: SubagentTaskDisplay[] = [];
    for (let i = 0; i < details.tasks.length; i += 1) {
      const raw = details.tasks[i] as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const idx =
        typeof raw.index === "number" && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : i;
      const sec = sections.get(idx);
      const argTask = argByIndex.get(idx);

      const rawStatus = typeof raw.status === "string" ? (raw.status.toLowerCase() as SubagentTaskDisplay["status"]) : undefined;
      const status: SubagentTaskDisplay["status"] =
        rawStatus && VALID_SUBAGENT_STATUSES.has(rawStatus) ? rawStatus : (sec?.status ?? "failed");
      const mode: "readonly" | "act" =
        raw.mode === "act" ? "act" : raw.mode === "readonly" ? "readonly" : (sec?.mode ?? argTask?.mode ?? "readonly");

      const nodeSet = new Set<string>();
      if (Array.isArray(raw.nodes)) {
        collectSafeNodes(raw.nodes, nodeSet);
      } else if (sec?.nodes.length) {
        collectSafeNodes(sec.nodes, nodeSet);
      } else if (argTask?.nodes.length) {
        collectSafeNodes(argTask.nodes, nodeSet);
      }

      const name =
        (typeof raw.name === "string" && raw.name.trim()) ||
        sec?.name ||
        argTask?.name ||
        `Task ${idx + 1}`;
      const sessionId =
        (typeof raw.sessionId === "string" && raw.sessionId.trim()) || sec?.sessionId || undefined;
      const model = (typeof raw.model === "string" && raw.model.trim()) || sec?.model || undefined;
      const durationMs =
        typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
          ? raw.durationMs
          : sec?.durationMs;
      const turnsUsed =
        typeof raw.turnsUsed === "number" && Number.isFinite(raw.turnsUsed)
          ? raw.turnsUsed
          : sec?.turnsUsed;
      const error =
        (typeof raw.error === "string" && raw.error.trim()) || sec?.error || undefined;
      const unresolvedCount = Array.isArray(raw.unresolvedOperations) ? raw.unresolvedOperations.length : undefined;

      tasks.push({
        index: idx,
        name,
        ...(sessionId ? { sessionId } : {}),
        status,
        mode,
        nodes: Array.from(nodeSet),
        ...(model ? { model } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(turnsUsed !== undefined ? { turnsUsed } : {}),
        ...(error ? { error } : {}),
        ...(sec?.body ? { output: sec.body } : {}),
        ...(argTask?.taskPrompt ? { taskPrompt: argTask.taskPrompt } : {}),
        ...(unresolvedCount ? { unresolvedCount } : {}),
      });
    }

    if (tasks.length === 0) return null;
    const succeeded = tasks.filter((t) => t.status === "succeeded").length;
    const failed = tasks.length - succeeded;
    const status =
      typeof details.status === "string" && details.status.trim()
        ? details.status.trim()
        : failed === 0
          ? "succeeded"
          : succeeded > 0
            ? "partial_failure"
            : "failed";
    return {
      status,
      total: tasks.length,
      succeeded,
      failed,
      running: 0,
      tasks,
    };
  }

  if (argTasks.length > 0) {
    const tasks: SubagentTaskDisplay[] = argTasks.map((t) => ({
      index: t.index,
      name: t.name,
      status: isRunning ? "running" : "unknown_outcome",
      mode: t.mode,
      nodes: t.nodes,
      ...(t.taskPrompt ? { taskPrompt: t.taskPrompt } : {}),
    }));
    return {
      status: isRunning ? "running" : "completed",
      total: tasks.length,
      succeeded: 0,
      failed: 0,
      running: isRunning ? tasks.length : 0,
      tasks,
    };
  }

  return null;
}

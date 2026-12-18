import { extractText, type CliStyle } from "./cli-args.ts";

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const LONE_ESC_RE = /\x1b/g;
const CTRL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const SENSITIVE_KEY_RE = /^(?:content|stdin|env|input|edits|signature|token|apikey|api_key|secret|password|authorization|cookie)$/i;

const KNOWN_TOOLS = new Set<string>([
  "node_exec",
  "node_bg",
  "node_session",
  "node_fs",
  "node_read",
  "node_write",
  "node_edit",
  "node_list",
  "node_upload",
  "node_download",
  "node_transfer",
  "node_update",
  "node_status",
  "node_recover",
  "node_image",
  "node_video",
  "node_image_model",
  "node_video_model",
  "session_wait",
  "session_plan",
  "subagent",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safeOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function ownText(obj: Record<string, unknown>, key: string): string {
  const val = safeOwnProp(obj, key);
  return typeof val === "string" ? val.trim() : "";
}

function ownPositiveInt(obj: Record<string, unknown>, key: string): number | undefined {
  const val = safeOwnProp(obj, key);
  return typeof val === "number" && Number.isInteger(val) && val > 0 ? val : undefined;
}

function ownFinitePositive(obj: Record<string, unknown>, key: string): number | undefined {
  const val = safeOwnProp(obj, key);
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;
}

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function sanitizeTerminalLine(raw: string, maxCodePoints?: number): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const cleaned = raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(LONE_ESC_RE, "")
    .replace(CTRL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (typeof maxCodePoints === "number" && Number.isInteger(maxCodePoints) && maxCodePoints >= 1) {
    const cps = Array.from(cleaned);
    if (cps.length > maxCodePoints) {
      if (maxCodePoints === 1) return "…";
      return `${cps.slice(0, maxCodePoints - 1).join("").trimEnd()}…`;
    }
  }
  return cleaned;
}

export function formatDurationShort(ms: number | undefined): string | undefined {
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

function nodePrefix(node: string): string {
  return node ? `[${node}]` : "";
}

function joinParts(parts: readonly string[]): string {
  return parts.filter(Boolean).join(" ");
}

function formatCommandLine(args: Record<string, unknown>): string {
  const command = ownText(args, "command");
  if (command) return command;
  const program = ownText(args, "program");
  if (!program) return "";
  const rawArgs = safeOwnProp(args, "args");
  const argv = Array.isArray(rawArgs) ? rawArgs.filter((a): a is string => typeof a === "string") : [];
  return [program, ...argv].join(" ");
}

function summarizeKnownTool(toolName: string, args: Record<string, unknown>): string {
  const node = ownText(args, "node");
  const pfx = nodePrefix(node);

  if (toolName === "node_exec") {
    const line = formatCommandLine(args);
    return joinParts([pfx, line ? `$ ${line}` : ""]);
  }

  if (toolName === "node_bg") {
    const action = ownText(args, "action");
    if (!action) return pfx;
    if (action === "list") return joinParts([pfx, "list"]);
    if (action === "start") {
      const line = formatCommandLine(args);
      return joinParts([pfx, "start", line ? `$ ${line}` : ""]);
    }
    const bgId = ownText(args, "bgId");
    return joinParts([pfx, action, bgId ? bgId.slice(0, 12) : ""]);
  }

  if (toolName === "node_session") {
    const action = ownText(args, "action");
    if (!action) return pfx;
    if (action === "start" || action === "list") return joinParts([pfx, action]);
    const sessionId = ownText(args, "sessionId");
    return joinParts([pfx, action, sessionId ? sessionId.slice(0, 12) : ""]);
  }

  if (toolName === "node_fs") {
    const action = ownText(args, "action");
    if (!action) return pfx;
    if (action === "mv" || action === "cp") {
      const src = ownText(args, "src");
      const dst = ownText(args, "dst");
      const target = src && dst ? `${src} → ${dst}` : src;
      return joinParts([pfx, action, target]);
    }
    const path = ownText(args, "path");
    return joinParts([pfx, action, path]);
  }

  if (toolName === "node_read") {
    const grepRaw = ownText(args, "grep");
    const grepPart = grepRaw ? `grep:"${sanitizeTerminalLine(grepRaw, 32)}"` : "";
    const rawRef = safeOwnProp(args, "resultRef");
    if (isRecord(rawRef)) {
      const refNode = ownText(rawRef, "node");
      const refId = ownText(rawRef, "id");
      const refLabel =
        refNode && refId
          ? `resultRef:${refNode}/${refId.slice(0, 12)}`
          : refId
            ? `resultRef:${refId.slice(0, 12)}`
            : refNode
              ? `resultRef:${refNode}`
              : "";
      const section = ownText(args, "section");
      const sectionPart = section ? `[${section}]` : "";
      return joinParts([refLabel, sectionPart, grepPart]);
    }
    const path = ownText(args, "path");
    const startLine = ownPositiveInt(args, "startLine");
    const endLine = ownPositiveInt(args, "endLine");
    const tailLines = ownPositiveInt(args, "tailLines");
    let rangePart = "";
    if (tailLines !== undefined) {
      rangePart = `tail:${tailLines}`;
    } else if (startLine !== undefined && endLine !== undefined) {
      rangePart = `L${startLine}-${endLine}`;
    } else if (startLine !== undefined) {
      rangePart = `L${startLine}+`;
    } else if (endLine !== undefined) {
      rangePart = `L1-${endLine}`;
    }
    return joinParts([pfx, path, grepPart, rangePart]);
  }

  if (
    toolName === "node_write" ||
    toolName === "node_edit" ||
    toolName === "node_list" ||
    toolName === "node_image" ||
    toolName === "node_video" ||
    toolName === "node_image_model" ||
    toolName === "node_video_model"
  ) {
    const path = ownText(args, "path");
    return joinParts([pfx, path]);
  }

  if (toolName === "node_transfer") {
    const sourceNode = ownText(args, "sourceNode");
    const targetNode = ownText(args, "targetNode");
    const sourcePath = ownText(args, "sourcePath");
    const dir =
      sourceNode && targetNode
        ? `${sourceNode} → ${targetNode}`
        : sourceNode || targetNode;
    return joinParts([dir, sourcePath ? `(${sourcePath})` : ""]);
  }

  if (toolName === "node_upload") {
    const remotePath = ownText(args, "remotePath");
    const dir = node ? `Local → ${node}` : "";
    return joinParts([dir, remotePath ? `(${remotePath})` : ""]);
  }

  if (toolName === "node_download") {
    const remotePath = ownText(args, "remotePath");
    const dir = node ? `${node} → Local` : "";
    return joinParts([dir, remotePath ? `(${remotePath})` : ""]);
  }

  if (toolName === "node_update") {
    const targetVersion = ownText(args, "targetVersion");
    const force = safeOwnProp(args, "force") === true;
    return joinParts([
      pfx,
      targetVersion ? `→ v${targetVersion}` : "",
      force ? "(force)" : "",
    ]);
  }

  if (toolName === "node_status") {
    const opRef = ownText(args, "operationRef");
    if (opRef) return `operationRef:${opRef.slice(0, 16)}`;
    const rawTracking = safeOwnProp(args, "tracking");
    if (isRecord(rawTracking)) {
      const tAction = ownText(rawTracking, "action");
      const tNode = ownText(rawTracking, "node");
      const tBgId = ownText(rawTracking, "bgId");
      const target =
        tNode && tBgId
          ? `${tNode}/${tBgId.slice(0, 12)}`
          : tBgId
            ? tBgId.slice(0, 12)
            : tNode;
      return joinParts([tAction ? `tracking:${tAction}` : "tracking", target]);
    }
    return node ? pfx : "all nodes";
  }

  if (toolName === "node_recover") {
    const action = ownText(args, "action");
    const opRef = ownText(args, "operationRef");
    return joinParts([action, opRef ? `operationRef:${opRef.slice(0, 16)}` : ""]);
  }

  if (toolName === "session_wait") {
    const timeoutMs = ownFinitePositive(args, "timeoutMs");
    const dur = formatDurationShort(timeoutMs);
    return dur ? `timeout ${dur}` : "";
  }

  if (toolName === "session_plan") {
    const rawSteps = safeOwnProp(args, "steps");
    if (!Array.isArray(rawSteps)) return "";
    if (rawSteps.length === 0) return "clear plan";
    let done = 0;
    let activeTitle = "";
    for (const item of rawSteps) {
      if (!isRecord(item)) continue;
      const st = ownText(item, "status");
      if (st === "done") done += 1;
      if (!activeTitle && st === "in_progress") {
        activeTitle = ownText(item, "title");
      }
    }
    return joinParts([`plan ${done}/${rawSteps.length}`, activeTitle ? `· ${activeTitle}` : ""]);
  }

  if (toolName === "subagent") {
    const rawTasks = safeOwnProp(args, "tasks");
    if (Array.isArray(rawTasks) && rawTasks.length > 0) {
      return `${rawTasks.length} task${rawTasks.length === 1 ? "" : "s"}`;
    }
    const mode = ownText(args, "mode");
    const task = ownText(args, "task");
    if (mode && task) return `${mode} · ${task}`;
    return task || mode;
  }

  return "";
}

function safeJsonFallback(args: unknown): string {
  try {
    const seen = new WeakSet<object>();
    const raw = JSON.stringify(args, (key, value) => {
      if (key && SENSITIVE_KEY_RE.test(key)) return "[redacted]";
      if (typeof value === "bigint") return value.toString();
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    });
    if (typeof raw !== "string") return "";
    return sanitizeTerminalLine(raw, 100);
  } catch {
    return "[unserializable args]";
  }
}

export function summarizeArgs(args: unknown, toolName?: string): string {
  if (!args || typeof args !== "object") return "";
  if (typeof toolName === "string" && KNOWN_TOOLS.has(toolName)) {
    if (!isRecord(args)) return "";
    return sanitizeTerminalLine(summarizeKnownTool(toolName, args), 120);
  }
  return safeJsonFallback(args);
}

const BG_ACCEPTED_PREFIXES = [
  "【NODE_EXEC_ACCEPTED_BACKGROUND】",
  "【NODE_EXEC_DEDUPLICATED】",
  "【NODE_BG_ACCEPTED】",
];

export function isBackgroundRunningToolResult(ev: {
  isError?: unknown;
  toolCallName?: unknown;
  content?: unknown;
  result?: unknown;
}): boolean {
  if (ev.isError === true) return false;
  if (ev.toolCallName !== "node_exec" && ev.toolCallName !== "node_bg") return false;

  const result = isRecord(ev.result) ? ev.result : undefined;
  const details = result && isRecord(safeOwnProp(result, "details"))
    ? (safeOwnProp(result, "details") as Record<string, unknown>)
    : undefined;

  if (details) {
    const status = safeOwnProp(details, "status");
    const backgrounded = safeOwnProp(details, "backgrounded") === true;
    if (status === undefined) return backgrounded;
    return status === "running" && (backgrounded || Boolean(ownText(details, "bgId")));
  }

  const rawFirst = typeof ev.content === "string" ? ev.content.split(/\r?\n/, 1)[0] ?? "" : "";
  const firstLine = sanitizeTerminalLine(rawFirst);
  return BG_ACCEPTED_PREFIXES.some((prefix) => firstLine.startsWith(prefix));
}

const BG_HEADER_FIELD_RE = /^(node|bgId|status|exitCode|runningMs):\s*(.+)$/;
const UNCONFIRMED_BG_STATUSES = new Set(["unknown", "lost", "watcher_timeout"]);

export function formatBgCustomMessage(
  customType: string,
  content: unknown,
  details: unknown,
): { text: string; tone: "ok" | "warn" | "error" } {
  const d = isRecord(details) ? details : undefined;
  const dResult = d && isRecord(safeOwnProp(d, "result"))
    ? (safeOwnProp(d, "result") as Record<string, unknown>)
    : undefined;

  let node = d ? ownText(d, "node") : "";
  let bgId = d ? ownText(d, "bgId") : "";
  let status =
    (dResult ? ownText(dResult, "status") : "") ||
    (d ? ownText(d, "status") : "") ||
    (d ? ownText(d, "state") : "");
  let exitCode =
    (dResult ? finiteInt(safeOwnProp(dResult, "exitCode")) : undefined) ??
    (d ? finiteInt(safeOwnProp(d, "exitCode")) : undefined);
  let runningMs =
    (dResult ? finiteNonNeg(safeOwnProp(dResult, "runningMs")) : undefined) ??
    (d ? finiteNonNeg(safeOwnProp(d, "runningMs")) : undefined);

  const rawText = extractText(content);
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");

  if (!node || !bgId || !status || exitCode === undefined || runningMs === undefined) {
    let idx = 0;
    if (idx < lines.length) {
      const first = lines[idx].trim();
      if (first.startsWith("【NODE_BG_FINAL_RESULT】") || first.startsWith(`[${customType}]`)) {
        idx += 1;
      }
    }
    for (; idx < lines.length; idx += 1) {
      const line = lines[idx].trim();
      if (!line) break;
      const m = BG_HEADER_FIELD_RE.exec(line);
      if (!m) break;
      const key = m[1];
      const val = m[2].trim();
      if (key === "node" && !node) node = val;
      else if (key === "bgId" && !bgId) bgId = val;
      else if (key === "status" && !status) status = val;
      else if (key === "exitCode" && exitCode === undefined && /^-?\d+$/.test(val)) {
        exitCode = Number.parseInt(val, 10);
      } else if (key === "runningMs" && runningMs === undefined && /^\d+(?:\.\d+)?$/.test(val)) {
        runningMs = Number.parseFloat(val);
      }
    }
  }

  const isProgress = customType === "node-watcher-progress";
  const isUnconfirmed = Boolean(status && UNCONFIRMED_BG_STATUSES.has(status));
  const tone: "ok" | "warn" | "error" = isProgress || isUnconfirmed
    ? "warn"
    : (exitCode !== undefined && exitCode !== 0) || (status !== "" && status !== "done")
      ? "error"
      : "ok";

  const idPart = joinParts([
    node ? sanitizeTerminalLine(node, 40) : "",
    bgId ? sanitizeTerminalLine(bgId).slice(0, 12) : "",
  ]);
  const statusPart = isUnconfirmed || isProgress
    ? sanitizeTerminalLine(status || (isProgress ? "watching" : "unconfirmed"), 32)
    : exitCode !== undefined
      ? `exit ${exitCode}`
      : sanitizeTerminalLine(status || "done", 32);
  const dur = formatDurationShort(runningMs);
  const statusWithDur = dur ? `${statusPart} (${dur})` : statusPart;

  if (idPart) {
    return {
      text: sanitizeTerminalLine(`${idPart} · ${statusWithDur}`, 140),
      tone,
    };
  }
  const fallbackFirst = sanitizeTerminalLine(lines[0] ?? "", 140);
  return {
    text: fallbackFirst || statusWithDur,
    tone,
  };
}

export function formatSessionRow(
  item: unknown,
  activeSessionId: string,
  s: CliStyle,
): string {
  const rec = isRecord(item) ? item : {};
  const sessionId = ownText(rec, "sessionId") || "?";
  const runtime = isRecord(safeOwnProp(rec, "runtime"))
    ? (safeOwnProp(rec, "runtime") as Record<string, unknown>)
    : undefined;
  const summary = isRecord(safeOwnProp(rec, "summary"))
    ? (safeOwnProp(rec, "summary") as Record<string, unknown>)
    : undefined;
  const config = isRecord(safeOwnProp(rec, "config"))
    ? (safeOwnProp(rec, "config") as Record<string, unknown>)
    : undefined;

  const active = sessionId === activeSessionId ? s.green("* ") : "  ";
  const rawCount = summary ? safeOwnProp(summary, "messageCount") : undefined;
  const msgCount = typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : 0;

  const badges: string[] = [];
  if (runtime && safeOwnProp(runtime, "recovering") === true) badges.push(s.yellow("[recovering]"));
  if (runtime && safeOwnProp(runtime, "isStreaming") === true) badges.push(s.cyan("[streaming]"));
  if (summary && (safeOwnProp(summary, "hasActiveBgWatcher") === true || safeOwnProp(summary, "hasActiveHold") === true)) {
    badges.push(s.magenta("[bg]"));
  }
  if (summary && safeOwnProp(summary, "hasPendingQueue") === true) badges.push(s.dim("[queued]"));
  const badgePart = badges.length > 0 ? ` ${badges.join(" ")}` : "";

  const customTitle = config ? ownText(config, "title") : "";
  const firstMessage = summary ? ownText(summary, "firstMessage") : "";
  const cleanTitle = sanitizeTerminalLine(customTitle || firstMessage, 60);
  const snippet = cleanTitle ? ` — ${cleanTitle}` : "";

  return `${active}${s.cyan(sanitizeTerminalLine(sessionId, 64))} ${s.dim(`(${msgCount} msgs)`)}${badgePart}${snippet}\n`;
}

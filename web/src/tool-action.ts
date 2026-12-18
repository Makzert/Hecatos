import { formatDurationMs } from "./duration.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function shortGrep(raw: string, maxChars = 40): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars - 1).trimEnd()}…`;
}

// Both views use the same label. Only the process group shortens long previews.
export function toolActionLabel(toolName: string, args: Record<string, unknown>): string | undefined {
  const action = text(args.action);
  const path = text(args.path);
  if (action && toolName === "node_fs") {
    const src = text(args.src);
    const dst = text(args.dst);
    const target = action === "mv" || action === "cp"
      ? (src && dst ? `${src} → ${dst}` : src)
      : path;
    return target ? `${action} ${target}` : action;
  }
  if (action && (toolName === "node_session" || (toolName === "node_bg" && action !== "start"))) {
    if (action === "list" || action === "start") return action;
    const id = text(toolName === "node_bg" ? args.bgId : args.sessionId);
    return id ? `${action} ${id.slice(0, 12)}` : action;
  }
  if (toolName === "node_read") {
    const grep = text(args.grep);
    const grepLabel = grep ? `grep "${shortGrep(grep)}"` : "";
    if (isRecord(args.resultRef)) {
      const refNode = text(args.resultRef.node);
      const refId = text(args.resultRef.id);
      const base = refNode && refId
        ? `resultRef ${refNode}/${refId.slice(0, 12)}`
        : refId
          ? `resultRef ${refId.slice(0, 12)}`
          : refNode
            ? `resultRef ${refNode}`
            : "";
      if (base && grepLabel) return `${base} · ${grepLabel}`;
      return base || grepLabel || undefined;
    }
    if (grepLabel && path) return `${grepLabel} in ${path}`;
    if (grepLabel) return grepLabel;
    return path || undefined;
  }
  if (toolName === "node_status") {
    const opRef = text(args.operationRef);
    if (opRef) return `inspect ${opRef.slice(0, 16)}`;
    if (isRecord(args.tracking)) {
      const tAction = text(args.tracking.action);
      const tBgId = text(args.tracking.bgId);
      if (tAction && tBgId) return `tracking ${tAction} ${tBgId.slice(0, 12)}`;
      if (tAction) return `tracking ${tAction}`;
    }
    return undefined;
  }
  if (toolName === "session_wait") {
    const timeoutMs = args.timeoutMs;
    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const dur = formatDurationMs(timeoutMs);
      return dur ? `wait ${dur}` : undefined;
    }
    return undefined;
  }
  if (toolName === "node_recover") {
    const opRef = text(args.operationRef);
    if (action && opRef) return `${action} ${opRef.slice(0, 16)}`;
    if (action) return action;
    if (opRef) return opRef.slice(0, 16);
    return undefined;
  }
  if (toolName === "node_upload" || toolName === "node_download") {
    return text(args.remotePath) || undefined;
  }

  const command = text(args.command);
  const program = text(args.program);
  if (command || program) {
    const argv = Array.isArray(args.args) ? args.args.filter((arg) => typeof arg === "string") : [];
    const line = command || [program, ...argv].join(" ");
    return toolName === "node_exec" ? `$ ${line}` : line;
  }
  if (toolName === "node_bg" && action === "start") return action;
  return path || undefined;
}

export function reportsBackgroundRunning(details: Record<string, unknown>): boolean {
  if (details.status === undefined) return details.backgrounded === true;
  return details.status === "running" && (details.backgrounded === true || Boolean(text(details.bgId)));
}

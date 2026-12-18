function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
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

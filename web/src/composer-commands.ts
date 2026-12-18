import type { BrainNodeInfo } from "./brain-api.ts";

export type SlashCommandId = "new" | "nodes" | "model" | "compact" | "clear" | "abort" | "settings";

export interface SlashCommandDef {
  id: SlashCommandId;
  name: string;
  description: string;
  requiresRunning?: boolean;
  requiresIdle?: boolean;
  acceptsArgs?: boolean;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { id: "new", name: "new", description: "Start a new session" },
  { id: "nodes", name: "nodes", description: "Open Nodes drawer" },
  { id: "model", name: "model", description: "Switch session model" },
  { id: "compact", name: "compact", description: "Compact earlier conversation context", requiresIdle: true, acceptsArgs: true },
  { id: "clear", name: "clear", description: "Clear queued messages" },
  { id: "abort", name: "abort", description: "Abort the running turn", requiresRunning: true },
  { id: "settings", name: "settings", description: "Open Settings (Providers / Connection)" },
];

export type ComposerTrigger =
  | { kind: "slash"; query: string; start: number; end: number; key: string }
  | { kind: "node"; query: string; start: number; end: number; key: string };

export function detectComposerTrigger(
  text: string,
  cursorPos: number,
  opts?: { hasImages?: boolean },
): ComposerTrigger | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const clamped = Number.isFinite(cursorPos) ? Math.max(0, Math.min(text.length, Math.floor(cursorPos))) : text.length;
  const beforeCursor = text.slice(0, clamped);

  if (!opts?.hasImages && clamped >= 1 && beforeCursor.startsWith("/") && !/\s/.test(text)) {
    const query = beforeCursor.slice(1);
    return {
      kind: "slash",
      query,
      start: 0,
      end: clamped,
      key: `slash:0:${query}`,
    };
  }

  for (let i = clamped - 1; i >= 0; i -= 1) {
    const ch = beforeCursor[i];
    if (ch === "@") {
      if (i === 0 || /\s/.test(beforeCursor[i - 1])) {
        const query = beforeCursor.slice(i + 1);
        return {
          kind: "node",
          query,
          start: i,
          end: clamped,
          key: `node:${i}:${query}`,
        };
      }
      return null;
    }
    if (/\s/.test(ch) || ch === "/") {
      return null;
    }
  }

  return null;
}

export function filterSlashCommands(
  query: string,
  ctx: { isRunning: boolean },
): SlashCommandDef[] {
  const q = query.trim().toLowerCase();
  return SLASH_COMMANDS.filter((cmd) => {
    if (cmd.requiresRunning && !ctx.isRunning) return false;
    if (cmd.requiresIdle && ctx.isRunning) return false;
    if (!q) return true;
    return cmd.name.toLowerCase().includes(q) || cmd.description.toLowerCase().includes(q);
  });
}

export function matchExactSlashCommand(
  text: string,
  ctx: { isRunning: boolean; hasImages?: boolean },
): { command: SlashCommandDef; available: boolean; args?: string; unavailableReason?: string } | null {
  if (ctx.hasImages) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const wsMatch = /\s/.exec(trimmed);
  const name = (wsMatch ? trimmed.slice(1, wsMatch.index) : trimmed.slice(1)).toLowerCase();
  if (!name) return null;
  const command = SLASH_COMMANDS.find((cmd) => cmd.name.toLowerCase() === name);
  if (!command) return null;
  const rawArgs = wsMatch ? trimmed.slice(wsMatch.index).trim() : "";
  if (rawArgs && !command.acceptsArgs) return null;
  const available =
    (!command.requiresRunning || ctx.isRunning) &&
    (!command.requiresIdle || !ctx.isRunning);
  const unavailableReason = !available
    ? command.requiresRunning
      ? "No active turn to abort."
      : "Wait for the active turn to finish before compacting."
    : undefined;
  return {
    command,
    available,
    ...(rawArgs ? { args: rawArgs } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export function filterNodeMentions(
  nodes: readonly BrainNodeInfo[],
  query: string,
): BrainNodeInfo[] {
  const q = query.trim().toLowerCase();
  const filtered = nodes.filter((node) => {
    if (!q) return true;
    const fields = [
      node.name,
      node.url,
      node.health?.hostname,
      node.health?.os,
      node.health?.arch,
    ];
    return fields.some((val) => typeof val === "string" && val.toLowerCase().includes(q));
  });
  return filtered.sort((a, b) => {
    const onlineDiff = (b.online ? 1 : 0) - (a.online ? 1 : 0);
    if (onlineDiff !== 0) return onlineDiff;
    return a.name.localeCompare(b.name);
  });
}

export function applyNodeMention(
  text: string,
  trigger: { start: number; end: number },
  nodeName: string,
): { nextText: string; nextCursor: number } {
  const prefix = text.slice(0, trigger.start);
  const suffix = text.slice(trigger.end);
  const hasTrailingSpace = suffix.startsWith(" ");
  const inserted = `@${nodeName}${hasTrailingSpace ? "" : " "}`;
  const nextText = `${prefix}${inserted}${suffix}`;
  const nextCursor = trigger.start + 1 + nodeName.length + 1;
  return { nextText, nextCursor };
}

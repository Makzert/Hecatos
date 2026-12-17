import { randomUUID } from "node:crypto";
import type { BrainRecoveryView } from "./http-stage-store.ts";

/**
 * AG-UI-style canonical event union emitted by BrainHostServer on
 * `GET /sessions/:id/events`. Every event carries optional Raft metadata
 * (`sequence`, `index`, `activationId`) so thin clients (CLI & assistant-ui)
 * can stream live deltas and reconcile cleanly against Raft-committed truth.
 */
export interface AgUiEventBase {
  type: string;
  timestamp: number;
  sessionId: string;
  sequence?: number;
  index?: number;
  activationId?: string;
}

export interface AgUiStateSnapshotEvent extends AgUiEventBase {
  type: "STATE_SNAPSHOT";
  snapshot: {
    sessionId: string;
    index: number;
    activationId?: string;
    leadership: unknown;
    viewStamp: unknown;
    runtime: unknown;
    config: Record<string, any>;
    history: { head: number; entries: unknown[] };
    queue: unknown;
  };
}

export interface AgUiRunStartedEvent extends AgUiEventBase {
  type: "RUN_STARTED";
  threadId: string;
  runId: string;
}

export interface AgUiRunFinishedEvent extends AgUiEventBase {
  type: "RUN_FINISHED";
  threadId: string;
  runId: string;
  recovering?: boolean;
}

export interface AgUiRunErrorEvent extends AgUiEventBase {
  type: "RUN_ERROR";
  message: string;
  code?: string;
}

export interface AgUiTextMessageStartEvent extends AgUiEventBase {
  type: "TEXT_MESSAGE_START";
  messageId: string;
  role: "assistant";
}

export interface AgUiTextMessageContentEvent extends AgUiEventBase {
  type: "TEXT_MESSAGE_CONTENT";
  messageId: string;
  delta: string;
}

export interface AgUiTextMessageEndEvent extends AgUiEventBase {
  type: "TEXT_MESSAGE_END";
  messageId: string;
}

export interface AgUiThinkingStartEvent extends AgUiEventBase {
  type: "THINKING_TEXT_MESSAGE_START";
  messageId: string;
}

export interface AgUiThinkingContentEvent extends AgUiEventBase {
  type: "THINKING_TEXT_MESSAGE_CONTENT";
  messageId: string;
  delta: string;
}

export interface AgUiThinkingEndEvent extends AgUiEventBase {
  type: "THINKING_TEXT_MESSAGE_END";
  messageId: string;
}

export interface AgUiToolCallStartEvent extends AgUiEventBase {
  type: "TOOL_CALL_START";
  toolCallId: string;
  toolCallName: string;
  parentMessageId?: string;
}

export interface AgUiToolCallArgsEvent extends AgUiEventBase {
  type: "TOOL_CALL_ARGS";
  toolCallId: string;
  delta: string;
}

export interface AgUiToolCallEndEvent extends AgUiEventBase {
  type: "TOOL_CALL_END";
  toolCallId: string;
}

export interface AgUiToolCallResultEvent extends AgUiEventBase {
  type: "TOOL_CALL_RESULT";
  messageId: string;
  toolCallId: string;
  toolCallName: string;
  role: "tool";
  content: string;
  isError: boolean;
  result: unknown;
}

export interface AgUiCustomEvent extends AgUiEventBase {
  type: "CUSTOM";
  name: string;
  value: unknown;
}

export type AgUiEvent =
  | AgUiStateSnapshotEvent
  | AgUiRunStartedEvent
  | AgUiRunFinishedEvent
  | AgUiRunErrorEvent
  | AgUiTextMessageStartEvent
  | AgUiTextMessageContentEvent
  | AgUiTextMessageEndEvent
  | AgUiThinkingStartEvent
  | AgUiThinkingContentEvent
  | AgUiThinkingEndEvent
  | AgUiToolCallStartEvent
  | AgUiToolCallArgsEvent
  | AgUiToolCallEndEvent
  | AgUiToolCallResultEvent
  | AgUiCustomEvent;

export function buildAgUiStateSnapshot(
  sessionId: string,
  view: BrainRecoveryView,
  captured: { viewStamp: unknown; runtime: unknown; config: Record<string, any> },
  activationId?: string,
): AgUiStateSnapshotEvent {
  return {
    type: "STATE_SNAPSHOT",
    timestamp: Date.now(),
    sessionId,
    index: view.index,
    activationId,
    snapshot: {
      sessionId,
      index: view.index,
      activationId,
      leadership: view.leadership,
      viewStamp: captured.viewStamp,
      runtime: captured.runtime,
      config: captured.config,
      history: view.history,
      queue: view.queue,
    },
  };
}

function toolResultText(result: any): string {
  if (!result || typeof result !== "object") return typeof result === "string" ? result : "";
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
  }
  return "";
}

/**
 * Stateful per-connection translator from ManagedBrainHost events to AG-UI events.
 */
export function createAgUiEventTranslator(sessionId: string) {
  let runId = "";
  let currentMessageId = "";
  let textOpen = false;
  let thinkingOpen = false;
  const startedToolCalls = new Map<string, string>();
  const toolCallIdByIndex = new Map<number, string>();

  function base(raw: any): Omit<AgUiEventBase, "type"> {
    return {
      timestamp: Date.now(),
      sessionId,
      ...(typeof raw?.sequence === "number" ? { sequence: raw.sequence } : {}),
      ...(typeof raw?.index === "number" ? { index: raw.index } : {}),
      ...(typeof raw?.leadership === "string" ? { activationId: raw.leadership } : {}),
    };
  }

  function ensureMessageId(): string {
    if (!currentMessageId) currentMessageId = `msg-${randomUUID()}`;
    return currentMessageId;
  }

  function closeOpenStreams(meta: Omit<AgUiEventBase, "type">, out: AgUiEvent[]): void {
    if (textOpen && currentMessageId) {
      out.push({ ...meta, type: "TEXT_MESSAGE_END", messageId: currentMessageId });
      textOpen = false;
    }
    if (thinkingOpen && currentMessageId) {
      out.push({ ...meta, type: "THINKING_TEXT_MESSAGE_END", messageId: currentMessageId });
      thinkingOpen = false;
    }
  }

  return {
    translate(raw: any): AgUiEvent[] {
      if (!raw || typeof raw !== "object") return [];
      const meta = base(raw);
      const out: AgUiEvent[] = [];

      if (raw.type === "agent_start") {
        runId = `run-${randomUUID()}`;
        out.push({ ...meta, type: "RUN_STARTED", threadId: sessionId, runId });
        return out;
      }

      if (raw.type === "message_start") {
        currentMessageId = `msg-${randomUUID()}`;
        textOpen = false;
        thinkingOpen = false;
        startedToolCalls.clear();
        toolCallIdByIndex.clear();
        return out;
      }

      if (raw.type === "message_update" && raw.assistantMessageEvent) {
        const ev = raw.assistantMessageEvent as any;
        const msgId = ensureMessageId();
        if (ev.type === "text_start") {
          if (!textOpen) {
            textOpen = true;
            out.push({ ...meta, type: "TEXT_MESSAGE_START", messageId: msgId, role: "assistant" });
          }
        } else if (ev.type === "text_delta" && typeof ev.delta === "string") {
          if (!textOpen) {
            textOpen = true;
            out.push({ ...meta, type: "TEXT_MESSAGE_START", messageId: msgId, role: "assistant" });
          }
          out.push({ ...meta, type: "TEXT_MESSAGE_CONTENT", messageId: msgId, delta: ev.delta });
        } else if (ev.type === "text_end") {
          if (textOpen) {
            textOpen = false;
            out.push({ ...meta, type: "TEXT_MESSAGE_END", messageId: msgId });
          }
        } else if (ev.type === "thinking_start") {
          if (!thinkingOpen) {
            thinkingOpen = true;
            out.push({ ...meta, type: "THINKING_TEXT_MESSAGE_START", messageId: msgId });
          }
        } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
          if (!thinkingOpen) {
            thinkingOpen = true;
            out.push({ ...meta, type: "THINKING_TEXT_MESSAGE_START", messageId: msgId });
          }
          out.push({ ...meta, type: "THINKING_TEXT_MESSAGE_CONTENT", messageId: msgId, delta: ev.delta });
        } else if (ev.type === "thinking_end") {
          if (thinkingOpen) {
            thinkingOpen = false;
            out.push({ ...meta, type: "THINKING_TEXT_MESSAGE_END", messageId: msgId });
          }
        } else if (ev.type === "toolcall_start") {
          const block = Array.isArray(ev.partial?.content) ? ev.partial.content[ev.contentIndex] : undefined;
          const tcId = typeof block?.id === "string" && block.id ? block.id : "";
          const tcName = typeof block?.name === "string" ? block.name : "";
          if (tcId) {
            toolCallIdByIndex.set(ev.contentIndex ?? 0, tcId);
            if (!startedToolCalls.has(tcId)) {
              startedToolCalls.set(tcId, tcName);
              out.push({
                ...meta,
                type: "TOOL_CALL_START",
                toolCallId: tcId,
                toolCallName: tcName,
                parentMessageId: msgId,
              });
            }
          }
        } else if (ev.type === "toolcall_delta" && typeof ev.delta === "string") {
          const block = Array.isArray(ev.partial?.content) ? ev.partial.content[ev.contentIndex] : undefined;
          let tcId = toolCallIdByIndex.get(ev.contentIndex ?? 0);
          if (!tcId && typeof block?.id === "string" && block.id) {
            const resolvedId: string = block.id;
            tcId = resolvedId;
            toolCallIdByIndex.set(ev.contentIndex ?? 0, resolvedId);
            const tcName = typeof block?.name === "string" ? block.name : "";
            if (!startedToolCalls.has(resolvedId)) {
              startedToolCalls.set(resolvedId, tcName);
              out.push({
                ...meta,
                type: "TOOL_CALL_START",
                toolCallId: resolvedId,
                toolCallName: tcName,
                parentMessageId: msgId,
              });
            }
          }
          if (tcId) {
            out.push({ ...meta, type: "TOOL_CALL_ARGS", toolCallId: tcId, delta: ev.delta });
          }
        } else if (ev.type === "toolcall_end") {
          const mappedId = toolCallIdByIndex.get(ev.contentIndex ?? 0);
          const tcId = mappedId ?? (typeof ev.toolCall?.id === "string" ? ev.toolCall.id : "");
          if (tcId) {
            if (!startedToolCalls.has(tcId)) {
              const tcName = typeof ev.toolCall?.name === "string" ? ev.toolCall.name : "";
              startedToolCalls.set(tcId, tcName);
              out.push({
                ...meta,
                type: "TOOL_CALL_START",
                toolCallId: tcId,
                toolCallName: tcName,
                parentMessageId: msgId,
              });
              if (ev.toolCall?.arguments !== undefined) {
                out.push({ ...meta, type: "TOOL_CALL_ARGS", toolCallId: tcId, delta: JSON.stringify(ev.toolCall.arguments) });
              }
            }
            out.push({ ...meta, type: "TOOL_CALL_END", toolCallId: tcId });
          }
        }
        return out;
      }

      if (raw.type === "tool_execution_start") {
        const tcId = String(raw.toolCallId ?? "");
        const tcName = String(raw.toolName ?? "");
        if (tcId && !startedToolCalls.has(tcId)) {
          startedToolCalls.set(tcId, tcName);
          out.push({
            ...meta,
            type: "TOOL_CALL_START",
            toolCallId: tcId,
            toolCallName: tcName,
            ...(currentMessageId ? { parentMessageId: currentMessageId } : {}),
          });
          if (raw.args !== undefined) {
            out.push({ ...meta, type: "TOOL_CALL_ARGS", toolCallId: tcId, delta: JSON.stringify(raw.args) });
          }
          out.push({ ...meta, type: "TOOL_CALL_END", toolCallId: tcId });
        }
        out.push({
          ...meta,
          type: "CUSTOM",
          name: "tool_execution_start",
          value: { toolCallId: tcId, toolName: tcName, args: raw.args },
        });
        return out;
      }

      if (raw.type === "tool_execution_update") {
        out.push({
          ...meta,
          type: "CUSTOM",
          name: "tool_execution_update",
          value: {
            toolCallId: raw.toolCallId,
            toolName: raw.toolName,
            partialResult: raw.partialResult,
          },
        });
        return out;
      }

      if (raw.type === "tool_execution_end") {
        const tcId = String(raw.toolCallId ?? "");
        const tcName = String(raw.toolName ?? startedToolCalls.get(tcId) ?? "");
        startedToolCalls.delete(tcId);
        out.push({
          ...meta,
          type: "TOOL_CALL_RESULT",
          messageId: `tool-result-${tcId || randomUUID()}`,
          toolCallId: tcId,
          toolCallName: tcName,
          role: "tool",
          content: toolResultText(raw.result),
          isError: Boolean(raw.isError),
          result: raw.result,
        });
        return out;
      }

      if (raw.type === "message_end") {
        closeOpenStreams(meta, out);
        currentMessageId = "";
        out.push({
          ...meta,
          type: "CUSTOM",
          name: "message_committed",
          value: {
            message: raw.message,
            messageId: raw.messageId,
            stageId: raw.stageId,
            itemId: raw.itemId,
            index: raw.index,
          },
        });
        if (raw.message?.role === "assistant" && raw.message?.stopReason === "error") {
          out.push({
            ...meta,
            type: "RUN_ERROR",
            message: String(raw.message.errorMessage || "LLM request failed"),
            code: "llm_error",
          });
        }
        return out;
      }

      if (raw.type === "agent_end") {
        closeOpenStreams(meta, out);
        startedToolCalls.clear();
        toolCallIdByIndex.clear();
        out.push({
          ...meta,
          type: "RUN_FINISHED",
          threadId: sessionId,
          runId: runId || `run-${randomUUID()}`,
          ...(typeof raw.recovering === "boolean" ? { recovering: raw.recovering } : {}),
        });
        runId = "";
        return out;
      }

      if (raw.type === "host_error") {
        out.push({ ...meta, type: "RUN_ERROR", message: String(raw.error ?? "Brain host error") });
        return out;
      }

      if (raw.type === "user_queue_changed") {
        out.push({ ...meta, type: "CUSTOM", name: "user_queue_changed", value: raw.change });
        return out;
      }

      if (raw.type === "operation_unknown") {
        out.push({
          ...meta,
          type: "CUSTOM",
          name: "operation_unknown",
          value: { operationRef: raw.operationRef },
        });
        return out;
      }

      if (raw.type === "recovery_state_changed" && typeof raw.recovering === "boolean") {
        out.push({
          ...meta,
          type: "CUSTOM",
          name: "recovery_state_changed",
          value: { recovering: raw.recovering },
        });
        return out;
      }

      return out;
    },
  };
}

export interface AgUiSessionSummaryChange {
  sessionId: string;
  reason: "created" | "deleted" | "config" | "run_started" | "run_finished" | "recovering" | "queue" | "message";
  isStreaming?: boolean;
  recovering?: boolean;
  hasPendingQueue?: boolean;
  title?: string | null;
  modified?: number;
  messageDelta?: number;
  firstMessage?: string;
  deleted?: boolean;
}

const MAX_SUMMARY_TITLE_CODEPOINTS = 80;
const MAX_SUMMARY_FIRST_MESSAGE_CODEPOINTS = 120;

function sanitizeSummaryTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed.slice(0, MAX_SUMMARY_TITLE_CODEPOINTS * 2))
    .slice(0, MAX_SUMMARY_TITLE_CODEPOINTS)
    .join("");
}

function extractUserFirstMessageSnippet(message: any): string | undefined {
  if (!message || typeof message !== "object" || message.role !== "user") return undefined;
  let text = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    text = message.content
      .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join(" ");
  }
  const lead = text.trimStart();
  if (!lead) return undefined;
  const snippet = Array.from(lead.slice(0, MAX_SUMMARY_FIRST_MESSAGE_CODEPOINTS * 2))
    .slice(0, MAX_SUMMARY_FIRST_MESSAGE_CODEPOINTS)
    .join("")
    .trimEnd();
  return snippet || undefined;
}

/**
 * Translate allowlisted coarse host lifecycle events into compact AG-UI
 * `session_summary_changed` frames for `?watchSessions=1` subscribers.
 * Strictly ignores token deltas, tool execution chunks, and uncommitted messages.
 */
export function translateCrossSessionEvent(raw: any, activationId?: string): AgUiCustomEvent | null {
  if (!raw || typeof raw !== "object" || typeof raw.sessionId !== "string" || !raw.sessionId) {
    return null;
  }
  const targetSessionId = raw.sessionId;
  let value: AgUiSessionSummaryChange | null = null;

  switch (raw.type) {
    case "session_created": {
      const title = sanitizeSummaryTitle(raw.config?.title);
      value = {
        sessionId: targetSessionId,
        reason: "created",
        ...(title ? { title } : {}),
      };
      break;
    }
    case "session_deleted": {
      value = {
        sessionId: targetSessionId,
        reason: "deleted",
        deleted: true,
      };
      break;
    }
    case "session_config_changed": {
      const title = raw.title === null ? null : sanitizeSummaryTitle(raw.title) ?? null;
      value = {
        sessionId: targetSessionId,
        reason: "config",
        title,
      };
      break;
    }
    case "agent_start": {
      value = {
        sessionId: targetSessionId,
        reason: "run_started",
        isStreaming: true,
      };
      break;
    }
    case "agent_end": {
      value = {
        sessionId: targetSessionId,
        reason: "run_finished",
        isStreaming: false,
        ...(typeof raw.recovering === "boolean" ? { recovering: raw.recovering } : {}),
      };
      break;
    }
    case "recovery_state_changed": {
      if (typeof raw.recovering !== "boolean") return null;
      value = {
        sessionId: targetSessionId,
        reason: "recovering",
        recovering: raw.recovering,
      };
      break;
    }
    case "operation_unknown": {
      value = {
        sessionId: targetSessionId,
        reason: "recovering",
        recovering: true,
      };
      break;
    }
    case "user_queue_changed": {
      const action = raw.change?.action;
      if (action === "enqueue") {
        value = { sessionId: targetSessionId, reason: "queue", hasPendingQueue: true };
      } else if (action === "clear") {
        value = { sessionId: targetSessionId, reason: "queue", hasPendingQueue: false };
      } else if (action === "take") {
        value = { sessionId: targetSessionId, reason: "queue" };
      } else {
        return null;
      }
      break;
    }
    case "message_end": {
      // Strictly ignore uncommitted/aborted messages without a formal messageId.
      if (typeof raw.messageId !== "string" || !raw.messageId) return null;
      const msg = raw.message;
      const ts = typeof msg?.timestamp === "number" && Number.isFinite(msg.timestamp) && msg.timestamp > 0
        ? msg.timestamp
        : undefined;
      const firstMessage = extractUserFirstMessageSnippet(msg);
      value = {
        sessionId: targetSessionId,
        reason: "message",
        messageDelta: 1,
        ...(ts !== undefined ? { modified: ts } : {}),
        ...(firstMessage ? { firstMessage } : {}),
      };
      break;
    }
    default:
      return null;
  }

  return {
    type: "CUSTOM",
    name: "session_summary_changed",
    timestamp: Date.now(),
    sessionId: targetSessionId,
    ...(activationId ? { activationId } : {}),
    value,
  };
}

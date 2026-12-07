import type { ThreadMessageLike } from "@assistant-ui/react";

export interface ToolCallView {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  argsText?: string;
  partialText?: string;
  result?: unknown;
  isError?: boolean;
}

export interface HecatosUiMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt?: number;
  text: string;
  thinking?: string;
  customType?: string;
  toolCalls: ToolCallView[];
  streaming?: boolean;
}

export const MAX_SEEN_MESSAGE_IDS = 4096;

export interface SessionViewStamp {
  sessionId?: string;
  activationId?: string;
  branchHead?: number;
  runtimeSeq?: number;
  observedIndex?: number;
}

export interface SessionUiState {
  sessionId: string;
  activationId?: string;
  viewStamp?: SessionViewStamp;
  index: number;
  isRunning: boolean;
  recovering: boolean;
  model?: { provider: string; id: string; name?: string };
  thinkingLevel: string;
  committed: any[];
  streamingMessage?: HecatosUiMessage;
  liveToolPartials: Record<string, string>;
  lastError?: string;
  seenMessageIds: Set<string>;
}

export function recordSeenMessageId(set: Set<string>, id: string): void {
  if (set.has(id)) return;
  while (set.size >= MAX_SEEN_MESSAGE_IDS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(id);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function withObservedIndex(state: SessionUiState, candidateIndex: unknown): SessionUiState {
  if (typeof candidateIndex !== "number" || !Number.isFinite(candidateIndex)) return state;
  const prevObserved = state.viewStamp?.observedIndex ?? state.index;
  const nextObserved = Math.max(prevObserved, candidateIndex);
  if (state.viewStamp && state.viewStamp.observedIndex === nextObserved) {
    return state;
  }
  return {
    ...state,
    viewStamp: {
      ...(state.viewStamp ?? {
        sessionId: state.sessionId,
        ...(state.activationId ? { activationId: state.activationId } : {}),
      }),
      observedIndex: nextObserved,
    },
  };
}

export function createInitialSessionState(sessionId: string): SessionUiState {
  return {
    sessionId,
    index: 0,
    isRunning: false,
    recovering: false,
    thinkingLevel: "off",
    committed: [],
    liveToolPartials: {},
    seenMessageIds: new Set<string>(),
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n");
}

function extractThinkingContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((p: any) => p && p.type === "thinking" && typeof p.thinking === "string")
    .map((p: any) => p.thinking)
    .join("\n");
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Still streaming partial JSON args
  }
  return {};
}

/**
 * True only when `toolCallId` is an unresolved (in-flight) tool call in the
 * committed history — i.e., no subsequent committed `toolResult` has closed it.
 * Completed historical calls with the same reused provider ID do not suppress a new turn.
 */
function hasUnresolvedCommittedToolCall(committed: any[], toolCallId: string): boolean {
  if (!toolCallId) return false;
  for (let i = committed.length - 1; i >= 0; i--) {
    const msg = committed[i];
    if (msg?.role === "toolResult" && String(msg.toolCallId ?? "") === toolCallId) {
      return false;
    }
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      if (msg.content.some((b: any) => b?.type === "toolCall" && String(b.id ?? "") === toolCallId)) {
        return true;
      }
    }
  }
  return false;
}

export function applyAgUiEvent(state: SessionUiState, ev: any): SessionUiState {
  if (!ev || typeof ev !== "object") return state;

  if (ev.type === "STATE_SNAPSHOT" && ev.snapshot) {
    const snap = ev.snapshot;
    const rawStamp =
      snap.viewStamp && typeof snap.viewStamp === "object" && !Array.isArray(snap.viewStamp)
        ? snap.viewStamp
        : undefined;
    const nextActivationId =
      nonEmptyString(snap.activationId) ??
      nonEmptyString(rawStamp?.activationId) ??
      nonEmptyString(ev.activationId);
    const nextIndex =
      typeof snap.index === "number" && Number.isFinite(snap.index)
        ? snap.index
        : typeof ev.index === "number" && Number.isFinite(ev.index)
          ? ev.index
          : state.index;
    if (
      state.activationId &&
      nextActivationId &&
      state.activationId === nextActivationId &&
      nextIndex < state.index
    ) {
      return state;
    }
    const nextSessionId = snap.sessionId ?? state.sessionId;
    const stampActivationId = nonEmptyString(rawStamp?.activationId) ?? nextActivationId;
    const nextViewStamp: SessionViewStamp = {
      sessionId: typeof rawStamp?.sessionId === "string" ? rawStamp.sessionId : nextSessionId,
      ...(stampActivationId ? { activationId: stampActivationId } : {}),
      ...(typeof rawStamp?.branchHead === "number" ? { branchHead: rawStamp.branchHead } : {}),
      ...(typeof rawStamp?.runtimeSeq === "number" ? { runtimeSeq: rawStamp.runtimeSeq } : {}),
      observedIndex: nextIndex,
    };
    const runtime = snap.runtime ?? {};
    const cfg = snap.config ?? {};
    const model = runtime.model ?? cfg.model;
    return {
      sessionId: nextSessionId,
      activationId: nextActivationId,
      viewStamp: nextViewStamp,
      index: nextIndex,
      isRunning: Boolean(runtime.isStreaming),
      recovering: Boolean(runtime.recovering),
      model: model?.provider && model?.id ? { provider: model.provider, id: model.id, name: model.name } : undefined,
      thinkingLevel: runtime.thinkingLevel ?? cfg.thinkingLevel ?? "off",
      committed: Array.isArray(snap.history?.entries) ? [...snap.history.entries] : [],
      streamingMessage: undefined,
      liveToolPartials: {},
      lastError: undefined,
      seenMessageIds: new Set<string>(),
    };
  }

  if (
    state.activationId &&
    typeof ev.activationId === "string" &&
    ev.activationId.length > 0 &&
    ev.activationId !== state.activationId
  ) {
    return state;
  }

  return withObservedIndex(applyLiveAgUiEvent(state, ev), ev.index);
}

function applyLiveAgUiEvent(state: SessionUiState, ev: any): SessionUiState {
  if (ev.type === "RUN_STARTED") {
    return {
      ...state,
      isRunning: true,
      lastError: undefined,
    };
  }

  if (ev.type === "THINKING_TEXT_MESSAGE_START") {
    const cur = state.streamingMessage ?? {
      id: ev.messageId || `stream-${Date.now()}`,
      role: "assistant" as const,
      text: "",
      thinking: "",
      toolCalls: [],
      streaming: true,
    };
    return { ...state, isRunning: true, streamingMessage: cur };
  }

  if (ev.type === "THINKING_TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
    const cur = state.streamingMessage ?? {
      id: ev.messageId || `stream-${Date.now()}`,
      role: "assistant" as const,
      text: "",
      thinking: "",
      toolCalls: [],
      streaming: true,
    };
    return {
      ...state,
      isRunning: true,
      streamingMessage: { ...cur, thinking: (cur.thinking ?? "") + ev.delta },
    };
  }

  if (ev.type === "TEXT_MESSAGE_START") {
    const cur = state.streamingMessage ?? {
      id: ev.messageId || `stream-${Date.now()}`,
      role: "assistant" as const,
      text: "",
      toolCalls: [],
      streaming: true,
    };
    return { ...state, isRunning: true, streamingMessage: cur };
  }

  if (ev.type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
    const cur = state.streamingMessage ?? {
      id: ev.messageId || `stream-${Date.now()}`,
      role: "assistant" as const,
      text: "",
      toolCalls: [],
      streaming: true,
    };
    return {
      ...state,
      isRunning: true,
      streamingMessage: { ...cur, text: cur.text + ev.delta },
    };
  }

  if (ev.type === "TOOL_CALL_START") {
    if (!state.streamingMessage && hasUnresolvedCommittedToolCall(state.committed, String(ev.toolCallId ?? ""))) {
      return state;
    }
    const cur = state.streamingMessage ?? {
      id: ev.parentMessageId || `stream-${Date.now()}`,
      role: "assistant" as const,
      text: "",
      toolCalls: [],
      streaming: true,
    };
    if (cur.toolCalls.some((t) => t.toolCallId === ev.toolCallId)) {
      return state;
    }
    return {
      ...state,
      isRunning: true,
      streamingMessage: {
        ...cur,
        toolCalls: [
          ...cur.toolCalls,
          { toolCallId: ev.toolCallId, toolName: ev.toolCallName || "tool", args: {}, argsText: "" },
        ],
      },
    };
  }

  if (ev.type === "TOOL_CALL_ARGS" && typeof ev.delta === "string") {
    const cur = state.streamingMessage;
    if (!cur) return state;
    return {
      ...state,
      streamingMessage: {
        ...cur,
        toolCalls: cur.toolCalls.map((t) => {
          if (t.toolCallId !== ev.toolCallId) return t;
          const nextText = (t.argsText ?? "") + ev.delta;
          return { ...t, argsText: nextText, args: safeJsonParseObject(nextText) };
        }),
      },
    };
  }

  if (ev.type === "CUSTOM" && ev.name === "tool_execution_start") {
    const v = ev.value ?? {};
    const cur = state.streamingMessage;
    if (!cur) return state;
    const exists = cur.toolCalls.some((t) => t.toolCallId === v.toolCallId);
    const updatedCalls = exists
      ? cur.toolCalls.map((t) =>
          t.toolCallId === v.toolCallId
            ? {
                ...t,
                toolName: v.toolName || t.toolName,
                args: v.args && typeof v.args === "object" ? v.args : t.args,
              }
            : t,
        )
      : [
          ...cur.toolCalls,
          {
            toolCallId: String(v.toolCallId ?? ""),
            toolName: String(v.toolName ?? "tool"),
            args: v.args && typeof v.args === "object" ? v.args : {},
          },
        ];
    return { ...state, streamingMessage: { ...cur, toolCalls: updatedCalls } };
  }

  if (ev.type === "CUSTOM" && ev.name === "tool_execution_update") {
    const v = ev.value ?? {};
    const tcId = String(v.toolCallId ?? "");
    if (!tcId) return state;
    const text = extractTextContent(v.partialResult?.content);
    return {
      ...state,
      liveToolPartials: { ...state.liveToolPartials, [tcId]: text },
    };
  }

  if (ev.type === "TOOL_CALL_RESULT") {
    const nextPartials = { ...state.liveToolPartials };
    delete nextPartials[ev.toolCallId];
    if (!state.streamingMessage) {
      return { ...state, liveToolPartials: nextPartials };
    }
    return {
      ...state,
      liveToolPartials: nextPartials,
      streamingMessage: {
        ...state.streamingMessage,
        toolCalls: state.streamingMessage.toolCalls.map((t) =>
          t.toolCallId === ev.toolCallId
            ? { ...t, result: ev.result ?? ev.content, isError: Boolean(ev.isError) }
            : t,
        ),
      },
    };
  }

  if (ev.type === "CUSTOM" && ev.name === "message_committed") {
    const val = ev.value ?? {};
    const msg = val.message;
    if (!msg || typeof msg !== "object") return state;
    const messageId = typeof val.messageId === "string" ? val.messageId : undefined;
    const nextSeen = new Set(state.seenMessageIds);
    if (messageId) {
      if (nextSeen.has(messageId)) return state;
      recordSeenMessageId(nextSeen, messageId);
    }
    const clearStreaming = msg.role === "assistant";
    const nextState: SessionUiState = {
      ...state,
      index:
        typeof val.index === "number" && Number.isFinite(val.index)
          ? Math.max(state.index, val.index)
          : state.index,
      committed: [...state.committed, msg],
      streamingMessage: clearStreaming ? undefined : state.streamingMessage,
      seenMessageIds: nextSeen,
    };
    return withObservedIndex(nextState, val.index);
  }

  if (ev.type === "RUN_ERROR") {
    return {
      ...state,
      isRunning: false,
      lastError: String(ev.message ?? "Unknown Brain error"),
    };
  }

  if (ev.type === "RUN_FINISHED") {
    return {
      ...state,
      isRunning: false,
      streamingMessage: undefined,
      liveToolPartials: {},
    };
  }

  return state;
}

/**
 * Project committed Raft history + live streaming state into assistant-ui messages.
 * ToolResult entries are merged onto their corresponding assistant toolCall parts.
 */
export function buildUiMessages(state: SessionUiState): HecatosUiMessage[] {
  const out: HecatosUiMessage[] = [];
  const toolCallIndex = new Map<string, ToolCallView>();

  for (let i = 0; i < state.committed.length; i++) {
    const raw = state.committed[i];
    if (!raw || typeof raw !== "object") continue;

    if (raw.role === "user") {
      out.push({
        id: `committed-${i}`,
        role: "user",
        createdAt: typeof raw.timestamp === "number" ? raw.timestamp : undefined,
        text: extractTextContent(raw.content),
        toolCalls: [],
      });
      continue;
    }

    if (raw.role === "assistant") {
      const toolCalls: ToolCallView[] = [];
      if (Array.isArray(raw.content)) {
        for (const block of raw.content) {
          if (block && block.type === "toolCall") {
            const tc: ToolCallView = {
              toolCallId: String(block.id ?? `tc-${i}-${toolCalls.length}`),
              toolName: String(block.name ?? "tool"),
              args: block.arguments && typeof block.arguments === "object" ? block.arguments : {},
              partialText: state.liveToolPartials[String(block.id ?? "")],
            };
            toolCalls.push(tc);
            toolCallIndex.set(tc.toolCallId, tc);
          }
        }
      }
      const extractedText = extractTextContent(raw.content);
      const displayText =
        !extractedText && raw.stopReason === "error"
          ? `[Error] ${String(raw.errorMessage || "LLM request failed")}`
          : extractedText;
      out.push({
        id: `committed-${i}`,
        role: "assistant",
        createdAt: typeof raw.timestamp === "number" ? raw.timestamp : undefined,
        text: displayText,
        thinking: extractThinkingContent(raw.content) || undefined,
        toolCalls,
      });
      continue;
    }

    if (raw.role === "toolResult") {
      const tcId = String(raw.toolCallId ?? "");
      const target = toolCallIndex.get(tcId);
      const payload = {
        content: raw.content,
        details: raw.details,
        isError: Boolean(raw.isError),
      };
      if (target) {
        target.result = payload;
        target.isError = Boolean(raw.isError);
      }
      continue;
    }

    if (raw.role === "custom") {
      const ctype = String(raw.customType ?? "event");
      const text = extractTextContent(raw.content);
      out.push({
        id: `committed-${i}`,
        role: "system",
        createdAt: typeof raw.timestamp === "number" ? raw.timestamp : undefined,
        customType: ctype,
        text: text ? `[${ctype}] ${text}` : `[${ctype}]`,
        toolCalls: [],
      });
    }
  }

  if (state.streamingMessage) {
    const sm = state.streamingMessage;
    out.push({
      ...sm,
      toolCalls: sm.toolCalls.map((t) => ({
        ...t,
        partialText: state.liveToolPartials[t.toolCallId] ?? t.partialText,
      })),
    });
  }

  return out;
}

export function toThreadMessageLike(msg: HecatosUiMessage): ThreadMessageLike {
  if (msg.role === "user") {
    return {
      id: msg.id,
      role: "user",
      createdAt: msg.createdAt ? new Date(msg.createdAt) : undefined,
      content: [{ type: "text", text: msg.text }],
    };
  }
  if (msg.role === "system") {
    return {
      id: msg.id,
      role: "system",
      createdAt: msg.createdAt ? new Date(msg.createdAt) : undefined,
      content: [{ type: "text", text: msg.text }],
    };
  }

  const parts: Exclude<ThreadMessageLike["content"], string>[number][] = [];
  if (msg.thinking) {
    parts.push({ type: "reasoning", text: msg.thinking });
  }
  if (msg.text) {
    parts.push({ type: "text", text: msg.text });
  }
  for (const tc of msg.toolCalls) {
    parts.push({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args as any,
      ...(tc.argsText !== undefined ? { argsText: tc.argsText } : {}),
      ...(tc.result !== undefined
        ? { result: tc.result, isError: tc.isError }
        : tc.partialText
          ? { artifact: { partialText: tc.partialText } }
          : {}),
    });
  }
  if (parts.length === 0) {
    parts.push({ type: "text", text: "" });
  }

  return {
    id: msg.id,
    role: "assistant",
    createdAt: msg.createdAt ? new Date(msg.createdAt) : undefined,
    status: msg.streaming ? { type: "running" } : { type: "complete", reason: "stop" },
    content: parts,
  };
}

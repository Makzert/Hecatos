import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ExternalThreadQueueAdapter,
  type ReasoningMessagePartProps,
  type TextMessagePartProps,
} from "@assistant-ui/react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  SendHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  buildUiMessages,
  toThreadMessageLike,
  type SessionUiState,
  type HecatosUiMessage,
} from "../ag-ui-state.ts";
import type { WebBrainClient } from "../brain-api.ts";
import { HecatosLogo } from "./HecatosLogo.tsx";
import { MarkdownText } from "./MarkdownText.tsx";
import { createHecatosToolFallback } from "./ToolCard.tsx";

const STARTER_PROMPTS = [
  { label: "节点健康体检", prompt: "用 node_status 检查所有已配置节点的健康状态和运行时间。" },
  { label: "查看系统资源", prompt: "在在线节点上检查系统版本、CPU/内存占用和磁盘剩余空间，整理成简洁表格。" },
  { label: "查看部署状态", prompt: "查看 test-linux 上 /opt/hecatos 的服务运行状态。" },
];

function ReasoningBlock({ text, status }: ReasoningMessagePartProps) {
  const isStreaming = status.type === "running";
  const [open, setOpen] = useState(false);
  if (!text) return null;
  const preview = text.replace(/\s+/g, " ").trim().slice(0, 90);
  return (
    <div className="reasoning-block">
      <button type="button" className="reasoning-toggle" onClick={() => setOpen((v) => !v)}>
        <Sparkles size={13} className="reasoning-icon" />
        <span className="reasoning-label">{isStreaming ? "Thinking..." : "Reasoning"}</span>
        {!open && preview && <span className="reasoning-preview">{preview}{text.length > 90 ? "…" : ""}</span>}
        <span className="reasoning-chevron">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  );
}

function AssistantTextPart({ text }: TextMessagePartProps) {
  if (!text) return null;
  return <MarkdownText text={text} />;
}

function UserTextPart({ text }: TextMessagePartProps) {
  return <div className="msg-user-text">{text}</div>;
}

function SystemTextPart({ text }: TextMessagePartProps) {
  return <div className="msg-system-text">{text}</div>;
}

export function HecatosThread({
  client,
  sessionId,
  state,
  onClearQueue,
  onError,
}: {
  client: WebBrainClient;
  sessionId: string;
  state: SessionUiState;
  onClearQueue: () => void;
  onError: (err: unknown | null) => void;
}) {
  const messages = useMemo(() => buildUiMessages(state), [state]);
  const ToolFallback = useMemo(() => createHecatosToolFallback(client, sessionId), [client, sessionId]);
  const mountedRef = useRef(true);
  const pendingOpRef = useRef<{
    sessionId: string;
    text: string;
    lane?: "steer" | "followUp";
    operationId: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    pendingOpRef.current = null;
  }, [sessionId]);

  const sendRawText = useCallback(
    async (text: string, lane?: "steer" | "followUp") => {
      const trimmed = text.trim();
      if (!trimmed) return;
      onError(null);
      const pending = pendingOpRef.current;
      const opId =
        pending &&
        pending.sessionId === sessionId &&
        pending.text === trimmed &&
        pending.lane === lane
          ? pending.operationId
          : typeof crypto?.randomUUID === "function"
            ? crypto.randomUUID()
            : `op-${Date.now()}-${Math.random()}`;
      pendingOpRef.current = { sessionId, text: trimmed, lane, operationId: opId };
      try {
        await client.sendInput(sessionId, trimmed, opId, lane);
        if (mountedRef.current && pendingOpRef.current?.operationId === opId) {
          pendingOpRef.current = null;
        }
      } catch (err) {
        if (mountedRef.current) {
          onError(err ?? new Error("Request failed"));
        }
      }
    },
    [client, sessionId, onError],
  );

  const submitMessage = useCallback(
    async (message: AppendMessage, lane?: "steer" | "followUp") => {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      await sendRawText(text, lane);
    },
    [sendRawText],
  );

  const onNew = useCallback((message: AppendMessage) => submitMessage(message), [submitMessage]);

  const queue = useMemo<ExternalThreadQueueAdapter>(
    () => ({
      items: [],
      steerItems: [],
      enqueue: (message) => {
        void submitMessage(message);
      },
      steer: (message) => {
        void submitMessage(message, "steer");
      },
      move: () => {},
      edit: () => {},
      remove: () => {},
    }),
    [submitMessage],
  );

  const onCancel = useCallback(async () => {
    onError(null);
    try {
      await client.abortSession(sessionId);
    } catch (err) {
      if (mountedRef.current) {
        onError(err ?? new Error("Abort failed"));
      }
    }
  }, [client, sessionId, onError]);

  const runtime = useExternalStoreRuntime<HecatosUiMessage>({
    isRunning: state.isRunning,
    messages,
    convertMessage: toThreadMessageLike,
    queue,
    onNew,
    onCancel,
  });

  const UserMessage = useCallback(
    () => (
      <MessagePrimitive.Root className="msg-row msg-row-user">
        <div className="msg-bubble msg-bubble-user">
          <MessagePrimitive.Parts components={{ Text: UserTextPart }} />
        </div>
      </MessagePrimitive.Root>
    ),
    [],
  );

  const AssistantMessage = useCallback(
    () => (
      <MessagePrimitive.Root className="msg-row msg-row-assistant">
        <div className="msg-avatar" aria-hidden="true">
          <HecatosLogo size={18} />
        </div>
        <div className="msg-assistant-col">
          <div className="msg-assistant-body">
            <MessagePrimitive.Parts
              components={{
                Text: AssistantTextPart,
                Reasoning: ReasoningBlock,
                tools: { Fallback: ToolFallback },
              }}
            />
          </div>
          <ActionBarPrimitive.Root hideWhenRunning autohide="not-last" className="msg-action-bar">
            <ActionBarPrimitive.Copy className="msg-action-btn" title="Copy reply">
              <Copy size={13} className="icon-default" />
              <Check size={13} className="icon-copied" />
              <span>Copy</span>
            </ActionBarPrimitive.Copy>
          </ActionBarPrimitive.Root>
        </div>
      </MessagePrimitive.Root>
    ),
    [ToolFallback],
  );

  const SystemMessage = useCallback(
    () => (
      <MessagePrimitive.Root className="msg-row msg-row-system">
        <div className="msg-system-banner">
          <MessagePrimitive.Parts components={{ Text: SystemTextPart }} />
        </div>
      </MessagePrimitive.Root>
    ),
    [],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="thread-root">
        <ThreadPrimitive.Viewport className="thread-viewport">
          <ThreadPrimitive.Empty>
            <div className="thread-empty">
              <div className="empty-badge">
                <HecatosLogo size={52} rounded />
              </div>
              <h2>Hecatos</h2>
              <p>跨设备原生 Raft-first 智能体控制台。所有对话历史、工具执行与恢复状态由集群持久化持有。</p>
              <div className="starter-grid">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="starter-card"
                    onClick={() => void sendRawText(item.prompt)}
                  >
                    <Terminal size={14} className="starter-icon" />
                    <div>
                      <div className="starter-title">{item.label}</div>
                      <div className="starter-desc">{item.prompt}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </ThreadPrimitive.Empty>

          <ThreadPrimitive.Messages
            components={{
              UserMessage,
              AssistantMessage,
              SystemMessage,
            }}
          />

          <ThreadPrimitive.ScrollToBottom className="scroll-bottom-btn" title="Scroll to bottom">
            <ArrowDown size={15} />
          </ThreadPrimitive.ScrollToBottom>
        </ThreadPrimitive.Viewport>

        {state.lastError && <div className="run-error-banner">{state.lastError}</div>}

        <div className="composer-shell">
          <ComposerPrimitive.Root className={`composer-root ${state.isRunning ? "composer-running" : ""}`}>
            <ComposerPrimitive.Input
              className="composer-input"
              placeholder={
                state.isRunning
                  ? "输入 steering 指令，实时介入当前执行..."
                  : "给 Hecatos 下达指令，例如检查节点、执行命令或分析日志..."
              }
              rows={1}
              autoFocus
            />
            <div className="composer-footer">
              <span className="composer-hint">
                {state.isRunning ? (
                  <span className="hint-live">● 运行中 · 输入可实时 Steering</span>
                ) : (
                  "Enter 发送 · Shift+Enter 换行"
                )}
              </span>
              <div className="composer-actions">
                {state.isRunning && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Clear queued messages"
                      onClick={onClearQueue}
                    >
                      <Trash2 size={15} />
                    </button>
                    <ComposerPrimitive.Cancel className="btn-cancel" title="Abort turn">
                      <Square size={13} />
                    </ComposerPrimitive.Cancel>
                  </>
                )}
                <ComposerPrimitive.Send className="btn-send" title="Send">
                  <SendHorizontal size={15} />
                </ComposerPrimitive.Send>
              </div>
            </div>
          </ComposerPrimitive.Root>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

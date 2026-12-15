import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useExternalStoreRuntime,
  type ReasoningMessagePartProps,
  type TextMessagePartProps,
} from "@assistant-ui/react";
import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ImagePlus,
  SendHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  buildUiMessages,
  parseBgWatcherEventDisplay,
  parseContextCompactionDisplay,
  toThreadMessageLike,
  type BgWatcherEventMeta,
  type SessionUiState,
  type HecatosUiMessage,
} from "../ag-ui-state.ts";
import type { BrainCatalog, WebBrainClient } from "../brain-api.ts";
import { INPUT_IMAGE_TYPES, type SessionInputs } from "../session-inputs.ts";
import { ComposerModelPicker } from "./ComposerModelPicker.tsx";
import { HecatosLogo } from "./HecatosLogo.tsx";
import { MarkdownText } from "./MarkdownText.tsx";
import { createHecatosToolFallback } from "./ToolCard.tsx";

const STARTER_PROMPTS = [
  { label: "节点健康体检", prompt: "用 node_status 检查所有已配置节点的健康状态和运行时间。" },
  { label: "查看系统资源", prompt: "在在线节点上检查系统版本、CPU/内存占用和磁盘剩余空间，整理成简洁表格。" },
  { label: "排查运行服务", prompt: "检查在线节点上正在运行的关键服务与监听端口，整理成简洁清单。" },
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

function CompactionTextPart({ text }: TextMessagePartProps) {
  const customMeta = useAuiState((s) => s.message.metadata.custom) as
    | { customType?: string; prunedMessages?: number }
    | undefined;
  const [open, setOpen] = useState(false);
  const [showUntrusted, setShowUntrusted] = useState(false);
  const parsed = useMemo(
    () => parseContextCompactionDisplay(text, customMeta?.prunedMessages),
    [text, customMeta?.prunedMessages],
  );
  const label = parsed.prunedCount !== undefined
    ? `更早的对话已压缩（${parsed.prunedCount} 条历史消息）`
    : "更早的对话已压缩";

  return (
    <div className="compaction-card">
      <button
        type="button"
        className="compaction-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="compaction-chevron">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        <span className="compaction-label">{label}</span>
        {!open && <span className="compaction-hint">点击查看摘要</span>}
      </button>
      {open && (
        <div className="compaction-body">
          {parsed.summary ? (
            <MarkdownText text={parsed.summary} />
          ) : !parsed.untrustedOutputs ? (
            <div className="compaction-empty">暂无摘要内容</div>
          ) : null}
          {parsed.untrustedOutputs && (
            <div className="compaction-untrusted">
              <button
                type="button"
                className="compaction-untrusted-toggle"
                aria-expanded={showUntrusted}
                onClick={() => setShowUntrusted((v) => !v)}
              >
                <span className="compaction-chevron">
                  {showUntrusted ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
                <span>压缩的工具/远端输出摘录</span>
              </button>
              {showUntrusted && <pre className="compaction-untrusted-body">{parsed.untrustedOutputs}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function BgWatcherTextPart({ text }: TextMessagePartProps) {
  const customMeta = useAuiState((s) => s.message.metadata.custom) as
    | { customType?: string; bgEvent?: BgWatcherEventMeta }
    | undefined;
  const [open, setOpen] = useState(false);
  const customType = customMeta?.customType ?? "node-bg-result";
  const parsed = useMemo(
    () => parseBgWatcherEventDisplay(customType, text, customMeta?.bgEvent),
    [customType, text, customMeta?.bgEvent],
  );
  const title = parsed.kind === "progress" ? "后台任务观察中" : "后台任务回执";
  const statusLabel = parsed.kind === "progress"
    ? (parsed.status ?? "watching")
    : parsed.exitCode !== undefined
      ? `exit ${parsed.exitCode}`
      : (parsed.status ?? "done");
  const pillClass = parsed.kind === "progress"
    ? "bg-pill-warn"
    : parsed.isError
      ? "bg-pill-err"
      : "bg-pill-ok";

  return (
    <div className="bg-event-card">
      <button
        type="button"
        className="bg-event-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="compaction-chevron">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        <Terminal size={13} className="bg-event-icon" />
        <span className="bg-event-title">{title}</span>
        {parsed.node && <span className="bg-event-node">{parsed.node}</span>}
        {parsed.durationText && <span className="bg-event-meta">{parsed.durationText}</span>}
        <span className={`bg-event-pill ${pillClass}`}>{statusLabel}</span>
      </button>
      {open && (
        <pre className="bg-event-body">{parsed.body || "(empty)"}</pre>
      )}
    </div>
  );
}

function SystemMessageRow() {
  const customMeta = useAuiState((s) => s.message.metadata.custom) as
    | { customType?: string }
    | undefined;
  const ctype = customMeta?.customType;
  const isCompaction = ctype === "context-compaction";
  const isBgWatcher = ctype === "node-bg-result" || ctype === "node-watcher-progress";
  return (
    <MessagePrimitive.Root className="msg-row msg-row-system">
      {isCompaction ? (
        <div className="msg-system-compaction">
          <MessagePrimitive.Parts components={{ Text: CompactionTextPart }} />
        </div>
      ) : isBgWatcher ? (
        <div className="msg-system-compaction">
          <MessagePrimitive.Parts components={{ Text: BgWatcherTextPart }} />
        </div>
      ) : (
        <div className="msg-system-banner">
          <MessagePrimitive.Parts components={{ Text: SystemTextPart }} />
        </div>
      )}
    </MessagePrimitive.Root>
  );
}

export function HecatosThread({
  client,
  sessionId,
  state,
  inputs,
  onError,
  catalog,
  thinkingLevel,
  supportedThinking,
  configLockReason,
  onSelectModel,
  onSelectThinking,
}: {
  client: WebBrainClient;
  sessionId: string;
  state: SessionUiState;
  inputs: SessionInputs;
  onError: (err: unknown | null) => void;
  catalog: BrainCatalog | null;
  thinkingLevel: string;
  supportedThinking: readonly string[];
  configLockReason: string | null;
  onSelectModel: (modelKey: string) => void;
  onSelectThinking: (level: string) => void;
}) {
  const messages = useMemo(() => buildUiMessages(state), [state]);
  const ToolFallback = useMemo(() => createHecatosToolFallback(client, sessionId), [client, sessionId]);
  const mountedRef = useRef(true);
  const readInputState = useCallback(() => inputs.get(sessionId), [inputs, sessionId]);
  const input = useSyncExternalStore(inputs.subscribe, readInputState);
  const hasMatchingInput = inputs.hasMatchingInput(sessionId, input.draft);
  const hasDraft = Boolean(input.draft.text.trim() || input.draft.images.length);
  const hasQueue = state.userQueue.steer.length + state.userQueue.followUp.length > 0;
  const imagePicker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    onNew: async (message) => {
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      await inputs.submit(sessionId, { starter: text });
    },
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
    function AssistantMessage() {
      const interruption = useAuiState((s) => s.message.metadata.custom.interruption);
      return (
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
            {typeof interruption === "string" && <div className="reply-interruption">{interruption}</div>}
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
      );
    },
    [ToolFallback],
  );

  const SystemMessage = SystemMessageRow;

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
                    onClick={() => void inputs.submit(sessionId, { starter: item.prompt })}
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
          {hasQueue && (
            <section className="session-input-panel" aria-label="待处理消息">
              <strong>待处理消息</strong>
              <ul>
                {(["steer", "followUp"] as const).flatMap((lane) => state.userQueue[lane].map((item) => (
                  <li key={item.itemId}>
                    <span className="input-lane">{lane === "steer" ? "介入" : "后续"}</span>
                    <span className="input-preview">{item.text || "图片附件"}{item.images > 0 && `（${item.images} 张图片）`}</span>
                  </li>
                )))}
              </ul>
            </section>
          )}
          {input.pending.length > 0 && (
            <section className="session-input-panel" aria-label="提交记录">
              <ul>
                {input.pending.map((pending) => (
                  <li key={pending.operationId} className="input-pending">
                    <div>
                      <span className="input-lane">{pending.draft.lane === "steer" ? "介入" : "后续"}</span>
                      <strong>{{
                        sending: "正在提交原消息",
                        rejected: "原消息未受理",
                        unknown: "原消息收件状态未知",
                        checking: "正在核实原消息",
                      }[pending.status]}</strong>
                    </div>
                    <span className="input-preview">{pending.draft.text || "图片附件"}{pending.draft.images.length > 0 && `（${pending.draft.images.length} 张图片）`}</span>
                    {pending.error && <small>{pending.error}</small>}
                    {pending.status === "rejected" && (
                      <>
                        <button type="button" onClick={() => void inputs.retry(sessionId, pending.operationId)}>重试原消息</button>
                        <button type="button" onClick={() => inputs.dismiss(sessionId, pending.operationId)}>忽略</button>
                      </>
                    )}
                    {pending.status === "unknown" && (
                      <>
                        <button type="button" onClick={() => void inputs.verify(sessionId, pending.operationId)}>核实原消息</button>
                        <button type="button" onClick={() => inputs.dismiss(sessionId, pending.operationId)}>忽略</button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {input.feedback && <div className="session-input-feedback" role="status">{input.feedback}</div>}
          <form
            className={`composer-root ${state.isRunning ? "composer-running" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              void inputs.submit(sessionId);
            }}
          >
            <textarea
              className="composer-input"
              aria-label="消息"
              placeholder={
                state.isRunning
                  ? "输入指令，介入当前执行或排入后续..."
                  : "给 Hecatos 下达指令，例如检查节点、执行命令或分析日志..."
              }
              rows={1}
              autoFocus
              value={input.draft.text}
              onChange={(event) => inputs.setDraft(sessionId, { text: event.currentTarget.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault();
                  void inputs.submit(sessionId);
                }
              }}
            />
            {input.draft.images.length > 0 && (
              <ul className="draft-images" aria-label="图片附件">
                {input.draft.images.map((image, index) => (
                  <li key={index}>
                    {image.name}
                    <button type="button" className="icon-btn" aria-label={`移除 ${image.name}`} onClick={() => inputs.setDraft(sessionId, {
                      images: input.draft.images.filter((_, item) => item !== index),
                    })}>
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="composer-footer">
              <div className="composer-footer-left">
                <ComposerModelPicker
                  catalog={catalog}
                  currentModel={state.model}
                  thinkingLevel={thinkingLevel}
                  supportedThinking={supportedThinking}
                  configLockReason={configLockReason}
                  onSelectModel={onSelectModel}
                  onSelectThinking={onSelectThinking}
                />
                {(input.readingImages || state.isRunning) && (
                  <span className="composer-hint">
                    {input.readingImages ? "正在读取附件…" : <span className="hint-live">● 运行中</span>}
                  </span>
                )}
              </div>
              <div className="composer-actions">
                {(state.isRunning || input.draft.lane === "followUp") && (
                  <select className="composer-lane" aria-label="发送方式" value={input.draft.lane} onChange={(event) =>
                    inputs.setDraft(sessionId, { lane: event.currentTarget.value === "followUp" ? "followUp" : "steer" })
                  }>
                    <option value="steer">介入</option>
                    <option value="followUp">后续</option>
                  </select>
                )}
                <input
                  ref={imagePicker}
                  type="file"
                  accept={INPUT_IMAGE_TYPES.join(",")}
                  multiple
                  hidden
                  onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? []);
                    event.currentTarget.value = "";
                    void inputs.attach(sessionId, files);
                  }}
                />
                <button type="button" className="icon-btn" title="添加图片" disabled={input.readingImages} onClick={() => imagePicker.current?.click()}>
                  <ImagePlus size={15} />
                </button>
                {(hasQueue || state.isRunning || input.clearing) && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="Clear queued messages"
                    disabled={input.clearing}
                    onClick={() => void inputs.clearQueue(sessionId)}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                {state.isRunning && (
                  <button type="button" className="btn-cancel" title="Abort turn" onClick={() => void onCancel()}>
                    <Square size={13} />
                  </button>
                )}
                {hasMatchingInput ? (
                  <button type="button" className="composer-send-new" disabled={input.readingImages} onClick={() => void inputs.submit(sessionId, { asNew: true })}>
                    发送为新消息
                  </button>
                ) : (
                  <button type="submit" className="btn-send" title="Send" disabled={!hasDraft || input.readingImages}>
                    <SendHorizontal size={15} />
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

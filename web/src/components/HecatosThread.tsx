import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import type { BrainCatalog, BrainNodeInfo, WebBrainClient } from "../brain-api.ts";
import {
  applyNodeMention,
  detectComposerTrigger,
  filterNodeMentions,
  filterSlashCommands,
  matchExactSlashCommand,
  type SlashCommandId,
} from "../composer-commands.ts";
import { INPUT_IMAGE_TYPES, type SessionInputs } from "../session-inputs.ts";
import { ComposerModelPicker } from "./ComposerModelPicker.tsx";
import { HecatosLogo } from "./HecatosLogo.tsx";
import { MarkdownText } from "./MarkdownText.tsx";
import { createHecatosToolFallback, HecatosToolGroup } from "./ToolCard.tsx";

const STARTER_PROMPTS = [
  { label: "Check node health", prompt: "Use node_status to check the health and uptime of all configured nodes." },
  { label: "Inspect system resources", prompt: "Check OS version, CPU/memory usage, and free disk space on online nodes and present a concise table." },
  { label: "Audit running services", prompt: "Check key running services and listening ports across online nodes and summarize them clearly." },
];

const MAX_WELCOME_NODES = 5;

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
    ? `Earlier conversation compacted (${parsed.prunedCount} message${parsed.prunedCount === 1 ? "" : "s"})`
    : "Earlier conversation compacted";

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
        {!open && <span className="compaction-hint">Click to view summary</span>}
      </button>
      {open && (
        <div className="compaction-body">
          {parsed.summary ? (
            <MarkdownText text={parsed.summary} />
          ) : !parsed.untrustedOutputs ? (
            <div className="compaction-empty">No summary available</div>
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
                <span>Compacted tool &amp; remote output excerpts</span>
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
  const title = parsed.kind === "progress" ? "Background task running" : "Background task result";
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
  isUpdatingConfig,
  recoveryAction,
  nodes,
  nodesLoaded,
  nodesLoading,
  nodesError,
  onEnsureNodesLoaded,
  onRetryNodes,
  onSelectModel,
  onSelectThinking,
  onRetryRecovery,
  onDismissRecovery,
  onNewSession,
  onOpenNodes,
  onOpenAllSettings,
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
  isUpdatingConfig: boolean;
  recoveryAction: "retry" | "dismiss" | null;
  nodes: readonly BrainNodeInfo[];
  nodesLoaded: boolean;
  nodesLoading: boolean;
  nodesError: string | null;
  onEnsureNodesLoaded: () => void;
  onRetryNodes: () => void;
  onSelectModel: (modelKey: string) => void;
  onSelectThinking: (level: string) => void;
  onRetryRecovery: () => void;
  onDismissRecovery: () => void;
  onNewSession: () => void;
  onOpenNodes: () => void;
  onOpenAllSettings: () => void;
}) {
  const rawMessages = useMemo(() => buildUiMessages(state), [state]);
  const messages = useMemo(
    () => projectThreadMessages(rawMessages, state.isRunning),
    [rawMessages, state.isRunning],
  );
  const ToolFallback = useMemo(() => createHecatosToolFallback(client, sessionId), [client, sessionId]);
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  const abortingRef = useRef(false);
  const abortSeqRef = useRef(0);
  const [aborting, setAborting] = useState(false);
  const readInputState = useCallback(() => inputs.get(sessionId), [inputs, sessionId]);
  const input = useSyncExternalStore(inputs.subscribe, readInputState);
  const hasMatchingInput = inputs.hasMatchingInput(sessionId, input.draft);
  const hasDraft = Boolean(input.draft.text.trim() || input.draft.images.length);
  const queuedCount = state.userQueue.steer.length + state.userQueue.followUp.length;
  const hasQueue = queuedCount > 0;
  const isWelcomeMode = state.hydrated && messages.length === 0 && !state.isRunning && !hasQueue && input.pending.length === 0;
  const hasActiveTool = useMemo(() => {
    if (!state.isRunning) return false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role === "user") break;
      if (msg.role === "assistant" && !msg.interruption && msg.toolCalls.some((tc) => tc.result === undefined)) {
        return true;
      }
    }
    return false;
  }, [state.isRunning, messages]);
  const imagePicker = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const cursorRafRef = useRef<number | null>(null);
  const listboxId = useId();
  const welcomeNodesLabelId = useId();
  const welcomeStartersLabelId = useId();
  const [cursorPos, setCursorPos] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [openModelSignal, setOpenModelSignal] = useState(0);
  const [slashNotice, setSlashNotice] = useState<string | null>(null);
  const [confirmingClearQueue, setConfirmingClearQueue] = useState(false);
  const [confirmingDismissRecovery, setConfirmingDismissRecovery] = useState(false);
  const recoveryBusy = recoveryAction !== null;

  useEffect(() => {
    if (!state.recovering || state.isRunning) {
      setConfirmingDismissRecovery(false);
    }
  }, [state.recovering, state.isRunning]);

  const sortedNodes = useMemo(() => filterNodeMentions(nodes, ""), [nodes]);
  const onlineNodesCount = useMemo(() => sortedNodes.filter((n) => n.online).length, [sortedNodes]);
  const visibleWelcomeNodes = useMemo(() => sortedNodes.slice(0, MAX_WELCOME_NODES), [sortedNodes]);
  const extraWelcomeNodes = Math.max(0, sortedNodes.length - visibleWelcomeNodes.length);

  useEffect(() => {
    if (isWelcomeMode) {
      onEnsureNodesLoaded();
    }
  }, [isWelcomeMode, onEnsureNodesLoaded]);

  useEffect(() => {
    sessionIdRef.current = sessionId;
    abortSeqRef.current += 1;
    abortingRef.current = false;
    setAborting(false);
  }, [sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (cursorRafRef.current !== null) {
        cancelAnimationFrame(cursorRafRef.current);
        cursorRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (cursorRafRef.current !== null) {
      cancelAnimationFrame(cursorRafRef.current);
      cursorRafRef.current = null;
    }
    setCursorPos(0);
    setDismissedKey(null);
    setActiveIndex(0);
    setSlashNotice(null);
    setConfirmingClearQueue(false);
  }, [sessionId]);

  useEffect(() => {
    if (!hasQueue || input.clearing) {
      setConfirmingClearQueue(false);
    }
  }, [hasQueue, input.clearing]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prevScrollTop = el.scrollTop;
    el.style.height = "auto";
    const maxHeight = 200;
    const scrollHeight = el.scrollHeight;
    el.style.height = `${Math.min(scrollHeight, maxHeight)}px`;
    el.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden";
    if (scrollHeight > maxHeight) {
      el.scrollTop = prevScrollTop;
    }
  }, [input.draft.text, sessionId]);

  const hasImages = input.draft.images.length > 0;
  const rawTrigger = useMemo(
    () => detectComposerTrigger(input.draft.text, cursorPos, { hasImages }),
    [input.draft.text, cursorPos, hasImages],
  );
  const activeTrigger = rawTrigger && rawTrigger.key !== dismissedKey ? rawTrigger : null;

  useEffect(() => {
    if (activeTrigger?.kind === "node") {
      onEnsureNodesLoaded();
    }
  }, [activeTrigger?.kind, onEnsureNodesLoaded]);

  const slashItems = useMemo(
    () => (activeTrigger?.kind === "slash" ? filterSlashCommands(activeTrigger.query, { isRunning: state.isRunning }) : []),
    [activeTrigger, state.isRunning],
  );
  const nodeItems = useMemo(
    () => (activeTrigger?.kind === "node" ? filterNodeMentions(nodes, activeTrigger.query) : []),
    [activeTrigger, nodes],
  );
  const itemCount = activeTrigger?.kind === "slash" ? slashItems.length : activeTrigger?.kind === "node" ? nodeItems.length : 0;
  const isCommandPopoverOpen = Boolean(activeTrigger && itemCount > 0);
  const isNodeStatusPopoverOpen = Boolean(activeTrigger?.kind === "node" && nodeItems.length === 0);
  const safeActiveIndex = itemCount > 0 ? Math.min(activeIndex, itemCount - 1) : 0;
  const activeOptionId = isCommandPopoverOpen ? `${listboxId}-opt-${safeActiveIndex}` : undefined;

  useEffect(() => {
    setActiveIndex(0);
  }, [activeTrigger?.key]);

  useEffect(() => {
    if (!isCommandPopoverOpen) return;
    const activeEl = popoverRef.current?.querySelector<HTMLElement>(`#${CSS.escape(activeOptionId ?? "")}`);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [isCommandPopoverOpen, safeActiveIndex, activeOptionId]);

  useEffect(() => {
    if ((!isCommandPopoverOpen && !isNodeStatusPopoverOpen) || !activeTrigger) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (textareaRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setDismissedKey(activeTrigger.key);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isCommandPopoverOpen, isNodeStatusPopoverOpen, activeTrigger]);

  const onCancel = useCallback(async () => {
    if (abortingRef.current) return;
    const targetSessionId = sessionId;
    const seq = ++abortSeqRef.current;
    abortingRef.current = true;
    setAborting(true);
    onError(null);
    try {
      await client.abortSession(targetSessionId);
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === targetSessionId && abortSeqRef.current === seq) {
        onError(err ?? new Error("Abort failed"));
      }
    } finally {
      if (mountedRef.current && sessionIdRef.current === targetSessionId && abortSeqRef.current === seq) {
        abortingRef.current = false;
        setAborting(false);
      }
    }
  }, [client, sessionId, onError]);

  const autocompleteSlashCommand = useCallback((cmdName: string) => {
    const nextText = `/${cmdName}`;
    const nextCursor = nextText.length;
    setSlashNotice(null);
    setDismissedKey(null);
    setCursorPos(nextCursor);
    inputs.setDraft(sessionId, { text: nextText });
    if (cursorRafRef.current !== null) cancelAnimationFrame(cursorRafRef.current);
    cursorRafRef.current = requestAnimationFrame(() => {
      cursorRafRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }, [inputs, sessionId]);

  const executeSlashCommand = useCallback((cmdId: SlashCommandId) => {
    setSlashNotice(null);
    setDismissedKey(null);
    setCursorPos(0);
    inputs.setDraft(sessionId, { text: "" });
    switch (cmdId) {
      case "new":
        onNewSession();
        break;
      case "nodes":
        onOpenNodes();
        break;
      case "model":
        setOpenModelSignal((n) => n + 1);
        break;
      case "clear":
        if (input.clearing) return;
        if (!hasQueue) {
          setSlashNotice("No queued messages to clear.");
          return;
        }
        setConfirmingClearQueue(true);
        break;
      case "abort":
        void onCancel();
        break;
      case "settings":
        onOpenAllSettings();
        break;
    }
  }, [inputs, sessionId, hasQueue, input.clearing, onNewSession, onOpenNodes, onCancel, onOpenAllSettings]);

  const pickNodeMention = useCallback((nodeName: string) => {
    if (!activeTrigger || activeTrigger.kind !== "node") return;
    const { nextText, nextCursor } = applyNodeMention(input.draft.text, activeTrigger, nodeName);
    setSlashNotice(null);
    setDismissedKey(null);
    setCursorPos(nextCursor);
    inputs.setDraft(sessionId, { text: nextText });
    if (cursorRafRef.current !== null) cancelAnimationFrame(cursorRafRef.current);
    cursorRafRef.current = requestAnimationFrame(() => {
      cursorRafRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }, [activeTrigger, input.draft.text, inputs, sessionId]);

  const insertNodeChip = useCallback((nodeName: string) => {
    const currentDraft = inputs.get(sessionId).draft;
    const currentText = currentDraft.text;
    const trigger = detectComposerTrigger(currentText, cursorPos, { hasImages: currentDraft.images.length > 0 });
    let nextText: string;
    let nextCursor: number;
    if (trigger?.kind === "node") {
      const applied = applyNodeMention(currentText, trigger, nodeName);
      nextText = applied.nextText;
      nextCursor = applied.nextCursor;
    } else {
      const sep = currentText.length > 0 && !/\s$/.test(currentText) ? " " : "";
      nextText = `${currentText}${sep}@${nodeName} `;
      nextCursor = nextText.length;
    }
    setSlashNotice(null);
    setDismissedKey(null);
    setCursorPos(nextCursor);
    inputs.setDraft(sessionId, { text: nextText });
    if (cursorRafRef.current !== null) cancelAnimationFrame(cursorRafRef.current);
    cursorRafRef.current = requestAnimationFrame(() => {
      cursorRafRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  }, [cursorPos, inputs, sessionId]);

  const submitComposer = useCallback(() => {
    if (isCommandPopoverOpen && activeTrigger?.kind === "slash") {
      const cmd = slashItems[safeActiveIndex];
      if (cmd) {
        executeSlashCommand(cmd.id);
        return;
      }
    }
    const exact = matchExactSlashCommand(input.draft.text, {
      isRunning: state.isRunning,
      hasImages: input.draft.images.length > 0,
    });
    if (exact) {
      if (exact.available) {
        executeSlashCommand(exact.command.id);
      } else {
        inputs.setDraft(sessionId, { text: "" });
        setCursorPos(0);
        setSlashNotice("No active turn to abort.");
      }
      return;
    }
    setSlashNotice(null);
    void inputs.submit(sessionId);
  }, [
    isCommandPopoverOpen,
    activeTrigger,
    slashItems,
    safeActiveIndex,
    executeSlashCommand,
    input.draft.text,
    input.draft.images.length,
    state.isRunning,
    inputs,
    sessionId,
  ]);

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
                ToolGroup: HecatosToolGroup,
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
      <ThreadPrimitive.Root className={`thread-root ${isWelcomeMode ? "thread-root-welcome" : ""}`}>
        <div className="welcome-bg-layer" aria-hidden="true">
          <svg
            className="welcome-bg-mesh"
            viewBox="0 0 960 600"
            preserveAspectRatio="xMidYMid slice"
            aria-hidden="true"
          >
            <g stroke="currentColor" strokeWidth="1" fill="none">
              <line x1="120" y1="110" x2="290" y2="180" />
              <line x1="290" y1="180" x2="470" y2="95" />
              <line x1="470" y1="95" x2="660" y2="170" />
              <line x1="660" y1="170" x2="840" y2="115" />
              <line x1="290" y1="180" x2="210" y2="330" />
              <line x1="290" y1="180" x2="480" y2="275" />
              <line x1="660" y1="170" x2="480" y2="275" />
              <line x1="660" y1="170" x2="760" y2="320" />
              <line x1="210" y1="330" x2="395" y2="415" />
              <line x1="480" y1="275" x2="395" y2="415" />
              <line x1="480" y1="275" x2="610" y2="405" />
              <line x1="760" y1="320" x2="610" y2="405" />
              <line x1="395" y1="415" x2="610" y2="405" />
            </g>
            <g fill="currentColor">
              <circle cx="120" cy="110" r="2.5" />
              <circle cx="290" cy="180" r="3" />
              <circle cx="470" cy="95" r="2.5" />
              <circle cx="660" cy="170" r="3" />
              <circle cx="840" cy="115" r="2.5" />
              <circle cx="210" cy="330" r="2.5" />
              <circle cx="480" cy="275" r="3.5" />
              <circle cx="760" cy="320" r="2.5" />
              <circle cx="395" cy="415" r="2.5" />
              <circle cx="610" cy="405" r="2.5" />
            </g>
          </svg>
        </div>
        <ThreadPrimitive.Viewport className="thread-viewport">
          {isWelcomeMode && (
            <div className="welcome-hero">
              <div className="welcome-brand-row">
                <span className="welcome-logo">
                  <HecatosLogo size={36} rounded />
                </span>
                <h2>Hecatos</h2>
              </div>
              <div className="welcome-status-line">
                {(nodesLoading || (!nodesLoaded && !nodesError)) && nodes.length === 0 ? (
                  <span>Checking connected nodes…</span>
                ) : nodesError && nodes.length === 0 ? (
                  <>
                    <span>Could not load nodes</span>
                    <button type="button" className="welcome-inline-link" onClick={onRetryNodes}>
                      Retry
                    </button>
                  </>
                ) : sortedNodes.length === 0 ? (
                  <>
                    <span>No nodes connected yet</span>
                    <button type="button" className="welcome-inline-link" onClick={onOpenNodes}>
                      Add node →
                    </button>
                  </>
                ) : onlineNodesCount > 0 && onlineNodesCount === sortedNodes.length ? (
                  <span>
                    {onlineNodesCount === 1
                      ? "Ready on 1 online node"
                      : `Ready on ${onlineNodesCount} online nodes`}
                  </span>
                ) : onlineNodesCount > 0 ? (
                  <span>{`${onlineNodesCount} of ${sortedNodes.length} nodes online`}</span>
                ) : (
                  <>
                    <span>
                      {sortedNodes.length === 1
                        ? "1 node offline"
                        : `${sortedNodes.length} nodes offline`}
                    </span>
                    <button type="button" className="welcome-inline-link" onClick={onOpenNodes}>
                      Manage nodes →
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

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

        <div
          className="composer-shell"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              if (confirmingClearQueue) {
                event.preventDefault();
                setConfirmingClearQueue(false);
              } else if (confirmingDismissRecovery && !recoveryBusy) {
                event.preventDefault();
                setConfirmingDismissRecovery(false);
              }
            }
          }}
        >
          {state.recovering && !state.isRunning && (
            <section
              className="composer-recovery-banner"
              aria-label="Session recovery"
              role={confirmingDismissRecovery ? "alert" : undefined}
            >
              {confirmingDismissRecovery ? (
                <>
                  <div className="composer-recovery-main">
                    <span className="dot dot-amber" aria-hidden="true" />
                    <span className="composer-recovery-text">
                      Dismiss unverified operation and unlock this session?
                    </span>
                  </div>
                  <div className="composer-recovery-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm composer-recovery-btn"
                      disabled={recoveryBusy}
                      onClick={() => setConfirmingDismissRecovery(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="composer-recovery-confirm-btn"
                      disabled={recoveryBusy || isUpdatingConfig}
                      onClick={() => onDismissRecovery()}
                    >
                      {recoveryAction === "dismiss" ? "Dismissing…" : "Confirm dismiss"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="composer-recovery-main">
                    <span className="dot dot-amber" aria-hidden="true" />
                    <div className="composer-recovery-copy">
                      <strong>Recovery paused</strong>
                      <span className="composer-recovery-text">
                        Unverified operation pending. Switch models below if needed, then retry or dismiss.
                      </span>
                    </div>
                  </div>
                  <div className="composer-recovery-actions">
                    <button
                      type="button"
                      className="composer-recovery-retry-btn"
                      disabled={recoveryBusy || isUpdatingConfig}
                      onClick={() => onRetryRecovery()}
                    >
                      {recoveryAction === "retry" ? "Retrying…" : "Retry"}
                    </button>
                    <button
                      type="button"
                      className="composer-recovery-dismiss-btn"
                      disabled={recoveryBusy || isUpdatingConfig}
                      onClick={() => setConfirmingDismissRecovery(true)}
                    >
                      Dismiss
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
          {hasQueue && (
            <section className="session-input-panel" aria-label="Queued messages">
              <div className="session-input-panel-header">
                <div className="session-input-panel-header-meta">
                  <strong>Queued messages</strong>
                  <span className="session-input-panel-status">
                    {state.isRunning
                      ? (hasActiveTool ? "Waiting for active tool…" : "Queued for next step…")
                      : "Pending delivery"}
                  </span>
                </div>
                {state.isRunning && (
                  <button
                    type="button"
                    className="btn-secondary-sm session-input-interrupt-btn"
                    disabled={aborting}
                    onClick={() => void onCancel()}
                  >
                    {aborting ? "Stopping…" : "Stop & send now"}
                  </button>
                )}
              </div>
              <ul>
                {(["steer", "followUp"] as const).flatMap((lane) => state.userQueue[lane].map((item) => (
                  <li key={item.itemId}>
                    <span className="input-lane">{lane === "steer" ? "Steer" : "Follow-up"}</span>
                    <span className="input-preview">{item.text || "Image attachment"}{item.images > 0 && ` (${item.images} image${item.images === 1 ? "" : "s"})`}</span>
                  </li>
                )))}
              </ul>
            </section>
          )}
          {input.pending.length > 0 && (
            <section className="session-input-panel" aria-label="Pending submissions">
              <ul>
                {input.pending.map((pending) => (
                  <li key={pending.operationId} className="input-pending">
                    <div>
                      <span className="input-lane">{pending.draft.lane === "steer" ? "Steer" : "Follow-up"}</span>
                      <strong>{{
                        sending: "Sending message",
                        rejected: "Message rejected",
                        unknown: "Delivery status unknown",
                        checking: "Verifying delivery",
                      }[pending.status]}</strong>
                    </div>
                    <span className="input-preview">{pending.draft.text || "Image attachment"}{pending.draft.images.length > 0 && ` (${pending.draft.images.length} image${pending.draft.images.length === 1 ? "" : "s"})`}</span>
                    {pending.error && <small>{pending.error}</small>}
                    {pending.status === "rejected" && (
                      <>
                        <button type="button" onClick={() => void inputs.retry(sessionId, pending.operationId)}>Retry</button>
                        <button type="button" onClick={() => inputs.dismiss(sessionId, pending.operationId)}>Dismiss</button>
                      </>
                    )}
                    {pending.status === "unknown" && (
                      <>
                        <button type="button" onClick={() => void inputs.verify(sessionId, pending.operationId)}>Verify</button>
                        <button type="button" onClick={() => inputs.dismiss(sessionId, pending.operationId)}>Dismiss</button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {confirmingClearQueue && hasQueue && (
            <div className="composer-clear-confirm" role="alert">
              <span>
                {queuedCount === 1
                  ? "Clear 1 queued message?"
                  : `Clear ${queuedCount} queued messages?`}
              </span>
              <div className="composer-clear-confirm-actions">
                <button
                  type="button"
                  className="btn-secondary-sm"
                  onClick={() => setConfirmingClearQueue(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-danger-sm"
                  disabled={input.clearing}
                  onClick={() => {
                    setConfirmingClearQueue(false);
                    setSlashNotice(null);
                    void inputs.clearQueue(sessionId);
                  }}
                >
                  Clear
                </button>
              </div>
            </div>
          )}
          {(input.feedback || slashNotice) && (
            <div className="session-input-feedback" role="status">{slashNotice ?? input.feedback}</div>
          )}
          <form
            className={`composer-root ${state.isRunning ? "composer-running" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              submitComposer();
            }}
          >
            {isCommandPopoverOpen && activeTrigger && (
              <div
                id={listboxId}
                ref={popoverRef}
                className="composer-command-popover"
                role="listbox"
                aria-label={activeTrigger.kind === "slash" ? "Slash commands" : "Mention node"}
              >
                {activeTrigger.kind === "slash"
                  ? slashItems.map((cmd, idx) => (
                      <button
                        key={cmd.id}
                        id={`${listboxId}-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={idx === safeActiveIndex}
                        className={`composer-command-option ${idx === safeActiveIndex ? "composer-command-option-active" : ""}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => executeSlashCommand(cmd.id)}
                      >
                        <span className="composer-command-name">/{cmd.name}</span>
                        <span className="composer-command-desc">{cmd.description}</span>
                      </button>
                    ))
                  : nodeItems.map((node, idx) => {
                      const meta = [node.health?.os, node.health?.arch].filter(Boolean).join("/") || node.url;
                      return (
                        <button
                          key={node.name}
                          id={`${listboxId}-opt-${idx}`}
                          type="button"
                          role="option"
                          aria-selected={idx === safeActiveIndex}
                          className={`composer-command-option ${idx === safeActiveIndex ? "composer-command-option-active" : ""}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => pickNodeMention(node.name)}
                        >
                          <span className="composer-command-node-left">
                            <span className={`dot ${node.online ? "dot-green" : "dot-gray"}`} aria-hidden="true" />
                            <span className="composer-command-name">@{node.name}</span>
                          </span>
                          <span className="composer-command-desc">{meta}</span>
                        </button>
                      );
                    })}
              </div>
            )}
            {isNodeStatusPopoverOpen && (
              <div
                ref={popoverRef}
                className="composer-command-popover composer-command-empty"
                role={nodesError && nodes.length === 0 && !nodesLoading ? "alert" : "status"}
              >
                {nodesLoading ? (
                  <span>Loading nodes…</span>
                ) : nodesError && nodes.length === 0 ? (
                  <>
                    <span>Failed to load nodes</span>
                    <button
                      type="button"
                      className="composer-command-retry"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={onRetryNodes}
                    >
                      Retry
                    </button>
                  </>
                ) : (
                  <span>No matching nodes</span>
                )}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="composer-input"
              role="combobox"
              aria-label="Message"
              aria-autocomplete="list"
              aria-expanded={isCommandPopoverOpen}
              aria-controls={isCommandPopoverOpen ? listboxId : undefined}
              aria-activedescendant={activeOptionId}
              placeholder={
                state.isRunning
                  ? "Send a command (@ for nodes, / for commands) to steer or queue..."
                  : "Send a command to Hecatos (@ for nodes, / for commands)..."
              }
              rows={1}
              autoFocus
              value={input.draft.text}
              onChange={(event) => {
                setSlashNotice(null);
                setCursorPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
                inputs.setDraft(sessionId, { text: event.currentTarget.value });
              }}
              onPaste={(event) => {
                const items = event.clipboardData?.items;
                if (!items || items.length === 0) return;
                const imageFiles: File[] = [];
                for (const item of Array.from(items)) {
                  if (item.kind !== "file") continue;
                  const file = item.getAsFile();
                  if (file && file.type.startsWith("image/")) {
                    imageFiles.push(file);
                  }
                }
                if (imageFiles.length > 0) {
                  if (!event.clipboardData?.getData("text/plain")) {
                    event.preventDefault();
                  }
                  void inputs.attach(sessionId, imageFiles);
                }
              }}
              onClick={(event) => setCursorPos(event.currentTarget.selectionStart ?? 0)}
              onKeyUp={(event) => setCursorPos(event.currentTarget.selectionStart ?? 0)}
              onSelect={(event) => setCursorPos(event.currentTarget.selectionStart ?? 0)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if ((isCommandPopoverOpen || isNodeStatusPopoverOpen) && activeTrigger) {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setDismissedKey(activeTrigger.key);
                    return;
                  }
                }
                if (isNodeStatusPopoverOpen && nodesLoading && event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  return;
                }
                if (isCommandPopoverOpen && activeTrigger) {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setActiveIndex((prev) => (prev + 1) % itemCount);
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveIndex((prev) => (prev - 1 + itemCount) % itemCount);
                    return;
                  }
                  if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
                    event.preventDefault();
                    if (activeTrigger.kind === "slash") {
                      const cmd = slashItems[safeActiveIndex];
                      if (cmd) autocompleteSlashCommand(cmd.name);
                    } else {
                      const node = nodeItems[safeActiveIndex];
                      if (node) pickNodeMention(node.name);
                    }
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    if (activeTrigger.kind === "slash") {
                      const cmd = slashItems[safeActiveIndex];
                      if (cmd) executeSlashCommand(cmd.id);
                    } else {
                      const node = nodeItems[safeActiveIndex];
                      if (node) pickNodeMention(node.name);
                    }
                    return;
                  }
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submitComposer();
                }
              }}
            />
            {input.draft.images.length > 0 && (
              <ul className="draft-images" aria-label="Image attachments">
                {input.draft.images.map((image, index) => {
                  const displayName = image.name || "pasted-image";
                  return (
                    <li key={index} className="draft-image-chip">
                      <span className="draft-image-name" title={displayName}>{displayName}</span>
                      <button
                        type="button"
                        className="icon-btn draft-image-remove"
                        aria-label={`Remove ${displayName}`}
                        onClick={() => inputs.setDraft(sessionId, {
                          images: input.draft.images.filter((_, item) => item !== index),
                        })}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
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
                  openModelSignal={openModelSignal}
                />
                {(input.readingImages || state.isRunning) && (
                  <span className="composer-hint">
                    {input.readingImages ? "Reading attachments…" : <span className="hint-live">● Running</span>}
                  </span>
                )}
              </div>
              <div className="composer-actions">
                {(state.isRunning || input.draft.lane === "followUp") && (
                  <select className="composer-lane" aria-label="Delivery mode" value={input.draft.lane} onChange={(event) =>
                    inputs.setDraft(sessionId, { lane: event.currentTarget.value === "followUp" ? "followUp" : "steer" })
                  }>
                    <option value="steer">Steer</option>
                    <option value="followUp">Follow-up</option>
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
                <button type="button" className="icon-btn" title="Attach image" disabled={input.readingImages} onClick={() => imagePicker.current?.click()}>
                  <ImagePlus size={15} />
                </button>
                {hasQueue && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="Clear queued messages"
                    disabled={input.clearing}
                    onClick={() => setConfirmingClearQueue(true)}
                  >
                    <Trash2 size={15} />
                  </button>
                )}
                {state.isRunning && (
                  <button type="button" className="btn-cancel" title="Abort turn" disabled={aborting} onClick={() => void onCancel()}>
                    <Square size={13} />
                  </button>
                )}
                {hasMatchingInput ? (
                  <button type="button" className="composer-send-new" disabled={input.readingImages} onClick={() => void inputs.submit(sessionId, { asNew: true })}>
                    Send as new
                  </button>
                ) : (
                  <button type="submit" className="btn-send" title="Send" disabled={!hasDraft || input.readingImages}>
                    <SendHorizontal size={15} />
                  </button>
                )}
              </div>
            </div>
          </form>

          {isWelcomeMode && (
            <div className="welcome-quickbar">
              {visibleWelcomeNodes.length > 0 && (
                <div className="welcome-quick-row" role="group" aria-labelledby={welcomeNodesLabelId}>
                  <span id={welcomeNodesLabelId} className="welcome-quick-label">Nodes</span>
                  {visibleWelcomeNodes.map((node) => {
                    const meta = [node.health?.os, node.health?.arch].filter(Boolean).join("/") || node.url;
                    return (
                      <button
                        key={node.name}
                        type="button"
                        className="welcome-chip"
                        aria-label={`Mention node @${node.name} (${node.online ? "online" : "offline"})`}
                        title={`${node.name} · ${meta}`}
                        onClick={() => insertNodeChip(node.name)}
                      >
                        <span className={`dot ${node.online ? "dot-green" : "dot-gray"}`} aria-hidden="true" />
                        <span className="welcome-chip-label">@{node.name}</span>
                      </button>
                    );
                  })}
                  {extraWelcomeNodes > 0 && (
                    <button
                      type="button"
                      className="welcome-chip welcome-chip-muted"
                      aria-label={`View ${extraWelcomeNodes} more ${extraWelcomeNodes === 1 ? "node" : "nodes"}`}
                      onClick={onOpenNodes}
                    >
                      <span className="welcome-chip-label">+{extraWelcomeNodes} more</span>
                    </button>
                  )}
                </div>
              )}

              <div className="welcome-quick-row" role="group" aria-labelledby={welcomeStartersLabelId}>
                <span id={welcomeStartersLabelId} className="welcome-quick-label">Try</span>
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="welcome-chip"
                    disabled={input.readingImages}
                    title={item.prompt}
                    onClick={() => {
                      setSlashNotice(null);
                      void inputs.submit(sessionId, { starter: item.prompt });
                    }}
                  >
                    <Terminal size={12} className="welcome-chip-icon" aria-hidden="true" />
                    <span className="welcome-chip-label">{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

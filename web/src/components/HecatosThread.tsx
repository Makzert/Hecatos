import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useExternalStoreRuntime,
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
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  buildUiMessages,
  parseContextCompactionDisplay,
  projectThreadMessages,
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
import { DRAFT_SESSION_ID } from "../draft-session.ts";
import { INPUT_IMAGE_TYPES, type SessionInputs } from "../session-inputs.ts";
import { extractLatestSessionPlan } from "../session-plan.ts";
import {
  DEFAULT_USAGE_DISPLAY_MODE,
  deriveContextOccupancy,
  deriveSessionUsage,
  type UsageDisplayMode,
} from "../session-usage.ts";
import { groupAssistantParts } from "../tool-display.ts";
import { ComposerModelPicker } from "./ComposerModelPicker.tsx";
import { ContextMeter } from "./ContextMeter.tsx";
import { HecatosLogo } from "./HecatosLogo.tsx";
import { MarkdownText } from "./MarkdownText.tsx";
import { SessionPlanPanel } from "./SessionPlanPanel.tsx";
import { SessionUsageBar } from "./SessionUsageBar.tsx";
import { TurnUsagePopover } from "./TurnUsagePopover.tsx";
import { UsageDisplayModeContext } from "./UsageStatPopover.tsx";
import { useSessionCompaction } from "./useSessionCompaction.ts";
import {
  BgWatcherCard,
  createHecatosToolFallback,
  ProcessBgEventItem,
  ProcessGroup,
  ProcessReasoningItem,
  ProcessStepNote,
} from "./ToolCard.tsx";

const STARTER_PROMPTS = [
  { label: "Check node health", prompt: "Use node_status to check the health and uptime of all configured nodes." },
  { label: "Inspect system resources", prompt: "Check OS version, CPU/memory usage, and free disk space on online nodes and present a concise table." },
  { label: "Audit running services", prompt: "Check key running services and listening ports across online nodes and summarize them clearly." },
];

const MAX_WELCOME_NODES = 5;

function AssistantTextPart({ text }: { text: string }) {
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
  return (
    <BgWatcherCard
      customType={customMeta?.customType ?? "node-bg-result"}
      text={text}
      meta={customMeta?.bgEvent}
    />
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

export interface ScrollMemory {
  scrollTop: number;
  stickToBottom: boolean;
}

const SCROLL_BOTTOM_THRESHOLD_PX = 48;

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
  initialScrollMemory,
  onSaveScrollMemory,
  focusComposerSignal,
  previewEmpty,
  onEnsureNodesLoaded,
  onRetryNodes,
  onSelectModel,
  onSelectThinking,
  onRetryRecovery,
  onDismissRecovery,
  onNewSession,
  onOpenNodes,
  onOpenAllSettings,
  onSubmitInput,
  isCreatingSession = false,
  submitDisabledReason = null,
  usageDisplayMode = DEFAULT_USAGE_DISPLAY_MODE,
  currentModelContextWindow,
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
  initialScrollMemory?: ScrollMemory;
  onSaveScrollMemory?: (sessionId: string, pos: ScrollMemory) => void;
  focusComposerSignal?: number;
  previewEmpty?: boolean;
  onEnsureNodesLoaded: () => void;
  onRetryNodes: () => void;
  onSelectModel: (modelKey: string) => void;
  onSelectThinking: (level: string) => void;
  onRetryRecovery: () => void;
  onDismissRecovery: () => void;
  onNewSession: () => void;
  onOpenNodes: () => void;
  onOpenAllSettings: () => void;
  onSubmitInput?: (options?: { asNew?: boolean; starter?: string }) => Promise<void> | void;
  isCreatingSession?: boolean;
  submitDisabledReason?: string | null;
  usageDisplayMode?: UsageDisplayMode;
  currentModelContextWindow?: number;
}) {
  const rawMessages = useMemo(() => buildUiMessages(state), [state]);
  const latestSessionPlan = useMemo(
    () => extractLatestSessionPlan(state.committed),
    [state.committed],
  );
  const sessionUsage = useMemo(
    () => deriveSessionUsage(state.committed),
    [state.committed],
  );
  const contextOccupancy = useMemo(
    () => deriveContextOccupancy(sessionUsage.latestContext, state.model, currentModelContextWindow),
    [sessionUsage.latestContext, state.model, currentModelContextWindow],
  );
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
  const isWelcomeMode = (state.hydrated || Boolean(previewEmpty)) && rawMessages.length === 0 && !state.isRunning && !hasQueue && input.pending.length === 0;
  const hasActiveTool = useMemo(() => {
    if (!state.isRunning) return false;
    for (let i = rawMessages.length - 1; i >= 0; i--) {
      const msg = rawMessages[i];
      if (msg.role === "user") break;
      if (msg.role === "assistant" && !msg.interruption && msg.toolCalls.some((tc) => tc.result === undefined)) {
        return true;
      }
    }
    return false;
  }, [state.isRunning, rawMessages]);
  const imagePicker = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const cursorRafRef = useRef<number | null>(null);
  const initialScrollMemoryRef = useRef(initialScrollMemory);
  const shouldRestoreScroll = Boolean(
    initialScrollMemoryRef.current && !initialScrollMemoryRef.current.stickToBottom,
  );
  const [allowAutoScroll, setAllowAutoScroll] = useState(!shouldRestoreScroll);
  const hydratedRef = useRef(state.hydrated);
  hydratedRef.current = state.hydrated;
  const restoredRef = useRef(false);
  const onSaveScrollMemoryRef = useRef(onSaveScrollMemory);
  onSaveScrollMemoryRef.current = onSaveScrollMemory;
  const listboxId = useId();
  const welcomeNodesLabelId = useId();
  const welcomeStartersLabelId = useId();
  const [cursorPos, setCursorPos] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [openModelSignal, setOpenModelSignal] = useState(0);
  const [slashNotice, setSlashNotice] = useState<string | null>(null);
  const prevSubmitDisabledReasonRef = useRef<string | null>(submitDisabledReason);
  useEffect(() => {
    const prevReason = prevSubmitDisabledReasonRef.current;
    prevSubmitDisabledReasonRef.current = submitDisabledReason;
    if (prevReason && prevReason !== submitDisabledReason) {
      setSlashNotice((cur) => (cur === prevReason ? null : cur));
    }
  }, [submitDisabledReason]);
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
    setConfirmingDismissRecovery(false);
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

  useLayoutEffect(() => {
    if (!state.hydrated || restoredRef.current) return;
    restoredRef.current = true;
    const saved = initialScrollMemoryRef.current;
    const el = viewportRef.current;
    if (!saved || saved.stickToBottom || !el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll === 0) {
      setAllowAutoScroll(true);
      onSaveScrollMemoryRef.current?.(sessionId, { scrollTop: 0, stickToBottom: true });
      return;
    }
    el.scrollTop = Math.min(Math.max(0, saved.scrollTop), maxScroll);
  }, [state.hydrated, sessionId]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const recordScroll = (isCleanup = false) => {
      if (!hydratedRef.current || !restoredRef.current || !el.isConnected) return;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const stickToBottom = maxScroll === 0 || maxScroll - el.scrollTop <= SCROLL_BOTTOM_THRESHOLD_PX;
      if (!isCleanup && stickToBottom) {
        setAllowAutoScroll(true);
      }
      onSaveScrollMemoryRef.current?.(sessionId, { scrollTop: el.scrollTop, stickToBottom });
    };
    const onScroll = () => recordScroll(false);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      recordScroll(true);
    };
  }, [sessionId]);

  useEffect(() => {
    if (!focusComposerSignal) return;
    const raf = requestAnimationFrame(() => {
      if (document.querySelector("dialog[open], .composer-model-controls [role='dialog'], [data-usage-popover]")) return;
      const active = document.activeElement;
      if (
        active instanceof Element &&
        active.closest(".composer-model-controls, [role='dialog'], [role='menu'], [role='listbox'], .sidebar-open, .nodes-drawer")
      ) {
        return;
      }
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [focusComposerSignal]);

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
  const activeTrigger = !isCreatingSession && rawTrigger && rawTrigger.key !== dismissedKey ? rawTrigger : null;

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
    if (sessionId === DRAFT_SESSION_ID || abortingRef.current) return;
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
    if (isCreatingSession) return;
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
  }, [isCreatingSession, inputs, sessionId]);

  const { compacting, runCompact } = useSessionCompaction({
    client,
    sessionId,
    isRunning: state.isRunning,
    recovering: state.recovering,
    onError,
    setSlashNotice,
  });

  const executeSlashCommand = useCallback((cmdId: SlashCommandId, args?: string) => {
    if (isCreatingSession) return;
    setDismissedKey(null);
    if (cmdId === "compact") {
      if (sessionId === DRAFT_SESSION_ID || state.isRunning || state.recovering || compacting) {
        if (!args) {
          setCursorPos(0);
          inputs.setDraft(sessionId, { text: "" });
        }
        void runCompact(args);
        return;
      }
      setCursorPos(0);
      inputs.setDraft(sessionId, { text: "" });
      void runCompact(args);
      return;
    }
    setSlashNotice(null);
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
  }, [isCreatingSession, inputs, sessionId, state.isRunning, state.recovering, compacting, runCompact, hasQueue, input.clearing, onNewSession, onOpenNodes, onCancel, onOpenAllSettings]);

  const pickNodeMention = useCallback((nodeName: string) => {
    if (isCreatingSession || !activeTrigger || activeTrigger.kind !== "node") return;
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
  }, [isCreatingSession, activeTrigger, input.draft.text, inputs, sessionId]);

  const insertNodeChip = useCallback((nodeName: string) => {
    if (isCreatingSession) return;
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
  }, [isCreatingSession, cursorPos, inputs, sessionId]);

  const submitInput = useCallback(
    (options?: { asNew?: boolean; starter?: string }) => {
      if (isCreatingSession) return;
      if (submitDisabledReason) {
        setSlashNotice(submitDisabledReason);
        return;
      }
      if (onSubmitInput) {
        return onSubmitInput(options);
      }
      return inputs.submit(sessionId, options);
    },
    [isCreatingSession, submitDisabledReason, onSubmitInput, inputs, sessionId],
  );

  const submitComposer = useCallback(() => {
    if (isCreatingSession) return;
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
        executeSlashCommand(exact.command.id, exact.args);
      } else {
        if (!exact.args) {
          inputs.setDraft(sessionId, { text: "" });
          setCursorPos(0);
        }
        setSlashNotice(exact.unavailableReason ?? "Command is unavailable right now.");
      }
      return;
    }
    if (submitDisabledReason) {
      setSlashNotice(submitDisabledReason);
      return;
    }
    setSlashNotice(null);
    setAllowAutoScroll(true);
    void submitInput();
  }, [
    isCreatingSession,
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
    submitDisabledReason,
    submitInput,
  ]);

  const runtime = useExternalStoreRuntime<HecatosUiMessage>({
    isRunning: state.isRunning,
    messages,
    convertMessage: toThreadMessageLike,
    onNew: async (message) => {
      if (isCreatingSession) return;
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      setAllowAutoScroll(true);
      await submitInput({ starter: text });
    },
    onCancel,
  });

  const UserMessage = useCallback(
    () => (
      <MessagePrimitive.Root className="msg-row msg-row-user">
        <div className="msg-user-col">
          <div className="msg-bubble msg-bubble-user">
            <MessagePrimitive.Parts components={{ Text: UserTextPart }} />
          </div>
          <div className="msg-action-slot msg-action-slot-user">
            <ActionBarPrimitive.Root className="msg-action-bar">
              <ActionBarPrimitive.Copy className="msg-action-btn" title="Copy message">
                <Copy size={13} className="icon-default" aria-hidden="true" />
                <Check size={13} className="icon-copied" aria-hidden="true" />
                <span>Copy</span>
              </ActionBarPrimitive.Copy>
            </ActionBarPrimitive.Root>
          </div>
        </div>
      </MessagePrimitive.Root>
    ),
    [],
  );

  const AssistantMessage = useCallback(
    function AssistantMessage() {
      const interruption = useAuiState((s) => s.message.metadata.custom.interruption);
      const isLast = useAuiState((s) => s.message.isLast);
      const [groupToggleState, setGroupToggleState] = useState<{
        expanded: Record<number, boolean>;
        opened: Record<number, boolean>;
      }>({ expanded: {}, opened: {} });

      const onToggleGroup = useCallback((ordinal: number) => {
        setGroupToggleState((prev) => {
          const nextExpanded = !prev.expanded[ordinal];
          return {
            expanded: { ...prev.expanded, [ordinal]: nextExpanded },
            opened:
              nextExpanded && !prev.opened[ordinal]
                ? { ...prev.opened, [ordinal]: true }
                : prev.opened,
          };
        });
      }, []);

      return (
      <MessagePrimitive.Root
        className="msg-row msg-row-assistant"
        data-last-message={isLast ? "true" : undefined}
      >
        <div className="msg-avatar" aria-hidden="true">
          <HecatosLogo size={18} />
        </div>
        <div className="msg-assistant-col">
          <div className="msg-assistant-body">
            <MessagePrimitive.GroupedParts groupBy={groupAssistantParts} indicator="never">
              {({ part, children }) => {
                switch (part.type) {
                  case "group-process":
                    return (
                      <ProcessGroup
                        indices={part.indices}
                        expandedGroups={groupToggleState.expanded}
                        openedGroups={groupToggleState.opened}
                        onToggleGroup={onToggleGroup}
                      >
                        {children}
                      </ProcessGroup>
                    );
                  case "text":
                    return <AssistantTextPart text={part.text} />;
                  case "reasoning":
                    return (
                      <ProcessReasoningItem
                        text={part.text}
                        isStreaming={part.status.type === "running"}
                      />
                    );
                  case "tool-call":
                    return <ToolFallback {...part} />;
                  case "data":
                    if (part.name === "step-note") {
                      return <ProcessStepNote data={part.data} />;
                    }
                    if (part.name === "bg-event") {
                      return <ProcessBgEventItem data={part.data} />;
                    }
                    return null;
                  default:
                    return null;
                }
              }}
            </MessagePrimitive.GroupedParts>
            {typeof interruption === "string" && <div className="reply-interruption">{interruption}</div>}
          </div>
          <div className="msg-action-slot">
            <ActionBarPrimitive.Root hideWhenRunning className="msg-action-bar">
              <ActionBarPrimitive.Copy className="msg-action-btn" title="Copy reply">
                <Copy size={13} className="icon-default" />
                <Check size={13} className="icon-copied" />
                <span>Copy</span>
              </ActionBarPrimitive.Copy>
              <TurnUsagePopover />
            </ActionBarPrimitive.Root>
          </div>
        </div>
      </MessagePrimitive.Root>
      );
    },
    [ToolFallback],
  );

  const SystemMessage = SystemMessageRow;

  return (
    <UsageDisplayModeContext.Provider value={usageDisplayMode}>
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className={`thread-root ${isWelcomeMode ? "thread-root-welcome" : ""}`}>
        <ThreadPrimitive.Viewport
          ref={viewportRef}
          className="thread-viewport"
          scrollToBottomOnInitialize={!shouldRestoreScroll}
          autoScroll={allowAutoScroll}
        >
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

          <ThreadPrimitive.ScrollToBottom
            className="scroll-bottom-btn"
            title="Scroll to bottom"
            onClick={() => setAllowAutoScroll(true)}
          >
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
          {!isWelcomeMode && latestSessionPlan && (
            <SessionPlanPanel
              key={sessionId}
              plan={latestSessionPlan}
              isRunning={state.isRunning}
            />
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
              readOnly={isCreatingSession}
              aria-busy={isCreatingSession || undefined}
              value={input.draft.text}
              onChange={(event) => {
                if (isCreatingSession) return;
                setSlashNotice(null);
                setCursorPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
                inputs.setDraft(sessionId, { text: event.currentTarget.value });
              }}
              onPaste={(event) => {
                if (isCreatingSession) {
                  event.preventDefault();
                  return;
                }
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
              onClick={(event) => {
                if (isCreatingSession) return;
                setCursorPos(event.currentTarget.selectionStart ?? 0);
              }}
              onKeyUp={(event) => {
                if (isCreatingSession) return;
                setCursorPos(event.currentTarget.selectionStart ?? 0);
              }}
              onSelect={(event) => {
                if (isCreatingSession) return;
                setCursorPos(event.currentTarget.selectionStart ?? 0);
              }}
              onKeyDown={(event) => {
                if (isCreatingSession) {
                  if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
                  return;
                }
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
                        disabled={isCreatingSession}
                        onClick={() => {
                          if (isCreatingSession) return;
                          inputs.setDraft(sessionId, {
                            images: input.draft.images.filter((_, item) => item !== index),
                          });
                        }}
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
                {!isWelcomeMode && <ContextMeter occupancy={contextOccupancy} />}
                {(isCreatingSession || compacting || input.readingImages || state.isRunning || submitDisabledReason) && (
                  <span className="composer-hint">
                    {isCreatingSession
                      ? "Starting session…"
                      : compacting
                        ? "Compacting context…"
                        : input.readingImages
                          ? "Reading attachments…"
                          : state.isRunning
                            ? <span className="hint-live">● Running</span>
                            : submitDisabledReason}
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
                    if (isCreatingSession) return;
                    void inputs.attach(sessionId, files);
                  }}
                />
                <button type="button" className="icon-btn" title="Attach image" disabled={isCreatingSession || input.readingImages} onClick={() => imagePicker.current?.click()}>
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
                  <button type="button" className="composer-send-new" disabled={isCreatingSession || input.readingImages || Boolean(submitDisabledReason)} onClick={() => void submitInput({ asNew: true })}>
                    Send as new
                  </button>
                ) : (
                  <button type="submit" className="btn-send" title={submitDisabledReason ?? "Send"} disabled={!hasDraft || isCreatingSession || input.readingImages || Boolean(submitDisabledReason)}>
                    <SendHorizontal size={15} />
                  </button>
                )}
              </div>
            </div>
          </form>

          {!isWelcomeMode && <SessionUsageBar usage={sessionUsage} mode={usageDisplayMode} />}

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
                        disabled={isCreatingSession}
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
                    disabled={isCreatingSession || input.readingImages || Boolean(submitDisabledReason)}
                    title={submitDisabledReason ?? item.prompt}
                    onClick={() => {
                      if (isCreatingSession) return;
                      if (submitDisabledReason) {
                        setSlashNotice(submitDisabledReason);
                        return;
                      }
                      setSlashNotice(null);
                      setAllowAutoScroll(true);
                      void submitInput({ starter: item.prompt });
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
    </UsageDisplayModeContext.Provider>
  );
}

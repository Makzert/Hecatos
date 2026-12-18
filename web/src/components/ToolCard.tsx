import { createContext, useContext, useEffect, useMemo, useState, type PropsWithChildren } from "react";
import { useAuiState, type ToolCallMessagePartProps } from "@assistant-ui/react";
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Sparkles,
  Terminal,
  Video as VideoIcon,
  Wrench,
  XCircle,
} from "lucide-react";
import { parseBgWatcherEventDisplay, type BgWatcherEventMeta } from "../ag-ui-state.ts";
import type { WebBrainClient } from "../brain-api.ts";
import { reportsBackgroundRunning, toolActionLabel } from "../tool-action.ts";
import { formatSessionPlanPreview } from "../session-plan.ts";
import {
  extractMediaDetails,
  extractToolResultText,
  formatDurationMs,
  getProcessGroupOrdinal,
  parseBgStepPayload,
  parseStepNoteText,
  parseSubagentBatchDisplay,
  summarizeProcessGroup,
  type MediaDetails,
  type SubagentBatchDisplay,
  type SubagentTaskDisplay,
} from "../tool-display.ts";
import { MarkdownText } from "./MarkdownText.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

function InlineMediaPreview({
  client,
  sessionId,
  media,
}: {
  client: WebBrainClient;
  sessionId: string;
  media: MediaDetails;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(media.mediaType === "image");
  const [attempt, setAttempt] = useState(0);
  const [elementError, setElementError] = useState(false);

  useEffect(() => {
    if (!revealed) return;
    const abort = new AbortController();
    let disposed = false;
    let created: string | null = null;
    setBlobUrl(null);
    setError(null);
    setElementError(false);
    client
      .fetchMediaBlobUrl(sessionId, media.node, media.path, abort.signal)
      .then((url) => {
        if (disposed || abort.signal.aborted) {
          URL.revokeObjectURL(url);
          return;
        }
        created = url;
        setBlobUrl(url);
      })
      .catch((err) => {
        if (!disposed && !abort.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      disposed = true;
      abort.abort();
      if (created) URL.revokeObjectURL(created);
    };
  }, [client, sessionId, media.node, media.path, revealed, attempt]);

  if (!revealed) {
    return (
      <button type="button" className="media-reveal-btn" onClick={() => setRevealed(true)}>
        <VideoIcon size={16} />
        <span>
          Click to load &amp; play video from {media.node}: {media.path}
        </span>
      </button>
    );
  }
  if (error) {
    return (
      <div className="tool-error-inline">
        Media preview unavailable: {error}{" "}
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button>
      </div>
    );
  }
  if (!blobUrl) {
    return (
      <div className="media-loading">
        <Loader2 size={14} className="spin" /> Loading media from {media.node}...
      </div>
    );
  }
  if (media.mediaType === "image") {
    return (
      <div className="media-preview-box">
        <img src={blobUrl} alt={media.path} className="media-img" onError={() => setElementError(true)} />
        {elementError && <div className="tool-error-inline">Image could not be displayed. <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
      </div>
    );
  }
  return (
    <div className="media-preview-box">
      <video src={blobUrl} controls className="media-video" onError={() => setElementError(true)} />
      {elementError && <div className="tool-error-inline">Video could not be played. <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
    </div>
  );
}

function SubagentTaskCard({ task }: { task: SubagentTaskDisplay }) {
  const isUnfinished = task.status === "unknown_outcome";
  const isFailed = task.status !== "succeeded" && task.status !== "running" && !isUnfinished;
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(task.output || task.taskPrompt || task.error);

  const durationLabel = formatDurationMs(task.durationMs);
  const statusClass =
    task.status === "running"
      ? "pill-state-running"
      : task.status === "succeeded"
        ? "pill-state-ok"
        : isUnfinished
          ? "pill-state-unfinished"
          : "pill-state-error";
  const statusLabel =
    task.status === "running"
      ? "Running"
      : task.status === "succeeded"
        ? "Done"
        : isUnfinished
          ? "Unfinished"
          : task.status === "timed_out"
            ? "Timeout"
            : task.status === "canceled"
              ? "Canceled"
              : task.status === "interrupted"
                ? "Interrupted"
                : "Failed";

  return (
    <div className={`subagent-task-card ${isFailed ? "subagent-task-card-error" : ""}`}>
      <button
        type="button"
        className="subagent-task-toggle"
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
        onClick={() => {
          setOpen((v) => !v);
        }}
      >
        <span className="subagent-task-top">
          <span className="subagent-task-title">
            {hasDetail && (
              <span className="tool-chevron" aria-hidden="true">
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
            )}
            <span className="subagent-task-name" title={task.name}>{task.name}</span>
          </span>
          <span className={`tool-state-pill ${statusClass}`}>
            {task.status === "running" ? (
              <Loader2 size={11} className="spin" aria-hidden="true" />
            ) : task.status === "succeeded" ? (
              <CheckCircle2 size={11} aria-hidden="true" />
            ) : isUnfinished ? (
              <AlertCircle size={11} aria-hidden="true" />
            ) : (
              <XCircle size={11} aria-hidden="true" />
            )}
            {statusLabel}
          </span>
        </span>
        <span className="subagent-task-meta">
          <span className={`subagent-mode-pill subagent-mode-${task.mode}`}>{task.mode}</span>
          {task.nodes.map((node) => (
            <span key={node} className="tool-badge tool-badge-trunc" title={node}>{node}</span>
          ))}
          {durationLabel && <span className="subagent-meta-text">{durationLabel}</span>}
          {task.turnsUsed !== undefined && <span className="subagent-meta-text">{task.turnsUsed}t</span>}
        </span>
      </button>
      {task.error && !open && <div className="subagent-task-error-snippet">{task.error}</div>}
      {open && hasDetail && (
        <div className="subagent-task-detail">
          {task.error && <div className="subagent-task-error-snippet">{task.error}</div>}
          {task.output ? (
            <pre className="tool-code tool-output">{task.output}</pre>
          ) : task.taskPrompt ? (
            <div className="subagent-task-prompt">{task.taskPrompt}</div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function SubagentBatchPanel({
  batch,
  argsObj,
  resultText,
  partialText,
  isRunning,
  isError,
  copied,
  onCopy,
}: {
  batch: SubagentBatchDisplay;
  argsObj: Record<string, any>;
  resultText: string;
  partialText?: string;
  isRunning: boolean;
  isError?: boolean;
  copied: boolean;
  onCopy: (e: React.MouseEvent) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);

  return (
    <div className="subagent-batch-panel">
      <div className="subagent-batch-grid">
        {batch.tasks.map((task) => (
          <SubagentTaskCard key={`${task.index}:${task.sessionId ?? task.name}`} task={task} />
        ))}
      </div>
      {partialText && isRunning && (
        <div className="tool-section">
          <div className="tool-section-label">Live Progress</div>
          <pre className="tool-code tool-output">{partialText}</pre>
        </div>
      )}
      <div className="subagent-batch-footer">
        <button
          type="button"
          className="md-copy-btn"
          aria-expanded={showRaw}
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? "Hide raw" : "Show raw"}
        </button>
        {resultText && (
          <button type="button" className="md-copy-btn" onClick={onCopy} title="Copy output">
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        )}
      </div>
      {showRaw && (
        <>
          {Object.keys(argsObj).length > 0 && (
            <div className="tool-section">
              <div className="tool-section-label">Arguments</div>
              <pre className="tool-code tool-args">{JSON.stringify(argsObj, null, 2)}</pre>
            </div>
          )}
          {resultText && (
            <div className="tool-section">
              <div className="tool-section-label">Raw Output</div>
              <pre className={`tool-code tool-output ${isError ? "tool-output-error" : ""}`}>{resultText}</pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const ProcessReasoningDirectContext = createContext(false);

export function BgWatcherCard({
  customType,
  text,
  meta,
}: {
  customType: string;
  text: string;
  meta?: BgWatcherEventMeta;
}) {
  const [open, setOpen] = useState(false);
  const { copied, copy } = useCopyFeedback(1500);
  const parsed = useMemo(
    () => parseBgWatcherEventDisplay(customType, text, meta),
    [customType, text, meta],
  );
  const title = parsed.isUnconfirmed
    ? "Background task unconfirmed"
    : parsed.kind === "progress"
      ? "Background task running"
      : "Background task result";
  const statusLabel = parsed.isUnconfirmed
    ? (parsed.status ?? "unconfirmed")
    : parsed.kind === "progress"
      ? (parsed.status ?? "watching")
      : parsed.exitCode !== undefined
        ? `exit ${parsed.exitCode}`
        : (parsed.status ?? "done");
  const pillClass = parsed.isUnconfirmed || parsed.kind === "progress"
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
        <span className="compaction-chevron" aria-hidden="true">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
        <Terminal size={13} className="bg-event-icon" aria-hidden="true" />
        <span className="bg-event-title">{title}</span>
        {parsed.node && <span className="bg-event-node" title={parsed.node}>{parsed.node}</span>}
        {parsed.bgId && <span className="bg-event-id" title={parsed.bgId}>{parsed.bgId.slice(0, 12)}</span>}
        {parsed.durationText && <span className="bg-event-meta">{parsed.durationText}</span>}
        <span className={`bg-event-pill ${pillClass}`}>{statusLabel}</span>
      </button>
      {open && (
        <div className="bg-event-body-wrap">
          {parsed.body && (
            <div className="bg-event-body-header">
              <span className="tool-section-label">Output</span>
              <button
                type="button"
                className="md-copy-btn"
                onClick={() => copy(parsed.body)}
                title="Copy output"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          )}
          <pre className="bg-event-body">{parsed.body || "(empty)"}</pre>
        </div>
      )}
    </div>
  );
}

export function ProcessReasoningItem({
  text,
  isStreaming,
}: {
  text: string;
  isStreaming: boolean;
}) {
  const directMode = useContext(ProcessReasoningDirectContext);
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const isLast = useAuiState((s) => s.message.isLast);
  const messageStatusType = useAuiState((s) => s.message.status?.type);
  const [open, setOpen] = useState(directMode);
  if (!text.trim()) return null;

  if (directMode) {
    return <div className="process-reasoning-direct">{text}</div>;
  }

  const isLiveStreaming =
    isStreaming && isLast && threadRunning && messageStatusType !== "incomplete";
  const normalized = text.replace(/\s+/g, " ").trim();
  const preview = normalized.slice(0, 90);
  return (
    <div className="reasoning-block">
      <button
        type="button"
        className="reasoning-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Sparkles size={13} className="reasoning-icon" aria-hidden="true" />
        <span className="reasoning-label">{isLiveStreaming ? "Thinking…" : "Reasoning"}</span>
        {!open && preview && (
          <span className="reasoning-preview">
            {preview}
            {normalized.length > 90 ? "…" : ""}
          </span>
        )}
        <span className="reasoning-chevron" aria-hidden="true">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>
      {open && <div className="reasoning-body">{text}</div>}
    </div>
  );
}

export function ProcessStepNote({ data }: { data: unknown }) {
  const text = parseStepNoteText(data);
  if (!text) return null;
  return (
    <div className="process-step-note">
      <MarkdownText text={text} />
    </div>
  );
}

export function ProcessBgEventItem({ data }: { data: unknown }) {
  const payload = parseBgStepPayload(data);
  if (!payload) return null;
  return (
    <BgWatcherCard
      customType={payload.customType}
      text={payload.text}
      meta={payload.meta}
    />
  );
}

export function ProcessGroup({
  indices,
  expandedGroups,
  openedGroups,
  onToggleGroup,
  children,
}: PropsWithChildren<{
  indices: readonly number[];
  expandedGroups: Record<number, boolean>;
  openedGroups: Record<number, boolean>;
  onToggleGroup: (ordinal: number) => void;
}>) {
  const parts = useAuiState((s) => s.message.parts);
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  const isLast = useAuiState((s) => s.message.isLast);
  const messageStatusType = useAuiState((s) => s.message.status?.type);

  const isMessageRunning = isLast && threadRunning && messageStatusType !== "incomplete";
  const isTailActive =
    isMessageRunning && indices.length > 0 && indices[indices.length - 1] === parts.length - 1;

  const ordinal = useMemo(
    () => (indices.length > 0 ? getProcessGroupOrdinal(parts, indices[0]) : 0),
    [parts, indices],
  );
  const summary = useMemo(
    () => summarizeProcessGroup(parts, indices, { isRunning: isMessageRunning, isTailActive }),
    [parts, indices, isMessageRunning, isTailActive],
  );

  if (
    summary.reasoningCount === 0 &&
    summary.noteCount === 0 &&
    summary.toolCount === 0 &&
    summary.bgEventCount === 0
  ) {
    return null;
  }

  const expanded = Boolean(expandedGroups[ordinal]);
  const hasExpanded = Boolean(openedGroups[ordinal]);
  const shouldRenderBody = expanded || hasExpanded;

  const stateClass = summary.isActive
    ? "process-group-active"
    : summary.errorCount > 0
      ? "process-group-error"
      : summary.pendingToolCount > 0
        ? "process-group-unfinished"
        : "";

  return (
    <div className={`process-group ${stateClass}`}>
      <button
        type="button"
        className="process-group-header"
        aria-expanded={expanded}
        onClick={() => onToggleGroup(ordinal)}
      >
        <span className="process-group-main">
          <span className="tool-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <span className="process-group-status-icon" aria-hidden="true">
            {summary.isActive ? (
              <Loader2 size={13} className="spin process-icon-active" />
            ) : summary.reasoningOnly ? (
              <Sparkles size={13} className="process-icon-reasoning" />
            ) : summary.errorCount > 0 ? (
              <XCircle size={13} className="process-icon-error" />
            ) : summary.pendingToolCount > 0 ? (
              <AlertCircle size={13} className="process-icon-unfinished" />
            ) : (
              <CheckCircle2 size={13} className="process-icon-ok" />
            )}
          </span>
          <span className="process-group-label">{summary.label}</span>
          {!expanded && summary.preview && (
            <span className="process-group-preview" title={summary.preview}>
              {summary.preview}
            </span>
          )}
        </span>
        {(summary.errorCount > 0 || summary.hasMedia || summary.nodes.length > 0) && (
          <span className="process-group-pills">
            {summary.errorCount > 0 && (
              <span className="process-pill-error">{summary.errorCount} failed</span>
            )}
            {summary.hasMedia && (
              <span className="process-pill-media">Media</span>
            )}
            {summary.nodes.map((node) => (
              <span key={node} className="tool-badge tool-badge-trunc" title={node}>{node}</span>
            ))}
            {summary.extraNodeCount > 0 && (
              <span className="tool-badge">+{summary.extraNodeCount}</span>
            )}
          </span>
        )}
      </button>
      {shouldRenderBody && (
        <ProcessReasoningDirectContext.Provider value={summary.reasoningOnly}>
          <div className="process-group-body" hidden={!expanded}>
            <div className={summary.reasoningOnly ? "process-group-direct" : "process-group-timeline"}>
              {children}
            </div>
          </div>
        </ProcessReasoningDirectContext.Provider>
      )}
    </div>
  );
}

export function createHecatosToolFallback(client: WebBrainClient, sessionId: string) {
  return function HecatosToolCard(props: ToolCallMessagePartProps) {
    const { toolName, args, result, isError, status, artifact } = props;
    const threadRunning = useAuiState((s) => s.thread.isRunning);
    const isLast = useAuiState((s) => s.message.isLast);
    const hasResult = result !== undefined;
    const isRunning =
      !hasResult && isLast && threadRunning && status.type !== "incomplete";
    const isUnfinished = !hasResult && !isRunning;
    const isExec = toolName === "node_exec" || toolName === "node_bg" || toolName === "node_session";
    const isFile = ["node_read", "node_write", "node_edit", "node_list", "node_fs"].includes(toolName);
    const isSubagent = toolName === "subagent";
    const isMedia = toolName === "node_image" || toolName === "node_video";
    const isStatus = toolName === "node_status";

    const argsObj = (args && typeof args === "object" ? args : {}) as Record<string, any>;
    const subagentBatch = useMemo(
      () => (isSubagent ? parseSubagentBatchDisplay(argsObj, result, isRunning) : null),
      [isSubagent, argsObj, result, isRunning],
    );
    const hasSubagentErrors = Boolean(subagentBatch && subagentBatch.failed > 0);
    const effectiveError = Boolean(isError) || hasSubagentErrors;

    const [expanded, setExpanded] = useState(false);
    const { copied, copy } = useCopyFeedback(1500);

    const nodeLabel = typeof argsObj.node === "string" ? argsObj.node : undefined;
    const cmdLabel =
      isSubagent && subagentBatch
        ? isRunning || isUnfinished
          ? `${subagentBatch.total} task${subagentBatch.total === 1 ? "" : "s"}`
          : `${subagentBatch.succeeded}/${subagentBatch.total} succeeded`
        : toolName === "session_plan"
          ? formatSessionPlanPreview(argsObj)
          : toolActionLabel(toolName, argsObj) ??
            (Array.isArray(argsObj.tasks)
              ? `${argsObj.tasks.length} subagent task(s)`
              : typeof argsObj.task === "string" && argsObj.task.trim()
                ? argsObj.task.trim()
                : undefined);
    const partialText =
      typeof (artifact as any)?.partialText === "string" ? ((artifact as any).partialText as string) : undefined;
    const resultText = extractToolResultText(result);
    const media = extractMediaDetails(result);
    const resultRecord = result as Record<string, any> | undefined;
    const details = resultRecord?.details && typeof resultRecord.details === "object" ? resultRecord.details as Record<string, unknown> : {};
    const isBackgroundRunning = isExec && reportsBackgroundRunning(details);
    const transferDirection = toolName === "node_transfer" && typeof details.sourceNode === "string" && typeof details.targetNode === "string"
      ? `${details.sourceNode} → ${details.targetNode}`
      : toolName === "node_upload" && typeof details.targetNode === "string"
        ? `Local → ${details.targetNode}`
        : toolName === "node_download" && typeof details.sourceNode === "string"
          ? `${details.sourceNode} → Local`
          : undefined;

    const Icon = isExec
      ? Terminal
      : isSubagent
        ? Layers
        : isMedia
          ? ImageIcon
          : isStatus
            ? Activity
            : isFile
              ? FileCode2
              : Wrench;

    const handleCopyOutput = (e: React.MouseEvent) => {
      e.stopPropagation();
      const text = resultText || partialText || JSON.stringify(argsObj, null, 2);
      copy(text);
    };

    return (
      <div className={`tool-card ${effectiveError ? "tool-card-error" : ""} ${isRunning ? "tool-card-running" : ""}`}>
        <button
          type="button"
          className="tool-card-header"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((v) => !v);
          }}
        >
          <span className="tool-card-left">
            <span className="tool-chevron">{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
            <span className="tool-icon-wrap">
              <Icon size={13} />
            </span>
            <span className="tool-name">{toolName}</span>
            {nodeLabel && <span className="tool-badge tool-badge-trunc" title={nodeLabel}>{nodeLabel}</span>}
            {cmdLabel && <span className="tool-summary">{cmdLabel}</span>}
            {transferDirection && <span className="tool-summary">{transferDirection}</span>}
          </span>
          <span className="tool-card-status">
            {isRunning ? (
              <span className="tool-state-pill pill-state-running">
                <Loader2 size={12} className="spin" /> Running
              </span>
            ) : isUnfinished ? (
              <span className="tool-state-pill pill-state-unfinished">
                <AlertCircle size={12} /> {status.type === "incomplete" && status.reason === "cancelled" ? "Canceled" : "Unfinished"}
              </span>
            ) : effectiveError ? (
              <span className="tool-state-pill pill-state-error">
                <XCircle size={12} /> {hasSubagentErrors && subagentBatch && subagentBatch.succeeded > 0 ? "Partial" : "Failed"}
              </span>
            ) : isBackgroundRunning ? (
              <span className="tool-state-pill pill-state-running">
                <Loader2 size={12} className="spin" /> Running in background
              </span>
            ) : (
              <span className="tool-state-pill pill-state-ok">
                <CheckCircle2 size={12} /> Done
              </span>
            )}
          </span>
        </button>

        {expanded && (
          <div className="tool-card-body">
            {isSubagent && subagentBatch ? (
              <SubagentBatchPanel
                batch={subagentBatch}
                argsObj={argsObj}
                resultText={resultText}
                partialText={partialText}
                isRunning={isRunning}
                isError={effectiveError}
                copied={copied}
                onCopy={handleCopyOutput}
              />
            ) : (
              <>
                {Object.keys(argsObj).length > 0 && (
                  <div className="tool-section">
                    <div className="tool-section-label">Arguments</div>
                    <pre className="tool-code tool-args">{JSON.stringify(argsObj, null, 2)}</pre>
                  </div>
                )}
                {partialText && isRunning && (
                  <div className="tool-section">
                    <div className="tool-section-label">Live Output</div>
                    <pre className="tool-code tool-output">{partialText}</pre>
                  </div>
                )}
                {media && !isError && <InlineMediaPreview client={client} sessionId={sessionId} media={media} />}
                {resultText && (
                  <div className="tool-section">
                    <div className="tool-section-header">
                      <span className="tool-section-label">Output</span>
                      <button type="button" className="md-copy-btn" onClick={handleCopyOutput} title="Copy output">
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copied ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                    <pre className={`tool-code tool-output ${isError ? "tool-output-error" : ""}`}>{resultText}</pre>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  };
}

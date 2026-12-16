import { useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";
import { useAuiState, type ToolCallMessagePartProps } from "@assistant-ui/react";
import {
  Activity,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Terminal,
  Video as VideoIcon,
  Wrench,
  XCircle,
} from "lucide-react";
import type { WebBrainClient } from "../brain-api.ts";
import {
  extractToolResultText,
  formatDurationMs,
  parseSubagentBatchDisplay,
  summarizeToolGroup,
  type SubagentBatchDisplay,
  type SubagentTaskDisplay,
} from "../tool-display.ts";
import { useCopyFeedback } from "./useCopyFeedback.ts";

interface MediaDetails {
  node: string;
  path: string;
  mediaType: "image" | "video";
  mimeType?: string;
  bytes?: number;
}

function extractMediaDetails(result: any): MediaDetails | undefined {
  const details = result?.details;
  if (
    details &&
    typeof details === "object" &&
    typeof details.node === "string" &&
    typeof details.path === "string" &&
    (details.mediaType === "image" || details.mediaType === "video")
  ) {
    return details as MediaDetails;
  }
  return undefined;
}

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
  const isFailed = task.status !== "succeeded" && task.status !== "running";
  const userToggledRef = useRef(false);
  const [open, setOpen] = useState(isFailed);
  const hasDetail = Boolean(task.output || task.taskPrompt || task.error);

  useEffect(() => {
    if (!userToggledRef.current && isFailed) {
      setOpen(true);
    }
  }, [isFailed]);

  const durationLabel = formatDurationMs(task.durationMs);
  const statusClass =
    task.status === "running"
      ? "pill-state-running"
      : task.status === "succeeded"
        ? "pill-state-ok"
        : "pill-state-error";
  const statusLabel =
    task.status === "running"
      ? "Running"
      : task.status === "succeeded"
        ? "Done"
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
          userToggledRef.current = true;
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

export function HecatosToolGroup({
  startIndex,
  endIndex,
  children,
}: PropsWithChildren<{ startIndex: number; endIndex: number }>) {
  const parts = useAuiState((s) => s.message.parts);
  const summary = useMemo(
    () => summarizeToolGroup(parts, startIndex, endIndex),
    [parts, startIndex, endIndex],
  );
  const isSingle = endIndex - startIndex < 1 || summary.total <= 1;
  const userToggledRef = useRef(false);
  const [expanded, setExpanded] = useState(() => summary.shouldAutoExpand);
  const [hasExpanded, setHasExpanded] = useState(() => isSingle || summary.shouldAutoExpand);

  useEffect(() => {
    if (isSingle) {
      setHasExpanded(true);
      return;
    }
    if (!userToggledRef.current && (summary.errorCount > 0 || summary.hasMedia)) {
      setExpanded(true);
      setHasExpanded(true);
    }
  }, [isSingle, summary.errorCount, summary.hasMedia]);

  const toggleGroup = () => {
    userToggledRef.current = true;
    setExpanded((prev) => {
      const next = !prev;
      if (next) setHasExpanded(true);
      return next;
    });
  };

  const statusText =
    summary.runningCount > 0
      ? `Running ${summary.completedCount + summary.errorCount}/${summary.total} steps…`
      : summary.errorCount > 0
        ? `${summary.total} steps · ${summary.errorCount} failed`
        : `${summary.total} steps completed`;

  const shouldRenderBody = isSingle || expanded || hasExpanded;

  return (
    <div
      className={
        isSingle
          ? "tool-group-single"
          : `tool-group ${summary.errorCount > 0 ? "tool-group-error" : ""} ${summary.runningCount > 0 ? "tool-group-running" : ""}`
      }
    >
      {!isSingle && (
        <button
          type="button"
          className="tool-group-header"
          aria-expanded={expanded}
          onClick={toggleGroup}
        >
          <span className="tool-group-left">
            <span className="tool-chevron" aria-hidden="true">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
            <span className="tool-group-status-icon" aria-hidden="true">
              {summary.runningCount > 0 ? (
                <Loader2 size={13} className="spin tool-group-icon-running" />
              ) : summary.errorCount > 0 ? (
                <XCircle size={13} className="tool-group-icon-error" />
              ) : (
                <CheckCircle2 size={13} className="tool-group-icon-ok" />
              )}
            </span>
            <span className="tool-group-label">{statusText}</span>
            {summary.runningCount > 0 && summary.errorCount > 0 && (
              <span className="tool-group-error-pill">{summary.errorCount} failed</span>
            )}
            {summary.nodes.map((node) => (
              <span key={node} className="tool-badge tool-badge-trunc" title={node}>{node}</span>
            ))}
            {summary.extraNodeCount > 0 && (
              <span className="tool-badge">+{summary.extraNodeCount}</span>
            )}
          </span>
        </button>
      )}
      {shouldRenderBody && (
        <div
          className={isSingle ? "tool-group-single-body" : "tool-group-body"}
          hidden={!isSingle && !expanded}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export function createHecatosToolFallback(client: WebBrainClient, sessionId: string) {
  return function HecatosToolCard(props: ToolCallMessagePartProps) {
    const { toolName, args, result, isError, status, artifact } = props;
    const isRunning = status.type === "running" || result === undefined;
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

    const userToggledRef = useRef(false);
    const [expanded, setExpanded] = useState(
      isMedia || effectiveError || (isExec && isRunning) || (isSubagent && (isRunning || hasSubagentErrors)),
    );
    const { copied, copy } = useCopyFeedback(1500);

    useEffect(() => {
      if (!userToggledRef.current && effectiveError) {
        setExpanded(true);
      }
    }, [effectiveError]);

    const nodeLabel = typeof argsObj.node === "string" ? argsObj.node : undefined;
    const cmdLabel =
      isSubagent && subagentBatch
        ? isRunning
          ? `${subagentBatch.total} task${subagentBatch.total === 1 ? "" : "s"}`
          : `${subagentBatch.succeeded}/${subagentBatch.total} succeeded`
        : typeof argsObj.command === "string"
          ? argsObj.command
          : typeof argsObj.path === "string"
            ? argsObj.path
            : Array.isArray(argsObj.tasks)
              ? `${argsObj.tasks.length} subagent task(s)`
              : typeof argsObj.task === "string"
                ? argsObj.task
                : undefined;
    const partialText =
      typeof (artifact as any)?.partialText === "string" ? ((artifact as any).partialText as string) : undefined;
    const resultText = extractToolResultText(result);
    const media = extractMediaDetails(result);
    const resultRecord = result as Record<string, any> | undefined;
    const details = resultRecord?.details && typeof resultRecord.details === "object" ? resultRecord.details as Record<string, unknown> : {};
    const backgroundStatus = isExec && (details.backgrounded === true || typeof details.bgId === "string")
      ? typeof details.status === "string" ? details.status : "running"
      : undefined;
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
            userToggledRef.current = true;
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
            {cmdLabel && <span className="tool-summary">{isExec ? `$ ${cmdLabel}` : cmdLabel}</span>}
            {transferDirection && <span className="tool-summary">{transferDirection}</span>}
          </span>
          <span className="tool-card-status">
            {isRunning ? (
              <span className="tool-state-pill pill-state-running">
                <Loader2 size={12} className="spin" /> Running
              </span>
            ) : effectiveError ? (
              <span className="tool-state-pill pill-state-error">
                <XCircle size={12} /> {hasSubagentErrors && subagentBatch && subagentBatch.succeeded > 0 ? "Partial" : "Failed"}
              </span>
            ) : (
              <span className="tool-state-pill pill-state-ok">
                <CheckCircle2 size={12} /> {backgroundStatus === "running" ? "Running in background" : "Done"}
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

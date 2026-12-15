import { useEffect, useState } from "react";
import type { ToolCallMessagePartProps } from "@assistant-ui/react";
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
import { useCopyFeedback } from "./useCopyFeedback.ts";

interface MediaDetails {
  node: string;
  path: string;
  mediaType: "image" | "video";
  mimeType?: string;
  bytes?: number;
}

function extractResultText(result: any): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n");
  }
  return JSON.stringify(result, null, 2);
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

export function createHecatosToolFallback(client: WebBrainClient, sessionId: string) {
  return function HecatosToolCard(props: ToolCallMessagePartProps) {
    const { toolName, args, result, isError, status, artifact } = props;
    const isRunning = status.type === "running" || result === undefined;
    const isExec = toolName === "node_exec" || toolName === "node_bg" || toolName === "node_session";
    const isFile = ["node_read", "node_write", "node_edit", "node_list", "node_fs"].includes(toolName);
    const isSubagent = toolName === "subagent";
    const isMedia = toolName === "node_image" || toolName === "node_video";
    const isStatus = toolName === "node_status";

    const [expanded, setExpanded] = useState(isMedia || Boolean(isError) || (isExec && isRunning));
    const { copied, copy } = useCopyFeedback(1500);

    const argsObj = (args && typeof args === "object" ? args : {}) as Record<string, any>;
    const nodeLabel = typeof argsObj.node === "string" ? argsObj.node : undefined;
    const cmdLabel =
      typeof argsObj.command === "string"
        ? argsObj.command
        : typeof argsObj.path === "string"
          ? argsObj.path
          : Array.isArray(argsObj.tasks)
            ? `${argsObj.tasks.length} subagent task(s)`
            : undefined;
    const partialText =
      typeof (artifact as any)?.partialText === "string" ? ((artifact as any).partialText as string) : undefined;
    const resultText = extractResultText(result);
    const media = extractMediaDetails(result);
    const resultRecord = result as Record<string, any> | undefined;
    const details = resultRecord?.details && typeof resultRecord.details === "object" ? resultRecord.details as Record<string, unknown> : {};
    const backgroundStatus = isExec && (details.backgrounded === true || typeof details.bgId === "string")
      ? typeof details.status === "string" ? details.status : "running"
      : undefined;
    const transferDirection = toolName === "node_transfer" && typeof details.sourceNode === "string" && typeof details.targetNode === "string"
      ? `${details.sourceNode} → ${details.targetNode}`
      : toolName === "node_upload" && typeof details.targetNode === "string"
        ? `本机 → ${details.targetNode}`
        : toolName === "node_download" && typeof details.sourceNode === "string"
          ? `${details.sourceNode} → 本机`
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
      <div className={`tool-card ${isError ? "tool-card-error" : ""} ${isRunning ? "tool-card-running" : ""}`}>
        <button type="button" className="tool-card-header" onClick={() => setExpanded((v) => !v)}>
          <span className="tool-card-left">
            <span className="tool-chevron">{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
            <span className="tool-icon-wrap">
              <Icon size={13} />
            </span>
            <span className="tool-name">{toolName}</span>
            {nodeLabel && <span className="tool-badge">{nodeLabel}</span>}
            {cmdLabel && <span className="tool-summary">{isExec ? `$ ${cmdLabel}` : cmdLabel}</span>}
            {transferDirection && <span className="tool-summary">{transferDirection}</span>}
          </span>
          <span className="tool-card-status">
            {isRunning ? (
              <span className="tool-state-pill pill-state-running">
                <Loader2 size={12} className="spin" /> Running
              </span>
            ) : isError ? (
              <span className="tool-state-pill pill-state-error">
                <XCircle size={12} /> Failed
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
          </div>
        )}
      </div>
    );
  };
}

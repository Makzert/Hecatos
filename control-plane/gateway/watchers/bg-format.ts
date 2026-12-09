import { fitUnreferencedToolText } from "../result-envelope.ts";
import type { BgWatcherRecord } from "./types.ts";

export const BG_WATCHER_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Display-only folding of carriage-return progress-bar overwrites (e.g. curl/docker/tqdm)
 * while preserving Windows CRLF (`\r\n`) and trailing `\r` lines without erasing content.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  const segments = text.split(/(\r\n|\n)/);
  for (let i = 0; i < segments.length; i += 2) {
    const line = segments[i];
    if (!line.includes("\r")) continue;
    const parts = line.split("\r").filter((part) => part.length > 0);
    segments[i] = parts.length > 0 ? parts[parts.length - 1] : "";
  }
  return segments.join("");
}

function formatSingleStream(tail: string, head: string | undefined, totalBytes: number | undefined): string {
  const foldedTail = collapseCarriageReturns(tail);
  if (!head) return foldedTail;
  const foldedHead = collapseCarriageReturns(head);
  const rawHeadBytes = Buffer.byteLength(head, "utf8");
  const rawTailBytes = Buffer.byteLength(tail, "utf8");
  const omitted = totalBytes !== undefined && Number.isFinite(totalBytes)
    ? Math.max(0, totalBytes - rawHeadBytes - rawTailBytes)
    : 0;
  if (omitted > 0) {
    return `${foldedHead}\n... [omitted ${omitted} bytes] ...\n${foldedTail}`;
  }
  return `${foldedHead}${foldedTail}`;
}

export function formatCombinedStreams(
  stdout: string,
  stderr: string,
  opts?: { stdoutHead?: string; stderrHead?: string; stdoutTotalBytes?: number; stderrTotalBytes?: number },
): string {
  const out = formatSingleStream(stdout, opts?.stdoutHead, opts?.stdoutTotalBytes).trim();
  const err = formatSingleStream(stderr, opts?.stderrHead, opts?.stderrTotalBytes).trim();
  if (out && err) return `[stdout]\n${out}\n\n[stderr]\n${err}`;
  return out || err || "(no output)";
}

export function formatTruncationFooter(
  nodeName: string,
  truncated: boolean,
  resultRef?: { node?: string; id: string },
  resultBytes?: number,
): string {
  if (!truncated) return "";
  if (resultRef?.id) {
    const ref = { node: resultRef.node ?? nodeName, id: resultRef.id };
    const sizeHint = resultBytes !== undefined && Number.isFinite(resultBytes) ? ` (${resultBytes} B)` : "";
    return `[full output stored: resultRef=${JSON.stringify(ref)}${sizeHint} — read with node_read({ resultRef: ${JSON.stringify(ref)}, section: "stdout", offset: 0 })]`;
  }
  return `[output truncated on legacy node without persistent-results-v1; run node_update({ node: ${JSON.stringify(nodeName)} }) to enable full inline + resultRef paging]`;
}

export function formatBgWatcherMessage(record: BgWatcherRecord): string {
  const result = record.result;
  const lines = [
    `【NODE_BG_FINAL_RESULT】${record.state === "unknown" || record.state === "lost" || record.state === "watcher_timeout" ? "后台任务结果无法确认" : "后台任务已结束"}（勿重复启动）`,
    `node: ${record.node}`,
    `bgId: ${record.bgId}`,
    `status: ${result?.status ?? record.state}`,
  ];
  if (result?.exitCode !== undefined && result.exitCode !== null) lines.push(`exitCode: ${result.exitCode}`);
  if (result?.runningMs !== undefined) lines.push(`runningMs: ${result.runningMs}`);
  if (result?.error) lines.push(`error: ${result.error}`);
  const stdoutFormatted = (result?.stdout || result?.stdoutHead)
    ? formatSingleStream(result?.stdout ?? "", result?.stdoutHead, result?.stdoutTextBytes ?? result?.stdoutBytes)
    : "";
  const stderrFormatted = (result?.stderr || result?.stderrHead)
    ? formatSingleStream(result?.stderr ?? "", result?.stderrHead, result?.stderrTextBytes ?? result?.stderrBytes)
    : "";
  if (stdoutFormatted) lines.push(`stdout:\n${stdoutFormatted}`);
  if (stderrFormatted) lines.push(`stderr:\n${stderrFormatted}`);
  if (result?.outputTruncated || result?.tailTruncated) {
    const hasHead = Boolean(result?.stdoutHead || result?.stderrHead);
    lines.push(`outputTruncated: true${result?.tailTruncated ? (hasHead ? " (head+tail preview)" : " (tail preview)") : ""}`);
    const footer = formatTruncationFooter(record.node, true, result?.resultRef, result?.resultBytes);
    if (footer) lines.push(footer);
  }
  return lines.join("\n");
}

// Translate a /bg/status snapshot into the same result shape node_exec returned
// from /exec before: { stdout, stderr, exitCode, timedOut, truncated, ... }.
function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function bgStatusToExecResult(status: any): {
  stdout: string;
  stderr: string;
  stdoutHead?: string;
  stderrHead?: string;
  stdoutTextBytes?: number;
  stderrTextBytes?: number;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  tailTruncated: boolean;
  reason?: string;
  resultRef?: { node?: string; id: string };
  resultBytes?: number;
} {
  const stdout = typeof status.stdout === "string" ? status.stdout : "";
  const stderr = typeof status.stderr === "string" ? status.stderr : "";
  const stdoutHead = typeof status.stdoutHead === "string" && status.stdoutHead.length > 0 ? status.stdoutHead : undefined;
  const stderrHead = typeof status.stderrHead === "string" && status.stderrHead.length > 0 ? status.stderrHead : undefined;
  const stdoutTextBytes = finiteNumber(status.stdoutTextBytes) ?? finiteNumber(status.stdoutBytes);
  const stderrTextBytes = finiteNumber(status.stderrTextBytes) ?? finiteNumber(status.stderrBytes);
  const exitCode = status.exitCode === undefined || status.exitCode === null ? null : Number(status.exitCode);
  const statusName = String(status.status ?? "unknown");
  // New Nodes count source bytes separately from decoded UTF-8 text. GBK or
  // UTF-16 byte counts cannot be compared with the UTF-8 preview length.
  const textBytes = (text: string, decodedBytes: unknown, legacyBytes: unknown) => {
    const total = finiteNumber(decodedBytes) ?? finiteNumber(legacyBytes);
    return total !== undefined && total > Buffer.byteLength(text);
  };
  const tailTruncated = typeof status.tailTruncated === "boolean" ? status.tailTruncated
    : textBytes(stdout, status.stdoutTextBytes, status.stdoutBytes) || textBytes(stderr, status.stderrTextBytes, status.stderrBytes);
  const resultRef = typeof status?.resultRef?.id === "string"
    ? { ...(status.resultRef.node ? { node: String(status.resultRef.node) } : {}), id: String(status.resultRef.id) }
    : undefined;
  const resultBytes = finiteNumber(status.resultBytes);
  return {
    stdout,
    stderr,
    stdoutHead,
    stderrHead,
    stdoutTextBytes,
    stderrTextBytes,
    exitCode,
    timedOut: statusName === "timed_out",
    truncated: Boolean(status.outputTruncated) || tailTruncated,
    tailTruncated,
    reason: statusName,
    resultRef,
    resultBytes,
  };
}

export function formatTerminalExecResult(nodeName: string, status: any) {
  const r = bgStatusToExecResult(status);
  const body = formatCombinedStreams(r.stdout, r.stderr, {
    stdoutHead: r.stdoutHead,
    stderrHead: r.stderrHead,
    stdoutTotalBytes: r.stdoutTextBytes,
    stderrTotalBytes: r.stderrTextBytes,
  });
  const truncTag = r.truncated
    ? ` (output truncated${r.stdoutHead || r.stderrHead ? ", head+tail preview" : r.tailTruncated ? ", bg tail preview" : ""})`
    : "";
  const header = `[${nodeName}] status: ${r.reason}, exit code: ${r.exitCode ?? "(none)"}${r.timedOut ? " (timed out, killed)" : ""}${truncTag}`;
  const footer = formatTruncationFooter(nodeName, r.truncated, r.resultRef, r.resultBytes);
  const rawText = footer ? `${header}\n${body}\n${footer}` : `${header}\n${body}`;
  const text = r.resultRef?.id
    ? rawText
    : fitUnreferencedToolText(
        header,
        footer ? `${body}\n${footer}` : body,
        "... [output trimmed to fit 32 KiB model budget; persistent result store unavailable]",
      );
  return {
    result: r,
    header,
    body,
    footer,
    text,
    previewIncludesRef: Boolean(r.resultRef?.id),
  };
}

export function bgWatcherKey(node: string, bgId: string): string {
  return `${node}\u0000${bgId}`;
}

export function bgRetentionHoldId(node: string, bgId: string): string {
  return `bg:${node}:${bgId}`;
}

export function isTerminalBgWatcher(record: BgWatcherRecord): boolean {
  return ["done", "canceled", "timed_out", "killed"].includes(record.state);
}

export function isTerminalBgStatus(status: unknown): boolean {
  return ["done", "canceled", "timed_out", "killed"].includes(String(status ?? ""));
}

export function parseBgTimestamp(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

import { fitUnreferencedToolText, MODEL_RESULT_BYTES, modelResultBytes } from "../result-envelope.ts";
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
  if (out) return out;
  if (err) return `[stderr]\n${err}`;
  return "(no output)";
}

export function defaultResultSection(input: {
  stdout?: string;
  stderr?: string;
  stdoutHead?: string;
  stderrHead?: string;
  stdoutTextBytes?: number;
  stderrTextBytes?: number;
}): "stdout" | "stderr" {
  const hasStdout = Boolean(input.stdout || input.stdoutHead || (typeof input.stdoutTextBytes === "number" && input.stdoutTextBytes > 0));
  const hasStderr = Boolean(input.stderr || input.stderrHead || (typeof input.stderrTextBytes === "number" && input.stderrTextBytes > 0));
  return !hasStdout && hasStderr ? "stderr" : "stdout";
}

export function formatTruncationFooter(
  nodeName: string,
  truncated: boolean,
  resultRef?: { node?: string; id: string },
  resultBytes?: number,
  section: "stdout" | "stderr" = "stdout",
  resultState?: string,
): string {
  if (!truncated) return "";
  if (resultRef?.id) {
    const ref = { node: resultRef.node ?? nodeName, id: resultRef.id };
    const sizeHint = resultBytes !== undefined && Number.isFinite(resultBytes) ? ` (${resultBytes} B)` : "";
    if (resultState === "expired") {
      return `[full output expired; resultRef=${JSON.stringify(ref)}${sizeHint} — stored output is no longer available]`;
    }
    return `[full output stored: resultRef=${JSON.stringify(ref)}${sizeHint} — read with node_read({ resultRef: ${JSON.stringify(ref)}, section: ${JSON.stringify(section)}, offset: 0 })]`;
  }
  return `[output truncated on legacy node without persistent-results-v1; run node_update({ node: ${JSON.stringify(nodeName)} }) to enable full inline + resultRef paging]`;
}

export function formatBgWatcherMessage(record: BgWatcherRecord): string {
  const result = record.result;
  const headerLines = [
    `【NODE_BG_FINAL_RESULT】${record.state === "unknown" || record.state === "lost" || record.state === "watcher_timeout" ? "后台任务结果无法确认" : "后台任务已结束"}（勿重复启动）`,
    `node: ${record.node}`,
    `bgId: ${record.bgId}`,
    `status: ${result?.status ?? record.state}`,
  ];
  if (result?.exitCode !== undefined && result.exitCode !== null) headerLines.push(`exitCode: ${result.exitCode}`);
  if (result?.runningMs !== undefined) headerLines.push(`runningMs: ${result.runningMs}`);
  if (result?.error) headerLines.push(`error: ${result.error}`);

  const referenceOnly =
    result?.resultMode === "reference" &&
    result?.stdout == null &&
    result?.stderr == null &&
    result?.stdoutHead == null &&
    result?.stderrHead == null;

  const stdoutFormatted = (result?.stdout || result?.stdoutHead)
    ? formatSingleStream(result?.stdout ?? "", result?.stdoutHead, result?.stdoutTextBytes ?? result?.stdoutBytes)
    : "";
  const stderrFormatted = (result?.stderr || result?.stderrHead)
    ? formatSingleStream(result?.stderr ?? "", result?.stderrHead, result?.stderrTextBytes ?? result?.stderrBytes)
    : "";

  const bodyLines: string[] = [];
  if (referenceOnly) {
    bodyLines.push(
      result?.resultState === "expired"
        ? "(output expired; no inline preview)"
        : "(output stored in resultRef; no inline preview)",
    );
  } else {
    if (stdoutFormatted) bodyLines.push(`stdout:\n${stdoutFormatted}`);
    if (stderrFormatted) {
      if (!stdoutFormatted) bodyLines.push("stdout: (empty)");
      bodyLines.push(`stderr:\n${stderrFormatted}`);
    }
  }

  const section = defaultResultSection({
    stdout: result?.stdout,
    stderr: result?.stderr,
    stdoutHead: result?.stdoutHead,
    stderrHead: result?.stderrHead,
    stdoutTextBytes: result?.stdoutTextBytes ?? result?.stdoutBytes,
    stderrTextBytes: result?.stderrTextBytes ?? result?.stderrBytes,
  });

  const footerLines: string[] = [];
  if (result?.outputTruncated || result?.tailTruncated || referenceOnly) {
    const hasHead = Boolean(result?.stdoutHead || result?.stderrHead);
    footerLines.push(`outputTruncated: true${result?.tailTruncated ? (hasHead ? " (head+tail preview)" : " (tail preview)") : ""}`);
    const footer = formatTruncationFooter(record.node, true, result?.resultRef, result?.resultBytes, section, result?.resultState);
    if (footer) footerLines.push(footer);
  }

  const header = headerLines.join("\n");
  const body = bodyLines.join("\n");
  const footer = footerLines.join("\n");
  const raw = [header, body, footer].filter((part) => part.length > 0).join("\n");
  if (modelResultBytes({ content: [{ type: "text", text: raw }] }) <= MODEL_RESULT_BYTES) {
    return raw;
  }

  const mandatorySuffixLines = footerLines.length > 0
    ? footerLines
    : [
        "outputTruncated: true",
        ...(result?.resultRef?.id
          ? [formatTruncationFooter(record.node, true, result.resultRef, result.resultBytes, section, result.resultState)]
          : []),
      ].filter((line) => line.length > 0);
  const omissionNote = result?.resultRef?.id
    ? "... [preview trimmed to fit 32 KiB model budget]"
    : "... [output trimmed to fit 32 KiB model budget; persistent result store unavailable]";
  return fitUnreferencedToolText(header, body, omissionNote, mandatorySuffixLines.join("\n"));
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
  referenceOnly: boolean;
  reason?: string;
  resultRef?: { node?: string; id: string };
  resultBytes?: number;
  resultState?: string;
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
  const referenceOnly =
    status.resultMode === "reference" &&
    status.stdout == null &&
    status.stderr == null &&
    status.stdoutHead == null &&
    status.stderrHead == null;
  const resultRef = typeof status?.resultRef?.id === "string"
    ? { ...(status.resultRef.node ? { node: String(status.resultRef.node) } : {}), id: String(status.resultRef.id) }
    : undefined;
  const resultBytes = finiteNumber(status.resultBytes);
  const resultState = typeof status.resultState === "string" ? status.resultState : undefined;
  return {
    stdout,
    stderr,
    stdoutHead,
    stderrHead,
    stdoutTextBytes,
    stderrTextBytes,
    exitCode,
    timedOut: statusName === "timed_out",
    truncated: Boolean(status.outputTruncated) || tailTruncated || referenceOnly,
    tailTruncated,
    referenceOnly,
    reason: statusName,
    resultRef,
    resultBytes,
    resultState,
  };
}

export interface TerminalExecFormatOptions {
  bgId?: string;
  runningMs?: number;
  osPid?: number;
  includeResultRef?: boolean;
}

export function formatTerminalExecResult(nodeName: string, status: any, opts?: TerminalExecFormatOptions) {
  const r = bgStatusToExecResult(status);
  const body = r.referenceOnly
    ? (r.resultState === "expired"
        ? "(output expired; no inline preview)"
        : "(output stored in resultRef; no inline preview)")
    : formatCombinedStreams(r.stdout, r.stderr, {
        stdoutHead: r.stdoutHead,
        stderrHead: r.stderrHead,
        stdoutTotalBytes: r.stdoutTextBytes,
        stderrTotalBytes: r.stderrTextBytes,
      });
  const metaParts: string[] = [];
  if (typeof opts?.runningMs === "number" && Number.isFinite(opts.runningMs) && opts.runningMs >= 0) {
    metaParts.push(`${(opts.runningMs / 1000).toFixed(1)}s`);
  }
  if (typeof opts?.osPid === "number" && Number.isInteger(opts.osPid) && opts.osPid > 0) {
    metaParts.push(`pid ${opts.osPid}`);
  }
  if (typeof opts?.bgId === "string" && opts.bgId.trim().length > 0) {
    metaParts.push(`bgId ${opts.bgId.trim()}`);
  }
  const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  const truncTag = r.truncated
    ? ` (output truncated${r.stdoutHead || r.stderrHead ? ", head+tail preview" : r.tailTruncated ? ", bg tail preview" : ""})`
    : "";
  const header = `[${nodeName}] status: ${r.reason}, exit code: ${r.exitCode ?? "(none)"}${r.timedOut ? " (timed out, killed)" : ""}${metaSuffix}${truncTag}`;
  const section = defaultResultSection(r);
  const truncFooter = formatTruncationFooter(nodeName, r.truncated, r.resultRef, r.resultBytes, section, r.resultState);
  const footer = truncFooter || (
    opts?.includeResultRef && r.resultRef?.id
      ? `[resultRef=${JSON.stringify({ node: r.resultRef.node ?? nodeName, id: r.resultRef.id })}]`
      : ""
  );
  const rawText = footer ? `${header}\n${body}\n${footer}` : `${header}\n${body}`;
  let text: string;
  if (modelResultBytes({ content: [{ type: "text", text: rawText }] }) <= MODEL_RESULT_BYTES) {
    text = rawText;
  } else {
    const mandatorySuffix = r.resultRef?.id
      ? formatTruncationFooter(nodeName, true, r.resultRef, r.resultBytes, section, r.resultState)
      : footer;
    const omissionNote = r.resultRef?.id
      ? "... [preview trimmed to fit 32 KiB model budget]"
      : "... [output trimmed to fit 32 KiB model budget; persistent result store unavailable]";
    text = fitUnreferencedToolText(header, body, omissionNote, mandatorySuffix);
  }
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

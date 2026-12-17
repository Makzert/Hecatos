import { Type } from "typebox";
import type { HecatosToolDefinition } from "../runtime/tool-contract.ts";
import { NODE_EXEC_POLL_BASE_MS, NODE_EXEC_POLL_MAX_MS, sleep } from "./execution-policy.ts";
import { callNode, NodeHttpError, NodeTransportError, type NodeConfig } from "./node-client.ts";
import { getNode, nodeNames } from "./nodes-config.ts";
import { exitNodeResultContext, MODEL_RESULT_BYTES, modelResultBytes } from "./result-envelope.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { BG_WATCHER_REQUEST_TIMEOUT_MS, isTerminalBgStatus } from "./watchers/background.ts";
import { defaultResultSection, formatCombinedStreams, formatTerminalExecResult, formatTruncationFooter } from "./watchers/bg-format.ts";

export const NODE_WAIT_DEFAULT_MS = 25_000;
export const NODE_WAIT_MAX_MS = 55_000;
const NODE_WAIT_TIMEOUT_TAIL_BYTES = 4096;
const DEFAULT_TAIL_PATH_BYTES = 4096;
const MAX_TAIL_PATH_BYTES = 12_288;
const MODEL_SAFE_BUDGET_BYTES = MODEL_RESULT_BYTES - 512;
const FINAL_POLL_RESERVE_MS = 150;

export function truncateTailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return `...(tail truncated)\n${buf.subarray(start).toString("utf8")}`;
}

export function truncateHeadUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}\n...(truncated to fit budget)`;
}

interface ValidBgReadResponse {
  stdout: string;
  stderr: string;
  cursor: { stdout: number; stderr: number };
  gap?: { stdout?: boolean; stderr?: boolean };
}

function isValidBgReadResponse(r: any): r is ValidBgReadResponse {
  return (
    Boolean(r && typeof r === "object") &&
    typeof r.stdout === "string" &&
    typeof r.stderr === "string" &&
    Boolean(r.cursor && typeof r.cursor === "object") &&
    typeof r.cursor.stdout === "number" &&
    Number.isFinite(r.cursor.stdout) &&
    typeof r.cursor.stderr === "number" &&
    Number.isFinite(r.cursor.stderr)
  );
}

async function readOptionalLogTail(
  cfg: NodeConfig,
  tailPath: string,
  tailBytes: number,
  signal?: AbortSignal,
): Promise<{ sectionText: string; tailSize?: number; tailOffset?: number }> {
  return exitNodeResultContext(async () => {
    try {
      signal?.throwIfAborted();
      const stat = await callNode(cfg, "/fs/stat", { path: tailPath, hash: false }, 5_000);
      if (!stat || stat.exists === false) {
        return { sectionText: `--- tail of ${tailPath} (not created yet) ---` };
      }
      if (stat.type && stat.type !== "file") {
        return { sectionText: `--- tail of ${tailPath} (skipped: ${stat.type}) ---` };
      }
      const size = typeof stat.size === "number" && Number.isFinite(stat.size) && stat.size >= 0 ? Math.floor(stat.size) : 0;
      if (size === 0) {
        return { sectionText: `--- tail of ${tailPath} (0 bytes) ---\n(empty)`, tailSize: 0, tailOffset: 0 };
      }
      const offset = Math.max(0, size - tailBytes);
      const readRes = await callNode(cfg, "/read", { path: tailPath, offset, limit: tailBytes, text: false }, 5_000);
      if (typeof readRes?.content !== "string") {
        return { sectionText: `--- tail of ${tailPath} (${size} bytes, inline preview unavailable) ---`, tailSize: size, tailOffset: offset };
      }
      let rawBuf = readRes.encoding === "base64"
        ? Buffer.from(readRes.content, "base64")
        : Buffer.from(readRes.content, "utf8");
      let trimLeading = 0;
      if (offset > 0) {
        while (trimLeading < rawBuf.length && trimLeading < 4 && (rawBuf[trimLeading]! & 0xc0) === 0x80) {
          trimLeading++;
        }
        if (trimLeading > 0) rawBuf = rawBuf.subarray(trimLeading);
      }
      const decoded = rawBuf.toString("utf8").trimEnd();
      const effectiveOffset = offset + trimLeading;
      const prefix = effectiveOffset > 0 ? "...(tail)\n" : "";
      return {
        sectionText: `--- tail of ${tailPath} (${rawBuf.length}/${size} bytes from offset ${effectiveOffset}) ---\n${prefix}${decoded || "(empty)"}`,
        tailSize: size,
        tailOffset: effectiveOffset,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { sectionText: `--- tail of ${tailPath}: unavailable (${msg.slice(0, 160)}) ---` };
    }
  });
}

function fitNodeWaitTextBudget(
  header: string,
  streamBody: string,
  footer: string,
  tailSection: string,
  fallbackFooterWhenStreamTruncated = "",
): string {
  const assemble = (sBody: string, ftr: string, tSec: string) =>
    [header, sBody, ftr, tSec].filter((part) => part.length > 0).join("\n");

  let candidate = assemble(streamBody, footer, tailSection);
  if (modelResultBytes({ content: [{ type: "text", text: candidate }] }) <= MODEL_SAFE_BUDGET_BYTES) {
    return candidate;
  }

  let curTail = tailSection;
  let curStream = streamBody;

  if (curTail.length > 0) {
    for (const cap of [4096, 2048, 1024, 256, 0]) {
      curTail = cap > 0 ? truncateTailUtf8(tailSection, cap) : "";
      candidate = assemble(curStream, footer, curTail);
      if (modelResultBytes({ content: [{ type: "text", text: candidate }] }) <= MODEL_SAFE_BUDGET_BYTES) {
        return candidate;
      }
    }
  }

  const truncatedFooter = footer || fallbackFooterWhenStreamTruncated;
  for (const cap of [12288, 8192, 4096, 2048, 1024, 256, 0]) {
    curStream = cap > 0 ? truncateHeadUtf8(streamBody, cap) : "";
    candidate = assemble(curStream, truncatedFooter, curTail);
    if (modelResultBytes({ content: [{ type: "text", text: candidate }] }) <= MODEL_SAFE_BUDGET_BYTES) {
      return candidate;
    }
  }
  const headerWithFooter = [truncateHeadUtf8(header, 4096), truncatedFooter].filter((part) => part.length > 0).join("\n");
  if (modelResultBytes({ content: [{ type: "text", text: headerWithFooter }] }) <= MODEL_SAFE_BUDGET_BYTES) {
    return headerWithFooter;
  }
  return truncateHeadUtf8(header, 4096);
}

export function createNodeWaitTool(): HecatosToolDefinition {
  return {
    name: "node_wait",
    label: "Node Wait",
    description:
      "Wait for a background job (from node_exec or node_bg) on a remote node, returning incremental output/cursor and optional log file tail. timeoutMs=0 performs an immediate non-blocking check.",
    promptSnippet: "Wait for or inspect a background job on a remote node",
    parameters: Type.Object({
      node: Type.String({ description: "Target node name" }),
      bgId: Type.String({ minLength: 1, description: "Background job id returned by node_exec or node_bg" }),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: NODE_WAIT_MAX_MS,
          description: `Wait budget in ms (default ${NODE_WAIT_DEFAULT_MS}, max ${NODE_WAIT_MAX_MS}; 0 = non-blocking check)`,
        }),
      ),
      cursor: Type.Optional(
        Type.Object(
          {
            stdout: Type.Integer({ minimum: 0 }),
            stderr: Type.Integer({ minimum: 0 }),
          },
          { description: "Incremental output cursor returned by previous node_wait or node_bg(read)" },
        ),
      ),
      tailPath: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional remote log file path on the node to tail in the same call",
        }),
      ),
      tailBytes: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_TAIL_PATH_BYTES,
          description: `Max bytes to tail from tailPath (default ${DEFAULT_TAIL_PATH_BYTES}, max ${MAX_TAIL_PATH_BYTES})`,
        }),
      ),
    }),
    async execute(_toolCallId, params: any, signal) {
      const cfg = getNode(params.node);
      if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
      const bgId = typeof params.bgId === "string" ? params.bgId.trim() : "";
      if (!bgId) return toolResult("bgId is required", {}, true);
      const rawTimeout = params.timeoutMs;
      const waitMs =
        typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
          ? Math.min(NODE_WAIT_MAX_MS, Math.max(0, Math.floor(rawTimeout)))
          : NODE_WAIT_DEFAULT_MS;
      const requestedCursor =
        params.cursor &&
        typeof params.cursor === "object" &&
        typeof params.cursor.stdout === "number" &&
        typeof params.cursor.stderr === "number"
          ? { stdout: Math.max(0, Math.floor(params.cursor.stdout)), stderr: Math.max(0, Math.floor(params.cursor.stderr)) }
          : undefined;
      const tailPath = typeof params.tailPath === "string" && params.tailPath.trim().length > 0 ? params.tailPath.trim() : undefined;
      const tailBytes =
        typeof params.tailBytes === "number" && Number.isFinite(params.tailBytes)
          ? Math.min(MAX_TAIL_PATH_BYTES, Math.max(1, Math.floor(params.tailBytes)))
          : DEFAULT_TAIL_PATH_BYTES;
      const bgReadPageLimit = tailPath ? 10_240 : 16_384;

      const deadline = Date.now() + waitMs;
      let delay = NODE_EXEC_POLL_BASE_MS;
      let pollCount = 0;
      let lastStatus: any;
      let lastPollError: unknown;
      let lastPollWarning: string | undefined;

      try {
        for (;;) {
          signal?.throwIfAborted();
          const remaining = deadline - Date.now();
          if (pollCount > 0 && remaining < 20) break;
          const reqTimeoutMs = pollCount === 0
            ? (waitMs === 0 ? BG_WATCHER_REQUEST_TIMEOUT_MS : Math.min(BG_WATCHER_REQUEST_TIMEOUT_MS, Math.max(1000, remaining)))
            : Math.min(BG_WATCHER_REQUEST_TIMEOUT_MS, Math.max(1, remaining));
          let status: any;
          try {
            status = await callNode(cfg, "/bg/status", { bgId }, reqTimeoutMs);
            lastPollError = undefined;
            lastPollWarning = undefined;
          } catch (error) {
            if (signal?.aborted) throw error;
            if (error instanceof NodeHttpError && error.status >= 400 && error.status < 500) {
              throw error;
            }
            if (error instanceof NodeTransportError && error.kind === "tls_error") {
              throw error;
            }
            lastPollError = error;
            if (!(error instanceof NodeTransportError && error.kind === "request_timeout")) {
              lastPollWarning = error instanceof Error ? error.message : String(error);
            }
            if (Date.now() >= deadline) {
              if (lastStatus) {
                break;
              }
              throw error;
            }
            pollCount++;
            delay = Math.min(NODE_EXEC_POLL_MAX_MS, delay * 2);
            const sleepLeft = deadline - Date.now();
            if (sleepLeft <= 0) {
              if (lastStatus) {
                break;
              }
              throw error;
            }
            if (delay >= sleepLeft) {
              await sleep(sleepLeft, signal);
              if (lastStatus) {
                break;
              }
              throw error;
            }
            await sleep(delay, signal);
            continue;
          }

          lastStatus = status;
          const statusName = String(status?.status ?? "unknown");
          if (isTerminalBgStatus(statusName) && status.finalizing !== true && status.journalPending !== true) {
            const formatted = formatTerminalExecResult(cfg.name, status);
            const r = formatted.result;
            const tailInfo = tailPath ? await readOptionalLogTail(cfg, tailPath, tailBytes, signal) : undefined;

            const refDetails = typeof status?.resultRef?.id === "string"
              ? {
                resultRef: { node: cfg.name, id: String(status.resultRef.id) },
                ...(status.resultMode !== undefined ? { resultMode: status.resultMode } : {}),
                ...(status.resultBytes !== undefined ? { resultBytes: status.resultBytes } : {}),
                ...(status.resultState !== undefined ? { resultState: status.resultState } : {}),
                ...(status.captureComplete !== undefined ? { captureComplete: status.captureComplete } : {}),
              }
              : {};

            if (requestedCursor && !signal?.aborted) {
              try {
                const page = await callNode(cfg, "/bg/read", { bgId, cursor: requestedCursor, limit: bgReadPageLimit }, 5_000);
                if (isValidBgReadResponse(page)) {
                  const totalOut = typeof status.stdoutTextBytes === "number" ? status.stdoutTextBytes : page.cursor.stdout;
                  const totalErr = typeof status.stderrTextBytes === "number" ? status.stderrTextBytes : page.cursor.stderr;
                  const moreRemaining = page.cursor.stdout < totalOut || page.cursor.stderr < totalErr;
                  const hasGap = Boolean(page.gap?.stdout || page.gap?.stderr);
                  const gapNote = hasGap ? "\nnote: ring buffer rolled past previous cursor; showing earliest retained text." : "";
                  const termHeader = `[${cfg.name}] status: ${r.reason ?? statusName}, exit code: ${r.exitCode ?? "null"}${r.timedOut ? " (timed out, killed)" : ""}${gapNote}`;
                  let streamSection = formatCombinedStreams(page.stdout, page.stderr);
                  if (moreRemaining) {
                    const tailPreview = formatCombinedStreams(r.stdout, r.stderr);
                    streamSection = `${streamSection}\n... [additional output omitted before EOF; cursor=${JSON.stringify(page.cursor)}] ...\n${tailPreview}`;
                  }
                  const pageSection = defaultResultSection({
                    stdout: page.stdout || r.stdout,
                    stderr: page.stderr || r.stderr,
                    stdoutHead: r.stdoutHead,
                    stderrHead: r.stderrHead,
                    stdoutTextBytes: r.stdoutTextBytes,
                    stderrTextBytes: r.stderrTextBytes,
                  });
                  const footer = formatTruncationFooter(cfg.name, moreRemaining || r.truncated || hasGap, r.resultRef, r.resultBytes, pageSection, r.resultState);
                  const fallbackFooter = formatTruncationFooter(cfg.name, true, r.resultRef, r.resultBytes, pageSection, r.resultState);
                  const hasRefPreview = Boolean(r.resultRef?.id || status?.resultRef?.id);
                  const finalText = fitNodeWaitTextBudget(termHeader, streamSection, footer, tailInfo?.sectionText ?? "", fallbackFooter);
                  return toolResult(
                    finalText,
                    {
                      node: cfg.name,
                      bgId,
                      exitCode: r.exitCode,
                      timedOut: r.timedOut,
                      truncated: r.truncated || moreRemaining,
                      tailTruncated: r.tailTruncated || moreRemaining,
                      status: r.reason,
                      completed: true,
                      cursor: page.cursor,
                      ...(hasGap ? { gap: page.gap } : {}),
                      ...(tailInfo?.tailSize !== undefined ? { tailSize: tailInfo.tailSize, tailOffset: tailInfo.tailOffset } : {}),
                      ...refDetails,
                      ...(hasRefPreview ? { previewIncludesRef: true } : {}),
                    },
                    r.exitCode !== 0,
                  );
                }
              } catch {
                // Fall back to standard terminal formatting below.
              }
            }

            const fallbackFooter = formatTruncationFooter(cfg.name, true, r.resultRef, r.resultBytes, defaultResultSection(r), r.resultState);
            const finalText = fitNodeWaitTextBudget(
              formatted.header,
              formatted.body,
              formatted.footer,
              tailInfo?.sectionText ?? "",
              fallbackFooter,
            );
            return toolResult(
              finalText,
              {
                node: cfg.name,
                bgId,
                exitCode: r.exitCode,
                timedOut: r.timedOut,
                truncated: r.truncated,
                tailTruncated: r.tailTruncated,
                status: r.reason,
                completed: true,
                ...(typeof status.stdoutTextBytes === "number" && typeof status.stderrTextBytes === "number"
                  ? { cursor: { stdout: status.stdoutTextBytes, stderr: status.stderrTextBytes } }
                  : {}),
                ...(tailInfo?.tailSize !== undefined ? { tailSize: tailInfo.tailSize, tailOffset: tailInfo.tailOffset } : {}),
                ...refDetails,
                ...(formatted.previewIncludesRef || Boolean(status?.resultRef?.id) ? { previewIncludesRef: true } : {}),
              },
              r.exitCode !== 0,
            );
          }

          const left = deadline - Date.now();
          if (left <= 0) break;
          pollCount++;
          delay = Math.min(NODE_EXEC_POLL_MAX_MS, NODE_EXEC_POLL_BASE_MS * 2 ** Math.min(pollCount, 3));
          if (left <= FINAL_POLL_RESERVE_MS) {
            await sleep(left, signal);
            break;
          }
          await sleep(Math.min(delay, left - FINAL_POLL_RESERVE_MS), signal);
        }

        if (!lastStatus) {
          throw lastPollError ?? new Error(`wait timed out before observing job ${bgId} on node "${cfg.name}"`);
        }
        if (lastPollError && !(lastPollError instanceof NodeTransportError && lastPollError.kind === "request_timeout")) {
          lastPollWarning ??= lastPollError instanceof Error ? lastPollError.message : String(lastPollError);
        }

        const secs = lastStatus?.runningMs ? (Number(lastStatus.runningMs) / 1000).toFixed(1) : "?";
        const warningSuffix = lastPollWarning ? `\nwarning: final status poll failed (${lastPollWarning})` : "";
        const tailInfo = tailPath && !lastPollError && !signal?.aborted
          ? await readOptionalLogTail(cfg, tailPath, tailBytes, signal)
          : undefined;

        let nextCursor: { stdout: number; stderr: number } | undefined;
        let streamPreview = "";
        let cursorGapNote = "";
        let bgReadSucceeded = false;
        let runningGap: { stdout?: boolean; stderr?: boolean } | undefined;

        const hasTextByteCounters =
          typeof lastStatus?.stdoutTextBytes === "number" &&
          typeof lastStatus?.stderrTextBytes === "number";
        const totalLiveTextBytes = hasTextByteCounters
          ? Number(lastStatus.stdoutTextBytes) + Number(lastStatus.stderrTextBytes)
          : Infinity;

        if (!lastPollError && !signal?.aborted && (requestedCursor !== undefined || (hasTextByteCounters && totalLiveTextBytes <= bgReadPageLimit))) {
          try {
            const page = await callNode(
              cfg,
              "/bg/read",
              { bgId, ...(requestedCursor ? { cursor: requestedCursor } : {}), limit: bgReadPageLimit },
              5_000,
            );
            if (isValidBgReadResponse(page)) {
              bgReadSucceeded = true;
              nextCursor = page.cursor;
              const combined = formatCombinedStreams(page.stdout, page.stderr);
              streamPreview = combined === "(no output)" ? "" : combined;
              if (page.gap?.stdout || page.gap?.stderr) {
                runningGap = page.gap;
                cursorGapNote = "\nnote: ring buffer rolled past previous cursor; showing earliest retained text.";
              }
            }
          } catch (readErr) {
            if (readErr instanceof NodeHttpError && readErr.status === 416) {
              cursorGapNote = "\nnote: cursor out of range; reset to current live tail.";
            }
          }
        }

        if (!nextCursor && hasTextByteCounters) {
          nextCursor = {
            stdout: Number(lastStatus.stdoutTextBytes),
            stderr: Number(lastStatus.stderrTextBytes),
          };
        }
        if (!bgReadSucceeded) {
          const rawTail = formatCombinedStreams(
            typeof lastStatus?.stdout === "string" ? lastStatus.stdout : "",
            typeof lastStatus?.stderr === "string" ? lastStatus.stderr : "",
          );
          streamPreview = rawTail && rawTail !== "(no output)" ? truncateTailUtf8(rawTail, NODE_WAIT_TIMEOUT_TAIL_BYTES) : "";
        }

        const waitVerb = waitMs === 0 ? "checked (timeoutMs=0)" : `wait timed out after ${waitMs}ms`;
        const cursorHint = nextCursor ? ` Pass cursor: ${JSON.stringify(nextCursor)} to the next node_wait call for incremental output.` : "";
        const header = `[${cfg.name}] ${waitVerb}; job ${bgId} is still ${String(lastStatus?.status ?? "running").toUpperCase()} (${secs}s). Job was NOT canceled.${cursorHint}${cursorGapNote}${warningSuffix}`;
        const finalText = fitNodeWaitTextBudget(header, streamPreview, "", tailInfo?.sectionText ?? "");

        return toolResult(
          finalText,
          {
            node: cfg.name,
            bgId,
            status: lastStatus?.status ?? "running",
            completed: false,
            timedOutWaiting: waitMs > 0,
            ...(nextCursor ? { cursor: nextCursor } : {}),
            ...(runningGap ? { gap: runningGap } : {}),
            ...(tailInfo?.tailSize !== undefined ? { tailSize: tailInfo.tailSize, tailOffset: tailInfo.tailOffset } : {}),
            ...(lastPollWarning ? { lastPollError: lastPollWarning } : {}),
          },
          false,
        );
      } catch (error) {
        return toolErrorResult(error, { node: cfg.name, bgId });
      }
    },
  };
}

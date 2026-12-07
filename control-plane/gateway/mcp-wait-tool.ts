import { Type } from "typebox";
import type { HecatosToolDefinition } from "../runtime/tool-contract.ts";
import { NODE_EXEC_POLL_BASE_MS, NODE_EXEC_POLL_MAX_MS, sleep } from "./execution-policy.ts";
import { callNode, NodeHttpError, NodeTransportError } from "./node-client.ts";
import { getNode, nodeNames } from "./nodes-config.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { BG_WATCHER_REQUEST_TIMEOUT_MS, isTerminalBgStatus } from "./watchers/background.ts";
import { formatTerminalExecResult } from "./watchers/bg-format.ts";

export const NODE_WAIT_DEFAULT_MS = 25_000;
export const NODE_WAIT_MAX_MS = 55_000;
const NODE_WAIT_TIMEOUT_TAIL_BYTES = 1024;

export function truncateTailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we slice on a valid code-point boundary.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `...(tail truncated)\n${buf.subarray(start).toString("utf8")}`;
}

export function createNodeWaitTool(): HecatosToolDefinition {
  return {
    name: "node_wait",
    label: "Node Wait",
    description:
      "Wait synchronously for a background job (started by node_exec or node_bg) on a remote node to reach a terminal state, or until timeoutMs expires. Does not cancel the job on timeout.",
    promptSnippet: "Wait for a background job on a remote node to finish",
    parameters: Type.Object({
      node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
      bgId: Type.String({ minLength: 1, description: "Background job id returned by node_exec or node_bg" }),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: NODE_WAIT_MAX_MS,
          description: `Maximum wait duration in ms (default ${NODE_WAIT_DEFAULT_MS}, max ${NODE_WAIT_MAX_MS})`,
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
          ? Math.min(NODE_WAIT_MAX_MS, Math.max(1, Math.floor(rawTimeout)))
          : NODE_WAIT_DEFAULT_MS;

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
          if (pollCount > 0 && remaining <= 0) break;
          const reqTimeoutMs = pollCount === 0
            ? Math.min(BG_WATCHER_REQUEST_TIMEOUT_MS, Math.max(1000, remaining))
            : Math.min(BG_WATCHER_REQUEST_TIMEOUT_MS, Math.max(1, remaining));
          let status: any;
          try {
            status = await callNode(
              cfg,
              "/bg/status",
              { bgId },
              reqTimeoutMs,
            );
            lastPollError = undefined;
            lastPollWarning = undefined;
          } catch (error) {
            if (signal?.aborted) throw error;
            // Fast-fail deterministic errors such as 404 unknown job / 401 unauthorized.
            if (error instanceof NodeHttpError && error.status >= 400 && error.status < 500) {
              throw error;
            }
            if (error instanceof NodeTransportError && error.kind === "tls_error") {
              throw error;
            }
            lastPollError = error;
            if (Date.now() >= deadline) {
              // If we already observed the job running, hitting our own poll deadline
              // means the wait budget expired — NOT that the node became unreachable.
              if (lastStatus) {
                if (!(error instanceof NodeTransportError && error.kind === "request_timeout")) {
                  lastPollWarning = error instanceof Error ? error.message : String(error);
                }
                break;
              }
              throw error;
            }
            pollCount++;
            delay = Math.min(NODE_EXEC_POLL_MAX_MS, delay * 2);
            const sleepLeft = deadline - Date.now();
            if (sleepLeft <= 0) {
              if (lastStatus) {
                if (!(error instanceof NodeTransportError && error.kind === "request_timeout")) {
                  lastPollWarning = error instanceof Error ? error.message : String(error);
                }
                break;
              }
              throw error;
            }
            await sleep(Math.min(delay, sleepLeft), signal);
            continue;
          }

          lastStatus = status;
          const statusName = String(status?.status ?? "unknown");
          if (isTerminalBgStatus(statusName) && status.finalizing !== true && status.journalPending !== true) {
            const formatted = formatTerminalExecResult(cfg.name, status);
            const r = formatted.result;
            return toolResult(
              formatted.text,
              {
                node: cfg.name,
                bgId,
                exitCode: r.exitCode,
                timedOut: r.timedOut,
                truncated: r.truncated,
                tailTruncated: r.tailTruncated,
                status: r.reason,
                completed: true,
                ...(formatted.previewIncludesRef ? { previewIncludesRef: true } : {}),
              },
              r.exitCode !== 0,
            );
          }

          const left = deadline - Date.now();
          if (left <= 0) break;
          pollCount++;
          delay = Math.min(NODE_EXEC_POLL_MAX_MS, NODE_EXEC_POLL_BASE_MS * 2 ** Math.min(pollCount, 3));
          await sleep(Math.min(delay, left), signal);
        }

        if (!lastStatus) {
          throw lastPollError ?? new Error(`wait timed out before observing job ${bgId} on node "${cfg.name}"`);
        }
        if (lastPollError && !(lastPollError instanceof NodeTransportError && lastPollError.kind === "request_timeout")) {
          lastPollWarning ??= lastPollError instanceof Error ? lastPollError.message : String(lastPollError);
        }

        const secs = lastStatus?.runningMs ? (Number(lastStatus.runningMs) / 1000).toFixed(1) : "?";
        const rawTail = [lastStatus?.stdout, lastStatus?.stderr].filter((s: any) => s).join("\n").trim();
        const tail = rawTail ? truncateTailUtf8(rawTail, NODE_WAIT_TIMEOUT_TAIL_BYTES) : "";
        const warningSuffix = lastPollWarning ? `\nwarning: final status poll failed (${lastPollWarning})` : "";
        const header = `[${cfg.name}] wait timed out after ${waitMs}ms; job ${bgId} is still ${String(lastStatus?.status ?? "running").toUpperCase()} (${secs}s). Job was NOT canceled; call node_wait again or use node_bg({ action: "status"|"read"|"kill", node: "${cfg.name}", bgId: "${bgId}" }).${warningSuffix}`;
        return toolResult(
          tail ? `${header}\n${tail}` : header,
          {
            node: cfg.name,
            bgId,
            status: lastStatus?.status ?? "running",
            completed: false,
            timedOutWaiting: true,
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

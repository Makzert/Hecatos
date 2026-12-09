import { NodeHttpError } from "./node-client.ts";
import { boundedToolResult } from "./result-envelope.ts";

export function toolResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return boundedToolResult(text, details, isError);
}

/**
 * Format a tool failure while preserving structured NodeHttpError queue/conflict
 * metadata (errorCode, retryable, waitedMs, queueDepth, queuedMs, holder) in details.
 */
export function toolErrorResult(error: unknown, extraDetails: Record<string, unknown> = {}) {
  const structured: Record<string, unknown> = {};
  if (error instanceof NodeHttpError && error.body && typeof error.body === "object") {
    const body = error.body as Record<string, unknown>;
    for (const key of ["errorCode", "retryable", "waitedMs", "queueDepth", "queuedMs", "holderBgId", "holderJobId"] as const) {
      const val = body[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        structured[key] = val;
      }
    }
    if (body.holder && typeof body.holder === "object" && !Array.isArray(body.holder)) {
      structured.holder = body.holder;
    }
  }
  return boundedToolResult(
    String(error instanceof Error ? error.message : error),
    { ...structured, ...extraDetails },
    true,
  );
}

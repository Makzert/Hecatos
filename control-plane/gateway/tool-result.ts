import { NodeHttpError } from "./node-client.ts";
import { boundedToolResult } from "./result-envelope.ts";

export function toolResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  return boundedToolResult(text, details, isError);
}

function formatNodeHttpErrorText(error: NodeHttpError): string {
  const prefix = `node "${error.node}" HTTP ${error.status}`;
  if (!error.body || typeof error.body !== "object" || Array.isArray(error.body)) {
    return error.message;
  }
  const body = error.body as Record<string, unknown>;
  // Keep JSON quoting when plain text would change a path or emit a terminal control.
  const needsQuoting = (value: unknown) => typeof value === "string" &&
    (value !== value.trim() || /[\x00-\x1f]/.test(value));
  if (Object.keys(body).some(needsQuoting) ||
      [body.error, body.message, body.errorCode, body.hint].some(needsQuoting)) {
    return error.message;
  }
  const errorCode = typeof body.errorCode === "string" ? body.errorCode : "";
  const messageKey = typeof body.error === "string" && body.error ? "error" : "message";
  const rawMessage = body[messageKey];
  const message = typeof rawMessage === "string" ? rawMessage : "";
  if (!message && !errorCode) return error.message;

  const head = `${prefix}${errorCode ? ` (${errorCode})` : ""}${message ? `: ${message}` : ""}`;
  const extras: string[] = [];
  const remaining = { ...body };
  if (message) delete remaining[messageKey];
  if (errorCode) delete remaining.errorCode;
  if (typeof body.hint === "string" && body.hint) {
    if (!message.includes(body.hint)) extras.push(`hint: ${body.hint}`);
    delete remaining.hint;
  }

  // Only a fully captured inline failure is self-contained. Keep references
  // and state visible for incomplete, unknown, or mixed-version responses.
  if (body.status === "failed" && body.resultMode === "inline" &&
      body.captureComplete === true && body.resultState === "ready") {
    for (const key of ["status", "resultMode", "resultState", "captureComplete", "resultBytes", "resultRef"]) {
      delete remaining[key];
    }
  }
  for (const [key, value] of Object.entries(remaining)) {
    const display = typeof value === "string" && /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : JSON.stringify(value);
    extras.push(`${key}=${display}`);
  }
  return extras.length > 0 ? `${head} [${extras.join("; ")}]` : head;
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
  const text = error instanceof NodeHttpError
    ? formatNodeHttpErrorText(error)
    : String(error instanceof Error ? error.message : error);
  return boundedToolResult(
    text,
    { ...structured, ...extraDetails },
    true,
  );
}

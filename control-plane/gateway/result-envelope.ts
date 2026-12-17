import { AsyncLocalStorage } from "node:async_hooks";

export const MODEL_RESULT_BYTES = 32_768;
const results = new AsyncLocalStorage<{ latest?: Record<string, unknown>; implicitReferences: boolean }>();

export function withNodeResultContext<T>(run: () => Promise<T>, implicitReferences = true): Promise<T> {
  return results.run({ implicitReferences }, run);
}
export function exitNodeResultContext<T>(run: () => T): T { return results.exit(run); }
export function clearNodeResult(): void { const current = results.getStore(); if (current) current.latest = undefined; }

/** Preserve the native result identity even when a legacy formatter selects only a few fields. */
export function rememberNodeResult(node: string, value: any): void {
  if (!value || typeof value.resultRef?.id !== "string") return;
  const context = results.getStore();
  if (context?.implicitReferences) context.latest = resultMetadata(value, node);
}

export function resultMetadata(value: any, node?: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ["commandId", "sessionId", "uploadId", "downloadId", "workerSessionId", "workerTurnId", "bgId", "status", "stopReason", "exitCode", "timedOut", "resultMode", "resultBytes", "resultState", "captureComplete", "sha256", "errorCode", "retryable", "waitedMs", "queueDepth", "queuedMs", "holderBgId", "holderJobId"]) {
    if (["string", "number", "boolean"].includes(typeof value?.[key]) || value?.[key] === null) result[key] = value[key];
  }
  if (value?.holder && typeof value.holder === "object" && !Array.isArray(value.holder)) {
    const holder: Record<string, unknown> = {};
    for (const key of ["kind", "bgId", "jobId", "sessionId", "commandId", "preview", "startedAt", "elapsedMs"] as const) {
      const v = value.holder[key];
      if (typeof v === "string") holder[key] = v.length <= 256 ? v : v.slice(0, 256);
      else if (typeof v === "number" || typeof v === "boolean") holder[key] = v;
    }
    if (Object.keys(holder).length > 0) result.holder = holder;
  }
  if (typeof value?.resultRef?.id === "string") {
    result.resultRef = { ...(node || value.resultRef.node ? { node: node ?? value.resultRef.node } : {}), id: value.resultRef.id };
  }
  return result;
}

export function nestedResultMetadata(value: any, node?: string): Record<string, unknown> {
  if (value?.resultRef?.id) return resultMetadata(value, node);
  if (value?.result?.resultRef?.id) return resultMetadata(value.result, node);
  return {};
}

/** Journal replay is an envelope, not the original endpoint response. */
export function unwrapNodeReplay(value: any): any {
  if (value?.replayed !== true) return value;
  let payload = value.result;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); }
    catch { throw new Error("Node journal replay contains an invalid result; query its persistent result reference"); }
  }
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return { ...payload, ...resultMetadata(value), replayed: true };
  }
  if (value.resultRef?.id) return { ...resultMetadata(value), replayed: true };
  throw new Error("Node journal replay has no recoverable result");
}

export function modelResultBytes(value: unknown): number {
  const visible = value && typeof value === "object" && "content" in value ? (value as { content: unknown }).content : value;
  return Buffer.byteLength(JSON.stringify(visible), "utf8");
}

function sliceWithoutLoneSurrogate(text: string, endIndex: number): string {
  if (endIndex <= 0) return "";
  if (endIndex >= text.length) return text;
  const prev = text.charCodeAt(endIndex - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    return text.slice(0, endIndex - 1);
  }
  return text.slice(0, endIndex);
}

/**
 * Bound an unreferenced tool text response (where persistent resultRef is omitted
 * or fail-opened on SQLITE_FULL) safely below MODEL_RESULT_BYTES so boundedToolResult
 * never replaces usable in-memory output with result_reference_unavailable.
 */
export function fitUnreferencedToolText(header: string, body: string, omissionNote: string, suffix = ""): string {
  const maxBudget = MODEL_RESULT_BYTES - 512;
  const compose = (parts: readonly string[]) => parts.filter((part) => part.length > 0).join("\n");
  const fits = (text: string) => modelResultBytes({ content: [{ type: "text", text }] }) <= maxBudget;
  const full = compose([header, body, suffix]);
  if (fits(full)) {
    return full;
  }
  let lo = 0;
  let hi = body.length;
  let best = compose([header, omissionNote, suffix]);
  if (!fits(best)) {
    const headerWithSuffix = compose([sliceWithoutLoneSurrogate(header, Math.min(header.length, 4096)), suffix]);
    if (fits(headerWithSuffix)) return headerWithSuffix;
    if (suffix && fits(suffix)) return suffix;
    return sliceWithoutLoneSurrogate(header, Math.min(header.length, 4096));
  }
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const prefix = sliceWithoutLoneSurrogate(body, mid);
    const candidate = compose([header, prefix, omissionNote, suffix]);
    if (fits(candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Never truncate serialized JSON, and never invent a persistent Node reference. */
export function boundedToolResult(text: string, details: Record<string, unknown> = {}, isError = false) {
  const { previewIncludesRef, ...cleanDetails } = details;
  const native = results.getStore()?.latest;
  const merged = { ...native, ...nestedResultMetadata(cleanDetails.result, typeof cleanDetails.node === "string" ? cleanDetails.node : undefined), ...cleanDetails };
  const candidate = { content: [{ type: "text" as const, text }], details: merged, isError };
  const metadata: Record<string, unknown> = { ...resultMetadata(merged), ...(typeof merged.node === "string" ? { node: merged.node } : {}) };
  for (const key of ["path", "offset", "nextOffset", "eof", "section", "bytes", "encoding", "requestId", "kind", "operationRef", "deliveryId", "deliveryTimestamp", "commandSessionId", "eventSeq", "state"]) {
    const value = merged[key];
    if (typeof value === "string" && value.length <= 256 || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  const allowInlinePreview = previewIncludesRef === true && Boolean(metadata.resultRef);
  if (modelResultBytes(candidate) <= MODEL_RESULT_BYTES && (allowInlinePreview || (native?.resultMode !== "reference" && cleanDetails.resultMode !== "reference"))) {
    if (Buffer.byteLength(JSON.stringify(candidate.details)) > MODEL_RESULT_BYTES) candidate.details = metadata;
    return candidate;
  }
  if (!metadata.resultRef) Object.assign(metadata, { resultMode: "unavailable", errorCode: "result_reference_unavailable", message: "Result exceeds the 32 KiB model budget; this Node response has no persistent detail reference. Read a smaller page or update the Node." });
  const output = () => ({ content: [{ type: "text" as const, text: JSON.stringify(metadata) }], details: metadata, isError: isError || !metadata.resultRef });
  if (modelResultBytes(output()) > MODEL_RESULT_BYTES) {
    for (const key of ["holder", "message", "path", "operationRef", "sha256", "workerSessionId", "workerTurnId", "commandId", "bgId"]) {
      delete metadata[key];
      if (modelResultBytes(output()) <= MODEL_RESULT_BYTES) break;
    }
  }
  if (modelResultBytes(output()) > MODEL_RESULT_BYTES) {
    return { content: [{ type: "text" as const, text: "Node result metadata exceeds the model budget; inspect the Node outside this tool." }], details: { errorCode: "result_metadata_oversized" }, isError: true };
  }
  return output();
}

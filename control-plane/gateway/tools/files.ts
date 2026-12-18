import { Type } from "typebox";
import { stringEnum, type HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import { getNodeHealth, requireFileMetadataCapabilities, requireNodeCapability } from "../capabilities.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { commandDetails } from "../command-types.ts";
import { normalizeQueueWaitMs } from "../execution-policy.ts";
import { imageToolResult, isWholeFileImageRead, loadRemoteImage } from "../media.ts";
import { callNode } from "../node-client.ts";
import { getNode, nodeNames } from "../nodes-config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { fitUnreferencedToolText, MODEL_RESULT_BYTES, modelResultBytes, resultMetadata } from "../result-envelope.ts";

const DEFAULT_RESULT_REF_PAGE_BYTES = 24_576;
const DEFAULT_PAGED_TEXT_READ_BYTES = 24_576;

const MAX_GREP_MATCH_OFFSET = 100_000;

const readModelFields = [
  "path", "section", "offset", "nextOffset", "eof", "bytes", "totalBytes", "fileBytes", "textBytes", "encoding",
  "sourceEncoding", "bom", "startLine", "endLine", "totalLines", "nextLine", "hasMore", "lineNumbered",
  "tailWindowOffset", "sha256", "truncated", "truncationReason", "completeness", "resultState", "captureComplete",
  "matches", "filesScanned", "matchOffset", "nextMatchOffset",
] as const;

function readMetadata(response: Record<string, unknown>): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const key of readModelFields) {
    const value = response[key];
    if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      metadata[key] = value;
    }
  }
  if (Array.isArray(response.partialReasons)) {
    metadata.partialReasons = response.partialReasons.filter((reason) => typeof reason === "string" && reason.length <= 128).slice(0, 20);
  }
  return metadata;
}

function readPageResult(
  text: string,
  metadata: Record<string, unknown>,
  details: Record<string, unknown>,
  retryable = false,
) {
  const result = toolResult(text, { ...details, ...metadata, previewIncludesRef: true });
  const footer = { type: "text" as const, text: `[node_read metadata] ${JSON.stringify(metadata)}` };
  const content = [...result.content, footer];
  if (!result.isError && result.content[0]?.text === text && modelResultBytes(content) <= MODEL_RESULT_BYTES) {
    return { ...result, content };
  }
  const hasPagination = retryable || ["nextOffset", "nextLine", "hasMore", "startLine"].some((key) => key in metadata);
  if (!hasPagination && metadata.encoding !== "base64") {
    const newline = text.indexOf("\n");
    const header = newline < 0 ? text : text.slice(0, newline);
    const body = newline < 0 ? "" : text.slice(newline + 1);
    const trimmed = fitUnreferencedToolText(header, body, "... [unreferenced read output trimmed to fit the 32 KiB model budget]");
    const partialMetadata: Record<string, unknown> = { ...metadata, truncated: true, truncationReason: "model_result_budget" };
    if (partialMetadata.completeness !== undefined) partialMetadata.completeness = "partial";
    const bounded = toolResult(trimmed, { ...details, ...partialMetadata });
    const metadataBlock = { type: "text" as const, text: `[node_read metadata] ${JSON.stringify(partialMetadata)}` };
    const boundedContent = [...bounded.content, metadataBlock];
    if (!bounded.isError && modelResultBytes(boundedContent) <= MODEL_RESULT_BYTES) {
      return { ...bounded, content: boundedContent };
    }
  }
  return undefined;
}

// Reissue the same requested page with a smaller output budget. Only the
// server's cursor for the returned body may be exposed.
async function fitReadPage(
  getPage: (budget: number, initial: boolean) => Promise<ReturnType<typeof readPageResult>>,
  initialBudget = DEFAULT_PAGED_TEXT_READ_BYTES,
) {
  for (let budget = initialBudget; ; budget = Math.max(1, Math.floor(budget / 2))) {
    const page = await getPage(budget, budget === initialBudget);
    if (page) return page;
    if (budget <= 1) return toolResult("Read response exceeds the 32 KiB page budget; request a narrower range or path.", {}, true);
  }
}

const grepParameters = {
  grep: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Search literal/regex (mutually exclusive with startLine/endLine/tailLines/offset/limit/hash/text)" })),
  isRegex: Type.Optional(Type.Boolean({ description: "Treat grep as a regular expression, default false (requires grep)" })),
  caseSensitive: Type.Optional(Type.Boolean({ description: "Case-sensitive grep matching, default true (requires grep)" })),
  contextLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "Context lines 0..10 around each grep match (requires grep)" })),
  matchOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_GREP_MATCH_OFFSET, description: "Skip first N matches to continue truncated grep, 0..100000 (requires grep)" })),
};

function grepArgumentError(args: Record<string, any>): string | undefined {
  if (args.grep === undefined) {
    if (
      args.isRegex !== undefined ||
      args.caseSensitive !== undefined ||
      args.contextLines !== undefined ||
      args.matchOffset !== undefined
    ) {
      return "isRegex, caseSensitive, contextLines, and matchOffset require grep";
    }
    return undefined;
  }
  if (typeof args.grep !== "string" || args.grep.length === 0 || Buffer.byteLength(args.grep, "utf8") > 4096) {
    return "grep must be a non-empty string up to 4096 bytes";
  }
  if (args.offset !== undefined || args.limit !== undefined || args.startLine !== undefined ||
      args.endLine !== undefined || args.tailLines !== undefined || args.hash !== undefined || args.text !== undefined) {
    return "grep cannot be combined with offset, limit, startLine, endLine, tailLines, hash, or text";
  }
  if (args.contextLines !== undefined && (!Number.isInteger(args.contextLines) || args.contextLines < 0 || args.contextLines > 10)) {
    return "contextLines must be an integer between 0 and 10";
  }
  if (args.matchOffset !== undefined && (!Number.isInteger(args.matchOffset) || args.matchOffset < 0 || args.matchOffset > MAX_GREP_MATCH_OFFSET)) {
    return `matchOffset must be an integer between 0 and ${MAX_GREP_MATCH_OFFSET}`;
  }
  return undefined;
}

function grepOptions(args: Record<string, any>) {
  return {
    grep: args.grep,
    isRegex: args.isRegex,
    caseSensitive: args.caseSensitive,
    contextLines: args.contextLines,
    ...(typeof args.matchOffset === "number" && args.matchOffset > 0 ? { matchOffset: args.matchOffset } : {}),
  };
}

function searchMetadata(value: any, supportsCompleteness: boolean) {
  const completeness = value.truncated === true || (supportsCompleteness && value.complete === false) ? "partial"
    : supportsCompleteness && value.complete === true ? "complete" : "unknown";
  return readMetadata({ ...value, completeness });
}

function grepDecodeHint(sourceEncoding: unknown): string {
  const normalized = typeof sourceEncoding === "string"
    ? sourceEncoding.trim().toLowerCase().replace(/[-_]/g, "")
    : "";
  return normalized === "" || normalized === "auto"
    ? "try sourceEncoding e.g. gbk/utf16le"
    : "try another sourceEncoding or narrow path";
}

function formatGrepStatusSuffix(
  r: any,
  metadata: Record<string, unknown>,
  reqOffset: number,
  options?: { canSpecifySourceEncoding?: boolean; sourceEncoding?: unknown },
): string {
  const partialReasons = Array.isArray(metadata.partialReasons) ? (metadata.partialReasons as string[]) : [];
  const reason = typeof r.truncationReason === "string" && r.truncationReason ? r.truncationReason : undefined;
  const allReasons = Array.from(new Set([
    ...(reason ? [reason] : []),
    ...partialReasons.filter((x) => x.length > 0),
  ]));
  const extraReasons = allReasons.filter((x) => x !== "max_matches" && x !== "output_budget" && x !== "max_match_offset");
  const canHintDecode = options?.canSpecifySourceEncoding === true;
  if (r.hasMore === true) {
    let extraNote = "";
    if (extraReasons.length > 0) {
      extraNote = `; also partial: ${extraReasons.join(", ")}`;
      if (canHintDecode && extraReasons.includes("file_decode_failed")) {
        const hint = grepDecodeHint(options?.sourceEncoding);
        extraNote += extraReasons.length === 1
          ? `; ${hint} separately`
          : `; for file_decode_failed, ${hint} separately`;
      }
    }
    if (typeof r.nextMatchOffset === "number" && r.nextMatchOffset > reqOffset) {
      return `partial (more available — continue with matchOffset: ${r.nextMatchOffset}${extraNote})`;
    }
    if (allReasons.includes("max_match_offset")) {
      return `partial (matchOffset ceiling reached — narrow path/pattern${extraNote})`;
    }
    return `partial (output budget too small for next match — reduce contextLines or narrow path/pattern${extraNote})`;
  }
  if (r.truncated === true || metadata.completeness === "partial") {
    if (allReasons.length > 0) {
      if (canHintDecode && allReasons.includes("file_decode_failed")) {
        const hint = grepDecodeHint(options?.sourceEncoding);
        return allReasons.length === 1
          ? `partial (file_decode_failed; ${hint})`
          : `partial (${allReasons.join(", ")}; for file_decode_failed, ${hint})`;
      }
      return `partial (${allReasons.join(", ")})`;
    }
    return "partial";
  }
  return String(metadata.completeness ?? "unknown");
}

export function validateNodeReadArguments(args: Record<string, any>): string | undefined {
  const grepError = grepArgumentError(args);
  if (grepError) return grepError;
  if (args.resultRef !== undefined) {
    if (
      !args.resultRef ||
      typeof args.resultRef !== "object" ||
      Array.isArray(args.resultRef) ||
      typeof args.resultRef.node !== "string" ||
      args.resultRef.node.trim().length === 0 ||
      typeof args.resultRef.id !== "string" ||
      args.resultRef.id.trim().length === 0
    ) {
      return "resultRef must be { node, id } with non-empty strings";
    }
    if (
      args.node !== undefined ||
      args.path !== undefined ||
      args.hash !== undefined ||
      args.text !== undefined ||
      args.sourceEncoding !== undefined ||
      args.startLine !== undefined ||
      args.endLine !== undefined ||
      args.tailLines !== undefined
    ) {
      return "resultRef cannot be combined with node, path, hash, text, sourceEncoding, startLine, endLine, or tailLines (omit top-level node/path and pass only resultRef + optional section/offset/limit/grep)";
    }
    if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
      return "offset must be a non-negative integer";
    }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MODEL_RESULT_BYTES)) {
      return `limit must be a positive integer <= ${MODEL_RESULT_BYTES}`;
    }
    return undefined;
  }

  if (typeof args.node !== "string" || args.node.trim().length === 0 || typeof args.path !== "string" || args.path.trim().length === 0) {
    return "node_read requires either { node, path } or { resultRef }";
  }
  if (args.section !== undefined) {
    return "section is only valid when reading a resultRef";
  }
  if (args.text === false && args.sourceEncoding !== undefined) {
    return "sourceEncoding cannot be combined with text:false";
  }
  if (args.tailLines !== undefined) {
    if (!Number.isInteger(args.tailLines) || args.tailLines < 1 || args.tailLines > 2000) {
      return "tailLines must be an integer between 1 and 2000";
    }
    if (
      args.startLine !== undefined ||
      args.endLine !== undefined ||
      args.offset !== undefined ||
      args.limit !== undefined ||
      args.text === false
    ) {
      return "tailLines cannot be combined with startLine, endLine, offset, limit, or text:false";
    }
  }
  if (args.startLine !== undefined || args.endLine !== undefined) {
    if (args.offset !== undefined || args.limit !== undefined || args.text === false) {
      return "startLine/endLine cannot be combined with offset, limit, or text:false";
    }
    if (args.startLine !== undefined && (!Number.isInteger(args.startLine) || args.startLine < 1)) {
      return "startLine must be an integer >= 1";
    }
    if (args.endLine !== undefined && (!Number.isInteger(args.endLine) || args.endLine < 1)) {
      return "endLine must be an integer >= 1";
    }
    const effectiveStart = typeof args.startLine === "number" ? args.startLine : 1;
    if (typeof args.endLine === "number" && args.endLine < effectiveStart) {
      return "endLine must be >= startLine";
    }
  }
  if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
    return "offset must be a non-negative integer";
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) {
    return "limit must be a positive integer";
  }
  return undefined;
}

export function createFileTools(commands: CommandLanes) {
  const { enqueueNodeCommand } = commands;
  return {
    node_read: {
      name: "node_read",
      label: "Node Read",
      description: "Read or search remote files/directories (node+path) and persisted command results (resultRef+section). Continue paging with nextOffset, nextLine, or matchOffset from the separate metadata block.",
      promptSnippet: "Read lines, tail logs, grep files/directories, or load images on a remote node",
      parameters: Type.Object({
        node: Type.Optional(Type.String({ description: "Target node name (with path; call node_status to list configured nodes; mutually exclusive with resultRef)." })),
        path: Type.Optional(Type.String({ description: "Absolute file path, or directory path when using grep (with node; mutually exclusive with resultRef)" })),
        resultRef: Type.Optional(Type.Object(
          {
            node: Type.String({ minLength: 1, description: "Node owning the persisted result" }),
            id: Type.String({ minLength: 1, description: "Persisted result id" }),
          },
          { additionalProperties: false, description: "Persisted command result reference (omit top-level node/path; mutually exclusive with node/path/startLine/endLine/tailLines/hash/text/sourceEncoding)" },
        )),
        section: Type.Optional(stringEnum(["payload", "stdout", "stderr"] as const, { description: "Result section for resultRef only (default payload)" })),
        startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line for streaming line reads (mutually exclusive with tailLines/grep/offset/limit/text:false/resultRef)" })),
        endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based inclusive end line, max 2000 lines / 24 KiB per page (mutually exclusive with tailLines/grep/offset/limit/text:false/resultRef)" })),
        tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Read last N lines of a file or log, 1..2000 (mutually exclusive with startLine/endLine/grep/offset/limit/text:false/resultRef)" })),
        ...grepParameters,
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset for raw/text byte reads or resultRef, UTF-8 rune-aligned when text=true (mutually exclusive with startLine/endLine/tailLines/grep)" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max bytes to read (default 24576 for text/resultRef, <=32768 for resultRef, 65536 for raw bytes; mutually exclusive with startLine/endLine/tailLines/grep)" })),
        hash: Type.Optional(Type.Boolean({ description: "Also return complete file SHA-256 (mutually exclusive with grep/resultRef)" })),
        text: Type.Optional(Type.Boolean({ description: "Decode text as UTF-8 (default true on capable nodes unless raw offset/limit without text is passed); false forces raw base64/byte reads (mutually exclusive with grep/resultRef; text:false exclusive with startLine/endLine/tailLines/sourceEncoding)" })),
        sourceEncoding: Type.Optional(Type.String({ description: "Source charset: auto, utf8, utf16le, utf16be, gbk, or gb18030 (mutually exclusive with text:false/resultRef)" })),
      }, { additionalProperties: false }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const argErr = validateNodeReadArguments(params ?? {});
        if (argErr) return toolResult(argErr, {}, true);
        if (params.resultRef) {
          const cfg = getNode(params.resultRef.node);
          if (!cfg) return toolResult(`Unknown node "${params.resultRef.node}"`, {}, true);
          try {
            const health = await requireNodeCapability(cfg, "persistent-results-v1");
            const section = params.section ?? "payload";
            const resultRef = { node: params.resultRef.node, id: params.resultRef.id };
            if (params.grep !== undefined) {
              if (!health.capabilities.includes("result-grep-v1")) {
                return toolResult(`Node "${cfg.name}" does not support resultRef grep. Page through section "${section}" using node_read with the same resultRef and nextOffset, or update the node-agent with node_update({ node: ${JSON.stringify(cfg.name)} }).`, { resultRef, section }, true);
              }
              const reqOffset = typeof params.matchOffset === "number" ? params.matchOffset : 0;
              if (reqOffset > 0) {
                await requireNodeCapability(cfg, "grep-pagination-v1", health);
              }
              return await fitReadPage(async (maxBytes) => {
                _signal?.throwIfAborted();
                const r = await callNode(cfg, "/result/read", { resultId: resultRef.id, section, ...grepOptions(params), maxBytes });
                const metadata = searchMetadata({ ...r, resultState: r.state }, true);
                const offsetNote = reqOffset > 0 ? `, from match #${reqOffset}` : "";
                const countLabel = r.hasMore === true || r.truncated === true
                  ? `${r.matches} match${r.matches === 1 ? "" : "es"} shown${offsetNote}`
                  : `${r.matches} match${r.matches === 1 ? "" : "es"}${offsetNote}`;
                const statusSuffix = formatGrepStatusSuffix(r, metadata, reqOffset);
                const text = `[${cfg.name}] result grep in ${section} (${countLabel}) — ${statusSuffix}
${r.content || "(no matches returned)"}`;
                return readPageResult(text, metadata, { resultRef, matches: r.matches, complete: r.complete }, true);
              });
            }
            return await fitReadPage(async (limit) => {
              _signal?.throwIfAborted();
              const r = await callNode(cfg, "/result/read", { resultId: resultRef.id, section, offset: params.offset ?? 0, limit });
              const metadata = readMetadata({ ...r, bytes: r.totalBytes, resultState: r.state });
              return readPageResult(typeof r.data === "string" ? r.data : "", metadata, { resultRef });
            }, params.limit ?? DEFAULT_RESULT_REF_PAGE_BYTES);
          } catch (error) { return toolErrorResult(error); }
        }
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          let health: any;
          if (params.hash) health = await requireNodeCapability(cfg, "read-hash-v1", health);
          if (isWholeFileImageRead(params)) {
            const image = await loadRemoteImage(cfg, params.path, health);
            const header = `[${cfg.name}] ${params.path} (${image.bytes} bytes, ${image.mimeType})${image.sha256 ? `
[node_read metadata] ${JSON.stringify({ sha256: image.sha256 })}` : ""}`;
            return imageToolResult(header, image, { node: cfg.name, path: params.path, bytes: image.bytes, encoding: "image", mimeType: image.mimeType, ...(image.sha256 ? { sha256: image.sha256 } : {}) });
          }

          const wantsGrep = params.grep !== undefined;
          const wantsLineRange = params.startLine !== undefined || params.endLine !== undefined;
          const wantsTail = params.tailLines !== undefined;
          const wantsTextByteRange =
            (params.text === true || (params.text === undefined && params.sourceEncoding !== undefined)) &&
            (params.offset !== undefined || params.limit !== undefined);

          if (wantsGrep || wantsLineRange || wantsTail || wantsTextByteRange) {
            health = await requireNodeCapability(cfg, "read-lines-grep-v1", health);
          }
          if (params.sourceEncoding !== undefined || params.text === true) {
            health = await requireNodeCapability(cfg, "text-encoding-v1", health);
          }
          const hasReadCompleteness = Boolean(health?.capabilities?.includes("read-completeness-v1"));
          const hasGrepPagination = Boolean(health?.capabilities?.includes("grep-pagination-v1"));
          const hasTextEncoding = Boolean(health?.capabilities?.includes("text-encoding-v1"));

          if (wantsGrep) {
            const reqOffset = typeof params.matchOffset === "number" ? params.matchOffset : 0;
            if (reqOffset > 0) {
              health = await requireNodeCapability(cfg, "grep-pagination-v1", health);
            }
            return await fitReadPage(async (maxBytes) => {
              _signal?.throwIfAborted();
              const r = await callNode(cfg, "/read", { path: params.path, ...grepOptions(params), sourceEncoding: params.sourceEncoding, maxBytes });
              const metadata = searchMetadata(r, hasReadCompleteness);
              const offsetNote = reqOffset > 0 ? `, from match #${reqOffset}` : "";
              const countLabel = r.hasMore === true || r.truncated === true
                ? `${r.matches} match${r.matches === 1 ? "" : "es"} shown${offsetNote}`
                : `${r.matches} match${r.matches === 1 ? "" : "es"}${offsetNote}`;
              const statusSuffix = formatGrepStatusSuffix(r, metadata, reqOffset, {
                canSpecifySourceEncoding: hasTextEncoding,
                sourceEncoding: params.sourceEncoding,
              });
              const header = `[${cfg.name}] grep ${JSON.stringify(params.grep)} in ${r.path} (${countLabel}, ${r.filesScanned} file${r.filesScanned === 1 ? "" : "s"} scanned) — ${statusSuffix}`;
              return readPageResult(`${header}
${r.content || "(no matches returned)"}`, metadata, {
                node: cfg.name, path: r.path, grep: params.grep, matches: r.matches, filesScanned: r.filesScanned,
                ...(hasReadCompleteness ? { complete: r.complete } : {}),
              }, true);
            });
          }

          if (wantsLineRange || wantsTail) {
            return await fitReadPage(async (maxBytes) => {
              _signal?.throwIfAborted();
              const r = await callNode(cfg, "/read", {
                path: params.path, startLine: params.startLine, endLine: params.endLine, tailLines: params.tailLines,
                hash: params.hash, sourceEncoding: params.sourceEncoding, maxBytes,
              });
              let header: string;
              if (wantsTail && r.lineNumbered === false) {
                header = `[${cfg.name}] ${r.path} (tail ${params.tailLines} lines from byte offset ${r.tailWindowOffset ?? 0} of ${r.bytes} bytes)`;
              } else {
                const rangePart = typeof r.startLine === "number" && typeof r.endLine === "number"
                  ? (r.endLine >= r.startLine ? `lines ${r.startLine}-${r.endLine}` : "0 lines")
                  : "lines";
                const totalPart = typeof r.totalLines === "number" ? ` of ${r.totalLines}` : "";
                const legacyCompleteTail =
                  wantsTail &&
                  !hasGrepPagination &&
                  typeof r.startLine === "number" &&
                  typeof r.endLine === "number" &&
                  typeof r.totalLines === "number" &&
                  r.endLine === r.totalLines &&
                  (r.endLine - r.startLine + 1) >= Math.min(params.tailLines, r.totalLines) &&
                  !r.truncationReason &&
                  !String(r.content ?? "").includes("... [line truncated]");
                const moreHint = r.hasMore && typeof r.nextLine === "number" ? ` — more available (next: startLine: ${r.nextLine})`
                  : (r.truncated && !legacyCompleteTail) ? " — truncated" : "";
                header = `[${cfg.name}] ${r.path} (${rangePart}${totalPart}, ${r.bytes} bytes)${moreHint}`;
              }
              return readPageResult(`${header}
${r.content ?? ""}`, readMetadata(r), { node: cfg.name, path: r.path });
            });
          }

          if (wantsTextByteRange) {
            return await fitReadPage(async (maxBytes, initial) => {
              _signal?.throwIfAborted();
              const r = await callNode(cfg, "/read", {
                path: params.path, text: true, offset: params.offset,
                limit: initial || hasReadCompleteness ? params.limit : Math.min(params.limit ?? maxBytes, maxBytes),
                hash: params.hash, sourceEncoding: params.sourceEncoding,
                ...(hasReadCompleteness ? { maxBytes } : {}),
              });
              const totalBytes = r.fileBytes ?? r.textBytes ?? r.bytes;
              const moreHint = r.eof === false && typeof r.nextOffset === "number" ? ` — more available (next: offset: ${r.nextOffset}, text: true)` : "";
              const header = `[${cfg.name}] ${r.path} (${r.bytes} bytes at offset ${r.offset} of ${totalBytes})${moreHint}`;
              return readPageResult(`${header}
${r.content ?? ""}`, readMetadata(r), { node: cfg.name, path: r.path });
            });
          }

          let text = params.text;
          if (text === undefined && params.offset === undefined && params.limit === undefined) {
            health = await getNodeHealth(cfg, health);
            text = Array.isArray(health.capabilities) && health.capabilities.includes("text-encoding-v1");
          }
          const supportsStreamingHead = text === true && params.offset === undefined && params.limit === undefined &&
            Boolean(health?.capabilities?.includes("read-lines-grep-v1"));

          return await fitReadPage(async (budget, initial) => {
            _signal?.throwIfAborted();
            const r = supportsStreamingHead
              ? await callNode(cfg, "/read", {
                  path: params.path, maxBytes: budget, hash: params.hash, sourceEncoding: params.sourceEncoding,
                })
              : await callNode(cfg, "/read", {
                  path: params.path, offset: params.offset,
                  limit: initial ? params.limit : Math.min(params.limit ?? budget, budget),
                  hash: params.hash, text, sourceEncoding: params.sourceEncoding,
                });

            if (r.content === undefined && r.resultRef?.id) {
              const refObj = { node: cfg.name, id: r.resultRef.id };
              return readPageResult(
                `File content is stored in the result; continue with node_read({ resultRef: ${JSON.stringify(refObj)}, section: "payload", offset: 0 }).`,
                readMetadata(r), { ...resultMetadata(r, cfg.name), node: cfg.name, path: params.path },
              );
            }
            const body = r.encoding === "base64" ? `(binary — base64, ${r.bytes} bytes)
${r.content}` : String(r.content ?? "");
            const lineHint = supportsStreamingHead && r.truncated && typeof r.startLine === "number" && typeof r.endLine === "number"
              ? `, lines ${r.startLine}-${r.endLine}${typeof r.totalLines === "number" ? ` of ${r.totalLines}` : ""}`
              : "";
            const truncSuffix = r.truncated
              ? (supportsStreamingHead && typeof r.nextLine === "number" ? ` — truncated (continue with startLine: ${r.nextLine} or search with grep)` : " — truncated")
              : "";
            const offsetLabel = typeof r.offset === "number" ? `, offset ${r.offset}` : "";
            const header = `[${cfg.name}] ${r.path} (${r.bytes} bytes${offsetLabel}${lineHint})${truncSuffix}`;
            return readPageResult(`${header}
${body}`, readMetadata(r), { ...resultMetadata(r, cfg.name), node: cfg.name, path: r.path });
          }, supportsStreamingHead || text === true ? DEFAULT_PAGED_TEXT_READ_BYTES : Math.min(params.limit ?? 65_536, 65_536));
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_write: {
      name: "node_write",
      label: "Node Write",
      description: "Write a file on a remote node machine (creates parent directories, atomic replace; optional expectedSha256 conflict check).",
      promptSnippet: "Write a file on a remote node machine",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path on the node" }),
        content: Type.String({ description: "File content" }),
        encoding: Type.Optional(Type.String({ description: '"utf8" (default) or "base64"' })),
        sourceEncoding: Type.Optional(Type.String({ description: "Text encoding to write: utf8 (default), utf16le, utf16be, gbk or gb18030. Separate from base64 transport." })),
        expectedSha256: Type.Optional(Type.String({ description: "Expected current file SHA-256; returns a conflict if the file changed" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue before failing fast with 409 node_mutation_busy (default 5000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const queueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const health = await requireNodeCapability(cfg, "command-journal-v1");
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          if (params.sourceEncoding !== undefined) await requireNodeCapability(cfg, "text-encoding-v1", health);
          const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
            await requireFileMetadataCapabilities(cfg, health);
            if (params.expectedSha256) await requireNodeCapability(cfg, "write-conflict-v1", health);
            return callNode(cfg, "/write", {
              path: params.path,
              content: params.content,
              encoding: params.encoding,
              sourceEncoding: params.sourceEncoding,
              expectedSha256: params.expectedSha256,
              ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
              commandId: commandMeta.commandId,
              commandSessionId: commandMeta.commandSessionId,
              streamId: commandMeta.executionStreamId,
              commandSeq: commandMeta.commandSeq,
            }, Math.max(60_000, (queueWaitMs ?? 5_000) + 15_000));
          }, _signal);
          return toolResult(`Wrote ${r.bytes} bytes to ${r.path} on ${cfg.name}`, commandDetails(meta, {
            ...resultMetadata(r, cfg.name),
            node: cfg.name,
            path: r.path,
            bytes: r.bytes,
            sha256: r.sha256,
            ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
          }));
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_edit: {
      name: "node_edit",
      label: "Node Edit",
      description: "Apply exact text replacements to a file on a remote node machine; detects stale concurrent changes.",
      promptSnippet: "Apply exact text replacements to a file on a remote node machine",
      promptGuidelines: ["Use node_edit for surgical text replacement in remote files instead of rewriting the whole file with node_write."],
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path on the node" }),
        edits: Type.Array(
          Type.Object({
            oldText: Type.String({ description: "Exact text to replace (must match exactly once in the file)" }),
            newText: Type.String({ description: "Replacement text" }),
          }),
          { description: "Edits to apply; each oldText must be unique, edits must not overlap" },
        ),
        expectedSha256: Type.Optional(Type.String({ description: "Expected current file SHA-256; node_edit also verifies the file was not changed during the edit" })),
        sourceEncoding: Type.Optional(Type.String({ description: "Existing file character set. Defaults to BOM detection / UTF-8; edits preserve that encoding and BOM." })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue before failing fast with 409 node_mutation_busy (default 5000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const queueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const health = await requireNodeCapability(cfg, "command-journal-v1");
          const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
          if (params.sourceEncoding !== undefined) await requireNodeCapability(cfg, "text-encoding-v1", health);
          const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
            await requireFileMetadataCapabilities(cfg, health);
            await requireNodeCapability(cfg, "write-conflict-v1", health);
            return callNode(cfg, "/edit", {
              path: params.path,
              edits: params.edits,
              sourceEncoding: params.sourceEncoding,
              expectedSha256: params.expectedSha256,
              ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
              commandId: commandMeta.commandId,
              commandSessionId: commandMeta.commandSessionId,
              streamId: commandMeta.executionStreamId,
              commandSeq: commandMeta.commandSeq,
            }, Math.max(60_000, (queueWaitMs ?? 5_000) + 15_000));
          }, _signal);
          return toolResult(`Applied ${r.applied} edit${r.applied === 1 ? "" : "s"} to ${r.path} on ${cfg.name}`, commandDetails(meta, {
            ...resultMetadata(r, cfg.name), node: cfg.name,
            path: r.path,
            applied: r.applied,
            sha256: r.sha256,
            ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
          }));
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_fs: {
      name: "node_fs",
      label: "Node File Ops",
      description: "File operations on a remote node machine: stat / rm / mv / cp.",
      promptSnippet: "Stat, remove, move, or copy files on a remote node machine",
      promptGuidelines: [
        "Use node_fs action=stat to check existence/type/size; action=rm to delete (directories need recursive: true); action=mv/cp to move/copy.",
        "rm refuses to remove / ; cp/mv of directories require recursive: true.",
      ],
      parameters: Type.Object({
        action: stringEnum(["stat", "rm", "mv", "cp"] as const),
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.Optional(Type.String({ description: "Path (required for stat/rm)" })),
        src: Type.Optional(Type.String({ description: "Source path (required for mv/cp)" })),
        dst: Type.Optional(Type.String({ description: "Destination path (required for mv/cp)" })),
        recursive: Type.Optional(Type.Boolean({ description: "Remove/copy directories recursively" })),
        queueWaitMs: Type.Optional(Type.Number({ minimum: 0, maximum: 25_000, description: "Max ms to wait in the node-side mutation queue for rm/mv/cp (default 5000, max 25000, 0 = fail immediately if busy)" })),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const queueWaitMs = normalizeQueueWaitMs(params.queueWaitMs);
          const httpTimeoutMs = Math.max(60_000, (queueWaitMs ?? 5_000) + 15_000);
          switch (params.action) {
            case "stat": {
              const r = await callNode(cfg, "/fs/stat", { path: params.path });
              if (!r.exists) return toolResult(`[${cfg.name}] ${r.path}: does not exist`, { node: cfg.name, path: r.path, exists: false });
              return toolResult(
                `[${cfg.name}] ${r.path}: ${r.type}, ${r.size} bytes, ${r.mode}, modified ${r.modifiedAt}`,
                { node: cfg.name, path: r.path, type: r.type, size: r.size, mode: r.mode },
              );
            }
            case "rm": {
              const health = await requireNodeCapability(cfg, "command-journal-v1");
              const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
              const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, (commandMeta) => callNode(cfg, "/fs/rm", {
                path: params.path,
                recursive: params.recursive,
                ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
                commandId: commandMeta.commandId,
                commandSessionId: commandMeta.commandSessionId,
                streamId: commandMeta.executionStreamId,
                commandSeq: commandMeta.commandSeq,
              }, httpTimeoutMs), _signal);
              if (r?.journalBypassed === "disk_full") {
                return toolResult(`Removed ${r.path} on ${cfg.name}`, {
                  ...resultMetadata(r, cfg.name),
                  commandId: meta.commandId,
                  commandSessionId: meta.commandSessionId,
                  journalBypassed: "disk_full",
                  node: cfg.name,
                  path: r.path,
                  ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
                });
              }
              return toolResult(`Removed ${r.path} on ${cfg.name}`, commandDetails(meta, {
                ...resultMetadata(r, cfg.name),
                node: cfg.name,
                path: r.path,
                ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
              }));
            }
            case "mv": {
              const health = await requireNodeCapability(cfg, "command-journal-v1");
              const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
              const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
                await requireFileMetadataCapabilities(cfg, health);
                return callNode(cfg, "/fs/mv", {
                  src: params.src,
                  dst: params.dst,
                  ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
                  commandId: commandMeta.commandId,
                  commandSessionId: commandMeta.commandSessionId,
                  streamId: commandMeta.executionStreamId,
                  commandSeq: commandMeta.commandSeq,
                }, httpTimeoutMs);
              }, _signal);
              return toolResult(`Moved ${r.src} → ${r.dst} on ${cfg.name}`, commandDetails(meta, {
                ...resultMetadata(r, cfg.name),
                node: cfg.name,
                src: r.src,
                dst: r.dst,
                ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
              }));
            }
            case "cp": {
              const health = await requireNodeCapability(cfg, "command-journal-v1");
              const hasMutationQueue = Array.isArray(health?.capabilities) && health.capabilities.includes("mutation-queue-v1");
              const { value: r, meta } = await enqueueNodeCommand(cfg, ctx, _toolCallId, async (commandMeta) => {
                await requireFileMetadataCapabilities(cfg, health);
                return callNode(cfg, "/fs/cp", {
                  src: params.src,
                  dst: params.dst,
                  recursive: params.recursive,
                  ...(hasMutationQueue && queueWaitMs !== undefined ? { queueWaitMs } : {}),
                  commandId: commandMeta.commandId,
                  commandSessionId: commandMeta.commandSessionId,
                  streamId: commandMeta.executionStreamId,
                  commandSeq: commandMeta.commandSeq,
                }, httpTimeoutMs);
              }, _signal);
              return toolResult(`Copied ${r.src} to ${r.dst} on ${cfg.name}`, commandDetails(meta, {
                ...resultMetadata(r, cfg.name),
                node: cfg.name,
                src: r.src,
                dst: r.dst,
                ...(typeof r.queuedMs === "number" && r.queuedMs > 0 ? { queuedMs: r.queuedMs } : {}),
              }));
            }
            default:
              return toolResult(`Unknown action "${params.action}"`, {}, true);
          }
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_list: {
      name: "node_list",
      label: "Node List",
      description: "List files and subdirectories in a directory on a remote node (to list configured nodes, call node_status).",
      promptSnippet: "List a directory on a remote node machine",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.Optional(Type.String({ description: "Absolute path on the node (default: home dir)" })),
      }),
      async execute(_toolCallId, params: any) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const r = await callNode(cfg, "/list", { path: params.path });
          const lines = r.entries.map((e: any) =>
            e.type === "dir" ? `  ${e.name}/` : `  ${e.name}${e.size != null ? ` (${e.size})` : ""}`,
          );
          const listHeader = `[${cfg.name}] ${r.path}:`;
          const listBody = lines.join("\n") || "  (empty)";
          const listText = r.resultRef?.id
            ? `${listHeader}\n${listBody}`
            : fitUnreferencedToolText(
                listHeader,
                listBody,
                "  ... (truncated to fit 32 KiB model budget; persistent result store unavailable)",
              );
          return toolResult(listText, {
            ...resultMetadata(r, cfg.name), node: cfg.name,
            path: r.path,
            entries: r.entries.length,
          });
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
  };
}

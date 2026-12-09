import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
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

export function validateNodeReadArguments(args: Record<string, any>): string | undefined {
  if (args.resultRef !== undefined) {
    if (
      args.node !== undefined ||
      args.path !== undefined ||
      args.hash !== undefined ||
      args.text !== undefined ||
      args.sourceEncoding !== undefined ||
      args.startLine !== undefined ||
      args.endLine !== undefined ||
      args.tailLines !== undefined ||
      args.grep !== undefined ||
      args.isRegex !== undefined ||
      args.caseSensitive !== undefined ||
      args.contextLines !== undefined
    ) {
      return "resultRef and file path parameters are mutually exclusive";
    }
    if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
      return "offset must be a non-negative integer";
    }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MODEL_RESULT_BYTES)) {
      return `limit must be a positive integer <= ${MODEL_RESULT_BYTES}`;
    }
    return undefined;
  }

  if (args.section !== undefined) {
    return "section is only valid when reading a resultRef";
  }
  if (args.text === false && args.sourceEncoding !== undefined) {
    return "sourceEncoding cannot be combined with text:false";
  }
  if ((args.isRegex !== undefined || args.caseSensitive !== undefined || args.contextLines !== undefined) && args.grep === undefined) {
    return "isRegex, caseSensitive, and contextLines require grep";
  }
  if (args.grep !== undefined) {
    if (typeof args.grep !== "string" || args.grep.length === 0 || Buffer.byteLength(args.grep, "utf8") > 4096) {
      return "grep must be a non-empty string up to 4096 bytes";
    }
    if (
      args.offset !== undefined ||
      args.limit !== undefined ||
      args.startLine !== undefined ||
      args.endLine !== undefined ||
      args.tailLines !== undefined ||
      args.hash !== undefined ||
      args.text !== undefined
    ) {
      return "grep cannot be combined with offset, limit, startLine, endLine, tailLines, hash, or text";
    }
    if (args.contextLines !== undefined && (!Number.isInteger(args.contextLines) || args.contextLines < 0 || args.contextLines > 10)) {
      return "contextLines must be an integer between 0 and 10";
    }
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
      description: "Read or search files on a remote node (supports line ranges, tailLines, file/directory grep, UTF-8 byte ranges, resultRef paging, and image attachments).",
      promptSnippet: "Read lines, tail logs, grep files/directories, or load images on a remote node",
      parameters: Type.Union([Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        path: Type.String({ description: "Absolute file path (or directory path when using grep)" }),
        startLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based start line for streaming line reads" })),
        endLine: Type.Optional(Type.Integer({ minimum: 1, description: "1-based inclusive end line (max 2000 lines / 24 KiB per page)" })),
        tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Read last N lines of a file or log (1..2000)" })),
        grep: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Search text or regex in a single file or directory tree" })),
        isRegex: Type.Optional(Type.Boolean({ description: "Treat grep as a regular expression (default false)" })),
        caseSensitive: Type.Optional(Type.Boolean({ description: "Case-sensitive grep matching (default true)" })),
        contextLines: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "Context lines around each grep match (0..10)" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset (UTF-8 rune-aligned when text=true)" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max bytes to read (default 24576 for text/resultRef, 65536 for raw bytes)" })),
        hash: Type.Optional(Type.Boolean({ description: "Also return complete file SHA-256" })),
        text: Type.Optional(Type.Boolean({ description: "Decode text as UTF-8 (default true on capable nodes unless raw offset/limit without text is passed); false forces raw base64/byte reads" })),
        sourceEncoding: Type.Optional(Type.String({ description: "Source charset: auto, utf8, utf16le, utf16be, gbk, or gb18030" })),
      }, { additionalProperties: false }), Type.Object({
        resultRef: Type.Object({ node: Type.String(), id: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
        section: Type.Optional(Type.Union([Type.Literal("payload"), Type.Literal("stdout"), Type.Literal("stderr")])),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES })),
      }, { additionalProperties: false })]),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const argErr = validateNodeReadArguments(params ?? {});
        if (argErr) return toolResult(argErr, {}, true);
        if (params.resultRef) {
          const cfg = getNode(params.resultRef.node);
          if (!cfg) return toolResult(`Unknown node "${params.resultRef.node}"`, {}, true);
          try {
            await requireNodeCapability(cfg, "persistent-results-v1");
            let limit = params.limit ?? DEFAULT_RESULT_REF_PAGE_BYTES;
            for (;;) {
              const r = await callNode(cfg, "/result/read", { resultId: params.resultRef.id, section: params.section ?? "payload", offset: params.offset ?? 0, limit });
              const details = { resultRef: params.resultRef, section: r.section, offset: r.offset, nextOffset: r.nextOffset, eof: r.eof, bytes: r.totalBytes, encoding: r.encoding, resultState: r.state, captureComplete: r.captureComplete };
              const text = typeof r.data === "string" ? r.data : JSON.stringify(r);
              if (modelResultBytes({ content: [{ type: "text", text }], details, isError: false }) <= MODEL_RESULT_BYTES) return toolResult(text, details);
              if (limit <= 1) return toolResult("Result reference metadata exceeds the page budget", {}, true);
              limit = Math.max(1, Math.floor(limit / 2));
            }
          } catch (error) { return toolErrorResult(error); }
        }
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          let health: any;
          if (params.hash) health = await requireNodeCapability(cfg, "read-hash-v1", health);
          if (isWholeFileImageRead(params)) {
            const image = await loadRemoteImage(cfg, params.path, health);
            const header = `[${cfg.name}] ${params.path} (${image.bytes} bytes, ${image.mimeType})`;
            return imageToolResult(header, image, { node: cfg.name, path: params.path, bytes: image.bytes, encoding: "image", mimeType: image.mimeType, ...(image.sha256 ? { sha256: image.sha256 } : {}) });
          }

          const wantsGrep = params.grep !== undefined;
          const wantsLineRange = params.startLine !== undefined || params.endLine !== undefined;
          const wantsTail = params.tailLines !== undefined;
          const wantsTextByteRange =
            (params.text === true || (params.text === undefined && params.sourceEncoding !== undefined)) &&
            (params.offset !== undefined || params.limit !== undefined);

          if (wantsGrep) {
            health = await requireNodeCapability(cfg, "read-lines-grep-v1", health);
            if (params.sourceEncoding !== undefined) health = await requireNodeCapability(cfg, "text-encoding-v1", health);
            const r = await callNode(cfg, "/read", {
              path: params.path,
              grep: params.grep,
              ...(params.isRegex !== undefined ? { isRegex: params.isRegex } : {}),
              ...(params.caseSensitive !== undefined ? { caseSensitive: params.caseSensitive } : {}),
              ...(params.contextLines !== undefined ? { contextLines: params.contextLines } : {}),
              ...(params.sourceEncoding !== undefined ? { sourceEncoding: params.sourceEncoding } : {}),
            });
            const truncInfo = r.truncated ? ` — truncated${r.truncationReason ? ` (${r.truncationReason})` : ""}` : "";
            const header = `[${cfg.name}] grep ${JSON.stringify(params.grep)} in ${r.path} (${r.matches} match${r.matches === 1 ? "" : "es"}, ${r.filesScanned} file${r.filesScanned === 1 ? "" : "s"} scanned)${truncInfo}`;
            const body = r.content ? String(r.content) : "(no matches)";
            return toolResult(
              fitUnreferencedToolText(header, body, "... [grep output trimmed to fit 32 KiB model budget; narrow pattern or path]"),
              {
                node: cfg.name,
                path: r.path,
                grep: params.grep,
                matches: r.matches,
                filesScanned: r.filesScanned,
                truncated: Boolean(r.truncated),
                ...(r.truncationReason ? { truncationReason: r.truncationReason } : {}),
              },
            );
          }

          if (wantsLineRange || wantsTail) {
            health = await requireNodeCapability(cfg, "read-lines-grep-v1", health);
            if (params.sourceEncoding !== undefined) health = await requireNodeCapability(cfg, "text-encoding-v1", health);
            const r = await callNode(cfg, "/read", {
              path: params.path,
              ...(params.startLine !== undefined ? { startLine: params.startLine } : {}),
              ...(params.endLine !== undefined ? { endLine: params.endLine } : {}),
              ...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
              ...(params.hash !== undefined ? { hash: params.hash } : {}),
              ...(params.sourceEncoding !== undefined ? { sourceEncoding: params.sourceEncoding } : {}),
            });
            let header: string;
            if (wantsTail && r.lineNumbered === false) {
              header = `[${cfg.name}] ${r.path} (tail ${params.tailLines} lines from byte offset ${r.tailWindowOffset ?? 0} of ${r.bytes} bytes)`;
            } else {
              const rangePart =
                typeof r.startLine === "number" && typeof r.endLine === "number"
                  ? (r.endLine >= r.startLine ? `lines ${r.startLine}-${r.endLine}` : "0 lines")
                  : "lines";
              const totalPart = typeof r.totalLines === "number" ? ` of ${r.totalLines}` : "";
              const moreHint =
                r.hasMore && typeof r.nextLine === "number"
                  ? ` — more available (next: startLine: ${r.nextLine})`
                  : r.truncated
                    ? " — truncated"
                    : "";
              header = `[${cfg.name}] ${r.path} (${rangePart}${totalPart}, ${r.bytes} bytes)${moreHint}`;
            }
            return toolResult(
              fitUnreferencedToolText(header, String(r.content ?? ""), "... [output trimmed to fit 32 KiB model budget]"),
              {
                node: cfg.name,
                path: r.path,
                bytes: r.bytes,
                encoding: r.encoding,
                lineNumbered: Boolean(r.lineNumbered),
                truncated: Boolean(r.truncated),
                ...(typeof r.startLine === "number" ? { startLine: r.startLine } : {}),
                ...(typeof r.endLine === "number" ? { endLine: r.endLine } : {}),
                ...(typeof r.totalLines === "number" ? { totalLines: r.totalLines } : {}),
                ...(typeof r.nextLine === "number" ? { nextLine: r.nextLine } : {}),
                ...(typeof r.tailWindowOffset === "number" ? { tailWindowOffset: r.tailWindowOffset } : {}),
                ...(r.sourceEncoding ? { sourceEncoding: r.sourceEncoding, bom: r.bom } : {}),
                ...(r.sha256 ? { sha256: r.sha256 } : {}),
              },
            );
          }

          if (wantsTextByteRange) {
            health = await requireNodeCapability(cfg, "read-lines-grep-v1", health);
            health = await requireNodeCapability(cfg, "text-encoding-v1", health);
            const r = await callNode(cfg, "/read", {
              path: params.path,
              text: true,
              ...(params.offset !== undefined ? { offset: params.offset } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
              ...(params.hash !== undefined ? { hash: params.hash } : {}),
              ...(params.sourceEncoding !== undefined ? { sourceEncoding: params.sourceEncoding } : {}),
            });
            const totalBytes = r.fileBytes ?? r.textBytes ?? r.bytes;
            const moreHint = !r.eof && typeof r.nextOffset === "number" ? ` — more available (next: offset: ${r.nextOffset}, text: true)` : "";
            const header = `[${cfg.name}] ${r.path} (${r.bytes} bytes at offset ${r.offset} of ${totalBytes})${moreHint}`;
            return toolResult(
              fitUnreferencedToolText(header, String(r.content ?? ""), "... [slice trimmed to fit 32 KiB model budget]"),
              {
                node: cfg.name,
                path: r.path,
                offset: r.offset,
                bytes: r.bytes,
                nextOffset: r.nextOffset,
                eof: Boolean(r.eof),
                truncated: Boolean(r.truncated),
                encoding: r.encoding,
                ...(r.sourceEncoding ? { sourceEncoding: r.sourceEncoding, bom: r.bom } : {}),
                ...(r.sha256 ? { sha256: r.sha256 } : {}),
              },
            );
          }

          let text = params.text;
          if (text === true || params.sourceEncoding !== undefined) health = await requireNodeCapability(cfg, "text-encoding-v1", health);
          if (text === undefined && params.offset === undefined && params.limit === undefined) {
            health = await getNodeHealth(cfg, health);
            text = Array.isArray(health.capabilities) && health.capabilities.includes("text-encoding-v1");
          } else if (text === true && !health) {
            health = await getNodeHealth(cfg);
          }

          const supportsStreamingHead =
            text === true &&
            params.offset === undefined &&
            params.limit === undefined &&
            Array.isArray(health?.capabilities) &&
            health.capabilities.includes("read-lines-grep-v1");

          const r = supportsStreamingHead
            ? await callNode(cfg, "/read", {
                path: params.path,
                maxBytes: DEFAULT_PAGED_TEXT_READ_BYTES,
                ...(params.hash !== undefined ? { hash: params.hash } : {}),
                ...(params.sourceEncoding !== undefined ? { sourceEncoding: params.sourceEncoding } : {}),
              })
            : await callNode(cfg, "/read", {
                path: params.path,
                offset: params.offset,
                limit: params.limit,
                hash: params.hash,
                ...(text === undefined ? {} : { text }),
                ...(params.sourceEncoding === undefined ? {} : { sourceEncoding: params.sourceEncoding }),
              });

          if (r.content === undefined && r.resultRef) {
            const refObj = { node: cfg.name, id: r.resultRef.id };
            return toolResult(
              `File text is stored in the result; continue with node_read({ resultRef: ${JSON.stringify(refObj)}, section: "payload", offset: 0 }).`,
              { ...resultMetadata(r, cfg.name), node: cfg.name, path: params.path },
            );
          }
          const body = r.encoding === "base64"
            ? `(binary — base64, ${r.bytes} bytes)\n${r.content}`
            : String(r.content ?? "");
          const lineHint =
            supportsStreamingHead && r.truncated && typeof r.startLine === "number" && typeof r.endLine === "number"
              ? `, lines ${r.startLine}-${r.endLine}${typeof r.totalLines === "number" ? ` of ${r.totalLines}` : ""}`
              : "";
          const truncSuffix = r.truncated
            ? (supportsStreamingHead && typeof r.nextLine === "number"
                ? ` — truncated (continue with startLine: ${r.nextLine} or search with grep)`
                : " — truncated")
            : "";
          const offsetLabel = typeof r.offset === "number" ? `, offset ${r.offset}` : "";
          const header = `[${cfg.name}] ${r.path} (${r.bytes} bytes${offsetLabel}${lineHint})${truncSuffix}`;
          const finalText = r.resultRef?.id
            ? `${header}\n${body}`
            : fitUnreferencedToolText(header, body, "... [output trimmed to fit 32 KiB model budget]");
          return toolResult(finalText, {
            ...resultMetadata(r, cfg.name),
            node: cfg.name,
            path: r.path,
            bytes: r.bytes,
            encoding: r.encoding,
            ...(typeof r.startLine === "number" ? { startLine: r.startLine } : {}),
            ...(typeof r.endLine === "number" ? { endLine: r.endLine } : {}),
            ...(typeof r.totalLines === "number" ? { totalLines: r.totalLines } : {}),
            ...(typeof r.nextLine === "number" ? { nextLine: r.nextLine } : {}),
            ...(r.resultRef?.id ? { previewIncludesRef: true } : {}),
            ...(r.sourceEncoding ? { sourceEncoding: r.sourceEncoding, bom: r.bom } : {}),
            ...(r.sha256 ? { sha256: r.sha256 } : {}),
          });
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
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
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
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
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
        action: StringEnum(["stat", "rm", "mv", "cp"] as const),
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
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
      description: "List a directory on a remote node machine.",
      promptSnippet: "List a directory on a remote node machine",
      parameters: Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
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

import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import { getNodeHealth, requireFileMetadataCapabilities, requireNodeCapability } from "../capabilities.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { commandDetails } from "../command-types.ts";
import { normalizeQueueWaitMs } from "../execution-policy.ts";
import { imageMimeType, imageToolResult, loadRemoteImage } from "../media.ts";
import { callNode } from "../node-client.ts";
import { getNode, nodeNames } from "../nodes-config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { MODEL_RESULT_BYTES, modelResultBytes, resultMetadata } from "../result-envelope.ts";

export function createFileTools(commands: CommandLanes) {
  const { enqueueNodeCommand } = commands;
  return {
    node_read: {
      name: "node_read",
      label: "Node Read",
      description: "Read a file from a remote node machine; image files are returned as visual attachments.",
      promptSnippet: "Read a file on a remote node machine; use for images too",
      parameters: Type.Union([Type.Object({
        node: Type.String({ description: `Node name from nodes.json. Available: ${nodeNames()}` }),
        path: Type.String({ description: "Absolute path on the node" }),
        offset: Type.Optional(Type.Number({ description: "Byte offset to start reading from" })),
        limit: Type.Optional(Type.Number({ description: "Max bytes to read (default 65536)" })),
        hash: Type.Optional(Type.Boolean({ description: "Also return the SHA-256 of the complete file" })),
        text: Type.Optional(Type.Boolean({ description: "Decode a bounded whole text file as UTF-8 (default on capable nodes when no byte offset/limit is supplied). false preserves raw byte reads." })),
        sourceEncoding: Type.Optional(Type.String({ description: "Source character set: auto, utf8, utf16le, utf16be, gbk or gb18030. BOM is detected automatically." })),
      }), Type.Object({
        resultRef: Type.Object({ node: Type.String(), id: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
        section: Type.Optional(Type.Union([Type.Literal("payload"), Type.Literal("stdout"), Type.Literal("stderr")])),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MODEL_RESULT_BYTES })),
      }, { additionalProperties: false })]),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        if (params.resultRef) {
          if (params.path !== undefined || params.node !== undefined) return toolResult("resultRef and file path parameters are mutually exclusive", {}, true);
          const cfg = getNode(params.resultRef.node);
          if (!cfg) return toolResult(`Unknown node "${params.resultRef.node}"`, {}, true);
          try {
            await requireNodeCapability(cfg, "persistent-results-v1");
            if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
              return toolResult("limit must be a positive integer", {}, true);
            }
            let limit = params.limit ?? 1024;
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
          if (imageMimeType(params.path) && params.offset === undefined && params.limit === undefined) {
            const image = await loadRemoteImage(cfg, params.path, health);
            const header = `[${cfg.name}] ${params.path} (${image.bytes} bytes, ${image.mimeType})`;
            return imageToolResult(header, image, { node: cfg.name, path: params.path, bytes: image.bytes, encoding: "image", mimeType: image.mimeType, ...(image.sha256 ? { sha256: image.sha256 } : {}) });
          }
          let text = params.text;
          if (text === true || params.sourceEncoding !== undefined) health = await requireNodeCapability(cfg, "text-encoding-v1", health);
          if (text === undefined && params.offset === undefined && params.limit === undefined) {
            health = await getNodeHealth(cfg, health);
            text = Array.isArray(health.capabilities) && health.capabilities.includes("text-encoding-v1");
          }
          const r = await callNode(cfg, "/read", { path: params.path, offset: params.offset, limit: params.limit, hash: params.hash, ...(text === undefined ? {} : { text }), ...(params.sourceEncoding === undefined ? {} : { sourceEncoding: params.sourceEncoding }) });
          if (r.content === undefined && r.resultRef) return toolResult(`File text is stored in the result; continue with node_read resultRef.`, { ...resultMetadata(r, cfg.name), node: cfg.name, path: params.path });
          const body = r.encoding === "base64"
            ? `(binary — base64, ${r.bytes} bytes)\n${r.content}`
            : r.content;
          const header = `[${cfg.name}] ${r.path} (${r.bytes} bytes, offset ${r.offset})${r.truncated ? " — truncated" : ""}`;
          return toolResult(`${header}\n${body}`, { ...resultMetadata(r, cfg.name), node: cfg.name, path: r.path, bytes: r.bytes, encoding: r.encoding, ...(r.sourceEncoding ? { sourceEncoding: r.sourceEncoding, bom: r.bom } : {}), ...(r.sha256 ? { sha256: r.sha256 } : {}) });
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
          return toolResult(`[${cfg.name}] ${r.path}:\n${lines.join("\n") || "  (empty)"}`, {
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

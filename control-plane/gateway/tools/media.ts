import { Type } from "typebox";
import type { HecatosToolDefinition } from "../../runtime/tool-contract.ts";
import type { CommandLanes } from "../command-lanes.ts";
import { imageMimeType, imageToolResult, loadRemoteImage, videoMimeType, type MediaService } from "../media.ts";
import { callNode } from "../node-client.ts";
import { getNode, nodeNames } from "../nodes-config.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";

export function createMediaTools(_commands: CommandLanes, media: MediaService) {
  const { resolveMediaUrls } = media;
  return {
    node_image: {
      name: "node_image",
      label: "Node Image",
      description: "Show a remote image to the USER in the web UI as an inline preview (does not enter the model context). For the model to see the image, use node_image_model instead.",
      promptSnippet: "Show a remote image to the user in the web UI",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path to an image on the node" }),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const stat = await callNode(cfg, "/fs/stat", { path: params.path, hash: false }, 30_000);
          if (!stat.exists || stat.type !== "file") return toolResult(`Remote image is not a file: ${params.path}`, {}, true);
          const bytes = Number(stat.size);
          if (!Number.isSafeInteger(bytes) || bytes <= 0) return toolResult(`Remote image has invalid size: ${params.path}`, {}, true);
          const mimeType = imageMimeType(params.path);
          if (!mimeType) return toolResult(`Unsupported image format: ${params.path}`, {}, true);

          const { mediaUrl, mediaCandidates, proxyMediaUrl } = await resolveMediaUrls(cfg, params.path);
          return toolResult(
            `[${cfg.name}] ${params.path} (${bytes} bytes, ${mimeType})\nInline preview shown in the web UI.`,
            {
              node: cfg.name,
              path: params.path,
              bytes,
              mimeType,
              mediaType: "image",
              mediaUrl,
              mediaCandidates,
              proxyMediaUrl,
              label: params.path,
              ...(stat.sha256 ? { sha256: stat.sha256 } : {}),
            },
          );
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_video: {
      name: "node_video",
      label: "Node Video",
      description: "Show a remote video to the USER in the web UI as a blurred preview; click to reveal and play (does not enter the model context). For the model to reference the video, use node_video_model instead.",
      promptSnippet: "Show a remote video to the user in the web UI",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path to a video on the node" }),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        const mimeType = videoMimeType(params.path);
        if (!mimeType) return toolResult(`Unsupported video format: ${params.path}`, {}, true);
        try {
          const stat = await callNode(cfg, "/fs/stat", { path: params.path, hash: false }, 30_000);
          if (!stat.exists || stat.type !== "file") return toolResult(`Remote video is not a file: ${params.path}`, {}, true);
          const bytes = Number(stat.size);
          if (!Number.isSafeInteger(bytes) || bytes <= 0) return toolResult(`Remote video has invalid size: ${params.path}`, {}, true);

          const { mediaUrl, mediaCandidates, proxyMediaUrl } = await resolveMediaUrls(cfg, params.path);
          return toolResult(
            `[${cfg.name}] ${params.path} (${bytes} bytes, ${mimeType})\nClick the blurred preview in the web UI to reveal and play.`,
            {
              node: cfg.name,
              path: params.path,
              bytes,
              mimeType,
              mediaType: "video",
              mediaUrl,
              mediaCandidates,
              proxyMediaUrl,
              label: params.path,
              ...(stat.sha256 ? { sha256: stat.sha256 } : {}),
            },
          );
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_image_model: {
      name: "node_image_model",
      label: "Node Image (Model)",
      description: "Read an image from a remote node and return it as a visual attachment for the MODEL (enters the model context). To show the image to the user instead, use node_image.",
      promptSnippet: "View an image on a remote node machine (model context)",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path to an image on the node" }),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        try {
          const image = await loadRemoteImage(cfg, params.path);
          const header = `[${cfg.name}] ${params.path} (${image.bytes} bytes, ${image.mimeType})`;
          return imageToolResult(header, image, { node: cfg.name, path: params.path, bytes: image.bytes, encoding: "image", mimeType: image.mimeType, ...(image.sha256 ? { sha256: image.sha256 } : {}) });
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
    node_video_model: {
      name: "node_video_model",
      label: "Node Video (Model)",
      description: "Reference a remote video for the MODEL (metadata only: path, size, mimeType). Models currently cannot receive video input, so no media payload is returned; use node_video to show the video to the user.",
      promptSnippet: "Reference a remote video for the model (metadata only)",
      parameters: Type.Object({
        node: Type.String({ description: "Target node name (call node_status to list configured nodes)." }),
        path: Type.String({ description: "Absolute path to a video on the node" }),
      }),
      async execute(_toolCallId, params: any, _signal, _onUpdate, _ctx) {
        const cfg = getNode(params.node);
        if (!cfg) return toolResult(`Unknown node "${params.node}". Configured nodes: ${nodeNames()}`, {}, true);
        const mimeType = videoMimeType(params.path);
        if (!mimeType) return toolResult(`Unsupported video format: ${params.path}`, {}, true);
        try {
          const stat = await callNode(cfg, "/fs/stat", { path: params.path, hash: false }, 30_000);
          if (!stat.exists || stat.type !== "file") return toolResult(`Remote video is not a file: ${params.path}`, {}, true);
          const bytes = Number(stat.size);
          if (!Number.isSafeInteger(bytes) || bytes <= 0) return toolResult(`Remote video has invalid size: ${params.path}`, {}, true);
          return toolResult(
            `[${cfg.name}] ${params.path} (${bytes} bytes, ${mimeType})\nVideo input is not yet supported by models; metadata only.`,
            {
              node: cfg.name,
              path: params.path,
              bytes,
              mimeType,
              encoding: "video",
              ...(stat.sha256 ? { sha256: stat.sha256 } : {}),
            },
          );
        } catch (e) {
          return toolErrorResult(e);
        }
      },
    } satisfies HecatosToolDefinition,
  };
}

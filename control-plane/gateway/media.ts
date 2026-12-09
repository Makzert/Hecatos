import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { requireTransferCapabilities } from "./capabilities.ts";
import type { CommandLanes } from "./command-lanes.ts";
import { callNode, type NodeConfig } from "./node-client.ts";
import { downloadTransferToLocal } from "./transfer.ts";

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const VIDEO_MIME_BY_EXTENSION: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".ogv": "video/ogg",
};
export function imageMimeType(path: string, data?: Buffer): string | undefined {
  const byExtension = IMAGE_MIME_BY_EXTENSION[extname(path).toLowerCase()];
  if (byExtension) return byExtension;
  if (!data) return undefined;
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (data.subarray(0, 6).toString("ascii").startsWith("GIF")) return "image/gif";
  return undefined;
}

export function isWholeFileImageRead(params: Record<string, any>): boolean {
  return (
    params.resultRef === undefined &&
    typeof params.path === "string" &&
    imageMimeType(params.path) !== undefined &&
    params.offset === undefined &&
    params.limit === undefined &&
    params.startLine === undefined &&
    params.endLine === undefined &&
    params.tailLines === undefined &&
    params.grep === undefined &&
    params.text === undefined &&
    params.sourceEncoding === undefined
  );
}

export async function loadRemoteImage(cfg: NodeConfig, remotePath: string, cachedHealth?: any): Promise<{ data: string; mimeType: string; bytes: number; sha256?: string }> {
  await requireTransferCapabilities(cfg, cachedHealth);
  const stat = await callNode(cfg, "/fs/stat", { path: remotePath, hash: true }, 30_000);
  if (!stat.exists || stat.type !== "file") throw new Error(`remote image is not a file: ${remotePath}`);
  const totalBytes = Number(stat.size);
  if (!Number.isInteger(totalBytes) || totalBytes <= 0) throw new Error(`remote image has invalid size: ${remotePath}`);
  if (totalBytes > MAX_IMAGE_BYTES) throw new Error(`remote image is too large (${totalBytes} bytes; limit ${MAX_IMAGE_BYTES})`);

  const suffix = extname(remotePath).toLowerCase() || ".img";
  const localPath = join(tmpdir(), `pi-node-image-${Date.now()}-${randomBytes(6).toString("hex")}${suffix}`);
  try {
    await downloadTransferToLocal(cfg, remotePath, localPath, undefined);
    const buffer = await fsp.readFile(localPath);
    const mimeType = imageMimeType(remotePath, buffer);
    if (!mimeType) throw new Error(`unsupported image format: ${remotePath}`);
    return { data: buffer.toString("base64"), mimeType, bytes: buffer.length, sha256: stat.sha256 };
  } finally {
    await fsp.rm(localPath, { force: true }).catch(() => undefined);
  }
}

export function imageToolResult(header: string, image: { data: string; mimeType: string }, details: Record<string, unknown> = {}) {
  // Pi's ToolResult image blocks use its provider-neutral ImageContent shape.
  // Do not return the Anthropic API shape (`source.data`): the session history,
  // renderer, and provider adapters read `block.data` and `block.mimeType`.
  return {
    content: [
      { type: "text" as const, text: header },
      { type: "image" as const, data: image.data, mimeType: image.mimeType },
    ],
    details,
  };
}

export function videoMimeType(path: string): string | undefined {
  return VIDEO_MIME_BY_EXTENSION[extname(path).toLowerCase()];
}

export function createMedia(_commands: CommandLanes) {
  async function resolveMediaUrls(cfg: NodeConfig, remotePath: string): Promise<{ mediaUrl: string; mediaCandidates: string[]; proxyMediaUrl: string }> {
    let proxyMediaUrl = `/api/node-media?node=${encodeURIComponent(cfg.name)}&path=${encodeURIComponent(remotePath)}`;
    const mediaCandidates: string[] = [];
    try {
      const ticketResult = await callNode(cfg, "/media/ticket", { path: remotePath }, 30_000);
      const ticket = typeof ticketResult.ticket === "string" ? ticketResult.ticket : "";
      const addresses = Array.isArray(ticketResult.addresses) ? ticketResult.addresses : [];
      if (ticket) {
        for (const address of addresses) {
          if (typeof address !== "string" || !/^https?:\/\//i.test(address)) continue;
          const directUrl = `${address.replace(/\/+$/, "")}/media?ticket=${encodeURIComponent(ticket)}`;
          if (!mediaCandidates.includes(directUrl)) mediaCandidates.push(directUrl);
        }
      }
    } catch {
      // Older node-agents do not support direct media yet; use the proxy.
    }
    if (!mediaCandidates.includes(proxyMediaUrl)) mediaCandidates.push(proxyMediaUrl);
    return { mediaUrl: mediaCandidates[0], mediaCandidates, proxyMediaUrl };
  }
  return { resolveMediaUrls };
}

export type MediaService = ReturnType<typeof createMedia>;

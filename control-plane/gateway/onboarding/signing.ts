import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NodesConfig } from "../nodes-config.ts";

const nodeAssetUrlTtlMs = 5 * 60_000;

export function constantTimeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function nodeAssetSignature(token: string, node: string, binary: string, exp: string): string {
  return createHmac("sha256", token).update(nodeAssetMessage(node, binary, exp)).digest("hex");
}

export function verifyNodeAsset(cfg: NodesConfig, nodeName: string, binary: string, exp: string, signature: string): boolean {
  if (!nodeName || !binary || !exp || !signature) return false;
  const expiresAt = Number(exp);
  const now = Date.now();
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(now / 1000) || expiresAt > Math.floor((now + nodeAssetUrlTtlMs) / 1000)) return false;
  const node = cfg.nodes.find((candidate) => candidate.name === nodeName);
  if (!node) return false;
  return constantTimeEqual(signature, nodeAssetSignature(node.token, nodeName, binary, exp));
}
function nodeAssetMessage(node: string, binary: string, exp: string): string {
  return `node-update\n${node}\n${binary}\n${exp}`;
}

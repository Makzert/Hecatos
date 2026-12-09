import { getCachedNodeHealth, type NodeConfig } from "./node-client.ts";

export async function getNodeHealth(cfg: NodeConfig, cachedHealth?: any): Promise<any> {
  if (cachedHealth && typeof cachedHealth === "object") return cachedHealth;
  return getCachedNodeHealth(cfg);
}

export async function requireNodeCapability(cfg: NodeConfig, capability: string, cachedHealth?: any): Promise<any> {
  const health = await getNodeHealth(cfg, cachedHealth);
  if (!Array.isArray(health.capabilities) || !health.capabilities.includes(capability)) {
    const ver = health?.version ? ` (v${health.version})` : "";
    throw new Error(`node "${cfg.name}"${ver} does not support ${capability}; update the node-agent first with node_update({ node: "${cfg.name}" })`);
  }
  return health;
}

export async function requireFileMetadataCapabilities(cfg: NodeConfig, cachedHealth?: any): Promise<any> {
  const health = await getNodeHealth(cfg, cachedHealth);
  const required = ["acl-preserve-v1", health.os === "windows" ? "ads-preserve-v1" : "xattr-preserve-v1"];
  const capabilities = Array.isArray(health.capabilities) ? health.capabilities : [];
  const missing = required.filter((capability) => !capabilities.includes(capability));
  if (missing.length) {
    throw new Error(`node "${cfg.name}" is missing ${missing.join(", ")}; update the node-agent first`);
  }
  return health;
}

export const TRANSFER_REQUIRED_BASE_CAPABILITIES = [
  "command-journal-v1",
  "acl-preserve-v1",
  "fs-stat-hash-v1",
  "transfer-v2",
  "transfer-random-read-v1",
  "transfer-random-write-v1",
  "transfer-resume-v1",
  "transfer-expiry-v1",
] as const;

export async function requireTransferCapabilities(cfg: NodeConfig, cachedHealth?: any): Promise<any> {
  const health = await getNodeHealth(cfg, cachedHealth);
  const required = [
    ...TRANSFER_REQUIRED_BASE_CAPABILITIES,
    health.os === "windows" ? "ads-preserve-v1" : "xattr-preserve-v1",
  ];
  const capabilities = Array.isArray(health.capabilities) ? health.capabilities : [];
  const missing = required.filter((capability) => !capabilities.includes(capability));
  if (missing.length) {
    throw new Error(`node "${cfg.name}" is missing ${missing.join(", ")}; update the node-agent first`);
  }
  return health;
}

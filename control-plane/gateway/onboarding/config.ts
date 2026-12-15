import { chmodSync, existsSync, renameSync, statSync, unlinkSync, writeFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { configCandidates, normalizeConfigPath, type NodesConfig } from "../nodes-config.ts";
import {
  acquireOsLock,
  NODES_CONFIG_LOCK_SCOPE,
  osLockDescriptor,
} from "../os-lock.ts";

export const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;

export interface BootstrapConfig {
  port?: number;
  agentDir?: string;
  invites?: string[];
  inviteExpiries?: Record<string, number>;
  autoStart?: boolean;
  welcomeFile?: string;
  registryURL?: string; registryCertPem?: string; registryServerName?: string;
  tlsCertFile?: string;
  tlsKeyFile?: string;
  allowInsecureHttp?: boolean;
}

export function getBootstrapConfig(cfg: NodesConfig): BootstrapConfig {
  return (cfg as any).bootstrap ?? {};
}

/**
 * Legacy invites without an entry in `inviteExpiries` remain valid so
 * hand-authored configs keep working; explicit entries expire at or before `now`.
 */
export function isInviteExpired(b: BootstrapConfig | undefined, code: string, now = Date.now()): boolean {
  const expiries = b?.inviteExpiries;
  if (!expiries || typeof expiries !== "object" || !Object.prototype.hasOwnProperty.call(expiries, code)) {
    return false;
  }
  const exp = expiries[code];
  if (exp === undefined) return false;
  return typeof exp !== "number" || !Number.isFinite(exp) || exp <= now;
}

export function activeInvites(b: BootstrapConfig | undefined, now = Date.now()): string[] {
  const invites = Array.isArray(b?.invites) ? b.invites : [];
  return invites.filter((code) => typeof code === "string" && code.length > 0 && !isInviteExpired(b, code, now));
}

export function pruneExpiredInvites(b: BootstrapConfig, now = Date.now()): string[] {
  const remaining = activeInvites(b, now);
  b.invites = remaining;
  if (b.inviteExpiries && typeof b.inviteExpiries === "object") {
    const activeSet = new Set(remaining);
    const nextExpiries: Record<string, number> = {};
    for (const [code, exp] of Object.entries(b.inviteExpiries)) {
      if (activeSet.has(code) && typeof exp === "number" && Number.isFinite(exp) && exp > now) {
        nextExpiries[code] = exp;
      }
    }
    if (Object.keys(nextExpiries).length > 0) {
      b.inviteExpiries = nextExpiries;
    } else {
      delete b.inviteExpiries;
    }
  }
  return remaining;
}

export const BUNDLED_NODE_AGENT_DIR = resolve(import.meta.dirname, "../../../node-agent");

export type BootstrapAgentDirSource = "hecatos_env" | "config" | "pi_env" | "bundled" | "default";

export interface ResolvedBootstrapAgentDir {
  dir: string;
  source: BootstrapAgentDirSource;
}

export const normalizeAgentDirPath = normalizeConfigPath;

export function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveBootstrapAgentDir(cfg: NodesConfig): ResolvedBootstrapAgentDir {
  const hecatosEnv = normalizeAgentDirPath(process.env.HECATOS_NODE_AGENT_DIR);
  if (hecatosEnv) return { dir: hecatosEnv, source: "hecatos_env" };
  const b = getBootstrapConfig(cfg);
  const configured = normalizeAgentDirPath(b.agentDir);
  if (configured) return { dir: configured, source: "config" };
  const piEnv = normalizeAgentDirPath(process.env.PI_NODE_AGENT_DIR);
  if (piEnv) return { dir: piEnv, source: "pi_env" };
  if (isExistingDirectory(BUNDLED_NODE_AGENT_DIR)) {
    return { dir: BUNDLED_NODE_AGENT_DIR, source: "bundled" };
  }
  return { dir: join(homedir(), "node-agent"), source: "default" };
}

export function bootstrapAgentDir(cfg: NodesConfig): string {
  return resolveBootstrapAgentDir(cfg).dir;
}

export function configFilePath(): string {
  const hecatosEnv = normalizeConfigPath(process.env.HECATOS_NODES_CONFIG);
  if (hecatosEnv) return hecatosEnv;
  const piEnv = normalizeConfigPath(process.env.PI_NODES_CONFIG);
  if (piEnv) return piEnv;
  for (const f of configCandidates()) if (existsSync(f)) return f;
  return join(homedir(), ".pi", "agent", "nodes.json");
}

export function nodesConfigLockDescriptor(canonicalFile: string, platform = process.platform): string {
  return osLockDescriptor(NODES_CONFIG_LOCK_SCOPE, canonicalFile, platform);
}

export type NodesConfigMutator = (mutate: (cfg: NodesConfig) => void) => Promise<void>;

export class NodesRegistryReadOnlyError extends Error {
  constructor(message = "nodes registry is managed by Raft leader; local nodes.json write is forbidden") {
    super(message);
    this.name = "NodesRegistryReadOnlyError";
  }
}

let activeNodesConfigMutator: NodesConfigMutator | undefined;
const clusterManagedOwners = new Set<symbol>();

export function enterClusterManagedNodesMode(owner: symbol): void {
  clusterManagedOwners.add(owner);
}

export function leaveClusterManagedNodesMode(owner: symbol): void {
  clusterManagedOwners.delete(owner);
}

export function setNodesConfigMutator(mutator: NodesConfigMutator | undefined): void {
  activeNodesConfigMutator = mutator;
}

export function getNodesConfigMutator(): NodesConfigMutator | undefined {
  return activeNodesConfigMutator;
}

// Shared with gateway-bootstrap: uses zero-TCP-port platform-native OS locks
// (Linux abstract Unix socket, Windows first-instance named pipe, macOS atomic
// link(2) + Unix socket liveness probe). Never deletes a legacy <file>.lock.
// When ManagedBrainHost mounts a Raft-backed mutator, mutations commit to Raft instead.
// When cluster-managed mode is active without a mounted Raft leader mutator (follower or
// demoting leader), fail closed with NodesRegistryReadOnlyError instead of split-braining local nodes.json.
export async function mutateConfig(mutate: (cfg: NodesConfig) => void): Promise<void> {
  if (activeNodesConfigMutator) {
    await activeNodesConfigMutator(mutate);
    return;
  }
  if (clusterManagedOwners.size > 0) {
    throw new NodesRegistryReadOnlyError();
  }
  const selected = resolve(configFilePath()!);
  mkdirSync(dirname(selected), { recursive: true });
  const file = existsSync(selected)
    ? realpathSync(selected)
    : join(realpathSync(dirname(selected)), basename(selected));
  const lease = await acquireOsLock({
    scope: NODES_CONFIG_LOCK_SCOPE,
    canonicalTarget: file,
    lockBase: file,
    timeoutMs: 5000,
    pollIntervalMs: 25,
    legacyMarkerPath: file + ".lock",
    busyMessage:
      "nodes config locked; stop legacy mkdir-lock writers before upgrading; legacy lock files are never removed automatically",
  });
  const tmp = file + ".tmp-" + randomUUID();
  try {
    let cfg: NodesConfig = { nodes: [] };
    try { cfg = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) || (cfg.nodes !== undefined && !Array.isArray(cfg.nodes))) throw new Error("invalid nodes config");
    cfg.nodes ??= [];
    mutate(cfg);
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp); } finally { await lease.release(); }
  }
}

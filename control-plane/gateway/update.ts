import { randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { executionStreamId } from "./command-lanes.ts";
import type { NodeCommandMeta } from "./command-types.ts";
import { callNode, callNodeBootstrapStaging, callNodeSerialized, isDeterministicQueueReject, NodeHttpError, NodeTransportError, type NodeConfig } from "./node-client.ts";
import { loadConfig } from "./nodes-config.ts";
import { bootstrapAgentDir } from "./onboarding/config.ts";
import { uploadLocalFileToNode } from "./transfer.ts";

export async function reconcileStaleUpload(cfg: NodeConfig, sessionId?: string): Promise<void> {
  const normalizedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
  const streamId = executionStreamId(cfg, normalizedSessionId || undefined);
  const head = await callNode(cfg, "/command/head", { streamId });
  const blocked = head.blockedBy;
  if (!blocked) return;
  if (blocked.kind !== "transfer-upload" && blocked.kind !== "upload") {
    throw new Error(`node "${cfg.name}" has an unresolved ${blocked.kind ?? "command"} ${blocked.commandId} (${blocked.status}); refusing automatic reconciliation`);
  }
  if (!["accepted", "running", "unknown"].includes(String(blocked.status))) return;
  const preview = String(blocked.preview ?? "").trim();
  if (preview) {
    const stat = await callNode(cfg, "/fs/stat", { path: preview });
    if (stat.exists) {
      throw new Error(`node "${cfg.name}" still has an upload temp file ${preview}; refusing automatic reconciliation`);
    }
  }
  const updatedAt = Date.parse(String(blocked.updatedAt ?? ""));
  if (Number.isFinite(updatedAt) && Date.now() - updatedAt < 60_000) {
    throw new Error(`node "${cfg.name}" upload ${blocked.commandId} is still fresh; refusing automatic reconciliation`);
  }
  await callNodeBootstrapStaging(cfg, "/command/reconcile", JSON.stringify({
    commandId: blocked.commandId,
    reconcileStatus: "canceled",
    expectedStatus: blocked.status,
    reason: "node-agent upload timed out; upload temp file is absent; reconciled before node-agent update",
  }), 30_000);
}

export function nodeAgentBinaryPath(health: any, agentDir = bootstrapAgentDir(loadConfig())): string {
  const ext = health.os === "windows" ? ".exe" : "";
  return join(agentDir, `node-agent-${health.os}-${health.arch}${ext}`);
}

export function nodeAgentUpdatePath(health: any): string {
  const suffix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  return health.os === "windows"
    ? `C:\\Windows\\Temp\\hecatos-node-agent-${suffix}.exe`
    : `/tmp/hecatos-node-agent-${suffix}`;
}

export async function waitForNodeRestart(cfg: NodeConfig, previousVersion: string, previousUptime: number, timeoutMs = 15_000, expectedSha256?: string, previousInstanceId?: string, signal?: AbortSignal): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      lastError ??= signal.reason instanceof Error ? signal.reason : new Error("aborted while observing restart");
      break;
    }
    try {
      const health = await callNode(cfg, "/health", {}, Math.max(1, Math.min(3000, deadline - Date.now())));
      const restarted = previousInstanceId
        ? typeof health.instanceId === "string" && health.instanceId !== previousInstanceId
        : health.version !== previousVersion || Number(health.uptime) < previousUptime;
      const targetMatches = !expectedSha256 || (health.binarySha256 === expectedSha256 && typeof health.instanceId === "string" && health.instanceId.length > 0);
      if (restarted && targetMatches) return health;
      lastError = new Error(`restart or target binary not confirmed (version ${health.version ?? "unknown"})`);
    } catch (error) { lastError = error; }
    if (signal?.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`update outcome unknown: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export function isDeterministicPreUpdateFailure(error: unknown): boolean {
  if (isDeterministicQueueReject(error)) return true;
  if (error instanceof NodeHttpError && error.status === 409 && error.body?.errorCode === "fencing_token_stale") return true;
  if (error instanceof NodeHttpError && [400, 401, 403, 422, 429].includes(error.status)) return true;
  if (error instanceof NodeTransportError && (error.kind === "tls_error" || (error.kind === "caller_aborted" && !error.dispatched))) return true;
  return false;
}

export const NODE_UPDATE_SIGNATURE_PREFIX = "hecatos-node-agent-update-v3\n";
export const NODE_UPDATE_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[A-Za-z0-9._-]+)?(?:\+[A-Za-z0-9._-]+)?$/;
const MAX_SEMVER_COMPONENT = 2147483647;
const SUPPORTED_UPDATE_OS = new Set(["linux", "darwin", "windows"]);
const SUPPORTED_UPDATE_ARCH = new Set(["amd64", "arm64"]);

export interface NodeUpdateTarget {
  os: string;
  arch: string;
  targetVersion?: string;
  capabilities?: readonly string[];
}

export interface ExplicitNodeUpdateParams {
  signature?: string;
  targetVersion?: string;
  targetBuildSeq?: number;
}

export interface ResolvedNodeUpdateSignature {
  signature: string;
  targetVersion?: string;
  targetBuildSeq?: number;
}

export function isValidUpdateTargetVersion(raw: string): boolean {
  const m = NODE_UPDATE_SEMVER_RE.exec(raw.trim());
  if (!m) return false;
  for (let i = 1; i <= 3; i++) {
    const n = Number(m[i]);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SEMVER_COMPONENT) return false;
  }
  return true;
}

function assertValidTargetVersion(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!isValidUpdateTargetVersion(trimmed)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)} (expected X.Y.Z semver)`);
  }
  return trimmed;
}

function assertValidBuildSeq(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)} (expected positive integer >= 1)`);
  }
  return raw;
}

async function readMatchingSidecarMetadata(
  localPath: string,
  sha256Hex: string,
  targetMeta: NodeUpdateTarget,
  requireSidecar: boolean,
): Promise<{
  targetVersion: string;
  targetBuildSeq: number;
  signature: string;
  sigPath: string;
} | undefined> {
  const sigPath = `${localPath}.sig`;
  let raw: string;
  try {
    const lst = await fsp.lstat(sigPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Update signature sidecar is not a regular file: ${sigPath}`);
    }
    raw = (await fsp.readFile(sigPath, "utf8")).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
  if (!raw) {
    if (requireSidecar) throw new Error(`Empty update signature sidecar file: ${sigPath}`);
    return undefined;
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch (err) {
    if (requireSidecar) {
      throw new Error(`Invalid update signature sidecar JSON in ${sigPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    if (requireSidecar) throw new Error(`Invalid update signature sidecar in ${sigPath}: expected JSON object`);
    return undefined;
  }

  const rec = envelope as Record<string, unknown>;
  if (typeof rec.version !== "string") {
    if (requireSidecar) throw new Error(`Invalid update signature sidecar in ${sigPath}: missing string version`);
    return undefined;
  }
  let targetVersion: string;
  let targetBuildSeq: number;
  try {
    targetVersion = assertValidTargetVersion(rec.version, "sidecar version");
    targetBuildSeq = assertValidBuildSeq(rec.buildSeq, "sidecar buildSeq");
  } catch (err) {
    if (requireSidecar) throw err;
    return undefined;
  }

  if (typeof rec.signature !== "string" || !rec.signature.trim()) {
    if (requireSidecar) throw new Error(`Invalid update signature sidecar in ${sigPath}: missing non-empty signature`);
    return undefined;
  }
  const signature = rec.signature.trim();

  const expectedOs = typeof targetMeta?.os === "string" ? targetMeta.os.trim() : "";
  const expectedArch = typeof targetMeta?.arch === "string" ? targetMeta.arch.trim() : "";
  if (rec.os !== undefined) {
    if (typeof rec.os !== "string" || !SUPPORTED_UPDATE_OS.has(rec.os.trim()) || rec.os.trim() !== expectedOs) {
      if (requireSidecar) {
        throw new Error(`Update signature sidecar os mismatch in ${sigPath}: expected ${expectedOs}, got ${JSON.stringify(rec.os)}`);
      }
      return undefined;
    }
  }
  if (rec.arch !== undefined) {
    if (typeof rec.arch !== "string" || !SUPPORTED_UPDATE_ARCH.has(rec.arch.trim()) || rec.arch.trim() !== expectedArch) {
      if (requireSidecar) {
        throw new Error(`Update signature sidecar arch mismatch in ${sigPath}: expected ${expectedArch}, got ${JSON.stringify(rec.arch)}`);
      }
      return undefined;
    }
  }
  if (rec.sha256 !== undefined) {
    const normalizedExpectedSha = sha256Hex.trim().toLowerCase();
    const sidecarSha = typeof rec.sha256 === "string" ? rec.sha256.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(sidecarSha) || sidecarSha !== normalizedExpectedSha) {
      if (requireSidecar) throw new Error(`Update signature sidecar sha256 mismatch in ${sigPath}`);
      return undefined;
    }
  }
  return { targetVersion, targetBuildSeq, signature, sigPath };
}

export function assertOnlineUpdateSigningDisabled(): void {
  if (process.env.HECATOS_UPDATE_SIGNING_KEY?.trim() || process.env.HECATOS_UPDATE_SIGNING_KEY_FILE?.trim()) {
    throw new Error(
      "Online gateway update signing has been removed for security; unset HECATOS_UPDATE_SIGNING_KEY / HECATOS_UPDATE_SIGNING_KEY_FILE and provide an offline .sig sidecar",
    );
  }
}

export async function resolveNodeUpdateSignature(
  localPath: string,
  sha256Hex: string,
  targetMeta: NodeUpdateTarget,
  explicitParams?: ExplicitNodeUpdateParams,
): Promise<ResolvedNodeUpdateSignature | undefined> {
  assertOnlineUpdateSigningDisabled();
  const caps = Array.isArray(targetMeta.capabilities) ? targetMeta.capabilities : [];
  const wantsV3 = caps.includes("update-signature-v3");

  if (explicitParams?.signature !== undefined) {
    const signature = explicitParams.signature.trim();
    if (!signature) {
      throw new Error("signature cannot be empty when provided");
    }
    let targetVersion = explicitParams.targetVersion !== undefined
      ? assertValidTargetVersion(explicitParams.targetVersion, "targetVersion")
      : undefined;
    let targetBuildSeq = explicitParams.targetBuildSeq !== undefined
      ? assertValidBuildSeq(explicitParams.targetBuildSeq, "targetBuildSeq")
      : undefined;
    if (targetVersion === undefined || targetBuildSeq === undefined) {
      const sidecar = await readMatchingSidecarMetadata(localPath, sha256Hex, targetMeta, false);
      if (sidecar) {
        if (targetVersion !== undefined && targetVersion !== sidecar.targetVersion) {
          throw new Error(`Explicit targetVersion (${targetVersion}) does not match sidecar version (${sidecar.targetVersion})`);
        }
        if (targetBuildSeq !== undefined && targetBuildSeq !== sidecar.targetBuildSeq) {
          throw new Error(`Explicit targetBuildSeq (${targetBuildSeq}) does not match sidecar buildSeq (${sidecar.targetBuildSeq})`);
        }
        if (targetVersion === undefined) targetVersion = sidecar.targetVersion;
        if (targetBuildSeq === undefined) targetBuildSeq = sidecar.targetBuildSeq;
      }
    }
    if (wantsV3 && (targetVersion === undefined || targetBuildSeq === undefined)) {
      throw new Error("Target node enforces update-signature-v3; explicit signature requires targetVersion and targetBuildSeq");
    }
    return {
      signature,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
      ...(targetBuildSeq !== undefined ? { targetBuildSeq } : {}),
    };
  }

  const sidecar = await readMatchingSidecarMetadata(localPath, sha256Hex, targetMeta, true);
  if (!sidecar) {
    if (wantsV3) {
      throw new Error(`Target node requires signed updates (update-signature-v3), but no offline .sig sidecar or explicit signature was found for ${localPath}`);
    }
    return undefined;
  }
  const { targetVersion, targetBuildSeq, signature } = sidecar;

  if (explicitParams?.targetVersion !== undefined) {
    const explicitVer = assertValidTargetVersion(explicitParams.targetVersion, "targetVersion");
    if (explicitVer !== targetVersion) {
      throw new Error(`Explicit targetVersion (${explicitVer}) does not match sidecar version (${targetVersion})`);
    }
  }
  if (explicitParams?.targetBuildSeq !== undefined) {
    const explicitSeq = assertValidBuildSeq(explicitParams.targetBuildSeq, "targetBuildSeq");
    if (explicitSeq !== targetBuildSeq) {
      throw new Error(`Explicit targetBuildSeq (${explicitSeq}) does not match sidecar buildSeq (${targetBuildSeq})`);
    }
  }

  return { signature, targetVersion, targetBuildSeq };
}

// Once /update was attempted, a lost response is observed, never resubmitted.
// Upload journal success is not used as evidence that the update succeeded.
export async function requestAndObserveUpdate(
  cfg: NodeConfig,
  remotePath: string,
  sha256: string,
  before: any,
  timeoutMs = 15_000,
  options?: {
    queueWaitMs?: number;
    signal?: AbortSignal;
    signature?: string;
    targetVersion?: string;
    targetBuildSeq?: number;
    allowLegacyBootstrapUpdate?: boolean;
  },
): Promise<any> {
  let requestError: unknown;
  let queuedMs: number | undefined;
  const queueWaitMs = options?.queueWaitMs;
  const signature = options?.signature;
  const targetVersion = options?.targetVersion !== undefined ? options.targetVersion.trim() : undefined;
  const targetBuildSeq = options?.targetBuildSeq;
  const httpTimeoutMs = Math.max(45_000, (queueWaitMs ?? 0) + 20_000);
  const serializedUpdateBody = JSON.stringify({
    path: remotePath,
    sha256,
    ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
    ...(signature !== undefined ? { signature } : {}),
    ...(targetVersion !== undefined ? { targetVersion } : {}),
    ...(targetBuildSeq !== undefined ? { targetBuildSeq } : {}),
  });
  try {
    const res = await callNodeSerialized(
      cfg,
      "/update",
      serializedUpdateBody,
      httpTimeoutMs,
      options?.allowLegacyBootstrapUpdate ? { allowLegacyBootstrapUpdate: true } : undefined,
    );
    if (typeof res?.queuedMs === "number" && res.queuedMs > 0) queuedMs = res.queuedMs;
  } catch (error) {
    if ((error as { code?: unknown })?.code === "NODE_OUTCOME_UNKNOWN" || isDeterministicPreUpdateFailure(error)) {
      throw error;
    }
    requestError = error;
  }
  try {
    const after = await waitForNodeRestart(cfg, String(before.version ?? ""), Number(before.uptime ?? 0), timeoutMs, sha256, before.instanceId, options?.signal);
    return queuedMs ? { ...after, queuedMs } : after;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}${requestError ? `; update request: ${requestError instanceof Error ? requestError.message : String(requestError)}` : ""}`);
  }
}

export async function uploadNodeAgent(
  cfg: NodeConfig,
  localPath: string,
  remotePath: string,
  totalBytes: number,
  sha256: string,
  onUpdate: ((update: any) => void) | undefined,
  meta: NodeCommandMeta | undefined,
  options?: { queueWaitMs?: number; bootstrapStaging?: boolean },
): Promise<{ path: string; bytes: number; queuedMs?: number }> {
  return uploadLocalFileToNode(cfg, localPath, remotePath, totalBytes, sha256, onUpdate, meta, options);
}

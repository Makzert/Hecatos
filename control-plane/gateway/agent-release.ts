import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { cachedSha256File } from "./local-files.ts";
import type { NodesConfig } from "./nodes-config.ts";
import {
  BUNDLED_NODE_AGENT_DIR,
  resolveBootstrapAgentDir,
  type BootstrapAgentDirSource,
} from "./onboarding/config.ts";
import { isValidUpdateTargetVersion } from "./update.ts";

/**
 * Cross-platform node-agent capabilities expected by the current control plane.
 * The 6 foundational v1 capabilities are intentionally listed first in order so
 * missing-capability diagnostics preserve backward-compatible ordering.
 * Platform/config-conditional capabilities (pwsh-v1, xattr-preserve-v1,
 * ads-preserve-v1, update-signature-v3) are intentionally excluded.
 */
export const CURRENT_NODE_CAPABILITIES = [
  "bg-io-v1",
  "text-encoding-v1",
  "persistent-results-v1",
  "mutation-queue-v1",
  "exec-argv-v1",
  "journal-epoch-v1",
  "atomic-write-v1",
  "write-conflict-v1",
  "read-hash-v1",
  "acl-preserve-v1",
  "fs-stat-hash-v1",
  "transfer-v2",
  "transfer-random-read-v1",
  "transfer-random-write-v1",
  "transfer-resume-v1",
  "transfer-expiry-v1",
  "media-ticket-v1",
  "media-stream-v1",
  "idempotency-class-v1",
  "job-cancel-v1",
  "update-observation-v1",
  "exec-session-stdin-v1",
  "read-lines-grep-v1",
  "read-completeness-v1",
  "grep-pagination-v1",
  "fencing-token-v1",
  "command-journal-v1",
  "result-grep-v1",
] as const;

export const SUPPORTED_AGENT_PLATFORMS = [
  { key: "linux/amd64", os: "linux", arch: "amd64", file: "node-agent-linux-amd64" },
  { key: "linux/arm64", os: "linux", arch: "arm64", file: "node-agent-linux-arm64" },
  { key: "darwin/amd64", os: "darwin", arch: "amd64", file: "node-agent-darwin-amd64" },
  { key: "darwin/arm64", os: "darwin", arch: "arm64", file: "node-agent-darwin-arm64" },
  { key: "windows/amd64", os: "windows", arch: "amd64", file: "node-agent-windows-amd64.exe" },
  { key: "windows/arm64", os: "windows", arch: "arm64", file: "node-agent-windows-arm64.exe" },
] as const;

export type AgentPlatformKey = (typeof SUPPORTED_AGENT_PLATFORMS)[number]["key"];

const PLATFORM_MAP = new Map<string, (typeof SUPPORTED_AGENT_PLATFORMS)[number]>(
  SUPPORTED_AGENT_PLATFORMS.map((p) => [p.key, p]),
);

const BASE_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SEMVER_TRIPLET_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[A-Za-z0-9._-]+)?(?:\+[A-Za-z0-9._-]+)?$/;
const MAX_SEMVER_COMPONENT = 2147483647;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SIDECAR_BYTES = 16 * 1024;
const MAX_VERSION_FILE_BYTES = 256;

export interface SemverTriplet {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemverTriplet(raw: unknown): SemverTriplet | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const m = SEMVER_TRIPLET_RE.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) || major < 0 || major > MAX_SEMVER_COMPONENT ||
    !Number.isSafeInteger(minor) || minor < 0 || minor > MAX_SEMVER_COMPONENT ||
    !Number.isSafeInteger(patch) || patch < 0 || patch > MAX_SEMVER_COMPONENT
  ) {
    return null;
  }
  return { major, minor, patch };
}

function parsePositiveSafeInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 ? raw : undefined;
}

/**
 * Compare a node's (version, buildSeq) against a target (version, buildSeq).
 * Semver triplets are compared first; when equal, buildSeq is compared ONLY
 * when both are positive safe integers (>= 1), otherwise returns null.
 */
export function compareNodeVsTarget(
  nodeVersion: unknown,
  nodeBuildSeq: unknown,
  targetVersion: unknown,
  targetBuildSeq: unknown,
): -1 | 0 | 1 | null {
  const a = parseSemverTriplet(nodeVersion);
  const b = parseSemverTriplet(targetVersion);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const aSeq = parsePositiveSafeInt(nodeBuildSeq);
  const bSeq = parsePositiveSafeInt(targetBuildSeq);
  if (aSeq === undefined || bSeq === undefined) return null;
  if (aSeq === bSeq) return 0;
  return aSeq < bSeq ? -1 : 1;
}

export type ManifestStatus = "valid" | "missing" | "invalid" | "stale";

export interface ParsedManifestArtifact {
  file: string;
  sha256: string;
  size: number;
  sigFile?: string;
}

export interface ParsedReleaseManifest {
  schemaVersion: 1;
  version: string;
  baseVersion?: string;
  buildSeq: number;
  gitCommit?: string;
  gitDirty?: boolean;
  builtAt?: string;
  signed?: boolean;
  artifacts: Partial<Record<AgentPlatformKey, ParsedManifestArtifact>>;
}

export interface ControllerArtifactStatus {
  file: string;
  exists: boolean;
  sha256?: string;
  size?: number;
  mtimeNs?: bigint;
  manifestSha256?: string;
  manifestMatchesDisk: boolean;
  localBuildStale: boolean;
  signed: boolean;
}

export interface ControllerAgentRelease {
  agentDir: string;
  agentDirSource: BootstrapAgentDirSource;
  allowLocalResources: boolean;
  manifestStatus: ManifestStatus;
  manifestError?: string;
  manifest?: ParsedReleaseManifest;
  sourceVersion?: string;
  localBuildStale: boolean;
  artifacts: Record<AgentPlatformKey, ControllerArtifactStatus>;
}

export interface SerializedControllerRelease {
  agentDir?: string;
  agentDirSource: BootstrapAgentDirSource;
  allowLocalResources: boolean;
  manifestStatus: ManifestStatus;
  manifestError?: string;
  version?: string;
  baseVersion?: string;
  buildSeq?: number;
  gitCommit?: string;
  gitDirty?: boolean;
  builtAt?: string;
  signed?: boolean;
  sourceVersion?: string;
  localBuildStale: boolean;
  artifacts: Record<
    AgentPlatformKey,
    {
      file: string;
      exists: boolean;
      sha256?: string;
      size?: number;
      manifestMatchesDisk: boolean;
      localBuildStale: boolean;
      signed: boolean;
    }
  >;
}

export type NodeUpdateState =
  | "up_to_date"
  | "outdated"
  | "rebuild_required"
  | "ahead_of_controller"
  | "no_local_binary"
  | "unknown";

export type UpgradeBlockedReason =
  | "local_resources_disabled"
  | "node_allowlist_mode"
  | "missing_update_signature";

export interface NodeVersionAssessment {
  state: NodeUpdateState;
  nodeVersion: string;
  nodeBuildSeq?: number;
  nodeSha256?: string;
  targetVersion?: string;
  targetBuildSeq?: number;
  targetSha256?: string;
  missingCapabilities: string[];
  localBuildStale: boolean;
  canUpgrade: boolean;
  upgradeBlockedReason?: UpgradeBlockedReason;
  unsupportedPlatform?: boolean;
  reason: string;
}

type NoFollowReadResult =
  | { status: "ok"; text: string }
  | { status: "missing" }
  | { status: "error"; error: string };

function sanitizeFsReadError(err: any): string {
  const code = typeof err?.code === "string" && err.code.trim() ? err.code.trim() : "";
  return code ? `cannot read file (${code})` : "cannot read file";
}

async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<NoFollowReadResult> {
  const hasNoFollow = typeof fsConstants.O_NOFOLLOW === "number" && fsConstants.O_NOFOLLOW !== 0;
  try {
    const ls = await fsp.lstat(filePath);
    if (ls.isSymbolicLink()) return { status: "error", error: "symlink is not permitted" };
    if (!ls.isFile()) return { status: "error", error: "not a regular file" };
    if (ls.size > maxBytes) return { status: "error", error: `exceeds ${maxBytes} byte limit` };
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { status: "missing" };
    return { status: "error", error: sanitizeFsReadError(err) };
  }

  let fh: fsp.FileHandle | undefined;
  try {
    const flags = fsConstants.O_RDONLY | (hasNoFollow ? fsConstants.O_NOFOLLOW : 0);
    fh = await fsp.open(filePath, flags);
    const st = (await fh.stat({ bigint: true })) as any;
    if (!st.isFile()) return { status: "error", error: "not a regular file" };
    if (!hasNoFollow) {
      const ls = (await fsp.lstat(filePath, { bigint: true })) as any;
      if (!ls.isFile() || ls.dev !== st.dev || ls.ino !== st.ino) {
        return { status: "error", error: "symlink is not permitted" };
      }
    }
    const size = Number(st.size);
    if (!Number.isSafeInteger(size) || size > maxBytes) return { status: "error", error: `exceeds ${maxBytes} byte limit` };
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, offset, size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { status: "ok", text: buf.subarray(0, offset).toString("utf8") };
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { status: "missing" };
    if (err?.code === "ELOOP") return { status: "error", error: "symlink is not permitted" };
    return { status: "error", error: sanitizeFsReadError(err) };
  } finally {
    await fh?.close().catch(() => {});
  }
}

function parseReleaseManifestJson(rawText: string): { manifest?: ParsedReleaseManifest; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "manifest root must be a JSON object" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schemaVersion !== 1) {
    return { error: `unsupported schemaVersion: ${JSON.stringify(rec.schemaVersion)}` };
  }
  if (typeof rec.version !== "string" || !isValidUpdateTargetVersion(rec.version)) {
    return { error: `invalid manifest version: ${JSON.stringify(rec.version)}` };
  }
  const version = rec.version.trim();
  const buildSeq = parsePositiveSafeInt(rec.buildSeq);
  if (buildSeq === undefined) {
    return { error: `invalid manifest buildSeq: ${JSON.stringify(rec.buildSeq)}` };
  }

  let baseVersion: string | undefined;
  if (rec.baseVersion !== undefined) {
    if (typeof rec.baseVersion !== "string" || !BASE_SEMVER_RE.test(rec.baseVersion.trim()) || !parseSemverTriplet(rec.baseVersion.trim())) {
      return { error: `invalid manifest baseVersion: ${JSON.stringify(rec.baseVersion)}` };
    }
    baseVersion = rec.baseVersion.trim();
  }
  if (rec.gitCommit !== undefined && typeof rec.gitCommit !== "string") {
    return { error: "manifest gitCommit must be a string" };
  }
  if (rec.gitDirty !== undefined && typeof rec.gitDirty !== "boolean") {
    return { error: "manifest gitDirty must be a boolean" };
  }
  if (rec.builtAt !== undefined && typeof rec.builtAt !== "string") {
    return { error: "manifest builtAt must be a string" };
  }
  if (rec.signed !== undefined && typeof rec.signed !== "boolean") {
    return { error: "manifest signed must be a boolean" };
  }
  if (!rec.artifacts || typeof rec.artifacts !== "object" || Array.isArray(rec.artifacts)) {
    return { error: "manifest artifacts must be a JSON object" };
  }
  const rawArtifacts = rec.artifacts as Record<string, unknown>;
  const keys = Object.keys(rawArtifacts);
  if (keys.length === 0) {
    return { error: "manifest artifacts must contain at least one platform entry" };
  }

  const artifacts: Partial<Record<AgentPlatformKey, ParsedManifestArtifact>> = {};
  for (const key of keys) {
    const plat = PLATFORM_MAP.get(key);
    if (!plat) {
      return { error: `unknown artifact platform key: ${JSON.stringify(key)}` };
    }
    const entry = rawArtifacts[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: `artifact ${key} must be a JSON object` };
    }
    const art = entry as Record<string, unknown>;
    if (art.file !== plat.file) {
      return { error: `artifact ${key} file must be ${plat.file}, got ${JSON.stringify(art.file)}` };
    }
    if (typeof art.sha256 !== "string" || !HEX64_RE.test(art.sha256.trim())) {
      return { error: `artifact ${key} has invalid sha256` };
    }
    const size = parsePositiveSafeInt(art.size);
    if (size === undefined) {
      return { error: `artifact ${key} has invalid size` };
    }
    let sigFile: string | undefined;
    if (art.sigFile !== undefined) {
      const expectedSig = `${plat.file}.sig`;
      if (art.sigFile !== expectedSig) {
        return { error: `artifact ${key} sigFile must be ${expectedSig}, got ${JSON.stringify(art.sigFile)}` };
      }
      sigFile = expectedSig;
    }
    artifacts[plat.key] = {
      file: plat.file,
      sha256: art.sha256.trim().toLowerCase(),
      size,
      ...(sigFile ? { sigFile } : {}),
    };
  }

  return {
    manifest: {
      schemaVersion: 1,
      version,
      ...(baseVersion ? { baseVersion } : {}),
      buildSeq,
      ...(typeof rec.gitCommit === "string" ? { gitCommit: rec.gitCommit } : {}),
      ...(typeof rec.gitDirty === "boolean" ? { gitDirty: rec.gitDirty } : {}),
      ...(typeof rec.builtAt === "string" ? { builtAt: rec.builtAt } : {}),
      ...(typeof rec.signed === "boolean" ? { signed: rec.signed } : {}),
      artifacts,
    },
  };
}

async function hasValidUpdateSidecar(
  binaryPath: string,
  diskSha256: string,
  osName: string,
  archName: string,
): Promise<boolean> {
  const res = await readRegularFileNoFollow(`${binaryPath}.sig`, MAX_SIDECAR_BYTES);
  if (res.status !== "ok") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.signature !== "string" || !rec.signature.trim()) return false;
  if (typeof rec.version !== "string" || !isValidUpdateTargetVersion(rec.version)) return false;
  if (parsePositiveSafeInt(rec.buildSeq) === undefined) return false;
  if (rec.os !== undefined && (typeof rec.os !== "string" || rec.os.trim() !== osName)) return false;
  if (rec.arch !== undefined && (typeof rec.arch !== "string" || rec.arch.trim() !== archName)) return false;
  if (rec.sha256 !== undefined) {
    if (typeof rec.sha256 !== "string" || !HEX64_RE.test(rec.sha256.trim())) return false;
    if (rec.sha256.trim().toLowerCase() !== diskSha256) return false;
  }
  return true;
}

async function findSourceNewestMtimeNs(agentDir: string): Promise<bigint | undefined> {
  try {
    const goMod = await fsp.lstat(join(agentDir, "go.mod"), { bigint: true });
    if (!goMod.isFile()) return undefined;
    let newest = goMod.mtimeNs;
    const entries = await fsp.readdir(agentDir);
    await Promise.all(
      entries.map(async (name) => {
        const relevant =
          name === "VERSION" ||
          name === "go.sum" ||
          (name.endsWith(".go") && !name.endsWith("_test.go"));
        if (!relevant) return;
        try {
          const st = await fsp.lstat(join(agentDir, name), { bigint: true });
          if (st.isFile() && st.mtimeNs > newest) {
            newest = st.mtimeNs;
          }
        } catch {
          // Ignore transient or unreadable entries.
        }
      }),
    );
    return newest;
  } catch {
    return undefined;
  }
}

async function readSourceVersion(agentDir: string): Promise<string | undefined> {
  for (const dir of [agentDir, BUNDLED_NODE_AGENT_DIR]) {
    const res = await readRegularFileNoFollow(join(dir, "VERSION"), MAX_VERSION_FILE_BYTES);
    if (res.status === "ok") {
      const trimmed = res.text.trim();
      if (BASE_SEMVER_RE.test(trimmed) && parseSemverTriplet(trimmed)) {
        return trimmed;
      }
    }
  }
  return undefined;
}

export async function inspectControllerAgentRelease(
  cfgSnapshot: NodesConfig,
  options?: { allowLocalResources?: boolean },
): Promise<ControllerAgentRelease> {
  const resolved = resolveBootstrapAgentDir(cfgSnapshot);
  const allowLocalResources = options?.allowLocalResources !== false;

  const [manifestRead, sourceNewestMtimeNs, sourceVersion] = await Promise.all([
    readRegularFileNoFollow(join(resolved.dir, "manifest.json"), MAX_MANIFEST_BYTES),
    findSourceNewestMtimeNs(resolved.dir),
    readSourceVersion(resolved.dir),
  ]);

  let manifestStatus: ManifestStatus = "missing";
  let manifestError: string | undefined;
  let manifest: ParsedReleaseManifest | undefined;

  if (manifestRead.status === "missing") {
    manifestStatus = "missing";
  } else if (manifestRead.status === "error") {
    manifestStatus = "invalid";
    manifestError = manifestRead.error;
  } else {
    const parsed = parseReleaseManifestJson(manifestRead.text);
    if (!parsed.manifest) {
      manifestStatus = "invalid";
      manifestError = parsed.error ?? "invalid manifest.json";
    } else {
      manifest = parsed.manifest;
      manifestStatus = "valid";
    }
  }

  const entries = await Promise.all(
    SUPPORTED_AGENT_PLATFORMS.map(async (plat) => {
      const binPath = join(resolved.dir, plat.file);
      const disk = await cachedSha256File(binPath, { followSymlinks: false });
      const manifestArt = manifest && Object.hasOwn(manifest.artifacts, plat.key)
        ? manifest.artifacts[plat.key]
        : undefined;
      const manifestMatchesDisk = Boolean(disk && manifestArt && disk.sha256 === manifestArt.sha256);
      const localBuildStale = Boolean(
        disk && sourceNewestMtimeNs !== undefined && sourceNewestMtimeNs > disk.mtimeNs,
      );
      const signed = disk
        ? await hasValidUpdateSidecar(binPath, disk.sha256, plat.os, plat.arch)
        : false;
      const status: ControllerArtifactStatus = {
        file: plat.file,
        exists: Boolean(disk),
        ...(disk ? { sha256: disk.sha256, size: disk.size, mtimeNs: disk.mtimeNs } : {}),
        ...(manifestArt ? { manifestSha256: manifestArt.sha256 } : {}),
        manifestMatchesDisk,
        localBuildStale,
        signed,
      };
      return [plat.key, status] as const;
    }),
  );

  const artifacts = Object.fromEntries(entries) as Record<AgentPlatformKey, ControllerArtifactStatus>;

  if (manifestStatus === "valid" && manifest) {
    for (const plat of SUPPORTED_AGENT_PLATFORMS) {
      const art = artifacts[plat.key];
      const manifestArt = Object.hasOwn(manifest.artifacts, plat.key) ? manifest.artifacts[plat.key] : undefined;
      if ((art.exists && manifestArt?.sha256 !== art.sha256) || (!art.exists && manifestArt !== undefined)) {
        manifestStatus = "stale";
        break;
      }
    }
  }

  const localBuildStale = SUPPORTED_AGENT_PLATFORMS.some((plat) => artifacts[plat.key].localBuildStale);

  return {
    agentDir: resolved.dir,
    agentDirSource: resolved.source,
    allowLocalResources,
    manifestStatus,
    ...(manifestError ? { manifestError } : {}),
    ...(manifest ? { manifest } : {}),
    ...(sourceVersion ? { sourceVersion } : {}),
    localBuildStale,
    artifacts,
  };
}

export function serializeControllerRelease(
  release: ControllerAgentRelease,
  allowLocalResources = release.allowLocalResources,
): SerializedControllerRelease {
  const artifacts = Object.fromEntries(
    SUPPORTED_AGENT_PLATFORMS.map((plat) => {
      const art = release.artifacts[plat.key];
      return [
        plat.key,
        {
          file: art.file,
          exists: art.exists,
          ...(art.sha256 ? { sha256: art.sha256 } : {}),
          ...(art.size !== undefined ? { size: art.size } : {}),
          manifestMatchesDisk: art.manifestMatchesDisk,
          localBuildStale: art.localBuildStale,
          signed: art.signed,
        },
      ];
    }),
  ) as SerializedControllerRelease["artifacts"];

  return {
    ...(allowLocalResources ? { agentDir: release.agentDir } : {}),
    agentDirSource: release.agentDirSource,
    allowLocalResources,
    manifestStatus: release.manifestStatus,
    ...(release.manifestError ? { manifestError: release.manifestError } : {}),
    ...(release.manifest
      ? {
          version: release.manifest.version,
          ...(release.manifest.baseVersion ? { baseVersion: release.manifest.baseVersion } : {}),
          buildSeq: release.manifest.buildSeq,
          ...(release.manifest.gitCommit !== undefined ? { gitCommit: release.manifest.gitCommit } : {}),
          ...(release.manifest.gitDirty !== undefined ? { gitDirty: release.manifest.gitDirty } : {}),
          ...(release.manifest.builtAt !== undefined ? { builtAt: release.manifest.builtAt } : {}),
          ...(release.manifest.signed !== undefined ? { signed: release.manifest.signed } : {}),
        }
      : {}),
    ...(release.sourceVersion ? { sourceVersion: release.sourceVersion } : {}),
    localBuildStale: release.localBuildStale,
    artifacts,
  };
}

export function evaluateNodeVersionStatus(
  health: any,
  release: ControllerAgentRelease,
  options?: { allowLocalResources?: boolean },
): NodeVersionAssessment {
  const allowLocalResources = options?.allowLocalResources ?? release.allowLocalResources;
  const nodeVersion = typeof health?.version === "string" && health.version.trim() ? health.version.trim() : "unknown";
  const nodeBuildSeq = parsePositiveSafeInt(health?.buildSeq);
  const rawSha = typeof health?.binarySha256 === "string" ? health.binarySha256.trim() : "";
  const nodeSha256 = HEX64_RE.test(rawSha) ? rawSha.toLowerCase() : undefined;
  const nodeCaps = Array.isArray(health?.capabilities) ? health.capabilities.map((c: unknown) => String(c)) : [];
  const missingCapabilities = CURRENT_NODE_CAPABILITIES.filter((cap) => !nodeCaps.includes(cap));

  const osName = typeof health?.os === "string" ? health.os.trim() : "";
  const archName = typeof health?.arch === "string" ? health.arch.trim() : "";
  const platKey = `${osName}/${archName}`;
  const platInfo = PLATFORM_MAP.get(platKey);

  if (!platInfo || !Object.hasOwn(release.artifacts, platInfo.key)) {
    return {
      state: "unknown",
      nodeVersion,
      ...(nodeBuildSeq !== undefined ? { nodeBuildSeq } : {}),
      ...(nodeSha256 ? { nodeSha256 } : {}),
      missingCapabilities,
      localBuildStale: false,
      canUpgrade: false,
      unsupportedPlatform: true,
      reason: `unsupported target platform ${osName || "?"}/${archName || "?"}`,
    };
  }

  const artifact = release.artifacts[platInfo.key];
  const targetSha256 = artifact.sha256;
  const targetVersion = artifact.manifestMatchesDisk ? release.manifest?.version : undefined;
  const targetBuildSeq = artifact.manifestMatchesDisk ? release.manifest?.buildSeq : undefined;

  let state: NodeUpdateState;
  let reason: string;

  if (!artifact.exists || !targetSha256) {
    state = "no_local_binary";
    reason = `no local controller binary (${artifact.file}) for ${platInfo.key}; build with bash node-agent/build-all.sh`;
  } else if (nodeSha256 && nodeSha256 === targetSha256) {
    if (missingCapabilities.length > 0 || artifact.localBuildStale) {
      state = "rebuild_required";
      const causes: string[] = [];
      if (missingCapabilities.length > 0) causes.push(`missing ${missingCapabilities.length} capabilities`);
      if (artifact.localBuildStale) causes.push("local Go source is newer than compiled binary");
      reason = `node matches controller binary (${causes.join("; ")}); rebuild with bash node-agent/build-all.sh before upgrading`;
    } else {
      state = "up_to_date";
      reason = "matches controller binary and current capabilities";
    }
  } else {
    const order = compareNodeVsTarget(nodeVersion, nodeBuildSeq, targetVersion, targetBuildSeq);
    if (missingCapabilities.length === 0 && order === 1) {
      state = "ahead_of_controller";
      const nodeDesc = `v${nodeVersion}${nodeBuildSeq ? ` #${nodeBuildSeq}` : ""}`;
      const targetDesc = `v${targetVersion}${targetBuildSeq ? ` #${targetBuildSeq}` : ""}`;
      reason = `node (${nodeDesc}) is newer than controller binary (${targetDesc})`;
    } else if (order === -1) {
      state = "outdated";
      if (targetVersion && targetVersion !== nodeVersion) {
        reason = `update available: v${nodeVersion} → v${targetVersion}`;
      } else if (targetVersion && targetBuildSeq && nodeBuildSeq && targetBuildSeq !== nodeBuildSeq) {
        reason = `update available: v${nodeVersion} #${nodeBuildSeq} → #${targetBuildSeq}`;
      } else if (targetVersion) {
        reason = `update available: v${nodeVersion} → v${targetVersion}`;
      } else {
        reason = `node differs from local controller binary (${artifact.file})`;
      }
    } else if (!nodeSha256 && missingCapabilities.length === 0) {
      state = "unknown";
      reason = "node did not report binarySha256; pass force: true to reinstall";
    } else {
      state = "outdated";
      if (targetVersion && targetVersion !== nodeVersion) {
        reason = `update available: v${nodeVersion} → v${targetVersion}`;
      } else if (targetBuildSeq && nodeBuildSeq && targetBuildSeq !== nodeBuildSeq) {
        reason = `update available: build #${nodeBuildSeq} → #${targetBuildSeq}`;
      } else if (missingCapabilities.length > 0) {
        reason = `update available (missing ${missingCapabilities.length} capabilities; binary sha256 differs from controller)`;
      } else {
        reason = `binary sha256 differs from local controller binary (${artifact.file})`;
      }
    }
  }

  let canUpgrade = false;
  let upgradeBlockedReason: UpgradeBlockedReason | undefined;
  if (state === "outdated") {
    const requiresSignature = nodeCaps.includes("update-signature-v3");
    if (!allowLocalResources) {
      upgradeBlockedReason = "local_resources_disabled";
    } else if (health?.mode === "allowlist") {
      upgradeBlockedReason = "node_allowlist_mode";
    } else if (requiresSignature && !artifact.signed) {
      upgradeBlockedReason = "missing_update_signature";
    } else {
      canUpgrade = true;
    }
  }

  return {
    state,
    nodeVersion,
    ...(nodeBuildSeq !== undefined ? { nodeBuildSeq } : {}),
    ...(nodeSha256 ? { nodeSha256 } : {}),
    ...(targetVersion ? { targetVersion } : {}),
    ...(targetBuildSeq !== undefined ? { targetBuildSeq } : {}),
    ...(targetSha256 ? { targetSha256 } : {}),
    missingCapabilities,
    localBuildStale: artifact.localBuildStale,
    canUpgrade,
    ...(upgradeBlockedReason ? { upgradeBlockedReason } : {}),
    reason,
  };
}

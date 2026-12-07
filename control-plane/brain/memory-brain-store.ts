import { randomBytes } from "node:crypto";
import type { NodeConfig } from "../gateway/node-types.ts";
import type {
  BrainLeadership,
  BrainRecoveryView,
  BrainSessionInfo,
  BrainSessionSummary,
  BrainStageStore,
  CompactHistoryRequest,
  CompactHistoryResult,
  CredentialDeleteRequest,
  CredentialUpsertRequest,
  DeleteSessionResult,
  EncryptedCredentialRecord,
  HostActivation,
  HostActivationRequest,
  ReplaceNodesRegistryRequest,
  ReplicatedCredentialsRegistry,
  ReplicatedNodesRegistry,
} from "./http-stage-store.ts";
import { applyContextChangeToConfig } from "./committed-projection.ts";
import { MemoryStageStore, StageConflictError, type CommittedStage, type CompactContextResult, type QueueView, type Stage, type StageReceipt } from "./stage-store.ts";
import { toolInvocations } from "./tool-invocations.ts";

function isPlainObject(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeInviteExpiries(invites: string[], expiries?: Record<string, number>): Record<string, number> {
  if (invites.length === 0 || !isPlainObject(expiries)) return {};
  const allowed = new Set(invites);
  const out: Record<string, number> = {};
  for (const [rawCode, ts] of Object.entries(expiries)) {
    const code = rawCode.trim();
    if (code && allowed.has(code) && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      out[code] = ts;
    }
  }
  return out;
}

/**
 * Pure in-memory BrainStageStore test double wrapping MemoryStageStore.
 * TEST-ONLY — production code must use HttpStageStore (or startEmbeddedBrain for --local).
 */
export class MemoryBrainStageStore implements BrainStageStore {
  readonly clusterId: string;
  readonly replicaId: string;
  private readonly inner = new MemoryStageStore();
  private readonly term = 1;
  private readonly leadershipIndex: number;
  private activation?: HostActivation & { bindNonce: string };
  private readonly sessions = new Map<string, BrainSessionInfo>();
  private readonly initialConfigs = new Map<string, Record<string, any>>();
  private readonly compactedBaseConfigs = new Map<string, Record<string, any>>();
  private readonly createdIndices = new Map<string, number>();
  private readonly retentionHolds = new Map<string, Map<string, number>>();
  private compactedIndex = 0;
  private readonly nodesMap = new Map<string, NodeConfig>();
  private bootstrapInvites: string[] = [];
  private bootstrapInviteExpiries: Record<string, number> = {};
  private bootstrapPort = 0;
  private nodesMigrated = false;
  private nodesVersion = 0;
  private readonly credentialsMap = new Map<string, EncryptedCredentialRecord>();
  private credentialsMigrated = false;
  private credentialsVersion = 0;
  private readonly appliedLog: any[] = [];
  private readonly appliedWaiters = new Set<() => void>();

  constructor(options: { clusterId?: string; replicaId?: string } = {}) {
    this.clusterId = options.clusterId ?? `mem-${randomBytes(6).toString("hex")}`;
    this.replicaId = options.replicaId ?? "mem-1";
    this.leadershipIndex = this.inner.allocateIndex();
  }

  private branchKey(sessionId: string, branchId: string): string {
    return `${sessionId}\0${branchId}`;
  }

  private hasActiveRetentionHold(sessionId: string, branchId: string, maxIndex = 0): boolean {
    const holds = this.retentionHolds.get(this.branchKey(sessionId, branchId));
    if (!holds || holds.size === 0) return false;
    if (maxIndex <= 0) return true;
    for (const acquiredIndex of holds.values()) {
      if (acquiredIndex <= maxIndex) return true;
    }
    return false;
  }

  private assertOwner(ownerToken: string): void {
    if (!this.activation || this.activation.retired || this.activation.ownerToken !== ownerToken) {
      throw new StageConflictError("stale owner token");
    }
  }

  private publicActivation(): HostActivation | undefined {
    if (!this.activation) return undefined;
    const { bindNonce: _nonce, ownerToken: _token, leaseRemainingMs: _rem, ...pub } = this.activation;
    return { ...pub };
  }

  private buildNodesRegistry(index = this.inner.currentIndex()): ReplicatedNodesRegistry {
    return {
      index,
      nodesVersion: this.nodesVersion,
      nodes: [...this.nodesMap.values()].sort((a, b) => a.name.localeCompare(b.name)).map((n) => structuredClone(n)),
      bootstrapInvites: [...this.bootstrapInvites],
      ...(Object.keys(this.bootstrapInviteExpiries).length > 0
        ? { bootstrapInviteExpiries: { ...this.bootstrapInviteExpiries } }
        : {}),
      ...(this.bootstrapPort > 0 ? { bootstrapPort: this.bootstrapPort } : {}),
      nodesMigrated: this.nodesMigrated,
    };
  }

  private buildCredentialsRegistry(index = this.inner.currentIndex()): ReplicatedCredentialsRegistry {
    return {
      index,
      credentialsVersion: this.credentialsVersion,
      credentials: [...this.credentialsMap.values()]
        .sort((a, b) => a.providerId.localeCompare(b.providerId))
        .map((c) => structuredClone(c)),
      credentialsMigrated: this.credentialsMigrated,
    };
  }

  private buildLeadership(): BrainLeadership {
    return {
      capabilities: [
        "host-activation-v1",
        "host-lease-v1",
        "nodes-registry-v1",
        "context-compaction-v1",
        "credentials-registry-v1",
        "applied-stream-v1",
        "stable-message-id-v1",
        "replica-status-v1",
        "mcp-ctrl-compaction-v1",
        "undispatched-release-v1",
      ],
      clusterId: this.clusterId,
      replicaId: this.replicaId,
      role: "leader",
      ready: true,
      clusterSize: 1,
      index: this.leadershipIndex,
      term: this.term,
      appliedIndex: this.inner.currentIndex(),
      protocolVersion: 2,
      serverNowUnixMs: Date.now(),
      ...(this.activation ? { activation: this.publicActivation() } : {}),
    };
  }

  private emitApplied(fact: any): void {
    this.appliedLog.push(structuredClone(fact));
    for (const wake of this.appliedWaiters) wake();
  }

  async leadership(): Promise<BrainLeadership> {
    return this.buildLeadership();
  }

  async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    if (request.clusterId !== this.clusterId || request.replicaId !== this.replicaId) {
      throw new StageConflictError("host activation cluster/replica mismatch");
    }
    if (request.term !== this.term || request.leadershipIndex !== this.leadershipIndex) {
      throw new StageConflictError("host activation leadership scope mismatch");
    }
    if (
      this.activation &&
      !this.activation.retired &&
      this.activation.hostInstanceId === request.hostInstanceId &&
      this.activation.bindNonce === request.bindNonce
    ) {
      const { bindNonce: _nonce, ...copy } = this.activation;
      const nowMs = Date.now();
      return {
        ...copy,
        ...(copy.leaseExpiresUnixMs !== undefined
          ? { leaseRemainingMs: Math.max(0, copy.leaseExpiresUnixMs - nowMs) }
          : {}),
      };
    }
    if (request.expectedActivationIndex !== undefined) {
      if (!this.activation || this.activation.activationIndex !== request.expectedActivationIndex) {
        throw new StageConflictError("host activation CAS mismatch");
      }
      if (request.allowExpiredTakeover && !this.activation.retired) {
        if (!this.activation.leaseExpiresUnixMs || Date.now() <= this.activation.leaseExpiresUnixMs) {
          throw new StageConflictError("active host lease has not expired");
        }
      }
    } else if (this.activation && !this.activation.retired) {
      throw new StageConflictError("another host is bound; explicit replacement required");
    }
    const activationIndex = this.inner.allocateIndex();
    const ownerToken = randomBytes(24).toString("hex");
    const ttl = Math.min(Math.max(request.leaseTtlMs ?? 15_000, 1_000), 300_000);
    const nowMs = Date.now();
    const leaseExpiresUnixMs = nowMs + ttl;
    this.activation = {
      clusterId: this.clusterId,
      replicaId: this.replicaId,
      hostInstanceId: request.hostInstanceId,
      leadershipIndex: request.leadershipIndex,
      term: request.term,
      activationIndex,
      ownerToken,
      retired: false,
      leaseExpiresUnixMs,
      bindNonce: request.bindNonce,
    };
    this.inner.clearOwners();
    for (const sessionId of this.sessions.keys()) this.inner.setOwner(sessionId, ownerToken);
    const { bindNonce: _nonce, ...receipt } = this.activation;
    return { ...receipt, leaseRemainingMs: Math.max(0, leaseExpiresUnixMs - nowMs) };
  }

  async renewHost(ownerToken: string, leaseTtlMs?: number): Promise<HostActivation> {
    this.assertOwner(ownerToken);
    const ttl = Math.min(Math.max(leaseTtlMs ?? 15_000, 1_000), 300_000);
    const nowMs = Date.now();
    const leaseExpiresUnixMs = nowMs + ttl;
    this.activation!.leaseExpiresUnixMs = leaseExpiresUnixMs;
    return {
      ...this.publicActivation()!,
      leaseRemainingMs: Math.max(0, leaseExpiresUnixMs - nowMs),
    };
  }

  async retireHost(ownerToken: string): Promise<void> {
    if (this.activation && this.activation.ownerToken === ownerToken) {
      this.activation.retired = true;
      this.inner.clearOwners();
    }
  }

  async compactHistory(request: CompactHistoryRequest, ownerToken: string): Promise<CompactHistoryResult> {
    this.assertOwner(ownerToken);
    const compacted: string[] = [];
    let removedStages = 0;
    for (const sid of request.sessionIds ?? []) {
      const info = this.sessions.get(sid);
      if (!info) continue;
      if (sid.startsWith("subagent-") && info.config?.subagent?.state === "retired") {
        if (this.hasActiveRetentionHold(sid, info.branchId, 0)) continue;
        removedStages += this.inner.deleteBranch(sid, info.branchId);
        this.sessions.delete(sid);
        this.initialConfigs.delete(sid);
        this.compactedBaseConfigs.delete(sid);
        this.createdIndices.delete(sid);
        this.retentionHolds.delete(this.branchKey(sid, info.branchId));
        compacted.push(sid);
      } else if (sid.startsWith("runtime:mcp-exec:") || sid.startsWith("runtime:mcp-ctrl:")) {
        if (this.hasActiveRetentionHold(sid, info.branchId, 0)) continue;
        const stages = await this.inner.readStages(sid, info.branchId);
        if (stages.length === 0) continue;
        const hasOpen = toolInvocations(stages).some((inv) => !inv.result);
        if (!hasOpen) {
          removedStages += this.inner.deleteBranch(sid, info.branchId);
          this.sessions.delete(sid);
          this.initialConfigs.delete(sid);
          this.compactedBaseConfigs.delete(sid);
          this.createdIndices.delete(sid);
          this.retentionHolds.delete(this.branchKey(sid, info.branchId));
          compacted.push(sid);
        }
      }
    }
    const index = this.inner.allocateIndex();
    if (compacted.length > 0) {
      this.compactedIndex = Math.max(this.compactedIndex, index);
    }
    this.emitApplied({
      type: "compaction",
      index,
      term: this.term,
      compactedSessionIds: compacted,
      compactedIndex: compacted.length > 0 ? index : 0,
    });
    return { compactedSessionIds: compacted, prunedRetiredHosts: 0, removedStages };
  }

  async getNodesRegistry(): Promise<ReplicatedNodesRegistry> {
    return this.buildNodesRegistry();
  }

  async upsertNode(
    node: NodeConfig,
    ownerToken: string,
    opts?: { preserveApproval?: boolean; requireTokenMatch?: boolean },
  ): Promise<ReplicatedNodesRegistry> {
    this.assertOwner(ownerToken);
    const existing = this.nodesMap.get(node.name);
    if (existing && opts?.requireTokenMatch && existing.token !== node.token) {
      throw new StageConflictError(`node "${node.name}" already exists and cannot be replaced`);
    }
    const next = structuredClone(node);
    if (existing && opts?.preserveApproval) next.approval = existing.approval;
    this.nodesMap.set(next.name, next);
    this.nodesMigrated = true;
    this.nodesVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildNodesRegistry(index);
    this.emitApplied({ type: "nodes", index, term: this.term, nodesRegistry: view });
    return view;
  }

  async deleteNode(name: string, ownerToken: string): Promise<ReplicatedNodesRegistry> {
    this.assertOwner(ownerToken);
    this.nodesMap.delete(name);
    this.nodesMigrated = true;
    this.nodesVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildNodesRegistry(index);
    this.emitApplied({ type: "nodes", index, term: this.term, nodesRegistry: view });
    return view;
  }

  async setBootstrapInvites(
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry> {
    this.assertOwner(ownerToken);
    this.bootstrapInvites = [...new Set(bootstrapInvites.map((s) => s.trim()).filter(Boolean))];
    this.bootstrapInviteExpiries = sanitizeInviteExpiries(
      this.bootstrapInvites,
      bootstrapInviteExpiries !== undefined ? bootstrapInviteExpiries : this.bootstrapInviteExpiries,
    );
    this.nodesMigrated = true;
    this.nodesVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildNodesRegistry(index);
    this.emitApplied({ type: "nodes", index, term: this.term, nodesRegistry: view });
    return view;
  }

  async importNodesIfEmpty(
    nodes: NodeConfig[],
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapPort?: number,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry> {
    this.assertOwner(ownerToken);
    if (!this.nodesMigrated && this.nodesMap.size === 0) {
      for (const n of nodes) this.nodesMap.set(n.name, structuredClone(n));
      if (this.bootstrapInvites.length === 0 && bootstrapInvites.length > 0) {
        this.bootstrapInvites = [...new Set(bootstrapInvites.map((s) => s.trim()).filter(Boolean))];
        this.bootstrapInviteExpiries = sanitizeInviteExpiries(this.bootstrapInvites, bootstrapInviteExpiries);
      }
      if (this.bootstrapPort === 0 && bootstrapPort && bootstrapPort > 0) {
        this.bootstrapPort = bootstrapPort;
      }
      this.nodesMigrated = true;
      this.nodesVersion++;
      const index = this.inner.allocateIndex();
      const view = this.buildNodesRegistry(index);
      this.emitApplied({ type: "nodes", index, term: this.term, nodesRegistry: view });
      return view;
    }
    return this.buildNodesRegistry();
  }

  async replaceNodesRegistry(
    request: ReplaceNodesRegistryRequest,
    ownerToken: string,
  ): Promise<ReplicatedNodesRegistry> {
    this.assertOwner(ownerToken);
    if (request.expectedNodesVersion !== this.nodesVersion) {
      throw new StageConflictError(
        `nodes registry version conflict: expected ${request.expectedNodesVersion}, actual ${this.nodesVersion}`,
      );
    }
    const nextMap = new Map<string, NodeConfig>();
    for (const raw of request.nodes) {
      const name = raw.name?.trim();
      const url = raw.url?.trim();
      if (!name || !url || !raw.token) {
        throw new StageConflictError("node name, url, and token are required");
      }
      if (nextMap.has(name)) {
        throw new StageConflictError(`duplicate node name "${name}"`);
      }
      nextMap.set(name, structuredClone({ ...raw, name, url }));
    }
    this.nodesMap.clear();
    for (const [k, v] of nextMap) this.nodesMap.set(k, v);
    this.bootstrapInvites = [...new Set(request.bootstrapInvites.map((s) => s.trim()).filter(Boolean))];
    this.bootstrapInviteExpiries = sanitizeInviteExpiries(this.bootstrapInvites, request.bootstrapInviteExpiries);
    if (request.bootstrapPort && request.bootstrapPort > 0) {
      this.bootstrapPort = request.bootstrapPort;
    }
    this.nodesMigrated = true;
    this.nodesVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildNodesRegistry(index);
    this.emitApplied({ type: "nodes", index, term: this.term, nodesRegistry: view });
    return view;
  }

  async getCredentialsRegistry(): Promise<ReplicatedCredentialsRegistry> {
    return this.buildCredentialsRegistry();
  }

  async importCredentialsIfEmpty(
    credentials: EncryptedCredentialRecord[],
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    this.assertOwner(ownerToken);
    if (this.credentialsMigrated || this.credentialsMap.size > 0) {
      return this.buildCredentialsRegistry();
    }
    const next = new Map<string, EncryptedCredentialRecord>();
    for (const raw of credentials) {
      const providerId = raw.providerId?.trim() ?? "";
      const nonceB64 = raw.nonceB64?.trim() ?? "";
      const cipherB64 = raw.cipherB64?.trim() ?? "";
      if (!providerId || !nonceB64 || !cipherB64) {
        throw new StageConflictError("credential providerId, nonceB64, and cipherB64 are required");
      }
      if (next.has(providerId)) {
        throw new StageConflictError(`duplicate credential providerId "${providerId}" in import request`);
      }
      next.set(providerId, {
        ...structuredClone(raw),
        providerId,
        nonceB64,
        cipherB64,
        recordVersion: 1,
      });
    }
    for (const [k, v] of next) this.credentialsMap.set(k, v);
    this.credentialsMigrated = true;
    this.credentialsVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildCredentialsRegistry(index);
    this.emitApplied({ type: "credentials", index, term: this.term, credentialsRegistry: view });
    return view;
  }

  async upsertCredential(
    request: CredentialUpsertRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    this.assertOwner(ownerToken);
    const providerId = request.record?.providerId?.trim() ?? "";
    const nonceB64 = request.record?.nonceB64?.trim() ?? "";
    const cipherB64 = request.record?.cipherB64?.trim() ?? "";
    if (!providerId || !nonceB64 || !cipherB64) {
      throw new StageConflictError("credential providerId, nonceB64, and cipherB64 are required");
    }
    const existing = this.credentialsMap.get(providerId);
    const currentVersion = existing?.recordVersion ?? 0;
    if (request.expectedRecordVersion !== currentVersion) {
      throw new StageConflictError(
        `credential "${providerId}" version conflict: expected ${request.expectedRecordVersion}, current ${currentVersion}`,
      );
    }
    this.credentialsMap.set(providerId, {
      ...structuredClone(request.record),
      providerId,
      nonceB64,
      cipherB64,
      recordVersion: currentVersion + 1,
    });
    this.credentialsMigrated = true;
    this.credentialsVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildCredentialsRegistry(index);
    this.emitApplied({ type: "credentials", index, term: this.term, credentialsRegistry: view });
    return view;
  }

  async deleteCredential(
    request: CredentialDeleteRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    this.assertOwner(ownerToken);
    const providerId = request.providerId?.trim() ?? "";
    if (!providerId) throw new StageConflictError("credential providerId is required");
    const existing = this.credentialsMap.get(providerId);
    if (!existing) {
      if (request.expectedRecordVersion !== 0) {
        throw new StageConflictError(
          `credential "${providerId}" version conflict: expected ${request.expectedRecordVersion}, current 0`,
        );
      }
      this.credentialsMigrated = true;
      return this.buildCredentialsRegistry();
    }
    if (request.expectedRecordVersion !== existing.recordVersion) {
      throw new StageConflictError(
        `credential "${providerId}" version conflict: expected ${request.expectedRecordVersion}, current ${existing.recordVersion}`,
      );
    }
    this.credentialsMap.delete(providerId);
    this.credentialsMigrated = true;
    this.credentialsVersion++;
    const index = this.inner.allocateIndex();
    const view = this.buildCredentialsRegistry(index);
    this.emitApplied({ type: "credentials", index, term: this.term, credentialsRegistry: view });
    return view;
  }

  private async buildSessionSummary(info: BrainSessionInfo): Promise<BrainSessionSummary> {
    const [history, stages, queue] = await Promise.all([
      this.inner.readHistory(info.sessionId, info.branchId),
      this.inner.readStages(info.sessionId, info.branchId),
      this.inner.readQueue(info.sessionId, info.branchId),
    ]);
    const hasPendingQueue =
      queue.steer.length > 0 || queue.followUp.length > 0 || queue.nextTurn.length > 0 || queue.events.length > 0;
    const hasOpenToolCall = toolInvocations(stages).some((call) => !call.result);
    const last = history.entries.at(-1) as any;
    const needsContinuation = Boolean(
      last && (last.role === "user" || last.role === "toolResult" || last.customType === "brain-takeover"),
    );
    let firstMessage = "";
    let createdAt = 0;
    let updatedAt = 0;
    for (const rawEntry of history.entries as any[]) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      if (typeof rawEntry.timestamp === "number" && rawEntry.timestamp > 0) {
        if (createdAt === 0) createdAt = rawEntry.timestamp;
        if (rawEntry.timestamp > updatedAt) updatedAt = rawEntry.timestamp;
      }
      if (!firstMessage && rawEntry.role === "user") {
        const text = typeof rawEntry.content === "string"
          ? rawEntry.content
          : Array.isArray(rawEntry.content)
            ? rawEntry.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(" ")
            : "";
        if (text.trim()) firstMessage = [...text.trim()].slice(0, 120).join("");
      }
    }
    const hasActiveHold = this.hasActiveRetentionHold(info.sessionId, info.branchId, 0);
    return {
      hasPendingQueue,
      hasOpenToolCall,
      needsContinuation,
      hasActiveBgWatcher: hasActiveHold,
      hasActiveHold,
      stageCount: stages.length,
      head: history.head,
      ...(this.inner.getCompactedBeforeIndex(info.sessionId, info.branchId) > 0
        ? { compactedBeforeIndex: this.inner.getCompactedBeforeIndex(info.sessionId, info.branchId) }
        : {}),
      messageCount: history.entries.length,
      ...(firstMessage ? { firstMessage } : {}),
      ...(createdAt > 0 ? { createdAt } : {}),
      ...(updatedAt > 0 ? { updatedAt } : {}),
    };
  }

  async listSessions(): Promise<BrainSessionInfo[]> {
    const out: BrainSessionInfo[] = [];
    for (const s of this.sessions.values()) {
      out.push({ ...structuredClone(s), summary: await this.buildSessionSummary(s) });
    }
    return out;
  }

  async createSession(sessionId: string, config: Record<string, any>, ownerToken: string): Promise<BrainSessionInfo> {
    this.assertOwner(ownerToken);
    if (!sessionId) throw new StageConflictError("sessionId is required");
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.inner.setOwner(sessionId, ownerToken);
      return structuredClone(existing);
    }
    const clonedCfg = structuredClone(config ?? {});
    const session: BrainSessionInfo = { sessionId, branchId: "main", config: clonedCfg };
    const index = this.inner.allocateIndex();
    this.sessions.set(sessionId, session);
    this.initialConfigs.set(sessionId, structuredClone(clonedCfg));
    this.createdIndices.set(sessionId, index);
    this.inner.setOwner(sessionId, ownerToken);
    this.emitApplied({ type: "session", index, term: this.term, session });
    return structuredClone(session);
  }

  async deleteSession(sessionId: string, ownerToken: string, branchId = "main"): Promise<DeleteSessionResult> {
    this.assertOwner(ownerToken);
    if (sessionId.startsWith("runtime:") || sessionId.startsWith("mcp:") || sessionId.startsWith("subagent-")) {
      throw new StageConflictError(`cannot delete internal or subagent session "${sessionId}"`);
    }
    const info = this.sessions.get(sessionId);
    if (!info) return { deleted: false, sessionId, removedStages: 0 };
    for (const other of this.sessions.values()) {
      if (
        other.sessionId.startsWith("subagent-") &&
        other.config?.subagent?.parentSessionId === sessionId &&
        other.config?.subagent?.state !== "retired"
      ) {
        throw new StageConflictError(`cannot delete session "${sessionId}" with non-retired child subagents`);
      }
    }
    const sum = await this.buildSessionSummary(info);
    if (sum.hasPendingQueue || sum.hasOpenToolCall || sum.hasActiveHold || sum.hasActiveBgWatcher) {
      throw new StageConflictError(`cannot delete active session "${sessionId}"`);
    }
    const removedStages = this.inner.deleteBranch(sessionId, branchId);
    this.sessions.delete(sessionId);
    this.initialConfigs.delete(sessionId);
    this.compactedBaseConfigs.delete(sessionId);
    this.createdIndices.delete(sessionId);
    this.retentionHolds.delete(this.branchKey(sessionId, branchId));
    const index = this.inner.allocateIndex();
    this.compactedIndex = index;
    this.emitApplied({
      type: "session_deleted",
      index,
      term: this.term,
      sessionId,
      compactedIndex: this.compactedIndex,
    });
    return { deleted: true, sessionId, removedStages };
  }

  async compactContext(
    sessionId: string,
    branchId: string,
    expectedHead: number,
    pruneUpToIndex: number,
    summaryStage: Stage,
    ownerToken: string,
  ): Promise<CompactContextResult> {
    this.assertOwner(ownerToken);
    this.inner.setOwner(sessionId, ownerToken);
    const stagesBefore = await this.inner.readStages(sessionId, branchId);
    const prunedPrefix = stagesBefore.filter((item) => item.receipt.index <= pruneUpToIndex);
    // Validate full tool-invocation closure in pruned prefix.
    if (toolInvocations(prunedPrefix).some((call) => !call.result)) {
      throw new StageConflictError("cannot prune prefix containing unfinished or boundary-crossing tool invocation");
    }
    if (this.hasActiveRetentionHold(sessionId, branchId, pruneUpToIndex)) {
      throw new StageConflictError("cannot prune prefix containing active retention hold");
    }
    const before = this.inner.currentIndex();
    const res = await this.inner.compactContext(sessionId, branchId, expectedHead, pruneUpToIndex, summaryStage, ownerToken);
    if (res.receipt.index > before) {
      let base = structuredClone(this.compactedBaseConfigs.get(sessionId) ?? this.initialConfigs.get(sessionId) ?? {});
      for (const item of prunedPrefix) {
        if (item.stage.kind === "context_change" && isPlainObject(item.stage.payload)) {
          base = applyContextChangeToConfig(base, item.stage.payload, { defaultMissingModelToNull: true });
        }
      }
      this.compactedBaseConfigs.set(sessionId, base);
      this.emitApplied({
        type: "session_compacted",
        index: res.receipt.index,
        term: this.term,
        sessionId,
        stage: summaryStage,
        receipt: res.receipt,
        compactedBeforeIndex: res.compactedBeforeIndex,
      });
    }
    return res;
  }

  async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
    this.assertOwner(ownerToken);
    if (stage.kind === "context_change" && isPlainObject(stage.payload)) {
      const action = stage.payload.action;
      if (action === "set_config" && !isPlainObject(stage.payload.config)) {
        throw new StageConflictError("set_config needs a config object");
      }
      if ((action === "set_model" || action === "cycle_model") && stage.payload.model !== undefined && stage.payload.model !== null && !isPlainObject(stage.payload.model)) {
        throw new StageConflictError(`${action} needs a model object or null`);
      }
      if (action === "retention_hold") {
        if (typeof stage.payload.holdId !== "string" || stage.payload.holdId.trim().length === 0) {
          throw new StageConflictError("retention_hold requires a non-empty holdId string");
        }
        if (typeof stage.payload.active !== "boolean") {
          throw new StageConflictError("retention_hold requires a boolean active field");
        }
      }
    }
    this.inner.setOwner(stage.sessionId, ownerToken);
    const before = this.inner.currentIndex();
    const receipt = await this.inner.commit(stage, expectedHead, ownerToken);
    if (receipt.index > before) {
      if (!this.createdIndices.has(stage.sessionId)) {
        this.createdIndices.set(stage.sessionId, receipt.index);
      }
      if (stage.kind === "context_change" && isPlainObject(stage.payload)) {
        const action = stage.payload.action;
        if (
          (action === "set_config" && isPlainObject(stage.payload.config)) ||
          action === "set_model" ||
          action === "cycle_model" ||
          action === "set_thinking_level"
        ) {
          const prev = this.sessions.get(stage.sessionId) ?? { sessionId: stage.sessionId, branchId: stage.branchId, config: {} };
          const seed = isPlainObject(prev.config) ? structuredClone(prev.config) : {};
          const nextConfig = applyContextChangeToConfig(seed, stage.payload, { defaultMissingModelToNull: true });
          this.sessions.set(stage.sessionId, { ...prev, config: nextConfig });
        } else if (action === "retention_hold") {
          const holdId = stage.payload.holdId as string;
          const key = this.branchKey(stage.sessionId, stage.branchId);
          if (stage.payload.active === true) {
            let holds = this.retentionHolds.get(key);
            if (!holds) {
              holds = new Map<string, number>();
              this.retentionHolds.set(key, holds);
            }
            if (!holds.has(holdId)) {
              holds.set(holdId, receipt.index);
            }
          } else if (stage.payload.active === false) {
            const holds = this.retentionHolds.get(key);
            if (holds) {
              holds.delete(holdId);
              if (holds.size === 0) this.retentionHolds.delete(key);
            }
          }
        }
      }
      this.emitApplied({ type: "stage", index: receipt.index, term: this.term, stage, receipt });
    }
    return receipt;
  }

  async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    if (ownerToken !== undefined) this.assertOwner(ownerToken);
    return this.inner.get(stageId, ownerToken);
  }

  readHistory(sessionId: string, branchId: string): Promise<{ head: number; entries: unknown[] }> {
    return this.inner.readHistory(sessionId, branchId);
  }

  readStages(sessionId: string, branchId: string): Promise<CommittedStage[]> {
    return this.inner.readStages(sessionId, branchId);
  }

  readQueue(sessionId: string, branchId: string): Promise<QueueView> {
    return this.inner.readQueue(sessionId, branchId);
  }

  async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    const info = this.sessions.get(sessionId);
    if (!info) throw new Error(`unknown session: ${sessionId}`);
    const [history, stages, queue] = await Promise.all([
      this.inner.readHistory(sessionId, info.branchId),
      this.inner.readStages(sessionId, info.branchId),
      this.inner.readQueue(sessionId, info.branchId),
    ]);
    const compactedBefore = this.inner.getCompactedBeforeIndex(sessionId, info.branchId);
    const compactedBase = this.compactedBaseConfigs.get(sessionId);
    const createdIndex = this.createdIndices.get(sessionId) ?? 0;
    return {
      sessionId: info.sessionId,
      branchId: info.branchId,
      config: structuredClone(info.config),
      ...(compactedBase ? { compactedBaseConfig: structuredClone(compactedBase) } : {}),
      ...(compactedBefore > 0 ? { compactedBeforeIndex: compactedBefore } : {}),
      ...(createdIndex > 0 ? { createdIndex } : {}),
      index: this.inner.currentIndex(),
      history,
      stages,
      queue,
      leadership: this.buildLeadership(),
    };
  }

  async *applied(after: number, signal?: AbortSignal): AsyncGenerator<any> {
    if (signal?.aborted) return;
    let cursor = after;
    if (cursor === 0 || cursor < this.inner.currentIndex()) {
      const views = await Promise.all([...this.sessions.keys()].map((id) => this.recoveryView(id)));
      const snapIndex = this.inner.currentIndex();
      cursor = snapIndex;
      yield {
        type: "snapshot",
        index: snapIndex,
        term: this.term,
        sessions: views,
        leadership: this.buildLeadership(),
        nodesRegistry: this.buildNodesRegistry(snapIndex),
        credentialsRegistry: this.buildCredentialsRegistry(snapIndex),
        ...(this.compactedIndex > 0 ? { compactedIndex: this.compactedIndex } : {}),
      };
    }
    while (!signal?.aborted) {
      const next = this.appliedLog.filter((fact) => fact.index > cursor);
      if (next.length > 0) {
        for (const fact of next) {
          cursor = fact.index;
          yield structuredClone(fact);
        }
        continue;
      }
      await new Promise<void>((resolveWait) => {
        const finish = () => {
          this.appliedWaiters.delete(finish);
          signal?.removeEventListener("abort", finish);
          resolveWait();
        };
        this.appliedWaiters.add(finish);
        signal?.addEventListener("abort", finish, { once: true });
      });
    }
  }
}

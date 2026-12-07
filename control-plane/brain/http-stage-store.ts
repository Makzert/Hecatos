import type { NodeConfig } from "../gateway/node-types.ts";
import type { CommittedStage, CompactContextResult, QueueView, Stage, StageReceipt, StageStore } from "./stage-store.ts";
import { StageConflictError } from "./stage-store.ts";
import { createEnvHecatosFetch } from "./tls-fetch.ts";

export interface HttpStageStoreOptions {
  baseUrl: string;
  bearerToken?: string;
  timeoutMs?: number;
  caFile?: string;
  clientCertFile?: string;
  clientKeyFile?: string;
  fetchImpl?: typeof fetch;
}

export interface ReplicatedNodesRegistry {
  index?: number;
  nodesVersion?: number;
  nodes: NodeConfig[];
  bootstrapInvites: string[];
  bootstrapInviteExpiries?: Record<string, number>;
  bootstrapPort?: number;
  nodesMigrated: boolean;
}

export interface ReplaceNodesRegistryRequest {
  expectedNodesVersion: number;
  nodes: NodeConfig[];
  bootstrapInvites: string[];
  bootstrapInviteExpiries?: Record<string, number>;
  bootstrapPort?: number;
}

export interface EncryptedCredentialRecord {
  providerId: string;
  keyId?: string;
  recordVersion: number;
  nonceB64: string;
  cipherB64: string;
  updatedAt?: number;
}

export interface ReplicatedCredentialsRegistry {
  index?: number;
  credentialsVersion: number;
  credentials: EncryptedCredentialRecord[];
  credentialsMigrated: boolean;
}

export interface CredentialUpsertRequest {
  expectedRecordVersion: number;
  record: EncryptedCredentialRecord;
}

export interface CredentialDeleteRequest {
  providerId: string;
  expectedRecordVersion: number;
}

export interface HostActivation {
  clusterId: string; replicaId: string; hostInstanceId: string; leadershipIndex: number;
  term: number; activationIndex: number; ownerToken?: string; retired?: boolean;
  leaseExpiresUnixMs?: number;
  leaseRemainingMs?: number;
}
export interface HostActivationRequest {
  clusterId: string; replicaId: string; hostInstanceId: string; leadershipIndex: number;
  term: number; bindNonce: string; expectedActivationIndex?: number;
  allowExpiredTakeover?: boolean; leaseTtlMs?: number;
}
export interface BrainLeadership {
  capabilities?: string[];
  retiring?: boolean;
  activation?: HostActivation;
  serverNowUnixMs?: number;
  hostLeaseRemainingMs?: number;
  clusterId: string;
  replicaId: string;
  role: string;
  ready?: boolean;
  ownerToken?: string;
  leaderUrl?: string;
  leaderHostUrl?: string;
  peerHostUrls?: string[];
  clusterSize?: number;
  index: number;
  term: number;
  appliedIndex: number;
  protocolVersion: number;
}

export interface CompactHistoryRequest {
  sessionIds?: string[];
  minRetainedTerm?: number;
}
export interface CompactHistoryResult {
  compactedSessionIds: string[];
  prunedRetiredHosts: number;
  removedStages: number;
}

export interface DeleteSessionResult {
  deleted: boolean;
  sessionId: string;
  removedStages: number;
}

export interface BrainSessionSummary {
  hasPendingQueue: boolean;
  hasOpenToolCall: boolean;
  needsContinuation: boolean;
  hasActiveBgWatcher: boolean;
  hasActiveHold?: boolean;
  stageCount: number;
  head: number;
  compactedBeforeIndex?: number;
  messageCount: number;
  firstMessage?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface BrainSessionInfo {
  sessionId: string;
  branchId: string;
  config: Record<string, any>;
  summary?: BrainSessionSummary;
}
export interface BrainRecoveryView extends BrainSessionInfo {
  compactedBaseConfig?: Record<string, any>;
  compactedBeforeIndex?: number;
  createdIndex?: number;
  index: number;
  history: { head: number; entries: unknown[] };
  stages: CommittedStage[];
  queue: QueueView;
  leadership: BrainLeadership;
}

/** Consensus or local single-node Brain stage store contract. */
export interface BrainStageStore extends StageStore {
  leadership(): Promise<BrainLeadership>;
  bindHost(request: HostActivationRequest): Promise<HostActivation>;
  renewHost?(ownerToken: string, leaseTtlMs?: number): Promise<HostActivation>;
  retireHost(ownerToken: string): Promise<void>;
  compactHistory?(request: CompactHistoryRequest, ownerToken: string): Promise<CompactHistoryResult>;
  getNodesRegistry?(): Promise<ReplicatedNodesRegistry>;
  upsertNode?(
    node: NodeConfig,
    ownerToken: string,
    opts?: { preserveApproval?: boolean; requireTokenMatch?: boolean },
  ): Promise<ReplicatedNodesRegistry>;
  deleteNode?(name: string, ownerToken: string): Promise<ReplicatedNodesRegistry>;
  setBootstrapInvites?(
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry>;
  importNodesIfEmpty?(
    nodes: NodeConfig[],
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapPort?: number,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry>;
  replaceNodesRegistry?(
    request: ReplaceNodesRegistryRequest,
    ownerToken: string,
  ): Promise<ReplicatedNodesRegistry>;
  getCredentialsRegistry?(): Promise<ReplicatedCredentialsRegistry>;
  importCredentialsIfEmpty?(
    credentials: EncryptedCredentialRecord[],
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry>;
  upsertCredential?(
    request: CredentialUpsertRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry>;
  deleteCredential?(
    request: CredentialDeleteRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry>;
  listSessions(): Promise<BrainSessionInfo[]>;
  createSession(sessionId: string, config: Record<string, any>, ownerToken: string): Promise<BrainSessionInfo>;
  deleteSession?(sessionId: string, ownerToken: string, branchId?: string): Promise<DeleteSessionResult>;
  recoveryView(sessionId: string): Promise<BrainRecoveryView>;
  applied(after: number, signal?: AbortSignal): AsyncGenerator<any>;
}

/** Client for the durable Brain consensus service. */
export class HttpStageStore implements BrainStageStore {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: HttpStageStoreOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl =
      options.fetchImpl ??
      createEnvHecatosFetch({
        caFile: options.caFile,
        clientCertFile: options.clientCertFile,
        clientKeyFile: options.clientKeyFile,
        includeClientCert: true,
      });
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts?: { conflictOnCapabilityGate?: boolean },
  ): Promise<T | undefined> {
    const backoffMs = [50, 100, 200, 400];
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...(this.options.bearerToken ? { authorization: `Bearer ${this.options.bearerToken}` } : {}),
          ...init.headers,
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 429 && attempt < backoffMs.length) {
        await response.body?.cancel().catch(() => {});
        const base = backoffMs[attempt];
        const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(base * 0.4)));
        await new Promise((resolve) => setTimeout(resolve, base + jitter));
        continue;
      }
      if (response.status === 404) return undefined;
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        value = {};
      }
      if (
        response.status === 409 ||
        (opts?.conflictOnCapabilityGate &&
          typeof value === "object" &&
          value !== null &&
          (value as { code?: unknown }).code === "CAPABILITY_NOT_CLUSTER_WIDE")
      ) {
        throw new StageConflictError(JSON.stringify(value));
      }
      if (!response.ok) throw new Error(`stage service HTTP ${response.status}: ${JSON.stringify(value)}`);
      return value as T;
    }
  }

  async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
    const value = await this.request<{ receipt: StageReceipt }>(
      "/v1/stages",
      {
        method: "POST", body: JSON.stringify({ stage, expectedHead, ownerToken }),
      },
      { conflictOnCapabilityGate: true },
    );
    if (!value?.receipt || value.receipt.stageId !== stage.stageId || !Number.isSafeInteger(value.receipt.index)
      || !Number.isSafeInteger(value.receipt.term) || !Number.isSafeInteger(value.receipt.head)) {
      throw new Error("invalid stage commit receipt");
    }
    if (stage.kind === "queue_take" && (value.receipt.queueEffect?.kind !== "take"
      || !Array.isArray(value.receipt.queueEffect.items))) throw new Error("invalid queue take receipt");
    if (stage.kind === "queue_migrate_events" && (value.receipt.queueEffect?.kind !== "migrate_events"
      || !Array.isArray(value.receipt.queueEffect.items))) throw new Error("invalid event migration receipt");
    if (stage.kind === "queue_clear" && (value.receipt.queueEffect?.kind !== "clear"
      || !Array.isArray(value.receipt.queueEffect.steering)
      || !Array.isArray(value.receipt.queueEffect.followUp))) throw new Error("invalid queue clear receipt");
    return value.receipt;
  }

  async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    return this.request<CommittedStage>(`/v1/stages/${encodeURIComponent(stageId)}`,
      ownerToken === undefined ? {} : { headers: { "x-stage-owner-token": ownerToken } });
  }

  private branchPath(sessionId: string, branchId: string): string {
    return `/v1/sessions/${encodeURIComponent(sessionId)}/branches/${encodeURIComponent(branchId)}`;
  }

  async readHistory(sessionId: string, branchId: string): Promise<{ head: number; entries: unknown[] }> {
    const value = await this.request<{ head: number; entries: unknown[] }>(`${this.branchPath(sessionId, branchId)}/history`);
    if (!value || !Number.isSafeInteger(value.head) || !Array.isArray(value.entries)) throw new Error("invalid stage history response");
    return value;
  }

  async readStages(sessionId: string, branchId: string): Promise<CommittedStage[]> {
    const value = await this.request<{ stages: CommittedStage[] }>(`${this.branchPath(sessionId, branchId)}/stages`);
    if (!value || !Array.isArray(value.stages)) throw new Error("invalid stage list response");
    return value.stages;
  }

  async readQueue(sessionId: string, branchId: string): Promise<QueueView> {
    const value = await this.request<QueueView>(`${this.branchPath(sessionId, branchId)}/queue`);
    const validEntries = (entries: unknown[]): boolean => entries.every((item) =>
      typeof item === "object" && item !== null
      && typeof (item as { itemId?: unknown }).itemId === "string"
      && typeof (item as { message?: { role?: unknown } }).message?.role === "string");
    if (!value || !Number.isSafeInteger(value.head) || !Array.isArray(value.steer)
      || !Array.isArray(value.followUp) || !Array.isArray(value.nextTurn) || !Array.isArray(value.events)
      || !validEntries(value.steer) || !validEntries(value.followUp) || !validEntries(value.nextTurn) || !validEntries(value.events)
      || !value.modes || !["all", "one-at-a-time"].includes(value.modes.steer)
      || !["all", "one-at-a-time"].includes(value.modes.followUp)
      || typeof value.modesInitialized?.steer !== "boolean"
      || typeof value.modesInitialized?.followUp !== "boolean") {
      throw new Error("invalid stage queue response");
    }
    return value;
  }

  async leadership(): Promise<BrainLeadership> {
    const value = await this.request<BrainLeadership>("/v1/cluster/leadership");
    if (!value || value.protocolVersion !== 2 || !value.capabilities?.includes("host-activation-v1") || !Number.isSafeInteger(value.appliedIndex)
      || typeof value.clusterId !== "string" || typeof value.replicaId !== "string") throw new Error("invalid Brain leadership response");
    return value;
  }

  async bindHost(request: HostActivationRequest): Promise<HostActivation> {
    const value = await this.request<{ activation: HostActivation }>("/v1/host-activations", { method: "POST", body: JSON.stringify(request) });
    const a = value?.activation;
    if (!a?.ownerToken || a.hostInstanceId !== request.hostInstanceId || a.clusterId !== request.clusterId
      || a.replicaId !== request.replicaId || a.term !== request.term || a.leadershipIndex !== request.leadershipIndex
      || !Number.isSafeInteger(a.activationIndex)) throw new Error("invalid Host activation receipt");
    return a;
  }
  async renewHost(ownerToken: string, leaseTtlMs?: number): Promise<HostActivation> {
    const value = await this.request<{ activation: HostActivation }>("/v1/host-activations/renew", {
      method: "POST",
      body: JSON.stringify({ ownerToken, ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}) }),
    });
    if (!value?.activation || !Number.isSafeInteger(value.activation.activationIndex)) {
      throw new Error("invalid Host lease renewal receipt");
    }
    return value.activation;
  }
  async retireHost(ownerToken: string): Promise<void> {
    await this.request("/v1/host-activations/retire", { method: "POST", body: JSON.stringify({ ownerToken }) });
  }
  async compactHistory(request: CompactHistoryRequest, ownerToken: string): Promise<CompactHistoryResult> {
    const value = await this.request<CompactHistoryResult>("/v1/compaction", {
      method: "POST",
      body: JSON.stringify({ ...request, ownerToken }),
    });
    if (!value || !Array.isArray(value.compactedSessionIds)) {
      throw new Error("invalid compaction response");
    }
    return value;
  }
  async getNodesRegistry(): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry");
    if (!value || !Array.isArray(value.nodes) || !Array.isArray(value.bootstrapInvites)) {
      throw new Error("invalid nodes registry response");
    }
    return value;
  }
  async upsertNode(
    node: NodeConfig,
    ownerToken: string,
    opts?: { preserveApproval?: boolean; requireTokenMatch?: boolean },
  ): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry/upsert", {
      method: "POST",
      body: JSON.stringify({
        node,
        ownerToken,
        ...(opts?.preserveApproval ? { preserveApproval: true } : {}),
        ...(opts?.requireTokenMatch ? { requireTokenMatch: true } : {}),
      }),
    });
    if (!value || !Array.isArray(value.nodes)) throw new Error("invalid nodes upsert response");
    return value;
  }
  async deleteNode(name: string, ownerToken: string): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry/delete", {
      method: "POST",
      body: JSON.stringify({ name, ownerToken }),
    });
    if (!value || !Array.isArray(value.nodes)) throw new Error("invalid nodes delete response");
    return value;
  }
  async setBootstrapInvites(
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry/invites", {
      method: "POST",
      body: JSON.stringify({
        bootstrapInvites,
        ...(bootstrapInviteExpiries && Object.keys(bootstrapInviteExpiries).length > 0
          ? { bootstrapInviteExpiries }
          : {}),
        ownerToken,
      }),
    });
    if (!value || !Array.isArray(value.bootstrapInvites)) throw new Error("invalid invites update response");
    return value;
  }
  async importNodesIfEmpty(
    nodes: NodeConfig[],
    bootstrapInvites: string[],
    ownerToken: string,
    bootstrapPort?: number,
    bootstrapInviteExpiries?: Record<string, number>,
  ): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry/import", {
      method: "POST",
      body: JSON.stringify({
        nodes,
        bootstrapInvites,
        ...(bootstrapInviteExpiries && Object.keys(bootstrapInviteExpiries).length > 0
          ? { bootstrapInviteExpiries }
          : {}),
        ...(bootstrapPort && bootstrapPort > 0 ? { bootstrapPort } : {}),
        ownerToken,
      }),
    });
    if (!value || !Array.isArray(value.nodes)) throw new Error("invalid nodes import response");
    return value;
  }
  async replaceNodesRegistry(
    request: ReplaceNodesRegistryRequest,
    ownerToken: string,
  ): Promise<ReplicatedNodesRegistry> {
    const value = await this.request<ReplicatedNodesRegistry>("/v1/nodes-registry/replace", {
      method: "POST",
      body: JSON.stringify({
        expectedNodesVersion: request.expectedNodesVersion,
        nodes: request.nodes,
        bootstrapInvites: request.bootstrapInvites,
        ...(request.bootstrapInviteExpiries && Object.keys(request.bootstrapInviteExpiries).length > 0
          ? { bootstrapInviteExpiries: request.bootstrapInviteExpiries }
          : {}),
        ...(request.bootstrapPort && request.bootstrapPort > 0 ? { bootstrapPort: request.bootstrapPort } : {}),
        ownerToken,
      }),
    });
    if (!value || !Array.isArray(value.nodes)) throw new Error("invalid nodes replace response");
    return value;
  }

  async getCredentialsRegistry(): Promise<ReplicatedCredentialsRegistry> {
    const value = await this.request<ReplicatedCredentialsRegistry>("/v1/credentials-registry");
    if (!value || !Array.isArray(value.credentials)) {
      throw new Error("invalid credentials registry response");
    }
    return value;
  }

  async importCredentialsIfEmpty(
    credentials: EncryptedCredentialRecord[],
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    const value = await this.request<ReplicatedCredentialsRegistry>("/v1/credentials-registry/import", {
      method: "POST",
      body: JSON.stringify({ credentials, ownerToken }),
    });
    if (!value || !Array.isArray(value.credentials)) {
      throw new Error("invalid credentials import response");
    }
    return value;
  }

  async upsertCredential(
    request: CredentialUpsertRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    const value = await this.request<ReplicatedCredentialsRegistry>("/v1/credentials-registry/upsert", {
      method: "POST",
      body: JSON.stringify({
        expectedRecordVersion: request.expectedRecordVersion,
        record: request.record,
        ownerToken,
      }),
    });
    if (!value || !Array.isArray(value.credentials)) {
      throw new Error("invalid credentials upsert response");
    }
    return value;
  }

  async deleteCredential(
    request: CredentialDeleteRequest,
    ownerToken: string,
  ): Promise<ReplicatedCredentialsRegistry> {
    const value = await this.request<ReplicatedCredentialsRegistry>("/v1/credentials-registry/delete", {
      method: "POST",
      body: JSON.stringify({
        providerId: request.providerId,
        expectedRecordVersion: request.expectedRecordVersion,
        ownerToken,
      }),
    });
    if (!value || !Array.isArray(value.credentials)) {
      throw new Error("invalid credentials delete response");
    }
    return value;
  }

  async listSessions(): Promise<BrainSessionInfo[]> {
    const value = await this.request<{ sessions: BrainSessionInfo[] }>("/v1/sessions");
    if (!value || !Array.isArray(value.sessions)) throw new Error("invalid Brain session list");
    return value.sessions;
  }

  async createSession(sessionId: string, config: Record<string, any>, ownerToken: string): Promise<BrainSessionInfo> {
    const value = await this.request<{ session: BrainSessionInfo }>("/v1/sessions", {
      method: "POST", body: JSON.stringify({ sessionId, branchId: "main", config, ownerToken }),
    });
    if (!value?.session || value.session.sessionId !== sessionId) throw new Error("missing Brain session creation receipt");
    return value.session;
  }

  async deleteSession(sessionId: string, ownerToken: string, branchId = "main"): Promise<DeleteSessionResult> {
    const value = await this.request<DeleteSessionResult>(`/v1/sessions/${encodeURIComponent(sessionId)}/delete`, {
      method: "POST",
      body: JSON.stringify({ branchId, ownerToken }),
    });
    if (!value || typeof value.deleted !== "boolean") throw new Error("invalid Brain session delete response");
    return value;
  }

  async compactContext(
    sessionId: string,
    branchId: string,
    expectedHead: number,
    pruneUpToIndex: number,
    summaryStage: Stage,
    ownerToken: string,
  ): Promise<CompactContextResult> {
    const value = await this.request<CompactContextResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/compact-context`,
      {
        method: "POST",
        body: JSON.stringify({ branchId, expectedHead, pruneUpToIndex, summaryStage, ownerToken }),
      },
      { conflictOnCapabilityGate: true },
    );
    if (!value?.receipt || value.receipt.stageId !== summaryStage.stageId || !Number.isSafeInteger(value.receipt.head)) {
      throw new Error("invalid Brain context compaction response");
    }
    return value;
  }

  async recoveryView(sessionId: string): Promise<BrainRecoveryView> {
    const value = await this.request<BrainRecoveryView>(`/v1/sessions/${encodeURIComponent(sessionId)}/recovery-view`);
    if (value === undefined) throw new Error(`unknown session: ${sessionId}`);
    if (value.sessionId !== sessionId || !Array.isArray(value.stages)
      || !Array.isArray(value.history?.entries) || !value.config) throw new Error("invalid Brain recovery view");
    return value;
  }

  /** Snapshot fallback and incremental entries use the same consumer and may be redelivered. */
  async *applied(after: number, signal?: AbortSignal): AsyncGenerator<any> {
    const response = await this.fetchImpl(`${this.baseUrl}/v1/applied?after=${after}`, {
      headers: this.options.bearerToken ? { authorization: `Bearer ${this.options.bearerToken}` } : {},
      redirect: "error",
      signal,
    });
    if (!response.ok || !response.body) throw new Error(`Brain applied stream HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          if (line.trim()) yield JSON.parse(line);
        }
        if (done) { if (pending.trim()) yield JSON.parse(pending); return; }
      }
    } finally { await reader.cancel().catch(() => {}); }
  }
}

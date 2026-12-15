import { join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { BrainLeadership, ReplicatedCredentialsRegistry } from "./http-stage-store.ts";
import {
  FileCredentialStore,
  loadCredentialsMasterKey,
  RaftCredentialStore,
  ReadOnlyClusterFallbackCredentialStore,
  type CredentialsMasterKey,
} from "./credentials/index.ts";
import {
  createPiAiLlmProvider,
  type LlmProvider,
} from "./llm-provider.ts";
import type { ReplicaRuntime } from "./replica-runtime.ts";
import type { BrainHostOptions, HostedSession } from "./host.ts";

export type CredentialMode = "raft" | "readonly-cluster" | "local-file" | "custom";

export interface HostCredentialsContext {
  readonly options: BrainHostOptions;
  readonly runtime: ReplicaRuntime;
  readonly agentDir: string;
  readonly sessions: Map<string, HostedSession>;
  isStopped(): boolean;
  getIncarnationEpoch(): number;
  report(error: unknown, sessionId?: string): void;
}

export class HostCredentialsController {
  private static readonly MAX_CAPABILITIES_RETRY_ATTEMPTS = 5;

  private llmProvider?: LlmProvider;
  private llmProviderMode?: CredentialMode;
  private credentialStore?: CredentialStore;
  private credentialsMasterKey?: CredentialsMasterKey;
  private raftCredentialStore?: RaftCredentialStore;
  private raftCredentialsHydrated = false;
  private raftCredentialsHydrating?: Promise<void>;
  private observedRemoteLeader = false;
  private capabilitiesRetryTimer?: ReturnType<typeof setTimeout>;
  private capabilitiesRetryAttempts = 0;

  constructor(private readonly ctx: HostCredentialsContext) {}

  isMultiNodeCluster(info?: BrainLeadership): boolean {
    if (this.observedRemoteLeader || this.ctx.runtime.observedRemoteLeader) return true;
    if (!info) return false;
    if ((info.clusterSize ?? 1) > 1) return true;
    if ((info.peerHostUrls?.length ?? 0) > 1) return true;
    if (info.role === "follower") return true;
    return false;
  }

  ensureCredentialsKeyLoaded(): CredentialsMasterKey | undefined {
    if (!this.credentialsMasterKey) {
      this.credentialsMasterKey = loadCredentialsMasterKey(this.ctx.options.credentialsEnv ?? process.env);
    }
    return this.credentialsMasterKey;
  }

  getRaftCredentialStore(): RaftCredentialStore | undefined {
    return this.raftCredentialStore;
  }

  getCredentialMode(): CredentialMode | undefined {
    return this.llmProviderMode;
  }

  async listCredentialInfo(signal?: AbortSignal): Promise<readonly CredentialInfo[]> {
    await this.resolveLlmProvider();
    return this.credentialStore?.list({ signal }) ?? [];
  }

  private readonlyClusterErrorCode(): string {
    if (this.llmProviderMode !== "readonly-cluster") {
      return "provider_credentials_not_managed";
    }
    return this.ensureCredentialsKeyLoaded()
      ? "provider_credentials_cluster_capability_required"
      : "provider_credentials_cluster_key_required";
  }

  async setApiKey(providerId: string, apiKey: string, signal?: AbortSignal): Promise<void> {
    await this.resolveLlmProvider();
    if (!this.credentialStore || (this.llmProviderMode !== "local-file" && this.llmProviderMode !== "raft")) {
      throw new Error(this.readonlyClusterErrorCode());
    }
    await this.credentialStore.modify(providerId, async (current: Credential | undefined) => {
      if (current?.type === "oauth") throw new Error("provider_credentials_oauth_present");
      return { type: "api_key", key: apiKey };
    }, { signal });
  }

  async deleteCredential(providerId: string, signal?: AbortSignal): Promise<"deleted" | "missing" | "wrong_type"> {
    await this.resolveLlmProvider();
    if (!this.credentialStore || (this.llmProviderMode !== "local-file" && this.llmProviderMode !== "raft")) {
      throw new Error(this.readonlyClusterErrorCode());
    }
    if (this.llmProviderMode === "raft" && this.raftCredentialStore) {
      return this.raftCredentialStore.deleteApiKey(providerId, { signal });
    }
    if (this.credentialStore instanceof FileCredentialStore) {
      return this.credentialStore.deleteApiKey(providerId, { signal });
    }
    const current = await this.credentialStore.read(providerId, { signal });
    if (!current) return "missing";
    if (current.type !== "api_key") return "wrong_type";
    await this.credentialStore.delete(providerId, { signal });
    return "deleted";
  }

  applyCredentialsRegistry(reg: ReplicatedCredentialsRegistry, index: number): void {
    this.raftCredentialStore?.applyRegistry(reg, index);
  }

  stop(): void {
    this.clearCapabilitiesRetryTimer();
    this.raftCredentialStore?.stop();
  }

  resetForReconcile(info?: BrainLeadership): void {
    this.clearCapabilitiesRetryTimer();
    this.raftCredentialStore?.stop();
    this.raftCredentialsHydrated = false;
    this.raftCredentialsHydrating = undefined;
    if (info && this.isMultiNodeCluster(info)) {
      this.observedRemoteLeader = true;
    }
  }

  async reconcileOnLeaderReady(info: BrainLeadership): Promise<void> {
    if (this.ctx.options.llmProvider) return;
    const masterKey = this.ensureCredentialsKeyLoaded();
    if (masterKey && info.capabilities?.includes("credentials-registry-v1") && typeof this.ctx.options.store.getCredentialsRegistry === "function") {
      await this.resolveLlmProvider(info);
      await this.hydrateRaftCredentialsOnce();
    } else if (this.isMultiNodeCluster(info)) {
      // Ensure multi-node hosts without active Raft credentials fail closed to readonly-cluster (P1-2).
      if (this.llmProviderMode === "local-file") {
        this.llmProvider = undefined;
        this.llmProviderMode = undefined;
      }
      await this.resolveLlmProvider(info);
    }
  }

  maybeUpgradeFromReadOnly(leadership?: BrainLeadership): void {
    const caps = leadership?.capabilities;
    if (
      this.llmProviderMode === "readonly-cluster" &&
      leadership &&
      caps?.includes("credentials-registry-v1")
    ) {
      void this.handleCapabilitiesChanged(leadership).catch((error) => {
        if (!this.ctx.isStopped()) this.ctx.report(error);
      });
    }
  }

  hydrateRaftCredentialsOnce(): Promise<void> {
    if (this.raftCredentialsHydrated || !this.raftCredentialStore) return Promise.resolve();
    if (this.raftCredentialsHydrating) return this.raftCredentialsHydrating;
    const store = this.raftCredentialStore;
    const epoch = this.ctx.getIncarnationEpoch();
    const task = store
      .hydrate()
      .then(() => {
        if (!this.ctx.isStopped() && epoch === this.ctx.getIncarnationEpoch() && this.raftCredentialStore === store) {
          this.raftCredentialsHydrated = true;
        }
      })
      .finally(() => {
        if (this.raftCredentialsHydrating === task) {
          this.raftCredentialsHydrating = undefined;
        }
      });
    this.raftCredentialsHydrating = task;
    return task;
  }

  clearCapabilitiesRetryTimer(): void {
    if (this.capabilitiesRetryTimer) {
      clearTimeout(this.capabilitiesRetryTimer);
      this.capabilitiesRetryTimer = undefined;
    }
    this.capabilitiesRetryAttempts = 0;
  }

  private scheduleCapabilitiesRetry(epoch: number, token: string): void {
    if (this.capabilitiesRetryTimer) return;
    if (
      this.ctx.isStopped() ||
      !this.ctx.runtime.executable ||
      epoch !== this.ctx.getIncarnationEpoch() ||
      this.ctx.runtime.ownerToken !== token
    ) {
      return;
    }
    if (this.capabilitiesRetryAttempts >= HostCredentialsController.MAX_CAPABILITIES_RETRY_ATTEMPTS) {
      return;
    }
    const baseMs =
      typeof this.ctx.options.capabilitiesRetryBaseMs === "number" &&
      Number.isFinite(this.ctx.options.capabilitiesRetryBaseMs) &&
      this.ctx.options.capabilitiesRetryBaseMs > 0
        ? Math.floor(this.ctx.options.capabilitiesRetryBaseMs)
        : 1_000;
    const attempt = this.capabilitiesRetryAttempts++;
    const delay = baseMs * 2 ** attempt;
    const timer = setTimeout(() => {
      if (this.capabilitiesRetryTimer === timer) {
        this.capabilitiesRetryTimer = undefined;
      }
      void (async () => {
        try {
          if (
            this.ctx.isStopped() ||
            !this.ctx.runtime.executable ||
            epoch !== this.ctx.getIncarnationEpoch() ||
            this.ctx.runtime.ownerToken !== token
          ) {
            return;
          }
          const latestInfo = this.ctx.runtime.leadership;
          if (!latestInfo) return;
          await this.handleCapabilitiesChanged(latestInfo);
        } catch (error) {
          if (!this.ctx.isStopped()) this.ctx.report(error);
        }
      })();
    }, delay);
    timer.unref?.();
    this.capabilitiesRetryTimer = timer;
  }

  async handleCapabilitiesChanged(info: BrainLeadership): Promise<void> {
    if (this.ctx.isStopped() || !this.ctx.runtime.executable || !this.ctx.runtime.ownerToken) return;
    const epoch = this.ctx.getIncarnationEpoch();
    const token = this.ctx.runtime.ownerToken;
    if (
      !this.ctx.options.llmProvider &&
      info.capabilities?.includes("credentials-registry-v1") &&
      typeof this.ctx.options.store.getCredentialsRegistry === "function"
    ) {
      const masterKey = this.ensureCredentialsKeyLoaded();
      if (masterKey) {
        try {
          const provider = await this.resolveLlmProvider(info);
          if (this.ctx.isStopped() || epoch !== this.ctx.getIncarnationEpoch() || this.ctx.runtime.ownerToken !== token) return;
          this.clearCapabilitiesRetryTimer();
          for (const hosted of this.ctx.sessions.values()) {
            hosted.session.setLlmProvider(provider);
          }
        } catch (error) {
          if (
            !this.ctx.isStopped() &&
            this.ctx.runtime.executable &&
            epoch === this.ctx.getIncarnationEpoch() &&
            this.ctx.runtime.ownerToken === token
          ) {
            this.scheduleCapabilitiesRetry(epoch, token);
          }
          throw error;
        }
      }
    }
  }

  async resolveLlmProvider(leadershipInfo: BrainLeadership | undefined = this.ctx.runtime.leadership): Promise<LlmProvider> {
    if (this.ctx.options.llmProvider) {
      this.llmProvider = this.ctx.options.llmProvider;
      this.llmProviderMode = "custom";
      this.credentialStore = undefined;
      return this.llmProvider;
    }
    const epoch = this.ctx.getIncarnationEpoch();
    const token = this.ctx.runtime.ownerToken;
    const isStillCurrent = () =>
      !this.ctx.isStopped() &&
      epoch === this.ctx.getIncarnationEpoch() &&
      this.ctx.runtime.ownerToken === token;
    const masterKey = this.ensureCredentialsKeyLoaded();
    const caps = leadershipInfo?.capabilities;
    const supportsRaftCreds = Boolean(
      typeof this.ctx.options.store.getCredentialsRegistry === "function" &&
      caps?.includes("credentials-registry-v1"),
    );
    // Never downgrade an active Raft credential provider to writable local-file on a transient leadership poll gap (P1-2).
    if (this.llmProvider && this.llmProviderMode === "raft" && masterKey && !leadershipInfo) {
      return this.llmProvider;
    }
    const desiredMode: "raft" | "readonly-cluster" | "local-file" =
      masterKey && supportsRaftCreds
        ? "raft"
        : this.isMultiNodeCluster(leadershipInfo)
          ? "readonly-cluster"
          : "local-file";
    if (this.llmProvider && this.llmProviderMode === desiredMode) {
      if (desiredMode === "raft" && this.ctx.runtime.executable && !this.raftCredentialsHydrated) {
        await this.hydrateRaftCredentialsOnce();
      }
      return this.llmProvider;
    }
    const authPath = join(this.ctx.agentDir, "auth.json");
    let nextProvider: LlmProvider;
    let nextCredentialStore: CredentialStore;
    if (desiredMode === "raft") {
      this.raftCredentialStore ??= new RaftCredentialStore({
        store: this.ctx.options.store,
        masterKey: masterKey!,
        getClusterId: () => this.ctx.runtime.leadership?.clusterId,
        getOwnerToken: () => this.ctx.runtime.ownerToken,
        isExecutable: () => this.ctx.runtime.executable,
        assertDispatchReady: async () => {
          await this.ctx.runtime.assertBackendReady();
          this.ctx.runtime.assertExecution();
        },
        localFallbackPath: authPath,
      });
      nextProvider = await createPiAiLlmProvider({
        agentDir: this.ctx.agentDir,
        credentials: this.raftCredentialStore,
      });
      nextCredentialStore = this.raftCredentialStore;
      if (!isStillCurrent()) return nextProvider;
      if (this.ctx.runtime.executable) {
        await this.hydrateRaftCredentialsOnce();
      }
    } else if (desiredMode === "readonly-cluster") {
      const fallback = new FileCredentialStore(authPath);
      nextCredentialStore = new ReadOnlyClusterFallbackCredentialStore(fallback);
      nextProvider = await createPiAiLlmProvider({
        agentDir: this.ctx.agentDir,
        credentials: nextCredentialStore,
      });
    } else {
      nextCredentialStore = new FileCredentialStore(authPath);
      nextProvider = await createPiAiLlmProvider({ agentDir: this.ctx.agentDir, credentials: nextCredentialStore });
    }
    if (!isStillCurrent()) return nextProvider;
    this.llmProvider = nextProvider;
    this.llmProviderMode = desiredMode;
    this.credentialStore = nextCredentialStore;
    if (desiredMode === "raft") {
      for (const hosted of this.ctx.sessions.values()) {
        hosted.session.setLlmProvider(nextProvider);
      }
    }
    return this.llmProvider;
  }
}

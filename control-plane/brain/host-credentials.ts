import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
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
import {
  discoverProviderModels,
  getBuiltinProviderManagementInfo,
  isValidContextWindow,
  isValidMaxTokens,
  isValidProviderId,
  validateBaseUrl,
  type CustomProviderDiscoveryInput,
  type CustomProviderDiscoveryResult,
  type CustomProviderInput,
  type CustomProviderModelInput,
  type CustomProviderSummary,
} from "./provider-management.ts";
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
  private modelsQueue: Promise<void> = Promise.resolve();
  private modelsGeneration = 0;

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

  private enqueueModels<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.modelsQueue.then(fn, fn);
    this.modelsQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private modelsFilePath(): string {
    return join(this.ctx.agentDir, "models.json");
  }

  private async readModelsFile(): Promise<{
    exists: boolean;
    rawText?: string;
    root: Record<string, unknown>;
    providers: Record<string, Record<string, unknown>>;
  }> {
    const path = this.modelsFilePath();
    let rawText: string;
    try {
      rawText = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { exists: false, root: {}, providers: Object.create(null) };
      }
      throw new Error("models_config_corrupt");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error("models_config_corrupt");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("models_config_corrupt");
    }
    const root = { ...(parsed as Record<string, unknown>) };
    const providersObj: Record<string, Record<string, unknown>> = Object.create(null);
    if (root.providers !== undefined) {
      if (!root.providers || typeof root.providers !== "object" || Array.isArray(root.providers)) {
        throw new Error("models_config_corrupt");
      }
      for (const [key, value] of Object.entries(root.providers as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("models_config_corrupt");
        }
        providersObj[key] = value as Record<string, unknown>;
      }
    }
    return { exists: true, rawText, root, providers: providersObj };
  }

  private async writeModelsFileAtomic(root: Record<string, unknown>): Promise<void> {
    await mkdir(this.ctx.agentDir, { recursive: true, mode: 0o700 });
    const target = this.modelsFilePath();
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify(root, null, 2)}\n`;
    try {
      await writeFile(tmp, serialized, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  private async restoreModelsFileSnapshot(exists: boolean, rawText: string | undefined): Promise<void> {
    const target = this.modelsFilePath();
    if (!exists) {
      await unlink(target).catch(() => {});
      return;
    }
    if (rawText === undefined) return;
    await mkdir(this.ctx.agentDir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.rollback.tmp`;
    try {
      await writeFile(tmp, rawText, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, target);
    } catch {
      await unlink(tmp).catch(() => {});
    }
  }

  private sanitizeModelInput(raw: unknown): CustomProviderModelInput | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) return undefined;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
    const reasoning = typeof rec.reasoning === "boolean" ? rec.reasoning : undefined;
    let input: ("text" | "image")[] | undefined;
    if (Array.isArray(rec.input)) {
      const deduped: ("text" | "image")[] = [];
      for (const modality of rec.input) {
        if ((modality === "text" || modality === "image") && !deduped.includes(modality)) {
          deduped.push(modality);
        }
      }
      if (deduped.length > 0) input = deduped;
    }
    const contextWindow = isValidContextWindow(rec.contextWindow) ? rec.contextWindow : undefined;
    let maxTokens = isValidMaxTokens(rec.maxTokens) ? rec.maxTokens : undefined;
    if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) {
      maxTokens = undefined;
    }
    return {
      id,
      ...(name ? { name } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(input ? { input } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  }

  private serializeModelInput(model: CustomProviderModelInput): Record<string, unknown> {
    const contextWindow = isValidContextWindow(model.contextWindow) ? model.contextWindow : undefined;
    let maxTokens = isValidMaxTokens(model.maxTokens) ? model.maxTokens : undefined;
    if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) {
      maxTokens = undefined;
    }
    return {
      id: model.id,
      ...(model.name ? { name: model.name } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(Array.isArray(model.input) && model.input.length > 0 ? { input: [...model.input] } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  }

  async listCustomProviders(): Promise<CustomProviderSummary[]> {
    let providers: Record<string, Record<string, unknown>>;
    try {
      ({ providers } = await this.readModelsFile());
    } catch {
      return [];
    }
    const out: CustomProviderSummary[] = [];
    for (const providerId of Object.keys(providers)) {
      if (!Object.hasOwn(providers, providerId)) continue;
      if (!isValidProviderId(providerId) || getBuiltinProviderManagementInfo(providerId)) continue;
      const cfg = providers[providerId];
      const models: CustomProviderModelInput[] = [];
      if (Array.isArray(cfg.models)) {
        for (const item of cfg.models) {
          const sanitized = this.sanitizeModelInput(item);
          if (sanitized) models.push(sanitized);
        }
      }
      const name = typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : undefined;
      const api = typeof cfg.api === "string" && cfg.api.trim() ? cfg.api.trim() : undefined;
      const baseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim() ? cfg.baseUrl.trim() : undefined;
      out.push({
        providerId,
        ...(name ? { name } : {}),
        ...(api ? { api } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        models,
      });
    }
    return out;
  }

  private async reloadLocalLlmProviderLocked(): Promise<void> {
    if (!this.credentialStore || this.llmProviderMode !== "local-file") return;
    const epoch = this.ctx.getIncarnationEpoch();
    const token = this.ctx.runtime.ownerToken;
    const gen = ++this.modelsGeneration;
    const nextProvider = await createPiAiLlmProvider({
      agentDir: this.ctx.agentDir,
      credentials: this.credentialStore,
    });
    if (
      this.ctx.isStopped() ||
      epoch !== this.ctx.getIncarnationEpoch() ||
      this.ctx.runtime.ownerToken !== token ||
      this.llmProviderMode !== "local-file" ||
      gen !== this.modelsGeneration
    ) {
      return;
    }
    this.llmProvider = nextProvider;
    for (const hosted of this.ctx.sessions.values()) {
      hosted.session.setLlmProvider(nextProvider);
    }
  }

  private async setApiKeyUnlocked(providerId: string, apiKey: string, signal?: AbortSignal): Promise<void> {
    if (!this.credentialStore || (this.llmProviderMode !== "local-file" && this.llmProviderMode !== "raft")) {
      throw new Error(this.readonlyClusterErrorCode());
    }
    await this.credentialStore.modify(providerId, async (current: Credential | undefined) => {
      if (current?.type === "oauth") throw new Error("provider_credentials_oauth_present");
      return { type: "api_key", key: apiKey };
    }, { signal });
  }

  private async deleteCredentialUnlocked(providerId: string, signal?: AbortSignal): Promise<"deleted" | "missing" | "wrong_type"> {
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

  private async resolveLlmProviderOrCorruptModels(): Promise<LlmProvider> {
    try {
      return await this.resolveLlmProvider();
    } catch (error) {
      await this.readModelsFile();
      throw error;
    }
  }

  async setApiKey(providerId: string, apiKey: string, signal?: AbortSignal): Promise<void> {
    if (getBuiltinProviderManagementInfo(providerId)) {
      await this.resolveLlmProvider();
      await this.setApiKeyUnlocked(providerId, apiKey, signal);
      return;
    }
    await this.enqueueModels(async () => {
      await this.resolveLlmProviderOrCorruptModels();
      const { providers } = await this.readModelsFile();
      if (!Object.hasOwn(providers, providerId)) {
        throw new Error("provider_not_supported");
      }
      await this.setApiKeyUnlocked(providerId, apiKey, signal);
    });
  }

  async deleteCredential(providerId: string, signal?: AbortSignal): Promise<"deleted" | "missing" | "wrong_type"> {
    if (getBuiltinProviderManagementInfo(providerId)) {
      await this.resolveLlmProvider();
      return this.deleteCredentialUnlocked(providerId, signal);
    }
    return this.enqueueModels(async () => {
      await this.resolveLlmProviderOrCorruptModels();
      const { providers } = await this.readModelsFile();
      if (!Object.hasOwn(providers, providerId)) {
        throw new Error("provider_not_supported");
      }
      return this.deleteCredentialUnlocked(providerId, signal);
    });
  }

  private async readCustomProviderDiscoveryTarget(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<{ api: string; baseUrl: string; apiKey?: string }> {
    if (getBuiltinProviderManagementInfo(providerId)) {
      throw new Error("provider_not_supported");
    }
    await this.resolveLlmProviderOrCorruptModels();
    if (this.llmProviderMode !== "local-file") {
      throw new Error("custom_providers_local_only");
    }
    const snapshot = await this.readModelsFile();
    if (!Object.hasOwn(snapshot.providers, providerId)) {
      throw new Error("custom_provider_not_found");
    }
    const entry = snapshot.providers[providerId];
    const api = typeof entry.api === "string" ? entry.api.trim() : "";
    const baseUrl = validateBaseUrl(entry.baseUrl);
    if (!api) throw new Error("unsupported_api");
    if (!baseUrl) throw new Error("invalid_base_url");
    let apiKey: string | undefined;
    const stored = await this.credentialStore?.read(providerId, { signal });
    if (stored && stored.type === "api_key" && typeof stored.key === "string" && stored.key.trim()) {
      apiKey = stored.key.trim();
    }
    return { api, baseUrl, ...(apiKey ? { apiKey } : {}) };
  }

  async discoverCustomProviderModels(
    input: CustomProviderDiscoveryInput,
    signal?: AbortSignal,
    fetchFn?: typeof fetch,
  ): Promise<CustomProviderDiscoveryResult> {
    if ("providerId" in input) {
      const target = await this.readCustomProviderDiscoveryTarget(input.providerId, signal);
      return discoverProviderModels({ ...target, signal, fetchFn });
    }
    await this.resolveLlmProviderOrCorruptModels();
    if (this.llmProviderMode !== "local-file") {
      throw new Error("custom_providers_local_only");
    }
    return discoverProviderModels({
      api: input.api,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      signal,
      fetchFn,
    });
  }

  async saveCustomProvider(
    input: CustomProviderInput,
    signal?: AbortSignal,
    fetchFn?: typeof fetch,
  ): Promise<CustomProviderDiscoveryResult> {
    if (getBuiltinProviderManagementInfo(input.providerId)) {
      throw new Error("provider_id_reserved");
    }
    let resolvedModels = input.models;
    let truncated: boolean | undefined;
    if (resolvedModels.length === 0) {
      // Fail-fast checks + upstream model discovery happen outside modelsQueue so slow I/O never blocks other writes.
      await this.resolveLlmProviderOrCorruptModels();
      if (this.llmProviderMode !== "local-file") {
        throw new Error("custom_providers_local_only");
      }
      const discovered = await discoverProviderModels({
        api: input.api,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        signal,
        fetchFn,
      });
      resolvedModels = discovered.models;
      truncated = discovered.truncated;
    }
    await this.enqueueModels(async () => {
      await this.resolveLlmProviderOrCorruptModels();
      if (this.llmProviderMode !== "local-file") {
        throw new Error("custom_providers_local_only");
      }
      const snapshot = await this.readModelsFile();
      const nextProviders: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(snapshot.providers)) {
        if (Object.hasOwn(snapshot.providers, k)) nextProviders[k] = v;
      }
      nextProviders[input.providerId] = {
        ...(input.name ? { name: input.name } : {}),
        api: input.api,
        baseUrl: input.baseUrl,
        models: resolvedModels.map((m) => this.serializeModelInput(m)),
      };
      const nextRoot: Record<string, unknown> = {
        ...snapshot.root,
        providers: Object.fromEntries(Object.entries(nextProviders)),
      };
      await this.writeModelsFileAtomic(nextRoot);
      if (input.apiKey) {
        try {
          await this.setApiKeyUnlocked(input.providerId, input.apiKey, signal);
        } catch (error) {
          await this.restoreModelsFileSnapshot(snapshot.exists, snapshot.rawText);
          throw error;
        }
      }
      await this.reloadLocalLlmProviderLocked();
    });
    return truncated ? { models: resolvedModels, truncated: true } : { models: resolvedModels };
  }

  async refreshCustomProviderModels(
    providerId: string,
    signal?: AbortSignal,
    fetchFn?: typeof fetch,
  ): Promise<CustomProviderDiscoveryResult> {
    // Phase 1 & 2 (outside modelsQueue): read current target + stored key and fetch upstream models.
    const target = await this.readCustomProviderDiscoveryTarget(providerId, signal);
    const discovered = await discoverProviderModels({ ...target, signal, fetchFn });

    // Phase 3 (inside modelsQueue): re-verify provider still exists and endpoint did not change, then commit.
    let mergedModels: CustomProviderModelInput[] = discovered.models;
    await this.enqueueModels(async () => {
      await this.resolveLlmProviderOrCorruptModels();
      if (this.llmProviderMode !== "local-file") {
        throw new Error("custom_providers_local_only");
      }
      const snapshot = await this.readModelsFile();
      if (!Object.hasOwn(snapshot.providers, providerId)) {
        throw new Error("custom_provider_not_found");
      }
      const current = snapshot.providers[providerId];
      const currentApi = typeof current.api === "string" ? current.api.trim() : "";
      const currentBaseUrl = validateBaseUrl(current.baseUrl);
      if (currentApi !== target.api || currentBaseUrl !== target.baseUrl) {
        throw new Error("custom_provider_changed");
      }
      const existingById = new Map<string, CustomProviderModelInput>();
      if (Array.isArray(current.models)) {
        for (const rawModel of current.models) {
          const sanitized = this.sanitizeModelInput(rawModel);
          if (sanitized) existingById.set(sanitized.id, sanitized);
        }
      }
      mergedModels = discovered.models.map((m) => {
        const existing = existingById.get(m.id);
        const reasoning = typeof existing?.reasoning === "boolean" ? existing.reasoning : m.reasoning;
        const input = existing?.input && existing.input.length > 0 ? [...existing.input] : m.input;
        let contextWindow = existing?.contextWindow ?? m.contextWindow;
        let maxTokens = existing?.maxTokens ?? m.maxTokens;
        if (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow) {
          if (existing?.contextWindow !== undefined && existing?.maxTokens === undefined) {
            maxTokens = undefined;
          } else if (existing?.maxTokens !== undefined && existing?.contextWindow === undefined) {
            contextWindow = undefined;
          } else {
            maxTokens = undefined;
          }
        }
        return {
          id: m.id,
          ...(m.name ? { name: m.name } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(input ? { input } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        };
      });
      const nextProviders: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(snapshot.providers)) {
        if (Object.hasOwn(snapshot.providers, k)) nextProviders[k] = v;
      }
      nextProviders[providerId] = {
        ...current,
        models: mergedModels.map((m) => this.serializeModelInput(m)),
      };
      const nextRoot: Record<string, unknown> = {
        ...snapshot.root,
        providers: Object.fromEntries(Object.entries(nextProviders)),
      };
      await this.writeModelsFileAtomic(nextRoot);
      await this.reloadLocalLlmProviderLocked();
    });
    return discovered.truncated ? { models: mergedModels, truncated: true } : { models: mergedModels };
  }

  async deleteCustomProvider(providerId: string, signal?: AbortSignal): Promise<"deleted" | "missing"> {
    if (getBuiltinProviderManagementInfo(providerId)) {
      throw new Error("provider_not_supported");
    }
    return this.enqueueModels(async () => {
      await this.resolveLlmProviderOrCorruptModels();
      if (this.llmProviderMode !== "local-file") {
        throw new Error("custom_providers_local_only");
      }
      const snapshot = await this.readModelsFile();
      if (!Object.hasOwn(snapshot.providers, providerId)) {
        return "missing";
      }
      const nextProviders: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(snapshot.providers)) {
        if (Object.hasOwn(snapshot.providers, k) && k !== providerId) {
          nextProviders[k] = v;
        }
      }
      const nextRoot: Record<string, unknown> = {
        ...snapshot.root,
        providers: Object.fromEntries(Object.entries(nextProviders)),
      };
      await this.writeModelsFileAtomic(nextRoot);
      try {
        await this.deleteCredentialUnlocked(providerId, signal);
      } catch {
        // Provider definition is already removed; best-effort cleanup of stored API key.
      }
      await this.reloadLocalLlmProviderLocked();
      return "deleted";
    });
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
    const startModelsGen = this.modelsGeneration;
    const isIncarnationCurrent = () =>
      !this.ctx.isStopped() &&
      epoch === this.ctx.getIncarnationEpoch() &&
      this.ctx.runtime.ownerToken === token;
    const isStillCurrent = () => isIncarnationCurrent() && startModelsGen === this.modelsGeneration;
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
      if (!isStillCurrent()) {
      return isIncarnationCurrent() && this.llmProvider ? this.llmProvider : nextProvider;
    }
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
    if (!isStillCurrent()) {
      return isIncarnationCurrent() && this.llmProvider ? this.llmProvider : nextProvider;
    }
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

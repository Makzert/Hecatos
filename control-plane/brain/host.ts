import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  activateManagedGatewaySession,
  attachManagedGatewaySession,
  getSharedGatewayServices,
  hasActiveGatewayActivityForSession,
  notifyCommandSlotSettled,
  restoreManagedGatewayReservations,
} from "../node-gateway.ts";
import { assembleHecatosSystemPrompt, DEFAULT_BASE_PROMPT } from "../hecatos-context.ts";
import { sleep } from "../gateway/execution-policy.ts";
import { callNode, exitAllRuntimeContexts } from "../gateway/node-client.ts";
import { getNode } from "../gateway/nodes-config.ts";
import { registerHecatosGatewayTools } from "../gateway/tools/index.ts";
import { HecatosToolRegistry } from "../runtime/tool-contract.ts";
import { BRAIN_INTERNAL_CUSTOM_TOKEN, BrainSession, type ManualCompactionResult } from "./brain-session.ts";
import { validateCompactionInstructions } from "./context-budget.ts";
import { createBrainHostServer } from "./host-server.ts";
export { createBrainHostServer };
import { parseHostArgs, runBrainHostMain } from "./host-cli.ts";
export { parseHostArgs };
import { HostNodesController } from "./host-nodes.ts";
import { HostCredentialsController, type CredentialMode } from "./host-credentials.ts";
import {
  finalizeAndRetireHostSubagent,
  finalizeAndRetireHostSubagentOnReconciliation,
  isSubagentClosing as checkSubagentClosing,
  reconciliationLaneContext,
  runHostSubagentBatch,
  type HostSubagentsContext,
  type PendingSubagentRetireHint,
  type SubagentRetireOutcomeHint,
  type SubagentRetireResult,
} from "./host-subagents.ts";
import {
  captureHostSessionState,
  compactEligibleHostHistory,
  createHostSessionNow,
  DEFAULT_HOST_TOOLS,
  deleteHostSession,
  disposeAllHostSessions,
  disposeSingleHostSession,
  ensureHostSessionLoaded,
  evictIdleHostSessions,
  isUserSessionId,
  parseDefaultModelRef,
  resolveHostSessionModel,
  RUNTIME_SETTINGS_SESSION_ID,
  sameDefaultModelRef,
  tryParseDefaultModelRef,
  validateSessionTitle,
  VALID_THINKING_LEVELS,
  withSessionPin,
  type DefaultModelRef,
  type HostLifecycleContext,
  type HostLifecycleState,
} from "./host-lifecycle.ts";
import { hasReplicatedStageStore, LeaderActivationUnavailableError } from "./host-mcp-sync.ts";
import { CommittedProjection, committedMessageReceipt, formalMessageId } from "./committed-projection.ts";
import {
  applyHostFact,
  finalizeConfirmedHostRecoveryCalls,
  findErrorCause,
  hasFailedTakeoverTail,
  reconcileHostBgRetentionHolds,
  shouldContinueHistory,
} from "./host-recovery.ts";
import type {
  BrainLeadership,
  BrainRecoveryView,
  BrainSessionInfo,
  BrainStageStore,
  DeleteSessionResult,
} from "./http-stage-store.ts";
import {
  isMcpExecSessionInFlight,
  isMcpInternalSessionId,
  OperatorInputError,
  reconcileMcpExecSession,
  withMcpNodeLock,
} from "./mcp-fencing.ts";
import type { RaftCredentialStore } from "./credentials/index.ts";
import type { LlmProvider } from "./llm-provider.ts";
import {
  getBuiltinProviderManagementInfo,
  listBuiltinProviderManagementInfo,
  listSupportedCustomApis,
  type CustomProviderDiscoveryInput,
  type CustomProviderDiscoveryResult,
  type CustomProviderInput,
} from "./provider-management.ts";
import { NodeOutcomeUnknownError, registerSessionExecution, registerSessionStageCoordinator, unregisterSessionStageCoordinator, sessionIsRecovering, setSessionRecovering, withNodeFenceToken } from "./managed-runtime.ts";
import { toolInvocations } from "./tool-invocations.ts";
import { buildRecoveryContext } from "./recovery-context.ts";
import { clearOriginalRecoveryCalls, getOriginalRecoveryCalls, recoveryOperations, setOriginalRecoveryCalls } from "./recovery-actions.ts";
import {
  confirmStage,
  StageCommitUnavailableError,
  StageConflictError,
  stageHash,
  type Stage,
  type StageStore,
} from "./stage-store.ts";
import { AppliedFeed, type AppliedFact } from "./applied-feed.ts";
import { ReplicaRuntime, type ReplicaRuntimeOptions } from "./replica-runtime.ts";
import { StageCoordinator, StageHeadConflictError } from "./stage-coordinator.ts";
import { runDetachedSubagentContext } from "../subagents/detached-context.ts";
import {
  reconcileSubagentOnTakeover,
  registerManagedSubagentHost,
} from "../subagents/managed-runner.ts";
import { createSubagentGateHandler, createSubagentTurnTransform } from "../subagents/gate.ts";
import { createSubagentToolDefinition } from "../subagents/tool.ts";
import { createSessionPlanToolDefinition } from "./session-plan.ts";
import {
  isInternalSessionId,
  isSubagentSessionId,
  type ManagedSubagentConfigMeta,
  type SubagentTaskOutcome,
  type ValidatedSubagentTask,
} from "../subagents/types.ts";

const RECOVERY_SAFE_CONFIG_FIELDS = new Set(["modelRef", "thinkingLevel", "title"]);
const STALE_OWNER_CONFLICT_RE = /stale (?:owner|execution) token|host activation lease has expired/i;

export interface CatalogModelEntry {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  vision: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

function formatCatalogModel(model: Model<Api>): CatalogModelEntry {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: Boolean(model.reasoning),
    vision: Array.isArray(model.input) && model.input.includes("image"),
    ...(typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0
      ? { contextWindow: model.contextWindow }
      : {}),
    ...(typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) && model.maxTokens > 0
      ? { maxTokens: model.maxTokens }
      : {}),
  };
}

export interface HostedSession {
  session: BrainSession;
  projection: CommittedProjection;
  coordinator: StageCoordinator;
  token: string;
  createdAtIndex: number;
  lastCompactedPublishedIndex?: number;
  setOriginalCalls(calls: Iterable<string>): void;
  cleanupRegistrations(): void;
  retire(): void;
  unsubscribe(): void;
  draining?: Promise<void>;
  drainRequested?: boolean;
  recoveringTransport?: Promise<void>;
  activating?: Promise<void>;
  dismissing?: boolean;
  compacting?: boolean;
  pendingOutcome?: NodeOutcomeUnknownError;
  receiptTimer?: ReturnType<typeof setTimeout>;
  receiptAttempts?: number;
  receiptBlocked?: boolean;
}

export interface BrainHostOptions {
  store: BrainStageStore;
  identity?: ReplicaRuntimeOptions;
  cwd?: string;
  agentDir?: string;
  llmProvider?: LlmProvider;
  /** Explicitly permit controller-local file tools (node_upload/node_download/node_update). Default false (cluster-safe). */
  allowLocalResources?: boolean;
  configureSession?: (session: BrainSession) => void;
  onError?: (error: unknown) => void;
  /** Consensus API URL -> that replica's Brain-host API URL. */
  peerHosts?: Record<string, string>;
  /** Periodic FSM history compaction interval in ms (default 60s; 0 disables periodic timer). */
  compactionIntervalMs?: number;
  /** Periodic background retry interval in ms for unresolved cluster /mcp slots (default 15s; 0 disables). */
  mcpReconcileIntervalMs?: number;
  /** Maximum hot user sessions kept loaded in Host RAM before LRU eviction (default 64). */
  maxHotSessions?: number;
  /** Idle duration in ms before an eligible hot user session is unloaded from RAM (default 15m). */
  idleSessionUnloadMs?: number;
  /** Maximum durable user sessions retained in Raft before oldest idle ones are auto-deleted (default 200; 0 disables). */
  maxUserSessions?: number;
  /** Optional per-session hot message threshold triggering auto compaction_checkpoint (default: unbounded; token threshold only). */
  maxHotMessages?: number;
  /** Number of recent messages preserved during auto compaction_checkpoint (default 20 when maxHotMessages is unbounded). */
  keepRecentMessages?: number;
  /** Optional env map override for HECATOS_CREDENTIALS_KEY / HECATOS_CREDENTIALS_KEY_FILE (defaults to process.env). */
  credentialsEnv?: NodeJS.ProcessEnv;
  /** Base retry delay in ms for transient capability-change credential upgrades (default 1000). */
  capabilitiesRetryBaseMs?: number;
}

/** A replica-local Pi host; every machine runs one, only the verified leader executes. */
export class ManagedBrainHost {
  readonly runtime: ReplicaRuntime;
  readonly sessions = new Map<string, HostedSession>();
  readonly sessionCatalog = new Map<string, BrainSessionInfo>();
  private readonly loadingSessions = new Map<string, Promise<HostedSession>>();
  private readonly sessionLastActive = new Map<string, number>();
  private readonly sessionSubscribers = new Map<string, number>();
  private readonly activeSessionOps = new Map<string, number>();
  private readonly deletingSessions = new Set<string>();
  private readonly deletedPublishClaims = new Map<string, string>();
  private readonly lifecycleState: HostLifecycleState = { lastCompactedTerm: 0 };
  private reconciliation = Promise.resolve();
  readonly appliedFeed = new AppliedFeed();
  private appliedAbort?: AbortController;
  private appliedTask?: Promise<void>;
  private reconcileTimer?: ReturnType<typeof setTimeout>;
  private reconcileAttempts = 0;
  private compactionTimer?: ReturnType<typeof setInterval>;
  private mcpReconcileTimer?: ReturnType<typeof setInterval>;
  private mcpReconciling?: Promise<void>;
  private readonly unresolvedMcpSessions = new Set<string>();
  private defaultModelRef: DefaultModelRef | null = null;
  private settingsSyncedKey?: string;
  private settingsSessionKnownKey?: string;
  private settingsHydrating?: Promise<void>;
  private settingsWriteVersion = 0;
  private settingsQueue: Promise<void> = Promise.resolve();
  private incarnationEpoch = 0;
  private listeners = new Set<(event: unknown) => void>();
  private readonly sequences = new Map<string, number>();
  readonly closingSubagents = new Set<string>();
  private readonly recoveringBySession = new Map<string, Promise<void>>();
  private readonly subagentErrors = new Map<string, unknown>();
  private readonly pendingSubagentRetireHints = new Map<string, PendingSubagentRetireHint>();
  private unregisterSubagentHost?: () => void;
  private stopRoleListener?: () => void;
  private stopCapabilitiesListener?: () => void;
  private stopped = false;
  private readonly cwd: string;
  private readonly agentDir: string;
  private readonly nodes: HostNodesController;
  private readonly credentials: HostCredentialsController;
  private readonly lifecycleCtx: HostLifecycleContext;
  private readonly subagentsCtx: HostSubagentsContext;

  constructor(readonly options: BrainHostOptions) {
    this.runtime = new ReplicaRuntime(options.store, 3000, options.identity);
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.agentDir = options.agentDir ?? join(homedir(), ".pi", "agent");
    this.nodes = new HostNodesController({
      store: options.store,
      runtime: this.runtime,
      agentDir: options.agentDir,
    });
    this.credentials = new HostCredentialsController({
      options,
      runtime: this.runtime,
      agentDir: this.agentDir,
      sessions: this.sessions,
      isStopped: () => this.stopped,
      getIncarnationEpoch: () => this.incarnationEpoch,
      report: (error, sessionId) => this.report(error, sessionId),
    });
    this.lifecycleCtx = {
      cwd: this.cwd,
      options,
      runtime: this.runtime,
      sessions: this.sessions,
      sessionCatalog: this.sessionCatalog,
      loadingSessions: this.loadingSessions,
      sessionLastActive: this.sessionLastActive,
      sessionSubscribers: this.sessionSubscribers,
      activeSessionOps: this.activeSessionOps,
      deletingSessions: this.deletingSessions,
      deletedPublishClaims: this.deletedPublishClaims,
      closingSubagents: this.closingSubagents,
      recoveringBySession: this.recoveringBySession,
      subagentErrors: this.subagentErrors,
      pendingSubagentRetireHints: this.pendingSubagentRetireHints,
      appliedFeed: this.appliedFeed,
      state: this.lifecycleState,
      isStopped: () => this.stopped,
      getIncarnationEpoch: () => this.incarnationEpoch,
      claimSessionDeletedPublish: (sessionId, activationId) => this.claimSessionDeletedPublish(sessionId, activationId),
      clearSessionDeletedClaim: (sessionId) => this.clearSessionDeletedClaim(sessionId),
      touchSession: (sessionId) => this.touchSession(sessionId),
      syncCatalogConfig: (sessionId, config, branchId) => this.syncCatalogConfig(sessionId, config, branchId),
      nextSequence: (sessionId) => this.nextSequence(sessionId),
      resolveLlmProvider: () => this.credentials.resolveLlmProvider(),
      getDefaultModelRef: () => this.getDefaultModelRef(),
      buildSession: (view, token) => this.buildSession(view, token),
      activate: (hosted, takeover, options) => this.activate(hosted, takeover, options),
      publish: (event) => this.publish(event),
      report: (error, sessionId) => this.report(error, sessionId),
      maybeUpgradeFromReadOnly: (leadership) => this.credentials.maybeUpgradeFromReadOnly(leadership),
    };
    this.subagentsCtx = {
      cwd: this.cwd,
      store: options.store,
      runtime: this.runtime,
      sessions: this.sessions,
      closingSubagents: this.closingSubagents,
      recoveringBySession: this.recoveringBySession,
      subagentErrors: this.subagentErrors,
      pendingSubagentRetireHints: this.pendingSubagentRetireHints,
      isStopped: () => this.stopped,
      getReconciliation: () => this.reconciliation,
      setReconciliation: (next) => { this.reconciliation = next; },
      ensureSubagentDriverRegistered: () => this.ensureSubagentDriverRegistered(),
      createSession: (config, sessionId, signal) => this.createSession(config, sessionId, signal),
      admit: (sessionId, text, operationId, timestamp, lane, images) =>
        this.admit(sessionId, text, operationId, timestamp, lane, images),
      syncCatalogConfig: (sessionId, config, branchId) => this.syncCatalogConfig(sessionId, config, branchId),
      publish: (event) => this.publish(event),
      requestReconcile: () => this.requestReconcile(),
      scheduleReceiptRecovery: (hosted) => this.scheduleReceiptRecovery(hosted),
    };
  }

  private nextSequence(sessionId: string): number {
    const sequence = (this.sequences.get(sessionId) ?? 0) + 1;
    this.sequences.set(sessionId, sequence);
    return sequence;
  }

  private claimSessionDeletedPublish(sessionId: string, activationId: string): boolean {
    if (this.deletedPublishClaims.get(sessionId) === activationId) {
      return false;
    }
    if (this.deletedPublishClaims.has(sessionId)) {
      this.deletedPublishClaims.delete(sessionId);
    }
    this.deletedPublishClaims.set(sessionId, activationId);
    while (this.deletedPublishClaims.size > 1024) {
      const oldest = this.deletedPublishClaims.keys().next().value;
      if (oldest === undefined) break;
      this.deletedPublishClaims.delete(oldest);
    }
    return true;
  }

  private clearSessionDeletedClaim(sessionId: string): void {
    this.deletedPublishClaims.delete(sessionId);
  }

  private touchSession(sessionId: string): void {
    if (this.sessions.has(sessionId) || this.sessionCatalog.has(sessionId)) {
      this.sessionLastActive.set(sessionId, Date.now());
    }
  }

  private syncCatalogConfig(sessionId: string, config: Record<string, any>, branchId = "main"): void {
    const existing = this.sessionCatalog.get(sessionId);
    this.sessionCatalog.set(sessionId, {
      ...(existing ?? { sessionId, branchId }),
      config: structuredClone(config),
    });
  }

  hasKnownSession(sessionId: string): boolean {
    return this.sessions.has(sessionId) || this.sessionCatalog.has(sessionId);
  }

  acquireSessionSubscriber(sessionId: string): () => void {
    this.touchSession(sessionId);
    this.sessionSubscribers.set(sessionId, (this.sessionSubscribers.get(sessionId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const prev = this.sessionSubscribers.get(sessionId) ?? 0;
      if (prev <= 1) this.sessionSubscribers.delete(sessionId);
      else this.sessionSubscribers.set(sessionId, prev - 1);
      this.touchSession(sessionId);
    };
  }

  async ensureSessionLoaded(sessionId: string): Promise<HostedSession> {
    return ensureHostSessionLoaded(this.lifecycleCtx, sessionId);
  }

  /** Safely unload idle user sessions from Host RAM without deleting Raft history (P0-3). */
  async evictIdleHotSessions(): Promise<string[]> {
    return evictIdleHostSessions(this.lifecycleCtx);
  }

  async deleteSession(sessionId: string): Promise<DeleteSessionResult> {
    return deleteHostSession(this.lifecycleCtx, sessionId);
  }

  /** Capture runtime/config synchronously, with the same clock as SSE events. */
  captureState(sessionId: string, branchHead?: number, fallbackConfig?: Record<string, any>) {
    return captureHostSessionState(this.lifecycleCtx, sessionId, branchHead, fallbackConfig);
  }

  getRaftCredentialStore(): RaftCredentialStore | undefined {
    return this.credentials.getRaftCredentialStore();
  }

  getCredentialMode(): CredentialMode | undefined {
    return this.credentials.getCredentialMode();
  }

  async providerStatus(): Promise<{
    credentialMode: CredentialMode | undefined;
    writable: boolean;
    customProvidersWritable: boolean;
    providers: unknown[];
    presets: readonly unknown[];
    supportedApis: readonly string[];
  }> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    const storedCredentials = await this.credentials.listCredentialInfo();
    const catalog = await this.catalog() as { modelList?: Array<{ provider: string }> };
    const customProviders = await this.credentials.listCustomProviders();
    const credentialMode = this.credentials.getCredentialMode();
    const writable = credentialMode === "local-file" || credentialMode === "raft";
    const customProvidersWritable = credentialMode === "local-file";
    const storedByProvider = new Map(storedCredentials.map(({ providerId, type }) => [providerId, type]));
    const modelCounts = new Map<string, number>();
    for (const model of catalog.modelList ?? []) {
      modelCounts.set(model.provider, (modelCounts.get(model.provider) ?? 0) + 1);
    }
    const configuredBuiltins = listBuiltinProviderManagementInfo()
      .filter(({ providerId }) => storedByProvider.has(providerId) || (modelCounts.get(providerId) ?? 0) > 0)
      .map(({ providerId, apiKeySupported }) => {
        const credentialType = storedByProvider.get(providerId) ?? null;
        return {
          providerId,
          kind: "builtin" as const,
          credentialType,
          configured: credentialType !== null,
          writable: writable && apiKeySupported && credentialType !== "oauth",
          modelCount: modelCounts.get(providerId) ?? 0,
        };
      });
    const customEntries = customProviders.map((custom) => {
      const credentialType = storedByProvider.get(custom.providerId) ?? null;
      return {
        providerId: custom.providerId,
        kind: "custom" as const,
        ...(custom.name ? { name: custom.name } : {}),
        ...(custom.api ? { api: custom.api } : {}),
        ...(custom.baseUrl ? { baseUrl: custom.baseUrl } : {}),
        models: custom.models,
        credentialType,
        configured: credentialType !== null,
        writable: writable && credentialType !== "oauth",
        modelCount: modelCounts.get(custom.providerId) ?? custom.models.length,
      };
    });
    return {
      credentialMode,
      writable,
      customProvidersWritable,
      providers: [...configuredBuiltins, ...customEntries],
      presets: listBuiltinProviderManagementInfo(),
      supportedApis: listSupportedCustomApis(),
    };
  }

  async setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    const builtin = getBuiltinProviderManagementInfo(providerId);
    if (builtin && !builtin.apiKeySupported) throw new Error("provider_not_supported");
    await this.credentials.setApiKey(providerId, apiKey);
  }

  async deleteProviderCredential(providerId: string): Promise<"deleted" | "missing" | "wrong_type"> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    const builtin = getBuiltinProviderManagementInfo(providerId);
    if (builtin && !builtin.apiKeySupported) throw new Error("provider_not_supported");
    return this.credentials.deleteCredential(providerId);
  }

  async saveCustomProvider(input: CustomProviderInput, signal?: AbortSignal): Promise<CustomProviderDiscoveryResult> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    return this.credentials.saveCustomProvider(input, signal);
  }

  async deleteCustomProvider(providerId: string): Promise<"deleted" | "missing"> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    return this.credentials.deleteCustomProvider(providerId);
  }

  async discoverCustomProviderModels(
    input: CustomProviderDiscoveryInput,
    signal?: AbortSignal,
  ): Promise<CustomProviderDiscoveryResult> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    return this.credentials.discoverCustomProviderModels(input, signal);
  }

  async refreshCustomProviderModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<CustomProviderDiscoveryResult> {
    this.runtime.assertExecution();
    await this.runtime.assertBackendReady();
    return this.credentials.refreshCustomProviderModels(providerId, signal);
  }

  private isSubagentClosing(id: string, hosted?: HostedSession): boolean {
    return checkSubagentClosing(this.subagentsCtx, id, hosted);
  }

  private ensureSubagentDriverRegistered(): void {
    this.unregisterSubagentHost ??= registerManagedSubagentHost({
      hasParentSession: (parentSessionId) => this.sessions.has(parentSessionId),
      runSubagentBatch: (parentSessionId, parentToolCallId, tasks, signal, onUpdate) =>
        this.runSubagentBatch(parentSessionId, parentToolCallId, tasks, signal, onUpdate),
    });
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(event: unknown): void {
    const e = event as { type?: unknown; sessionId?: unknown } | null;
    if (e && typeof e === "object" && typeof e.sessionId === "string" && isSubagentSessionId(e.sessionId) && e.type !== "subagent_lifecycle") {
      return;
    }
    for (const listener of this.listeners) listener(event);
  }

  private updateSessionRecovering(
    sessionId: string,
    next: boolean,
    expected?: Parameters<typeof setSessionRecovering>[2],
  ): void {
    const prev = sessionIsRecovering(sessionId);
    setSessionRecovering(sessionId, next, expected);
    const after = sessionIsRecovering(sessionId);
    if (
      prev !== after &&
      !this.stopped &&
      this.runtime.executable &&
      Boolean(this.runtime.activationId) &&
      isUserSessionId(sessionId)
    ) {
      this.publish({
        type: "recovery_state_changed",
        clusterId: this.runtime.leadership?.clusterId,
        leadership: this.runtime.activationId,
        sessionId,
        index: this.sessions.get(sessionId)?.projection.index ?? 0,
        sequence: this.nextSequence(sessionId),
        recovering: after,
      });
    }
  }

  private report(error: unknown, sessionId?: string): void {
    this.options.onError?.(error);
    this.publish({
      type: "host_error",
      error: error instanceof Error ? error.message : String(error),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  private reportSession(hosted: HostedSession, error: unknown): void {
    const id = hosted.session.sessionId;
    if (this.stopped || this.sessions.get(id) !== hosted || this.runtime.ownerToken !== hosted.token) return;
    if (this.isSubagentClosing(id, hosted)) return;
    const unknown = findErrorCause(error, NodeOutcomeUnknownError) ?? hosted.pendingOutcome;
    if (unknown) {
      if (!hosted.recoveringTransport && !this.recoveringBySession.has(id)) {
        this.publish({
          type: "operation_unknown",
          sessionId: id,
          leadership: this.runtime.activationId,
          operationRef: unknown.operationRef,
        });
        const epoch = this.incarnationEpoch;
        const recovery = this.reconciliation.then(() => this.recoverTransport(hosted, unknown, epoch));
        this.reconciliation = recovery.catch((failure) => {
          if (!this.stopped && epoch === this.incarnationEpoch) {
            this.runtime.close();
            this.report(failure, id);
            this.requestReconcile();
          }
        });
        hosted.recoveringTransport = recovery;
        this.recoveringBySession.set(id, recovery);
        void recovery.catch(() => {}).finally(() => {
          if (hosted.recoveringTransport === recovery) hosted.recoveringTransport = undefined;
          if (this.recoveringBySession.get(id) === recovery) this.recoveringBySession.delete(id);
          const currentHosted = this.sessions.get(id);
          if (currentHosted?.drainRequested && !this.stopped) {
            void runDetachedSubagentContext(() => this.drain(currentHosted)).catch((err) =>
              this.reportSession(currentHosted, err),
            );
          }
        });
      }
      return;
    }
    const unavailable = findErrorCause(error, StageCommitUnavailableError);
    const headConflict = findErrorCause(error, StageHeadConflictError);
    if (isSubagentSessionId(id) && !unavailable && !headConflict) {
      this.subagentErrors.set(id, error);
    }
    this.report(error, id);
    if (unavailable) this.scheduleReceiptRecovery(hosted);
    if (headConflict) {
      this.runtime.close();
      this.requestReconcile();
    }
  }

  private scheduleReceiptRecovery(hosted: HostedSession): void {
    const id = hosted.session.sessionId;
    if (this.closingSubagents.has(id) || hosted.receiptTimer || this.stopped || this.sessions.get(id) !== hosted) return;
    hosted.receiptBlocked = true;
    const epoch = this.incarnationEpoch;
    const current = () => !this.stopped && !this.closingSubagents.has(id) && epoch === this.incarnationEpoch && this.sessions.get(id) === hosted && this.runtime.ownerToken === hosted.token;
    const delay = Math.min(3000, 250 * 2 ** Math.min(hosted.receiptAttempts ?? 0, 4));
    hosted.receiptTimer = setTimeout(() => {
      hosted.receiptTimer = undefined;
      const task = this.reconciliation.then(() =>
        reconciliationLaneContext.run(true, async () => {
          if (!current()) return;
          this.runtime.assertExecution();
          if (this.closingSubagents.has(id)) return;
          if (isSubagentSessionId(id) && this.isSubagentClosing(id, hosted)) {
            const saved = this.pendingSubagentRetireHints.get(id);
            const meta = hosted.projection.config?.subagent;
            await finalizeAndRetireHostSubagentOnReconciliation(
              this.subagentsCtx,
              id,
              saved?.parentSessionId ?? meta?.parentSessionId ?? "",
              saved?.outcomeHint ?? {
                startedAt: meta?.createdAt ?? Date.now(),
                maxTurns: meta?.maxTurns ?? 12,
              },
            );
            hosted.receiptAttempts = 0;
            return;
          }
          if (hosted.session.isStreaming || hosted.compacting) {
            this.scheduleReceiptRecovery(hosted);
            return;
          }
          if (this.isSubagentClosing(id, hosted)) return;
          await this.resume(id, { forceTakeover: false });
          hosted.receiptAttempts = 0;
        }),
      );
      this.reconciliation = task.catch((error) => {
        if (!current()) return;
        hosted.receiptAttempts = (hosted.receiptAttempts ?? 0) + 1;
        this.report(error, id);
        if (error instanceof StageHeadConflictError) {
          this.runtime.close();
          this.requestReconcile();
        } else {
          this.scheduleReceiptRecovery(hosted);
        }
      });
    }, delay);
    hosted.receiptTimer.unref();
  }

  private async recoverTransport(hosted: HostedSession, error: NodeOutcomeUnknownError, epoch: number): Promise<void> {
    const id = hosted.session.sessionId;
    const current = () => !this.stopped && !this.isSubagentClosing(id, hosted) && this.incarnationEpoch === epoch && this.runtime.ownerToken === hosted.token;
    if (!current() || this.sessions.get(id) !== hosted) return;
    const operations = recoveryOperations(hosted.projection.stages, id);
    const original = operations.find((item) => item.operationRef === error.operationRef);
    const control = operations.filter((item) => item.toolCallId === error.toolCallId).at(-1);
    if (original && control && original.callInstanceId !== control.callInstanceId) {
      // This closes only the recovery RPC's own call, never the original business operation.
      const message = {
        role: "toolResult",
        toolCallId: error.toolCallId,
        callInstanceId: control.callInstanceId,
        toolName: control.toolName ?? "recovery",
        content: [{ type: "text", text: JSON.stringify({ status: "unknown", operationRef: original.operationRef }) }],
        details: { outcomeUnknown: true, operationRef: original.operationRef },
        isError: false,
        timestamp: hosted.projection.index,
      };
      await hosted.coordinator.commit(id, "main", "tool_result", message, message, `${id}:control-unknown:${control.callInstanceId}`);
    }
    if (!current() || this.sessions.get(id) !== hosted) return;
    disposeSingleHostSession(this.lifecycleCtx, id, hosted, { preserveReservations: true, clearTracking: false });
    const view = await this.options.store.recoveryView(id);
    if (!current()) return;
    const restored = await this.buildSession(view, hosted.token);
    if (!current()) {
      disposeSingleHostSession(this.lifecycleCtx, id, restored, { preserveReservations: true, clearTracking: false });
      return;
    }
    restoreManagedGatewayReservations(id, restored.projection.stages, {
      activationId: this.runtime.activationId,
      complete: true,
      head: view.history.head,
    });
    await this.activate(restored, true);
  }

  async start(): Promise<void> {
    this.stopped = false;
    // Fail closed immediately on malformed HECATOS_CREDENTIALS_KEY / HECATOS_CREDENTIALS_KEY_FILE permissions.
    if (!this.options.llmProvider) {
      this.credentials.ensureCredentialsKeyLoaded();
    }
    this.nodes.enterClusterModeOnStart();
    try {
      this.ensureSubagentDriverRegistered();
      this.stopRoleListener = this.runtime.onChange((info) => {
        this.requestReconcile(info);
      });
      this.stopCapabilitiesListener = this.runtime.onCapabilitiesChanged((info) => {
        void this.credentials.handleCapabilitiesChanged(info).catch((error) => {
          if (!this.stopped) this.report(error);
        });
      });
      const compactMs = this.options.compactionIntervalMs ?? 60_000;
      if (compactMs > 0) {
        this.compactionTimer = setInterval(() => {
          void this.compactEligibleHistory();
        }, compactMs);
        this.compactionTimer.unref();
      }
      const mcpReconcileMs = this.options.mcpReconcileIntervalMs ?? 15_000;
      if (mcpReconcileMs > 0) {
        this.mcpReconcileTimer = setInterval(() => {
          void this.reconcileUnresolvedMcpSessions();
        }, mcpReconcileMs);
        this.mcpReconcileTimer.unref();
      }
      await this.runtime.start();
      this.nodes.syncClusterModeAfterStart(this.runtime.leadership);
      await this.reconciliation;
    } catch (error) {
      this.nodes.leaveClusterMode();
      throw error;
    }
  }

  markMcpSessionUnresolved(sessionId: string): void {
    if (isMcpInternalSessionId(sessionId)) {
      this.unresolvedMcpSessions.add(sessionId);
    }
  }

  clearUnresolvedMcpSession(sessionId: string): void {
    this.unresolvedMcpSessions.delete(sessionId);
  }

  /** Periodic background retry for unresolved `runtime:mcp-exec:*` slots after node recovery (H-6). */
  async reconcileUnresolvedMcpSessions(): Promise<void> {
    if (this.mcpReconciling) return this.mcpReconciling;
    if (this.stopped || !this.runtime.executable || !this.runtime.ownerToken || this.unresolvedMcpSessions.size === 0) {
      return;
    }
    const token = this.runtime.ownerToken;
    const targets = [...this.unresolvedMcpSessions];
    this.mcpReconciling = (async () => {
      for (const sid of targets) {
        if (this.stopped || !this.runtime.executable || this.runtime.ownerToken !== token) return;
        if (isMcpExecSessionInFlight(sid)) continue;
        try {
          await withMcpNodeLock(sid, async () => {
            if (this.stopped || !this.runtime.executable || this.runtime.ownerToken !== token) return;
            if (isMcpExecSessionInFlight(sid)) return;
            const rec = await reconcileMcpExecSession(sid, this.options.store, token, {
              assertReady: this.runtime.assertExecution,
              activationId: this.runtime.activationId,
            });
            if (rec.unresolved === 0) {
              this.unresolvedMcpSessions.delete(sid);
            }
          });
        } catch (error) {
          // Best-effort retry; keep session tracked for next interval, but surface unexpected failures.
          if (
            !this.stopped &&
            this.runtime.executable &&
            this.runtime.ownerToken === token &&
            !(error instanceof StageCommitUnavailableError)
          ) {
            this.report(error, sid);
          }
        }
      }
    })().finally(() => {
      this.mcpReconciling = undefined;
    });
    return this.mcpReconciling;
  }

  /** Best-effort bounded FSM compaction of retired subagents and old-term retired host records. */
  async compactEligibleHistory(): Promise<void> {
    return compactEligibleHostHistory(this.lifecycleCtx);
  }

  private requestReconcile(info = this.runtime.leadership): void {
    if (this.stopped) return;
    this.incarnationEpoch++;
    this.resetSettingsForIncarnation();
    this.credentials.clearCapabilitiesRetryTimer();
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = undefined;
    this.reconciliation = this.reconciliation.then(async () => {
      await this.reconcile(info);
      this.reconcileAttempts = 0;
      if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }).catch((error) => {
      this.runtime.close();
      this.report(error);
      if (!this.stopped) {
        const delay = Math.min(3000, 250 * 2 ** Math.min(this.reconcileAttempts++, 4));
        this.reconcileTimer = setTimeout(() => {
          this.reconcileTimer = undefined;
          this.requestReconcile();
        }, delay);
        this.reconcileTimer.unref();
      }
    });
  }

  private async reconcile(info: BrainLeadership | undefined): Promise<void> {
    this.credentials.clearCapabilitiesRetryTimer();
    await this.stopApplied();
    await this.disposeSessions();
    this.nodes.stopOwnedOnboarding();
    this.unresolvedMcpSessions.clear();
    this.nodes.unmount();
    this.appliedFeed.reset();
    this.resetSettingsForIncarnation();
    this.credentials.resetForReconcile(info);
    this.nodes.syncClusterModeForReconcile(this.stopped, info);
    if (this.stopped || !info || info.role !== "leader" || info.retiring || !this.runtime.ownerToken || info.term !== this.runtime.leadership?.term || info.index !== this.runtime.leadership?.index) return;
    this.ensureSubagentDriverRegistered();
    const token = this.runtime.ownerToken;
    await this.nodes.hydrate(info, token);
    await this.credentials.reconcileOnLeaderReady(info);
    let committed = false;
    try {
      if (this.runtime.ownerToken !== token || this.stopped) return;
      const sessions = await this.options.store.listSessions();
      const nonRetiredSubagents: string[] = [];
      const mcpExecSessions: string[] = [];
      for (const item of sessions) {
        this.sessionCatalog.set(item.sessionId, structuredClone(item));
        if (isMcpInternalSessionId(item.sessionId)) {
          mcpExecSessions.push(item.sessionId);
          continue;
        }
        if (item.sessionId.startsWith("runtime:")) continue;
        if (isSubagentSessionId(item.sessionId)) {
          if (item.config?.subagent?.state === "retired") continue;
          nonRetiredSubagents.push(item.sessionId);
          continue;
        }
        const sum = item.summary;
        const mustWarm =
          !sum ||
          sum.hasPendingQueue ||
          sum.hasOpenToolCall ||
          sum.needsContinuation ||
          Boolean(sum.hasActiveHold || sum.hasActiveBgWatcher) ||
          hasActiveGatewayActivityForSession(item.sessionId);
        if (!mustWarm) continue;
        if (this.runtime.ownerToken !== token || this.stopped) return;
        const view = await this.options.store.recoveryView(item.sessionId);
        await this.buildSession(view, token);
      }
      for (const hosted of this.sessions.values()) {
        restoreManagedGatewayReservations(hosted.session.sessionId, hosted.projection.stages, {
          activationId: this.runtime.activationId,
          complete: true,
          head: hosted.projection.index,
        });
      }
      for (const subId of nonRetiredSubagents) {
        if (this.runtime.ownerToken !== token || this.stopped) return;
        const view = await this.options.store.recoveryView(subId);
        await withNodeFenceToken(this.runtime.fenceToken, () =>
          reconcileSubagentOnTakeover(view, this.options.store, token, this.runtime.activationId),
        );
      }
      for (const mcpSid of mcpExecSessions) {
        if (this.runtime.ownerToken !== token || this.stopped) return;
        const rec = await withMcpNodeLock(mcpSid, () =>
          reconcileMcpExecSession(mcpSid, this.options.store, token, {
            activationId: this.runtime.activationId,
          }),
        );
        if (rec.unresolved > 0) {
          this.unresolvedMcpSessions.add(mcpSid);
        }
      }
      if (this.runtime.ownerToken !== token || this.stopped) return;
      this.runtime.open(token);
      this.nodes.claimOnboardingOwnership();
      committed = true;
    } finally {
      if (!committed) {
        await this.disposeSessions();
        this.nodes.unmount();
        this.nodes.stopOwnedOnboarding();
        this.unresolvedMcpSessions.clear();
      }
    }
    if (this.runtime.leadership && !this.stopped) {
      await this.credentials.handleCapabilitiesChanged(this.runtime.leadership).catch((error) => {
        if (!this.stopped) this.report(error);
      });
    }
    this.startApplied();
    for (const hosted of this.sessions.values()) {
      await this.activate(hosted, true);
    }
    this.publish({ type: "leader_ready", leadership: this.runtime.leadership });
    void this.compactEligibleHistory();
  }

  private async buildSession(view: BrainRecoveryView, token: string): Promise<HostedSession> {
    const epoch = this.incarnationEpoch;
    const assertCurrent = () => {
      if (this.stopped || epoch !== this.incarnationEpoch || this.runtime.ownerToken !== token || this.runtime.leadership?.role !== "leader" || this.runtime.leadership.retiring) {
        throw new StageCommitUnavailableError("host-incarnation", new Error("Host changed during session restoration"));
      }
    };
    assertCurrent();
    if (view.config.sdkVersion && !["0.84.2", "hecatos-native-1"].includes(view.config.sdkVersion)) throw new Error("committed session SDK version is incompatible");
    if (view.config.protocolVersion && view.config.protocolVersion !== 1) throw new Error("committed session protocol version is incompatible");
    const llmProvider = await this.credentials.resolveLlmProvider();
    assertCurrent();
    const selectedModel = await resolveHostSessionModel(llmProvider, view.config);
    assertCurrent();
    const cwd = view.config.cwd ?? this.cwd;
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("committed session cwd must be an absolute project identity");
    const projection = new CommittedProjection(view.sessionId, view.config);
    projection.installSnapshot(
      view.stages,
      view.config,
      view.history.head,
      view.compactedBeforeIndex ?? 0,
      view.compactedBaseConfig,
    );
    const coordinator = new StageCoordinator(this.options.store, token);
    coordinator.seedHead(view.sessionId, view.branchId, view.history.head);
    let execution: Parameters<typeof registerSessionExecution>[1];
    let originalCalls: ReadonlySet<string> = new Set();
    let cleanupExecution = () => {};
    let detachGateway = () => {};
    const cleanupRegistrations = () => {
      stopUnavailable();
      detachGateway();
      cleanupExecution();
      unregisterSessionStageCoordinator(view.sessionId, coordinator);
      clearOriginalRecoveryCalls(view.sessionId, originalCalls);
    };
    const stopUnavailable = coordinator.onUnavailable(() => {
      const hosted = this.sessions.get(view.sessionId);
      if (hosted?.coordinator === coordinator) this.scheduleReceiptRecovery(hosted);
    });
    const unproject = coordinator.onCommitted((committed) => {
      const previousIndex = projection.index;
      projection.applyCommittedStage(committed);
      const { stage, receipt } = committed;
      const payload = stage.payload as any;
      let queueChange: unknown;
      if (stage.kind === "queued_input" && payload?.message?.role === "user"
        && (payload.lane === "steer" || payload.lane === "followUp")) {
        queueChange = { action: "enqueue", lane: payload.lane, item: { itemId: stage.stageId, message: payload.message } };
      } else if (receipt.queueEffect?.kind === "take") {
        const itemIds = receipt.queueEffect.items.filter(({ message }) => message.role === "user").map(({ itemId }) => itemId);
        if (itemIds.length > 0) queueChange = { action: "take", itemIds };
      } else if (receipt.queueEffect?.kind === "clear") {
        queueChange = { action: "clear" };
      }
      if (queueChange && receipt.index > previousIndex) {
        this.publish({
          type: "user_queue_changed",
          sessionId: view.sessionId,
          leadership: this.runtime.activationId,
          sequence: this.nextSequence(view.sessionId),
          index: receipt.index,
          change: queueChange,
        });
      }
      if (committed.stage.kind === "context_change") {
        this.syncCatalogConfig(view.sessionId, projection.config, view.branchId);
      }
      if (
        ["node_request", "tool_result"].includes(committed.stage.kind)
        || (committed.stage.kind === "context_change" && (committed.stage.payload as any)?.action === "node_request_not_dispatched")
      ) {
        restoreManagedGatewayReservations(view.sessionId, projection.stages, { activationId: this.runtime.activationId });
      }
      const originals = getOriginalRecoveryCalls(view.sessionId);
      const nextRecovering = recoveryOperations(projection.stages, view.sessionId).some((item) => originals.has(item.callInstanceId));
      if (this.sessions.get(view.sessionId)?.dismissing) {
        setSessionRecovering(view.sessionId, nextRecovering, execution);
      } else {
        this.updateSessionRecovering(view.sessionId, nextRecovering, execution);
      }
    });
    const uncompact = coordinator.onCompacted(({ checkpoint, pruneUpToIndex }) => {
      projection.applyCompaction(checkpoint, pruneUpToIndex);
      restoreManagedGatewayReservations(view.sessionId, projection.stages, {
        activationId: this.runtime.activationId,
        complete: true,
        head: checkpoint.receipt.head,
      });
    });
    let active = true;
    const assertExecution = () => {
      if (!active) throw new StageCommitUnavailableError("host-activation", new Error("retired host activation"));
      this.runtime.assertExecution();
      if (this.runtime.ownerToken !== token) throw new StageCommitUnavailableError("host-activation", new Error("stale Brain leadership capability"));
    };
    const pending = recoveryOperations(view.stages, view.sessionId);
    execution = {
      assertReady: assertExecution,
      assertDispatchReady: async () => {
        await this.runtime.assertBackendReady();
        assertExecution();
      },
      capabilities: () => this.runtime.leadership?.capabilities,
      activationId: this.runtime.activationId,
      fenceToken: this.runtime.fenceToken,
      recovering: pending.length > 0,
      ...(this.options.allowLocalResources ? { allowLocalResources: true } : {}),
      onOutcomeUnknown: (error) => {
        if (!active || epoch !== this.incarnationEpoch || this.runtime.ownerToken !== token) return;
        active = false;
        const hosted = this.sessions.get(view.sessionId);
        if (hosted) hosted.pendingOutcome = error;
        const originals = new Set(getOriginalRecoveryCalls(view.sessionId));
        const operation = recoveryOperations(projection.stages, view.sessionId).find((item) => item.operationRef === error.operationRef);
        originals.add(operation?.callInstanceId ?? toolInvocations(projection.stages).filter((call) => call.toolCallId === error.toolCallId).at(-1)?.id ?? error.toolCallId);
        originalCalls = setOriginalRecoveryCalls(view.sessionId, originals);
        setSessionRecovering(view.sessionId, true, execution);
      },
    };
    const isSubagent = isSubagentSessionId(view.sessionId);
    const subagentMeta = isSubagent ? (view.config.subagent as ManagedSubagentConfigMeta | undefined) : undefined;
    cleanupExecution = registerSessionExecution(view.sessionId, execution);
    registerSessionStageCoordinator(view.sessionId, coordinator);
    originalCalls = setOriginalRecoveryCalls(view.sessionId, pending.map((item) => item.callInstanceId));

    const configuredTools: string[] = Array.isArray(view.config.tools) ? view.config.tools : DEFAULT_HOST_TOOLS;
    const sessionTools = isSubagent ? configuredTools.filter((t) => t !== "subagent" && t !== "session_plan") : configuredTools;

    const toolRegistry = new HecatosToolRegistry();
    registerHecatosGatewayTools(toolRegistry, getSharedGatewayServices());
    let createdSession: BrainSession | undefined;
    if (!isSubagent) {
      toolRegistry.register(createSubagentToolDefinition({
        getActiveTools: () => createdSession?.getActiveToolNames() ?? sessionTools,
        getThinkingLevel: () => createdSession?.thinkingLevel ?? "off",
      }));
      toolRegistry.register(createSessionPlanToolDefinition());
    }

    const subagentGate = isSubagent && subagentMeta
      ? createSubagentGateHandler({
          sessionId: view.sessionId,
          mode: subagentMeta.mode,
          allowedNodes: subagentMeta.allowedNodes,
          effectiveTools: subagentMeta.effectiveTools,
          maxTurns: subagentMeta.maxTurns,
          deadlineAt: subagentMeta.deadlineAt,
        })
      : undefined;
    const subagentTurnTransform = isSubagent && subagentMeta
      ? createSubagentTurnTransform({
          sessionId: view.sessionId,
          maxTurns: subagentMeta.maxTurns,
        })
      : undefined;

    try {
      assertCurrent();
      const session = new BrainSession({
        sessionId: view.sessionId,
        cwd,
        projection,
        coordinator,
        llmProvider,
        toolRegistry,
        activeTools: sessionTools,
        model: selectedModel,
        thinkingLevel: view.config.thinkingLevel,
        systemPrompt: view.config.systemPrompt ?? DEFAULT_BASE_PROMPT,
        subagentScope: subagentMeta,
        formatSystemPrompt: (prompt, activeTools) => assembleHecatosSystemPrompt({
          basePrompt: prompt,
          role: isSubagent ? "subagent" : "orchestrator",
          activeTools,
        }),
        backend: {
          assertReady: async () => {
            await this.runtime.assertBackendReady();
            if (this.runtime.ownerToken !== token) throw new Error("leadership changed before restoration");
          },
          assertExecution,
          assertDispatchReady: async () => {
            await this.runtime.assertBackendReady();
            assertExecution();
          },
          canConsumeQueue: (lane) => {
            assertExecution();
            return lane === "events" || lane === "steer" || !sessionIsRecovering(view.sessionId);
          },
        },
        compaction: {
          enabled: () => Boolean(
            !isSubagent &&
            this.runtime.leadership?.capabilities?.includes("context-compaction-v1") &&
            typeof this.options.store.compactContext === "function",
          ),
          maxHotMessages: this.options.maxHotMessages,
          keepRecentMessages: this.options.keepRecentMessages,
          onCompacted: (res) => {
            const cur = this.sessions.get(view.sessionId);
            if (
              this.stopped ||
              epoch !== this.incarnationEpoch ||
              !this.runtime.executable ||
              this.runtime.ownerToken !== token ||
              !this.runtime.activationId ||
              cur !== hosted
            ) {
              return;
            }
            cur.lastCompactedPublishedIndex = res.receipt.head;
            this.publish({
              type: "session_compacted",
              clusterId: this.runtime.leadership?.clusterId,
              leadership: this.runtime.activationId,
              sessionId: view.sessionId,
              compactedBeforeIndex: res.compactedBeforeIndex,
              index: res.receipt.head,
              sequence: this.nextSequence(view.sessionId),
            });
          },
        },
        beforeToolCall: subagentGate,
        transformContext: async (inputMessages) => {
          assertExecution();
          const operations = recoveryOperations(projection.stages, view.sessionId);
          const ctx = buildRecoveryContext(
            inputMessages,
            operations,
            { ownerToken: this.runtime.activationId!, index: projection.index },
            projection.stages,
          );
          let messages = ctx.messages as any[];
          if (subagentTurnTransform) {
            messages = subagentTurnTransform(messages, view.sessionId);
          }
          return messages;
        },
      });
      createdSession = session;
      assertCurrent();
      projection.attachSession(session);
      if (!isSubagent) {
        detachGateway = attachManagedGatewaySession(view.sessionId, {
          postEvent: async (msg: any, opts?: any) => {
            const receipt = await session.postEvent(msg, opts);
            const currentHosted = this.sessions.get(view.sessionId);
            if (currentHosted === hosted && !session.isStreaming && !this.stopped) {
              if (currentHosted.compacting) {
                currentHosted.drainRequested = true;
              } else {
                void runDetachedSubagentContext(() => this.drain(hosted)).catch((error) =>
                  this.reportSession(hosted, error),
                );
              }
            }
            return receipt;
          },
        });
      }
      this.options.configureSession?.(session);
      const unsubscribe = session.subscribe((event) => {
        this.touchSession(view.sessionId);
        if (isSubagent && event.type === "agent_start" && this.isSubagentClosing(view.sessionId, hosted)) {
          queueMicrotask(() => { void session.abort().catch(() => {}); });
          return;
        }
        const accepted = event.type === "message_end" ? committedMessageReceipt(event.message) : undefined;
        const sequence = this.nextSequence(view.sessionId);
        this.publish({
          ...event,
          clusterId: this.runtime.leadership?.clusterId,
          leadership: this.runtime.activationId,
          sessionId: view.sessionId,
          generationId: this.generationId(projection),
          ...(event.type === "agent_end" ? { recovering: sessionIsRecovering(view.sessionId) } : {}),
          index: accepted?.index ?? projection.index,
          ...(accepted ? { stageId: accepted.stageId, messageId: accepted.messageId, ...(accepted.itemId ? { itemId: accepted.itemId } : {}) } : {}),
          sequence,
        });
        if (event.type === "agent_settled") {
          queueMicrotask(() => { void this.drain(hosted).catch((error) => this.reportSession(hosted, error)); });
        }
      });
      const hosted: HostedSession = {
        session,
        projection,
        coordinator,
        token,
        createdAtIndex: view.index,
        setOriginalCalls: (calls) => { originalCalls = setOriginalRecoveryCalls(view.sessionId, calls); },
        cleanupRegistrations,
        retire: () => { active = false; },
        unsubscribe: () => { unsubscribe(); unproject(); uncompact(); },
      };
      this.sessions.set(view.sessionId, hosted);
      this.touchSession(view.sessionId);
      assertCurrent();
      if (!projection.config.model || !projection.config.cwd) {
        const resolved = {
          ...projection.config,
          cwd,
          model: session.model,
          thinkingLevel: session.thinkingLevel,
          tools: session.getActiveToolNames(),
          systemPrompt: projection.config.systemPrompt ?? session.systemPrompt,
        };
        if (!resolved.model) throw new Error("managed session needs an available model before execution");
        await coordinator.commit(view.sessionId, "main", "context_change", { action: "set_config", config: JSON.parse(JSON.stringify(resolved)) });
      }
      assertCurrent();
      return hosted;
    } catch (error) {
      active = false;
      unproject();
      uncompact();
      cleanupRegistrations();
      createdSession?.agent.abort();
      createdSession?.dispose();
      if (this.sessions.get(view.sessionId)?.coordinator === coordinator) this.sessions.delete(view.sessionId);
      throw error;
    }
  }

  private generationId(projection: CommittedProjection): string | undefined {
    return [...projection.stages].reverse().find((item) => item.stage.kind === "generation_context")?.stage.stageId;
  }

  private async activate(
    hosted: HostedSession,
    takeover: boolean,
    options?: { forceTakeover?: boolean; queueKnownEmpty?: boolean },
  ): Promise<void> {
    const id = hosted.session.sessionId;
    if (this.isSubagentClosing(id, hosted)) return;
    let releaseGuard: (() => void) | undefined;
    let activatingGuard: Promise<void> | undefined;
    if (!hosted.activating) {
      activatingGuard = new Promise<void>((resolve) => {
        releaseGuard = resolve;
      });
      hosted.activating = activatingGuard;
    }
    try {
      this.runtime.assertExecution();
      await finalizeConfirmedHostRecoveryCalls(hosted, this.options.store);
      if (this.isSubagentClosing(id, hosted)) return;
      await activateManagedGatewaySession(id, hosted.projection.stages, {
        reconcileRetentionHolds: (activeHoldIds) => reconcileHostBgRetentionHolds(hosted, activeHoldIds),
      });
      if (this.isSubagentClosing(id, hosted)) return;
      const pending = recoveryOperations(hosted.projection.stages, id);
      const needsContinuation = pending.length > 0 || shouldContinueHistory(hosted.projection.history);
      // Keep automatic event consumption paused until the takeover model has its first turn.
      if (takeover && needsContinuation) {
        if (!options?.forceTakeover && hasFailedTakeoverTail(hosted.projection.history)) {
          // Previous automatic takeover already failed at the LLM call (e.g. 402/401);
          // pause in recovering state instead of appending repeated takeover errors on restart.
          return;
        }
        if (hosted.session.isStreaming || hosted.dismissing || hosted.compacting || this.isSubagentClosing(id, hosted)) return;
        const takeoverRun = runDetachedSubagentContext(async () => {
          if (this.stopped || this.isSubagentClosing(id, hosted) || this.sessions.get(id) !== hosted) return;
          let turnError: unknown;
          try {
            await hosted.session.sendCustomMessage(
              {
                customType: "brain-takeover",
                content: "继续接替当前会话；先处理待核实操作。",
                display: true,
                details: { leadership: this.runtime.activationId, deliveryTimestamp: hosted.projection.index },
              },
              { triggerTurn: true, internalAuthToken: BRAIN_INTERNAL_CUSTOM_TOKEN },
            );
          } catch (error) {
            turnError = error;
            this.reportSession(hosted, error);
          }
          if (
            this.stopped ||
            this.isSubagentClosing(id, hosted) ||
            this.sessions.get(id) !== hosted ||
            this.runtime.ownerToken !== hosted.token ||
            hosted.receiptBlocked ||
            hosted.pendingOutcome ||
            hosted.recoveringTransport ||
            this.recoveringBySession.has(id)
          ) {
            return;
          }
          if (
            turnError !== undefined && (
              findErrorCause(turnError, NodeOutcomeUnknownError) ||
              findErrorCause(turnError, StageCommitUnavailableError) ||
              findErrorCause(turnError, StageHeadConflictError)
            )
          ) {
            return;
          }
          hosted.session.activateCommittedSession();
          if (hosted.activating === takeoverRun) hosted.activating = undefined;
          await this.drain(hosted);
        })
          .catch((error) => this.reportSession(hosted, error))
          .finally(() => { if (hosted.activating === takeoverRun) hosted.activating = undefined; });
        hosted.activating = takeoverRun;
      } else {
        hosted.session.activateCommittedSession();
        hosted.activating = undefined;
        if (!options?.queueKnownEmpty || hosted.drainRequested) {
          void this.drain(hosted).catch((error) => this.reportSession(hosted, error));
        }
      }
    } finally {
      if (activatingGuard && hosted.activating === activatingGuard) hosted.activating = undefined;
      releaseGuard?.();
    }
  }

  private drain(hosted: HostedSession): Promise<void> {
    const id = hosted.session.sessionId;
    if (this.isSubagentClosing(id, hosted)) return Promise.resolve();
    hosted.drainRequested = true;
    if (hosted.draining) return hosted.draining;
    if (
      !hosted.session.isActivated ||
      hosted.session.isStreaming ||
      hosted.receiptBlocked ||
      hosted.dismissing ||
      hosted.compacting ||
      hosted.activating ||
      hosted.recoveringTransport ||
      this.recoveringBySession.has(id)
    ) {
      return Promise.resolve();
    }
    let finished = false;
    let task!: Promise<void>;
    task = runDetachedSubagentContext(async () => {
      try {
        while (
          hosted.drainRequested &&
          hosted.session.isActivated &&
          !hosted.session.isStreaming &&
          !hosted.receiptBlocked &&
          !hosted.dismissing &&
          !hosted.compacting &&
          !hosted.activating &&
          !hosted.recoveringTransport &&
          !this.recoveringBySession.has(id)
        ) {
          hosted.drainRequested = false;
          if (this.stopped || this.isSubagentClosing(id, hosted) || this.sessions.get(id) !== hosted) return;
          this.runtime.assertExecution();
          if (await hosted.session.resumeCommittedQueue()) hosted.drainRequested = true;
        }
      } finally {
        finished = true;
        if (hosted.draining === task) hosted.draining = undefined;
      }
    });
    if (!finished) hosted.draining = task;
    return task;
  }

  async createSession(config: Record<string, any> = {}, sessionId: string = randomUUID(), signal?: AbortSignal): Promise<string> {
    const run = this.reconciliation.then(() => createHostSessionNow(this.lifecycleCtx, config, sessionId, signal));
    this.reconciliation = run.then(() => {}, () => {});
    return run;
  }

  async admit(sessionId: string, text: string, operationId: string, timestamp?: number, lane: "steer" | "followUp" = "steer", images?: any[]): Promise<void> {
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      const prior = hosted.projection.stages.find((item) => item.stage.stageId === operationId);
      if (prior) {
        const payload = prior.stage.payload as any;
        if (prior.stage.kind !== "queued_input" || payload?.message?.role !== "user" || payload.lane !== lane
          || !isDeepStrictEqual(payload.message.content, [{ type: "text", text }, ...(images ?? [])])) {
          throw new Error("operationId reused for different input");
        }
        return;
      }
      if (lane === "followUp") await hosted.session.followUp(text, images, { operationId, timestamp });
      else await hosted.session.steer(text, images, { operationId, timestamp });
      let activeHosted = hosted;
      if (this.sessions.get(sessionId) !== activeHosted) {
        activeHosted = await this.ensureSessionLoaded(sessionId);
      }
      if (
        !activeHosted.session.isStreaming &&
        !activeHosted.activating &&
        !activeHosted.dismissing &&
        !activeHosted.compacting &&
        !activeHosted.receiptBlocked &&
        !activeHosted.recoveringTransport &&
        !this.recoveringBySession.has(sessionId)
      ) {
        activeHosted.session.activateCommittedSession();
        void runDetachedSubagentContext(() => this.drain(activeHosted)).catch((error) => this.reportSession(activeHosted, error));
      } else if (
        !activeHosted.session.isStreaming &&
        (activeHosted.activating || activeHosted.compacting || activeHosted.recoveringTransport || this.recoveringBySession.has(sessionId))
      ) {
        activeHosted.drainRequested = true;
      }
    });
  }

  async runSubagentBatch(
    parentSessionId: string,
    parentToolCallId: string,
    tasks: readonly ValidatedSubagentTask[],
    parentSignal?: AbortSignal,
    onUpdate?: (update: any) => void,
  ): Promise<SubagentTaskOutcome[]> {
    return runHostSubagentBatch(this.subagentsCtx, parentSessionId, parentToolCallId, tasks, parentSignal, onUpdate);
  }

  async finalizeAndRetireSubagent(
    childId: string,
    parentSessionId: string,
    outcomeHint: SubagentRetireOutcomeHint,
  ): Promise<SubagentRetireResult> {
    return finalizeAndRetireHostSubagent(this.subagentsCtx, childId, parentSessionId, outcomeHint);
  }

  async resume(sessionId: string, options?: { forceTakeover?: boolean }): Promise<void> {
    const forceTakeover = options?.forceTakeover ?? true;
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      if (
        hosted.session.isStreaming ||
        Boolean(hosted.activating) ||
        Boolean(hosted.dismissing) ||
        Boolean(hosted.compacting) ||
        Boolean(hosted.draining) ||
        Boolean(hosted.recoveringTransport) ||
        this.recoveringBySession.has(sessionId)
      ) {
        if (hosted.compacting) hosted.drainRequested = true;
        return;
      }
      let releaseGuard!: () => void;
      const resumeGuard = new Promise<void>((resolve) => {
        releaseGuard = resolve;
      });
      hosted.activating = resumeGuard;
      try {
        await hosted.coordinator.reconcileUnresolved();
        if (this.sessions.get(sessionId) !== hosted || this.runtime.ownerToken !== hosted.token) {
          throw new StageCommitUnavailableError("resume", new Error("Host changed during receipt recovery"));
        }
        hosted.receiptBlocked = false;
        if (hosted.receiptTimer) clearTimeout(hosted.receiptTimer);
        hosted.receiptTimer = undefined;
        if (isSubagentSessionId(sessionId) && this.isSubagentClosing(sessionId, hosted)) {
          if (this.closingSubagents.has(sessionId)) {
            // An outer finalizeAndRetireSubagent call is already waiting next on this.reconciliation!
            return;
          }
          const saved = this.pendingSubagentRetireHints.get(sessionId);
          const meta = hosted.projection.config?.subagent;
          const pId = saved?.parentSessionId ?? meta?.parentSessionId ?? "";
          const hint = saved?.outcomeHint ?? {
            startedAt: meta?.createdAt ?? Date.now(),
            maxTurns: meta?.maxTurns ?? 12,
          };
          if (reconciliationLaneContext.getStore() === true) {
            await finalizeAndRetireHostSubagentOnReconciliation(this.subagentsCtx, sessionId, pId, hint);
          } else {
            await this.finalizeAndRetireSubagent(sessionId, pId, hint);
          }
          return;
        }
        const pending = recoveryOperations(hosted.projection.stages, sessionId);
        hosted.setOriginalCalls(pending.map((item) => item.callInstanceId));
        this.updateSessionRecovering(sessionId, pending.length > 0);
        if (await hosted.session.resumePendingQueueTake(false)) {
          if (this.isSubagentClosing(sessionId, hosted)) return;
          this.runtime.assertExecution();
          await finalizeConfirmedHostRecoveryCalls(hosted, this.options.store);
          if (this.isSubagentClosing(sessionId, hosted)) return;
          await activateManagedGatewaySession(sessionId, hosted.projection.stages, {
            reconcileRetentionHolds: (activeHoldIds) => reconcileHostBgRetentionHolds(hosted, activeHoldIds),
          });
          if (this.isSubagentClosing(sessionId, hosted)) return;
          const resumedRun = runDetachedSubagentContext(async () => {
            if (this.stopped || this.isSubagentClosing(sessionId, hosted) || this.sessions.get(sessionId) !== hosted) return;
            let turnError: unknown;
            try {
              await hosted.session.continueTurn();
            } catch (error) {
              turnError = error;
              this.reportSession(hosted, error);
            }
            if (
              this.stopped ||
              this.isSubagentClosing(sessionId, hosted) ||
              this.sessions.get(sessionId) !== hosted ||
              this.runtime.ownerToken !== hosted.token ||
              hosted.receiptBlocked ||
              hosted.pendingOutcome ||
              hosted.recoveringTransport ||
              this.recoveringBySession.has(sessionId)
            ) {
              return;
            }
            if (
              turnError !== undefined && (
                findErrorCause(turnError, NodeOutcomeUnknownError) ||
                findErrorCause(turnError, StageCommitUnavailableError) ||
                findErrorCause(turnError, StageHeadConflictError)
              )
            ) {
              return;
            }
            hosted.session.activateCommittedSession();
            if (hosted.activating === resumedRun) hosted.activating = undefined;
            await this.drain(hosted);
          })
            .catch((error) => this.reportSession(hosted, error))
            .finally(() => { if (hosted.activating === resumedRun) hosted.activating = undefined; });
          hosted.activating = resumedRun;
          return;
        }
        await this.activate(hosted, true, { forceTakeover });
      } finally {
        if (hosted.activating === resumeGuard) hosted.activating = undefined;
        releaseGuard();
      }
    });
  }

  async dismissRecovery(sessionId: string): Promise<{ dismissed: number }> {
    this.runtime.assertExecution();
    if (isInternalSessionId(sessionId) || isSubagentSessionId(sessionId) || sessionId.startsWith("subagent-")) {
      throw new Error("internal or subagent session recovery cannot be dismissed externally");
    }
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      if (
        hosted.session.isStreaming ||
        Boolean(hosted.activating) ||
        Boolean(hosted.dismissing) ||
        Boolean(hosted.compacting) ||
        Boolean(hosted.draining) ||
        Boolean(hosted.recoveringTransport) ||
        this.recoveringBySession.has(sessionId) ||
        Boolean(hosted.pendingOutcome) ||
        Boolean(hosted.receiptBlocked)
      ) {
        throw new Error("wait for this session's active turn before dismissing recovery");
      }
      hosted.dismissing = true;
      const epoch = this.incarnationEpoch;
      const wasRecovering = sessionIsRecovering(sessionId);
      let publishedRecoveryClear = false;
      const canPublishRecoveryState = () =>
        !this.stopped &&
        epoch === this.incarnationEpoch &&
        this.runtime.executable &&
        Boolean(this.runtime.activationId) &&
        this.sessions.get(sessionId) === hosted &&
        this.runtime.ownerToken === hosted.token &&
        isUserSessionId(sessionId);
      try {
        const pending = recoveryOperations(hosted.projection.stages, sessionId);
        const uniqueByCall = new Map<string, (typeof pending)[number]>();
        for (const op of pending) {
          if (!uniqueByCall.has(op.callInstanceId)) uniqueByCall.set(op.callInstanceId, op);
        }
        const dismissedOps = [...uniqueByCall.values()];
        for (const op of dismissedOps) {
          const message = {
            role: "toolResult",
            toolCallId: op.toolCallId,
            callInstanceId: op.callInstanceId,
            toolName: op.toolName ?? "unknown",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "dismissed_by_user",
                  operationRef: op.operationRef,
                  note: "Recovery dismissed manually by user; remote side effects were not verified.",
                }),
              },
            ],
            details: { recoveredDismissed: true, operationRef: op.operationRef },
            isError: true,
            timestamp: Date.now(),
          };
          const receipt = await hosted.coordinator.commit(
            sessionId,
            "main",
            "tool_result",
            message,
            message,
            `${sessionId}:recovered:${op.callInstanceId}`,
          );
          if (this.sessions.get(sessionId) !== hosted || this.runtime.ownerToken !== hosted.token) {
            throw new StageCommitUnavailableError("dismiss-recovery", new Error("Host changed while dismissing recovery"));
          }
          notifyCommandSlotSettled(op.callInstanceId);
          this.publish({
            type: "message_end",
            message,
            clusterId: this.runtime.leadership?.clusterId,
            leadership: this.runtime.activationId,
            sessionId,
            generationId: this.generationId(hosted.projection),
            index: receipt.index,
            stageId: receipt.stageId,
            messageId: formalMessageId(receipt.stageId),
            sequence: this.nextSequence(sessionId),
          });
        }
        if (this.sessions.get(sessionId) !== hosted || this.runtime.ownerToken !== hosted.token) {
          throw new StageCommitUnavailableError("dismiss-recovery", new Error("Host changed while dismissing recovery"));
        }
        await activateManagedGatewaySession(sessionId, hosted.projection.stages, {
          reconcileRetentionHolds: (activeHoldIds) => reconcileHostBgRetentionHolds(hosted, activeHoldIds),
        });
        if (this.sessions.get(sessionId) !== hosted || this.runtime.ownerToken !== hosted.token) {
          throw new StageCommitUnavailableError("dismiss-recovery", new Error("Host changed while dismissing recovery"));
        }
        hosted.setOriginalCalls([]);
        setSessionRecovering(sessionId, false);
        if (canPublishRecoveryState()) {
          publishedRecoveryClear = true;
          this.publish({
            type: "recovery_state_changed",
            clusterId: this.runtime.leadership?.clusterId,
            leadership: this.runtime.activationId,
            sessionId,
            index: hosted.projection.index,
            sequence: this.nextSequence(sessionId),
            recovering: false,
          });
        }
        hosted.session.activateCommittedSession();
        hosted.dismissing = false;
        void runDetachedSubagentContext(() => this.drain(hosted)).catch((error) => this.reportSession(hosted, error));
        return { dismissed: dismissedOps.length };
      } finally {
        hosted.dismissing = false;
        if (
          wasRecovering &&
          !publishedRecoveryClear &&
          !sessionIsRecovering(sessionId) &&
          canPublishRecoveryState()
        ) {
          this.publish({
            type: "recovery_state_changed",
            clusterId: this.runtime.leadership?.clusterId,
            leadership: this.runtime.activationId,
            sessionId,
            index: hosted.projection.index,
            sequence: this.nextSequence(sessionId),
            recovering: false,
          });
        }
      }
    });
  }

  async configure(sessionId: string, changes: Record<string, any>): Promise<Record<string, any>> {
    this.runtime.assertExecution();
    if (isSubagentSessionId(sessionId) || sessionId.startsWith("subagent-")) {
      throw new Error("subagent session configuration is immutable");
    }
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      if (
        hosted.session.isStreaming ||
        Boolean(hosted.activating) ||
        Boolean(hosted.dismissing) ||
        Boolean(hosted.compacting) ||
        Boolean(hosted.draining) ||
        Boolean(hosted.recoveringTransport) ||
        this.recoveringBySession.has(sessionId)
      ) {
        throw new Error("wait for this session's active turn before changing its configuration");
      }
      const changeKeys = Object.keys(changes);
      if (changeKeys.some((key) => !["modelRef", "thinkingLevel", "tools", "systemPrompt", "title"].includes(key))) {
        throw new Error("unsupported managed configuration field");
      }
      if (sessionIsRecovering(sessionId) && changeKeys.some((key) => !RECOVERY_SAFE_CONFIG_FIELDS.has(key))) {
        throw new Error("wait for this session's recovery to complete before changing tools or systemPrompt");
      }
      const config = { ...hosted.projection.config, ...changes };
      if (Object.hasOwn(changes, "title")) {
        if (changes.title === undefined) {
          if (hosted.projection.config.title === undefined) delete config.title;
          else config.title = hosted.projection.config.title;
        } else {
          const validatedTitle = validateSessionTitle(changes.title);
          if (validatedTitle === undefined) delete config.title;
          else config.title = validatedTitle;
        }
      }
      if (changes.modelRef) {
        config.model = hosted.session.llmProvider.getModel(changes.modelRef.provider, changes.modelRef.id);
        if (!config.model) throw new Error("requested remote model is unavailable");
        if (!config.model.reasoning) config.thinkingLevel = "off";
      }
      if (changes.thinkingLevel !== undefined && !VALID_THINKING_LEVELS.has(changes.thinkingLevel)) throw new Error("invalid thinking level");
      if (config.model && !config.model.reasoning) config.thinkingLevel = "off";
      if (config.systemPrompt !== undefined && typeof config.systemPrompt !== "string") throw new Error("systemPrompt must be text");
      if (Object.hasOwn(changes, "tools") && changes.tools !== undefined) {
        if (!Array.isArray(config.tools) || config.tools.some((tool: unknown) => typeof tool !== "string" || !DEFAULT_HOST_TOOLS.includes(tool))) {
          throw new Error("invalid managed tool set");
        }
      }
      if (Array.isArray(config.tools)) config.tools = [...new Set(config.tools)];
      const epoch = this.incarnationEpoch;
      const token = hosted.token;
      await hosted.coordinator.commit(sessionId, "main", "context_change", { action: "set_config", config: JSON.parse(JSON.stringify(config)) });
      if (
        !this.stopped &&
        epoch === this.incarnationEpoch &&
        this.runtime.executable &&
        this.runtime.ownerToken === token &&
        Boolean(this.runtime.activationId) &&
        this.sessions.get(sessionId) === hosted &&
        isUserSessionId(sessionId)
      ) {
        this.publish({
          type: "session_config_changed",
          clusterId: this.runtime.leadership?.clusterId,
          leadership: this.runtime.activationId,
          sessionId,
          title: typeof hosted.projection.config.title === "string" ? hosted.projection.config.title : null,
        });
      }
      return hosted.projection.config;
    });
  }

  async clearQueue(sessionId: string, operationId?: string): Promise<unknown> {
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      return hosted.session.clearQueueCommitted(operationId);
    });
  }

  async compactSession(
    sessionId: string,
    options?: { instructions?: unknown },
  ): Promise<ManualCompactionResult> {
    this.runtime.assertExecution();
    if (isInternalSessionId(sessionId) || isSubagentSessionId(sessionId) || sessionId.startsWith("subagent-")) {
      throw new StageConflictError("internal or subagent sessions do not support manual context compaction");
    }
    const instructions = validateCompactionInstructions(options?.instructions);
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      if (
        !hosted.session.isActivated ||
        hosted.session.isStreaming ||
        Boolean(hosted.activating) ||
        Boolean(hosted.dismissing) ||
        Boolean(hosted.compacting) ||
        Boolean(hosted.draining) ||
        Boolean(hosted.recoveringTransport) ||
        Boolean(hosted.pendingOutcome) ||
        Boolean(hosted.receiptBlocked) ||
        this.recoveringBySession.has(sessionId) ||
        sessionIsRecovering(sessionId)
      ) {
        throw new StageConflictError("wait for this session's active turn or recovery to finish before compacting");
      }
      hosted.compacting = true;
      const epoch = this.incarnationEpoch;
      const token = hosted.token;
      try {
        return await hosted.session.compactNow({ instructions });
      } catch (error) {
        if (error instanceof StageHeadConflictError) {
          this.runtime.close();
          this.requestReconcile();
        }
        throw error;
      } finally {
        hosted.compacting = false;
        if (
          hosted.drainRequested &&
          !this.stopped &&
          epoch === this.incarnationEpoch &&
          this.runtime.executable &&
          this.runtime.ownerToken === token &&
          this.sessions.get(sessionId) === hosted
        ) {
          void runDetachedSubagentContext(() => this.drain(hosted)).catch((error) =>
            this.reportSession(hosted, error),
          );
        }
      }
    });
  }

  private resetSettingsForIncarnation(): void {
    this.settingsSyncedKey = undefined;
    this.settingsSessionKnownKey = undefined;
    this.settingsHydrating = undefined;
    this.defaultModelRef = null;
    this.settingsWriteVersion += 1;
  }

  private assertExecutableSettingsIncarnation(): {
    epoch: number;
    activationId: string;
    ownerToken: string;
    key: string;
  } {
    if (this.stopped || !this.runtime.executable || !this.runtime.activationId || !this.runtime.ownerToken) {
      throw new LeaderActivationUnavailableError();
    }
    this.runtime.assertExecution();
    const epoch = this.incarnationEpoch;
    const activationId = this.runtime.activationId;
    const ownerToken = this.runtime.ownerToken;
    return { epoch, activationId, ownerToken, key: `${epoch}:${activationId}` };
  }

  private isSameSettingsIncarnation(inc: { epoch: number; activationId: string; ownerToken: string }): boolean {
    return (
      !this.stopped &&
      this.incarnationEpoch === inc.epoch &&
      this.runtime.executable &&
      this.runtime.activationId === inc.activationId &&
      this.runtime.ownerToken === inc.ownerToken
    );
  }

  private hasSettingsStageStore(): boolean {
    const store = this.options.store as unknown as Record<string, unknown> | undefined;
    return hasReplicatedStageStore(this) && Boolean(store && typeof store.get === "function");
  }

  private mapSettingsStoreError(error: unknown, stageId: string): Error {
    if (error instanceof LeaderActivationUnavailableError || error instanceof StageCommitUnavailableError) {
      return error;
    }
    if (error instanceof StageConflictError) {
      if (STALE_OWNER_CONFLICT_RE.test(error.message)) {
        return new LeaderActivationUnavailableError();
      }
      return error;
    }
    return new StageCommitUnavailableError(stageId, error);
  }

  private async ensureSettingsHydrated(): Promise<DefaultModelRef | null> {
    while (true) {
      const inc = this.assertExecutableSettingsIncarnation();
      if (!this.hasSettingsStageStore()) {
        this.settingsSyncedKey = inc.key;
        return this.defaultModelRef ? { ...this.defaultModelRef } : null;
      }
      if (this.settingsSyncedKey === inc.key) {
        return this.defaultModelRef ? { ...this.defaultModelRef } : null;
      }
      if (this.settingsHydrating) {
        await this.settingsHydrating;
        continue;
      }
      const startWriteVersion = this.settingsWriteVersion;
      const store = this.options.store;
      const task = exitAllRuntimeContexts(async () => {
        try {
          const sessions = await store.listSessions();
          if (!sessions.some((item) => item.sessionId === RUNTIME_SETTINGS_SESSION_ID)) {
            if (this.isSameSettingsIncarnation(inc) && this.settingsWriteVersion === startWriteVersion) {
              this.defaultModelRef = null;
              this.settingsSyncedKey = inc.key;
            }
            return;
          }
          const stages = await store.readStages(RUNTIME_SETTINGS_SESSION_ID, "main");
          let latest: DefaultModelRef | null = null;
          for (const { stage } of stages) {
            const payload = stage.payload as Record<string, unknown> | undefined;
            if (stage.kind === "context_change" && payload?.action === "set_default_model") {
              const parsed = tryParseDefaultModelRef(payload.modelRef);
              if (parsed.ok) latest = parsed.value;
            }
          }
          if (this.isSameSettingsIncarnation(inc) && this.settingsWriteVersion === startWriteVersion) {
            this.defaultModelRef = latest;
            this.settingsSessionKnownKey = inc.key;
            this.settingsSyncedKey = inc.key;
          }
        } catch (error) {
          throw this.mapSettingsStoreError(error, "runtime-settings-hydrate");
        }
      });
      this.settingsHydrating = task;
      try {
        await task;
      } finally {
        if (this.settingsHydrating === task) {
          this.settingsHydrating = undefined;
        }
      }
    }
  }

  async getDefaultModelRef(): Promise<DefaultModelRef | null> {
    return this.ensureSettingsHydrated();
  }

  async setDefaultModel(rawRef: unknown): Promise<CatalogModelEntry | null> {
    const modelRef = parseDefaultModelRef(rawRef);
    const run = this.settingsQueue.then(async (): Promise<CatalogModelEntry | null> => {
      const inc = this.assertExecutableSettingsIncarnation();
      let matched: Model<Api> | undefined;
      if (modelRef !== null) {
        const llmProvider = await this.credentials.resolveLlmProvider();
        const available = await llmProvider.listAvailableModels();
        if (!this.isSameSettingsIncarnation(inc)) {
          throw new LeaderActivationUnavailableError();
        }
        matched = available.find((model) => model.provider === modelRef.provider && model.id === modelRef.id);
        if (!matched) {
          throw new OperatorInputError("model_not_available");
        }
      }
      if (this.settingsSyncedKey === inc.key && sameDefaultModelRef(this.defaultModelRef, modelRef)) {
        return matched ? formatCatalogModel(matched) : null;
      }
      if (this.hasSettingsStageStore()) {
        const store = this.options.store as unknown as StageStore & {
          listSessions(): Promise<Array<{ sessionId: string }>>;
          createSession(sessionId: string, config: Record<string, unknown>, ownerToken: string): Promise<unknown>;
          readHistory(sessionId: string, branchId: string): Promise<{ head: number }>;
        };
        this.settingsWriteVersion += 1;
        let currentStageId = "runtime-settings-commit";
        try {
          if (this.settingsSessionKnownKey !== inc.key) {
            const sessions = await store.listSessions();
            if (!sessions.some((item) => item.sessionId === RUNTIME_SETTINGS_SESSION_ID)) {
              if (!this.isSameSettingsIncarnation(inc)) {
                throw new LeaderActivationUnavailableError();
              }
              currentStageId = "runtime-settings-create";
              try {
                await store.createSession(RUNTIME_SETTINGS_SESSION_ID, { kind: "runtime_settings" }, inc.ownerToken);
              } catch (createErr) {
                if (
                  createErr instanceof StageConflictError &&
                  !STALE_OWNER_CONFLICT_RE.test(createErr.message)
                ) {
                  const recheck = await store.listSessions();
                  if (!recheck.some((item) => item.sessionId === RUNTIME_SETTINGS_SESSION_ID)) {
                    throw createErr;
                  }
                } else {
                  throw createErr;
                }
              }
            }
            if (this.isSameSettingsIncarnation(inc)) {
              this.settingsSessionKnownKey = inc.key;
            }
          }
          currentStageId = "runtime-settings-history";
          const history = await store.readHistory(RUNTIME_SETTINGS_SESSION_ID, "main");
          const unsigned: Omit<Stage, "contentHash"> = {
            schemaVersion: 1,
            stageId: randomUUID(),
            sessionId: RUNTIME_SETTINGS_SESSION_ID,
            branchId: "main",
            kind: "context_change",
            payload: { action: "set_default_model", modelRef },
          };
          const stage: Stage = { ...unsigned, contentHash: stageHash(unsigned) };
          currentStageId = stage.stageId;
          if (!this.isSameSettingsIncarnation(inc)) {
            throw new LeaderActivationUnavailableError();
          }
          await confirmStage(store, stage, history.head, inc.ownerToken);
        } catch (error) {
          if (this.incarnationEpoch === inc.epoch) {
            this.settingsSyncedKey = undefined;
            this.settingsSessionKnownKey = undefined;
            this.settingsWriteVersion += 1;
          }
          throw this.mapSettingsStoreError(error, currentStageId);
        }
      }
      if (!this.isSameSettingsIncarnation(inc)) {
        throw new LeaderActivationUnavailableError();
      }
      this.settingsWriteVersion += 1;
      this.defaultModelRef = modelRef ? { ...modelRef } : null;
      this.settingsSyncedKey = inc.key;
      return matched ? formatCatalogModel(matched) : null;
    });
    this.settingsQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async catalog(): Promise<unknown> {
    const inc = this.assertExecutableSettingsIncarnation();
    const llmProvider = await this.credentials.resolveLlmProvider();
    const available = await llmProvider.listAvailableModels();
    const configuredDefault = await this.getDefaultModelRef();
    if (!this.isSameSettingsIncarnation(inc)) {
      throw new LeaderActivationUnavailableError();
    }
    const matchedDefault = configuredDefault
      ? available.find((model) => model.provider === configuredDefault.provider && model.id === configuredDefault.id)
      : undefined;
    const names: Record<string, string> = {}, thinkingLevels: Record<string, string[]> = {}, thinkingLevelMaps: Record<string, unknown> = {};
    for (const model of available) {
      const key = `${model.provider}:${model.id}`;
      names[key] = model.name;
      thinkingLevels[key] = [...llmProvider.getSupportedThinkingLevels(model)];
      if ((model as any).thinkingLevelMap) thinkingLevelMaps[key] = (model as any).thinkingLevelMap;
    }
    return {
      models: names,
      modelList: available.map((model) => formatCatalogModel(model)),
      defaultModel: matchedDefault ? formatCatalogModel(matchedDefault) : null,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins: {},
    };
  }

  async readResult(sessionId: string, input: { node: string; resultId: string; section?: string; offset?: number; limit?: number }): Promise<unknown> {
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      this.runtime.assertExecution();
      const hosted = await this.ensureSessionLoaded(sessionId);
      const hasReference = (value: any): boolean => {
        if (!value || typeof value !== "object") return false;
        if (value.resultRef?.id === input.resultId && (!value.resultRef.node || value.resultRef.node === input.node)) return true;
        return Object.values(value).some(hasReference);
      };
      if (!hosted.projection.stages.some(({ stage }) => hasReference(stage.payload))) throw new Error("result reference is not confirmed in this session");
      const cfg = getNode(input.node);
      if (!cfg) throw new Error("unknown result Node");
      return callNode(cfg, "/result/read", { resultId: input.resultId, section: input.section ?? "payload", offset: input.offset ?? 0, limit: input.limit ?? 1024 });
    });
  }

  async hasConfirmedMedia(sessionId: string, node: string, remotePath: string): Promise<boolean> {
    return withSessionPin(this.lifecycleCtx, sessionId, async () => {
      let hosted = this.sessions.get(sessionId);
      if (!hosted) {
        if (!this.sessionCatalog.has(sessionId)) return false;
        try {
          hosted = await this.ensureSessionLoaded(sessionId);
        } catch {
          return false;
        }
      }
      return hosted.projection.stages.some(({ stage }) => {
        if (stage.kind !== "tool_result" || !stage.payload || typeof stage.payload !== "object") return false;
        const payload = stage.payload as Record<string, any>;
        if (payload.isError === true) return false;
        if (payload.toolName !== "node_image" && payload.toolName !== "node_video") return false;
        const details = payload.details;
        return Boolean(
          details &&
          typeof details === "object" &&
          details.node === node &&
          details.path === remotePath &&
          (details.mediaType === "image" || details.mediaType === "video"),
        );
      });
    });
  }

  private startApplied(): void {
    if (!this.runtime.leadership?.capabilities?.includes("applied-stream-v1")) return;
    const lifetime = this.appliedAbort = new AbortController();
    const token = this.runtime.ownerToken;
    this.appliedTask = (async () => {
      while (!lifetime.signal.aborted && token === this.runtime.ownerToken && !this.stopped) {
        try {
          for await (const event of this.options.store.applied(this.appliedFeed.cursor, lifetime.signal)) {
            if (this.stopped || lifetime.signal.aborted || token !== this.runtime.ownerToken) break;
            this.appliedFeed.consume(event as AppliedFact, (fact) => {
              applyHostFact(
                {
                  runtime: this.runtime,
                  nodes: this.nodes,
                  credentials: this.credentials,
                  sessions: this.sessions,
                  sessionCatalog: this.sessionCatalog,
                  sessionLastActive: this.sessionLastActive,
                  isStopped: () => this.stopped,
                  claimSessionDeletedPublish: (sid, actId) => this.claimSessionDeletedPublish(sid, actId),
                  clearSessionDeletedClaim: (sid) => this.clearSessionDeletedClaim(sid),
                  disposeSingleSession: (id, hosted) => this.disposeSingleSession(id, hosted),
                  syncCatalogConfig: (sid, cfg, branchId) => this.syncCatalogConfig(sid, cfg, branchId),
                  nextSequence: (sid) => this.nextSequence(sid),
                  publish: (ev) => this.publish(ev),
                },
                fact,
              );
            });
          }
        } catch (error) {
          if (lifetime.signal.aborted) break;
          // Facts are a cache, never a source of authority. A bad fact closes
          // execution until an authoritative role/recovery check can rebuild it.
          if (error instanceof StageConflictError) {
            this.runtime.close();
            lifetime.abort();
            this.report(error);
            this.requestReconcile();
            return;
          }
          await this.runtime.check();
        }
        if (!lifetime.signal.aborted) {
          await sleep(250, lifetime.signal);
        }
      }
    })();
  }

  private async stopApplied(): Promise<void> {
    this.appliedAbort?.abort();
    const task = this.appliedTask;
    this.appliedTask = undefined;
    this.appliedAbort = undefined;
    await task;
  }

  private disposeSingleSession(id: string, hosted: HostedSession): void {
    disposeSingleHostSession(this.lifecycleCtx, id, hosted);
  }

  private async disposeSessions(): Promise<void> {
    disposeAllHostSessions(this.lifecycleCtx);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.resetSettingsForIncarnation();
    this.stopRoleListener?.();
    this.stopRoleListener = undefined;
    this.stopCapabilitiesListener?.();
    this.stopCapabilitiesListener = undefined;
    this.unregisterSubagentHost?.();
    this.unregisterSubagentHost = undefined;
    this.credentials.stop();
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = undefined;
    if (this.compactionTimer) clearInterval(this.compactionTimer);
    this.compactionTimer = undefined;
    if (this.mcpReconcileTimer) clearInterval(this.mcpReconcileTimer);
    this.mcpReconcileTimer = undefined;
    this.unresolvedMcpSessions.clear();
    await this.lifecycleState.compacting?.catch(() => {});
    await this.mcpReconciling?.catch(() => {});
    await this.runtime.stop().catch((error) => this.report(error));
    await this.stopApplied();
    await this.reconciliation;
    await this.disposeSessions();
    this.credentials.stop();
    this.nodes.stopOwnedOnboarding();
    this.nodes.unmount();
    this.nodes.leaveClusterMode();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runBrainHostMain({ createHost: (options) => new ManagedBrainHost(options) }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

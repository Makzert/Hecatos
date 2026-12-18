import { createHash, randomUUID } from "node:crypto";
import {
  validateToolArguments,
  type Api,
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  type ModelThinkingLevel,
  type ThinkingLevel,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createHecatosToolContext,
  toPiAiTool,
  type HecatosSessionWaitResult,
  type HecatosToolContext,
  type HecatosToolModelScope,
  type HecatosToolRegistry,
} from "../runtime/tool-contract.ts";
import {
  attachCommittedMessageReceipt,
  committedMessageReceipt,
  type CommittedProjection,
  type ProjectionAttachableSession,
} from "./committed-projection.ts";
import type { LlmProvider, LlmStreamFn } from "./llm-provider.ts";
import { sessionIsRecovering, withToolStageContext } from "./managed-runtime.ts";
import { notifyCommandSlotSettled } from "../node-gateway.ts";
import { StageCoordinator, StageHeadConflictError } from "./stage-coordinator.ts";
import { eventBatchSize, StageCommitUnavailableError, StageConflictError, type CompactContextResult, type QueueLane, type StageReceipt } from "./stage-store.ts";
import {
  DEFAULT_SOFT_PRUNE_RATIO,
  earliestActiveHoldIndex,
  estimateContextUsageTokens,
  estimateOverheadTokens,
  isRetryableContextOverflow,
  softPruneStaleToolResults,
  validateCompactionInstructions,
  type SoftPruneMode,
} from "./context-budget.ts";
import {
  buildDeterministicCompactionSummary,
  estimateHistoryTokens,
  estimateMessageTokens,
  generateCompactionSummaryMessage,
  selectCompactionCutPlan,
} from "./context-compaction.ts";
import { convertHistoryToLlmMessages, toUserContentBlocks } from "./history-messages.ts";
import { BRAIN_INTERNAL_CUSTOM_TOKEN, TRUSTED_CUSTOM_TYPES } from "./untrusted-tags.ts";
import { invocationId, latestToolInvocation, toolInvocations } from "./tool-invocations.ts";
import { isRecoveryActionBlockedError } from "./recovery-actions.ts";

export { BRAIN_INTERNAL_CUSTOM_TOKEN, buildDeterministicCompactionSummary, convertHistoryToLlmMessages };

export interface BrainBackendGuards {
  assertReady: () => Promise<void>;
  assertExecution: () => void;
  assertDispatchReady: () => Promise<void>;
  canConsumeQueue: (lane: QueueLane) => boolean;
}

export interface BrainToolGateResult {
  block?: boolean;
  reason?: string;
  terminate?: boolean;
}

export interface BrainSessionCompactionOptions {
  enabled?: boolean | (() => boolean);
  maxHotMessages?: number;
  keepRecentMessages?: number;
  thresholdRatio?: number;
  summaryTimeoutMs?: number;
  onCompacted?: (result: CompactContextResult) => void;
}

export interface ManualCompactionResult {
  compacted: boolean;
  prunedMessages?: number;
  removedStages?: number;
  compactedBeforeIndex?: number;
  reason?: "not_enough_messages" | "no_valid_cut";
}

export interface BrainSessionOptions {
  sessionId: string;
  cwd: string;
  projection: CommittedProjection;
  coordinator: StageCoordinator;
  llmProvider: LlmProvider;
  toolRegistry: HecatosToolRegistry;
  activeTools: string[];
  model?: Model<Api>;
  thinkingLevel?: ModelThinkingLevel;
  systemPrompt: string;
  formatSystemPrompt?: (prompt: string, activeTools: readonly string[]) => string;
  subagentScope?: HecatosToolModelScope["subagent"];
  backend: BrainBackendGuards;
  compaction?: BrainSessionCompactionOptions;
  transformContext?: (messages: any[]) => Promise<any[]>;
  beforeToolCall?: (
    event: { toolCallId: string; toolName: string; input: any },
    ctx: HecatosToolContext,
  ) => Promise<BrainToolGateResult | undefined>;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sha256Json(value: unknown): string {
  return sha256Text(JSON.stringify(value) ?? "null");
}

function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "Aborted");
}

function isInfrastructureBarrierError(error: unknown): boolean {
  let cur: unknown = error;
  for (let hop = 0; hop <= 2 && cur && typeof cur === "object"; hop++) {
    if (isRecoveryActionBlockedError(cur)) {
      return false;
    }
    const code = (cur as any).code;
    if (
      code === "STAGE_COMMIT_UNAVAILABLE"
      || code === "STAGE_COMMIT_CONFLICT"
      || code === "NODE_OUTCOME_UNKNOWN"
    ) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function createErrorAssistantMessage(model: Model<Api>, errorMessage: string, stopReason: "error" | "aborted"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * Native Raft-first BrainSession: zero Pi SDK patches, single authoritative
 * projection, write-before-side-effect stage barriers, and native event inbox.
 */
export class BrainSession implements ProjectionAttachableSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly projection: CommittedProjection;
  readonly coordinator: StageCoordinator;
  private _llmProvider: LlmProvider;
  readonly toolRegistry: HecatosToolRegistry;
  readonly backend: BrainBackendGuards;

  private _model: Model<Api> | undefined;
  private _thinkingLevel: ModelThinkingLevel;
  private _rawSystemPrompt: string;
  private _systemPrompt: string;
  private _activeTools: string[];
  private _isStreaming = false;
  private _compacting = false;
  private _activated = false;
  private _disposed = false;
  private _pendingQueueTakeOpId?: string;
  private _turnAbort?: AbortController;
  private _compactAbort?: AbortController;
  private _activeRun?: Promise<void>;
  private _activeCompaction?: Promise<ManualCompactionResult>;
  private _waiter?: {
    resolve: (result: HecatosSessionWaitResult) => void;
    reject: (error: Error) => void;
    startedAt: number;
    timer: ReturnType<typeof setTimeout>;
    cleanup: () => void;
  };
  private readonly listeners = new Set<(event: any) => void>();
  private readonly formatSystemPrompt?: (prompt: string, activeTools: readonly string[]) => string;
  private readonly subagentScope?: HecatosToolModelScope["subagent"];
  private readonly transformContext?: (messages: any[]) => Promise<any[]>;
  private readonly beforeToolCall?: BrainSessionOptions["beforeToolCall"];
  private readonly _compactionEnabled: boolean | (() => boolean);
  private readonly _maxHotMessages?: number;
  private readonly _keepRecentMessages: number;
  private readonly _compactionThresholdRatio: number;
  private readonly _summaryTimeoutMs: number;
  private readonly _onCompacted?: (result: CompactContextResult) => void;
  private _lastCompactedHead = 0;

  /** Lightweight agent facade for test stream/auth hooks and state inspection. */
  readonly agent: {
    streamFunction?: LlmStreamFn;
    getApiKey?: (provider: string) => Promise<string | undefined>;
    readonly state: {
      messages: any[];
      model: Model<Api> | undefined;
      thinkingLevel: ModelThinkingLevel;
      systemPrompt: string;
      readonly tools: any[];
    };
    abort: () => void;
  };

  constructor(options: BrainSessionOptions) {
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.projection = options.projection;
    this.coordinator = options.coordinator;
    this._llmProvider = options.llmProvider;
    this.toolRegistry = options.toolRegistry;
    this.backend = options.backend;
    this._model = options.model;
    this._thinkingLevel = options.thinkingLevel ?? "off";
    this.formatSystemPrompt = options.formatSystemPrompt;
    this.subagentScope = options.subagentScope;
    this._activeTools = this.normalizeActiveTools(options.activeTools);
    this._rawSystemPrompt = options.systemPrompt;
    this._systemPrompt = this.applySystemPromptFormat(this._rawSystemPrompt);
    this.transformContext = options.transformContext;
    this.beforeToolCall = options.beforeToolCall;
    this._compactionEnabled = options.compaction?.enabled ?? true;
    const rawMaxHot = options.compaction?.maxHotMessages;
    this._maxHotMessages =
      typeof rawMaxHot === "number" && Number.isFinite(rawMaxHot) && Math.floor(rawMaxHot) >= 1
        ? Math.floor(rawMaxHot)
        : undefined;
    const defaultKeepRecent = this._maxHotMessages !== undefined
      ? Math.min(20, Math.max(2, this._maxHotMessages - 2))
      : 20;
    const rawKeep = options.compaction?.keepRecentMessages;
    this._keepRecentMessages =
      typeof rawKeep === "number" && Number.isFinite(rawKeep) && Math.floor(rawKeep) >= 1
        ? Math.floor(rawKeep)
        : defaultKeepRecent;
    this._compactionThresholdRatio = options.compaction?.thresholdRatio ?? 0.75;
    this._summaryTimeoutMs = options.compaction?.summaryTimeoutMs ?? 20_000;
    this._onCompacted = options.compaction?.onCompacted;

    const self = this;
    this.agent = {
      streamFunction: undefined,
      getApiKey: undefined,
      state: {
        get messages() { return self.projection.history; },
        set messages(_v: any[]) { /* Authoritative history lives in CommittedProjection. */ },
        get model() { return self._model; },
        set model(v: Model<Api> | undefined) { self._model = v; },
        get thinkingLevel() { return self._thinkingLevel; },
        set thinkingLevel(v: ModelThinkingLevel) { self._thinkingLevel = v; },
        get systemPrompt() { return self._systemPrompt; },
        set systemPrompt(v: string) {
          self._rawSystemPrompt = v;
          self._systemPrompt = self.applySystemPromptFormat(v);
        },
        get tools() { return self.toolRegistry.list(self._activeTools); },
      },
      abort: () => {
        void self.abort();
      },
    };
  }

  get model(): Model<Api> | undefined { return this._model; }
  get thinkingLevel(): ModelThinkingLevel { return this._thinkingLevel; }
  get systemPrompt(): string { return this._systemPrompt; }
  get isStreaming(): boolean { return this._isStreaming; }
  get isCompacting(): boolean { return this._compacting; }
  get isActivated(): boolean { return this._activated; }
  get isIdle(): boolean { return !this._isStreaming && !this._waiter && !this._compacting; }
  get messages(): any[] { return this.projection.history; }
  get llmProvider(): LlmProvider { return this._llmProvider; }
  setLlmProvider(provider: LlmProvider): void { this._llmProvider = provider; }

  private applySystemPromptFormat(rawPrompt: string): string {
    return this.formatSystemPrompt
      ? this.formatSystemPrompt(rawPrompt, this._activeTools)
      : rawPrompt;
  }

  private normalizeActiveTools(names: readonly string[]): string[] {
    const filtered = this.subagentScope
      ? names.filter((tool) => tool !== "subagent" && tool !== "session_plan")
      : names;
    return [...new Set<string>(filtered)];
  }

  getActiveToolNames(): string[] {
    return [...this._activeTools];
  }

  setActiveToolsByName(names: string[]): void {
    this._activeTools = this.normalizeActiveTools(names);
    this._systemPrompt = this.applySystemPromptFormat(this._rawSystemPrompt);
  }

  syncFromProjection(projection: CommittedProjection): void {
    if (projection.config.model) this._model = projection.config.model;
    if (projection.config.thinkingLevel) this._thinkingLevel = projection.config.thinkingLevel;
    if (Array.isArray(projection.config.tools)) {
      this._activeTools = this.normalizeActiveTools(projection.config.tools);
    }
    if (typeof projection.config.systemPrompt === "string") {
      this._rawSystemPrompt = projection.config.systemPrompt;
    }
    this._systemPrompt = this.applySystemPromptFormat(this._rawSystemPrompt);
  }

  subscribe(listener: (event: any) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: any): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break the Raft turn loop.
      }
    }
  }

  activateCommittedSession(): void {
    this._activated = true;
  }

  private _wakeSeq = 0;
  private readonly steerListeners = new Set<() => void>();

  private notifySteerListeners(): void {
    if (this._disposed || !this.backend.canConsumeQueue("steer")) return;
    for (const listener of [...this.steerListeners]) {
      try {
        listener();
      } catch {
        // Listener errors must not disrupt steer admission.
      }
    }
  }

  private onSteer(listener: () => void): () => void {
    this.steerListeners.add(listener);
    return () => {
      this.steerListeners.delete(listener);
    };
  }

  private async hasQueuedSteer(): Promise<boolean> {
    if (this._disposed || !this.backend.canConsumeQueue("steer")) return false;
    const queue = await this.coordinator.readQueue(this.sessionId, "main");
    return queue.steer.length > 0;
  }

  private wakeWaiter(reason: "event" | "user_input"): void {
    this._wakeSeq++;
    const w = this._waiter;
    if (!w) return;
    this._waiter = undefined;
    w.cleanup();
    w.resolve({ reason, waitedMs: Math.max(0, Date.now() - w.startedAt) });
  }

  async waitForSessionEvent(timeoutMs: number, signal?: AbortSignal): Promise<HecatosSessionWaitResult> {
    if (signal?.aborted) throw abortError();
    const startedAt = Date.now();
    for (;;) {
      const seqBefore = this._wakeSeq;
      if (signal?.aborted) throw abortError();
      const queue = await this.coordinator.readQueue(this.sessionId, "main");
      if (signal?.aborted) throw abortError();
      if (queue.steer.length > 0) return { reason: "user_input", waitedMs: Math.max(0, Date.now() - startedAt) };
      if (queue.events.length > 0) return { reason: "event", waitedMs: Math.max(0, Date.now() - startedAt) };
      if (this._wakeSeq !== seqBefore) continue;

      const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
      if (remainingMs === 0) return { reason: "timeout", waitedMs: Math.max(0, Date.now() - startedAt) };

      return new Promise<HecatosSessionWaitResult>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (this._waiter?.resolve === resolve) this._waiter = undefined;
          cleanup();
          reject(abortError());
        };
        const timer = setTimeout(() => {
          if (this._waiter?.resolve === resolve) this._waiter = undefined;
          cleanup();
          resolve({ reason: "timeout", waitedMs: Math.max(0, Date.now() - startedAt) });
        }, remainingMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        this._waiter = { resolve, reject, startedAt, timer, cleanup };
      });
    }
  }

  async steer(
    text: string,
    images?: any[],
    options?: { operationId?: string; timestamp?: number },
  ): Promise<void> {
    const message = {
      role: "user",
      content: [{ type: "text", text }, ...(images ?? [])],
      timestamp: options?.timestamp ?? Date.now(),
    };
    await this.coordinator.enqueueQueuedMessage(
      this.sessionId,
      "main",
      "steer",
      message,
      options?.operationId ?? randomUUID(),
      text,
    );
    this.wakeWaiter("user_input");
    this.notifySteerListeners();
  }

  async followUp(
    text: string,
    images?: any[],
    options?: { operationId?: string; timestamp?: number },
  ): Promise<void> {
    const message = {
      role: "user",
      content: [{ type: "text", text }, ...(images ?? [])],
      timestamp: options?.timestamp ?? Date.now(),
    };
    await this.coordinator.enqueueQueuedMessage(
      this.sessionId,
      "main",
      "followUp",
      message,
      options?.operationId ?? randomUUID(),
      text,
    );
  }

  async postEvent(
    message: { customType: string; content: any; display?: boolean; details?: any; timestamp?: number },
    options?: { deliveryId?: string; timestamp?: number },
  ): Promise<{ sessionId: string; deliveryId: string; accepted: true }> {
    this.backend.assertExecution();
    if (TRUSTED_CUSTOM_TYPES.has(String(message.customType ?? ""))) {
      throw new Error(`Reserved internal customType "${message.customType}" cannot be posted via external postEvent`);
    }
    const deliveryId = options?.deliveryId
      ?? (typeof message.details?.deliveryId === "string" ? message.details.deliveryId : undefined)
      ?? `event-${randomUUID()}`;
    const timestamp = options?.timestamp
      ?? (typeof message.details?.deliveryTimestamp === "number" ? message.details.deliveryTimestamp : undefined)
      ?? message.timestamp
      ?? Date.now();
    const customMsg = {
      role: "custom",
      customType: message.customType,
      content: message.content,
      display: message.display ?? true,
      details: message.details,
      timestamp,
    };
    const existing = await this.coordinator.lookupQueuedEvent(deliveryId);
    if (!existing) {
      await this.coordinator.enqueueQueuedMessage(this.sessionId, "main", "events", customMsg, deliveryId);
      this.wakeWaiter("event");
    }
    return { sessionId: this.sessionId, deliveryId, accepted: true };
  }

  async sendCustomMessage(
    message: { customType: string; content: any; display?: boolean; details?: any; timestamp?: number },
    options?: { triggerTurn?: boolean; deliverAs?: string; internalAuthToken?: symbol },
  ): Promise<void> {
    this.backend.assertExecution();
    const customTypeStr = String(message.customType ?? "");
    if (customTypeStr === "context-compaction") {
      throw new Error(`Reserved customType "context-compaction" can only be produced by session compaction`);
    }
    if (customTypeStr === "brain-takeover" && options?.internalAuthToken !== BRAIN_INTERNAL_CUSTOM_TOKEN) {
      throw new Error(`Reserved customType "brain-takeover" requires internal Brain Host authorization`);
    }
    const details = message.details as Record<string, any> | undefined;
    const watcherMessage = ["node-bg-result", "node-worker-result", "node-worker-input-required"].includes(String(message.customType));
    const deliveryId = watcherMessage && typeof details?.deliveryId === "string" && details.deliveryId.startsWith("watcher-")
      ? details.deliveryId
      : undefined;
    const timestamp = deliveryId && typeof details?.deliveryTimestamp === "number" && Number.isSafeInteger(details.deliveryTimestamp)
      ? details.deliveryTimestamp
      : (message.timestamp ?? Date.now());
    const customMsg = {
      role: "custom",
      customType: message.customType,
      content: message.content,
      display: message.display ?? true,
      details: message.details,
      timestamp,
    };
    const immediate = options?.triggerTurn !== false;
    const receipt = await this.coordinator.commit(
      this.sessionId,
      "main",
      "external_event",
      customMsg,
      immediate ? customMsg : undefined,
      deliveryId ? `${this.sessionId}:external:${deliveryId}` : undefined,
    );
    if (immediate) {
      this.emitMessageEnd(customMsg, receipt);
    }
    if (options?.triggerTurn) {
      await this.runTurnLoop();
    }
  }

  async clearQueueCommitted(operationId?: string): Promise<{ steering: string[]; followUp: string[] }> {
    this.backend.assertExecution();
    const receipt = await this.coordinator.clearQueuedUserMessages(
      this.sessionId,
      "main",
      operationId ?? randomUUID(),
    );
    if (receipt.queueEffect?.kind === "clear") {
      return { steering: [...receipt.queueEffect.steering], followUp: [...receipt.queueEffect.followUp] };
    }
    return { steering: [], followUp: [] };
  }

  private async takeNextQueueBatch(allowFollowUp = true, allowEvents = true): Promise<boolean> {
    if (this._disposed) return false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this._disposed) return false;
      const queue = await this.coordinator.readQueue(this.sessionId, "main");
      let lane: QueueLane | undefined;
      let itemIds: string[] = [];

      // Match Raft FSM / StageStore priority: steer ALWAYS precedes events and followUp.
      if (queue.steer.length > 0) {
        if (this.backend.canConsumeQueue("steer")) {
          lane = "steer";
          const all = queue.modes?.steer === "all";
          itemIds = all ? queue.steer.map((i) => i.itemId) : [queue.steer[0].itemId];
        }
      } else if (allowEvents && queue.events.length > 0 && this.backend.canConsumeQueue("events")) {
        lane = "events";
        const count = eventBatchSize(queue.events);
        itemIds = queue.events.slice(0, count).map((i) => i.itemId);
      } else if (allowFollowUp && queue.followUp.length > 0 && this.backend.canConsumeQueue("followUp")) {
        lane = "followUp";
        const all = queue.modes?.followUp === "all";
        itemIds = all ? queue.followUp.map((i) => i.itemId) : [queue.followUp[0].itemId];
      }

      if (!lane || itemIds.length === 0) return false;

      const opId = `${this.sessionId}:take:${lane}:${randomUUID()}`;
      this._pendingQueueTakeOpId = opId;
      try {
        const receipt = await this.coordinator.takeQueuedMessages(this.sessionId, "main", lane, itemIds, opId);
        this._pendingQueueTakeOpId = undefined;
        this.emitTakenMessages(receipt);
        return true;
      } catch (error) {
        // Only clear _pendingQueueTakeOpId on a definitive StageConflictError (never committed).
        // On StageCommitUnavailableError (lost ACK), retain _pendingQueueTakeOpId so
        // resumePendingQueueTake() can reconcile the confirmed receipt on recovery.
        if (error instanceof StageConflictError) {
          this._pendingQueueTakeOpId = undefined;
          if (
            attempt < 2 &&
            !(error instanceof StageHeadConflictError) &&
            /steer queue has priority|does not match (?:the )?committed queue head/i.test(error.message)
          ) {
            continue;
          }
        }
        throw error;
      }
    }
    return false;
  }

  private emitTakenMessages(receipt: StageReceipt): void {
    if (receipt.queueEffect?.kind !== "take") return;
    for (const item of receipt.queueEffect.items) {
      this.emitMessageEnd(item.message, receipt, item.itemId);
    }
  }

  private emitMessageEnd(message: unknown, receipt?: StageReceipt, itemId?: string): void {
    if (!message || typeof message !== "object") return;
    if (receipt && !committedMessageReceipt(message)) {
      attachCommittedMessageReceipt(message, receipt.stageId, receipt.index, itemId);
    }
    this.emit({ type: "message_end", message });
  }

  async resumePendingQueueTake(autoRun = true): Promise<boolean> {
    if (!this._pendingQueueTakeOpId || this._isStreaming || this._compacting || this._disposed) return false;
    const stageId = this._pendingQueueTakeOpId;
    const confirmed = this.projection.stages.find((s) => s.stage.stageId === stageId);
    this._pendingQueueTakeOpId = undefined;
    if (!confirmed || confirmed.receipt.queueEffect?.kind !== "take" || confirmed.receipt.queueEffect.items.length === 0) {
      return false;
    }
    this.emitTakenMessages(confirmed.receipt);
    if (autoRun) {
      await this.runTurnLoop();
    }
    return true;
  }

  async continueTurn(): Promise<void> {
    if (this._isStreaming || this._compacting || this._disposed) return;
    await this.runTurnLoop();
  }

  async resumeCommittedQueue(): Promise<boolean> {
    if (!this._activated || this._isStreaming || this._compacting || this._disposed) return false;
    this.backend.assertExecution();
    const took = await this.takeNextQueueBatch();
    if (!took) return false;
    await this.runTurnLoop();
    return true;
  }

  async abort(): Promise<void> {
    if (this._waiter) {
      const w = this._waiter;
      this._waiter = undefined;
      w.cleanup();
      w.reject(abortError());
    }
    this._turnAbort?.abort();
    this._compactAbort?.abort();
    const running = this._activeRun;
    if (running) {
      await running.catch(() => {});
    }
    const compacting = this._activeCompaction;
    if (compacting) {
      await compacting.catch(() => {});
    }
  }

  dispose(): void {
    this._disposed = true;
    this._activated = false;
    if (this._waiter) {
      const w = this._waiter;
      this._waiter = undefined;
      w.cleanup();
      w.reject(abortError());
    }
    this._turnAbort?.abort();
    this._compactAbort?.abort();
    this.listeners.clear();
    this.steerListeners.clear();
  }

  private buildToolContext(): HecatosToolContext {
    return createHecatosToolContext({
      sessionId: this.sessionId,
      activeTools: this.getActiveToolNames(),
      cwd: this.cwd,
      model: this._model,
      getBranch: () => this.projection.manager.getBranch(),
      hasUI: false,
      resolveModel: (provider, id) => this.llmProvider.getModel(provider, id),
      waitForSessionEvent: (timeoutMs, signal) => this.waitForSessionEvent(timeoutMs, signal),
      onSteer: (listener) => this.onSteer(listener),
      hasQueuedSteer: () => this.hasQueuedSteer(),
    });
  }

  private effectiveActiveTools(): string[] {
    const tools = [...this._activeTools];
    if (this.toolRegistry.has("node_recover") && !tools.includes("node_recover")) {
      const hasRecoverableNodeTool = tools.some(
        (t) => t.startsWith("node_") && t !== "node_status" && t !== "node_recover",
      );
      if ((!this.subagentScope && hasRecoverableNodeTool) || (this.subagentScope && sessionIsRecovering(this.sessionId))) {
        tools.push("node_recover");
      }
    }
    return tools;
  }

  private modelTools() {
    return this.toolRegistry.toPiAiTools(this.effectiveActiveTools(), {
      subagent: this.subagentScope,
      recovering: sessionIsRecovering(this.sessionId),
    });
  }

  private runTurnLoop(): Promise<void> {
    if (this._compacting) {
      return Promise.reject(new StageConflictError("session is currently compacting"));
    }
    if (this._activeRun) return this._activeRun;
    const task = this.executeTurnLoop().finally(() => {
      if (this._activeRun === task) this._activeRun = undefined;
    });
    this._activeRun = task;
    return task;
  }

  private async executeTurnLoop(): Promise<void> {
    if (this._disposed || this._compacting) return;
    this._isStreaming = true;
    const controller = new AbortController();
    this._turnAbort = controller;
    const signal = controller.signal;
    this.emit({ type: "agent_start" });

    try {
      let consecutiveRecoveryBlocks = 0;
      let overflowRetries = 0;
      let forceEmergencyToolPrune = false;
      let skipPreTurnAutoCompact = false;
      while (!signal.aborted && !this._disposed) {
        await this.backend.assertReady();
        this.backend.assertExecution();
        const model = this._model;
        if (!model) throw new Error("managed session needs an available model before execution");

        const contextWindow = typeof (model as any).contextWindow === "number" && (model as any).contextWindow > 0
          ? (model as any).contextWindow
          : 128_000;
        const tools = this.modelTools();
        const overheadTokens = estimateOverheadTokens(this._systemPrompt, tools);

        const buildEffectiveHistory = (mode: SoftPruneMode) =>
          softPruneStaleToolResults(structuredClone(this.projection.history), {
            contextWindow,
            overheadTokens,
            softThresholdRatio: DEFAULT_SOFT_PRUNE_RATIO,
            mode,
            estimateMessagesTokens: estimateHistoryTokens,
          });

        let softPruneMode: SoftPruneMode = forceEmergencyToolPrune ? "emergency" : "prior_turns";
        let softView = buildEffectiveHistory(softPruneMode);

        if (skipPreTurnAutoCompact) {
          skipPreTurnAutoCompact = false;
        } else {
          const compacted = await this.maybeCompactContext(model, signal, {
            overheadTokens,
            effectiveHistory: softView.messages,
            softPruned: softView.pruned,
            softPruneMode,
            lastUserIdx: softView.lastUserIdx,
          });
          if (signal.aborted || this._disposed) break;
          if (compacted) {
            forceEmergencyToolPrune = false;
            softPruneMode = "prior_turns";
            softView = buildEffectiveHistory("prior_turns");
          }
        }

        let historyMessages = softView.messages;
        if (this.transformContext) {
          historyMessages = await this.transformContext(historyMessages);
        }
        const llmMessages = convertHistoryToLlmMessages(historyMessages);
        const lastSentTokens = overheadTokens + estimateHistoryTokens(llmMessages);
        const context: Context = {
          systemPrompt: this._systemPrompt,
          messages: llmMessages,
          ...(tools.length > 0 ? { tools } : {}),
        };
        const reasoning: ThinkingLevel | undefined = this._thinkingLevel && this._thinkingLevel !== "off"
          ? this._thinkingLevel as ThinkingLevel
          : undefined;

        // 1. Commit generation_context stage BEFORE provider dispatch.
        const generationCommitment: Record<string, unknown> = {
          model: {
            provider: model.provider,
            id: model.id,
            api: model.api,
            ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
          },
          ...(reasoning !== undefined ? { reasoning } : {}),
          historyHead: this.projection.index,
          messageCount: llmMessages.length,
          messagesSha256: sha256Json(llmMessages),
          systemPromptSha256: sha256Text(this._systemPrompt),
          toolNames: this.effectiveActiveTools(),
          toolsSha256: sha256Json(tools),
        };
        await this.coordinator.commit(
          this.sessionId,
          "main",
          "generation_context",
          generationCommitment,
        );

        // 2. Async auth resolution (with post-auth dispatch fencing).
        // Do NOT pass auth.auth.apiKey as an override when using llmProvider.stream():
        // pi-ai treats an explicit apiKey override as short-circuiting OAuth toAuth(),
        // which would drop OAuth-derived baseUrl/headers (e.g. GitHub Copilot proxy-ep).
        let apiKey: string | undefined;
        let authError: AssistantMessage | undefined;
        try {
          if (typeof this.agent.getApiKey === "function") {
            apiKey = await this.agent.getApiKey(model.provider);
          } else if (!this.agent.streamFunction) {
            await this.llmProvider.getAuth(model);
          }
        } catch (error) {
          if (signal.aborted || this._disposed || isAbortError(error)) {
            break;
          }
          if (isInfrastructureBarrierError(error)) {
            throw error;
          }
          const msg = error instanceof Error ? error.message : String(error);
          authError = createErrorAssistantMessage(model, msg, "error");
        }
        if (signal.aborted || this._disposed) break;
        await this.backend.assertDispatchReady();

        // 3. Stream assistant response (or surface auth failure as a committed error message).
        let assistantMsg: AssistantMessage | undefined = authError;
        let startedMessage = false;
        let emittedStreamDelta = false;
        if (!assistantMsg) {
          const streamFn = this.agent.streamFunction ?? ((m, c, o) => this.llmProvider.stream(m, c, o));
          const eventStream = streamFn(model, context, {
            reasoning,
            signal,
            ...(apiKey !== undefined ? { apiKey } : {}),
            sessionId: this.sessionId,
          });

          try {
            for await (const ev of eventStream) {
              if (ev.type === "start") {
                startedMessage = true;
                this.emit({ type: "message_start", message: ev.partial });
              } else if (
                ev.type === "text_start" || ev.type === "text_delta" || ev.type === "text_end"
                || ev.type === "thinking_start" || ev.type === "thinking_delta" || ev.type === "thinking_end"
                || ev.type === "toolcall_start" || ev.type === "toolcall_delta" || ev.type === "toolcall_end"
              ) {
                emittedStreamDelta = true;
                this.emit({ type: "message_update", assistantMessageEvent: ev, message: ev.partial });
              } else if (ev.type === "done") {
                assistantMsg = ev.message;
              } else if (ev.type === "error") {
                assistantMsg = ev.error;
              }
            }
            if (!assistantMsg) {
              assistantMsg = await eventStream.result();
            }
          } catch (error) {
            if (signal.aborted || this._disposed || isAbortError(error)) {
              break;
            }
            if (isInfrastructureBarrierError(error)) {
              throw error;
            }
            const msg = error instanceof Error ? error.message : String(error);
            assistantMsg = createErrorAssistantMessage(model, msg, "error");
          }
        }

        if (signal.aborted || this._disposed) break;
        if (!assistantMsg) break;

        // 3b. Bounded reactive recovery on context-window overflow (max 1 retry per turn,
        //     only when no partial deltas were streamed to clients and not an auth error).
        if (
          !authError &&
          !emittedStreamDelta &&
          overflowRetries < 1 &&
          isRetryableContextOverflow(assistantMsg, contextWindow)
        ) {
          const compacted = await this.maybeCompactContext(model, signal, {
            force: true,
            emergency: true,
            overheadTokens,
          });
          if (signal.aborted || this._disposed) break;

          let postCompactionTokens = lastSentTokens;
          if (compacted) {
            let postHist = buildEffectiveHistory("prior_turns").messages;
            if (this.transformContext) {
              postHist = await this.transformContext(postHist);
            }
            postCompactionTokens = overheadTokens + estimateHistoryTokens(convertHistoryToLlmMessages(postHist));
          }

          let shouldEnableEmergencyPrune = !compacted || postCompactionTokens > Math.floor(contextWindow * 0.75);
          let emergencyTokens = postCompactionTokens;
          if (shouldEnableEmergencyPrune) {
            const emergencyView = buildEffectiveHistory("emergency");
            let emergencyHist = emergencyView.messages;
            if (this.transformContext) {
              emergencyHist = await this.transformContext(emergencyHist);
            }
            emergencyTokens = overheadTokens + estimateHistoryTokens(convertHistoryToLlmMessages(emergencyHist));
            if (emergencyTokens >= lastSentTokens && !compacted) {
              shouldEnableEmergencyPrune = false;
            }
          }

          if (compacted || (shouldEnableEmergencyPrune && emergencyTokens < lastSentTokens)) {
            forceEmergencyToolPrune = shouldEnableEmergencyPrune;
            overflowRetries++;
            skipPreTurnAutoCompact = true;
            continue;
          }
        }

        if (signal.aborted || this._disposed) break;
        if (!startedMessage && assistantMsg) {
          this.emit({ type: "message_start", message: assistantMsg });
        }

        // 4. Commit assistant_message stage.
        this.backend.assertExecution();
        const assistantReceipt = await this.coordinator.commit(
          this.sessionId,
          "main",
          "assistant_message",
          assistantMsg,
          assistantMsg,
        );
        const assistantStageId = assistantReceipt.stageId;
        this.emitMessageEnd(assistantMsg, assistantReceipt);

        if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
          break;
        }
        overflowRetries = 0;
        forceEmergencyToolPrune = false;

        const toolCalls = (Array.isArray(assistantMsg.content) ? assistantMsg.content : [])
          .filter((b): b is ToolCall => Boolean(b && typeof b === "object" && b.type === "toolCall"));

        if (toolCalls.length === 0) {
          // Check if higher-priority steer (or events/followUp when activated) arrived while streaming.
          if (!signal.aborted && !this._disposed && await this.takeNextQueueBatch(this._activated, this._activated)) {
            continue;
          }
          break;
        }

        // 5. Execute tool call batch with gate + validation + stage barriers.
        let terminated = false;
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          if (this._disposed) {
            terminated = true;
            break;
          }
          if (signal.aborted) {
            await this.commitSkippedRemainingToolCalls(toolCalls, i, assistantStageId, "user_abort");
            terminated = true;
            break;
          }
          if (i > 0 && this.backend.canConsumeQueue("steer")) {
            const queue = await this.coordinator.readQueue(this.sessionId, "main");
            if (this._disposed) {
              terminated = true;
              break;
            }
            if (signal.aborted) {
              await this.commitSkippedRemainingToolCalls(toolCalls, i, assistantStageId, "user_abort");
              terminated = true;
              break;
            }
            if (queue.steer.length > 0) {
              await this.commitSkippedRemainingToolCalls(toolCalls, i, assistantStageId, "user_steer");
              break;
            }
          }
          const callInstanceId = typeof tc.id === "string" ? invocationId(assistantStageId, tc.id) : undefined;
          const ctx = this.buildToolContext();
          const tool = this.toolRegistry.get(tc.name);
          const isToolActive = this.effectiveActiveTools().includes(tc.name);

          // 5a. Pre-stage gate (e.g., Subagent fail-closed gate: zero Raft dirty write on block).
          if (this.beforeToolCall) {
            const verdict = await this.beforeToolCall(
              { toolCallId: tc.id, toolName: tc.name, input: tc.arguments },
              ctx,
            );
            if (verdict?.block) {
              const errMsg = verdict.reason || `Tool "${tc.name}" blocked by policy`;
              await this.commitToolResult(tc.id, tc.name, {
                content: [{ type: "text", text: errMsg }],
                details: { blocked: true },
                isError: true,
              }, callInstanceId);
              if (verdict.terminate) {
                terminated = true;
                break;
              }
              continue;
            }
          }

          if (!tool || !isToolActive) {
            await this.commitToolResult(tc.id, tc.name, {
              content: [{ type: "text", text: `Tool "${tc.name}" is not available in this session.` }],
              details: {},
              isError: true,
            }, callInstanceId);
            continue;
          }

          // 5b. Schema validation before tool_call stage commit.
          let validatedArgs: any;
          try {
            const hasLegacyRecovery =
              tool.legacyRecoveryParameters !== undefined &&
              tc.arguments !== null &&
              typeof tc.arguments === "object" &&
              !Array.isArray(tc.arguments) &&
              Object.prototype.hasOwnProperty.call(tc.arguments, "recovery") &&
              (tc.arguments as Record<string, unknown>).recovery !== undefined;
            const validationTool = hasLegacyRecovery
              ? { name: tool.name, description: tool.description, parameters: tool.legacyRecoveryParameters! }
              : toPiAiTool(tool);
            validatedArgs = validateToolArguments(validationTool, tc);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            await this.commitToolResult(tc.id, tc.name, {
              content: [{ type: "text", text: msg }],
              details: {},
              isError: true,
            }, callInstanceId);
            continue;
          }

          // 5c. Commit tool_call stage BEFORE executing tool.
          this.backend.assertExecution();
          await this.coordinator.commit(
            this.sessionId,
            "main",
            "tool_call",
            {
              ...(callInstanceId ? { callInstanceId } : {}),
              toolCallId: tc.id,
              toolName: tc.name,
              input: validatedArgs,
            },
            undefined,
            `${this.sessionId}:tool:${callInstanceId ?? tc.id}`,
          );

          this.emit({ type: "tool_execution_start", toolCallId: tc.id, toolName: tc.name, args: validatedArgs });

          // 5d. Execute tool and commit tool_result; always notify command-lane slot settlement.
          let result: { content: any[]; details?: any; isError?: boolean };
          let wasRecoveryPolicyBlocked = false;
          try {
            try {
              result = await withToolStageContext(
                this.sessionId,
                tc.id,
                () => tool.execute(
                  tc.id,
                  validatedArgs,
                  signal,
                  (partial) => this.emit({ type: "tool_execution_update", toolCallId: tc.id, toolName: tc.name, partialResult: partial }),
                  ctx,
                ),
                callInstanceId,
              );
            } catch (error) {
              if (isInfrastructureBarrierError(error)) {
                throw error;
              }
              if (tc.name === "session_wait" && (signal.aborted || isAbortError(error))) {
                const interruptedMsg = {
                  role: "toolResult",
                  toolCallId: tc.id,
                  ...(callInstanceId ? { callInstanceId } : {}),
                  toolName: tc.name,
                  content: [{ type: "text", text: "Session wait interrupted." }],
                  details: { interrupted: true },
                  isError: true,
                  timestamp: Date.now(),
                };
                if (!this._disposed) {
                  this.emit({
                    type: "tool_execution_end",
                    toolCallId: tc.id,
                    toolName: tc.name,
                    result: { content: interruptedMsg.content, details: interruptedMsg.details, isError: true },
                    isError: true,
                  });
                  try {
                    const waitReceipt = await this.coordinator.commit(
                      this.sessionId,
                      "main",
                      "tool_result",
                      interruptedMsg,
                      interruptedMsg,
                      `${this.sessionId}:wait-interrupted:${callInstanceId ?? tc.id}`,
                    );
                    this.emitMessageEnd(interruptedMsg, waitReceipt);
                  } catch {
                    // Best-effort on shutdown/abort.
                  }
                  if (signal.aborted) {
                    await this.commitSkippedRemainingToolCalls(toolCalls, i + 1, assistantStageId, "user_abort");
                  }
                }
                terminated = true;
                break;
              }
              if (this._disposed) {
                terminated = true;
                break;
              }
              if (signal.aborted) {
                await this.commitAbortedToolIfSafe(tc, callInstanceId);
                await this.commitSkippedRemainingToolCalls(toolCalls, i + 1, assistantStageId, "user_abort");
                terminated = true;
                break;
              }
              wasRecoveryPolicyBlocked = isRecoveryActionBlockedError(error);
              result = {
                content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                details: wasRecoveryPolicyBlocked ? { errorCode: "recovery_action_blocked" } : {},
                isError: true,
              };
            }

            if (this._disposed) {
              terminated = true;
              break;
            }

            this.emit({
              type: "tool_execution_end",
              toolCallId: tc.id,
              toolName: tc.name,
              result,
              isError: Boolean(result.isError),
            });

            // 5e. Commit tool_result stage.
            await this.commitToolResult(tc.id, tc.name, result, callInstanceId);

            if (wasRecoveryPolicyBlocked) {
              consecutiveRecoveryBlocks++;
              if (consecutiveRecoveryBlocks >= 3) {
                await this.commitSkippedRemainingToolCalls(toolCalls, i + 1, assistantStageId, "recovery_circuit_breaker");
                terminated = true;
                break;
              }
            } else {
              consecutiveRecoveryBlocks = 0;
            }
          } finally {
            if (callInstanceId) notifyCommandSlotSettled(callInstanceId);
          }
        }

        if (terminated || signal.aborted || this._disposed) break;

        // If steer (or events when activated) arrived during tool execution, consume them before next model turn
        // (do NOT consume followUp mid-tool-loop; keep events paused during unactivated takeover turns).
        await this.takeNextQueueBatch(false, this._activated);
      }
    } finally {
      this._isStreaming = false;
      if (this._turnAbort === controller) this._turnAbort = undefined;
      this.emit({ type: "agent_end" });
      this.emit({ type: "agent_settled" });
    }
  }

  private isCompactionEnabled(): boolean {
    const enabled = typeof this._compactionEnabled === "function"
      ? this._compactionEnabled()
      : this._compactionEnabled;
    return Boolean(enabled && this.coordinator.supportsContextCompaction() && !this.sessionId.startsWith("subagent-"));
  }

  private async resolveMaxCutIndex(): Promise<number | undefined> {
    let ceiling: number | undefined;
    const holdIdx = earliestActiveHoldIndex(this.projection.stages);
    if (holdIdx !== undefined) {
      ceiling = holdIdx - 1;
    }
    try {
      const queue = await this.coordinator.readQueue(this.sessionId, "main");
      const queuedIds = new Set<string>();
      for (const lane of [queue.steer, queue.followUp, queue.nextTurn, queue.events]) {
        for (const entry of lane) queuedIds.add(entry.itemId);
      }
      if (queuedIds.size > 0) {
        for (const item of this.projection.stages) {
          if (queuedIds.has(item.stage.stageId)) {
            const candidate = item.receipt.index - 1;
            if (ceiling === undefined || candidate < ceiling) ceiling = candidate;
          }
        }
      }
    } catch {
      // Best-effort pre-check; FSM Gate 5 still enforces deterministically.
    }
    return ceiling;
  }

  private async maybeCompactContext(
    model: Model<Api>,
    signal: AbortSignal,
    options: {
      force?: boolean;
      emergency?: boolean;
      overheadTokens?: number;
      effectiveHistory?: readonly any[];
      softPruned?: boolean;
      softPruneMode?: SoftPruneMode;
      lastUserIdx?: number;
    } = {},
  ): Promise<boolean> {
    if (!this.isCompactionEnabled()) return false;
    const currentHead = this.projection.index;
    if (!options.force && currentHead <= this._lastCompactedHead) return false;

    const history = this.projection.history;
    const contextWindow = typeof (model as any).contextWindow === "number" && (model as any).contextWindow > 0
      ? (model as any).contextWindow
      : 128_000;
    const overheadTokens = options.overheadTokens ?? estimateOverheadTokens(this._systemPrompt, this.modelTools());
    const effectiveHistory = options.effectiveHistory ?? history;
    const usedTokens = estimateContextUsageTokens({
      history,
      effectiveHistory,
      model,
      overheadTokens,
      contextWindow,
      softThresholdRatio: DEFAULT_SOFT_PRUNE_RATIO,
      softPruned: Boolean(options.softPruned),
      softPruneMode: options.softPruneMode,
      lastUserIdx: options.lastUserIdx,
      estimateMessageTokensFn: estimateMessageTokens,
      estimateMessagesTokensFn: estimateHistoryTokens,
    });
    const overMessageLimit = this._maxHotMessages !== undefined && history.length > this._maxHotMessages;
    const overTokenLimit = usedTokens > contextWindow * this._compactionThresholdRatio;
    if (!options.force && !overMessageLimit && !overTokenLimit) return false;

    const reservedOutput = Math.min(model.maxTokens || 4_096, Math.floor(contextWindow / 4));
    const availableTokens = Math.max(0, contextWindow - reservedOutput - overheadTokens);
    const maxRetainedTokens = options.emergency
      ? Math.floor(availableTokens * 0.25)
      : overTokenLimit
        ? Math.floor(availableTokens * 0.45)
        : Math.floor(availableTokens * 0.55);
    const maxCutIndex = await this.resolveMaxCutIndex();
    if (signal.aborted || this._disposed) return false;

    // Always pass uncloned `this.projection.history` so WeakMap receipt identity is preserved.
    const plan = selectCompactionCutPlan({
      history,
      stages: this.projection.stages,
      compactedBefore: this.projection.compactedBeforeIndex,
      currentHead,
      keepRecentMessages: this._keepRecentMessages,
      maxRetainedTokens,
      minPrunedMessages: options.emergency ? 1 : overTokenLimit ? 2 : 4,
      minKeepMessages: options.emergency ? 1 : 2,
      maxCutIndex,
    });
    if (!plan) {
      if (!options.force) this._lastCompactedHead = currentHead;
      return false;
    }

    const finalContextBytes = Math.max(
      0,
      Math.floor((availableTokens - estimateHistoryTokens(plan.retainedMessages)) * 3.5),
    );
    const summaryMessage = await generateCompactionSummaryMessage({
      sessionId: this.sessionId,
      model,
      llmProvider: this.llmProvider,
      hasCustomStreamOverride: Boolean(this.agent.streamFunction),
      summaryTimeoutMs: this._summaryTimeoutMs,
      signal,
      plan,
      finalContextBytes,
    });
    if (signal.aborted || this._disposed) return false;
    this.backend.assertExecution();

    try {
      const res = await this.coordinator.compactContext(
        this.sessionId,
        "main",
        plan.chosenCutIndex,
        summaryMessage,
      );
      this._lastCompactedHead = res.receipt.head;
      this._onCompacted?.(res);
      return true;
    } catch (error) {
      if (error instanceof StageHeadConflictError) throw error;
      if (error instanceof StageConflictError) {
        if (!options.force) this._lastCompactedHead = currentHead;
        return false;
      }
      throw error;
    }
  }

  /**
   * Manually trigger immediate context compaction on an idle session (used by `/compact [focus]`).
   * Synchronously acquires `_compacting` before the first await and aborts cleanly on `dispose()` / `abort()`.
   */
  compactNow(options?: { instructions?: string; signal?: AbortSignal }): Promise<ManualCompactionResult> {
    let validatedInstructions: string | undefined;
    let model: Model<Api>;
    try {
      validatedInstructions = validateCompactionInstructions(options?.instructions);
      // Check execution eligibility before generic _disposed so step-down maps to 503.
      this.backend.assertExecution();
      if (this._disposed) {
        throw new StageCommitUnavailableError("session-disposed", new Error("session is disposed"));
      }
      if (this.sessionId.startsWith("subagent-")) {
        throw new StageConflictError("subagent sessions do not support manual context compaction");
      }
      if (!this.isCompactionEnabled()) {
        throw new StageConflictError("context compaction is not enabled for this session");
      }
      if (this._isStreaming || this._activeRun) {
        throw new StageConflictError("wait for the active turn to finish before compacting");
      }
      if (this._compacting) {
        throw new StageConflictError("context compaction is already in progress for this session");
      }
      if (!this._model) {
        throw new StageConflictError("session needs an available model before compacting");
      }
      model = this._model;
    } catch (error) {
      return Promise.reject(error);
    }

    this._compacting = true;
    const controller = new AbortController();
    this._compactAbort = controller;
    const signal = options?.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    const run = async (): Promise<ManualCompactionResult> => {
      await this.backend.assertDispatchReady();
      if (this._disposed) {
        throw new StageCommitUnavailableError("session-disposed", new Error("session is disposed"));
      }
      if (signal.aborted) {
        throw abortError();
      }

      const currentHead = this.projection.index;
      const history = this.projection.history;
      const contextWindow = typeof (model as any).contextWindow === "number" && (model as any).contextWindow > 0
        ? (model as any).contextWindow
        : 128_000;
      const overheadTokens = estimateOverheadTokens(this._systemPrompt, this.modelTools());
      const reservedOutput = Math.min(model.maxTokens || 4_096, Math.floor(contextWindow / 4));
      const availableTokens = Math.max(0, contextWindow - reservedOutput - overheadTokens);
      const maxCutIndex = await this.resolveMaxCutIndex();
      this.backend.assertExecution();
      if (this._disposed) {
        throw new StageCommitUnavailableError("session-disposed", new Error("session was disposed during compaction"));
      }
      if (signal.aborted) {
        throw abortError();
      }

      const plan = selectCompactionCutPlan({
        history,
        stages: this.projection.stages,
        compactedBefore: this.projection.compactedBeforeIndex,
        currentHead,
        keepRecentMessages: Math.min(this._keepRecentMessages, 6),
        maxRetainedTokens: Math.floor(availableTokens * 0.35),
        minPrunedMessages: 2,
        minKeepMessages: 1,
        maxCutIndex,
      });
      if (!plan) {
        return {
          compacted: false,
          reason: history.length < 3 ? "not_enough_messages" : "no_valid_cut",
        };
      }

      const finalContextBytes = Math.max(
        0,
        Math.floor((availableTokens - estimateHistoryTokens(plan.retainedMessages)) * 3.5),
      );
      const summaryMessage = await generateCompactionSummaryMessage({
        sessionId: this.sessionId,
        model,
        llmProvider: this.llmProvider,
        hasCustomStreamOverride: Boolean(this.agent.streamFunction),
        summaryTimeoutMs: this._summaryTimeoutMs,
        signal,
        plan,
        finalContextBytes,
        instructions: validatedInstructions,
      });

      this.backend.assertExecution();
      if (this._disposed) {
        throw new StageCommitUnavailableError("session-disposed", new Error("session was disposed during compaction"));
      }
      if (signal.aborted) {
        throw abortError();
      }
      if (this._isStreaming || this._activeRun) {
        throw new StageConflictError("session became active during compaction");
      }

      const res = await this.coordinator.compactContext(
        this.sessionId,
        "main",
        plan.chosenCutIndex,
        summaryMessage,
      );
      this._lastCompactedHead = res.receipt.head;
      this._onCompacted?.(res);
      return {
        compacted: true,
        prunedMessages: plan.chosenPrunedMessages.length,
        removedStages: res.removedStages,
        compactedBeforeIndex: res.compactedBeforeIndex,
      };
    };

    const task = run().finally(() => {
      this._compacting = false;
      if (this._compactAbort === controller) {
        this._compactAbort = undefined;
      }
      if (this._activeCompaction === task) {
        this._activeCompaction = undefined;
      }
    });
    this._activeCompaction = task;
    return task;
  }

  private async commitAbortedToolIfSafe(tc: ToolCall, callInstanceId: string | undefined): Promise<void> {
    if (this._disposed) return;
    let stages;
    try {
      stages = await this.coordinator.readStages(this.sessionId, "main");
    } catch (error) {
      if (isInfrastructureBarrierError(error)) throw error;
      return;
    }
    if (this._disposed) return;
    const matchInv = (list: ReturnType<typeof toolInvocations>) =>
      callInstanceId !== undefined
        ? list.find((item) => item.id === callInstanceId)
        : list.find((item) => item.toolCallId === tc.id);
    const storeInv = matchInv(toolInvocations(stages));
    const projInv = matchInv(toolInvocations(this.projection.stages));
    // Fail-closed: if any node_request stage was committed for this call, preserve recovery invariant.
    if ((storeInv && storeInv.requests.length > 0) || (projInv && projInv.requests.length > 0)) {
      return;
    }
    if (storeInv?.result || projInv?.result) {
      return;
    }
    this.backend.assertExecution();
    const interruptedMsg = {
      role: "toolResult",
      toolCallId: tc.id,
      ...(callInstanceId ? { callInstanceId } : {}),
      toolName: tc.name,
      content: [{ type: "text", text: "Tool execution interrupted by user." }],
      details: { interrupted: true },
      isError: true,
      timestamp: Date.now(),
    };
    this.emit({
      type: "tool_execution_end",
      toolCallId: tc.id,
      toolName: tc.name,
      result: { content: interruptedMsg.content, details: interruptedMsg.details, isError: true },
      isError: true,
    });
    const receipt = await this.coordinator.commit(
      this.sessionId,
      "main",
      "tool_result",
      interruptedMsg,
      interruptedMsg,
      `${this.sessionId}:tool-interrupted:${callInstanceId ?? tc.id}`,
    );
    this.emitMessageEnd(interruptedMsg, receipt);
  }

  private async commitSkippedRemainingToolCalls(
    toolCalls: readonly ToolCall[],
    startIndex: number,
    assistantStageId: string,
    reason: "user_steer" | "user_abort" | "recovery_circuit_breaker",
  ): Promise<void> {
    const text = reason === "user_steer"
      ? "Skipped due to queued user steering message."
      : reason === "recovery_circuit_breaker"
        ? "Skipped: turn stopped after repeated recovery policy blocks. Use node_recover or node_status to resolve pending operations."
        : "Skipped because the turn was interrupted by user.";
    const details = reason === "user_abort"
      ? { skipped: true, reason, interrupted: true }
      : { skipped: true, reason };
    for (let j = startIndex; j < toolCalls.length; j++) {
      if (this._disposed) return;
      const rem = toolCalls[j];
      const remCallInstanceId = typeof rem.id === "string" ? invocationId(assistantStageId, rem.id) : undefined;
      this.backend.assertExecution();
      const skippedMsg = {
        role: "toolResult",
        toolCallId: rem.id,
        ...(remCallInstanceId ? { callInstanceId: remCallInstanceId } : {}),
        toolName: rem.name,
        content: [{ type: "text", text }],
        details,
        isError: true,
        timestamp: Date.now(),
      };
      const receipt = await this.coordinator.commit(
        this.sessionId,
        "main",
        "tool_result",
        skippedMsg,
        skippedMsg,
        `${this.sessionId}:tool-skipped:${remCallInstanceId ?? rem.id}`,
      );
      this.emitMessageEnd(skippedMsg, receipt);
    }
  }

  private async commitToolResult(
    toolCallId: string,
    toolName: string,
    result: { content: any[]; details?: any; isError?: boolean },
    knownCallInstanceId?: string,
  ): Promise<void> {
    this.backend.assertExecution();
    const callInstanceId = knownCallInstanceId
      ?? latestToolInvocation(this.projection.stages, toolCallId)?.id
      ?? latestToolInvocation(await this.coordinator.readStages(this.sessionId, "main"), toolCallId)?.id;
    const message = {
      role: "toolResult",
      toolCallId,
      ...(callInstanceId ? { callInstanceId } : {}),
      toolName,
      content: result.content,
      details: result.details ?? {},
      isError: Boolean(result.isError),
      timestamp: Date.now(),
    };
    const receipt = await this.coordinator.commit(
      this.sessionId,
      "main",
      "tool_result",
      message,
      message,
    );
    if (callInstanceId) notifyCommandSlotSettled(callInstanceId);
    this.emitMessageEnd(message, receipt);
  }
}

export { committedMessageReceipt };

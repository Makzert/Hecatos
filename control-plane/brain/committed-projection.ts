import { stageHash, StageConflictError, type CommittedStage } from "./stage-store.ts";

export function formalMessageId(stageId: string, itemId?: string): string {
  return JSON.stringify(itemId === undefined ? ["stage", stageId] : ["queue", stageId, itemId]);
}

const messageReceipts = new WeakMap<object, { stageId: string; index: number; messageId: string; itemId?: string }>();

export function committedMessageReceipt(message: unknown): { stageId: string; index: number; messageId: string; itemId?: string } | undefined {
  return typeof message === "object" && message !== null ? messageReceipts.get(message) : undefined;
}

export function attachCommittedMessageReceipt(
  message: unknown,
  stageId: string,
  index: number,
  itemId?: string,
): void {
  if (typeof message === "object" && message !== null) {
    messageReceipts.set(message, {
      stageId,
      index,
      messageId: formalMessageId(stageId, itemId),
      ...(itemId ? { itemId } : {}),
    });
  }
}

// Preserve formal SSE identity and deduplication for both live receipts and
// restored snapshots, without mutating the canonical messages themselves.
function markStageMessages({ stage, receipt }: CommittedStage): void {
  if (stage.kind === "compaction_checkpoint") {
    const summary = (stage.payload as any)?.summaryMessage;
    if (summary && typeof summary === "object") {
      attachCommittedMessageReceipt(summary, stage.stageId, receipt.index);
    }
    return;
  }
  if (stage.historyDelta !== undefined) attachCommittedMessageReceipt(stage.historyDelta, stage.stageId, receipt.index);
  if (receipt.queueEffect?.kind === "take") {
    for (const item of receipt.queueEffect.items) {
      attachCommittedMessageReceipt(item.message, stage.stageId, receipt.index, item.itemId);
    }
  }
}

export function applyContextChangeToConfig(
  config: Record<string, any>,
  payload: any,
  options?: { defaultMissingModelToNull?: boolean },
): Record<string, any> {
  if (!payload || typeof payload !== "object") return config;
  if (payload.action === "set_config" && payload.config && typeof payload.config === "object" && !Array.isArray(payload.config)) {
    return structuredClone(payload.config);
  }
  if (payload.action === "set_model" || payload.action === "cycle_model") {
    if (payload.model !== undefined) config.model = structuredClone(payload.model);
    else if (options?.defaultMissingModelToNull) config.model = null;
    if (payload.thinkingLevel !== undefined) config.thinkingLevel = structuredClone(payload.thinkingLevel);
  } else if (payload.action === "set_thinking_level") {
    if (payload.thinkingLevel !== undefined) config.thinkingLevel = structuredClone(payload.thinkingLevel);
    else delete config.thinkingLevel;
  }
  return config;
}

export interface ProjectionBranchEntry {
  type: string;
  message?: any;
  customType?: string;
  content?: any;
  display?: boolean;
  details?: any;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

export interface ProjectionBranchManager {
  getSessionId(): string;
  getBranch(): ProjectionBranchEntry[];
  newSession?(opts?: { id?: string }): void;
  appendModelChange?(provider: string, id: string): void;
  appendThinkingLevelChange?(level: string): void;
  appendCustomMessageEntry?(customType: string, content: any, display?: boolean, details?: any): void;
  appendMessage?(message: any): void;
}

export class InMemoryBranchManager implements ProjectionBranchManager {
  private entries: ProjectionBranchEntry[] = [];
  private sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getBranch(): ProjectionBranchEntry[] {
    return this.entries;
  }

  newSession(opts?: { id?: string }): void {
    if (opts?.id) this.sessionId = opts.id;
    this.entries = [];
  }

  appendModelChange(provider: string, modelId: string): void {
    this.entries.push({ type: "model_change", provider, modelId });
  }

  appendThinkingLevelChange(thinkingLevel: string): void {
    this.entries.push({ type: "thinking_level_change", thinkingLevel });
  }

  appendCustomMessageEntry(customType: string, content: any, display?: boolean, details?: any): void {
    this.entries.push({ type: "custom_message", customType, content, display, details });
  }

  appendMessage(message: any): void {
    this.entries.push({ type: "message", message });
  }
}

export interface ProjectionAttachableSession {
  syncFromProjection?(projection: CommittedProjection): void;
  setActiveToolsByName(names: string[]): void;
  agent: {
    state: {
      messages: any[];
      model?: any;
      thinkingLevel?: any;
      systemPrompt?: string;
    };
  };
}

/** The same reducer serves live receipts, restart replay and duplicate applied delivery. */
export class CommittedProjection {
  private readonly accepted = new Map<string, CommittedStage>();
  private session?: ProjectionAttachableSession;
  private initialConfig: Record<string, any>;
  private managerInitialized = false;
  readonly manager: ProjectionBranchManager;
  config: Record<string, any>;
  history: any[] = [];
  index = 0;
  compactedBeforeIndex = 0;

  constructor(sessionIdOrManager: string | ProjectionBranchManager, config: Record<string, any> = {}) {
    this.manager = typeof sessionIdOrManager === "string"
      ? new InMemoryBranchManager(sessionIdOrManager)
      : sessionIdOrManager;
    this.initialConfig = structuredClone(config);
    this.config = structuredClone(config);
  }

  get stages(): CommittedStage[] {
    return [...this.accepted.values()].sort((a, b) => a.receipt.index - b.receipt.index);
  }

  attachSession(session: ProjectionAttachableSession): void {
    this.session = session;
    (session as any)._committedStageProjection = this;
    this.syncAgent();
  }

  setConfig(config: Record<string, any>): void {
    this.initialConfig = structuredClone(config);
    this.rebuild();
  }

  applyCommittedStage = (committed: CommittedStage): void => {
    const { stage, receipt } = committed;
    if (
      stage.sessionId !== this.manager.getSessionId()
      || stage.branchId !== "main"
      || stage.stageId !== receipt.stageId
      || stage.contentHash !== receipt.contentHash
      || stageHash(stage) !== stage.contentHash
    ) {
      throw new StageConflictError("invalid committed projection stage");
    }
    const prior = this.accepted.get(stage.stageId);
    if (prior) {
      if (prior.stage.contentHash !== stage.contentHash || prior.receipt.index !== receipt.index) {
        throw new StageConflictError("conflicting applied stage");
      }
    } else {
      const cloned = structuredClone(committed);
      this.accepted.set(stage.stageId, cloned);
      if (
        this.managerInitialized
        && stage.kind !== "compaction_checkpoint"
        && stage.kind !== "context_change"
        && receipt.index > this.index
      ) {
        this.appendStageIncrementally(cloned);
      } else {
        this.rebuild();
      }
    }
    markStageMessages(committed);
  };

  private appendStageIncrementally({ stage, receipt }: CommittedStage): void {
    this.index = Math.max(this.index, receipt.index);
    const addedMessages: any[] = [];
    if (stage.historyDelta !== undefined) {
      const cloned = structuredClone(stage.historyDelta);
      attachCommittedMessageReceipt(cloned, stage.stageId, receipt.index);
      this.history.push(cloned);
      addedMessages.push(cloned);
    }
    if (receipt.queueEffect?.kind === "take") {
      for (const item of receipt.queueEffect.items) {
        const cloned = structuredClone(item.message);
        attachCommittedMessageReceipt(cloned, stage.stageId, receipt.index, item.itemId);
        this.history.push(cloned);
        addedMessages.push(cloned);
      }
    }
    for (const message of addedMessages) {
      if (message.role === "custom") {
        this.manager.appendCustomMessageEntry?.(message.customType, message.content, message.display, message.details);
      } else {
        this.manager.appendMessage?.(message);
      }
    }
    this.syncAgent();
  }

  applyCompaction(checkpoint: CommittedStage, pruneUpToIndex: number): void {
    const { stage, receipt } = checkpoint;
    if (
      stage.kind !== "compaction_checkpoint"
      || stage.sessionId !== this.manager.getSessionId()
      || stage.branchId !== "main"
      || stage.stageId !== receipt.stageId
      || stage.contentHash !== receipt.contentHash
      || stageHash(stage) !== stage.contentHash
    ) {
      throw new StageConflictError("invalid compaction checkpoint stage");
    }
    const prior = this.accepted.get(stage.stageId);
    if (prior) {
      if (prior.stage.contentHash !== stage.contentHash || prior.receipt.index !== receipt.index) {
        throw new StageConflictError("conflicting compaction checkpoint stage");
      }
      return;
    }
    const ordered = this.stages;
    for (const item of ordered) {
      if (item.receipt.index <= pruneUpToIndex) {
        if (item.stage.kind === "context_change") {
          this.initialConfig = applyContextChangeToConfig(this.initialConfig, item.stage.payload);
        }
        this.accepted.delete(item.stage.stageId);
      } else if (item.stage.kind === "compaction_checkpoint") {
        this.accepted.delete(item.stage.stageId);
      }
    }
    this.compactedBeforeIndex = Math.max(this.compactedBeforeIndex, pruneUpToIndex);
    this.accepted.set(stage.stageId, structuredClone(checkpoint));
    this.rebuild();
    markStageMessages(checkpoint);
  }

  installSnapshot(
    stages: readonly CommittedStage[],
    config: Record<string, any>,
    index: number,
    compactedBeforeIndex = 0,
    compactedBaseConfig?: Record<string, any>,
  ): void {
    const validated = new Map<string, CommittedStage>();
    let maxCheckpointIndex = 0;
    for (const item of stages) {
      if (
        item.receipt.index > index
        || item.stage.sessionId !== this.manager.getSessionId()
        || item.stage.branchId !== "main"
        || stageHash(item.stage) !== item.stage.contentHash
        || item.receipt.stageId !== item.stage.stageId
        || item.receipt.contentHash !== item.stage.contentHash
      ) {
        throw new StageConflictError("invalid projection snapshot");
      }
      const prior = validated.get(item.stage.stageId) ?? this.accepted.get(item.stage.stageId);
      if (prior && (prior.receipt.index !== item.receipt.index || prior.stage.contentHash !== item.stage.contentHash)) {
        throw new StageConflictError("conflicting snapshot stage");
      }
      validated.set(item.stage.stageId, item);
      if (item.stage.kind === "compaction_checkpoint" && item.receipt.index > maxCheckpointIndex) {
        maxCheckpointIndex = item.receipt.index;
      }
    }
    // Include checkpoints already accepted locally beyond `index` so an older snapshot
    // cannot resurrect pruned prefix stages or a superseded checkpoint (P0-1).
    for (const item of this.accepted.values()) {
      if (item.receipt.index > index && item.stage.kind === "compaction_checkpoint" && item.receipt.index > maxCheckpointIndex) {
        maxCheckpointIndex = item.receipt.index;
      }
    }
    const effectiveCompactedBefore = Math.max(this.compactedBeforeIndex, compactedBeforeIndex);
    const incoming = new Map<string, CommittedStage>();
    for (const [id, item] of validated) {
      if (item.receipt.index <= effectiveCompactedBefore) continue;
      if (item.stage.kind === "compaction_checkpoint" && item.receipt.index < maxCheckpointIndex) continue;
      incoming.set(id, item);
    }
    for (const item of this.accepted.values()) {
      if (item.receipt.index > index) {
        if (item.receipt.index <= effectiveCompactedBefore) continue;
        if (item.stage.kind === "compaction_checkpoint" && item.receipt.index < maxCheckpointIndex) continue;
        incoming.set(item.stage.stageId, item);
      } else if (!validated.has(item.stage.stageId)) {
        const pruned = item.receipt.index <= effectiveCompactedBefore;
        const supersededCheckpoint =
          item.stage.kind === "compaction_checkpoint" && maxCheckpointIndex > item.receipt.index;
        if (!pruned && !supersededCheckpoint) {
          throw new StageConflictError("snapshot omitted confirmed stage");
        }
      }
    }
    const preserveFoldedInitialConfig =
      compactedBaseConfig === undefined && this.compactedBeforeIndex > compactedBeforeIndex;
    this.accepted.clear();
    for (const [id, item] of incoming) this.accepted.set(id, structuredClone(item));
    this.compactedBeforeIndex = effectiveCompactedBefore;
    if (!preserveFoldedInitialConfig) {
      this.initialConfig = structuredClone(compactedBaseConfig ?? config);
    }
    this.rebuild();
    for (const item of incoming.values()) markStageMessages(item);
  }

  private rebuild(): void {
    this.history = [];
    this.config = structuredClone(this.initialConfig);
    this.index = 0;
    const ordered = this.stages;
    // P0-1: Place the latest compaction_checkpoint's summaryMessage at history[0]
    // while preserving receipt.index == log.Index as the monotonic branch head.
    let latestCheckpoint: CommittedStage | undefined;
    for (const item of ordered) {
      if (item.stage.kind === "compaction_checkpoint") {
        latestCheckpoint = item;
      }
    }
    if (latestCheckpoint) {
      const summaryMsg = (latestCheckpoint.stage.payload as any)?.summaryMessage;
      if (summaryMsg && typeof summaryMsg === "object") {
        const clonedSummary = structuredClone(summaryMsg);
        attachCommittedMessageReceipt(clonedSummary, latestCheckpoint.stage.stageId, latestCheckpoint.receipt.index);
        this.history.push(clonedSummary);
      }
    }
    for (const { stage, receipt } of ordered) {
      this.index = Math.max(this.index, receipt.index);
      if (stage.kind === "compaction_checkpoint") continue;
      if (stage.historyDelta !== undefined) {
        const cloned = structuredClone(stage.historyDelta);
        attachCommittedMessageReceipt(cloned, stage.stageId, receipt.index);
        this.history.push(cloned);
      }
      if (receipt.queueEffect?.kind === "take") {
        for (const item of receipt.queueEffect.items) {
          const cloned = structuredClone(item.message);
          attachCommittedMessageReceipt(cloned, stage.stageId, receipt.index, item.itemId);
          this.history.push(cloned);
        }
      }
      if (stage.kind === "context_change") {
        this.config = applyContextChangeToConfig(this.config, stage.payload, { defaultMissingModelToNull: false });
      }
    }
    this.manager.newSession?.({ id: this.manager.getSessionId() });
    this.managerInitialized = true;
    if (this.config.model) this.manager.appendModelChange?.(this.config.model.provider, this.config.model.id);
    if (this.config.thinkingLevel) this.manager.appendThinkingLevelChange?.(this.config.thinkingLevel);
    for (const message of this.history) {
      if (message.role === "custom") {
        this.manager.appendCustomMessageEntry?.(message.customType, message.content, message.display, message.details);
      } else {
        this.manager.appendMessage?.(message);
      }
    }
    this.syncAgent();
  }

  private syncAgent(): void {
    if (!this.session) return;
    if (typeof this.session.syncFromProjection === "function") {
      this.session.syncFromProjection(this);
      return;
    }
    this.session.agent.state.messages = structuredClone(this.history);
    if (this.config.model) this.session.agent.state.model = this.config.model;
    if (this.config.thinkingLevel) this.session.agent.state.thinkingLevel = this.config.thinkingLevel;
    if (Array.isArray(this.config.tools)) this.session.setActiveToolsByName(this.config.tools);
    if (typeof this.config.systemPrompt === "string") {
      (this.session as any)._systemPromptOverride = this.config.systemPrompt;
      this.session.agent.state.systemPrompt = this.config.systemPrompt;
    }
  }
}

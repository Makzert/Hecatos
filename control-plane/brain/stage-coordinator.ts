import { randomUUID } from "node:crypto";
import { currentCommandTicket, type CommandTicket } from "./command-ticket.ts";
import { confirmStage, stageHash, StageCommitUnavailableError, StageConflictError, type CommittedStage, type CompactContextResult, type QueueLane, type QueueMode, type QueueView, type Stage, type StageKind, type StageReceipt, type StageStore } from "./stage-store.ts";

export class StageHeadConflictError extends StageConflictError {
  constructor(readonly expectedHead: number, readonly currentHead: number) { super(`confirmed branch head changed from ${expectedHead} to ${currentHead}; rebuild the projection`); }
}

export class StageCoordinator {
  private readonly heads = new Map<string, number>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly unresolved = new Map<string, { stage: Stage; expectedHead?: number; ticket?: CommandTicket; compactPruneUpToIndex?: number }>();
  private readonly unavailableListeners = new Set<(error: StageCommitUnavailableError) => void>();
  onUnavailable(listener: (error: StageCommitUnavailableError) => void): () => void { this.unavailableListeners.add(listener);return () => { this.unavailableListeners.delete(listener); }; }

  private readonly listeners = new Set<(committed: CommittedStage) => void | Promise<void>>();
  private readonly compactionListeners = new Set<
    (event: { checkpoint: CommittedStage; pruneUpToIndex: number; removedStages: number }) => void | Promise<void>
  >();

  constructor(private readonly store: StageStore, private readonly ownerToken: string) {}

  seedHead(sessionId: string, branchId: string, head: number): void {
    if (!Number.isSafeInteger(head) || head < 0 || this.heads.has(this.key(sessionId,branchId))) throw new StageConflictError("invalid initial projection head");
    this.heads.set(this.key(sessionId,branchId),head);
  }
  observeCommittedHead(sessionId: string, branchId: string, head: number): void {
    if (!Number.isSafeInteger(head) || head < 0) throw new StageConflictError("invalid applied projection head");
    const key=this.key(sessionId,branchId);this.heads.set(key,Math.max(this.heads.get(key)??0,head));
  }

  onCommitted(listener: (committed: CommittedStage) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onCompacted(
    listener: (event: { checkpoint: CommittedStage; pruneUpToIndex: number; removedStages: number }) => void | Promise<void>,
  ): () => void {
    this.compactionListeners.add(listener);
    return () => { this.compactionListeners.delete(listener); };
  }

  supportsContextCompaction(): boolean {
    return typeof this.store.compactContext === "function";
  }

  readStages(sessionId: string, branchId: string): Promise<CommittedStage[]> {
    return this.store.readStages(sessionId, branchId);
  }

  /** Resolve uncertain confirmation receipts only; this never replays a Node operation. */
  async reconcileUnresolved(): Promise<void> {
    for (const stageId of [...this.unresolved.keys()]) await this.retryUnresolved(stageId);
  }

  private async applied(stage: Stage, receipt: StageReceipt): Promise<void> {
    for (const listener of this.listeners) await listener({ stage, receipt });
  }

  private key(sessionId: string, branchId: string): string {
    return JSON.stringify([sessionId, branchId]);
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    this.tails.set(key, result.then(() => undefined, () => undefined));
    return result;
  }

  async commit(
    sessionId: string,
    branchId: string,
    kind: StageKind,
    payload: unknown,
    historyDelta?: unknown,
    stageId: string = randomUUID(),
  ): Promise<StageReceipt> {
    const key = this.key(sessionId, branchId);
    return this.enqueue(key, async () => {
      const stageContent: Omit<Stage, "contentHash"> = {
        schemaVersion: 1,
        stageId,
        sessionId,
        branchId,
        kind,
        payload,
        ...(historyDelta === undefined ? {} : { historyDelta }),
      };
      const stage: Stage = { ...stageContent, contentHash: stageHash(stageContent) };
      const pending = [...this.unresolved.values()].find((value) => this.key(value.stage.sessionId, value.stage.branchId) === key);
      if (pending && pending.stage.stageId !== stageId) {
        throw new StageCommitUnavailableError(pending.stage.stageId, new Error("a prior stage on this branch has no confirmed commit receipt"));
      }
      if (pending && pending.stage.contentHash !== stage.contentHash) {
        throw new StageConflictError("unresolved stageId retried with different content");
      }
      const ticket = pending?.ticket ?? (stage.kind === "node_request" ? currentCommandTicket() : undefined);
      if (ticket) {
        const p = stage.payload as any;
        ticket.propose(stage.stageId, p.node, p.targetUrl, p.serializedBody, p.journalEpoch);
      }
      let expectedHead: number | undefined = pending?.expectedHead ?? this.heads.get(key);
      try {
        expectedHead ??= (await this.store.readHistory(sessionId, branchId)).head;
        ticket?.submit(stage.stageId, expectedHead);
        const receipt = await confirmStage(this.store, pending?.stage ?? stage, expectedHead, this.ownerToken);
        this.heads.set(key, Math.max(expectedHead, receipt.head));
        this.unresolved.delete(stageId);
        await this.applied(pending?.stage ?? stage, receipt);
        return receipt;
      } catch (error) {
        if (error instanceof StageConflictError && expectedHead !== undefined && /branch head [0-9]+ != expected [0-9]+/.test(error.message)) {
          let current: number | undefined;
          try { current=(await this.store.readHistory(sessionId,branchId)).head; } catch { /* A failed read is not proof of a changed head. */ }
          if (current !== undefined && current !== expectedHead) throw new StageHeadConflictError(expectedHead,current);
        }
        const unavailable = error instanceof StageCommitUnavailableError ? error
          : error instanceof StageConflictError ? undefined
          : new StageCommitUnavailableError(stageId, error);
        if (unavailable) {
          this.unresolved.set(stageId, { stage, expectedHead, ticket });
          for (const listener of this.unavailableListeners) listener(unavailable);
        }
        throw unavailable ?? error;
      }
    });
  }

  async retryUnresolved(stageId: string): Promise<StageReceipt> {
    const pending = this.unresolved.get(stageId);
    if (!pending) throw new Error(`no unresolved stage ${stageId}`);
    const key = this.key(pending.stage.sessionId, pending.stage.branchId);
    return this.enqueue(key, async () => {
      let expectedHead = pending.expectedHead;
      if (expectedHead === undefined) {
        try { expectedHead = (await this.store.readHistory(pending.stage.sessionId, pending.stage.branchId)).head; }
        catch (error) { throw new StageCommitUnavailableError(stageId, error); }
      }
      pending.expectedHead = expectedHead;
      if (pending.compactPruneUpToIndex !== undefined) {
        const res = await this.submitCompactionWithRecovery(
          pending.stage.sessionId,
          pending.stage.branchId,
          expectedHead,
          pending.compactPruneUpToIndex,
          pending.stage,
        );
        this.heads.set(key, Math.max(this.heads.get(key) ?? 0, res.receipt.head));
        this.unresolved.delete(stageId);
        const checkpoint: CommittedStage = { stage: pending.stage, receipt: res.receipt };
        for (const listener of this.compactionListeners) {
          await listener({ checkpoint, pruneUpToIndex: res.compactedBeforeIndex, removedStages: res.removedStages });
        }
        return res.receipt;
      }
      // Receipt reconciliation runs outside the original async tool context.
      // Keep its local claim tied to the exact CAS used for this submission.
      pending.ticket?.submit(stageId, expectedHead);
      const receipt = await confirmStage(this.store, pending.stage, expectedHead, this.ownerToken);
      this.heads.set(key, Math.max(this.heads.get(key) ?? 0, receipt.head));
      this.unresolved.delete(stageId);
      await this.applied(pending.stage, receipt);
      return receipt;
    });
  }

  private async submitCompactionWithRecovery(
    sessionId: string,
    branchId: string,
    expectedHead: number,
    pruneUpToIndex: number,
    summaryStage: Stage,
  ): Promise<CompactContextResult> {
    if (typeof this.store.compactContext !== "function") {
      throw new StageConflictError("stage store does not support context compaction");
    }
    try {
      return await this.store.compactContext(
        sessionId,
        branchId,
        expectedHead,
        pruneUpToIndex,
        summaryStage,
        this.ownerToken,
      );
    } catch (error) {
      if (error instanceof StageConflictError) throw error;
      // Recover lost HTTP ACKs via owner-fenced store.get(stageId) before marking unresolved (P1-4).
      try {
        const confirmed = await this.store.get(summaryStage.stageId, this.ownerToken);
        if (confirmed) {
          if (
            confirmed.stage.stageId !== summaryStage.stageId ||
            confirmed.stage.contentHash !== summaryStage.contentHash ||
            confirmed.receipt.contentHash !== summaryStage.contentHash
          ) {
            throw new StageConflictError("compaction_checkpoint receipt mismatch on recovery read");
          }
          return {
            receipt: confirmed.receipt,
            removedStages: 0,
            compactedBeforeIndex: pruneUpToIndex,
          };
        }
      } catch (probeErr) {
        if (probeErr instanceof StageConflictError) throw probeErr;
      }
      throw new StageCommitUnavailableError(summaryStage.stageId, error);
    }
  }

  async readHistory(sessionId: string, branchId: string): Promise<{ head: number; entries: unknown[] }> {
    return this.store.readHistory(sessionId, branchId);
  }

  readQueue(sessionId: string, branchId: string): Promise<QueueView> {
    return this.store.readQueue(sessionId, branchId);
  }

  enqueueQueuedMessage(sessionId: string, branchId: string, lane: QueueLane, message: unknown, operationId: string, admissionInput?: string): Promise<StageReceipt> {
    return this.commit(sessionId, branchId, "queued_input", { lane, message, ...(admissionInput === undefined ? {} : { admissionInput }) }, undefined, operationId);
  }

  async lookupQueuedEvent(operationId: string): Promise<unknown> {
    const prior = await this.store.get(operationId, this.ownerToken);
    if (!prior) return undefined;
    if (prior.stage.stageId !== operationId || prior.receipt.stageId !== operationId
      || stageHash(prior.stage) !== prior.stage.contentHash || prior.receipt.contentHash !== prior.stage.contentHash) {
      throw new StageConflictError("invalid event lookup receipt");
    }
    const payload = prior.stage.payload as { lane?: string; admissionInput?: string };
    if (prior.stage.kind !== "queued_input" || (payload.lane !== "events" && payload.lane !== "followUp")) throw new StageConflictError("event ID belongs to another queue operation");
    if (this.unresolved.has(operationId)) await this.retryUnresolved(operationId);
    return payload;
  }

  migrateQueuedEvents(sessionId: string, branchId: string, itemIds: string[], operationId: string): Promise<StageReceipt> {
    return this.commit(sessionId, branchId, "queue_migrate_events", { itemIds }, undefined, operationId);
  }

  takeQueuedMessages(sessionId: string, branchId: string, lane: QueueLane, itemIds: string[], operationId: string): Promise<StageReceipt> {
    return this.commit(sessionId, branchId, "queue_take", { lane, itemIds }, undefined, operationId);
  }

  clearQueuedUserMessages(sessionId: string, branchId: string, operationId: string): Promise<StageReceipt> {
    return this.commit(sessionId, branchId, "queue_clear", { scope: "pending_user" }, undefined, operationId);
  }

  setQueueMode(sessionId: string, branchId: string, lane: "steer" | "followUp", mode: QueueMode, operationId: string): Promise<StageReceipt> {
    return this.commit(sessionId, branchId, "queue_mode", { lane, mode }, undefined, operationId);
  }

  /** Serialized per-branch context compaction (P0-7): shares enqueue(key) lane and updates heads synchronously. */
  async compactContext(
    sessionId: string,
    branchId: string,
    pruneUpToIndex: number,
    summaryMessage: unknown,
    stageId: string = randomUUID(),
  ): Promise<CompactContextResult> {
    const key = this.key(sessionId, branchId);
    return this.enqueue(key, async () => {
      if (typeof this.store.compactContext !== "function") {
        throw new StageConflictError("stage store does not support context compaction");
      }
      const pending = [...this.unresolved.values()].find((value) => this.key(value.stage.sessionId, value.stage.branchId) === key);
      if (pending) {
        throw new StageCommitUnavailableError(pending.stage.stageId, new Error("a prior stage on this branch has no confirmed commit receipt"));
      }
      const stageContent: Omit<Stage, "contentHash"> = {
        schemaVersion: 1,
        stageId,
        sessionId,
        branchId,
        kind: "compaction_checkpoint",
        payload: { pruneUpToIndex, summaryMessage },
      };
      const summaryStage: Stage = { ...stageContent, contentHash: stageHash(stageContent) };
      let expectedHead: number | undefined = this.heads.get(key);
      try {
        expectedHead ??= (await this.store.readHistory(sessionId, branchId)).head;
        const res = await this.submitCompactionWithRecovery(
          sessionId,
          branchId,
          expectedHead,
          pruneUpToIndex,
          summaryStage,
        );
        this.heads.set(key, Math.max(expectedHead, res.receipt.head));
        this.unresolved.delete(stageId);
        const checkpoint: CommittedStage = { stage: summaryStage, receipt: res.receipt };
        for (const listener of this.compactionListeners) {
          await listener({ checkpoint, pruneUpToIndex: res.compactedBeforeIndex, removedStages: res.removedStages });
        }
        return res;
      } catch (error) {
        if (error instanceof StageConflictError && expectedHead !== undefined && /branch head [0-9]+ != expected [0-9]+/.test(error.message)) {
          let current: number | undefined;
          try { current = (await this.store.readHistory(sessionId, branchId)).head; } catch { /* ignore */ }
          if (current !== undefined && current !== expectedHead) throw new StageHeadConflictError(expectedHead, current);
        }
        const unavailable = error instanceof StageCommitUnavailableError
          ? error
          : error instanceof StageConflictError
            ? undefined
            : new StageCommitUnavailableError(stageId, error);
        if (unavailable) {
          this.unresolved.set(stageId, { stage: summaryStage, expectedHead, compactPruneUpToIndex: pruneUpToIndex });
          for (const listener of this.unavailableListeners) listener(unavailable);
        }
        throw unavailable ?? error;
      }
    });
  }
}

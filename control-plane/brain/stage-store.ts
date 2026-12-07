import { commandSlotConflict } from "./command-slots.ts";
import { createHash } from "node:crypto";
import { stagePreconditionConflict } from "./stage-preconditions.ts";

export type StageKind =
  | "queued_input"
  | "queue_take"
  | "queue_clear"
  | "queue_mode"
  | "queue_migrate_events"
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "node_request"
  | "tool_result"
  | "context_change"
  | "external_event"
  | "generation_context"
  | "transfer_file"
  | "compaction_checkpoint";

export interface Stage {
  schemaVersion: 1;
  stageId: string;
  sessionId: string;
  branchId: string;
  kind: StageKind;
  contentHash: string;
  payload: unknown;
  /** The exact accepted Pi history entry, when this stage adds one. */
  historyDelta?: unknown;
}

export interface StageReceipt {
  stageId: string;
  index: number;
  term: number;
  head: number;
  contentHash: string;
  queueEffect?: { kind: "take" | "migrate_events"; items: QueueEntry[] } | {
    kind: "clear"; steering: string[]; followUp: string[];
  };
}

export type QueueLane = "steer" | "followUp" | "nextTurn" | "events";
export function eventBatchSize(items: QueueEntry[]): number {
  let bytes = 0, count = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item.message));
    if (count >= 16 || count > 0 && bytes + size > 32768) break;
    bytes += size; count++;
  }
  return count;
}
export type QueueMode = "one-at-a-time" | "all";
export interface QueueEntry { itemId: string; message: { role: string; content?: unknown; [key: string]: unknown }; }
export interface QueueView {
  head: number;
  steer: QueueEntry[];
  followUp: QueueEntry[];
  nextTurn: QueueEntry[];
  events: QueueEntry[];
  modes: { steer: QueueMode; followUp: QueueMode };
  modesInitialized: { steer: boolean; followUp: boolean };
}

export interface CommittedStage {
  stage: Stage;
  receipt: StageReceipt;
}

export interface CompactContextResult {
  receipt: StageReceipt;
  removedStages: number;
  compactedBeforeIndex: number;
}

export interface StageStore {
  commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt>;
  /** An owner-fenced confirmation read; implementations must reject stale ownerToken. */
  get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined>;
  readHistory(sessionId: string, branchId: string): Promise<{ head: number; entries: unknown[] }>;
  readStages(sessionId: string, branchId: string): Promise<CommittedStage[]>;
  readQueue(sessionId: string, branchId: string): Promise<QueueView>;
  compactContext?(
    sessionId: string,
    branchId: string,
    expectedHead: number,
    pruneUpToIndex: number,
    summaryStage: Stage,
    ownerToken: string,
  ): Promise<CompactContextResult>;
}

export class StageConflictError extends Error {
  readonly code = "STAGE_COMMIT_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "StageConflictError";
  }
}

export class StageCommitUnavailableError extends Error {
  readonly code = "STAGE_COMMIT_UNAVAILABLE";
  constructor(readonly stageId: string, cause: unknown) {
    super(`stage ${stageId} has no confirmed commit receipt`, { cause });
    this.name = "StageCommitUnavailableError";
  }
}

function toWellFormedString(value: string): string {
  return (value as string & { toWellFormed(): string }).toWellFormed();
}

function serializeCanonicalString(value: string): string {
  // Matches Go 1.26.5 encoding/json with SetEscapeHTML(false):
  // emits \b/\f/\n/\r/\t/\"/\\, \u0000-\u001f, \u2028, \u2029, and literal 3-byte UTF-8 U+FFFD for lone surrogates.
  return JSON.stringify(toWellFormedString(value))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function serializeCanonicalJsonValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return serializeCanonicalString(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new StageConflictError("stage contains a non-JSON number");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new StageConflictError("stage contains a non-JSON value");
  if (seen.has(value)) throw new StageConflictError("stage contains a cycle");
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new StageConflictError("stage contains a non-plain object");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Reflect.ownKeys(value).some((key) => key !== "length" && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
        throw new StageConflictError("stage contains an array property outside its JSON elements");
      }
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !("value" in descriptor)) throw new StageConflictError("stage contains a sparse or accessor array");
        items.push(serializeCanonicalJsonValue(descriptor.value, seen));
      }
      return `[${items.join(",")}]`;
    }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key !== "string")) throw new StageConflictError("stage contains a symbol key");
    // Normalize keys with toWellFormed() (last-wins, matching Go map[string]any) and omit undefined fields.
    const entries = new Map<string, string>();
    for (const key of ownKeys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!descriptor.enumerable || !("value" in descriptor)) throw new StageConflictError("stage contains a hidden or accessor property");
      // Optional object fields have the same wire representation as absence.
      if (descriptor.value !== undefined) {
        entries.set(toWellFormedString(key), serializeCanonicalJsonValue(descriptor.value, seen));
      }
    }
    // Sort keys in UTF-8 byte order (matching Go encoding/json map key ordering, without V8 array-index reordering).
    const sortedKeys = [...entries.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    return `{${sortedKeys.map((key) => `${serializeCanonicalString(key)}:${entries.get(key)!}`).join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function serializeCanonicalJson(value: unknown): string {
  return serializeCanonicalJsonValue(value, new WeakSet<object>());
}

export function stageHash(stage: Omit<Stage, "contentHash"> & { contentHash?: string }): string {
  const { contentHash: _contentHash, ...content } = stage;
  return createHash("sha256").update(serializeCanonicalJson(content)).digest("hex");
}

function branchKey(sessionId: string, branchId: string): string {
  return JSON.stringify([sessionId, branchId]);
}

/** Deterministic protocol test double. It is not a Raft implementation. */
export class MemoryStageStore implements StageStore {
  private readonly stages = new Map<string, CommittedStage>();
  private readonly branches = new Map<string, {
    head: number;
    history: unknown[];
    stageIds: string[];
    queue: QueueView;
    compactedBeforeIndex: number;
  }>();
  private readonly owners = new Map<string, string>();
  private nextIndex = 1;

  setOwner(sessionId: string, ownerToken: string): void {
    this.owners.set(sessionId, ownerToken);
  }

  allocateIndex(): number {
    return this.nextIndex++;
  }

  currentIndex(): number {
    return this.nextIndex - 1;
  }

  clearOwners(): void {
    this.owners.clear();
  }

  async commit(stage: Stage, expectedHead: number, ownerToken: string): Promise<StageReceipt> {
    if (stage.schemaVersion !== 1 || !stage.stageId || !stage.sessionId || !stage.branchId) {
      throw new StageConflictError("invalid stage identity");
    }
    if (this.owners.get(stage.sessionId) !== ownerToken) throw new StageConflictError("stale owner token");
    const hash = stageHash(stage);
    if (stage.contentHash !== hash) throw new StageConflictError("stage content hash does not match payload");
    // Validate and normalize before lookup/mutation so MemoryStageStore matches Go FSM's UTF-8 normalization.
    const storedStage = JSON.parse(serializeCanonicalJson(stage)) as Stage;
    const existing = this.stages.get(storedStage.stageId);
    if (existing) {
      if (existing.receipt.contentHash !== hash) throw new StageConflictError("stageId reused with different content");
      return structuredClone(existing.receipt);
    }
    const key = branchKey(storedStage.sessionId, storedStage.branchId);
    const branch = this.branches.get(key) ?? { head: 0, history: [], stageIds: [], queue: emptyQueue(), compactedBeforeIndex: 0 };
    if (branch.head !== expectedHead) throw new StageConflictError(`branch head ${branch.head} != expected ${expectedHead}`);
    if (storedStage.kind === "tool_call" || storedStage.kind === "node_request" || storedStage.kind === "tool_result" || storedStage.kind === "context_change") {
      const conflict = stagePreconditionConflict(storedStage, branch.stageIds.map((id) => this.stages.get(id)!.stage));
      if (conflict) throw new StageConflictError(conflict);
    }
    const slotConflict = commandSlotConflict(storedStage, [...this.stages.values()]);
    if (slotConflict) throw new StageConflictError(slotConflict);
    const queue = structuredClone(branch.queue);
    const history = [...branch.history];
    let queueEffect: StageReceipt["queueEffect"];
    const queueStage = stage.kind.startsWith("queue_") || stage.kind === "queued_input";
    if (queueStage) {
      if (storedStage.historyDelta !== undefined) throw new StageConflictError("queue transaction cannot carry a separate history delta");
      if (!storedStage.payload || typeof storedStage.payload !== "object" || Array.isArray(storedStage.payload)) {
        throw new StageConflictError("invalid queue payload");
      }
    }
    const queuePayload = storedStage.payload as Record<string, unknown>;
    if (stage.kind === "queued_input") {
      const lane = queuePayload.lane;
      if (!isLane(lane) || !isMessage(queuePayload.message)) throw new StageConflictError("invalid queued input");
      queue[lane].push({ itemId: storedStage.stageId, message: queuePayload.message });
    } else if (stage.kind === "queue_take") {
      const lane = queuePayload.lane;
      const ids = queuePayload.itemIds;
      if (!isLane(lane) || !Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string")) {
        throw new StageConflictError("invalid queue take");
      }
      if ((lane === "followUp" || lane === "events") && queue.steer.length > 0) {
        throw new StageConflictError("steer queue has priority over follow-up");
      }
      const max = lane === "events" ? eventBatchSize(queue.events)
        : lane === "nextTurn" || queue.modes[lane] === "all" ? queue[lane].length : 1;
      if (ids.length !== max || ids.some((id, i) => queue[lane][i]?.itemId !== id)) {
        throw new StageConflictError("queue take does not match the committed queue head");
      }
      const items = queue[lane].splice(0, ids.length);
      history.push(...items.map((item) => item.message));
      queueEffect = { kind: "take", items };
    } else if (stage.kind === "queue_migrate_events") {
      const ids = queuePayload.itemIds;
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== "string")) throw new StageConflictError("invalid event migration");
      const moving = queue.followUp.filter((item) => ids.includes(item.itemId));
      if (moving.length !== ids.length || moving.some((item, index) => item.itemId !== ids[index]
        || item.message.role !== "custom" || !["node-bg-result", "node-worker-result", "node-worker-input-required"].includes(String(item.message.customType)))) {
        throw new StageConflictError("event migration does not match pending watcher events");
      }
      queue.followUp = queue.followUp.filter((item) => !ids.includes(item.itemId));
      queue.events.push(...moving);
      queueEffect = { kind: "migrate_events", items: moving };
    } else if (stage.kind === "queue_clear") {
      if (queuePayload.scope !== "pending_user") throw new StageConflictError("invalid queue clear scope");
      const removed = { steering: [] as string[], followUp: [] as string[] };
      for (const [lane, result] of [["steer", removed.steering], ["followUp", removed.followUp]] as const) {
        queue[lane] = queue[lane].filter((item) => {
          if (item.message.role !== "user") return true;
          result.push(messageText(item.message));
          return false;
        });
      }
      queueEffect = { kind: "clear", ...removed };
    } else if (stage.kind === "queue_mode") {
      const lane = queuePayload.lane;
      const mode = queuePayload.mode;
      if ((lane !== "steer" && lane !== "followUp") || (mode !== "all" && mode !== "one-at-a-time")) {
        throw new StageConflictError("invalid queue mode");
      }
      queue.modes[lane] = mode;
      queue.modesInitialized[lane] = true;
    }
    if (storedStage.historyDelta !== undefined) history.push(storedStage.historyDelta);
    const index = this.nextIndex++;
    const receipt: StageReceipt = { stageId: storedStage.stageId, index, term: 1, head: index, contentHash: hash,
      ...(queueEffect ? { queueEffect } : {}) };
    queue.head = index;
    this.branches.set(key, {
      head: index,
      history,
      stageIds: [...branch.stageIds, storedStage.stageId],
      queue,
      compactedBeforeIndex: branch.compactedBeforeIndex,
    });
    this.stages.set(storedStage.stageId, { stage: storedStage, receipt });
    return structuredClone(receipt);
  }

  async compactContext(
    sessionId: string,
    branchId: string,
    expectedHead: number,
    pruneUpToIndex: number,
    summaryStage: Stage,
    ownerToken: string,
  ): Promise<CompactContextResult> {
    if (
      summaryStage.schemaVersion !== 1 ||
      !summaryStage.stageId ||
      summaryStage.sessionId !== sessionId ||
      summaryStage.branchId !== branchId ||
      summaryStage.kind !== "compaction_checkpoint"
    ) {
      throw new StageConflictError("invalid compaction_checkpoint stage identity or kind");
    }
    if (summaryStage.historyDelta !== undefined) {
      throw new StageConflictError("compaction_checkpoint must carry summaryMessage in payload, not historyDelta");
    }
    if (this.owners.get(sessionId) !== ownerToken) throw new StageConflictError("stale owner token");
    const hash = stageHash(summaryStage);
    if (summaryStage.contentHash !== hash) throw new StageConflictError("compaction_checkpoint content hash mismatch");
    const storedStage = JSON.parse(serializeCanonicalJson(summaryStage)) as Stage;
    const key = branchKey(sessionId, branchId);
    const existing = this.stages.get(storedStage.stageId);
    if (existing) {
      if (existing.receipt.contentHash !== hash) throw new StageConflictError("compaction_checkpoint stageId reused with different content");
      const branch = this.branches.get(key);
      return {
        receipt: structuredClone(existing.receipt),
        removedStages: 0,
        compactedBeforeIndex: branch?.compactedBeforeIndex ?? 0,
      };
    }
    const branch = this.branches.get(key);
    if (!branch) throw new StageConflictError(`unknown branch for session ${sessionId}`);
    if (branch.head !== expectedHead) throw new StageConflictError(`branch head ${branch.head} != expected ${expectedHead}`);
    if (pruneUpToIndex <= branch.compactedBeforeIndex || pruneUpToIndex >= branch.head) {
      throw new StageConflictError(`pruneUpToIndex ${pruneUpToIndex} must lie strictly within (${branch.compactedBeforeIndex}, ${branch.head})`);
    }
    const payload = storedStage.payload as Record<string, any>;
    if (!payload || payload.pruneUpToIndex !== pruneUpToIndex || !isMessage(payload.summaryMessage)) {
      throw new StageConflictError("invalid compaction_checkpoint payload");
    }
    const queuedIds = new Set<string>();
    for (const lane of [branch.queue.steer, branch.queue.followUp, branch.queue.nextTurn, branch.queue.events]) {
      for (const item of lane) queuedIds.add(item.itemId);
    }
    const pruned: CommittedStage[] = [];
    const retained: CommittedStage[] = [];
    for (const id of branch.stageIds) {
      const item = this.stages.get(id);
      if (!item) continue;
      if (item.receipt.index <= pruneUpToIndex || item.stage.kind === "compaction_checkpoint") {
        if (queuedIds.has(item.stage.stageId)) {
          throw new StageConflictError(`cannot prune stage ${item.stage.stageId} still referenced in pending queue`);
        }
        pruned.push(item);
      } else {
        retained.push(item);
      }
    }
    if (pruned.length === 0) throw new StageConflictError(`no stages matched pruneUpToIndex <= ${pruneUpToIndex}`);
    for (const item of pruned) this.stages.delete(item.stage.stageId);
    const index = this.nextIndex++;
    const receipt: StageReceipt = { stageId: storedStage.stageId, index, term: 1, head: index, contentHash: hash };
    this.stages.set(storedStage.stageId, { stage: storedStage, receipt });
    const newStageIds = [...retained.map((r) => r.stage.stageId), storedStage.stageId];
    const newHistory: unknown[] = [structuredClone(payload.summaryMessage)];
    for (const item of retained) {
      if (item.stage.kind === "compaction_checkpoint") continue;
      if (item.stage.historyDelta !== undefined) newHistory.push(structuredClone(item.stage.historyDelta));
      if (item.receipt.queueEffect?.kind === "take") {
        newHistory.push(...structuredClone(item.receipt.queueEffect.items.map((q) => q.message)));
      }
    }
    const nextQueue = structuredClone(branch.queue);
    nextQueue.head = index;
    this.branches.set(key, {
      head: index,
      history: newHistory,
      stageIds: newStageIds,
      queue: nextQueue,
      compactedBeforeIndex: pruneUpToIndex,
    });
    return { receipt: structuredClone(receipt), removedStages: pruned.length, compactedBeforeIndex: pruneUpToIndex };
  }

  deleteBranch(sessionId: string, branchId: string): number {
    const key = branchKey(sessionId, branchId);
    const branch = this.branches.get(key);
    if (!branch) return 0;
    let removed = 0;
    for (const id of branch.stageIds) {
      if (this.stages.delete(id)) removed++;
    }
    this.branches.delete(key);
    this.owners.delete(sessionId);
    return removed;
  }

  getCompactedBeforeIndex(sessionId: string, branchId: string): number {
    return this.branches.get(branchKey(sessionId, branchId))?.compactedBeforeIndex ?? 0;
  }

  async get(stageId: string, ownerToken?: string): Promise<CommittedStage | undefined> {
    const found = this.stages.get(stageId);
    if (found && ownerToken !== undefined && this.owners.get(found.stage.sessionId) !== ownerToken) {
      throw new StageConflictError("stale owner token");
    }
    return found && structuredClone(found);
  }

  async readHistory(sessionId: string, branchId: string): Promise<{ head: number; entries: unknown[] }> {
    const found = this.branches.get(branchKey(sessionId, branchId));
    return found ? structuredClone({ head: found.head, entries: found.history }) : { head: 0, entries: [] };
  }

  async readStages(sessionId: string, branchId: string): Promise<CommittedStage[]> {
    const branch = this.branches.get(branchKey(sessionId, branchId));
    return branch ? branch.stageIds.map((id) => structuredClone(this.stages.get(id)!)) : [];
  }

  async readQueue(sessionId: string, branchId: string): Promise<QueueView> {
    return structuredClone(this.branches.get(branchKey(sessionId, branchId))?.queue ?? emptyQueue());
  }
}

function emptyQueue(): QueueView {
  return { head: 0, steer: [], followUp: [], nextTurn: [], events: [],
    modes: { steer: "one-at-a-time", followUp: "one-at-a-time" },
    modesInitialized: { steer: false, followUp: false } };
}
function isLane(value: unknown): value is QueueLane {
  return value === "steer" || value === "followUp" || value === "nextTurn" || value === "events";
}
function isMessage(value: unknown): value is QueueEntry["message"] {
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { role?: unknown }).role === "string";
}
function messageText(message: QueueEntry["message"]): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part): part is { type: "text"; text: string } =>
    typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text).join("\n");
}

/** Reconcile a lost commit response by stage ID; never allocate a replacement ID. */
export async function confirmStage(
  store: StageStore,
  stage: Stage,
  expectedHead: number,
  ownerToken: string,
): Promise<StageReceipt> {
  const expectedHash = stageHash(stage);
  if (stage.contentHash !== expectedHash) throw new StageConflictError("stage content hash does not match payload");
  try {
    const receipt = await store.commit(stage, expectedHead, ownerToken);
    if (receipt.stageId !== stage.stageId || receipt.contentHash !== expectedHash) {
      throw new StageConflictError("commit receipt does not match stage");
    }
    return receipt;
  } catch (error) {
    if (error instanceof StageConflictError) throw error;
    try {
      const found = await store.get(stage.stageId, ownerToken);
      if (found) {
        if (found.stage.stageId !== stage.stageId || found.receipt.stageId !== stage.stageId
          || found.stage.contentHash !== expectedHash || stageHash(found.stage) !== expectedHash
          || found.receipt.contentHash !== expectedHash) {
          throw new StageConflictError("committed stage content mismatch");
        }
        return found.receipt;
      }
    } catch (lookupError) {
      if (lookupError instanceof StageConflictError) throw lookupError;
    }
    throw new StageCommitUnavailableError(stage.stageId, error);
  }
}

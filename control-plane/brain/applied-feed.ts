import { stageHash, StageConflictError, type CommittedStage } from "./stage-store.ts";
import type { BrainRecoveryView, ReplicatedCredentialsRegistry, ReplicatedNodesRegistry } from "./http-stage-store.ts";

export interface AppliedFact {
  type:
    | "snapshot"
    | "stage"
    | "session"
    | "leadership"
    | "activation"
    | "cluster"
    | "configuration"
    | "compaction"
    | "session_compacted"
    | "session_deleted"
    | "nodes"
    | "credentials";
  index: number; term?: number; sessions?: BrainRecoveryView[]; stage?: CommittedStage["stage"]; receipt?: CommittedStage["receipt"];
  session?: { sessionId: string; branchId: string; config: Record<string, any> }; leadership?: unknown; cluster?: unknown;
  sessionId?: string;
  compactedSessionIds?: string[]; compactedIndex?: number; compactedBeforeIndex?: number;
  nodesRegistry?: ReplicatedNodesRegistry;
  credentialsRegistry?: ReplicatedCredentialsRegistry;
}

const VALID_APPLIED_TYPES = new Set<string>([
  "snapshot",
  "stage",
  "session",
  "leadership",
  "activation",
  "cluster",
  "configuration",
  "compaction",
  "session_compacted",
  "session_deleted",
  "nodes",
  "credentials",
]);

/** Ordered fact cursor, independent of Host execution permission or local SDK progress. */
export class AppliedFeed {
  cursor = 0;
  compactedIndex = 0;
  cluster?: unknown;
  leadership?: unknown;
  nodesRegistry?: ReplicatedNodesRegistry;
  credentialsRegistry?: ReplicatedCredentialsRegistry;
  readonly catalog = new Map<string, { sessionId: string; branchId: string; config: Record<string, any> }>();
  readonly compactedBeforeBySession = new Map<string, number>();
  private readonly deletedSessions = new Set<string>();
  private readonly stages = new Map<string, CommittedStage>();
  private last?: string;
  private lastUnknownTypeWarnAt = 0;
  reset(): void {
    this.cursor = 0;
    this.compactedIndex = 0;
    this.last = undefined;
    this.lastUnknownTypeWarnAt = 0;
    this.catalog.clear();
    this.compactedBeforeBySession.clear();
    this.deletedSessions.clear();
    this.stages.clear();
    this.cluster = undefined;
    this.leadership = undefined;
    this.nodesRegistry = undefined;
    this.credentialsRegistry = undefined;
  }
  /** Record a confirmed user-session deletion so snapshot fallback never trips StageConflictError (P0-2). */
  noteDeletedSession(sessionId: string): void {
    this.deletedSessions.add(sessionId);
    this.catalog.delete(sessionId);
    this.compactedBeforeBySession.delete(sessionId);
    for (const [stageId, item] of this.stages) {
      if (item.stage.sessionId === sessionId) this.stages.delete(stageId);
    }
  }
  consume(fact: AppliedFact, apply: (fact: AppliedFact) => void): boolean {
    if (!Number.isSafeInteger(fact.index) || fact.index < 0 || typeof fact.type !== "string" || !fact.type) {
      throw new StageConflictError("invalid applied fact");
    }
    const encoded = JSON.stringify(fact);
    if (fact.index < this.cursor || (fact.index === this.cursor && this.last !== undefined)) {
      if (fact.index === this.cursor && this.last !== encoded) throw new StageConflictError("conflicting applied fact at cursor");
      return false;
    }
    if (!VALID_APPLIED_TYPES.has(fact.type)) {
      const now = Date.now();
      if (now - this.lastUnknownTypeWarnAt >= 30_000) {
        this.lastUnknownTypeWarnAt = now;
        console.warn(`[applied-feed] ignoring unknown applied fact type "${fact.type}" at index ${fact.index}`);
      }
      this.cursor = Math.max(this.cursor, fact.index);
      this.last = encoded;
      return false;
    }
    const validate = (item: CommittedStage) => {
      if (!Number.isSafeInteger(item.receipt.index) || item.receipt.index < 1 || item.receipt.index > fact.index
        || !Number.isSafeInteger(item.receipt.head) || !Number.isSafeInteger(item.receipt.term)) throw new StageConflictError("invalid applied receipt position");
      if (item.stage.stageId !== item.receipt.stageId || item.stage.contentHash !== item.receipt.contentHash || stageHash(item.stage) !== item.stage.contentHash) throw new StageConflictError("invalid applied stage");
      const previous = this.stages.get(item.stage.stageId);
      if (previous && (previous.receipt.index !== item.receipt.index || previous.stage.contentHash !== item.stage.contentHash)) throw new StageConflictError("conflicting applied stage");
    };
    if (fact.type === "snapshot") {
      if (!Array.isArray(fact.sessions)) throw new StageConflictError("snapshot sessions missing");
      const incoming = new Set<string>();
      const incomingSessions = new Set<string>();
      const incomingCompactedBefore = new Map<string, number>();
      const incomingCreatedIndex = new Map<string, number>();
      const incomingMaxCheckpointIndex = new Map<string, number>();
      for (const session of fact.sessions) {
        if (!Array.isArray(session.stages) || !Number.isSafeInteger(session.history?.head)) throw new StageConflictError("invalid snapshot session");
        incomingSessions.add(session.sessionId);
        if (typeof session.createdIndex === "number" && Number.isSafeInteger(session.createdIndex) && session.createdIndex > 0) {
          incomingCreatedIndex.set(session.sessionId, session.createdIndex);
        }
        const sessCompBefore = Math.max(
          this.compactedBeforeBySession.get(session.sessionId) ?? 0,
          typeof session.compactedBeforeIndex === "number" && Number.isSafeInteger(session.compactedBeforeIndex) && session.compactedBeforeIndex >= 0
            ? session.compactedBeforeIndex
            : 0,
        );
        incomingCompactedBefore.set(session.sessionId, sessCompBefore);
        let maxCp = 0;
        for (const stage of session.stages) {
          if (stage.stage.sessionId !== session.sessionId || stage.stage.branchId !== session.branchId) throw new StageConflictError("invalid snapshot stage scope");
          validate(stage);
          incoming.add(stage.stage.stageId);
          if (stage.stage.kind === "compaction_checkpoint" && stage.receipt.index > maxCp) {
            maxCp = stage.receipt.index;
          }
        }
        if (maxCp > 0) incomingMaxCheckpointIndex.set(session.sessionId, maxCp);
      }
      const compactedWatermark = Math.max(
        this.compactedIndex,
        typeof fact.compactedIndex === "number" && Number.isSafeInteger(fact.compactedIndex) && fact.compactedIndex >= 0 ? fact.compactedIndex : 0,
      );
      for (const stage of this.stages.values()) {
        if (stage.receipt.index <= fact.index && !incoming.has(stage.stage.stageId)) {
          const sid = stage.stage.sessionId;
          const compactedInternalSession =
            compactedWatermark > 0 &&
            stage.receipt.index <= compactedWatermark &&
            !incomingSessions.has(sid) &&
            (
              sid.startsWith("subagent-") ||
              sid.startsWith("runtime:mcp-exec:") ||
              sid.startsWith("runtime:mcp-ctrl:")
            );
          const deletedUserSessionAtWatermark =
            compactedWatermark > 0 &&
            stage.receipt.index <= compactedWatermark &&
            !incomingSessions.has(sid) &&
            !sid.startsWith("runtime:") &&
            !sid.startsWith("mcp:") &&
            !sid.startsWith("subagent-");
          const confirmedDeletedSession = !incomingSessions.has(sid) && this.deletedSessions.has(sid);
          const prunedByContextCompaction =
            incomingSessions.has(sid) &&
            stage.receipt.index <= (incomingCompactedBefore.get(sid) ?? 0);
          const supersededCheckpoint =
            incomingSessions.has(sid) &&
            stage.stage.kind === "compaction_checkpoint" &&
            (incomingMaxCheckpointIndex.get(sid) ?? 0) > stage.receipt.index;
          const createdIdx = incomingCreatedIndex.get(sid) ?? 0;
          const recreatedSession =
            incomingSessions.has(sid) &&
            compactedWatermark > 0 &&
            stage.receipt.index <= compactedWatermark &&
            createdIdx > 0 &&
            stage.receipt.index < createdIdx;
          if (
            !compactedInternalSession &&
            !deletedUserSessionAtWatermark &&
            !confirmedDeletedSession &&
            !prunedByContextCompaction &&
            !supersededCheckpoint &&
            !recreatedSession
          ) {
            throw new StageConflictError("snapshot omitted confirmed fact");
          }
        }
      }
    } else if (fact.type === "compaction") {
      if (fact.compactedSessionIds !== undefined && !Array.isArray(fact.compactedSessionIds)) {
        throw new StageConflictError("invalid compaction sessionIds");
      }
    } else if (fact.type === "session_deleted") {
      if (typeof fact.sessionId !== "string" || !fact.sessionId) {
        throw new StageConflictError("invalid session_deleted sessionId");
      }
    } else if (fact.type === "session_compacted") {
      if (
        !fact.stage ||
        !fact.receipt ||
        fact.receipt.index !== fact.index ||
        fact.stage.kind !== "compaction_checkpoint" ||
        typeof fact.compactedBeforeIndex !== "number" ||
        !Number.isSafeInteger(fact.compactedBeforeIndex) ||
        fact.compactedBeforeIndex < 1
      ) {
        throw new StageConflictError("invalid session_compacted fact");
      }
      validate({ stage: fact.stage, receipt: fact.receipt });
    } else if (fact.type === "stage") {
      if (!fact.stage || !fact.receipt || fact.receipt.index !== fact.index) throw new StageConflictError("applied stage missing or position mismatched");
      validate({ stage: fact.stage, receipt: fact.receipt });
    }
    // The consumer installs the entire cut synchronously before the cursor advances.
    apply(fact);
    if (fact.type === "snapshot") {
      this.catalog.clear();
      this.stages.clear();
      this.compactedBeforeBySession.clear();
      for (const session of fact.sessions!) {
        this.deletedSessions.delete(session.sessionId);
        this.catalog.set(session.sessionId, { sessionId: session.sessionId, branchId: session.branchId, config: structuredClone(session.config) });
        if (typeof session.compactedBeforeIndex === "number" && Number.isSafeInteger(session.compactedBeforeIndex) && session.compactedBeforeIndex > 0) {
          this.compactedBeforeBySession.set(session.sessionId, session.compactedBeforeIndex);
        }
        for (const stage of session.stages) this.stages.set(stage.stage.stageId, structuredClone(stage));
      }
      if (typeof fact.compactedIndex === "number" && Number.isSafeInteger(fact.compactedIndex) && fact.compactedIndex > this.compactedIndex) {
        this.compactedIndex = fact.compactedIndex;
      }
    } else if (fact.type === "compaction") {
      const removed = new Set(fact.compactedSessionIds ?? []);
      if (removed.size > 0) {
        for (const sid of removed) {
          this.catalog.delete(sid);
          this.compactedBeforeBySession.delete(sid);
        }
        for (const [stageId, item] of this.stages) {
          if (removed.has(item.stage.sessionId)) this.stages.delete(stageId);
        }
        this.compactedIndex = Math.max(this.compactedIndex, fact.compactedIndex ?? fact.index);
      }
    } else if (fact.type === "session_deleted" && fact.sessionId) {
      this.noteDeletedSession(fact.sessionId);
      this.compactedIndex = Math.max(this.compactedIndex, fact.compactedIndex ?? fact.index);
    } else if (fact.type === "session_compacted" && fact.stage && fact.receipt) {
      const sid = fact.stage.sessionId;
      const pruneUpTo = fact.compactedBeforeIndex!;
      for (const [stageId, item] of this.stages) {
        if (
          item.stage.sessionId === sid &&
          (item.receipt.index <= pruneUpTo || item.stage.kind === "compaction_checkpoint")
        ) {
          this.stages.delete(stageId);
        }
      }
      this.compactedBeforeBySession.set(sid, Math.max(this.compactedBeforeBySession.get(sid) ?? 0, pruneUpTo));
    }
    if (fact.session) {
      this.deletedSessions.delete(fact.session.sessionId);
      this.catalog.set(fact.session.sessionId, structuredClone(fact.session));
    }
    if (fact.stage && fact.receipt) this.stages.set(fact.stage.stageId, structuredClone({ stage: fact.stage, receipt: fact.receipt }));
    if (fact.cluster !== undefined) this.cluster = structuredClone(fact.cluster);
    if (fact.leadership !== undefined) this.leadership = structuredClone(fact.leadership);
    if (fact.nodesRegistry !== undefined) this.nodesRegistry = structuredClone(fact.nodesRegistry);
    if (fact.credentialsRegistry !== undefined) this.credentialsRegistry = structuredClone(fact.credentialsRegistry);
    this.cursor = fact.index; this.last = encoded;
    return true;
  }
}

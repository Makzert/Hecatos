import { restoreManagedGatewayReservations } from "../node-gateway.ts";
import { finalizeParentSubagentCalls } from "../subagents/managed-runner.ts";
import { isSubagentSessionId } from "../subagents/types.ts";
import type { AppliedFact } from "./applied-feed.ts";
import { applyContextChangeToConfig } from "./committed-projection.ts";
import type { HostCredentialsController } from "./host-credentials.ts";
import { isUserSessionId } from "./host-lifecycle.ts";
import type { HostNodesController } from "./host-nodes.ts";
import type { HostedSession } from "./host.ts";
import type { BrainSessionInfo, BrainStageStore } from "./http-stage-store.ts";
import { commitSessionRetentionHold } from "./managed-runtime.ts";
import { isMcpInternalSessionId } from "./mcp-fencing.ts";
import type { ReplicaRuntime } from "./replica-runtime.ts";
import { executeSessionPlanInput, SUBAGENT_SESSION_PLAN_FORBIDDEN_RESULT } from "./session-plan.ts";
import { toolInvocations } from "./tool-invocations.ts";

export function findErrorCause<T>(error: unknown, ctor: abstract new (...args: any[]) => T, maxHops = 2): T | undefined {
  let cur: unknown = error;
  for (let hop = 0; hop <= maxHops && cur && typeof cur === "object"; hop++) {
    if (cur instanceof ctor) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

export function shouldContinueHistory(history: readonly any[]): boolean {
  const last = history.at(-1);
  if (!last) return false;
  if (last.role === "assistant") return false;
  return last.role === "user" || last.role === "toolResult" || last.customType === "brain-takeover";
}

export function hasFailedTakeoverTail(history: readonly any[]): boolean {
  if (history.length < 2) return false;
  const last = history[history.length - 1];
  const prev = history[history.length - 2];
  return (
    Boolean(last && typeof last === "object" && last.role === "assistant" && last.stopReason === "error") &&
    Boolean(prev && typeof prev === "object" && prev.customType === "brain-takeover")
  );
}

export async function reconcileHostBgRetentionHolds(
  hosted: HostedSession,
  activeHoldIds: ReadonlySet<string>,
): Promise<void> {
  const id = hosted.session.sessionId;
  if (isSubagentSessionId(id)) return;
  const heldInStages = new Set<string>();
  for (const { stage } of hosted.projection.stages) {
    if (stage.sessionId !== id || stage.branchId !== "main") continue;
    if (stage.kind !== "context_change" || !stage.payload || typeof stage.payload !== "object") continue;
    const p = stage.payload as Record<string, unknown>;
    if (p.action !== "retention_hold" || typeof p.holdId !== "string" || !p.holdId.startsWith("bg:")) continue;
    if (p.active === true) heldInStages.add(p.holdId);
    else if (p.active === false) heldInStages.delete(p.holdId);
  }
  for (const holdId of [...activeHoldIds].sort()) {
    if (!heldInStages.has(holdId)) {
      await commitSessionRetentionHold(id, holdId, true);
    }
  }
  for (const holdId of [...heldInStages].sort()) {
    if (!activeHoldIds.has(holdId)) {
      await commitSessionRetentionHold(id, holdId, false);
    }
  }
}

export async function finalizeConfirmedHostRecoveryCalls(
  hosted: HostedSession,
  store: BrainStageStore,
): Promise<void> {
  if (!isSubagentSessionId(hosted.session.sessionId)) {
    await finalizeParentSubagentCalls(
      hosted.session.sessionId,
      hosted.coordinator,
      () => hosted.projection.stages,
      store,
    );
  }
  const stages = hosted.projection.stages;
  const calls = toolInvocations(stages);
  const isSubagent = isSubagentSessionId(hosted.session.sessionId) || hosted.session.sessionId.startsWith("subagent-");
  const sessionPlanEnabled = !isSubagent && hosted.session.getActiveToolNames().includes("session_plan");
  for (const call of calls) {
    const anchor = call.validation ?? call.declaration;
    if (call.toolName !== "session_plan" || call.result || !anchor) continue;
    const settled = isSubagent
      ? SUBAGENT_SESSION_PLAN_FORBIDDEN_RESULT
      : (!call.validation && !sessionPlanEnabled)
        ? {
            content: [{ type: "text", text: 'Tool "session_plan" is not available in this session.' }],
            details: {},
            isError: true,
          }
        : executeSessionPlanInput(call.input);
    const message = {
      role: "toolResult",
      toolCallId: call.toolCallId,
      callInstanceId: call.id,
      toolName: call.toolName,
      content: settled.content,
      details: settled.details ?? {},
      isError: Boolean(settled.isError),
      timestamp: anchor.receipt.index,
    };
    await hosted.coordinator.commit(
      hosted.session.sessionId,
      "main",
      "tool_result",
      message,
      message,
      `${hosted.session.sessionId}:session-plan:${call.id}`,
    );
  }
  const latestCalls = toolInvocations(hosted.projection.stages);
  for (const control of latestCalls) {
    const ref = (control.input as any)?.recovery?.operationRef
      ?? (control.toolName === "node_recover" ? (control.input as any)?.operationRef : undefined);
    if (!ref || control.result || !control.validation) continue;
    const original = latestCalls.find((call) =>
      call.id === ref
      || call.validation?.stage.stageId === ref
      || call.requests.some((item) => item.stage.stageId === ref)
      || call.releasedRequests.some((item) => item.stage.stageId === ref),
    );
    const accepted = original?.result;
    if (!accepted) continue;
    const message = {
      role: "toolResult",
      toolCallId: control.toolCallId,
      callInstanceId: control.id,
      toolName: control.toolName,
      content: [{ type: "text", text: JSON.stringify({ status: "original_result_confirmed", operationRef: ref, resultStageId: accepted.stage.stageId }) }],
      details: { recoveredReceipt: true, operationRef: ref },
      isError: false,
      timestamp: accepted.receipt.index,
    };
    await hosted.coordinator.commit(
      hosted.session.sessionId,
      "main",
      "tool_result",
      message,
      message,
      `${hosted.session.sessionId}:recovery-receipt:${control.id}`,
    );
  }
}

export interface HostAppliedFactDeps {
  readonly runtime: ReplicaRuntime;
  readonly nodes: HostNodesController;
  readonly credentials: HostCredentialsController;
  readonly sessions: Map<string, HostedSession>;
  readonly sessionCatalog: Map<string, BrainSessionInfo>;
  readonly sessionLastActive: Map<string, number>;
  isStopped(): boolean;
  claimSessionDeletedPublish(sessionId: string, activationId: string): boolean;
  clearSessionDeletedClaim(sessionId: string): void;
  disposeSingleSession(id: string, hosted: HostedSession): void;
  syncCatalogConfig(sessionId: string, config: Record<string, any>, branchId?: string): void;
  nextSequence(sessionId: string): number;
  publish(event: unknown): void;
}

export function applyHostFact(deps: HostAppliedFactDeps, fact: AppliedFact): void {
  if (fact.nodesRegistry) {
    deps.nodes.applyReplicatedNodes(fact.nodesRegistry, fact.index);
  }
  if (fact.credentialsRegistry) {
    deps.credentials.applyCredentialsRegistry(fact.credentialsRegistry, fact.index);
  }
  if (fact.type === "snapshot") {
    const incomingIds = new Set(fact.sessions!.map((view) => view.sessionId));
    const compactedIndex = typeof fact.compactedIndex === "number" ? fact.compactedIndex : 0;
    if (compactedIndex > 0) {
      for (const sid of [...deps.sessionCatalog.keys()]) {
        if (!incomingIds.has(sid)) deps.sessionCatalog.delete(sid);
      }
      for (const [sid, hosted] of [...deps.sessions.entries()]) {
        if (incomingIds.has(sid)) continue;
        // Never dispose a session created after this snapshot/compaction or an active subagent.
        if (fact.index < hosted.createdAtIndex || compactedIndex < hosted.createdAtIndex) continue;
        if (sid.startsWith("subagent-")) {
          if (hosted.projection.config?.subagent?.state !== "retired") continue;
          deps.disposeSingleSession(sid, hosted);
        } else if (isMcpInternalSessionId(sid)) {
          if (hosted.session.isStreaming) continue;
          deps.disposeSingleSession(sid, hosted);
        } else if (!sid.startsWith("runtime:") && !sid.startsWith("mcp:")) {
          if (hosted.session.isStreaming) continue;
          deps.disposeSingleSession(sid, hosted);
        }
      }
    }
    for (const view of fact.sessions!) {
      deps.sessionCatalog.set(view.sessionId, {
        sessionId: view.sessionId,
        branchId: view.branchId,
        config: structuredClone(view.config),
      });
      const hosted = deps.sessions.get(view.sessionId);
      if (!hosted) continue;
      hosted.projection.installSnapshot(
        view.stages,
        view.config,
        fact.index,
        view.compactedBeforeIndex ?? 0,
        view.compactedBaseConfig,
      );
      restoreManagedGatewayReservations(view.sessionId, hosted.projection.stages, {
        activationId: deps.runtime.activationId,
        complete: true,
        head: view.history.head,
      });
      hosted.coordinator.observeCommittedHead(view.sessionId, view.branchId, view.history.head);
    }
  } else if (fact.type === "session" && fact.session) {
    deps.clearSessionDeletedClaim(fact.session.sessionId);
    deps.sessionCatalog.set(fact.session.sessionId, structuredClone(fact.session));
  } else if (fact.type === "compaction") {
    for (const sid of fact.compactedSessionIds ?? []) {
      deps.sessionCatalog.delete(sid);
      const hosted = deps.sessions.get(sid);
      if (hosted) deps.disposeSingleSession(sid, hosted);
    }
  } else if (fact.type === "session_deleted" && fact.sessionId) {
    deps.sessionCatalog.delete(fact.sessionId);
    deps.sessionLastActive.delete(fact.sessionId);
    const hosted = deps.sessions.get(fact.sessionId);
    if (hosted) deps.disposeSingleSession(fact.sessionId, hosted);
    const activationId = deps.runtime.activationId;
    if (
      !deps.isStopped() &&
      isUserSessionId(fact.sessionId) &&
      deps.runtime.executable &&
      activationId &&
      deps.claimSessionDeletedPublish(fact.sessionId, activationId)
    ) {
      deps.publish({
        type: "session_deleted",
        clusterId: deps.runtime.leadership?.clusterId,
        leadership: activationId,
        sessionId: fact.sessionId,
        sequence: deps.nextSequence(fact.sessionId),
      });
    }
  } else if (fact.type === "session_compacted" && fact.stage && fact.receipt && typeof fact.compactedBeforeIndex === "number") {
    const hosted = deps.sessions.get(fact.stage.sessionId);
    if (hosted) {
      hosted.projection.applyCompaction({ stage: fact.stage, receipt: fact.receipt }, fact.compactedBeforeIndex);
      restoreManagedGatewayReservations(fact.stage.sessionId, hosted.projection.stages, {
        activationId: deps.runtime.activationId,
        complete: true,
        head: fact.receipt.head,
      });
      hosted.coordinator.observeCommittedHead(fact.stage.sessionId, fact.stage.branchId, fact.receipt.head);
      if (hosted.lastCompactedPublishedIndex !== fact.receipt.head) {
        hosted.lastCompactedPublishedIndex = fact.receipt.head;
        deps.publish({
          type: "session_compacted",
          clusterId: deps.runtime.leadership?.clusterId,
          leadership: deps.runtime.activationId,
          sessionId: fact.stage.sessionId,
          compactedBeforeIndex: fact.compactedBeforeIndex,
          index: fact.receipt.head,
          sequence: deps.nextSequence(fact.stage.sessionId),
        });
      }
    }
  } else if (fact.stage && fact.receipt) {
    const hosted = deps.sessions.get(fact.stage.sessionId);
    if (hosted) {
      hosted.projection.applyCommittedStage({ stage: fact.stage, receipt: fact.receipt });
      if (fact.stage.kind === "context_change") deps.syncCatalogConfig(fact.stage.sessionId, hosted.projection.config, fact.stage.branchId);
      if (
        ["node_request", "tool_result"].includes(fact.stage.kind)
        || (fact.stage.kind === "context_change" && (fact.stage.payload as any)?.action === "node_request_not_dispatched")
      ) {
        restoreManagedGatewayReservations(fact.stage.sessionId, hosted.projection.stages, { activationId: deps.runtime.activationId });
      }
      hosted.coordinator.observeCommittedHead(fact.stage.sessionId, fact.stage.branchId, fact.receipt.head);
    } else if (fact.stage.kind === "context_change") {
      const p = fact.stage.payload as any;
      const prev = deps.sessionCatalog.get(fact.stage.sessionId);
      if (
        prev &&
        p &&
        typeof p === "object" &&
        ((p.action === "set_config" && p.config && typeof p.config === "object" && !Array.isArray(p.config)) ||
          p.action === "set_model" ||
          p.action === "cycle_model" ||
          p.action === "set_thinking_level")
      ) {
        const nextCfg = applyContextChangeToConfig(structuredClone(prev.config ?? {}), p, {
          defaultMissingModelToNull: false,
        });
        deps.syncCatalogConfig(fact.stage.sessionId, nextCfg, prev.branchId);
      }
    }
  }
}

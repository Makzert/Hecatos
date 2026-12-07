import { AsyncLocalStorage } from "node:async_hooks";
import {
  deactivateManagedGatewaySession,
  purgeSettledGatewaySession,
  restoreManagedGatewayReservations,
} from "../node-gateway.ts";
import {
  closeCallOnlySubagentInvocations,
  collectUnresolvedSubagentSummaries,
  reconcileSubagentOnTakeover,
  runManagedHostSubagentBatch,
  tryFastReconcileSubagentOperations,
} from "../subagents/managed-runner.ts";
import { countExecutedToolTurns, extractSubagentOutput } from "../subagents/gate.ts";
import type {
  ManagedSubagentConfigMeta,
  SubagentTaskOutcome,
  SubagentTerminalStatus,
  SubagentUnresolvedOperationSummary,
  ValidatedSubagentTask,
} from "../subagents/types.ts";
import { truncateUtf8 } from "../subagents/utf8.ts";
import type { BrainStageStore } from "./http-stage-store.ts";
import { withNodeFenceToken } from "./managed-runtime.ts";
import type { ReplicaRuntime } from "./replica-runtime.ts";
import { StageHeadConflictError } from "./stage-coordinator.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import { latestToolInvocation } from "./tool-invocations.ts";
import type { HostedSession } from "./host.ts";

export const reconciliationLaneContext = new AsyncLocalStorage<boolean>();

export interface SubagentRetireOutcomeHint {
  abortReason?: "canceled" | "timed_out";
  startedAt: number;
  maxTurns: number;
  errorMessage?: string;
}

export interface SubagentRetireResult {
  status: SubagentTerminalStatus;
  output: string;
  turnsUsed: number;
  error?: string;
  unresolvedOperations?: SubagentUnresolvedOperationSummary[];
}

export interface PendingSubagentRetireHint {
  parentSessionId: string;
  outcomeHint: SubagentRetireOutcomeHint;
}

export interface HostSubagentsContext {
  readonly cwd: string;
  readonly store: BrainStageStore;
  readonly runtime: ReplicaRuntime;
  readonly sessions: Map<string, HostedSession>;
  readonly closingSubagents: Set<string>;
  readonly recoveringBySession: Map<string, Promise<void>>;
  readonly subagentErrors: Map<string, unknown>;
  readonly pendingSubagentRetireHints: Map<string, PendingSubagentRetireHint>;
  isStopped(): boolean;
  getReconciliation(): Promise<void>;
  setReconciliation(next: Promise<void>): void;
  ensureSubagentDriverRegistered(): void;
  createSession(config: Record<string, any>, sessionId?: string, signal?: AbortSignal): Promise<string>;
  admit(
    sessionId: string,
    text: string,
    operationId: string,
    timestamp?: number,
    lane?: "steer" | "followUp",
    images?: any[],
  ): Promise<void>;
  syncCatalogConfig(sessionId: string, config: Record<string, any>, branchId?: string): void;
  publish(event: unknown): void;
  requestReconcile(): void;
  scheduleReceiptRecovery(hosted: HostedSession): void;
}

export function isSubagentClosing(
  ctx: Pick<HostSubagentsContext, "closingSubagents" | "pendingSubagentRetireHints">,
  id: string,
  hosted?: HostedSession,
): boolean {
  return (
    ctx.closingSubagents.has(id) ||
    ctx.pendingSubagentRetireHints.has(id) ||
    hosted?.projection.config?.subagent?.closing === true
  );
}

function markSubagentClosingMeta(hosted?: HostedSession): void {
  if (hosted?.projection.config?.subagent && typeof hosted.projection.config.subagent === "object") {
    hosted.projection.config.subagent.closing = true;
  }
}

export async function runHostSubagentBatch(
  ctx: HostSubagentsContext,
  parentSessionId: string,
  parentToolCallId: string,
  tasks: readonly ValidatedSubagentTask[],
  parentSignal?: AbortSignal,
  onUpdate?: (update: any) => void,
): Promise<SubagentTaskOutcome[]> {
  ctx.ensureSubagentDriverRegistered();
  return runManagedHostSubagentBatch(
    {
      cwd: ctx.cwd,
      get stopped() {
        return ctx.isStopped();
      },
      get ownerToken() {
        return ctx.runtime.ownerToken;
      },
      get executable() {
        return ctx.runtime.executable;
      },
      get activationId() {
        return ctx.runtime.activationId;
      },
      getHostedSession: (sessionId) => ctx.sessions.get(sessionId),
      resolveParentCallInstanceId: async (pSessionId, pToolCallId) => {
        const parent = ctx.sessions.get(pSessionId);
        const fromProj = parent ? latestToolInvocation(parent.projection.stages, pToolCallId)?.id : undefined;
        if (fromProj) return fromProj;
        if (parent) {
          const freshStages = await parent.coordinator.readStages(pSessionId, "main");
          const fromStore = latestToolInvocation(freshStages, pToolCallId)?.id;
          if (fromStore) return fromStore;
        }
        return pToolCallId;
      },
      createSubagentSession: (config, childId, signal) => ctx.createSession(config, childId, signal),
      admitSubagentPrompt: (childId, text, operationId, timestamp) =>
        ctx.admit(childId, text, operationId, timestamp, "steer"),
      finalizeAndRetireSubagent: (childId, pSessionId, outcomeHint) =>
        finalizeAndRetireHostSubagent(ctx, childId, pSessionId, outcomeHint),
      getRecoveringTransport: (sessionId) => ctx.recoveringBySession.get(sessionId),
      takeSubagentError: (childId) => {
        const err = ctx.subagentErrors.get(childId);
        if (err !== undefined) ctx.subagentErrors.delete(childId);
        return err;
      },
    },
    parentSessionId,
    parentToolCallId,
    tasks,
    parentSignal,
    onUpdate,
  );
}

async function quiesceSubagentSession(
  ctx: HostSubagentsContext,
  childId: string,
  waitForRecoveringTransport: boolean,
): Promise<void> {
  for (;;) {
    if (waitForRecoveringTransport) {
      const rec = ctx.recoveringBySession.get(childId) ?? ctx.sessions.get(childId)?.recoveringTransport;
      if (rec) {
        await rec.catch(() => {});
        continue;
      }
    }
    const live = ctx.sessions.get(childId);
    if (!live) break;
    markSubagentClosingMeta(live);
    // Fence session execution BEFORE awaiting activating/draining so any turn paused mid-stage-commit
    // immediately hits assertExecution() instead of starting a post-retirement LLM run!
    live.retire();
    if (live.receiptTimer) {
      clearTimeout(live.receiptTimer);
      live.receiptTimer = undefined;
    }
    if (live.session.isStreaming || live.activating) {
      await live.session.abort().catch(() => {});
    }
    if (live.activating) {
      await live.activating.catch(() => {});
      continue;
    }
    if (live.draining) {
      await live.draining.catch(() => {});
      continue;
    }
    await live.session.abort().catch(() => {});
    if (
      (!waitForRecoveringTransport || !ctx.recoveringBySession.get(childId)) &&
      !live.recoveringTransport &&
      !live.activating &&
      !live.draining &&
      !live.session.isStreaming
    ) {
      break;
    }
  }
}

export async function finalizeAndRetireHostSubagentOnReconciliation(
  ctx: HostSubagentsContext,
  childId: string,
  parentSessionId: string,
  outcomeHint: SubagentRetireOutcomeHint,
  expectedToken = ctx.runtime.ownerToken,
): Promise<SubagentRetireResult> {
  await quiesceSubagentSession(ctx, childId, false);
  ctx.runtime.assertExecution();
  if (ctx.isStopped() || !expectedToken || ctx.runtime.ownerToken !== expectedToken) {
    throw new StageCommitUnavailableError(
      childId,
      new Error("Host leadership changed during subagent retirement"),
    );
  }
  const hosted = ctx.sessions.get(childId);
  if (!hosted) {
    const view = await ctx.store.recoveryView(childId);
    await withNodeFenceToken(ctx.runtime.fenceToken, () =>
      reconcileSubagentOnTakeover(view, ctx.store, expectedToken, ctx.runtime.activationId),
    );
    const after = await ctx.store.recoveryView(childId);
    ctx.syncCatalogConfig(childId, after.config, after.branchId);
    const unresolvedInfo = collectUnresolvedSubagentSummaries(childId, after.stages);
    const afterMeta = after.config?.subagent as Partial<ManagedSubagentConfigMeta> | undefined;
    const unresolved =
      unresolvedInfo.summaries.length > 0
        ? unresolvedInfo.summaries
        : (afterMeta?.unresolvedOperations ?? []);
    const isUnresolved = unresolvedInfo.hasUnresolved || afterMeta?.state === "unresolved";
    const out = extractSubagentOutput(after.history.entries);
    const turns = countExecutedToolTurns(after.history.entries, outcomeHint.maxTurns);
    if (isUnresolved) {
      ctx.pendingSubagentRetireHints.delete(childId);
      ctx.publish({
        type: "subagent_lifecycle",
        sessionId: childId,
        parentSessionId,
        state: "unresolved",
        terminalStatus: "unknown_outcome",
      });
      return {
        status: "unknown_outcome" as const,
        output: out,
        turnsUsed: turns,
        error: `Unverified remote operation(s) remain fenced: ${unresolved.map((u) => `${u.node}:${u.pathname}(${u.operationRef})`).join(", ")}`,
        ...(unresolved.length > 0 ? { unresolvedOperations: unresolved } : {}),
      };
    }
    const lastEntry = [...(after.history.entries as any[])].reverse().find((m: any) => {
      const msg = m?.type === "message" ? m.message : m;
      return msg?.role === "assistant";
    });
    const lastAsst = lastEntry?.type === "message" ? lastEntry.message : lastEntry;
    const modelErr = lastAsst?.stopReason === "error";
    const fallbackStatus: SubagentTerminalStatus =
      outcomeHint.abortReason === "canceled"
        ? "canceled"
        : outcomeHint.abortReason === "timed_out"
          ? "timed_out"
          : outcomeHint.errorMessage || modelErr
            ? "failed"
            : "succeeded";
    const fallbackErr =
      outcomeHint.errorMessage ?? (modelErr ? (lastAsst?.errorMessage || "Subagent model error") : undefined);
    ctx.pendingSubagentRetireHints.delete(childId);
    ctx.publish({
      type: "subagent_lifecycle",
      sessionId: childId,
      parentSessionId,
      state: "retired",
      terminalStatus: fallbackStatus,
    });
    return {
      status: fallbackStatus,
      output: out,
      turnsUsed: turns,
      ...(fallbackErr ? { error: fallbackErr } : {}),
    };
  }

  // 1. Reconcile any uncertain stage receipts FIRST!
  await hosted.coordinator.reconcileUnresolved();

  // 2. Clear pending user messages ONLY if present in queue
  const queue = await ctx.store.readQueue(childId, "main");
  if (
    queue.steer.some((item) => item.message.role === "user") ||
    queue.followUp.some((item) => item.message.role === "user")
  ) {
    await hosted.coordinator.clearQueuedUserMessages(childId, "main", `${childId}:retire-clear-queue`);
  }

  // 3. Close any call_only invocations
  await closeCallOnlySubagentInvocations(childId, hosted.coordinator, () => hosted.projection.stages);

  // 4. Model-free fast reconciliation (strictly At-Most-Once)
  await withNodeFenceToken(ctx.runtime.fenceToken, () =>
    tryFastReconcileSubagentOperations(childId, hosted.coordinator, () => hosted.projection.stages),
  );

  // 5. Re-evaluate remaining operations & obligations
  const unresolvedInfo = collectUnresolvedSubagentSummaries(childId, hosted.projection.stages);
  const output = extractSubagentOutput(hosted.projection.history);
  const turnsUsed = countExecutedToolTurns(hosted.projection.history, outcomeHint.maxTurns);
  const durationMs = Math.max(0, Date.now() - outcomeHint.startedAt);
  const lastAssistant = [...hosted.projection.history].reverse().find((m: any) => m?.role === "assistant");
  const modelFailed = lastAssistant?.stopReason === "error";
  const errorDetail =
    outcomeHint.errorMessage ??
    (modelFailed ? (lastAssistant?.errorMessage || "Subagent model error") : undefined) ??
    (outcomeHint.abortReason === "timed_out"
      ? "Subagent timed out"
      : outcomeHint.abortReason === "canceled"
        ? "Subagent canceled"
        : undefined);

  const priorMeta = (hosted.projection.config?.subagent ?? {}) as Partial<ManagedSubagentConfigMeta>;

  if (!unresolvedInfo.hasUnresolved && priorMeta.state !== "unresolved") {
    const terminalStatus: SubagentTerminalStatus =
      outcomeHint.abortReason === "canceled"
        ? "canceled"
        : outcomeHint.abortReason === "timed_out"
          ? "timed_out"
          : outcomeHint.errorMessage || modelFailed
            ? "failed"
            : "succeeded";
    const summary = truncateUtf8(output || errorDetail || terminalStatus, 512).text;

    hosted.retire();
    const retireStageId = `${childId}:retire-config`;
    if (!hosted.projection.stages.some((s) => s.stage.stageId === retireStageId)) {
      const nextConfig = JSON.parse(
        JSON.stringify({
          ...hosted.projection.config,
          subagent: {
            ...priorMeta,
            state: "retired",
            closing: true,
            terminalStatus,
            summary,
            completedAt: priorMeta.completedAt ?? Date.now(),
            turnsUsed,
            durationMs: priorMeta.durationMs ?? durationMs,
          },
        }),
      );
      // Commit set_config BEFORE unsubscribe/dispose because unproject triggers projection.rebuild()!
      await hosted.coordinator.commit(
        childId,
        "main",
        "context_change",
        { action: "set_config", config: nextConfig },
        undefined,
        retireStageId,
      );
    }

    hosted.unsubscribe();
    hosted.session.dispose();
    hosted.cleanupRegistrations();
    ctx.sessions.delete(childId);
    ctx.syncCatalogConfig(childId, hosted.projection.config);
    ctx.pendingSubagentRetireHints.delete(childId);
    purgeSettledGatewaySession(childId);
    ctx.publish({
      type: "subagent_lifecycle",
      sessionId: childId,
      parentSessionId,
      state: "retired",
      terminalStatus,
    });

    return {
      status: terminalStatus,
      output,
      turnsUsed,
      ...(errorDetail ? { error: errorDetail } : {}),
    };
  }

  const unresolvedSummaries =
    unresolvedInfo.summaries.length > 0
      ? unresolvedInfo.summaries
      : (priorMeta.unresolvedOperations ?? []);
  const summary = truncateUtf8(
    `Unresolved operations: ${unresolvedSummaries.map((u) => `${u.node}:${u.pathname}(${u.operationRef})`).join(", ")}`,
    512,
  ).text;

  hosted.retire();
  const unresolvedStageId = `${childId}:unresolved-config`;
  if (!hosted.projection.stages.some((s) => s.stage.stageId === unresolvedStageId)) {
    const nextConfig = JSON.parse(
      JSON.stringify({
        ...hosted.projection.config,
        subagent: {
          ...priorMeta,
          state: "unresolved",
          closing: true,
          terminalStatus: "unknown_outcome",
          summary,
          completedAt: priorMeta.completedAt ?? Date.now(),
          turnsUsed,
          durationMs: priorMeta.durationMs ?? durationMs,
          unresolvedOperations: unresolvedSummaries,
        },
      }),
    );
    await hosted.coordinator.commit(
      childId,
      "main",
      "context_change",
      { action: "set_config", config: nextConfig },
      undefined,
      unresolvedStageId,
    );
  }

  restoreManagedGatewayReservations(childId, hosted.projection.stages, {
    activationId: ctx.runtime.activationId,
    complete: true,
    head: hosted.projection.index,
  });
  hosted.unsubscribe();
  hosted.session.dispose();
  hosted.cleanupRegistrations();
  ctx.sessions.delete(childId);
  ctx.syncCatalogConfig(childId, hosted.projection.config);
  ctx.pendingSubagentRetireHints.delete(childId);
  deactivateManagedGatewaySession(childId, true);
  ctx.publish({
    type: "subagent_lifecycle",
    sessionId: childId,
    parentSessionId,
    state: "unresolved",
    terminalStatus: "unknown_outcome",
  });

  return {
    status: "unknown_outcome" as const,
    output,
    turnsUsed,
    error: `Unverified remote operation(s) remain fenced: ${unresolvedSummaries.map((u) => `${u.node}:${u.pathname}(${u.operationRef})`).join(", ")}`,
    ...(unresolvedSummaries.length > 0 ? { unresolvedOperations: unresolvedSummaries } : {}),
  };
}

export async function finalizeAndRetireHostSubagent(
  ctx: HostSubagentsContext,
  childId: string,
  parentSessionId: string,
  outcomeHint: SubagentRetireOutcomeHint,
): Promise<SubagentRetireResult> {
  ctx.closingSubagents.add(childId);
  ctx.pendingSubagentRetireHints.set(childId, { parentSessionId, outcomeHint });
  markSubagentClosingMeta(ctx.sessions.get(childId));
  try {
    const expectedToken = ctx.runtime.ownerToken;
    if (reconciliationLaneContext.getStore() === true) {
      return await finalizeAndRetireHostSubagentOnReconciliation(ctx, childId, parentSessionId, outcomeHint, expectedToken);
    }
    await quiesceSubagentSession(ctx, childId, true);
    const run = ctx.getReconciliation().then(() =>
      reconciliationLaneContext.run(true, () =>
        finalizeAndRetireHostSubagentOnReconciliation(ctx, childId, parentSessionId, outcomeHint, expectedToken),
      ),
    );
    ctx.setReconciliation(
      run.then(
        () => {},
        () => {},
      ),
    );
    return await run;
  } catch (error) {
    ctx.closingSubagents.delete(childId);
    if (error instanceof StageHeadConflictError) {
      ctx.runtime.close();
      ctx.requestReconcile();
    } else if (reconciliationLaneContext.getStore() !== true && error instanceof StageCommitUnavailableError) {
      const stillLive = ctx.sessions.get(childId);
      if (stillLive) {
        markSubagentClosingMeta(stillLive);
        ctx.scheduleReceiptRecovery(stillLive);
      }
    }
    throw error;
  } finally {
    ctx.closingSubagents.delete(childId);
    ctx.subagentErrors.delete(childId);
    if (!ctx.sessions.has(childId)) {
      ctx.pendingSubagentRetireHints.delete(childId);
    }
  }
}

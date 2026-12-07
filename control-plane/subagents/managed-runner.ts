import { sessionIsRecovering } from "../brain/managed-runtime.ts";
import { StageCoordinator } from "../brain/stage-coordinator.ts";
import { StageCommitUnavailableError, type CommittedStage } from "../brain/stage-store.ts";
import { sleep } from "../gateway/execution-policy.ts";
import { runDetachedSubagentContext } from "./detached-context.ts";
import { buildSubagentSystemPrompt } from "./policy.ts";
import { globalSubagentSemaphore, SubagentAcquireError, type SubagentSemaphore } from "./semaphore.ts";
import {
  deterministicSubagentSessionId,
  type ManagedSubagentConfigMeta,
  type SubagentTaskOutcome,
  type SubagentTerminalStatus,
  type SubagentUnresolvedOperationSummary,
  type ValidatedSubagentTask,
} from "./types.ts";

export {
  closeCallOnlySubagentInvocations,
  collectUnresolvedSubagentSummaries,
  finalizeParentSubagentCalls,
  reconcileSubagentOnTakeover,
  tryFastReconcileSubagentOperations,
} from "./managed-reconcile.ts";

export interface ManagedSubagentHostDriver {
  hasParentSession(parentSessionId: string): boolean;
  runSubagentBatch(
    parentSessionId: string,
    parentToolCallId: string,
    tasks: readonly ValidatedSubagentTask[],
    parentSignal?: AbortSignal,
    onUpdate?: (update: any) => void,
  ): Promise<SubagentTaskOutcome[]>;
}

const activeHostDrivers = new Set<ManagedSubagentHostDriver>();

export function registerManagedSubagentHost(driver: ManagedSubagentHostDriver): () => void {
  activeHostDrivers.add(driver);
  return () => {
    activeHostDrivers.delete(driver);
  };
}

export function findManagedSubagentHost(parentSessionId: string): ManagedSubagentHostDriver | undefined {
  for (const driver of activeHostDrivers) {
    if (driver.hasParentSession(parentSessionId)) return driver;
  }
  return undefined;
}

export interface ManagedHostInternalBridge {
  readonly cwd: string;
  readonly stopped: boolean;
  readonly ownerToken: string | undefined;
  readonly executable: boolean;
  readonly activationId: string | undefined;
  getHostedSession(sessionId: string):
    | {
        readonly session: {
          readonly isStreaming: boolean;
          readonly messages: any[];
          abort(): Promise<void>;
          dispose(): void;
        };
        readonly projection: {
          readonly stages: CommittedStage[];
          readonly history: any[];
          readonly config: Record<string, any>;
          readonly index: number;
        };
        readonly coordinator: StageCoordinator;
        readonly token: string;
        readonly draining?: Promise<void>;
        readonly drainRequested?: boolean;
        readonly recoveringTransport?: Promise<void>;
        readonly activating?: Promise<void>;
        readonly pendingOutcome?: unknown;
        readonly receiptBlocked?: boolean;
        readonly receiptTimer?: ReturnType<typeof setTimeout>;
      }
    | undefined;
  resolveParentCallInstanceId(parentSessionId: string, parentToolCallId: string): Promise<string>;
  createSubagentSession(config: Record<string, any>, childId: string, signal: AbortSignal): Promise<string>;
  admitSubagentPrompt(childId: string, text: string, operationId: string, timestamp: number): Promise<void>;
  finalizeAndRetireSubagent(
    childId: string,
    parentSessionId: string,
    outcomeHint: {
      abortReason?: "canceled" | "timed_out";
      startedAt: number;
      maxTurns: number;
      errorMessage?: string;
    },
  ): Promise<{
    status: SubagentTerminalStatus;
    output: string;
    turnsUsed: number;
    error?: string;
    unresolvedOperations?: SubagentUnresolvedOperationSummary[];
  }>;
  getRecoveringTransport(sessionId: string): Promise<void> | undefined;
  takeSubagentError(childId: string): unknown | undefined;
}

function isSubagentSettledIdle(
  bridge: ManagedHostInternalBridge,
  hosted: NonNullable<ReturnType<ManagedHostInternalBridge["getHostedSession"]>>,
  childId: string,
): boolean {
  return (
    hosted.projection.history.length > 0 &&
    !hosted.session.isStreaming &&
    !hosted.draining &&
    !hosted.drainRequested &&
    !hosted.recoveringTransport &&
    !hosted.activating &&
    !hosted.pendingOutcome &&
    !hosted.receiptBlocked &&
    !hosted.receiptTimer &&
    !sessionIsRecovering(childId) &&
    !bridge.getRecoveringTransport(childId)
  );
}

export async function runManagedHostSubagentBatch(
  bridge: ManagedHostInternalBridge,
  parentSessionId: string,
  parentToolCallId: string,
  tasks: readonly ValidatedSubagentTask[],
  parentSignal?: AbortSignal,
  onUpdate?: (update: any) => void,
  semaphore: SubagentSemaphore = globalSubagentSemaphore,
): Promise<SubagentTaskOutcome[]> {
  const parentCallInstanceId = await bridge.resolveParentCallInstanceId(parentSessionId, parentToolCallId);
  const batchAbort = new AbortController();
  const onParentAbort = () => batchAbort.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    batchAbort.abort(parentSignal.reason);
  } else if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const settled = await Promise.allSettled(
      tasks.map((task) =>
        runSingleManagedSubagent(
          bridge,
          parentSessionId,
          parentCallInstanceId,
          parentToolCallId,
          task,
          batchAbort.signal,
          onUpdate,
          semaphore,
        ).catch((err) => {
          if (!batchAbort.signal.aborted) {
            batchAbort.abort(err);
          }
          throw err;
        }),
      ),
    );
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (rejected) {
      throw rejected.reason;
    }
    return settled.map((item) => (item as PromiseFulfilledResult<SubagentTaskOutcome>).value);
  } finally {
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function runSingleManagedSubagent(
  bridge: ManagedHostInternalBridge,
  parentSessionId: string,
  parentCallInstanceId: string,
  parentToolCallId: string,
  task: ValidatedSubagentTask,
  parentSignal: AbortSignal | undefined,
  onUpdate: ((update: any) => void) | undefined,
  semaphore: SubagentSemaphore,
): Promise<SubagentTaskOutcome> {
  return runDetachedSubagentContext(async () => {
    const startedAt = Date.now();
    const deadlineAt = startedAt + task.timeoutMs;
    const childId = deterministicSubagentSessionId(parentSessionId, parentCallInstanceId, task.index);
    const modelLabel = `${task.model.provider}/${task.model.id}`;
    const nodesList = task.allowedNodes ? [...task.allowedNodes] : [];
    const expectedToken = bridge.ownerToken;

    const assertHostStillCurrent = () => {
      if (bridge.stopped || !bridge.executable || !expectedToken || bridge.ownerToken !== expectedToken) {
        throw new StageCommitUnavailableError(childId, new Error("Brain Host leadership changed during subagent run"));
      }
    };

    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await semaphore.acquire({ deadlineAt, parentSignal });
    } catch (error) {
      if (error instanceof SubagentAcquireError) {
        return {
          index: task.index,
          name: task.name,
          sessionId: childId,
          status: error.reason,
          mode: task.mode,
          nodes: nodesList,
          model: modelLabel,
          thinkingLevel: task.thinkingLevel,
          durationMs: Math.max(0, Date.now() - startedAt),
          turnsUsed: 0,
          output: "",
          error: error.message,
        };
      }
      throw error;
    }

    try {
      const taskAbort = new AbortController();
      let abortReason: "canceled" | "timed_out" | undefined;

      const onParentAbort = () => {
        if (!abortReason) abortReason = "canceled";
        taskAbort.abort(parentSignal?.reason);
      };
      if (parentSignal?.aborted) {
        abortReason = "canceled";
        taskAbort.abort(parentSignal.reason);
      } else if (parentSignal) {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }

      const remainingAfterQueue = deadlineAt - Date.now();
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      if (!taskAbort.signal.aborted && remainingAfterQueue <= 0) {
        abortReason = "timed_out";
        taskAbort.abort(new Error("Subagent deadline exceeded"));
      } else if (!taskAbort.signal.aborted) {
        deadlineTimer = setTimeout(() => {
          if (!abortReason) abortReason = "timed_out";
          taskAbort.abort(new Error("Subagent deadline exceeded"));
        }, Math.max(1, remainingAfterQueue));
      }

      let created = false;
      let runtimeErrorMsg: string | undefined;

      try {
        assertHostStillCurrent();
        if (taskAbort.signal.aborted) {
          return {
            index: task.index,
            name: task.name,
            sessionId: childId,
            status: abortReason ?? "canceled",
            mode: task.mode,
            nodes: nodesList,
            model: modelLabel,
            thinkingLevel: task.thinkingLevel,
            durationMs: Math.max(0, Date.now() - startedAt),
            turnsUsed: 0,
            output: "",
            error: abortReason === "timed_out" ? "Subagent timed out before creation" : "Subagent canceled before creation",
          };
        }

        const parentHosted = bridge.getHostedSession(parentSessionId);
        const cwd = parentHosted?.projection.config?.cwd ?? bridge.cwd;
        const subagentMeta: ManagedSubagentConfigMeta = {
          parentSessionId,
          parentCallInstanceId,
          parentToolCallId,
          index: task.index,
          name: task.name,
          mode: task.mode,
          ...(task.allowedNodes ? { allowedNodes: [...task.allowedNodes] } : {}),
          effectiveTools: [...task.effectiveTools],
          maxTurns: task.maxTurns,
          deadlineAt,
          createdAt: startedAt,
          state: "running",
        };

        const initialConfig = JSON.parse(
          JSON.stringify({
            cwd,
            model: task.model,
            modelRef: { provider: task.model.provider, id: task.model.id },
            thinkingLevel: task.thinkingLevel,
            tools: [...task.effectiveTools],
            systemPrompt: buildSubagentSystemPrompt(task),
            subagent: subagentMeta,
          }),
        );

        await bridge.createSubagentSession(initialConfig, childId, taskAbort.signal);
        created = bridge.getHostedSession(childId) !== undefined || bridge.getRecoveringTransport(childId) !== undefined;

        if (!taskAbort.signal.aborted && created) {
          onUpdate?.({
            content: [{ type: "text", text: `[Subagent ${task.name}] started (${childId})` }],
            details: { sessionId: childId, name: task.name, state: "running" },
          });
          await bridge.admitSubagentPrompt(childId, task.task, `${childId}:task-prompt`, startedAt);
        }

        // Poll/wait for subagent convergence while seamlessly tracking same-term recoverTransport rebuilds
        while (!taskAbort.signal.aborted && created) {
          assertHostStillCurrent();

          const fatalErr = bridge.takeSubagentError(childId);
          if (fatalErr !== undefined) {
            if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT"].includes((fatalErr as any)?.code)) {
              throw fatalErr;
            }
            runtimeErrorMsg = fatalErr instanceof Error ? fatalErr.message : String(fatalErr);
            break;
          }

          const activeRecovery = bridge.getRecoveringTransport(childId) ?? bridge.getHostedSession(childId)?.recoveringTransport;
          if (activeRecovery) {
            await raceWithAbort(activeRecovery.catch(() => {}), taskAbort.signal);
            continue;
          }

          const current = bridge.getHostedSession(childId);
          if (!current) {
            if (bridge.getRecoveringTransport(childId)) {
              continue;
            }
            break;
          }

          if (current.activating) {
            await raceWithAbort(current.activating.catch(() => {}), taskAbort.signal);
            continue;
          }

          const lastMsg = current.projection.history.at(-1);
          if (
            isSubagentSettledIdle(bridge, current, childId) &&
            (lastMsg?.role === "assistant" || lastMsg?.role === "toolResult")
          ) {
            if (lastMsg?.role === "toolResult") {
              await sleep(10, taskAbort.signal);
              const recheck = bridge.getHostedSession(childId);
              if (recheck && isSubagentSettledIdle(bridge, recheck, childId)) {
                break;
              }
              continue;
            }
            break;
          }

          await sleep(15, taskAbort.signal);
        }
      } catch (error) {
        if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT"].includes((error as any)?.code)) {
          if (created || bridge.getHostedSession(childId) || bridge.getRecoveringTransport(childId)) {
            await bridge
              .finalizeAndRetireSubagent(childId, parentSessionId, {
                abortReason: "canceled",
                startedAt,
                maxTurns: task.maxTurns,
                errorMessage: error instanceof Error ? error.message : String(error),
              })
              .catch(() => {});
          }
          throw error;
        }
        runtimeErrorMsg = error instanceof Error ? error.message : String(error);
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
      }

      assertHostStillCurrent();
      if (!created && !bridge.getHostedSession(childId) && !bridge.getRecoveringTransport(childId)) {
        const status: SubagentTerminalStatus =
          abortReason === "canceled" ? "canceled" : abortReason === "timed_out" ? "timed_out" : "failed";
        return {
          index: task.index,
          name: task.name,
          sessionId: childId,
          status,
          mode: task.mode,
          nodes: nodesList,
          model: modelLabel,
          thinkingLevel: task.thinkingLevel,
          durationMs: Math.max(0, Date.now() - startedAt),
          turnsUsed: 0,
          output: "",
          ...(runtimeErrorMsg
            ? { error: runtimeErrorMsg }
            : abortReason
              ? { error: `Subagent ${abortReason}` }
              : {}),
        };
      }

      const retired = await bridge.finalizeAndRetireSubagent(childId, parentSessionId, {
        abortReason,
        startedAt,
        maxTurns: task.maxTurns,
        errorMessage: runtimeErrorMsg,
      });

      return {
        index: task.index,
        name: task.name,
        sessionId: childId,
        status: retired.status,
        mode: task.mode,
        nodes: nodesList,
        model: modelLabel,
        thinkingLevel: task.thinkingLevel,
        durationMs: Math.max(0, Date.now() - startedAt),
        turnsUsed: retired.turnsUsed,
        output: retired.output,
        ...(retired.error ? { error: retired.error } : {}),
        ...(retired.unresolvedOperations?.length ? { unresolvedOperations: retired.unresolvedOperations } : {}),
      };
    } finally {
      releaseSlot();
    }
  });
}

function raceWithAbort(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", finish);
      resolve();
    };
    signal.addEventListener("abort", finish, { once: true });
    void promise.finally(finish);
  });
}

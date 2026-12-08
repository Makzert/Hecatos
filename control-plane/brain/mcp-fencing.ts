import { randomUUID } from "node:crypto";
import { getNode } from "../gateway/nodes-config.ts";
import { notifyCommandSlotSettled, purgeSettledGatewaySession } from "../node-gateway.ts";
import type { HecatosToolResult } from "../runtime/tool-contract.ts";
import {
  NodeOutcomeUnknownError,
  registerSessionExecution,
  registerSessionStageCoordinator,
  unregisterSessionStageCoordinator,
  withDirectGatewayContext,
  withNodeFenceToken,
  withToolStageContext,
} from "./managed-runtime.ts";
import {
  isMcpExecSessionInFlight,
  isMcpInternalSessionId,
  listUnresolvedMcpOperations,
  markMcpExecSessionInFlight,
  MCP_CTRL_COMPACTION_CAPABILITY,
  MCP_CTRL_SESSION_PREFIX,
  MCP_EXEC_SESSION_PREFIX,
  mcpNodeFromSessionId,
  OperatorInputError,
  reconcileMcpExecSession,
  reconcileMcpOperationByOperator,
  unmarkMcpExecSessionInFlight,
  withMcpNodeLock,
  type McpFencingHost,
  type OperatorMcpReconcileRequest,
  type OperatorMcpReconcileResult,
  type ReconcileMcpResult,
  type UnresolvedMcpEntry,
  type UnresolvedObservedStatus,
} from "./mcp-reconcile.ts";
import { StageCoordinator, StageHeadConflictError } from "./stage-coordinator.ts";
import { StageConflictError } from "./stage-store.ts";

export {
  isMcpExecSessionInFlight,
  isMcpInternalSessionId,
  listUnresolvedMcpOperations,
  MCP_CTRL_COMPACTION_CAPABILITY,
  MCP_CTRL_SESSION_PREFIX,
  MCP_EXEC_SESSION_PREFIX,
  mcpNodeFromSessionId,
  OperatorInputError,
  reconcileMcpExecSession,
  reconcileMcpOperationByOperator,
  withMcpNodeLock,
  type McpFencingHost,
  type OperatorMcpReconcileRequest,
  type OperatorMcpReconcileResult,
  type ReconcileMcpResult,
  type UnresolvedMcpEntry,
  type UnresolvedObservedStatus,
};

function isMcpControlToolCall(toolName: string, rawArgs: Record<string, unknown>): boolean {
  if (toolName !== "node_bg") return false;
  const action = typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
  return action === "kill" || action === "cancel" || action === "write";
}

/**
 * Returns the mutated target node name for an MCP tools/call request, or undefined
 * if the call is purely read-only and does not need a Raft commandSlotIndex fence.
 */
export function resolveMcpMutationTargetNode(toolName: string, rawArgs: Record<string, unknown>): string | undefined {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  switch (toolName) {
    case "node_transfer":
      return str(rawArgs.targetNode);
    case "node_exec":
    case "node_write":
    case "node_edit":
    case "node_upload":
    case "node_update":
      return str(rawArgs.node);
    case "node_fs": {
      const action = str(rawArgs.action);
      if (action && ["rm", "mv", "cp"].includes(action)) return str(rawArgs.node);
      return undefined;
    }
    case "node_bg": {
      const action = str(rawArgs.action);
      if (action && ["start", "write", "kill", "cancel"].includes(action)) return str(rawArgs.node);
      return undefined;
    }
    case "node_session": {
      const action = str(rawArgs.action);
      if (action && ["start", "close"].includes(action)) return str(rawArgs.node);
      return undefined;
    }
    default:
      return undefined;
  }
}

export interface McpToolCallWrapperArgs {
  toolName: string;
  toolCallId: string;
  rawArgs: Record<string, unknown>;
  allowLocalResources: boolean;
  signal?: AbortSignal;
  lockSignal?: AbortSignal;
  execute: (overrideSessionId?: string) => Promise<HecatosToolResult>;
}

export type McpToolCallWrapper = (args: McpToolCallWrapperArgs) => Promise<HecatosToolResult>;

/**
 * Wraps cluster `/mcp` mutating `tools/call` requests in a bounded per-node Raft
 * session (`runtime:mcp-exec:<node>`) with `explicitWaitMode: true` and
 * `bypassRaftFencing: false`, ensuring `/mcp` shares the exact same Raft
 * `commandSlotIndex` fence as managed chat sessions and subagents.
 */
export function createClusterMcpFencer(host: McpFencingHost): { wrapToolCall: McpToolCallWrapper } {
  const wrapToolCall: McpToolCallWrapper = async ({
    toolName,
    toolCallId,
    rawArgs,
    allowLocalResources,
    signal,
    lockSignal,
    execute,
  }) => {
    const targetNode = resolveMcpMutationTargetNode(toolName, rawArgs);
    if (!targetNode) {
      host.runtime.assertExecution();
      return withNodeFenceToken(host.runtime.fenceToken, () =>
        withDirectGatewayContext(
          { allowLocalResources, explicitWaitMode: true, bypassRaftFencing: true },
          () => execute(),
        ),
      );
    }

    // M-2 & R1 P2-4: validate targetNode (and sourceNode for node_transfer) BEFORE
    // creating any Raft session or committing stages, preventing Raft log amplification!
    if (!getNode(targetNode)) {
      throw new Error(`Unknown node "${targetNode}"`);
    }
    if (toolName === "node_transfer") {
      const sourceNode = typeof rawArgs.sourceNode === "string" ? rawArgs.sourceNode.trim() : "";
      if (!sourceNode || !getNode(sourceNode)) {
        throw new Error(`Unknown source node "${sourceNode}"`);
      }
    }

    // Gate runtime:mcp-ctrl:<node> on cluster capability mcp-ctrl-compaction-v1 so
    // mixed-version rolling upgrades against older brain-service replicas never leak FSM memory.
    const supportsCtrlCompaction = Boolean(
      host.runtime.leadership?.capabilities?.includes(MCP_CTRL_COMPACTION_CAPABILITY),
    );
    const isCtrlOp = supportsCtrlCompaction && isMcpControlToolCall(toolName, rawArgs);
    const mcpSessionId = `${isCtrlOp ? MCP_CTRL_SESSION_PREFIX : MCP_EXEC_SESSION_PREFIX}${targetNode}`;
    const mcpSessionKind = isCtrlOp ? "mcp_ctrl" : "mcp_exec";
    return withMcpNodeLock(mcpSessionId, async () => {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("MCP request aborted");
      }
      host.runtime.assertExecution();
      const token = host.runtime.ownerToken;
      if (!token) {
        throw new Error("Brain leader activation is unavailable");
      }
      const store = host.options.store;
      markMcpExecSessionInFlight(mcpSessionId);
      try {
        // Reconcile any leftover open invocations before starting a new fenced call.
        // Fail fast if any prior operation on this node is still running or unresolved.
        const rec = await reconcileMcpExecSession(mcpSessionId, store, token, {
          assertReady: host.runtime.assertExecution,
          activationId: host.runtime.activationId,
        });
        if (signal?.aborted) {
          throw signal.reason ?? new Error("MCP request aborted");
        }
        if (rec.unresolved > 0) {
          host.markMcpSessionUnresolved?.(mcpSessionId);
          const first = rec.unresolvedEntries[0];
          const detail = first
            ? ` [callInstanceId=${first.callInstanceId}, status=${first.observedStatus}${first.commandId ? `, commandId=${first.commandId}` : ""}]`
            : "";
          throw new Error(
            `previous MCP operation on "${targetNode}" is still running or unresolved (${rec.unresolved} open)${detail}; resolve via POST /mcp/reconcile or wait for completion`,
          );
        }
        host.clearUnresolvedMcpSession?.(mcpSessionId);

        const ensureCoordinatorAndCommitToolCall = async (callStageId: string): Promise<StageCoordinator> => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await store.createSession(mcpSessionId, { kind: mcpSessionKind, node: targetNode }, token);
            } catch {
              // Session already exists; continue to readHistory.
            }
            const history = await store.readHistory(mcpSessionId, "main");
            host.runtime.assertExecution();
            const coord = new StageCoordinator(store, token);
            coord.observeCommittedHead(mcpSessionId, "main", history.head);
            try {
              await coord.commit(
                mcpSessionId,
                "main",
                "tool_call",
                { toolCallId, toolName, input: rawArgs },
                undefined,
                callStageId,
              );
              return coord;
            } catch (err) {
              // Retry once if background compaction raced and removed the idle session right before tool_call.
              if (attempt === 0 && (err instanceof StageHeadConflictError || err instanceof StageConflictError)) {
                continue;
              }
              throw err;
            }
          }
          throw new Error(`failed to initialize MCP Raft fence for "${targetNode}"`);
        };

        const callStageId = randomUUID();
        const coordinator = await ensureCoordinatorAndCommitToolCall(callStageId);

        let unknownErr: NodeOutcomeUnknownError | undefined;
        const execBinding = {
          assertReady: host.runtime.assertExecution,
          assertDispatchReady: host.runtime.assertBackendReady,
          capabilities: () => host.runtime.leadership?.capabilities,
          recovering: false,
          activationId: host.runtime.activationId,
          fenceToken: host.runtime.fenceToken,
          allowLocalResources,
          onOutcomeUnknown: (err: NodeOutcomeUnknownError) => {
            unknownErr = err;
          },
        };
        const unregisterExec = registerSessionExecution(mcpSessionId, execBinding);
        registerSessionStageCoordinator(mcpSessionId, coordinator);

        let resultCommitted = false;
        let executeCompleted = false;
        try {
          const result = await withNodeFenceToken(host.runtime.fenceToken, () =>
            withDirectGatewayContext(
              { allowLocalResources, explicitWaitMode: true, bypassRaftFencing: false },
              () => withToolStageContext(mcpSessionId, toolCallId, () => execute(mcpSessionId), callStageId),
            ),
          );
          executeCompleted = true;

          await coordinator.commit(
            mcpSessionId,
            "main",
            "tool_result",
            {
              toolCallId,
              callInstanceId: callStageId,
              toolName,
              isError: result.isError === true,
              details: { mcpFenced: true },
            },
            undefined,
            randomUUID(),
          );
          resultCommitted = true;
          notifyCommandSlotSettled(callStageId);
          purgeSettledGatewaySession(mcpSessionId);
          return result;
        } catch (err) {
          if (!resultCommitted) {
            if (executeCompleted || unknownErr || err instanceof NodeOutcomeUnknownError) {
              // Never fabricate dispatchState="not_dispatched" once execute() ran or outcome is unknown.
              const after = await reconcileMcpExecSession(mcpSessionId, store, token, {
                assertReady: host.runtime.assertExecution,
                activationId: host.runtime.activationId,
              }).catch(() => ({ reconciled: 0, unresolved: 1, unresolvedEntries: [] }));
              if (after.unresolved > 0) {
                host.markMcpSessionUnresolved?.(mcpSessionId);
              }
            } else {
              try {
                await coordinator.commit(
                  mcpSessionId,
                  "main",
                  "tool_result",
                  {
                    toolCallId,
                    callInstanceId: callStageId,
                    toolName,
                    isError: true,
                    details: { decision: "cancel", dispatchState: "not_dispatched", mcpFenced: true },
                  },
                  undefined,
                  randomUUID(),
                );
                notifyCommandSlotSettled(callStageId);
                purgeSettledGatewaySession(mcpSessionId);
              } catch {
                // If a node_request was already committed before throwing, delegate to slot reconciler.
                const after = await reconcileMcpExecSession(mcpSessionId, store, token, {
                  assertReady: host.runtime.assertExecution,
                  activationId: host.runtime.activationId,
                }).catch(() => ({ reconciled: 0, unresolved: 1, unresolvedEntries: [] }));
                if (after.unresolved > 0) {
                  host.markMcpSessionUnresolved?.(mcpSessionId);
                }
              }
            }
          }
          throw err;
        } finally {
          notifyCommandSlotSettled(callStageId);
          unregisterSessionStageCoordinator(mcpSessionId, coordinator);
          unregisterExec();
        }
      } finally {
        unmarkMcpExecSessionInFlight(mcpSessionId);
      }
    }, lockSignal ?? signal);
  };

  return { wrapToolCall };
}

import { StringEnum } from "@earendil-works/pi-ai";
import { allowsLocalResources, assertManagedExecution, assertNodeOutcomeKnown, isDirectGatewayExecution, isProductionManagedExecution, managedNativeCallId, sessionIsRecovering, withToolStageContext } from "../../brain/managed-runtime.ts";
import { assertRecoveryActionAllowed, getRecoveryOperation, RecoveryValidationError } from "../../brain/recovery-actions.ts";
import { Type } from "typebox";
import type { HecatosToolDefinition, HecatosToolRegistry } from "../../runtime/tool-contract.ts";
import { executeRecovery, recoveryParameter } from "../recovery.ts";
import { withNodeResultContext } from "../result-envelope.ts";
import { toolErrorResult, toolResult } from "../tool-result.ts";
import { withNodeRequestSignal } from "../node-client.ts";
import type { GatewayServices } from "../runtime.ts";
import { createExecutionTools } from "./execution.ts";
import { createFileTools } from "./files.ts";
import { createMediaTools } from "./media.ts";
import { createOperationsTools } from "./operations.ts";
import { createTransferTools } from "./transfer.ts";
import { createSessionWaitTool, type SessionEventWaitSource } from "./session.ts";
import { gatewayToolModelView } from "./model-view.ts";

export const LOCAL_RESOURCE_TOOL_NAMES = new Set(["node_upload", "node_download", "node_update"]);
export const UNBUDGETED_RESULT_TOOL_NAMES = new Set([
  "node_transfer",
  "node_upload",
  "node_download",
  "node_update",
  "node_image",
  "node_video",
  "node_image_model",
  "node_video_model",
]);

export function buildRawGatewayTools(
  services: GatewayServices,
  waitSource?: SessionEventWaitSource,
): HecatosToolDefinition[] {
  const execution = createExecutionTools(services.execution);
  const files = createFileTools(services.commands);
  const media = createMediaTools(services.commands, services.media);
  const transfer = createTransferTools(services.commands);
  const operations = createOperationsTools(services.commands, services.watchers);
  // Preserve the established tool registration order.
  return [
    execution.node_exec,
    files.node_read,
    media.node_image,
    media.node_video,
    media.node_image_model,
    media.node_video_model,
    files.node_write,
    files.node_edit,
    execution.node_session,
    execution.node_bg,
    files.node_fs,
    transfer.node_upload,
    transfer.node_download,
    transfer.node_transfer,
    files.node_list,
    operations.node_update,
    operations.node_status,
    createSessionWaitTool(waitSource),
  ];
}

export function buildGatewayTools(
  services: GatewayServices,
  waitSource?: SessionEventWaitSource,
): HecatosToolDefinition[] {
  const rawTools = buildRawGatewayTools(services, waitSource);
  const rawToolsByName = new Map(rawTools.map((tool) => [tool.name, tool]));

  const wrappedTools: HecatosToolDefinition[] = rawTools.map((registered) => {
    const recoverable = !["node_status", "session_wait"].includes(registered.name);
    return {
      ...registered,
      modelView: (scope) => gatewayToolModelView(registered, scope),
      ...(recoverable ? { parameters: Type.Union([registered.parameters, recoveryParameter]) } : {}),
      execute(toolCallId, params, signal, onUpdate, ctx) {
        const sessionId = String(ctx.sessionId ?? "");
        return withToolStageContext(sessionId, toolCallId, () => withNodeRequestSignal(signal, () => withNodeResultContext(async () => {
          try {
            if ((params as any)?.recovery) {
              if (!recoverable) throw new Error("use this tool's observation parameters instead of a recovery action");
              assertRecoveryActionAllowed("control", (params as any).recovery.operationRef);
              const result = await executeRecovery(registered.name, params, (original) =>
                withToolStageContext(sessionId, original.toolCallId,
                  () => registered.execute(managedNativeCallId(original.toolCallId), original.input as any, signal, onUpdate, ctx), original.callInstanceId), { commands: services.commands, ctx, onUpdate, watchers: services.watchers });
              assertNodeOutcomeKnown();
              return result;
            }
            const action = (params as any)?.action;
            const observing = ["node_status", "node_read", "node_list", "session_wait"].includes(registered.name)
              || registered.name === "node_fs" && action === "stat"
              || registered.name === "node_bg" && ["status", "list", "read"].includes(action)
              || registered.name === "node_session" && ["state", "list"].includes(action);
            assertRecoveryActionAllowed(observing ? "observe" : "execute");
            if (!allowsLocalResources() && (isDirectGatewayExecution() || isProductionManagedExecution() || process.env.HECATOS_MANAGED_BRAIN === "1") && LOCAL_RESOURCE_TOOL_NAMES.has(registered.name)) {
              return toolResult("Local host resources (node_upload/node_download/node_update) are not enabled on this host. Use node_transfer between Nodes or enable allowLocalResources.", { errorCode: "managed_local_resource_unsupported" }, true);
            }
            const result = await registered.execute(managedNativeCallId(toolCallId), params, signal, onUpdate, ctx);
            assertNodeOutcomeKnown();
            return result;
          } catch (error) {
            assertNodeOutcomeKnown();
            // Stage/leadership failures must remain infrastructure barriers.
            if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes((error as any)?.code)) throw error;
            return toolErrorResult(error);
          }
        }, !UNBUDGETED_RESULT_TOOL_NAMES.has(registered.name))));
      },
    };
  });

  const nodeRecoverTool: HecatosToolDefinition = {
    name: "node_recover",
    label: "Node Recover",
    description: "Resolve a pending recovery operation during takeover.",
    parameters: Type.Object(
      {
        operationRef: Type.String({ minLength: 1, description: "Pending recovery operationRef" }),
        action: StringEnum(["retry", "adopt", "cancel"] as const, { description: "Recovery decision" }),
      },
      { additionalProperties: false },
    ),
    modelView: (scope) => gatewayToolModelView(nodeRecoverTool, scope),
    execute(toolCallId, params: any, signal, onUpdate, ctx) {
      const sessionId = String(ctx.sessionId ?? "");
      return withToolStageContext(sessionId, toolCallId, () => withNodeRequestSignal(signal, async () => {
        try {
          if (!sessionIsRecovering(sessionId)) {
            return toolErrorResult(new Error("node_recover is only valid when the session is recovering an unverified operation"));
          }
          const operationRef = typeof params?.operationRef === "string" ? params.operationRef : "";
          const action = params?.action;
          assertRecoveryActionAllowed("control", operationRef);
          const op = await getRecoveryOperation(operationRef);
          if (op.toolName === "node_recover" && action === "retry") {
            return toolErrorResult(new Error("cannot retry a node_recover call; use action=cancel instead"));
          }
          const rawTool = op.toolName ? rawToolsByName.get(op.toolName) : undefined;
          const result = await withNodeResultContext(
            () =>
              executeRecovery(
                op.toolName ?? "",
                { recovery: { operationRef, action } },
                rawTool
                  ? (original) =>
                      withToolStageContext(
                        sessionId,
                        original.toolCallId,
                        () => rawTool.execute(managedNativeCallId(original.toolCallId), original.input as any, signal, onUpdate, ctx),
                        original.callInstanceId,
                      )
                  : undefined,
                { commands: services.commands, ctx, onUpdate, watchers: services.watchers },
              ),
            !UNBUDGETED_RESULT_TOOL_NAMES.has(op.toolName ?? ""),
          );
          assertNodeOutcomeKnown();
          return result;
        } catch (error) {
          assertNodeOutcomeKnown();
          if (error instanceof RecoveryValidationError) {
            assertManagedExecution();
            return toolErrorResult(error);
          }
          if (["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes((error as any)?.code)) throw error;
          return toolErrorResult(error);
        }
      }));
    },
  };

  wrappedTools.push(nodeRecoverTool);
  return wrappedTools;
}

export function registerHecatosGatewayTools(registry: HecatosToolRegistry, services: GatewayServices, waitSource?: SessionEventWaitSource) {
  for (const tool of buildGatewayTools(services, waitSource)) {
    registry.register(tool);
  }
}

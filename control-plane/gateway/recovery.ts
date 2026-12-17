import { toolInvocations } from "../brain/tool-invocations.ts";
import { Type } from "typebox";
import { stringEnum } from "../runtime/tool-contract.ts";
import { confirmRecoveryDecision, completeRecoveryOperation, completeRecoveryStep, getRecoveryObservation, getRecoveryOperation, recordRecoveryObservation, type RecoveryOperation } from "../brain/recovery-actions.ts";
import type { CommandLanes } from "./command-lanes.ts";
import { observeTransferStep, resumeTransferPlan, verifyTransferPlan } from "./transfer-recovery.ts";
import type { createWatchers } from "./watchers/index.ts";
import { currentToolStageContext } from "../brain/managed-runtime.ts";
import { callAgentStatus, callNode, callNodeSerialized, NodeHttpError, type NodeConfig } from "./node-client.ts";
import { getNode } from "./nodes-config.ts";
import { MODEL_RESULT_BYTES, modelResultBytes, resultMetadata } from "./result-envelope.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { withNodeVerification } from "./node-verification.ts";
import { forgetBgInputState, rememberBgInputRecovery } from "./bg-resources.ts";

export const recoveryParameter = Type.Object({
  recovery: Type.Object({ operationRef: Type.String({ minLength: 1 }), action: stringEnum(["retry", "adopt", "cancel"] as const) }, { additionalProperties: false }),
}, { additionalProperties: false });

const terminal = new Set(["succeeded", "failed", "done", "error", "canceled", "timed_out", "killed"]);
const failureTerminal = new Set(["failed", "error", "canceled", "timed_out", "killed"]);
const recoveryControlPaths = new Set(["/job/cancel", "/command/reconcile", "/transfer/upload/abort", "/transfer/download/close"]);
const compositeTools = new Set(["node_upload", "node_download", "node_transfer", "node_update", "node_image", "node_video", "node_image_model", "node_video_model"]);
const compositeMutationPaths = new Set(["/transfer/upload/start", "/transfer/upload/commit", "/update"]);
const retryPaths = new Set(["/exec", "/session/exec", "/write", "/edit", "/fs/rm", "/fs/mv", "/fs/cp", "/session/create", "/session/close", "/bg/start"]);
const readOnlyTools = new Set(["node_read", "node_list", "node_image", "node_video", "node_image_model", "node_video_model"]);
const readResourcePaths = new Set(["/read", "/list", "/fs/stat", "/health", "/transfer/download/start", "/transfer/download/chunk", "/transfer/download/close", "/media/ticket"]);

function compactObservation(value: any, node: string): any {
  if (!value || typeof value !== "object") return value;
  let out = value;
  if (value.native) out = { ...out, native: compactObservation(value.native, node) };
  if (modelResultBytes(out) <= MODEL_RESULT_BYTES) return out;
  if (!value.resultRef?.id) throw new Error("oversized Node observation has no persistent detail reference; update the Node before accepting it");
  const metadata = resultMetadata(value, node);
  for (const key of ["journalEpoch", "streamId", "commandSeq", "requestHash", "operationClass", "effectiveClass", "found", "targetsVerified", "planAvailable", "uploadId", "downloadId", "workerSessionId", "workerTurnId", "responseStatus", "responseRequestId", "provider", "cwd", "model", "permissionMode"]) if (value[key] !== undefined) metadata[key] = value[key];
  if (value.pendingRequest?.requestId) metadata.pendingRequest = {requestId:value.pendingRequest.requestId};
  if (value.retry && typeof value.retry === "object") metadata.retry = value.retry;
  return metadata;
}

function configFor(operation: RecoveryOperation): NodeConfig {
  const cfg = getNode(operation.node);
  if (!cfg) throw new Error(`original Node "${operation.node}" is not configured`);
  if (cfg.url.replace(/\/$/, "") !== operation.targetUrl.replace(/\/$/, "")) throw new Error("original operation Node URL differs from the configured Node; reconcile deployment before recovery");
  return cfg;
}

export async function observeOperation(operationRef: string) {
  const op = await getRecoveryOperation(operationRef);
  return withNodeVerification({ kind: "operation", ref: operationRef, nodeName: op.pathname.startsWith("/transfer/") ? undefined : op.node }, () => observeOriginalOperation(op));
}

async function observeOriginalOperation(op: RecoveryOperation) {
  const operationRef = op.operationRef;
  if (op.kind === "tool_call") {
    const observation = { status: "not_dispatched", toolCallId: op.toolCallId };
    await recordRecoveryObservation(operationRef, observation);
    return toolResult(JSON.stringify({ operationRef, ...observation }), { operationRef, ...observation });
  }
  const cfg = configFor(op);
  const health = await callAgentStatus(cfg);
  let command: any;
  let head: any;
  try {
    if (readOnlyTools.has(op.toolName ?? "") && !op.pathname.startsWith("/transfer/")) {
      if (typeof op.body.path !== "string") throw new Error("this read resource has no confirmed source path");
      const source = await callNode(cfg, "/fs/stat", { path: op.body.path, hash: true });
      command = { status: source.exists ? "source_available" : "not_found", source };
    } else if (op.pathname.startsWith("/transfer/")) {
      command = await observeTransferStep(op, cfg);
    } else if (op.pathname === "/update") {
      const lane = health.mutationLane;
      const updateQueued = typeof lane?.updateQueued === "boolean" ? lane.updateQueued : Number(lane?.queueDepth ?? 0) > 0;
      const updateInFlight = Boolean(lane?.draining) || lane?.holder?.kind === "update" || updateQueued;
      let previousInstanceId: string | undefined;
      let previousBinarySha256: string | undefined;
      const stageCtx = currentToolStageContext();
      if (stageCtx) {
        const stages = await stageCtx.coordinator.readStages(op.sessionId, "main");
        for (const { stage } of stages) {
          const p = stage.payload as any;
          if (
            stage.kind === "context_change" &&
            p?.action === "update_target" &&
            (op.callInstanceId ? p.callInstanceId === op.callInstanceId : p.toolCallId === op.toolCallId)
          ) {
            if (typeof p?.previousInstanceId === "string" && p.previousInstanceId.length > 0) {
              previousInstanceId = p.previousInstanceId;
            }
            if (typeof p?.previousBinarySha256 === "string" && p.previousBinarySha256.length > 0) {
              previousBinarySha256 = p.previousBinarySha256;
            }
          }
        }
      }
      const shaMatched = typeof op.body.sha256 === "string" && op.body.sha256.length > 0 && health.binarySha256 === op.body.sha256;
      const hasLiveInstanceId = typeof health.instanceId === "string" && health.instanceId.length > 0;
      const instanceRestarted = previousInstanceId
        ? hasLiveInstanceId && health.instanceId !== previousInstanceId
        : hasLiveInstanceId && (previousBinarySha256 ? health.binarySha256 !== previousBinarySha256 : true);
      command = {
        status: updateInFlight ? "running" : shaMatched && instanceRestarted ? "succeeded" : "failed",
        binarySha256: health.binarySha256,
        expectedSha256: op.body.sha256,
        version: health.version,
        instanceId: health.instanceId,
        ...(previousInstanceId ? { previousInstanceId } : {}),
        ...(lane?.draining ? { draining: lane.draining } : {}),
      };
    } else if (op.pathname === "/bg/write" || op.pathname === "/bg/read") {
      command = await callNodeSerialized(cfg, "/bg/read", JSON.stringify({ bgId: op.body.bgId }), 5_000, { confirmedRecovery: true, operationRef: op.operationRef });
    } else if (op.pathname === "/job/cancel") {
      command = await callNode(cfg, "/job/status", { jobId: op.body.jobId, commandId: op.body.commandId });
    } else if (typeof op.body.commandId === "string") {
      command = await callNode(cfg, "/command/status", { commandId: op.body.commandId, streamId: op.body.streamId, commandSeq: op.body.commandSeq });
    } else {
      throw new Error("this composite step has no native recoverable operation identity; use its type-specific observation");
    }
  } catch (error) {
    if (!(error instanceof NodeHttpError) || ![404, 410].includes(error.status)) throw error;
    command = { status: error.status === 410 ? "history_expired" : "not_found", found: false, errorCode: error.body?.errorCode };
  }
  if (typeof op.body.streamId === "string") head = await callNode(cfg, "/command/head", { streamId: op.body.streamId });
  command = compactObservation(command, cfg.name);
  head = head ? compactObservation(head, cfg.name) : undefined;
  const epochMatches =
    op.pathname === "/update" && !op.journalEpoch
      ? true
      : !!op.journalEpoch &&
        health.journalEpoch === op.journalEpoch &&
        [command.journalEpoch, head?.journalEpoch].every((epoch) => epoch === undefined || epoch === op.journalEpoch);
  const observation = { status: command.status, journalEpoch: health.journalEpoch, expectedJournalEpoch: op.journalEpoch,
    epochMatches, capabilities: health.capabilities, command, ...(head ? { head } : {}) };
  await recordRecoveryObservation(operationRef, observation);
  const metadata = resultMetadata(command, cfg.name);
  return toolResult(JSON.stringify({ operationRef, ...observation }), { operationRef, node: cfg.name, ...metadata });
}

function observedPayload(command: any): any {
  if (typeof command?.result === "string") {
    try { return { ...JSON.parse(command.result), ...resultMetadata(command) }; }
    catch { throw new Error("the recorded Node result is not valid JSON; persistent details are required"); }
  }
  if (command?.result && typeof command.result === "object") return { ...command.result, ...resultMetadata(command) };
  return command;
}

async function resolveCompositeAdopt(
  toolName: string,
  operation: RecoveryOperation,
  commandStatus: string,
  options?: { planVerified?: boolean },
): Promise<{ allowed: boolean; forceError?: boolean; messageOverride?: string }> {
  if (!["node_upload", "node_update", "node_transfer"].includes(toolName)) return { allowed: false };
  const ctx = currentToolStageContext();
  if (!ctx) return { allowed: false };
  const stages = await ctx.coordinator.readStages(operation.sessionId, "main");
  const completedSteps = new Set(
    stages
      .filter(({ stage }) => {
        if (stage.kind !== "context_change" || (stage.payload as any)?.action !== "recovery_step") return false;
        const obsStatus = String((stage.payload as any)?.observation?.command?.status ?? (stage.payload as any)?.observation?.status ?? "");
        return terminal.has(obsStatus) || obsStatus === "closed_or_expired";
      })
      .map(({ stage }) => String((stage.payload as any).operationRef ?? "")),
  );
  const call = toolInvocations(stages).find(
    (c) => c.id === operation.callInstanceId || c.requests.some((r) => r.stage.stageId === operation.operationRef),
  );
  const allRequestIds = new Set((call?.requests ?? []).map(({ stage }) => stage.stageId));
  const hasConfirmedCancelDecision = stages.some(({ stage }) => {
    if (stage.kind !== "context_change" || (stage.payload as any)?.action !== "recovery_decision") return false;
    const p = stage.payload as any;
    return p?.decision === "cancel" && typeof p?.operationRef === "string" && allRequestIds.has(p.operationRef);
  });
  const allowedMutatingPaths =
    toolName === "node_update"
      ? new Set([...compositeMutationPaths, "/command/reconcile"])
      : compositeMutationPaths;
  const mutating = (call?.requests ?? []).filter(({ stage }) =>
    allowedMutatingPaths.has(String((stage.payload as any)?.pathname ?? "")),
  );
  const lastMutating = mutating.at(-1);
  if (!lastMutating) return { allowed: false };
  const parseCmdId = (stage: { payload: unknown }): string | undefined => {
    try {
      const parsed = JSON.parse(String((stage.payload as any)?.serializedBody ?? "{}"));
      return typeof parsed?.commandId === "string" ? parsed.commandId : undefined;
    } catch {
      return undefined;
    }
  };
  const currentCmdId = typeof operation.body?.commandId === "string" ? operation.body.commandId : undefined;
  const lastCmdId = parseCmdId(lastMutating.stage);
  const isLatestMutating =
    lastMutating.stage.stageId === operation.operationRef ||
    Boolean(currentCmdId && lastCmdId && currentCmdId === lastCmdId);
  if (!isLatestMutating) return { allowed: false };

  const partialTransferCanceled =
    toolName === "node_transfer" &&
    commandStatus === "succeeded" &&
    options?.planVerified === false &&
    hasConfirmedCancelDecision;
  const isErrorTermination = failureTerminal.has(commandStatus) || partialTransferCanceled;

  for (const prev of mutating) {
    if (prev.stage.stageId === operation.operationRef) continue;
    const prevCmdId = parseCmdId(prev.stage);
    if (prevCmdId && currentCmdId && prevCmdId === currentCmdId) continue;
    const prevPathname = String((prev.stage.payload as any)?.pathname ?? "");
    if (toolName === "node_update" && prevPathname === "/command/reconcile") {
      continue;
    }
    if (
      toolName === "node_update" &&
      operation.pathname === "/update" &&
      prevPathname.startsWith("/transfer/upload/")
    ) {
      continue;
    }
    const prevNode = String((prev.stage.payload as any)?.node ?? "");
    if (isErrorTermination && prevNode !== "" && prevNode === operation.node) {
      continue;
    }
    if (!completedSteps.has(prev.stage.stageId)) return { allowed: false };
  }
  if (toolName === "node_upload") {
    if (commandStatus === "succeeded" && operation.pathname === "/transfer/upload/commit") return { allowed: true };
    if (failureTerminal.has(commandStatus) && (operation.pathname === "/transfer/upload/start" || operation.pathname === "/transfer/upload/commit")) {
      return { allowed: true, forceError: true };
    }
    return { allowed: false };
  }
  if (toolName === "node_update") {
    if (commandStatus === "succeeded" && operation.pathname === "/update") return { allowed: true };
    if (commandStatus === "succeeded" && operation.pathname === "/transfer/upload/commit") {
      return {
        allowed: true,
        forceError: true,
        messageOverride: "Update binary upload completed prior to interruption, but /update was never dispatched; node remains on its previous binary.",
      };
    }
    if (operation.pathname === "/command/reconcile" && terminal.has(commandStatus)) {
      return {
        allowed: true,
        forceError: true,
        messageOverride: "Stale upload reconciliation completed prior to interruption, but /update was never dispatched; node remains on its previous binary.",
      };
    }
    if (
      failureTerminal.has(commandStatus) &&
      (operation.pathname === "/transfer/upload/start" || operation.pathname === "/transfer/upload/commit" || operation.pathname === "/update")
    ) {
      return { allowed: true, forceError: true };
    }
    return { allowed: false };
  }
  if (failureTerminal.has(commandStatus)) {
    return { allowed: true, forceError: true };
  }
  if (partialTransferCanceled) {
    return {
      allowed: true,
      forceError: true,
      messageOverride: "Transfer canceled after partial progress; remaining planned files were not transferred.",
    };
  }
  return { allowed: false };
}

export async function executeRecovery(toolName: string, params: any, executeNotDispatched?: (operation: RecoveryOperation) => Promise<any>, services?: { commands: CommandLanes; ctx: any; onUpdate?: (value: any) => void; watchers?: ReturnType<typeof createWatchers> }) {
  if (!params || Object.keys(params).some((key) => key !== "recovery") || !params.recovery || Object.keys(params.recovery).some((key) => !["operationRef", "action"].includes(key))) {
    throw new Error("recovery parameters cannot be combined with a new operation or replacement request body");
  }
  const { operationRef, action } = params.recovery;
  if (typeof operationRef !== "string" || !["retry", "adopt", "cancel"].includes(action)) throw new Error("invalid recovery action");
  const operation = await getRecoveryOperation(operationRef);
  if (operation.toolName && operation.toolName !== toolName) throw new Error(`operation belongs to ${operation.toolName}, not ${toolName}`);
  if ((operation as RecoveryOperation & { kind?: string }).kind === "tool_call") {
    if (action === "cancel") {
      await confirmRecoveryDecision(operationRef, action);
      // This is an accepted local decision, not a fabricated Node terminal ACK.
      const result = toolResult("Original tool call skipped before dispatch; no Node request was sent.",
        { operationRef, toolCallId: operation.toolCallId, decision: "cancel", dispatchState: "not_dispatched" });
      await completeRecoveryOperation(operationRef, result);
      return result;
    }
    if (action !== "retry" || !executeNotDispatched) throw new Error("a not-dispatched tool call supports first execution or cancellation before dispatch");
    const confirmed = await confirmRecoveryDecision(operationRef, action);
    const result = await executeNotDispatched(confirmed);
    await completeRecoveryOperation(operationRef, result);
    return result;
  }
  const cfg = configFor(operation);
  const observation: any = await getRecoveryObservation(operationRef);
  if (readOnlyTools.has(toolName) && action === "retry") {
    if (!observation || !executeNotDispatched) throw new Error("observe the original read before requesting a new observation");
    const context = currentToolStageContext();
    if (!context) throw new Error("read recovery requires a managed context");
    const stages = await context.coordinator.readStages(operation.sessionId, "main");
    const requests = toolInvocations(stages).find(call => call.id === operation.callInstanceId)?.requests ?? [];
    if (requests.some(({ stage }) => !readResourcePaths.has(String((stage.payload as any).pathname)))) throw new Error("this original tool contains business mutations and cannot be reobserved as a read");
    if (observation.command?.resultRef?.id && ["ready", "available"].includes(observation.command.resultState)) throw new Error("the original persistent snapshot is available; adopt/read that reference before requesting a new observation");
    await confirmRecoveryDecision(operationRef, action);
    const result = await executeNotDispatched(operation);
    const actual = { ...result, details: { ...result.details, reobserved: true, originalOperationRef: operationRef } };
    await completeRecoveryOperation(operationRef, actual);
    return actual;
  }
  if (!observation || observation.epochMatches !== true) throw new Error("recovery needs a confirmed observation in the original Node journal epoch");
  const command = observation.command;
  if (operation.pathname === "/bg/write") {
    if (action === "cancel") {
      await confirmRecoveryDecision(operationRef, action);
      const result = await callNodeSerialized(cfg, "/job/cancel", JSON.stringify({ jobId: operation.body.bgId }), 5_000, { confirmedRecovery: true, operationRef });
      forgetBgInputState(cfg, String(operation.body.bgId));
      return toolResult(JSON.stringify(result), { node: cfg.name, operationRef, bgId: operation.body.bgId, ...result });
    }
    const seq = Number(operation.body.inputSeq), input = command?.input;
    if (!Number.isSafeInteger(seq) || seq <= 0 || command?.bgId !== operation.body.bgId || !input) throw new Error("original BG input has no matching live resource evidence");
    if (Number(input.lastSeq) > seq || Number(input.nextSeq) > seq + 1) throw new Error("original input receipt is no longer retained; do not replay or allocate another sequence");
    const matches = Number(input.pendingSeq) === seq || Number(input.lastSeq) === seq;
    if (!matches && (action !== "retry" || Number(input.nextSeq) !== seq || Number(input.pendingSeq) > 0 || input.closed)) throw new Error("input retry needs the original unaccepted sequence or its retained receipt");
    await confirmRecoveryDecision(operationRef, action);
    const value = await callNodeSerialized(cfg, "/bg/write", operation.serializedBody, 5_000, { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef });
    if (!["accepted", "writing", "written", "failed"].includes(value.status)) throw new Error("original input has no retained receipt");
    rememberBgInputRecovery(cfg, String(operation.body.bgId), seq, value.status);
    const result = toolResult(JSON.stringify(value), { node: cfg.name, operationRef, bgId: operation.body.bgId, ...value }, value.status === "failed");
    await completeRecoveryOperation(operationRef, result);
    return result;
  }
  if (operation.pathname === "/bg/read" && action === "retry") {
    await confirmRecoveryDecision(operationRef, action);
    const value = await callNodeSerialized(cfg, "/bg/read", operation.serializedBody, 5_000, { confirmedRecovery: true, operationRef });
    const result = toolResult(JSON.stringify(value), { node: cfg.name, operationRef, bgId: operation.body.bgId, reobserved: true, cursor: value.cursor });
    await completeRecoveryOperation(operationRef, result); return result;
  }
  if (toolName === "node_transfer" && action === "retry") {
    if (!services || observation.command?.planAvailable !== true) throw new Error("transfer resume needs its confirmed complete plan and native recovery services");
    await confirmRecoveryDecision(operationRef, action);
    const result = await resumeTransferPlan(operation, services.commands, services.ctx, services.onUpdate);
    await completeRecoveryOperation(operationRef, result);
    return result;
  }
  if (toolName === "node_transfer" && action === "adopt") {
    if (observation.command?.targetsVerified === true && await verifyTransferPlan(operation)) {
      await confirmRecoveryDecision(operationRef, action);
      const result = toolResult("Confirmed transfer targets match every file hash and size in the original complete plan.", { operationRef, verified: true });
      await completeRecoveryOperation(operationRef, result);
      return result;
    }
    const compositeTerminal = await resolveCompositeAdopt(toolName, operation, String(command?.status ?? ""), { planVerified: false });
    if (compositeTerminal.allowed) {
      const payload = observedPayload(command);
      await confirmRecoveryDecision(operationRef, action);
      const result = toolResult(
        compositeTerminal.messageOverride ?? JSON.stringify(payload),
        { node: cfg.name, operationRef, ...resultMetadata(payload, cfg.name), status: command?.status },
        true,
      );
      await completeRecoveryOperation(operationRef, result);
      return result;
    }
    if (!["step_applied", "handle_available", "closed_or_expired", "succeeded", "canceled"].includes(command?.status) && !command?.native?.uploadId) throw new Error("this transfer step has no verified application/native resource; the overall transfer remains unresolved");
    await confirmRecoveryDecision(operationRef, action);
    await completeRecoveryStep(operationRef, observation);
    return toolResult("Original transfer step observed and accepted; the complete transfer is still unresolved. Verify remaining steps or resume its confirmed plan.", { operationRef, stepCompleted: true });
  }
  if (action === "adopt") {
    if (!terminal.has(String(command?.status))) throw new Error("only a confirmed actual terminal result can be adopted");
    let forceCompositeError = false;
    let messageOverride: string | undefined;
    if (compositeTools.has(toolName)) {
      const compositeResolution = await resolveCompositeAdopt(toolName, operation, String(command?.status ?? ""));
      if (!compositeResolution.allowed) {
        throw new Error("cannot adopt one composite step as the result of the complete tool; inspect each step first");
      }
      forceCompositeError = Boolean(compositeResolution.forceError);
      messageOverride = compositeResolution.messageOverride;
    }
    const payload = observedPayload(command);
    if ((operation.pathname === "/bg/start") && !payload?.resultRef && payload?.stdout === undefined && payload?.stderr === undefined
      && !["expired", "result_expired", "incomplete"].includes(String(payload?.resultState))) throw new Error("BG terminal status alone is not its original output; query persistent details before adopting");
    await confirmRecoveryDecision(operationRef, action);
    const isErr = forceCompositeError || failureTerminal.has(String(command?.status));
    const result = toolResult(
      messageOverride ?? JSON.stringify(payload),
      { node: cfg.name, operationRef, ...resultMetadata(payload, cfg.name), status: command.status },
      isErr,
    );
    await completeRecoveryOperation(operationRef, result);
    return result;
  }
  if (action === "retry") {
    if (compositeTools.has(toolName) || !retryPaths.has(operation.pathname)) throw new Error("this operation requires type-specific step recovery; replaying the whole tool is disabled");
    if (command?.status !== "not_found") throw new Error("retry requires a confirmed not_found observation; running, unknown and completed operations are never resubmitted");
    if (!observation.capabilities?.includes("journal-epoch-v1")) throw new Error("Node does not support epoch-fenced recovery");
    if (!Number.isSafeInteger(operation.body.commandSeq) || operation.body.commandSeq !== observation.head?.nextSeq || observation.head?.blockedBy) throw new Error("the original sequence is unavailable or outside retained command history; never allocate a replacement sequence");
    await confirmRecoveryDecision(operationRef, action);
    let value: any;
    try {
      value = await callNodeSerialized(cfg, operation.pathname, operation.serializedBody, 120_000, { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef });
    } catch (error) {
      if (
        operation.pathname === "/fs/rm" &&
        error instanceof NodeHttpError &&
        error.body?.journalBypassed === "disk_full"
      ) {
        const rmPath = String(operation.body?.path ?? "");
        const baseDetails = {
          node: cfg.name,
          operationRef,
          path: rmPath,
          commandId: operation.body?.commandId,
          commandSessionId: operation.body?.commandSessionId,
          journalBypassed: "disk_full",
        };
        if (error.status === 404) {
          const result = toolResult(
            `Removed ${rmPath} on ${cfg.name} (already absent during disk-full retry)`,
            baseDetails,
          );
          await completeRecoveryOperation(operationRef, result);
          return result;
        }
        if (error.status === 400 || error.status === 403 || error.status === 422) {
          const errResult = toolErrorResult(error, baseDetails);
          await completeRecoveryOperation(operationRef, errResult);
          return errResult;
        }
      }
      throw error;
    }
    if (operation.pathname === "/bg/start" && !terminal.has(String(value?.status))) {
      if (!services?.watchers) throw new Error("original request was accepted; attach its confirmed watcher before completing recovery");
      const meta = { commandId: String(operation.body.commandId ?? operation.toolCallId), commandSessionId: operation.sessionId, executionStreamId: String(operation.body.streamId ?? `node:${cfg.name}`), commandSeq: Number(operation.body.commandSeq ?? 0) };
      if (!value.bgId) throw new Error("accepted background request has no observable bgId; keep the original operation unresolved");
      const commandText = typeof operation.body.command === "string" ? operation.body.command : [operation.body.program, ...(Array.isArray(operation.body.args) ? operation.body.args : [])].join(" ");
      services.watchers.bg.register(cfg, meta, value, commandText, typeof operation.body.cwd === "string" ? operation.body.cwd : undefined);
      const accepted = toolResult("Original request accepted in background; observe its existing watcher or use session_wait. Do not start another operation.", { node: cfg.name, operationRef, ...resultMetadata(value, cfg.name), backgrounded: true, watcher: "gateway", bgId: value.bgId });
      await completeRecoveryOperation(operationRef, accepted);
      return accepted;
    }
    const result = toolResult(JSON.stringify(value), { node: cfg.name, operationRef, ...resultMetadata(value, cfg.name) });
    if (terminal.has(String(value?.status)) || operation.pathname !== "/bg/start") await completeRecoveryOperation(operationRef, result);
    return result;
  }
  if (operation.pathname === "/update") {
    throw new Error("/update cannot be canceled after dispatch; observe /health binarySha256 and adopt the observed outcome");
  }
  const reconcileCanceled = (expectedStatus: unknown, reason: string) =>
    callNodeSerialized(
      cfg,
      "/command/reconcile",
      JSON.stringify({
        commandId: operation.body.commandId,
        reconcileStatus: "canceled",
        ...(typeof expectedStatus === "string" && ["accepted", "running", "unknown"].includes(expectedStatus)
          ? { expectedStatus }
          : {}),
        reason,
      }),
      30_000,
      { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef },
    );

  const probeCommandStatus = () =>
    callNode(cfg, "/command/status", {
      commandId: operation.body.commandId,
      streamId: operation.body.streamId,
      commandSeq: operation.body.commandSeq,
    });

  if (command?.status === "not_found") {
    if (operation.pathname !== "/transfer/upload/start") {
      throw new Error("cancel not_found is not durable cancellation: an old request may still arrive; keep the operation unresolved");
    }
    if (!observation.capabilities?.includes("journal-epoch-v1")) {
      throw new Error("Node does not support epoch-fenced recovery");
    }
    if (!Number.isSafeInteger(operation.body.commandSeq) || operation.body.commandSeq !== observation.head?.nextSeq || observation.head?.blockedBy) {
      throw new Error("the original sequence is unavailable or outside retained command history; keep the operation unresolved");
    }
    await confirmRecoveryDecision(operationRef, action);
    let started: any;
    try {
      started = await callNodeSerialized(cfg, "/transfer/upload/start", operation.serializedBody, 30_000, {
        journalEpoch: operation.journalEpoch,
        confirmedRecovery: true,
        operationRef,
      });
    } catch (err) {
      if (!(err instanceof NodeHttpError) || typeof operation.body.commandId !== "string") throw err;
      const probed = await probeCommandStatus().catch(() => undefined);
      const probedValue = terminal.has(String(probed?.status))
        ? probed
        : ["accepted", "running", "unknown"].includes(String(probed?.status))
          ? await reconcileCanceled(probed.status, "recovery cancel after upload start claim error")
          : undefined;
      if (!probedValue) throw err;
      return toolResult(JSON.stringify(probedValue), { operationRef, node: cfg.name, ...resultMetadata(probedValue, cfg.name) });
    }
    const claimedUploadId = started?.uploadId;
    if (typeof claimedUploadId !== "string" || !claimedUploadId) {
      throw new Error("upload start claim returned no uploadId for cancellation");
    }
    const aborted = await callNodeSerialized(cfg, "/transfer/upload/abort", JSON.stringify({ uploadId: claimedUploadId }), 30_000, {
      journalEpoch: operation.journalEpoch,
      confirmedRecovery: true,
      operationRef,
    });
    return toolResult(JSON.stringify(aborted), { operationRef, node: cfg.name, ...resultMetadata(aborted, cfg.name) });
  }

  const knownUploadId = operation.body.uploadId ?? command?.uploadId ?? command?.native?.uploadId;
  const knownDownloadId = operation.body.downloadId ?? command?.downloadId ?? command?.native?.downloadId;
  const hasCancellableIdentity =
    (operation.pathname.includes("/upload/") && (Boolean(knownUploadId) || typeof operation.body.commandId === "string")) ||
    (operation.pathname.includes("/download/") && Boolean(knownDownloadId)) ||
    (!operation.pathname.includes("/upload/") && !operation.pathname.includes("/download/") && typeof operation.body.commandId === "string");
  if (!hasCancellableIdentity) {
    throw new Error(
      operation.pathname.includes("/upload/")
        ? "this operation has no cancellable native upload or command identity"
        : "this operation has no cancellable native job identity",
    );
  }
  await confirmRecoveryDecision(operationRef, action);

  let value: any;
  if (operation.pathname.includes("/upload/")) {
    const uploadId = knownUploadId;
    if (uploadId) {
      try {
        value = await callNodeSerialized(cfg, "/transfer/upload/abort", JSON.stringify({ uploadId }), 30_000, { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef });
      } catch (err) {
        if (!(err instanceof NodeHttpError) || ![404, 410].includes(err.status) || typeof operation.body.commandId !== "string") {
          throw err;
        }
        const probed = await probeCommandStatus();
        value = terminal.has(String(probed?.status))
          ? probed
          : await reconcileCanceled(probed?.status ?? command?.status, "recovery cancel after upload handle missing");
      }
    } else if (typeof operation.body.commandId === "string") {
      const probed = await probeCommandStatus();
      value = terminal.has(String(probed?.status))
        ? probed
        : await reconcileCanceled(probed?.status ?? command?.status, "recovery cancel for upload without live uploadId");
    } else {
      throw new Error("this operation has no cancellable native upload or command identity");
    }
  } else if (operation.pathname.includes("/download/") && (operation.body.downloadId || command?.downloadId || command?.native?.downloadId)) {
    const downloadId = operation.body.downloadId ?? command?.downloadId ?? command?.native?.downloadId;
    value = await callNodeSerialized(cfg, "/transfer/download/close", JSON.stringify({ downloadId }), 30_000, { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef });
  } else if (typeof operation.body.commandId === "string") {
    try {
      value = await callNodeSerialized(cfg, "/job/cancel", JSON.stringify({ commandId: operation.body.commandId }), 30_000, { journalEpoch: operation.journalEpoch, confirmedRecovery: true, operationRef });
    } catch (err) {
      if (!(err instanceof NodeHttpError) || err.status !== 404) {
        throw err;
      }
      const probed = await probeCommandStatus();
      if (["accepted", "running", "unknown"].includes(String(probed?.status))) {
        value = await reconcileCanceled(probed.status, "recovery cancel after /job/cancel 404");
      } else if (terminal.has(String(probed?.status))) {
        value = probed;
      } else {
        throw err;
      }
    }
  } else {
    throw new Error("this operation has no cancellable native job identity");
  }
  // A cancel acknowledgement is not a fabricated terminal result for the original tool.
  return toolResult(JSON.stringify(value), { operationRef, node: cfg.name, ...resultMetadata(value, cfg.name) });
}

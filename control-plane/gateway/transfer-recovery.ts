import { toolInvocations } from "../brain/tool-invocations.ts";
import { currentToolStageContext, withToolStageContext } from "../brain/managed-runtime.ts";
import type { RecoveryOperation } from "../brain/recovery-actions.ts";
import type { CommandLanes } from "./command-lanes.ts";
import { callAgentStatus, callNode, callNodeSerialized, NodeHttpError, type NodeConfig } from "./node-client.ts";
import { getNode } from "./nodes-config.ts";
import { remoteFileMatches, transferNodeFile } from "./transfer.ts";
import { toolResult } from "./tool-result.ts";
import { withNodeVerification } from "./node-verification.ts";

async function material(operation: RecoveryOperation) {
  const ctx = currentToolStageContext();
  if (!ctx) throw new Error("transfer recovery requires a managed tool context");
  const stages = await ctx.coordinator.readStages(operation.sessionId, "main");
  const call = toolInvocations(stages).find(call => call.id === operation.callInstanceId || call.requests.some(item => item.stage.stageId === operation.operationRef));
  const begin = call?.declaration?.receipt.index ?? call?.validation?.receipt.index ?? 0;
  const next = toolInvocations(stages).find(item => item.toolCallId === operation.toolCallId && (item.declaration?.receipt.index ?? item.validation?.receipt.index ?? 0) > begin);
  const end = next?.declaration?.receipt.index ?? next?.validation?.receipt.index ?? Infinity;
  const own = stages.filter(({ stage, receipt }) => stage.sessionId === operation.sessionId && (stage.payload as any)?.toolCallId === operation.toolCallId && ((stage.payload as any)?.callInstanceId === operation.callInstanceId || receipt.index >= begin && receipt.index < end));
  const requests = own.filter(({ stage }) => stage.kind === "node_request").map(({ stage }) => ({ ...(stage.payload as any), stageId: stage.stageId, body: JSON.parse((stage.payload as any).serializedBody) }));
  const plan = own.map(({ stage }) => stage.payload as any).find((p) => p?.action === "transfer_plan");
  return { own, requests, plan };
}

async function resource(call: () => Promise<any>): Promise<any> {
  try { return await call(); }
  catch (error) {
    if (!(error instanceof NodeHttpError) || ![404, 410].includes(error.status)) throw error;
    return { status: error.status === 410 ? "expired" : "not_found", errorCode: error.body?.errorCode };
  }
}

/** Observe native transfer handles/ranges, without recreating them. */
export async function observeTransferStep(operation: RecoveryOperation, cfg: NodeConfig): Promise<any> {
  const { requests, plan } = await material(operation);
  const position = requests.findIndex((r) => r.stageId === operation.operationRef);
  const next = requests.findIndex((r, index) => index > position && r.node === operation.node && r.pathname === operation.pathname && operation.pathname.endsWith("/start"));
  const following = requests.slice(Math.max(0, position), next < 0 ? undefined : next);
  let command: any;
  let native: any;
  if (operation.body.commandId) command = await resource(() => callNode(cfg, "/command/status", { commandId: operation.body.commandId, streamId: operation.body.streamId, commandSeq: operation.body.commandSeq }));
  const uploadId = operation.body.uploadId ?? command?.uploadId ?? command?.native?.uploadId ?? following.find((r) => r.node === operation.node && r.body.uploadId)?.body.uploadId;
  const downloadId = operation.body.downloadId ?? command?.downloadId ?? command?.native?.downloadId ?? following.find((r) => r.node === operation.node && r.body.downloadId)?.body.downloadId;
  if (operation.pathname.includes("/upload/") && uploadId) {
    native = await resource(() => callNode(cfg, "/transfer/upload/status", { uploadId }));
    if (native && !["not_found", "expired"].includes(native.status) && native.uploadId === undefined) {
      native = { uploadId, ...native };
    }
    if (operation.pathname.endsWith("/part") && Array.isArray(native.ranges)) {
      const start = Number(operation.body.offset);
      const bytes = Buffer.from(String(operation.body.data), "base64").length;
      const applied = native.ranges.some((r: any) => r.start <= start && r.end >= start + bytes);
      command = { status: applied ? "step_applied" : "step_pending", uploadId, offset: start, bytes };
    }
  } else if (downloadId) {
    native = await resource(() => callNode(cfg, "/transfer/download/chunk", { downloadId, offset: 0, size: 1 }));
    if (native.data !== undefined) native = { status: "handle_available", downloadId };
    else if (operation.pathname.endsWith("/close") && ["not_found", "expired"].includes(native.status)) native = { status: "closed_or_expired", downloadId };
  }
  let targetsVerified: boolean | undefined;
  if (plan?.files?.every((file: any) => typeof file.sha256 === "string" && Number.isSafeInteger(file.totalBytes))) {
    const target = getNode(plan.targetNode);
    if (target) {
      targetsVerified = true;
      for (const file of plan.files) if (!await remoteFileMatches(target, file.targetPath, file.totalBytes, file.sha256)) { targetsVerified = false; break; }
    }
  }
  return { ...command, status: command?.status ?? native?.status ?? "resource_identity_unconfirmed", ...(uploadId ? { uploadId } : {}), ...(downloadId ? { downloadId } : {}), native,
    ...(targetsVerified === undefined ? {} : { targetsVerified }), planAvailable: !!plan };
}

export async function verifyTransferPlan(operation: RecoveryOperation): Promise<boolean> {
  return withNodeVerification({ kind: "operation", ref: operation.operationRef }, () => verifyOriginalTransferPlan(operation));
}
async function verifyOriginalTransferPlan(operation: RecoveryOperation): Promise<boolean> {
  const { plan, requests } = await material(operation);
  const target = plan && getNode(plan.targetNode);
  if (!target || !Array.isArray(plan.files) || !plan.files.every((f: any) => typeof f.sha256 === "string" && Number.isSafeInteger(f.totalBytes))) return false;
  const epochByNode = new Map<string, string | undefined>();
  for (const request of requests) {
    const node = getNode(request.node);
    if (!node || node.url !== request.targetUrl) return false;
    if (request.journalEpoch) {
      const cacheKey = `${node.name}\0${node.url}`;
      let epoch = epochByNode.get(cacheKey);
      if (!epochByNode.has(cacheKey)) {
        epoch = (await callAgentStatus(node)).journalEpoch;
        epochByNode.set(cacheKey, epoch);
      }
      if (epoch !== request.journalEpoch) return false;
    }
  }
  for (const file of plan.files) if (!await remoteFileMatches(target, file.targetPath, file.totalBytes, file.sha256)) return false;
  return true;
}

/** Resume the frozen remote plan: skip verified files, reuse accepted upload IDs and only transfer missing ranges. */
export async function resumeTransferPlan(operation: RecoveryOperation, commands: CommandLanes, ctx: any, onUpdate?: (value: any) => void) {
  const { plan, own, requests } = await material(operation);
  if (!plan || !Array.isArray(plan.files) || !plan.files.every((f: any) => typeof f.sha256 === "string" && Number.isSafeInteger(f.totalBytes))) throw new Error("this historical transfer lacks a confirmed complete hash/size plan; do not replay the entire tool");
  const source = getNode(plan.sourceNode), target = getNode(plan.targetNode);
  if (!source || !target) throw new Error("confirmed transfer Nodes are not configured");
  const epochByNode = new Map<string, string | undefined>();
  for (const request of requests) {
    const node = request.node === source.name ? source : request.node === target.name ? target : undefined;
    if (!node || node.url !== request.targetUrl) throw new Error("confirmed transfer deployment differs from the original request");
    if (request.journalEpoch) {
      const cacheKey = `${node.name}\0${node.url}`;
      let epoch = epochByNode.get(cacheKey);
      if (!epochByNode.has(cacheKey)) {
        epoch = (await callAgentStatus(node)).journalEpoch;
        epochByNode.set(cacheKey, epoch);
      }
      if (epoch !== request.journalEpoch) throw new Error("confirmed transfer journal epoch changed; do not recreate original operations");
    }
  }
  return withToolStageContext(operation.sessionId, operation.toolCallId, async () => {
    let bytes = 0, skipped = 0;
    for (const file of plan.files) {
      const original = requests.find((r) => r.node === target.name && r.pathname === "/transfer/upload/start" && r.body.path === file.targetPath);
      const acceptedMeta = own.map(({ stage }) => stage.payload as any).find((p) => p?.targetPath === file.targetPath && p.commandMeta)?.commandMeta;
      if (await remoteFileMatches(target, file.targetPath, file.totalBytes, file.sha256)) {
        if (original) {
          const state = await callNode(target, "/command/status", { commandId: original.body.commandId, streamId: original.body.streamId, commandSeq: original.body.commandSeq });
          if (["running", "accepted", "unknown"].includes(state.status)) {
            const attached = await callNodeSerialized(target, original.pathname, original.serializedBody, 30_000, { journalEpoch: original.journalEpoch, confirmedRecovery: true, operationRef: original.stageId });
            if (!attached.uploadId) throw new Error("matching target still has an unresolved upload without a recoverable handle");
            await callNode(target, "/transfer/upload/abort", { uploadId: attached.uploadId });
          }
        }
        bytes += file.totalBytes; skipped++; continue;
      }
      const run = async (meta: any) => {
        if (original && (original.body.sha256 !== file.sha256 || original.body.totalBytes !== file.totalBytes)) throw new Error("upload intent does not match the confirmed transfer plan");
        return transferNodeFile(source, target, file.sourcePath, file.targetPath, onUpdate, meta, { sha256: file.sha256, totalBytes: file.totalBytes }, original ? { serializedBody: original.serializedBody, journalEpoch: original.journalEpoch, operationRef: original.stageId } : undefined);
      };
      if (original) {
        await run({ commandId: original.body.commandId, commandSessionId: original.body.commandSessionId, executionStreamId: original.body.streamId, commandSeq: original.body.commandSeq });
      } else if (acceptedMeta) {
        await run(acceptedMeta);
      } else {
        await commands.enqueueNodeCommand(target, ctx, file.subId, run);
      }
      bytes += file.totalBytes;
    }
    if (!await verifyTransferPlan(operation)) throw new Error("transfer targets did not verify against the confirmed plan");
    return toolResult(`Recovered verified transfer: ${plan.files.length} files, ${bytes} bytes (${skipped} already matched).`, { sourceNode: source.name, targetNode: target.name, files: plan.files.length, bytes, skipped, verified: true });
  }, operation.callInstanceId);
}

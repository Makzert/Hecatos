import { latestToolInvocation, toolInvocations } from "./tool-invocations.ts";
import type { Stage } from "./stage-store.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Checked synchronously inside the store transaction, after stage-ID dedup. */
export function stagePreconditionConflict(stage: Stage, prior: readonly Stage[]): string | undefined {
  const payload = record(stage.payload);
  if (stage.kind === "context_change") {
    if (payload?.action !== "node_request_not_dispatched") return;
    const operationRef = payload.operationRef;
    if (typeof operationRef !== "string" || operationRef.length === 0) {
      return "node_request_not_dispatched requires operationRef";
    }
    const committed = prior.map((s, index) => ({ stage: s, receipt: { stageId: s.stageId, contentHash: s.contentHash, index: index + 1, head: index + 1, term: 1 } }));
    const call = toolInvocations(committed).find(c => c.requests.some(item => item.stage.stageId === operationRef));
    if (!call) return "node_request_not_dispatched operationRef is not an active unreleased node_request";
    if (call.result) return "tool call already completed; cannot mark node_request not_dispatched";
    return;
  }
  if (stage.kind !== "tool_call" && stage.kind !== "node_request" && stage.kind !== "tool_result") return;
  const callId = payload?.toolCallId;
  if (typeof callId !== "string" || callId.length === 0) return;
  const explicit = typeof payload?.callInstanceId === "string" && payload.callInstanceId.length > 0 ? payload.callInstanceId : undefined;
  if (stage.kind === "tool_call" && explicit === undefined) return;
  const details = record(payload?.details);
  const beforeDispatchCancel = stage.kind === "tool_result" && (details?.decision === "cancel" || details?.decision === "skip")
    && details.dispatchState === "not_dispatched";
  const committed = prior.map((s, index) => ({ stage: s, receipt: { stageId: s.stageId, contentHash: s.contentHash, index: index + 1, head: index + 1, term: 1 } }));
  const call = explicit !== undefined
    ? toolInvocations(committed).find(c => c.id === explicit && c.toolCallId === callId)
    : latestToolInvocation(committed, callId);
  const requested = !!call?.requests.length, completed = !!call?.result;
  if (stage.kind === "tool_call" && completed) return "tool call already completed; cannot reopen invocation";
  if (stage.kind === "node_request" && completed) return "tool call already completed before Node request confirmation";
  if (beforeDispatchCancel && requested) return "tool call already has a confirmed Node request; cannot cancel before dispatch";
  if (beforeDispatchCancel && completed) return "tool call already completed; cannot cancel before dispatch";
  if (stage.kind === "tool_result" && completed) return "tool call already completed; cannot commit duplicate tool result";
}

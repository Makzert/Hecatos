import { commitToolStage, currentToolStageContext, assertManagedExecution, assertSessionExecution, sessionIsRecovering, setSessionRecovering } from "./managed-runtime.ts";
import { StageConflictError, type CommittedStage } from "./stage-store.ts";
import { toolInvocations } from "./tool-invocations.ts";

export interface RecoveryOperation {
  kind: "tool_call" | "node_request";
  phase: "call_only" | "request_confirmed";
  operationRef: string;
  sessionId: string;
  toolCallId: string;
  callInstanceId: string;
  toolName?: string;
  input?: unknown;
  node: string;
  targetUrl: string;
  pathname: string;
  method: "POST";
  serializedBody: string;
  body: Record<string, unknown>;
  journalEpoch?: string;
  stepCompleted?: boolean;
  nodeId?: string; supervisorBootId?: string; executorGeneration?: string; taskId?: string; readonlyTicket?: string; executionTicket?: string; routeBindingRef?: string;
}

function current() {
  const value = currentToolStageContext();
  if (!value) throw new StageConflictError("recovery requires a confirmed session tool context");
  assertManagedExecution();
  return value;
}

export class RecoveryValidationError extends StageConflictError {
  readonly recoveryValidationError = true;
  constructor(message: string) {
    super(message);
    this.name = "RecoveryValidationError";
  }
}

export class RecoveryActionBlockedError extends StageConflictError {
  readonly recoveryPolicyBlocked = true;
  constructor(message: string) {
    super(message);
    this.name = "RecoveryActionBlockedError";
  }
}

export function isRecoveryActionBlockedError(error: unknown): boolean {
  let cur: unknown = error;
  for (let hop = 0; hop <= 2 && cur && typeof cur === "object"; hop++) {
    if (cur instanceof RecoveryActionBlockedError || (cur as { recoveryPolicyBlocked?: unknown }).recoveryPolicyBlocked === true) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const RECOVERY_ACTION_BLOCKED_MESSAGE =
  'session recovering: use the original operation recovery branch before new business actions. Call node_recover({ operationRef, action: "retry" | "adopt" | "cancel" }) (or inspect with node_status({ operationRef })) instead of passing raw business parameters.';

export function assertRecoveryActionAllowed(action: "observe" | "execute" | "control", operationRef?: string): void {
  assertManagedExecution();
  const ctx = currentToolStageContext();
  if (ctx && sessionIsRecovering(ctx.sessionId) && action !== "observe" && !operationRef) {
    throw new RecoveryActionBlockedError(RECOVERY_ACTION_BLOCKED_MESSAGE);
  }
}

export function assertRecoveryActionAllowedForSession(
  sessionId: string,
  action: "observe" | "execute" | "control",
  operationRef?: string,
): void {
  const ctx = currentToolStageContext();
  if (ctx?.sessionId === sessionId) assertManagedExecution();
  else assertSessionExecution(sessionId);
  if (sessionIsRecovering(sessionId) && action !== "observe" && !operationRef) {
    throw new RecoveryActionBlockedError(RECOVERY_ACTION_BLOCKED_MESSAGE);
  }
}

export function recoveryOperations(stages: readonly CommittedStage[], sessionId: string): RecoveryOperation[] {
  const own = stages.filter(({ stage }) => stage.sessionId === sessionId && stage.branchId === "main");
  const completedSteps = new Set(own.filter(({stage}) => stage.kind === "context_change" && (stage.payload as any)?.action === "recovery_step").map(({stage}) => (stage.payload as any).operationRef));
  const operations: RecoveryOperation[] = [];
  for (const call of toolInvocations(own)) {
    if (call.result) continue;
    const common = { sessionId, toolCallId: call.toolCallId, callInstanceId: call.id, toolName: call.toolName, input: call.input };
    if (!call.requests.length) {
      operations.push({ ...common, kind: "tool_call", phase: "call_only", operationRef: call.validation?.stage.stageId ?? call.id,
        node: "", targetUrl: "", pathname: "", method: "POST", serializedBody: "", body: {} });
    }
    for (const {stage} of call.requests) {
      const p = stage.payload as any;
      if (typeof p.serializedBody !== "string" || typeof p.node !== "string" || typeof p.targetUrl !== "string" || typeof p.pathname !== "string") throw new StageConflictError("committed Node request lacks recovery identity");
      operations.push({ ...common, kind: "node_request", phase: "request_confirmed", operationRef: stage.stageId,
        node: p.node, targetUrl: p.targetUrl, pathname: p.pathname, method: "POST", serializedBody: p.serializedBody,
        body: JSON.parse(p.serializedBody), journalEpoch: p.journalEpoch, nodeId: p.nodeId, supervisorBootId: p.supervisorBootId, executorGeneration: p.executorGeneration, taskId: p.taskId, readonlyTicket: p.readonlyTicket, executionTicket: p.executionTicket, routeBindingRef: p.routeBindingRef, ...(completedSteps.has(stage.stageId) ? {stepCompleted: true} : {}) });
    }
  }
  return operations;
}

export async function getRecoveryOperation(operationRef: string): Promise<RecoveryOperation> {
  const ctx = current();
  const operations = recoveryOperations(await ctx.coordinator.readStages(ctx.sessionId, ctx.branchId), ctx.sessionId);
  const operation = operations.find((item) => item.operationRef === operationRef);
  if (!operation) throw new RecoveryValidationError("operationRef is not an unfinished confirmed operation of this session");
  return operation;
}

export async function recordRecoveryObservation(operationRef: string, observation: unknown): Promise<void> {
  await getRecoveryOperation(operationRef);
  await commitToolStage("context_change", { action: "recovery_observation", operationRef, observation });
}

export async function getRecoveryObservation(operationRef: string): Promise<unknown | undefined> {
  const ctx = current();
  await getRecoveryOperation(operationRef);
  const stages = await ctx.coordinator.readStages(ctx.sessionId, ctx.branchId);
  for (let i = stages.length - 1; i >= 0; i--) {
    const { stage } = stages[i];
    const p = stage.payload as any;
    if (stage.kind === "context_change" && p?.action === "recovery_observation" && p.operationRef === operationRef) return p.observation;
  }
  return undefined;
}

export async function completeRecoveryStep(operationRef: string, observation: unknown): Promise<void> {
  await getRecoveryOperation(operationRef);
  await commitToolStage("context_change", { action: "recovery_step", operationRef, observation });
}

export async function confirmRecoveryDecision(operationRef: string, action: "retry" | "adopt" | "cancel"): Promise<RecoveryOperation> {
  const operation = await getRecoveryOperation(operationRef);
  if (operation.kind === "node_request" && (action === "retry" || action === "adopt") && await getRecoveryObservation(operationRef) === undefined) {
    throw new RecoveryValidationError("observe the original operation before retry/adopt");
  }
  await commitToolStage("context_change", { action: "recovery_decision", operationRef, decision: action });
  assertManagedExecution();
  return operation;
}

export async function completeRecoveryOperation(operationRef: string, result: { content: any[]; details?: unknown; isError?: boolean }): Promise<void> {
  const ctx = current();
  const stages = await ctx.coordinator.readStages(ctx.sessionId, ctx.branchId);
  const operations = recoveryOperations(stages, ctx.sessionId);
  let operation = operations.find((item) => item.operationRef === operationRef);
  if (!operation) {
    // A successful first dispatch upgrades call_only into node_request refs.
    // Completion still addresses the original confirmed call, never a new ID.
    const invocation = toolInvocations(stages).find(call => call.id === operationRef || call.validation?.stage.stageId === operationRef);
    operation = invocation && operations.find(item => item.callInstanceId === invocation.id);
  }
  if (!operation) throw new RecoveryValidationError("operationRef is not an unfinished confirmed operation of this session");
  const message = { role: "toolResult", toolCallId: operation.toolCallId, callInstanceId: operation.callInstanceId, toolName: operation.toolName ?? "unknown",
    content: result.content, ...(result.details === undefined ? {} : { details: result.details }), isError: result.isError ?? false,
    timestamp: Date.now() };
  await ctx.coordinator.commit(ctx.sessionId, ctx.branchId, "tool_result", message, message, `${ctx.sessionId}:recovered:${operation.callInstanceId}`);
  const remaining = recoveryOperations(await ctx.coordinator.readStages(ctx.sessionId, ctx.branchId), ctx.sessionId);
  // Only operations present at takeover keep the session in recovering; the recovery model's own calls are live.
  const originals = getOriginalRecoveryCalls(ctx.sessionId);
  if (!remaining.some((item) => originals.has(item.callInstanceId))) setSessionRecovering(ctx.sessionId, false, ctx.execution);
}

const originalRecoveryCalls = new Map<string, Set<string>>();
export function setOriginalRecoveryCalls(sessionId: string, calls: Iterable<string>): ReadonlySet<string> { const value=new Set(calls);originalRecoveryCalls.set(sessionId,value);return value; }
export function getOriginalRecoveryCalls(sessionId: string): ReadonlySet<string> { return originalRecoveryCalls.get(sessionId) ?? new Set(); }
export function clearOriginalRecoveryCalls(sessionId: string, expected?: ReadonlySet<string>): void { if(expected === undefined || originalRecoveryCalls.get(sessionId)===expected)originalRecoveryCalls.delete(sessionId); }

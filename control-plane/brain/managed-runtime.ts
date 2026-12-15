import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { latestToolInvocation, nativeInvocationId } from "./tool-invocations.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { StageCommitUnavailableError, type StageKind } from "./stage-store.ts";

interface ToolStageContext {
  sessionId: string;
  branchId: string;
  toolCallId: string;
  callInstanceId?: string;
  coordinator: StageCoordinator;
  execution?: SessionExecution;
  blockedError?: unknown;
  lastOperationRef?: string;
}

const context = new AsyncLocalStorage<ToolStageContext>();
export interface DirectGatewayContext {
  allowLocalResources: boolean;
  /** True for MCP execution (never register push BgWatchers; wait via node_wait/node_bg). Defaults to true. */
  explicitWaitMode?: boolean;
  /** True ONLY for standalone --gateway-only without Raft. Cluster /mcp sets this to false to enforce Raft fencing. Defaults to true. */
  bypassRaftFencing?: boolean;
}
const directGateway = new AsyncLocalStorage<DirectGatewayContext>();
const nodeFenceTokens = new AsyncLocalStorage<string | undefined>();
let testCoordinator: StageCoordinator | undefined;

export function withNodeFenceToken<T>(token: string | undefined, run: () => T): T {
  return nodeFenceTokens.run(token, run);
}

export function exitNodeFenceToken<T>(run: () => T): T {
  return nodeFenceTokens.exit(run);
}

export function currentNodeFenceToken(): string | undefined {
  const scoped = nodeFenceTokens.getStore();
  if (scoped) return scoped;
  const current = context.getStore();
  if (!current) return undefined;
  return (current.execution ?? sessionExecution.get(current.sessionId))?.fenceToken;
}

export function withDirectGatewayContext<T>(options: DirectGatewayContext, run: () => T): T {
  return directGateway.run(options, run);
}

export function exitDirectGatewayContext<T>(run: () => T): T {
  return directGateway.exit(run);
}

/** True when the current execution uses explicit MCP wait semantics (no push BgWatchers). */
export function isExplicitWaitGatewayExecution(): boolean {
  const store = directGateway.getStore();
  return store !== undefined && (store.explicitWaitMode ?? true);
}

/** True ONLY when executing in standalone --gateway-only mode that bypasses Raft slot fencing. */
export function isDirectGatewayExecution(): boolean {
  const store = directGateway.getStore();
  return store !== undefined && (store.bypassRaftFencing ?? true);
}

const sessionCoordinators = new Map<string, StageCoordinator>();
interface SessionExecution {
  assertReady(): void;
  assertDispatchReady?(): Promise<void>;
  capabilities?(): readonly string[] | undefined;
  recovering: boolean;
  activationId?: string;
  fenceToken?: string;
  allowLocalResources?: boolean;
  onOutcomeUnknown?(error: NodeOutcomeUnknownError): void;
}
const sessionExecution = new Map<string, SessionExecution>();
export class NodeOutcomeUnknownError extends Error {
  readonly code = "NODE_OUTCOME_UNKNOWN";
  constructor(readonly toolCallId: string, readonly operationRef: string | undefined, cause: unknown) {
    super("Node request was dispatched but its execution result is unverified; observe the original operation", { cause });
    this.name = "NodeOutcomeUnknownError";
  }
}

/** Poison this call only, never the stage coordinator's confirmation state. */
export function markNodeOutcomeUnknown(cause: unknown, operationRef?: string): never {
  const current = context.getStore();
  if (!current) throw cause;
  const error = new NodeOutcomeUnknownError(current.toolCallId, operationRef, cause);
  current.blockedError = error;
  if (current.execution) { current.execution.recovering = true; current.execution.onOutcomeUnknown?.(error); }
  throw error;
}

export const JOURNALED_MUTATION_PATHS: ReadonlySet<string> = new Set([
  "/exec",
  "/bg/start",
  "/bg/write",
  "/write",
  "/edit",
  "/fs/rm",
  "/fs/mv",
  "/fs/cp",
  "/session/create",
  "/session/exec",
  "/session/close",
  "/transfer/upload/start",
  "/transfer/upload/commit",
  "/job/cancel",
  "/command/reconcile",
  "/update",
]);

export const READONLY_OBSERVATION_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/read",
  "/list",
  "/fs/stat",
  "/command/head",
  "/command/status",
  "/command/list",
  "/job/status",
  "/session/state",
  "/session/list",
  "/bg/status",
  "/bg/list",
  "/bg/read",
  "/result/status",
  "/result/read",
  "/transfer/upload/status",
  "/transfer/download/start",
  "/transfer/download/chunk",
  "/transfer/download/close",
  "/media/ticket",
]);

export const RECONCILE_PROBE_PATHS: ReadonlySet<string> = new Set([
  ...READONLY_OBSERVATION_PATHS,
  "/job/cancel",
]);

export function registerSessionExecution(sessionId: string, value: SessionExecution): () => void {
  sessionExecution.set(sessionId, value);
  return () => { if (sessionExecution.get(sessionId) === value) sessionExecution.delete(sessionId); };
}

export function unregisterSessionExecution(sessionId: string): void {
  sessionExecution.delete(sessionId);
}

export function currentToolStageContext(): Readonly<ToolStageContext> | undefined { return context.getStore(); }
export function exitToolStageContext<T>(run: () => T): T { return context.exit(run); }

/** Checked again at dispatch, since the awaited confirmation may span a leadership change. */
export function assertManagedExecution(): void {
  const current = context.getStore();
  if (current?.blockedError) throw current.blockedError;
  try {
    current?.execution?.assertReady();
  } catch (error) {
    if (current && ["STAGE_COMMIT_UNAVAILABLE", "STAGE_COMMIT_CONFLICT", "NODE_OUTCOME_UNKNOWN"].includes((error as any)?.code)) {
      current.blockedError = error;
    }
    throw error;
  }
}

/** Live consensus verification before dispatching a mutating request without a preceding stage commit (e.g. confirmedRecovery). */
export async function assertManagedDispatchReady(): Promise<void> {
  const current = context.getStore();
  if (current?.blockedError) throw current.blockedError;
  await current?.execution?.assertDispatchReady?.();
  assertManagedExecution();
}

export function assertNodeOutcomeKnown(): void {
  const blocked = context.getStore()?.blockedError;
  if (blocked) throw blocked;
}

export function isNodeOutcomeAlreadyUnknown(): boolean {
  return context.getStore()?.blockedError !== undefined;
}

export function currentLastOperationRef(): string | undefined {
  return context.getStore()?.lastOperationRef;
}

export function isProductionManagedExecution(): boolean {
  if (isDirectGatewayExecution()) return false;
  return context.getStore()?.execution !== undefined;
}
export function allowsLocalResources(): boolean {
  const direct = directGateway.getStore();
  if (direct !== undefined) return direct.allowLocalResources;
  return context.getStore()?.execution?.allowLocalResources === true;
}

export function assertSessionExecution(sessionId: string): void {
  sessionExecution.get(sessionId)?.assertReady();
}

export function sessionIsRecovering(sessionId: string): boolean {
  return sessionExecution.get(sessionId)?.recovering ?? false;
}

export function setSessionRecovering(sessionId: string, recovering: boolean, expected?: SessionExecution): void {
  const execution = sessionExecution.get(sessionId);
  if (execution && (expected === undefined || expected === execution)) execution.recovering = recovering;
}

export function isManagedBrain(): boolean {
  if (isDirectGatewayExecution()) return false;
  return process.env.HECATOS_MANAGED_BRAIN === "1" || testCoordinator !== undefined || sessionCoordinators.size > 0;
}

/** Test-only injection; production requires a real majority-commit backend. */
export function setTestStageCoordinator(value: StageCoordinator | undefined): void {
  testCoordinator = value;
}

export function registerSessionStageCoordinator(sessionId: string, value: StageCoordinator): void {
  sessionCoordinators.set(sessionId, value);
}

export function unregisterSessionStageCoordinator(sessionId: string, value: StageCoordinator): void {
  if (sessionCoordinators.get(sessionId) === value) sessionCoordinators.delete(sessionId);
}

export async function withToolStageContext<T>(sessionId: string, toolCallId: string, run: () => Promise<T>, callInstanceId?: string): Promise<T> {
  if (isDirectGatewayExecution()) return run();
  const parent = context.getStore();
  if (parent) {
    parent.execution?.assertReady();
    if (parent.blockedError) throw parent.blockedError;
    if (parent.sessionId !== sessionId) throw new StageCommitUnavailableError(toolCallId, new Error("nested managed tool cannot switch sessions"));
  }
  const coordinator = parent?.coordinator ?? sessionCoordinators.get(sessionId) ?? testCoordinator;
  if (!coordinator && process.env.HECATOS_MANAGED_BRAIN !== "1") return run();
  if (!coordinator) throw new StageCommitUnavailableError(toolCallId, new Error("managed Brain has no StageStore"));
  assertSessionExecution(sessionId);
  callInstanceId ??= parent?.toolCallId === toolCallId ? parent.callInstanceId : undefined;
  callInstanceId ??= latestToolInvocation(await coordinator.readStages(sessionId, "main"), toolCallId)?.id;
  parent?.execution?.assertReady();
  const current: ToolStageContext = { sessionId, callInstanceId, branchId: "main", toolCallId, coordinator, execution: parent ? parent.execution : sessionExecution.get(sessionId) };
  return context.run(current, async () => {
    try {
      const value = await run();
      if (current.blockedError) throw current.blockedError;
      return value;
    } catch (error) {
      if (parent && current.blockedError) parent.blockedError = current.blockedError;
      if (current.blockedError) throw current.blockedError;
      throw error;
    }
  });
}

export interface NodeRuntimeBinding { nodeId?: string; supervisorBootId?: string; executorGeneration?: string; taskId?: string; readonlyTicket?: string; executionTicket?: string; routeBindingRef?: string }
export async function commitNodeRequest(node: string, targetUrl: string, pathname: string, serializedBody: string, journalEpoch?: string, runtime?: NodeRuntimeBinding): Promise<string | undefined> {
  if (!isManagedBrain() || (!JOURNALED_MUTATION_PATHS.has(pathname) && !runtime?.readonlyTicket && !runtime?.executionTicket)) return;
  const operationRef = randomUUID();
  await commitToolStage("node_request", { node, targetUrl, pathname, method: "POST", serializedBody,
    ...(journalEpoch === undefined ? {} : { journalEpoch }), ...(runtime ?? {}) }, operationRef);
  const current = context.getStore();
  if (current) current.lastOperationRef = operationRef;
  return operationRef;
}

/**
 * Release a committed node_request stage that aborted strictly before HTTP dispatch.
 * Commits directly via coordinator.commit (not commitToolStage) so current.blockedError
 * is never latched; store/execution errors propagate so callers fail closed.
 */
export const UNDISPATCHED_RELEASE_CAPABILITY = "undispatched-release-v1";

export async function releaseUndispatchedNodeRequest(operationRef: string, reason?: string): Promise<boolean> {
  if (!isManagedBrain()) return false;
  const current = context.getStore();
  if (!current?.coordinator) return false;
  assertManagedExecution();
  const exec = current.execution ?? sessionExecution.get(current.sessionId);
  if (exec?.capabilities) {
    const caps = exec.capabilities();
    if (!caps || !caps.includes(UNDISPATCHED_RELEASE_CAPABILITY)) return false;
  } else if (exec?.activationId !== undefined) {
    return false;
  }
  await current.coordinator.commit(
    current.sessionId,
    current.branchId,
    "context_change",
    {
      action: "node_request_not_dispatched",
      operationRef,
      dispatchState: "aborted_before_dispatch",
      ...(reason ? { reason } : {}),
    },
    undefined,
    `${operationRef}:not_dispatched`,
  );
  if (current.lastOperationRef === operationRef) current.lastOperationRef = undefined;
  return true;
}

/** Commit one effect phase under the currently executing, validated tool call. */
export async function commitToolStage(kind: StageKind, payload: unknown, stageId: string = randomUUID()): Promise<void> {
  if (!isManagedBrain()) return;
  const current = context.getStore();
  if (!current) throw new StageCommitUnavailableError(stageId, new Error("effect has no managed tool context"));
  assertManagedExecution();
  if (current.blockedError) throw current.blockedError;
  try {
    await current.coordinator.commit(current.sessionId, current.branchId, kind, {
      toolCallId: current.toolCallId,
      ...(current.callInstanceId ? { callInstanceId: current.callInstanceId } : {}),
      ...payload as Record<string, unknown>,
    }, undefined, stageId);
  } catch (error) {
    current.blockedError = error;
    throw error;
  }
}

/** Commit a branch-level retention_hold change fenced by the session's active execution capability. */
export async function commitSessionRetentionHold(sessionId: string, holdId: string, active: boolean): Promise<void> {
  if (isDirectGatewayExecution()) return;
  const coordinator = sessionCoordinators.get(sessionId);
  if (!coordinator) return;
  assertSessionExecution(sessionId);
  await coordinator.commit(sessionId, "main", "context_change", {
    action: "retention_hold",
    holdId,
    active,
  });
}

export function isNodeEffectPath(pathname: string): boolean {
  return JOURNALED_MUTATION_PATHS.has(pathname);
}

/** Provider IDs may repeat; native business identities belong to an invocation. */
export function managedNativeCallId(fallback: string): string {
  const value = context.getStore();
  return value?.callInstanceId ? nativeInvocationId(value.callInstanceId) : fallback;
}

import { isAbsolute } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  deactivateManagedGatewaySession,
  hasActiveGatewayActivityForSession,
  restoreManagedGatewayReservations,
} from "../node-gateway.ts";
import { DEFAULT_BASE_PROMPT, SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE } from "../hecatos-context.ts";
import { isInternalSessionId, isSubagentSessionId } from "../subagents/types.ts";
import type { AppliedFeed } from "./applied-feed.ts";
import type {
  BrainLeadership,
  BrainRecoveryView,
  BrainSessionInfo,
  DeleteSessionResult,
} from "./http-stage-store.ts";
import type { LlmProvider } from "./llm-provider.ts";
import { sessionIsRecovering } from "./managed-runtime.ts";
import { isMcpExecSessionInFlight, isMcpInternalSessionId, OperatorInputError } from "./mcp-fencing.ts";
import { isValidProviderId } from "./provider-management.ts";
import type { ReplicaRuntime } from "./replica-runtime.ts";
import { StageCommitUnavailableError, StageConflictError, type QueueView } from "./stage-store.ts";
import type { BrainHostOptions, HostedSession } from "./host.ts";

export const DEFAULT_HOST_TOOLS = [
  "node_exec", "node_read", "node_image", "node_video", "node_image_model", "node_video_model",
  "node_write", "node_edit", "node_session", "node_bg", "node_fs", "node_upload", "node_download",
  "node_transfer", "node_list", "node_update", "node_status", "session_wait", "node_recover", "subagent", "session_plan",
];
export const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const RUNTIME_SETTINGS_SESSION_ID = "runtime:settings";

export function isUserSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === "string" &&
    sessionId.length > 0 &&
    !isInternalSessionId(sessionId) &&
    !isSubagentSessionId(sessionId) &&
    !sessionId.startsWith("subagent-")
  );
}

export function validateSessionTitle(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error("title must be text or null");
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("title cannot contain control characters");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (Array.from(trimmed).length > 80) {
    throw new Error("title must be 80 characters or fewer");
  }
  return trimmed;
}

export interface DefaultModelRef {
  provider: string;
  id: string;
}

const IMAGE_MODEL_ID_RE = /(?:^|[-_/])(?:image|imagen|dall-e|flux|midjourney|banana)(?:[-_/]|$)/i;
const FORBIDDEN_DEFAULT_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_MODEL_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function isImageGenerationModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  const slashIdx = trimmed.lastIndexOf("/");
  const base = (slashIdx >= 0 && slashIdx + 1 < trimmed.length ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase();
  return base.length > 0 && IMAGE_MODEL_ID_RE.test(base);
}

export function pickPreferredFallbackModel<T extends { id: string }>(models: readonly T[]): T | undefined {
  return models.find((model) => !isImageGenerationModelId(model.id)) ?? models[0];
}

export function tryParseDefaultModelRef(
  raw: unknown,
): { ok: true; value: DefaultModelRef | null } | { ok: false } {
  if (raw === null) return { ok: true, value: null };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return { ok: false };
  if (!Object.hasOwn(raw, "provider") || !Object.hasOwn(raw, "id")) return { ok: false };
  const rawProvider = (raw as Record<string, unknown>).provider;
  const rawId = (raw as Record<string, unknown>).id;
  if (typeof rawProvider !== "string" || typeof rawId !== "string") return { ok: false };
  if (DEFAULT_MODEL_CONTROL_CHAR_RE.test(rawProvider) || DEFAULT_MODEL_CONTROL_CHAR_RE.test(rawId)) {
    return { ok: false };
  }
  const provider = rawProvider.trim();
  const id = rawId.trim();
  if (!isValidProviderId(provider)) return { ok: false };
  if (id.length === 0 || id.length > 256 || FORBIDDEN_DEFAULT_MODEL_KEYS.has(id)) {
    return { ok: false };
  }
  return { ok: true, value: { provider, id } };
}

export function parseDefaultModelRef(raw: unknown): DefaultModelRef | null {
  const parsed = tryParseDefaultModelRef(raw);
  if (!parsed.ok) throw new OperatorInputError("invalid_default_model");
  return parsed.value;
}

export function sameDefaultModelRef(a: DefaultModelRef | null, b: DefaultModelRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.provider === b.provider && a.id === b.id;
}

export interface HostLifecycleState {
  evictingHot?: Promise<string[]>;
  compacting?: Promise<void>;
  lastCompactedTerm: number;
}

export interface HostLifecycleContext {
  readonly cwd: string;
  readonly options: BrainHostOptions;
  readonly runtime: ReplicaRuntime;
  readonly sessions: Map<string, HostedSession>;
  readonly sessionCatalog: Map<string, BrainSessionInfo>;
  readonly loadingSessions: Map<string, Promise<HostedSession>>;
  readonly sessionLastActive: Map<string, number>;
  readonly sessionSubscribers: Map<string, number>;
  readonly activeSessionOps: Map<string, number>;
  readonly deletingSessions: Set<string>;
  readonly deletedPublishClaims: Map<string, string>;
  readonly closingSubagents: Set<string>;
  readonly recoveringBySession: Map<string, Promise<void>>;
  readonly subagentErrors: Map<string, unknown>;
  readonly pendingSubagentRetireHints: Map<string, unknown>;
  readonly appliedFeed: AppliedFeed;
  readonly state: HostLifecycleState;
  isStopped(): boolean;
  getIncarnationEpoch(): number;
  claimSessionDeletedPublish(sessionId: string, activationId: string): boolean;
  clearSessionDeletedClaim(sessionId: string): void;
  touchSession(sessionId: string): void;
  syncCatalogConfig(sessionId: string, config: Record<string, any>, branchId?: string): void;
  nextSequence(sessionId: string): number;
  resolveLlmProvider(): Promise<LlmProvider>;
  getDefaultModelRef?(): Promise<DefaultModelRef | null>;
  buildSession(view: BrainRecoveryView, token: string): Promise<HostedSession>;
  activate(hosted: HostedSession, takeover: boolean, options?: { queueKnownEmpty?: boolean }): Promise<void>;
  publish(event: unknown): void;
  report(error: unknown, sessionId?: string): void;
  maybeUpgradeFromReadOnly(leadership?: BrainLeadership): void;
}

export function hotUserSessionCount(sessions: ReadonlyMap<string, HostedSession>): number {
  let count = 0;
  for (const sid of sessions.keys()) {
    if (!isInternalSessionId(sid) && !isSubagentSessionId(sid) && !sid.startsWith("subagent-")) {
      count++;
    }
  }
  return count;
}

export async function withSessionPin<T>(
  ctx: Pick<HostLifecycleContext, "activeSessionOps" | "touchSession">,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  ctx.touchSession(sessionId);
  ctx.activeSessionOps.set(sessionId, (ctx.activeSessionOps.get(sessionId) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const remaining = (ctx.activeSessionOps.get(sessionId) ?? 1) - 1;
    if (remaining <= 0) ctx.activeSessionOps.delete(sessionId);
    else ctx.activeSessionOps.set(sessionId, remaining);
    ctx.touchSession(sessionId);
  }
}

export function isHotSessionSafeToUnload(
  ctx: Pick<
    HostLifecycleContext,
    "deletingSessions" | "loadingSessions" | "activeSessionOps" | "recoveringBySession" | "sessionSubscribers"
  >,
  id: string,
  hosted: HostedSession,
): boolean {
  if (isInternalSessionId(id) || isSubagentSessionId(id) || id.startsWith("subagent-")) return false;
  if (ctx.deletingSessions.has(id) || ctx.loadingSessions.has(id)) return false;
  if ((ctx.activeSessionOps.get(id) ?? 0) > 0) return false;
  if (hosted.session.isStreaming || hosted.activating || hosted.dismissing || hosted.compacting || hosted.draining || hosted.receiptBlocked) return false;
  if (sessionIsRecovering(id) || ctx.recoveringBySession.has(id)) return false;
  if ((ctx.sessionSubscribers.get(id) ?? 0) > 0) return false;
  if (hasActiveGatewayActivityForSession(id)) return false;
  return true;
}

function isQueueKnownEmpty(queue: QueueView | undefined): boolean {
  return Boolean(
    queue &&
      Array.isArray(queue.steer) &&
      queue.steer.length === 0 &&
      Array.isArray(queue.followUp) &&
      queue.followUp.length === 0 &&
      Array.isArray(queue.nextTurn) &&
      queue.nextTurn.length === 0 &&
      Array.isArray(queue.events) &&
      queue.events.length === 0,
  );
}

export async function ensureHostSessionLoaded(
  ctx: HostLifecycleContext,
  sessionId: string,
): Promise<HostedSession> {
  if (ctx.deletingSessions.has(sessionId)) {
    throw new StageConflictError(`session "${sessionId}" is being deleted`);
  }
  const inflight = ctx.loadingSessions.get(sessionId);
  if (inflight) return inflight;
  const existing = ctx.sessions.get(sessionId);
  if (existing) {
    ctx.touchSession(sessionId);
    return existing;
  }
  ctx.runtime.assertExecution();
  if (sessionId.startsWith("runtime:") || sessionId.startsWith("mcp:")) {
    throw new Error("unknown session");
  }
  const epoch = ctx.getIncarnationEpoch();
  const token = ctx.runtime.ownerToken;
  if (!token) throw new StageCommitUnavailableError("host-activation", new Error("Host activation is unavailable"));
  const task = (async () => {
    let view: BrainRecoveryView;
    try {
      view = await ctx.options.store.recoveryView(sessionId);
    } catch (error) {
      if (error instanceof StageCommitUnavailableError || error instanceof StageConflictError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (/unknown session/i.test(msg)) {
        throw new Error("unknown session");
      }
      throw new StageCommitUnavailableError(`load-session:${sessionId}`, error);
    }
    if (ctx.isStopped() || epoch !== ctx.getIncarnationEpoch() || ctx.runtime.ownerToken !== token) {
      throw new StageCommitUnavailableError("host-incarnation", new Error("Host changed while loading cold session"));
    }
    if (ctx.deletingSessions.has(sessionId)) {
      throw new StageConflictError(`session "${sessionId}" is being deleted`);
    }
    const already = ctx.sessions.get(sessionId);
    if (already) {
      ctx.touchSession(sessionId);
      return already;
    }
    ctx.syncCatalogConfig(sessionId, view.config, view.branchId);
    const hosted = await ctx.buildSession(view, token);
    if (
      ctx.isStopped() ||
      epoch !== ctx.getIncarnationEpoch() ||
      ctx.runtime.ownerToken !== token ||
      ctx.deletingSessions.has(sessionId) ||
      ctx.sessions.get(sessionId) !== hosted
    ) {
      disposeSingleHostSession(ctx, sessionId, hosted);
      if (ctx.deletingSessions.has(sessionId)) {
        throw new StageConflictError(`session "${sessionId}" is being deleted`);
      }
      throw new StageCommitUnavailableError("host-incarnation", new Error("Host changed while loading cold session"));
    }
    restoreManagedGatewayReservations(sessionId, hosted.projection.stages, {
      activationId: ctx.runtime.activationId,
      complete: true,
      head: view.history.head,
    });
    await ctx.activate(hosted, false, { queueKnownEmpty: isQueueKnownEmpty(view.queue) });
    if (
      ctx.isStopped() ||
      epoch !== ctx.getIncarnationEpoch() ||
      ctx.runtime.ownerToken !== token ||
      ctx.deletingSessions.has(sessionId) ||
      ctx.sessions.get(sessionId) !== hosted
    ) {
      disposeSingleHostSession(ctx, sessionId, hosted);
      if (ctx.deletingSessions.has(sessionId)) {
        throw new StageConflictError(`session "${sessionId}" is being deleted`);
      }
      throw new StageCommitUnavailableError("host-incarnation", new Error("Host changed while activating cold session"));
    }
    ctx.touchSession(sessionId);
    const maxHot = ctx.options.maxHotSessions ?? 64;
    if (maxHot > 0 && hotUserSessionCount(ctx.sessions) > maxHot) {
      void evictIdleHostSessions(ctx);
    }
    return hosted;
  })().finally(() => {
    if (ctx.loadingSessions.get(sessionId) === task) {
      ctx.loadingSessions.delete(sessionId);
    }
  });
  ctx.loadingSessions.set(sessionId, task);
  return task;
}

/** Safely unload idle user sessions from Host RAM without deleting Raft history (P0-3). */
export async function evictIdleHostSessions(ctx: HostLifecycleContext): Promise<string[]> {
  if (ctx.state.evictingHot) return ctx.state.evictingHot;
  if (ctx.isStopped() || !ctx.runtime.executable || !ctx.runtime.ownerToken) return [];
  const token = ctx.runtime.ownerToken;
  const maxHot = ctx.options.maxHotSessions ?? 64;
  const idleMs = ctx.options.idleSessionUnloadMs ?? 15 * 60_000;
  const run = (async () => {
    const now = Date.now();
    const candidates: Array<{ id: string; hosted: HostedSession; lastActive: number }> = [];
    for (const [id, hosted] of ctx.sessions.entries()) {
      if (!isHotSessionSafeToUnload(ctx, id, hosted)) continue;
      candidates.push({ id, hosted, lastActive: ctx.sessionLastActive.get(id) ?? 0 });
    }
    candidates.sort((a, b) => a.lastActive - b.lastActive);
    const evicted: string[] = [];
    for (const { id, hosted, lastActive } of candidates) {
      if (ctx.isStopped() || !ctx.runtime.executable || ctx.runtime.ownerToken !== token) break;
      const overCap = maxHot > 0 && hotUserSessionCount(ctx.sessions) > maxHot;
      const idleExpired = idleMs > 0 && now - lastActive >= idleMs;
      if (!overCap && !idleExpired) continue;
      try {
        const q = await hosted.coordinator.readQueue(id, "main");
        const queueEmpty = q.steer.length === 0 && q.followUp.length === 0 && q.nextTurn.length === 0 && q.events.length === 0;
        if (!queueEmpty) continue;
      } catch {
        continue;
      }
      // Re-verify live safety flags, live lastActive timestamp, & cap after async readQueue.
      const liveLastActive = ctx.sessionLastActive.get(id) ?? lastActive;
      const stillOverCap = maxHot > 0 && hotUserSessionCount(ctx.sessions) > maxHot;
      const stillIdleExpired = idleMs > 0 && Date.now() - liveLastActive >= idleMs;
      if (!stillOverCap && !stillIdleExpired) continue;
      if (ctx.sessions.get(id) !== hosted || !isHotSessionSafeToUnload(ctx, id, hosted)) continue;
      disposeSingleHostSession(ctx, id, hosted);
      ctx.sessionLastActive.delete(id);
      evicted.push(id);
    }
    return evicted;
  })().finally(() => {
    if (ctx.state.evictingHot === run) ctx.state.evictingHot = undefined;
  });
  ctx.state.evictingHot = run;
  return run;
}

export async function deleteHostSession(
  ctx: HostLifecycleContext,
  sessionId: string,
): Promise<DeleteSessionResult> {
  ctx.runtime.assertExecution();
  const token = ctx.runtime.ownerToken!;
  if (isInternalSessionId(sessionId) || isSubagentSessionId(sessionId) || sessionId.startsWith("subagent-")) {
    throw new StageConflictError(`cannot delete internal or subagent session "${sessionId}"`);
  }
  if (!ctx.options.store.deleteSession) {
    throw new StageConflictError("stage store does not support user session deletion");
  }
  for (const info of ctx.sessionCatalog.values()) {
    if (
      isSubagentSessionId(info.sessionId) &&
      info.config?.subagent?.parentSessionId === sessionId &&
      info.config?.subagent?.state !== "retired"
    ) {
      throw new StageConflictError(`cannot delete session "${sessionId}" with non-retired child subagents`);
    }
  }
  if (
    ctx.loadingSessions.has(sessionId) ||
    (ctx.activeSessionOps.get(sessionId) ?? 0) > 0 ||
    sessionIsRecovering(sessionId) ||
    ctx.recoveringBySession.has(sessionId) ||
    hasActiveGatewayActivityForSession(sessionId)
  ) {
    throw new StageConflictError(`cannot delete active, loading, or recovering session "${sessionId}"`);
  }
  const hosted = ctx.sessions.get(sessionId);
  if (hosted) {
    if (
      hosted.session.isStreaming ||
      hosted.activating ||
      hosted.dismissing ||
      hosted.compacting ||
      hosted.draining ||
      hosted.receiptBlocked
    ) {
      throw new StageConflictError(`cannot delete active or recovering session "${sessionId}"`);
    }
  }
  if (ctx.deletingSessions.has(sessionId)) {
    throw new StageConflictError(`session "${sessionId}" is already being deleted`);
  }
  const epoch = ctx.getIncarnationEpoch();
  ctx.deletingSessions.add(sessionId);
  try {
    const result = await ctx.options.store.deleteSession(sessionId, token, "main");
    if (ctx.isStopped() || epoch !== ctx.getIncarnationEpoch() || ctx.runtime.ownerToken !== token) {
      return result;
    }
    if (result.deleted) {
      const current = ctx.sessions.get(sessionId);
      if (current) disposeSingleHostSession(ctx, sessionId, current);
      ctx.sessionCatalog.delete(sessionId);
      ctx.sessionLastActive.delete(sessionId);
      ctx.appliedFeed.noteDeletedSession(sessionId);
      const activationId = ctx.runtime.activationId;
      if (
        ctx.runtime.executable &&
        activationId &&
        ctx.claimSessionDeletedPublish(sessionId, activationId)
      ) {
        ctx.publish({
          type: "session_deleted",
          clusterId: ctx.runtime.leadership?.clusterId,
          leadership: activationId,
          sessionId,
          sequence: ctx.nextSequence(sessionId),
        });
      }
    }
    return result;
  } finally {
    if (epoch === ctx.getIncarnationEpoch()) {
      ctx.deletingSessions.delete(sessionId);
    }
  }
}

export async function pruneExcessUserSessions(
  ctx: HostLifecycleContext,
  sessions: BrainSessionInfo[],
  token: string,
): Promise<void> {
  const cap = ctx.options.maxUserSessions ?? 200;
  if (
    cap <= 0 ||
    !ctx.options.store.deleteSession ||
    !ctx.runtime.leadership?.capabilities?.includes("context-compaction-v1")
  ) {
    return;
  }
  const userSessions = sessions.filter(
    (item) => !isInternalSessionId(item.sessionId) && !isSubagentSessionId(item.sessionId) && !item.sessionId.startsWith("subagent-"),
  );
  if (userSessions.length <= cap) return;
  const sorted = [...userSessions].sort((a, b) => {
    const aTs = a.summary?.updatedAt ?? a.summary?.createdAt ?? ctx.sessionLastActive.get(a.sessionId) ?? 0;
    const bTs = b.summary?.updatedAt ?? b.summary?.createdAt ?? ctx.sessionLastActive.get(b.sessionId) ?? 0;
    return aTs !== bTs ? aTs - bTs : a.sessionId.localeCompare(b.sessionId);
  });
  let excess = userSessions.length - cap;
  for (const item of sorted) {
    if (excess <= 0) break;
    if (ctx.isStopped() || !ctx.runtime.executable || ctx.runtime.ownerToken !== token) break;
    const sid = item.sessionId;
    if ((ctx.sessionSubscribers.get(sid) ?? 0) > 0) continue;
    if (
      item.summary &&
      (item.summary.hasPendingQueue ||
        item.summary.hasOpenToolCall ||
        item.summary.needsContinuation ||
        Boolean(item.summary.hasActiveHold || item.summary.hasActiveBgWatcher))
    ) {
      continue;
    }
    const hot = ctx.sessions.get(sid);
    if (hot && !isHotSessionSafeToUnload(ctx, sid, hot)) continue;
    try {
      const res = await deleteHostSession(ctx, sid);
      if (res.deleted) excess--;
    } catch {
      // Best-effort auto-prune; skip sessions rejected by FSM safety gates.
    }
  }
}

/** Capture runtime/config synchronously, with the same clock as SSE events. */
export function captureHostSessionState(
  ctx: Pick<HostLifecycleContext, "sessions" | "runtime" | "nextSequence">,
  sessionId: string,
  branchHead?: number,
  fallbackConfig?: Record<string, any>,
) {
  const hosted = ctx.sessions.get(sessionId);
  const activationId = ctx.runtime.activationId;
  if (!ctx.runtime.executable || !activationId) throw new Error("Host activation is unavailable");
  if (hosted && branchHead !== undefined && hosted.projection.index !== branchHead) {
    throw new Error("session projection changed during snapshot; retry the view");
  }
  const head = branchHead ?? hosted?.projection.index ?? 0;
  const effectiveConfig = hosted?.projection.config ?? fallbackConfig ?? {};
  const subUnresolved = effectiveConfig?.subagent?.state === "unresolved";
  return {
    sessionId,
    index: head,
    config: effectiveConfig,
    viewStamp: { sessionId, activationId, branchHead: head, runtimeSeq: ctx.nextSequence(sessionId) },
    runtime: {
      isStreaming: hosted?.session.isStreaming ?? false,
      recovering: sessionIsRecovering(sessionId) || subUnresolved,
      model: hosted?.session.model ?? effectiveConfig.model,
      thinkingLevel: hosted?.session.thinkingLevel ?? effectiveConfig.thinkingLevel,
      activeTools: hosted?.session.getActiveToolNames() ?? (Array.isArray(effectiveConfig.tools) ? [...effectiveConfig.tools] : []),
    },
  };
}

/** Best-effort bounded FSM compaction of retired subagents and old-term retired host records. */
export async function compactEligibleHostHistory(ctx: HostLifecycleContext): Promise<void> {
  if (ctx.state.compacting) return ctx.state.compacting;
  if (ctx.isStopped() || !ctx.runtime.executable || !ctx.runtime.ownerToken) {
    return;
  }
  const leadership = ctx.runtime.leadership;
  const caps = leadership?.capabilities;
  ctx.maybeUpgradeFromReadOnly(leadership);
  const supportsCompaction = Boolean(caps?.includes("host-lease-v1") || caps?.includes("nodes-registry-v1"));
  if (!ctx.options.store.compactHistory || !supportsCompaction) {
    return;
  }
  const token = ctx.runtime.ownerToken;
  const currentTerm = ctx.runtime.leadership?.term ?? 0;
  ctx.state.compacting = (async () => {
    try {
      const sessions = await ctx.options.store.listSessions();
      if (ctx.isStopped() || ctx.runtime.ownerToken !== token || !ctx.runtime.executable) return;
      const candidates: string[] = [];
      for (const item of sessions) {
        if (isSubagentSessionId(item.sessionId) && item.config?.subagent?.state === "retired") {
          candidates.push(item.sessionId);
        } else if (
          isMcpInternalSessionId(item.sessionId) &&
          !isMcpExecSessionInFlight(item.sessionId)
        ) {
          candidates.push(item.sessionId);
        }
      }
      const needTermPrune = currentTerm > 0 && currentTerm > ctx.state.lastCompactedTerm;
      if (candidates.length > 0 || needTermPrune) {
        await ctx.options.store.compactHistory!(
          {
            ...(candidates.length > 0 ? { sessionIds: candidates } : {}),
            ...(needTermPrune ? { minRetainedTerm: currentTerm } : {}),
          },
          token,
        );
        if (currentTerm > ctx.state.lastCompactedTerm) {
          ctx.state.lastCompactedTerm = currentTerm;
        }
      }
      await pruneExcessUserSessions(ctx, sessions, token);
      await evictIdleHostSessions(ctx);
    } catch (error) {
      // Best-effort housekeeping; FSM re-verifies all eligibility rules deterministically.
      if (
        !ctx.isStopped() &&
        ctx.runtime.executable &&
        ctx.runtime.ownerToken === token &&
        !(error instanceof StageCommitUnavailableError)
      ) {
        ctx.report(error);
      }
    }
  })().finally(() => {
    ctx.state.compacting = undefined;
  });
  return ctx.state.compacting;
}

export async function resolveHostSessionModel(
  llmProvider: LlmProvider,
  config: Record<string, any>,
  defaultModelRef?: DefaultModelRef | null,
): Promise<Model<Api> | undefined> {
  if (config.model && typeof config.model === "object") {
    const m = config.model;
    if (typeof m.provider === "string" && typeof m.id === "string") {
      const lookedUp = llmProvider.getModel(m.provider, m.id);
      if (lookedUp) return lookedUp;
      if (typeof m.api === "string" && m.api) return m as Model<Api>;
      throw new Error(`requested remote model ${m.provider}/${m.id} is unavailable`);
    }
  }
  if (config.modelRef && typeof config.modelRef === "object") {
    const lookedUp = llmProvider.getModel(config.modelRef.provider, config.modelRef.id);
    if (!lookedUp) throw new Error("requested remote model is unavailable");
    return lookedUp;
  }
  const available = await llmProvider.listAvailableModels();
  if (defaultModelRef) {
    const configured = available.find(
      (model) => model.provider === defaultModelRef.provider && model.id === defaultModelRef.id,
    );
    if (configured) return configured;
  }
  return pickPreferredFallbackModel(available) ?? pickPreferredFallbackModel(llmProvider.listModels());
}

export async function createHostSessionNow(
  ctx: HostLifecycleContext,
  config: Record<string, any>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  ctx.runtime.assertExecution();
  if (signal?.aborted) return sessionId;
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.trim() !== sessionId ||
    /[\x00-\x1f\x7f]/.test(sessionId)
  ) {
    throw new Error("invalid sessionId: must not be empty, have leading/trailing whitespace, or contain control characters");
  }
  if (sessionId.startsWith("runtime:") || sessionId.startsWith("mcp:")) throw new Error("internal session namespace is reserved");
  if (ctx.deletingSessions.has(sessionId)) throw new StageConflictError(`session "${sessionId}" is being deleted`);
  if (ctx.sessions.has(sessionId) || ctx.sessionCatalog.has(sessionId)) throw new Error("session already exists");
  const epoch = ctx.getIncarnationEpoch();
  const token = ctx.runtime.ownerToken!;
  // Resolve and validate the model BEFORE persisting the session to Raft
  // so an invalid or model-less createSession call never leaves behind an orphaned session.
  const llmProvider = await ctx.resolveLlmProvider();
  const hasExplicitModel = Boolean(
    (config?.model &&
      typeof config.model === "object" &&
      typeof config.model.provider === "string" &&
      typeof config.model.id === "string") ||
      (config?.modelRef && typeof config.modelRef === "object"),
  );
  const defaultModelRef = !hasExplicitModel && ctx.getDefaultModelRef ? await ctx.getDefaultModelRef() : null;
  ctx.runtime.assertExecution();
  if (ctx.runtime.ownerToken !== token) {
    throw new StageCommitUnavailableError("host-incarnation", new Error("Host changed during session creation"));
  }
  const resolvedModel = await resolveHostSessionModel(llmProvider, config, defaultModelRef);
  if (!resolvedModel) throw new Error("managed session needs an available model before execution");
  const cwd = config.cwd ?? ctx.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("committed session cwd must be an absolute project identity");
  const isSubagent = isSubagentSessionId(sessionId);
  const configuredTools: string[] = Array.isArray(config.tools) ? config.tools : DEFAULT_HOST_TOOLS;
  const sessionTools = [...new Set(isSubagent ? configuredTools.filter((t) => t !== "subagent" && t !== "session_plan") : configuredTools)];
  if (config.thinkingLevel !== undefined && !VALID_THINKING_LEVELS.has(config.thinkingLevel)) {
    throw new Error("invalid thinking level");
  }
  const normalizedTitle = Object.hasOwn(config, "title") ? validateSessionTitle(config.title) : undefined;
  const thinkingLevel = resolvedModel.reasoning ? (config.thinkingLevel ?? "off") : "off";
  const initialDraft: Record<string, any> = {
    ...config,
    cwd,
    model: resolvedModel,
    thinkingLevel,
    tools: sessionTools,
    systemPrompt: config.systemPrompt ?? (isSubagent
      ? `${DEFAULT_BASE_PROMPT}\n\n${SUBAGENT_UNTRUSTED_REMOTE_DATA_RULE}`
      : DEFAULT_BASE_PROMPT),
    protocolVersion: 1,
    sdkVersion: "hecatos-native-1",
  };
  if (Object.hasOwn(config, "title")) {
    if (normalizedTitle === undefined) delete initialDraft.title;
    else initialDraft.title = normalizedTitle;
  }
  const initial: Record<string, any> = JSON.parse(JSON.stringify(initialDraft));
  if (ctx.deletingSessions.has(sessionId)) {
    throw new StageConflictError(`session "${sessionId}" is being deleted`);
  }
  const createLoadTask = (async () => {
    if (ctx.deletingSessions.has(sessionId)) {
      throw new StageConflictError(`session "${sessionId}" is being deleted`);
    }
    const createdInfo = await ctx.options.store.createSession(sessionId, initial, token);
    ctx.clearSessionDeletedClaim(sessionId);
    ctx.sessionCatalog.set(sessionId, structuredClone(createdInfo));
    const view = await ctx.options.store.recoveryView(sessionId);
    const hosted = await ctx.buildSession(view, token);
    if (isSubagent) {
      ctx.publish({
        type: "subagent_lifecycle",
        sessionId,
        parentSessionId: initial.subagent?.parentSessionId,
        state: "running",
      });
    }
    if (!signal?.aborted) await ctx.activate(hosted, false, { queueKnownEmpty: isQueueKnownEmpty(view.queue) });
    return hosted;
  })().finally(() => {
    if (ctx.loadingSessions.get(sessionId) === createLoadTask) {
      ctx.loadingSessions.delete(sessionId);
    }
  });
  ctx.loadingSessions.set(sessionId, createLoadTask);
  const hosted = await createLoadTask;
  if (
    !ctx.isStopped() &&
    !signal?.aborted &&
    epoch === ctx.getIncarnationEpoch() &&
    ctx.runtime.executable &&
    ctx.runtime.ownerToken === token &&
    Boolean(ctx.runtime.activationId) &&
    ctx.sessions.get(sessionId) === hosted &&
    isUserSessionId(sessionId)
  ) {
    ctx.publish({
      type: "session_created",
      clusterId: ctx.runtime.leadership?.clusterId,
      leadership: ctx.runtime.activationId,
      sessionId,
      config: {
        ...(typeof initial.title === "string" ? { title: initial.title } : {}),
        ...(resolvedModel
          ? { model: { provider: resolvedModel.provider, id: resolvedModel.id, name: resolvedModel.name } }
          : {}),
      },
    });
  }
  const maxHot = ctx.options.maxHotSessions ?? 64;
  if (!isSubagent && maxHot > 0 && hotUserSessionCount(ctx.sessions) > maxHot) {
    void evictIdleHostSessions(ctx);
  }
  return sessionId;
}

export function disposeSingleHostSession(
  ctx: Pick<
    HostLifecycleContext,
    "sessions" | "closingSubagents" | "recoveringBySession" | "subagentErrors" | "pendingSubagentRetireHints"
  >,
  id: string,
  hosted: HostedSession,
  options?: { preserveReservations?: boolean; clearTracking?: boolean },
): void {
  const preserveReservations = options?.preserveReservations ?? false;
  const clearTracking = options?.clearTracking ?? true;
  const isCurrent = ctx.sessions.get(id) === hosted;
  hosted.retire();
  if (hosted.receiptTimer) clearTimeout(hosted.receiptTimer);
  if (isCurrent) deactivateManagedGatewaySession(id, preserveReservations);
  hosted.unsubscribe();
  hosted.session.agent.abort();
  hosted.session.dispose();
  hosted.cleanupRegistrations();
  if (isCurrent) {
    ctx.sessions.delete(id);
    if (clearTracking) {
      ctx.closingSubagents.delete(id);
      ctx.recoveringBySession.delete(id);
      ctx.subagentErrors.delete(id);
      ctx.pendingSubagentRetireHints.delete(id);
    }
  }
}

export function disposeAllHostSessions(
  ctx: Pick<
    HostLifecycleContext,
    | "sessions"
    | "sessionCatalog"
    | "loadingSessions"
    | "sessionLastActive"
    | "deletingSessions"
    | "deletedPublishClaims"
    | "closingSubagents"
    | "recoveringBySession"
    | "subagentErrors"
    | "pendingSubagentRetireHints"
  >,
): void {
  for (const [id, hosted] of ctx.sessions) {
    hosted.retire();
    if (hosted.receiptTimer) clearTimeout(hosted.receiptTimer);
    deactivateManagedGatewaySession(id);
    hosted.unsubscribe();
    hosted.session.agent.abort();
    hosted.session.dispose();
    hosted.cleanupRegistrations();
  }
  ctx.sessions.clear();
  ctx.sessionCatalog.clear();
  ctx.loadingSessions.clear();
  ctx.sessionLastActive.clear();
  ctx.deletingSessions.clear();
  ctx.deletedPublishClaims.clear();
  ctx.closingSubagents.clear();
  ctx.recoveringBySession.clear();
  ctx.subagentErrors.clear();
  ctx.pendingSubagentRetireHints.clear();
}

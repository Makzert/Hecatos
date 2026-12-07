import { randomUUID } from "node:crypto";
import { sleep } from "../gateway/execution-policy.ts";
import { callNode, callNodeHostReconcileProbe, exitNodeRequestSignal, NodeHttpError } from "../gateway/node-client.ts";
import { getNode } from "../gateway/nodes-config.ts";
import {
  purgeSettledGatewaySession,
  restoreManagedGatewayReservations,
} from "../node-gateway.ts";
import type { BrainStageStore } from "./http-stage-store.ts";
import {
  JOURNALED_MUTATION_PATHS,
  withDirectGatewayContext,
  withNodeFenceToken,
} from "./managed-runtime.ts";
import { StageCoordinator } from "./stage-coordinator.ts";
import { StageCommitUnavailableError } from "./stage-store.ts";
import { toolInvocations } from "./tool-invocations.ts";

export const MCP_EXEC_SESSION_PREFIX = "runtime:mcp-exec:";
export const MCP_CTRL_SESSION_PREFIX = "runtime:mcp-ctrl:";
export const MCP_CTRL_COMPACTION_CAPABILITY = "mcp-ctrl-compaction-v1";

export function isMcpInternalSessionId(sessionId: string): boolean {
  return sessionId.startsWith(MCP_EXEC_SESSION_PREFIX) || sessionId.startsWith(MCP_CTRL_SESSION_PREFIX);
}

export function mcpNodeFromSessionId(sessionId: string): string {
  if (sessionId.startsWith(MCP_EXEC_SESSION_PREFIX)) return sessionId.slice(MCP_EXEC_SESSION_PREFIX.length);
  if (sessionId.startsWith(MCP_CTRL_SESSION_PREFIX)) return sessionId.slice(MCP_CTRL_SESSION_PREFIX.length);
  return sessionId;
}

export interface McpFencingHost {
  readonly options: {
    readonly store: BrainStageStore;
  };
  readonly runtime: {
    readonly ownerToken?: string;
    readonly activationId?: string;
    readonly fenceToken?: string;
    readonly leadership?: { readonly capabilities?: readonly string[] };
    readonly assertExecution: () => void;
    readonly assertBackendReady: () => Promise<void>;
  };
  markMcpSessionUnresolved?(sessionId: string): void;
  clearUnresolvedMcpSession?(sessionId: string): void;
}

export class OperatorInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorInputError";
  }
}

const TERMINAL_SUCCESS_STATUSES = new Set(["succeeded", "done", "completed"]);
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "error", "canceled", "timed_out", "killed"]);
const NON_JOURNALED_MUTATION_PATHS = new Set(["/job/cancel", "/bg/write", "/update"]);
const UNRESOLVED_PROBE_CONCURRENCY = 8;
const OPERATOR_CANCEL_POLL_DELAYS_MS = [100, 200, 400, 500, 500, 500, 500, 300];

function isOperatorReconcileRequest(reqItem: { stage: { payload: unknown } }): boolean {
  const payload = reqItem.stage.payload as Record<string, unknown> | undefined;
  return payload?.operatorReconcile === true;
}

export function createNodeEpochResolver(): (nodeName: string) => Promise<string | null> {
  const inFlight = new Map<string, Promise<string | null>>();
  return (nodeName: string): Promise<string | null> => {
    const cached = inFlight.get(nodeName);
    if (cached) return cached;
    const cfg = getNode(nodeName);
    if (!cfg) {
      const resolved = Promise.resolve(null);
      inFlight.set(nodeName, resolved);
      return resolved;
    }
    const probe = (async () => {
      try {
        const health = await exitNodeRequestSignal(() =>
          callNodeHostReconcileProbe(cfg, "/health", undefined, 5_000),
        );
        return typeof health?.journalEpoch === "string" && health.journalEpoch ? health.journalEpoch : "";
      } catch {
        return null;
      }
    })();
    inFlight.set(nodeName, probe);
    return probe;
  };
}

const inFlightMcpSessions = new Set<string>();
const perNodeLocks = new Map<string, Promise<void>>();

export function isMcpExecSessionInFlight(sessionId: string): boolean {
  return inFlightMcpSessions.has(sessionId);
}

export function markMcpExecSessionInFlight(sessionId: string): void {
  inFlightMcpSessions.add(sessionId);
}

export function unmarkMcpExecSessionInFlight(sessionId: string): void {
  inFlightMcpSessions.delete(sessionId);
}

/** Shared per-node serialization lock used by MCP tool execution, background retries, and operator reconcile. */
export async function withMcpNodeLock<T>(
  mcpSessionId: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("MCP request aborted");
  }
  const prev = perNodeLocks.get(mcpSessionId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const tail = prev.catch(() => {}).then(() => gate);
  perNodeLocks.set(mcpSessionId, tail);

  if (signal) {
    let abortedWhileWaiting = false;
    let onAbort!: () => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        abortedWhileWaiting = true;
        reject(signal.reason ?? new Error("MCP request aborted"));
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      await Promise.race([prev.catch(() => {}), abortPromise]);
    } catch (err) {
      release();
      if (perNodeLocks.get(mcpSessionId) === tail) {
        void tail.then(() => {
          if (perNodeLocks.get(mcpSessionId) === tail) perNodeLocks.delete(mcpSessionId);
        });
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (abortedWhileWaiting || signal.aborted) {
      release();
      if (perNodeLocks.get(mcpSessionId) === tail) perNodeLocks.delete(mcpSessionId);
      throw signal.reason ?? new Error("MCP request aborted");
    }
  } else {
    await prev.catch(() => {});
  }

  try {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("MCP request aborted");
    }
    return await run();
  } finally {
    release();
    if (perNodeLocks.get(mcpSessionId) === tail) perNodeLocks.delete(mcpSessionId);
  }
}

export type UnresolvedObservedStatus =
  | "unknown"
  | "running"
  | "not_found"
  | "epoch_mismatch"
  | "unreachable"
  | "malformed"
  | "node_missing";

export interface UnresolvedMcpEntry {
  sessionId: string;
  node: string;
  callInstanceId: string;
  toolCallId: string;
  toolName: string;
  commandId?: string;
  streamId?: string;
  commandSeq?: number;
  expectedEpoch?: string;
  observedStatus: UnresolvedObservedStatus;
}

export interface ReconcileMcpResult {
  reconciled: number;
  unresolved: number;
  unresolvedEntries: UnresolvedMcpEntry[];
}

export interface ParsedRequestProbeInfo {
  pathname: string;
  nodeName: string;
  expectedEpoch?: string;
  parseOk: boolean;
  nonJournaledValid: boolean;
  commandId?: string;
  streamId?: string;
  commandSeq?: number;
}

export function parseNodeRequestForReconcile(
  sessionId: string,
  payload: Record<string, any> | undefined,
): ParsedRequestProbeInfo {
  const pathname = typeof payload?.pathname === "string" ? payload.pathname : "";
  const nodeName = typeof payload?.node === "string" ? payload.node : mcpNodeFromSessionId(sessionId);
  const expectedEpoch = typeof payload?.journalEpoch === "string" ? payload.journalEpoch : undefined;
  let parsedBody: Record<string, unknown> | undefined;
  let parseOk = false;
  try {
    const raw = typeof payload?.serializedBody === "string" ? JSON.parse(payload.serializedBody) : undefined;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsedBody = raw as Record<string, unknown>;
      parseOk = true;
    }
  } catch {
    // Unparseable request body cannot be safely verified.
  }
  const commandId =
    typeof parsedBody?.commandId === "string" && parsedBody.commandId ? parsedBody.commandId : undefined;
  const streamId =
    typeof parsedBody?.streamId === "string" && parsedBody.streamId ? parsedBody.streamId : undefined;
  const commandSeq =
    typeof parsedBody?.commandSeq === "number" && Number.isInteger(parsedBody.commandSeq)
      ? parsedBody.commandSeq
      : undefined;
  const nonJournaledValid =
    parseOk &&
    NON_JOURNALED_MUTATION_PATHS.has(pathname) &&
    parsedBody?.commandId === undefined &&
    parsedBody?.commandSeq === undefined;
  return { pathname, nodeName, expectedEpoch, parseOk, nonJournaledValid, commandId, streamId, commandSeq };
}

export async function probeNodeRequestStatus(
  info: ParsedRequestProbeInfo,
  getNodeJournalEpoch: (nodeName: string) => Promise<string | null>,
): Promise<{
  terminal: boolean;
  isError: boolean;
  label: string;
  observedStatus?: UnresolvedObservedStatus;
}> {
  if (info.pathname && !JOURNALED_MUTATION_PATHS.has(info.pathname)) {
    return { terminal: true, isError: false, label: "readonly_skipped" };
  }
  if (info.nonJournaledValid) {
    return { terminal: true, isError: true, label: "non_journaled_interrupted" };
  }
  if (!info.commandId) {
    return { terminal: false, isError: true, label: "malformed", observedStatus: "malformed" };
  }
  const cfg = getNode(info.nodeName);
  if (!cfg) {
    return { terminal: false, isError: true, label: "node_missing", observedStatus: "node_missing" };
  }
  if (info.expectedEpoch) {
    const liveEpoch = await getNodeJournalEpoch(info.nodeName);
    if (liveEpoch === null) {
      return { terminal: false, isError: true, label: "unreachable", observedStatus: "unreachable" };
    }
    if (!liveEpoch || liveEpoch !== info.expectedEpoch) {
      return { terminal: false, isError: true, label: "epoch_mismatch", observedStatus: "epoch_mismatch" };
    }
  }
  try {
    const res = await exitNodeRequestSignal(() =>
      callNodeHostReconcileProbe(
        cfg,
        "/command/status",
        {
          commandId: info.commandId,
          ...(info.streamId ? { streamId: info.streamId } : {}),
          ...(info.commandSeq !== undefined ? { commandSeq: info.commandSeq } : {}),
        },
        5_000,
      ),
    );
    const st = typeof res?.status === "string" ? res.status : "";
    if (TERMINAL_SUCCESS_STATUSES.has(st)) {
      return { terminal: true, isError: false, label: st };
    }
    if (TERMINAL_FAILURE_STATUSES.has(st)) {
      return { terminal: true, isError: true, label: st };
    }
    if (st === "unknown") {
      // Strictly preserve I1/I5/I7: NEVER unilaterally fabricate "failed" for an unknown command!
      // Operator must confirm via POST /mcp/reconcile.
      return { terminal: false, isError: true, label: "unknown", observedStatus: "unknown" };
    }
    // "running", "accepted", or any non-terminal state: MUST keep slot fenced!
    return { terminal: false, isError: false, label: st || "running", observedStatus: "running" };
  } catch (err) {
    if (err instanceof NodeHttpError && err.status === 404) {
      return { terminal: false, isError: true, label: "not_found", observedStatus: "not_found" };
    }
    return { terminal: false, isError: true, label: "unreachable", observedStatus: "unreachable" };
  }
}

/**
 * Automatic server-side MCP slot reconciler: probes ALL open mutating node_requests
 * in a `runtime:mcp-exec:<node>` session against `/health` (journalEpoch check) and
 * `/command/status` (detached from any caller AbortSignal).
 *
 * Strictly obeys I1/I5/I7: NEVER sends mutating `/command/reconcile` automatically and
 * NEVER releases a Raft `commandSlotIndex` slot while any remote command is `unknown`,
 * `running`, `accepted`, `404`, `epoch_mismatch`, or `unreachable`.
 */
export async function reconcileMcpExecSession(
  sessionId: string,
  store: BrainStageStore,
  ownerToken: string,
  options: { assertReady?: () => void; activationId?: string } = {},
): Promise<ReconcileMcpResult> {
  if (!isMcpInternalSessionId(sessionId)) {
    return { reconciled: 0, unresolved: 0, unresolvedEntries: [] };
  }
  let view;
  try {
    view = await store.recoveryView(sessionId);
  } catch {
    purgeSettledGatewaySession(sessionId);
    return { reconciled: 0, unresolved: 0, unresolvedEntries: [] };
  }
  const open = toolInvocations(view.stages).filter((inv) => !inv.result);
  if (open.length === 0) {
    purgeSettledGatewaySession(sessionId);
    return { reconciled: 0, unresolved: 0, unresolvedEntries: [] };
  }

  options.assertReady?.();
  const coordinator = new StageCoordinator(store, ownerToken);
  coordinator.observeCommittedHead(sessionId, "main", view.history.head);

  const getNodeJournalEpoch = createNodeEpochResolver();

  let reconciled = 0;
  let unresolved = 0;
  const unresolvedEntries: UnresolvedMcpEntry[] = [];

  for (const inv of open) {
    const primaryRequests = inv.requests.filter((reqItem) => !isOperatorReconcileRequest(reqItem));
    if (primaryRequests.length === 0) {
      // Crashed between tool_call and node_request: close cleanly as not_dispatched.
      await coordinator.commit(
        sessionId,
        "main",
        "tool_result",
        {
          toolCallId: inv.toolCallId,
          callInstanceId: inv.id,
          toolName: inv.toolName ?? "mcp",
          isError: true,
          details: { decision: "cancel", dispatchState: "not_dispatched", mcpSlotReconciler: true },
        },
        undefined,
        `${sessionId}:reconcile-cancel:${inv.id}`,
      );
      reconciled++;
      continue;
    }

    let allTerminal = true;
    let anyError = false;
    const probeStatuses: string[] = [];
    let blockingInfo: ParsedRequestProbeInfo | undefined;
    let blockingStatus: UnresolvedObservedStatus = "unknown";

    for (const reqItem of primaryRequests) {
      const payload = reqItem.stage.payload as Record<string, any> | undefined;
      const info = parseNodeRequestForReconcile(sessionId, payload);
      const probe = await probeNodeRequestStatus(info, getNodeJournalEpoch);
      if (probe.terminal) {
        probeStatuses.push(probe.label);
        if (probe.isError) anyError = true;
        continue;
      }
      allTerminal = false;
      blockingInfo = info;
      blockingStatus = probe.observedStatus ?? "unknown";
      break;
    }

    if (!allTerminal) {
      unresolved++;
      unresolvedEntries.push({
        sessionId,
        node: blockingInfo?.nodeName ?? mcpNodeFromSessionId(sessionId),
        callInstanceId: inv.id,
        toolCallId: inv.toolCallId,
        toolName: inv.toolName ?? "mcp",
        ...(blockingInfo?.commandId ? { commandId: blockingInfo.commandId } : {}),
        ...(blockingInfo?.streamId ? { streamId: blockingInfo.streamId } : {}),
        ...(blockingInfo?.commandSeq !== undefined ? { commandSeq: blockingInfo.commandSeq } : {}),
        ...(blockingInfo?.expectedEpoch ? { expectedEpoch: blockingInfo.expectedEpoch } : {}),
        observedStatus: blockingStatus,
      });
      continue;
    }

    options.assertReady?.();
    await coordinator.commit(
      sessionId,
      "main",
      "tool_result",
      {
        toolCallId: inv.toolCallId,
        callInstanceId: inv.id,
        toolName: inv.toolName ?? "mcp",
        isError: anyError,
        details: {
          reconciled: true,
          mcpSlotReconciler: true,
          probeStatuses,
        },
      },
      undefined,
      `${sessionId}:reconcile-result:${inv.id}`,
    );
    reconciled++;
  }

  // Synchronize local gateway command-lane reservations to eliminate pendingTickets leaks.
  if (unresolved === 0) {
    purgeSettledGatewaySession(sessionId);
  } else {
    try {
      const latestView = await store.recoveryView(sessionId);
      restoreManagedGatewayReservations(sessionId, latestView.stages, {
        activationId: options.activationId,
        complete: true,
        head: latestView.history.head,
      });
    } catch {
      // Best-effort reservation refresh; Raft commandSlotIndex remains authoritative.
    }
  }
  return { reconciled, unresolved, unresolvedEntries };
}

/** Lists all unresolved cluster `/mcp` fenced invocations across `runtime:mcp-exec:*` and `runtime:mcp-ctrl:*` sessions. */
export async function listUnresolvedMcpOperations(host: McpFencingHost): Promise<UnresolvedMcpEntry[]> {
  host.runtime.assertExecution();
  const store = host.options.store;
  const sessions = (await store.listSessions()).filter((item) => isMcpInternalSessionId(item.sessionId));
  const getNodeJournalEpoch = createNodeEpochResolver();
  const perSession: UnresolvedMcpEntry[][] = Array.from({ length: sessions.length }, () => []);

  let nextIdx = 0;
  const concurrency = Math.min(UNRESOLVED_PROBE_CONCURRENCY, sessions.length || 1);
  const runWorker = async () => {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= sessions.length) return;
      const item = sessions[idx];
      let view;
      try {
        view = await store.recoveryView(item.sessionId);
      } catch {
        continue;
      }
      const open = toolInvocations(view.stages).filter((inv) => !inv.result);
      for (const inv of open) {
        const primaryRequests = inv.requests.filter((reqItem) => !isOperatorReconcileRequest(reqItem));
        if (primaryRequests.length === 0) {
          perSession[idx].push({
            sessionId: item.sessionId,
            node: mcpNodeFromSessionId(item.sessionId),
            callInstanceId: inv.id,
            toolCallId: inv.toolCallId,
            toolName: inv.toolName ?? "mcp",
            observedStatus: "not_found",
          });
          continue;
        }
        for (const reqItem of primaryRequests) {
          const info = parseNodeRequestForReconcile(item.sessionId, reqItem.stage.payload as Record<string, any> | undefined);
          const probe = await probeNodeRequestStatus(info, getNodeJournalEpoch);
          if (!probe.terminal) {
            perSession[idx].push({
              sessionId: item.sessionId,
              node: info.nodeName,
              callInstanceId: inv.id,
              toolCallId: inv.toolCallId,
              toolName: inv.toolName ?? "mcp",
              ...(info.commandId ? { commandId: info.commandId } : {}),
              ...(info.streamId ? { streamId: info.streamId } : {}),
              ...(info.commandSeq !== undefined ? { commandSeq: info.commandSeq } : {}),
              ...(info.expectedEpoch ? { expectedEpoch: info.expectedEpoch } : {}),
              observedStatus: probe.observedStatus ?? "unknown",
            });
            break;
          }
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return perSession.flat();
}

export interface OperatorMcpReconcileRequest {
  node: string;
  sessionId?: string;
  callInstanceId: string;
  decision: "failed" | "canceled";
  acknowledgeUnreached?: boolean;
  acknowledgeEpochReset?: boolean;
  acknowledgeNodeRemoved?: boolean;
  reason?: string;
}

export interface OperatorMcpReconcileResult {
  reconciled: boolean;
  sessionId: string;
  callInstanceId: string;
  actions: string[];
}

export async function dispatchAuditedOperatorAction(
  host: McpFencingHost,
  coordinator: StageCoordinator,
  sessionId: string,
  inv: { id: string; toolCallId: string },
  cfg: NonNullable<ReturnType<typeof getNode>>,
  info: ParsedRequestProbeInfo,
  pathname: "/command/reconcile" | "/job/cancel",
  bodyObj: Record<string, unknown>,
): Promise<any> {
  await host.runtime.assertBackendReady();
  const serializedBody = JSON.stringify(bodyObj);
  // Always commit an audited node_request before dispatching a mutating operator control action (I1/I7),
  // using a fresh randomUUID() so subsequent operator retries or fallbacks never collide on stageId dedup.
  await coordinator.commit(
    sessionId,
    "main",
    "node_request",
    {
      toolCallId: inv.toolCallId,
      callInstanceId: inv.id,
      node: info.nodeName,
      targetUrl: cfg.url,
      pathname,
      method: "POST",
      serializedBody,
      ...(info.expectedEpoch ? { journalEpoch: info.expectedEpoch } : {}),
      operatorReconcile: true,
    },
    undefined,
    randomUUID(),
  );
  await host.runtime.assertBackendReady();
  return exitNodeRequestSignal(() =>
    withNodeFenceToken(host.runtime.fenceToken, () =>
      withDirectGatewayContext(
        { allowLocalResources: false, explicitWaitMode: true, bypassRaftFencing: true },
        () => callNode(cfg, pathname, bodyObj, 5_000),
      ),
    ),
  );
}

/**
 * Explicit operator-confirmed reconcile endpoint handler (`POST /mcp/reconcile`) for
 * unblocking `runtime:mcp-exec:<node>` slots in `unknown`, `404` (`not_found`),
 * `epoch_mismatch`, `node_missing`, or `running` (`decision: "canceled"`) states while preserving I1/I5/I7.
 */
export async function reconcileMcpOperationByOperator(
  host: McpFencingHost,
  request: OperatorMcpReconcileRequest,
): Promise<OperatorMcpReconcileResult> {
  const node = request.node?.trim();
  const callInstanceId = request.callInstanceId?.trim();
  if (!node || !callInstanceId) {
    throw new OperatorInputError("node and callInstanceId are required");
  }
  if (request.decision !== "failed" && request.decision !== "canceled") {
    throw new OperatorInputError('decision must be "failed" or "canceled"');
  }

  let sessionId = request.sessionId?.trim();
  if (sessionId) {
    if (!isMcpInternalSessionId(sessionId) || mcpNodeFromSessionId(sessionId) !== node) {
      throw new OperatorInputError(`sessionId "${sessionId}" does not match MCP internal session for node "${node}"`);
    }
  } else {
    const candidates = [`${MCP_EXEC_SESSION_PREFIX}${node}`, `${MCP_CTRL_SESSION_PREFIX}${node}`];
    const store = host.options.store;
    for (const candidate of candidates) {
      try {
        const probeView = await store.recoveryView(candidate);
        if (toolInvocations(probeView.stages).some((item) => item.id === callInstanceId && !item.result)) {
          sessionId = candidate;
          break;
        }
      } catch (err) {
        if (err instanceof StageCommitUnavailableError) throw err;
        // Session may not exist yet; continue probing the alternate MCP session.
      }
    }
    sessionId ??= candidates[0];
  }
  return withMcpNodeLock(sessionId, async () => {
    await host.runtime.assertBackendReady();
    const token = host.runtime.ownerToken;
    if (!token) throw new Error("Brain leader activation is unavailable");
    const store = host.options.store;

    let view;
    try {
      view = await store.recoveryView(sessionId);
    } catch (err) {
      if (err instanceof StageCommitUnavailableError) throw err;
      throw new Error(`no open MCP invocation "${callInstanceId}" found on node "${node}"`);
    }
    const inv = toolInvocations(view.stages).find((item) => item.id === callInstanceId && !item.result);
    if (!inv) {
      throw new Error(`no open MCP invocation "${callInstanceId}" found on node "${node}"`);
    }

    const coordinator = new StageCoordinator(store, token);
    coordinator.observeCommittedHead(sessionId, "main", view.history.head);

    const getNodeJournalEpoch = createNodeEpochResolver();
    const primaryRequests = inv.requests.filter((reqItem) => !isOperatorReconcileRequest(reqItem));
    const reason = request.reason?.trim() || "operator confirmed MCP slot reconciliation via POST /mcp/reconcile";

    const actions: string[] = [];
    for (const reqItem of primaryRequests) {
      const info = parseNodeRequestForReconcile(sessionId, reqItem.stage.payload as Record<string, any> | undefined);
      const probe = await probeNodeRequestStatus(info, getNodeJournalEpoch);
      if (probe.terminal) {
        actions.push(`terminal:${probe.label}`);
        continue;
      }
      const status = probe.observedStatus ?? "unknown";
      const cfg = getNode(info.nodeName);

      if (status === "unknown") {
        if (!cfg || !info.commandId) {
          throw new Error(`cannot reconcile unknown command on "${info.nodeName}": missing node config or commandId`);
        }
        await dispatchAuditedOperatorAction(host, coordinator, sessionId, inv, cfg, info, "/command/reconcile", {
          commandId: info.commandId,
          reconcileStatus: request.decision,
          expectedStatus: "unknown",
          reason,
        });
        actions.push(`reconciled_unknown:${request.decision}`);
        continue;
      }

      if (status === "running") {
        if (request.decision !== "canceled" || !cfg || !info.commandId) {
          throw new Error(
            `command "${info.commandId ?? callInstanceId}" on "${info.nodeName}" is still running; pass decision="canceled" to cancel and reconcile`,
          );
        }
        const expectedStatus = probe.label || "running";
        const isUploadOp = info.pathname === "/transfer/upload/start" || info.pathname === "/transfer/upload/commit";
        if (isUploadOp) {
          await dispatchAuditedOperatorAction(host, coordinator, sessionId, inv, cfg, info, "/command/reconcile", {
            commandId: info.commandId,
            reconcileStatus: "canceled",
            expectedStatus,
            reason,
          });
          actions.push("canceled_running_upload:canceled");
          continue;
        }
        try {
          await dispatchAuditedOperatorAction(host, coordinator, sessionId, inv, cfg, info, "/job/cancel", {
            commandId: info.commandId,
          });
        } catch (cancelErr) {
          if (cancelErr instanceof NodeHttpError && cancelErr.status === 404) {
            const after404 = await probeNodeRequestStatus(info, getNodeJournalEpoch);
            if (after404.terminal) {
              actions.push(`canceled_running:${after404.label}`);
              continue;
            }
            if (after404.observedStatus === "running") {
              await dispatchAuditedOperatorAction(host, coordinator, sessionId, inv, cfg, info, "/command/reconcile", {
                commandId: info.commandId,
                reconcileStatus: "canceled",
                expectedStatus: after404.label || expectedStatus,
                reason,
              });
              actions.push("canceled_running_reconcile:canceled");
              continue;
            }
          }
          throw cancelErr;
        }
        // Bounded backoff polling for SIGTERM/process exit after async /job/cancel (eliminates 0ms race).
        let recheck = await probeNodeRequestStatus(info, getNodeJournalEpoch);
        for (const delayMs of OPERATOR_CANCEL_POLL_DELAYS_MS) {
          if (recheck.terminal) break;
          await sleep(delayMs);
          recheck = await probeNodeRequestStatus(info, getNodeJournalEpoch);
        }
        if (!recheck.terminal) {
          throw new Error(
            `command "${info.commandId}" on "${info.nodeName}" is still "${recheck.observedStatus ?? "running"}" after cancel`,
          );
        }
        actions.push(`canceled_running:${recheck.label}`);
        continue;
      }

      if (status === "not_found") {
        if (!request.acknowledgeUnreached) {
          throw new Error(
            `command "${info.commandId ?? callInstanceId}" returned 404 on "${info.nodeName}"; pass acknowledgeUnreached: true to release slot`,
          );
        }
        actions.push("acknowledged_unreached");
        continue;
      }

      if (status === "epoch_mismatch") {
        if (!request.acknowledgeEpochReset) {
          throw new Error(
            `node "${info.nodeName}" journalEpoch changed; pass acknowledgeEpochReset: true to release slot`,
          );
        }
        actions.push("acknowledged_epoch_reset");
        continue;
      }

      if (status === "node_missing") {
        if (!request.acknowledgeNodeRemoved) {
          throw new Error(
            `node "${info.nodeName}" is no longer in the nodes registry; pass acknowledgeNodeRemoved: true to release slot`,
          );
        }
        actions.push("acknowledged_node_removed");
        continue;
      }

      throw new Error(
        `cannot reconcile MCP invocation "${callInstanceId}" on "${info.nodeName}" while status is "${status}"`,
      );
    }

    await host.runtime.assertBackendReady();
    await coordinator.commit(
      sessionId,
      "main",
      "tool_result",
      {
        toolCallId: inv.toolCallId,
        callInstanceId: inv.id,
        toolName: inv.toolName ?? "mcp",
        isError: true,
        details: {
          operatorReconciled: true,
          decision: request.decision,
          actions,
          ...(request.reason ? { reason: request.reason } : {}),
        },
      },
      undefined,
      `${sessionId}:operator-reconcile:${inv.id}`,
    );

    const after = await reconcileMcpExecSession(sessionId, store, token, {
      assertReady: host.runtime.assertExecution,
      activationId: host.runtime.activationId,
    });
    if (after.unresolved === 0) {
      host.clearUnresolvedMcpSession?.(sessionId);
    }
    return { reconciled: true, sessionId, callInstanceId, actions };
  });
}

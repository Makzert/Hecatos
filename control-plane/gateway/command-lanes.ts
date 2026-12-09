import { AsyncLocalStorage } from "node:async_hooks";
import { withCommandTicket, type CommandTicket } from "../brain/command-ticket.ts";
import { assertNodeOutcomeKnown, currentToolStageContext } from "../brain/managed-runtime.ts";
import { toolInvocations } from "../brain/tool-invocations.ts";
import type { NodeCommandMeta } from "./command-types.ts";
import type { HecatosToolContext } from "../runtime/tool-contract.ts";
import { callNode as defaultCallNode, isDeterministicQueueReject, NodeHttpError, NodeTransportError, type NodeConfig } from "./node-client.ts";
import type { CommittedStage } from "../brain/stage-store.ts";

export type NodeLanePriority = "express" | "normal";

export const MAX_NORMAL_QUEUE = 64;
export const MAX_EXPRESS_QUEUE = 16;
export const MAX_CONSECUTIVE_EXPRESS = 4;
export const MAX_PARALLEL_LANES_PER_SESSION = 8;
export const MAX_IDLE_NODE_LANES = 1024;
const DEFAULT_SLOT_SETTLEMENT_TIMEOUT_MS = 5_000;
const heldSessionKeys = new AsyncLocalStorage<ReadonlySet<string>>();

export interface NodeLaneOptions {
  priority?: NodeLanePriority;
  /** Explicit stream key for the per-node/per-session lane map. */
  streamKey?: string;
  /** Force lane slot 0 (serial execution on the primary stream for this session+node). */
  exclusive?: boolean;
  /** Internal hook allowing enqueueNodeCommand to defer lane slot release until Raft tool_result settles. */
  getReleaseBarrier?: () => Promise<void> | undefined;
}

interface LaneEntry {
  run: () => void;
}

interface NodeLane {
  sessionId?: string;
  active: boolean;
  expressQueue: LaneEntry[];
  normalQueue: LaneEntry[];
  consecutiveExpress: number;
  nextSeq?: number;
}
export function executionStreamId(cfg: NodeConfig, sessionId?: string, laneSlot = 0): string {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (sid) {
    return laneSlot > 0 ? `node:${cfg.name}:session:${sid}:w${laneSlot}` : `node:${cfg.name}:session:${sid}`;
  }
  return laneSlot > 0 ? `node:${cfg.name}:w${laneSlot}` : `node:${cfg.name}`;
}
/** Shared per-node lanes within one gateway instance; never shared across instances. */
export function createCommandLanes(
  callNode: typeof defaultCallNode = defaultCallNode,
  slotSettlementTimeoutMs = DEFAULT_SLOT_SETTLEMENT_TIMEOUT_MS,
  laneOptions?: { maxParallelLanesPerSession?: number },
) {
  const maxParallelLanesPerSession = Math.max(
    1,
    Math.floor(laneOptions?.maxParallelLanesPerSession ?? MAX_PARALLEL_LANES_PER_SESSION),
  );
  const nodeLanes = new Map<string, NodeLane>();
  const sessionLanes = new Map<string, { tail: Promise<void>; pending: number; chainLinks: number }>();
  interface PendingTicket {
    node: string; url: string; sessionId: string; commandId: string; streamId: string; seq: number;
    callInstanceId?: string; activationId?: string; stageId?: string; expectedHead?: number;
    knownResponse: boolean;
    admitted?: boolean;
    released?: boolean;
  }
  const pendingTickets = new Set<PendingTicket>();
  const admittedUploads = new Map<string, { node: string; streamId: string; commandId: string; seq: number }>();
  const admittedUploadKey = (node: string, streamId: string, commandId: string) =>
    JSON.stringify([node, streamId, commandId]);
  const reservations = new Map<string, Array<{ node: string; streamId?: string; seq: number; commandId: string }>>();
  const pendingSlotReleases = new Map<
    string,
    { sessionId: string; resolve: () => void; timer: ReturnType<typeof setTimeout> }
  >();

  function registerSlotReleaseBarrier(callInstanceId: string, sessionId: string): Promise<void> {
    const existing = pendingSlotReleases.get(callInstanceId);
    if (existing) existing.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pendingSlotReleases.get(callInstanceId)?.resolve === done) {
          pendingSlotReleases.delete(callInstanceId);
        }
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, slotSettlementTimeoutMs));
      pendingSlotReleases.set(callInstanceId, { sessionId, resolve: done, timer });
    });
  }

  function notifyCommandSlotSettled(callInstanceId: string): void {
    const entry = pendingSlotReleases.get(callInstanceId);
    if (entry) entry.resolve();
  }

  function releaseSessionSlotBarriers(sessionId: string): void {
    for (const entry of [...pendingSlotReleases.values()]) {
      if (entry.sessionId === sessionId) entry.resolve();
    }
  }

  function clearNodeLanes(): void {
    for (const entry of [...pendingSlotReleases.values()]) entry.resolve();
    pendingSlotReleases.clear();
    admittedUploads.clear();
    nodeLanes.clear();
  }

  function isLaneIdle(lane: NodeLane): boolean {
    return !lane.active && lane.expressQueue.length === 0 && lane.normalQueue.length === 0;
  }

  function evictIdleNodeLanes(protectedKey?: string): void {
    if (nodeLanes.size <= MAX_IDLE_NODE_LANES) return;
    for (const [key, lane] of nodeLanes) {
      if (nodeLanes.size <= MAX_IDLE_NODE_LANES) break;
      if (key === protectedKey) continue;
      if (isLaneIdle(lane)) {
        nodeLanes.delete(key);
      }
    }
  }

  function getNodeLane(cfg: NodeConfig, streamKey?: string, sessionId?: string): NodeLane {
    const key = streamKey ?? executionStreamId(cfg);
    let lane = nodeLanes.get(key);
    if (!lane) {
      lane = {
        ...(sessionId ? { sessionId } : {}),
        active: false,
        expressQueue: [],
        normalQueue: [],
        consecutiveExpress: 0,
      };
      nodeLanes.set(key, lane);
      evictIdleNodeLanes(key);
    } else if (sessionId && !lane.sessionId) {
      lane.sessionId = sessionId;
    }
    return lane;
  }

  function selectCommandLaneSlot(cfg: NodeConfig, sessionId: string, exclusive?: boolean): number {
    if (exclusive === true || maxParallelLanesPerSession <= 1) return 0;
    let bestBusySlot = 0;
    let bestBusyDepth = Number.POSITIVE_INFINITY;
    for (let slot = 0; slot < maxParallelLanesPerSession; slot++) {
      const candidateStreamId = executionStreamId(cfg, sessionId, slot);
      const existing = nodeLanes.get(candidateStreamId);
      if (!existing || isLaneIdle(existing)) {
        return slot;
      }
      const depth = existing.expressQueue.length + existing.normalQueue.length;
      if (depth < bestBusyDepth) {
        bestBusyDepth = depth;
        bestBusySlot = slot;
      }
    }
    return bestBusySlot;
  }

  function dequeueNextEntry(lane: NodeLane): LaneEntry | undefined {
    if (lane.expressQueue.length > 0 && lane.normalQueue.length > 0) {
      if (lane.consecutiveExpress >= MAX_CONSECUTIVE_EXPRESS) {
        lane.consecutiveExpress = 0;
        return lane.normalQueue.shift();
      }
      lane.consecutiveExpress++;
      return lane.expressQueue.shift();
    }
    if (lane.expressQueue.length > 0) {
      lane.consecutiveExpress++;
      return lane.expressQueue.shift();
    }
    if (lane.normalQueue.length > 0) {
      lane.consecutiveExpress = 0;
      return lane.normalQueue.shift();
    }
    return undefined;
  }

  function pumpNodeLane(lane: NodeLane): void {
    while (!lane.active) {
      const next = dequeueNextEntry(lane);
      if (!next) return;
      lane.active = true;
      next.run();
    }
  }

  function enqueueNode<T>(
    cfg: NodeConfig,
    task: () => Promise<T>,
    signal?: AbortSignal,
    admission?: Promise<void>,
    options?: NodeLaneOptions,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("aborted"));
    }
    const lane = getNodeLane(cfg, options?.streamKey);
    const priority: NodeLanePriority = options?.priority === "express" ? "express" : "normal";
    if (priority === "express") {
      if (lane.expressQueue.length >= MAX_EXPRESS_QUEUE) {
        return Promise.reject(new Error("node command express lane capacity exhausted"));
      }
    } else {
      const normalPending = (lane.active ? 1 : 0) + lane.normalQueue.length;
      if (normalPending >= MAX_NORMAL_QUEUE) {
        return Promise.reject(new Error("node command lane capacity exhausted"));
      }
    }

    const queue = priority === "express" ? lane.expressQueue : lane.normalQueue;
    const runInCallerContext = AsyncLocalStorage.snapshot();
    return new Promise<T>((resolve, reject) => {
      let started = false;
      let abortedWhileQueued = false;
      const onAbort = () => {
        if (started || abortedWhileQueued) return;
        abortedWhileQueued = true;
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        reject(signal?.reason ?? new Error("aborted"));
      };

      const entry: LaneEntry = {
        run: () => {
          started = true;
          signal?.removeEventListener("abort", onAbort);
          if (abortedWhileQueued) {
            lane.active = false;
            return;
          }
          let released = false;
          const releaseSlot = () => {
            if (released) return;
            released = true;
            lane.active = false;
            pumpNodeLane(lane);
            if (isLaneIdle(lane) && nodeLanes.size > MAX_IDLE_NODE_LANES) {
              evictIdleNodeLanes();
            }
          };

          let promise: Promise<T>;
          try {
            signal?.throwIfAborted();
            promise = Promise.resolve().then(() => runInCallerContext(() => task()));
          } catch (err) {
            releaseSlot();
            reject(err);
            return;
          }

          if (admission) {
            void admission.then(releaseSlot, releaseSlot);
          }
          promise.then(
            (val) => {
              const barrier = options?.getReleaseBarrier?.();
              if (barrier) {
                void barrier.finally(releaseSlot);
              } else {
                releaseSlot();
              }
              resolve(val);
            },
            (err) => {
              const barrier = options?.getReleaseBarrier?.();
              if (barrier) {
                void barrier.finally(releaseSlot);
              } else {
                releaseSlot();
              }
              reject(err);
            },
          );
        },
      };

      queue.push(entry);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pumpNodeLane(lane);
    });
  }

  function enqueueSession<T>(cfg: NodeConfig, sessionId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const key = JSON.stringify([cfg.name, sessionId.trim()]);
    const held = heldSessionKeys.getStore();
    if (held?.has(key)) {
      return task();
    }
    let lane = sessionLanes.get(key);
    if (!lane) {
      lane = { tail: Promise.resolve(), pending: 0, chainLinks: 0 };
      sessionLanes.set(key, lane);
    }
    if (lane.pending >= 64) return Promise.reject(new Error("session queue capacity exhausted"));
    lane.pending++;
    lane.chainLinks++;

    return new Promise<T>((resolve, reject) => {
      let turnStarted = false;
      let abortedWhileWaiting = false;
      const onAbort = () => {
        if (turnStarted || abortedWhileWaiting) return;
        abortedWhileWaiting = true;
        lane!.pending = Math.max(0, lane!.pending - 1);
        reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const prevTail = lane!.tail;
      const link = prevTail
        .then(
          async () => {
            if (signal) {
              signal.removeEventListener("abort", onAbort);
            }
            if (abortedWhileWaiting) return;
            if (signal?.aborted) {
              abortedWhileWaiting = true;
              lane!.pending = Math.max(0, lane!.pending - 1);
              reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
              return;
            }
            turnStarted = true;
            try {
              const nextHeld = new Set(heldSessionKeys.getStore() ?? []);
              nextHeld.add(key);
              const val = await heldSessionKeys.run(nextHeld, task);
              resolve(val);
            } catch (err) {
              reject(err);
            } finally {
              lane!.pending = Math.max(0, lane!.pending - 1);
            }
          },
          () => {},
        )
        .finally(() => {
          lane!.chainLinks = Math.max(0, lane!.chainLinks - 1);
          if (lane!.chainLinks === 0 && lane!.pending === 0 && sessionLanes.get(key) === lane) {
            sessionLanes.delete(key);
          }
        });
      lane!.tail = link.then(() => {}, () => {});
    });
  }

  function branchCommandSeq(ctx: HecatosToolContext | { sessionId?: string; getBranch?: () => readonly any[] }, streamId: string): number | undefined {
    let max: number | undefined;
    for (const entry of ctx.getBranch?.() ?? []) {
      const message = (entry as any).message;
      const details = message?.role === "toolResult" ? message.details : undefined;
      if (details?.executionStreamId !== streamId) continue;
      const seq = Number(details.commandSeq);
      if (Number.isInteger(seq) && seq > 0 && (max === undefined || seq > max)) max = seq;
    }
    return max;
  }

  function checkReservations(cfg: NodeConfig, streamId: string, candidate: number): number {
    for (const item of pendingTickets) {
      if (item.node === cfg.name && item.streamId === streamId && item.seq >= candidate) {
        throw new Error(`Node sequence ${item.seq} belongs to confirmed or unresolved operation ${item.commandId}; recover its original request before admitting new business`);
      }
    }
    const legacyStreamId = executionStreamId(cfg);
    for (const [resSessionId, rows] of reservations) {
      const sessionStreamId = executionStreamId(cfg, resSessionId);
      for (const row of rows) {
        if (row.node !== cfg.name || row.seq < candidate) continue;
        const matchesStream = row.streamId
          ? row.streamId === streamId
          : (streamId === legacyStreamId || streamId === sessionStreamId);
        if (matchesStream) {
          throw new Error(`Node sequence ${row.seq} belongs to confirmed or unresolved operation ${row.commandId}; recover its original request before admitting new business`);
        }
      }
    }
    return candidate;
  }

  async function nextNodeCommandSeq(cfg: NodeConfig, ctx: any, lane: NodeLane, streamId: string): Promise<number> {
    if (lane.nextSeq !== undefined) return checkReservations(cfg, streamId, lane.nextSeq);
    const branchSeq = branchCommandSeq(ctx, streamId);
    const head = await callNode(cfg, "/command/head", { streamId });
    if (head.blockedBy) {
      const blockedStatus = String(head.blockedBy.status ?? "");
      const blockedKind = String(head.blockedBy.kind ?? "");
      const blockedCommandId = String(head.blockedBy.commandId ?? "");
      const isLocallyAdmittedUpload =
        blockedStatus === "running" &&
        blockedKind === "transfer-upload" &&
        Boolean(blockedCommandId) &&
        admittedUploads.has(admittedUploadKey(cfg.name, streamId, blockedCommandId));
      const blocksStream =
        blockedStatus === "unknown" ||
        blockedStatus === "accepted" ||
        (blockedStatus === "running" && blockedKind !== "bg-start" && !isLocallyAdmittedUpload);
      if (blocksStream) {
        throw new Error(`Hand stream ${streamId} is blocked by command ${head.blockedBy.commandId} (${head.blockedBy.status}); reconcile it before continuing`);
      }
    }
    const nodeNext = Number(head.nextSeq ?? ((Number(head.headSeq) || 0) + 1));
    if (!Number.isInteger(nodeNext) || nodeNext <= 0) throw new Error(`invalid command journal head from node "${cfg.name}"`);

    const next = branchSeq !== undefined ? Math.max(nodeNext, branchSeq + 1) : nodeNext;
    lane.nextSeq = checkReservations(cfg, streamId, next);
    return next;
  }

  async function enqueueNodeCommand<T>(
    cfg: NodeConfig,
    ctx: any,
    toolCallId: string,
    task: (meta: NodeCommandMeta) => Promise<T>,
    signal?: AbortSignal,
    options?: NodeLaneOptions,
  ): Promise<{ value: T; meta: NodeCommandMeta }> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("aborted"));
    }
    const commandSessionId = String(ctx.sessionId ?? "").trim();
    const slot = selectCommandLaneSlot(cfg, commandSessionId, options?.exclusive);
    const streamId = options?.streamKey ?? executionStreamId(cfg, commandSessionId, slot);
    const lane = getNodeLane(cfg, streamId, commandSessionId || undefined);
    let releaseAdmission!: () => void;
    const admission = new Promise<void>(resolve => { releaseAdmission = resolve; });
    let admitted = false;
    let seqConsumed = false;
    let dispatchedAnyRequest = false;
    let releaseBarrier: Promise<void> | undefined;
    return enqueueNode(cfg, async () => {
      signal?.throwIfAborted();
      const commandSeq = await nextNodeCommandSeq(cfg, ctx, lane, streamId);
      signal?.throwIfAborted();
      // A lane can be replaced during a Host rebuild while the head read is
      // in flight. Recheck and claim in this same synchronous continuation.
      checkReservations(cfg, streamId, commandSeq);
      const meta: NodeCommandMeta = { commandId: toolCallId, commandSessionId, executionStreamId: streamId, commandSeq };
      const captured = currentToolStageContext();
      const pending: PendingTicket = {
        node: cfg.name, url: cfg.url.replace(/\/$/, ""), sessionId: commandSessionId, commandId: toolCallId, streamId, seq: commandSeq,
        callInstanceId: captured?.callInstanceId, activationId: captured?.execution?.activationId, knownResponse: false,
      };
      let admittedUploadEntryKey: string | undefined;
      pendingTickets.add(pending);
      const matches = (node: string, url: string, serialized: string) => {
        if (typeof node !== "string" || typeof url !== "string" || typeof serialized !== "string") return false;
        if (node !== pending.node || url.replace(/\/$/, "") !== pending.url) return false;
        try {
          const body = JSON.parse(serialized);
          return body.commandId === pending.commandId && body.streamId === pending.streamId && body.commandSeq === pending.seq;
        } catch { return false; }
      };
      const ticket: CommandTicket = {
        propose(stageId, node, url, body) {
          if (matches(node, url, body)) {
            pending.stageId = stageId;
            pending.knownResponse = false;
          }
        },
        submit(stageId, head) { if (pending.stageId === stageId) pending.expectedHead = head; },
        dispatch(node, url, body) {
          if (matches(node, url, body)) {
            dispatchedAnyRequest = true;
          }
        },
        admitted(node, url, body) {
          if (!matches(node, url, body) || admitted) return;
          admitted = true;
          pending.admitted = true;
          admittedUploadEntryKey = admittedUploadKey(pending.node, pending.streamId, pending.commandId);
          admittedUploads.set(admittedUploadEntryKey, {
            node: pending.node,
            streamId: pending.streamId,
            commandId: pending.commandId,
            seq: pending.seq,
          });
          seqConsumed = true;
          lane.nextSeq = Math.max(lane.nextSeq ?? commandSeq, commandSeq + 1);
          releaseAdmission();
        },
        seqConsumed(node, url, body) {
          if (matches(node, url, body)) {
            seqConsumed = true;
          }
        },
        released(node, url, body) {
          if (matches(node, url, body) && !dispatchedAnyRequest && !seqConsumed) {
            pending.released = true;
          }
        },
        response(node, url, body) { if (matches(node, url, body)) pending.knownResponse = true; },
      };
      try {
        signal?.throwIfAborted();
        const value = await withCommandTicket(ticket, () => task(meta));
        assertNodeOutcomeKnown();
        // A `__hecatosDeduplicated` hit never sent a begin to the node, so the
        // node-side journal head did not advance. Keep the lane cursor
        // unchanged: the next real command reuses this commandSeq, which still
        // matches head+1 on the node. Advancing it here would strand one seq
        // and make the next begin fail with a spurious sequence_gap 409.
        // Deliberately not reset to undefined either — commandSeq is already
        // correct, so a refetch of /command/head would be a wasted round-trip.
        const diskFullBypassed = (value as { journalBypassed?: unknown })?.journalBypassed === "disk_full";
        if (diskFullBypassed) {
          lane.nextSeq = commandSeq;
          if (!admitted && pending.stageId && pending.callInstanceId && !pending.released) {
            releaseBarrier = registerSlotReleaseBarrier(pending.callInstanceId, commandSessionId);
          }
        } else if (!admitted && (value as { __hecatosDeduplicated?: unknown })?.__hecatosDeduplicated !== true) {
          lane.nextSeq = commandSeq + 1;
        }
        return { value, meta };
      } catch (error) {
        const queueRejected = isDeterministicQueueReject(error);
        const isDrainingReject =
          error instanceof NodeHttpError &&
          error.status === 409 &&
          error.body?.errorCode === "node_draining";
        const outcomeUnknown = (error as { code?: unknown })?.code === "NODE_OUTCOME_UNKNOWN";
        const preDispatchAbort = !seqConsumed && !dispatchedAnyRequest && !outcomeUnknown && (
          (error instanceof NodeTransportError && error.kind === "caller_aborted" && !error.dispatched) ||
          Boolean(signal?.aborted)
        );
        if (preDispatchAbort || (!seqConsumed && queueRejected)) {
          // Node never admitted commandSeq into commands.sqlite3; keep cursor exact
          // (or force /command/head re-check on node_draining since node is restarting).
          lane.nextSeq = isDrainingReject ? undefined : commandSeq;
          // In managed mode, Raft's commandSlotIndex locks commandSeq until this
          // callInstanceId commits tool_result. Defer lane release until settlement
          // so another session cannot reuse commandSeq prematurely (409 StageConflictError).
          if (pending.stageId && pending.callInstanceId && !pending.released) {
            releaseBarrier = registerSlotReleaseBarrier(pending.callInstanceId, commandSessionId);
          }
          throw error;
        }
        if (seqConsumed && queueRejected) {
          if (isDrainingReject) {
            // /transfer/upload/commit hit 409 node_draining after /start consumed seq;
            // /abort may fail or be swallowed during drain, so force /command/head re-check.
            lane.nextSeq = undefined;
          } else {
            // e.g. /transfer/upload/start already consumed commandSeq (200 OK), then
            // /transfer/upload/commit hit 409 node_mutation_busy and aborted the row.
            // If this ticket already admitted and a subsequent command cleared
            // lane.nextSeq = undefined, do not resurrect the cleared cursor.
            if (!admitted || lane.nextSeq !== undefined) {
              lane.nextSeq = Math.max(lane.nextSeq ?? commandSeq, commandSeq + 1);
            }
          }
          throw error;
        }
        // A Hand-side sequence conflict means this lane cursor is stale (for
        // example after a branch switch). Include the missing Hand history in
        // the tool error so the main Agent can reconcile before continuing.
        // If this ticket already admitted and released the lane to a concurrent
        // follower (e.g. transfer-upload after /start), do not wipe lane.nextSeq
        // while subsequent commands are already using higher sequence numbers.
        const diskFullBypassErr = error instanceof NodeHttpError && error.body?.journalBypassed === "disk_full";
        if (!admitted) lane.nextSeq = diskFullBypassErr ? commandSeq : undefined;
        if (!seqConsumed && !admitted && !outcomeUnknown && pending.stageId && pending.callInstanceId && !pending.released) {
          releaseBarrier = registerSlotReleaseBarrier(pending.callInstanceId, commandSessionId);
        }
        if (error instanceof NodeHttpError && error.status === 409 && error.body?.streamId) {
          const headSeq = Number(error.body.headSeq);
          // expectedSeq is the NEXT sequence, not a historical lower bound.
          // Bound diagnostics to the most recent 50 committed slots.
          const fromSeq = Math.max(1, headSeq - 49);
          if (Number.isSafeInteger(headSeq) && headSeq > 0) {
            try {
              const history = await callNode(cfg, "/command/list", { streamId: error.body.streamId, fromSeq, toSeq: headSeq });
              throw new Error(`${error.message}\nHand history for reconciliation: ${JSON.stringify(history.commands ?? history)}`);
            } catch (historyError) {
              if (historyError instanceof Error && historyError.message.startsWith(error.message)) throw historyError;
            }
          }
        }
        throw error;
      } finally {
        if (admittedUploadEntryKey) {
          admittedUploads.delete(admittedUploadEntryKey);
        }
        // A proposal may be accepted after this caller times out. Keep the
        // original slot until a receipt, terminal fact, release, or fencing cut resolves it.
        if (!pending.stageId || pending.knownResponse || pending.released) pendingTickets.delete(pending);
      }
    }, signal, admission, { ...options, streamKey: streamId, getReleaseBarrier: () => releaseBarrier });
  }
  return {
    clear: clearNodeLanes, enqueueNode, enqueueNodeCommand, enqueueSession, notifyCommandSlotSettled,
    purgeSettledSessionTickets(sessionId: string) {
      for (const ticket of pendingTickets) {
        if (ticket.sessionId === sessionId) pendingTickets.delete(ticket);
      }
      releaseSessionSlotBarriers(sessionId);
    },
    hasPendingTicketForSession(sessionId: string): boolean {
      for (const ticket of pendingTickets) {
        if (ticket.sessionId === sessionId) return true;
      }
      const held = reservations.get(sessionId);
      return Boolean(held && held.length > 0);
    },
    clearSession(sessionId: string) {
      const normalizedSessionId = String(sessionId ?? "").trim();
      const previous = reservations.get(sessionId) ?? [];
      reservations.delete(sessionId);
      releaseSessionSlotBarriers(sessionId);
      const affectedKeys = new Set<string>();
      for (const [key, lane] of nodeLanes) {
        if (lane.sessionId === sessionId || (normalizedSessionId && lane.sessionId === normalizedSessionId)) {
          affectedKeys.add(key);
        }
      }
      for (const row of previous) {
        if (row.streamId) {
          affectedKeys.add(row.streamId);
        } else {
          affectedKeys.add(executionStreamId({ name: row.node } as NodeConfig));
          if (normalizedSessionId) {
            affectedKeys.add(executionStreamId({ name: row.node } as NodeConfig, normalizedSessionId));
          }
        }
      }
      for (const key of affectedKeys) {
        const lane = nodeLanes.get(key);
        if (!lane) continue;
        if (isLaneIdle(lane)) {
          nodeLanes.delete(key);
        } else {
          lane.nextSeq = undefined;
        }
      }
      evictIdleNodeLanes();
    },
    restoreConfirmed(sessionId: string, stages: readonly CommittedStage[], scope: { activationId?: string; complete?: boolean; head?: number } = {}) {
      const own = stages.filter(({ stage }) => stage.sessionId === sessionId && stage.branchId === "main");
      const calls = toolInvocations(own);
      const unfinished = calls.filter(call => !call.result).flatMap(call => call.requests);
      const rows: Array<{ node: string; streamId?: string; seq: number; commandId: string }> = [];
      for (const { stage } of unfinished) {
        const p = stage.payload as any;
        const body = JSON.parse(p.serializedBody);
        if (typeof body.commandId === "string" && Number.isSafeInteger(body.commandSeq) && body.commandSeq > 0) {
          rows.push({
            node: p.node,
            ...(typeof body.streamId === "string" && body.streamId ? { streamId: body.streamId } : {}),
            seq: body.commandSeq,
            commandId: body.commandId,
          });
        }
      }
      // Install durable claims before removing a matching tentative claim.
      reservations.set(sessionId, rows);
      for (const ticket of pendingTickets) {
        if (ticket.sessionId !== sessionId) continue;
        const fencedActivation = ticket.activationId && scope.activationId && ticket.activationId !== scope.activationId;
        const accepted = own.some(item => item.stage.stageId === ticket.stageId);
        const completed = calls.some(call => call.id === ticket.callInstanceId && call.result);
        const fencedHead = scope.complete && ticket.expectedHead !== undefined && scope.head !== undefined && scope.head > ticket.expectedHead;
        if (fencedActivation || accepted || completed || fencedHead) pendingTickets.delete(ticket);
      }
      const rowsByStream = new Map<string, { node: string; streamId: string; hasLegacyUnsetStream: boolean; rows: Array<{ node: string; streamId?: string; seq: number; commandId: string }> }>();
      for (const row of rows) {
        const effectiveStreamId = row.streamId ?? executionStreamId({ name: row.node } as NodeConfig, sessionId);
        const groupKey = JSON.stringify([row.node, effectiveStreamId]);
        let group = rowsByStream.get(groupKey);
        if (!group) {
          group = { node: row.node, streamId: effectiveStreamId, hasLegacyUnsetStream: !row.streamId, rows: [] };
          rowsByStream.set(groupKey, group);
        } else if (!row.streamId) {
          group.hasLegacyUnsetStream = true;
        }
        group.rows.push(row);
      }
      for (const group of rowsByStream.values()) {
        const allAdmittedUploads = group.rows.every(
          (row) => typeof row.streamId === "string" && admittedUploads.has(admittedUploadKey(row.node, row.streamId, row.commandId)),
        );
        if (allAdmittedUploads) continue;
        const lane = nodeLanes.get(group.streamId);
        if (lane) lane.nextSeq = undefined;
        if (group.hasLegacyUnsetStream) {
          const legacyLane = nodeLanes.get(executionStreamId({ name: group.node } as NodeConfig));
          if (legacyLane) legacyLane.nextSeq = undefined;
        }
      }
    },
  };
}

export type CommandLanes = ReturnType<typeof createCommandLanes>;

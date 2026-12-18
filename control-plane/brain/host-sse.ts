import type { IncomingMessage, ServerResponse } from "node:http";
import { sleep } from "../gateway/execution-policy.ts";
import { buildAgUiStateSnapshot, createAgUiEventTranslator, translateCrossSessionEvent } from "./ag-ui.ts";
import { isUserSessionId } from "./host-lifecycle.ts";
import type { BrainRecoveryView } from "./http-stage-store.ts";
import { StageConflictError } from "./stage-store.ts";

const MAX_PENDING_EVENT_BYTES = 1 << 20;
export const MAX_SNAPSHOT_FRAME_BYTES = 32 << 20;
export const MAX_TOTAL_SNAPSHOT_INFLIGHT_BYTES = 64 << 20;
const DEFAULT_SNAPSHOT_DRAIN_TIMEOUT_MS = 15_000;
const MAX_FORMAL_DEDUP_ENTRIES = 4096;
export const MAX_SSE_SUBSCRIBERS = 64;
export const MAX_SESSION_SSE_SUBSCRIBERS = 8;

export interface HostSseControllerOptions {
  maxSnapshotFrameBytes?: number;
  maxTotalSnapshotInflightBytes?: number;
  snapshotDrainTimeoutMs?: number;
}

export interface HostSseHost {
  readonly options: {
    readonly store: {
      recoveryView(sessionId: string): Promise<BrainRecoveryView>;
    };
    readonly onError?: (err: unknown) => void;
  };
  readonly runtime: {
    readonly activationId?: string;
    readonly executable?: boolean;
    readonly leadership?: unknown;
  };
  onEvent(fn: (event: unknown) => void): () => void;
  acquireSessionSubscriber(sessionId: string): () => void;
  captureState(
    sessionId: string,
    head?: number,
    config?: Record<string, any>,
  ): {
    config: Record<string, any>;
    viewStamp: { runtimeSeq: number; [key: string]: unknown };
    runtime: Record<string, any>;
    [key: string]: unknown;
  };
}

export interface HostSseController {
  acquireSseSlot(sessionId?: string): (() => void) | null;
  serveGlobalEvents(ctx: {
    request: IncomingMessage;
    response: ServerResponse;
    url?: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): void;
  serveSessionEvents(ctx: {
    sessionId: string;
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<void>;
}

export function createHostSseController(
  host: HostSseHost,
  options: HostSseControllerOptions = {},
): HostSseController {
  const maxSnapshotFrameBytes =
    typeof options.maxSnapshotFrameBytes === "number" && Number.isFinite(options.maxSnapshotFrameBytes) && options.maxSnapshotFrameBytes >= 1
      ? Math.floor(options.maxSnapshotFrameBytes)
      : MAX_SNAPSHOT_FRAME_BYTES;
  const maxTotalSnapshotInflightBytes =
    typeof options.maxTotalSnapshotInflightBytes === "number" &&
    Number.isFinite(options.maxTotalSnapshotInflightBytes) &&
    options.maxTotalSnapshotInflightBytes >= 1
      ? Math.floor(options.maxTotalSnapshotInflightBytes)
      : MAX_TOTAL_SNAPSHOT_INFLIGHT_BYTES;
  const snapshotDrainTimeoutMs =
    typeof options.snapshotDrainTimeoutMs === "number" && Number.isFinite(options.snapshotDrainTimeoutMs) && options.snapshotDrainTimeoutMs >= 1
      ? Math.floor(options.snapshotDrainTimeoutMs)
      : DEFAULT_SNAPSHOT_DRAIN_TIMEOUT_MS;
  let totalSseSubscribers = 0;
  let totalSnapshotInflightBytes = 0;
  const sessionSseSubscribers = new Map<string, number>();

  const acquireSseSlot = (sessionId?: string): (() => void) | null => {
    if (totalSseSubscribers >= MAX_SSE_SUBSCRIBERS) return null;
    if (sessionId !== undefined) {
      const current = sessionSseSubscribers.get(sessionId) ?? 0;
      if (current >= MAX_SESSION_SSE_SUBSCRIBERS) return null;
      sessionSseSubscribers.set(sessionId, current + 1);
    }
    totalSseSubscribers++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      totalSseSubscribers = Math.max(0, totalSseSubscribers - 1);
      if (sessionId !== undefined) {
        const next = (sessionSseSubscribers.get(sessionId) ?? 1) - 1;
        if (next <= 0) sessionSseSubscribers.delete(sessionId);
        else sessionSseSubscribers.set(sessionId, next);
      }
    };
  };

  function serveGlobalEvents(ctx: {
    request: IncomingMessage;
    response: ServerResponse;
    url?: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): void {
    const { request, response, url, corsHeaders, send } = ctx;
    const watchParam = url?.searchParams.get("watchSessions");
    const watchSessions = watchParam === "1" || watchParam === "true";
    const activationId = host.runtime.activationId;
    if (watchSessions && (host.runtime.executable === false || !activationId)) {
      send(503, { error: "leader_not_ready" });
      return;
    }
    const releaseSseSlot = acquireSseSlot();
    if (!releaseSseSlot) {
      send(429, { error: "too_many_sse_subscribers", message: "Too many concurrent SSE subscribers" });
      return;
    }
    let off = () => {};
    let closed = false;
    const closeGlobalStream = () => {
      if (closed) return;
      closed = true;
      response.off?.("close", closeGlobalStream);
      request.off?.("aborted", closeGlobalStream);
      request.socket?.off?.("close", closeGlobalStream);
      off();
      releaseSseSlot();
    };
    const onGlobalResponseError = () => {
      closeGlobalStream();
    };
    // Retain a persistent error listener on the ServerResponse so late EPIPE/ECONNRESET
    // after request.aborted or a first error can never surface as ERR_UNHANDLED_ERROR.
    if (typeof response.on === "function") {
      response.on("error", onGlobalResponseError);
    } else {
      response.once?.("error", onGlobalResponseError);
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      ...(watchSessions ? { connection: "keep-alive" } : {}),
      ...corsHeaders,
    });
    const writeEvent = (event: unknown) => {
      if (closed || response.destroyed) return;
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      // The Node buffer absorbs ordinary bursts. A slow subscriber is
      // disconnected at a hard bound and restores confirmed facts from its
      // next snapshot; it must never stall the Agent or accumulate a queue.
      if (response.writableLength + Buffer.byteLength(frame) > MAX_PENDING_EVENT_BYTES) {
        closeGlobalStream();
        response.destroy();
        return;
      }
      try {
        response.write(frame);
      } catch {
        closeGlobalStream();
        if (!response.destroyed) response.destroy();
      }
    };
    if (watchSessions) {
      off = host.onEvent((rawEvent: unknown) => {
        if (closed || response.destroyed) return;
        if (!rawEvent || typeof rawEvent !== "object") return;
        const event = rawEvent as Record<string, unknown>;
        if (event.leadership !== activationId) return;
        if (typeof event.sessionId !== "string" || !isUserSessionId(event.sessionId)) return;
        const summaryFrame = translateCrossSessionEvent(event, activationId!);
        if (summaryFrame) {
          writeEvent(summaryFrame);
        }
      });
    } else {
      off = host.onEvent(writeEvent);
    }
    response.once("close", closeGlobalStream);
    request.once("aborted", closeGlobalStream);
    request.socket?.once("close", closeGlobalStream);
    if (response.destroyed || request.destroyed) {
      closeGlobalStream();
      return;
    }
    if (watchSessions) {
      writeEvent({
        type: "CUSTOM",
        name: "sessions_watch_ready",
        timestamp: Date.now(),
        sessionId: "",
        activationId: activationId!,
        value: { leadership: host.runtime.leadership },
      });
    } else {
      writeEvent({ type: "state", leadership: host.runtime.leadership });
    }
  }

  async function serveSessionEvents(ctx: {
    sessionId: string;
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    corsHeaders: Record<string, string>;
    send: (status: number, value: unknown) => void;
  }): Promise<void> {
    const { sessionId: id, request, response, url, corsHeaders, send } = ctx;
    const format = url.searchParams.get("format") === "raw" ? "raw" : "ag-ui";
    const watchSessions =
      format === "ag-ui" &&
      (url.searchParams.get("watchSessions") === "1" || url.searchParams.get("watchSessions") === "true");
    const activationId = host.runtime.activationId;
    if (!activationId) {
      send(503, { error: "leader_not_ready" });
      return;
    }
    const releaseSseSlot = acquireSseSlot(id);
    if (!releaseSseSlot) {
      send(429, { error: "too_many_sse_subscribers", message: "Too many concurrent SSE subscribers" });
      return;
    }

    // Subscribe BEFORE taking snapshot so no live event is lost across the cut.
    let ready = false;
    const buffered: any[] = [];
    let closed = false;
    let off = () => {};
    const releaseSubscriber = host.acquireSessionSubscriber(id);
    const formal = new Set<string>();
    const addFormalKey = (key: string) => {
      if (formal.has(key)) return;
      formal.add(key);
      while (formal.size > MAX_FORMAL_DEDUP_ENTRIES) {
        const oldest = formal.values().next().value;
        if (oldest === undefined) break;
        formal.delete(oldest);
      }
    };
    let snapshotIndex = 0;
    let lastSequence = 0;
    const translator = createAgUiEventTranslator(id);
    let compactRefreshChain = Promise.resolve();

    const closeWaiters = new Set<() => void>();

    const closeStream = () => {
      if (closed) return;
      closed = true;
      response.off?.("close", closeStream);
      request.off?.("aborted", closeStream);
      request.socket?.off?.("close", closeStream);
      off();
      releaseSubscriber();
      releaseSseSlot();
      for (const waiter of [...closeWaiters]) {
        try {
          waiter();
        } catch {
          // Ignore waiter cleanup errors.
        }
      }
      closeWaiters.clear();
    };
    const onSessionResponseError = () => {
      closeStream();
    };
    // Persistent error listener (never detached) prevents late socket errors from crashing Node.
    if (typeof response.on === "function") {
      response.on("error", onSessionResponseError);
    } else {
      response.once?.("error", onSessionResponseError);
    }

    const reportErrorSafe = (err: unknown) => {
      try {
        host.options.onError?.(err);
      } catch {
        // Never allow error reporter failure to crash the stream lifecycle.
      }
    };

    const writeFrame = (payload: unknown) => {
      if (closed || response.destroyed) return;
      const frame = `data: ${JSON.stringify(payload)}\n\n`;
      if (response.writableLength + Buffer.byteLength(frame) > MAX_PENDING_EVENT_BYTES) {
        closeStream();
        response.destroy();
        return;
      }
      try {
        response.write(frame);
      } catch {
        closeStream();
        if (!response.destroyed) response.destroy();
      }
    };

    const writeSnapshotFrame = async (
      frame: string,
      frameBytes: number,
      preHeaderChecked: boolean,
    ): Promise<boolean> => {
      if (closed || response.destroyed) return false;
      if (!preHeaderChecked) {
        if (frameBytes > maxSnapshotFrameBytes) {
          reportErrorSafe(
            new Error(
              `Session ${id} SSE snapshot (${frameBytes} bytes) exceeded max snapshot limit (${maxSnapshotFrameBytes} bytes)`,
            ),
          );
          closeStream();
          if (!response.destroyed) response.destroy();
          return false;
        }
        if (
          response.writableLength > MAX_PENDING_EVENT_BYTES ||
          totalSnapshotInflightBytes + frameBytes > maxTotalSnapshotInflightBytes
        ) {
          closeStream();
          if (!response.destroyed) response.destroy();
          return false;
        }
      }
      totalSnapshotInflightBytes += frameBytes;
      let budgetReleased = false;
      const releaseBudget = () => {
        if (budgetReleased) return;
        budgetReleased = true;
        totalSnapshotInflightBytes = Math.max(0, totalSnapshotInflightBytes - frameBytes);
      };

      let writeDone = false;
      let writeErr: Error | null = null;
      let settleWait: ((ok: boolean) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onClose = () => {
        settleWait?.(false);
      };
      const onWritten = (err?: Error | null) => {
        writeDone = true;
        writeErr = err ?? null;
        if (writeErr) {
          closeStream();
          if (!response.destroyed) response.destroy();
          settleWait?.(false);
          return;
        }
        settleWait?.(!closed && !response.destroyed);
      };
      closeWaiters.add(onClose);
      try {
        try {
          response.write(frame, onWritten);
        } catch {
          closeStream();
          if (!response.destroyed) response.destroy();
          return false;
        }
        if (closed || response.destroyed) {
          return false;
        }
        if (writeDone) {
          return !writeErr && !closed && !response.destroyed;
        }
        return await new Promise<boolean>((resolveWrite) => {
          let settled = false;
          settleWait = (ok: boolean) => {
            if (settled) return;
            settled = true;
            resolveWrite(ok);
          };
          timer = setTimeout(() => {
            closeStream();
            if (!response.destroyed) response.destroy();
            settleWait?.(false);
          }, snapshotDrainTimeoutMs);
          timer.unref?.();
          if (closed || response.destroyed) {
            settleWait(false);
          } else if (writeDone) {
            settleWait(!writeErr);
          }
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        closeWaiters.delete(onClose);
        settleWait = undefined;
        releaseBudget();
      }
    };

    const writeDeletedFrame = () => {
      if (format === "raw") {
        writeFrame({ type: "session_deleted", sessionId: id, leadership: activationId });
      } else {
        writeFrame({
          type: "CUSTOM",
          name: "session_deleted",
          timestamp: Date.now(),
          sessionId: id,
          activationId,
          value: { sessionId: id },
        });
      }
    };

    const hasUnsupersededDeleteInBuffer = (): boolean => {
      let deleted = false;
      for (const ev of buffered) {
        if (!ev || typeof ev !== "object" || ev.sessionId !== id || ev.leadership !== activationId) continue;
        if (ev.type === "session_deleted") deleted = true;
        else if (ev.type === "session_created") deleted = false;
      }
      return deleted;
    };

    const recordFormalStages = (stages: readonly any[] | undefined) => {
      for (const item of stages ?? []) {
        if (item.stage.kind === "compaction_checkpoint") {
          addFormalKey(JSON.stringify(["stage", item.stage.stageId]));
        } else if (item.stage.historyDelta !== undefined) {
          addFormalKey(JSON.stringify(["stage", item.stage.stageId]));
        }
        if (item.receipt.queueEffect?.kind === "take") {
          for (const entry of item.receipt.queueEffect.items ?? []) {
            addFormalKey(JSON.stringify(["queue", item.stage.stageId, entry.itemId]));
          }
        }
      }
    };

    const deliver = (rawEvent: any) => {
      if (!rawEvent || typeof rawEvent !== "object") return;
      if (rawEvent.type === "host_error") {
        if (rawEvent.sessionId && rawEvent.sessionId !== id) return;
        if (format === "raw") writeFrame(rawEvent);
        else for (const ev of translator.translate(rawEvent)) writeFrame(ev);
        return;
      }
      if (rawEvent.leadership !== activationId) return;
      if (rawEvent.sessionId !== id) {
        if (!watchSessions || !isUserSessionId(rawEvent.sessionId)) return;
        const summaryFrame = translateCrossSessionEvent(rawEvent, activationId);
        if (summaryFrame) writeFrame(summaryFrame);
        return;
      }
      if (watchSessions && rawEvent.type === "session_config_changed" && isUserSessionId(id)) {
        const summaryFrame = translateCrossSessionEvent(rawEvent, activationId);
        if (summaryFrame) writeFrame(summaryFrame);
        return;
      }
      if (typeof rawEvent.sequence === "number") {
        if (rawEvent.sequence <= lastSequence) return;
        lastSequence = rawEvent.sequence;
      }
      if (rawEvent.type === "session_deleted") {
        if (format === "raw") {
          writeFrame(rawEvent);
        } else {
          writeDeletedFrame();
        }
        closeStream();
        if (!response.writableEnded) response.end();
        return;
      }
      if (rawEvent.type === "session_compacted") {
        // Pause live delivery while refreshing STATE_SNAPSHOT so new-turn streaming deltas
        // never interleave ahead of the compacted snapshot, and retry transient head-change races (P1-3).
        ready = false;
        compactRefreshChain = compactRefreshChain.then(async () => {
          let refreshed = false;
          try {
            let freshView: any;
            let freshCaptured: any;
            for (let attempt = 0; attempt < 5; attempt++) {
              if (closed || response.destroyed || activationId !== host.runtime.activationId) return;
              try {
                freshView = await host.options.store.recoveryView(id);
                if (closed || response.destroyed || activationId !== host.runtime.activationId) return;
                freshCaptured = host.captureState(id, freshView.history.head, freshView.config);
                break;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (/changed during snapshot/i.test(msg) && attempt < 4) {
                  await sleep(25);
                  continue;
                }
                throw err;
              }
            }
            if (!freshView || !freshCaptured || closed || response.destroyed || activationId !== host.runtime.activationId) return;
            if (hasUnsupersededDeleteInBuffer()) {
              writeDeletedFrame();
              closeStream();
              if (!response.writableEnded) response.end();
              return;
            }
            snapshotIndex = freshView.index;
            lastSequence = Math.max(lastSequence, freshCaptured.viewStamp.runtimeSeq);
            formal.clear();
            recordFormalStages(freshView.stages);
            const compactedPayload =
              format === "raw"
                ? { type: "brain_reset", sessionId: id, leadership: activationId, view: freshView, runtime: freshCaptured.runtime }
                : buildAgUiStateSnapshot(id, freshView, freshCaptured, activationId);
            const compactedFrame = `data: ${JSON.stringify(compactedPayload)}\n\n`;
            const written = await writeSnapshotFrame(compactedFrame, Buffer.byteLength(compactedFrame), false);
            if (!written || closed || response.destroyed || activationId !== host.runtime.activationId) return;
            refreshed = true;
            ready = true;
            while (ready && buffered.length > 0 && !closed && !response.destroyed) {
              deliver(buffered.shift());
            }
          } catch (err) {
            refreshed = false;
            reportErrorSafe(err);
          } finally {
            if (!refreshed && !closed) {
              closeStream();
              if (!response.destroyed && !response.writableEnded) response.end();
            }
          }
        });
        return;
      }
      if (rawEvent.type === "message_end") {
        if (typeof rawEvent.messageId !== "string") return;
        if ((typeof rawEvent.index === "number" && rawEvent.index <= snapshotIndex) || formal.has(rawEvent.messageId)) {
          return;
        }
        addFormalKey(rawEvent.messageId);
      }
      if (rawEvent.type === "user_queue_changed" && rawEvent.index <= snapshotIndex) return;
      if (format === "raw") {
        writeFrame(rawEvent);
      } else {
        for (const ev of translator.translate(rawEvent)) writeFrame(ev);
      }
    };

    off = host.onEvent((ev: any) => {
      if (!ready) {
        // Only buffer active-session (or unscoped host_error) events while snapshot/compaction is in flight,
        // so background cross-session traffic cannot evict active-session events from the 4096 buffer.
        if (!ev || typeof ev !== "object") return;
        if (ev.sessionId !== id && !(ev.type === "host_error" && !ev.sessionId)) return;
        if (buffered.length >= 4096) {
          closeStream();
          if (!response.destroyed) response.destroy();
          return;
        }
        buffered.push(ev);
        return;
      }
      deliver(ev);
    });
    response.once("close", closeStream);
    request.once("aborted", closeStream);
    request.socket?.once("close", closeStream);
    if (response.destroyed || request.destroyed) {
      closeStream();
      return;
    }

    try {
      const view = await host.options.store.recoveryView(id);
      if (closed) return;
      if (activationId !== host.runtime.activationId) {
        closeStream();
        send(503, { error: "activation_changed" });
        return;
      }
      const captured = host.captureState(id, view.history.head, view.config);
      if (hasUnsupersededDeleteInBuffer()) {
        closeStream();
        send(404, { error: `unknown session: ${id}` });
        return;
      }
      snapshotIndex = view.index;
      // Cut off buffered pre-snapshot streaming deltas using the shared per-session sequence clock.
      lastSequence = captured.viewStamp.runtimeSeq;
      recordFormalStages(view.stages);
      const snapshotPayload =
        format === "raw"
          ? { type: "brain_reset", sessionId: id, leadership: activationId, view, runtime: captured.runtime }
          : buildAgUiStateSnapshot(id, view, captured, activationId);
      const snapshotFrame = `data: ${JSON.stringify(snapshotPayload)}\n\n`;
      const snapshotBytes = Buffer.byteLength(snapshotFrame);
      if (snapshotBytes > maxSnapshotFrameBytes) {
        reportErrorSafe(
          new Error(
            `Session ${id} SSE snapshot (${snapshotBytes} bytes) exceeded max snapshot limit (${maxSnapshotFrameBytes} bytes)`,
          ),
        );
        closeStream();
        send(413, {
          error: "session_snapshot_too_large",
          message: `Session snapshot (${snapshotBytes} bytes) exceeds maximum SSE snapshot size (${maxSnapshotFrameBytes} bytes)`,
        });
        return;
      }
      if (totalSnapshotInflightBytes + snapshotBytes > maxTotalSnapshotInflightBytes) {
        closeStream();
        send(503, {
          error: "snapshot_memory_budget_exceeded",
          message: "Too many concurrent large SSE snapshots in flight; retry shortly",
        });
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...corsHeaders,
      });
      const written = await writeSnapshotFrame(snapshotFrame, snapshotBytes, true);
      if (!written || closed || response.destroyed) {
        closeStream();
        return;
      }
      if (activationId !== host.runtime.activationId) {
        closeStream();
        if (!response.writableEnded) response.end();
        return;
      }
      ready = true;
      while (ready && buffered.length > 0 && !closed && !response.destroyed) {
        deliver(buffered.shift());
      }
    } catch (error) {
      closeStream();
      if (!response.headersSent) {
        const msg = error instanceof Error ? error.message : String(error);
        const status = /^unknown session(?::|$)/i.test(msg)
          ? 404
          : /changed during snapshot/i.test(msg) || error instanceof StageConflictError
            ? 409
            : 503;
        send(status, { error: msg });
      } else {
        response.destroy();
      }
    }
  }

  return {
    acquireSseSlot,
    serveGlobalEvents,
    serveSessionEvents,
  };
}

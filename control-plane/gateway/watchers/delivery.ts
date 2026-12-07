import { createHash } from "node:crypto";
import type { ActiveBgSession, WatcherEventSink } from "./types.ts";
import { assertSessionExecution, exitDirectGatewayContext, exitToolStageContext } from "../../brain/managed-runtime.ts";
import { boundedToolResult, MODEL_RESULT_BYTES, modelResultBytes, nestedResultMetadata } from "../result-envelope.ts";

export type WatcherDeliveryChannel<T extends { key: string; commandSessionId: string }> = {
  // Dedupe set of records with a delivery step queued or in flight. The Sets
  // are the pre-existing container members (test snapshots count them).
  queued: Set<string>;
  // Outer guard: may this record be enqueued at all? (The shared queue
  // function adds the queued-set dedupe on top of this.)
  shouldQueue: (item: T) => boolean;
  // Re-checked when the queued step actually runs, before sending.
  shouldSend: (item: T) => boolean;
  customType: string;
  display: boolean;
  buildMessage: (item: T) => string;
  buildDetails: (item: T) => Record<string, unknown>;
  // Derive the same idempotency ID for each retry of one Node event.
  claimIds: (item: T) => void;
  afterSent?: (item: T) => Promise<void>;
  markSent: (item: T) => void;
  onSendError: (item: T, error: unknown) => void;
  // Per-channel chain shape around the queued step (plus releasing the
  // queued slot in finally).
  wrapChain: (chained: Promise<void>, key: string) => Promise<void>;
};

/** One logical Node event must retain its identity across watcher restarts. */
export function watcherDeliveryId(customType: string, commandSessionId: string, key: string, requestId?: string): string {
  const digest = createHash("sha256").update(JSON.stringify([customType, commandSessionId, key, requestId ?? null])).digest("hex");
  return `watcher-${digest}`;
}

export function createDelivery() {
  const sessions = new Map<string, ActiveBgSession>();
  // Only admission is serialized, and only within its originating session.
  // A slow model run must never be part of this chain.
  const tails = new Map<string, Promise<void>>();
  const retries = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout>; attempts: number }>();
  const failures = new Map<string, number>();
  function enqueueOnTail(sessionId: string, step: () => Promise<void>, wrapChain: (chained: Promise<void>) => Promise<void>): void {
    const detachedStep = () => exitDirectGatewayContext(() => exitToolStageContext(step));
    const run = wrapChain((tails.get(sessionId) ?? Promise.resolve()).then(detachedStep, detachedStep));
    const tail = run.catch(() => undefined);
    tails.set(sessionId, tail);
    void tail.then(() => { if (tails.get(sessionId) === tail) tails.delete(sessionId); });
  }

  function queueWatcherDeliveryOn<T extends { key: string; commandSessionId: string }>(channel: WatcherDeliveryChannel<T>, item: T): void {
    if (!channel.shouldQueue(item) || channel.queued.has(item.key)) return;
    channel.queued.add(item.key);
    const retryKey = `${channel.customType}\u0000${item.key}`;
    const retry = (delayMs?: number) => {
      if (retries.has(retryKey) || !sessions.has(item.commandSessionId) || !channel.shouldQueue(item)) return;
      const attempts = (failures.get(retryKey) ?? 0) + 1;
      failures.set(retryKey, attempts);
      const timer = exitDirectGatewayContext(() =>
        exitToolStageContext(() =>
          setTimeout(() => {
            retries.delete(retryKey);
            queueWatcherDeliveryOn(channel, item);
          }, delayMs ?? Math.min(30_000, 1_000 * 2 ** Math.min(attempts - 1, 5))),
        ),
      );
      timer.unref?.();
      retries.set(retryKey, { sessionId: item.commandSessionId, timer, attempts });
    };
    enqueueOnTail(item.commandSessionId, async () => {
      if (!channel.shouldSend(item)) return;
      const sink = sessions.get(item.commandSessionId);
      // No sink is a normal durable-pending state (browser closed, runtime
      // idle-destroyed, or Pi temporarily offline). Leave notified=false so a
      // later session_start/wake recovery can retry the same record.
      if (!sink) return;
      try {
        assertSessionExecution(item.commandSessionId);
        channel.claimIds(item);
        if (typeof sink.pi.postEvent !== "function") throw new Error("session event-inbox postEvent() is unavailable");
        const originalDetails = channel.buildDetails(item);
        const content = channel.buildMessage(item);
        const native = nestedResultMetadata(originalDetails.result, String(originalDetails.node ?? ""));
        const candidate = { content, details: { ...originalDetails, ...native } };
        const allowBgInlinePreview = channel.customType === "node-bg-result" && Boolean(native.resultRef);
        const budget = modelResultBytes(candidate) <= MODEL_RESULT_BYTES && Buffer.byteLength(JSON.stringify(candidate.details)) <= MODEL_RESULT_BYTES
          ? undefined
          : boundedToolResult(content, { ...candidate.details, ...(allowBgInlinePreview ? { previewIncludesRef: true } : {}) });
        const details = budget?.details ?? candidate.details;
        const receipt = await sink.pi.postEvent({
          customType: channel.customType,
          content: budget ? budget.content[0].text : content,
          display: channel.display,
          details,
        });
        if (receipt?.accepted !== true || receipt.sessionId !== item.commandSessionId || receipt.deliveryId !== details.deliveryId) {
          throw new Error("session event admission returned a mismatched receipt");
        }
        // An input request may change while its old receipt is in flight.
        // Never mark the replacement request as notified by the old receipt.
        channel.claimIds(item);
        if (channel.buildDetails(item).deliveryId !== details.deliveryId) { retry(0); return; }
        if (channel.afterSent) {
          await channel.afterSent(item);
        }
        channel.markSent(item);
        failures.delete(retryKey);
        const scheduled = retries.get(retryKey);
        if (scheduled) { clearTimeout(scheduled.timer); retries.delete(retryKey); }
      } catch (error) {
        channel.onSendError(item, error);
        retry();
      }
    }, (chained) => channel.wrapChain(chained, item.key));
  }

  return {
    queue: queueWatcherDeliveryOn,
    attach(sessionId: string, pi: WatcherEventSink) { sessions.set(sessionId, { sessionId, pi }); },
    detach(sessionId: string, pi: WatcherEventSink) {
      if (sessions.get(sessionId)?.pi !== pi) return;
      sessions.delete(sessionId);
      for (const [key, retry] of retries) if (retry.sessionId === sessionId) {
        clearTimeout(retry.timer); retries.delete(key); failures.delete(key);
      }
    },
    hasSessions: () => sessions.size > 0,
    clearRetries() {
      for (const retry of retries.values()) clearTimeout(retry.timer);
      retries.clear(); failures.clear();
    },
  };
}

export type Delivery = ReturnType<typeof createDelivery>;
